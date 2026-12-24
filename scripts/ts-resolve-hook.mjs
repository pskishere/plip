// A resolver hook that lets Node import the app's TypeScript modules the
// way the bundler does.
//
// The app is written for a bundler, so many of its imports omit the file
// extension (`import { x } from '../i18n/libraryLabels'`). Node's ESM
// resolver requires one, so a test that reaches a module with such an
// import would fail before it ran a single assertion. This hook supplies
// the extension the bundler would have inferred, and nothing else.
//
// Register it with `node --import ./scripts/ts-resolve-hook.mjs`.

import { existsSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';

const CANDIDATE_SUFFIXES = ['.ts', '.tsx', '.mjs', '.js'];

export async function resolve(specifier, context, nextResolve) {
  // Only relative imports are candidates; bare specifiers are packages.
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    const parentPath = context.parentURL?.startsWith('file:')
      ? dirname(fileURLToPath(context.parentURL))
      : process.cwd();
    const base = resolvePath(parentPath, specifier);
    const isDirectory = existsSync(base) && statSync(base).isDirectory();
    if (!existsSync(base) || isDirectory) {
      // A bare file path gains the extension the bundler would infer. This
      // comes before the index lookup because `../utils` names the file
      // `utils.ts` next to the `utils/` folder, and the bundler prefers it.
      for (const suffix of CANDIDATE_SUFFIXES) {
        const candidate = `${base}${suffix}`;
        if (existsSync(candidate)) {
          return nextResolve(pathToFileURL(candidate).href, context);
        }
      }
      // A directory import resolves to its index file.
      for (const suffix of CANDIDATE_SUFFIXES) {
        const candidate = resolvePath(base, `index${suffix}`);
        if (existsSync(candidate)) {
          return nextResolve(pathToFileURL(candidate).href, context);
        }
      }
    }
  }
  return nextResolve(specifier, context);
}

// The app imports a JSON table directly; a bundler allows that, so the
// loader is told to read the file as a JSON module.
export async function load(url, context, nextLoad) {
  if (url.startsWith('file:') && url.endsWith('.json')) {
    return {
      format: 'json',
      source: await readFile(fileURLToPath(url), 'utf8'),
      shortCircuit: true,
    };
  }
  return nextLoad(url, context);
}
