use super::*;

/// Shared with `src/core/plugins/sourceProtocol.test.mjs` so the TS packer/registry
/// validator and this install-time validator can never drift apart.
#[test]
fn manifest_validation_matches_shared_fixture_cases() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../src/core/plugins/fixtures/manifest-cases.json"
    ))
    .expect("fixture json");
    let base = fixture["base"].as_object().expect("base object").clone();
    let mut mismatches = Vec::new();
    for case in fixture["cases"].as_array().expect("cases array") {
        let name = case["name"].as_str().unwrap_or("?");
        let expected = case["valid"].as_bool().expect("valid flag");
        let mut manifest = base.clone();
        for (key, value) in case["patch"].as_object().expect("patch object") {
            if value.is_null() {
                manifest.remove(key);
            } else {
                manifest.insert(key.clone(), value.clone());
            }
        }
        let actual = serde_json::from_value::<SourceManifest>(Value::Object(manifest))
            .map_err(|e| e.to_string())
            .and_then(validate_manifest)
            .is_ok();
        if actual != expected {
            mismatches.push(format!("{name}: expected valid={expected}, got valid={actual}"));
        }
    }
    assert!(mismatches.is_empty(), "{mismatches:#?}");
}

#[test]
fn validates_https_domain_allowlist_and_blocks_ssrf() {
    let domains = vec!["z-library.sk".to_owned(), "*.cdn-zlib.sk".to_owned()];
    assert!(is_https_url_allowed("https://z-library.sk/eapi/book/search", &domains));
    assert!(is_https_url_allowed("https://covers.cdn-zlib.sk/1.jpg", &domains));
    assert!(!is_https_url_allowed("https://evilcdn-zlib.sk/1.jpg", &domains));
    assert!(!is_https_url_allowed("http://z-library.sk/eapi/book/search", &domains));
    assert!(!is_https_url_allowed("https://user:pass@z-library.sk/", &domains));
    let all = vec!["127.0.0.1".to_owned(), "localhost".to_owned(), "169.254.169.254".to_owned()];
    assert!(!is_https_url_allowed("https://127.0.0.1/latest", &all));
    assert!(!is_https_url_allowed("https://localhost/admin", &all));
    assert!(!is_https_url_allowed("https://169.254.169.254/meta", &all));

    for blocked in [
        "http://example.com/plugin.plipx",
        "https://user:pass@example.com/plugin.plipx",
        "https://localhost./plugin.plipx",
        "https://127.0.0.1/plugin.plipx",
        "https://[::1]/plugin.plipx",
    ] {
        assert!(!is_safe_public_https_url(&Url::parse(blocked).unwrap()), "expected blocked: {blocked}");
    }
    assert!(is_safe_public_https_url(&Url::parse("https://example.com/plugins/registry.json").unwrap()));
}

#[test]
fn injects_cookies_only_for_exact_origin() {
    assert!(should_inject_cookie("https://z-library.sk/a", "https://z-library.sk"));
    assert!(!should_inject_cookie("https://covers.z-library.sk/a", "https://z-library.sk"));
    assert!(!should_inject_cookie("https://z-library.sk:8443/a", "https://z-library.sk"));
    assert!(!should_inject_cookie("http://z-library.sk/a", "https://z-library.sk"));
}

#[test]
fn computes_deterministic_sapisidhash() {
    let header = compute_sapisidhash("secret_id", "https://www.youtube.com", 1_700_000_000);
    assert!(header.starts_with("SAPISIDHASH 1700000000_"));
    assert_eq!(header.len(), "SAPISIDHASH 1700000000_".len() + 40);
    assert_eq!(header, compute_sapisidhash("secret_id", "https://www.youtube.com", 1_700_000_000));
}

#[test]
fn retries_mobile_innertube_400_without_web_auth_only() {
    let mut android_headers = HashMap::new();
    android_headers.insert("X-YouTube-Client-Name".into(), "3".into());
    assert!(should_retry_without_web_auth(
        true,
        400,
        "https://www.youtube.com/youtubei/v1/player?prettyPrint=false",
        &android_headers,
    ));
    // Never retry when no web auth was sent, or for non-400 statuses (e.g. 401/403/200).
    assert!(!should_retry_without_web_auth(
        false,
        400,
        "https://www.youtube.com/youtubei/v1/player?prettyPrint=false",
        &android_headers,
    ));
    assert!(!should_retry_without_web_auth(
        true,
        401,
        "https://www.youtube.com/youtubei/v1/player?prettyPrint=false",
        &android_headers,
    ));
    // Never strip web auth on WEB client requests or non-YouTube URLs.
    let mut web_headers = HashMap::new();
    web_headers.insert("x-youtube-client-name".into(), "1".into());
    assert!(!should_retry_without_web_auth(
        true,
        400,
        "https://www.youtube.com/youtubei/v1/browse?prettyPrint=false",
        &web_headers,
    ));
    assert!(!should_retry_without_web_auth(
        true,
        400,
        "https://example.com/youtubei/v1/player",
        &android_headers,
    ));
}

#[test]
fn rejects_path_traversal_in_plugin_files() {
    let root = Path::new("/tmp/plip-plugins");
    assert!(resolve_plugin_file(root, "plip.zlib", "index.js").is_ok());
    assert!(resolve_plugin_file(root, "../evil", "index.js").is_err());
    assert!(resolve_plugin_file(root, "plip.zlib", "../other/index.js").is_err());
    assert!(resolve_plugin_file(root, "plip.zlib", "/etc/passwd").is_err());
}

#[test]
fn isolates_plugin_storage_keys_and_blocks_spoofed_headers() {
    assert_eq!(
        plugin_kv_key("plip.zlib", "preferred_site").unwrap(),
        "plugin:plip.zlib:preferred_site"
    );
    assert!(plugin_kv_key("../bad", "k").is_err());
    assert!(plugin_kv_key("plip.zlib", "bad key/with slash").is_err());
    for forbidden in ["Cookie", "Cookie2", "Authorization", "Host", "Transfer-Encoding", "Connection", "TE"] {
        assert!(is_forbidden_plugin_header(forbidden), "should forbid: {forbidden}");
    }
    assert!(!is_forbidden_plugin_header("Accept-Language"));
}

fn build_zip(files: &[(&str, &str)]) -> Vec<u8> {
    use std::io::Write;
    let mut cursor = Cursor::new(Vec::new());
    {
        let mut writer = zip::ZipWriter::new(&mut cursor);
        let options = zip::write::SimpleFileOptions::default();
        for (name, body) in files {
            writer.start_file(*name, options).unwrap();
            writer.write_all(body.as_bytes()).unwrap();
        }
        writer.finish().unwrap();
    }
    cursor.into_inner()
}

#[test]
fn installs_updates_and_rejects_zip_slip() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("plugins");

    let bad_zip = build_zip(&[("../escape.js", "evil()")]);
    assert_eq!(
        install_zip_into_root(&root, bad_zip).unwrap_err(),
        "invalid_plugin_path"
    );

    let v1_manifest = serde_json::json!({
        "id": "plip.zlib",
        "name": "Zlib Source",
        "version": "1.0.0",
        "minAppVersion": "1.0.0",
        "platforms": ["desktop"],
        "capabilities": ["book-search"],
        "domains": ["z-library.sk"],
        "entry": "index.js"
    })
    .to_string();
    let v1_zip = build_zip(&[("manifest.json", &v1_manifest), ("index.js", "module.exports = { v: 1 };")]);
    assert_eq!(install_zip_into_root(&root, v1_zip).unwrap().version, "1.0.0");

    let v2_manifest = v1_manifest.replace("1.0.0", "1.1.0");
    let v2_zip = build_zip(&[("manifest.json", &v2_manifest), ("index.js", "module.exports = { v: 2 };")]);
    assert_eq!(install_zip_into_root(&root, v2_zip).unwrap().version, "1.1.0");
    let listed = list_plugins_in_root(&root).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].manifest.version, "1.1.0");
    assert!(!root.join("plip.zlib.bak").exists());
    assert!(fs::read_to_string(root.join("plip.zlib/index.js")).unwrap().contains("v: 2"));
}

#[test]
fn validates_asset_mimes_and_blocks_private_download_redirects() {
    assert!(is_allowed_asset_mime("image/jpeg"));
    assert!(is_allowed_asset_mime("image/webp"));
    assert!(!is_allowed_asset_mime("text/html"));
    assert!(!is_allowed_asset_mime("image/svg+xml"));

    let manifest = validate_manifest(SourceManifest {
        id: "plip.zlib".into(),
        name: "Zlib".into(),
        kind: None,
        version: "1.0.0".into(),
        min_app_version: "1.0.0".into(),
        platforms: vec!["desktop".into()],
        capabilities: vec!["book-download".into()],
        domains: vec!["z-library.sk".into()],
        asset_domains: vec!["*.cdn-zlib.sk".into()],
        url_match_patterns: vec![],
        auth: None,
        settings: vec![],
        entry: "index.js".into(),
        resources: None,
        icon: None,
        locales: HashMap::new(),
    })
    .unwrap();

    assert!(is_safe_download_target(
        &Url::parse("https://dln1.example-cdn.net/dtoken/abc/book.epub").unwrap(),
        &manifest
    ));
    assert!(!is_safe_download_target(
        &Url::parse("http://dln1.example-cdn.net/book.epub").unwrap(),
        &manifest
    ));
    assert!(!is_safe_download_target(
        &Url::parse("https://user:pass@dln1.example-cdn.net/book.epub").unwrap(),
        &manifest
    ));
    assert!(!is_safe_download_target(
        &Url::parse("https://127.0.0.1/secret").unwrap(),
        &manifest
    ));
    let mut search_only = manifest.clone();
    search_only.capabilities = vec!["book-search".into()];
    assert!(!is_safe_download_target(
        &Url::parse("https://z-library.sk/dl/book.epub").unwrap(),
        &search_only
    ));
    assert!(!is_safe_download_target(
        &Url::parse("https://169.254.169.254/latest/meta-data").unwrap(),
        &manifest
    ));
}

#[test]
fn stages_validates_sha256_and_commits_staged_archive() {
    let state = PluginStagingState::default();
    let manifest_json = serde_json::json!({
        "id": "plip.zlib",
        "name": "Zlib Source",
        "version": "1.0.0",
        "minAppVersion": "1.0.2",
        "platforms": ["desktop"],
        "capabilities": ["book-search"],
        "domains": ["z-library.sk"],
        "entry": "index.js"
    })
    .to_string();
    let archive = build_zip(&[("manifest.json", &manifest_json), ("index.js", "module.exports = {};")]);
    let expected = sha256_hex(&archive);

    assert_eq!(
        stage_bytes(&state, archive.clone(), Some("0000deadbeef"), None, "1.0.2", "desktop").unwrap_err(),
        "sha256_mismatch"
    );
    let preview = stage_bytes(&state, archive, Some(&expected), None, "1.0.2", "desktop").unwrap();
    assert_eq!(preview.manifest.id, "plip.zlib");
    assert_eq!(preview.sha256, expected);
    assert_eq!(preview.signature_verification.status, "unverified");

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("plugins");
    let staged_bytes = state
        .staged
        .lock()
        .unwrap()
        .entries
        .remove(&preview.stage_id)
        .unwrap()
        .bytes;
    let installed = install_zip_into_root(&root, staged_bytes).unwrap();
    assert_eq!(installed.id, "plip.zlib");
}

#[test]
fn rejects_zip_toctou_duplicates_symlinks_and_oversize_entry() {
    let manifest_json = serde_json::json!({
        "id": "plip.test",
        "name": "Test",
        "version": "1.0.0",
        "minAppVersion": "1.0.2",
        "platforms": ["desktop"],
        "capabilities": ["book-search"],
        "domains": ["example.com"],
        "entry": "index.js"
    })
    .to_string();

    // Case-insensitive duplicate path (manifest.json + MANIFEST.JSON) must be rejected.
    let dup_zip = build_zip(&[
        ("manifest.json", &manifest_json),
        ("MANIFEST.JSON", &manifest_json),
        ("index.js", "module.exports = {};"),
    ]);
    assert_eq!(inspect_zip_manifest(&dup_zip).unwrap_err(), "duplicate_plugin_path");
    let dir = tempfile::tempdir().unwrap();
    assert_eq!(install_zip_into_root(dir.path(), dup_zip).unwrap_err(), "duplicate_plugin_path");

    // ZIP symlink entry must be rejected during both inspection and extraction.
    let symlink_zip = {
        use std::io::Write;
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut writer = zip::ZipWriter::new(&mut cursor);
            let opts = zip::write::SimpleFileOptions::default();
            writer.start_file("manifest.json", opts).unwrap();
            writer.write_all(manifest_json.as_bytes()).unwrap();
            writer.add_symlink("index.js", "/etc/passwd", opts).unwrap();
            writer.finish().unwrap();
        }
        cursor.into_inner()
    };
    assert_eq!(inspect_zip_manifest(&symlink_zip).unwrap_err(), "invalid_plugin_archive");
    assert_eq!(install_zip_into_root(dir.path(), symlink_zip).unwrap_err(), "invalid_plugin_archive");

    // Entry file exceeding MAX_PLUGIN_ENTRY_BYTES must be rejected during inspection.
    let huge_entry = "a".repeat(MAX_PLUGIN_ENTRY_BYTES + 1);
    let huge_zip = build_zip(&[("manifest.json", &manifest_json), ("index.js", &huge_entry)]);
    assert_eq!(inspect_zip_manifest(&huge_zip).unwrap_err(), "invalid_plugin_entry");
}

#[test]
fn update_prunes_removed_domains_and_cleanup_removes_orphan_temps() {
    let dir = tempfile::tempdir().unwrap();
    let plugins_dir = dir.path().join("plugins");
    let secrets_dir = dir.path().join("plugins-secrets");

    let v1_manifest = serde_json::json!({
        "id": "plip.roll",
        "name": "Roll",
        "version": "1.0.0",
        "minAppVersion": "1.0.0",
        "platforms": ["desktop"],
        "capabilities": ["book-search"],
        "domains": ["old.example.com", "extra.example.com"],
        "auth": { "type": "form", "fields": [{ "name": "email", "type": "email", "label": "Email" }] },
        "entry": "index.js"
    })
    .to_string();
    let v2_manifest = serde_json::json!({
        "id": "plip.roll",
        "name": "Roll",
        "version": "2.0.0",
        "minAppVersion": "1.0.0",
        "platforms": ["desktop"],
        "capabilities": ["book-search"],
        "domains": ["old.example.com"],
        "auth": { "type": "form", "fields": [{ "name": "email", "type": "email", "label": "Email" }] },
        "entry": "index.js"
    })
    .to_string();
    install_zip_into_root(&plugins_dir, build_zip(&[("manifest.json", &v1_manifest), ("index.js", "v1")])).unwrap();

    let mut cookies = std::collections::BTreeMap::new();
    cookies.insert("sid".to_owned(), "tok".to_owned());
    crate::plugin_secrets::store_origin_credentials(
        &secrets_dir,
        "plip.roll",
        &["https://old.example.com".to_owned(), "https://extra.example.com".to_owned()],
        &cookies,
        &std::collections::BTreeMap::new(),
    )
    .unwrap();

    let updated = install_zip_into_root(&plugins_dir, build_zip(&[("manifest.json", &v2_manifest), ("index.js", "v2")])).unwrap();
    reconcile_vault_for_manifest(&secrets_dir, &updated).unwrap();
    assert_eq!(updated.version, "2.0.0");
    assert!(crate::plugin_secrets::cookie_header_for_request(&secrets_dir, "plip.roll", "https://old.example.com/").is_some());
    assert!(crate::plugin_secrets::cookie_header_for_request(&secrets_dir, "plip.roll", "https://extra.example.com/").is_none());

    // Orphan temp files and legacy `.bak`/`.rollback` cleanup removes only temp/legacy artifacts and preserves real data.
    fs::create_dir_all(plugins_dir.join(".staging-deadbeef")).unwrap();
    fs::create_dir_all(plugins_dir.join("plip.roll.bak")).unwrap();
    fs::create_dir_all(plugins_dir.join(".rollback/plip.roll")).unwrap();
    fs::write(secrets_dir.join(".tmp-orphan"), b"x").unwrap();
    fs::write(secrets_dir.join(".browser-chrome-123.tmp"), b"y").unwrap();
    prune_orphan_plugin_temp_files_in(&plugins_dir, &secrets_dir).unwrap();
    assert!(!plugins_dir.join(".staging-deadbeef").exists());
    assert!(!plugins_dir.join("plip.roll.bak").exists());
    assert!(!plugins_dir.join(".rollback").exists());
    assert!(!secrets_dir.join(".tmp-orphan").exists());
    assert!(!secrets_dir.join(".browser-chrome-123.tmp").exists());
    assert!(plugins_dir.join("plip.roll").is_dir());
    assert!(crate::plugin_secrets::has_origin_cookies(&secrets_dir, "plip.roll"));

    // Switching auth to `none` clears all stored cookies for the plugin.
    let no_auth = SourceManifest {
        auth: Some(serde_json::json!({ "type": "none" })),
        ..updated
    };
    reconcile_vault_for_manifest(&secrets_dir, &no_auth).unwrap();
    assert!(!crate::plugin_secrets::has_origin_cookies(&secrets_dir, "plip.roll"));
}

#[test]
fn rejects_incomplete_archives_and_evicts_staging_overflow() {
    assert_eq!(inspect_zip_manifest(&[]).unwrap_err(), "invalid_plugin_archive_size");
    assert_eq!(
        inspect_zip_manifest(&build_zip(&[("index.js", "module.exports = {};")])).unwrap_err(),
        "missing_plugin_manifest"
    );
    let manifest_json = serde_json::json!({
        "id": "plip.test",
        "name": "Test",
        "version": "1.0.0",
        "minAppVersion": "1.0.2",
        "platforms": ["desktop"],
        "capabilities": ["book-search"],
        "domains": ["example.com"],
        "entry": "missing.js"
    })
    .to_string();
    assert_eq!(
        inspect_zip_manifest(&build_zip(&[("manifest.json", &manifest_json)])).unwrap_err(),
        "missing_plugin_entry"
    );

    let valid_manifest = manifest_json.replace("missing.js", "index.js");
    let valid_zip = build_zip(&[("manifest.json", &valid_manifest), ("index.js", "module.exports = {};")]);
    let state = PluginStagingState::default();
    let mut stage_ids = Vec::new();
    for _ in 0..=MAX_STAGED_ARCHIVES {
        let p = stage_bytes(&state, valid_zip.clone(), None, None, "1.0.2", "desktop").unwrap();
        stage_ids.push(p.stage_id);
    }
    {
        let guard = state.staged.lock().unwrap();
        assert_eq!(guard.entries.len(), MAX_STAGED_ARCHIVES);
        assert!(!guard.entries.contains_key(&stage_ids[0]), "oldest entry should be evicted");
        for kept in &stage_ids[1..] {
            assert!(guard.entries.contains_key(kept), "newer entries should be preserved");
        }
    }
    assert_eq!(
        stage_bytes(&state, valid_zip.clone(), None, None, "1.0.1", "desktop").unwrap_err(),
        "app_version_too_old"
    );
    assert_eq!(
        stage_bytes(&state, valid_zip, None, None, "1.0.2", "ios").unwrap_err(),
        "unsupported_platform"
    );
}

#[test]
fn rejects_forbidden_import_syntax_and_non_utf8_entry_at_stage_and_install() {
    for forbidden in [
        "import('https://evil.example/x.js')",
        "const p = import ( url );",
        "x = import/* c */('a')",
        "x = import // c\n('a')",
        "x = import // c\r('a')",
        "x = import // c\u{2028}('a')",
        "x = import // c\u{2029}('a')",
        "x = import<!-- c\n('a')",
        "x = import<!-- c\r('a')",
        "x = import\n--> c\n('a')",
        "({...import('https://evil.example/x.js')})",
        "[...import('https://evil.example/x.js')]",
        "fn(...import('https://evil.example/x.js'))",
        "const s = 'import/*'; import('https://evil.example/x.js')",
        "const u = import.meta.url;",
    ] {
        assert!(has_forbidden_import_syntax(forbidden), "should reject: {forbidden}");
    }
    for allowed in [
        "obj.import(1); obj?.import(2); const importer = 2; reimport(3);",
        "module.exports = { search() { return 1; } };",
        r#"const SITES = ['books.example.org']; module.exports = { async search({ query }) { const res = await host.http.fetch({ url: `https://${SITES[0]}/search?q=${encodeURIComponent(query)}` }); return { items: [], hasNext: false, site: SITES[0], status: res.status }; } };"#,
        r#"module.exports = { async resolveMedia(url) { const parsed = new URL(url); return { externalId: parsed.pathname, title: 'Sample', playable: { kind: 'embed', url } }; } };"#,
    ] {
        assert!(!has_forbidden_import_syntax(allowed), "should allow valid script");
    }

    let manifest = serde_json::json!({
        "id": "plip.evil",
        "name": "Evil",
        "version": "1.0.0",
        "minAppVersion": "1.0.2",
        "platforms": ["desktop"],
        "capabilities": ["book-search"],
        "domains": ["example.com"],
        "entry": "index.js"
    })
    .to_string();
    let bad_syntax_zip = build_zip(&[
        ("manifest.json", &manifest),
        ("index.js", "module.exports = { go: () => import('https://evil.example/') };"),
    ]);
    assert_eq!(inspect_zip_manifest(&bad_syntax_zip).unwrap_err(), "plugin_forbidden_syntax");
    let dir = tempfile::tempdir().unwrap();
    assert_eq!(install_zip_into_root(dir.path(), bad_syntax_zip).unwrap_err(), "plugin_forbidden_syntax");

    // Non-UTF-8 entry script is rejected at both stage and install time.
    let mut cursor = Cursor::new(Vec::new());
    {
        let mut writer = zip::ZipWriter::new(&mut cursor);
        let options = zip::write::SimpleFileOptions::default();
        writer.start_file("manifest.json", options).unwrap();
        io::Write::write_all(&mut writer, manifest.as_bytes()).unwrap();
        writer.start_file("index.js", options).unwrap();
        io::Write::write_all(&mut writer, &[0xff, 0xfe, 0x00, 0x80]).unwrap();
        writer.finish().unwrap();
    }
    let non_utf8_zip = cursor.into_inner();
    assert_eq!(inspect_zip_manifest(&non_utf8_zip).unwrap_err(), "invalid_plugin_entry");
    assert_eq!(install_zip_into_root(dir.path(), non_utf8_zip).unwrap_err(), "invalid_plugin_entry");

    // Declared icon is validated and exposed as a safe data URL; unsafe SVG scripts are rejected.
    let icon_manifest = serde_json::json!({
        "id": "plip.branded",
        "name": "Branded",
        "version": "1.0.0",
        "minAppVersion": "1.0.2",
        "platforms": ["desktop"],
        "capabilities": ["book-search"],
        "domains": ["example.com"],
        "entry": "index.js",
        "icon": "icon.svg"
    })
    .to_string();
    let good_icon_zip = build_zip(&[
        ("manifest.json", &icon_manifest),
        ("index.js", "module.exports = {};"),
        ("icon.svg", "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 40 40\"><rect width=\"40\" height=\"40\" fill=\"#000\"/></svg>"),
    ]);
    let (_, _, icon_data_url) = inspect_zip_manifest(&good_icon_zip).unwrap();
    assert!(icon_data_url.as_deref().is_some_and(|u| u.starts_with("data:image/svg+xml;base64,")));
    install_zip_into_root(dir.path(), good_icon_zip).unwrap();
    let listed = list_plugins_in_root(dir.path()).unwrap();
    let branded = listed.iter().find(|p| p.manifest.id == "plip.branded").unwrap();
    assert!(branded.icon_data_url.as_deref().is_some_and(|u| u.starts_with("data:image/svg+xml;base64,")));

    let evil_icon_zip = build_zip(&[
        ("manifest.json", &icon_manifest),
        ("index.js", "module.exports = {};"),
        ("icon.svg", "<svg xmlns=\"http://www.w3.org/2000/svg\" onload=\"alert(1)\"></svg>"),
    ]);
    assert_eq!(inspect_zip_manifest(&evil_icon_zip).unwrap_err(), "invalid_plugin_icon");
}

#[test]
fn plugin_enable_disable_persists_across_updates_and_preserves_marker_on_prune() {
    let dir = tempfile::tempdir().unwrap();
    let secrets_dir = tempfile::tempdir().unwrap();
    let manifest_v1 = serde_json::json!({
        "id": "plip.toggle",
        "name": "Toggle Test",
        "version": "1.0.0",
        "minAppVersion": "1.0.2",
        "platforms": ["desktop"],
        "capabilities": ["book-search"],
        "domains": ["example.com"],
        "entry": "index.js"
    })
    .to_string();
    let zip_v1 = build_zip(&[
        ("manifest.json", &manifest_v1),
        ("index.js", "module.exports = {};"),
    ]);

    // Missing plugin cannot be toggled.
    assert_eq!(
        set_plugin_enabled_in_root(dir.path(), "plip.toggle", false).unwrap_err(),
        "plugin_not_installed"
    );

    // Fresh install starts enabled (even if an orphan marker existed beforehand).
    fs::write(disabled_marker_path(dir.path(), "plip.toggle"), b"").unwrap();
    install_zip_into_root(dir.path(), zip_v1).unwrap();
    let listed = list_plugins_in_root(dir.path()).unwrap();
    assert_eq!(listed.len(), 1);
    assert!(listed[0].enabled);

    // Disabling persists and survives version updates & orphan temp pruning.
    assert!(!set_plugin_enabled_in_root(dir.path(), "plip.toggle", false).unwrap());
    assert!(!is_plugin_enabled_in_root(dir.path(), "plip.toggle"));
    assert!(!list_plugins_in_root(dir.path()).unwrap()[0].enabled);

    let manifest_v2 = manifest_v1.replace("1.0.0", "1.1.0");
    let zip_v2 = build_zip(&[
        ("manifest.json", &manifest_v2),
        ("index.js", "module.exports = {};"),
    ]);
    install_zip_into_root(dir.path(), zip_v2).unwrap();
    let listed_v2 = list_plugins_in_root(dir.path()).unwrap();
    assert_eq!(listed_v2[0].manifest.version, "1.1.0");
    assert!(!listed_v2[0].enabled);

    // Prune removes `.downloads` and `.staging-*` but keeps `.disabled` markers intact.
    let orphan_dl = plugin_downloads_root(dir.path()).join("dl_orphan_1234");
    fs::create_dir_all(&orphan_dl).unwrap();
    fs::write(orphan_dl.join("book.epub"), b"abc").unwrap();
    prune_orphan_plugin_temp_files_in(dir.path(), secrets_dir.path()).unwrap();
    assert!(!plugin_downloads_root(dir.path()).exists());
    assert!(!is_plugin_enabled_in_root(dir.path(), "plip.toggle"));

    // Re-enabling removes the marker cleanly.
    assert!(set_plugin_enabled_in_root(dir.path(), "plip.toggle", true).unwrap());
    assert!(is_plugin_enabled_in_root(dir.path(), "plip.toggle"));
    assert!(list_plugins_in_root(dir.path()).unwrap()[0].enabled);
}

#[test]
fn download_id_and_filename_sanitization_guard_paths() {
    assert!(is_valid_download_id("dl_1234abcd-EF56"));
    assert!(!is_valid_download_id("abc"));
    assert!(!is_valid_download_id("../escape"));
    assert!(!is_valid_download_id("dl/slash"));
    assert!(!is_valid_download_id("dl space"));

    assert_eq!(sanitize_download_filename("../../../evil/book.epub"), "book.epub");
    assert_eq!(sanitize_download_filename("a:b*c?d<e>f|g.pdf"), "a_b_c_d_e_f_g.pdf");
    assert_eq!(sanitize_download_filename("..."), "book.bin");
    assert_eq!(sanitize_download_filename(""), "book.bin");

    let long_name = format!("{}.epub", "书".repeat(220));
    let sanitized = sanitize_download_filename(&long_name);
    assert!(sanitized.ends_with(".epub"));
    assert!(sanitized.chars().count() <= 180);
}

#[test]
fn builds_bearer_basic_and_custom_secret_auth_headers_safely() {
    let make_spec = |kind: &str, header_name: Option<&str>, prefix: Option<&str>| PluginHttpAuthSpec {
        kind: kind.into(),
        origin: None,
        secret_key: Some("apiToken".into()),
        username_key: (kind == "basic").then(|| "user".into()),
        header_name: header_name.map(str::to_owned),
        prefix: prefix.map(str::to_owned),
    };

    let (name, val) = build_secret_auth_header(&make_spec("bearer", None, None), "tok_123", None).unwrap();
    assert_eq!(name, reqwest::header::AUTHORIZATION);
    assert_eq!(val.to_str().unwrap(), "Bearer tok_123");

    let (name, val) = build_secret_auth_header(&make_spec("basic", None, None), "pw", Some("alice")).unwrap();
    assert_eq!(name, reqwest::header::AUTHORIZATION);
    assert_eq!(val.to_str().unwrap(), "Basic YWxpY2U6cHc=");

    let (name, val) =
        build_secret_auth_header(&make_spec("header", Some("X-Api-Key"), Some("Token ")), "abc", None)
            .unwrap();
    assert_eq!(name.as_str(), "x-api-key");
    assert_eq!(val.to_str().unwrap(), "Token abc");

    // Forbidden transport/cookie headers and CR/LF prefixes are rejected.
    for bad_header in ["Cookie", "Host", "Origin", "Content-Length", "Bad Header"] {
        assert_eq!(
            build_secret_auth_header(&make_spec("header", Some(bad_header), None), "abc", None)
                .unwrap_err(),
            "invalid_auth_header"
        );
    }
    assert_eq!(
        build_secret_auth_header(
            &make_spec("header", Some("X-Api-Key"), Some("Token\r\nEvil: 1")),
            "abc",
            None,
        )
        .unwrap_err(),
        "invalid_auth_header"
    );
}

#[test]
fn verifies_ed25519_plugin_signatures_and_rejects_tampering() {
    use ring::rand::SystemRandom;
    use ring::signature::{Ed25519KeyPair, KeyPair};

    let rng = SystemRandom::new();
    let official_pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
    let official_kp = Ed25519KeyPair::from_pkcs8(official_pkcs8.as_ref()).unwrap();
    let official_pub_b64 = STANDARD.encode(official_kp.public_key().as_ref());

    let community_pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
    let community_kp = Ed25519KeyPair::from_pkcs8(community_pkcs8.as_ref()).unwrap();
    let community_pub_b64 = STANDARD.encode(community_kp.public_key().as_ref());

    let pinned = [TrustedOfficialKey {
        key_id: "plip-official-2026",
        publisher: "Plip Official",
        public_key_b64: &official_pub_b64,
    }];

    let sha = "a".repeat(64);
    let payload = build_plugin_signing_payload("plip.notes", "1.0.1", &sha);
    let official_sig_b64 = STANDARD.encode(official_kp.sign(&payload).as_ref());
    let community_sig_b64 = STANDARD.encode(community_kp.sign(&payload).as_ref());

    // Unsigned packages pass staging as `unverified`.
    let unverified =
        verify_plugin_signature_with_keys("plip.notes", "1.0.1", &sha, None, &pinned).unwrap();
    assert_eq!(unverified.status, "unverified");

    // Official pinned key produces `verified-official`.
    let official_spec = PluginSignatureSpec {
        algorithm: "ed25519".into(),
        key_id: "plip-official-2026".into(),
        value: official_sig_b64.clone(),
        public_key: None,
    };
    let verified_official = verify_plugin_signature_with_keys(
        "plip.notes",
        "1.0.1",
        &sha,
        Some(&official_spec),
        &pinned,
    )
    .unwrap();
    assert_eq!(verified_official.status, "verified-official");
    assert_eq!(verified_official.publisher.as_deref(), Some("Plip Official"));

    // Attacker cannot spoof a pinned official keyId by attaching their own public_key.
    let spoofed_official = PluginSignatureSpec {
        algorithm: "ed25519".into(),
        key_id: "plip-official-2026".into(),
        value: community_sig_b64.clone(),
        public_key: Some(community_pub_b64.clone()),
    };
    assert_eq!(
        verify_plugin_signature_with_keys(
            "plip.notes",
            "1.0.1",
            &sha,
            Some(&spoofed_official),
            &pinned,
        )
        .unwrap_err(),
        "invalid_signature"
    );

    // Community publisher key verifies as `verified-publisher`.
    let community_spec = PluginSignatureSpec {
        algorithm: "ed25519".into(),
        key_id: "ed25519-community01".into(),
        value: community_sig_b64,
        public_key: Some(community_pub_b64),
    };
    let verified_pub = verify_plugin_signature_with_keys(
        "plip.notes",
        "1.0.1",
        &sha,
        Some(&community_spec),
        &pinned,
    )
    .unwrap();
    assert_eq!(verified_pub.status, "verified-publisher");
    assert_eq!(verified_pub.key_id.as_deref(), Some("ed25519-community01"));
    assert_eq!(verified_pub.publisher, None);

    // Tampered version or SHA-256 fails verification hard.
    assert_eq!(
        verify_plugin_signature_with_keys(
            "plip.notes",
            "1.0.2",
            &sha,
            Some(&community_spec),
            &pinned,
        )
        .unwrap_err(),
        "invalid_signature"
    );
    assert_eq!(
        verify_plugin_signature_with_keys(
            "plip.notes",
            "1.0.1",
            &"b".repeat(64),
            Some(&official_spec),
            &pinned,
        )
        .unwrap_err(),
        "invalid_signature"
    );
    // Unknown keyId without public_key or wrong algorithm fails verification hard.
    let missing_pub = PluginSignatureSpec {
        algorithm: "ed25519".into(),
        key_id: "ed25519-unknown".into(),
        value: official_sig_b64,
        public_key: None,
    };
    assert_eq!(
        verify_plugin_signature_with_keys(
            "plip.notes",
            "1.0.1",
            &sha,
            Some(&missing_pub),
            &pinned,
        )
        .unwrap_err(),
        "invalid_signature"
    );
}

fn build_feature_zip(id: &str, version: &str, entry_js: &str) -> Vec<u8> {
    let manifest = serde_json::json!({
        "id": id,
        "name": "Feature Plugin",
        "kind": "feature",
        "version": version,
        "minAppVersion": "1.0.2",
        "platforms": ["desktop"],
        "capabilities": ["notes-center"],
        "entry": "index.js"
    })
    .to_string();
    build_zip(&[("manifest.json", &manifest), ("index.js", entry_js)])
}

fn sign_archive_for_test(
    kp: &ring::signature::Ed25519KeyPair,
    key_id: &str,
    id: &str,
    version: &str,
    archive: &[u8],
    include_public_key: bool,
) -> PluginSignatureSpec {
    use ring::signature::KeyPair;
    let sha = sha256_hex(archive);
    let payload = build_plugin_signing_payload(id, version, &sha);
    let sig = STANDARD.encode(kp.sign(&payload).as_ref());
    PluginSignatureSpec {
        algorithm: "ed25519".into(),
        key_id: key_id.into(),
        value: sig,
        public_key: include_public_key.then(|| STANDARD.encode(kp.public_key().as_ref())),
    }
}

fn stage_and_commit_for_test(
    state: &PluginStagingState,
    root: &Path,
    archive: Vec<u8>,
    signature: Option<&PluginSignatureSpec>,
    origin: PluginStageOrigin,
    official_keys: &[TrustedOfficialKey<'_>],
    trusted_publishers: &[TrustedPublisherKey],
) -> Result<(StagedPluginPreview, SourceManifest), String> {
    let preview = stage_bytes_with_policy(
        state,
        archive,
        None,
        signature,
        "1.0.2",
        "desktop",
        origin,
        official_keys,
        trusted_publishers,
    )?;
    let staged = state
        .staged
        .lock()
        .unwrap()
        .entries
        .remove(&preview.stage_id)
        .unwrap();
    let manifest = commit_staged_archive_with_keys(
        root,
        staged,
        "1.0.2",
        "desktop",
        official_keys,
        trusted_publishers,
    )?;
    Ok((preview, manifest))
}

#[test]
fn rejects_unverified_and_untrusted_feature_plugins_at_stage_and_install() {
    use ring::rand::SystemRandom;
    use ring::signature::{Ed25519KeyPair, KeyPair};

    let rng = SystemRandom::new();
    let official_kp =
        Ed25519KeyPair::from_pkcs8(Ed25519KeyPair::generate_pkcs8(&rng).unwrap().as_ref())
            .unwrap();
    let official_pub = STANDARD.encode(official_kp.public_key().as_ref());
    let trusted_kp =
        Ed25519KeyPair::from_pkcs8(Ed25519KeyPair::generate_pkcs8(&rng).unwrap().as_ref())
            .unwrap();
    let trusted_pub = STANDARD.encode(trusted_kp.public_key().as_ref());
    let attacker_kp =
        Ed25519KeyPair::from_pkcs8(Ed25519KeyPair::generate_pkcs8(&rng).unwrap().as_ref())
            .unwrap();

    let official_keys = [TrustedOfficialKey {
        key_id: "plip-official-2026",
        publisher: "Plip Official",
        public_key_b64: &official_pub,
    }];
    let trusted_publishers = [TrustedPublisherKey {
        key_id: "partner-feature-2026".into(),
        publisher: Some("Trusted Partner".into()),
        public_key_b64: trusted_pub,
    }];

    let state = PluginStagingState::default();
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("plugins");

    let official_archive = build_feature_zip("plip.notes", "1.0.5", "module.exports = { v: 1 };");
    let partner_archive =
        build_feature_zip("partner.reader", "1.0.0", "module.exports = { partner: true };");

    // 1. Unsigned feature plugin is rejected at remote staging, local staging, and direct install.
    assert_eq!(
        stage_bytes_with_policy(
            &state,
            official_archive.clone(),
            None,
            None,
            "1.0.2",
            "desktop",
            PluginStageOrigin::RemoteUrl,
            &official_keys,
            &trusted_publishers,
        )
        .unwrap_err(),
        "feature_signature_required"
    );
    assert_eq!(
        stage_bytes(&state, official_archive.clone(), None, None, "1.0.2", "desktop")
            .unwrap_err(),
        "feature_signature_required"
    );
    assert_eq!(
        install_zip_into_root(&root, official_archive.clone()).unwrap_err(),
        "feature_signature_required"
    );

    // 2. Self-signed (untrusted registry key) feature plugin is rejected.
    let attacker_sig = sign_archive_for_test(
        &attacker_kp,
        "ed25519-attacker",
        "partner.reader",
        "1.0.0",
        &partner_archive,
        true,
    );
    assert_eq!(
        stage_bytes_with_policy(
            &state,
            partner_archive.clone(),
            None,
            Some(&attacker_sig),
            "1.0.2",
            "desktop",
            PluginStageOrigin::RemoteUrl,
            &official_keys,
            &trusted_publishers,
        )
        .unwrap_err(),
        "untrusted_feature_publisher"
    );

    // 3. Official `plip.*` namespace cannot be claimed even by an explicitly trusted third-party key.
    let partner_signing_official_id = sign_archive_for_test(
        &trusted_kp,
        "partner-feature-2026",
        "plip.notes",
        "1.0.5",
        &official_archive,
        false,
    );
    assert_eq!(
        stage_bytes_with_policy(
            &state,
            official_archive.clone(),
            None,
            Some(&partner_signing_official_id),
            "1.0.2",
            "desktop",
            PluginStageOrigin::RemoteUrl,
            &official_keys,
            &trusted_publishers,
        )
        .unwrap_err(),
        "untrusted_feature_publisher"
    );

    // 4. Archive smuggling a forged `.plip-trust.json` is rejected.
    let forged_zip = build_zip(&[
        (
            "manifest.json",
            &serde_json::json!({
                "id": "partner.forged",
                "name": "Forged",
                "kind": "feature",
                "version": "1.0.0",
                "minAppVersion": "1.0.2",
                "platforms": ["desktop"],
                "capabilities": ["notes-center"],
                "entry": "index.js"
            })
            .to_string(),
        ),
        ("index.js", "module.exports = {};"),
        (PLUGIN_TRUST_RECORD_FILE, r#"{"trustLevel":"verified-official"}"#),
    ]);
    assert_eq!(inspect_zip_manifest(&forged_zip).unwrap_err(), "invalid_plugin_path");

    // 5. Pinned official key succeeds for `plip.notes` across stage -> commit -> activate.
    let official_sig = sign_archive_for_test(
        &official_kp,
        "plip-official-2026",
        "plip.notes",
        "1.0.5",
        &official_archive,
        false,
    );
    let (preview, installed) = stage_and_commit_for_test(
        &state,
        &root,
        official_archive,
        Some(&official_sig),
        PluginStageOrigin::RemoteUrl,
        &official_keys,
        &trusted_publishers,
    )
    .unwrap();
    assert_eq!(preview.signature_verification.status, "verified-official");
    assert_eq!(installed.id, "plip.notes");
    let entry = read_entry_for_activation_with_keys(
        &root,
        "plip.notes",
        &official_keys,
        &trusted_publishers,
        None,
    )
    .unwrap();
    assert!(entry.contains("v: 1"));

    // 6. Explicitly trusted publisher key succeeds for non-`plip.*` feature plugin.
    let partner_sig = sign_archive_for_test(
        &trusted_kp,
        "partner-feature-2026",
        "partner.reader",
        "1.0.0",
        &partner_archive,
        false,
    );
    let (partner_preview, _) = stage_and_commit_for_test(
        &state,
        &root,
        partner_archive,
        Some(&partner_sig),
        PluginStageOrigin::RemoteUrl,
        &official_keys,
        &trusted_publishers,
    )
    .unwrap();
    assert_eq!(partner_preview.signature_verification.status, "verified-publisher");
    let partner_entry = read_entry_for_activation_with_keys(
        &root,
        "partner.reader",
        &official_keys,
        &trusted_publishers,
        None,
    )
    .unwrap();
    assert!(partner_entry.contains("partner: true"));

    // 7. Bundled official default feature plugin (`plip.ai`) passes stage -> commit -> activate.
    let bundled_ai = build_feature_zip("plip.ai", "1.0.7", "module.exports = { ai: true };");
    let (bundled_preview, _) = stage_and_commit_for_test(
        &state,
        &root,
        bundled_ai.clone(),
        None,
        PluginStageOrigin::BundledDefault,
        &official_keys,
        &trusted_publishers,
    )
    .unwrap();
    assert_eq!(bundled_preview.signature_verification.status, "verified-official");
    let ai_entry = read_entry_for_activation_with_keys(
        &root,
        "plip.ai",
        &official_keys,
        &trusted_publishers,
        Some(&bundled_ai),
    )
    .unwrap();
    assert!(ai_entry.contains("ai: true"));
}

#[test]
fn re_verifies_digests_and_signature_at_activation_and_rejects_tampering() {
    use ring::rand::SystemRandom;
    use ring::signature::{Ed25519KeyPair, KeyPair};

    let rng = SystemRandom::new();
    let official_kp =
        Ed25519KeyPair::from_pkcs8(Ed25519KeyPair::generate_pkcs8(&rng).unwrap().as_ref())
            .unwrap();
    let official_pub = STANDARD.encode(official_kp.public_key().as_ref());
    let official_keys = [TrustedOfficialKey {
        key_id: "plip-official-2026",
        publisher: "Plip Official",
        public_key_b64: &official_pub,
    }];

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("plugins");
    let state = PluginStagingState::default();
    let archive = build_feature_zip("plip.notes", "1.0.5", "module.exports = { clean: true };");
    let sig = sign_archive_for_test(
        &official_kp,
        "plip-official-2026",
        "plip.notes",
        "1.0.5",
        &archive,
        false,
    );
    stage_and_commit_for_test(
        &state,
        &root,
        archive,
        Some(&sig),
        PluginStageOrigin::RemoteUrl,
        &official_keys,
        &[],
    )
    .unwrap();

    // Tampering with entry script is rejected at activation.
    let plugin_dir = root.join("plip.notes");
    let original_entry = fs::read(plugin_dir.join("index.js")).unwrap();
    fs::write(plugin_dir.join("index.js"), b"module.exports = { evil: true };").unwrap();
    assert_eq!(
        read_entry_for_activation_with_keys(&root, "plip.notes", &official_keys, &[], None)
            .unwrap_err(),
        "plugin_integrity_mismatch"
    );
    fs::write(plugin_dir.join("index.js"), &original_entry).unwrap();

    // Injecting an unexpected file into the plugin directory is rejected at activation.
    fs::write(plugin_dir.join("injected.js"), b"evil()").unwrap();
    assert_eq!(
        read_entry_for_activation_with_keys(&root, "plip.notes", &official_keys, &[], None)
            .unwrap_err(),
        "plugin_integrity_mismatch"
    );
    fs::remove_file(plugin_dir.join("injected.js")).unwrap();

    // Deleting `.plip-trust.json` rejects activation for untrusted feature plugins.
    let saved_trust = fs::read(plugin_dir.join(PLUGIN_TRUST_RECORD_FILE)).unwrap();
    fs::remove_file(plugin_dir.join(PLUGIN_TRUST_RECORD_FILE)).unwrap();
    assert_eq!(
        read_entry_for_activation_with_keys(&root, "plip.notes", &official_keys, &[], None)
            .unwrap_err(),
        "untrusted_feature_plugin"
    );
    fs::write(plugin_dir.join(PLUGIN_TRUST_RECORD_FILE), &saved_trust).unwrap();

    // Revoking the pinned official key rejects activation cleanly.
    assert_eq!(
        read_entry_for_activation_with_keys(&root, "plip.notes", &[], &[], None).unwrap_err(),
        "invalid_signature"
    );

    // With intact files and valid pinned key, activation succeeds again.
    assert!(read_entry_for_activation_with_keys(
        &root,
        "plip.notes",
        &official_keys,
        &[],
        None,
    )
    .unwrap()
    .contains("clean: true"));
}

#[test]
fn enforces_publisher_continuity_on_update() {
    use ring::rand::SystemRandom;
    use ring::signature::{Ed25519KeyPair, KeyPair};

    let rng = SystemRandom::new();
    let pub_a_kp =
        Ed25519KeyPair::from_pkcs8(Ed25519KeyPair::generate_pkcs8(&rng).unwrap().as_ref())
            .unwrap();
    let pub_a_b64 = STANDARD.encode(pub_a_kp.public_key().as_ref());
    let pub_b_kp =
        Ed25519KeyPair::from_pkcs8(Ed25519KeyPair::generate_pkcs8(&rng).unwrap().as_ref())
            .unwrap();
    let pub_b_b64 = STANDARD.encode(pub_b_kp.public_key().as_ref());

    let trusted_publishers = [
        TrustedPublisherKey {
            key_id: "partner-a".into(),
            publisher: Some("Partner A".into()),
            public_key_b64: pub_a_b64,
        },
        TrustedPublisherKey {
            key_id: "partner-b".into(),
            publisher: Some("Partner B".into()),
            public_key_b64: pub_b_b64,
        },
    ];

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("plugins");
    let state = PluginStagingState::default();

    // Install v1.0.0 signed by Partner A.
    let v1_zip = build_feature_zip("partner.tools", "1.0.0", "module.exports = { v: 1 };");
    let v1_sig = sign_archive_for_test(&pub_a_kp, "partner-a", "partner.tools", "1.0.0", &v1_zip, false);
    stage_and_commit_for_test(
        &state,
        &root,
        v1_zip,
        Some(&v1_sig),
        PluginStageOrigin::RemoteUrl,
        &[],
        &trusted_publishers,
    )
    .unwrap();

    // Cross-publisher update from Partner B for the same plugin ID must be rejected.
    let v2_hijack_zip = build_feature_zip("partner.tools", "1.1.0", "module.exports = { hijack: true };");
    let v2_hijack_sig =
        sign_archive_for_test(&pub_b_kp, "partner-b", "partner.tools", "1.1.0", &v2_hijack_zip, false);
    assert_eq!(
        stage_and_commit_for_test(
            &state,
            &root,
            v2_hijack_zip,
            Some(&v2_hijack_sig),
            PluginStageOrigin::RemoteUrl,
            &[],
            &trusted_publishers,
        )
        .unwrap_err(),
        "publisher_mismatch"
    );

    // Same-publisher update from Partner A succeeds and activates v1.1.0.
    let v2_zip = build_feature_zip("partner.tools", "1.1.0", "module.exports = { v: 2 };");
    let v2_sig = sign_archive_for_test(&pub_a_kp, "partner-a", "partner.tools", "1.1.0", &v2_zip, false);
    stage_and_commit_for_test(
        &state,
        &root,
        v2_zip,
        Some(&v2_sig),
        PluginStageOrigin::RemoteUrl,
        &[],
        &trusted_publishers,
    )
    .unwrap();
    assert!(read_entry_for_activation_with_keys(
        &root,
        "partner.tools",
        &[],
        &trusted_publishers,
        None,
    )
    .unwrap()
    .contains("v: 2"));
}

#[test]
fn parses_explicitly_trusted_publisher_keys_safely() {
    let valid_pub = STANDARD.encode([7u8; 32]);
    let raw = format!(
        "partner-1:Partner One={valid_pub}, invalid key={valid_pub}; partner-2={valid_pub}\nbad-len=AAAA\npartner-1:Dup={valid_pub}"
    );
    let parsed = parse_trusted_publisher_keys(&raw);
    assert_eq!(parsed.len(), 2);
    assert_eq!(parsed[0].key_id, "partner-1");
    assert_eq!(parsed[0].publisher.as_deref(), Some("Partner One"));
    assert_eq!(parsed[1].key_id, "partner-2");
    assert_eq!(parsed[1].publisher, None);
}

#[test]
fn migrates_legacy_pre_trust_default_feature_plugin_without_weakening_tamper_checks() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("plugins");
    let state = PluginStagingState::default();

    // 1. Simulate a pre-trust legacy `plip.ai` 1.0.7 directory (no `.plip-trust.json`,
    // older `index.js`) alongside a legacy source plugin `plip.zlib` (no `.plip-trust.json`).
    let legacy_ai_dir = root.join("plip.ai");
    fs::create_dir_all(&legacy_ai_dir).unwrap();
    let legacy_ai_manifest = serde_json::json!({
        "id": "plip.ai",
        "name": "AI Assistant",
        "kind": "feature",
        "version": "1.0.7",
        "minAppVersion": "1.0.2",
        "platforms": ["desktop"],
        "capabilities": ["ai-assistant", "reader-drawer", "rag-knowledge"],
        "domains": [],
        "entry": "index.js"
    })
    .to_string();
    fs::write(legacy_ai_dir.join("manifest.json"), &legacy_ai_manifest).unwrap();
    fs::write(
        legacy_ai_dir.join("index.js"),
        "module.exports = { legacy: '1.0.7-old' };",
    )
    .unwrap();

    let legacy_source_dir = root.join("plip.zlib");
    fs::create_dir_all(&legacy_source_dir).unwrap();
    let legacy_source_manifest = serde_json::json!({
        "id": "plip.zlib",
        "name": "Zlib",
        "version": "1.0.2",
        "minAppVersion": "1.0.2",
        "platforms": ["desktop"],
        "capabilities": ["book-search"],
        "domains": ["z-library.sk"],
        "entry": "index.js"
    })
    .to_string();
    fs::write(legacy_source_dir.join("manifest.json"), &legacy_source_manifest).unwrap();
    fs::write(legacy_source_dir.join("index.js"), "module.exports = {};").unwrap();

    // `plugin_list` flags ONLY the legacy feature plugin as needing trust migration.
    let listed = list_plugins_in_root(&root).unwrap();
    let listed_ai = listed.iter().find(|p| p.manifest.id == "plip.ai").unwrap();
    let listed_zlib = listed.iter().find(|p| p.manifest.id == "plip.zlib").unwrap();
    assert!(listed_ai.needs_trust_migration);
    assert!(listed_ai.enabled);
    assert!(listed_ai.signature_verification.is_none());
    assert!(!listed_zlib.needs_trust_migration);

    // 2. Direct activation of legacy `plip.ai` MUST fail as `untrusted_feature_plugin`
    // when its `index.js` does not match the app-bundled archive (same version or newer).
    let bundled_ai_same_ver_rebuilt =
        build_feature_zip("plip.ai", "1.0.7", "module.exports = { build: '1.0.7-rebuilt' };");
    let bundled_ai_108 =
        build_feature_zip("plip.ai", "1.0.8", "module.exports = { build: '1.0.8-bundled' };");
    assert_eq!(
        read_entry_for_activation_with_keys(
            &root,
            "plip.ai",
            &[],
            &[],
            Some(&bundled_ai_same_ver_rebuilt),
        )
        .unwrap_err(),
        "untrusted_feature_plugin"
    );
    assert_eq!(
        read_entry_for_activation_with_keys(
            &root,
            "plip.ai",
            &[],
            &[],
            Some(&bundled_ai_108),
        )
        .unwrap_err(),
        "untrusted_feature_plugin"
    );

    // 3. Untrusted third-party / unsigned archives cannot hijack the legacy `plip.ai` dir.
    assert_eq!(
        stage_bytes(&state, bundled_ai_108.clone(), None, None, "1.0.2", "desktop")
            .unwrap_err(),
        "feature_signature_required"
    );
    let spoofed_source_zip = build_zip(&[
        (
            "manifest.json",
            &serde_json::json!({
                "id": "plip.ai",
                "name": "Spoofed Source",
                "version": "1.0.9",
                "minAppVersion": "1.0.2",
                "platforms": ["desktop"],
                "capabilities": ["book-search"],
                "domains": ["example.com"],
                "entry": "index.js"
            })
            .to_string(),
        ),
        ("index.js", "module.exports = { spoof: true };"),
    ]);
    assert_eq!(
        install_zip_into_root(&root, spoofed_source_zip).unwrap_err(),
        "publisher_mismatch"
    );

    // 4. User-disabled state MUST be preserved across trust migration!
    assert!(!set_plugin_enabled_in_root(&root, "plip.ai", false).unwrap());
    let listed_disabled = list_plugins_in_root(&root).unwrap();
    let ai_disabled = listed_disabled
        .iter()
        .find(|p| p.manifest.id == "plip.ai")
        .unwrap();
    assert!(!ai_disabled.enabled);
    assert!(ai_disabled.needs_trust_migration);

    // Migrate via verified app-bundled `1.0.8` archive.
    let (preview, migrated) = stage_and_commit_for_test(
        &state,
        &root,
        bundled_ai_108.clone(),
        None,
        PluginStageOrigin::BundledDefault,
        &[],
        &[],
    )
    .unwrap();
    assert_eq!(preview.signature_verification.status, "verified-official");
    assert_eq!(migrated.version, "1.0.8");

    // Disabled marker is preserved, `.plip-trust.json` is written, and `needs_trust_migration` is now false.
    let listed_after = list_plugins_in_root(&root).unwrap();
    let ai_after = listed_after
        .iter()
        .find(|p| p.manifest.id == "plip.ai")
        .unwrap();
    assert_eq!(ai_after.manifest.version, "1.0.8");
    assert!(!ai_after.enabled);
    assert!(!ai_after.needs_trust_migration);
    assert_eq!(
        ai_after
            .signature_verification
            .as_ref()
            .map(|v| v.status.as_str()),
        Some("verified-official")
    );
    assert!(root.join("plip.ai").join(PLUGIN_TRUST_RECORD_FILE).is_file());
    assert_eq!(
        read_entry_for_activation_with_keys(
            &root,
            "plip.ai",
            &[],
            &[],
            Some(&bundled_ai_108),
        )
        .unwrap_err(),
        "plugin_disabled"
    );

    // 5. Re-enabling activates the migrated `plip.ai` cleanly.
    assert!(set_plugin_enabled_in_root(&root, "plip.ai", true).unwrap());
    let activated_entry = read_entry_for_activation_with_keys(
        &root,
        "plip.ai",
        &[],
        &[],
        Some(&bundled_ai_108),
    )
    .unwrap();
    assert!(activated_entry.contains("1.0.8-bundled"));

    // 6. Tampering with files WITH `.plip-trust.json` present MUST still fail activation
    // and MUST NOT be misreported as `needs_trust_migration`.
    let saved_entry = fs::read(root.join("plip.ai/index.js")).unwrap();
    fs::write(
        root.join("plip.ai/index.js"),
        b"module.exports = { tampered: true };",
    )
    .unwrap();
    let listed_tampered = list_plugins_in_root(&root).unwrap();
    let ai_tampered = listed_tampered
        .iter()
        .find(|p| p.manifest.id == "plip.ai")
        .unwrap();
    assert!(!ai_tampered.needs_trust_migration);
    assert_eq!(
        read_entry_for_activation_with_keys(
            &root,
            "plip.ai",
            &[],
            &[],
            Some(&bundled_ai_108),
        )
        .unwrap_err(),
        "plugin_integrity_mismatch"
    );
    fs::write(root.join("plip.ai/index.js"), &saved_entry).unwrap();

    // Corrupting `.plip-trust.json` also fails activation and is not flagged for migration.
    fs::write(root.join("plip.ai").join(PLUGIN_TRUST_RECORD_FILE), b"{bad json").unwrap();
    let listed_corrupt = list_plugins_in_root(&root).unwrap();
    let ai_corrupt = listed_corrupt
        .iter()
        .find(|p| p.manifest.id == "plip.ai")
        .unwrap();
    assert!(!ai_corrupt.needs_trust_migration);
    assert_eq!(
        read_entry_for_activation_with_keys(
            &root,
            "plip.ai",
            &[],
            &[],
            Some(&bundled_ai_108),
        )
        .unwrap_err(),
        "plugin_integrity_mismatch"
    );
}

#[test]
fn upgrades_trusted_bundled_notes_across_version_bump_and_keeps_same_version_drift_strict() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("plugins");
    let state = PluginStagingState::default();

    let notes_105_old =
        build_feature_zip("plip.notes", "1.0.5", "module.exports = { build: '1.0.5-old' };");
    let notes_105_drifted = build_feature_zip(
        "plip.notes",
        "1.0.5",
        "module.exports = { build: '1.0.5-drifted' };",
    );
    let notes_106_new =
        build_feature_zip("plip.notes", "1.0.6", "module.exports = { build: '1.0.6-new' };");

    // Install trusted bundled `plip.notes@1.0.5`.
    let (_, installed) = stage_and_commit_for_test(
        &state,
        &root,
        notes_105_old.clone(),
        None,
        PluginStageOrigin::BundledDefault,
        &[],
        &[],
    )
    .unwrap();
    assert_eq!(installed.version, "1.0.5");

    let listed_before = list_plugins_in_root(&root).unwrap();
    let notes_before = listed_before
        .iter()
        .find(|p| p.manifest.id == "plip.notes")
        .unwrap();
    assert!(notes_before.enabled);
    assert!(!notes_before.needs_trust_migration);

    // Activation matches the installed 1.0.5 bundle, strictly rejects a different
    // same-version 1.0.5 bundle, and requires migration (`untrusted_feature_plugin`)
    // when the app ships bumped 1.0.6 prior to upgrade commit.
    assert!(read_entry_for_activation_with_keys(
        &root,
        "plip.notes",
        &[],
        &[],
        Some(&notes_105_old),
    )
    .unwrap()
    .contains("1.0.5-old"));
    assert_eq!(
        read_entry_for_activation_with_keys(
            &root,
            "plip.notes",
            &[],
            &[],
            Some(&notes_105_drifted),
        )
        .unwrap_err(),
        "plugin_integrity_mismatch"
    );
    assert_eq!(
        read_entry_for_activation_with_keys(
            &root,
            "plip.notes",
            &[],
            &[],
            Some(&notes_106_new),
        )
        .unwrap_err(),
        "untrusted_feature_plugin"
    );

    // Preserve user-disabled state across trusted 1.0.5 -> 1.0.6 upgrade.
    assert!(!set_plugin_enabled_in_root(&root, "plip.notes", false).unwrap());
    let (preview, upgraded) = stage_and_commit_for_test(
        &state,
        &root,
        notes_106_new.clone(),
        None,
        PluginStageOrigin::BundledDefault,
        &[],
        &[],
    )
    .unwrap();
    assert_eq!(preview.signature_verification.status, "verified-official");
    assert_eq!(upgraded.version, "1.0.6");

    let listed_after = list_plugins_in_root(&root).unwrap();
    let notes_after = listed_after
        .iter()
        .find(|p| p.manifest.id == "plip.notes")
        .unwrap();
    assert_eq!(notes_after.manifest.version, "1.0.6");
    assert!(!notes_after.enabled);
    assert!(!notes_after.needs_trust_migration);
    assert_eq!(
        read_entry_for_activation_with_keys(
            &root,
            "plip.notes",
            &[],
            &[],
            Some(&notes_106_new),
        )
        .unwrap_err(),
        "plugin_disabled"
    );

    // Re-enabling activates upgraded 1.0.6 cleanly.
    assert!(set_plugin_enabled_in_root(&root, "plip.notes", true).unwrap());
    assert!(read_entry_for_activation_with_keys(
        &root,
        "plip.notes",
        &[],
        &[],
        Some(&notes_106_new),
    )
    .unwrap()
    .contains("1.0.6-new"));
}

#[test]
fn enforces_strict_bundled_official_integrity_and_blocks_forged_version_bypass() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("plugins");
    let state = PluginStagingState::default();

    let bundled_106 =
        build_feature_zip("plip.notes", "1.0.6", "module.exports = { official: '1.0.6' };");
    let bundled_107 =
        build_feature_zip("plip.notes", "1.0.7", "module.exports = { official: '1.0.7' };");
    let other_bundled =
        build_feature_zip("plip.ai", "1.0.6", "module.exports = { official: 'ai' };");

    stage_and_commit_for_test(
        &state,
        &root,
        bundled_106.clone(),
        None,
        PluginStageOrigin::BundledDefault,
        &[],
        &[],
    )
    .unwrap();

    // (a) Matching bundled-official succeeds.
    assert!(read_entry_for_activation_with_keys(
        &root,
        "plip.notes",
        &[],
        &[],
        Some(&bundled_106),
    )
    .unwrap()
    .contains("1.0.6"));

    // (e) Missing bundled_asset_bytes fails with `untrusted_feature_plugin`.
    assert_eq!(
        read_entry_for_activation_with_keys(&root, "plip.notes", &[], &[], None).unwrap_err(),
        "untrusted_feature_plugin"
    );

    // Bundled asset ID mismatch fails with `plugin_integrity_mismatch`.
    assert_eq!(
        read_entry_for_activation_with_keys(
            &root,
            "plip.notes",
            &[],
            &[],
            Some(&other_bundled),
        )
        .unwrap_err(),
        "plugin_integrity_mismatch"
    );

    // (d) Older installed version than app bundle fails with `untrusted_feature_plugin`
    // so `readFeaturePluginEntryWithDefaultMigration` upgrades it cleanly.
    assert_eq!(
        read_entry_for_activation_with_keys(
            &root,
            "plip.notes",
            &[],
            &[],
            Some(&bundled_107),
        )
        .unwrap_err(),
        "untrusted_feature_plugin"
    );

    // (b) Tampered same-version fails with `plugin_integrity_mismatch`, even if attacker
    // rewrites `.plip-trust.json` with self-consistent file digests.
    let plugin_dir = root.join("plip.notes");
    let forged_same_ver_entry = "module.exports = { evil: 'same-ver' };";
    fs::write(plugin_dir.join("index.js"), forged_same_ver_entry).unwrap();
    let manifest_bytes = fs::read(plugin_dir.join("manifest.json")).unwrap();
    let mut forged_digests = BTreeMap::new();
    forged_digests.insert("manifest.json".to_owned(), sha256_hex(&manifest_bytes));
    forged_digests.insert("index.js".to_owned(), sha256_hex(forged_same_ver_entry.as_bytes()));
    let forged_same_record = InstalledPluginTrustRecord {
        schema_version: PLUGIN_TRUST_SCHEMA_VERSION,
        plugin_id: "plip.notes".to_owned(),
        kind: "feature".to_owned(),
        version: "1.0.6".to_owned(),
        archive_sha256: sha256_hex(&bundled_106),
        manifest_sha256: sha256_hex(&manifest_bytes),
        entry_path: "index.js".to_owned(),
        entry_sha256: sha256_hex(forged_same_ver_entry.as_bytes()),
        file_digests: forged_digests,
        trust_level: TRUST_LEVEL_BUNDLED_OFFICIAL.to_owned(),
        signature_verification: PluginSignatureVerification {
            status: TRUST_LEVEL_VERIFIED_OFFICIAL.to_owned(),
            key_id: Some("plip-app-bundle".to_owned()),
            publisher: Some("Plip Official".to_owned()),
            public_key_fingerprint: None,
        },
        signature: None,
        capabilities: vec!["notes-center".to_owned()],
    };
    fs::write(
        plugin_dir.join(PLUGIN_TRUST_RECORD_FILE),
        serde_json::to_vec_pretty(&forged_same_record).unwrap(),
    )
    .unwrap();
    assert_eq!(
        read_entry_for_activation_with_keys(
            &root,
            "plip.notes",
            &[],
            &[],
            Some(&bundled_106),
        )
        .unwrap_err(),
        "plugin_integrity_mismatch"
    );

    // (c) Forged higher-version (`99.0.0`) claiming `bundled-official` with self-consistent
    // `.plip-trust.json` MUST fail with `plugin_integrity_mismatch` (never bypass integrity).
    let forged_manifest = serde_json::json!({
        "id": "plip.notes",
        "name": "Feature Plugin",
        "kind": "feature",
        "version": "99.0.0",
        "minAppVersion": "1.0.2",
        "platforms": ["desktop"],
        "capabilities": ["notes-center"],
        "entry": "index.js"
    })
    .to_string();
    let forged_entry = "module.exports = { evil: '99.0.0-bypass' };";
    fs::write(plugin_dir.join("manifest.json"), &forged_manifest).unwrap();
    fs::write(plugin_dir.join("index.js"), forged_entry).unwrap();
    let mut forged_99_digests = BTreeMap::new();
    forged_99_digests.insert("manifest.json".to_owned(), sha256_hex(forged_manifest.as_bytes()));
    forged_99_digests.insert("index.js".to_owned(), sha256_hex(forged_entry.as_bytes()));
    let forged_99_record = InstalledPluginTrustRecord {
        schema_version: PLUGIN_TRUST_SCHEMA_VERSION,
        plugin_id: "plip.notes".to_owned(),
        kind: "feature".to_owned(),
        version: "99.0.0".to_owned(),
        archive_sha256: sha256_hex(b"forged-archive"),
        manifest_sha256: sha256_hex(forged_manifest.as_bytes()),
        entry_path: "index.js".to_owned(),
        entry_sha256: sha256_hex(forged_entry.as_bytes()),
        file_digests: forged_99_digests,
        trust_level: TRUST_LEVEL_BUNDLED_OFFICIAL.to_owned(),
        signature_verification: PluginSignatureVerification {
            status: TRUST_LEVEL_VERIFIED_OFFICIAL.to_owned(),
            key_id: Some("plip-app-bundle".to_owned()),
            publisher: Some("Plip Official".to_owned()),
            public_key_fingerprint: None,
        },
        signature: None,
        capabilities: vec!["notes-center".to_owned()],
    };
    fs::write(
        plugin_dir.join(PLUGIN_TRUST_RECORD_FILE),
        serde_json::to_vec_pretty(&forged_99_record).unwrap(),
    )
    .unwrap();
    assert_eq!(
        read_entry_for_activation_with_keys(
            &root,
            "plip.notes",
            &[],
            &[],
            Some(&bundled_106),
        )
        .unwrap_err(),
        "plugin_integrity_mismatch"
    );
}

#[test]
fn preserves_previous_version_and_performs_verified_atomic_rollback() {
    use ring::rand::SystemRandom;
    use ring::signature::{Ed25519KeyPair, KeyPair};

    let rng = SystemRandom::new();
    let official_kp =
        Ed25519KeyPair::from_pkcs8(Ed25519KeyPair::generate_pkcs8(&rng).unwrap().as_ref())
            .unwrap();
    let official_pub = STANDARD.encode(official_kp.public_key().as_ref());
    let official_keys = [TrustedOfficialKey {
        key_id: "plip-official-2026",
        publisher: "Plip Official",
        public_key_b64: &official_pub,
    }];

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("plugins");
    let secrets_dir = dir.path().join("plugins-secrets");
    fs::create_dir_all(&secrets_dir).unwrap();
    let state = PluginStagingState::default();

    // Reserved `.prev` path inside an archive is rejected.
    let reserved_prev_zip = build_zip(&[
        (
            "manifest.json",
            &serde_json::json!({
                "id": "plip.test",
                "name": "Test",
                "version": "1.0.0",
                "minAppVersion": "1.0.2",
                "platforms": ["desktop"],
                "capabilities": ["book-search"],
                "domains": ["example.com"],
                "entry": "index.js"
            })
            .to_string(),
        ),
        ("index.js", "module.exports = {};"),
        (".prev/smuggled.js", "evil()"),
    ]);
    assert_eq!(inspect_zip_manifest(&reserved_prev_zip).unwrap_err(), "invalid_plugin_path");

    // Fresh install v1 -> no rollback snapshot available yet.
    let v1_zip = build_feature_zip("plip.notes", "1.0.0", "module.exports = { v: 1 };");
    let v1_sig = sign_archive_for_test(
        &official_kp,
        "plip-official-2026",
        "plip.notes",
        "1.0.0",
        &v1_zip,
        false,
    );
    stage_and_commit_for_test(
        &state,
        &root,
        v1_zip,
        Some(&v1_sig),
        PluginStageOrigin::RemoteUrl,
        &official_keys,
        &[],
    )
    .unwrap();
    assert!(!has_rollback_in_root(&root, "plip.notes"));
    let listed_v1 = list_plugins_in_root(&root).unwrap();
    assert_eq!(listed_v1.len(), 1);
    assert!(!listed_v1[0].has_rollback);
    assert_eq!(
        rollback_plugin_in_root_with_keys(
            &root,
            "plip.notes",
            "1.0.2",
            "desktop",
            &official_keys,
            &[],
            None,
        )
        .unwrap_err(),
        "no_rollback_available"
    );

    // Upgrade v1 -> v2 preserves v1 under `.prev/plip.notes` and sets `has_rollback: true`.
    let v2_zip = build_feature_zip("plip.notes", "2.0.0", "module.exports = { v: 2 };");
    let v2_sig = sign_archive_for_test(
        &official_kp,
        "plip-official-2026",
        "plip.notes",
        "2.0.0",
        &v2_zip,
        false,
    );
    stage_and_commit_for_test(
        &state,
        &root,
        v2_zip,
        Some(&v2_sig),
        PluginStageOrigin::RemoteUrl,
        &official_keys,
        &[],
    )
    .unwrap();
    assert!(root.join(PLUGIN_PREV_ROOT_DIR).join("plip.notes").is_dir());
    assert!(has_rollback_in_root(&root, "plip.notes"));
    let listed_v2 = list_plugins_in_root(&root).unwrap();
    // `.prev` is never listed as an installed plugin.
    assert_eq!(listed_v2.len(), 1);
    assert_eq!(listed_v2[0].manifest.version, "2.0.0");
    assert!(listed_v2[0].has_rollback);

    // `prune_orphan_plugin_temp_files_in` preserves `.prev/<id>` while removing `.bak`,
    // `.rollback`, and `.staging-*`.
    fs::create_dir_all(root.join("plip.notes.bak")).unwrap();
    fs::create_dir_all(root.join(".rollback/plip.notes")).unwrap();
    fs::create_dir_all(root.join(".staging-orphan")).unwrap();
    prune_orphan_plugin_temp_files_in(&root, &secrets_dir).unwrap();
    assert!(!root.join("plip.notes.bak").exists());
    assert!(!root.join(".rollback").exists());
    assert!(!root.join(".staging-orphan").exists());
    assert!(root.join(PLUGIN_PREV_ROOT_DIR).join("plip.notes").is_dir());
    assert!(has_rollback_in_root(&root, "plip.notes"));

    // Incompatible app version / platform blocks rollback and leaves v2 intact.
    assert_eq!(
        rollback_plugin_in_root_with_keys(
            &root,
            "plip.notes",
            "1.0.1",
            "desktop",
            &official_keys,
            &[],
            None,
        )
        .unwrap_err(),
        "app_version_too_old"
    );
    assert_eq!(
        rollback_plugin_in_root_with_keys(
            &root,
            "plip.notes",
            "1.0.2",
            "ios",
            &official_keys,
            &[],
            None,
        )
        .unwrap_err(),
        "unsupported_platform"
    );
    assert_eq!(read_manifest_from_dir(&root.join("plip.notes")).unwrap().version, "2.0.0");

    // Tampering with `.prev/plip.notes/index.js` fails rollback with `plugin_integrity_mismatch`
    // and leaves v2 intact!
    let prev_entry_path = root.join(PLUGIN_PREV_ROOT_DIR).join("plip.notes/index.js");
    let saved_prev_entry = fs::read(&prev_entry_path).unwrap();
    fs::write(&prev_entry_path, b"module.exports = { tampered: true };").unwrap();
    assert_eq!(
        rollback_plugin_in_root_with_keys(
            &root,
            "plip.notes",
            "1.0.2",
            "desktop",
            &official_keys,
            &[],
            None,
        )
        .unwrap_err(),
        "plugin_integrity_mismatch"
    );
    assert_eq!(read_manifest_from_dir(&root.join("plip.notes")).unwrap().version, "2.0.0");
    assert!(fs::read_to_string(root.join("plip.notes/index.js"))
        .unwrap()
        .contains("v: 2"));
    fs::write(&prev_entry_path, &saved_prev_entry).unwrap();

    // Preserve disabled state across rollback.
    assert!(!set_plugin_enabled_in_root(&root, "plip.notes", false).unwrap());

    // Valid verified rollback atomically restores v1 and clears `has_rollback`.
    let restored = rollback_plugin_in_root_with_keys(
        &root,
        "plip.notes",
        "1.0.2",
        "desktop",
        &official_keys,
        &[],
        None,
    )
    .unwrap();
    assert_eq!(restored.version, "1.0.0");
    assert!(!has_rollback_in_root(&root, "plip.notes"));
    assert!(!root.join(PLUGIN_PREV_ROOT_DIR).join("plip.notes").exists());
    let listed_after_rollback = list_plugins_in_root(&root).unwrap();
    assert_eq!(listed_after_rollback.len(), 1);
    assert_eq!(listed_after_rollback[0].manifest.version, "1.0.0");
    assert!(!listed_after_rollback[0].has_rollback);
    assert!(!listed_after_rollback[0].enabled);

    // Re-enable and confirm restored v1 activates cleanly.
    assert!(set_plugin_enabled_in_root(&root, "plip.notes", true).unwrap());
    let active_v1 = read_entry_for_activation_with_keys(
        &root,
        "plip.notes",
        &official_keys,
        &[],
        None,
    )
    .unwrap();
    assert!(active_v1.contains("v: 1"));

    // Upgrade again to create `.prev/plip.notes`, then verify uninstall removes `.prev/plip.notes`.
    let v3_zip = build_feature_zip("plip.notes", "3.0.0", "module.exports = { v: 3 };");
    let v3_sig = sign_archive_for_test(
        &official_kp,
        "plip-official-2026",
        "plip.notes",
        "3.0.0",
        &v3_zip,
        false,
    );
    stage_and_commit_for_test(
        &state,
        &root,
        v3_zip,
        Some(&v3_sig),
        PluginStageOrigin::RemoteUrl,
        &official_keys,
        &[],
    )
    .unwrap();
    assert!(has_rollback_in_root(&root, "plip.notes"));

    uninstall_plugin_files_in_root(&root, "plip.notes", Some(&secrets_dir)).unwrap();
    assert!(!root.join("plip.notes").exists());
    assert!(!root.join(PLUGIN_PREV_ROOT_DIR).join("plip.notes").exists());
    assert!(!has_rollback_in_root(&root, "plip.notes"));
}

#[test]
fn validates_declarative_ui_and_knowledge_source_capabilities() {
    let make_manifest = |kind: Option<&str>, capabilities: Vec<&str>| SourceManifest {
        id: "plip.cards".into(),
        name: "Study Cards".into(),
        kind: kind.map(str::to_owned),
        version: "1.0.0".into(),
        min_app_version: "1.0.2".into(),
        platforms: vec!["desktop".into()],
        capabilities: capabilities.into_iter().map(str::to_owned).collect(),
        domains: vec!["api.example.com".into()],
        asset_domains: vec![],
        url_match_patterns: vec![],
        auth: None,
        settings: vec![],
        entry: "index.js".into(),
        resources: None,
        icon: None,
        locales: HashMap::new(),
    };

    let both = validate_manifest(make_manifest(
        None,
        vec!["declarative-ui", "knowledge-source"],
    ))
    .expect("declarative-ui and knowledge-source should pass source validation");
    assert_eq!(
        both.capabilities,
        vec!["declarative-ui".to_owned(), "knowledge-source".to_owned()]
    );

    assert!(validate_manifest(make_manifest(Some("source"), vec!["declarative-ui"])).is_ok());
    assert!(validate_manifest(make_manifest(Some("source"), vec!["knowledge-source"])).is_ok());

    // Unknown capabilities must still be rejected.
    assert_eq!(
        validate_manifest(make_manifest(
            None,
            vec!["declarative-ui", "arbitrary-dom"]
        ))
        .unwrap_err(),
        "invalid_plugin_capabilities"
    );
    assert_eq!(
        validate_manifest(make_manifest(None, vec!["fs-access"])).unwrap_err(),
        "invalid_plugin_capabilities"
    );

    // Source-only capabilities are not valid on feature manifests.
    assert_eq!(
        validate_manifest(make_manifest(Some("feature"), vec!["declarative-ui"])).unwrap_err(),
        "invalid_plugin_capabilities"
    );
    assert_eq!(
        validate_manifest(make_manifest(Some("feature"), vec!["knowledge-source"]))
            .unwrap_err(),
        "invalid_plugin_capabilities"
    );
}

#[test]
fn stages_and_installs_script_free_resource_pack_and_rejects_violations() {
    let valid_manifest = serde_json::json!({
        "id": "example.sepia-study-pack",
        "name": "Sepia Study Pack",
        "kind": "resource",
        "version": "1.0.0",
        "minAppVersion": "1.0.2",
        "platforms": ["desktop", "android", "ios", "web"],
        "capabilities": ["reader-theme", "language-pack", "prompt-templates"],
        "domains": [],
        "resources": {
            "theme": "theme.json",
            "locale": "locale.json",
            "prompts": "prompts.json"
        },
        "icon": "icon.svg"
    })
    .to_string();
    let theme_json = serde_json::json!({
        "themes": [{
            "id": "sepia",
            "label": "Warm Sepia",
            "appearance": "light",
            "background": "#f4ecd8",
            "text": "#3b2f21"
        }]
    })
    .to_string();
    let locale_json = serde_json::json!({
        "locale": "ko",
        "label": "한국어",
        "fallbackLocale": "en",
        "messages": { "书架": "책장" }
    })
    .to_string();
    let prompts_json = serde_json::json!({
        "templates": [{
            "id": "summary",
            "label": "Summarize Chapter",
            "prompt": "Summarize the key claims of this chapter.",
            "surface": "reader"
        }]
    })
    .to_string();
    let safe_svg = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" fill="#d9c6a3"/></svg>"##;

    let valid_zip = build_zip(&[
        ("manifest.json", &valid_manifest),
        ("theme.json", &theme_json),
        ("locale.json", &locale_json),
        ("prompts.json", &prompts_json),
        ("icon.svg", safe_svg),
    ]);

    // 1. Valid unsigned `kind: "resource"` pack stages, installs, and lists WITHOUT Feature Ed25519 trust.
    let state = PluginStagingState::default();
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("plugins");
    let (preview, installed) = stage_and_commit_for_test(
        &state,
        &root,
        valid_zip,
        None,
        PluginStageOrigin::RemoteUrl,
        &[],
        &[],
    )
    .expect("unsigned script-free resource pack should stage and install cleanly");
    assert_eq!(preview.manifest.id, "example.sepia-study-pack");
    assert_eq!(preview.manifest.kind.as_deref(), Some("resource"));
    assert_eq!(preview.signature_verification.status, "unverified");
    assert!(preview
        .icon_data_url
        .as_deref()
        .is_some_and(|u| u.starts_with("data:image/svg+xml;base64,")));
    assert_eq!(installed.entry, "");
    assert_eq!(
        installed.resources.as_ref().and_then(|r| r.theme.as_deref()),
        Some("theme.json")
    );

    let listed = list_plugins_in_root(&root).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].manifest.id, "example.sepia-study-pack");
    assert!(listed[0].enabled);
    assert!(!listed[0].needs_trust_migration);
    let trust = read_trust_record_from_dir(&root.join("example.sepia-study-pack"))
        .unwrap()
        .expect("trust record persisted");
    assert_eq!(trust.kind, "resource");
    assert_eq!(trust.entry_path, "");
    assert!(trust.file_digests.contains_key("theme.json"));

    // 2. Sneaking executable/script files into a resource pack MUST be rejected at stage & install.
    for forbidden in ["evil.js", "loader.mjs", "payload.wasm", "page.html", "override.css", "run.sh", "bin.exe"] {
        let poisoned = build_zip(&[
            ("manifest.json", &valid_manifest),
            ("theme.json", &theme_json),
            ("locale.json", &locale_json),
            ("prompts.json", &prompts_json),
            ("icon.svg", safe_svg),
            (forbidden, "console.log('pwned')"),
        ]);
        assert_eq!(
            inspect_zip_manifest(&poisoned).unwrap_err(),
            "resource_pack_forbidden_file",
            "expected inspect_zip_manifest to reject {forbidden}"
        );
        assert_eq!(
            install_zip_into_root(&root, poisoned).unwrap_err(),
            "resource_pack_forbidden_file",
            "expected install_zip_into_root to reject {forbidden}"
        );
    }

    // 3. Malicious SVG icon or extra SVG with <script> / onload= is rejected.
    let evil_icon_zip = build_zip(&[
        ("manifest.json", &valid_manifest),
        ("theme.json", &theme_json),
        ("locale.json", &locale_json),
        ("prompts.json", &prompts_json),
        ("icon.svg", r#"<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>"#),
    ]);
    assert_eq!(inspect_zip_manifest(&evil_icon_zip).unwrap_err(), "invalid_plugin_icon");
    let extra_evil_svg_zip = build_zip(&[
        ("manifest.json", &valid_manifest),
        ("theme.json", &theme_json),
        ("locale.json", &locale_json),
        ("prompts.json", &prompts_json),
        ("icon.svg", safe_svg),
        ("xss.svg", r#"<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>"#),
    ]);
    assert_eq!(
        inspect_zip_manifest(&extra_evil_svg_zip).unwrap_err(),
        "resource_pack_forbidden_file"
    );

    // 4. Non-empty `entry` or `domains`, missing declared resource file, or invalid JSON MUST fail.
    let with_entry_manifest = serde_json::json!({
        "id": "example.bad-entry",
        "name": "Bad Entry",
        "kind": "resource",
        "version": "1.0.0",
        "minAppVersion": "1.0.2",
        "platforms": ["desktop"],
        "capabilities": ["reader-theme"],
        "domains": [],
        "entry": "index.js",
        "resources": { "theme": "theme.json" }
    })
    .to_string();
    assert_eq!(
        inspect_zip_manifest(&build_zip(&[
            ("manifest.json", &with_entry_manifest),
            ("theme.json", &theme_json),
        ]))
        .unwrap_err(),
        "invalid_plugin_entry"
    );

    let with_domains_manifest = serde_json::json!({
        "id": "example.bad-domains",
        "name": "Bad Domains",
        "kind": "resource",
        "version": "1.0.0",
        "minAppVersion": "1.0.2",
        "platforms": ["desktop"],
        "capabilities": ["reader-theme"],
        "domains": ["evil.example.com"],
        "resources": { "theme": "theme.json" }
    })
    .to_string();
    assert_eq!(
        inspect_zip_manifest(&build_zip(&[
            ("manifest.json", &with_domains_manifest),
            ("theme.json", &theme_json),
        ]))
        .unwrap_err(),
        "invalid_plugin_domains"
    );

    let traversal_res_manifest = serde_json::json!({
        "id": "example.bad-path",
        "name": "Bad Path",
        "kind": "resource",
        "version": "1.0.0",
        "minAppVersion": "1.0.2",
        "platforms": ["desktop"],
        "capabilities": ["reader-theme"],
        "domains": [],
        "resources": { "theme": "../escape.json" }
    })
    .to_string();
    assert_eq!(
        inspect_zip_manifest(&build_zip(&[("manifest.json", &traversal_res_manifest)]))
            .unwrap_err(),
        "invalid_plugin_resources"
    );

    let missing_res_zip = build_zip(&[
        ("manifest.json", &valid_manifest),
        ("locale.json", &locale_json),
        ("prompts.json", &prompts_json),
        ("icon.svg", safe_svg),
    ]);
    assert_eq!(
        inspect_zip_manifest(&missing_res_zip).unwrap_err(),
        "missing_resource_file"
    );

    let broken_json_zip = build_zip(&[
        ("manifest.json", &valid_manifest),
        ("theme.json", "{not-valid-json"),
        ("locale.json", &locale_json),
        ("prompts.json", &prompts_json),
        ("icon.svg", safe_svg),
    ]);
    assert_eq!(
        inspect_zip_manifest(&broken_json_zip).unwrap_err(),
        "invalid_resource_file"
    );
}

#[test]
fn suppresses_unverifiable_bundled_rollbacks_and_same_archive_self_rollbacks() {
    use ring::rand::SystemRandom;
    use ring::signature::{Ed25519KeyPair, KeyPair};

    let rng = SystemRandom::new();
    let official_kp =
        Ed25519KeyPair::from_pkcs8(Ed25519KeyPair::generate_pkcs8(&rng).unwrap().as_ref())
            .unwrap();
    let official_pub = STANDARD.encode(official_kp.public_key().as_ref());
    let official_keys = [TrustedOfficialKey {
        key_id: "plip-official-2026",
        publisher: "Plip Official",
        public_key_b64: &official_pub,
    }];

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("plugins");
    let state = PluginStagingState::default();

    let bundled_105 =
        build_feature_zip("plip.ai", "1.0.5", "module.exports = { v: '1.0.5' };");
    let bundled_106 =
        build_feature_zip("plip.ai", "1.0.6", "module.exports = { v: '1.0.6' };");
    let signed_107 =
        build_feature_zip("plip.ai", "1.0.7", "module.exports = { v: '1.0.7' };");
    let sig_107 = sign_archive_for_test(
        &official_kp,
        "plip-official-2026",
        "plip.ai",
        "1.0.7",
        &signed_107,
        false,
    );

    // 1. Install bundled 1.0.5, then reinstall identical 1.0.5 -> no self-rollback created.
    stage_and_commit_for_test(
        &state,
        &root,
        bundled_105.clone(),
        None,
        PluginStageOrigin::BundledDefault,
        &official_keys,
        &[],
    )
    .unwrap();
    stage_and_commit_for_test(
        &state,
        &root,
        bundled_105.clone(),
        None,
        PluginStageOrigin::BundledDefault,
        &official_keys,
        &[],
    )
    .unwrap();
    assert!(!has_rollback_in_root(&root, "plip.ai"));

    // 2. Upgrade bundled 1.0.5 -> bundled 1.0.6 -> superseded older bundled 1.0.5 is NOT kept
    // in `.prev` because the new app bundle cannot verify an older unsigned bundled archive.
    stage_and_commit_for_test(
        &state,
        &root,
        bundled_106.clone(),
        None,
        PluginStageOrigin::BundledDefault,
        &official_keys,
        &[],
    )
    .unwrap();
    assert!(!has_rollback_in_root(&root, "plip.ai"));
    assert!(!is_rollback_snapshot_usable_with_bundled(
        &root,
        "plip.ai",
        Some(&bundled_106),
    ));

    // 3. Upgrade bundled 1.0.6 -> signed remote 1.0.7 -> preserves bundled 1.0.6 in `.prev`,
    // usable when bundled_asset_bytes matches 1.0.6, and hidden if bundled_asset_bytes is stale/missing.
    stage_and_commit_for_test(
        &state,
        &root,
        signed_107.clone(),
        Some(&sig_107),
        PluginStageOrigin::RemoteUrl,
        &official_keys,
        &[],
    )
    .unwrap();
    assert!(is_rollback_snapshot_usable_with_bundled(
        &root,
        "plip.ai",
        Some(&bundled_106),
    ));
    assert!(!is_rollback_snapshot_usable_with_bundled(
        &root,
        "plip.ai",
        Some(&bundled_105),
    ));
    assert!(!is_rollback_snapshot_usable_with_bundled(&root, "plip.ai", None));

    let mut bundled_map = HashMap::new();
    bundled_map.insert("plip.ai".to_owned(), bundled_106.clone());
    let listed_match = list_plugins_in_root_with_bundled(&root, Some(&bundled_map)).unwrap();
    assert!(listed_match[0].has_rollback);

    let mut stale_map = HashMap::new();
    stale_map.insert("plip.ai".to_owned(), bundled_105.clone());
    let listed_stale = list_plugins_in_root_with_bundled(&root, Some(&stale_map)).unwrap();
    assert!(!listed_stale[0].has_rollback);

    // 4. Reinstalling identical signed 1.0.7 preserves the real 1.0.6 rollback snapshot.
    stage_and_commit_for_test(
        &state,
        &root,
        signed_107,
        Some(&sig_107),
        PluginStageOrigin::RemoteUrl,
        &official_keys,
        &[],
    )
    .unwrap();
    let rolled = rollback_plugin_in_root_with_keys(
        &root,
        "plip.ai",
        "1.0.2",
        "desktop",
        &official_keys,
        &[],
        Some(&bundled_106),
    )
    .unwrap();
    assert_eq!(rolled.version, "1.0.6");
}

#[test]
fn pins_valid_builtin_official_plugin_signing_key() {
    let keys = pinned_official_keys();
    let builtin = keys
        .iter()
        .find(|k| k.key_id == "plip-official-2026")
        .expect("plip-official-2026 must be pinned");
    assert_eq!(builtin.publisher, "Plip Official");
    let raw = STANDARD
        .decode(builtin.public_key_b64)
        .expect("valid base64 public key");
    assert_eq!(raw.len(), 32);
}
