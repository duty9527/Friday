import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  buildRuleBasedSegmentHandoff,
  transformAgentContextMessages,
  type AgentFactory,
} from '../src/agent.js';
import { Coordinator } from '../src/coordinator.js';
import { shouldSkipTrivialChatBatch } from '../src/distiller.js';
import { evaluateBackgroundBudget, resetBackgroundBudgetNoticeCache } from '../src/orchestrator/budget-guard.js';
import { runPreDeliveryMachineCheck } from '../src/orchestrator/delivery-check.js';
import { assessHighRiskBashCommand, computeApprovalBinding, verifyApprovalBinding } from '../src/orchestrator/safety-guard.js';
import { mineRecurringWorkflowCandidates } from '../src/orchestrator/workflow-miner.js';
import { Store } from '../src/store.js';

async function until(predicate: () => boolean | Promise<boolean>, attempts = 400) {
  for (let i = 0; i < attempts; i++) {
    if (await predicate()) return;
    await delay(10);
  }
  throw new Error('Timed out waiting for condition');
}

test('Shadow Replay 1: Host hard-injects Boss verbatim constraints into Worker even when Router paraphrases them away', async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'friday-harness-verbatim-'));
  const receivedTaskPayloads: Array<Record<string, unknown>> = [];

  const factory: AgentFactory = {
    mode: 'offline',
    nativeTools: true,
    async create(role, _id, tools) {
      return {
        close() {},
        async prompt(text) {
          const ev = JSON.parse(text) as Record<string, unknown>;
          if (role === 'worker') {
            receivedTaskPayloads.push(ev);
            return '已完成修改，严格遵守原话约束。';
          }
          const call = async (name: string, args: unknown) =>
            JSON.parse(await tools.find(t => t.name === name)!.execute(JSON.stringify(args)));
          if (ev.kind === 'CHAT') {
            // Simulate a sloppy Router omitting the Boss's explicit prohibition when calling start_work
            await call('start_work', { instruction: '优化登录超时处理', cwd: home, profile: 'coding' });
            return '收到，我让后台去优化登录超时逻辑。';
          }
          if (ev.kind === 'WORKER_REPORT') {
            return `改好了：${String(ev.report)}`;
          }
          return 'ok';
        },
      };
    },
  };

  const coordinator = new Coordinator(home, factory, { skipExecutor: true });
  try {
    await coordinator.ready();
    const bossText = '帮我优化登录超时处理。严禁修改 auth-api.ts 接口签名，也不要动 legacy-session.ts。';
    const msg = coordinator.chat('req-verbatim-1', bossText);
    await until(() => coordinator.store.list().length === 1 && coordinator.store.list()[0]!.status === 'completed');

    assert.equal(receivedTaskPayloads.length, 1);
    const taskPayload = receivedTaskPayloads[0] as {
      prompt?: string;
      userVerbatim?: { originalMessageId?: string; originalText?: string };
      compiledContext?: { activeConstraints?: string[] };
    };
    assert.equal(taskPayload.prompt, '优化登录超时处理');
    assert.equal(taskPayload.userVerbatim?.originalMessageId, msg.id);
    assert.equal(taskPayload.userVerbatim?.originalText, bossText, 'Boss verbatim text must be injected deterministically by host');
    assert.ok(
      taskPayload.compiledContext?.activeConstraints?.some(c => c.includes('严禁修改 auth-api.ts')),
      'Explicit prohibition is anchored in out-of-window matter ledger constraints',
    );
  } finally {
    await coordinator.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('Shadow Replay 2: Natural dispatch reply + structured L0 silent rework (no rigid "好的老板，任务已下发。" regex)', async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'friday-harness-l0-'));
  let reportRounds = 0;

  const factory: AgentFactory = {
    mode: 'offline',
    nativeTools: true,
    async create(role, _id, tools) {
      return {
        close() {},
        async prompt(text) {
          const ev = JSON.parse(text) as Record<string, unknown>;
          if (role === 'worker') {
            return reportRounds === 0 ? '初版分析，尚未核对边界' : '核对完毕，确认无误';
          }
          const call = async (name: string, args: unknown) =>
            JSON.parse(await tools.find(t => t.name === name)!.execute(JSON.stringify(args)));
          if (ev.kind === 'CHAT') {
            await call('start_work', { instruction: '核查配置漂移', cwd: home });
            return '行，我安排后台去核查一下配置，有结果告诉你。';
          }
          if (ev.kind === 'WORKER_REPORT') {
            reportRounds++;
            if (reportRounds === 1) {
              await call('start_work', { instruction: '补充核对边界情况' });
              // Deliberately NOT matching the old rigid regex — host MUST still keep internal rework L0 silent!
              return '初版漏了边界条件，我让后台继续补查一下。';
            }
            return `全部核对完成：${String(ev.report)}`;
          }
          return 'ok';
        },
      };
    },
  };

  const coordinator = new Coordinator(home, factory, { skipExecutor: true });
  try {
    await coordinator.ready();
    const msg = coordinator.chat('req-l0-1', '查一下配置有没有漂移');
    await until(() => coordinator.store.list().length === 2 && coordinator.store.list().every(t => t.status === 'completed'));
    await until(() => coordinator.store.conversation.allMessages().some(m => m.replyTo === msg.id && m.text.includes('全部核对完成')));

    const replies = coordinator.store.conversation.allMessages().filter(m => m.replyTo === msg.id);
    assert.equal(replies.some(r => r.text.includes('我安排后台去核查')), true, 'natural CHAT dispatch acknowledgment is preserved');
    assert.equal(replies.some(r => r.text.includes('初版漏了边界条件')), false, 'internal rework narration MUST be L0 silent regardless of phrasing');
    assert.equal(replies.some(r => r.text.includes('全部核对完成')), true, 'final verified delivery reaches Boss');

    // Verify distiller structurally skips natural pure-dispatch chat turns without matching canned phrase
    const savedUser = coordinator.store.conversation.get(msg.id);
    const dispatchReply = replies.find(r => r.text.includes('我安排后台去核查'))!;
    assert.equal(shouldSkipTrivialChatBatch([savedUser, dispatchReply]), true);
  } finally {
    await coordinator.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('Shadow Replay 3: ASK_BOSS releases concurrency slot while suspended and detects approval target file drift', async () => {
  const prevLimit = process.env.FRIDAY_MAX_CONCURRENT_WORKERS;
  process.env.FRIDAY_MAX_CONCURRENT_WORKERS = '1';
  const home = await mkdtemp(join(await realpath(tmpdir()), 'friday-harness-slot-'));
  const targetFile = join(home, 'release.json');
  await writeFile(targetFile, JSON.stringify({ version: '1.0.0' }), 'utf8');

  const bossDecisionInputs: Array<Record<string, unknown>> = [];
  let taskACalls = 0;

  const factory: AgentFactory = {
    mode: 'offline',
    nativeTools: true,
    async create(role, _id, tools) {
      return {
        close() {},
        async prompt(text) {
          const ev = JSON.parse(text) as Record<string, unknown>;
          if (role === 'worker') {
            if (ev.kind === 'BOSS_DECISION') {
              bossDecisionInputs.push(ev);
              return 'TASK_A 收到拍板并完成核对';
            }
            const promptStr = String(ev.prompt ?? '');
            if (promptStr.includes('TASK_A')) {
              taskACalls++;
              if (taskACalls === 1) {
                return JSON.stringify({
                  kind: 'ASK_BOSS',
                  question: '确认发布 release.json 吗？',
                  options: ['确认发布', '取消'],
                  targetPaths: ['release.json'],
                });
              }
            }
            return 'TASK_B 在 TASK_A 等待拍板期间立刻跑完了';
          }
          const call = async (name: string, args: unknown) =>
            JSON.parse(await tools.find(t => t.name === name)!.execute(JSON.stringify(args)));
          if (ev.kind === 'CHAT') {
            const msgText = String((ev.message as { text?: string })?.text ?? '');
            if (msgText === '执行任务A') {
              await call('start_work', { instruction: 'TASK_A 发布检查', cwd: home });
              return '好，开始处理任务 A。';
            }
            if (msgText === '执行任务B') {
              await call('start_work', { instruction: 'TASK_B 独立统计', cwd: home });
              return '好，同步安排任务 B。';
            }
            const taskA = coordinator.store.list().find(t => t.prompt.includes('TASK_A'))!;
            await call('continue_work', { taskId: taskA.id, instruction: '同意发布' });
            return '明白，已转达给后台继续处理。';
          }
          if (ev.kind === 'WORKER_QUESTION') return `老板请示：${String(ev.question)}`;
          if (ev.kind === 'WORKER_REPORT') return `完成：${String(ev.report)}`;
          return 'ok';
        },
      };
    },
  };

  const coordinator = new Coordinator(home, factory, { skipExecutor: true });
  try {
    await coordinator.ready();
    coordinator.chat('req-slot-a', '执行任务A');
    await until(() => coordinator.store.list().some(t => t.prompt.includes('TASK_A') && Boolean(t.pendingQuestion)));

    const taskA = coordinator.store.list().find(t => t.prompt.includes('TASK_A'))!;
    assert.ok(taskA.pendingQuestion?.approvalBinding?.targetHash, 'ASK_BOSS must persist artifact hash binding');

    // Under max concurrency = 1, Task B MUST still run and complete while Task A is suspended waiting for Boss!
    coordinator.chat('req-slot-b', '执行任务B');
    await until(() => coordinator.store.list().some(t => t.prompt.includes('TASK_B') && t.status === 'completed'));

    // Mutate target file while Task A waits for approval -> verify drift warning is injected on BOSS_DECISION
    await writeFile(targetFile, JSON.stringify({ version: '1.0.1-drifted' }), 'utf8');
    coordinator.chat('req-slot-approve', '批准任务A');
    await until(() => coordinator.store.get(taskA.id).status === 'completed');

    assert.equal(bossDecisionInputs.length, 1);
    assert.match(String(bossDecisionInputs[0]!.bindingDriftWarning ?? ''), /目标文件内容已发生变化/);
  } finally {
    await coordinator.close();
    if (prevLimit === undefined) delete process.env.FRIDAY_MAX_CONCURRENT_WORKERS;
    else process.env.FRIDAY_MAX_CONCURRENT_WORKERS = prevLimit;
    await rm(home, { recursive: true, force: true });
  }
});

test('Shadow Replay 4: Two-step verification (machine-check catches missing file/placeholder/oversized spill + triggers read-only Verifier)', async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'friday-harness-verify-'));
  execFileSync('git', ['init'], { cwd: home, stdio: 'ignore' });
  await writeFile(join(home, 'existing.ts'), 'export const ok = true;\n', 'utf8');

  // 1. Direct unit verification of zero-token machine check + oversized spill
  const hugeReport = 'A'.repeat(70_000) + '\nmodified `src/nonexistent-file.ts` // TODO: implement';
  const taskStub = {
    id: 'task-check-1',
    requestId: 'r1',
    fingerprint: 'f1',
    prompt: '写一个新模块',
    status: 'running' as const,
    revision: 0,
    files: [],
    mode: 'real' as const,
    createdAt: Date.now(),
    limitMs: 600_000,
    activeMs: 1000,
    execution: 'native' as const,
    cwd: home,
    profile: 'coding' as const,
  };
  const { effectiveReport, check } = await runPreDeliveryMachineCheck({
    home,
    task: taskStub,
    report: hugeReport,
    operations: [
      { id: 'op1', taskId: 'task-check-1', revision: 0, fileId: 'native:write', status: 'succeeded' },
    ],
  });
  assert.ok(effectiveReport.length <= 65_536, 'oversized report spills cleanly to disk instead of throwing');
  assert.ok(check.oversizedSpillPath, 'spill path is recorded');
  assert.equal(check.passed, false);
  assert.equal(check.unverifiedCodeEdits, true);
  assert.ok(check.missingReferencedFiles?.includes('src/nonexistent-file.ts'));
  assert.ok((check.placeholderHits?.length ?? 0) > 0);
  assert.equal(check.needsReadonlyVerify, true);

  // 2. End-to-end Coordinator triggers independent role='verifier' when machineCheck flags missing file
  const verifierCalls: Array<Record<string, unknown>> = [];
  const reportPayloads: Array<Record<string, unknown>> = [];
  const factory: AgentFactory = {
    mode: 'offline',
    nativeTools: true,
    async create(role, _id, tools) {
      return {
        close() {},
        async prompt(text) {
          const ev = JSON.parse(text) as Record<string, unknown>;
          if (role === 'verifier') {
            verifierCalls.push(ev);
            return JSON.stringify({
              verified: false,
              gaps: ['src/ghost.ts 不存在于磁盘'],
              evidence: 'Checked disk via read-only tools: src/ghost.ts missing.',
            });
          }
          if (role === 'worker') {
            return '已完成，核心改动见 `src/ghost.ts`。';
          }
          const call = async (name: string, args: unknown) =>
            JSON.parse(await tools.find(t => t.name === name)!.execute(JSON.stringify(args)));
          if (ev.kind === 'CHAT') {
            await call('start_work', { instruction: '新建 ghost 模块', cwd: home, profile: 'coding' });
            return '好的，我让后台去建这个模块。';
          }
          if (ev.kind === 'WORKER_REPORT') {
            reportPayloads.push(ev);
            return '经核查，产物文件不存在。';
          }
          return 'ok';
        },
      };
    },
  };

  const coordinator = new Coordinator(home, factory, { skipExecutor: true, enableReadonlyVerifier: true });
  try {
    await coordinator.ready();
    coordinator.chat('req-verify-1', '请新建 src/ghost.ts');
    await until(() => coordinator.store.list().length === 1 && coordinator.store.list()[0]!.status === 'completed');

    assert.equal(verifierCalls.length, 1, 'Independent read-only Verifier must run when machineCheck flags missing claimed files');
    assert.equal(reportPayloads.length, 1);
    const ver = reportPayloads[0]!.verifierResult as { verified?: boolean; gaps?: string[] } | undefined;
    assert.equal(ver?.verified, false);
    assert.ok(ver?.gaps?.[0]?.includes('src/ghost.ts'));
  } finally {
    await coordinator.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('Shadow Replay 5: Durable Inbox recovers completed report after restart + 2-worker completions coalesce into WORKER_REPORTS_BATCH', async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'friday-harness-inbox-'));

  // Part A: Seed a task that finished writing report + durable inbox event right before a crash/restart
  const seedStore = new Store(home);
  const seedUser = seedStore.conversation.create({
    id: 'msg-restart-u1',
    role: 'user',
    text: '查一下重启恢复',
    status: 'completed',
    paths: [],
    mode: 'offline',
  });
  seedStore.create({
    id: 'task-restart-1',
    requestId: 'req-restart-1',
    fingerprint: 'fp-restart-1',
    prompt: '生成恢复验证报告',
    status: 'running',
    revision: 0,
    files: [],
    mode: 'offline',
    createdAt: Date.now() - 5000,
    limitMs: 600_000,
    activeMs: 1200,
    report: '重启前已经生成的完整报告正文',
    originMessageId: seedUser.id,
  });
  seedStore.harness.enqueueInbox({
    kind: 'WORKER_REPORT',
    dedupKey: 'report:task-restart-1:0',
    taskId: 'task-restart-1',
    payload: { taskId: 'task-restart-1', originMessageId: seedUser.id },
  });
  seedStore.close();

  const batchEvents: Array<Record<string, unknown>> = [];
  const singleEvents: Array<Record<string, unknown>> = [];
  const factory: AgentFactory = {
    mode: 'offline',
    nativeTools: true,
    async create(role, _id, tools) {
      return {
        close() {},
        async prompt(text) {
          const ev = JSON.parse(text) as Record<string, unknown>;
          if (role === 'worker') {
            return `完成 ${String(ev.prompt)}`;
          }
          const call = async (name: string, args: unknown) =>
            JSON.parse(await tools.find(t => t.name === name)!.execute(JSON.stringify(args)));
          if (ev.kind === 'CHAT') {
            await call('start_work', { instruction: '子任务 1', cwd: home });
            await call('start_work', { instruction: '子任务 2', cwd: home });
            return '好，两个分析任务都派出去了。';
          }
          if (ev.kind === 'WORKER_REPORTS_BATCH') {
            batchEvents.push(ev);
            return `两项都跑完了（合批共 ${String(ev.batchCount)} 项）。`;
          }
          if (ev.kind === 'WORKER_REPORT') {
            singleEvents.push(ev);
            return `重启后补交报告：${String(ev.report)}`;
          }
          return 'ok';
        },
      };
    },
  };

  const coordinator = new Coordinator(home, factory, { skipExecutor: true, reportCoalesceMs: 120 });
  try {
    await coordinator.ready();
    // Restart recovery MUST deliver task-restart-1 instead of marking it paused
    await until(() => coordinator.store.get('task-restart-1').status === 'completed');
    assert.equal(singleEvents.some(e => e.taskId === 'task-restart-1'), true);
    assert.equal(coordinator.store.harness.listPendingInbox('WORKER_REPORT').length, 0);

    // Part B: 2 concurrent workers completing inside 120ms coalesce into ONE WORKER_REPORTS_BATCH Router turn
    const batchMsg = coordinator.chat('req-batch-1', '并行跑两项分析');
    await until(() => coordinator.store.list().filter(t => t.status === 'completed').length >= 3);
    await until(() => coordinator.store.conversation.allMessages().some(m => m.replyTo === batchMsg.id && m.text.includes('合批共 2 项')));
    assert.equal(batchEvents.length, 1, 'Two rapid worker completions must coalesce into a single batched Router turn');
  } finally {
    await coordinator.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('Shadow Replay 6: Outbox L0/L1/L2 gating, background budget breaker, high-risk bash guard, segment handoff & workflow miner', async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'friday-harness-guards-'));
  resetBackgroundBudgetNoticeCache();
  const store = new Store(home);
  try {
    // 1. High-risk bash command deterministic guard + approval hash bypass
    assert.equal(assessHighRiskBashCommand('rm -rf /').blocked, true);
    assert.equal(assessHighRiskBashCommand('git reset --hard HEAD~1').blocked, true);
    assert.equal(assessHighRiskBashCommand('git push origin main --force').blocked, true);
    assert.equal(assessHighRiskBashCommand('DROP TABLE memories;').blocked, true);
    assert.equal(assessHighRiskBashCommand('npm test').blocked, false);

    const binding = computeApprovalBinding({ scope: 'high_risk_command', command: 'git reset --hard HEAD~1' });
    assert.equal(
      assessHighRiskBashCommand('git reset --hard HEAD~1', { approvedCommandHashes: new Set([binding.commandHash!]) }).blocked,
      false,
    );
    assert.equal(verifyApprovalBinding(binding).intact, true);

    // 2. Background budget circuit breaker (<20% remaining pauses background loops)
    store.setUsagePrefs({ bgDailyBudgetUsd: 1.0, bgReserveRatio: 0.2 });
    store.recordUsage({
      actor: 'worker',
      provider: 'openai',
      model: 'gpt-4.1',
      inputTokens: 1000,
      outputTokens: 500,
      providerReportedTotalUsd: 0.85,
      totalFromProvider: true,
      status: 'completed',
    });
    const budgetDecision = evaluateBackgroundBudget(store, 'dream', { emitNotice: false });
    assert.equal(budgetDecision.allowed, false, '85% spent (15% < 20% reserve) must trip background circuit breaker');
    assert.ok((budgetDecision.remainingRatio ?? 1) < 0.2);

    // 3. Router segment handoff header preserves constraints across 50-message pruning
    const dropped = [
      { role: 'user', content: 'HOST_EVENT\n' + JSON.stringify({ kind: 'CHAT', message: { text: '注意：严禁修改 src/protocol.ts 协议结构' } }) },
      { role: 'assistant', content: '明白，不会修改 src/protocol.ts。' },
    ];
    const handoff = buildRuleBasedSegmentHandoff(dropped);
    assert.match(handoff, /SEGMENT_HANDOFF/);
    assert.match(handoff, /src\/protocol\.ts/);
    const longHistory = Array.from({ length: 52 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: i % 2 === 0 ? `HOST_EVENT\n{"kind":"CHAT","message":{"text":"开客厅灯 ${i}"}}` : `已打开 ${i}`,
    }));
    const withHandoff = transformAgentContextMessages(longHistory, 'router', { segmentHandoff: handoff });
    assert.ok(JSON.stringify(withHandoff[0]).includes('SEGMENT_HANDOFF'), 'segment handoff is pinned at head after pruning');

    // 4. Outbox L1 tier prevents external IM push end-to-end via ImGateway while L2 pushes normally
    const pushedPayloads: string[] = [];
    const imHome = await mkdtemp(join(await realpath(tmpdir()), 'friday-harness-im-'));
    const imFactory: AgentFactory = {
      mode: 'offline',
      nativeTools: true,
      async create() {
        return { close() {}, async prompt() { return 'ok'; } };
      },
    };
    const imCoord = new Coordinator(imHome, imFactory, { skipExecutor: true });
    try {
      await imCoord.ready();
      const ch = imCoord.store.saveImChannel({
        id: 'tg-tier-test',
        platform: 'telegram',
        name: 'TierTestTG',
        enabled: true,
        notifyAll: false,
        webhookUrl: 'http://127.0.0.1:9/noop',
        defaultTarget: 'boss-chat',
        allowedSenders: ['boss-chat'],
        inboundCount: 0,
        outboundCount: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      // Intercept sendToChannel to verify exact Outbox tier gating without network calls
      (imCoord.im as unknown as { sendToChannel: (id: string, text: string) => Promise<void> }).sendToChannel = async (_id, text) => {
        pushedPayloads.push(text);
      };
      imCoord.store.conversation.create({
        id: 'msg-l1-brief',
        role: 'assistant',
        source: 'system',
        deliveryTier: 'L1',
        origin: { channel: 'telegram', channelId: ch.id, conversationId: 'boss-chat', senderId: 'boss-chat' },
        text: '这是一条仅桌面可见的 L1 简报',
        status: 'completed',
        paths: [],
        mode: 'offline',
      });
      imCoord.store.conversation.create({
        id: 'msg-l0-silent',
        role: 'assistant',
        source: 'system',
        deliveryTier: 'L0',
        origin: { channel: 'telegram', channelId: ch.id, conversationId: 'boss-chat', senderId: 'boss-chat' },
        text: '这是一条 L0 静默消息',
        status: 'completed',
        paths: [],
        mode: 'offline',
      });
      imCoord.store.conversation.create({
        id: 'msg-l2-alert',
        role: 'assistant',
        source: 'system',
        deliveryTier: 'L2',
        origin: { channel: 'telegram', channelId: ch.id, conversationId: 'boss-chat', senderId: 'boss-chat' },
        text: '这是一条 L2 紧急告警',
        status: 'completed',
        paths: [],
        mode: 'offline',
      });
      await imCoord.im.flushOutboundUpdates();
      assert.deepEqual(pushedPayloads, ['这是一条 L2 紧急告警'], 'Only L2 messages push externally; L0 and L1 stay off IM');
    } finally {
      await imCoord.close();
      await rm(imHome, { recursive: true, force: true });
    }

    // 5. Idle workflow miner detects repeated manual requests + snooze/dismiss lifecycle
    const now = Date.now();
    store.conversation.create({
      id: 'wf-1',
      role: 'user',
      sessionId: 'sess-day-1',
      text: '帮我汇总今天基金持仓估值变化',
      status: 'completed',
      paths: [],
      mode: 'real',
      at: now - 86_400_000,
    });
    store.conversation.create({
      id: 'wf-2',
      role: 'user',
      sessionId: 'sess-day-2',
      text: '帮我汇总今天基金持仓估值变化',
      status: 'completed',
      paths: [],
      mode: 'real',
      at: now - 3_600_000,
    });
    const mined = mineRecurringWorkflowCandidates(store, now);
    assert.equal(mined.length, 1);
    assert.equal(mined[0]!.occurrences, 2);
    assert.equal(mined[0]!.status, 'pending');

    store.harness.setWorkflowCandidateStatus(mined[0]!.id, 'snoozed', { now, cooldownMs: 86_400_000 });
    assert.equal(store.harness.listWorkflowCandidates({ status: 'pending', now }).length, 0);
    store.harness.setWorkflowCandidateStatus(mined[0]!.id, 'dismissed', { now });
    assert.equal(mineRecurringWorkflowCandidates(store, now + 90_000_000).length, 0, 'dismissed candidate stays permanently muted');
  } finally {
    store.close();
    await rm(home, { recursive: true, force: true });
  }
});
