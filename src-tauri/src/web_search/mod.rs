mod parsers;
mod providers;
#[cfg(test)]
mod tests;

pub(crate) use parsers::*;
use providers::*;

use serde::{Deserialize, Serialize};
use std::collections::HashSet;

pub(super) const PLIP_USER_AGENT: &str = "Plip/1.0 (+https://plip.ycheung.cn)";
pub(super) const MAX_RESPONSE_BYTES: usize = 512 * 1024;
const MAX_QUERY_CHARS: usize = 400;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebSearchRequest {
    pub query: String,
    #[serde(default)]
    pub max_results: Option<usize>,
    #[serde(default)]
    pub topic: Option<String>,
    #[serde(default)]
    pub language: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub base_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WebSearchResultItem {
    pub title: String,
    pub url: String,
    pub snippet: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub site_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub published_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub engine: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebSearchResponse {
    pub query: String,
    pub provider: String,
    pub results: Vec<WebSearchResultItem>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum SearchTopic {
    General,
    News,
    Encyclopedia,
}

impl SearchTopic {
    fn from_opt(raw: Option<&str>) -> Self {
        match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
            Some("news") => Self::News,
            Some("encyclopedia") => Self::Encyclopedia,
            _ => Self::General,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum SearchLang {
    Zh,
    Ja,
    En,
}

fn detect_search_lang(query: &str, hint: Option<&str>) -> SearchLang {
    match hint.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("zh") | Some("zh-cn") | Some("zh-tw") => return SearchLang::Zh,
        Some("ja") | Some("jp") => return SearchLang::Ja,
        Some("en") => return SearchLang::En,
        _ => {}
    }
    let mut has_kana = false;
    let mut has_cjk = false;
    for ch in query.chars() {
        let cp = ch as u32;
        if (0x3040..=0x30ff).contains(&cp) {
            has_kana = true;
            break;
        }
        if (0x4e00..=0x9fff).contains(&cp) || (0x3400..=0x4dbf).contains(&cp) {
            has_cjk = true;
        }
    }
    if has_kana {
        SearchLang::Ja
    } else if has_cjk {
        SearchLang::Zh
    } else {
        SearchLang::En
    }
}


pub(super) fn dedupe_and_cap(
    buckets: Vec<Vec<WebSearchResultItem>>,
    interleave: bool,
    limit: usize,
) -> Vec<WebSearchResultItem> {
    let mut out = Vec::new();
    let mut seen_urls = HashSet::new();
    let mut seen_news_titles = HashSet::new();

    let mut try_push = |item: WebSearchResultItem| -> bool {
        if out.len() >= limit {
            return true;
        }
        let url_key = canonical_dedupe_key(&item.url);
        if seen_urls.contains(&url_key) {
            return false;
        }
        let is_news_engine = matches!(item.engine.as_deref(), Some("bing_news" | "google_news"));
        let title_key = item.title.to_ascii_lowercase();
        if is_news_engine && seen_news_titles.contains(&title_key) {
            return false;
        }
        seen_urls.insert(url_key);
        if is_news_engine {
            seen_news_titles.insert(title_key);
        }
        out.push(item);
        out.len() >= limit
    };

    if interleave {
        let max_len = buckets.iter().map(|b| b.len()).max().unwrap_or(0);
        'outer: for idx in 0..max_len {
            for bucket in &buckets {
                if let Some(item) = bucket.get(idx) {
                    if try_push(item.clone()) {
                        break 'outer;
                    }
                }
            }
        }
    } else {
        'flat: for bucket in buckets {
            for item in bucket {
                if try_push(item) {
                    break 'flat;
                }
            }
        }
    }

    out
}

async fn search_auto(
    query: &str,
    topic: SearchTopic,
    lang: SearchLang,
    limit: usize,
) -> WebSearchResponse {
    let wiki_lang = match lang {
        SearchLang::Zh => "zh",
        SearchLang::Ja => "ja",
        SearchLang::En => "en",
    };
    let book_like = is_book_like_query(query);
    let run_open_library = book_like || topic == SearchTopic::Encyclopedia;

    let (exa_res, wiki_res, baike_res, bing_res, openlib_res, ddg_res) = tokio::join!(
        search_exa_mcp(query, limit.min(6)),
        search_wikipedia(query, wiki_lang, limit),
        async {
            if lang == SearchLang::Zh {
                search_baike(query).await
            } else {
                Ok(Vec::new())
            }
        },
        search_bing_news_rss(query, limit),
        async {
            if run_open_library {
                search_open_library(query, 3).await
            } else {
                Ok(Vec::new())
            }
        },
        search_ddg_instant(query, 3),
    );

    let mut warnings = Vec::new();
    let mut unwrap_or_warn = |label: &str, res: Result<Vec<WebSearchResultItem>, String>| -> Vec<WebSearchResultItem> {
        match res {
            Ok(items) => items,
            Err(err) => {
                warnings.push(format!("{label}: {err}"));
                Vec::new()
            }
        }
    };

    // Exa keyless MCP is an opportunistic tier-1 accelerator: degrade silently if unavailable.
    let (exa, exa_err) = match exa_res {
        Ok(items) => (items, None),
        Err(err) => (Vec::new(), Some(err)),
    };
    let wiki = unwrap_or_warn("wikipedia", wiki_res);
    let baike = unwrap_or_warn("baidu_baike", baike_res);
    let bing = unwrap_or_warn("bing_news", bing_res);
    let openlib = unwrap_or_warn("open_library", openlib_res);
    let ddg = unwrap_or_warn("duckduckgo", ddg_res);

    // Google News RSS URLs are opaque redirect tokens that cannot be directly fetched,
    // so only fall back to it when primary sources lack coverage.
    let need_gnews = (topic == SearchTopic::News && bing.len() < 3)
        || (exa.is_empty() && bing.len() < 2);
    let gnews = if need_gnews {
        unwrap_or_warn("google_news", search_google_news_rss(query, lang, limit).await)
    } else {
        Vec::new()
    };

    let split_top = |mut v: Vec<WebSearchResultItem>, n: usize| -> (Vec<WebSearchResultItem>, Vec<WebSearchResultItem>) {
        let rest = if v.len() > n { v.split_off(n) } else { Vec::new() };
        (v, rest)
    };

    let (exa_top, exa_rest) = split_top(exa, 3);
    let (openlib_top, openlib_rest) = split_top(openlib, 2);
    let (wiki_top, wiki_rest) = split_top(wiki, if topic == SearchTopic::Encyclopedia { 2 } else { 1 });
    let (bing_top, bing_rest) = split_top(bing, if topic == SearchTopic::News { 3 } else { 1 });

    let results = match topic {
        SearchTopic::News => dedupe_and_cap(
            vec![bing_top, exa_top, bing_rest, exa_rest, gnews, wiki_top, baike, ddg],
            false,
            limit,
        ),
        SearchTopic::Encyclopedia => dedupe_and_cap(
            vec![wiki_top, baike, openlib_top, exa_top, ddg, wiki_rest, openlib_rest, exa_rest, bing_top, gnews],
            false,
            limit,
        ),
        SearchTopic::General if book_like => dedupe_and_cap(
            vec![exa_top, openlib_top, wiki_top, bing_top, exa_rest, openlib_rest, wiki_rest, bing_rest, baike, ddg, gnews],
            false,
            limit,
        ),
        SearchTopic::General => dedupe_and_cap(
            vec![exa_top, bing_top, wiki_top, baike, exa_rest, bing_rest, wiki_rest, ddg, gnews],
            false,
            limit,
        ),
    };

    if results.is_empty() {
        if let Some(err) = exa_err {
            warnings.push(format!("exa_mcp: {err}"));
        }
    }

    WebSearchResponse {
        query: query.to_owned(),
        provider: "auto".to_owned(),
        results,
        warnings,
    }
}


#[tauri::command]
pub async fn web_search(request: WebSearchRequest) -> Result<WebSearchResponse, String> {
    let query = collapse_whitespace(&request.query);
    if query.is_empty() {
        return Err("Search query cannot be empty".to_owned());
    }
    let query = truncate_chars(&query, MAX_QUERY_CHARS);
    let limit = request.max_results.unwrap_or(5).clamp(1, 10);
    let topic = SearchTopic::from_opt(request.topic.as_deref());
    let lang = detect_search_lang(&query, request.language.as_deref());
    let provider = request
        .provider
        .as_deref()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "auto".to_owned());
    let api_key = request
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|k| !k.is_empty());

    match provider.as_str() {
        "tavily" => {
            let key = api_key.ok_or_else(|| "Tavily API key is required".to_owned())?;
            let results = search_tavily(&query, key, topic, limit).await?;
            Ok(WebSearchResponse { query, provider, results, warnings: Vec::new() })
        }
        "brave" => {
            let key = api_key.ok_or_else(|| "Brave Search API key is required".to_owned())?;
            let results = search_brave(&query, key, limit).await?;
            Ok(WebSearchResponse { query, provider, results, warnings: Vec::new() })
        }
        "bocha" => {
            let key = api_key.ok_or_else(|| "Bocha API key is required".to_owned())?;
            let results = search_bocha(&query, key, limit).await?;
            Ok(WebSearchResponse { query, provider, results, warnings: Vec::new() })
        }
        "zhipu" => {
            let key = api_key.ok_or_else(|| "Zhipu API key is required".to_owned())?;
            let results = search_zhipu(&query, key, limit).await?;
            Ok(WebSearchResponse { query, provider, results, warnings: Vec::new() })
        }
        "perplexity" => {
            let key = api_key.ok_or_else(|| "Perplexity API key is required".to_owned())?;
            let results = search_perplexity(&query, key, limit).await?;
            Ok(WebSearchResponse { query, provider, results, warnings: Vec::new() })
        }
        "exa" => {
            let key = api_key.ok_or_else(|| "Exa API key is required".to_owned())?;
            let results = search_exa(&query, key, limit).await?;
            Ok(WebSearchResponse { query, provider, results, warnings: Vec::new() })
        }
        "serper" => {
            let key = api_key.ok_or_else(|| "Serper API key is required".to_owned())?;
            let results = search_serper(&query, key, limit).await?;
            Ok(WebSearchResponse { query, provider, results, warnings: Vec::new() })
        }
        "searxng" => {
            let base = request
                .base_url
                .as_deref()
                .map(str::trim)
                .filter(|b| !b.is_empty())
                .ok_or_else(|| "SearXNG base URL is required".to_owned())?;
            let results = search_searxng(&query, base, api_key, topic, limit).await?;
            Ok(WebSearchResponse { query, provider, results, warnings: Vec::new() })
        }
        "auto" | "native" => Ok(search_auto(&query, topic, lang, limit).await),
        other => Err(format!("Unsupported web search provider: {other}")),
    }
}
