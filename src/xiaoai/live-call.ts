import type { VoiceTurnContextItem } from '../decision.js';
import { sanitizeImError } from '../im/types.js';
import { resolveEnv } from '../paths.js';
import type { XiaoaiMatchedSpeaker } from '../im/types.js';
import type { ImChannelConfig } from '../store.js';
import {
  describeLiveWsErrorEvent,
  resolveGeminiLiveTranscribeWsUrl,
  StreamingPcmEncoder,
  type LiveAsrWebSocketLike,
} from './asr-engine.js';
import {
  DEFAULT_ENDPOINT_EXTEND_SILENCE_MS,
  DEFAULT_ENDPOINT_PROBE_SILENCE_MS,
  DEFAULT_IDLE_AUDIO_GATE_VERIFY_MS,
  MAX_ENDPOINT_PROBES_PER_UTTERANCE,
  type XiaoaiAudioDecisionGate,
} from './audio-decision.js';
import { circularAzimuthDiffDeg, computeRms, type MultiChannelAudioChunk } from './audio-frontend.js';
import type { XiaoaiLivePcmPlayerLike } from './live-player.js';
import type { XiaoaiSshTarget } from './ssh.js';
import { isXiaoaiSilenceCommand, stripTrailingPunctuation } from './utterance-utils.js';

export const DEFAULT_GEMINI_LIVE_CALL_MODEL = 'gemini-live-1';
export const DEFAULT_GEMINI_LIVE_CALL_VOICE = 'zh-cn-techagent-1';
const LIVE_CALL_INPUT_SAMPLE_RATE = 16_000;
const MAX_PRE_SETUP_AUDIO_QUEUE = 150;

export interface GeminiLiveCallFunctionCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface GeminiLiveCallFunctionResponse {
  id: string;
  name: string;
  response: Record<string, unknown>;
  scheduling?: 'INTERRUPT' | 'WHEN_IDLE' | 'SILENT';
}

export interface XiaoaiLiveCallSessionEvents {
  onAudioChunk?: (pcm24kMono: Buffer) => void;
  onInputTranscription?: (text: string) => void;
  onOutputTranscription?: (text: string) => void;
  onInterrupted?: () => void;
  onTurnComplete?: () => void;
  onToolCall?: (calls: GeminiLiveCallFunctionCall[]) => void;
  onToolCallCancellation?: (ids: string[]) => void;
  onGoAway?: (timeLeft?: string) => void;
  onError?: (message: string) => void;
  onClose?: (code?: number, reason?: string) => void;
}

export interface XiaoaiLiveCallSessionLike {
  waitUntilReady: (timeoutMs?: number) => Promise<boolean>;
  isUsable: () => boolean;
  getFailureReason?: () => string | undefined;
  sendActivityStart: () => void;
  sendAudioPcm16: (pcm16kMono: Buffer) => void;
  sendActivityEnd: () => void;
  sendClientText: (text: string, turnComplete?: boolean) => void;
  sendToolResponse: (functionResponses: GeminiLiveCallFunctionResponse[]) => void;
  setHandlers: (events: XiaoaiLiveCallSessionEvents) => void;
  close: () => void;
}

export interface CreateGeminiLiveCallSessionParams {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  voiceName?: string;
  systemPrompt: string;
  connectTimeoutMs?: number;
  webSocketFactory?: (url: string) => LiveAsrWebSocketLike;
}

async function decodeLiveWsMessage(data: unknown): Promise<string | undefined> {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  }
  if (data && typeof (data as { text?: unknown }).text === 'function') {
    return await (data as { text: () => Promise<string> }).text();
  }
  return undefined;
}

function createNoopLiveCallSession(): XiaoaiLiveCallSessionLike {
  return {
    waitUntilReady: async () => false,
    isUsable: () => false,
    getFailureReason: () => 'unavailable',
    sendActivityStart: () => {},
    sendAudioPcm16: () => {},
    sendActivityEnd: () => {},
    sendClientText: () => {},
    sendToolResponse: () => {},
    setHandlers: () => {},
    close: () => {},
  };
}

/**
 * Create a raw WebSocket session to `gemini-live-1` with manual VAD (`activityStart`/`activityEnd`),
 * proactive audio filtering, audio transcription, and `NON_BLOCKING` Friday tools.
 */
export function createGeminiLiveCallSession(
  params: CreateGeminiLiveCallSessionParams,
): XiaoaiLiveCallSessionLike {
  const apiKey = params.apiKey?.trim();
  const WsCtor = (globalThis as { WebSocket?: new (url: string) => LiveAsrWebSocketLike }).WebSocket;
  const createWs = params.webSocketFactory ?? (WsCtor ? (url: string) => new WsCtor(url) : undefined);
  if (!apiKey || !createWs) {
    return createNoopLiveCallSession();
  }

  const secrets = [apiKey];
  const sanitize = (err: unknown) => sanitizeImError(err, secrets);
  const rawModel = params.model?.trim() || DEFAULT_GEMINI_LIVE_CALL_MODEL;
  const modelPath = rawModel.startsWith('models/') ? rawModel : `models/${rawModel}`;
  const voiceName = params.voiceName?.trim() || DEFAULT_GEMINI_LIVE_CALL_VOICE;

  let handlers: XiaoaiLiveCallSessionEvents = {};
  let lastFailureReason: string | undefined;
  let ws: LiveAsrWebSocketLike;
  try {
    ws = createWs(resolveGeminiLiveTranscribeWsUrl(params.baseUrl, apiKey));
  } catch (err) {
    lastFailureReason = `连接创建失败: ${sanitize(err)}`;
    handlers.onError?.(`Gemini Live ${lastFailureReason}`);
    return createNoopLiveCallSession();
  }

  let setupComplete = false;
  let closed = false;
  let errored = false;
  let msgChain: Promise<void> = Promise.resolve();
  let readyWaiters: Array<(ok: boolean) => void> = [];
  const pendingPayloads: Array<{ kind: 'control' | 'audio'; payload: Record<string, unknown> }> = [];

  const resolveReady = (ok: boolean) => {
    const waiters = readyWaiters;
    readyWaiters = [];
    for (const resolve of waiters) resolve(ok);
  };

  const rawSend = (payload: Record<string, unknown>): boolean => {
    if (closed || errored || ws.readyState !== 1) return false;
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch (err) {
      errored = true;
      lastFailureReason = `发送失败: ${sanitize(err)}`;
      handlers.onError?.(`Gemini Live ${lastFailureReason}`);
      resolveReady(false);
      return false;
    }
  };

  const enqueueOrSend = (kind: 'control' | 'audio', payload: Record<string, unknown>) => {
    if (closed || errored) return;
    if (setupComplete && ws.readyState === 1) {
      rawSend(payload);
      return;
    }
    if (kind === 'audio') {
      let audioCount = 0;
      for (const item of pendingPayloads) {
        if (item.kind === 'audio') audioCount++;
      }
      if (audioCount >= MAX_PRE_SETUP_AUDIO_QUEUE) {
        const idx = pendingPayloads.findIndex((item) => item.kind === 'audio');
        if (idx >= 0) pendingPayloads.splice(idx, 1);
      }
    }
    pendingPayloads.push({ kind, payload });
  };

  const flushPending = () => {
    while (pendingPayloads.length > 0 && !closed && !errored && ws.readyState === 1) {
      const next = pendingPayloads.shift();
      if (next) rawSend(next.payload);
    }
  };

  const close = () => {
    if (closed) return;
    closed = true;
    pendingPayloads.length = 0;
    resolveReady(false);
    try {
      if (ws.readyState === 0 || ws.readyState === 1) {
        ws.close(1000, 'done');
      }
    } catch {
      // Ignore WebSocket close error
    }
  };

  const handleOpen = () => {
    if (closed || errored) return;
    rawSend({
      setup: {
        model: modelPath,
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName },
            },
          },
        },
        systemInstruction: {
          parts: [{ text: params.systemPrompt }],
        },
        realtimeInputConfig: {
          automaticActivityDetection: { disabled: true },
          activityHandling: 'START_OF_ACTIVITY_INTERRUPTS',
        },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        tools: [
          {
            functionDeclarations: [
              {
                name: 'run_friday_command',
                description: '执行智能家居控制、音乐播放、电视遥控、查询或写入 Friday 记忆、管理日程或执行系统后台任务。',
                behavior: 'NON_BLOCKING',
                parameters: {
                  type: 'OBJECT',
                  properties: {
                    command: {
                      type: 'STRING',
                      description: '要转交给 Friday 执行的完整自然语言指令。',
                    },
                  },
                  required: ['command'],
                },
              },
              {
                name: 'end_voice_call',
                description: '当用户明确表示结束通话、退下、挂断、没事了、再见，或仅发出简短确认且无需继续对话时调用。',
                behavior: 'NON_BLOCKING',
                parameters: {
                  type: 'OBJECT',
                  properties: {
                    reason: {
                      type: 'STRING',
                      description: '结束原因，例如 user_goodbye 或 task_completed。',
                    },
                  },
                },
              },
            ],
          },
        ],
      },
    });
  };

  const handleParsedMessage = (raw: string) => {
    if (closed || !raw) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.error !== undefined) {
      errored = true;
      const errDetail = typeof msg.error === 'string'
        ? msg.error
        : JSON.stringify(msg.error).slice(0, 260);
      lastFailureReason = `服务端错误: ${sanitize(errDetail)}`;
      handlers.onError?.(`Gemini Live ${lastFailureReason}`);
      resolveReady(false);
      return;
    }

    if (msg.setupComplete !== undefined && !setupComplete) {
      setupComplete = true;
      flushPending();
      resolveReady(true);
    }

    const goAway = msg.goAway as { timeLeft?: unknown } | undefined;
    if (goAway && typeof goAway === 'object') {
      handlers.onGoAway?.(typeof goAway.timeLeft === 'string' ? goAway.timeLeft : undefined);
    }

    const toolCall = msg.toolCall as {
      functionCalls?: Array<{ id?: unknown; name?: unknown; args?: unknown }>;
    } | undefined;
    if (toolCall && Array.isArray(toolCall.functionCalls) && toolCall.functionCalls.length > 0) {
      const parsedCalls: GeminiLiveCallFunctionCall[] = [];
      for (const call of toolCall.functionCalls) {
        if (!call || typeof call.name !== 'string') continue;
        const id = typeof call.id === 'string' ? call.id : `${call.name}_${Date.now()}`;
        const args = call.args && typeof call.args === 'object' && !Array.isArray(call.args)
          ? (call.args as Record<string, unknown>)
          : {};
        parsedCalls.push({ id, name: call.name, args });
      }
      if (parsedCalls.length > 0) {
        handlers.onToolCall?.(parsedCalls);
      }
    }

    const toolCancel = msg.toolCallCancellation as { ids?: unknown } | undefined;
    if (toolCancel && Array.isArray(toolCancel.ids)) {
      const ids = toolCancel.ids.filter((id): id is string => typeof id === 'string');
      if (ids.length > 0) {
        handlers.onToolCallCancellation?.(ids);
      }
    }

    const sc = msg.serverContent as {
      interrupted?: unknown;
      turnComplete?: unknown;
      inputTranscription?: { text?: unknown };
      outputTranscription?: { text?: unknown };
      modelTurn?: { parts?: Array<{ inlineData?: { data?: unknown; mimeType?: unknown }; text?: unknown }> };
    } | undefined;
    if (!sc || typeof sc !== 'object') return;

    if (sc.interrupted === true) {
      handlers.onInterrupted?.();
    }

    if (typeof sc.inputTranscription?.text === 'string' && sc.inputTranscription.text.length > 0) {
      handlers.onInputTranscription?.(sc.inputTranscription.text);
    }

    if (typeof sc.outputTranscription?.text === 'string' && sc.outputTranscription.text.length > 0) {
      handlers.onOutputTranscription?.(sc.outputTranscription.text);
    }

    if (Array.isArray(sc.modelTurn?.parts)) {
      for (const part of sc.modelTurn.parts) {
        const inline = part?.inlineData;
        if (inline && typeof inline.data === 'string' && inline.data.length > 0) {
          const mime = typeof inline.mimeType === 'string' ? inline.mimeType.toLowerCase() : '';
          if (!mime || mime.startsWith('audio/pcm') || mime.startsWith('audio/')) {
            handlers.onAudioChunk?.(Buffer.from(inline.data, 'base64'));
          }
        }
      }
    }

    if (sc.turnComplete === true) {
      handlers.onTurnComplete?.();
    }
  };

  const handleMessage = (ev: unknown) => {
    const rawData = (ev as { data?: unknown })?.data ?? ev;
    msgChain = msgChain
      .then(async () => {
        const text = await decodeLiveWsMessage(rawData);
        if (text !== undefined) handleParsedMessage(text);
      })
      .catch(() => {});
  };

  const handleError = (ev: unknown) => {
    if (errored) return;
    errored = true;
    lastFailureReason = `连接异常: ${describeLiveWsErrorEvent(ev, sanitize)}`;
    handlers.onError?.(`Gemini Live ${lastFailureReason}`);
    resolveReady(false);
  };

  const handleClose = (ev: unknown) => {
    const wasClosed = closed;
    closed = true;
    pendingPayloads.length = 0;
    resolveReady(false);
    const closeEv = ev as { code?: unknown; reason?: unknown } | undefined;
    const code = typeof closeEv?.code === 'number' ? closeEv.code : undefined;
    const reason = typeof closeEv?.reason === 'string' ? sanitize(closeEv.reason) : undefined;
    if (!wasClosed && !lastFailureReason && (code !== 1000 || reason)) {
      lastFailureReason = `close(code=${code ?? '-'}${reason ? `, ${reason}` : ''})`;
    }
    if (!wasClosed) {
      handlers.onClose?.(code, reason);
    }
  };

  if (typeof ws.addEventListener === 'function') {
    ws.addEventListener('open', handleOpen);
    ws.addEventListener('message', handleMessage);
    ws.addEventListener('error', handleError);
    ws.addEventListener('close', handleClose);
  } else {
    ws.onopen = handleOpen;
    ws.onmessage = handleMessage;
    ws.onerror = handleError;
    ws.onclose = handleClose;
  }

  return {
    isUsable: () => !closed && !errored,
    getFailureReason: () => lastFailureReason,
    setHandlers: (events) => {
      handlers = events;
    },
    waitUntilReady: (timeoutMs = params.connectTimeoutMs ?? 3_500) => {
      if (setupComplete && !closed && !errored) return Promise.resolve(true);
      if (closed || errored) return Promise.resolve(false);
      return new Promise<boolean>((resolve) => {
        const done = (ok: boolean) => {
          clearTimeout(timer);
          readyWaiters = readyWaiters.filter((fn) => fn !== done);
          resolve(ok);
        };
        const timer = setTimeout(() => done(false), Math.max(250, timeoutMs));
        timer.unref?.();
        readyWaiters.push(done);
      });
    },
    sendActivityStart: () => {
      enqueueOrSend('control', { realtimeInput: { activityStart: {} } });
    },
    sendAudioPcm16: (pcm16kMono: Buffer) => {
      if (!pcm16kMono || pcm16kMono.length === 0) return;
      enqueueOrSend('audio', {
        realtimeInput: {
          audio: {
            data: pcm16kMono.toString('base64'),
            mimeType: `audio/pcm;rate=${LIVE_CALL_INPUT_SAMPLE_RATE}`,
          },
        },
      });
    },
    sendActivityEnd: () => {
      enqueueOrSend('control', { realtimeInput: { activityEnd: {} } });
    },
    sendClientText: (text: string, turnComplete = true) => {
      const clean = text.trim();
      if (!clean) return;
      enqueueOrSend('control', {
        clientContent: {
          turns: [{ role: 'user', parts: [{ text: clean }] }],
          turnComplete,
        },
      });
    },
    sendToolResponse: (functionResponses: GeminiLiveCallFunctionResponse[]) => {
      if (!functionResponses.length) return;
      enqueueOrSend('control', {
        toolResponse: {
          functionResponses,
        },
      });
    },
    close,
  };
}

const EXIT_PHRASE_RE =
  /^(?:(?:好(?:的|了|啦)?|行(?:了|吧)?|嗯+|哦+)[，,\s]*)?(?:[退推]一?下|挂断(?:通话)?|挂了|结束(?:通话|对话)|关闭(?:通话|实时语音)|没事了?|没别的事了?|不用了?|不要了?|先这样|就这样|再见|拜拜|别说了|闭嘴|晚安)(?:吧|呗|啦|咯|呀|啊|了)*(?:[，,\s]*(?:谢谢|感谢|辛苦了?))?$/i;

/** Recognize spoken hangup/silence phrases during a live call without tripping on casual acknowledgements. */
export function isLiveCallExitTranscript(text: string): boolean {
  const clean = stripTrailingPunctuation(text);
  if (!clean) return false;
  if (isXiaoaiSilenceCommand(clean)) return true;
  return EXIT_PHRASE_RE.test(clean);
}

export type LiveCallState =
  | 'listening_idle'
  | 'verifying_speech'
  | 'streaming_user'
  | 'model_responding'
  | 'closing'
  | 'closed';

export interface LiveCallSpeakerGateLike {
  isActive: (channel: ImChannelConfig, target: XiaoaiSshTarget) => boolean;
  isBypassed?: (channelId: string, targetId: string) => boolean;
  verifyUtterance: (params: {
    channel: ImChannelConfig;
    target: XiaoaiSshTarget;
    keyword: string;
    samples: Float32Array;
    sampleRate: number;
    wakeVerified?: boolean;
  }) => {
    matched: boolean;
    speaker?: XiaoaiMatchedSpeaker;
    score: number;
    threshold: number;
    reason?: string;
    samples?: Float32Array;
    trimmed?: boolean;
  };
  verifyUtteranceAsync?: (params: {
    channel: ImChannelConfig;
    target: XiaoaiSshTarget;
    keyword: string;
    samples: Float32Array;
    sampleRate: number;
    wakeVerified?: boolean;
  }) => Promise<{
    matched: boolean;
    speaker?: XiaoaiMatchedSpeaker;
    score: number;
    threshold: number;
    reason?: string;
    samples?: Float32Array;
    trimmed?: boolean;
  }>;
}

export interface LiveCallVadLike {
  isSpeech: (samples: Float32Array, sampleRate: number) => boolean;
  observeAmbient?: (samples: Float32Array, precomputedRms?: number) => void;
  reset: () => void;
}

export interface LiveCallDenoiserLike {
  isModelReady: () => boolean;
  denoiseAsync: (samples: Float32Array, sampleRate: number) => Promise<Float32Array>;
}

export interface XiaoaiLiveCallControllerOptions {
  channel: ImChannelConfig;
  target: XiaoaiSshTarget;
  session: XiaoaiLiveCallSessionLike;
  player: XiaoaiLivePcmPlayerLike;
  speakerGate?: LiveCallSpeakerGateLike;
  audioDecisionGate?: XiaoaiAudioDecisionGate;
  /** Cloud endpoint_probe is off by default (RTT on low-power WAN hosts exceeds silence cutoffs). */
  enableCloudEndpointProbe?: boolean;
  denoiserManager?: LiveCallDenoiserLike;
  vad?: LiveCallVadLike;
  speechRmsThreshold?: number;
  wakeDoa?: number;
  wakeSpeaker?: XiaoaiMatchedSpeaker;
  ambientRms?: number;
  sampleRate?: number;
  initialWaitTimeoutMs?: number;
  idleHangupTimeoutMs?: number;
  noisyRoomRejectLimit?: number;
  noisyRoomGraceMs?: number;
  maxCallDurationMs?: number;
  maxNoOwnerActivityMs?: number;
  verifyBufferMs?: number;
  idleVerifyBufferMs?: number;
  endSilenceMs?: number;
  endpointProbeSilenceMs?: number;
  endpointExtendSilenceMs?: number;
  maxUtteranceMs?: number;
  responseTimeoutMs?: number;
  bargeInMinThreshold?: number;
  lockedAzimuthToleranceDeg?: number;
  midStreamCheckIntervalMs?: number;
  getRecentTurns?: () => VoiceTurnContextItem[];
  onRunCommand: (command: string) => Promise<{
    ok: boolean;
    result: string;
    endCall?: boolean;
    silentEndCall?: boolean;
    endReason?: string;
    persisted?: boolean;
  }>;
  onTurnTranscript?: (event: {
    userText: string;
    assistantText: string;
    speaker?: XiaoaiMatchedSpeaker;
    persistedViaTool?: boolean;
  }) => void | Promise<void>;
  onPhaseChange?: (phase: 'listening' | 'thinking' | 'speaking' | 'idle') => void;
  onEnded?: (reason: string) => void;
  onLog?: (message: string) => void;
}

function concatSamples(chunks: readonly Float32Array[]): Float32Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Float32Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function concatTrailing(chunks: readonly Float32Array[], maxSamples: number): Float32Array {
  let total = 0;
  const selected: Float32Array[] = [];
  for (let i = chunks.length - 1; i >= 0 && total < maxSamples; i--) {
    const c = chunks[i]!;
    selected.unshift(c);
    total += c.length;
  }
  const merged = concatSamples(selected);
  return merged.length > maxSamples ? merged.subarray(merged.length - maxSamples) : merged;
}

function concatSpeechWindowForProbe(
  chunks: readonly Float32Array[],
  trailingSilenceSamples: number,
  keepTailSilenceSamples: number,
  maxSamples: number,
): Float32Array {
  const trimSamples = Math.max(0, trailingSilenceSamples - keepTailSilenceSamples);
  const merged = concatTrailing(chunks, maxSamples + trimSamples);
  if (trimSamples <= 0 || merged.length <= trimSamples) {
    return merged.length > maxSamples ? merged.subarray(merged.length - maxSamples) : merged;
  }
  const trimmed = merged.subarray(0, merged.length - trimSamples);
  return trimmed.length > maxSamples ? trimmed.subarray(trimmed.length - maxSamples) : trimmed;
}

function resolveEnvMs(name: string, fallbackMs: number, minMs: number, maxMs: number): number {
  const raw = Number(resolveEnv(name));
  if (Number.isFinite(raw) && raw >= minMs && raw <= maxMs) {
    return Math.round(raw);
  }
  return fallbackMs;
}

/**
 * Full-duplex living-room call controller driving manual Gemini Live activity frames,
 * local 3D-Speaker voiceprint & DOA gating against TV/strangers, instant barge-in,
 * noisy-room circuit breaking, and strict idle hangup limits.
 */
export class XiaoaiLiveCallController {
  private readonly channel: ImChannelConfig;
  private readonly target: XiaoaiSshTarget;
  private readonly session: XiaoaiLiveCallSessionLike;
  private readonly player: XiaoaiLivePcmPlayerLike;
  private readonly speakerGate?: LiveCallSpeakerGateLike;
  private readonly audioDecisionGate?: XiaoaiAudioDecisionGate;
  private readonly enableCloudEndpointProbe: boolean;
  private readonly denoiserManager?: LiveCallDenoiserLike;
  private readonly vad?: LiveCallVadLike;
  private readonly speechRmsThreshold: number;
  private readonly wakeDoa?: number;
  private readonly sampleRate: number;
  private readonly initialWaitTimeoutMs: number;
  private readonly idleHangupTimeoutMs: number;
  private readonly noisyRoomRejectLimit: number;
  private readonly noisyRoomGraceMs: number;
  private readonly maxCallDurationMs: number;
  private readonly maxNoOwnerActivityMs: number;
  private readonly verifyBufferSamples: number;
  private readonly idleVerifyBufferSamples: number;
  private readonly verifyExtendedSamples: number;
  private readonly endSilenceSamples: number;
  private readonly endpointProbeSilenceSamples: number;
  private readonly endpointExtendSilenceSamples: number;
  private readonly endpointProbeGraceSamples: number;
  private readonly maxUtteranceSamples: number;
  private readonly preRollSamplesLimit: number;
  private readonly responseTimeoutMs: number;
  private readonly bargeInMinThreshold: number;
  private readonly lockedAzimuthToleranceDeg: number;
  private readonly midStreamCheckIntervalSamples: number;
  private readonly midStreamWindowSamples: number;
  private readonly getRecentTurns?: () => VoiceTurnContextItem[];
  private readonly onRunCommand: XiaoaiLiveCallControllerOptions['onRunCommand'];
  private readonly onTurnTranscript?: XiaoaiLiveCallControllerOptions['onTurnTranscript'];
  private readonly onPhaseChange?: XiaoaiLiveCallControllerOptions['onPhaseChange'];
  private readonly onEnded?: XiaoaiLiveCallControllerOptions['onEnded'];
  private readonly onLog?: XiaoaiLiveCallControllerOptions['onLog'];

  private readonly encoder: StreamingPcmEncoder;
  private state: LiveCallState = 'listening_idle';
  private closed = false;
  private activeSpeaker?: XiaoaiMatchedSpeaker;
  private ambientRms: number;

  private preRollChunks: Float32Array[] = [];
  private preRollSamples = 0;

  private verifyEpoch = 0;
  private verifyOrigin: 'idle' | 'barge_in' = 'idle';
  private verifyPreRoll: Float32Array[] = [];
  private verifyChunks: Float32Array[] = [];
  private verifySamples = 0;
  private verifyExtended = false;
  private verifySilenceSamples = 0;
  private verifyLastDoa?: number;
  private verifyInFlight = false;
  private verifyTriggeredRefRms = 0;

  private streamingChunks: Float32Array[] = [];
  private streamingSamples = 0;
  private lastSentAudioSamples = 0;
  private streamingSilenceSamples = 0;
  private streamingTurnEpoch = 0;
  private streamingPauseEpoch = 0;
  private endpointProbeInFlight = false;
  private endpointProbesUsed = 0;
  private endpointProbedThisPause = false;
  private dynamicEndSilenceSamples = 0;
  private lastMidCheckSamples = 0;
  private midCheckFailStreak = 0;
  private midCheckInFlight = false;
  private noGateBargeInSamples = 0;
  private noGateBargeInChunks: Float32Array[] = [];
  private readonly liveTurnHistory: VoiceTurnContextItem[] = [];

  private consecutiveRejects = 0;
  private pendingEndCall = false;
  private inFlightToolCalls = 0;
  private turnInFlight = false;
  private currentTurnUserText = '';
  private currentTurnAssistantText = '';
  private currentTurnProducedAudio = false;
  private currentTurnPersistedViaTool = false;
  private consecutiveResponseTimeouts = 0;
  private readonly cancelledToolIds = new Set<string>();
  private turnCompletionChain: Promise<void> = Promise.resolve();

  private idleTimer?: ReturnType<typeof setTimeout>;
  private idleDeadlineAt = 0;
  private maxCallTimer?: ReturnType<typeof setTimeout>;
  private noOwnerTimer?: ReturnType<typeof setTimeout>;
  private responseTimer?: ReturnType<typeof setTimeout>;
  private endCallSafetyTimer?: ReturnType<typeof setTimeout>;

  constructor(options: XiaoaiLiveCallControllerOptions) {
    this.channel = options.channel;
    this.target = options.target;
    this.session = options.session;
    this.player = options.player;
    this.speakerGate = options.speakerGate;
    this.audioDecisionGate = options.audioDecisionGate;
    this.enableCloudEndpointProbe = options.enableCloudEndpointProbe ?? false;
    this.denoiserManager = options.denoiserManager;
    this.vad = options.vad;
    this.speechRmsThreshold = options.speechRmsThreshold ?? 0.008;
    this.wakeDoa = options.wakeDoa;
    this.activeSpeaker = options.wakeSpeaker;
    this.ambientRms = options.ambientRms ?? 0;
    this.sampleRate = Math.max(8_000, Math.round(options.sampleRate ?? LIVE_CALL_INPUT_SAMPLE_RATE));

    const msToSamples = (ms: number) => Math.max(1, Math.round((ms / 1000) * this.sampleRate));

    this.initialWaitTimeoutMs = options.initialWaitTimeoutMs ?? 7_000;
    this.idleHangupTimeoutMs = options.idleHangupTimeoutMs ?? 10_000;
    this.noisyRoomRejectLimit = Math.max(1, options.noisyRoomRejectLimit ?? 4);
    this.noisyRoomGraceMs = options.noisyRoomGraceMs ?? 3_500;
    this.maxCallDurationMs = options.maxCallDurationMs
      ?? resolveEnvMs('FRIDAY_XIAOAI_LIVE_MAX_DURATION_MS', 180_000, 15_000, 900_000);
    this.maxNoOwnerActivityMs = options.maxNoOwnerActivityMs ?? 60_000;
    const baseVerifyMs = options.verifyBufferMs ?? 500;
    const resolvedIdleVerifyMs = options.idleVerifyBufferMs
      ?? (options.verifyBufferMs !== undefined
        ? options.verifyBufferMs
        : (options.audioDecisionGate?.isEnabled() ? DEFAULT_IDLE_AUDIO_GATE_VERIFY_MS : baseVerifyMs));
    this.verifyBufferSamples = msToSamples(baseVerifyMs);
    this.idleVerifyBufferSamples = msToSamples(resolvedIdleVerifyMs);
    this.verifyExtendedSamples = Math.round(Math.max(this.verifyBufferSamples, this.idleVerifyBufferSamples) * 1.9);
    this.endSilenceSamples = msToSamples(options.endSilenceMs ?? 700);
    this.dynamicEndSilenceSamples = this.endSilenceSamples;
    this.endpointProbeSilenceSamples = msToSamples(options.endpointProbeSilenceMs ?? DEFAULT_ENDPOINT_PROBE_SILENCE_MS);
    this.endpointExtendSilenceSamples = msToSamples(options.endpointExtendSilenceMs ?? DEFAULT_ENDPOINT_EXTEND_SILENCE_MS);
    this.endpointProbeGraceSamples = msToSamples(200);
    this.maxUtteranceSamples = msToSamples(options.maxUtteranceMs ?? 12_000);
    this.preRollSamplesLimit = msToSamples(200);
    this.responseTimeoutMs = options.responseTimeoutMs ?? 12_000;
    this.bargeInMinThreshold = options.bargeInMinThreshold ?? 0.34;
    this.lockedAzimuthToleranceDeg = options.lockedAzimuthToleranceDeg ?? 60;
    this.midStreamCheckIntervalSamples = msToSamples(options.midStreamCheckIntervalMs ?? 1_200);
    this.midStreamWindowSamples = msToSamples(1_000);
    this.getRecentTurns = options.getRecentTurns;

    this.onRunCommand = options.onRunCommand;
    this.onTurnTranscript = options.onTurnTranscript;
    this.onPhaseChange = options.onPhaseChange;
    this.onEnded = options.onEnded;
    this.onLog = options.onLog;

    this.encoder = new StreamingPcmEncoder(Math.round(this.sampleRate * 0.1));

    this.bindSessionEvents();
    this.armHardCallTimers();
  }

  getState(): LiveCallState {
    return this.state;
  }

  private log(msg: string): void {
    this.onLog?.(msg);
  }

  private setPhase(phase: 'listening' | 'thinking' | 'speaking' | 'idle'): void {
    try {
      this.onPhaseChange?.(phase);
    } catch {
      // Ignore UI observer failure
    }
  }

  private isSpeakerGateEnforced(): boolean {
    if (!this.speakerGate) return false;
    if (this.speakerGate.isBypassed?.(this.channel.id, this.target.id)) return false;
    return this.speakerGate.isActive(this.channel, this.target);
  }

  private armHardCallTimers(): void {
    this.maxCallTimer = setTimeout(() => {
      this.log(`通话达到最大时长上限 (${this.maxCallDurationMs}ms)，自动挂断`);
      this.close('max_duration');
    }, this.maxCallDurationMs);
    this.maxCallTimer.unref?.();
    this.resetNoOwnerTimer();
  }

  private resetNoOwnerTimer(): void {
    if (this.noOwnerTimer) {
      clearTimeout(this.noOwnerTimer);
    }
    if (this.closed) return;
    this.noOwnerTimer = setTimeout(() => {
      this.log(`超过 ${this.maxNoOwnerActivityMs}ms 无本人有效交互，自动挂断`);
      this.close('no_owner_activity');
    }, this.maxNoOwnerActivityMs);
    this.noOwnerTimer.unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    this.idleDeadlineAt = 0;
  }

  private armIdleTimer(timeoutMs: number, reason: 'initial_timeout' | 'idle_timeout'): void {
    if (this.closed || this.inFlightToolCalls > 0 || this.turnInFlight) return;
    this.clearIdleTimer();
    const safeMs = Math.max(200, Math.round(timeoutMs));
    this.idleDeadlineAt = Date.now() + safeMs;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      this.idleDeadlineAt = 0;
      if (this.closed || this.inFlightToolCalls > 0) return;
      this.log(`连续 ${safeMs}ms 未检测到本人有效发言，自动退出实时通话`);
      this.close(reason);
    }, safeMs);
    this.idleTimer.unref?.();
  }

  private clampIdleTimerForNoisyRoom(): void {
    if (!this.idleTimer || this.idleDeadlineAt <= 0 || this.closed) return;
    const cappedDeadline = Date.now() + this.noisyRoomGraceMs;
    if (cappedDeadline < this.idleDeadlineAt) {
      const remainingMs = Math.max(150, cappedDeadline - Date.now());
      this.log(`嘈杂环境连续拒识 (${this.consecutiveRejects} 次)，收窄静默挂断至 ${remainingMs}ms`);
      this.armIdleTimer(remainingMs, 'idle_timeout');
    }
  }

  private clearResponseTimer(): void {
    if (this.responseTimer) {
      clearTimeout(this.responseTimer);
      this.responseTimer = undefined;
    }
  }

  private armResponseTimer(): void {
    this.clearResponseTimer();
    if (this.closed) return;
    this.responseTimer = setTimeout(() => {
      this.responseTimer = undefined;
      if (this.closed || this.state !== 'model_responding') return;
      if (this.player.isPlaying() || this.inFlightToolCalls > 0) return;
      if (this.pendingEndCall) {
        this.close('model_end_call');
        return;
      }
      const inTxPreview = this.currentTurnUserText.trim().slice(0, 60);
      const sentMs = Math.round((this.lastSentAudioSamples / this.sampleRate) * 1000);
      if (
        !this.currentTurnProducedAudio
        && !this.currentTurnAssistantText.trim()
        && this.consecutiveResponseTimeouts === 0
        && this.session.isUsable()
      ) {
        this.consecutiveResponseTimeouts++;
        this.resetTurnBuffers();
        this.turnInFlight = false;
        this.state = 'listening_idle';
        this.setPhase('listening');
        this.armIdleTimer(this.idleHangupTimeoutMs, 'idle_timeout');
        this.log(`模型本轮静默未回复 (${this.responseTimeoutMs}ms, inTx=${JSON.stringify(inTxPreview)}, sentMs=${sentMs})，恢复待听状态`);
        return;
      }
      this.log(`等待模型响应超时 (${this.responseTimeoutMs}ms, inTx=${JSON.stringify(inTxPreview)}, sentMs=${sentMs})，退出实时通话`);
      this.close('response_timeout');
    }, this.responseTimeoutMs);
    this.responseTimer.unref?.();
  }

  private armEndCallSafetyTimer(): void {
    if (this.endCallSafetyTimer) {
      clearTimeout(this.endCallSafetyTimer);
    }
    if (this.closed) return;
    this.endCallSafetyTimer = setTimeout(() => {
      this.endCallSafetyTimer = undefined;
      if (!this.closed) {
        this.close('model_end_call');
      }
    }, 2_500);
    this.endCallSafetyTimer.unref?.();
  }

  private bindSessionEvents(): void {
    this.session.setHandlers({
      onAudioChunk: (pcm24kMono) => {
        if (this.closed) return;
        this.clearResponseTimer();
        this.consecutiveResponseTimeouts = 0;
        this.currentTurnProducedAudio = true;
        this.turnInFlight = true;
        this.setPhase('speaking');
        this.player.writePcm(pcm24kMono);
      },
      onInputTranscription: (text) => {
        if (this.closed || !text) return;
        this.currentTurnUserText += text;
        const latestClause = this.currentTurnUserText
          .split(/[，,。！!？?\n]+/)
          .map((part) => part.trim())
          .filter(Boolean)
          .at(-1) ?? '';
        if (
          isXiaoaiSilenceCommand(this.currentTurnUserText)
          || isXiaoaiSilenceCommand(latestClause)
          || isXiaoaiSilenceCommand(text)
        ) {
          this.log(`检测到即时静音指令 ${JSON.stringify(this.currentTurnUserText)}，立即中止`);
          this.player.interrupt();
          this.close('silence_command');
          return;
        }
        if (isLiveCallExitTranscript(this.currentTurnUserText) || isLiveCallExitTranscript(text)) {
          this.pendingEndCall = true;
        }
      },
      onOutputTranscription: (text) => {
        if (this.closed || !text) return;
        this.clearResponseTimer();
        this.consecutiveResponseTimeouts = 0;
        this.currentTurnAssistantText += text;
      },
      onInterrupted: () => {
        if (this.closed) return;
        this.player.interrupt();
      },
      onTurnComplete: () => {
        if (this.closed) return;
        this.clearResponseTimer();
        this.consecutiveResponseTimeouts = 0;
        this.turnCompletionChain = this.turnCompletionChain
          .then(() => this.handleTurnComplete())
          .catch(() => {});
      },
      onToolCall: (calls) => {
        if (this.closed) return;
        this.clearResponseTimer();
        this.consecutiveResponseTimeouts = 0;
        for (const call of calls) {
          void this.handleToolCall(call);
        }
      },
      onToolCallCancellation: (ids) => {
        for (const id of ids) {
          this.cancelledToolIds.add(id);
        }
      },
      onGoAway: (timeLeft) => {
        this.log(`收到 Gemini GoAway 通知 (${timeLeft ?? 'unknown'})`);
        this.pendingEndCall = true;
      },
      onError: (message) => {
        this.log(message);
        if (!this.closed) {
          this.close('session_error');
        }
      },
      onClose: (code, reason) => {
        if (!this.closed) {
          this.log(`Gemini Live 会话断开 (code=${code ?? '-'}${reason ? `, ${reason}` : ''})`);
          this.close('session_closed');
        }
      },
    });
  }

  private resetTurnBuffers(): void {
    this.currentTurnUserText = '';
    this.currentTurnAssistantText = '';
    this.currentTurnProducedAudio = false;
    this.currentTurnPersistedViaTool = false;
  }

  private flushTurnTranscript(opts?: { allowAudioOnlyFallback?: boolean }): void {
    const invisibleRe = /[\u200B-\u200D\u2060\uFEFF]/g;
    const userText = this.currentTurnUserText.replace(invisibleRe, '').trim();
    const rawAssistantText = this.currentTurnAssistantText.replace(invisibleRe, '').trim();
    const producedAudio = this.currentTurnProducedAudio;
    const persistedViaTool = this.currentTurnPersistedViaTool;
    this.resetTurnBuffers();
    const silenceMarkerRe =
      /(?:<no\s+speech(?:\s+detected)?>|<silence>|<noise>|\[no\s+speech(?:\s+detected)?\]|\[silence\]|\[noise\]|\{pause\}|\{silence\})/gi;
    const hadSilenceMarker = silenceMarkerRe.test(rawAssistantText);
    const assistantText = (hadSilenceMarker
      ? rawAssistantText.replace(silenceMarkerRe, '')
      : rawAssistantText)
      .replace(invisibleRe, '')
      .trim();
    if (hadSilenceMarker && !assistantText) return;
    if (!assistantText && (!producedAudio || opts?.allowAudioOnlyFallback === false)) return;
    if (!userText && !assistantText) return;
    if (userText) {
      this.liveTurnHistory.push({ role: 'user', text: userText.slice(0, 140) });
    }
    if (assistantText) {
      this.liveTurnHistory.push({ role: 'assistant', text: assistantText.slice(0, 140) });
    }
    while (this.liveTurnHistory.length > 4) {
      this.liveTurnHistory.shift();
    }
    void Promise.resolve(
      this.onTurnTranscript?.({
        userText,
        assistantText,
        ...(this.activeSpeaker ? { speaker: this.activeSpeaker } : {}),
        ...(persistedViaTool ? { persistedViaTool: true } : {}),
      }),
    ).catch(() => {});
  }

  private clearVerifyBuffers(): void {
    this.verifyInFlight = false;
    this.verifyPreRoll = [];
    this.verifyChunks = [];
    this.verifySamples = 0;
    this.verifyExtended = false;
    this.verifySilenceSamples = 0;
    this.verifyLastDoa = undefined;
    this.preRollChunks = [];
    this.preRollSamples = 0;
  }

  private async handleTurnComplete(): Promise<void> {
    if (this.closed) return;
    await this.player.finishTurn();
    if (this.closed) return;

    this.turnInFlight = false;
    if (this.inFlightToolCalls > 0) {
      return;
    }
    this.flushTurnTranscript();
    if (this.closed) return;

    if (this.pendingEndCall) {
      this.close('model_end_call');
      return;
    }

    if (this.state === 'verifying_speech' && this.verifyOrigin === 'barge_in' && !this.verifyInFlight) {
      this.verifyEpoch++;
      this.clearVerifyBuffers();
      this.consecutiveRejects = 0;
      this.state = 'listening_idle';
      this.setPhase('listening');
      this.armIdleTimer(this.idleHangupTimeoutMs, 'idle_timeout');
      return;
    }

    if (this.state === 'model_responding') {
      this.consecutiveRejects = 0;
      this.state = 'listening_idle';
      this.setPhase('listening');
      this.armIdleTimer(this.idleHangupTimeoutMs, 'idle_timeout');
    }
  }

  private async handleToolCall(call: GeminiLiveCallFunctionCall): Promise<void> {
    if (this.closed) return;

    if (call.name === 'end_voice_call') {
      const reason = typeof call.args.reason === 'string' ? call.args.reason.trim() : 'user_goodbye';
      this.log(`模型请求结束通话 (${reason || 'user_goodbye'})`);
      this.pendingEndCall = true;
      this.session.sendToolResponse([
        {
          id: call.id,
          name: call.name,
          response: { ok: true, closing: true },
          scheduling: 'SILENT',
        },
      ]);
      this.armEndCallSafetyTimer();
      if (!this.turnInFlight && !this.player.isPlaying() && this.state === 'listening_idle') {
        this.close('model_end_call');
      }
      return;
    }

    if (call.name === 'run_friday_command') {
      const command = typeof call.args.command === 'string' ? call.args.command.trim() : '';
      if (!command) {
        this.session.sendToolResponse([
          {
            id: call.id,
            name: call.name,
            response: { ok: false, error: 'command 不能为空' },
            scheduling: 'WHEN_IDLE',
          },
        ]);
        return;
      }

      this.inFlightToolCalls++;
      this.clearIdleTimer();
      this.setPhase('thinking');
      let outcome: {
        ok: boolean;
        result: string;
        endCall?: boolean;
        silentEndCall?: boolean;
        endReason?: string;
        persisted?: boolean;
      };
      try {
        outcome = await this.onRunCommand(command);
      } catch (err) {
        outcome = { ok: false, result: err instanceof Error ? err.message : '指令执行失败' };
      } finally {
        this.inFlightToolCalls = Math.max(0, this.inFlightToolCalls - 1);
      }

      if (this.closed || this.cancelledToolIds.has(call.id)) {
        this.cancelledToolIds.delete(call.id);
        return;
      }
      if (outcome.persisted) {
        this.currentTurnPersistedViaTool = true;
      }
      if (outcome.silentEndCall) {
        this.pendingEndCall = true;
        this.session.sendToolResponse([
          {
            id: call.id,
            name: call.name,
            response: {
              ok: outcome.ok,
              result: outcome.result,
            },
            scheduling: 'SILENT',
          },
        ]);
        this.player.interrupt();
        this.close(outcome.endReason ?? 'model_end_call');
        return;
      }
      if (outcome.endCall) {
        this.pendingEndCall = true;
      }

      this.session.sendToolResponse([
        {
          id: call.id,
          name: call.name,
          response: {
            ok: outcome.ok,
            result: outcome.result,
          },
          scheduling: 'WHEN_IDLE',
        },
      ]);

      if (this.state === 'listening_idle' && this.inFlightToolCalls === 0) {
        this.state = 'model_responding';
      }
      if (this.state === 'model_responding') {
        this.armResponseTimer();
      }
      if (this.pendingEndCall && !this.turnInFlight && !this.player.isPlaying()) {
        this.armEndCallSafetyTimer();
      }
      return;
    }

    this.session.sendToolResponse([
      {
        id: call.id,
        name: call.name,
        response: { ok: false, error: `未知工具 ${call.name}` },
        scheduling: 'WHEN_IDLE',
      },
    ]);
  }

  /**
   * Seed the initial turn after wake:
   * - `preVerifiedChunks`: one-breath speech captured during wake probe
   * - `initialText`: ASR-rescue remainder phrase
   * - neither: two-step wake waiting in `listening_idle` for 7s
   */
  seedInitialTurn(options?: {
    preVerifiedChunks?: readonly Float32Array[];
    initialText?: string;
  }): void {
    if (this.closed) return;

    if (options?.preVerifiedChunks && options.preVerifiedChunks.length > 0) {
      this.clearIdleTimer();
      this.resetNoOwnerTimer();
      this.state = 'streaming_user';
      this.streamingChunks = [...options.preVerifiedChunks];
      this.streamingSamples = 0;
      this.lastSentAudioSamples = 0;
      for (const c of this.streamingChunks) {
        this.streamingSamples += c.length;
      }
      this.streamingSilenceSamples = 0;
      this.streamingTurnEpoch++;
      this.streamingPauseEpoch++;
      this.endpointProbeInFlight = false;
      this.endpointProbesUsed = 0;
      this.endpointProbedThisPause = false;
      this.dynamicEndSilenceSamples = this.endSilenceSamples;
      this.lastMidCheckSamples = 0;
      this.midCheckFailStreak = 0;
      this.midCheckInFlight = false;
      this.setPhase('listening');
      this.session.sendActivityStart();
      this.pushToEncoderAndSend(this.streamingChunks);
      return;
    }

    if (options?.initialText?.trim()) {
      const clean = options.initialText.trim();
      if (isXiaoaiSilenceCommand(clean)) {
        this.log(`检测到初始静音指令 ${JSON.stringify(clean)}，立即中止`);
        this.player.interrupt();
        this.close('silence_command');
        return;
      }
      this.clearIdleTimer();
      this.resetNoOwnerTimer();
      this.state = 'model_responding';
      this.turnInFlight = true;
      this.lastSentAudioSamples = 0;
      this.currentTurnUserText = clean;
      this.setPhase('thinking');
      this.session.sendClientText(clean, true);
      this.armResponseTimer();
      return;
    }

    this.state = 'listening_idle';
    this.setPhase('listening');
    this.armIdleTimer(this.initialWaitTimeoutMs, 'initial_timeout');
  }

  private pushPreRoll(samples: Float32Array): void {
    this.preRollChunks.push(samples);
    this.preRollSamples += samples.length;
    while (this.preRollSamples > this.preRollSamplesLimit && this.preRollChunks.length > 1) {
      const removed = this.preRollChunks.shift();
      if (removed) this.preRollSamples -= removed.length;
    }
  }

  private pushToEncoderAndSend(chunks: readonly Float32Array[]): void {
    for (const chunk of chunks) {
      if (chunk.length === 0) continue;
      for (const pkt of this.encoder.push(chunk)) {
        this.session.sendAudioPcm16(pkt);
      }
    }
  }

  private beginUserStreaming(initialChunks: readonly Float32Array[], fromBargeIn: boolean): void {
    if (this.closed) return;
    if (fromBargeIn) {
      this.player.interrupt();
      this.clearResponseTimer();
      this.turnInFlight = false;
      this.flushTurnTranscript();
    }
    this.clearIdleTimer();
    this.consecutiveRejects = 0;
    this.resetNoOwnerTimer();
    this.state = 'streaming_user';
    this.streamingChunks = [...initialChunks];
    this.streamingSamples = 0;
    this.lastSentAudioSamples = 0;
    for (const c of this.streamingChunks) {
      this.streamingSamples += c.length;
    }
    this.streamingSilenceSamples = 0;
    this.streamingTurnEpoch++;
    this.streamingPauseEpoch++;
    this.endpointProbeInFlight = false;
    this.endpointProbesUsed = 0;
    this.endpointProbedThisPause = false;
    this.dynamicEndSilenceSamples = this.endSilenceSamples;
    this.lastMidCheckSamples = 0;
    this.midCheckFailStreak = 0;
    this.midCheckInFlight = false;
    this.noGateBargeInSamples = 0;
    this.noGateBargeInChunks = [];
    this.setPhase('listening');
    this.session.sendActivityStart();
    this.pushToEncoderAndSend(this.streamingChunks);
  }

  private finishUserStreaming(reason: string): void {
    if (this.closed || this.state !== 'streaming_user') return;
    this.verifyEpoch++;
    this.streamingTurnEpoch++;
    this.streamingPauseEpoch++;
    this.endpointProbeInFlight = false;
    this.endpointProbesUsed = 0;
    this.endpointProbedThisPause = false;
    this.dynamicEndSilenceSamples = this.endSilenceSamples;
    this.clearVerifyBuffers();
    const rem = this.encoder.flushRemaining();
    if (rem && rem.length > 0) {
      this.session.sendAudioPcm16(rem);
    }
    this.session.sendActivityEnd();
    this.lastSentAudioSamples = this.streamingSamples;
    this.streamingChunks = [];
    this.streamingSamples = 0;
    this.streamingSilenceSamples = 0;
    this.state = 'model_responding';
    this.turnInFlight = true;
    this.setPhase('thinking');
    this.armResponseTimer();
    if (reason !== 'silence') {
      this.log(`结束本轮拾音 (${reason})`);
    }
  }

  private async evaluateSpeaker(
    samples: Float32Array,
    opts?: { wakeVerified?: boolean },
  ): Promise<{
    matched: boolean;
    score: number;
    threshold: number;
    reason?: string;
    speaker?: XiaoaiMatchedSpeaker;
  }> {
    const gate = this.speakerGate;
    if (!gate) {
      return { matched: true, score: 1, threshold: 0 };
    }
    const params = {
      channel: this.channel,
      target: this.target,
      keyword: '实时通话',
      samples,
      sampleRate: this.sampleRate,
      wakeVerified: opts?.wakeVerified ?? false,
    };
    return gate.verifyUtteranceAsync
      ? await gate.verifyUtteranceAsync(params)
      : gate.verifyUtterance(params);
  }

  private restoreAfterVerifyFailure(origin: 'idle' | 'barge_in'): void {
    if (this.closed) return;
    if (origin === 'barge_in' && (this.turnInFlight || this.player.isPlaying() || this.inFlightToolCalls > 0)) {
      this.state = 'model_responding';
      return;
    }
    if (this.pendingEndCall && this.inFlightToolCalls === 0) {
      this.close('model_end_call');
      return;
    }
    this.state = 'listening_idle';
    this.setPhase('listening');
    if (!this.idleTimer && this.inFlightToolCalls === 0) {
      this.armIdleTimer(this.idleHangupTimeoutMs, 'idle_timeout');
    }
  }

  private collectRecentTurns(): VoiceTurnContextItem[] {
    const out: VoiceTurnContextItem[] = [];
    try {
      const external = this.getRecentTurns?.() ?? [];
      for (const item of external.slice(-2)) {
        if (item?.text?.trim()) out.push(item);
      }
    } catch {
      // Ignore context lookup errors
    }
    for (const item of this.liveTurnHistory) {
      out.push(item);
    }
    return out.slice(-4);
  }

  private async runEndpointProbe(
    turnEpoch: number,
    pauseEpoch: number,
    probeAudio: Float32Array,
    silenceSoFarMs: number,
  ): Promise<void> {
    const gate = this.audioDecisionGate;
    if (!gate?.isEnabled()) {
      this.endpointProbeInFlight = false;
      return;
    }
    try {
      const verdict = await gate.evaluate({
        stage: 'endpoint_probe',
        mode: 'live_call',
        samples: probeAudio,
        sampleRate: this.sampleRate,
        silenceSoFarMs,
        recentTurns: this.collectRecentTurns(),
        speaker: this.activeSpeaker,
      });
      if (
        this.closed
        || this.state !== 'streaming_user'
        || this.streamingTurnEpoch !== turnEpoch
        || this.streamingPauseEpoch !== pauseEpoch
      ) {
        return;
      }
      this.log(`[audio-decision] ${verdict.summary}`);
      if (verdict.endpointAction === 'early_end') {
        this.finishUserStreaming('audio_decision_early_end');
        return;
      }
      if (verdict.endpointAction === 'extend') {
        this.dynamicEndSilenceSamples = Math.max(this.endSilenceSamples, this.endpointExtendSilenceSamples);
      }
    } catch (err) {
      this.log(`[audio-decision] endpoint_probe 异常: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (this.streamingTurnEpoch === turnEpoch) {
        this.endpointProbeInFlight = false;
      }
    }
  }

  private async runSpeechVerification(
    epoch: number,
    origin: 'idle' | 'barge_in',
    refRmsAtTrigger: number,
  ): Promise<void> {
    try {
      const candidate = concatSamples([...this.verifyPreRoll, ...this.verifyChunks]);
      const gateEnforced = this.isSpeakerGateEnforced();
      let matchedSpeaker: XiaoaiMatchedSpeaker | undefined = this.activeSpeaker;

      if (gateEnforced) {
        const useWakeRelief = origin !== 'barge_in' && Boolean(this.activeSpeaker);
        let verdict = await this.evaluateSpeaker(candidate, { wakeVerified: useWakeRelief });
        if (this.closed || this.verifyEpoch !== epoch || this.state !== 'verifying_speech') {
          return;
        }

        const requiredThreshold = origin === 'barge_in'
          ? Math.max(verdict.threshold, this.bargeInMinThreshold)
          : (verdict.threshold > 0 ? Math.max(verdict.threshold, 0.28) : verdict.threshold);
        let passed = verdict.matched && verdict.score >= requiredThreshold;

        if (
          !passed
          && verdict.reason !== 'too_short'
          && verdict.reason !== 'extract_failed'
          && this.denoiserManager?.isModelReady()
          && (
            (origin === 'barge_in' && refRmsAtTrigger >= 0.0005 && verdict.score >= 0.16)
            || (origin === 'idle' && verdict.score >= 0.14)
          )
        ) {
          const denoised = await this.denoiserManager.denoiseAsync(candidate, this.sampleRate).catch(() => undefined);
          if (this.closed || this.verifyEpoch !== epoch || this.state !== 'verifying_speech') {
            return;
          }
          if (denoised && denoised.length > 0) {
            const denVerdict = await this.evaluateSpeaker(denoised, { wakeVerified: useWakeRelief });
            if (this.closed || this.verifyEpoch !== epoch || this.state !== 'verifying_speech') {
              return;
            }
            const denRequired = origin === 'barge_in'
              ? Math.max(denVerdict.threshold, this.bargeInMinThreshold)
              : (denVerdict.threshold > 0 ? Math.max(denVerdict.threshold, 0.28) : denVerdict.threshold);
            if (denVerdict.matched && denVerdict.score >= denRequired) {
              verdict = denVerdict;
              passed = true;
            }
          }
        }

        if (!passed) {
          const minExtendableSamples = Math.round(this.sampleRate * 0.25);
          if (
            origin === 'idle'
            && !this.verifyExtended
            && verdict.reason !== 'too_short'
            && verdict.reason !== 'extract_failed'
            && verdict.score >= 0.18
            && this.verifyBufferSamples >= minExtendableSamples
          ) {
            this.verifyExtended = true;
            if (this.verifySamples >= this.verifyExtendedSamples) {
              const nextEpoch = ++this.verifyEpoch;
              void this.runSpeechVerification(nextEpoch, origin, refRmsAtTrigger);
              return;
            }
            this.verifyInFlight = false;
            return;
          }

          const candRms = computeRms(candidate);
          const lastDoa = this.verifyLastDoa;
          this.clearVerifyBuffers();

          if (verdict.reason === 'too_short' || verdict.reason === 'extract_failed') {
            this.log(
              `${origin === 'barge_in' ? '插话' : '闲时'}音频过短/提取失败，跳过本轮判拒 (reason=${verdict.reason}, samples=${candidate.length}, rms=${candRms.toFixed(4)}, doa=${lastDoa ?? '-'})`,
            );
            this.restoreAfterVerifyFailure(origin);
            return;
          }

          if (origin === 'barge_in') {
            this.log(
              `插话声纹拒识 (score=${verdict.score.toFixed(3)} < ${requiredThreshold.toFixed(3)}, rms=${candRms.toFixed(4)}, doa=${lastDoa ?? '-'})`,
            );
            this.restoreAfterVerifyFailure('barge_in');
            return;
          }

          this.consecutiveRejects++;
          this.log(
            `闲时声纹拒识 (score=${verdict.score.toFixed(3)} < ${requiredThreshold.toFixed(3)}, rejects=${this.consecutiveRejects}, rms=${candRms.toFixed(4)}, doa=${lastDoa ?? '-'})`,
          );

          this.state = 'listening_idle';
          if (this.consecutiveRejects >= this.noisyRoomRejectLimit) {
            this.clampIdleTimerForNoisyRoom();
          }
          return;
        }

        if (verdict.speaker) {
          matchedSpeaker = verdict.speaker;
        }
      }

      if (this.audioDecisionGate?.isEnabled()) {
        const decisionAudio = concatSamples([...this.verifyPreRoll, ...this.verifyChunks]);
        const decisionVerdict = await this.audioDecisionGate.evaluate({
          stage: origin === 'barge_in' ? 'live_barge_in' : 'live_idle_gate',
          mode: 'live_call',
          samples: decisionAudio,
          sampleRate: this.sampleRate,
          assistantSpeaking: origin === 'barge_in',
          assistantSpeakingSnippet: origin === 'barge_in' ? this.currentTurnAssistantText : undefined,
          recentTurns: this.collectRecentTurns(),
          speaker: matchedSpeaker,
        });
        if (this.closed || this.verifyEpoch !== epoch || this.state !== 'verifying_speech') {
          return;
        }
        this.log(`[audio-decision] ${decisionVerdict.summary}`);
        if (decisionVerdict.shouldReject) {
          this.clearVerifyBuffers();
          this.restoreAfterVerifyFailure(origin);
          return;
        }
      }

      if (matchedSpeaker) {
        this.activeSpeaker = matchedSpeaker;
      }
      const chunksToSend = [...this.verifyPreRoll, ...this.verifyChunks];
      this.clearVerifyBuffers();
      this.beginUserStreaming(chunksToSend, origin === 'barge_in');
    } catch (err) {
      if (this.verifyEpoch === epoch) {
        this.clearVerifyBuffers();
        if (this.state === 'verifying_speech') {
          this.restoreAfterVerifyFailure(origin);
        }
      }
      this.log(`声纹校验异常: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async runMidStreamCheck(epoch: number, tailSamples: Float32Array): Promise<void> {
    try {
      const verdict = await this.evaluateSpeaker(tailSamples, { wakeVerified: true });
      if (this.closed || this.verifyEpoch !== epoch || this.state !== 'streaming_user') {
        return;
      }
      if (verdict.reason === 'too_short' || verdict.reason === 'extract_failed') {
        return;
      }
      if (verdict.matched) {
        this.midCheckFailStreak = 0;
        return;
      }
      this.midCheckFailStreak++;
      this.log(`流中声纹校验未通过 (${this.midCheckFailStreak}/2, score=${verdict.score.toFixed(3)})`);
      if (this.midCheckFailStreak >= 2) {
        this.finishUserStreaming('mid_stream_non_owner');
      }
    } catch {
      // Ignore transient check failure
    } finally {
      if (this.verifyEpoch === epoch) {
        this.midCheckInFlight = false;
      }
    }
  }

  pushFrame(
    samples: Float32Array,
    meta?: {
      refRms?: number;
      dominantAzimuthDeg?: number;
      multiChunk?: MultiChannelAudioChunk;
    },
  ): void {
    if (this.closed || this.state === 'closing' || this.state === 'closed' || samples.length === 0) {
      return;
    }

    const refRms = meta?.refRms ?? meta?.multiChunk?.refRms ?? 0;
    const rms = computeRms(samples);
    const playbackActive = this.state === 'model_responding' || this.player.isPlaying();
    const isSpeech = this.vad ? this.vad.isSpeech(samples, this.sampleRate) : rms >= this.speechRmsThreshold;
    if (!isSpeech && !playbackActive) {
      this.ambientRms = this.ambientRms > 0 ? this.ambientRms * 0.96 + rms * 0.04 : rms;
      this.vad?.observeAmbient?.(samples, rms);
    }

    const gateEnforced = this.isSpeakerGateEnforced();
    const audioGateEnabled = Boolean(this.audioDecisionGate?.isEnabled());
    const needsVerify = gateEnforced || audioGateEnabled;

    if (this.state === 'verifying_speech') {
      if (meta?.dominantAzimuthDeg !== undefined) {
        this.verifyLastDoa = meta.dominantAzimuthDeg;
      }
      if (isSpeech) {
        this.verifySilenceSamples = 0;
      } else {
        this.verifySilenceSamples += samples.length;
      }
      if (!this.verifyInFlight) {
        this.verifyChunks.push(samples);
        this.verifySamples += samples.length;
        const baseTarget = this.verifyOrigin === 'idle' ? this.idleVerifyBufferSamples : this.verifyBufferSamples;
        const targetSamples = this.verifyExtended ? this.verifyExtendedSamples : baseTarget;
        const shortIdleCutoff = this.verifyOrigin === 'idle'
          && this.idleVerifyBufferSamples > this.verifyBufferSamples
          && this.verifySamples >= Math.round(this.sampleRate * 0.25)
          && this.verifySilenceSamples >= Math.round(this.sampleRate * 0.25);
        const silenceCutoff = (this.verifyExtended && this.verifySilenceSamples >= Math.round(this.sampleRate * 0.25))
          || shortIdleCutoff;
        if (this.verifySamples >= targetSamples || silenceCutoff) {
          this.verifyInFlight = true;
          const epoch = ++this.verifyEpoch;
          void this.runSpeechVerification(epoch, this.verifyOrigin, this.verifyTriggeredRefRms);
        }
      } else if (this.verifySamples < Math.round(this.sampleRate * 1.8)) {
        this.verifyChunks.push(samples);
        this.verifySamples += samples.length;
      }
      return;
    }

    if (this.state === 'streaming_user') {
      this.streamingChunks.push(samples);
      this.streamingSamples += samples.length;
      this.pushToEncoderAndSend([samples]);
      if (isSpeech) {
        if (
          this.streamingSilenceSamples > 0
          || this.endpointProbedThisPause
          || this.dynamicEndSilenceSamples !== this.endSilenceSamples
        ) {
          this.streamingPauseEpoch++;
          this.endpointProbedThisPause = false;
          this.dynamicEndSilenceSamples = this.endSilenceSamples;
        }
        this.streamingSilenceSamples = 0;
      } else {
        this.streamingSilenceSamples += samples.length;
      }

      if (
        gateEnforced
        && isSpeech
        && !this.midCheckInFlight
        && this.streamingSamples >= this.midStreamCheckIntervalSamples
        && this.streamingSamples - this.lastMidCheckSamples >= this.midStreamCheckIntervalSamples
      ) {
        const tail = concatTrailing(this.streamingChunks, this.midStreamWindowSamples);
        if (computeRms(tail) >= Math.max(0.0005, this.ambientRms * 1.6)) {
          this.midCheckInFlight = true;
          this.lastMidCheckSamples = this.streamingSamples;
          void this.runMidStreamCheck(this.verifyEpoch, tail);
        }
      }

      const activeSpeechSamples = Math.max(0, this.streamingSamples - this.streamingSilenceSamples);
      if (
        this.enableCloudEndpointProbe
        && audioGateEnabled
        && !isSpeech
        && !this.endpointProbeInFlight
        && !this.endpointProbedThisPause
        && this.endpointProbesUsed < MAX_ENDPOINT_PROBES_PER_UTTERANCE
        && this.endSilenceSamples > Math.round(this.sampleRate * 0.35)
        && activeSpeechSamples >= Math.round(this.sampleRate * 0.25)
        && this.streamingSilenceSamples >= this.endpointProbeSilenceSamples
      ) {
        this.endpointProbeInFlight = true;
        this.endpointProbedThisPause = true;
        this.endpointProbesUsed++;
        const turnEpoch = this.streamingTurnEpoch;
        const pauseEpoch = this.streamingPauseEpoch;
        const probeAudio = concatSpeechWindowForProbe(
          this.streamingChunks,
          this.streamingSilenceSamples,
          Math.round(this.sampleRate * 0.12),
          Math.round(this.sampleRate * 5),
        );
        const silenceSoFarMs = Math.round((this.streamingSilenceSamples / this.sampleRate) * 1000);
        void this.runEndpointProbe(turnEpoch, pauseEpoch, probeAudio, silenceSoFarMs);
      }

      const effectiveEndSilenceSamples = this.endpointProbeInFlight
        ? Math.max(this.dynamicEndSilenceSamples, this.endSilenceSamples + this.endpointProbeGraceSamples)
        : this.dynamicEndSilenceSamples;
      if (this.streamingSilenceSamples >= effectiveEndSilenceSamples) {
        this.finishUserStreaming('silence');
        return;
      }
      if (this.streamingSamples >= this.maxUtteranceSamples) {
        this.finishUserStreaming('max_utterance');
      }
      return;
    }

    if (playbackActive) {
      if (this.pendingEndCall) {
        return;
      }
      const dynamicEchoFloor = this.vad
        ? Math.max(this.ambientRms * 2.8, refRms * 0.12)
        : Math.max(this.speechRmsThreshold, this.ambientRms * 2.8, refRms * 0.12);
      const doaMismatch =
        this.wakeDoa !== undefined
        && meta?.dominantAzimuthDeg !== undefined
        && circularAzimuthDiffDeg(meta.dominantAzimuthDeg, this.wakeDoa) > this.lockedAzimuthToleranceDeg;

      if (!isSpeech || rms < dynamicEchoFloor || doaMismatch) {
        this.noGateBargeInSamples = 0;
        this.noGateBargeInChunks = [];
        this.pushPreRoll(samples);
        return;
      }

      if (!needsVerify) {
        const noGateEchoFloor = Math.max(this.ambientRms * 3.0, refRms * 0.12);
        if (refRms >= 0.0005 && rms < noGateEchoFloor) {
          this.noGateBargeInSamples = 0;
          this.noGateBargeInChunks = [];
          this.pushPreRoll(samples);
          return;
        }
        this.noGateBargeInChunks.push(samples);
        this.noGateBargeInSamples += samples.length;
        if (this.noGateBargeInSamples >= Math.round(this.sampleRate * 0.12)) {
          const chunks = [...this.preRollChunks, ...this.noGateBargeInChunks];
          this.preRollChunks = [];
          this.preRollSamples = 0;
          this.noGateBargeInChunks = [];
          this.noGateBargeInSamples = 0;
          this.beginUserStreaming(chunks, true);
        }
        return;
      }

      this.state = 'verifying_speech';
      this.verifyOrigin = 'barge_in';
      this.verifyTriggeredRefRms = refRms;
      this.verifyPreRoll = [...this.preRollChunks];
      this.verifyChunks = [samples];
      this.verifySamples = samples.length;
      this.verifyExtended = false;
      this.verifySilenceSamples = 0;
      this.verifyLastDoa = meta?.dominantAzimuthDeg;
      this.verifyInFlight = false;
      this.preRollChunks = [];
      this.preRollSamples = 0;
      if (this.verifySamples >= this.verifyBufferSamples) {
        this.verifyInFlight = true;
        const epoch = ++this.verifyEpoch;
        void this.runSpeechVerification(epoch, 'barge_in', refRms);
      }
      return;
    }

    // 'listening_idle'
    if (!isSpeech) {
      this.pushPreRoll(samples);
      return;
    }

    if (!needsVerify) {
      const chunks = [...this.preRollChunks, samples];
      this.preRollChunks = [];
      this.preRollSamples = 0;
      this.beginUserStreaming(chunks, false);
      return;
    }

    this.state = 'verifying_speech';
    this.verifyOrigin = 'idle';
    this.verifyTriggeredRefRms = refRms;
    this.verifyPreRoll = [...this.preRollChunks];
    this.verifyChunks = [samples];
    this.verifySamples = samples.length;
    this.verifyExtended = false;
    this.verifySilenceSamples = 0;
    this.verifyLastDoa = meta?.dominantAzimuthDeg;
    this.verifyInFlight = false;
    this.preRollChunks = [];
    this.preRollSamples = 0;
    if (this.verifySamples >= this.idleVerifyBufferSamples) {
      this.verifyInFlight = true;
      const epoch = ++this.verifyEpoch;
      void this.runSpeechVerification(epoch, 'idle', refRms);
    }
  }

  close(reason = 'manual_close'): void {
    if (this.closed) return;
    this.closed = true;
    this.state = 'closing';
    this.verifyEpoch++;
    this.streamingTurnEpoch++;
    this.streamingPauseEpoch++;
    this.endpointProbeInFlight = false;
    this.clearIdleTimer();
    this.clearResponseTimer();
    if (this.maxCallTimer) {
      clearTimeout(this.maxCallTimer);
      this.maxCallTimer = undefined;
    }
    if (this.noOwnerTimer) {
      clearTimeout(this.noOwnerTimer);
      this.noOwnerTimer = undefined;
    }
    if (this.endCallSafetyTimer) {
      clearTimeout(this.endCallSafetyTimer);
      this.endCallSafetyTimer = undefined;
    }
    this.cancelledToolIds.clear();
    if (reason !== 'response_timeout' && reason !== 'session_error') {
      this.flushTurnTranscript({ allowAudioOnlyFallback: false });
    } else {
      this.resetTurnBuffers();
    }
    try {
      this.player.close();
    } catch {
      // Ignore
    }
    try {
      this.session.close();
    } catch {
      // Ignore
    }
    this.state = 'closed';
    this.setPhase('idle');
    try {
      this.onEnded?.(reason);
    } catch {
      // Ignore
    }
  }
}
