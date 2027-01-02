import test from 'node:test';
import assert from 'node:assert/strict';
import {
  collectTightRectsForRangeGroups,
  collectTightSelectionRects,
  mergeLineSelectionRects,
  subtractCoveredRects,
  toHostLocalRects,
} from './selectionRects.ts';
import { ReaderHighlightStore } from './readerHighlightStore.ts';

test('mergeLineSelectionRects coalesces adjacent same-line glyph rects without bridging wide gaps or columns', () => {
  const rects = [
    // Column 1 line 1 split into 2 adjacent runs (e.g. across <ruby> or <span>)
    { left: 20, top: 100, width: 120, height: 21 },
    { left: 142, top: 100.5, width: 90, height: 20.5 },
    // Inline gloss gap (28px > 6px) on the same line stays split
    { left: 260, top: 100, width: 50, height: 21 },
    // Column 2 line 1 with shifted baseline (108..129) — previously broke comparator transitivity!
    { left: 400, top: 108, width: 180, height: 21 },
    // Column 1 line 2 (136..157) with 2px ruby gap
    { left: 20, top: 136, width: 60, height: 21 },
    { left: 82, top: 136, width: 70, height: 21 },
  ];

  const merged = mergeLineSelectionRects(rects);
  assert.deepEqual(merged, [
    { left: 20, top: 100, width: 212, height: 21 },
    { left: 260, top: 100, width: 50, height: 21 },
    { left: 400, top: 108, width: 180, height: 21 },
    { left: 20, top: 136, width: 132, height: 21 },
  ]);
});

test('mergeLineSelectionRects handles multi-segment bridging when a middle rect arrives between two spans', () => {
  // Out-of-order input with slightly offset tops on the same visual line
  const merged = mergeLineSelectionRects([
    { left: 100, top: 40, width: 30, height: 20 },
    { left: 10, top: 40, width: 40, height: 20 },
    { left: 53, top: 41, width: 45, height: 20 },
    // Sub-threshold noise rect should be ignored
    { left: 200, top: 40, width: 0.2, height: 20 },
  ]);

  assert.deepEqual(merged, [
    { left: 10, top: 40, width: 120, height: 21 },
  ]);
});

test('toHostLocalRects translates scroll-mode rects using scroll offsets and adds tight padY', () => {
  const local = toHostLocalRects(
    [{ left: 120, top: 240, width: 200, height: 21 }],
    { left: 20, top: 60 },
    { clientLeft: 2, clientTop: 1, scrollLeft: 10, scrollTop: 500, clientWidth: 640 },
    { isPaginatedMode: false, padY: 1 },
  );

  assert.deepEqual(local, [
    { left: 108, top: 678, width: 200, height: 23 },
  ]);
});

test('toHostLocalRects ignores scroll offsets and culls off-page rects in paginated mode', () => {
  const local = toHostLocalRects(
    [
      { left: -400, top: 100, width: 120, height: 21 }, // previous page -> culled
      { left: 40, top: 100, width: 180, height: 21 },   // visible page -> kept
      { left: 760, top: 100, width: 100, height: 21 },  // next page -> culled
    ],
    { left: 20, top: 50 },
    { clientLeft: 0, clientTop: 0, scrollLeft: 999, scrollTop: 999, clientWidth: 700 },
    { isPaginatedMode: true, padY: 1.5 },
  );

  assert.deepEqual(local, [
    { left: 20, top: 48.5, width: 180, height: 24 },
  ]);
});

test('toHostLocalRects unscales viewport rects when an ancestor applies transform scale (e.g. reader open flight)', () => {
  const scale = 0.86;
  const hostLeft = 80;
  const hostTop = 40;
  // True unscaled local rect on right column of a 1200px spread: left=650, top=220, width=420, height=22
  const scaledPaged = toHostLocalRects(
    [{
      left: hostLeft + 650 * scale,
      top: hostTop + 220 * scale,
      width: 420 * scale,
      height: 22 * scale,
    }],
    { left: hostLeft, top: hostTop },
    { clientLeft: 0, clientTop: 0, scrollLeft: 0, scrollTop: 0, clientWidth: 1200, scaleX: scale, scaleY: scale },
    { isPaginatedMode: true, padY: 1 },
  );

  assert.equal(scaledPaged.length, 1);
  assert.ok(Math.abs(scaledPaged[0].left - 650) < 1e-6);
  assert.ok(Math.abs(scaledPaged[0].top - 219) < 1e-6);
  assert.ok(Math.abs(scaledPaged[0].width - 420) < 1e-6);
  assert.ok(Math.abs(scaledPaged[0].height - 24) < 1e-6);

  // Scroll mode with non-zero border & scroll offsets under scale(0.86)
  const scaledScroll = toHostLocalRects(
    [{
      left: hostLeft + (2 + 100 - 10) * scale,
      top: hostTop + (1 + 700 - 500) * scale,
      width: 240 * scale,
      height: 20 * scale,
    }],
    { left: hostLeft, top: hostTop },
    { clientLeft: 2, clientTop: 1, scrollLeft: 10, scrollTop: 500, clientWidth: 640, scaleX: scale, scaleY: scale },
    { isPaginatedMode: false, padY: 1 },
  );

  assert.equal(scaledScroll.length, 1);
  assert.ok(Math.abs(scaledScroll[0].left - 100) < 1e-6);
  assert.ok(Math.abs(scaledScroll[0].top - 699) < 1e-6);
  assert.ok(Math.abs(scaledScroll[0].width - 240) < 1e-6);
  assert.ok(Math.abs(scaledScroll[0].height - 22) < 1e-6);
});

test('subtractCoveredRects drops search rects covered by active search rects without dropping siblings', () => {
  const allSearch = [
    { left: 10, top: 100, width: 40, height: 23 },
    { left: 120, top: 100, width: 40, height: 23 },
    { left: 220, top: 140, width: 40, height: 23 },
  ];
  const active = [
    { left: 120.4, top: 100.2, width: 39.5, height: 22.8 },
  ];

  const remaining = subtractCoveredRects(allSearch, active);
  assert.deepEqual(remaining, [
    { left: 10, top: 100, width: 40, height: 23 },
    { left: 220, top: 140, width: 40, height: 23 },
  ]);
});

test('collectTightRectsForRangeGroups merges ruby fragments within one group while keeping distinct search hits separate', () => {
  const makeMockRoot = () => {
    const root = {
      nodeType: 1,
      isConnected: true,
      contains: () => true,
      closest: () => null,
    };
    return root;
  };

  const root = makeMockRoot();
  const makeTextNode = (value, ignored = false) => ({
    nodeType: 3,
    nodeValue: value,
    isConnected: true,
    parentElement: {
      nodeType: 1,
      isConnected: true,
      closest: () => (ignored ? {} : null),
    },
  });

  const makeSingleNodeRange = (textNode, rects) => ({
    collapsed: false,
    startContainer: textNode,
    endContainer: textNode,
    startOffset: 0,
    endOffset: textNode.nodeValue.length,
    commonAncestorContainer: textNode,
    getClientRects: () => rects,
  });

  // Group 1: single hit split across 2 <ruby> base chars (2px gap -> merged)
  const r1a = makeSingleNodeRange(makeTextNode('彼'), [{ left: 10, top: 50, width: 18, height: 21 }]);
  const r1b = makeSingleNodeRange(makeTextNode('得'), [{ left: 30, top: 50, width: 18, height: 21 }]);
  // Ignored <rt> text node inside range -> excluded
  const rtNode = makeSingleNodeRange(makeTextNode('bǐ', true), [{ left: 10, top: 36, width: 18, height: 10 }]);
  // Group 2: adjacent distinct search hit separated by 4px space (would have bridged if merged across groups!)
  const r2 = makeSingleNodeRange(makeTextNode('彼得'), [{ left: 52, top: 50, width: 36, height: 21 }]);
  // Disconnected range -> safely ignored
  const staleNode = { ...makeTextNode('stale'), isConnected: false };
  const rStale = makeSingleNodeRange(staleNode, [{ left: 0, top: 0, width: 100, height: 20 }]);

  const rects = collectTightRectsForRangeGroups(
    [[r1a, rtNode, r1b], [r2], [rStale]],
    [root],
  );

  assert.deepEqual(rects, [
    { left: 10, top: 50, width: 38, height: 21 },
    { left: 52, top: 50, width: 36, height: 21 },
  ]);

  // Single-range helper also returns empty for disconnected range
  assert.deepEqual(collectTightSelectionRects(rStale, [root]), []);
});

test('ReaderHighlightStore tracks layers, deduplicates redundant clears, and notifies subscribers', () => {
  const store = new ReaderHighlightStore();
  const events = [];
  const unsubscribe = store.subscribe((target) => events.push(target));

  assert.equal(store.hasAny(), false);
  store.clear('tts');
  assert.deepEqual(events, []);

  const fakeRange = {};
  store.setGroups('tts', [[fakeRange]]);
  assert.equal(store.hasAny(), true);
  assert.equal(store.getGroups('tts').length, 1);

  store.setGroups('search', [[fakeRange], []]); // empty inner group filtered out
  assert.equal(store.getGroups('search').length, 1);

  store.notifyLayout();
  store.clear('tts');
  store.clearAll();
  store.clearAll(); // second clearAll is a no-op

  unsubscribe();
  store.setGroups('search-active', [[fakeRange]]);

  assert.deepEqual(events, ['tts', 'search', 'all', 'tts', 'all']);
});
