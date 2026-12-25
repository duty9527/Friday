import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ChatMessage, MessagePage, TraceContext, TraceEvent, RouteAction, RoutingRecord, SessionTurnLink } from './view.js';

const MAX_MESSAGE_TEXT_LENGTH = 65_536;

function parseJsonSafe<T>(raw: unknown): T | undefined {
  if (raw === null || raw === undefined) return undefined;
  try {
    return JSON.parse(String(raw)) as T;
  } catch {
    return undefined;
  }
}

export function publicData(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[nested value omitted]';
  if (typeof value === 'string') return (value.slice(0, 8192) + (value.length > 8192 ? '\n[truncated]' : ''))
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[redacted]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]{12,}/gi, 'Bearer [redacted]');
  if (Array.isArray(value)) return value.slice(0, 40).map(item => publicData(item, depth + 1));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).slice(0, 40).map(([key, item]) => [
    key, /^(api.?key|authorization|password|secret|credential|access.?token|refresh.?token)$/i.test(key)
      ? '[redacted]' : publicData(item, depth + 1),
  ]));
  return value;
}

export class Conversation {
  constructor(private readonly db: DatabaseSync, private readonly atomic: <T>(run: () => T) => T) {
    db.exec(`CREATE TABLE IF NOT EXISTS messages(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, request_id TEXT UNIQUE, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS message_tasks(message_id TEXT NOT NULL REFERENCES messages(id), task_id TEXT NOT NULL REFERENCES tasks(id), PRIMARY KEY(message_id,task_id));
      CREATE TABLE IF NOT EXISTS journal(seq INTEGER PRIMARY KEY AUTOINCREMENT, root_id TEXT NOT NULL, task_id TEXT, message_id TEXT, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS journal_root ON journal(root_id,seq);
      CREATE INDEX IF NOT EXISTS journal_task ON journal(task_id,seq);
      CREATE INDEX IF NOT EXISTS journal_message ON journal(message_id,seq);
      CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  }
  meta<T>(key: string): T | undefined {
    const row = this.db.prepare('SELECT value FROM metadata WHERE key=?').get(key);
    return row ? parseJsonSafe<T>(row.value) : undefined;
  }
  setMeta(key: string, value: unknown) {
    this.db.prepare('INSERT INTO metadata VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value));
  }
  emit(event: Omit<TraceEvent, 'id' | 'seq' | 'at'>): TraceEvent {
    let data = publicData(event.data);
    const encoded = JSON.stringify(data);
    if (encoded && encoded.length > 8192) data = { preview: encoded.slice(0, 8192), truncated: true };
    const body = { ...event, id: randomUUID(), at: Date.now(), data };
    const result = this.db.prepare('INSERT INTO journal(root_id,task_id,message_id,body) VALUES(?,?,?,?)')
      .run(event.rootId, event.taskId ?? null, event.messageId ?? null, JSON.stringify(body));
    return { ...body, seq: Number(result.lastInsertRowid) };
  }
  private decodeBatch(rows: Array<Record<string, unknown>>): ChatMessage[] {
    if (!rows.length) return [];
    const messages: ChatMessage[] = [];
    for (const row of rows) {
      const message = parseJsonSafe<ChatMessage>(row.body);
      if (!message) continue;
      message.seq = Number(row.seq);
      messages.push(message);
    }
    if (!messages.length) return [];
    const versionMap = new Map<string, number>();
    const taskIdsMap = new Map<string, string[]>();
    const ids = messages.map(m => m.id);
    for (let i = 0; i < ids.length; i += 200) {
      const chunk = ids.slice(i, i + 200);
      const placeholders = chunk.map(() => '?').join(',');
      const vRows = this.db.prepare(
        `SELECT message_id, coalesce(max(seq),0) AS seq FROM journal WHERE message_id IN (${placeholders}) GROUP BY message_id`,
      ).all(...chunk);
      for (const vr of vRows) {
        versionMap.set(String(vr.message_id), Number(vr.seq));
      }
      const tRows = this.db.prepare(
        `SELECT message_id, task_id FROM message_tasks WHERE message_id IN (${placeholders}) ORDER BY rowid`,
      ).all(...chunk);
      for (const tr of tRows) {
        const mid = String(tr.message_id);
        let list = taskIdsMap.get(mid);
        if (!list) {
          list = [];
          taskIdsMap.set(mid, list);
        }
        list.push(String(tr.task_id));
      }
    }
    for (const msg of messages) {
      msg.version = versionMap.get(msg.id) ?? 0;
      msg.taskIds = taskIdsMap.get(msg.id) ?? [];
    }
    return messages;
  }
  private decode(row: Record<string, unknown>): ChatMessage {
    const decoded = this.decodeBatch([row])[0];
    if (!decoded) throw new Error('Corrupt message record');
    return decoded;
  }
  get(id: string): ChatMessage {
    const row = this.db.prepare('SELECT seq,body FROM messages WHERE id=?').get(id);
    if (!row) throw new Error('Message not found');
    return this.decode(row);
  }
  byRequest(requestId: string): ChatMessage | undefined {
    const row = this.db.prepare('SELECT seq,body FROM messages WHERE request_id=?').get(requestId);
    return row ? this.decodeBatch([row])[0] : undefined;
  }
  create(message: Omit<ChatMessage, 'seq' | 'version' | 'at' | 'taskIds'> & { at?: number }): ChatMessage {
    if (message.text.length > MAX_MESSAGE_TEXT_LENGTH) {
      throw new Error('Message exceeds 65536 character limit');
    }
    return this.atomic(() => {
      const parent = message.replyTo ? this.get(message.replyTo) : undefined;
      const origin = message.origin ?? parent?.origin;
      const sessionId = message.sessionId ?? parent?.sessionId;
      const body = { ...message, origin, ...(sessionId ? { sessionId } : {}), at: message.at ?? Date.now() };
      this.db.prepare('INSERT INTO messages(id,request_id,body) VALUES(?,?,?)').run(body.id, body.requestId ?? null, JSON.stringify(body));
      this.emit({ type: 'message', kind: 'message_created', rootId: body.replyTo ?? body.id, messageId: body.id,
        spanId: body.role === 'user' ? body.id : undefined,
        actor: body.role === 'user' ? 'user' : 'router', label: body.role === 'user' ? '用户消息' : 'Router 回复', status: body.status });
      return this.get(body.id);
    });
  }
  update(id: string, patch: Partial<Pick<ChatMessage, 'text' | 'status' | 'reason' | 'routing' | 'origin' | 'paths' | 'attachments' | 'sessionId' | 'sessionLink' | 'suppressXiaoaiSpeech' | 'deliveryTier'>>) {
    return this.atomic(() => {
      if ('text' in patch && patch.text !== undefined && patch.text.length > MAX_MESSAGE_TEXT_LENGTH) {
        throw new Error('Message exceeds 65536 character limit');
      }
      const message = { ...this.get(id), ...patch };
      if ('sessionLink' in patch && patch.sessionLink === undefined) delete message.sessionLink;
      this.db.prepare('UPDATE messages SET body=? WHERE id=?').run(JSON.stringify(message), id);
      this.emit({ type: 'message', kind: 'message_updated', rootId: message.replyTo ?? id, messageId: id,
        spanId: message.role === 'user' ? id : undefined,
        actor: message.role === 'user' ? 'user' : 'router', label: message.role === 'user' ? '用户消息' : 'Router 公开回复', status: message.status });
      return message;
    });
  }
  /** Persist resolved runtime sessionId/sessionLink on a user message and its replies without breaking timeline step invariants. */
  assignSession(id: string, sessionId: string, sessionLink?: SessionTurnLink, emitTrace = false): ChatMessage {
    return this.atomic(() => {
      const message = { ...this.get(id), sessionId };
      if (sessionLink) message.sessionLink = sessionLink;
      else delete message.sessionLink;
      this.db.prepare('UPDATE messages SET body=? WHERE id=?').run(JSON.stringify(message), id);
      for (const replyId of this.replyIds(id)) {
        const reply = { ...this.get(replyId), sessionId };
        this.db.prepare('UPDATE messages SET body=? WHERE id=?').run(JSON.stringify(reply), replyId);
      }
      if (emitTrace) {
        this.emit({
          type: 'trace',
          kind: 'session_assigned',
          rootId: id,
          messageId: id,
          actor: 'system',
          label: sessionLink?.label ?? '会话归属判定',
          status: 'completed',
          data: { sessionId, ...(sessionLink ? { sessionLink } : {}) },
        });
      }
      return this.get(id);
    });
  }
  recentHumanUserMessages(beforeSeq: number, limit = 8): ChatMessage[] {
    const safeLimit = Math.max(1, Math.min(limit, 50));
    const rows = this.db.prepare(
      `SELECT seq,body FROM messages WHERE seq<? AND json_valid(body)=1 AND (CASE WHEN json_valid(body) THEN json_extract(body,'$.role') END)='user' AND coalesce(CASE WHEN json_valid(body) THEN json_extract(body,'$.source') END,'')!='system' ORDER BY seq DESC LIMIT ?`,
    ).all(beforeSeq, safeLimit);
    return this.decodeBatch(rows).reverse();
  }
  hasUnassignedUserMessages(): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM messages WHERE json_valid(body)=1 AND (CASE WHEN json_valid(body) THEN json_extract(body,'$.role') END)='user' AND (CASE WHEN json_valid(body) THEN json_extract(body,'$.sessionId') END) IS NULL LIMIT 1`).get());
  }
  allUserMessagesChronological(): ChatMessage[] {
    const rows = this.db.prepare(`SELECT seq,body FROM messages WHERE json_valid(body)=1 AND (CASE WHEN json_valid(body) THEN json_extract(body,'$.role') END)='user' ORDER BY seq ASC`).all();
    return this.decodeBatch(rows);
  }
  delete(id: string) {
    this.atomic(() => {
      this.db.prepare('DELETE FROM message_tasks WHERE message_id=?').run(id);
      this.db.prepare('DELETE FROM messages WHERE id=?').run(id);
    });
  }
  routeAction(messageId: string, action: RouteAction, parentSpanId?: string) {
    this.atomic(() => {
      const message = this.get(messageId);
      if (!message.routing) return;
      const actions = [...message.routing.actions];
      const index = actions.findIndex(item => item.id === action.id);
      if (index < 0) actions.push(action); else actions[index] = action;
      // Only a newly appended action can push the oldest out; updating a visible one drops nothing.
      const dropped = index < 0 ? Math.max(0, actions.length - 40) : 0;
      this.update(messageId, { routing: { ...message.routing, actions: actions.slice(-40), omittedActions: (message.routing.omittedActions ?? 0) + dropped } });
      this.emit({ type: 'trace', kind: 'route_action', rootId: messageId, messageId, taskId: action.taskId,
        spanId: action.id, parentSpanId: parentSpanId ?? messageId, actor: 'router', label: action.kind, status: action.status, data: action });
    });
  }
  routeState(messageId: string, status: RoutingRecord['status']) {
    const message = this.get(messageId);
    if (message.routing) this.update(messageId, { routing: { ...message.routing, status,
      actions: message.routing.actions.map(action => action.status === 'pending' && (status === 'failed' || status === 'interrupted') ? { ...action, status: 'interrupted' } : action) } });
  }
  followupState(id: string, state: string) {
    const rows = this.db.prepare(`SELECT id FROM messages WHERE json_valid(messages.body)=1 AND EXISTS (
      SELECT 1 FROM json_each(CASE WHEN json_valid(messages.body) THEN messages.body ELSE '{}' END, '$.routing.actions') WHERE json_extract(value, '$.followupId')=?)`).all(id);
    for (const row of rows) {
      const message = this.get(String(row.id));
      if (message.routing) this.update(message.id, { routing: { ...message.routing,
        actions: message.routing.actions.map(action => action.followupId === id ? { ...action, delivery: state } : action) } });
      for (const action of message.routing?.actions.filter(item => item.followupId === id) ?? []) this.emit({
        type: 'trace', kind: 'followup_state', rootId: message.id, messageId: message.id, taskId: action.taskId,
        spanId: `${action.id}:delivery`, parentSpanId: action.id, actor: 'worker', label: '处理补充要求', status: state,
        data: { followupId: id, taskLabel: action.taskLabel, state } });
    }
  }
  link(messageId: string, taskId: string) {
    this.atomic(() => {
      const inserted = this.db.prepare('INSERT OR IGNORE INTO message_tasks VALUES(?,?)').run(messageId, taskId);
      if (inserted.changes) this.emit({ type: 'trace', kind: 'work_linked', rootId: messageId, messageId, taskId,
        actor: 'router', label: '关联后台工作', status: 'linked' });
    });
  }
  history(before?: number, limit = 8): MessagePage {
    const rows = before === undefined
      ? this.db.prepare('SELECT seq,body FROM messages ORDER BY seq DESC LIMIT ?').all(limit + 1)
      : this.db.prepare('SELECT seq,body FROM messages WHERE seq<? ORDER BY seq DESC LIMIT ?').all(before, limit + 1);
    const items = this.decodeBatch(rows.slice(0, limit)).reverse();
    return { items, hasMore: rows.length > limit, before: items[0]?.seq };
  }
  recentContext(): unknown[] {
    return this.history(undefined, 12).items.map(({ id, role, text, mode, status, taskIds, paths }) => ({ id, role, mode, text: text.slice(-4096), truncated: text.length > 4096, status, taskIds, fileCount: paths.length }));
  }
  allMessages(limit = 500): ChatMessage[] {
    const rows = this.db.prepare('SELECT seq,body FROM messages ORDER BY seq DESC LIMIT ?').all(limit);
    return this.decodeBatch(rows);
  }
  neighbors(seq: number, radius = 1): Array<{ id: string; seq: number; role: 'user' | 'assistant'; preview: string }> {
    const prev = this.db.prepare('SELECT seq,body FROM messages WHERE seq<? ORDER BY seq DESC LIMIT ?').all(seq, radius).reverse();
    const next = this.db.prepare('SELECT seq,body FROM messages WHERE seq>? ORDER BY seq ASC LIMIT ?').all(seq, radius);
    const out: Array<{ id: string; seq: number; role: 'user' | 'assistant'; preview: string }> = [];
    for (const row of [...prev, ...next]) {
      const msg = parseJsonSafe<ChatMessage>(row.body);
      if (!msg) continue;
      out.push({ id: msg.id, seq: Number(row.seq), role: msg.role, preview: String(publicData(msg.text.slice(0, 240))) });
    }
    return out;
  }
  neighborsBatch(
    seqs: number[],
    radius = 1,
  ): Map<number, Array<{ id: string; seq: number; role: 'user' | 'assistant'; preview: string }>> {
    const out = new Map<number, Array<{ id: string; seq: number; role: 'user' | 'assistant'; preview: string }>>();
    const uniqueSeqs = [...new Set(seqs)].filter(Number.isFinite).sort((a, b) => a - b);
    if (!uniqueSeqs.length || radius <= 0) return out;
    const minSeq = Math.max(0, uniqueSeqs[0]! - radius * 2 - 4);
    const maxSeq = uniqueSeqs.at(-1)! + radius * 2 + 4;
    // Narrow range query handles dense sequences in 1 SQL roundtrip; fall back per sparse seq if gaps exist.
    const rangeRows = this.db.prepare('SELECT seq,body FROM messages WHERE seq>=? AND seq<=? ORDER BY seq ASC').all(minSeq, maxSeq);
    if (rangeRows.length <= 1000) {
      const parsed: Array<{ id: string; seq: number; role: 'user' | 'assistant'; preview: string }> = [];
      for (const row of rangeRows) {
        const msg = parseJsonSafe<ChatMessage>(row.body);
        if (!msg) continue;
        parsed.push({ id: msg.id, seq: Number(row.seq), role: msg.role, preview: String(publicData(msg.text.slice(0, 240))) });
      }
      for (const targetSeq of uniqueSeqs) {
        const before = parsed.filter(item => item.seq < targetSeq).slice(-radius);
        const after = parsed.filter(item => item.seq > targetSeq).slice(0, radius);
        if (before.length === radius && after.length === radius) {
          out.set(targetSeq, [...before, ...after]);
        } else {
          out.set(targetSeq, this.neighbors(targetSeq, radius));
        }
      }
      return out;
    }
    for (const seq of uniqueSeqs) {
      out.set(seq, this.neighbors(seq, radius));
    }
    return out;
  }
  /**
   * `after` reads forward for live updates, `before` reads the window that precedes a known event,
   * and neither reads the most recent window, so a long-running work can be opened where it is now
   * instead of replaying its first hour. Every direction returns durable sequence order.
   */
  trace(filter: { messageId?: string; taskId?: string }, after?: number, before?: number): TraceEvent[] {
    const limit = 60;
    // A work's process starts with the Router turn that created it, so that decision stays visible
    // instead of a Worker apparently starting on its own. Only the creating round's message-level
    // rows are added: rows stamped with a sibling work's id belong to that sibling, not to this one.
    const origin = filter.taskId ? this.originMessage(filter.taskId) : undefined;
    // A message's own round is what happened because of it, including the replies its Router turns
    // produced. Work events belong to the message that created the work, so a later follow-up's
    // routing decision cannot appear inside an earlier round.
    const own = filter.messageId ? [filter.messageId, ...this.replyIds(filter.messageId)] : [];
    const listed = own.map(() => '?').join(',');
    const replyMatch = `(task_id IS NULL AND (CASE WHEN json_valid(body) THEN json_extract(body,'$.type') END)='message' AND message_id IN (SELECT mt.message_id FROM message_tasks mt JOIN messages m ON m.id = mt.message_id WHERE mt.task_id=? AND (CASE WHEN json_valid(m.body) THEN json_extract(m.body,'$.role') END)='assistant'))`;
    const scope = filter.taskId
      ? (origin ? `(task_id=? OR (message_id=? AND task_id IS NULL) OR ${replyMatch})` : `(task_id=? OR ${replyMatch})`)
      : filter.messageId
        ? `(root_id=? OR message_id IN (${listed}) OR task_id IN (SELECT task_id FROM message_tasks WHERE message_id=?))
          AND (message_id IS NULL OR message_id IN (${listed}))` : '';
    const args = filter.taskId
      ? (origin ? [filter.taskId, origin, filter.taskId] : [filter.taskId, filter.taskId])
      : filter.messageId ? [filter.messageId, ...own, filter.messageId, ...own] : [];
    const where = [scope, after !== undefined ? 'seq>?' : 'seq<?']
      .filter(Boolean).join(' AND ');
    const anchor = after !== undefined ? after : before !== undefined ? before : Number.MAX_SAFE_INTEGER;
    const descending = after === undefined;
    const sql = `SELECT seq,body FROM journal${where ? ` WHERE ${where}` : ''} ORDER BY seq ${descending ? 'DESC' : 'ASC'} LIMIT ${limit}`;
    const rows = this.db.prepare(sql).all(...args, anchor) as Array<Record<string, unknown>>;
    if (descending) rows.reverse();
    const events: TraceEvent[] = [];
    for (const row of rows) {
      const parsed = parseJsonSafe<TraceEvent>(row.body);
      if (parsed) events.push({ ...parsed, seq: Number(row.seq) });
    }
    return events;
  }
  private replyIds(messageId: string): string[] {
    return this.db.prepare("SELECT id FROM messages WHERE (CASE WHEN json_valid(body) THEN json_extract(body,'$.replyTo') END)=?").all(messageId).map(row => String(row.id));
  }
  private originMessage(taskId: string): string | undefined {
    const row = this.db.prepare('SELECT body FROM tasks WHERE id=?').get(taskId);
    if (!row) return undefined;
    const parsed = parseJsonSafe<{ originMessageId?: string }>(row.body);
    return typeof parsed?.originMessageId === 'string' ? parsed.originMessageId : undefined;
  }
  latestSeq(): number { return Number(this.db.prepare('SELECT coalesce(max(seq),0) AS seq FROM journal').get()!.seq); }
  userTurnsPage(beforeSeq?: number, limit = 120): { items: ChatMessage[]; hasMore: boolean; before?: number; totalUsers: number } {
    const safeLimit = Math.max(1, Math.min(limit, 200));
    const totalUsers = Number(this.db.prepare("SELECT count(*) AS cnt FROM messages WHERE (CASE WHEN json_valid(body) THEN json_extract(body,'$.role') END)='user'").get()!.cnt);
    const rows = beforeSeq === undefined
      ? this.db.prepare("SELECT seq,body FROM messages WHERE (CASE WHEN json_valid(body) THEN json_extract(body,'$.role') END)='user' ORDER BY seq DESC LIMIT ?").all(safeLimit + 1)
      : this.db.prepare("SELECT seq,body FROM messages WHERE (CASE WHEN json_valid(body) THEN json_extract(body,'$.role') END)='user' AND seq<? ORDER BY seq DESC LIMIT ?").all(beforeSeq, safeLimit + 1);
    const items = this.decodeBatch(rows.slice(0, safeLimit));
    return { items, hasMore: rows.length > safeLimit, before: items.at(-1)?.seq, totalUsers };
  }
  repliesForMessages(messageIds: string[]): ChatMessage[] {
    if (!messageIds.length) return [];
    const results: ChatMessage[] = [];
    for (let i = 0; i < messageIds.length; i += 200) {
      const chunk = messageIds.slice(i, i + 200);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db.prepare(`SELECT seq,body FROM messages WHERE (CASE WHEN json_valid(body) THEN json_extract(body,'$.replyTo') END) IN (${placeholders}) ORDER BY seq ASC`).all(...chunk);
      results.push(...this.decodeBatch(rows));
    }
    return results.sort((a, b) => a.seq - b.seq);
  }
  mindmapSpan(seq: number, spanId: string): Record<string, unknown> {
    const row = this.db.prepare('SELECT body FROM journal WHERE seq=?').get(seq);
    const event = parseJsonSafe<TraceEvent>(row?.body);
    if (!event || event.type !== 'trace' || event.kind !== 'span' || event.spanId !== spanId ||
        (event.actor !== 'router' && event.actor !== 'worker')) return {};
    // Only expose the public fields used in the snapshot, never the whole SDK event.
    const data = event.data as Record<string, unknown> | undefined;
    const detail = (data?.detail ?? data) as Record<string, unknown> | undefined;
    const summary = data?.summary as Record<string, unknown> | undefined;
    if (event.label === '模型推理调用') {
      if (event.status === 'started') {
        return { request: { provider: detail?.provider, model: detail?.model, api: detail?.api,
          thinkingLevel: detail?.thinkingLevel, tools: detail?.tools } };
      }
      return {
        output: summary?.publicText ?? detail?.publicText,
        outputTruncated: Boolean(summary?.publicTextTruncated || detail?.publicTextTruncated || detail?.truncated),
        contextSummary: detail?.contextSummary,
        failure: detail?.errorMessage ?? detail?.reason,
        tools: Array.isArray(detail?.toolCalls) ? detail.toolCalls.map(t => t?.name).filter(Boolean) : undefined,
      };
    }
    if (event.status === 'started') {
      const input = detail?.input ?? summary?.input ?? detail?.preview;
      const truncated = detail?.truncated || (detail?.input as { truncated?: boolean })?.truncated || (detail?.input == null && summary?.inputTruncated);
      return { input, inputTruncated: Boolean(truncated) };
    }
    const output = detail?.output ?? data?.output ?? summary?.publicText ?? summary?.output ?? detail?.reason;
    const truncated = data?.outputTruncated || detail?.truncated || (detail?.output == null && summary?.outputTruncated);
    return { output, outputTruncated: Boolean(truncated), preview: detail?.preview };
  }
  structuredJournalForScopes(messageIds: string[], taskIds: string[], limit = 8000): TraceEvent[] {
    const uniqueMsgIds = [...new Set(messageIds.filter(Boolean))];
    const uniqueTaskIds = [...new Set(taskIds.filter(Boolean))];
    if (!uniqueMsgIds.length && !uniqueTaskIds.length) return [];
    const safeLimit = Math.max(100, Math.min(Math.floor(limit), 50_000));
    const bySeq = new Map<number, TraceEvent>();
    const collectColumn = (column: 'root_id' | 'message_id' | 'task_id', ids: string[]) => {
      for (let i = 0; i < ids.length; i += 100) {
        const chunk = ids.slice(i, i + 100);
        const placeholders = chunk.map(() => '?').join(',');
        const rows = this.db.prepare(
          `SELECT seq,body FROM journal WHERE ${column} IN (${placeholders}) AND coalesce(CASE WHEN json_valid(body) THEN json_extract(body,'$.kind') END,'') NOT IN ('visible_text','message_updated') ORDER BY seq DESC LIMIT ?`,
        ).all(...chunk, safeLimit) as Array<Record<string, unknown>>;
        for (const row of rows) {
          const seq = Number(row.seq);
          if (bySeq.has(seq)) continue;
          const parsed = parseJsonSafe<TraceEvent>(row.body);
          if (parsed) bySeq.set(seq, { ...parsed, seq });
        }
      }
    };
    if (uniqueMsgIds.length) {
      collectColumn('root_id', uniqueMsgIds);
      collectColumn('message_id', uniqueMsgIds);
    }
    if (uniqueTaskIds.length) {
      collectColumn('root_id', uniqueTaskIds);
      collectColumn('task_id', uniqueTaskIds);
    }
    const sorted = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
    return sorted.length > safeLimit ? sorted.slice(-safeLimit) : sorted;
  }
  recover() {
    this.atomic(() => {
      const rows = this.db.prepare("SELECT seq,body FROM messages WHERE (CASE WHEN json_valid(body) THEN json_extract(body,'$.status') END) IN ('queued','processing','streaming')").all() as Array<Record<string, unknown>>;
      for (const message of this.decodeBatch(rows)) {
        this.update(message.id, { status: 'interrupted', reason: '服务中断，处理进度未确认；已保留内容，不自动重发或重放。',
          routing: message.routing ? { ...message.routing, status: 'interrupted', actions: message.routing.actions.map(action => action.status === 'pending' ? { ...action, status: 'interrupted' } : action) } : undefined });
      }
      const latestSpans = this.db.prepare(`SELECT body FROM journal WHERE seq IN (
        SELECT max(seq) FROM journal WHERE (CASE WHEN json_valid(body) THEN json_extract(body,'$.spanId') END) IS NOT NULL GROUP BY CASE WHEN json_valid(body) THEN json_extract(body,'$.spanId') END)`).all() as Array<Record<string, unknown>>;
      for (const row of latestSpans) {
        const event = parseJsonSafe<TraceEvent>(row.body);
        if (event && event.type === 'trace' && ['started', 'running', 'requested', 'streaming'].includes(event.status)) {
          const { seq: _seq, id: _id, at: _at, ...previous } = event;
          this.emit({ ...previous, status: 'interrupted', data: { reason: '服务重启，未确认完成，不自动重放。' } });
        }
      }
    });
  }
  span(context: TraceContext, actor: TraceEvent['actor'], label: string, status: string, data?: unknown) {
    return this.emit({ ...context, type: 'trace', kind: 'span', actor, label, status, data });
  }
}
