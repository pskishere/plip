import test from 'node:test';
import assert from 'node:assert/strict';
import { DismissStack } from './dismissStack.ts';

test('DismissStack closes highest priority first and LIFO within the same priority', () => {
  const stack = new DismissStack();
  const closed = [];

  stack.push(() => closed.push('exit'), 'exit');
  stack.push(() => closed.push('drawer-1'), 'drawer');
  stack.push(() => closed.push('drawer-2'), 'drawer');
  const removePopover = stack.push(() => closed.push('popover'), 'popover');
  stack.push(() => closed.push('selection'), 'selection');

  removePopover();

  assert.equal(stack.size, 4);
  assert.equal(stack.dismissTop(), true);
  assert.equal(stack.dismissTop(), true);
  assert.equal(stack.dismissTop(), true);
  assert.equal(stack.dismissTop(), true);
  assert.equal(stack.dismissTop(), false);
  assert.deepEqual(closed, ['selection', 'drawer-2', 'drawer-1', 'exit']);
});
