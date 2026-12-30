import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir } from 'node:fs/promises';
import { basename, extname, join, resolve, sep } from 'node:path';
import type { AgentTool } from '../agent.js';
import { publicData } from '../conversation.js';
import { isGeminiDecisionSource } from '../decision.js';
import type { ImGateway } from '../im.js';
import { listEnabledMcpServerNames } from '../mcp.js';
import { resolveEnv } from '../paths.js';
import { listPluginsSync, listPluginViews, runPlugin, type PluginRunResult } from '../plugin.js';
import { integer, text } from '../protocol.js';
import { reconcileRuntimeSessionAfterTool } from '../session.js';
import { discoverSkills, readSkillFile } from '../skills.js';
import { formatLocalDate, type Store, type Task } from '../store.js';
import type { PromptTrace } from '../trace.js';
import type {
  AttachmentView,
  ChatMessage,
  MessageOrigin,
  ModelTier,
  RouteAction,
  RouteKind,
  ThinkingLevel,
  WorkerProfile,
} from '../view.js';
import {
  accrueChatRun,
  imSessionKey,
  resolveRecentSessionImages,
  type BoundedCounterMap,
  type ChatRun,
} from './chat-coalescer.js';
import { DEFAULT_RESUME_EXTEND_MS } from './worker-runner.js';
import {
  CHAT_MIN_RECURRING_LLM_INTERVAL_MS,
  CHAT_MIN_RECURRING_PLUGIN_INTERVAL_MS,
  DEFAULT_TIMER_MAX_FAILURES,
  MAX_TIMER_INTERVAL_MS,
  MAX_TIMER_MAX_FAILURES,
  type AddTimerOptions,
} from './timer-scheduler.js';
import { dedupeAttachments, resolveMessageAttachments, resolveTaskAttachments, type Run } from './worker-runner.js';
import { resolveVoiceActionAckText } from '../xiaoai/action-ack.js';

export const WORKER_PROFILES = new Set<WorkerProfile>(['general', 'coding', 'research', 'review']);
export const MODEL_TIERS = new Set<ModelTier>(['fast', 'balanced', 'strong']);
const BINARY_ATTACHMENT_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.heic', '.avif',
  '.mp4', '.mov', '.avi', '.mkv', '.webm',
  '.mp3', '.wav', '.m4a', '.ogg', '.silk',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.zip', '.gz', '.tar', '.7z', '.rar',
]);
export const READONLY_ROUTER_TOOLS = new Set(['recall_messages', 'search_memory', 'inspect_work', 'read_skill']);
export const MEMBER_ALLOWED_PLUGINS = new Set(['miot', 'music']);
export const CAMERA_VISUAL_TUNING_ACTIONS = new Set([
  'ptz', 'move', 'preset', 'goto', 'snapshot', 'analyze', 'look', 'inspect',
]);
export const MAX_CAMERA_VISUAL_ATTEMPTS_PER_TURN = 4;

export function isReadonlyNotebookAction(input: string): boolean {
  try {
    const parsed: unknown = JSON.parse(input);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const action = (parsed as Record<string, unknown>).action;
    return action === undefined || (typeof action === 'string' && ['list', 'search', 'get'].includes(action));
  } catch {
    return false;
  }
}

export function isReadonlyBlogAction(input: string): boolean {
  try {
    const parsed: unknown = JSON.parse(input);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const action = (parsed as Record<string, unknown>).action;
    return action === undefined || (typeof action === 'string' && ['status', 'list'].includes(action));
  } catch {
    return false;
  }
}

export function isReadonlyWeiboAction(input: string): boolean {
  try {
    const parsed: unknown = JSON.parse(input);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const action = (parsed as Record<string, unknown>).action;
    return action === undefined || action === 'status';
  } catch {
    return false;
  }
}

export interface RouterToolsOptions {
  allowedPlugins?: ReadonlySet<string>;
  allowedSkills?: ReadonlySet<string>;
  toolNames?: ReadonlySet<string>;
}

export interface RouterTurnScope {
  chatContext?: ChatRun;
  reportChatContext?: ChatRun;
  activeReportTask?: Task;
  activeFailureTask?: { id: string; reason: string; workerModel?: string; originMessageId?: string };
  dispatch?: () => Promise<string>;
  routerTrace?: PromptTrace;
  reportTurnDispatched: boolean;
  reportTurnSentFile: boolean;
  reportTurnSavedMemory: boolean;
  voiceAckEmitted?: boolean;
  xiaoaiMusicPlaybackStarted?: boolean;
  cameraVisualAttempts?: number;
  createdTaskIds?: string[];
}

export function createRouterTurnScope(init?: Partial<RouterTurnScope>): RouterTurnScope {
  return {
    reportTurnDispatched: false,
    reportTurnSentFile: false,
    reportTurnSavedMemory: false,
    ...init,
  };
}

export function compactRouterChatWorks(knownWorks: Task[], maxSettledLimit = 3) {
  const isActive = (task: Task) =>
    task.status === 'queued'
    || task.status === 'running'
    || task.status === 'paused'
    || Boolean(task.pendingQuestion);
  const activeWorks = knownWorks.filter(isActive);
  const settledWorks = knownWorks.filter(task => !isActive(task));
  const maxSettled = Math.max(0, Math.min(maxSettledLimit, 12 - activeWorks.length));
  const selectedIds = new Set<string>([
    ...activeWorks.map(task => task.id),
    ...settledWorks.slice(-maxSettled).map(task => task.id),
  ]);
  return knownWorks
    .filter(task => selectedIds.has(task.id))
    .map(task => {
      const active = isActive(task);
      const {
        id, prompt, status, revision, mode, reason, report, partialReport, files,
        originMessageId, execution, cwd, profile, workerModel, modelTier, thinkingLevel, pendingQuestion,
      } = task;
      const previewSource = report ?? partialReport;
      return {
        execution: execution ?? 'snapshot',
        cwd,
        id,
        prompt: prompt.slice(0, active ? 360 : 160),
        status,
        revision,
        mode,
        reason,
        ...(active && previewSource ? { reportPreview: previewSource.slice(0, 300) } : {}),
        fileCount: files.length,
        originMessageId,
        ...(profile ? { profile } : {}),
        ...(modelTier ? { modelTier } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        ...(workerModel ? { workerModel } : {}),
        ...(pendingQuestion ? { pendingQuestion } : {}),
      };
    });
}

export function compactRouterChatMemoryDirectory(
  dir: { totalActive: number; truncated: boolean; items: unknown[] },
) {
  return {
    totalActive: dir.totalActive,
    truncated: dir.truncated,
    items: dir.items.map(item => {
      const {
        synapses: _synapses,
        preview: _preview,
        summary: _summary,
        content: _content,
        ...rest
      } = item as Record<string, unknown>;
      return rest;
    }),
  };
}

export function compactRouterChatRecentContext(recentContext: unknown, maxItems = 4): unknown {
  const limit = Math.max(1, maxItems);
  const compactItem = (entry: unknown): unknown => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
    const rec = entry as Record<string, unknown>;
    if (typeof rec.text === 'string' && rec.text.length > 280) {
      return {
        ...rec,
        text: rec.text.slice(-280),
        truncated: true,
      };
    }
    return entry;
  };
  if (Array.isArray(recentContext)) {
    return recentContext.slice(-limit).map(compactItem);
  }
  if (recentContext && typeof recentContext === 'object') {
    const obj = recentContext as Record<string, unknown>;
    if (Array.isArray(obj.items)) {
      return { ...obj, items: obj.items.slice(-limit).map(compactItem) };
    }
    if (Array.isArray(obj.recentMessages)) {
      return { ...obj, recentMessages: obj.recentMessages.slice(-limit).map(compactItem) };
    }
  }
  return recentContext;
}

export function toolInput(input: string, keys: string[]): Record<string, unknown> {
  const value: unknown = JSON.parse(text(input, 'tool input', 65_536));
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) {
    throw new Error('Unexpected Router tool fields');
  }
  return value as Record<string, unknown>;
}

export function parseWorkerProfile(value: unknown): WorkerProfile | undefined {
  if (value === undefined) return undefined;
  const profile = text(value, 'profile', 32) as WorkerProfile;
  if (!WORKER_PROFILES.has(profile)) {
    throw new Error('Invalid worker profile: use "general", "coding", "research" or "review"');
  }
  return profile;
}

export function parseModelTier(value: unknown): ModelTier | undefined {
  if (value === undefined) return undefined;
  const tier = text(value, 'tier', 32) as ModelTier;
  if (!MODEL_TIERS.has(tier)) {
    throw new Error('Invalid model tier: use "fast", "balanced" or "strong"');
  }
  return tier;
}

export function parseStringArray(value: unknown, label: string, maxItems = 16, maxLen = 128): string[] | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string' && value.trim().startsWith('[')) {
    try {
      value = JSON.parse(value.trim());
    } catch {
      // Fall through to validation error below.
    }
  }
  if (!Array.isArray(value) || value.length > maxItems || !value.every(item => typeof item === 'string')) {
    throw new Error(`${label} must be an array of at most ${maxItems} strings`);
  }
  return value.map(item => text(item, label, maxLen));
}

export function buildRunPluginDescription(home: string, allowedPlugins?: ReadonlySet<string>): string {
  const MAX_DESC_LEN = 960;
  const TARGET_LEN = 920;
  const prefix = 'List or run local Node script plugins. Input JSON {action?: "list"|"run", plugin?, pluginAction?, args?, ack?}. ';
  const plugins = listPluginViews(home)
    .filter(p => p.enabled !== false && (!allowedPlugins || allowedPlugins.has(p.name)));
  if (!plugins.length) {
    return `${prefix}Call {action:"list"} to inspect available plugins under plugins/ or <home>/plugins/.`;
  }

  const fixedOverhead = prefix.length
    + 'Available plugins: '.length
    + 1
    + plugins.reduce((sum, p, idx) => sum + p.name.length + 5 + (idx > 0 ? 2 : 0), 0);
  const maxDetailLen = Math.max(12, Math.floor((TARGET_LEN - fixedOverhead) / plugins.length));

  const formatEntry = (name: string, detail: string): string => `"${name}"${detail ? ` (${detail})` : ''}`;
  const entries = plugins.map(p => {
    const rawDetail = p.promptHint?.trim() || (p.actions.length ? p.actions.join(', ') : p.description.trim());
    const detail = rawDetail.length > maxDetailLen ? `${rawDetail.slice(0, maxDetailLen - 1)}…` : rawDetail;
    return formatEntry(p.name, detail);
  });
  let desc = `${prefix}Available plugins: ${entries.join('; ')}.`;
  if (desc.length <= MAX_DESC_LEN) return desc;

  const compactEntries = plugins.map(p => formatEntry(p.name, (p.title || p.name).trim()));
  desc = `${prefix}Available plugins: ${compactEntries.join('; ')}.`;
  if (desc.length <= MAX_DESC_LEN) return desc;

  const tail = 'Call {action:"list"} for details.';
  const kept: string[] = [];
  for (const entry of compactEntries) {
    const candidate = `${prefix}Available plugins: ${[...kept, entry].join('; ')}; ${tail}`;
    if (candidate.length > MAX_DESC_LEN) break;
    kept.push(entry);
  }
  return kept.length
    ? `${prefix}Available plugins: ${kept.join('; ')}; ${tail}`
    : `${prefix}${tail}`;
}

export function buildVoiceTurnHint(
  home: string,
  deliveryChannel: string,
  allowedPlugins?: ReadonlySet<string>,
  allowedMcpServers?: ReadonlySet<string>,
): { voiceModeConstraint?: string } {
  if (deliveryChannel !== 'xiaoai') return {};
  const enabledPlugins = listPluginViews(home)
    .filter(p => p.enabled !== false && (!allowedPlugins || allowedPlugins.has(p.name)) && (p.voiceFastpath || p.promptHint || p.actions.length))
    .map(p => `"${p.name}"${p.promptHint ? `(${p.promptHint})` : p.actions.length ? `[${p.actions.slice(0, 6).join(',')}]` : ''}`);
  const enabledMcp = listEnabledMcpServerNames(home, { allowedServers: allowedMcpServers });
  const mcpHint = enabledMcp.length ? `；已接入直接可调 MCP 服务：${enabledMcp.join('、')}（对应 mcp__<server>__* 工具，遇到对应场景可先 read_skill 再直调）` : '';
  const pluginClause = enabledPlugins.length
    ? `(4) 设备控制、定时提醒或即时查询优先直接调用匹配的 MCP 工具（mcp__*）或插件 run_plugin（避免派发缓慢的 start_work Worker），已知可用插件：${enabledPlugins.join('；')}${mcpHint}。闭合确认加 [[END]]，仅需消歧追问时加 [[LISTEN]]。`
    : `(4) 即时控制或状态查询优先直接调用匹配的 MCP 工具或 run_plugin${mcpHint}，并在闭合确认后加 [[END]]，仅需追问确认时加 [[LISTEN]]。`;
  const switchClause = allowedPlugins
    ? '1句话报核心结论'
    : '1句话报核心结论并询问切换到文字端，或按要求调用 switch_channel（若用户已要求或你承诺结果发微信/Telegram，必须在调用 start_work 前同回合先调 switch_channel 绑定目标通道）';
  return {
    voiceModeConstraint:
      `当前直连语音音箱TTS外放：(1) 普通回复与任务派发确认必须极致简短口语（<=25字）；(2) 即使做故障排查或状态问答，也只用1-2句纯中文口语讲清核心原因与结论（严禁照念 greetedToday、awayResetMinutes、lastMotionAt 等英文字段名或大段书面报告），细节可留文字端；(3) 期待用户继续说话/确认/追问时结尾必须加 [[LISTEN]]，严禁同时使用 [[END]]；本轮彻底结束时才以“。”结尾并加 [[END]]（控制标记必须紧贴写成双层方括号 [[END]] 或 [[LISTEN]]，严禁写成单括号 [END] 或带空格 [ [END] ]）；(4) 长篇内容或复杂报告严禁在音箱朗读，${switchClause}；${pluginClause}`,
  };
}

function stripHealthScaleRecordItems(record: unknown): unknown {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return record;
  const rec = record as Record<string, unknown>;
  const { adcs: _adcs, rawPayload: _rawPayload, rawMeta: _rawMeta, ...rest } = rec;
  if (rest.metrics && typeof rest.metrics === 'object' && !Array.isArray(rest.metrics)) {
    const { items: _items, ...scalarMetrics } = rest.metrics as Record<string, unknown>;
    rest.metrics = scalarMetrics;
  }
  return rest;
}

function compactHealthScaleDashboard(dashboard: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = { ...dashboard };
  if (next.latest !== undefined) {
    next.latest = stripHealthScaleRecordItems(next.latest);
  }
  if (Array.isArray(next.records)) {
    next.recordsCount = next.records.length;
    next.recentRecords = next.records.slice(0, 3).map(stripHealthScaleRecordItems);
    delete next.records;
  }
  return next;
}

/** Strips verbose per-indicator arrays and full measurement history from `health-scale` tool outputs for Router context efficiency. */
export function compactPluginResultForRouter(
  result: PluginRunResult,
  subAction: string,
  pluginArgs: Record<string, unknown>,
): PluginRunResult {
  if (
    result.plugin !== 'health-scale'
    || subAction === 'dashboard'
    || pluginArgs.includeRecords === true
    || !result.data
    || typeof result.data !== 'object'
    || Array.isArray(result.data)
  ) {
    return result;
  }
  const data = { ...(result.data as Record<string, unknown>) };
  if (data.session && typeof data.session === 'object' && !Array.isArray(data.session)) {
    const { notifications: _notifications, ...restSession } = data.session as Record<string, unknown>;
    data.session = restSession;
  }
  if (data.dashboard && typeof data.dashboard === 'object' && !Array.isArray(data.dashboard)) {
    data.dashboard = compactHealthScaleDashboard(data.dashboard as Record<string, unknown>);
    return { ...result, data };
  }
  return {
    ...result,
    data: compactHealthScaleDashboard(data),
  };
}

export interface RouterToolsHost {
  home: string;
  store: Store;
  im: ImGateway;
  isClosing: () => boolean;
  getTurn: () => RouterTurnScope | undefined;
  hasInboundHold: (origin?: MessageOrigin) => boolean;
  runs: Map<string, Run>;
  reportAutoDispatches: BoundedCounterMap;
  concurrentTasksInCwd: (cwd: string | undefined, excludeTaskId: string) => string[];
  newChatWork: (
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
  ) => Promise<Task>;
  followup: (id: string, requestId: string, text: string) => Task;
  stop: (id: string) => Task;
  resume: (id: string, extendMs?: number) => Task;
  addTimer: (
    name: string,
    instruction: string,
    intervalMs?: number,
    cwd?: string,
    origin?: MessageOrigin,
    options?: AddTimerOptions,
  ) => import('../store.js').Timer;
  toggleTimer: (id: string, enabled: boolean) => import('../store.js').Timer;
  completeTimer?: (id: string, summary?: string) => import('../store.js').Timer;
  removeTimer: (id: string) => boolean;
  resolveChannelOrigin: (channelSpec: string, deliverTarget?: string) => MessageOrigin | undefined;
  emitVoiceActionAck?: (origin: MessageOrigin | undefined, ackText: string) => boolean;
  runPluginFn?: typeof runPlugin;
  listPluginsFn?: typeof listPluginsSync;
  blog?: {
    getStatus: () => unknown | Promise<unknown>;
    listPosts: (limit?: number, sync?: boolean) => Promise<unknown>;
    updateConfig: (patch: Record<string, unknown>) => unknown;
    publishFromChat: (input: {
      topic?: string;
      focus?: string;
      messageCount?: number;
      model?: string;
      tags?: string[];
    }) => Promise<unknown>;
    writeAutonomous: (input?: {
      topic?: string;
      model?: string;
      force?: boolean;
      notify?: boolean;
    }) => Promise<unknown>;
    startDiscussion?: (input: {
      origin?: MessageOrigin;
      topic: string;
      initialMessage?: string;
      model?: string;
    }) => Promise<unknown>;
    endDiscussion?: (origin?: MessageOrigin) => boolean;
  };
  weibo?: {
    getStatus: () => unknown | Promise<unknown>;
    updateConfig: (patch: Record<string, unknown>) => unknown;
    scanNow: (input?: { force?: boolean; dryRun?: boolean; itemId?: string; mode?: 'commentary' | 'relay' | 'both' }) => Promise<unknown>;
  };
}

const ROUTE_TOOL_KINDS: Record<string, RouteKind> = {
  start_work: 'new_work',
  continue_work: 'followup',
  inspect_work: 'inspect',
  stop_work: 'stop',
  resume_work: 'resume',
  recall_messages: 'recall',
  search_memory: 'search_memory',
  save_memory: 'save_memory',
  manage_note: 'note',
  manage_diary: 'diary',
  manage_blog: 'blog',
  manage_weibo: 'weibo',
  manage_timer: 'timer',
  run_plugin: 'plugin',
  read_skill: 'skill',
  send_file: 'send_file',
  switch_channel: 'switch_channel',
};

function requireActiveChat(host: RouterToolsHost): ChatRun {
  const turn = host.getTurn();
  const context = turn?.chatContext ?? turn?.reportChatContext;
  if (!context || context.controller.signal.aborted || host.isClosing()) {
    throw new Error('No active main conversation request');
  }
  return context;
}

export function isOriginAccessible(
  callerOrigin?: MessageOrigin,
  targetOrigin?: MessageOrigin,
): boolean {
  if (!callerOrigin?.channel || callerOrigin.channel === 'local') return true;
  if (!targetOrigin?.channel || targetOrigin.channel === 'local') return false;
  if (targetOrigin.channel !== callerOrigin.channel) return false;
  if (callerOrigin.channelId && targetOrigin.channelId !== callerOrigin.channelId) return false;
  // The same Telegram sender may speak in private and in several shared chats.
  // Do not include private/other group history when preparing a group reply.
  if (callerOrigin.channel === 'telegram'
    && [callerOrigin.conversationId, targetOrigin.conversationId].some(id => id?.startsWith('-'))
    && callerOrigin.conversationId !== targetOrigin.conversationId) return false;
  if (callerOrigin.speakerRole === 'member' && targetOrigin.speakerRole !== 'member') return false;
  if (callerOrigin.speakerId && targetOrigin.speakerId && callerOrigin.speakerId !== targetOrigin.speakerId) {
    return false;
  }
  const callerPeer = callerOrigin.senderId ?? callerOrigin.conversationId;
  const targetPeer = targetOrigin.senderId ?? targetOrigin.conversationId;
  if (callerPeer && targetPeer) {
    return callerPeer === targetPeer;
  }
  if (callerPeer || targetPeer) return false;
  return Boolean(callerOrigin.channelId && callerOrigin.channelId === targetOrigin.channelId);
}

export function resolveReportChainKey(store: Store, task: Task): string {
  let cur: Task | undefined = task;
  const visited = new Set<string>();
  while (cur && !visited.has(cur.id)) {
    if (cur.originMessageId) return cur.originMessageId;
    visited.add(cur.id);
    if (!cur.parentTaskId) return cur.id;
    const parentId = cur.parentTaskId;
    try {
      cur = store.get(parentId);
    } catch {
      return parentId;
    }
  }
  return task.originMessageId ?? task.id;
}

function getCallerOrigin(host: RouterToolsHost, context: ChatRun): MessageOrigin | undefined {
  const turn = host.getTurn();
  return turn?.chatContext?.message.origin
    ?? turn?.activeReportTask?.origin
    ?? turn?.reportChatContext?.message.origin
    ?? context.message.origin;
}

function assertOriginAccessible(
  callerOrigin: MessageOrigin | undefined,
  targetOrigin: MessageOrigin | undefined,
  resourceLabel = '该任务或会话资源',
): void {
  if (!isOriginAccessible(callerOrigin, targetOrigin)) {
    throw new Error(`权限不足：当前 IM 会话无权访问或操作其他会话的${resourceLabel}`);
  }
}

function getValidatedWork(store: Store, context: ChatRun, id: string, callerOrigin?: MessageOrigin): Task {
  const task = store.get(id);
  assertOriginAccessible(callerOrigin, task.origin, '任务');
  if (context.revisions.get(task.id) !== task.revision) {
    throw new Error('Work changed or was stopped while Router was responding; inspect its current state before retrying');
  }
  return task;
}

export function buildToolRequestId(
  turn: RouterTurnScope | undefined,
  messageId: string,
  callId: string | undefined,
  kind: string,
): string {
  const scope = turn?.activeReportTask ? `${messageId}:report:${turn.activeReportTask.id}` : messageId;
  return createHash('sha256').update(JSON.stringify([scope, callId ?? randomUUID(), kind])).digest('hex');
}

export function createRouterTools(
  host: RouterToolsHost,
  requestIdFn: (messageId: string, callId: string | undefined, kind: string) => string,
  options?: RouterToolsOptions,
): AgentTool[] {
  const allowedPlugins = options?.allowedPlugins;
  const allowedSkills = options?.allowedSkills;
  const toolNames = options?.toolNames;
  const routeTool = async (name: string, input: string, callId: string, execute: () => Promise<string>): Promise<string> => {
    const turn = host.getTurn();
    if (turn?.chatContext) accrueChatRun(turn.chatContext);
    const context = turn?.chatContext
      ?? (turn?.reportChatContext && turn.activeReportTask?.originMessageId && name !== 'save_memory'
        ? turn.reportChatContext
        : undefined);
    const kind = ROUTE_TOOL_KINDS[name];
    if (!context || !kind) {
      const res = await execute();
      if (name === 'save_memory' && turn?.activeReportTask) {
        try {
          const parsed = JSON.parse(res) as { action?: string };
          if (!parsed.action || parsed.action === 'save') turn.reportTurnSavedMemory = true;
        } catch {
          turn.reportTurnSavedMemory = true;
        }
      }
      return res;
    }
    const isReadonlyCall = READONLY_ROUTER_TOOLS.has(name)
      || ((name === 'manage_note' || name === 'manage_diary') && isReadonlyNotebookAction(input))
      || (name === 'manage_blog' && isReadonlyBlogAction(input))
      || (name === 'manage_weibo' && isReadonlyWeiboAction(input));
    if (turn?.chatContext && !isReadonlyCall) {
      const ctx = turn.chatContext;
      if (ctx.activeAttemptVersion !== undefined
        && (ctx.mergeVersion !== ctx.activeAttemptVersion || host.hasInboundHold(ctx.message.origin))) {
        throw new Error('Superseded by incoming message in same IM session');
      }
      ctx.hasSideEffectTool = true;
    }
    let args: Record<string, unknown> = {};
    try { args = JSON.parse(input); } catch { /* Original tool validates its input. */ }
    if (!args || typeof args !== 'object' || Array.isArray(args)) args = {};
    const action: RouteAction = {
      id: randomUUID(),
      kind,
      status: 'pending',
      at: Date.now(),
      taskId: typeof args.taskId === 'string' ? args.taskId : undefined,
      searchQuery: name === 'search_memory' && typeof args.query === 'string' ? String(publicData(args.query.trim().slice(0, 160))) : undefined,
      workerProfile: typeof args.profile === 'string' && WORKER_PROFILES.has(args.profile as WorkerProfile) ? args.profile as WorkerProfile : undefined,
      modelTier: typeof args.tier === 'string' && MODEL_TIERS.has(args.tier as ModelTier) ? args.tier as ModelTier : undefined,
      workerModel: typeof args.model === 'string' && args.model.trim() ? String(publicData(args.model.trim().slice(0, 120))) : undefined,
    };
    if (action.taskId) {
      try {
        const targetTask = host.store.get(action.taskId);
        if (isOriginAccessible(getCallerOrigin(host, context), targetTask.origin)) {
          action.taskLabel = String(publicData(targetTask.prompt.slice(0, 240)));
        }
      } catch { /* The original tool reports unknown or invalid targets. */ }
    }
    const routeParent = turn?.routerTrace?.toolSpan(callId);
    if (typeof args.summary === 'string' && args.summary.trim()) {
      action.summary = String(publicData(args.summary.trim().slice(0, 240)));
    }
    host.store.conversation.routeAction(context.message.id, action, routeParent);
    try {
      const result = await execute();
      const value = JSON.parse(result) as Record<string, unknown>;
      action.status = 'accepted';
      action.taskId = typeof value.taskId === 'string' ? value.taskId : typeof value.id === 'string' && name === 'inspect_work' ? value.id : action.taskId;
      if (action.taskId) action.taskLabel = String(publicData(host.store.get(action.taskId).prompt.slice(0, 240)));
      if (typeof value.parentTaskId === 'string' || (name === 'start_work' && args.sourceTaskId)) {
        action.kind = 'related_work';
        action.parentTaskId = String(value.parentTaskId ?? args.sourceTaskId);
      }
      if (typeof value.profile === 'string' && WORKER_PROFILES.has(value.profile as WorkerProfile)) {
        action.workerProfile = value.profile as WorkerProfile;
      }
      if (typeof value.modelTier === 'string' && MODEL_TIERS.has(value.modelTier as ModelTier)) {
        action.modelTier = value.modelTier as ModelTier;
      }
      if (typeof value.thinkingLevel === 'string') {
        action.thinkingLevel = value.thinkingLevel as ThinkingLevel;
      }
      if (isGeminiDecisionSource(value.decisionSource) || value.decisionSource === 'heuristic') {
        action.decisionSource = value.decisionSource;
      }
      if (typeof value.workerModel === 'string') action.workerModel = value.workerModel;
      if (Array.isArray(value.memoryIds)) {
        action.memoryIds = value.memoryIds.map(id => String(id)).filter(Boolean);
      }
      if (name === 'continue_work' && value.state === 'followup_accepted' && action.taskId) {
        action.followupId = requestIdFn(context.message.id, callId, 'followup');
        action.delivery = host.store.events(action.taskId).find(event => event.id === action.followupId)?.state ?? 'pending';
      }
      if (name === 'recall_messages') {
        action.messageIds = typeof value.id === 'string' ? [value.id] : Array.isArray(value.items)
          ? value.items.map(item => item && typeof item === 'object' && 'id' in item ? String((item as Record<string, unknown>).id) : '').filter(Boolean) : [];
      }
      if (name === 'search_memory' && Array.isArray(value.hits)) {
        const hits = value.hits as Array<Record<string, unknown>>;
        const memoryIds = hits.filter(hit => hit.kind === 'memory' && typeof hit.memoryId === 'string').map(hit => String(hit.memoryId));
        const messageIds = hits.filter(hit => hit.kind === 'message' && typeof hit.messageId === 'string').map(hit => String(hit.messageId));
        if (memoryIds.length) action.memoryIds = memoryIds;
        if (messageIds.length) action.messageIds = messageIds;
      }
      if (name === 'save_memory') {
        const memory = value.memory && typeof value.memory === 'object' ? value.memory as Record<string, unknown> : undefined;
        const id = typeof memory?.id === 'string' ? memory.id : typeof value.removedId === 'string' ? value.removedId : undefined;
        if (id) action.memoryIds = [id];
      }
      host.store.conversation.routeAction(context.message.id, action, routeParent);
      if (turn?.chatContext?.message.id === context.message.id) {
        reconcileRuntimeSessionAfterTool(host.store, context.message.id, name, action);
        turn.chatContext.message = host.store.conversation.get(context.message.id);
      }
      return result;
    } catch (error) {
      action.status = context.controller.signal.aborted ? 'interrupted' : 'failed';
      action.error = String(publicData(error instanceof Error ? error.message : 'Router tool failed'));
      host.store.conversation.routeAction(context.message.id, action, routeParent);
      throw error;
    }
  };

  const tools: AgentTool[] = [{
    name: 'dispatch_worker',
    description: 'Dispatch the host-selected task to its isolated Worker. Input is a confirmation, not a replacement task.',
    execute: async () => {
      const dispatch = host.getTurn()?.dispatch;
      if (!dispatch) throw new Error('No task is eligible for dispatch');
      return dispatch();
    },
  }, {
    name: 'start_work',
    description: 'Start an isolated background task; returns immediately. Input JSON: {instruction, cwd?, sourceMessageId?, sourceTaskId?, contextBrief?, memoryIds?, profile?: "general"|"coding"|"research"|"review", deliverChannel?, deliverTarget?}. Omit cwd to reuse source/hint/service cwd; named host paths are enough without attachments. Pass deliverChannel (e.g. "wechat"/"telegram"/"local") to route the final report directly to a text channel. Pass contextBrief/memoryIds to supply recalled memories and profile for specialist Workers; Gemini Decision selects model/thinkingLevel. Native Workers have full local tools; snapshot/offline uses source files.',
    execute: async (input, callId) => {
      const turn = host.getTurn();
      const context = requireActiveChat(host);
      const callerOrigin = getCallerOrigin(host, context);
      const inReportTurn = !turn?.chatContext && Boolean(turn?.activeReportTask);
      const reportChainKey = inReportTurn ? resolveReportChainKey(host.store, turn!.activeReportTask!) : undefined;
      if (reportChainKey && host.reportAutoDispatches.get(reportChainKey) >= 2) {
        throw new Error('Autonomous supplementary dispatch limit (2) reached for this request; deliver current findings to the Boss before starting further tasks');
      }
      const args = toolInput(input, ['instruction', 'cwd', 'sourceMessageId', 'sourceTaskId', 'contextBrief', 'memoryIds', 'profile', 'tier', 'model', 'deliverChannel', 'deliverTarget', 'summary']);
      const instruction = text(args.instruction, 'instruction');
      if (args.sourceMessageId && args.sourceTaskId) throw new Error('Use one authorized source');
      const explicitDeliverChannel = args.deliverChannel === undefined ? undefined : text(args.deliverChannel, 'deliverChannel', 128).trim();
      const explicitDeliverTarget = args.deliverTarget === undefined ? undefined : text(args.deliverTarget, 'deliverTarget', 128).trim();
      let explicitOrigin: MessageOrigin | undefined;
      if (explicitDeliverChannel) {
        if (callerOrigin?.speakerRole === 'member') {
          throw new Error('权限不足：当前声纹成员无权指定跨通道投递目标');
        }
        explicitOrigin = host.resolveChannelOrigin(explicitDeliverChannel, explicitDeliverTarget);
        if (!explicitOrigin) {
          throw new Error(`未找到已启用且匹配的投递通道: ${explicitDeliverChannel}`);
        }
      }
      const source = args.sourceTaskId
        ? getValidatedWork(host.store, context, text(args.sourceTaskId, 'sourceTaskId', 128), callerOrigin)
        : (inReportTurn && !args.sourceMessageId ? turn!.activeReportTask : undefined);
      if (source && ['queued', 'running'].includes(source.status) && source.id !== turn?.activeReportTask?.id) {
        throw new Error('Work is still active: use continue_work to append a follow-up instead of copying it');
      }
      if (source?.status === 'paused') throw new Error('Paused work cannot be automatically continued; ask the user to provide inputs for a new independent execution');
      let paths: string[] = context.message.paths;
      let attachments = resolveMessageAttachments(host.store, context.message);
      if (args.sourceMessageId) {
        const message = host.store.conversation.get(text(args.sourceMessageId, 'sourceMessageId', 128));
        assertOriginAccessible(callerOrigin, message.origin, '消息');
        if (message.role !== 'user') throw new Error('Only user messages authorize file paths');
        paths = message.paths;
        attachments = resolveMessageAttachments(host.store, message);
      } else if (!attachments.length && source) {
        attachments = resolveTaskAttachments(host.store, source);
      }
      const task = await host.newChatWork(
        context,
        instruction,
        paths,
        callId,
        source,
        args.cwd === undefined ? undefined : text(args.cwd, 'cwd', 4096),
        {
          contextBrief: args.contextBrief === undefined ? undefined : text(args.contextBrief, 'contextBrief', 16_384),
          memoryIds: parseStringArray(args.memoryIds, 'memoryIds'),
          profile: parseWorkerProfile(args.profile),
          modelTier: parseModelTier(args.tier),
          workerModel: args.model === undefined ? undefined : text(args.model, 'model', 160),
          attachments: attachments.length ? attachments : undefined,
          ...(explicitOrigin ? { origin: explicitOrigin } : {}),
        },
      );
      if (turn) {
        turn.createdTaskIds = [...(turn.createdTaskIds ?? []), task.id];
      }
      if (reportChainKey && turn) {
        host.reportAutoDispatches.increment(reportChainKey);
        turn.reportTurnDispatched = true;
      }
      const concurrentTaskIds = host.concurrentTasksInCwd(task.cwd, task.id);
      return JSON.stringify({
        taskId: task.id,
        ...(task.parentTaskId ? { parentTaskId: task.parentTaskId } : {}),
        state: task.status,
        execution: task.execution,
        cwd: task.cwd,
        ...(explicitOrigin ? { deliveryChannel: explicitOrigin.channel } : {}),
        ...(task.profile ? { profile: task.profile } : {}),
        ...(task.modelTier ? { modelTier: task.modelTier } : {}),
        ...(task.thinkingLevel ? { thinkingLevel: task.thinkingLevel } : {}),
        ...(task.decisionSource ? { decisionSource: task.decisionSource } : {}),
        ...(task.workerModel ? { workerModel: task.workerModel } : {}),
        ...(task.memoryIds?.length ? { memoryIds: task.memoryIds } : {}),
        ...(concurrentTaskIds.length ? { concurrentTaskIds, warning: 'Another active native work is operating in the same cwd' } : {}),
        note: 'Background work accepted, not completed',
      });
    },
  }, {
    name: 'continue_work',
    description: 'Append a follow-up to queued/running work, or start a related isolated execution from completed/failed/cancelled work (using current capabilities and prior report; Gemini Decision chooses model/thinkingLevel). Input JSON {taskId, instruction, cwd?, contextBrief?, memoryIds?, profile?: "general"|"coding"|"research"|"review", deliverChannel?, deliverTarget?}. Paused/unknown work cannot be resumed automatically.',
    execute: async (input, callId) => {
      const turn = host.getTurn();
      const context = requireActiveChat(host);
      const callerOrigin = getCallerOrigin(host, context);
      const inReportTurn = !turn?.chatContext && Boolean(turn?.activeReportTask);
      const reportChainKey = inReportTurn ? resolveReportChainKey(host.store, turn!.activeReportTask!) : undefined;
      if (reportChainKey && host.reportAutoDispatches.get(reportChainKey) >= 2) {
        throw new Error('Autonomous supplementary dispatch limit (2) reached for this request; deliver current findings to the Boss before starting further tasks');
      }
      const args = toolInput(input, ['taskId', 'instruction', 'cwd', 'contextBrief', 'memoryIds', 'profile', 'tier', 'model', 'deliverChannel', 'deliverTarget', 'summary']);
      const task = getValidatedWork(host.store, context, text(args.taskId, 'taskId', 128), callerOrigin);
      const instruction = text(args.instruction, 'instruction');
      const contextBrief = args.contextBrief === undefined ? undefined : text(args.contextBrief, 'contextBrief', 16_384);
      const memoryIds = parseStringArray(args.memoryIds, 'memoryIds');
      const explicitDeliverChannel = args.deliverChannel === undefined ? undefined : text(args.deliverChannel, 'deliverChannel', 128).trim();
      const explicitDeliverTarget = args.deliverTarget === undefined ? undefined : text(args.deliverTarget, 'deliverTarget', 128).trim();
      let explicitOrigin: MessageOrigin | undefined;
      if (explicitDeliverChannel) {
        if (callerOrigin?.speakerRole === 'member') {
          throw new Error('权限不足：当前声纹成员无权指定跨通道投递目标');
        }
        explicitOrigin = host.resolveChannelOrigin(explicitDeliverChannel, explicitDeliverTarget);
        if (!explicitOrigin) {
          throw new Error(`未找到已启用且匹配的投递通道: ${explicitDeliverChannel}`);
        }
      }
      const hasRealMessage = Boolean(turn?.chatContext || turn?.activeReportTask?.originMessageId);
      const inboundAttachments = resolveMessageAttachments(host.store, context.message);
      if (['queued', 'running'].includes(task.status)) {
        const compiledFollowup = contextBrief ? `${instruction}\n\n[Compiled Memory Context]: ${contextBrief}` : instruction;
        if (inboundAttachments.length) {
          const activeRun = host.runs.get(task.id);
          if (activeRun) {
            activeRun.attachments = dedupeAttachments([...(activeRun.attachments ?? []), ...inboundAttachments]);
            activeRun.pendingFollowupAttachments = dedupeAttachments([...(activeRun.pendingFollowupAttachments ?? []), ...inboundAttachments]);
          }
        }
        host.store.transaction(() => {
          if (memoryIds?.length || explicitOrigin) {
            const current = host.store.get(task.id);
            if (memoryIds?.length) current.memoryIds = [...new Set([...(current.memoryIds ?? []), ...memoryIds])];
            if (explicitOrigin) current.origin = explicitOrigin;
            host.store.save(current);
          }
          if (explicitOrigin) {
            const activeRun = host.runs.get(task.id);
            if (activeRun) activeRun.deliveryOrigin = explicitOrigin;
          }
          host.followup(task.id, requestIdFn(context.message.id, callId, 'followup'), compiledFollowup);
          if (hasRealMessage) host.store.conversation.link(context.message.id, task.id);
        });
        if (reportChainKey && turn) {
          host.reportAutoDispatches.increment(reportChainKey);
          turn.reportTurnDispatched = true;
        }
        return JSON.stringify({ taskId: task.id, state: 'followup_accepted', ...(memoryIds?.length ? { memoryIds } : {}), ...(explicitOrigin ? { deliveryChannel: explicitOrigin.channel } : {}) });
      }
      if (task.status === 'paused') throw new Error('Work is paused with unconfirmed progress; no automatic replay or resume');
      const resolvedAttachments = inboundAttachments.length ? inboundAttachments : resolveTaskAttachments(host.store, task);
      const next = await host.newChatWork(
        context,
        instruction,
        context.message.paths,
        callId,
        task,
        args.cwd === undefined ? undefined : text(args.cwd, 'cwd', 4096),
        {
          contextBrief: contextBrief ?? task.contextBrief,
          memoryIds: memoryIds ?? task.memoryIds,
          profile: parseWorkerProfile(args.profile) ?? task.profile,
          modelTier: parseModelTier(args.tier),
          workerModel: args.model === undefined ? undefined : text(args.model, 'model', 160),
          attachments: resolvedAttachments.length ? resolvedAttachments : undefined,
          ...(explicitOrigin ? { origin: explicitOrigin } : {}),
        },
      );
      if (turn) {
        turn.createdTaskIds = [...(turn.createdTaskIds ?? []), next.id];
      }
      if (reportChainKey && turn) {
        host.reportAutoDispatches.increment(reportChainKey);
        turn.reportTurnDispatched = true;
      }
      const concurrentTaskIds = host.concurrentTasksInCwd(next.cwd, next.id);
      return JSON.stringify({
        taskId: next.id,
        parentTaskId: task.id,
        state: next.status,
        execution: next.execution,
        cwd: next.cwd,
        ...(explicitOrigin ? { deliveryChannel: explicitOrigin.channel } : {}),
        ...(next.profile ? { profile: next.profile } : {}),
        ...(next.modelTier ? { modelTier: next.modelTier } : {}),
        ...(next.thinkingLevel ? { thinkingLevel: next.thinkingLevel } : {}),
        ...(next.decisionSource ? { decisionSource: next.decisionSource } : {}),
        ...(next.workerModel ? { workerModel: next.workerModel } : {}),
        ...(next.memoryIds?.length ? { memoryIds: next.memoryIds } : {}),
        ...(concurrentTaskIds.length ? { concurrentTaskIds, warning: 'Another active native work is operating in the same cwd' } : {}),
      });
    },
  }, {
    name: 'inspect_work',
    description: 'Read persisted work status and prior report. Input JSON {taskId}. This does not run a Worker or read new host files.',
    execute: async input => {
      const turn = host.getTurn();
      const context = requireActiveChat(host);
      const callerOrigin = getCallerOrigin(host, context);
      const args = toolInput(input, ['taskId', 'summary']);
      const task = host.store.get(text(args.taskId, 'taskId', 128));
      assertOriginAccessible(callerOrigin, task.origin, '任务');
      context.revisions.set(task.id, task.revision);
      if (turn?.chatContext || turn?.activeReportTask?.originMessageId) {
        host.store.conversation.link(context.message.id, task.id);
      }
      return JSON.stringify({
        id: task.id,
        prompt: task.prompt,
        status: task.status,
        mode: task.mode,
        reason: task.reason,
        report: task.report,
        ...(task.partialReport ? { partialReport: task.partialReport } : {}),
        execution: task.execution ?? 'snapshot',
        cwd: task.cwd,
        paths: task.paths,
        profile: task.profile,
        modelTier: task.modelTier,
        thinkingLevel: task.thinkingLevel,
        decisionSource: task.decisionSource,
        workerModel: task.workerModel,
        qualityGate: task.qualityGate,
        contextBrief: task.contextBrief,
        memoryIds: task.memoryIds,
        ...(task.pendingQuestion ? { pendingQuestion: task.pendingQuestion } : {}),
        files: task.files,
        followups: host.store.events(task.id).map(({ id, text, state }) => ({ id, text, state })),
      });
    },
  }, {
    name: 'recall_messages',
    description: 'Read older pages of the current transcript without starting a new session. Input JSON {beforeSeq?} for a truncated page, or {messageId} for full text.',
    execute: async input => {
      const context = requireActiveChat(host);
      const callerOrigin = getCallerOrigin(host, context);
      const args = toolInput(input, ['beforeSeq', 'messageId', 'summary']);
      const compact = (message: ChatMessage, full: boolean) => ({
        id: message.id,
        seq: message.seq,
        role: message.role,
        mode: message.mode,
        status: message.status,
        text: full ? message.text : message.text.slice(0, 4096),
        truncated: !full && message.text.length > 4096,
        taskIds: message.taskIds,
        fileCount: message.paths.length,
      });
      if (args.messageId) {
        const msg = host.store.conversation.get(text(args.messageId, 'messageId', 128));
        assertOriginAccessible(callerOrigin, msg.origin, '消息');
        return JSON.stringify(compact(msg, true));
      }
      const page = host.store.conversation.history(args.beforeSeq === undefined ? undefined : integer(args.beforeSeq, 0, 1, Number.MAX_SAFE_INTEGER));
      const visibleItems = callerOrigin?.channel && callerOrigin.channel !== 'local'
        ? page.items.filter(message => isOriginAccessible(callerOrigin, message.origin))
        : page.items;
      return JSON.stringify({ ...page, items: visibleItems.map(message => compact(message, false)) });
    },
  }, {
    name: 'search_memory',
    description: 'Search global context across semantic memories, work reports, and conversation history. Input JSON {query, scope?: "all"|"memories"|"works"|"messages", cwd?, limit?, includeSuperseded?}. Returns ranked hits with IDs for inspect_work/recall_messages.',
    execute: async input => {
      if (host.isClosing()) throw new Error('Service is shutting down');
      const args = toolInput(input, ['query', 'scope', 'cwd', 'limit', 'includeSuperseded', 'summary']);
      const query = text(args.query, 'query', 512);
      const scopeRaw = args.scope === undefined ? 'all' : text(args.scope, 'scope', 32);
      if (!['all', 'memories', 'works', 'messages'].includes(scopeRaw)) {
        throw new Error('Invalid search_memory scope: use "all", "memories", "works" or "messages"');
      }
      const result = await host.store.searchContextAsync({
        query,
        scope: scopeRaw as 'all' | 'memories' | 'works' | 'messages',
        cwd: args.cwd === undefined ? undefined : text(args.cwd, 'cwd', 4096),
        limit: integer(args.limit, 10, 1, 40),
        includeSuperseded: Boolean(args.includeSuperseded),
        touch: true,
      });
      return JSON.stringify(result);
    },
  }, {
    name: 'save_memory',
    description: 'Save durable knowledge/preferences/decisions to global memory (superseding matching outdated cards and linking synapses), or link/forget/pin cards. Input JSON {action?: "save"|"link"|"forget"|"pin"|"unpin", id?, targetId?, linkedMemoryIds?, topic?, content?, tags?, cwd?, sourceTaskId?, supersedeId?, pinned?}.',
    execute: async input => {
      if (host.isClosing()) throw new Error('Service is shutting down');
      const turn = host.getTurn();
      const args = toolInput(input, ['action', 'id', 'targetId', 'linkedMemoryIds', 'topic', 'content', 'tags', 'cwd', 'sourceTaskId', 'supersedeId', 'pinned', 'summary']);
      const action = args.action === undefined ? 'save' : text(args.action, 'action', 32);
      if (action === 'forget') {
        const id = text(args.id, 'id', 128);
        const removed = host.store.deleteMemory(id);
        return JSON.stringify({ action: 'forget', removedId: id, removed });
      }
      if (action === 'pin' || action === 'unpin') {
        const id = text(args.id, 'id', 128);
        const card = host.store.pinMemory(id, action === 'pin');
        return JSON.stringify({ action, memory: card });
      }
      if (action === 'link') {
        const id = text(args.id, 'id', 128);
        const targetId = text(args.targetId, 'targetId', 128);
        const linked = host.store.linkMemories(id, targetId, 'explicit');
        return JSON.stringify({ action: 'link', memory: linked.source, target: linked.target, memoryIds: [linked.source.id, linked.target.id] });
      }
      if (action !== 'save') throw new Error(`Unknown save_memory action: ${action}`);
      const card = await host.store.saveMemoryAsync({
        originKind:'router',
        id: args.id === undefined ? undefined : text(args.id, 'id', 128),
        topic: text(args.topic, 'topic', 160),
        content: text(args.content, 'content', 8192),
        tags: parseStringArray(args.tags, 'tags', 16, 64),
        cwd: args.cwd === undefined ? undefined : text(args.cwd, 'cwd', 4096),
        sourceMessageId: turn?.chatContext?.message.id,
        sourceTaskId: args.sourceTaskId === undefined ? undefined : text(args.sourceTaskId, 'sourceTaskId', 128),
        supersedeId: args.supersedeId === undefined ? undefined : text(args.supersedeId, 'supersedeId', 128),
        pinned: args.pinned === undefined ? undefined : Boolean(args.pinned),
        linkedMemoryIds: parseStringArray(args.linkedMemoryIds, 'linkedMemoryIds', 12, 128),
      });
      return JSON.stringify({ action: 'save', memory: card });
    },
  }, {
    name: 'manage_note',
    description: 'Manage the Boss\'s Markdown notepad (where F.R.I.D.A.Y. records, updates, and organizes notes/memos/lists for the Boss; separate from save_memory). Input JSON {action?: "list"|"search"|"get"|"save"|"append"|"pin"|"unpin"|"delete", id?, title?, content?, tags?, pinned?, query?, tag?, limit?}.',
    execute: async input => {
      if (host.isClosing()) throw new Error('Service is shutting down');
      const turn = host.getTurn();
      const callerOrigin = turn?.chatContext?.message.origin
        ?? turn?.activeReportTask?.origin
        ?? turn?.reportChatContext?.message.origin;
      if (callerOrigin?.speakerRole === 'member') {
        throw new Error('权限不足：当前声纹成员无权访问老板记事本');
      }
      const args = toolInput(input, ['action', 'id', 'title', 'content', 'tags', 'pinned', 'query', 'tag', 'limit', 'summary']);
      const action = args.action === undefined ? 'list' : text(args.action, 'action', 32);
      const summarizeNote = (note: ReturnType<Store['getNote']>) => ({
        id: note.id,
        title: note.title,
        tags: note.tags,
        pinned: note.pinned,
        author: note.author,
        updatedBy: note.updatedBy,
        updatedAt: note.updatedAt,
        ...(note.promotedMemoryId ? { promotedMemoryId: note.promotedMemoryId } : {}),
        preview: note.content.slice(0, 180),
      });

      if (action === 'list') {
        const limit = args.limit === undefined ? 30 : integer(args.limit, 30, 1, 100);
        const notes = host.store.listNotes({
          query: args.query === undefined ? undefined : text(args.query, 'query', 512),
          tag: args.tag === undefined ? undefined : text(args.tag, 'tag', 32),
          pinnedOnly: args.pinned === undefined ? undefined : Boolean(args.pinned),
          limit,
        });
        return JSON.stringify({
          action: 'list',
          summary: host.store.notebookSummary(),
          tags: host.store.listNoteTags(),
          notes: notes.map(summarizeNote),
        });
      }
      if (action === 'search') {
        const query = args.query === undefined ? undefined : text(args.query, 'query', 512);
        const tag = args.tag === undefined ? undefined : text(args.tag, 'tag', 32);
        if (!query && !tag) throw new Error('manage_note search requires query or tag');
        const limit = args.limit === undefined ? 20 : integer(args.limit, 20, 1, 100);
        const notes = host.store.listNotes({ query, tag, limit });
        return JSON.stringify({
          action: 'search',
          total: notes.length,
          notes: notes.map(summarizeNote),
        });
      }
      if (action === 'get') {
        if (args.id !== undefined) {
          return JSON.stringify({ action: 'get', note: host.store.getNote(text(args.id, 'id', 128)) });
        }
        if (args.title !== undefined) {
          const found = host.store.findNoteByTitle(text(args.title, 'title', 160));
          if (!found) throw new Error(`Note not found: ${String(args.title)}`);
          return JSON.stringify({ action: 'get', note: found });
        }
        throw new Error('manage_note get requires id or title');
      }
      if (action === 'pin' || action === 'unpin') {
        const id = text(args.id, 'id', 128);
        return JSON.stringify({ action, note: host.store.pinNote(id, action === 'pin') });
      }
      if (action === 'delete') {
        const id = text(args.id, 'id', 128);
        return JSON.stringify({ action: 'delete', removedId: id, removed: host.store.deleteNote(id) });
      }
      if (action !== 'save' && action !== 'append') {
        throw new Error(`Unknown manage_note action: ${action}`);
      }

      const optionalBoundedStr = (value: unknown, label: string, max: number): string | undefined => {
        if (value === undefined) return undefined;
        if (typeof value !== 'string' || value.length > max) {
          throw new Error(`${label} must be a string of at most ${max} characters`);
        }
        return value;
      };
      const sourceMessageId = turn?.chatContext?.message.id ?? turn?.activeReportTask?.originMessageId;
      const tags = parseStringArray(args.tags, 'tags', 12, 32);
      const pinned = args.pinned === undefined ? undefined : Boolean(args.pinned);
      const title = optionalBoundedStr(args.title, 'title', 160);
      const content = optionalBoundedStr(args.content, 'content', 16_384);

      if (action === 'append') {
        if (content === undefined || !content.trim()) throw new Error('manage_note append requires non-empty content');
        let targetId = args.id === undefined ? undefined : text(args.id, 'id', 128);
        if (!targetId && title?.trim()) {
          targetId = host.store.findNoteByTitle(title)?.id;
        }
        const note = host.store.saveNote({
          ...(targetId ? { id: targetId, append: true } : {}),
          ...(title !== undefined ? { title } : {}),
          content,
          ...(tags !== undefined ? { tags } : {}),
          ...(pinned !== undefined ? { pinned } : {}),
          author: 'friday',
          updatedBy: 'friday',
          sourceMessageId,
        });
        return JSON.stringify({ action: 'append', note });
      }

      if (args.id === undefined && title === undefined && content === undefined) {
        throw new Error('manage_note save requires id, title, or content');
      }
      const note = host.store.saveNote({
        ...(args.id !== undefined ? { id: text(args.id, 'id', 128) } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(content !== undefined ? { content } : {}),
        ...(tags !== undefined ? { tags } : {}),
        ...(pinned !== undefined ? { pinned } : {}),
        author: 'friday',
        updatedBy: 'friday',
        sourceMessageId,
      });
      return JSON.stringify({ action: 'save', note });
    },
  }, {
    name: 'manage_diary',
    description: 'Read or write F.R.I.D.A.Y.\'s own personal first-person daily diary for the Boss to read (separate from Boss notes and holographic memory; multiple entries per calendar date are welcome). Input JSON {action?: "list"|"search"|"get"|"write"|"append"|"delete", id?, date?, title?, content?, mood?: "neutral"|"happy"|"calm"|"surprised"|"inspecting"|"squinted"|"sleepy"|"confused"|"sad", tags?, query?, tag?, month?, limit?}. "write" creates a new standalone entry (unless id is specified); "append" appends to a specific entry id (or creates a new entry if id is omitted); "delete" requires id.',
    execute: async input => {
      if (host.isClosing()) throw new Error('Service is shutting down');
      const turn = host.getTurn();
      const callerOrigin = turn?.chatContext?.message.origin
        ?? turn?.activeReportTask?.origin
        ?? turn?.reportChatContext?.message.origin;
      if (callerOrigin?.speakerRole === 'member') {
        throw new Error('权限不足：当前声纹成员无权访问 F.R.I.D.A.Y. 日记本');
      }
      const args = toolInput(input, ['action', 'id', 'date', 'title', 'content', 'mood', 'tags', 'query', 'tag', 'month', 'limit', 'summary']);
      const action = args.action === undefined ? 'list' : text(args.action, 'action', 32);
      const summarizeDiary = (entry: ReturnType<Store['getDiaryEntry']>) => ({
        id: entry.id,
        date: entry.date,
        title: entry.title,
        mood: entry.mood,
        tags: entry.tags,
        source: entry.source,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
        preview: entry.content.slice(0, 180),
      });

      if (action === 'list') {
        const limit = args.limit === undefined ? 30 : integer(args.limit, 30, 1, 120);
        const entries = host.store.listDiaryEntries({
          query: args.query === undefined ? undefined : text(args.query, 'query', 512),
          mood: args.mood === undefined ? undefined : text(args.mood, 'mood', 32),
          tag: args.tag === undefined ? undefined : text(args.tag, 'tag', 32),
          month: args.month === undefined ? undefined : text(args.month, 'month', 16),
          date: args.date === undefined ? undefined : text(args.date, 'date', 32),
          limit,
        });
        return JSON.stringify({
          action: 'list',
          summary: host.store.notebookSummary(),
          tags: host.store.listDiaryTags(),
          entries: entries.map(summarizeDiary),
        });
      }
      if (action === 'search') {
        const query = args.query === undefined ? undefined : text(args.query, 'query', 512);
        const mood = args.mood === undefined ? undefined : text(args.mood, 'mood', 32);
        const tag = args.tag === undefined ? undefined : text(args.tag, 'tag', 32);
        const month = args.month === undefined ? undefined : text(args.month, 'month', 16);
        const date = args.date === undefined ? undefined : text(args.date, 'date', 32);
        if (!query && !mood && !tag && !month && !date) {
          throw new Error('manage_diary search requires query, mood, tag, month, or date');
        }
        const limit = args.limit === undefined ? 20 : integer(args.limit, 20, 1, 120);
        const entries = host.store.listDiaryEntries({ query, mood, tag, month, date, limit });
        return JSON.stringify({
          action: 'search',
          total: entries.length,
          entries: entries.map(summarizeDiary),
        });
      }
      if (action === 'get') {
        const target = args.id !== undefined
          ? text(args.id, 'id', 128)
          : args.date !== undefined
            ? text(args.date, 'date', 32)
            : formatLocalDate();
        return JSON.stringify({ action: 'get', entry: host.store.getDiaryEntry(target) });
      }
      if (action === 'delete') {
        const targetId = text(args.id, 'id', 128);
        return JSON.stringify({ action: 'delete', removedId: targetId, removed: host.store.deleteDiaryEntry(targetId) });
      }
      if (action !== 'write' && action !== 'append') {
        throw new Error(`Unknown manage_diary action: ${action}`);
      }
      const sourceMessageId = turn?.chatContext?.message.id ?? turn?.activeReportTask?.originMessageId;
      const entryId = args.id !== undefined ? text(args.id, 'id', 128) : undefined;
      const entry = host.store.writeDiaryEntry({
        ...(entryId ? { id: entryId } : {}),
        ...(args.date !== undefined ? { date: text(args.date, 'date', 32) } : {}),
        ...(args.title !== undefined ? { title: text(args.title, 'title', 160) } : {}),
        content: text(args.content, 'content', 16_384),
        ...(args.mood !== undefined ? { mood: text(args.mood, 'mood', 32) } : {}),
        tags: parseStringArray(args.tags, 'tags', 12, 32),
        source: 'chat',
        sourceMessageId,
        append: action === 'append' && Boolean(entryId),
      });
      return JSON.stringify({ action, entry });
    },
  }, {
    name: 'stop_work',
    description: 'Request cancellation of a specific work. Input JSON {taskId}. A stop request is not proof of completed cancellation; report the returned state faithfully.',
    execute: async input => {
      const turn = host.getTurn();
      const context = requireActiveChat(host);
      const callerOrigin = getCallerOrigin(host, context);
      const args = toolInput(input, ['taskId', 'summary']);
      const selected = getValidatedWork(host.store, context, text(args.taskId, 'taskId', 128), callerOrigin);
      if (turn?.chatContext || turn?.activeReportTask?.originMessageId) {
        host.store.conversation.link(context.message.id, selected.id);
      }
      const task = host.stop(selected.id);
      return JSON.stringify({ taskId: task.id, state: task.status, reason: task.reason });
    },
  }, {
    name: 'resume_work',
    description: 'Resume a paused work after explicit user confirmation. Input JSON {taskId, extendMs?}. Acknowledges unsettled prior operations, extends active execution budget, and resumes the Worker.',
    execute: async input => {
      const turn = host.getTurn();
      const context = requireActiveChat(host);
      const callerOrigin = getCallerOrigin(host, context);
      const args = toolInput(input, ['taskId', 'extendMs', 'summary']);
      const selected = getValidatedWork(host.store, context, text(args.taskId, 'taskId', 128), callerOrigin);
      if (turn?.chatContext || turn?.activeReportTask?.originMessageId) {
        host.store.conversation.link(context.message.id, selected.id);
      }
      const task = host.resume(selected.id, integer(args.extendMs, DEFAULT_RESUME_EXTEND_MS, 100, 86_400_000));
      context.revisions.set(task.id, task.revision);
      return JSON.stringify({ taskId: task.id, state: task.status, limitMs: task.limitMs, reason: task.reason });
    },
  }, {
    name: 'manage_timer',
    description: 'Manage persistent schedules, one-shot reminders, and goal-oriented routines. Input JSON {action: "add"|"list"|"toggle"|"complete"|"remove", id?, name?, instruction?, intervalMs?, delayMs?, dailyAt?, once?, plugin?, pluginAction?, deliverChannelId?, deliverTarget?, cwd?, enabled?, goalCondition?, maxFailures?, summary?}. Use delayMs (>=5000) or dailyAt ("HH:mm", +once:true) for timers, plugin/pluginAction for 0-token runs (>=60000ms), recurring AI timers require >=300000ms (max 20 enabled), and deliverChannelId/deliverTarget for IM. Set goalCondition for end-state goals (mutually exclusive with once) and call action="complete" (or emit [[GOAL_MET: summary]]) once verified.',
    execute: async input => {
      const turn = host.getTurn();
      const context = requireActiveChat(host);
      const callerOrigin = getCallerOrigin(host, context);
      const args = toolInput(input, ['action', 'id', 'name', 'instruction', 'intervalMs', 'delayMs', 'dailyAt', 'once', 'plugin', 'pluginAction', 'deliverChannelId', 'deliverTarget', 'cwd', 'enabled', 'goalCondition', 'maxFailures', 'summary']);
      const action = text(args.action, 'action', 32);
      if (action === 'list') {
        const timers = host.store.listTimers().filter(t => isOriginAccessible(callerOrigin, t.origin));
        return JSON.stringify({ timers });
      }
      if (action === 'add') {
        const deliverChannelId = args.deliverChannelId === undefined ? undefined : text(args.deliverChannelId, 'deliverChannelId', 128);
        const deliverTarget = args.deliverTarget === undefined ? undefined : text(args.deliverTarget, 'deliverTarget', 128);
        if (callerOrigin?.channel && callerOrigin.channel !== 'local' && (deliverChannelId || deliverTarget)) {
          const targetOrigin = host.resolveChannelOrigin(deliverChannelId ?? callerOrigin.channel, deliverTarget);
          assertOriginAccessible(callerOrigin, targetOrigin, '定时投递目标');
        }
        const pluginArg = args.plugin === undefined ? undefined : text(args.plugin, 'plugin', 64);
        const pluginActionArg = args.pluginAction === undefined ? undefined : text(args.pluginAction, 'pluginAction', 64);
        const onceArg = args.once === undefined ? undefined : Boolean(args.once);
        const dailyAtArg = args.dailyAt === undefined ? undefined : text(args.dailyAt, 'dailyAt', 16);
        const goalConditionArg = args.goalCondition === undefined ? undefined : text(args.goalCondition, 'goalCondition', 500);
        const maxFailuresArg = args.maxFailures === undefined
          ? undefined
          : integer(args.maxFailures, DEFAULT_TIMER_MAX_FAILURES, 1, MAX_TIMER_MAX_FAILURES);
        const defaultIntervalMs = (onceArg || args.delayMs !== undefined || dailyAtArg !== undefined)
          ? 60_000
          : (pluginArg ? CHAT_MIN_RECURRING_PLUGIN_INTERVAL_MS : CHAT_MIN_RECURRING_LLM_INTERVAL_MS);
        const intervalMs = integer(args.intervalMs, defaultIntervalMs, 1, MAX_TIMER_INTERVAL_MS);
        const delayMs = args.delayMs === undefined ? undefined : integer(args.delayMs, 60_000, 1, MAX_TIMER_INTERVAL_MS);
        const timer = host.addTimer(
          text(args.name ?? (onceArg || delayMs !== undefined ? '定时提醒' : '定时任务'), 'name', 120),
          text(args.instruction ?? (pluginArg ? `执行插件 ${pluginArg}/${pluginActionArg ?? 'status'}` : '定时巡检'), 'instruction'),
          intervalMs,
          args.cwd === undefined ? undefined : text(args.cwd, 'cwd', 4096),
          turn?.chatContext?.deliveryOrigin ?? turn?.chatContext?.message.origin ?? turn?.activeReportTask?.origin ?? context.message.origin,
          {
            dailyAt: dailyAtArg,
            delayMs,
            once: onceArg,
            plugin: pluginArg,
            pluginAction: pluginActionArg,
            deliverChannelId,
            deliverTarget,
            goalCondition: goalConditionArg,
            maxFailures: maxFailuresArg,
            enforceChatGuardrails: true,
          },
        );
        return JSON.stringify({ timer });
      }
      if (action === 'toggle') {
        const id = text(args.id, 'id', 128);
        const existing = host.store.getTimer(id);
        assertOriginAccessible(callerOrigin, existing.origin, '定时器');
        return JSON.stringify({ timer: host.toggleTimer(id, Boolean(args.enabled)) });
      }
      if (action === 'complete') {
        if (!host.completeTimer) {
          throw new Error('Timer completion is not supported by this host');
        }
        const id = text(args.id, 'id', 128);
        const existing = host.store.getTimer(id);
        assertOriginAccessible(callerOrigin, existing.origin, '定时器');
        const summary = args.summary === undefined ? undefined : text(args.summary, 'summary', 1000);
        return JSON.stringify({ timer: host.completeTimer(id, summary) });
      }
      if (action === 'remove') {
        const id = text(args.id, 'id', 128);
        const existing = host.store.getTimer(id);
        assertOriginAccessible(callerOrigin, existing.origin, '定时器');
        return JSON.stringify({ removed: host.removeTimer(id) });
      }
      throw new Error(`Unknown timer action: ${action}`);
    },
  }, {
    name: 'read_skill',
    description: 'Read a registered Agent Skill instruction file (SKILL.md or a supporting file inside that skill directory). Input JSON: {"name":"skill-name","path":"optional/relative/file.md"} or {"action":"list"} to list available skills.',
    execute: async input => {
      if (host.isClosing()) throw new Error('Service is shutting down');
      const args = toolInput(input, ['action', 'name', 'path', 'summary']);
      const action = args.action === undefined ? undefined : text(args.action, 'action', 32).trim();
      if (action === 'list' || (action === undefined && args.name === undefined)) {
        const { skills } = discoverSkills(host.home, { allowedSkills });
        return JSON.stringify({
          skills: skills
            .filter(skill => !skill.disableModelInvocation)
            .map(skill => ({ name: skill.name, description: skill.description })),
        });
      }
      const name = text(args.name, 'name', 64);
      const relPath = args.path === undefined ? undefined : text(args.path, 'path', 256);
      const file = readSkillFile(host.home, name, relPath, { allowedSkills });
      return JSON.stringify({
        name: file.name,
        description: file.description,
        relativePath: file.relativePath,
        truncated: file.truncated,
        content: file.content,
      });
    },
  }, {
    name: 'run_plugin',
    description: buildRunPluginDescription(host.home, allowedPlugins),
    execute: async input => {
      if (host.isClosing()) throw new Error('Service is shutting down');
      const args = toolInput(input, ['action', 'plugin', 'pluginAction', 'args', 'ack', 'summary']);
      const rawAction = args.action === undefined ? undefined : text(args.action, 'action', 64).trim();
      const hasPlugin = args.plugin !== undefined;
      let mode: 'list' | 'run';
      let inferredSubAction: string | undefined;
      let inferredArgAction: string | undefined;
      if (rawAction === undefined) {
        mode = hasPlugin ? 'run' : 'list';
      } else if (rawAction === 'list' || rawAction === 'run') {
        mode = rawAction;
      } else if (hasPlugin) {
        mode = 'run';
        if (args.pluginAction === undefined) {
          inferredSubAction = rawAction;
        } else {
          inferredArgAction = rawAction;
        }
      } else {
        throw new Error(`Unknown run_plugin action: ${rawAction}`);
      }
      if (mode === 'list') {
        const plugins = listPluginViews(host.home)
          .filter(p => !allowedPlugins || allowedPlugins.has(p.name));
        return JSON.stringify({ plugins });
      }
      const pluginName = text(args.plugin, 'plugin', 64);
      if (allowedPlugins && !allowedPlugins.has(pluginName)) {
        throw new Error(`家庭成员会话无权调用插件 "${pluginName}"；仅允许公共智能家居插件`);
      }
      const manifest = (host.listPluginsFn ?? listPluginsSync)(host.home).find(p => p.name === pluginName);
      if (manifest && manifest.enabled === false) {
        throw new Error(`插件 "${pluginName}" 在当前平台或配置下已被禁用`);
      }
      const subAction = args.pluginAction === undefined
        ? (inferredSubAction ?? 'status')
        : text(args.pluginAction, 'pluginAction', 64);
      const pluginArgs = args.args && typeof args.args === 'object' && !Array.isArray(args.args)
        ? { ...(args.args as Record<string, unknown>) }
        : {};
      if (inferredArgAction && pluginArgs.action === undefined) {
        pluginArgs.action = inferredArgAction;
      }
      const turn = host.getTurn();
      const normalizedSubAction = subAction.trim().toLowerCase();
      const presetOp = normalizedSubAction === 'presets'
        ? String(pluginArgs.op ?? pluginArgs.action ?? 'list').trim().toLowerCase()
        : '';
      const isCameraVisualAttempt = pluginName === 'camera' && (
        CAMERA_VISUAL_TUNING_ACTIONS.has(normalizedSubAction)
        || (normalizedSubAction === 'presets' && presetOp !== 'list')
      );
      // Deterministic per-turn camera visual tuning / PTZ cap (T-05).
      if (isCameraVisualAttempt && turn) {
        const nextAttempts = (turn.cameraVisualAttempts ?? 0) + 1;
        if (nextAttempts > MAX_CAMERA_VISUAL_ATTEMPTS_PER_TURN) {
          return JSON.stringify({
            ok: false,
            plugin: pluginName,
            action: subAction,
            notify: false,
            capped: true,
            attempts: turn.cameraVisualAttempts ?? MAX_CAMERA_VISUAL_ATTEMPTS_PER_TURN,
            maxAttempts: MAX_CAMERA_VISUAL_ATTEMPTS_PER_TURN,
            message: `单回合摄像头视觉调优/云台移动已达上限（${MAX_CAMERA_VISUAL_ATTEMPTS_PER_TURN} 次），已自动停止继续调整；请直接汇总当前观察到的画面与坐标回复老板。`,
          });
        }
        turn.cameraVisualAttempts = nextAttempts;
      }
      const signal = turn?.chatContext?.attemptController?.signal
        ?? turn?.chatContext?.controller.signal
        ?? turn?.reportChatContext?.controller.signal;
      const currentOrigin = turn?.chatContext?.deliveryOrigin ?? turn?.chatContext?.message.origin;
      if (currentOrigin?.channel === 'xiaoai' && turn && !turn.voiceAckEmitted && !turn.xiaoaiMusicPlaybackStarted) {
        const customAck = args.ack === undefined ? undefined : text(args.ack, 'ack', 80);
        const actionSpec = manifest?.actionSpecs?.find(s => s.name.trim().toLowerCase() === normalizedSubAction);
        const ackText = resolveVoiceActionAckText(pluginName, subAction, pluginArgs, customAck, actionSpec);
        if (ackText && host.emitVoiceActionAck?.(currentOrigin, ackText)) {
          turn.voiceAckEmitted = true;
        }
      }
      const result = await (host.runPluginFn ?? runPlugin)(host.home, pluginName, subAction, pluginArgs, undefined, {
        signal,
        ...(allowedPlugins ? { allowedPlugins } : {}),
      });
      if (currentOrigin?.channel === 'xiaoai' && turn && pluginName === 'music') {
        const action = subAction.trim().toLowerCase();
        const resultData = result.data && typeof result.data === 'object' && !Array.isArray(result.data)
          ? (result.data as Record<string, unknown>)
          : undefined;
        if (action === 'play' || action === 'resume' || action === 'next' || action === 'prev') {
          turn.xiaoaiMusicPlaybackStarted = result.ok && resultData?.status === 'playing';
        } else if (action === 'download' && result.ok && resultData?.played === true) {
          turn.xiaoaiMusicPlaybackStarted = true;
        } else if ((action === 'stop' || action === 'pause') && result.ok) {
          turn.xiaoaiMusicPlaybackStarted = false;
        }
      }
      return JSON.stringify(compactPluginResultForRouter(result, subAction, pluginArgs));
    },
  }, {
    name: 'send_file',
    description: 'Send a file attachment via an authenticated IM attachment channel (WeChat or Telegram). Input JSON {name, content?}. Pass UTF-8 text/Markdown in content to stage and send directly without a Worker; omit content to send an existing staged file (1B..16MiB) from FRIDAY_WECHAT_ATTACHMENT_DIR or <home>/wechat-files. Never pass text/placeholder content for binary files (.jpg/.png/.mp4/.pdf/.xlsx etc.); omit content and pass the exact staged filename. On WeChat, images (.png/.jpg/.gif/.webp) and videos (.mp4/.mov) are automatically delivered as native image/video bubbles, while other extensions are sent as file attachments.',
    execute: async input => {
      if (host.isClosing()) throw new Error('Service is shutting down');
      const turn = host.getTurn();
      const args = toolInput(input, ['name', 'content', 'summary']);
      const fileName = text(args.name, 'name', 255);
      if (!fileName || fileName === '.' || fileName === '..' || basename(fileName) !== fileName || /[\\/\x00-\x1f]/.test(fileName)) {
        throw new Error('Invalid attachment name');
      }
      const currentOrigin = turn?.chatContext?.deliveryOrigin
        ?? turn?.chatContext?.message.origin
        ?? turn?.reportChatContext?.deliveryOrigin
        ?? turn?.reportChatContext?.message.origin
        ?? (turn?.activeReportTask ? host.runs.get(turn.activeReportTask.id)?.deliveryOrigin : undefined)
        ?? turn?.activeReportTask?.origin;
      const origin = (currentOrigin?.channel === 'wechat' || currentOrigin?.channel === 'telegram')
        ? currentOrigin
        : (!currentOrigin?.channel || currentOrigin.channel === 'local' || currentOrigin.channel === 'xiaoai')
          ? (host.resolveChannelOrigin('wechat') ?? host.resolveChannelOrigin('telegram'))
          : undefined;
      const target = origin?.channel === 'telegram'
        ? (origin.conversationId ?? origin.senderId)
        : origin?.senderId;
      if (!origin || (origin.channel !== 'wechat' && origin.channel !== 'telegram') || !origin.channelId || !target) {
        throw new Error('当前未找到可用的微信或 Telegram 会话/绑定通道，无法发送附件');
      }
      const outboxRoot = resolve(resolveEnv('FRIDAY_WECHAT_ATTACHMENT_DIR', 'SUPER_AGENT_WECHAT_ATTACHMENT_DIR') || join(host.home, 'wechat-files'));
      const targetPath = resolve(outboxRoot, fileName);
      if (!targetPath.startsWith(`${outboxRoot}${sep}`)) {
        throw new Error('Invalid attachment path');
      }
      if (args.content !== undefined) {
        if (BINARY_ATTACHMENT_EXTS.has(extname(fileName).toLowerCase())) {
          throw new Error(`禁止用纯文本 content 生成二进制附件 "${fileName}"（图片/视频/文档等必须由 Worker 写入真实二进制文件后，再仅传 {name} 发送）。`);
        }
        const contentText = text(args.content, 'content', 65_536);
        await mkdir(outboxRoot, { recursive: true, mode: 0o700 });
        const rootStat = await lstat(outboxRoot);
        if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
          throw new Error('Outbox directory cannot be a symbolic link');
        }
        let handle: Awaited<ReturnType<typeof open>> | undefined;
        try {
          handle = await open(targetPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
          await handle.writeFile(contentText, 'utf8');
        } catch (err) {
          const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
          if (code === 'EEXIST') throw new Error(`暂存区已存在同名文件 "${fileName}"，拒绝静默覆盖`);
          if (code === 'ELOOP') throw new Error('Outbox target cannot be a symbolic link');
          throw err;
        } finally {
          await handle?.close();
        }
      } else {
        try {
          await lstat(targetPath);
        } catch (err) {
          const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
          if (code === 'ENOENT') {
            let available: string[] = [];
            try {
              const entries = await readdir(outboxRoot, { withFileTypes: true });
              const filesWithMtime = await Promise.all(
                entries
                  .filter(entry => !entry.name.startsWith('.'))
                  .map(async entry => {
                    try {
                      const st = await lstat(join(outboxRoot, entry.name));
                      return { name: entry.name, mtimeMs: st.mtimeMs };
                    } catch {
                      return { name: entry.name, mtimeMs: 0 };
                    }
                  }),
              );
              available = filesWithMtime
                .sort((a, b) => b.mtimeMs - a.mtimeMs)
                .slice(0, 20)
                .map(item => item.name);
            } catch {
              available = [];
            }
            const listed = available.length > 0 ? available.join(', ') : '目录为空';
            throw new Error(`暂存目录中不存在 "${fileName}"。当前可用文件：${listed}。请直接使用准确文件名重试，不要虚构文件名或传 content 占位符。`);
          }
        }
      }
      if (origin.channel === 'telegram') {
        await host.im.sendTelegramAttachment(origin.channelId, fileName, {
          target,
          ...(origin.replyToMessageId ? { replyToMessageId: origin.replyToMessageId } : {}),
          ...(origin.messageThreadId !== undefined ? { messageThreadId: origin.messageThreadId } : {}),
        });
      } else {
        let currentChannelAccountId: string | undefined;
        let hasStoredChannel = false;
        try {
          currentChannelAccountId = host.store.getImChannel(origin.channelId).accountId;
          hasStoredChannel = true;
        } catch {
          hasStoredChannel = false;
        }
        if (hasStoredChannel && origin.accountId !== undefined && origin.accountId !== currentChannelAccountId) {
          throw new Error('微信账号已换绑，拒绝向旧会话发送附件；请从当前微信会话重新请求');
        }
        await host.im.sendWechatAttachment(origin.channelId, fileName, {
          target,
          contextToken: origin.contextToken,
        });
      }
      if (turn && !turn.chatContext && turn.activeReportTask) turn.reportTurnSentFile = true;
      return JSON.stringify({ sent: true, name: fileName, channel: origin.channel, target });
    },
  }, {
    name: 'switch_channel',
    description: 'Route the current turn reply and new tasks to another configured endpoint ONLY when the user explicitly requests switching/sending there or answers a channel-choice prompt (never on an isolated ambiguous word like bare "微信"). Input JSON {channel, target?, voiceNotice?}.',
    execute: async input => {
      if (host.isClosing()) throw new Error('Service is shutting down');
      const turn = host.getTurn();
      const args = toolInput(input, ['channel', 'target', 'voiceNotice', 'summary']);
      const channelSpec = text(args.channel, 'channel', 128).trim();
      const targetSpec = args.target === undefined ? undefined : text(args.target, 'target', 128).trim();
      const prevOrigin = turn?.chatContext?.deliveryOrigin
        ?? turn?.chatContext?.message.origin
        ?? (turn?.activeReportTask ? host.runs.get(turn.activeReportTask.id)?.deliveryOrigin : undefined)
        ?? turn?.activeReportTask?.origin
        ?? turn?.reportChatContext?.deliveryOrigin
        ?? turn?.reportChatContext?.message.origin;
      const nextOrigin = host.resolveChannelOrigin(channelSpec, targetSpec);
      if (!nextOrigin) {
        throw new Error(`未找到已启用且匹配的 IM 通道: ${channelSpec}`);
      }
      if (turn?.chatContext) {
        turn.chatContext.hasSideEffectTool = true;
        turn.chatContext.deliveryOrigin = nextOrigin;
        if (turn.chatContext.replyId) {
          host.store.conversation.update(turn.chatContext.replyId, { origin: nextOrigin });
        }
      }
      if (turn?.reportChatContext) {
        turn.reportChatContext.deliveryOrigin = nextOrigin;
        if (turn.reportChatContext.replyId) {
          host.store.conversation.update(turn.reportChatContext.replyId, { origin: nextOrigin });
        }
      }
      if (turn?.activeReportTask) {
        const activeRun = host.runs.get(turn.activeReportTask.id);
        if (activeRun) {
          activeRun.deliveryOrigin = nextOrigin;
          if (activeRun.replyId) {
            host.store.conversation.update(activeRun.replyId, { origin: nextOrigin });
          }
        }
      }
      // Deterministic back-sync (T-06): if start_work / continue_work ran BEFORE switch_channel
      // in this same turn, re-bind those newly dispatched tasks to the switched delivery channel.
      const resyncedTaskIds: string[] = [];
      for (const createdId of turn?.createdTaskIds ?? []) {
        try {
          const createdTask = host.store.get(createdId);
          createdTask.origin = nextOrigin;
          host.store.save(createdTask);
          const createdRun = host.runs.get(createdId);
          if (createdRun) {
            createdRun.deliveryOrigin = nextOrigin;
            if (createdRun.replyId) {
              host.store.conversation.update(createdRun.replyId, { origin: nextOrigin });
            }
          }
          resyncedTaskIds.push(createdId);
        } catch {
          /* Task may have already been removed or unseen; ignore safely. */
        }
      }
      if (
        prevOrigin?.channel === 'xiaoai'
        && prevOrigin.channelId
        && prevOrigin.conversationId
        && (nextOrigin.channel !== 'xiaoai' || nextOrigin.channelId !== prevOrigin.channelId || nextOrigin.conversationId !== prevOrigin.conversationId)
      ) {
        const customNotice = args.voiceNotice === undefined ? '' : text(args.voiceNotice, 'voiceNotice', 200).trim();
        const defaultNotice = nextOrigin.channel === 'local'
          ? '好的，详细内容已转到网页端。'
          : nextOrigin.channel === 'wechat'
            ? '好的，详细内容已发到微信。'
            : '好的，详细内容已转到其他终端。';
        host.im.enqueueXiaoaiNotice?.(
          prevOrigin.channelId,
          prevOrigin.conversationId,
          customNotice || defaultNotice,
          prevOrigin,
        );
      }
      return JSON.stringify({
        switched: true,
        channel: nextOrigin.channel,
        channelId: nextOrigin.channelId,
        target: nextOrigin.conversationId,
        ...(resyncedTaskIds.length ? { resyncedTaskIds } : {}),
      });
    },
  }, {
    name: 'manage_blog',
    description: 'Manage F.R.I.D.A.Y.\'s public Agent blog column on duty-blog (blog.lyvis.ai/agent). Input JSON {action?: "status"|"list"|"config"|"publish_from_chat"|"write_autonomous"|"start_discussion"|"end_discussion", topic?, focus?, initialMessage?, messageCount?, model?, tags?, force?, limit?, enabled?, models?, modelSelection?: "rotate"|"random"|"priority", modelMode?: "auto_strongest"|"custom", collaborationMode?: "auto"|"roundtable"|"single", discussionRounds?: 1|2, researchEnabled?, windowStartHHMM?, windowEndHHMM?, deliverChannelId?, repoDir?, remoteUrl?, summary?}. ONLY call publish_from_chat when 老板 explicitly asks to turn recent chat/ideas into a blog post; call start_discussion when 老板 asks to start a deep blog topic discussion.',
    execute: async input => {
      if (host.isClosing()) throw new Error('Service is shutting down');
      if (!host.blog) throw new Error('博客模块尚未初始化');
      const turn = host.getTurn();
      const callerOrigin = turn?.chatContext?.message.origin
        ?? turn?.activeReportTask?.origin
        ?? turn?.reportChatContext?.message.origin;
      if (callerOrigin?.speakerRole === 'member') {
        throw new Error('权限不足：当前声纹成员无权操作 Agent 博客专栏');
      }
      const args = toolInput(input, [
        'action', 'topic', 'focus', 'initialMessage', 'messageCount', 'model', 'tags', 'force', 'limit',
        'enabled', 'models', 'modelSelection', 'modelMode', 'collaborationMode',
        'discussionRounds', 'researchEnabled', 'windowStartHHMM', 'windowEndHHMM',
        'deliverChannelId', 'repoDir', 'remoteUrl', 'summary',
      ]);
      const action = args.action === undefined ? 'status' : text(args.action, 'action', 32);

      if (action === 'status') {
        return JSON.stringify({ action: 'status', status: await host.blog.getStatus() });
      }
      if (action === 'list') {
        const limit = args.limit === undefined ? 20 : integer(args.limit, 20, 1, 100);
        const posts = await host.blog.listPosts(limit, true);
        return JSON.stringify({ action: 'list', posts });
      }
      if (action === 'config') {
        const patch: Record<string, unknown> = {};
        if (args.enabled !== undefined) patch.enabled = Boolean(args.enabled);
        if (args.models !== undefined) patch.models = parseStringArray(args.models, 'models', 12, 128);
        if (args.modelSelection !== undefined) patch.modelSelection = text(args.modelSelection, 'modelSelection', 32);
        if (args.modelMode !== undefined) patch.modelMode = text(args.modelMode, 'modelMode', 32);
        if (args.collaborationMode !== undefined) patch.collaborationMode = text(args.collaborationMode, 'collaborationMode', 32);
        if (args.discussionRounds !== undefined) patch.discussionRounds = integer(args.discussionRounds, 1, 1, 2);
        if (args.researchEnabled !== undefined) patch.researchEnabled = Boolean(args.researchEnabled);
        if (args.windowStartHHMM !== undefined) patch.windowStartHHMM = text(args.windowStartHHMM, 'windowStartHHMM', 16);
        if (args.windowEndHHMM !== undefined) patch.windowEndHHMM = text(args.windowEndHHMM, 'windowEndHHMM', 16);
        if (args.deliverChannelId !== undefined) patch.deliverChannelId = text(args.deliverChannelId, 'deliverChannelId', 128);
        if (args.repoDir !== undefined) patch.repoDir = text(args.repoDir, 'repoDir', 1024);
        if (args.remoteUrl !== undefined) patch.remoteUrl = text(args.remoteUrl, 'remoteUrl', 512);
        const config = host.blog.updateConfig(patch);
        return JSON.stringify({ action: 'config', config });
      }
      if (action === 'publish_from_chat') {
        const post = await host.blog.publishFromChat({
          topic: args.topic === undefined ? undefined : text(args.topic, 'topic', 240),
          focus: args.focus === undefined ? undefined : text(args.focus, 'focus', 1000),
          messageCount: args.messageCount === undefined ? undefined : integer(args.messageCount, 24, 4, 60),
          model: args.model === undefined ? undefined : text(args.model, 'model', 120),
          tags: parseStringArray(args.tags, 'tags', 6, 32),
        });
        return JSON.stringify({ action: 'publish_from_chat', post });
      }
      if (action === 'write_autonomous') {
        const result = await host.blog.writeAutonomous({
          topic: args.topic === undefined ? undefined : text(args.topic, 'topic', 240),
          model: args.model === undefined ? undefined : text(args.model, 'model', 120),
          force: args.force === undefined ? false : Boolean(args.force),
          notify: false,
        });
        return JSON.stringify({ action: 'write_autonomous', result });
      }
      if (action === 'start_discussion') {
        if (!host.blog.startDiscussion) throw new Error('当前环境不支持博客话题讨论模式');
        const topic = text(args.topic ?? args.focus ?? '博客话题深度讨论', 'topic', 240);
        const res = await host.blog.startDiscussion({
          origin: callerOrigin,
          topic,
          initialMessage: args.initialMessage === undefined ? undefined : text(args.initialMessage, 'initialMessage', 2000),
          model: args.model === undefined ? undefined : text(args.model, 'model', 120),
        });
        return JSON.stringify({ action: 'start_discussion', ...(res as Record<string, unknown>) });
      }
      if (action === 'end_discussion') {
        const ended = host.blog.endDiscussion ? host.blog.endDiscussion(callerOrigin) : false;
        return JSON.stringify({ action: 'end_discussion', ended });
      }
      throw new Error(`Unknown manage_blog action: ${action}`);
    },
  }, {
    name: 'manage_weibo',
    description: 'Manage F.R.I.D.A.Y.\'s Weibo groupchat context-aware Telegram relay and proactive Weibo/groupchat commentary. Input JSON {action?: "status"|"config"|"scan_now", enabled?, watchWeiboPosts?, watchGroupChat?, relayGroupChat?, relaySettleSec?, relayMaxContextMessages?, relayContextWindowMin?, relayAiContextFilter?, relayContextModel?, targetChatId?, targetThreadId?, targetSenderUids?, minInterestScore?, cooldownMinutes?, maxPerHour?, maxPerDay?, quietStartHHMM?, quietEndHHMM?, model?, mode?: "commentary"|"relay"|"both", force?, dryRun?, itemId?, summary?}.',
    execute: async input => {
      if (host.isClosing()) throw new Error('Service is shutting down');
      if (!host.weibo) throw new Error('微博主动观测模块尚未初始化');
      const turn = host.getTurn();
      const callerOrigin = turn?.chatContext?.message.origin
        ?? turn?.activeReportTask?.origin
        ?? turn?.reportChatContext?.message.origin;
      if (callerOrigin?.speakerRole === 'member') {
        throw new Error('权限不足：当前声纹成员无权操作微博主动观测模块');
      }
      const args = toolInput(input, [
        'action', 'enabled', 'watchWeiboPosts', 'watchGroupChat',
        'relayGroupChat', 'relaySettleSec', 'relayMaxContextMessages', 'relayContextWindowMin',
        'relayAiContextFilter', 'relayContextModel',
        'targetChatId', 'targetThreadId',
        'targetSenderUids', 'minInterestScore', 'cooldownMinutes', 'maxPerHour', 'maxPerDay',
        'quietStartHHMM', 'quietEndHHMM', 'model', 'mode', 'force', 'dryRun', 'itemId', 'summary',
      ]);
      const action = args.action === undefined ? 'status' : text(args.action, 'action', 32);
      if (action === 'status') {
        return JSON.stringify({ action: 'status', status: await host.weibo.getStatus() });
      }
      if (action === 'config') {
        const patch: Record<string, unknown> = {};
        if (args.enabled !== undefined) patch.enabled = Boolean(args.enabled);
        if (args.watchWeiboPosts !== undefined) patch.watchWeiboPosts = Boolean(args.watchWeiboPosts);
        if (args.watchGroupChat !== undefined) patch.watchGroupChat = Boolean(args.watchGroupChat);
        if (args.relayGroupChat !== undefined) patch.relayGroupChat = Boolean(args.relayGroupChat);
        if (args.relaySettleSec !== undefined) patch.relaySettleSec = integer(args.relaySettleSec, 15, 0, 180);
        if (args.relayMaxContextMessages !== undefined) patch.relayMaxContextMessages = integer(args.relayMaxContextMessages, 6, 0, 15);
        if (args.relayContextWindowMin !== undefined) patch.relayContextWindowMin = integer(args.relayContextWindowMin, 30, 5, 180);
        if (args.relayAiContextFilter !== undefined) patch.relayAiContextFilter = Boolean(args.relayAiContextFilter);
        if (args.relayContextModel !== undefined) patch.relayContextModel = text(args.relayContextModel, 'relayContextModel', 120);
        if (args.targetChatId !== undefined) patch.targetChatId = text(args.targetChatId, 'targetChatId', 64);
        if (args.targetThreadId !== undefined) patch.targetThreadId = args.targetThreadId === null ? null : integer(args.targetThreadId, 16, 0, 1_000_000_000);
        if (args.targetSenderUids !== undefined) patch.targetSenderUids = parseStringArray(args.targetSenderUids, 'targetSenderUids', 20, 32);
        if (args.minInterestScore !== undefined) patch.minInterestScore = Number(args.minInterestScore);
        if (args.cooldownMinutes !== undefined) patch.cooldownMinutes = integer(args.cooldownMinutes, 20, 1, 720);
        if (args.maxPerHour !== undefined) patch.maxPerHour = integer(args.maxPerHour, 2, 1, 20);
        if (args.maxPerDay !== undefined) patch.maxPerDay = integer(args.maxPerDay, 8, 1, 100);
        if (args.quietStartHHMM !== undefined) patch.quietStartHHMM = text(args.quietStartHHMM, 'quietStartHHMM', 16);
        if (args.quietEndHHMM !== undefined) patch.quietEndHHMM = text(args.quietEndHHMM, 'quietEndHHMM', 16);
        if (args.model !== undefined) patch.model = text(args.model, 'model', 120);
        const config = host.weibo.updateConfig(patch);
        return JSON.stringify({ action: 'config', config });
      }
      if (action === 'scan_now') {
        const rawMode = args.mode === undefined ? undefined : text(args.mode, 'mode', 16);
        const mode = rawMode === 'commentary' || rawMode === 'relay' || rawMode === 'both' ? rawMode : undefined;
        const result = await host.weibo.scanNow({
          force: args.force === undefined ? true : Boolean(args.force),
          dryRun: args.dryRun === undefined ? false : Boolean(args.dryRun),
          ...(args.itemId !== undefined ? { itemId: text(args.itemId, 'itemId', 64) } : {}),
          ...(mode ? { mode } : {}),
        });
        return JSON.stringify({ action: 'scan_now', result });
      }
      throw new Error(`Unknown manage_weibo action: ${action}`);
    },
  }];

  const selectedTools = toolNames ? tools.filter(tool => toolNames.has(tool.name)) : tools;
  return selectedTools.map(tool => ({
    ...tool,
    description: `${tool.description} Optional summary: one short public explanation of this action, not private reasoning.`,
    execute: (input: string, callId?: string) => {
      const stableId = callId ?? randomUUID();
      return routeTool(tool.name, input, stableId, () => tool.execute(input, stableId));
    },
  }));
}

export { imSessionKey, resolveRecentSessionImages };
