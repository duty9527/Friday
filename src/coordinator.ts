import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { rm, stat, realpath } from 'node:fs/promises';
import { isAbsolute, join, dirname } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  buildRuleBasedSegmentHandoff,
  inferModelTier,
  isRetryableModelError,
  ROUTER_CONTEXT_KEEP_MAX,
  ROUTER_CONTEXT_PRUNE_STEP,
  type AgentFactory,
  type AgentObservation,
  type AgentPort,
} from './agent.js';
import { publicData } from './conversation.js';
import { GEMINI_DECISION_MODEL, isGeminiDecisionSource } from './decision.js';
import { captureOutboxMtimes, runPreDeliveryMachineCheck, runReadonlyDeliveryVerifier } from './orchestrator/delivery-check.js';
import { computeApprovalBinding, isBossApprovalGranted, verifyApprovalBinding } from './orchestrator/safety-guard.js';
import { Executor } from './executor.js';
import { readSnapshot, snapshot, type InputFile } from './files.js';
import { classifyBashCommandCs80Scene, classifyMcpToolCs80Scene, notifyCs80Scene, type Cs80SceneId } from './cs80-scene.js';
import { ImGateway } from './im.js';
import { MEMBER_ALLOWED_MCP_SERVERS } from './mcp.js';
import { ModelHub, type ModelHubConfigureInput } from './model-hub.js';
import { MEMBER_ALLOWED_SKILLS } from './skills.js';
import { resolveMcpVoiceActionAckText } from './xiaoai/action-ack.js';
import {
  BoundedCounterMap,
  BoundedFingerprintMap,
  accrueChatRun,
  computeCoalesceWindowMs,
  imSessionKey,
  isCaptionlessAttachmentText,
  mergeChatContent,
  resetChatContextClock,
  resolveMaxCoalesceMs,
  resolveRecentSessionImages,
  resolveTextCoalesceMs,
  sameImSession,
  waitForChatCoalesceLoop,
  type ChatRun,
} from './orchestrator/chat-coalescer.js';
import {
  MEMBER_ALLOWED_PLUGINS,
  buildToolRequestId,
  buildVoiceTurnHint,
  compactRouterChatMemoryDirectory,
  compactRouterChatRecentContext,
  compactRouterChatWorks,
  createRouterTools,
  createRouterTurnScope,
  isOriginAccessible,
  resolveReportChainKey,
  type RouterToolsHost,
  type RouterTurnScope,
} from './orchestrator/router-tools.js';
import type { AgentBlogConfig } from './blog-repo.js';
import {
  AgentBlogController,
  type AgentBlogRuntime,
  type AgentBlogStatusView,
} from './orchestrator/agent-blog.js';
import { CameraStorageWatchdog } from './orchestrator/camera-storage-watchdog.js';
import {
  WeiboCommentaryController,
  type WeiboCommentaryRuntime,
  type WeiboCommentaryStatusView,
  type WeiboScanNowResult,
} from './orchestrator/weibo-commentary.js';
import type { WeiboCommentaryConfig } from './weibo-observer.js';
import {
  SubconsciousController,
  computeSleepDrive,
  isRunningUnderNodeTest,
  type SleepDriveEvaluation,
  type SleepDriveInput,
  type SubconsciousRuntime,
} from './orchestrator/subconscious-loop.js';
import { PluginRefreshScheduler } from './orchestrator/plugin-refresh.js';
import {
  TimerScheduler,
  extractGoalMetMarker,
  nextDailyRunAt,
  parseTimerIdFromRequestId,
  resolveStoreChannelOrigin,
  type AddTimerOptions,
} from './orchestrator/timer-scheduler.js';
import {
  DEFAULT_RESUME_EXTEND_MS,
  MIN_AUTO_EXTEND_LIMIT_MS,
  SourceChangedError,
  accrueTaskRun,
  dedupeAttachments,
  detectProviderFailureBreaker,
  evaluateTaskBudgetTick,
  parseWorkerQuestion,
  recordRunProgress,
  resolveExcludedFailures,
  resolveMessageAttachments,
  resolveTaskAttachments,
  resolveWorkerTimeBudget,
  taskStatusNeedsNotice,
  unsettled,
  type ChatWork,
  type Run,
} from './orchestrator/worker-runner.js';
import { resolveEnv } from './paths.js';
import { listPluginViews } from './plugin.js';
import {
  detectUnbackedWorkPromise,
  enforceChannelReplyHygiene,
  sanitizePublicReply,
  type ReplyTurnKind,
} from './reply-filter.js';
import { createSemanticEngine, type SemanticEmbedder } from './semantic.js';
import {
  assignInitialMessageSessionSync,
  backfillPersistedSessions,
  formatTaskSessionId,
  resolveRuntimeMessageSession,
} from './session.js';
import { extractExplicitConstraints, Store, type Operation, type Task, type TaskStatus, type Timer, type UsageActor } from './store.js';
import { PromptTrace } from './trace.js';
import type {
  AttachmentView,
  ChatMessage,
  DecisionSource,
  DeliveryVerifierResult,
  MachineCheckResult,
  MainView,
  MessageOrigin,
  ModelTier,
  ModelTierConfig,
  QualityGateAssessment,
  RunInitiator,
  ThinkingLevel,
  WorkflowCandidate,
  WorkerProfile,
} from './view.js';

export {
  compactRouterChatWorks,
  compactRouterChatMemoryDirectory,
  compactRouterChatRecentContext,
  nextDailyRunAt,
  computeSleepDrive,
  isCaptionlessAttachmentText,
  mergeChatContent,
  type SleepDriveInput,
  type SleepDriveEvaluation,
  type SubconsciousRuntime,
  type RouterTurnScope,
};

const WEEKDAY_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;

/** Formats a human-readable local timestamp with weekday, day-period, and UTC offset for Router `CHAT` payloads. */
export function formatRouterLocalTime(nowMs = Date.now()): string {
  const d = new Date(nowMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  const h = d.getHours();
  const period = h < 5 ? '凌晨' : h < 12 ? '上午' : h < 14 ? '中午' : h < 18 ? '下午' : '晚上';
  const weekday = WEEKDAY_ZH[d.getDay()] ?? '';
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const absMin = Math.abs(offsetMin);
  const tz = `UTC${sign}${pad(Math.floor(absMin / 60))}:${pad(absMin % 60)}`;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(h)}:${pad(d.getMinutes())}:${pad(d.getSeconds())} (${weekday} ${period}, ${tz})`;
}

export interface FastpathTurnInput {
  channelId: string;
  senderId: string;
  senderName?: string;
  userText: string;
  replyText: string;
  pluginName: string;
  action: string;
  latencyMs?: number;
  sessionId?: string;
  origin?: MessageOrigin;
  requestId?: string;
  replyId?: string;
}

function isFastpathMessage(msg: ChatMessage): boolean {
  if (msg.requestId?.startsWith('fastpath:')) return true;
  return Boolean(
    msg.routing?.actions.some(
      a => a.kind === 'plugin' && typeof a.summary === 'string' && a.summary.includes('fast path'),
    ),
  );
}

const INBOUND_HOLD_TTL_MS = 25_000;

function resolveMaxConcurrentWorkers(): number {
  const raw = resolveEnv('FRIDAY_MAX_CONCURRENT_WORKERS', 'SUPER_AGENT_MAX_CONCURRENT_WORKERS');
  if (raw !== undefined) {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 64) return parsed;
  }
  return 8;
}

export class Coordinator {
  readonly store: Store;
  readonly semantic: SemanticEmbedder;
  readonly im: ImGateway;
  readonly modelHub: ModelHub;
  private executor?: Executor;
  private readonly runs = new Map<string, Run>();
  private readonly activeWorkerSlots = new Set<string>();
  private readonly queuedWorkers: Array<{ run: Run; isChatWork: boolean; launchWork: () => Promise<void> }> = [];
  private readonly slotWaiters: Array<{ run: Run; resolve: () => void; reject: (reason?: unknown) => void }> = [];
  private readonly reportBatchBuckets = new Map<
    string,
    {
      timer?: NodeJS.Timeout;
      items: Array<{
        run: Run;
        task: Task;
        report: string;
        qualityGate: QualityGateAssessment;
        machineCheck: MachineCheckResult;
        verifierResult?: DeliveryVerifierResult;
        inboxEventId?: string;
        resolve: (result: { delivered?: string; silentHandoff: boolean; acceptedByRouter: boolean; savedMemory: boolean; stopped?: boolean; failed?: boolean }) => void;
      }>;
    }
  >();
  private readonly jobs = new Set<Promise<void>>();
  private readonly submissions = new Set<Promise<Task>>();
  private readonly closingAbort = new AbortController();
  private readonly semanticAbort = new AbortController();
  private semanticWarmup?: Promise<void>;
  private router?: AgentPort;
  private activeRouterSpec?: string;
  private routerSwapPromise: Promise<void> = Promise.resolve();
  private readonly interactiveRouterQueue: Array<{ run: () => void; reject: (reason?: unknown) => void }> = [];
  private readonly backgroundRouterQueue: Array<{ run: () => void; reject: (reason?: unknown) => void }> = [];
  private routerActive = false;
  private lastRouterChatSeq = 0;
  private readonly turnStorage = new AsyncLocalStorage<RouterTurnScope>();
  private activeChatContext?: ChatRun;
  private readonly reportAutoDispatches = new BoundedCounterMap(500, 3_600_000);
  private readonly chatRuns = new Map<string, ChatRun>();
  private readonly chatJobs = new Set<Promise<void>>();
  private readonly inboundHolds = new Map<string, number[]>();
  private readonly requestFingerprints = new BoundedFingerprintMap<{ messageId: string; text: string; pathsJson: string }>(2000);
  private readonly outboundListeners = new Set<() => void>();
  private readonly timers: TimerScheduler;
  private readonly subconscious: SubconsciousController;
  private readonly agentBlog: AgentBlogController;
  private readonly pluginRefresh: PluginRefreshScheduler;
  private readonly cameraStorageWatchdog: CameraStorageWatchdog;
  private readonly weiboCommentary: WeiboCommentaryController;
  private timer?: NodeJS.Timeout;
  private closing = false;
  private closingPromise?: Promise<void>;
  private storeClosed = false;

  private get currentTurn(): RouterTurnScope | undefined {
    return this.turnStorage.getStore();
  }

  constructor(
    private readonly home: string,
    private readonly factory: AgentFactory,
    private readonly subconsciousRuntime?: SubconsciousRuntime & AgentBlogRuntime & WeiboCommentaryRuntime & {
      cameraStorageWatchdogEnabled?: boolean;
      cameraStorageCheckIntervalMs?: number;
      cameraStorageInitialDelayMs?: number;
      reportCoalesceMs?: number;
      enableReadonlyVerifier?: boolean;
    },
  ) {
    this.store = new Store(home);
    this.store.recover();
    const semanticEnv = resolveEnv('FRIDAY_SEMANTIC_AUTO_DOWNLOAD', 'SUPER_AGENT_SEMANTIC_AUTO_DOWNLOAD');
    const explicitAutoDownload = this.subconsciousRuntime?.semanticAutoDownload
      ?? (semanticEnv === '1' ? true : semanticEnv === '0' ? false : undefined);
    const autoDownload = explicitAutoDownload ?? (
      this.factory.mode === 'real'
      && !this.subconsciousRuntime?.skipExecutor
      && !isRunningUnderNodeTest()
    );
    this.semantic = this.subconsciousRuntime?.semantic ?? createSemanticEngine({
      homeDir: home,
      autoDownload,
    });
    this.store.attachSemanticEngine(this.semantic);

    // Lazy-start Executor in native/real tool mode so no idle child process runs until snapshot execution is needed.
    if (!this.subconsciousRuntime?.skipExecutor && !this.factory.nativeTools) {
      this.executor = new Executor(home, op => this.store.operation(op));
    }

    this.im = new ImGateway(this);
    const defaultTiers: ModelTierConfig = this.factory.modelTiers ?? {
      provider: 'offline',
      router: 'gpt-4.1-mini',
      fast: 'gpt-4.1-mini',
      balanced: 'gpt-4.1',
      strong: 'o4-mini',
      available: [],
    };
    this.modelHub = new ModelHub(
      home,
      this.factory.mode,
      defaultTiers,
      this.factory.routerProvider ?? defaultTiers.provider,
      this.factory.runtime,
      (tiers, routerProvider, routerModel, disabledProviders) => {
        this.factory.updateModelConfig?.(tiers, routerProvider, routerModel, disabledProviders);
      },
    );
    this.factory.onModelUsage = entry => {
      this.recordLiveModelUsage(entry);
    };
    this.modelHub.setUsageListener(entry => {
      this.recordLiveModelUsage(entry);
    });

    this.timers = new TimerScheduler({
      home: this.home,
      store: this.store,
      mode: this.factory.mode,
      closingSignal: this.closingAbort.signal,
      isClosing: () => this.closing,
      jobs: this.jobs,
      submit: (requestId, prompt, paths, limitMs, chatWork) =>
        this.submit(requestId, prompt, paths, limitMs, chatWork),
      notifyOutbound: () => this.notifyOutbound(),
    });

    this.subconscious = new SubconsciousController({
      store: this.store,
      factory: this.factory,
      modelHub: this.modelHub,
      runtime: this.subconsciousRuntime,
      isClosing: () => this.closing,
      hasRouter: () => Boolean(this.router),
      hasActiveWork: () => this.chatRuns.size > 0 || this.runs.size > 0 || this.submissions.size > 0,
    });

    this.agentBlog = new AgentBlogController({
      home: this.home,
      store: this.store,
      factory: this.factory,
      modelHub: this.modelHub,
      mode: this.factory.mode,
      runtime: this.subconsciousRuntime,
      isClosing: () => this.closing,
      hasRouter: () => Boolean(this.router),
      hasActiveWork: () => this.chatRuns.size > 0 || this.runs.size > 0 || this.submissions.size > 0,
      notifyOutbound: () => this.notifyOutbound(),
    });

    this.pluginRefresh = new PluginRefreshScheduler({
      home: this.home,
      store: this.store,
      mode: this.factory.mode,
      closingSignal: this.closingAbort.signal,
      isClosing: () => this.closing,
      notifyOutbound: () => this.notifyOutbound(),
      enabled: this.subconsciousRuntime?.pluginAutoRefresh,
      nowFn: this.subconsciousRuntime?.now,
    });

    this.cameraStorageWatchdog = new CameraStorageWatchdog({
      home: this.home,
      store: this.store,
      mode: this.factory.mode,
      closingSignal: this.closingAbort.signal,
      isClosing: () => this.closing,
      notifyOutbound: () => this.notifyOutbound(),
      enabled: this.subconsciousRuntime?.cameraStorageWatchdogEnabled,
      nowFn: this.subconsciousRuntime?.now,
      checkIntervalMs: this.subconsciousRuntime?.cameraStorageCheckIntervalMs,
      initialDelayMs: this.subconsciousRuntime?.cameraStorageInitialDelayMs,
    });

    this.weiboCommentary = new WeiboCommentaryController({
      home: this.home,
      store: this.store,
      factory: this.factory,
      modelHub: this.modelHub,
      mode: this.factory.mode,
      runtime: this.subconsciousRuntime,
      isClosing: () => this.closing,
      notifyOutbound: () => this.notifyOutbound(),
    });
  }

  get homeDir(): string {
    return this.home;
  }

  getAgentBlogStatus(): Promise<AgentBlogStatusView> {
    return this.agentBlog.getStatusAsync();
  }

  async configureAgentBlog(patch: Partial<AgentBlogConfig>): Promise<AgentBlogStatusView> {
    this.agentBlog.updateConfig(patch);
    return this.agentBlog.getStatusAsync();
  }

  triggerAgentBlogAutonomous(input?: {
    topic?: string;
    model?: string;
    force?: boolean;
    notify?: boolean;
  }): Promise<{ started: boolean; status: AgentBlogStatusView }> {
    return this.agentBlog.triggerAutonomousBackground(input);
  }

  getWeiboCommentaryStatus(): Promise<WeiboCommentaryStatusView> {
    return this.weiboCommentary.getStatus();
  }

  configureWeiboCommentary(patch: Partial<WeiboCommentaryConfig>): WeiboCommentaryConfig {
    return this.weiboCommentary.updateConfig(patch);
  }

  scanWeiboCommentaryNow(options?: { force?: boolean; dryRun?: boolean; itemId?: string; mode?: 'commentary' | 'relay' | 'both' }): Promise<WeiboScanNowResult> {
    return this.weiboCommentary.scanNow(options);
  }

  checkCameraStorageNow(options?: { force?: boolean }) {
    return this.cameraStorageWatchdog.runCheckOnce(options);
  }

  listWorkflowCandidates(status?: WorkflowCandidate['status']): WorkflowCandidate[] {
    return this.store.harness.listWorkflowCandidates(status ? { status } : undefined);
  }

  respondWorkflowCandidate(id: string, status: 'accepted' | 'snoozed' | 'dismissed'): WorkflowCandidate {
    return this.store.harness.setWorkflowCandidateStatus(id, status);
  }

  subscribeOutbound(listener: () => void): () => void {
    this.outboundListeners.add(listener);
    return () => {
      this.outboundListeners.delete(listener);
    };
  }

  private notifyOutbound(): void {
    if (this.outboundListeners.size === 0) return;
    for (const listener of [...this.outboundListeners]) {
      try {
        listener();
      } catch {
        // Never allow an external observer failure to abort coordinator persistence.
      }
    }
  }

  recordFastpathTurn(input: FastpathTurnInput): { userMessage: ChatMessage; replyMessage: ChatMessage } {
    if (this.closing) throw new Error('Service is shutting down');
    this.subconscious.arouse('Fastpath voice activity');
    const channel = this.store.listImChannels().find(ch => ch.id === input.channelId);
    const inboundOrigin: MessageOrigin = input.origin ?? {
      channel: channel?.platform ?? 'xiaoai',
      channelId: input.channelId,
      ...(channel?.accountId ? { accountId: channel.accountId } : {}),
      conversationId: input.senderId,
      senderId: input.senderId,
      ...(input.senderName ? { speakerId: input.senderId, speakerName: input.senderName } : {}),
    };
    const userId = randomUUID();
    const replyId = input.replyId ?? randomUUID();
    const requestId = input.requestId ?? `fastpath:${input.pluginName}:${input.action}:${Date.now()}:${userId}`;
    const at = Date.now();
    const chat = this.store.conversation;

    const result = this.store.transaction(() => {
      const resolvedSession = input.sessionId
        ? { sessionId: input.sessionId, sessionLink: undefined }
        : assignInitialMessageSessionSync(
            this.store,
            { id: userId, text: input.userText, origin: inboundOrigin, source: 'router', at },
            this.store.list(),
          );
      const userMessage = chat.create({
        id: userId,
        requestId,
        role: 'user',
        origin: inboundOrigin,
        sessionId: resolvedSession.sessionId,
        ...(resolvedSession.sessionLink ? { sessionLink: resolvedSession.sessionLink } : {}),
        text: input.userText,
        status: 'completed',
        paths: [],
        mode: this.factory.mode,
        at,
        routing: {
          at,
          status: 'completed',
          actions: [],
          context: {
            execution: this.factory.nativeTools ? 'native' : 'snapshot',
            cwd: process.cwd(),
            totalWorks: 0,
            truncated: false,
            works: [],
            messages: [],
          },
        },
      });
      const replyMessage = chat.create({
        id: replyId,
        role: 'assistant',
        replyTo: userId,
        text: input.replyText,
        status: 'completed',
        origin: inboundOrigin,
        sessionId: resolvedSession.sessionId,
        paths: [],
        mode: this.factory.mode,
        at: at + 1,
      });
      const latencySuffix = input.latencyMs !== undefined ? ` (${Math.round(input.latencyMs)}ms fast path)` : ' (fast path)';
      chat.routeAction(userId, {
        id: randomUUID(),
        kind: 'plugin',
        status: 'accepted',
        at,
        summary: `${input.pluginName}.${input.action}${latencySuffix}`,
      });
      return { userMessage, replyMessage };
    });

    this.notifyOutbound();
    return result;
  }

  private executorStatus(): { executorPid: number | undefined; executorAvailable: boolean } {
    if (this.executor) {
      return { executorPid: this.executor.pid, executorAvailable: this.executor.available };
    }
    const available = !this.closing && Boolean(this.factory.nativeTools || this.subconsciousRuntime?.skipExecutor);
    return { executorPid: this.subconsciousRuntime?.skipExecutor ? process.pid : undefined, executorAvailable: available };
  }

  private async ensureExecutor(): Promise<Executor> {
    if (this.subconsciousRuntime?.skipExecutor) {
      throw new Error('Executor is disabled in test mode');
    }
    if (!this.executor) {
      this.executor = new Executor(this.home, op => this.store.operation(op));
    }
    await this.executor.ready;
    return this.executor;
  }

  health() {
    return this.executorStatus();
  }

  private recordLiveModelUsage(entry: {
    actor: UsageActor;
    sessionId?: string;
    provider: string;
    model: string;
    status: 'completed' | 'failed' | 'interrupted';
    usage: unknown;
  }): void {
    if (this.storeClosed) return;
    try {
      let taskId: string | undefined;
      let messageId: string | undefined;
      if ((entry.actor === 'worker' || entry.actor === 'compaction') && entry.sessionId && this.runs.has(entry.sessionId)) {
        taskId = entry.sessionId;
        try {
          messageId = this.store.get(taskId).originMessageId;
        } catch {
          // ignore missing task
        }
      } else if (entry.actor === 'router') {
        messageId = this.currentTurn?.chatContext?.message.id
          ?? this.currentTurn?.activeReportTask?.originMessageId
          ?? this.currentTurn?.activeFailureTask?.originMessageId;
        taskId = this.currentTurn?.activeReportTask?.id
          ?? this.currentTurn?.activeFailureTask?.id;
      }
      const catalogRate = this.modelHub.getModelCostRates(entry.provider, entry.model);
      this.store.recordUsage({
        actor: entry.actor,
        provider: entry.provider,
        model: entry.model,
        status: entry.status,
        usage: entry.usage,
        ...(catalogRate ? { catalogRate } : {}),
        ...(taskId ? { taskId } : {}),
        ...(messageId ? { messageId } : {}),
      });
    } catch {
      // Never allow usage ledger recording to interrupt live agent execution.
    }
  }

  async ready() {
    if (this.executor) {
      await this.executor.ready;
    }
    await this.modelHub.init(
      this.factory.initialApiKey && this.factory.modelTiers?.provider
        ? { [this.factory.modelTiers.provider]: this.factory.initialApiKey }
        : undefined,
    );
    this.store.backfillUsage(
      this.factory.routerProvider ?? this.factory.modelTiers?.provider,
      this.factory.modelTiers?.router,
    );
    await this.modelHub.syncDecisionEraStats(this.store.list());
    backfillPersistedSessions(this.store);
    this.store.initDistillerStateIfMissing();
    this.activeRouterSpec = `${this.factory.routerProvider ?? ''}/${this.factory.modelTiers?.router ?? ''}`;
    this.router = await this.createRouter(true);
    this.im.start();
    this.startSemanticWarmup();
    this.recoverPendingInboxReports();
    if (!this.closing && !this.timer) {
      this.timer = setInterval(() => this.tick(), 200);
    }
  }

  private resolveReportCoalesceMs(): number {
    if (this.subconsciousRuntime?.reportCoalesceMs !== undefined) {
      return Math.max(0, Math.trunc(this.subconsciousRuntime.reportCoalesceMs));
    }
    const raw = resolveEnv('FRIDAY_REPORT_COALESCE_MS');
    if (raw !== undefined) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed >= 0) return Math.trunc(parsed);
    }
    return this.factory.mode === 'real' && !isRunningUnderNodeTest() ? 2_000 : 0;
  }

  private recoverPendingInboxReports(): void {
    const claimed = this.store.harness.claimPendingInbox('WORKER_REPORT', { limit: 20 });
    for (const item of claimed) {
      if (!item.taskId) {
        this.store.harness.settleInbox(item.id, 'failed');
        continue;
      }
      let task: Task;
      try {
        task = this.store.get(item.taskId);
      } catch {
        this.store.harness.settleInbox(item.id, 'failed');
        continue;
      }
      if (!task.report || !['queued', 'running'].includes(task.status)) {
        this.store.harness.settleInbox(item.id, 'done');
        continue;
      }
      if (item.attempts > 5) {
        this.store.harness.settleInbox(item.id, 'failed');
        this.store.transition(task.id, 'paused', '持久化汇报投递多次重试失败，已暂停避免循环崩溃。', task.report);
        continue;
      }
      const run: Run = {
        id: task.id,
        revision: task.revision,
        controller: new AbortController(),
        jobs: 0,
        activeCalls: 0,
        clockUncertain: false,
        reads: new Map(),
        completions: [],
        deliveringReport: true,
        lastTick: performance.now(),
        lastWall: Date.now(),
        inboxEventId: item.id,
      };
      this.runs.set(task.id, run);
      this.launch(run, async () => {
        try {
          await this.acquireWorkerSlot(run);
        } catch {
          this.store.harness.requeueInbox(item.id);
          return;
        }
        if (!this.valid(run)) {
          this.store.harness.requeueInbox(item.id);
          return;
        }
        const current = this.store.get(task.id);
        const report = current.report ?? '';
        const machineCheck: MachineCheckResult = current.machineCheck ?? {
          checkedAt: Date.now(),
          passed: true,
          warnings: [],
          failedOpCount: 0,
          needsReadonlyVerify: false,
        };
        const qualityGate: QualityGateAssessment = current.qualityGate ?? {
          score: 2.5,
          maxScore: 3,
          confidence: 0.7,
          supplementProbability: 0.1,
          shouldSupplement: false,
          missingAspect: 'none',
          source: 'heuristic',
          evaluatedAt: Date.now(),
        };
        const outcome = await this.deliverSingleWorkerReport({
          run,
          task: current,
          report,
          qualityGate,
          machineCheck,
          verifierResult: current.verifierResult,
          inboxEventId: item.id,
        });
        if (!this.valid(run)) return;
        if (outcome.stopped) {
          this.finish(run, 'completed', '汇报播报已停止；完整报告已保留', report);
          return;
        }
        if (outcome.failed) {
          this.finish(run, 'completed', undefined, report, report);
          const settledTask = this.store.get(task.id);
          if (this.subconscious.isDistillerEnabled() && current.originMessageId && !outcome.savedMemory && settledTask.status === 'completed') {
            this.subconscious.enqueueTaskDistillation(settledTask.id);
          }
          return;
        }
        if (outcome.delivered === undefined) {
          this.store.harness.settleInbox(item.id, 'done');
          run.inboxEventId = undefined;
          const updated = this.store.get(task.id);
          if (report.trim() && !parseWorkerQuestion(report)) {
            updated.partialReport = report;
          }
          delete updated.report;
          this.store.save(updated);
          run.deliveringReport = false;
          run.resumed = true;
          await this.work(run);
          return;
        }
        this.finish(run, 'completed', undefined, report, outcome.silentHandoff ? report : outcome.delivered);
        const settledTask = this.store.get(task.id);
        if (this.subconscious.isDistillerEnabled() && outcome.acceptedByRouter && current.originMessageId && !outcome.savedMemory && settledTask.status === 'completed') {
          this.subconscious.enqueueTaskDistillation(settledTask.id);
        }
      });
    }
  }

  private refreshSegmentHandoffIfNeeded(): void {
    try {
      const recent = this.store.conversation.allMessages(160).reverse();
      if (recent.length <= ROUTER_CONTEXT_KEEP_MAX + ROUTER_CONTEXT_PRUNE_STEP) return;
      const existing = this.store.harness.getSegmentHandoff();
      const targetCovered = Math.floor((recent.length - ROUTER_CONTEXT_KEEP_MAX) / ROUTER_CONTEXT_PRUNE_STEP) * ROUTER_CONTEXT_PRUNE_STEP;
      if (targetCovered <= 0) return;
      const prevSeq = existing?.coveredUpToSeq ?? 0;
      const newlyRolledOut = recent.slice(0, targetCovered).filter(m => m.seq > prevSeq);
      if (newlyRolledOut.length < ROUTER_CONTEXT_PRUNE_STEP) return;
      const dropped = newlyRolledOut.map(m => ({ role: m.role, content: m.text }));
      const summary = buildRuleBasedSegmentHandoff(dropped, existing?.summary);
      if (!summary.trim()) return;
      this.store.harness.saveSegmentHandoff({
        segmentIndex: (existing?.segmentIndex ?? 0) + 1,
        coveredCount: (existing?.coveredCount ?? 0) + newlyRolledOut.length,
        coveredUpToSeq: newlyRolledOut.at(-1)!.seq,
        summary,
        keyPaths: [],
        activeDecisions: [],
        generatedAt: Date.now(),
        source: 'rule_fallback',
      });
    } catch {
      // Never allow background handoff refresh to disturb interactive turns.
    }
  }

  private startSemanticWarmup() {
    if (this.closing || this.semanticWarmup) return;
    if (this.factory.mode !== 'real' && !this.subconsciousRuntime?.semantic) return;
    const signal = this.semanticAbort.signal;
    this.semanticWarmup = (async () => {
      try {
        const ready = this.semantic.ensureReady
          ? await this.semantic.ensureReady(signal)
          : this.semantic.isReady();
        if (!ready || signal.aborted || this.closing) return;
        await this.store.backfillEmbeddings(32, signal);
      } catch {
        // Semantic engine degrades cleanly to lexical/BM25 retrieval.
      }
    })();
  }

  private createRouterToolHost(): RouterToolsHost {
    return {
      home: this.home,
      store: this.store,
      im: this.im,
      isClosing: () => this.closing,
      getTurn: () => this.currentTurn,
      hasInboundHold: origin => this.hasInboundHold(origin),
      runs: this.runs,
      reportAutoDispatches: this.reportAutoDispatches,
      concurrentTasksInCwd: (cwd, excludeTaskId) => this.concurrentTasksInCwd(cwd, excludeTaskId),
      newChatWork: (context, instruction, paths, callId, source, cwd, extra) =>
        this.newChatWork(context, instruction, paths, callId, source, cwd, extra),
      followup: (id, requestId, text) => this.followup(id, requestId, text),
      stop: id => this.stop(id),
      resume: (id, extendMs) => this.resume(id, extendMs),
      addTimer: (name, instruction, intervalMs, cwd, origin, options) =>
        this.addTimer(name, instruction, intervalMs, cwd, origin, options),
      toggleTimer: (id, enabled) => this.toggleTimer(id, enabled),
      completeTimer: (id, summary) => this.completeTimer(id, summary),
      removeTimer: id => this.removeTimer(id),
      resolveChannelOrigin: (channelSpec, deliverTarget) =>
        resolveStoreChannelOrigin(this.store, channelSpec, deliverTarget),
      emitVoiceActionAck: (origin, ackText) => this.im.emitXiaoaiActionAck(origin, ackText),
      blog: {
        getStatus: () => this.agentBlog.getStatusAsync(),
        listPosts: (limit, sync) => this.agentBlog.listPosts(limit, sync),
        updateConfig: patch => this.agentBlog.updateConfig(patch),
        publishFromChat: input => this.agentBlog.publishFromChat(input),
        writeAutonomous: input => this.agentBlog.writeAutonomous(input),
        startDiscussion: input => this.agentBlog.startDiscussion(input),
        endDiscussion: origin => this.agentBlog.endDiscussion(origin),
      },
      weibo: {
        getStatus: () => this.weiboCommentary.getStatus(),
        updateConfig: patch => this.weiboCommentary.updateConfig(patch),
        scanNow: input => this.weiboCommentary.scanNow(input),
      },
    };
  }

  private observeRouterEvent(event: AgentObservation): void {
    this.currentTurn?.routerTrace?.observe(event);
    if (event.kind !== 'tool_start' || !event.toolName?.startsWith('mcp__')) return;
    const args = event.data && typeof event.data === 'object' && !Array.isArray(event.data)
      ? (event.data as Record<string, unknown>)
      : undefined;
    const cs80 = classifyMcpToolCs80Scene(event.toolName, args);
    if (cs80) {
      notifyCs80Scene({
        scene: cs80.scene,
        phase: cs80.phase ?? 'pulse',
        caption: cs80.caption,
        holdSec: cs80.holdSec ?? 5,
      });
    }
    const turn = this.currentTurn;
    const chatContext = turn?.chatContext;
    if (turn && chatContext && !turn.voiceAckEmitted && !turn.xiaoaiMusicPlaybackStarted) {
      const currentOrigin = chatContext.deliveryOrigin ?? chatContext.message.origin;
      if (currentOrigin?.channel === 'xiaoai') {
        const ackText = resolveMcpVoiceActionAckText(event.toolName, args);
        if (ackText && this.im.emitXiaoaiActionAck(currentOrigin, ackText)) {
          turn.voiceAckEmitted = true;
        }
      }
    }
  }

  private async createRouter(restoreCheckpoint = false): Promise<AgentPort> {
    const tools = createRouterTools(
      this.createRouterToolHost(),
      (messageId, callId, kind) => buildToolRequestId(this.currentTurn, messageId, callId, kind),
    );
    const checkpoint = restoreCheckpoint
      ? this.store.conversation.meta<{ sessionFile: string; leafId: string; lastChatSeq?: number } | null>('router_checkpoint')
      : undefined;
    const validRestore = checkpoint && typeof checkpoint.sessionFile === 'string' && typeof checkpoint.leafId === 'string'
      ? { sessionFile: checkpoint.sessionFile, leafId: checkpoint.leafId }
      : undefined;
    const router = await this.factory.create('router', 'router', tools, {
      restore: validRestore,
      onEvent: event => this.observeRouterEvent(event),
      segmentHandoffProvider: () => this.store.harness.getSegmentHandoff()?.summary,
    });
    this.lastRouterChatSeq = checkpoint
      ? (typeof checkpoint.lastChatSeq === 'number' ? checkpoint.lastChatSeq : (this.store.conversation.allMessages(1)[0]?.seq ?? 0))
      : (this.store.conversation.allMessages(1)[0]?.seq ?? 0);
    return router;
  }

  private enqueueRouter<T>(priority: 'interactive' | 'background', task: () => Promise<T>): Promise<T> {
    if (this.closing) {
      return Promise.reject(new Error('Service is shutting down'));
    }
    return new Promise<T>((resolve, reject) => {
      const entry = {
        reject,
        run: () => {
          Promise.resolve()
            .then(task)
            .then(resolve, reject)
            .finally(() => {
              this.routerActive = false;
              this.pumpRouterQueue();
            });
        },
      };
      const queue = priority === 'interactive'
        ? this.interactiveRouterQueue
        : this.backgroundRouterQueue;
      queue.push(entry);
      if (!this.routerActive) {
        this.pumpRouterQueue();
      }
    });
  }

  private pumpRouterQueue(): void {
    if (this.routerActive) return;
    if (this.closing) {
      this.drainRouterQueues(new Error('Service is shutting down'));
      return;
    }
    const next = this.interactiveRouterQueue.shift() ?? this.backgroundRouterQueue.shift();
    if (!next) return;
    this.routerActive = true;
    next.run();
  }

  private drainRouterQueues(reason: Error): void {
    while (this.interactiveRouterQueue.length) {
      this.interactiveRouterQueue.shift()!.reject(reason);
    }
    while (this.backgroundRouterQueue.length) {
      this.backgroundRouterQueue.shift()!.reject(reason);
    }
  }

  resolveOriginSpeakerRole(origin?: MessageOrigin): 'owner' | 'member' | undefined {
    if (origin?.speakerRole) return origin.speakerRole;
    if (!origin?.speakerId) return undefined;
    return this.im.getVoiceprintStatus().profiles.find(p => p.id === origin.speakerId)?.role;
  }

  private async syncRouterModelIfNeeded(): Promise<void> {
    if (this.closing || !this.router) return;
    const latestSpec = `${this.factory.routerProvider ?? ''}/${this.factory.modelTiers?.router ?? ''}`;
    if (!latestSpec || latestSpec === '/' || latestSpec === this.activeRouterSpec) return;
    const nextAgent = await this.createRouter(false);
    if (this.closing) {
      nextAgent.close();
      return;
    }
    this.router?.close();
    this.router = nextAgent;
    this.activeRouterSpec = latestSpec;
    this.store.conversation.setMeta('router_checkpoint', null);
    if (nextAgent.checkpoint) this.checkpoint();
  }

  private listEnabledPluginSummaries(allowedPlugins?: ReadonlySet<string>) {
    return listPluginViews(this.home)
      .filter(p => p.enabled !== false && (!allowedPlugins || allowedPlugins.has(p.name)))
      .map(p => ({
        name: p.name,
        actions: p.actions.slice(0, 8),
        ...(p.promptHint ? { hint: p.promptHint.slice(0, 120) } : p.description ? { hint: p.description.slice(0, 120) } : {}),
      }));
  }

  async configureModels(input: ModelHubConfigureInput) {
    const view = await this.modelHub.configure(input);
    const targetSpec = `${view.routerProvider}/${view.routerModel}`;
    const swap = this.enqueueRouter('background', async () => {
      const latestSpec = `${this.factory.routerProvider ?? ''}/${this.factory.modelTiers?.router ?? ''}`;
      if (latestSpec === this.activeRouterSpec && targetSpec === this.activeRouterSpec) return;
      await this.syncRouterModelIfNeeded();
    }).catch(error => {
      if (this.closing) return;
      const detail = error instanceof Error ? error.message : String(error);
      console.error('[friday] Router hot-swap failed after model configuration:', detail);
      this.store.notice('system', 'router_swap_failed', `切换 Router 模型 (${targetSpec}) 失败，已保留原会话模型：${detail}`);
    });
    this.routerSwapPromise = this.routerSwapPromise.then(() => swap, () => swap);
    return view;
  }

  private async newChatWork(
    context: ChatRun,
    instruction: string,
    paths: string[],
    callId?: string,
    source?: Task,
    cwd?: string,
    extra?: {
      contextBrief?: string;
      memoryIds?: string[];
      profile?: WorkerProfile;
      modelTier?: ModelTier;
      workerModel?: string;
      attachments?: AttachmentView[];
      origin?: MessageOrigin;
    },
  ) {
    const turn = this.currentTurn;
    const originMessageId = (turn?.chatContext || turn?.activeReportTask?.originMessageId) ? context.message.id : undefined;
    const attachments = extra?.attachments ?? resolveMessageAttachments(this.store, context.message);
    const budget = resolveWorkerTimeBudget(extra?.profile);
    const task = await this.submit(
      buildToolRequestId(turn, context.message.id, callId, 'work'),
      instruction,
      paths,
      budget.initialMs,
      {
        originMessageId,
        origin: extra?.origin ?? context.deliveryOrigin ?? context.message.origin,
        parentTaskId: source?.id,
        parentSpanId: turn?.routerTrace?.toolSpan(callId),
        source,
        cwd,
        contextBrief: extra?.contextBrief,
        memoryIds: extra?.memoryIds,
        profile: extra?.profile,
        modelTier: extra?.modelTier,
        workerModel: extra?.workerModel,
        attachments: attachments.length ? attachments : undefined,
        signal: context.controller.signal,
      },
    );
    context.revisions.set(task.id, task.revision);
    return task;
  }

  private concurrentTasksInCwd(cwd: string | undefined, excludeTaskId: string): string[] {
    if (!cwd) return [];
    return this.store.list()
      .filter(task => task.id !== excludeTaskId && ['queued', 'running'].includes(task.status) && task.execution === 'native' && task.cwd === cwd)
      .map(task => task.id);
  }

  private activePeersInCwd(cwd: string | undefined, excludeTaskId: string): Array<{ taskId: string; profile?: WorkerProfile; prompt: string }> {
    if (!cwd) return [];
    return this.store.list()
      .filter(task => task.id !== excludeTaskId && ['queued', 'running'].includes(task.status) && task.execution === 'native' && task.cwd === cwd)
      .map(task => ({ taskId: task.id, ...(task.profile ? { profile: task.profile } : {}), prompt: task.prompt.slice(0, 180) }));
  }

  view(): MainView {
    const recent = this.store.list(80);
    const vp = this.im.getVoiceprintStatus();
    const health = this.executorStatus();
    return {
      mode: this.factory.mode,
      health: { status: health.executorAvailable ? 'ready' : 'degraded', executorAvailable: health.executorAvailable },
      messages: this.store.conversation.history(),
      cursor: this.store.conversation.latestSeq(),
      memoryDirectory: this.store.memoryDirectory(24),
      notebookSummary: this.store.notebookSummary(),
      ...(this.factory.modelTiers ? { modelTiers: this.factory.modelTiers } : {}),
      timers: this.store.listTimers(),
      plugins: listPluginViews(this.home),
      ...(this.pluginRefresh.appleNeedsLogin() ? { appleNeedsLogin: true } : {}),
      imChannels: this.store.listImChannelViews(),
      voiceprint: {
        enabled: vp.enabled,
        threshold: vp.threshold,
        wakePrecheck: vp.wakePrecheck,
        active: vp.active,
        modelReady: vp.modelReady,
        profiles: vp.profiles,
      },
      subconscious: this.subconscious.status(),
      ...(() => {
        const kws = this.im.getXiaoaiKwsStatus();
        if (!kws?.active) return {};
        const activeWorker = kws.workers.find(w => w.capturing || w.transcribing) ?? kws.workers[0];
        const transcribing = kws.workers.some(w => w.transcribing);
        return {
          voiceListening: {
            active: kws.active,
            capturing: kws.capturing,
            transcribing,
            ...(activeWorker?.activeKeyword ? { keyword: activeWorker.activeKeyword } : {}),
            ...(activeWorker?.isFollowUpCapture ? { followUp: true } : {}),
            updatedAt: Date.now(),
          },
        };
      })(),
      works: recent.map(({ id, prompt, status, mode, createdAt, activeMs, limitMs, reason, sessionId, originMessageId, parentTaskId, cwd, execution, profile, workerModel, modelTier, thinkingLevel, decisionSource, skipQualityGate, qualityGate, machineCheck, verifierResult, pendingQuestion, initiator, timerId }) => {
        const concurrentTaskIds = execution === 'native' && ['queued', 'running'].includes(status) ? this.concurrentTasksInCwd(cwd, id) : undefined;
        return {
          id,
          prompt: prompt.slice(0, 240),
          status,
          mode,
          createdAt,
          activeMs,
          limitMs,
          reason,
          ...(sessionId ? { sessionId } : {}),
          originMessageId,
          parentTaskId,
          cwd,
          ...(profile ? { profile } : {}),
          ...(modelTier ? { modelTier } : {}),
          ...(thinkingLevel ? { thinkingLevel } : {}),
          ...(decisionSource ? { decisionSource } : {}),
          ...(skipQualityGate ? { skipQualityGate: true } : {}),
          ...(qualityGate ? { qualityGate } : {}),
          ...(machineCheck ? { machineCheck } : {}),
          ...(verifierResult ? { verifierResult } : {}),
          ...(workerModel ? { workerModel } : {}),
          ...(pendingQuestion ? { pendingQuestion } : {}),
          ...(concurrentTaskIds?.length ? { concurrentTaskIds } : {}),
          ...(initiator ? { initiator } : {}),
          ...(timerId ? { timerId } : {}),
        };
      }),
    };
  }

  private findMergeableChatRun(origin?: MessageOrigin): ChatRun | undefined {
    if (!origin?.channel || origin.channel === 'local' || origin.channel === 'xiaoai') return undefined;
    for (const run of this.chatRuns.values()) {
      // Keep flat replies separate from quoted replies and from flat replies in other topics.
      const prior = run.message.origin;
      if (origin.channel === 'telegram' && (origin.telegramFlatSourceId !== undefined || prior?.telegramFlatSourceId !== undefined)
        && (origin.telegramFlatSourceId === undefined || prior?.telegramFlatSourceId === undefined
          || origin.messageThreadId !== prior.messageThreadId)) continue;
      if (sameImSession(prior, origin) && !run.controller.signal.aborted && !run.settled && !run.hasSideEffectTool) {
        return run;
      }
    }
    return undefined;
  }

  private pruneInboundHolds(key: string, now = Date.now()): number[] {
    const holds = this.inboundHolds.get(key);
    if (!holds?.length) return [];
    const active = holds.filter(expiresAt => expiresAt > now);
    if (!active.length) {
      this.inboundHolds.delete(key);
      return [];
    }
    if (active.length !== holds.length) this.inboundHolds.set(key, active);
    return active;
  }

  hasInboundHold(origin?: MessageOrigin): boolean {
    const key = imSessionKey(origin);
    return Boolean(key && this.pruneInboundHolds(key).length > 0);
  }

  beginInboundHold(origin?: MessageOrigin) {
    const key = imSessionKey(origin);
    if (!key) return;
    const now = Date.now();
    const active = this.pruneInboundHolds(key, now);
    active.push(now + INBOUND_HOLD_TTL_MS);
    this.inboundHolds.set(key, active);
    const activeRun = this.findMergeableChatRun(origin);
    if (activeRun) {
      activeRun.mergeVersion++;
      const coalesceCfg = { mode: this.factory.mode, env: process.env };
      activeRun.coalesceUntil = Math.min(activeRun.firstAt + resolveMaxCoalesceMs(this.factory.mode), now + resolveTextCoalesceMs(coalesceCfg));
      activeRun.wakeCoalesce?.();
      activeRun.attemptController?.abort(new Error('Superseded by incoming media in same IM session'));
    }
  }

  endInboundHold(origin?: MessageOrigin) {
    const key = imSessionKey(origin);
    if (!key) return;
    const active = this.pruneInboundHolds(key);
    active.shift();
    if (!active.length) this.inboundHolds.delete(key);
    else this.inboundHolds.set(key, active);
    const activeRun = this.findMergeableChatRun(origin);
    if (activeRun) activeRun.wakeCoalesce?.();
  }

  chat(requestId: string, content: string, paths: string[] = [], origin: MessageOrigin = { channel: 'local' }, attachments?: AttachmentView[]): ChatMessage {
    if (this.closing) throw new Error('Service is shutting down');
    if (paths.length > 32 || paths.some(path => !isAbsolute(path))) {
      throw new Error('Provide at most 32 explicit absolute paths (files or directories); do not use ~ or environment variables');
    }
    this.subconscious.arouse('User chat activity');
    const chat = this.store.conversation;
    const pathsJson = JSON.stringify(paths);
    const recorded = this.requestFingerprints.get(requestId);
    if (recorded) {
      if (recorded.text !== content || recorded.pathsJson !== pathsJson) throw new Error('Request ID already used for a different message');
      return chat.get(recorded.messageId);
    }
    const previous = chat.byRequest(requestId);
    if (previous) {
      if (previous.text !== content || JSON.stringify(previous.paths) !== pathsJson) throw new Error('Request ID already used for a different message');
      this.requestFingerprints.set(requestId, { messageId: previous.id, text: content, pathsJson });
      return previous;
    }
    const coalesceCfg = { mode: this.factory.mode, env: process.env };
    const mergeTarget = this.findMergeableChatRun(origin);
    if (mergeTarget) {
      const mergedText = mergeChatContent(mergeTarget.message.text, content);
      const mergedPaths = [...new Set([...mergeTarget.message.paths, ...paths])].slice(0, 32);
      const mergedAttachments = dedupeAttachments([...(mergeTarget.message.attachments ?? []), ...(attachments ?? [])]);
      const mergedOrigin: MessageOrigin = {
        ...mergeTarget.message.origin,
        ...origin,
        contextToken: origin.contextToken ?? mergeTarget.message.origin?.contextToken,
        replyToMessageId: origin.replyToMessageId ?? mergeTarget.message.origin?.replyToMessageId,
      };
      mergeTarget.message = chat.update(mergeTarget.message.id, {
        text: mergedText,
        paths: mergedPaths,
        ...(mergedAttachments.length ? { attachments: mergedAttachments } : {}),
        origin: mergedOrigin,
      });
      if (mergeTarget.replyId) {
        chat.update(mergeTarget.replyId, { origin: mergedOrigin });
      }
      this.requestFingerprints.set(requestId, { messageId: mergeTarget.message.id, text: content, pathsJson });
      mergeTarget.mergeVersion++;
      const windowMs = computeCoalesceWindowMs(mergeTarget.message, coalesceCfg);
      mergeTarget.coalesceUntil = Math.min(mergeTarget.firstAt + resolveMaxCoalesceMs(this.factory.mode), Date.now() + windowMs);
      mergeTarget.wakeCoalesce?.();
      mergeTarget.attemptController?.abort(new Error('Superseded by incoming message in same IM session'));
      return mergeTarget.message;
    }

    const msgId = randomUUID();
    const initialAt = Date.now();
    const initialSession = assignInitialMessageSessionSync(
      this.store,
      { id: msgId, text: content, origin, source: 'router', at: initialAt },
      this.store.list(),
    );
    const message = chat.create({
      id: msgId,
      requestId,
      role: 'user',
      origin,
      attachments,
      sessionId: initialSession.sessionId,
      ...(initialSession.sessionLink ? { sessionLink: initialSession.sessionLink } : {}),
      text: content,
      status: 'queued',
      paths,
      mode: this.factory.mode,
      at: initialAt,
    });
    this.requestFingerprints.set(requestId, { messageId: message.id, text: content, pathsJson });
    this.notifyOutbound();

    const now = Date.now();
    const initialWindowMs = computeCoalesceWindowMs(message, coalesceCfg);
    const context: ChatRun = {
      message,
      controller: new AbortController(),
      revisions: new Map(),
      firstAt: now,
      coalesceUntil: now + initialWindowMs,
      mergeVersion: 0,
    };
    this.chatRuns.set(message.id, context);

    const settleAbortedBeforeStart = (): boolean => {
      if (!context.controller.signal.aborted && !this.closing) return false;
      context.settled = true;
      chat.update(message.id, { status: 'interrupted', reason: 'F.R.I.D.A.Y. 处理前已停止；不会自动重发。' });
      if (context.replyId) {
        chat.update(context.replyId, { status: 'interrupted', reason: 'F.R.I.D.A.Y. 回复未完成；已保留公开输出和真实错误轨迹，不自动重放。' });
      }
      this.notifyOutbound();
      return true;
    };

    const pending = (async () => {
      for (;;) {
        await waitForChatCoalesceLoop(context, o => this.hasInboundHold(o), () => this.closing);
        if (settleAbortedBeforeStart()) return;
        let retryCoalesce = false;
        await this.enqueueRouter('interactive', async () => {
          for (;;) {
            if (settleAbortedBeforeStart()) return;
            if (!context.hasSideEffectTool && (Date.now() < context.coalesceUntil || this.hasInboundHold(context.message.origin))) {
              retryCoalesce = true;
              return;
            }
            const attemptVersion = context.mergeVersion;
            context.activeAttemptVersion = attemptVersion;
            let currentMessage = chat.get(message.id);
            const callerOrigin = currentMessage.origin;
            const isNonLocalCaller = Boolean(callerOrigin?.channel && callerOrigin.channel !== 'local');
            const isMemberSpeaker = this.resolveOriginSpeakerRole(callerOrigin) === 'member';
            const knownWorks = isMemberSpeaker
              ? []
              : this.store.list().filter(task => isOriginAccessible(callerOrigin, task.origin));
            const skipAiContinuity = isMemberSpeaker || callerOrigin?.channel === 'xiaoai';
            const resolvedSession = await resolveRuntimeMessageSession(
              this.store,
              this.modelHub,
              currentMessage,
              knownWorks,
              this.semantic,
              { skipAiContinuity },
            );
            if (settleAbortedBeforeStart()) return;
            if (attemptVersion === 0
              || currentMessage.sessionId !== resolvedSession.sessionId
              || JSON.stringify(currentMessage.sessionLink ?? null) !== JSON.stringify(resolvedSession.sessionLink ?? null)) {
              currentMessage = chat.assignSession(message.id, resolvedSession.sessionId, resolvedSession.sessionLink, attemptVersion === 0);
            }
            context.message = currentMessage;
            const memoryDirectory = isMemberSpeaker
              ? { totalActive: 0, truncated: false, items: [] }
              : this.store.memoryDirectory(24,true);
            const bareQuery = currentMessage.text.replace(/[。，,！!？?、；;：\s]+/g, '');
            const skipTrivialRecall = bareQuery.length === 0
              || /^(?:好|好的|好嘞|行|可以|不用了?|不需要|不要了?|算了|对|对啊|是的|没错|嗯|发吧|再来一次|再试一次|试一次吧|继续|开始吧)$/.test(bareQuery)
              || (callerOrigin?.channel === 'xiaoai' && bareQuery.length <= 4);
            const autoRecalled = !isMemberSpeaker && !skipTrivialRecall
              ? (await this.store.searchContextAsync({ query: currentMessage.text, automatic:true, excludeMessageId:message.id, limit: 3, touch: false }))
                  .hits
                  .filter(hit => hit.score >= 46 && !(hit.kind === 'message' && hit.messageId === message.id))
              : [];
            if (settleAbortedBeforeStart()) return;
            const subconscious = isMemberSpeaker ? undefined : this.store.peekSubconsciousForChat(this.subconscious.now());
            context.revisions = new Map(knownWorks.map(task => [task.id, task.revision]));

            // Always reset heartbeat clock right before attaching active turn state after async coalesce/lookup work.
            resetChatContextClock(context);
            const accessibleHistory = isMemberSpeaker
              ? []
              : isNonLocalCaller
                ? chat.history(undefined, 24).items.filter(item => isOriginAccessible(callerOrigin, item.origin)).slice(-12)
                : chat.history(undefined, 12).items;
            const recentContext = isMemberSpeaker
              ? undefined
              : isNonLocalCaller
                ? accessibleHistory.map(({ id, role, text, mode, status, taskIds, paths: itemPaths }) => ({
                    id,
                    role,
                    mode,
                    text: text.slice(-4096),
                    truncated: text.length > 4096,
                    status,
                    taskIds,
                    fileCount: itemPaths.length,
                  }))
                : chat.recentContext();
            const replyOrigin = context.deliveryOrigin ?? currentMessage.origin;
            chat.update(message.id, {
              status: 'processing',
              routing: {
                at: Date.now(),
                status: 'processing',
                actions: [],
                context: {
                  execution: this.factory.nativeTools ? 'native' : 'snapshot',
                  cwd: process.cwd(),
                  totalWorks: knownWorks.length,
                  truncated: knownWorks.length > 40,
                  works: knownWorks.slice(-40).map(({ id, prompt, status, revision }) => ({
                    id,
                    prompt: String(publicData(prompt.slice(0, 240))),
                    status,
                    revision,
                  })),
                  messages: accessibleHistory.map(item => ({
                    id: item.id,
                    role: item.role,
                    preview: String(publicData(item.text.slice(-160))),
                  })),
                  memoryDirectory,
                  ...(autoRecalled.length ? { autoRecalled } : {}),
                },
              },
            });
            const reply = context.replyId
              ? chat.update(context.replyId, { text: '', status: 'streaming', reason: undefined, origin: replyOrigin, sessionId: currentMessage.sessionId })
              : chat.create({
                  id: randomUUID(),
                  replyTo: message.id,
                  role: 'assistant',
                  origin: replyOrigin,
                  text: '',
                  status: 'streaming',
                  mode: this.factory.mode,
                  paths: [],
                  sessionId: currentMessage.sessionId,
                });
            context.replyId = reply.id;
            this.notifyOutbound();

            const trace = new PromptTrace(chat, { rootId: message.id, messageId: message.id, parentSpanId: message.id }, 'router', this.factory.mode, reply.id);
            const turn = createRouterTurnScope({ chatContext: context, routerTrace: trace });
            const attemptController = new AbortController();
            context.attemptController = attemptController;
            const onUserAbort = () => attemptController.abort(context.controller.signal.reason);
            context.controller.signal.addEventListener('abort', onUserAbort, { once: true });
            if (context.controller.signal.aborted) onUserAbort();
            const preTurnLeafId = isMemberSpeaker ? undefined : this.router?.leafId;
            let memberRouter: AgentPort | undefined;

            try {
              if (!isMemberSpeaker && this.agentBlog.hasActiveDiscussion(callerOrigin)) {
                resetChatContextClock(context);
                this.activeChatContext = context;
                const discussionTurn = await this.agentBlog.handleDiscussionTurn({
                  origin: callerOrigin,
                  userText: currentMessage.text,
                  signal: attemptController.signal,
                });
                accrueChatRun(context);
                if (context.controller.signal.aborted) throw context.controller.signal.reason;
                context.settled = true;
                this.store.transaction(() => {
                  chat.update(reply.id, {
                    text: this.publicText(discussionTurn.reply, {
                      channel: (context.deliveryOrigin ?? currentMessage.origin)?.channel ?? 'local',
                      turnKind: 'chat',
                    }),
                    status: 'completed',
                    ...(context.deliveryOrigin ? { origin: context.deliveryOrigin } : {}),
                  });
                  chat.routeAction(message.id, { id: randomUUID(), kind: 'blog', status: 'accepted', at: Date.now() });
                  chat.routeState(message.id, 'completed');
                  chat.update(message.id, { status: 'completed' });
                  this.lastRouterChatSeq = Math.max(this.lastRouterChatSeq, currentMessage.seq, reply.seq);
                });
                this.notifyOutbound();
                return;
              }
              const deliveryChannel = (context.deliveryOrigin ?? currentMessage.origin)?.channel ?? 'local';
              const carriedImages = resolveRecentSessionImages(this.store, currentMessage);
              const { routing: _omittedRouting, ...cleanCurrentMessage } = currentMessage;
              const promptMessage = carriedImages.length
                ? { ...cleanCurrentMessage, attachments: [...(cleanCurrentMessage.attachments ?? []), ...carriedImages] }
                : cleanCurrentMessage;

              let activeRouter: AgentPort;
              let payload: string;
              if (isMemberSpeaker) {
                const memberTools = createRouterTools(
                  this.createRouterToolHost(),
                  (messageId, callId, kind) => buildToolRequestId(this.currentTurn, messageId, callId, kind),
                  {
                    allowedPlugins: MEMBER_ALLOWED_PLUGINS,
                    allowedSkills: MEMBER_ALLOWED_SKILLS,
                    toolNames: new Set(['run_plugin', 'read_skill']),
                  },
                );
                memberRouter = await this.factory.create('router', `member-${message.id}`, memberTools, {
                  onEvent: event => this.observeRouterEvent(event),
                  allowedSkills: MEMBER_ALLOWED_SKILLS,
                  allowedMcpServers: MEMBER_ALLOWED_MCP_SERVERS,
                });
                activeRouter = memberRouter;
                payload = JSON.stringify({
                  kind: 'CHAT',
                  localTime: formatRouterLocalTime(),
                  message: promptMessage,
                  deliveryChannel,
                  ...buildVoiceTurnHint(this.home, deliveryChannel, MEMBER_ALLOWED_PLUGINS, MEMBER_ALLOWED_MCP_SERVERS),
                  availablePlugins: this.listEnabledPluginSummaries(MEMBER_ALLOWED_PLUGINS),
                  execution: this.factory.nativeTools ? 'native' : 'snapshot',
                  cwd: process.cwd(),
                  memoryDirectory: { total: 0, pinnedCount: 0, items: [] },
                  memberPrivacyNotice: '当前为家庭成员语音对话：仅可操作客厅/全屋公开智能家居，严禁透露或查询机主私人记忆、持仓与后台工作。',
                });
              } else {
                await this.syncRouterModelIfNeeded();
                activeRouter = this.router!;
                const imChannels = this.store.listImChannelViews()
                  .filter(c => c.enabled)
                  .map(({ id, platform, name, loginStatus, defaultTarget }) => ({ id, platform, name, loginStatus, defaultTarget }));
                const promptMemoryDirectory = compactRouterChatMemoryDirectory(
                  this.store.memoryDirectory(deliveryChannel === 'xiaoai' ? 10 : 12,true),
                );
                const promptAutoRecalled = autoRecalled.map(({ synapses: _synapses, neighbors, ...hit }) => ({
                  ...hit,
                  snippet: hit.snippet.length > 200 ? `${hit.snippet.slice(0, 200)}…` : hit.snippet,
                  ...(neighbors?.length
                    ? {
                        neighbors: neighbors.slice(0, 2).map(n => ({
                          ...n,
                          preview: n.preview.length > 100 ? `${n.preview.slice(0, 100)}…` : n.preview,
                        })),
                      }
                    : {}),
                }));
                const includeRecentContext = !this.router?.leafId;
                let promptContext = includeRecentContext
                  ? (this.factory.mode === 'real' ? compactRouterChatRecentContext(recentContext) : recentContext)
                  : undefined;
                if (!includeRecentContext) {
                  // Fastpath turns (e.g. MiOT/TV-IR) are recorded in SQLite without entering Router's SDK session;
                  // bridge only unseen turns after lastRouterChatSeq whenever an unseen fastpath turn exists.
                  const unseenItems = chat.history(currentMessage.seq, 8).items
                    .filter(m => m.seq > this.lastRouterChatSeq && (!isNonLocalCaller || isOriginAccessible(callerOrigin, m.origin)));
                  if (unseenItems.some(isFastpathMessage)) {
                    const formattedPrior = unseenItems.map(({ id, role, text, mode, status, taskIds, paths: itemPaths }) => ({
                      id,
                      role,
                      mode,
                      text: text.slice(-4096),
                      truncated: text.length > 4096,
                      status,
                      taskIds,
                      fileCount: itemPaths.length,
                    }));
                    promptContext = compactRouterChatRecentContext(formattedPrior, 6);
                  }
                }
                const promptWorks = compactRouterChatWorks(knownWorks, deliveryChannel === 'xiaoai' ? 2 : 3);
                const workingLedger = deliveryChannel === 'xiaoai'
                  ? undefined
                  : this.store.harness.buildWorkingLedgerDigest(1000);
                payload = JSON.stringify({
                  kind: 'CHAT',
                  localTime: formatRouterLocalTime(),
                  message: promptMessage,
                  deliveryChannel,
                  ...buildVoiceTurnHint(this.home, deliveryChannel),
                  availablePlugins: this.listEnabledPluginSummaries(),
                  ...(promptContext !== undefined ? { context: promptContext } : {}),
                  execution: this.factory.nativeTools ? 'native' : 'snapshot',
                  cwd: process.cwd(),
                  memoryDirectory: promptMemoryDirectory,
                  ...(workingLedger ? { workingLedger } : {}),
                  ...(imChannels.length ? { imChannels } : {}),
                  ...(promptAutoRecalled.length ? { autoRecalled: promptAutoRecalled } : {}),
                  ...(subconscious ? { subconscious } : {}),
                  works: promptWorks,
                });
              }

              if (context.controller.signal.aborted || this.closing) {
                throw context.controller.signal.reason ?? new Error('Service is shutting down');
              }
              resetChatContextClock(context);
              this.activeChatContext = context;
              let result = await this.turnStorage.run(turn, () => trace.run(activeRouter, payload, attemptController.signal));
              accrueChatRun(context);
              if (context.controller.signal.aborted) throw context.controller.signal.reason;
              if ((context.mergeVersion !== attemptVersion || this.hasInboundHold(currentMessage.origin)) && !context.hasSideEffectTool && !this.closing) {
                if (!isMemberSpeaker && preTurnLeafId !== undefined) this.router?.rewind?.(preTurnLeafId);
                retryCoalesce = true;
                return;
              }

              const evaluateReplyState = (rawReply: string) => {
                const actions = chat.get(message.id).routing?.actions ?? [];
                const dispatched = actions.some(a =>
                  (a.kind === 'new_work' || a.kind === 'followup' || a.kind === 'related_work') && a.status === 'accepted',
                );
                const executed = actions.some(a =>
                  ['new_work', 'followup', 'related_work', 'plugin', 'timer'].includes(a.kind) && a.status === 'accepted',
                );
                const inspectedWork = actions.some(a => a.kind === 'inspect' && a.status === 'accepted');
                const hasActiveWork = knownWorks.some(t => t.status === 'queued' || t.status === 'running');
                const channel = (context.deliveryOrigin ?? currentMessage.origin)?.channel ?? 'local';
                const cleaned = this.publicText(rawReply, {
                  channel,
                  turnKind: dispatched ? 'dispatch' : 'chat',
                });
                const audit = !executed && !isMemberSpeaker
                  ? detectUnbackedWorkPromise(cleaned, { hasActiveWork, inspectedWork })
                  : { matched: false };
                return { dispatched, executed, channel, cleaned, audit };
              };

              let replyState = evaluateReplyState(result);
              // T-08: Intercept hallucinated background-work promises when no execution tool ran,
              // then force one in-place corrective retry so Router either truly dispatches or answers honestly.
              if (replyState.audit.matched && !this.closing) {
                const interceptedPhrase = replyState.audit.phrase;
                chat.emit({
                  type: 'trace',
                  kind: 'empty_promise_detected',
                  rootId: message.id,
                  messageId: message.id,
                  actor: 'system',
                  label: '空头派单已拦截并触发纠正重跑',
                  status: 'warning',
                  data: { phrase: interceptedPhrase, channel: replyState.channel, action: 'intercept_and_retry' },
                });
                chat.update(reply.id, { text: '', status: 'streaming' });
                const correctionPayload = JSON.stringify({
                  kind: 'HOST_CORRECTION',
                  reason: 'UNBACKED_WORK_PROMISE',
                  blockedPhrase: interceptedPhrase,
                  blockedReplyPreview: replyState.cleaned.slice(0, 200),
                  instruction:
                    '你刚才在未调用任何执行工具（start_work / continue_work / run_plugin / manage_timer）的情况下声称已派发后台任务，该回复已被宿主拦截未发给老板。'
                    + '如果该请求确实需要后台处理，请立即调用相应工具后再给出简短确认；'
                    + '如果不需要派单，请直接如实回答老板，严禁虚构派单。',
                });
                const retryTrace = new PromptTrace(
                  chat,
                  { rootId: message.id, messageId: message.id, parentSpanId: message.id },
                  'router',
                  this.factory.mode,
                  reply.id,
                );
                turn.routerTrace = retryTrace;
                let retryFailed = false;
                try {
                  resetChatContextClock(context);
                  result = await this.turnStorage.run(turn, () => retryTrace.run(activeRouter, correctionPayload, attemptController.signal));
                  accrueChatRun(context);
                  if (context.controller.signal.aborted) throw context.controller.signal.reason;
                } catch (retryErr) {
                  if (context.controller.signal.aborted || this.closing) throw retryErr;
                  retryFailed = true;
                }
                if (!retryFailed && (context.mergeVersion !== attemptVersion || this.hasInboundHold(currentMessage.origin)) && !context.hasSideEffectTool && !this.closing) {
                  if (!isMemberSpeaker && preTurnLeafId !== undefined) this.router?.rewind?.(preTurnLeafId);
                  retryCoalesce = true;
                  return;
                }
                replyState = retryFailed ? { ...replyState, audit: { matched: true, phrase: interceptedPhrase } } : evaluateReplyState(result);
                if (replyState.audit.matched) {
                  // Still hallucinating after corrective retry: never send the bogus promise to the Boss.
                  const honestFallback = replyState.channel === 'xiaoai'
                    ? '刚才没有成功建立后台任务，需要我现在帮你查吗？ [[LISTEN]]'
                    : '抱歉，刚才没有成功创建后台任务（未触发实际派单）。如需后台处理，请告诉我，我重新为你派发。';
                  replyState = { ...replyState, cleaned: honestFallback };
                  chat.emit({
                    type: 'trace',
                    kind: 'empty_promise_blocked',
                    rootId: message.id,
                    messageId: message.id,
                    actor: 'system',
                    label: '空头派单重跑仍未落实，已改写为诚实兜底',
                    status: 'warning',
                    data: { phrase: replyState.audit.phrase, channel: replyState.channel, retryFailed },
                  });
                  this.store.notice(
                    'system',
                    'empty_promise_detected',
                    `已拦截空头派单承诺（「${interceptedPhrase ?? ''}」），纠正重跑后仍未调用工具，已替换为诚实兜底回复。`,
                  );
                } else {
                  chat.emit({
                    type: 'trace',
                    kind: 'empty_promise_resolved',
                    rootId: message.id,
                    messageId: message.id,
                    actor: 'system',
                    label: '空头派单经宿主纠正后已落实',
                    status: 'completed',
                    data: { phrase: interceptedPhrase, dispatched: replyState.executed, channel: replyState.channel },
                  });
                }
              }

              context.settled = true;
              const cleanReplyText = replyState.cleaned;
              this.store.transaction(() => {
                chat.update(reply.id, {
                  text: cleanReplyText,
                  status: 'completed',
                  ...(context.deliveryOrigin ? { origin: context.deliveryOrigin } : {}),
                  ...(turn.xiaoaiMusicPlaybackStarted ? { suppressXiaoaiSpeech: true } : {}),
                });
                if (!chat.get(message.id).routing?.actions.length) {
                  chat.routeAction(message.id, { id: randomUUID(), kind: 'reply', status: 'accepted', at: Date.now() });
                }
                chat.routeState(message.id, 'completed');
                chat.update(message.id, { status: 'completed' });
                for (const id of chat.get(message.id).taskIds) chat.link(reply.id, id);
                if (!isMemberSpeaker) {
                  if (subconscious) this.store.advanceSubconsciousTurn(subconscious.pendingInsight?.id, this.subconscious.now());
                  this.lastRouterChatSeq = Math.max(this.lastRouterChatSeq, currentMessage.seq, reply.seq);
                  this.checkpoint();
                }
              });
              if (!isMemberSpeaker) {
                this.refreshSegmentHandoffIfNeeded();
              }
              this.notifyOutbound();
              return;
            } catch (error) {
              if ((context.mergeVersion !== attemptVersion || this.hasInboundHold(currentMessage.origin)) && !context.hasSideEffectTool && !context.controller.signal.aborted && !this.closing) {
                if (!isMemberSpeaker && preTurnLeafId !== undefined) this.router?.rewind?.(preTurnLeafId);
                retryCoalesce = true;
                return;
              }
              if (!isMemberSpeaker && preTurnLeafId !== undefined && !context.hasSideEffectTool) {
                this.router?.rewind?.(preTurnLeafId);
              }
              context.settled = true;
              const status = (context.controller.signal.aborted || this.closing) ? 'interrupted' : 'failed';
              const detail = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim();
              const failReason = status === 'interrupted'
                ? 'F.R.I.D.A.Y. 回复未完成；已保留公开输出和真实错误轨迹，不自动重放。'
                : isRetryableModelError(error)
                  ? `这条我没答上：模型那边暂时过载或限流（${detail.slice(0, 120)}），备用模型也没接住。过一会儿再发我一次。`
                  : `这条我没答上：${detail.slice(0, 200) || '未知错误'}`;
              chat.update(reply.id, { status, reason: failReason });
              chat.routeState(message.id, status);
              chat.update(message.id, { status, reason: error instanceof Error ? '处理未完成，可查看执行轨迹。' : '处理失败。' });
              this.notifyOutbound();
              return;
            } finally {
              this.activeChatContext = undefined;
              try {
                memberRouter?.close();
                memberRouter = undefined;
                if (isMemberSpeaker) {
                  await rm(join(this.home, 'sdk', `member-${message.id}`), { recursive: true, force: true }).catch(() => {});
                }
              } finally {
                context.controller.signal.removeEventListener('abort', onUserAbort);
                context.attemptController = undefined;
              }
            }
          }
        });
        if (!retryCoalesce || context.settled) break;
      }
    })().catch((error: unknown) => {
      if (!context.settled) {
        context.settled = true;
        try {
          const isAbortOrShutdown = this.closing || context.controller.signal.aborted;
          const status = isAbortOrShutdown ? 'interrupted' : 'failed';
          const detail = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim();
          const msgRecord = chat.get(message.id);
          if (msgRecord.routing?.status === 'processing') {
            chat.routeState(message.id, status);
          }
          if (msgRecord.status === 'queued' || msgRecord.status === 'processing') {
            chat.update(message.id, {
              status,
              reason: isAbortOrShutdown
                ? 'F.R.I.D.A.Y. 处理前已停止；不会自动重发。'
                : `处理失败：${detail.slice(0, 200) || '未知错误'}`,
            });
          }
          if (context.replyId) {
            const replyRecord = chat.get(context.replyId);
            if (replyRecord.status === 'streaming') {
              chat.update(context.replyId, {
                status,
                reason: isAbortOrShutdown
                  ? 'F.R.I.D.A.Y. 回复未完成；已保留公开输出和真实错误轨迹，不自动重放。'
                  : `这条我没答上：${detail.slice(0, 200) || '未知错误'}`,
              });
            }
          }
          this.notifyOutbound();
        } catch {
          // Ignore store errors if shutdown already closed the DB.
        }
      }
    }).finally(() => {
      this.subconscious.touchChatActivity();
      this.chatRuns.delete(message.id);
      this.chatJobs.delete(pending);
    });

    this.chatJobs.add(pending);
    return message;
  }

  stopReply(id: string) {
    const message = this.store.conversation.get(id);
    const run = this.chatRuns.get(message.role === 'assistant' ? message.replyTo ?? id : id);
    if (run) {
      run.controller.abort(new Error('User stopped the Router reply; independent background works are unchanged'));
      run.wakeCoalesce?.();
      if (!run.replyId) {
        this.store.conversation.update(run.message.id, { status: 'interrupted', reason: '已停止排队中的回复；后台工作不受影响。' });
        this.notifyOutbound();
      }
      return { messageId: id, state: 'stop_requested' };
    }
    let stoppedBackgroundReply = false;
    for (const workerRun of this.runs.values()) {
      if (workerRun.replyId === id || message.taskIds.includes(workerRun.id)) {
        if (workerRun.replyController && !workerRun.replyController.signal.aborted) {
          workerRun.replyController.abort(new Error('User stopped background Router delivery'));
          stoppedBackgroundReply = true;
        }
      }
    }
    return { messageId: id, state: stoppedBackgroundReply ? 'stop_requested' : message.status };
  }

  stopImSessionReplies(origin?: MessageOrigin): number {
    if (!origin?.channel || origin.channel === 'local') return 0;
    let count = 0;
    for (const run of this.chatRuns.values()) {
      if (sameImSession(run.message.origin, origin) && !run.controller.signal.aborted && !run.settled && !run.hasSideEffectTool) {
        run.controller.abort(new Error('Superseded by newer voice utterance on same speaker'));
        run.wakeCoalesce?.();
        if (!run.replyId) {
          this.store.conversation.update(run.message.id, { status: 'interrupted', reason: '已被新的语音指令打断；后台工作不受影响。' });
        }
        count++;
      }
    }
    if (count > 0) this.notifyOutbound();
    return count;
  }

  private checkpoint() {
    if (this.router?.checkpoint) {
      this.store.conversation.setMeta('router_checkpoint', {
        ...this.router.checkpoint,
        lastChatSeq: this.lastRouterChatSeq,
      });
    }
  }

  private releaseWorkerSlot(taskId: string): void {
    this.activeWorkerSlots.delete(taskId);
    this.pumpWorkerQueue();
  }

  private acquireWorkerSlot(run: Run): Promise<void> {
    const limit = resolveMaxConcurrentWorkers();
    if (this.activeWorkerSlots.has(run.id)) return Promise.resolve();
    if (this.activeWorkerSlots.size < limit && this.slotWaiters.length === 0) {
      this.activeWorkerSlots.add(run.id);
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const entry = {
        run,
        resolve: () => {
          run.controller.signal.removeEventListener('abort', onAbort);
          resolve();
        },
        reject: (err?: unknown) => {
          run.controller.signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      };
      const onAbort = () => {
        const idx = this.slotWaiters.indexOf(entry);
        if (idx >= 0) this.slotWaiters.splice(idx, 1);
        reject(run.controller.signal.reason ?? new Error('Task stopped while waiting for worker concurrency slot'));
      };
      if (run.controller.signal.aborted || this.closing) {
        onAbort();
        return;
      }
      run.controller.signal.addEventListener('abort', onAbort, { once: true });
      this.slotWaiters.push(entry);
    });
  }

  private pumpWorkerQueue(): void {
    const limit = resolveMaxConcurrentWorkers();
    while (this.activeWorkerSlots.size < limit && this.slotWaiters.length > 0 && !this.closing) {
      const waiter = this.slotWaiters.shift()!;
      if (!this.runs.has(waiter.run.id) || waiter.run.stopping || waiter.run.controller.signal.aborted) continue;
      this.activeWorkerSlots.add(waiter.run.id);
      waiter.resolve();
    }
    while (this.activeWorkerSlots.size < limit && this.queuedWorkers.length > 0 && !this.closing) {
      const next = this.queuedWorkers.shift()!;
      if (!this.runs.has(next.run.id) || next.run.stopping || next.run.controller.signal.aborted) continue;
      const current = this.store.get(next.run.id);
      if (current.status !== 'queued' || current.revision !== next.run.revision) continue;
      this.activeWorkerSlots.add(next.run.id);
      if (next.isChatWork) {
        this.store.transition(next.run.id, 'running');
      }
      next.run.lastTick = performance.now();
      next.run.lastWall = Date.now();
      this.launch(next.run, next.launchWork);
    }
  }

  private launch(run: Run, work: () => Promise<void>) {
    run.jobs++;
    const job = work().catch(async (error: unknown) => {
      if (run.controller.signal.aborted) return;
      const detail = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim().slice(0, 600) || '未知错误';
      for (const op of this.store.operations(run.id)) {
        if (['requested', 'started'].includes(op.status)) {
          op.status = 'cancel_requested';
          this.store.operation(op);
          if (!op.fileId.startsWith('native:')) this.executor?.stop(op.id);
        }
      }
      if (run.reads.size > 0 || this.store.operations(run.id).some(unsettled)) {
        this.stop(run.id, `模型或执行器请求失败：${detail}`, 'failed');
        return;
      }
      if (await this.routeWorkerFailure(run, detail)) return;
      if (!run.controller.signal.aborted) this.stop(run.id, `模型或执行器请求失败：${detail}`, 'failed');
    }).finally(async () => {
      if (run.stopping && run.reads.size) await Promise.all([...run.reads.values()]);
      run.jobs--;
      this.jobs.delete(job);
      if (run.stopping && run.jobs === 0) {
        const uncertain = this.store.operations(run.id).some(unsettled);
        if (run.stopping !== 'paused' && uncertain) {
          this.finish(run, 'paused', '取消或失败后无法确认操作结算；工作保持暂停，不会自动重放');
        } else {
          this.finish(
            run,
            run.stopping,
            run.stopping === 'cancelled'
              ? '取消已确认：所有在途操作均已结算'
              : this.store.get(run.id).reason,
          );
        }
      }
    });
    this.jobs.add(job);
  }

  private publicText(text: string, options?: { channel?: string; turnKind?: ReplyTurnKind }): string {
    const sanitized = sanitizePublicReply(text, this.store.list().map(task => task.id), this.home);
    if (!options) return sanitized;
    return enforceChannelReplyHygiene(sanitized, {
      channel: options.channel,
      turnKind: options.turnKind ?? 'chat',
    });
  }

  private valid(run: Run): boolean {
    const task = this.store.get(run.id);
    return !run.controller.signal.aborted && task.revision === run.revision && ['queued', 'running'].includes(task.status);
  }

  private async routeWorkerFailure(run: Run, detail: string): Promise<boolean> {
    if (run.reads.size > 0 || this.store.operations(run.id).some(unsettled)) return false;
    const task = this.store.get(run.id);
    if (this.timers.willNextFailureBeSilent(task)) return false;
    if (!this.router || !task.originMessageId || !this.valid(run)) return false;
    const deliveryOrigin = run.deliveryOrigin ?? task.origin;
    try {
      const handled = await this.serialRouter(run, async () => {
        if (run.reads.size > 0 || this.store.operations(run.id).some(unsettled)) return false;
        const chainKey = resolveReportChainKey(this.store, task);
        const turnInit: Partial<RouterTurnScope> = {
          activeFailureTask: {
            id: task.id,
            reason: `模型或执行器请求失败：${detail}`,
            workerModel: task.workerModel,
            originMessageId: task.originMessageId,
          },
        };
        let turnDispatched = false;
        let turnSentFile = false;
        const text = await this.prompt(run, this.router!, JSON.stringify({
          kind: 'WORKER_FAILED',
          taskId: task.id,
          prompt: task.prompt,
          cwd: task.cwd,
          ...(task.workerModel ? { workerModel: task.workerModel } : {}),
          error: detail,
          deliveryChannel: deliveryOrigin?.channel ?? 'local',
          ...buildVoiceTurnHint(this.home, deliveryOrigin?.channel ?? 'local'),
          autoDispatchesRemaining: Math.max(0, 2 - this.reportAutoDispatches.get(chainKey)),
        }), turnInit, scope => {
          turnDispatched = scope.reportTurnDispatched;
          turnSentFile = scope.reportTurnSentFile;
        });
        if (!this.valid(run)) return false;
        if (run.replyId) {
          // Structured L0 silence: any internal retry dispatch without sending a file stays silent regardless of Router wording.
          if (turnDispatched && !turnSentFile) {
            this.store.conversation.delete(run.replyId);
          } else {
            this.store.conversation.update(run.replyId, {
              text,
              status: 'completed',
              deliveryTier: 'L2',
              ...(run.deliveryOrigin ? { origin: run.deliveryOrigin } : {}),
            });
          }
          run.replyId = undefined;
          this.notifyOutbound();
        }
        return true;
      });
      if (!handled) return false;
    } catch (routerError) {
      if (run.replyId && run.replyDeliveryAborted && !run.controller.signal.aborted) {
        this.store.conversation.update(run.replyId, { status: 'interrupted', reason: '已停止播报失败说明。' });
        run.replyId = undefined;
        this.notifyOutbound();
      } else {
        console.warn(`[friday] WORKER_FAILED router turn failed for task ${task.id}:`, routerError instanceof Error ? routerError.message : String(routerError));
      }
      return false;
    }
    if (run.reads.size > 0 || this.store.operations(run.id).some(unsettled)) {
      this.finish(run, 'paused', '失败结算前发现未决操作；工作保持暂停，不会自动重放');
      return true;
    }
    run.failureRouted = true;
    this.finish(run, 'failed', `模型或执行器请求失败：${detail}`);
    return true;
  }

  private serialRouter<T>(
    run: Run,
    work: () => Promise<T>,
    priority: 'interactive' | 'background' = 'background',
  ): Promise<T> {
    return this.enqueueRouter(priority, async () => {
      if (!this.valid(run)) throw new Error('Task no longer active');
      await this.syncRouterModelIfNeeded();
      return work();
    });
  }

  submit(requestId: string, prompt: string, paths: string[], limitMs: number, chatWork?: ChatWork): Promise<Task> {
    const pending = this.submitTask(requestId, prompt, paths, limitMs, chatWork);
    this.submissions.add(pending);
    void pending.finally(() => this.submissions.delete(pending)).catch(() => {});
    return pending;
  }

  private async submitTask(requestId: string, prompt: string, paths: string[], limitMs: number, chatWork?: ChatWork): Promise<Task> {
    if (this.closing) throw new Error('Service is shutting down');
    this.subconscious.arouse('Task submission activity');
    const fingerprint = createHash('sha256').update(JSON.stringify({
      prompt,
      paths,
      limitMs,
      sourceTaskId: chatWork?.source?.id,
      cwd: chatWork?.cwd,
      contextBrief: chatWork?.contextBrief,
      memoryIds: chatWork?.memoryIds,
      profile: chatWork?.profile,
      modelTier: chatWork?.modelTier,
      workerModel: chatWork?.workerModel,
    })).digest('hex');
    const previous = this.store.byRequest(requestId);
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new Error('Request ID already used with different task parameters');
      return previous;
    }

    const id = randomUUID();
    const source = chatWork?.source;
    const native = this.factory.nativeTools === true;
    let cwd: string | undefined;
    if (native) {
      let candidate = chatWork?.cwd ?? (source ? source.cwd : undefined) ?? paths[0] ?? process.cwd();
      if (!isAbsolute(candidate)) throw new Error('Native working directory must be an absolute path');
      const info = await stat(candidate);
      if (chatWork?.cwd && !info.isDirectory()) throw new Error('cwd must be a directory');
      if (info.isFile()) candidate = dirname(candidate);
      else if (!info.isDirectory()) throw new Error('Native path hint must be a file or directory');
      cwd = await realpath(candidate);
    }
    if (source && !native) {
      for (const file of source.files) await readSnapshot(this.home, source.id, file);
    }
    const authorizedPaths = source ? source.files.map(file => join(this.home, 'tasks', source.id, 'inputs', file.id)) : paths;
    let files: InputFile[] = native || (chatWork && !authorizedPaths.length) ? [] : await snapshot(this.home, id, authorizedPaths);
    if (source && !native) {
      if (files.some((file, index) => file.sha256 !== source.files[index]!.sha256)) {
        await rm(join(this.home, 'tasks', id), { recursive: true, force: true });
        throw new Error('Source snapshot changed during continuation');
      }
      files = files.map((file, index) => ({ ...file, name: source.files[index]!.name }));
    }

    const duplicate = this.store.byRequest(requestId);
    if (duplicate || this.closing || chatWork?.signal.aborted) {
      await rm(join(this.home, 'tasks', id), { recursive: true, force: true });
      if (this.closing) throw new Error('Service is shutting down');
      if (chatWork?.signal.aborted) throw new Error('Router request stopped before dispatch');
      if (source) {
        const current = this.store.get(source.id);
        const isActiveReportSource = this.currentTurn?.activeReportTask?.id === source.id && current.status === 'running';
        if (current.revision !== source.revision || (!isActiveReportSource && !['completed', 'failed', 'cancelled'].includes(current.status))) {
          throw new SourceChangedError('Source work changed before dispatch');
        }
      }
      if (duplicate!.fingerprint !== fingerprint) throw new Error('Request ID already used with different task parameters');
      return duplicate!;
    }

    const imageFilePattern = /\.(png|jpe?g|gif|webp|bmp|heic|heif)$/i;
    const originMessage = chatWork?.originMessageId ? this.store.conversation.get(chatWork.originMessageId) : undefined;
    const messageAttachments = originMessage ? resolveMessageAttachments(this.store, originMessage) : [];
    const combinedAttachments = dedupeAttachments([...(chatWork?.attachments ?? []), ...messageAttachments]);
    const hasImages = paths.some(p => imageFilePattern.test(p))
      || files.some(f => imageFilePattern.test(f.name))
      || combinedAttachments.some(a => a.kind === 'image' || a.mimeType?.startsWith('image/'))
      || imageFilePattern.test(prompt);

    const pool = this.modelHub.getModelPool();
    const { excludedSpecs, excludedProviders } = (chatWork && !chatWork.workerModel)
      ? resolveExcludedFailures(this.store, pool, chatWork.originMessageId, this.currentTurn?.activeFailureTask)
      : { excludedSpecs: [] as string[], excludedProviders: [] as string[] };

    const resolutionInput = {
      model: chatWork?.workerModel,
      tier: chatWork?.modelTier,
      thinkingLevel: chatWork?.thinkingLevel,
      profile: chatWork?.profile,
      instruction: prompt,
      contextBrief: chatWork?.contextBrief,
      fileCount: paths.length || files.length,
      hasImages,
      isTimer: requestId.startsWith('timer:'),
      ...(excludedSpecs.length ? { excludedSpecs } : {}),
      ...(excludedProviders.length ? { excludedProviders } : {}),
    };
    const fallbackLevelForTier = (tier: ModelTier | undefined): ThinkingLevel | undefined => (
      tier === 'fast' ? 'low' : tier === 'strong' ? 'high' : tier === 'balanced' ? 'medium' : undefined
    );
    let resolvedModel: {
      model?: string;
      tier?: ModelTier;
      thinkingLevel?: ThinkingLevel;
      confidence?: number;
      needsQualityGate?: boolean;
      needsQualityGateProb?: number;
      source?: DecisionSource;
      attempted?: boolean;
      usage?: { inputTokens: number; outputTokens?: number; totalTokens: number };
      fallbackReason?: string;
    };
    try {
      if (pool.length > 0 || this.modelHub.disabledProviders().length > 0) {
        resolvedModel = await this.modelHub.decideWorkerModel(resolutionInput);
      } else if (this.factory.resolveWorkerModel) {
        const custom = this.factory.resolveWorkerModel(resolutionInput);
        resolvedModel = {
          ...custom,
          thinkingLevel: chatWork?.thinkingLevel ?? fallbackLevelForTier(custom.tier),
          source: 'heuristic',
          attempted: false,
        };
      } else {
        const tier = chatWork?.modelTier ?? (chatWork?.workerModel || chatWork?.profile ? inferModelTier(resolutionInput) : undefined);
        resolvedModel = {
          model: chatWork?.workerModel,
          tier,
          thinkingLevel: chatWork?.thinkingLevel ?? fallbackLevelForTier(tier),
          source: 'heuristic',
          attempted: false,
        };
      }
    } catch (error) {
      await rm(join(this.home, 'tasks', id), { recursive: true, force: true });
      throw error;
    }

    if (this.closing || chatWork?.signal.aborted) {
      await rm(join(this.home, 'tasks', id), { recursive: true, force: true });
      if (this.closing) throw new Error('Service is shutting down');
      throw new Error('Router request stopped before dispatch');
    }
    const breaker = chatWork ? detectProviderFailureBreaker(this.store, resolvedModel.model) : undefined;
    if (breaker) {
      await rm(join(this.home, 'tasks', id), { recursive: true, force: true });
      throw new Error(breaker);
    }

    const sourceOriginSession = chatWork?.source?.sessionId
      ?? (chatWork?.source?.originMessageId
        ? (() => { try { return this.store.conversation.get(chatWork.source.originMessageId!).sessionId; } catch { return undefined; } })()
        : undefined);
    const taskSessionId = originMessage?.sessionId ?? sourceOriginSession ?? formatTaskSessionId(id);
    const resolvedTimerId = chatWork?.timerId ?? parseTimerIdFromRequestId(requestId);
    const resolvedTaskOrigin = chatWork
      ? (chatWork.origin ?? (chatWork.originMessageId ? this.store.conversation.get(chatWork.originMessageId).origin : chatWork.source?.origin))
      : undefined;
    const resolvedInitiator: RunInitiator | undefined = chatWork?.initiator
      ?? (resolvedTimerId ? { kind: 'timer', id: resolvedTimerId } : undefined)
      ?? (resolvedTaskOrigin?.channel === 'xiaoai' ? { kind: 'voice' } : chatWork ? { kind: 'person' } : { kind: 'system' });

    const task: Task = {
      id,
      requestId,
      fingerprint,
      prompt,
      files,
      limitMs,
      activeMs: 0,
      status: 'queued',
      revision: 0,
      mode: this.factory.mode,
      createdAt: Date.now(),
      sessionId: taskSessionId,
      execution: native ? 'native' : 'snapshot',
      cwd,
      paths: native ? (paths.length ? paths : source?.paths ?? []) : undefined,
      origin: resolvedTaskOrigin,
      originMessageId: chatWork?.originMessageId,
      parentTaskId: chatWork?.parentTaskId,
      parentSpanId: chatWork?.parentSpanId,
      contextBrief: chatWork?.contextBrief,
      memoryIds: chatWork?.memoryIds,
      profile: chatWork?.profile,
      modelTier: resolvedModel.tier,
      workerModel: resolvedModel.model,
      thinkingLevel: resolvedModel.thinkingLevel,
      decisionSource: resolvedModel.source,
      decisionConfidence: resolvedModel.confidence,
      ...(resolvedModel.needsQualityGate === false ? { skipQualityGate: true } : {}),
      ...(resolvedInitiator ? { initiator: resolvedInitiator } : {}),
      ...(resolvedTimerId ? { timerId: resolvedTimerId } : {}),
    };

    try {
      this.store.transaction(() => {
        if (source) {
          const current = this.store.get(source.id);
          const isActiveReportSource = this.currentTurn?.activeReportTask?.id === source.id && current.status === 'running';
          if (current.revision !== source.revision || (!isActiveReportSource && !['completed', 'failed', 'cancelled'].includes(current.status))) {
            throw new SourceChangedError('Source work changed or was stopped while preparing this dispatch; no related work was created');
          }
        }
        this.store.create(task);
        if (chatWork?.originMessageId) this.store.conversation.link(chatWork.originMessageId, task.id);
        if (originMessage?.text?.trim()) {
          const explicitConstraints = extractExplicitConstraints(originMessage.text);
          const matterKey = cwd ? `cwd:${cwd}` : `task:${task.id}`;
          this.store.harness.upsertMatter({
            key: matterKey,
            title: prompt.slice(0, 120),
            cwd,
            taskId: task.id,
            ...(explicitConstraints.length ? { addConstraints: explicitConstraints } : {}),
          });
        }
      });
    } catch (error) {
      await rm(join(this.home, 'tasks', id), { recursive: true, force: true });
      if (!(error instanceof SourceChangedError)) {
        const existing = this.store.byRequest(requestId);
        if (existing) {
          if (existing.fingerprint !== fingerprint) {
            throw new Error('Request ID already used with different task parameters');
          }
          return existing;
        }
      }
      throw error;
    }

    if (resolvedModel.attempted) {
      this.store.conversation.span(
        {
          rootId: chatWork?.originMessageId ?? task.id,
          ...(chatWork?.originMessageId ? { messageId: chatWork.originMessageId } : {}),
          taskId: task.id,
          spanId: `${task.id}:decision:route`,
          parentSpanId: task.id,
        },
        'system',
        'Gemini Decision 2 选模定级',
        isGeminiDecisionSource(resolvedModel.source) ? 'completed' : 'fallback',
        {
          request: {
            endpoint: '/v1beta/decisions',
            decisionModel: GEMINI_DECISION_MODEL,
            profile: resolutionInput.profile ?? 'general',
            ...(resolutionInput.tier ? { preferredTier: resolutionInput.tier } : {}),
            ...(resolutionInput.thinkingLevel ? { preferredLevel: resolutionInput.thinkingLevel } : {}),
            fileCount: resolutionInput.fileCount,
            hasImages: resolutionInput.hasImages,
            isTimer: resolutionInput.isTimer,
            candidateCount: pool.length,
            ...(resolutionInput.excludedSpecs ? { excludedSpecs: resolutionInput.excludedSpecs } : {}),
            ...(resolutionInput.excludedProviders ? { excludedProviders: resolutionInput.excludedProviders } : {}),
            instructionPreview: prompt.slice(0, 320),
          },
          model: resolvedModel.model,
          thinkingLevel: resolvedModel.thinkingLevel,
          source: resolvedModel.source,
          ...(resolvedModel.confidence !== undefined ? { confidence: resolvedModel.confidence } : {}),
          ...(resolvedModel.needsQualityGate !== undefined ? { needsQualityGate: resolvedModel.needsQualityGate, needsQualityGateProb: resolvedModel.needsQualityGateProb } : {}),
          ...(resolvedModel.usage ? { usage: resolvedModel.usage } : {}),
          ...(resolvedModel.fallbackReason ? { fallbackReason: resolvedModel.fallbackReason } : {}),
        },
      );
    }

    const run: Run = {
      id,
      revision: 0,
      controller: new AbortController(),
      jobs: 0,
      activeCalls: 0,
      clockUncertain: false,
      reads: new Map(),
      completions: [],
      lastTick: performance.now(),
      lastWall: Date.now(),
      ...(combinedAttachments.length ? { attachments: combinedAttachments } : {}),
    };
    this.runs.set(id, run);

    const limit = resolveMaxConcurrentWorkers();
    if (chatWork) {
      if (this.activeWorkerSlots.size < limit) {
        this.activeWorkerSlots.add(id);
        this.store.transition(id, 'running');
        this.launch(run, () => this.work(run));
        return this.store.get(id);
      }
      this.queuedWorkers.push({ run, isChatWork: true, launchWork: () => this.work(run) });
      return this.store.get(id);
    }

    const launchNonChat = async () => {
      await this.serialRouter(run, async () => {
        if (!this.valid(run)) return;
        if (this.store.get(id).status === 'queued') this.store.transition(id, 'running');
        run.lastTick = performance.now();
        run.lastWall = Date.now();
        let dispatched = false;
        const dispatch = async () => {
          if (!this.valid(run)) throw new Error('Task was stopped');
          if (!dispatched) {
            dispatched = true;
            this.launch(run, () => this.work(run));
          }
          return JSON.stringify({ taskId: id, state: 'dispatched' });
        };
        await this.prompt(run, this.router!, JSON.stringify({ kind: 'NEW_TASK', taskId: id, prompt, files }), { dispatch });
        if (!dispatched && this.valid(run)) throw new Error('Router did not dispatch the task');
      });
    };
    if (this.activeWorkerSlots.size < limit) {
      this.activeWorkerSlots.add(id);
      this.launch(run, launchNonChat);
    } else {
      this.queuedWorkers.push({
        run,
        isChatWork: false,
        launchWork: launchNonChat,
      });
    }
    return task;
  }

  private async work(run: Run) {
    const task = this.store.get(run.id);
    const savedCheckpoint = run.resumed
      ? this.store.conversation.meta<{ sessionFile?: string; leafId?: string } | null>(`worker_checkpoint:${task.id}`)
      : undefined;
    const canRestore = Boolean(
      run.resumed
      && savedCheckpoint?.sessionFile
      && savedCheckpoint.leafId
      && existsSync(savedCheckpoint.sessionFile),
    );
    const restoreCheckpoint = canRestore
      ? { sessionFile: savedCheckpoint!.sessionFile!, leafId: savedCheckpoint!.leafId! }
      : undefined;
    const activeToolScenes = new Map<string, { scene: Cs80SceneId; caption: string }>();
    const extractBashCmd = (data: unknown): string => {
      if (typeof data === 'string') {
        try {
          const parsed = JSON.parse(data) as { command?: unknown; CommandLine?: unknown };
          if (typeof parsed?.command === 'string') return parsed.command;
          if (typeof parsed?.CommandLine === 'string') return parsed.CommandLine;
        } catch {
          return data;
        }
      }
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        const obj = data as { command?: unknown; CommandLine?: unknown };
        if (typeof obj.command === 'string') return obj.command;
        if (typeof obj.CommandLine === 'string') return obj.CommandLine;
      }
      return '';
    };
    const approvedCommandHashes = run.approvedCommandHashes ?? (run.approvedCommandHashes = new Set<string>());
    const worker = await this.factory.create(
      'worker',
      run.id,
      task.execution === 'native'
        ? []
        : [{
            name: 'start_read',
            description: 'Start an asynchronous read of a permitted snapshot file. Input must be a listed file ID, such as f0. Returns an operation ID, not file contents.',
            execute: async (fileId, callId) => {
              if (!this.valid(run)) throw new Error('Task is no longer active');
              const file = task.files.find(item => item.id === fileId);
              if (!file) throw new Error('File ID is not authorized');
              if (run.reads.size >= 32) throw new Error('Too many pending reads');
              const op: Operation = {
                id: randomUUID(),
                taskId: task.id,
                revision: run.revision,
                fileId,
                status: 'requested',
                parentSpanId: run.trace?.toolSpan(callId),
              };
              const promise = this.ensureExecutor()
                .then(exec => exec.start(op, file))
                .catch(() => {
                  const unknown: Operation = { ...op, status: 'unknown', error: 'Executor could not accept the operation; no automatic replay' };
                  this.store.operation(unknown);
                  return unknown;
                });
              recordRunProgress(run);
              run.reads.set(op.id, promise);
              void promise.then(result => {
                accrueTaskRun(this.store, run);
                recordRunProgress(run);
                run.reads.delete(op.id);
                if (this.valid(run)) run.completions.push(result);
              });
              return JSON.stringify({ operationId: op.id, state: 'requested' });
            },
          }],
      {
        execution: task.execution ?? 'snapshot',
        cwd: task.cwd,
        profile: task.profile,
        tier: task.modelTier,
        thinkingLevel: task.thinkingLevel,
        model: task.workerModel,
        approvedCommandHashes,
        ...(restoreCheckpoint ? { restore: restoreCheckpoint } : {}),
        nativeTool: event => {
          recordRunProgress(run);
          const id = `${task.id}:${event.id}`;
          if (event.phase === 'start') {
            if (!this.valid(run)) throw new Error('Task is no longer active');
            this.store.operation({
              id,
              taskId: task.id,
              revision: run.revision,
              fileId: `native:${event.name}`,
              status: 'started',
              parentSpanId: run.trace?.toolSpan(event.id),
            });
          } else {
            const previous = this.store.operationById(id, task.id);
            if (!previous) throw new Error('Native tool start record missing');
            this.store.operation({
              ...previous,
              status: event.interrupted ? 'unknown' : event.error ? 'failed' : 'succeeded',
              error: event.interrupted ? '本机工具已中断，副作用结果未经确认；不会自动重放' : event.error ? '本机工具失败，详情见工具轨迹' : undefined,
            });
            if (event.interrupted) this.stop(task.id, '本机工具超时或中断，副作用结果未经确认；工作暂停，不会自动重放', 'paused');
          }
        },
        onEvent: event => {
          if (event.kind !== 'retry_start' && event.kind !== 'retry_end') {
            recordRunProgress(run);
          }
          if (event.kind === 'tool_start' && (event.toolName === 'bash' || event.toolName === 'run_command') && event.id) {
            const matched = classifyBashCommandCs80Scene(extractBashCmd(event.data));
            if (matched) {
              activeToolScenes.set(event.id, matched);
              notifyCs80Scene({
                scene: matched.scene,
                phase: 'start',
                holdSec: 30,
                caption: matched.caption,
              });
            }
          } else if (event.kind === 'tool_end' && event.id) {
            const active = activeToolScenes.get(event.id);
            if (active) {
              activeToolScenes.delete(event.id);
              notifyCs80Scene(
                event.error
                  ? { scene: active.scene, phase: 'end', tailSec: 0 }
                  : { scene: active.scene, phase: 'pulse', holdSec: 4.0, caption: active.caption },
              );
            }
          }
          run.trace?.observe(event);
        },
      },
    );
    run.worker = worker;
    if (!this.valid(run)) { worker.close(); return; }
    const current = this.store.get(task.id);
    current.sessionFile = worker.sessionFile;
    this.store.save(current);

    const prior = task.parentTaskId ? this.store.get(task.parentTaskId) : undefined;
    const recalledMemories = await this.store.memoriesForContextAsync({
      memoryIds: task.memoryIds,
      cwd: task.cwd,
      queryText: task.prompt,
      limit: 8,
    });
    const initialPeers = task.execution === 'native' ? this.activePeersInCwd(task.cwd, task.id) : [];
    const activeMatter = this.store.harness.getMatterForCwd(task.cwd);
    const activeConstraints = activeMatter?.decidedConstraints?.slice(-8) ?? [];
    const originMessage = task.originMessageId
      ? (() => { try { return this.store.conversation.get(task.originMessageId!); } catch { return undefined; } })()
      : undefined;
    const recentSessionUserTurns = originMessage?.sessionId
      ? this.store.conversation.recentHumanUserMessages(originMessage.seq, 4)
          .filter(m => m.sessionId === originMessage.sessionId && m.id !== originMessage.id)
          .slice(-2)
          .map(m => ({ seq: m.seq, text: m.text.slice(0, 600) }))
      : [];
    const userVerbatim = originMessage?.text?.trim()
      ? {
          originalMessageId: originMessage.id,
          originalText: originMessage.text.slice(0, 4000),
          ...(recentSessionUserTurns.length ? { recentUserTurns: recentSessionUserTurns } : {}),
          note: 'Host-injected Boss verbatim request. Honor every explicit constraint or prohibition verbatim even if prompt paraphrased it.',
        }
      : undefined;

    const compiledContext = (task.contextBrief || recalledMemories.length || initialPeers.length || activeConstraints.length || task.profile || task.workerModel || task.modelTier || task.thinkingLevel)
      ? {
          profile: task.profile ?? 'general',
          ...(task.modelTier ? { modelTier: task.modelTier } : {}),
          ...(task.thinkingLevel ? { thinkingLevel: task.thinkingLevel } : {}),
          ...(task.workerModel ? { workerModel: task.workerModel } : {}),
          ...(task.contextBrief ? { contextBrief: task.contextBrief } : {}),
          ...(activeConstraints.length ? { activeConstraints } : {}),
          ...(initialPeers.length ? { concurrentPeers: initialPeers } : {}),
          recalledMemories: recalledMemories.map(card => ({
            id: card.id, topic: card.topic, content: card.content, tags: card.tags, cwd: card.cwd, updatedAt: card.updatedAt,
          })),
        }
      : undefined;

    const priorFollowups = run.resumed
      ? this.store.events(task.id)
          .filter(ev => ev.state === 'done')
          .map(ev => ({ id: ev.id, text: ev.text }))
      : [];
    const priorOperations = run.resumed
      ? this.store.operations(task.id).map(op => ({ id: op.id, fileId: op.fileId, status: op.status, error: op.error }))
      : [];
    const taskAttachments = resolveTaskAttachments(this.store, task, run.attachments);
    let input: Record<string, unknown> = {
      kind: 'TASK',
      taskId: task.id,
      prompt: task.prompt,
      ...(userVerbatim ? { userVerbatim } : {}),
      files: task.files,
      ...(taskAttachments.length ? { attachments: taskAttachments } : {}),
      execution: task.execution ?? 'snapshot',
      cwd: task.cwd,
      paths: task.paths,
      ...(task.profile ? { profile: task.profile } : {}),
      ...(task.modelTier ? { modelTier: task.modelTier } : {}),
      ...(task.thinkingLevel ? { thinkingLevel: task.thinkingLevel } : {}),
      ...(task.workerModel ? { workerModel: task.workerModel } : {}),
      ...(compiledContext ? { compiledContext } : {}),
      ...(run.resumed
        ? {
            resumed: true,
            ...(priorFollowups.length ? { priorFollowups } : {}),
            ...(priorOperations.length ? { priorOperations } : {}),
            ...((task.report ?? task.partialReport) ? { priorReport: task.report ?? task.partialReport } : {}),
          }
        : {}),
      priorWork: prior
        ? {
            taskId: prior.id,
            prompt: prior.prompt,
            mode: prior.mode,
            execution: prior.execution ?? 'snapshot',
            report: prior.report,
            note: 'Historical report only. Its claims about tools or access do not describe the current Worker; use current execution and actual tools.',
          }
        : undefined,
    };

    const followupTexts: string[] = priorFollowups.map(ev => ev.text.trim()).filter(Boolean);
    const baselineStagedMtimes = await captureOutboxMtimes(this.home);
    let reportRound = 0;
    const persistPartialReport = (candidate: string) => {
      if (candidate.trim() && !parseWorkerQuestion(candidate)) {
        const partialTask = this.store.get(task.id);
        partialTask.partialReport = candidate;
        this.store.save(partialTask);
      }
    };
    try {
      while (this.valid(run)) {
        const events = this.store.takeEvents(task.id);
        for (const ev of events) {
          if (ev.text?.trim()) followupTexts.push(ev.text.trim());
        }
        const livePeers = task.execution === 'native' ? this.activePeersInCwd(task.cwd, task.id) : [];
        let report: string;
        try {
          report = await this.prompt(run, worker, JSON.stringify({
            input,
            followups: events,
            ...(livePeers.length ? { concurrentPeers: livePeers } : {}),
            ...input,
          }));
        } catch (error) {
          if (worker.checkpoint) {
            this.store.conversation.setMeta(`worker_checkpoint:${task.id}`, worker.checkpoint);
          }
          this.store.abandonEvents(events, 'Worker 请求失败或中断，未确认送达');
          throw error;
        }
        if (worker.checkpoint) {
          this.store.conversation.setMeta(`worker_checkpoint:${task.id}`, worker.checkpoint);
        }
        if (!this.valid(run)) {
          this.store.abandonEvents(events, '工作已停止，未确认送达');
          return;
        }
        if (run.reads.size) await Promise.all([...run.reads.values()]);
        if (!this.valid(run)) {
          this.store.abandonEvents(events, '工作已停止，未确认送达');
          return;
        }
        if (run.completions.length) {
          const results = run.completions.splice(0);
          if (results.some(result => result.status !== 'succeeded')) {
            this.store.abandonEvents(events, '文件读取操作失败或结果未知；任务已暂停');
            this.finish(run, 'paused', '文件读取操作失败或结果未知；不会自动重放');
            return;
          }
          this.store.finishEvents(events);
          input = { kind: 'READ_COMPLETIONS', results };
          continue;
        }
        if (this.store.operations(task.id).some(unsettled)) {
          this.store.abandonEvents(events, '存在结果不明的工具调用；任务已暂停');
          this.finish(run, 'paused', '存在结果不明的工具调用；不会自动重放');
          return;
        }
        const successfulReads = new Set(this.store.operations(task.id).filter(op => op.status === 'succeeded').map(op => op.fileId));
        if (task.files.some(file => !successfulReads.has(file.id))) {
          this.store.abandonEvents(events, 'Worker 未读取全部输入；任务已暂停');
          this.finish(run, 'paused', 'Worker 未读取全部明确提供的输入；拒绝交付无依据的成功报告');
          return;
        }
        this.store.finishEvents(events);
        if (this.store.hasPending(task.id)) {
          persistPartialReport(report);
          const pendingAttachments = run.pendingFollowupAttachments?.splice(0) ?? [];
          input = { kind: 'FOLLOWUP', ...(pendingAttachments.length ? { attachments: pendingAttachments } : {}) };
          continue;
        }

        const asked = parseWorkerQuestion(report);
        if (asked) {
          let yieldedToPendingFollowup = false;
          let preQuestionIds = new Set<string>();
          const approvalBinding = (asked.targetPaths?.length || asked.command || asked.recipient)
            ? computeApprovalBinding({
                scope: asked.command ? 'high_risk_command' : asked.recipient ? 'external_delivery' : 'artifact_approval',
                cwd: task.cwd,
                targetPaths: asked.targetPaths,
                command: asked.command,
                recipient: asked.recipient,
                summary: asked.question.slice(0, 180),
              })
            : undefined;
          const matterKey = task.cwd ? `cwd:${task.cwd}` : `task:${task.id}`;
          try {
            yieldedToPendingFollowup = await this.serialRouter(run, async () => {
              if (this.store.hasPending(task.id)) {
                return true;
              }
              const waitingTask = this.store.get(task.id);
              const askedAt = Date.now();
              waitingTask.pendingQuestion = {
                question: asked.question,
                ...(asked.options?.length ? { options: asked.options } : {}),
                ...(approvalBinding ? { approvalBinding } : {}),
                askedAt,
              };
              waitingTask.reason = `等待老板拍板：${asked.question.slice(0, 160)}`;
              this.store.save(waitingTask);
              this.store.harness.upsertMatter({
                key: matterKey,
                title: task.prompt.slice(0, 120),
                cwd: task.cwd,
                taskId: task.id,
                addOpenQuestion: { taskId: task.id, question: asked.question, askedAt },
              });
              this.store.notice(task.id, 'waiting_decision', waitingTask.reason);
              const qDeliveryOrigin = run.deliveryOrigin ?? waitingTask.origin;
              preQuestionIds = new Set(this.store.events(task.id).map(ev => ev.id));
              const questionText = await this.prompt(run, this.router!, JSON.stringify({
                kind: 'WORKER_QUESTION',
                taskId: task.id,
                prompt: task.prompt,
                question: asked.question,
                ...(asked.options?.length ? { options: asked.options } : {}),
                ...(approvalBinding ? { approvalBinding: { scope: approvalBinding.scope, targetHash: approvalBinding.targetHash, targetPaths: approvalBinding.targetPaths, recipient: approvalBinding.recipient } } : {}),
                deliveryChannel: qDeliveryOrigin?.channel ?? 'local',
                ...buildVoiceTurnHint(this.home, qDeliveryOrigin?.channel ?? 'local'),
              }));
              if (run.replyId) {
                this.store.conversation.update(run.replyId, {
                  text: questionText,
                  status: 'completed',
                  deliveryTier: 'L2',
                  ...(run.deliveryOrigin ? { origin: run.deliveryOrigin } : {}),
                  reason: '等待老板拍板：后台工作已原地挂起（不消耗时限预算与并发槽位），回复后将在同一会话继续推进。',
                });
                run.replyId = undefined;
                this.notifyOutbound();
              }
              return false;
            }, 'interactive');
          } catch (qErr) {
            if (run.replyId && run.replyDeliveryAborted && !run.controller.signal.aborted) {
              this.store.conversation.update(run.replyId, {
                status: 'interrupted',
                reason: '已停止请示播报；后台工作已暂停等待您的指令。',
              });
              run.replyId = undefined;
              this.notifyOutbound();
            } else if (!this.valid(run)) {
              return;
            } else {
              if (run.replyId) {
                this.store.conversation.update(run.replyId, {
                  status: 'failed',
                  reason: `请示播报失败；任务已等待老板拍板：${asked.question}`,
                });
                run.replyId = undefined;
                this.notifyOutbound();
              }
              console.warn(`[friday] WORKER_QUESTION delivery warning for ${task.id}:`, qErr instanceof Error ? qErr.message : String(qErr));
            }
          }
          if (!this.valid(run)) return;
          if (yieldedToPendingFollowup) {
            const pendingAttachments = run.pendingFollowupAttachments?.splice(0) ?? [];
            input = { kind: 'FOLLOWUP', ...(pendingAttachments.length ? { attachments: pendingAttachments } : {}) };
            continue;
          }
          // Release concurrency slot while suspended waiting for Boss decision so other tasks are never starved.
          this.releaseWorkerSlot(run.id);
          await this.waitForFollowupOrStop(run, preQuestionIds);
          if (!this.valid(run)) return;
          try {
            await this.acquireWorkerSlot(run);
          } catch {
            return;
          }
          if (!this.valid(run)) return;
          const resumedTask = this.store.get(task.id);
          const storedBinding = resumedTask.pendingQuestion?.approvalBinding ?? approvalBinding;
          const bindingCheck = verifyApprovalBinding(storedBinding, task.cwd);
          const latestFollowups = this.store.events(task.id)
            .filter(ev => ev.state === 'pending' && !preQuestionIds.has(ev.id))
            .map(ev => ev.text.trim())
            .filter(Boolean);
          const commandApproved = bindingCheck.intact
            && Boolean(storedBinding?.commandHash)
            && isBossApprovalGranted(latestFollowups);
          if (commandApproved && storedBinding?.commandHash) {
            approvedCommandHashes.add(storedBinding.commandHash);
          }
          delete resumedTask.pendingQuestion;
          resumedTask.reason = '已收到老板拍板，继续推进';
          this.store.save(resumedTask);
          this.store.harness.upsertMatter({
            key: matterKey,
            title: task.prompt.slice(0, 120),
            cwd: task.cwd,
            taskId: task.id,
            resolveOpenQuestionTaskId: task.id,
            ...(latestFollowups.length ? { addConstraints: [`拍板(${asked.question.slice(0, 60)}): ${latestFollowups.join(' / ').slice(0, 100)}`] } : {}),
          });
          this.store.notice(task.id, 'decision_received', resumedTask.reason);
          const pendingAttachments = run.pendingFollowupAttachments?.splice(0) ?? [];
          input = {
            kind: 'BOSS_DECISION',
            question: asked.question,
            ...(storedBinding?.commandHash ? { highRiskCommandApproved: commandApproved } : {}),
            ...(!bindingCheck.intact ? { bindingDriftWarning: bindingCheck.reason, originalTargetHash: storedBinding?.targetHash, currentTargetHash: bindingCheck.currentHash } : {}),
            ...(pendingAttachments.length ? { attachments: pendingAttachments } : {}),
          };
          continue;
        }

        run.deliveringReport = true;
        const taskOps = this.store.operations(task.id);
        const currentTaskForCheck = this.store.get(task.id);
        const excludeStagedNames = new Set<string>();
        for (const other of this.store.list()) {
          if (other.id === task.id) continue;
          if (other.createdAt < currentTaskForCheck.createdAt - 60_000) continue;
          for (const name of other.machineCheck?.stagedAttachments ?? []) {
            excludeStagedNames.add(name);
          }
        }
        const { effectiveReport, check: machineCheck } = await runPreDeliveryMachineCheck({
          home: this.home,
          task: currentTaskForCheck,
          report,
          operations: taskOps,
          baselineStagedMtimes,
          excludeStagedNames,
          hasConcurrentTasks: this.activeWorkerSlots.size > 1,
        });
        if (!this.valid(run)) return;
        report = effectiveReport;

        const succeededOps = taskOps.filter(op => op.status === 'succeeded').length;
        const failedOps = taskOps.filter(op => op.status === 'failed' || op.status === 'unknown').length;
        const qualityEval = await this.modelHub.evaluateCompletion({
          prompt: task.prompt,
          contextBrief: task.contextBrief,
          profile: task.profile,
          followups: followupTexts,
          report,
          succeededOps,
          failedOps,
          skipRemote: Boolean(task.skipQualityGate),
          machineCheck: {
            passed: machineCheck.passed,
            warnings: machineCheck.warnings,
            unverifiedCodeEdits: machineCheck.unverifiedCodeEdits,
            missingReferencedFiles: machineCheck.missingReferencedFiles,
            placeholderHits: machineCheck.placeholderHits,
            gitChangedFiles: machineCheck.gitChangedFiles,
          },
        });
        if (!this.valid(run)) return;

        // Step 2 of two-step delivery verification: invoke independent read-only Verifier on disk when warranted.
        const shouldInvokeReadonlyVerifier =
          (this.subconsciousRuntime?.enableReadonlyVerifier ?? (this.factory.mode === 'real' && !isRunningUnderNodeTest()))
          && task.execution === 'native'
          && Boolean(task.cwd)
          && (
            machineCheck.needsReadonlyVerify
            || ((task.profile === 'coding' || task.profile === 'review') && qualityEval.assessment.shouldSupplement)
          );
        const verifierResult = shouldInvokeReadonlyVerifier
          ? await runReadonlyDeliveryVerifier({
              factory: this.factory,
              task: this.store.get(task.id),
              report,
              machineCheck,
              userVerbatimText: originMessage?.text,
              signal: run.controller.signal,
            })
          : undefined;
        if (!this.valid(run)) return;

        const preEvalTask = this.store.get(task.id);
        preEvalTask.report = report;
        preEvalTask.qualityGate = qualityEval.assessment;
        preEvalTask.machineCheck = machineCheck;
        if (verifierResult) preEvalTask.verifierResult = verifierResult;
        this.store.save(preEvalTask);
        if (qualityEval.attempted) {
          this.store.conversation.span(
            {
              rootId: task.originMessageId ?? task.id,
              ...(task.originMessageId ? { messageId: task.originMessageId } : {}),
              taskId: task.id,
              spanId: `${task.id}:decision:quality`,
              parentSpanId: task.id,
            },
            'system',
            'Gemini Decision 2 完成度评估',
            isGeminiDecisionSource(qualityEval.assessment.source) ? 'completed' : 'fallback',
            {
              request: {
                endpoint: '/v1beta/decisions',
                decisionModel: GEMINI_DECISION_MODEL,
                profile: task.profile ?? 'general',
                succeededOps,
                failedOps,
                followupCount: followupTexts.length,
                reportLength: report.length,
                skipRemote: Boolean(task.skipQualityGate),
                machineCheckPassed: machineCheck.passed,
              },
              ...qualityEval.assessment,
              ...(qualityEval.usage ? { usage: qualityEval.usage } : {}),
              ...(qualityEval.fallbackReason ? { fallbackReason: qualityEval.fallbackReason } : {}),
            },
          );
        }

        const inboxEntry = this.store.harness.enqueueInbox({
          kind: 'WORKER_REPORT',
          dedupKey: `report:${task.id}:${preEvalTask.revision}:${++reportRound}`,
          taskId: task.id,
          payload: { taskId: task.id, originMessageId: task.originMessageId },
        });
        run.inboxEventId = inboxEntry.event.id;

        const deliveryOutcome = await this.enqueueCoalescedReportDelivery({
          run,
          task: preEvalTask,
          report,
          qualityGate: qualityEval.assessment,
          machineCheck,
          verifierResult,
          inboxEventId: inboxEntry.event.id,
        });

        if (!this.valid(run)) return;
        if (deliveryOutcome.stopped) {
          this.finish(run, 'completed', '汇报播报已停止；完整报告已保留', report);
          return;
        }
        if (deliveryOutcome.failed) {
          const fallbackText = report.length > 65_536 ? `${report.slice(0, 65_400)}\n…[完整报告已保存至任务记录]` : report;
          this.finish(run, 'completed', undefined, report, fallbackText);
          const settledTask = this.store.get(task.id);
          if (this.subconscious.isDistillerEnabled() && task.originMessageId && !deliveryOutcome.savedMemory && settledTask.status === 'completed') {
            this.subconscious.enqueueTaskDistillation(settledTask.id);
          }
          return;
        }
        if (deliveryOutcome.delivered === undefined) {
          if (run.inboxEventId) {
            this.store.harness.settleInbox(run.inboxEventId, 'done');
            run.inboxEventId = undefined;
          }
          run.deliveringReport = false;
          const nextRoundTask = this.store.get(task.id);
          if (report.trim() && !parseWorkerQuestion(report)) {
            nextRoundTask.partialReport = report;
          }
          delete nextRoundTask.report;
          this.store.save(nextRoundTask);
          const pendingAttachments = run.pendingFollowupAttachments?.splice(0) ?? [];
          input = { kind: 'FOLLOWUP', ...(pendingAttachments.length ? { attachments: pendingAttachments } : {}) };
          continue;
        }
        this.finish(run, 'completed', undefined, report, deliveryOutcome.silentHandoff ? report : deliveryOutcome.delivered);
        const settledTask = this.store.get(task.id);
        if (this.subconscious.isDistillerEnabled() && deliveryOutcome.acceptedByRouter && task.originMessageId && !deliveryOutcome.savedMemory && settledTask.status === 'completed') {
          this.subconscious.enqueueTaskDistillation(settledTask.id);
        }
        return;
      }
    } finally {
      if (!this.storeClosed && worker.checkpoint && this.store.get(task.id).status === 'paused') {
        this.store.conversation.setMeta(`worker_checkpoint:${task.id}`, worker.checkpoint);
      }
      worker.close();
    }
  }

  private async enqueueCoalescedReportDelivery(input: {
    run: Run;
    task: Task;
    report: string;
    qualityGate: QualityGateAssessment;
    machineCheck: MachineCheckResult;
    verifierResult?: DeliveryVerifierResult;
    inboxEventId?: string;
  }): Promise<{ delivered?: string; silentHandoff: boolean; acceptedByRouter: boolean; savedMemory: boolean; stopped?: boolean; failed?: boolean }> {
    const coalesceMs = this.resolveReportCoalesceMs();
    const timerId = input.task.timerId ?? parseTimerIdFromRequestId(input.task.requestId);
    const linkedTimer = timerId ? this.store.listTimers().find(t => t.id === timerId) : undefined;
    const isGoalTimer = Boolean(linkedTimer?.goalCondition && linkedTimer.enabled);
    // Keep headless tasks (!originMessageId) and goal-driven timers on the dedicated single-report path.
    if (coalesceMs <= 0 || this.closing || !input.task.originMessageId || isGoalTimer) {
      return this.deliverSingleWorkerReport(input);
    }
    const origin = input.run.deliveryOrigin ?? input.task.origin;
    const bucketKey = imSessionKey(origin) ?? 'local';
    return new Promise(resolve => {
      let bucket = this.reportBatchBuckets.get(bucketKey);
      if (!bucket) {
        bucket = { items: [] };
        this.reportBatchBuckets.set(bucketKey, bucket);
      }
      bucket.items.push({ ...input, resolve });
      if (!bucket.timer) {
        bucket.timer = setTimeout(() => {
          const activeBucket = this.reportBatchBuckets.get(bucketKey);
          this.reportBatchBuckets.delete(bucketKey);
          if (!activeBucket?.items.length) return;
          void this.flushReportBatchBucket(activeBucket.items);
        }, coalesceMs);
        bucket.timer.unref?.();
      }
    });
  }

  private async flushReportBatchBucket(
    items: Array<{
      run: Run;
      task: Task;
      report: string;
      qualityGate: QualityGateAssessment;
      machineCheck: MachineCheckResult;
      verifierResult?: DeliveryVerifierResult;
      inboxEventId?: string;
      resolve: (result: { delivered?: string; silentHandoff: boolean; acceptedByRouter: boolean; savedMemory: boolean; stopped?: boolean; failed?: boolean }) => void;
    }>,
  ): Promise<void> {
    const live = items.filter(item => this.valid(item.run));
    for (const stale of items) {
      if (!this.valid(stale.run)) {
        if (stale.inboxEventId) this.store.harness.requeueInbox(stale.inboxEventId);
        stale.resolve({ delivered: undefined, silentHandoff: false, acceptedByRouter: false, savedMemory: false, stopped: true });
      }
    }
    if (!live.length) return;
    const ready: typeof live = [];
    for (const item of live) {
      if (this.store.hasPending(item.task.id)) {
        if (item.inboxEventId) this.store.harness.settleInbox(item.inboxEventId, 'done');
        item.resolve({ delivered: undefined, silentHandoff: false, acceptedByRouter: false, savedMemory: false });
      } else {
        ready.push(item);
      }
    }
    if (!ready.length) return;
    if (ready.length === 1) {
      const only = ready[0]!;
      only.resolve(await this.deliverSingleWorkerReport(only));
      return;
    }

    // Coalesce >=2 dense completions into a single Router turn (WORKER_REPORTS_BATCH) so Boss gets one unified summary.
    let activeReady = ready;
    const primary = activeReady[0]!;
    try {
      const batchOutcome = await this.serialRouter(primary.run, async () => {
        const stillReady: typeof activeReady = [];
        const pendingMidWait: typeof activeReady = [];
        for (const item of activeReady) {
          if (this.store.hasPending(item.task.id)) pendingMidWait.push(item);
          else stillReady.push(item);
        }
        activeReady = stillReady;
        for (const pendingItem of pendingMidWait) {
          if (pendingItem.inboxEventId) this.store.harness.settleInbox(pendingItem.inboxEventId, 'done');
          pendingItem.resolve({ delivered: undefined, silentHandoff: false, acceptedByRouter: false, savedMemory: false });
        }
        if (stillReady.length === 0) {
          return { mode: 'empty' as const };
        }
        if (stillReady.length === 1) {
          return { mode: 'single' as const, item: stillReady[0]! };
        }

        const batchPrimary = stillReady[0]!;
        const imChannels = this.store.listImChannelViews()
          .filter(c => c.enabled)
          .map(({ id, platform, name, loginStatus, defaultTarget }) => ({ id, platform, name, loginStatus, defaultTarget }));
        const rDeliveryOrigin = batchPrimary.run.deliveryOrigin ?? batchPrimary.task.origin;
        const turnState = { dispatched: false, sentFile: false, savedMemory: false };
        let autoDispatchesRemaining = 2;
        const stagedAttachmentsSet = new Set<string>();
        const reports = stillReady.map(item => {
          const preReport = this.store.get(item.task.id);
          preReport.report = item.report;
          preReport.qualityGate = item.qualityGate;
          preReport.machineCheck = item.machineCheck;
          if (item.verifierResult) preReport.verifierResult = item.verifierResult;
          this.store.save(preReport);
          const chainKey = resolveReportChainKey(this.store, preReport);
          autoDispatchesRemaining = Math.min(autoDispatchesRemaining, Math.max(0, 2 - this.reportAutoDispatches.get(chainKey)));
          for (const staged of item.machineCheck.stagedAttachments ?? []) {
            stagedAttachmentsSet.add(staged);
          }
          const truncSuffix = `\n…[已截断，完整共${item.report.length}字，详情调 inspect_work]`;
          const preview = item.report.length > 600
            ? `${item.report.slice(0, Math.max(0, 600 - truncSuffix.length))}${truncSuffix}`
            : item.report;
          return {
            taskId: item.task.id,
            prompt: item.task.prompt.slice(0, 300),
            cwd: item.task.cwd,
            report: preview,
            qualityGate: item.qualityGate,
            machineCheck: item.machineCheck,
            ...(item.verifierResult ? { verifierResult: item.verifierResult } : {}),
          };
        });
        const stagedAttachments = [...stagedAttachmentsSet];
        const text = await this.prompt(
          batchPrimary.run,
          this.router!,
          JSON.stringify({
            kind: 'WORKER_REPORTS_BATCH',
            batchCount: reports.length,
            reports,
            autoDispatchesRemaining,
            ...(stagedAttachments.length ? { stagedAttachments } : {}),
            deliveryChannel: rDeliveryOrigin?.channel ?? 'local',
            ...buildVoiceTurnHint(this.home, rDeliveryOrigin?.channel ?? 'local'),
            ...(imChannels.length ? { imChannels } : {}),
            memoryDirectory: compactRouterChatMemoryDirectory(this.store.memoryDirectory(10, true)),
          }),
          undefined,
          scope => {
            turnState.dispatched = scope.reportTurnDispatched;
            turnState.sentFile = scope.reportTurnSentFile;
            turnState.savedMemory = scope.reportTurnSavedMemory;
          },
        );
        const hasPendingFlags = stillReady.map(item => this.store.hasPending(item.task.id));
        const primaryHasPending = hasPendingFlags[0] ?? false;
        const silent = turnState.dispatched && !turnState.sentFile;
        if (batchPrimary.run.replyId) {
          for (const extra of stillReady.slice(1)) {
            this.store.conversation.link(batchPrimary.run.replyId, extra.task.id);
          }
          if (silent) {
            this.store.conversation.delete(batchPrimary.run.replyId);
            batchPrimary.run.replyId = undefined;
            this.notifyOutbound();
          } else if (primaryHasPending) {
            this.store.conversation.update(batchPrimary.run.replyId, {
              text,
              status: 'completed',
              deliveryTier: 'L2',
              ...(batchPrimary.run.deliveryOrigin ? { origin: batchPrimary.run.deliveryOrigin } : {}),
              reason: '阶段回复：工作仍在继续，将处理新补充要求。',
            });
            batchPrimary.run.replyId = undefined;
            this.notifyOutbound();
          }
        }
        return {
          mode: 'batch' as const,
          items: stillReady,
          hasPendingFlags,
          text,
          silentHandoff: silent,
          acceptedByRouter: !turnState.dispatched,
          savedMemory: turnState.savedMemory,
        };
      });

      if (batchOutcome.mode === 'empty') return;
      if (batchOutcome.mode === 'single') {
        batchOutcome.item.resolve(await this.deliverSingleWorkerReport(batchOutcome.item));
        return;
      }

      for (let i = 0; i < batchOutcome.items.length; i++) {
        const item = batchOutcome.items[i]!;
        if (item.inboxEventId) this.store.harness.settleInbox(item.inboxEventId, 'done');
        if (batchOutcome.hasPendingFlags[i]) {
          item.resolve({
            delivered: undefined,
            silentHandoff: false,
            acceptedByRouter: false,
            savedMemory: batchOutcome.savedMemory,
          });
          continue;
        }
        item.run.acceptedByRouter = batchOutcome.acceptedByRouter;
        item.resolve({
          delivered: i === 0 ? batchOutcome.text : item.report,
          silentHandoff: i === 0 ? batchOutcome.silentHandoff : true,
          acceptedByRouter: batchOutcome.acceptedByRouter,
          savedMemory: batchOutcome.savedMemory,
        });
      }
    } catch {
      if (this.closing) {
        for (const item of activeReady) {
          if (item.inboxEventId) this.store.harness.requeueInbox(item.inboxEventId);
          item.resolve({ delivered: undefined, silentHandoff: false, acceptedByRouter: false, savedMemory: false, stopped: true });
        }
        return;
      }
      const activePrimary = activeReady[0];
      if (activePrimary?.run.replyDeliveryAborted) {
        if (activePrimary.run.replyId) {
          this.store.conversation.update(activePrimary.run.replyId, {
            status: 'interrupted',
            reason: '已停止汇总播报；后台任务完整报告已保留。',
          });
          activePrimary.run.replyId = undefined;
          this.notifyOutbound();
        }
        for (const item of activeReady) {
          if (item.inboxEventId) this.store.harness.settleInbox(item.inboxEventId, 'done');
          item.resolve({ delivered: undefined, silentHandoff: false, acceptedByRouter: false, savedMemory: false, stopped: true });
        }
        return;
      }
      if (activePrimary?.run.replyId) {
        try {
          const replyMsg = this.store.conversation.get(activePrimary.run.replyId);
          if (!replyMsg.text.trim()) {
            this.store.conversation.delete(activePrimary.run.replyId);
          }
        } catch {
          // ignore already deleted reply
        }
        activePrimary.run.replyId = undefined;
        this.notifyOutbound();
      }
      // Fallback: deliver individually only for live items if batched Router turn failed transiently.
      for (const item of activeReady) {
        if (!this.valid(item.run)) {
          if (item.inboxEventId) this.store.harness.requeueInbox(item.inboxEventId);
          item.resolve({ delivered: undefined, silentHandoff: false, acceptedByRouter: false, savedMemory: false, stopped: true });
          continue;
        }
        item.resolve(await this.deliverSingleWorkerReport(item));
      }
    }
  }

  private async deliverSingleWorkerReport(input: {
    run: Run;
    task: Task;
    report: string;
    qualityGate: QualityGateAssessment;
    machineCheck: MachineCheckResult;
    verifierResult?: DeliveryVerifierResult;
    inboxEventId?: string;
  }): Promise<{ delivered?: string; silentHandoff: boolean; acceptedByRouter: boolean; savedMemory: boolean; stopped?: boolean; failed?: boolean }> {
    const { run, task, report, qualityGate, machineCheck, verifierResult, inboxEventId } = input;
    let silentHandoff = false;
    let acceptedByRouter = false;
    let savedMemoryInReportTurn = false;
    let reportDeliveryFailed = false;
    let reportDeliveryStopped = false;
    let delivered: string | undefined;
    try {
      delivered = await this.serialRouter(run, async () => {
        const preReport = this.store.get(task.id);
        preReport.report = report;
        preReport.qualityGate = qualityGate;
        preReport.machineCheck = machineCheck;
        if (verifierResult) preReport.verifierResult = verifierResult;
        this.store.save(preReport);
        const chainKey = resolveReportChainKey(this.store, preReport);
        const autoDispatchesRemaining = Math.max(0, 2 - this.reportAutoDispatches.get(chainKey));
        const imChannels = this.store.listImChannelViews()
          .filter(c => c.enabled)
          .map(({ id, platform, name, loginStatus, defaultTarget }) => ({ id, platform, name, loginStatus, defaultTarget }));
        const reportTruncSuffix = `\n…[已截断，完整共${report.length}字，详情调 inspect_work]`;
        const reportForRouter = report.length > 800
          ? `${report.slice(0, Math.max(0, 800 - reportTruncSuffix.length))}${reportTruncSuffix}`
          : report;
        const rDeliveryOrigin = run.deliveryOrigin ?? preReport.origin;
        const turnState: { dispatched: boolean; sentFile: boolean; savedMemory: boolean } = {
          dispatched: false,
          sentFile: false,
          savedMemory: false,
        };
        const timerId = task.timerId ?? parseTimerIdFromRequestId(task.requestId);
        const linkedTimer = timerId ? this.store.listTimers().find(t => t.id === timerId) : undefined;
        const text = await this.prompt(
          run,
          this.router!,
          JSON.stringify({
            kind: 'WORKER_REPORT',
            taskId: task.id,
            prompt: task.prompt,
            cwd: task.cwd,
            report: reportForRouter,
            qualityGate,
            machineCheck,
            ...(machineCheck.stagedAttachments?.length ? { stagedAttachments: machineCheck.stagedAttachments } : {}),
            ...(verifierResult ? { verifierResult } : {}),
            deliveryChannel: rDeliveryOrigin?.channel ?? 'local',
            ...buildVoiceTurnHint(this.home, rDeliveryOrigin?.channel ?? 'local'),
            ...(imChannels.length ? { imChannels } : {}),
            ...(linkedTimer?.goalCondition && linkedTimer.enabled
              ? {
                  timerGoal: {
                    timerId: linkedTimer.id,
                    timerName: linkedTimer.name,
                    goalCondition: linkedTimer.goalCondition,
                    hint: '若确认该终态目标已达成，可在总结末尾附加 [[GOAL_MET: 一句话说明达成情况]] 或调用 manage_timer{action:"complete"}。',
                  },
                }
              : {}),
            autoDispatchesRemaining,
            memoryDirectory: compactRouterChatMemoryDirectory(this.store.memoryDirectory(10, true)),
          }),
          undefined,
          scope => {
            turnState.dispatched = scope.reportTurnDispatched;
            turnState.sentFile = scope.reportTurnSentFile;
            turnState.savedMemory = scope.reportTurnSavedMemory;
          },
        );
        savedMemoryInReportTurn = turnState.savedMemory;
        if (this.store.hasPending(task.id)) {
          if (run.replyId) {
            if (turnState.dispatched && !turnState.sentFile) {
              this.store.conversation.delete(run.replyId);
            } else {
              this.store.conversation.update(run.replyId, {
                text,
                status: 'completed',
                ...(run.deliveryOrigin ? { origin: run.deliveryOrigin } : {}),
                reason: '阶段回复：工作仍在继续，将处理新补充要求。',
              });
            }
            this.notifyOutbound();
          }
          run.replyId = undefined;
          return undefined;
        }
        // Structured L0 silent rework gate: dispatching follow-up/retry work without sending a file stays silent regardless of Router text.
        if (turnState.dispatched && !turnState.sentFile) {
          if (run.replyId) {
            this.store.conversation.delete(run.replyId);
            run.replyId = undefined;
            this.notifyOutbound();
          }
          silentHandoff = true;
        }
        acceptedByRouter = !turnState.dispatched;
        run.acceptedByRouter = acceptedByRouter;
        if (text.length > 65_536) throw new Error('Router report exceeds delivery limit');
        return text;
      });
      if (inboxEventId) {
        this.store.harness.settleInbox(inboxEventId, 'done');
      }
    } catch (reportErr) {
      if (!this.valid(run)) {
        if (inboxEventId) this.store.harness.requeueInbox(inboxEventId);
        return { delivered: undefined, silentHandoff: false, acceptedByRouter: false, savedMemory: false, stopped: true };
      }
      if (run.replyDeliveryAborted) {
        reportDeliveryStopped = true;
        if (inboxEventId) this.store.harness.settleInbox(inboxEventId, 'done');
        if (run.replyId) {
          this.store.conversation.update(run.replyId, { status: 'interrupted', reason: '已停止汇总播报；后台任务完整报告已保留。' });
          run.replyId = undefined;
          this.notifyOutbound();
        }
      } else {
        reportDeliveryFailed = true;
        if (inboxEventId) this.store.harness.settleInbox(inboxEventId, 'failed');
        const errMsg = reportErr instanceof Error ? reportErr.message : String(reportErr);
        this.store.notice(task.id, 'router_report_fallback', `Router 汇总播报失败，已保留完整报告直接交付：${errMsg.slice(0, 200)}`);
      }
    }
    return {
      delivered,
      silentHandoff,
      acceptedByRouter,
      savedMemory: savedMemoryInReportTurn,
      stopped: reportDeliveryStopped,
      failed: reportDeliveryFailed,
    };
  }

  private waitForFollowupOrStop(run: Run, preQuestionIds?: Set<string>): Promise<void> {
    const hasPostQuestionPending = () => this.store.events(run.id).some(ev =>
      ev.state === 'pending' && (!preQuestionIds || !preQuestionIds.has(ev.id)),
    );
    if (!this.valid(run) || hasPostQuestionPending()) return Promise.resolve();
    return new Promise<void>(resolve => {
      const done = () => {
        if (preQuestionIds && this.valid(run) && !hasPostQuestionPending()) return;
        if (run.wakeFollowup === done) run.wakeFollowup = undefined;
        run.controller.signal.removeEventListener('abort', done);
        resolve();
      };
      run.wakeFollowup = done;
      run.controller.signal.addEventListener('abort', done, { once: true });
    });
  }

  followup(id: string, requestId: string, text: string): Task {
    this.subconscious.arouse('Follow-up activity');
    const task = this.store.get(id);
    if (!['queued', 'running'].includes(task.status)) {
      throw new Error('Follow-ups require a queued or running task; submit a new task for terminal/paused results');
    }
    const added = this.store.addEvent(requestId, id, text);
    const followupCapMs = resolveWorkerTimeBudget(task.profile).maxAutoLimitMs;
    if (added && task.limitMs >= MIN_AUTO_EXTEND_LIMIT_MS && task.limitMs < followupCapMs) {
      const latest = this.store.get(id);
      const latestCapMs = resolveWorkerTimeBudget(latest.profile).maxAutoLimitMs;
      if (['queued', 'running'].includes(latest.status) && latest.limitMs < latestCapMs) {
        latest.limitMs = Math.min(latestCapMs, latest.limitMs + 300_000);
        this.store.save(latest);
      }
    }
    this.runs.get(id)?.wakeFollowup?.();
    return this.store.get(id);
  }

  stop(id: string, reason = '已请求取消，等待在途操作结算', status: 'paused' | 'cancelled' | 'failed' = 'cancelled'): Task {
    const existing = this.runs.get(id);
    if (existing) accrueTaskRun(this.store, existing);
    const task = this.store.get(id);
    if (['completed', 'failed', 'cancelled'].includes(task.status)) return task;
    const run = this.runs.get(id);
    if (!run) {
      const uncertain = this.store.operations(id).some(unsettled);
      if (uncertain) return this.store.transition(id, 'paused', '无法确认操作结算；工作保持暂停，不会自动重放');
      if (status === 'cancelled') return this.store.transition(id, 'cancelled', '已取消暂停中的工作；没有正在执行的进程');
      return task;
    }
    if (run.stopping) return this.store.get(id);
    task.revision++;
    task.status = 'paused';
    task.reason = reason;
    this.store.save(task);
    this.store.notice(id, 'stop_requested', reason);
    run.stopping = status;
    run.controller.abort(new Error(reason));
    for (let i = this.queuedWorkers.length - 1; i >= 0; i--) {
      if (this.queuedWorkers[i]!.run.id === id) this.queuedWorkers.splice(i, 1);
    }
    for (const op of this.store.operations(id)) {
      if (['requested', 'started'].includes(op.status)) {
        op.status = 'cancel_requested';
        this.store.operation(op);
        if (!op.fileId.startsWith('native:')) this.executor?.stop(op.id);
      }
    }
    if (!run.jobs) this.finish(run, status, reason);
    return this.store.get(id);
  }

  resume(id: string, extendMs = DEFAULT_RESUME_EXTEND_MS): Task {
    if (this.closing) throw new Error('Service is shutting down');
    this.subconscious.arouse('Resume activity');
    const task = this.store.get(id);
    if (task.status !== 'paused' || this.runs.has(id)) throw new Error('Only a settled paused task can be resumed');
    const hasSlot = this.activeWorkerSlots.size < resolveMaxConcurrentWorkers();
    this.store.transaction(() => {
      this.store.acknowledgeUnsettledOperations(id);
      task.revision++;
      task.limitMs = Math.max(task.limitMs, Math.ceil(task.activeMs) + extendMs);
      task.status = hasSlot ? 'running' : 'queued';
      task.reason = hasSlot ? '用户已确认恢复运行' : '用户已确认恢复运行，等待并发槽位';
      this.store.save(task);
      this.store.notice(id, task.status, task.reason);
    });
    const attachments = resolveTaskAttachments(this.store, task);
    const run: Run = {
      id,
      revision: task.revision,
      controller: new AbortController(),
      jobs: 0,
      activeCalls: 0,
      clockUncertain: false,
      reads: new Map(),
      completions: [],
      resumed: true,
      lastTick: performance.now(),
      lastWall: Date.now(),
      ...(attachments.length ? { attachments } : {}),
    };
    this.runs.set(id, run);
    if (hasSlot) {
      this.activeWorkerSlots.add(id);
      this.launch(run, () => this.work(run));
    } else {
      this.queuedWorkers.push({ run, isChatWork: true, launchWork: () => this.work(run) });
    }
    return this.store.get(id);
  }

  addTimer(
    name: string,
    instruction: string,
    intervalMs = 60_000,
    cwd?: string,
    origin?: MessageOrigin,
    options?: AddTimerOptions,
  ): Timer {
    return this.timers.addTimer(name, instruction, intervalMs, cwd, origin, options);
  }

  toggleTimer(id: string, enabled: boolean): Timer {
    return this.timers.toggleTimer(id, enabled);
  }

  completeTimer(id: string, summary?: string): Timer {
    return this.timers.completeTimer(id, summary);
  }

  removeTimer(id: string): boolean {
    return this.timers.removeTimer(id);
  }

  private finish(run: Run, status: TaskStatus, reason?: string, report?: string, replyText?: string) {
    if (!accrueTaskRun(this.store, run) && status === 'completed') {
      status = 'paused';
      reason = '交付时检测到时钟或心跳缺口，无法证明活跃用时';
      report = undefined;
      replyText = undefined;
    }
    const current = this.store.get(run.id);
    const preserveFinishedReport = status === 'completed'
      && report !== undefined
      && current.limitMs >= MIN_AUTO_EXTEND_LIMIT_MS;
    if (status === 'completed' && current.activeMs >= current.limitMs && !preserveFinishedReport) {
      status = 'paused';
      reason = '交付前已达到活跃执行时限；工作暂停';
      report = undefined;
      replyText = undefined;
    }
    if (['completed', 'failed', 'cancelled'].includes(current.status)) {
      this.activeWorkerSlots.delete(run.id);
      this.pumpWorkerQueue();
      return;
    }
    if (run.controller.signal.aborted && !run.stopping) {
      this.activeWorkerSlots.delete(run.id);
      this.pumpWorkerQueue();
      return;
    }
    const effectiveReplyOrigin = run.deliveryOrigin ?? current.origin;
    const isCompleted = status === 'completed';
    const reportMarker = isCompleted ? extractGoalMetMarker(report) : { met: false, cleanedText: report ?? '' };
    const replyMarker = isCompleted ? extractGoalMetMarker(replyText) : { met: false, cleanedText: replyText ?? '' };
    const effectiveReport = isCompleted && report !== undefined
      ? (reportMarker.cleanedText || (reportMarker.met ? (reportMarker.summary ?? '目标已达成') : ''))
      : report;
    const effectiveReplyText = isCompleted && replyText !== undefined
      ? (replyMarker.cleanedText || (replyMarker.met ? ((replyMarker.summary ?? reportMarker.cleanedText) || '目标已达成') : ''))
      : replyText;
    const goalMetSignal = isCompleted && (reportMarker.met || replyMarker.met);
    const goalMetSummary = replyMarker.summary ?? reportMarker.summary;
    const silentTimerFailure = status === 'failed' && this.timers.willNextFailureBeSilent(current);
    const failureNotifiedInConversation = status === 'failed'
      && !silentTimerFailure
      && Boolean(run.replyId || run.failureRouted || (taskStatusNeedsNotice(status) && current.originMessageId));
    this.store.transaction(() => {
      this.store.transition(run.id, status, reason, effectiveReport);
      if (['completed', 'failed', 'cancelled'].includes(status)) {
        this.store.failPendingEvents(run.id, status === 'cancelled' ? '工作已取消' : '工作已结束');
        this.store.conversation.setMeta(`worker_checkpoint:${run.id}`, null);
        this.store.harness.removeActiveTaskFromMatters(run.id);
        if (run.inboxEventId) {
          this.store.harness.settleInbox(run.inboxEventId, status === 'completed' ? 'done' : 'failed');
          run.inboxEventId = undefined;
        }
      }
      if (status === 'completed' || status === 'failed') {
        const calibratedScore = isGeminiDecisionSource(current.qualityGate?.source)
          ? current.qualityGate.score
          : undefined;
        const shouldCapScore = run.acceptedByRouter === false || current.qualityGate?.shouldSupplement === true;
        const effectiveQualityScore = status === 'completed'
          ? (shouldCapScore
              ? (calibratedScore !== undefined ? Math.min(calibratedScore, 1.2) : (run.acceptedByRouter === false ? 1.2 : undefined))
              : calibratedScore)
          : undefined;
        this.modelHub.recordTaskOutcome(current.workerModel, status === 'completed', current.activeMs, effectiveQualityScore);
      }
      if (!silentTimerFailure && !run.replyId && !run.failureRouted && taskStatusNeedsNotice(status) && current.originMessageId) {
        const message = this.store.conversation.create({
          id: randomUUID(),
          role: 'assistant',
          source: 'system',
          origin: effectiveReplyOrigin,
          replyTo: current.originMessageId,
          text: '',
          status: status === 'failed' ? 'failed' : 'interrupted',
          reason: `后台工作${status === 'cancelled' ? '已取消' : status === 'failed' ? '失败' : '暂停'}：${reason ?? '未确认完成，可查看执行轨迹；没有自动重放。'}`,
          mode: this.factory.mode,
          paths: [],
        });
        this.store.conversation.link(message.id, run.id);
      }
      if (run.replyId) {
        if (silentTimerFailure) {
          this.store.conversation.delete(run.replyId);
          run.replyId = undefined;
        } else {
          const reply = this.store.conversation.get(run.replyId);
          this.store.conversation.update(
            run.replyId,
            status === 'completed'
              ? {
                  text: effectiveReplyText ?? effectiveReport ?? '',
                  status: 'completed',
                  ...(run.deliveryOrigin ? { origin: run.deliveryOrigin } : {}),
                }
              : {
                  text: reply.text,
                  status: status === 'failed' ? 'failed' : 'interrupted',
                  ...(run.deliveryOrigin ? { origin: run.deliveryOrigin } : {}),
                  reason: reason ? `${reason}；已显示的内容未核实，不视为最终交付。` : '工作未确认完成；已显示的内容未核实。',
                },
          );
        }
      }
    });
    this.timers.onTimerTaskSettled(
      { ...current, reason },
      status,
      {
        goalMet: goalMetSignal,
        goalSummary: goalMetSummary,
        notifyFirstFailure: !failureNotifiedInConversation,
      },
    );
    this.notifyOutbound();
    if (!run.controller.signal.aborted) run.controller.abort(new Error('Task settled'));
    for (const id of run.reads.keys()) this.executor?.stop(id);
    this.runs.delete(run.id);
    this.activeWorkerSlots.delete(run.id);
    this.pumpWorkerQueue();
  }

  private async prompt(
    run: Run,
    agent: AgentPort,
    input: string,
    turnInit?: Partial<RouterTurnScope>,
    onRouterComplete?: (scope: RouterTurnScope) => void,
  ): Promise<string> {
    const task = this.store.get(run.id);
    const router = agent === this.router;
    if (!router) {
      accrueTaskRun(this.store, run);
      const now = performance.now();
      run.activeCallStartedAt = now;
      run.lastProgressAt = now;
      run.activeCalls++;
    }
    const event = JSON.parse(input) as { kind?: string; report?: string };
    const routerTaskReply = event.kind === 'WORKER_REPORT' || event.kind === 'WORKER_REPORTS_BATCH' || event.kind === 'WORKER_QUESTION' || event.kind === 'WORKER_FAILED';
    const replyOrigin = run.deliveryOrigin ?? task.origin;
    if (router && task.originMessageId && routerTaskReply && !run.replyId) {
      const reply = this.store.conversation.create({
        id: randomUUID(),
        replyTo: task.originMessageId,
        role: 'assistant',
        ...(replyOrigin ? { origin: replyOrigin } : {}),
        text: '',
        status: 'streaming',
        mode: this.factory.mode,
        paths: [],
      });
      run.replyId = reply.id;
      this.store.conversation.link(reply.id, task.id);
      this.notifyOutbound();
    }

    const trace = new PromptTrace(
      this.store.conversation,
      { rootId: task.originMessageId ?? task.id, messageId: run.replyId ?? task.originMessageId, taskId: task.id, parentSpanId: task.id },
      router ? 'router' : 'worker',
      this.factory.mode,
      router ? run.replyId : undefined,
    );

    let turn: RouterTurnScope | undefined;
    let replyController: AbortController | undefined;
    if (router) {
      turn = createRouterTurnScope({ ...turnInit, routerTrace: trace });
      if (routerTaskReply) {
        run.replyDeliveryAborted = false;
        replyController = new AbortController();
        run.replyController = replyController;
        turn.activeReportTask = task;
        const originMessage = task.originMessageId
          ? (() => { try { return this.store.conversation.get(task.originMessageId); } catch { return undefined; } })()
          : undefined;
        const syntheticMessage: ChatMessage = originMessage ?? {
          id: task.originMessageId ?? task.id,
          seq: 0,
          version: 1,
          at: task.createdAt,
          role: 'user',
          text: task.prompt,
          status: 'completed',
          mode: task.mode,
          paths: task.paths ?? [],
          taskIds: [task.id],
          ...(task.origin ? { origin: task.origin } : {}),
        };
        turn.reportChatContext = {
          message: syntheticMessage,
          ...(run.deliveryOrigin ? { deliveryOrigin: run.deliveryOrigin } : {}),
          controller: run.controller,
          revisions: new Map(this.store.list().map(item => [item.id, item.revision])),
          replyId: run.replyId,
          firstAt: Date.now(),
          coalesceUntil: 0,
          mergeVersion: 0,
        };
      }
    } else {
      run.trace = trace;
    }

    const runSignal = replyController ? AbortSignal.any([run.controller.signal, replyController.signal]) : run.controller.signal;
    try {
      const result = router && turn
        ? await this.turnStorage.run(turn, () => trace.run(agent, input, runSignal))
        : await trace.run(agent, input, runSignal);
      if (router && turn) {
        if (run.replyId) {
          try {
            const replyMsg = this.store.conversation.get(run.replyId);
            this.lastRouterChatSeq = Math.max(this.lastRouterChatSeq, replyMsg.seq);
          } catch { /* ignore if deleted */ }
        }
        this.checkpoint();
        onRouterComplete?.(turn);
      }
      return router
        ? this.publicText(result, {
            channel: replyOrigin?.channel ?? 'local',
            turnKind: routerTaskReply ? 'worker_event' : 'chat',
          })
        : result;
    } finally {
      if (router) {
        if (replyController) {
          run.replyDeliveryAborted = Boolean(replyController.signal.aborted && !run.controller.signal.aborted);
        }
        if (run.replyController === replyController) run.replyController = undefined;
      } else {
        run.trace = undefined;
        accrueTaskRun(this.store, run);
        run.activeCalls--;
        if (run.activeCalls <= 0) {
          run.activeCallStartedAt = undefined;
        }
      }
    }
  }

  private tick() {
    if (this.activeChatContext) accrueChatRun(this.activeChatContext);
    for (const run of this.runs.values()) {
      if (run.stopping) continue;
      if (!accrueTaskRun(this.store, run, false)) {
        this.stop(run.id, '检测到时钟或心跳缺口，无法证明活跃用时；工作暂停', 'paused');
        continue;
      }
      const stallOverride = this.subconsciousRuntime?.workerStallTimeoutMs;
      const budgetDecision = evaluateTaskBudgetTick(
        this.store,
        run,
        performance.now(),
        stallOverride !== undefined ? { stallTimeoutMs: stallOverride } : undefined,
      );
      if (budgetDecision.action === 'extended') {
        this.store.notice(
          run.id,
          'budget_extended',
          `检测到任务仍在持续推进，已自动续期至 ${Math.round(budgetDecision.nextLimitMs / 60_000)} 分钟（第 ${budgetDecision.extensions} 次自动续期，上限 ${Math.round(budgetDecision.maxAutoLimitMs / 60_000)} 分钟）`,
        );
      } else if (budgetDecision.action === 'pause_stall') {
        accrueTaskRun(this.store, run, true);
        const stallLabel = budgetDecision.stallTimeoutMs >= 60_000
          ? `${Math.round(budgetDecision.stallTimeoutMs / 60_000)} 分钟`
          : `${Math.max(1, Math.round(budgetDecision.stallTimeoutMs / 1000))} 秒`;
        this.stop(
          run.id,
          `任务长时间无进展（超过 ${stallLabel} 无新输出或工具活动）；工作暂停，可查看执行轨迹后决定是否续跑`,
          'paused',
        );
      } else if (budgetDecision.action === 'pause_limit') {
        accrueTaskRun(this.store, run, true);
        this.stop(run.id, '已达到活跃执行时限；工作暂停。需要继续时请重新提供输入', 'paused');
      }
    }
    this.timers.tick();
    this.pluginRefresh.tick();
    this.cameraStorageWatchdog.tick();
    this.weiboCommentary.tick();
    this.subconscious.tickDistiller();
    this.subconscious.tickSubconscious();
    this.subconscious.tickEveningDiary();
    this.agentBlog.tick();
  }

  async close() {
    if (this.closingPromise) return this.closingPromise;
    this.closingPromise = (async () => {
      this.closing = true;
      if (this.timer) {
        clearInterval(this.timer);
        this.timer = undefined;
      }
      this.closingAbort.abort(new Error('Service shutdown'));
      this.semanticAbort.abort(new Error('Service shutdown'));
      this.subconscious.abortAll('Service shutdown');
      this.agentBlog.abortAll('Service shutdown');
      this.weiboCommentary.abortAll('Service shutdown');
      await this.im.close();
      for (const context of this.chatRuns.values()) {
        context.controller.abort(new Error('Service shutdown; reply interrupted without replay'));
      }
      for (const run of this.runs.values()) {
        this.stop(run.id, '服务关闭；工作暂停，不会自动重放', 'paused');
      }
      for (const bucket of this.reportBatchBuckets.values()) {
        if (bucket.timer) clearTimeout(bucket.timer);
        for (const item of bucket.items) {
          if (item.inboxEventId) this.store.harness.requeueInbox(item.inboxEventId);
          item.resolve({ delivered: undefined, silentHandoff: false, acceptedByRouter: false, savedMemory: false, stopped: true });
        }
      }
      this.reportBatchBuckets.clear();
      while (this.slotWaiters.length) {
        this.slotWaiters.shift()!.reject(new Error('Service is shutting down'));
      }
      this.queuedWorkers.length = 0;
      this.drainRouterQueues(new Error('Service is shutting down'));
      await this.routerSwapPromise.catch(() => {});
      await Promise.allSettled([...this.submissions]);
      await this.subconscious.awaitSettled();
      await this.agentBlog.awaitSettled();
      await this.pluginRefresh.awaitSettled();
      await this.cameraStorageWatchdog.awaitSettled();
      await this.weiboCommentary.awaitSettled();
      if (this.executor) await this.executor.close();
      await Promise.allSettled([...this.jobs]);
      await Promise.allSettled([...this.chatJobs]);
      await this.modelHub.close();
      await this.semanticWarmup?.catch(() => {});
      this.outboundListeners.clear();
      this.router?.close();
      this.storeClosed = true;
      this.store.close();
      await Promise.resolve(this.semantic.close?.()).catch(() => {});
    })();
    return this.closingPromise;
  }
}
