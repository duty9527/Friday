import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { cpus } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { isGeminiDecisionSource, type VoiceTurnContextItem } from '../decision.js';
import { resolveEnv } from '../paths.js';
import type { ImChannelConfig } from '../store.js';
import type { XiaoaiMatchedSpeaker } from '../im/types.js';
import {
  DEFAULT_ENDPOINT_EXTEND_SILENCE_MS,
  DEFAULT_ENDPOINT_PROBE_SILENCE_MS,
  MAX_ENDPOINT_PROBES_PER_UTTERANCE,
  type VoiceAudioGateVerdict,
  type XiaoaiAudioDecisionGate,
} from './audio-decision.js';
import {
  XiaoaiTurnDetectorManager,
  type XiaoaiTurnDetectorLike,
} from './turn-detector.js';
import {
  escapeShellSingleQuote,
  isValidSshUserHost,
  parseXiaoaiApiOptions,
  parseXiaoaiSshTargets,
  setDefaultXiaoaiSshHome,
  setXiaoaiSpeakerLed,
  type XiaoaiSshRunner,
  type XiaoaiSshTarget,
} from './ssh.js';
import {
  AUDIO_STREAM_MAGIC_1CH_S32,
  AUDIO_STREAM_MAGIC_8CH_S16,
  computeRms,
  decodeInterleavedPcm16le,
  ensureXiaoaiDenoiserModel,
  normalizeUtteranceSamples,
  OnlineHexBeamformer,
  parseAudioStreamHeader,
  PartitionedBlockAec,
  processMultiChannelUtterance,
  XiaoaiSpeechDenoiserManager,
  type DcBlockerState as FrontendDcBlockerState,
  type MultiChannelAudioChunk,
  type XiaoaiAudioDenoiser,
} from './audio-frontend.js';
import {
  collectVoiceHotwords,
  createGeminiLiveTranscribeSession,
  createHybridAsrRecognizer,
  DEFAULT_GEMINI_LIVE_FINISH_TIMEOUT_MS,
  DEFAULT_GEMINI_LIVE_TRANSCRIBE_MODEL,
  type AsrTranscribeOptions,
  type GoogleApiCredentials,
  type LiveAsrResult,
  type LiveAsrSession,
} from './asr-engine.js';
import { handleXiaoaiKeywordWake, isXiaoaiSpeakingSelfEcho } from './tts-player.js';
import { measureWakeSpeechDurationMs } from './speaker-verify.js';
import type { XiaoaiLiveCallController } from './live-call.js';
import {
  cleanXiaoaiAsrUtterance,
  extractLeadingXiaoaiWakeKeyword,
  extractTrailingXiaoaiWakeKeyword,
  hasLeadingXiaoaiWakeWord,
  isXiaoaiFollowUpCancel,
  isXiaoaiSilenceCommand,
  matchesXiaoaiWakeConfirmText,
} from './utterance-utils.js';

export { computeRms, normalizeUtteranceSamples };

export const XIAOAI_KEYWORDS_VERSION = 'v9';

export const DEFAULT_XIAOAI_KEYWORDS = [
  // 星期五 (bare wake word: balanced v9 recall backed by voiceprint + marginal ASR confirm)
  'x īng q ī w ǔ :1.58 #0.13 @星期五',
  'x īng q ì w ǔ :1.58 #0.13 @星期五',
  'x īng q í w ǔ :1.58 #0.13 @星期五',
  'x īng q ǐ w ǔ :1.52 #0.14 @星期五',
  'x īng q i w ǔ :1.52 #0.14 @星期五',
  'x īng q ī w u :1.52 #0.14 @星期五',
  'x íng q ī w ǔ :1.52 #0.14 @星期五',
  'x íng q í w ǔ :1.52 #0.14 @星期五',
  'x īn q ī w ǔ :1.58 #0.13 @星期五',
  'x īn q ì w ǔ :1.58 #0.13 @星期五',
  'x īn q í w ǔ :1.58 #0.13 @星期五',
  'x īn q ǐ w ǔ :1.52 #0.14 @星期五',
  'x īn q i w ǔ :1.52 #0.14 @星期五',
  'x īn q ī w u :1.52 #0.14 @星期五',
  'x ìn q ī w ǔ :1.52 #0.14 @星期五',
  'x īng q ī w ù :1.52 #0.14 @星期五',
  'x īn q ī w ù :1.52 #0.14 @星期五',
  'x īng q ī w ú :1.52 #0.14 @星期五',
  'x īn q ī w ú :1.52 #0.14 @星期五',
  // 你好星期五
  'n ǐ h ǎo x īng q ī w ǔ :1.58 #0.12 @你好星期五',
  'n í h ǎo x īng q ī w ǔ :1.58 #0.12 @你好星期五',
  'n í h ǎo x īng q ì w ǔ :1.58 #0.12 @你好星期五',
  'n í h ǎo x īng q i w ǔ :1.58 #0.12 @你好星期五',
  'n ǐ h ǎo x īn q ī w ǔ :1.58 #0.12 @你好星期五',
  'n ǐ h ǎo x īn q ì w ǔ :1.58 #0.12 @你好星期五',
  'n í h ǎo x īn q ī w ǔ :1.58 #0.12 @你好星期五',
  'n ǐ h ǎo x īn q ì w ù :1.58 #0.12 @你好星期五',
  // 嘿星期五 / 诶星期五
  'h ēi x īng q ī w ǔ :1.62 #0.12 @嘿星期五',
  'h éi x īng q ī w ǔ :1.62 #0.12 @嘿星期五',
  'h èi x īng q ī w ǔ :1.62 #0.12 @嘿星期五',
  'h ěi x īng q ī w ǔ :1.62 #0.12 @嘿星期五',
  'h ēi x īng q ì w ǔ :1.62 #0.12 @嘿星期五',
  'h éi x īng q ì w ǔ :1.62 #0.12 @嘿星期五',
  'h èi x īng q ì w ǔ :1.62 #0.12 @嘿星期五',
  'h ēi x īng q i w ǔ :1.62 #0.12 @嘿星期五',
  'h éi x īng q i w ǔ :1.62 #0.12 @嘿星期五',
  'h ēi x íng q ī w ǔ :1.62 #0.12 @嘿星期五',
  'h ēi x īn q ī w ǔ :1.62 #0.12 @嘿星期五',
  'h ēi x īn q ì w ǔ :1.62 #0.12 @嘿星期五',
  'h ēi x ìn q ī w ǔ :1.62 #0.12 @嘿星期五',
  'h ēi x ìn q ì w ǔ :1.62 #0.12 @嘿星期五',
  'h éi x īn q ī w ǔ :1.62 #0.12 @嘿星期五',
  'h èi x īn q ī w ǔ :1.62 #0.12 @嘿星期五',
  'ēi x īng q ī w ǔ :1.62 #0.12 @嘿星期五',
  'éi x īng q ī w ǔ :1.62 #0.12 @嘿星期五',
  'èi x īng q ī w ǔ :1.62 #0.12 @嘿星期五',
  'ēi x īng q ì w ǔ :1.62 #0.12 @嘿星期五',
  'éi x īng q ì w ǔ :1.62 #0.12 @嘿星期五',
  'èi x īng q ì w ǔ :1.62 #0.12 @嘿星期五',
  'ēi x īn q ī w ǔ :1.62 #0.12 @嘿星期五',
  'éi x īn q ī w ǔ :1.62 #0.12 @嘿星期五',
  'èi x īn q ī w ǔ :1.62 #0.12 @嘿星期五',
  // 嗨星期五 / 唉星期五
  'h āi x īng q ī w ǔ :1.62 #0.12 @嗨星期五',
  'h ái x īng q ī w ǔ :1.62 #0.12 @嗨星期五',
  'h ài x īng q ī w ǔ :1.62 #0.12 @嗨星期五',
  'h āi x īng q ì w ǔ :1.62 #0.12 @嗨星期五',
  'h ái x īng q ì w ǔ :1.62 #0.12 @嗨星期五',
  'h ài x īng q ì w ǔ :1.62 #0.12 @嗨星期五',
  'h āi x īn q ī w ǔ :1.62 #0.12 @嗨星期五',
  'h ái x īn q ī w ǔ :1.62 #0.12 @嗨星期五',
  'h ài x īn q ī w ǔ :1.62 #0.12 @嗨星期五',
  'āi x īng q ī w ǔ :1.62 #0.12 @嗨星期五',
  'ài x īng q ī w ǔ :1.62 #0.12 @嗨星期五',
  'āi x īng q ì w ǔ :1.62 #0.12 @嗨星期五',
  'ài x īng q ì w ǔ :1.62 #0.12 @嗨星期五',
  // 喂星期五
  'w èi x īng q ī w ǔ :1.62 #0.12 @喂星期五',
  'w éi x īng q ī w ǔ :1.62 #0.12 @喂星期五',
  'w èi x īng q ì w ǔ :1.62 #0.12 @喂星期五',
  'w éi x īng q ì w ǔ :1.62 #0.12 @喂星期五',
  'w èi x īn q ī w ǔ :1.62 #0.12 @喂星期五',
  'w éi x īn q ī w ǔ :1.62 #0.12 @喂星期五',
  // 呼叫星期五
  'h ū j iào x īng q ī w ǔ :1.55 #0.13 @呼叫星期五',
  'h ū j iào x īng q ì w ǔ :1.55 #0.13 @呼叫星期五',
  'h ū j iāo x īng q ī w ǔ :1.55 #0.13 @呼叫星期五',
  'h ù j iāo x īn q ī w ǔ :1.55 #0.13 @呼叫星期五',
];

const SAMPLE_RATE = 16_000;
const DEFAULT_COOLDOWN_MS = 1_200;
const DEFAULT_PROBE_DURATION_MS = 180;
const DEFAULT_CHIME_DISCARD_MS = 260;
const DEFAULT_MAX_WAIT_SPEECH_MS = 4_500;
const DEFAULT_FOLLOWUP_WAIT_SPEECH_MS = 8_000;
export const DEFAULT_END_SILENCE_MS = 900;
export const DEFAULT_SHORT_UTTERANCE_END_SILENCE_MS = 1_150;
export const SHORT_UTTERANCE_SPEECH_MS = 1_800;
const DEFAULT_MAX_UTTERANCE_MS = 15_000;
const DEFAULT_PRE_ROLL_MS = 240;
const DEFAULT_SPEECH_RMS_THRESHOLD = 0.008;
const MULTI_COALESCE_SAMPLES = 640;
const STREAM_KILL_ESCALATION_MS = 1_500;

let nextStreamSessionSeq = 0;

function msToSamples(ms: number): number {
  return Math.max(0, Math.round((ms / 1000) * SAMPLE_RATE));
}

export interface XiaoaiKwsStreamHandle {
  stdout: Readable;
  stderr?: Readable | null;
  sampleFormat?: 's16le' | 's32le';
  channels?: number;
  kill: () => void;
  onClose: (cb: (code: number | null) => void) => void;
}

export interface XiaoaiKwsSpotter {
  createStream: () => unknown;
  acceptWaveform: (stream: unknown, samples: Float32Array, sampleRate: number) => void;
  isReady: (stream: unknown) => boolean;
  decode: (stream: unknown) => void;
  getResult: (stream: unknown) => string;
  reset: (stream: unknown) => void;
  free?: () => void;
}

export interface XiaoaiAsrRecognizer {
  transcribe: (samples: Float32Array, sampleRate: number, options?: AsrTranscribeOptions) => Promise<string>;
  free?: () => void;
}

export interface XiaoaiSpeechDetector {
  isSpeech: (samples: Float32Array, sampleRate: number) => boolean;
  observeAmbient?: (samples: Float32Array, precomputedRms?: number) => void;
  markWake?: (wakeRms: number) => void;
  reset: () => void;
  free?: () => void;
}

export interface XiaoaiKwsSpeakerGate {
  isActive: (channel: ImChannelConfig, target: XiaoaiSshTarget) => boolean;
  isBypassed?: (channelId: string, targetId: string) => boolean;
  verifyWake?: (params: {
    channel: ImChannelConfig;
    target: XiaoaiSshTarget;
    keyword: string;
    samples: Float32Array;
    sampleRate: number;
    source?: 'kws' | 'asr-rescue';
  }) => { matched: boolean; speaker?: XiaoaiMatchedSpeaker; score: number; threshold: number };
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
    samples?: Float32Array;
    trimmed?: boolean;
  }>;
}

export interface XiaoaiKwsWakeEvent {
  channel: ImChannelConfig;
  target: XiaoaiSshTarget;
  keyword: string;
  chime?: boolean;
  wakeDurationMs?: number;
  urgent?: boolean;
  speaker?: XiaoaiMatchedSpeaker;
  reWake?: boolean;
}

export interface XiaoaiKwsUtteranceEvent {
  channel: ImChannelConfig;
  target: XiaoaiSshTarget;
  keyword: string;
  text: string;
  explicitWake?: boolean;
  speaker?: XiaoaiMatchedSpeaker;
  samples?: Float32Array;
  sampleRate?: number;
}

export type XiaoaiKwsWorkerMode = 'kws' | 'probing' | 'chime_wait' | 'capturing' | 'live_call';

export interface XiaoaiLiveCallStartParams {
  channel: ImChannelConfig;
  target: XiaoaiSshTarget;
  keyword: string;
  wakeSpeaker?: XiaoaiMatchedSpeaker;
  wakeDoa?: number;
  ambientRms: number;
  speechRmsThreshold: number;
  vad?: XiaoaiSpeechDetector;
  speakerGate?: XiaoaiKwsSpeakerGate;
  denoiserManager?: XiaoaiSpeechDenoiserManager;
  onEnded: (reason: string) => void;
}

export interface XiaoaiKwsWorkerStatus {
  channelId: string;
  targetId: string;
  mode: XiaoaiKwsWorkerMode;
  capturing: boolean;
  transcribing: boolean;
  activeKeyword: string;
  isFollowUpCapture: boolean;
}

export interface XiaoaiKwsMonitorOptions {
  homeDir: string;
  modelsDir?: string;
  keywordsFile?: string;
  asrModelsDir?: string;
  vadModelPath?: string;
  denoiserModelsDir?: string;
  cooldownMs?: number;
  probeDurationMs?: number;
  chimeDiscardMs?: number;
  maxWaitSpeechMs?: number;
  endSilenceMs?: number;
  maxUtteranceMs?: number;
  speechRmsThreshold?: number;
  minWakeDurationMs?: number;
  minLowGainWakeRms?: number;
  wakeAsrConfirm?: boolean;
  asrWakeRescue?: boolean;
  idleEnergyGate?: boolean;
  sshRunner?: XiaoaiSshRunner;
  speakerGate?: XiaoaiKwsSpeakerGate;
  audioDecisionGate?: XiaoaiAudioDecisionGate;
  turnDetector?: XiaoaiTurnDetectorLike;
  turnModelsDir?: string;
  /** Cloud endpoint_probe is off by default; local smart-turn-v3 + scene-adaptive endpointing handle pauses. */
  enableCloudEndpointProbe?: boolean;
  endpointProbeSilenceMs?: number;
  endpointExtendSilenceMs?: number;
  localTurnProbeSilenceMs?: number;
  localTurnExtendSilenceMs?: number;
  getRecentTurns?: () => VoiceTurnContextItem[];
  resolveGoogleCredentials?: () => Promise<GoogleApiCredentials | undefined>;
  asrFetchImpl?: typeof fetch;
  preferFastLocalForTarget?: (channelId: string, targetId: string) => boolean;
  onWake?: (event: XiaoaiKwsWakeEvent) => Promise<{ woken: boolean; suppressed: boolean }>;
  onTranscribing?: (event: { channel: ImChannelConfig; target: XiaoaiSshTarget; keyword: string }) => Promise<void> | void;
  onCaptureCancel?: (event: {
    channel: ImChannelConfig;
    target: XiaoaiSshTarget;
    keyword: string;
    reason: 'timeout' | 'empty' | 'cancel' | 'error' | 'speaker_rejected' | 'audio_gate_rejected';
    text?: string;
    explicitWake?: boolean;
  }) => Promise<void> | void;
  shouldBypassFollowUpCancel?: (channelId: string, targetId: string, text: string) => boolean;
  onUtterance?: (event: XiaoaiKwsUtteranceEvent) => Promise<void> | void;
  onError?: (channelId: string, error: unknown) => void;
  streamSpawn?: typeof spawn;
  streamFactory?: (target: XiaoaiSshTarget, device: string) => XiaoaiKwsStreamHandle;
  spotterFactory?: (config: { modelsDir: string; keywordsFile: string }) => XiaoaiKwsSpotter;
  recognizerFactory?: (config: { asrModelsDir: string }) => Promise<XiaoaiAsrRecognizer> | XiaoaiAsrRecognizer;
  vadFactory?: (config: { vadModelPath: string; speechRmsThreshold: number }) => XiaoaiSpeechDetector;
  denoiserFactory?: (config: { modelPath: string }) => XiaoaiAudioDenoiser;
  liveAsrSessionFactory?: (params: { hotwords: readonly string[]; sampleRate: number }) => LiveAsrSession | undefined;
  shouldStartLiveCall?: (event: { channel: ImChannelConfig; target: XiaoaiSshTarget; keyword: string }) => boolean;
  startLiveCall?: (params: XiaoaiLiveCallStartParams) => Promise<XiaoaiLiveCallController | undefined>;
}

interface SherpaOnlineStream {
  acceptWaveform(input: { samples: Float32Array; sampleRate: number }): void;
}

interface SherpaKeywordSpotterCtor {
  new (config: {
    featConfig: { sampleRate: number; featureDim: number };
    modelConfig: {
      transducer: { encoder: string; decoder: string; joiner: string };
      tokens: string;
      numThreads: number;
      provider: string;
      debug: number;
    };
    maxActivePaths: number;
    numTrailingBlanks: number;
    keywordsScore: number;
    keywordsThreshold: number;
    keywordsFile: string;
  }): {
    createStream(): SherpaOnlineStream;
    isReady(stream: SherpaOnlineStream): boolean;
    decode(stream: SherpaOnlineStream): void;
    getResult(stream: SherpaOnlineStream): { keyword?: string } | undefined;
    reset(stream: SherpaOnlineStream): void;
  };
}

interface SherpaOfflineStream {
  acceptWaveform(input: { samples: Float32Array; sampleRate: number }): void;
}

interface SherpaOfflineRecognizer {
  createStream(): SherpaOfflineStream;
  decodeAsync(stream: SherpaOfflineStream): Promise<{ text?: string } | undefined>;
}

interface SherpaOfflineRecognizerCtor {
  createAsync(config: {
    featConfig: { sampleRate: number; featureDim: number };
    modelConfig: {
      senseVoice?: { model: string; language: string; useInverseTextNormalization: number };
      paraformer?: { model: string };
      tokens: string;
      numThreads: number;
      provider: string;
      debug: number;
    };
  }): Promise<SherpaOfflineRecognizer>;
}

interface SherpaVadCtor {
  new (
    config: {
      sileroVad: {
        model: string;
        threshold: number;
        minSilenceDuration: number;
        minSpeechDuration: number;
        windowSize: number;
        maxSpeechDuration: number;
      };
      sampleRate: number;
      numThreads: number;
      provider: string;
      debug: number;
    },
    bufferSizeInSeconds: number,
  ): {
    acceptWaveform(samples: Float32Array): void;
    isEmpty(): boolean;
    isDetected(): boolean;
    pop(): void;
    reset(): void;
  };
}

interface DcBlockerState {
  prevX: number;
  prevY: number;
}

interface ActiveWorker {
  key: string;
  channel: ImChannelConfig;
  target: XiaoaiSshTarget;
  device: string;
  stopped: boolean;
  mode: XiaoaiKwsWorkerMode;
  captureEpoch: number;
  stream?: XiaoaiKwsStreamHandle;
  kwsStream?: unknown;
  vad?: XiaoaiSpeechDetector;
  leftoverByte: number | null;
  leftoverBytes: Buffer;
  headerPending: boolean;
  headerBuf: Buffer;
  resolvedSampleFormat: 's16le' | 's32le';
  resolvedChannels: number;
  multiDcStates: FrontendDcBlockerState[];
  onlineBeamformer?: OnlineHexBeamformer;
  onlineAec?: PartitionedBlockAec;
  multiCoalesceMics: Float32Array[][];
  multiCoalesceRef: Float32Array[];
  multiCoalesceSamples: number;
  dcState: DcBlockerState;
  ambientRms: number;
  recentKwsRms: number[];
  kwsRingChunks: Float32Array[];
  kwsRingSamples: number;
  kwsMultiRingMics: Float32Array[][];
  kwsMultiRingRef: Float32Array[];
  kwsMultiRingSamples: number;
  kwsPrevSample: number;
  kwsGainState: number;
  kwsGateActive: boolean;
  kwsGateHoldSamples: number;
  kwsIdlePreRoll: Float32Array[];
  kwsIdlePreRollSamples: number;
  kwsIdlePreRollMultiMics: Float32Array[][];
  kwsIdlePreRollMultiRef: Float32Array[];
  kwsIdlePreRollMultiSamples: number;
  kwsBurstPreRoll: Float32Array[];
  kwsBurstPreRollSamples: number;
  kwsBurstPreRollMultiMics: Float32Array[][];
  kwsBurstPreRollMultiRef: Float32Array[];
  kwsBurstPreRollMultiSamples: number;
  kwsBurstChunks: Float32Array[];
  kwsBurstSamples: number;
  kwsBurstMultiMics: Float32Array[][];
  kwsBurstMultiRef: Float32Array[];
  kwsBurstSpeechSamples: number;
  kwsBurstSilenceSamples: number;
  kwsBurstMaxRms: number;
  kwsBurstFlushedLookahead: boolean;
  kwsRescueId: number;
  kwsRescueInFlight: boolean;
  kwsRescueBurstMaxRms: number;
  kwsPostRescueChunks: Float32Array[];
  kwsPostRescueSpeech: boolean;
  kwsPostRescueSpeechSamples: number;
  kwsPostRescueMaxRms: number;
  kwsWakeRescueId: number;
  kwsWakeRescueInFlight: boolean;
  kwsWakeRescueChunks: Float32Array[];
  kwsWakeRescueMultiMics: Float32Array[][];
  kwsWakeRescueMultiRef: Float32Array[];
  kwsWakeRescueSamples: number;
  reconnectTimer?: ReturnType<typeof setTimeout>;
  reconnectAttempt: number;
  lastWakeAt: number;
  activeKeyword: string;
  activeProbeDurationMs: number;
  activeWakeDurationMs: number;
  activeWakeUrgent?: boolean;
  activeWakeSpeaker?: XiaoaiMatchedSpeaker;
  activeWakeScore?: number;
  activeWakeMaxRms?: number;
  activeWakeDoa?: number;
  activeWakeSilent: boolean;
  isFollowUpCapture: boolean;
  captureDeadlineAt: number;
  sawOwnerInLiveCapture: boolean;
  liveNonOwnerStreak: number;
  lastLiveCheckSamples: number;
  liveCheckInFlight: boolean;
  capturePauseEpoch: number;
  endpointProbeInFlight: boolean;
  endpointProbesUsed: number;
  endpointProbedThisPause: boolean;
  dynamicEndSilenceMs?: number;
  lastAudioDecisionVerdict?: VoiceAudioGateVerdict;
  lastAudioDecisionSpeechSamples: number;
  lastWakeVerifyDecisionAt: number;
  probeChunks: Float32Array[];
  probeMultiMics: Float32Array[][];
  probeMultiRef: Float32Array[];
  probeSamples: number;
  probeSkipSamplesRemaining: number;
  probeSawSpeech: boolean;
  chimeDiscardSamples: number;
  chimeTailGuardSamples: number;
  noiseRearmCount: number;
  preRollChunks: Float32Array[];
  preRollMultiMics: Float32Array[][];
  preRollMultiRef: Float32Array[];
  preRollSamples: number;
  preRollMultiSamples: number;
  audioChunks: Float32Array[];
  captureMultiMics: Float32Array[][];
  captureMultiRef: Float32Array[];
  speechStarted: boolean;
  waitSamples: number;
  currentMaxWaitMs: number;
  currentEndSilenceMs: number;
  currentMaxUtteranceMs: number;
  silenceSamples: number;
  utteranceSamples: number;
  transcribingCount: number;
  captureMaxRms: number;
  captureMaxRefRms: number;
  loggedLoopbackActive: boolean;
  lastLoopbackActiveAt: number;
  liveAsrSession?: LiveAsrSession;
  liveAsrSampleCount: number;
  lastSpeechRms: number;
  lastOwnerDoa?: number;
  lastOwnerDoaAt: number;
  interferenceRejects: Array<{ doa: number; at: number }>;
  activeInterferenceDoa?: number;
  activeInterferenceUntil: number;
  liveCall?: XiaoaiLiveCallController;
  pendingLiveController?: XiaoaiLiveCallController;
  liveCallEpoch: number;
  liveCallPending: boolean;
}

interface CaptureMeta {
  keyword?: string;
  isFollowUp: boolean;
  deadlineAt: number;
  endSilenceMs: number;
  maxUtteranceMs: number;
  silentWake?: boolean;
  noiseRearmCount?: number;
  wakeSpeaker?: XiaoaiMatchedSpeaker;
  wakeDoa?: number;
  audioDecisionVerdict?: VoiceAudioGateVerdict;
  audioDecisionSpeechSamples?: number;
  speechOnlySamples?: number;
}

export function decodePcm16leToFloat32(
  chunk: Buffer,
  leftoverByte: number | null,
): { samples: Float32Array; leftoverByte: number | null } {
  const buf = leftoverByte !== null
    ? Buffer.concat([Buffer.from([leftoverByte & 0xff]), chunk])
    : chunk;
  const usablePairs = Math.floor(buf.length / 2);
  const lastByte = buf.length % 2 === 1 ? buf[buf.length - 1] : undefined;
  const nextLeftover = lastByte !== undefined ? lastByte : null;
  if (usablePairs === 0) {
    return { samples: new Float32Array(0), leftoverByte: nextLeftover };
  }
  const samples = new Float32Array(usablePairs);
  for (let i = 0; i < usablePairs; i++) {
    samples[i] = buf.readInt16LE(i * 2) / 32768;
  }
  return { samples, leftoverByte: nextLeftover };
}

export function decodePcm32leToFloat32(
  chunk: Buffer,
  leftover: Buffer,
  dcState?: DcBlockerState,
): { samples: Float32Array; leftover: Buffer } {
  const buf = leftover.length > 0 ? Buffer.concat([leftover, chunk]) : chunk;
  const usableFrames = Math.floor(buf.length / 4);
  const remainder = buf.length % 4;
  const nextLeftover = remainder > 0
    ? Buffer.from(buf.subarray(usableFrames * 4))
    : Buffer.alloc(0);
  if (usableFrames === 0) {
    return { samples: new Float32Array(0), leftover: nextLeftover };
  }
  const samples = new Float32Array(usableFrames);
  for (let i = 0; i < usableFrames; i++) {
    const x = buf.readInt32LE(i * 4) / 2147483648;
    if (dcState) {
      const y = x - dcState.prevX + 0.995 * dcState.prevY;
      dcState.prevX = x;
      dcState.prevY = y;
      samples[i] = y;
    } else {
      samples[i] = x;
    }
  }
  return { samples, leftover: nextLeftover };
}

function createEmptyMicArrays(count = 6): Float32Array[][] {
  return Array.from({ length: count }, () => []);
}

function sliceMultiChunk(
  chunk: MultiChannelAudioChunk | undefined,
  start: number,
  end?: number,
): MultiChannelAudioChunk | undefined {
  if (!chunk) return undefined;
  return {
    mics: chunk.mics.map(m => m.subarray(start, end)),
    ref: chunk.ref.length > 0 ? chunk.ref.subarray(start, end) : chunk.ref,
    refRms: chunk.refRms,
  };
}

function pushMultiBoundedSamples(
  micArrays: Float32Array[][],
  refArray: Float32Array[],
  currentSamples: number,
  chunk: MultiChannelAudioChunk,
  limitSamples: number,
): number {
  const len = chunk.mics[0]?.length ?? 0;
  if (len === 0) return currentSamples;
  while (micArrays.length < chunk.mics.length) {
    micArrays.push([]);
  }
  for (let i = 0; i < chunk.mics.length; i++) {
    micArrays[i]!.push(chunk.mics[i]!);
  }
  if (chunk.ref.length > 0) {
    refArray.push(chunk.ref);
  }
  let total = currentSamples + len;
  while (total > limitSamples && (micArrays[0]?.length ?? 0) > 1) {
    const removed = micArrays[0]!.shift();
    for (let i = 1; i < chunk.mics.length; i++) {
      micArrays[i]!.shift();
    }
    if (refArray.length > 0) {
      refArray.shift();
    }
    if (removed) total -= removed.length;
  }
  return total;
}

function appendMultiChunk(
  micArrays: Float32Array[][],
  refArray: Float32Array[],
  chunk: MultiChannelAudioChunk,
): void {
  const len = chunk.mics[0]?.length ?? 0;
  if (len === 0) return;
  while (micArrays.length < chunk.mics.length) {
    micArrays.push([]);
  }
  for (let i = 0; i < chunk.mics.length; i++) {
    micArrays[i]!.push(chunk.mics[i]!);
  }
  if (chunk.ref.length > 0) {
    refArray.push(chunk.ref);
  }
}

function concatMultiArrays(
  micArrays: Float32Array[][],
  refArray: Float32Array[],
  trimTrailingSamples = 0,
): { mics: Float32Array[]; ref?: Float32Array } | undefined {
  if (micArrays.length === 0 || (micArrays[0]?.length ?? 0) === 0) {
    return undefined;
  }
  const mics = micArrays.map(chunks => concatFloat32Arrays(chunks));
  const fullLen = mics[0]?.length ?? 0;
  if (fullLen === 0) return undefined;
  const keepLen = trimTrailingSamples > 0 && fullLen - trimTrailingSamples >= msToSamples(280)
    ? fullLen - trimTrailingSamples
    : fullLen;
  const trimmedMics = keepLen < fullLen ? mics.map(m => m.subarray(0, keepLen)) : mics;
  let ref: Float32Array | undefined;
  if (refArray.length > 0) {
    const rawRef = concatFloat32Arrays(refArray);
    ref = keepLen < rawRef.length ? rawRef.subarray(0, keepLen) : rawRef;
  }
  return { mics: trimmedMics, ...(ref && ref.length > 0 ? { ref } : {}) };
}

function concatTrailingMultiArrays(
  micArrays: Float32Array[][],
  refArray: Float32Array[],
  maxSamples: number,
): { mics: Float32Array[]; ref?: Float32Array } | undefined {
  const joined = concatMultiArrays(micArrays, refArray);
  if (!joined) return undefined;
  const fullLen = joined.mics[0]?.length ?? 0;
  if (maxSamples <= 0 || fullLen <= maxSamples) return joined;
  const start = fullLen - maxSamples;
  const mics = joined.mics.map(m => m.subarray(start));
  const ref = joined.ref && joined.ref.length >= fullLen
    ? joined.ref.subarray(start)
    : joined.ref;
  return { mics, ...(ref && ref.length > 0 ? { ref } : {}) };
}

function pushBoundedSamples(
  chunks: Float32Array[],
  currentSamples: number,
  chunk: Float32Array,
  limitSamples: number,
): number {
  chunks.push(chunk);
  let total = currentSamples + chunk.length;
  while (total > limitSamples && chunks.length > 1) {
    const removed = chunks.shift();
    if (removed) total -= removed.length;
  }
  return total;
}

function concatFloat32Arrays(chunks: Float32Array[]): Float32Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function concatTrailingSamples(chunks: Float32Array[], maxSamples: number): Float32Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  if (total <= maxSamples) return concatFloat32Arrays(chunks);
  const out = new Float32Array(maxSamples);
  let remaining = maxSamples;
  for (let i = chunks.length - 1; i >= 0 && remaining > 0; i--) {
    const chunk = chunks[i];
    if (!chunk) continue;
    if (chunk.length <= remaining) {
      remaining -= chunk.length;
      out.set(chunk, remaining);
    } else {
      out.set(chunk.subarray(chunk.length - remaining), 0);
      remaining = 0;
    }
  }
  return out;
}

function buildStreamSshBaseArgs(target: XiaoaiSshTarget): string[] {
  if (!isValidSshUserHost(target.userHost)) {
    throw new Error(`无效的 SSH userHost 格式: ${target.userHost}`);
  }
  return [
    '-T',
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'ConnectTimeout=5',
    '-o', 'LogLevel=ERROR',
    '-o', 'HostKeyAlgorithms=+ssh-rsa',
    '-o', 'PubkeyAcceptedKeyTypes=+ssh-rsa',
    '-o', 'ControlMaster=no',
    '-o', 'ControlPath=none',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=2',
    ...(target.port ? ['-p', String(target.port)] : []),
    '--',
    target.userHost,
  ];
}

function defaultStreamFactory(
  target: XiaoaiSshTarget,
  device: string,
  spawnImpl: typeof spawn = spawn,
): XiaoaiKwsStreamHandle {
  const safeDevice = /^[a-zA-Z0-9_.:,-]+$/.test(device) ? device : 'noop';
  const safeKey = `${target.id}_${safeDevice}`.replace(/[^a-zA-Z0-9_-]/g, '_');
  const pidFile = `/tmp/friday_arecord_${safeKey}.pid`;
  const sessionTag = `${process.pid}_${Date.now()}_${++nextStreamSessionSeq}`;
  const qPidFile = `'${escapeShellSingleQuote(pidFile)}'`;
  const qTag = `'${escapeShellSingleQuote(sessionTag)}'`;
  // Track per-session remote `arecord` PID so cleanup never kills unrelated `arecord` processes.
  const killPrevSession = [
    `PIDFILE=${qPidFile};`,
    `if [ -f "$PIDFILE" ] && [ ! -L "$PIDFILE" ]; then`,
    `set -- $(cat "$PIDFILE" 2>/dev/null || true);`,
    `case "$1" in ''|*[!0-9]*) ;; *) [ "$1" != "$$" ] && kill "$1" 2>/dev/null || true ;; esac;`,
    `fi`,
  ].join(' ');
  const recordPid = `if [ ! -L "$PIDFILE" ]; then printf '%s %s\\n' "$$" ${qTag} > "$PIDFILE"; fi`;
  const arrayCaptureCmd = `if [ "${safeDevice}" = "noop" ] && grep -q 'pcm.Capture' /etc/asound.conf 2>/dev/null && grep -q 'channels 8' /etc/asound.conf 2>/dev/null; then printf '${AUDIO_STREAM_MAGIC_8CH_S16}'; exec arecord -D Capture -f S16_LE -r ${SAMPLE_RATE} -c 8 -t raw -q; fi`;
  const fallbackCmd = `printf '${AUDIO_STREAM_MAGIC_1CH_S32}'; exec arecord -D ${safeDevice} -f S32_LE -r ${SAMPLE_RATE} -c 1 -t raw -q`;
  const remoteCmd = [killPrevSession, recordPid, arrayCaptureCmd, fallbackCmd].join('; ');

  const args = [...buildStreamSshBaseArgs(target), remoteCmd];
  const child = spawnImpl('ssh', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let exited = false;
  let killEscalationTimer: ReturnType<typeof setTimeout> | undefined;
  let remoteCleanupStarted = false;

  const markExited = () => {
    exited = true;
    if (killEscalationTimer) {
      clearTimeout(killEscalationTimer);
      killEscalationTimer = undefined;
    }
  };
  child.once('exit', markExited);
  child.once('close', markExited);

  return {
    stdout: child.stdout,
    stderr: child.stderr,
    sampleFormat: 's32le',
    kill: () => {
      if (!exited) {
        try {
          child.kill('SIGTERM');
        } catch {
          // Ignore already-exited process
        }
        if (!killEscalationTimer) {
          killEscalationTimer = setTimeout(() => {
            killEscalationTimer = undefined;
            if (!exited) {
              try {
                child.kill('SIGKILL');
              } catch {
                // Ignore
              }
            }
          }, STREAM_KILL_ESCALATION_MS);
          killEscalationTimer.unref();
        }
      }
      if (!remoteCleanupStarted && child.pid) {
        remoteCleanupStarted = true;
        const cleanupCmd = [
          `PIDFILE=${qPidFile};`,
          `if [ -f "$PIDFILE" ] && [ ! -L "$PIDFILE" ]; then`,
          `set -- $(cat "$PIDFILE" 2>/dev/null || true);`,
          `if [ "$2" = ${qTag} ]; then rm -f "$PIDFILE"; case "$1" in ''|*[!0-9]*) ;; *) kill "$1" 2>/dev/null || true ;; esac; fi;`,
          `fi`,
        ].join(' ');
        try {
          const cleanup = spawnImpl('ssh', [...buildStreamSshBaseArgs(target), cleanupCmd], { stdio: 'ignore' });
          cleanup.on('error', () => {});
          cleanup.unref();
        } catch {
          // Best-effort remote cleanup
        }
      }
    },
    onClose: (cb) => {
      let closeNotified = false;
      const notifyClose = (code: number | null) => {
        if (closeNotified) return;
        closeNotified = true;
        cb(code);
      };
      child.once('close', notifyClose);
      child.once('error', () => notifyClose(1));
    },
  };
}

function defaultSpotterFactory(config: { modelsDir: string; keywordsFile: string }): XiaoaiKwsSpotter {
  const req = createRequire(import.meta.url);
  const sherpa = req('sherpa-onnx-node') as { KeywordSpotter: SherpaKeywordSpotterCtor };
  const spotter = new sherpa.KeywordSpotter({
    featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
    modelConfig: {
      transducer: {
        encoder: join(config.modelsDir, 'encoder.onnx'),
        decoder: join(config.modelsDir, 'decoder.onnx'),
        joiner: join(config.modelsDir, 'joiner.onnx'),
      },
      tokens: join(config.modelsDir, 'tokens.txt'),
      numThreads: 1,
      provider: 'cpu',
      debug: 0,
    },
    maxActivePaths: 8,
    numTrailingBlanks: 0,
    keywordsScore: 1.45,
    keywordsThreshold: 0.16,
    keywordsFile: config.keywordsFile,
  });
  return {
    createStream: () => spotter.createStream(),
    acceptWaveform: (stream, samples, sampleRate) => {
      (stream as SherpaOnlineStream).acceptWaveform({ samples, sampleRate });
    },
    isReady: (stream) => spotter.isReady(stream as SherpaOnlineStream),
    decode: (stream) => spotter.decode(stream as SherpaOnlineStream),
    getResult: (stream) => spotter.getResult(stream as SherpaOnlineStream)?.keyword ?? '',
    reset: (stream) => spotter.reset(stream as SherpaOnlineStream),
  };
}

function resolveAsrModelFile(asrModelsDir: string): string | undefined {
  const int8 = join(asrModelsDir, 'model.int8.onnx');
  if (existsSync(int8)) return int8;
  const fp32 = join(asrModelsDir, 'model.onnx');
  if (existsSync(fp32)) return fp32;
  return undefined;
}

async function defaultRecognizerFactory(config: { asrModelsDir: string }): Promise<XiaoaiAsrRecognizer> {
  const req = createRequire(import.meta.url);
  const sherpa = req('sherpa-onnx-node') as { OfflineRecognizer: SherpaOfflineRecognizerCtor };
  const modelPath = resolveAsrModelFile(config.asrModelsDir);
  const tokensPath = join(config.asrModelsDir, 'tokens.txt');
  if (!modelPath || !existsSync(tokensPath)) {
    throw new Error(`本地 ASR 模型缺失 (${config.asrModelsDir})`);
  }
  const useParaformer = existsSync(join(config.asrModelsDir, 'paraformer.flag'));
  const recognizer = await sherpa.OfflineRecognizer.createAsync({
    featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
    modelConfig: {
      ...(useParaformer
        ? { paraformer: { model: modelPath } }
        : {
            senseVoice: {
              model: modelPath,
              language: 'zh',
              useInverseTextNormalization: 1,
            },
          }),
      tokens: tokensPath,
      numThreads: Math.min(4, Math.max(1, Math.floor(cpus().length / 2))),
      provider: 'cpu',
      debug: 0,
    },
  });
  return {
    transcribe: async (samples, sampleRate) => {
      const stream = recognizer.createStream();
      stream.acceptWaveform({ samples: normalizeUtteranceSamples(samples), sampleRate });
      const res = await recognizer.decodeAsync(stream);
      return res?.text ?? '';
    },
  };
}

export function computeKwsGain(samples: Float32Array, ambientRms: number): number {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const abs = Math.abs(samples[i] ?? 0);
    if (abs > peak) peak = abs;
  }
  const ambientGain = Math.min(40, Math.max(1, 0.045 / Math.max(ambientRms || 0.0006, 0.00022)));
  const peakCap = peak > 0.001 ? 0.55 / peak : 40;
  return Math.max(1, Math.min(ambientGain, peakCap));
}

export function updateAmbientNoiseRms(currentNoiseRms: number, chunkRms: number): number {
  if (chunkRms <= 0) return currentNoiseRms > 0 ? currentNoiseRms : 0.0004;
  const clampedInit = Math.min(0.02, Math.max(0.00008, chunkRms));
  if (currentNoiseRms <= 0) return clampedInit;
  let next: number;
  if (chunkRms <= currentNoiseRms) {
    next = currentNoiseRms * 0.90 + chunkRms * 0.10;
  } else if (chunkRms <= currentNoiseRms * 3.0) {
    next = currentNoiseRms * 0.96 + chunkRms * 0.04;
  } else {
    next = currentNoiseRms * 0.995 + Math.min(chunkRms, currentNoiseRms * 5.0) * 0.005;
  }
  return Math.min(0.025, Math.max(0.00008, next));
}

export function computeForegroundSpeechGate(noiseRms: number, wakeRefRms: number): number {
  const safeNoise = Math.max(0.00008, noiseRms);
  const wakeFloor = wakeRefRms > 0 ? Math.min(safeNoise * 6.0, wakeRefRms * 0.20) : 0;
  return Math.max(safeNoise * 1.65, wakeFloor);
}

export function computeKwsIdleGateRms(
  ambientRms: number,
  sampleFormat?: 's16le' | 's32le' | 'array8',
  speechRmsThreshold = DEFAULT_SPEECH_RMS_THRESHOLD,
): number {
  if (sampleFormat === 'array8') {
    const safeAmbient = Math.max(0.00022, ambientRms || 0.00030);
    return Math.max(0.00060, Math.min(0.0018, safeAmbient * 1.75));
  }
  if (sampleFormat === 's32le') {
    const safeAmbient = Math.max(0.00025, ambientRms || 0.00035);
    return Math.max(0.00075, Math.min(0.0020, safeAmbient * 1.45));
  }
  const safeAmbient = Math.max(0.0004, ambientRms || 0.0008);
  return Math.max(
    Math.min(speechRmsThreshold * 0.45, 0.004),
    Math.min(speechRmsThreshold * 0.85, safeAmbient * 1.50),
  );
}

function defaultVadFactory(config: { vadModelPath: string; speechRmsThreshold: number }): XiaoaiSpeechDetector {
  if (!existsSync(config.vadModelPath)) {
    return {
      isSpeech: (samples) => computeRms(samples) >= config.speechRmsThreshold,
      reset: () => {},
    };
  }
  const req = createRequire(import.meta.url);
  const sherpa = req('sherpa-onnx-node') as { Vad: SherpaVadCtor };
  const vad = new sherpa.Vad(
    {
      sileroVad: {
        model: config.vadModelPath,
        threshold: 0.38,
        minSilenceDuration: 0.25,
        minSpeechDuration: 0.06,
        windowSize: 512,
        maxSpeechDuration: 12,
      },
      sampleRate: SAMPLE_RATE,
      numThreads: 1,
      provider: 'cpu',
      debug: 0,
    },
    30,
  );
  let noiseRms = 0;
  let wakeRefRms = 0;
  const trailingSilenceFlushSamples = msToSamples(320);
  let trailingZeroFlushedSamples = trailingSilenceFlushSamples;
  let bufferedSamples = 0;
  const maxBufferedSamples = msToSamples(20_000);
  const hardResetSamples = msToSamples(26_000);
  const resetVad = () => {
    vad.reset();
    bufferedSamples = 0;
  };
  return {
    observeAmbient: (samples, precomputedRms) => {
      noiseRms = updateAmbientNoiseRms(noiseRms, precomputedRms ?? computeRms(samples));
    },
    markWake: (wakeRms) => {
      wakeRefRms = Math.max(0, wakeRms);
    },
    isSpeech: (samples) => {
      const rawRms = computeRms(samples);
      if (noiseRms <= 0) noiseRms = updateAmbientNoiseRms(0, rawRms);
      const vadActive = vad.isDetected();
      // Enforce a minimum RMS floor so thermal room hiss (~0.00025) never latches Silero VAD
      const minSpeechRms = Math.max(0.00048, computeForegroundSpeechGate(noiseRms, wakeRefRms));
      const lowGateFactor = vadActive ? 0.52 : 0.75;
      if (rawRms < minSpeechRms * lowGateFactor) {
        if (vadActive || trailingZeroFlushedSamples < trailingSilenceFlushSamples) {
          vad.acceptWaveform(new Float32Array(samples.length));
          bufferedSamples += samples.length;
          while (!vad.isEmpty()) {
            vad.pop();
          }
          trailingZeroFlushedSamples += samples.length;
          if ((!vad.isDetected() && trailingZeroFlushedSamples >= trailingSilenceFlushSamples) || bufferedSamples >= hardResetSamples) {
            resetVad();
          }
        } else if (bufferedSamples >= maxBufferedSamples && !vadActive) {
          resetVad();
        }
        if (rawRms > 0 && rawRms <= noiseRms * 2.0) {
          noiseRms = updateAmbientNoiseRms(noiseRms, rawRms);
        }
        return false;
      }

      trailingZeroFlushedSamples = 0;
      const gain = Math.min(60, Math.max(1, 0.020 / Math.max(noiseRms, 0.00022)));
      let vadInput = samples;
      if (gain > 1.05) {
        const boosted = new Float32Array(samples.length);
        for (let i = 0; i < samples.length; i++) {
          boosted[i] = Math.tanh((samples[i] ?? 0) * gain);
        }
        vadInput = boosted;
      }
      vad.acceptWaveform(vadInput);
      bufferedSamples += vadInput.length;
      let sawSegment = !vad.isEmpty();
      while (!vad.isEmpty()) {
        vad.pop();
        sawSegment = true;
      }
      const vadDetectedNow = vad.isDetected();
      if ((sawSegment && !vadDetectedNow) || (bufferedSamples >= maxBufferedSamples && !vadDetectedNow) || bufferedSamples >= hardResetSamples) {
        resetVad();
      }
      const detected = vadDetectedNow
        || sawSegment
        || (samples.length < 512 && computeRms(vadInput) >= 0.045);
      return detected && rawRms >= (vadActive ? minSpeechRms * 0.75 : minSpeechRms);
    },
    reset: () => {
      resetVad();
      trailingZeroFlushedSamples = trailingSilenceFlushSamples;
    },
  };
}

export class XiaoaiKwsMonitor {
  private readonly kwsDir: string;
  private readonly modelsDir: string;
  private readonly keywordsFile: string;
  private readonly asrModelsDir: string;
  private readonly vadModelPath: string;
  private readonly cooldownMs: number;
  private readonly probeDurationMs: number;
  private readonly chimeDiscardMs: number;
  private readonly maxWaitSpeechMs: number;
  private readonly endSilenceMs: number;
  private readonly enableCloudEndpointProbe: boolean;
  private readonly endpointProbeSilenceMs: number;
  private readonly endpointExtendSilenceMs: number;
  private readonly localTurnProbeSilenceMs: number;
  private readonly localTurnExtendSilenceMs: number;
  private readonly maxUtteranceMs: number;
  private readonly speechRmsThreshold: number;
  private readonly minWakeDurationMs: number;
  private readonly minLowGainWakeRms: number;
  private readonly wakeAsrConfirm: boolean;
  private readonly asrWakeRescue: boolean;
  private readonly idleEnergyGate: boolean;
  private readonly options: XiaoaiKwsMonitorOptions;
  private readonly workers = new Map<string, ActiveWorker>();
  private spotter?: XiaoaiKwsSpotter;
  private recognizer?: XiaoaiAsrRecognizer;
  private recognizerPromise?: Promise<XiaoaiAsrRecognizer | undefined>;
  private denoiserManager?: XiaoaiSpeechDenoiserManager;
  private denoiserDownloadStarted = false;
  private denoiserAbort?: AbortController;
  private turnDetector?: XiaoaiTurnDetectorLike;
  private closed = false;
  private warnedMissingModels = false;
  private warnedMissingAsr = false;

  constructor(options: XiaoaiKwsMonitorOptions) {
    this.options = options;
    setDefaultXiaoaiSshHome(options.homeDir);
    this.kwsDir = join(options.homeDir, 'xiaoai-kws');
    this.modelsDir = options.modelsDir ?? join(this.kwsDir, 'models');
    this.keywordsFile = options.keywordsFile ?? join(this.kwsDir, 'keywords.txt');
    this.asrModelsDir = options.asrModelsDir ?? join(this.kwsDir, 'asr');
    this.vadModelPath = options.vadModelPath ?? join(this.kwsDir, 'silero_vad.onnx');
    this.cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.probeDurationMs = options.probeDurationMs ?? DEFAULT_PROBE_DURATION_MS;
    this.chimeDiscardMs = options.chimeDiscardMs ?? DEFAULT_CHIME_DISCARD_MS;
    this.maxWaitSpeechMs = options.maxWaitSpeechMs ?? DEFAULT_MAX_WAIT_SPEECH_MS;
    this.endSilenceMs = options.endSilenceMs ?? DEFAULT_END_SILENCE_MS;
    this.enableCloudEndpointProbe = options.enableCloudEndpointProbe ?? false;
    this.endpointProbeSilenceMs = options.endpointProbeSilenceMs ?? DEFAULT_ENDPOINT_PROBE_SILENCE_MS;
    this.endpointExtendSilenceMs = options.endpointExtendSilenceMs ?? DEFAULT_ENDPOINT_EXTEND_SILENCE_MS;
    this.localTurnProbeSilenceMs = options.localTurnProbeSilenceMs ?? 300;
    this.localTurnExtendSilenceMs = options.localTurnExtendSilenceMs ?? 1_850;
    this.maxUtteranceMs = options.maxUtteranceMs ?? DEFAULT_MAX_UTTERANCE_MS;
    this.speechRmsThreshold = options.speechRmsThreshold ?? DEFAULT_SPEECH_RMS_THRESHOLD;
    this.minWakeDurationMs = options.minWakeDurationMs ?? (options.spotterFactory ? 0 : 240);
    this.minLowGainWakeRms = options.minLowGainWakeRms ?? (options.spotterFactory ? 0 : 0.00065);
    this.wakeAsrConfirm = options.wakeAsrConfirm ?? !options.spotterFactory;
    this.asrWakeRescue = options.asrWakeRescue ?? !options.spotterFactory;
    this.idleEnergyGate = options.idleEnergyGate ?? !options.spotterFactory;
    this.denoiserManager = new XiaoaiSpeechDenoiserManager({
      homeDir: options.homeDir,
      denoiserModelsDir: options.denoiserModelsDir,
      denoiserFactory: options.denoiserFactory,
    });
    this.turnDetector = options.turnDetector
      ?? (!options.spotterFactory
        ? new XiaoaiTurnDetectorManager({
            homeDir: options.homeDir,
            modelsDir: options.turnModelsDir,
            fetchImpl: options.asrFetchImpl,
          })
        : undefined);
  }

  getStatus(channelId?: string, targetId?: string): {
    active: boolean;
    capturing: boolean;
    workers: XiaoaiKwsWorkerStatus[];
  } {
    const workers: XiaoaiKwsWorkerStatus[] = [];
    for (const worker of this.workers.values()) {
      if (channelId && worker.channel.id !== channelId) continue;
      if (targetId && worker.target.id !== targetId) continue;
      const capturing = !worker.stopped && (worker.mode !== 'kws' || worker.transcribingCount > 0);
      workers.push({
        channelId: worker.channel.id,
        targetId: worker.target.id,
        mode: worker.mode,
        capturing,
        transcribing: worker.transcribingCount > 0,
        activeKeyword: worker.activeKeyword,
        isFollowUpCapture: worker.isFollowUpCapture,
      });
    }
    return {
      active: workers.length > 0,
      capturing: workers.some((w) => w.capturing),
      workers,
    };
  }

  isCapturing(channelId: string, targetId?: string): boolean {
    for (const worker of this.workers.values()) {
      if (worker.channel.id !== channelId) continue;
      if (targetId && worker.target.id !== targetId) continue;
      if (worker.mode !== 'kws' || worker.transcribingCount > 0) return true;
    }
    return false;
  }

  private isReadyOnDisk(): boolean {
    const required = [
      join(this.modelsDir, 'encoder.onnx'),
      join(this.modelsDir, 'decoder.onnx'),
      join(this.modelsDir, 'joiner.onnx'),
      join(this.modelsDir, 'tokens.txt'),
    ];
    if (!this.options.spotterFactory && !required.every((file) => existsSync(file))) {
      return false;
    }
    const expectedKeywords = `${DEFAULT_XIAOAI_KEYWORDS.join('\n')}\n`;
    if (!this.options.keywordsFile) {
      const versionFile = join(this.kwsDir, 'keywords.version');
      const currentVersion = existsSync(versionFile) ? readFileSync(versionFile, 'utf8').trim() : '';
      if (!existsSync(this.keywordsFile) || currentVersion !== XIAOAI_KEYWORDS_VERSION) {
        mkdirSync(this.kwsDir, { recursive: true });
        writeFileSync(this.keywordsFile, expectedKeywords, 'utf8');
        writeFileSync(versionFile, `${XIAOAI_KEYWORDS_VERSION}\n`, 'utf8');
      }
    } else if (!existsSync(this.keywordsFile)) {
      mkdirSync(this.kwsDir, { recursive: true });
      writeFileSync(this.keywordsFile, expectedKeywords, 'utf8');
    }
    return true;
  }

  private isAsrReadyOnDisk(): boolean {
    if (this.options.recognizerFactory) return true;
    return Boolean(resolveAsrModelFile(this.asrModelsDir)) && existsSync(join(this.asrModelsDir, 'tokens.txt'));
  }

  private ensureSpotter(): XiaoaiKwsSpotter | undefined {
    if (this.spotter) return this.spotter;
    if (!this.isReadyOnDisk()) {
      if (!this.warnedMissingModels) {
        this.warnedMissingModels = true;
        this.options.onError?.(
          'xiaoai-kws',
          new Error(`KWS 模型未就绪 (${this.modelsDir})，跳过常驻唤醒监听`),
        );
      }
      return undefined;
    }
    const factory = this.options.spotterFactory ?? defaultSpotterFactory;
    this.spotter = factory({ modelsDir: this.modelsDir, keywordsFile: this.keywordsFile });
    return this.spotter;
  }

  private ensureRecognizer(): Promise<XiaoaiAsrRecognizer | undefined> {
    if (this.recognizer) return Promise.resolve(this.recognizer);
    if (this.recognizerPromise) return this.recognizerPromise;
    const hasLocal = this.isAsrReadyOnDisk();
    if (this.options.recognizerFactory) {
      this.recognizerPromise = Promise.resolve(this.options.recognizerFactory({ asrModelsDir: this.asrModelsDir }))
        .then((rec) => {
          if (this.closed) {
            rec.free?.();
            return undefined;
          }
          this.recognizer = rec;
          return rec;
        })
        .catch((error) => {
          this.recognizerPromise = undefined;
          this.options.onError?.('xiaoai-kws', error);
          return undefined;
        });
      return this.recognizerPromise;
    }

    const hasCloud = Boolean(this.options.resolveGoogleCredentials);
    if (!hasLocal && !hasCloud) {
      if (!this.warnedMissingAsr) {
        this.warnedMissingAsr = true;
        this.options.onError?.(
          'xiaoai-kws',
          new Error(`本地 ASR 模型未就绪 (${this.asrModelsDir})，无法进行直连语音识别`),
        );
      }
      return Promise.resolve(undefined);
    }

    const hybrid = createHybridAsrRecognizer({
      homeDir: this.options.homeDir,
      resolveGoogleCredentials: this.options.resolveGoogleCredentials,
      fetchImpl: this.options.asrFetchImpl,
      localRecognizerFactory: () => (hasLocal
        ? defaultRecognizerFactory({ asrModelsDir: this.asrModelsDir })
        : Promise.resolve(undefined)),
    });
    this.recognizer = hybrid;
    this.recognizerPromise = Promise.resolve(hybrid);
    return this.recognizerPromise;
  }

  private createWorkerVad(): XiaoaiSpeechDetector {
    const factory = this.options.vadFactory ?? defaultVadFactory;
    return factory({
      vadModelPath: this.vadModelPath,
      speechRmsThreshold: this.speechRmsThreshold,
    });
  }

  sync(channels: ImChannelConfig[]): void {
    if (this.closed) return;

    const desired = new Map<string, { channel: ImChannelConfig; target: XiaoaiSshTarget; device: string }>();
    for (const channel of channels) {
      if (!channel.enabled || channel.platform !== 'xiaoai') continue;
      const targets = parseXiaoaiSshTargets(channel.apiBase);
      if (targets.length === 0) continue;
      const apiOptions = parseXiaoaiApiOptions(channel.apiBase);
      if (!apiOptions.kws) continue;

      for (const target of targets) {
        desired.set(`${channel.id}:${target.id}`, {
          channel,
          target,
          device: apiOptions.kwsDevice,
        });
      }
    }

    for (const [key, worker] of this.workers.entries()) {
      const next = desired.get(key);
      if (
        !next
        || next.target.userHost !== worker.target.userHost
        || next.target.port !== worker.target.port
        || next.device !== worker.device
      ) {
        this.stopWorker(worker);
        this.workers.delete(key);
      } else {
        worker.channel = next.channel;
      }
    }

    if (desired.size === 0) return;

    const spotter = this.ensureSpotter();
    if (!spotter) return;
    void this.ensureRecognizer();
    if (
      !this.options.streamFactory
      && !this.options.streamSpawn
      && !this.options.spotterFactory
      && !this.options.denoiserFactory
      && !this.denoiserDownloadStarted
    ) {
      this.denoiserDownloadStarted = true;
      this.denoiserAbort = new AbortController();
      void ensureXiaoaiDenoiserModel({
        homeDir: this.options.homeDir,
        denoiserModelsDir: this.options.denoiserModelsDir,
        signal: this.denoiserAbort.signal,
      }).catch((err) => {
        if (this.closed) return;
        console.warn(`[xiaoai-denoiser] 下载降噪模型失败（将使用未降噪音频）: ${err instanceof Error ? err.message : String(err)}`);
      });
    }

    for (const [key, spec] of desired.entries()) {
      if (this.workers.has(key)) continue;
      const worker: ActiveWorker = {
        key,
        channel: spec.channel,
        target: spec.target,
        device: spec.device,
        stopped: false,
        mode: 'kws',
        captureEpoch: 0,
        leftoverByte: null,
        leftoverBytes: Buffer.alloc(0),
        headerPending: false,
        headerBuf: Buffer.alloc(0),
        resolvedSampleFormat: 's16le',
        resolvedChannels: 1,
        multiDcStates: Array.from({ length: 6 }, () => ({ prevX: 0, prevY: 0 })),
        multiCoalesceMics: createEmptyMicArrays(),
        multiCoalesceRef: [],
        multiCoalesceSamples: 0,
        dcState: { prevX: 0, prevY: 0 },
        ambientRms: 0,
        recentKwsRms: [],
        kwsRingChunks: [],
        kwsRingSamples: 0,
        kwsMultiRingMics: createEmptyMicArrays(),
        kwsMultiRingRef: [],
        kwsMultiRingSamples: 0,
        kwsPrevSample: 0,
        kwsGainState: 0,
        kwsGateActive: false,
        kwsGateHoldSamples: 0,
        kwsIdlePreRoll: [],
        kwsIdlePreRollSamples: 0,
        kwsIdlePreRollMultiMics: createEmptyMicArrays(),
        kwsIdlePreRollMultiRef: [],
        kwsIdlePreRollMultiSamples: 0,
        kwsBurstPreRoll: [],
        kwsBurstPreRollSamples: 0,
        kwsBurstPreRollMultiMics: createEmptyMicArrays(),
        kwsBurstPreRollMultiRef: [],
        kwsBurstPreRollMultiSamples: 0,
        kwsBurstChunks: [],
        kwsBurstSamples: 0,
        kwsBurstMultiMics: createEmptyMicArrays(),
        kwsBurstMultiRef: [],
        kwsBurstSpeechSamples: 0,
        kwsBurstSilenceSamples: 0,
        kwsBurstMaxRms: 0,
        kwsBurstFlushedLookahead: false,
        kwsRescueId: 0,
        kwsRescueInFlight: false,
        kwsRescueBurstMaxRms: 0,
        kwsPostRescueChunks: [],
        kwsPostRescueSpeech: false,
        kwsPostRescueSpeechSamples: 0,
        kwsPostRescueMaxRms: 0,
        kwsWakeRescueId: 0,
        kwsWakeRescueInFlight: false,
        kwsWakeRescueChunks: [],
        kwsWakeRescueMultiMics: createEmptyMicArrays(),
        kwsWakeRescueMultiRef: [],
        kwsWakeRescueSamples: 0,
        reconnectAttempt: 0,
        lastWakeAt: 0,
        activeKeyword: '',
        activeProbeDurationMs: this.probeDurationMs,
        activeWakeDurationMs: 0,
        activeWakeUrgent: undefined,
        activeWakeSpeaker: undefined,
        activeWakeScore: undefined,
        activeWakeMaxRms: undefined,
        activeWakeDoa: undefined,
        activeWakeSilent: false,
        isFollowUpCapture: false,
        captureDeadlineAt: 0,
        sawOwnerInLiveCapture: false,
        liveNonOwnerStreak: 0,
        lastLiveCheckSamples: 0,
        liveCheckInFlight: false,
        capturePauseEpoch: 0,
        endpointProbeInFlight: false,
        endpointProbesUsed: 0,
        endpointProbedThisPause: false,
        dynamicEndSilenceMs: undefined,
        lastAudioDecisionVerdict: undefined,
        lastAudioDecisionSpeechSamples: 0,
        lastWakeVerifyDecisionAt: 0,
        probeChunks: [],
        probeMultiMics: createEmptyMicArrays(),
        probeMultiRef: [],
        probeSamples: 0,
        probeSkipSamplesRemaining: 0,
        probeSawSpeech: false,
        chimeDiscardSamples: 0,
        chimeTailGuardSamples: 0,
        noiseRearmCount: 0,
        preRollChunks: [],
        preRollMultiMics: createEmptyMicArrays(),
        preRollMultiRef: [],
        preRollSamples: 0,
        preRollMultiSamples: 0,
        audioChunks: [],
        captureMultiMics: createEmptyMicArrays(),
        captureMultiRef: [],
        speechStarted: false,
        waitSamples: 0,
        currentMaxWaitMs: this.maxWaitSpeechMs,
        currentEndSilenceMs: this.endSilenceMs,
        currentMaxUtteranceMs: this.maxUtteranceMs,
        silenceSamples: 0,
        utteranceSamples: 0,
        transcribingCount: 0,
        captureMaxRms: 0,
        captureMaxRefRms: 0,
        loggedLoopbackActive: false,
        lastLoopbackActiveAt: 0,
        liveAsrSampleCount: 0,
        lastSpeechRms: 0,
        lastOwnerDoa: undefined,
        lastOwnerDoaAt: 0,
        interferenceRejects: [],
        activeInterferenceDoa: undefined,
        activeInterferenceUntil: 0,
        liveCall: undefined,
        pendingLiveController: undefined,
        liveCallEpoch: 0,
        liveCallPending: false,
      };
      this.workers.set(key, worker);
      this.startWorkerStream(worker, spotter);
      if (this.asrWakeRescue && !this.options.recognizerFactory && !this.recognizer && !this.recognizerPromise) {
        void this.ensureRecognizer().catch(() => {});
      }
      this.turnDetector?.prewarm();
    }
  }

  /** Stop an active full-duplex live call session on matching worker(s) and return to KWS listening. */
  stopLiveCall(channelId: string, targetId?: string, reason = 'manual_stop'): boolean {
    let stoppedAny = false;
    for (const worker of this.workers.values()) {
      if (worker.channel.id !== channelId) continue;
      if (targetId && worker.target.id !== targetId) continue;
      if (worker.mode !== 'live_call' && !worker.liveCall && !worker.liveCallPending && !worker.pendingLiveController) {
        continue;
      }
      worker.liveCallEpoch++;
      worker.liveCallPending = false;
      const pending = worker.pendingLiveController;
      worker.pendingLiveController = undefined;
      pending?.close(reason);
      const active = worker.liveCall;
      worker.liveCall = undefined;
      active?.close(reason);
      worker.onlineBeamformer?.setPreferredAzimuth(undefined);
      if (worker.mode === 'live_call') {
        worker.captureEpoch++;
        worker.lastWakeAt = Date.now();
        this.resetWorkerCapture(worker, this.spotter);
      }
      stoppedAny = true;
    }
    return stoppedAny;
  }

  hasActiveWorker(channelId: string, targetId?: string): boolean {
    if (this.closed) return false;
    for (const worker of this.workers.values()) {
      if (worker.channel.id === channelId && !worker.stopped && (!targetId || worker.target.id === targetId)) {
        return true;
      }
    }
    return false;
  }

  private isHardwareLowGainStream(worker: ActiveWorker): boolean {
    return worker.resolvedSampleFormat === 's32le' || worker.resolvedChannels >= 6;
  }

  private isBypassedLoopbackSelfEcho(worker: ActiveWorker, keyword: string, now = Date.now()): boolean {
    if (keyword.trim() !== '星期五') {
      return false;
    }
    if (!this.options.speakerGate?.isBypassed?.(worker.channel.id, worker.target.id)) {
      return false;
    }
    if (isXiaoaiSpeakingSelfEcho(worker.channel.id, worker.target.id, '星期五', now)) {
      return true;
    }
    return worker.lastLoopbackActiveAt > 0 && now - worker.lastLoopbackActiveAt < 900;
  }

  cancelFollowUpCapture(channelId: string, targetId: string): boolean {
    if (this.closed) return false;
    const worker = this.workers.get(`${channelId}:${targetId}`);
    if (!worker || worker.stopped) return false;
    if (worker.mode !== 'capturing' || !worker.isFollowUpCapture) return false;
    worker.captureEpoch++;
    this.resetWorkerCapture(worker, this.spotter);
    return true;
  }

  async transcribeExternalUtterance(
    samples: Float32Array,
    sampleRate: number,
    hotwords?: readonly string[],
    options?: { localOnly?: boolean },
  ): Promise<string | undefined> {
    if (this.closed) return undefined;
    const rec = await this.ensureRecognizer();
    if (!rec) return undefined;
    return rec.transcribe(samples, sampleRate, {
      ...(hotwords ? { hotwords } : {}),
      ...(options?.localOnly ? { localOnly: true } : {}),
    });
  }

  enterFollowUpCapture(
    channelId: string,
    targetId: string,
    options?: {
      waitMs?: number;
      discardMs?: number;
      endSilenceMs?: number;
      maxUtteranceMs?: number;
      allowDuringTranscribe?: boolean;
    },
  ): boolean {
    if (this.closed) return false;
    const worker = this.workers.get(`${channelId}:${targetId}`);
    if (!worker || worker.stopped || !worker.stream || !worker.kwsStream) return false;
    if (worker.mode !== 'kws' || (worker.transcribingCount > 0 && !options?.allowDuringTranscribe)) return false;

    worker.captureEpoch++;
    this.resetKwsBurst(worker, true);
    this.resetKwsIdleGate(worker);
    worker.mode = 'capturing';
    worker.activeKeyword = '连续对话';
    worker.activeProbeDurationMs = this.probeDurationMs;
    worker.activeWakeDurationMs = 0;
    worker.activeWakeUrgent = undefined;
    worker.activeWakeSpeaker = undefined;
    worker.activeWakeScore = undefined;
    worker.activeWakeMaxRms = undefined;
    worker.activeWakeDoa = undefined;
    worker.activeWakeSilent = false;
    worker.isFollowUpCapture = true;
    worker.probeChunks = [];
    worker.probeMultiMics = createEmptyMicArrays();
    worker.probeMultiRef = [];
    worker.probeSamples = 0;
    worker.probeSkipSamplesRemaining = 0;
    worker.probeSawSpeech = false;
    worker.preRollChunks = [];
    worker.preRollMultiMics = createEmptyMicArrays();
    worker.preRollMultiRef = [];
    worker.preRollSamples = 0;
    worker.preRollMultiSamples = 0;
    worker.audioChunks = [];
    worker.captureMultiMics = createEmptyMicArrays();
    worker.captureMultiRef = [];
    worker.speechStarted = false;
    worker.waitSamples = 0;
    worker.currentMaxWaitMs = Math.max(200, options?.waitMs ?? DEFAULT_FOLLOWUP_WAIT_SPEECH_MS);
    worker.currentEndSilenceMs = Math.max(30, options?.endSilenceMs ?? this.endSilenceMs);
    worker.currentMaxUtteranceMs = Math.max(400, options?.maxUtteranceMs ?? this.maxUtteranceMs);
    worker.captureDeadlineAt = Date.now() + worker.currentMaxWaitMs;
    worker.sawOwnerInLiveCapture = false;
    worker.liveNonOwnerStreak = 0;
    worker.lastLiveCheckSamples = 0;
    this.resetAudioDecisionCaptureState(worker);
    worker.silenceSamples = 0;
    worker.utteranceSamples = 0;
    worker.captureMaxRms = 0;
    worker.captureMaxRefRms = 0;
    worker.liveAsrSession?.abort();
    worker.liveAsrSession = undefined;
    worker.liveAsrSampleCount = 0;
    worker.chimeDiscardSamples = options?.discardMs === 0 ? 0 : msToSamples(options?.discardMs ?? 180);
    worker.chimeTailGuardSamples = 0;
    worker.noiseRearmCount = 0;
    this.startLiveAsrSession(worker);
    worker.vad?.reset();
    const refRms = worker.lastSpeechRms > 0
      ? Math.max(0.004, worker.lastSpeechRms * 0.75)
      : (this.isHardwareLowGainStream(worker) ? 0.0045 : 0);
    worker.vad?.markWake?.(refRms);
    console.log(
      `[xiaoai-kws] ${worker.channel.id}/${worker.target.id}: follow-up listening (${worker.currentMaxWaitMs}ms)`,
    );
    return true;
  }

  private rearmRemainingCaptureWindow(
    worker: ActiveWorker,
    spotter: XiaoaiKwsSpotter | undefined,
    remainingMs: number,
    meta?: CaptureMeta,
  ): boolean {
    if (this.closed || worker.stopped || !worker.kwsStream || remainingMs < 350) {
      return false;
    }
    const preserveTwoStep = meta !== undefined && !meta.isFollowUp;
    worker.captureEpoch++;
    this.resetKwsBurst(worker, true);
    this.resetKwsIdleGate(worker);
    worker.mode = 'capturing';
    worker.activeKeyword = preserveTwoStep ? (meta.keyword || '星期五') : '连续对话';
    worker.activeProbeDurationMs = this.probeDurationMs;
    worker.activeWakeDurationMs = 0;
    worker.activeWakeUrgent = undefined;
    worker.activeWakeSpeaker = preserveTwoStep ? meta.wakeSpeaker : undefined;
    worker.activeWakeDoa = preserveTwoStep ? meta.wakeDoa : undefined;
    worker.activeWakeSilent = false;
    worker.isFollowUpCapture = !preserveTwoStep;
    worker.noiseRearmCount = preserveTwoStep ? (meta.noiseRearmCount ?? 0) + 1 : 0;
    worker.captureDeadlineAt = Date.now() + remainingMs;
    worker.sawOwnerInLiveCapture = false;
    worker.liveNonOwnerStreak = 0;
    worker.lastLiveCheckSamples = 0;
    worker.liveCheckInFlight = false;
    this.resetAudioDecisionCaptureState(worker);
    worker.probeChunks = [];
    worker.probeMultiMics = createEmptyMicArrays();
    worker.probeMultiRef = [];
    worker.probeSamples = 0;
    worker.probeSkipSamplesRemaining = 0;
    worker.probeSawSpeech = false;
    worker.preRollChunks = [];
    worker.preRollMultiMics = createEmptyMicArrays();
    worker.preRollMultiRef = [];
    worker.preRollSamples = 0;
    worker.preRollMultiSamples = 0;
    worker.audioChunks = [];
    worker.captureMultiMics = createEmptyMicArrays();
    worker.captureMultiRef = [];
    worker.speechStarted = false;
    worker.waitSamples = 0;
    worker.currentMaxWaitMs = Math.max(350, remainingMs);
    if (meta) {
      worker.currentEndSilenceMs = meta.endSilenceMs;
      worker.currentMaxUtteranceMs = meta.maxUtteranceMs;
    }
    worker.silenceSamples = 0;
    worker.utteranceSamples = 0;
    worker.captureMaxRms = 0;
    worker.captureMaxRefRms = 0;
    worker.liveAsrSession?.abort();
    worker.liveAsrSession = undefined;
    worker.liveAsrSampleCount = 0;
    worker.chimeDiscardSamples = 0;
    worker.chimeTailGuardSamples = 0;
    this.startLiveAsrSession(worker);
    worker.vad?.reset();
    spotter?.reset(worker.kwsStream);
    console.log(
      `[xiaoai-kws] ${worker.channel.id}/${worker.target.id}: ${
        preserveTwoStep
          ? `re-arm wake capture after brief noise rejection (${worker.currentMaxWaitMs}ms remaining)`
          : `re-arm follow-up after non-member rejection (${worker.currentMaxWaitMs}ms remaining)`
      }`,
    );
    return true;
  }

  private createDeferredLiveAsrSession(worker: ActiveWorker, hotwords: readonly string[]): LiveAsrSession | undefined {
    const resolveCreds = this.options.resolveGoogleCredentials;
    if (!resolveCreds) return undefined;
    let inner: LiveAsrSession | undefined;
    let aborted = false;
    let failed = false;
    const queued: Float32Array[] = [];
    let queuedSamples = 0;
    const maxQueued = msToSamples(15_000);

    const initPromise = resolveCreds()
      .then((creds) => {
        if (aborted || this.closed || worker.stopped || !creds?.apiKey) {
          failed = true;
          queued.length = 0;
          return undefined;
        }
        const model = resolveEnv('FRIDAY_ASR_LIVE_MODEL')?.trim() || DEFAULT_GEMINI_LIVE_TRANSCRIBE_MODEL;
        const session = createGeminiLiveTranscribeSession({
          apiKey: creds.apiKey,
          baseUrl: creds.baseUrl,
          model,
          hotwords,
          sampleRate: SAMPLE_RATE,
          onLogError: (msg) => console.warn(`[xiaoai-asr-live] ${msg}`),
        });
        if (!session.isUsable()) {
          failed = true;
          queued.length = 0;
          return undefined;
        }
        inner = session;
        while (queued.length > 0 && !aborted) {
          const chunk = queued.shift();
          if (chunk) session.pushSamples(chunk);
        }
        queuedSamples = 0;
        return session;
      })
      .catch(() => {
        failed = true;
        queued.length = 0;
        return undefined;
      });

    return {
      isUsable: () => !aborted && !failed && (inner ? inner.isUsable() : true),
      pushSamples: (samples) => {
        if (aborted || failed || samples.length === 0) return;
        if (inner) {
          inner.pushSamples(samples);
          return;
        }
        const copy = new Float32Array(samples);
        queued.push(copy);
        queuedSamples += copy.length;
        while (queuedSamples > maxQueued && queued.length > 1) {
          const removed = queued.shift();
          if (removed) queuedSamples -= removed.length;
        }
      },
      finish: async (opts) => {
        if (aborted || failed) return undefined;
        const session = inner ?? await initPromise;
        if (aborted || failed || !session) return undefined;
        return session.finish(opts);
      },
      abort: () => {
        if (aborted) return;
        aborted = true;
        queued.length = 0;
        queuedSamples = 0;
        inner?.abort();
      },
    };
  }

  private shouldUseLiveCall(worker: ActiveWorker, keyword: string): boolean {
    if (!this.options.startLiveCall || this.closed || worker.stopped) return false;
    return this.options.shouldStartLiveCall?.({
      channel: worker.channel,
      target: worker.target,
      keyword,
    }) ?? true;
  }

  private createLiveCallOnEndedHandler(worker: ActiveWorker, callEpoch: number): (reason: string) => void {
    return () => {
      if (worker.liveCallEpoch !== callEpoch) return;
      worker.liveCall = undefined;
      worker.pendingLiveController = undefined;
      worker.liveCallPending = false;
      worker.onlineBeamformer?.setPreferredAzimuth(undefined);
      if (!this.closed && !worker.stopped && worker.mode === 'live_call') {
        worker.lastWakeAt = Date.now();
        worker.captureEpoch++;
        this.resetWorkerCapture(worker, this.spotter);
      }
    };
  }

  private promoteControllerToLiveCall(
    worker: ActiveWorker,
    controller: XiaoaiLiveCallController,
    options?: {
      preVerifiedChunks?: readonly Float32Array[];
      initialText?: string;
    },
  ): void {
    worker.liveCallPending = false;
    worker.pendingLiveController = undefined;
    worker.liveCall = controller;
    worker.mode = 'live_call';
    worker.onlineBeamformer?.setPreferredAzimuth(worker.activeWakeDoa, 45);
    worker.audioChunks = [];
    worker.captureMultiMics = createEmptyMicArrays();
    worker.captureMultiRef = [];
    worker.preRollChunks = [];
    worker.preRollMultiMics = createEmptyMicArrays();
    worker.preRollMultiRef = [];
    worker.preRollSamples = 0;
    worker.preRollMultiSamples = 0;
    controller.seedInitialTurn(options);
  }

  private launchPendingLiveCall(
    worker: ActiveWorker,
    keyword: string,
    expectedCaptureEpoch: number,
  ): void {
    const startFn = this.options.startLiveCall;
    if (!startFn) return;
    const callEpoch = ++worker.liveCallEpoch;
    worker.liveCallPending = true;
    worker.pendingLiveController = undefined;
    const wakeDoa = worker.activeWakeDoa;
    const wakeSpeaker = worker.activeWakeSpeaker;
    const ambientRms = worker.ambientRms;

    void startFn({
      channel: worker.channel,
      target: worker.target,
      keyword,
      ...(wakeSpeaker ? { wakeSpeaker } : {}),
      ...(wakeDoa !== undefined ? { wakeDoa } : {}),
      ambientRms,
      speechRmsThreshold: this.speechRmsThreshold,
      vad: worker.vad,
      speakerGate: this.options.speakerGate,
      denoiserManager: this.denoiserManager,
      onEnded: this.createLiveCallOnEndedHandler(worker, callEpoch),
    })
      .then((controller) => {
        if (!controller) {
          if (worker.liveCallEpoch === callEpoch) {
            worker.liveCallPending = false;
          }
          if (
            !this.closed
            && !worker.stopped
            && worker.mode === 'capturing'
            && worker.captureEpoch === expectedCaptureEpoch
            && !worker.liveAsrSession
          ) {
            this.startLiveAsrSession(worker, { skipLiveCallGuard: true });
            if (worker.speechStarted && worker.audioChunks.length > 0) {
              this.pushChunksToLiveAsr(worker, worker.audioChunks);
            }
          }
          return;
        }

        if (
          this.closed
          || worker.stopped
          || worker.liveCallEpoch !== callEpoch
          || worker.captureEpoch !== expectedCaptureEpoch
        ) {
          controller.close('stale_start');
          return;
        }

        if (worker.mode === 'chime_wait') {
          worker.pendingLiveController = controller;
          return;
        }

        if (worker.mode === 'capturing') {
          const buffered = worker.speechStarted && worker.audioChunks.length > 0
            ? [...worker.audioChunks]
            : undefined;
          this.promoteControllerToLiveCall(
            worker,
            controller,
            buffered ? { preVerifiedChunks: buffered } : undefined,
          );
          return;
        }

        controller.close('capture_moved_on');
      })
      .catch((err) => {
        if (worker.liveCallEpoch === callEpoch) {
          worker.liveCallPending = false;
        }
        this.options.onError?.(worker.channel.id, err);
      });
  }

  private startLiveAsrSession(worker: ActiveWorker, opts?: { skipLiveCallGuard?: boolean }): void {
    if (this.closed || worker.stopped) return;
    if (!opts?.skipLiveCallGuard && this.shouldUseLiveCall(worker, worker.activeKeyword)) return;
    const preferFastLocal = this.options.preferFastLocalForTarget?.(worker.channel.id, worker.target.id) ?? false;
    if (preferFastLocal) return;
    if (worker.liveAsrSession?.isUsable()) return;

    worker.liveAsrSession?.abort();
    worker.liveAsrSession = undefined;
    worker.liveAsrSampleCount = 0;

    const hotwords = collectVoiceHotwords(this.options.homeDir).slice(0, 150);
    if (this.options.liveAsrSessionFactory) {
      const custom = this.options.liveAsrSessionFactory({ hotwords, sampleRate: SAMPLE_RATE });
      if (custom?.isUsable()) {
        worker.liveAsrSession = custom;
      }
      return;
    }

    const providerMode = resolveEnv('FRIDAY_ASR_PROVIDER')?.trim().toLowerCase();
    const liveEnabled = resolveEnv('FRIDAY_ASR_LIVE')?.trim() !== '0';
    if (
      this.options.recognizerFactory
      || !this.options.resolveGoogleCredentials
      || providerMode === 'local'
      || !liveEnabled
    ) {
      return;
    }
    worker.liveAsrSession = this.createDeferredLiveAsrSession(worker, hotwords);
  }

  private pushChunksToLiveAsr(worker: ActiveWorker, chunks: readonly Float32Array[]): void {
    const session = worker.liveAsrSession;
    if (!session?.isUsable()) return;
    for (const chunk of chunks) {
      if (chunk.length === 0) continue;
      session.pushSamples(chunk);
      worker.liveAsrSampleCount += chunk.length;
    }
  }

  private resetKwsIdleGate(worker: ActiveWorker): void {
    worker.kwsGateActive = false;
    worker.kwsGateHoldSamples = 0;
    worker.kwsIdlePreRoll = [];
    worker.kwsIdlePreRollSamples = 0;
    worker.kwsIdlePreRollMultiMics = createEmptyMicArrays();
    worker.kwsIdlePreRollMultiRef = [];
    worker.kwsIdlePreRollMultiSamples = 0;
    worker.kwsPrevSample = 0;
    worker.kwsGainState = 0;
  }

  private resetKwsBurst(worker: ActiveWorker, abortInFlight = false): void {
    worker.kwsBurstPreRoll = [];
    worker.kwsBurstPreRollSamples = 0;
    worker.kwsBurstPreRollMultiMics = createEmptyMicArrays();
    worker.kwsBurstPreRollMultiRef = [];
    worker.kwsBurstPreRollMultiSamples = 0;
    worker.kwsBurstChunks = [];
    worker.kwsBurstSamples = 0;
    worker.kwsBurstMultiMics = createEmptyMicArrays();
    worker.kwsBurstMultiRef = [];
    worker.kwsBurstSpeechSamples = 0;
    worker.kwsBurstSilenceSamples = 0;
    worker.kwsBurstMaxRms = 0;
    worker.kwsBurstFlushedLookahead = false;
    if (abortInFlight) {
      worker.kwsRescueId++;
      worker.kwsRescueInFlight = false;
      worker.kwsRescueBurstMaxRms = 0;
      worker.kwsPostRescueChunks = [];
      worker.kwsPostRescueSpeech = false;
      worker.kwsPostRescueSpeechSamples = 0;
      worker.kwsPostRescueMaxRms = 0;
      worker.kwsWakeRescueId++;
      worker.kwsWakeRescueInFlight = false;
      worker.kwsWakeRescueChunks = [];
      worker.kwsWakeRescueMultiMics = createEmptyMicArrays();
      worker.kwsWakeRescueMultiRef = [];
      worker.kwsWakeRescueSamples = 0;
    }
  }

  private resetWorkerCapture(worker: ActiveWorker, spotter?: XiaoaiKwsSpotter): void {
    worker.liveCallEpoch++;
    worker.liveCallPending = false;
    const stalePending = worker.pendingLiveController;
    worker.pendingLiveController = undefined;
    stalePending?.close('capture_reset');
    const activeCall = worker.liveCall;
    worker.liveCall = undefined;
    activeCall?.close('capture_reset');
    worker.onlineBeamformer?.setPreferredAzimuth(undefined);
    worker.mode = 'kws';
    worker.activeKeyword = '';
    worker.activeProbeDurationMs = this.probeDurationMs;
    worker.activeWakeDurationMs = 0;
    worker.activeWakeUrgent = undefined;
    worker.activeWakeSpeaker = undefined;
    worker.activeWakeScore = undefined;
    worker.activeWakeMaxRms = undefined;
    worker.activeWakeDoa = undefined;
    worker.activeWakeSilent = false;
    worker.currentMaxWaitMs = this.maxWaitSpeechMs;
    worker.currentEndSilenceMs = this.endSilenceMs;
    worker.currentMaxUtteranceMs = this.maxUtteranceMs;
    this.resetLiveCaptureTracking(worker, false);
    worker.probeChunks = [];
    worker.probeMultiMics = createEmptyMicArrays();
    worker.probeMultiRef = [];
    worker.kwsRingChunks = [];
    worker.kwsRingSamples = 0;
    worker.kwsMultiRingMics = createEmptyMicArrays();
    worker.kwsMultiRingRef = [];
    worker.kwsMultiRingSamples = 0;
    this.resetKwsBurst(worker, true);
    this.resetKwsIdleGate(worker);
    worker.probeSamples = 0;
    worker.probeSkipSamplesRemaining = 0;
    worker.probeSawSpeech = false;
    worker.chimeDiscardSamples = 0;
    worker.chimeTailGuardSamples = 0;
    worker.noiseRearmCount = 0;
    worker.preRollChunks = [];
    worker.preRollMultiMics = createEmptyMicArrays();
    worker.preRollMultiRef = [];
    worker.preRollSamples = 0;
    worker.preRollMultiSamples = 0;
    worker.audioChunks = [];
    worker.captureMultiMics = createEmptyMicArrays();
    worker.captureMultiRef = [];
    worker.speechStarted = false;
    worker.waitSamples = 0;
    worker.silenceSamples = 0;
    worker.utteranceSamples = 0;
    worker.captureMaxRms = 0;
    worker.captureMaxRefRms = 0;
    worker.lastLoopbackActiveAt = 0;
    worker.liveAsrSession?.abort();
    worker.liveAsrSession = undefined;
    worker.liveAsrSampleCount = 0;
    worker.vad?.reset();
    worker.vad?.markWake?.(0);
    if (spotter && worker.kwsStream) {
      spotter.reset(worker.kwsStream);
    }
  }

  private startWorkerStream(worker: ActiveWorker, spotter: XiaoaiKwsSpotter): void {
    if (this.closed || worker.stopped || worker.stream) return;

    const streamFactory = this.options.streamFactory
      ?? ((target: XiaoaiSshTarget, device: string) =>
        defaultStreamFactory(target, device, this.options.streamSpawn));
    let streamHandle: XiaoaiKwsStreamHandle | undefined;
    try {
      streamHandle = streamFactory(worker.target, worker.device);
      worker.kwsStream = spotter.createStream();
      worker.vad = worker.vad ?? this.createWorkerVad();
      worker.leftoverByte = null;
      worker.leftoverBytes = Buffer.alloc(0);
      worker.headerPending = true;
      worker.headerBuf = Buffer.alloc(0);
      worker.resolvedChannels = Math.max(1, streamHandle.channels ?? 1);
      worker.resolvedSampleFormat = streamHandle.sampleFormat ?? 's16le';
      worker.multiDcStates = Array.from({ length: 6 }, () => ({ prevX: 0, prevY: 0 }));
      worker.multiCoalesceMics = createEmptyMicArrays();
      worker.multiCoalesceRef = [];
      worker.multiCoalesceSamples = 0;
      worker.onlineBeamformer = worker.resolvedChannels >= 6 ? new OnlineHexBeamformer() : undefined;
      worker.onlineAec = worker.resolvedChannels >= 6 ? new PartitionedBlockAec() : undefined;
      worker.dcState = { prevX: 0, prevY: 0 };
      worker.ambientRms = 0;
      worker.recentKwsRms = [];
      worker.kwsRingChunks = [];
      worker.kwsRingSamples = 0;
      worker.kwsPrevSample = 0;
      worker.kwsGainState = 0;
      worker.lastLoopbackActiveAt = 0;
      this.resetWorkerCapture(worker, spotter);
    } catch (error) {
      if (streamHandle) {
        try { streamHandle.kill(); } catch { /* ignore */ }
      }
      worker.stream = undefined;
      worker.kwsStream = undefined;
      this.options.onError?.(worker.channel.id, error);
      this.scheduleReconnect(worker, spotter);
      return;
    }

    worker.stream = streamHandle;
    const startedAt = Date.now();
    let stderrTail = '';

    streamHandle.stderr?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      stderrTail = `${stderrTail}${text}`.slice(-400);
    });

    streamHandle.stdout.on('data', (rawChunk: Buffer | string) => {
      if (this.closed || worker.stopped || worker.stream !== streamHandle || !worker.kwsStream) return;
      const buf = typeof rawChunk === 'string' ? Buffer.from(rawChunk) : rawChunk;
      if (buf.length === 0) return;

      let dataBuf = buf;
      if (worker.headerPending) {
        worker.headerBuf = worker.headerBuf.length > 0 ? Buffer.concat([worker.headerBuf, buf]) : buf;
        const parsedHeader = parseAudioStreamHeader(worker.headerBuf);
        if (parsedHeader === 'need_more') {
          return;
        }
        worker.headerPending = false;
        if (parsedHeader !== 'none') {
          worker.resolvedChannels = parsedHeader.channels;
          worker.resolvedSampleFormat = parsedHeader.sampleFormat;
          dataBuf = worker.headerBuf.subarray(parsedHeader.consumed);
          if (worker.resolvedChannels >= 6) {
            worker.onlineBeamformer ??= new OnlineHexBeamformer();
            worker.onlineAec ??= new PartitionedBlockAec();
          }
        } else {
          dataBuf = worker.headerBuf;
        }
        worker.headerBuf = Buffer.alloc(0);
        if (dataBuf.length === 0) return;
      }

      if (worker.resolvedChannels >= 2 && worker.resolvedSampleFormat === 's16le') {
        const decoded = decodeInterleavedPcm16le(
          dataBuf,
          worker.leftoverBytes,
          worker.resolvedChannels,
          worker.multiDcStates,
        );
        worker.leftoverBytes = decoded.leftover;
        const ch0 = decoded.mics[0];
        if (!ch0 || ch0.length === 0) return;

        appendMultiChunk(worker.multiCoalesceMics, worker.multiCoalesceRef, {
          mics: decoded.mics,
          ref: decoded.ref,
          refRms: decoded.refRms,
        });
        worker.multiCoalesceSamples += ch0.length;
        if (worker.multiCoalesceSamples < MULTI_COALESCE_SAMPLES) {
          return;
        }

        const coalesced = concatMultiArrays(worker.multiCoalesceMics, worker.multiCoalesceRef);
        worker.multiCoalesceMics = createEmptyMicArrays();
        worker.multiCoalesceRef = [];
        worker.multiCoalesceSamples = 0;
        if (!coalesced || coalesced.mics.length === 0) return;

        const fullLen = coalesced.mics[0]!.length;
        let offset = 0;
        while (offset + MULTI_COALESCE_SAMPLES <= fullLen) {
          const end = offset + MULTI_COALESCE_SAMPLES;
          const chunkMics = coalesced.mics.map(m => m.subarray(offset, end));
          const chunkRef = coalesced.ref && coalesced.ref.length >= end
            ? coalesced.ref.subarray(offset, end)
            : new Float32Array(0);
          const chunkRefRms = chunkRef.length > 0 ? computeRms(chunkRef) : 0;
          if (chunkRefRms >= 0.0006) {
            worker.lastLoopbackActiveAt = Date.now();
          }
          if (!worker.loggedLoopbackActive && chunkRefRms >= 1e-4) {
            worker.loggedLoopbackActive = true;
            console.log(
              `[xiaoai-aec] ${worker.channel.id}/${worker.target.id}: hardware loopback active (refRms=${chunkRefRms.toFixed(4)})`,
            );
          }
          const beamRes = worker.onlineBeamformer
            ? worker.onlineBeamformer.process(chunkMics)
            : undefined;
          const beamOut = beamRes ? beamRes.samples : chunkMics[0]!;
          const frameSamples = worker.onlineAec && chunkRef.length > 0
            ? worker.onlineAec.process(beamOut, chunkRef)
            : beamOut;
          try {
            this.processWorkerSamples(worker, spotter, frameSamples, {
              mics: chunkMics,
              ref: chunkRef,
              refRms: chunkRefRms,
            }, beamRes?.dominantAzimuthDeg);
          } catch (error) {
            this.options.onError?.(worker.channel.id, error);
          }
          if (this.closed || worker.stopped || worker.stream !== streamHandle || !worker.kwsStream) {
            return;
          }
          offset = end;
        }

        const remLen = fullLen - offset;
        if (remLen > 0) {
          const remMics = coalesced.mics.map(m => m.slice(offset));
          const remRef = coalesced.ref && coalesced.ref.length > offset
            ? coalesced.ref.slice(offset)
            : new Float32Array(0);
          appendMultiChunk(worker.multiCoalesceMics, worker.multiCoalesceRef, {
            mics: remMics,
            ref: remRef,
            refRms: remRef.length > 0 ? computeRms(remRef) : 0,
          });
          worker.multiCoalesceSamples = remLen;
        }
        return;
      }

      let samples: Float32Array;
      if (worker.resolvedSampleFormat === 's32le') {
        const decoded = decodePcm32leToFloat32(dataBuf, worker.leftoverBytes, worker.dcState);
        worker.leftoverBytes = decoded.leftover;
        samples = decoded.samples;
      } else {
        const decoded = decodePcm16leToFloat32(dataBuf, worker.leftoverByte);
        worker.leftoverByte = decoded.leftoverByte;
        samples = decoded.samples;
      }
      if (samples.length === 0) return;

      try {
        this.processWorkerSamples(worker, spotter, samples);
      } catch (error) {
        this.options.onError?.(worker.channel.id, error);
      }
    });

    streamHandle.onClose((code) => {
      if (worker.stream !== streamHandle) return;
      worker.stream = undefined;
      worker.kwsStream = undefined;
      worker.captureEpoch++;
      this.resetWorkerCapture(worker);
      if (this.closed || worker.stopped) return;
      if (Date.now() - startedAt > 5_000) {
        worker.reconnectAttempt = 0;
      }
      if (code !== 0 && stderrTail.trim()) {
        this.options.onError?.(
          worker.channel.id,
          new Error(`KWS 音频流退出 (code=${code ?? 'null'}): ${stderrTail.trim()}`),
        );
      }
      this.scheduleReconnect(worker, spotter);
    });
  }

  private prepareKwsSamples(worker: ActiveWorker, samples: Float32Array): Float32Array {
    if (!this.isHardwareLowGainStream(worker)) {
      return samples;
    }
    const targetGain = computeKwsGain(samples, worker.ambientRms);
    const startGain = worker.kwsGainState > 0 ? worker.kwsGainState : targetGain;
    const smoothAlpha = targetGain < startGain ? 0.65 : 0.30;
    const endGain = worker.kwsGainState > 0
      ? startGain + (targetGain - startGain) * smoothAlpha
      : targetGain;
    worker.kwsGainState = endGain;
    let prev = worker.kwsPrevSample;
    const len = samples.length;
    const denom = Math.max(1, len);
    const boosted = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      const g = startGain + (endGain - startGain) * (i / denom);
      const blend = Math.max(0, Math.min(1, (g - 1.25) / 0.75));
      const alpha = 0.50 * blend;
      const scale = g * (1 + 0.15 * blend);
      const cur = samples[i] ?? 0;
      const hp = cur - alpha * prev;
      prev = cur;
      boosted[i] = Math.tanh(hp * scale);
    }
    worker.kwsPrevSample = prev;
    return boosted;
  }

  private processWorkerSamples(
    worker: ActiveWorker,
    spotter: XiaoaiKwsSpotter,
    samples: Float32Array,
    multiChunk?: MultiChannelAudioChunk,
    dominantAzimuthDeg?: number,
  ): void {
    if (worker.mode === 'chime_wait') {
      // Discard microphone frames while chime playback/SSH trigger executes
      return;
    }

    if (worker.mode === 'live_call') {
      let frameSamples = samples;
      let frameMulti = multiChunk;
      if (worker.chimeDiscardSamples > 0) {
        if (frameSamples.length <= worker.chimeDiscardSamples) {
          worker.chimeDiscardSamples -= frameSamples.length;
          return;
        }
        frameMulti = sliceMultiChunk(frameMulti, worker.chimeDiscardSamples);
        frameSamples = frameSamples.subarray(worker.chimeDiscardSamples);
        worker.chimeDiscardSamples = 0;
      }
      if (frameSamples.length === 0) return;
      worker.liveCall?.pushFrame(frameSamples, {
        refRms: frameMulti?.refRms ?? 0,
        ...(dominantAzimuthDeg !== undefined ? { dominantAzimuthDeg } : {}),
        ...(frameMulti ? { multiChunk: frameMulti } : {}),
      });
      return;
    }

    if (worker.mode === 'probing') {
      this.handleProbeSamples(worker, spotter, samples, multiChunk);
      return;
    }

    if (worker.mode === 'capturing') {
      this.handleCaptureSamples(worker, spotter, samples, multiChunk);
      return;
    }

    if (worker.kwsWakeRescueInFlight) {
      if (worker.kwsWakeRescueSamples < msToSamples(1_500)) {
        worker.kwsWakeRescueChunks.push(samples);
        worker.kwsWakeRescueSamples += samples.length;
        if (multiChunk) {
          appendMultiChunk(worker.kwsWakeRescueMultiMics, worker.kwsWakeRescueMultiRef, multiChunk);
        }
      }
      return;
    }

    // 'kws' mode
    const chunkRms = computeRms(samples);
    worker.recentKwsRms.push(chunkRms);
    if (worker.recentKwsRms.length > 16) {
      worker.recentKwsRms.shift();
    }
    this.pushKwsRingSamples(worker, samples, multiChunk);

    if (this.idleEnergyGate && !worker.kwsRescueInFlight) {
      const gateRms = computeKwsIdleGateRms(
        worker.ambientRms,
        worker.resolvedChannels >= 6 ? 'array8' : (this.isHardwareLowGainStream(worker) ? 's32le' : 's16le'),
        this.speechRmsThreshold,
      );
      const aboveGate = chunkRms >= (worker.kwsGateActive ? gateRms * 0.85 : gateRms);
      if (!worker.kwsGateActive && !aboveGate) {
        worker.ambientRms = updateAmbientNoiseRms(worker.ambientRms, chunkRms);
        worker.vad?.observeAmbient?.(samples, chunkRms);
        worker.kwsIdlePreRollSamples = pushBoundedSamples(
          worker.kwsIdlePreRoll,
          worker.kwsIdlePreRollSamples,
          samples,
          msToSamples(400),
        );
        if (multiChunk) {
          worker.kwsIdlePreRollMultiSamples = pushMultiBoundedSamples(
            worker.kwsIdlePreRollMultiMics,
            worker.kwsIdlePreRollMultiRef,
            worker.kwsIdlePreRollMultiSamples,
            multiChunk,
            msToSamples(400),
          );
        }
        if (this.asrWakeRescue && worker.kwsBurstSpeechSamples === 0) {
          worker.kwsBurstPreRollSamples = pushBoundedSamples(
            worker.kwsBurstPreRoll,
            worker.kwsBurstPreRollSamples,
            samples,
            msToSamples(200),
          );
          if (multiChunk) {
            worker.kwsBurstPreRollMultiSamples = pushMultiBoundedSamples(
              worker.kwsBurstPreRollMultiMics,
              worker.kwsBurstPreRollMultiRef,
              worker.kwsBurstPreRollMultiSamples,
              multiChunk,
              msToSamples(200),
            );
          }
        }
        return;
      }

      if (!worker.kwsGateActive) {
        worker.kwsGateActive = true;
        worker.kwsGateHoldSamples = msToSamples(900);
        worker.kwsPrevSample = 0;
        worker.kwsGainState = 0;
        spotter.reset(worker.kwsStream);
        const preRoll = worker.kwsIdlePreRoll;
        worker.kwsIdlePreRoll = [];
        worker.kwsIdlePreRollSamples = 0;
        const preMulti = concatMultiArrays(worker.kwsIdlePreRollMultiMics, worker.kwsIdlePreRollMultiRef);
        worker.kwsIdlePreRollMultiMics = createEmptyMicArrays();
        worker.kwsIdlePreRollMultiRef = [];
        worker.kwsIdlePreRollMultiSamples = 0;
        if (
          worker.onlineBeamformer
          && preMulti
          && preMulti.mics.length >= 2
          && (!preMulti.ref || computeRms(preMulti.ref) < 1e-4)
        ) {
          const steered = worker.onlineBeamformer.steerFixedBeam(
            preMulti.mics,
            worker.onlineBeamformer.getActiveBeam(),
          );
          for (let off = 0; off < steered.length; off += MULTI_COALESCE_SAMPLES) {
            const slice = steered.subarray(off, Math.min(steered.length, off + MULTI_COALESCE_SAMPLES));
            if (this.feedSpotterAndCheckWake(worker, spotter, this.prepareKwsSamples(worker, slice), computeRms(slice))) {
              return;
            }
          }
        } else {
          for (const preChunk of preRoll) {
            if (this.feedSpotterAndCheckWake(worker, spotter, this.prepareKwsSamples(worker, preChunk), computeRms(preChunk))) {
              return;
            }
          }
        }
      } else if (aboveGate) {
        worker.kwsGateHoldSamples = msToSamples(900);
      } else {
        worker.kwsGateHoldSamples -= samples.length;
      }
    }

    const isFgSpeech = this.asrWakeRescue
      ? (worker.vad?.isSpeech(samples, SAMPLE_RATE) ?? (chunkRms >= this.speechRmsThreshold))
      : false;
    if (isFgSpeech && worker.kwsGateActive) {
      worker.kwsGateHoldSamples = msToSamples(900);
    }
    if (worker.ambientRms <= 0 || !isFgSpeech) {
      worker.ambientRms = updateAmbientNoiseRms(worker.ambientRms, chunkRms);
      worker.vad?.observeAmbient?.(samples, chunkRms);
    }

    if (this.feedSpotterAndCheckWake(worker, spotter, this.prepareKwsSamples(worker, samples), chunkRms)) {
      return;
    }

    if (worker.kwsRescueInFlight) {
      let postLen = 0;
      for (const c of worker.kwsPostRescueChunks) postLen += c.length;
      if (postLen < msToSamples(2_500)) {
        worker.kwsPostRescueChunks.push(samples);
      }
      const minPostRms = worker.kwsRescueBurstMaxRms > 0
        ? Math.max(0.0018, worker.kwsRescueBurstMaxRms * 0.35)
        : 0.0018;
      if (isFgSpeech && chunkRms >= minPostRms) {
        worker.kwsPostRescueSpeech = true;
        worker.kwsPostRescueSpeechSamples += samples.length;
        if (chunkRms > worker.kwsPostRescueMaxRms) {
          worker.kwsPostRescueMaxRms = chunkRms;
        }
      }
      return;
    }

    if (this.asrWakeRescue) {
      this.updateAsrWakeRescueBurst(worker, spotter, samples, chunkRms, isFgSpeech, multiChunk);
      if (
        !worker.kwsRescueInFlight
        && !worker.kwsBurstFlushedLookahead
        && worker.kwsBurstSpeechSamples >= msToSamples(240)
        && worker.kwsBurstSilenceSamples >= msToSamples(120)
      ) {
        worker.kwsBurstFlushedLookahead = true;
        if (this.feedSpotterAndCheckWake(worker, spotter, new Float32Array(msToSamples(160)), 0, { fromSilenceFlush: true })) {
          return;
        }
      }
    }

    this.maybeHibernateKwsAfterChunk(worker, spotter, chunkRms);
  }

  private checkWakePhysicsGate(
    worker: ActiveWorker,
    keyword: string,
    wakeSlice: Float32Array,
    wakeRms: number,
    doa?: number,
  ): { ok: true; wakeDurationMs: number; effectiveWakeRms: number } | { ok: false } {
    const wakeSliceRms = computeRms(wakeSlice);
    const effectiveWakeRms = Math.max(wakeRms, wakeSliceRms);
    const doaLog = doa !== undefined ? ` doa=${doa}°` : '';
    if (this.minLowGainWakeRms > 0 && this.isHardwareLowGainStream(worker) && effectiveWakeRms < this.minLowGainWakeRms) {
      console.log(
        `[xiaoai-kws] ${worker.channel.id}/${worker.target.id}: wake="${keyword}" rejected by energy gate (maxRms=${effectiveWakeRms.toFixed(5)} < ${this.minLowGainWakeRms.toFixed(5)}${doaLog})`,
      );
      return { ok: false };
    }
    const wakeDurationMs = measureWakeSpeechDurationMs(wakeSlice, SAMPLE_RATE);
    if (this.minWakeDurationMs > 0 && wakeDurationMs < this.minWakeDurationMs) {
      console.log(
        `[xiaoai-kws] ${worker.channel.id}/${worker.target.id}: wake="${keyword}" rejected by duration gate (dur=${wakeDurationMs}ms < ${this.minWakeDurationMs}ms, maxRms=${effectiveWakeRms.toFixed(5)}${doaLog})`,
      );
      return { ok: false };
    }
    return { ok: true, wakeDurationMs, effectiveWakeRms };
  }

  private clearKwsRingBuffers(worker: ActiveWorker, spotter?: XiaoaiKwsSpotter): void {
    if (spotter && worker.kwsStream) {
      spotter.reset(worker.kwsStream);
    }
    worker.kwsRingChunks = [];
    worker.kwsRingSamples = 0;
    worker.kwsMultiRingMics = createEmptyMicArrays();
    worker.kwsMultiRingRef = [];
    worker.kwsMultiRingSamples = 0;
  }

  private startKwsWakeAsyncCheck(
    worker: ActiveWorker,
    spotter: XiaoaiKwsSpotter,
  ): { rescueId: number; captureEpoch: number } {
    const rescueId = ++worker.kwsWakeRescueId;
    const captureEpoch = worker.captureEpoch;
    worker.kwsWakeRescueInFlight = true;
    worker.kwsWakeRescueChunks = [];
    worker.kwsWakeRescueMultiMics = createEmptyMicArrays();
    worker.kwsWakeRescueMultiRef = [];
    worker.kwsWakeRescueSamples = 0;
    this.clearKwsRingBuffers(worker, spotter);
    return { rescueId, captureEpoch };
  }

  private replayWakeRescueBufferedChunks(
    worker: ActiveWorker,
    spotter: XiaoaiKwsSpotter,
    bufferedChunks: Float32Array[],
    bufferedMics: Float32Array[][],
    bufferedRef: Float32Array[],
  ): void {
    for (let i = 0; i < bufferedChunks.length; i++) {
      if (this.closed || worker.stopped || (worker.mode !== 'probing' && worker.mode !== 'capturing')) {
        break;
      }
      const chunk = bufferedChunks[i]!;
      let multi: MultiChannelAudioChunk | undefined;
      if (bufferedMics.length >= 2 && (bufferedMics[0]?.[i]?.length ?? 0) === chunk.length) {
        const mics = bufferedMics.map(arr => arr[i]!);
        const ref = bufferedRef[i] && bufferedRef[i]!.length === chunk.length
          ? bufferedRef[i]!
          : new Float32Array(0);
        multi = {
          mics,
          ref,
          refRms: ref.length > 0 ? computeRms(ref) : 0,
        };
      }
      this.processWorkerSamples(worker, spotter, chunk, multi);
    }
  }

  private async confirmWakeSliceWithLocalAsr(
    samples: Float32Array,
  ): Promise<{ confirmed: boolean; rawText?: string }> {
    const recognizer = await this.ensureRecognizer();
    if (!recognizer) {
      return { confirmed: true };
    }
    try {
      const rawText = await recognizer.transcribe(samples, SAMPLE_RATE, { localOnly: true });
      return { confirmed: matchesXiaoaiWakeConfirmText(rawText), rawText };
    } catch {
      return { confirmed: true };
    }
  }

  private feedSpotterAndCheckWake(
    worker: ActiveWorker,
    spotter: XiaoaiKwsSpotter,
    preparedSamples: Float32Array,
    chunkRms: number,
    options?: { fromSilenceFlush?: boolean },
  ): boolean {
    spotter.acceptWaveform(worker.kwsStream, preparedSamples, SAMPLE_RATE);
    while (spotter.isReady(worker.kwsStream)) {
      spotter.decode(worker.kwsStream);
      const keyword = spotter.getResult(worker.kwsStream).trim();
      if (!keyword) continue;

      const now = Date.now();
      if (now - worker.lastWakeAt < this.cooldownMs) {
        spotter.reset(worker.kwsStream);
        this.resetKwsBurst(worker, true);
        this.resetKwsIdleGate(worker);
        return true;
      }
      if (
        isXiaoaiSpeakingSelfEcho(worker.channel.id, worker.target.id, keyword, now)
        || this.isBypassedLoopbackSelfEcho(worker, keyword, now)
      ) {
        worker.lastWakeAt = Math.max(worker.lastWakeAt, now - Math.max(0, this.cooldownMs - 500));
        spotter.reset(worker.kwsStream);
        this.resetKwsBurst(worker, true);
        this.resetKwsIdleGate(worker);
        return true;
      }
      const gateRes = this.evaluateWakeSpeakerGate(worker, keyword, undefined, true);
      const wakeRms = Math.max(chunkRms, ...worker.recentKwsRms);
      const physics = this.checkWakePhysicsGate(worker, keyword, gateRes.wakeSlice, wakeRms, gateRes.doa);
      if (!physics.ok) {
        this.clearKwsRingBuffers(worker, spotter);
        this.resetKwsBurst(worker, true);
        this.resetKwsIdleGate(worker);
        return true;
      }
      if (!gateRes.matched) {
        const canRescue =
          gateRes.score >= 0.20
          && !worker.kwsWakeRescueInFlight
          && Boolean(this.denoiserManager?.isModelReady())
          && gateRes.wakeSlice.length >= msToSamples(450)
          && gateRes.wakeSlice.length <= msToSamples(2_200);
        if (!canRescue) {
          const doaLog = gateRes.doa !== undefined ? ` doa=${gateRes.doa}°` : '';
          console.log(
            `[xiaoai-kws] ${worker.channel.id}/${worker.target.id}: wake="${keyword}" rejected by speaker gate (score=${gateRes.score.toFixed(3)} < ${gateRes.threshold.toFixed(3)}, dur=${(gateRes.wakeSlice.length / SAMPLE_RATE).toFixed(2)}s maxRms=${physics.effectiveWakeRms.toFixed(5)}${doaLog})`,
          );
          if (gateRes.doa !== undefined && gateRes.score < Math.min(0.26, gateRes.threshold - 0.10)) {
            this.recordInterferenceDoa(worker, gateRes.doa);
          }
          this.clearKwsRingBuffers(worker, spotter);
          this.resetKwsBurst(worker, true);
          this.resetKwsIdleGate(worker);
          return true;
        }
        const { rescueId, captureEpoch } = this.startKwsWakeAsyncCheck(worker, spotter);
        void this.tryRescueKwsWakeWithDenoiser(worker, spotter, {
          keyword,
          gateRes,
          wakeRms: physics.effectiveWakeRms,
          rescueId,
          captureEpoch,
          fromSilenceFlush: options?.fromSilenceFlush,
        });
        return true;
      }
      if (this.wakeAsrConfirm && keyword.trim() === '星期五' && !worker.kwsWakeRescueInFlight) {
        const speakerGateActive = Boolean(
          this.options.speakerGate?.isActive(worker.channel, worker.target)
          && !this.options.speakerGate?.isBypassed?.(worker.channel.id, worker.target.id),
        );
        const loopbackRecent = worker.lastLoopbackActiveAt > 0 && now - worker.lastLoopbackActiveAt < 2_500;
        const isMarginal =
          (speakerGateActive && gateRes.score < 0.35)
          || (this.isHardwareLowGainStream(worker) && physics.effectiveWakeRms < 0.0015)
          || loopbackRecent;
        if (isMarginal) {
          const { rescueId, captureEpoch } = this.startKwsWakeAsyncCheck(worker, spotter);
          void this.confirmMarginalKwsWakeWithAsr(worker, spotter, {
            keyword,
            gateRes,
            wakeDurationMs: physics.wakeDurationMs,
            wakeRms: physics.effectiveWakeRms,
            rescueId,
            captureEpoch,
            fromSilenceFlush: options?.fromSilenceFlush,
          });
          return true;
        }
      }
      worker.lastSpeechRms = physics.effectiveWakeRms;
      worker.vad?.markWake?.(physics.effectiveWakeRms);
      spotter.reset(worker.kwsStream);
      this.resetKwsBurst(worker, true);
      this.resetKwsIdleGate(worker);
      this.beginWakeProbe(worker, spotter, keyword, {
        wakeDurationMs: physics.wakeDurationMs,
        wakeScore: gateRes.score,
        wakeMaxRms: physics.effectiveWakeRms,
        speaker: gateRes.speaker,
        ...(gateRes.doa !== undefined ? { wakeDoa: gateRes.doa } : {}),
        ...(options?.fromSilenceFlush ? { probeDurationMs: Math.min(this.probeDurationMs, 80) } : {}),
      });
      return true;
    }
    return false;
  }

  private updateAsrWakeRescueBurst(
    worker: ActiveWorker,
    spotter: XiaoaiKwsSpotter,
    samples: Float32Array,
    chunkRms: number,
    isFgSpeech: boolean,
    multiChunk?: MultiChannelAudioChunk,
  ): void {
    if (worker.kwsBurstSpeechSamples === 0) {
      if (!isFgSpeech) {
        worker.kwsBurstPreRollSamples = pushBoundedSamples(
          worker.kwsBurstPreRoll,
          worker.kwsBurstPreRollSamples,
          samples,
          msToSamples(200),
        );
        if (multiChunk) {
          worker.kwsBurstPreRollMultiSamples = pushMultiBoundedSamples(
            worker.kwsBurstPreRollMultiMics,
            worker.kwsBurstPreRollMultiRef,
            worker.kwsBurstPreRollMultiSamples,
            multiChunk,
            msToSamples(200),
          );
        }
        return;
      }
      worker.kwsBurstChunks = [...worker.kwsBurstPreRoll, samples];
      worker.kwsBurstSamples = worker.kwsBurstPreRollSamples + samples.length;
      worker.kwsBurstMultiMics = worker.kwsBurstPreRollMultiMics.map(arr => [...arr]);
      worker.kwsBurstMultiRef = [...worker.kwsBurstPreRollMultiRef];
      if (multiChunk) {
        appendMultiChunk(worker.kwsBurstMultiMics, worker.kwsBurstMultiRef, multiChunk);
      }
      worker.kwsBurstSpeechSamples = samples.length;
      worker.kwsBurstSilenceSamples = 0;
      worker.kwsBurstMaxRms = chunkRms;
      worker.kwsBurstPreRoll = [];
      worker.kwsBurstPreRollSamples = 0;
      worker.kwsBurstPreRollMultiMics = createEmptyMicArrays();
      worker.kwsBurstPreRollMultiRef = [];
      worker.kwsBurstPreRollMultiSamples = 0;
      return;
    }

    worker.kwsBurstChunks.push(samples);
    if (multiChunk) {
      appendMultiChunk(worker.kwsBurstMultiMics, worker.kwsBurstMultiRef, multiChunk);
    }
    worker.kwsBurstSamples += samples.length;
    if (chunkRms > worker.kwsBurstMaxRms) {
      worker.kwsBurstMaxRms = chunkRms;
    }
    if (isFgSpeech) {
      worker.kwsBurstSpeechSamples += samples.length;
      worker.kwsBurstSilenceSamples = 0;
      worker.kwsBurstFlushedLookahead = false;
    } else {
      worker.kwsBurstSilenceSamples += samples.length;
    }

    if (worker.kwsBurstSamples > msToSamples(3_800)) {
      // Keep a sliding trailing 1.2s window instead of wiping everything during continuous TV dialogue
      // so an owner wake word spoken mid-monologue is not discarded before the next pause.
      const keepSamples = msToSamples(1_200);
      while (worker.kwsBurstChunks.length > 1 && worker.kwsBurstSamples > keepSamples) {
        const removed = worker.kwsBurstChunks.shift()!;
        worker.kwsBurstSamples = Math.max(0, worker.kwsBurstSamples - removed.length);
        for (let m = 0; m < worker.kwsBurstMultiMics.length; m++) {
          if (worker.kwsBurstMultiMics[m]!.length > 0) {
            worker.kwsBurstMultiMics[m]!.shift();
          }
        }
        if (worker.kwsBurstMultiRef.length > 0) {
          worker.kwsBurstMultiRef.shift();
        }
      }
      worker.kwsBurstSpeechSamples = Math.min(worker.kwsBurstSpeechSamples, worker.kwsBurstSamples);
      return;
    }

    if (worker.kwsBurstSilenceSamples >= msToSamples(300)) {
      const speechLen = worker.kwsBurstSpeechSamples;
      const silenceLen = worker.kwsBurstSilenceSamples;
      const maxRms = worker.kwsBurstMaxRms;
      const rawBurst = concatFloat32Arrays(worker.kwsBurstChunks);
      const keep = Math.max(msToSamples(320), rawBurst.length - Math.max(0, silenceLen - msToSamples(160)));
      const LOW_GAIN_ASR_RESCUE_MIN_RMS = 0.0012;
      const shouldRescue =
        speechLen >= msToSamples(300)
        && Date.now() - worker.lastWakeAt >= this.cooldownMs
        && (!this.isHardwareLowGainStream(worker) || maxRms >= LOW_GAIN_ASR_RESCUE_MIN_RMS);
      const burstMulti = shouldRescue
        ? concatMultiArrays(worker.kwsBurstMultiMics, worker.kwsBurstMultiRef, Math.max(0, rawBurst.length - keep))
        : undefined;
      this.resetKwsBurst(worker);

      const burstSamples = keep < rawBurst.length ? rawBurst.subarray(0, keep) : rawBurst;
      if (shouldRescue) {
        const rescueId = ++worker.kwsRescueId;
        worker.kwsRescueInFlight = true;
        worker.kwsRescueBurstMaxRms = maxRms;
        worker.kwsPostRescueChunks = [];
        worker.kwsPostRescueSpeech = false;
        worker.kwsPostRescueSpeechSamples = 0;
        worker.kwsPostRescueMaxRms = 0;
        void this.tryAsrWakeRescue(worker, spotter, burstSamples, maxRms, rescueId, burstMulti);
      }
    }
  }

  private async tryRescueAudioWithDenoiser<TVerdict>(
    samples: Float32Array,
    initialScore: number,
    isStillValid: () => boolean,
    evaluateFn: (denoised: Float32Array) => TVerdict | Promise<TVerdict>,
  ): Promise<{ denoised: Float32Array; verdict: TVerdict } | undefined> {
    if (initialScore < 0.18 || !this.denoiserManager || samples.length > msToSamples(3_500)) {
      return undefined;
    }
    const denoised = await this.denoiserManager.denoiseAsync(samples, SAMPLE_RATE);
    if (!isStillValid() || denoised === samples) return undefined;
    const verdict = await evaluateFn(denoised);
    if (!isStillValid()) return undefined;
    return { denoised, verdict };
  }

  private maybeHibernateKwsAfterChunk(
    worker: ActiveWorker,
    spotter: XiaoaiKwsSpotter,
    chunkRms: number,
  ): void {
    if (
      !this.idleEnergyGate
      || !worker.kwsGateActive
      || worker.kwsGateHoldSamples > 0
      || worker.kwsRescueInFlight
      || worker.kwsBurstSpeechSamples > 0
    ) {
      return;
    }
    // Flush Transducer right-context lookahead frames once before entering hibernation
    if (this.feedSpotterAndCheckWake(worker, spotter, new Float32Array(msToSamples(160)), chunkRms)) {
      return;
    }
    spotter.reset(worker.kwsStream);
    worker.vad?.reset();
    this.resetKwsIdleGate(worker);
  }

  private pushKwsRingSamples(
    worker: ActiveWorker,
    samples: Float32Array,
    multiChunk?: MultiChannelAudioChunk,
  ): void {
    worker.kwsRingSamples = pushBoundedSamples(worker.kwsRingChunks, worker.kwsRingSamples, samples, msToSamples(1_800));
    if (multiChunk) {
      worker.kwsMultiRingSamples = pushMultiBoundedSamples(
        worker.kwsMultiRingMics,
        worker.kwsMultiRingRef,
        worker.kwsMultiRingSamples,
        multiChunk,
        msToSamples(1_800),
      );
    }
  }

  private azimuthDiffDeg(a: number, b: number): number {
    return Math.abs(((a - b + 540) % 360) - 180);
  }

  private recordOwnerDoa(worker: ActiveWorker, doa: number | undefined, score: number): void {
    if (doa !== undefined && Number.isFinite(doa) && score >= 0.30) {
      worker.lastOwnerDoa = doa;
      worker.lastOwnerDoaAt = Date.now();
      if (
        worker.activeInterferenceDoa !== undefined
        && score >= 0.34
        && this.azimuthDiffDeg(doa, worker.activeInterferenceDoa) <= 35
      ) {
        worker.activeInterferenceDoa = undefined;
        worker.activeInterferenceUntil = 0;
        worker.onlineBeamformer?.setDepressedAzimuth(undefined);
      }
    }
  }

  private getRecentOwnerDoa(worker: ActiveWorker, now = Date.now()): number | undefined {
    return worker.lastOwnerDoa !== undefined && now - worker.lastOwnerDoaAt <= 120_000
      ? worker.lastOwnerDoa
      : undefined;
  }

  private recordInterferenceDoa(worker: ActiveWorker, doa: number | undefined, refRms = 0): void {
    if (doa === undefined || !Number.isFinite(doa) || refRms >= 0.0005) return;
    const now = Date.now();
    const recentOwner = this.getRecentOwnerDoa(worker, now);
    if (recentOwner !== undefined && this.azimuthDiffDeg(doa, recentOwner) < 40) {
      return;
    }
    const normalized = ((doa % 360) + 360) % 360;
    const WINDOW_MS = 5 * 60_000;
    worker.interferenceRejects = worker.interferenceRejects.filter((item) => now - item.at <= WINDOW_MS);
    worker.interferenceRejects.push({ doa: normalized, at: now });
    if (worker.interferenceRejects.length > 12) {
      worker.interferenceRejects.shift();
    }
    const cluster = worker.interferenceRejects.filter((item) => this.azimuthDiffDeg(item.doa, normalized) <= 35);
    if (cluster.length < 3) return;

    let sumSin = 0;
    let sumCos = 0;
    for (const item of cluster) {
      const rad = (item.doa * Math.PI) / 180;
      sumSin += Math.sin(rad);
      sumCos += Math.cos(rad);
    }
    const meanDoa = ((Math.atan2(sumSin, sumCos) * 180) / Math.PI + 360) % 360;
    const prevDoa = worker.activeInterferenceDoa;
    worker.activeInterferenceDoa = meanDoa;
    worker.activeInterferenceUntil = now + WINDOW_MS;
    worker.onlineBeamformer?.setDepressedAzimuth(meanDoa, 45, 0.55);
    if (prevDoa === undefined || this.azimuthDiffDeg(prevDoa, meanDoa) >= 25) {
      console.log(
        `[xiaoai-kws] ${worker.channel.id}/${worker.target.id}: adaptive interference suppression active (noiseDoa=${Math.round(meanDoa)}°, hits=${cluster.length})`,
      );
    }
  }

  private getActiveInterferenceDoa(worker: ActiveWorker, now = Date.now()): number | undefined {
    if (worker.activeInterferenceDoa === undefined) return undefined;
    if (now > worker.activeInterferenceUntil) {
      worker.activeInterferenceDoa = undefined;
      worker.activeInterferenceUntil = 0;
      worker.onlineBeamformer?.setDepressedAzimuth(undefined);
      return undefined;
    }
    return worker.activeInterferenceDoa;
  }

  private evaluateWakeSpeakerGate(
    worker: ActiveWorker,
    keyword: string,
    customSlice?: Float32Array,
    silentLog = false,
    source: 'kws' | 'asr-rescue' = customSlice ? 'asr-rescue' : 'kws',
  ): {
    matched: boolean;
    speaker?: XiaoaiMatchedSpeaker;
    score: number;
    threshold: number;
    wakeSlice: Float32Array;
    doa?: number;
  } {
    const rawWakeSlice = customSlice ?? concatFloat32Arrays(worker.kwsRingChunks);
    const gate = this.options.speakerGate;
    if (!gate?.verifyWake || !gate.isActive(worker.channel, worker.target)) {
      return { matched: true, score: 1, threshold: 0, wakeSlice: rawWakeSlice };
    }
    if (gate.isBypassed?.(worker.channel.id, worker.target.id)) {
      return { matched: true, score: 1, threshold: 0, wakeSlice: rawWakeSlice };
    }
    let wakeSlice = rawWakeSlice;
    let wakeDoa: number | undefined;
    let onlineTail: Float32Array | undefined;
    let multi: { mics: Float32Array[]; ref?: Float32Array } | undefined;
    if (!customSlice) {
      const wakeWindowSamples = msToSamples(keyword.trim() === '星期五' ? 1_050 : 1_450);
      onlineTail = rawWakeSlice.length > wakeWindowSamples
        ? rawWakeSlice.subarray(rawWakeSlice.length - wakeWindowSamples)
        : rawWakeSlice;
      wakeSlice = onlineTail;
      if (worker.kwsMultiRingSamples >= msToSamples(450)) {
        multi = concatTrailingMultiArrays(worker.kwsMultiRingMics, worker.kwsMultiRingRef, wakeWindowSamples);
        if (multi && multi.mics.length >= 2) {
          const processed = processMultiChannelUtterance(multi.mics, multi.ref, SAMPLE_RATE);
          wakeSlice = processed.samples;
          wakeDoa = processed.azimuthDeg;
        }
      }
    }
    let verdict = gate.verifyWake({
      channel: worker.channel,
      target: worker.target,
      keyword,
      samples: wakeSlice,
      sampleRate: SAMPLE_RATE,
      source,
    });
    if (!verdict.matched && multi && multi.mics.length >= 2 && wakeDoa !== undefined) {
      const primaryDoa = wakeDoa;
      const sec = processMultiChannelUtterance(multi.mics, multi.ref, SAMPLE_RATE, {
        excludeAzimuthDeg: primaryDoa,
        excludeMinSepDeg: 60,
        nullAzimuthDeg: primaryDoa,
      });
      const secVerdict = gate.verifyWake({
        channel: worker.channel,
        target: worker.target,
        keyword,
        samples: sec.samples,
        sampleRate: SAMPLE_RATE,
        source,
      });
      if (secVerdict.matched || secVerdict.score > verdict.score) {
        verdict = secVerdict;
        wakeSlice = sec.samples;
        wakeDoa = sec.azimuthDeg;
      }
      if (!verdict.matched) {
        const recentDoa = this.getRecentOwnerDoa(worker);
        if (recentDoa !== undefined && this.azimuthDiffDeg(recentDoa, primaryDoa) >= 45) {
          const ownerSteered = processMultiChannelUtterance(multi.mics, multi.ref, SAMPLE_RATE, {
            steerAzimuthDeg: recentDoa,
            nullAzimuthDeg: primaryDoa,
          });
          const ownerVerdict = gate.verifyWake({
            channel: worker.channel,
            target: worker.target,
            keyword,
            samples: ownerSteered.samples,
            sampleRate: SAMPLE_RATE,
            source,
          });
          if (ownerVerdict.matched || ownerVerdict.score > verdict.score) {
            verdict = ownerVerdict;
            wakeSlice = ownerSteered.samples;
            wakeDoa = ownerSteered.azimuthDeg;
          }
        }
      }
    }
    if (!verdict.matched && onlineTail && onlineTail.length >= msToSamples(450) && wakeSlice !== onlineTail) {
      const onlineVerdict = gate.verifyWake({
        channel: worker.channel,
        target: worker.target,
        keyword,
        samples: onlineTail,
        sampleRate: SAMPLE_RATE,
        source,
      });
      if (onlineVerdict.matched || onlineVerdict.score > verdict.score) {
        verdict = onlineVerdict;
        wakeSlice = onlineTail;
      }
    }
    if (verdict.matched && wakeDoa !== undefined) {
      this.recordOwnerDoa(worker, wakeDoa, verdict.score);
    }
    if (!verdict.matched && !silentLog) {
      const doaLog = wakeDoa !== undefined ? ` doa=${wakeDoa}°` : '';
      console.log(
        `[xiaoai-kws] ${worker.channel.id}/${worker.target.id}: wake="${keyword}" rejected by speaker gate (score=${verdict.score.toFixed(3)} < ${verdict.threshold.toFixed(3)}, dur=${(wakeSlice.length / SAMPLE_RATE).toFixed(2)}s maxRms=${computeRms(wakeSlice).toFixed(5)}${doaLog})`,
      );
    }
    return {
      matched: verdict.matched,
      speaker: verdict.speaker,
      score: verdict.score,
      threshold: verdict.threshold,
      wakeSlice,
      ...(wakeDoa !== undefined ? { doa: wakeDoa } : {}),
    };
  }

  private async confirmMarginalKwsWakeWithAsr(
    worker: ActiveWorker,
    spotter: XiaoaiKwsSpotter,
    params: {
      keyword: string;
      gateRes: {
        matched: boolean;
        speaker?: XiaoaiMatchedSpeaker;
        score: number;
        threshold: number;
        wakeSlice: Float32Array;
        doa?: number;
      };
      wakeDurationMs: number;
      wakeRms: number;
      rescueId: number;
      captureEpoch: number;
      fromSilenceFlush?: boolean;
    },
  ): Promise<void> {
    const { keyword, gateRes, wakeDurationMs, wakeRms, rescueId, captureEpoch, fromSilenceFlush } = params;
    try {
      const isStillValid = () =>
        !this.closed
        && !worker.stopped
        && worker.mode === 'kws'
        && worker.captureEpoch === captureEpoch
        && worker.kwsWakeRescueId === rescueId;
      if (!isStillValid()) {
        return;
      }
      let asrInput = gateRes.wakeSlice;
      if (this.denoiserManager?.isModelReady() && asrInput.length <= msToSamples(3_500)) {
        const denoised = await this.denoiserManager.denoiseAsync(asrInput, SAMPLE_RATE);
        if (!isStillValid()) return;
        if (denoised && denoised !== asrInput) {
          asrInput = denoised;
        }
      }
      const confirm = await this.confirmWakeSliceWithLocalAsr(asrInput);
      if (!isStillValid()) {
        return;
      }
      const bufferedChunks = worker.kwsWakeRescueChunks;
      const bufferedMics = worker.kwsWakeRescueMultiMics;
      const bufferedRef = worker.kwsWakeRescueMultiRef;
      worker.kwsWakeRescueInFlight = false;
      worker.kwsWakeRescueChunks = [];
      worker.kwsWakeRescueMultiMics = createEmptyMicArrays();
      worker.kwsWakeRescueMultiRef = [];
      worker.kwsWakeRescueSamples = 0;

      const doaLog = gateRes.doa !== undefined ? ` doa=${gateRes.doa}°` : '';
      if (!confirm.confirmed) {
        console.log(
          `[xiaoai-kws] ${worker.channel.id}/${worker.target.id}: wake="${keyword}" rejected by wake-asr confirm (score=${gateRes.score.toFixed(3)} maxRms=${wakeRms.toFixed(5)} dur=${wakeDurationMs}ms${doaLog} raw=${JSON.stringify(confirm.rawText ?? '')})`,
        );
        this.resetKwsBurst(worker, true);
        this.resetKwsIdleGate(worker);
        return;
      }

      const now = Date.now();
      if (
        now - worker.lastWakeAt < this.cooldownMs
        || isXiaoaiSpeakingSelfEcho(worker.channel.id, worker.target.id, keyword, now)
        || this.isBypassedLoopbackSelfEcho(worker, keyword, now)
      ) {
        this.resetKwsBurst(worker, true);
        this.resetKwsIdleGate(worker);
        return;
      }
      if (confirm.rawText !== undefined) {
        console.log(
          `[xiaoai-kws] ${worker.channel.id}/${worker.target.id}: marginal wake="${keyword}" confirmed by local ASR (score=${gateRes.score.toFixed(3)} maxRms=${wakeRms.toFixed(5)} dur=${wakeDurationMs}ms${doaLog} raw=${JSON.stringify(confirm.rawText)})`,
        );
      }
      worker.lastSpeechRms = wakeRms;
      worker.vad?.markWake?.(wakeRms);
      this.resetKwsBurst(worker, true);
      this.resetKwsIdleGate(worker);
      this.beginWakeProbe(worker, spotter, keyword, {
        wakeDurationMs,
        wakeScore: gateRes.score,
        wakeMaxRms: wakeRms,
        speaker: gateRes.speaker,
        ...(gateRes.doa !== undefined ? { wakeDoa: gateRes.doa } : {}),
        ...(fromSilenceFlush ? { probeDurationMs: Math.min(this.probeDurationMs, 80) } : {}),
      });
      this.replayWakeRescueBufferedChunks(worker, spotter, bufferedChunks, bufferedMics, bufferedRef);
    } catch (error) {
      this.options.onError?.(worker.channel.id, error);
    } finally {
      if (worker.kwsWakeRescueId === rescueId) {
        worker.kwsWakeRescueInFlight = false;
        worker.kwsWakeRescueChunks = [];
        worker.kwsWakeRescueMultiMics = createEmptyMicArrays();
        worker.kwsWakeRescueMultiRef = [];
        worker.kwsWakeRescueSamples = 0;
      }
    }
  }

  private async tryRescueKwsWakeWithDenoiser(
    worker: ActiveWorker,
    spotter: XiaoaiKwsSpotter,
    params: {
      keyword: string;
      gateRes: {
        matched: boolean;
        speaker?: XiaoaiMatchedSpeaker;
        score: number;
        threshold: number;
        wakeSlice: Float32Array;
        doa?: number;
      };
      wakeRms: number;
      rescueId: number;
      captureEpoch: number;
      fromSilenceFlush?: boolean;
    },
  ): Promise<void> {
    const { keyword, gateRes, wakeRms, rescueId, captureEpoch, fromSilenceFlush } = params;
    try {
      const isStillValid = () =>
        !this.closed
        && !worker.stopped
        && worker.mode === 'kws'
        && worker.captureEpoch === captureEpoch
        && worker.kwsWakeRescueId === rescueId;
      if (!isStillValid() || !this.denoiserManager) {
        return;
      }
      const denoised = await this.denoiserManager.denoiseAsync(gateRes.wakeSlice, SAMPLE_RATE);
      if (!isStillValid()) {
        return;
      }
      const denoisedVerdict = denoised !== gateRes.wakeSlice
        ? this.evaluateWakeSpeakerGate(worker, keyword, denoised, true, 'kws')
        : gateRes;
      if (denoisedVerdict.matched) {
        const denoisedDurMs = measureWakeSpeechDurationMs(denoisedVerdict.wakeSlice, SAMPLE_RATE);
        const doaLog = gateRes.doa !== undefined ? ` doa=${gateRes.doa}°` : '';
        if (this.minWakeDurationMs > 0 && denoisedDurMs < this.minWakeDurationMs) {
          worker.kwsWakeRescueInFlight = false;
          worker.kwsWakeRescueChunks = [];
          worker.kwsWakeRescueMultiMics = createEmptyMicArrays();
          worker.kwsWakeRescueMultiRef = [];
          worker.kwsWakeRescueSamples = 0;
          console.log(
            `[xiaoai-kws] ${worker.channel.id}/${worker.target.id}: wake="${keyword}" rejected by duration gate after denoiser (dur=${denoisedDurMs}ms < ${this.minWakeDurationMs}ms, maxRms=${wakeRms.toFixed(5)}${doaLog})`,
          );
          this.resetKwsBurst(worker, true);
          this.resetKwsIdleGate(worker);
          return;
        }
        if (this.wakeAsrConfirm && keyword.trim() === '星期五') {
          const confirm = await this.confirmWakeSliceWithLocalAsr(denoisedVerdict.wakeSlice);
          if (!isStillValid()) {
            return;
          }
          if (!confirm.confirmed) {
            worker.kwsWakeRescueInFlight = false;
            worker.kwsWakeRescueChunks = [];
            worker.kwsWakeRescueMultiMics = createEmptyMicArrays();
            worker.kwsWakeRescueMultiRef = [];
            worker.kwsWakeRescueSamples = 0;
            console.log(
              `[xiaoai-kws] ${worker.channel.id}/${worker.target.id}: wake="${keyword}" rejected by wake-asr confirm after denoiser (score=${denoisedVerdict.score.toFixed(3)} maxRms=${wakeRms.toFixed(5)} dur=${denoisedDurMs}ms${doaLog} raw=${JSON.stringify(confirm.rawText ?? '')})`,
            );
            this.resetKwsBurst(worker, true);
            this.resetKwsIdleGate(worker);
            return;
          }
        }
        const bufferedChunks = worker.kwsWakeRescueChunks;
        const bufferedMics = worker.kwsWakeRescueMultiMics;
        const bufferedRef = worker.kwsWakeRescueMultiRef;
        worker.kwsWakeRescueInFlight = false;
        worker.kwsWakeRescueChunks = [];
        worker.kwsWakeRescueMultiMics = createEmptyMicArrays();
        worker.kwsWakeRescueMultiRef = [];
        worker.kwsWakeRescueSamples = 0;

        const now = Date.now();
        if (
          now - worker.lastWakeAt < this.cooldownMs
          || isXiaoaiSpeakingSelfEcho(worker.channel.id, worker.target.id, keyword, now)
          || this.isBypassedLoopbackSelfEcho(worker, keyword, now)
        ) {
          this.resetKwsBurst(worker, true);
          this.resetKwsIdleGate(worker);
          return;
        }
        console.log(
          `[xiaoai-kws] ${worker.channel.id}/${worker.target.id}: wake="${keyword}" speaker gate rescued by denoiser (${gateRes.score.toFixed(3)} -> ${denoisedVerdict.score.toFixed(3)})`,
        );
        worker.lastSpeechRms = wakeRms;
        worker.vad?.markWake?.(wakeRms);
        this.resetKwsBurst(worker, true);
        this.resetKwsIdleGate(worker);
        this.beginWakeProbe(worker, spotter, keyword, {
          wakeDurationMs: denoisedDurMs,
          wakeScore: denoisedVerdict.score,
          wakeMaxRms: wakeRms,
          speaker: denoisedVerdict.speaker,
          ...(gateRes.doa !== undefined ? { wakeDoa: gateRes.doa } : {}),
          ...(fromSilenceFlush ? { probeDurationMs: Math.min(this.probeDurationMs, 80) } : {}),
        });
        this.replayWakeRescueBufferedChunks(worker, spotter, bufferedChunks, bufferedMics, bufferedRef);
        return;
      }

      worker.kwsWakeRescueInFlight = false;
      worker.kwsWakeRescueChunks = [];
      worker.kwsWakeRescueMultiMics = createEmptyMicArrays();
      worker.kwsWakeRescueMultiRef = [];
      worker.kwsWakeRescueSamples = 0;

      const doaLog = gateRes.doa !== undefined ? ` doa=${gateRes.doa}°` : '';
      console.log(
        `[xiaoai-kws] ${worker.channel.id}/${worker.target.id}: wake="${keyword}" rejected by speaker gate (score=${gateRes.score.toFixed(3)}, denoised=${denoisedVerdict.score.toFixed(3)} < ${gateRes.threshold.toFixed(3)}, dur=${(gateRes.wakeSlice.length / SAMPLE_RATE).toFixed(2)}s maxRms=${computeRms(gateRes.wakeSlice).toFixed(5)}${doaLog})`,
      );
      const clearlyNonOwnerCutoff = Math.min(0.26, gateRes.threshold - 0.10);
      if (
        gateRes.doa !== undefined
        && gateRes.score < clearlyNonOwnerCutoff
        && denoisedVerdict.score < clearlyNonOwnerCutoff
      ) {
        this.recordInterferenceDoa(worker, gateRes.doa);
      }
      this.resetKwsBurst(worker, true);
      this.resetKwsIdleGate(worker);
    } catch (error) {
      this.options.onError?.(worker.channel.id, error);
    } finally {
      if (worker.kwsWakeRescueId === rescueId) {
        worker.kwsWakeRescueInFlight = false;
        worker.kwsWakeRescueChunks = [];
        worker.kwsWakeRescueMultiMics = createEmptyMicArrays();
        worker.kwsWakeRescueMultiRef = [];
        worker.kwsWakeRescueSamples = 0;
      }
    }
  }

  private async tryAsrWakeRescue(
    worker: ActiveWorker,
    spotter: XiaoaiKwsSpotter,
    burstSamples: Float32Array,
    burstMaxRms: number,
    rescueId: number,
    burstMulti?: { mics: Float32Array[]; ref?: Float32Array },
  ): Promise<void> {
    try {
      const isRescueValid = () =>
        !this.closed && !worker.stopped && worker.mode === 'kws' && worker.kwsRescueId === rescueId;
      if (!isRescueValid() || this.isBypassedLoopbackSelfEcho(worker, '星期五')) {
        return;
      }

      let rescueSamples = burstSamples;
      let rescueDoa: number | undefined;
      if (burstMulti && burstMulti.mics.length >= 2 && burstMulti.mics[0]?.length === burstSamples.length) {
        const processed = processMultiChannelUtterance(burstMulti.mics, burstMulti.ref, SAMPLE_RATE);
        rescueSamples = processed.samples;
        rescueDoa = processed.azimuthDeg;
      }

      let wakeGate = this.evaluateWakeSpeakerGate(worker, '星期五', rescueSamples, true, 'asr-rescue');
      const activeNoiseDoa = this.getActiveInterferenceDoa(worker);
      const hasMultiBurst = Boolean(
        burstMulti
        && burstMulti.mics.length >= 2
        && burstMulti.mics[0]?.length === burstSamples.length
        && rescueDoa !== undefined,
      );
      if (
        !wakeGate.matched
        && hasMultiBurst
        && burstMulti
        && rescueDoa !== undefined
        && (
          wakeGate.score >= 0.12
          || (activeNoiseDoa !== undefined && this.azimuthDiffDeg(rescueDoa, activeNoiseDoa) <= 45)
        )
      ) {
        const recentOwner = this.getRecentOwnerDoa(worker);
        const nullTarget = activeNoiseDoa !== undefined && this.azimuthDiffDeg(rescueDoa, activeNoiseDoa) <= 45
          ? activeNoiseDoa
          : rescueDoa;
        const sec = processMultiChannelUtterance(burstMulti.mics, burstMulti.ref, SAMPLE_RATE, {
          ...(recentOwner !== undefined && this.azimuthDiffDeg(recentOwner, nullTarget) >= 45
            ? { steerAzimuthDeg: recentOwner }
            : { excludeAzimuthDeg: nullTarget, excludeMinSepDeg: 60 }),
          nullAzimuthDeg: nullTarget,
        });
        const secGate = computeRms(sec.samples) >= 0.00025
          ? this.evaluateWakeSpeakerGate(worker, '星期五', sec.samples, true, 'asr-rescue')
          : undefined;
        if (secGate && secGate.matched && secGate.score > wakeGate.score) {
          wakeGate = secGate;
          rescueSamples = sec.samples;
          rescueDoa = sec.azimuthDeg;
        }
      } else if (
        wakeGate.matched
        && hasMultiBurst
        && burstMulti
        && rescueDoa !== undefined
        && activeNoiseDoa !== undefined
        && wakeGate.score < 0.45
        && this.azimuthDiffDeg(rescueDoa, activeNoiseDoa) >= 45
      ) {
        const nulled = processMultiChannelUtterance(burstMulti.mics, burstMulti.ref, SAMPLE_RATE, {
          steerAzimuthDeg: rescueDoa,
          nullAzimuthDeg: activeNoiseDoa,
        });
        const nulledGate = this.evaluateWakeSpeakerGate(worker, '星期五', nulled.samples, true, 'asr-rescue');
        if (nulledGate.matched && nulledGate.score >= wakeGate.score + 0.02) {
          wakeGate = nulledGate;
          rescueSamples = nulled.samples;
          rescueDoa = nulled.azimuthDeg;
        }
      }
      const doaLog = rescueDoa !== undefined ? ` doa=${rescueDoa}°` : '';
      let preDenoisedSamples: Float32Array | undefined;
      if (!wakeGate.matched) {
        const rescued = await this.tryRescueAudioWithDenoiser(
          rescueSamples,
          wakeGate.score,
          isRescueValid,
          (denoised) => this.evaluateWakeSpeakerGate(worker, '星期五', denoised, true, 'asr-rescue'),
        );
        if (!isRescueValid()) return;
        if (rescued) {
          preDenoisedSamples = rescued.denoised;
          if (rescued.verdict.matched && rescued.verdict.score > wakeGate.score) {
            wakeGate = rescued.verdict;
          }
        }
      }
      if (!wakeGate.matched) {
        const burstRefRms = burstMulti?.ref?.length ? computeRms(burstMulti.ref) : 0;
        const clearlyNonOwnerCutoff = Math.min(0.26, wakeGate.threshold - 0.10);
        if (rescueDoa !== undefined && burstMaxRms >= 0.0004 && wakeGate.score < clearlyNonOwnerCutoff) {
          this.recordInterferenceDoa(worker, rescueDoa, burstRefRms);
        }
        if (wakeGate.score >= 0.18) {
          console.log(
            `[xiaoai-kws] ${worker.channel.id}/${worker.target.id}: asr-rescue skipped by speaker precheck (score=${wakeGate.score.toFixed(3)} < ${wakeGate.threshold.toFixed(3)}, dur=${(rescueSamples.length / SAMPLE_RATE).toFixed(2)}s maxRms=${burstMaxRms.toFixed(5)}${doaLog})`,
          );
        }
        return;
      }
      const recognizer = await this.ensureRecognizer();
      if (!recognizer || !isRescueValid()) {
        return;
      }
      let rescueAsrSamples = preDenoisedSamples ?? rescueSamples;
      const rescueRefRms = burstMulti?.ref?.length ? computeRms(burstMulti.ref) : 0;
      const isQuietRoom = !preDenoisedSamples && rescueRefRms < 0.0005 && worker.ambientRms <= 0.0006;
      if (!preDenoisedSamples && !isQuietRoom && this.denoiserManager && rescueSamples.length <= msToSamples(3_500)) {
        rescueAsrSamples = await this.denoiserManager.denoiseAsync(rescueSamples, SAMPLE_RATE);
        if (!isRescueValid()) {
          return;
        }
      }
      const rawText = await recognizer.transcribe(rescueAsrSamples, SAMPLE_RATE, { localOnly: true });
      if (!isRescueValid()) {
        return;
      }
      const spkLog = wakeGate.speaker ? ` spk=${wakeGate.score.toFixed(2)}` : '';
      let match = extractLeadingXiaoaiWakeKeyword(rawText) ?? extractTrailingXiaoaiWakeKeyword(rawText);
      let audioDecisionRescued = false;
      if (!match) {
        const audioGate = this.options.audioDecisionGate;
        const spkGate = this.options.speakerGate;
        const spkGateActive = Boolean(
          spkGate?.isActive(worker.channel, worker.target)
          && !spkGate.isBypassed?.(worker.channel.id, worker.target.id),
        );
        const speakerQualified = !spkGateActive || Boolean(wakeGate.speaker);
        const bareRaw = rawText.replace(/[。，,！!？?、：:；;\s."'`~—\-()（）【】《》]+/g, '');
        const durMs = Math.round((rescueSamples.length / SAMPLE_RATE) * 1000);
        const nowCheck = Date.now();
        if (
          audioGate?.isEnabled()
          && speakerQualified
          && durMs >= 450
          && durMs <= 1_650
          && bareRaw.length <= 5
          && nowCheck - worker.lastWakeVerifyDecisionAt >= 2_000
          && nowCheck - worker.lastWakeAt >= this.cooldownMs
        ) {
          worker.lastWakeVerifyDecisionAt = nowCheck;
          const wakeVerdict = await audioGate.evaluate({
            stage: 'wake_verify',
            mode: 'wake_rescue',
            samples: rescueSamples,
            sampleRate: SAMPLE_RATE,
            asrHint: rawText,
            speaker: wakeGate.speaker,
          });
          if (!isRescueValid()) {
            return;
          }
          console.log(`[xiaoai-audio-decision] ${worker.channel.id}/${worker.target.id}: ${wakeVerdict.summary}`);
          if (wakeVerdict.shouldWake) {
            match = { keyword: '星期五', remainder: '' };
            audioDecisionRescued = true;
          }
        }
      }
      if (!match) {
        if (rawText.trim()) {
          console.log(
            `[xiaoai-kws] ${worker.channel.id}/${worker.target.id}: asr-rescue ignored (dur=${(rescueSamples.length / SAMPLE_RATE).toFixed(2)}s maxRms=${burstMaxRms.toFixed(5)}${doaLog}${spkLog} raw=${JSON.stringify(rawText)})`,
          );
        }
        return;
      }
      const now = Date.now();
      if (
        now - worker.lastWakeAt < this.cooldownMs
        || isXiaoaiSpeakingSelfEcho(worker.channel.id, worker.target.id, match.keyword, now)
        || this.isBypassedLoopbackSelfEcho(worker, match.keyword, now)
      ) {
        return;
      }
      this.recordOwnerDoa(worker, rescueDoa, wakeGate.score);

      if (!match.remainder) {
        const postChunks = [...worker.kwsPostRescueChunks];
        const postSpeechSamples = worker.kwsPostRescueSpeechSamples;
        let postIsContinuation = worker.kwsPostRescueSpeech && postSpeechSamples >= msToSamples(240);
        if (postIsContinuation) {
          const gate = this.options.speakerGate;
          if (
            gate?.verifyWake
            && gate.isActive(worker.channel, worker.target)
            && !gate.isBypassed?.(worker.channel.id, worker.target.id)
          ) {
            const postAudio = concatFloat32Arrays(postChunks);
            if (postAudio.length >= msToSamples(450)) {
              const postVerdict = gate.verifyWake({
                channel: worker.channel,
                target: worker.target,
                keyword: match.keyword,
                samples: postAudio,
                sampleRate: SAMPLE_RATE,
              });
              if (!postVerdict.matched) {
                postIsContinuation = false;
              }
            }
          }
        }
        const wakeDurationMs = measureWakeSpeechDurationMs(rescueSamples, SAMPLE_RATE);
        const wakeMeta = {
          wakeDurationMs,
          speaker: wakeGate.speaker,
        };
        const rescueMode = audioDecisionRescued
          ? (postIsContinuation ? 'audio-decision-rescue-live' : 'audio-decision-rescue')
          : (postIsContinuation ? 'asr-rescue-live' : 'asr-rescue');
        console.log(
          `[xiaoai-kws] ${worker.channel.id}/${worker.target.id}: wake="${match.keyword}" mode=${rescueMode} (maxRms=${burstMaxRms.toFixed(5)}, dur=${wakeDurationMs}ms${doaLog}${spkLog}, raw=${JSON.stringify(rawText)})`,
        );

        const epoch = ++worker.captureEpoch;
        worker.activeKeyword = match.keyword;
        worker.activeWakeDurationMs = wakeDurationMs;
        worker.activeWakeUrgent = undefined;
        worker.activeWakeSpeaker = wakeGate.speaker;
        worker.activeWakeDoa = rescueDoa;
        worker.activeWakeSilent = postIsContinuation;
        worker.currentMaxWaitMs = this.maxWaitSpeechMs;
        worker.currentEndSilenceMs = this.endSilenceMs;
        worker.currentMaxUtteranceMs = this.maxUtteranceMs;
        worker.lastSpeechRms = burstMaxRms;
        worker.vad?.reset();
        worker.vad?.markWake?.(burstMaxRms);
        spotter.reset(worker.kwsStream);
        this.resetKwsIdleGate(worker);

        if (postIsContinuation) {
          let postTotal = 0;
          for (const c of postChunks) postTotal += c.length;
          worker.lastWakeAt = Date.now();
          worker.mode = 'capturing';
          this.resetLiveCaptureTracking(worker, false);
          worker.speechStarted = true;
          worker.audioChunks = postChunks;
          worker.captureMultiMics = createEmptyMicArrays();
          worker.captureMultiRef = [];
          worker.utteranceSamples = postTotal;
          worker.silenceSamples = 0;
          worker.waitSamples = 0;
          worker.chimeDiscardSamples = 0;
          worker.chimeTailGuardSamples = 0;
          worker.noiseRearmCount = 0;
          worker.captureMaxRms = burstMaxRms;
          worker.captureMaxRefRms = 0;
          worker.liveAsrSampleCount = 0;
          if (this.shouldUseLiveCall(worker, match.keyword)) {
            this.launchPendingLiveCall(worker, match.keyword, epoch);
          } else {
            this.startLiveAsrSession(worker);
            this.pushChunksToLiveAsr(worker, worker.audioChunks);
          }
          void this.invokeWake(worker, match.keyword, false, wakeMeta)
            .then((res) => {
              if (res.suppressed && worker.captureEpoch === epoch && (worker.mode === 'capturing' || worker.mode === 'live_call')) {
                worker.captureEpoch++;
                this.resetWorkerCapture(worker, spotter);
              }
            })
            .catch((err) => this.options.onError?.(worker.channel.id, err));
          return;
        }

        this.armTwoStepCapture(worker, spotter, match.keyword, epoch, wakeMeta);
        return;
      }

      let matchedSpeaker: XiaoaiMatchedSpeaker | undefined;
      const gate = this.options.speakerGate;
      const gateBypassed = gate?.isBypassed?.(worker.channel.id, worker.target.id) ?? false;
      if (gate && !gateBypassed && gate.isActive(worker.channel, worker.target)) {
        const runUtteranceGate = async (candidate: Float32Array) => {
          const gateParams = {
            channel: worker.channel,
            target: worker.target,
            keyword: match.keyword,
            samples: candidate,
            sampleRate: SAMPLE_RATE,
          };
          return gate.verifyUtteranceAsync
            ? await gate.verifyUtteranceAsync(gateParams)
            : gate.verifyUtterance(gateParams);
        };
        let verdict = await runUtteranceGate(rescueSamples);
        if (!isRescueValid()) {
          return;
        }
        if (!verdict.matched && verdict.score >= 0.18 && preDenoisedSamples) {
          const denVerdict = await runUtteranceGate(preDenoisedSamples);
          if (!isRescueValid()) return;
          if (denVerdict.matched && denVerdict.score > verdict.score) {
            verdict = denVerdict;
          }
        }
        if (!verdict.matched) {
          console.log(
            `[xiaoai-kws] ${worker.channel.id}/${worker.target.id}: utterance rejected by speaker gate (wake="${match.keyword}", score=${verdict.score.toFixed(3)} < ${verdict.threshold.toFixed(3)}, dur=${(rescueSamples.length / SAMPLE_RATE).toFixed(2)}s maxRms=${burstMaxRms.toFixed(5)}${doaLog})`,
          );
          return;
        }
        matchedSpeaker = verdict.speaker;
      }

      const bypassCancel = this.options.shouldBypassFollowUpCancel?.(
        worker.channel.id,
        worker.target.id,
        match.remainder,
      ) ?? false;
      if (!bypassCancel && isXiaoaiFollowUpCancel(match.remainder)) {
        console.log(
          `[xiaoai-kws] ${worker.channel.id}/${worker.target.id}: wake="${match.keyword}" dismissed (${JSON.stringify(match.remainder)})`,
        );
        this.cancelSpeakerLed(worker, match.keyword, 'cancel', match.remainder);
        return;
      }

      console.log(
        `[xiaoai-kws] ${worker.channel.id}/${worker.target.id}: wake="${match.keyword}" mode=asr-rescue-utterance dur=${(rescueSamples.length / SAMPLE_RATE).toFixed(2)}s maxRms=${burstMaxRms.toFixed(5)}${doaLog}${spkLog} raw=${JSON.stringify(rawText)} clean=${JSON.stringify(match.remainder)}`,
      );
      worker.lastWakeAt = Date.now();
      worker.lastSpeechRms = burstMaxRms;
      spotter.reset(worker.kwsStream);
      this.resetKwsIdleGate(worker);
      if (isXiaoaiSilenceCommand(match.remainder)) {
        if (this.options.onUtterance) {
          await this.options.onUtterance({
            channel: worker.channel,
            target: worker.target,
            keyword: match.keyword,
            text: match.remainder,
            explicitWake: true,
            ...(matchedSpeaker ? { speaker: matchedSpeaker } : {}),
            ...(gateBypassed ? { samples: rescueSamples, sampleRate: SAMPLE_RATE } : {}),
          });
        }
        return;
      }
      if (this.shouldUseLiveCall(worker, match.keyword) && this.options.startLiveCall) {
        const callEpoch = ++worker.liveCallEpoch;
        worker.activeWakeDoa = rescueDoa;
        worker.activeWakeSpeaker = matchedSpeaker;
        const controller = await this.options.startLiveCall({
          channel: worker.channel,
          target: worker.target,
          keyword: match.keyword,
          ...(matchedSpeaker ? { wakeSpeaker: matchedSpeaker } : {}),
          ...(rescueDoa !== undefined ? { wakeDoa: rescueDoa } : {}),
          ambientRms: worker.ambientRms,
          speechRmsThreshold: this.speechRmsThreshold,
          vad: worker.vad,
          speakerGate: this.options.speakerGate,
          denoiserManager: this.denoiserManager,
          onEnded: this.createLiveCallOnEndedHandler(worker, callEpoch),
        }).catch(() => undefined);
        if (controller) {
          if (!isRescueValid() || worker.liveCallEpoch !== callEpoch) {
            controller.close('stale_rescue');
            return;
          }
          const wakeRes = await this.invokeWake(
            worker,
            match.keyword,
            false,
            matchedSpeaker ? { speaker: matchedSpeaker } : undefined,
          ).catch(() => ({ woken: true, suppressed: false }));
          if (wakeRes.suppressed || !isRescueValid() || worker.liveCallEpoch !== callEpoch) {
            controller.close('wake_suppressed');
            return;
          }
          this.promoteControllerToLiveCall(worker, controller, { initialText: match.remainder });
          return;
        }
      }
      await this.invokeWake(worker, match.keyword, false).catch((err) => {
        this.options.onError?.(worker.channel.id, err);
      });
      this.notifySpeakerTranscribing(worker, match.keyword);
      if (this.options.onUtterance) {
        await this.options.onUtterance({
          channel: worker.channel,
          target: worker.target,
          keyword: match.keyword,
          text: match.remainder,
          explicitWake: true,
          ...(matchedSpeaker ? { speaker: matchedSpeaker } : {}),
          ...(gateBypassed ? { samples: rescueSamples, sampleRate: SAMPLE_RATE } : {}),
        });
      }
    } catch (error) {
      this.options.onError?.(worker.channel.id, error);
    } finally {
      if (worker.kwsRescueId === rescueId) {
        worker.kwsRescueInFlight = false;
        worker.kwsRescueBurstMaxRms = 0;
        worker.kwsPostRescueChunks = [];
        worker.kwsPostRescueSpeech = false;
        worker.kwsPostRescueSpeechSamples = 0;
        worker.kwsPostRescueMaxRms = 0;
      }
    }
  }

  private resetAudioDecisionCaptureState(worker: ActiveWorker): void {
    worker.capturePauseEpoch++;
    worker.endpointProbeInFlight = false;
    worker.endpointProbesUsed = 0;
    worker.endpointProbedThisPause = false;
    worker.dynamicEndSilenceMs = undefined;
    worker.lastAudioDecisionVerdict = undefined;
    worker.lastAudioDecisionSpeechSamples = 0;
  }

  private resetLiveCaptureTracking(worker: ActiveWorker, isFollowUp: boolean): void {
    worker.isFollowUpCapture = isFollowUp;
    worker.captureDeadlineAt = Date.now() + worker.currentMaxWaitMs;
    worker.sawOwnerInLiveCapture = false;
    worker.liveNonOwnerStreak = 0;
    worker.lastLiveCheckSamples = 0;
    worker.liveCheckInFlight = false;
    this.resetAudioDecisionCaptureState(worker);
  }

  private invokeWake(
    worker: ActiveWorker,
    keyword: string,
    chime: boolean,
    meta?: {
      wakeDurationMs?: number;
      urgent?: boolean;
      speaker?: XiaoaiMatchedSpeaker;
      reWake?: boolean;
    },
  ): Promise<{ woken: boolean; suppressed: boolean }> {
    const wakeFn = this.options.onWake
      ?? ((ev: XiaoaiKwsWakeEvent) => handleXiaoaiKeywordWake({
        channel: ev.channel,
        target: ev.target,
        keyword: ev.keyword,
        chime: ev.chime,
        wakeDurationMs: ev.wakeDurationMs,
        urgent: ev.urgent,
        speaker: ev.speaker,
        sshRunner: this.options.sshRunner,
      }));
    return wakeFn({
      channel: worker.channel,
      target: worker.target,
      keyword,
      chime,
      ...(meta?.wakeDurationMs ? { wakeDurationMs: meta.wakeDurationMs } : {}),
      ...(meta?.urgent !== undefined ? { urgent: meta.urgent } : {}),
      ...(meta?.speaker ? { speaker: meta.speaker } : {}),
      ...(meta?.reWake ? { reWake: true } : {}),
    });
  }

  private cancelSpeakerLed(
    worker: ActiveWorker,
    keyword: string,
    reason: 'timeout' | 'empty' | 'cancel' | 'error' | 'speaker_rejected' | 'audio_gate_rejected' = 'cancel',
    text?: string,
    explicitWake?: boolean,
  ): void {
    if (this.options.onCaptureCancel) {
      void Promise.resolve(this.options.onCaptureCancel({
        channel: worker.channel,
        target: worker.target,
        keyword,
        reason,
        ...(text ? { text } : {}),
        ...(explicitWake !== undefined ? { explicitWake } : {}),
      })).catch((err) => this.options.onError?.(worker.channel.id, err));
      return;
    }
    void setXiaoaiSpeakerLed(worker.target, 'off', this.options.sshRunner);
  }

  private notifySpeakerTranscribing(worker: ActiveWorker, keyword: string): void {
    if (this.options.onTranscribing) {
      void Promise.resolve(this.options.onTranscribing({
        channel: worker.channel,
        target: worker.target,
        keyword,
      })).catch((err) => this.options.onError?.(worker.channel.id, err));
      return;
    }
    void setXiaoaiSpeakerLed(worker.target, 'think', this.options.sshRunner);
  }

  private beginWakeProbe(
    worker: ActiveWorker,
    spotter: XiaoaiKwsSpotter,
    keyword: string,
    meta?: {
      wakeDurationMs?: number;
      wakeScore?: number;
      wakeMaxRms?: number;
      urgent?: boolean;
      speaker?: XiaoaiMatchedSpeaker;
      wakeDoa?: number;
      probeDurationMs?: number;
    },
  ): void {
    const now = Date.now();
    if (now - worker.lastWakeAt < this.cooldownMs) {
      return;
    }
    if (
      isXiaoaiSpeakingSelfEcho(worker.channel.id, worker.target.id, keyword, now)
      || this.isBypassedLoopbackSelfEcho(worker, keyword, now)
    ) {
      worker.lastWakeAt = Math.max(worker.lastWakeAt, now - Math.max(0, this.cooldownMs - 500));
      return;
    }

    const probeDurationMs = Math.max(20, meta?.probeDurationMs ?? this.probeDurationMs);
    const probeTarget = msToSamples(probeDurationMs);
    worker.captureEpoch++;
    worker.mode = 'probing';
    worker.activeKeyword = keyword;
    worker.activeProbeDurationMs = probeDurationMs;
    worker.activeWakeDurationMs = meta?.wakeDurationMs ?? 0;
    worker.activeWakeUrgent = meta?.urgent;
    worker.activeWakeSpeaker = meta?.speaker;
    worker.activeWakeScore = meta?.wakeScore;
    worker.activeWakeMaxRms = meta?.wakeMaxRms;
    worker.activeWakeDoa = meta?.wakeDoa;
    worker.currentMaxWaitMs = this.maxWaitSpeechMs;
    worker.probeChunks = [];
    worker.probeMultiMics = createEmptyMicArrays();
    worker.probeMultiRef = [];
    worker.probeSamples = 0;
    worker.probeSkipSamplesRemaining = Math.min(msToSamples(25), Math.floor(probeTarget / 4));
    worker.probeSawSpeech = false;
    worker.captureMaxRefRms = 0;
    worker.liveAsrSampleCount = 0;
    this.startLiveAsrSession(worker);
    worker.vad?.reset();
    void spotter;
  }

  private armTwoStepCapture(
    worker: ActiveWorker,
    spotter: XiaoaiKwsSpotter | undefined,
    keyword: string,
    epoch: number,
    meta?: {
      wakeDurationMs?: number;
      urgent?: boolean;
      speaker?: XiaoaiMatchedSpeaker;
      reWake?: boolean;
    },
  ): void {
    const apiOptions = parseXiaoaiApiOptions(worker.channel.apiBase);
    worker.activeWakeSilent = false;
    worker.noiseRearmCount = 0;
    worker.probeChunks = [];
    worker.probeMultiMics = createEmptyMicArrays();
    worker.probeMultiRef = [];
    worker.probeSamples = 0;
    worker.preRollChunks = [];
    worker.preRollMultiMics = createEmptyMicArrays();
    worker.preRollMultiRef = [];
    worker.preRollSamples = 0;
    worker.preRollMultiSamples = 0;
    worker.audioChunks = [];
    worker.captureMultiMics = createEmptyMicArrays();
    worker.captureMultiRef = [];
    worker.speechStarted = false;
    worker.waitSamples = 0;
    worker.silenceSamples = 0;
    worker.utteranceSamples = 0;
    worker.captureMaxRms = 0;
    if (!worker.liveAsrSession?.isUsable()) {
      worker.captureMaxRefRms = 0;
      worker.liveAsrSampleCount = 0;
      this.startLiveAsrSession(worker);
    }

    const resetTwoStepVad = () => {
      worker.vad?.reset();
      const twoStepWakeRefRms = worker.lastSpeechRms > 0
        ? Math.min(worker.lastSpeechRms, Math.max(0.0045, worker.ambientRms * 8))
        : 0;
      worker.vad?.markWake?.(twoStepWakeRefRms);
    };

    if (!apiOptions.kwsChime) {
      worker.lastWakeAt = Date.now();
      worker.mode = 'capturing';
      this.resetLiveCaptureTracking(worker, false);
      worker.chimeDiscardSamples = 0;
      worker.chimeTailGuardSamples = 0;
      resetTwoStepVad();
      if (this.shouldUseLiveCall(worker, keyword)) {
        this.launchPendingLiveCall(worker, keyword, epoch);
      }
      void this.invokeWake(worker, keyword, false, meta).catch((error) => {
        this.options.onError?.(worker.channel.id, error);
      });
      return;
    }

    worker.mode = 'chime_wait';
    if (this.shouldUseLiveCall(worker, keyword)) {
      this.launchPendingLiveCall(worker, keyword, epoch);
    }
    void this.invokeWake(worker, keyword, true, meta)
      .then((res) => {
        if (this.closed || worker.stopped || worker.captureEpoch !== epoch || worker.mode !== 'chime_wait') {
          return;
        }
        if (!res.woken) {
          if (res.suppressed) {
            worker.lastWakeAt = Math.max(worker.lastWakeAt, Date.now() - Math.max(0, this.cooldownMs - 500));
          }
          worker.captureEpoch++;
          this.resetWorkerCapture(worker, spotter);
          return;
        }
        worker.lastWakeAt = Date.now();
        worker.chimeDiscardSamples = msToSamples(this.chimeDiscardMs);
        worker.chimeTailGuardSamples = msToSamples(650);
        resetTwoStepVad();
        if (worker.pendingLiveController) {
          const pending = worker.pendingLiveController;
          this.promoteControllerToLiveCall(worker, pending);
          return;
        }
        worker.mode = 'capturing';
        this.resetLiveCaptureTracking(worker, false);
      })
      .catch((error) => {
        this.options.onError?.(worker.channel.id, error);
        if (!this.closed && !worker.stopped && worker.captureEpoch === epoch) {
          worker.captureEpoch++;
          this.resetWorkerCapture(worker, spotter);
        }
      });
  }

  private retriggerBareWake(
    worker: ActiveWorker,
    spotter: XiaoaiKwsSpotter | undefined,
    keyword: string,
    speaker?: XiaoaiMatchedSpeaker,
  ): void {
    if (this.closed || worker.stopped || worker.mode !== 'kws' || !worker.kwsStream) {
      return;
    }
    console.log(`[xiaoai-kws] ${worker.channel.id}/${worker.target.id}: wake="${keyword}" mode=re-wake`);
    const epoch = ++worker.captureEpoch;
    worker.activeKeyword = keyword;
    worker.activeWakeDurationMs = 0;
    worker.activeWakeUrgent = true;
    worker.activeWakeSpeaker = speaker;
    worker.activeWakeDoa = undefined;
    worker.currentMaxWaitMs = this.maxWaitSpeechMs;
    worker.currentEndSilenceMs = this.endSilenceMs;
    worker.currentMaxUtteranceMs = this.maxUtteranceMs;
    worker.vad?.reset();
    spotter?.reset(worker.kwsStream);
    this.resetKwsIdleGate(worker);
    this.armTwoStepCapture(worker, spotter, keyword, epoch, {
      urgent: true,
      speaker,
      reWake: true,
    });
  }

  private handleProbeSamples(
    worker: ActiveWorker,
    spotter: XiaoaiKwsSpotter,
    samples: Float32Array,
    multiChunk?: MultiChannelAudioChunk,
  ): void {
    worker.probeChunks.push(samples);
    if (multiChunk) {
      appendMultiChunk(worker.probeMultiMics, worker.probeMultiRef, multiChunk);
      if (multiChunk.refRms > worker.captureMaxRefRms) {
        worker.captureMaxRefRms = multiChunk.refRms;
      }
    }
    worker.probeSamples += samples.length;

    let checkSlice = samples;
    if (worker.probeSkipSamplesRemaining > 0) {
      if (samples.length <= worker.probeSkipSamplesRemaining) {
        worker.probeSkipSamplesRemaining -= samples.length;
        checkSlice = new Float32Array(0);
      } else {
        checkSlice = samples.subarray(worker.probeSkipSamplesRemaining);
        worker.probeSkipSamplesRemaining = 0;
      }
    }

    if (checkSlice.length > 0 && worker.vad?.isSpeech(checkSlice, SAMPLE_RATE)) {
      worker.probeSawSpeech = true;
    }

    if (worker.probeSamples < msToSamples(worker.activeProbeDurationMs)) {
      return;
    }

    const keyword = worker.activeKeyword;
    const epoch = ++worker.captureEpoch;
    const wakeMeta = {
      ...(worker.activeWakeDurationMs ? { wakeDurationMs: worker.activeWakeDurationMs } : {}),
      ...(worker.activeWakeUrgent !== undefined ? { urgent: worker.activeWakeUrgent } : {}),
      ...(worker.activeWakeSpeaker ? { speaker: worker.activeWakeSpeaker } : {}),
    };
    const wakeDetails: string[] = [];
    if (worker.activeWakeDurationMs) wakeDetails.push(`dur=${worker.activeWakeDurationMs}ms`);
    if (worker.activeWakeScore !== undefined) wakeDetails.push(`spk=${worker.activeWakeScore.toFixed(2)}`);
    if (worker.activeWakeMaxRms !== undefined) wakeDetails.push(`maxRms=${worker.activeWakeMaxRms.toFixed(5)}`);
    if (worker.activeWakeDoa !== undefined) wakeDetails.push(`doa=${worker.activeWakeDoa}°`);
    console.log(
      `[xiaoai-kws] ${worker.channel.id}/${worker.target.id}: wake="${keyword}" mode=${worker.probeSawSpeech ? 'one-breath' : 'two-step'}${wakeDetails.length > 0 ? ` (${wakeDetails.join(' ')})` : ''}`,
    );

    if (worker.probeSawSpeech) {
      // One-breath speech ("你好星期五现在几点了"): skip audible chime so speaker doesn't talk over user
      worker.activeWakeSilent = true;
      worker.lastWakeAt = Date.now();
      worker.mode = 'capturing';
      this.resetLiveCaptureTracking(worker, false);
      worker.speechStarted = true;
      worker.audioChunks = [...worker.probeChunks];
      worker.captureMultiMics = worker.probeMultiMics.map(arr => [...arr]);
      worker.captureMultiRef = [...worker.probeMultiRef];
      worker.utteranceSamples = worker.probeSamples;
      worker.silenceSamples = 0;
      worker.waitSamples = 0;
      worker.chimeDiscardSamples = 0;
      worker.chimeTailGuardSamples = 0;
      worker.noiseRearmCount = 0;
      worker.probeChunks = [];
      worker.probeMultiMics = createEmptyMicArrays();
      worker.probeMultiRef = [];
      worker.probeSamples = 0;
      if (this.shouldUseLiveCall(worker, keyword)) {
        this.launchPendingLiveCall(worker, keyword, epoch);
      } else {
        this.pushChunksToLiveAsr(worker, worker.audioChunks);
      }

      void this.invokeWake(worker, keyword, false, wakeMeta)
        .then((res) => {
          if (res.suppressed && worker.captureEpoch === epoch && (worker.mode === 'capturing' || worker.mode === 'live_call')) {
            worker.captureEpoch++;
            this.resetWorkerCapture(worker, spotter);
          }
        })
        .catch((error) => {
          this.options.onError?.(worker.channel.id, error);
        });
      return;
    }

    // Two-step wake: silent pause after wake phrase
    this.armTwoStepCapture(worker, spotter, keyword, epoch, wakeMeta);
  }

  private pushPreRoll(
    worker: ActiveWorker,
    samples: Float32Array,
    multiChunk?: MultiChannelAudioChunk,
  ): void {
    worker.preRollSamples = pushBoundedSamples(worker.preRollChunks, worker.preRollSamples, samples, msToSamples(DEFAULT_PRE_ROLL_MS));
    if (multiChunk) {
      worker.preRollMultiSamples = pushMultiBoundedSamples(
        worker.preRollMultiMics,
        worker.preRollMultiRef,
        worker.preRollMultiSamples,
        multiChunk,
        msToSamples(DEFAULT_PRE_ROLL_MS),
      );
    }
  }

  private handleCaptureSamples(
    worker: ActiveWorker,
    spotter: XiaoaiKwsSpotter,
    rawSamples: Float32Array,
    rawMultiChunk?: MultiChannelAudioChunk,
  ): void {
    let samples = rawSamples;
    let multiChunk = rawMultiChunk;
    if (worker.chimeDiscardSamples > 0) {
      if (samples.length <= worker.chimeDiscardSamples) {
        worker.chimeDiscardSamples -= samples.length;
        return;
      }
      multiChunk = sliceMultiChunk(multiChunk, worker.chimeDiscardSamples);
      samples = samples.subarray(worker.chimeDiscardSamples);
      worker.chimeDiscardSamples = 0;
    }
    if (samples.length === 0) return;

    if (!worker.speechStarted && worker.chimeTailGuardSamples > 0) {
      worker.chimeTailGuardSamples = Math.max(0, worker.chimeTailGuardSamples - samples.length);
      if (multiChunk && multiChunk.refRms >= 0.0004) {
        return;
      }
    }

    if (multiChunk && multiChunk.refRms > worker.captureMaxRefRms) {
      worker.captureMaxRefRms = multiChunk.refRms;
    }
    const rms = computeRms(samples);
    if (rms > worker.captureMaxRms) {
      worker.captureMaxRms = rms;
    }
    const speech = worker.vad?.isSpeech(samples, SAMPLE_RATE) ?? (rms >= this.speechRmsThreshold);

    if (!worker.speechStarted) {
      this.pushPreRoll(worker, samples, multiChunk);
      if (speech) {
        worker.speechStarted = true;
        worker.audioChunks = [...worker.preRollChunks];
        worker.captureMultiMics = worker.preRollMultiMics.map(arr => [...arr]);
        worker.captureMultiRef = [...worker.preRollMultiRef];
        worker.utteranceSamples = worker.preRollSamples;
        worker.preRollChunks = [];
        worker.preRollMultiMics = createEmptyMicArrays();
        worker.preRollMultiRef = [];
        worker.preRollSamples = 0;
        worker.preRollMultiSamples = 0;
        worker.silenceSamples = 0;
        this.pushChunksToLiveAsr(worker, worker.audioChunks);
      } else {
        worker.ambientRms = updateAmbientNoiseRms(worker.ambientRms, rms);
        worker.vad?.observeAmbient?.(samples);
        if (worker.kwsStream && (worker.activeKeyword === '连续对话' || worker.waitSamples >= msToSamples(500))) {
          this.pushKwsRingSamples(worker, samples, multiChunk);
          spotter.acceptWaveform(worker.kwsStream, this.prepareKwsSamples(worker, samples), SAMPLE_RATE);
          while (spotter.isReady(worker.kwsStream)) {
            spotter.decode(worker.kwsStream);
            const reWakeKeyword = spotter.getResult(worker.kwsStream).trim();
            if (reWakeKeyword) {
              if (
                isXiaoaiSpeakingSelfEcho(worker.channel.id, worker.target.id, reWakeKeyword)
                || this.isBypassedLoopbackSelfEcho(worker, reWakeKeyword)
              ) {
                spotter.reset(worker.kwsStream);
                break;
              }
              const gateRes = this.evaluateWakeSpeakerGate(worker, reWakeKeyword);
              if (!gateRes.matched) {
                this.clearKwsRingBuffers(worker, spotter);
                break;
              }
              const physics = this.checkWakePhysicsGate(worker, reWakeKeyword, gateRes.wakeSlice, rms, gateRes.doa);
              if (!physics.ok) {
                this.clearKwsRingBuffers(worker, spotter);
                break;
              }
              worker.lastSpeechRms = physics.effectiveWakeRms;
              worker.vad?.markWake?.(physics.effectiveWakeRms);
              spotter.reset(worker.kwsStream);
              worker.lastWakeAt = 0;
              this.beginWakeProbe(worker, spotter, reWakeKeyword, {
                wakeDurationMs: physics.wakeDurationMs,
                wakeScore: gateRes.score,
                wakeMaxRms: physics.effectiveWakeRms,
                speaker: gateRes.speaker,
                ...(gateRes.doa !== undefined ? { wakeDoa: gateRes.doa } : {}),
              });
              return;
            }
          }
        }
        worker.waitSamples += samples.length;
        if (worker.waitSamples >= msToSamples(worker.currentMaxWaitMs)) {
          const keyword = worker.activeKeyword;
          console.log(
            `[xiaoai-kws] ${worker.channel.id}/${worker.target.id}: wake="${keyword}" wait timeout (${worker.currentMaxWaitMs}ms, maxRms=${worker.captureMaxRms.toFixed(5)})`,
          );
          worker.captureEpoch++;
          this.resetWorkerCapture(worker, spotter);
          this.cancelSpeakerLed(worker, keyword, 'timeout');
        }
        return;
      }
    } else {
      worker.audioChunks.push(samples);
      if (multiChunk) {
        appendMultiChunk(worker.captureMultiMics, worker.captureMultiRef, multiChunk);
      }
      this.pushChunksToLiveAsr(worker, [samples]);
      worker.utteranceSamples += samples.length;
      if (speech) {
        if (
          worker.silenceSamples > 0
          || worker.endpointProbedThisPause
          || worker.dynamicEndSilenceMs !== undefined
        ) {
          worker.capturePauseEpoch++;
          worker.endpointProbedThisPause = false;
          worker.dynamicEndSilenceMs = undefined;
        }
        worker.silenceSamples = 0;
      } else {
        worker.silenceSamples += samples.length;
      }
    }

    const gate = this.options.speakerGate;
    if (
      worker.speechStarted
      && speech
      && gate
      && !worker.liveCheckInFlight
      && gate.isActive(worker.channel, worker.target)
      && !gate.isBypassed?.(worker.channel.id, worker.target.id)
      && worker.utteranceSamples >= msToSamples(1_600)
      && worker.utteranceSamples - worker.lastLiveCheckSamples >= msToSamples(800)
    ) {
      worker.liveCheckInFlight = true;
      worker.lastLiveCheckSamples = worker.utteranceSamples;
      const checkEpoch = worker.captureEpoch;
      const checkSamples = worker.sawOwnerInLiveCapture
        ? concatTrailingSamples(worker.audioChunks, msToSamples(1_100))
        : concatFloat32Arrays(worker.audioChunks);
      void this.runLiveCaptureCheck(worker, spotter, gate, checkEpoch, checkSamples);
    }

    const activeSpeechSamples = Math.max(0, worker.utteranceSamples - worker.silenceSamples);
    const activeNoiseDoa = this.getActiveInterferenceDoa(worker);
    const hasActiveInterference = activeNoiseDoa !== undefined;
    const audioGate = this.options.audioDecisionGate;
    const localTurnReady = Boolean(this.turnDetector?.isEnabled() && this.turnDetector.isModelReady());
    const preferFastLocal = this.options.preferFastLocalForTarget?.(worker.channel.id, worker.target.id) ?? false;
    const gateBypassed = gate?.isBypassed?.(worker.channel.id, worker.target.id) ?? false;
    const canProbeTurn =
      worker.speechStarted
      && !speech
      && !preferFastLocal
      && !gateBypassed
      && !worker.endpointProbeInFlight
      && !worker.endpointProbedThisPause
      && worker.endpointProbesUsed < MAX_ENDPOINT_PROBES_PER_UTTERANCE
      && worker.currentEndSilenceMs > 350
      && activeSpeechSamples >= msToSamples(250);

    let baseEndSilenceMs: number;
    if (worker.currentEndSilenceMs < DEFAULT_END_SILENCE_MS || preferFastLocal) {
      baseEndSilenceMs = worker.currentEndSilenceMs;
    } else if (hasActiveInterference) {
      // TV interference active: keep silence window compact so TV dialogue cannot hijack the tail,
      // while granting a tiny cushion (+100ms) for brief (<1.2s) phrases to reduce mid-clause chops.
      const tvCapMs = activeSpeechSamples < msToSamples(1_200) ? 850 : 750;
      baseEndSilenceMs = Math.min(worker.currentEndSilenceMs, tvCapMs);
    } else if (activeSpeechSamples < msToSamples(SHORT_UTTERANCE_SPEECH_MS)) {
      baseEndSilenceMs = Math.max(worker.currentEndSilenceMs, DEFAULT_SHORT_UTTERANCE_END_SILENCE_MS);
    } else {
      baseEndSilenceMs = worker.currentEndSilenceMs;
    }

    const localTurnTriggerMs = hasActiveInterference
      ? Math.min(this.localTurnProbeSilenceMs, 200)
      : this.localTurnProbeSilenceMs;
    if (canProbeTurn && localTurnReady && worker.silenceSamples >= msToSamples(localTurnTriggerMs)) {
      worker.endpointProbeInFlight = true;
      worker.endpointProbedThisPause = true;
      worker.endpointProbesUsed++;
      const checkEpoch = worker.captureEpoch;
      const pauseEpoch = worker.capturePauseEpoch;
      const trimSilence = Math.max(0, worker.silenceSamples - msToSamples(120));
      const rawTail = concatTrailingSamples(worker.audioChunks, msToSamples(8_000) + trimSilence);
      let probeAudio = trimSilence > 0 && rawTail.length > trimSilence
        ? rawTail.subarray(0, rawTail.length - trimSilence)
        : rawTail;
      if (hasActiveInterference && worker.captureMultiMics.length >= 2) {
        const ownerDoa = worker.activeWakeDoa ?? this.getRecentOwnerDoa(worker);
        if (ownerDoa !== undefined && this.azimuthDiffDeg(ownerDoa, activeNoiseDoa) >= 45) {
          const multiTail = concatTrailingMultiArrays(
            worker.captureMultiMics,
            worker.captureMultiRef,
            msToSamples(4_000) + trimSilence,
          );
          if (multiTail && multiTail.mics.length >= 2 && multiTail.mics[0]!.length > trimSilence) {
            const endLen = multiTail.mics[0]!.length - trimSilence;
            const slicedMics = multiTail.mics.map((m) => m.subarray(0, endLen));
            const slicedRef = multiTail.ref && multiTail.ref.length >= endLen
              ? multiTail.ref.subarray(0, endLen)
              : undefined;
            const nulled = processMultiChannelUtterance(slicedMics, slicedRef, SAMPLE_RATE, {
              steerAzimuthDeg: ownerDoa,
              nullAzimuthDeg: activeNoiseDoa,
            });
            if (nulled.samples.length >= msToSamples(250)) {
              probeAudio = nulled.samples;
            }
          }
        }
      }
      void this.runLocalTurnEndpointProbe(
        worker,
        spotter,
        checkEpoch,
        pauseEpoch,
        probeAudio,
        activeSpeechSamples,
        hasActiveInterference,
        baseEndSilenceMs,
      );
    } else if (
      canProbeTurn
      && this.enableCloudEndpointProbe
      && audioGate?.isEnabled()
      && worker.silenceSamples >= msToSamples(this.endpointProbeSilenceMs)
    ) {
      worker.endpointProbeInFlight = true;
      worker.endpointProbedThisPause = true;
      worker.endpointProbesUsed++;
      const checkEpoch = worker.captureEpoch;
      const pauseEpoch = worker.capturePauseEpoch;
      const trimSilence = Math.max(0, worker.silenceSamples - msToSamples(120));
      const rawTail = concatTrailingSamples(worker.audioChunks, msToSamples(5_000) + trimSilence);
      const probeAudio = trimSilence > 0 && rawTail.length > trimSilence
        ? rawTail.subarray(0, rawTail.length - trimSilence)
        : rawTail;
      const silenceSoFarMs = Math.round((worker.silenceSamples / SAMPLE_RATE) * 1000);
      void this.runCaptureEndpointProbe(
        worker,
        spotter,
        checkEpoch,
        pauseEpoch,
        probeAudio,
        activeSpeechSamples,
        silenceSoFarMs,
      );
    }

    const resolvedEndSilenceMs = worker.dynamicEndSilenceMs ?? baseEndSilenceMs;
    const effectiveEndSilenceMs = worker.endpointProbeInFlight
      ? Math.max(
          resolvedEndSilenceMs,
          localTurnReady
            ? (hasActiveInterference ? 750 : localTurnTriggerMs + 680)
            : this.endpointProbeSilenceMs + 700,
        )
      : resolvedEndSilenceMs;

    if (
      worker.silenceSamples >= msToSamples(effectiveEndSilenceMs)
      || worker.utteranceSamples >= msToSamples(worker.currentMaxUtteranceMs)
    ) {
      this.finishCaptureAndTranscribe(worker, spotter, false);
    }
  }

  private async runLocalTurnEndpointProbe(
    worker: ActiveWorker,
    spotter: XiaoaiKwsSpotter,
    checkEpoch: number,
    pauseEpoch: number,
    probeAudio: Float32Array,
    activeSpeechSamples: number,
    hasActiveInterference: boolean,
    baseEndSilenceMs: number,
  ): Promise<void> {
    const detector = this.turnDetector;
    if (!detector?.isEnabled()) {
      worker.endpointProbeInFlight = false;
      return;
    }
    try {
      const res = await detector.predict(probeAudio, SAMPLE_RATE);
      if (
        this.closed
        || worker.stopped
        || worker.mode !== 'capturing'
        || worker.captureEpoch !== checkEpoch
        || worker.capturePauseEpoch !== pauseEpoch
      ) {
        return;
      }
      if (res.source !== 'smart-turn-v3') {
        return;
      }
      let action: 'early_end' | 'extend' | 'default' = 'default';
      if (hasActiveInterference) {
        // TV mode: protect short phrases (<1.4s) from premature chopping; only early_end high-confidence
        // completed longer commands (>=1.4s, prob>=0.90) with a 600ms floor. For unmistakably unfinished
        // mid-sentence hesitations (prob<=0.12), allow a bounded grace extension (1150ms) without letting
        // ambiguous TV audio (e.g. prob=0.25) stretch the tail.
        if (res.probability >= 0.90 && activeSpeechSamples >= msToSamples(1_400)) {
          action = 'early_end';
        } else if (res.probability <= 0.12) {
          action = 'extend';
        }
      } else if (res.probability <= 0.40) {
        // Quiet mode: extend-only (never prematurely chop multi-clause long commands before 900/1150ms).
        action = 'extend';
      }
      console.log(
        `[xiaoai-turn] ${worker.channel.id}/${worker.target.id}: prob=${res.probability.toFixed(2)} ms=${res.latencyMs} tv=${hasActiveInterference ? 1 : 0} action=${action}`,
      );
      if (action === 'early_end') {
        const tvEarlyMs = Math.min(baseEndSilenceMs, 600);
        worker.dynamicEndSilenceMs = tvEarlyMs;
        if (worker.silenceSamples >= msToSamples(tvEarlyMs)) {
          this.finishCaptureAndTranscribe(worker, spotter, false);
        }
        return;
      }
      if (action === 'extend') {
        const extendCapMs = hasActiveInterference
          ? Math.min(this.localTurnExtendSilenceMs, 1_150)
          : this.localTurnExtendSilenceMs;
        worker.dynamicEndSilenceMs = Math.max(baseEndSilenceMs, extendCapMs);
        return;
      }
      if (worker.silenceSamples >= msToSamples(baseEndSilenceMs)) {
        this.finishCaptureAndTranscribe(worker, spotter, false);
      }
    } catch (error) {
      this.options.onError?.(worker.channel.id, error);
    } finally {
      if (worker.captureEpoch === checkEpoch) {
        worker.endpointProbeInFlight = false;
      }
    }
  }

  private async runCaptureEndpointProbe(
    worker: ActiveWorker,
    spotter: XiaoaiKwsSpotter,
    checkEpoch: number,
    pauseEpoch: number,
    probeAudio: Float32Array,
    speechOnlySamples: number,
    silenceSoFarMs: number,
  ): Promise<void> {
    const audioGate = this.options.audioDecisionGate;
    if (!audioGate?.isEnabled()) {
      worker.endpointProbeInFlight = false;
      return;
    }
    try {
      const spkGate = this.options.speakerGate;
      let probeSpeaker = worker.activeWakeSpeaker;
      if (
        worker.isFollowUpCapture
        && spkGate
        && spkGate.isActive(worker.channel, worker.target)
        && !spkGate.isBypassed?.(worker.channel.id, worker.target.id)
        && !worker.sawOwnerInLiveCapture
      ) {
        if (probeAudio.length < msToSamples(350)) {
          return;
        }
        const spkParams = {
          channel: worker.channel,
          target: worker.target,
          keyword: worker.activeKeyword,
          samples: probeAudio,
          sampleRate: SAMPLE_RATE,
        };
        const spkCheck = await (spkGate.verifyUtteranceAsync
          ? spkGate.verifyUtteranceAsync(spkParams)
          : Promise.resolve().then(() => spkGate.verifyUtterance(spkParams)));
        if (
          this.closed
          || worker.stopped
          || worker.mode !== 'capturing'
          || worker.captureEpoch !== checkEpoch
          || worker.capturePauseEpoch !== pauseEpoch
        ) {
          return;
        }
        if (!spkCheck.matched) {
          return;
        }
        worker.sawOwnerInLiveCapture = true;
        probeSpeaker = spkCheck.speaker ?? probeSpeaker;
      }

      const recentTurns = (() => {
        try {
          return this.options.getRecentTurns?.();
        } catch {
          return undefined;
        }
      })();
      const verdict = await audioGate.evaluate({
        stage: 'endpoint_probe',
        mode: worker.isFollowUpCapture ? 'follow_up' : 'explicit_wake',
        samples: probeAudio,
        sampleRate: SAMPLE_RATE,
        silenceSoFarMs,
        recentTurns,
        speaker: probeSpeaker,
      });
      if (
        this.closed
        || worker.stopped
        || worker.mode !== 'capturing'
        || worker.captureEpoch !== checkEpoch
        || worker.capturePauseEpoch !== pauseEpoch
      ) {
        return;
      }
      console.log(`[xiaoai-audio-decision] ${worker.channel.id}/${worker.target.id}: ${verdict.summary}`);
      if (isGeminiDecisionSource(verdict.result.source)) {
        worker.lastAudioDecisionVerdict = verdict;
        worker.lastAudioDecisionSpeechSamples = speechOnlySamples;
      }

      if (worker.isFollowUpCapture && verdict.shouldReject) {
        const remaining = worker.captureDeadlineAt - Date.now();
        const savedMeta: CaptureMeta = {
          keyword: worker.activeKeyword,
          isFollowUp: true,
          deadlineAt: worker.captureDeadlineAt,
          endSilenceMs: worker.currentEndSilenceMs,
          maxUtteranceMs: worker.currentMaxUtteranceMs,
        };
        if (this.rearmRemainingCaptureWindow(worker, spotter, remaining, savedMeta)) {
          return;
        }
        const keyword = worker.activeKeyword;
        worker.captureEpoch++;
        this.resetWorkerCapture(worker, spotter);
        this.cancelSpeakerLed(worker, keyword, 'audio_gate_rejected', undefined, false);
        return;
      }

      if (verdict.endpointAction === 'early_end') {
        this.finishCaptureAndTranscribe(worker, spotter, false);
        return;
      }

      if (verdict.endpointAction === 'extend') {
        worker.dynamicEndSilenceMs = Math.max(worker.currentEndSilenceMs, this.endpointExtendSilenceMs);
      }
    } catch (error) {
      this.options.onError?.(worker.channel.id, error);
    } finally {
      if (worker.captureEpoch === checkEpoch) {
        worker.endpointProbeInFlight = false;
      }
    }
  }

  private async runLiveCaptureCheck(
    worker: ActiveWorker,
    spotter: XiaoaiKwsSpotter,
    gate: XiaoaiKwsSpeakerGate,
    checkEpoch: number,
    checkSamples: Float32Array,
  ): Promise<void> {
    try {
      const wakeVerified = !worker.isFollowUpCapture && Boolean(worker.activeWakeSpeaker);
      const gateParams = {
        channel: worker.channel,
        target: worker.target,
        keyword: worker.activeKeyword,
        samples: checkSamples,
        sampleRate: SAMPLE_RATE,
        ...(wakeVerified ? { wakeVerified: true } : {}),
      };
      const liveCheck = await (gate.verifyUtteranceAsync
        ? gate.verifyUtteranceAsync(gateParams)
        : Promise.resolve().then(() => gate.verifyUtterance(gateParams)));
      if (this.closed || worker.stopped || worker.mode !== 'capturing' || worker.captureEpoch !== checkEpoch) {
        return;
      }
      if (liveCheck.matched) {
        worker.sawOwnerInLiveCapture = true;
        worker.liveNonOwnerStreak = liveCheck.trimmed ? 1 : 0;
        return;
      }
      if (!worker.sawOwnerInLiveCapture) {
        worker.liveNonOwnerStreak++;
        if (worker.isFollowUpCapture && worker.liveNonOwnerStreak >= 1) {
          const remaining = worker.captureDeadlineAt - Date.now();
          const savedMeta: CaptureMeta = {
            isFollowUp: worker.isFollowUpCapture,
            deadlineAt: worker.captureDeadlineAt,
            endSilenceMs: worker.currentEndSilenceMs,
            maxUtteranceMs: worker.currentMaxUtteranceMs,
          };
          if (this.rearmRemainingCaptureWindow(worker, spotter, remaining, savedMeta)) {
            return;
          }
          const keyword = worker.activeKeyword;
          worker.captureEpoch++;
          this.resetWorkerCapture(worker, spotter);
          this.cancelSpeakerLed(worker, keyword, 'speaker_rejected');
          return;
        }
        return;
      }
      const tailRms = computeRms(checkSamples);
      const activeTailSpeech = worker.captureMaxRms <= 0 || tailRms >= Math.max(0.0005, worker.captureMaxRms * 0.18);
      if (activeTailSpeech && liveCheck.score < Math.max(0.24, liveCheck.threshold - 0.14)) {
        worker.liveNonOwnerStreak++;
      }
      const tailCutStreak = this.getActiveInterferenceDoa(worker) !== undefined ? 2 : 3;
      if (worker.liveNonOwnerStreak >= tailCutStreak) {
        console.log(
          `[xiaoai-kws] ${worker.channel.id}/${worker.target.id}: continuous non-member audio after member speech, endpointing early`,
        );
        this.finishCaptureAndTranscribe(worker, spotter, true);
      }
    } catch (error) {
      this.options.onError?.(worker.channel.id, error);
    } finally {
      if (worker.captureEpoch === checkEpoch) {
        worker.liveCheckInFlight = false;
      }
    }
  }

  private finishCaptureAndTranscribe(
    worker: ActiveWorker,
    spotter: XiaoaiKwsSpotter,
    forceEndCapture: boolean,
  ): void {
    if (this.closed || worker.stopped || worker.mode !== 'capturing') return;
    const keyword = worker.activeKeyword;
    const maxRms = worker.captureMaxRms;
    const savedMeta: CaptureMeta = {
      keyword,
      isFollowUp: worker.isFollowUpCapture,
      deadlineAt: worker.captureDeadlineAt,
      endSilenceMs: worker.currentEndSilenceMs,
      maxUtteranceMs: worker.currentMaxUtteranceMs,
      silentWake: worker.activeWakeSilent && !worker.isFollowUpCapture,
      noiseRearmCount: worker.noiseRearmCount,
      ...(worker.activeWakeSpeaker ? { wakeSpeaker: worker.activeWakeSpeaker } : {}),
      ...(worker.activeWakeDoa !== undefined ? { wakeDoa: worker.activeWakeDoa } : {}),
      ...(worker.lastAudioDecisionVerdict
        ? {
            audioDecisionVerdict: worker.lastAudioDecisionVerdict,
            audioDecisionSpeechSamples: worker.lastAudioDecisionSpeechSamples,
          }
        : {}),
      speechOnlySamples: Math.max(0, worker.utteranceSamples - worker.silenceSamples),
    };
    const rawCaptured = concatFloat32Arrays(worker.audioChunks);
    const excessSilence = forceEndCapture ? 0 : Math.max(0, worker.silenceSamples - msToSamples(180));
    const keepLength = rawCaptured.length - excessSilence;
    const trimTrailing = excessSilence > 0 && keepLength >= msToSamples(280) ? excessSilence : 0;
    const captured = trimTrailing > 0
      ? rawCaptured.subarray(0, rawCaptured.length - trimTrailing)
      : rawCaptured;
    const multiAudio = concatMultiArrays(worker.captureMultiMics, worker.captureMultiRef, trimTrailing);
    const liveSession = worker.liveAsrSession;
    const liveSamples = worker.liveAsrSampleCount;
    const maxRefRms = worker.captureMaxRefRms;
    const isMultiChannel = worker.resolvedChannels >= 6;
    worker.liveAsrSession = undefined;
    worker.liveAsrSampleCount = 0;

    const lowGainEmpty = this.isHardwareLowGainStream(worker) && maxRms > 0 && maxRms < 0.00045;
    const preferFastLocal = this.options.preferFastLocalForTarget?.(worker.channel.id, worker.target.id) ?? false;
    let liveResultPromise: Promise<LiveAsrResult | undefined> | undefined;
    if (!lowGainEmpty && !preferFastLocal && liveSession && liveSamples > 0 && liveSession.isUsable()) {
      liveResultPromise = liveSession
        .finish({ timeoutMs: DEFAULT_GEMINI_LIVE_FINISH_TIMEOUT_MS })
        .catch(() => undefined);
    } else {
      liveSession?.abort();
    }

    worker.lastWakeAt = Date.now();
    worker.captureEpoch++;
    this.resetWorkerCapture(worker, spotter);
    void this.transcribeAndEmit(
      worker,
      keyword,
      captured,
      maxRms,
      savedMeta,
      multiAudio,
      liveResultPromise,
      isMultiChannel ? maxRefRms : undefined,
    );
  }

  private async transcribeAndEmit(
    worker: ActiveWorker,
    keyword: string,
    samples: Float32Array,
    maxRms = 0,
    captureMeta?: CaptureMeta,
    multiAudio?: { mics: Float32Array[]; ref?: Float32Array },
    liveResultPromise?: Promise<LiveAsrResult | undefined>,
    maxRefRms?: number,
  ): Promise<void> {
    worker.transcribingCount++;
    try {
      if (this.closed || worker.stopped) return;
      if (this.isHardwareLowGainStream(worker) && maxRms > 0 && maxRms < 0.00045) {
        this.cancelSpeakerLed(worker, keyword, 'empty');
        return;
      }

      let audioForAsr = samples;
      let frontendMeta: { azimuthDeg: number; aecApplied: boolean; echoReductionDb: number } | undefined;
      let proactiveNulledCand: { samples: Float32Array; azimuthDeg: number; noiseDoa: number } | undefined;
      const activeNoiseDoa = this.getActiveInterferenceDoa(worker);
      if (multiAudio && multiAudio.mics.length >= 2 && multiAudio.mics[0]?.length === samples.length) {
        const processed = processMultiChannelUtterance(multiAudio.mics, multiAudio.ref, SAMPLE_RATE);
        audioForAsr = processed.samples;
        frontendMeta = {
          azimuthDeg: processed.azimuthDeg,
          aecApplied: processed.aecApplied,
          echoReductionDb: processed.echoReductionDb,
        };
        const preferredOwnerDoa = captureMeta?.wakeDoa ?? this.getRecentOwnerDoa(worker);
        if (
          activeNoiseDoa !== undefined
          && preferredOwnerDoa !== undefined
          && this.azimuthDiffDeg(preferredOwnerDoa, activeNoiseDoa) >= 45
        ) {
          const nulled = processMultiChannelUtterance(multiAudio.mics, multiAudio.ref, SAMPLE_RATE, {
            steerAzimuthDeg: preferredOwnerDoa,
            nullAzimuthDeg: activeNoiseDoa,
          });
          proactiveNulledCand = {
            samples: nulled.samples,
            azimuthDeg: nulled.azimuthDeg,
            noiseDoa: activeNoiseDoa,
          };
        }
      }
      const refLog = maxRefRms !== undefined ? ` refRms=${maxRefRms.toFixed(4)}` : '';
      const buildFrontendLog = () => (frontendMeta
        ? ` doa=${frontendMeta.azimuthDeg}°${frontendMeta.aecApplied ? ` aec=-${frontendMeta.echoReductionDb.toFixed(1)}dB` : ''}${refLog}`
        : refLog);

      let matchedSpeaker: XiaoaiMatchedSpeaker | undefined;
      let speakerTrimmed = false;
      let preDenoisedForAsr: Float32Array | undefined;
      let usedDenoisedSamples = false;
      let usedSpatialRescue = false;
      const gate = this.options.speakerGate;
      const gateBypassed = gate?.isBypassed?.(worker.channel.id, worker.target.id) ?? false;
      if (gate && !gateBypassed && gate.isActive(worker.channel, worker.target)) {
        const wakeVerified = Boolean(!captureMeta?.isFollowUp && captureMeta?.wakeSpeaker);
        const runUtteranceGate = async (candidate: Float32Array) => {
          const gateParams = {
            channel: worker.channel,
            target: worker.target,
            keyword,
            samples: candidate,
            sampleRate: SAMPLE_RATE,
            ...(wakeVerified ? { wakeVerified: true } : {}),
          };
          return gate.verifyUtteranceAsync
            ? await gate.verifyUtteranceAsync(gateParams)
            : gate.verifyUtterance(gateParams);
        };
        let verdict = await runUtteranceGate(audioForAsr);
        if (this.closed || worker.stopped) return;
        if (proactiveNulledCand && frontendMeta) {
          const nulledVerdict = await runUtteranceGate(proactiveNulledCand.samples);
          if (this.closed || worker.stopped) return;
          const primaryNearNoise = this.azimuthDiffDeg(frontendMeta.azimuthDeg, proactiveNulledCand.noiseDoa) <= 40;
          const betterScore = nulledVerdict.matched
            && (!verdict.matched
              || nulledVerdict.score >= verdict.score + 0.02
              || (primaryNearNoise && nulledVerdict.score >= verdict.score - 0.02));
          if (betterScore) {
            console.log(
              `[xiaoai-kws] ${worker.channel.id}/${worker.target.id}: proactive TV spatial null applied (doa=${frontendMeta.azimuthDeg}° -> ${proactiveNulledCand.azimuthDeg}°, null=${Math.round(proactiveNulledCand.noiseDoa)}°, spk=${verdict.score.toFixed(3)} -> ${nulledVerdict.score.toFixed(3)})`,
            );
            verdict = nulledVerdict;
            audioForAsr = proactiveNulledCand.samples;
            frontendMeta = { ...frontendMeta, azimuthDeg: proactiveNulledCand.azimuthDeg };
            usedSpatialRescue = true;
          }
        }
        if (
          !verdict.matched
          && multiAudio
          && multiAudio.mics.length >= 2
          && multiAudio.mics[0]?.length === samples.length
          && frontendMeta
        ) {
          const primaryDoa = frontendMeta.azimuthDeg;
          const preferredDoa = captureMeta?.wakeDoa ?? this.getRecentOwnerDoa(worker);
          const candidateOpts = [
            ...(preferredDoa !== undefined && this.azimuthDiffDeg(preferredDoa, primaryDoa) >= 45
              ? [{ steerAzimuthDeg: preferredDoa, nullAzimuthDeg: primaryDoa }]
              : []),
            { excludeAzimuthDeg: primaryDoa, excludeMinSepDeg: 60, nullAzimuthDeg: primaryDoa },
          ];
          for (const opts of candidateOpts) {
            const cand = processMultiChannelUtterance(multiAudio.mics, multiAudio.ref, SAMPLE_RATE, opts);
            const candVerdict = await runUtteranceGate(cand.samples);
            if (this.closed || worker.stopped) return;
            if (candVerdict.matched && candVerdict.score > verdict.score) {
              console.log(
                `[xiaoai-kws] ${worker.channel.id}/${worker.target.id}: speaker gate rescued by spatial null (doa=${primaryDoa}° -> ${cand.azimuthDeg}°, ${verdict.score.toFixed(3)} -> ${candVerdict.score.toFixed(3)})`,
              );
              verdict = candVerdict;
              audioForAsr = cand.samples;
              frontendMeta = { ...frontendMeta, azimuthDeg: cand.azimuthDeg };
              usedSpatialRescue = true;
              break;
            }
          }
        }
        if (!verdict.matched) {
          const rescued = await this.tryRescueAudioWithDenoiser(
            audioForAsr,
            verdict.score,
            () => !this.closed && !worker.stopped,
            runUtteranceGate,
          );
          if (this.closed || worker.stopped) return;
          if (rescued) {
            preDenoisedForAsr = rescued.denoised;
            if (rescued.verdict.matched && rescued.verdict.score > verdict.score) {
              console.log(
                `[xiaoai-kws] ${worker.channel.id}/${worker.target.id}: speaker gate rescued by denoiser (${verdict.score.toFixed(3)} -> ${rescued.verdict.score.toFixed(3)})`,
              );
              verdict = rescued.verdict;
              usedDenoisedSamples = true;
            }
          }
        }
        if (!verdict.matched) {
          if (
            audioForAsr.length >= msToSamples(450)
            && audioForAsr.length <= msToSamples(1_800)
            && verdict.score >= 0.20
            && gate.verifyWake
          ) {
            const wakeFallback = gate.verifyWake({
              channel: worker.channel,
              target: worker.target,
              keyword: '星期五',
              samples: audioForAsr,
              sampleRate: SAMPLE_RATE,
            });
            if (wakeFallback.matched && wakeFallback.speaker) {
              const recognizer = await this.ensureRecognizer();
              const probeRaw = recognizer ? await recognizer.transcribe(audioForAsr, SAMPLE_RATE, { localOnly: true }) : '';
              const reWake = extractLeadingXiaoaiWakeKeyword(probeRaw);
              if (reWake && !reWake.remainder && !this.closed && !worker.stopped) {
                this.retriggerBareWake(worker, this.spotter, reWake.keyword, wakeFallback.speaker);
                return;
              }
            }
          }
          console.log(
            `[xiaoai-kws] ${worker.channel.id}/${worker.target.id}: utterance rejected by speaker gate (wake="${keyword}", score=${verdict.score.toFixed(3)} < ${verdict.threshold.toFixed(3)}, dur=${(audioForAsr.length / SAMPLE_RATE).toFixed(2)}s maxRms=${maxRms.toFixed(5)}${buildFrontendLog()})`,
          );
          if (
            captureMeta?.isFollowUp
            && !this.closed
            && !worker.stopped
            && worker.mode === 'kws'
            && worker.kwsStream
          ) {
            const remaining = captureMeta.deadlineAt - Date.now();
            if (this.rearmRemainingCaptureWindow(worker, this.spotter, remaining, captureMeta)) {
              return;
            }
          }
          if (
            captureMeta
            && !captureMeta.isFollowUp
            && !captureMeta.silentWake
            && (captureMeta.noiseRearmCount ?? 0) < 2
            && verdict.score < 0.15
            && audioForAsr.length <= msToSamples(1_600)
            && !this.closed
            && !worker.stopped
            && worker.mode === 'kws'
            && worker.kwsStream
          ) {
            const remaining = Math.min(this.maxWaitSpeechMs, Math.max(2_500, captureMeta.deadlineAt - Date.now()));
            if (this.rearmRemainingCaptureWindow(worker, this.spotter, remaining, captureMeta)) {
              return;
            }
          }
          if (
            captureMeta?.silentWake
            && captureMeta.wakeSpeaker
            && captureMeta.wakeSpeaker.score >= 0.32
            && (maxRefRms ?? 0) < 0.002
            && verdict.score > 0.05
            && !this.closed
            && !worker.stopped
            && worker.mode === 'kws'
          ) {
            this.retriggerBareWake(worker, this.spotter, keyword, captureMeta.wakeSpeaker);
            return;
          }
          this.cancelSpeakerLed(worker, keyword, 'speaker_rejected');
          return;
        }
        matchedSpeaker = verdict.speaker;
        if (frontendMeta) {
          this.recordOwnerDoa(worker, frontendMeta.azimuthDeg, verdict.score);
        }
        if (verdict.samples && verdict.samples.length > 0 && (verdict.trimmed || !usedDenoisedSamples)) {
          audioForAsr = verdict.samples;
          if (verdict.trimmed) {
            speakerTrimmed = true;
            console.log(
              `[xiaoai-kws] ${worker.channel.id}/${worker.target.id}: trimmed trailing non-member audio ${(samples.length / SAMPLE_RATE).toFixed(2)}s -> ${(audioForAsr.length / SAMPLE_RATE).toFixed(2)}s`,
            );
          }
        }
      }

      this.notifySpeakerTranscribing(worker, keyword);
      try {
        const preferFastLocal = this.options.preferFastLocalForTarget?.(worker.channel.id, worker.target.id) ?? false;
        const audioGate = this.options.audioDecisionGate;
        let cachedFollowUpVerdict: VoiceAudioGateVerdict | undefined;
        let followUpGatePromise: Promise<VoiceAudioGateVerdict | undefined> | undefined;
        if (
          captureMeta?.isFollowUp
          && !preferFastLocal
          && !gateBypassed
          && audioGate?.isEnabled()
        ) {
          const cached = captureMeta.audioDecisionVerdict;
          const speechLen = captureMeta.speechOnlySamples ?? audioForAsr.length;
          const cachedLen = captureMeta.audioDecisionSpeechSamples ?? 0;
          if (
            cached
            && isGeminiDecisionSource(cached.result.source)
            && Math.abs(speechLen - cachedLen) <= msToSamples(350)
          ) {
            cachedFollowUpVerdict = cached;
          } else {
            const recentTurns = (() => {
              try {
                return this.options.getRecentTurns?.();
              } catch {
                return undefined;
              }
            })();
            followUpGatePromise = audioGate.evaluate({
              stage: 'followup_gate',
              mode: 'follow_up',
              samples: audioForAsr,
              sampleRate: SAMPLE_RATE,
              recentTurns,
              speaker: matchedSpeaker,
            }).catch(() => undefined);
          }
        }
        let rawText = '';
        if (liveResultPromise && !speakerTrimmed && !usedSpatialRescue && !preferFastLocal) {
          const liveRes = await liveResultPromise;
          if (this.closed || worker.stopped) return;
          if (liveRes?.text) {
            const liveClean = cleanXiaoaiAsrUtterance(liveRes.text);
            const liveReWake = !gateBypassed ? extractLeadingXiaoaiWakeKeyword(liveRes.text) : undefined;
            if (liveClean || (liveReWake && !liveReWake.remainder)) {
              rawText = liveRes.text;
              const liveDurSec = (audioForAsr.length / SAMPLE_RATE).toFixed(2);
              const liveModel = resolveEnv('FRIDAY_ASR_LIVE_MODEL')?.trim() || DEFAULT_GEMINI_LIVE_TRANSCRIBE_MODEL;
              console.log(
                `[xiaoai-asr] engine=${liveModel} dur=${liveDurSec}s ms=${liveRes.latencyMs}${liveRes.interimFallback ? ' interim=1' : ''}`,
              );
            }
          }
          if (!rawText) {
            console.log(
              `[xiaoai-asr-live] fallback to batch (reason=${liveRes?.text ? 'empty_clean' : 'no_result'})`,
            );
          }
        }
        if (!rawText) {
          const recognizer = await this.ensureRecognizer();
          if (this.closed || worker.stopped) return;
          if (!recognizer) {
            this.cancelSpeakerLed(worker, keyword, 'error');
            return;
          }
          const asrSamples = !speakerTrimmed && preDenoisedForAsr
            ? preDenoisedForAsr
            : (usedDenoisedSamples && speakerTrimmed
              ? audioForAsr
              : (this.denoiserManager
                ? await this.denoiserManager.denoiseAsync(audioForAsr, SAMPLE_RATE)
                : audioForAsr));
          if (this.closed || worker.stopped) return;
          rawText = preferFastLocal
            ? await recognizer.transcribe(asrSamples, SAMPLE_RATE, { preferFastLocal: true })
            : await recognizer.transcribe(asrSamples, SAMPLE_RATE);
        }
        const explicitWake = keyword !== '连续对话' || hasLeadingXiaoaiWakeWord(rawText);
        const cleanText = cleanXiaoaiAsrUtterance(rawText);
        const durationSec = (audioForAsr.length / SAMPLE_RATE).toFixed(2);
        const spkLog = matchedSpeaker ? ` spk=${matchedSpeaker.score.toFixed(2)}` : '';
        console.log(
          `[xiaoai-kws] ${worker.channel.id}/${worker.target.id}: wake="${keyword}" dur=${durationSec}s maxRms=${maxRms.toFixed(5)}${buildFrontendLog()}${spkLog} raw=${JSON.stringify(rawText)} clean=${JSON.stringify(cleanText)}`,
        );
        if (this.closed || worker.stopped) return;
        if (!cleanText) {
          const reWake = !gateBypassed ? extractLeadingXiaoaiWakeKeyword(rawText) : undefined;
          if (reWake && !reWake.remainder) {
            this.retriggerBareWake(worker, this.spotter, reWake.keyword, matchedSpeaker);
            return;
          }
          if (
            captureMeta?.silentWake
            && (maxRefRms ?? 0) < 0.002
            && !this.closed
            && !worker.stopped
            && worker.mode === 'kws'
          ) {
            this.retriggerBareWake(worker, this.spotter, keyword, captureMeta.wakeSpeaker ?? matchedSpeaker);
            return;
          }
          this.cancelSpeakerLed(worker, keyword, 'empty', rawText, explicitWake);
          return;
        }
        if (maxRms > 0) {
          worker.lastSpeechRms = maxRms;
        }
        const bypassCancel = this.options.shouldBypassFollowUpCancel?.(
          worker.channel.id,
          worker.target.id,
          cleanText,
        ) ?? false;
        if (!bypassCancel && isXiaoaiFollowUpCancel(cleanText)) {
          console.log(
            `[xiaoai-kws] ${worker.channel.id}/${worker.target.id}: dismissed (${JSON.stringify(cleanText)})`,
          );
          this.cancelSpeakerLed(worker, keyword, 'cancel', cleanText);
          return;
        }
        if (
          captureMeta?.isFollowUp
          && !explicitWake
          && !isXiaoaiSilenceCommand(cleanText)
          && (cachedFollowUpVerdict || followUpGatePromise)
        ) {
          const gateVerdict = cachedFollowUpVerdict ?? (await followUpGatePromise);
          if (this.closed || worker.stopped) return;
          if (gateVerdict && !cachedFollowUpVerdict) {
            console.log(`[xiaoai-audio-decision] ${worker.channel.id}/${worker.target.id}: ${gateVerdict.summary}`);
          }
          if (gateVerdict?.shouldDismiss && !bypassCancel && cleanText.length <= 16) {
            console.log(
              `[xiaoai-kws] ${worker.channel.id}/${worker.target.id}: dismissed by audio decision (${JSON.stringify(cleanText)})`,
            );
            this.cancelSpeakerLed(worker, keyword, 'cancel', cleanText, false);
            return;
          }
          if (gateVerdict?.shouldReject) {
            if (worker.mode === 'kws' && worker.kwsStream) {
              const remaining = captureMeta.deadlineAt - Date.now();
              if (this.rearmRemainingCaptureWindow(worker, this.spotter, remaining, captureMeta)) {
                return;
              }
            }
            this.cancelSpeakerLed(worker, keyword, 'audio_gate_rejected', cleanText, false);
            return;
          }
        }
        if (this.options.onUtterance) {
          await this.options.onUtterance({
            channel: worker.channel,
            target: worker.target,
            keyword,
            text: cleanText,
            explicitWake,
            ...(matchedSpeaker ? { speaker: matchedSpeaker } : {}),
            ...(gateBypassed ? { samples: audioForAsr, sampleRate: SAMPLE_RATE } : {}),
          });
        }
      } catch (error) {
        this.options.onError?.(worker.channel.id, error);
        this.cancelSpeakerLed(worker, keyword, 'error');
      }
    } catch (error) {
      this.options.onError?.(worker.channel.id, error);
      this.cancelSpeakerLed(worker, keyword, 'error');
    } finally {
      worker.transcribingCount = Math.max(0, worker.transcribingCount - 1);
    }
  }

  private scheduleReconnect(worker: ActiveWorker, spotter: XiaoaiKwsSpotter): void {
    if (this.closed || worker.stopped || worker.reconnectTimer) return;
    const delayMs = Math.min(15_000, 1_500 * (2 ** Math.min(worker.reconnectAttempt, 4)));
    worker.reconnectAttempt++;
    const timer = setTimeout(() => {
      worker.reconnectTimer = undefined;
      this.startWorkerStream(worker, spotter);
    }, delayMs);
    timer.unref();
    worker.reconnectTimer = timer;
  }

  private stopWorker(worker: ActiveWorker): void {
    worker.stopped = true;
    worker.captureEpoch++;
    if (worker.reconnectTimer) {
      clearTimeout(worker.reconnectTimer);
      worker.reconnectTimer = undefined;
    }
    worker.stream?.kill();
    worker.stream = undefined;
    worker.kwsStream = undefined;
    worker.vad?.free?.();
    worker.vad = undefined;
    this.resetWorkerCapture(worker);
  }

  close(): void {
    this.closed = true;
    this.denoiserAbort?.abort();
    this.denoiserAbort = undefined;
    for (const worker of this.workers.values()) {
      this.stopWorker(worker);
    }
    this.workers.clear();
    this.turnDetector?.close?.();
    this.turnDetector = undefined;
    this.spotter?.free?.();
    this.spotter = undefined;
    this.recognizer?.free?.();
    this.recognizer = undefined;
    this.recognizerPromise = undefined;
    this.denoiserManager?.close();
  }
}
