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
