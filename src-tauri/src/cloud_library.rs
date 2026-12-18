//! The Google Drive and Dropbox library sync.
//!
//! Drive and Dropbox work on every platform the app runs on: each of them
//! stores one file, the snapshot the sync core produces, and each of them is
//! reached over plain HTTP.
//!
//! The sign-in is a PKCE flow in the system browser (the in-app browser on
//! Android) that comes back to the loopback server. The tokens live in the
//! system keyring and are refreshed on their own afterwards.

use crate::credentials::local;
use crate::db::DbState;
use crate::dropbox_oauth;
use crate::google_oauth;
use crate::library_sync::{self, SyncTarget, Transport, CONFLICT};
use crate::oauth_common::{self, now_secs};
#[cfg(test)]
use reqwest::Url;
use keyring::Entry;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::Path;
use std::sync::Mutex;
use tauri::AppHandle;

const FAILED: &str = "cloudSyncFailed";
const EXPIRED: &str = "cloudExpired";
const NOT_CONFIGURED: &str = "cloudNotConfigured";
const NOT_CONNECTED: &str = "cloudNotConnected";
const STORAGE: &str = "cloudStorageUnavailable";
const CANCELLED: &str = "cancelled";
const UNKNOWN_PROVIDER: &str = "cloudUnknownProvider";

const DRIVE_FILES_URL: &str = "https://www.googleapis.com/drive/v3/files";
const DRIVE_UPLOAD_URL: &str = "https://www.googleapis.com/upload/drive/v3/files";
const DRIVE_USERINFO_URL: &str = "https://openidconnect.googleapis.com/v1/userinfo";
#[cfg(not(target_os = "ios"))]
const GOOGLE_TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
/// The scope that lets the app see its own folder in Drive, and nothing else.
#[cfg(not(target_os = "ios"))]
const DRIVE_SCOPE: &str = "openid https://www.googleapis.com/auth/drive.appdata";
const DROPBOX_API_URL: &str = "https://api.dropboxapi.com/2";
const DROPBOX_CONTENT_URL: &str = "https://content.dropboxapi.com/2";

/// The size of one part of an asset that is too big for a single upload.
///
/// The clouds refuse a single upload long before a big comic archive is a
/// problem (Dropbox stops at 150 MB), so an asset above this size travels as
/// several parts plus a manifest that names them.
const ASSET_PART_BYTES: usize = 32 * 1024 * 1024;

/// The clouds the library can be kept in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Provider {
    Drive,
    Dropbox,
}

impl Provider {
    fn parse(name: &str) -> Result<Self, String> {
        match name {
            "drive" => Ok(Self::Drive),
            "dropbox" => Ok(Self::Dropbox),
            _ => Err(UNKNOWN_PROVIDER.to_owned()),
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Drive => "drive",
            Self::Dropbox => "dropbox",
        }
    }
}

/// What the settings panel needs to know about the cloud sync.
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudLibraryStatus {
    pub drive_supported: bool,
    pub dropbox_supported: bool,
    pub provider: Option<String>,
    pub account: Option<String>,
    pub account_id: Option<String>,
    pub connected: bool,
    pub last_sync: Option<u64>,
    pub library_changed: bool,
}

/// The token of one cloud, as it is kept in the keyring.
#[derive(Clone, Deserialize, Serialize)]
struct Credential {
    provider: String,
    subject: String,
    label: Option<String>,
    access_token: String,
    refresh_token: Option<String>,
    expires_at: Option<u64>,
}

/// The token of one cloud, together with the place it is refreshed into.
struct Session {
    provider: Provider,
    entry: Entry,
    credential: Mutex<Credential>,
    #[cfg(target_os = "android")]
    app: AppHandle,
}

impl Session {
    fn new(
        provider: Provider,
        entry: Entry,
        credential: Credential,
        #[cfg(target_os = "android")] app: AppHandle,
    ) -> Self {
        Self {
            provider,
            entry,
            credential: Mutex::new(credential),
            #[cfg(target_os = "android")]
            app,
        }
    }

    fn subject(&self) -> String {
        self.credential
            .lock()
            .map(|credential| credential.subject.clone())
            .unwrap_or_default()
    }

    /// The token to call the cloud with, refreshed when it is about to expire.
    async fn access_token(&self) -> Result<String, String> {
        let (expired, refresh, label) = {
            let credential = self.credential.lock().map_err(|_| FAILED.to_owned())?;
            let expired = credential
                .expires_at
                .map(|at| at <= now_secs() + 60)
                .unwrap_or(false);
            (
                expired,
                credential.refresh_token.clone(),
                credential.label.clone(),
            )
        };
        if !expired {
            return Ok(self
                .credential
                .lock()
                .map_err(|_| FAILED.to_owned())?
                .access_token
                .clone());
        }
        #[cfg(not(target_os = "android"))]
        let _ = label;
        let (token, expires_in) = match self.provider {
            Provider::Drive => {
                if let Some(refresh) = refresh.as_deref() {
                    refresh_google(refresh).await?
                } else {
                    #[cfg(target_os = "android")]
                    {
                        let email = label.as_deref().ok_or_else(|| EXPIRED.to_owned())?;
                        let access = crate::credentials::android_google::drive_token(
                            &self.app,
                            Some(email),
                        )
                        .await
                        .map_err(|err| err.to_owned())?;
                        (access, 3300)
                    }
                    #[cfg(not(target_os = "android"))]
                    {
                        return Err(EXPIRED.to_owned());
                    }
                }
            }
            Provider::Dropbox => {
                let Some(refresh) = refresh else {
                    return Err(EXPIRED.to_owned());
                };
                refresh_dropbox(&refresh).await?
            }
        };
        {
            let mut credential = self.credential.lock().map_err(|_| FAILED.to_owned())?;
            credential.access_token = token.clone();
            credential.expires_at = Some(now_secs() + expires_in);
            let value = credential.clone();
            drop(credential);
            oauth_common::save_secret(&self.entry, &value).map_err(|_| STORAGE.to_owned())?;
        }
        Ok(token)
    }
}

/// The name the snapshot file has in the cloud.
fn file_name(target: &SyncTarget<'_>) -> String {
    format!("plip-library-v1-{}.json.gz", digest(target.stats))
}

fn digest(data: &str) -> String {
    format!("{:x}", Sha256::digest(data))
}

/// The Google Drive transport.
///
/// The snapshot lives in the app folder, which is a private folder of the
/// account that the other apps of the same project cannot see.
struct DriveTransport {
    session: Session,
}

#[derive(Deserialize)]
struct DriveFiles {
    files: Vec<DriveFile>,
}

#[derive(Deserialize)]
struct DriveFile {
    id: String,
    version: Option<String>,
    #[serde(rename = "modifiedTime")]
    modified_time: Option<String>,
}

impl DriveFile {
    /// The number that says whether the file changed.
    ///
    /// Drive counts the changes of a file, so the number changes whenever
    /// the file does. The time of the change is only a fallback.
    fn stamp(&self) -> String {
        self.version
            .clone()
            .or_else(|| self.modified_time.clone())
            .unwrap_or_default()
    }
}

impl DriveTransport {
    /// The account the sync runs with has to be the one that is connected.
    fn check_account(&self, target: &SyncTarget<'_>) -> Result<(), String> {
        if target.account != self.session.subject() {
            return Err(FAILED.to_owned());
        }
        Ok(())
    }

    /// The file the snapshot is stored in, if there is one.
    async fn find(&self, target: &SyncTarget<'_>) -> Result<Option<DriveFile>, String> {
        let token = self.session.access_token().await?;
        let query = format!("name = '{}' and trashed = false", file_name(target));
        let http = oauth_common::http_client(30, FAILED)?;
        let response = http
            .get(DRIVE_FILES_URL)
            .query(&[
                ("spaces", "appDataFolder"),
                ("fields", "files(id,name,version,modifiedTime)"),
                ("q", query.as_str()),
            ])
            .bearer_auth(&token)
            .send()
            .await
            .map_err(|_| FAILED.to_owned())?;
        check_status(response.status(), false)?;
        let files: DriveFiles = response.json().await.map_err(|_| FAILED.to_owned())?;
        Ok(files.files.into_iter().next())
    }
}

impl Transport for DriveTransport {
    async fn version(
        &self,
        target: &SyncTarget<'_>,
        _path: &Path,
    ) -> Result<String, String> {
        self.check_account(target)?;
        Ok(self
            .find(target)
            .await?
            .map(|file| file.stamp())
            .unwrap_or_default())
    }

    async fn fetch(
        &self,
        target: &SyncTarget<'_>,
        path: &Path,
    ) -> Result<String, String> {
        self.check_account(target)?;
        let Some(file) = self.find(target).await? else {
            return Ok(String::new());
        };
        let token = self.session.access_token().await?;
        let http = oauth_common::http_client(60, FAILED)?;
        let response = http
            .get(format!("{DRIVE_FILES_URL}/{}", file.id))
            .query(&[("alt", "media")])
            .bearer_auth(&token)
            .send()
            .await
            .map_err(|_| FAILED.to_owned())?;
        let status = response.status();
        if status.as_u16() == 404 {
            return Ok(String::new());
        }
        check_status(status, false)?;
        let bytes = response.bytes().await.map_err(|_| FAILED.to_owned())?;
        std::fs::write(path, &bytes).map_err(|_| FAILED.to_owned())?;
        Ok(file.stamp())
    }

    async fn save(
        &self,
        target: &SyncTarget<'_>,
        path: &Path,
        version: Option<&str>
    ) -> Result<String, String> {
        self.check_account(target)?;
        let bytes = std::fs::read(path).map_err(|_| FAILED.to_owned())?;
        let token = self.session.access_token().await?;
        let existing = self.find(target).await?;
        let http = oauth_common::http_client(60, FAILED)?;
        let response = match (existing, version) {
            (Some(file), Some(expected)) => {
                if file.stamp() != expected {
                    return Err(CONFLICT.to_owned());
                }
                http.patch(format!("{DRIVE_UPLOAD_URL}/{}", file.id))
                    .query(&[("uploadType", "media")])
                    .bearer_auth(&token)
                    .header("Content-Type", "application/octet-stream")
                    .body(bytes)
                    .send()
                    .await
                    .map_err(|_| FAILED.to_owned())?
            }
            (Some(_), None) => {
                // The file appeared while the snapshot was being made.
                return Err(CONFLICT.to_owned());
            }
            (None, _) => {
                let metadata = serde_json::json!({
                    "name": file_name(target),
                    "parents": ["appDataFolder"],
                });
                let form = reqwest::multipart::Form::new()
                    .part(
                        "metadata",
                        reqwest::multipart::Part::text(metadata.to_string())
                            .mime_str("application/json")
                            .map_err(|_| FAILED.to_owned())?,
                    )
                    .part(
                        "file",
                        reqwest::multipart::Part::bytes(bytes)
                            .mime_str("application/octet-stream")
                            .map_err(|_| FAILED.to_owned())?,
                    );
                http.post(DRIVE_UPLOAD_URL)
                    .query(&[("uploadType", "multipart")])
                    .bearer_auth(&token)
                    .multipart(form)
                    .send()
                    .await
                    .map_err(|_| FAILED.to_owned())?
            }
        };
        let status = response.status();
        if status.as_u16() == 412 {
            return Err(CONFLICT.to_owned());
        }
        check_status(status, false)?;
        let file: DriveFile = response.json().await.map_err(|_| FAILED.to_owned())?;
        Ok(file.stamp())
    }

    async fn fetch_shard(
        &self,
        target: &SyncTarget<'_>,
        asset_name: &str,
    ) -> Result<Option<Vec<u8>>, String> {
        self.check_account(target)?;
        load_named_asset(&self.session, asset_name).await
    }

    async fn save_shard(
        &self,
        target: &SyncTarget<'_>,
        asset_name: &str,
        bytes: Vec<u8>,
    ) -> Result<(), String> {
        self.check_account(target)?;
        store_named_asset(&self.session, asset_name, bytes).await
    }

    async fn save_shard_file(
        &self,
        target: &SyncTarget<'_>,
        asset_name: &str,
        path: &Path,
    ) -> Result<(), String> {
        self.check_account(target)?;
        store_named_asset_file(&self.session, asset_name, path).await
    }

    async fn delete_shard(
        &self,
        target: &SyncTarget<'_>,
        asset_name: &str,
    ) -> Result<(), String> {
        self.check_account(target)?;
        remove_named_asset(&self.session, asset_name).await
    }

    async fn save_shard_reader(
        &self,
        target: &SyncTarget<'_>,
        asset_name: &str,
        size: u64,
        read: &(dyn Fn(usize, usize) -> Result<Vec<u8>, String> + Sync),
    ) -> Result<(), String> {
        self.check_account(target)?;
        store_named_asset_reader(&self.session, asset_name, size, read).await
    }
}

/// The Dropbox transport.
///
/// The snapshot lives in the app folder of the account, which only this app
/// can see.
struct DropboxTransport {
    session: Session,
}

#[derive(Deserialize)]
struct DropboxList {
    entries: Vec<DropboxEntry>,
}

#[derive(Deserialize)]
struct DropboxEntry {
    name: String,
    rev: Option<String>,
    #[serde(rename = ".tag", default)]
    tag: Option<String>,
}

#[derive(Deserialize)]
struct DropboxFile {
    rev: String,
}

impl DropboxTransport {
    /// The account the sync runs with has to be the one that is connected.
    fn check_account(&self, target: &SyncTarget<'_>) -> Result<(), String> {
        if target.account != self.session.subject() {
            return Err(FAILED.to_owned());
        }
        Ok(())
    }

    /// The file the snapshot is stored in, if there is one.
    async fn find(&self, target: &SyncTarget<'_>) -> Result<Option<DropboxEntry>, String> {
        let token = self.session.access_token().await?;
        let http = oauth_common::http_client(30, FAILED)?;
        let response = http
            .post(format!("{DROPBOX_API_URL}/files/list_folder"))
            .bearer_auth(&token)
            .header("Content-Type", "application/json")
            .body(serde_json::json!({ "path": "", "recursive": false }).to_string())
            .send()
            .await
            .map_err(|_| FAILED.to_owned())?;
        check_status(response.status(), false)?;
        let list: DropboxList = response.json().await.map_err(|_| FAILED.to_owned())?;
        Ok(list
            .entries
            .into_iter()
            .find(|entry| {
                entry.name == file_name(target) && entry.tag.as_deref() != Some("deleted")
            }))
    }
}

impl Transport for DropboxTransport {
    async fn version(
        &self,
        target: &SyncTarget<'_>,
        _path: &Path,
    ) -> Result<String, String> {
        self.check_account(target)?;
        Ok(self
            .find(target)
            .await?
            .and_then(|entry| entry.rev)
            .unwrap_or_default())
    }

    async fn fetch(
        &self,
        target: &SyncTarget<'_>,
        path: &Path,
    ) -> Result<String, String> {
        self.check_account(target)?;
        let Some(entry) = self.find(target).await? else {
            return Ok(String::new());
        };
        let token = self.session.access_token().await?;
        let argument = serde_json::json!({ "path": format!("/{}", file_name(target)) });
        let http = oauth_common::http_client(60, FAILED)?;
        let response = http
            .post(format!("{DROPBOX_CONTENT_URL}/files/download"))
            .bearer_auth(&token)
            .header("Dropbox-API-Arg", argument.to_string())
            .send()
            .await
            .map_err(|_| FAILED.to_owned())?;
        let status = response.status();
        if status.as_u16() == 409 {
            // The file is gone; there is nothing to merge with.
            return Ok(String::new());
        }
        check_status(status, false)?;
        let bytes = response.bytes().await.map_err(|_| FAILED.to_owned())?;
        std::fs::write(path, &bytes).map_err(|_| FAILED.to_owned())?;
        Ok(entry.rev.unwrap_or_default())
    }

    async fn save(
        &self,
        target: &SyncTarget<'_>,
        path: &Path,
        version: Option<&str>
    ) -> Result<String, String> {
        self.check_account(target)?;
        let bytes = std::fs::read(path).map_err(|_| FAILED.to_owned())?;
        let token = self.session.access_token().await?;
        let existing = self.find(target).await?;
        let mode = match (existing, version) {
            (Some(entry), Some(expected)) => {
                if entry.rev.as_deref() != Some(expected) {
                    return Err(CONFLICT.to_owned());
                }
                serde_json::json!({ ".tag": "update", "update": entry.rev.clone().unwrap_or_default() })
            }
            (Some(_), None) => {
                // The file appeared while the snapshot was being made.
                return Err(CONFLICT.to_owned());
            }
            (None, _) => serde_json::json!("add"),
        };
        let argument = serde_json::json!({
            "path": format!("/{}", file_name(target)),
            "mode": mode,
            "autorename": false,
            "mute": true,
        });
        let http = oauth_common::http_client(60, FAILED)?;
        let response = http
            .post(format!("{DROPBOX_CONTENT_URL}/files/upload"))
            .bearer_auth(&token)
            .header("Dropbox-API-Arg", argument.to_string())
            .header("Content-Type", "application/octet-stream")
            .body(bytes)
            .send()
            .await
            .map_err(|_| FAILED.to_owned())?;
        let status = response.status();
        if status.as_u16() == 409 {
            // Somebody else wrote the file first.
            return Err(CONFLICT.to_owned());
        }
        check_status(status, false)?;
        let file: DropboxFile = response.json().await.map_err(|_| FAILED.to_owned())?;
        Ok(file.rev)
    }

    async fn fetch_shard(
        &self,
        target: &SyncTarget<'_>,
        asset_name: &str,
    ) -> Result<Option<Vec<u8>>, String> {
        self.check_account(target)?;
        load_named_asset(&self.session, asset_name).await
    }

    async fn save_shard(
        &self,
        target: &SyncTarget<'_>,
        asset_name: &str,
        bytes: Vec<u8>,
    ) -> Result<(), String> {
        self.check_account(target)?;
        store_named_asset(&self.session, asset_name, bytes).await
    }

    async fn save_shard_file(
        &self,
        target: &SyncTarget<'_>,
        asset_name: &str,
        path: &Path,
    ) -> Result<(), String> {
        self.check_account(target)?;
        store_named_asset_file(&self.session, asset_name, path).await
    }

    async fn delete_shard(
        &self,
        target: &SyncTarget<'_>,
        asset_name: &str,
    ) -> Result<(), String> {
        self.check_account(target)?;
        remove_named_asset(&self.session, asset_name).await
    }

    async fn save_shard_reader(
        &self,
        target: &SyncTarget<'_>,
        asset_name: &str,
        size: u64,
        read: &(dyn Fn(usize, usize) -> Result<Vec<u8>, String> + Sync),
    ) -> Result<(), String> {
        self.check_account(target)?;
        store_named_asset_reader(&self.session, asset_name, size, read).await
    }
}

/// Turn an answer of the cloud into a reason to give up.
fn check_status(status: reqwest::StatusCode, conflict: bool) -> Result<(), String> {
    match status.as_u16() {
        200..=299 => Ok(()),
        401 | 403 => Err(EXPIRED.to_owned()),
        409 | 412 if conflict => Err(CONFLICT.to_owned()),
        _ => Err(FAILED.to_owned()),
    }
}

/// A new Google token for an account that signed in before.
async fn refresh_google(refresh_token: &str) -> Result<(String, u64), String> {
    #[cfg(target_os = "ios")]
    {
        let token = crate::credentials::ios_google::drive_token(Some(refresh_token))
            .await
            .map_err(|err| err.to_owned())?;
        return Ok((token.access_token, token.expires_in.unwrap_or(3600)));
    }
    #[cfg(not(target_os = "ios"))]
    {
        let client_id = google_oauth::client_id().ok_or(NOT_CONFIGURED.to_owned())?;
        let client_secret = google_oauth::client_secret().ok_or(NOT_CONFIGURED.to_owned())?;
        #[derive(Deserialize)]
        struct Refreshed {
            access_token: String,
            expires_in: Option<u64>,
        }
        let http = oauth_common::http_client(30, FAILED)?;
        let response = http
            .post(GOOGLE_TOKEN_URL)
            .form(&[
                ("client_id", client_id),
                ("client_secret", client_secret),
                ("refresh_token", refresh_token),
                ("grant_type", "refresh_token"),
            ])
            .send()
            .await
            .map_err(|_| FAILED.to_owned())?;
        if !response.status().is_success() {
            return Err(EXPIRED.to_owned());
        }
        let token: Refreshed = response.json().await.map_err(|_| FAILED.to_owned())?;
        Ok((token.access_token, token.expires_in.unwrap_or(3600)))
    }
}

/// A new Dropbox token for an account that signed in before.
async fn refresh_dropbox(refresh_token: &str) -> Result<(String, u64), String> {
    let client_id = dropbox_oauth::app_key().ok_or(NOT_CONFIGURED.to_owned())?;
    #[derive(Deserialize)]
    struct Refreshed {
        access_token: String,
        expires_in: Option<u64>,
    }
    let http = oauth_common::http_client(30, FAILED)?;
    let response = http
        .post(dropbox_oauth::TOKEN_URL)
        .form(&[
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh_token),
            ("client_id", client_id.as_str()),
        ])
        .send()
        .await
        .map_err(|_| FAILED.to_owned())?;
    if !response.status().is_success() {
        return Err(EXPIRED.to_owned());
    }
    let token: Refreshed = response.json().await.map_err(|_| FAILED.to_owned())?;
    Ok((token.access_token, token.expires_in.unwrap_or(14_400)))
}

/// The name of the account behind a Google token.
async fn google_account(access_token: &str) -> Result<(String, Option<String>), String> {
    #[derive(Deserialize)]
    struct User {
        sub: String,
        email: Option<String>,
    }
    let http = oauth_common::http_client(30, FAILED)?;
    let response = http
        .get(DRIVE_USERINFO_URL)
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|_| FAILED.to_owned())?;
    check_status(response.status(), false)?;
    let user: User = response.json().await.map_err(|_| FAILED.to_owned())?;
    if user.sub.is_empty() || user.sub.len() > 255 {
        return Err(FAILED.to_owned());
    }
    Ok((user.sub, user.email))
}

/// The keyring entry the token of one cloud is kept in.
fn credential_entry(app: &AppHandle, provider: Provider) -> Result<Entry, String> {
    oauth_common::keyring_entry(app, "cloud-library", provider.name()).map_err(|_| STORAGE.to_owned())
}

/// The cloud that is connected, if there is one.
fn connected_provider(app: &AppHandle) -> Result<Option<(Provider, Credential)>, String> {
    for provider in [Provider::Drive, Provider::Dropbox] {
        let entry = credential_entry(app, provider)?;
        let credential =
            oauth_common::load_secret::<Credential>(&entry).map_err(|_| STORAGE.to_owned())?;
        if let Some(credential) = credential {
            return Ok(Some((provider, credential)));
        }
    }
    Ok(None)
}

/// The state of the cloud sync.
async fn status(app: &AppHandle, db: &DbState) -> Result<CloudLibraryStatus, String> {
    // iOS uses ASWebAuthenticationSession with its native iOS client ID (no secret),
    // and Android can fall back to Google Play Services AuthorizationClient, so Drive
    // sync is always supported on mobile even without a desktop OAuth secret baked in.
    let drive_supported = if cfg!(any(target_os = "ios", target_os = "android")) {
        true
    } else {
        google_oauth::client_id().is_some() && google_oauth::client_secret().is_some()
    };
    let mut status = CloudLibraryStatus {
        drive_supported,
        dropbox_supported: dropbox_oauth::app_key().is_some(),
        ..Default::default()
    };
    let Some((provider, credential)) = connected_provider(app)? else {
        return Ok(status);
    };
    status.provider = Some(provider.name().to_owned());
    status.account = Some(
        credential
            .label
            .clone()
            .unwrap_or_else(|| credential.subject.clone()),
    );
    status.account_id = Some(credential.subject.clone());
    status.connected = true;
    let stats = local::stats_key(db).map_err(|error| error.to_owned())?;
    let key = library_sync::baseline_key(provider.name(), &stats, &credential.subject);
    let conn = db.0.lock().map_err(|_| "cloudDatabase".to_owned())?;
    status.last_sync = library_sync::read_kv::<library_sync::Baseline>(&conn, &key)
        .ok()
        .flatten()
        .and_then(|baseline| baseline.last_sync);
    Ok(status)
}

/// What the settings panel needs to know about the cloud sync.
#[tauri::command]
pub async fn cloud_library_status(
    app: AppHandle,
    db: tauri::State<'_, DbState>,
) -> Result<CloudLibraryStatus, String> {
    status(&app, &db).await
}

/// Connect a cloud to the library.
#[tauri::command]
pub async fn cloud_library_connect(
    app: AppHandle,
    db: tauri::State<'_, DbState>,
    provider: String,
) -> Result<CloudLibraryStatus, String> {
    let provider = Provider::parse(&provider)?;
    let credential = match provider {
        Provider::Drive => sign_in_drive(&app).await?,
        Provider::Dropbox => sign_in_dropbox(&app).await?,
    };
    let entry = credential_entry(&app, provider)?;
    oauth_common::save_secret(&entry, &credential).map_err(|_| STORAGE.to_owned())?;
    status(&app, &db).await
}

/// Cancel an in-flight cloud OAuth browser sign-in so the UI never stays blocked.
#[tauri::command]
pub async fn cloud_library_cancel_connect(app: AppHandle) {
    dropbox_oauth::cancel_authorize(&app);
    #[cfg(target_os = "ios")]
    crate::credentials::ios_google::cancel_gemini();
    #[cfg(target_os = "android")]
    crate::credentials::android_google::cancel_gemini(&app).await;
}

/// Let go of the cloud the library is kept in.
#[tauri::command]
pub async fn cloud_library_disconnect(
    app: AppHandle,
    db: tauri::State<'_, DbState>,
) -> Result<CloudLibraryStatus, String> {
    if let Some((provider, _)) = connected_provider(&app)? {
        let entry = credential_entry(&app, provider)?;
        oauth_common::delete_secret(&entry).map_err(|_| STORAGE.to_owned())?;
    }
    status(&app, &db).await
}

/// Sync the library with the cloud it is kept in.
#[tauri::command]
pub async fn cloud_library_sync(
    app: AppHandle,
    db: tauri::State<'_, DbState>,
) -> Result<CloudLibraryStatus, String> {
    let Some((provider, credential)) = connected_provider(&app)? else {
        return Err(NOT_CONNECTED.to_owned());
    };
    let subject = credential.subject.clone();
    let stats = local::stats_key(&db).map_err(|error| error.to_owned())?;
    let entry = credential_entry(&app, provider)?;
    let guard = || -> Result<(), String> { Ok(()) };
    // Phones keep the translations they generate as a temporary reading
    // aid only: they still receive every translation the cloud carries,
    // but they never upload their own. The desktop remains the device
    // that produces the authoritative whole-book translations.
    let publish_translations = !(cfg!(target_os = "ios") || cfg!(target_os = "android"));
    // The books' comic archives live beside the database; the sync hands
    // downloaded archives back to this folder and reads the local ones from
    // here when uploading.
    let archives = crate::comic_archive::archives_root(&app).unwrap_or_default();
    let changed = match provider {
        Provider::Drive => {
            let transport = DriveTransport {
                session: Session::new(
                    provider,
                    entry,
                    credential,
                    #[cfg(target_os = "android")]
                    app.clone(),
                ),
            };
            library_sync::sync_with_role(
                &transport,
                &db,
                &stats,
                &subject,
                provider.name(),
                &guard,
                Some(archives.as_path()),
                publish_translations,
            )
            .await?
        }
        Provider::Dropbox => {
            let transport = DropboxTransport {
                session: Session::new(
                    provider,
                    entry,
                    credential,
                    #[cfg(target_os = "android")]
                    app.clone(),
                ),
            };
            library_sync::sync_with_role(
                &transport,
                &db,
                &stats,
                &subject,
                provider.name(),
                &guard,
                Some(archives.as_path()),
                publish_translations,
            )
            .await?
        }
    };
    let mut status = status(&app, &db).await?;
    status.library_changed = changed;
    Ok(status)
}

fn validate_named_asset_name(name: &str) -> Result<(), String> {
    let allowed_prefix = name.starts_with("plip-audiobook-v1-")
        || name.starts_with("plip-book-v1-")
        || name.starts_with("plip-comic-v1-")
        || name.starts_with("plip-pdf-v1-")
        || name.starts_with("plip-trans-v1-")
        || name.starts_with("plip-part-v1-")
        || name.starts_with("plip-parts-v1-");
    if !allowed_prefix || name.len() > 160 {
        return Err("invalidAssetName".to_owned());
    }
    if name.contains("..")
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err("invalidAssetName".to_owned());
    }
    Ok(())
}

/// The manifest that lists the parts one big asset was split into.
///
/// The manifest travels under its own name; each part under a name that
/// carries the index of the part, so a download knows how many parts to
/// expect and can refuse a manifest that does not match them.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct AssetPartsManifest {
    version: u8,
    /// The name of the asset the parts belong to.
    asset: String,
    /// The digest of the whole asset, so a download can check the parts.
    digest: String,
    /// The size of the whole asset in bytes.
    size: u64,
    /// The names of the parts, in order.
    parts: Vec<String>,
}

/// The name of the manifest of one asset.
fn asset_manifest_name(asset_name: &str) -> String {
    format!("plip-parts-v1-{}.json", digest_bytes(asset_name.as_bytes()))
}

/// The name of one part of an asset.
fn asset_part_name(asset_name: &str, index: usize) -> String {
    format!(
        "plip-part-v1-{}-{:04}.bin",
        digest_bytes(asset_name.as_bytes()),
        index
    )
}

fn digest_bytes(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
}

/// The parts one asset was split into.
///
/// The split is a plain chunking of the bytes, so the parts can be rejoined
/// in order without reading anything else.
fn asset_parts(bytes: &[u8]) -> Vec<&[u8]> {
    bytes.chunks(ASSET_PART_BYTES).collect()
}

/// Store one asset, split into parts when it is too big for a single upload.
///
/// The parts and the manifest that names them are ordinary named assets, so
/// the same two clouds carry them without knowing anything about parts.
async fn store_named_asset(
    session: &Session,
    asset_name: &str,
    bytes: Vec<u8>,
) -> Result<(), String> {
    validate_named_asset_name(asset_name)?;
    if bytes.len() <= ASSET_PART_BYTES {
        match session.provider {
            Provider::Drive => drive_upload_named(session, asset_name, bytes).await?,
            Provider::Dropbox => dropbox_upload_named(session, asset_name, bytes).await?,
        }
    } else {
        let mut parts = Vec::new();
        for (index, part) in asset_parts(&bytes).into_iter().enumerate() {
            let name = asset_part_name(asset_name, index);
            match session.provider {
                Provider::Drive => drive_upload_named(session, &name, part.to_vec()).await?,
                Provider::Dropbox => dropbox_upload_named(session, &name, part.to_vec()).await?,
            }
            parts.push(name);
        }
        let manifest = AssetPartsManifest {
            version: 1,
            asset: asset_name.to_owned(),
            digest: digest_bytes(&bytes),
            size: bytes.len() as u64,
            parts,
        };
        let manifest_bytes =
            serde_json::to_vec(&manifest).map_err(|_| FAILED.to_owned())?;
        let manifest_name = asset_manifest_name(asset_name);
        match session.provider {
            Provider::Drive => drive_upload_named(session, &manifest_name, manifest_bytes).await?,
            Provider::Dropbox => {
                dropbox_upload_named(session, &manifest_name, manifest_bytes).await?
            }
        }
    }
    Ok(())
}

/// Store one asset that lives in a file, split into parts when it is too big.
///
/// The file is read in pieces, so an asset far larger than the memory of the
/// device still travels; the parts are the same named assets the single-shot
/// upload uses.
async fn store_named_asset_file(
    session: &Session,
    asset_name: &str,
    path: &Path,
) -> Result<(), String> {
    validate_named_asset_name(asset_name)?;
    let size = std::fs::metadata(path)
        .map_err(|_| FAILED.to_owned())?
        .len();
    if size <= ASSET_PART_BYTES as u64 {
        let bytes = std::fs::read(path).map_err(|_| FAILED.to_owned())?;
        return store_named_asset(session, asset_name, bytes).await;
    }
    let mut parts = Vec::new();
    let mut index = 0usize;
    let mut file = std::fs::File::open(path).map_err(|_| FAILED.to_owned())?;
    loop {
        let mut part = vec![0u8; ASSET_PART_BYTES];
        let mut filled = 0usize;
        while filled < ASSET_PART_BYTES {
            let read = file
                .read(&mut part[filled..])
                .map_err(|_| FAILED.to_owned())?;
            if read == 0 {
                break;
            }
            filled += read;
        }
        if filled == 0 {
            break;
        }
        part.truncate(filled);
        let name = asset_part_name(asset_name, index);
        match session.provider {
            Provider::Drive => drive_upload_named(session, &name, part).await?,
            Provider::Dropbox => dropbox_upload_named(session, &name, part).await?,
        }
        parts.push(name);
        index += 1;
        if filled < ASSET_PART_BYTES {
            break;
        }
    }
    let digest = digest_of_file(path)?;
    let manifest = AssetPartsManifest {
        version: 1,
        asset: asset_name.to_owned(),
        digest,
        size,
        parts,
    };
    let manifest_bytes = serde_json::to_vec(&manifest).map_err(|_| FAILED.to_owned())?;
    let manifest_name = asset_manifest_name(asset_name);
    match session.provider {
        Provider::Drive => drive_upload_named(session, &manifest_name, manifest_bytes).await?,
        Provider::Dropbox => dropbox_upload_named(session, &manifest_name, manifest_bytes).await?,
    }
    Ok(())
}

/// The digest of a file, read in pieces.
fn digest_of_file(path: &Path) -> Result<String, String> {
    use sha2::Digest;
    let mut file = std::fs::File::open(path).map_err(|_| FAILED.to_owned())?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 1024 * 1024];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|_| FAILED.to_owned())?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

/// Store one asset whose bytes are read on demand, split into parts when it
/// is too big for a single upload.
///
/// The original PDF of a book lives in the database and can be far larger
/// than the memory of the device, so the caller hands over a reader that
/// serves one chunk at a time. The parts are the same named assets the
/// single-shot upload uses.
async fn store_named_asset_reader(
    session: &Session,
    asset_name: &str,
    size: u64,
    read: &(dyn Fn(usize, usize) -> Result<Vec<u8>, String> + Sync),
) -> Result<(), String> {
    validate_named_asset_name(asset_name)?;
    if size == 0 {
        return Err(FAILED.to_owned());
    }
    if size <= ASSET_PART_BYTES as u64 {
        let bytes = read(0, size as usize)?;
        return store_named_asset(session, asset_name, bytes).await;
    }
    let mut parts = Vec::new();
    let mut index = 0usize;
    let mut offset = 0usize;
    let mut hasher = Sha256::new();
    while (offset as u64) < size {
        let want = ASSET_PART_BYTES.min((size - offset as u64) as usize);
        let chunk = read(offset, want)?;
        if chunk.is_empty() {
            break;
        }
        hasher.update(&chunk);
        let name = asset_part_name(asset_name, index);
        match session.provider {
            Provider::Drive => drive_upload_named(session, &name, chunk).await?,
            Provider::Dropbox => dropbox_upload_named(session, &name, chunk).await?,
        }
        parts.push(name);
        index += 1;
        offset += want;
    }
    let manifest = AssetPartsManifest {
        version: 1,
        asset: asset_name.to_owned(),
        digest: format!("{:x}", hasher.finalize()),
        size,
        parts,
    };
    let manifest_bytes = serde_json::to_vec(&manifest).map_err(|_| FAILED.to_owned())?;
    let manifest_name = asset_manifest_name(asset_name);
    match session.provider {
        Provider::Drive => drive_upload_named(session, &manifest_name, manifest_bytes).await?,
        Provider::Dropbox => dropbox_upload_named(session, &manifest_name, manifest_bytes).await?,
    }
    Ok(())
}

/// Read one asset back, joining the parts when it was split.
async fn load_named_asset(
    session: &Session,
    asset_name: &str,
) -> Result<Option<Vec<u8>>, String> {
    validate_named_asset_name(asset_name)?;
    let manifest_name = asset_manifest_name(asset_name);
    let manifest_bytes = match session.provider {
        Provider::Drive => drive_download_named(session, &manifest_name).await?,
        Provider::Dropbox => dropbox_download_named(session, &manifest_name).await?,
    };
    if let Some(manifest_bytes) = manifest_bytes {
        let manifest: AssetPartsManifest =
            serde_json::from_slice(&manifest_bytes).map_err(|_| FAILED.to_owned())?;
        if manifest.version != 1 || manifest.asset != asset_name {
            return Err(FAILED.to_owned());
        }
        let mut bytes = Vec::with_capacity(manifest.size as usize);
        for part in &manifest.parts {
            let part_bytes = match session.provider {
                Provider::Drive => drive_download_named(session, part).await?,
                Provider::Dropbox => dropbox_download_named(session, part).await?,
            };
            let Some(part_bytes) = part_bytes else {
                return Err(FAILED.to_owned());
            };
            bytes.extend_from_slice(&part_bytes);
        }
        if bytes.len() as u64 != manifest.size || digest_bytes(&bytes) != manifest.digest {
            return Err(FAILED.to_owned());
        }
        return Ok(Some(bytes));
    }
    match session.provider {
        Provider::Drive => drive_download_named(session, asset_name).await,
        Provider::Dropbox => dropbox_download_named(session, asset_name).await,
    }
}

/// Remove an asset and, when it was split, its parts and its manifest.
async fn remove_named_asset(session: &Session, asset_name: &str) -> Result<(), String> {
    validate_named_asset_name(asset_name)?;
    let manifest_name = asset_manifest_name(asset_name);
    let manifest_bytes = match session.provider {
        Provider::Drive => drive_download_named(session, &manifest_name).await?,
        Provider::Dropbox => dropbox_download_named(session, &manifest_name).await?,
    };
    if let Some(manifest_bytes) = manifest_bytes {
        if let Ok(manifest) =
            serde_json::from_slice::<AssetPartsManifest>(&manifest_bytes)
        {
            for part in &manifest.parts {
                match session.provider {
                    Provider::Drive => drive_delete_named(session, part).await?,
                    Provider::Dropbox => dropbox_delete_named(session, part).await?,
                }
            }
        }
        match session.provider {
            Provider::Drive => drive_delete_named(session, &manifest_name).await?,
            Provider::Dropbox => dropbox_delete_named(session, &manifest_name).await?,
        }
    }
    match session.provider {
        Provider::Drive => drive_delete_named(session, asset_name).await?,
        Provider::Dropbox => dropbox_delete_named(session, asset_name).await?,
    }
    Ok(())
}

async fn drive_find_named_file(session: &Session, name: &str) -> Result<Option<DriveFile>, String> {
    let token = session.access_token().await?;
    let query = format!("name = '{name}' and trashed = false");
    let http = oauth_common::http_client(30, FAILED)?;
    let response = http
        .get(DRIVE_FILES_URL)
        .query(&[
            ("spaces", "appDataFolder"),
            ("fields", "files(id,name,version,modifiedTime)"),
            ("q", query.as_str()),
        ])
        .bearer_auth(&token)
        .send()
        .await
        .map_err(|_| FAILED.to_owned())?;
    check_status(response.status(), false)?;
    let files: DriveFiles = response.json().await.map_err(|_| FAILED.to_owned())?;
    Ok(files.files.into_iter().next())
}

async fn drive_upload_named(session: &Session, asset_name: &str, bytes: Vec<u8>) -> Result<(), String> {
    let token = session.access_token().await?;
    let existing = drive_find_named_file(session, asset_name).await?;
    let http = oauth_common::http_client(180, FAILED)?;
    let response = if let Some(file) = existing {
        http.patch(format!("{DRIVE_UPLOAD_URL}/{}", file.id))
            .query(&[("uploadType", "media")])
            .bearer_auth(&token)
            .header("Content-Type", "application/octet-stream")
            .body(bytes)
            .send()
            .await
            .map_err(|_| FAILED.to_owned())?
    } else {
        let metadata = serde_json::json!({
            "name": asset_name,
            "parents": ["appDataFolder"],
        });
        let form = reqwest::multipart::Form::new()
            .part(
                "metadata",
                reqwest::multipart::Part::text(metadata.to_string())
                    .mime_str("application/json")
                    .map_err(|_| FAILED.to_owned())?,
            )
            .part(
                "file",
                reqwest::multipart::Part::bytes(bytes)
                    .mime_str("application/octet-stream")
                    .map_err(|_| FAILED.to_owned())?,
            );
        http.post(DRIVE_UPLOAD_URL)
            .query(&[("uploadType", "multipart")])
            .bearer_auth(&token)
            .multipart(form)
            .send()
            .await
            .map_err(|_| FAILED.to_owned())?
    };
    check_status(response.status(), false)?;
    Ok(())
}

async fn drive_download_named(session: &Session, asset_name: &str) -> Result<Option<Vec<u8>>, String> {
    let Some(file) = drive_find_named_file(session, asset_name).await? else {
        return Ok(None);
    };
    let token = session.access_token().await?;
    let http = oauth_common::http_client(180, FAILED)?;
    let response = http
        .get(format!("{DRIVE_FILES_URL}/{}", file.id))
        .query(&[("alt", "media")])
        .bearer_auth(&token)
        .send()
        .await
        .map_err(|_| FAILED.to_owned())?;
    let status = response.status();
    if status.as_u16() == 404 {
        return Ok(None);
    }
    check_status(status, false)?;
    let bytes = response.bytes().await.map_err(|_| FAILED.to_owned())?;
    Ok(Some(bytes.to_vec()))
}

async fn drive_delete_named(session: &Session, asset_name: &str) -> Result<(), String> {
    let Some(file) = drive_find_named_file(session, asset_name).await? else {
        return Ok(());
    };
    let token = session.access_token().await?;
    let http = oauth_common::http_client(60, FAILED)?;
    let response = http
        .delete(format!("{DRIVE_FILES_URL}/{}", file.id))
        .bearer_auth(&token)
        .send()
        .await
        .map_err(|_| FAILED.to_owned())?;
    let status = response.status();
    if status.as_u16() == 404 {
        return Ok(());
    }
    check_status(status, false)?;
    Ok(())
}

async fn dropbox_upload_named(session: &Session, asset_name: &str, bytes: Vec<u8>) -> Result<(), String> {
    let token = session.access_token().await?;
    let argument = serde_json::json!({
        "path": format!("/{asset_name}"),
        "mode": "overwrite",
        "autorename": false,
        "mute": true,
    });
    let http = oauth_common::http_client(180, FAILED)?;
    let response = http
        .post(format!("{DROPBOX_CONTENT_URL}/files/upload"))
        .bearer_auth(&token)
        .header("Dropbox-API-Arg", argument.to_string())
        .header("Content-Type", "application/octet-stream")
        .body(bytes)
        .send()
        .await
        .map_err(|_| FAILED.to_owned())?;
    check_status(response.status(), false)?;
    Ok(())
}

async fn dropbox_download_named(session: &Session, asset_name: &str) -> Result<Option<Vec<u8>>, String> {
    let token = session.access_token().await?;
    let argument = serde_json::json!({ "path": format!("/{asset_name}") });
    let http = oauth_common::http_client(180, FAILED)?;
    let response = http
        .post(format!("{DROPBOX_CONTENT_URL}/files/download"))
        .bearer_auth(&token)
        .header("Dropbox-API-Arg", argument.to_string())
        .send()
        .await
        .map_err(|_| FAILED.to_owned())?;
    let status = response.status();
    if status.as_u16() == 409 {
        return Ok(None);
    }
    check_status(status, false)?;
    let bytes = response.bytes().await.map_err(|_| FAILED.to_owned())?;
    Ok(Some(bytes.to_vec()))
}

async fn dropbox_delete_named(session: &Session, asset_name: &str) -> Result<(), String> {
    let token = session.access_token().await?;
    let http = oauth_common::http_client(60, FAILED)?;
    let response = http
        .post(format!("{DROPBOX_API_URL}/files/delete_v2"))
        .bearer_auth(&token)
        .header("Content-Type", "application/json")
        .body(serde_json::json!({ "path": format!("/{asset_name}") }).to_string())
        .send()
        .await
        .map_err(|_| FAILED.to_owned())?;
    let status = response.status();
    if status.as_u16() == 409 {
        return Ok(());
    }
    check_status(status, false)?;
    Ok(())
}

/// Upload an independent offline asset (e.g., audiobook chapter pack or manifest)
/// to the user's connected cloud drive without bloating the library snapshot.
pub(crate) async fn upload_named_asset(
    app: &AppHandle,
    asset_name: &str,
    bytes: Vec<u8>,
) -> Result<(), String> {
    validate_named_asset_name(asset_name)?;
    let Some((provider, credential)) = connected_provider(app)? else {
        return Err(NOT_CONNECTED.to_owned());
    };
    let entry = credential_entry(app, provider)?;
    let session = Session::new(
        provider,
        entry,
        credential,
        #[cfg(target_os = "android")]
        app.clone(),
    );
    match provider {
        Provider::Drive => store_named_asset(&session, asset_name, bytes).await,
        Provider::Dropbox => store_named_asset(&session, asset_name, bytes).await,
    }
}

/// Download an independent offline asset from the user's connected cloud drive.
/// Returns `Ok(None)` when the asset does not exist in the cloud yet.
pub(crate) async fn download_named_asset(
    app: &AppHandle,
    asset_name: &str,
) -> Result<Option<Vec<u8>>, String> {
    validate_named_asset_name(asset_name)?;
    let Some((provider, credential)) = connected_provider(app)? else {
        return Err(NOT_CONNECTED.to_owned());
    };
    let entry = credential_entry(app, provider)?;
    let session = Session::new(
        provider,
        entry,
        credential,
        #[cfg(target_os = "android")]
        app.clone(),
    );
    load_named_asset(&session, asset_name).await
}

/// List the names of every independent offline asset the connected cloud
/// holds, so a device can discover results another device left behind
/// (an audiobook manifest, a comic shard) without guessing their names.
///
/// Part files (`plip-part-v1-*`) and part manifests (`plip-parts-v1-*`) are
/// internal machinery and never surface here.
pub(crate) async fn list_named_assets(app: &AppHandle) -> Result<Vec<String>, String> {
    let Some((provider, credential)) = connected_provider(app)? else {
        return Err(NOT_CONNECTED.to_owned());
    };
    let entry = credential_entry(app, provider)?;
    let session = Session::new(
        provider,
        entry,
        credential,
        #[cfg(target_os = "android")]
        app.clone(),
    );
    let names = match provider {
        Provider::Drive => drive_list_named(&session).await?,
        Provider::Dropbox => dropbox_list_named(&session).await?,
    };
    Ok(names
        .into_iter()
        .filter(|name| !name.starts_with("plip-part-v1-") && !name.starts_with("plip-parts-v1-"))
        .collect())
}

/// Every file the connected Drive appDataFolder holds, a page at a time.
async fn drive_list_named(session: &Session) -> Result<Vec<String>, String> {
    let token = session.access_token().await?;
    let http = oauth_common::http_client(60, FAILED)?;
    let mut names = Vec::new();
    let mut page_token: Option<String> = None;
    for _ in 0..40 {
        let mut request = http
            .get(DRIVE_FILES_URL)
            .query(&[
                ("spaces", "appDataFolder"),
                ("fields", "nextPageToken,files(name)"),
                ("pageSize", "1000"),
            ]);
        if let Some(token) = &page_token {
            request = request.query(&[("pageToken", token.as_str())]);
        }
        let response = request
            .bearer_auth(&token)
            .send()
            .await
            .map_err(|_| FAILED.to_owned())?;
        check_status(response.status(), false)?;
        let page: DriveNamePage = response.json().await.map_err(|_| FAILED.to_owned())?;
        names.extend(page.files.into_iter().filter_map(|file| file.name));
        page_token = page.next_page_token;
        if page_token.is_none() {
            break;
        }
    }
    Ok(names)
}

/// Every file the connected Dropbox App Folder holds, a page at a time.
async fn dropbox_list_named(session: &Session) -> Result<Vec<String>, String> {
    let token = session.access_token().await?;
    let http = oauth_common::http_client(60, FAILED)?;
    let mut names = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..40 {
        let mut body = serde_json::json!({ "path": "", "recursive": false });
        if let Some(cursor) = &cursor {
            body["cursor"] = serde_json::Value::String(cursor.clone());
        }
        let response = http
            .post(format!("{DROPBOX_API_URL}/files/list_folder"))
            .bearer_auth(&token)
            .header("Content-Type", "application/json")
            .body(body.to_string())
            .send()
            .await
            .map_err(|_| FAILED.to_owned())?;
        check_status(response.status(), false)?;
        let page: DropboxNamePage = response.json().await.map_err(|_| FAILED.to_owned())?;
        names.extend(
            page.entries
                .into_iter()
                .filter(|entry| entry.tag.as_deref() != Some("deleted"))
                .map(|entry| entry.name),
        );
        cursor = page.has_more.then_some(page.cursor);
        if cursor.is_none() {
            break;
        }
    }
    Ok(names)
}

#[derive(Deserialize)]
struct DriveNamePage {
    #[serde(default)]
    files: Vec<DriveNamedFile>,
    #[serde(default)]
    next_page_token: Option<String>,
}

#[derive(Deserialize)]
struct DriveNamedFile {
    #[serde(default)]
    name: Option<String>,
}

#[derive(Deserialize)]
struct DropboxNamePage {
    entries: Vec<DropboxEntry>,
    #[serde(default)]
    cursor: String,
    #[serde(default)]
    has_more: bool,
}

/// Delete an independent offline asset from the user's connected cloud drive.
pub(crate) async fn delete_named_asset(app: &AppHandle, asset_name: &str) -> Result<(), String> {
    validate_named_asset_name(asset_name)?;
    let Some((provider, credential)) = connected_provider(app)? else {
        return Ok(());
    };
    let entry = credential_entry(app, provider)?;
    let session = Session::new(
        provider,
        entry,
        credential,
        #[cfg(target_os = "android")]
        app.clone(),
    );
    match provider {
        Provider::Drive => remove_named_asset(&session, asset_name).await,
        Provider::Dropbox => remove_named_asset(&session, asset_name).await,
    }
}

/// Sign in to Google and keep a token that can call the Drive API.
async fn sign_in_drive(app: &AppHandle) -> Result<Credential, String> {
    #[cfg(target_os = "ios")]
    {
        let _ = app;
        let token = crate::credentials::ios_google::drive_token(None)
            .await
            .map_err(|error| match error {
                "cancelled" => CANCELLED.to_owned(),
                _ => FAILED.to_owned(),
            })?;
        let (subject, label) = google_account(&token.access_token).await?;
        return Ok(Credential {
            provider: Provider::Drive.name().to_owned(),
            subject,
            label,
            access_token: token.access_token,
            refresh_token: token.refresh_token,
            expires_at: token.expires_in.map(|seconds| now_secs() + seconds),
        });
    }
    #[cfg(not(target_os = "ios"))]
    {
        #[cfg(target_os = "android")]
        if google_oauth::client_secret().is_none() {
            let access_token = crate::credentials::android_google::drive_token(app, None)
                .await
                .map_err(|error| match error {
                    "cancelled" => CANCELLED.to_owned(),
                    _ => FAILED.to_owned(),
                })?;
            let (subject, label) = google_account(&access_token).await?;
            return Ok(Credential {
                provider: Provider::Drive.name().to_owned(),
                subject,
                label,
                access_token,
                refresh_token: None,
                expires_at: Some(now_secs() + 3300),
            });
        }
        let client_id = google_oauth::client_id().ok_or(NOT_CONFIGURED.to_owned())?;
        let client_secret = google_oauth::client_secret().ok_or(NOT_CONFIGURED.to_owned())?;
        let token = google_oauth::authorize(app, client_id, client_secret, DRIVE_SCOPE)
            .await
            .map_err(|error| match error {
                "cancelled" => CANCELLED.to_owned(),
                _ => FAILED.to_owned(),
            })?;
        let (subject, label) = google_account(&token.access_token).await?;
        Ok(Credential {
            provider: Provider::Drive.name().to_owned(),
            subject,
            label,
            access_token: token.access_token,
            refresh_token: token.refresh_token,
            expires_at: token.expires_in.map(|seconds| now_secs() + seconds),
        })
    }
}

/// Sign in to Dropbox and keep a token that can call the files API.
async fn sign_in_dropbox(app: &AppHandle) -> Result<Credential, String> {
    let token = dropbox_oauth::authorize(app)
        .await
        .map_err(|error| match error {
            "cancelled" => CANCELLED.to_owned(),
            _ => FAILED.to_owned(),
        })?;
    Ok(Credential {
        provider: Provider::Dropbox.name().to_owned(),
        subject: token.account_id.clone(),
        label: Some(token.account_id),
        access_token: token.access_token,
        refresh_token: token.refresh_token,
        expires_at: token.expires_in.map(|seconds| now_secs() + seconds),
    })
}

/// The URL the browser is sent to, kept for the tests.
#[cfg(test)]
fn authorization_url(base: &str, pairs: &[(&str, &str)]) -> Result<Url, String> {
    let mut url = Url::parse(base).map_err(|_| FAILED.to_owned())?;
    url.query_pairs_mut().extend_pairs(pairs.iter().copied());
    Ok(url)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_provider_names_are_the_ones_the_frontend_uses() {
        assert_eq!(Provider::parse("drive").unwrap(), Provider::Drive);
        assert_eq!(Provider::parse("dropbox").unwrap(), Provider::Dropbox);
        assert!(Provider::parse("icloud").is_err());
    }

    #[test]
    fn the_snapshot_file_name_follows_the_library() {
        let target = SyncTarget::new("account", "daily_stats:google:abc");
        let name = file_name(&target);
        assert!(name.starts_with("plip-library-v1-"));
        assert!(name.ends_with(".json.gz"));
        assert_eq!(name, file_name(&target));
        let other = SyncTarget::new("account", "daily_stats:dropbox:abc");
        assert_ne!(name, file_name(&other));
    }

    #[test]
    fn the_authorization_url_keeps_the_parameters() {
        let url = authorization_url(
            "https://example.com/authorize",
            &[("client_id", "abc"), ("state", "xyz")],
        )
        .unwrap();
        let query: Vec<(String, String)> = url
            .query_pairs()
            .map(|(key, value)| (key.into_owned(), value.into_owned()))
            .collect();
        assert!(query.contains(&("client_id".to_owned(), "abc".to_owned())));
        assert!(query.contains(&("state".to_owned(), "xyz".to_owned())));
    }
}

/// A run against a real Dropbox account.
///
/// The test signs in the way the app does — a PKCE flow in the browser that
/// comes back to the loopback server — and then moves a library between two
/// temporary databases through the real Dropbox API. The token it produces
/// stays in the keyring entry the app reads, so the app finds the account
/// connected afterwards.
///
/// ```text
/// cargo test --lib cloud_library::live_tests -- --ignored --nocapture
/// ```
///
/// The sync engine, tested between two databases without a cloud account.
///
/// The real sync talks to Google Drive or Dropbox through the `Transport`
/// trait. The trait is small enough that a folder on the disk can stand in
/// for the cloud, so the whole path — the snapshot, the merge, the
/// conflicts, the tombstones — can be exercised without a network and
/// without signing anyone in.
#[cfg(test)]
mod sync_tests {
    use super::*;
    use crate::db::{init_db, DailyReading, DbState};
    use crate::library_sync::{read_kv, sync_with, write_kv, SyncTarget, Transport};
    use rusqlite::{params, Connection, OptionalExtension};
    use serde_json::json;
    use std::path::{Path, PathBuf};
    use std::sync::{Arc, Mutex};

    const DAY: &str = "2026-12-01";

    /// A cloud that keeps its assets in a folder on the disk.
    struct FolderTransport {
        root: PathBuf,
    }

    impl FolderTransport {
        fn new(root: &Path) -> Self {
            std::fs::create_dir_all(root).expect("the folder was not created");
            Self {
                root: root.to_path_buf(),
            }
        }

        fn path_of(&self, target: &SyncTarget<'_>) -> PathBuf {
            self.root.join(file_name(target))
        }
    }

    impl Transport for FolderTransport {
        async fn version(
            &self,
            target: &SyncTarget<'_>,
            _path: &Path,
        ) -> Result<String, String> {
            let stored = self.path_of(target);
            if !stored.is_file() {
                return Ok(String::new());
            }
            // The version is the moment the file was written, so a second
            // write is always a newer version.
            let written = std::fs::metadata(&stored)
                .and_then(|meta| meta.modified())
                .map(|time| {
                    time.duration_since(std::time::UNIX_EPOCH)
                        .map(|span| span.as_nanos().to_string())
                        .unwrap_or_default()
                })
                .unwrap_or_default();
            Ok(written)
        }

        async fn fetch(&self, target: &SyncTarget<'_>, path: &Path) -> Result<String, String> {
            let stored = self.path_of(target);
            if !stored.is_file() {
                // The core asks for the cloud's copy on every run, even when
                // there is none yet. An empty version says "nothing there".
                return Ok(String::new());
            }
            std::fs::copy(&stored, path).map_err(|error| error.to_string())?;
            self.version(target, path).await
        }

        async fn save(
            &self,
            target: &SyncTarget<'_>,
            path: &Path,
            version: Option<&str>,
        ) -> Result<String, String> {
            let stored = self.path_of(target);
            // A version that is not the one the core read means somebody else
            // wrote in between, and the core has to be told.
            if let (Some(expected), Some(current)) =
                (version, self.version(target, path).await.ok())
            {
                if !expected.is_empty() && !current.is_empty() && expected != current {
                    return Err(CONFLICT.to_owned());
                }
            }
            std::fs::copy(path, &stored).map_err(|error| error.to_string())?;
            self.version(target, path).await
        }

        async fn fetch_shard(
            &self,
            _target: &SyncTarget<'_>,
            asset_name: &str,
        ) -> Result<Option<Vec<u8>>, String> {
            let stored = self.root.join(asset_name);
            if !stored.is_file() {
                return Ok(None);
            }
            std::fs::read(&stored)
                .map(Some)
                .map_err(|error| error.to_string())
        }

        async fn save_shard(
            &self,
            _target: &SyncTarget<'_>,
            asset_name: &str,
            bytes: Vec<u8>,
        ) -> Result<(), String> {
            std::fs::write(self.root.join(asset_name), bytes)
                .map_err(|error| error.to_string())
        }

        async fn save_shard_file(
            &self,
            _target: &SyncTarget<'_>,
            asset_name: &str,
            path: &Path,
        ) -> Result<(), String> {
            std::fs::copy(path, self.root.join(asset_name))
                .map(|_| ())
                .map_err(|error| error.to_string())
        }

        async fn delete_shard(
            &self,
            _target: &SyncTarget<'_>,
            asset_name: &str,
        ) -> Result<(), String> {
            let stored = self.root.join(asset_name);
            if stored.is_file() {
                std::fs::remove_file(&stored).map_err(|error| error.to_string())?;
            }
            Ok(())
        }

        async fn save_shard_reader(
            &self,
            _target: &SyncTarget<'_>,
            asset_name: &str,
            size: u64,
            read: &(dyn Fn(usize, usize) -> Result<Vec<u8>, String> + Sync),
        ) -> Result<(), String> {
            let mut bytes = Vec::with_capacity(size as usize);
            let mut offset = 0usize;
            while (offset as u64) < size {
                let chunk = read(offset, 1024 * 1024)?;
                if chunk.is_empty() {
                    break;
                }
                bytes.extend_from_slice(&chunk);
                offset += chunk.len();
            }
            std::fs::write(self.root.join(asset_name), bytes)
                .map_err(|error| error.to_string())
        }
    }

    fn open_library(root: &Path) -> DbState {
        DbState(Arc::new(Mutex::new(
            init_db(root.to_path_buf()).expect("the library was not opened"),
        )))
    }

    fn add_book(conn: &Connection, id: &str, updated: i64) {
        let chapter = format!("{id}-0");
        let meta = json!({ "id": id, "totalChapters": 1, "isPrivate": false, "lastReadAt": updated });
        let body = json!({ "id": chapter, "bookId": id, "index": 0, "blocks": [] });
        conn.execute(
            "INSERT OR REPLACE INTO books VALUES (?1, ?2, ?3)",
            params![id, updated, meta.to_string()],
        )
        .unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO chapters VALUES (?1, ?2, 0, ?3)",
            params![chapter, id, body.to_string()],
        )
        .unwrap();
    }

    /// A PDF book with its original file, the way the app stores one.
    fn add_pdf_book(conn: &Connection, id: &str, updated: i64, pdf: &[u8]) {
        add_book(conn, id, updated);
        conn.execute(
            "UPDATE books SET data = json_set(data, '$.format', 'pdf') WHERE id = ?1",
            [id],
        )
        .unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO original_pdfs (book_id, data) VALUES (?1, ?2)",
            params![id, pdf],
        )
        .unwrap();
    }

    fn original_pdf(conn: &Connection, id: &str) -> Option<Vec<u8>> {
        conn.query_row(
            "SELECT data FROM original_pdfs WHERE book_id = ?1",
            [id],
            |row| row.get(0),
        )
        .optional()
        .unwrap()
    }

    fn book_exists(conn: &Connection, id: &str) -> bool {
        conn.query_row("SELECT 1 FROM books WHERE id = ?1", [id], |_| Ok(()))
            .optional()
            .unwrap()
            .is_some()
    }

    fn book_count(conn: &Connection) -> i64 {
        conn.query_row("SELECT COUNT(*) FROM books", [], |row| row.get(0))
            .unwrap()
    }

    fn seconds(conn: &Connection, stats: &str) -> u64 {
        read_kv::<Vec<DailyReading>>(conn, stats)
            .unwrap()
            .unwrap_or_default()
            .into_iter()
            .find(|day| day.date == DAY)
            .map(|day| day.seconds)
            .unwrap_or(0)
    }

    /// Run one sync between the library and the folder that stands in for
    /// the cloud.
    async fn sync(
        db: &DbState,
        transport: &FolderTransport,
        stats: &str,
    ) -> Result<bool, String> {
        let guard = || Ok(());
        sync_with(transport, db, stats, "account-1", "test", &guard, None).await
    }

    /// The same sync, with a folder that stands in for the device's
    /// `ComicArchives` beside the database.
    async fn sync_with_archives(
        db: &DbState,
        transport: &FolderTransport,
        stats: &str,
        archives: &Path,
    ) -> Result<bool, String> {
        let guard = || Ok(());
        sync_with(transport, db, stats, "account-1", "test", &guard, Some(archives)).await
    }

    #[test]
    fn comic_archives_travel_as_shards_between_devices() {
        let cloud = tempfile::tempdir().unwrap();
        let first_dir = tempfile::tempdir().unwrap();
        let second_dir = tempfile::tempdir().unwrap();
        let first_archives = first_dir.path().join("ComicArchives");
        let second_archives = second_dir.path().join("ComicArchives");
        let stats = "daily_stats:test:comics";

        let first = open_library(first_dir.path());
        let second = open_library(second_dir.path());
        let transport = FolderTransport::new(cloud.path());

        {
            let conn = first.0.lock().unwrap();
            add_book(&conn, "comic-book", 100);
            let mut meta: serde_json::Value = conn
                .query_row(
                    "SELECT data FROM books WHERE id = 'comic-book'",
                    [],
                    |row| row.get::<_, String>(0),
                )
                .unwrap()
                .parse()
                .unwrap();
            meta["localComicArchive"] = json!(true);
            conn.execute(
                "UPDATE books SET data = ?1 WHERE id = 'comic-book'",
                params![meta.to_string()],
            )
            .unwrap();
        }
        let zip = b"comic archive bytes".to_vec();
        std::fs::create_dir_all(&first_archives).unwrap();
        std::fs::write(first_archives.join("comic-book.zip"), &zip).unwrap();

        // The first device puts the record and its ZIP into the cloud.
        tauri::async_runtime::block_on(sync_with_archives(
            &first, &transport, stats, &first_archives,
        ))
        .expect("the first sync failed");

        // The shard the cloud holds is the ZIP itself, content-addressed.
        let digest: String = format!("{:x}", Sha256::digest(b"comic-book"));
        let shard = cloud
            .path()
            .join(format!("plip-comic-v1-{}.zip", &digest[..32]));
        assert!(shard.is_file(), "the ZIP shard never reached the cloud");
        assert_eq!(std::fs::read(&shard).unwrap(), zip);

        // The second device receives the record and its pages.
        let changed = tauri::async_runtime::block_on(sync_with_archives(
            &second, &transport, stats, &second_archives,
        ))
        .expect("the second sync failed");
        assert!(changed, "the second device was not told about the comic");
        {
            let conn = second.0.lock().unwrap();
            assert!(book_exists(&conn, "comic-book"), "the comic did not arrive");
            let stored: String = conn
                .query_row(
                    "SELECT data FROM books WHERE id = 'comic-book'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            let parsed: serde_json::Value = serde_json::from_str(&stored).unwrap();
            assert_eq!(parsed["localComicArchive"], json!(true));
        }
        assert_eq!(
            std::fs::read(second_archives.join("comic-book.zip")).unwrap(),
            zip,
            "the ZIP did not land beside the second database"
        );

        // The device deletes the comic; its ZIP goes with it.
        {
            let mut conn = second.0.lock().unwrap();
            let tx = conn.transaction().unwrap();
            crate::db::delete_book(&tx, "comic-book").unwrap();
            tx.commit().unwrap();
        }
        tauri::async_runtime::block_on(sync_with_archives(
            &second, &transport, stats, &second_archives,
        ))
        .expect("the deletion sync failed");
        assert!(
            !second_archives.join("comic-book.zip").exists(),
            "the deleted comic left its ZIP behind"
        );
    }

    #[test]
    fn a_big_asset_travels_in_parts_and_comes_back_whole() {
        // The clouds refuse a single upload of this size, so the asset has to
        // be split; the parts have to come back in the right order.
        let bytes: Vec<u8> = (0..ASSET_PART_BYTES * 2 + 1234)
            .map(|index| (index % 251) as u8)
            .collect();
        let parts = asset_parts(&bytes);
        assert_eq!(parts.len(), 3, "the asset should travel as three parts");
        assert_eq!(parts[0].len(), ASSET_PART_BYTES);
        assert_eq!(parts[2].len(), 1234);

        let rejoined: Vec<u8> = parts
            .iter()
            .flat_map(|part| part.iter().copied())
            .collect();
        assert_eq!(rejoined, bytes, "the parts did not come back in order");

        // The names of the parts and of the manifest are accepted as assets.
        for index in 0..parts.len() {
            validate_named_asset_name(&asset_part_name("plip-comic-v1-abc.zip", index))
                .expect("a part name should be accepted");
        }
        validate_named_asset_name(&asset_manifest_name("plip-comic-v1-abc.zip"))
            .expect("a manifest name should be accepted");
    }

    #[test]
    fn a_book_reaches_the_other_device() {
        let cloud = tempfile::tempdir().unwrap();
        let first_dir = tempfile::tempdir().unwrap();
        let second_dir = tempfile::tempdir().unwrap();
        let stats = "daily_stats:test:library";

        let first = open_library(first_dir.path());
        let second = open_library(second_dir.path());
        let transport = FolderTransport::new(cloud.path());

        {
            let conn = first.0.lock().unwrap();
            add_book(&conn, "book-a", 100);
        }

        // The first device puts the book into the cloud.
        tauri::async_runtime::block_on(sync(&first, &transport, stats))
            .expect("the first sync failed");
        assert_eq!(book_count(&first.0.lock().unwrap()), 1);

        // The second device picks it up.
        tauri::async_runtime::block_on(sync(&second, &transport, stats))
            .expect("the second sync failed");
        let conn = second.0.lock().unwrap();
        assert!(book_exists(&conn, "book-a"), "the book did not arrive");
    }

    #[test]
    fn an_original_pdf_reaches_the_other_device() {
        let cloud = tempfile::tempdir().unwrap();
        let first_dir = tempfile::tempdir().unwrap();
        let second_dir = tempfile::tempdir().unwrap();
        let stats = "daily_stats:test:library";

        let first = open_library(first_dir.path());
        let second = open_library(second_dir.path());
        let transport = FolderTransport::new(cloud.path());

        // A PDF bigger than one upload part, so it has to travel in pieces.
        let pdf: Vec<u8> = (0..(ASSET_PART_BYTES + 4321))
            .map(|index| (index % 251) as u8)
            .collect();
        {
            let conn = first.0.lock().unwrap();
            add_pdf_book(&conn, "pdf-a", 100, &pdf);
        }

        // The first device puts the book and its original file into the cloud.
        tauri::async_runtime::block_on(sync(&first, &transport, stats))
            .expect("the first sync failed");

        // The cloud holds the file as its own asset.
        let assets: Vec<String> = std::fs::read_dir(cloud.path())
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with("plip-pdf-v1-"))
            .collect();
        assert_eq!(assets.len(), 1, "the original PDF did not reach the cloud");

        // The second device picks up the book and the file with it.
        tauri::async_runtime::block_on(sync(&second, &transport, stats))
            .expect("the second sync failed");
        let conn = second.0.lock().unwrap();
        assert!(book_exists(&conn, "pdf-a"), "the book did not arrive");
        let received = original_pdf(&conn, "pdf-a").expect("the original PDF did not arrive");
        assert_eq!(received, pdf, "the original PDF arrived changed");
    }

    #[test]
    fn a_book_changed_on_one_device_reaches_the_other() {
        let cloud = tempfile::tempdir().unwrap();
        let first_dir = tempfile::tempdir().unwrap();
        let second_dir = tempfile::tempdir().unwrap();
        let stats = "daily_stats:test:library";

        let first = open_library(first_dir.path());
        let second = open_library(second_dir.path());
        let transport = FolderTransport::new(cloud.path());

        {
            let conn = first.0.lock().unwrap();
            add_book(&conn, "book-a", 100);
        }
        tauri::async_runtime::block_on(sync(&first, &transport, stats)).unwrap();
        tauri::async_runtime::block_on(sync(&second, &transport, stats)).unwrap();

        // The first device changes the book and puts it into the cloud again.
        {
            let conn = first.0.lock().unwrap();
            add_book(&conn, "book-a", 200);
        }
        tauri::async_runtime::block_on(sync(&first, &transport, stats)).unwrap();

        tauri::async_runtime::block_on(sync(&second, &transport, stats)).unwrap();
        let conn = second.0.lock().unwrap();
        let updated: i64 = conn
            .query_row(
                "SELECT updated_at FROM books WHERE id = ?1",
                ["book-a"],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(updated, 200, "the change did not reach the other device");
    }

    #[test]
    fn a_book_removed_on_one_device_is_removed_on_the_other() {
        let cloud = tempfile::tempdir().unwrap();
        let first_dir = tempfile::tempdir().unwrap();
        let second_dir = tempfile::tempdir().unwrap();
        let stats = "daily_stats:test:library";

        let first = open_library(first_dir.path());
        let second = open_library(second_dir.path());
        let transport = FolderTransport::new(cloud.path());

        {
            let conn = first.0.lock().unwrap();
            add_book(&conn, "book-a", 100);
        }
        tauri::async_runtime::block_on(sync(&first, &transport, stats)).unwrap();
        tauri::async_runtime::block_on(sync(&second, &transport, stats)).unwrap();

        // The first device drops the book.
        {
            let conn = first.0.lock().unwrap();
            conn.execute("DELETE FROM books WHERE id = ?1", ["book-a"])
                .unwrap();
            conn.execute("DELETE FROM chapters WHERE book_id = ?1", ["book-a"])
                .unwrap();
        }
        tauri::async_runtime::block_on(sync(&first, &transport, stats)).unwrap();

        tauri::async_runtime::block_on(sync(&second, &transport, stats)).unwrap();
        let conn = second.0.lock().unwrap();
        assert!(
            !book_exists(&conn, "book-a"),
            "the book stayed on the other device"
        );
    }

    #[test]
    fn the_reading_time_travels_with_the_library() {
        let cloud = tempfile::tempdir().unwrap();
        let first_dir = tempfile::tempdir().unwrap();
        let second_dir = tempfile::tempdir().unwrap();
        let stats = "daily_stats:test:library";

        let first = open_library(first_dir.path());
        let second = open_library(second_dir.path());
        let transport = FolderTransport::new(cloud.path());

        {
            let conn = first.0.lock().unwrap();
            add_book(&conn, "book-a", 100);
            write_kv(
                &conn,
                stats,
                &vec![DailyReading {
                    date: DAY.to_owned(),
                    seconds: 900,
                }],
            )
            .unwrap();
        }
        tauri::async_runtime::block_on(sync(&first, &transport, stats)).unwrap();
        tauri::async_runtime::block_on(sync(&second, &transport, stats)).unwrap();

        let conn = second.0.lock().unwrap();
        assert_eq!(
            seconds(&conn, stats),
            900,
            "the reading time did not travel"
        );
    }

    #[test]
    fn a_second_sync_reports_that_nothing_changed() {
        let cloud = tempfile::tempdir().unwrap();
        let first_dir = tempfile::tempdir().unwrap();
        let stats = "daily_stats:test:library";

        let first = open_library(first_dir.path());
        let transport = FolderTransport::new(cloud.path());

        {
            let conn = first.0.lock().unwrap();
            add_book(&conn, "book-a", 100);
        }
        tauri::async_runtime::block_on(sync(&first, &transport, stats)).unwrap();

        // The second run has nothing new to say.
        let changed = tauri::async_runtime::block_on(sync(&first, &transport, stats)).unwrap();
        assert!(!changed, "a sync with nothing to do reported a change");
    }

    #[test]
    fn large_books_and_translations_sync_via_shards_and_cleanup_on_delete() {
        let cloud = tempfile::tempdir().unwrap();
        let first_dir = tempfile::tempdir().unwrap();
        let second_dir = tempfile::tempdir().unwrap();
        let stats = "daily_stats:test:sharded";

        let first = open_library(first_dir.path());
        let second = open_library(second_dir.path());
        let transport = FolderTransport::new(cloud.path());

        let big_text = "Long chapter body paragraph for sharding test. ".repeat(1100);
        let big_trans = "整书翻译测试段落内容。".repeat(900);
        let trans_key = "book_translation_v1:9:big-novel:zh-CN:0";
        {
            let conn = first.0.lock().unwrap();
            let meta = json!({
                "id": "big-novel",
                "totalChapters": 1,
                "isPrivate": false,
                "lastReadAt": 100
            });
            let body = json!({
                "id": "big-novel-0",
                "bookId": "big-novel",
                "index": 0,
                "blocks": [{ "type": "paragraph", "text": big_text }]
            });
            conn.execute(
                "INSERT OR REPLACE INTO books VALUES (?1, ?2, ?3)",
                params!["big-novel", 100, meta.to_string()],
            )
            .unwrap();
            conn.execute(
                "INSERT OR REPLACE INTO chapters VALUES (?1, ?2, 0, ?3)",
                params!["big-novel-0", "big-novel", body.to_string()],
            )
            .unwrap();
            write_kv(
                &conn,
                trans_key,
                &json!({ "signature": "1:1", "engine": "hy_mt", "paragraphs": { "0": big_trans } }),
            )
            .unwrap();
        }

        // Device 1 uploads: heavy book + translation live in independent shard files.
        tauri::async_runtime::block_on(sync(&first, &transport, stats)).unwrap();
        let files: Vec<String> = std::fs::read_dir(cloud.path())
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert!(
            files.iter().any(|f| f.starts_with("plip-book-v1-") && f.ends_with(".json.gz")),
            "expected book shard file in {files:?}"
        );
        assert!(
            files.iter().any(|f| f.starts_with("plip-trans-v1-") && f.ends_with(".json.gz")),
            "expected translation shard file in {files:?}"
        );

        // Device 2 pulls both shards and gets full chapter + translation.
        let changed = tauri::async_runtime::block_on(sync(&second, &transport, stats)).unwrap();
        assert!(changed);
        {
            let conn = second.0.lock().unwrap();
            assert!(book_exists(&conn, "big-novel"));
            let ch: String = conn
                .query_row("SELECT data FROM chapters WHERE id = 'big-novel-0'", [], |r| r.get(0))
                .unwrap();
            assert!(ch.len() > 40_000);
            let tr = read_kv::<serde_json::Value>(&conn, trans_key)
                .unwrap()
                .expect("translation missing on second device");
            assert!(tr["paragraphs"]["0"].as_str().unwrap().len() > 20_000);
        }

        // Updating only reading progress on Device 2 keeps shards untouched.
        {
            let conn = second.0.lock().unwrap();
            let meta = json!({
                "id": "big-novel",
                "totalChapters": 1,
                "isPrivate": false,
                "lastReadAt": 500
            });
            conn.execute(
                "UPDATE books SET updated_at = 500, data = ?1 WHERE id = 'big-novel'",
                params![meta.to_string()],
            )
            .unwrap();
        }
        tauri::async_runtime::block_on(sync(&second, &transport, stats)).unwrap();
        let first_changed = tauri::async_runtime::block_on(sync(&first, &transport, stats)).unwrap();
        assert!(first_changed);

        // Deleting the book tombstones it and cleans up both cloud shard files.
        {
            let mut conn = first.0.lock().unwrap();
            let tx = conn.transaction().unwrap();
            crate::db::delete_book(&tx, "big-novel").unwrap();
            tx.commit().unwrap();
        }
        tauri::async_runtime::block_on(sync(&first, &transport, stats)).unwrap();
        let remaining: Vec<String> = std::fs::read_dir(cloud.path())
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert!(
            !remaining.iter().any(|f| f.starts_with("plip-book-v1-") || f.starts_with("plip-trans-v1-")),
            "expected shards to be cleaned up on delete, found {remaining:?}"
        );
    }
}

#[cfg(test)]
mod live_tests {
    use super::*;
    use crate::db::{init_db, DailyReading, DbState};
    use crate::library_sync::{read_kv, write_kv};
    use crate::loopback::{wait_for_code, CALLBACK_PATH};
    use rusqlite::{params, Connection, OptionalExtension};
    use serde_json::json;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;
    use tokio::{net::TcpListener, time::timeout};

    const CALLBACK_PORT: u16 = 42871;
    /// The keyring entry the app keeps the Dropbox token in.
    const LIVE_SERVICE: &str = "com.pskishere.plip.cloud-library";
    const DAY: &str = "2026-12-01";

    fn open_browser(url: &str) {
        #[cfg(target_os = "windows")]
        {
            let _ = std::process::Command::new("rundll32")
                .arg("url.dll,FileProtocolHandler")
                .arg(url)
                .spawn();
        }
        #[cfg(target_os = "macos")]
        {
            let _ = std::process::Command::new("open").arg(url).spawn();
        }
        #[cfg(target_os = "linux")]
        {
            let _ = std::process::Command::new("xdg-open").arg(url).spawn();
        }
    }

    /// Sign in to Dropbox the way the app does and keep the token.
    async fn authorize() -> dropbox_oauth::DropboxToken {
        let client_id = dropbox_oauth::app_key().expect("no Dropbox app key");
        let listener = TcpListener::bind(("127.0.0.1", CALLBACK_PORT))
            .await
            .expect("the loopback server did not start");
        let redirect = format!("http://127.0.0.1:{CALLBACK_PORT}{CALLBACK_PATH}");
        let state = oauth_common::random_b64url(32, "state").expect("no state");
        let (verifier, challenge) = oauth_common::pkce_pair(32, "pkce").expect("no pair");
        let mut url = reqwest::Url::parse("https://www.dropbox.com/oauth2/authorize")
            .expect("the address is wrong");
        url.query_pairs_mut().extend_pairs([
            ("client_id", client_id.as_str()),
            ("redirect_uri", redirect.as_str()),
            ("response_type", "code"),
            (
                "scope",
                "files.metadata.read files.content.read files.content.write",
            ),
            ("token_access_type", "offline"),
            ("state", state.as_str()),
            ("code_challenge", challenge.as_str()),
            ("code_challenge_method", "S256"),
        ]);
        println!("\nAllow Plip into Dropbox in the browser that opens now:\n{url}\n");
        open_browser(url.as_str());
        let code = timeout(
            // The sign-in of the app gives up after five minutes; a test run
            // waits longer, so the person at the keyboard has time to answer.
            Duration::from_secs(900),
            wait_for_code(&listener, &redirect, &state, FAILED),
        )
        .await
        .expect("the sign-in timed out")
        .expect("the sign-in failed");
        let http = oauth_common::http_client(30, FAILED).expect("no client");
        http.post("https://api.dropboxapi.com/oauth2/token")
            .form(&[
                ("client_id", client_id.as_str()),
                ("code", code.as_str()),
                ("code_verifier", verifier.as_str()),
                ("redirect_uri", redirect.as_str()),
                ("grant_type", "authorization_code"),
            ])
            .send()
            .await
            .expect("the token request failed")
            .error_for_status()
            .expect("Dropbox refused the code")
            .json::<dropbox_oauth::DropboxToken>()
            .await
            .expect("the token answer was wrong")
    }

    fn credential(token: &dropbox_oauth::DropboxToken) -> Credential {
        Credential {
            provider: Provider::Dropbox.name().to_owned(),
            subject: token.account_id.clone(),
            label: Some(token.account_id.clone()),
            access_token: token.access_token.clone(),
            refresh_token: token.refresh_token.clone(),
            // The token counts as expired on purpose: the first call has to
            // refresh it, the way it does days later in real life.
            expires_at: Some(0),
        }
    }

    fn add_book(conn: &Connection, id: &str, updated: i64) {
        let chapter = format!("{id}-0");
        let meta = json!({ "id": id, "totalChapters": 1, "isPrivate": false, "lastReadAt": updated });
        let body = json!({ "id": chapter, "bookId": id, "index": 0, "blocks": [] });
        conn.execute(
            "INSERT OR REPLACE INTO books VALUES (?1, ?2, ?3)",
            params![id, updated, meta.to_string()],
        )
        .unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO chapters VALUES (?1, ?2, 0, ?3)",
            params![chapter, id, body.to_string()],
        )
        .unwrap();
    }

    fn add_note(conn: &Connection, book: &str, id: &str, updated: u64) {
        let note = json!({ "id": id, "bookId": book, "createdAt": 1, "updatedAt": updated });
        conn.execute(
            "INSERT OR REPLACE INTO annotations VALUES (?1, ?2, ?3)",
            params![id, book, note.to_string()],
        )
        .unwrap();
    }

    fn book_meta(conn: &Connection, id: &str) -> Option<String> {
        conn.query_row("SELECT data FROM books WHERE id = ?1", [id], |row| {
            row.get(0)
        })
        .optional()
        .unwrap()
    }

    fn note_count(conn: &Connection, id: &str) -> i64 {
        conn.query_row(
            "SELECT COUNT(*) FROM annotations WHERE id = ?1",
            [id],
            |row| row.get(0),
        )
        .unwrap()
    }

    fn seconds(conn: &Connection, stats: &str) -> u64 {
        read_kv::<Vec<DailyReading>>(conn, stats)
            .unwrap()
            .unwrap_or_default()
            .into_iter()
            .find(|day| day.date == DAY)
            .map(|day| day.seconds)
            .unwrap_or(0)
    }

    /// Take the snapshot of one library out of the Dropbox folder.
    async fn delete_snapshot(token: &str, stats: &str) -> u16 {
        let name = file_name(&SyncTarget::new("", stats));
        let http = oauth_common::http_client(30, FAILED).unwrap();
        http.post("https://api.dropboxapi.com/2/files/delete_v2")
            .bearer_auth(token)
            .header("Content-Type", "application/json")
            .body(json!({ "path": format!("/{name}") }).to_string())
            .send()
            .await
            .unwrap()
            .status()
            .as_u16()
    }

    /// The database of the app on this machine.
    fn app_db() -> DbState {
        let dir = std::path::PathBuf::from(std::env::var("APPDATA").unwrap()).join("com.pskishere.plip");
        DbState(Arc::new(Mutex::new(
            init_db(dir).expect("the database of the app"),
        )))
    }

    /// Take the test out of the app and out of the cloud again.
    ///
    /// The live test keeps a library of its own, but a run that used the
    /// library of the app left the test book and the test note in the library
    /// of the app. The account is closed while the repair runs, so the app
    /// cannot sync in the middle of it.
    #[test]
    #[ignore = "repairs the account of the app after a live run"]
    fn cleans_the_test_out_of_the_library_of_the_app() {
        if std::env::var("PLIP_LIVE_REPAIR").is_err() {
            println!("set PLIP_LIVE_REPAIR=1 to run the repair");
            return;
        }
        let entry = Entry::new(LIVE_SERVICE, Provider::Dropbox.name()).unwrap();
        let Some(credential) = oauth_common::load_secret::<Credential>(&entry).unwrap() else {
            println!("the app is not connected to a cloud");
            return;
        };
        let account = credential.subject.clone();
        let db = app_db();
        let stats = local::stats_key(&db).unwrap();
        let baseline = library_sync::baseline_key("dropbox", &stats, &account);

        // The account is closed first, so the app cannot sync while the
        // repair runs.
        oauth_common::delete_secret(&entry).unwrap();
        let refresh = credential
            .refresh_token
            .clone()
            .expect("the token has no refresh token");
        let (token, _) = tauri::async_runtime::block_on(refresh_dropbox(&refresh)).unwrap();
        let removed = tauri::async_runtime::block_on(delete_snapshot(&token, &stats));
        println!("the snapshot of the account is removed from Dropbox ({removed})");

        {
            let mut conn = db.0.lock().unwrap();
            let tx = conn.transaction().unwrap();
            tx.execute("DELETE FROM chapters WHERE book_id = 'live-book'", [])
                .unwrap();
            tx.execute("DELETE FROM rag_chunks WHERE book_id = 'live-book'", [])
                .unwrap();
            tx.execute("DELETE FROM books WHERE id = 'live-book'", []).unwrap();
            tx.execute("DELETE FROM annotations WHERE id = 'live-note'", [])
                .unwrap();
            tx.execute("DELETE FROM kv WHERE key = ?1", [&stats]).unwrap();
            tx.execute("DELETE FROM kv WHERE key = ?1", [&baseline]).unwrap();
            tx.commit().unwrap();
        }
        println!("the test book, the test note and the reading time of the test are gone");

        // The account is open again, with the same token as before.
        oauth_common::save_secret(&entry, &credential).unwrap();
        println!("the app is connected to the account again");

        // The app uploads its own library on the next sync; a sync that was
        // already running may have written the old snapshot, so it goes once
        // more.
        std::thread::sleep(Duration::from_secs(3));
        let removed = tauri::async_runtime::block_on(delete_snapshot(&token, &stats));
        println!("the snapshot of the account is removed again ({removed})");

        {
            let conn = db.0.lock().unwrap();
            let book: i64 = conn
                .query_row("SELECT COUNT(*) FROM books WHERE id = 'live-book'", [], |row| {
                    row.get(0)
                })
                .unwrap();
            let note: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM annotations WHERE id = 'live-note'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            let total: i64 = conn
                .query_row("SELECT COUNT(*) FROM books", [], |row| row.get(0))
                .unwrap();
            println!("the app has {total} books, the test book is there {book} times");
            println!("the test note is there {note} times");
        }
    }

    #[test]
    #[ignore = "needs a real Dropbox account and a browser"]
    fn syncs_two_devices_through_a_real_dropbox_account() {
        let entry = Entry::new(LIVE_SERVICE, Provider::Dropbox.name()).unwrap();
        // The account the app is already connected to is reused, so a second
        // run does not ask the browser for a new token.
        let mut credential = match oauth_common::load_secret::<Credential>(&entry) {
            Ok(Some(stored)) if stored.refresh_token.is_some() => {
                println!("the app already has a token for {}", stored.subject);
                stored
            }
            _ => {
                let token = tauri::async_runtime::block_on(authorize());
                println!("Dropbox account: {}", token.account_id);
                assert!(!token.account_id.is_empty(), "the account has no name");
                assert!(
                    token.refresh_token.is_some(),
                    "the offline sign-in has to give a refresh token"
                );
                credential(&token)
            }
        };
        // The token counts as expired, so the first call has to refresh it.
        credential.expires_at = Some(0);
        // The token is kept where the app keeps it.
        oauth_common::save_secret(&entry, &credential).unwrap();
        println!("the token is in the keyring entry {LIVE_SERVICE}");

        let account = credential.subject.clone();
        let a_dir = tempfile::tempdir().unwrap();
        let b_dir = tempfile::tempdir().unwrap();
        let a = DbState(Arc::new(Mutex::new(
            init_db(a_dir.path().to_path_buf()).unwrap(),
        )));
        let b = DbState(Arc::new(Mutex::new(
            init_db(b_dir.path().to_path_buf()).unwrap(),
        )));
        // The test keeps a library of its own, so the library the app keeps
        // in this account is never touched.
        let stats = format!(
            "daily_stats:dropbox:{:x}",
            Sha256::digest(format!("{account}:live-test"))
        );
        println!("the library of the test is {stats}");

        // A fresh token: the stored one counts as expired, so the first call
        // has to refresh it.
        let session = Session::new(
            Provider::Dropbox,
            Entry::new(LIVE_SERVICE, Provider::Dropbox.name()).unwrap(),
            credential.clone(),
        );
        let token = tauri::async_runtime::block_on(session.access_token()).unwrap();
        println!("the token is refreshed and works");

        // The test starts with an empty cloud.
        tauri::async_runtime::block_on(delete_snapshot(&token, &stats));

        {
            let conn = a.0.lock().unwrap();
            add_book(&conn, "live-book", 100);
            write_kv(
                &conn,
                &stats,
                &vec![DailyReading {
                    date: DAY.to_owned(),
                    seconds: 120,
                }],
            )
            .unwrap();
        }

        let transport = DropboxTransport {
            session: Session::new(
                Provider::Dropbox,
                Entry::new(LIVE_SERVICE, Provider::Dropbox.name()).unwrap(),
                credential.clone(),
            ),
        };
        let guard = || -> Result<(), String> { Ok(()) };

        // The first device puts its library into the cloud.
        tauri::async_runtime::block_on(library_sync::sync_with(
            &transport, &a, &stats, &account, Provider::Dropbox.name(), &guard, None,
        ))
        .expect("the first sync failed");

        // The second device picks it up.
        let changed = tauri::async_runtime::block_on(library_sync::sync_with(
            &transport, &b, &stats, &account, Provider::Dropbox.name(), &guard, None,
        ))
        .expect("the second sync failed");
        assert!(changed, "the second device did not receive anything");
        {
            let conn = b.0.lock().unwrap();
            assert!(
                book_meta(&conn, "live-book").is_some(),
                "the book did not arrive on the second device"
            );
            assert_eq!(
                seconds(&conn, &stats),
                120,
                "the reading time did not arrive on the second device"
            );
        }
        println!("the second device received the book and the reading time");

        // A second run without changes does nothing.
        let again = tauri::async_runtime::block_on(library_sync::sync_with(
            &transport, &b, &stats, &account, Provider::Dropbox.name(), &guard, None,
        ))
        .expect("the third sync failed");
        assert!(!again, "a sync without changes reported a change");
        println!("a sync without changes reported nothing to do");

        // A note on the second device travels back to the first one.
        {
            let conn = b.0.lock().unwrap();
            add_note(&conn, "live-book", "live-note", 200);
        }
        tauri::async_runtime::block_on(library_sync::sync_with(
            &transport, &b, &stats, &account, Provider::Dropbox.name(), &guard, None,
        ))
        .expect("the fourth sync failed");
        let back = tauri::async_runtime::block_on(library_sync::sync_with(
            &transport, &a, &stats, &account, Provider::Dropbox.name(), &guard, None,
        ))
        .expect("the fifth sync failed");
        assert!(back, "the first device did not receive the note");
        {
            let conn = a.0.lock().unwrap();
            assert_eq!(
                note_count(&conn, "live-note"),
                1,
                "the note did not arrive on the first device"
            );
        }
        println!("the note travelled back to the first device");

        // What the cloud actually holds.
        let http = oauth_common::http_client(30, FAILED).unwrap();
        let list = tauri::async_runtime::block_on(async {
            http.post("https://api.dropboxapi.com/2/files/list_folder")
                .bearer_auth(&token)
                .header("Content-Type", "application/json")
                .body(json!({ "path": "", "recursive": false }).to_string())
                .send()
                .await
                .unwrap()
                .json::<serde_json::Value>()
                .await
                .unwrap()
        });
        let entries = list.get("entries").cloned().unwrap_or(json!([]));
        let snapshot = entries
            .as_array()
            .and_then(|entries| {
                entries.iter().find(|entry| {
                    entry
                        .get("name")
                        .and_then(|name| name.as_str())
                        .is_some_and(|name| name.starts_with("plip-library-v1-"))
                })
            })
            .cloned()
            .expect("the snapshot is not in the Dropbox folder");
        println!(
            "the cloud holds {} ({} bytes, rev {})",
            snapshot.get("name").and_then(|name| name.as_str()).unwrap_or(""),
            snapshot.get("size").and_then(|size| size.as_u64()).unwrap_or(0),
            snapshot.get("rev").and_then(|rev| rev.as_str()).unwrap_or(""),
        );

        // The account is left as it was: the snapshot of the test goes away,
        // so the app does not pull the test book into the real library.
        let deleted = tauri::async_runtime::block_on(delete_snapshot(&token, &stats));
        println!("the snapshot of the test is deleted from Dropbox ({deleted})");
    }
}
