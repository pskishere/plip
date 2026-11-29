use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, PtySize};
use serde::Serialize;
use serde_json::Value;
use std::{
    env, fs,
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Mutex,
};
use tauri::{ipc::Channel, AppHandle, Manager};

type CliError = &'static str;
const UNAVAILABLE: CliError = "miniMaxUnavailable";
const MISSING: CliError = "miniMaxCliMissing";
const CANCELLED: CliError = "miniMaxCancelled";

#[derive(Default)]
pub struct MiniMaxState {
    login: Mutex<Login>,
    account: tokio::sync::Mutex<()>,
}

#[derive(Default)]
struct Login {
    child: Option<Box<dyn ChildKiller + Send + Sync>>,
    cancelled: bool,
}

#[derive(Serialize)]
pub struct AccountStatus {
    connected: bool,
    email: Option<String>,
}

fn cli_dirs() -> Vec<PathBuf> {
    let mut paths: Vec<_> = env::var_os("PATH")
        .into_iter()
        .flat_map(|path| env::split_paths(&path).collect::<Vec<_>>())
        .filter(|path| path.is_absolute())
        .collect();
    #[cfg(not(windows))]
    paths.extend(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].map(PathBuf::from));
    #[cfg(windows)]
    if let Some(files) = env::var_os("ProgramFiles") {
        paths.push(PathBuf::from(files).join("nodejs"));
    }
    paths
}

fn cli() -> Result<(PathBuf, PathBuf, std::ffi::OsString), CliError> {
    let dirs = cli_dirs();
    let node = dirs
        .iter()
        .map(|dir| dir.join(if cfg!(windows) { "node.exe" } else { "node" }))
        .find(|file| file.is_file())
        .ok_or(MISSING)?;
    #[cfg(windows)]
    let entry = env::var_os("APPDATA")
        .map(|dir| PathBuf::from(dir).join("npm/node_modules/mmx-cli/dist/mmx.mjs"))
        .filter(|file| file.is_file())
        .or_else(|| {
            dirs.iter()
                .map(|dir| dir.join("node_modules/mmx-cli/dist/mmx.mjs"))
                .find(|file| file.is_file())
        });
    #[cfg(not(windows))]
    let entry = dirs
        .iter()
        .filter_map(|dir| dir.join("mmx").canonicalize().ok())
        .find(|file| file.is_file() && file.file_name().is_some_and(|name| name == "mmx.mjs"));
    let entry = entry.filter(|file| file.is_file()).ok_or(MISSING)?;
    Ok((node, entry, env::join_paths(dirs).map_err(|_| MISSING)?))
}

fn config_dir(app: &AppHandle) -> Result<PathBuf, CliError> {
    let path = app
        .path()
        .app_local_data_dir()
        .map_err(|_| UNAVAILABLE)?
        .join("minimax-cli");
    fs::create_dir_all(&path).map_err(|_| UNAVAILABLE)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).map_err(|_| UNAVAILABLE)?;
    }
    Ok(path)
}

const CLI_ENV: [&str; 9] = [
    "MINIMAX_API_KEY",
    "MINIMAX_BASE_URL",
    "MINIMAX_REGION",
    "MINIMAX_OUTPUT",
    "MINIMAX_VERBOSE",
    "MINIMAX_TIMEOUT",
    "NODE_OPTIONS",
    "NODE_PATH",
    "CI",
];

fn run_cli(directory: &Path, args: &[String]) -> Result<String, CliError> {
    let (node, entry, path) = cli()?;
    let mut command = Command::new(node);
    for key in CLI_ENV {
        command.env_remove(key);
    }
    let output = command
        .arg(entry)
        .args(args)
        .args(["--non-interactive", "--output", "json", "--timeout", "90"])
        .env_remove("FORCE_COLOR")
        .envs([
            ("MMX_CONFIG_DIR", directory.as_os_str()),
            ("PATH", path.as_os_str()),
        ])
        .envs([("NO_COLOR", "1")])
        .stdin(Stdio::null())
        .output()
        .map_err(|_| UNAVAILABLE)?;
    if !output.status.success() {
        return Err(match output.status.code() {
            Some(3) => "miniMaxReconnect",
            Some(4) => "miniMaxLimit",
            _ => UNAVAILABLE,
        });
    }
    String::from_utf8(output.stdout).map_err(|_| UNAVAILABLE)
}

fn account_status(directory: &Path) -> Result<AccountStatus, CliError> {
    let value: Value =
        serde_json::from_str(&run_cli(directory, &["auth".into(), "status".into()])?)
            .map_err(|_| UNAVAILABLE)?;
    let connected = value["method"] == "oauth";
    let email = connected
        .then(|| value["account"].as_str())
        .flatten()
        .filter(|text| text.contains('@') && text.len() < 256)
        .map(str::to_owned);
    Ok(AccountStatus { connected, email })
}

fn sign_in(
    app: &AppHandle,
    directory: &Path,
    region: &str,
    events: Channel<String>,
) -> Result<(), CliError> {
    let (node, entry, path) = cli()?;
    let pty = native_pty_system()
        .openpty(PtySize {
            rows: 24,
            cols: 100,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|_| UNAVAILABLE)?;
    let mut command = CommandBuilder::new(node);
    command.arg(entry);
    command.args(["auth", "login", "--recommend", "--region", region]);
    for key in CLI_ENV {
        command.env_remove(key);
    }
    command.env("MMX_CONFIG_DIR", directory);
    command.env("PATH", path);
    command.env("NO_COLOR", "1");
    let state = app.state::<MiniMaxState>();
    let mut reader = pty.master.try_clone_reader().map_err(|_| UNAVAILABLE)?;
    let mut login = state.login.lock().map_err(|_| UNAVAILABLE)?;
    if login.cancelled {
        return Err(CANCELLED);
    }
    let child = pty.slave.spawn_command(command).map_err(|_| UNAVAILABLE)?;
    login.child = Some(child.clone_killer());
    drop(login);
    drop(pty.slave);

    let mut child = child;
    for line in BufReader::new(&mut reader).lines().map_while(Result::ok) {
        if let Some(code) = line.trim().strip_prefix("Code:").map(str::trim) {
            if (4..=32).contains(&code.len())
                && code.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            {
                let _ = events.send(code.to_owned());
            }
        }
    }
    let result = child.wait();
    let mut login = state.login.lock().map_err(|_| UNAVAILABLE)?;
    login.child = None;
    if login.cancelled {
        return Err(CANCELLED);
    }
    result
        .ok()
        .filter(|status| status.success())
        .map(|_| ())
        .ok_or(UNAVAILABLE)
}

#[tauri::command]
pub async fn minimax_account(
    action: String,
    region: Option<String>,
    events: Channel<String>,
    app: AppHandle,
) -> Result<AccountStatus, CliError> {
    let state = app.state::<MiniMaxState>();
    if action == "cancel" {
        let mut login = state.login.lock().map_err(|_| UNAVAILABLE)?;
        if let Some(child) = &mut login.child {
            child.kill().map_err(|_| UNAVAILABLE)?;
        }
        login.cancelled = true;
        return Ok(AccountStatus {
            connected: false,
            email: None,
        });
    }
    let _account = if action == "status" {
        state.account.lock().await
    } else {
        state.account.try_lock().map_err(|_| "miniMaxBusy")?
    };
    if action == "connect" {
        state.login.lock().map_err(|_| UNAVAILABLE)?.cancelled = false;
    }
    let directory = config_dir(&app)?;
    let worker_app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        match action.as_str() {
            "status" => {}
            "connect" => {
                let region = region
                    .as_deref()
                    .filter(|r| matches!(*r, "global" | "cn"))
                    .ok_or(UNAVAILABLE)?;
                sign_in(&worker_app, &directory, region, events)?;
            }
            "disconnect" => {
                run_cli(
                    &directory,
                    &["auth".into(), "logout".into(), "--yes".into()],
                )?;
            }
            _ => return Err(UNAVAILABLE),
        }
        account_status(&directory)
    })
    .await
    .map_err(|_| UNAVAILABLE)?
}

#[tauri::command]
pub async fn minimax_chat(
    model: String,
    messages: Vec<Value>,
    tools: Vec<Value>,
    app: AppHandle,
) -> Result<Value, CliError> {
    if !matches!(model.as_str(), "MiniMax-M3.1-Flash" | "MiniMax-M3") || tools.len() > 64 {
        return Err(UNAVAILABLE);
    }
    let state = app.state::<MiniMaxState>();
    let _account = state.account.lock().await;
    let directory = config_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let request = tempfile::tempdir().map_err(|_| UNAVAILABLE)?;
        let messages = serde_json::to_vec(&messages).map_err(|_| UNAVAILABLE)?;
        if messages.len() > 8 * 1024 * 1024 {
            return Err(UNAVAILABLE);
        }
        let message_file = request.path().join("messages.json");
        fs::write(&message_file, messages).map_err(|_| UNAVAILABLE)?;
        let mut args = vec![
            "text".into(),
            "chat".into(),
            "--model".into(),
            model,
            "--messages-file".into(),
            message_file
                .into_os_string()
                .into_string()
                .map_err(|_| UNAVAILABLE)?,
        ];
        for (index, tool) in tools.iter().enumerate() {
            let path = request.path().join(format!("tool-{index}.json"));
            fs::write(&path, serde_json::to_vec(tool).map_err(|_| UNAVAILABLE)?)
                .map_err(|_| UNAVAILABLE)?;
            args.push("--tool".into());
            args.push(
                path.into_os_string()
                    .into_string()
                    .map_err(|_| UNAVAILABLE)?,
            );
        }
        let output = run_cli(&directory, &args)?;
        serde_json::from_str(&output).map_err(|_| UNAVAILABLE)
    })
    .await
    .map_err(|_| UNAVAILABLE)?
}
