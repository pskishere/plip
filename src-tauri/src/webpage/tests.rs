use super::*;
use reqwest::Url;

#[test]
fn ssrf_blocks_private_hosts_and_schemes() {
    assert!(validate_public_http_url("http://127.0.0.1/admin").is_err());
    assert!(validate_public_http_url("http://localhost:8080/a").is_err());
    assert!(validate_public_http_url("http://192.168.1.5/test").is_err());
    assert!(validate_public_http_url("http://10.0.0.1/").is_err());
    assert!(validate_public_http_url("http://169.254.169.254/latest").is_err());
    assert!(validate_public_http_url("http://100.64.0.1/").is_err());
    assert!(validate_public_http_url("http://[::1]/").is_err());
    assert!(validate_public_http_url("http://localhost./admin").is_err());
    assert!(validate_public_http_url("http://metadata.google.internal./").is_err());
    assert!(validate_public_http_url("http://[64:ff9b::127.0.0.1]/").is_err());
    assert!(validate_public_http_url("http://user:pass@example.com/").is_err());
    assert!(validate_public_http_url("file:///etc/passwd").is_err());
    assert!(validate_public_http_url("https://example.com/article").is_ok());
}

#[test]
fn decodes_gb18030_and_meta_charset_html() {
    let html_utf8 = "<html><head><meta charset=\"gbk\"><title>中文测试</title></head><body>正文内容</body></html>";
    let (encoded, _, _) = encoding_rs::GB18030.encode(html_utf8);
    let (decoded, charset) = decode_text_bytes(&encoded, Some("text/html"));
    assert!(decoded.contains("中文测试"));
    assert!(decoded.contains("正文内容"));
    assert_eq!(charset.to_ascii_lowercase(), "gbk");
}

#[test]
fn cookie_scoping_never_leaks_across_origins() {
    let cookies = vec![
        ScopedCookie {
            domain: ".example.com".to_owned(),
            include_subdomains: true,
            path: "/".to_owned(),
            secure: true,
            name: "SID".to_owned(),
            value: "secret".to_owned(),
        },
        ScopedCookie {
            domain: "evil.com".to_owned(),
            include_subdomains: false,
            path: "/".to_owned(),
            secure: false,
            name: "OTHER".to_owned(),
            value: "nope".to_owned(),
        },
    ];
    let good = Url::parse("https://cdn.example.com/img.png").unwrap();
    let insecure = Url::parse("http://cdn.example.com/img.png").unwrap();
    let other = Url::parse("https://otherexample.com/img.png").unwrap();
    assert_eq!(build_cookie_header_for_url(&cookies, &good).as_deref(), Some("SID=secret"));
    assert_eq!(build_cookie_header_for_url(&cookies, &insecure), None);
    assert_eq!(build_cookie_header_for_url(&cookies, &other), None);

    // RFC 6265 path boundary: `/app` must match `/app` and `/app/page`, not `/apple`.
    let scoped = vec![ScopedCookie {
        domain: "example.com".to_owned(),
        include_subdomains: false,
        path: "/app".to_owned(),
        secure: true,
        name: "APP".to_owned(),
        value: "1".to_owned(),
    }];
    let exact = Url::parse("https://example.com/app").unwrap();
    let child = Url::parse("https://example.com/app/reader").unwrap();
    let sibling = Url::parse("https://example.com/apple").unwrap();
    assert_eq!(build_cookie_header_for_url(&scoped, &exact).as_deref(), Some("APP=1"));
    assert_eq!(build_cookie_header_for_url(&scoped, &child).as_deref(), Some("APP=1"));
    assert_eq!(build_cookie_header_for_url(&scoped, &sibling), None);
}
