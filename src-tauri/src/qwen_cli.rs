use reqwest::{Client, Method, StatusCode, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Mutex,
    time::Duration,
};
use tauri::{ipc::Channel, AppHandle, Manager, State};
use tauri_plugin_opener::OpenerExt;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::{Child, Command},
    sync::watch,
    time::{sleep, timeout, Instant},
};

type CliError = &'static str;
const UNAVAILABLE: CliError = "qwenCliUnavailable";
const MISSING: CliError = "qwenCliMissing";
const UNSUPPORTED: CliError = "qwenCliUnsupported";
const CANCELLED: CliError = "qwenCliCancelled";
const RECONNECT: CliError = "qwenCliReconnect";
const SUBSCRIPTION: CliError = "qwenCliSubscriptionRequired";

#[derive(Default)]
pub struct QwenCliState {
    account: tokio::sync::Mutex<()>,
    cancel_login: Mutex<Option<watch::Sender<bool>>>,
}

#[derive(Serialize)]
pub struct AccountStatus {
    connected: bool,
    email: Option<String>,
}

impl AccountStatus {
    fn disconnected() -> Self {
        Self {
            connected: false,
            email: None,
        }
    }
}

fn private_dir(path: &Path) -> Result<(), CliError> {
    fs::create_dir_all(path).map_err(|_| UNAVAILABLE)?;
    if !fs::symlink_metadata(path)
        .map_err(|_| UNAVAILABLE)?
        .is_dir()
    {
        return Err(UNAVAILABLE);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).map_err(|_| UNAVAILABLE)?;
    }
    Ok(())
}

struct Cli {
    node: PathBuf,
    entry: PathBuf,
    path: std::ffi::OsString,
    home: PathBuf,
    run: tempfile::TempDir,
}

impl Cli {
    fn new(app: &AppHandle) -> Result<Self, CliError> {
        let mut paths: Vec<_> = env::var_os("PATH")
            .into_iter()
            .flat_map(|path| env::split_paths(&path).collect::<Vec<_>>())
            .filter(|path| path.is_absolute())
            .collect();
        #[cfg(not(windows))]
        paths.extend(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].map(PathBuf::from));
        #[cfg(windows)]
        for (key, suffix) in [("ProgramFiles", "nodejs"), ("APPDATA", "npm")] {
            if let Some(path) = env::var_os(key) {
                paths.push(PathBuf::from(path).join(suffix));
            }
        }
        let node = paths
            .iter()
            .map(|path| path.join(if cfg!(windows) { "node.exe" } else { "node" }))
            .find(|path| path.is_file())
            .ok_or(MISSING)?;
        let package_entry = Path::new("@qwen-code/qwen-code/cli-entry.js");
        let bundled = app
            .path()
            .resource_dir()
            .ok()
            .map(|dir| dir.join("qwen-code").join("cli-entry.js"));
        let entry = bundled
            .into_iter()
            .chain(paths.iter().flat_map(|path| {
                [
                    path.join("qwen")
                        .canonicalize()
                        .ok()
                        .filter(|file| file.ends_with(package_entry)),
                    Some(path.join("node_modules").join(package_entry)),
                ]
                .into_iter()
                .flatten()
            }))
            .find(|file| file.is_file())
            .ok_or(MISSING)?;

        let root = app
            .path()
            .app_local_data_dir()
            .map_err(|_| UNAVAILABLE)?
            .join("qwen-cli");
        private_dir(&root)?;
        let home = root.join("home");
        private_dir(&home)?;
        let run = tempfile::Builder::new()
            .prefix("run-")
            .tempdir_in(root)
            .map_err(|_| UNAVAILABLE)?;
        private_dir(&run.path().join("workspace"))?;
        private_dir(&run.path().join("conversations"))?;
        Ok(Self {
            node,
            entry,
            home,
            run,
            path: env::join_paths(paths).map_err(|_| MISSING)?,
        })
    }

    fn command(&self) -> Command {
        let mut command = Command::new(&self.node);
        command.env_clear();
        for key in [
            "SystemRoot",
            "WINDIR",
            "TMPDIR",
            "TEMP",
            "TMP",
            "LANG",
            "LC_ALL",
        ] {
            if let Some(value) = env::var_os(key) {
                command.env(key, value);
            }
        }
        command
            .arg(&self.entry)
            .current_dir(self.run.path().join("workspace"))
            .env("PATH", &self.path)
            .env("QWEN_HOME", &self.home)
            .env("QWEN_RUNTIME_DIR", self.run.path().join("runtime"))
            .env("QWEN_CODE_SAFE_MODE", "true")
            .env("NO_COLOR", "1")
            .kill_on_drop(true)
            .stderr(Stdio::null());
        #[cfg(windows)]
        command.creation_flags(0x08000000);
        command
    }

    async fn check_version(&self) -> Result<(), CliError> {
        let mut command = self.command();
        command.arg("--version").stdin(Stdio::null());
        let output = timeout(Duration::from_secs(8), command.output())
            .await
            .map_err(|_| UNAVAILABLE)?
            .map_err(|_| MISSING)?;
        let version = std::str::from_utf8(&output.stdout)
            .map_err(|_| UNSUPPORTED)?
            .trim();
        let parts: Vec<_> = version.split('.').map(str::parse::<u32>).collect();
        // The subscription daemon routes and no-tool flags are present in this release.
        if !output.status.success()
            || !matches!(parts.as_slice(), [Ok(0), Ok(minor), Ok(patch)] if (*minor, *patch) >= (29, 1))
        {
            return Err(UNSUPPORTED);
        }
        Ok(())
    }
}

struct Daemon {
    child: Child,
    base: String,
    token: String,
    client: Client,
}

#[derive(Deserialize)]
struct Discovery {
    pid: u32,
    port: u16,
    hostname: String,
    #[serde(rename = "requireAuth")]
    require_auth: bool,
}

impl Daemon {
    async fn start(cli: &Cli) -> Result<Self, CliError> {
        cli.check_version().await?;
        let mut secret = [0_u8; 32];
        getrandom::fill(&mut secret).map_err(|_| UNAVAILABLE)?;
        let token = secret
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(20))
            .build()
            .map_err(|_| UNAVAILABLE)?;
        let child = cli
            .command()
            .args([
                "serve",
                "--hostname",
                "127.0.0.1",
                "--port",
                "0",
                "--require-auth",
                "--no-web",
                "--no-token-qr",
                "--no-telemetry",
                "--no-chat-recording",
                "--conversations-dir",
            ])
            .arg(cli.run.path().join("conversations"))
            .env("QWEN_SERVER_TOKEN", &token)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .spawn()
            .map_err(|_| UNAVAILABLE)?;
        let mut daemon = Self {
            child,
            base: String::new(),
            token,
            client,
        };
        let result = daemon.wait_until_ready(cli).await;
        match result {
            Ok(()) => Ok(daemon),
            Err(error) => {
                daemon.stop().await;
                Err(error)
            }
        }
    }

    async fn wait_until_ready(&mut self, cli: &Cli) -> Result<(), CliError> {
        let pid = self.child.id().ok_or(UNAVAILABLE)?;
        let directory = cli.run.path().join("runtime/daemon");
        let deadline = Instant::now() + Duration::from_secs(15);
        while Instant::now() < deadline {
            if self.child.try_wait().map_err(|_| UNAVAILABLE)?.is_some() {
                break;
            }
            if let Ok(entries) = fs::read_dir(&directory) {
                for record in entries.flatten() {
                    let Ok(data) = fs::read(record.path()) else {
                        continue;
                    };
                    let Ok(info) = serde_json::from_slice::<Discovery>(&data) else {
                        continue;
                    };
                    if info.pid == pid
                        && info.hostname == "127.0.0.1"
                        && info.port != 0
                        && info.require_auth
                    {
                        self.base = format!("http://127.0.0.1:{}", info.port);
                        return Ok(());
                    }
                }
            }
            sleep(Duration::from_millis(100)).await;
        }
        Err(UNAVAILABLE)
    }

    async fn send(
        &self,
        method: Method,
        route: &str,
        body: Option<Value>,
    ) -> Result<Value, CliError> {
        let mut request = self
            .client
            .request(method, format!("{}{route}", self.base))
            .bearer_auth(&self.token);
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request.send().await.map_err(|_| UNAVAILABLE)?;
        let status = response.status();
        if status == StatusCode::NO_CONTENT {
            return Ok(Value::Null);
        }
        let value = response.json::<Value>().await.map_err(|_| UNAVAILABLE)?;
        if !status.is_success() {
            return Err(response_error(status, &value));
        }
        Ok(value)
    }

    async fn stop(&mut self) {
        let Some(pid) = self.child.id() else { return };
        if matches!(self.child.try_wait(), Ok(Some(_))) {
            return;
        }
        #[cfg(unix)]
        let _ = Command::new("/bin/kill")
            .args(["-TERM", &pid.to_string()])
            .status()
            .await;
        #[cfg(windows)]
        if let Some(root) = env::var_os("SystemRoot") {
            let _ = Command::new(PathBuf::from(root).join("System32/taskkill.exe"))
                .args(["/PID", &pid.to_string(), "/T", "/F"])
                .creation_flags(0x08000000)
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .await;
        }
        if timeout(Duration::from_secs(12), self.child.wait())
            .await
            .is_err()
        {
            let _ = self.child.kill().await;
        }
    }
}

fn response_error(status: StatusCode, value: &Value) -> CliError {
    match value["code"].as_str() {
        Some("subscription_required") => SUBSCRIPTION,
        Some("access_denied" | "expired_token") => CANCELLED,
        Some("invalid_token" | "invalid_grant" | "session_changed") => RECONNECT,
        _ if status == StatusCode::UNAUTHORIZED => RECONNECT,
        _ => UNAVAILABLE,
    }
}

fn safe_id(value: &Value) -> Result<&str, CliError> {
    value
        .as_str()
        .filter(|id| {
            (1..=64).contains(&id.len())
                && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
        .ok_or(UNAVAILABLE)
}

fn authorization_url(value: &str) -> Result<String, CliError> {
    if value.len() > 2048 {
        return Err(UNAVAILABLE);
    }
    let url = Url::parse(value).map_err(|_| UNAVAILABLE)?;
    if url.scheme() != "https"
        || url.host_str() != Some("chat.qwen.ai")
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/authorize"
        || url.fragment().is_some()
    {
        return Err(UNAVAILABLE);
    }
    let mut code = false;
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "user_code"
                if !code
                    && (4..=128).contains(&value.len())
                    && value
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') =>
            {
                code = true
            }
            "client" | "paywallScene" if value == "cli" => {}
            "entry" if value == "qwen_code" => {}
            _ => return Err(UNAVAILABLE),
        }
    }
    if !code {
        return Err(UNAVAILABLE);
    }
    Ok(url.into())
}

fn account_info(user: &Value) -> AccountStatus {
    let connected = user["member_type"]
        .as_str()
        .is_some_and(|kind| kind.eq_ignore_ascii_case("plus") || kind.eq_ignore_ascii_case("pro"));
    let email = if connected {
        user["email"]
            .as_str()
            .filter(|email| {
                email.contains('@') && email.len() <= 254 && !email.chars().any(char::is_control)
            })
            .map(str::to_owned)
    } else {
        None
    };
    AccountStatus { connected, email }
}

async fn status(daemon: &Daemon) -> Result<AccountStatus, CliError> {
    let value = daemon.send(Method::GET, "/auth/subscription", None).await?;
    if value["enabled"] != true {
        return Err(UNSUPPORTED);
    }
    if value["signedIn"] != true {
        return Ok(AccountStatus::disconnected());
    }
    let user = daemon
        .send(Method::POST, "/auth/subscription/userinfo", Some(json!({})))
        .await?;
    Ok(account_info(&user))
}

async fn connect(
    daemon: &Daemon,
    app: &AppHandle,
    events: Channel<String>,
    mut cancel: watch::Receiver<bool>,
) -> Result<AccountStatus, CliError> {
    let flow = tokio::select! {
        biased;
        _ = cancel.changed() => return Err(CANCELLED),
        response = daemon.send(Method::POST, "/auth/subscription/flows?paywallScene=cli", Some(json!({}))) => response?,
    };
    let route = format!("/auth/subscription/flows/{}", safe_id(&flow["id"])?);
    let outcome = tokio::select! {
        biased;
        _ = cancel.changed() => Err(CANCELLED),
        result = timeout(Duration::from_secs(360), poll_flow(daemon, app, &route, &events)) => result.unwrap_or(Err(CANCELLED)),
    };
    let _ = daemon.send(Method::DELETE, &route, None).await;
    outcome
}

async fn poll_flow(
    daemon: &Daemon,
    app: &AppHandle,
    route: &str,
    events: &Channel<String>,
) -> Result<AccountStatus, CliError> {
    let mut last_url = None;
    loop {
        let flow = daemon.send(Method::GET, route, None).await?;
        if let Some(url) = flow["authorizationUrl"].as_str() {
            let safe_url = authorization_url(url)?;
            if last_url.as_deref() != Some(safe_url.as_str()) {
                events.send(safe_url.clone()).map_err(|_| CANCELLED)?;
                let _ = app.opener().open_url(&safe_url, None::<&str>);
                last_url = Some(safe_url);
            }
        }
        match flow["status"].as_str() {
            Some("waiting") => sleep(Duration::from_millis(900)).await,
            Some("ready") => {
                let account = account_info(&flow["userInfo"]);
                if !account.connected {
                    return Err(SUBSCRIPTION);
                }
                let capabilities = daemon.send(Method::GET, "/capabilities", None).await?;
                let workspace = capabilities["workspaces"]
                    .as_array()
                    .and_then(|workspaces| {
                        workspaces
                            .iter()
                            .find(|workspace| workspace["primary"] == true)
                    })
                    .ok_or(UNAVAILABLE)?;
                let activation = format!(
                    "/workspaces/{}/auth/subscription",
                    safe_id(&workspace["id"])?
                );
                daemon
                    .send(
                        Method::POST,
                        &activation,
                        Some(json!({"settingsScope":"user"})),
                    )
                    .await?;
                return Ok(account);
            }
            Some("error") => {
                return Err(response_error(
                    StatusCode::BAD_REQUEST,
                    &json!({"code":flow["errorCode"]}),
                ));
            }
            _ => return Err(UNAVAILABLE),
        }
    }
}

#[tauri::command]
pub async fn qwen_cli_account(
    action: String,
    events: Channel<String>,
    app: AppHandle,
    state: State<'_, QwenCliState>,
) -> Result<AccountStatus, CliError> {
    if action == "cancel" {
        if let Some(sender) = state.cancel_login.lock().map_err(|_| UNAVAILABLE)?.as_ref() {
            let _ = sender.send(true);
        }
        return Ok(AccountStatus::disconnected());
    }
    let _account = state.account.try_lock().map_err(|_| "qwenCliBusy")?;
    if !matches!(action.as_str(), "status" | "connect" | "disconnect") {
        return Err(UNAVAILABLE);
    }
    let cancel = if action == "connect" {
        let (sender, cancel) = watch::channel(false);
        *state.cancel_login.lock().map_err(|_| UNAVAILABLE)? = Some(sender);
        Some(cancel)
    } else {
        None
    };
    let result = async {
        let cli = Cli::new(&app)?;
        let mut daemon = Daemon::start(&cli).await?;
        let result = if let Some(cancel) = cancel {
            connect(&daemon, &app, events, cancel).await
        } else if action == "status" {
            status(&daemon).await
        } else {
            daemon
                .send(Method::POST, "/auth/subscription/revoke", Some(json!({})))
                .await
                .map(|_| AccountStatus::disconnected())
        };
        daemon.stop().await;
        result
    }
    .await;
    if action == "connect" {
        *state.cancel_login.lock().map_err(|_| UNAVAILABLE)? = None;
    }
    result
}

fn completion_text(output: &[u8]) -> Result<String, CliError> {
    let messages: Vec<Value> = serde_json::from_slice(output).map_err(|_| UNAVAILABLE)?;
    let event = messages
        .last()
        .filter(|event| event["type"] == "result")
        .ok_or(UNAVAILABLE)?;
    if event["subtype"] != "success" || event["is_error"] == true {
        return Err(response_error(
            StatusCode::BAD_REQUEST,
            &json!({"code":event["error"]["message"]}),
        ));
    }
    event["result"]
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
        .ok_or(UNAVAILABLE)
}

#[tauri::command]
pub async fn qwen_cli_complete(
    prompt: String,
    model: String,
    app: AppHandle,
) -> Result<String, CliError> {
    if prompt.trim().is_empty() || prompt.len() > 384 * 1024 {
        return Err(UNAVAILABLE);
    }
    let model = model.trim();
    if model.len() > 96
        || !model.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'/' | b':')
        })
        || model.starts_with('-')
    {
        return Err(UNAVAILABLE);
    }
    let state = app.state::<QwenCliState>();
    let _account = state.account.try_lock().map_err(|_| "qwenCliBusy")?;
    let cli = Cli::new(&app)?;
    cli.check_version().await?;
    let mut command = cli.command();
    command
        .args([
            "--safe-mode",
            "--bare",
            "--no-chat-recording",
            "--no-telemetry",
            "--auth-type",
            "qwen-subscription",
            "--output-format",
            "json",
            "--max-wall-time",
            "80s",
            "--max-session-turns",
            "1",
            "--max-tool-calls",
            "0",
            "--system-prompt",
            "Answer as the Plip reading assistant in the requested response format. Never execute CLI tools.",
        ])
        .args(["--exclude-tools", "read_file,edit,run_shell_command,get_goal,update_goal,web_search"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped());
    if !model.is_empty() && !model.eq_ignore_ascii_case("auto") {
        command.args(["--model", model]);
    }
    let mut child = command.spawn().map_err(|_| UNAVAILABLE)?;
    let mut stdin = child.stdin.take().ok_or(UNAVAILABLE)?;
    let mut stdout = child
        .stdout
        .take()
        .ok_or(UNAVAILABLE)?
        .take(2 * 1024 * 1024 + 1);
    let (status, output) = timeout(Duration::from_secs(95), async {
        let mut output = Vec::new();
        let write = async {
            let result = stdin.write_all(prompt.as_bytes()).await;
            drop(stdin);
            result
        };
        let (_, _) = tokio::try_join!(write, stdout.read_to_end(&mut output))?;
        drop(stdout);
        let status = child.wait().await?;
        Ok::<_, std::io::Error>((status, output))
    })
    .await
    .map_err(|_| UNAVAILABLE)?
    .map_err(|_| UNAVAILABLE)?;
    if output.len() > 2 * 1024 * 1024 {
        return Err(UNAVAILABLE);
    }
    let result = completion_text(&output);
    if status.success() {
        result
    } else {
        Err(result.err().unwrap_or(UNAVAILABLE))
    }
}
