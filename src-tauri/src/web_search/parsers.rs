use super::{dedupe_and_cap, WebSearchResultItem};
use reqwest::Url;
use serde_json::Value;

pub(super) fn collapse_whitespace(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_space = true;
    for ch in raw.chars() {
        if ch.is_whitespace() {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(ch);
            prev_space = false;
        }
    }
    if out.ends_with(' ') {
        out.pop();
    }
    out
}

pub(super) fn truncate_chars(text: &str, max_chars: usize) -> String {
    let mut iter = text.chars();
    let collected: String = iter.by_ref().take(max_chars).collect();
    if iter.next().is_some() {
        format!("{collected}…")
    } else {
        collected
    }
}

pub(crate) fn decode_html_entities(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'&' {
            if let Some(semi_rel) = input[i..].find(';') {
                if semi_rel <= 12 {
                    let entity = &input[i + 1..i + semi_rel];
                    let decoded = match entity {
                        "amp" => Some("&".to_owned()),
                        "lt" => Some("<".to_owned()),
                        "gt" => Some(">".to_owned()),
                        "quot" => Some("\"".to_owned()),
                        "apos" | "#39" | "#x27" => Some("'".to_owned()),
                        "nbsp" | "#160" => Some(" ".to_owned()),
                        _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                            u32::from_str_radix(&entity[2..], 16)
                                .ok()
                                .and_then(char::from_u32)
                                .map(|c| c.to_string())
                        }
                        _ if entity.starts_with('#') => entity[1..]
                            .parse::<u32>()
                            .ok()
                            .and_then(char::from_u32)
                            .map(|c| c.to_string()),
                        _ => None,
                    };
                    if let Some(rep) = decoded {
                        out.push_str(&rep);
                        i += semi_rel + 1;
                        continue;
                    }
                }
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

pub(crate) fn strip_html_tags(input: &str) -> String {
    let decoded_once = if input.contains("&lt;") {
        decode_html_entities(input)
    } else {
        input.to_owned()
    };
    let mut plain = String::with_capacity(decoded_once.len());
    let mut tag_buf = String::new();
    let mut in_tag = false;
    for ch in decoded_once.chars() {
        match ch {
            '<' => {
                in_tag = true;
                tag_buf.clear();
            }
            '>' => {
                in_tag = false;
                let tag_name = tag_buf
                    .trim_start_matches('/')
                    .split_whitespace()
                    .next()
                    .unwrap_or("")
                    .to_ascii_lowercase();
                if matches!(
                    tag_name.as_str(),
                    "br" | "p" | "div" | "li" | "tr" | "td" | "th" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6"
                ) {
                    plain.push(' ');
                }
            }
            _ if in_tag => tag_buf.push(ch),
            _ => plain.push(ch),
        }
    }
    collapse_whitespace(&decode_html_entities(&plain))
}

pub(super) fn site_name_from_url(raw: &str) -> Option<String> {
    Url::parse(raw)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.trim_start_matches("www.").to_owned()))
}

pub(crate) fn normalize_public_result_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let decoded = decode_html_entities(trimmed);
    let url = crate::webpage::validate_public_http_url(&decoded).ok()?;
    Some(url.to_string())
}

fn unwrap_bing_news_link(raw_link: &str) -> String {
    let decoded = decode_html_entities(raw_link.trim());
    if let Ok(parsed) = Url::parse(&decoded) {
        if parsed
            .host_str()
            .is_some_and(|h| h.ends_with("bing.com") && parsed.path().contains("apiclick.aspx"))
        {
            for (k, v) in parsed.query_pairs() {
                if k == "url" && (v.starts_with("http://") || v.starts_with("https://")) {
                    return v.into_owned();
                }
            }
        }
    }
    decoded
}

pub(super) fn canonical_dedupe_key(raw: &str) -> String {
    let Ok(mut parsed) = Url::parse(raw) else {
        return raw.to_ascii_lowercase();
    };
    parsed.set_fragment(None);
    let kept_pairs: Vec<(String, String)> = parsed
        .query_pairs()
        .filter(|(k, _)| {
            let lower = k.to_ascii_lowercase();
            !lower.starts_with("utm_") && lower != "fbclid" && lower != "gclid"
        })
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    if kept_pairs.is_empty() {
        parsed.set_query(None);
    } else {
        let mut qp = parsed.query_pairs_mut();
        qp.clear();
        for (k, v) in kept_pairs {
            qp.append_pair(&k, &v);
        }
    }
    parsed.to_string().trim_end_matches('/').to_ascii_lowercase()
}

fn extract_xml_tag(block: &str, tag_names: &[&str]) -> Option<String> {
    let lower = block.to_ascii_lowercase();
    for tag in tag_names {
        let tag_lower = tag.to_ascii_lowercase();
        let open_prefix = format!("<{tag_lower}");
        let mut search_from = 0;
        while let Some(rel) = lower[search_from..].find(&open_prefix) {
            let start = search_from + rel;
            let after_name = start + open_prefix.len();
            let boundary = lower.as_bytes().get(after_name).copied();
            if !matches!(boundary, Some(b'>' | b' ' | b'\t' | b'\r' | b'\n' | b'/')) {
                search_from = after_name;
                continue;
            }
            let Some(gt_rel) = lower[after_name..].find('>') else {
                break;
            };
            let content_start = after_name + gt_rel + 1;
            if lower[after_name..content_start].trim_end().ends_with("/>") {
                search_from = content_start;
                continue;
            }
            let close_tag = format!("</{tag_lower}>");
            if let Some(close_rel) = lower[content_start..].find(&close_tag) {
                let raw = block[content_start..content_start + close_rel].trim();
                let unwrapped = raw
                    .strip_prefix("<![CDATA[")
                    .and_then(|s| s.strip_suffix("]]>"))
                    .unwrap_or(raw);
                return Some(unwrapped.to_owned());
            }
            break;
        }
    }
    None
}

pub(crate) fn parse_rss_items(xml: &str, engine: &str, max_items: usize) -> Vec<WebSearchResultItem> {
    let mut results = Vec::new();
    let lower = xml.to_ascii_lowercase();
    let mut pos = 0;
    while results.len() < max_items {
        let Some(item_rel) = lower[pos..].find("<item") else {
            break;
        };
        let item_start = pos + item_rel;
        let Some(end_rel) = lower[item_start..].find("</item>") else {
            break;
        };
        let block = &xml[item_start..item_start + end_rel + 7];
        pos = item_start + end_rel + 7;

        let raw_title = extract_xml_tag(block, &["title"]).unwrap_or_default();
        let raw_link = extract_xml_tag(block, &["link"]).unwrap_or_default();
        let raw_desc = extract_xml_tag(block, &["description"]).unwrap_or_default();
        let raw_pub = extract_xml_tag(block, &["pubDate"]);
        let raw_source = extract_xml_tag(block, &["news:source", "source"]);

        let title = strip_html_tags(&raw_title);
        let unwrapped_link = unwrap_bing_news_link(&raw_link);
        let Some(url) = normalize_public_result_url(&unwrapped_link) else {
            continue;
        };
        if title.is_empty() {
            continue;
        }
        let mut snippet = strip_html_tags(&raw_desc);
        if snippet == title {
            snippet.clear();
        }
        let site_name = raw_source
            .map(|s| strip_html_tags(&s))
            .filter(|s| !s.is_empty())
            .or_else(|| site_name_from_url(&url));

        results.push(WebSearchResultItem {
            title: truncate_chars(&title, 180),
            url,
            snippet: truncate_chars(&snippet, 360),
            site_name,
            published_at: raw_pub.map(|s| collapse_whitespace(&s)).filter(|s| !s.is_empty()),
            engine: Some(engine.to_owned()),
        });
    }
    results
}

pub(crate) fn parse_wikipedia_results(
    payload: &Value,
    lang: &str,
    max_items: usize,
) -> Vec<WebSearchResultItem> {
    let mut out = Vec::new();
    let Some(items) = payload
        .get("query")
        .and_then(|q| q.get("search"))
        .and_then(|s| s.as_array())
    else {
        return out;
    };

    for item in items.iter().take(max_items) {
        let Some(title) = item.get("title").and_then(|v| v.as_str()).map(str::trim) else {
            continue;
        };
        if title.is_empty() {
            continue;
        }
        let slug = title.replace(' ', "_");
        let encoded_slug: String =
            percent_encoding::utf8_percent_encode(&slug, percent_encoding::NON_ALPHANUMERIC)
                .to_string();
        let url = format!("https://{lang}.wikipedia.org/wiki/{encoded_slug}");
        let snippet = item
            .get("snippet")
            .and_then(|v| v.as_str())
            .map(strip_html_tags)
            .unwrap_or_default();
        let published_at = item
            .get("timestamp")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());

        out.push(WebSearchResultItem {
            title: truncate_chars(title, 180),
            url,
            snippet: truncate_chars(&snippet, 360),
            site_name: Some(format!("{lang}.wikipedia.org")),
            published_at,
            engine: Some("wikipedia".to_owned()),
        });
    }
    out
}

pub(crate) fn parse_baike_result(payload: &Value) -> Option<WebSearchResultItem> {
    let title = payload.get("title").and_then(|v| v.as_str())?.trim();
    if title.is_empty() {
        return None;
    }
    let raw_url = payload
        .get("url")
        .and_then(|v| v.as_str())
        .or_else(|| payload.get("wapUrl").and_then(|v| v.as_str()))?;
    let url = normalize_public_result_url(raw_url)?;
    let abstract_text = payload
        .get("abstract")
        .and_then(|v| v.as_str())
        .map(strip_html_tags)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            payload
                .get("desc")
                .and_then(|v| v.as_str())
                .map(strip_html_tags)
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_default();

    Some(WebSearchResultItem {
        title: truncate_chars(title, 180),
        url,
        snippet: truncate_chars(&abstract_text, 420),
        site_name: Some("baike.baidu.com".to_owned()),
        published_at: None,
        engine: Some("baidu_baike".to_owned()),
    })
}

pub(crate) fn parse_ddg_instant_answer(payload: &Value, max_items: usize) -> Vec<WebSearchResultItem> {
    let mut out = Vec::new();
    let heading = payload
        .get("Heading")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");
    let abstract_text = payload
        .get("AbstractText")
        .and_then(|v| v.as_str())
        .map(strip_html_tags)
        .unwrap_or_default();
    let abstract_url = payload
        .get("AbstractURL")
        .and_then(|v| v.as_str())
        .and_then(normalize_public_result_url);
    if let Some(url) = abstract_url {
        if !abstract_text.is_empty() {
            out.push(WebSearchResultItem {
                title: truncate_chars(if heading.is_empty() { &url } else { heading }, 180),
                site_name: site_name_from_url(&url),
                url,
                snippet: truncate_chars(&abstract_text, 400),
                published_at: None,
                engine: Some("duckduckgo".to_owned()),
            });
        }
    }

    if let Some(topics) = payload.get("RelatedTopics").and_then(|v| v.as_array()) {
        for topic in topics {
            if out.len() >= max_items {
                break;
            }
            if let Some(nested) = topic.get("Topics").and_then(|v| v.as_array()) {
                for sub in nested {
                    if out.len() >= max_items {
                        break;
                    }
                    push_ddg_topic(&mut out, sub);
                }
            } else {
                push_ddg_topic(&mut out, topic);
            }
        }
    }

    out
}

fn push_ddg_topic(out: &mut Vec<WebSearchResultItem>, topic: &Value) {
    let Some(first_url) = topic
        .get("FirstURL")
        .and_then(|v| v.as_str())
        .and_then(normalize_public_result_url)
    else {
        return;
    };
    let text = topic
        .get("Text")
        .and_then(|v| v.as_str())
        .map(strip_html_tags)
        .unwrap_or_default();
    if text.is_empty() {
        return;
    }
    let (title, snippet) = match text.split_once(" - ") {
        Some((head, rest)) if !head.trim().is_empty() => (head.trim().to_owned(), rest.trim().to_owned()),
        _ => (truncate_chars(&text, 80), text),
    };
    out.push(WebSearchResultItem {
        title: truncate_chars(&title, 180),
        site_name: site_name_from_url(&first_url),
        url: first_url,
        snippet: truncate_chars(&snippet, 340),
        published_at: None,
        engine: Some("duckduckgo".to_owned()),
    });
}

pub(super) fn is_book_like_query(query: &str) -> bool {
    let lower = query.to_ascii_lowercase();
    const CJK_KEYWORDS: &[&str] = &[
        "书", "图书", "书籍", "书单", "推荐", "作者", "出版", "译本", "译者", "原著",
        "小说", "传记", "名著", "经典", "阅读", "导读", "本棚", "書籍", "著者", "小説",
    ];
    if CJK_KEYWORDS.iter().any(|kw| query.contains(kw)) {
        return true;
    }
    const ASCII_TOKENS: &[&str] = &[
        "book", "books", "author", "novel", "edition", "publisher", "isbn",
        "oreilly", "o'reilly", "manning", "textbook", "handbook", "biography",
    ];
    for word in lower.split(|c: char| !c.is_ascii_alphanumeric() && c != '\'') {
        if ASCII_TOKENS.contains(&word) {
            return true;
        }
    }
    lower.contains("reading list")
}

fn clean_exa_highlight(raw: &str) -> String {
    let mut cleaned = String::with_capacity(raw.len());
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed == "..." || trimmed == "---" {
            continue;
        }
        let no_bullet = trimmed
            .trim_start_matches(['-', '*', '•', '#'])
            .trim();
        let no_heading = no_bullet.trim_start_matches('#').trim();
        if no_heading.is_empty() || no_heading == "..." {
            continue;
        }
        if !cleaned.is_empty() {
            cleaned.push(' ');
        }
        cleaned.push_str(no_heading);
        if cleaned.len() >= 1200 {
            break;
        }
    }
    collapse_whitespace(&cleaned)
}

fn is_na_placeholder(val: &str) -> bool {
    let trimmed = val.trim();
    trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("n/a")
        || trimmed.eq_ignore_ascii_case("none")
        || trimmed.eq_ignore_ascii_case("null")
        || trimmed.eq_ignore_ascii_case("unknown")
}

pub(crate) fn parse_exa_mcp_response(raw_body: &str, max_items: usize) -> Vec<WebSearchResultItem> {
    let mut json_payload: Option<Value> = None;
    for line in raw_body.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("data:") {
            let candidate = rest.trim();
            if candidate.starts_with('{') {
                if let Ok(val) = serde_json::from_str::<Value>(candidate) {
                    json_payload = Some(val);
                }
            }
        }
    }
    let payload = match json_payload.or_else(|| serde_json::from_str::<Value>(raw_body.trim()).ok()) {
        Some(v) => v,
        None => return Vec::new(),
    };

    if payload.get("error").is_some_and(|e| !e.is_null()) {
        return Vec::new();
    }
    let Some(result) = payload.get("result") else {
        return Vec::new();
    };
    if result.get("isError").and_then(|v| v.as_bool()) == Some(true) {
        return Vec::new();
    }
    if result
        .get("_meta")
        .and_then(|m| m.get("ai.exa/rateLimited"))
        .and_then(|v| v.as_bool())
        == Some(true)
    {
        return Vec::new();
    }

    let mut combined_text = String::new();
    if let Some(content) = result.get("content").and_then(|c| c.as_array()) {
        for item in content {
            if item.get("type").and_then(|v| v.as_str()) == Some("text") {
                if let Some(t) = item.get("text").and_then(|v| v.as_str()) {
                    if !combined_text.is_empty() {
                        combined_text.push_str("\n\n---\n\n");
                    }
                    combined_text.push_str(t);
                }
            }
        }
    }
    if combined_text.trim().is_empty() {
        return Vec::new();
    }

    let lines: Vec<&str> = combined_text.lines().collect();
    let mut entry_starts = Vec::new();
    for (idx, line) in lines.iter().enumerate() {
        let trimmed = line.trim();
        if trimmed.starts_with("Title:") {
            let has_url_nearby = lines
                .iter()
                .skip(idx + 1)
                .take(4)
                .any(|next| {
                    let nt = next.trim();
                    nt.starts_with("URL: http://")
                        || nt.starts_with("URL: https://")
                        || nt.starts_with("URL:http://")
                        || nt.starts_with("URL:https://")
                });
            if has_url_nearby {
                entry_starts.push(idx);
            }
        }
    }

    let mut out = Vec::new();
    for (pos, &start_idx) in entry_starts.iter().enumerate() {
        if out.len() >= max_items {
            break;
        }
        let end_idx = entry_starts.get(pos + 1).copied().unwrap_or(lines.len());
        let mut title = String::new();
        let mut raw_url = String::new();
        let mut published_at: Option<String> = None;
        let mut author: Option<String> = None;
        let mut body_start = end_idx;

        for (offset, line) in lines[start_idx..end_idx].iter().enumerate() {
            let trimmed = line.trim();
            if let Some(val) = trimmed.strip_prefix("Title:") {
                if title.is_empty() {
                    title = collapse_whitespace(val);
                }
            } else if let Some(val) = trimmed.strip_prefix("URL:") {
                if raw_url.is_empty() {
                    raw_url = val.trim().to_owned();
                }
            } else if let Some(val) = trimmed
                .strip_prefix("Published Date:")
                .or_else(|| trimmed.strip_prefix("Published:"))
            {
                let v = collapse_whitespace(val);
                if !is_na_placeholder(&v) {
                    published_at = Some(v);
                }
            } else if let Some(val) = trimmed.strip_prefix("Author:") {
                let v = collapse_whitespace(val);
                if !is_na_placeholder(&v) {
                    author = Some(v);
                }
            } else if trimmed.starts_with("Highlights:") || trimmed.starts_with("Text:") {
                body_start = start_idx + offset;
                break;
            }
        }

        let Some(url) = normalize_public_result_url(&raw_url) else {
            continue;
        };
        if title.is_empty() {
            title = url.clone();
        }

        let mut snippet_body = if body_start < end_idx {
            let first = lines[body_start]
                .trim()
                .strip_prefix("Highlights:")
                .or_else(|| lines[body_start].trim().strip_prefix("Text:"))
                .unwrap_or("");
            let mut raw_body = String::from(first);
            for line in &lines[body_start + 1..end_idx] {
                raw_body.push('\n');
                raw_body.push_str(line);
            }
            clean_exa_highlight(&raw_body)
        } else {
            String::new()
        };

        if let Some(ref auth) = author {
            if !snippet_body.to_ascii_lowercase().contains(&auth.to_ascii_lowercase()) {
                snippet_body = if snippet_body.is_empty() {
                    format!("Author: {auth}")
                } else {
                    format!("Author: {auth} · {snippet_body}")
                };
            }
        }

        out.push(WebSearchResultItem {
            title: truncate_chars(&title, 180),
            site_name: site_name_from_url(&url),
            url,
            snippet: truncate_chars(&snippet_body, 520),
            published_at,
            engine: Some("exa_mcp".to_owned()),
        });
    }

    out
}

pub(crate) fn parse_open_library_results(
    payload: &Value,
    max_items: usize,
) -> Vec<WebSearchResultItem> {
    let mut out = Vec::new();
    let Some(docs) = payload.get("docs").and_then(|v| v.as_array()) else {
        return out;
    };
    for doc in docs.iter().take(max_items) {
        let Some(key) = doc.get("key").and_then(|v| v.as_str()).map(str::trim) else {
            continue;
        };
        if !key.starts_with('/') {
            continue;
        }
        let Some(title) = doc.get("title").and_then(|v| v.as_str()).map(collapse_whitespace) else {
            continue;
        };
        if title.is_empty() {
            continue;
        }
        let raw_url = format!("https://openlibrary.org{key}");
        let Some(url) = normalize_public_result_url(&raw_url) else {
            continue;
        };

        let authors: Vec<String> = doc
            .get("author_name")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(collapse_whitespace))
                    .filter(|s| !s.is_empty())
                    .take(3)
                    .collect()
            })
            .unwrap_or_default();
        let year = doc
            .get("first_publish_year")
            .and_then(|v| v.as_i64())
            .filter(|&y| (1000..=2100).contains(&y));
        let publisher = doc
            .get("publisher")
            .and_then(|v| v.as_array())
            .and_then(|arr| arr.first())
            .and_then(|v| v.as_str())
            .map(collapse_whitespace)
            .filter(|s| !s.is_empty());
        let editions = doc
            .get("edition_count")
            .and_then(|v| v.as_u64())
            .filter(|&n| n > 1);

        let mut parts = Vec::new();
        if !authors.is_empty() {
            parts.push(format!("Author: {}", authors.join(", ")));
        }
        if let Some(y) = year {
            parts.push(format!("First published: {y}"));
        }
        if let Some(pub_name) = publisher {
            parts.push(format!("Publisher: {pub_name}"));
        }
        if let Some(ed) = editions {
            parts.push(format!("{ed} editions"));
        }

        out.push(WebSearchResultItem {
            title: truncate_chars(&title, 180),
            url,
            snippet: truncate_chars(&parts.join(" · "), 360),
            site_name: Some("openlibrary.org".to_owned()),
            published_at: year.map(|y| y.to_string()),
            engine: Some("open_library".to_owned()),
        });
    }
    out
}

pub(super) fn clean_open_library_query(query: &str) -> Option<String> {
    let mut text = query.to_owned();
    const CJK_FLUFF: &[&str] = &[
        "推荐几本", "推荐一本", "帮我推荐", "帮我找", "帮我查", "技术书籍", "技术书",
        "阅读书单", "书单", "推荐", "几本", "好书", "必读", "最新", "哪些", "什么",
        "书籍", "图书", "有关", "关于", "适合", "值得看", "值得读",
    ];
    for phrase in CJK_FLUFF {
        text = text.replace(phrase, " ");
    }
    const ASCII_FLUFF: &[&str] = &[
        "best", "top", "good", "great", "recommended", "recommend", "recommendations",
        "recommendation", "book", "books", "ebook", "ebooks", "reading", "list",
        "latest", "new", "newest", "must", "read", "popular", "technical", "tech",
    ];
    let kept: Vec<&str> = text
        .split_whitespace()
        .filter(|tok| {
            let clean = tok.trim_matches(|c: char| !c.is_alphanumeric() && c != '\'' && c != '-');
            if clean.is_empty() {
                return false;
            }
            if clean.len() == 4
                && clean.bytes().all(|b| b.is_ascii_digit())
                && (clean.starts_with("202") || clean.starts_with("201"))
            {
                return false;
            }
            !ASCII_FLUFF.contains(&clean.to_ascii_lowercase().as_str())
        })
        .collect();
    let result = collapse_whitespace(&kept.join(" "));
    let char_count = result.chars().count();
    let has_cjk = result.chars().any(|c| (0x3400..=0x9fff).contains(&(c as u32)));
    if (has_cjk && char_count >= 2) || (!has_cjk && char_count >= 4) {
        Some(result)
    } else {
        None
    }
}

pub(crate) fn parse_zhipu_results(payload: &Value, limit: usize) -> Vec<WebSearchResultItem> {
    let mut out = Vec::new();
    let entries = payload
        .get("search_result")
        .and_then(|v| v.as_array())
        .or_else(|| payload.get("choices").and_then(|v| v.as_array()));
    for item in entries.into_iter().flatten() {
        let Some(url) = item
            .get("link")
            .or_else(|| item.get("url"))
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
            .or_else(|| item.get("snippet"))
            .and_then(|v| v.as_str())
            .map(collapse_whitespace)
            .unwrap_or_default();
        let site_name = item
            .get("media")
            .and_then(|v| v.as_str())
            .map(collapse_whitespace)
            .filter(|s| !s.is_empty())
            .or_else(|| site_name_from_url(&url));
        out.push(WebSearchResultItem {
            title: truncate_chars(&title, 180),
            url,
            snippet: truncate_chars(&snippet, 460),
            site_name,
            published_at: item
                .get("publish_date")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty()),
            engine: Some("zhipu".to_owned()),
        });
    }
    dedupe_and_cap(vec![out], false, limit)
}

pub(crate) fn parse_perplexity_results(payload: &Value, limit: usize) -> Vec<WebSearchResultItem> {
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
            .get("snippet")
            .and_then(|v| v.as_str())
            .map(collapse_whitespace)
            .unwrap_or_default();
        let published_at = item
            .get("date")
            .or_else(|| item.get("last_updated"))
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());
        out.push(WebSearchResultItem {
            title: truncate_chars(&title, 180),
            site_name: site_name_from_url(&url),
            url,
            snippet: truncate_chars(&snippet, 460),
            published_at,
            engine: Some("perplexity".to_owned()),
        });
    }
    dedupe_and_cap(vec![out], false, limit)
}
