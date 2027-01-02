import test from 'node:test';
import assert from 'node:assert/strict';

import {
  computeDesktopJobClaimDelayMs,
  describeDesktopComputeStatus,
  rankDesktopPeers,
  setPreferredDesktopDeviceId,
} from './desktopComputeRouting.ts';
import {
  ensureDeviceBusConnected,
  getDeviceBusSnapshot,
  startDeviceEventBus,
  stopDeviceEventBus,
} from './deviceEventBus.ts';
import {
  encodeEncryptedLiveTtsResponse,
  requestDesktopLiveTts,
} from './liveDesktopTts.ts';
import {
  encodeEncryptedLiveTranslateResponse,
  requestDesktopLiveTranslation,
} from './liveDesktopTranslation.ts';

function makeDesktop(device, overrides = {}) {
  return {
    device,
    name: overrides.name ?? device,
    role: 'desktop',
    platform: overrides.platform ?? 'macos',
    capabilities: overrides.capabilities ?? [
      'youtube_transcript',
      'youtube_download',
      'book_translation',
      'book_audiobook',
      'live_translation',
      'live_tts',
    ],
    ...(overrides.lanEncrypted ? { lanEncrypted: overrides.lanEncrypted } : {}),
    ...(overrides.compute ? { compute: overrides.compute } : {}),
    lastSeenAt: Date.now(),
  };
}

test('rankDesktopPeers favors stronger idle hardware, then shifts to an idle peer when the stronger one is busy', () => {
  const macStudioIdle = makeDesktop('dev_studio', {
    compute: {
      totalRamGb: 64,
      availRamGb: 40,
      cpuCores: 12,
      cpuLoad: 0.1,
      activeWorkloads: 0,
      gpuAccel: true,
      readyModels: ['hy_mt', 'local_mt', 'tts_fp32', 'tts_qwen3'],
    },
  });
  const laptopIdle = makeDesktop('dev_laptop', {
    platform: 'windows',
    compute: {
      totalRamGb: 16,
      availRamGb: 9,
      cpuCores: 8,
      cpuLoad: 0.1,
      activeWorkloads: 0,
      gpuAccel: false,
      readyModels: ['hy_mt', 'local_mt', 'tts_fp32', 'tts_qwen3'],
    },
  });

  // Both idle -> Mac Studio wins clearly.
  const idleOrder = rankDesktopPeers([laptopIdle, macStudioIdle], { kind: 'live_tts', ttsVariant: 'qwen3' });
  assert.equal(idleOrder[0].peer.device, 'dev_studio');
  assert.ok(idleOrder[0].score > idleOrder[1].score);

  // Mac Studio starts a heavy job & spikes CPU -> idle laptop takes over automatically.
  const macStudioBusy = makeDesktop('dev_studio', {
    compute: {
      totalRamGb: 64,
      availRamGb: 36,
      cpuCores: 12,
      cpuLoad: 0.95,
      activeWorkloads: 1,
      gpuAccel: true,
      readyModels: ['hy_mt', 'local_mt', 'tts_fp32', 'tts_qwen3'],
    },
  });
  const busyOrder = rankDesktopPeers([macStudioBusy, laptopIdle], { kind: 'live_tts', ttsVariant: 'qwen3' });
  assert.equal(busyOrder[0].peer.device, 'dev_laptop');

  // Even with activeWorkloads=0, heavy external CPU load (e.g. compiling) defers to idle desktop.
  const macStudioCpuSaturated = makeDesktop('dev_studio', {
    compute: {
      totalRamGb: 32,
      availRamGb: 14,
      cpuCores: 10,
      cpuLoad: 1.2,
      activeWorkloads: 0,
      gpuAccel: true,
      readyModels: ['hy_mt', 'local_mt', 'tts_fp32'],
    },
  });
  const macMiniIdle = makeDesktop('dev_mini', {
    compute: {
      totalRamGb: 16,
      availRamGb: 11,
      cpuCores: 8,
      cpuLoad: 0.05,
      activeWorkloads: 0,
      gpuAccel: true,
      readyModels: ['hy_mt', 'local_mt', 'tts_fp32'],
    },
  });
  const cpuLoadOrder = rankDesktopPeers([macStudioCpuSaturated, macMiniIdle], { kind: 'live_translation' });
  assert.equal(cpuLoadOrder[0].peer.device, 'dev_mini');
});

test('rankDesktopPeers guards against low RAM and enforces model readiness over raw specs or user pin', () => {
  const lowRamDesktop = makeDesktop('dev_low_ram', {
    compute: {
      totalRamGb: 32,
      availRamGb: 1.1,
      cpuCores: 12,
      cpuLoad: 0.1,
      activeWorkloads: 0,
      gpuAccel: true,
      readyModels: ['hy_mt', 'local_mt', 'tts_fp32', 'tts_qwen3'],
    },
  });
  const healthyDesktop = makeDesktop('dev_healthy', {
    compute: {
      totalRamGb: 16,
      availRamGb: 9.5,
      cpuCores: 8,
      cpuLoad: 0.15,
      activeWorkloads: 0,
      gpuAccel: false,
      readyModels: ['hy_mt', 'local_mt', 'tts_fp32', 'tts_qwen3'],
    },
  });
  const ramOrder = rankDesktopPeers([lowRamDesktop, healthyDesktop], { kind: 'book_translation', translationEngine: 'hy_mt' });
  assert.equal(ramOrder[0].peer.device, 'dev_healthy');

  // Desktop without qwen3 loses to desktop with qwen3, even if the qwen3-less one is pinned preferred.
  const pinnedNoQwen = makeDesktop('dev_pinned', {
    compute: {
      totalRamGb: 64,
      availRamGb: 48,
      cpuCores: 16,
      cpuLoad: 0.05,
      activeWorkloads: 0,
      gpuAccel: true,
      readyModels: ['hy_mt', 'local_mt', 'tts_fp32'],
    },
  });
  const backupWithQwen = makeDesktop('dev_qwen', {
    compute: {
      totalRamGb: 16,
      availRamGb: 8,
      cpuCores: 8,
      cpuLoad: 0.2,
      activeWorkloads: 0,
      gpuAccel: true,
      readyModels: ['local_mt', 'tts_fp32', 'tts_qwen3'],
    },
  });
  const qwenOrder = rankDesktopPeers(
    [pinnedNoQwen, backupWithQwen],
    { kind: 'live_tts', ttsVariant: 'qwen3' },
    'dev_pinned',
  );
  assert.equal(qwenOrder[0].peer.device, 'dev_qwen');
  assert.equal(qwenOrder[0].modelMatch, 'ready');
  assert.equal(qwenOrder[1].modelMatch, 'missing');

  // For fp32 (which both have), the pinned desktop wins as expected.
  const fp32Order = rankDesktopPeers(
    [pinnedNoQwen, backupWithQwen],
    { kind: 'live_tts', ttsVariant: 'fp32' },
    'dev_pinned',
  );
  assert.equal(fp32Order[0].peer.device, 'dev_pinned');
  assert.equal(fp32Order[0].isPreferred, true);

  // Private book live translation prefers Hy-MT desktop over LLM-only desktop.
  const llmOnlyDesktop = makeDesktop('dev_llm', {
    compute: {
      totalRamGb: 64,
      availRamGb: 50,
      cpuCores: 16,
      cpuLoad: 0.05,
      activeWorkloads: 0,
      readyModels: ['llm', 'local_mt'],
    },
  });
  const hyMtDesktop = makeDesktop('dev_hymt', {
    compute: {
      totalRamGb: 16,
      availRamGb: 9,
      cpuCores: 8,
      cpuLoad: 0.15,
      activeWorkloads: 0,
      readyModels: ['hy_mt', 'local_mt'],
    },
  });
  const privateOrder = rankDesktopPeers([llmOnlyDesktop, hyMtDesktop], {
    kind: 'live_translation',
    isPrivate: true,
  });
  assert.equal(privateOrder[0].peer.device, 'dev_hymt');
});

test('computeDesktopJobClaimDelayMs coordinates immediate claim for Rank 0 and staggered standby failover for Rank 1', () => {
  const studio = makeDesktop('dev_studio', {
    compute: {
      totalRamGb: 64,
      availRamGb: 40,
      cpuCores: 12,
      cpuLoad: 0.1,
      activeWorkloads: 0,
      gpuAccel: true,
      readyModels: ['hy_mt', 'local_mt', 'tts_fp32'],
    },
  });
  const air = makeDesktop('dev_air', {
    compute: {
      totalRamGb: 16,
      availRamGb: 8,
      cpuCores: 8,
      cpuLoad: 0.15,
      activeWorkloads: 0,
      gpuAccel: true,
      readyModels: ['hy_mt', 'local_mt', 'tts_fp32'],
    },
  });
  const job = {
    kind: 'book_translation',
    status: 'pending',
    translationEngine: 'hy_mt',
  };

  // Alone online -> claims immediately.
  assert.equal(computeDesktopJobClaimDelayMs(job, air, [], 10_000, 10_000), 0);

  // Together online -> Studio is Rank 0 (0ms), Air is Rank 1 (4500ms standby).
  assert.equal(computeDesktopJobClaimDelayMs(job, studio, [air], 10_000, 10_000), 0);
  assert.equal(computeDesktopJobClaimDelayMs(job, air, [studio], 10_000, 10_000), 4_500);
  assert.equal(computeDesktopJobClaimDelayMs(job, air, [studio], 10_000, 13_000), 1_500);
  // After standby window elapses without Rank 0 claiming -> Air claims immediately!
  assert.equal(computeDesktopJobClaimDelayMs(job, air, [studio], 10_000, 14_600), 0);

  // Preferred desktop stamped on job reverses priority cleanly.
  const pinnedJob = { ...job, preferredDesktop: 'dev_air' };
  assert.equal(computeDesktopJobClaimDelayMs(pinnedJob, air, [studio], 10_000, 10_000), 0);
  assert.equal(computeDesktopJobClaimDelayMs(pinnedJob, studio, [air], 10_000, 10_000), 4_500);

  // Running job already claimed by self always resumes immediately.
  const ownedJob = { ...job, status: 'running', claimedBy: 'dev_air' };
  assert.equal(computeDesktopJobClaimDelayMs(ownedJob, air, [studio], 10_000, 10_000), 0);
});

test('describeDesktopComputeStatus classifies idle, busy, high_load, and low_mem accurately', () => {
  assert.equal(describeDesktopComputeStatus(undefined), null);
  assert.equal(
    describeDesktopComputeStatus({ activeWorkloads: 0, cpuLoad: 0.2, availRamGb: 16 })?.tone,
    'idle',
  );
  assert.equal(
    describeDesktopComputeStatus({ activeWorkloads: 1, cpuLoad: 0.2, availRamGb: 16 })?.tone,
    'busy',
  );
  assert.equal(
    describeDesktopComputeStatus({ activeWorkloads: 0, cpuLoad: 0.9, availRamGb: 16 })?.tone,
    'high_load',
  );
  assert.equal(
    describeDesktopComputeStatus({ activeWorkloads: 0, cpuLoad: 0.1, availRamGb: 1.8 })?.tone,
    'low_mem',
  );
});

test('live TTS and live translation target the highest-ranked desktop and fail over automatically on retryable errors', async () => {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevEventSource = globalThis.EventSource;
  const prevWebSocket = globalThis.WebSocket;
  const prevFetch = globalThis.fetch;
  const prevNavigator = globalThis.navigator;

  const winTarget = new EventTarget();
  const docTarget = new EventTarget();
  Object.defineProperty(docTarget, 'visibilityState', {
    configurable: true,
    get: () => 'visible',
  });

  const storage = new Map();
  const mockWindow = Object.assign(winTarget, {
    location: {
      hostname: 'tauri.localhost',
      protocol: 'http:',
      origin: 'http://tauri.localhost',
      pathname: '/',
    },
    localStorage: {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
  });

  const sockets = [];
  const emitted = [];

  class FakeEventSource extends EventTarget {
    static CLOSED = 2;
    readyState = 0;
    onopen = null;
    onerror = null;
    constructor(url) {
      super();
      this.url = url;
      queueMicrotask(() => {
        this.readyState = 1;
        this.dispatchEvent(
          Object.assign(new Event('plip-upgrade'), {
            data: JSON.stringify({ transport: 'ws', path: '/api/device-events/ws' }),
          }),
        );
      });
    }
    close() {
      this.readyState = FakeEventSource.CLOSED;
    }
  }

  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 3;
    readyState = FakeWebSocket.CONNECTING;
    onopen = null;
    onmessage = null;
    onclose = null;
    onerror = null;
    constructor(url) {
      this.url = url;
      sockets.push(this);
      queueMicrotask(() => {
        if (this.readyState === FakeWebSocket.CLOSED) return;
        this.readyState = FakeWebSocket.OPEN;
        this.onopen?.();
      });
    }
    send() {}
    close() {
      this.readyState = FakeWebSocket.CLOSED;
    }
  }

  const secret = 'multi-desktop-rpc-secret';
  globalThis.window = mockWindow;
  globalThis.document = docTarget;
  globalThis.EventSource = FakeEventSource;
  globalThis.WebSocket = FakeWebSocket;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { onLine: true, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' },
  });

  let ttsHandler = async () => {};
  let translateHandler = async () => {};

  globalThis.fetch = async (_url, init) => {
    const parsed = JSON.parse(String(init?.body ?? '{}'));
    emitted.push(parsed);
    if (parsed.type === 'tts.request') {
      await ttsHandler(parsed);
    } else if (parsed.type === 'translate.request') {
      await translateHandler(parsed);
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  try {
    setPreferredDesktopDeviceId(null);
    startDeviceEventBus({
      provider: 'webdav',
      accountId: 'user@example.com',
      secret,
      role: 'mobile',
      platform: 'ios',
      capabilities: [],
      origin: 'https://plip.ycheung.cn',
    });

    assert.equal(await ensureDeviceBusConnected(1000), true);

    // Announce two desktops: dev_fast_idle (idle 32 GB) and dev_busy (busy 16 GB).
    sockets[0].onmessage?.({
      data: JSON.stringify({
        event: {
          type: 'device.presence',
          device: 'dev_busy',
          ts: Date.now(),
          payload: {
            online: true,
            role: 'desktop',
            platform: 'windows',
            capabilities: ['live_tts', 'live_translation'],
            compute: {
              totalRamGb: 16,
              availRamGb: 6,
              cpuCores: 8,
              cpuLoad: 0.85,
              activeWorkloads: 1,
              gpuAccel: false,
              readyModels: ['hy_mt', 'local_mt', 'tts_fp32'],
            },
          },
        },
      }),
    });
    sockets[0].onmessage?.({
      data: JSON.stringify({
        event: {
          type: 'device.presence',
          device: 'dev_fast_idle',
          ts: Date.now(),
          payload: {
            online: true,
            role: 'desktop',
            platform: 'macos',
            capabilities: ['live_tts', 'live_translation'],
            compute: {
              totalRamGb: 32,
              availRamGb: 20,
              cpuCores: 12,
              cpuLoad: 0.1,
              activeWorkloads: 0,
              gpuAccel: true,
              readyModels: ['hy_mt', 'local_mt', 'tts_fp32'],
            },
          },
        },
      }),
    });

    assert.equal(getDeviceBusSnapshot().onlineDesktopCount, 2);

    // 1. Live TTS targets dev_fast_idle first; when dev_fast_idle replies busy,
    //    it automatically fails over to dev_busy and returns dev_busy's audio.
    const ttsTargetsAttempted = [];
    ttsHandler = async (parsed) => {
      const target = parsed.payload?.targetDevice;
      ttsTargetsAttempted.push(target);
      const reqId = parsed.payload?.reqId;
      const wire = await encodeEncryptedLiveTtsResponse(
        secret,
        target === 'dev_fast_idle'
          ? { reqId, ok: false, errorCode: 'busy' }
          : {
              reqId,
              ok: true,
              audioBase64: Buffer.from('AUDIO_FROM_BACKUP').toString('base64'),
              mime: 'audio/mpeg',
            },
      );
      queueMicrotask(() => {
        sockets[0].onmessage?.({
          data: JSON.stringify({
            event: {
              type: 'tts.response',
              device: target,
              ts: Date.now(),
              payload: wire,
            },
          }),
        });
      });
    };

    const ttsRes = await requestDesktopLiveTts({
      text: 'Failover test sentence',
      voice: 'news-female',
      modelVariant: 'fp32',
      skipLan: true,
    });
    assert.deepEqual(ttsTargetsAttempted, ['dev_fast_idle', 'dev_busy']);
    assert.equal(ttsRes.audioBase64, Buffer.from('AUDIO_FROM_BACKUP').toString('base64'));

    // 2. Live translation ignores a non-targeted legacy error race and fails over cleanly
    //    from Rank 0 (hy_mt_not_ready) to Rank 1 (ok).
    const translateTargetsAttempted = [];
    translateHandler = async (parsed) => {
      const target = parsed.payload?.targetDevice;
      translateTargetsAttempted.push(target);
      const reqId = parsed.payload?.reqId;
      if (target === 'dev_fast_idle') {
        // Non-targeted desktop races an error first -> must be ignored.
        const strayErr = await encodeEncryptedLiveTranslateResponse(secret, {
          reqId,
          ok: false,
          errorCode: 'ai_unconfigured',
        });
        const targetErr = await encodeEncryptedLiveTranslateResponse(secret, {
          reqId,
          ok: false,
          errorCode: 'hy_mt_not_ready',
        });
        queueMicrotask(() => {
          sockets[0].onmessage?.({
            data: JSON.stringify({
              event: {
                type: 'translate.response',
                device: 'dev_stray_legacy',
                ts: Date.now(),
                payload: strayErr,
              },
            }),
          });
          sockets[0].onmessage?.({
            data: JSON.stringify({
              event: {
                type: 'translate.response',
                device: 'dev_fast_idle',
                ts: Date.now(),
                payload: targetErr,
              },
            }),
          });
        });
      } else {
        const okWire = await encodeEncryptedLiveTranslateResponse(secret, {
          reqId,
          ok: true,
          engine: 'hy_mt',
          paragraphs: { 0: '备用电脑翻译成功' },
        });
        queueMicrotask(() => {
          sockets[0].onmessage?.({
            data: JSON.stringify({
              event: {
                type: 'translate.response',
                device: target,
                ts: Date.now(),
                payload: okWire,
              },
            }),
          });
        });
      }
    };

    const translateRes = await requestDesktopLiveTranslation({
      bookId: 'book_demo',
      chapterIndex: 0,
      signature: 'sig_1',
      targetLanguage: 'zh',
      items: [{ index: 0, text: 'Hello failover' }],
    });
    assert.deepEqual(translateTargetsAttempted, ['dev_fast_idle', 'dev_busy']);
    assert.equal(translateRes.paragraphs[0], '备用电脑翻译成功');
  } finally {
    setPreferredDesktopDeviceId(null);
    stopDeviceEventBus();
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.EventSource = prevEventSource;
    globalThis.WebSocket = prevWebSocket;
    globalThis.fetch = prevFetch;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: prevNavigator,
    });
  }
});
