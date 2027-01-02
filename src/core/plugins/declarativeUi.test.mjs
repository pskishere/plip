import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isSafePublicHttpsUrl,
  MAX_UI_NODE_COUNT,
  MAX_UI_TREE_DEPTH,
  parsePlipUiSpec,
  PLIP_UI_SPEC_VERSION,
} from './declarativeUi.ts';

test('parsePlipUiSpec accepts a complete reading spec exercising every catalog primitive', () => {
  const spec = {
    version: PLIP_UI_SPEC_VERSION,
    root: {
      type: 'card',
      title: 'Chapter 3 Study Companion',
      subtitle: 'Key concepts, sources, and quick self-check',
      badge: 'Verified',
      tone: 'accent',
      children: [
        {
          type: 'stack',
          direction: 'horizontal',
          gap: 'sm',
          children: [
            { type: 'badge', label: 'Philosophy', tone: 'neutral' },
            { type: 'badge', label: 'Primary Source', tone: 'success' },
            { type: 'badge', label: 'Review', tone: 'warning' },
          ],
        },
        {
          type: 'stack',
          direction: 'horizontal',
          gap: 'md',
          children: [
            { type: 'stat', label: 'Reading Time', value: '14 min', hint: 'At 250 wpm' },
            { type: 'stat', label: 'Citations', value: '2' },
          ],
        },
        { type: 'text', variant: 'heading', content: 'Core Argument' },
        { type: 'text', variant: 'body', content: 'Structured synthesis grounded in the chapter.' },
        { type: 'text', variant: 'muted', content: 'Cross-referenced with notes from Chapter 1.' },
        { type: 'text', variant: 'quote', content: 'Knowledge begins in wonder.' },
        {
          type: 'comparison_table',
          caption: 'Two Schools of Thought',
          headers: ['Aspect', 'Empiricism', 'Rationalism'],
          rows: [
            ['Primary source', 'Sensory experience', 'Deductive reason'],
            ['Key thinker', 'John Locke', 'René Descartes'],
          ],
        },
        {
          type: 'citation_card',
          refIndex: 1,
          bookTitle: 'Meditations on First Philosophy',
          chapterTitle: 'Meditation II',
          quote: 'I think, therefore I am.',
          label: 'Jump to passage',
        },
        {
          type: 'quiz_card',
          question: 'Which method does Descartes apply first in Meditation I?',
          options: ['Methodic doubt', 'Statistical induction', 'Historical philology'],
          answerIndex: 0,
          explanation: 'Descartes suspends belief in anything open to the slightest doubt.',
        },
        {
          type: 'action_bar',
          buttons: [
            {
              label: 'Open Citation [1]',
              variant: 'primary',
              action: { type: 'jump_citation', refIndex: 1 },
            },
            {
              label: 'Copy Quote',
              variant: 'secondary',
              action: { type: 'copy_text', text: 'I think, therefore I am.' },
            },
            {
              label: 'Ask Follow-up',
              variant: 'ghost',
              action: { type: 'send_prompt', prompt: 'Compare Meditation I and Meditation II.' },
            },
            {
              label: 'Read Article',
              variant: 'ghost',
              action: { type: 'open_url', url: 'https://example.com/article?id=1' },
            },
          ],
        },
      ],
    },
  };

  // Both JSON string and already-parsed object inputs are accepted.
  const fromJson = parsePlipUiSpec(JSON.stringify(spec));
  assert.equal(fromJson.ok, true);
  if (fromJson.ok) {
    assert.deepEqual(fromJson.spec, spec);
  }

  const fromObject = parsePlipUiSpec(spec);
  assert.equal(fromObject.ok, true);
  if (fromObject.ok) {
    assert.deepEqual(fromObject.spec, spec);
  }
});

test('parsePlipUiSpec rejects unknown component types, extra properties, and invalid versions', () => {
  for (const badType of ['script', 'iframe', 'html', 'div', 'raw_html']) {
    const res = parsePlipUiSpec({
      version: 1,
      root: { type: badType, content: '<script>alert(1)</script>' },
    });
    assert.equal(res.ok, false, `expected ${badType} to be rejected`);
    if (!res.ok) assert.equal(res.reason, 'schema_error');
  }

  // Invalid versions
  for (const version of [0, 2, '1', null, undefined]) {
    const res = parsePlipUiSpec({
      version,
      root: { type: 'text', content: 'Hello' },
    });
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.reason, 'schema_error');
  }

  // Extra injected properties (strict schemas)
  const injectedProp = parsePlipUiSpec({
    version: 1,
    root: {
      type: 'text',
      content: 'Hello',
      dangerouslySetInnerHTML: { __html: '<img onerror=alert(1)>' },
    },
  });
  assert.equal(injectedProp.ok, false);
  if (!injectedProp.ok) assert.equal(injectedProp.reason, 'schema_error');

  // Non-object root values
  for (const raw of ['null', '[]', '42', '"hello"']) {
    const res = parsePlipUiSpec(raw);
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.reason, 'schema_error');
  }
});

test('parsePlipUiSpec returns invalid_json on malformed or truncated streaming JSON', () => {
  for (const badJson of [
    '',
    '   ',
    '{not json}',
    '{"version":1,"root":{"type":"card","title":"Streaming...',
    '{"version":1,"root":{"type":"text","content":"unclosed',
  ]) {
    const res = parsePlipUiSpec(badJson);
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.reason, 'invalid_json');
  }
});

test('isSafePublicHttpsUrl and open_url action reject unsafe schemes, credentials, loopback, and private IPs', () => {
  const rejectedUrls = [
    '',
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    'blob:https://example.com/123',
    'http://example.com',
    'http://example.com/article?id=1',
    'ftp://example.com/file.txt',
    'https://127.0.0.1/secret',
    'https://127.0.0.1:3000/api',
    'https://127.1/secret',
    'https://0.0.0.0/',
    'https://localhost',
    'https://localhost:8080',
    'https://app.localhost/path',
    'https://printer.local/status',
    'https://service.internal/v1',
    'https://intranet/admin',
    'https://[::1]/secret',
    'https://[::1]:8443/secret',
    'https://[::]/',
    'https://[fc00::1]/',
    'https://[fd12:3456::1]/',
    'https://[fe80::1]/',
    'https://[::ffff:127.0.0.1]/secret',
    'https://[::ffff:10.0.0.1]/secret',
    'https://[::ffff:192.168.1.1]/secret',
    'https://[::ffff:172.16.0.1]/secret',
    'https://[::ffff:169.254.169.254]/latest/meta-data/',
    'https://192.168.1.1',
    'https://10.0.0.1',
    'https://172.16.0.1',
    'https://172.31.255.255',
    'https://169.254.169.254/latest/meta-data/',
    'https://100.64.0.1/',
    'https://224.0.0.1/',
    'https://2130706433/',
    'https://0x7f000001/',
    'https://user:pass@example.com',
    'https://user@example.com/path',
    'https://@example.com/path',
    'https://example.com\n/injected',
  ];

  for (const url of rejectedUrls) {
    assert.equal(isSafePublicHttpsUrl(url), false, `expected URL to be rejected: ${url}`);
    const parsed = parsePlipUiSpec({
      version: 1,
      root: {
        type: 'action_bar',
        buttons: [{ label: 'Go', action: { type: 'open_url', url } }],
      },
    });
    assert.equal(parsed.ok, false, `expected open_url action to reject: ${url}`);
    if (!parsed.ok) assert.equal(parsed.reason, 'schema_error');
  }

  const acceptedUrls = [
    'https://example.com/article?id=1',
    'https://en.wikipedia.org/wiki/Reading_(process)#History',
    'https://medium.com/@author/deep-reading',
    'https://172.32.0.1/public',
    'https://1.1.1.1/dns',
    'https://[2606:4700:4700::1111]/',
  ];

  for (const url of acceptedUrls) {
    assert.equal(isSafePublicHttpsUrl(url), true, `expected URL to be accepted: ${url}`);
    const parsed = parsePlipUiSpec({
      version: 1,
      root: {
        type: 'action_bar',
        buttons: [{ label: 'Open', action: { type: 'open_url', url } }],
      },
    });
    assert.equal(parsed.ok, true, `expected open_url action to accept: ${url}`);
  }
});

test('quiz_card validates options bounds and answerIndex range', () => {
  // Valid boundary: last option index
  const validLast = parsePlipUiSpec({
    version: 1,
    root: {
      type: 'quiz_card',
      question: 'Pick one',
      options: ['First', 'Second'],
      answerIndex: 1,
    },
  });
  assert.equal(validLast.ok, true);

  // Out-of-bounds answerIndex
  for (const answerIndex of [-1, 2, 5, 1.5]) {
    const res = parsePlipUiSpec({
      version: 1,
      root: {
        type: 'quiz_card',
        question: 'Pick one',
        options: ['First', 'Second'],
        answerIndex,
      },
    });
    assert.equal(res.ok, false, `expected answerIndex ${answerIndex} to be rejected`);
    if (!res.ok) assert.equal(res.reason, 'schema_error');
  }

  // Too few or too many options
  const tooFew = parsePlipUiSpec({
    version: 1,
    root: {
      type: 'quiz_card',
      question: 'Pick one',
      options: ['Only one'],
      answerIndex: 0,
    },
  });
  assert.equal(tooFew.ok, false);
  if (!tooFew.ok) assert.equal(tooFew.reason, 'schema_error');

  const tooMany = parsePlipUiSpec({
    version: 1,
    root: {
      type: 'quiz_card',
      question: 'Pick one',
      options: ['1', '2', '3', '4', '5', '6', '7'],
      answerIndex: 0,
    },
  });
  assert.equal(tooMany.ok, false);
  if (!tooMany.ok) assert.equal(tooMany.reason, 'schema_error');
});

test('enforces MAX_UI_TREE_DEPTH including adversarial deep trees and circular references', () => {
  function buildNestedTree(depth) {
    let node = { type: 'text', content: `depth-${depth}` };
    for (let level = 1; level < depth; level += 1) {
      node = { type: 'stack', children: [node] };
    }
    return { version: 1, root: node };
  }

  // Exactly MAX_UI_TREE_DEPTH (5) is valid.
  const atLimit = parsePlipUiSpec(buildNestedTree(MAX_UI_TREE_DEPTH));
  assert.equal(atLimit.ok, true);

  // Depth 6 exceeds MAX_UI_TREE_DEPTH.
  const overLimit = parsePlipUiSpec(buildNestedTree(MAX_UI_TREE_DEPTH + 1));
  assert.equal(overLimit.ok, false);
  if (!overLimit.ok) assert.equal(overLimit.reason, 'depth_limit');

  // Extreme nesting must fail cleanly without stack overflow.
  const deepBomb = parsePlipUiSpec(buildNestedTree(500));
  assert.equal(deepBomb.ok, false);
  if (!deepBomb.ok) assert.equal(deepBomb.reason, 'depth_limit');

  // Circular JS object graph must fail cleanly with depth_limit.
  const cyclic = { type: 'stack', children: [] };
  cyclic.children.push(cyclic);
  const cyclicResult = parsePlipUiSpec({ version: 1, root: cyclic });
  assert.equal(cyclicResult.ok, false);
  if (!cyclicResult.ok) assert.equal(cyclicResult.reason, 'depth_limit');
});

test('enforces MAX_UI_NODE_COUNT', () => {
  // 1 root stack + 39 text children = 40 nodes (at limit)
  const atLimit = parsePlipUiSpec({
    version: 1,
    root: {
      type: 'stack',
      children: Array.from({ length: MAX_UI_NODE_COUNT - 1 }, (_, i) => ({
        type: 'text',
        content: `Item ${i + 1}`,
      })),
    },
  });
  assert.equal(atLimit.ok, true);

  // 1 root stack + 40 text children = 41 nodes (over limit)
  const overLimit = parsePlipUiSpec({
    version: 1,
    root: {
      type: 'stack',
      children: Array.from({ length: MAX_UI_NODE_COUNT }, (_, i) => ({
        type: 'text',
        content: `Item ${i + 1}`,
      })),
    },
  });
  assert.equal(overLimit.ok, false);
  if (!overLimit.ok) assert.equal(overLimit.reason, 'node_limit');
});

test('enforces table, citation, action_bar, and payload length bounds', () => {
  // comparison_table > 8 columns
  const wideTable = parsePlipUiSpec({
    version: 1,
    root: {
      type: 'comparison_table',
      headers: ['1', '2', '3', '4', '5', '6', '7', '8', '9'],
      rows: [],
    },
  });
  assert.equal(wideTable.ok, false);
  if (!wideTable.ok) assert.equal(wideTable.reason, 'schema_error');

  // comparison_table > 30 rows
  const tallTable = parsePlipUiSpec({
    version: 1,
    root: {
      type: 'comparison_table',
      headers: ['Col'],
      rows: Array.from({ length: 31 }, (_, i) => [`Row ${i}`]),
    },
  });
  assert.equal(tallTable.ok, false);
  if (!tallTable.ok) assert.equal(tallTable.reason, 'schema_error');

  // jump_citation refIndex out of bounds
  for (const refIndex of [0, -1, 201, 1.5]) {
    const badRef = parsePlipUiSpec({
      version: 1,
      root: {
        type: 'citation_card',
        refIndex,
        quote: 'Quoted text',
      },
    });
    assert.equal(badRef.ok, false);
    if (!badRef.ok) assert.equal(badRef.reason, 'schema_error');
  }

  // copy_text > 8000 chars and send_prompt > 1000 chars
  const hugeCopy = parsePlipUiSpec({
    version: 1,
    root: {
      type: 'action_bar',
      buttons: [
        { label: 'Copy', action: { type: 'copy_text', text: 'a'.repeat(8001) } },
      ],
    },
  });
  assert.equal(hugeCopy.ok, false);
  if (!hugeCopy.ok) assert.equal(hugeCopy.reason, 'schema_error');

  const hugePrompt = parsePlipUiSpec({
    version: 1,
    root: {
      type: 'action_bar',
      buttons: [
        { label: 'Ask', action: { type: 'send_prompt', prompt: 'b'.repeat(1001) } },
      ],
    },
  });
  assert.equal(hugePrompt.ok, false);
  if (!hugePrompt.ok) assert.equal(hugePrompt.reason, 'schema_error');

  // action_bar with 0 or 7 buttons
  const emptyBar = parsePlipUiSpec({
    version: 1,
    root: { type: 'action_bar', buttons: [] },
  });
  assert.equal(emptyBar.ok, false);
  if (!emptyBar.ok) assert.equal(emptyBar.reason, 'schema_error');

  const oversizedBar = parsePlipUiSpec({
    version: 1,
    root: {
      type: 'action_bar',
      buttons: Array.from({ length: 7 }, (_, i) => ({
        label: `Btn ${i}`,
        action: { type: 'copy_text', text: 'ok' },
      })),
    },
  });
  assert.equal(oversizedBar.ok, false);
  if (!oversizedBar.ok) assert.equal(oversizedBar.reason, 'schema_error');
});
