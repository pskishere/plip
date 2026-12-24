import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCommandRegistry,
  buildNavRegistry,
  splitWorkspaceNav,
} from './registry.ts';

test('buildNavRegistry sorts deterministically by order then id', () => {
  const items = buildNavRegistry([
    { id: 'profile', label: 'Me', icon: 'user', order: 50, priority: 'primary' },
    { id: 'notes', label: 'Notes', icon: 'note', order: 40, priority: 'secondary' },
    { id: 'agent', label: 'AI', icon: 'bot', order: 30, priority: 'primary' },
    { id: 'alpha', label: 'Alpha', icon: 'a', order: 30, priority: 'secondary' },
    { id: 'shelf', label: 'Shelf', icon: 'book', order: 10, priority: 'primary' },
  ]);
  assert.deepEqual(items.map((item) => item.id), ['shelf', 'agent', 'alpha', 'notes', 'profile']);
  assert.ok(Object.isFrozen(items));
});

test('buildNavRegistry rejects duplicate ids', () => {
  assert.throws(() => buildNavRegistry([
    { id: 'shelf', label: 'Shelf', icon: 'book', order: 10, priority: 'primary' },
    { id: 'shelf', label: 'Shelf 2', icon: 'book', order: 20, priority: 'secondary' },
  ]), /Duplicate navigation item id: shelf/);
});

test('splitWorkspaceNav routes secondary and excess primary items to overflow without hardcoded ids', () => {
  const slots = splitWorkspaceNav([
    { id: 'home', label: 'Home', icon: 'h', order: 10, priority: 'primary' },
    { id: 'plugin-a', label: 'A', icon: 'a', order: 20, priority: 'secondary' },
    { id: 'chat', label: 'Chat', icon: 'c', order: 30, priority: 'primary' },
    { id: 'plugin-b', label: 'B', icon: 'b', order: 40, priority: 'secondary' },
    { id: 'me', label: 'Me', icon: 'm', order: 50, priority: 'primary' },
    { id: 'extra', label: 'Extra', icon: 'e', order: 60, priority: 'primary' },
  ], { maxPrimary: 2 });

  assert.deepEqual(slots.all.map((item) => item.id), ['home', 'plugin-a', 'chat', 'plugin-b', 'me', 'extra']);
  assert.deepEqual(slots.primary.map((item) => item.id), ['home', 'chat']);
  assert.deepEqual(slots.overflow.map((item) => item.id), ['plugin-a', 'plugin-b', 'me', 'extra']);
});

test('buildCommandRegistry orders commands and rejects duplicates', () => {
  const commands = buildCommandRegistry([
    { id: 'z', order: 20 },
    { id: 'a', order: 10 },
    { id: 'b', order: 10 },
  ]);
  assert.deepEqual(commands.map((cmd) => cmd.id), ['a', 'b', 'z']);
  assert.throws(() => buildCommandRegistry([
    { id: 'dup', order: 1 },
    { id: 'dup', order: 2 },
  ]), /Duplicate command id: dup/);
});
