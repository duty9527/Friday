import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { buildAgentSystemPrompts } from '../src/agent/prompts.js';
import { offlineFactory } from '../src/agent.js';
import { Coordinator, formatRouterLocalTime } from '../src/coordinator.js';
import { buildVoiceTurnHint } from '../src/orchestrator/router-tools.js';
import type { LiveAsrWebSocketLike } from '../src/xiaoai/asr-engine.js';
import {
  circularAzimuthDiffDeg,
  LX06_HEX_MIC_COORDS,
  OnlineHexBeamformer,
} from '../src/xiaoai/audio-frontend.js';
import {
  createGeminiLiveCallSession,
  isLiveCallExitTranscript,
  XiaoaiLiveCallController,
  type XiaoaiLiveCallSessionEvents,
  type XiaoaiLiveCallSessionLike,
} from '../src/xiaoai/live-call.js';
import { XiaoaiLivePcmPlayer, type XiaoaiLivePcmPlayerLike } from '../src/xiaoai/live-player.js';
import { SSH_PAUSE_COMMAND, type XiaoaiSshRunner } from '../src/xiaoai/ssh.js';

async function until(fn: () => boolean, timeoutMs = 4_000, stepMs = 15): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await delay(stepMs);
  }
  assert.fail(`Condition not met within ${timeoutMs}ms`);
}

function makeSamples(amplitude: number, sampleCount: number): Float32Array {
  const out = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    out[i] = amplitude * Math.sin((2 * Math.PI * 300 * i) / 16_000);
  }
  return out;
}

function encodeFloatToPcm16(samples: Float32Array): Buffer {
  const buf = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const val = Math.max(-32768, Math.min(32767, Math.round((samples[i] ?? 0) * 32767)));
    buf.writeInt16LE(val, i * 2);
  }
  return buf;
}

class MockLiveCallSession implements XiaoaiLiveCallSessionLike {
  handlers: XiaoaiLiveCallSessionEvents = {};
  ready = true;
  closed = false;
  activityStarts = 0;
  activityEnds = 0;
  audioPackets: Buffer[] = [];
  clientTexts: Array<{ text: string; turnComplete: boolean }> = [];
  toolResponses: Array<Array<{ id: string; name: string; response: Record<string, unknown>; scheduling?: string }>> = [];

  async waitUntilReady(): Promise<boolean> {
    return this.ready;
  }

  isUsable(): boolean {
    return !this.closed;
  }

  setHandlers(events: XiaoaiLiveCallSessionEvents): void {
    this.handlers = events;
  }

  sendActivityStart(): void {
    this.activityStarts++;
  }

  sendAudioPcm16(pcm16kMono: Buffer): void {
    this.audioPackets.push(Buffer.from(pcm16kMono));
  }

  sendActivityEnd(): void {
    this.activityEnds++;
  }

  sendClientText(text: string, turnComplete = true): void {
    this.clientTexts.push({ text, turnComplete });
  }

  sendToolResponse(
    functionResponses: Array<{ id: string; name: string; response: Record<string, unknown>; scheduling?: string }>,
  ): void {
    this.toolResponses.push(functionResponses);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
  }
}

class MockLivePlayer implements XiaoaiLivePcmPlayerLike {
  chunks: Buffer[] = [];
  finishCount = 0;
  interruptCount = 0;
  closed = false;
  playing = false;

  writePcm(pcm24kMono: Buffer): void {
    if (this.closed) return;
    this.playing = true;
    this.chunks.push(Buffer.from(pcm24kMono));
  }

  async finishTurn(): Promise<void> {
    this.finishCount++;
    this.playing = false;
  }

  interrupt(): void {
    this.interruptCount++;
    this.playing = false;
  }

  isPlaying(): boolean {
    return this.playing;
  }

  close(): void {
    this.closed = true;
    this.playing = false;
  }
}

function makeDummyChannel() {
  return {
    id: 'xiaoai-lx06',
    platform: 'xiaoai' as const,
    name: '小爱音箱Pro',
    enabled: true,
    notifyAll: false,
    apiBase: 'ssh://lx06=root@192.0.2.104?prefix=星期五,Friday',
    defaultTarget: 'lx06',
    allowedSenders: [],
    pollIntervalMs: 50,
    inboundCount: 0,
    outboundCount: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

function makeDummyTarget() {
  return { id: 'lx06', userHost: 'root@192.0.2.104' };
}

test('createGeminiLiveCallSession sends verified Gemini 4 Live setup (voice zh-cn-techagent-1) and parses audio, transcripts, and tool calls', async () => {
  const sentFrames: Record<string, unknown>[] = [];
  let wsInstance!: LiveAsrWebSocketLike & {
    triggerOpen: () => void;
    triggerMsg: (payload: Record<string, unknown>) => void;
    triggerClose: (code?: number) => void;
  };

  const session = createGeminiLiveCallSession({
    apiKey: 'secret-test-key-123',
    systemPrompt: '你是星期五',
    webSocketFactory: (url) => {
      assert.match(url, /BidiGenerateContent\?key=secret-test-key-123$/);
      const listeners = new Map<string, Array<(ev: unknown) => void>>();
      wsInstance = {
        readyState: 1,
        send: (data: string) => {
          sentFrames.push(JSON.parse(data) as Record<string, unknown>);
        },
        close: () => {
          wsInstance.triggerClose(1000);
        },
        addEventListener: (type, cb) => {
          const list = listeners.get(type) ?? [];
          list.push(cb);
          listeners.set(type, list);
        },
        triggerOpen: () => {
          for (const cb of listeners.get('open') ?? []) cb({});
        },
        triggerMsg: (payload) => {
          for (const cb of listeners.get('message') ?? []) {
            cb({ data: JSON.stringify(payload) });
          }
        },
        triggerClose: (code = 1000) => {
          for (const cb of listeners.get('close') ?? []) cb({ code });
        },
      };
      return wsInstance;
    },
  });

  const audioReceived: Buffer[] = [];
  const inputTx: string[] = [];
  const outputTx: string[] = [];
  const toolCalls: Array<{ id: string; name: string }> = [];
  let turnDone = 0;
  let interrupted = 0;

  session.setHandlers({
    onAudioChunk: (buf) => audioReceived.push(buf),
    onInputTranscription: (t) => inputTx.push(t),
    onOutputTranscription: (t) => outputTx.push(t),
    onToolCall: (calls) => toolCalls.push(...calls.map((c) => ({ id: c.id, name: c.name }))),
    onTurnComplete: () => { turnDone++; },
    onInterrupted: () => { interrupted++; },
  });

  wsInstance.triggerOpen();
  assert.equal(sentFrames.length, 1);
  const setup = sentFrames[0]!.setup as Record<string, unknown>;
  assert.equal(setup.model, 'models/gemini-4-live');
  assert.equal(
    ((setup.generationConfig as Record<string, unknown>).speechConfig as {
      voiceConfig: { prebuiltVoiceConfig: { voiceName: string } };
    }).voiceConfig.prebuiltVoiceConfig.voiceName,
    'zh-cn-techagent-1',
  );
  assert.deepEqual((setup.realtimeInputConfig as Record<string, unknown>).automaticActivityDetection, { disabled: true });
  assert.equal(setup.proactivity, undefined);

  // Queue audio before setupComplete -> flushed right when setupComplete arrives
  session.sendActivityStart();
  session.sendAudioPcm16(Buffer.from([1, 2, 3, 4]));
  assert.equal(sentFrames.length, 1);

  const readyPromise = session.waitUntilReady(1_000);
  wsInstance.triggerMsg({ setupComplete: {} });
  assert.equal(await readyPromise, true);
  assert.equal(sentFrames.length, 3);
  assert.deepEqual(sentFrames[1], { realtimeInput: { activityStart: {} } });

  const pcmSample = Buffer.from([10, 20, 30, 40]);
  wsInstance.triggerMsg({
    serverContent: {
      inputTranscription: { text: '打开鱼缸灯' },
      outputTranscription: { text: '好的，已打开' },
      modelTurn: {
        parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcmSample.toString('base64') } }],
      },
      turnComplete: true,
    },
  });
  wsInstance.triggerMsg({
    toolCall: {
      functionCalls: [{ id: 'call-1', name: 'run_friday_command', args: { command: '打开鱼缸灯' } }],
    },
  });
  wsInstance.triggerMsg({ serverContent: { interrupted: true } });

  await until(() => turnDone === 1 && toolCalls.length === 1 && interrupted === 1);
  assert.equal(Buffer.concat(audioReceived).equals(pcmSample), true);
  assert.deepEqual(inputTx, ['打开鱼缸灯']);
  assert.deepEqual(outputTx, ['好的，已打开']);
  assert.deepEqual(toolCalls, [{ id: 'call-1', name: 'run_friday_command' }]);

  session.close();
});

test('XiaoaiLiveCallController blocks idle TV/stranger speech and triggers noisy-room circuit breaker', async () => {
  const session = new MockLiveCallSession();
  const player = new MockLivePlayer();
  const endedReasons: string[] = [];

  const controller = new XiaoaiLiveCallController({
    channel: makeDummyChannel(),
    target: makeDummyTarget(),
    session,
    player,
    speakerGate: {
      isActive: () => true,
      verifyUtterance: () => ({ matched: false, score: 0.16, threshold: 0.38 }),
    },
    speechRmsThreshold: 0.05,
    idleHangupTimeoutMs: 1_500,
    initialWaitTimeoutMs: 1_500,
    noisyRoomRejectLimit: 2,
    noisyRoomGraceMs: 80,
    verifyBufferMs: 100,
    onRunCommand: async () => ({ ok: true, result: 'ok' }),
    onEnded: (reason) => endedReasons.push(reason),
  });

  controller.seedInitialTurn();
  assert.equal(controller.getState(), 'listening_idle');

  // Inject TV speech burst 1 (120ms loud speech) -> rejected locally, never streamed
  for (let i = 0; i < 3; i++) {
    controller.pushFrame(makeSamples(0.25, 640));
  }
  await delay(25);
  assert.equal(session.activityStarts, 0, 'Rejected TV speech must not trigger activityStart');
  assert.equal(session.audioPackets.length, 0, 'Rejected TV speech must not stream audio to Gemini');
  assert.equal(controller.getState(), 'listening_idle');
  assert.equal(endedReasons.length, 0);

  // Inject TV speech burst 2 -> hits noisyRoomRejectLimit=2 and shrinks hangup timer to 80ms
  const t0 = Date.now();
  for (let i = 0; i < 3; i++) {
    controller.pushFrame(makeSamples(0.25, 640));
  }
  await until(() => endedReasons.length === 1, 1_000);
  const elapsed = Date.now() - t0;
  assert.equal(endedReasons[0], 'idle_timeout');
  assert.ok(elapsed < 450, `Expected noisy room circuit breaker to close fast (<450ms), got ${elapsed}ms`);
  assert.equal(session.activityStarts, 0);
});

test('XiaoaiLiveCallController enforces strict DOA + voiceprint barge-in and interrupts only on owner', async () => {
  const session = new MockLiveCallSession();
  const player = new MockLivePlayer();
  let mockScore = 0.25;
  let mockMatched = false;

  const controller = new XiaoaiLiveCallController({
    channel: makeDummyChannel(),
    target: makeDummyTarget(),
    session,
    player,
    wakeDoa: 30,
    speakerGate: {
      isActive: () => true,
      verifyUtterance: () => ({
        matched: mockMatched,
        score: mockScore,
        threshold: 0.38,
        speaker: mockMatched ? { id: 'owner-1', name: '主人', role: 'owner', score: mockScore } : undefined,
      }),
    },
    speechRmsThreshold: 0.05,
    verifyBufferMs: 100,
    bargeInMinThreshold: 0.40,
    lockedAzimuthToleranceDeg: 60,
    initialWaitTimeoutMs: 5_000,
    idleHangupTimeoutMs: 5_000,
    onRunCommand: async () => ({ ok: true, result: 'ok' }),
  });

  controller.seedInitialTurn({ initialText: '讲个长故事' });
  session.handlers.onAudioChunk?.(Buffer.alloc(4800, 1));
  assert.equal(player.isPlaying(), true);

  // 1. Off-axis TV blast at 180 deg -> blocked by DOA guard before voiceprint even runs
  mockMatched = true;
  mockScore = 0.65;
  for (let i = 0; i < 3; i++) {
    controller.pushFrame(makeSamples(0.3, 640), { refRms: 0.03, dominantAzimuthDeg: 180 });
  }
  await delay(20);
  assert.equal(player.interruptCount, 0, 'Off-axis TV must not interrupt playback');
  assert.equal(session.activityStarts, 0);

  // 2. On-axis residual echo with score 0.35 (< bargeInMinThreshold 0.40) -> rejected
  mockMatched = false;
  mockScore = 0.35;
  for (let i = 0; i < 3; i++) {
    controller.pushFrame(makeSamples(0.3, 640), { refRms: 0.03, dominantAzimuthDeg: 30 });
  }
  await delay(20);
  assert.equal(player.interruptCount, 0, 'Low-score echo must not interrupt playback');
  assert.equal(session.activityStarts, 0);

  // 3. On-axis verified owner voice (score 0.55 >= 0.40) -> immediate barge-in!
  mockMatched = true;
  mockScore = 0.55;
  for (let i = 0; i < 3; i++) {
    controller.pushFrame(makeSamples(0.3, 640), { refRms: 0.03, dominantAzimuthDeg: 40 });
  }
  await until(() => player.interruptCount === 1 && session.activityStarts === 1);
  assert.equal(controller.getState(), 'streaming_user');
  controller.close('test_done');
});

test('XiaoaiLiveCallController cuts off mid-stream TV takeover after 2 consecutive non-owner trailing checks', async () => {
  const session = new MockLiveCallSession();
  const player = new MockLivePlayer();
  let allowOwner = true;

  const controller = new XiaoaiLiveCallController({
    channel: makeDummyChannel(),
    target: makeDummyTarget(),
    session,
    player,
    speakerGate: {
      isActive: () => true,
      verifyUtterance: () => ({
        matched: allowOwner,
        score: allowOwner ? 0.6 : 0.15,
        threshold: 0.38,
      }),
    },
    speechRmsThreshold: 0.05,
    verifyBufferMs: 80,
    midStreamCheckIntervalMs: 120,
    endSilenceMs: 2_000,
    maxUtteranceMs: 10_000,
    initialWaitTimeoutMs: 5_000,
    idleHangupTimeoutMs: 5_000,
    onRunCommand: async () => ({ ok: true, result: 'ok' }),
  });

  controller.seedInitialTurn();

  // Owner speaks 120ms -> passes verify and starts streaming
  for (let i = 0; i < 3; i++) {
    controller.pushFrame(makeSamples(0.25, 640));
  }
  await until(() => controller.getState() === 'streaming_user');
  assert.equal(session.activityStarts, 1);

  // Now TV keeps talking continuously for 300ms+ with non-owner voiceprint
  allowOwner = false;
  for (let i = 0; i < 10; i++) {
    controller.pushFrame(makeSamples(0.25, 640));
    await delay(5);
  }
  await until(() => session.activityEnds === 1, 1_000);
  assert.equal(controller.getState(), 'model_responding');
  controller.close('test_done');
});

test('XiaoaiLiveCallController handles end_voice_call SILENT tool and local silence phrase', async () => {
  assert.equal(isLiveCallExitTranscript('好了，退下吧。'), true);
  assert.equal(isLiveCallExitTranscript('推一下。'), true);
  assert.equal(isLiveCallExitTranscript('好了，推一下吧。'), true);
  assert.equal(isLiveCallExitTranscript('没事了，谢谢'), true);
  assert.equal(isLiveCallExitTranscript('闭嘴'), true);
  assert.equal(isLiveCallExitTranscript('好的'), false);
  assert.equal(isLiveCallExitTranscript('帮我把灯打开'), false);

  // 1. end_voice_call toolResponse uses SILENT scheduling and closes after turnComplete
  const s1 = new MockLiveCallSession();
  const p1 = new MockLivePlayer();
  const ended1: string[] = [];
  const c1 = new XiaoaiLiveCallController({
    channel: makeDummyChannel(),
    target: makeDummyTarget(),
    session: s1,
    player: p1,
    onRunCommand: async () => ({ ok: true, result: 'ok' }),
    onEnded: (r) => ended1.push(r),
  });
  c1.seedInitialTurn({ initialText: '再见' });
  s1.handlers.onAudioChunk?.(Buffer.alloc(1600, 2));
  s1.handlers.onToolCall?.([{ id: 'end-1', name: 'end_voice_call', args: { reason: 'user_goodbye' } }]);
  assert.equal(s1.toolResponses[0]?.[0]?.scheduling, 'SILENT');
  s1.handlers.onTurnComplete?.();
  await until(() => ended1.length === 1);
  assert.equal(ended1[0], 'model_end_call');

  // 2. Local "闭嘴" inputTranscription immediately interrupts playback and closes
  const s2 = new MockLiveCallSession();
  const p2 = new MockLivePlayer();
  const ended2: string[] = [];
  const c2 = new XiaoaiLiveCallController({
    channel: makeDummyChannel(),
    target: makeDummyTarget(),
    session: s2,
    player: p2,
    onRunCommand: async () => ({ ok: true, result: 'ok' }),
    onEnded: (r) => ended2.push(r),
  });
  c2.seedInitialTurn({ initialText: '唱首歌' });
  s2.handlers.onAudioChunk?.(Buffer.alloc(1600, 3));
  assert.equal(p2.isPlaying(), true);
  s2.handlers.onInputTranscription?.('闭嘴');
  await until(() => ended2.length === 1);
  assert.equal(ended2[0], 'silence_command');
  assert.equal(p2.interruptCount, 1);
});

test('XiaoaiLivePcmPlayer writes 24kHz PCM to ssh aplay and kills PID on barge-in interrupt', async () => {
  const sshCalls: string[] = [];
  const children: Array<EventEmitter & {
    stdin: PassThrough & { destroy: () => void };
    stderr: PassThrough;
    killedWith: string[];
    kill: (sig?: string) => void;
    pid: number;
  }> = [];

  const spawnImpl = ((_cmd: string, args: string[]) => {
    const child = new EventEmitter() as EventEmitter & {
      stdin: PassThrough & { destroy: () => void };
      stderr: PassThrough;
      killedWith: string[];
      kill: (sig?: string) => void;
      pid: number;
    };
    child.stdin = new PassThrough();
    child.stderr = new PassThrough();
    child.killedWith = [];
    child.pid = 4242 + children.length;
    child.kill = (sig = 'SIGTERM') => {
      child.killedWith.push(sig);
      child.emit('close', 0);
    };
    const remoteCmd = args[args.length - 1] ?? '';
    assert.match(remoteCmd, /aplay -D notify -t raw -f S16_LE -r 24000 -c 1 -B 320000 -F 40000 -q/);
    children.push(child);
    return child;
  }) as unknown as typeof import('node:child_process').spawn;

  const sshRunner: XiaoaiSshRunner = async (_target, cmd) => {
    sshCalls.push(cmd);
    return { stdout: '', stderr: '', code: 0 };
  };

  const player = new XiaoaiLivePcmPlayer({
    channelId: 'xiaoai-lx06',
    target: makeDummyTarget(),
    spawnImpl,
    sshRunner,
  });

  const received: Buffer[] = [];
  player.writePcm(Buffer.from([1, 2, 3, 4]));
  children[0]!.stdin.on('data', (chunk: Buffer) => received.push(chunk));
  player.writePcm(Buffer.from([5, 6, 7, 8]));
  assert.equal(player.isPlaying(), true);

  player.interrupt();
  assert.equal(player.isPlaying(), false);
  assert.deepEqual(children[0]!.killedWith, ['SIGKILL']);
  await until(() => sshCalls.some((c) => c.includes('/tmp/friday_live_aplay_')));
  player.close();
});

test('XiaoaiChannelAdapter enters Gemini Live call on wake, bridges run_friday_command without duplicate TTS, and falls back on handshake error', async () => {
  const home = await mkdtemp(join(tmpdir(), 'friday-live-call-'));
  const sshCalls: string[] = [];
  const sshRunner: XiaoaiSshRunner = async (_target, cmd) => {
    sshCalls.push(cmd);
    return { stdout: '{"code":0}', stderr: '', code: 0 };
  };

  let audioStream: PassThrough | undefined;
  let handshakeShouldSucceed = true;
  const createdSessions: MockLiveCallSession[] = [];
  const createdPlayers: MockLivePlayer[] = [];
  const asrQueue = ['查询今日天气'];

  const realHome = await realpath(home);
  const pluginDir = join(realHome, 'plugins', 'test-live-miot');
  await mkdir(pluginDir, { recursive: true });
  await writeFile(join(pluginDir, 'plugin.json'), JSON.stringify({
    name: 'test-live-miot',
    version: '1.0.0',
    description: 'Test live fastpath plugin',
    enabled: true,
    runtime: 'in-process',
    voiceFastpath: true,
    entry: 'index.mjs',
    actions: [],
  }));
  await writeFile(join(pluginDir, 'index.mjs'), `
    export async function handleVoiceFastpath(req) {
      if (String(req?.text || '').includes('鱼缸灯')) {
        return {
          handled: true,
          ok: true,
          plugin: 'test-live-miot',
          action: 'toggle',
          speech: '已打开尼特利鱼缸灯。',
        };
      }
      return { handled: false };
    }
  `);

  const coordinator = new Coordinator(realHome, offlineFactory(15));
  await coordinator.ready();

  try {
    coordinator.im.xiaoaiDeps = {
      sshRunner,
      kwsCooldownMs: 15,
      kwsProbeDurationMs: 25,
      kwsChimeDiscardMs: 15,
      kwsEndSilenceMs: 40,
      kwsMaxWaitSpeechMs: 250,
      liveCallTimeouts: {
        initialWaitTimeoutMs: 4_000,
        idleHangupTimeoutMs: 120,
        endSilenceMs: 40,
        verifyBufferMs: 60,
      },
      liveCallSessionFactory: () => {
        const s = new MockLiveCallSession();
        s.ready = handshakeShouldSucceed;
        createdSessions.push(s);
        return s;
      },
      livePlayerFactory: () => {
        const p = new MockLivePlayer();
        createdPlayers.push(p);
        return p;
      },
      kwsStreamFactory: () => {
        audioStream = new PassThrough();
        return { stdout: audioStream, kill: () => audioStream?.end(), onClose: () => {} };
      },
      kwsSpotterFactory: () => {
        const state = { peak: 0 };
        return {
          createStream: () => ({ state }),
          acceptWaveform: (_s, samples) => {
            for (const v of samples) {
              const abs = Math.abs(v);
              if (abs > state.peak) state.peak = abs;
            }
          },
          isReady: () => state.peak >= 0.65,
          decode: () => {},
          getResult: () => (state.peak >= 0.65 ? '你好星期五' : ''),
          reset: () => { state.peak = 0; },
        };
      },
      kwsRecognizerFactory: () => ({
        transcribe: async () => asrQueue.shift() ?? '',
      }),
    };

    coordinator.im.saveChannel({
      id: 'xiaoai-lx06',
      platform: 'xiaoai',
      name: '小爱实时测试',
      apiBase: 'ssh://lx06=root@192.0.2.104?prefix=星期五,Friday',
      pollIntervalMs: 50,
      notifyAll: false,
    });

    await until(() => Boolean(audioStream));

    // 1. One-breath wake -> enters live_call -> streams audio -> endSilence -> activityEnd
    audioStream!.write(encodeFloatToPcm16(makeSamples(0.75, 16)));
    audioStream!.write(encodeFloatToPcm16(makeSamples(0.15, 480)));
    await until(() => createdSessions.length === 1 && createdSessions[0]!.activityStarts === 1);
    audioStream!.write(encodeFloatToPcm16(makeSamples(0, 800)));
    await until(() => createdSessions[0]!.activityEnds === 1);

    // 2. Model calls run_friday_command for fastpath AND for Coordinator
    createdSessions[0]!.handlers.onToolCall?.([
      { id: 'fc-fast', name: 'run_friday_command', args: { command: '打开尼特利鱼缸灯' } },
      { id: 'fc-main', name: 'run_friday_command', args: { command: '帮我规划周末计划' } },
    ]);

    await until(() => createdSessions[0]!.toolResponses.length === 2);
    const allToolResps = createdSessions[0]!.toolResponses.flat();
    const fastResp = allToolResps.find((r) => r.id === 'fc-fast')!;
    const mainResp = allToolResps.find((r) => r.id === 'fc-main')!;
    assert.equal(fastResp.scheduling, 'WHEN_IDLE');
    assert.equal(fastResp.response.result, '已打开尼特利鱼缸灯。');
    assert.equal(mainResp.scheduling, 'WHEN_IDLE');
    assert.equal(mainResp.response.ok, true);
    assert.ok(String(mainResp.response.result).length > 0);

    // 3. Model replies with PCM audio + transcript -> completes -> tool turn must NOT duplicate as live-turn
    createdSessions[0]!.handlers.onInputTranscription?.('打开鱼缸灯顺便规划周末');
    createdSessions[0]!.handlers.onOutputTranscription?.('灯已打开，周末建议去公园散步。');
    createdSessions[0]!.handlers.onAudioChunk?.(Buffer.alloc(2400, 7));
    createdSessions[0]!.handlers.onTurnComplete?.();

    await until(() => createdPlayers[0]!.finishCount === 1);
    const msgsAfterToolTurn = coordinator.store.conversation.history(undefined, 20).items;
    assert.equal(
      msgsAfterToolTurn.some((m) => m.text.includes('已打开尼特利鱼缸灯')),
      true,
      'Fastpath tool turn must be persisted via live-cmd',
    );
    assert.equal(
      msgsAfterToolTurn.some((m) => m.requestId?.startsWith('live-turn:')),
      false,
      'Tool-calling turn must NOT be double-persisted as live-turn',
    );

    // 3b. Pure conversational turn (no tool call) IS persisted once via live-turn -> idle hangup -> ZERO legacy mibrain TTS
    createdSessions[0]!.handlers.onInputTranscription?.('今晚月色真美');
    createdSessions[0]!.handlers.onOutputTranscription?.('是啊，适合出去散散步。');
    createdSessions[0]!.handlers.onAudioChunk?.(Buffer.alloc(2400, 8));
    createdSessions[0]!.handlers.onTurnComplete?.();

    await until(() => createdSessions[0]!.closed);
    assert.equal(createdPlayers[0]!.chunks.length, 2);
    assert.equal(
      sshCalls.some((c) => c.includes('text_to_speech')),
      false,
      'Live call turns & tool commands must NOT trigger legacy mibrain text_to_speech',
    );
    const msgs = coordinator.store.conversation.history(undefined, 20).items;
    assert.equal(msgs.filter((m) => m.requestId?.startsWith('live-turn:')).length, 1);
    assert.equal(msgs.some((m) => m.text.includes('是啊，适合出去散散步')), true);

    // 4. Fallback check: if handshake fails, logs failure detail and falls back to standard ASR + legacy TTS
    await delay(40);
    handshakeShouldSucceed = false;
    const origWarn = console.warn;
    const warnLogs: string[] = [];
    console.warn = (...args: unknown[]) => {
      warnLogs.push(args.map((a) => String(a)).join(' '));
      origWarn(...args);
    };
    try {
      audioStream!.write(encodeFloatToPcm16(makeSamples(0.75, 16)));
      audioStream!.write(encodeFloatToPcm16(makeSamples(0.15, 480)));
      audioStream!.write(encodeFloatToPcm16(makeSamples(0, 800)));

      await until(() => sshCalls.some((c) => c.includes('text_to_speech') && c.includes('查询今日天气')));
      assert.equal(
        warnLogs.some((l) => l.includes('handshake failed (') && !l.includes('handshake failed,')),
        true,
        `Expected handshake failure log with detail reason, got: ${JSON.stringify(warnLogs)}`,
      );
    } finally {
      console.warn = origWarn;
    }
  } finally {
    await coordinator.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('OnlineHexBeamformer.setPreferredAzimuth locks output sector while reporting unconstrained dominantAzimuthDeg', () => {
  const sampleRate = 16_000;
  const speed = 343;
  const synthesizeArray = (azDeg: number, amp: number, len = 640): Float32Array[] => {
    const rad = (azDeg * Math.PI) / 180;
    const cosT = Math.cos(rad);
    const sinT = Math.sin(rad);
    return LX06_HEX_MIC_COORDS.map(([xm, ym]) => {
      const tau = (xm * cosT + ym * sinT) / speed;
      const out = new Float32Array(len);
      for (let i = 0; i < len; i++) {
        const t = i / sampleRate + tau;
        out[i] = amp * (0.55 * Math.sin(2 * Math.PI * 1950 * t) + 0.45 * Math.sin(2 * Math.PI * 3400 * t));
      }
      return out;
    });
  };

  const bf = new OnlineHexBeamformer(sampleRate);
  bf.setPreferredAzimuth(0, 45);

  // Feed 0 deg first, then a stronger 180 deg interfering source
  let lastRes = bf.process(synthesizeArray(0, 0.08));
  for (let k = 0; k < 5; k++) {
    lastRes = bf.process(synthesizeArray(180, 0.40));
  }

  assert.ok(
    circularAzimuthDiffDeg(lastRes.azimuthDeg, 0) <= 45,
    `Locked beam azimuthDeg (${lastRes.azimuthDeg}) must stay within 0±45°`,
  );
  assert.ok(
    circularAzimuthDiffDeg(lastRes.dominantAzimuthDeg, 180) <= 45,
    `Unconstrained dominantAzimuthDeg (${lastRes.dominantAzimuthDeg}) should track the loud 180° interferer`,
  );
});

test('XiaoaiLiveCallController uses 500ms default verify window with preRoll, skips too_short/extract_failed rejects, and does not hard-drop idle off-wake-DOA speech', async () => {
  const session = new MockLiveCallSession();
  const player = new MockLivePlayer();
  const verifyCalls: Array<{ len: number; wakeVerified?: boolean }> = [];
  const logs: string[] = [];
  let verdictReason: string | undefined = 'too_short';
  let matched = false;
  let score = 0;

  const controller = new XiaoaiLiveCallController({
    channel: makeDummyChannel(),
    target: makeDummyTarget(),
    session,
    player,
    wakeDoa: 10,
    wakeSpeaker: { id: 'owner-1', name: '主人', role: 'owner', score: 0.45 },
    speakerGate: {
      isActive: () => true,
      verifyUtterance: (params) => {
        verifyCalls.push({ len: params.samples.length, wakeVerified: params.wakeVerified });
        return {
          matched,
          score,
          threshold: 0.38,
          ...(verdictReason ? { reason: verdictReason } : {}),
          ...(matched ? { speaker: { id: 'owner-1', name: '主人', role: 'owner' as const, score } } : {}),
        };
      },
    },
    speechRmsThreshold: 0.05,
    initialWaitTimeoutMs: 2_000,
    idleHangupTimeoutMs: 2_000,
    noisyRoomRejectLimit: 2,
    noisyRoomGraceMs: 60,
    onRunCommand: async () => ({ ok: true, result: 'ok' }),
    onLog: (m) => logs.push(m),
  });

  controller.seedInitialTurn();

  // Feed 160ms pre-roll silence, then off-wake-DOA speech (doa=100° vs wakeDoa=10°) -> enters verifying_speech instead of silent drop
  controller.pushFrame(makeSamples(0, 2560), { dominantAzimuthDeg: 10 });
  controller.pushFrame(makeSamples(0.25, 1600), { dominantAzimuthDeg: 100 });
  assert.equal(controller.getState(), 'verifying_speech');
  assert.equal(verifyCalls.length, 0);

  // Feed remaining 400ms speech -> verifyUtterance gets preRoll + 500ms (>= 8000 samples) and wakeVerified=true
  // Returning reason='too_short' must NOT increment noisy-room consecutiveRejects
  for (let i = 0; i < 4; i++) {
    controller.pushFrame(makeSamples(0.25, 1600), { dominantAzimuthDeg: 12 });
  }
  await until(() => verifyCalls.length === 1 && controller.getState() === 'listening_idle');
  assert.ok(verifyCalls[0]!.len >= 8000, `Expected >= 500ms (8000 samples), got ${verifyCalls[0]!.len}`);
  assert.equal(verifyCalls[0]!.wakeVerified, true);

  // Second too_short / extract_failed burst still must NOT trip the 60ms noisy-room circuit breaker
  verdictReason = 'extract_failed';
  for (let i = 0; i < 5; i++) {
    controller.pushFrame(makeSamples(0.25, 1600), { dominantAzimuthDeg: 12 });
  }
  await until(() => verifyCalls.length === 2 && controller.getState() === 'listening_idle');
  await delay(100);
  assert.equal(controller.getState(), 'listening_idle', 'too_short/extract_failed must not trip noisy-room breaker');

  // Mid-stream check also passes wakeVerified=true and ignores extract_failed
  matched = true;
  score = 0.42;
  verdictReason = undefined;
  for (let i = 0; i < 5; i++) {
    controller.pushFrame(makeSamples(0.25, 1600), { dominantAzimuthDeg: 12 });
  }
  await until(() => controller.getState() === 'streaming_user');
  assert.equal(session.activityStarts, 1);

  matched = false;
  score = 0;
  verdictReason = 'extract_failed';
  for (let i = 0; i < 16; i++) {
    controller.pushFrame(makeSamples(0.25, 1600), { dominantAzimuthDeg: 12 });
  }
  await until(() => verifyCalls.length >= 4);
  assert.equal(verifyCalls.at(-1)!.wakeVerified, true);
  assert.equal(controller.getState(), 'streaming_user', 'extract_failed in mid-stream check must not terminate owner turn');
  assert.equal(logs.some((l) => l.includes('跳过本轮判拒')), true);

  controller.close('test_done');

  // Verify real below_threshold rejections STILL trip the noisy-room circuit breaker quickly
  const s2 = new MockLiveCallSession();
  const p2 = new MockLivePlayer();
  const endedReasons: string[] = [];
  const c2 = new XiaoaiLiveCallController({
    channel: makeDummyChannel(),
    target: makeDummyTarget(),
    session: s2,
    player: p2,
    speakerGate: {
      isActive: () => true,
      verifyUtterance: () => ({ matched: false, score: 0.14, threshold: 0.38, reason: 'below_threshold' }),
    },
    speechRmsThreshold: 0.05,
    initialWaitTimeoutMs: 2_000,
    idleHangupTimeoutMs: 2_000,
    noisyRoomRejectLimit: 2,
    noisyRoomGraceMs: 60,
    verifyBufferMs: 80,
    onRunCommand: async () => ({ ok: true, result: 'ok' }),
    onEnded: (r) => endedReasons.push(r),
  });
  c2.seedInitialTurn();
  for (let burst = 0; burst < 2; burst++) {
    for (let i = 0; i < 2; i++) {
      c2.pushFrame(makeSamples(0.25, 640));
    }
    await until(() => c2.getState() === 'listening_idle' || endedReasons.length === 1);
  }
  await until(() => endedReasons.length === 1, 1_000);
  assert.equal(endedReasons[0], 'idle_timeout');
});

test('XiaoaiLivePcmPlayer pre-buffers small chunks and flushes cleanly on threshold and finishTurn', async () => {
  const writtenChunks: Buffer[] = [];
  let activeChild!: EventEmitter & { stdin: PassThrough; stderr: PassThrough; kill: (sig?: string) => void; pid: number };

  const spawnImpl = (() => {
    const child = new EventEmitter() as EventEmitter & {
      stdin: PassThrough;
      stderr: PassThrough;
      kill: (sig?: string) => void;
      pid: number;
    };
    child.stdin = new PassThrough();
    child.stderr = new PassThrough();
    child.pid = 5151;
    child.stdin.on('data', (chunk: Buffer) => writtenChunks.push(Buffer.from(chunk)));
    child.kill = () => {
      child.emit('close', 0);
    };
    activeChild = child;
    return child;
  }) as unknown as typeof import('node:child_process').spawn;

  const player = new XiaoaiLivePcmPlayer({
    channelId: 'xiaoai-lx06',
    target: makeDummyTarget(),
    spawnImpl,
    sshRunner: async () => ({ stdout: '', stderr: '', code: 0 }),
  });

  // Small 2B + 100B chunks stay in prebuffer until >= 6720B (140ms) or finishTurn()
  player.writePcm(Buffer.alloc(2, 1));
  player.writePcm(Buffer.alloc(100, 2));
  assert.equal(writtenChunks.length, 0);

  // Pushing >= 6720B flushes all accumulated prebuffer chunks in one contiguous write
  player.writePcm(Buffer.alloc(6700, 3));
  await until(() => writtenChunks.length === 1);
  assert.equal(Buffer.concat(writtenChunks).length, 6802);

  // Subsequent chunks write directly without extra prebuffering; finishTurn flushes any short turn
  player.writePcm(Buffer.alloc(200, 4));
  await until(() => Buffer.concat(writtenChunks).length === 7002);
  const finishPromise = player.finishTurn();
  activeChild.stdin.once('finish', () => activeChild.emit('close', 0));
  await finishPromise;
  assert.equal(player.isPlaying(), false);

  // Short turn smaller than 140ms flushes cleanly on finishTurn()
  writtenChunks.length = 0;
  player.writePcm(Buffer.alloc(64, 9));
  assert.equal(writtenChunks.length, 0);
  const shortFinish = player.finishTurn();
  activeChild.stdin.once('finish', () => activeChild.emit('close', 0));
  await shortFinish;
  assert.equal(Buffer.concat(writtenChunks).length, 64);

  player.close();
});

test('XiaoaiLiveCallController resolves barge_in vs turnComplete race cleanly without deadlock, protects noisy-room counter, and filters silence markers', async () => {
  // 1. In-flight async barge_in verification finishes AFTER turnComplete -> transitions to listening_idle and arms idle timeout
  const s1 = new MockLiveCallSession();
  const p1 = new MockLivePlayer();
  const ended1: string[] = [];
  const transcripts1: Array<{ userText: string; assistantText: string }> = [];
  let resolveAsyncVerify!: (val: { matched: boolean; score: number; threshold: number; reason?: string }) => void;

  const c1 = new XiaoaiLiveCallController({
    channel: makeDummyChannel(),
    target: makeDummyTarget(),
    session: s1,
    player: p1,
    speakerGate: {
      isActive: () => true,
      verifyUtterance: () => ({ matched: false, score: 0.2, threshold: 0.38, reason: 'below_threshold' }),
      verifyUtteranceAsync: () => new Promise((resolve) => {
        resolveAsyncVerify = resolve;
      }),
    },
    speechRmsThreshold: 0.05,
    verifyBufferMs: 80,
    idleHangupTimeoutMs: 120,
    initialWaitTimeoutMs: 2_000,
    noisyRoomRejectLimit: 2,
    noisyRoomGraceMs: 40,
    onRunCommand: async () => ({ ok: true, result: 'ok' }),
    onTurnTranscript: (ev) => {
      transcripts1.push({ userText: ev.userText, assistantText: ev.assistantText });
    },
    onEnded: (r) => ended1.push(r),
  });

  c1.seedInitialTurn({ initialText: '测试一轮' });
  s1.handlers.onAudioChunk?.(Buffer.alloc(2400, 1));
  assert.equal(c1.getState(), 'model_responding');

  // Trigger in-flight async barge_in verification during playback
  for (let i = 0; i < 3; i++) {
    c1.pushFrame(makeSamples(0.3, 640), { refRms: 0.01 });
  }
  assert.equal(c1.getState(), 'verifying_speech');

  // Now turn completes while async barge_in check is still pending
  s1.handlers.onInputTranscription?.('我也不换其他表');
  s1.handlers.onOutputTranscription?.('<no speech>{pause}');
  s1.handlers.onTurnComplete?.();
  await delay(15);
  assert.equal(p1.isPlaying(), false);
  // Proactive silence marker turn must NOT be recorded
  assert.equal(transcripts1.length, 0);

  // Now async barge_in verification settles with failure -> must restore to listening_idle (not model_responding) and idle timeout must fire
  resolveAsyncVerify({ matched: false, score: 0.21, threshold: 0.38, reason: 'below_threshold' });
  await until(() => c1.getState() === 'listening_idle', 500);
  await until(() => ended1.length === 1, 500);
  assert.equal(ended1[0], 'idle_timeout');

  // 2. Stale buffering (!verifyInFlight) barge_in aborted when turnComplete arrives + barge_in rejects don't pre-trip noisy-room breaker
  const s2 = new MockLiveCallSession();
  const p2 = new MockLivePlayer();
  const ended2: string[] = [];
  const c2 = new XiaoaiLiveCallController({
    channel: makeDummyChannel(),
    target: makeDummyTarget(),
    session: s2,
    player: p2,
    speakerGate: {
      isActive: () => true,
      verifyUtterance: () => ({ matched: false, score: 0.22, threshold: 0.38, reason: 'below_threshold' }),
    },
    speechRmsThreshold: 0.05,
    verifyBufferMs: 200, // 3200 samples so 640-sample push stays buffering (!verifyInFlight)
    idleHangupTimeoutMs: 400,
    initialWaitTimeoutMs: 2_000,
    noisyRoomRejectLimit: 2,
    noisyRoomGraceMs: 40,
    onRunCommand: async () => ({ ok: true, result: 'ok' }),
    onEnded: (r) => ended2.push(r),
  });

  c2.seedInitialTurn({ initialText: '再测一轮' });
  s2.handlers.onAudioChunk?.(Buffer.alloc(2400, 1));
  // Complete 1 sync barge_in rejection -> must NOT increment idle consecutiveRejects
  for (let i = 0; i < 6; i++) {
    c2.pushFrame(makeSamples(0.3, 640), { refRms: 0.01 });
  }
  await until(() => c2.getState() === 'model_responding');

  // Start another partial barge_in buffer (stays !verifyInFlight), then turnComplete fires
  c2.pushFrame(makeSamples(0.3, 640), { refRms: 0.01 });
  assert.equal(c2.getState(), 'verifying_speech');
  s2.handlers.onTurnComplete?.();
  await until(() => c2.getState() === 'listening_idle', 500);

  // Single idle rejection must NOT trip noisyRoomRejectLimit=2 (if barge_in hadn't been isolated, 1 idle reject would shrink to 40ms)
  for (let i = 0; i < 6; i++) {
    c2.pushFrame(makeSamples(0.3, 640));
  }
  await until(() => c2.getState() === 'listening_idle');
  await delay(90);
  assert.equal(ended2.length, 0, 'Prior barge_in rejects must not lower threshold to trip noisy-room breaker on 1st idle reject');
  c2.close('test_done');
});

test('XiaoaiLiveCallController progressively extends borderline 500ms idle speech to ~950ms, merges toolCall transcripts, and allows 0.38 default barge-in', async () => {
  // 1. Progressive 500ms -> 950ms extension on borderline score (0.21 -> 0.42 on longer window)
  const s1 = new MockLiveCallSession();
  const p1 = new MockLivePlayer();
  const callLengths: number[] = [];

  const c1 = new XiaoaiLiveCallController({
    channel: makeDummyChannel(),
    target: makeDummyTarget(),
    session: s1,
    player: p1,
    speakerGate: {
      isActive: () => true,
      verifyUtterance: (params) => {
        callLengths.push(params.samples.length);
        const pass = params.samples.length >= 14_000;
        return {
          matched: pass,
          score: pass ? 0.42 : 0.21,
          threshold: 0.38,
          reason: pass ? undefined : 'below_threshold',
          ...(pass ? { speaker: { id: 'owner-1', name: '主人', role: 'owner' as const, score: 0.42 } } : {}),
        };
      },
    },
    speechRmsThreshold: 0.05,
    verifyBufferMs: 500, // 8000 samples -> verifyExtendedSamples = 15200
    initialWaitTimeoutMs: 2_000,
    idleHangupTimeoutMs: 2_000,
    onRunCommand: async () => ({ ok: true, result: 'ok' }),
  });

  c1.seedInitialTurn();
  // Push 500ms (5 x 1600) -> borderline 0.21 triggers extension without dropping audio or streaming prematurely
  for (let i = 0; i < 5; i++) {
    c1.pushFrame(makeSamples(0.25, 1600));
  }
  await until(() => callLengths.length === 1);
  assert.equal(c1.getState(), 'verifying_speech');
  assert.equal(s1.activityStarts, 0);

  // Push another 450ms (5 x 1600 -> 16000 >= 15200) -> second check passes with full accumulated utterance
  for (let i = 0; i < 5; i++) {
    c1.pushFrame(makeSamples(0.25, 1600));
  }
  await until(() => c1.getState() === 'streaming_user', 500);
  assert.equal(callLengths.length, 2);
  assert.ok(callLengths[1]! >= 15_200, `Expected extended verify length >= 15200, got ${callLengths[1]}`);
  assert.equal(s1.activityStarts, 1);
  assert.ok(Buffer.concat(s1.audioPackets).length >= 15_200 * 2, 'Entire accumulated utterance must be sent without head clipping');
  c1.close('test_done');

  // 2. handleTurnComplete during inFlightToolCalls stays in model_responding and merges transcript into one turn + default 0.34 barge-in accepts 0.38
  const s2 = new MockLiveCallSession();
  const p2 = new MockLivePlayer();
  const transcripts2: Array<{ userText: string; assistantText: string }> = [];
  let resolveTool!: (val: { ok: boolean; result: string }) => void;

  const c2 = new XiaoaiLiveCallController({
    channel: makeDummyChannel(),
    target: makeDummyTarget(),
    session: s2,
    player: p2,
    speakerGate: {
      isActive: () => true,
      verifyUtterance: () => ({
        matched: true,
        score: 0.38,
        threshold: 0.38,
        speaker: { id: 'owner-1', name: '主人', role: 'owner' as const, score: 0.38 },
      }),
    },
    speechRmsThreshold: 0.05,
    verifyBufferMs: 80,
    initialWaitTimeoutMs: 2_000,
    idleHangupTimeoutMs: 2_000,
    onRunCommand: () => new Promise((resolve) => {
      resolveTool = resolve;
    }),
    onTurnTranscript: (ev) => {
      transcripts2.push({ userText: ev.userText, assistantText: ev.assistantText });
    },
  });

  c2.seedInitialTurn({ initialText: '把小鱼缸的灯关掉' });
  assert.equal(c2.getState(), 'model_responding');

  // Model issues tool call and signals turnComplete while tool is still running
  s2.handlers.onToolCall?.([{ id: 'tool-1', name: 'run_friday_command', args: { command: '关掉小鱼缸灯' } }]);
  s2.handlers.onTurnComplete?.();
  await delay(20);
  assert.equal(c2.getState(), 'model_responding', 'Must stay in model_responding while tool call is in-flight');
  assert.equal(transcripts2.length, 0, 'Must defer transcript flush until post-tool response finishes');

  // Tool finishes -> model speaks confirmation -> turnComplete flushes ONE combined turn
  resolveTool({ ok: true, result: '已关闭客厅小鱼缸灯' });
  await until(() => s2.toolResponses.length === 1);
  s2.handlers.onOutputTranscription?.('好的，已经为您把小鱼缸的灯关掉了。');
  s2.handlers.onAudioChunk?.(Buffer.alloc(3200, 2));
  s2.handlers.onTurnComplete?.();
  await until(() => c2.getState() === 'listening_idle', 500);
  assert.equal(transcripts2.length, 1);
  assert.equal(transcripts2[0]!.userText, '把小鱼缸的灯关掉');
  assert.equal(transcripts2[0]!.assistantText, '好的，已经为您把小鱼缸的灯关掉了。');

  // Default bargeInMinThreshold=0.34 accepts owner voiceprint at score=0.38 during playback
  s2.handlers.onAudioChunk?.(Buffer.alloc(3200, 3));
  assert.equal(p2.isPlaying(), true);
  for (let i = 0; i < 3; i++) {
    c2.pushFrame(makeSamples(0.3, 640), { refRms: 0.01 });
  }
  await until(() => p2.interruptCount === 1 && c2.getState() === 'streaming_user', 500);
  assert.equal(s2.activityStarts, 1);
  c2.close('test_done');
});

test('XiaoaiLiveCallController filters <no speech detected>/ZWSP, recovers from 1st proactiveAudio silence timeout without fake transcript, and skips barge-in during pendingEndCall', async () => {
  // 1. <no speech detected>, zero-width spaces, and empty audio-less turns are discarded;
  //    1st response timeout recovers to listening_idle, 2nd consecutive timeout closes cleanly without fake transcript.
  const s1 = new MockLiveCallSession();
  const p1 = new MockLivePlayer();
  const ended1: string[] = [];
  const transcripts1: Array<{ userText: string; assistantText: string }> = [];
  const logs1: string[] = [];

  const c1 = new XiaoaiLiveCallController({
    channel: makeDummyChannel(),
    target: makeDummyTarget(),
    session: s1,
    player: p1,
    speechRmsThreshold: 0.05,
    responseTimeoutMs: 70,
    idleHangupTimeoutMs: 1_500,
    initialWaitTimeoutMs: 1_500,
    endSilenceMs: 40,
    onRunCommand: async () => ({ ok: true, result: 'ok' }),
    onTurnTranscript: (ev) => {
      transcripts1.push({ userText: ev.userText, assistantText: ev.assistantText });
    },
    onEnded: (r) => ended1.push(r),
    onLog: (m) => logs1.push(m),
  });

  // Silence marker <no speech detected>
  c1.seedInitialTurn({ initialText: '我弹弹' });
  s1.handlers.onOutputTranscription?.('<no speech detected>');
  s1.handlers.onTurnComplete?.();
  await until(() => c1.getState() === 'listening_idle');
  assert.equal(transcripts1.length, 0);

  // Zero-width space only reply
  c1.pushFrame(makeSamples(0.25, 640));
  c1.pushFrame(makeSamples(0, 800));
  await until(() => c1.getState() === 'model_responding');
  s1.handlers.onInputTranscription?.('展示一手');
  s1.handlers.onOutputTranscription?.('\u200B\uFEFF');
  s1.handlers.onTurnComplete?.();
  await until(() => c1.getState() === 'listening_idle');
  assert.equal(transcripts1.length, 0);

  // First response timeout (proactiveAudio stayed silent) -> recovers to listening_idle
  c1.pushFrame(makeSamples(0.25, 640));
  c1.pushFrame(makeSamples(0, 800));
  await until(() => c1.getState() === 'model_responding');
  s1.handlers.onInputTranscription?.('电视对白噪音');
  await until(() => c1.getState() === 'listening_idle', 500);
  assert.equal(ended1.length, 0);
  assert.equal(transcripts1.length, 0);
  assert.equal(logs1.some((l) => l.includes('模型本轮静默未回复')), true);

  // Second consecutive response timeout -> closes cleanly with response_timeout, still no fake transcript
  c1.pushFrame(makeSamples(0.25, 640));
  c1.pushFrame(makeSamples(0, 800));
  await until(() => c1.getState() === 'model_responding');
  s1.handlers.onInputTranscription?.('还是噪音');
  await until(() => ended1.length === 1, 500);
  assert.equal(ended1[0], 'response_timeout');
  assert.equal(transcripts1.length, 0);

  // 2. Barge-in speaker verification is skipped while pendingEndCall is true
  const s2 = new MockLiveCallSession();
  const p2 = new MockLivePlayer();
  let verifyCount = 0;
  const c2 = new XiaoaiLiveCallController({
    channel: makeDummyChannel(),
    target: makeDummyTarget(),
    session: s2,
    player: p2,
    speakerGate: {
      isActive: () => true,
      verifyUtterance: () => {
        verifyCount++;
        return { matched: false, score: 0.1, threshold: 0.38, reason: 'below_threshold' };
      },
    },
    speechRmsThreshold: 0.05,
    verifyBufferMs: 80,
    onRunCommand: async () => ({ ok: true, result: 'ok' }),
  });

  c2.seedInitialTurn({ initialText: '推一下' });
  s2.handlers.onInputTranscription?.('推一下。');
  s2.handlers.onAudioChunk?.(Buffer.alloc(3200, 2));
  assert.equal(p2.isPlaying(), true);
  for (let i = 0; i < 4; i++) {
    c2.pushFrame(makeSamples(0.3, 640), { refRms: 0.02 });
  }
  await delay(25);
  assert.equal(verifyCount, 0, 'Barge-in verification must be skipped while pendingEndCall is true');
  c2.close('test_done');
});

test('createGeminiLiveCallSession captures non-empty WebSocket handshake failure details', async () => {
  let wsInstance!: LiveAsrWebSocketLike & {
    triggerError: (ev: unknown) => void;
    triggerClose: (code?: number, reason?: string) => void;
  };
  const errors: string[] = [];
  const session = createGeminiLiveCallSession({
    apiKey: 'secret-live-key',
    systemPrompt: '你是星期五',
    webSocketFactory: () => {
      const listeners = new Map<string, Array<(ev: unknown) => void>>();
      wsInstance = {
        readyState: 0,
        send: () => {},
        close: () => {},
        addEventListener: (type, cb) => {
          const list = listeners.get(type) ?? [];
          list.push(cb);
          listeners.set(type, list);
        },
        triggerError: (ev) => {
          for (const cb of listeners.get('error') ?? []) cb(ev);
        },
        triggerClose: (code = 1006, reason = '') => {
          for (const cb of listeners.get('close') ?? []) cb({ code, reason });
        },
      };
      return wsInstance;
    },
  });
  session.setHandlers({ onError: (m) => errors.push(m) });
  // Node native WebSocket error event often has empty message `""`
  wsInstance.triggerError({ type: 'error', message: '' });
  wsInstance.triggerClose(1006, '');
  assert.equal(await session.waitUntilReady(500), false);
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /WebSocket error/);
  assert.match(session.getFailureReason?.() ?? '', /WebSocket error/);
});

test('XiaoaiLiveCallController handles trailing-punctuation silence, initialText silence, and SILENT music-start tool call', async () => {
  // 1. Trailing punctuation ("大千世界，闭嘴。") still extracts "闭嘴" as latestClause and ends immediately
  const s1 = new MockLiveCallSession();
  const p1 = new MockLivePlayer();
  const ended1: string[] = [];
  const c1 = new XiaoaiLiveCallController({
    channel: makeDummyChannel(),
    target: makeDummyTarget(),
    session: s1,
    player: p1,
    onRunCommand: async () => ({ ok: true, result: 'ok' }),
    onEnded: (r) => ended1.push(r),
  });
  c1.seedInitialTurn({ initialText: '播放音乐' });
  s1.handlers.onAudioChunk?.(Buffer.alloc(1600, 3));
  s1.handlers.onInputTranscription?.('大千世界，闭嘴。');
  await until(() => ended1.length === 1);
  assert.equal(ended1[0], 'silence_command');
  assert.equal(p1.interruptCount, 1);

  // 2. initialText silence closes immediately without sending text to Gemini Live
  const s2 = new MockLiveCallSession();
  const p2 = new MockLivePlayer();
  const ended2: string[] = [];
  const c2 = new XiaoaiLiveCallController({
    channel: makeDummyChannel(),
    target: makeDummyTarget(),
    session: s2,
    player: p2,
    onRunCommand: async () => ({ ok: true, result: 'ok' }),
    onEnded: (r) => ended2.push(r),
  });
  c2.seedInitialTurn({ initialText: '闭嘴！' });
  await until(() => ended2.length === 1);
  assert.equal(ended2[0], 'silence_command');
  assert.equal(s2.clientTexts.length, 0);

  // 3. silentEndCall tool response uses SILENT scheduling, interrupts player, and closes immediately
  const s3 = new MockLiveCallSession();
  const p3 = new MockLivePlayer();
  const ended3: string[] = [];
  const c3 = new XiaoaiLiveCallController({
    channel: makeDummyChannel(),
    target: makeDummyTarget(),
    session: s3,
    player: p3,
    onRunCommand: async () => ({
      ok: true,
      result: '已静默执行，音乐正在播放',
      endCall: true,
      silentEndCall: true,
      persisted: true,
    }),
    onEnded: (r) => ended3.push(r),
  });
  c3.seedInitialTurn({ initialText: '播放一首许嵩的歌' });
  s3.handlers.onToolCall?.([
    { id: 'fc-music', name: 'run_friday_command', args: { command: '播放一首许嵩的歌' } },
  ]);
  await until(() => ended3.length === 1);
  assert.equal(ended3[0], 'model_end_call');
  assert.equal(s3.toolResponses[0]?.[0]?.scheduling, 'SILENT');
  assert.equal(p3.interruptCount, 1);
});

test('XiaoaiChannelAdapter Live call pauses music on wake and stops music + hardware on silence_command without re-arming capture', async () => {
  const home = await mkdtemp(join(tmpdir(), 'friday-live-silence-'));
  const realHome = await realpath(home);
  const sshCalls: string[] = [];
  const fastpathTexts: string[] = [];
  let audioStream: PassThrough | undefined;
  const createdSessions: MockLiveCallSession[] = [];

  const pluginDir = join(realHome, 'plugins', 'music');
  await mkdir(pluginDir, { recursive: true });
  await writeFile(join(pluginDir, 'plugin.json'), JSON.stringify({
    name: 'music',
    version: '1.0.0',
    description: 'Test music plugin',
    enabled: true,
    runtime: 'in-process',
    voiceFastpath: true,
    entry: 'index.mjs',
    actions: [],
  }));
  await writeFile(join(pluginDir, 'index.mjs'), `
    export async function handleVoiceFastpath(req) {
      const t = String(req?.text || '');
      if (t === '暂停音乐') {
        return { handled: true, ok: true, plugin: 'music', action: 'pause', speech: '已暂停播放' };
      }
      if (t === '停止播放') {
        return { handled: true, ok: true, plugin: 'music', action: 'stop', speech: '已停止播放' };
      }
      return { handled: false };
    }
  `);
  await writeFile(join(pluginDir, 'playback-state.json'), JSON.stringify({
    status: 'playing',
    playEpoch: 7,
  }));

  const coordinator = new Coordinator(realHome, offlineFactory(15));
  await coordinator.ready();
  const origRunFastpath = (coordinator.im as unknown as { ctx: { runVoiceFastpath: (req: { text: string; allowedPlugins?: readonly string[] }) => Promise<unknown> } }).ctx.runVoiceFastpath;
  (coordinator.im as unknown as { ctx: { runVoiceFastpath: (req: { text: string; allowedPlugins?: readonly string[] }) => Promise<unknown> } }).ctx.runVoiceFastpath = async (req) => {
    fastpathTexts.push(req.text);
    return origRunFastpath(req);
  };

  try {
    coordinator.im.xiaoaiDeps = {
      sshRunner: async (_target, cmd) => {
        sshCalls.push(cmd);
        return { stdout: '{"code":0}', stderr: '', code: 0 };
      },
      kwsCooldownMs: 15,
      kwsProbeDurationMs: 25,
      kwsChimeDiscardMs: 15,
      kwsEndSilenceMs: 40,
      kwsMaxWaitSpeechMs: 250,
      liveCallTimeouts: {
        initialWaitTimeoutMs: 4_000,
        idleHangupTimeoutMs: 200,
        endSilenceMs: 40,
        verifyBufferMs: 60,
      },
      liveCallSessionFactory: (params) => {
        assert.equal(params.voiceName, 'zh-cn-techagent-1');
        assert.match(params.systemPrompt, /绝对诚实铁律/);
        assert.match(params.systemPrompt, /摄像头物理遮挡/);
        assert.match(params.systemPrompt, /run_friday_command/);
        const s = new MockLiveCallSession();
        createdSessions.push(s);
        return s;
      },
      livePlayerFactory: () => new MockLivePlayer(),
      kwsStreamFactory: () => {
        audioStream = new PassThrough();
        return { stdout: audioStream, kill: () => audioStream?.end(), onClose: () => {} };
      },
      kwsSpotterFactory: () => {
        const state = { peak: 0 };
        return {
          createStream: () => ({ state }),
          acceptWaveform: (_s, samples) => {
            for (const v of samples) {
              const abs = Math.abs(v);
              if (abs > state.peak) state.peak = abs;
            }
          },
          isReady: () => state.peak >= 0.65,
          decode: () => {},
          getResult: () => (state.peak >= 0.65 ? '你好星期五' : ''),
          reset: () => { state.peak = 0; },
        };
      },
      kwsRecognizerFactory: () => ({ transcribe: async () => '' }),
    };

    coordinator.im.saveChannel({
      id: 'xiaoai-lx06',
      platform: 'xiaoai',
      name: '小爱静音测试',
      apiBase: 'ssh://lx06=root@192.0.2.104?prefix=星期五,Friday',
      pollIntervalMs: 50,
      notifyAll: false,
    });

    await until(() => Boolean(audioStream));
    audioStream!.write(encodeFloatToPcm16(makeSamples(0.75, 16)));
    audioStream!.write(encodeFloatToPcm16(makeSamples(0.15, 480)));
    await until(() => createdSessions.length === 1 && fastpathTexts.includes('暂停音乐'));

    // User yells "闭嘴闭嘴" mid-call -> stops music plugin, runs SSH_PAUSE_COMMAND, shuts LED off
    createdSessions[0]!.handlers.onInputTranscription?.('闭嘴闭嘴');
    await until(() => createdSessions[0]!.closed);
    await until(() => fastpathTexts.includes('停止播放') && sshCalls.includes(SSH_PAUSE_COMMAND));
    assert.equal(sshCalls.some((c) => c.includes('/bin/shut_led 1')), true);
  } finally {
    await coordinator.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('formatRouterLocalTime, buildVoiceTurnHint, and agent prompts include time truth, XiaoAI truth, and loop/hygiene guards', async () => {
  const formatted = formatRouterLocalTime(new Date(2026, 11, 7, 11, 23, 45).getTime());
  assert.match(formatted, /^2026-12-07 11:23:45 \(周. 上午, UTC[+-]\d{2}:\d{2}\)$/);

  const home = await mkdtemp(join(await realpath(tmpdir()), 'friday-prompt-truth-'));
  try {
    const voiceHint = buildVoiceTurnHint(home, 'xiaoai');
    assert.match(voiceHint.voiceModeConstraint ?? '', /严禁照念 greetedToday/);

    const routerPrompts = buildAgentSystemPrompts({ home, role: 'router', native: true });
    assert.match(routerPrompts.systemPrompt, /CHAT\.localTime/);
    assert.match(routerPrompts.systemPrompt, /8-mic array over host SSH/);
    assert.match(routerPrompts.systemPrompt, /ptz->snapshot->analyze\) at 3–4 attempts/);
    assert.match(routerPrompts.systemPrompt, /NEVER claim you queued background work/);

    const workerPrompts = buildAgentSystemPrompts({ home, role: 'worker', native: true, profile: 'coding' });
    assert.match(workerPrompts.systemPrompt, /git status --short/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('XiaoaiLiveCallController allows idle off-wake-DOA owner speech and rescues borderline idle voiceprint via denoiser', async () => {
  const session = new MockLiveCallSession();
  const player = new MockLivePlayer();
  const logs: string[] = [];
  let verifyCalls = 0;
  let denoiseCalls = 0;

  const controller = new XiaoaiLiveCallController({
    channel: makeDummyChannel(),
    target: makeDummyTarget(),
    session,
    player,
    wakeDoa: 349,
    lockedAzimuthToleranceDeg: 60,
    speechRmsThreshold: 0.05,
    verifyBufferMs: 100,
    endSilenceMs: 40,
    responseTimeoutMs: 70,
    initialWaitTimeoutMs: 1_500,
    idleHangupTimeoutMs: 1_500,
    denoiserManager: {
      isModelReady: () => true,
      denoiseAsync: async (samples) => {
        denoiseCalls++;
        const out = new Float32Array(samples.length);
        out.set(samples);
        if (out.length > 0) out[0] = 0.777;
        return out;
      },
    },
    speakerGate: {
      isActive: () => true,
      verifyUtterance: ({ samples }) => {
        verifyCalls++;
        const isDenoised = Math.abs((samples[0] ?? 0) - 0.777) < 0.001;
        return isDenoised
          ? { matched: true, score: 0.42, threshold: 0.38, speaker: { id: 'owner-1', name: '主人', role: 'owner', score: 0.42 } }
          : { matched: false, score: 0.18, threshold: 0.38 };
      },
    },
    onRunCommand: async () => ({ ok: true, result: 'ok' }),
    onLog: (m) => logs.push(m),
  });

  controller.seedInitialTurn();
  assert.equal(controller.getState(), 'listening_idle');

  // Even though dominantAzimuthDeg=100 differs from wakeDoa=349 by 111° (>60°),
  // idle listening must NOT drop it, and GTCRN denoiser rescues raw score=0.18 -> 0.42!
  for (let i = 0; i < 3; i++) {
    controller.pushFrame(makeSamples(0.25, 640), { dominantAzimuthDeg: 100 });
  }
  await until(() => controller.getState() === 'streaming_user', 500);
  assert.equal(verifyCalls, 2);
  assert.equal(denoiseCalls, 1);
  assert.equal(session.activityStarts, 1);

  // Trigger response timeout diagnostic log including inTx= and sentMs=
  controller.pushFrame(makeSamples(0, 800));
  await until(() => controller.getState() === 'model_responding', 500);
  session.handlers.onInputTranscription?.('现在几点了');
  await until(() => logs.some((l) => l.includes('模型本轮静默未回复') && l.includes('inTx="现在几点了"') && l.includes('sentMs=')), 500);
  controller.close('test_done');
});
