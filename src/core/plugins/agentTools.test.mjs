import test from 'node:test';
import assert from 'node:assert/strict';
import { composeAgentTools } from './agentTools.ts';

test('composeAgentTools enforces privacy, when guards, labels, and duplicate detection', () => {
  const base = { core_read: { id: 'core_read' } };
  const contributors = [
    {
      name: 'notes_search',
      label: 'Search notes',
      privacy: 'public-only',
      when: (ctx) => ctx.hasNotes,
      create: () => ({ id: 'notes_search' }),
    },
    {
      name: 'local_count',
      label: 'Count local',
      privacy: 'all',
      create: () => ({ id: 'local_count' }),
    },
  ];

  const pub = composeAgentTools(base, contributors, { hasNotes: true }, { isPrivateContext: false });
  assert.deepEqual(Object.keys(pub.tools), ['core_read', 'notes_search', 'local_count']);
  assert.equal(pub.labels.notes_search, 'Search notes');

  const priv = composeAgentTools(base, contributors, { hasNotes: true }, { isPrivateContext: true });
  assert.deepEqual(Object.keys(priv.tools), ['core_read', 'local_count']);

  const gated = composeAgentTools(base, contributors, { hasNotes: false }, { isPrivateContext: false });
  assert.deepEqual(Object.keys(gated.tools), ['core_read', 'local_count']);

  assert.throws(() => composeAgentTools(base, [{
    name: 'core_read',
    create: () => ({ id: 'override' }),
  }], { hasNotes: true }), /Duplicate agent tool name: core_read/);
});
