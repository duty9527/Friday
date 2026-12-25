import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { RouterMatter, WorkflowCandidate } from '../view.js';

export type InboxEventKind = 'WORKER_REPORT' | 'WORKER_FAILED' | 'TIMER_DUE' | 'SYSTEM';
export type InboxEventStatus = 'pending' | 'processing' | 'done' | 'failed';

export interface InboxEventRecord {
  id: string;
  kind: InboxEventKind;
  dedupKey: string;
  taskId?: string;
  payload: Record<string, unknown>;
  status: InboxEventStatus;
  leaseUntil?: number;
  attempts: number;
  createdAt: number;
  updatedAt: number;
}

export interface RouterSegmentHandoff {
  segmentIndex: number;
  coveredCount: number;
  coveredUpToSeq?: number;
  summary: string;
  keyPaths: string[];
  activeDecisions: string[];
  generatedAt: number;
  source: 'async_model' | 'rule_fallback';
}

const ROUTER_HANDOFF_META_KEY = 'router_segment_handoff';
const CONSTRAINT_LINE_RE = /(?:不要|别|禁止|严禁|不得|不允许|不能|必须|务必|仅限|只许|只能|优先|默认|保持|切忌|千万别|一定不要|别动|别改)/;
const DEFAULT_SNOOZE_MS = 14 * 86_400_000;

function parseJsonSafe<T>(raw: unknown): T | undefined {
  if (raw === null || raw === undefined) return undefined;
  try {
    return JSON.parse(String(raw)) as T;
  } catch {
    return undefined;
  }
}

/**
 * Extracts explicit negative/positive constraints from a Boss verbatim message
 * so out-of-window matter ledgers preserve hard boundaries across segment compaction.
 */
export function extractExplicitConstraints(text: string, maxItems = 4): string[] {
  const clean = text.replace(/\r\n/g, '\n').trim();
  if (!clean || clean.length < 4) return [];
  const clauses = clean
    .split(/[。！？；;\n]+/)
    .map(s => s.trim())
    .filter(s => s.length >= 4 && s.length <= 160 && CONSTRAINT_LINE_RE.test(s));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const clause of clauses) {
    const key = clause.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clause);
    if (out.length >= maxItems) break;
  }
  return out;
}

/**
 * Out-of-window durable harness persistence:
 * 1. `inbox_events`: durable idempotent event inbox with lease claiming & restart recovery.
 * 2. `router_matters`: active matter briefs & working constraints ledger (decided vs open questions).
 * 3. `workflow_candidates`: idle repeated-workflow candidates with cooldown / permanent dismiss.
 * 4. `router_segment_handoff`: async soft-compaction segment handoff checkpoint.
 */
export class HarnessStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly atomic: <T>(run: () => T) => T,
  ) {}

  // --- Durable Event Inbox ---

  enqueueInbox(input: {
    kind: InboxEventKind;
    dedupKey: string;
    taskId?: string;
    payload: Record<string, unknown>;
    now?: number;
  }): { event: InboxEventRecord; created: boolean } {
    const now = input.now ?? Date.now();
    return this.atomic(() => {
      const existing = this.db
        .prepare('SELECT * FROM inbox_events WHERE dedup_key=?')
        .get(input.dedupKey) as Record<string, unknown> | undefined;
      if (existing) {
        return { event: this.decodeInboxRow(existing), created: false };
      }
      const record: InboxEventRecord = {
        id: randomUUID(),
        kind: input.kind,
        dedupKey: input.dedupKey,
        ...(input.taskId ? { taskId: input.taskId } : {}),
        payload: input.payload,
        status: 'pending',
        attempts: 0,
        createdAt: now,
        updatedAt: now,
      };
      this.db
        .prepare(
          'INSERT INTO inbox_events(id, kind, dedup_key, task_id, payload_json, status, lease_until, attempts, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
        )
        .run(
          record.id,
          record.kind,
          record.dedupKey,
          record.taskId ?? null,
          JSON.stringify(record.payload),
          record.status,
          null,
          0,
          now,
          now,
        );
      return { event: record, created: true };
    });
  }

  claimPendingInbox(kind: InboxEventKind, options?: { limit?: number; leaseMs?: number; now?: number }): InboxEventRecord[] {
    const now = options?.now ?? Date.now();
    const limit = Math.max(1, Math.min(options?.limit ?? 10, 50));
    const leaseUntil = now + Math.max(5_000, options?.leaseMs ?? 120_000);
    return this.atomic(() => {
      const rows = this.db
        .prepare(
          `SELECT * FROM inbox_events
           WHERE kind=? AND (status='pending' OR (status='processing' AND lease_until IS NOT NULL AND lease_until <= ?))
           ORDER BY created_at ASC LIMIT ?`,
        )
        .all(kind, now, limit) as Array<Record<string, unknown>>;
      const claimed: InboxEventRecord[] = [];
      for (const row of rows) {
        const id = String(row.id);
        this.db
          .prepare('UPDATE inbox_events SET status=?, lease_until=?, attempts=attempts+1, updated_at=? WHERE id=?')
          .run('processing', leaseUntil, now, id);
        const updated = this.db.prepare('SELECT * FROM inbox_events WHERE id=?').get(id) as Record<string, unknown>;
        claimed.push(this.decodeInboxRow(updated));
      }
      return claimed;
    });
  }

  requeueInbox(id: string, now = Date.now()): void {
    this.db
      .prepare('UPDATE inbox_events SET status=?, lease_until=NULL, updated_at=? WHERE id=?')
      .run('pending', now, id);
  }

  settleInbox(id: string, status: 'done' | 'failed', now = Date.now()): void {
    this.db
      .prepare('UPDATE inbox_events SET status=?, lease_until=NULL, updated_at=? WHERE id=?')
      .run(status, now, id);
  }

  listPendingInbox(kind?: InboxEventKind, limit = 50): InboxEventRecord[] {
    const rows = kind
      ? (this.db
          .prepare("SELECT * FROM inbox_events WHERE kind=? AND status IN ('pending','processing') ORDER BY created_at ASC LIMIT ?")
          .all(kind, limit) as Array<Record<string, unknown>>)
      : (this.db
          .prepare("SELECT * FROM inbox_events WHERE status IN ('pending','processing') ORDER BY created_at ASC LIMIT ?")
          .all(limit) as Array<Record<string, unknown>>);
    return rows.map(r => this.decodeInboxRow(r));
  }

  hasPendingReportInbox(taskId: string): boolean {
    const row = this.db
      .prepare("SELECT 1 FROM inbox_events WHERE task_id=? AND kind='WORKER_REPORT' AND status IN ('pending','processing') LIMIT 1")
      .get(taskId);
    return Boolean(row);
  }

  releaseExpiredInboxLeases(now = Date.now(), options?: { forceAll?: boolean }): number {
    const res = options?.forceAll
      ? this.db
          .prepare("UPDATE inbox_events SET status='pending', lease_until=NULL, updated_at=? WHERE status='processing'")
          .run(now)
      : this.db
          .prepare("UPDATE inbox_events SET status='pending', lease_until=NULL, updated_at=? WHERE status='processing' AND (lease_until IS NULL OR lease_until <= ?)")
          .run(now, now);
    return Number(res.changes ?? 0);
  }

  private decodeInboxRow(row: Record<string, unknown>): InboxEventRecord {
    return {
      id: String(row.id),
      kind: String(row.kind) as InboxEventKind,
      dedupKey: String(row.dedup_key),
      ...(row.task_id ? { taskId: String(row.task_id) } : {}),
      payload: parseJsonSafe<Record<string, unknown>>(row.payload_json) ?? {},
      status: String(row.status) as InboxEventStatus,
      ...(typeof row.lease_until === 'number' ? { leaseUntil: row.lease_until } : {}),
      attempts: Number(row.attempts ?? 0),
      createdAt: Number(row.created_at ?? 0),
      updatedAt: Number(row.updated_at ?? 0),
    };
  }

  // --- Out-of-window Matter Space & Working Constraints Ledger ---

  upsertMatter(input: {
    key: string;
    title: string;
    cwd?: string;
    taskId?: string;
    addConstraints?: string[];
    addOpenQuestion?: { taskId: string; question: string; askedAt: number };
    resolveOpenQuestionTaskId?: string;
    addDiscussedNote?: string;
    status?: 'active' | 'resolved';
    now?: number;
  }): RouterMatter {
    const now = input.now ?? Date.now();
    return this.atomic(() => {
      const existingRow = this.db
        .prepare('SELECT body FROM router_matters WHERE id=?')
        .get(input.key) as { body?: string } | undefined;
      const existing = existingRow?.body ? parseJsonSafe<RouterMatter>(existingRow.body) : undefined;
      const constraints = [...(existing?.decidedConstraints ?? [])];
      for (const raw of input.addConstraints ?? []) {
        const clean = raw.trim().slice(0, 180);
        if (clean && !constraints.includes(clean)) constraints.push(clean);
      }
      const openQuestions = [...(existing?.openQuestions ?? [])];
      if (input.resolveOpenQuestionTaskId) {
        for (let i = openQuestions.length - 1; i >= 0; i--) {
          if (openQuestions[i]!.taskId === input.resolveOpenQuestionTaskId) openQuestions.splice(i, 1);
        }
      }
      if (input.addOpenQuestion) {
        const idx = openQuestions.findIndex(q => q.taskId === input.addOpenQuestion!.taskId);
        const item = {
          taskId: input.addOpenQuestion.taskId,
          question: input.addOpenQuestion.question.slice(0, 200),
          askedAt: input.addOpenQuestion.askedAt,
        };
        if (idx >= 0) openQuestions[idx] = item;
        else openQuestions.push(item);
      }
      const discussedNotes = [...(existing?.discussedNotes ?? [])];
      if (input.addDiscussedNote?.trim()) {
        const note = input.addDiscussedNote.trim().slice(0, 200);
        if (!discussedNotes.includes(note)) discussedNotes.push(note);
      }
      const activeTaskIds = [...new Set([
        ...(existing?.activeTaskIds ?? []),
        ...(input.taskId ? [input.taskId] : []),
      ])].slice(-12);

      const matter: RouterMatter = {
        id: input.key,
        title: (input.title || existing?.title || input.key).slice(0, 140),
        ...(input.cwd ?? existing?.cwd ? { cwd: input.cwd ?? existing?.cwd } : {}),
        status: input.status ?? existing?.status ?? 'active',
        decidedConstraints: constraints.slice(-16),
        openQuestions: openQuestions.slice(-8),
        discussedNotes: discussedNotes.slice(-8),
        activeTaskIds,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      this.db
        .prepare(
          'INSERT INTO router_matters(id, cwd, status, updated_at, body) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET cwd=excluded.cwd, status=excluded.status, updated_at=excluded.updated_at, body=excluded.body',
        )
        .run(matter.id, matter.cwd ?? null, matter.status, matter.updatedAt, JSON.stringify(matter));
      return matter;
    });
  }

  removeActiveTaskFromMatters(taskId: string, now = Date.now()): void {
    const rows = this.db
      .prepare("SELECT id, body FROM router_matters WHERE status='active'")
      .all() as Array<{ id: string; body: string }>;
    for (const row of rows) {
      const m = parseJsonSafe<RouterMatter>(row.body);
      if (!m) continue;
      const hadTask = m.activeTaskIds.includes(taskId);
      const hadQ = m.openQuestions.some(q => q.taskId === taskId);
      if (!hadTask && !hadQ) continue;
      m.activeTaskIds = m.activeTaskIds.filter(id => id !== taskId);
      m.openQuestions = m.openQuestions.filter(q => q.taskId !== taskId);
      m.updatedAt = now;
      this.db
        .prepare('UPDATE router_matters SET updated_at=?, body=? WHERE id=?')
        .run(now, JSON.stringify(m), m.id);
    }
  }

  listActiveMatters(limit = 6): RouterMatter[] {
    const rows = this.db
      .prepare("SELECT body FROM router_matters WHERE status='active' ORDER BY updated_at DESC LIMIT ?")
      .all(Math.max(1, limit)) as Array<{ body: string }>;
    return rows
      .map(r => parseJsonSafe<RouterMatter>(r.body))
      .filter((m): m is RouterMatter => Boolean(m));
  }

  getMatterForCwd(cwd: string | undefined): RouterMatter | undefined {
    if (!cwd) return undefined;
    const row = this.db
      .prepare("SELECT body FROM router_matters WHERE cwd=? AND status='active' ORDER BY updated_at DESC LIMIT 1")
      .get(cwd) as { body?: string } | undefined;
    return row?.body ? parseJsonSafe<RouterMatter>(row.body) : undefined;
  }

  /**
   * Builds a compact budget-split digest for Router injection:
   * 70% budget reserved for decided constraints / active matters,
   * 30% budget reserved for pending open questions so constraints never crowd out pending Boss decisions.
   */
  buildWorkingLedgerDigest(maxChars = 1200): {
    matters: Array<{ id: string; title: string; cwd?: string; decidedConstraints: string[]; activeTaskCount: number }>;
    openQuestions: Array<{ matter: string; taskId: string; question: string }>;
  } | undefined {
    const active = this.listActiveMatters(5);
    if (!active.length) return undefined;
    const constraintBudget = Math.floor(maxChars * 0.7);
    const questionBudget = Math.max(200, maxChars - constraintBudget);

    const matters: Array<{ id: string; title: string; cwd?: string; decidedConstraints: string[]; activeTaskCount: number }> = [];
    let usedC = 0;
    for (const m of active) {
      if (!m.decidedConstraints.length && !m.activeTaskIds.length && !m.openQuestions.length) continue;
      const keptConstraints: string[] = [];
      for (const c of m.decidedConstraints.slice(-6)) {
        if (usedC + c.length + 12 > constraintBudget) break;
        keptConstraints.push(c);
        usedC += c.length + 12;
      }
      matters.push({
        id: m.id,
        title: m.title.slice(0, 80),
        ...(m.cwd ? { cwd: m.cwd } : {}),
        decidedConstraints: keptConstraints,
        activeTaskCount: m.activeTaskIds.length,
      });
    }

    const openQuestions: Array<{ matter: string; taskId: string; question: string }> = [];
    let usedQ = 0;
    for (const m of active) {
      for (const q of m.openQuestions) {
        if (usedQ + q.question.length + 20 > questionBudget) break;
        openQuestions.push({ matter: m.title.slice(0, 60), taskId: q.taskId, question: q.question });
        usedQ += q.question.length + 20;
      }
    }

    if (!matters.length && !openQuestions.length) return undefined;
    return { matters, openQuestions };
  }

  // --- Segment Handoff Checkpoint ---

  getSegmentHandoff(): RouterSegmentHandoff | undefined {
    const row = this.db.prepare('SELECT value FROM metadata WHERE key=?').get(ROUTER_HANDOFF_META_KEY) as { value?: string } | undefined;
    return row?.value ? parseJsonSafe<RouterSegmentHandoff>(row.value) : undefined;
  }

  saveSegmentHandoff(handoff: RouterSegmentHandoff | null): void {
    this.db
      .prepare('INSERT INTO metadata(key, value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(ROUTER_HANDOFF_META_KEY, JSON.stringify(handoff));
  }

  // --- Workflow Sedimentation Candidates ---

  getWorkflowCandidateByFingerprint(fingerprint: string): WorkflowCandidate | undefined {
    const row = this.db
      .prepare('SELECT body FROM workflow_candidates WHERE fingerprint=?')
      .get(fingerprint) as { body?: string } | undefined;
    return row?.body ? parseJsonSafe<WorkflowCandidate>(row.body) : undefined;
  }

  upsertWorkflowCandidate(input: {
    fingerprint: string;
    kind: 'timer' | 'plugin';
    title: string;
    suggestion: string;
    samplePrompt: string;
    occurrences: number;
    lastSeenAt: number;
    now?: number;
  }): WorkflowCandidate {
    const now = input.now ?? Date.now();
    return this.atomic(() => {
      const existing = this.getWorkflowCandidateByFingerprint(input.fingerprint);
      const candidate: WorkflowCandidate = {
        id: existing?.id ?? randomUUID(),
        fingerprint: input.fingerprint,
        kind: input.kind,
        title: input.title.slice(0, 80),
        suggestion: input.suggestion.slice(0, 240),
        samplePrompt: input.samplePrompt.slice(0, 240),
        occurrences: Math.max(existing?.occurrences ?? 0, input.occurrences),
        status: existing?.status === 'snoozed' && (existing.cooldownUntil ?? 0) <= now
          ? 'pending'
          : (existing?.status ?? 'pending'),
        ...(existing?.cooldownUntil && existing.cooldownUntil > now ? { cooldownUntil: existing.cooldownUntil } : {}),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        lastSeenAt: Math.max(existing?.lastSeenAt ?? 0, input.lastSeenAt),
      };
      this.db
        .prepare(
          'INSERT INTO workflow_candidates(id, fingerprint, status, updated_at, body) VALUES(?,?,?,?,?) ON CONFLICT(fingerprint) DO UPDATE SET status=excluded.status, updated_at=excluded.updated_at, body=excluded.body',
        )
        .run(candidate.id, candidate.fingerprint, candidate.status, candidate.updatedAt, JSON.stringify(candidate));
      return candidate;
    });
  }

  setWorkflowCandidateStatus(
    id: string,
    status: 'accepted' | 'snoozed' | 'dismissed',
    options?: { cooldownMs?: number; now?: number },
  ): WorkflowCandidate {
    const now = options?.now ?? Date.now();
    const row = this.db.prepare('SELECT body FROM workflow_candidates WHERE id=?').get(id) as { body?: string } | undefined;
    const existing = row?.body ? parseJsonSafe<WorkflowCandidate>(row.body) : undefined;
    if (!existing) throw new Error(`Workflow candidate not found: ${id}`);
    const updated: WorkflowCandidate = {
      ...existing,
      status,
      updatedAt: now,
      ...(status === 'snoozed' ? { cooldownUntil: now + (options?.cooldownMs ?? DEFAULT_SNOOZE_MS) } : { cooldownUntil: undefined }),
    };
    this.db
      .prepare('UPDATE workflow_candidates SET status=?, updated_at=?, body=? WHERE id=?')
      .run(updated.status, updated.updatedAt, JSON.stringify(updated), updated.id);
    return updated;
  }

  listWorkflowCandidates(options?: { status?: WorkflowCandidate['status']; limit?: number; now?: number }): WorkflowCandidate[] {
    const now = options?.now ?? Date.now();
    const limit = Math.max(1, options?.limit ?? 20);
    const rows = options?.status
      ? (this.db
          .prepare('SELECT body FROM workflow_candidates WHERE status=? ORDER BY updated_at DESC LIMIT ?')
          .all(options.status, limit) as Array<{ body: string }>)
      : (this.db
          .prepare('SELECT body FROM workflow_candidates ORDER BY updated_at DESC LIMIT ?')
          .all(limit) as Array<{ body: string }>);
    return rows
      .map(r => parseJsonSafe<WorkflowCandidate>(r.body))
      .filter((c): c is WorkflowCandidate => {
        if (!c) return false;
        if (options?.status === 'pending' && c.cooldownUntil && c.cooldownUntil > now) return false;
        return true;
      });
  }
}
