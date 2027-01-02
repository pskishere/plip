const MAX_URL_LENGTH = 2_048;

function isPrivateOrReservedIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if ([a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  // 0.0.0.0/8 (this network), 10.0.0.0/8 (RFC1918), 127.0.0.0/8 (loopback)
  if (a === 0 || a === 10 || a === 127) return true;
  // 100.64.0.0/10 (Carrier-Grade NAT, RFC 6598)
  if (a === 100 && b >= 64 && b <= 127) return true;
  // 169.254.0.0/16 (link-local & cloud metadata)
  if (a === 169 && b === 254) return true;
  // 172.16.0.0/12 (RFC1918)
  if (a === 172 && b >= 16 && b <= 31) return true;
  // 192.0.0.0/24 (IETF protocol assignments) & 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  // 192.168.0.0/16 (RFC1918)
  if (a === 192 && b === 168) return true;
  // 198.18.0.0/15 (benchmarking) & 198.51.100.0/24 (TEST-NET-2)
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  // 203.0.113.0/24 (TEST-NET-3)
  if (a === 203 && b === 0 && c === 113) return true;
  // 224.0.0.0/4 (multicast) & 240.0.0.0/4 (reserved/broadcast)
  if (a >= 224) return true;
  return false;
}

function isBlockedHostname(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!clean) return true;

  if (
    clean === 'localhost'
    || clean.endsWith('.localhost')
    || clean === 'local'
    || clean.endsWith('.local')
    || clean === 'localdomain'
    || clean.endsWith('.localdomain')
    || clean === 'internal'
    || clean.endsWith('.internal')
    || clean === 'home.arpa'
    || clean.endsWith('.home.arpa')
  ) {
    return true;
  }

  // Dotted-quad IPv4
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(clean);
  if (ipv4Match) {
    const [a, b, c, d] = ipv4Match.slice(1).map(Number);
    return isPrivateOrReservedIpv4Octets(a, b, c, d);
  }

  // Non-dotted numeric IPv4 encodings (e.g. 2130706433, 0x7f000001, 017700000001)
  if (/^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(clean)) {
    return true;
  }

  // IPv6 literals
  if (clean.includes(':')) {
    if (
      clean === '::'
      || clean === '::1'
      || /^0*:(?:0*:)*0*(?:1)?$/.test(clean)
      // ULA (fc00::/7), link-local (fe80::/10), site-local (fec0::/10), multicast (ff00::/8)
      || /^(?:fc|fd|fe[89ab]|fe[cdef]|ff)/i.test(clean)
      // NAT64 well-known prefix, documentation, discard-only
      || /^(?:64:ff9b:|2001:db8:|100::)/i.test(clean)
    ) {
      return true;
    }

    // IPv4-mapped / embedded dotted-quad IPv6 (e.g. ::ffff:127.0.0.1)
    const dottedTail = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(clean);
    if (dottedTail) {
      const [a, b, c, d] = dottedTail.slice(1).map(Number);
      return isPrivateOrReservedIpv4Octets(a, b, c, d);
    }

    // WHATWG-normalized IPv4-mapped/translated IPv6 hex tail (e.g. ::ffff:7f00:1)
    const mappedHex = /(?:^|:)ffff:(?:0+:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(clean);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      return isPrivateOrReservedIpv4Octets((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff);
    }

    // Deprecated IPv4-compatible IPv6 (::w.x.y.z normalized to ::xxxx:xxxx)
    const compatHex = /^::([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(clean);
    if (compatHex) {
      const hi = parseInt(compatHex[1], 16);
      const lo = parseInt(compatHex[2], 16);
      return isPrivateOrReservedIpv4Octets((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff);
    }

    return false;
  }

  // Require at least one dot for public DNS hostnames (rejects bare intranet labels like `metadata`).
  if (!clean.includes('.')) {
    return true;
  }

  return false;
}

/**
 * Strictly validates that a URL is a safe public `https://` URL:
 * - Rejects non-HTTPS schemes (`http:`, `javascript:`, `data:`, `file:`, etc.)
 * - Rejects credentials in the authority (`user:pass@`, `@`)
 * - Rejects loopback, RFC1918 private networks, link-local, `.local`, `.localhost`,
 *   private/reserved IPv6, and single-label internal hostnames.
 */
export function isSafePublicHttpsUrl(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) return false;
  // Disallow ASCII control characters and whitespace inside URLs.
  if (/[\u0000-\u001f\u007f\s]/.test(trimmed)) return false;
  if (!/^https:\/\//i.test(trimmed)) return false;

  // Reject any credentials or backslashes in the authority section before path/query/hash.
  const rest = trimmed.slice('https://'.length);
  const authority = rest.split(/[/?#]/, 1)[0] ?? '';
  if (!authority || authority.includes('@') || authority.includes('\\')) return false;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'https:') return false;
  if (parsed.username !== '' || parsed.password !== '') return false;
  if (isBlockedHostname(parsed.hostname)) return false;

  return true;
}
