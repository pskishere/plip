use serde::Serialize;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use tauri::{command, AppHandle};
use tauri_plugin_fs::FsExt;

use crate::youtube::{cookie_file_path, quickjs_binary, ytdlp_binary};

/// Serializes the writes to the shared cookie jar: several browser probes
/// can finish at the same time and must not clobber each other.
static JAR_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// The browsers we can pull a YouTube sign-in from, in the order we try them.
const BROWSERS: &[&str] = &["chrome", "edge", "brave", "chromium", "opera", "vivaldi", "firefox", "safari"];

/// The result of harvesting a browser's YouTube cookies.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct YoutubeBrowserLogin {
    pub browser: String,
    /// True when the browser carried a signed-in YouTube session.
    pub signed_in: bool,
}

/// Why a browser's cookies could not be read.
///
/// A browser that is simply not signed in and a browser that cannot be read
/// at all are very different problems for the user, so the drawer has to be
/// able to tell them apart.
#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum YoutubeProbeFailure {
    /// The browser keeps its cookies encrypted and refuses to hand them to
    /// other programs. Chrome and Edge encrypt them with app-bound
    /// encryption, so no third-party tool can read them.
    Locked,
    /// The browser is still running, so it keeps its cookie database locked
    /// and the app cannot even make a copy of it to read.
    Running,
    /// The operating system denied Plip access to the browser's profile data
    /// (for example macOS App Data / Full Disk Access privacy controls).
    PermissionDenied,
    /// The browser is not installed, or it has no profile on this machine.
    Missing,
    /// The browser cannot be read on this system at all (Safari on Windows).
    Unsupported,
    /// The browser did not answer in time.
    Timeout,
    /// Something else went wrong.
    Unknown,
}

/// How a browser protects its cookie store.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct YoutubeBrowserEncryption {
    /// The app knows a switch for this browser.
    pub can_disable: bool,
    /// The switch is already off.
    pub disabled: bool,
    /// Where the switch lives for the current user.
    pub path: Option<String>,
    /// The command that turns the switch off for the current user.
    pub command: Option<String>,
    /// The command that turns it off machine-wide.
    pub admin_command: Option<String>,
    /// The command that turns the switch back on.
    pub restore_command: Option<String>,
    /// The command that turns it back on machine-wide.
    pub admin_restore_command: Option<String>,
}

/// What one browser probe found.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct YoutubeBrowserProbe {
    pub id: String,
    pub name: String,
    /// The browser holds a signed-in YouTube session.
    pub signed_in: bool,
    /// Why the browser could not be read, if it could not.
    pub failure: Option<YoutubeProbeFailure>,
    /// How the browser protects its cookies, when the app knows.
    pub encryption: Option<YoutubeBrowserEncryption>,
}

/// Open the sign-in window and keep the session it produces.
///
/// The desktop build opens the system browser and reads the session out of a
/// local browser afterwards: Google's passkey prompt is a native dialog an
/// embedded window cannot show. A phone has no browser to read from, so
/// there the app opens a window of its own and takes the cookies straight
/// out of it.
///
/// The answer says whether the session is already stored: true on mobile,
/// where the window hands it over, false on the desktop, where the browser
/// still has to be read afterwards.
#[command]
pub async fn youtube_open_login(app: AppHandle) -> Result<bool, String> {
    #[cfg(target_os = "android")]
    {
        use tauri::Manager;

        let cookies = app
            .state::<tauri_plugin_plip_youtube::YoutubeSignIn<tauri::Wry>>()
            .0
            .run_mobile_plugin_async::<String>("signIn", ())
            .await
            .map_err(|error| format!("登录窗口没有返回结果：{error}"))?;
        store_session(&app, &cookies).await?;
        return Ok(true);
    }
    #[cfg(target_os = "ios")]
    {
        // Safari keeps its cookies to itself and the app has no way of
        // reading them, so the sign-in happens in a window of the app's own,
        // written in Swift. It hands the session of that window back.
        let cookies = crate::ios_youtube_signin::sign_in()
            .await
            .map_err(|error| error)?;
        match cookies {
            crate::ios_youtube_signin::SignIn::Session(header) => {
                store_session(&app, &header).await?;
            }
            crate::ios_youtube_signin::SignIn::Cancelled => {
                return Err("已取消登录。".into());
            }
            crate::ios_youtube_signin::SignIn::Failed => {
                return Err("登录窗口没有返回结果，请再试一次。".into());
            }
        }
        return Ok(true);
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        use tauri_plugin_opener::OpenerExt;

        app.opener()
            .open_url(
                "https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fwww.youtube.com%2F",
                None::<&str>,
            )
            .map_err(|_| "无法打开系统浏览器，请手动访问 youtube.com 登录。".to_string())?;
        Ok(false)
    }
}

/// Open an in-app YouTube sign-in window on desktop and capture its session
/// cookies directly from the embedded webview once sign-in finishes.
///
/// Unlike lifting cookies from Safari/Chrome/Edge, this never touches other
/// apps' profiles or triggers macOS Full Disk Access / Chrome App-Bound
/// Encryption restrictions. Returns `Ok(true)` once a signed-in session is
/// saved, or `Ok(false)` if the user closed the window before completing login.
#[command]
pub async fn youtube_open_in_app_login(app: AppHandle) -> Result<bool, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        youtube_open_login(app).await
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        use std::collections::HashSet;
        use tauri::Manager;

        const LOGIN_LABEL: &str = "plip-youtube-login";
        let login_url: tauri::Url =
            "https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fwww.youtube.com%2F"
                .parse()
                .map_err(|e| format!("无效的登录地址：{e}"))?;

        if let Some(existing) = app.get_webview_window(LOGIN_LABEL) {
            let _ = existing.unminimize();
            let _ = existing.show();
            let _ = existing.set_focus();
        } else {
            let ua = if cfg!(target_os = "macos") {
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15"
            } else if cfg!(target_os = "windows") {
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
            } else {
                "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
            };
            let created = tauri::WebviewWindowBuilder::new(
                &app,
                LOGIN_LABEL,
                tauri::WebviewUrl::External(login_url),
            )
            .title("登录 YouTube — Plip")
            .inner_size(520.0, 760.0)
            .center()
            .visible(true)
            .focused(true)
            .accept_first_mouse(true)
            .disable_drag_drop_handler()
            .enable_clipboard_access()
            .user_agent(ua)
            .build()
            .map_err(|e| format!("无法打开应用内登录窗口：{e}"))?;
            let _ = created.set_focus();
        }

        // Use `win.cookies()` rather than `cookies_for_url`: wry's macOS
        // `cookies_for_url` compares `cookie.domain() == url.domain()`
        // literally, which drops wildcard `.youtube.com` session cookies.
        let collect_jar = |win: tauri::WebviewWindow| -> Result<String, String> {
            let all = win
                .cookies()
                .map_err(|e| format!("读取登录 Cookie 失败：{e}"))?;
            let mut seen = HashSet::new();
            let mut jar = String::from("# Netscape HTTP Cookie File\n# browser: plip-webview\n");
            for cookie in all {
                let name = cookie.name().trim();
                let value = cookie.value().trim();
                if name.is_empty() || value.is_empty() {
                    continue;
                }
                let raw_domain = cookie.domain().unwrap_or(".youtube.com").trim();
                let lower = raw_domain.to_ascii_lowercase();
                let is_yt_or_google = lower == "youtube.com"
                    || lower.ends_with(".youtube.com")
                    || lower == "google.com"
                    || lower.ends_with(".google.com");
                if !is_yt_or_google {
                    continue;
                }
                let path = cookie.path().unwrap_or("/");
                if !seen.insert((lower, path.to_owned(), name.to_owned())) {
                    continue;
                }
                let include_subdomains = if raw_domain.starts_with('.') {
                    "TRUE"
                } else {
                    "FALSE"
                };
                let secure = if cookie.secure().unwrap_or(false) {
                    "TRUE"
                } else {
                    "FALSE"
                };
                let expires = cookie
                    .expires_datetime()
                    .map(|dt| dt.unix_timestamp().max(0))
                    .unwrap_or(2_147_483_647);
                let prefix = if cookie.http_only().unwrap_or(false) {
                    "#HttpOnly_"
                } else {
                    ""
                };
                jar.push_str(&format!(
                    "{prefix}{raw_domain}\t{include_subdomains}\t{path}\t{secure}\t{expires}\t{name}\t{value}\n"
                ));
            }
            Ok(jar)
        };

        let jar_path = cookie_file_path(&app)?;
        if let Some(parent) = jar_path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("无法创建登录信息目录：{e}"))?;
        }

        let deadline = Instant::now() + Duration::from_secs(600);
        while Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(700)).await;
            let Some(win) = app.get_webview_window(LOGIN_LABEL) else {
                return Ok(false);
            };
            let on_youtube = win
                .url()
                .ok()
                .and_then(|u| u.host_str().map(|h| h.to_ascii_lowercase()))
                .is_some_and(|h| h == "youtube.com" || h.ends_with(".youtube.com"));
            if !on_youtube {
                continue;
            }
            let win_for_read = win.clone();
            let jar_text = tauri::async_runtime::spawn_blocking(move || collect_jar(win_for_read))
                .await
                .map_err(|e| format!("读取登录状态失败：{e}"))??;

            let scratch = jar_path.with_extension("webview.scratch.txt");
            std::fs::write(&scratch, &jar_text)
                .map_err(|e| format!("无法保存登录信息：{e}"))?;
            let signed_in = jar_is_signed_in(&scratch);
            let _ = std::fs::remove_file(&scratch);
            if !signed_in {
                continue;
            }

            // Give YouTube a brief moment to finish writing late session cookies
            // (e.g. SAPISID / __Secure-1PSIDTS) before taking the final snapshot.
            tokio::time::sleep(Duration::from_millis(900)).await;
            let final_jar = if let Some(win_again) = app.get_webview_window(LOGIN_LABEL) {
                tauri::async_runtime::spawn_blocking(move || collect_jar(win_again))
                    .await
                    .ok()
                    .and_then(Result::ok)
                    .unwrap_or(jar_text)
            } else {
                jar_text
            };

            let jar_path_for_lock = jar_path.clone();
            let scratch_for_lock = jar_path.with_extension("webview.final.txt");
            tauri::async_runtime::spawn_blocking(move || {
                let _guard = JAR_LOCK.lock().map_err(|_| "登录信息正被占用".to_string())?;
                std::fs::write(&scratch_for_lock, &final_jar)
                    .map_err(|e| format!("无法保存登录信息：{e}"))?;
                if !jar_is_signed_in(&scratch_for_lock) {
                    let _ = std::fs::remove_file(&scratch_for_lock);
                    return Err("未能检测到完整的 YouTube 登录凭证，请重试。".to_owned());
                }
                match std::fs::rename(&scratch_for_lock, &jar_path_for_lock) {
                    Ok(()) => Ok(()),
                    Err(error) => {
                        let _ = std::fs::remove_file(&scratch_for_lock);
                        Err(format!("无法保存登录信息：{error}"))
                    }
                }
            })
            .await
            .map_err(|e| format!("无法保存登录信息：{e}"))??;

            if let Some(win_close) = app.get_webview_window(LOGIN_LABEL) {
                let _ = win_close.close();
            }
            return Ok(true);
        }

        if let Some(win_close) = app.get_webview_window(LOGIN_LABEL) {
            let _ = win_close.close();
        }
        Err("应用内登录超时，请重试。".into())
    }
}

/// Remove the stored YouTube session.
///
/// Signing out only clears the cookie jar Plip keeps for YouTube: the user's
/// browser sessions are theirs and are never touched. The jar lock is held
/// across the removal so a browser probe finishing at the same moment cannot
/// write a session back right after the sign-out.
#[command]
pub async fn youtube_logout(app: AppHandle) -> Result<(), String> {
    let jar_path = cookie_file_path(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = JAR_LOCK.lock().map_err(|_| "登录信息正被占用".to_string())?;
        match std::fs::remove_file(&jar_path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(format!("无法清除 YouTube 登录信息：{error}")),
        }
    })
    .await
    .map_err(|e| format!("无法清除 YouTube 登录信息：{e}"))?
}

/// Store the session the mobile sign-in window handed over.
///
/// The window gives back a cookie header; the jar is the shape the rest of
/// the app reads the session from, so the header is written as one.
#[cfg(any(target_os = "android", target_os = "ios"))]
async fn store_session(app: &AppHandle, cookies: &str) -> Result<(), String> {
    let lines = session_cookie_lines(cookies);
    if lines.is_empty() {
        return Err("登录窗口里没有拿到 YouTube 的登录信息。".into());
    }
    let jar_path = cookie_file_path(app)?;
    if let Some(parent) = jar_path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("无法创建登录信息目录：{e}"))?;
    }
    let mut jar = String::from("# Netscape HTTP Cookie File\n# Written by Plip\n");
    for line in &lines {
        jar.push_str(line);
        jar.push('\n');
    }
    // The session is checked before it replaces the stored one: a window
    // that produced nothing must not cost the user the session they have.
    let scratch = jar_path.with_extension("mobile.scratch.txt");
    std::fs::write(&scratch, &jar).map_err(|e| format!("无法保存登录信息：{e}"))?;
    if !jar_is_signed_in(&scratch) {
        let _ = std::fs::remove_file(&scratch);
        return Err("登录窗口里没有拿到 YouTube 的登录状态，请先登录再点「完成登录」。".into());
    }
    let scratch_for_lock = scratch.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = JAR_LOCK.lock().map_err(|_| "登录信息正被占用".to_string())?;
        match std::fs::rename(&scratch_for_lock, &jar_path) {
            Ok(()) => Ok(()),
            Err(error) => {
                let _ = std::fs::remove_file(&scratch_for_lock);
                Err(format!("无法保存登录信息：{error}"))
            }
        }
    })
    .await
    .map_err(|e| format!("无法保存登录信息：{e}"))??;
    Ok(())
}

/// The jar lines of a cookie header.
///
/// The header is what a browser sends; the jar is what the app stores. The
/// session cookies of YouTube live on the domain itself, so every cookie
/// of the header is stored for it.
#[cfg(any(target_os = "android", target_os = "ios", test))]
pub(crate) fn session_cookie_lines(cookies: &str) -> Vec<String> {
    cookies
        .split(';')
        .filter_map(|pair| {
            let (name, value) = pair.split_once('=')?;
            let name = name.trim();
            let value = value.trim();
            if name.is_empty() || value.is_empty() {
                return None;
            }
            Some(format!(
                ".youtube.com\tTRUE\t/\tTRUE\t2147483647\t{name}\t{value}"
            ))
        })
        .collect()
}

fn browser_label(id: &str) -> String {
    match id {
        "chrome" => "Google Chrome".to_owned(),
        "edge" => "Microsoft Edge".to_owned(),
        "brave" => "Brave".to_owned(),
        "chromium" => "Chromium".to_owned(),
        "opera" => "Opera".to_owned(),
        "vivaldi" => "Vivaldi".to_owned(),
        "firefox" => "Firefox".to_owned(),
        "safari" => "Safari".to_owned(),
        other => other.to_owned(),
    }
}

/// Copy the YouTube cookies a browser holds into the app's cookie jar.
///
/// The browser does the sign-in (it can show the system's passkey prompt),
/// so the app only has to lift the resulting session. Cookies that are not
/// YouTube-related are dropped: the jar is handed to yt-dlp as-is.
///
/// The probe URL points at a closed port on purpose: yt-dlp writes the
/// cookie jar when it finishes its run, and reaching out to YouTube would
/// make every probe wait for the network (and for YouTube's rate limiting)
/// for no reason. A refused connection ends the run right away.
async fn harvest_browser_cookies(
    app: &AppHandle,
    browser: &str,
) -> Result<bool, (YoutubeProbeFailure, String)> {
    let bin = ytdlp_binary(app).map_err(|e| (YoutubeProbeFailure::Unknown, e))?;
    let jar_path = cookie_file_path(app).map_err(|e| (YoutubeProbeFailure::Unknown, e))?;
    if let Some(parent) = jar_path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| {
            (
                YoutubeProbeFailure::Unknown,
                format!("无法创建登录信息目录：{e}"),
            )
        })?;
    }
    // yt-dlp writes the jar as a side effect of this run; the URL only has to
    // be resolvable so it does not bail out before dumping the cookies.
    // It goes to a scratch file first: a browser that is not signed in still
    // yields cookies, and those must never replace a working session. The
    // scratch file is per-browser, because several browsers are probed at
    // the same time and would otherwise overwrite each other's jar.
    let scratch = jar_path.with_extension(format!("{browser}.scratch.txt"));
    let browser_id = browser.to_owned();
    let quickjs = quickjs_binary(app);
    // The run borrows the scratch file, the caller still has to look at it.
    let scratch_for_run = scratch.clone();

    // yt-dlp can take seconds here, so it must not block the UI thread.
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        // On Windows, Chromium mixes v20 app-bound cookies into the database
        // and yt-dlp aborts on the first one, so we hand it a filtered copy.
        // On macOS/Linux there is no v20 app-bound encryption and Chromium
        // stores `Cookies` directly in `<profile>/Cookies` (not `Network/`),
        // so pass the newest profile directory straight to yt-dlp.
        #[cfg(target_os = "windows")]
        let mut profile = None;
        let mut session_locked = false;
        let mut browser_spec = browser_id.clone();
        if chromium_browser(&browser_id) {
            if let Some(files) = chromium_files(&browser_id) {
                #[cfg(target_os = "windows")]
                {
                    let readable = readable_profile(&files.cookies, &files.local_state)
                        .map_err(|failure| (failure, failure_message(&browser_id, failure)))?;
                    browser_spec = format!("{browser_id}:{}", readable.profile.to_string_lossy());
                    session_locked = readable.session_locked;
                    profile = Some(readable);
                }
                #[cfg(not(target_os = "windows"))]
                {
                    let _ = &mut session_locked;
                    if let Some(profile_dir) = chromium_profile_dir(&files.cookies) {
                        browser_spec =
                            format!("{browser_id}:{}", profile_dir.to_string_lossy());
                    }
                }
            }
        }
        let mut args: Vec<String> = vec![
            "--cookies-from-browser".into(),
            browser_spec,
            "--cookies".into(),
            scratch_for_run.to_string_lossy().into_owned(),
            "--proxy".into(),
            String::new(),
            "--skip-download".into(),
            "--no-warnings".into(),
            "--playlist-items".into(),
            "0".into(),
        ];
        if let Some(qjs) = quickjs {
            args.push("--js-runtimes".into());
            args.push(format!("quickjs:{qjs}"));
        }
        args.push("http://127.0.0.1:1/".into());

        // A scratch file left over from an earlier run must not be mistaken
        // for the result of this one: yt-dlp writes it at the very end, so a
        // run that died half way leaves it behind.
        let _ = std::fs::remove_file(&scratch_for_run);

        let output = match run_ytdlp(&bin, &args) {
            Ok(output) => output,
            // The component could not even be started. That is not a
            // problem with the browser, so it is reported as it is.
            Err(error) => {
                return Err((
                    YoutubeProbeFailure::Unknown,
                    format!("无法运行视频解析组件：{error}"),
                ))
            }
        };
        // The copy of the browser profile has to stay on disk until yt-dlp
        // has read it; it goes away when this closure ends.
        #[cfg(target_os = "windows")]
        drop(profile);
        Ok((output, session_locked))
    })
    .await
    .map_err(|e| {
        (
            YoutubeProbeFailure::Unknown,
            format!("无法运行视频解析组件：{e}"),
        )
    })?;

    let (output, session_locked) = match outcome {
        Ok(result) => result,
        Err((failure, message)) => return Err((failure, message)),
    };

    if !scratch.exists() {
        let failure = classify_failure(&output.stderr, output.timed_out);
        return Err((failure, failure_message(browser, failure)));
    }

    // A signed-in session carries the long-lived visitor/session cookies;
    // a signed-out browser only yields short-lived preference cookies.
    let signed_in = jar_is_signed_in(&scratch);
    if !signed_in {
        let _ = std::fs::remove_file(&scratch);
        // The session cookies of this browser exist, but the app is not
        // allowed to read them. That is a different problem from a browser
        // that was never signed in, and it has a different fix.
        if session_locked {
            return Err((
                YoutubeProbeFailure::Locked,
                failure_message(browser, YoutubeProbeFailure::Locked),
            ));
        }
        return Ok(false);
    }
    // Only a real session is allowed to replace the stored jar. The swap is
    // serialised because several browsers may finish at the same moment.
    let jar_path_for_lock = jar_path.clone();
    let scratch_for_lock = scratch.clone();
    // Remember which browser the session came from, so a refresh can go
    // straight to it instead of probing every browser again.
    let browser_for_lock = browser.to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = JAR_LOCK.lock().map_err(|_| "cookie jar is locked".to_string())?;
        let contents = std::fs::read_to_string(&scratch_for_lock)
            .map_err(|e| format!("无法读取登录信息：{e}"))?;
        std::fs::write(
            &scratch_for_lock,
            mark_browser(&contents, &browser_for_lock),
        )
        .map_err(|e| format!("无法标记登录信息的来源：{e}"))?;
        std::fs::rename(&scratch_for_lock, &jar_path_for_lock)
            .map_err(|e| format!("无法保存登录信息：{e}"))?;
        Ok::<(), String>(())
    })
    .await
    .map_err(|e| {
        (
            YoutubeProbeFailure::Unknown,
            format!("无法保存登录信息：{e}"),
        )
    })?
    .map_err(|e| (YoutubeProbeFailure::Unknown, e))?;
    Ok(true)
}

/// What yt-dlp said while it was looking for cookies.
struct YtdlpOutput {
    stderr: String,
    /// The browser did not answer within the time limit.
    timed_out: bool,
}

/// Run yt-dlp with a time limit.
///
/// A probe must never hang the drawer: a locked browser can stall, and the
/// user is waiting for an answer.
fn run_ytdlp(bin: &str, args: &[String]) -> Result<YtdlpOutput, String> {
    let mut child = match Command::new(Path::new(bin))
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(child) => child,
        Err(error) => return Err(format!("{error}")),
    };
    // The message is read while the process runs: a full pipe would block it.
    let mut pipe = child.stderr.take();
    let reader = std::thread::spawn(move || {
        let mut text = String::new();
        if let Some(mut pipe) = pipe.take() {
            let _ = pipe.read_to_string(&mut text);
        }
        text
    });

    let deadline = Instant::now() + Duration::from_secs(30);
    let mut timed_out = false;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {}
            Err(_) => break,
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            timed_out = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(60));
    }
    let stderr = reader.join().unwrap_or_default();
    Ok(YtdlpOutput { stderr, timed_out })
}

/// Work out why yt-dlp could not read a browser's cookies.
///
/// Its own message says more than "not signed in": Chrome and Edge refuse
/// to hand their cookies to another program, and a browser that is simply
/// not installed must not look like a failed sign-in.
fn classify_failure(stderr: &str, timed_out: bool) -> YoutubeProbeFailure {
    if timed_out {
        return YoutubeProbeFailure::Timeout;
    }
    let text = stderr.to_lowercase();
    // A browser that is still running keeps its cookie database locked, so
    // the copy never even happens. That is not the same problem as an
    // encrypted cookie store: quitting the browser is all it takes.
    if (text.contains("could not copy") && text.contains("cookie"))
        || text.contains("database is locked")
    {
        return YoutubeProbeFailure::Running;
    }
    if text.contains("failed to decrypt") || text.contains("app-bound") {
        return YoutubeProbeFailure::Locked;
    }
    if text.contains("operation not permitted")
        || text.contains("permission denied")
        || text.contains("permissionerror")
    {
        return YoutubeProbeFailure::PermissionDenied;
    }
    if text.contains("unsupported platform") {
        return YoutubeProbeFailure::Unsupported;
    }
    if text.contains("could not find")
        || text.contains("no such file")
        || text.contains("not found")
    {
        return YoutubeProbeFailure::Missing;
    }
    YoutubeProbeFailure::Unknown
}

/// Explain a failed probe in the user's words.
fn failure_message(browser: &str, failure: YoutubeProbeFailure) -> String {
    let label = browser_label(browser);
    match failure {
        YoutubeProbeFailure::Locked => {
            if policy_hive(browser).is_some() {
                format!(
                    "{} 的登录信息被浏览器的应用绑定加密保护，其他程序无法读取。请先关掉它的 Cookie 加密，再重新登录一次 YouTube。",
                    label
                )
            } else {
                format!(
                    "{} 的登录信息被浏览器的应用绑定加密保护，其他程序无法读取。请改用 Firefox 登录 YouTube，或导出 cookies.txt 后导入。",
                    label
                )
            }
        }
        YoutubeProbeFailure::Running => format!(
            "{} 还在运行，它的 Cookie 数据库正被占用。请完全退出浏览器（包括托盘里的后台进程）后重试。",
            label
        ),
        YoutubeProbeFailure::PermissionDenied => format!(
            "系统限制了 Plip 读取 {} 的登录数据。请在「系统设置 → 隐私与安全性 → 完全磁盘访问权限」（或允许 Plip 访问其他 App 的数据）中授权后重试，或导出 cookies.txt 后导入。",
            label
        ),
        YoutubeProbeFailure::Unsupported => format!("{} 在当前系统不可用。", label),
        YoutubeProbeFailure::Missing => format!(
            "未找到 {} 的用户配置，请确认已安装并在其中登录 YouTube。",
            label
        ),
        YoutubeProbeFailure::Timeout => format!("读取 {} 的登录信息超时，请重试。", label),
        YoutubeProbeFailure::Unknown => format!(
            "未能从 {} 读取登录信息，请确认已在该浏览器中登录 YouTube。",
            label
        ),
    }
}

/// Note in the cookie jar which browser the session came from.
///
/// The note goes after the header line: yt-dlp only accepts a cookie file
/// that starts with the Netscape header, and it reads the file itself every
/// time the session is used.
fn mark_browser(contents: &str, browser: &str) -> String {
    let note = format!("# browser: {browser}");
    match contents.split_once('\n') {
        Some((header, rest)) => format!("{header}\n{note}\n{rest}"),
        None => format!("{note}\n{contents}"),
    }
}

/// The cookies that only a signed-in browser carries.
///
/// They are what "this browser is signed in" means, so the two places that
/// look for a session — the stored jar and the browser's own database — ask
/// for the same list.
#[cfg(any(target_os = "windows", test))]
const SESSION_COOKIE_NAMES: &[&str] = &[
    "SID",
    "HSID",
    "SSID",
    "APISID",
    "SAPISID",
    "__Secure-1PSID",
    "__Secure-3PSID",
    "__Secure-1PAPISID",
    "__Secure-3PAPISID",
];

/// Primary YouTube session cookies (strictly scoped to `youtube.com`).
const PRIMARY_YOUTUBE_SESSION_COOKIES: &[&str] = &[
    "SID",
    "HSID",
    "SSID",
    "APISID",
    "SAPISID",
    "LOGIN_INFO",
    "__Secure-1PSID",
    "__Secure-1PAPISID",
];

fn is_youtube_cookie_domain(domain: &str) -> bool {
    let lower = domain.trim().to_ascii_lowercase();
    lower == "youtube.com" || lower.ends_with(".youtube.com")
}

/// Decide whether the harvested jar carries a real YouTube session.
pub(crate) fn jar_is_signed_in(jar_path: &std::path::Path) -> bool {
    let Ok(text) = std::fs::read_to_string(jar_path) else {
        return false;
    };
    for line in text.lines() {
        let line = line.trim_end_matches(['\r', '\n']);
        if line.is_empty() {
            continue;
        }
        // Netscape jars mark HttpOnly cookies with a "#HttpOnly_" prefix.
        // The session cookies (SID, SSID, SAPISID) are HttpOnly, so treating
        // every "#" line as a comment would report a signed-in browser as
        // signed out.
        let line = line.strip_prefix("#HttpOnly_").unwrap_or(line);
        if line.starts_with('#') {
            continue;
        }
        let mut parts = line.split('\t');
        let (Some(domain), Some(_flag), Some(path), Some(_secure), Some(_expires), Some(name)) =
            (parts.next(), parts.next(), parts.next(), parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        if path != "/" || !is_youtube_cookie_domain(domain) {
            continue;
        }
        if PRIMARY_YOUTUBE_SESSION_COOKIES.contains(&name) {
            return true;
        }
    }
    false
}

/// Try every known browser until one yields a signed-in YouTube session.
///
/// This runs yt-dlp once per browser, which can take seconds (the browser
/// has to decrypt its cookie store), so it must not run on the main thread.
#[command]
pub async fn youtube_import_browser_cookies(app: AppHandle) -> Result<YoutubeBrowserLogin, String> {
    let (browser, probes) = probe_until_signed_in(&app).await;
    match browser {
        Some(browser) => Ok(YoutubeBrowserLogin {
            browser,
            signed_in: true,
        }),
        // The sweep failed: say why, because "no browser is signed in" is
        // a very different problem from "this browser cannot be read".
        None => Err(sweep_failure_message(&probes)),
    }
}

/// Explain a failed sweep in the user's words.
fn sweep_failure_message(probes: &[YoutubeBrowserProbe]) -> String {
    let locked: Vec<&str> = probes
        .iter()
        .filter(|probe| probe.failure == Some(YoutubeProbeFailure::Locked))
        .map(|probe| probe.name.as_str())
        .collect();
    if !locked.is_empty() {
        // The browsers that have a switch can be unlocked; the others have
        // to be replaced by a browser that keeps its cookies readable.
        let unlockable = probes.iter().any(|probe| {
            probe.failure == Some(YoutubeProbeFailure::Locked) && policy_hive(&probe.id).is_some()
        });
        let advice = if unlockable {
            "请先关掉它们的 Cookie 加密，再重新登录一次 YouTube。"
        } else {
            "请改用 Firefox 登录 YouTube，或导出 cookies.txt 后导入。"
        };
        return format!(
            "{} 的登录信息被浏览器的应用绑定加密保护，其他程序无法读取。{advice}",
            locked.join("、")
        );
    }
    let permission_denied: Vec<&str> = probes
        .iter()
        .filter(|probe| probe.failure == Some(YoutubeProbeFailure::PermissionDenied))
        .map(|probe| probe.name.as_str())
        .collect();
    if !permission_denied.is_empty() {
        return format!(
            "系统限制了 Plip 读取 {} 的登录数据。请在「系统设置 → 隐私与安全性 → 完全磁盘访问权限」（或允许 Plip 访问其他 App 的数据）中授权后重试，或导出 cookies.txt 后导入。",
            permission_denied.join("、")
        );
    }
    let readable: Vec<&str> = probes
        .iter()
        .filter(|probe| probe.failure.is_none())
        .map(|probe| probe.name.as_str())
        .collect();
    if readable.is_empty() {
        return "没有找到可以读取登录信息的浏览器，请改用 Firefox 登录 YouTube，或导出 cookies.txt 后导入。"
            .to_owned();
    }
    format!(
        "{} 中没有找到已登录的 YouTube，请先在浏览器里登录再重试。",
        readable.join("、")
    )
}

/// Probe every browser at the same time and report what each one said.
///
/// The drawer shows this instead of a silent "not signed in": a browser
/// whose cookies cannot be decrypted is a different problem from a browser
/// the user simply has not signed in to.
#[command]
pub async fn youtube_probe_browsers(app: AppHandle) -> Vec<YoutubeBrowserProbe> {
    let mut tasks = Vec::new();
    for browser in BROWSERS {
        let app = app.clone();
        let browser = (*browser).to_owned();
        tasks.push(tokio::spawn(async move { probe_browser(&app, &browser).await }));
    }
    let mut probes = Vec::new();
    for task in tasks {
        if let Ok(probe) = task.await {
            probes.push(probe);
        }
    }
    // Keep the canonical order so the UI does not shuffle between runs.
    probes.sort_by_key(|probe| browser_order(&probe.id));
    probes
}

/// Probe the browsers until one of them holds a session.
///
/// The answer is the browser that holds a signed-in YouTube session, and
/// what the browsers said along the way — the drawer shows that instead of
/// a silent "not signed in".
async fn probe_until_signed_in(app: &AppHandle) -> (Option<String>, Vec<YoutubeBrowserProbe>) {
    let (sender, mut receiver) = tokio::sync::mpsc::unbounded_channel::<YoutubeBrowserProbe>();
    for browser in BROWSERS {
        let app = app.clone();
        let browser = (*browser).to_owned();
        let sender = sender.clone();
        tauri::async_runtime::spawn(async move {
            // The receiver is gone once a browser has answered, so a probe
            // that finishes later has nowhere to report to.
            let _ = sender.send(probe_browser(&app, &browser).await);
        });
    }
    drop(sender);
    let mut probes = Vec::new();
    while let Some(probe) = receiver.recv().await {
        let signed_in = probe.signed_in;
        let id = probe.id.clone();
        probes.push(probe);
        // The first browser that answers wins: the common case does not
        // wait for the slower ones.
        if signed_in {
            return (Some(id), probes);
        }
    }
    (None, probes)
}

/// Look at one browser and report what it holds.
async fn probe_browser(app: &AppHandle, browser: &str) -> YoutubeBrowserProbe {
    let id = browser.to_owned();
    // A browser this system cannot read at all, or one that is not
    // installed, is answered without starting yt-dlp: the binary alone
    // takes a couple of seconds to unpack, and there are eight of them.
    if !browser_supported(&id) {
        return probe_result(id, false, Some(YoutubeProbeFailure::Unsupported));
    }
    if let Some(failure) = preflight_browser_failure(&id) {
        return probe_result(id, false, Some(failure));
    }
    let outcome = harvest_browser_cookies(app, &id).await;
    let (signed_in, failure) = match outcome {
        Ok(signed_in) => (signed_in, None),
        Err((failure, _)) => (false, Some(failure)),
    };
    probe_result(id, signed_in, failure)
}

/// Turn what a probe found into what the drawer shows.
fn probe_result(
    id: String,
    signed_in: bool,
    failure: Option<YoutubeProbeFailure>,
) -> YoutubeBrowserProbe {
    let encryption = youtube_browser_encryption(id.clone());
    YoutubeBrowserProbe {
        name: browser_label(&id),
        id,
        signed_in,
        failure,
        // Only the browsers that encrypt their cookies need this.
        encryption: encryption.can_disable.then_some(encryption),
    }
}

/// Where a browser stands in the order the app tries them.
fn browser_order(id: &str) -> usize {
    BROWSERS
        .iter()
        .position(|browser| *browser == id)
        .unwrap_or(usize::MAX)
}

/// Whether this browser can be read on this system at all.
fn browser_supported(browser: &str) -> bool {
    match browser {
        // Safari only keeps its cookies in a readable file on macOS.
        "safari" => cfg!(target_os = "macos"),
        _ => true,
    }
}

/// Inspect a browser's local profile directory before spawning yt-dlp.
///
/// Distinguishes a browser that is not installed (`Missing`) from one whose
/// profile exists on disk but is blocked by OS privacy controls such as macOS
/// App Data / Full Disk Access (`PermissionDenied`).
fn preflight_browser_failure(browser: &str) -> Option<YoutubeProbeFailure> {
    if !browser_supported(browser) {
        return Some(YoutubeProbeFailure::Unsupported);
    }
    if chromium_browser(browser) {
        return match lookup_chromium_files(browser) {
            ChromiumLookup::Found(_) => None,
            ChromiumLookup::PermissionDenied => Some(YoutubeProbeFailure::PermissionDenied),
            ChromiumLookup::Missing => Some(YoutubeProbeFailure::Missing),
        };
    }
    let dirs = browser_profile_dirs(browser);
    if dirs.is_empty() {
        return None;
    }
    let mut saw_dir = false;
    let mut saw_permission_denied = false;
    for dir in dirs {
        if !dir.exists() {
            continue;
        }
        saw_dir = true;
        match std::fs::read_dir(&dir) {
            Ok(_) => return None,
            Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
                saw_permission_denied = true;
            }
            Err(_) => {}
        }
    }
    if saw_permission_denied {
        Some(YoutubeProbeFailure::PermissionDenied)
    } else if saw_dir {
        None
    } else {
        Some(YoutubeProbeFailure::Missing)
    }
}

/// Whether this browser could hold a session worth reading.
///
/// Starting yt-dlp for it takes a couple of seconds, so a browser that is
/// not installed is answered without it.
fn browser_worth_reading(browser: &str) -> bool {
    preflight_browser_failure(browser).is_none()
}

/// Where a browser keeps its profile on this machine.
///
/// yt-dlp looks in the same places, so a browser whose directory is not
/// there cannot be read either.
#[cfg(target_os = "windows")]
fn browser_profile_dirs(browser: &str) -> Vec<PathBuf> {
    let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    let roaming = std::env::var_os("APPDATA").map(PathBuf::from);
    let one = |base: Option<PathBuf>, rest: &str| -> Vec<PathBuf> {
        base.map(|base| vec![base.join(rest)]).unwrap_or_default()
    };
    match browser {
        "chrome" => one(local, r"Google\Chrome\User Data"),
        "edge" => one(local, r"Microsoft\Edge\User Data"),
        "brave" => one(local, r"BraveSoftware\Brave-Browser\User Data"),
        "chromium" => one(local, r"Chromium\User Data"),
        "opera" => one(roaming, r"Opera Software\Opera Stable"),
        "vivaldi" => one(local, r"Vivaldi\User Data"),
        "firefox" => {
            let mut dirs = one(roaming, r"Mozilla\Firefox\Profiles");
            dirs.extend(one(
                local,
                r"Packages\Mozilla.Firefox_n80bbvh6b1yt2\LocalCache\Roaming\Mozilla\Firefox\Profiles",
            ));
            dirs
        }
        _ => Vec::new(),
    }
}

/// Where a browser keeps its profile on this machine.
#[cfg(target_os = "macos")]
fn browser_profile_dirs(browser: &str) -> Vec<PathBuf> {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let support = |rest: &str| -> Vec<PathBuf> {
        home.as_ref()
            .map(|home| vec![home.join("Library/Application Support").join(rest)])
            .unwrap_or_default()
    };
    match browser {
        "chrome" => support("Google/Chrome"),
        "edge" => support("Microsoft Edge"),
        "brave" => support("BraveSoftware/Brave-Browser"),
        "chromium" => support("Chromium"),
        "opera" => support("com.operasoftware.Opera"),
        "vivaldi" => support("Vivaldi"),
        "firefox" => support("Firefox/Profiles"),
        "safari" => home
            .as_ref()
            .map(|home| vec![home.join("Library/Cookies")])
            .unwrap_or_default(),
        _ => Vec::new(),
    }
}

/// Where a browser keeps its profile on this machine.
#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn browser_profile_dirs(browser: &str) -> Vec<PathBuf> {
    let config = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".config"))
        });
    let one = |rest: &str| -> Vec<PathBuf> {
        config
            .as_ref()
            .map(|config| vec![config.join(rest)])
            .unwrap_or_default()
    };
    match browser {
        "chrome" => one("google-chrome"),
        "edge" => one("microsoft-edge"),
        "brave" => one("BraveSoftware/Brave-Browser"),
        "chromium" => one("chromium"),
        "opera" => one("opera"),
        "vivaldi" => one("vivaldi"),
        _ => Vec::new(),
    }
}

// ---------------------------------------------------------------------------
// Reading a Chromium cookie store
// ---------------------------------------------------------------------------

/// The browsers whose cookie store Chromium encrypts.
///
/// Firefox and Safari keep their cookies where any program can read them,
/// so they need none of the trouble below.
fn chromium_browser(browser: &str) -> bool {
    matches!(
        browser,
        "chrome" | "edge" | "brave" | "chromium" | "opera" | "vivaldi"
    )
}

/// The prefix of a cookie the browser encrypted with the user's own key.
///
/// These are the cookies another program can decrypt, because the key is
/// protected by the user's login. The other prefix, "v20", belongs to the
/// app-bound cookies no other program may read.
#[cfg(any(target_os = "windows", test))]
const USER_KEY_PREFIX: &[u8] = b"v10";

/// The name of the file that holds the key of a Chromium cookie store.
const LOCAL_STATE_FILE: &str = "Local State";

/// The name of a Chromium cookie database.
const COOKIE_DATABASE_FILE: &str = "Cookies";

/// Folders of a browser profile that never hold cookies.
///
/// They are skipped while looking for the cookie database: they hold
/// thousands of files that have nothing to do with the login.
const BUSY_FOLDERS: &[&str] = &[
    "Cache",
    "Code Cache",
    "GPUCache",
    "ShaderCache",
    "DawnCache",
    "DawnWebGPUCache",
    "GraphiteDawnCache",
    "Crashpad",
    "Extensions",
    "Service Worker",
    "Media Cache",
    "component_crx_cache",
    "IndexedDB",
    "Local Storage",
    "Session Storage",
    "blob_storage",
    "Shared Dictionary",
    "Safe Browsing",
    "optimization_guide_prediction_model",
    "File System",
];

/// The files a Chromium browser keeps its cookies in.
struct ChromiumFiles {
    /// The cookie database.
    cookies: PathBuf,
    /// The file that holds the key that protects the cookies.
    #[cfg_attr(not(target_os = "windows"), allow(dead_code))]
    local_state: PathBuf,
}

/// Resolve the Chromium profile directory from its `Cookies` database path:
/// `.../Default/Network/Cookies` -> `.../Default` (Windows/Chrome 127+)
/// `.../Default/Cookies`         -> `.../Default` (macOS/Linux)
#[cfg(any(not(target_os = "windows"), test))]
fn chromium_profile_dir(cookies_path: &Path) -> Option<PathBuf> {
    let parent = cookies_path.parent()?;
    if parent.file_name().and_then(|n| n.to_str()) == Some("Network") {
        parent.parent().map(Path::to_path_buf)
    } else {
        Some(parent.to_path_buf())
    }
}

enum ChromiumLookup {
    Found(ChromiumFiles),
    PermissionDenied,
    Missing,
}

/// Find the cookie database and the key file of a Chromium browser.
///
/// The layout has moved over the years: Chrome 127 put the database into
/// the "Network" folder of the profile, older versions kept it in the
/// profile folder itself. The newest database wins, because that is the
/// profile the user is actually using.
fn lookup_chromium_files(browser: &str) -> ChromiumLookup {
    let mut permission_denied = false;
    for root in browser_profile_dirs(browser) {
        if !root.is_dir() {
            continue;
        }
        let mut found = ChromiumFilesFound::default();
        collect_chromium_files(&root, 0, &mut found);
        if let (Some((_, local_state)), Some((_, cookies))) = (found.local_state, found.cookies) {
            return ChromiumLookup::Found(ChromiumFiles {
                cookies,
                local_state,
            });
        }
        if found.permission_denied {
            permission_denied = true;
        }
    }
    if permission_denied {
        ChromiumLookup::PermissionDenied
    } else {
        ChromiumLookup::Missing
    }
}

fn chromium_files(browser: &str) -> Option<ChromiumFiles> {
    match lookup_chromium_files(browser) {
        ChromiumLookup::Found(files) => Some(files),
        ChromiumLookup::PermissionDenied | ChromiumLookup::Missing => None,
    }
}

/// What the walk over a browser profile turned up.
#[derive(Default)]
struct ChromiumFilesFound {
    /// The key file, with the time it was written.
    local_state: Option<(std::time::SystemTime, PathBuf)>,
    /// The cookie database, with the time it was written.
    cookies: Option<(std::time::SystemTime, PathBuf)>,
    /// True when the OS denied reading the profile directory (e.g. macOS TCC).
    permission_denied: bool,
}

/// Walk a browser profile looking for the files that hold its cookies.
fn collect_chromium_files(dir: &Path, depth: usize, found: &mut ChromiumFilesFound) {
    // The cookie database sits a few folders down, but there is no point in
    // walking a whole profile tree.
    if depth > 4 {
        return;
    }
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) => {
            if error.kind() == std::io::ErrorKind::PermissionDenied {
                found.permission_denied = true;
            }
            return;
        }
    };
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        let path = entry.path();
        if file_type.is_dir() {
            if !BUSY_FOLDERS.contains(&name) {
                collect_chromium_files(&path, depth + 1, found);
            }
            continue;
        }
        let written = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .unwrap_or(std::time::UNIX_EPOCH);
        let slot = match name {
            LOCAL_STATE_FILE => &mut found.local_state,
            COOKIE_DATABASE_FILE => &mut found.cookies,
            _ => continue,
        };
        // Several profiles can live side by side; the one that was written
        // last is the one in use.
        if slot.as_ref().is_none_or(|(stamp, _)| written > *stamp) {
            *slot = Some((written, path));
        }
    }
}

/// A copy of a Chromium profile that holds only the cookies the app can read.
#[cfg(any(target_os = "windows", test))]
struct ReadableProfile {
    /// Keeps the copy on disk for as long as yt-dlp needs it.
    _dir: tempfile::TempDir,
    /// The profile folder that is handed to yt-dlp.
    profile: PathBuf,
    /// A YouTube session was among the cookies that had to be left out.
    session_locked: bool,
}

/// Copy a Chromium profile, leaving out the cookies the app cannot read.
///
/// Chrome and Edge protect their cookie store twice: once with a key that
/// belongs to the user, and once with a key that belongs to the browser
/// process itself. Only the first kind can be lifted by another program.
///
/// yt-dlp cannot cope with a store that holds both: it gives up on the
/// whole thing the moment it meets a cookie it cannot decrypt, and a
/// browser that was used before its app-bound encryption was turned off
/// keeps a lot of those. So the app reads the cookie database itself,
/// leaves out the cookies it may not read, and hands yt-dlp a copy of what
/// is left.
#[cfg(any(target_os = "windows", test))]
fn readable_profile(
    cookies: &Path,
    local_state: &Path,
) -> Result<ReadableProfile, YoutubeProbeFailure> {
    let dir = tempfile::Builder::new()
        .prefix("plip-cookies-")
        .tempdir()
        .map_err(|_| YoutubeProbeFailure::Unknown)?;
    let profile = dir.path().join("Default");
    std::fs::create_dir_all(profile.join("Network"))
        .map_err(|_| YoutubeProbeFailure::Unknown)?;
    // The key that protects the readable cookies lives in the browser's
    // "Local State" file. It is copied next to the profile, where yt-dlp
    // looks for it, and into the profile itself, for the browsers that
    // keep their key and their profile together.
    let key = std::fs::read(local_state).map_err(|_| YoutubeProbeFailure::Missing)?;
    std::fs::write(dir.path().join(LOCAL_STATE_FILE), &key)
        .map_err(|_| YoutubeProbeFailure::Unknown)?;
    std::fs::write(profile.join(LOCAL_STATE_FILE), &key)
        .map_err(|_| YoutubeProbeFailure::Unknown)?;
    let network_db = profile.join("Network").join(COOKIE_DATABASE_FILE);
    let session_locked = copy_readable_cookies(cookies, &network_db)?;
    let _ = std::fs::copy(&network_db, profile.join(COOKIE_DATABASE_FILE));
    Ok(ReadableProfile {
        _dir: dir,
        profile,
        session_locked,
    })
}

/// Write a cookie database that holds only the cookies the app can read.
///
/// The rows that are copied are the ones that can be decrypted: the cookies
/// the browser encrypted with the user's key, and the ones that were never
/// encrypted at all. Everything else is left out.
///
/// Returns whether a YouTube session was among the cookies that were left
/// out, because that is the difference between "this browser is not signed
/// in" and "this browser's session cannot be read".
#[cfg(any(target_os = "windows", test))]
fn copy_readable_cookies(
    source: &Path,
    destination: &Path,
) -> Result<bool, YoutubeProbeFailure> {
    let source_db = open_cookie_database(source)?;
    let session_locked = count_locked_sessions(&source_db)?;
    let version = cookie_store_version(&source_db)?;
    let secure = secure_column(&source_db)?;
    let readable = hex_prefix(USER_KEY_PREFIX);
    let query = format!(
        "SELECT host_key, name, value, encrypted_value, path, expires_utc, {secure} \
         FROM cookies WHERE encrypted_value IS NULL OR encrypted_value = x'' \
            OR hex(substr(encrypted_value, 1, 3)) = ?1"
    );
    let mut statement = source_db
        .prepare(&query)
        .map_err(|_| YoutubeProbeFailure::Unknown)?;
    let rows = statement
        .query_map([readable.as_str()], |row| {
            Ok((
                row.get::<_, Option<String>>(0)?.unwrap_or_default(),
                row.get::<_, Option<String>>(1)?.unwrap_or_default(),
                row.get::<_, Option<String>>(2)?.unwrap_or_default(),
                row.get::<_, Option<Vec<u8>>>(3)?.unwrap_or_default(),
                row.get::<_, Option<String>>(4)?.unwrap_or_default(),
                row.get::<_, Option<i64>>(5)?.unwrap_or_default(),
                row.get::<_, Option<i64>>(6)?.unwrap_or_default(),
            ))
        })
        .map_err(|_| YoutubeProbeFailure::Unknown)?;
    let mut cookies = Vec::new();
    for row in rows {
        cookies.push(row.map_err(|_| YoutubeProbeFailure::Unknown)?);
    }
    drop(statement);
    drop(source_db);

    let copy =
        rusqlite::Connection::open(destination).map_err(|_| YoutubeProbeFailure::Unknown)?;
    copy.execute_batch(
        "CREATE TABLE meta(key TEXT NOT NULL UNIQUE PRIMARY KEY, value TEXT);
         CREATE TABLE cookies(
             host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB,
             path TEXT, expires_utc INTEGER, is_secure INTEGER);",
    )
    .map_err(|_| YoutubeProbeFailure::Unknown)?;
    copy.execute(
        "INSERT INTO meta(key, value) VALUES ('version', ?1)",
        [version.as_str()],
    )
    .map_err(|_| YoutubeProbeFailure::Unknown)?;
    for (host, name, value, encrypted, path, expires, secure) in cookies {
        copy.execute(
            "INSERT INTO cookies(host_key, name, value, encrypted_value, path, \
             expires_utc, is_secure) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            rusqlite::params![host, name, value, encrypted, path, expires, secure],
        )
        .map_err(|_| YoutubeProbeFailure::Unknown)?;
    }
    Ok(session_locked)
}

/// The version of the cookie store, which says how its cookies are encrypted.
#[cfg(any(target_os = "windows", test))]
fn cookie_store_version(database: &rusqlite::Connection) -> Result<String, YoutubeProbeFailure> {
    database
        .query_row("SELECT value FROM meta WHERE key = 'version'", [], |row| {
            row.get::<_, Option<String>>(0)
        })
        .map(|version| version.unwrap_or_default())
        .map_err(|_| YoutubeProbeFailure::Unknown)
}

/// The name of the column that says whether a cookie may only travel securely.
///
/// The column was renamed in Chrome 96; the older name is still in use in
/// older stores.
#[cfg(any(target_os = "windows", test))]
fn secure_column(database: &rusqlite::Connection) -> Result<&'static str, YoutubeProbeFailure> {
    let mut statement = database
        .prepare("PRAGMA table_info(cookies)")
        .map_err(|_| YoutubeProbeFailure::Unknown)?;
    let mut rows = statement
        .query([])
        .map_err(|_| YoutubeProbeFailure::Unknown)?;
    while let Some(row) = rows.next().map_err(|_| YoutubeProbeFailure::Unknown)? {
        let name: Option<String> = row.get(1).map_err(|_| YoutubeProbeFailure::Unknown)?;
        match name.as_deref() {
            Some("is_secure") => return Ok("is_secure"),
            Some("secure") => return Ok("secure"),
            _ => {}
        }
    }
    Err(YoutubeProbeFailure::Unknown)
}

/// Open a browser's cookie database for reading.
///
/// The database is read where it lies: the browser may well be running, and
/// a database that is being written to can still be read, as long as the
/// reader is patient.
#[cfg(any(target_os = "windows", test))]
fn open_cookie_database(path: &Path) -> Result<rusqlite::Connection, YoutubeProbeFailure> {
    let database = rusqlite::Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|error| classify_database_error(&error))?;
    // A browser that is writing its cookies holds the database for a moment
    // at a time; waiting for it beats giving up.
    let _ = database.busy_timeout(Duration::from_secs(5));
    Ok(database)
}

/// Work out why a browser's cookie database could not be read.
#[cfg(any(target_os = "windows", test))]
fn classify_database_error(error: &rusqlite::Error) -> YoutubeProbeFailure {
    match error {
        rusqlite::Error::SqliteFailure(failure, _) => match failure.code {
            // The browser is busy with its own cookies right now.
            rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked => {
                YoutubeProbeFailure::Running
            }
            // There is no database where the browser was expected to keep it.
            rusqlite::ErrorCode::CannotOpen => YoutubeProbeFailure::Missing,
            _ => YoutubeProbeFailure::Unknown,
        },
        _ => YoutubeProbeFailure::Unknown,
    }
}

/// Whether a YouTube session was among the cookies that had to be left out.
///
/// The session cookies are the ones that say a browser is signed in. If they
/// are among the unreadable ones, the browser is signed in but the app
/// cannot see it, which the user has to be told about.
#[cfg(any(target_os = "windows", test))]
fn count_locked_sessions(database: &rusqlite::Connection) -> Result<bool, YoutubeProbeFailure> {
    // The names come from the one list, so the query and the stored jar
    // cannot disagree about what a session is.
    let names = SESSION_COOKIE_NAMES
        .iter()
        .map(|name| format!("'{name}'"))
        .collect::<Vec<_>>()
        .join(", ");
    let query = format!(
        "SELECT COUNT(*) FROM cookies \
         WHERE encrypted_value IS NOT NULL AND encrypted_value <> x'' \
           AND hex(substr(encrypted_value, 1, 3)) <> ?1 \
           AND (host_key LIKE '%youtube.com' OR host_key LIKE '%google.com') \
           AND name IN ({names})"
    );
    let count: i64 = database
        .query_row(&query, [hex_prefix(USER_KEY_PREFIX)], |row| row.get(0))
        .map_err(|error| classify_database_error(&error))?;
    Ok(count > 0)
}

/// The hexadecimal form of a cookie prefix, for the database queries.
#[cfg(any(target_os = "windows", test))]
fn hex_prefix(prefix: &[u8]) -> String {
    prefix.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Take over a cookie jar the user exported from their browser.
///
/// Chrome and Edge encrypt their cookie store, so the app cannot read it.
/// A browser extension can export it instead; this command copies that
/// export into the app's own jar, keeping only the YouTube cookies.
#[command]
pub async fn youtube_import_cookies_file(app: AppHandle, path: String) -> Result<bool, String> {
    let source = Path::new(&path);
    let contents = match std::fs::read_to_string(source) {
        Ok(text) => text,
        Err(direct) => {
            // The mobile file picker hands back a content:// URI, which only
            // the filesystem plugin can read.
            let file: tauri_plugin_fs::FilePath = path
                .parse()
                .map_err(|_| format!("无法读取 {path}：{direct}"))?;
            let bytes = app
                .fs()
                .read(file)
                .map_err(|error| format!("无法读取 {path}：{error}"))?;
            String::from_utf8_lossy(&bytes).into_owned()
        }
    };
    let lines = youtube_cookie_lines(&contents);
    if lines.is_empty() {
        return Err("该文件里没有 YouTube 的登录信息，请导出 youtube.com 的 Cookie 后再试。".into());
    }
    let jar_path = cookie_file_path(&app)?;
    if let Some(parent) = jar_path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let mut jar = String::from("# Netscape HTTP Cookie File\n# Imported by Plip\n");
    for line in lines {
        jar.push_str(&line);
        jar.push('\n');
    }
    // The import is checked before it replaces the stored session: a file
    // that holds no session must not cost the user the one they have.
    let scratch = jar_path.with_extension("import.scratch.txt");
    std::fs::write(&scratch, &jar).map_err(|e| format!("无法保存登录信息：{e}"))?;
    if !jar_is_signed_in(&scratch) {
        let _ = std::fs::remove_file(&scratch);
        return Err("该文件里没有 YouTube 的登录状态，请先在浏览器中登录 YouTube 再导出。".into());
    }
    // The swap is serialised: the session may be refreshed at the same time.
    let scratch_for_lock = scratch.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = JAR_LOCK.lock().map_err(|_| "登录信息正被占用".to_string())?;
        match std::fs::rename(&scratch_for_lock, &jar_path) {
            Ok(()) => Ok(()),
            Err(error) => {
                let _ = std::fs::remove_file(&scratch_for_lock);
                Err(format!("无法保存登录信息：{error}"))
            }
        }
    })
    .await
    .map_err(|e| format!("无法保存登录信息：{e}"))??;
    Ok(true)
}

/// Keep only the YouTube and Google cookies of an exported jar.
///
/// The export holds every cookie of the browser, and the app has no reason
/// to keep the ones that belong to other sites.
fn youtube_cookie_lines(contents: &str) -> Vec<String> {
    contents
        .lines()
        .filter_map(|line| {
            let line = line.trim_end();
            if line.is_empty() {
                return None;
            }
            // "#HttpOnly_" marks a real cookie; every other "#" line is a
            // comment and carries no cookie at all.
            let body = line.strip_prefix("#HttpOnly_").unwrap_or(line);
            if body.starts_with('#') {
                return None;
            }
            let domain = body.split('\t').next().unwrap_or_default().to_lowercase();
            if !domain.contains("youtube.com") && !domain.contains("google.com") {
                return None;
            }
            Some(line.to_owned())
        })
        .collect()
}

/// Import the cookies of one specific browser.
#[command]
pub async fn youtube_import_browser_cookies_from(
    app: AppHandle,
    browser: String,
) -> Result<YoutubeBrowserLogin, String> {
    let signed_in = harvest_browser_cookies(&app, &browser)
        .await
        .map_err(|(_, message)| message)?;
    Ok(YoutubeBrowserLogin {
        browser,
        signed_in,
    })
}

/// Re-lift the YouTube session from a browser without the user asking.
///
/// The browser rotates its session cookies every now and then, which leaves
/// the app with a jar that no longer works ("cookies are no longer valid").
/// When a request fails that way, the app refreshes the jar on its own and
/// retries once, so the user never has to sign in again by hand.
pub(crate) async fn youtube_refresh_session(app: AppHandle) -> Result<bool, String> {
    // The browser the jar came from is tried first: it is the one most likely
    // to still be signed in, and it saves probing the others.
    let mut order: Vec<String> = Vec::new();
    if let Ok(jar) = cookie_file_path(&app) {
        if let Ok(contents) = std::fs::read_to_string(&jar) {
            for line in contents.lines() {
                if let Some(browser) = line.strip_prefix("# browser: ") {
                    let browser = browser.trim().to_owned();
                    if BROWSERS.contains(&browser.as_str()) && !order.contains(&browser) {
                        order.push(browser);
                    }
                    break;
                }
            }
        }
    }
    for browser in BROWSERS {
        let browser = (*browser).to_owned();
        if !order.contains(&browser) {
            order.push(browser);
        }
    }
    for browser in order {
        if !browser_worth_reading(&browser) {
            continue;
        }
        if harvest_browser_cookies(&app, &browser).await.unwrap_or(false) {
            return Ok(true);
        }
    }
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_jar(contents: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "plip-jar-test-{}-{}.txt",
            std::process::id(),
            contents.len()
        ));
        std::fs::write(&path, contents).unwrap();
        path
    }

    #[test]
    fn a_signed_in_jar_is_recognized() {
        let path = write_jar(
            "# Netscape HTTP Cookie File\n\
             .youtube.com\tTRUE\t/\tTRUE\t1812449988\tSID\tabc123\n\
             .youtube.com\tTRUE\t/\tTRUE\t1812449988\tHSID\tdef456\n",
        );
        assert!(jar_is_signed_in(&path));
        std::fs::remove_file(path).ok();

        let http_only = write_jar(
            "#HttpOnly_.youtube.com\tTRUE\t/\tFALSE\t0\tSID\tsecret\n\
             #HttpOnly_.youtube.com\tTRUE\t/\tFALSE\t0\tSSID\tsecret2\n",
        );
        assert!(jar_is_signed_in(&http_only));
        std::fs::remove_file(http_only).ok();
    }

    #[test]
    fn the_session_of_the_window_becomes_a_signed_in_jar() {
        let lines = session_cookie_lines("SID=abc123; SSID=def456; PREF=ghi789");
        assert_eq!(lines.len(), 3);
        assert!(lines.iter().all(|line| line.starts_with(".youtube.com\tTRUE\t/\tTRUE\t")));
        assert!(lines[0].ends_with("\tSID\tabc123"));
        let path = write_jar(&format!("# Netscape HTTP Cookie File\n{}\n", lines.join("\n")));
        assert!(jar_is_signed_in(&path));
        std::fs::remove_file(path).ok();

        let visitor = session_cookie_lines("PREF=abc123; VISITOR_INFO1_LIVE=def456");
        let visitor_path = write_jar(&format!("# Netscape HTTP Cookie File\n{}\n", visitor.join("\n")));
        assert!(!jar_is_signed_in(&visitor_path));
        std::fs::remove_file(visitor_path).ok();
    }

    #[test]
    fn google_only_or_stale_3p_cookies_do_not_count_as_youtube_session() {
        let path = write_jar(
            "# Netscape HTTP Cookie File\n\
             .google.com\tTRUE\t/\tTRUE\t1812449988\tSID\tabc123\n\
             .youtube.com\tTRUE\t/\tTRUE\t1812449988\t__Secure-3PSID\tdef456\n",
        );
        assert!(!jar_is_signed_in(&path));
        std::fs::remove_file(path).ok();
    }

    #[test]
    fn session_cookies_outside_the_root_path_are_ignored() {
        let path = write_jar(
            "# Netscape HTTP Cookie File\n\
             .youtube.com\tTRUE\t/account\tTRUE\t1812449988\tSID\tabc123\n",
        );
        assert!(!jar_is_signed_in(&path));
        std::fs::remove_file(path).ok();
    }

    #[test]
    fn classifies_probe_failures_for_locked_running_missing_and_denied_browsers() {
        assert_eq!(
            classify_failure("ERROR: Failed to decrypt with DPAPI.", false),
            YoutubeProbeFailure::Locked
        );
        assert_eq!(
            classify_failure(
                "ERROR: Could not copy Chrome cookie database. See https://github.com/yt-dlp/yt-dlp/issues/7271",
                false,
            ),
            YoutubeProbeFailure::Running
        );
        assert_eq!(
            classify_failure("ERROR: could not find brave cookies database", false),
            YoutubeProbeFailure::Missing
        );
        assert_eq!(
            classify_failure("ERROR: unsupported platform: win32", false),
            YoutubeProbeFailure::Unsupported
        );
        assert_eq!(classify_failure("", true), YoutubeProbeFailure::Timeout);
        assert_eq!(
            classify_failure(
                "PermissionError: [Errno 1] Operation not permitted: '/Users/k/Library/Cookies/Cookies.binarycookies'",
                false,
            ),
            YoutubeProbeFailure::PermissionDenied
        );
    }

    #[test]
    fn sweep_failure_message_reports_permission_denied_clearly() {
        let probes = vec![YoutubeBrowserProbe {
            id: "chrome".into(),
            name: "Google Chrome".into(),
            signed_in: false,
            failure: Some(YoutubeProbeFailure::PermissionDenied),
            encryption: None,
        }];
        let message = sweep_failure_message(&probes);
        assert!(message.contains("Google Chrome"));
        assert!(message.contains("完全磁盘访问权限"));
    }

    #[test]
    fn only_youtube_cookies_are_kept_from_an_export() {
        let export = "# Netscape HTTP Cookie File\n\
             .example.com\tTRUE\t/\tFALSE\t0\tsecret\tvalue\n\
             .youtube.com\tTRUE\t/\tFALSE\t0\tSID\tvalue\n\
             #HttpOnly_.youtube.com\tTRUE\t/\tFALSE\t0\tSSID\tvalue\n\
             # a comment\n";
        let lines = youtube_cookie_lines(export);
        assert_eq!(lines.len(), 2);
        assert!(lines.iter().all(|line| line.contains("youtube.com")));
    }

    #[test]
    fn the_command_a_user_can_paste_writes_the_documented_policy() {
        let command = policy_command("HKCU", r"Software\Policies\Google\Chrome", false);
        assert_eq!(
            command,
            r#"reg add "HKCU\Software\Policies\Google\Chrome" /v ApplicationBoundEncryptionEnabled /t REG_DWORD /d 0 /f"#
        );
        let restore = policy_command("HKCU", r"Software\Policies\Google\Chrome", true);
        assert!(restore.ends_with("/d 1 /f"));
        let arguments = policy_arguments("HKLM", r"Software\Policies\Microsoft\Edge", false);
        assert!(arguments.starts_with(r#"add "HKLM\Software\Policies\Microsoft\Edge""#));
        assert!(arguments.ends_with("/d 0 /f"));
    }

    /// Write a cookie database that looks like the one a browser keeps.
    fn write_cookie_database(
        path: &Path,
        rows: &[(&str, &str, Option<&[u8]>)],
    ) {
        let database = rusqlite::Connection::open(path).unwrap();
        database
            .execute_batch(
                "CREATE TABLE meta(key TEXT NOT NULL UNIQUE PRIMARY KEY, value TEXT);
                 CREATE TABLE cookies(
                     host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB,
                     path TEXT, expires_utc INTEGER, is_secure INTEGER);",
            )
            .unwrap();
        database
            .execute("INSERT INTO meta(key, value) VALUES ('version', '24')", [])
            .unwrap();
        for (host, name, encrypted) in rows {
            database
                .execute(
                    "INSERT INTO cookies(host_key, name, value, encrypted_value, path, \
                     expires_utc, is_secure) VALUES (?1, ?2, '', ?3, '/', 0, 1)",
                    rusqlite::params![host, name, encrypted],
                )
                .unwrap();
        }
    }

    #[test]
    fn only_the_cookies_the_app_may_read_are_copied() {
        let dir = tempfile::tempdir().unwrap();
        let local_state = dir.path().join(LOCAL_STATE_FILE);
        std::fs::write(&local_state, "{}").unwrap();
        let cookies = dir.path().join(COOKIE_DATABASE_FILE);
        write_cookie_database(
            &cookies,
            &[
                (".youtube.com", "SID", Some(b"v10readable".as_slice())),
                (".youtube.com", "HSID", Some(b"v20locked".as_slice())),
                (".youtube.com", "PREF", None),
            ],
        );

        let profile = readable_profile(&cookies, &local_state).unwrap();
        // The session cookie the app may not read has to be noticed: the
        // browser is signed in, but the app cannot see it.
        assert!(profile.session_locked);
        // The key file is copied where yt-dlp looks for it.
        assert!(profile.profile.parent().unwrap().join(LOCAL_STATE_FILE).exists());
        assert!(profile.profile.join(LOCAL_STATE_FILE).exists());

        let copy = rusqlite::Connection::open(profile.profile.join("Network").join(COOKIE_DATABASE_FILE)).unwrap();
        let names: Vec<String> = copy
            .prepare("SELECT name FROM cookies ORDER BY name")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .map(|row| row.unwrap())
            .collect();
        // The locked cookie is left out, the readable and the plain ones stay.
        assert_eq!(names, vec!["PREF".to_owned(), "SID".to_owned()]);
        // The version of the store travels with it, so yt-dlp knows how the
        // cookies have to be read.
        let version: String = copy
            .query_row("SELECT value FROM meta WHERE key = 'version'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(version, "24");

        // An unprotected profile is not flagged as locked.
        let unlocked_cookies = dir.path().join("Cookies.unlocked");
        write_cookie_database(
            &unlocked_cookies,
            &[(".youtube.com", "SID", Some(b"v10readable".as_slice()))],
        );
        assert!(!readable_profile(&unlocked_cookies, &local_state).unwrap().session_locked);
    }

    #[test]
    fn the_browser_note_does_not_hide_the_cookie_file_header() {
        let jar = "# Netscape HTTP Cookie File\n# This file is generated by yt-dlp.\n\
                   .youtube.com\tTRUE\t/\tTRUE\t1812449988\tSID\tabc123\n";
        let marked = mark_browser(jar, "chrome");
        assert!(marked.starts_with("# Netscape HTTP Cookie File\n"));
        assert!(marked.contains("\n# browser: chrome\n"));
    }

    #[test]
    fn resolves_chromium_profile_dir_for_macos_and_windows_layouts() {
        let mac = Path::new("/Users/k/Library/Application Support/Google/Chrome/Default/Cookies");
        assert_eq!(
            chromium_profile_dir(mac).as_deref(),
            Some(Path::new(
                "/Users/k/Library/Application Support/Google/Chrome/Default"
            ))
        );
        let win = Path::new("/Users/k/AppData/Local/Google/Chrome/User Data/Profile 1/Network/Cookies");
        assert_eq!(
            chromium_profile_dir(win).as_deref(),
            Some(Path::new(
                "/Users/k/AppData/Local/Google/Chrome/User Data/Profile 1"
            ))
        );
    }
}

// ---------------------------------------------------------------------------
// App-bound encryption
// ---------------------------------------------------------------------------

/// The Chromium enterprise policy that turns app-bound encryption off.
///
/// Chrome and Edge bind the key that protects their cookie store to the
/// browser process itself, so no other program can decrypt the cookies.
/// The policy exists for exactly this case: another program needs
/// legitimate access to the browser's data.
///
/// Only Windows has a registry to write it into.
#[cfg(any(target_os = "windows", test))]
const ABE_POLICY: &str = "ApplicationBoundEncryptionEnabled";

/// Where a browser reads its enterprise policies from.
///
/// The policy lives under the browser's own key in `Software\Policies`. The
/// machine-wide copy wins over the user's own copy — Chromium reads the
/// hives in that order — so the machine-wide one is what decides when both
/// are set. Only the browsers that ship the app-bound encryption have such
/// a policy.
fn policy_hive(browser: &str) -> Option<&'static str> {
    match browser {
        "chrome" => Some(r"Software\Policies\Google\Chrome"),
        "edge" => Some(r"Software\Policies\Microsoft\Edge"),
        _ => None,
    }
}

/// The arguments that flip the switch, without the program to run.
///
/// The command line the user may paste is this with `reg` in front of it;
/// handing the arguments to `reg.exe` itself must leave that out.
#[cfg(any(target_os = "windows", test))]
fn policy_arguments(root: &str, hive: &str, enabled: bool) -> String {
    format!(
        r#"add "{root}\{hive}" /v {ABE_POLICY} /t REG_DWORD /d {} /f"#,
        u32::from(enabled)
    )
}

/// The command that flips the switch, for a user who has to run it by hand.
///
/// The machine-wide version needs an elevated terminal, so it is spelled
/// out separately.
#[cfg(any(target_os = "windows", test))]
fn policy_command(root: &str, hive: &str, enabled: bool) -> String {
    format!("reg {}", policy_arguments(root, hive, enabled))
}

/// How the browser's cookie encryption stands right now.
fn youtube_browser_encryption(browser: String) -> YoutubeBrowserEncryption {
    // Only the Windows registry holds the switch, so on the other platforms
    // the browser name is only carried in for the call's sake.
    #[cfg(not(target_os = "windows"))]
    let _ = &browser;
    #[cfg(target_os = "windows")]
    {
        if let Some(hive) = policy_hive(&browser) {
            // The machine-wide policy wins over the user's own one, so read
            // them in that order.
            let enabled = read_abe_policy_admin(hive)
                .or_else(|| read_abe_policy(hive))
                // An unset policy means the browser uses its default, which
                // is to encrypt the cookies.
                .unwrap_or(true);
            return YoutubeBrowserEncryption {
                can_disable: true,
                disabled: !enabled,
                path: Some(format!(r"HKEY_CURRENT_USER\{hive}")),
                command: Some(policy_command("HKCU", hive, false)),
                admin_command: Some(policy_command("HKLM", hive, false)),
                restore_command: Some(policy_command("HKCU", hive, true)),
                admin_restore_command: Some(policy_command("HKLM", hive, true)),
            };
        }
    }
    YoutubeBrowserEncryption {
        can_disable: false,
        disabled: false,
        path: None,
        command: None,
        admin_command: None,
        restore_command: None,
        admin_restore_command: None,
    }
}

/// Why the app could not flip the browser's encryption switch.
///
/// The code is what the interface reacts to; the message is the Chinese
/// fallback for a user who never switches the interface language.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct YoutubeEncryptionError {
    /// `not_supported`, `access_denied` or `unknown`.
    pub code: String,
    /// The Windows error code, when there is one.
    pub number: Option<u32>,
    /// A sentence to show as it is.
    pub message: String,
}

fn encryption_error(code: &str, number: Option<u32>, message: String) -> YoutubeEncryptionError {
    YoutubeEncryptionError {
        code: code.to_owned(),
        number,
        message,
    }
}

/// How the policy was written, which decides how a failure is explained.
#[cfg(target_os = "windows")]
#[derive(Clone, Copy)]
enum EncryptionWrite {
    /// The app wrote the user's own key.
    User,
    /// Windows asked the user for the administrator's rights first.
    Admin,
}

/// The error Windows gives when the administrator prompt was left standing.
#[cfg(target_os = "windows")]
const ADMIN_TIMEOUT: u32 = 1460;

/// The key of a browser that has a switch, or the reason there is none.
#[cfg(target_os = "windows")]
fn policy_hive_or_error(browser: &str) -> Result<&'static str, YoutubeEncryptionError> {
    policy_hive(browser).ok_or_else(|| {
        encryption_error(
            "not_supported",
            None,
            "该浏览器没有可以关闭的 Cookie 加密保护。".to_owned(),
        )
    })
}

/// Turn the result of a write into what the interface shows.
///
/// A machine-wide policy can still be in charge, in which case the browser
/// keeps encrypting its cookies whatever the user's own key says. That is
/// reported instead of a change that did not happen.
#[cfg(target_os = "windows")]
fn encryption_result(
    browser: String,
    enabled: bool,
    written: Result<(), u32>,
    write: EncryptionWrite,
) -> Result<YoutubeBrowserEncryption, YoutubeEncryptionError> {
    match written {
        Ok(()) => {
            let state = youtube_browser_encryption(browser);
            if state.disabled != !enabled {
                return Err(encryption_error(
                    "overridden",
                    Some(5),
                    "这台电脑的管理员策略盖过了你的修改，注册表没有被改动。".to_owned(),
                ));
            }
            Ok(state)
        }
        // The user closed the administrator prompt.
        Err(1223) => Err(encryption_error(
            "cancelled",
            Some(1223),
            "你取消了管理员授权，注册表策略没有修改。".to_owned(),
        )),
        // The prompt was left standing for too long.
        Err(ADMIN_TIMEOUT) => Err(encryption_error(
            "timeout",
            Some(ADMIN_TIMEOUT),
            "等待管理员授权超时，注册表策略没有修改。".to_owned(),
        )),
        // The write was refused.
        Err(5) => Err(encryption_error(
            "access_denied",
            Some(5),
            match write {
                EncryptionWrite::User => {
                    "当前用户没有写入注册表策略的权限，需要管理员权限才能改动。"
                }
                EncryptionWrite::Admin => {
                    "即使有管理员权限，注册表策略也没有写进去。请手动运行下面的命令。"
                }
            }
            .to_owned(),
        )),
        Err(code) => Err(encryption_error(
            "unknown",
            Some(code),
            match write {
                EncryptionWrite::User => format!("无法写入注册表策略（错误码 {code}）。"),
                EncryptionWrite::Admin => {
                    format!("以管理员身份写入注册表策略失败（错误码 {code}）。")
                }
            },
        )),
    }
}

/// Turn the browser's app-bound encryption off, or back on.
///
/// The browser has to be restarted before the policy takes effect, and the
/// cookies it already encrypted stay encrypted: the user signs in to
/// YouTube again to get cookies the app can read.
#[command]
pub fn youtube_set_browser_encryption(
    browser: String,
    enabled: bool,
) -> Result<YoutubeBrowserEncryption, YoutubeEncryptionError> {
    #[cfg(target_os = "windows")]
    {
        let hive = policy_hive_or_error(&browser)?;
        let written = write_abe_policy(hive, enabled);
        return encryption_result(browser, enabled, written, EncryptionWrite::User);
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (browser, enabled);
        Err(encryption_error(
            "not_supported",
            None,
            "当前系统无法修改浏览器的加密设置。".to_owned(),
        ))
    }
}

/// Turn the browser's app-bound encryption off, or back on, with the rights
/// an administrator has.
///
/// Some machines keep the policy keys for administrators only, so the app
/// cannot write them itself. Handing the write to `reg.exe` with the "runas"
/// verb puts the usual administrator prompt in front of the user, and the
/// browser reads the machine-wide key anyway.
#[command]
pub async fn youtube_set_browser_encryption_elevated(
    browser: String,
    enabled: bool,
) -> Result<YoutubeBrowserEncryption, YoutubeEncryptionError> {
    #[cfg(target_os = "windows")]
    {
        let hive = policy_hive_or_error(&browser)?;
        // The administrator prompt is up while this waits, so the wait
        // cannot hold the thread the interface runs on.
        let written = tauri::async_runtime::spawn_blocking(move || {
            write_abe_policy_elevated(hive, enabled)
        })
        .await
        .unwrap_or(Err(ADMIN_TIMEOUT));
        return encryption_result(browser, enabled, written, EncryptionWrite::Admin);
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (browser, enabled);
        Err(encryption_error(
            "not_supported",
            None,
            "当前系统无法修改浏览器的加密设置。".to_owned(),
        ))
    }
}

/// Write the policy machine-wide, letting Windows ask for the rights.
///
/// The write goes through `reg.exe` because only an elevated process may
/// touch the machine-wide hive, and the user has to say yes to that prompt.
#[cfg(target_os = "windows")]
fn write_abe_policy_elevated(hive: &str, enabled: bool) -> Result<(), u32> {
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, WAIT_OBJECT_0, WAIT_TIMEOUT};
    use windows_sys::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject};
    use windows_sys::Win32::UI::Shell::{
        ShellExecuteExW, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_HIDE;

    let parameters = policy_arguments("HKLM", hive, enabled);
    let verb = wide("runas");
    let file = wide("reg.exe");
    let arguments = wide(&parameters);

    let mut info: SHELLEXECUTEINFOW = unsafe { std::mem::zeroed() };
    info.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
    info.fMask = SEE_MASK_NOCLOSEPROCESS;
    info.lpVerb = verb.as_ptr();
    info.lpFile = file.as_ptr();
    info.lpParameters = arguments.as_ptr();
    info.nShow = SW_HIDE;

    if unsafe { ShellExecuteExW(&mut info) } == 0 {
        let code = unsafe { GetLastError() };
        return Err(if code == 0 { 1 } else { code });
    }
    let process = info.hProcess;
    if process.is_null() {
        return Err(1);
    }
    // The prompt is up while the app waits, so give the user a moment to
    // read it before the write is given up on.
    let waited = unsafe { WaitForSingleObject(process, 120_000) };
    let mut exit_code: u32 = 0;
    let read = unsafe { GetExitCodeProcess(process, &mut exit_code) };
    unsafe { CloseHandle(process) };
    // The prompt was left standing: that is not a refusal, and the user has
    // to be told the write never happened.
    if waited == WAIT_TIMEOUT {
        return Err(ADMIN_TIMEOUT);
    }
    if waited != WAIT_OBJECT_0 || read == 0 {
        return Err(1);
    }
    if exit_code != 0 {
        // `reg.exe` answers with 1 when it was refused, and with something
        // else when the command itself was wrong.
        return Err(if exit_code == 1 { 5 } else { exit_code });
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Read the app-bound encryption policy from one hive.
///
/// `true` when the browser encrypts its cookies, `None` when the policy is
/// not set (the browser's default).
#[cfg(target_os = "windows")]
fn read_abe_policy_from(root: windows_sys::Win32::System::Registry::HKEY, hive: &str) -> Option<bool> {
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, KEY_READ, REG_DWORD,
    };

    let subkey = wide(hive);
    let value = wide(ABE_POLICY);
    let mut key = std::ptr::null_mut();
    let status = unsafe { RegOpenKeyExW(root, subkey.as_ptr(), 0, KEY_READ, &mut key) };
    if status != ERROR_SUCCESS {
        return None;
    }
    let mut data: u32 = 0;
    let mut size = std::mem::size_of::<u32>() as u32;
    let mut kind: u32 = 0;
    let status = unsafe {
        RegQueryValueExW(
            key,
            value.as_ptr(),
            std::ptr::null(),
            &mut kind,
            &mut data as *mut u32 as *mut u8,
            &mut size,
        )
    };
    unsafe { RegCloseKey(key) };
    if status != ERROR_SUCCESS || kind != REG_DWORD {
        return None;
    }
    Some(data != 0)
}

/// Read the policy of the current user.
#[cfg(target_os = "windows")]
fn read_abe_policy(hive: &str) -> Option<bool> {
    use windows_sys::Win32::System::Registry::HKEY_CURRENT_USER;
    read_abe_policy_from(HKEY_CURRENT_USER, hive)
}

/// Read the machine-wide policy, for a machine where the user cannot write
/// their own.
#[cfg(target_os = "windows")]
fn read_abe_policy_admin(hive: &str) -> Option<bool> {
    use windows_sys::Win32::System::Registry::HKEY_LOCAL_MACHINE;
    read_abe_policy_from(HKEY_LOCAL_MACHINE, hive)
}

/// Write the app-bound encryption policy for the current user.
#[cfg(target_os = "windows")]
fn write_abe_policy(hive: &str, enabled: bool) -> Result<(), u32> {
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_WRITE, REG_DWORD,
        REG_OPTION_NON_VOLATILE,
    };

    let subkey = wide(hive);
    let value = wide(ABE_POLICY);
    let mut key: HKEY = std::ptr::null_mut();
    let status = unsafe {
        RegCreateKeyExW(
            HKEY_CURRENT_USER,
            subkey.as_ptr(),
            0,
            std::ptr::null(),
            REG_OPTION_NON_VOLATILE,
            KEY_WRITE,
            std::ptr::null(),
            &mut key,
            std::ptr::null_mut(),
        )
    };
    if status != ERROR_SUCCESS {
        return Err(status);
    }
    let data: u32 = u32::from(enabled);
    let status = unsafe {
        RegSetValueExW(
            key,
            value.as_ptr(),
            0,
            REG_DWORD,
            &data as *const u32 as *const u8,
            std::mem::size_of::<u32>() as u32,
        )
    };
    unsafe { RegCloseKey(key) };
    if status != ERROR_SUCCESS {
        return Err(status);
    }
    Ok(())
}
