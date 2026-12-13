#[cfg(desktop)]
use tauri::ipc::InvokeBody;
use tauri::ipc::{Request, Response};

#[cfg(desktop)]
mod desktop {
    use std::{
        env, fs,
        path::{Path, PathBuf},
        process::{Command, Stdio},
        thread,
        time::{Duration, Instant},
    };

    const SIZE_LIMIT: u64 = 256 * 1024 * 1024;
    const CONVERT_TIMEOUT: Duration = Duration::from_secs(180);

    fn command_path(command: &str, defaults: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
        defaults.into_iter().chain(
            env::var_os("PATH")
                .into_iter()
                .flat_map(|paths| env::split_paths(&paths).collect::<Vec<_>>())
                .map(|directory| directory.join(command)),
        )
        .find(|path| path.is_absolute() && path.is_file())
    }

    pub fn calibre() -> Option<PathBuf> {
        let mut locations = vec![
            PathBuf::from("/Applications/calibre.app/Contents/MacOS/ebook-convert"),
            PathBuf::from("/opt/calibre/ebook-convert"),
        ];
        if let Some(home_dir) = env::var_os("HOME") {
            locations.push(PathBuf::from(home_dir).join("Applications/calibre.app/Contents/MacOS/ebook-convert"));
        }
        for variable in ["ProgramFiles", "ProgramFiles(x86)"] {
            if let Some(programs) = env::var_os(variable) {
                locations.push(PathBuf::from(programs).join("Calibre2/ebook-convert.exe"));
            }
        }
        command_path(if cfg!(windows) { "ebook-convert.exe" } else { "ebook-convert" }, locations)
    }

    #[cfg(not(target_os = "macos"))]
    fn libreoffice() -> Option<PathBuf> {
        command_path(
            if cfg!(windows) { "soffice.exe" } else { "soffice" },
            ["ProgramFiles", "ProgramFiles(x86)"].into_iter().filter_map(env::var_os)
                .map(|path| PathBuf::from(path).join("LibreOffice/program/soffice.exe")),
        )
    }

    pub fn word_available() -> bool {
        #[cfg(target_os = "macos")]
        return true;
        #[cfg(not(target_os = "macos"))]
        return libreoffice().is_some();
    }

    fn command_for(extension: &str, input: &Path, output: &Path) -> Result<Command, String> {
        if extension == "doc" {
            #[cfg(target_os = "macos")]
            {
                let mut command = Command::new("/usr/bin/textutil");
                command.args(["-convert", "html", "-encoding", "UTF-8", "-output"])
                    .arg(output)
                    .arg(input);
                return Ok(command);
            }
            #[cfg(not(target_os = "macos"))]
            {
                let writer = libreoffice().ok_or("导入旧版 Word（DOC）需要安装 LibreOffice。")?;
                let mut command = Command::new(writer);
                let folder = output.parent().ok_or("无法创建文档转换目录")?;
                command.args(["--headless", "--convert-to", "html", "--outdir"])
                    .arg(folder)
                    .arg(input);
                return Ok(command);
            }
        }

        let executable = calibre().ok_or_else(|| {
            format!("导入 {} 需要安装桌面版 Calibre。", extension.to_ascii_uppercase())
        })?;
        let mut command = Command::new(executable);
        command.arg(input).arg(output);
        Ok(command)
    }

    fn safe_stem(stem: &str) -> String {
        let stem = stem.replace(|ch: char| ch.is_control() || "\\/<>:\"|?*".contains(ch), "_");
        let stem = stem.trim_matches([' ', '.']);
        if stem.is_empty() || stem.len() > 245 {
            return "book".into();
        }
        stem.into()
    }

    pub fn convert(extension: &str, stem: &str, bytes: &[u8]) -> Result<Vec<u8>, String> {
        if !matches!(extension, "doc" | "kfx" | "azw4" | "chm" | "htmlz" | "lit" | "lrf"
            | "pdb" | "pml" | "pmlz" | "rb" | "snb" | "tcr" | "txtz" | "cbc" | "prc") {
            return Err("此格式没有注册桌面转换器".into());
        }
        if bytes.is_empty() || bytes.len() as u64 > SIZE_LIMIT {
            return Err("待转换文件为空或超过 256 MB".into());
        }

        let workspace = tempfile::tempdir().map_err(|e| format!("无法创建本地转换目录：{e}"))?;
        let stem = safe_stem(stem);
        let input = workspace.path().join(format!("{stem}.{extension}"));
        let output_extension = if extension == "doc" { "html" } else { "epub" };
        let output = workspace.path().join(format!("{stem}.{output_extension}"));
        let mut command = command_for(extension, &input, &output)?;
        fs::write(&input, bytes).map_err(|e| format!("无法写入临时电子书：{e}"))?;
        let diagnostics_path = workspace.path().join("converter.log");
        let diagnostics = fs::File::create(&diagnostics_path).map_err(|e| e.to_string())?;
        let stderr = diagnostics.try_clone().map_err(|e| e.to_string())?;
        let mut child = command.current_dir(workspace.path()).stdin(Stdio::null())
            .stdout(diagnostics).stderr(stderr).spawn()
            .map_err(|e| format!("无法启动本地电子书转换器：{e}"))?;
        let deadline = Instant::now() + CONVERT_TIMEOUT;
        let status = loop {
            if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
                break status;
            }
            if Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                return Err("本地电子书转换超时".into());
            }
            thread::sleep(Duration::from_millis(50));
        };
        if !status.success() || !output.is_file() {
            let diagnostics = fs::read_to_string(diagnostics_path).unwrap_or_default();
            let lower = diagnostics.to_ascii_lowercase();
            if lower.contains("drmerror") || lower.contains("drm protected") || lower.contains("drm protection") {
                return Err("此电子书受 DRM 保护，无法导入".into());
            }
            if extension == "kfx" && !lower.contains("kfx input") {
                return Err("导入 KFX 需要在 Calibre 中安装 KFX Input 插件，并使用完整的无 DRM KFX 文件。".into());
            }
            let detail: String = diagnostics.lines().rev()
                .find(|line| !line.trim().is_empty()).unwrap_or("").trim().chars().take(200).collect();
            return Err(format!("{} 本地转换失败。{detail}", extension.to_ascii_uppercase()));
        }
        let len = fs::metadata(&output).map_err(|e| e.to_string())?.len();
        if len == 0 || len > SIZE_LIMIT {
            return Err("转换结果为空或超过 256 MB".into());
        }
        fs::read(output).map_err(|e| format!("无法读取转换后的电子书：{e}"))
    }
}

#[derive(serde::Serialize)]
pub struct BookConversionSupport {
    desktop: bool,
    calibre: bool,
    word: bool,
}

#[tauri::command]
pub async fn book_conversion_support() -> BookConversionSupport {
    #[cfg(desktop)]
    return BookConversionSupport {
        desktop: true,
        calibre: desktop::calibre().is_some(),
        word: desktop::word_available(),
    };
    #[cfg(not(desktop))]
    return BookConversionSupport { desktop: false, calibre: false, word: false };
}

#[tauri::command]
pub async fn convert_book_file(request: Request<'_>) -> Result<Response, String> {
    #[cfg(desktop)]
    {
        let extension = request.headers().get("x-book-extension")
            .and_then(|value| value.to_str().ok()).ok_or("缺少电子书格式")?.to_owned();
        let stem = request.headers().get("x-book-stem")
            .and_then(|value| percent_encoding::percent_decode(value.as_bytes()).decode_utf8().ok())
            .map(|value| value.into_owned())
            .unwrap_or_default();
        let InvokeBody::Raw(bytes) = request.body() else {
            return Err("缺少电子书文件数据".into());
        };
        let bytes = bytes.clone();
        tauri::async_runtime::spawn_blocking(move || {
            desktop::convert(&extension, &stem, &bytes).map(Response::new)
        }).await.map_err(|error| error.to_string())?
    }
    #[cfg(not(desktop))]
    {
        let _ = request;
        Err("此格式需要使用桌面客户端本地转换".into())
    }
}
