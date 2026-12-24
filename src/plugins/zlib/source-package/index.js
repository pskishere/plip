// Reference `.plipx` book-source adapter running strictly against the host RPC bridge.
// No DOM, no Tauri invoke, no plaintext cookie access.

const DEFAULT_SITE = 'z-library.sk';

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

async function resolveSite(host) {
  return (await host.storage.get('preferred_site')) || DEFAULT_SITE;
}

module.exports = {
  async search(params = {}) {
    const query = String(params.query || '').trim();
    const page = Math.max(1, Number(params.page) || 1);
    if (!query) return { items: [], hasNext: false };
    const site = await resolveSite(host);
    const body = new URLSearchParams({ message: query, page: String(page), limit: '20' }).toString();
    const res = await host.http.fetch({
      url: `https://${site}/eapi/book/search`,
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
      redirect: 'deny',
    });
    if (res.status === 429) throw new Error('rate_limited');
    if (res.status < 200 || res.status >= 300) throw new Error('unavailable');
    let json;
    try {
      json = JSON.parse(res.bodyText);
    } catch {
      throw new Error('invalid_response');
    }
    if (!json || json.success !== 1 || !Array.isArray(json.books)) {
      throw new Error('invalid_response');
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
    };
  },

  async resolveDownload(params = {}) {
    const item = params.item || {};
    const raw = item.raw || {};
    if (!raw.id || !raw.hash) return { ok: false, errorCode: 'file_unavailable' };
    const site = await resolveSite(host);
    const res = await host.http.fetch({
      url: `https://${site}/eapi/book/${encodeURIComponent(String(raw.id))}/${encodeURIComponent(String(raw.hash))}/file`,
      method: 'GET',
      redirect: 'deny',
    });
    if (res.status === 401 || res.status === 403) return { ok: false, errorCode: 'auth_required' };
    if (res.status === 429) return { ok: false, errorCode: 'rate_limited' };
    if (res.status < 200 || res.status >= 300) return { ok: false, errorCode: 'unavailable' };
    let json;
    try {
      json = JSON.parse(res.bodyText);
    } catch {
      return { ok: false, errorCode: 'invalid_response' };
    }
    const link = json && json.file && json.file.downloadLink;
    if (!link) return { ok: false, errorCode: 'file_unavailable' };
    const absoluteUrl = new URL(String(link), `https://${site}`).href;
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
    const site = await resolveSite(host);
    const body = new URLSearchParams({ email, password }).toString();
    const res = await host.http.fetch({
      url: `https://${site}/eapi/user/login`,
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
      redirect: 'deny',
    });
    if (res.status === 401 || res.status === 403) throw new Error('auth_required');
    if (res.status === 429) throw new Error('rate_limited');
    if (res.status < 200 || res.status >= 300) throw new Error('unavailable');
    let json;
    try {
      json = JSON.parse(res.bodyText);
    } catch {
      throw new Error('invalid_response');
    }
    if (!json || json.success !== 1) throw new Error('auth_required');
    const label = String((json.user && (json.user.email || json.user.name)) || email);
    await host.auth.saveSession({ label });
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
