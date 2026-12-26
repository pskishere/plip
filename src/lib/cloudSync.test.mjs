import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeWebDavBaseUrl, parseMultistatusXml } from './cloudSync.ts';

test('normalizeWebDavBaseUrl preserves custom ports and merges remote paths cleanly', () => {
  const a = normalizeWebDavBaseUrl('https://dav.example.com:5006', '/home/Plip/');
  assert.equal(a.baseUrl, 'https://dav.example.com:5006/home/Plip');
  assert.equal(a.basePath, '/home/Plip');
  assert.equal(a.displayEndpoint, 'dav.example.com:5006/home/Plip');

  const b = normalizeWebDavBaseUrl('https://dav.example.com:5006/home/Plip/');
  assert.deepEqual(b, a);

  const c = normalizeWebDavBaseUrl('http://192.168.1.10:5244/dav', '书籍/Plip');
  assert.equal(c.baseUrl, 'http://192.168.1.10:5244/dav/%E4%B9%A6%E7%B1%8D/Plip');
  assert.equal(c.basePath, '/dav/书籍/Plip');

  assert.throws(() => normalizeWebDavBaseUrl('ftp://dav.example.com/plip'), /cloud_invalid_url/);
  assert.throws(() => normalizeWebDavBaseUrl('https://dav.example.com', '../secret'), /cloud_invalid_url/);
  assert.throws(() => normalizeWebDavBaseUrl(''), /cloud_invalid_url/);
});

test('parseMultistatusXml handles Apache/Synology namespaces, 404 propstats, entities, and full URLs', () => {
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
  <D:response xmlns:lp1="DAV:">
    <D:href>/home/Plip</D:href>
    <D:propstat>
      <D:prop>
        <lp1:resourcetype><D:collection/></lp1:resourcetype>
        <lp1:getetag>"dir-1"</lp1:getetag>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
    <D:propstat>
      <D:prop><D:getcontentlength/></D:prop>
      <D:status>HTTP/1.1 404 Not Found</D:status>
    </D:propstat>
  </D:response>
  <D:response xmlns:lp1="DAV:">
    <D:href>https://dav.example.com:5006/home/Plip/books/0123456789abcdef0123456789abcdef/plip-book-v2-0123456789abcdef0123456789abcdef.json</D:href>
    <D:propstat>
      <D:prop>
        <lp1:resourcetype/>
        <lp1:getetag>&quot;abc-123&quot;</lp1:getetag>
        <lp1:getcontentlength>2048</lp1:getcontentlength>
        <lp1:getlastmodified>Sat, 26 Dec 2026 12:30:05 GMT</lp1:getlastmodified>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>
</D:multistatus>`;

  const entries = parseMultistatusXml(xml, '/home/Plip');
  assert.equal(entries.length, 2);
  assert.equal(entries[0].relativePath, '');
  assert.equal(entries[0].isDir, true);

  assert.equal(
    entries[1].relativePath,
    'books/0123456789abcdef0123456789abcdef/plip-book-v2-0123456789abcdef0123456789abcdef.json',
  );
  assert.equal(entries[1].name, 'plip-book-v2-0123456789abcdef0123456789abcdef.json');
  assert.equal(entries[1].isDir, false);
  assert.equal(entries[1].rev, '"abc-123"');
  assert.equal(entries[1].size, 2048);
  assert.equal(entries[1].modified, '2026-12-26T12:30:05Z');
});
