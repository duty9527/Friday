import {compatible,configEvidence,day,historyPlans,mergedEntities,messageKey,retain} from './memory-maintenance.js';
import { MemoryLedger } from './memory-ledger.js';
import { historicalSources, auditCards,categories,classify,common,contradict,entities,protectedCard,relevance,risky,sameScope,sources,taskSources } from './memory-policy.js';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { Conversation, publicData } from '../conversation.js';
import {
  computeLexicalConceptOverlap,
  computeSemanticContentHash,
  cosineSimilarity,
  deserializeEmbedding,
  EN_STOPWORDS,
  extractConceptTerms,
  l2Normalize,
  normalizeCwd,
  normalizeTopicForDedup,
  serializeEmbedding,
  tokenizeSearchQuery,
  ZH_STOPWORDS,
  type SemanticEmbedder,
} from '../semantic.js';
import type { ContextSearchHit, MemoryCard, MemoryDirectory, MemorySynapse, SynapseRelation } from '../view.js';
import type { TaskStore } from './task-store.js';

interface CachedMemoryEmbedding {
  memoryId: string;
  modelId: string;
  dim: number;
  contentHash: string;
  vector: Float32Array;
  updatedAt: number;
}

export interface SaveMemoryInput extends Pick<MemoryCard,'originKind'|'sourceMessageIds'|'sourceTaskIds'|'category'|'entities'> {
  independent?: boolean;
  id?: string;
  topic: string;
  content: string;
  tags?: string[];
  cwd?: string;
  sourceMessageId?: string;
  sourceTaskId?: string;
  supersedeId?: string;
  supersedeIds?: string[];
  pinned?: boolean;
  linkedMemoryIds?: string[];
  importance?: number;
  embedding?: Float32Array;
  embeddingModelId?: string;
}

export interface SearchContextOptions {
  query: string;
  scope?: 'all' | 'memories' | 'works' | 'messages';
  cwd?: string;
  limit?: number;
  includeSuperseded?: boolean;
  touch?: boolean;
  automatic?: boolean;
  excludeMessageId?: string;
  queryEmbedding?: Float32Array;
}

export interface SearchContextResult {
  query: string;
  scope: string;
  totalHits: number;
  hits: ContextSearchHit[];
  memoryDirectory: MemoryDirectory;
}

const AUTO_SYNAPSE_STOP_TAGS = new Set([
  'auto-consolidated', 'auto-summary', 'general', 'coding', 'research', 'review',
  'router', 'task', 'memory', 'config', 'fix', 'bug', 'test', 'dev', 'ts', 'js',
]);
const MAX_AUTO_SYNAPSES_PER_CARD = 8;
const MAX_AUTO_PEERS_PER_SAVE = 4;
const MAX_EMBEDDING_CACHE_SIZE = 4096;
const MEMORY_SELECT_COLS = 'body, access_count, last_accessed_at, last_reinforced_at, importance, pinned';

const MEMORY_NOISE_TOPIC_PREFIX_RE = /^(?:auto-consolidated|任务经验|阶段沉淀|梦境|做梦|Dream)\s*[·:：-]\s*/i;
const MEMORY_BANNED_TAGS_ALL = /^(?:auto-summary|dream|dreaming|梦境|做梦)$/i;
const MEMORY_BANNED_TAGS_AUTO = /^(?:auto-consolidated|auto-summary|dream|dreaming|梦境|做梦)$/i;

function redactInlineMemorySecrets(text: string): string {
  return text
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|ghp_[A-Za-z0-9]{20,})\b/g, '[redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{12,}/gi, 'Bearer [redacted]')
    .replace(/\bbot\d+:[A-Za-z0-9_-]{12,}/g, 'bot[redacted]')
    .replace(/(\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|bot[_-]?token|password|passwd|cookie|secret)\s*[:=]\s*)(["']?)[^\s"',;]{6,}\2/gi, '$1[redacted]');
}

/**
 * Unified Memory Store write sanitization gate (T-12):
 * Redacts raw credentials on ALL writes and strips noisy prefixes/tags on automated & Router writes
 * (while preserving legacy `auto-consolidated` manual/test seeds so NREM homeostasis tests stay intact).
 */
export function sanitizeMemoryWriteFields(input: {
  topic: string;
  content: string;
  tags?: string[];
  originKind?: MemoryCard['originKind'];
}): { topic: string; content: string; tags: string[] } {
  const isAutomatedOrRouter = Boolean(input.originKind && input.originKind !== 'manual' && input.originKind !== 'review');
  let rawTopic = redactInlineMemorySecrets(String(publicData(input.topic.trim())));
  if (isAutomatedOrRouter) {
    rawTopic = rawTopic.replace(MEMORY_NOISE_TOPIC_PREFIX_RE, '').trim();
  }
  const topic = rawTopic.slice(0, 160);
  const content = redactInlineMemorySecrets(String(publicData(input.content.trim()))).slice(0, 8192);
  const tagBanRe = isAutomatedOrRouter ? MEMORY_BANNED_TAGS_AUTO : MEMORY_BANNED_TAGS_ALL;
  const tags = [
    ...new Set(
      (input.tags ?? [])
        .map(tag => redactInlineMemorySecrets(String(publicData(tag.trim()))).slice(0, 64))
        .filter(tag => Boolean(tag) && !tagBanRe.test(tag)),
    ),
  ].slice(0, 16);
  return { topic, content, tags };
}

export function hasCwdConflict(cwdA?: string, cwdB?: string): boolean {
  const a = normalizeCwd(cwdA);
  const b = normalizeCwd(cwdB);
  if (!a || !b) return false;
  return a !== b && !a.startsWith(`${b}/`) && !b.startsWith(`${a}/`);
}

export function isAutoStubCard(card: Pick<MemoryCard, 'topic' | 'tags'>): boolean {
  const lowerTags = card.tags.map(t => t.trim().toLowerCase());
  return lowerTags.includes('auto-consolidated')
    || lowerTags.includes('auto-summary')
    || /^auto[-_ ]?summary\b/i.test(card.topic.trim());
}

export function defaultImportanceFor(card: { pinned?: boolean; topic: string; tags: string[] }): number {
  if (card.pinned) return 90;
  if (isAutoStubCard(card)) return 30;
  return 50;
}

export function memoryDocumentText(input: { topic: string; content: string; tags?: string[] }): string {
  const tagText = (input.tags ?? []).map(t => t.trim()).filter(Boolean).join(' ');
  return [input.topic.trim(), tagText, input.content.trim()].filter(Boolean).join('\n');
}

function decodeMemoryRow(row: Record<string, unknown>): MemoryCard {
  const card = JSON.parse(String(row.body)) as MemoryCard;
  if (row.access_count !== undefined && row.access_count !== null) {
    card.accessCount = Number(row.access_count);
  }
  if (row.last_accessed_at !== undefined && row.last_accessed_at !== null) {
    card.lastAccessedAt = Number(row.last_accessed_at);
  }
  if (row.last_reinforced_at !== undefined && row.last_reinforced_at !== null) {
    card.lastReinforcedAt = Number(row.last_reinforced_at);
  }
  if (row.importance !== undefined && row.importance !== null) {
    card.importance = Number(row.importance);
  }
  if (row.pinned !== undefined && row.pinned !== null) {
    if (Number(row.pinned) === 1) card.pinned = true;
    else delete card.pinned;
  }
  return card;
}

function parseMemoryRowSafe(row: Record<string, unknown>): MemoryCard | undefined {
  try {
    return decodeMemoryRow(row);
  } catch {
    return undefined;
  }
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, ch => `\\${ch}`);
}

function extractLexicalSqlKeywords(rawQuery: string): string[] {
  const trimmed = rawQuery.trim();
  if (!trimmed) return [];
  const { lowerQuery, tokens } = tokenizeSearchQuery(trimmed);
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (term: string) => {
    const clean = term.trim().toLowerCase();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };

  for (const token of tokens) {
    if (token.length < 2 || token.length > 64) continue;
    if (EN_STOPWORDS.has(token) || ZH_STOPWORDS.has(token)) continue;
    const isPureCjk = /^[\u4e00-\u9fff\u3400-\u4dbf]+$/.test(token);
    if (!isPureCjk || token.length <= 6) {
      push(token);
    }
  }
  for (const concept of extractConceptTerms(trimmed)) {
    if (concept.length >= 2 && concept.length <= 64) {
      push(concept);
    }
  }
  if (out.length === 0 && lowerQuery.length > 0) {
    push(lowerQuery.slice(0, 64));
  }
  return out.slice(0, 16);
}

/**
 * Persistence, deduplication, synaptic wiring, embedding cache, and hybrid retrieval
 * across global memory cards, tasks, and chat messages.
 */
export class MemoryStore {
  readonly ledger: MemoryLedger;
  private semantic?: SemanticEmbedder;
  private readonly embeddingCache = new Map<string, CachedMemoryEmbedding>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly atomic: <T>(run: () => T) => T,
    private readonly tasks: TaskStore,
    private readonly conversation: Conversation,
    private readonly plugins: () => import('../view.js').PluginView[] = () => [],
  ) {
    this.ledger = new MemoryLedger(db, atomic, () => this.hydrateEmbeddingCache());
    this.hydrateEmbeddingCache();
  }

  attachSemanticEngine(engine?: SemanticEmbedder): void {
    this.semantic = engine;
  }

  getSemanticEngine(): SemanticEmbedder | undefined {
    return this.semantic;
  }

  private hydrateEmbeddingCache(): void {
    this.embeddingCache.clear();
    const rows = this.db
      .prepare(
        `SELECT e.memory_id, e.model_id, e.dim, e.content_hash, e.vector, e.updated_at
       FROM memory_embeddings e
       JOIN memories m ON m.id = e.memory_id
       WHERE m.superseded_by IS NULL
       ORDER BY m.updated_at DESC, m.rowid DESC
       LIMIT ?`,
      )
      .all(MAX_EMBEDDING_CACHE_SIZE);
    for (const row of rows.reverse()) {
      if (!(row.vector instanceof Uint8Array)) continue;
      const vec = deserializeEmbedding(row.vector, Number(row.dim));
      if (!vec) continue;
      this.embeddingCache.set(String(row.memory_id), {
        memoryId: String(row.memory_id),
        modelId: String(row.model_id),
        dim: vec.length,
        contentHash: String(row.content_hash),
        vector: vec,
        updatedAt: Number(row.updated_at),
      });
    }
  }

  private setCacheEntry(memoryId: string, entry: CachedMemoryEmbedding): void {
    if (this.embeddingCache.has(memoryId)) {
      this.embeddingCache.delete(memoryId);
    }
    while (this.embeddingCache.size >= MAX_EMBEDDING_CACHE_SIZE) {
      const oldest = this.embeddingCache.keys().next().value;
      if (oldest === undefined) break;
      this.embeddingCache.delete(oldest);
    }
    this.embeddingCache.set(memoryId, entry);
  }

  private upsertEmbeddingRecord(
    memoryId: string,
    modelId: string,
    contentHash: string,
    vec: Float32Array,
    updatedAt: number,
  ): void {
    const normalized = l2Normalize(vec);
    if (!normalized) return;
    const blob = serializeEmbedding(normalized);
    this.db
      .prepare(
        `INSERT INTO memory_embeddings(memory_id,model_id,dim,content_hash,vector,updated_at)
       VALUES(?,?,?,?,?,?)
       ON CONFLICT(memory_id) DO UPDATE SET
         model_id=excluded.model_id,
         dim=excluded.dim,
         content_hash=excluded.content_hash,
         vector=excluded.vector,
         updated_at=excluded.updated_at`,
      )
      .run(memoryId, modelId, normalized.length, contentHash, blob, updatedAt);
    this.setCacheEntry(memoryId, {
      memoryId,
      modelId,
      dim: normalized.length,
      contentHash,
      vector: normalized,
      updatedAt,
    });
  }

  private deleteEmbeddingRecord(memoryId: string): void {
    this.db.prepare('DELETE FROM memory_embeddings WHERE memory_id=?').run(memoryId);
    this.embeddingCache.delete(memoryId);
  }

  trimSynapses(list: MemorySynapse[]): MemorySynapse[] {
    const byTarget = new Map<string, MemorySynapse>();
    for (const syn of list) {
      if (!syn.targetId) continue;
      const prev = byTarget.get(syn.targetId);
      if (!prev || syn.weight > prev.weight || (syn.weight === prev.weight && syn.updatedAt > prev.updatedAt)) {
        byTarget.set(syn.targetId, syn);
      }
    }
    const deduped = [...byTarget.values()];
    const explicit = deduped.filter((s) => s.relation === 'explicit');
    const auto = deduped
      .filter((s) => s.relation !== 'explicit')
      .sort((a, b) => b.weight - a.weight || b.updatedAt - a.updatedAt)
      .slice(0, MAX_AUTO_SYNAPSES_PER_CARD);
    return [...explicit, ...auto].sort((a, b) => b.weight - a.weight || b.updatedAt - a.updatedAt);
  }

  private upsertSynapseOnCard(
    card: MemoryCard,
    targetId: string,
    targetTopic: string | undefined,
    relation: SynapseRelation,
    deltaOrInit?: number,
    now = Date.now(),
    mode: 'reinforce' | 'at_least' = 'reinforce',
  ): boolean {
    if (!targetId || targetId === card.id) return false;
    const rank: Record<SynapseRelation, number> = {
      explicit: 5,
      task_chain: 4,
      semantic: 3,
      co_activated: 2,
      shared_tag: 1,
    };
    const defaultInit: Record<SynapseRelation, number> = {
      explicit: 0.85,
      task_chain: 0.7,
      semantic: 0.7,
      co_activated: 0.5,
      shared_tag: 0.45,
    };
    const list = [...(card.synapses ?? [])];
    const existing = list.find((s) => s.targetId === targetId);
    if (existing) {
      if (mode === 'at_least') {
        const floorW = deltaOrInit ?? defaultInit[relation];
        existing.weight = Math.min(1, Math.max(existing.weight, Number(floorW.toFixed(2))));
      } else {
        const inc = deltaOrInit ?? 0.15;
        existing.weight = Math.min(1, Number((existing.weight + inc).toFixed(2)));
      }
      if (rank[relation] > rank[existing.relation]) existing.relation = relation;
      if (targetTopic) existing.targetTopic = targetTopic;
      existing.updatedAt = now;
    } else {
      const initW = deltaOrInit ?? defaultInit[relation];
      list.push({
        targetId,
        ...(targetTopic ? { targetTopic } : {}),
        weight: Math.min(1, Math.max(0.1, Number(initW.toFixed(2)))),
        relation,
        updatedAt: now,
      });
    }
    const trimmed = this.trimSynapses(list);
    card.synapses = trimmed.length ? trimmed : undefined;
    return Boolean(card.synapses?.some((s) => s.targetId === targetId));
  }

  linkMemories(
    idA: string,
    idB: string,
    relation: SynapseRelation = 'explicit',
    weightDelta?: number,
  ): { source: MemoryCard; target: MemoryCard } {
    if (idA === idB) throw new Error('Cannot link a memory neuron to itself');
    const write = () => {
      const cardA = this.getMemory(idA);
      const cardB = this.getMemory(idB);
      const now = Date.now();
      this.upsertSynapseOnCard(cardA, cardB.id, cardB.topic, relation, weightDelta, now);
      this.upsertSynapseOnCard(cardB, cardA.id, cardA.topic, relation, weightDelta, now);
      this.db.prepare('UPDATE memories SET body=? WHERE id=?').run(JSON.stringify(cardA), cardA.id);
      this.db.prepare('UPDATE memories SET body=? WHERE id=?').run(JSON.stringify(cardB), cardB.id);
      return { source: cardA, target: cardB };
    };
    return relation === 'explicit' ? this.ledger.run('建立关联', write) : this.atomic(write);
  }

  reinforceCoActivated(memoryIds: string[], relation: SynapseRelation = 'co_activated', delta = 0.12): void {
    const unique = [...new Set(memoryIds.filter(Boolean))].slice(0, 6);
    if (unique.length < 2) return;
    this.atomic(() => {
      for (let i = 0; i < unique.length; i++) {
        for (let j = i + 1; j < unique.length; j++) {
          try {
            if (relation !== 'explicit') {
              const cardA = this.getMemory(unique[i]!);
              const cardB = this.getMemory(unique[j]!);
              if (normalizeCwd(cardA.cwd) !== normalizeCwd(cardB.cwd)) continue;
            }
            this.linkMemories(unique[i]!, unique[j]!, relation, delta);
          } catch {
            /* ignore missing or superseded edge errors */
          }
        }
      }
    });
  }

  private similarity = (a: string, b: string) => {
    const x = this.embeddingCache.get(a),
      y = this.embeddingCache.get(b);
    return x && y && x.modelId === y.modelId && x.dim === y.dim ? cosineSimilarity(x.vector, y.vector) : undefined;
  };

  health(now = Date.now()) {
    const cards = this.listMemories({ includeSuperseded: true, limit: Number.MAX_SAFE_INTEGER });
    const report = auditCards(cards, this.similarity, now);
    const recalls = new Map(
      this.db
        .prepare(
          `SELECT json_extract(h.value,'$.memoryId') AS id,count(*) AS n
      FROM messages m, json_each(CASE WHEN json_valid(m.body) THEN json_extract(m.body,'$.routing.context.autoRecalled') END) h
      WHERE json_extract(h.value,'$.kind')='memory' GROUP BY 1`,
        )
        .all()
        .map((r) => [String(r.id), Number(r.n)]),
    );
    const uses = new Map(
      this.db
        .prepare(
          `SELECT h.value AS id,count(distinct t.id) AS n
      FROM tasks t,json_each(CASE WHEN json_valid(t.body) THEN json_extract(t.body,'$.memoryIds') END) h GROUP BY 1`,
        )
        .all()
        .map((r) => [String(r.id), Number(r.n)]),
    );
    const lookup = this.db.prepare(
      "SELECT CASE WHEN json_valid(body) THEN json_extract(body,'$.text') END AS message FROM messages WHERE id=?",
    );
    const items = cards.map((c) => {
      if (!c.supersededBy && c.sourceMessageId && !c.verifiedAt) {
        const message = lookup.get(c.sourceMessageId)?.message;
        if (
          !message ||
          (!c.originKind &&
            !c.sourceTaskId &&
            !computeLexicalConceptOverlap(String(message), c.topic + ' ' + c.content).sharedTerms)
        )
          report.issues.push({
            kind: '来源待核',
            ids: [c.id],
            reason: message ? '旧版来源与正文没有共同关键词，请核对原消息' : '找不到原消息',
          });
      }
      return {
        id: c.id,
        topic: c.topic,
        category: classify(c),
        entities: entities(c),
        pinned: c.pinned,
        updatedAt: c.updatedAt,
        supersededBy: c.supersededBy,
        recalls: recalls.get(c.id) ?? 0,
        access: c.accessCount ?? 0,
        uses: uses.get(c.id) ?? 0,
        pending: !!c.pendingReview || risky(c),
        indexed: this.embeddingCache.has(c.id),
      };
    });
    return {
      ...report,
      items,
      categories,
      trend: this.conversation.meta('memory_quality_trend') ?? [],
      weekly: this.conversation.meta('memory_weekly_review'),
      lastScan: this.conversation.meta<{ at: number; issues: number; merged: number; weekly: boolean }>(
        'memory_governance_scan',
      ),
    };
  }

  inspect(id: string) {
    const c = this.getMemory(id);
    const recalls = this.db
      .prepare(
        `SELECT m.id,json_extract(m.body,'$.at') AS at,json_extract(h.value,'$.score') AS score,
       json_extract(h.value,'$.recallReason') AS reason,json_extract(h.value,'$.activatedVia.topic') AS via
       FROM messages m,json_each(CASE WHEN json_valid(m.body) THEN json_extract(m.body,'$.routing.context.autoRecalled') END) h
       WHERE json_extract(h.value,'$.memoryId')=? ORDER BY m.seq DESC LIMIT 30`,
      )
      .all(id);
    const hints = historicalSources(this.listMemories({ includeSuperseded: true, limit: Number.MAX_SAFE_INTEGER }))(c);
    return { card: c, hints, recalls, messages: sources(c), tasks: taskSources(c) };
  }

  archive(id: string, automatic = true) {
    const c = this.getMemory(id);
    if (c.supersededBy || (automatic && (retain(c) || this.ledger.revertedAutomaticIds().has(id)))) return false;
    return this.ledger.run(automatic ? '自动归档' : '归档', () => this.deleteMemory(id));
  }

  govern(input: Record<string, unknown>) {
    const action = String(input.operation);
    if (action === 'undo') return this.ledger.undo(Number(input.seq));
    if (action === 'scan') return this.scan(Date.now(), true);
    const labels: Record<string, string> = {
      separate: '分别保留',
      verify: '确认',
      correct: '纠正',
      merge: '合并',
      split: '拆分',
      archive: '归档',
      unlink: '解除关联',
      hold: '暂停召回',
      source: '修订来源',
    };
    if (!Object.hasOwn(labels, action)) throw new Error('无效操作');
    const str = (x: unknown, max = 8192) => {
      if (typeof x !== 'string' || !x.trim() || x.length > max) throw new Error('内容为空或超出长度限制');
      return x.trim();
    };
    const result = this.ledger.run(labels[action]!, () => {
      const c = this.getMemory(str(input.id, 128));
      if (c.supersededBy || c.updatedAt !== input.updatedAt) throw new Error('版本已变更，请刷新');
      if (action === 'archive') {
        if (c.pinned) throw new Error('请先取消置顶');
        return this.archive(c.id, false);
      }
      const now = Math.max(Date.now(), c.updatedAt + 1);
      const persist = (card: MemoryCard) => {
        card.updatedAt = now;
        this.db.prepare('UPDATE memories SET body=?,updated_at=? WHERE id=?').run(JSON.stringify(card), now, card.id);
      };
      if (action === 'verify') {
        c.verifiedAt = now;
        c.confirmations = (c.confirmations ?? 0) + 1;
        delete c.pendingReview;
        persist(c);
      } else if (action === 'hold') {
        c.pendingReview = '已手动暂停召回';
        persist(c);
      } else if (action === 'source') {
        const messageIds = String(input.messages ?? '')
          .split(/[,，\s]+/)
          .filter(Boolean);
        const taskIds = String(input.tasks ?? '')
          .split(/[,，\s]+/)
          .filter(Boolean);
        if (messageIds.length + taskIds.length > 50) throw new Error('来源过多');
        for (const id of messageIds) {
          const msg = this.conversation.get(id);
          if (msg.role !== 'user' || msg.origin?.speakerRole === 'member') throw new Error('仅可引用机主消息');
        }
        for (const id of taskIds) this.tasks.get(id);
        delete c.historicalEvidence;
        c.sourceMessageIds = [...new Set(messageIds)];
        c.sourceTaskIds = [...new Set(taskIds)];
        c.sourceMessageId = messageIds[0];
        c.sourceTaskId = taskIds[0];
        c.originKind = 'review';
        persist(c);
      } else if (action === 'merge' || action === 'unlink' || action === 'separate') {
        const other = this.getMemory(str(input.other, 128));
        if (other.id === c.id || other.supersededBy || other.updatedAt !== input.otherUpdatedAt)
          throw new Error('关联版本已改变');
        if (action === 'separate') {
          c.reviewedPairs = { ...c.reviewedPairs, [other.id]: other.updatedAt };
          persist(c);
        } else if (action === 'unlink') {
          c.synapses = c.synapses?.filter((s) => s.targetId !== other.id);
          other.synapses = other.synapses?.filter((s) => s.targetId !== c.id);
          persist(c);
          persist(other);
        } else {
          if (!sameScope(c, other) && input.crossScope !== 'yes') throw new Error('跨目录合并需明确选择范围');
          this.saveMemory({
            topic: str(input.topic, 160),
            content: str(input.content),
            tags: [...c.tags, ...other.tags],
            cwd: c.cwd,
            originKind: 'review',
            supersedeIds: [c.id, other.id],
            category: c.category,
            entities: mergedEntities(c, other),
          });
        }
      } else {
        const category = categories.find((k) => k === input.category) ?? classify(c);
        const names =
          typeof input.entities === 'string'
            ? input.entities
                .split(/[,，、]/)
                .map((t) => String(publicData(t.trim())).slice(0, 60))
                .filter(Boolean)
                .slice(0, 12)
            : entities(c);
        const topic = str(input.topic, 160),
          content = str(input.content);
        if (action === 'split') {
          this.saveMemory({
            topic: str(input.secondTopic, 160),
            content: str(input.secondContent),
            tags: c.tags,
            cwd: c.cwd,
            independent: true,
            sourceMessageIds: sources(c),
            sourceTaskIds: taskSources(c),
            originKind: 'review',
          });
        }
        this.saveMemory({ id: c.id, topic, content, category, entities: names, originKind: 'review' });
      }
      return { ok: true };
    });
    if (['correct', 'split', 'merge'].includes(action)) void this.backfillEmbeddings(4).catch(() => {});
    return result;
  }

  scan(now: number, force = false) {
    const last = this.conversation.meta<{ at: number; monthly?: boolean }>('memory_governance_scan');
    if (!force && last?.monthly !== undefined && now - last.at < 23 * 3600000) return;
    const weekly = now - (this.conversation.meta<number>('memory_quality_week') ?? 0) >= 7 * day;
    const monthly = now - (this.conversation.meta<number>('memory_quality_month') ?? 0) >= 30 * day;
    const all = () => this.listMemories({ includeSuperseded: true, limit: Number.MAX_SAFE_INTEGER });
    const before = all(),
      previous = historicalSources(before);
    const reverted = this.ledger.revertedAutomaticIds();
    const skip = new Set(reverted);
    const plugins = weekly ? this.plugins() : [];
    const originals = new Map<string, string>();
    const messages = new Map<string, Array<{ id: string; at: number }>>();
    for (const m of this.conversation.allUserMessagesChronological()) {
      if (m.status !== 'completed' || m.source === 'system' || m.origin?.speakerRole === 'member' || m.text.length > 8300)
        continue;
      originals.set(m.id, m.text);
      const key = messageKey(m.text);
      if (key.length >= 8) messages.set(key, [...(messages.get(key) ?? []), { id: m.id, at: m.at }]);
    }
    const requested = (c: MemoryCard) =>
      sources(c).some((id) => /^(?:请|帮我|请帮我)?(?:记住|记下来|牢记|长期记住)/.test(originals.get(id)?.trim() ?? ''));
    for (const c of before) if (requested(c)) skip.add(c.id);
    const live = before.filter((c) => !c.supersededBy);
    const active = new Set(live.map((c) => c.id));
    const candidates: MemoryCard[] = [];
    const usage = new Set(
      this.db
        .prepare(
          "SELECT DISTINCT h.value AS id FROM tasks t,json_each(CASE WHEN json_valid(t.body) THEN json_extract(t.body,'$.memoryIds') END) h",
        )
        .all()
        .map((r) => String(r.id)),
    );
    let traced = 0,
      merged = 0,
      repaired = 0,
      paused = 0,
      archived = 0,
      compressed = 0,
      links = 0,
      checked = 0;
    const write = (c: MemoryCard) => {
      this.db
        .prepare('UPDATE memories SET body=?,superseded_by=?,updated_at=?,importance=? WHERE id=?')
        .run(JSON.stringify(c), c.supersededBy ?? null, c.updatedAt, c.importance ?? null, c.id);
    };
    const result = this.atomic(() => {
      if (weekly) {
        for (const c of live) {
          for (const s of c.synapses ?? []) {
            if (
              c.id >= s.targetId ||
              s.weight < 0.6 ||
              s.relation !== 'shared_tag' ||
              skip.has(c.id) ||
              skip.has(s.targetId) ||
              !active.has(s.targetId)
            )
              continue;
            const a = this.getMemory(c.id),
              b = this.getMemory(s.targetId);
            if (
              common(a, b) ||
              retain(a) ||
              retain(b) ||
              a.tags.some((t) => b.tags.includes(t)) ||
              (this.similarity(a.id, b.id) ?? 1) >= 0.62 ||
              b.synapses?.some((t) => t.targetId === a.id && t.relation !== 'shared_tag')
            )
              continue;
            this.ledger.run('自动移除过期标签关联', () =>
              this.govern({
                operation: 'unlink',
                id: a.id,
                other: b.id,
                updatedAt: a.updatedAt,
                otherUpdatedAt: b.updatedAt,
              }),
            );
            links++;
          }
        }
      }
      for (const item of live) {
        if (reverted.has(item.id)) continue;
        const c = this.getMemory(item.id);
        const hints = previous(c);
        const missing = !sources(c).length && !taskSources(c).length;
        const matches = messages.get(messageKey(c.content))?.filter((m) => m.at <= c.createdAt) ?? [];
        const proof = missing ? (matches.find((m) => hints.messages.includes(m.id)) ?? matches[0]) : undefined;
        const config = weekly ? configEvidence(c, plugins) : undefined;
        const changes: string[] = [];
        if (missing && !proof && !c.historicalEvidence && (hints.messages.length || hints.tasks.length)) {
          const related = (text: string) => {
            const overlap = computeLexicalConceptOverlap(text, c.topic + ' ' + c.content);
            return overlap.sharedTerms >= 4 && overlap.jaccard >= 0.05;
          };
          const evidence = {
            messages: hints.messages.filter((id) => related(originals.get(id) ?? '')),
            tasks: hints.tasks.filter((id) => {
              try {
                return related(this.tasks.get(id).prompt);
              } catch {
                return false;
              }
            }),
          };
          if (evidence.messages.length + evidence.tasks.length) {
            c.historicalEvidence = evidence;
            traced++;
            changes.push('追溯旧版证据');
          }
        }
        if (proof) {
          c.historicalEvidence = undefined;
          c.sourceMessageIds = matches.map((m) => m.id).slice(-50);
          c.sourceMessageId = proof.id;
          if (matches.length >= 2 && classify(c) === '用户偏好') c.importance = Math.max(80, c.importance ?? 0);
          if (
            c.pendingReview === '缺少可核验来源' &&
            !live.some((p) => p.id !== c.id && sameScope(p, c) && contradict(p, c))
          )
            delete c.pendingReview;
          repaired++;
          changes.push('补录原话');
        }
        if (config) {
          c.configCheck = { ...config, at: now };
          checked++;
          changes.push('核对插件配置');
          if (!config.matches && !c.pendingReview) {
            c.pendingReview = '当前插件配置与记忆不一致';
            paused++;
          } else if (config.matches && c.pendingReview === '当前插件配置与记忆不一致') delete c.pendingReview;
        }
        const uncertain = missing && !proof && !(config ?? c.configCheck)?.matches && !c.confirmations && !c.verifiedAt;
        if (
          uncertain &&
          !c.pinned &&
          !c.pendingReview &&
          classify(c) === '用户偏好' &&
          /推测|可能喜欢|似乎偏好|猜测|大概希望|或许偏好/.test(c.content)
        ) {
          c.pendingReview = '推断的偏好缺少机主原话';
          paused++;
          changes.push('暂停推测偏好');
        }
        if (weekly && c.synapses) {
          const valid = c.synapses.filter((s) => s.targetId !== c.id && active.has(s.targetId));
          if (valid.length !== c.synapses.length) {
            links += c.synapses.length - valid.length;
            c.synapses = valid;
            changes.push('移除失效关联');
          }
        }
        if (changes.length) {
          c.updatedAt = Math.max(c.updatedAt + 1, now);
          this.ledger.run('自动' + changes.join('、'), () => write(c));
        }
        if (requested(c)) {
          skip.add(c.id);
          continue;
        }
        const age = now - Math.max(c.lastAccessedAt ?? 0, c.lastReinforcedAt ?? 0, c.updatedAt);
        const temporary = classify(c) === '历史事件' && /仅当天|仅本次|临时记录|当日有效/.test(c.content + c.topic);
        const cold = monthly && uncertain && age >= 90 * day && (c.importance ?? 50) < 40 && classify(c) !== '未来意向';
        if (
          (cold || (weekly && temporary && age > day)) &&
          !retain(c) &&
          !c.accessCount &&
          !usage.has(c.id) &&
          !hints.messages.length &&
          !hints.tasks.length &&
          !before.some((p) => p.supersededBy === c.id) &&
          !c.synapses?.some((s) => s.relation === 'explicit')
        ) {
          if (this.archive(c.id)) {
            archived++;
            active.delete(c.id);
          }
          continue;
        }
        const idx = candidates.findIndex((p) => compatible(p, c));
        if (idx < 0) {
          candidates.push(c);
          continue;
        }
        const prior = candidates[idx]!;
        const longer = prior.content.length >= c.content.length ? prior : c;
        const saved = this.ledger.run('自动合并重复内容', () =>
          this.saveMemory({
            topic: longer.topic,
            content: longer.content,
            cwd: c.cwd,
            tags: [...prior.tags, ...c.tags],
            supersedeIds: [prior.id, c.id],
            originKind: 'review',
            category: classify(longer),
            entities: mergedEntities(prior, c),
          }),
        );
        candidates[idx] = saved;
        active.delete(c.id);
        active.delete(prior.id);
        active.add(saved.id);
        merged++;
      }
      if (monthly) {
        for (const plan of historyPlans(all(), now, skip)) {
          this.ledger.run('自动压缩历史版本', () => {
            for (const c of plan.rewrite) write(c);
            for (const c of plan.remove) {
              this.db.prepare('DELETE FROM memories WHERE id=? AND superseded_by IS NOT NULL').run(c.id);
              compressed++;
            }
          });
        }
        this.conversation.setMeta('memory_quality_month', now);
      }
      const report = this.health(now);
      const summary = {
        at: now,
        active: report.active,
        history: report.history,
        issues: report.issues.length,
        merged,
        weekly,
        monthly,
        traced,
        repaired,
        paused,
        archived,
        compressed,
        links,
        checked,
      };
      this.conversation.setMeta('memory_governance_scan', summary);
      const trend = this.conversation.meta<Array<typeof summary>>('memory_quality_trend') ?? [];
      this.conversation.setMeta('memory_quality_trend', [summary, ...trend].slice(0, 30));
      if (weekly) {
        this.conversation.setMeta('memory_quality_week', now);
        this.conversation.setMeta('memory_weekly_review', {
          at: now,
          counts: report.issues.reduce<Record<string, number>>((out, i) => {
            out[i.kind] = (out[i.kind] ?? 0) + 1;
            return out;
          }, {}),
        });
      }
      return summary;
    });
    if (merged) void this.backfillEmbeddings(merged).catch(() => {});
    return result;
  }

  saveMemory(input: SaveMemoryInput): MemoryCard {
    const { topic, content, tags } = sanitizeMemoryWriteFields({
      topic: input.topic,
      content: input.content,
      tags: input.tags,
      originKind: input.originKind,
    });
    if (!topic || !content) throw new Error('Memory topic and content must be non-empty');
    const cwd = input.cwd?.trim() || undefined;
    const normCwd = normalizeCwd(cwd);
    let now = Date.now();
    const normalizedInputVec = input.embedding ? l2Normalize(input.embedding) : undefined;
    const docText = memoryDocumentText({ topic, content, tags });
    const docHash = computeSemanticContentHash(docText);
    const modelId = input.embeddingModelId ?? this.semantic?.modelId ?? 'custom';
    const clampImp = (v: number) => Math.max(0, Math.min(100, Math.round(v)));

    const automatic = ['dream', 'chat', 'task'].includes(input.originKind ?? '');
    const incoming = { topic, content, tags };
    const label = {
      dream: '夜间整理',
      task: '任务提炼',
      chat: '对话提炼',
      router: '会话保存',
      manual: '手动编辑',
      review: '审核',
    }[input.originKind ?? 'manual'];
    return this.ledger.run(label, () => {
      let card: MemoryCard | undefined;
      if (input.id) {
        const existingRow = this.db.prepare(`SELECT ${MEMORY_SELECT_COLS} FROM memories WHERE id=?`).get(input.id);
        if (existingRow) {
          const prev = parseMemoryRowSafe(existingRow);
          if (prev) {
            now = Math.max(now, prev.updatedAt + 1);
            if (input.originKind === 'router' && (protectedCard(prev) || contradict(prev, incoming)))
              throw new Error('受保护或冲突的记忆需要在记忆健康页核对');
            if (prev.supersededBy) throw new Error('历史记录不可修改');
            const nextTags = input.tags !== undefined ? tags : prev.tags;
            const nextPinned = input.pinned ?? prev.pinned;
            let nextPrePinImportance = prev.prePinImportance;
            let nextImportance: number;
            if (input.importance !== undefined) {
              nextImportance = clampImp(input.importance);
              if (input.pinned === false) nextPrePinImportance = undefined;
            } else if (input.pinned === true && !prev.pinned) {
              nextPrePinImportance =
                prev.importance ?? defaultImportanceFor({ pinned: false, topic: prev.topic, tags: prev.tags });
              nextImportance = Math.max(90, prev.importance ?? 90);
            } else if (input.pinned === false && prev.pinned) {
              nextImportance = prev.prePinImportance ?? defaultImportanceFor({ pinned: false, topic, tags: nextTags });
              nextPrePinImportance = undefined;
            } else {
              nextImportance = prev.importance ?? defaultImportanceFor({ pinned: nextPinned, topic, tags: nextTags });
            }
            card = {
              ...prev,
              ...(topic !== prev.topic || content !== prev.content
                ? { reviewedPairs: undefined, configCheck: undefined, historicalEvidence: undefined }
                : {}),
              ...(input.originKind ? { originKind: input.originKind } : {}),
              ...(input.originKind === 'review'
                ? {
                    category: input.category,
                    entities: input.entities,
                    corrections: (prev.corrections ?? 0) + 1,
                    verifiedAt: now,
                    pendingReview: undefined,
                  }
                : {}),
              sourceMessageIds: [...new Set([...sources(prev), ...(input.sourceMessageId ? [input.sourceMessageId] : [])])],
              sourceTaskIds: [...new Set([...taskSources(prev), ...(input.sourceTaskId ? [input.sourceTaskId] : [])])],
              topic,
              content,
              tags: nextTags,
              cwd: cwd ?? prev.cwd,
              sourceMessageId: input.sourceMessageId ?? prev.sourceMessageId,
              sourceTaskId: input.sourceTaskId ?? prev.sourceTaskId,
              pinned: nextPinned || undefined,
              importance: nextImportance,
              prePinImportance: nextPrePinImportance,
              updatedAt: Math.max(now, prev.updatedAt + 1),
            };
            if (!nextPinned) delete card.pinned;
            if (card.prePinImportance === undefined) delete card.prePinImportance;
            this.db
              .prepare(
                `UPDATE memories
               SET topic=?,cwd=?,superseded_by=?,updated_at=?,access_count=?,last_accessed_at=?,last_reinforced_at=?,importance=?,pinned=?,body=?
               WHERE id=?`,
              )
              .run(
                card.topic,
                card.cwd ?? null,
                card.supersededBy ?? null,
                card.updatedAt,
                card.accessCount ?? 0,
                card.lastAccessedAt ?? null,
                card.lastReinforcedAt ?? null,
                card.importance ?? null,
                card.pinned ? 1 : 0,
                JSON.stringify(card),
                card.id,
              );
            const updatedHash = computeSemanticContentHash(memoryDocumentText(card));
            if (normalizedInputVec) {
              this.upsertEmbeddingRecord(card.id, modelId, updatedHash, normalizedInputVec, now);
            } else {
              const cached = this.embeddingCache.get(card.id);
              if (cached) {
                if (cached.contentHash !== updatedHash) this.deleteEmbeddingRecord(card.id);
              } else {
                const deleted = this.db
                  .prepare('DELETE FROM memory_embeddings WHERE memory_id=? AND content_hash!=?')
                  .run(card.id, updatedHash);
                if (deleted.changes > 0) this.embeddingCache.delete(card.id);
              }
            }
          }
        }
      }
      if (!card) {
        const id = input.id ?? randomUUID();
        const explicitSupersedeIds = [
          ...new Set(
            [...(input.supersedeId ? [input.supersedeId] : []), ...(input.supersedeIds ?? [])]
              .map((s) => s.trim())
              .filter(Boolean),
          ),
        ];
        let priors: MemoryCard[];
        if (input.independent) priors = [];
        else if (explicitSupersedeIds.length) {
          const priorRows = this.db
            .prepare(
              `SELECT ${MEMORY_SELECT_COLS} FROM memories WHERE id IN (${explicitSupersedeIds.map(() => '?').join(',')}) AND superseded_by IS NULL`,
            )
            .all(...explicitSupersedeIds);
          priors = priorRows
            .map((row) => parseMemoryRowSafe(row))
            .filter((prior): prior is MemoryCard => Boolean(prior && prior.id !== id));
        } else {
          const canonicalTopicKey = (value: string): string =>
            normalizeTopicForDedup(value).replace(
              /(?<=[\u4e00-\u9fff\u3400-\u4dbf])\s+|\s+(?=[\u4e00-\u9fff\u3400-\u4dbf])/g,
              '',
            );
          const normDedupTopic = canonicalTopicKey(topic);
          const isNewStub = isAutoStubCard({ topic, tags });
          const isDedupCandidate = (prior: MemoryCard): boolean => {
            if (automatic || input.originKind === 'router' || input.originKind === 'manual')
              return prior.topic === topic && prior.content === content && !retain(prior);
            if (prior.topic === topic) return true;
            if (normDedupTopic.length > 0 && canonicalTopicKey(prior.topic) === normDedupTopic) return true;
            if (prior.pinned) return false;
            const priorCached = this.embeddingCache.get(prior.id);
            const canUseEmbeddings = Boolean(
              normalizedInputVec &&
                priorCached &&
                priorCached.vector.length === normalizedInputVec.length &&
                (!input.embeddingModelId || priorCached.modelId === modelId),
            );
            if (canUseEmbeddings) {
              return cosineSimilarity(normalizedInputVec, priorCached!.vector) >= 0.86;
            }
            if (isAutoStubCard(prior) !== isNewStub) return false;
            const overlap = computeLexicalConceptOverlap(docText, memoryDocumentText(prior));
            return overlap.jaccard >= 0.68 && overlap.sharedTerms >= 4;
          };
          priors = [];
          const pageSize = 500;
          for (let offset = 0; ; offset += pageSize) {
            const rows = this.db
              .prepare(
                `SELECT ${MEMORY_SELECT_COLS} FROM memories WHERE superseded_by IS NULL ORDER BY updated_at DESC, rowid DESC LIMIT ? OFFSET ?`,
              )
              .all(pageSize, offset) as Array<Record<string, unknown>>;
            if (!rows.length) break;
            for (const row of rows) {
              const prior = parseMemoryRowSafe(row);
              if (!prior || prior.id === id || normalizeCwd(prior.cwd) !== normCwd) continue;
              if (isDedupCandidate(prior)) priors.push(prior);
            }
            if (rows.length < pageSize) break;
          }
        }
        let pendingReview: string | undefined;
        if (automatic || input.originKind === 'router') {
          const unsafe = priors.some(
            (c) =>
              retain(c) ||
              c.pendingReview ||
              risky(c) ||
              contradict(c, incoming) ||
              (normalizeCwd(c.cwd) !== normCwd && !isAutoStubCard(c)) ||
              (!isAutoStubCard(c) &&
                c.topic !== topic &&
                !common(incoming, c) &&
                computeLexicalConceptOverlap(c.content, content).sharedTerms < 2),
          );
          if (unsafe || risky(incoming) || (explicitSupersedeIds.length && priors.length !== explicitSupersedeIds.length)) {
            pendingReview = '自动整理涉及受保护、跨范围或可能冲突的记忆';
            priors = [];
          }
          if (!priors.length && !pendingReview) {
            const related = this.listMemories({ limit: 500 }).filter((c) => normalizeCwd(c.cwd) === normCwd);
            if (related.some((c) => contradict(c, incoming) || c.topic === topic))
              pendingReview = '与既有记忆存在分歧，等待核对';
          }
        }
        let msgIds = [
          ...new Set([
            ...(input.sourceMessageId ? [input.sourceMessageId] : []),
            ...(input.sourceMessageIds ?? []),
            ...priors.flatMap(sources),
          ]),
        ];
        let taskIds = [
          ...new Set([
            ...(input.sourceTaskId ? [input.sourceTaskId] : []),
            ...(input.sourceTaskIds ?? []),
            ...priors.flatMap(taskSources),
          ]),
        ];
        if (
          automatic &&
          !input.sourceMessageId &&
          !input.sourceMessageIds?.length &&
          !input.sourceTaskId &&
          !input.sourceTaskIds?.length &&
          (!priors.length || input.originKind === 'chat' || (!msgIds.length && !taskIds.length))
        ) {
          pendingReview ??= '缺少可核验来源';
          msgIds = [];
          taskIds = [];
          if (input.originKind !== 'dream' || !priors.every(isAutoStubCard)) priors = [];
        }
        const inheritedPin = input.pinned ?? priors.some((p) => p.pinned);
        const baseImp = defaultImportanceFor({ pinned: Boolean(inheritedPin), topic, tags });
        const inheritedImp =
          input.importance !== undefined
            ? clampImp(input.importance)
            : Math.max(baseImp, ...priors.map((p) => p.importance ?? baseImp));
        const inheritedPrePinImp = inheritedPin
          ? (priors.find((p) => p.prePinImportance !== undefined)?.prePinImportance ??
            (input.pinned === true && priors.length && priors.every((p) => !p.pinned)
              ? Math.max(
                  ...priors.map(
                    (p) => p.importance ?? defaultImportanceFor({ pinned: false, topic: p.topic, tags: p.tags }),
                  ),
                )
              : undefined))
          : undefined;
        card = {
          id,
          topic,
          content,
          tags,
          cwd,
          originKind: input.originKind ?? 'manual',
          category: input.category,
          entities: input.entities,
          pendingReview,
          archivedHints: priors.some((p) => p.archivedHints)
            ? {
                messages: priors.flatMap((p) => p.archivedHints?.messages ?? []),
                tasks: priors.flatMap((p) => p.archivedHints?.tasks ?? []),
              }
            : undefined,
          predecessors: priors.map((p) => p.id),
          sourceMessageId: msgIds[0],
          sourceMessageIds: msgIds,
          sourceTaskId: taskIds[0],
          sourceTaskIds: taskIds,
          supersedes: priors[0]?.id,
          pinned: inheritedPin || undefined,
          importance: inheritedImp,
          ...(inheritedPrePinImp !== undefined ? { prePinImportance: inheritedPrePinImp } : {}),
          accessCount: 0,
          createdAt: now,
          updatedAt: now,
        };
        // Inherit synapses from superseded prior neurons and redirect neighbor pointers.
        const supersededIdSet = new Set([card.id, ...priors.map((p) => p.id)]);
        for (const prior of priors) {
          for (const syn of prior.synapses ?? []) {
            if (supersededIdSet.has(syn.targetId)) continue;
            try {
              const neighbor = this.getMemory(syn.targetId);
              if (neighbor.supersededBy) continue;
              this.upsertSynapseOnCard(
                card,
                syn.targetId,
                neighbor.topic ?? syn.targetTopic,
                syn.relation,
                syn.weight,
                now,
                'at_least',
              );
              neighbor.synapses = (neighbor.synapses ?? []).filter((s) => !supersededIdSet.has(s.targetId));
              this.upsertSynapseOnCard(neighbor, card.id, card.topic, syn.relation, syn.weight, now, 'at_least');
              this.db.prepare('UPDATE memories SET body=? WHERE id=?').run(JSON.stringify(neighbor), neighbor.id);
            } catch {
              /* ignore missing or corrupt neighbor */
            }
          }
        }
        this.db
          .prepare(
            `INSERT INTO memories(id,topic,cwd,superseded_by,updated_at,access_count,last_accessed_at,last_reinforced_at,importance,pinned,body)
           VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
          )
          .run(
            card.id,
            card.topic,
            card.cwd ?? null,
            null,
            card.updatedAt,
            0,
            null,
            null,
            card.importance ?? null,
            card.pinned ? 1 : 0,
            JSON.stringify(card),
          );
        if (normalizedInputVec) {
          this.upsertEmbeddingRecord(card.id, modelId, docHash, normalizedInputVec, now);
        }
        for (const prior of priors) {
          prior.supersededBy = card.id;
          prior.updatedAt = now;
          this.db
            .prepare('UPDATE memories SET superseded_by=?,updated_at=?,body=? WHERE id=?')
            .run(card.id, now, JSON.stringify(prior), prior.id);
          this.deleteEmbeddingRecord(prior.id);
        }
      }
      // Wire explicit synapses
      const explicitLinked = new Set<string>();
      for (const linkedId of input.linkedMemoryIds ?? []) {
        if (linkedId && linkedId !== card.id) {
          try {
            this.linkMemories(card.id, linkedId, 'explicit');
            explicitLinked.add(linkedId);
          } catch {
            /* ignore unknown ID */
          }
        }
      }
      // Domain-gated, high-threshold auto-wiring across active compatible peers
      const cardNormCwd = normalizeCwd(card.cwd);
      const cardVec = normalizedInputVec ?? this.embeddingCache.get(card.id)?.vector;
      const cardModelId = normalizedInputVec ? modelId : this.embeddingCache.get(card.id)?.modelId;
      const specificTags = new Set(
        card.tags.map((t) => t.trim().toLowerCase()).filter((t) => t && !AUTO_SYNAPSE_STOP_TAGS.has(t)),
      );
      if (specificTags.size >= 2 || card.sourceTaskId || cardVec) {
        const activePeers = this.listMemories({ includeSuperseded: false, limit: 200 }).filter(
          (p) => p.id !== card.id && !explicitLinked.has(p.id) && normalizeCwd(p.cwd) === cardNormCwd,
        );
        const candidates: Array<{ peer: MemoryCard; relation: SynapseRelation; weight: number }> = [];
        for (const peer of activePeers) {
          if (peer.synapses?.some((s) => s.targetId === card.id && s.relation === 'explicit')) continue;
          let best: { relation: SynapseRelation; weight: number } | undefined;
          const consider = (relation: SynapseRelation, weight: number) => {
            if (!best || weight > best.weight) best = { relation, weight };
          };
          if (card.sourceTaskId && peer.sourceTaskId === card.sourceTaskId) {
            consider('task_chain', 0.7);
          }
          if (cardVec) {
            const peerCached = this.embeddingCache.get(peer.id);
            if (
              peerCached &&
              peerCached.vector.length === cardVec.length &&
              (!cardModelId || peerCached.modelId === cardModelId)
            ) {
              const sim = cosineSimilarity(cardVec, peerCached.vector);
              if (sim >= 0.68) {
                consider('semantic', Number(Math.min(0.85, sim).toFixed(2)));
              }
            }
          }
          if (specificTags.size >= 2) {
            const peerTags = new Set(peer.tags.map((t) => t.trim().toLowerCase()).filter(Boolean));
            let sharedCount = 0;
            for (const tag of specificTags) {
              if (peerTags.has(tag)) sharedCount++;
            }
            if (sharedCount >= 2) {
              const initW = Number(Math.min(0.75, 0.48 + (sharedCount - 2) * 0.12).toFixed(2));
              consider('shared_tag', initW);
            }
          }
          if (best) candidates.push({ peer, ...best });
        }
        candidates.sort((a, b) => b.weight - a.weight || b.peer.updatedAt - a.peer.updatedAt);
        let wiredCount = 0;
        let freshCard = this.getMemory(card.id);
        for (const cand of candidates) {
          if (wiredCount >= MAX_AUTO_PEERS_PER_SAVE) break;
          const peerCopy: MemoryCard = {
            ...cand.peer,
            synapses: cand.peer.synapses ? cand.peer.synapses.map((s) => ({ ...s })) : undefined,
          };
          const cardCopy: MemoryCard = {
            ...freshCard,
            synapses: freshCard.synapses ? freshCard.synapses.map((s) => ({ ...s })) : undefined,
          };
          const keptOnPeer = this.upsertSynapseOnCard(
            peerCopy,
            cardCopy.id,
            cardCopy.topic,
            cand.relation,
            cand.weight,
            now,
            'at_least',
          );
          const keptOnCard = this.upsertSynapseOnCard(
            cardCopy,
            peerCopy.id,
            peerCopy.topic,
            cand.relation,
            cand.weight,
            now,
            'at_least',
          );
          if (!keptOnPeer || !keptOnCard) continue;
          this.db.prepare('UPDATE memories SET body=? WHERE id=?').run(JSON.stringify(peerCopy), peerCopy.id);
          this.db.prepare('UPDATE memories SET body=? WHERE id=?').run(JSON.stringify(cardCopy), cardCopy.id);
          freshCard = cardCopy;
          wiredCount++;
        }
      }
      return this.getMemory(card.id);
    });
  }

  async saveMemoryAsync(input: SaveMemoryInput): Promise<MemoryCard> {
    const rawTopic = input.topic.trim();
    const rawContent = input.content.trim();
    if (!rawTopic || !rawContent) return this.saveMemory(input);
    let embedding = input.embedding;
    let embeddingModelId = input.embeddingModelId;
    if (!embedding && this.semantic?.isReady()) {
      const topic = String(publicData(rawTopic)).slice(0, 160);
      const content = String(publicData(rawContent)).slice(0, 8192);
      let effectiveTagsInput = input.tags;
      if (effectiveTagsInput === undefined && input.id) {
        try {
          effectiveTagsInput = this.getMemory(input.id).tags;
        } catch {
          /* ignore if creating a new memory with explicit id */
        }
      }
      const tags = [
        ...new Set((effectiveTagsInput ?? []).map((tag) => String(publicData(tag.trim())).slice(0, 64)).filter(Boolean)),
      ].slice(0, 16);
      const docText = memoryDocumentText({ topic, content, tags });
      const docHash = computeSemanticContentHash(docText);
      const existing = input.id ? this.embeddingCache.get(input.id) : undefined;
      if (existing && existing.modelId === this.semantic.modelId && existing.contentHash === docHash) {
        embedding = existing.vector;
        embeddingModelId = existing.modelId;
      } else {
        try {
          const vec = await this.semantic.embed(docText, 'document');
          if (vec) {
            embedding = vec;
            embeddingModelId = this.semantic.modelId;
          }
        } catch {
          /* graceful degradation */
        }
      }
    }
    return this.saveMemory({ ...input, embedding, embeddingModelId });
  }

  pinMemory(id: string, pinned = true): MemoryCard {
    return this.ledger.run(pinned ? '置顶' : '取消置顶', () => {
      const card = this.getMemory(id);
      if (pinned) {
        if (!card.pinned) {
          card.prePinImportance =
            card.importance ?? defaultImportanceFor({ pinned: false, topic: card.topic, tags: card.tags });
        }
        card.pinned = true;
        card.importance = Math.max(90, card.importance ?? 90);
      } else {
        delete card.pinned;
        card.importance =
          card.prePinImportance ?? defaultImportanceFor({ pinned: false, topic: card.topic, tags: card.tags });
        delete card.prePinImportance;
      }
      card.updatedAt = Date.now();
      this.db
        .prepare('UPDATE memories SET updated_at=?,importance=?,pinned=?,body=? WHERE id=?')
        .run(card.updatedAt, card.importance, card.pinned ? 1 : 0, JSON.stringify(card), card.id);
      return card;
    });
  }

  /**
   * Lightweight column-only reinforcement/touch update to avoid rewriting full 8KB JSON blobs.
   */
  touchMemory(id: string, options?: { active?: boolean }): MemoryCard | undefined {
    const now = Date.now();
    if (!options?.active) {
      const row = this.db
        .prepare(
          `UPDATE memories
         SET access_count = access_count + 1,
             last_accessed_at = ?
         WHERE id = ?
         RETURNING ${MEMORY_SELECT_COLS}`,
        )
        .get(now, id);
      return row ? decodeMemoryRow(row) : undefined;
    }
    return this.atomic(() => {
      const existing = this.db.prepare(`SELECT ${MEMORY_SELECT_COLS} FROM memories WHERE id=?`).get(id);
      if (!existing) return undefined;
      const card = decodeMemoryRow(existing);
      const curImp = card.importance ?? defaultImportanceFor(card);
      const nextImp = curImp >= 75 ? curImp : Math.min(75, Math.max(curImp, 25) + 5);
      const updated = this.db
        .prepare(
          `UPDATE memories
         SET access_count = access_count + 1,
             last_accessed_at = ?,
             last_reinforced_at = ?,
             importance = ?
         WHERE id = ?
         RETURNING ${MEMORY_SELECT_COLS}`,
        )
        .get(now, now, nextImp, id);
      return updated ? decodeMemoryRow(updated) : undefined;
    });
  }

  updateCardFields(id: string, card: MemoryCard): void {
    this.db
      .prepare('UPDATE memories SET importance=?,body=? WHERE id=?')
      .run(card.importance ?? null, JSON.stringify(card), id);
  }

  getMemory(id: string): MemoryCard {
    const row = this.db.prepare(`SELECT ${MEMORY_SELECT_COLS} FROM memories WHERE id=?`).get(id);
    if (!row) throw new Error('Memory not found');
    return decodeMemoryRow(row);
  }

  listMemories(options?: { includeSuperseded?: boolean; cwd?: string; topic?: string; limit?: number }): MemoryCard[] {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (!options?.includeSuperseded) clauses.push('superseded_by IS NULL');
    if (options?.cwd) {
      clauses.push('(cwd=? OR cwd IS NULL)');
      args.push(options.cwd);
    }
    if (options?.topic) {
      clauses.push('topic=?');
      args.push(options.topic);
    }
    const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(0, Math.floor(options?.limit ?? 100));
    const rows = this.db
      .prepare(
        `SELECT ${MEMORY_SELECT_COLS} FROM memories${where} ORDER BY pinned DESC, updated_at DESC, rowid DESC LIMIT ?`,
      )
      .all(...args, limit) as Array<Record<string, unknown>>;
    const cards: MemoryCard[] = [];
    for (const row of rows) {
      const card = parseMemoryRowSafe(row);
      if (card) cards.push(card);
    }
    return cards.sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updatedAt - a.updatedAt);
  }

  deleteMemory(id: string): boolean {
    return this.atomic(() => {
      let existing: MemoryCard | undefined;
      try {
        existing = this.getMemory(id);
      } catch {
        /* ignore */
      }
      const incomingRows = this.db
        .prepare(
          `SELECT ${MEMORY_SELECT_COLS} FROM memories WHERE id != ? AND json_valid(body)=1 AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(body) THEN body ELSE '{}' END, '$.synapses') WHERE json_extract(value, '$.targetId') = ?)`,
        )
        .all(id, id) as Array<Record<string, unknown>>;
      // memory_embeddings uses ON DELETE CASCADE, so deleting the parent cleans embeddings automatically.
      const deleted = this.db.prepare('DELETE FROM memories WHERE id=?').run(id).changes > 0;
      this.embeddingCache.delete(id);
      if (deleted) this.ledger.forget(id);
      if (deleted) {
        const remainingOutgoingTargets = new Set<string>();
        for (const syn of existing?.synapses ?? []) {
          if (syn.targetId && syn.targetId !== id) remainingOutgoingTargets.add(syn.targetId);
        }
        for (const row of incomingRows) {
          const neighbor = parseMemoryRowSafe(row);
          if (!neighbor) continue;
          remainingOutgoingTargets.delete(neighbor.id);
          if (neighbor.synapses?.some((s) => s.targetId === id)) {
            const nextSynapses = neighbor.synapses.filter((s) => s.targetId !== id);
            neighbor.synapses = nextSynapses.length ? nextSynapses : undefined;
            this.db.prepare('UPDATE memories SET body=? WHERE id=?').run(JSON.stringify(neighbor), neighbor.id);
          }
        }
        for (const targetId of remainingOutgoingTargets) {
          try {
            const neighbor = this.getMemory(targetId);
            if (neighbor.synapses?.some((s) => s.targetId === id)) {
              const nextSynapses = neighbor.synapses.filter((s) => s.targetId !== id);
              neighbor.synapses = nextSynapses.length ? nextSynapses : undefined;
              this.db.prepare('UPDATE memories SET body=? WHERE id=?').run(JSON.stringify(neighbor), neighbor.id);
            }
          } catch {
            /* ignore */
          }
        }
      }
      return deleted;
    });
  }

  memoryDirectory(limit = 24, automatic = false): MemoryDirectory {
    const totalRow = this.db.prepare('SELECT count(*) AS total FROM memories WHERE superseded_by IS NULL').get();
    const totalActive = Number(totalRow?.total ?? 0);
    const items = this.listMemories({ includeSuperseded: false, limit: automatic ? Math.max(100, limit) : limit })
      .filter((c) => !automatic || (!c.pendingReview && !risky(c) && !['历史事件', '未来意向'].includes(classify(c))))
      .slice(0, limit)
      .map((card) => ({
        id: card.id,
        topic: card.topic,
        tags: card.tags,
        cwd: card.cwd,
        updatedAt: card.updatedAt,
        pinned: card.pinned,
        accessCount: card.accessCount,
        ...(card.synapses?.length ? { synapses: card.synapses } : {}),
        preview: card.content.slice(0, 120) + (card.content.length > 120 ? '…' : ''),
      }));
    return { totalActive, truncated: totalActive > items.length, items };
  }

  private collectExtendedMemoryCandidates(options: {
    includeSuperseded: boolean;
    queryText?: string;
    queryVec?: Float32Array;
    semanticThreshold: number;
    cwd?: string;
    excludeCwdConflict?: boolean;
  }): MemoryCard[] {
    const baseCards = this.listMemories({
      includeSuperseded: options.includeSuperseded,
      limit: 300,
    });
    const byId = new Map<string, MemoryCard>(baseCards.map((card) => [card.id, card]));
    const skippedIds = new Set<string>();

    const queryVec = options.queryVec;
    if (queryVec) {
      const vecMatches: Array<{ memoryId: string; sim: number; updatedAt: number }> = [];
      for (const [memoryId, cached] of this.embeddingCache) {
        if (byId.has(memoryId)) continue;
        if (cached.vector.length !== queryVec.length) continue;
        if (this.semantic && cached.modelId !== this.semantic.modelId) continue;
        const sim = cosineSimilarity(queryVec, cached.vector);
        if (sim >= options.semanticThreshold) {
          vecMatches.push({ memoryId, sim, updatedAt: cached.updatedAt });
        }
      }
      if (vecMatches.length > 0) {
        vecMatches.sort((a, b) => b.sim - a.sim || b.updatedAt - a.updatedAt);
        const topIds = vecMatches.slice(0, 100).map((item) => item.memoryId);
        const chunkSize = 50;
        const supersededFilter = options.includeSuperseded ? '' : ' AND superseded_by IS NULL';
        for (let offset = 0; offset < topIds.length; offset += chunkSize) {
          const chunk = topIds.slice(offset, offset + chunkSize);
          const placeholders = chunk.map(() => '?').join(',');
          const rows = this.db
            .prepare(`SELECT ${MEMORY_SELECT_COLS} FROM memories WHERE id IN (${placeholders})${supersededFilter}`)
            .all(...chunk);
          for (const row of rows) {
            const card = parseMemoryRowSafe(row);
            if (!card) continue;
            if (options.excludeCwdConflict && hasCwdConflict(options.cwd, card.cwd)) {
              skippedIds.add(card.id);
              continue;
            }
            byId.set(card.id, card);
          }
        }
      }
    }

    const qText = options.queryText?.trim() ?? '';
    if (baseCards.length >= 300 && qText) {
      const keywords = extractLexicalSqlKeywords(qText);
      if (keywords.length > 0) {
        const clauses: string[] = [];
        const args: Array<string | number> = [];
        if (!options.includeSuperseded) {
          clauses.push('superseded_by IS NULL');
        }
        const excludeIds = [...byId.keys(), ...skippedIds];
        if (excludeIds.length > 0) {
          clauses.push(`id NOT IN (${excludeIds.map(() => '?').join(',')})`);
          args.push(...excludeIds);
        }
        const likeParts: string[] = [];
        for (const kw of keywords) {
          const topicPattern = `%${escapeLikePattern(kw)}%`;
          const bodyPattern = `%${escapeLikePattern(kw.replace(/\\/g, '\\\\'))}%`;
          likeParts.push("(topic LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\')");
          args.push(topicPattern, bodyPattern);
        }
        clauses.push(`(${likeParts.join(' OR ')})`);
        const where = ` WHERE ${clauses.join(' AND ')}`;
        const rows = this.db
          .prepare(`SELECT ${MEMORY_SELECT_COLS} FROM memories${where} ORDER BY updated_at DESC, rowid DESC LIMIT ?`)
          .all(...args, 100);
        for (const row of rows) {
          const card = parseMemoryRowSafe(row);
          if (!card || byId.has(card.id)) continue;
          if (options.excludeCwdConflict && hasCwdConflict(options.cwd, card.cwd)) continue;
          byId.set(card.id, card);
        }
      }
    }

    return [...byId.values()];
  }

  memoriesForContext(options: {
    memoryIds?: string[];
    cwd?: string;
    queryText?: string;
    queryEmbedding?: Float32Array;
    limit?: number;
  }): MemoryCard[] {
    const selected = new Map<string, MemoryCard>();
    const limit = Math.max(1, options.limit ?? 8);
    const reqCwd = normalizeCwd(options.cwd);
    const explicitCards: MemoryCard[] = [];
    for (const id of [...new Set(options.memoryIds ?? [])]) {
      try {
        const candidate = this.getMemory(id);
        if (candidate.supersededBy || candidate.pendingReview || risky(candidate)) continue;
        const card = this.touchMemory(id, { active: true }) ?? this.getMemory(id);
        selected.set(card.id, card);
        explicitCards.push(card);
      } catch {
        /* ignore unknown memory IDs */
      }
    }
    if (explicitCards.length >= 2) {
      this.reinforceCoActivated(
        explicitCards.map((c) => c.id),
        'co_activated',
        0.15,
      );
      for (let i = 0; i < explicitCards.length; i++) {
        try {
          const refreshed = this.getMemory(explicitCards[i]!.id);
          explicitCards[i] = refreshed;
          selected.set(refreshed.id, refreshed);
        } catch {
          /* ignore */
        }
      }
    }
    // (a) Up to 2 tightly gated 1-hop synaptic neighbors (weight >= 0.60 in compatible cwd)
    const neighborCandidates: Array<{ card: MemoryCard; weight: number }> = [];
    const seenNeighborIds = new Set<string>();
    for (const seed of explicitCards) {
      const expectedScope = reqCwd || normalizeCwd(seed.cwd);
      for (const syn of seed.synapses ?? []) {
        if (syn.weight < 0.6 || selected.has(syn.targetId) || seenNeighborIds.has(syn.targetId)) continue;
        try {
          const neighbor = this.getMemory(syn.targetId);
          if (neighbor.supersededBy || neighbor.pendingReview || risky(neighbor)) continue;
          if (
            options.queryText &&
            !common(seed, neighbor) &&
            !computeLexicalConceptOverlap(options.queryText, neighbor.topic).sharedTerms
          )
            continue;
          if (normalizeCwd(neighbor.cwd) !== expectedScope) continue;
          seenNeighborIds.add(neighbor.id);
          neighborCandidates.push({ card: neighbor, weight: syn.weight });
        } catch {
          /* ignore */
        }
      }
    }
    neighborCandidates.sort((a, b) => b.weight - a.weight || b.card.updatedAt - a.card.updatedAt);
    let addedNeighbors = 0;
    for (const { card: neighbor } of neighborCandidates) {
      if (selected.size >= limit || addedNeighbors >= 2) break;
      selected.set(neighbor.id, neighbor);
      addedNeighbors++;
    }

    // (c) Semantic (cosine >= 0.48) or strong lexical match against queryText/queryEmbedding
    const qText = options.queryText?.trim() ?? '';
    const qVec = options.queryEmbedding ? l2Normalize(options.queryEmbedding) : undefined;
    const activePool =
      selected.size < limit
        ? this.collectExtendedMemoryCandidates({
            includeSuperseded: false,
            queryText: qText,
            queryVec: qVec,
            semanticThreshold: 0.48,
            cwd: options.cwd,
            excludeCwdConflict: true,
          })
        : [];
    if (selected.size < limit && (qText || qVec)) {
      const lowerQ = qText.toLowerCase();
      const matched: Array<{ card: MemoryCard; score: number }> = [];
      for (const card of activePool) {
        if (selected.has(card.id)) continue;
        if (hasCwdConflict(options.cwd, card.cwd)) continue;
        const cached = this.embeddingCache.get(card.id);
        const canCompare = Boolean(
          qVec &&
            cached &&
            cached.vector.length === qVec.length &&
            (!this.semantic || cached.modelId === this.semantic.modelId),
        );
        const semSim = canCompare ? cosineSimilarity(qVec, cached!.vector) : 0;
        let strongLex = false;
        let lexBonus = 0;
        if (qText) {
          const doc = memoryDocumentText(card);
          const overlap = computeLexicalConceptOverlap(qText, doc);
          const exactSub = lowerQ.length >= 3 && doc.toLowerCase().includes(lowerQ);
          strongLex = exactSub || overlap.sharedTerms >= 2 || (overlap.jaccard >= 0.35 && overlap.sharedTerms >= 1);
          lexBonus = (exactSub ? 40 : 0) + overlap.sharedTerms * 12 + overlap.jaccard * 30;
        }
        if (semSim < 0.48 && !strongLex) continue;
        if (!relevance(card, qText, strongLex ? 12 : 0, semSim)) continue;
        const sameCwdBoost = reqCwd && normalizeCwd(card.cwd) === reqCwd ? 15 : 0;
        const total = (semSim >= 0.48 ? semSim * 100 : 0) + lexBonus + sameCwdBoost + (card.pinned ? 10 : 0);
        matched.push({ card, score: total });
      }
      matched.sort((a, b) => b.score - a.score || b.card.updatedAt - a.card.updatedAt);
      for (const item of matched) {
        if (selected.size >= limit) break;
        selected.set(item.card.id, item.card);
      }
    }

    // (b) Same normalized cwd active cards ONLY when non-empty cwd is provided; zero unrelated padding
    if (selected.size < limit && reqCwd && !qText && !qVec) {
      for (const card of activePool) {
        if (selected.size >= limit) break;
        if (selected.has(card.id)) continue;
        if (!card.pendingReview && !risky(card) && normalizeCwd(card.cwd) === reqCwd) {
          selected.set(card.id, card);
        }
      }
    }
    return [...selected.values()];
  }

  async memoriesForContextAsync(options: {
    memoryIds?: string[];
    cwd?: string;
    queryText?: string;
    limit?: number;
  }): Promise<MemoryCard[]> {
    let queryEmbedding: Float32Array | undefined;
    const qText = options.queryText?.trim();
    if (qText && this.semantic?.isReady()) {
      try {
        queryEmbedding = await this.semantic.embed(qText, 'query');
      } catch {
        /* graceful degradation */
      }
    }
    return this.memoriesForContext({ ...options, queryEmbedding });
  }

  searchContext(options: SearchContextOptions): SearchContextResult {
    const rawQuery = options.query.trim();
    if (!rawQuery) throw new Error('Search query must not be empty');
    const scope = options.scope ?? 'all';
    const limit = Math.max(1, Math.min(options.limit ?? 12, 50));
    const reqCwd = normalizeCwd(options.cwd);
    const { lowerQuery, tokens, cjkBigrams } = tokenizeSearchQuery(rawQuery);
    const now = Date.now();
    const recencyBonus = (at: number) => Math.max(0, 8 - Math.max(0, now - at) / (24 * 3600_000));
    const cwdBonus = (itemCwd?: string) => {
      const normItem = normalizeCwd(itemCwd);
      if (!reqCwd || !normItem) return 0;
      if (normItem === reqCwd) return 25;
      if (normItem.startsWith(`${reqCwd}/`) || reqCwd.startsWith(`${normItem}/`)) return 15;
      return -25;
    };
    const scoreText = (header: string, bodyText: string) => {
      const h = header.toLowerCase();
      const b = bodyText.toLowerCase();
      const combined = `${h}\n${b}`;
      let score = 0;
      let matchedTokens = 0;
      let firstAnchor = '';
      if (combined.includes(lowerQuery)) {
        score += 50;
        matchedTokens++;
        firstAnchor = lowerQuery;
      }
      for (const token of tokens) {
        if (!token) continue;
        let hit = false;
        if (h.includes(token)) {
          score += 22;
          hit = true;
        }
        if (b.includes(token)) {
          score += 12;
          hit = true;
        }
        if (hit) {
          matchedTokens++;
          if (!firstAnchor) firstAnchor = token;
        }
      }
      if (cjkBigrams.size > 0) {
        let bigramHits = 0;
        for (const bg of cjkBigrams) {
          if (combined.includes(bg)) {
            bigramHits++;
            if (!firstAnchor) firstAnchor = bg;
          }
        }
        if (bigramHits >= Math.min(2, cjkBigrams.size)) {
          score += bigramHits * 6;
          matchedTokens += bigramHits;
        }
      }
      return { score: matchedTokens > 0 ? score : 0, firstAnchor };
    };
    const buildSnippet = (textValue: string, anchor: string, maxLen = 280) => {
      const clean = String(publicData(textValue));
      if (clean.length <= maxLen) return clean;
      const idx = anchor ? clean.toLowerCase().indexOf(anchor) : -1;
      if (idx < 0) return clean.slice(0, maxLen) + '…';
      const start = Math.max(0, idx - 80);
      const end = Math.min(clean.length, start + maxLen);
      return `${start > 0 ? '…' : ''}${clean.slice(start, end)}${end < clean.length ? '…' : ''}`;
    };

    const queryVec = options.queryEmbedding ? l2Normalize(options.queryEmbedding) : undefined;
    const hits: ContextSearchHit[] = [];
    const directMemoryHits = new Map<string, { card: MemoryCard; hit: ContextSearchHit }>();
    if (scope === 'all' || scope === 'memories') {
      const includeSuperseded = options.includeSuperseded ?? false;
      const cards = this.collectExtendedMemoryCandidates({
        includeSuperseded,
        queryText: rawQuery,
        queryVec,
        semanticThreshold: 0.42,
        cwd: options.cwd,
        excludeCwdConflict: false,
      });
      const cardById = new Map(cards.map((c) => [c.id, c]));
      for (const card of cards) {
        const header = `${card.topic} ${card.tags.join(' ')} ${card.cwd ?? ''}`;
        const { score: lexScore, firstAnchor } = scoreText(header, card.content);
        const cached = !card.supersededBy ? this.embeddingCache.get(card.id) : undefined;
        const canCompareVec = Boolean(
          queryVec &&
            cached &&
            cached.vector.length === queryVec.length &&
            (!this.semantic || cached.modelId === this.semantic.modelId),
        );
        const semSim = canCompareVec ? cosineSimilarity(queryVec, cached!.vector) : 0;
        if (lexScore <= 0 && semSim < 0.42) continue;
        if (options.automatic && !relevance(card, rawQuery, lexScore, semSim)) continue;
        const base = card.supersededBy ? 5 : 30;
        const pinBonus = card.pinned ? (options.automatic ? 4 : 15) : 0;
        const ebbinghausBonus = Math.min(12, (card.accessCount ?? 0) * 2);
        const semScore = semSim >= 0.42 ? Math.max(0, (semSim - 0.3) * 90) : 0;
        const finalScore = Number(
          (
            base +
            pinBonus +
            ebbinghausBonus +
            lexScore +
            semScore +
            cwdBonus(card.cwd) +
            recencyBonus(card.updatedAt)
          ).toFixed(2),
        );
        if (finalScore <= 0) continue;
        const hit: ContextSearchHit = {
          kind: 'memory',
          id: card.id,
          memoryId: card.id,
          score: finalScore,
          recallReason: `关键词 ${lexScore} · 语义 ${semSim.toFixed(2)} · 置顶加分 ${pinBonus}`,
          at: card.updatedAt,
          title: `记忆卡片${card.pinned ? ' [核心]' : ''} · ${card.topic}${card.supersededBy ? '（已被新记忆替代）' : ''}`,
          snippet: buildSnippet(card.content, firstAnchor, 360),
          cwd: card.cwd,
          tags: card.tags,
          ...(card.synapses?.length ? { synapses: card.synapses } : {}),
          taskId: card.sourceTaskId,
          messageId: card.sourceMessageId,
        };
        hits.push(hit);
        directMemoryHits.set(card.id, { card, hit });
      }
      // 1-hop Synaptic Spreading Activation across connected memory neurons (weight >= 0.60, spreadScore >= 32, domain-gated)
      const topSeeds = [...directMemoryHits.values()].sort((a, b) => b.hit.score - a.hit.score).slice(0, 5);
      const spreadCandidates = new Map<string, ContextSearchHit>();
      for (const { card: seedCard, hit: seedHit } of topSeeds) {
        for (const syn of seedCard.synapses ?? []) {
          if (syn.weight < 0.6) continue;
          let targetCard = cardById.get(syn.targetId);
          if (!targetCard) {
            try {
              const fetched = this.getMemory(syn.targetId);
              if (includeSuperseded || !fetched.supersededBy) {
                targetCard = fetched;
                cardById.set(fetched.id, fetched);
              }
            } catch {
              /* ignore missing target */
            }
          }
          if (!targetCard) continue;
          if (hasCwdConflict(seedCard.cwd, targetCard.cwd) || hasCwdConflict(options.cwd, targetCard.cwd)) continue;
          const directTarget = directMemoryHits.get(targetCard.id);
          if (directTarget) {
            directTarget.hit.score = Number((directTarget.hit.score + syn.weight * 8).toFixed(2));
            continue;
          }
          if (options.automatic) continue;
          const spreadScore = Number((seedHit.score * syn.weight * 0.45 + (targetCard.pinned ? 6 : 0)).toFixed(2));
          if (spreadScore < 32) continue;
          const prevSpread = spreadCandidates.get(targetCard.id);
          if (!prevSpread || spreadScore > prevSpread.score) {
            spreadCandidates.set(targetCard.id, {
              kind: 'memory',
              id: targetCard.id,
              memoryId: targetCard.id,
              score: spreadScore,
              at: targetCard.updatedAt,
              title: `记忆卡片${targetCard.pinned ? ' [核心]' : ''} · ${targetCard.topic}（⚡ 突触扩散激活）`,
              snippet: buildSnippet(targetCard.content, '', 360),
              cwd: targetCard.cwd,
              tags: targetCard.tags,
              ...(targetCard.synapses?.length ? { synapses: targetCard.synapses } : {}),
              activatedVia: { memoryId: seedCard.id, topic: seedCard.topic, weight: syn.weight, relation: syn.relation },
              taskId: targetCard.sourceTaskId,
              messageId: targetCard.sourceMessageId,
            });
          }
        }
      }
      for (const spreadHit of spreadCandidates.values()) hits.push(spreadHit);
    }

    if (scope === 'all' || scope === 'works') {
      for (const task of this.tasks.list(200)) {
        const header = `${task.prompt} ${task.cwd ?? ''} ${(task.paths ?? []).join(' ')} ${task.profile ?? ''}`;
        const bodyText = `${task.report ?? ''}\n${task.reason ?? ''}\n${task.contextBrief ?? ''}`;
        const { score, firstAnchor } = scoreText(header, bodyText);
        if (score <= 0) continue;
        const base = task.status === 'completed' ? 18 : 12;
        const finalScore = Number((base + score + cwdBonus(task.cwd) + recencyBonus(task.createdAt)).toFixed(2));
        if (finalScore <= 0) continue;
        hits.push({
          kind: 'work',
          id: task.id,
          taskId: task.id,
          score: finalScore,
          at: task.createdAt,
          title: `后台工作 (${task.status}) · ${String(publicData(task.prompt.slice(0, 100)))}`,
          snippet: buildSnippet(task.report ?? task.reason ?? task.prompt, firstAnchor, 320),
          cwd: task.cwd,
          status: task.status,
          parentTaskId: task.parentTaskId,
          originMessageId: task.originMessageId,
        });
      }
    }

    const msgSeqByHitId = new Map<string, number>();
    if (scope === 'all' || scope === 'messages') {
      for (const msg of this.conversation.allMessages(300)) {
        if (msg.id === options.excludeMessageId) continue;
        const header = `${msg.role} ${msg.paths.join(' ')}`;
        const { score, firstAnchor } = scoreText(header, msg.text);
        if (score <= 0) continue;
        const finalScore = Number((10 + score + recencyBonus(msg.at)).toFixed(2));
        hits.push({
          kind: 'message',
          id: msg.id,
          messageId: msg.id,
          score: finalScore,
          at: msg.at,
          title: `历史对话 (${msg.role === 'user' ? '用户' : 'F.R.I.D.A.Y.'}) · #${msg.seq}`,
          snippet: buildSnippet(msg.text, firstAnchor, 280),
          linkedTaskIds: msg.taskIds.length ? msg.taskIds : undefined,
        });
        msgSeqByHitId.set(msg.id, msg.seq);
      }
    }

    hits.sort((a, b) => b.score - a.score || b.at - a.at);
    const topHits = hits.slice(0, limit);

    // Fetch neighbors only for final message hits (avoids N+1 queries over discarded hits).
    const topMsgSeqs = topHits
      .filter((h) => h.kind === 'message')
      .map((h) => msgSeqByHitId.get(h.id))
      .filter((seq): seq is number => seq !== undefined);
    if (topMsgSeqs.length > 0) {
      const neighborsMap = this.conversation.neighborsBatch(topMsgSeqs, 1);
      for (const hit of topHits) {
        if (hit.kind !== 'message') continue;
        const seq = msgSeqByHitId.get(hit.id);
        if (seq !== undefined) hit.neighbors = neighborsMap.get(seq) ?? [];
      }
    }

    if (options.touch) {
      const touchIds = topHits
        .map((h) => (h.kind === 'memory' ? h.memoryId : undefined))
        .filter((id): id is string => Boolean(id));
      if (touchIds.length > 0) {
        this.atomic(() => {
          for (const id of touchIds) this.touchMemory(id);
        });
      }
    }

    return {
      query: rawQuery,
      scope,
      totalHits: hits.length,
      hits: topHits,
      memoryDirectory: this.memoryDirectory(16),
    };
  }

  async searchContextAsync(options: SearchContextOptions): Promise<SearchContextResult> {
    const rawQuery = options.query.trim();
    if (!rawQuery) throw new Error('Search query must not be empty');
    let queryEmbedding = options.queryEmbedding;
    const needsMemorySearch = options.scope === undefined || options.scope === 'all' || options.scope === 'memories';
    if (!queryEmbedding && needsMemorySearch && this.semantic?.isReady()) {
      try {
        queryEmbedding = await this.semantic.embed(rawQuery, 'query');
      } catch {
        /* graceful degradation */
      }
    }
    return this.searchContext({ ...options, queryEmbedding });
  }

  async backfillEmbeddings(limit = 64, signal?: AbortSignal): Promise<number> {
    const engine = this.semantic;
    if (!engine || signal?.aborted) return 0;
    if (!engine.isReady()) {
      if (!engine.ensureReady) return 0;
      try {
        const ok = await engine.ensureReady(signal);
        if (!ok || signal?.aborted) return 0;
      } catch {
        return 0;
      }
    }
    const maxCount = Math.max(1, Math.floor(limit));
    const pending: Array<{ card: MemoryCard; docText: string; docHash: string }> = [];
    const pageSize = 200;
    for (let offset = 0; pending.length < maxCount; offset += pageSize) {
      if (signal?.aborted) break;
      const rows = this.db
        .prepare(
          `SELECT m.body, m.access_count, m.last_accessed_at, m.last_reinforced_at, m.importance, m.pinned,
                e.model_id AS emb_model_id, e.content_hash AS emb_hash
         FROM memories m
         LEFT JOIN memory_embeddings e ON e.memory_id = m.id
         WHERE m.superseded_by IS NULL
         ORDER BY m.pinned DESC, m.updated_at DESC, m.rowid DESC
         LIMIT ? OFFSET ?`,
        )
        .all(pageSize, offset) as Array<Record<string, unknown>>;
      if (!rows.length) break;
      for (const row of rows) {
        if (pending.length >= maxCount) break;
        const card = parseMemoryRowSafe(row);
        if (!card) continue;
        const docText = memoryDocumentText(card);
        const docHash = computeSemanticContentHash(docText);
        if (row.emb_model_id === engine.modelId && row.emb_hash === docHash) continue;
        const cached = this.embeddingCache.get(card.id);
        if (cached && cached.modelId === engine.modelId && cached.contentHash === docHash) continue;
        pending.push({ card, docText, docHash });
      }
      if (rows.length < pageSize) break;
    }
    if (!pending.length) return 0;

    let updated = 0;
    const batchSize = 16;
    for (let offset = 0; offset < pending.length; offset += batchSize) {
      if (signal?.aborted) break;
      const chunk = pending.slice(offset, offset + batchSize);
      let vectors: Array<Float32Array | undefined>;
      try {
        if (engine.embedBatch) {
          vectors = await engine.embedBatch(
            chunk.map((item) => item.docText),
            'document',
          );
        } else {
          vectors = [];
          for (const item of chunk) {
            if (signal?.aborted) break;
            vectors.push(await engine.embed(item.docText, 'document'));
          }
        }
      } catch {
        continue;
      }
      if (signal?.aborted) break;
      this.atomic(() => {
        const now = Date.now();
        for (let i = 0; i < Math.min(chunk.length, vectors.length); i++) {
          const item = chunk[i]!;
          const vec = vectors[i];
          if (!vec) continue;
          const row = this.db.prepare('SELECT superseded_by FROM memories WHERE id=?').get(item.card.id);
          if (!row || row.superseded_by !== null) continue;
          this.upsertEmbeddingRecord(item.card.id, engine.modelId, item.docHash, vec, now);
          updated++;
        }
      });
    }
    return updated;
  }
}
