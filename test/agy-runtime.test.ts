import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AgyAgentPort,
  ANTIGRAVITY_PROVIDER_ID,
  formatAgyWorkerPrompt,
  inferAgyThinkingLevel,
  parseAgyModelsOutput,
} from '../src/agent/agy-runtime.js';
import type { AgentObservation } from '../src/agent/sdk-runtime.js';
import { classifyModelSpecialties } from '../src/decision.js';
import { ModelHub } from '../src/model-hub.js';
import { FEATURED_PROVIDERS, isCliProvider, normalizeProviderId } from '../src/models/catalog.js';
import { resolveModelUnitPrice } from '../src/models/pricing.js';

async function makeMockAgyBinary(dir: string): Promise<string> {
  const binPath = join(dir, 'mock-agy');
  const script = `#!/usr/bin/env node
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
if (args[0] === 'models') {
  console.log('Fetching available models...');
  console.log('gemini-4-neon-high\\tGemini 4 Neon (High)');
  console.log('gemini-4-carbon-low\\tGemini 4 Carbon (Low)');
  console.log('claude-opus-5-5-high\\tClaude Opus 5.5 (High)');
  process.exit(0);
}

const modelIdx = args.indexOf('--model');
const model = modelIdx >= 0 ? args[modelIdx + 1] : 'gemini-4-carbon-high';
const convIdx = args.indexOf('--conversation');
const convId = convIdx >= 0 ? args[convIdx + 1] : 'conv-mock-123';

console.log(JSON.stringify({
  event: 'init',
  conversation_id: convId,
  init: { model, cwd: process.cwd(), args, pid: process.pid, permission_mode: 'always-proceed' },
}));

let turn = 0;
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  const content = String(msg?.message?.content ?? '');
  turn += 1;

  if (content.includes('TRIGGER_ERROR')) {
    console.log(JSON.stringify({
      event: 'result',
      result: {
        conversation_id: convId,
        status: 'ERROR',
        response: '',
        error: 'simulated agy failure',
        usage: { input_tokens: 100, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 100 },
      },
    }));
    return;
  }

  if (content.includes('HANG_FOREVER')) {
    console.log(JSON.stringify({
      event: 'step_update',
      step_update: {
        conversation_id: convId,
        step_index: 1,
        state: 'ACTIVE',
        step_type: 'tool',
        tool_name: 'run_command',
        tool_info: { name: 'run_command', parameters: { CommandLine: 'sleep 60' } },
      },
    }));
    return;
  }

  console.log(JSON.stringify({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 1,
      state: 'DONE',
      step_type: 'tool',
      tool_name: 'run_command',
      tool_info: {
        name: 'run_command',
        parameters: { CommandLine: 'npm test' },
        output: 'all tests passed',
      },
    },
  }));
  console.log(JSON.stringify({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 2,
      state: 'ACTIVE',
      step_type: 'agent_response',
      text_delta: '已完成修改 ',
    },
  }));
  console.log(JSON.stringify({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 2,
      state: 'DONE',
      step_type: 'agent_response',
      text_delta: '(pid=' + process.pid + ',turn=' + turn + ',conv=' + convId + ')',
    },
  }));

  const cumInput = turn === 1 ? 1000 : 2500;
  const cumCache = turn === 1 ? 400 : 1200;
  const cumOutput = turn === 1 ? 150 : 350;
  const cumThinking = turn === 1 ? 50 : 120;
  const cumTotal = cumInput + cumOutput;

  console.log(JSON.stringify({
    event: 'result',
    result: {
      conversation_id: convId,
      status: 'SUCCESS',
      response: '已完成修改 (pid=' + process.pid + ',turn=' + turn + ',conv=' + convId + ',hasArgSkip=' + args.includes('--dangerously-skip-permissions') + ')',
      num_turns: turn,
      usage: {
        input_tokens: cumInput,
        output_tokens: cumOutput,
        thinking_tokens: cumThinking,
        cache_read_tokens: cumCache,
        total_tokens: cumTotal,
      },
    },
  }));
});
`;
  await writeFile(binPath, script, 'utf8');
  await chmod(binPath, 0o755);
  return binPath;
}

test('parseAgyModelsOutput and inferAgyThinkingLevel parse real agy models output', () => {
  const sample = `
Fetching available models...
gemini-4-neon-high\tGemini 4 Neon (High)
gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)
gemini-4-carbon-low\tGemini 4 Carbon (Low)
gemini-pro-orchestrator\tOrchestrator (Carbon)
claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)
`;
  const models = parseAgyModelsOutput(sample);
  assert.equal(models.length, 5);
  assert.deepEqual(models.map(m => m.id), [
    'gemini-4-neon-high',
    'gemini-4-neon-xhigh',
    'gemini-4-carbon-low',
    'gemini-pro-orchestrator',
    'claude-opus-5-5-medium',
  ]);
  assert.deepEqual(models[0]?.thinkingLevels, ['high']);
  assert.deepEqual(models[1]?.thinkingLevels, ['xhigh']);
  assert.deepEqual(models[2]?.thinkingLevels, ['low']);
  assert.deepEqual(models[3]?.thinkingLevels, ['high']);
  assert.deepEqual(models[4]?.thinkingLevels, ['medium']);
  assert.equal(models[0]?.contextWindow, 1_000_000);
  assert.equal(models[4]?.contextWindow, 200_000);
  assert.equal(inferAgyThinkingLevel('custom-model-max'), 'max');
});

test('formatAgyWorkerPrompt formats first turn and subsequent followups cleanly', () => {
  const first = formatAgyWorkerPrompt(
    JSON.stringify({
      kind: 'TASK',
      prompt: '优化登录接口',
      cwd: '/tmp/repo',
      profile: 'coding',
      compiledContext: {
        contextBrief: '使用 TypeScript strict 模式',
        concurrentPeers: [{ taskId: 'peer-1', prompt: '改样式' }],
        recalledMemories: [{ id: 'm1', topic: '规范', content: '无内联样式' }],
      },
    }),
    { isFirstTurn: true, profile: 'coding', cwd: '/tmp/repo' },
  );
  assert.match(first, /优化登录接口/);
  assert.match(first, /使用 TypeScript strict 模式/);
  assert.match(first, /并发协作约束/);
  assert.match(first, /ASK_BOSS/);

  const second = formatAgyWorkerPrompt(
    JSON.stringify({
      kind: 'TASK',
      prompt: '优化登录接口',
      followups: [{ id: 'f1', text: '顺便补充单元测试' }],
    }),
    { isFirstTurn: false, profile: 'coding', cwd: '/tmp/repo' },
  );
  assert.match(second, /顺便补充单元测试/);
  assert.doesNotMatch(second, /ASK_BOSS/);
});

test('AgyAgentPort handles streaming events, multi-turn PID reuse, delta usage, resume, abort, and errors', async () => {
  const root = await mkdtemp(join(tmpdir(), 'friday-agy-test-'));
  try {
    const bin = await makeMockAgyBinary(root);
    const sessionDir = join(root, 'session-1');
    await mkdir(sessionDir, { recursive: true });

    const events: AgentObservation[] = [];
    const nativeTools: Array<{ id: string; name: string; phase: 'start' | 'end'; error?: boolean; interrupted?: boolean }> = [];
    const usageEntries: Array<{ provider: string; model: string; status: string; usage: Record<string, number> }> = [];

    const port = new AgyAgentPort({
      modelId: 'gemini-4-neon-high',
      cwd: root,
      sessionDir,
      profile: 'coding',
      bin,
      onEvent: e => events.push(e),
      nativeTool: t => nativeTools.push(t),
      onModelUsage: entry => {
        usageEntries.push({
          provider: entry.provider,
          model: entry.model,
          status: entry.status,
          usage: entry.usage as Record<string, number>,
        });
      },
    });

    // Turn 1
    const res1 = await port.prompt(
      JSON.stringify({ kind: 'TASK', prompt: '执行任务一', cwd: root }),
      AbortSignal.timeout(10_000),
    );
    assert.match(res1, /hasArgSkip=true/);
    assert.match(res1, /turn=1/);
    const pid1 = res1.match(/pid=(\d+)/)?.[1];
    assert.ok(pid1);

    assert.ok(events.some(e => e.kind === 'tool_start' && e.toolName === 'run_command'));
    assert.ok(events.some(e => e.kind === 'tool_end' && e.toolName === 'run_command' && !e.error));
    assert.ok(events.some(e => e.kind === 'text_delta' && e.text?.includes('已完成修改')));
    assert.equal(nativeTools.length, 2);
    assert.equal(nativeTools[0]?.phase, 'start');
    assert.equal(nativeTools[1]?.phase, 'end');

    // Verify checkpoint and session file persistence
    assert.equal(port.leafId, 'conv-mock-123');
    assert.deepEqual(port.checkpoint, {
      sessionFile: join(sessionDir, 'agy-session.json'),
      leafId: 'conv-mock-123',
    });
    const saved = JSON.parse(await readFile(join(sessionDir, 'agy-session.json'), 'utf8')) as { conversationId: string };
    assert.equal(saved.conversationId, 'conv-mock-123');

    // Verify canonical usage on turn 1 (input excludes cacheRead: 1000 - 400 = 600)
    assert.equal(usageEntries.length, 1);
    assert.deepEqual(usageEntries[0]?.usage, {
      input: 600,
      output: 150,
      cacheRead: 400,
      reasoning: 50,
      totalTokens: 1150,
    });

    // Turn 2 reuses the same subprocess PID and computes delta usage
    const res2 = await port.prompt(
      JSON.stringify({ kind: 'TASK', prompt: '执行任务一', followups: [{ id: 'f1', text: '继续补充测试' }] }),
      AbortSignal.timeout(10_000),
    );
    const pid2 = res2.match(/pid=(\d+)/)?.[1];
    assert.equal(pid2, pid1);
    assert.match(res2, /turn=2/);
    assert.equal(usageEntries.length, 2);
    // Cumulative (2500, 1200, 350, 120) minus turn 1 (1000, 400, 150, 50) -> delta rawInput=1500, cacheRead=800 -> input=700, output=200
    assert.deepEqual(usageEntries[1]?.usage, {
      input: 700,
      output: 200,
      cacheRead: 800,
      reasoning: 70,
      totalTokens: 1700,
    });

    // Error status rejects with error message
    await assert.rejects(
      () => port.prompt(JSON.stringify({ kind: 'TASK', prompt: 'TRIGGER_ERROR' }), AbortSignal.timeout(10_000)),
      /simulated agy failure/,
    );
    port.close();

    // Resume passes --conversation
    const resumedSessionDir = join(root, 'session-resumed');
    await mkdir(resumedSessionDir, { recursive: true });
    const resumedPort = new AgyAgentPort({
      modelId: 'gemini-4-neon-high',
      cwd: root,
      sessionDir: resumedSessionDir,
      restoreConversationId: 'conv-restored-999',
      bin,
    });
    const resResumed = await resumedPort.prompt(
      JSON.stringify({ kind: 'TASK', prompt: '恢复继续' }),
      AbortSignal.timeout(10_000),
    );
    assert.match(resResumed, /conv=conv-restored-999/);
    resumedPort.close();

    // AbortSignal kills child and marks open tools interrupted
    const abortTools: Array<{ phase: string; interrupted?: boolean }> = [];
    const abortPort = new AgyAgentPort({
      modelId: 'gemini-4-neon-high',
      cwd: root,
      sessionDir: join(root, 'session-abort'),
      bin,
      nativeTool: t => abortTools.push({ phase: t.phase, interrupted: t.interrupted }),
    });
    const ac = new AbortController();
    const pendingAbort = abortPort.prompt(
      JSON.stringify({ kind: 'TASK', prompt: 'HANG_FOREVER' }),
      ac.signal,
    );
    setTimeout(() => ac.abort(new Error('用户取消')), 200);
    await assert.rejects(() => pendingAbort, /用户取消/);
    assert.ok(abortTools.some(t => t.phase === 'end' && t.interrupted === true));
    abortPort.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('ModelHub, catalog, decision specialties, and pricing integrate antigravity correctly', async () => {
  assert.ok(FEATURED_PROVIDERS.some(p => p.id === ANTIGRAVITY_PROVIDER_ID));
  assert.equal(normalizeProviderId('agy'), 'antigravity');
  assert.equal(isCliProvider('agy'), true);
  assert.equal(isCliProvider('antigravity'), true);
  assert.equal(isCliProvider('google'), false);

  const spec = classifyModelSpecialties('antigravity', 'gemini-4-neon-high', {
    reasoning: true,
    supportsImages: true,
    contextWindow: 1_000_000,
  });
  assert.equal(spec.tier, 'strong');
  assert.ok(spec.specialties.includes('代码工程'));
  assert.ok(spec.specialties.includes('Agentic CLI'));

  const price = resolveModelUnitPrice('antigravity', 'gemini-4-neon-high');
  assert.equal(price.source, 'free');
  assert.equal(price.inputUsdPer1M, 0);
  assert.equal(price.outputUsdPer1M, 0);

  const home = await mkdtemp(join(tmpdir(), 'friday-agy-hub-'));
  try {
    const hub = new ModelHub(
      home,
      'offline',
      {
        provider: 'offline',
        router: 'gpt-4.1-mini',
        fast: 'gpt-4.1-mini',
        balanced: 'gpt-4.1',
        strong: 'o4-mini',
        available: [],
      },
      'offline',
    );
    await hub.init();
    const view = await hub.getView();
    const agyProv = view.providers.find(p => p.id === 'antigravity');
    assert.ok(agyProv);
    assert.ok(agyProv.models.length >= 3);

    await assert.rejects(
      () => hub.configure({ routerProvider: 'antigravity' }),
      /仅支持作为后台 Worker 引擎/,
    );
    await assert.rejects(
      () => hub.configure({ routerModel: 'antigravity/gemini-4-neon-high' }),
      /仅支持作为后台 Worker 引擎/,
    );
    await hub.close();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
