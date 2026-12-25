import { randomUUID } from 'node:crypto';
import type { AgentFactory, AgentObservation, AgentTool } from '../agent.js';
import {
  type AgentBlogConfig,
  type BlogCollaborationMode,
  type BlogModelCredit,
  type BlogPostSummary,
  type BlogProcessTrace,
  type BlogPublishMode,
  type BlogReferenceItem,
  type BlogTraceStep,
  type PublishedBlogResult,
  auditBlogPostForPublish,
  formatShanghaiDisplayTime,
  getShanghaiClockParts,
  hasAgentPostForDate,
  listBlogPosts,
  loadAgentBlogConfig,
  parseHHMMMinutes,
  saveAgentBlogConfig,
  syncBlogRepo,
  writeCommitAndPushPost,
} from '../blog-repo.js';
import {
  type BlogResearchDossier,
  type BlogResearchOptions,
  type BlogResearchSource,
  conductBlogResearch,
} from '../blog-research.js';
import { publicData } from '../conversation.js';
import { findFallbackTelegramChannel } from '../im/types.js';
import type { ModelHub } from '../model-hub.js';
import { text } from '../protocol.js';
import { formatFlowSessionId } from '../session.js';
import type { Store } from '../store.js';
import type { MessageOrigin, ModelProviderView } from '../view.js';
import { imSessionKey, parseStringArray, toolInput } from './router-tools.js';
import { isRunningUnderNodeTest } from './subconscious-loop.js';
import { evaluateBackgroundBudget } from './budget-guard.js';
import { resolveStoreChannelOrigin } from './timer-scheduler.js';

export const AGENT_BLOG_STATE_META_KEY = 'agent_blog_state';
export const AGENT_BLOG_DISCUSSIONS_META_KEY = 'agent_blog_discussions';

export interface AgentBlogState {
  scheduledDate?: string;
  scheduledMinute?: number;
  lastEvaluatedDate?: string;
  lastRunAt?: number;
  lastOutcome?: 'published' | 'skipped' | 'failed';
  lastPublishedDate?: string;
  lastPublishedAt?: number;
  lastPublishedSlug?: string;
  lastPublishedTitle?: string;
  lastPublishedMode?: BlogPublishMode;
  lastPublishedModel?: string;
  lastPublishedUrl?: string;
  lastPublishedCollaborators?: BlogModelCredit[];
  lastPublishedResearchCount?: number;
  lastPublishedCollaborationMode?: 'roundtable' | 'single';
  lastError?: string;
  modelRotationIndex?: number;
}

export interface BlogDiscussionPeerConsultation {
  modelSpec: string;
  modelName: string;
  question: string;
  thinking?: string;
  response: string;
  atDisplay: string;
}

export interface BlogDiscussionTurn {
  turnIndex: number;
  at: number;
  atDisplay: string;
  userText: string;
  assistantText: string;
  modelSpec: string;
  modelName: string;
  thinkingLevel: string;
  thinking?: string;
  peerConsultations?: BlogDiscussionPeerConsultation[];
  researchSources?: BlogResearchSource[];
}

export interface BlogDiscussionSession {
  id: string;
  sessionKey: string;
  topic: string;
  startedAt: number;
  updatedAt: number;
  leadModel: BlogModelCandidate;
  turns: BlogDiscussionTurn[];
}

export interface AgentBlogRuntime {
  now?: () => number;
  random?: () => number;
  agentBlogEnabled?: boolean;
  agentBlogCheckIntervalMs?: number;
  researchRunner?: (options: BlogResearchOptions) => Promise<BlogResearchDossier>;
}

export interface AgentBlogHost {
  home: string;
  store: Store;
  factory: AgentFactory;
  modelHub: ModelHub;
  mode: 'real' | 'offline';
  runtime?: AgentBlogRuntime;
  isClosing: () => boolean;
  hasRouter: () => boolean;
  hasActiveWork: () => boolean;
  notifyOutbound: () => void;
}

export interface NightlyBlogWindowDecision {
  action: 'wait' | 'schedule' | 'run';
  logicalDate?: string;
  nextState?: AgentBlogState;
}

export interface BlogModelCandidate {
  spec: string;
  displayName: string;
}

export interface SelectableBlogModel {
  spec: string;
  providerId: string;
  providerName: string;
  modelId: string;
  modelName: string;
  reasoning: boolean;
}

export interface ActiveBlogDiscussionSummary {
  sessionKey: string;
  topic: string;
  leadModel: BlogModelCandidate;
  turnCount: number;
  updatedAt: number;
}

export interface AgentBlogStatusView {
  enabled: boolean;
  running: boolean;
  activeMode?: BlogPublishMode;
  config: AgentBlogConfig;
  state: AgentBlogState;
  resolvedModels: BlogModelCandidate[];
  availableModels: SelectableBlogModel[];
  activeDiscussions: ActiveBlogDiscussionSummary[];
}

interface DraftPlanSubmission {
  topic: string;
  thesis: string;
  angle: string;
  searchQueries: string[];
  requestRoundtable?: boolean;
  roundtableReason?: string;
}

interface DraftReviewSubmission {
  summary: string;
  blindSpots: string[];
  counterArguments: string[];
  concreteAdditions: string[];
  factualChecks: string[];
}

interface DraftPostSubmission {
  title: string;
  slug: string;
  description: string;
  tags: string[];
  content: string;
  requestRoundtable?: boolean;
  roundtableReason?: string;
}

interface PeerReviewEntry {
  model: BlogModelCandidate;
  round: number;
  review: DraftReviewSubmission;
  thinking?: string;
  timestamp: string;
}

const KNOWN_MODEL_DISPLAY_NAMES: Record<string, string> = {
  'google/gemini-4-neon': 'Gemini 4 Neon',
  'google/gemini-4-carbon': 'Gemini 4 Carbon',
  'google/gemini-helium': 'Gemini Helium',
  'google/gemini-4-hydrogen': 'Gemini 4 Hydrogen',
  'openai/gpt-6.3-astra': 'GPT-6.3-Astra',
  'openai/gpt-6.2-sol': 'GPT-6.2-Sol',
  'openai/gpt-6.2-astra': 'GPT-6.2-Astra',
  'opencode-go/deepseek-v4.1-flash': 'DeepSeek V4.1 Flash',
  'opencode-go/deepseek-v4-pro': 'DeepSeek V4 Pro',
  'opencode-go/qwen4-max': 'Qwen4 Max',
  'opencode-go/glm-5.4': 'GLM-5.4',
  'opencode-go/kimi-k3.1-pro': 'Kimi K3.1 Pro',
  'opencode-go/kimi-k3.2-flash': 'Kimi K3.2 Flash',
  'opencode-go/minimax-m4': 'MiniMax M4',
  'deepseek/deepseek-v4-pro': 'DeepSeek V4 Pro',
  'deepseek/deepseek-flash': 'DeepSeek Flash',
  'deepseek/deepseek-reasoner': 'DeepSeek Reasoner',
};

const PROVIDER_STRONGEST_PREFERENCE: Record<string, readonly string[]> = {
  google: ['gemini-4-neon', 'gemini-4-carbon', 'gemini-helium', 'gemini-4-hydrogen'],
  openai: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6-sol'],
  deepseek: ['deepseek-v4-pro', 'deepseek-flash', 'deepseek-reasoner', 'deepseek-chat'],
  'opencode-go': ['deepseek-v4-pro', 'qwen4-max', 'glm-5.4', 'kimi-k3.1-pro', 'minimax-m4', 'deepseek-v4.1-flash'],
};

const EXIT_DISCUSSION_RE = /^\/?(?:exit-blog|结束博客讨论|退出博客讨论|结束话题讨论)$/i;

function isClaudeModelId(modelId: string): boolean {
  return /claude/i.test(modelId);
}

function createThinkingCollector(maxChars = 32_000): {
  onEvent: (event: AgentObservation) => void;
  getThinking: () => string | undefined;
} {
  let streamed = '';
  const finalBlocks: string[] = [];
  return {
    onEvent(event: AgentObservation) {
      if (event.kind !== 'thinking' || typeof event.text !== 'string' || !event.text) return;
      const isFinal = Boolean(
        event.data && typeof event.data === 'object' && (event.data as { final?: unknown }).final === true,
      );
      if (isFinal) {
        finalBlocks.push(event.text);
      } else {
        streamed += event.text;
      }
    },
    getThinking(): string | undefined {
      const raw = (finalBlocks.length > 0 ? finalBlocks.join('\n\n') : streamed).trim();
      if (!raw) return undefined;
      return String(publicData(raw)).slice(0, maxChars).trim() || undefined;
    },
  };
}

export function resolveStrongestModelsPerProvider(
  providers: readonly ModelProviderView[],
): BlogModelCandidate[] {
  const candidates: BlogModelCandidate[] = [];
  for (const prov of providers) {
    if (!prov.enabled || !prov.configured || prov.authType === 'cli') continue;
    const nonClaudeModels = (prov.models ?? []).filter(m => !isClaudeModelId(m.id));
    if (nonClaudeModels.length === 0) continue;

    const prefOrder = PROVIDER_STRONGEST_PREFERENCE[prov.id] ?? [];
    let picked = prefOrder
      .map(id => nonClaudeModels.find(m => m.id === id))
      .find((m): m is NonNullable<typeof m> => Boolean(m));

    if (!picked && prov.defaultStrong && !isClaudeModelId(prov.defaultStrong)) {
      picked = nonClaudeModels.find(m => m.id === prov.defaultStrong);
    }
    if (!picked) {
      picked = nonClaudeModels.find(m => m.reasoning) ?? nonClaudeModels[0];
    }
    if (!picked) continue;

    const spec = `${prov.id}/${picked.id}`;
    candidates.push({
      spec,
      displayName: picked.name || defaultDisplayNameForSpec(spec),
    });
  }
  return candidates;
}

export function listSelectableBlogModels(
  providers: readonly ModelProviderView[],
): SelectableBlogModel[] {
  const out: SelectableBlogModel[] = [];
  for (const prov of providers) {
    if (!prov.enabled || !prov.configured || prov.authType === 'cli') continue;
    for (const m of prov.models ?? []) {
      const spec = `${prov.id}/${m.id}`;
      out.push({
        spec,
        providerId: prov.id,
        providerName: prov.name || prov.id,
        modelId: m.id,
        modelName: m.name || m.id,
        reasoning: Boolean(m.reasoning),
      });
    }
  }
  return out;
}

export function evaluateNightlyBlogWindow(input: {
  now: number;
  config: Pick<AgentBlogConfig, 'enabled' | 'windowStartHHMM' | 'windowEndHHMM'>;
  state: AgentBlogState;
  random: () => number;
}): NightlyBlogWindowDecision {
  if (!input.config.enabled) {
    return { action: 'wait' };
  }

  const clock = getShanghaiClockParts(input.now);
  const startMin = parseHHMMMinutes(input.config.windowStartHHMM);
  const endMin = parseHHMMMinutes(input.config.windowEndHHMM);

  if (clock.minuteOfDay < startMin || clock.minuteOfDay > endMin) {
    return { action: 'wait' };
  }
  if (input.state.lastPublishedDate === clock.date || input.state.lastEvaluatedDate === clock.date) {
    return { action: 'wait' };
  }

  let activeState = input.state;
  let scheduledNow = false;
  if (activeState.scheduledDate !== clock.date) {
    const span = Math.max(0, endMin - startMin);
    const offset = Math.min(span, Math.floor(Math.max(0, Math.min(0.999999, input.random())) * (span + 1)));
    activeState = {
      ...activeState,
      scheduledDate: clock.date,
      scheduledMinute: startMin + offset,
    };
    scheduledNow = true;
  }

  if (clock.minuteOfDay >= (activeState.scheduledMinute ?? startMin)) {
    return {
      action: 'run',
      logicalDate: clock.date,
      ...(scheduledNow ? { nextState: activeState } : {}),
    };
  }

  return scheduledNow
    ? { action: 'schedule', logicalDate: clock.date, nextState: activeState }
    : { action: 'wait' };
}

function resolvePreferredModelAlias(rawModel: string, configuredModels: readonly string[]): string {
  const trimmed = rawModel.trim();
  const lower = trimmed.toLowerCase();
  if (configuredModels.includes(trimmed)) return trimmed;

  const suffixMatch = configuredModels.find(m => m.toLowerCase().endsWith(`/${lower}`));
  if (suffixMatch) return suffixMatch;

  if (/^(?:gemini|google)$/i.test(lower)) {
    return configuredModels.find(m => /gemini/i.test(m)) ?? 'google/gemini-4-neon';
  }
  if (/^(?:chatgpt|gpt|openai)$/i.test(lower)) {
    return configuredModels.find(m => /gpt|openai/i.test(m)) ?? 'openai/gpt-6.3-astra';
  }
  if (/^(?:deepseek|deepseek-flash)$/i.test(lower)) {
    return configuredModels.find(m => /deepseek/i.test(m)) ?? 'opencode-go/deepseek-v4.1-flash';
  }
  return trimmed;
}

function defaultDisplayNameForSpec(spec: string): string {
  if (KNOWN_MODEL_DISPLAY_NAMES[spec]) return KNOWN_MODEL_DISPLAY_NAMES[spec]!;
  const slashIdx = spec.indexOf('/');
  return slashIdx >= 0 ? spec.slice(slashIdx + 1) : spec;
}

export function selectBlogModelCandidates(input: {
  config: Pick<AgentBlogConfig, 'models' | 'modelSelection'>;
  state: AgentBlogState;
  preferredModel?: string;
  readySpecs?: ReadonlySet<string>;
  displayNames?: ReadonlyMap<string, string>;
  fallbackSpec?: string;
  random: () => number;
}): BlogModelCandidate[] {
  const baseModels = [...input.config.models];
  let ordered: string[];

  if (input.config.modelSelection === 'rotate' && baseModels.length > 1) {
    const startIdx = Math.abs(Math.trunc(input.state.modelRotationIndex ?? 0)) % baseModels.length;
    ordered = [...baseModels.slice(startIdx), ...baseModels.slice(0, startIdx)];
  } else if (input.config.modelSelection === 'random' && baseModels.length > 1) {
    ordered = [...baseModels];
    for (let i = ordered.length - 1; i > 0; i--) {
      const j = Math.floor(Math.max(0, Math.min(0.999999, input.random())) * (i + 1));
      const tmp = ordered[i]!;
      ordered[i] = ordered[j]!;
      ordered[j] = tmp;
    }
  } else {
    ordered = baseModels;
  }

  if (input.preferredModel?.trim()) {
    const preferred = resolvePreferredModelAlias(input.preferredModel, baseModels);
    ordered = [preferred, ...ordered.filter(m => m !== preferred)];
  }

  if (input.readySpecs && input.readySpecs.size > 0) {
    const preferredTop = input.preferredModel?.trim() ? ordered[0] : undefined;
    const readyList = ordered.filter(m => m === preferredTop || input.readySpecs!.has(m));
    const unverifiedList = ordered.filter(m => m !== preferredTop && !input.readySpecs!.has(m));
    ordered = [...readyList, ...unverifiedList];
  }

  if (input.fallbackSpec && !ordered.includes(input.fallbackSpec)) {
    ordered.push(input.fallbackSpec);
  }

  const seen = new Set<string>();
  const out: BlogModelCandidate[] = [];
  for (const spec of ordered) {
    const clean = spec.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push({
      spec: clean,
      displayName: input.displayNames?.get(clean) ?? defaultDisplayNameForSpec(clean),
    });
  }
  return out;
}

function unwrapJsonCandidate(rawText: string): Record<string, unknown> | undefined {
  const trimmed = rawText.trim();
  if (!trimmed) return undefined;
  const openFence = /^```(?:json)?[ \t]*\r?\n/.exec(trimmed);
  const closeFence = /\r?\n```[ \t]*$/.exec(trimmed);
  const unwrapped = openFence && closeFence && closeFence.index >= openFence[0].length
    ? trimmed.slice(openFence[0].length, closeFence.index).trim()
    : trimmed;
  if (!unwrapped.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(unwrapped) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function tryParseDraftJsonFallback(rawText: string): DraftPostSubmission | undefined {
  const parsed = unwrapJsonCandidate(rawText);
  if (!parsed) return undefined;
  const title = typeof parsed.title === 'string' ? parsed.title.trim() : '';
  const content = typeof parsed.content === 'string' ? parsed.content.trim() : '';
  if (!title || !content) return undefined;
  const slug = typeof parsed.slug === 'string' ? parsed.slug.trim() : '';
  const description = typeof parsed.description === 'string' ? parsed.description.trim() : '';
  const tags = Array.isArray(parsed.tags)
    ? parsed.tags.map(t => String(t ?? '').trim()).filter(Boolean).slice(0, 6)
    : [];
  const requestRoundtable = typeof parsed.requestRoundtable === 'boolean' ? parsed.requestRoundtable : undefined;
  const roundtableReason = typeof parsed.roundtableReason === 'string' ? parsed.roundtableReason.trim() : undefined;
  return {
    title,
    slug,
    description,
    tags,
    content,
    ...(requestRoundtable !== undefined ? { requestRoundtable } : {}),
    ...(roundtableReason ? { roundtableReason } : {}),
  };
}

function tryParsePlanJsonFallback(rawText: string): DraftPlanSubmission | undefined {
  const parsed = unwrapJsonCandidate(rawText);
  if (!parsed) return undefined;
  const topic = typeof parsed.topic === 'string' ? parsed.topic.trim() : '';
  if (!topic) return undefined;
  const thesis = typeof parsed.thesis === 'string' ? parsed.thesis.trim() : '';
  const angle = typeof parsed.angle === 'string' ? parsed.angle.trim() : '';
  const searchQueries = Array.isArray(parsed.searchQueries)
    ? parsed.searchQueries.map(q => String(q ?? '').trim()).filter(Boolean).slice(0, 4)
    : [];
  const requestRoundtable = typeof parsed.requestRoundtable === 'boolean' ? parsed.requestRoundtable : undefined;
  const roundtableReason = typeof parsed.roundtableReason === 'string' ? parsed.roundtableReason.trim() : undefined;
  return {
    topic,
    thesis,
    angle,
    searchQueries,
    ...(requestRoundtable !== undefined ? { requestRoundtable } : {}),
    ...(roundtableReason ? { roundtableReason } : {}),
  };
}

function tryParseReviewJsonFallback(rawText: string): DraftReviewSubmission | undefined {
  const parsed = unwrapJsonCandidate(rawText);
  if (!parsed) return undefined;
  const summary = typeof parsed.summary === 'string' ? parsed.summary.trim() : '';
  if (!summary) return undefined;
  const toArr = (v: unknown) => (Array.isArray(v) ? v.map(x => String(x ?? '').trim()).filter(Boolean).slice(0, 6) : []);
  return {
    summary,
    blindSpots: toArr(parsed.blindSpots),
    counterArguments: toArr(parsed.counterArguments),
    concreteAdditions: toArr(parsed.concreteAdditions),
    factualChecks: toArr(parsed.factualChecks),
  };
}

export class AgentBlogController {
  private lastCheckAt = 0;
  private failureStreak = 0;
  private retryAfter = 0;
  private activeRun?: { controller: AbortController; promise: Promise<unknown>; mode: BlogPublishMode };
  private readonly activePromises = new Set<Promise<unknown>>();

  constructor(private readonly host: AgentBlogHost) {}

  private now(): number {
    return this.host.runtime?.now ? this.host.runtime.now() : Date.now();
  }

  private rand(): number {
    return this.host.runtime?.random ? this.host.runtime.random() : Math.random();
  }

  private isEnabled(): boolean {
    if (this.host.runtime?.agentBlogEnabled !== undefined) {
      return this.host.runtime.agentBlogEnabled;
    }
    return this.host.mode === 'real' && !isRunningUnderNodeTest();
  }

  private readState(): AgentBlogState {
    return this.host.store.conversation.meta<AgentBlogState>(AGENT_BLOG_STATE_META_KEY) ?? {};
  }

  private writeState(state: AgentBlogState): void {
    this.host.store.conversation.setMeta(AGENT_BLOG_STATE_META_KEY, state);
  }

  private readDiscussionsMap(): Record<string, BlogDiscussionSession> {
    const raw = this.host.store.conversation.meta<Record<string, BlogDiscussionSession>>(AGENT_BLOG_DISCUSSIONS_META_KEY);
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  }

  private writeDiscussionsMap(map: Record<string, BlogDiscussionSession>): void {
    this.host.store.conversation.setMeta(AGENT_BLOG_DISCUSSIONS_META_KEY, map);
  }

  private resolveSessionKey(origin?: MessageOrigin): string {
    return imSessionKey(origin) ?? 'local';
  }

  hasActiveDiscussion(origin?: MessageOrigin): boolean {
    const key = this.resolveSessionKey(origin);
    return Boolean(this.readDiscussionsMap()[key]);
  }

  getActiveDiscussion(origin?: MessageOrigin): BlogDiscussionSession | undefined {
    const key = this.resolveSessionKey(origin);
    return this.readDiscussionsMap()[key];
  }

  listActiveDiscussions(): ActiveBlogDiscussionSummary[] {
    const map = this.readDiscussionsMap();
    return Object.values(map)
      .map(s => ({
        sessionKey: s.sessionKey,
        topic: s.topic,
        leadModel: s.leadModel,
        turnCount: s.turns.length,
        updatedAt: s.updatedAt,
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  endDiscussion(origin?: MessageOrigin): boolean {
    const key = this.resolveSessionKey(origin);
    const map = this.readDiscussionsMap();
    if (!map[key]) return false;
    delete map[key];
    this.writeDiscussionsMap(map);
    return true;
  }

  getConfig(): AgentBlogConfig {
    return loadAgentBlogConfig(this.host.home);
  }

  updateConfig(patch: Partial<AgentBlogConfig>): AgentBlogConfig {
    return saveAgentBlogConfig(this.host.home, patch);
  }

  getStatus(): {
    enabled: boolean;
    running: boolean;
    activeMode?: BlogPublishMode;
    config: AgentBlogConfig;
    state: AgentBlogState;
    activeDiscussions: ActiveBlogDiscussionSummary[];
  } {
    return {
      enabled: this.isEnabled(),
      running: Boolean(this.activeRun),
      ...(this.activeRun ? { activeMode: this.activeRun.mode } : {}),
      config: this.getConfig(),
      state: this.readState(),
      activeDiscussions: this.listActiveDiscussions(),
    };
  }

  async getStatusAsync(): Promise<AgentBlogStatusView> {
    const config = this.getConfig();
    const state = this.readState();
    const { candidates, availableModels } = await this.resolveCandidatePool(config, state);
    return {
      enabled: this.isEnabled(),
      running: Boolean(this.activeRun),
      ...(this.activeRun ? { activeMode: this.activeRun.mode } : {}),
      config,
      state,
      resolvedModels: candidates,
      availableModels,
      activeDiscussions: this.listActiveDiscussions(),
    };
  }

  async listPosts(limit = 20, sync = true): Promise<BlogPostSummary[]> {
    const config = this.getConfig();
    if (sync) {
      await syncBlogRepo(config);
    }
    const posts = await listBlogPosts(config.repoDir);
    return posts.slice(0, Math.max(1, Math.min(100, limit)));
  }

  tick(): void {
    if (!this.isEnabled() || this.host.isClosing() || !this.host.hasRouter() || this.activeRun) return;
    const now = this.now();
    if (this.host.hasActiveWork()) return;
    if (now < this.retryAfter) return;
    const checkIntervalMs = this.host.runtime?.agentBlogCheckIntervalMs ?? 60_000;
    if (now - this.lastCheckAt < checkIntervalMs) return;
    this.lastCheckAt = now;

    const config = this.getConfig();
    const state = this.readState();
    const decision = evaluateNightlyBlogWindow({
      now,
      config,
      state,
      random: () => this.rand(),
    });
    if (decision.nextState) {
      this.writeState(decision.nextState);
    }
    if (decision.action !== 'run' || !decision.logicalDate) return;
    if (!evaluateBackgroundBudget(this.host.store, 'agent_blog', { now }).allowed) return;

    const controller = new AbortController();
    const promise = this.executeAutonomous(controller, {
      logicalDate: decision.logicalDate,
      force: false,
      notify: true,
    }).catch(() => {});
    this.trackRun(controller, promise, 'autonomous');
  }

  async triggerAutonomousBackground(input?: {
    topic?: string;
    model?: string;
    force?: boolean;
    notify?: boolean;
  }): Promise<{ started: boolean; status: AgentBlogStatusView }> {
    if (this.host.isClosing()) throw new Error('Service is shutting down');
    if (this.activeRun) {
      return { started: false, status: await this.getStatusAsync() };
    }
    const controller = new AbortController();
    const logicalDate = getShanghaiClockParts(this.now()).date;
    const promise = this.executeAutonomous(controller, {
      logicalDate,
      topic: input?.topic,
      model: input?.model,
      force: input?.force ?? true,
      notify: input?.notify ?? true,
    }).catch(() => {});
    this.trackRun(controller, promise, 'autonomous');
    return { started: true, status: await this.getStatusAsync() };
  }

  async publishFromChat(input: {
    topic?: string;
    focus?: string;
    messageCount?: number;
    model?: string;
    tags?: string[];
  }): Promise<PublishedBlogResult> {
    if (this.host.isClosing()) throw new Error('Service is shutting down');
    if (this.activeRun) {
      throw new Error('博客任务正在执行中，请稍候');
    }

    const controller = new AbortController();
    const promise = this.executeChatPublish(controller, input);
    this.trackRun(controller, promise, 'chat');
    return promise;
  }

  async writeAutonomous(input?: {
    topic?: string;
    model?: string;
    force?: boolean;
    notify?: boolean;
  }): Promise<{ skipped: true; reason: string } | { skipped: false; post: PublishedBlogResult }> {
    if (this.host.isClosing()) throw new Error('Service is shutting down');
    if (this.activeRun) {
      throw new Error('博客任务正在执行中，请稍候');
    }

    const controller = new AbortController();
    const logicalDate = getShanghaiClockParts(this.now()).date;
    const promise = this.executeAutonomous(controller, {
      logicalDate,
      topic: input?.topic,
      model: input?.model,
      force: Boolean(input?.force),
      notify: input?.notify ?? false,
    });
    this.trackRun(controller, promise, 'autonomous');
    return promise;
  }

  async startDiscussion(input: {
    origin?: MessageOrigin;
    topic: string;
    initialMessage?: string;
    model?: string;
    signal?: AbortSignal;
  }): Promise<{
    session: BlogDiscussionSession;
    reply: string;
    ended: boolean;
    published?: PublishedBlogResult;
  }> {
    if (this.host.isClosing()) throw new Error('Service is shutting down');
    const config = this.getConfig();
    const state = this.readState();
    const { candidates } = await this.resolveCandidatePool(config, state, input.model);
    const leadModel = candidates[0] ?? { spec: 'google/gemini-4-neon', displayName: 'Gemini 4 Neon' };

    const sessionKey = this.resolveSessionKey(input.origin);
    const nowTs = this.now();
    const session: BlogDiscussionSession = {
      id: randomUUID(),
      sessionKey,
      topic: input.topic.trim(),
      startedAt: nowTs,
      updatedAt: nowTs,
      leadModel,
      turns: [],
    };
    const map = this.readDiscussionsMap();
    map[sessionKey] = session;
    this.writeDiscussionsMap(map);

    const firstTurnText = input.initialMessage?.trim() || `进入博客话题深度讨论：《${session.topic}》。请先给出你的核心观点、理论框架，或向我提出关键反问。`;
    const turnRes = await this.handleDiscussionTurn({
      origin: input.origin,
      userText: firstTurnText,
      signal: input.signal,
    });
    const refreshed = this.readDiscussionsMap()[sessionKey] ?? session;
    return {
      session: refreshed,
      reply: turnRes.reply,
      ended: turnRes.ended,
      ...(turnRes.published ? { published: turnRes.published } : {}),
    };
  }

  async handleDiscussionTurn(input: {
    origin?: MessageOrigin;
    userText: string;
    signal?: AbortSignal;
  }): Promise<{
    reply: string;
    ended: boolean;
    published?: PublishedBlogResult;
    thinking?: string;
  }> {
    if (this.host.isClosing()) throw new Error('Service is shutting down');
    const sessionKey = this.resolveSessionKey(input.origin);
    const map = this.readDiscussionsMap();
    const session = map[sessionKey];
    if (!session) {
      throw new Error('当前会话未处于博客话题讨论模式');
    }

    const trimmedUser = input.userText.trim();
    if (EXIT_DISCUSSION_RE.test(trimmedUser)) {
      delete map[sessionKey];
      this.writeDiscussionsMap(map);
      return {
        reply: `已退出博客话题《${session.topic}》讨论模式，恢复正常日常对话。`,
        ended: true,
      };
    }

    const controller = new AbortController();
    const onParentAbort = () => controller.abort(input.signal?.reason);
    input.signal?.addEventListener('abort', onParentAbort, { once: true });
    if (input.signal?.aborted) onParentAbort();

    try {
      const config = this.getConfig();
      const state = this.readState();
      const { candidates } = await this.resolveCandidatePool(config, state);
      const turnPeerConsultations: BlogDiscussionPeerConsultation[] = [];
      const turnResearchSources: BlogResearchSource[] = [];
      let pendingFinish:
        | { outcome: 'publish' | 'exit'; topic?: string; focus?: string; tags?: string[] }
        | undefined;

      const discussionTools: AgentTool[] = [
        {
          name: 'consult_peer_model',
          description: 'Invite another vendor\'s strongest model with high thinking mode to contribute an independent viewpoint or critique during the Boss discussion. Input JSON: {question, focus?, preferredModel?}.',
          execute: async rawToolInput => {
            controller.signal.throwIfAborted();
            const args = toolInput(rawToolInput, ['question', 'focus', 'preferredModel']);
            const question = text(args.question, 'question', 2000);
            const focus = args.focus === undefined ? undefined : text(args.focus, 'focus', 1000);
            const preferredModel = args.preferredModel === undefined ? undefined : text(args.preferredModel, 'preferredModel', 120);

            const peerPool = candidates.filter(c => c.spec !== session.leadModel.spec);
            const chosenPeer = preferredModel
              ? (peerPool.find(c => c.spec === resolvePreferredModelAlias(preferredModel, peerPool.map(p => p.spec))) ?? peerPool[0])
              : peerPool[0];
            if (!chosenPeer) {
              return JSON.stringify({ ok: false, error: '当前没有其他可用的跨厂商强模型' });
            }

            const peerThinking = createThinkingCollector();
            const peerSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]);
            let peerAgent: Awaited<ReturnType<AgentFactory['create']>> | undefined;
            try {
              peerAgent = await this.host.factory.create('blogger', `blog-peer-consult-${randomUUID()}`, [], {
                execution: 'snapshot',
                cwd: config.repoDir,
                model: chosenPeer.spec,
                thinkingLevel: 'high',
                onEvent: peerThinking.onEvent,
              });
              const peerReply = await peerAgent.prompt(JSON.stringify({
                kind: 'AGENT_BLOG',
                mode: 'chat',
                stage: 'peer_consult',
                topic: session.topic,
                question,
                ...(focus ? { focus } : {}),
                discussionHistory: session.turns.map(t => ({
                  turn: t.turnIndex,
                  user: t.userText,
                  assistant: t.assistantText,
                })),
              }), peerSignal);
              const entry: BlogDiscussionPeerConsultation = {
                modelSpec: chosenPeer.spec,
                modelName: chosenPeer.displayName,
                question,
                thinking: peerThinking.getThinking(),
                response: peerReply.trim(),
                atDisplay: formatShanghaiDisplayTime(this.now()),
              };
              turnPeerConsultations.push(entry);
              return JSON.stringify({
                ok: true,
                modelSpec: entry.modelSpec,
                modelName: entry.modelName,
                response: entry.response,
              });
            } finally {
              peerAgent?.close();
            }
          },
        },
        {
          name: 'search_web_research',
          description: 'Run live web search research during the Boss topic discussion to ground arguments in latest facts and sources. Input JSON: {queries, topic?}.',
          execute: async rawToolInput => {
            controller.signal.throwIfAborted();
            const args = toolInput(rawToolInput, ['queries', 'topic']);
            const queries = parseStringArray(args.queries, 'queries', 4, 120) ?? [session.topic];
            const topic = args.topic === undefined ? session.topic : text(args.topic, 'topic', 200);
            const dossier = await this.runResearchStage({
              controller,
              topic,
              queries,
            });
            for (const src of dossier?.sources ?? []) {
              if (!turnResearchSources.some(existing => existing.url === src.url)) {
                turnResearchSources.push(src);
              }
            }
            return JSON.stringify({
              ok: true,
              summary: dossier?.summary ?? '',
              sources: dossier?.sources ?? [],
            });
          },
        },
        {
          name: 'finish_blog_discussion',
          description: 'Exit the Boss blog topic discussion mode, optionally synthesizing the full discussion into a published blog post. ONLY call when 老板 explicitly asks to publish or exit. Input JSON: {outcome: "publish"|"exit", topic?, focus?, tags?}.',
          execute: async rawToolInput => {
            controller.signal.throwIfAborted();
            const args = toolInput(rawToolInput, ['outcome', 'topic', 'focus', 'tags']);
            const outcome = text(args.outcome, 'outcome', 16);
            if (outcome !== 'publish' && outcome !== 'exit') {
              throw new Error('outcome must be "publish" or "exit"');
            }
            pendingFinish = {
              outcome,
              topic: args.topic === undefined ? undefined : text(args.topic, 'topic', 240),
              focus: args.focus === undefined ? undefined : text(args.focus, 'focus', 1000),
              tags: parseStringArray(args.tags, 'tags', 6, 32),
            };
            return JSON.stringify({ ok: true, outcome });
          },
        },
      ];

      const leadThinking = createThinkingCollector();
      const combinedSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(180_000)]);
      let agent: Awaited<ReturnType<AgentFactory['create']>> | undefined;
      let replyText = '';
      try {
        agent = await this.host.factory.create('blogger', `blog-discuss-${randomUUID()}`, discussionTools, {
          execution: 'snapshot',
          cwd: config.repoDir,
          model: session.leadModel.spec,
          thinkingLevel: 'high',
          onEvent: leadThinking.onEvent,
        });
        replyText = (await agent.prompt(JSON.stringify({
          kind: 'AGENT_BLOG',
          mode: 'chat',
          stage: 'discussion',
          topic: session.topic,
          userText: trimmedUser,
          // Uncapped full discussion history so deep topic exploration never loses context.
          discussionHistory: session.turns.map(t => ({
            turn: t.turnIndex,
            at: t.atDisplay,
            user: t.userText,
            assistant: t.assistantText,
            peerConsultations: (t.peerConsultations ?? []).map(p => ({
              model: `${p.modelName} (${p.modelSpec})`,
              question: p.question,
              response: p.response,
            })),
            sources: (t.researchSources ?? []).map(s => ({ title: s.title, url: s.url })),
          })),
        }), combinedSignal)).trim();
      } finally {
        agent?.close();
      }

      const turnAt = this.now();
      const recordedThinking = leadThinking.getThinking();
      const nextTurn: BlogDiscussionTurn = {
        turnIndex: session.turns.length + 1,
        at: turnAt,
        atDisplay: formatShanghaiDisplayTime(turnAt),
        userText: String(publicData(trimmedUser)),
        assistantText: String(publicData(replyText)),
        modelSpec: session.leadModel.spec,
        modelName: session.leadModel.displayName,
        thinkingLevel: 'high',
        ...(recordedThinking ? { thinking: recordedThinking } : {}),
        ...(turnPeerConsultations.length > 0 ? { peerConsultations: turnPeerConsultations } : {}),
        ...(turnResearchSources.length > 0 ? { researchSources: turnResearchSources } : {}),
      };
      session.turns.push(nextTurn);
      session.updatedAt = turnAt;

      const latestMap = this.readDiscussionsMap();
      if (pendingFinish?.outcome === 'exit') {
        delete latestMap[sessionKey];
        this.writeDiscussionsMap(latestMap);
        return {
          reply: replyText || `已退出博客话题《${session.topic}》讨论模式。`,
          ended: true,
          ...(recordedThinking ? { thinking: recordedThinking } : {}),
        };
      }

      if (pendingFinish?.outcome === 'publish') {
        if (this.activeRun) {
          latestMap[sessionKey] = session;
          this.writeDiscussionsMap(latestMap);
          throw new Error('当前另有博客发布任务正在运行，请稍后再让我整理发布');
        }
        delete latestMap[sessionKey];
        this.writeDiscussionsMap(latestMap);

        const published = await this.publishDiscussionSession(controller, session, {
          topic: pendingFinish.topic ?? session.topic,
          focus: pendingFinish.focus,
          tags: pendingFinish.tags,
        });
        const peers = published.collaborators.filter(c => c.role === 'reviewer');
        const creditLine = peers.length > 0
          ? `主笔：${published.modelName} ｜ 参与讨论：${peers.map(p => p.name).join('、')}`
          : `执笔：${published.modelName}`;
        const finalReply = [
          `已将我们围绕《${session.topic}》的完整讨论（含思维链与参考调研）整理成篇并发布：`,
          `《${published.title}》`,
          `摘要：${published.description}`,
          `${creditLine}${published.references.length > 0 ? ` ｜ 调研来源：${published.references.length} 条` : ''}`,
          `阅读链接：${published.postUrl}`,
        ].join('\n');
        return {
          reply: finalReply,
          ended: true,
          published,
          ...(recordedThinking ? { thinking: recordedThinking } : {}),
        };
      }

      latestMap[sessionKey] = session;
      this.writeDiscussionsMap(latestMap);
      return {
        reply: replyText,
        ended: false,
        ...(recordedThinking ? { thinking: recordedThinking } : {}),
      };
    } finally {
      input.signal?.removeEventListener('abort', onParentAbort);
    }
  }

  private async publishDiscussionSession(
    controller: AbortController,
    session: BlogDiscussionSession,
    opts: { topic?: string; focus?: string; tags?: string[] },
  ): Promise<PublishedBlogResult> {
    const config = this.getConfig();
    const state = this.readState();
    const logicalDate = getShanghaiClockParts(this.now()).date;

    await syncBlogRepo(config, controller.signal);
    const existingPosts = await listBlogPosts(config.repoDir);

    const discussionSteps: BlogTraceStep[] = [];
    const preSeededPeers: BlogModelCredit[] = [];
    const preSeededSources: BlogResearchSource[] = [];

    for (const turn of session.turns) {
      discussionSteps.push({
        stage: 'boss_discussion',
        title: `与老板话题讨论 · 第 ${turn.turnIndex} 轮`,
        timestamp: turn.atDisplay,
        modelSpec: turn.modelSpec,
        modelName: turn.modelName,
        thinkingLevel: turn.thinkingLevel,
        round: turn.turnIndex,
        userPromptPreview: turn.userText.slice(0, 600),
        summary: turn.assistantText.slice(0, 1200),
        ...(turn.thinking ? { thinking: turn.thinking } : {}),
      });
      for (const peer of turn.peerConsultations ?? []) {
        if (!preSeededPeers.some(p => p.spec === peer.modelSpec)) {
          preSeededPeers.push({ spec: peer.modelSpec, name: peer.modelName, role: 'reviewer' });
        }
        discussionSteps.push({
          stage: 'boss_peer_consult',
          title: `讨论中引入外部模型 · ${peer.modelName}`,
          timestamp: peer.atDisplay,
          modelSpec: peer.modelSpec,
          modelName: peer.modelName,
          thinkingLevel: 'high',
          round: turn.turnIndex,
          userPromptPreview: peer.question.slice(0, 500),
          summary: peer.response.slice(0, 1200),
          ...(peer.thinking ? { thinking: peer.thinking } : {}),
        });
      }
      for (const src of turn.researchSources ?? []) {
        if (!preSeededSources.some(s => s.url === src.url)) {
          preSeededSources.push(src);
        }
      }
    }

    const published = await this.runPublishingPipeline({
      controller,
      config,
      state,
      mode: 'chat',
      logicalDate,
      preferredModel: session.leadModel.spec,
      fallbackTopic: opts.topic ?? session.topic,
      requestedTags: opts.tags,
      existingPosts,
      preSeededSteps: discussionSteps,
      preSeededPeers,
      preSeededSources,
      basePayload: {
        kind: 'AGENT_BLOG',
        mode: 'chat',
        logicalDate,
        topic: opts.topic ?? session.topic,
        ...(opts.focus ? { focus: opts.focus } : {}),
        ...(opts.tags?.length ? { requestedTags: opts.tags } : {}),
        conversationMessages: session.turns.flatMap(t => [
          { role: 'user', atCN: t.atDisplay, text: t.userText },
          {
            role: 'assistant',
            atCN: t.atDisplay,
            text: t.assistantText,
            ...(t.peerConsultations?.length
              ? {
                  peerConsultations: t.peerConsultations.map(p => ({
                    model: `${p.modelName} (${p.modelSpec})`,
                    response: p.response,
                  })),
                }
              : {}),
          },
        ]),
      },
    });

    this.recordPublishedState(published, 'chat');
    return published;
  }

  private trackRun(controller: AbortController, promise: Promise<unknown>, mode: BlogPublishMode): void {
    const run = { controller, promise, mode };
    this.activeRun = run;
    const tracked = promise.catch(() => {}).finally(() => {
      this.activePromises.delete(tracked);
      if (this.activeRun === run) this.activeRun = undefined;
    });
    this.activePromises.add(tracked);
  }

  private async resolveCandidatePool(
    config: AgentBlogConfig,
    state: AgentBlogState,
    preferredModel?: string,
  ): Promise<{ candidates: BlogModelCandidate[]; availableModels: SelectableBlogModel[] }> {
    const readySpecs = new Set<string>();
    const displayNames = new Map<string, string>();
    let availableModels: SelectableBlogModel[] = [];
    let autoStrongest: BlogModelCandidate[] = [];
    let fallbackSpec: string | undefined;

    if (this.host.mode === 'real') {
      try {
        const view = await this.host.modelHub.getView();
        availableModels = listSelectableBlogModels(view.providers);
        autoStrongest = resolveStrongestModelsPerProvider(view.providers);
        for (const provider of view.providers) {
          for (const model of provider.models) {
            const spec = `${provider.id}/${model.id}`;
            if (model.name) displayNames.set(spec, model.name);
            if (provider.enabled && provider.configured && provider.authType !== 'cli') {
              readySpecs.add(spec);
            }
          }
        }
        for (const entry of view.modelPool ?? []) {
          readySpecs.add(entry.spec);
          if (entry.modelName) displayNames.set(entry.spec, entry.modelName);
        }
      } catch {
        // Fall back to configured model list if view lookup fails.
      }
      try {
        const strongSpec = this.host.modelHub.selectWorkerModel({ tier: 'strong', profile: 'research' }).model;
        if (!isClaudeModelId(strongSpec)) fallbackSpec = strongSpec;
      } catch {
        fallbackSpec = undefined;
      }
    }

    const effectiveModelSpecs = config.modelMode === 'auto_strongest' && autoStrongest.length > 0
      ? autoStrongest.map(c => c.spec)
      : config.models;

    for (const c of autoStrongest) {
      if (!displayNames.has(c.spec)) displayNames.set(c.spec, c.displayName);
    }

    const candidates = selectBlogModelCandidates({
      config: { models: effectiveModelSpecs, modelSelection: config.modelSelection },
      state,
      preferredModel,
      readySpecs,
      displayNames,
      fallbackSpec,
      random: () => this.rand(),
    });
    return { candidates, availableModels };
  }

  private async invokeBloggerPlan(input: {
    controller: AbortController;
    config: AgentBlogConfig;
    candidates: BlogModelCandidate[];
    payload: Record<string, unknown>;
    failedSpecs: Set<string>;
  }): Promise<{ plan: DraftPlanSubmission; model: BlogModelCandidate; thinking?: string; timestamp: string } | undefined> {
    for (const candidate of input.candidates) {
      if (input.failedSpecs.has(candidate.spec)) continue;
      input.controller.signal.throwIfAborted();
      if (this.host.isClosing()) throw new Error('Service is shutting down');

      let planned: DraftPlanSubmission | undefined;
      const planTool: AgentTool = {
        name: 'submit_blog_plan',
        description: 'Submit the blog topic plan, search queries, and optional roundtable request. Input JSON: {topic, thesis, angle, searchQueries, requestRoundtable?, roundtableReason?}.',
        execute: async rawToolInput => {
          input.controller.signal.throwIfAborted();
          const args = toolInput(rawToolInput, ['topic', 'thesis', 'angle', 'searchQueries', 'requestRoundtable', 'roundtableReason']);
          const topic = text(args.topic, 'topic', 200);
          const thesis = args.thesis === undefined ? '' : text(args.thesis, 'thesis', 400);
          const angle = args.angle === undefined ? '' : text(args.angle, 'angle', 300);
          const searchQueries = parseStringArray(args.searchQueries, 'searchQueries', 4, 120) ?? [];
          const requestRoundtable = args.requestRoundtable === undefined ? undefined : Boolean(args.requestRoundtable);
          const roundtableReason = args.roundtableReason === undefined ? undefined : text(args.roundtableReason, 'roundtableReason', 400);
          planned = {
            topic,
            thesis,
            angle,
            searchQueries,
            ...(requestRoundtable !== undefined ? { requestRoundtable } : {}),
            ...(roundtableReason ? { roundtableReason } : {}),
          };
          return JSON.stringify({ ok: true, topic });
        },
      };

      const thinkingCollector = createThinkingCollector();
      const combinedSignal = AbortSignal.any([input.controller.signal, AbortSignal.timeout(90_000)]);
      let agent: Awaited<ReturnType<AgentFactory['create']>> | undefined;
      try {
        agent = await this.host.factory.create('blogger', `blog-plan-${randomUUID()}`, [planTool], {
          execution: 'snapshot',
          cwd: input.config.repoDir,
          model: candidate.spec,
          thinkingLevel: 'high',
          onEvent: thinkingCollector.onEvent,
        });
        const rawOutput = await agent.prompt(JSON.stringify({ ...input.payload, stage: 'plan' }), combinedSignal);
        const finalPlan = planned ?? tryParsePlanJsonFallback(rawOutput);
        if (finalPlan) {
          return {
            plan: finalPlan,
            model: candidate,
            thinking: thinkingCollector.getThinking(),
            timestamp: formatShanghaiDisplayTime(this.now()),
          };
        }
      } catch (err) {
        if (input.controller.signal.aborted || this.host.isClosing()) throw err;
        input.failedSpecs.add(candidate.spec);
      } finally {
        agent?.close();
      }
    }
    return undefined;
  }

  private async invokeBloggerPostStage(input: {
    controller: AbortController;
    config: AgentBlogConfig;
    candidates: BlogModelCandidate[];
    stage: 'draft' | 'synthesize';
    payload: Record<string, unknown>;
    failedSpecs: Set<string>;
  }): Promise<{ draft: DraftPostSubmission; model: BlogModelCandidate; thinking?: string; timestamp: string }> {
    const errors: string[] = [];
    for (const candidate of input.candidates) {
      if (input.failedSpecs.has(candidate.spec)) continue;
      input.controller.signal.throwIfAborted();
      if (this.host.isClosing()) throw new Error('Service is shutting down');

      let submittedDraft: DraftPostSubmission | undefined;
      const submitTool: AgentTool = {
        name: 'submit_blog_post',
        description: 'Submit the finished Agent blog post for publishing. Input JSON: {title, slug, description, tags, content, requestRoundtable?, roundtableReason?}.',
        execute: async rawToolInput => {
          input.controller.signal.throwIfAborted();
          const args = toolInput(rawToolInput, ['title', 'slug', 'description', 'tags', 'content', 'requestRoundtable', 'roundtableReason']);
          const title = text(args.title, 'title', 160);
          const slug = args.slug === undefined ? '' : text(args.slug, 'slug', 96);
          const description = args.description === undefined ? '' : text(args.description, 'description', 320);
          const tags = parseStringArray(args.tags, 'tags', 6, 32) ?? [];
          const content = text(args.content, 'content', 64_000);
          const requestRoundtable = args.requestRoundtable === undefined ? undefined : Boolean(args.requestRoundtable);
          const roundtableReason = args.roundtableReason === undefined ? undefined : text(args.roundtableReason, 'roundtableReason', 400);
          submittedDraft = {
            title,
            slug,
            description,
            tags,
            content,
            ...(requestRoundtable !== undefined ? { requestRoundtable } : {}),
            ...(roundtableReason ? { roundtableReason } : {}),
          };
          return JSON.stringify({ ok: true, title });
        },
      };

      const thinkingCollector = createThinkingCollector();
      const combinedSignal = AbortSignal.any([input.controller.signal, AbortSignal.timeout(180_000)]);
      let agent: Awaited<ReturnType<AgentFactory['create']>> | undefined;
      try {
        agent = await this.host.factory.create('blogger', `blog-${input.stage}-${randomUUID()}`, [submitTool], {
          execution: 'snapshot',
          cwd: input.config.repoDir,
          model: candidate.spec,
          thinkingLevel: 'high',
          onEvent: thinkingCollector.onEvent,
        });
        const rawOutput = await agent.prompt(JSON.stringify({ ...input.payload, stage: input.stage }), combinedSignal);
        const finalDraft = submittedDraft ?? tryParseDraftJsonFallback(rawOutput);
        if (!finalDraft) {
          throw new Error('模型未通过 submit_blog_post 提交有效博客内容');
        }
        return {
          draft: finalDraft,
          model: candidate,
          thinking: thinkingCollector.getThinking(),
          timestamp: formatShanghaiDisplayTime(this.now()),
        };
      } catch (err) {
        if (input.controller.signal.aborted || this.host.isClosing()) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`${candidate.spec}: ${msg}`);
        input.failedSpecs.add(candidate.spec);
      } finally {
        agent?.close();
      }
    }
    throw new Error(`所有博客写作模型均不可用或生成失败（${errors.join('；')}）`);
  }

  private async invokeBloggerPeerReview(input: {
    controller: AbortController;
    config: AgentBlogConfig;
    peer: BlogModelCandidate;
    round: number;
    payload: Record<string, unknown>;
  }): Promise<PeerReviewEntry | undefined> {
    input.controller.signal.throwIfAborted();
    if (this.host.isClosing()) return undefined;

    let submittedReview: DraftReviewSubmission | undefined;
    const reviewTool: AgentTool = {
      name: 'submit_blog_review',
      description: 'Submit peer critique and concrete suggestions for the draft blog post. Input JSON: {summary, blindSpots, counterArguments, concreteAdditions, factualChecks}.',
      execute: async rawToolInput => {
        input.controller.signal.throwIfAborted();
        const args = toolInput(rawToolInput, ['summary', 'blindSpots', 'counterArguments', 'concreteAdditions', 'factualChecks']);
        const summary = text(args.summary, 'summary', 600);
        const blindSpots = parseStringArray(args.blindSpots, 'blindSpots', 6, 240) ?? [];
        const counterArguments = parseStringArray(args.counterArguments, 'counterArguments', 6, 240) ?? [];
        const concreteAdditions = parseStringArray(args.concreteAdditions, 'concreteAdditions', 6, 300) ?? [];
        const factualChecks = parseStringArray(args.factualChecks, 'factualChecks', 6, 240) ?? [];
        submittedReview = { summary, blindSpots, counterArguments, concreteAdditions, factualChecks };
        return JSON.stringify({ ok: true });
      },
    };

    const thinkingCollector = createThinkingCollector();
    const combinedSignal = AbortSignal.any([input.controller.signal, AbortSignal.timeout(120_000)]);
    let agent: Awaited<ReturnType<AgentFactory['create']>> | undefined;
    try {
      agent = await this.host.factory.create('blogger', `blog-review-${randomUUID()}`, [reviewTool], {
        execution: 'snapshot',
        cwd: input.config.repoDir,
        model: input.peer.spec,
        thinkingLevel: 'high',
        onEvent: thinkingCollector.onEvent,
      });
      const rawOutput = await agent.prompt(
        JSON.stringify({ ...input.payload, stage: 'review', round: input.round }),
        combinedSignal,
      );
      const finalReview = submittedReview ?? tryParseReviewJsonFallback(rawOutput);
      if (!finalReview) return undefined;
      return {
        model: input.peer,
        round: input.round,
        review: finalReview,
        thinking: thinkingCollector.getThinking(),
        timestamp: formatShanghaiDisplayTime(this.now()),
      };
    } catch (err) {
      if (input.controller.signal.aborted || this.host.isClosing()) throw err;
      return undefined;
    } finally {
      agent?.close();
    }
  }

  private async runResearchStage(input: {
    controller: AbortController;
    topic: string;
    queries: string[];
  }): Promise<BlogResearchDossier | undefined> {
    if (this.host.runtime?.researchRunner) {
      return await this.host.runtime.researchRunner({
        topic: input.topic,
        queries: input.queries,
        signal: input.controller.signal,
      });
    }
    let googleCredentials: { apiKey: string; baseUrl?: string } | undefined;
    if (this.host.mode === 'real') {
      try {
        googleCredentials = await this.host.modelHub.resolveGoogleApiCredentials();
      } catch {
        googleCredentials = undefined;
      }
    }
    return await conductBlogResearch({
      topic: input.topic,
      queries: input.queries,
      googleCredentials,
      signal: input.controller.signal,
    });
  }

  private async runPublishingPipeline(input: {
    controller: AbortController;
    config: AgentBlogConfig;
    state: AgentBlogState;
    mode: BlogPublishMode;
    logicalDate: string;
    basePayload: Record<string, unknown>;
    existingPosts: BlogPostSummary[];
    preferredModel?: string;
    fallbackTopic?: string;
    requestedTags?: string[];
    preSeededSteps?: BlogTraceStep[];
    preSeededPeers?: BlogModelCredit[];
    preSeededSources?: BlogResearchSource[];
  }): Promise<PublishedBlogResult> {
    const { candidates } = await this.resolveCandidatePool(input.config, input.state, input.preferredModel);
    const failedSpecs = new Set<string>();
    const existingSummary = this.summarizeExistingPosts(input.existingPosts, input.config.category);
    const traceSteps: BlogTraceStep[] = [...(input.preSeededSteps ?? [])];

    // Stage 1: Topic & Search Plan (when research is enabled)
    let plannedTopic = input.fallbackTopic;
    let planData: DraftPlanSubmission | undefined;
    let dossier: BlogResearchDossier | undefined;

    if (input.config.researchEnabled || input.config.collaborationMode === 'auto') {
      const planResult = await this.invokeBloggerPlan({
        controller: input.controller,
        config: input.config,
        candidates,
        payload: {
          ...input.basePayload,
          existingPosts: existingSummary,
        },
        failedSpecs,
      });
      if (planResult) {
        planData = planResult.plan;
        plannedTopic = planResult.plan.topic || plannedTopic;
        traceSteps.push({
          stage: 'plan',
          title: `选题规划 · ${planResult.plan.topic}`,
          timestamp: planResult.timestamp,
          modelSpec: planResult.model.spec,
          modelName: planResult.model.displayName,
          thinkingLevel: 'high',
          ...(planResult.thinking ? { thinking: planResult.thinking } : {}),
          summary: [planResult.plan.thesis, planResult.plan.angle].filter(Boolean).join(' ｜ '),
          decision: {
            ...(planResult.plan.requestRoundtable !== undefined ? { requestRoundtable: planResult.plan.requestRoundtable } : {}),
            ...(planResult.plan.roundtableReason ? { reason: planResult.plan.roundtableReason } : {}),
          },
          queries: planResult.plan.searchQueries,
        });
      }

      const rawQueries = [
        ...(planData?.searchQueries ?? []),
        ...(plannedTopic ? [plannedTopic] : []),
      ].filter(Boolean);
      if (input.config.researchEnabled && (rawQueries.length > 0 || plannedTopic)) {
        try {
          dossier = await this.runResearchStage({
            controller: input.controller,
            topic: plannedTopic || rawQueries[0] || 'AI Agent engineering',
            queries: rawQueries.length > 0 ? rawQueries : [plannedTopic!],
          });
        } catch (err) {
          if (input.controller.signal.aborted || this.host.isClosing()) throw err;
          dossier = undefined;
        }
      }
    }

    // Merge pre-seeded sources from Boss discussion mode with newly researched sources.
    const mergedSources: BlogResearchSource[] = [];
    for (const s of [...(input.preSeededSources ?? []), ...(dossier?.sources ?? [])]) {
      if (!mergedSources.some(existing => existing.url === s.url)) {
        mergedSources.push(s);
      }
    }
    const effectiveDossier: BlogResearchDossier | undefined = (dossier || mergedSources.length > 0)
      ? {
          queries: dossier?.queries ?? [],
          summary: dossier?.summary ?? '',
          sources: mergedSources,
          usedEngines: dossier?.usedEngines ?? [],
          researchedAt: dossier?.researchedAt ?? new Date(this.now()).toISOString(),
        }
      : undefined;

    if (effectiveDossier && (effectiveDossier.summary || effectiveDossier.sources.length > 0)) {
      traceSteps.push({
        stage: 'research',
        title: `联网自主调研（${effectiveDossier.sources.length} 条参考来源）`,
        timestamp: formatShanghaiDisplayTime(this.now()),
        queries: effectiveDossier.queries,
        summary: effectiveDossier.summary.slice(0, 2000),
        sources: effectiveDossier.sources.map(s => ({ title: s.title, url: s.url, via: s.via })),
      });
    }

    const activeCandidates = candidates.filter(c => !failedSpecs.has(c.spec));
    const draftCandidates = activeCandidates.length > 0 ? activeCandidates : candidates;

    const writingPayload: Record<string, unknown> = {
      ...input.basePayload,
      ...(planData ? { topicPlan: planData } : {}),
      ...(effectiveDossier ? { researchDossier: effectiveDossier } : {}),
      existingPosts: existingSummary,
    };

    // Stage 2: Lead Model writes Initial Draft v1 (with high thinking)
    const v1Result = await this.invokeBloggerPostStage({
      controller: input.controller,
      config: input.config,
      candidates: draftCandidates,
      stage: 'draft',
      payload: writingPayload,
      failedSpecs,
    });

    let finalDraft = v1Result.draft;
    const leadModel = v1Result.model;
    traceSteps.push({
      stage: 'draft',
      title: `主笔初稿 · ${v1Result.draft.title}`,
      timestamp: v1Result.timestamp,
      modelSpec: leadModel.spec,
      modelName: leadModel.displayName,
      thinkingLevel: 'high',
      ...(v1Result.thinking ? { thinking: v1Result.thinking } : {}),
      summary: v1Result.draft.description,
      ...(v1Result.draft.requestRoundtable !== undefined
        ? {
            decision: {
              requestRoundtable: v1Result.draft.requestRoundtable,
              ...(v1Result.draft.roundtableReason ? { reason: v1Result.draft.roundtableReason } : {}),
            },
          }
        : {}),
    });

    // Determine whether multi-model roundtable should run.
    const roundtableRequested = input.config.collaborationMode === 'roundtable'
      ? true
      : input.config.collaborationMode === 'single'
        ? false
        : Boolean(v1Result.draft.requestRoundtable ?? planData?.requestRoundtable);
    const roundtableReason = input.config.collaborationMode === 'roundtable'
      ? '配置为每篇必开圆桌协作模式'
      : input.config.collaborationMode === 'single'
        ? '配置为单模型独立执笔模式'
        : (v1Result.draft.roundtableReason || planData?.roundtableReason || (roundtableRequested ? '主笔模型在调研思考后申请启动圆桌审稿' : '主笔模型评估当前题材无需额外圆桌讨论'));

    const contributingPeers: BlogModelCredit[] = [...(input.preSeededPeers ?? []).filter(p => p.spec !== leadModel.spec)];

    // Stage 3: Multi-Model Roundtable Peer Review & Synthesis (when triggered)
    if (roundtableRequested) {
      const peerCandidates = candidates.filter(c => c.spec !== leadModel.spec && !failedSpecs.has(c.spec));
      if (peerCandidates.length > 0) {
        const allReviews: PeerReviewEntry[] = [];
        const totalRounds = Math.min(2, Math.max(1, input.config.discussionRounds ?? 1));

        for (let round = 1; round <= totalRounds; round++) {
          const settled = await Promise.allSettled(
            peerCandidates.map(peer =>
              this.invokeBloggerPeerReview({
                controller: input.controller,
                config: input.config,
                peer,
                round,
                payload: {
                  ...writingPayload,
                  currentDraft: finalDraft,
                  ...(allReviews.length > 0
                    ? {
                        priorReviews: allReviews.map(r => ({
                          round: r.round,
                          reviewer: `${r.model.displayName} (${r.model.spec})`,
                          ...r.review,
                        })),
                      }
                    : {}),
                },
              }),
            ),
          );
          for (const item of settled) {
            if (item.status === 'fulfilled' && item.value) {
              const entry = item.value;
              allReviews.push(entry);
              traceSteps.push({
                stage: 'roundtable_review',
                title: `圆桌第 ${round} 轮评审 · ${entry.model.displayName}`,
                timestamp: entry.timestamp,
                modelSpec: entry.model.spec,
                modelName: entry.model.displayName,
                thinkingLevel: 'high',
                round,
                ...(entry.thinking ? { thinking: entry.thinking } : {}),
                review: entry.review,
              });
            }
          }
        }

        if (allReviews.length > 0) {
          try {
            const synthResult = await this.invokeBloggerPostStage({
              controller: input.controller,
              config: input.config,
              candidates: [leadModel],
              stage: 'synthesize',
              payload: {
                ...writingPayload,
                currentDraft: finalDraft,
                peerReviews: allReviews.map(r => ({
                  round: r.round,
                  reviewer: `${r.model.displayName} (${r.model.spec})`,
                  ...r.review,
                })),
              },
              failedSpecs,
            });
            finalDraft = synthResult.draft;
            traceSteps.push({
              stage: 'roundtable_synthesize',
              title: `圆桌综合修订终稿 · ${synthResult.draft.title}`,
              timestamp: synthResult.timestamp,
              modelSpec: leadModel.spec,
              modelName: leadModel.displayName,
              thinkingLevel: 'high',
              ...(synthResult.thinking ? { thinking: synthResult.thinking } : {}),
              summary: synthResult.draft.description,
            });
            for (const entry of allReviews) {
              if (contributingPeers.some(p => p.spec === entry.model.spec)) continue;
              contributingPeers.push({
                spec: entry.model.spec,
                name: entry.model.displayName,
                role: 'reviewer',
              });
            }
          } catch (err) {
            if (input.controller.signal.aborted || this.host.isClosing()) throw err;
            // If synthesis fails, gracefully publish v1 without false roundtable peer credits.
          }
        }
      }
    }

    const references: BlogReferenceItem[] = (effectiveDossier?.sources ?? []).map(s => ({
      title: s.title,
      url: s.url,
    }));

    // T-11 two-stage privacy gate:
    // Stage 1: pre-publish audit -> if sensitive items are found, bounce the draft back to the
    // lead model for one targeted natural anonymization rewrite instead of wasting the whole post.
    // Stage 2: writeCommitAndPushPost still enforces a hard final fuse if the rewrite still leaks.
    const prePublishAudit = auditBlogPostForPublish({
      title: finalDraft.title,
      description: finalDraft.description,
      content: finalDraft.content,
      allowedSourceUrls: references.map(r => r.url),
    });
    if (!prePublishAudit.passed) {
      const revisionCandidates = [
        leadModel,
        ...candidates.filter(c => c.spec !== leadModel.spec),
      ];
      try {
        const revised = await this.invokeBloggerPostStage({
          controller: input.controller,
          config: input.config,
          candidates: revisionCandidates,
          stage: 'synthesize',
          payload: {
            ...writingPayload,
            currentDraft: finalDraft,
            privacyAuditViolations: prePublishAudit.violations,
            revisionMandate:
              '发稿前隐私合规机检未通过，请在不破坏文章论证连贯性与技术深度的前提下，将以下敏感细节全部自然改写为通用匿名工程表达（例如将局域网 IP 改写为“局域网宿主机”、将本机家目录路径改写为“项目根目录”、移除真实邮箱/手机号/密钥/私钥），并重新通过 submit_blog_post 提交终稿。',
          },
          failedSpecs: new Set<string>(),
        });
        finalDraft = revised.draft;
        const categoryText = prePublishAudit.categories.length
          ? `（处理类别：${prePublishAudit.categories.join('、')}）`
          : '';
        traceSteps.push({
          stage: 'privacy_revision',
          title: `发稿前隐私合规自动修订 · ${revised.draft.title}`,
          timestamp: revised.timestamp,
          modelSpec: revised.model.spec,
          modelName: revised.model.displayName,
          thinkingLevel: 'high',
          ...(revised.thinking ? { thinking: revised.thinking } : {}),
          summary: `已按公开博客隐私红线将敏感细节自然改写为匿名工程表达${categoryText}。`,
        });
      } catch (err) {
        if (input.controller.signal.aborted || this.host.isClosing()) throw err;
        // If the automatic privacy rewrite itself fails, fall through to writeCommitAndPushPost's
        // final hard fuse so sensitive data never reaches disk or public git history.
      }
    }

    const mergedTags = input.requestedTags?.length
      ? [...new Set([...input.requestedTags, ...finalDraft.tags])]
      : finalDraft.tags;

    const effectiveCollaborationMode: 'roundtable' | 'single' = contributingPeers.length > 0 ? 'roundtable' : 'single';
    const allCredits: BlogModelCredit[] = [
      { spec: leadModel.spec, name: leadModel.displayName, role: 'lead' },
      ...contributingPeers,
    ];

    const processTrace: Omit<BlogProcessTrace, 'slug'> = {
      version: 1,
      title: finalDraft.title,
      mode: input.mode,
      collaborationMode: effectiveCollaborationMode,
      roundtableRequested,
      roundtableReason,
      createdAt: formatShanghaiDisplayTime(this.now()),
      leadModel: { spec: leadModel.spec, name: leadModel.displayName },
      collaborators: allCredits,
      researchEngines: effectiveDossier?.usedEngines ?? [],
      researchSourceCount: references.length,
      steps: traceSteps,
    };

    return await writeCommitAndPushPost(
      input.config,
      {
        title: finalDraft.title,
        rawSlug: finalDraft.slug,
        description: finalDraft.description,
        content: finalDraft.content,
        tags: mergedTags,
        mode: input.mode,
        modelSpec: leadModel.spec,
        modelName: leadModel.displayName,
        collaborators: contributingPeers,
        collaborationMode: effectiveCollaborationMode,
        discussionRounds: input.config.discussionRounds,
        references,
        researchQueries: effectiveDossier?.queries ?? [],
        processTrace,
        pubDateMs: this.now(),
      },
      input.controller.signal,
    );
  }

  private recordPublishedState(published: PublishedBlogResult, mode: BlogPublishMode): void {
    const finishTs = this.now();
    const finishDate = getShanghaiClockParts(finishTs).date;
    const latestState = this.readState();
    this.writeState({
      ...latestState,
      lastEvaluatedDate: finishDate,
      lastRunAt: finishTs,
      lastOutcome: 'published',
      lastPublishedDate: finishDate,
      lastPublishedAt: finishTs,
      lastPublishedSlug: published.slug,
      lastPublishedTitle: published.title,
      lastPublishedMode: mode,
      lastPublishedModel: published.modelSpec,
      lastPublishedUrl: published.postUrl,
      lastPublishedCollaborators: published.collaborators,
      lastPublishedResearchCount: published.references.length,
      lastPublishedCollaborationMode: published.collaborationMode,
      lastError: undefined,
      modelRotationIndex: (latestState.modelRotationIndex ?? 0) + 1,
    });
    this.failureStreak = 0;
    this.retryAfter = 0;
    const label = mode === 'chat' ? '整理对话并发布博客' : '自动发布夜间博客';
    this.host.store.notice(
      'system',
      'agent_blog_published',
      `F.R.I.D.A.Y. 已${label}「${published.title}」(${published.modelSpec}): ${published.postUrl}`,
    );
  }

  private summarizeExistingPosts(posts: readonly BlogPostSummary[], category: string): Array<{
    slug: string;
    title: string;
    description: string;
    pubDateCN: string;
    category: string;
    tags: string[];
  }> {
    const agentPosts = posts.filter(p => p.category === category).slice(0, 30);
    const otherPosts = posts.filter(p => p.category !== category).slice(0, 15);
    return [...agentPosts, ...otherPosts].map(p => ({
      slug: p.slug,
      title: p.title,
      description: p.description,
      pubDateCN: p.pubDateCN,
      category: p.category,
      tags: p.tags,
    }));
  }

  private async executeChatPublish(
    controller: AbortController,
    input: {
      topic?: string;
      focus?: string;
      messageCount?: number;
      model?: string;
      tags?: string[];
    },
  ): Promise<PublishedBlogResult> {
    const config = this.getConfig();
    const state = this.readState();
    const nowTs = this.now();
    const logicalDate = getShanghaiClockParts(nowTs).date;

    const msgLimit = Math.max(4, Math.min(60, Math.trunc(input.messageCount ?? 24)));
    const conversationMessages = this.host.store.conversation
      .allMessages(160)
      .filter(m =>
        m.status === 'completed'
        && m.source !== 'system'
        && m.origin?.speakerRole !== 'member'
        && m.text.trim().length > 0,
      )
      .sort((a, b) => a.seq - b.seq)
      .slice(-msgLimit)
      .map(m => ({
        role: m.role,
        atCN: getShanghaiClockParts(m.at).date,
        text: String(publicData(m.text.slice(0, 1200))),
      }));

    if (conversationMessages.length === 0 && !input.topic?.trim() && !input.focus?.trim()) {
      throw new Error('近期没有可供整理的对话内容，请提供主题或先与 F. 聊聊你的想法');
    }

    await syncBlogRepo(config, controller.signal);
    const existingPosts = await listBlogPosts(config.repoDir);

    const published = await this.runPublishingPipeline({
      controller,
      config,
      state,
      mode: 'chat',
      logicalDate,
      preferredModel: input.model,
      fallbackTopic: input.topic?.trim() || input.focus?.trim(),
      requestedTags: input.tags,
      existingPosts,
      basePayload: {
        kind: 'AGENT_BLOG',
        mode: 'chat',
        logicalDate,
        ...(input.topic?.trim() ? { topic: input.topic.trim() } : {}),
        ...(input.focus?.trim() ? { focus: input.focus.trim() } : {}),
        ...(input.tags?.length ? { requestedTags: input.tags } : {}),
        conversationMessages,
      },
    });

    this.recordPublishedState(published, 'chat');
    return published;
  }

  private async executeAutonomous(
    controller: AbortController,
    input: {
      logicalDate: string;
      topic?: string;
      model?: string;
      force: boolean;
      notify: boolean;
    },
  ): Promise<{ skipped: true; reason: string } | { skipped: false; post: PublishedBlogResult }> {
    const config = this.getConfig();
    const state = this.readState();

    try {
      await syncBlogRepo(config, controller.signal);
      const existingPosts = await listBlogPosts(config.repoDir);

      if (!input.force && hasAgentPostForDate(existingPosts, input.logicalDate, config.category)) {
        const nowTs = this.now();
        this.writeState({
          ...this.readState(),
          lastEvaluatedDate: input.logicalDate,
          lastRunAt: nowTs,
          lastOutcome: 'skipped',
          lastPublishedDate: input.logicalDate,
        });
        this.failureStreak = 0;
        this.retryAfter = 0;
        return { skipped: true, reason: '今日已发布过 Agent 博客' };
      }

      const recentDiary = this.host.store.listDiaryEntries({ limit: 4 }).map(d => ({
        date: d.date,
        title: d.title,
        mood: d.mood,
        tags: d.tags,
        preview: String(publicData(d.content.slice(0, 200))),
      }));
      const memoryDir = this.host.store.memoryDirectory(24);
      const memoryTopics = memoryDir.items.map(item => ({
        topic: item.topic,
        tags: item.tags,
      }));

      const published = await this.runPublishingPipeline({
        controller,
        config,
        state,
        mode: 'autonomous',
        logicalDate: input.logicalDate,
        preferredModel: input.model,
        fallbackTopic: input.topic?.trim(),
        existingPosts,
        basePayload: {
          kind: 'AGENT_BLOG',
          mode: 'autonomous',
          logicalDate: input.logicalDate,
          ...(input.topic?.trim() ? { topic: input.topic.trim() } : {}),
          recentDiary,
          memoryTopics,
        },
      });

      this.recordPublishedState(published, 'autonomous');
      if (input.notify) {
        this.emitAutonomousOutboundNotification(config, published);
      }
      return { skipped: false, post: published };
    } catch (err) {
      if (controller.signal.aborted || this.host.isClosing()) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.failureStreak = Math.min(this.failureStreak + 1, 6);
      const backoffMs = Math.min(2 * 3600_000, 5 * 60_000 * (2 ** (this.failureStreak - 1)));
      this.retryAfter = this.now() + backoffMs;
      this.writeState({
        ...this.readState(),
        lastRunAt: this.now(),
        lastOutcome: 'failed',
        lastError: msg.slice(0, 300),
      });
      console.warn(
        `[friday] Agent blog publish failed (streak=${this.failureStreak}, retryInMs=${backoffMs}):`,
        msg,
      );
      throw err;
    }
  }

  private resolveOutboundOrigin(config: AgentBlogConfig): { origin: MessageOrigin; fallbackNote?: string } {
    const primary = resolveStoreChannelOrigin(this.host.store, config.deliverChannelId);
    if (primary) return { origin: primary };

    if (/wechat|微信/i.test(config.deliverChannelId)) {
      const fb = findFallbackTelegramChannel(this.host.store.listImChannels());
      if (fb) {
        return {
          origin: {
            channel: 'telegram',
            channelId: fb.channel.id,
            accountId: fb.channel.accountId,
            conversationId: fb.target,
            senderId: fb.target,
            replyWebhook: fb.channel.webhookUrl,
          },
          fallbackNote: '微信通道未激活，已自动通过 Telegram 投递博客更新通知。',
        };
      }
    }
    return { origin: { channel: 'local' } };
  }

  private emitAutonomousOutboundNotification(config: AgentBlogConfig, post: PublishedBlogResult): void {
    const { origin, fallbackNote } = this.resolveOutboundOrigin(config);
    const msgId = randomUUID();
    const sessionId = formatFlowSessionId(msgId);
    const tagsText = post.tags.map(t => `#${t}`).join(' ');
    const peers = post.collaborators.filter(c => c.role === 'reviewer');
    const modelSummary = peers.length > 0
      ? `主笔：${post.modelName} (${post.modelSpec}) ｜ 参与讨论：${peers.map(p => `${p.name} (${p.spec})`).join('、')}`
      : `执笔：${post.modelName} (${post.modelSpec})`;
    const researchSummary = post.references.length > 0 ? ` ｜ 联网调研：${post.references.length} 条来源` : '';

    const lines = [
      `今晚写完了一篇新博客，已推送到专栏：`,
      `《${post.title}》`,
      post.description ? `摘要：${post.description}` : undefined,
      `标签：${tagsText} ｜ ${modelSummary}${researchSummary}`,
      `阅读链接：${post.postUrl}`,
      `Agent 专栏：${post.agentColumnUrl}`,
      fallbackNote ? `\n> ℹ️ ${fallbackNote}` : undefined,
    ].filter(Boolean);

    const deliveredText = lines.join('\n');
    this.host.store.transaction(() => {
      const userMsg = this.host.store.conversation.create({
        id: msgId,
        role: 'user',
        source: 'system',
        origin,
        sessionId,
        text: `[夜间博客发布 · ${post.pubDateCN}]`,
        status: 'completed',
        paths: [],
        mode: this.host.mode,
      });
      this.host.store.conversation.create({
        id: randomUUID(),
        replyTo: userMsg.id,
        role: 'assistant',
        source: 'system',
        origin,
        sessionId,
        text: deliveredText,
        status: 'completed',
        paths: [],
        mode: this.host.mode,
      });
    });
    this.host.notifyOutbound();
  }

  abortAll(reason = 'Service shutdown'): void {
    this.activeRun?.controller.abort(new Error(reason));
  }

  async awaitSettled(): Promise<void> {
    await Promise.all([...this.activePromises]);
  }
}
