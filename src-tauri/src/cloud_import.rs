use crate::{
    fs_bridge::supported_book_name,
    webdav::{network_error, read_body, MAX_FILE_BYTES},
};
use percent_encoding::percent_decode_str;
use reqwest::{header, redirect::Policy, Client, Url};
use std::time::Duration;
use tauri::ipc;

const INVALID_LINK: &str = "请输入 Dropbox 或 Google Drive 的文件分享链接。";
const UNAVAILABLE: &str = "无法下载此共享文件，请检查链接和访问权限。";

#[derive(Clone, Copy)]
enum Provider {
    Dropbox,
    GoogleDrive,
}

impl Provider {
    fn allows(self, url: &Url) -> bool {
        if url.scheme() != "https"
            || url.port().is_some()
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return false;
        }
        let host = url.host_str().unwrap_or_default();
        match self {
            Self::Dropbox => {
                matches!(host, "dropbox.com" | "dropboxusercontent.com")
                    || host.ends_with(".dropbox.com")
                    || host.ends_with(".dropboxusercontent.com")
            }
            Self::GoogleDrive => {
                matches!(host, "drive.google.com" | "drive.usercontent.google.com")
            }
        }
    }
}

fn file_name(value: &str) -> Option<&str> {
    let value = value.trim();
    (!matches!(value, "" | "." | "..")
        && !value.contains(['/', '\\'])
        && !value.chars().any(char::is_control)
        && value.len() <= 1024)
        .then_some(value)
}

fn decoded_name(value: &str) -> Option<String> {
    let decoded = percent_decode_str(value).decode_utf8().ok()?;
    file_name(&decoded).map(str::to_owned)
}

fn share_url(link: &str) -> Option<(Provider, Url, Option<String>)> {
    let mut url = Url::parse(link.trim()).ok()?;
    let path: Vec<_> = url.path_segments()?.collect();
    let host = url.host_str()?;
    if matches!(host, "www.dropbox.com" | "dropbox.com") && Provider::Dropbox.allows(&url) {
        let leaf = match path.as_slice() {
            ["s", _, name] | ["scl", "fi", _, name] => *name,
            _ => return None,
        };
        let name = decoded_name(leaf);
        let params: Vec<_> = url
            .query_pairs()
            .filter(|(key, _)| key != "dl" && key != "raw")
            .map(|(key, value)| (key.into_owned(), value.into_owned()))
            .collect();
        url.query_pairs_mut()
            .clear()
            .extend_pairs(params)
            .append_pair("dl", "1");
        url.set_fragment(None);
        return Some((Provider::Dropbox, url, name));
    }
    if host != "drive.google.com" || !Provider::GoogleDrive.allows(&url) {
        return None;
    }
    let id = match path.as_slice() {
        ["file", "d", id, ..] => (*id).to_owned(),
        ["open" | "uc"] => url
            .query_pairs()
            .find(|(key, _)| key == "id")?
            .1
            .into_owned(),
        _ => return None,
    };
    if id.is_empty()
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return None;
    }
    let mut download = Url::parse("https://drive.usercontent.google.com/download").ok()?;
    download
        .query_pairs_mut()
        .append_pair("id", &id)
        .append_pair("export", "download")
        .append_pair("confirm", "t");
    if let Some((_, resource_key)) = url.query_pairs().find(|(key, _)| key == "resourcekey") {
        download
            .query_pairs_mut()
            .append_pair("resourcekey", &resource_key);
    }
    Some((Provider::GoogleDrive, download, None))
}

fn disposition_name(value: &str) -> Option<String> {
    let mut fallback = None;
    // Separators within a quoted filename belong to the filename.
    let mut quoted = false;
    for parameter in value
        .split(|ch| {
            if ch == '"' {
                quoted = !quoted;
            }
            ch == ';' && !quoted
        })
        .skip(1)
    {
        let Some((key, name)) = parameter.trim().split_once('=') else {
            continue;
        };
        let key = key.trim();
        let name = name.trim().trim_matches('"');
        if key.eq_ignore_ascii_case("filename*") {
            let mut parts = name.splitn(3, '\'');
            if !parts
                .next()
                .is_some_and(|encoding| encoding.eq_ignore_ascii_case("UTF-8"))
            {
                continue;
            }
            if let Some(name) = parts.nth(1).and_then(decoded_name) {
                return Some(name);
            }
        } else if key.eq_ignore_ascii_case("filename") {
            fallback = file_name(name).map(str::to_owned);
        }
    }
    fallback
}

fn download_name<'a>(
    header_name: Option<&'a str>,
    link_name: Option<&'a str>,
    kind: &str,
) -> Result<&'a str, &'static str> {
    let header_name = header_name.filter(|name| *name != "unspecified");
    // Dropbox sometimes sends filename=unspecified even when the original name is in the link.
    if let Some(name) = header_name.filter(|name| supported_book_name(name)) {
        return Ok(name);
    }
    if kind.eq_ignore_ascii_case("text/html") {
        return Err(UNAVAILABLE);
    }
    if let Some(name) = link_name.filter(|name| supported_book_name(name)) {
        return Ok(name);
    }
    match kind {
        "application/pdf" => Ok("Shared book.pdf"),
        "application/epub+zip" => Ok("Shared book.epub"),
        "text/plain" => Ok("Shared book.txt"),
        _ if header_name.is_some() || link_name.is_some() => Err("暂不支持此文件格式"),
        _ => Err("共享文件缺少可识别的文件名。"),
    }
}

#[tauri::command]
pub async fn cloud_share_download(link: String) -> Result<ipc::Response, String> {
    let (provider, url, fallback) = share_url(&link).ok_or(INVALID_LINK)?;
    let client = Client::builder()
        .connect_timeout(Duration::from_secs(12))
        .timeout(Duration::from_secs(120))
        .redirect(Policy::custom(move |attempt| {
            if attempt.previous().len() < 6 && provider.allows(attempt.url()) {
                attempt.follow()
            } else {
                attempt.stop()
            }
        }))
        .build()
        .map_err(network_error)?;
    let response = client.get(url).send().await.map_err(network_error)?;
    if !response.status().is_success() {
        return Err(UNAVAILABLE.into());
    }
    let header_name = response
        .headers()
        .get(header::CONTENT_DISPOSITION)
        .and_then(|value| value.to_str().ok())
        .and_then(disposition_name);
    let kind = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .unwrap_or_default();
    let name = download_name(header_name.as_deref(), fallback.as_deref(), kind)?;
    let mut bytes = read_body(response, MAX_FILE_BYTES).await?;
    if bytes.is_empty() {
        return Err(UNAVAILABLE.into());
    }
    // Return binary data directly rather than serializing each byte through JSON.
    bytes.splice(
        ..0,
        (name.len() as u16)
            .to_le_bytes()
            .into_iter()
            .chain(name.bytes()),
    );
    Ok(ipc::Response::new(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn download_links_preserve_sharing_parameters() {
        let (_, dropbox, name) =
            share_url("https://www.dropbox.com/scl/fi/example/My%20Book.epub?rlkey=abc&dl=0&raw=1")
                .unwrap();
        assert_eq!(dropbox.query(), Some("rlkey=abc&dl=1"));
        assert_eq!(name.as_deref(), Some("My Book.epub"));

        let (_, drive, _) =
            share_url("https://drive.google.com/file/d/aBc-_01/view?resourcekey=0-abc").unwrap();
        assert_eq!(drive.host_str(), Some("drive.usercontent.google.com"));
        assert_eq!(
            drive.query(),
            Some("id=aBc-_01&export=download&confirm=t&resourcekey=0-abc")
        );
    }

    #[test]
    fn unsupported_links_and_redirect_destinations_are_rejected() {
        assert!(share_url("https://drive.google.com/drive/folders/example").is_none());
        assert!(share_url("https://www.dropbox.com/scl/fo/example").is_none());
        assert!(share_url("https://drive.google.com/open?id=foo%2Fbar").is_none());
        assert!(share_url("http://drive.google.com/open?id=example").is_none());
        assert!(!Provider::Dropbox.allows(&Url::parse("https://dropbox.com.example.com").unwrap()));
        assert!(!Provider::GoogleDrive.allows(&Url::parse("https://accounts.google.com").unwrap()));
        assert!(
            !Provider::GoogleDrive.allows(&Url::parse("https://drive.google.com:8443").unwrap())
        );
    }

    #[test]
    fn response_filenames_prefer_utf8_and_check_path_boundaries() {
        assert_eq!(
            disposition_name(
                "attachment; filename=\"fallback.epub\"; filename*=UTF-8'en'%E4%B9%A6.epub"
            )
            .as_deref(),
            Some("书.epub")
        );
        assert_eq!(
            disposition_name("attachment; filename=\"A; B.pdf\"").as_deref(),
            Some("A; B.pdf")
        );
        assert_eq!(
            disposition_name("attachment; filename*=UTF-8''x%2Fy.pdf"),
            None
        );
    }

    #[test]
    fn download_uses_dropbox_link_filename_when_header_has_no_name() {
        assert_eq!(
            download_name(Some("unspecified"), Some("Book.pdf"), "application/binary"),
            Ok("Book.pdf")
        );
        assert_eq!(
            download_name(None, Some("Book.pdf"), "text/html"),
            Err(UNAVAILABLE)
        );
        assert_eq!(
            download_name(Some("Book.epub"), Some("Unknown"), "application/epub+zip"),
            Ok("Book.epub")
        );
    }
}
