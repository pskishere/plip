#!/usr/bin/env node
/**
 * Static architecture & hygiene check for the Plip frontend codebase.
 *
 * Enforces:
 * 1. No runtime circular dependencies inside `src/` (Tarjan SCC).
 * 2. No mid-file static `import` statements (keeps module dependencies scannable at top).
 */

import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const SRC_DIR = path.join(ROOT, 'src');
const RESOLVE_EXTS = ['', '.ts', '.tsx', '.mjs', '.js', '/index.ts', '/index.tsx'];

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', 'target', '.git', 'dist'].includes(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

function resolveRelative(fromFile, specifier) {
  if (!specifier.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [base];
  if (/\.(js|mjs)$/.test(base)) {
    const stem = base.replace(/\.(js|mjs)$/, '');
    candidates.push(`${stem}.ts`, `${stem}.tsx`);
  }
  for (const candidate of candidates) {
    for (const ext of RESOLVE_EXTS) {
      const target = `${candidate}${ext}`;
      if (fs.existsSync(target) && fs.statSync(target).isFile()) {
        return path.relative(ROOT, target);
      }
    }
  }
  return null;
}

function extractRuntimeImports(source) {
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  const specs = [];
  const re =
    /(?:^|\n)\s*(?:import|export)\s+(?!type\b)(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)/g;
  let match;
  while ((match = re.exec(stripped))) {
    const full = match[0];
    const braceMatch = full.match(/\{([\s\S]*?)\}/);
    if (braceMatch && !full.includes('* as') && !/^\s*import\s+[A-Za-z_$]/.test(full)) {
      const items = braceMatch[1]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (items.length > 0 && items.every((item) => item.startsWith('type '))) continue;
    }
    specs.push(match[1] || match[2]);
  }
  return specs;
}

function findRuntimeCycles(srcFiles) {
  const graph = new Map(srcFiles.map((f) => [f, new Set()]));
  for (const file of srcFiles) {
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
    for (const spec of extractRuntimeImports(text)) {
      const target = resolveRelative(path.join(ROOT, file), spec);
      if (target && graph.has(target)) {
        graph.get(file).add(target);
      }
    }
  }

  let index = 0;
  const stack = [];
  const onStack = new Set();
  const indices = new Map();
  const lowlink = new Map();
  const cycles = [];

  function strongConnect(v) {
    indices.set(v, index);
    lowlink.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);

    for (const w of graph.get(v) ?? []) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const component = [];
      let w;
      do {
        w = stack.pop();
        onStack.delete(w);
        component.push(w);
      } while (w !== v);
      if (component.length > 1) {
        cycles.push(component.sort());
      }
    }
  }

  for (const node of graph.keys()) {
    if (!indices.has(node)) strongConnect(node);
  }
  return cycles;
}

function findMidFileImports(srcFiles) {
  const findings = [];
  for (const file of srcFiles) {
    if (!/\.(ts|tsx)$/.test(file)) continue;
    const lines = fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n');
    let seenNonImport = false;
    let inImport = false;
    for (let i = 0; i < lines.length; i += 1) {
      const t = lines[i].trim();
      if (!t || t.startsWith('//') || t.startsWith('/*') || t.startsWith('*') || t.startsWith('*/')) continue;
      if (inImport) {
        if (t.includes(';') || t.includes(' from ')) inImport = false;
        continue;
      }
      if (/^import\s/.test(t)) {
        if (seenNonImport) findings.push(`${file}:${i + 1}: ${t}`);
        if (!t.includes(';') && !t.includes(' from ') && !/^import\s+['"]/.test(t)) inImport = true;
      } else if (!/^['"]use /.test(t)) {
        seenNonImport = true;
      }
    }
  }
  return findings;
}

const srcFiles = walk(SRC_DIR)
  .map((f) => path.relative(ROOT, f))
  .filter((f) => /\.(ts|tsx|mjs|js)$/.test(f) && !f.endsWith('.d.ts') && !f.endsWith('.test.mjs'));

const cycles = findRuntimeCycles(srcFiles);
const midFileImports = findMidFileImports(srcFiles);
const allowCycles = process.argv.includes('--warn-only');

if (cycles.length > 0) {
  console.error(`[arch] Found ${cycles.length} runtime circular dependency group(s):`);
  for (const cycle of cycles) {
    console.error(`  - ${cycle.join(' <-> ')}`);
  }
  if (!allowCycles) {
    process.exitCode = 1;
  }
}

if (midFileImports.length > 0) {
  console.error(`[arch] Found ${midFileImports.length} mid-file static import(s):`);
  for (const item of midFileImports) {
    console.error(`  - ${item}`);
  }
  if (!allowCycles) {
    process.exitCode = 1;
  }
}

if (cycles.length === 0 && midFileImports.length === 0) {
  console.log(`[arch] OK: 0 runtime cycles & 0 mid-file imports across ${srcFiles.length} source files.`);
}
