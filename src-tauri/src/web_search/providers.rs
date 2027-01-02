use super::*;
use reqwest::header::{ACCEPT, ACCEPT_LANGUAGE, AUTHORIZATION, CONTENT_TYPE, USER_AGENT};
use reqwest::Url;
use serde_json::{json, Value};

async fn read_capped_text(mut response: reqwest::Response) -> Result<String, String> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|err| format!("Failed to read search response: {err}"))?
    {
        let remaining = MAX_RESPONSE_BYTES.saturating_sub(bytes.len());
        if remaining == 0 {
            break;
        }
        bytes.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

async fn get_public_text(url: Url, accept: &str) -> Result<String, String> {
    let client = crate::http_client::public_http_no_redirect(5, 8)
        .map_err(|err| format!("HTTP client error: {err}"))?;
    let mut current = url;
    for hop in 0..=4 {
        let resp = client
            .get(current.clone())
            .header(USER_AGENT, PLIP_USER_AGENT)
            .header(ACCEPT, accept)
            .header(ACCEPT_LANGUAGE, "zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7")
            .send()
            .await
            .map_err(|err| format!("Request failed: {err}"))?;

        if resp.status().is_redirection() {
            if hop < 4 {
                if let Some(loc) = resp
                    .headers()
                    .get(reqwest::header::LOCATION)
                    .and_then(|v| v.to_str().ok())
                {
                    let next = current
                        .join(loc)
                        .map_err(|_| "Invalid redirect target".to_owned())?;
                    current = crate::webpage::validate_public_http_url(next.as_str())?;
                    continue;
                }
            }
            return Err("Too many redirects".to_owned());
        }
        if !resp.status().is_success() {
            return Err(format!("HTTP {}", resp.status().as_u16()));
        }
        return read_capped_text(resp).await;
    }
    Err("Too many redirects".to_owned())
}

pub(super) async fn search_wikipedia(query: &str, lang: &str, limit: usize) -> Result<Vec<WebSearchResultItem>, String> {
    let mut url = Url::parse(&format!("https://{lang}.wikipedia.org/w/api.php"))
        .map_err(|_| "Invalid Wikipedia URL".to_owned())?;
    url.query_pairs_mut()
        .append_pair("action", "query")
        .append_pair("list", "search")
        .append_pair("srsearch", query)
        .append_pair("srlimit", &limit.min(8).to_string())
        .append_pair("format", "json")
        .append_pair("utf8", "1");
    let body = get_public_text(url, "application/json").await?;
    let json: Value = serde_json::from_str(&body).map_err(|err| format!("Wikipedia JSON error: {err}"))?;
    Ok(parse_wikipedia_results(&json, lang, limit))
}

pub(super) async fn search_baike(query: &str) -> Result<Vec<WebSearchResultItem>, String> {
    let trimmed = query.trim();
    if trimmed.chars().count() > 40 {
        return Ok(Vec::new());
    }
    let mut url = Url::parse("https://baike.baidu.com/api/openapi/BaikeLemmaCardApi")
        .map_err(|_| "Invalid Baike URL".to_owned())?;
    url.query_pairs_mut()
        .append_pair("scope", "103")
        .append_pair("format", "json")
        .append_pair("appid", "379020")
        .append_pair("bk_key", trimmed)
        .append_pair("bk_length", "600");
    let body = get_public_text(url, "application/json").await?;
    let json: Value = serde_json::from_str(&body).map_err(|err| format!("Baike JSON error: {err}"))?;
    Ok(parse_baike_result(&json).into_iter().collect())
}

pub(super) async fn search_bing_news_rss(query: &str, limit: usize) -> Result<Vec<WebSearchResultItem>, String> {
    let mut url = Url::parse("https://www.bing.com/news/search")
        .map_err(|_| "Invalid Bing News URL".to_owned())?;
    url.query_pairs_mut()
        .append_pair("q", query)
        .append_pair("format", "rss");
    let body = get_public_text(url, "application/rss+xml, application/xml, text/xml").await?;
    Ok(parse_rss_items(&body, "bing_news", limit))
}

pub(super) async fn search_google_news_rss(
    query: &str,
    lang: SearchLang,
    limit: usize,
) -> Result<Vec<WebSearchResultItem>, String> {
    let (hl, gl, ceid) = match lang {
        SearchLang::Zh => ("zh-CN", "CN", "CN:zh-Hans"),
        SearchLang::Ja => ("ja", "JP", "JP:ja"),
        SearchLang::En => ("en-US", "US", "US:en"),
    };
    let mut url = Url::parse("https://news.google.com/rss/search")
        .map_err(|_| "Invalid Google News URL".to_owned())?;
    url.query_pairs_mut()
        .append_pair("q", query)
        .append_pair("hl", hl)
        .append_pair("gl", gl)
        .append_pair("ceid", ceid);
    let body = get_public_text(url, "application/rss+xml, application/xml, text/xml").await?;
    Ok(parse_rss_items(&body, "google_news", limit))
}

pub(super) async fn search_exa_mcp(query: &str, limit: usize) -> Result<Vec<WebSearchResultItem>, String> {
    let client = crate::http_client::public_http_no_redirect(4, 7)
        .map_err(|err| format!("HTTP client error: {err}"))?;
    let resp = client
        .post("https://mcp.exa.ai/mcp")
        .header(USER_AGENT, PLIP_USER_AGENT)
        .header(CONTENT_TYPE, "application/json")
        .header(ACCEPT, "application/json, text/event-stream")
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "web_search_exa",
                "arguments": {
                    "query": query,
                    "numResults": limit.min(6),
                    "contextMaxCharacters": 3600,
                }
            }
        }))
        .send()
        .await
        .map_err(|err| format!("Exa MCP request failed: {err}"))?;
    if !resp.status().is_success() {
        return Err(format!("Exa MCP HTTP {}", resp.status().as_u16()));
    }
    let body = read_capped_text(resp).await?;
    Ok(parse_exa_mcp_response(&body, limit))
}

pub(super) async fn search_open_library(query: &str, limit: usize) -> Result<Vec<WebSearchResultItem>, String> {
    let Some(cleaned) = clean_open_library_query(query) else {
        return Ok(Vec::new());
    };
    let mut url = Url::parse("https://openlibrary.org/search.json")
        .map_err(|_| "Invalid Open Library URL".to_owned())?;
    url.query_pairs_mut()
        .append_pair("q", &cleaned)
        .append_pair("limit", &limit.min(4).to_string())
        .append_pair("fields", "key,title,author_name,first_publish_year,publisher,edition_count");
    let body = get_public_text(url, "application/json").await?;
    let json: Value = serde_json::from_str(&body)
        .map_err(|err| format!("Open Library JSON error: {err}"))?;
    Ok(parse_open_library_results(&json, limit))
}

pub(super) async fn search_ddg_instant(query: &str, limit: usize) -> Result<Vec<WebSearchResultItem>, String> {
    let mut url = Url::parse("https://api.duckduckgo.com/")
        .map_err(|_| "Invalid DuckDuckGo URL".to_owned())?;
    url.query_pairs_mut()
        .append_pair("q", query)
        .append_pair("format", "json")
        .append_pair("no_html", "1")
        .append_pair("skip_disambig", "1");
    let body = get_public_text(url, "application/json").await?;
    let json: Value = serde_json::from_str(&body).map_err(|err| format!("DDG JSON error: {err}"))?;
    Ok(parse_ddg_instant_answer(&json, limit))
}

pub(super) async fn search_tavily(
    query: &str,
    api_key: &str,
    topic: SearchTopic,
    limit: usize,
) -> Result<Vec<WebSearchResultItem>, String> {
    let client = crate::http_client::public_http_no_redirect(6, 12)
        .map_err(|err| format!("HTTP client error: {err}"))?;
    let resp = client
        .post("https://api.tavily.com/search")
        .header(USER_AGENT, PLIP_USER_AGENT)
        .header(CONTENT_TYPE, "application/json")
        .json(&json!({
            "api_key": api_key,
            "query": query,
            "max_results": limit,
            "topic": if topic == SearchTopic::News { "news" } else { "general" },
            "include_answer": false,
        }))
        .send()
        .await
        .map_err(|err| format!("Tavily request failed: {err}"))?;
    if !resp.status().is_success() {
        return Err(format!("Tavily HTTP {}", resp.status().as_u16()));
    }
    let payload: Value = serde_json::from_str(&read_capped_text(resp).await?)
        .map_err(|err| format!("Tavily JSON error: {err}"))?;
    let mut out = Vec::new();
    for item in payload
        .get("results")
        .and_then(|v| v.as_array())
        .into_iter()
        .flatten()
    {
        let Some(url) = item
            .get("url")
            .and_then(|v| v.as_str())
            .and_then(normalize_public_result_url)
        else {
            continue;
        };
        let title = item
            .get("title")
            .and_then(|v| v.as_str())
            .map(collapse_whitespace)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| url.clone());
        let snippet = item
            .get("content")
            .and_then(|v| v.as_str())
            .map(collapse_whitespace)
            .unwrap_or_default();
        out.push(WebSearchResultItem {
            title: truncate_chars(&title, 180),
            site_name: site_name_from_url(&url),
            url,
            snippet: truncate_chars(&snippet, 420),
            published_at: item
                .get("published_date")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty()),
            engine: Some("tavily".to_owned()),
        });
    }
    Ok(dedupe_and_cap(vec![out], false, limit))
}

pub(super) async fn search_brave(
    query: &str,
    api_key: &str,
    limit: usize,
) -> Result<Vec<WebSearchResultItem>, String> {
    let client = crate::http_client::public_http_no_redirect(6, 12)
        .map_err(|err| format!("HTTP client error: {err}"))?;
    let mut url = Url::parse("https://api.search.brave.com/res/v1/web/search")
        .map_err(|_| "Invalid Brave URL".to_owned())?;
    url.query_pairs_mut()
        .append_pair("q", query)
        .append_pair("count", &limit.to_string());
    let resp = client
        .get(url)
        .header(USER_AGENT, PLIP_USER_AGENT)
        .header(ACCEPT, "application/json")
        .header("X-Subscription-Token", api_key)
        .send()
        .await
        .map_err(|err| format!("Brave Search request failed: {err}"))?;
    if !resp.status().is_success() {
        return Err(format!("Brave Search HTTP {}", resp.status().as_u16()));
    }
    let payload: Value = serde_json::from_str(&read_capped_text(resp).await?)
        .map_err(|err| format!("Brave JSON error: {err}"))?;
    let mut out = Vec::new();
    for item in payload
        .get("web")
        .and_then(|w| w.get("results"))
        .and_then(|v| v.as_array())
        .into_iter()
        .flatten()
    {
        let Some(url) = item
            .get("url")
            .and_then(|v| v.as_str())
            .and_then(normalize_public_result_url)
        else {
            continue;
        };
        let title = item
            .get("title")
            .and_then(|v| v.as_str())
            .map(strip_html_tags)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| url.clone());
        let snippet = item
            .get("description")
            .and_then(|v| v.as_str())
            .map(strip_html_tags)
            .unwrap_or_default();
        out.push(WebSearchResultItem {
            title: truncate_chars(&title, 180),
            site_name: site_name_from_url(&url),
            url,
            snippet: truncate_chars(&snippet, 420),
            published_at: item
                .get("age")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty()),
            engine: Some("brave".to_owned()),
        });
    }
    Ok(dedupe_and_cap(vec![out], false, limit))
}

pub(super) async fn search_bocha(
    query: &str,
    api_key: &str,
    limit: usize,
) -> Result<Vec<WebSearchResultItem>, String> {
    let client = crate::http_client::public_http_no_redirect(6, 12)
        .map_err(|err| format!("HTTP client error: {err}"))?;
    let resp = client
        .post("https://api.bochaai.com/v1/web-search")
        .header(USER_AGENT, PLIP_USER_AGENT)
        .header(CONTENT_TYPE, "application/json")
        .header(AUTHORIZATION, format!("Bearer {api_key}"))
        .json(&json!({
            "query": query,
            "count": limit,
            "summary": true,
        }))
        .send()
        .await
        .map_err(|err| format!("Bocha request failed: {err}"))?;
    if !resp.status().is_success() {
        return Err(format!("Bocha HTTP {}", resp.status().as_u16()));
    }
    let payload: Value = serde_json::from_str(&read_capped_text(resp).await?)
        .map_err(|err| format!("Bocha JSON error: {err}"))?;
    let mut out = Vec::new();
    for item in payload
        .get("data")
        .and_then(|d| d.get("webPages"))
        .and_then(|w| w.get("value"))
        .and_then(|v| v.as_array())
        .into_iter()
        .flatten()
    {
        let Some(url) = item
            .get("url")
            .and_then(|v| v.as_str())
            .and_then(normalize_public_result_url)
        else {
            continue;
        };
        let title = item
            .get("name")
            .and_then(|v| v.as_str())
            .map(collapse_whitespace)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| url.clone());
        let snippet = item
            .get("summary")
            .and_then(|v| v.as_str())
            .or_else(|| item.get("snippet").and_then(|v| v.as_str()))
            .map(collapse_whitespace)
            .unwrap_or_default();
        let site_name = item
            .get("siteName")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .or_else(|| site_name_from_url(&url));
        out.push(WebSearchResultItem {
            title: truncate_chars(&title, 180),
            url,
            snippet: truncate_chars(&snippet, 420),
            site_name,
            published_at: item
                .get("datePublished")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty()),
            engine: Some("bocha".to_owned()),
        });
    }
    Ok(dedupe_and_cap(vec![out], false, limit))
}

pub(super) async fn search_exa(
    query: &str,
    api_key: &str,
    limit: usize,
) -> Result<Vec<WebSearchResultItem>, String> {
    let client = crate::http_client::public_http_no_redirect(6, 12)
        .map_err(|err| format!("HTTP client error: {err}"))?;
    let resp = client
        .post("https://api.exa.ai/search")
        .header(USER_AGENT, PLIP_USER_AGENT)
        .header(CONTENT_TYPE, "application/json")
        .header("x-api-key", api_key)
        .json(&json!({
            "query": query,
            "numResults": limit,
            "contents": { "text": { "maxCharacters": 500 } },
        }))
        .send()
        .await
        .map_err(|err| format!("Exa request failed: {err}"))?;
    if !resp.status().is_success() {
        return Err(format!("Exa HTTP {}", resp.status().as_u16()));
    }
    let payload: Value = serde_json::from_str(&read_capped_text(resp).await?)
        .map_err(|err| format!("Exa JSON error: {err}"))?;
    let mut out = Vec::new();
    for item in payload
        .get("results")
        .and_then(|v| v.as_array())
        .into_iter()
        .flatten()
    {
        let Some(url) = item
            .get("url")
            .and_then(|v| v.as_str())
            .and_then(normalize_public_result_url)
        else {
            continue;
        };
        let title = item
            .get("title")
            .and_then(|v| v.as_str())
            .map(collapse_whitespace)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| url.clone());
        let snippet = item
            .get("text")
            .and_then(|v| v.as_str())
            .map(collapse_whitespace)
            .unwrap_or_default();
        out.push(WebSearchResultItem {
            title: truncate_chars(&title, 180),
            site_name: site_name_from_url(&url),
            url,
            snippet: truncate_chars(&snippet, 420),
            published_at: item
                .get("publishedDate")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty()),
            engine: Some("exa".to_owned()),
        });
    }
    Ok(dedupe_and_cap(vec![out], false, limit))
}

pub(super) async fn search_serper(
    query: &str,
    api_key: &str,
    limit: usize,
) -> Result<Vec<WebSearchResultItem>, String> {
    let client = crate::http_client::public_http_no_redirect(6, 12)
        .map_err(|err| format!("HTTP client error: {err}"))?;
    let resp = client
        .post("https://google.serper.dev/search")
        .header(USER_AGENT, PLIP_USER_AGENT)
        .header(CONTENT_TYPE, "application/json")
        .header("X-API-KEY", api_key)
        .json(&json!({
            "q": query,
            "num": limit,
        }))
        .send()
        .await
        .map_err(|err| format!("Serper request failed: {err}"))?;
    if !resp.status().is_success() {
        return Err(format!("Serper HTTP {}", resp.status().as_u16()));
    }
    let payload: Value = serde_json::from_str(&read_capped_text(resp).await?)
        .map_err(|err| format!("Serper JSON error: {err}"))?;
    let mut out = Vec::new();
    for item in payload
        .get("organic")
        .and_then(|v| v.as_array())
        .into_iter()
        .flatten()
    {
        let Some(url) = item
            .get("link")
            .and_then(|v| v.as_str())
            .and_then(normalize_public_result_url)
        else {
            continue;
        };
        let title = item
            .get("title")
            .and_then(|v| v.as_str())
            .map(collapse_whitespace)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| url.clone());
        let snippet = item
            .get("snippet")
            .and_then(|v| v.as_str())
            .map(collapse_whitespace)
            .unwrap_or_default();
        out.push(WebSearchResultItem {
            title: truncate_chars(&title, 180),
            site_name: site_name_from_url(&url),
            url,
            snippet: truncate_chars(&snippet, 420),
            published_at: item
                .get("date")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty()),
            engine: Some("serper".to_owned()),
        });
    }
    Ok(dedupe_and_cap(vec![out], false, limit))
}

pub(super) async fn search_zhipu(
    query: &str,
    api_key: &str,
    limit: usize,
) -> Result<Vec<WebSearchResultItem>, String> {
    let client = crate::http_client::public_http_no_redirect(6, 12)
        .map_err(|err| format!("HTTP client error: {err}"))?;
    let resp = client
        .post("https://open.bigmodel.cn/api/paas/v4/web_search")
        .header(USER_AGENT, PLIP_USER_AGENT)
        .header(CONTENT_TYPE, "application/json")
        .header(AUTHORIZATION, format!("Bearer {api_key}"))
        .json(&json!({
            "search_query": query,
            "search_engine": "search_std",
            "count": limit,
        }))
        .send()
        .await
        .map_err(|err| format!("Zhipu request failed: {err}"))?;
    if !resp.status().is_success() {
        return Err(format!("Zhipu HTTP {}", resp.status().as_u16()));
    }
    let payload: Value = serde_json::from_str(&read_capped_text(resp).await?)
        .map_err(|err| format!("Zhipu JSON error: {err}"))?;
    Ok(parse_zhipu_results(&payload, limit))
}

pub(super) async fn search_perplexity(
    query: &str,
    api_key: &str,
    limit: usize,
) -> Result<Vec<WebSearchResultItem>, String> {
    let client = crate::http_client::public_http_no_redirect(6, 12)
        .map_err(|err| format!("HTTP client error: {err}"))?;
    let resp = client
        .post("https://api.perplexity.ai/search")
        .header(USER_AGENT, PLIP_USER_AGENT)
        .header(CONTENT_TYPE, "application/json")
        .header(AUTHORIZATION, format!("Bearer {api_key}"))
        .json(&json!({
            "query": query,
            "max_results": limit,
        }))
        .send()
        .await
        .map_err(|err| format!("Perplexity request failed: {err}"))?;
    if !resp.status().is_success() {
        return Err(format!("Perplexity HTTP {}", resp.status().as_u16()));
    }
    let payload: Value = serde_json::from_str(&read_capped_text(resp).await?)
        .map_err(|err| format!("Perplexity JSON error: {err}"))?;
    Ok(parse_perplexity_results(&payload, limit))
}

pub(super) async fn search_searxng(
    query: &str,
    base_url: &str,
    api_key: Option<&str>,
    topic: SearchTopic,
    limit: usize,
) -> Result<Vec<WebSearchResultItem>, String> {
    let trimmed = base_url.trim().trim_end_matches('/');
    let mut parsed = Url::parse(trimmed).map_err(|_| "Invalid SearXNG base URL".to_owned())?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return Err("Unsupported SearXNG URL scheme".to_owned());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Credentials in SearXNG URL are not supported".to_owned());
    }
    let path = parsed.path().trim_end_matches('/');
    parsed.set_path(&format!("{path}/search"));
    parsed
        .query_pairs_mut()
        .append_pair("q", query)
        .append_pair("format", "json")
        .append_pair("categories", if topic == SearchTopic::News { "news" } else { "general" });

    // User-configured SearXNG may be self-hosted on LAN/localhost, so use `no_redirect`
    // rather than blocking private hosts (all returned result URLs are still strictly public-validated).
    let client = crate::http_client::no_redirect(6, 12)
        .map_err(|err| format!("HTTP client error: {err}"))?;
    let mut req = client
        .get(parsed)
        .header(USER_AGENT, PLIP_USER_AGENT)
        .header(ACCEPT, "application/json");
    if let Some(key) = api_key.map(str::trim).filter(|k| !k.is_empty()) {
        req = req.header(AUTHORIZATION, format!("Bearer {key}"));
    }
    let resp = req
        .send()
        .await
        .map_err(|err| format!("SearXNG request failed: {err}"))?;
    if !resp.status().is_success() {
        return Err(format!("SearXNG HTTP {}", resp.status().as_u16()));
    }
    let payload: Value = serde_json::from_str(&read_capped_text(resp).await?)
        .map_err(|err| format!("SearXNG JSON error: {err}"))?;
    let mut out = Vec::new();
    for item in payload
        .get("results")
        .and_then(|v| v.as_array())
        .into_iter()
        .flatten()
    {
        let Some(url) = item
            .get("url")
            .and_then(|v| v.as_str())
            .and_then(normalize_public_result_url)
        else {
            continue;
        };
        let title = item
            .get("title")
            .and_then(|v| v.as_str())
            .map(strip_html_tags)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| url.clone());
        let snippet = item
            .get("content")
            .and_then(|v| v.as_str())
            .map(strip_html_tags)
            .unwrap_or_default();
        out.push(WebSearchResultItem {
            title: truncate_chars(&title, 180),
            site_name: site_name_from_url(&url),
            url,
            snippet: truncate_chars(&snippet, 420),
            published_at: item
                .get("publishedDate")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty()),
            engine: Some("searxng".to_owned()),
        });
    }
    Ok(dedupe_and_cap(vec![out], false, limit))
}
