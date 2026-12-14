import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';

test('治理操作可跨重启回滚，保留来源、向量和旧版本', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mem-ledger-'));
  let db = new Store(dir);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let m = db.memories;
  const a = m.saveMemory({ topic: '初始', content: '旧正文', sourceMessageId: 'm1', embedding: new Float32Array([1, 0]) });
  const b = m.saveMemory({ topic: '补充', content: '新正文', sourceTaskId: 't1' });
  const rev = { id: a.id, updatedAt: a.updatedAt };
  m.govern({ ...rev, operation: 'merge', other: b.id, otherUpdatedAt: b.updatedAt, topic: '合并', content: '两段正文' });
  const merged = m.listMemories({})[0]!;
  assert.deepEqual(merged.sourceMessageIds, ['m1']);
  assert.deepEqual(merged.sourceTaskIds, ['t1']);
  assert.equal(m.health().history, 2);
  const seq = Number(m.ledger.history()[0]!.seq);
  db.close();
  db = new Store(dir);
  m = db.memories;
  m.ledger.undo(seq);
  assert.equal(m.health().active, 2);
  assert.equal(m.health().items.find((i) => i.id === a.id)?.indexed, true);
  assert.throws(() => m.ledger.undo(seq));
  m.govern({ ...rev, operation: 'split', topic: '第一', content: '内容一', secondTopic: '第二', secondContent: '内容二' });
  assert.equal(m.health().active, 3);
  const split = Number(m.ledger.history()[0]!.seq);
  assert.throws(() => m.govern({ ...rev, operation: 'hold' }));
  m.ledger.undo(split);
  assert.equal(m.health().active, 2);
  m.govern({ ...rev, operation: 'archive' });
  assert.throws(() => m.getMemory(a.id));
  m.ledger.undo(Number(m.ledger.history()[0]!.seq));
  assert.equal(m.getMemory(a.id).content, a.content);
});
test('自动整理隔离受保护记忆与无依据内容，重复巡检幂等', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mem-review-'));
  const db = new Store(dir);
  const m = db.memories;
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const a = m.saveMemory({ topic: '摄像头隐私', content: '禁止开启', pinned: true });
  const b = m.saveMemory({
    topic: '摄像头隐私',
    content: '默认开启',
    originKind: 'chat',
    sourceMessageId: 'x',
    supersedeId: a.id,
  });
  assert.ok(b.pendingReview);
  assert.ok(!m.getMemory(a.id).supersededBy);
  assert.equal(m.archive(a.id), false);
  assert.ok(m.saveMemory({ topic: '无依据', content: '猜测', originKind: 'chat' }).pendingReview);
  assert.ok(m.health().issues.some((i) => i.kind === '可能冲突'));
  assert.equal(m.searchContext({ query: '无依据', scope: 'memories', automatic: true }).hits.length, 0);
  for (let i = 0; i < 2; i++)
    m.saveMemory({ independent: true, topic: '测试条目', content: '完全相同', sourceMessageId: 's' + i });
  const now = Date.now();
  assert.equal(m.scan(now)?.merged, 1);
  assert.equal(m.scan(now + 1000), undefined);
  assert.equal(m.scan(now + 86400000)?.merged, 0);
  assert.ok(m.health().weekly);
});
