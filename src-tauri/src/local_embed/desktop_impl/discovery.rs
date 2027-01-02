use super::{LLAMA_SERVER_BIN, MAX_MODEL_NAME_LEN, MIN_GGUF_BYTES, PREFERRED_EMBED_MODELS};
use std::ffi::OsStr;
use std::path::{Component, Path, PathBuf};


fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn find_in_runtime_subdirs(base: &Path) -> Option<PathBuf> {
    let runtime_dir = base.join("runtime");
    let entries = std::fs::read_dir(&runtime_dir).ok()?;
    let mut subdirs: Vec<PathBuf> = entries
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.is_dir())
        .collect();
    subdirs.sort();
    for dir in subdirs {
        let direct = dir.join(LLAMA_SERVER_BIN);
        if is_executable_file(&direct) {
            return Some(direct);
        }
        let nested_bin = dir.join("bin").join(LLAMA_SERVER_BIN);
        if is_executable_file(&nested_bin) {
            return Some(nested_bin);
        }
    }
    None
}

/// Discover `llama-server` / `llama-server.exe` in strict priority order:
/// 1. `<app_data>/local-embed/` (user override)
/// 2. `<app_data>/local-mt/` (reuses already-installed Plip local-mt runtime)
/// 3. Tauri resource dir (`local-mt/llama-server`, `bin/llama-server`, `llama-server`)
/// 4. Optional `PATH` lookup
pub(crate) fn discover_llama_server(
    app_data_dir: Option<&Path>,
    resource_dir: Option<&Path>,
    path_env: Option<&OsStr>,
) -> Option<PathBuf> {
    if let Some(app_data) = app_data_dir {
        let embed_dir = app_data.join("local-embed");
        let embed_candidates = [
            embed_dir.join(LLAMA_SERVER_BIN),
            embed_dir.join("bin").join(LLAMA_SERVER_BIN),
            embed_dir.join("runtime").join(LLAMA_SERVER_BIN),
            embed_dir.join("runtime/bin").join(LLAMA_SERVER_BIN),
            embed_dir.join("runtime/build/bin").join(LLAMA_SERVER_BIN),
        ];
        if let Some(found) = embed_candidates
            .into_iter()
            .find(|candidate| is_executable_file(candidate))
        {
            return Some(found);
        }
        if let Some(found) = find_in_runtime_subdirs(&embed_dir) {
            return Some(found);
        }

        let mt_dir = app_data.join("local-mt");
        let mt_candidates = [
            mt_dir.join(LLAMA_SERVER_BIN),
            mt_dir.join("runtime").join(LLAMA_SERVER_BIN),
            mt_dir.join("runtime/bin").join(LLAMA_SERVER_BIN),
            mt_dir.join("runtime/build/bin").join(LLAMA_SERVER_BIN),
            mt_dir.join("runtime/b12894-cpu").join(LLAMA_SERVER_BIN),
        ];
        if let Some(found) = mt_candidates
            .into_iter()
            .find(|candidate| is_executable_file(candidate))
        {
            return Some(found);
        }
        if let Some(found) = find_in_runtime_subdirs(&mt_dir) {
            return Some(found);
        }
    }

    if let Some(res_dir) = resource_dir {
        let resource_candidates = [
            res_dir.join("local-mt").join(LLAMA_SERVER_BIN),
            res_dir.join("local-mt/runtime").join(LLAMA_SERVER_BIN),
            res_dir.join("local-mt/runtime/bin").join(LLAMA_SERVER_BIN),
            res_dir.join("bin").join(LLAMA_SERVER_BIN),
            res_dir.join(LLAMA_SERVER_BIN),
        ];
        if let Some(found) = resource_candidates
            .into_iter()
            .find(|candidate| is_executable_file(candidate))
        {
            return Some(found);
        }
    }

    if let Some(paths) = path_env {
        for dir in std::env::split_paths(paths) {
            if dir.as_os_str().is_empty() {
                continue;
            }
            let candidate = dir.join(LLAMA_SERVER_BIN);
            if is_executable_file(&candidate) {
                return Some(candidate);
            }
        }
    }

    None
}

/// Strictly validate a requested GGUF model filename:
/// single normal filename segment, no path separators, no `..`, no control
/// chars, non-hidden, and ends with `.gguf` (case-insensitive).
pub(crate) fn validate_model_name(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_MODEL_NAME_LEN {
        return Err("Invalid GGUF model name".to_string());
    }
    if trimmed.starts_with('.')
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || trimmed.contains(':')
        || trimmed.chars().any(|c| c.is_control())
    {
        return Err(format!("Invalid GGUF model name: {trimmed}"));
    }

    let mut components = Path::new(trimmed).components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(segment)), None) if segment == OsStr::new(trimmed) => {}
        _ => return Err(format!("Invalid GGUF model name: {trimmed}")),
    }

    let lower = trimmed.to_ascii_lowercase();
    if !lower.ends_with(".gguf") || trimmed.len() <= ".gguf".len() {
        return Err(format!("Model name must end with .gguf: {trimmed}"));
    }
    if lower.contains(".part.") || lower.contains(".tmp.") {
        return Err(format!("Partial download cannot be loaded as model: {trimmed}"));
    }

    Ok(trimmed.to_string())
}

fn contains_token_pattern(normalized_stem: &str, pattern: &str) -> bool {
    let bytes = normalized_stem.as_bytes();
    let pat_len = pattern.len();
    if pat_len == 0 || pat_len > bytes.len() {
        return false;
    }
    let mut start = 0;
    while let Some(rel) = normalized_stem[start..].find(pattern) {
        let idx = start + rel;
        let left_ok = idx == 0 || !bytes[idx - 1].is_ascii_alphanumeric();
        let right_idx = idx + pat_len;
        let right_ok = right_idx == bytes.len() || !bytes[right_idx].is_ascii_alphanumeric();
        if left_ok && right_ok {
            return true;
        }
        start = idx + 1;
    }
    false
}

fn model_priority(name: &str) -> usize {
    let lower = name.to_ascii_lowercase();
    let stem = lower.strip_suffix(".gguf").unwrap_or(&lower);
    let normalized: String = stem
        .chars()
        .map(|c| if c == '_' || c == ' ' { '-' } else { c })
        .collect();
    PREFERRED_EMBED_MODELS
        .iter()
        .position(|pattern| contains_token_pattern(&normalized, pattern))
        .unwrap_or(usize::MAX)
}

fn is_valid_gguf_file(path: &Path) -> bool {
    std::fs::metadata(path)
        .is_ok_and(|meta| meta.is_file() && meta.len() > MIN_GGUF_BYTES)
}

/// Scan `models_dir` for valid `*.gguf` files (> 1 MiB, ignoring `.part`/`.tmp`/hidden
/// files), ordered with preferred embedding models first and alphabetical fallback.
pub(crate) fn discover_gguf_models(models_dir: &Path) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(models_dir) else {
        return Vec::new();
    };
    let mut models = Vec::new();
    for entry in entries.filter_map(Result::ok) {
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if validate_model_name(&name).is_err() {
            continue;
        }
        let path = entry.path();
        if !is_valid_gguf_file(&path) {
            continue;
        }
        models.push(name);
    }
    models.sort_by(|a, b| {
        model_priority(a)
            .cmp(&model_priority(b))
            .then_with(|| a.to_ascii_lowercase().cmp(&b.to_ascii_lowercase()))
            .then_with(|| a.cmp(b))
    });
    models
}

pub(super) fn resolve_model(
    models_dir: &Path,
    requested: Option<&str>,
) -> Result<(String, PathBuf), String> {
    if let Some(raw) = requested.map(str::trim).filter(|s| !s.is_empty()) {
        let validated = validate_model_name(raw)?;
        let path = models_dir.join(&validated);
        if !is_valid_gguf_file(&path) {
            return Err(format!(
                "Requested GGUF embedding model not found or incomplete: {validated}"
            ));
        }
        return Ok((validated, path));
    }
    let discovered = discover_gguf_models(models_dir);
    let selected = discovered.into_iter().next().ok_or_else(|| {
        format!(
            "No GGUF embedding model found in {}",
            models_dir.display()
        )
    })?;
    let path = models_dir.join(&selected);
    Ok((selected, path))
}
