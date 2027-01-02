// Server-side OAuth account store for the web reader: mirrors the desktop/mobile
// Rust providers (keyring) but persists encrypted credentials in StateDirectory.
// Only the browser holds the per-account decryption token (HttpOnly cookie value),
// so a stolen database file alone cannot read any provider token.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const SESSION_LIFETIME_MS = 90 * 24 * 3600 * 1000;

function directory() {
  return join(process.env.PLIP_MODEL_STATE_DIR
    || (process.env.STATE_DIRECTORY ? join(process.env.STATE_DIRECTORY, 'model-accounts') : join('.', 'model-accounts')));
}

const ALLOWED_KINDS = new Set(['chatgpt', 'claude', 'kimi', 'qwen', 'mistral', 'minimax']);
const idRe = /^[a-f0-9]{64}$/;

function validKind(kind) {
  return typeof kind === 'string' && ALLOWED_KINDS.has(kind);
}

function accountPath(kind, id) {
  if (!validKind(kind) || !validToken(id)) {
    throw new Error('Invalid model account identifier');
  }
  return join(directory(), `${kind}.${id}.json`);
}

export function validToken(value) {
  return typeof value === 'string' && idRe.test(value);
}

export function newToken() {
  return randomBytes(32).toString('hex');
}

function seal(token, payload) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(token, 'hex'), iv);
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify({ ...payload, expires: Date.now() + SESSION_LIFETIME_MS })),
    cipher.final(),
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
}

function unseal(token, blob) {
  const buf = Buffer.from(blob);
  if (buf.length < 29) return null;
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(token, 'hex'), buf.subarray(0, 12));
  decipher.setAuthTag(buf.subarray(12, 28));
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString());
  } catch {
    return null;
  }
  return parsed && typeof parsed === 'object' && Number.isSafeInteger(parsed.expires) ? parsed : null;
}

/** Persist an account. `id` is a stable per-account identifier chosen by the caller. */
export async function saveAccount(kind, id, token, account) {
  if (!validKind(kind) || !validToken(id) || !validToken(token)) {
    throw new Error('Invalid model account credentials');
  }
  await mkdir(directory(), { recursive: true, mode: 0o700 });
  await writeFile(accountPath(kind, id), seal(token, account), { mode: 0o600, flag: 'wx' });
}

/** Replace an existing record atomically (refresh rotation). */
export async function updateAccount(kind, id, token, account) {
  if (!validKind(kind) || !validToken(id) || !validToken(token)) {
    throw new Error('Invalid model account credentials');
  }
  const target = accountPath(kind, id);
  const temp = `${target}.${randomBytes(8).toString('hex')}.tmp`;
  await writeFile(temp, seal(token, account), { mode: 0o600, flag: 'wx' });
  try {
    await rename(temp, target);
  } catch (err) {
    await rm(temp, { force: true }).catch(() => {});
    throw err;
  }
}

export async function loadAccount(kind, id, token) {
  if (!validKind(kind) || !validToken(id) || !validToken(token)) return null;
  let blob;
  try {
    blob = await readFile(accountPath(kind, id));
  } catch {
    return null;
  }
  const payload = unseal(token, blob);
  if (!payload) return null;
  const { expires, ...account } = payload;
  if (expires <= Date.now()) {
    await rm(accountPath(kind, id), { force: true });
    return null;
  }
  return account;
}

export async function dropAccount(kind, id) {
  if (!validKind(kind) || !validToken(id)) return;
  await rm(accountPath(kind, id), { force: true });
}

/** Cookie header helper: plip_model_<kind>_<id> avoids per-provider suffix logic client-side. */
export function cookieName(kind, id) {
  return `plip_model_${kind}_${id}`;
}

export function parseModelCookies(cookieHeader = '') {
  const out = Object.create(null);
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    if (!trimmed.startsWith('plip_model_')) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 0) continue;
    const name = trimmed.slice(0, eq);
    const value = trimmed.slice(eq + 1);
    const rest = name.slice('plip_model_'.length);
    const underscore = rest.lastIndexOf('_');
    if (underscore <= 0) continue;
    const kind = rest.slice(0, underscore);
    const id = rest.slice(underscore + 1);
    if (validKind(kind) && validToken(id) && validToken(value)) out[kind] = { id, token: value };
  }
  return out;
}

export function sessionFlags(originProtocol, basePath) {
  return `; Path=${basePath}/api/model/; HttpOnly; SameSite=Strict` + (originProtocol === 'https:' ? '; Secure' : '');
}
