import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveSelectionActions } from './selectionActions.ts';

test('resolveSelectionActions orders actions, enforces privacy & plugin gates, and rejects duplicate ids', () => {
  const noop = () => {};
  const list = [
    { id: 'speak', label: '听此段', icon: 'vol', order: 50, group: 'core', onSelect: noop },
    { id: 'ask-ai', label: 'AI 问书', icon: 'ai', order: 40, group: 'ai', onSelect: noop },
    { id: 'lookup', label: '查词', icon: 'dict', order: 30, group: 'core', onSelect: noop },
    { id: 'thought', label: '写想法', icon: 'note', order: 20, group: 'notes', onSelect: noop },
    { id: 'copy', label: '复制', icon: 'copy', order: 10, group: 'core', onSelect: noop },
  ];

  const full = resolveSelectionActions(list, { isPrivate: false, notesEnabled: true, aiEnabled: true });
  assert.deepEqual(full.map((a) => a.id), ['copy', 'thought', 'lookup', 'ask-ai', 'speak']);
  assert.ok(Object.isFrozen(full));

  // Private book suppresses AI and public-only actions automatically.
  const priv = resolveSelectionActions(
    [...list, { id: 'share', label: '分享', icon: 's', order: 60, group: 'core', privacy: 'public-only', onSelect: noop }],
    { isPrivate: true, notesEnabled: true, aiEnabled: true },
  );
  assert.deepEqual(priv.map((a) => a.id), ['copy', 'thought', 'lookup', 'speak']);

  // Disabling builtin plugins hides their selection actions cleanly.
  const minimal = resolveSelectionActions(list, { isPrivate: false, notesEnabled: false, aiEnabled: false });
  assert.deepEqual(minimal.map((a) => a.id), ['copy', 'lookup', 'speak']);

  assert.throws(
    () => resolveSelectionActions([
      { id: 'copy', label: 'A', icon: 'a', order: 1, group: 'core', onSelect: noop },
      { id: 'copy', label: 'B', icon: 'b', order: 2, group: 'core', onSelect: noop },
    ]),
    /Duplicate selection action id: copy/,
  );
});
