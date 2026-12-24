// Reference `.plipx` book-source adapter running strictly against the host RPC bridge.
// No DOM, no Tauri invoke, no plaintext cookie access.

const MIRROR_SITES = [
  'z-library.sk',
  'z-lib.by',
  'z-library.ec',
  'z-library.website',
  'z-lib.gd',
  'z-lib.gl',
  'z-library.qa',
  'zlib.bz',
  'z-lib.sk',
  '1lib.sk',
  'article.sk',
  'articles.sk',
  'z-library.im',
  'z-lib.fm',
];

const EAPI_HEADERS = {
  source: 'android',
  accept: 'application/json',
};

const MAX_MIRROR_FAILOVER = 4;

function allowedCover(url) {
  if (typeof url !== 'string') return undefined;
  try {
    const parsed = new URL(url);
    if (
      parsed.protocol === 'https:' &&
      !parsed.username &&
      !parsed.password &&
      !parsed.port &&
      parsed.hostname.endsWith('.cdn-zlib.sk')
    ) {
      return parsed.href;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function safeFileName(title, ext) {
  const stem = String(title || 'ebook').replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').trim().slice(0, 110) || 'ebook';
  const cleanExt = String(ext || '').toLowerCase().trim();
  const safeExt = cleanExt === 'fb2.zip' || /^[a-z0-9]{1,12}$/.test(cleanExt) ? cleanExt : 'bin';
  return `${stem}.${safeExt}`;
}

async function candidateSites(host, explicitSite) {
  const ordered = [];
  const cleanExplicit = typeof explicitSite === 'string' ? explicitSite.trim().toLowerCase() : '';
  if (cleanExplicit && MIRROR_SITES.includes(cleanExplicit)) {
    ordered.push(cleanExplicit);
  }
  const preferred = (await host.storage.get('preferred_site')) || '';
  const clean = String(preferred).trim().toLowerCase();
  if (clean && MIRROR_SITES.includes(clean) && !ordered.includes(clean)) {
    ordered.push(clean);
  }
  for (const site of MIRROR_SITES) {
    if (!ordered.includes(site)) ordered.push(site);
  }
  return ordered;
}

async function rememberSite(host, site) {
  if (host && host.storage && typeof host.storage.set === 'function') {
    try {
      await host.storage.set('preferred_site', site);
    } catch {
      // Best-effort mirror caching.
    }
  }
}

function classifyPayloadError(json, fallbackCode) {
  const raw = String((json && (json.error || json.message)) || '').trim();
  if (/daily\s*limit|download\s*limit|limit\s*reached|quota|每日.*上限|额度/i.test(raw)) {
    return 'quota';
  }
  if (/login|sign\s*in|unauthoriz|forbidden|credentials|登录/i.test(raw)) {
    return 'auth_required';
  }
  if (/too\s*many|rate\s*limit|频繁/i.test(raw)) {
    return 'rate_limited';
  }
  return fallbackCode;
}

function extractDownloadLink(json) {
  const candidates = [
    json && json.file && json.file.downloadLink,
    json && json.downloadLink,
    json && json.url,
    json && json.link,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return '';
}

async function fetchJsonWithFailover(host, buildRequest, allowFailover, explicitSite) {
  const sites = await candidateSites(host, explicitSite);
  const attempts = allowFailover ? sites.slice(0, MAX_MIRROR_FAILOVER) : [sites[0]];
  let lastError = 'unavailable';

  for (let i = 0; i < attempts.length; i += 1) {
    const site = attempts[i];
    let res;
    try {
      res = await host.http.fetch(buildRequest(site));
    } catch {
      lastError = 'network';
      continue;
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error('auth_required');
    }
    if (res.status === 429) {
      throw new Error('rate_limited');
    }
    if (res.status < 200 || res.status >= 300) {
      lastError = 'unavailable';
      continue;
    }
    let json;
    try {
      json = JSON.parse(res.bodyText);
    } catch {
      lastError = 'invalid_response';
      continue;
    }
    if (i > 0 || (explicitSite && site === String(explicitSite).trim().toLowerCase())) {
      await rememberSite(host, site);
    }
    return { site, json };
  }

  throw new Error(lastError);
}

module.exports = {
  async setSite(input) {
    const raw = typeof input === 'string' ? input : (input && input.site);
    const clean = String(raw || '').trim().toLowerCase();
    if (clean && MIRROR_SITES.includes(clean)) {
      await rememberSite(host, clean);
      return { site: clean };
    }
    return { site: null };
  },

  async search(params = {}) {
    const query = String(params.query || '').trim();
    const page = Math.max(1, Number(params.page) || 1);
    const requestedSite = typeof params.site === 'string' ? params.site.trim().toLowerCase() : '';
    if (!query) return { items: [], hasNext: false };
    const body = new URLSearchParams({ message: query, page: String(page), limit: '20' }).toString();
    const { site, json } = await fetchJsonWithFailover(
      host,
      (candidate) => ({
        url: `https://${candidate}/eapi/book/search`,
        method: 'POST',
        headers: {
          ...EAPI_HEADERS,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body,
        redirect: 'deny',
      }),
      true,
      requestedSite,
    );
    if (!json || json.success !== 1 || !Array.isArray(json.books)) {
      throw new Error(classifyPayloadError(json, 'invalid_response'));
    }
    const items = json.books.map((book) => ({
      externalId: `${book.id}:${book.hash || ''}`,
      title: String(book.title || ''),
      ...(book.author ? { author: String(book.author) } : {}),
      ...(allowedCover(book.cover) ? { coverUrl: allowedCover(book.cover) } : {}),
      ...(book.extension ? { ext: String(book.extension) } : {}),
      ...(book.filesizeString ? { sizeText: String(book.filesizeString) } : {}),
      raw: book,
    }));
    const pagination = json.pagination || {};
    const hasNext = Boolean(pagination.next) || (
      typeof pagination.total_pages === 'number' && page < pagination.total_pages
    );
    return {
      items,
      hasNext,
      ...(typeof pagination.total_pages === 'number' ? { totalPages: pagination.total_pages } : {}),
      site,
    };
  },

  async resolveDownload(params = {}) {
    const item = params.item || {};
    const raw = item.raw || {};
    const id = String(raw.id || '').trim();
    const hash = String(raw.hash || '').trim();
    const requestedSite = typeof params.site === 'string' ? params.site.trim().toLowerCase() : '';
    if (!id || !hash) return { ok: false, errorCode: 'file_unavailable' };
    let site;
    let json;
    try {
      const result = await fetchJsonWithFailover(
        host,
        (candidate) => ({
          url: `https://${candidate}/eapi/book/${encodeURIComponent(id)}/${encodeURIComponent(hash)}/file`,
          method: 'GET',
          headers: { ...EAPI_HEADERS },
          redirect: 'deny',
        }),
        true,
        requestedSite,
      );
      site = result.site;
      json = result.json;
    } catch (error) {
      const code = error instanceof Error ? error.message : 'unavailable';
      return { ok: false, errorCode: code };
    }
    if (!json || json.success !== 1) {
      return { ok: false, errorCode: classifyPayloadError(json, 'file_unavailable') };
    }
    const link = extractDownloadLink(json);
    if (!link) return { ok: false, errorCode: classifyPayloadError(json, 'file_unavailable') };
    const absoluteUrl = new URL(link, `https://${site}`).href;
    return {
      ok: true,
      url: absoluteUrl,
      fileName: safeFileName(item.title || raw.title, item.ext || raw.extension),
      format: item.ext || raw.extension || undefined,
    };
  },

  async login(form = {}) {
    const email = String(form.email || '').trim();
    const password = String(form.password || '');
    if (!email || !password) throw new Error('auth_required');
    const body = new URLSearchParams({ email, password }).toString();
    const { site, json } = await fetchJsonWithFailover(
      host,
      (candidate) => ({
        url: `https://${candidate}/eapi/user/login`,
        method: 'POST',
        headers: {
          ...EAPI_HEADERS,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body,
        redirect: 'deny',
      }),
      true,
    );
    if (!json || json.success !== 1) {
      throw new Error(classifyPayloadError(json, 'auth_required'));
    }
    await rememberSite(host, site);
    const user = json.user || {};
    const label = String(user.email || user.name || email);
    const userId = user.id != null ? String(user.id).trim() : '';
    const userKey = String(user.remix_userkey || user.remix_user_key || '').trim();
    const hasTokenCreds = /^\d+$/.test(userId) && userKey.length > 0;
    await host.auth.saveSession({
      label,
      ...(hasTokenCreds
        ? {
            origins: MIRROR_SITES.map((mirror) => `https://${mirror}`),
            cookies: { remix_userid: userId, remix_userkey: userKey },
            headers: { 'remix-userid': userId, 'remix-userkey': userKey },
          }
        : {}),
    });
    return { signedIn: true, label };
  },

  async logout() {
    await host.auth.clearCookies();
    await host.auth.clearSession();
  },

  async account() {
    return host.auth.getSession();
  },
};
