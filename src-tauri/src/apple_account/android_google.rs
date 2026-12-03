use super::{hosted, local, AppleAccountStatus};
use crate::db::DbState;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use ring::signature::{RsaPublicKeyComponents, RSA_PKCS1_2048_8192_SHA256};
use serde::Deserialize;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};
use tauri_plugin_plip_google::GoogleSignIn;

const CLIENT_ID: &str = match option_env!("PLIP_GOOGLE_ANDROID_SERVER_CLIENT_ID") {
    Some(value) => value,
    None => "",
};
const FAILED: &str = "googleSignInFailed";

#[derive(Deserialize)]
struct SignInResult {
    token: Option<String>,
    #[serde(default)]
    cancelled: bool,
}

#[derive(Deserialize)]
struct CloudAuthorization {
    token: Option<String>,
    #[serde(default)]
    cancelled: bool,
    #[serde(default)]
    reconnect: bool,
    #[serde(default)]
    busy: bool,
}

pub(crate) fn gemini_credential(project: &str) -> Result<keyring::Entry, &'static str> {
    local::credential(&format!("gemini-vertex-{project}")).map_err(|_| "chatgptStorageUnavailable")
}

pub(crate) async fn gemini_token(
    app: &AppHandle,
    email: Option<&str>,
) -> Result<String, &'static str> {
    let result = app
        .state::<GoogleSignIn<tauri::Wry>>()
        .0
        .run_mobile_plugin_async::<CloudAuthorization>(
            "authorizeCloud",
            serde_json::json!({ "email": email, "interactive": email.is_none() }),
        )
        .await
        .map_err(|_| "geminiUnavailable")?;
    if result.cancelled {
        return Err("geminiCancelled");
    }
    if result.busy {
        return Err("geminiBusy");
    }
    if result.reconnect {
        return Err(if email.is_none() {
            "geminiPermissionRequired"
        } else {
            "geminiReconnect"
        });
    }
    result
        .token
        .filter(|token| !token.is_empty())
        .ok_or("geminiUnavailable")
}

pub(crate) async fn cancel_gemini(app: &AppHandle) {
    let _ = app
        .state::<GoogleSignIn<tauri::Wry>>()
        .0
        .run_mobile_plugin_async::<()>("cancelCloud", ())
        .await;
}

pub(crate) async fn revoke_gemini(app: &AppHandle, email: &str) -> Result<(), &'static str> {
    app.state::<GoogleSignIn<tauri::Wry>>()
        .0
        .run_mobile_plugin_async("revokeCloud", serde_json::json!({ "email": email }))
        .await
        .map_err(|_| "geminiRevocationUnconfirmed")
}

#[derive(Deserialize)]
struct TokenHeader {
    alg: String,
    kid: String,
}

#[derive(Deserialize)]
struct Identity {
    iss: String,
    aud: String,
    sub: String,
    exp: u64,
    nonce: String,
}

#[derive(Deserialize)]
struct KeySet {
    keys: Vec<GoogleKey>,
}

#[derive(Deserialize)]
struct GoogleKey {
    kid: String,
    kty: String,
    n: String,
    e: String,
}

fn decode(segment: &str) -> Result<Vec<u8>, &'static str> {
    URL_SAFE_NO_PAD.decode(segment).map_err(|_| FAILED)
}

async fn verified_subject(token: &str, nonce: &str) -> Result<String, &'static str> {
    if token.len() > 16_384 {
        return Err(FAILED);
    }
    let (signed, signature) = token.rsplit_once('.').ok_or(FAILED)?;
    let (header, payload) = signed.split_once('.').ok_or(FAILED)?;
    let header: TokenHeader = serde_json::from_slice(&decode(header)?).map_err(|_| FAILED)?;
    if header.alg != "RS256" {
        return Err(FAILED);
    }
    let identity: Identity = serde_json::from_slice(&decode(payload)?).map_err(|_| FAILED)?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| FAILED)?;
    if !matches!(
        identity.iss.as_str(),
        "accounts.google.com" | "https://accounts.google.com"
    ) || identity.aud != CLIENT_ID
        || identity.nonce != nonce
        || identity.exp <= now.as_secs()
        || identity.sub.is_empty()
        || identity.sub.len() > 255
    {
        return Err(FAILED);
    }
    let http = reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| FAILED)?;
    let keys = http
        .get("https://www.googleapis.com/oauth2/v3/certs")
        .send()
        .await
        .and_then(|response| response.error_for_status())
        .map_err(|_| FAILED)?
        .json::<KeySet>()
        .await
        .map_err(|_| FAILED)?;
    let key = keys
        .keys
        .iter()
        .find(|key| key.kid == header.kid && key.kty == "RSA")
        .ok_or(FAILED)?;
    RsaPublicKeyComponents {
        n: decode(&key.n)?,
        e: decode(&key.e)?,
    }
    .verify(
        &RSA_PKCS1_2048_8192_SHA256,
        signed.as_bytes(),
        &decode(signature)?,
    )
    .map_err(|_| FAILED)?;
    Ok(identity.sub)
}

async fn sign_in(app: &AppHandle) -> Result<String, &'static str> {
    if !CLIENT_ID.ends_with(".apps.googleusercontent.com") {
        return Err(FAILED);
    }
    let mut random = [0; 32];
    getrandom::fill(&mut random).map_err(|_| FAILED)?;
    let nonce = URL_SAFE_NO_PAD.encode(random);
    let result = app
        .state::<GoogleSignIn<tauri::Wry>>()
        .0
        .run_mobile_plugin_async::<SignInResult>(
            "signIn",
            serde_json::json!({ "clientId": CLIENT_ID, "nonce": nonce }),
        )
        .await
        .map_err(|_| FAILED)?;
    if result.cancelled {
        return Err("cancelled");
    }
    verified_subject(result.token.as_deref().ok_or(FAILED)?, &nonce).await
}

pub(super) async fn execute(
    action: &str,
    db: &DbState,
    app: &AppHandle,
) -> Result<AppleAccountStatus, String> {
    let _guard = local::LOCK.lock().await;
    let google = local::credential("android-google")?;
    let apple = local::credential("android-apple")?;
    let apple_origin = hosted::origin();
    let account = match action {
        "status" | "verify" => match local::read(&apple)? {
            Some(subject) => Some(("apple", subject)),
            None => local::read(&google)?.map(|subject| ("google", subject)),
        },
        "signIn" => Some((
            "apple",
            hosted::sign_in(
                hosted::Provider::Apple,
                apple_origin.clone().ok_or("appleUnsupported")?,
                app,
            )
            .await?,
        )),
        "signInGoogle" => Some((
            "google",
            if CLIENT_ID.ends_with(".apps.googleusercontent.com") {
                sign_in(app).await?
            } else {
                hosted::sign_in(
                    hosted::Provider::Google,
                    hosted::origin().ok_or(FAILED)?,
                    app,
                )
                .await?
            },
        )),
        "signOut" => {
            let had_google = local::read(&google)?.is_some();
            local::clear(&google)?;
            local::clear(&apple)?;
            if had_google {
                let _ = app
                    .state::<GoogleSignIn<tauri::Wry>>()
                    .0
                    .run_mobile_plugin_async::<()>("clearCredential", ())
                    .await;
            }
            None
        }
        _ => return Err("appleUnsupported".into()),
    };
    let mut status = AppleAccountStatus {
        supported: apple_origin.is_some(),
        google_supported: hosted::origin().is_some()
            || CLIENT_ID.ends_with(".apps.googleusercontent.com"),
        ..Default::default()
    };
    if let Some((provider, subject)) = account {
        if subject.is_empty() || subject.len() > 255 {
            return Err("appleCredentialUnavailable".into());
        }
        status.provider = Some(provider);
        status.reading_stats_key = Some(local::stats_key(provider, &subject, db)?);
        match action {
            "signIn" => {
                apple.set_password(&subject).map_err(|_| "appleKeychain")?;
                local::clear(&google)?;
            }
            "signInGoogle" => {
                google.set_password(&subject).map_err(|_| "appleKeychain")?;
                local::clear(&apple)?;
            }
            _ => {}
        }
    }
    Ok(status)
}
