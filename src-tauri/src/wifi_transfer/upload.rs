use super::{MAX_STAGED_FILENAME_BYTES, MAX_UPLOAD_BYTES};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use tauri::{AppHandle, Manager};

fn split_extension(name: &str) -> (&str, &str) {
    let lower = name.to_ascii_lowercase();
    for compound in [".fb2.zip", ".tar.gz", ".tar.bz2", ".tar.xz"] {
        if lower.ends_with(compound) && name.len() > compound.len() {
            let idx = name.len() - compound.len();
            return (&name[..idx], &name[idx..]);
        }
    }
    if let Some(dot) = name.rfind('.') {
        let ext = &name[dot..];
        if dot > 0 && ext.len() > 1 && ext.len() <= 16 {
            return (&name[..dot], ext);
        }
    }
    (name, "")
}

fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

pub(super) fn sanitize_filename(raw: &str) -> String {
    let base = raw
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("book")
        .trim();
    let cleaned: String = base
        .chars()
        .filter(|c| {
            !c.is_control()
                && !matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        return "book.epub".to_string();
    }
    if trimmed.len() <= MAX_STAGED_FILENAME_BYTES {
        return trimmed.to_string();
    }
    let (stem, ext) = split_extension(trimmed);
    let max_stem_bytes = MAX_STAGED_FILENAME_BYTES.saturating_sub(ext.len());
    let short_stem = truncate_utf8_bytes(stem, max_stem_bytes)
        .trim()
        .trim_end_matches('.');
    if short_stem.is_empty() {
        if ext.is_empty() {
            "book.epub".to_string()
        } else {
            format!("book{ext}")
        }
    } else {
        format!("{short_stem}{ext}")
    }
}

pub(super) fn staged_file_path(dir: &Path, id: &str, file_name: &str) -> PathBuf {
    let prefix = format!("{id}-");
    let budget = 220usize.saturating_sub(prefix.len());
    let disk_name = if file_name.len() <= budget {
        file_name.to_string()
    } else {
        let (stem, ext) = split_extension(file_name);
        let stem_budget = budget.saturating_sub(ext.len());
        let short_stem = truncate_utf8_bytes(stem, stem_budget)
            .trim()
            .trim_end_matches('.');
        if short_stem.is_empty() {
            format!("book{ext}")
        } else {
            format!("{short_stem}{ext}")
        }
    };
    dir.join(format!("{prefix}{disk_name}"))
}

pub(super) fn upload_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("cache dir error: {e}"))?;
    let dir = base.join("wifi-transfer");
    std::fs::create_dir_all(&dir).map_err(|e| format!("create wifi-transfer dir failed: {e}"))?;
    Ok(dir)
}

pub(super) fn prune_orphan_uploads(dir: &Path, active_paths: &HashSet<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_file() && !active_paths.contains(&path) {
            let _ = std::fs::remove_file(path);
        }
    }
}

struct BookFormatRules {
    all_exts: Vec<String>,
    desktop_only_exts: Vec<String>,
}

const DESKTOP_ONLY_FORMAT_KEYS: &[&str] = &[
    "doc", "kfx", "azw4", "chm", "htmlz", "lit", "lrf", "pdb", "pml", "rb", "snb", "tcr", "txtz",
    "cbc",
];

fn book_format_rules() -> &'static BookFormatRules {
    static RULES: OnceLock<BookFormatRules> = OnceLock::new();
    RULES.get_or_init(|| {
        let formats: HashMap<String, Vec<String>> =
            serde_json::from_str(include_str!("../../../src/lib/parsers/book-formats.json"))
                .expect("book format registry must be valid JSON");
        let mut all_exts = Vec::new();
        let mut desktop_only_exts = Vec::new();
        for (format, exts) in formats {
            let desktop_only = DESKTOP_ONLY_FORMAT_KEYS.contains(&format.as_str());
            for ext in exts {
                let lower = ext.to_ascii_lowercase();
                if desktop_only {
                    desktop_only_exts.push(lower.clone());
                }
                all_exts.push(lower);
            }
        }
        all_exts.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
        all_exts.dedup();
        desktop_only_exts.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
        desktop_only_exts.dedup();
        BookFormatRules {
            all_exts,
            desktop_only_exts,
        }
    })
}

fn match_book_extension<'a>(name: &str, exts: &'a [String]) -> Option<&'a str> {
    let lower = name.to_ascii_lowercase();
    exts.iter().find_map(|ext| {
        lower
            .strip_suffix(ext.as_str())
            .filter(|stem| stem.len() > 1 && stem.ends_with('.'))
            .map(|_| ext.as_str())
    })
}

pub(super) fn validate_upload_filename(name: &str, mobile: bool) -> Result<(), &'static str> {
    let rules = book_format_rules();
    let matched = match_book_extension(name, &rules.all_exts).ok_or("unsupported_format")?;
    if mobile && rules.desktop_only_exts.iter().any(|ext| ext == matched) {
        return Err("desktop_only_format");
    }
    Ok(())
}

pub(super) fn upload_html() -> &'static str {
    static HTML: OnceLock<String> = OnceLock::new();
    HTML.get_or_init(|| {
        let is_mobile = cfg!(any(target_os = "ios", target_os = "android"));
        let rules = book_format_rules();
        let desktop_only_set: HashSet<&str> = rules
            .desktop_only_exts
            .iter()
            .map(String::as_str)
            .collect();

        let mut accept_exts: Vec<String> = Vec::new();
        let mut accept_seen: HashSet<String> = HashSet::new();
        for ext in &rules.all_exts {
            if is_mobile && desktop_only_set.contains(ext.as_str()) {
                continue;
            }
            // HTML file input `accept` matches single suffix extensions (e.g. `.zip` for `.fb2.zip`).
            let leaf = ext.rsplit('.').next().unwrap_or(ext);
            let token = format!(".{leaf}");
            if accept_seen.insert(token.clone()) {
                accept_exts.push(token);
            }
        }
        let accept_attr = accept_exts.join(",");
        let allowed_json = serde_json::to_string(&rules.all_exts).unwrap_or_else(|_| "[]".into());
        let desktop_only_json = if is_mobile {
            serde_json::to_string(&rules.desktop_only_exts).unwrap_or_else(|_| "[]".into())
        } else {
            "[]".into()
        };

        UPLOAD_HTML_TEMPLATE
            .replace("__ACCEPT_ATTR__", &accept_attr)
            .replace("__ALLOWED_EXTS_JSON__", &allowed_json)
            .replace("__DESKTOP_ONLY_EXTS_JSON__", &desktop_only_json)
            .replace("__MAX_UPLOAD_BYTES__", &MAX_UPLOAD_BYTES.to_string())
    })
}

const UPLOAD_HTML_TEMPLATE: &str = r#"<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Plip Wi-Fi 传书</title>
<style>
:root{color-scheme:light dark;--bg:#f6f7f9;--card:#fff;--ink:#1d2430;--muted:#687280;--accent:#1b88ee;--border:rgba(0,0,0,.1)}
@media(prefers-color-scheme:dark){:root{--bg:#141518;--card:#1e2024;--ink:#eef1f6;--muted:#9aa3b2;--accent:#3397f5;--border:rgba(255,255,255,.12)}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px;background:var(--bg);color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI",sans-serif}
.card{width:100%;max-width:480px;background:var(--card);border:1px solid var(--border);border-radius:20px;padding:24px;box-shadow:0 12px 36px rgba(0,0,0,.08)}
h1{margin:0 0 6px;font-size:20px}
.sub{margin:0 0 18px;font-size:13px;color:var(--muted);line-height:1.5}
.drop{display:block;position:relative;border:2px dashed var(--border);border-radius:16px;padding:34px 18px;text-align:center;cursor:pointer;transition:.15s}
.drop.over{border-color:var(--accent);background:color-mix(in srgb,var(--accent) 8%,transparent)}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.btn{display:inline-block;margin-top:12px;background:var(--accent);color:#fff;border:0;border-radius:12px;padding:10px 20px;font-size:14px;font-weight:600;cursor:pointer}
.list{margin-top:16px;display:flex;flex-direction:column;gap:8px;max-height:260px;overflow:auto}
.item{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px;border-radius:12px;background:color-mix(in srgb,var(--ink) 4%,transparent);font-size:13px}
.name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1}
.st{font-size:12px;color:var(--muted);flex-shrink:0}
.st.ok{color:#16a34a}.st.err{color:#dc2626}
</style>
</head>
<body>
<div class="card">
  <h1>Plip 局域网 Wi-Fi 传书</h1>
  <p class="sub">选择或拖拽支持的电子书、漫画或音视频文件（EPUB / PDF / MOBI / AZW3 / TXT / MD / FB2 / CBZ / DOCX / MP3 / MP4 等），文件将直接发送到 Plip 书架。</p>
  <label class="drop" id="drop" for="picker">
    <div style="font-size:14px;font-weight:600">拖拽文件到此处，或点击选择</div>
    <div style="font-size:12px;color:var(--muted);margin-top:4px">自动校验支持格式，支持批量上传，单文件最大 512 MB</div>
    <span class="btn">选择书籍文件</span>
    <input id="picker" class="sr-only" type="file" accept="__ACCEPT_ATTR__" multiple>
  </label>
  <div class="list" id="list"></div>
</div>
<script>
const ALLOWED_EXTS=__ALLOWED_EXTS_JSON__;
const DESKTOP_ONLY_EXTS=new Set(__DESKTOP_ONLY_EXTS_JSON__);
const MAX_BYTES=__MAX_UPLOAD_BYTES__;
const drop=document.getElementById('drop'),picker=document.getElementById('picker'),list=document.getElementById('list');
function addRow(name){
  const el=document.createElement('div');el.className='item';
  el.innerHTML='<span class="name"></span><span class="st">等待上传…</span>';
  el.querySelector('.name').textContent=name;
  list.prepend(el);
  return el.querySelector('.st');
}
function validateFile(file){
  const name=(file.name||'').trim();
  const lower=name.toLowerCase();
  const matched=ALLOWED_EXTS.find(ext=>lower.length>ext.length+1&&lower.endsWith('.'+ext));
  if(!matched){
    const dot=name.lastIndexOf('.');
    const badExt=dot>0&&dot<name.length-1?name.slice(dot):'';
    return badExt?'不支持的格式 ('+badExt+')':'不支持的文件格式';
  }
  if(DESKTOP_ONLY_EXTS.has(matched))return '该格式需在电脑版导入';
  if(!file.size)return '空文件无法上传';
  if(file.size>MAX_BYTES)return '文件超过 512 MB 限制';
  return null;
}
function formatUploadError(xhr){
  try{
    const data=JSON.parse(xhr.responseText||'{}');
    if(data.error==='unsupported_format')return '不支持的文件格式';
    if(data.error==='desktop_only_format')return '该格式需在电脑版导入';
    if(data.error==='empty_file')return '空文件无法上传';
    if(data.error==='file_too_large')return '文件超过 512 MB 限制';
  }catch{}
  return '失败 ('+xhr.status+')';
}
async function sendFiles(files){
  for(const file of files){
    const st=addRow(file.name);
    const problem=validateFile(file);
    if(problem){st.textContent=problem;st.className='st err';continue;}
    await new Promise(resolve=>{
      const xhr=new XMLHttpRequest();
      xhr.open('POST','/upload?name='+encodeURIComponent(file.name));
      xhr.upload.onprogress=e=>{if(e.lengthComputable&&e.total>0)st.textContent=Math.round(e.loaded/e.total*100)+'%';};
      xhr.onload=()=>{if(xhr.status>=200&&xhr.status<300){st.textContent='已发送到 Plip';st.className='st ok';}else{st.textContent=formatUploadError(xhr);st.className='st err';}resolve();};
      xhr.onerror=()=>{st.textContent='网络中断，请确认 Plip 传书页保持打开';st.className='st err';resolve();};
      xhr.send(file);
    });
  }
}
picker.onchange=()=>{if(picker.files&&picker.files.length)sendFiles(picker.files);picker.value='';};
window.addEventListener('dragover',e=>e.preventDefault());
window.addEventListener('drop',e=>{if(!drop.contains(e.target))e.preventDefault();});
drop.ondragenter=e=>{e.preventDefault();drop.classList.add('over');};
drop.ondragover=e=>{e.preventDefault();drop.classList.add('over');};
drop.ondragleave=e=>{if(!drop.contains(e.relatedTarget))drop.classList.remove('over');};
drop.ondrop=e=>{e.preventDefault();drop.classList.remove('over');if(e.dataTransfer&&e.dataTransfer.files&&e.dataTransfer.files.length)sendFiles(e.dataTransfer.files);};
</script>
</body>
</html>"#;
