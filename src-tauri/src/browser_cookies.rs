//! Desktop browser cookie access shared by source-plugin sign-in.
//!
//! `plugin_auth_import_browser_cookies` (plugin_secrets.rs) asks the bundled yt-dlp to
//! read a browser's cookie store; this module finds the browser profiles, explains why a
//! browser cannot be read, and on Windows builds a readable copy of a Chromium profile
//! whose cookies are not protected by app-bound encryption. Nothing here is specific to
//! one site and nothing is persisted: cookies go straight into the plugin's encrypted vault.

#![cfg_attr(any(target_os = "android", target_os = "ios"), allow(dead_code))]

use serde::Serialize;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// Why a browser's cookies could not be read.
///
/// A browser that is simply not signed in and a browser that cannot be read
/// at all are very different problems for the user, so the drawer has to be
/// able to tell them apart.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum BrowserCookieFailure {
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

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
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

/// Prepared browser specification handed to `yt-dlp --cookies-from-browser`,
/// keeping any Windows v20-filtered temporary profile alive until dropped.
pub(crate) struct PreparedBrowserSpec {
    pub(crate) spec: String,
    #[cfg(target_os = "windows")]
    _profile: Option<ReadableProfile>,
}

/// Discover all local profile directories (macOS/Linux, newest first) or build
/// readable ABE-filtered temporary profile copies (Windows) for a Chromium browser.
pub(crate) fn prepare_browser_cookie_specs(
    browser_id: &str,
) -> Result<Vec<PreparedBrowserSpec>, (BrowserCookieFailure, String)> {
    if !chromium_browser(browser_id) {
        return Ok(vec![PreparedBrowserSpec {
            spec: browser_id.to_owned(),
            #[cfg(target_os = "windows")]
            _profile: None,
        }]);
    }
    let all_files = chromium_all_files(browser_id);
    if all_files.is_empty() {
        return Ok(vec![PreparedBrowserSpec {
            spec: browser_id.to_owned(),
            #[cfg(target_os = "windows")]
            _profile: None,
        }]);
    }
    let mut specs = Vec::new();
    #[cfg(target_os = "windows")]
    let mut last_err: Option<(BrowserCookieFailure, String)> = None;
    for files in all_files.into_iter().take(6) {
        #[cfg(target_os = "windows")]
        {
            match readable_profile(&files.cookies, &files.local_state) {
                Ok(readable) => {
                    let spec = format!("{browser_id}:{}", readable.profile.to_string_lossy());
                    specs.push(PreparedBrowserSpec {
                        spec,
                        _profile: Some(readable),
                    });
                }
                Err(failure) => {
                    last_err = Some((failure, failure_message(browser_id, failure)));
                }
            }
        }
        #[cfg(not(target_os = "windows"))]
        {
            if let Some(profile_dir) = chromium_profile_dir(&files.cookies) {
                let spec = format!("{browser_id}:{}", profile_dir.to_string_lossy());
                if !specs.iter().any(|existing: &PreparedBrowserSpec| existing.spec == spec) {
                    specs.push(PreparedBrowserSpec { spec });
                }
            }
        }
    }
    #[cfg(target_os = "windows")]
    if specs.is_empty() {
        if let Some(err) = last_err {
            return Err(err);
        }
    }
    if specs.is_empty() {
        specs.push(PreparedBrowserSpec {
            spec: browser_id.to_owned(),
            #[cfg(target_os = "windows")]
            _profile: None,
        });
    }
    Ok(specs)
}

/// How a yt-dlp cookie read ended.
pub(crate) struct YtdlpOutput {
    /// Captured stderr so callers can distinguish permission / lock errors from "not signed in".
    pub(crate) stderr: String,
    /// The browser did not answer within the time limit.
    pub(crate) timed_out: bool,
}

/// Run yt-dlp with a time limit.
///
/// A probe must never hang the drawer: a locked browser can stall, and the
/// user is waiting for an answer.
pub(crate) fn run_ytdlp(bin: &str, args: &[String]) -> Result<YtdlpOutput, String> {
    let mut cmd = Command::new(Path::new(bin));
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let mut child = match cmd.spawn()
    {
        Ok(child) => child,
        Err(error) => return Err(format!("{error}")),
    };
    let mut pipe = child.stderr.take();
    let reader = std::thread::spawn(move || {
        let mut text = String::new();
        if let Some(mut p) = pipe.take() {
            let _ = p.read_to_string(&mut text);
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
pub(crate) fn classify_failure(stderr: &str, timed_out: bool) -> BrowserCookieFailure {
    if timed_out {
        return BrowserCookieFailure::Timeout;
    }
    let text = stderr.to_lowercase();
    if (text.contains("could not copy") && text.contains("cookie"))
        || text.contains("database is locked")
    {
        return BrowserCookieFailure::Running;
    }
    if text.contains("failed to decrypt")
        || text.contains("app-bound")
        || text.contains("safe storage")
        || text.contains("user interaction is not allowed")
    {
        return BrowserCookieFailure::Locked;
    }
    if text.contains("operation not permitted")
        || text.contains("permission denied")
        || text.contains("permissionerror")
    {
        return BrowserCookieFailure::PermissionDenied;
    }
    if text.contains("unsupported platform") {
        return BrowserCookieFailure::Unsupported;
    }
    if text.contains("could not find")
        || text.contains("no such file")
        || text.contains("not found")
    {
        return BrowserCookieFailure::Missing;
    }
    BrowserCookieFailure::Unknown
}

/// Explain a failed probe in the user's words.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn failure_message(browser: &str, failure: BrowserCookieFailure) -> String {
    let label = browser_label(browser);
    match failure {
        BrowserCookieFailure::Locked => {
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
        BrowserCookieFailure::Running => format!(
            "{} 还在运行，它的 Cookie 数据库正被占用。请完全退出浏览器（包括托盘里的后台进程）后重试。",
            label
        ),
        BrowserCookieFailure::PermissionDenied => format!(
            "系统限制了 Plip 读取 {} 的登录数据。请在「系统设置 → 隐私与安全性 → 完全磁盘访问权限」（或允许 Plip 访问其他 App 的数据）中授权后重试，或导出 cookies.txt 后导入。",
            label
        ),
        BrowserCookieFailure::Unsupported => format!("{} 在当前系统不可用。", label),
        BrowserCookieFailure::Missing => format!(
            "未找到 {} 的用户配置，请确认已安装并在其中登录 YouTube。",
            label
        ),
        BrowserCookieFailure::Timeout => format!("读取 {} 的登录信息超时，请重试。", label),
        BrowserCookieFailure::Unknown => format!(
            "未能从 {} 读取登录信息，请确认已在该浏览器中登录 YouTube。",
            label
        ),
    }
}

/// The cookies that only a signed-in browser carries.
///
/// They are what "this browser is signed in" means, so the two places that
/// look for a session — the stored jar and the browser's own database — ask
/// for the same list.
#[cfg(target_os = "windows")]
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
pub(crate) fn preflight_browser_failure(browser: &str) -> Option<BrowserCookieFailure> {
    if !browser_supported(browser) {
        return Some(BrowserCookieFailure::Unsupported);
    }
    if chromium_browser(browser) {
        return match lookup_chromium_files(browser) {
            ChromiumLookup::Found(_) => None,
            ChromiumLookup::PermissionDenied => Some(BrowserCookieFailure::PermissionDenied),
            ChromiumLookup::Missing => Some(BrowserCookieFailure::Missing),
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
        Some(BrowserCookieFailure::PermissionDenied)
    } else if saw_dir {
        None
    } else {
        Some(BrowserCookieFailure::Missing)
    }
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
            .map(|home| {
                vec![
                    home.join("Library/Containers/com.apple.Safari/Data/Library/Cookies"),
                    home.join("Library/Cookies"),
                ]
            })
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
#[cfg(target_os = "windows")]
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
#[cfg(not(target_os = "windows"))]
fn chromium_profile_dir(cookies_path: &Path) -> Option<PathBuf> {
    let parent = cookies_path.parent()?;
    if parent.file_name().and_then(|n| n.to_str()) == Some("Network") {
        parent.parent().map(Path::to_path_buf)
    } else {
        Some(parent.to_path_buf())
    }
}

enum ChromiumLookup {
    Found(Vec<ChromiumFiles>),
    PermissionDenied,
    Missing,
}

/// Find the cookie databases (newest first) and key file of a Chromium browser.
///
/// The layout has moved over the years: Chrome 127 put the database into
/// the "Network" folder of the profile, older versions kept it in the
/// profile folder itself. Multiple profiles can live side by side, so every
/// discovered cookie database is returned newest-first.
fn lookup_chromium_files(browser: &str) -> ChromiumLookup {
    let mut permission_denied = false;
    let mut results = Vec::new();
    for root in browser_profile_dirs(browser) {
        if !root.is_dir() {
            continue;
        }
        let mut found = ChromiumFilesFound::default();
        collect_chromium_files(&root, 0, &mut found);
        if let Some((_, local_state)) = found.local_state {
            found.cookies.sort_by(|a, b| b.0.cmp(&a.0));
            for (_, cookies) in found.cookies {
                results.push(ChromiumFiles {
                    cookies,
                    local_state: local_state.clone(),
                });
            }
        }
        if found.permission_denied {
            permission_denied = true;
        }
    }
    if !results.is_empty() {
        ChromiumLookup::Found(results)
    } else if permission_denied {
        ChromiumLookup::PermissionDenied
    } else {
        ChromiumLookup::Missing
    }
}

fn chromium_all_files(browser: &str) -> Vec<ChromiumFiles> {
    match lookup_chromium_files(browser) {
        ChromiumLookup::Found(files) => files,
        ChromiumLookup::PermissionDenied | ChromiumLookup::Missing => Vec::new(),
    }
}

/// What the walk over a browser profile turned up.
#[derive(Default)]
struct ChromiumFilesFound {
    /// The key file, with the time it was written.
    local_state: Option<(std::time::SystemTime, PathBuf)>,
    /// All discovered cookie databases with their modification timestamps.
    cookies: Vec<(std::time::SystemTime, PathBuf)>,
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
        match name {
            LOCAL_STATE_FILE => {
                if found.local_state.as_ref().is_none_or(|(stamp, _)| written > *stamp) {
                    found.local_state = Some((written, path));
                }
            }
            COOKIE_DATABASE_FILE => {
                found.cookies.push((written, path));
            }
            _ => continue,
        }
    }
}

/// A copy of a Chromium profile that holds only the cookies the app can read.
#[cfg(target_os = "windows")]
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
#[cfg(target_os = "windows")]
fn readable_profile(
    cookies: &Path,
    local_state: &Path,
) -> Result<ReadableProfile, BrowserCookieFailure> {
    let dir = tempfile::Builder::new()
        .prefix("plip-cookies-")
        .tempdir()
        .map_err(|_| BrowserCookieFailure::Unknown)?;
    let profile = dir.path().join("Default");
    std::fs::create_dir_all(profile.join("Network"))
        .map_err(|_| BrowserCookieFailure::Unknown)?;
    // The key that protects the readable cookies lives in the browser's
    // "Local State" file. It is copied next to the profile, where yt-dlp
    // looks for it, and into the profile itself, for the browsers that
    // keep their key and their profile together.
    let key = std::fs::read(local_state).map_err(|_| BrowserCookieFailure::Missing)?;
    std::fs::write(dir.path().join(LOCAL_STATE_FILE), &key)
        .map_err(|_| BrowserCookieFailure::Unknown)?;
    std::fs::write(profile.join(LOCAL_STATE_FILE), &key)
        .map_err(|_| BrowserCookieFailure::Unknown)?;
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
#[cfg(target_os = "windows")]
fn copy_readable_cookies(
    source: &Path,
    destination: &Path,
) -> Result<bool, BrowserCookieFailure> {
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
        .map_err(|_| BrowserCookieFailure::Unknown)?;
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
        .map_err(|_| BrowserCookieFailure::Unknown)?;
    let mut cookies = Vec::new();
    for row in rows {
        cookies.push(row.map_err(|_| BrowserCookieFailure::Unknown)?);
    }
    drop(statement);
    drop(source_db);

    let copy =
        rusqlite::Connection::open(destination).map_err(|_| BrowserCookieFailure::Unknown)?;
    copy.execute_batch(
        "CREATE TABLE meta(key TEXT NOT NULL UNIQUE PRIMARY KEY, value TEXT);
         CREATE TABLE cookies(
             host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB,
             path TEXT, expires_utc INTEGER, is_secure INTEGER);",
    )
    .map_err(|_| BrowserCookieFailure::Unknown)?;
    copy.execute(
        "INSERT INTO meta(key, value) VALUES ('version', ?1)",
        [version.as_str()],
    )
    .map_err(|_| BrowserCookieFailure::Unknown)?;
    for (host, name, value, encrypted, path, expires, secure) in cookies {
        copy.execute(
            "INSERT INTO cookies(host_key, name, value, encrypted_value, path, \
             expires_utc, is_secure) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            rusqlite::params![host, name, value, encrypted, path, expires, secure],
        )
        .map_err(|_| BrowserCookieFailure::Unknown)?;
    }
    Ok(session_locked)
}

/// The version of the cookie store, which says how its cookies are encrypted.
#[cfg(target_os = "windows")]
fn cookie_store_version(database: &rusqlite::Connection) -> Result<String, BrowserCookieFailure> {
    database
        .query_row("SELECT value FROM meta WHERE key = 'version'", [], |row| {
            row.get::<_, Option<String>>(0)
        })
        .map(|version| version.unwrap_or_default())
        .map_err(|_| BrowserCookieFailure::Unknown)
}

/// The name of the column that says whether a cookie may only travel securely.
///
/// The column was renamed in Chrome 96; the older name is still in use in
/// older stores.
#[cfg(target_os = "windows")]
fn secure_column(database: &rusqlite::Connection) -> Result<&'static str, BrowserCookieFailure> {
    let mut statement = database
        .prepare("PRAGMA table_info(cookies)")
        .map_err(|_| BrowserCookieFailure::Unknown)?;
    let mut rows = statement
        .query([])
        .map_err(|_| BrowserCookieFailure::Unknown)?;
    while let Some(row) = rows.next().map_err(|_| BrowserCookieFailure::Unknown)? {
        let name: Option<String> = row.get(1).map_err(|_| BrowserCookieFailure::Unknown)?;
        match name.as_deref() {
            Some("is_secure") => return Ok("is_secure"),
            Some("secure") => return Ok("secure"),
            _ => {}
        }
    }
    Err(BrowserCookieFailure::Unknown)
}

/// Open a browser's cookie database for reading.
///
/// The database is read where it lies: the browser may well be running, and
/// a database that is being written to can still be read, as long as the
/// reader is patient.
#[cfg(target_os = "windows")]
fn open_cookie_database(path: &Path) -> Result<rusqlite::Connection, BrowserCookieFailure> {
    let database = rusqlite::Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|error| classify_database_error(&error))?;
    // A browser that is writing its cookies holds the database for a moment
    // at a time; waiting for it beats giving up.
    let _ = database.busy_timeout(Duration::from_secs(5));
    Ok(database)
}

/// Work out why a browser's cookie database could not be read.
#[cfg(target_os = "windows")]
fn classify_database_error(error: &rusqlite::Error) -> BrowserCookieFailure {
    match error {
        rusqlite::Error::SqliteFailure(failure, _) => match failure.code {
            // The browser is busy with its own cookies right now.
            rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked => {
                BrowserCookieFailure::Running
            }
            // There is no database where the browser was expected to keep it.
            rusqlite::ErrorCode::CannotOpen => BrowserCookieFailure::Missing,
            _ => BrowserCookieFailure::Unknown,
        },
        _ => BrowserCookieFailure::Unknown,
    }
}

/// Whether a YouTube session was among the cookies that had to be left out.
///
/// The session cookies are the ones that say a browser is signed in. If they
/// are among the unreadable ones, the browser is signed in but the app
/// cannot see it, which the user has to be told about.
#[cfg(target_os = "windows")]
fn count_locked_sessions(database: &rusqlite::Connection) -> Result<bool, BrowserCookieFailure> {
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
#[cfg(target_os = "windows")]
fn hex_prefix(prefix: &[u8]) -> String {
    prefix.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Where a browser reads its enterprise policies from.
///
/// The policy lives under the browser's own key in `Software\Policies`. The
/// machine-wide copy wins over the user's own copy — Chromium reads the
/// hives in that order — so the machine-wide one is what decides when both
/// are set. Only the browsers that ship the app-bound encryption have such
/// a policy.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn policy_hive(browser: &str) -> Option<&'static str> {
    match browser {
        "chrome" => Some(r"Software\Policies\Google\Chrome"),
        "edge" => Some(r"Software\Policies\Microsoft\Edge"),
        _ => None,
    }
}
