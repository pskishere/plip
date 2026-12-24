// 研究快照。只在临时目录读取指定提交，用本机已安装的依赖复现 06 中的对照实验。
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'vite';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const revision = 'a8266b0212b637511e904c90b206ef19dcaa612f';
const root = realpathSync(mkdtempSync(join(tmpdir(), 'plip-review-')));

function snapshot() {
  const input = execFileSync('git', ['archive', revision, '--', 'src', 'server', 'shared', 'skills',
    'public', 'scripts', 'index.html', 'vite.config.ts', 'package.json', 'tsconfig.json',
    'src-tauri/src/library_sync.rs', 'src-tauri/src/cloud_library.rs', 'src-tauri/Cargo.lock',
  ], { cwd: repo, maxBuffer: 16 * 1024 * 1024 });
  execFileSync('tar', ['-xf', '-'], { cwd: root, input });
  symlinkSync(join(repo, 'node_modules'), join(root, 'node_modules'), 'junction');
}

// 用构建前变换模拟开关和移除依赖两种情况。对照组不变更源码。
function transformApp(code, variant) {
  const page = code.split('\n').find(line => line.startsWith('const [ZlibSearchView,'));
  if (!page) throw new Error('Missing Zlib page');
  if (variant === 'guard') {
    return code.replace(page, page.replace('= deferredTab(', '= ZLIBRARY_ENABLED ? deferredTab(')
      .replace(/;$/, ' : [null, null];'));
  }
  function omit(start, end) {
    const from = code.indexOf(start);
    const to = code.indexOf(end, from);
    if (from < 0 || to <= from) throw new Error('Missing input for ' + start);
    code = code.slice(0, from) + code.slice(to);
  }
  code = code.replace(page, '');
  omit("{ZLIBRARY_ENABLED && <KeptPage active={activeTab === 'search'}", "<KeptPage active={activeTab === 'news'}");
  if (variant === 'omit-both') {
    omit('  const importZlibBook =', '  const handleImportYoutube =');
    code = code.replace(/^import .* from '\.\/lib\/native\/zlibAccount';$/m, '');
  }
  return code;
}

async function bundle(mode, variant = 'baseline') {
  const result = await build({
    root, mode, logLevel: 'error', build: { write: false },
    plugins: [{
      name: 'plip-review', enforce: 'pre',
      transform(code, id) {
        if (variant !== 'baseline' && id.endsWith('/src/App.tsx')) return transformApp(code, variant);
      },
    }],
  });
  const chunks = [result].flat().flatMap(r => r.output).filter(c => c.type === 'chunk');
  const modules = new Set(chunks.flatMap(c => Object.entries(c.modules)
    .filter(([, info]) => info.renderedLength > 0).map(([file]) => file.replaceAll('\\', '/'))
    .filter(file => /\/(src\/components\/bookshelf\/Zlib|src\/lib\/native\/zlib|shared\/zlib-sites)/.test(file))));
  const markers = /zlib_login|zlib_download|\/api\/zlib\/|search_zlib_books|zlib_cover|zlib_open_registration/;
  return {
    mode, variant, modules: modules.size,
    namedChunks: chunks.filter(c => /^zlib/i.test(c.name)).map(c => Buffer.byteLength(c.code)).join(' + '),
    markerChunks: chunks.filter(c => markers.test(c.code)).map(c => c.name).sort().join(', '),
    legacyRoute: chunks.some(c => c.code.includes('#/search/login')),
  };
}

const now = 1_700_000_000_000;
const job = { bookId: 'book_probe', status: 'pending', createdAt: now, updatedAt: now };
const known = { ...job, id: 'book_translation:book_probe:en', kind: 'book_translation', targetLanguage: 'en', payload: { v: 2 } };
const unknown = { ...job, id: 'ocr:book_probe:page-1', kind: 'ocr', payload: { page: 1 } };
const tasks = { updatedAt: now, jobs: [unknown, known], removedJobs: { 'ocr:book_probe:page-2': now } };
const sidecar = {
  version: 1, book_id: job.bookId, entries: {}, translations: {}, tasks,
  plugins: { 'plip.vocab': { schemaVersion: 1, updatedAt: now, data: { word: 'probe' } } },
};
const many = { jobs: Array.from({ length: 55 }, (_, i) => ({
  ...known, id: 'book_translation:book_probe:lang' + i, targetLanguage: 'lang' + i,
})) };
const paused = { jobs: [{ ...known, status: 'paused', completedChapters: 2 }] };
const running = { jobs: [{ ...known, status: 'running', completedChapters: 4, updatedAt: now + 1 }] };
const empty = { updatedAt: 0, jobs: [] };

async function web() {
  const { decodeBookSidecar, encodeBookSidecar, tasksForBook, mergeBookTasks } =
    await import(pathToFileURL(join(root, 'src/lib/storage/bookSidecarSync.ts')));
  return {
    roundtrip: decodeBookSidecar(encodeBookSidecar(sidecar)),
    merged: mergeBookTasks(tasks, empty, now),
    scoped: tasksForBook(tasks, job.bookId, now),
    count: mergeBookTasks(many, empty, now).jobs.length,
    concurrent: mergeBookTasks(paused, running, now).jobs[0],
  };
}

// 固定版本的源码片段，仅编译数据结构、编解码、任务合并、按书筛选及文件名校验。
function native() {
  const dir = join(root, 'probe');
  mkdirSync(join(dir, 'src'), { recursive: true });
  const lines = name => readFileSync(join(root, 'src-tauri/src', name), 'utf8').split('\n');
  const library = lines('library_sync.rs');
  const extract = (start, end) => library.slice(start - 1, end).join('\n');
  copyFileSync(join(root, 'src-tauri/Cargo.lock'), join(dir, 'Cargo.lock'));
  writeFileSync(join(dir, 'Cargo.toml'), `[package]
name = "plip_review"
version = "0.1.0"
edition = "2021"
[dependencies]
serde = { version = "=1.0.229", features = ["derive"] }
serde_json = "=1.0.154"
`);
  writeFileSync(join(dir, 'fixture.json'), JSON.stringify({ sidecar, many, paused, running, empty }));
  writeFileSync(join(dir, 'src/main.rs'), `#![allow(dead_code)]
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
${extract(28, 28)}
${extract(43, 45)}
${extract(228, 401)}
${extract(570, 572)}
${extract(934, 1132)}
${extract(1374, 1387)}
mod assets {
    ${lines('cloud_library.rs').slice(937, 962).join('\n')}
    pub fn check() -> Result<(), String> { validate_named_asset_name("plip-plugin-plip.vocab-0123456789abcdef.json") }
}
fn merge_pair(left: &Value, right: &Value) -> Value {
    let raw = merge_desktop_compute_jobs_json(&left.to_string(), &right.to_string()).unwrap();
    serde_json::from_str(&raw).unwrap()
}
fn main() {
    let f: Value = serde_json::from_str(include_str!("../fixture.json")).unwrap();
    let s = decode_book_sidecar_json(f["sidecar"].to_string().as_bytes()).unwrap();
    let roundtrip: Value = serde_json::from_slice(&encode_book_sidecar_json(&s).unwrap()).unwrap();
    let scoped = tasks_for_book(s.tasks.as_deref(), &s.book_id).unwrap();
    println!("{}", json!({
        "roundtrip": roundtrip, "merged": merge_pair(&f["sidecar"]["tasks"], &f["empty"]),
        "scoped": serde_json::from_str::<Value>(&scoped).unwrap(),
        "count": merge_pair(&f["many"], &f["empty"])["jobs"].as_array().unwrap().len(),
        "concurrent": merge_pair(&f["paused"], &f["running"])["jobs"][0],
        "asset": assets::check(),
    }));
}`);
  return JSON.parse(execFileSync('cargo', ['run', '--offline', '--quiet'], {
    cwd: dir, env: { ...process.env, CARGO_TARGET_DIR: join(dir, 'target') }, encoding: 'utf8',
  }));
}

function summarize({ roundtrip, merged, scoped, count, concurrent }) {
  return {
    plugins: Boolean(roundtrip.plugins), ocr: merged.jobs.some(j => j.id === unknown.id),
    payload: Boolean(merged.jobs.find(j => j.id === known.id)?.payload),
    removal: Boolean(scoped.removedJobs?.['ocr:book_probe:page-2']),
    count, status: concurrent.status, chapters: concurrent.completedChapters,
  };
}

try {
  snapshot();
  console.log('Git', revision, 'Node', process.version);
  console.table([await bundle('production'), await bundle('app-store'), await bundle('app-store', 'guard'),
    await bundle('app-store', 'omit-view'), await bundle('app-store', 'omit-both')]);
  const ts = await web();
  if (process.argv.includes('--web-only')) console.table({ TS: summarize(ts) });
  else {
    const rust = native();
    console.table({ TS: summarize(ts), Rust: summarize(rust) });
    console.log('Native plugin asset', rust.asset);
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
