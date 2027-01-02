import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zipSync } from 'fflate';
import { buildAllFeaturePlugins } from './build-feature-plugins.mjs';
import {
  buildPluginSourceBundle,
  loadExternalPluginSources,
  renderPluginDirectoryHtml,
} from './publish-plugins.mjs';
import {
  renderMarkdownDocument,
  slugifyHeading,
} from './build-plugin-docs.mjs';
import { packPluginDirectory } from './pack-plipx.mjs';
import { buildPluginRegistry } from './build-plugin-registry.mjs';
import {
  parsePluginRegistryIndex,
  resolveRegistryEntrySignature,
} from '../src/core/plugins/pluginRegistry.ts';
import {
  generateEd25519KeyPair,
  verifyPluginSignature,
} from './plugin-signing.mjs';

before(async () => {
  await buildAllFeaturePlugins();
});

test('buildPluginSourceBundle packs archives, validates sha256, cleans stale files, and writes html', () => {
  const outDir = mkdtempSync(join(tmpdir(), 'plip-plugins-bundle-'));
  try {
    const stalePath = join(outDir, 'stale.plugin-0.0.1.plipx');
    writeFileSync(stalePath, 'stale');

    const res = buildPluginSourceBundle({
      baseUrl: 'https://plip.ycheung.cn/plugins',
      outDir,
      name: 'Plip Plugins',
      description: 'Official static source bundle',
    });

    assert.equal(existsSync(stalePath), false, 'stale .plipx should be cleaned');
    assert.equal(res.registryUrl, 'https://plip.ycheung.cn/plugins/registry.json');
    assert.ok(res.packed.length >= 2);
    assert.ok(res.htmlPath && existsSync(res.htmlPath));

    const rawRegistry = JSON.parse(readFileSync(join(outDir, 'registry.json'), 'utf8'));
    const validated = parsePluginRegistryIndex(rawRegistry);
    assert.equal(validated.ok, true);
    assert.equal(rawRegistry.description, 'Official static source bundle');

    const ids = rawRegistry.plugins.map((p) => p.id).sort();
    assert.deepEqual(ids, ['plip.ai', 'plip.notes']);
    assert.equal(rawRegistry.plugins.find((p) => p.id === 'plip.notes')?.kind, 'feature');
    assert.equal(rawRegistry.plugins.find((p) => p.id === 'plip.ai')?.kind, 'feature');

    for (const entry of rawRegistry.plugins) {
      const fileName = `${entry.id}-${entry.version}.plipx`;
      assert.equal(entry.downloadUrl, `https://plip.ycheung.cn/plugins/${encodeURIComponent(fileName)}`);
      const bytes = readFileSync(join(outDir, fileName));
      const actualSha = createHash('sha256').update(bytes).digest('hex');
      assert.equal(entry.sha256, actualSha);
      assert.equal(entry.sizeBytes, bytes.byteLength);
      assert.ok(entry.description && entry.description.length > 0);
      assert.ok(entry.locales?.['zh-CN']?.name);
      assert.match(entry.icon ?? '', /^data:image\/svg\+xml;base64,/);
    }

    const html = readFileSync(res.htmlPath, 'utf8');
    assert.match(html, /https:\/\/plip\.ycheung\.cn\/plugins\/registry\.json/);
    const headerHtml = html.match(/<header>[\s\S]*?<\/header>/)?.[0] ?? '';
    const mainHtml = html.match(/<main[\s\S]*?<\/main>/)?.[0] ?? '';
    assert.doesNotMatch(headerHtml, /docs\/plugin-development\/README\.md/);
    assert.match(mainHtml, /class="plugins-docs-link"[^>]*href="\/plugins\/docs\/"/);
    assert.doesNotMatch(mainHtml, /class="plugins-docs-link"[^>]*target="_blank"/);
    assert.equal(res.docsPages.length, 4, 'should generate all 4 in-site plugin docs pages');
    for (const docPage of res.docsPages) {
      assert.equal(existsSync(docPage.path), true, `doc page should exist: ${docPage.path}`);
    }
    const docsIndexHtml = readFileSync(join(outDir, 'docs', 'index.html'), 'utf8');
    assert.match(docsIndexHtml, /data-doc-lang="zh"/);
    assert.match(docsIndexHtml, /data-doc-lang="en"/);
    assert.match(docsIndexHtml, /href="\/plugins\/docs\/manifest-and-security\/"/);
    assert.match(docsIndexHtml, /href="\/plugins\/docs\/source-plugins\/"/);
    assert.match(docsIndexHtml, /href="\/plugins\/docs\/testing-and-publishing\/"/);
    assert.doesNotMatch(docsIndexHtml, /href="\.\/source-plugins\.md/);
    assert.match(docsIndexHtml, /"@type":"TechArticle"/);
    assert.match(docsIndexHtml, /"@type":"BreadcrumbList"/);
    assert.match(docsIndexHtml, /<meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1">/);
    assert.match(docsIndexHtml, /<link rel="alternate" type="text\/plain" href="\/llms-full\.txt" title="LLMs-Full\.txt">/);
    assert.match(docsIndexHtml, /<meta property="og:image:type" content="image\/webp">/);
    assert.match(docsIndexHtml, /<meta name="twitter:creator" content="@ycheungc">/);
    const docsPublishHtml = readFileSync(join(outDir, 'docs', 'testing-and-publishing', 'index.html'), 'utf8');
    assert.match(docsPublishHtml, /https:\/\/github\.com\/pskishere\/plip\/blob\/main\/src\/core\/plugins\/sandboxRunner\.test\.mjs/);
    assert.doesNotMatch(docsPublishHtml, /docs\/\.\.\//);
    assert.match(html, /class="wordmark" href="\/"/);
    assert.match(html, /class="shell masthead"/);
    assert.match(html, /<link rel="icon" href="\/plip-logo\.png">/);
    assert.match(html, /--canvas:\s*#ffffff/);
    assert.match(html, /--ink:\s*#2b313a/);
    assert.match(html, /href="\/app\/"[^>]*>网页版/);
    assert.match(html, /href="\/plugins\/" aria-current="page"/);
    assert.match(html, /class="lang-menu"/);
    assert.match(html, /plip_site_lang/);
    assert.match(html, /class="package-link plugin-download"/);
    assert.match(html, /plip\.ai/);
    assert.match(html, /plip\.notes/);
    assert.match(html, /class="plugin-icon-box"/);
    assert.match(html, /badge-platform">Desktop</);
    assert.match(html, /badge-platform">Android</);
    assert.match(html, /badge-platform">iOS</);

    // SEO/GEO head links and social metadata.
    assert.match(html, /<meta name="description" content="Official static source bundle">/);
    assert.match(html, /<meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1">/);
    assert.match(html, /<link rel="canonical" href="https:\/\/plip\.ycheung\.cn\/plugins\/">/);
    assert.match(html, /<link rel="alternate" type="text\/plain" href="https:\/\/plip\.ycheung\.cn\/llms\.txt" title="LLMs\.txt">/);
    assert.match(html, /<link rel="alternate" type="text\/plain" href="https:\/\/plip\.ycheung\.cn\/llms-full\.txt" title="LLMs-Full\.txt">/);
    assert.match(html, /<link rel="alternate" type="application\/json" href="https:\/\/plip\.ycheung\.cn\/plugins\/registry\.json" title="Plip Plugin Registry">/);
    assert.match(html, /<meta property="og:type" content="website">/);
    assert.match(html, /<meta property="og:site_name" content="Plip">/);
    assert.match(html, /<meta property="og:title" content="Plip · 插件">/);
    assert.match(html, /<meta property="og:description" content="Official static source bundle">/);
    assert.match(html, /<meta property="og:url" content="https:\/\/plip\.ycheung\.cn\/plugins\/">/);
    assert.match(html, /<meta property="og:image" content="https:\/\/plip\.ycheung\.cn\/plip-plugins\.webp">/);
    assert.match(html, /<meta property="og:image:type" content="image\/webp">/);
    assert.match(html, /<meta name="twitter:card" content="summary_large_image">/);
    assert.match(html, /<meta name="twitter:site" content="@ycheungc">/);
    assert.match(html, /<meta name="twitter:creator" content="@ycheungc">/);
    assert.match(html, /<meta name="twitter:title" content="Plip · 插件">/);
    assert.match(html, /<meta name="twitter:description" content="Official static source bundle">/);
    assert.match(html, /<meta name="twitter:image" content="https:\/\/plip\.ycheung\.cn\/plip-plugins\.webp">/);

    // Valid JSON-LD graph with CollectionPage + BreadcrumbList + ItemList + SoftwareApplication entries.
    const ldMatches = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
    assert.equal(ldMatches.length, 1, 'should emit exactly one JSON-LD script block');
    const ldRaw = ldMatches[0][1];
    assert.doesNotMatch(ldRaw, /<\/script/i);
    const ld = JSON.parse(ldRaw);
    assert.equal(ld['@context'], 'https://schema.org');
    assert.ok(Array.isArray(ld['@graph']));
    const collectionPage = ld['@graph'].find((node) => node['@type'] === 'CollectionPage');
    const breadcrumbList = ld['@graph'].find((node) => node['@type'] === 'BreadcrumbList');
    const itemList = ld['@graph'].find((node) => node['@type'] === 'ItemList');
    assert.ok(collectionPage, 'JSON-LD should include CollectionPage');
    assert.ok(breadcrumbList, 'JSON-LD should include BreadcrumbList');
    assert.equal(breadcrumbList.itemListElement.length, 2);
    assert.equal(collectionPage.url, 'https://plip.ycheung.cn/plugins/');
    assert.equal(collectionPage.primaryImageOfPage?.url, 'https://plip.ycheung.cn/plip-plugins.webp');
    assert.ok(itemList, 'JSON-LD should include ItemList');
    assert.equal(itemList.numberOfItems, rawRegistry.plugins.length);
    assert.equal(itemList.itemListElement.length, rawRegistry.plugins.length);

    // Static crawlability: every plugin appears in both JSON-LD and static semantic HTML (<article> + <dl>).
    for (const entry of rawRegistry.plugins) {
      const listItem = itemList.itemListElement.find((li) => li.item?.identifier === entry.id);
      assert.ok(listItem, `JSON-LD ItemList should contain ${entry.id}`);
      assert.equal(listItem['@type'], 'ListItem');
      const app = listItem.item;
      assert.equal(app['@type'], 'SoftwareApplication');
      assert.equal(app.softwareVersion, entry.version);
      assert.equal(app.downloadUrl, entry.downloadUrl);
      assert.ok(app.name && app.name.length > 0);
      assert.ok(app.description && app.description.length > 0);
      assert.deepEqual(app.featureList, entry.capabilities);
      assert.match(app.keywords, new RegExp(entry.capabilities[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      assert.match(app.softwareRequirements, /^Plip\b/);
      assert.equal(app.publisher?.name, 'Plip');
      assert.equal(app.offers?.price, '0');

      const articleRe = new RegExp(`<article class="plugin-card" id="${entry.id.replace(/\./g, '\\.')}" data-plugin-id="${entry.id.replace(/\./g, '\\.')}">([\\s\\S]*?)<\\/article>`);
      const articleMatch = html.match(articleRe);
      assert.ok(articleMatch, `static HTML should render <article> for ${entry.id}`);
      const articleHtml = articleMatch[1];
      assert.match(articleHtml, /<dl class="plugin-meta">/);
      assert.match(articleHtml, new RegExp(`<code class="meta-code">${entry.id.replace(/\./g, '\\.')}<\\/code>`));
      assert.match(articleHtml, new RegExp(`v${entry.version.replace(/\./g, '\\.')}`));
      for (const cap of entry.capabilities) {
        assert.match(articleHtml, new RegExp(`<code class="badge-cap">${cap}<\\/code>`));
      }
      if (entry.locales?.en?.description) {
        assert.ok(
          articleHtml.includes(entry.locales.en.description),
          `static HTML should include English description for ${entry.id}`,
        );
      }
      if (entry.locales?.['zh-CN']?.description) {
        assert.ok(
          articleHtml.includes(entry.locales['zh-CN'].description),
          `static HTML should include zh-CN description for ${entry.id}`,
        );
      }
    }

    // Official website HTML also renders configured community plugin source while keeping registry.json official-only.
    assert.match(html, /id="source-official"/);
    assert.match(html, /id="source-community"/);
    assert.match(html, /github:pskishere\/plip-community-plugins/);
    assert.doesNotMatch(html, /btn-copy-alt|复制 registry\.json/);
    assert.match(html, /href="https:\/\/github\.com\/pskishere\/plip-community-plugins"/);
    assert.match(html, /<article class="plugin-card" id="community\.x-source" data-plugin-id="community\.x-source">/);
    assert.match(html, /<article class="plugin-card" id="plip\.youtube" data-plugin-id="plip\.youtube">/);
    assert.match(html, /<article class="plugin-card" id="plip\.zlib" data-plugin-id="plip\.zlib">/);
    const communityItemList = ld['@graph'].find((node) => node['@id'] === 'https://plip.ycheung.cn/plugins/#plugin-list-community');
    assert.ok(communityItemList, 'JSON-LD should include secondary ItemList for community plugins');
    assert.equal(communityItemList.numberOfItems, 3);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('renderPluginDirectoryHtml escapes extraSources fields and keeps single-source layout when extraSources is empty', () => {
  const configured = loadExternalPluginSources();
  assert.ok(configured.some((s) => s.id === 'community' && s.sourceInput === 'github:pskishere/plip-community-plugins'));

  const baseIndex = {
    schemaVersion: 1,
    name: 'Plip Plugins',
    plugins: [
      {
        id: 'plip.notes',
        name: 'Notes',
        version: '1.0.0',
        description: 'Built-in notes',
        capabilities: ['notes-center'],
        platforms: ['desktop'],
        downloadUrl: 'https://plip.ycheung.cn/plugins/plip.notes-1.0.0.plipx',
        sha256: 'b'.repeat(64),
        sizeBytes: 1024,
      },
    ],
  };

  const singleHtml = renderPluginDirectoryHtml(baseIndex, 'https://plip.ycheung.cn/plugins/registry.json', { extraSources: [] });
  assert.doesNotMatch(singleHtml, /id="source-official"/);
  assert.doesNotMatch(singleHtml, /id="source-community"/);

  const multiHtml = renderPluginDirectoryHtml(baseIndex, 'https://plip.ycheung.cn/plugins/registry.json', {
    extraSources: [
      {
        id: 'extra',
        sourceInput: 'github:owner/repo"><script>alert(1)</script>',
        registryUrl: 'https://plugins.example.org/community/registry.json',
        repositoryUrl: 'https://github.com/owner/repo',
        repositoryLabel: 'owner/<script>x</script>',
        locales: {
          'zh-CN': { title: '社区源 </script>', description: '描述 & <tag>' },
          en: { title: 'Community </script>', description: 'Desc & <tag>' },
        },
        snapshot: {
          schemaVersion: 1,
          name: 'Community Feed',
          plugins: [
            {
              id: 'plip.notes',
              name: 'Community Notes',
              version: '1.0.1',
              description: 'Colliding ID test',
              capabilities: ['book-search'],
              platforms: ['web'],
              downloadUrl: 'https://plugins.example.org/community/plip.notes-1.0.1.plipx',
              sha256: 'c'.repeat(64),
              sizeBytes: 512,
            },
          ],
        },
      },
    ],
  });
  assert.doesNotMatch(multiHtml, /<script>alert\(1\)<\/script>/);
  assert.doesNotMatch(multiHtml, /<script>x<\/script>/);
  assert.match(multiHtml, /id="source-official"/);
  assert.match(multiHtml, /id="source-extra"/);
  assert.match(multiHtml, /id="extra-plip\.notes" data-plugin-id="plip\.notes"/);
});

test('packPluginDirectory produces bit-for-bit deterministic archives and identical sha256 hashes', async () => {
  const outA = mkdtempSync(join(tmpdir(), 'plip-plugins-det-a-'));
  const outB = mkdtempSync(join(tmpdir(), 'plip-plugins-det-b-'));
  try {
    const first = packPluginDirectory('src/plugins/notes/source-package', outA);
    // Pause across a second boundary so non-deterministic timestamps would diverge.
    await new Promise((r) => setTimeout(r, 1100));
    const second = packPluginDirectory('src/plugins/notes/source-package', outB);
    assert.equal(first.sha256, second.sha256);
    assert.deepEqual(first.bytes, second.bytes);
  } finally {
    rmSync(outA, { recursive: true, force: true });
    rmSync(outB, { recursive: true, force: true });
  }
});

test('packPluginDirectory rejects invalid JavaScript in manifest.entry', () => {
  const badDir = mkdtempSync(join(tmpdir(), 'plip-plugins-badjs-'));
  try {
    cpSync('src/plugins/notes/source-package', badDir, { recursive: true });
    writeFileSync(join(badDir, 'index.js'), 'module.exports = { broken(: };\n', 'utf8');
    assert.throws(
      () => packPluginDirectory(badDir),
      /invalid JavaScript/i,
    );
  } finally {
    rmSync(badDir, { recursive: true, force: true });
  }
});

test('buildPluginSourceBundle rejects non-public or non-https base URLs', () => {
  const outDir = mkdtempSync(join(tmpdir(), 'plip-plugins-invalid-'));
  try {
    assert.throws(
      () => buildPluginSourceBundle({ baseUrl: 'http://plip.ycheung.cn/plugins', outDir }),
      /public https/i,
    );
    assert.throws(
      () => buildPluginSourceBundle({ baseUrl: 'https://127.0.0.1/plugins', outDir }),
      /public https/i,
    );
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('buildPluginSourceBundle supports writeHtml=false and clean=false flags', () => {
  const outDir = mkdtempSync(join(tmpdir(), 'plip-plugins-opts-'));
  const olderSrc = mkdtempSync(join(tmpdir(), 'plip-plugins-older-'));
  try {
    const res = buildPluginSourceBundle({
      baseUrl: 'https://github.com/pskishere/plip/releases/download/plugins-latest',
      outDir,
      name: 'Plip Plugins',
      writeHtml: false,
    });
    assert.equal(res.htmlPath, null);
    assert.equal(existsSync(join(outDir, 'index.html')), false);
    assert.equal(existsSync(join(outDir, 'registry.json')), true);

    // Pack an older version (0.9.0) into outDir and verify clean=false keeps it while selecting the latest version.
    cpSync('src/plugins/notes/source-package', olderSrc, { recursive: true });
    const manifestPath = join(olderSrc, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const latestVersion = manifest.version;
    manifest.version = '0.9.0';
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    packPluginDirectory(olderSrc, outDir);
    const extraPath = join(outDir, 'plip.notes-0.9.0.plipx');
    assert.equal(existsSync(extraPath), true);

    const rebuilt = buildPluginSourceBundle({
      baseUrl: 'https://github.com/pskishere/plip/releases/download/plugins-latest',
      outDir,
      name: 'Plip Plugins',
      clean: false,
      writeHtml: false,
    });
    assert.equal(existsSync(extraPath), true);
    assert.equal(rebuilt.index.plugins.find((p) => p.id === 'plip.notes')?.version, latestVersion);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
    rmSync(olderSrc, { recursive: true, force: true });
  }
});

test('buildPluginRegistry rejects duplicate id@version collisions and archives missing manifest.entry', () => {
  const dupDir = mkdtempSync(join(tmpdir(), 'plip-plugins-dup-'));
  const missingEntryDir = mkdtempSync(join(tmpdir(), 'plip-plugins-noentry-'));
  try {
    const packed = packPluginDirectory('src/plugins/notes/source-package', dupDir);
    writeFileSync(join(dupDir, 'copy-plip.notes-1.0.0.plipx'), packed.bytes);
    assert.throws(
      () => buildPluginRegistry(dupDir, 'https://plip.ycheung.cn/plugins'),
      /Duplicate plugin archive/i,
    );

    const manifestBytes = readFileSync('src/plugins/notes/source-package/manifest.json');
    const archiveWithoutEntry = zipSync({ 'manifest.json': new Uint8Array(manifestBytes) });
    writeFileSync(join(missingEntryDir, 'plip.notes-1.0.0.plipx'), archiveWithoutEntry);
    assert.throws(
      () => buildPluginRegistry(missingEntryDir, 'https://plip.ycheung.cn/plugins'),
      /missing declared entry file/i,
    );
  } finally {
    rmSync(dupDir, { recursive: true, force: true });
    rmSync(missingEntryDir, { recursive: true, force: true });
  }
});

test('renderPluginDirectoryHtml escapes special HTML characters and JSON-LD payloads', () => {
  const html = renderPluginDirectoryHtml(
    {
      schemaVersion: 1,
      name: 'Plip <script>alert(1)</script>',
      description: 'Safe & "quoted" </script>',
      plugins: [
        {
          id: 'plip.safe',
          name: 'Safe </script><img onerror=alert(1)>',
          version: '1.2.3',
          minAppVersion: '1.0.2',
          description: 'Desc with <tag> & "quotes" </script>',
          capabilities: ['book-search'],
          platforms: ['desktop', 'web'],
          downloadUrl: 'https://plugins.example.org/catalog/plip.safe-1.2.3.plipx',
          sha256: 'a'.repeat(64),
          sizeBytes: 2048,
          locales: {
            'zh-CN': { name: '安全插件 </script>', description: '中文 <说明> & "测试"' },
            en: { name: 'Safe Plugin </script>', description: 'English <desc> & "test"' },
          },
        },
      ],
    },
    'https://plugins.example.org/catalog/registry.json',
  );
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.doesNotMatch(html, /<img onerror=alert\(1\)>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /Safe &amp; &quot;quoted&quot; &lt;\/script&gt;/);

  // Derived canonical, llms.txt, registry, and OG URLs follow the configured origin/baseUrl.
  assert.match(html, /<link rel="canonical" href="https:\/\/plugins\.example\.org\/catalog\/">/);
  assert.match(html, /<link rel="alternate" type="text\/plain" href="https:\/\/plugins\.example\.org\/llms\.txt" title="LLMs\.txt">/);
  assert.match(html, /<link rel="alternate" type="application\/json" href="https:\/\/plugins\.example\.org\/catalog\/registry\.json"/);
  assert.match(html, /<meta property="og:url" content="https:\/\/plugins\.example\.org\/catalog\/">/);
  assert.match(html, /<meta property="og:image" content="https:\/\/plugins\.example\.org\/plip-plugins\.webp">/);

  // JSON-LD escapes `<` as `\u003c` and parses back cleanly.
  const ldMatch = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
  assert.ok(ldMatch, 'JSON-LD script should be present');
  assert.doesNotMatch(ldMatch[1], /</, 'JSON-LD must escape raw < characters');
  assert.match(ldMatch[1], /\\u003c\/script\\u003e/);
  const ld = JSON.parse(ldMatch[1]);
  assert.equal(ld['@context'], 'https://schema.org');
  const collection = ld['@graph'].find((node) => node['@type'] === 'CollectionPage');
  const list = ld['@graph'].find((node) => node['@type'] === 'ItemList');
  assert.equal(collection.name, 'Plip <script>alert(1)</script>');
  assert.equal(collection.url, 'https://plugins.example.org/catalog/');
  assert.equal(list.itemListElement[0].item.name, 'Safe Plugin </script>');
  assert.equal(list.itemListElement[0].item.softwareRequirements, 'Plip >= 1.0.2');
});

test('buildPluginSourceBundle signs every entry with Ed25519 and rejects malformed signatures in registry parsing', () => {
  const outDir = mkdtempSync(join(tmpdir(), 'plip-plugins-signed-'));
  try {
    const keyPair = generateEd25519KeyPair('plip-test-2026');
    const keyPath = join(outDir, 'test-ed25519.pem');
    writeFileSync(keyPath, keyPair.privateKeyPem, { mode: 0o600 });

    const res = buildPluginSourceBundle({
      baseUrl: 'https://plip.ycheung.cn/plugins',
      outDir,
      name: 'Signed Plip Plugins',
      writeHtml: false,
      signKey: keyPath,
      keyId: 'plip-test-2026',
    });

    assert.equal(res.index.publicKeys?.['plip-test-2026'], keyPair.publicKeyBase64);
    assert.ok(res.index.plugins.length >= 2);
    for (const entry of res.index.plugins) {
      assert.equal(entry.signature?.algorithm, 'ed25519');
      assert.equal(entry.signature?.keyId, 'plip-test-2026');
      const resolved = resolveRegistryEntrySignature(res.index, entry);
      assert.equal(resolved?.publicKey, keyPair.publicKeyBase64);
      assert.equal(
        verifyPluginSignature({
          id: entry.id,
          version: entry.version,
          sha256: entry.sha256,
          signature: entry.signature,
          publicKeyBase64: resolved.publicKey,
        }),
        true,
      );
      // Tampered SHA-256 fails Ed25519 verification.
      assert.equal(
        verifyPluginSignature({
          id: entry.id,
          version: entry.version,
          sha256: '0'.repeat(64),
          signature: entry.signature,
          publicKeyBase64: resolved.publicKey,
        }),
        false,
      );
    }

    // Re-parsing written registry.json preserves signatures and drops entries with malformed signatures.
    const rawJson = JSON.parse(readFileSync(join(outDir, 'registry.json'), 'utf8'));
    const parsedGood = parsePluginRegistryIndex(rawJson);
    assert.equal(parsedGood.ok, true);
    assert.equal(parsedGood.index.plugins.length, res.index.plugins.length);

    rawJson.plugins[0].signature.value = 'not-valid-base64!!!';
    const parsedBad = parsePluginRegistryIndex(rawJson);
    assert.equal(parsedBad.ok, true);
    assert.equal(parsedBad.index.plugins.length, res.index.plugins.length - 1);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('renderMarkdownDocument escapes HTML, blocks unsafe URLs, rewrites relative links, and produces GitHub-compatible slugs', () => {
  assert.equal(slugifyHeading('1. 书源插件（`book-search` / `book-download`）'), '1-书源插件book-search--book-download');
  assert.equal(slugifyHeading('三、5 分钟快速入门：编写第一个 `.plipx` 插件'), '三5-分钟快速入门编写第一个-plipx-插件');

  const rendered = renderMarkdownDocument([
    '# Title <script>alert(1)</script>',
    '',
    'See [API](./source-plugins.md#sec), [`test`](../../src/app.ts), and [bad](javascript:alert(1)).',
    '',
    '> [!TIP]',
    '> Use `host.http.fetch`.',
    '',
    '| Col A | Col B |',
    '| :--- | :---: |',
    '| `a\\|b` | **bold** |',
    '',
    '```js',
    'const x = "<script>";',
    '```',
  ].join('\n'), { docsBasePath: '/plugins/docs/' });

  assert.doesNotMatch(rendered.html, /<script>alert\(1\)<\/script>/);
  assert.doesNotMatch(rendered.html, /javascript:alert/);
  assert.match(rendered.html, /href="\/plugins\/docs\/source-plugins\/#sec"/);
  assert.match(rendered.html, /href="https:\/\/github\.com\/pskishere\/plip\/blob\/main\/src\/app\.ts"[^>]*><code>test<\/code><\/a>/);
  assert.match(rendered.html, /class="doc-callout" data-kind="tip"/);
  assert.match(rendered.html, /<div class="doc-table-wrap" tabindex="0" role="region" aria-label="Table">/);
  assert.match(rendered.html, /<code>a\|b<\/code>/);
  assert.match(rendered.html, /class="btn-copy-code copy-code-btn"/);
  assert.match(rendered.html, /&lt;script&gt;/);
});
