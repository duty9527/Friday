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

test('每月压缩版本链，保留规则，撤销后不重复压缩', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mem-compress-'));
  const db = new Store(dir),
    m = db.memories;
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  for (const topic of ['机器配置', '授权规则']) {
    let card = m.saveMemory({ topic, content: '第一版', sourceMessageId: 'origin' });
    for (let i = 0; i < 6; i++) card = m.saveMemory({ topic, content: '配置' + i, supersedeId: card.id });
  }
  const now = Date.now();
  assert.equal(m.scan(now)?.compressed, 3);
  assert.equal(m.health().history, 9);
  assert.ok(!m.health().issues.some((i) => i.kind === '版本断链'));
  m.ledger.undo(Number(m.ledger.history()[0]!.seq));
  assert.equal(m.health().history, 12);
  assert.equal(m.scan(now + 31 * 86400000)?.compressed, 0);
});

test('只补录机主原话，暂停猜测，按使用时间归档，保留近似且冲突的内容', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mem-evidence-'));
  const db = new Store(dir),
    m = db.memories;
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const text = '报告按日期倒序排列并标注年份';
  for (const id of ['a', 'b', 'system'])
    db.conversation.create({
      id,
      role: 'user',
      text: '记住：' + text,
      source: id === 'system' ? 'system' : undefined,
      paths: [],
      mode: 'offline',
      status: 'completed',
    });
  const pref = m.saveMemory({ topic: '报告偏好', content: text });
  const guess = m.saveMemory({ topic: '用户偏好', content: '推测可能喜欢紫色' });
  const temp = m.saveMemory({ topic: '当时的临时记录', content: '仅当天有效' });
  const a = m.saveMemory({ independent: true, topic: '同步策略', content: '禁止开启' });
  const b = m.saveMemory({ independent: true, topic: '同步策略', content: '必须开启' });
  const now = Date.now() + 2 * 86400000;
  const summary = m.scan(now)!;
  assert.equal(summary.repaired, 1);
  assert.deepEqual(m.inspect(pref.id).messages.sort(), ['a', 'b']);
  assert.equal(m.getMemory(pref.id).importance, 80);
  assert.ok(m.getMemory(guess.id).pendingReview);
  assert.throws(() => m.getMemory(temp.id));
  assert.ok(m.health().issues.some((i) => i.kind === '可能冲突'));
  m.govern({ operation: 'separate', id: a.id, updatedAt: a.updatedAt, other: b.id, otherUpdatedAt: b.updatedAt });
  assert.ok(!m.health().issues.some((i) => i.kind === '可能冲突'));
  m.saveMemory({ id: b.id, topic: b.topic, content: '必须开启并检测' });
  assert.ok(m.health().issues.some((i) => i.kind === '可能冲突'));
});

test('合并完整重复段落并保留新增细节，回滚后不重新合并', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mem-merge-'));
  const db = new Store(dir),
    m = db.memories;
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const topic = '打印机配置',
    content = '打印机采用选定的双面打印模式';
  const longer = content + '\n纸张为 A4';
  for (const value of [content, longer]) m.saveMemory({ independent: true, topic, content: value });
  const now = Date.now();
  assert.equal(m.scan(now)?.merged, 1);
  assert.equal(m.listMemories()[0]?.content, longer);
  m.ledger.undo(Number(m.ledger.history()[0]!.seq));
  assert.equal(m.scan(now + 86400000)?.merged, 0);
  assert.equal(m.health().active, 2);
});

test('身份推断记忆在纠正或确认有效后解除待复核并恢复自动召回', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mem-risky-'));
  const db = new Store(dir),
    m = db.memories;
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const a = m.saveMemory({
    independent: true,
    topic: '摄像头认人：沙发上那位就是郭蛋蛋',
    content: '2026-06-06 摄像头里沙发上那位是郭蛋蛋',
    sourceMessageId: 'm-cam-1',
  });
  assert.equal(m.health().items.find((i) => i.id === a.id)?.pending, true);
  assert.ok(m.health().issues.some((i) => i.kind === '待复核' && i.ids.includes(a.id)));
  assert.equal(m.searchContext({ query: '摄像头 郭蛋蛋', scope: 'memories', automatic: true }).hits.length, 0);

  m.govern({
    operation: 'correct',
    id: a.id,
    updatedAt: a.updatedAt,
    topic: '摄像头认人：沙发上那位就是郭蛋蛋',
    content: '2026-06-06 摄像头里沙发上那位（戴眼镜、浅黄睡衣）是郭蛋蛋',
  });
  const corrected = m.getMemory(a.id);
  assert.ok(corrected.verifiedAt);
  assert.equal(corrected.pendingReview, undefined);
  assert.equal(m.health().items.find((i) => i.id === a.id)?.pending, false);
  assert.ok(!m.health().issues.some((i) => i.kind === '待复核' && i.ids.includes(a.id)));

  m.govern({ operation: 'verify', id: corrected.id, updatedAt: corrected.updatedAt });
  assert.equal(m.getMemory(a.id).confirmations, 1);
  assert.ok(m.searchContext({ query: '摄像头 郭蛋蛋', scope: 'memories', automatic: true }).hits.some((h) => h.memoryId === a.id));

  const b = m.saveMemory({
    independent: true,
    topic: '客厅画面认人：以后穿黄睡衣就叫郭蛋蛋',
    content: '单次画面认人记录',
    sourceMessageId: 'm-cam-2',
  });
  assert.equal(m.health().items.find((i) => i.id === b.id)?.pending, true);
  m.govern({ operation: 'verify', id: b.id, updatedAt: b.updatedAt });
  const verified = m.getMemory(b.id);
  assert.equal(verified.confirmations, 1);
  assert.ok(verified.verifiedAt);
  assert.equal(m.health().items.find((i) => i.id === b.id)?.pending, false);
  assert.ok(!m.health().issues.some((i) => i.kind === '待复核' && i.ids.includes(b.id)));

  m.ledger.undo(Number(m.ledger.history()[0]!.seq));
  assert.equal(m.health().items.find((i) => i.id === b.id)?.pending, true);
  assert.ok(m.health().issues.some((i) => i.kind === '待复核' && i.ids.includes(b.id)));
});
