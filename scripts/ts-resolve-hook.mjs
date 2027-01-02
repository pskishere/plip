// A resolver hook that lets Node import the app's TypeScript modules the
// way the bundler does.
//
// The app is written for a bundler, so many of its imports omit the file
// extension (`import { x } from '../i18n/libraryLabels'`). Node's ESM
// resolver requires one, so a test that reaches a module with such an
// import would fail before it ran a single assertion. This hook supplies
// the extension the bundler would have inferred, and nothing else.
//
// Registered synchronously via `module.registerHooks()` in
// `scripts/ts-resolve-register.mjs` (falling back to `module.register()`
// on older Node releases).

import { existsSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';

const CANDIDATE_SUFFIXES = ['.ts', '.tsx', '.mjs', '.js'];

function resolveBundlerSpecifier(specifier, context) {
  // Never interfere with CommonJS `require()` or third-party packages inside node_modules.
  if (
    context.conditions?.includes('require')
    || context.parentURL?.includes('/node_modules/')
    || context.parentURL?.includes('\\node_modules\\')
  ) {
    return null;
  }
  // Only relative imports are candidates; bare specifiers are packages.
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    const parentPath = context.parentURL?.startsWith('file:')
      ? dirname(fileURLToPath(context.parentURL))
      : process.cwd();
    const base = resolvePath(parentPath, specifier);
    const isDirectory = existsSync(base) && statSync(base).isDirectory();
    if (!existsSync(base) || isDirectory) {
      // A bare file path gains the extension the bundler would infer before
      // falling back to a directory index lookup.
      for (const suffix of CANDIDATE_SUFFIXES) {
        const candidate = `${base}${suffix}`;
        if (existsSync(candidate)) {
          return pathToFileURL(candidate).href;
        }
      }
      // A directory import resolves to its index file.
      for (const suffix of CANDIDATE_SUFFIXES) {
        const candidate = resolvePath(base, `index${suffix}`);
        if (existsSync(candidate)) {
          return pathToFileURL(candidate).href;
        }
      }
    }
  }
  return null;
}

export function resolveSync(specifier, context, nextResolve) {
  const rewritten = resolveBundlerSpecifier(specifier, context);
  return nextResolve(rewritten ?? specifier, context);
}

// The app imports a JSON table directly; a bundler allows that, so the
// loader is told to read the file as a JSON module.
export function loadSync(url, context, nextLoad) {
  if (url.startsWith('file:') && url.endsWith('.json')) {
    return {
      format: 'json',
      source: readFileSync(fileURLToPath(url), 'utf8'),
      shortCircuit: true,
    };
  }
  return nextLoad(url, context);
}

// Async exports retained as fallback when running on Node < 22.15 without `registerHooks`.
export async function resolve(specifier, context, nextResolve) {
  return resolveSync(specifier, context, nextResolve);
}

export async function load(url, context, nextLoad) {
  return loadSync(url, context, nextLoad);
}
