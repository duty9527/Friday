import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { realFactory, offlineFactory, type AgentFactory } from '../src/agent.js';
import { Coordinator } from '../src/coordinator.js';
import { serve } from '../src/server.js';
import { Watchdog } from '../src/watchdog.js';

async function until(predicate: () => boolean, attempts = 300) {
  for (let i = 0; i < attempts; i++) {
    if (predicate()) return;
    await delay(10);
  }
  throw new Error('Timed out waiting for condition');
}

test('Step 1: realFactory supports custom baseUrl and separate router/worker models', async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'sa-baseurl-'));
  try {
    await assert.rejects(
      realFactory(home, { provider: 'custom', model: 'deepseek-chat', apiKey: 'k', baseUrl: 'ftp://invalid' }),
      /http or https/,
    );
    const factory = await realFactory(home, {
      provider: 'deepseek-custom',
      model: 'deepseek-chat',
      routerModel: 'deepseek-chat',
      workerModel: 'deepseek-reasoner',
      apiKey: 'test-key',
      baseUrl: 'https://api.deepseek.com/v1',
    });
    const router = await factory.create('router', 'router-custom', [{
      name: 'dispatch_worker', description: 'Dispatch', execute: async () => 'ok',
    }]);
    const worker = await factory.create('worker', 'worker-custom', [{
      name: 'start_read', description: 'Read', execute: async () => 'ok',
    }]);
    assert.ok(router.sessionFile);
    assert.ok(worker.sessionFile);
    router.close();
    worker.close();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('Step 2: paused task can be explicitly resumed via Coordinator.resume and Router resume_work', async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'sa-resume-'));
  const coordinator = new Coordinator(home, { ...offlineFactory(30), nativeTools: true });
  try {
    await coordinator.ready();
    const task = await coordinator.submit('req-pause-1', 'long analysis', [], 100);
    coordinator.stop(task.id, '模拟休眠暂停', 'paused');
    await until(() => coordinator.store.get(task.id).status === 'paused' && !coordinator.store.operations(task.id).some(o => o.status === 'started'));
    // Wait for active run cleanup
    await delay(50);
    // Inject an unknown operation to verify resume acknowledges it cleanly
    coordinator.store.operation({ id: 'op-unk-1', taskId: task.id, revision: coordinator.store.get(task.id).revision, fileId: 'native:bash', status: 'unknown' });

    const resumed = coordinator.resume(task.id, 5000);
    assert.equal(resumed.status, 'running');
    assert.ok(resumed.limitMs >= 5000);
    assert.equal(coordinator.store.operationById('op-unk-1', task.id)?.status, 'cancelled');
    await until(() => coordinator.store.get(task.id).status === 'completed');
    assert.match(coordinator.store.get(task.id).report ?? '', /OFFLINE SIMULATION/);
  } finally {
    await coordinator.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('Step 3: concurrent native works in the same cwd report concurrentTaskIds', async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'sa-cwd-'));
  let firstTaskId = '';
  let secondResult: Record<string, unknown> = {};
  const factory: AgentFactory = {
    mode: 'offline', nativeTools: true,
    create: async (role, _id, tools) => ({
      close() {},
      async prompt(text) {
        if (role === 'worker') { await delay(120); return 'done'; }
        const event = JSON.parse(text) as { kind: string; message?: { id: string; text: string } };
        if (event.kind !== 'CHAT') return 'delivered';
        const start = tools.find(t => t.name === 'start_work')!;
        if (event.message!.text === 'first') {
          firstTaskId = (JSON.parse(await start.execute(JSON.stringify({ instruction: 'work 1', cwd: home }))) as { taskId: string }).taskId;
        } else {
          secondResult = JSON.parse(await start.execute(JSON.stringify({ instruction: 'work 2', cwd: home }))) as Record<string, unknown>;
        }
        return 'ok';
      },
    }),
  };
  const coordinator = new Coordinator(home, factory);
  try {
    await coordinator.ready();
    coordinator.chat('c1', 'first');
    await until(() => Boolean(firstTaskId) && coordinator.store.get(firstTaskId).status === 'running');
    coordinator.chat('c2', 'second');
    await until(() => Boolean(secondResult.taskId));
    assert.deepEqual(secondResult.concurrentTaskIds, [firstTaskId]);
    const view = coordinator.view();
    const activeInView = view.works.find(w => w.id === firstTaskId);
    assert.ok(activeInView?.concurrentTaskIds?.includes(String(secondResult.taskId)));
  } finally {
    await coordinator.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('Step 4: persistent timers coalesce missed wake-up intervals and avoid overlapping runs', async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'sa-timer-'));
  const coordinator = new Coordinator(home, offlineFactory(40));
  try {
    await coordinator.ready();
    const timer = coordinator.addTimer('构建巡检', '检查构建状态', 1000, home);
    // Simulate machine wake-up after 3.5 seconds of sleep (3 missed intervals + current due)
    timer.nextRunAt = Date.now() - 3500;
    coordinator.store.saveTimer(timer);

    await until(() => {
      const updated = coordinator.store.getTimer(timer.id);
      return Boolean(updated.lastRunAt);
    });
    const afterWake = coordinator.store.getTimer(timer.id);
    assert.ok(afterWake.missedRuns >= 3, 'missed intervals are recorded and coalesced into one run');
    assert.ok(afterWake.nextRunAt > Date.now(), 'nextRunAt is scheduled into the future');

    // Wait for the triggered task to finish
    await until(() => {
      const tasks = coordinator.store.list();
      return tasks.length === 1 && tasks[0]!.status === 'completed';
    });
    assert.equal(coordinator.removeTimer(timer.id), true);
    assert.equal(coordinator.store.listTimers().length, 0);
  } finally {
    await coordinator.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('Step 5: Watchdog probes daemon health, recovers via controlled restart, and trips circuit breaker on persistent failure', async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'sa-watchdog-'));
  let daemon = await serve({ home, mode: 'offline', offlineDelayMs: 10 });
  try {
    let restarts = 0;
    const watchdog = new Watchdog({
      home,
      maxRetries: 2,
      backoffMs: 20,
      restartService: async () => {
        restarts++;
        if (restarts === 1) {
          daemon = await serve({ home, mode: 'offline', offlineDelayMs: 10 });
        } else {
          throw new Error('daemon binary unreachable');
        }
      },
    });

    // Healthy probe
    const healthy = await watchdog.checkOnce();
    assert.equal(healthy.status, 'healthy');

    // Stop daemon -> first check triggers controlled restart and recovers
    await daemon.close();
    const recovered = await watchdog.checkOnce();
    assert.equal(recovered.status, 'healthy');
    assert.equal(restarts, 1);

    // Stop daemon again -> subsequent restarts fail and trip circuit breaker
    await daemon.close();
    await watchdog.checkOnce(); // failure 1 (restart throws)
    const tripped = await watchdog.checkOnce(); // failure 2 >= maxRetries -> circuit_open
    assert.equal(tripped.status, 'circuit_open');

    // Verify durable notice/state was recorded (SQLite notice pre-merge or atomic watchdog.json post-merge)
    let recorded = false;
    try {
      const rawWatchdog = await readFile(join(home, 'watchdog.json'), 'utf8');
      const parsed = JSON.parse(rawWatchdog) as { status?: string; state?: string; circuitOpen?: boolean; lastNotice?: { kind?: string } };
      if (
        parsed.status === 'circuit_open' ||
        parsed.state === 'circuit_open' ||
        parsed.circuitOpen === true ||
        parsed.lastNotice?.kind === 'watchdog_circuit_open'
      ) {
        recorded = true;
      }
    } catch {
      // Fall back to SQLite notice check before watchdog.json migration merges
    }
    if (!recorded) {
      const store = new (await import('../src/store.js')).Store(home);
      try {
        const notices = store.notices();
        recorded = notices.some(n => n.kind === 'watchdog_circuit_open');
      } finally {
        store.close();
      }
    }
    assert.ok(recorded, 'watchdog circuit open state or notice was recorded');
  } finally {
    await daemon.close().catch(() => {});
    await rm(home, { recursive: true, force: true });
  }
});

test('Step 6: Dynamic Worker model tiering (fast/balanced/strong) from single OAuth or catalog and automatic complexity routing', async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'sa-model-tiers-'));
  try {
    // 1. Single OpenAI credential automatically populates fast/balanced/strong tiers from SDK catalog
    const openaiDefault = await realFactory(home, { provider: 'openai', model: 'gpt-6.2-sol', apiKey: 'test-key' });
    assert.ok(openaiDefault.modelTiers);
    assert.equal(openaiDefault.modelTiers.router, 'gpt-6.2-sol', 'Default Router uses configured balanced flagship');
    assert.equal(openaiDefault.modelTiers.fast, 'gpt-6-luna', 'Fast tier maps to cheap/fast model');
    assert.equal(openaiDefault.modelTiers.balanced, 'gpt-6.2-sol', 'Balanced tier maps to balanced model');
    assert.equal(openaiDefault.modelTiers.strong, 'gpt-6.3-astra', 'Strong tier maps to flagship reasoning model');

    const real = await realFactory(home, { provider: 'openai', model: 'gpt-4.1', workerModel: 'o4-mini', routerModel: 'gpt-4.1', apiKey: 'test-key' });
    assert.ok(real.modelTiers);
    assert.equal(real.modelTiers.router, 'gpt-4.1', 'Router stays fixed on configured model');
    assert.equal(real.modelTiers.fast, 'gpt-6-luna', 'Fast tier maps to cheap/fast model');
    assert.equal(real.modelTiers.balanced, 'gpt-6.2-sol', 'Balanced tier maps to balanced model');
    assert.equal(real.modelTiers.strong, 'o4-mini', 'Strong tier honors explicit worker model');

    // DeepSeek maps fast/balanced to deepseek-flash and strong to deepseek-v4-pro by default
    const ds = await realFactory(home, { provider: 'deepseek', apiKey: 'test-key' });
    assert.ok(ds.modelTiers);
    assert.equal(ds.modelTiers.router, 'deepseek-flash');
    assert.equal(ds.modelTiers.fast, 'deepseek-flash');
    assert.equal(ds.modelTiers.balanced, 'deepseek-flash');
    assert.equal(ds.modelTiers.strong, 'deepseek-v4-pro');

    // Gemini (google / gemini alias) maps fast to gemini-3.5-flash-lite, balanced/router to gemini-helium, strong to gemini-4-neon
    const gemini = await realFactory(home, { provider: 'gemini', apiKey: 'test-key' });
    assert.ok(gemini.modelTiers);
    assert.equal(gemini.modelTiers.provider, 'google');
    assert.equal(gemini.modelTiers.router, 'gemini-helium');
    assert.equal(gemini.modelTiers.fast, 'gemini-3.5-flash-lite');
    assert.equal(gemini.modelTiers.balanced, 'gemini-helium');
    assert.equal(gemini.modelTiers.strong, 'gemini-4-neon');

    // Cross-provider F.R.I.D.A.Y. on deepseek-chat while Workers use OpenAI tiers
    const hybrid = await realFactory(home, { provider: 'openai', model: 'gpt-4.1', workerModel: 'o4-mini', routerModel: 'deepseek-chat', apiKey: 'test-key' });
    assert.ok(hybrid.modelTiers);
    assert.equal(hybrid.modelTiers.router, 'deepseek-chat');
    assert.equal(hybrid.modelTiers.fast, 'gpt-6-luna');
    assert.equal(hybrid.modelTiers.balanced, 'gpt-6.2-sol');
    assert.equal(hybrid.modelTiers.strong, 'o4-mini');

    // 2. End-to-end Coordinator routing with hybrid explicit tier + automatic complexity heuristic
    const observedWorkers: Array<{ instruction: string; tier?: string; thinkingLevel?: string; model?: string }> = [];
    const baseOffline = offlineFactory(10);
    const factory: AgentFactory = {
      mode: 'offline',
      nativeTools: true,
      modelTiers: baseOffline.modelTiers,
      resolveWorkerModel: baseOffline.resolveWorkerModel,
      async create(role, _id, tools, options) {
        return {
          close() {},
          async prompt(text) {
            const event = JSON.parse(text) as Record<string, unknown>;
            if (role === 'worker') {
              observedWorkers.push({
                instruction: String(event.prompt ?? ''),
                tier: options?.tier,
                thinkingLevel: options?.thinkingLevel,
                model: options?.model,
              });
              return 'done';
            }
            if (event.kind === 'CHAT') {
              const start = tools.find(t => t.name === 'start_work')!;
              const msg = event.message as { text: string };
              if (msg.text === 'dispatch-all') {
                // a) Simple task without explicit tier -> auto-selects fast
                await start.execute(JSON.stringify({ instruction: '查看状态并概括日志行数', cwd: home }));
                // b) Standard coding task without explicit tier -> auto-selects balanced
                await start.execute(JSON.stringify({ instruction: '为订单列表组件增加分页参数支持', profile: 'coding', cwd: home }));
                // c) Complex refactoring/security task without explicit tier -> auto-selects strong
                await start.execute(JSON.stringify({ instruction: '重构跨进程锁架构并深入排查并发死锁与安全漏洞', profile: 'coding', cwd: home }));
                // d) Explicit tier override from Router -> honors tier="fast" even for coding
                await start.execute(JSON.stringify({ instruction: '修改一行注释', profile: 'coding', tier: 'fast', cwd: home }));
              }
            }
            return 'ok';
          },
        };
      },
    };

    const coordinator = new Coordinator(home, factory);
    try {
      await coordinator.ready();
      coordinator.chat('req-tiers-1', 'dispatch-all');
      await until(() => coordinator.store.list().length === 4 && coordinator.store.list().every(t => t.status === 'completed'));

      assert.equal(observedWorkers.length, 4);
      const byPrompt = (substr: string) => observedWorkers.find(w => w.instruction.includes(substr))!;
      assert.deepEqual(
        { tier: byPrompt('查看状态').tier, thinkingLevel: byPrompt('查看状态').thinkingLevel, model: byPrompt('查看状态').model },
        { tier: 'fast', thinkingLevel: 'low', model: 'gpt-4.1-mini' },
      );
      assert.deepEqual(
        { tier: byPrompt('分页参数').tier, thinkingLevel: byPrompt('分页参数').thinkingLevel, model: byPrompt('分页参数').model },
        { tier: 'balanced', thinkingLevel: 'medium', model: 'gpt-4.1' },
      );
      assert.deepEqual(
        { tier: byPrompt('重构跨进程锁').tier, thinkingLevel: byPrompt('重构跨进程锁').thinkingLevel, model: byPrompt('重构跨进程锁').model },
        { tier: 'strong', thinkingLevel: 'high', model: 'o4-mini' },
      );
      assert.deepEqual(
        { tier: byPrompt('修改一行注释').tier, thinkingLevel: byPrompt('修改一行注释').thinkingLevel, model: byPrompt('修改一行注释').model },
        { tier: 'fast', thinkingLevel: 'low', model: 'gpt-4.1-mini' },
      );
      assert.ok(coordinator.view().works.every(w => typeof w.thinkingLevel === 'string' && w.thinkingLevel.length > 0));
    } finally {
      await coordinator.close();
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('Step 7: Model Provider Hub manages credentials, hot-switches F.R.I.D.A.Y. & Worker tiers, and probes models', async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'sa-model-hub-'));
  const { createServer } = await import('node:http');
  let lastOpenCodeSessionHeader: string | undefined;
  const mockServer = createServer((req, res) => {
    if (req.url?.includes('/opencode-go/')) {
      const sessionHeader = req.headers['x-opencode-session'];
      lastOpenCodeSessionHeader = Array.isArray(sessionHeader) ? sessionHeader[0] : sessionHeader;
      if (!lastOpenCodeSessionHeader) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'MissingSessionID', message: 'Request is missing x-opencode-session' }));
        return;
      }
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'F.R.I.D.A.Y. 探针链路正常 (deepseek-chat)' }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 9, total_tokens: 21 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>(resolve => mockServer.listen(0, '127.0.0.1', resolve));
  const port = (mockServer.address() as { port: number }).port;
  const coordinator = new Coordinator(home, offlineFactory(10));
  try {
    await coordinator.ready();
    const initialHub = await coordinator.modelHub.getView();
    assert.ok(initialHub.providers.some(p => p.id === 'deepseek'));
    assert.ok(initialHub.providers.some(p => p.id === 'openai'));
    assert.ok(initialHub.providers.some(p => p.id === 'google'));

    // Configure DeepSeek with mock gateway + API key, set F.R.I.D.A.Y. to deepseek/deepseek-chat, and Worker provider to google
    const updatedHub = await coordinator.configureModels({
      providerId: 'deepseek',
      apiKey: 'sk-deepseek-secret-9988',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      routerModel: 'deepseek/deepseek-chat',
      workerProvider: 'google',
    });
    assert.equal(updatedHub.routerProvider, 'deepseek');
    assert.equal(updatedHub.routerModel, 'deepseek-chat');
    assert.equal(updatedHub.workerProvider, 'google');
    assert.equal(updatedHub.tiers.fast, 'gemini-3.5-flash-lite');
    assert.equal(updatedHub.tiers.balanced, 'gemini-helium');
    assert.equal(updatedHub.tiers.strong, 'gemini-4-neon');

    const dsProvider = updatedHub.providers.find(p => p.id === 'deepseek')!;
    assert.equal(dsProvider.configured, true);
    assert.equal(dsProvider.keyHint, 'sk-d…9988', 'API key is masked in view and never returned in plaintext');

    // Probe DeepSeek model against the local mock SSE endpoint
    const probeRes = await coordinator.modelHub.probe({ model: 'deepseek/deepseek-chat' });
    assert.equal(probeRes.ok, true);
    assert.equal(probeRes.provider, 'deepseek');
    assert.equal(probeRes.model, 'deepseek-chat');
    assert.equal(probeRes.mode, 'real');
    assert.equal(typeof probeRes.supportsImages, 'boolean');
    assert.match(probeRes.reply ?? '', /探针链路正常/);

    // Probe OpenCode Go model and verify x-opencode-session header is sent
    const openCodeProbe = await coordinator.modelHub.probe({
      provider: 'opencode-go',
      model: 'deepseek-v4.1-flash',
      apiKey: 'oc_sk_test',
      baseUrl: `http://127.0.0.1:${port}/opencode-go/v1`,
    });
    assert.equal(openCodeProbe.ok, true);
    assert.equal(openCodeProbe.provider, 'opencode-go');
    assert.equal(openCodeProbe.model, 'deepseek-v4.1-flash');
    assert.equal(openCodeProbe.supportsImages, true);
    assert.ok(lastOpenCodeSessionHeader && lastOpenCodeSessionHeader.length > 0, 'x-opencode-session header is attached to OpenCode Go probes');

    // Configure multiple providers (e.g. anthropic & google & dashscope) and verify cross-provider dynamic selection
    await coordinator.configureModels({ providerId: 'anthropic', apiKey: 'sk-ant-test' });
    await coordinator.configureModels({ providerId: 'google', apiKey: 'sk-goog-test' });
    const unselectedHub = await coordinator.configureModels({ providerId: 'dashscope', apiKey: 'sk-qwen-test' });
    // 未勾选任何模型时，Worker 模型池只包含当前 Worker provider 的默认模型，并保留各自原生思考等级
    assert.deepEqual(
      (unselectedHub.modelPool ?? []).map(m => m.spec).sort(),
      ['google/gemini-3.5-flash-lite', 'google/gemini-4-neon', 'google/gemini-helium'],
    );
    assert.ok((unselectedHub.modelPool ?? []).every(m => Array.isArray(m.thinkingLevels) && m.thinkingLevels.length >= 1));
    assert.throws(
      () => coordinator.modelHub.selectWorkerModel({ model: 'dashscope/not-enabled-model' }),
      /未在模型中心启用；当前可用：google\/gemini-helium, google\/gemini-4-neon, google\/gemini-3\.5-flash-lite/,
    );
    assert.throws(() => coordinator.modelHub.selectWorkerModel({ model: 'not-enabled-model' }), /未在模型中心启用/);
    await assert.rejects(
      coordinator.configureModels({ providerId: 'anthropic', selectedModels: [{ id: 'x', thinkingLevels: ['turbo' as never] }] }),
      /原生思考等级无效/,
    );

    // 显式勾选模型后保留其自身原生思考等级进入池子（支持字符串与对象格式、自动去重，不锁死人工档位）
    const antModels = unselectedHub.providers.find(p => p.id === 'anthropic')!.models.map(m => m.id);
    const qwenModels = unselectedHub.providers.find(p => p.id === 'dashscope')!.models.map(m => m.id);
    assert.ok(antModels.length >= 2 && qwenModels.length >= 2);
    await coordinator.configureModels({
      providerId: 'anthropic',
      selectedModels: [antModels[0]!, { id: antModels[1]! }, antModels[0]!],
    });
    const multiHub = await coordinator.configureModels({
      providerId: 'dashscope',
      selectedModels: [{ id: qwenModels[0]! }, { id: qwenModels[1]! }],
    });
    assert.equal(multiHub.modelPool?.length, 7, 'pool = 3 default provider models + 4 explicitly selected models');
    assert.ok(multiHub.modelPool?.every(m => Array.isArray(m.thinkingLevels) && m.thinkingLevels.length >= 1));
    assert.deepEqual(multiHub.providers.find(p => p.id === 'dashscope')?.selectedModels, [
      { id: qwenModels[0] }, { id: qwenModels[1] },
    ]);
    const persistedHub = JSON.parse(await readFile(join(home, 'sdk', 'model-hub.json'), 'utf8')) as { providers: Record<string, { selectedModels?: unknown }> };
    assert.deepEqual(persistedHub.providers.anthropic?.selectedModels, [
      { id: antModels[0] }, { id: antModels[1] },
    ], 'selectedModels are persisted to model-hub.json without forced tier locking');
    const qwenSecondEntry = multiHub.modelPool!.find(m => m.spec === `dashscope/${qwenModels[1]}`)!;
    const qwenPicked = coordinator.modelHub.selectWorkerModel({ model: `dashscope/${qwenModels[1]}` });
    assert.equal(qwenPicked.model, `dashscope/${qwenModels[1]}`);
    assert.ok(qwenSecondEntry.thinkingLevels.includes(qwenPicked.thinkingLevel), 'picked thinkingLevel belongs to model native levels');

    // Fast inspection picks a lightweight model + low native thinkingLevel across the pool
    const fastPick = coordinator.modelHub.selectWorkerModel({ instruction: '查看状态', isTimer: true });
    assert.equal(fastPick.tier, 'fast');
    assert.ok(['off', 'minimal', 'low'].includes(fastPick.thinkingLevel));
    assert.match(fastPick.model, /\//, 'multi-provider selection returns qualified provider/model spec');

    // Deep refactoring/review picks a strong reasoning/coding model + high native thinkingLevel across the pool
    const strongPick = coordinator.modelHub.selectWorkerModel({
      instruction: '重构核心架构并审计并发死锁与安全漏洞',
      profile: 'review',
    });
    assert.equal(strongPick.tier, 'strong');
    assert.ok(['high', 'xhigh', 'max'].includes(strongPick.thinkingLevel));
    assert.match(strongPick.model, /\//);
  } finally {
    await coordinator.close();
    mockServer.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('Step 8: dailyAt plugin timer with task-side delivery channel and fund-tracker plugin execution', async () => {
  process.env.FUND_TRACKER_OFFLINE = '1';
  const home = await mkdtemp(join(await realpath(tmpdir()), 'sa-fund-plugin-'));
  const coordinator = new Coordinator(home, offlineFactory(20));
  try {
    await coordinator.ready();
    const { listPlugins, runPlugin } = await import('../src/plugin.js');
    const plugins = await listPlugins(home);
    assert.ok(plugins.some(p => p.name === 'fund-tracker'), 'fund-tracker plugin is discovered');

    // Seed synthetic holdings (no real personal fund codes) into both config.json and funds.sqlite
    const { mkdir, writeFile } = await import('node:fs/promises');
    const { DatabaseSync } = await import('node:sqlite');
    const fundDataDir = join(home, 'plugins', 'fund-tracker');
    await mkdir(fundDataDir, { recursive: true });
    const syntheticHoldings = [
      {
        code: '990001',
        name: '测试沪深300联接A',
        fundType: 'a_etf_feeder',
        proxySymbol: 'sh510300',
        proxyName: '沪深300ETF',
        positionRatio: 0.95,
        initAmount: 10000,
        cost: 10000,
        initNav: 1.0,
        initNavDate: '2026-11-09',
      },
      {
        code: '990002',
        name: '测试中证500联接C',
        fundType: 'a_etf_feeder',
        proxySymbol: 'sh510500',
        proxyName: '中证500ETF',
        positionRatio: 0.95,
        initAmount: 5000,
        cost: 5000,
        initNav: 1.0,
        initNavDate: '2026-11-09',
      },
    ];
    await writeFile(join(fundDataDir, 'config.json'), JSON.stringify({ holdings: syntheticHoldings }, null, 2));
    const fundDb = new DatabaseSync(join(fundDataDir, 'funds.sqlite'));
    try {
      fundDb.exec(`
        PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS holdings (
          code TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          fund_type TEXT NOT NULL,
          proxy_symbol TEXT NOT NULL,
          proxy_name TEXT NOT NULL,
          position_ratio REAL NOT NULL,
          init_amount REAL NOT NULL,
          cost REAL NOT NULL,
          init_nav REAL NOT NULL,
          init_nav_date TEXT NOT NULL,
          shares REAL NOT NULL,
          last_nav REAL NOT NULL,
          last_nav_date TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
      const insert = fundDb.prepare(`
        INSERT INTO holdings (
          code, name, fund_type, proxy_symbol, proxy_name, position_ratio,
          init_amount, cost, init_nav, init_nav_date, shares, last_nav, last_nav_date, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const now = Date.now();
      for (const h of syntheticHoldings) {
        const shares = Number((h.initAmount / h.initNav).toFixed(4));
        insert.run(
          h.code, h.name, h.fundType, h.proxySymbol, h.proxyName, h.positionRatio,
          h.initAmount, h.cost, h.initNav, h.initNavDate, shares, h.initNav, h.initNavDate, now,
        );
      }
    } finally {
      fundDb.close();
    }

    // Run status action in offline mode and verify the 2 synthetic holdings and 15,000 total cost
    const statusRes = await runPlugin(home, 'fund-tracker', 'status', { offline: true, force: true });
    assert.equal(statusRes.ok, true);
    assert.equal(statusRes.notify, true);
    const summary = statusRes.data as { totalCost: number; holdings: Array<{ code: string; cost: number }> };
    assert.equal(summary.totalCost, 15000);
    assert.equal(summary.holdings.length, 2);
    assert.equal(summary.holdings.find(h => h.code === '990001')?.cost, 10000);

    // Configure an IM channel and a task-side delivery timer at 12:00 and 21:30
    coordinator.im.saveChannel({
      id: 'wx-fund',
      platform: 'wechat',
      name: '微信基金通知',
      accountId: 'bot-1',
      defaultTarget: 'boss-wx-id',
      enabled: true,
    });
    const delivered: Array<{ channelId: string; text: string; target?: string }> = [];
    coordinator.im.sendToChannel = async (channelId, text, options) => {
      delivered.push({ channelId, text, target: options?.target });
    };

    const noonTimer = coordinator.addTimer(
      '基金午间持仓估值',
      '每日12:00计算持仓盘中估值并通知',
      60_000,
      home,
      undefined,
      {
        dailyAt: '12:00',
        plugin: 'fund-tracker',
        pluginAction: 'status',
        deliverChannelId: 'wx-fund',
        deliverTarget: 'boss-wx-id',
      },
    );
    assert.equal(noonTimer.dailyAt, '12:00');
    assert.equal(noonTimer.plugin, 'fund-tracker');
    assert.equal(noonTimer.deliverChannelId, 'wx-fund');

    // Force timer due now and verify direct plugin execution + IM delivery without spawning Worker Tasks
    noonTimer.nextRunAt = Date.now() - 1000;
    coordinator.store.saveTimer(noonTimer);

    await until(() => delivered.length >= 1, 400);
    assert.equal(delivered[0]!.channelId, 'wx-fund');
    assert.equal(delivered[0]!.target, 'boss-wx-id');
    assert.match(delivered[0]!.text, /15000\.00/);
    assert.equal(coordinator.store.list().length, 0, 'plugin timer executes directly without spawning an LLM Worker task');
  } finally {
    delete process.env.FUND_TRACKER_OFFLINE;
    await coordinator.close();
    await rm(home, { recursive: true, force: true });
  }
});
