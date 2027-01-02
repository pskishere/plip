import { register, registerHooks } from 'node:module';
import { loadSync, resolveSync } from './ts-resolve-hook.mjs';

if (typeof registerHooks === 'function') {
  registerHooks({ resolve: resolveSync, load: loadSync });
} else {
  register('./ts-resolve-hook.mjs', import.meta.url);
}
