import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const sessionSeconds = 30 * 24 * 3600;
const lifetime = sessionSeconds * 1000;

function directory() {
  return process.env.PLIP_ZLIB_SESSION_DIR ||
    (process.env.STATE_DIRECTORY ? join(process.env.STATE_DIRECTORY, 'web-sessions') : join(homedir(), '.local', 'share', 'plip', 'web-sessions'));
}

function recordPath(token) {
  return join(directory(), createHash('sha256').update(token).digest('hex'));
}

export async function forgetSession(token) {
  if (token) await rm(recordPath(token), { force: true });
}

export async function readSession(token) {
  if (!token) return null;
  let record;
  try { record = await readFile(recordPath(token)); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  let session;
  try {
    const decipher = createDecipheriv('aes-256-gcm', Buffer.from(token, 'hex'), record.subarray(0, 12));
    decipher.setAuthTag(record.subarray(12, 28));
    session = JSON.parse(Buffer.concat([decipher.update(record.subarray(28)), decipher.final()]).toString());
  } catch {
    await forgetSession(token);
    return null;
  }
  if (session.expires > Date.now()) return session;
  await forgetSession(token);
  return null;
}

export async function rememberSession(account) {
  const dir = directory();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const now = Date.now();
  for (const name of await readdir(dir)) {
    if (!/^[a-f0-9]{64}$/.test(name)) continue;
    const path = join(dir, name);
    const info = await stat(path).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    if (info && info.mtimeMs + lifetime <= now) await rm(path, { force: true });
  }
  // Only the browser holds the decryption key. The filename is its one-way digest.
  const key = randomBytes(32);
  const token = key.toString('hex');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify({ ...account, expires: now + lifetime })), cipher.final()]);
  await writeFile(recordPath(token), Buffer.concat([iv, cipher.getAuthTag(), encrypted]), { mode: 0o600, flag: 'wx' });
  return token;
}
