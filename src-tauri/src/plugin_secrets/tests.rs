use super::*;

fn sapisid_for_origin(base_dir: &Path, plugin_id: &str, origin: &str) -> Option<String> {
    let tokens = sapisid_tokens_for_origin(base_dir, plugin_id, origin)?;
    tokens.sapisid.or(tokens.papisid_3p)
}

fn make_youtube_manifest(auth: Option<serde_json::Value>) -> crate::plugin_host::SourceManifest {
    crate::plugin_host::SourceManifest {
        id: "plip.youtube".into(),
        name: "YouTube".into(),
        kind: None,
        version: "1.0.0".into(),
        min_app_version: "1.0.2".into(),
        platforms: vec!["desktop".into()],
        capabilities: vec!["media-resolve".into()],
        domains: vec!["www.youtube.com".into()],
        asset_domains: vec![],
        url_match_patterns: vec![],
        auth,
        entry: "index.js".into(),
        resources: None,
        icon: None,
        settings: vec![],
        locales: Default::default(),
    }
}

#[test]
fn encrypts_cookies_per_plugin_and_enforces_exact_origin_and_aad() {
    let dir = tempfile::tempdir().unwrap();
    merge_origin_set_cookies(
        dir.path(),
        "plip.youtube",
        "https://www.youtube.com/watch?v=1",
        &[
            "SAPISID=abc123; Path=/; Secure".to_owned(),
            "SID=xyz; Path=/; HttpOnly".to_owned(),
        ],
    )
    .unwrap();

    assert!(has_origin_cookies(dir.path(), "plip.youtube"));
    assert!(!has_origin_cookies(dir.path(), "plip.zlib"));
    assert_eq!(
        sapisid_for_origin(dir.path(), "plip.youtube", "https://www.youtube.com").as_deref(),
        Some("abc123")
    );

    let header = cookie_header_for_request(
        dir.path(),
        "plip.youtube",
        "https://www.youtube.com/youtubei/v1/browse",
    )
    .unwrap();
    assert!(header.contains("SAPISID=abc123"));
    assert!(header.contains("SID=xyz"));

    // Different subdomain, port, or plugin must never receive cookies.
    assert!(cookie_header_for_request(
        dir.path(),
        "plip.youtube",
        "https://m.youtube.com/browse"
    )
    .is_none());
    assert!(cookie_header_for_request(
        dir.path(),
        "plip.youtube",
        "https://www.youtube.com:8443/browse"
    )
    .is_none());
    assert!(cookie_header_for_request(
        dir.path(),
        "plip.zlib",
        "https://www.youtube.com/browse"
    )
    .is_none());

    // Copying ciphertext to another plugin id must fail AAD decryption.
    fs::copy(
        vault_path(dir.path(), "plip.youtube").unwrap(),
        vault_path(dir.path(), "plip.zlib").unwrap(),
    )
    .unwrap();
    assert!(read_vault(dir.path(), "plip.zlib").is_err());

    // Max-Age=0 clears the cookie cleanly.
    merge_origin_set_cookies(
        dir.path(),
        "plip.youtube",
        "https://www.youtube.com/",
        &["SAPISID=deleted; Max-Age=0".to_owned()],
    )
    .unwrap();
    assert!(sapisid_for_origin(dir.path(), "plip.youtube", "https://www.youtube.com").is_none());

    clear_plugin_secrets(dir.path(), "plip.youtube").unwrap();
    assert!(!has_origin_cookies(dir.path(), "plip.youtube"));
}

#[test]
fn maps_webview_cookies_strictly_to_declared_origins_and_detects_sign_in() {
    let cookie_domains = vec![".youtube.com".to_owned(), ".google.com".to_owned()];
    let manifest_domains = vec![
        "www.youtube.com".to_owned(),
        "youtube.com".to_owned(),
        "youtu.be".to_owned(),
    ];
    let signed_in = vec!["SAPISID".to_owned(), "__Secure-3PAPISID".to_owned()];

    // Missing signed-in cookie returns None.
    let incomplete = vec![(".youtube.com".to_owned(), "VISITOR".to_owned(), "v1".to_owned())];
    assert!(map_captured_cookies_to_origins(
        &incomplete,
        &cookie_domains,
        &manifest_domains,
        &signed_in
    )
    .is_none());

    // Captured cookies map wildcard `.youtube.com` onto declared youtube origins only,
    // never onto `youtu.be` or undeclared `.google.com` / `evil.com`.
    let captured = vec![
        (".youtube.com".to_owned(), "SAPISID".to_owned(), "tok123".to_owned()),
        ("www.youtube.com".to_owned(), "HOSTONLY".to_owned(), "h1".to_owned()),
        (".google.com".to_owned(), "SID".to_owned(), "goog".to_owned()),
        (".evil.com".to_owned(), "SAPISID".to_owned(), "bad".to_owned()),
    ];
    let mapped = map_captured_cookies_to_origins(
        &captured,
        &cookie_domains,
        &manifest_domains,
        &signed_in,
    )
    .unwrap();

    assert_eq!(mapped.len(), 2);
    assert!(mapped.contains_key("https://www.youtube.com"));
    assert!(mapped.contains_key("https://youtube.com"));
    assert!(!mapped.contains_key("https://youtu.be"));
    assert_eq!(
        mapped["https://www.youtube.com"].get("HOSTONLY").map(String::as_str),
        Some("h1")
    );
    assert!(!mapped["https://youtube.com"].contains_key("HOSTONLY"));

    let dir = tempfile::tempdir().unwrap();
    store_origin_cookies_map(dir.path(), "plip.youtube", mapped).unwrap();
    assert_eq!(
        sapisid_for_origin(dir.path(), "plip.youtube", "https://www.youtube.com").as_deref(),
        Some("tok123")
    );
    assert!(cookie_header_for_request(
        dir.path(),
        "plip.youtube",
        "https://youtu.be/dQw4w9WgXcQ"
    )
    .is_none());
}

#[test]
fn parses_netscape_cookies_and_imports_only_declared_non_expired_cookies() {
    let now = 1_750_000_000;
    let sample = "\
# Netscape HTTP Cookie File
#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t1900000000\tSAPISID\tvalid_tok
.youtube.com\tTRUE\t/\tTRUE\t1700000000\tEXPIRED_KEY\tstale
.evil.com\tTRUE\t/\tTRUE\t1900000000\tSAPISID\tbad_tok
";
    let parsed = parse_netscape_cookies(sample, now);
    assert_eq!(parsed.len(), 2);
    assert!(parsed.iter().all(|(_, k, _)| k != "EXPIRED_KEY"));

    let mapped = map_captured_cookies_to_origins(
        &parsed,
        &[".youtube.com".to_owned()],
        &["www.youtube.com".to_owned()],
        &["SAPISID".to_owned()],
    )
    .unwrap();
    assert_eq!(mapped.len(), 1);
    assert_eq!(
        mapped["https://www.youtube.com"].get("SAPISID").map(String::as_str),
        Some("valid_tok")
    );
}

#[test]
fn validates_webview_auth_spec_and_rejects_malformed_set_cookies() {
    assert_eq!(
        validate_webview_auth_spec(&make_youtube_manifest(None)).unwrap_err(),
        "auth_not_configured"
    );
    assert_eq!(
        validate_webview_auth_spec(&make_youtube_manifest(Some(serde_json::json!({
            "type": "form",
            "loginUrl": "https://accounts.google.com/"
        }))))
        .unwrap_err(),
        "unsupported_auth_type"
    );
    assert_eq!(
        validate_webview_auth_spec(&make_youtube_manifest(Some(serde_json::json!({
            "type": "webview-cookies",
            "loginUrl": "http://accounts.google.com/",
            "cookieDomains": [".youtube.com"],
            "signedInCookies": ["SAPISID"]
        }))))
        .unwrap_err(),
        "invalid_login_url"
    );
    assert_eq!(
        validate_webview_auth_spec(&make_youtube_manifest(Some(serde_json::json!({
            "type": "webview-cookies",
            "loginUrl": "https://127.0.0.1/login",
            "cookieDomains": [".youtube.com"],
            "signedInCookies": ["SAPISID"]
        }))))
        .unwrap_err(),
        "invalid_login_url"
    );
    assert_eq!(
        validate_webview_auth_spec(&make_youtube_manifest(Some(serde_json::json!({
            "type": "webview-cookies",
            "loginUrl": "https://accounts.google.com/ServiceLogin",
            "cookieDomains": [".youtube.com"],
            "signedInCookies": []
        }))))
        .unwrap_err(),
        "invalid_signed_in_cookies"
    );
    assert!(validate_webview_auth_spec(&make_youtube_manifest(Some(serde_json::json!({
        "type": "webview-cookies",
        "loginUrl": "https://accounts.google.com/ServiceLogin",
        "cookieDomains": [".youtube.com"],
        "signedInCookies": ["SAPISID"]
    }))))
    .is_ok());

    let dir = tempfile::tempdir().unwrap();
    merge_origin_set_cookies(
        dir.path(),
        "plip.youtube",
        "https://www.youtube.com/",
        &[
            "BAD NAME=1; Path=/".to_owned(),
            "SAPISID=bad\r\ninjected; Path=/".to_owned(),
            "GOOD=ok123; Path=/".to_owned(),
        ],
    )
    .unwrap();
    assert_eq!(
        cookie_header_for_request(dir.path(), "plip.youtube", "https://www.youtube.com/watch")
            .as_deref(),
        Some("GOOD=ok123")
    );
    clear_plugin_secrets(dir.path(), "plip.youtube").unwrap();

    // Write-only encrypted cookies + custom headers for form-auth plugins (e.g. Zlib EAPI).
    let mut cookies = BTreeMap::new();
    cookies.insert("remix_userid".to_owned(), "9001".to_owned());
    cookies.insert("remix_userkey".to_owned(), "tok_xyz".to_owned());
    let mut headers = BTreeMap::new();
    headers.insert("remix-userid".to_owned(), "9001".to_owned());
    headers.insert("remix-userkey".to_owned(), "tok_xyz".to_owned());
    headers.insert("Authorization".to_owned(), "Bearer tok_bearer_123".to_owned());
    headers.insert("Cookie".to_owned(), "spoofed=1".to_owned());
    headers.insert("Cookie2".to_owned(), "spoofed=2".to_owned());
    headers.insert("Transfer-Encoding".to_owned(), "chunked".to_owned());
    headers.insert("Proxy-Authorization".to_owned(), "Basic bad".to_owned());
    store_origin_credentials(
        dir.path(),
        "plip.zlib",
        &["https://zlib.bz".to_owned()],
        &cookies,
        &headers,
    )
    .unwrap();
    assert!(has_origin_cookies(dir.path(), "plip.zlib"));
    assert_eq!(
        cookie_header_for_request(dir.path(), "plip.zlib", "https://zlib.bz/dl/1").as_deref(),
        Some("remix_userid=9001; remix_userkey=tok_xyz")
    );
    let injected = headers_for_request(dir.path(), "plip.zlib", "https://zlib.bz/eapi/book/1/h/file");
    assert_eq!(
        injected,
        vec![
            ("authorization".to_owned(), "Bearer tok_bearer_123".to_owned()),
            ("remix-userid".to_owned(), "9001".to_owned()),
            ("remix-userkey".to_owned(), "tok_xyz".to_owned()),
        ]
    );
    assert!(headers_for_request(dir.path(), "plip.zlib", "https://evil.example/").is_empty());

    // Non-Bearer/Basic Authorization values are rejected.
    assert!(is_valid_vault_header_entry("Authorization", "Bearer abc"));
    assert!(is_valid_vault_header_entry("Authorization", "Basic dXNlcjpwYXNz"));
    assert!(!is_valid_vault_header_entry("Authorization", "Bearer   "));
    assert!(!is_valid_vault_header_entry("Authorization", "Digest realm=x"));
    assert!(!is_valid_vault_header_entry("Connection", "keep-alive"));
}

#[test]
fn maps_wildcard_manifest_domains_and_parses_expires_and_caps_entries() {
    // Wildcard manifest domain `*.bilibili.com` maps `.bilibili.com` -> `www.bilibili.com`
    // and concrete subdomain cookie `api.bilibili.com` -> `api.bilibili.com`.
    let captured = vec![
        (".bilibili.com".to_owned(), "SESSDATA".to_owned(), "bili_tok".to_owned()),
        ("api.bilibili.com".to_owned(), "API_KEY".to_owned(), "api_tok".to_owned()),
        (".evilbilibili.com".to_owned(), "SESSDATA".to_owned(), "bad".to_owned()),
    ];
    let mapped = map_captured_cookies_to_origins(
        &captured,
        &[".bilibili.com".to_owned()],
        &["*.bilibili.com".to_owned()],
        &["SESSDATA".to_owned()],
    )
    .expect("wildcard manifest domain should map cookies");
    assert_eq!(
        mapped["https://www.bilibili.com"].get("SESSDATA").map(String::as_str),
        Some("bili_tok")
    );
    assert_eq!(
        mapped["https://api.bilibili.com"].get("API_KEY").map(String::as_str),
        Some("api_tok")
    );
    assert!(!mapped.contains_key("https://evilbilibili.com"));

    // HTTP date parsing + Max-Age <= 0 + Expires expiration + 64-entry cap.
    assert_eq!(parse_http_date_unix("Thu, 01 Jan 1970 00:00:00 GMT"), Some(0));
    assert_eq!(parse_http_date_unix("Thu, 01-Jan-70 00:00:00 GMT"), Some(0));
    assert_eq!(parse_http_date_unix("Wed, 21 Oct 2015 07:28:00 GMT"), Some(1_445_412_480));
    assert_eq!(parse_http_date_unix("Sun Nov  6 08:49:37 1994"), Some(784_111_777));

    let dir = tempfile::tempdir().unwrap();
    merge_origin_set_cookies(
        dir.path(),
        "plip.exp",
        "https://example.com/",
        &[
            "A=1; Max-Age=3600".to_owned(),
            "B=2; Expires=Wed, 21 Oct 2099 07:28:00 GMT".to_owned(),
            "C=3; Max-Age=0100".to_owned(),
        ],
    )
    .unwrap();
    let hdr = cookie_header_for_request(dir.path(), "plip.exp", "https://example.com/").unwrap();
    assert!(hdr.contains("A=1") && hdr.contains("B=2") && hdr.contains("C=3"));

    merge_origin_set_cookies(
        dir.path(),
        "plip.exp",
        "https://example.com/",
        &[
            "A=x; Max-Age=-1".to_owned(),
            "B=x; Expires=Thu, 01 Jan 1970 00:00:00 GMT".to_owned(),
        ],
    )
    .unwrap();
    let hdr = cookie_header_for_request(dir.path(), "plip.exp", "https://example.com/").unwrap();
    assert_eq!(hdr, "C=3");

    // Cap at 64 cookies per origin.
    let batch: Vec<String> = (0..80).map(|i| format!("K{i}=V{i}; Path=/")).collect();
    merge_origin_set_cookies(dir.path(), "plip.cap", "https://example.com/", &batch).unwrap();
    let vault = read_vault(dir.path(), "plip.cap").unwrap();
    assert_eq!(vault.cookies_by_origin["https://example.com"].len(), MAX_ENTRIES_PER_ORIGIN);

    // Corrupted vault propagates error rather than silently wiping existing file.
    fs::write(vault_path(dir.path(), "plip.corrupt").unwrap(), b"corrupt-bytes").unwrap();
    assert!(merge_origin_set_cookies(
        dir.path(),
        "plip.corrupt",
        "https://example.com/",
        &["X=1".to_owned()],
    )
    .is_err());

    // Collision-free login window labels distinguish `.` vs `-`.
    let l1 = plugin_login_window_label("plip.foo.bar");
    let l2 = plugin_login_window_label("plip-foo-bar");
    assert_ne!(l1, l2);
    assert!(l1.starts_with("plip-plugin-login-"));
    assert_eq!(l1.len(), "plip-plugin-login-".len() + 16);
}

#[test]
fn serializes_concurrent_vault_writes_and_discovers_youtube_plugins_dynamically() {
    let dir = tempfile::tempdir().unwrap();
    let secrets = dir.path().join("secrets");
    std::thread::scope(|scope| {
        for i in 0..8 {
            let secrets_ref = &secrets;
            scope.spawn(move || {
                merge_origin_set_cookies(
                    secrets_ref,
                    "plip.concurrent",
                    "https://example.com/",
                    &[format!("C{i}=V{i}; Path=/")],
                )
                .unwrap();
            });
        }
    });
    let vault = read_vault(&secrets, "plip.concurrent").unwrap();
    assert_eq!(vault.cookies_by_origin["https://example.com"].len(), 8);

    // Dynamic YouTube media-resolve plugin discovery (no hardcoded "plip.youtube").
    let plugins_dir = dir.path().join("plugins");
    let custom_dir = plugins_dir.join("vendor.video.hub");
    fs::create_dir_all(&custom_dir).unwrap();
    fs::write(
        custom_dir.join("manifest.json"),
        serde_json::json!({
            "id": "vendor.video.hub",
            "name": "Custom Video",
            "version": "1.0.0",
            "minAppVersion": "1.0.0",
            "platforms": ["desktop"],
            "capabilities": ["media-resolve"],
            "domains": ["www.youtube.com"],
            "entry": "index.js"
        })
        .to_string(),
    )
    .unwrap();
    fs::write(custom_dir.join("index.js"), "module.exports = {};").unwrap();

    // Arbitrary cookie (PREF) must NOT count as a YouTube session.
    merge_origin_set_cookies(
        &secrets,
        "vendor.video.hub",
        "https://www.youtube.com/watch",
        &["PREF=tz=UTC; Path=/".to_owned()],
    )
    .unwrap();
    assert!(youtube_plugin_export_netscape_cookies_in(&plugins_dir, &secrets).is_none());

    // Real YouTube session cookie (SAPISID) is discovered dynamically.
    merge_origin_set_cookies(
        &secrets,
        "vendor.video.hub",
        "https://www.youtube.com/watch",
        &["SAPISID=real_sess; Path=/".to_owned()],
    )
    .unwrap();
    assert!(youtube_plugin_export_netscape_cookies_in(&plugins_dir, &secrets)
        .unwrap()
        .contains("\tSAPISID\treal_sess"));

    clear_plugin_secrets(&secrets, "vendor.video.hub").unwrap();
    assert!(youtube_plugin_export_netscape_cookies_in(&plugins_dir, &secrets).is_none());
}

#[test]
fn webview_cookie_auth_ignores_anonymous_cookies_and_guards_set_cookie_persistence() {
    let dir = tempfile::tempdir().unwrap();
    let yt_manifest = make_youtube_manifest(Some(serde_json::json!({
        "type": "webview-cookies",
        "loginUrl": "https://accounts.google.com/ServiceLogin?service=youtube",
        "cookieDomains": [".youtube.com"],
        "signedInCookies": ["SAPISID", "__Secure-3PAPISID"],
        "allowBrowserCookieImport": true
    })));

    // Unauthenticated webview-cookies plugin must not persist anonymous response Set-Cookie.
    assert!(!has_signed_in_cookies_for_manifest(dir.path(), "plip.youtube", &yt_manifest));
    assert!(!should_persist_response_set_cookies(dir.path(), "plip.youtube", &yt_manifest));

    // Even if anonymous cookies somehow exist in the vault, they must not count as signed in.
    merge_origin_set_cookies(
        dir.path(),
        "plip.youtube",
        "https://www.youtube.com/feed/channels",
        &[
            "YSC=anon123; Path=/".to_owned(),
            "VISITOR_INFO1_LIVE=vis456; Path=/".to_owned(),
        ],
    )
    .unwrap();
    assert!(has_origin_cookies(dir.path(), "plip.youtube"));
    assert!(!has_signed_in_cookies_for_manifest(dir.path(), "plip.youtube", &yt_manifest));
    assert!(!should_persist_response_set_cookies(dir.path(), "plip.youtube", &yt_manifest));

    // Storing a real declared signed-in cookie flips the session to signed in and allows refresh.
    merge_origin_set_cookies(
        dir.path(),
        "plip.youtube",
        "https://www.youtube.com/",
        &["__Secure-3PAPISID=real_sig_token; Path=/; Secure".to_owned()],
    )
    .unwrap();
    assert!(has_signed_in_cookies_for_manifest(dir.path(), "plip.youtube", &yt_manifest));
    assert!(should_persist_response_set_cookies(dir.path(), "plip.youtube", &yt_manifest));

    // Expiring the signed-in cookie drops back to signed out even though YSC remains.
    merge_origin_set_cookies(
        dir.path(),
        "plip.youtube",
        "https://www.youtube.com/",
        &["__Secure-3PAPISID=; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/".to_owned()],
    )
    .unwrap();
    assert!(!has_signed_in_cookies_for_manifest(dir.path(), "plip.youtube", &yt_manifest));

    // Auth-none plugins never persist Set-Cookie; form plugins allow Set-Cookie persistence.
    let none_manifest = make_youtube_manifest(Some(serde_json::json!({ "type": "none" })));
    let form_manifest = make_youtube_manifest(Some(serde_json::json!({ "type": "form", "fields": [] })));
    assert!(!should_persist_response_set_cookies(dir.path(), "plip.none", &none_manifest));
    assert!(should_persist_response_set_cookies(dir.path(), "plip.form", &form_manifest));
}

#[test]
fn setting_secrets_are_encrypted_isolated_and_preserved_across_cookie_clear() {
    let dir = tempfile::tempdir().unwrap();
    assert_eq!(list_setting_secret_keys(dir.path(), "plip.notion").unwrap(), Vec::<String>::new());

    // Reject CRLF / empty / invalid key.
    assert_eq!(
        set_setting_secret(dir.path(), "plip.notion", "apiToken", "bad\r\ntoken").unwrap_err(),
        "invalid_setting_secret"
    );
    assert_eq!(
        set_setting_secret(dir.path(), "plip.notion", "../bad", "secret").unwrap_err(),
        "invalid_setting_key"
    );

    set_setting_secret(dir.path(), "plip.notion", "apiToken", "secret_abc_123").unwrap();
    assert_eq!(
        list_setting_secret_keys(dir.path(), "plip.notion").unwrap(),
        vec!["apiToken".to_owned()]
    );
    assert_eq!(
        get_setting_secret(dir.path(), "plip.notion", "apiToken").as_deref(),
        Some("secret_abc_123")
    );
    // Strictly isolated per plugin_id.
    assert_eq!(get_setting_secret(dir.path(), "plip.other", "apiToken"), None);

    // Pruning removed domains or clearing auth cookies preserves setting secrets.
    let mut cookies = BTreeMap::new();
    cookies.insert("sid".to_owned(), "abc".to_owned());
    let empty_headers = BTreeMap::new();
    store_origin_credentials(
        dir.path(),
        "plip.notion",
        &["https://api.example.org".to_owned()],
        &cookies,
        &empty_headers,
    )
    .unwrap();
    prune_vault_origins(dir.path(), "plip.notion", &[]).unwrap();
    assert!(!has_origin_cookies(dir.path(), "plip.notion"));
    assert_eq!(
        get_setting_secret(dir.path(), "plip.notion", "apiToken").as_deref(),
        Some("secret_abc_123")
    );
    store_origin_credentials(
        dir.path(),
        "plip.notion",
        &["https://api.example.org".to_owned()],
        &cookies,
        &empty_headers,
    )
    .unwrap();
    clear_plugin_auth_cookies(dir.path(), "plip.notion").unwrap();
    assert!(!has_origin_cookies(dir.path(), "plip.notion"));
    assert_eq!(
        get_setting_secret(dir.path(), "plip.notion", "apiToken").as_deref(),
        Some("secret_abc_123")
    );

    // Removing one key leaves empty list; clear_plugin_secrets wipes everything.
    remove_setting_secret(dir.path(), "plip.notion", "apiToken").unwrap();
    assert_eq!(list_setting_secret_keys(dir.path(), "plip.notion").unwrap(), Vec::<String>::new());
    set_setting_secret(dir.path(), "plip.notion", "apiToken", "secret_xyz").unwrap();
    clear_plugin_secrets(dir.path(), "plip.notion").unwrap();
    assert_eq!(get_setting_secret(dir.path(), "plip.notion", "apiToken"), None);
}

#[test]
fn mobile_webview_login_probes_and_maps_general_third_party_plugin_cookies() {
    let cookie_domains = vec![".bilibili.com".to_owned()];
    let manifest_domains = vec![
        "api.bilibili.com".to_owned(),
        "www.bilibili.com".to_owned(),
        "*.bilibili.com".to_owned(),
        "evil.example.com".to_owned(),
    ];
    assert!(!cookie_domain_matches(YOUTUBE_COOKIE_DOMAIN, &cookie_domains));
    let probes = build_mobile_cookie_probe_urls(&cookie_domains, &manifest_domains);
    assert!(probes.contains(&"https://api.bilibili.com".to_owned()));
    assert!(probes.contains(&"https://www.bilibili.com".to_owned()));
    assert!(probes.contains(&"https://bilibili.com".to_owned()));
    assert!(!probes.contains(&"https://evil.example.com".to_owned()));

    // Android / iOS JSON payload with both declared and foreign cookies.
    let json_payload = serde_json::json!([
        { "domain": "api.bilibili.com", "name": "SESSDATA", "value": "sess_123" },
        { "domain": ".bilibili.com", "name": "bili_jct", "value": "csrf_456" },
        { "domain": ".google.com", "name": "SID", "value": "should_not_leak" },
    ])
    .to_string();
    let captured = parse_mobile_captured_cookies(&json_payload, ".bilibili.com");
    assert_eq!(captured.len(), 3);

    let signed_in = vec!["SESSDATA".to_owned()];
    let mapped = map_captured_cookies_to_origins(
        &captured,
        &cookie_domains,
        &manifest_domains,
        &signed_in,
    )
    .expect("maps third-party mobile cookies");

    // Foreign .google.com cookie is stripped; api.bilibili.com & www.bilibili.com receive allowed cookies.
    assert!(!mapped.contains_key("https://google.com"));
    assert!(!mapped.contains_key("https://evil.example.com"));
    let api = mapped.get("https://api.bilibili.com").expect("api origin");
    assert_eq!(api.get("SESSDATA").map(String::as_str), Some("sess_123"));
    assert_eq!(api.get("bili_jct").map(String::as_str), Some("csrf_456"));
    let www = mapped.get("https://www.bilibili.com").expect("www origin");
    assert_eq!(www.get("bili_jct").map(String::as_str), Some("csrf_456"));

    // Legacy cookie header fallback skips malformed pairs and still maps valid cookies.
    let legacy = parse_mobile_captured_cookies(
        "SESSDATA=legacy_1; bili_jct=csrf_2; broken; =x; empty=",
        ".bilibili.com",
    );
    assert_eq!(legacy.len(), 2);
    let mapped_legacy = map_captured_cookies_to_origins(
        &legacy,
        &cookie_domains,
        &manifest_domains,
        &signed_in,
    )
    .expect("maps legacy header");
    assert_eq!(
        mapped_legacy
            .get("https://api.bilibili.com")
            .and_then(|jar| jar.get("SESSDATA"))
            .map(String::as_str),
        Some("legacy_1")
    );

    // Malformed JSON array returns empty rather than misparsing as cookie header.
    assert!(parse_mobile_captured_cookies("[not-json", ".bilibili.com").is_empty());

    // YouTube probe URLs include m.youtube.com for mobile WebView coverage.
    let yt_probes = build_mobile_cookie_probe_urls(
        &[".youtube.com".to_owned()],
        &["www.youtube.com".to_owned()],
    );
    assert!(yt_probes.contains(&"https://www.youtube.com".to_owned()));
    assert!(yt_probes.contains(&"https://m.youtube.com".to_owned()));
}

#[test]
fn remembered_form_credentials_roundtrip_survives_logout_and_clears_cleanly() {
    let dir = tempfile::tempdir().unwrap();
    let pid = "plip.zlib";
    let allowed = vec!["email".to_owned(), "password".to_owned()];

    let mut fields = BTreeMap::new();
    fields.insert("email".to_owned(), "reader@example.com".to_owned());
    fields.insert("password".to_owned(), " s3cr3t pass ".to_owned());
    fields.insert("undeclared".to_owned(), "ignored".to_owned());

    save_remembered_form(dir.path(), pid, &allowed, &fields).unwrap();

    // Undeclared fields are never stored; password spaces are preserved verbatim.
    let loaded = load_remembered_form(dir.path(), pid, &allowed)
        .unwrap()
        .expect("remembered credentials present");
    assert_eq!(loaded.get("email").map(String::as_str), Some("reader@example.com"));
    assert_eq!(loaded.get("password").map(String::as_str), Some(" s3cr3t pass "));
    assert!(!loaded.contains_key("undeclared"));

    // Vault file on disk does not contain plaintext credentials.
    let raw_vault = fs::read(vault_path(dir.path(), pid).unwrap()).unwrap();
    assert!(!raw_vault.windows("s3cr3t".len()).any(|w| w == b"s3cr3t"));

    // Logout clears session cookies/headers but preserves remembered form credentials.
    let mut cookies = BTreeMap::new();
    cookies.insert("remix_userid".to_owned(), "42".to_owned());
    store_origin_credentials(
        dir.path(),
        pid,
        &["https://z-lib.by".to_owned()],
        &cookies,
        &BTreeMap::new(),
    )
    .unwrap();
    clear_plugin_auth_cookies(dir.path(), pid).unwrap();
    assert!(!has_origin_cookies(dir.path(), pid));
    assert_eq!(
        load_remembered_form(dir.path(), pid, &allowed)
            .unwrap()
            .and_then(|m| m.get("email").cloned())
            .as_deref(),
        Some("reader@example.com")
    );

    // Clearing remembered form removes the vault file once nothing else remains.
    clear_remembered_form(dir.path(), pid).unwrap();
    assert!(load_remembered_form(dir.path(), pid, &allowed).unwrap().is_none());
    assert!(!vault_path(dir.path(), pid).unwrap().exists());

    // Control characters in credentials are rejected.
    let mut bad = BTreeMap::new();
    bad.insert("email".to_owned(), "a\nb@example.com".to_owned());
    assert!(save_remembered_form(dir.path(), pid, &allowed, &bad).is_err());
}
