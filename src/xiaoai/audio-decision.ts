import {
  isGeminiDecisionSource,
  resolveVoiceAudioDecisionMode,
  type VoiceAudioDecisionMode,
  type VoiceAudioDecisionStage,
  type VoiceTurnContextItem,
  type VoiceTurnDecisionInput,
  type VoiceTurnDecisionResult,
} from '../decision.js';
import type { XiaoaiMatchedSpeaker } from '../im/types.js';
import { resolveEnv } from '../paths.js';
import { encodeFloat32ToWavBuffer } from './asr-engine.js';
import { normalizeUtteranceSamples } from './audio-frontend.js';

export const DEFAULT_ENDPOINT_PROBE_SILENCE_MS = 240;
export const DEFAULT_ENDPOINT_EXTEND_SILENCE_MS = 2_200;
export const DEFAULT_IDLE_AUDIO_GATE_VERIFY_MS = 750;
export const MAX_ENDPOINT_PROBES_PER_UTTERANCE = 2;

const MAX_PROBE_AUDIO_MS = 5_000;
const MAX_FOLLOWUP_GATE_AUDIO_MS = 2_800;
const MAX_GATE_AUDIO_MS = 1_600;
const MIN_AUDIO_DECISION_MS = 180;

export interface VoiceAudioGateRequest {
  stage: VoiceAudioDecisionStage;
  mode: 'live_call' | 'follow_up' | 'explicit_wake' | 'wake_rescue';
  samples: Float32Array;
  sampleRate: number;
  silenceSoFarMs?: number;
  assistantSpeaking?: boolean;
  assistantSpeakingSnippet?: string;
  asrHint?: string;
  recentTurns?: VoiceTurnContextItem[];
  speaker?: XiaoaiMatchedSpeaker;
  timeoutMs?: number;
}

export type VoiceAudioGateAction = 'pass' | 'reject' | 'dismiss' | 'wake' | 'early_end' | 'extend' | 'default';

export interface VoiceAudioGateVerdict {
  mode: VoiceAudioDecisionMode;
  stage: VoiceAudioDecisionStage;
  result: VoiceTurnDecisionResult;
  shouldReject: boolean;
  shouldDismiss: boolean;
  shouldWake: boolean;
  endpointAction: 'early_end' | 'extend' | 'default';
  wouldAction: VoiceAudioGateAction;
  effectiveAction: VoiceAudioGateAction;
  summary: string;
}

export interface XiaoaiAudioDecisionGate {
  getMode: () => VoiceAudioDecisionMode;
  isEnabled: () => boolean;
  evaluate: (req: VoiceAudioGateRequest) => Promise<VoiceAudioGateVerdict>;
}

export function getConfiguredVoiceAudioDecisionMode(): VoiceAudioDecisionMode {
  return resolveVoiceAudioDecisionMode(resolveEnv('FRIDAY_AUDIO_DECISION_MODE'));
}

function shouldRejectDirectedSpeech(
  stage: VoiceAudioDecisionStage,
  result: VoiceTurnDecisionResult,
): boolean {
  const { directedProbability, directedConfidence, speechIntent, intentConfidence } = result;
  if (speechIntent === 'barge_in_stop' || speechIntent === 'exit_conversation') {
    return false;
  }

  if (stage === 'live_barge_in') {
    if (speechIntent === 'backchannel_or_noise') {
      return directedProbability < 0.48 || (intentConfidence ?? 0) >= 0.65;
    }
    if (speechIntent === 'talking_to_others_or_self') {
      return directedProbability < 0.42;
    }
    return directedProbability < 0.35;
  }

  if (stage === 'live_idle_gate') {
    const conf = intentConfidence ?? directedConfidence ?? 0.7;
    if (speechIntent === 'backchannel_or_noise') {
      return directedProbability < 0.40 && conf >= 0.65;
    }
    if (speechIntent === 'talking_to_others_or_self') {
      return directedProbability < 0.34;
    }
    return directedProbability < 0.28;
  }

  // 'followup_gate' or 'endpoint_probe' (when mode === 'follow_up')
  if (speechIntent === 'backchannel_or_noise') {
    return directedProbability < 0.38;
  }
  if (speechIntent === 'talking_to_others_or_self') {
    return directedProbability < 0.35;
  }
  return directedProbability < 0.30;
}

/**
 * Translate calibrated Gemini Decision 2 probabilities into concrete gate / endpointing actions,
 * strictly enforcing fail-open fallback and shadow-mode dry-run isolation.
 */
export function interpretVoiceTurnDecision(
  mode: VoiceAudioDecisionMode,
  req: Pick<VoiceAudioGateRequest, 'stage' | 'mode'>,
  result: VoiceTurnDecisionResult,
): VoiceAudioGateVerdict {
  const fromModel = isGeminiDecisionSource(result.source);
  let wouldReject = false;
  let wouldDismiss = false;
  let wouldWake = false;
  let wouldEndpoint: 'early_end' | 'extend' | 'default' = 'default';

  if (fromModel) {
    if (req.stage === 'wake_verify') {
      const wakeProb = result.wakeWordProbability ?? 0;
      const wakeConf = result.wakeWordConfidence ?? 0.75;
      wouldWake = wakeProb >= 0.78
        && wakeConf >= 0.65
        && result.directedProbability >= 0.65
        && result.speechIntent !== 'talking_to_others_or_self'
        && result.speechIntent !== 'backchannel_or_noise'
        && result.speechIntent !== 'exit_conversation';
    } else {
      if (
        req.mode === 'follow_up'
        && result.speechIntent === 'exit_conversation'
        && (result.intentConfidence ?? 0) >= 0.80
      ) {
        wouldDismiss = true;
      }
      if (req.stage === 'endpoint_probe') {
        if (req.mode === 'follow_up') {
          wouldReject = shouldRejectDirectedSpeech('followup_gate', result);
        }
        const comp = result.completeProbability;
        const compConf = result.completeConfidence ?? 0.75;
        if (comp !== undefined) {
          if (comp >= 0.72 && compConf >= 0.62) {
            wouldEndpoint = 'early_end';
          } else if (comp <= 0.38) {
            wouldEndpoint = 'extend';
          }
        }
      } else {
        wouldReject = shouldRejectDirectedSpeech(req.stage, result);
      }
    }
  }

  const wouldAction: VoiceAudioGateAction = req.stage === 'wake_verify'
    ? (wouldWake ? 'wake' : (fromModel ? 'reject' : 'default'))
    : (wouldReject
      ? 'reject'
      : (wouldDismiss && req.stage !== 'endpoint_probe'
        ? 'dismiss'
        : (req.stage === 'endpoint_probe' ? wouldEndpoint : (fromModel ? 'pass' : 'default'))));

  const active = mode === 'active';
  const shouldReject = active && wouldReject;
  const shouldDismiss = active && wouldDismiss;
  const shouldWake = active && wouldWake;
  const endpointAction: 'early_end' | 'extend' | 'default' = active ? wouldEndpoint : 'default';
  const effectiveAction: VoiceAudioGateAction = active
    ? wouldAction
    : (req.stage === 'endpoint_probe' || req.stage === 'wake_verify' ? 'default' : 'pass');

  const compPart = result.completeProbability !== undefined
    ? ` complete=${result.completeProbability.toFixed(2)}`
    : '';
  const wakePart = result.wakeWordProbability !== undefined
    ? ` wake=${result.wakeWordProbability.toFixed(2)}`
    : '';
  const fbPart = result.fallbackReason ? ` fallback=${JSON.stringify(result.fallbackReason.slice(0, 80))}` : '';
  const modeTag = mode === 'shadow' ? ` shadow(would=${wouldAction})` : ` action=${effectiveAction}`;
  const summary = `stage=${req.stage} directed=${result.directedProbability.toFixed(2)}${wakePart}${compPart} intent=${result.speechIntent} ms=${result.latencyMs}${modeTag}${fbPart}`;

  return {
    mode,
    stage: req.stage,
    result,
    shouldReject,
    shouldDismiss,
    shouldWake,
    endpointAction,
    wouldAction,
    effectiveAction,
    summary,
  };
}

function sliceTrailingAudio(samples: Float32Array, sampleRate: number, maxMs: number): Float32Array {
  const maxSamples = Math.max(1, Math.round((maxMs / 1000) * sampleRate));
  if (samples.length <= maxSamples) return samples;
  return samples.subarray(samples.length - maxSamples);
}

export function createXiaoaiAudioDecisionGate(options: {
  evaluateDecision: (input: VoiceTurnDecisionInput) => Promise<VoiceTurnDecisionResult>;
  getMode?: () => VoiceAudioDecisionMode;
}): XiaoaiAudioDecisionGate {
  const resolveMode = options.getMode ?? getConfiguredVoiceAudioDecisionMode;

  return {
    getMode: resolveMode,
    isEnabled: () => resolveMode() !== 'off',
    evaluate: async (req) => {
      const mode = resolveMode();
      const fallbackResult: VoiceTurnDecisionResult = {
        directedToAssistant: true,
        directedProbability: 0.85,
        speechIntent: 'unknown',
        latencyMs: 0,
        source: 'heuristic',
        attempted: false,
      };
      if (mode === 'off') {
        return interpretVoiceTurnDecision(mode, req, fallbackResult);
      }
      const safeRate = Math.max(8_000, Math.round(req.sampleRate || 16_000));
      const rawDurMs = Math.round((req.samples.length / safeRate) * 1000);
      if (rawDurMs < MIN_AUDIO_DECISION_MS) {
        return interpretVoiceTurnDecision(mode, req, {
          ...fallbackResult,
          fallbackReason: `audio_too_short(${rawDurMs}ms)`,
        });
      }

      const maxMs = req.stage === 'endpoint_probe'
        ? MAX_PROBE_AUDIO_MS
        : (req.stage === 'followup_gate' ? MAX_FOLLOWUP_GATE_AUDIO_MS : MAX_GATE_AUDIO_MS);
      const sliced = sliceTrailingAudio(req.samples, safeRate, maxMs);
      const normalized = normalizeUtteranceSamples(sliced);
      const wavBuf = encodeFloat32ToWavBuffer(normalized, safeRate);
      const durationMs = Math.round((normalized.length / safeRate) * 1000);

      const decisionInput: VoiceTurnDecisionInput = {
        stage: req.stage,
        mode: req.mode,
        audioWavBase64: wavBuf.toString('base64'),
        audioMimeType: 'audio/wav',
        audioDurationMs: durationMs,
        ...(req.silenceSoFarMs !== undefined ? { silenceSoFarMs: req.silenceSoFarMs } : {}),
        ...(req.assistantSpeaking ? { assistantSpeaking: true } : {}),
        ...(req.assistantSpeakingSnippet ? { assistantSpeakingSnippet: req.assistantSpeakingSnippet } : {}),
        ...(req.asrHint ? { asrHint: req.asrHint } : {}),
        ...(req.recentTurns?.length ? { recentTurns: req.recentTurns } : {}),
        ...(req.speaker ? { speakerName: req.speaker.name, speakerRole: req.speaker.role } : {}),
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
      };

      try {
        const result = await options.evaluateDecision(decisionInput);
        return interpretVoiceTurnDecision(mode, req, result);
      } catch (error) {
        return interpretVoiceTurnDecision(mode, req, {
          ...fallbackResult,
          attempted: true,
          fallbackReason: error instanceof Error ? error.message : String(error),
        });
      }
    },
  };
}
