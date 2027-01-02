import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { VoiceTurnContextItem } from '../../decision.js';
import { notifyCs80Scene as pushCs80Scene, notifyCs80Voice as pushCs80Voice } from '../../cs80-scene.js';
import { resolveEnv, resolvePluginDataDir } from '../../paths.js';
import type { VoiceFastpathRequest, VoiceFastpathResult } from '../../plugin.js';
import type { ImChannelConfig } from '../../store.js';
import type { ChatMessage, MessageOrigin } from '../../view.js';
import {
  createXiaoaiAudioDecisionGate,
  type XiaoaiAudioDecisionGate,
} from '../../xiaoai/audio-decision.js';
import {
  isXiaoaiPollable,
  parseXiaoaiWebhookPayload,
  pollXiaoaiChannel,
} from '../../xiaoai/cloud-auth.js';
import { XiaoaiKwsMonitor, type XiaoaiLiveCallStartParams } from '../../xiaoai/kws-monitor.js';
import {
  createGeminiLiveCallSession,
  DEFAULT_GEMINI_LIVE_CALL_MODEL,
  DEFAULT_GEMINI_LIVE_CALL_VOICE,
  XiaoaiLiveCallController,
} from '../../xiaoai/live-call.js';
import { XiaoaiLivePcmPlayer } from '../../xiaoai/live-player.js';
import {
  parseSpeakerVoiceCommand,
  XiaoaiSpeakerEnrollController,
  type XiaoaiEnrollSessionSnapshot,
} from '../../xiaoai/speaker-enroll.js';
import { XiaoaiSpeakerManager, type XiaoaiSpeakerStatus } from '../../xiaoai/speaker-verify.js';
import {
  closeXiaoaiSshConnections,
  defaultSshRunner,
  parseXiaoaiApiOptions,
  parseXiaoaiSshTargets,
  setXiaoaiSpeakerLed,
  SSH_PAUSE_COMMAND,
  type XiaoaiSshTarget,
} from '../../xiaoai/ssh.js';
import {
  bumpXiaoaiSpeechEpoch,
  DEFAULT_OWNER_WAKE_GREETINGS,
  handleXiaoaiKeywordWake,
  prewarmXiaoaiWakeGreetings,
  sendXiaoaiSpeech,
} from '../../xiaoai/tts-player.js';
import {
  isXiaoaiSilenceCommand,
  shouldContinueXiaoaiDialog,
  stripXiaoaiDialogDirective,
} from '../../xiaoai/utterance-utils.js';
import {
  BoundedMap,
  finalizeWebhookInbound,
  isAllowedReplyWebhook,
  jsonWebhookResponse,
  parseJsonObjectBody,
  readHeaderValue,
  safeEqual,
  type ImChannelAdapter,
  type ImGatewayContext,
  type ImInboundMessage,
  type ImSendOptions,
  type ImWebhookResponse,
  type XiaoaiDeps,
  type XiaoaiMatchedSpeaker,
} from '../types.js';

const DEFAULT_CONTINUOUS_IDLE_TTL_MS = 60_000;
const DEFAULT_CONTINUOUS_CAPTURE_WAIT_MS = 10_000;
const DEFAULT_CONTINUOUS_MAX_UTTERANCE_MS = 2_800;
const MEMBER_ALLOWED_PLUGINS = new Set(['miot', 'music']);

interface FastpathSessionEntry {
  pluginName?: string;
  state: Record<string, unknown>;
  idleTtlMs: number;
  expiresAt: number;
  lastCaption?: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function resolveSshTarget(channel: ImChannelConfig, targetId?: string): XiaoaiSshTarget | undefined {
  const targets = parseXiaoaiSshTargets(channel.apiBase);
  if (!targets.length) return undefined;
  if (targetId && targetId !== 'default') {
    return targets.find(t => t.id === targetId || t.userHost === targetId);
  }
  return targets[0];
}

/** Channel adapter for Xiaomi XiaoAI speakers (MiNA cloud, SSH, KWS, voiceprint, and plugin fastpaths). */
export class XiaoaiChannelAdapter implements ImChannelAdapter {
  readonly platform = 'xiaoai' as const;

  deps?: XiaoaiDeps;
  private kwsMonitor?: XiaoaiKwsMonitor;
  private kwsDepsRef?: XiaoaiDeps;
  private speakerManager?: XiaoaiSpeakerManager;
  private speakerDepsRef?: XiaoaiDeps;
  private audioDecisionGate?: XiaoaiAudioDecisionGate;
  private readonly speakerEnroll = new XiaoaiSpeakerEnrollController();
  private readonly fastpathSessions = new BoundedMap<string, FastpathSessionEntry>(128);
  private readonly fastpathExpiryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly outboundChains = new Map<string, Promise<void>>();
  private readonly pendingActionAcks = new Map<string, Promise<void>>();
  private readonly prewarmedTargets = new Set<string>();
  private readonly healthMeasureWatches = new Map<string, { sessionId: string; stop: () => void }>();
  private readonly announcedMeasureSessions = new BoundedMap<string, number>(64);
  private readonly laifenMonitorWatches = new Map<string, { sessionId: string; stop: () => void }>();
  private readonly announcedBrushSessions = new BoundedMap<string, number>(64);
  private readonly activeLiveCalls = new Map<string, XiaoaiLiveCallController>();
  private readonly liveCallReplyWaiters = new Map<string, { resolve: (text: string) => void }>();
  private readonly silenceStopInFlight = new Map<string, Promise<void>>();

  constructor(private readonly ctx: ImGatewayContext) {}

  private readMusicPlaybackState(): { status: string; playEpoch: number } | undefined {
    try {
      const statePath = join(resolvePluginDataDir(this.ctx.homeDir, 'music'), 'playback-state.json');
      const raw = JSON.parse(readFileSync(statePath, 'utf8')) as { status?: unknown; playEpoch?: unknown };
      if (typeof raw?.status === 'string') {
        return {
          status: raw.status,
          playEpoch: typeof raw.playEpoch === 'number' && Number.isFinite(raw.playEpoch) ? raw.playEpoch : 0,
        };
      }
    } catch {
      // No playback state file or unreadable JSON
    }
    return undefined;
  }

  private executeXiaoaiSilenceStop(
    channel: ImChannelConfig,
    targetId: string,
    senderId: string,
    sshTarget?: XiaoaiSshTarget,
  ): Promise<void> {
    const key = `${channel.id}:${targetId}`;
    bumpXiaoaiSpeechEpoch(channel.id, targetId);
    this.clearFastpathSession(channel.id, targetId);
    this.notifyCs80Voice({ phase: 'idle' });
    const existing = this.silenceStopInFlight.get(key);
    if (existing) return existing;

    const run = (async () => {
      const resolvedTarget = sshTarget ?? resolveSshTarget(channel, targetId);
      const stopMusicPromise = this.ctx.runVoiceFastpath({
        text: '停止播放',
        channelId: channel.id,
        platform: channel.platform,
        targetId,
        senderId,
        explicitWake: true,
        allowedPlugins: ['music'],
      }).catch(() => undefined);
      if (resolvedTarget) {
        const sshRunner = this.deps?.sshRunner ?? defaultSshRunner;
        await Promise.all([
          stopMusicPromise,
          sshRunner(resolvedTarget, SSH_PAUSE_COMMAND, { timeoutMs: 4_000 }).catch(() => {}),
          setXiaoaiSpeakerLed(resolvedTarget, 'off', this.deps?.sshRunner).catch(() => {}),
        ]);
      } else {
        await stopMusicPromise;
      }
    })();

    this.silenceStopInFlight.set(key, run);
    return run.finally(() => {
      if (this.silenceStopInFlight.get(key) === run) {
        this.silenceStopInFlight.delete(key);
      }
    });
  }

  async close(): Promise<void> {
    for (const call of [...this.activeLiveCalls.values()]) {
      call.close('adapter_closed');
    }
    this.activeLiveCalls.clear();
    for (const waiter of [...this.liveCallReplyWaiters.values()]) {
      waiter.resolve('');
    }
    this.liveCallReplyWaiters.clear();
    for (const watch of [...this.healthMeasureWatches.values()]) {
      watch.stop();
    }
    this.healthMeasureWatches.clear();
    this.announcedMeasureSessions.clear();
    for (const watch of [...this.laifenMonitorWatches.values()]) {
      watch.stop();
    }
    this.laifenMonitorWatches.clear();
    this.announcedBrushSessions.clear();
    this.kwsMonitor?.close();
    this.kwsMonitor = undefined;
    this.kwsDepsRef = undefined;
    this.speakerManager?.close();
    this.speakerManager = undefined;
    this.speakerDepsRef = undefined;
    this.audioDecisionGate = undefined;
    this.speakerEnroll.clear();
    for (const timer of this.fastpathExpiryTimers.values()) {
      clearTimeout(timer);
    }
    this.fastpathExpiryTimers.clear();
    this.fastpathSessions.clear();
    this.outboundChains.clear();
    this.pendingActionAcks.clear();
    this.prewarmedTargets.clear();
    await closeXiaoaiSshConnections().catch(() => {});
  }

  private collectRecentAudioDecisionTurns(): VoiceTurnContextItem[] {
    const out: VoiceTurnContextItem[] = [];
    try {
      const hist = this.ctx.coordinator?.store?.conversation?.history?.(undefined, 8)?.items ?? [];
      for (const item of hist.slice(-4)) {
        if (item.role !== 'user' && item.role !== 'assistant') continue;
        const clean = stripXiaoaiDialogDirective(item.text).text.replace(/\s+/g, ' ').trim().slice(0, 140);
        if (clean) {
          out.push({ role: item.role, text: clean });
        }
      }
    } catch {
      // Ignore context lookup errors in minimal test stubs
    }
    return out.slice(-4);
  }

  private getAudioDecisionGate(): XiaoaiAudioDecisionGate | undefined {
    if (this.deps?.audioDecisionGate) {
      return this.deps.audioDecisionGate;
    }
    const evaluateFn = this.ctx.coordinator?.modelHub?.evaluateVoiceTurnDecision;
    if (typeof evaluateFn !== 'function') {
      return undefined;
    }
    if (!this.audioDecisionGate) {
      this.audioDecisionGate = createXiaoaiAudioDecisionGate({
        evaluateDecision: (input) => this.ctx.coordinator.modelHub.evaluateVoiceTurnDecision(input),
      });
    }
    return this.audioDecisionGate;
  }

  getKwsStatus(channelId?: string, targetId?: string): ReturnType<XiaoaiKwsMonitor['getStatus']> | undefined {
    return this.kwsMonitor?.getStatus(channelId, targetId);
  }

  private notifyCs80Voice(payload: {
    phase: 'listening' | 'transcribing' | 'idle';
    keyword?: string;
    speakerName?: string;
    followUp?: boolean;
  }): void {
    if (this.ctx.isClosing()) return;
    pushCs80Voice(payload, { skipWhenMocked: Boolean(this.deps?.sshRunner) });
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
    const entered = this.kwsMonitor?.enterFollowUpCapture(channelId, targetId, options) ?? false;
    if (entered) {
      this.notifyCs80Voice({ phase: 'listening', keyword: '连续对话', followUp: true });
    }
    return entered;
  }

  private resolveTargetKey(channel: ImChannelConfig, targetId?: string): { targetId: string; key: string } {
    const sshTarget = resolveSshTarget(channel, targetId);
    const resolvedTargetId = sshTarget?.id
      ?? (targetId && targetId !== 'default' ? targetId.trim() : undefined)
      ?? channel.defaultTarget?.trim()
      ?? 'default';
    return { targetId: resolvedTargetId, key: `${channel.id}:${resolvedTargetId}` };
  }

  enqueueActionAck(channelId: string, targetId: string | undefined, ackText: string): boolean {
    if (this.ctx.isClosing()) return false;
    let channel: ImChannelConfig;
    try {
      channel = this.ctx.coordinator.store.getImChannel(channelId);
    } catch {
      return false;
    }
    if (!channel.enabled || channel.platform !== 'xiaoai') return false;
    const { targetId: resolvedTargetId, key } = this.resolveTargetKey(channel, targetId);
    if (this.activeLiveCalls.has(key)) return false;
    const cleanText = stripXiaoaiDialogDirective(ackText).text.trim();
    if (!cleanText) return false;

    const prev = this.pendingActionAcks.get(key) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        if (this.ctx.isClosing()) return;
        try {
          await sendXiaoaiSpeech(channel, cleanText, {
            target: resolvedTargetId,
            waitForCompletion: true,
            ...this.deps,
            shutdownSignal: this.ctx.shutdownSignal,
          });
        } catch {
          // Non-fatal: pre-action ack failure must never block actual action execution or final response.
        }
      })
      .finally(() => {
        if (this.pendingActionAcks.get(key) === next) {
          this.pendingActionAcks.delete(key);
        }
      });
    this.pendingActionAcks.set(key, next);
    return true;
  }

  async send(channel: ImChannelConfig, text: string, options?: ImSendOptions): Promise<void> {
    const { key } = this.resolveTargetKey(channel, options?.target);
    const pendingAck = this.pendingActionAcks.get(key);
    if (pendingAck) {
      await pendingAck.catch(() => {});
    }
    await sendXiaoaiSpeech(channel, text, {
      target: options?.target,
      replyToMessageId: options?.replyToMessageId,
      replyWebhook: options?.replyWebhook,
      waitForCompletion: options?.waitForCompletion,
      ...this.deps,
      shutdownSignal: this.ctx.shutdownSignal,
    });
  }

  async poll(channel: ImChannelConfig): Promise<{ receivedAny: boolean }> {
    if (!isXiaoaiPollable(channel)) return { receivedAny: false };
    const suppressUnverifiedPoll = parseXiaoaiSshTargets(channel.apiBase).length > 0
      && this.isSpeakerGateEnforced(channel);
    if (suppressUnverifiedPoll) {
      return { receivedAny: false };
    }
    const result = await pollXiaoaiChannel(channel, {
      ...this.deps,
      shutdownSignal: this.ctx.shutdownSignal,
    });
    for (const inbound of result.messages) {
      await this.ctx.ingestMessage(inbound);
    }
    if (
      (result.nextPollOffset !== undefined && result.nextPollOffset !== channel.pollOffset)
      || (result.nextSyncBuf !== undefined && result.nextSyncBuf !== channel.syncBuf)
      || channel.lastError !== undefined
    ) {
      const current = this.ctx.coordinator.store.getImChannel(channel.id);
      if (result.nextPollOffset !== undefined) current.pollOffset = result.nextPollOffset;
      if (result.nextSyncBuf !== undefined) current.syncBuf = result.nextSyncBuf;
      current.lastError = undefined;
      this.ctx.coordinator.store.saveImChannel(current);
    }
    return { receivedAny: result.messages.length > 0 };
  }

  async handleWebhook(
    channel: ImChannelConfig,
    method: string,
    query: URLSearchParams,
    headers: Record<string, string | string[] | undefined>,
    rawBody: string,
  ): Promise<ImWebhookResponse> {
    if (method !== 'POST') {
      return jsonWebhookResponse(405, { error: 'Method not allowed' });
    }
    const secret = channel.secret?.trim();
    if (!secret) {
      return jsonWebhookResponse(403, { error: 'XiaoAI webhook secret is required' });
    }
    const headerSecret = readHeaderValue(headers, 'x-xiaoai-secret')
      ?? readHeaderValue(headers, 'authorization')?.replace(/^Bearer\s+/i, '').trim()
      ?? query.get('secret')
      ?? '';
    if (!headerSecret || !safeEqual(headerSecret, secret)) {
      return jsonWebhookResponse(403, { error: 'Invalid XiaoAI webhook secret' });
    }
    const parsed = parseJsonObjectBody(rawBody || '{}');
    if (!parsed.ok) {
      return jsonWebhookResponse(400, { error: 'Invalid JSON payload' });
    }
    const rawReplyWebhook = typeof parsed.data.replyWebhook === 'string' ? parsed.data.replyWebhook.trim() : undefined;
    if (rawReplyWebhook && !isAllowedReplyWebhook('xiaoai', rawReplyWebhook, channel)) {
      return jsonWebhookResponse(400, { error: 'Untrusted replyWebhook URL' });
    }
    return finalizeWebhookInbound(this.ctx, parseXiaoaiWebhookPayload(channel.id, rawBody));
  }

  sync(channels: ImChannelConfig[]): void {
    const skipRealKwsForMockSsh = Boolean(this.deps?.sshRunner && !this.deps?.kwsStreamFactory);
    const hasActiveKwsTarget = channels.some(ch =>
      ch.enabled
      && ch.platform === 'xiaoai'
      && parseXiaoaiSshTargets(ch.apiBase).length > 0
      && parseXiaoaiApiOptions(ch.apiBase).kws,
    );
    if (skipRealKwsForMockSsh || !hasActiveKwsTarget) {
      this.kwsMonitor?.close();
      this.kwsMonitor = undefined;
      this.kwsDepsRef = undefined;
      return;
    }

    if (this.kwsMonitor && this.kwsDepsRef !== this.deps) {
      this.kwsMonitor.close();
      this.kwsMonitor = undefined;
    }

    if (!this.kwsMonitor) {
      this.kwsDepsRef = this.deps;
      this.kwsMonitor = new XiaoaiKwsMonitor({
        homeDir: this.ctx.homeDir,
        modelsDir: this.deps?.kwsModelsDir,
        keywordsFile: this.deps?.kwsKeywordsFile,
        asrModelsDir: this.deps?.kwsAsrModelsDir,
        vadModelPath: this.deps?.kwsVadModelPath,
        cooldownMs: this.deps?.kwsCooldownMs,
        probeDurationMs: this.deps?.kwsProbeDurationMs,
        chimeDiscardMs: this.deps?.kwsChimeDiscardMs,
        maxWaitSpeechMs: this.deps?.kwsMaxWaitSpeechMs,
        endSilenceMs: this.deps?.kwsEndSilenceMs,
        sshRunner: this.deps?.sshRunner,
        streamFactory: this.deps?.kwsStreamFactory,
        spotterFactory: this.deps?.kwsSpotterFactory,
        recognizerFactory: this.deps?.kwsRecognizerFactory,
        vadFactory: this.deps?.kwsVadFactory,
        resolveGoogleCredentials: () => this.ctx.coordinator.modelHub.resolveGoogleApiCredentials(),
        audioDecisionGate: this.getAudioDecisionGate(),
        getRecentTurns: () => this.collectRecentAudioDecisionTurns(),
        asrFetchImpl: this.deps?.fetchImpl,
        preferFastLocalForTarget: (chId, targetId) => this.isContinuousFastpathActive(chId, targetId),
        shouldStartLiveCall: (event) => this.isLiveCallEnabledForChannel(event.channel),
        startLiveCall: (params) => this.startXiaoaiLiveCall(params),
        speakerGate: {
          isActive: ch => this.isSpeakerGateEnforced(ch),
          isBypassed: (chId, targetId) => this.speakerEnroll.isActive(chId, targetId),
          verifyWake: ({ channel, keyword, samples, sampleRate, source }) => {
            const opts = parseXiaoaiApiOptions(channel.apiBase);
            return this.getSpeakerManager().verifyWakeSlice(samples, sampleRate, keyword, {
              speakerVerify: opts.speakerVerify,
              thresholdOverride: opts.speakerThreshold,
              ...(source ? { source } : {}),
            });
          },
          verifyUtterance: ({ channel, samples, sampleRate, wakeVerified }) => {
            const opts = parseXiaoaiApiOptions(channel.apiBase);
            return this.getSpeakerManager().verifyAndTrimUtterance(samples, sampleRate, {
              speakerVerify: opts.speakerVerify,
              thresholdOverride: opts.speakerThreshold,
              ...(wakeVerified ? { wakeVerified: true } : {}),
            });
          },
          verifyUtteranceAsync: ({ channel, samples, sampleRate, wakeVerified }) => {
            const opts = parseXiaoaiApiOptions(channel.apiBase);
            return this.getSpeakerManager().verifyAndTrimUtteranceAsync(samples, sampleRate, {
              speakerVerify: opts.speakerVerify,
              thresholdOverride: opts.speakerThreshold,
              ...(wakeVerified ? { wakeVerified: true } : {}),
            });
          },
        },
        onWake: async (event) => {
          if (event.reWake) {
            this.clearFastpathSession(event.channel.id, event.target.id);
          }
          if (this.readMusicPlaybackState()?.status === 'playing') {
            void this.ctx.runVoiceFastpath({
              text: '暂停音乐',
              channelId: event.channel.id,
              platform: event.channel.platform,
              targetId: event.target.id,
              senderId: event.target.id,
              explicitWake: true,
              allowedPlugins: ['music'],
            }).catch(() => undefined);
          }
          this.notifyCs80Voice({
            phase: 'listening',
            keyword: event.keyword,
            speakerName: event.speaker?.name,
            followUp: false,
          });
          return handleXiaoaiKeywordWake({
            channel: event.channel,
            target: event.target,
            keyword: event.keyword,
            chime: event.chime,
            wakeDurationMs: event.wakeDurationMs,
            urgent: event.urgent,
            speaker: event.speaker,
            sshRunner: this.deps?.sshRunner,
          });
        },
        onTranscribing: async (event) => {
          if (this.isContinuousFastpathActive(event.channel.id, event.target.id)) {
            return;
          }
          this.notifyCs80Voice({ phase: 'transcribing', keyword: event.keyword });
          await setXiaoaiSpeakerLed(event.target, 'think', this.deps?.sshRunner);
        },
        shouldBypassFollowUpCancel: (channelId, targetId) => {
          return this.isContinuousFastpathActive(channelId, targetId)
            || this.speakerEnroll.isActive(channelId, targetId);
        },
        onCaptureCancel: async (event) => {
          await this.handleKwsCaptureCancel(event);
        },
        onUtterance: async (event) => {
          this.notifyCs80Voice({ phase: 'idle' });
          if (this.ctx.isClosing()) return;
          try {
            const latest = this.ctx.coordinator.store.getImChannel(event.channel.id);
            if (latest.lastError !== undefined) {
              latest.lastError = undefined;
              latest.updatedAt = Date.now();
              this.ctx.coordinator.store.saveImChannel(latest);
            }
          } catch {
            // Channel may have been deleted
          }
          bumpXiaoaiSpeechEpoch(event.channel.id, event.target.id);
          const res = await this.ctx.ingestMessage({
            channelId: event.channel.id,
            externalId: `${event.target.id}:kws-${randomUUID()}`,
            senderId: event.target.id,
            senderName: event.target.id,
            target: event.target.id,
            text: event.text,
            explicitWake: event.explicitWake,
            ...(event.speaker ? { speaker: event.speaker } : {}),
            ...(event.samples ? { samples: event.samples, sampleRate: event.sampleRate } : {}),
          });
          if (!res.ok) {
            await setXiaoaiSpeakerLed(event.target, 'off', this.deps?.sshRunner);
          }
        },
        onError: (channelId, error) => {
          const msg = error instanceof Error ? error.message : String(error);
          console.warn(`[xiaoai-kws] ${channelId}: ${msg}`);
        },
      });
    }
    this.kwsMonitor.sync(channels);
    if (!this.deps?.sshRunner) {
      for (const ch of channels) {
        if (!ch.enabled || ch.platform !== 'xiaoai') continue;
        const apiOpts = parseXiaoaiApiOptions(ch.apiBase);
        if (!apiOpts.kws || !apiOpts.kwsChime) continue;
        for (const target of parseXiaoaiSshTargets(ch.apiBase)) {
          const targetKey = `${ch.id}:${target.id}:${target.userHost}:${target.port ?? 22}`;
          if (this.prewarmedTargets.has(targetKey)) continue;
          this.prewarmedTargets.add(targetKey);
          void prewarmXiaoaiWakeGreetings(target, DEFAULT_OWNER_WAKE_GREETINGS).catch(() => {});
        }
      }
    }
  }

  /** Handle speaker voiceprint enrollment/commands and plugin voice fastpaths before routing to Coordinator. */
  async tryHandleInbound(
    channel: ImChannelConfig,
    inbound: ImInboundMessage,
    requestId: string,
  ): Promise<{ ok: boolean; action: string; messageId?: string } | undefined> {
    if (inbound.mediaItems?.length) return undefined;
    const voiceResult = await this.tryHandleSpeakerVoice(channel, inbound);
    if (voiceResult) return voiceResult;
    if (isXiaoaiSilenceCommand(inbound.text)) {
      const targetId = inbound.target ?? inbound.senderId;
      const sshTarget = resolveSshTarget(channel, targetId);
      this.kwsMonitor?.stopLiveCall(channel.id, targetId, 'silence_command');
      await this.executeXiaoaiSilenceStop(channel, targetId, inbound.senderId, sshTarget);
      return { ok: true, action: 'xiaoai_silence' };
    }
    return this.tryHandleVoiceFastpath(channel, inbound, requestId);
  }

  enqueueNotice(
    channelId: string,
    targetId: string,
    noticeText: string,
    route?: MessageOrigin,
  ): void {
    const text = stripXiaoaiDialogDirective(noticeText).text;
    if (!text) return;
    if (this.activeLiveCalls.has(`${channelId}:${targetId}`)) {
      return;
    }
    this.enqueueTargetTask(channelId, targetId, async ({ channel, sshTarget }) => {
      const continuous = this.isContinuousFastpathActive(channel.id, targetId);
      await this.ctx.sendToChannel(channel.id, text, {
        target: targetId,
        replyWebhook: route?.replyWebhook,
        waitForCompletion: continuous,
      });
      if (!this.ctx.isClosing() && continuous && sshTarget) {
        await this.armContinuousCapture(channel.id, sshTarget, {
          discardMs: 120,
          refreshLed: true,
          allowDuringTranscribe: true,
        });
      }
    });
  }

  enqueueOutbound(
    channelId: string,
    msg: ChatMessage,
    bodyText: string,
    route: MessageOrigin,
  ): void {
    if (msg.replyTo && this.liveCallReplyWaiters.has(msg.replyTo)) {
      if (msg.status === 'completed' || msg.status === 'failed' || msg.status === 'interrupted') {
        const waiter = this.liveCallReplyWaiters.get(msg.replyTo);
        this.liveCallReplyWaiters.delete(msg.replyTo);
        waiter?.resolve(stripXiaoaiDialogDirective(bodyText).text);
      }
      return;
    }
    const targetId = route.conversationId ?? route.senderId;
    if (!targetId) return;
    if (this.activeLiveCalls.has(`${channelId}:${targetId}`) || msg.suppressXiaoaiSpeech) {
      return;
    }
    this.enqueueTargetTask(channelId, targetId, async ({ channel, sshTarget }) => {
      if (channel.platform !== route.channel || channel.accountId !== route.accountId) return;
      if (this.hasNewerSpeakerUserMessage(msg) && !this.isBackgroundTaskDeliveryMessage(msg)) return;

      const hasPendingWorkerQuestion = this.hasPendingWorkerQuestion(msg);
      const cleanBody = stripXiaoaiDialogDirective(bodyText).text;
      if (!cleanBody) return;

      const hookResult = msg.status === 'completed'
        ? await this.runAssistantReplyHook(channel, targetId, cleanBody)
        : undefined;
      if (!this.ctx.isClosing()) {
        this.handleFastpathMeasureHooks(channel.id, targetId, hookResult);
      }
      const hookData = asRecord(hookResult?.data);
      const continuous = this.isContinuousFastpathActive(channel.id, targetId);
      const expectFollowUp = (msg.status === 'completed'
        && (shouldContinueXiaoaiDialog(bodyText, { hasPendingWorkerQuestion }) || Boolean(hookResult?.followUp)))
        || continuous;

      if (!hookData?.suppressSpeech) {
        if (continuous) {
          this.clearFastpathExpiryTimer(`${channel.id}:${targetId}`);
        }
        try {
          await this.ctx.sendToChannel(channel.id, cleanBody, {
            target: targetId,
            replyToMessageId: route.replyToMessageId,
            replyWebhook: route.replyWebhook,
            contextToken: route.contextToken,
            waitForCompletion: expectFollowUp,
          });
        } catch (err) {
          if (continuous) {
            const active = this.fastpathSessions.get(`${channel.id}:${targetId}`);
            if (active?.state.continuous) {
              active.expiresAt = Date.now() + active.idleTtlMs;
              this.scheduleFastpathExpiryWatch(channel.id, targetId, active);
            }
          }
          throw err;
        }
      }

      if (this.ctx.isClosing() || this.hasNewerSpeakerUserMessage(msg) || !sshTarget || !this.kwsMonitor) {
        if (!this.ctx.isClosing() && continuous) {
          const active = this.fastpathSessions.get(`${channel.id}:${targetId}`);
          if (active?.state.continuous) {
            active.expiresAt = Date.now() + active.idleTtlMs;
            this.scheduleFastpathExpiryWatch(channel.id, targetId, active);
          }
        }
        return;
      }
      if (hookResult?.followUp) {
        this.touchContinuousFastpathSession(channel.id, sshTarget.id);
      }
      if (this.isContinuousFastpathActive(channel.id, sshTarget.id)) {
        await this.armContinuousCapture(channel.id, sshTarget, {
          discardMs: 120,
          refreshLed: hookData?.ledRefreshed !== true,
          allowDuringTranscribe: true,
        });
      } else if (expectFollowUp) {
        const entered = this.enterFollowUpCapture(channel.id, sshTarget.id, {
          waitMs: hookResult?.followUpWaitMs ?? 8_000,
          discardMs: 150,
          allowDuringTranscribe: true,
        });
        if (entered && hookData?.ledRefreshed !== true) {
          await setXiaoaiSpeakerLed(sshTarget, 'listen', this.deps?.sshRunner);
        }
      }
    });
  }

  getVoiceprintStatus(): XiaoaiSpeakerStatus {
    return this.getSpeakerManager().getStatus();
  }

  configureVoiceprint(patch: {
    enabled?: boolean;
    threshold?: number;
    wakePrecheck?: boolean;
    rename?: { target: string; name: string };
    role?: { target: string; role: 'owner' | 'member' };
  }): XiaoaiSpeakerStatus {
    return this.getSpeakerManager().configure(patch);
  }

  removeVoiceprint(target: string): { removed: boolean; name?: string; id?: string; remaining: number } {
    const res = this.getSpeakerManager().removeSpeaker(target);
    return {
      removed: res.removed,
      ...(res.profile ? { name: res.profile.name, id: res.profile.id } : {}),
      remaining: res.remaining,
    };
  }

  clearVoiceprints(): { cleared: number } {
    return this.getSpeakerManager().clearSpeakers();
  }

  async startVoiceprintEnrollment(input: {
    name?: string;
    role?: 'owner' | 'member';
    mode?: 'replace' | 'append';
    channelId?: string;
    targetId?: string;
  }): Promise<{
    session: XiaoaiEnrollSessionSnapshot;
    channelId: string;
    targetId: string;
  }> {
    const channels = this.ctx.coordinator.store.listImChannels().filter(ch => ch.enabled && ch.platform === 'xiaoai');
    const channel = input.channelId
      ? channels.find(ch => ch.id === input.channelId)
      : channels.find(ch => parseXiaoaiSshTargets(ch.apiBase).length > 0 && parseXiaoaiApiOptions(ch.apiBase).kws)
        ?? channels.find(ch => parseXiaoaiSshTargets(ch.apiBase).length > 0)
        ?? channels[0];
    if (!channel) {
      throw new Error(input.channelId ? `未找到已启用的小爱频道 ${input.channelId}` : '当前没有已启用的小爱音箱频道');
    }
    const targets = parseXiaoaiSshTargets(channel.apiBase);
    if (targets.length === 0 || !parseXiaoaiApiOptions(channel.apiBase).kws) {
      throw new Error(`小爱频道 ${channel.id} 未启用本地语音流（需要配置 SSH 且 ?kws=1）`);
    }
    const target = input.targetId
      ? targets.find(t => t.id === input.targetId || t.userHost === input.targetId)
      : targets[0];
    if (!target) {
      throw new Error(`未找到音箱目标 ${input.targetId}`);
    }

    this.clearFastpathSession(channel.id, target.id);

    const manager = this.getSpeakerManager();
    const status = manager.getStatus();
    const speakerName = (
      input.name?.trim()
      || (status.profiles.length === 0 ? '主人' : `成员${status.profiles.length + 1}`)
    ).slice(0, 40);
    const existing = manager.findProfile(speakerName);
    const role: 'owner' | 'member' = input.role
      ?? existing?.role
      ?? (status.profiles.length === 0 || speakerName === '主人' ? 'owner' : 'member');
    const mode: 'replace' | 'append' = input.mode === 'append' && existing ? 'append' : 'replace';

    const preparing = this.speakerEnroll.createPreparingSession({
      channelId: channel.id,
      targetId: target.id,
      speakerName,
      role,
      mode,
    });
    const session = this.launchEnrollmentSession(channel, target.id, preparing.sessionId, !manager.isModelReady());
    return {
      session,
      channelId: channel.id,
      targetId: target.id,
    };
  }

  getVoiceprintEnrollmentStatus(sessionId: string): XiaoaiEnrollSessionSnapshot {
    const snap = this.speakerEnroll.getStatus(sessionId);
    if (!snap) {
      throw new Error(`未找到声纹录入会话 ${sessionId}`);
    }
    return snap;
  }

  cancelVoiceprintEnrollment(sessionId?: string): XiaoaiEnrollSessionSnapshot | { cancelled: false } {
    const cancelled = this.speakerEnroll.cancelByIdOrTarget(
      sessionId ? { sessionId } : undefined,
    );
    if (!cancelled) {
      return { cancelled: false };
    }
    this.enqueueDirectSpeech(cancelled.channelId, cancelled.targetId, '已取消声纹录入。');
    return cancelled;
  }

  /** Unified per-target serial speech queue eliminating duplicate outbound chains. */
  private enqueueTargetTask(
    channelId: string,
    targetId: string,
    task: (ctx: { channel: ImChannelConfig; sshTarget?: XiaoaiSshTarget }) => Promise<void>,
  ): void {
    const key = `${channelId}:${targetId}`;
    const prev = this.outboundChains.get(key) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(async () => {
      if (this.ctx.isClosing()) return;
      await this.waitForCaptureIdle(channelId, targetId);
      if (this.ctx.isClosing()) return;
      try {
        const channel = this.ctx.coordinator.store.getImChannel(channelId);
        if (!channel.enabled || channel.platform !== 'xiaoai') return;
        const sshTarget = resolveSshTarget(channel, targetId);
        await task({ channel, sshTarget });
      } catch {
        // Channel send errors are persisted on channel.lastError by sendToChannel
      }
    }).finally(() => {
      if (this.outboundChains.get(key) === next) {
        this.outboundChains.delete(key);
      }
    });
    this.outboundChains.set(key, next);
  }

  private enqueueDirectSpeech(
    channelId: string,
    targetId: string,
    speechText: string,
    options?: {
      followUpWaitMs?: number;
      discardMs?: number;
      endSilenceMs?: number;
      maxUtteranceMs?: number;
      continuous?: boolean;
      ledRefreshed?: boolean;
      replyToMessageId?: string;
      replyWebhook?: string;
      contextToken?: string;
    },
  ): void {
    const cleanText = stripXiaoaiDialogDirective(speechText).text;
    if (!cleanText) return;
    const key = `${channelId}:${targetId}`;
    this.enqueueTargetTask(channelId, targetId, async ({ channel, sshTarget }) => {
      const keepOpen = Boolean(options?.followUpWaitMs || options?.continuous);
      if (keepOpen) {
        this.clearFastpathExpiryTimer(key);
      }
      try {
        await this.ctx.sendToChannel(channel.id, cleanText, {
          target: targetId,
          replyToMessageId: options?.replyToMessageId,
          replyWebhook: options?.replyWebhook,
          contextToken: options?.contextToken,
          waitForCompletion: keepOpen,
        });
      } catch (error) {
        if (!this.ctx.isClosing() && sshTarget) {
          const active = this.fastpathSessions.get(key);
          if (active?.state.continuous) {
            active.expiresAt = Date.now() + active.idleTtlMs;
            this.scheduleFastpathExpiryWatch(channel.id, sshTarget.id, active);
          } else if (!keepOpen && !this.isContinuousFastpathActive(channelId, sshTarget.id)) {
            await setXiaoaiSpeakerLed(sshTarget, 'off', this.deps?.sshRunner).catch(() => {});
          }
        }
        throw error;
      }
      if (this.ctx.isClosing() || !sshTarget) {
        if (!this.ctx.isClosing() && keepOpen) {
          const active = this.fastpathSessions.get(key);
          if (active?.state.continuous) {
            active.expiresAt = Date.now() + active.idleTtlMs;
            this.scheduleFastpathExpiryWatch(channel.id, targetId, active);
          }
        }
        return;
      }
      if (options?.continuous) {
        this.touchContinuousFastpathSession(channel.id, sshTarget.id);
      }
      if (options?.continuous || this.isContinuousFastpathActive(channel.id, sshTarget.id)) {
        await this.armContinuousCapture(channel.id, sshTarget, {
          discardMs: options?.discardMs ?? 120,
          refreshLed: options?.ledRefreshed !== true,
          allowDuringTranscribe: true,
        });
      } else if (options?.followUpWaitMs && this.kwsMonitor) {
        const entered = this.enterFollowUpCapture(channel.id, sshTarget.id, {
          waitMs: options.followUpWaitMs,
          discardMs: options.discardMs ?? 120,
          endSilenceMs: options.endSilenceMs,
          maxUtteranceMs: options.maxUtteranceMs,
          allowDuringTranscribe: true,
        });
        if (entered && options?.ledRefreshed !== true) {
          await setXiaoaiSpeakerLed(sshTarget, 'listen', this.deps?.sshRunner);
        }
      } else {
        await setXiaoaiSpeakerLed(sshTarget, 'off', this.deps?.sshRunner);
      }
    });
  }

  private clearFastpathExpiryTimer(key: string): void {
    const existing = this.fastpathExpiryTimers.get(key);
    if (existing) {
      clearTimeout(existing);
      this.fastpathExpiryTimers.delete(key);
    }
  }

  private clearFastpathSession(channelId: string, targetId: string): FastpathSessionEntry | undefined {
    const key = `${channelId}:${targetId}`;
    this.clearFastpathExpiryTimer(key);
    const prev = this.fastpathSessions.get(key);
    this.fastpathSessions.delete(key);
    return prev;
  }

  private expireFastpathSessionIfNeeded(channelId: string, targetId: string): FastpathSessionEntry | undefined {
    const key = `${channelId}:${targetId}`;
    const entry = this.fastpathSessions.get(key);
    if (!entry) return undefined;
    if (Date.now() < entry.expiresAt) return undefined;
    this.fastpathSessions.delete(key);
    this.clearFastpathExpiryTimer(key);
    return entry;
  }

  private announceContinuousTimeoutExit(channelId: string, targetId: string, entry: FastpathSessionEntry): void {
    this.notifyCs80Voice({ phase: 'idle' });
    if (this.ctx.isClosing()) return;
    const expirySpeech = typeof entry.state.expirySpeech === 'string' ? entry.state.expirySpeech.trim() : '';
    if (expirySpeech) {
      this.enqueueDirectSpeech(channelId, targetId, expirySpeech);
    }
  }

  private scheduleFastpathExpiryWatch(channelId: string, targetId: string, entry: FastpathSessionEntry): void {
    const key = `${channelId}:${targetId}`;
    this.clearFastpathExpiryTimer(key);
    if (this.ctx.isClosing() || !entry.state.continuous) return;
    const graceMs = Math.min(2_000, Math.max(350, Math.round(entry.idleTtlMs * 0.25)));
    const delayMs = Math.max(350, entry.expiresAt - Date.now() + graceMs);
    const timer = setTimeout(() => {
      if (this.fastpathExpiryTimers.get(key) === timer) {
        this.fastpathExpiryTimers.delete(key);
      }
      const expired = this.expireFastpathSessionIfNeeded(channelId, targetId);
      if (expired?.state.continuous) {
        this.announceContinuousTimeoutExit(channelId, targetId, expired);
      }
    }, delayMs);
    timer.unref?.();
    this.fastpathExpiryTimers.set(key, timer);
  }

  private getActiveFastpathSession(channelId: string, targetId: string): FastpathSessionEntry | undefined {
    const key = `${channelId}:${targetId}`;
    const entry = this.fastpathSessions.get(key);
    if (!entry) return undefined;
    if (Date.now() >= entry.expiresAt) {
      this.fastpathSessions.delete(key);
      this.clearFastpathExpiryTimer(key);
      return undefined;
    }
    return entry;
  }

  private isContinuousFastpathActive(channelId: string, targetId: string): boolean {
    const entry = this.getActiveFastpathSession(channelId, targetId);
    if (!entry) return false;
    return Boolean(entry.state.continuous);
  }

  private async armContinuousCapture(
    channelId: string,
    sshTarget: XiaoaiSshTarget,
    options?: { discardMs?: number; refreshLed?: boolean; allowDuringTranscribe?: boolean },
  ): Promise<boolean> {
    if (this.ctx.isClosing() || !this.kwsMonitor) return false;
    const expired = this.expireFastpathSessionIfNeeded(channelId, sshTarget.id);
    if (expired?.state.continuous) {
      this.announceContinuousTimeoutExit(channelId, sshTarget.id, expired);
      return false;
    }
    const entry = this.getActiveFastpathSession(channelId, sshTarget.id);
    if (!entry || !entry.state.continuous) return false;

    const remainingMs = entry.expiresAt - Date.now();
    if (remainingMs <= 0) {
      this.clearFastpathSession(channelId, sshTarget.id);
      return false;
    }

    const configuredWaitMs = Number(entry.state.captureWaitMs ?? DEFAULT_CONTINUOUS_CAPTURE_WAIT_MS);
    const waitMs = Math.max(200, Math.min(configuredWaitMs, remainingMs));
    const endSilenceMs = Math.min(this.deps?.kwsEndSilenceMs ?? 280, 280);
    const maxUtteranceMs = Number(entry.state.maxUtteranceMs ?? DEFAULT_CONTINUOUS_MAX_UTTERANCE_MS);
    const entered = this.enterFollowUpCapture(channelId, sshTarget.id, {
      waitMs,
      discardMs: options?.discardMs ?? 0,
      endSilenceMs,
      maxUtteranceMs,
      allowDuringTranscribe: options?.allowDuringTranscribe ?? true,
    });
    if (!entered) return false;
    if (options?.refreshLed) {
      await setXiaoaiSpeakerLed(sshTarget, 'listen', this.deps?.sshRunner);
    }
    return true;
  }

  private applyFastpathResultState(
    channelId: string,
    targetId: string,
    prevEntry: FastpathSessionEntry | undefined,
    result: VoiceFastpathResult,
  ): void {
    if (result.clearSessionState) {
      this.clearFastpathSession(channelId, targetId);
      return;
    }
    if (!result.sessionState) return;
    const key = `${channelId}:${targetId}`;
    const dataObj = asRecord(result.data);
    const extendTtl = dataObj?.extendTtl !== false;
    const ttlMs = Number(
      result.sessionState.idleTtlMs
      ?? result.followUpWaitMs
      ?? prevEntry?.state.idleTtlMs
      ?? DEFAULT_CONTINUOUS_IDLE_TTL_MS,
    );
    const resolvedTtlMs = Math.max(200, Number.isFinite(ttlMs) ? ttlMs : DEFAULT_CONTINUOUS_IDLE_TTL_MS);
    const expiresAt = !extendTtl && prevEntry
      ? prevEntry.expiresAt
      : Date.now() + resolvedTtlMs;
    const savedEntry: FastpathSessionEntry = {
      pluginName: result.plugin ?? prevEntry?.pluginName,
      state: result.sessionState,
      idleTtlMs: resolvedTtlMs,
      expiresAt,
      ...(prevEntry?.lastCaption && result.action === 'voice_fastpath_ignored'
        ? { lastCaption: prevEntry.lastCaption }
        : {}),
    };
    this.fastpathSessions.set(key, savedEntry);
    if (savedEntry.state.continuous) {
      this.scheduleFastpathExpiryWatch(channelId, targetId, savedEntry);
    } else {
      this.clearFastpathExpiryTimer(key);
    }
  }

  private touchContinuousFastpathSession(channelId: string, targetId: string): void {
    const entry = this.fastpathSessions.get(`${channelId}:${targetId}`);
    if (!entry || !entry.state.continuous) return;
    entry.expiresAt = Date.now() + entry.idleTtlMs;
    this.scheduleFastpathExpiryWatch(channelId, targetId, entry);
  }

  private async runAssistantReplyHook(
    channel: ImChannelConfig,
    targetId: string,
    assistantReply: string,
  ): Promise<VoiceFastpathResult | undefined> {
    const prevEntry = this.getActiveFastpathSession(channel.id, targetId);
    const request: VoiceFastpathRequest = {
      text: '',
      channelId: channel.id,
      platform: channel.platform,
      targetId,
      sessionState: {
        ...(prevEntry?.state ?? {}),
        event: 'assistant_reply',
        assistantReply,
      },
    };
    try {
      const result = await this.ctx.runVoiceFastpath(request);
      if (!result?.handled) return undefined;
      this.applyFastpathResultState(channel.id, targetId, prevEntry, result);
      return result;
    } catch {
      return undefined;
    }
  }

  private async tryHandleVoiceFastpath(
    channel: ImChannelConfig,
    inbound: ImInboundMessage,
    requestId: string,
  ): Promise<{ ok: boolean; action: string; messageId?: string } | undefined> {
    const targetId = inbound.target ?? inbound.senderId;
    if (this.speakerEnroll.isActive(channel.id, targetId)) {
      return undefined;
    }

    const sessionKey = `${channel.id}:${targetId}`;
    const prevEntry = this.getActiveFastpathSession(channel.id, targetId);
    // [[LISTEN]] follow-up capture without explicit wake word belongs to Router's active dialog
    // unless a continuous plugin fastpath session is already active.
    if (inbound.explicitWake === false && !prevEntry) {
      return undefined;
    }
    const wasContinuous = Boolean(prevEntry?.state.continuous);
    const sshTarget = resolveSshTarget(channel, targetId);

    const request: VoiceFastpathRequest = {
      text: inbound.text,
      channelId: channel.id,
      platform: channel.platform,
      targetId,
      senderId: inbound.senderId,
      ...(inbound.speaker
        ? {
            speakerId: inbound.speaker.id,
            speakerName: inbound.speaker.name,
            speakerRole: inbound.speaker.role,
          }
        : {}),
      explicitWake: inbound.explicitWake,
      ...(prevEntry ? { sessionState: prevEntry.state } : {}),
    };

    const startedAt = Date.now();
    let result: VoiceFastpathResult | undefined;
    try {
      result = await this.ctx.runVoiceFastpath(request, {
        onAck: ackText => {
          this.enqueueActionAck(channel.id, targetId, ackText);
        },
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.warn(`[xiaoai-fastpath] ${channel.id}/${targetId}: ${msg}`);
      return undefined;
    }

    if (this.ctx.isClosing()) return undefined;

    if (
      inbound.speaker?.role === 'member'
      && result?.handled
      && (!result.plugin || !MEMBER_ALLOWED_PLUGINS.has(result.plugin))
    ) {
      console.warn(
        `[xiaoai-fastpath] blocked member access to plugin "${result.plugin ?? 'unknown'}" for ${channel.id}/${targetId}`,
      );
      return { ok: false, action: 'voice_fastpath_denied' };
    }

    if (!result?.handled) {
      if (wasContinuous && inbound.explicitWake) {
        this.clearFastpathSession(channel.id, targetId);
        if (sshTarget) {
          await setXiaoaiSpeakerLed(sshTarget, 'think', this.deps?.sshRunner).catch(() => {});
        }
        return undefined;
      }
      if (wasContinuous && !inbound.explicitWake) {
        if (sshTarget) {
          await this.armContinuousCapture(channel.id, sshTarget, {
            discardMs: 0,
            refreshLed: true,
            allowDuringTranscribe: true,
          });
        }
        return { ok: true, action: 'voice_fastpath_ignored' };
      }
      if (prevEntry && !wasContinuous) {
        this.clearFastpathSession(channel.id, targetId);
      }
      return undefined;
    }

    this.applyFastpathResultState(channel.id, targetId, prevEntry, result);

    const dataObj = asRecord(result.data);
    const speech = result.speech?.trim() || undefined;
    const isContinuousNow = !result.clearSessionState && this.isContinuousFastpathActive(channel.id, targetId);
    const followUp = Boolean(result.followUp || isContinuousNow);

    let recordedMessageId: string | undefined;
    const shouldRecord = dataObj?.recordTurn !== false && Boolean(speech);
    if (shouldRecord && speech && this.ctx.coordinator.recordFastpathTurn) {
      const replyId = randomUUID();
      this.ctx.markMessageDelivered(replyId, Number.MAX_SAFE_INTEGER);
      const inboundOrigin: MessageOrigin = {
        channel: channel.platform,
        channelId: channel.id,
        accountId: channel.accountId,
        conversationId: targetId,
        senderId: inbound.senderId,
        ...(inbound.speaker
          ? { speakerId: inbound.speaker.id, speakerName: inbound.speaker.name, speakerRole: inbound.speaker.role }
          : {}),
        replyToMessageId: inbound.externalId,
        replyWebhook: inbound.replyWebhook,
        contextToken: inbound.contextToken,
      };
      try {
        const recorded = await Promise.resolve(this.ctx.coordinator.recordFastpathTurn({
          channelId: channel.id,
          senderId: inbound.senderId,
          senderName: inbound.senderName,
          userText: inbound.text,
          replyText: `${speech} ${followUp ? '[[LISTEN]]' : '[[END]]'}`,
          pluginName: result.plugin ?? prevEntry?.pluginName ?? 'voice-fastpath',
          action: result.action ?? 'handled',
          latencyMs: Math.max(0, Date.now() - startedAt),
          requestId,
          replyId,
          origin: inboundOrigin,
        }));
        if (recorded?.replyMessage?.id) {
          this.ctx.markMessageDelivered(recorded.replyMessage.id, Number.MAX_SAFE_INTEGER);
        }
        recordedMessageId = recorded?.userMessage?.id;
      } catch {
        this.ctx.clearMessageDelivered(replyId);
      }
    }

    const followUpWaitMs = result.followUpWaitMs ?? (isContinuousNow ? DEFAULT_CONTINUOUS_CAPTURE_WAIT_MS : 10_000);
    if (speech) {
      if (isContinuousNow) {
        // Pause idle-expiry countdown until entry/response speech finishes playing.
        this.clearFastpathExpiryTimer(sessionKey);
      }
      this.enqueueDirectSpeech(channel.id, targetId, speech, {
        followUpWaitMs: followUp ? followUpWaitMs : undefined,
        discardMs: 150,
        endSilenceMs: isContinuousNow ? Math.min(this.deps?.kwsEndSilenceMs ?? 280, 280) : undefined,
        maxUtteranceMs: isContinuousNow ? DEFAULT_CONTINUOUS_MAX_UTTERANCE_MS : undefined,
        continuous: isContinuousNow,
        ledRefreshed: dataObj?.ledRefreshed === true,
        replyToMessageId: inbound.externalId,
        replyWebhook: inbound.replyWebhook,
        contextToken: inbound.contextToken,
      });
    } else if (followUp && sshTarget) {
      if (isContinuousNow) {
        await this.armContinuousCapture(channel.id, sshTarget, {
          discardMs: 0,
          refreshLed: dataObj?.ledRefreshed !== true,
          allowDuringTranscribe: true,
        });
      } else if (this.kwsMonitor) {
        const entered = this.enterFollowUpCapture(channel.id, sshTarget.id, {
          waitMs: followUpWaitMs,
          discardMs: 0,
          allowDuringTranscribe: true,
        });
        if (entered && dataObj?.ledRefreshed !== true) {
          await setXiaoaiSpeakerLed(sshTarget, 'listen', this.deps?.sshRunner);
        }
      }
    } else if (result.clearSessionState && sshTarget) {
      await setXiaoaiSpeakerLed(sshTarget, 'off', this.deps?.sshRunner).catch(() => {});
    }

    this.handleFastpathMeasureHooks(channel.id, targetId, result);

    return {
      ok: result.ok ?? true,
      action: result.action ?? 'voice_fastpath',
      ...(recordedMessageId ? { messageId: recordedMessageId } : {}),
    };
  }

  private stopWatchEntry(
    watchMap: Map<string, { sessionId: string; stop: () => void }>,
    key: string,
  ): void {
    const existing = watchMap.get(key);
    if (existing) {
      existing.stop();
      watchMap.delete(key);
    }
  }

  private handleFastpathMeasureHooks(
    channelId: string,
    targetId: string,
    result: VoiceFastpathResult | undefined,
  ): void {
    if (!result) return;
    const key = `${channelId}:${targetId}`;
    const dataObj = asRecord(result.data);
    const announcedId = typeof dataObj?.announcedMeasureSessionId === 'string'
      ? dataObj.announcedMeasureSessionId.trim()
      : '';
    if (announcedId) {
      this.announcedMeasureSessions.set(announcedId, Date.now());
      if (this.healthMeasureWatches.get(key)?.sessionId === announcedId) {
        this.stopWatchEntry(this.healthMeasureWatches, key);
      }
    }
    if (result.plugin === 'health-scale' && result.action === 'measure-stop') {
      this.stopWatchEntry(this.healthMeasureWatches, key);
    }
    const watchId = typeof dataObj?.watchMeasureSessionId === 'string'
      ? dataObj.watchMeasureSessionId.trim()
      : '';
    if (watchId) {
      const timeoutSec = Number(dataObj?.timeoutSec ?? 45);
      this.startHealthMeasureWatch(channelId, targetId, watchId, Number.isFinite(timeoutSec) ? timeoutSec : 45);
    }

    if (result.plugin === 'laifen' && result.action === 'monitor-stop') {
      this.stopWatchEntry(this.laifenMonitorWatches, key);
    }
    const watchBrushId = typeof dataObj?.watchBrushSessionId === 'string'
      ? dataObj.watchBrushSessionId.trim()
      : '';
    if (watchBrushId) {
      const timeoutSec = Number(dataObj?.timeoutSec ?? 360);
      this.startLaifenMonitorWatch(channelId, targetId, watchBrushId, Number.isFinite(timeoutSec) ? timeoutSec : 360);
    }
  }

  private startPluginSessionWatch(opts: {
    watchMap: Map<string, { sessionId: string; stop: () => void }>;
    announcedMap: BoundedMap<string, number>;
    channelId: string;
    targetId: string;
    sessionId: string;
    timeoutSec: number;
    minTimeoutSec: number;
    maxTimeoutSec: number;
    extraDeadlineMs: number;
    pollIntervalMs: number;
    plugin: string;
    pollEvent: string;
    sessionIdField: string;
    activePhases: readonly string[];
    cs80Scene: 'weighing_scale' | 'managing_laifen';
    completedUserText: string;
    completedAction: string;
    logTag: string;
  }): void {
    if (this.ctx.isClosing() || !opts.sessionId || opts.announcedMap.has(opts.sessionId)) {
      return;
    }
    const key = `${opts.channelId}:${opts.targetId}`;
    const existing = opts.watchMap.get(key);
    if (existing?.sessionId === opts.sessionId) return;
    existing?.stop();

    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const entry = {
      sessionId: opts.sessionId,
      stop: () => {
        stopped = true;
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (opts.watchMap.get(key) === entry) {
          opts.watchMap.delete(key);
        }
      },
    };
    opts.watchMap.set(key, entry);

    const startedAt = Date.now();
    let deadline = startedAt
      + Math.min(opts.maxTimeoutSec, Math.max(opts.minTimeoutSec, opts.timeoutSec)) * 1000
      + opts.extraDeadlineMs;

    void (async () => {
      try {
        while (!stopped && !this.ctx.isClosing() && Date.now() <= deadline) {
          await new Promise<void>((resolve) => {
            timer = setTimeout(() => {
              timer = undefined;
              resolve();
            }, opts.pollIntervalMs);
            timer.unref?.();
          });
          if (stopped || this.ctx.isClosing()) break;

          const pollRes = await this.ctx.runVoiceFastpath({
            text: '',
            channelId: opts.channelId,
            platform: 'xiaoai',
            targetId: opts.targetId,
            allowedPlugins: [opts.plugin],
            sessionState: {
              event: opts.pollEvent,
              [opts.sessionIdField]: opts.sessionId,
            },
          }).catch(() => undefined);

          if (stopped || this.ctx.isClosing() || !pollRes?.handled) break;

          const dataObj = asRecord(pollRes.data);
          const nextTimeout = Number(dataObj?.timeoutSec);
          if (Number.isFinite(nextTimeout) && nextTimeout > 0) {
            const extended = startedAt
              + Math.min(opts.maxTimeoutSec, Math.max(opts.minTimeoutSec, nextTimeout)) * 1000
              + opts.extraDeadlineMs;
            if (extended > deadline) {
              deadline = extended;
            }
          }

          const phase = String(dataObj?.phase ?? '');
          if (opts.activePhases.includes(phase)) {
            continue;
          }

          entry.stop();
          pushCs80Scene(
            { scene: opts.cs80Scene, phase: 'end', tailSec: phase === 'completed' ? 1.2 : 0 },
            { skipWhenMocked: Boolean(this.deps?.sshRunner) },
          );
          if (phase === 'superseded' || opts.announcedMap.has(opts.sessionId)) {
            break;
          }
          opts.announcedMap.set(opts.sessionId, Date.now());

          const speech = pollRes.speech?.trim();
          if (!speech) break;

          if (phase === 'completed' && this.ctx.coordinator.recordFastpathTurn) {
            const replyId = randomUUID();
            this.ctx.markMessageDelivered(replyId, Number.MAX_SAFE_INTEGER);
            try {
              const ch = this.ctx.coordinator.store.getImChannel(opts.channelId);
              const recorded = await Promise.resolve(this.ctx.coordinator.recordFastpathTurn({
                channelId: opts.channelId,
                senderId: opts.targetId,
                senderName: opts.targetId,
                userText: opts.completedUserText,
                replyText: `${speech} [[END]]`,
                pluginName: opts.plugin,
                action: opts.completedAction,
                latencyMs: 0,
                replyId,
                origin: {
                  channel: ch.platform,
                  channelId: ch.id,
                  accountId: ch.accountId,
                  conversationId: opts.targetId,
                  senderId: opts.targetId,
                },
              }));
              if (recorded?.replyMessage?.id) {
                this.ctx.markMessageDelivered(recorded.replyMessage.id, Number.MAX_SAFE_INTEGER);
              }
            } catch {
              this.ctx.clearMessageDelivered(replyId);
            }
          }

          this.enqueueDirectSpeech(opts.channelId, opts.targetId, speech);
          break;
        }
      } catch (err) {
        console.warn(`[${opts.logTag}] ${opts.channelId}/${opts.targetId}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        entry.stop();
      }
    })();
  }

  private startHealthMeasureWatch(
    channelId: string,
    targetId: string,
    sessionId: string,
    timeoutSec = 45,
  ): void {
    this.startPluginSessionWatch({
      watchMap: this.healthMeasureWatches,
      announcedMap: this.announcedMeasureSessions,
      channelId,
      targetId,
      sessionId,
      timeoutSec,
      minTimeoutSec: 10,
      maxTimeoutSec: 120,
      extraDeadlineMs: 8_000,
      pollIntervalMs: Math.max(20, this.deps?.measurePollIntervalMs ?? 1_500),
      plugin: 'health-scale',
      pollEvent: 'measure_poll',
      sessionIdField: 'watchMeasureSessionId',
      activePhases: ['scanning', 'connecting', 'measuring'],
      cs80Scene: 'weighing_scale',
      completedUserText: '[体脂秤实测同步]',
      completedAction: 'measure-completed',
      logTag: 'xiaoai-health-watch',
    });
  }

  private startLaifenMonitorWatch(
    channelId: string,
    targetId: string,
    sessionId: string,
    timeoutSec = 360,
  ): void {
    this.startPluginSessionWatch({
      watchMap: this.laifenMonitorWatches,
      announcedMap: this.announcedBrushSessions,
      channelId,
      targetId,
      sessionId,
      timeoutSec,
      minTimeoutSec: 15,
      maxTimeoutSec: 600,
      extraDeadlineMs: 15_000,
      pollIntervalMs: Math.max(20, this.deps?.measurePollIntervalMs ?? 2_000),
      plugin: 'laifen',
      pollEvent: 'brushing_poll',
      sessionIdField: 'watchBrushSessionId',
      activePhases: ['scanning', 'connecting', 'monitoring', 'reconnecting'],
      cs80Scene: 'managing_laifen',
      completedUserText: '[刷牙实测同步]',
      completedAction: 'monitor-completed',
      logTag: 'xiaoai-laifen-watch',
    });
  }

  private async handleKwsCaptureCancel(event: {
    channel: ImChannelConfig;
    target: XiaoaiSshTarget;
    reason: 'cancel' | 'timeout' | 'empty' | 'speaker_rejected' | 'audio_gate_rejected' | 'error';
    explicitWake?: boolean;
  }): Promise<void> {
    const expired = this.expireFastpathSessionIfNeeded(event.channel.id, event.target.id);
    if (expired?.state.continuous) {
      this.announceContinuousTimeoutExit(event.channel.id, event.target.id, expired);
      return;
    }
    if ((event.reason === 'cancel' || event.reason === 'timeout') && !this.isContinuousFastpathActive(event.channel.id, event.target.id)) {
      this.clearFastpathSession(event.channel.id, event.target.id);
    }
    if (!this.ctx.isClosing() && this.speakerEnroll.isActive(event.channel.id, event.target.id)) {
      const enrollAction = this.speakerEnroll.handleCaptureTimeoutOrEmpty(
        event.channel.id,
        event.target.id,
        event.reason === 'empty' ? 'empty' : 'timeout',
      );
      if (enrollAction.action === 'rearm') {
        const enrollWaitMs = this.deps?.speakerEnrollWaitMs ?? 15_000;
        if (enrollAction.speakHint) {
          this.notifyCs80Voice({ phase: 'idle' });
          this.enqueueDirectSpeech(event.channel.id, event.target.id, enrollAction.speakHint, {
            followUpWaitMs: enrollWaitMs,
            discardMs: 120,
          });
          return;
        }
        const entered = this.enterFollowUpCapture(event.channel.id, event.target.id, {
          waitMs: enrollWaitMs,
          discardMs: 0,
          allowDuringTranscribe: true,
        });
        if (entered) {
          await setXiaoaiSpeakerLed(event.target, 'listen', this.deps?.sshRunner);
          return;
        }
      } else if (enrollAction.action === 'cancelled') {
        this.notifyCs80Voice({ phase: 'idle' });
        this.enqueueDirectSpeech(event.channel.id, event.target.id, enrollAction.prompt);
        return;
      }
    }
    if (!this.ctx.isClosing() && this.isContinuousFastpathActive(event.channel.id, event.target.id)) {
      const gateRejected = event.reason === 'speaker_rejected' || event.reason === 'audio_gate_rejected';
      if (event.explicitWake && !gateRejected) {
        this.clearFastpathSession(event.channel.id, event.target.id);
        this.notifyCs80Voice({ phase: 'listening', keyword: '你好星期五', followUp: false });
        await handleXiaoaiKeywordWake({
          channel: event.channel,
          target: event.target,
          keyword: '你好星期五',
          chime: true,
          sshRunner: this.deps?.sshRunner,
        });
        this.enterFollowUpCapture(event.channel.id, event.target.id, {
          waitMs: this.deps?.kwsMaxWaitSpeechMs ?? 4_500,
          discardMs: this.deps?.kwsChimeDiscardMs ?? 320,
        });
        return;
      }
      const armed = await this.armContinuousCapture(event.channel.id, event.target, {
        discardMs: 0,
        refreshLed: !gateRejected,
        allowDuringTranscribe: true,
      });
      if (armed) return;
    }
    this.notifyCs80Voice({ phase: 'idle' });
    await setXiaoaiSpeakerLed(event.target, 'off', this.deps?.sshRunner);
  }

  private getSpeakerManager(): XiaoaiSpeakerManager {
    if (this.speakerManager && this.speakerDepsRef !== this.deps) {
      this.speakerManager.close();
      this.speakerManager = undefined;
    }
    if (!this.speakerManager) {
      this.speakerDepsRef = this.deps;
      this.speakerManager = new XiaoaiSpeakerManager({
        homeDir: this.ctx.homeDir,
        speakerModelsDir: this.deps?.speakerModelsDir,
        registryPath: this.deps?.speakerRegistryPath,
        extractorFactory: this.deps?.speakerExtractorFactory,
        fetchImpl: this.deps?.fetchImpl,
      });
    }
    return this.speakerManager;
  }

  private isSpeakerGateEnforced(channel: ImChannelConfig): boolean {
    const opts = parseXiaoaiApiOptions(channel.apiBase);
    return this.getSpeakerManager().isVerificationActive({ speakerVerify: opts.speakerVerify });
  }

  private launchEnrollmentSession(
    channel: ImChannelConfig,
    targetId: string,
    sessionId: string,
    needsDownload: boolean,
  ): XiaoaiEnrollSessionSnapshot {
    const enrollWaitMs = this.deps?.speakerEnrollWaitMs ?? 15_000;
    const manager = this.getSpeakerManager();
    if (!needsDownload) {
      const activated = this.speakerEnroll.activateSession(sessionId);
      if (activated) {
        this.enqueueDirectSpeech(channel.id, targetId, activated.prompt, {
          followUpWaitMs: enrollWaitMs,
          discardMs: 120,
        });
        return activated.snapshot;
      }
    }

    const snapshot = this.speakerEnroll.getStatus(sessionId)!;
    this.enqueueDirectSpeech(channel.id, targetId, snapshot.message);
    void (async () => {
      try {
        await manager.ensureModelReady(this.ctx.shutdownSignal);
        if (this.ctx.isClosing()) return;
        const current = this.speakerEnroll.getStatus(sessionId);
        if (!current || current.status !== 'preparing_model') return;
        const activated = this.speakerEnroll.activateSession(sessionId);
        if (activated) {
          this.enqueueDirectSpeech(channel.id, targetId, activated.prompt, {
            followUpWaitMs: enrollWaitMs,
            discardMs: 120,
          });
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : '声纹模型下载失败';
        const failed = this.speakerEnroll.failSession(sessionId, msg);
        if (!this.ctx.isClosing() && failed) {
          this.enqueueDirectSpeech(
            channel.id,
            targetId,
            '声纹模型下载失败，请检查网络或用命令行下载后再试。',
          );
        }
      }
    })();
    return snapshot;
  }

  private async tryHandleSpeakerVoice(
    channel: ImChannelConfig,
    inbound: ImInboundMessage,
  ): Promise<{ ok: boolean; action: string } | undefined> {
    const targetId = inbound.target ?? inbound.senderId;
    const manager = this.getSpeakerManager();

    if (this.speakerEnroll.isActive(channel.id, targetId)) {
      const enrollWaitMs = this.deps?.speakerEnrollWaitMs ?? 15_000;
      const activeSnap = this.speakerEnroll.getActive(channel.id, targetId);
      const existingProfile = activeSnap ? manager.findProfile(activeSnap.speakerName) : undefined;
      const stepRes = this.speakerEnroll.processSample({
        channelId: channel.id,
        targetId,
        samples: inbound.samples,
        sampleRate: inbound.sampleRate,
        transcript: inbound.text,
        extractor: (s, sr) => manager.extractEmbedding(s, sr),
        existingProfile,
        minEnrollDurationMs: this.deps?.speakerMinEnrollMs,
      });

      if (stepRes.outcome === 'cancelled' || stepRes.outcome === 'failed') {
        this.enqueueDirectSpeech(channel.id, targetId, stepRes.prompt);
        return {
          ok: true,
          action: stepRes.outcome === 'cancelled' ? 'voice_enroll_cancelled' : 'voice_enroll_failed',
        };
      }
      if (stepRes.outcome === 'retry' || stepRes.outcome === 'next_step') {
        this.enqueueDirectSpeech(channel.id, targetId, stepRes.prompt, {
          followUpWaitMs: enrollWaitMs,
          discardMs: 120,
        });
        return {
          ok: true,
          action: stepRes.outcome === 'retry' ? 'voice_enroll_retry' : 'voice_enroll_next_step',
        };
      }
      if (stepRes.outcome === 'ready_to_save') {
        try {
          const saved = manager.enrollEmbeddings({
            name: stepRes.session.speakerName,
            role: stepRes.session.role,
            mode: stepRes.session.mode,
            embeddings: stepRes.embeddings,
          });
          const status = manager.getStatus();
          const doneMsg = `已保存${saved.name}的声纹，当前共有${status.profiles.length}个已录入声纹。`;
          this.speakerEnroll.completeSession(stepRes.session.sessionId, saved.id, doneMsg);
          this.enqueueDirectSpeech(channel.id, targetId, doneMsg);
          return { ok: true, action: 'voice_enroll_completed' };
        } catch (error) {
          const errMsg = error instanceof Error ? error.message : '声纹保存失败';
          this.speakerEnroll.failSession(stepRes.session.sessionId, errMsg);
          this.enqueueDirectSpeech(channel.id, targetId, '声纹保存失败，请稍后重试。');
          return { ok: false, action: 'voice_enroll_failed' };
        }
      }
    }

    const cmd = parseSpeakerVoiceCommand(inbound.text);
    if (!cmd) return undefined;

    if (cmd.kind === 'whoami') {
      const status = manager.getStatus();
      let reply: string;
      if (inbound.speaker) {
        reply = `你是${inbound.speaker.name}。`;
      } else if (status.profiles.length === 0) {
        reply = '目前还没有录入任何声纹，你可以说录入我的声纹。';
      } else if (!status.enabled) {
        reply = '声纹识别当前已暂停，请通过主人终端或管理后台重新开启。';
      } else {
        reply = '当前暂未匹配到你的声纹，请先由主人为你录入声纹。';
      }
      this.enqueueDirectSpeech(channel.id, targetId, reply);
      return { ok: true, action: 'voice_whoami' };
    }

    const profiles = manager.listProfiles();
    const isVerifiedOwner = inbound.speaker?.role === 'owner';

    if (cmd.kind === 'enroll') {
      const targets = parseXiaoaiSshTargets(channel.apiBase);
      const apiOpts = parseXiaoaiApiOptions(channel.apiBase);
      if (targets.length === 0 || !apiOpts.kws) {
        this.enqueueDirectSpeech(
          channel.id,
          targetId,
          '当前小爱频道还没有开启本地语音识别（kws=1），暂时不能直接通过语音录入声纹。',
        );
        return { ok: true, action: 'voice_enroll_unsupported' };
      }

      if (profiles.length > 0 && !isVerifiedOwner) {
        this.enqueueDirectSpeech(channel.id, targetId, '只有主人本人或命令行可以重新录入主人声纹或新增成员声纹。');
        return { ok: true, action: 'voice_enroll_denied' };
      }

      this.clearFastpathSession(channel.id, targetId);

      const speakerName = (
        cmd.targetName?.trim()
        || inbound.speaker?.name
        || (profiles.length === 0 ? '主人' : `成员${profiles.length + 1}`)
      ).slice(0, 40);
      const existing = manager.findProfile(speakerName);
      if (existing?.role === 'owner' && !isVerifiedOwner) {
        this.enqueueDirectSpeech(channel.id, targetId, '只有主人本人或命令行可以重新录入主人声纹。');
        return { ok: true, action: 'voice_enroll_denied' };
      }
      const role: 'owner' | 'member' = existing?.role
        ?? (profiles.length === 0 || speakerName === '主人' ? 'owner' : 'member');
      const effectiveMode: 'replace' | 'append' = cmd.mode === 'append' && existing ? 'append' : 'replace';

      const preparing = this.speakerEnroll.createPreparingSession({
        channelId: channel.id,
        targetId,
        speakerName,
        role,
        mode: effectiveMode,
      });
      this.launchEnrollmentSession(channel, targetId, preparing.sessionId, !manager.isModelReady());
      return { ok: true, action: 'voice_enroll_started' };
    }

    if (cmd.kind === 'list') {
      if (profiles.length > 0 && !isVerifiedOwner) {
        this.enqueueDirectSpeech(channel.id, targetId, '只有主人本人或命令行可以查看声纹列表。');
        return { ok: true, action: 'voice_list_denied' };
      }
      const status = manager.getStatus();
      const reply = status.profiles.length === 0
        ? '当前还没有录入任何声纹。'
        : `已录入${status.profiles.length}个声纹：${status.profiles.map(p => (p.role === 'owner' ? `${p.name}（主人）` : p.name)).join('、')}。声纹识别当前已${status.active ? '开启' : '暂停'}。`;
      this.enqueueDirectSpeech(channel.id, targetId, reply);
      return { ok: true, action: 'voice_list' };
    }

    if (cmd.kind === 'remove') {
      if (!isVerifiedOwner) {
        this.enqueueDirectSpeech(channel.id, targetId, '只有主人本人或命令行可以删除主人声纹或成员声纹。');
        return { ok: true, action: 'voice_remove_denied' };
      }
      const targetName = cmd.targetName?.trim() || inbound.speaker?.name;
      if (!targetName) {
        this.enqueueDirectSpeech(channel.id, targetId, '请说出要删除谁的声纹，比如删除小明的声纹。');
        return { ok: true, action: 'voice_remove_missing_target' };
      }
      const found = manager.findProfile(targetName);
      if (!found) {
        this.enqueueDirectSpeech(channel.id, targetId, `没有找到名为${targetName}的声纹。`);
        return { ok: true, action: 'voice_remove_not_found' };
      }
      const res = manager.removeSpeaker(found.id);
      const reply = res.remaining === 0
        ? `已删除${found.name}的声纹，当前已没有已录入声纹。`
        : `已删除${found.name}的声纹，还剩${res.remaining}个声纹。`;
      this.enqueueDirectSpeech(channel.id, targetId, reply);
      return { ok: true, action: 'voice_removed' };
    }

    if (cmd.kind === 'clear') {
      if (!isVerifiedOwner) {
        this.enqueueDirectSpeech(channel.id, targetId, '只有主人或命令行可以清空全部声纹。');
        return { ok: true, action: 'voice_clear_denied' };
      }
      const res = manager.clearSpeakers();
      const reply = res.cleared === 0
        ? '当前本来就没有录入声纹。'
        : `已清空全部${res.cleared}个声纹。`;
      this.enqueueDirectSpeech(channel.id, targetId, reply);
      return { ok: true, action: 'voice_cleared' };
    }

    if (cmd.kind === 'toggle') {
      if (!isVerifiedOwner) {
        this.enqueueDirectSpeech(channel.id, targetId, '只有主人或命令行可以开关或暂停声纹识别。');
        return { ok: true, action: 'voice_toggle_denied' };
      }
      const status = manager.configure({ enabled: cmd.enabled });
      let reply: string;
      if (!cmd.enabled) {
        reply = '已暂停声纹识别。';
      } else if (status.profiles.length === 0) {
        reply = '声纹开关已打开，但还没有录入声纹，你可以说录入我的声纹。';
      } else if (!status.modelReady) {
        reply = '声纹开关已打开，首次录入时会自动下载声纹模型。';
      } else {
        reply = '已开启声纹识别。';
      }
      this.enqueueDirectSpeech(channel.id, targetId, reply);
      return { ok: true, action: 'voice_toggled' };
    }

    return undefined;
  }

  private async waitForCaptureIdle(channelId: string, targetId: string, maxWaitMs = 10_000): Promise<void> {
    const deadline = Date.now() + maxWaitMs;
    while (!this.ctx.isClosing() && this.kwsMonitor?.isCapturing(channelId, targetId) && Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 60);
        timer.unref();
      });
    }
  }

  private hasNewerSpeakerUserMessage(msg: ChatMessage): boolean {
    const route = msg.origin;
    if (!route?.channelId || !route.conversationId) return false;
    let replyToSeq = msg.seq;
    if (msg.replyTo) {
      try {
        replyToSeq = this.ctx.coordinator.store.conversation.get(msg.replyTo).seq;
      } catch {
        replyToSeq = msg.seq;
      }
    }
    const items = this.ctx.coordinator.store.conversation.history(undefined, 16).items;
    return items.some((item) =>
      item.role === 'user'
      && item.seq > replyToSeq
      && item.origin?.channel === 'xiaoai'
      && item.origin.channelId === route.channelId
      && item.origin.conversationId === route.conversationId);
  }

  private isBackgroundTaskDeliveryMessage(msg: ChatMessage): boolean {
    if (!msg.taskIds?.length) return false;
    return msg.taskIds.some((taskId) => {
      try {
        const task = this.ctx.coordinator.store.get(taskId);
        return ['completed', 'failed', 'paused', 'cancelled'].includes(task.status) || Boolean(task.pendingQuestion);
      } catch {
        return false;
      }
    });
  }

  private isLiveCallEnabledForChannel(channel: ImChannelConfig): boolean {
    if (!channel.enabled || channel.platform !== 'xiaoai') return false;
    const opts = parseXiaoaiApiOptions(channel.apiBase);
    if (opts.liveCall === false) return false;
    const envRaw = resolveEnv('FRIDAY_XIAOAI_LIVE_CALL')?.trim().toLowerCase();
    if (envRaw === '0' || envRaw === 'false' || envRaw === 'off') return false;
    if (this.deps?.kwsRecognizerFactory && !this.deps?.liveCallSessionFactory) {
      return false;
    }
    return true;
  }

  private buildLiveCallSystemPrompt(speaker?: XiaoaiMatchedSpeaker): string {
    const nowText = new Date().toLocaleString('zh-CN', {
      timeZone: 'Asia/Shanghai',
      hour12: false,
    });
    const speakerLine = speaker
      ? `当前对话用户：${speaker.name}（${speaker.role === 'owner' ? '主人' : '家庭成员'}）。`
      : '当前对话用户：主人。';
    const contextLines: string[] = [];
    try {
      const memories = this.ctx.coordinator?.store?.listMemories?.({ includeSuperseded: false, limit: 5 }) ?? [];
      for (const m of memories.slice(0, 4)) {
        const snippet = String(m.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 72);
        if (snippet) {
          contextLines.push(`- [记忆/${m.topic}] ${snippet}`);
        }
      }
      const hist = this.ctx.coordinator?.store?.conversation?.history?.(undefined, 8)?.items ?? [];
      for (const item of hist.slice(-4)) {
        if (item.role !== 'user' && item.role !== 'assistant') continue;
        const clean = stripXiaoaiDialogDirective(item.text).text.replace(/\s+/g, ' ').trim().slice(0, 72);
        if (clean) {
          contextLines.push(`- [${item.role === 'user' ? '用户' : '星期五'}] ${clean}`);
        }
      }
    } catch {
      // Ignore context lookup failures in minimal test stubs
    }
    const contextBlock = contextLines.length > 0
      ? `\n近期背景参考（总览）：\n${contextLines.join('\n').slice(0, 800)}`
      : '';
    return [
      '你是“星期五”（Friday），主人的本地个人 AI 助手，正在通过客厅小爱音箱与用户进行实时全双工语音通话。',
      `当前本地时间：${nowText}。`,
      speakerLine,
      '回复要求：',
      '1. 始终严格使用标准自然的简体中文普通话口语回答，保持亲切轻快的年轻女声语感，语速平稳适中、吐字清晰，不要急促也不要带外语腔；无论听起来像什么语言、短句或含英文单词，都绝对禁止切换到英语、西班牙语等其他语种回复；通常 1 到 3 句话，不念 Markdown 符号、代码块、网址或多余客套。',
      '2. 凡涉及控制智能家居（灯、空调、鱼缸灯、电视、体脂秤、牙刷、九号电动车、音乐播放、摄像头物理遮挡/云台/抓拍/迎宾等）、读写长期记忆、设置提醒、查天气、查状态或任何“为什么失败/没打招呼/去排查一下/看日志”的问题，都必须先调用 `run_friday_command` 工具并把用户的完整要求传入 `command`；操控电视（如影视仓、历史记录、按确认键）时务必在 `command` 中保留「电视」上下文，不要简化成模糊的「播放《……》」。若本次操作属于设备控制、写入或耗时操作（如开关电视、灯、空调、鱼缸灯、拍照/转摄像头、找手机响铃、设提醒等），调用 `run_friday_command` 的同时先自然简短地口头应一声正在处理（如“好的，开始关闭电视”），绝对不要提前宣称已经完成；纯只读快速查询（如查电量、查温度、查状态）则等工具返回后直接报结果。',
      '3. 绝对诚实铁律：未调用 `run_friday_command` 并收到明确返回前，严禁宣称操作已关闭/已切换/已执行，严禁编造“网络延迟/系统同步延迟”等借口，也严禁嘴上承诺“我立刻去核查日志”却不调用工具；工具返回后再简洁口头播报最终结果（如“电视已经关机”）；若听到的内容像误识别或没听清，先用简短半句话确认再执行。当工具返回较长排查报告时，只用 1 到 2 句大白话总结核心原因与结论，严禁照念英文字段名（如 greetedToday、awayResetMinutes、lastMotionAt 等）或代码路径。',
      '4. 进入通话的语音已通过本地声纹核验；若没听清或声音偏糊，请直接用简短中文回复一句“没听清，再说一遍”，切勿长时间静默不回；仅当明确是纯电视对白或旁人无关闲聊时才简短忽略，严禁切换外语追问。',
      '5. 当用户明确表示退下、挂断、结束通话、没事了、不用了、再见，或只说一句简短确认已说完时，简短告别后立即调用 `end_voice_call` 工具。',
      contextBlock,
    ].filter(Boolean).join('\n');
  }

  private async executeLiveCallCommand(
    channel: ImChannelConfig,
    target: XiaoaiSshTarget,
    command: string,
    speaker?: XiaoaiMatchedSpeaker,
  ): Promise<{
    ok: boolean;
    result: string;
    endCall?: boolean;
    silentEndCall?: boolean;
    endReason?: string;
    persisted?: boolean;
  }> {
    const cleanCmd = command.trim();
    if (!cleanCmd) {
      return { ok: false, result: '指令不能为空' };
    }
    if (isXiaoaiSilenceCommand(cleanCmd)) {
      await this.executeXiaoaiSilenceStop(channel, target.id, target.id, target);
      return { ok: true, result: '已停止播放', endCall: true, silentEndCall: true, endReason: 'silence_command' };
    }

    const prevEntry = this.getActiveFastpathSession(channel.id, target.id);
    const request: VoiceFastpathRequest = {
      text: cleanCmd,
      channelId: channel.id,
      platform: channel.platform,
      targetId: target.id,
      senderId: target.id,
      ...(speaker
        ? { speakerId: speaker.id, speakerName: speaker.name, speakerRole: speaker.role }
        : {}),
      explicitWake: true,
      ...(prevEntry ? { sessionState: prevEntry.state } : {}),
    };

    const startedAt = Date.now();
    const fastRes = await this.ctx.runVoiceFastpath(request).catch(() => undefined);
    if (fastRes?.handled) {
      if (speaker?.role === 'member' && (!fastRes.plugin || !MEMBER_ALLOWED_PLUGINS.has(fastRes.plugin))) {
        return { ok: false, result: '成员账号暂无权操作该设备或功能' };
      }
      this.applyFastpathResultState(channel.id, target.id, prevEntry, fastRes);
      this.handleFastpathMeasureHooks(channel.id, target.id, fastRes);
      const silentMusicAction = fastRes.plugin === 'music' && (fastRes.ok ?? true) && !fastRes.speech?.trim();
      const speech = fastRes.speech?.trim() || (silentMusicAction ? '已静默执行，音乐正在播放' : '已执行完成');
      let persisted = false;
      if (this.ctx.coordinator?.recordFastpathTurn) {
        const replyId = randomUUID();
        this.ctx.markMessageDelivered(replyId, Number.MAX_SAFE_INTEGER);
        const inboundOrigin: MessageOrigin = {
          channel: channel.platform,
          channelId: channel.id,
          accountId: channel.accountId,
          conversationId: target.id,
          senderId: target.id,
          ...(speaker ? { speakerId: speaker.id, speakerName: speaker.name, speakerRole: speaker.role } : {}),
        };
        try {
          const recorded = await Promise.resolve(this.ctx.coordinator.recordFastpathTurn({
            channelId: channel.id,
            senderId: target.id,
            senderName: target.id,
            userText: cleanCmd,
            replyText: `${speech} [[END]]`,
            pluginName: fastRes.plugin ?? prevEntry?.pluginName ?? 'voice-fastpath',
            action: fastRes.action ?? 'handled',
            latencyMs: Math.max(0, Date.now() - startedAt),
            requestId: `live-cmd:${randomUUID()}`,
            replyId,
            origin: inboundOrigin,
          }));
          persisted = true;
          if (recorded?.replyMessage?.id) {
            this.ctx.markMessageDelivered(recorded.replyMessage.id, Number.MAX_SAFE_INTEGER);
          }
        } catch {
          this.ctx.clearMessageDelivered(replyId);
        }
      }
      if (silentMusicAction) {
        return {
          ok: true,
          result: speech,
          ...(persisted ? { persisted: true } : {}),
          endCall: true,
          silentEndCall: true,
        };
      }
      return {
        ok: fastRes.ok ?? true,
        result: speech,
        ...(persisted ? { persisted: true } : {}),
        ...(fastRes.sessionState?.endLiveCall ? { endCall: true } : {}),
      };
    }

    if (typeof this.ctx.coordinator?.chat !== 'function') {
      return { ok: false, result: '主脑调度器暂不可用' };
    }

    const musicBefore = this.readMusicPlaybackState();
    const inboundOrigin: MessageOrigin = {
      channel: channel.platform,
      channelId: channel.id,
      accountId: channel.accountId,
      conversationId: target.id,
      senderId: target.id,
      ...(speaker ? { speakerId: speaker.id, speakerName: speaker.name, speakerRole: speaker.role } : {}),
    };
    const userMsg = this.ctx.coordinator.chat(`live-cmd:${randomUUID()}`, cleanCmd, [], inboundOrigin);
    if (!userMsg?.id) {
      return { ok: false, result: '指令提交失败' };
    }

    return await new Promise<{
      ok: boolean;
      result: string;
      endCall?: boolean;
      silentEndCall?: boolean;
      persisted?: boolean;
    }>((resolve) => {
      let settled = false;
      let unsubscribe: (() => void) | undefined;
      const finish = (text: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.liveCallReplyWaiters.delete(userMsg.id);
        try {
          unsubscribe?.();
        } catch {
          // Ignore
        }
        const clean = text.trim();
        const musicAfter = this.readMusicPlaybackState();
        const startedMusic = musicAfter?.status === 'playing'
          && (musicBefore?.status !== 'playing' || musicAfter.playEpoch !== musicBefore.playEpoch);
        resolve(clean
          ? {
              ok: true,
              result: clean,
              persisted: true,
              ...(startedMusic ? { endCall: true, silentEndCall: true } : {}),
            }
          : { ok: false, result: '主脑处理超时，未返回结果', persisted: true });
      };
      this.liveCallReplyWaiters.set(userMsg.id, { resolve: finish });

      if (typeof this.ctx.coordinator?.subscribeOutbound === 'function') {
        unsubscribe = this.ctx.coordinator.subscribeOutbound(() => {
          if (settled) return;
          const items = this.ctx.coordinator.store?.conversation?.history?.(undefined, 12)?.items ?? [];
          const reply = items.find(
            (m) => m.replyTo === userMsg.id && (m.status === 'completed' || m.status === 'failed' || m.status === 'interrupted'),
          );
          if (!reply) return;
          const fallbackTimer = setTimeout(() => {
            if (settled) return;
            this.ctx.markMessageDelivered(reply.id, Number.MAX_SAFE_INTEGER);
            const raw = (reply.text || reply.reason || '').trim();
            finish(stripXiaoaiDialogDirective(raw).text);
          }, 15);
          fallbackTimer.unref?.();
        });
      }

      const timer = setTimeout(() => finish(''), 25_000);
      timer.unref?.();
    });
  }

  private async startXiaoaiLiveCall(params: XiaoaiLiveCallStartParams): Promise<XiaoaiLiveCallController | undefined> {
    if (this.ctx.isClosing() || !this.isLiveCallEnabledForChannel(params.channel)) {
      return undefined;
    }
    const creds = await this.ctx.coordinator?.modelHub?.resolveGoogleApiCredentials?.().catch(() => undefined);
    if (!creds?.apiKey && !this.deps?.liveCallSessionFactory) {
      return undefined;
    }

    const systemPrompt = this.buildLiveCallSystemPrompt(params.wakeSpeaker);
    const model = resolveEnv('FRIDAY_XIAOAI_LIVE_MODEL')?.trim() || DEFAULT_GEMINI_LIVE_CALL_MODEL;
    const voiceName = resolveEnv('FRIDAY_XIAOAI_LIVE_VOICE')?.trim() || DEFAULT_GEMINI_LIVE_CALL_VOICE;
    const session = this.deps?.liveCallSessionFactory
      ? this.deps.liveCallSessionFactory({
          apiKey: creds?.apiKey ?? 'test-live-key',
          ...(creds?.baseUrl ? { baseUrl: creds.baseUrl } : {}),
          model,
          voiceName,
          systemPrompt,
        })
      : createGeminiLiveCallSession({
          apiKey: creds!.apiKey,
          ...(creds?.baseUrl ? { baseUrl: creds.baseUrl } : {}),
          model,
          voiceName,
          systemPrompt,
        });

    const player = this.deps?.livePlayerFactory
      ? this.deps.livePlayerFactory({ channelId: params.channel.id, target: params.target })
      : new XiaoaiLivePcmPlayer({
          channelId: params.channel.id,
          target: params.target,
          homeDir: this.ctx.homeDir,
          sshRunner: this.deps?.sshRunner,
          onLogError: (msg) => console.warn(`[xiaoai-live-player] ${params.channel.id}/${params.target.id}: ${msg}`),
        });

    const rawHandshakeMs = Number(resolveEnv('FRIDAY_XIAOAI_LIVE_HANDSHAKE_TIMEOUT_MS'));
    const handshakeTimeoutMs = Number.isFinite(rawHandshakeMs) && rawHandshakeMs >= 1_000 && rawHandshakeMs <= 15_000
      ? Math.round(rawHandshakeMs)
      : 5_000;
    let handshakeErr: string | undefined;
    let handshakeClose: string | undefined;
    session.setHandlers({
      onError: (msg) => {
        if (!handshakeErr && msg) handshakeErr = msg;
      },
      onClose: (code, reason) => {
        if (!handshakeClose) {
          handshakeClose = `close(code=${code ?? '-'}${reason ? `, ${reason}` : ''})`;
        }
      },
    });

    const ready = await session.waitUntilReady(handshakeTimeoutMs);
    if (!ready || this.ctx.isClosing()) {
      const detail = session.getFailureReason?.()
        || handshakeErr
        || handshakeClose
        || (this.ctx.isClosing() ? 'shutting_down' : `timeout after ${handshakeTimeoutMs}ms`);
      session.close();
      player.close();
      console.warn(`[xiaoai-live] ${params.channel.id}/${params.target.id}: handshake failed (${detail}), falling back to standard ASR+TTS`);
      return undefined;
    }

    const key = `${params.channel.id}:${params.target.id}`;
    const prevCall = this.activeLiveCalls.get(key);
    if (prevCall) {
      prevCall.close('superseded');
    }

    const cs80Opts = { skipWhenMocked: Boolean(this.deps?.sshRunner) };
    let lastPhase: 'listening' | 'thinking' | 'speaking' | 'idle' = 'idle';
    let controller!: XiaoaiLiveCallController;

    const liveAudioDecisionGate = this.deps?.audioDecisionGate
      ?? (creds?.apiKey ? this.getAudioDecisionGate() : undefined);

    controller = new XiaoaiLiveCallController({
      channel: params.channel,
      target: params.target,
      session,
      player,
      speakerGate: params.speakerGate,
      audioDecisionGate: liveAudioDecisionGate,
      getRecentTurns: () => this.collectRecentAudioDecisionTurns(),
      denoiserManager: params.denoiserManager,
      vad: params.vad,
      speechRmsThreshold: params.speechRmsThreshold,
      wakeDoa: params.wakeDoa,
      wakeSpeaker: params.wakeSpeaker,
      ambientRms: params.ambientRms,
      ...this.deps?.liveCallTimeouts,
      onLog: (msg) => console.log(`[xiaoai-live] ${params.channel.id}/${params.target.id}: ${msg}`),
      onPhaseChange: (phase) => {
        if (phase === lastPhase) return;
        const wasSpeaking = lastPhase === 'speaking';
        lastPhase = phase;
        if (wasSpeaking && phase !== 'speaking') {
          pushCs80Scene({ scene: 'speaking', phase: 'end', tailSec: 0 }, cs80Opts);
        }
        if (phase === 'listening') {
          this.notifyCs80Voice({
            phase: 'listening',
            keyword: params.keyword,
            speakerName: params.wakeSpeaker?.name,
            followUp: true,
          });
          void setXiaoaiSpeakerLed(params.target, 'listen', this.deps?.sshRunner);
        } else if (phase === 'thinking') {
          this.notifyCs80Voice({ phase: 'transcribing', keyword: params.keyword });
          void setXiaoaiSpeakerLed(params.target, 'think', this.deps?.sshRunner);
        } else if (phase === 'speaking') {
          pushCs80Scene(
            { scene: 'speaking', phase: 'start', channel: 'xiaoai', holdSec: 12, caption: '星期五正在实时语音通话…' },
            cs80Opts,
          );
        } else {
          this.notifyCs80Voice({ phase: 'idle' });
        }
      },
      onRunCommand: (command) => this.executeLiveCallCommand(params.channel, params.target, command, params.wakeSpeaker),
      onTurnTranscript: async ({ userText, assistantText, speaker, persistedViaTool }) => {
        if (persistedViaTool) return;
        if (!userText && !assistantText) return;
        if (!this.ctx.coordinator?.recordFastpathTurn) return;
        const replyId = randomUUID();
        this.ctx.markMessageDelivered(replyId, Number.MAX_SAFE_INTEGER);
        const inboundOrigin: MessageOrigin = {
          channel: params.channel.platform,
          channelId: params.channel.id,
          accountId: params.channel.accountId,
          conversationId: params.target.id,
          senderId: params.target.id,
          ...(speaker ? { speakerId: speaker.id, speakerName: speaker.name, speakerRole: speaker.role } : {}),
        };
        try {
          const recorded = await Promise.resolve(this.ctx.coordinator.recordFastpathTurn({
            channelId: params.channel.id,
            senderId: params.target.id,
            senderName: params.target.id,
            userText: userText || '[实时语音]',
            replyText: `${assistantText || '[实时语音回复]'} [[END]]`,
            pluginName: 'xiaoai-live',
            action: 'voice_call',
            requestId: `live-turn:${randomUUID()}`,
            replyId,
            origin: inboundOrigin,
          }));
          if (recorded?.replyMessage?.id) {
            this.ctx.markMessageDelivered(recorded.replyMessage.id, Number.MAX_SAFE_INTEGER);
          }
        } catch {
          this.ctx.clearMessageDelivered(replyId);
        }
      },
      onEnded: (reason) => {
        if (this.activeLiveCalls.get(key) === controller) {
          this.activeLiveCalls.delete(key);
        }
        pushCs80Scene({ scene: 'speaking', phase: 'end', tailSec: 0 }, cs80Opts);
        this.notifyCs80Voice({ phase: 'idle' });
        params.onEnded(reason);
        if (!this.ctx.isClosing()) {
          if (reason === 'silence_command') {
            void this.executeXiaoaiSilenceStop(params.channel, params.target.id, params.target.id, params.target);
            return;
          }
          if (this.isContinuousFastpathActive(params.channel.id, params.target.id)) {
            queueMicrotask(() => {
              void this.armContinuousCapture(params.channel.id, params.target, {
                discardMs: 0,
                refreshLed: true,
                allowDuringTranscribe: true,
              });
            });
          } else {
            void setXiaoaiSpeakerLed(params.target, 'off', this.deps?.sshRunner);
          }
        }
      },
    });

    this.activeLiveCalls.set(key, controller);
    return controller;
  }

  private resolvePrimaryRemoteXiaoaiTarget(
    preferredChannelId?: string,
    preferredTargetId?: string,
  ): { channel: ImChannelConfig; targetId: string; sshTarget?: XiaoaiSshTarget } | undefined {
    const channels = this.ctx.coordinator.store
      .listImChannels()
      .filter(ch => ch.enabled && ch.platform === 'xiaoai');
    const channel = preferredChannelId
      ? channels.find(ch => ch.id === preferredChannelId)
      : channels.find(ch => parseXiaoaiSshTargets(ch.apiBase).length > 0 && parseXiaoaiApiOptions(ch.apiBase).kws)
        ?? channels.find(ch => parseXiaoaiSshTargets(ch.apiBase).length > 0)
        ?? channels[0];
    if (!channel) return undefined;
    const sshTargets = parseXiaoaiSshTargets(channel.apiBase);
    const preferred = preferredTargetId?.trim() || channel.defaultTarget?.trim();
    const sshTarget = preferred
      ? sshTargets.find(t => t.id === preferred || t.userHost === preferred) ?? sshTargets[0]
      : sshTargets[0];
    const targetId = sshTarget?.id ?? preferred ?? 'default';
    return { channel, targetId, sshTarget };
  }

  private resolveRemoteOwnerSpeaker(): XiaoaiMatchedSpeaker | undefined {
    try {
      const status = this.getSpeakerManager().getStatus();
      const owner = status.profiles.find(p => p.role === 'owner') ?? status.profiles[0];
      if (!owner) return undefined;
      return {
        id: owner.id,
        name: owner.name,
        role: owner.role,
        score: 1,
      };
    } catch {
      return undefined;
    }
  }

  async notifyRemoteVoicePhase(
    phase: 'listening' | 'transcribing' | 'idle',
    options?: { channelId?: string; targetId?: string },
  ): Promise<void> {
    if (this.ctx.isClosing()) return;
    const resolved = this.resolvePrimaryRemoteXiaoaiTarget(options?.channelId, options?.targetId);
    if (!resolved) return;
    const { channel, targetId, sshTarget } = resolved;
    if (phase === 'listening') {
      bumpXiaoaiSpeechEpoch(channel.id, targetId);
      // Cancel any active room-mic follow-up capture so speaking into the remote
      // doesn't double-trigger XiaoAI's own microphone on the same utterance.
      this.kwsMonitor?.cancelFollowUpCapture(channel.id, targetId);
      if (this.readMusicPlaybackState()?.status === 'playing') {
        void this.ctx.runVoiceFastpath({
          text: '暂停音乐',
          channelId: channel.id,
          platform: channel.platform,
          targetId,
          senderId: targetId,
          explicitWake: true,
          allowedPlugins: ['music'],
        }).catch(() => undefined);
      }
      this.notifyCs80Voice({ phase: 'listening', keyword: '遥控器语音', followUp: false });
      if (sshTarget) {
        await setXiaoaiSpeakerLed(sshTarget, 'listen', this.deps?.sshRunner).catch(() => {});
      }
      return;
    }
    if (phase === 'transcribing') {
      this.notifyCs80Voice({ phase: 'transcribing', keyword: '遥控器语音' });
      if (sshTarget) {
        await setXiaoaiSpeakerLed(sshTarget, 'think', this.deps?.sshRunner).catch(() => {});
      }
      return;
    }
    this.notifyCs80Voice({ phase: 'idle' });
    if (sshTarget) {
      await setXiaoaiSpeakerLed(sshTarget, 'off', this.deps?.sshRunner).catch(() => {});
    }
  }

  async ingestRemoteVoiceUtterance(input: {
    text: string;
    samples?: Float32Array;
    sampleRate?: number;
    channelId?: string;
    targetId?: string;
  }): Promise<{ ok: boolean; action: string; reason?: string }> {
    if (this.ctx.isClosing()) return { ok: false, action: 'ignored', reason: 'closing' };
    const text = input.text.trim();
    if (!text) return { ok: false, action: 'ignored', reason: 'empty_text' };
    const resolved = this.resolvePrimaryRemoteXiaoaiTarget(input.channelId, input.targetId);
    if (!resolved) {
      console.warn('[tv-remote] No enabled xiaoai channel found for remote voice utterance');
      return { ok: false, action: 'ignored', reason: 'no_xiaoai_channel' };
    }
    const { channel, targetId, sshTarget } = resolved;
    this.notifyCs80Voice({ phase: 'idle' });
    try {
      const latest = this.ctx.coordinator.store.getImChannel(channel.id);
      if (latest.lastError !== undefined) {
        latest.lastError = undefined;
        latest.updatedAt = Date.now();
        this.ctx.coordinator.store.saveImChannel(latest);
      }
    } catch {
      // Channel may have been deleted concurrently
    }
    bumpXiaoaiSpeechEpoch(channel.id, targetId);
    const ownerSpeaker = this.resolveRemoteOwnerSpeaker();
    const res = await this.ctx.ingestMessage({
      channelId: channel.id,
      externalId: `${targetId}:tv-remote-${randomUUID()}`,
      senderId: targetId,
      senderName: targetId,
      target: targetId,
      text,
      explicitWake: true,
      ...(ownerSpeaker ? { speaker: ownerSpeaker } : {}),
      ...(input.samples ? { samples: input.samples, sampleRate: input.sampleRate ?? 16_000 } : {}),
    });
    if (!res.ok && sshTarget) {
      await setXiaoaiSpeakerLed(sshTarget, 'off', this.deps?.sshRunner).catch(() => {});
    }
    return res;
  }

  async transcribeRemoteVoiceLocal(
    samples: Float32Array,
    sampleRate: number,
    hotwords?: readonly string[],
  ): Promise<string | undefined> {
    if (this.ctx.isClosing()) return undefined;
    return this.kwsMonitor?.transcribeExternalUtterance(samples, sampleRate, hotwords, { localOnly: true });
  }

  speakRemoteVoiceNotice(
    text: string,
    options?: { channelId?: string; targetId?: string },
  ): boolean {
    if (this.ctx.isClosing()) return false;
    const resolved = this.resolvePrimaryRemoteXiaoaiTarget(options?.channelId, options?.targetId);
    if (!resolved) return false;
    this.enqueueNotice(resolved.channel.id, resolved.targetId, text);
    return true;
  }

  private hasPendingWorkerQuestion(msg: ChatMessage): boolean {
    if (!msg.taskIds?.length) return false;
    return msg.taskIds.some((taskId) => {
      try {
        return Boolean(this.ctx.coordinator.store.get(taskId).pendingQuestion);
      } catch {
        return false;
      }
    });
  }
}
