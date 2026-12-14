import type { DatabaseSync } from 'node:sqlite';
import type { MemoryCard } from '../view.js';

type Snapshot = {
  id: string;
  body: string | null;
  access_count: number;
  last_accessed_at: number | null;
  last_reinforced_at: number | null;
  importance: number | null;
  pinned: number;
  model_id?: string;
  dim?: number;
  content_hash?: string;
  vector?: string;
};
type Change = { before: Snapshot; after: Snapshot };
const card = (row: Snapshot) => (row.body ? (JSON.parse(row.body) as MemoryCard) : undefined);
const columns = ['body', 'access_count', 'last_accessed_at', 'last_reinforced_at', 'importance', 'pinned'];
const select = (prefix: string) => columns.map((c) => prefix + '.' + c).join(',');
const vector = 'model_id,dim,content_hash,hex(vector) AS vector';

// Capture only the rows touched by a logical operation, including both sides of
// rewired links. All writes and their undo data share the caller's transaction.
export class MemoryLedger {
  private capturing = false;
  constructor(
    private db: DatabaseSync,
    private atomic: <T>(run: () => T) => T,
    private reload: () => void,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS memory_changes(
        seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, action TEXT NOT NULL,
        summary TEXT NOT NULL, changes TEXT NOT NULL, undone INTEGER
      );
      CREATE TEMP TABLE memory_delta AS SELECT m.id,${select('m')},${vector}
        FROM memories m LEFT JOIN memory_embeddings e ON e.memory_id=m.id WHERE 0;
      CREATE TEMP TABLE memory_capture(flag INTEGER);
    `);
    for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
      const id = op === 'INSERT' ? 'NEW.id' : 'OLD.id';
      db.exec(`CREATE TEMP TRIGGER capture_memory_${op} BEFORE ${op} ON main.memories
        WHEN EXISTS(SELECT 1 FROM memory_capture) AND NOT EXISTS(SELECT 1 FROM memory_delta WHERE id=${id})
        BEGIN
          ${
            op === 'INSERT'
              ? 'INSERT INTO memory_delta(id) VALUES(NEW.id);'
              : `INSERT INTO memory_delta SELECT OLD.id,${select('OLD')},${vector}
            FROM (SELECT 1) LEFT JOIN memory_embeddings e ON e.memory_id=OLD.id;`
          }
        END;`);
    }
  }

  private current(id: string): Snapshot {
    return (this.db.prepare(`SELECT m.id,${select('m')} FROM memories m WHERE id=?`).get(id) ?? {
      id,
      body: null,
    }) as Snapshot;
  }

  run<T>(action: string, work: () => T): T {
    if (this.capturing) return work();
    this.capturing = true;
    try {
      return this.atomic(() => {
        this.db.exec('DELETE FROM memory_delta; INSERT INTO memory_capture VALUES(1)');
        const result = work();
        this.db.exec('DELETE FROM memory_capture');
        const changes = (this.db.prepare('SELECT * FROM memory_delta').all() as Snapshot[])
          .map((before) => ({ before, after: this.current(before.id) }))
          .filter((c) => c.before.body !== c.after.body);
        if (changes.length) {
          const primary = changes.filter((c) => {
            const a = card(c.before),
              b = card(c.after);
            return !a || !b || a.updatedAt !== b.updatedAt || a.content !== b.content || a.supersededBy !== b.supersededBy;
          });
          const summary = (primary.length ? primary : changes)
            .map((c) => (card(c.after) ?? card(c.before))!.topic)
            .slice(0, 4)
            .join(' · ');
          this.db
            .prepare('INSERT INTO memory_changes(at,action,summary,changes) VALUES(?,?,?,?)')
            .run(Date.now(), action, summary, JSON.stringify(changes));
        }
        this.db.exec('DELETE FROM memory_delta');
        return result;
      });
    } catch (err) {
      this.reload();
      throw err;
    } finally {
      this.capturing = false;
    }
  }

  revertedAutomaticIds() {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT json_extract(j.value,'$.before.id') AS id
       FROM memory_changes m,json_each(m.changes) j WHERE m.undone=1 AND m.action LIKE '自动%'`,
      )
      .all();
    return new Set(rows.map((r) => String(r.id)));
  }

  history(before = Number.MAX_SAFE_INTEGER) {
    return this.db
      .prepare('SELECT seq,at,action,summary,undone FROM memory_changes WHERE seq<? ORDER BY seq DESC LIMIT 30')
      .all(before);
  }

  private change(seq: number) {
    const row = this.db.prepare('SELECT changes,undone FROM memory_changes WHERE seq=?').get(seq);
    if (!row) throw new Error('整理记录不存在');
    return { undone: row.undone, changes: JSON.parse(String(row.changes)) as Change[] };
  }

  diff(seq: number) {
    return this.change(seq).changes.map((c) => ({ before: card(c.before), after: card(c.after) }));
  }

  undo(seq: number) {
    const result = this.run('回滚 #' + seq, () => {
      const { changes, undone } = this.change(seq);
      if (undone) throw new Error('此记录已回滚');
      for (const { after } of changes) {
        const live = this.current(after.id);
        if (live.body !== after.body) throw new Error('记忆或关联已改变，请先检查后续版本');
      }
      for (const { before, after } of changes) {
        const old = card(before);
        if (!old) {
          this.db.prepare('DELETE FROM memories WHERE id=?').run(before.id);
          continue;
        }
        const live = this.current(before.id);
        // Reads after an edit must not be undone.
        this.db
          .prepare(
            `INSERT INTO memories(id,topic,cwd,superseded_by,updated_at,body,access_count,last_accessed_at,last_reinforced_at,importance,pinned)
          VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET topic=excluded.topic,cwd=excluded.cwd,
          superseded_by=excluded.superseded_by,updated_at=excluded.updated_at,body=excluded.body,
          importance=excluded.importance,pinned=excluded.pinned`,
          )
          .run(
            old.id,
            old.topic,
            old.cwd ?? null,
            old.supersededBy ?? null,
            old.updatedAt,
            before.body,
            live.access_count ?? before.access_count,
            live.last_accessed_at ?? before.last_accessed_at,
            live.last_reinforced_at ?? before.last_reinforced_at,
            live.body && live.importance !== after.importance ? live.importance : before.importance,
            before.pinned,
          );
        this.db.prepare('DELETE FROM memory_embeddings WHERE memory_id=?').run(old.id);
        if (before.vector && before.model_id && before.content_hash && before.dim) {
          this.db
            .prepare(
              'INSERT INTO memory_embeddings(memory_id,model_id,dim,content_hash,vector,updated_at) VALUES(?,?,?,?,?,?)',
            )
            .run(old.id, before.model_id, before.dim, before.content_hash, Buffer.from(before.vector, 'hex'), Date.now());
        }
      }
      this.db.prepare('UPDATE memory_changes SET undone=1 WHERE seq=?').run(seq);
      return { restored: changes.length };
    });
    this.reload();
    return result;
  }

  // Explicit deletion is distinct from reversible archival.
  forget(id: string) {
    if (!this.capturing) this.db.prepare('DELETE FROM memory_changes WHERE instr(changes,?)>0').run(id);
  }
}
