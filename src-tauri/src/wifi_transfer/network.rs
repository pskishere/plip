use std::collections::{HashMap, HashSet};
use std::net::{Ipv4Addr, SocketAddr, UdpSocket};

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct LanCandidate {
    pub(super) iface: String,
    pub(super) ip: Ipv4Addr,
    pub(super) point_to_point: bool,
    pub(super) broadcast: bool,
}

/// Returns true for IPv4 addresses that cannot be reached from another device
/// on the local Wi-Fi network (loopback, link-local, multicast, or RFC 2544
/// 198.18.0.0/15 FakeIP/TUN ranges used by Clash/Surge/Shadowrocket/Mihomo).
pub(crate) fn is_unusable_lan_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    let is_benchmark_or_fake_ip = a == 198 && (b == 18 || b == 19);
    ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_link_local()
        || ip.is_multicast()
        || ip.is_broadcast()
        || ip.is_documentation()
        || is_benchmark_or_fake_ip
}

fn is_cgnat_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    a == 100 && (64..=127).contains(&b)
}

fn is_excluded_interface(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    const EXCLUDED_PREFIXES: &[&str] = &[
        "lo",
        "utun",
        "tun",
        "tap",
        "ppp",
        "ipsec",
        "wg",
        "tailscale",
        "zt",
        "pdp_ip",
        "rmnet",
        "v4-rmnet",
        "ccmni",
        "wwan",
        "clat",
        "awdl",
        "llw",
        "anpi",
        "nan",
        "gif",
        "stf",
        "feth",
        "docker",
        "veth",
        "br-",
        "virbr",
        "vmnet",
        "vboxnet",
        "cni",
        "flannel",
        "podman",
    ];
    EXCLUDED_PREFIXES
        .iter()
        .any(|prefix| lower.starts_with(prefix))
}

fn score_lan_candidate(c: &LanCandidate) -> Option<i32> {
    if is_unusable_lan_ipv4(c.ip) || c.point_to_point || is_excluded_interface(&c.iface) {
        return None;
    }

    let lower = c.iface.to_ascii_lowercase();
    let iface_score = if lower == "en0"
        || lower == "wlan0"
        || lower.starts_with("wlan")
        || lower.starts_with("wlp")
        || lower.starts_with("wifi")
    {
        300
    } else if lower == "en1"
        || lower == "eth0"
        || lower.starts_with("en")
        || lower.starts_with("eth")
        || lower.starts_with("em")
    {
        220
    } else if lower.starts_with("ap") || lower.starts_with("bridge") {
        // Personal hotspot / shared bridge (e.g. iOS/macOS bridge100, Android ap0)
        110
    } else if c.broadcast {
        150
    } else {
        50
    };

    let [a, b, _, _] = c.ip.octets();
    let ip_score = if a == 192 && b == 168 {
        80
    } else if a == 10 {
        60
    } else if a == 172 && (16..=31).contains(&b) {
        50
    } else if is_cgnat_ipv4(c.ip) {
        10
    } else {
        20
    };

    Some(iface_score + ip_score)
}

pub(super) fn rank_lan_candidates(candidates: Vec<LanCandidate>) -> Vec<Ipv4Addr> {
    let mut best_by_ip: HashMap<Ipv4Addr, (i32, String)> = HashMap::new();
    for candidate in candidates {
        let Some(score) = score_lan_candidate(&candidate) else {
            continue;
        };
        let replace = match best_by_ip.get(&candidate.ip) {
            Some((prev_score, prev_iface)) => {
                score > *prev_score || (score == *prev_score && candidate.iface < *prev_iface)
            }
            None => true,
        };
        if replace {
            best_by_ip.insert(candidate.ip, (score, candidate.iface));
        }
    }

    let mut ranked: Vec<(Ipv4Addr, i32, String)> = best_by_ip
        .into_iter()
        .map(|(ip, (score, iface))| (ip, score, iface))
        .collect();
    ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.2.cmp(&b.2)).then_with(|| a.0.cmp(&b.0)));
    ranked.into_iter().map(|(ip, _, _)| ip).collect()
}

#[cfg(unix)]
fn enumerate_unix_ipv4_interfaces() -> Vec<LanCandidate> {
    use std::ffi::CStr;

    let mut out = Vec::new();
    let mut ptr: *mut libc::ifaddrs = std::ptr::null_mut();
    // SAFETY: `getifaddrs` initializes `ptr` on success and we free it with `freeifaddrs`.
    if unsafe { libc::getifaddrs(&mut ptr) } != 0 || ptr.is_null() {
        return out;
    }

    let mut cur = ptr;
    while !cur.is_null() {
        // SAFETY: `cur` is a valid node in the linked list returned by `getifaddrs`.
        let ifa = unsafe { &*cur };
        cur = ifa.ifa_next;

        if ifa.ifa_addr.is_null() || ifa.ifa_name.is_null() {
            continue;
        }
        let flags = ifa.ifa_flags as u32;
        let up = (flags & (libc::IFF_UP as u32)) != 0;
        let running = (flags & (libc::IFF_RUNNING as u32)) != 0;
        let loopback = (flags & (libc::IFF_LOOPBACK as u32)) != 0;
        if !up || !running || loopback {
            continue;
        }

        // SAFETY: `ifa_addr` was verified non-null above.
        let family = unsafe { (*ifa.ifa_addr).sa_family as i32 };
        if family != libc::AF_INET {
            continue;
        }

        // SAFETY: `sa_family == AF_INET` guarantees `ifa_addr` points to a `sockaddr_in`.
        let sin = unsafe { &*(ifa.ifa_addr as *const libc::sockaddr_in) };
        let ip = Ipv4Addr::from(sin.sin_addr.s_addr.to_ne_bytes());
        // SAFETY: `ifa_name` is a NUL-terminated C string when non-null.
        let iface = unsafe { CStr::from_ptr(ifa.ifa_name) }
            .to_string_lossy()
            .into_owned();
        out.push(LanCandidate {
            iface,
            ip,
            point_to_point: (flags & (libc::IFF_POINTOPOINT as u32)) != 0,
            broadcast: (flags & (libc::IFF_BROADCAST as u32)) != 0,
        });
    }

    // SAFETY: `ptr` was allocated by `getifaddrs`.
    unsafe { libc::freeifaddrs(ptr) };
    out
}

fn udp_probe_lan_ipv4s() -> Vec<Ipv4Addr> {
    // Probe RFC 1918 private destinations first so local LAN routes win over
    // VPN/Clash TUN default routes (`8.8.8.8`), and filter out FakeIP 198.18/15.
    const TARGETS: &[&str] = &[
        "192.168.1.1:80",
        "192.168.0.1:80",
        "192.168.31.1:80",
        "10.0.0.1:80",
        "172.16.0.1:80",
        "8.8.8.8:80",
        "1.1.1.1:80",
    ];
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    for target in TARGETS {
        let Ok(socket) = UdpSocket::bind("0.0.0.0:0") else {
            continue;
        };
        if socket.connect(target).is_ok() {
            if let Ok(SocketAddr::V4(v4)) = socket.local_addr() {
                let ip = *v4.ip();
                if !is_unusable_lan_ipv4(ip) && !is_cgnat_ipv4(ip) && seen.insert(ip) {
                    result.push(ip);
                }
            }
        }
    }
    result
}

pub(crate) fn detect_lan_ipv4_candidates() -> Vec<Ipv4Addr> {
    #[cfg(unix)]
    {
        let ranked = rank_lan_candidates(enumerate_unix_ipv4_interfaces());
        if !ranked.is_empty() {
            return ranked;
        }
    }
    udp_probe_lan_ipv4s()
}

#[cfg(any(target_os = "ios", target_os = "macos"))]
pub(super) fn trigger_local_network_permission(lan_ip: Ipv4Addr) {
    // Apple TN3179: passively listening on a TCP socket may not surface the
    // Local Network permission dialog before an external peer times out. Sending
    // a harmless 1-byte unicast UDP datagram to the local subnet discard port
    // (UDP/9) triggers local network privacy evaluation immediately without
    // requiring the restricted multicast entitlement.
    let [a, b, c, d] = lan_ip.octets();
    let peer_last = if d == 1 { 254 } else { 1 };
    let peer = SocketAddr::from(([a, b, c, peer_last], 9));
    if let Ok(sock) = UdpSocket::bind(SocketAddr::from((lan_ip, 0))) {
        let _ = sock.set_nonblocking(true);
        let _ = sock.send_to(&[0u8], peer);
    }
}
