import { createServer, type Socket } from 'node:net';
import { chmod, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import lockfile from 'proper-lockfile';
import { privateHome } from './files.js';
import { realFactory, offlineFactory } from './agent.js';
import { Coordinator } from './coordinator.js';
import { DEFAULT_RESUME_EXTEND_MS } from './orchestrator/worker-runner.js';
import { buildExecutionTraceBundle } from './execution-trace.js';
import { buildTaskDetail } from './mindmap/trace-parser.js';
import { buildMindmapSnapshot } from './mindmap-flow.js';
import { buildMcpStatusView } from './mcp.js';
import { listPluginViews, runPlugin } from './plugin.js';
import { buildSkillsStatusView, readSkillView } from './skills.js';
import { integer, REQUEST_LIMIT, RESPONSE_LIMIT, socketPath, text, type Response } from './protocol.js';
import type { UsagePrefsPatch } from './store.js';
import type { ThinkingLevel, UsageCurrency, UsageGranularity, WorkflowCandidate } from './view.js';
import type * as AmapGeoApi from '../plugins/_shared/amap-geo.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let cachedGeoModule: Promise<typeof AmapGeoApi> | undefined;

function loadAmapGeo(): Promise<typeof AmapGeoApi> {
  if (!cachedGeoModule) {
    const modUrl = pathToFileURL(resolve(REPO_ROOT, 'plugins', '_shared', 'amap-geo.mjs')).href;
    cachedGeoModule = import(modUrl) as Promise<typeof AmapGeoApi>;
  }
  return cachedGeoModule;
}

function parseUsageGranularity(raw: unknown): UsageGranularity {
  if (raw === undefined) return 'day';
  if (raw === 'day' || raw === 'week' || raw === 'month') return raw;
  throw new Error('granularity must be day, week, or month');
}

function parseUsageAnchorDate(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    throw new Error('anchorDate must be in YYYY-MM-DD format');
  }
  const [y, m, d] = raw.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== m || dt.getUTCDate() !== d) {
    throw new Error('anchorDate must be a valid calendar date');
  }
  return raw;
}

export interface ServiceOptions {
  home: string; mode: 'real' | 'offline'; offlineDelayMs?: number;
  provider?: string; model?: string; apiKey?: string;
  baseUrl?: string; routerModel?: string; workerModel?: string;
}
export async function serve(options: ServiceOptions): Promise<{ home: string; close(): Promise<void> }> {
  if (process.platform === 'win32') throw new Error('This implementation requires Unix sockets (macOS/Linux)');
  const home = await privateHome(options.home);
  const path = socketPath(home);
  if (Buffer.byteLength(path) > 100) throw new Error('Data directory path is too long for a Unix socket; use a shorter --home');
  let compromised = false;
  let coordinator: Coordinator | undefined;
  let shutdown: (() => Promise<void>) | undefined;
  const release = await lockfile.lock(home, {
    stale: 10_000, update: 2_000, retries: 0,
    onCompromised: () => { compromised = true; void shutdown?.(); },
  });
  const connections = new Set<Socket>();
  const handledSockets = new WeakSet<Socket>();
  const inFlightRequests = new Set<Promise<void>>();
  let shuttingDown = false;
  const server = createServer(socket => {
    if (shuttingDown || compromised) {
      socket.destroy();
      return;
    }
    connections.add(socket);
    let buffer = Buffer.alloc(0);
    let handled = false;
    const readDeadline = setTimeout(() => {
      if (!handled && !socket.destroyed) socket.destroy();
    }, 5_000);
    socket.on('close', () => {
      clearTimeout(readDeadline);
      connections.delete(socket);
    });
    socket.on('end', () => {
      if (!handled && !socket.destroyed) socket.destroy();
    });
    socket.on('error', () => {});
    const reply = (response: Response) => {
      let encoded = JSON.stringify(response) + '\n';
      if (Buffer.byteLength(encoded) > RESPONSE_LIMIT) encoded = JSON.stringify({ ok: false, error: 'Response exceeds limit' }) + '\n';
      if (!socket.destroyed) socket.end(encoded);
    };
    socket.on('data', chunk => {
      if (handled) return;
      if (buffer.length + chunk.length > REQUEST_LIMIT) {
        handled = true;
        handledSockets.add(socket);
        clearTimeout(readDeadline);
        reply({ ok: false, error: 'Request exceeds limit' });
        return;
      }
      buffer = Buffer.concat([buffer, chunk]);
      const newline = buffer.indexOf(10);
      if (newline === -1) return;
      handled = true;
      handledSockets.add(socket);
      clearTimeout(readDeadline);
      const pending = (async () => {
        if (compromised || !coordinator) throw new Error('Service does not own its instance lock');
        if (shuttingDown) throw new Error('Service is shutting down');
        const message: unknown = JSON.parse(buffer.subarray(0, newline).toString('utf8'));
        if (!message || typeof message !== 'object' || !('command' in message)) throw new Error('Invalid command');
        const command = message as Record<string, unknown>;
        const store = coordinator.store;
        switch (command.command) {
          case 'health': {
            const health = coordinator.health();
            return { mode: options.mode, pid: process.pid, status: health.executorAvailable ? 'ready' : 'degraded', ...health };
          }
          case 'view': return {
            ...coordinator.view(),
            modelHub: await coordinator.modelHub.getView(),
            usageToday: store.todayUsageSummary(),
          };
          case 'model-usage': {
            const granularity = parseUsageGranularity(command.granularity);
            const anchorDate = parseUsageAnchorDate(command.anchorDate);
            const tzOffsetMin = command.tzOffsetMin === undefined
              ? undefined
              : integer(command.tzOffsetMin, 0, -840, 840);
            return store.queryUsage({
              granularity,
              ...(anchorDate ? { anchorDate } : {}),
              ...(tzOffsetMin !== undefined ? { tzOffsetMin } : {}),
            });
          }
          case 'model-usage-prefs': {
            const patch: UsagePrefsPatch = {};
            if (command.currency !== undefined) {
              if (command.currency !== 'CNY' && command.currency !== 'USD') {
                throw new Error('currency must be CNY or USD');
              }
              patch.currency = command.currency;
            }
            if (command.usdToCnyRate !== undefined) {
              if (
                typeof command.usdToCnyRate !== 'number'
                || !Number.isFinite(command.usdToCnyRate)
                || command.usdToCnyRate < 0.1
                || command.usdToCnyRate > 100
              ) {
                throw new Error('usdToCnyRate must be a finite number between 0.1 and 100');
              }
              patch.usdToCnyRate = command.usdToCnyRate;
            }
            if (command.bgDailyBudgetUsd !== undefined) {
              if (command.bgDailyBudgetUsd === null) {
                patch.bgDailyBudgetUsd = null;
              } else if (
                typeof command.bgDailyBudgetUsd !== 'number'
                || !Number.isFinite(command.bgDailyBudgetUsd)
                || command.bgDailyBudgetUsd <= 0
              ) {
                throw new Error('bgDailyBudgetUsd must be a positive finite number or null');
              } else {
                patch.bgDailyBudgetUsd = command.bgDailyBudgetUsd;
              }
            }
            if (command.bgReserveRatio !== undefined) {
              if (command.bgReserveRatio === null) {
                patch.bgReserveRatio = null;
              } else if (
                typeof command.bgReserveRatio !== 'number'
                || !Number.isFinite(command.bgReserveRatio)
                || command.bgReserveRatio < 0.05
                || command.bgReserveRatio > 0.95
              ) {
                throw new Error('bgReserveRatio must be a finite number between 0.05 and 0.95, or null');
              } else {
                patch.bgReserveRatio = command.bgReserveRatio;
              }
            }
            return store.setUsagePrefs(patch);
          }
          case 'workflow-candidates': {
            let status: WorkflowCandidate['status'] | undefined;
            if (command.status !== undefined) {
              if (
                command.status !== 'pending'
                && command.status !== 'accepted'
                && command.status !== 'snoozed'
                && command.status !== 'dismissed'
              ) {
                throw new Error('Invalid workflow candidate status');
              }
              status = command.status;
            }
            return { items: coordinator.listWorkflowCandidates(status) };
          }
          case 'workflow-candidate-respond': {
            const id = text(command.id, 'id', 128);
            const rawStatus = command.status;
            if (rawStatus !== 'accepted' && rawStatus !== 'snoozed' && rawStatus !== 'dismissed') {
              throw new Error('status must be accepted, snoozed, or dismissed');
            }
            return { candidate: coordinator.respondWorkflowCandidate(id, rawStatus) };
          }
          case 'mindmap-detail': {
            if (command.memoryId) return { content: store.getMemory(text(command.memoryId, 'memoryId', 128)).content };
            if (command.taskId) {
              const task = store.get(text(command.taskId, 'taskId', 128));
              const events = store.conversation.structuredJournalForScopes([], [task.id]);
              const detail = buildTaskDetail(store, task, events, [], new Set(), new Map(), integer(command.offset, 0, 0, 1000000));
              return { steps: detail.workerSteps, total: detail.totalSteps };
            }
            const span = text(command.spanId, 'spanId', 512);
            const read = (seq: unknown) => seq == null ? {} : store.conversation.mindmapSpan(integer(seq, 0, 1, Number.MAX_SAFE_INTEGER), span);
            return { ...read(command.start), ...read(command.end) };
          }
          case 'mindmap': return await buildMindmapSnapshot(coordinator, {
            home,
            beforeSeq: command.before === undefined ? undefined : integer(command.before, 0, 1, Number.MAX_SAFE_INTEGER),
            limit: command.limit === undefined ? undefined : integer(command.limit, 120, 1, 200),
          });
          case 'model-hub': return await coordinator.modelHub.getView();
          case 'model-configure': return await coordinator.configureModels({
            providerId: command.providerId === undefined ? undefined : text(command.providerId, 'providerId', 64),
            providerName: command.providerName === undefined ? undefined : text(command.providerName, 'providerName', 80),
            enabled: command.enabled === undefined ? undefined : Boolean(command.enabled),
            apiKey: command.apiKey === undefined ? undefined : String(command.apiKey),
            clearApiKey: command.clearApiKey === undefined ? undefined : Boolean(command.clearApiKey),
            baseUrl: command.baseUrl === undefined ? undefined : String(command.baseUrl),
            customModels: Array.isArray(command.customModels) ? command.customModels.map(m => text(m, 'customModel', 128)) : undefined,
            selectedModels: Array.isArray(command.selectedModels)
              ? command.selectedModels.map(item => {
                  if (typeof item === 'string') return text(item, 'selectedModel', 128);
                  const entry = (item ?? {}) as Record<string, unknown>;
                  return {
                    id: text(entry.id, 'selectedModel.id', 128),
                    ...(Array.isArray(entry.thinkingLevels)
                      ? { thinkingLevels: entry.thinkingLevels.map(level => text(level, 'selectedModel.thinkingLevel', 16) as ThinkingLevel) }
                      : {}),
                  };
                })
              : undefined,
            routerProvider: command.routerProvider === undefined ? undefined : text(command.routerProvider, 'routerProvider', 64),
            routerModel: command.routerModel === undefined ? undefined : text(command.routerModel, 'routerModel', 128),
            workerProvider: command.workerProvider === undefined ? undefined : text(command.workerProvider, 'workerProvider', 64),
            fastModel: command.fastModel === undefined ? undefined : String(command.fastModel),
            balancedModel: command.balancedModel === undefined ? undefined : String(command.balancedModel),
            strongModel: command.strongModel === undefined ? undefined : String(command.strongModel),
            decisionEnabled: command.decisionEnabled === undefined ? undefined : Boolean(command.decisionEnabled),
            decisionApiKey: command.decisionApiKey === undefined ? undefined : String(command.decisionApiKey).slice(0, 512),
            clearDecisionApiKey: command.clearDecisionApiKey === undefined ? undefined : Boolean(command.clearDecisionApiKey),
            decisionBaseUrl: command.decisionBaseUrl === undefined ? undefined : String(command.decisionBaseUrl).slice(0, 512),
          });
          case 'model-probe': return await coordinator.modelHub.probe({
            provider: command.provider === undefined ? undefined : text(command.provider, 'provider', 64),
            model: text(command.model, 'model', 128),
            prompt: command.prompt === undefined ? undefined : text(command.prompt, 'prompt', 1024),
            apiKey: command.apiKey === undefined ? undefined : String(command.apiKey),
            baseUrl: command.baseUrl === undefined ? undefined : String(command.baseUrl),
          });
          case 'model-fetch': return await coordinator.modelHub.fetchModels({
            providerId: text(command.providerId ?? command.provider, 'providerId', 64),
            apiKey: command.apiKey === undefined ? undefined : String(command.apiKey),
            baseUrl: command.baseUrl === undefined ? undefined : String(command.baseUrl),
          });
          case 'geo-status': {
            const geo = await loadAmapGeo();
            return geo.getSystemGeoStatus({ homeDir: home });
          }
          case 'geo-configure': {
            const geo = await loadAmapGeo();
            return await geo.saveSystemGeoConfig({
              homeDir: home,
              amapKey: command.amapKey === undefined ? undefined : String(command.amapKey).slice(0, 256),
              clearAmapKey: command.clearAmapKey === undefined ? undefined : Boolean(command.clearAmapKey),
            });
          }
          case 'geo-probe': {
            const geo = await loadAmapGeo();
            return await geo.probeAmapKey({
              homeDir: home,
              amapKey: command.amapKey === undefined ? undefined : String(command.amapKey).slice(0, 256),
            });
          }
          case 'chat': {
            const files = command.files ?? [];
            if (!Array.isArray(files) || !files.every(file => typeof file === 'string')) throw new Error('files must be a string array');
            return coordinator.chat(text(command.requestId, 'requestId', 128), text(command.text, 'text'), files.map(file => text(file, 'file path', 4096)));
          }
          case 'chat-stop': return coordinator.stopReply(text(command.messageId, 'messageId', 128));
          case 'message': return store.conversation.get(text(command.messageId, 'messageId', 128));
          case 'messages': {
            const rawIds = command.ids ?? command.messageIds;
            if (!Array.isArray(rawIds)) throw new Error('ids must be an array');
            if (rawIds.length > 200) throw new Error('ids must contain at most 200 items');
            const seen = new Set<string>();
            const items: Array<ReturnType<typeof store.conversation.get>> = [];
            for (const rawId of rawIds) {
              const id = text(rawId, 'messageId', 128);
              if (seen.has(id)) continue;
              seen.add(id);
              try { items.push(store.conversation.get(id)); }
              catch { /* Skip missing or removed messages in batch lookup */ }
            }
            return items;
          }
          case 'history': return store.conversation.history(command.before === undefined ? undefined : integer(command.before, 0, 1, Number.MAX_SAFE_INTEGER));
          case 'trace': return store.conversation.trace({
            messageId: command.messageId === undefined ? undefined : text(command.messageId, 'messageId', 128),
            taskId: command.taskId === undefined ? undefined : text(command.taskId, 'taskId', 128),
          }, command.after === undefined ? undefined : integer(command.after, 0, 0, Number.MAX_SAFE_INTEGER),
            command.before === undefined ? undefined : integer(command.before, 0, 0, Number.MAX_SAFE_INTEGER));
          case 'execution-trace': return buildExecutionTraceBundle(store, {
            taskId: command.taskId === undefined ? undefined : text(command.taskId, 'taskId', 128),
            messageId: command.messageId === undefined ? undefined : text(command.messageId, 'messageId', 128),
            limit: command.limit === undefined ? undefined : integer(command.limit, 1200, 50, 2500),
          });
          case 'updates': {
            const after = integer(command.after, 0, 0, Number.MAX_SAFE_INTEGER);
            const events = store.conversation.trace({}, after);
            return { events, cursor: events.at(-1)?.seq ?? after, head: store.conversation.latestSeq() };
          }
          case 'operation': {
            const taskId = text(command.taskId, 'taskId', 128);
            store.get(taskId);
            const operation = store.operationById(text(command.operationId, 'operationId', 128), taskId);
            if (!operation) throw new Error('Operation not found');
            return operation;
          }
          case 'submit': {
            if (command.files === undefined) command.files = [];
            if (!Array.isArray(command.files) || !command.files.every(file => typeof file === 'string')) throw new Error('files must be a string array');
            return coordinator.submit(text(command.requestId, 'requestId', 128), text(command.prompt, 'prompt'),
              command.files.map(file => text(file, 'file path', 4096)), integer(command.limitMs, 600_000, 100, 86_400_000));
          }
          case 'followup': return coordinator.followup(text(command.taskId, 'taskId', 128), text(command.requestId, 'requestId', 128), text(command.text, 'text'));
          case 'stop': return coordinator.stop(text(command.taskId, 'taskId', 128));
          case 'resume': return coordinator.resume(text(command.taskId, 'taskId', 128), integer(command.limitMs, DEFAULT_RESUME_EXTEND_MS, 100, 86_400_000));
          case 'timer-list': return store.listTimers();
          case 'timer-add': return coordinator.addTimer(
            text(command.name ?? (command.once || command.delayMs !== undefined ? '定时提醒' : '定时任务'), 'name', 120),
            text(command.instruction ?? (command.plugin ? `执行插件 ${String(command.plugin)}/${String(command.pluginAction ?? 'status')}` : '定时巡检'), 'instruction'),
            integer(command.intervalMs, 60_000, 500, 604_800_000),
            command.cwd === undefined ? undefined : text(command.cwd, 'cwd', 4096),
            undefined,
            {
              dailyAt: command.dailyAt === undefined ? undefined : text(command.dailyAt, 'dailyAt', 16),
              delayMs: command.delayMs === undefined ? undefined : integer(command.delayMs, 60_000, 500, 604_800_000),
              once: command.once === undefined ? undefined : Boolean(command.once),
              plugin: command.plugin === undefined ? undefined : text(command.plugin, 'plugin', 64),
              pluginAction: command.pluginAction === undefined ? undefined : text(command.pluginAction, 'pluginAction', 64),
              deliverChannelId: command.deliverChannelId === undefined ? undefined : text(command.deliverChannelId, 'deliverChannelId', 128),
              deliverTarget: command.deliverTarget === undefined ? undefined : text(command.deliverTarget, 'deliverTarget', 128),
              goalCondition: command.goalCondition === undefined ? undefined : text(command.goalCondition, 'goalCondition', 500),
              maxFailures: command.maxFailures === undefined ? undefined : integer(command.maxFailures, 5, 1, 100),
            },
          );
          case 'timer-toggle': {
            const id = text(command.id, 'id', 128);
            const enabled = command.enabled === undefined ? !store.getTimer(id).enabled : Boolean(command.enabled);
            return coordinator.toggleTimer(id, enabled);
          }
          case 'timer-complete': return coordinator.completeTimer(
            text(command.id, 'id', 128),
            command.summary === undefined ? undefined : text(command.summary, 'summary', 1000),
          );
          case 'timer-remove': return { removed: coordinator.removeTimer(text(command.id, 'id', 128)) };
          case 'plugin-list': return listPluginViews(home);
          case 'skills-mcp-status': {
            const skills = buildSkillsStatusView(home);
            const mcp = await buildMcpStatusView(home, { probe: Boolean(command.probe) });
            return {
              skills: skills.skills,
              skillDiagnostics: skills.diagnostics,
              mcp,
            };
          }
          case 'skill-read': return readSkillView(
            home,
            text(command.name, 'name', 64),
            command.path === undefined ? undefined : text(command.path, 'path', 256),
          );
          case 'plugin-run': return await runPlugin(
            home,
            text(command.plugin, 'plugin', 64),
            command.action === undefined ? 'status' : text(command.action, 'action', 64),
            command.args && typeof command.args === 'object' && !Array.isArray(command.args) ? command.args as Record<string, unknown> : {},
            command.timeoutMs === undefined ? undefined : integer(command.timeoutMs, 30_000, 500, 300_000),
          );
          case 'memory-list': return store.listMemories({
            includeSuperseded: Boolean(command.includeSuperseded),
            cwd: command.cwd === undefined ? undefined : text(command.cwd, 'cwd', 4096),
            topic: command.topic === undefined ? undefined : text(command.topic, 'topic', 160),
            limit: integer(command.limit, 100, 1, 500),
          });
          case 'memory-search': {
            const scope = command.scope === undefined ? 'all' : text(command.scope, 'scope', 32);
            if (!['all', 'memories', 'works', 'messages'].includes(scope)) throw new Error('Invalid search scope');
            return await store.searchContextAsync({
              query: text(command.query, 'query', 512),
              scope: scope as 'all' | 'memories' | 'works' | 'messages',
              cwd: command.cwd === undefined ? undefined : text(command.cwd, 'cwd', 4096),
              limit: integer(command.limit, 12, 1, 50),
              includeSuperseded: Boolean(command.includeSuperseded),
            });
          }
          case 'memory-health': return command.id ? store.memories.inspect(String(command.id))
            : command.diff ? store.memories.ledger.diff(Number(command.diff))
            : command.history ? store.memories.ledger.history(Number(command.before)||undefined) : store.memories.health();
          case 'memory-govern': return store.memories.govern(command);
          case 'memory-save': return await store.saveMemoryAsync({
            originKind:'manual',
            id: command.id === undefined ? undefined : text(command.id, 'id', 128),
            topic: text(command.topic, 'topic', 160),
            content: text(command.content, 'content', 8192),
            tags: Array.isArray(command.tags) ? command.tags.map(tag => text(tag, 'tag', 64)) : undefined,
            cwd: command.cwd === undefined ? undefined : text(command.cwd, 'cwd', 4096),
            sourceTaskId: command.sourceTaskId === undefined ? undefined : text(command.sourceTaskId, 'sourceTaskId', 128),
            supersedeId: command.supersedeId === undefined ? undefined : text(command.supersedeId, 'supersedeId', 128),
            pinned: command.pinned === undefined ? undefined : Boolean(command.pinned),
            linkedMemoryIds: Array.isArray(command.linkedMemoryIds) ? command.linkedMemoryIds.map(id => text(id, 'linkedMemoryId', 128)) : undefined,
          });
          case 'memory-link': return store.linkMemories(
            text(command.id, 'id', 128),
            text(command.targetId, 'targetId', 128),
            'explicit',
          );
          case 'memory-pin': return store.pinMemory(text(command.id, 'id', 128), command.pinned === undefined ? true : Boolean(command.pinned));
          case 'memory-remove': return { removed: store.deleteMemory(text(command.id, 'id', 128)) };
          case 'note-list': return {
            items: store.listNotes({
              query: command.query === undefined ? undefined : text(command.query, 'query', 512),
              tag: command.tag === undefined ? undefined : text(command.tag, 'tag', 32),
              pinnedOnly: command.pinnedOnly === undefined ? undefined : Boolean(command.pinnedOnly),
              limit: integer(command.limit, 200, 1, 500),
            }),
            tags: store.listNoteTags(),
            summary: store.notebookSummary(),
          };
          case 'note-get': return store.getNote(text(command.id, 'id', 128));
          case 'note-save': {
            const boundedOptional = (value: unknown, name: string, max: number): string | undefined => {
              if (value === undefined) return undefined;
              if (typeof value !== 'string' || value.length > max) {
                throw new Error(`${name} must be a string of at most ${max} characters`);
              }
              return value;
            };
            const id = command.id === undefined ? undefined : text(command.id, 'id', 128);
            const title = boundedOptional(command.title, 'title', 160);
            const content = boundedOptional(command.content, 'content', 16_384);
            if (id === undefined && title === undefined && content === undefined) {
              throw new Error('note-save requires id, title, or content');
            }
            const tags = command.tags === undefined
              ? undefined
              : Array.isArray(command.tags)
                ? command.tags.map(tag => text(tag, 'tag', 32))
                : (() => { throw new Error('tags must be a string array'); })();
            const author = command.author === 'friday' || command.author === 'user' ? command.author : undefined;
            const updatedBy = command.updatedBy === 'friday' || command.updatedBy === 'user' ? command.updatedBy : undefined;
            const expectedUpdatedAt = command.expectedUpdatedAt === undefined
              ? undefined
              : integer(command.expectedUpdatedAt, 0, 0, Number.MAX_SAFE_INTEGER);
            const note = store.saveNote({
              id,
              title,
              content,
              tags,
              pinned: command.pinned === undefined ? undefined : Boolean(command.pinned),
              append: command.append === undefined ? undefined : Boolean(command.append),
              author,
              updatedBy,
              expectedUpdatedAt,
            });
            return { note, summary: store.notebookSummary() };
          }
          case 'note-pin': {
            const note = store.pinNote(
              text(command.id, 'id', 128),
              command.pinned === undefined ? true : Boolean(command.pinned),
            );
            return { note, summary: store.notebookSummary() };
          }
          case 'note-remove': return {
            removed: store.deleteNote(text(command.id, 'id', 128)),
            summary: store.notebookSummary(),
          };
          case 'note-promote-memory': {
            const result = await store.promoteNoteToMemory(text(command.id, 'id', 128));
            return { ...result, summary: store.notebookSummary() };
          }
          case 'diary-list': return {
            items: store.listDiaryEntries({
              query: command.query === undefined ? undefined : text(command.query, 'query', 512),
              mood: command.mood === undefined ? undefined : text(command.mood, 'mood', 32),
              tag: command.tag === undefined ? undefined : text(command.tag, 'tag', 32),
              month: command.month === undefined ? undefined : text(command.month, 'month', 16),
              date: command.date === undefined ? undefined : text(command.date, 'date', 32),
              limit: integer(command.limit, 200, 1, 500),
            }),
            tags: store.listDiaryTags(),
            months: store.listDiaryMonths(),
            summary: store.notebookSummary(),
          };
          case 'diary-get': return store.getDiaryEntry(text(command.id ?? command.date, 'id or date', 128));
          case 'diary-remove': return {
            removed: store.deleteDiaryEntry(text(command.id, 'id', 128)),
            summary: store.notebookSummary(),
          };
          case 'im-list': return coordinator.im.listChannels();
          case 'im-save': {
            const platform = text(command.platform, 'platform', 32);
            if (!['telegram', 'dingtalk', 'wechat', 'xiaoai'].includes(platform)) throw new Error('Invalid IM platform');
            const telegramMentionExempt = command.telegramMentionExempt;
            if (telegramMentionExempt !== undefined
              && (!Array.isArray(telegramMentionExempt) || !telegramMentionExempt.every(rule => typeof rule === 'string'))) {
              throw new Error('telegramMentionExempt must be a string array');
            }
            let quietHours: { enabled: boolean; start: string; end: string } | null | undefined;
            if (command.quietHours === null) {
              quietHours = null;
            } else if (command.quietHours !== undefined) {
              if (typeof command.quietHours !== 'object' || Array.isArray(command.quietHours)) {
                throw new Error('quietHours must be an object');
              }
              const qh = command.quietHours as Record<string, unknown>;
              quietHours = {
                enabled: Boolean(qh.enabled),
                start: typeof qh.start === 'string' ? qh.start : '23:00',
                end: typeof qh.end === 'string' ? qh.end : '07:00',
              };
            }
            return coordinator.im.saveChannel({
              id: command.id === undefined ? undefined : text(command.id, 'id', 128),
              platform: platform as 'telegram' | 'dingtalk' | 'wechat' | 'xiaoai',
              name: text(command.name, 'name', 120),
              enabled: command.enabled === undefined ? undefined : Boolean(command.enabled),
              notifyAll: command.notifyAll === undefined ? undefined : Boolean(command.notifyAll),
              botToken: command.botToken === undefined ? undefined : String(command.botToken),
              accountId: command.accountId === undefined ? undefined : String(command.accountId),
              webhookUrl: command.webhookUrl === undefined ? undefined : String(command.webhookUrl),
              secret: command.secret === undefined ? undefined : String(command.secret),
              defaultTarget: command.defaultTarget === undefined ? undefined : String(command.defaultTarget),
              allowedSenders: Array.isArray(command.allowedSenders) ? command.allowedSenders.map(s => String(s)) : undefined,
              telegramMentionExempt,
              apiBase: command.apiBase === undefined ? undefined : String(command.apiBase),
              cdnBaseUrl: command.cdnBaseUrl === undefined ? undefined : String(command.cdnBaseUrl),
              readLinks: command.readLinks === undefined ? undefined : Boolean(command.readLinks),
              ...(quietHours !== undefined ? { quietHours } : {}),
              pollIntervalMs: command.pollIntervalMs === undefined ? undefined : integer(command.pollIntervalMs, 1500, 100, 300_000),
            });
          }
          case 'im-allow-sender': return coordinator.im.allowSender(
            text(command.id, 'id', 128),
            text(command.senderId, 'senderId', 256),
          );
          case 'im-dismiss-stranger': return coordinator.im.dismissRejectedSender(
            text(command.id, 'id', 128),
            command.senderId === undefined ? undefined : text(command.senderId, 'senderId', 256),
          );
          case 'im-toggle': {
            const id = text(command.id, 'id', 128);
            const enabled = command.enabled === undefined ? !store.getImChannel(id).enabled : Boolean(command.enabled);
            return coordinator.im.toggleChannel(id, enabled);
          }
          case 'im-remove': return { removed: coordinator.im.removeChannel(text(command.id, 'id', 128)) };
          case 'im-test': return await coordinator.im.testChannel(text(command.id, 'id', 128), command.text === undefined ? undefined : String(command.text));
          case 'im-wechat-qr-start': return await coordinator.im.startWechatQrLogin({
            id: command.id === undefined ? undefined : text(command.id, 'id', 128),
            name: command.name === undefined ? undefined : text(command.name, 'name', 120),
            apiBase: command.apiBase === undefined ? undefined : String(command.apiBase),
            notifyAll: command.notifyAll === undefined ? undefined : Boolean(command.notifyAll),
            allowedSenders: Array.isArray(command.allowedSenders) ? command.allowedSenders.map(s => String(s)) : undefined,
            newAccount: command.newAccount === undefined ? undefined : Boolean(command.newAccount),
          });
          case 'im-wechat-qr-status': return await coordinator.im.pollWechatQrLogin(
            text(command.sessionId, 'sessionId', 256),
            command.verifyCode === undefined ? undefined : String(command.verifyCode).slice(0, 64),
          );
          case 'im-telegram-quick': {
            const botToken = text(command.botToken, 'botToken', 512).trim();
            const optionalText = (val: unknown, name: string, max: number): string | undefined => {
              if (val === undefined) return undefined;
              if (typeof val !== 'string' || val.length > max) {
                throw new Error(`${name} must be a string of at most ${max} characters`);
              }
              const trimmed = val.trim();
              return trimmed || undefined;
            };
            let allowedSenders: string[] | undefined;
            if (command.allowedSenders !== undefined) {
              if (!Array.isArray(command.allowedSenders) || !command.allowedSenders.every(s => typeof s === 'string')) {
                throw new Error('allowedSenders must be a string array');
              }
              allowedSenders = command.allowedSenders.map(s => s.trim()).filter(Boolean);
            }
            return await coordinator.im.quickConnectTelegram({
              botToken,
              id: optionalText(command.id, 'id', 128),
              name: optionalText(command.name, 'name', 120),
              defaultTarget: optionalText(command.defaultTarget, 'defaultTarget', 256),
              apiBase: optionalText(command.apiBase, 'apiBase', 1024),
              notifyAll: command.notifyAll === undefined ? undefined : Boolean(command.notifyAll),
              ...(allowedSenders !== undefined ? { allowedSenders } : {}),
            });
          }
          case 'im-telegram-sync-commands':
            return await coordinator.im.syncTelegramCommands(text(command.id, 'id', 128));
          case 'im-webhook': return await coordinator.im.handleWebhook(
            text(command.channelId, 'channelId', 128),
            text(command.method ?? 'POST', 'method', 16),
            new URLSearchParams(typeof command.query === 'string' ? command.query : ''),
            (command.headers && typeof command.headers === 'object' && !Array.isArray(command.headers) ? command.headers : {}) as Record<string, string | string[] | undefined>,
            typeof command.rawBody === 'string' ? command.rawBody : '',
          );
          case 'voice-status': return coordinator.im.getVoiceprintStatus();
          case 'voice-config': {
            const patch: Parameters<typeof coordinator.im.configureVoiceprint>[0] = {};
            if (command.enabled !== undefined) patch.enabled = Boolean(command.enabled);
            if (command.threshold !== undefined) {
              const num = Number(command.threshold);
              if (!Number.isFinite(num) || num < 0.1 || num > 0.95) {
                throw new Error('threshold must be between 0.1 and 0.95');
              }
              patch.threshold = num;
            }
            if (command.wakePrecheck !== undefined) patch.wakePrecheck = Boolean(command.wakePrecheck);
            if (command.renameTarget !== undefined && command.renameName !== undefined) {
              patch.rename = {
                target: text(command.renameTarget, 'renameTarget', 120),
                name: text(command.renameName, 'renameName', 40),
              };
            }
            if (command.roleTarget !== undefined && (command.role === 'owner' || command.role === 'member')) {
              patch.role = {
                target: text(command.roleTarget, 'roleTarget', 120),
                role: command.role,
              };
            }
            return coordinator.im.configureVoiceprint(patch);
          }
          case 'voice-remove': return coordinator.im.removeVoiceprint(text(command.target, 'target', 120));
          case 'voice-clear': return coordinator.im.clearVoiceprints();
          case 'tv-remote-voice-phase': {
            const phase = command.phase === 'listening' || command.phase === 'idle' ? command.phase : undefined;
            if (!phase) throw new Error('tv-remote-voice-phase requires phase: "listening" | "idle"');
            return await coordinator.im.handleTvRemoteVoicePhase(phase, {
              channelId: typeof command.channelId === 'string' && command.channelId.trim() ? text(command.channelId, 'channelId', 128).trim() : undefined,
              targetId: typeof command.targetId === 'string' && command.targetId.trim() ? text(command.targetId, 'targetId', 128).trim() : undefined,
            });
          }
          case 'tv-remote-voice-utterance': {
            const mode = command.mode === 'hands_free' || command.mode === 'ptt' ? command.mode : 'ptt';
            return coordinator.im.handleTvRemoteVoiceUtterance({
              pcmPath: text(command.pcmPath, 'pcmPath', 512),
              sampleRate: integer(command.sampleRate, 16_000, 8_000, 48_000),
              durationMs: integer(command.durationMs, 0, 0, 120_000),
              mode,
              frames: integer(command.frames, 0, 0, 20_000),
              syncCount: integer(command.syncCount, 0, 0, 20_000),
              syncExact: integer(command.syncExact, 0, 0, 20_000),
              syncResyncs: integer(command.syncResyncs, 0, 0, 20_000),
              channelId: typeof command.channelId === 'string' && command.channelId.trim() ? text(command.channelId, 'channelId', 128).trim() : undefined,
              targetId: typeof command.targetId === 'string' && command.targetId.trim() ? text(command.targetId, 'targetId', 128).trim() : undefined,
            });
          }
          case 'voice-enroll-start': return await coordinator.im.startVoiceprintEnrollment({
            name: command.name === undefined ? undefined : text(command.name, 'name', 40),
            role: command.role === 'owner' || command.role === 'member' ? command.role : undefined,
            mode: command.mode === 'append' ? 'append' : 'replace',
            channelId: command.channelId === undefined ? undefined : text(command.channelId, 'channelId', 128),
            targetId: command.targetId === undefined ? undefined : text(command.targetId, 'targetId', 128),
          });
          case 'voice-enroll-status': return coordinator.im.getVoiceprintEnrollmentStatus(
            text(command.sessionId, 'sessionId', 128),
          );
          case 'voice-enroll-cancel': return coordinator.im.cancelVoiceprintEnrollment(
            command.sessionId === undefined ? undefined : text(command.sessionId, 'sessionId', 128),
          );
          case 'blog-status': return await coordinator.getAgentBlogStatus();
          case 'blog-configure': {
            const patch: Record<string, unknown> = {};
            if (command.enabled !== undefined) patch.enabled = Boolean(command.enabled);
            if (command.modelMode !== undefined) patch.modelMode = text(command.modelMode, 'modelMode', 32);
            if (command.modelSelection !== undefined) patch.modelSelection = text(command.modelSelection, 'modelSelection', 32);
            if (command.collaborationMode !== undefined) patch.collaborationMode = text(command.collaborationMode, 'collaborationMode', 32);
            if (command.discussionRounds !== undefined) patch.discussionRounds = integer(command.discussionRounds, 1, 1, 2);
            if (command.researchEnabled !== undefined) patch.researchEnabled = Boolean(command.researchEnabled);
            if (command.windowStartHHMM !== undefined) patch.windowStartHHMM = text(command.windowStartHHMM, 'windowStartHHMM', 16);
            if (command.windowEndHHMM !== undefined) patch.windowEndHHMM = text(command.windowEndHHMM, 'windowEndHHMM', 16);
            if (command.deliverChannelId !== undefined) patch.deliverChannelId = text(command.deliverChannelId, 'deliverChannelId', 128);
            if (command.models !== undefined) {
              if (!Array.isArray(command.models) || !command.models.every(m => typeof m === 'string')) {
                throw new Error('models must be a string array');
              }
              patch.models = command.models.map(m => text(m, 'model', 128));
            }
            return await coordinator.configureAgentBlog(patch);
          }
          case 'blog-run': return await coordinator.triggerAgentBlogAutonomous({
            topic: command.topic === undefined ? undefined : text(command.topic, 'topic', 240),
            model: command.model === undefined ? undefined : text(command.model, 'model', 120),
            force: command.force === undefined ? true : Boolean(command.force),
            notify: command.notify === undefined ? true : Boolean(command.notify),
          });
          case 'get': {
            const task = store.get(text(command.taskId, 'taskId', 128));
            return { ...task, operations: store.operations(task.id).map(({ result: _result, ...metadata }) => metadata),
              followups: store.events(task.id).map(({ id, text, state }) => ({ id, text, state })) };
          }
          case 'list': return store.list(100).map(({ id, status, mode, createdAt, reason, activeMs, limitMs }) => ({ id, status, mode, createdAt, reason, activeMs, limitMs }));
          case 'events': return store.notices(integer(command.after, 0, 0, Number.MAX_SAFE_INTEGER));
          case 'shutdown': {
            socket.once('close', () => { void shutdown?.(); });
            return { status: 'shutdown_requested' };
          }
          default: throw new Error('Unknown command');
        }
      })().then(
        result => {
          if (compromised) reply({ ok: false, error: 'Service does not own its instance lock' });
          else reply({ ok: true, result });
        },
        error => reply({ ok: false, error: error instanceof Error ? error.message : 'Request failed' }),
      );
      inFlightRequests.add(pending);
      void pending.finally(() => inFlightRequests.delete(pending));
    });
  });
  server.maxConnections = 64;
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    shuttingDown = true;
    server.close();
    for (const socket of connections) {
      if (!handledSockets.has(socket)) socket.destroy();
    }
    if (inFlightRequests.size > 0) {
      let drainTimer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          Promise.allSettled([...inFlightRequests]),
          new Promise<void>(resolve => {
            drainTimer = setTimeout(resolve, 5_000);
            drainTimer.unref?.();
          }),
        ]);
      } finally {
        clearTimeout(drainTimer);
      }
    }
    for (const socket of connections) socket.destroy();
    await coordinator?.close();
    if (!compromised) await rm(path, { force: true });
    await release().catch(() => {});
  })();
  shutdown = close;
  try {
    const factory = options.mode === 'offline'
      ? offlineFactory(options.offlineDelayMs)
      : await realFactory(home, options);
    coordinator = new Coordinator(home, factory);
    await coordinator.ready();
    if (compromised) throw new Error('Instance lock was lost during startup');
    await rm(path, { force: true });
    if (compromised) throw new Error('Instance lock was lost during startup');
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, () => { server.removeListener('error', reject); resolve(); });
    });
    if (compromised) throw new Error('Instance lock was lost during startup');
    await chmod(path, 0o600);
    if (compromised) throw new Error('Instance lock was lost during startup');
    return { home, close };
  } catch (error) { await close(); throw error; }
}
