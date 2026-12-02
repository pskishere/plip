use super::{hosted, local, AppleAccountStatus};
use crate::db::DbState;
use serde::{Deserialize, Serialize};
use tauri::AppHandle;

pub(crate) mod dropbox;
pub(crate) mod google;

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Provider {
    Apple,
    Google,
    Dropbox,
}

impl Provider {
    fn name(self) -> &'static str {
        match self {
            Self::Apple => "apple",
            Self::Google => "google",
            Self::Dropbox => "dropbox",
        }
    }
}

#[derive(Deserialize, Serialize)]
struct Account {
    provider: Provider,
    subject: String,
}

pub(super) async fn execute(
    action: String,
    db: &DbState,
    app: &AppHandle,
) -> Result<AppleAccountStatus, String> {
    let _guard = local::LOCK.lock().await;
    let apple = hosted::origin();
    let google = hosted::origin().is_some() || google::configured();
    let dropbox_enabled = hosted::origin().is_some() || dropbox::configured();
    let credential = local::credential("desktop-account")?;
    let account = match action.as_str() {
        "status" | "verify" => local::read(&credential)?
            .map(|value| serde_json::from_str::<Account>(&value))
            .transpose()
            .map_err(|_| "appleKeychain")?,
        "signIn" => Some(Account {
            provider: Provider::Apple,
            subject: hosted::sign_in(
                hosted::Provider::Apple,
                apple.clone().ok_or("appleUnsupported")?,
                app,
            )
            .await?,
        }),
        "signInGoogle" => Some(Account {
            provider: Provider::Google,
            subject: if google::configured() {
                google::sign_in(app).await?
            } else {
                hosted::sign_in(
                    hosted::Provider::Google,
                    hosted::origin().ok_or("googleSignInFailed")?,
                    app,
                )
                .await?
            },
        }),
        "signInDropbox" => Some(Account {
            provider: Provider::Dropbox,
            subject: if dropbox::configured() {
                dropbox::sign_in(app).await?
            } else {
                hosted::sign_in(
                    hosted::Provider::Dropbox,
                    hosted::origin().ok_or("dropboxNotConfigured")?,
                    app,
                )
                .await?
            },
        }),
        "signOut" => {
            local::clear(&credential)?;
            None
        }
        _ => return Err("appleUnsupported".into()),
    };
    let mut status = AppleAccountStatus {
        supported: apple.is_some(),
        google_supported: google,
        dropbox_supported: dropbox_enabled,
        ..Default::default()
    };
    if let Some(account) = account {
        if account.subject.is_empty() || account.subject.len() > 255 {
            return Err("appleCredentialUnavailable".into());
        }
        let provider = account.provider.name();
        status.reading_stats_key = Some(local::stats_key(provider, &account.subject, db)?);
        status.provider = Some(provider);
        if matches!(action.as_str(), "signIn" | "signInGoogle" | "signInDropbox") {
            let value = serde_json::to_string(&account).map_err(|_| "appleKeychain")?;
            credential
                .set_password(&value)
                .map_err(|_| "appleKeychain")?;
        }
    }
    Ok(status)
}

#[cfg(all(target_os = "macos", feature = "app-store"))]
pub(super) fn has_session() -> bool {
    local::credential("desktop-account")
        .and_then(|entry| local::read(&entry))
        .is_ok_and(|value| value.is_some())
}

#[cfg(all(target_os = "macos", feature = "app-store"))]
pub(super) fn google_configured() -> bool {
    hosted::origin().is_some() || google::configured()
}

#[cfg(all(target_os = "macos", feature = "app-store"))]
pub(super) fn dropbox_configured() -> bool {
    hosted::origin().is_some() || dropbox::configured()
}
