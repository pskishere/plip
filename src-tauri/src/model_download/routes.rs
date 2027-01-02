use super::*;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::Instant;
use tauri::{AppHandle, Manager};

#[derive(Debug, Clone)]
struct CachedManifest {
    manifest: MirrorManifest,
    fetched_at: Instant,
    from_network: bool,
}

#[derive(Debug, Clone, Copy)]
pub(super) struct CachedProbe {
    pub(super) preferred: SourceKind,
    domestic_ms: Option<u64>,
    official_ms: Option<u64>,
    probed_at: Instant,
}

fn route_cache() -> &'static Mutex<Option<DownloadRoute>> {
    static ROUTE: OnceLock<Mutex<Option<DownloadRoute>>> = OnceLock::new();
    ROUTE.get_or_init(|| Mutex::new(None))
}

fn manifest_cache() -> &'static Mutex<Option<CachedManifest>> {
    static MANIFEST: OnceLock<Mutex<Option<CachedManifest>>> = OnceLock::new();
    MANIFEST.get_or_init(|| Mutex::new(None))
}

fn probe_cache() -> &'static Mutex<Option<CachedProbe>> {
    static PROBE: OnceLock<Mutex<Option<CachedProbe>>> = OnceLock::new();
    PROBE.get_or_init(|| Mutex::new(None))
}

pub fn invalidate_probe_cache() {
    if let Ok(mut guard) = probe_cache().lock() {
        *guard = None;
    }
}

fn route_file(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|dir| dir.join(ROUTE_FILE_NAME))
}

fn manifest_cache_file(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join(MANIFEST_CACHE_FILE_NAME))
}

#[derive(Serialize, Deserialize)]
struct PersistedRoute {
    route: DownloadRoute,
}

pub fn current_route(app: &AppHandle) -> DownloadRoute {
    if let Ok(guard) = route_cache().lock() {
        if let Some(route) = *guard {
            return route;
        }
    }
    let loaded = route_file(app)
        .and_then(|path| std::fs::read_to_string(path).ok())
        .and_then(|text| serde_json::from_str::<PersistedRoute>(&text).ok())
        .map(|saved| saved.route)
        .unwrap_or(DownloadRoute::Auto);
    if let Ok(mut guard) = route_cache().lock() {
        *guard = Some(loaded);
    }
    loaded
}

pub fn save_route(app: &AppHandle, route: DownloadRoute) -> Result<DownloadRoute, String> {
    if let Some(path) = route_file(app) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let body = serde_json::to_string(&PersistedRoute { route }).map_err(|e| e.to_string())?;
        std::fs::write(path, body).map_err(|e| e.to_string())?;
    }
    if let Ok(mut guard) = route_cache().lock() {
        *guard = Some(route);
    }
    invalidate_probe_cache();
    Ok(route)
}

pub(super) fn normalize_public_https_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 2048
        || trimmed.bytes().any(|b| b.is_ascii_control())
    {
        return None;
    }
    let parsed = reqwest::Url::parse(trimmed).ok()?;
    if parsed.scheme() != "https" || !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }
    if parsed.port().is_some_and(|port| port != 443) {
        return None;
    }
    let host = parsed.host_str()?;
    if crate::http_client::is_blocked_hostname(host) {
        return None;
    }
    Some(parsed.into())
}

pub(super) fn normalize_public_https_base(raw: &str) -> Option<String> {
    let mut normalized = normalize_public_https_url(raw)?;
    if !normalized.ends_with('/') {
        normalized.push('/');
    }
    Some(normalized)
}

pub(super) fn sanitize_manifest(raw: MirrorManifest) -> MirrorManifest {
    let assets = raw
        .assets
        .into_iter()
        .filter_map(|(id, urls)| {
            let clean: Vec<String> = urls
                .into_iter()
                .filter_map(|url| normalize_public_https_url(&url))
                .collect();
            (!clean.is_empty()).then_some((id, clean))
        })
        .collect();
    let bergamot_bases = raw
        .bergamot_bases
        .into_iter()
        .filter_map(|url| normalize_public_https_base(&url))
        .collect();
    let github_prefixes = raw
        .github_prefixes
        .into_iter()
        .filter_map(|url| normalize_public_https_base(&url))
        .collect();
    MirrorManifest {
        assets,
        bergamot_bases,
        github_prefixes,
    }
}

pub async fn load_mirror_manifest(app: &AppHandle, force_refresh: bool) -> (MirrorManifest, bool) {
    if !force_refresh {
        if let Ok(guard) = manifest_cache().lock() {
            if let Some(entry) = guard.as_ref() {
                if entry.fetched_at.elapsed() < MANIFEST_CACHE_TTL {
                    return (entry.manifest.clone(), entry.from_network);
                }
            }
        }
    }

    let fetched = async {
        let client = crate::http_client::public_download(4).ok()?;
        let response = tokio::time::timeout(
            Duration::from_secs(4),
            client
                .get(MIRROR_MANIFEST_URL)
                .header(reqwest::header::USER_AGENT, "Plip-MirrorClient/1.0")
                .send(),
        )
        .await
        .ok()?
        .ok()?;
        if !response.status().is_success() {
            return None;
        }
        let bytes = tokio::time::timeout(Duration::from_secs(4), response.bytes())
            .await
            .ok()?
            .ok()?;
        if bytes.len() > 256 * 1024 {
            return None;
        }
        let parsed: MirrorManifest = serde_json::from_slice(&bytes).ok()?;
        Some(sanitize_manifest(parsed))
    }
    .await;

    if let Some(manifest) = fetched {
        if let Some(path) = manifest_cache_file(app) {
            if let Some(parent) = path.parent() {
                let _ = tokio::fs::create_dir_all(parent).await;
            }
            if let Ok(body) = serde_json::to_string(&manifest) {
                let _ = tokio::fs::write(path, body).await;
            }
        }
        if let Ok(mut guard) = manifest_cache().lock() {
            *guard = Some(CachedManifest {
                manifest: manifest.clone(),
                fetched_at: Instant::now(),
                from_network: true,
            });
        }
        return (manifest, true);
    }

    let disk_cached = match manifest_cache_file(app) {
        Some(path) => tokio::fs::read_to_string(path)
            .await
            .ok()
            .and_then(|text| serde_json::from_str::<MirrorManifest>(&text).ok())
            .map(sanitize_manifest)
            .unwrap_or_default(),
        None => MirrorManifest::default(),
    };
    if let Ok(mut guard) = manifest_cache().lock() {
        *guard = Some(CachedManifest {
            manifest: disk_cached.clone(),
            fetched_at: Instant::now(),
            from_network: false,
        });
    }
    (disk_cached, false)
}

pub(super) fn push_unique(out: &mut Vec<CandidateSource>, seen: &mut HashSet<String>, url: String, kind: SourceKind) {
    if seen.insert(url.clone()) {
        out.push(CandidateSource { url, kind });
    }
}

pub fn build_candidates_for_spec(
    spec: &AssetSpec,
    manifest: &MirrorManifest,
    prefer: SourceKind,
) -> Vec<CandidateSource> {
    let mut domestic = Vec::new();
    let mut official = Vec::new();
    let mut seen = HashSet::new();

    if let Some(remote_urls) = manifest.assets.get(spec.id) {
        for url in remote_urls {
            push_unique(&mut domestic, &mut seen, url.clone(), SourceKind::Domestic);
        }
    }
    for url in spec.builtin_domestic_urls {
        push_unique(
            &mut domestic,
            &mut seen,
            (*url).to_string(),
            SourceKind::Domestic,
        );
    }
    if spec.official_url.starts_with("https://github.com/") {
        for prefix in &manifest.github_prefixes {
            let expanded = format!("{prefix}{}", spec.official_url);
            if let Some(clean) = normalize_public_https_url(&expanded) {
                push_unique(&mut domestic, &mut seen, clean, SourceKind::Domestic);
            }
        }
    }
    push_unique(
        &mut official,
        &mut seen,
        spec.official_url.to_string(),
        SourceKind::Official,
    );

    match prefer {
        SourceKind::Domestic => {
            domestic.extend(official);
            domestic
        }
        SourceKind::Official => {
            official.extend(domestic);
            official
        }
    }
}

async fn probe_single_url(
    client: &reqwest::Client,
    url: &str,
    expected_size: Option<u64>,
) -> Option<u64> {
    let started = Instant::now();
    let response = tokio::time::timeout(
        PROBE_TIMEOUT,
        client
            .get(url)
            .header(reqwest::header::RANGE, "bytes=0-0")
            .header(reqwest::header::USER_AGENT, "Plip-ModelDownload/1.0")
            .send(),
    )
    .await
    .ok()?
    .ok()?;
    let status = response.status();
    if status != reqwest::StatusCode::PARTIAL_CONTENT && status != reqwest::StatusCode::OK {
        return None;
    }
    if let Some(expected) = expected_size {
        if status == reqwest::StatusCode::PARTIAL_CONTENT {
            if let Some(range) = response
                .headers()
                .get(reqwest::header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok())
            {
                if let Some(total) = parse_content_range_total(range) {
                    if total != expected {
                        return None;
                    }
                }
            }
        } else if let Some(len) = response.content_length() {
            if len != expected {
                return None;
            }
        }
    }
    Some(started.elapsed().as_millis().min(u64::MAX as u128) as u64)
}

pub(super) async fn probe_preferred_kind(
    client: &reqwest::Client,
    domestic_url: &str,
    official_url: &str,
    expected_size: Option<u64>,
    force_refresh: bool,
) -> CachedProbe {
    if !force_refresh {
        if let Ok(guard) = probe_cache().lock() {
            if let Some(cached) = *guard {
                if cached.probed_at.elapsed() < PROBE_CACHE_TTL {
                    return cached;
                }
            }
        }
    }

    let (domestic_ms, official_ms) = tokio::join!(
        probe_single_url(client, domestic_url, expected_size),
        probe_single_url(client, official_url, expected_size),
    );
    let preferred = match (domestic_ms, official_ms) {
        (Some(d), Some(o)) => {
            if d <= o {
                SourceKind::Domestic
            } else {
                SourceKind::Official
            }
        }
        (Some(_), None) => SourceKind::Domestic,
        (None, Some(_)) => SourceKind::Official,
        (None, None) => SourceKind::Domestic,
    };
    let result = CachedProbe {
        preferred,
        domestic_ms,
        official_ms,
        probed_at: Instant::now(),
    };
    if let Ok(mut guard) = probe_cache().lock() {
        *guard = Some(result);
    }
    result
}

pub async fn resolve_candidates(app: &AppHandle, spec: &AssetSpec) -> Vec<CandidateSource> {
    let route = current_route(app);
    let (manifest, _) = load_mirror_manifest(app, false).await;
    let domestic_first = build_candidates_for_spec(spec, &manifest, SourceKind::Domestic);
    if domestic_first.len() <= 1 {
        return domestic_first;
    }

    let prefer = match route {
        DownloadRoute::Cn => SourceKind::Domestic,
        DownloadRoute::Official => SourceKind::Official,
        DownloadRoute::Auto => {
            let domestic_probe_url = domestic_first
                .iter()
                .find(|c| c.kind == SourceKind::Domestic)
                .map(|c| c.url.as_str());
            let official_probe_url = domestic_first
                .iter()
                .find(|c| c.kind == SourceKind::Official)
                .map(|c| c.url.as_str());
            match (domestic_probe_url, official_probe_url, crate::http_client::public_download(4).ok()) {
                (Some(d_url), Some(o_url), Some(client)) => {
                    probe_preferred_kind(&client, d_url, o_url, Some(spec.size), false)
                        .await
                        .preferred
                }
                _ => SourceKind::Domestic,
            }
        }
    };
    build_candidates_for_spec(spec, &manifest, prefer)
}

#[tauri::command]
pub fn get_download_route(app: AppHandle) -> String {
    current_route(&app).as_str().to_string()
}

#[tauri::command]
pub fn set_download_route(app: AppHandle, route: String) -> Result<String, String> {
    let parsed = DownloadRoute::parse(&route).ok_or_else(|| "无效的下载线路".to_string())?;
    save_route(&app, parsed)?;
    Ok(parsed.as_str().to_string())
}

#[tauri::command]
pub async fn probe_download_route(app: AppHandle) -> Result<RouteProbeSummary, String> {
    let configured = current_route(&app);
    let (manifest, from_network) = load_mirror_manifest(&app, true).await;
    let client = crate::http_client::public_download(4).map_err(|e| e.to_string())?;
    let candidates = build_candidates_for_spec(&ASSET_HY_MT3_Q4, &manifest, SourceKind::Domestic);
    let domestic_url = candidates
        .iter()
        .find(|c| c.kind == SourceKind::Domestic)
        .map(|c| c.url.as_str())
        .unwrap_or(ASSET_HY_MT3_Q4.builtin_domestic_urls[0]);
    let probe = probe_preferred_kind(
        &client,
        domestic_url,
        ASSET_HY_MT3_Q4.official_url,
        Some(ASSET_HY_MT3_Q4.size),
        true,
    )
    .await;
    let effective = match configured {
        DownloadRoute::Cn => "cn",
        DownloadRoute::Official => "official",
        DownloadRoute::Auto => match probe.preferred {
            SourceKind::Domestic => "cn",
            SourceKind::Official => "official",
        },
    };
    Ok(RouteProbeSummary {
        configured: configured.as_str().to_string(),
        effective: effective.to_string(),
        domestic_ms: probe.domestic_ms,
        official_ms: probe.official_ms,
        mirror_manifest_loaded: from_network,
    })
}
