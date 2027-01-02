import { existsSync, readFileSync, statSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { isPrivateIp } from './http-guard.mjs';

export const MODELSCOPE_ASSET_PATHS = Object.freeze({
  'llama-cpp-b12894-macos-arm64': 'runtime/llama-b12894-bin-macos-arm64.tar.gz',
  'llama-cpp-b12894-macos-x64': 'runtime/llama-b12894-bin-macos-x64.tar.gz',
  'llama-cpp-b12894-win-arm64': 'runtime/llama-b12894-bin-win-cpu-arm64.zip',
  'llama-cpp-b12894-win-x64': 'runtime/llama-b12894-bin-win-cpu-x64.zip',
  'sherpa-onnx-v1.13.8-macos-arm64': 'runtime/sherpa-onnx-v1.13.8-osx-arm64-shared-lib.tar.bz2',
  'sherpa-onnx-v1.13.8-macos-x64': 'runtime/sherpa-onnx-v1.13.8-osx-x64-shared-lib.tar.bz2',
  'sherpa-onnx-v1.13.8-win-x64': 'runtime/sherpa-onnx-v1.13.8-win-x64-shared-MT-Release-lib.tar.bz2',
  'sherpa-onnx-v1.13.8-win-arm64': 'runtime/sherpa-onnx-v1.13.8-win-arm64-shared-MT-Release-lib.tar.bz2',
  'sherpa-zipvoice-int8-zh-en': 'models/sherpa-onnx-zipvoice-distill-int8-zh-en-emilia.tar.bz2',
  'sherpa-zipvoice-fp32-zh-en': 'models/sherpa-onnx-zipvoice-distill-fp32-zh-en-emilia.tar.bz2',
  'sherpa-vocos-24khz': 'models/vocos_24khz.onnx',
  'sherpa-sense-voice-int8': 'models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2',
  'speech-cpp-v0.20.3-macos-arm64': 'runtime/speech-0.20.3-macos-arm64-metal.zip',
  'speech-cpp-v0.20.3-win-x64': 'runtime/speech-0.20.3-windows-x64-vulkan.zip',
  'qwen3-tts-0.6b-customvoice-q6_k': 'models/Qwen3-TTS-12Hz-0.6B-CustomVoice-Q6_K.gguf',
});

export const BUILTIN_DOMESTIC_ASSET_MIRRORS = Object.freeze({
  // Official Tencent Hunyuan ModelScope repo (bit-for-bit verified SHA-256 match)
  // followed by hf-mirror.com (same commit).
  'hy-mt3-1.8b-q4_k_m': [
    'https://www.modelscope.cn/models/Tencent-Hunyuan/Hy-MT3-1.8B-GGUF/resolve/d90a5d2b61c8598c9cc313464bd74930f526fb2b/Hy-MT3-1.8B-Q4_K_M.gguf',
    'https://hf-mirror.com/tencent/Hy-MT3-1.8B-GGUF/resolve/02969629feae5b30a9c084179517a5de188f8862/Hy-MT3-1.8B-Q4_K_M.gguf',
  ],
  'qwen3-tts-0.6b-customvoice-q6_k': [
    'https://hf-mirror.com/sakasegawa/Qwen3-TTS-12Hz-0.6B-CustomVoice-GGUF/resolve/fd9df9364613a92a86b4137074bc281204823033/Qwen3-TTS-12Hz-0.6B-CustomVoice-Q6_K.gguf',
  ],
});

const VALID_REPO_RE = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/;
const VALID_REVISION_RE = /^[A-Za-z0-9._/-]{1,80}$/;
const VALID_ASSET_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function isBlockedHost(hostname) {
  const lower = hostname.trim().replace(/\.$/, '').toLowerCase();
  if (!lower || lower === 'localhost' || lower.endsWith('.localhost')
    || lower.endsWith('.local') || lower === 'internal' || lower.endsWith('.internal')
    || lower === 'home.arpa' || lower.endsWith('.home.arpa')) {
    return true;
  }
  const stripped = lower.replace(/^\[|\]$/g, '');
  if (isIP(stripped)) return isPrivateIp(stripped);
  return false;
}

export function normalizeMirrorUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /[\r\n]/.test(trimmed)) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
  if (parsed.port && parsed.port !== '443') return null;
  if (isBlockedHost(parsed.hostname)) return null;
  return parsed.href;
}

export function normalizeBaseUrl(raw) {
  const normalized = normalizeMirrorUrl(raw);
  if (!normalized) return null;
  return normalized.endsWith('/') ? normalized : normalized + '/';
}

export function normalizeModelScopeRepo(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^\/+|\/+$/g, '');
  if (!VALID_REPO_RE.test(trimmed)) return null;
  const [owner, repo] = trimmed.split('/');
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') return null;
  return `${owner}/${repo}`;
}

function modelScopeResolveUrl(repo, revision, relPath) {
  const rev = VALID_REVISION_RE.test(revision) && !revision.includes('..') ? revision : 'master';
  return `https://www.modelscope.cn/models/${repo}/resolve/${rev}/${relPath}`;
}

function dedupeStrings(values) {
  const out = [];
  const seen = new Set();
  for (const item of values) {
    if (typeof item === 'string' && item && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

export function buildModelMirrorsManifest({
  modelscopeRepo,
  modelscopeRevision = 'master',
  translationMirrorBases = [],
  override = null,
} = {}) {
  const repo = normalizeModelScopeRepo(override?.modelscopeRepo ?? modelscopeRepo);
  const revision = typeof override?.modelscopeRevision === 'string' && VALID_REVISION_RE.test(override.modelscopeRevision)
    ? override.modelscopeRevision
    : modelscopeRevision;

  const assets = {};
  const addAssetUrls = (id, urls) => {
    if (!VALID_ASSET_ID_RE.test(id)) return;
    const valid = urls.map(normalizeMirrorUrl).filter(Boolean);
    if (!valid.length) return;
    assets[id] = dedupeStrings([...(assets[id] ?? []), ...valid]);
  };

  if (override?.assets && typeof override.assets === 'object' && !Array.isArray(override.assets)) {
    for (const [id, urls] of Object.entries(override.assets)) {
      if (Array.isArray(urls)) addAssetUrls(id, urls);
    }
  }

  for (const [id, urls] of Object.entries(BUILTIN_DOMESTIC_ASSET_MIRRORS)) {
    addAssetUrls(id, urls);
  }

  if (repo) {
    for (const [id, relPath] of Object.entries(MODELSCOPE_ASSET_PATHS)) {
      addAssetUrls(id, [modelScopeResolveUrl(repo, revision, relPath)]);
    }
  }

  const rawBergamotBases = [
    ...(Array.isArray(override?.bergamotBases) ? override.bergamotBases : []),
    ...translationMirrorBases,
    ...(repo ? [modelScopeResolveUrl(repo, revision, 'bergamot/')] : []),
  ];
  const bergamotBases = dedupeStrings(rawBergamotBases.map(normalizeBaseUrl).filter(Boolean));

  const rawGithubPrefixes = Array.isArray(override?.githubPrefixes) ? override.githubPrefixes : [];
  const githubPrefixes = dedupeStrings(rawGithubPrefixes.map(normalizeBaseUrl).filter(Boolean));

  return {
    schemaVersion: 1,
    ...(typeof override?.updatedAt === 'string' && override.updatedAt.trim()
      ? { updatedAt: override.updatedAt.trim() }
      : {}),
    ...(repo ? { modelscopeRepo: repo } : {}),
    assets,
    bergamotBases,
    githubPrefixes,
  };
}

export function createModelMirrorsStore({
  directory,
  modelscopeRepo,
  modelscopeRevision = 'master',
  translationMirrorBases = [],
} = {}) {
  const filePath = directory ? join(directory, 'model-mirrors.json') : null;
  let cachedManifest = null;
  let cachedStamp = null;

  const loadOverride = () => {
    if (!filePath || !existsSync(filePath)) return { stamp: 'none', override: null };
    try {
      const info = statSync(filePath);
      const stamp = `${info.mtimeMs}:${info.size}`;
      if (stamp === cachedStamp && cachedManifest) {
        return { stamp, cached: true };
      }
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      return { stamp, override: parsed && typeof parsed === 'object' ? parsed : null };
    } catch {
      return { stamp: 'error', override: null };
    }
  };

  const getManifest = () => {
    const state = loadOverride();
    if (state.cached && cachedManifest) return cachedManifest;
    cachedManifest = buildModelMirrorsManifest({
      modelscopeRepo,
      modelscopeRevision,
      translationMirrorBases,
      override: state.override,
    });
    cachedStamp = state.stamp;
    return cachedManifest;
  };

  const handle = (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ error: 'Method not allowed' }));
    }
    const body = Buffer.from(JSON.stringify(getManifest(), null, 2) + '\n', 'utf8');
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': body.byteLength,
      'Cache-Control': 'public, max-age=300, must-revalidate',
      'Access-Control-Allow-Origin': '*',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    return res.end(req.method === 'HEAD' ? undefined : body);
  };

  return {
    getManifest,
    getBergamotBases: () => getManifest().bergamotBases,
    handle,
  };
}
