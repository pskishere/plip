use reqwest::{Client, Method};
use serde::Serialize;
use serde_json::{json, Value};
use std::{env, path::PathBuf, process::Stdio, sync::Mutex, time::Duration};
use tauri::{AppHandle, Manager, State};
use tokio::{process::Command, sync::oneshot, time::timeout};

const UNAVAILABLE: &str = "claudeUnavailable";
const RECONNECT: &str = "claudeReconnect";
const API: &str = "https://api.anthropic.com/v1";

#[derive(Default)]
pub struct ClaudeState(Mutex<Option<oneshot::Sender<()>>>);

#[derive(Serialize)]
pub struct AccountStatus {
    connected: bool,
    email: Option<String>,
}

fn command(app: &AppHandle, args: &[&str]) -> Result<Command, &'static str> {
    let name = if cfg!(windows) { "ant.exe" } else { "ant" };
    let mut dirs: Vec<_> = env::var_os("PATH")
        .into_iter()
        .flat_map(|path| env::split_paths(&path).collect::<Vec<_>>())
        .filter(|path| path.is_absolute())
        .collect();
    #[cfg(unix)]
    dirs.extend(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].map(PathBuf::from));
    let executable = dirs
        .iter()
        .map(|dir| dir.join(name))
        .find(|path| path.is_file())
        .ok_or("claudeCliMissing")?;
    let config = app
        .path()
        .app_local_data_dir()
        .map_err(|_| UNAVAILABLE)?
        .join("claude-cli");
    let mut command = Command::new(executable);
    for (key, _) in env::vars_os() {
        if key
            .to_string_lossy()
            .to_ascii_uppercase()
            .starts_with("ANTHROPIC_")
        {
            command.env_remove(key);
        }
    }
    command
        .args(args)
        .env("ANTHROPIC_CONFIG_DIR", config)
        .stdin(Stdio::null())
        .kill_on_drop(true);
    Ok(command)
}

async fn access_token(app: &AppHandle) -> Result<String, &'static str> {
    let mut command = command(app, &["auth", "print-credentials", "--access-token"])?;
    let output = timeout(Duration::from_secs(15), command.output())
        .await
        .map_err(|_| UNAVAILABLE)?
        .map_err(|_| UNAVAILABLE)?;
    let token = std::str::from_utf8(&output.stdout)
        .map_err(|_| RECONNECT)?
        .trim();
    if !output.status.success()
        || token.is_empty()
        || token.len() > 8192
        || !token.bytes().all(|byte| byte.is_ascii_graphic())
    {
        return Err(RECONNECT);
    }
    Ok(token.to_owned())
}

#[tauri::command]
pub async fn claude_account(
    action: String,
    app: AppHandle,
    state: State<'_, ClaudeState>,
) -> Result<AccountStatus, &'static str> {
    match action.as_str() {
        "connect" => {
            let mut command = command(&app, &["auth", "login"])?;
            let (cancel, cancelled) = oneshot::channel();
            {
                let mut login = state.0.lock().map_err(|_| UNAVAILABLE)?;
                if login.is_some() {
                    return Err("claudeBusy");
                }
                *login = Some(cancel);
            }
            let result = tokio::select! {
                _ = cancelled => Err("claudeCancelled"),
                result = timeout(Duration::from_secs(300), command.output()) => match result {
                    Ok(Ok(output)) if output.status.success() => Ok(()),
                    _ => Err(UNAVAILABLE),
                },
            };
            state.0.lock().map_err(|_| UNAVAILABLE)?.take();
            result?;
            access_token(&app).await?;
        }
        "cancel" => {
            let mut login = state.0.lock().map_err(|_| UNAVAILABLE)?;
            if let Some(cancel) = login.as_mut() {
                // Keep the login slot until the process that owns it has exited.
                let (placeholder, _) = oneshot::channel();
                let _ = std::mem::replace(cancel, placeholder).send(());
            }
            return Ok(AccountStatus {
                connected: false,
                email: None,
            });
        }
        "disconnect" => {
            let mut command = command(&app, &["auth", "logout"])?;
            let output = timeout(Duration::from_secs(15), command.output())
                .await
                .map_err(|_| UNAVAILABLE)?
                .map_err(|_| UNAVAILABLE)?;
            if !output.status.success() {
                return Err(UNAVAILABLE);
            }
            return Ok(AccountStatus {
                connected: false,
                email: None,
            });
        }
        "status" => {
            return Ok(AccountStatus {
                connected: access_token(&app).await.is_ok(),
                email: None,
            })
        }
        _ => return Err(UNAVAILABLE),
    }
    Ok(AccountStatus {
        connected: true,
        email: None,
    })
}

async fn request(
    app: &AppHandle,
    method: Method,
    path: &str,
    body: Option<Value>,
) -> Result<Value, &'static str> {
    let token = access_token(app).await?;
    let http = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(90))
        .build()
        .map_err(|_| UNAVAILABLE)?;
    let mut request = http
        .request(method, format!("{API}/{path}"))
        .bearer_auth(token)
        .header("anthropic-version", "2026-10-21");
    if let Some(body) = body {
        request = request.json(&body);
    }
    let response = request.send().await.map_err(|_| UNAVAILABLE)?;
    match response.status().as_u16() {
        401 | 403 => return Err(RECONNECT),
        429 => return Err("claudeLimit"),
        status if !(200..300).contains(&status) => return Err(UNAVAILABLE),
        _ => {}
    }
    response.json().await.map_err(|_| UNAVAILABLE)
}

#[tauri::command]
pub async fn claude_models(app: AppHandle) -> Result<Vec<String>, &'static str> {
    let models = request(&app, Method::GET, "models?limit=100", None).await?;
    Ok(models["data"]
        .as_array()
        .ok_or(UNAVAILABLE)?
        .iter()
        .filter_map(|model| model["id"].as_str().map(str::to_owned))
        .collect())
}

#[tauri::command]
pub async fn claude_chat(
    app: AppHandle,
    model: String,
    system: String,
    messages: Vec<Value>,
    tools: Vec<Value>,
) -> Result<Value, &'static str> {
    if !model.starts_with("claude-") || model.len() > 100 || messages.is_empty() {
        return Err(UNAVAILABLE);
    }
    let mut body = json!({ "model": model, "max_tokens": 4096, "messages": messages });
    if !system.is_empty() {
        body["system"] = json!(system);
    }
    if !tools.is_empty() {
        body["tools"] = json!(tools);
    }
    request(&app, Method::POST, "messages", Some(body)).await
}
