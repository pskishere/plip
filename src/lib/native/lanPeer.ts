/**
 * Optional authenticated LAN peer direct acceleration bridge.
 *
 * Desktop peers expose an ephemeral bearer-token-authenticated HTTP server on
 * RFC 1918 LAN interfaces and broadcast their encrypted `{ urls, token }`
 * announcement over the device event bus (`device.presence`). Mobile peers
 * decrypt announcements locally and register validated LAN targets with the
 * native Rust runtime so large assets download over local Wi-Fi before falling
 * back to WebDAV.
 */

import { decryptBusPayload, encryptBusPayload, type EncryptedBusEnvelope } from '../media/deviceBusCrypto';
import {
  invokeLanPeerSetTargets,
  invokeLanPeerStart,
  invokeLanPeerStop,
} from './tauriBridge';

export interface LanPeerServerInfo {
  port: number;
  urls: string[];
  token: string;
}

export interface LanPeerTarget {
  deviceId: string;
  urls: string[];
  token: string;
}

export interface LanPeerAnnouncement {
  urls: string[];
  token: string;
}

const MAX_LAN_PEERS = 8;
const MAX_URLS_PER_PEER = 8;
const HEX_TOKEN_RE = /^[0-9a-fA-F]{64}$/;
const DEVICE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const LAN_URL_RE = /^http:\/\/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3}):([1-9]\d{0,4})$/;

/**
 * Validate strictly that a LAN peer URL is `http://<rfc1918-ipv4>:<1..65535>`
 * with no path, query, fragment, or credentials (matching the Rust SSRF guard).
 */
export function isValidLanPeerUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  const match = LAN_URL_RE.exec(trimmed);
  if (!match) return false;
  const a = Number(match[1]);
  const b = Number(match[2]);
  const c = Number(match[3]);
  const d = Number(match[4]);
  const port = Number(match[5]);
  // Reject leading-zero octets (e.g. "010") to keep canonical dotted-quad form.
  if (
    String(a) !== match[1]
    || String(b) !== match[2]
    || String(c) !== match[3]
    || String(d) !== match[4]
  ) {
    return false;
  }
  if (a > 255 || b > 255 || c > 255 || d > 255 || port < 1 || port > 65535) {
    return false;
  }
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function sanitizeLanUrls(rawUrls: unknown): string[] {
  if (!Array.isArray(rawUrls)) return [];
  const urls: string[] = [];
  const seen = new Set<string>();
  for (const item of rawUrls) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!isValidLanPeerUrl(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    urls.push(trimmed);
    if (urls.length >= MAX_URLS_PER_PEER) break;
  }
  return urls;
}

function sanitizeLanToken(rawToken: unknown): string | null {
  if (typeof rawToken !== 'string') return null;
  const trimmed = rawToken.trim();
  return HEX_TOKEN_RE.test(trimmed) ? trimmed : null;
}

export async function encryptLanPeerAnnouncement(
  info: LanPeerServerInfo,
  secret: string,
): Promise<EncryptedBusEnvelope | null> {
  const urls = sanitizeLanUrls(info?.urls);
  const token = sanitizeLanToken(info?.token);
  if (!secret.trim() || urls.length === 0 || !token) return null;
  return encryptBusPayload(secret, { v: 1, urls, token });
}

export async function decryptLanPeerAnnouncement(
  enc: { iv: string; ct: string },
  secret: string,
): Promise<LanPeerAnnouncement | null> {
  if (!enc || typeof enc.iv !== 'string' || typeof enc.ct !== 'string' || !secret.trim()) {
    return null;
  }
  const decoded = await decryptBusPayload<unknown>(secret, enc);
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    return null;
  }
  const record = decoded as { urls?: unknown; token?: unknown };
  const urls = sanitizeLanUrls(record.urls);
  const token = sanitizeLanToken(record.token);
  if (urls.length === 0 || !token) return null;
  return { urls, token };
}

export async function startNativeLanPeerServer(secret: string): Promise<LanPeerServerInfo | null> {
  const trimmed = secret.trim();
  if (!trimmed) return null;
  const raw = await invokeLanPeerStart(trimmed);
  if (!raw || typeof raw !== 'object') return null;
  const port = typeof raw.port === 'number' && Number.isInteger(raw.port) && raw.port >= 1 && raw.port <= 65535
    ? raw.port
    : 0;
  const token = sanitizeLanToken(raw.token);
  if (!port || !token) return null;
  return {
    port,
    urls: sanitizeLanUrls(raw.urls),
    token,
  };
}

export async function stopNativeLanPeerServer(): Promise<void> {
  await invokeLanPeerStop();
}

export async function setNativeLanPeerTargets(targets: LanPeerTarget[]): Promise<void> {
  const sanitized: LanPeerTarget[] = [];
  const seenDevices = new Set<string>();
  for (const target of targets) {
    if (!target || typeof target !== 'object') continue;
    const deviceId = typeof target.deviceId === 'string' ? target.deviceId.trim() : '';
    if (!DEVICE_ID_RE.test(deviceId) || seenDevices.has(deviceId)) continue;
    const token = sanitizeLanToken(target.token);
    const urls = sanitizeLanUrls(target.urls);
    if (!token || urls.length === 0) continue;
    seenDevices.add(deviceId);
    sanitized.push({ deviceId, urls, token });
    if (sanitized.length >= MAX_LAN_PEERS) break;
  }
  await invokeLanPeerSetTargets(sanitized);
}
