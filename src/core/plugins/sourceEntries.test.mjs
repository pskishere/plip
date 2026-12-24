import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveShelfSourceEntries } from './sourceEntries.ts';

const ytPlugin = {
  id: 'plip.youtube',
  name: 'YouTube Source',
  hasBookSearch: false,
  hasMediaSource: true,
};

const zlibPlugin = {
  id: 'plip.zlib',
  name: 'Zlib Source',
  hasBookSearch: true,
  hasMediaSource: false,
};

const thirdPartyMedia = {
  id: 'vendor.vimeo',
  name: 'Vimeo Source',
  hasBookSearch: false,
  hasMediaSource: true,
};

const thirdPartyBooks = {
  id: 'vendor.opds',
  name: 'OPDS Catalog',
  hasBookSearch: true,
  hasMediaSource: false,
};

test('resolveShelfSourceEntries preserves built-in entries when no external plugins are installed', () => {
  const res = resolveShelfSourceEntries({
    externalPlugins: [],
    builtinZlibEnabled: true,
    builtinYoutubeEnabled: true,
  });
  assert.equal(res.showBuiltinYoutubeButton, true);
  assert.equal(res.externalYoutubePlugin, null);
  assert.deepEqual(res.extraShelfPlugins, []);
  assert.equal(res.showBuiltinZlibCommand, true);
  assert.deepEqual(res.commandPlugins, []);
});

test('resolveShelfSourceEntries deduplicates built-in YouTube and Zlib when official .plipx packages are installed', () => {
  const res = resolveShelfSourceEntries({
    externalPlugins: [thirdPartyMedia, ytPlugin, thirdPartyBooks, zlibPlugin],
    builtinZlibEnabled: true,
    builtinYoutubeEnabled: true,
  });
  assert.equal(res.showBuiltinYoutubeButton, false);
  assert.equal(res.externalYoutubePlugin?.id, 'plip.youtube');
  assert.equal(res.showBuiltinZlibCommand, false);
  assert.deepEqual(res.extraShelfPlugins.map((p) => p.id), ['plip.zlib', 'vendor.opds', 'vendor.vimeo']);
  assert.deepEqual(res.commandPlugins.map((p) => p.id), ['plip.zlib', 'vendor.opds', 'plip.youtube', 'vendor.vimeo']);
});

test('resolveShelfSourceEntries keeps built-in YouTube hidden on web/non-native while respecting disabled Zlib', () => {
  const res = resolveShelfSourceEntries({
    externalPlugins: [],
    builtinZlibEnabled: false,
    builtinYoutubeEnabled: false,
  });
  assert.equal(res.showBuiltinYoutubeButton, false);
  assert.equal(res.showBuiltinZlibCommand, false);
});
