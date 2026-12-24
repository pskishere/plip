import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_BUILTIN_PLUGIN_PREFS,
  isTabEnabledByBuiltinPlugins,
  parseBuiltinPluginPrefs,
} from './builtinPlugins.ts';

test('parseBuiltinPluginPrefs defaults missing or malformed values to enabled', () => {
  assert.deepEqual(parseBuiltinPluginPrefs(null), DEFAULT_BUILTIN_PLUGIN_PREFS);
  assert.deepEqual(parseBuiltinPluginPrefs('bad'), DEFAULT_BUILTIN_PLUGIN_PREFS);
  assert.deepEqual(parseBuiltinPluginPrefs({ notes: false }), { notes: false, ai: true });
  assert.deepEqual(parseBuiltinPluginPrefs({ ai: false, notes: 'yes' }), { notes: true, ai: false });
  assert.deepEqual(parseBuiltinPluginPrefs({ notes: false, ai: false }), { notes: false, ai: false });
});

test('isTabEnabledByBuiltinPlugins gates notes and agent tabs without affecting host tabs', () => {
  const noNotes = { notes: false, ai: true };
  assert.equal(isTabEnabledByBuiltinPlugins('notes', noNotes), false);
  assert.equal(isTabEnabledByBuiltinPlugins('agent', noNotes), true);
  assert.equal(isTabEnabledByBuiltinPlugins('shelf', noNotes), true);
  assert.equal(isTabEnabledByBuiltinPlugins('profile', noNotes), true);

  const noAi = { notes: true, ai: false };
  assert.equal(isTabEnabledByBuiltinPlugins('agent', noAi), false);
  assert.equal(isTabEnabledByBuiltinPlugins('notes', noAi), true);
});
