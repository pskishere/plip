import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Architecture guard for the plugin boundaries documented in
 * docs/plugin-architecture/07-final-scope-and-spec.md.
 */
const SRC = dirname(fileURLToPath(import.meta.url));

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(name) && !name.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

const files = walk(SRC).map((file) => ({ file, rel: relative(SRC, file).replaceAll('\\', '/') }));

function importsOf(file) {
  const source = readFileSync(file, 'utf8');
  const specs = [];
  for (const match of source.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)['"](\.{1,2}\/[^'"]+)['"]/g)) {
    specs.push(relative(SRC, resolve(dirname(file), match[1])).replaceAll('\\', '/'));
  }
  return specs;
}

const isPluginInternal = (target) => target.startsWith('plugins/');
const PLUGIN_PUBLIC_SURFACE = /^plugins\/(builtin|[^/]+\/entry)(\.tsx?)?$/;

test('host code reaches built-in plugins only through their public entry / builtin manifest', () => {
  const violations = [];
  for (const { file, rel } of files) {
    if (rel.startsWith('plugins/')) continue;
    for (const target of importsOf(file)) {
      if (isPluginInternal(target) && !PLUGIN_PUBLIC_SURFACE.test(target)) {
        violations.push(`${rel} -> ${target}`);
      }
    }
  }
  assert.deepEqual(violations, []);
});

test('plugin system core and the reader never import plugin modules', () => {
  const violations = [];
  for (const { file, rel } of files) {
    if (!rel.startsWith('core/') && !rel.startsWith('components/reader/')) continue;
    for (const target of importsOf(file)) {
      if (isPluginInternal(target)) violations.push(`${rel} -> ${target}`);
    }
  }
  assert.deepEqual(violations, []);
});

test('plugins do not import each other', () => {
  const violations = [];
  for (const { file, rel } of files) {
    const own = rel.match(/^plugins\/([^/]+)\//)?.[1];
    if (!own) continue;
    for (const target of importsOf(file)) {
      const other = target.match(/^plugins\/([^/]+)\//)?.[1];
      if (other && other !== own) violations.push(`${rel} -> ${target}`);
    }
  }
  assert.deepEqual(violations, []);
});

test('the host names the YouTube source plugin id in exactly one module', () => {
  const offenders = files
    .filter(({ rel }) => !rel.includes('source-package/') && rel !== 'lib/media/mediaSourceIdentity.ts')
    // String literals and `plip.youtube:${…}` templates; backticked mentions in comments are fine.
    .filter(({ file }) => /['"]plip\.youtube['"]|`plip\.youtube:\$\{/.test(readFileSync(file, 'utf8')))
    .map(({ rel }) => rel);
  assert.deepEqual(offenders, []);
});
