use super::*;
use serde_json::json;

#[test]
fn detects_query_language_accurately() {
    assert_eq!(detect_search_lang("红楼梦 曹雪芹", None), SearchLang::Zh);
    assert_eq!(detect_search_lang("夏目漱石 こころ", None), SearchLang::Ja);
    assert_eq!(detect_search_lang("rust async runtime", None), SearchLang::En);
    assert_eq!(detect_search_lang("hello", Some("zh")), SearchLang::Zh);
}

#[test]
fn parses_bing_news_rss_and_unwraps_real_destination_url() {
    let xml = r#"<?xml version="1.0" encoding="utf-8"?>
    <rss version="2.0" xmlns:News="https://www.bing.com/news">
      <channel>
        <item>
          <title><![CDATA[Rust 1.90 &amp; Beyond]]></title>
          <link>http://www.bing.com/news/apiclick.aspx?ref=FexRss&amp;url=https%3a%2f%2fblog.rust-lang.org%2f2026%2frelease.html&amp;c=123</link>
          <description>Highlights &lt;b&gt;performance&lt;/b&gt; gains.</description>
          <pubDate>Wed, 30 Dec 2026 06:00:00 GMT</pubDate>
          <News:Source>Rust Blog</News:Source>
        </item>
        <item>
          <title>Private IP Should Be Dropped</title>
          <link>http://127.0.0.1/secret</link>
          <description>blocked</description>
        </item>
      </channel>
    </rss>"#;

    let items = parse_rss_items(xml, "bing_news", 5);
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].title, "Rust 1.90 & Beyond");
    assert_eq!(items[0].url, "https://blog.rust-lang.org/2026/release.html");
    assert_eq!(items[0].snippet, "Highlights performance gains.");
    assert_eq!(items[0].site_name.as_deref(), Some("Rust Blog"));
    assert_eq!(items[0].published_at.as_deref(), Some("Wed, 30 Dec 2026 06:00:00 GMT"));
}

#[test]
fn parses_wikipedia_and_strips_searchmatch_markup() {
    let payload = json!({
        "query": {
            "search": [
                {
                    "title": "红楼梦",
                    "snippet": "《<span class=\"searchmatch\">红楼梦</span>》又称《石头记》",
                    "timestamp": "2026-12-20T00:00:00Z"
                }
            ]
        }
    });
    let items = parse_wikipedia_results(&payload, "zh", 5);
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].title, "红楼梦");
    assert!(items[0].url.starts_with("https://zh.wikipedia.org/wiki/"));
    assert_eq!(items[0].snippet, "《红楼梦》又称《石头记》");
}

#[test]
fn parses_baike_and_ddg_and_deduplicates_tracking_params() {
    let baike = json!({
        "title": "红楼梦",
        "url": "https://baike.baidu.com/item/%E7%BA%A2%E6%A5%BC%E6%A2%A6/15311",
        "abstract": "中国古典四大名著之一。"
    });
    let parsed = parse_baike_result(&baike).expect("baike item");
    assert_eq!(parsed.site_name.as_deref(), Some("baike.baidu.com"));

    let ddg = json!({
        "Heading": "Rust",
        "AbstractText": "A systems language.",
        "AbstractURL": "https://en.wikipedia.org/wiki/Rust?utm_source=test",
        "RelatedTopics": [
            {
                "FirstURL": "https://en.wikipedia.org/wiki/Rust",
                "Text": "Rust - duplicate url"
            }
        ]
    });
    let ddg_items = parse_ddg_instant_answer(&ddg, 5);
    let merged = dedupe_and_cap(vec![ddg_items], false, 5);
    assert_eq!(merged.len(), 1);
}

#[test]
fn parses_exa_mcp_sse_blocks_and_respects_rate_limit() {
    let sse = concat!(
        "event: message\n",
        "data: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"",
        "Title: AI Engineering [Book]\\nURL: https://www.oreilly.com/library/view/ai-engineering/9781098166298/\\nPublished: N/A\\nAuthor: Chip Huyen\\nHighlights:\\n# AI Engineering\\n---\\nPractical guide to foundation models.\\n\\n---\\n\\n",
        "Title: Blocked Local\\nURL: http://127.0.0.1/secret\\nHighlights:\\nnope\\n\\n---\\n\\n",
        "Title: LLM Agents Handbook\\nURL: https://example.org/agents\\nPublished: 2025-10-01\\nAuthor: N/A\\nHighlights:\\nDesign patterns for AI agents.\"}]}}\n"
    );
    let items = parse_exa_mcp_response(sse, 5);
    assert_eq!(items.len(), 2);
    assert_eq!(items[0].title, "AI Engineering [Book]");
    assert_eq!(items[0].published_at, None);
    assert!(items[0].snippet.contains("Chip Huyen"));
    assert!(items[0].snippet.contains("Practical guide"));
    assert_eq!(items[0].engine.as_deref(), Some("exa_mcp"));
    assert_eq!(items[1].published_at.as_deref(), Some("2025-10-01"));

    let limited = r#"event: message
data: {"jsonrpc":"2.0","id":1,"result":{"isError":true,"_meta":{"ai.exa/rateLimited":true},"content":[{"type":"text","text":"rate limited"}]}}"#;
    assert!(parse_exa_mcp_response(limited, 5).is_empty());
}

#[test]
fn parses_open_library_zhipu_and_perplexity_results() {
    assert!(is_book_like_query("推荐几本 AI 工程书"));
    assert!(is_book_like_query("best AI engineering books 2025"));
    assert!(!is_book_like_query("today weather tokyo"));
    assert_eq!(
        clean_open_library_query("best AI engineering books 2025 2026").as_deref(),
        Some("AI engineering")
    );
    assert_eq!(clean_open_library_query("AI 技术书 推荐 2025 2026"), None);

    let ol = json!({
        "docs": [{
            "key": "/works/OL39671094W",
            "title": "AI Engineering",
            "author_name": ["Chip Huyen"],
            "first_publish_year": 2024,
            "publisher": ["O'Reilly Media"],
            "edition_count": 2
        }]
    });
    let ol_items = parse_open_library_results(&ol, 3);
    assert_eq!(ol_items.len(), 1);
    assert_eq!(ol_items[0].url, "https://openlibrary.org/works/OL39671094W");
    assert!(ol_items[0].snippet.contains("Chip Huyen"));
    assert_eq!(ol_items[0].published_at.as_deref(), Some("2024"));

    let zhipu = json!({
        "search_result": [{
            "title": "大模型应用开发指南",
            "link": "https://docs.example.cn/llm-guide",
            "content": "系统讲解 RAG 与 Agent。",
            "media": "示例技术网",
            "publish_date": "2026-05-01"
        }]
    });
    let z_items = parse_zhipu_results(&zhipu, 5);
    assert_eq!(z_items.len(), 1);
    assert_eq!(z_items[0].site_name.as_deref(), Some("示例技术网"));
    assert_eq!(z_items[0].published_at.as_deref(), Some("2026-05-01"));

    let pplx = json!({
        "results": [{
            "title": "AI Engineering Overview",
            "url": "https://example.com/ai-eng",
            "snippet": "Core evaluation and RAG workflows.",
            "date": "2026-02-12"
        }]
    });
    let p_items = parse_perplexity_results(&pplx, 5);
    assert_eq!(p_items.len(), 1);
    assert_eq!(p_items[0].published_at.as_deref(), Some("2026-02-12"));
}
