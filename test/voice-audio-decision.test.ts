import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  evaluateVoiceTurnDecision,
  GEMINI_DECISION_MODEL,
  resolveVoiceAudioDecisionMode,
  type VoiceTurnDecisionInput,
  type VoiceTurnDecisionResult,
} from '../src/decision.js';
import {
  createXiaoaiAudioDecisionGate,
  interpretVoiceTurnDecision,
  type VoiceAudioGateRequest,
  type XiaoaiAudioDecisionGate,
} from '../src/xiaoai/audio-decision.js';
import {
  AUDIO_STREAM_MAGIC_8CH_S16,
  LX06_HEX_MIC_COORDS,
  OnlineHexBeamformer,
} from '../src/xiaoai/audio-frontend.js';
import {
  extractWhisperLogMel8s,
  TURN_DETECTOR_N_FRAMES,
  TURN_DETECTOR_N_MELS,
  XiaoaiTurnDetectorManager,
} from '../src/xiaoai/turn-detector.js';
import {
  XiaoaiKwsMonitor,
  type XiaoaiKwsSpotter,
  type XiaoaiKwsStreamHandle,
} from '../src/xiaoai/kws-monitor.js';
import {
  XiaoaiLiveCallController,
  type XiaoaiLiveCallSessionEvents,
  type XiaoaiLiveCallSessionLike,
} from '../src/xiaoai/live-call.js';
import type { XiaoaiLivePcmPlayerLike } from '../src/xiaoai/live-player.js';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function until(fn: () => boolean, timeoutMs = 3_000, stepMs = 10): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await delay(stepMs);
  }
  assert.fail(`Condition not met within ${timeoutMs}ms`);
}

function makeTone(amplitude: number, sampleCount: number): Float32Array {
  const out = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    out[i] = amplitude * Math.sin((2 * Math.PI * 300 * i) / 16_000);
  }
  return out;
}

function encodePcm16(samples: Float32Array): Buffer {
  const buf = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const val = Math.max(-32768, Math.min(32767, Math.round((samples[i] ?? 0) * 32767)));
    buf.writeInt16LE(val, i * 2);
  }
  return buf;
}

function makeDummyChannel() {
  return {
    id: 'xiaoai-lx06',
    platform: 'xiaoai' as const,
    name: '小爱音箱Pro',
    enabled: true,
    notifyAll: false,
    apiBase: 'ssh://lx06=root@192.0.2.104?kws=1&prefix=星期五,Friday',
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

class MockLiveCallSession implements XiaoaiLiveCallSessionLike {
  handlers: XiaoaiLiveCallSessionEvents = {};
  closed = false;
  activityStarts = 0;
  activityEnds = 0;
  audioPackets: Buffer[] = [];
  clientTexts: Array<{ text: string; turnComplete: boolean }> = [];

  async waitUntilReady(): Promise<boolean> {
    return true;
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

  sendToolResponse(): void {}

  close(): void {
    this.closed = true;
  }
}

class MockLivePlayer implements XiaoaiLivePcmPlayerLike {
  interruptCount = 0;
  playing = false;
  closed = false;

  writePcm(): void {
    if (!this.closed) this.playing = true;
  }

  async finishTurn(): Promise<void> {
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

function makeMockAudioGate(
  handler: (req: VoiceAudioGateRequest) => Promise<VoiceTurnDecisionResult> | VoiceTurnDecisionResult,
  mode: 'active' | 'shadow' | 'off' = 'active',
): { gate: XiaoaiAudioDecisionGate; requests: VoiceAudioGateRequest[] } {
  const requests: VoiceAudioGateRequest[] = [];
  const gate: XiaoaiAudioDecisionGate = {
    getMode: () => mode,
    isEnabled: () => mode !== 'off',
    evaluate: async (req) => {
      requests.push(req);
      const res = await handler(req);
      return interpretVoiceTurnDecision(mode, req, res);
    },
  };
  return { gate, requests };
}

test('resolveVoiceAudioDecisionMode defaults to active and parses shadow/off cleanly', () => {
  assert.equal(resolveVoiceAudioDecisionMode(undefined), 'active');
  assert.equal(resolveVoiceAudioDecisionMode(''), 'active');
  assert.equal(resolveVoiceAudioDecisionMode('active'), 'active');
  assert.equal(resolveVoiceAudioDecisionMode('shadow'), 'shadow');
  assert.equal(resolveVoiceAudioDecisionMode('dry-run'), 'shadow');
  assert.equal(resolveVoiceAudioDecisionMode('off'), 'off');
  assert.equal(resolveVoiceAudioDecisionMode('0'), 'off');
  assert.equal(resolveVoiceAudioDecisionMode('false'), 'off');
});

test('evaluateVoiceTurnDecision sends multimodal text+audio blocks and parses calibrated answers', async () => {
  const originalFetch = globalThis.fetch;
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(
      JSON.stringify({
        answers: {
          directed_to_friday: { type: 'noul', noul: 0.91, confidence: 0.89 },
          speech_intent: { type: 'choice', choice: 'command_or_query', confidence: 0.94 },
          utterance_complete: { type: 'noul', noul: 0.22, confidence: 0.86 },
        },
        usage: { total_input_tokens: 240, total_output_tokens: 0, total_tokens: 240 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;

  try {
    const res = await evaluateVoiceTurnDecision(
      {
        stage: 'endpoint_probe',
        mode: 'live_call',
        audioWavBase64: 'UklGRg==',
        audioDurationMs: 1400,
        silenceSoFarMs: 320,
        recentTurns: [{ role: 'assistant', text: '需要帮你关掉哪盏灯？' }],
        speakerName: '主人',
        speakerRole: 'owner',
      },
      { apiKey: 'test-audio-key', baseUrl: 'https://api.example.test/v1beta' },
    );

    assert.equal(bodies.length, 1);
    assert.equal(bodies[0]!.model, GEMINI_DECISION_MODEL);
    const input = bodies[0]!.input as Array<Record<string, unknown>>;
    assert.equal(input.length, 2);
    assert.equal(input[0]!.type, 'text');
    assert.match(String(input[0]!.text), /endpoint_probe/);
    assert.match(String(input[0]!.text), /需要帮你关掉哪盏灯/);
    assert.deepEqual(input[1], { type: 'audio', data: 'UklGRg==', mime_type: 'audio/wav' });

    const questions = bodies[0]!.questions as Record<string, unknown>;
    assert.ok(questions.directed_to_friday);
    assert.ok(questions.speech_intent);
    assert.ok(questions.utterance_complete);

    assert.equal(res.source, GEMINI_DECISION_MODEL);
    assert.equal(res.directedToAssistant, true);
    assert.equal(res.directedProbability, 0.91);
    assert.equal(res.speechIntent, 'command_or_query');
    assert.equal(res.utteranceComplete, false);
    assert.equal(res.completeProbability, 0.22);
    assert.deepEqual(res.usage, { inputTokens: 240, outputTokens: 0, totalTokens: 240 });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('evaluateVoiceTurnDecision fails open on missing credentials or HTTP errors', async () => {
  const noCreds = await evaluateVoiceTurnDecision({
    stage: 'live_barge_in',
    mode: 'live_call',
    audioWavBase64: 'UklGRg==',
    audioDurationMs: 600,
  });
  assert.equal(noCreds.source, 'heuristic');
  assert.equal(noCreds.directedToAssistant, true);
  assert.equal(noCreds.attempted, false);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response('upstream error', { status: 503 })) as typeof fetch;
  try {
    const failed = await evaluateVoiceTurnDecision(
      {
        stage: 'live_idle_gate',
        mode: 'live_call',
        audioWavBase64: 'UklGRg==',
        audioDurationMs: 800,
      },
      { apiKey: 'k' },
    );
    assert.equal(failed.source, 'heuristic');
    assert.equal(failed.directedToAssistant, true);
    assert.equal(failed.attempted, true);
    assert.match(failed.fallbackReason ?? '', /503/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('interpretVoiceTurnDecision enforces thresholds, shadow isolation, and fail-open behavior', () => {
  const coughResult: VoiceTurnDecisionResult = {
    directedToAssistant: false,
    directedProbability: 0.14,
    directedConfidence: 0.91,
    speechIntent: 'backchannel_or_noise',
    intentConfidence: 0.92,
    latencyMs: 180,
    source: GEMINI_DECISION_MODEL,
    attempted: true,
  };
  const activeBarge = interpretVoiceTurnDecision('active', { stage: 'live_barge_in', mode: 'live_call' }, coughResult);
  assert.equal(activeBarge.shouldReject, true);
  assert.equal(activeBarge.effectiveAction, 'reject');

  const shadowBarge = interpretVoiceTurnDecision('shadow', { stage: 'live_barge_in', mode: 'live_call' }, coughResult);
  assert.equal(shadowBarge.shouldReject, false);
  assert.equal(shadowBarge.wouldAction, 'reject');
  assert.match(shadowBarge.summary, /shadow\(would=reject\)/);

  // Explicit stop command always passes even if directed probability is noisy
  const stopResult: VoiceTurnDecisionResult = {
    directedToAssistant: false,
    directedProbability: 0.25,
    speechIntent: 'barge_in_stop',
    intentConfidence: 0.88,
    latencyMs: 160,
    source: GEMINI_DECISION_MODEL,
    attempted: true,
  };
  const stopVerdict = interpretVoiceTurnDecision('active', { stage: 'live_barge_in', mode: 'live_call' }, stopResult);
  assert.equal(stopVerdict.shouldReject, false);

  // Heuristic fallback never rejects or alters endpointing
  const fallbackVerdict = interpretVoiceTurnDecision(
    'active',
    { stage: 'endpoint_probe', mode: 'follow_up' },
    {
      directedToAssistant: false,
      directedProbability: 0.05,
      completeProbability: 0.95,
      speechIntent: 'talking_to_others_or_self',
      latencyMs: 0,
      source: 'heuristic',
      attempted: true,
    },
  );
  assert.equal(fallbackVerdict.shouldReject, false);
  assert.equal(fallbackVerdict.endpointAction, 'default');
});

test('createXiaoaiAudioDecisionGate encodes WAV and caps trailing audio length', async () => {
  const capturedInputs: VoiceTurnDecisionInput[] = [];
  const gate = createXiaoaiAudioDecisionGate({
    getMode: () => 'active',
    evaluateDecision: async (input) => {
      capturedInputs.push(input);
      return {
        directedToAssistant: true,
        directedProbability: 0.88,
        speechIntent: 'command_or_query',
        completeProbability: 0.85,
        completeConfidence: 0.88,
        utteranceComplete: true,
        latencyMs: 120,
        source: GEMINI_DECISION_MODEL,
        attempted: true,
      };
    },
  });

  // 8 seconds of audio should be capped to 5s for endpoint_probe
  const longTone = makeTone(0.2, 16_000 * 8);
  const verdict = await gate.evaluate({
    stage: 'endpoint_probe',
    mode: 'live_call',
    samples: longTone,
    sampleRate: 16_000,
    silenceSoFarMs: 320,
  });
  assert.equal(capturedInputs.length, 1);
  assert.equal(capturedInputs[0]!.audioDurationMs, 5_000);
  const decoded = Buffer.from(capturedInputs[0]!.audioWavBase64, 'base64');
  assert.equal(decoded.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(decoded.subarray(8, 12).toString('ascii'), 'WAVE');
  assert.equal(verdict.endpointAction, 'early_end');

  // 8 seconds of audio should be capped to 2.8s for followup_gate to keep upload fast and avoid timeouts
  await gate.evaluate({
    stage: 'followup_gate',
    mode: 'follow_up',
    samples: longTone,
    sampleRate: 16_000,
  });
  assert.equal(capturedInputs.length, 2);
  assert.equal(capturedInputs[1]!.audioDurationMs, 2_800);
});

test('XiaoaiLiveCallController blocks backchannel barge-in without interrupting playback, and allows real barge-in', async () => {
  const session = new MockLiveCallSession();
  const player = new MockLivePlayer();
  const logs: string[] = [];
  let nextIntent: VoiceTurnDecisionResult = {
    directedToAssistant: false,
    directedProbability: 0.12,
    directedConfidence: 0.9,
    speechIntent: 'backchannel_or_noise',
    intentConfidence: 0.91,
    latencyMs: 90,
    source: GEMINI_DECISION_MODEL,
    attempted: true,
  };
  const { gate, requests } = makeMockAudioGate(() => nextIntent, 'active');

  const controller = new XiaoaiLiveCallController({
    channel: makeDummyChannel(),
    target: makeDummyTarget(),
    session,
    player,
    audioDecisionGate: gate,
    verifyBufferMs: 200,
    speakerGate: {
      isActive: () => true,
      verifyUtterance: () => ({
        matched: true,
        score: 0.72,
        threshold: 0.45,
        speaker: { id: 'owner', name: '主人', role: 'owner', score: 0.72 },
      }),
    },
    onRunCommand: async () => ({ ok: true, result: 'ok' }),
    onLog: (m) => logs.push(m),
  });

  try {
    // Simulate Friday actively speaking
    controller.seedInitialTurn({ initialText: '讲个长故事' });
    session.handlers.onOutputTranscription?.('从前有座山，山里有座庙');
    session.handlers.onAudioChunk?.(Buffer.alloc(1600));
    assert.equal(player.isPlaying(), true);

    // Owner coughs / says "嗯" during playback -> should NOT interrupt
    const frame = makeTone(0.25, 1600); // 100ms
    controller.pushFrame(frame, { refRms: 0.01 });
    controller.pushFrame(frame, { refRms: 0.01 });
    await until(() => requests.length === 1 && controller.getState() === 'model_responding');

    assert.equal(requests[0]!.stage, 'live_barge_in');
    assert.equal(requests[0]!.assistantSpeaking, true);
    assert.match(requests[0]!.assistantSpeakingSnippet ?? '', /山里有座庙/);
    assert.equal(player.interruptCount, 0);
    assert.equal(session.activityStarts, 0);

    // Owner actually interrupts with a stop command -> MUST interrupt and stream
    nextIntent = {
      directedToAssistant: true,
      directedProbability: 0.94,
      directedConfidence: 0.95,
      speechIntent: 'barge_in_stop',
      intentConfidence: 0.96,
      latencyMs: 80,
      source: GEMINI_DECISION_MODEL,
      attempted: true,
    };
    controller.pushFrame(frame, { refRms: 0.01 });
    controller.pushFrame(frame, { refRms: 0.01 });
    await until(() => controller.getState() === 'streaming_user');

    assert.equal(requests.length, 2);
    assert.equal(player.interruptCount, 1);
    assert.equal(session.activityStarts, 1);
  } finally {
    controller.close('test_done');
  }
});

test('XiaoaiLiveCallController rejects owner side-talk in listening_idle and preserves idle call', async () => {
  const session = new MockLiveCallSession();
  const player = new MockLivePlayer();
  let sideTalk = true;
  const { gate, requests } = makeMockAudioGate(() => (
    sideTalk
      ? {
          directedToAssistant: false,
          directedProbability: 0.11,
          directedConfidence: 0.9,
          speechIntent: 'talking_to_others_or_self',
          intentConfidence: 0.89,
          latencyMs: 95,
          source: GEMINI_DECISION_MODEL,
          attempted: true,
        }
      : {
          directedToAssistant: true,
          directedProbability: 0.92,
          directedConfidence: 0.91,
          speechIntent: 'command_or_query',
          intentConfidence: 0.93,
          latencyMs: 85,
          source: GEMINI_DECISION_MODEL,
          attempted: true,
        }
  ), 'active');

  const controller = new XiaoaiLiveCallController({
    channel: makeDummyChannel(),
    target: makeDummyTarget(),
    session,
    player,
    audioDecisionGate: gate,
    idleVerifyBufferMs: 300,
    verifyBufferMs: 200,
    speakerGate: {
      isActive: () => true,
      verifyUtterance: () => ({
        matched: true,
        score: 0.78,
        threshold: 0.45,
        speaker: { id: 'owner', name: '主人', role: 'owner', score: 0.78 },
      }),
    },
    onRunCommand: async () => ({ ok: true, result: 'ok' }),
  });

  try {
    controller.seedInitialTurn();
    assert.equal(controller.getState(), 'listening_idle');

    // Push 300ms of owner talking to spouse
    const frame = makeTone(0.2, 1600); // 100ms
    controller.pushFrame(frame);
    controller.pushFrame(frame);
    controller.pushFrame(frame);
    await until(() => requests.length === 1 && controller.getState() === 'listening_idle');

    assert.equal(requests[0]!.stage, 'live_idle_gate');
    assert.equal(session.activityStarts, 0);

    // Now owner talks to Friday -> streams cleanly
    sideTalk = false;
    controller.pushFrame(frame);
    controller.pushFrame(frame);
    controller.pushFrame(frame);
    await until(() => controller.getState() === 'streaming_user');
    assert.equal(session.activityStarts, 1);
  } finally {
    controller.close('test_done');
  }
});

test('XiaoaiLiveCallController dynamic endpointing supports both early_end and hesitation extend', async () => {
  const session = new MockLiveCallSession();
  const player = new MockLivePlayer();
  let completeProb = 0.18;
  const { gate, requests } = makeMockAudioGate((req) => {
    if (req.stage === 'endpoint_probe') {
      return {
        directedToAssistant: true,
        directedProbability: 0.93,
        speechIntent: 'command_or_query',
        utteranceComplete: completeProb >= 0.5,
        completeProbability: completeProb,
        completeConfidence: 0.9,
        latencyMs: 60,
        source: GEMINI_DECISION_MODEL,
        attempted: true,
      };
    }
    return {
      directedToAssistant: true,
      directedProbability: 0.95,
      speechIntent: 'command_or_query',
      latencyMs: 50,
      source: GEMINI_DECISION_MODEL,
      attempted: true,
    };
  }, 'active');

  const controller = new XiaoaiLiveCallController({
    channel: makeDummyChannel(),
    target: makeDummyTarget(),
    session,
    player,
    audioDecisionGate: gate,
    enableCloudEndpointProbe: true,
    endSilenceMs: 700,
    endpointProbeSilenceMs: 300,
    endpointExtendSilenceMs: 1_800,
    onRunCommand: async () => ({ ok: true, result: 'ok' }),
  });

  try {
    // Pre-verified one-breath speech enters streaming_user immediately
    controller.seedInitialTurn({ preVerifiedChunks: [makeTone(0.2, 16_000 * 0.6)] });
    assert.equal(controller.getState(), 'streaming_user');

    const silence100ms = new Float32Array(1600);
    const speech100ms = makeTone(0.2, 1600);

    // Pause 300ms -> endpoint_probe returns incomplete (0.18) -> extends silence budget to 1800ms
    controller.pushFrame(silence100ms);
    controller.pushFrame(silence100ms);
    controller.pushFrame(silence100ms);
    await until(() => requests.length === 1);
    await delay(30);

    // Push 600ms MORE silence (total 900ms > default 700ms): MUST STILL BE STREAMING (not cut off!)
    for (let i = 0; i < 6; i++) {
      controller.pushFrame(silence100ms);
    }
    assert.equal(controller.getState(), 'streaming_user');
    assert.equal(session.activityEnds, 0);

    // Owner finishes speaking, then pauses 300ms -> probe returns complete (0.91) -> early_end immediately!
    completeProb = 0.91;
    controller.pushFrame(speech100ms);
    controller.pushFrame(speech100ms);
    controller.pushFrame(silence100ms);
    controller.pushFrame(silence100ms);
    controller.pushFrame(silence100ms);
    await until(() => controller.getState() === 'model_responding');

    assert.equal(requests.length, 2);
    assert.equal(session.activityEnds, 1);
  } finally {
    controller.close('test_done');
  }
});

test('XiaoaiKwsMonitor dynamic endpointing and follow-up directed-speech gate work end-to-end', async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'friday-audio-dec-'));
  const streamOut = new PassThrough();
  const utterances: Array<{ text: string; explicitWake?: boolean }> = [];
  const cancels: Array<{ reason: string }> = [];
  let modeBehavior: 'reject_followup' | 'extend_then_early_end' = 'reject_followup';
  let probeCount = 0;

  const { gate, requests } = makeMockAudioGate((req) => {
    probeCount++;
    if (modeBehavior === 'reject_followup') {
      return {
        directedToAssistant: false,
        directedProbability: 0.12,
        directedConfidence: 0.91,
        speechIntent: 'talking_to_others_or_self',
        intentConfidence: 0.9,
        utteranceComplete: true,
        completeProbability: 0.85,
        completeConfidence: 0.88,
        latencyMs: 50,
        source: GEMINI_DECISION_MODEL,
        attempted: true,
      };
    }
    // First probe incomplete -> extend; second probe complete -> early_end
    const completeProb = probeCount === 1 ? 0.16 : 0.92;
    return {
      directedToAssistant: true,
      directedProbability: 0.94,
      speechIntent: 'command_or_query',
      utteranceComplete: completeProb >= 0.5,
      completeProbability: completeProb,
      completeConfidence: 0.9,
      latencyMs: 50,
      source: GEMINI_DECISION_MODEL,
      attempted: true,
    };
  }, 'active');

  const spotter: XiaoaiKwsSpotter = {
    createStream: () => ({}),
    acceptWaveform: () => {},
    isReady: () => false,
    decode: () => {},
    getResult: () => '',
    reset: () => {},
  };

  const monitor = new XiaoaiKwsMonitor({
    homeDir: home,
    endSilenceMs: 900,
    enableCloudEndpointProbe: true,
    endpointProbeSilenceMs: 300,
    endpointExtendSilenceMs: 2_000,
    audioDecisionGate: gate,
    streamFactory: (): XiaoaiKwsStreamHandle => ({
      stdout: streamOut,
      kill: () => streamOut.end(),
      onClose: (cb) => {
        streamOut.once('close', () => cb(0));
      },
    }),
    spotterFactory: () => spotter,
    recognizerFactory: () => ({
      transcribe: async () => '打开客厅灯',
    }),
    vadFactory: () => ({
      isSpeech: (samples) => {
        let sumSq = 0;
        for (let i = 0; i < samples.length; i++) sumSq += samples[i]! * samples[i]!;
        return Math.sqrt(sumSq / Math.max(1, samples.length)) >= 0.05;
      },
      reset: () => {},
    }),
    onUtterance: (ev) => {
      utterances.push({ text: ev.text, explicitWake: ev.explicitWake });
    },
    onTranscribing: () => {},
    sshRunner: async () => ({ stdout: '', stderr: '', code: 0 }),
    onCaptureCancel: (ev) => {
      cancels.push({ reason: ev.reason });
    },
  });

  try {
    const channel = makeDummyChannel();
    monitor.sync([channel]);
    await delay(40);

    // 1. Follow-up capture: owner speaks side chatter -> audio gate rejects & re-arms follow-up without calling onUtterance!
    const entered = monitor.enterFollowUpCapture(channel.id, 'lx06', {
      waitMs: 5_000,
      discardMs: 0,
      endSilenceMs: 900,
    });
    assert.equal(entered, true);

    const speech200ms = encodePcm16(makeTone(0.25, 3200));
    const silence100ms = encodePcm16(new Float32Array(1600));
    streamOut.write(speech200ms);
    streamOut.write(speech200ms);
    streamOut.write(silence100ms);
    streamOut.write(silence100ms);
    streamOut.write(silence100ms);

    await until(() => requests.length === 1);
    await delay(50);

    assert.equal(utterances.length, 0);
    assert.equal(cancels.length, 0); // Re-armed remaining follow-up window instead of cancelling!
    assert.equal(monitor.getStatus(channel.id, 'lx06').workers[0]!.mode, 'capturing');

    // 2. Now user actually speaks with a hesitation pause, then completes -> extend then early_end!
    modeBehavior = 'extend_then_early_end';
    probeCount = 0;
    streamOut.write(speech200ms);
    streamOut.write(speech200ms);
    // Pause 300ms -> probe #1 returns incomplete (0.16) -> extend to 2000ms
    streamOut.write(silence100ms);
    streamOut.write(silence100ms);
    streamOut.write(silence100ms);
    await until(() => probeCount === 1);
    await delay(30);

    // Push 800ms more silence (total 1100ms > 900ms) -> MUST NOT have cut off yet!
    for (let i = 0; i < 8; i++) {
      streamOut.write(silence100ms);
    }
    await delay(30);
    assert.equal(utterances.length, 0);

    // Resume speaking and pause 300ms -> probe #2 returns complete (0.92) -> early_end emits utterance!
    streamOut.write(speech200ms);
    streamOut.write(silence100ms);
    streamOut.write(silence100ms);
    streamOut.write(silence100ms);
    await until(() => utterances.length === 1);
    assert.equal(utterances[0]!.text, '打开客厅灯');
  } finally {
    monitor.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('XiaoaiLiveCallController discards stale early_end probe if user resumes speaking while probe is in flight', async () => {
  const session = new MockLiveCallSession();
  const player = new MockLivePlayer();
  let resolveProbe!: (res: VoiceTurnDecisionResult) => void;
  const { gate, requests } = makeMockAudioGate(() => new Promise<VoiceTurnDecisionResult>((resolve) => {
    resolveProbe = resolve;
  }), 'active');

  const controller = new XiaoaiLiveCallController({
    channel: makeDummyChannel(),
    target: makeDummyTarget(),
    session,
    player,
    audioDecisionGate: gate,
    enableCloudEndpointProbe: true,
    endSilenceMs: 700,
    endpointProbeSilenceMs: 300,
    onRunCommand: async () => ({ ok: true, result: 'ok' }),
  });

  try {
    controller.seedInitialTurn({ preVerifiedChunks: [makeTone(0.2, 16_000 * 0.5)] });
    const silence100ms = new Float32Array(1600);
    const speech100ms = makeTone(0.2, 1600);

    // Pause 300ms -> triggers in-flight probe
    controller.pushFrame(silence100ms);
    controller.pushFrame(silence100ms);
    controller.pushFrame(silence100ms);
    await until(() => requests.length === 1);

    // User resumes speaking BEFORE the slow probe resolves
    controller.pushFrame(speech100ms);
    resolveProbe({
      directedToAssistant: true,
      directedProbability: 0.95,
      speechIntent: 'command_or_query',
      utteranceComplete: true,
      completeProbability: 0.96,
      completeConfidence: 0.95,
      latencyMs: 220,
      source: GEMINI_DECISION_MODEL,
      attempted: true,
    });
    await delay(30);

    // Stale early_end must be discarded!
    assert.equal(controller.getState(), 'streaming_user');
    assert.equal(session.activityEnds, 0);
  } finally {
    controller.close('test_done');
  }
});

test('XiaoaiKwsMonitor bypasses audio decision on continuous fastpath and runs followup_gate at maxUtteranceMs', async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'friday-audio-dec-edge-'));
  const streamOut = new PassThrough();
  const utterances: string[] = [];
  let fastLocal = true;

  const { gate, requests } = makeMockAudioGate(() => ({
    directedToAssistant: false,
    directedProbability: 0.08,
    directedConfidence: 0.94,
    speechIntent: 'talking_to_others_or_self',
    intentConfidence: 0.93,
    latencyMs: 40,
    source: GEMINI_DECISION_MODEL,
    attempted: true,
  }), 'active');

  const spotter: XiaoaiKwsSpotter = {
    createStream: () => ({}),
    acceptWaveform: () => {},
    isReady: () => false,
    decode: () => {},
    getResult: () => '',
    reset: () => {},
  };

  const monitor = new XiaoaiKwsMonitor({
    homeDir: home,
    endSilenceMs: 900,
    maxUtteranceMs: 800,
    endpointProbeSilenceMs: 300,
    audioDecisionGate: gate,
    preferFastLocalForTarget: () => fastLocal,
    streamFactory: (): XiaoaiKwsStreamHandle => ({
      stdout: streamOut,
      kill: () => streamOut.end(),
      onClose: (cb) => {
        streamOut.once('close', () => cb(0));
      },
    }),
    spotterFactory: () => spotter,
    recognizerFactory: () => ({
      transcribe: async () => '往下',
    }),
    vadFactory: () => ({
      isSpeech: (samples) => {
        let sumSq = 0;
        for (let i = 0; i < samples.length; i++) sumSq += samples[i]! * samples[i]!;
        return Math.sqrt(sumSq / Math.max(1, samples.length)) >= 0.05;
      },
      reset: () => {},
    }),
    onUtterance: (ev) => {
      utterances.push(ev.text);
    },
    onTranscribing: () => {},
    sshRunner: async () => ({ stdout: '', stderr: '', code: 0 }),
  });

  try {
    const channel = makeDummyChannel();
    monitor.sync([channel]);
    await delay(40);

    // 1. Continuous fastpath (e.g. tv-ir remote) -> audioDecisionGate completely bypassed (0 calls)
    assert.equal(monitor.enterFollowUpCapture(channel.id, 'lx06', { waitMs: 5_000, discardMs: 0, endSilenceMs: 280, maxUtteranceMs: 800 }), true);
    const speech200ms = encodePcm16(makeTone(0.25, 3200));
    const silence200ms = encodePcm16(new Float32Array(3200));
    streamOut.write(speech200ms);
    streamOut.write(speech200ms);
    streamOut.write(silence200ms);
    streamOut.write(silence200ms);
    await until(() => utterances.length === 1);
    assert.equal(utterances[0], '往下');
    assert.equal(requests.length, 0);

    // 2. Normal follow-up hitting maxUtteranceMs with continuous speech (no pause probe) -> runs followup_gate and rejects
    fastLocal = false;
    assert.equal(monitor.enterFollowUpCapture(channel.id, 'lx06', { waitMs: 5_000, discardMs: 0, endSilenceMs: 900, maxUtteranceMs: 600 }), true);
    streamOut.write(speech200ms);
    streamOut.write(speech200ms);
    streamOut.write(speech200ms);
    streamOut.write(speech200ms);
    await until(() => requests.some((r) => r.stage === 'followup_gate'));
    await delay(50);
    assert.equal(utterances.length, 1); // Rejected side-chatter, did NOT emit second utterance
  } finally {
    monitor.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('XiaoaiKwsMonitor does not cache timed-out heuristic probe and dismisses follow-up on high-confidence exit_conversation', async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'friday-audio-dec-exit-'));
  const streamOut = new PassThrough();
  const utterances: string[] = [];
  const cancels: Array<{ reason: string; text?: string }> = [];

  const { gate, requests } = makeMockAudioGate((req) => {
    if (req.stage === 'endpoint_probe') {
      // Simulate endpoint_probe timeout -> heuristic fallback (must NOT be cached!)
      return {
        directedToAssistant: true,
        directedProbability: 0.85,
        speechIntent: 'unknown',
        latencyMs: 850,
        source: 'heuristic',
        attempted: true,
        fallbackReason: 'The operation was aborted due to timeout',
      };
    }
    // Parallel followup_gate succeeds and detects exit_conversation from raw audio
    return {
      directedToAssistant: true,
      directedProbability: 0.89,
      directedConfidence: 0.91,
      speechIntent: 'exit_conversation',
      intentConfidence: 0.93,
      latencyMs: 610,
      source: GEMINI_DECISION_MODEL,
      attempted: true,
    };
  }, 'active');

  const spotter: XiaoaiKwsSpotter = {
    createStream: () => ({}),
    acceptWaveform: () => {},
    isReady: () => false,
    decode: () => {},
    getResult: () => '',
    reset: () => {},
  };

  const monitor = new XiaoaiKwsMonitor({
    homeDir: home,
    endSilenceMs: 900,
    enableCloudEndpointProbe: true,
    endpointProbeSilenceMs: 240,
    audioDecisionGate: gate,
    streamFactory: (): XiaoaiKwsStreamHandle => ({
      stdout: streamOut,
      kill: () => streamOut.end(),
      onClose: (cb) => {
        streamOut.once('close', () => cb(0));
      },
    }),
    spotterFactory: () => spotter,
    recognizerFactory: () => ({
      // Simulate far-field ASR mishearing "不需要，退下吧" as "需要, 吹一下吧。"
      transcribe: async () => '需要, 吹一下吧。',
    }),
    vadFactory: () => ({
      isSpeech: (samples) => {
        let sumSq = 0;
        for (let i = 0; i < samples.length; i++) sumSq += samples[i]! * samples[i]!;
        return Math.sqrt(sumSq / Math.max(1, samples.length)) >= 0.05;
      },
      reset: () => {},
    }),
    onUtterance: (ev) => {
      utterances.push(ev.text);
    },
    onTranscribing: () => {},
    sshRunner: async () => ({ stdout: '', stderr: '', code: 0 }),
    onCaptureCancel: (ev) => {
      cancels.push({ reason: ev.reason, text: ev.text });
    },
  });

  try {
    const channel = makeDummyChannel();
    monitor.sync([channel]);
    await delay(40);

    assert.equal(monitor.enterFollowUpCapture(channel.id, 'lx06', { waitMs: 5_000, discardMs: 0, endSilenceMs: 900 }), true);
    const speech200ms = encodePcm16(makeTone(0.25, 3200));
    const silence100ms = encodePcm16(new Float32Array(1600));
    streamOut.write(speech200ms);
    streamOut.write(speech200ms);
    for (let i = 0; i < 12; i++) {
      streamOut.write(silence100ms);
      await delay(5);
    }

    await until(() => cancels.length === 1);
    assert.equal(requests.some((r) => r.stage === 'endpoint_probe'), true);
    assert.equal(requests.some((r) => r.stage === 'followup_gate'), true);
    assert.equal(cancels[0]!.reason, 'cancel');
    assert.equal(utterances.length, 0);
  } finally {
    monitor.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('evaluateVoiceTurnDecision wake_verify sends is_wake_word + asrHint and interpretVoiceTurnDecision gates strictly', async () => {
  const originalFetch = globalThis.fetch;
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(
      JSON.stringify({
        answers: {
          directed_to_friday: { type: 'noul', noul: 0.91, confidence: 0.88 },
          is_wake_word: { type: 'noul', noul: 0.89, confidence: 0.87 },
          speech_intent: { type: 'choice', choice: 'command_or_query', confidence: 0.9 },
        },
        usage: { total_input_tokens: 210, total_output_tokens: 0, total_tokens: 210 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;

  try {
    const res = await evaluateVoiceTurnDecision(
      {
        stage: 'wake_verify',
        mode: 'wake_rescue',
        audioWavBase64: 'UklGRg==',
        audioDurationMs: 800,
        asrHint: '175。',
        speakerName: '主人',
        speakerRole: 'owner',
      },
      { apiKey: 'test-wake-key' },
    );
    assert.equal(bodies.length, 1);
    const input = bodies[0]!.input as Array<Record<string, unknown>>;
    assert.match(String(input[0]!.text), /175。/);
    const questions = bodies[0]!.questions as Record<string, unknown>;
    assert.ok(questions.is_wake_word);
    assert.equal(res.wakeWordProbability, 0.89);
    assert.equal(res.wakeWordConfidence, 0.87);

    const activeWake = interpretVoiceTurnDecision('active', { stage: 'wake_verify', mode: 'wake_rescue' }, res);
    assert.equal(activeWake.shouldWake, true);
    assert.equal(activeWake.effectiveAction, 'wake');
    assert.match(activeWake.summary, /wake=0\.89/);

    const shadowWake = interpretVoiceTurnDecision('shadow', { stage: 'wake_verify', mode: 'wake_rescue' }, res);
    assert.equal(shadowWake.shouldWake, false);
    assert.equal(shadowWake.wouldAction, 'wake');

    const exitNonWake = interpretVoiceTurnDecision(
      'active',
      { stage: 'wake_verify', mode: 'wake_rescue' },
      {
        directedToAssistant: true,
        directedProbability: 0.82,
        wakeWordProbability: 0.08,
        wakeWordConfidence: 0.92,
        speechIntent: 'exit_conversation',
        intentConfidence: 0.91,
        latencyMs: 550,
        source: GEMINI_DECISION_MODEL,
        attempted: true,
      },
    );
    assert.equal(exitNonWake.shouldWake, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('XiaoaiKwsMonitor skips GTCRN in quiet-room asr-rescue and wakes via Audio Decision 2 when SenseVoice mishears 星期五 as 175', async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'friday-audio-dec-wake-'));
  const streamOut = new PassThrough();
  const wakes: string[] = [];
  let denoiserCalls = 0;
  let nextAsrText = '175。';
  let nextWakeProb = 0.91;

  const { gate, requests } = makeMockAudioGate((req) => {
    if (req.stage === 'wake_verify') {
      return {
        directedToAssistant: nextWakeProb >= 0.5,
        directedProbability: nextWakeProb >= 0.5 ? 0.92 : 0.25,
        wakeWordProbability: nextWakeProb,
        wakeWordConfidence: 0.9,
        speechIntent: nextWakeProb >= 0.5 ? 'command_or_query' : 'exit_conversation',
        intentConfidence: 0.9,
        latencyMs: 60,
        source: GEMINI_DECISION_MODEL,
        attempted: true,
      };
    }
    return {
      directedToAssistant: true,
      directedProbability: 0.9,
      speechIntent: 'command_or_query',
      latencyMs: 40,
      source: GEMINI_DECISION_MODEL,
      attempted: true,
    };
  }, 'active');

  const spotter: XiaoaiKwsSpotter = {
    createStream: () => ({}),
    acceptWaveform: () => {},
    isReady: () => false,
    decode: () => {},
    getResult: () => '',
    reset: () => {},
  };

  const monitor = new XiaoaiKwsMonitor({
    homeDir: home,
    asrWakeRescue: true,
    idleEnergyGate: false,
    cooldownMs: 50,
    audioDecisionGate: gate,
    denoiserFactory: () => ({
      denoise: (s) => {
        denoiserCalls++;
        return s;
      },
    }),
    speakerGate: {
      isActive: () => true,
      verifyWake: () => ({
        matched: true,
        score: 0.46,
        threshold: 0.38,
        speaker: { id: 'owner', name: '主人', role: 'owner', score: 0.46 },
      }),
      verifyUtterance: () => ({
        matched: true,
        score: 0.46,
        threshold: 0.38,
        speaker: { id: 'owner', name: '主人', role: 'owner', score: 0.46 },
      }),
    },
    streamFactory: (): XiaoaiKwsStreamHandle => ({
      stdout: streamOut,
      kill: () => streamOut.end(),
      onClose: (cb) => {
        streamOut.once('close', () => cb(0));
      },
    }),
    spotterFactory: () => spotter,
    recognizerFactory: () => ({
      transcribe: async () => nextAsrText,
    }),
    vadFactory: () => ({
      isSpeech: (samples) => {
        let sumSq = 0;
        for (let i = 0; i < samples.length; i++) sumSq += samples[i]! * samples[i]!;
        return Math.sqrt(sumSq / Math.max(1, samples.length)) >= 0.05;
      },
      reset: () => {},
    }),
    onWake: async (ev) => {
      wakes.push(ev.keyword);
      return { woken: true, suppressed: false };
    },
    onTranscribing: () => {},
    sshRunner: async () => ({ stdout: '', stderr: '', code: 0 }),
  });

  try {
    const channel = makeDummyChannel();
    monitor.sync([channel]);
    await delay(40);

    // 1. Quiet room ambient + non-wake "这下吧。" -> wake_verify rejects (no wake!)
    nextAsrText = '这下吧。';
    nextWakeProb = 0.06;
    const quietSilence = encodePcm16(new Float32Array(1600)); // rms = 0 <= 0.0006
    const speech200ms = encodePcm16(makeTone(0.25, 3200));
    streamOut.write(quietSilence);
    streamOut.write(speech200ms);
    streamOut.write(speech200ms);
    streamOut.write(speech200ms);
    for (let i = 0; i < 6; i++) {
      streamOut.write(quietSilence);
      await delay(5);
    }
    await until(() => requests.some((r) => r.stage === 'wake_verify'));
    await delay(40);
    assert.equal(wakes.length, 0);
    assert.equal(denoiserCalls, 0, 'Quiet room asr-rescue should skip GTCRN denoiser when raw speaker gate already matched');

    // 2. Wait for 2s wake_verify cooldown -> now "175。" (misheard 星期五) -> wake_verify rescues and wakes!
    await delay(2_050);
    nextAsrText = '175。';
    nextWakeProb = 0.91;
    streamOut.write(speech200ms);
    streamOut.write(speech200ms);
    streamOut.write(speech200ms);
    for (let i = 0; i < 6; i++) {
      streamOut.write(quietSilence);
      await delay(5);
    }
    await until(() => wakes.length === 1);
    assert.equal(wakes[0], '星期五');
    assert.equal(requests.filter((r) => r.stage === 'wake_verify').length, 2);
    assert.equal(requests[1]!.asrHint, '175。');
  } finally {
    monitor.close();
    await rm(home, { recursive: true, force: true });
  }
});

function synthPlaneWave6Mic(
  durationSec: number,
  azimuthDeg: number,
  signalAtTime: (t: number) => number,
  sampleRate = 16_000,
): Float32Array[] {
  const n = Math.round(durationSec * sampleRate);
  const rad = (azimuthDeg * Math.PI) / 180;
  const cosT = Math.cos(rad);
  const sinT = Math.sin(rad);
  return LX06_HEX_MIC_COORDS.map(([xm, ym]) => {
    const out = new Float32Array(n);
    const tau = (xm * cosT + ym * sinT) / 343;
    for (let i = 0; i < n; i++) {
      out[i] = signalAtTime(i / sampleRate + tau);
    }
    return out;
  });
}

function encodeInterleaved8Ch(mics6: readonly Float32Array[]): Buffer {
  const frames = mics6[0]?.length ?? 0;
  const buf = Buffer.allocUnsafe(frames * 8 * 2);
  for (let f = 0; f < frames; f++) {
    for (let c = 0; c < 6; c++) {
      const v = Math.max(-1, Math.min(1, mics6[c]![f] ?? 0));
      buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v * 32767))), (f * 8 + c) * 2);
    }
    buf.writeInt16LE(0, (f * 8 + 6) * 2);
    buf.writeInt16LE(0, (f * 8 + 7) * 2);
  }
  return buf;
}

test('cloud endpoint_probe is disabled by default in both LiveCallController and KwsMonitor while followup_gate remains active', async () => {
  const session = new MockLiveCallSession();
  const player = new MockLivePlayer();
  const { gate, requests } = makeMockAudioGate(() => ({
    directedToAssistant: true,
    directedProbability: 0.94,
    directedConfidence: 0.92,
    speechIntent: 'command_or_query',
    intentConfidence: 0.92,
    utteranceComplete: true,
    completeProbability: 0.92,
    completeConfidence: 0.92,
    latencyMs: 30,
    source: GEMINI_DECISION_MODEL,
    attempted: true,
  }), 'active');

  const controller = new XiaoaiLiveCallController({
    channel: makeDummyChannel(),
    target: makeDummyTarget(),
    session,
    player,
    audioDecisionGate: gate,
    endSilenceMs: 700,
    endpointProbeSilenceMs: 200,
    onRunCommand: async () => ({ ok: true, result: 'ok' }),
  });

  const home = await mkdtemp(join(await realpath(tmpdir()), 'friday-audio-dec-no-cloud-ep-'));
  const streamOut = new PassThrough();
  const utterances: string[] = [];
  const spotter: XiaoaiKwsSpotter = {
    createStream: () => ({}),
    acceptWaveform: () => {},
    isReady: () => false,
    decode: () => {},
    getResult: () => '',
    reset: () => {},
  };
  const monitor = new XiaoaiKwsMonitor({
    homeDir: home,
    endSilenceMs: 900,
    endpointProbeSilenceMs: 200,
    audioDecisionGate: gate,
    streamFactory: (): XiaoaiKwsStreamHandle => ({
      stdout: streamOut,
      kill: () => streamOut.end(),
      onClose: (cb) => {
        streamOut.once('close', () => cb(0));
      },
    }),
    spotterFactory: () => spotter,
    recognizerFactory: () => ({ transcribe: async () => '打开空调' }),
    vadFactory: () => ({
      isSpeech: (s) => {
        let sumSq = 0;
        for (let i = 0; i < s.length; i++) sumSq += s[i]! * s[i]!;
        return Math.sqrt(sumSq / Math.max(1, s.length)) >= 0.05;
      },
      reset: () => {},
    }),
    onUtterance: (ev) => {
      utterances.push(ev.text);
    },
    onTranscribing: () => {},
    sshRunner: async () => ({ stdout: '', stderr: '', code: 0 }),
  });

  try {
    // LiveCallController: pause 400ms (> endpointProbeSilenceMs=200ms) must NOT trigger cloud endpoint_probe
    controller.seedInitialTurn({ preVerifiedChunks: [makeTone(0.2, 16_000 * 0.5)] });
    const silence100ms = new Float32Array(1600);
    for (let i = 0; i < 4; i++) controller.pushFrame(silence100ms);
    await delay(30);
    assert.equal(requests.filter((r) => r.stage === 'endpoint_probe').length, 0);

    // KwsMonitor: follow-up capture runs followup_gate on completion, with 0 cloud endpoint_probe calls
    const channel = makeDummyChannel();
    monitor.sync([channel]);
    await delay(30);
    assert.equal(monitor.enterFollowUpCapture(channel.id, 'lx06', { waitMs: 5_000, discardMs: 0, endSilenceMs: 500 }), true);
    const speech200ms = encodePcm16(makeTone(0.25, 3200));
    const silence200ms = encodePcm16(new Float32Array(3200));
    streamOut.write(speech200ms);
    streamOut.write(speech200ms);
    streamOut.write(silence200ms);
    streamOut.write(silence200ms);
    streamOut.write(silence200ms);
    await until(() => utterances.length === 1);
    assert.equal(utterances[0], '打开空调');
    assert.equal(requests.filter((r) => r.stage === 'endpoint_probe').length, 0);
    assert.equal(requests.filter((r) => r.stage === 'followup_gate').length, 1);
  } finally {
    controller.close('test_done');
    monitor.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('OnlineHexBeamformer.setDepressedAzimuth suppresses TV sector while allowing close-talk breakthrough', () => {
  const bf = new OnlineHexBeamformer(16_000);
  const tvWave = synthPlaneWave6Mic(0.8, 210, (t) => 0.17 * Math.sin(2 * Math.PI * 1900 * t));
  const ownerWave = synthPlaneWave6Mic(0.8, 120, (t) => 0.11 * Math.sin(2 * Math.PI * 2100 * t));
  const mix = tvWave.map((ch, idx) => {
    const out = new Float32Array(ch.length);
    for (let i = 0; i < ch.length; i++) out[i] = ch[i]! + ownerWave[idx]![i]!;
    return out;
  });

  // Prime noise floor with soft uniform noise so beam SNRs are well-calibrated (~1.3-2.2)
  const bg = Array.from({ length: 6 }, (_, c) => {
    const arr = new Float32Array(640);
    for (let i = 0; i < arr.length; i++) arr[i] = 0.04 * Math.sin(2 * Math.PI * (400 + c * 97) * (i / 16_000));
    return arr;
  });
  for (let k = 0; k < 25; k++) bf.process(bg);

  // Without depression, stronger TV at 210° wins the active beam
  for (let off = 0; off + 640 <= mix[0]!.length; off += 640) {
    bf.process(mix.map((m) => m.subarray(off, off + 640)));
  }
  const undepressedAz = bf.getActiveAzimuthDeg();
  const distToTv = Math.min(Math.abs(undepressedAz - 210), 360 - Math.abs(undepressedAz - 210));
  assert.ok(distToTv <= 45, `Expected TV beam near 210°, got ${undepressedAz}°`);

  // With 210° depressed, owner at 120° immediately takes over
  bf.setDepressedAzimuth(210, 45, 0.55);
  assert.equal(bf.getDepressedAzimuth(), 210);
  for (let off = 0; off + 640 <= mix[0]!.length; off += 640) {
    bf.process(mix.map((m) => m.subarray(off, off + 640)));
  }
  const depressedAz = bf.getActiveAzimuthDeg();
  const distToOwner = Math.min(Math.abs(depressedAz - 120), 360 - Math.abs(depressedAz - 120));
  assert.ok(distToOwner <= 45, `Expected owner beam near 120°, got ${depressedAz}°`);

  // Solo broadband close-talk speech from 210° still wins naturally (0.55 > sidelobe ratio ~0.45)
  const loudCloseTalk = synthPlaneWave6Mic(
    0.6,
    210,
    (t) => 0.30 * (Math.sin(2 * Math.PI * 1200 * t) + Math.sin(2 * Math.PI * 2200 * t) + Math.sin(2 * Math.PI * 3100 * t)),
  );
  for (let off = 0; off + 640 <= loudCloseTalk[0]!.length; off += 640) {
    bf.process(loudCloseTalk.map((m) => m.subarray(off, off + 640)));
  }
  const breakthroughAz = bf.getActiveAzimuthDeg();
  const distBreakthrough = Math.min(Math.abs(breakthroughAz - 210), 360 - Math.abs(breakthroughAz - 210));
  assert.ok(distBreakthrough <= 45, `Expected loud close-talk breakthrough near 210°, got ${breakthroughAz}°`);

  bf.setDepressedAzimuth(undefined);
  assert.equal(bf.getDepressedAzimuth(), undefined);
});

test('extractWhisperLogMel8s produces valid [80, 800] features and XiaoaiTurnDetectorManager respects kill switch', async () => {
  const shortTone = makeTone(0.2, 16_000 * 1.2);
  const featShort = extractWhisperLogMel8s(shortTone, 16_000);
  assert.equal(featShort.length, TURN_DETECTOR_N_MELS * TURN_DETECTOR_N_FRAMES);
  let minVal = Infinity;
  let maxVal = -Infinity;
  for (let i = 0; i < featShort.length; i++) {
    const v = featShort[i]!;
    assert.ok(Number.isFinite(v), `feature[${i}] must be finite`);
    if (v < minVal) minVal = v;
    if (v > maxVal) maxVal = v;
  }
  assert.ok(maxVal - minVal <= 2.05, `Whisper 8dB clamp implies <= 2.0 dynamic range, got ${maxVal - minVal}`);
  assert.ok(maxVal > minVal + 0.2, 'Tone should produce distinct frequency energy across mel bins');

  // Low-gain far-field audio (-60 dBFS, rms ~ 0.0002) must produce the exact same normalized features as normal gain (0.2)
  const lowGainTone = makeTone(0.0002, 16_000 * 1.2);
  const featLowGain = extractWhisperLogMel8s(lowGainTone, 16_000);
  let maxGainDiff = 0;
  for (let i = 0; i < featShort.length; i++) {
    const d = Math.abs(featShort[i]! - featLowGain[i]!);
    if (d > maxGainDiff) maxGainDiff = d;
  }
  assert.ok(maxGainDiff < 1e-3, `Expected low-gain pre-normalization invariance, got maxDiff=${maxGainDiff}`);

  // >8s audio and non-16kHz audio should both work cleanly without throwing
  const longTone = makeTone(0.15, 16_000 * 10);
  const featLong = extractWhisperLogMel8s(longTone, 16_000);
  assert.equal(featLong.length, TURN_DETECTOR_N_MELS * TURN_DETECTOR_N_FRAMES);
  assert.ok(Number.isFinite(featLong[0]!) && Number.isFinite(featLong[featLong.length - 1]!));

  const resampledFeat = extractWhisperLogMel8s(makeTone(0.2, 8_000), 8_000);
  assert.equal(resampledFeat.length, TURN_DETECTOR_N_MELS * TURN_DETECTOR_N_FRAMES);

  const mgr = new XiaoaiTurnDetectorManager({
    homeDir: tmpdir(),
    predictor: async () => ({ complete: true, probability: 0.87, latencyMs: 12, source: 'smart-turn-v3' }),
  });
  assert.equal(mgr.isEnabled(), true);
  assert.equal(mgr.isModelReady(), true);
  const pred = await mgr.predict(shortTone);
  assert.equal(pred.complete, true);
  assert.equal(pred.probability, 0.87);
  mgr.close();
  assert.equal(mgr.isEnabled(), false);
});

test('XiaoaiKwsMonitor local smart-turn-v3 adapts between quiet room and active TV interference without degrading quiet mode', async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'friday-local-turn-tv-'));
  const streamOut = new PassThrough();
  const utterances: string[] = [];
  const turnProbes: Array<{ len: number; prob: number }> = [];
  let nextTurnProb = 0.20;
  let verifyScoreMode: 'tv_reject' | 'owner_pass' = 'owner_pass';
  let proactiveNullSeen = false;

  const spotter: XiaoaiKwsSpotter = {
    createStream: () => ({}),
    acceptWaveform: () => {},
    isReady: () => false,
    decode: () => {},
    getResult: () => '',
    reset: () => {},
  };

  const monitor = new XiaoaiKwsMonitor({
    homeDir: home,
    asrWakeRescue: true,
    idleEnergyGate: false,
    cooldownMs: 20,
    endSilenceMs: 900,
    localTurnProbeSilenceMs: 300,
    localTurnExtendSilenceMs: 1_850,
    turnDetector: {
      isEnabled: () => true,
      isModelReady: () => true,
      prewarm: () => {},
      predict: async (samples) => {
        const p = nextTurnProb;
        turnProbes.push({ len: samples.length, prob: p });
        return { complete: p >= 0.5, probability: p, latencyMs: 5, source: 'smart-turn-v3' };
      },
    },
    speakerGate: {
      isActive: () => true,
      verifyWake: () => (
        verifyScoreMode === 'tv_reject'
          ? { matched: false, score: 0.11, threshold: 0.38 }
          : { matched: true, score: 0.52, threshold: 0.38, speaker: { id: 'owner', name: '主人', role: 'owner', score: 0.52 } }
      ),
      verifyUtterance: ({ samples }) => {
        // Distinguish nulled owner audio (strong 2400Hz vs 1800Hz) from TV-contaminated audio
        const n = samples.length;
        let eOwner = 0;
        let eTv = 0;
        for (let i = 0; i < n; i++) {
          const s = samples[i]!;
          eOwner += s * Math.sin((2 * Math.PI * 2400 * i) / 16_000);
          eTv += s * Math.sin((2 * Math.PI * 1800 * i) / 16_000);
        }
        const ratio = Math.abs(eOwner) / Math.max(1e-6, Math.abs(eTv));
        const score = ratio > 1.3 ? 0.62 : 0.42;
        if (score >= 0.6) proactiveNullSeen = true;
        return {
          matched: true,
          score,
          threshold: 0.38,
          speaker: { id: 'owner', name: '主人', role: 'owner', score },
        };
      },
    },
    streamFactory: (): XiaoaiKwsStreamHandle => ({
      stdout: streamOut,
      sampleFormat: 's16le',
      channels: 8,
      kill: () => streamOut.end(),
      onClose: (cb) => {
        streamOut.once('close', () => cb(0));
      },
    }),
    spotterFactory: () => spotter,
    recognizerFactory: () => ({ transcribe: async () => '帮我查一下明天天气' }),
    vadFactory: () => ({
      isSpeech: (s) => {
        let sumSq = 0;
        for (let i = 0; i < s.length; i++) sumSq += s[i]! * s[i]!;
        return Math.sqrt(sumSq / Math.max(1, s.length)) >= 0.03;
      },
      reset: () => {},
    }),
    onUtterance: (ev) => {
      utterances.push(ev.text);
    },
    onTranscribing: () => {},
    sshRunner: async () => ({ stdout: '', stderr: '', code: 0 }),
  });

  try {
    const channel = makeDummyChannel();
    monitor.sync([channel]);
    await delay(30);

    // Send 8-channel header + 240ms quiet ambient to prime OnlineHexBeamformer noise floor
    streamOut.write(Buffer.from(AUDIO_STREAM_MAGIC_8CH_S16, 'latin1'));
    const silence120ms8ch = encodeInterleaved8Ch(Array.from({ length: 6 }, () => new Float32Array(1920)));
    const ambient120ms8ch = encodeInterleaved8Ch(
      Array.from({ length: 6 }, (_, c) => {
        const arr = new Float32Array(1920);
        for (let i = 0; i < arr.length; i++) arr[i] = 0.004 * Math.sin((2 * Math.PI * (300 + c * 73) * i) / 16_000);
        return arr;
      }),
    );
    streamOut.write(ambient120ms8ch);
    streamOut.write(ambient120ms8ch);
    await delay(15);
    const owner200ms8ch = encodeInterleaved8Ch(
      synthPlaneWave6Mic(0.2, 120, (t) => 0.14 * Math.sin(2 * Math.PI * 2400 * t) + 0.06 * Math.sin(2 * Math.PI * 600 * t)),
    );
    const tv200ms8ch = encodeInterleaved8Ch(
      synthPlaneWave6Mic(0.2, 210, (t) => 0.16 * Math.sin(2 * Math.PI * 1800 * t) + 0.05 * Math.sin(2 * Math.PI * 500 * t)),
    );
    const mix200ms8ch = encodeInterleaved8Ch(
      synthPlaneWave6Mic(0.2, 210, (t) => 0.16 * Math.sin(2 * Math.PI * 1800 * t) + 0.05 * Math.sin(2 * Math.PI * 500 * t)).map((tvCh, idx) => {
        const ownCh = synthPlaneWave6Mic(0.2, 120, (t) => 0.14 * Math.sin(2 * Math.PI * 2400 * t) + 0.06 * Math.sin(2 * Math.PI * 600 * t))[idx]!;
        const out = new Float32Array(tvCh.length);
        for (let i = 0; i < tvCh.length; i++) out[i] = tvCh[i]! + ownCh[i]!;
        return out;
      }),
    );

    // 1. Quiet room (TV off): extend-only! prob=0.25 extends past 900/1150ms, while prob=0.95 NEVER cuts before 900/1150ms!
    assert.equal(monitor.enterFollowUpCapture(channel.id, 'lx06', { waitMs: 5_000, discardMs: 0, endSilenceMs: 900 }), true);
    nextTurnProb = 0.25;
    streamOut.write(owner200ms8ch);
    streamOut.write(owner200ms8ch);
    streamOut.write(silence120ms8ch);
    streamOut.write(silence120ms8ch);
    streamOut.write(silence120ms8ch); // 360ms silence >= 300ms -> local turn probe fires -> extend to 1850ms
    await until(() => turnProbes.length === 1);
    await delay(25);
    // Feed 840ms more silence (total 1200ms > 1150ms): MUST STILL BE CAPTURING in quiet mode!
    for (let i = 0; i < 7; i++) streamOut.write(silence120ms8ch);
    await delay(25);
    assert.equal(utterances.length, 0);

    // Owner finishes speaking -> prob=0.95 -> quiet mode MUST NOT early_end at 600ms, only completes after >= 1150ms!
    nextTurnProb = 0.95;
    streamOut.write(owner200ms8ch);
    streamOut.write(silence120ms8ch);
    streamOut.write(silence120ms8ch);
    streamOut.write(silence120ms8ch); // 360ms -> probe fires with prob=0.95 -> action=default (no early_end!)
    await until(() => turnProbes.length === 2);
    await delay(25);
    streamOut.write(silence120ms8ch);
    streamOut.write(silence120ms8ch); // 600ms silence (< 900ms): MUST STILL BE CAPTURING!
    await delay(25);
    assert.equal(utterances.length, 0);
    // Feed 600ms more silence (total 1200ms >= 1150ms short-utterance baseline) -> completes cleanly!
    for (let i = 0; i < 5; i++) streamOut.write(silence120ms8ch);
    await until(() => utterances.length === 1);
    assert.equal(utterances[0], '帮我查一下明天天气');

    // 2. Now simulate 3 non-owner TV bursts from 210° -> learns activeInterferenceDoa ≈ 210°
    await delay(30);
    verifyScoreMode = 'tv_reject';
    for (let burst = 0; burst < 3; burst++) {
      streamOut.write(tv200ms8ch);
      streamOut.write(tv200ms8ch);
      for (let s = 0; s < 4; s++) {
        streamOut.write(silence120ms8ch);
        await delay(8);
      }
      await delay(40);
    }

    // 3. TV mode active: owner speaks with simultaneous TV -> ambiguous prob=0.25 must NOT extend (cuts by 850ms)
    //    AND proactive TV spatial null runs to clean TV out of owner capture!
    verifyScoreMode = 'owner_pass';
    nextTurnProb = 0.25;
    let prevProbes = turnProbes.length;
    assert.equal(monitor.enterFollowUpCapture(channel.id, 'lx06', { waitMs: 5_000, discardMs: 0, endSilenceMs: 900 }), true);
    streamOut.write(mix200ms8ch);
    streamOut.write(mix200ms8ch);
    streamOut.write(silence120ms8ch);
    streamOut.write(silence120ms8ch); // 240ms >= 200ms TV trigger
    await until(() => turnProbes.length > prevProbes);
    await delay(25);
    // Feed 720ms more silence (total 960ms >= 850ms short-TV cap): MUST cut cleanly without extending to 1150ms!
    for (let i = 0; i < 6; i++) streamOut.write(silence120ms8ch);
    await until(() => utterances.length === 2);
    assert.equal(proactiveNullSeen, true, 'Expected proactive TV spatial nulling to boost owner signal');

    // 4. TV mode short-phrase protection: <1.4s speech with prob=0.85 MUST NOT early_end at 600ms
    await delay(30);
    nextTurnProb = 0.85;
    prevProbes = turnProbes.length;
    assert.equal(monitor.enterFollowUpCapture(channel.id, 'lx06', { waitMs: 5_000, discardMs: 0, endSilenceMs: 900 }), true);
    streamOut.write(mix200ms8ch);
    streamOut.write(mix200ms8ch); // 400ms speech (< 1400ms)
    streamOut.write(silence120ms8ch);
    streamOut.write(silence120ms8ch); // 240ms silence -> probe fires prob=0.85 -> action=default
    await until(() => turnProbes.length > prevProbes);
    await delay(25);
    // 600ms total silence: MUST STILL BE CAPTURING so short phrase isn't chopped!
    for (let i = 0; i < 3; i++) streamOut.write(silence120ms8ch);
    await delay(25);
    assert.equal(utterances.length, 2);
    // Reaching >= 850ms short-TV cap completes cleanly
    for (let i = 0; i < 3; i++) streamOut.write(silence120ms8ch);
    await until(() => utterances.length === 3);

    // 5. TV mode long completed command (>=1.4s speech, prob=0.93) -> early_end cuts at 600ms floor (faster than 750ms)
    await delay(30);
    nextTurnProb = 0.93;
    prevProbes = turnProbes.length;
    assert.equal(monitor.enterFollowUpCapture(channel.id, 'lx06', { waitMs: 5_000, discardMs: 0, endSilenceMs: 900 }), true);
    for (let i = 0; i < 8; i++) streamOut.write(mix200ms8ch); // 1600ms speech >= 1400ms
    streamOut.write(silence120ms8ch);
    streamOut.write(silence120ms8ch); // 240ms silence -> probe fires prob=0.93 -> sets tvEarlyMs=600ms
    await until(() => turnProbes.length > prevProbes);
    await delay(25);
    assert.equal(utterances.length, 3);
    // Feed 360ms more silence (total 600ms == tvEarlyMs, < 750ms) -> finishes cleanly!
    for (let i = 0; i < 3; i++) streamOut.write(silence120ms8ch);
    await until(() => utterances.length === 4);

    // 6. TV mode unmistakable mid-sentence hesitation (prob=0.05 <= 0.12) gets bounded 1150ms grace
    await delay(30);
    nextTurnProb = 0.05;
    prevProbes = turnProbes.length;
    assert.equal(monitor.enterFollowUpCapture(channel.id, 'lx06', { waitMs: 5_000, discardMs: 0, endSilenceMs: 900 }), true);
    for (let i = 0; i < 7; i++) streamOut.write(mix200ms8ch); // 1400ms speech
    streamOut.write(silence120ms8ch);
    streamOut.write(silence120ms8ch); // 240ms silence -> probe fires prob=0.05 -> bounded extend 1150ms
    await until(() => turnProbes.length > prevProbes);
    await delay(25);
    // Total 840ms silence (> 750ms): MUST STILL BE CAPTURING!
    for (let i = 0; i < 5; i++) streamOut.write(silence120ms8ch);
    await delay(25);
    assert.equal(utterances.length, 4);
    // Reaching >= 1150ms bounded cap finishes cleanly!
    for (let i = 0; i < 3; i++) streamOut.write(silence120ms8ch);
    await until(() => utterances.length === 5);
  } finally {
    monitor.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('XiaoaiKwsMonitor allows wake_verify rescue when wakeGate matched at marginal score 0.28 (e.g. 期5。)', async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'friday-wake-verify-028-'));
  const streamOut = new PassThrough();
  const wakes: string[] = [];

  const { gate, requests } = makeMockAudioGate(() => ({
    directedToAssistant: true,
    directedProbability: 0.9,
    wakeWordProbability: 0.89,
    wakeWordConfidence: 0.88,
    speechIntent: 'command_or_query',
    intentConfidence: 0.9,
    latencyMs: 40,
    source: GEMINI_DECISION_MODEL,
    attempted: true,
  }), 'active');

  const spotter: XiaoaiKwsSpotter = {
    createStream: () => ({}),
    acceptWaveform: () => {},
    isReady: () => false,
    decode: () => {},
    getResult: () => '',
    reset: () => {},
  };

  const monitor = new XiaoaiKwsMonitor({
    homeDir: home,
    asrWakeRescue: true,
    idleEnergyGate: false,
    cooldownMs: 50,
    audioDecisionGate: gate,
    speakerGate: {
      isActive: () => true,
      verifyWake: () => ({
        matched: true,
        score: 0.28,
        threshold: 0.26,
        speaker: { id: 'owner', name: '主人', role: 'owner', score: 0.28 },
      }),
      verifyUtterance: () => ({
        matched: true,
        score: 0.48,
        threshold: 0.38,
        speaker: { id: 'owner', name: '主人', role: 'owner', score: 0.48 },
      }),
    },
    streamFactory: (): XiaoaiKwsStreamHandle => ({
      stdout: streamOut,
      kill: () => streamOut.end(),
      onClose: (cb) => {
        streamOut.once('close', () => cb(0));
      },
    }),
    spotterFactory: () => spotter,
    recognizerFactory: () => ({ transcribe: async () => '期5。' }),
    vadFactory: () => ({
      isSpeech: (s) => {
        let sumSq = 0;
        for (let i = 0; i < s.length; i++) sumSq += s[i]! * s[i]!;
        return Math.sqrt(sumSq / Math.max(1, s.length)) >= 0.05;
      },
      reset: () => {},
    }),
    onWake: async (ev) => {
      wakes.push(ev.keyword);
      return { woken: true, suppressed: false };
    },
    onTranscribing: () => {},
    sshRunner: async () => ({ stdout: '', stderr: '', code: 0 }),
  });

  try {
    const channel = makeDummyChannel();
    monitor.sync([channel]);
    await delay(30);
    const speech200ms = encodePcm16(makeTone(0.25, 3200));
    const silence100ms = encodePcm16(new Float32Array(1600));
    streamOut.write(speech200ms);
    streamOut.write(speech200ms);
    streamOut.write(speech200ms);
    for (let i = 0; i < 6; i++) {
      streamOut.write(silence100ms);
      await delay(5);
    }
    await until(() => wakes.length === 1);
    assert.equal(wakes[0], '星期五');
    assert.equal(requests.filter((r) => r.stage === 'wake_verify').length, 1);
    assert.equal(requests[0]!.asrHint, '期5。');
  } finally {
    monitor.close();
    await rm(home, { recursive: true, force: true });
  }
});
