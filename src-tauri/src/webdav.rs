use reqwest::{redirect::Policy, Client, Method, Response, StatusCode, Url};
use serde::Deserialize;
use std::time::Duration;
use tauri::ipc;

pub(crate) const MAX_FILE_BYTES: usize = 256 * 1024 * 1024;
const MAX_LIST_BYTES: usize = 8 * 1024 * 1024;
const PROPFIND_BODY: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<propfind xmlns="DAV:"><prop><resourcetype/><getcontentlength/></prop></propfind>"#;

#[derive(Deserialize)]
pub struct WebDavConfig {
    url: String,
    username: String,
    password: String,
}

struct WebDav {
    client: Client,
    folder: Url,
    config: WebDavConfig,
}

impl WebDav {
    fn new(config: WebDavConfig) -> Result<Self, String> {
        let mut folder =
            Url::parse(config.url.trim()).map_err(|_| "请输入完整的 WebDAV 目录地址。")?;
        let loopback = matches!(folder.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
        if folder.scheme() != "https" && !(folder.scheme() == "http" && loopback) {
            return Err("WebDAV 地址需要使用 HTTPS。".into());
        }
        if folder.host_str().is_none()
            || !folder.username().is_empty()
            || folder.password().is_some()
            || folder.query().is_some()
            || folder.fragment().is_some()
        {
            return Err("请填写目录地址，并在独立的输入框中填写账户信息。".into());
        }
        if config.username.contains(':')
            || (config.username.is_empty() && !config.password.is_empty())
        {
            return Err("请检查 WebDAV 账户名。".into());
        }
        if !folder.path().ends_with('/') {
            folder
                .path_segments_mut()
                .map_err(|_| "无效的 WebDAV 地址。")?
                .push("");
        }
        let mut client = Client::builder()
            .connect_timeout(Duration::from_secs(12))
            .timeout(Duration::from_secs(120))
            .redirect(Policy::none());
        if loopback {
            client = client.no_proxy();
        }
        Ok(Self {
            client: client.build().map_err(network_error)?,
            folder,
            config,
        })
    }

    fn file_url(&self, name: &str) -> Result<Url, String> {
        if matches!(name, "" | "." | "..")
            || name.contains(['/', '\\'])
            || name.chars().any(char::is_control)
        {
            return Err("无效的云盘文件名。".into());
        }
        let mut url = self.folder.clone();
        url.path_segments_mut()
            .map_err(|_| "无效的 WebDAV 地址。")?
            .pop_if_empty()
            .push(name);
        Ok(url)
    }

    fn request(&self, method: Method, url: Url) -> reqwest::RequestBuilder {
        let request = self.client.request(method, url);
        if self.config.username.is_empty() {
            request
        } else {
            request.basic_auth(&self.config.username, Some(&self.config.password))
        }
    }
}

pub(crate) fn network_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        "连接云盘超时，请检查网络后重试。".into()
    } else {
        "无法连接云盘，请检查地址、网络和 HTTPS 证书。".into()
    }
}

fn status_error(status: StatusCode) -> String {
    match status {
        StatusCode::UNAUTHORIZED => "WebDAV 认证失败，请检查账户和应用密码。".into(),
        StatusCode::FORBIDDEN => "没有访问该云盘目录的权限。".into(),
        StatusCode::NOT_FOUND => "找不到云盘目录或文件，请检查地址或刷新列表。".into(),
        StatusCode::METHOD_NOT_ALLOWED => "服务端未启用所需的 WebDAV 操作。".into(),
        status if status.is_redirection() => {
            "云盘返回了重定向，请填写最终的 WebDAV 目录地址。".into()
        }
        _ => format!("云盘请求失败（HTTP {}）。", status.as_u16()),
    }
}

pub(crate) async fn read_body(mut response: Response, limit: usize) -> Result<Vec<u8>, String> {
    let too_large = "云盘响应超过大小限制。";
    if response
        .content_length()
        .is_some_and(|length| length > limit as u64)
    {
        return Err(too_large.into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(network_error)? {
        if chunk.len() > limit - bytes.len() {
            return Err(too_large.into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

#[tauri::command]
pub async fn webdav_list(config: WebDavConfig) -> Result<String, String> {
    let dav = WebDav::new(config)?;
    let response = dav
        .request(
            Method::from_bytes(b"PROPFIND").expect("valid DAV method"),
            dav.folder.clone(),
        )
        .header("Depth", "1")
        .header("Content-Type", "application/xml; charset=utf-8")
        .body(PROPFIND_BODY)
        .send()
        .await
        .map_err(network_error)?;
    let status = response.status();
    if status != StatusCode::MULTI_STATUS {
        return Err(if status.is_success() {
            "该地址没有返回 WebDAV 目录列表。".into()
        } else {
            status_error(status)
        });
    }
    let bytes = read_body(response, MAX_LIST_BYTES).await?;
    String::from_utf8(bytes).map_err(|_| "云盘目录列表编码有误。".into())
}

#[tauri::command]
pub async fn webdav_download(config: WebDavConfig, name: String) -> Result<ipc::Response, String> {
    let dav = WebDav::new(config)?;
    let response = dav
        .request(Method::GET, dav.file_url(&name)?)
        .send()
        .await
        .map_err(network_error)?;
    if response.status() != StatusCode::OK {
        return Err(status_error(response.status()));
    }
    let bytes = read_body(response, MAX_FILE_BYTES).await?;
    if bytes.is_empty() {
        return Err("选中的云盘文件为空。".into());
    }
    Ok(ipc::Response::new(bytes))
}
