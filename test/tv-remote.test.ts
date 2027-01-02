import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  computePcmRms,
  mapRemoteKeyAction,
  pcm16LeToFloat32,
  trimRemoteUtteranceSilence,
  TvRemoteController,
  type TvServerModuleLike,
} from '../src/tv-remote/controller.js';

function createTempHome(): string {
  return mkdtempSync(join(tmpdir(), 'friday-tv-remote-test-'));
}

function makeSinePcm16Base64(durationMs: number, sampleRate = 16_000, amplitude = 0.25): string {
  const count = Math.round((durationMs * sampleRate) / 1000);
  const buf = Buffer.alloc(count * 2);
  for (let i = 0; i < count; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * amplitude * 32767);
    buf.writeInt16LE(sample, i * 2);
  }
  return buf.toString('base64');
}

test('pcm16LeToFloat32 and computePcmRms decode signed 16-bit LE audio accurately', () => {
  const buf = Buffer.alloc(8);
  buf.writeInt16LE(0, 0);
  buf.writeInt16LE(16384, 2);
  buf.writeInt16LE(-16384, 4);
  buf.writeInt16LE(32767, 6);
  const f32 = pcm16LeToFloat32(buf);
  assert.equal(f32.length, 4);
  assert.equal(f32[0], 0);
  assert.ok(Math.abs(f32[1]! - 0.5) < 1e-4);
  assert.ok(Math.abs(f32[2]! + 0.5) < 1e-4);
  assert.ok(f32[3]! > 0.999);
  assert.ok(computePcmRms(f32) > 0.5);
  assert.equal(computePcmRms(new Float32Array(0)), 0);
});

test('mapRemoteKeyAction matches user button assignments', () => {
  assert.deepEqual(mapRemoteKeyAction('youtube', 'press'), { kind: 'launch_app', app: 'bilibili', sourceKey: 'youtube' });
  assert.deepEqual(mapRemoteKeyAction('netflix', 'press'), { kind: 'launch_app', app: '影视仓', sourceKey: 'netflix' });
  assert.deepEqual(mapRemoteKeyAction('input', 'press'), { kind: 'nav_key', key: 'menu', longPress: false });
  assert.deepEqual(mapRemoteKeyAction('menu', 'press'), { kind: 'nav_key', key: 'menu', longPress: false });
  assert.deepEqual(mapRemoteKeyAction('power', 'press'), { kind: 'toggle_power' });
  assert.deepEqual(mapRemoteKeyAction('ok', 'press'), { kind: 'nav_key', key: 'ok', longPress: false });
  assert.deepEqual(mapRemoteKeyAction('ok', 'long_press'), { kind: 'nav_key', key: 'ok', longPress: true });
  assert.deepEqual(mapRemoteKeyAction('up', 'repeat'), { kind: 'nav_key', key: 'up', longPress: false });
  assert.deepEqual(mapRemoteKeyAction('vol_up', 'press'), { kind: 'volume_step', delta: 1 });
  assert.deepEqual(mapRemoteKeyAction('vol_down', 'repeat'), { kind: 'volume_step', delta: -1 });
  assert.deepEqual(mapRemoteKeyAction('mute', 'press'), { kind: 'toggle_mute' });
  assert.deepEqual(mapRemoteKeyAction('unknown', 'press'), { kind: 'ignore' });
});

test('TvRemoteController shouldEnable gates cleanly on platform and config', () => {
  const home = createTempHome();
  try {
    const fakeScript = join(home, 'bridge.py');
    writeFileSync(fakeScript, '#!/usr/bin/env python3\n');

    const baseOpts = {
      homeDir: home,
      bridgeScriptPath: fakeScript,
      resolveGoogleCredentials: async () => undefined,
      onVoicePhase: () => {},
      onVoiceUtterance: async () => ({ ok: true, action: 'routed' }),
    };

    // No mcp/tv/config.json -> disabled by default
    const c1 = new TvRemoteController({ ...baseOpts, platform: 'linux' });
    assert.equal(c1.shouldEnable(), false);

    // Non-Linux -> disabled even with config
    mkdirSync(join(home, 'mcp', 'tv'), { recursive: true });
    writeFileSync(join(home, 'mcp', 'tv', 'config.json'), JSON.stringify({ tvHost: '192.168.31.182' }));
    const c2 = new TvRemoteController({ ...baseOpts, platform: 'darwin' });
    assert.equal(c2.shouldEnable(), false);

    // Linux + mcp/tv/config.json + bridge script -> enabled
    const c3 = new TvRemoteController({ ...baseOpts, platform: 'linux' });
    assert.equal(c3.shouldEnable(), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('TvRemoteController dispatches nav, menu (from input with helper fallback), volume coalescing, shortcuts, and power toggle', async () => {
  const home = createTempHome();
  try {
    let clock = 10_000;
    let helperReadyForMenu = false;
    let mutedState = false;
    const httpCalls: Array<{ path: string; method?: string; body?: unknown }> = [];
    const toolCalls: Array<{ name: string; args?: Record<string, unknown> }> = [];

    let releaseFirstVol: (() => void) | undefined;
    const tvMod: TvServerModuleLike = {
      loadTvMcpConfig: () => ({
        homeDir: home,
        configPath: join(home, 'mcp', 'tv', 'config.json'),
        tvHost: '192.168.31.182',
        tvToken: 'tok',
        agentPort: 8989,
        irSshTarget: 'root@192.168.31.104',
        adbTarget: '192.168.31.182:5555',
        appAliases: {},
      }),
      tvHttpRequest: async (_cfg, path, opts) => {
        httpCalls.push({ path, method: opts?.method, body: opts?.body });
        if (path === '/media' && opts?.method === 'GET') {
          return { ok: true, muted: mutedState };
        }
        const b = opts?.body as Record<string, unknown> | undefined;
        if (b?.action === 'key' && b?.key === 'menu' && !helperReadyForMenu) {
          return { ok: false, detail: 'unsupported_native_key:menu' };
        }
        if (b?.action === 'set_volume' && typeof b?.mute === 'boolean') {
          mutedState = b.mute;
          return { ok: true, muted: mutedState };
        }
        if (b?.action === 'set_volume' && !releaseFirstVol) {
          await new Promise<void>(resolve => {
            releaseFirstVol = resolve;
          });
        }
        return { ok: true };
      },
      executeTvTool: async (name, rawArgs) => {
        toolCalls.push({ name, args: rawArgs });
        if (name === 'keys') {
          helperReadyForMenu = true;
        }
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
      },
    };

    const ctrl = new TvRemoteController({
      homeDir: home,
      tvServerModule: tvMod,
      now: () => clock,
      resolveGoogleCredentials: async () => undefined,
      onVoicePhase: () => {},
      onVoiceUtterance: async () => ({ ok: true, action: 'routed' }),
    });

    // 1. Low-latency nav + OK long_press
    ctrl.handleBridgeEvent({ type: 'key', key: 'down', action: 'press' });
    ctrl.handleBridgeEvent({ type: 'key', key: 'ok', action: 'long_press' });

    // 2. Volume repeat coalescing: first holds in-flight, next 3 coalesce into delta=+3
    ctrl.handleBridgeEvent({ type: 'key', key: 'vol_up', action: 'press' });
    await new Promise(r => setTimeout(r, 15));
    ctrl.handleBridgeEvent({ type: 'key', key: 'vol_up', action: 'repeat' });
    ctrl.handleBridgeEvent({ type: 'key', key: 'vol_up', action: 'repeat' });
    ctrl.handleBridgeEvent({ type: 'key', key: 'vol_up', action: 'repeat' });
    releaseFirstVol?.();

    // 3. Shortcuts: YouTube -> bilibili, Netflix -> 影视仓
    ctrl.handleBridgeEvent({ type: 'key', key: 'youtube', action: 'press' });
    clock += 1_000;
    ctrl.handleBridgeEvent({ type: 'key', key: 'netflix', action: 'press' });

    // 4. Input -> Menu (first press triggers helper bootstrap fallback, second press succeeds directly)
    ctrl.handleBridgeEvent({ type: 'key', key: 'input', action: 'press' });
    await new Promise(r => setTimeout(r, 20));
    ctrl.handleBridgeEvent({ type: 'key', key: 'input', action: 'press' });
    await new Promise(r => setTimeout(r, 20));

    // 5. Power -> pure toggle (debounced duplicate ignored)
    ctrl.handleBridgeEvent({ type: 'key', key: 'power', action: 'press' });
    ctrl.handleBridgeEvent({ type: 'key', key: 'power', action: 'press' }); // debounced

    // 6. Mute -> true toggle (false -> true -> false)
    ctrl.handleBridgeEvent({ type: 'key', key: 'mute', action: 'press' });
    await new Promise(r => setTimeout(r, 20));
    clock += 500;
    ctrl.handleBridgeEvent({ type: 'key', key: 'mute', action: 'press' });

    await ctrl.close();

    const navBodies = httpCalls
      .filter(c => c.path === '/act' && (c.body as Record<string, unknown>)?.action === 'key')
      .map(c => c.body as Record<string, unknown>);
    assert.deepEqual(navBodies, [
      { action: 'key', key: 'down', count: 1, waitChangeMs: 0 },
      { action: 'key', key: 'ok', count: 1, longPress: true, durationMs: 800, waitChangeMs: 0 },
      { action: 'key', key: 'menu', count: 1, waitChangeMs: 0 },
      { action: 'key', key: 'menu', count: 1, waitChangeMs: 0 },
    ]);

    const volDeltas = httpCalls
      .filter(c => c.path === '/act' && (c.body as Record<string, unknown>)?.action === 'set_volume' && (c.body as Record<string, unknown>)?.delta !== undefined)
      .map(c => (c.body as Record<string, unknown>).delta);
    assert.deepEqual(volDeltas, [1, 3]);

    const muteCalls = httpCalls
      .filter(c => c.path === '/act' && (c.body as Record<string, unknown>)?.action === 'set_volume' && typeof (c.body as Record<string, unknown>)?.mute === 'boolean')
      .map(c => (c.body as Record<string, unknown>).mute);
    assert.deepEqual(muteCalls, [true, false]);

    assert.deepEqual(
      toolCalls.map(t => [t.name, t.args]),
      [
        ['open_app', { app: 'bilibili', waitForegroundMs: 0, settleMs: 0 }],
        ['open_app', { app: '影视仓', waitForegroundMs: 0, settleMs: 0 }],
        ['keys', { keys: [{ key: 'menu', waitChangeMs: 0 }], waitChangeMs: 0 }],
        ['power', { state: 'toggle' }],
      ],
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('TvRemoteController routes ATVV voice utterances through ASR into XiaoAI and handles silence/errors', async () => {
  const home = createTempHome();
  try {
    const phases: string[] = [];
    const utterances: Array<{ text: string; sampleRate?: number }> = [];
    const notices: string[] = [];
    let asrShouldFail = false;

    const ctrl = new TvRemoteController({
      homeDir: home,
      resolveGoogleCredentials: async () => ({ apiKey: 'test-key' }),
      transcribeAudio: async ({ samples, sampleRate }) => {
        assert.equal(sampleRate, 16_000);
        assert.ok(samples.length > 3_000);
        if (asrShouldFail) throw new Error('network timeout');
        return { text: '星期五，帮我把客厅灯打开', latencyMs: 180 };
      },
      onVoicePhase: (phase) => {
        phases.push(phase);
      },
      onVoiceUtterance: async (input) => {
        utterances.push({ text: input.text, sampleRate: input.sampleRate });
        return { ok: true, action: 'routed_to_chat' };
      },
      onVoiceNotice: (text) => {
        notices.push(text);
        return true;
      },
    });

    // 1. Normal hands-free voice utterance (even at quiet G9N9N mic gain ~0.0015 RMS)
    ctrl.handleBridgeEvent({ type: 'voice_start', mode: 'pending', trigger: 'hid' });
    ctrl.handleBridgeEvent({ type: 'voice_mode', mode: 'hands_free', heldMs: 160 });
    ctrl.handleBridgeEvent({
      type: 'voice_end',
      mode: 'hands_free',
      sampleRate: 16_000,
      durationMs: 600,
      frames: 20,
      syncCount: 2,
      syncExact: 2,
      syncResyncs: 0,
      pcmBase64: makeSinePcm16Base64(600, 16_000, 0.0022),
    });

    // 2. Truly silent/too-short audio should be dropped cleanly without hitting ASR
    ctrl.handleBridgeEvent({
      type: 'voice_end',
      mode: 'ptt',
      sampleRate: 16_000,
      durationMs: 100,
      pcmBase64: makeSinePcm16Base64(100, 16_000, 0.00005),
    });

    // 3. Back-key cancel resets phase to idle
    ctrl.handleBridgeEvent({ type: 'voice_start', mode: 'pending', trigger: 'hid' });
    ctrl.handleBridgeEvent({ type: 'voice_cancel', reason: 'back_key' });

    await new Promise(r => setTimeout(r, 30));

    // 4. ASR failure speaks error notice instead of silent drop
    asrShouldFail = true;
    ctrl.handleBridgeEvent({
      type: 'voice_end',
      mode: 'ptt',
      sampleRate: 16_000,
      durationMs: 500,
      pcmBase64: makeSinePcm16Base64(500),
    });

    await ctrl.close();

    assert.equal(utterances.length, 1);
    assert.equal(utterances[0]!.text, '帮我把客厅灯打开');
    assert.equal(utterances[0]!.sampleRate, 16_000);
    assert.ok(phases.includes('listening'));
    assert.ok(phases.includes('transcribing'));
    assert.ok(phases.includes('idle'));
    assert.equal(notices.length, 1);
    assert.ok(notices[0]!.includes('语音识别'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('trimRemoteUtteranceSilence strips leading/trailing silence while keeping speech padding', () => {
  const sr = 16_000;
  // 0.6s silence + 0.5s speech + 0.7s silence = 1.8s total
  const samples = new Float32Array(Math.round(1.8 * sr));
  const speechStart = Math.round(0.6 * sr);
  const speechEnd = Math.round(1.1 * sr);
  for (let i = speechStart; i < speechEnd; i++) {
    samples[i] = Math.sin((2 * Math.PI * 440 * i) / sr) * 0.12;
  }
  const trimmed = trimRemoteUtteranceSilence(samples, sr);
  const trimmedMs = Math.round((trimmed.length * 1000) / sr);
  assert.ok(trimmedMs >= 750 && trimmedMs <= 900, `expected ~800ms padded speech, got ${trimmedMs}ms`);
});

test('TvRemoteController defaults to zero-cost local SenseVoice ASR without calling cloud Gemini', async () => {
  const home = createTempHome();
  try {
    const utterances: string[] = [];
    let cloudCalled = 0;

    const ctrl = new TvRemoteController({
      homeDir: home,
      resolveGoogleCredentials: async () => ({ apiKey: 'test-key' }),
      transcribeAudio: async () => {
        cloudCalled += 1;
        return { text: 'should not be called', latencyMs: 100 };
      },
      transcribeLocalFallback: async ({ sampleRate }) => {
        assert.equal(sampleRate, 16_000);
        return '把电视声音调大一点';
      },
      onVoicePhase: () => {},
      onVoiceUtterance: async (input) => {
        utterances.push(input.text);
        return { ok: true, action: 'routed_to_chat' };
      },
    });

    ctrl.handleBridgeEvent({
      type: 'voice_end',
      mode: 'ptt',
      sampleRate: 16_000,
      durationMs: 900,
      frames: 30,
      pcmBase64: makeSinePcm16Base64(900, 16_000, 0.08),
    });

    await ctrl.close();

    assert.equal(cloudCalled, 0);
    assert.deepEqual(utterances, ['把电视声音调大一点']);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('TvRemoteController in cloud mode falls back to local SenseVoice ASR when Gemini fails', async () => {
  const home = createTempHome();
  try {
    mkdirSync(join(home, 'plugins', 'tv-remote'), { recursive: true });
    writeFileSync(join(home, 'plugins', 'tv-remote', 'config.json'), JSON.stringify({ asrProvider: 'cloud' }));
    const utterances: string[] = [];
    const notices: string[] = [];

    const ctrl = new TvRemoteController({
      homeDir: home,
      resolveGoogleCredentials: async () => ({ apiKey: 'test-key' }),
      transcribeAudio: async () => {
        throw new Error('Gemini Transcribe 请求失败: fetch failed');
      },
      transcribeLocalFallback: async ({ sampleRate }) => {
        assert.equal(sampleRate, 16_000);
        return '帮我取消静音';
      },
      onVoicePhase: () => {},
      onVoiceUtterance: async (input) => {
        utterances.push(input.text);
        return { ok: true, action: 'routed_to_chat' };
      },
      onVoiceNotice: (text) => {
        notices.push(text);
        return true;
      },
    });

    ctrl.handleBridgeEvent({
      type: 'voice_end',
      mode: 'ptt',
      sampleRate: 16_000,
      durationMs: 900,
      frames: 30,
      pcmBase64: makeSinePcm16Base64(900, 16_000, 0.08),
    });

    await ctrl.close();

    assert.deepEqual(utterances, ['帮我取消静音']);
    assert.equal(notices.length, 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('TvRemoteController skips embedded bridge when standalone daemon.lock is active and serves external voice IPC safely', async () => {
  const home = createTempHome();
  try {
    const pluginDir = join(home, 'plugins', 'tv-remote');
    mkdirSync(join(home, 'mcp', 'tv'), { recursive: true });
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(join(home, 'mcp', 'tv', 'config.json'), JSON.stringify({ tvHost: '192.168.31.182' }));
    const fakeScript = join(home, 'bridge.py');
    writeFileSync(fakeScript, '#!/usr/bin/env python3\n');
    // Simulate a live standalone daemon lock holding current process PID
    writeFileSync(join(pluginDir, 'daemon.lock'), `${process.pid}\n`);

    let spawnCount = 0;
    const phases: string[] = [];
    const utterances: Array<{ text: string; channelId?: string; targetId?: string }> = [];

    const ctrl = new TvRemoteController({
      homeDir: home,
      bridgeScriptPath: fakeScript,
      platform: 'linux',
      spawnBridge: () => {
        spawnCount += 1;
        throw new Error('should not spawn embedded bridge when standalone daemon is active');
      },
      resolveGoogleCredentials: async () => undefined,
      transcribeLocalFallback: async () => '打开哔哩哔哩',
      onVoicePhase: (phase) => {
        phases.push(phase);
      },
      onVoiceUtterance: async (input) => {
        utterances.push({ text: input.text, channelId: input.channelId, targetId: input.targetId });
        return { ok: true, action: 'routed_to_chat' };
      },
    });

    assert.equal(ctrl.start(), true);
    assert.equal(spawnCount, 0);

    await ctrl.handleExternalVoicePhase('listening', { channelId: 'xiaoai-lx06', targetId: 'lx06' });

    // Path traversal outside plugins/tv-remote must be rejected
    assert.throws(
      () => ctrl.handleExternalVoiceUtterance({ pcmPath: join(home, 'outside.pcm') }),
      /Invalid tv-remote voice pcmPath/,
    );

    const pcmPath = join(pluginDir, 'voice-12345-abcd.pcm');
    writeFileSync(pcmPath, Buffer.from(makeSinePcm16Base64(800, 16_000, 0.08), 'base64'));
    const res = ctrl.handleExternalVoiceUtterance({
      pcmPath,
      sampleRate: 16_000,
      durationMs: 800,
      mode: 'ptt',
      frames: 27,
      channelId: 'xiaoai-lx06',
      targetId: 'lx06',
    });
    assert.deepEqual(res, { ok: true, queued: true });
    await ctrl.close();

    assert.deepEqual(utterances, [{ text: '打开哔哩哔哩', channelId: 'xiaoai-lx06', targetId: 'lx06' }]);
    assert.ok(phases.includes('listening'));
    assert.ok(phases.includes('transcribing'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
