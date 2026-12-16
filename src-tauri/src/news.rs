use std::time::Duration;

fn is_allowed_news_url(url: &str) -> bool {
    url.starts_with("https://newsapi.org/v2/")
}

#[tauri::command]
pub async fn fetch_news_feed(url: String, api_key: String) -> Result<String, String> {
    let trimmed = url.trim();
    if !is_allowed_news_url(trimmed) {
        return Err("Unsupported news URL".to_owned());
    }
    let key = api_key.trim();
    if key.is_empty() {
        return Err("Missing NewsAPI key".to_owned());
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .user_agent("Plip/1.0")
        .build()
        .map_err(|err| format!("Failed to create HTTP client: {err}"))?;

    let response = client
        .get(trimmed)
        .header("X-Api-Key", key)
        .send()
        .await
        .map_err(|err| format!("News request failed: {err}"))?;

    let status = response.status();
    let body = response
        .text()
        .await
        .map_err(|err| format!("Failed to read news response: {err}"))?;

    if !status.is_success() {
        if let Ok(json) = serde_json::from_str::<serde_json::Value>(&body) {
            if let Some(msg) = json.get("message").and_then(|v| v.as_str()) {
                return Err(msg.to_owned());
            }
        }
        return Err(format!("HTTP {}", status.as_u16()));
    }

    Ok(body)
}

fn is_allowed_article_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    lower.starts_with("https://") || lower.starts_with("http://")
}

#[tauri::command]
pub async fn fetch_news_article(url: String) -> Result<String, String> {
    let trimmed = url.trim();
    if !is_allowed_article_url(trimmed) {
        return Err("Unsupported article URL".to_owned());
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::limited(6))
        .user_agent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
        .build()
        .map_err(|err| format!("Failed to create HTTP client: {err}"))?;

    let response = client
        .get(trimmed)
        .header("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
        .header("Accept-Language", "en-US,en;q=0.9,zh-CN;q=0.8,zh;q=0.7")
        .send()
        .await
        .map_err(|err| format!("Article request failed: {err}"))?;

    let status = response.status();
    if !status.is_success() {
        return Err(format!("HTTP {}", status.as_u16()));
    }

    let bytes = response
        .bytes()
        .await
        .map_err(|err| format!("Failed to read article response: {err}"))?;

    const MAX_BYTES: usize = 2 * 1024 * 1024;
    let slice = if bytes.len() > MAX_BYTES {
        &bytes[..MAX_BYTES]
    } else {
        &bytes[..]
    };

    Ok(String::from_utf8_lossy(slice).into_owned())
}
