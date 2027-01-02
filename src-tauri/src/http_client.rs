use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use reqwest::{redirect::Policy, Client};
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct ClientKey {
    https_only: bool,
    no_proxy: bool,
    no_redirect: bool,
    safe_dns: bool,
    connect_timeout_secs: u64,
    timeout_secs: u64,
}

/// Complete RFC 6890 / SSRF IP blocklist covering loopback, private, link-local,
/// CGNAT, unspecified/this-network, multicast, benchmarking, documentation,
/// reserved, NAT64, discard, site-local, and IPv4-mapped/compatible IPv6 ranges.
pub(crate) fn is_blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            o[0] == 0 // 0.0.0.0/8 ("This network", includes 0.0.0.0)
                || v4.is_loopback() // 127.0.0.0/8
                || v4.is_private() // 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16
                || v4.is_link_local() // 169.254.0.0/16
                || v4.is_broadcast() // 255.255.255.255
                || v4.is_documentation() // 192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24
                || v4.is_unspecified()
                || v4.is_multicast() // 224.0.0.0/4
                || (o[0] == 100 && (o[1] & 0b1100_0000) == 64) // 100.64.0.0/10 (CGNAT)
                || (o[0] == 192 && o[1] == 0 && o[2] == 0) // 192.0.0.0/24 (IETF Protocol Assignments)
                || (o[0] == 198 && (o[1] & 0xfe) == 18) // 198.18.0.0/15 (Benchmarking)
                || o[0] >= 240 // 240.0.0.0/4 (Reserved for future use)
        }
        IpAddr::V6(v6) => {
            let s = v6.segments();
            let is_nat64_well_known =
                s[0] == 0x0064 && s[1] == 0xff9b && s[2] == 0 && s[3] == 0 && s[4] == 0 && s[5] == 0;
            let is_nat64_local = s[0] == 0x0064 && s[1] == 0xff9b && s[2] == 0x0001;
            let is_discard = s[0] == 0x0100 && s[1] == 0 && s[2] == 0 && s[3] == 0;
            let is_documentation = s[0] == 0x2001 && s[1] == 0x0db8;
            let is_ula = (s[0] & 0xfe00) == 0xfc00;
            let is_link_local = (s[0] & 0xffc0) == 0xfe80;
            let is_site_local = (s[0] & 0xffc0) == 0xfec0;
            let embedded_v4 = || {
                Ipv4Addr::new(
                    (s[6] >> 8) as u8,
                    s[6] as u8,
                    (s[7] >> 8) as u8,
                    s[7] as u8,
                )
            };
            let is_ipv4_compatible = s[0] == 0 && s[1] == 0 && s[2] == 0 && s[3] == 0 && s[4] == 0 && s[5] == 0;
            let is_ipv4_translated = s[0] == 0 && s[1] == 0 && s[2] == 0 && s[3] == 0 && s[4] == 0xffff && s[5] == 0;

            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || is_ula
                || is_link_local
                || is_site_local
                || is_documentation
                || is_discard
                || is_nat64_well_known
                || is_nat64_local
                || v6.to_ipv4_mapped().is_some_and(|v4| is_blocked_ip(IpAddr::V4(v4)))
                || (is_ipv4_compatible && is_blocked_ip(IpAddr::V4(embedded_v4())))
                || (is_ipv4_translated && is_blocked_ip(IpAddr::V4(embedded_v4())))
        }
    }
}

/// Reject internal hostnames (stripping trailing FQDN dots) and blocked IP literals.
pub(crate) fn is_blocked_hostname(host: &str) -> bool {
    let lower = host.trim().trim_end_matches('.').to_ascii_lowercase();
    if lower.is_empty()
        || lower == "localhost"
        || lower.ends_with(".localhost")
        || lower.ends_with(".local")
        || lower == "internal"
        || lower.ends_with(".internal")
        || lower == "home.arpa"
        || lower.ends_with(".home.arpa")
    {
        return true;
    }
    let stripped = lower.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = stripped.parse::<IpAddr>() {
        if is_blocked_ip(ip) {
            return true;
        }
    }
    false
}

/// Check whether an IP returned by OS DNS resolution for a validated public hostname
/// should be blocked.
///
/// Compared with `is_blocked_ip` (which also blocks raw IP literals), DNS resolution on
/// real user devices legitimately produces two special translated ranges:
/// - `198.18.0.0/15` (RFC 2544): used as virtual Fake-IP by iOS/macOS/Android/desktop
///   TUN VPN proxies (Surge, Shadowrocket, Clash/Mihomo, Stash, Quantumult X, Loon).
/// - `64:ff9b::/96` (RFC 6052 Well-Known Prefix): synthesized by cellular 5G/LTE DNS64
///   for IPv4-only hosts; allowed only when the embedded IPv4 address itself is not blocked.
pub(crate) fn is_blocked_resolved_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            if o[0] == 198 && (o[1] & 0xfe) == 18 {
                return false;
            }
            is_blocked_ip(ip)
        }
        IpAddr::V6(v6) => {
            let s = v6.segments();
            let is_nat64_well_known = s[0] == 0x0064
                && s[1] == 0xff9b
                && s[2] == 0
                && s[3] == 0
                && s[4] == 0
                && s[5] == 0;
            if is_nat64_well_known {
                let embedded = Ipv4Addr::new(
                    (s[6] >> 8) as u8,
                    s[6] as u8,
                    (s[7] >> 8) as u8,
                    s[7] as u8,
                );
                return is_blocked_resolved_ip(IpAddr::V4(embedded));
            }
            is_blocked_ip(ip)
        }
    }
}

pub(crate) fn validate_resolved_addrs(addrs: &[SocketAddr]) -> Result<(), std::io::Error> {
    if addrs.is_empty() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "dns_no_records",
        ));
    }
    if addrs.iter().any(|addr| is_blocked_resolved_ip(addr.ip())) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "blocked_ip",
        ));
    }
    Ok(())
}

/// Custom DNS resolver that rejects hostnames resolving to any RFC 6890 / SSRF blocked IP
/// (defends against DNS rebinding and internal hostname aliases).
#[derive(Debug, Default, Clone, Copy)]
pub(crate) struct SafeDnsResolver;

impl Resolve for SafeDnsResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let host = name.as_str().to_owned();
        Box::pin(async move {
            let normalized = host.trim().trim_end_matches('.');
            if is_blocked_hostname(normalized) {
                return Err(Box::new(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "blocked_host",
                )) as Box<dyn std::error::Error + Send + Sync>);
            }
            let resolved: Vec<SocketAddr> = tokio::net::lookup_host((normalized, 0))
                .await
                .map_err(|e| Box::new(e) as Box<dyn std::error::Error + Send + Sync>)?
                .collect();
            validate_resolved_addrs(&resolved)
                .map_err(|e| Box::new(e) as Box<dyn std::error::Error + Send + Sync>)?;
            let addrs: Addrs = Box::new(resolved.into_iter());
            Ok(addrs)
        })
    }
}

fn cache() -> &'static Mutex<HashMap<ClientKey, Client>> {
    static CLIENTS: OnceLock<Mutex<HashMap<ClientKey, Client>>> = OnceLock::new();
    CLIENTS.get_or_init(|| Mutex::new(HashMap::new()))
}

#[cfg(not(target_os = "android"))]
fn platform_tls_config() -> Option<rustls::ClientConfig> {
    use rustls_platform_verifier::BuilderVerifierExt;
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .ok()?
        .with_platform_verifier()
        .ok()
        .map(|builder| builder.with_no_client_auth())
}

fn get_or_build(key: ClientKey) -> Result<Client, reqwest::Error> {
    if let Ok(guard) = cache().lock() {
        if let Some(existing) = guard.get(&key) {
            return Ok(existing.clone());
        }
    }
    let mut builder = Client::builder()
        .connect_timeout(Duration::from_secs(key.connect_timeout_secs));
    if key.timeout_secs > 0 {
        builder = builder.timeout(Duration::from_secs(key.timeout_secs));
    }
    #[cfg(not(target_os = "android"))]
    if let Some(tls) = platform_tls_config() {
        builder = builder.use_preconfigured_tls(tls);
    }
    if key.no_redirect {
        builder = builder.redirect(Policy::none());
    }
    if key.https_only {
        builder = builder.https_only(true);
    }
    if key.no_proxy {
        builder = builder.no_proxy();
    }
    if key.safe_dns {
        builder = builder.dns_resolver(Arc::new(SafeDnsResolver));
    }
    let built = builder.build()?;
    if let Ok(mut guard) = cache().lock() {
        return Ok(guard.entry(key).or_insert_with(|| built.clone()).clone());
    }
    Ok(built)
}

/// Pooled HTTPS/HTTP client for long streaming model/runtime downloads that
/// follow CDN redirects and use the system platform TLS verifier.
#[cfg_attr(any(target_os = "ios", target_os = "android"), allow(dead_code))]
pub fn public_download(connect_timeout_secs: u64) -> Result<Client, reqwest::Error> {
    get_or_build(ClientKey {
        https_only: false,
        no_proxy: false,
        no_redirect: false,
        safe_dns: false,
        connect_timeout_secs,
        timeout_secs: 0,
    })
}

pub fn no_redirect(connect_timeout_secs: u64, timeout_secs: u64) -> Result<Client, reqwest::Error> {
    get_or_build(ClientKey {
        https_only: false,
        no_proxy: false,
        no_redirect: true,
        safe_dns: false,
        connect_timeout_secs,
        timeout_secs,
    })
}

/// Direct HTTP/HTTPS client that bypasses OS HTTP proxy settings (useful for
/// LAN/NAS/domestic WebDAV endpoints to avoid extra local proxy CONNECT hops).
pub fn direct_no_redirect(
    connect_timeout_secs: u64,
    timeout_secs: u64,
) -> Result<Client, reqwest::Error> {
    get_or_build(ClientKey {
        https_only: false,
        no_proxy: true,
        no_redirect: true,
        safe_dns: false,
        connect_timeout_secs,
        timeout_secs,
    })
}

pub fn public_http_no_redirect(
    connect_timeout_secs: u64,
    timeout_secs: u64,
) -> Result<Client, reqwest::Error> {
    get_or_build(ClientKey {
        https_only: false,
        no_proxy: false,
        no_redirect: true,
        safe_dns: true,
        connect_timeout_secs,
        timeout_secs,
    })
}

/// Long-lived HTTPS/HTTP streaming client (e.g. SSE device-bus relay) with safe
/// DNS SSRF checks, no redirects, and no overall request timeout.
pub fn public_stream_no_redirect(connect_timeout_secs: u64) -> Result<Client, reqwest::Error> {
    get_or_build(ClientKey {
        https_only: false,
        no_proxy: false,
        no_redirect: true,
        safe_dns: true,
        connect_timeout_secs,
        timeout_secs: 0,
    })
}

#[cfg(not(feature = "app-store"))]
pub fn https_only_no_redirect(
    connect_timeout_secs: u64,
    timeout_secs: u64,
) -> Result<Client, reqwest::Error> {
    get_or_build(ClientKey {
        https_only: true,
        no_proxy: false,
        no_redirect: true,
        safe_dns: true,
        connect_timeout_secs,
        timeout_secs,
    })
}

#[cfg_attr(any(target_os = "ios", target_os = "android"), allow(dead_code))]
pub fn loopback_no_proxy(
    connect_timeout_secs: u64,
    timeout_secs: u64,
    no_redirect: bool,
) -> Result<Client, reqwest::Error> {
    get_or_build(ClientKey {
        https_only: false,
        no_proxy: true,
        no_redirect,
        safe_dns: false,
        connect_timeout_secs,
        timeout_secs,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::str::FromStr;

    #[test]
    fn blocks_rfc6890_ipv4_and_ipv6_ranges() {
        for blocked in [
            "0.0.0.0",
            "0.1.2.3",
            "10.0.0.1",
            "100.64.0.1",
            "100.127.255.254",
            "127.0.0.1",
            "169.254.169.254",
            "172.16.0.1",
            "192.0.0.1",
            "192.0.2.1",
            "192.168.1.1",
            "198.18.0.1",
            "198.19.255.254",
            "198.51.100.1",
            "203.0.113.5",
            "224.0.0.1",
            "239.255.255.250",
            "240.0.0.1",
            "255.255.255.255",
            "::",
            "::1",
            "64:ff9b::1.2.3.4",
            "64:ff9b:1::1",
            "100::1",
            "2001:db8::1",
            "fc00::1",
            "fd12::1",
            "fe80::1",
            "fec0::1",
            "ff02::1",
            "::ffff:127.0.0.1",
            "::ffff:10.0.0.1",
            "::ffff:198.18.0.1",
            "::127.0.0.1",
            "::10.0.0.1",
            "::ffff:0:127.0.0.1",
        ] {
            let ip = IpAddr::from_str(blocked).expect("valid ip");
            assert!(is_blocked_ip(ip), "expected blocked IP: {blocked}");
        }

        for allowed in [
            "1.1.1.1",
            "8.8.8.8",
            "93.184.216.34",
            "100.63.255.255",
            "100.128.0.1",
            "198.20.0.1",
            "2606:4700:4700::1111",
            "::ffff:8.8.8.8",
        ] {
            let ip = IpAddr::from_str(allowed).expect("valid ip");
            assert!(!is_blocked_ip(ip), "expected public IP: {allowed}");
        }
    }

    #[test]
    fn blocks_internal_hostnames_and_trailing_dots() {
        for host in [
            "localhost",
            "localhost.",
            "foo.localhost",
            "printer.local",
            "printer.local.",
            "metadata.google.internal",
            "metadata.google.internal.",
            "router.home.arpa",
            "home.arpa.",
            "127.0.0.1",
            "[::1]",
        ] {
            assert!(is_blocked_hostname(host), "expected blocked host: {host}");
        }
        assert!(!is_blocked_hostname("example.com"));
        assert!(!is_blocked_hostname("example.com."));
    }

    #[test]
    fn dns_validation_rejects_if_any_resolved_ip_is_blocked() {
        let public = SocketAddr::new(IpAddr::from_str("93.184.216.34").unwrap(), 443);
        let private = SocketAddr::new(IpAddr::from_str("127.0.0.1").unwrap(), 443);
        assert!(validate_resolved_addrs(&[public]).is_ok());
        assert!(validate_resolved_addrs(&[public, private]).is_err());
        assert!(validate_resolved_addrs(&[]).is_err());
    }

    #[test]
    fn dns_validation_allows_fake_ip_and_public_nat64_while_blocking_private_nat64() {
        let fake_ip = SocketAddr::new(IpAddr::from_str("198.18.18.68").unwrap(), 443);
        let nat64_public = SocketAddr::new(IpAddr::from_str("64:ff9b::93.184.216.34").unwrap(), 443);
        let nat64_loopback = SocketAddr::new(IpAddr::from_str("64:ff9b::127.0.0.1").unwrap(), 443);
        let nat64_private = SocketAddr::new(IpAddr::from_str("64:ff9b::10.0.0.1").unwrap(), 443);
        let nat64_metadata = SocketAddr::new(IpAddr::from_str("64:ff9b::169.254.169.254").unwrap(), 443);

        assert!(validate_resolved_addrs(&[fake_ip]).is_ok());
        assert!(validate_resolved_addrs(&[nat64_public]).is_ok());
        assert!(validate_resolved_addrs(&[nat64_loopback]).is_err());
        assert!(validate_resolved_addrs(&[nat64_private]).is_err());
        assert!(validate_resolved_addrs(&[nat64_metadata]).is_err());

        // Raw URL IP literals remain blocked.
        assert!(is_blocked_hostname("198.18.18.68"));
        assert!(is_blocked_hostname("[64:ff9b::93.184.216.34]"));
    }
}
