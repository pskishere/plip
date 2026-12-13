use super::local;
use serde::Deserialize;
use tauri::{AppHandle, Manager};
use tauri_plugin_plip_google::GoogleSignIn;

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

/// Request a Google Drive AppData token on Android via Google Play Services
/// AuthorizationClient (requires no desktop client secret).
pub(crate) async fn drive_token(
    app: &AppHandle,
    email: Option<&str>,
) -> Result<String, &'static str> {
    let result = app
        .state::<GoogleSignIn<tauri::Wry>>()
        .0
        .run_mobile_plugin_async::<CloudAuthorization>(
            "authorizeCloud",
            serde_json::json!({
                "email": email,
                "interactive": email.is_none(),
                "scope": "https://www.googleapis.com/auth/drive.appdata",
            }),
        )
        .await
        .map_err(|_| "cloudSyncFailed")?;
    if result.cancelled {
        return Err("cancelled");
    }
    if result.busy {
        return Err("cloudSyncFailed");
    }
    if result.reconnect {
        return Err("cloudExpired");
    }
    result
        .token
        .filter(|token| !token.is_empty())
        .ok_or("cloudSyncFailed")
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
