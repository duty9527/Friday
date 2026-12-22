import { randomUUID } from 'node:crypto';
import type { AgentFactory } from '../agent.js';
import type { ModelHub } from '../model-hub.js';
import { formatFlowSessionId } from '../session.js';
import type { ImChannelConfig, Store } from '../store.js';
import type { MessageOrigin } from '../view.js';
import {
  getShanghaiDateAndMinute,
  isInShanghaiQuietWindow,
  isTrivialWeiboCandidate,
  loadWeiboCommentaryConfig,
  resolveSafeLocalImages,
  saveWeiboCommentaryConfig,
  scanWeiboArchives,
  type WeiboCandidate,
  type WeiboCommentaryConfig,
} from '../weibo-observer.js';
import { isRunningUnderNodeTest } from './subconscious-loop.js';

export const WEIBO_COMMENTARY_STATE_META_KEY = 'weibo_commentary_state';
const MAX_SEEN_IDS = 600;
const MAX_RECENT_DECISIONS = 20;
const MAX_COMMENTARY_CHARS = 800;

export interface WeiboDecisionRecord {
  at: number;
  source: 'weibo_post' | 'weibo_groupchat';
  itemId: string;
  author: string;
  excerpt: string;
  outcome:
    | 'posted'
    | 'dry_run'
    | 'skipped_trivial'
    | 'skipped_gate'
    | 'skipped_model'
    | 'skipped_rate_limit'
    | 'skipped_quiet'
    | 'error';
  score?: number;
  category?: string;
  reason?: string;
  commentary?: string;
  model?: string;
}

export interface WeiboCommentaryState {
  initialized: boolean;
  initializedAt?: number;
  seenWeiboIds: string[];
  seenGroupIds: string[];
  firstSeenAt: Record<string, number>;
  postedTimestamps: number[];
  dailyCountDate?: string;
  dailyCount: number;
  lastScanAt?: number;
  lastPostedAt?: number;
  lastError?: string;
  recentDecisions: WeiboDecisionRecord[];
}

export interface WeiboCommentaryRuntime {
  now?: () => number;
  weiboCommentaryEnabled?: boolean;
  weiboCheckIntervalMs?: number;
}

export interface WeiboCommentaryHost {
  home: string;
  store: Store;
  factory: AgentFactory;
  modelHub: ModelHub;
  mode: 'real' | 'offline';
  runtime?: WeiboCommentaryRuntime;
  isClosing: () => boolean;
  notifyOutbound: () => void;
}

export interface WeiboCommentaryStatusView {
  enabled: boolean;
  running: boolean;
  sourceAvailable: boolean;
  resolvedModel?: string;
  targetChannelName?: string;
  config: WeiboCommentaryConfig;
  state: {
    initialized: boolean;
    initializedAt?: number;
    seenWeiboCount: number;
    seenGroupCount: number;
    dailyCountDate?: string;
    dailyCount: number;
    lastScanAt?: number;
    lastPostedAt?: number;
    lastError?: string;
    recentDecisions: WeiboDecisionRecord[];
  };
}

export interface WeiboScanNowResult {
  ok: boolean;
  evaluated: number;
  posted: number;
  dryRun: boolean;
  decisions: WeiboDecisionRecord[];
  note?: string;
}

function emptyState(): WeiboCommentaryState {
  return {
    initialized: false,
    seenWeiboIds: [],
    seenGroupIds: [],
    firstSeenAt: {},
    postedTimestamps: [],
    dailyCount: 0,
    recentDecisions: [],
  };
}

function normalizeState(raw: unknown): WeiboCommentaryState {
  const base = emptyState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const obj = raw as Record<string, unknown>;
  const firstSeenAt: Record<string, number> = {};
  if (obj.firstSeenAt && typeof obj.firstSeenAt === 'object' && !Array.isArray(obj.firstSeenAt)) {
    for (const [k, v] of Object.entries(obj.firstSeenAt as Record<string, unknown>)) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) firstSeenAt[k] = n;
    }
  }
  return {
    initialized: obj.initialized === true,
    ...(typeof obj.initializedAt === 'number' && Number.isFinite(obj.initializedAt) ? { initializedAt: obj.initializedAt } : {}),
    seenWeiboIds: Array.isArray(obj.seenWeiboIds) ? obj.seenWeiboIds.map(String).filter(Boolean).slice(-MAX_SEEN_IDS) : [],
    seenGroupIds: Array.isArray(obj.seenGroupIds) ? obj.seenGroupIds.map(String).filter(Boolean).slice(-MAX_SEEN_IDS) : [],
    firstSeenAt,
    postedTimestamps: Array.isArray(obj.postedTimestamps)
      ? obj.postedTimestamps.map(Number).filter(n => Number.isFinite(n) && n > 0).slice(-50)
      : [],
    ...(typeof obj.dailyCountDate === 'string' && obj.dailyCountDate ? { dailyCountDate: obj.dailyCountDate } : {}),
    dailyCount: typeof obj.dailyCount === 'number' && Number.isFinite(obj.dailyCount) ? Math.max(0, Math.trunc(obj.dailyCount)) : 0,
    ...(typeof obj.lastScanAt === 'number' && Number.isFinite(obj.lastScanAt) ? { lastScanAt: obj.lastScanAt } : {}),
    ...(typeof obj.lastPostedAt === 'number' && Number.isFinite(obj.lastPostedAt) ? { lastPostedAt: obj.lastPostedAt } : {}),
    ...(typeof obj.lastError === 'string' && obj.lastError ? { lastError: obj.lastError } : {}),
    recentDecisions: Array.isArray(obj.recentDecisions)
      ? (obj.recentDecisions as WeiboDecisionRecord[]).slice(-MAX_RECENT_DECISIONS)
      : [],
  };
}

function appendBoundedUnique(list: string[], ids: readonly string[], limit = MAX_SEEN_IDS): string[] {
  const next = [...list];
  const set = new Set(next);
  for (const id of ids) {
    if (!id || set.has(id)) continue;
    set.add(id);
    next.push(id);
  }
  return next.length > limit ? next.slice(-limit) : next;
}

function isClaudeSpec(spec: string | undefined): boolean {
  return Boolean(spec && /claude/i.test(spec));
}

export function parseObserverJsonReply(rawText: string): { speak: boolean; reason: string; commentary: string } {
  const trimmed = rawText.trim();
  const candidates: string[] = [];
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenceMatch?.[1]) candidates.push(fenceMatch[1].trim());
  candidates.push(trimmed);
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  for (const cand of candidates) {
    try {
      const parsed = JSON.parse(cand) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const speak = parsed.speak === true;
      const reason = typeof parsed.reason === 'string' ? parsed.reason.trim().slice(0, 240) : '';
      const commentary = typeof parsed.commentary === 'string'
        ? parsed.commentary.trim().slice(0, MAX_COMMENTARY_CHARS)
        : '';
      return { speak: speak && commentary.length > 0, reason, commentary };
    } catch {
      /* try next candidate */
    }
  }
  return { speak: false, reason: '模型输出未解析为有效 JSON，安全跳过', commentary: '' };
}

const PREFERRED_COMMENTARY_MODELS: readonly string[] = [
  'google/gemini-4-hydrogen',
  'google/gemini-4-carbon',
  'google/gemini-4-neon',
  'google/gemini-3.8-flash',
  'google/gemini-3.5-flash',
  'google/gemini-2.5-flash',
  'openai/gpt-6.2-sol',
  'openai/gpt-6.1-terra',
  'openai/gpt-4.1',
];

/**
 * Proactive Weibo & Weibo-groupchat observer that monitors local `weibo_cron` JSONL archives,
 * runs a two-stage multimodal interest filter + insight generator, and posts selective commentary
 * directly into the configured Telegram supergroup topic.
 */
export class WeiboCommentaryController {
  private readonly host: WeiboCommentaryHost;
  private readonly enabled: boolean;
  private readonly nowFn: () => number;
  private readonly overrideIntervalMs?: number;
  private readonly startedAt: number;
  private lastTickAt = 0;
  private activeController?: AbortController;
  private activeJob?: Promise<void>;

  constructor(host: WeiboCommentaryHost) {
    this.host = host;
    this.nowFn = host.runtime?.now ?? Date.now;
    this.overrideIntervalMs = host.runtime?.weiboCheckIntervalMs;
    this.enabled =
      host.runtime?.weiboCommentaryEnabled ??
      (host.mode === 'real'
        && !isRunningUnderNodeTest()
        && process.env.FRIDAY_WEIBO_COMMENTARY !== '0');
    this.startedAt = this.nowFn();
  }

  private loadState(): WeiboCommentaryState {
    return normalizeState(this.host.store.conversation?.meta?.(WEIBO_COMMENTARY_STATE_META_KEY));
  }

  private saveState(state: WeiboCommentaryState): void {
    this.host.store.conversation?.setMeta?.(WEIBO_COMMENTARY_STATE_META_KEY, state);
  }

  private resolveTelegramChannel(config: WeiboCommentaryConfig): ImChannelConfig | undefined {
    const channels = this.host.store.listImChannels();
    if (config.channelId) {
      const exact = channels.find(c => c.enabled && c.platform === 'telegram' && (c.id === config.channelId || c.name === config.channelId));
      if (exact && (exact.botToken || exact.webhookUrl)) return exact;
    }
    return channels.find(c => c.enabled && c.platform === 'telegram' && Boolean(c.botToken || c.webhookUrl));
  }

  private async resolveCommentaryModel(config: WeiboCommentaryConfig): Promise<string | undefined> {
    if (this.host.mode === 'offline') {
      return config.model && !isClaudeSpec(config.model) ? config.model : 'offline/gpt-4.1';
    }
    if (config.model && !isClaudeSpec(config.model)) {
      return config.model;
    }
    try {
      const view = await this.host.modelHub.getView();
      const routerSpec = view.routerProvider && view.routerModel
        ? `${view.routerProvider}/${view.routerModel}`
        : undefined;
      const pool = this.host.modelHub.getModelPool().filter(m => !isClaudeSpec(m.spec));
      if (routerSpec && !isClaudeSpec(routerSpec)) {
        const routerEntry = pool.find(m => m.spec === routerSpec);
        if (!routerEntry || routerEntry.supportsImages) {
          return routerSpec;
        }
      }
      for (const pref of PREFERRED_COMMENTARY_MODELS) {
        if (pool.some(m => m.spec === pref)) return pref;
      }
      const visionFirst = pool.find(m => m.supportsImages);
      if (visionFirst) return visionFirst.spec;
      if (pool[0]) return pool[0].spec;
      if (routerSpec && !isClaudeSpec(routerSpec)) return routerSpec;
    } catch {
      /* fall through to factory defaults */
    }
    const fallbackRouter = this.host.factory.modelTiers?.router;
    const fallbackProv = this.host.factory.routerProvider || this.host.factory.modelTiers?.provider;
    if (fallbackProv && fallbackRouter && !isClaudeSpec(`${fallbackProv}/${fallbackRouter}`)) {
      return `${fallbackProv}/${fallbackRouter}`;
    }
    return undefined;
  }

  private checkRateLimit(config: WeiboCommentaryConfig, state: WeiboCommentaryState, nowMs: number): { allowed: boolean; reason?: string } {
    const today = getShanghaiDateAndMinute(nowMs).date;
    const dailyCount = state.dailyCountDate === today ? state.dailyCount : 0;
    if (dailyCount >= config.maxPerDay) {
      return { allowed: false, reason: `今日主动发言已达上限（${dailyCount}/${config.maxPerDay}）` };
    }
    const oneHourAgo = nowMs - 3_600_000;
    const recentHour = state.postedTimestamps.filter(ts => ts >= oneHourAgo);
    if (recentHour.length >= config.maxPerHour) {
      return { allowed: false, reason: `近 1 小时发言已达上限（${recentHour.length}/${config.maxPerHour}）` };
    }
    const lastPosted = state.lastPostedAt ?? recentHour.at(-1) ?? 0;
    const cooldownMs = config.cooldownMinutes * 60_000;
    if (lastPosted > 0 && nowMs - lastPosted < cooldownMs) {
      const waitMin = Math.ceil((cooldownMs - (nowMs - lastPosted)) / 60_000);
      return { allowed: false, reason: `冷却中（约 ${waitMin} 分钟后可再次发言）` };
    }
    return { allowed: true };
  }

  private markCandidateSeen(state: WeiboCommentaryState, candidate: WeiboCandidate): void {
    if (candidate.source === 'weibo_post') {
      state.seenWeiboIds = appendBoundedUnique(state.seenWeiboIds, candidate.itemIds);
      for (const id of candidate.itemIds) delete state.firstSeenAt[`post:${id}`];
    } else {
      state.seenGroupIds = appendBoundedUnique(state.seenGroupIds, candidate.itemIds);
      for (const id of candidate.itemIds) delete state.firstSeenAt[`group:${id}`];
    }
  }

  private recordDecision(state: WeiboCommentaryState, rec: WeiboDecisionRecord): void {
    state.recentDecisions = [...state.recentDecisions, rec].slice(-MAX_RECENT_DECISIONS);
  }

  private postToTelegramTopic(
    config: WeiboCommentaryConfig,
    channel: ImChannelConfig,
    candidate: WeiboCandidate,
    commentary: string,
    nowMs: number,
  ): void {
    const targetChatId = config.targetChatId.trim();
    // Preserve Boss's private numeric senderId so isOriginAccessible allows seamless follow-up when Boss replies in-group.
    const senderId = (channel.defaultTarget && !channel.defaultTarget.startsWith('-'))
      ? channel.defaultTarget
      : (channel.allowedSenders.find(s => /^\d+$/.test(s)) ?? targetChatId);
    const origin: MessageOrigin = {
      channel: 'telegram',
      channelId: channel.id,
      accountId: channel.accountId,
      conversationId: targetChatId,
      senderId,
      ...(config.targetThreadId !== undefined ? { messageThreadId: config.targetThreadId } : {}),
      replyWebhook: channel.webhookUrl,
    };

    const sourceLabel = candidate.source === 'weibo_post' ? '微博博文' : '微博群聊';
    const excerpt = candidate.content.replace(/\s+/g, ' ').trim().slice(0, 360);
    const contextHeader = [
      `[微博主动解析 · ${sourceLabel} · ${candidate.timeLabel}]`,
      `作者：${candidate.author}`,
      excerpt ? `原文摘录：${excerpt}` : undefined,
      candidate.sourceUrl ? `链接：${candidate.sourceUrl}` : undefined,
    ].filter(Boolean).join('\n');

    const msgId = randomUUID();
    const sessionId = formatFlowSessionId(msgId);
    this.host.store.transaction(() => {
      const userMsg = this.host.store.conversation.create({
        id: msgId,
        role: 'user',
        source: 'system',
        origin,
        sessionId,
        text: contextHeader,
        status: 'completed',
        paths: [],
        mode: this.host.mode,
        at: nowMs,
      });
      this.host.store.conversation.create({
        id: randomUUID(),
        replyTo: userMsg.id,
        role: 'assistant',
        source: 'system',
        origin,
        sessionId,
        text: commentary,
        status: 'completed',
        paths: [],
        mode: this.host.mode,
        at: nowMs + 1,
      });
    });

    this.host.store.notice(
      'system',
      'weibo_commentary_posted',
      `已针对${sourceLabel}（${candidate.author}）在 Telegram 话题 ${config.targetThreadId ?? '主群'} 发表见解`,
    );
    this.host.notifyOutbound();
  }

  private async evaluateCandidate(params: {
    config: WeiboCommentaryConfig;
    state: WeiboCommentaryState;
    candidate: WeiboCandidate;
    channel?: ImChannelConfig;
    signal: AbortSignal;
    nowMs: number;
    dryRun: boolean;
    bypassRateAndQuiet: boolean;
  }): Promise<WeiboDecisionRecord> {
    const { config, state, candidate, channel, signal, nowMs, dryRun, bypassRateAndQuiet } = params;
    const excerpt = candidate.content.replace(/\s+/g, ' ').trim().slice(0, 140)
      || (candidate.mediaPaths.length ? '[仅配图消息]' : '');

    // Stage 0: deterministic pre-filter
    if (!bypassRateAndQuiet && isTrivialWeiboCandidate(candidate)) {
      return {
        at: nowMs,
        source: candidate.source,
        itemId: candidate.itemId,
        author: candidate.author,
        excerpt,
        outcome: 'skipped_trivial',
        reason: '简短水话或无实质内容',
      };
    }

    // Resolve local images safely inside sourceDir
    const validatedImages = await resolveSafeLocalImages(candidate.mediaPaths, config.sourceDir, 3);
    const recentCommentedExcerpts = state.recentDecisions
      .filter(d => d.outcome === 'posted')
      .slice(-6)
      .map(d => `${d.excerpt} => ${(d.commentary ?? '').slice(0, 80)}`);

    // Stage 1: fast calibrated multimodal interest filter (Gemini Decision 1)
    let gateScore: number | undefined;
    let gateCategory: string | undefined;
    if (!bypassRateAndQuiet) {
      const gate = await this.host.modelHub.evaluateWeiboInterest(
        {
          source: candidate.source,
          author: candidate.author,
          content: candidate.content,
          isRetweet: candidate.isRetweet,
          contextLines: candidate.contextLines,
          recentCommentedExcerpts,
          images: validatedImages.map(img => img.decisionBlock),
        },
        config.minInterestScore,
      );
      gateScore = gate.probability;
      gateCategory = gate.category;
      if (!gate.worthCommenting) {
        return {
          at: nowMs,
          source: candidate.source,
          itemId: candidate.itemId,
          author: candidate.author,
          excerpt,
          outcome: 'skipped_gate',
          score: gate.probability,
          category: gate.category,
          reason: `兴趣度过滤未达阈值 (${gate.probability} < ${config.minInterestScore}, category=${gate.category})`,
        };
      }
    }

    // Stage 2: insightful commentary generation using non-Claude multimodal model
    const modelSpec = await this.resolveCommentaryModel(config);
    if (!modelSpec) {
      return {
        at: nowMs,
        source: candidate.source,
        itemId: candidate.itemId,
        author: candidate.author,
        excerpt,
        outcome: 'error',
        ...(gateScore !== undefined ? { score: gateScore } : {}),
        ...(gateCategory ? { category: gateCategory } : {}),
        reason: '未找到可用的非 Claude 分析模型',
      };
    }

    const payload = {
      kind: 'WEIBO_COMMENTARY',
      source: candidate.source,
      author: candidate.author,
      timeLabel: candidate.timeLabel,
      ...(candidate.isRetweet ? { isRetweet: true } : {}),
      ...(candidate.sourceUrl ? { sourceUrl: candidate.sourceUrl } : {}),
      content: candidate.content.slice(0, 4000),
      ...(candidate.contextLines.length ? { surroundingContext: candidate.contextLines } : {}),
      ...(recentCommentedExcerpts.length ? { recentCommentedTopics: recentCommentedExcerpts } : {}),
      ...(validatedImages.length ? { attachments: validatedImages.map(v => v.attachment) } : {}),
    };

    const combinedSignal = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
    let agent: Awaited<ReturnType<AgentFactory['create']>> | undefined;
    try {
      agent = await this.host.factory.create('observer', `weibo-observer-${randomUUID()}`, [], {
        execution: 'snapshot',
        model: modelSpec,
        thinkingLevel: 'medium',
      });
      const rawReply = await agent.prompt(JSON.stringify(payload), combinedSignal);
      const parsed = parseObserverJsonReply(rawReply);

      if (!parsed.speak || !parsed.commentary) {
        return {
          at: nowMs,
          source: candidate.source,
          itemId: candidate.itemId,
          author: candidate.author,
          excerpt,
          outcome: 'skipped_model',
          ...(gateScore !== undefined ? { score: gateScore } : {}),
          ...(gateCategory ? { category: gateCategory } : {}),
          reason: parsed.reason || '模型判断无需发言',
          model: modelSpec,
        };
      }

      if (dryRun) {
        return {
          at: nowMs,
          source: candidate.source,
          itemId: candidate.itemId,
          author: candidate.author,
          excerpt,
          outcome: 'dry_run',
          ...(gateScore !== undefined ? { score: gateScore } : {}),
          ...(gateCategory ? { category: gateCategory } : {}),
          reason: parsed.reason || '试运行命中',
          commentary: parsed.commentary,
          model: modelSpec,
        };
      }

      if (!channel) {
        return {
          at: nowMs,
          source: candidate.source,
          itemId: candidate.itemId,
          author: candidate.author,
          excerpt,
          outcome: 'error',
          ...(gateScore !== undefined ? { score: gateScore } : {}),
          ...(gateCategory ? { category: gateCategory } : {}),
          reason: '未找到可用的 Telegram Bot 通道，无法发送点评',
          commentary: parsed.commentary,
          model: modelSpec,
        };
      }

      this.postToTelegramTopic(config, channel, candidate, parsed.commentary, nowMs);

      const today = getShanghaiDateAndMinute(nowMs).date;
      if (state.dailyCountDate !== today) {
        state.dailyCountDate = today;
        state.dailyCount = 0;
      }
      state.dailyCount += 1;
      state.lastPostedAt = nowMs;
      state.postedTimestamps = [...state.postedTimestamps.filter(ts => nowMs - ts < 86_400_000), nowMs].slice(-50);

      return {
        at: nowMs,
        source: candidate.source,
        itemId: candidate.itemId,
        author: candidate.author,
        excerpt,
        outcome: 'posted',
        ...(gateScore !== undefined ? { score: gateScore } : {}),
        ...(gateCategory ? { category: gateCategory } : {}),
        reason: parsed.reason || '已发表主动见解',
        commentary: parsed.commentary,
        model: modelSpec,
      };
    } catch (err) {
      return {
        at: nowMs,
        source: candidate.source,
        itemId: candidate.itemId,
        author: candidate.author,
        excerpt,
        outcome: 'error',
        ...(gateScore !== undefined ? { score: gateScore } : {}),
        ...(gateCategory ? { category: gateCategory } : {}),
        reason: err instanceof Error ? err.message.slice(0, 240) : String(err),
        model: modelSpec,
      };
    } finally {
      try {
        agent?.close();
      } catch {
        /* ignore cleanup errors */
      }
    }
  }

  private async runCycle(options?: {
    force?: boolean;
    dryRun?: boolean;
    itemId?: string;
  }): Promise<WeiboScanNowResult> {
    const nowMs = this.nowFn();
    const config = loadWeiboCommentaryConfig(this.host.home);
    const force = Boolean(options?.force);
    const dryRun = Boolean(options?.dryRun);
    const requestedId = options?.itemId?.trim() || undefined;

    if (!force && !config.enabled) {
      return { ok: true, evaluated: 0, posted: 0, dryRun, decisions: [], note: '微博主动解析已关闭' };
    }

    const state = this.loadState();
    const seenWeiboSet = new Set(state.seenWeiboIds);
    const seenGroupSet = new Set(state.seenGroupIds);
    const scan = scanWeiboArchives({
      config,
      seenWeiboIds: seenWeiboSet,
      seenGroupIds: seenGroupSet,
      firstSeenAt: state.firstSeenAt,
      nowMs,
      ignoreSeenAndSettle: Boolean(requestedId || (force && dryRun)),
    });

    state.lastScanAt = nowMs;

    if (!scan.sourceAvailable) {
      if (!dryRun) this.saveState(state);
      return {
        ok: true,
        evaluated: 0,
        posted: 0,
        dryRun,
        decisions: [],
        note: `未检测到微博本地归档目录（${config.sourceDir}）`,
      };
    }

    // First-start baseline watermark: mark existing history seen so we never replay old posts on first boot
    if (!state.initialized && !requestedId && !force) {
      state.initialized = true;
      state.initializedAt = nowMs;
      state.seenWeiboIds = appendBoundedUnique(state.seenWeiboIds, scan.latestWeiboIds);
      state.seenGroupIds = appendBoundedUnique(state.seenGroupIds, scan.latestGroupIds);
      state.firstSeenAt = {};
      state.lastError = undefined;
      this.saveState(state);
      return {
        ok: true,
        evaluated: 0,
        posted: 0,
        dryRun,
        decisions: [],
        note: `已初始化微博观测基线（博文 ${scan.latestWeiboIds.length} 条，群聊 ${scan.latestGroupIds.length} 条），仅对后续新内容主动解析`,
      };
    }

    // Track first-seen timestamps for unsettled items so postSettleSec counts accurately
    if (!dryRun && !requestedId) {
      const activeUnsettled = new Set(scan.unsettledItemIds);
      for (const key of scan.unsettledItemIds) {
        if (!state.firstSeenAt[key]) state.firstSeenAt[key] = nowMs;
      }
      for (const key of Object.keys(state.firstSeenAt)) {
        if (!activeUnsettled.has(key) && nowMs - (state.firstSeenAt[key] ?? 0) > 3_600_000) {
          delete state.firstSeenAt[key];
        }
      }
    }

    let targets = scan.pendingCandidates;
    if (requestedId) {
      targets = targets.filter(c => c.itemId === requestedId || c.itemIds.includes(requestedId));
    } else if (force && targets.length === 0) {
      // Manual force scan with no unseen items: pick the most recent item overall for inspection/commentary
      const allScan = scanWeiboArchives({
        config,
        seenWeiboIds: seenWeiboSet,
        seenGroupIds: seenGroupSet,
        firstSeenAt: state.firstSeenAt,
        nowMs,
        ignoreSeenAndSettle: true,
      });
      const newest = allScan.pendingCandidates.at(-1);
      if (newest) targets = [newest];
    } else if (force && dryRun && targets.length > 1) {
      targets = [targets.at(-1)!];
    }

    if (targets.length === 0) {
      if (!dryRun) this.saveState(state);
      return { ok: true, evaluated: 0, posted: 0, dryRun, decisions: [], note: '暂无待解析的新微博更新' };
    }

    // Respect quiet hours for automatic background runs (do not mark seen while quiet; fresh items still valid in morning will be picked up)
    if (!force && !requestedId && isInShanghaiQuietWindow(nowMs, config.quietStartHHMM, config.quietEndHHMM)) {
      if (!dryRun) this.saveState(state);
      return {
        ok: true,
        evaluated: 0,
        posted: 0,
        dryRun,
        decisions: [],
        note: `当前处于静默时段（${config.quietStartHHMM}-${config.quietEndHHMM}），暂不主动发言`,
      };
    }

    const channel = this.resolveTelegramChannel(config);
    const controller = new AbortController();
    this.activeController = controller;
    const decisions: WeiboDecisionRecord[] = [];
    let posted = 0;

    try {
      // Evaluate at most 3 items per tick to keep latency/cost bounded
      for (const candidate of targets.slice(0, 3)) {
        if (this.host.isClosing() || controller.signal.aborted) break;

        if (!force && !requestedId) {
          const limit = this.checkRateLimit(config, state, nowMs);
          if (!limit.allowed) {
            // If daily quota exhausted, mark seen so stale items don't pile up; if only cooling down, wait for next tick
            const today = getShanghaiDateAndMinute(nowMs).date;
            if (state.dailyCountDate === today && state.dailyCount >= config.maxPerDay) {
              this.markCandidateSeen(state, candidate);
              const rec: WeiboDecisionRecord = {
                at: nowMs,
                source: candidate.source,
                itemId: candidate.itemId,
                author: candidate.author,
                excerpt: candidate.content.replace(/\s+/g, ' ').trim().slice(0, 140),
                outcome: 'skipped_rate_limit',
                reason: limit.reason,
              };
              this.recordDecision(state, rec);
              decisions.push(rec);
            }
            break;
          }
        }

        const decision = await this.evaluateCandidate({
          config,
          state,
          candidate,
          channel,
          signal: controller.signal,
          nowMs,
          dryRun,
          bypassRateAndQuiet: Boolean(force || requestedId),
        });
        decisions.push(decision);

        if (!dryRun) {
          // Mark seen on all terminal decisions except transient model/channel errors
          if (decision.outcome !== 'error') {
            this.markCandidateSeen(state, candidate);
            state.lastError = undefined;
          } else {
            state.lastError = decision.reason;
          }
          this.recordDecision(state, decision);
          if (decision.outcome === 'posted') {
            posted += 1;
            // After posting once in an automatic tick, yield so cooldown naturally applies
            if (!force && !requestedId) break;
          }
        }
      }
    } finally {
      if (this.activeController === controller) {
        this.activeController = undefined;
      }
      if (!dryRun) {
        this.saveState(state);
      }
    }

    return {
      ok: true,
      evaluated: decisions.length,
      posted,
      dryRun,
      decisions,
    };
  }

  tick(): void {
    if (!this.enabled || this.host.isClosing() || this.activeJob) return;
    const nowMs = this.nowFn();
    if (nowMs - this.startedAt < 10_000) return;
    const config = loadWeiboCommentaryConfig(this.host.home);
    if (!config.enabled) return;
    const intervalMs = this.overrideIntervalMs ?? Math.max(15_000, config.pollIntervalSec * 1000);
    if (this.lastTickAt > 0 && nowMs - this.lastTickAt < intervalMs) return;

    this.lastTickAt = nowMs;
    this.activeJob = this.runCycle()
      .then(() => undefined)
      .catch(err => {
        if (!this.host.isClosing()) {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(`[weibo-commentary] tick failed: ${msg}`);
        }
      })
      .finally(() => {
        this.activeJob = undefined;
      });
  }

  async scanNow(options?: { force?: boolean; dryRun?: boolean; itemId?: string }): Promise<WeiboScanNowResult> {
    if (this.host.isClosing()) throw new Error('Service is shutting down');
    if (this.activeJob) {
      await this.activeJob.catch(() => {});
    }
    return this.runCycle({
      force: options?.force ?? true,
      dryRun: options?.dryRun ?? false,
      itemId: options?.itemId,
    });
  }

  updateConfig(patch: Partial<WeiboCommentaryConfig>): WeiboCommentaryConfig {
    return saveWeiboCommentaryConfig(this.host.home, patch);
  }

  async getStatus(): Promise<WeiboCommentaryStatusView> {
    const config = loadWeiboCommentaryConfig(this.host.home);
    const state = this.loadState();
    const channel = this.resolveTelegramChannel(config);
    const resolvedModel = await this.resolveCommentaryModel(config);
    const scan = scanWeiboArchives({
      config,
      seenWeiboIds: new Set(state.seenWeiboIds),
      seenGroupIds: new Set(state.seenGroupIds),
      firstSeenAt: state.firstSeenAt,
      nowMs: this.nowFn(),
    });
    return {
      enabled: this.enabled && config.enabled,
      running: Boolean(this.activeJob),
      sourceAvailable: scan.sourceAvailable,
      ...(resolvedModel ? { resolvedModel } : {}),
      ...(channel ? { targetChannelName: channel.name } : {}),
      config,
      state: {
        initialized: state.initialized,
        ...(state.initializedAt !== undefined ? { initializedAt: state.initializedAt } : {}),
        seenWeiboCount: state.seenWeiboIds.length,
        seenGroupCount: state.seenGroupIds.length,
        ...(state.dailyCountDate ? { dailyCountDate: state.dailyCountDate } : {}),
        dailyCount: state.dailyCount,
        ...(state.lastScanAt !== undefined ? { lastScanAt: state.lastScanAt } : {}),
        ...(state.lastPostedAt !== undefined ? { lastPostedAt: state.lastPostedAt } : {}),
        ...(state.lastError ? { lastError: state.lastError } : {}),
        recentDecisions: state.recentDecisions,
      },
    };
  }

  abortAll(reason = 'Service shutdown'): void {
    this.activeController?.abort(new Error(reason));
  }

  async awaitSettled(): Promise<void> {
    if (this.activeJob) {
      await this.activeJob.catch(() => {});
    }
  }
}
