import assert from 'node:assert/strict';
import test from 'node:test';
import { installLegacyPolyfills } from './legacyPolyfills.ts';

test('installLegacyPolyfills polyfills URL.parse and URL.canParse when absent', () => {
  class FakeURL extends URL {}
  delete FakeURL.parse;
  delete FakeURL.canParse;

  const mockGlobal = { URL: FakeURL };
  installLegacyPolyfills(mockGlobal);

  assert.equal(typeof FakeURL.parse, 'function');
  assert.equal(typeof FakeURL.canParse, 'function');

  const parsed = FakeURL.parse('/pdfjs/cmaps/', 'https://plip.ycheung.cn/app/');
  assert.equal(parsed?.href, 'https://plip.ycheung.cn/pdfjs/cmaps/');
  assert.equal(FakeURL.parse('not a valid url'), null);
  assert.equal(FakeURL.canParse('https://plip.ycheung.cn/'), true);
  assert.equal(FakeURL.canParse('not a valid url'), false);
});

test('installLegacyPolyfills polyfills Promise.withResolvers, groupBy, hasOwn, and findLast', async () => {
  class FakePromise extends Promise {}
  delete FakePromise.withResolvers;

  const FakeObject = Object.assign(function FakeObject() {}, {});
  class FakeMap extends Map {}
  delete FakeMap.groupBy;

  class FakeArray extends Array {}
  FakeArray.prototype.at = undefined;
  FakeArray.prototype.findLast = undefined;
  FakeArray.prototype.findLastIndex = undefined;
  FakeArray.prototype.toSorted = undefined;
  FakeArray.prototype.toReversed = undefined;

  class FakeSet extends Set {}
  FakeSet.prototype.union = undefined;

  const mockGlobal = {
    Promise: FakePromise,
    Object: FakeObject,
    Map: FakeMap,
    Array: FakeArray,
    Set: FakeSet,
  };
  installLegacyPolyfills(mockGlobal);

  const deferred = FakePromise.withResolvers();
  deferred.resolve(42);
  assert.equal(await deferred.promise, 42);

  assert.equal(FakeObject.hasOwn({ a: 1 }, 'a'), true);
  assert.equal(FakeObject.hasOwn({ a: 1 }, 'toString'), false);

  const groupedObj = FakeObject.groupBy(['a1', 'b1', 'a2'], (v) => v[0]);
  assert.deepEqual({ ...groupedObj }, { a: ['a1', 'a2'], b: ['b1'] });
  assert.equal(Object.getPrototypeOf(groupedObj), null);

  const groupedMap = FakeMap.groupBy([1, 2, 3, 4], (n) => (n % 2 === 0 ? 'even' : 'odd'));
  assert.deepEqual(groupedMap.get('odd'), [1, 3]);
  assert.deepEqual(groupedMap.get('even'), [2, 4]);

  const arr = FakeArray.from([30, 10, 20, 10]);
  assert.equal(arr.at(-1), 10);
  assert.equal(arr.at(1), 10);
  assert.equal(arr.findLast((n) => n === 10), 10);
  assert.equal(arr.findLastIndex((n) => n === 10), 3);
  assert.equal(arr.findLastIndex((n) => n === 99), -1);
  assert.deepEqual(arr.toSorted((a, b) => a - b), [10, 10, 20, 30]);
  assert.deepEqual(arr.toReversed(), [10, 20, 10, 30]);
  assert.deepEqual([...arr], [30, 10, 20, 10]);

  const setA = new FakeSet([1, 2]);
  const setB = new FakeSet([2, 3]);
  assert.deepEqual([...setA.union(setB)], [1, 2, 3]);
});
