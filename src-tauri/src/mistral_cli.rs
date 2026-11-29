use serde::Serialize;
use serde_json::{json, Value};
use std::{env, fs, io::Write, path::PathBuf, process::Stdio, sync::Mutex, time::Duration};
use tauri::{ipc::Channel, AppHandle, Manager, State};
use tauri_plugin_opener::OpenerExt;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout, Command},
    sync::{oneshot, Mutex as AsyncMutex},
    time::timeout,
};

const UNAVAILABLE: &str = "mistralCliUnavailable";
const MISSING: &str = "mistralCliMissing";
const RECONNECT: &str = "mistralCliReconnect";
const BUSY: &str = "mistralCliBusy";
const CANCELLED: &str = "mistralCliCancelled";
const AUTH_DEADLINE: Duration = Duration::from_secs(300);
const RPC_DEADLINE: Duration = Duration::from_secs(20);
const MAX_OUTPUT: usize = 1024 * 1024;
const CLIENT_KEY_NAME: &str = "PLIP_MISTRAL_VIBE_API_KEY";
const READING_SYSTEM_PROMPT: &str =
    "You are Plip's reading assistant. Follow the task and output requirements in the request.";
const VIBE_PROFILE: &str = r#"
enable_telemetry = false
enable_auto_approve = false
experimental_enable_remote_plugins = false
experimental_enable_registry_skills = false
enabled_skills = ["re:^$"]

[session_logging]
enabled = false
generate_titles = false

[[providers]]
name = "mistral"
api_base = "https://api.mistral.ai/v1"
api_key_env_var = "PLIP_MISTRAL_VIBE_API_KEY"
backend = "mistral"
"#;

#[derive(Default)]
pub struct MistralCliState {
    account: AsyncMutex<()>,
    login: Mutex<Option<oneshot::Sender<()>>>,
}

#[derive(Serialize)]
pub struct AccountStatus {
    connected: bool,
    email: Option<String>,
}

fn profile(app: &AppHandle) -> Result<PathBuf, &'static str> {
    let path = app
        .path()
        .app_local_data_dir()
        .map_err(|_| UNAVAILABLE)?
        .join("mistral-vibe");
    fs::create_dir_all(&path).map_err(|_| UNAVAILABLE)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).map_err(|_| UNAVAILABLE)?;
    }
    let config = path.join("config.toml");
    if !config.is_file() {
        let mut file = tempfile::NamedTempFile::new_in(&path).map_err(|_| UNAVAILABLE)?;
        file.write_all(VIBE_PROFILE.as_bytes())
            .map_err(|_| UNAVAILABLE)?;
        match file.persist_noclobber(config) {
            Ok(_) => {}
            Err(error) if error.error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(_) => return Err(UNAVAILABLE),
        }
    }
    Ok(path)
}

fn command(app: &AppHandle, executable: &str) -> Result<Command, &'static str> {
    let mut directories = Vec::new();
    if let Ok(resources) = app.path().resource_dir() {
        directories.push(resources.join("bin"));
    }
    if let Ok(home) = app.path().home_dir() {
        directories.push(home.join(".local/bin"));
    }
    directories.extend(
        env::var_os("PATH")
            .into_iter()
            .flat_map(|path| env::split_paths(&path).collect::<Vec<_>>())
            .filter(|path| path.is_absolute()),
    );
    #[cfg(unix)]
    directories.extend(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].map(PathBuf::from));
    let binary = directories
        .iter()
        .map(|dir| dir.join(format!("{executable}{}", env::consts::EXE_SUFFIX)))
        .find(|path| path.is_file())
        .ok_or(MISSING)?;
    let profile = profile(app)?;
    let mut command = Command::new(binary);
    for (key, _) in env::vars_os() {
        let upper = key.to_string_lossy().to_ascii_uppercase();
        if upper.starts_with("VIBE_")
            || upper.starts_with("MISTRAL_")
            || upper.starts_with("PYTHON")
            || upper == CLIENT_KEY_NAME
            || upper == "OPENAI_API_KEY"
        {
            command.env_remove(key);
        }
    }
    command
        .env("VIBE_HOME", &profile)
        // Vibe's keyring is shared across profiles. Use its owner-only .env fallback here.
        .env("VIBE_TEST_DISABLE_KEYRING", "1")
        .current_dir(profile)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    Ok(command)
}

struct Acp {
    _child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    next_id: u64,
}

impl Acp {
    async fn start(app: &AppHandle) -> Result<Self, &'static str> {
        let mut child = command(app, "vibe-acp")?.spawn().map_err(|_| UNAVAILABLE)?;
        let input = child.stdin.take().ok_or(UNAVAILABLE)?;
        let output = BufReader::new(child.stdout.take().ok_or(UNAVAILABLE)?);
        let mut acp = Self {
            _child: child,
            input,
            output,
            next_id: 0,
        };
        let initialized = acp
            .request(
                "initialize",
                json!({
                    "protocolVersion": 1,
                    "clientCapabilities": { "_meta": { "browser-auth-delegated": true } },
                    "clientInfo": { "name": "Plip", "version": env!("CARGO_PKG_VERSION") }
                }),
                RPC_DEADLINE,
            )
            .await?;
        if initialized["protocolVersion"].as_u64() != Some(1)
            || initialized["agentInfo"]["name"].as_str() != Some("@mistralai/mistral-vibe")
        {
            return Err(UNAVAILABLE);
        }
        Ok(acp)
    }

    async fn request(
        &mut self,
        method: &str,
        params: Value,
        deadline: Duration,
    ) -> Result<Value, &'static str> {
        self.next_id += 1;
        let id = self.next_id;
        let request = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        timeout(deadline, async {
            self.input
                .write_all(format!("{request}\n").as_bytes())
                .await
                .map_err(|_| UNAVAILABLE)?;
            let mut line = Vec::new();
            loop {
                line.clear();
                (&mut self.output)
                    .take(MAX_OUTPUT as u64)
                    .read_until(b'\n', &mut line)
                    .await
                    .map_err(|_| UNAVAILABLE)?;
                if !line.ends_with(b"\n") || line.len() >= MAX_OUTPUT {
                    return Err(UNAVAILABLE);
                }
                let message: Value = serde_json::from_slice(&line).map_err(|_| UNAVAILABLE)?;
                if message["id"].as_u64() == Some(id) {
                    return message.get("result").cloned().ok_or(UNAVAILABLE);
                }
            }
        })
        .await
        .map_err(|_| UNAVAILABLE)?
    }

    async fn account_status(&mut self, app: &AppHandle) -> Result<AccountStatus, &'static str> {
        let status = self
            .request("_auth/status", json!({}), RPC_DEADLINE)
            .await?;
        let connected = status["authenticated"].as_bool().ok_or(UNAVAILABLE)?
            && profile(app)?.join(".env").is_file();
        Ok(AccountStatus {
            connected,
            email: None,
        })
    }

    async fn connect(
        &mut self,
        app: &AppHandle,
        events: &Channel<String>,
    ) -> Result<(), &'static str> {
        let start = self
            .request("authenticate", json!({
                "methodId": "browser-auth-delegated", "action": "start", "signInTarget": "mistral"
            }), RPC_DEADLINE)
            .await?;
        let attempt = &start["_meta"]["browser-auth-delegated"];
        let id = attempt["attemptId"].as_str().ok_or(UNAVAILABLE)?;
        let link = attempt["signInUrl"].as_str().ok_or(UNAVAILABLE)?;
        let url = reqwest::Url::parse(link).map_err(|_| UNAVAILABLE)?;
        if url.scheme() != "https"
            || url.host_str() != Some("console.mistral.ai")
            || url.port().is_some()
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return Err(UNAVAILABLE);
        }
        let opened = app.opener().open_url(url.as_str(), None::<&str>).is_ok();
        if events.send(url.to_string()).is_err() && !opened {
            return Err(UNAVAILABLE);
        }
        let end = self
            .request(
                "authenticate",
                json!({
                    "methodId": "browser-auth-delegated", "action": "complete", "attemptId": id
                }),
                AUTH_DEADLINE,
            )
            .await?;
        if end["_meta"]["browser-auth-delegated"]["persistResult"].as_str() != Some("completed") {
            return Err(UNAVAILABLE);
        }
        Ok(())
    }
}

#[tauri::command]
pub async fn mistral_cli_account(
    action: String,
    events: Channel<String>,
    app: AppHandle,
    state: State<'_, MistralCliState>,
) -> Result<AccountStatus, &'static str> {
    match action.as_str() {
        "status" => Acp::start(&app).await?.account_status(&app).await,
        "connect" => {
            let _guard = state.account.try_lock().map_err(|_| BUSY)?;
            let (cancel, cancelled) = oneshot::channel();
            *state.login.lock().map_err(|_| UNAVAILABLE)? = Some(cancel);
            let result = tokio::select! {
                _ = cancelled => Err(CANCELLED),
                result = async {
                    let mut acp = Acp::start(&app).await?;
                    acp.connect(&app, &events).await?;
                    let status = acp.account_status(&app).await?;
                    if !status.connected { return Err(RECONNECT); }
                    Ok(status)
                } => result,
            };
            state.login.lock().map_err(|_| UNAVAILABLE)?.take();
            result
        }
        "cancel" => {
            if let Some(cancel) = state.login.lock().map_err(|_| UNAVAILABLE)?.take() {
                let _ = cancel.send(());
            }
            Ok(AccountStatus {
                connected: false,
                email: None,
            })
        }
        "disconnect" => {
            let _guard = state.account.try_lock().map_err(|_| BUSY)?;
            match fs::remove_file(profile(&app)?.join(".env")) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => return Err(UNAVAILABLE),
            }
            Ok(AccountStatus {
                connected: false,
                email: None,
            })
        }
        _ => Err(UNAVAILABLE),
    }
}

#[tauri::command]
pub async fn mistral_cli_complete(
    prompt: String,
    model: String,
    app: AppHandle,
) -> Result<String, &'static str> {
    if prompt.trim().is_empty()
        || prompt.len() > MAX_OUTPUT
        || model.starts_with('-')
        || model.len() > 100
        || !model
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._:/-".contains(&byte))
    {
        return Err(UNAVAILABLE);
    }
    if !Acp::start(&app)
        .await?
        .account_status(&app)
        .await?
        .connected
    {
        return Err(RECONNECT);
    }
    let mut system_prompt = tempfile::NamedTempFile::new().map_err(|_| UNAVAILABLE)?;
    system_prompt
        .write_all(READING_SYSTEM_PROMPT.as_bytes())
        .map_err(|_| UNAVAILABLE)?;
    let mut command = command(&app, "vibe")?;
    command.args([
        "--prompt",
        "--output",
        "text",
        "--max-turns",
        "1",
        "--time-limit",
        "150",
        "--enabled-tools",
        "re:^$",
        "--disabled-tools",
        "re:.*",
    ]);
    command
        .arg("--system-prompt-file")
        .arg(system_prompt.path());
    if !model.is_empty() && model != "auto" {
        command.args(["--model", model.as_str()]);
    }
    let mut child = command.spawn().map_err(|_| UNAVAILABLE)?;
    let mut input = child.stdin.take().ok_or(UNAVAILABLE)?;
    let output = child.stdout.take().ok_or(UNAVAILABLE)?;
    timeout(Duration::from_secs(180), async {
        input
            .write_all(prompt.as_bytes())
            .await
            .map_err(|_| UNAVAILABLE)?;
        drop(input);
        let mut bytes = Vec::new();
        output
            .take(MAX_OUTPUT as u64)
            .read_to_end(&mut bytes)
            .await
            .map_err(|_| UNAVAILABLE)?;
        if bytes.len() >= MAX_OUTPUT || !child.wait().await.map_err(|_| UNAVAILABLE)?.success() {
            return Err(UNAVAILABLE);
        }
        let reply = std::str::from_utf8(&bytes).map_err(|_| UNAVAILABLE)?.trim();
        if reply.is_empty() {
            return Err(UNAVAILABLE);
        }
        Ok(reply.to_owned())
    })
    .await
    .map_err(|_| UNAVAILABLE)?
}
