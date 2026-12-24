use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Seek},
    path::{Path, PathBuf},
};

const MAX_RUNTIME_BYTES: u64 = 512 * 1024 * 1024;

pub(super) fn asset() -> (&'static str, &'static str) {
    #[cfg(target_arch = "aarch64")]
    {
        (
            "https://github.com/ggml-org/llama.cpp/releases/download/b12894/llama-b12894-bin-win-cpu-arm64.zip",
            "c2cab6857415cb4b74d4d4dd1f82c4cb888bca5de47a40dae42660036c3de0f8",
        )
    }
    #[cfg(not(target_arch = "aarch64"))]
    {
        (
            "https://github.com/ggml-org/llama.cpp/releases/download/b12894/llama-b12894-bin-win-cpu-x64.zip",
            "98ce6d0a8b081afd9fc5b89f2af9ead030fc4ea9d54957eddd778e573c7ae52f",
        )
    }
}

pub(super) fn find_llama_server(base: &Path) -> Option<PathBuf> {
    let executable = base.join("runtime/b12894-cpu/llama-server.exe");
    executable.is_file().then_some(executable)
}

pub(super) fn install_archive(archive: &Path, base: &Path, sha256: &str) -> Result<(), String> {
    unpack_archive(archive, base, sha256)
        .map_err(|error| format!("无法安装 Windows 混元推理引擎: {error}"))
}

fn unpack_archive(archive: &Path, base: &Path, sha256: &str) -> io::Result<()> {
    let mut file = File::open(archive)?;
    let mut digest = Sha256::new();
    io::copy(&mut file, &mut digest)?;
    if format!("{:x}", digest.finalize()) != sha256 {
        return Err(io::Error::other("llama.cpp 安装包 SHA-256 不匹配"));
    }
    file.rewind()?;
    let archive = zip::ZipArchive::new(file)?;
    let runtime = base.join("runtime");
    let staging = tempfile::tempdir_in(&runtime)?;
    unpack_runtime_files(archive, staging.path())?;
    if !staging.path().join("llama-server.exe").is_file() {
        return Err(io::Error::other("安装包缺少 llama-server.exe"));
    }
    let destination = runtime.join("b12894-cpu");
    if destination.exists() {
        fs::remove_dir_all(&destination)?;
    }
    fs::rename(staging.path(), destination)
}

fn unpack_runtime_files(mut archive: zip::ZipArchive<File>, directory: &Path) -> io::Result<()> {
    let mut remaining = MAX_RUNTIME_BYTES;
    for index in 0..archive.len() {
        let mut file = archive.by_index(index)?;
        let path = file
            .enclosed_name()
            .ok_or_else(|| io::Error::other("llama.cpp 安装包包含无效路径"))?;
        if !file.is_file() {
            continue;
        }
        let name = path
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or_else(|| io::Error::other("llama.cpp 安装包包含无效文件名"))?;
        let lowercase = name.to_ascii_lowercase();
        if lowercase != "llama-server.exe"
            && !lowercase.ends_with(".dll")
            && !lowercase.starts_with("license")
        {
            continue;
        }
        remaining = remaining
            .checked_sub(file.size())
            .ok_or_else(|| io::Error::other("llama.cpp 安装包超出解压大小限制"))?;
        let mut out = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(directory.join(name))?;
        io::copy(&mut file, &mut out)?;
    }
    Ok(())
}

pub(super) async fn start_server(
    mut command: std::process::Command,
) -> Result<
    (
        std::process::Child,
        u16,
        String,
        std::os::windows::io::OwnedHandle,
    ),
    String,
> {
    use std::{
        io::{BufRead, BufReader},
        os::windows::process::CommandExt,
        process::Stdio,
        time::Duration,
    };

    let mut random = [0u8; 32];
    getrandom::fill(&mut random).map_err(|error| format!("无法生成本地推理密钥: {error}"))?;
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
    let api_key = URL_SAFE_NO_PAD.encode(random);
    let job = kill_on_close_job().map_err(|error| format!("无法创建本地推理任务: {error}"))?;
    let executable =
        std::env::current_exe().map_err(|error| format!("无法读取 Plip 的安装位置: {error}"))?;
    let crt_dir = executable
        .parent()
        .ok_or_else(|| "无法读取 Plip 的安装目录".to_string())?;
    command.env_clear();
    for name in ["SystemRoot", "TEMP", "TMP"] {
        if let Some(value) = std::env::var_os(name) {
            command.env(name, value);
        }
    }
    let mut child = command
        .env("PATH", crt_dir)
        .env("LLAMA_API_KEY", &api_key)
        .args(["--port", "0", "--log-colors", "off", "--log-verbosity", "3"])
        .stderr(Stdio::piped())
        .creation_flags(0x08000000) // CREATE_NO_WINDOW
        .spawn()
        .map_err(|error| format!("启动混元本地翻译引擎失败: {error}"))?;
    if let Err(error) = assign_to_job(&job, &child) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(format!("无法将混元本地翻译引擎加入任务: {error}"));
    }
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "无法读取本地推理引擎状态".to_string())?;
    let (sender, receiver) = tokio::sync::oneshot::channel();
    std::thread::Builder::new()
        .name("plip-local-mt-log".to_string())
        .spawn(move || {
            let mut sender = Some(sender);
            for bytes in BufReader::new(stderr).split(b'\n').map_while(Result::ok) {
                if let Some(port) = listening_port(&String::from_utf8_lossy(&bytes)) {
                    if let Some(sender) = sender.take() {
                        let _ = sender.send(port);
                    }
                }
            }
        })
        .map_err(|error| format!("无法读取本地推理引擎输出: {error}"))?;
    let port = tokio::time::timeout(Duration::from_secs(120), receiver)
        .await
        .map_err(|_| "等待混元本地翻译引擎就绪超时".to_string())?
        .map_err(|_| "混元本地翻译引擎启动异常退出".to_string())?;
    Ok((child, port, api_key, job))
}

fn listening_port(line: &str) -> Option<u16> {
    line.split_once("listening on http://127.0.0.1:")?
        .1
        .trim()
        .parse()
        .ok()
        .filter(|port| *port != 0)
}

fn kill_on_close_job() -> io::Result<std::os::windows::io::OwnedHandle> {
    use std::{
        mem::size_of,
        os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
        ptr,
    };
    use windows_sys::Win32::System::JobObjects::{
        CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    // Null security attributes make the unnamed job handle private and non-inheritable.
    let handle = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
    if handle.is_null() {
        return Err(io::Error::last_os_error());
    }
    let job = unsafe { OwnedHandle::from_raw_handle(handle) };
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    let success = unsafe {
        SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    };
    if success == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(job)
}

fn assign_to_job(
    job: &std::os::windows::io::OwnedHandle,
    child: &std::process::Child,
) -> io::Result<()> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;

    if unsafe { AssignProcessToJobObject(job.as_raw_handle(), child.as_raw_handle()) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}
