import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { offlineFactory, type AgentFactory } from '../src/agent.js';
import { Coordinator } from '../src/coordinator.js';
import { privateHome } from '../src/files.js';
import {
  DEFAULT_RESUME_EXTEND_MS,
  MIN_AUTO_EXTEND_LIMIT_MS,
  evaluateTaskBudgetTick,
  recordRunProgress,
  resolveWorkerTimeBudget,
  type Run,
} from '../src/orchestrator/worker-runner.js';
import { Store } from '../src/store.js';
import { until } from './helpers/async.js';

test('resolveWorkerTimeBudget returns tiered policies and Coordinator assigns chat limitMs by profile', { timeout: 15_000 }, async () => {
  assert.deepEqual(resolveWorkerTimeBudget('coding'), {
    initialMs: 1_200_000,
    maxAutoLimitMs: 2_700_000,
    autoExtendStepMs: 600_000,
    stallTimeoutMs: 300_000,
  });
  assert.deepEqual(resolveWorkerTimeBudget('research'), {
    initialMs: 900_000,
    maxAutoLimitMs: 1_800_000,
    autoExtendStepMs: 600_000,
    stallTimeoutMs: 300_000,
  });
  assert.deepEqual(resolveWorkerTimeBudget('review'), {
    initialMs: 900_000,
    maxAutoLimitMs: 1_800_000,
    autoExtendStepMs: 600_000,
    stallTimeoutMs: 300_000,
  });
  assert.deepEqual(resolveWorkerTimeBudget('general'), {
    initialMs: 600_000,
    maxAutoLimitMs: 1_200_000,
    autoExtendStepMs: 600_000,
    stallTimeoutMs: 300_000,
  });
  assert.deepEqual(resolveWorkerTimeBudget(undefined), resolveWorkerTimeBudget('general'));

  const root = await mkdtemp(join(await realpath(tmpdir()), 'friday-tiered-budget-'));
  const home = await privateHome(join(root, 'h'));
  const file = join(root, 'spec.txt');
  await writeFile(file, 'tiered budget check');
  const coordinator = new Coordinator(home, offlineFactory(15));
  try {
    await coordinator.ready();
    const origin = { channel: 'local' as const };
    coordinator.chat('msg-coding', '修改代码并运行测试', [file], origin);
    await until(() => coordinator.store.list().some(t => t.prompt === '修改代码并运行测试' && t.status === 'completed'));
    const codingTask = coordinator.store.list().find(t => t.prompt === '修改代码并运行测试')!;
    assert.equal(codingTask.profile, 'coding');
    assert.equal(codingTask.limitMs, 1_200_000);

    coordinator.chat('msg-research', '调研日志里的超时原因', [file], origin);
    await until(() => coordinator.store.list().some(t => t.prompt === '调研日志里的超时原因' && t.status === 'completed'));
    const researchTask = coordinator.store.list().find(t => t.prompt === '调研日志里的超时原因')!;
    assert.equal(researchTask.profile, 'research');
    assert.equal(researchTask.limitMs, 900_000);

    coordinator.chat('msg-general', '整理这段文本摘要', [file], origin);
    await until(() => coordinator.store.list().some(t => t.prompt === '整理这段文本摘要' && t.status === 'completed'));
    const generalTask = coordinator.store.list().find(t => t.prompt === '整理这段文本摘要')!;
    assert.equal(generalTask.profile, 'general');
    assert.equal(generalTask.limitMs, 600_000);
  } finally {
    await coordinator.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('evaluateTaskBudgetTick auto-extends progressing tasks up to profile cap, rejects stagnant/micro tasks, and detects stalls', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'friday-eval-budget-'));
  const store = new Store(root);
  try {
    const baseNow = 100_000;
    const codingTask = {
      id: 't-coding-auto',
      requestId: 'req-coding-auto',
      fingerprint: 'fp-1',
      prompt: 'implement feature',
      files: [],
      status: 'running' as const,
      revision: 0,
      mode: 'offline' as const,
      profile: 'coding' as const,
      createdAt: Date.now(),
      limitMs: 1_200_000,
      activeMs: 1_200_500,
    };
    store.create(codingTask);
    const run: Run = {
      id: codingTask.id,
      revision: 0,
      controller: new AbortController(),
      jobs: 1,
      activeCalls: 1,
      clockUncertain: false,
      reads: new Map(),
      completions: [],
      lastTick: baseNow,
      lastWall: Date.now(),
      activeCallStartedAt: baseNow - 20_000,
    };

    // Without any progress events, hitting limitMs pauses immediately instead of auto-extending.
    assert.deepEqual(evaluateTaskBudgetTick(store, run, baseNow), { action: 'pause_limit' });

    // With recent forward progress, coding task extends by +600s up to 2,700s cap.
    recordRunProgress(run, baseNow - 5_000);
    const ext1 = evaluateTaskBudgetTick(store, run, baseNow);
    assert.equal(ext1.action, 'extended');
    if (ext1.action === 'extended') {
      assert.equal(ext1.nextLimitMs, 1_800_500);
      assert.equal(ext1.maxAutoLimitMs, 2_700_000);
      assert.equal(ext1.extensions, 1);
    }

    // Advance to the hard cap (2,700,000ms) -> further hits return pause_limit.
    const capped = store.get(codingTask.id);
    capped.limitMs = 2_700_000;
    capped.activeMs = 2_700_100;
    store.save(capped);
    recordRunProgress(run, baseNow + 1_000);
    assert.deepEqual(evaluateTaskBudgetTick(store, run, baseNow + 2_000), { action: 'pause_limit' });

    // Micro-limit (< 60_000ms) never auto-extends even with progress.
    const microTask = {
      id: 't-micro',
      requestId: 'req-micro',
      fingerprint: 'fp-micro',
      prompt: 'micro',
      files: [],
      status: 'running' as const,
      revision: 0,
      mode: 'offline' as const,
      profile: 'coding' as const,
      createdAt: Date.now(),
      limitMs: MIN_AUTO_EXTEND_LIMIT_MS - 1_000,
      activeMs: MIN_AUTO_EXTEND_LIMIT_MS - 500,
    };
    store.create(microTask);
    const microRun: Run = {
      id: microTask.id,
      revision: 0,
      controller: new AbortController(),
      jobs: 1,
      activeCalls: 1,
      clockUncertain: false,
      reads: new Map(),
      completions: [],
      lastTick: baseNow,
      lastWall: Date.now(),
      activeCallStartedAt: baseNow - 1_000,
    };
    recordRunProgress(microRun, baseNow - 500);
    assert.deepEqual(evaluateTaskBudgetTick(store, microRun, baseNow), { action: 'pause_limit' });

    // Active task idle beyond stallTimeoutMs triggers pause_stall before limitMs.
    const stalledTask = {
      id: 't-stalled',
      requestId: 'req-stalled',
      fingerprint: 'fp-stalled',
      prompt: 'stalled',
      files: [],
      status: 'running' as const,
      revision: 0,
      mode: 'offline' as const,
      profile: 'general' as const,
      createdAt: Date.now(),
      limitMs: 600_000,
      activeMs: 50_000,
    };
    store.create(stalledTask);
    const stalledRun: Run = {
      id: stalledTask.id,
      revision: 0,
      controller: new AbortController(),
      jobs: 1,
      activeCalls: 1,
      clockUncertain: false,
      reads: new Map(),
      completions: [],
      lastTick: baseNow,
      lastWall: Date.now(),
      activeCallStartedAt: baseNow - 310_000,
      lastProgressAt: baseNow - 305_000,
      progressCount: 1,
    };
    const stallDecision = evaluateTaskBudgetTick(store, stalledRun, baseNow);
    assert.equal(stallDecision.action, 'pause_stall');
    if (stallDecision.action === 'pause_stall') {
      assert.ok(stallDecision.idleMs >= 300_000);
      assert.equal(stallDecision.stallTimeoutMs, 300_000);
    }

    // While deliveringReport is set on a standard task, tick never pauses it.
    stalledRun.deliveringReport = true;
    assert.deepEqual(evaluateTaskBudgetTick(store, stalledRun, baseNow), { action: 'ok' });
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('Coordinator stall watchdog pauses silent stuck Workers, keeps active-streaming Workers alive, and spares ASK_BOSS waits', { timeout: 15_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'friday-stall-watchdog-'));
  let mode: 'stuck' | 'streaming' | 'ask_boss' = 'stuck';

  const factory: AgentFactory = {
    mode: 'offline',
    nativeTools: true,
    async create(role, _id, _tools, options) {
      return {
        close() {},
        async prompt(raw, signal) {
          if (role === 'router') return 'ok';
          const ev = JSON.parse(raw) as { kind?: string };
          if (mode === 'stuck') {
            await new Promise<void>((_, reject) => {
              if (signal.aborted) reject(signal.reason ?? new Error('aborted'));
              else signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true });
            });
            return 'unreachable';
          }
          if (mode === 'streaming') {
            for (let i = 0; i < 6; i++) {
              await delay(110);
              signal.throwIfAborted();
              options?.onEvent?.({ kind: 'activity', id: `act-${i}` });
            }
            return 'streaming work completed';
          }
          if (ev.kind === 'TASK') {
            return JSON.stringify({ kind: 'ASK_BOSS', question: '继续还是取消？', options: ['继续', '取消'] });
          }
          return 'boss decision completed';
        },
      };
    },
  };

  const coordinator = new Coordinator(home, factory, { skipExecutor: true, workerStallTimeoutMs: 350 });
  try {
    await coordinator.ready();

    // 1. Silent stuck Worker pauses quickly on stall watchdog (way before 600s limitMs).
    mode = 'stuck';
    const stuckTask = await coordinator.submit(randomUUID(), 'stuck task', [], 600_000, {
      signal: new AbortController().signal,
      profile: 'coding',
    });
    await until(() => coordinator.store.get(stuckTask.id).status === 'paused', 4_000);
    assert.match(coordinator.store.get(stuckTask.id).reason ?? '', /长时间无进展/);

    // 2. Worker emitting 'activity' every 110ms (> 660ms total > 350ms stall threshold) completes cleanly.
    mode = 'streaming';
    const streamingTask = await coordinator.submit(randomUUID(), 'streaming task', [], 600_000, {
      signal: new AbortController().signal,
      profile: 'coding',
    });
    await until(() => coordinator.store.get(streamingTask.id).status === 'completed', 4_000);
    assert.equal(coordinator.store.get(streamingTask.id).report, 'streaming work completed');

    // 3. Worker waiting on ASK_BOSS (> 500ms > 350ms stall threshold) is NOT killed by stall watchdog.
    mode = 'ask_boss';
    const askTask = await coordinator.submit(randomUUID(), 'ask boss task', [], 600_000, {
      signal: new AbortController().signal,
      profile: 'general',
    });
    await until(() => Boolean(coordinator.store.get(askTask.id).pendingQuestion), 4_000);
    await delay(500);
    assert.equal(coordinator.store.get(askTask.id).status, 'running');
    coordinator.followup(askTask.id, randomUUID(), '继续');
    await until(() => coordinator.store.get(askTask.id).status === 'completed', 4_000);
    assert.equal(coordinator.store.get(askTask.id).report, 'boss decision completed');
  } finally {
    await coordinator.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('Coordinator preserves completed report at standard delivery boundary, defaults resume to 15m, and caps coding followups at 45m', { timeout: 15_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'friday-delivery-boundary-'));
  let holdRouterReport: (() => void) | undefined;
  let routerReportStartedResolve: (() => void) | undefined;
  const routerReportStarted = new Promise<void>(r => { routerReportStartedResolve = r; });

  const factory: AgentFactory = {
    mode: 'offline',
    nativeTools: true,
    async create(role, _id, _tools, options) {
      return {
        close() {},
        async prompt(raw, signal) {
          if (role === 'router') {
            const ev = JSON.parse(raw) as { kind?: string };
            if (ev.kind === 'WORKER_REPORT') {
              routerReportStartedResolve?.();
              await new Promise<void>(resolve => { holdRouterReport = resolve; });
              return '已安全交付完整报告';
            }
            return 'ok';
          }
          options?.onEvent?.({ kind: 'turn_start', id: 'w-turn' });
          await delay(80);
          signal.throwIfAborted();
          options?.onEvent?.({ kind: 'turn_end', id: 'w-turn', data: { stopReason: 'stop' } });
          return '边界交付报告正文';
        },
      };
    },
  };

  const coordinator = new Coordinator(home, factory, { skipExecutor: true });
  try {
    await coordinator.ready();
    assert.equal(DEFAULT_RESUME_EXTEND_MS, 900_000);

    // 1. Standard task (>= 60_000ms) crossing limitMs while in WORKER_REPORT delivery completes without losing report.
    const task = await coordinator.submit(randomUUID(), 'boundary delivery', [], 60_000, {
      signal: new AbortController().signal,
      profile: 'coding',
    });
    await routerReportStarted;
    const saved = coordinator.store.get(task.id);
    saved.activeMs = 60_500; // Crossed limitMs while Router is summarizing WORKER_REPORT
    coordinator.store.save(saved);
    await delay(260); // Let tick() run while deliveringReport is true
    assert.equal(coordinator.store.get(task.id).status, 'running');
    holdRouterReport!();
    await until(() => coordinator.store.get(task.id).status === 'completed', 4_000);
    const settled = coordinator.store.get(task.id);
    assert.equal(settled.report, '边界交付报告正文');

    // 2. Paused task resume() defaults to 900_000ms extension, and coding followup extends up to 2,700,000ms.
    const pausedId = randomUUID();
    coordinator.store.create({
      id: pausedId,
      requestId: pausedId,
      fingerprint: pausedId,
      prompt: 'paused coding task',
      files: [],
      status: 'paused',
      revision: 1,
      mode: 'offline',
      execution: 'native',
      profile: 'coding',
      createdAt: Date.now(),
      activeMs: 1_200_000,
      limitMs: 1_200_000,
    });
    const resumed = coordinator.resume(pausedId);
    assert.equal(resumed.limitMs, 1_200_000 + DEFAULT_RESUME_EXTEND_MS);

    const afterFollowup1 = coordinator.followup(pausedId, randomUUID(), '再补一段单测');
    assert.equal(afterFollowup1.limitMs, 2_400_000);
    const afterFollowup2 = coordinator.followup(pausedId, randomUUID(), '顺便检查边界');
    assert.equal(afterFollowup2.limitMs, 2_700_000);
    const afterFollowup3 = coordinator.followup(pausedId, randomUUID(), '再加一项');
    assert.equal(afterFollowup3.limitMs, 2_700_000);

    coordinator.stop(pausedId);
    await until(() => ['paused', 'cancelled'].includes(coordinator.store.get(pausedId).status), 4_000);
  } finally {
    await coordinator.close();
    await rm(home, { recursive: true, force: true });
  }
});
