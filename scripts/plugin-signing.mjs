#!/usr/bin/env node
/**
 * Ed25519 signing and verification helpers for Plip `.plipx` plugin archives.
 *
 * Canonical domain-separated payload (must match Rust `src-tauri/src/plugin_host.rs`):
 *   `plip-plugin-v1\n<plugin_id>\n<version>\n<sha256_hex_lowercase>`
 *
 * Usage (generate a fresh signing keypair):
 *   node scripts/plugin-signing.mjs keygen [--key-id plip-official-2026] [--out ./plip-signing.pem]
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
  verify as cryptoVerify,
} from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const PLUGIN_SIGNATURE_DOMAIN = 'plip-plugin-v1';
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const VALID_KEY_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export function buildPluginSigningPayload(id, version, sha256) {
  return Buffer.from(
    `${PLUGIN_SIGNATURE_DOMAIN}\n${String(id).trim()}\n${String(version).trim()}\n${String(sha256).trim().toLowerCase()}`,
    'utf8',
  );
}

export function extractRawEd25519PublicKey(keyObject) {
  const pubKey = keyObject.type === 'private' ? createPublicKey(keyObject) : keyObject;
  if (pubKey.asymmetricKeyType !== 'ed25519') {
    throw new Error(`Expected Ed25519 key, got ${pubKey.asymmetricKeyType ?? 'unknown'}`);
  }
  const spkiDer = pubKey.export({ type: 'spki', format: 'der' });
  if (
    spkiDer.length !== ED25519_SPKI_PREFIX.length + 32
    || !spkiDer.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)
  ) {
    throw new Error('Unexpected Ed25519 SPKI DER encoding');
  }
  return Buffer.from(spkiDer.subarray(ED25519_SPKI_PREFIX.length));
}

export function deriveEd25519KeyId(rawPublicKey32) {
  const digest = createHash('sha256').update(rawPublicKey32).digest('hex');
  return `ed25519-${digest.slice(0, 12)}`;
}

export function generateEd25519KeyPair(customKeyId) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const rawPub = extractRawEd25519PublicKey(publicKey);
  const keyId = customKeyId?.trim() || deriveEd25519KeyId(rawPub);
  if (!VALID_KEY_ID_RE.test(keyId)) {
    throw new Error(`Invalid signing keyId: ${keyId}`);
  }
  return {
    keyId,
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKeyBase64: rawPub.toString('base64'),
  };
}

/**
 * Load an Ed25519 private key from either a PEM string or a file path on disk.
 */
export function loadEd25519SigningKey(keyOrPath, customKeyId) {
  const raw = String(keyOrPath ?? '').trim();
  if (!raw) throw new Error('Missing Ed25519 signing key');
  const pem = raw.includes('-----BEGIN')
    ? raw
    : existsSync(resolve(raw))
      ? readFileSync(resolve(raw), 'utf8')
      : (() => {
          throw new Error(`Signing key file not found: ${raw}`);
        })();
  const privateKey = createPrivateKey(pem);
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error(`Expected Ed25519 private key, got ${privateKey.asymmetricKeyType ?? 'unknown'}`);
  }
  const rawPub = extractRawEd25519PublicKey(privateKey);
  const keyId = customKeyId?.trim() || deriveEd25519KeyId(rawPub);
  if (!VALID_KEY_ID_RE.test(keyId)) {
    throw new Error(`Invalid signing keyId: ${keyId}`);
  }
  return {
    privateKey,
    keyId,
    publicKeyBase64: rawPub.toString('base64'),
  };
}

export function signPluginPackage({ id, version, sha256, privateKey, keyId }) {
  const payload = buildPluginSigningPayload(id, version, sha256);
  const sig = cryptoSign(null, payload, privateKey);
  return {
    algorithm: 'ed25519',
    keyId,
    value: sig.toString('base64'),
  };
}

export function verifyPluginSignature({ id, version, sha256, signature, publicKeyBase64 }) {
  if (!signature || signature.algorithm !== 'ed25519' || typeof signature.value !== 'string') {
    return false;
  }
  try {
    const rawPub = Buffer.from(String(publicKeyBase64 ?? '').trim(), 'base64');
    const rawSig = Buffer.from(signature.value.trim(), 'base64');
    if (rawPub.length !== 32 || rawSig.length !== 64) return false;
    const pubKey = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, rawPub]),
      format: 'der',
      type: 'spki',
    });
    const payload = buildPluginSigningPayload(id, version, sha256);
    return cryptoVerify(null, payload, pubKey, rawSig);
  } catch {
    return false;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  if (args[0] !== 'keygen') {
    console.error('Usage: node scripts/plugin-signing.mjs keygen [--key-id <id>] [--out <private.pem>]');
    process.exit(1);
  }
  let keyId;
  let outPath;
  for (let i = 1; i < args.length; i += 1) {
    if (args[i] === '--key-id' && args[i + 1]) keyId = args[++i];
    else if (args[i] === '--out' && args[i + 1]) outPath = args[++i];
  }
  const pair = generateEd25519KeyPair(keyId);
  if (outPath) {
    const abs = resolve(outPath);
    writeFileSync(abs, pair.privateKeyPem, { mode: 0o600 });
    console.log(`Wrote Ed25519 private key to ${abs} (mode 0600)`);
  } else {
    console.log(pair.privateKeyPem.trim());
  }
  console.log(`keyId=${pair.keyId}`);
  console.log(`publicKeyBase64=${pair.publicKeyBase64}`);
}
