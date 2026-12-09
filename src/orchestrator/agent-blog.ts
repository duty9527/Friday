import { randomUUID } from 'node:crypto';
import type { AgentFactory, AgentTool } from '../agent.js';
import {
  type AgentBlogConfig,
  type BlogPostSummary,
  type BlogPublishMode,
  type PublishedBlogResult,
  getShanghaiClockParts,
  hasAgentPostForDate,
  listBlogPosts,
  loadAgentBlogConfig,
  parseHHMMMinutes,
  saveAgentBlogConfig,
  syncBlogRepo,
  writeCommitAndPushPost,
} from '../blog-repo.js';
import { publicData } from '../conversation.js';
import { findFallbackTelegramChannel } from '../im/types.js';
import type { ModelHub } from '../model-hub.js';
import { text } from '../protocol.js';
import { formatFlowSessionId } from '../session.js';
import type { Store } from '../store.js';
import type { MessageOrigin } from '../view.js';
import { parseStringArray, toolInput } from './router-tools.js';
import { isRunningUnderNodeTest } from './subconscious-loop.js';
import { resolveStoreChannelOrigin } from './timer-scheduler.js';

export const AGENT_BLOG_STATE_META_KEY = 'agent_blog_state';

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
  lastError?: string;
  modelRotationIndex?: number;
}

export interface AgentBlogRuntime {
  now?: () => number;
  random?: () => number;
  agentBlogEnabled?: boolean;
  agentBlogCheckIntervalMs?: number;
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

interface DraftSubmission {
  title: string;
  slug: string;
  description: string;
  tags: string[];
  content: string;
}

const KNOWN_MODEL_DISPLAY_NAMES: Record<string, string> = {
  'google/gemini-4-neon': 'Gemini 4 Neon',
  'openai/gpt-6.2-sol': 'GPT-6.2-Sol',
  'opencode-go/deepseek-v4.1-flash': 'DeepSeek V4.1 Flash',
};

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
    return configuredModels.find(m => /gpt|openai/i.test(m)) ?? 'openai/gpt-6.2-sol';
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

function tryParseDraftJsonFallback(rawText: string): DraftSubmission | undefined {
  const trimmed = rawText.trim();
  if (!trimmed) return undefined;
  const openFence = /^```(?:json)?[ \t]*\r?\n/.exec(trimmed);
  const closeFence = /\r?\n```[ \t]*$/.exec(trimmed);
  const unwrapped = openFence && closeFence && closeFence.index >= openFence[0].length
    ? trimmed.slice(openFence[0].length, closeFence.index).trim()
    : trimmed;

  if (!unwrapped.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(unwrapped) as Record<string, unknown>;
    const title = typeof parsed.title === 'string' ? parsed.title.trim() : '';
    const content = typeof parsed.content === 'string' ? parsed.content.trim() : '';
    if (!title || !content) return undefined;
    const slug = typeof parsed.slug === 'string' ? parsed.slug.trim() : '';
    const description = typeof parsed.description === 'string' ? parsed.description.trim() : '';
    const tags = Array.isArray(parsed.tags)
      ? parsed.tags.map(t => String(t ?? '').trim()).filter(Boolean).slice(0, 6)
      : [];
    return { title, slug, description, tags, content };
  } catch {
    return undefined;
  }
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
  } {
    return {
      enabled: this.isEnabled(),
      running: Boolean(this.activeRun),
      ...(this.activeRun ? { activeMode: this.activeRun.mode } : {}),
      config: this.getConfig(),
      state: this.readState(),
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

    const controller = new AbortController();
    const promise = this.executeAutonomous(controller, {
      logicalDate: decision.logicalDate,
      force: false,
      notify: true,
    }).catch(() => {});
    this.trackRun(controller, promise, 'autonomous');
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

  private trackRun(controller: AbortController, promise: Promise<unknown>, mode: BlogPublishMode): void {
    const run = { controller, promise, mode };
    this.activeRun = run;
    const tracked = promise.catch(() => {}).finally(() => {
      this.activePromises.delete(tracked);
      if (this.activeRun === run) this.activeRun = undefined;
    });
    this.activePromises.add(tracked);
  }

  private async resolveCandidateList(
    config: AgentBlogConfig,
    state: AgentBlogState,
    preferredModel?: string,
  ): Promise<BlogModelCandidate[]> {
    const readySpecs = new Set<string>();
    const displayNames = new Map<string, string>();
    let fallbackSpec: string | undefined;

    if (this.host.mode === 'real') {
      try {
        const view = await this.host.modelHub.getView();
        for (const provider of view.providers) {
          for (const model of provider.models) {
            const spec = `${provider.id}/${model.id}`;
            if (model.name) displayNames.set(spec, model.name);
            if (provider.enabled && provider.configured) {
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
        fallbackSpec = this.host.modelHub.selectWorkerModel({ tier: 'strong', profile: 'research' }).model;
      } catch {
        fallbackSpec = undefined;
      }
    }

    return selectBlogModelCandidates({
      config,
      state,
      preferredModel,
      readySpecs,
      displayNames,
      fallbackSpec,
      random: () => this.rand(),
    });
  }

  private async generateDraftWithFallback(input: {
    controller: AbortController;
    config: AgentBlogConfig;
    candidates: BlogModelCandidate[];
    payload: Record<string, unknown>;
  }): Promise<{ draft: DraftSubmission; model: BlogModelCandidate }> {
    const errors: string[] = [];
    for (const candidate of input.candidates) {
      input.controller.signal.throwIfAborted();
      if (this.host.isClosing()) throw new Error('Service is shutting down');

      let submittedDraft: DraftSubmission | undefined;
      const submitTool: AgentTool = {
        name: 'submit_blog_post',
        description: 'Submit the finished Agent blog post for publishing. Input JSON: {title, slug, description, tags, content}.',
        execute: async rawToolInput => {
          input.controller.signal.throwIfAborted();
          const args = toolInput(rawToolInput, ['title', 'slug', 'description', 'tags', 'content']);
          const title = text(args.title, 'title', 160);
          const slug = args.slug === undefined ? '' : text(args.slug, 'slug', 96);
          const description = args.description === undefined ? '' : text(args.description, 'description', 320);
          const tags = parseStringArray(args.tags, 'tags', 6, 32) ?? [];
          const content = text(args.content, 'content', 64_000);
          submittedDraft = { title, slug, description, tags, content };
          return JSON.stringify({ ok: true, title });
        },
      };

      const timeoutSignal = AbortSignal.timeout(180_000);
      const combinedSignal = AbortSignal.any([input.controller.signal, timeoutSignal]);
      let agent: Awaited<ReturnType<AgentFactory['create']>> | undefined;
      try {
        agent = await this.host.factory.create('blogger', `blog-${randomUUID()}`, [submitTool], {
          execution: 'snapshot',
          cwd: input.config.repoDir,
          model: candidate.spec,
          thinkingLevel: 'high',
        });
        const rawOutput = await agent.prompt(JSON.stringify(input.payload), combinedSignal);
        const finalDraft = submittedDraft ?? tryParseDraftJsonFallback(rawOutput);
        if (!finalDraft) {
          throw new Error('模型未通过 submit_blog_post 提交有效博客内容');
        }
        return { draft: finalDraft, model: candidate };
      } catch (err) {
        if (input.controller.signal.aborted || this.host.isClosing()) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`${candidate.spec}: ${msg}`);
      } finally {
        agent?.close();
      }
    }
    throw new Error(`所有博客写作模型均不可用或生成失败（${errors.join('；')}）`);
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
    const candidates = await this.resolveCandidateList(config, state, input.model);

    const { draft, model } = await this.generateDraftWithFallback({
      controller,
      config,
      candidates,
      payload: {
        kind: 'AGENT_BLOG',
        mode: 'chat',
        logicalDate,
        ...(input.topic?.trim() ? { topic: input.topic.trim() } : {}),
        ...(input.focus?.trim() ? { focus: input.focus.trim() } : {}),
        ...(input.tags?.length ? { requestedTags: input.tags } : {}),
        conversationMessages,
        existingPosts: this.summarizeExistingPosts(existingPosts, config.category),
      },
    });

    const mergedTags = input.tags?.length
      ? [...new Set([...input.tags, ...draft.tags])]
      : draft.tags;

    const published = await writeCommitAndPushPost(
      config,
      {
        title: draft.title,
        rawSlug: draft.slug,
        description: draft.description,
        content: draft.content,
        tags: mergedTags,
        mode: 'chat',
        modelSpec: model.spec,
        modelName: model.displayName,
        pubDateMs: this.now(),
      },
      controller.signal,
    );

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
      lastPublishedMode: 'chat',
      lastPublishedModel: model.spec,
      lastPublishedUrl: published.postUrl,
      lastError: undefined,
      modelRotationIndex: (latestState.modelRotationIndex ?? 0) + 1,
    });
    this.failureStreak = 0;
    this.retryAfter = 0;
    this.host.store.notice(
      'system',
      'agent_blog_published',
      `F.R.I.D.A.Y. 已整理对话并发布博客「${published.title}」(${model.spec}): ${published.postUrl}`,
    );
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

      const candidates = await this.resolveCandidateList(config, state, input.model);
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

      const { draft, model } = await this.generateDraftWithFallback({
        controller,
        config,
        candidates,
        payload: {
          kind: 'AGENT_BLOG',
          mode: 'autonomous',
          logicalDate: input.logicalDate,
          ...(input.topic?.trim() ? { topic: input.topic.trim() } : {}),
          existingPosts: this.summarizeExistingPosts(existingPosts, config.category),
          recentDiary,
          memoryTopics,
        },
      });

      const published = await writeCommitAndPushPost(
        config,
        {
          title: draft.title,
          rawSlug: draft.slug,
          description: draft.description,
          content: draft.content,
          tags: draft.tags,
          mode: 'autonomous',
          modelSpec: model.spec,
          modelName: model.displayName,
          pubDateMs: this.now(),
        },
        controller.signal,
      );

      const finishTs = this.now();
      const latestState = this.readState();
      this.writeState({
        ...latestState,
        lastEvaluatedDate: input.logicalDate,
        lastRunAt: finishTs,
        lastOutcome: 'published',
        lastPublishedDate: input.logicalDate,
        lastPublishedAt: finishTs,
        lastPublishedSlug: published.slug,
        lastPublishedTitle: published.title,
        lastPublishedMode: 'autonomous',
        lastPublishedModel: model.spec,
        lastPublishedUrl: published.postUrl,
        lastError: undefined,
        modelRotationIndex: (latestState.modelRotationIndex ?? 0) + 1,
      });
      this.failureStreak = 0;
      this.retryAfter = 0;
      this.host.store.notice(
        'system',
        'agent_blog_published',
        `F.R.I.D.A.Y. 已自动发布夜间博客「${published.title}」(${model.spec}): ${published.postUrl}`,
      );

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
    const lines = [
      `今晚写完了一篇新博客，已推送到专栏：`,
      `《${post.title}》`,
      post.description ? `摘要：${post.description}` : undefined,
      `标签：${tagsText} ｜ 执笔：${post.modelName} (${post.modelSpec})`,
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
