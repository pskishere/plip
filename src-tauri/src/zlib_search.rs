use reqwest::{Client, StatusCode};
use serde::Serialize;
use std::time::Duration;

use crate::zlib_sites::site_host;
use base64::{engine::general_purpose::STANDARD, Engine};

#[tauri::command]
pub async fn zlib_cover(url: String) -> Result<String, &'static str> {
    const LIMIT: usize = 2 * 1024 * 1024;
    let url = reqwest::Url::parse(&url).map_err(|_| "invalid_cover")?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || !url.host_str().is_some_and(|h| h.ends_with(".cdn-zlib.sk"))
    {
        return Err("invalid_cover");
    }
    let mut image = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(5))
        .build()
        .map_err(|_| "network")?
        .get(url)
        .send()
        .await
        .map_err(|_| "cover_unavailable")?;
    let mime = image
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if !image.status().is_success()
        || image.content_length().is_some_and(|n| n > LIMIT as u64)
        || !matches!(
            mime.as_str(),
            "image/jpeg" | "image/png" | "image/webp" | "image/gif"
        )
    {
        return Err("cover_unavailable");
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = image.chunk().await.map_err(|_| "cover_unavailable")? {
        if chunk.len() > LIMIT - bytes.len() {
            return Err("cover_unavailable");
        }
        bytes.extend_from_slice(&chunk);
    }
    if bytes.is_empty() {
        return Err("cover_unavailable");
    }
    Ok(format!("data:{mime};base64,{}", STANDARD.encode(bytes)))
}

#[derive(Serialize)]
struct SearchForm<'a> {
    message: &'a str,
    page: u32,
    limit: u32,
}

#[tauri::command]
pub async fn search_zlib_books(
    site: Option<String>,
    query: String,
    page: u32,
) -> Result<serde_json::Value, &'static str> {
    let host = site_host(site.as_deref())?;
    let message = query.trim();
    if message.is_empty() || message.chars().count() > 200 || page == 0 {
        return Err("invalid_query");
    }

    let client = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(12))
        .build()
        .map_err(|_| "network")?;
    let response = client
        .post(format!("https://{host}/eapi/book/search"))
        .header("source", "android")
        .header("accept", "application/json")
        .form(&SearchForm {
            message,
            page,
            limit: 10,
        })
        .send()
        .await
        .map_err(|err| {
            if err.is_timeout() {
                "timeout"
            } else {
                "network"
            }
        })?;

    if response.status() == StatusCode::TOO_MANY_REQUESTS {
        return Err("rate_limited");
    }
    if response.status().is_client_error() {
        return Err("search_rejected");
    }
    response
        .error_for_status()
        .map_err(|_| "unavailable")?
        .json()
        .await
        .map_err(|err| {
            if err.is_timeout() {
                "timeout"
            } else {
                "invalid_response"
            }
        })
}
