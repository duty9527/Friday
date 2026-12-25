import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import type { AgentFactory } from '../src/agent.js';
import { normalizeBashToolArgs } from '../src/agent/sdk-runtime.js';
import {
  auditBlogPostForPublish,
  BlogPublishGuardError,
  writeCommitAndPushPost,
  type AgentBlogConfig,
} from '../src/blog-repo.js';
import { Coordinator } from '../src/coordinator.js';
import { runPreDeliveryMachineCheck } from '../src/orchestrator/delivery-check.js';
import { BoundedCounterMap, type ChatRun } from '../src/orchestrator/chat-coalescer.js';
import {
  createRouterTools,
  createRouterTurnScope,
  MAX_CAMERA_VISUAL_ATTEMPTS_PER_TURN,
  type RouterToolsHost,
} from '../src/orchestrator/router-tools.js';
import type { Run } from '../src/orchestrator/worker-runner.js';
import {
  detectUnbackedWorkPromise,
  enforceChannelReplyHygiene,
} from '../src/reply-filter.js';
import { Store, type Task } from '../src/store.js';
import { sanitizeMemoryWriteFields } from '../src/store/memory-store.js';
import type { MessageOrigin } from '../src/view.js';
import { resolveVoiceActionAckText } from '../src/xiaoai/action-ack.js';
import { stripXiaoaiDialogDirective } from '../src/xiaoai/utterance-utils.js';

const execFileAsync = promisify(execFile);

async function makeTempDir(prefix: string): Promise<string> {
  return mkdtemp(join(await realpath(tmpdir()), prefix));
}

function makeTaskFixture(overrides: Partial<Task> & Pick<Task, 'prompt'>): Task {
  const now = Date.now();
  const id = overrides.id ?? randomUUID();
  return {
    id,
    requestId: `req-${id}`,
    fingerprint: `fp-${id}`,
    files: [],
    mode: 'offline',
    status: 'queued',
    revision: 1,
    limitMs: 60_000,
    activeMs: 0,
    createdAt: now,
    ...overrides,
  };
}

test('T-01: enforceChannelReplyHygiene enforces WeChat tag whitelist/banlist, <=1 cap, and code-fence safety', () => {
  // Banned customer-service tags stripped everywhere
  assert.equal(
    enforceChannelReplyHygiene('收到啦😊[微笑][呲牙][狗头][斜眼笑][笑哭]', { channel: 'wechat', turnKind: 'chat' }),
    '收到啦',
  );

  // Allowed WeChat tags capped at <=1 across the entire message (even across code fences)
  const withTwoTags = '好嘞[旺柴]\n```txt\n[微笑][旺柴]\n```\n没问题[捂脸]';
  const cleanedWechat = enforceChannelReplyHygiene(withTwoTags, { channel: 'wechat', turnKind: 'chat' });
  assert.ok(cleanedWechat.includes('好嘞[旺柴]'));
  assert.ok(cleanedWechat.includes('```txt\n[微笑][旺柴]\n```'), 'code fence content stays untouched');
  assert.equal(cleanedWechat.includes('没问题[捂脸]'), false);
  assert.ok(cleanedWechat.includes('没问题'));

  // Stripped completely on dispatch, worker_event, and non-WeChat channels
  assert.equal(
    enforceChannelReplyHygiene('已安排去查了[旺柴]', { channel: 'wechat', turnKind: 'dispatch' }),
    '已安排去查了',
  );
  assert.equal(
    enforceChannelReplyHygiene('测试全部通过[庆祝]', { channel: 'wechat', turnKind: 'worker_event' }),
    '测试全部通过',
  );
  assert.equal(
    enforceChannelReplyHygiene('没问题[旺柴]', { channel: 'local', turnKind: 'chat' }),
    '没问题',
  );
  assert.equal(
    enforceChannelReplyHygiene('没问题[旺柴]', { channel: 'telegram', turnKind: 'chat' }),
    '没问题',
  );
});

test('T-02: enforceChannelReplyHygiene enforces [bot:...] and [[sticker:...]] channel and turn gating', () => {
  // local casual chat: <=1 [bot:...], 0 [[sticker:...]]
  assert.equal(
    enforceChannelReplyHygiene('早啊[bot:happy] 今天不错[bot:calm] [[sticker:happy]]', { channel: 'local', turnKind: 'chat' }),
    '早啊[bot:happy] 今天不错',
  );

  // wechat casual chat: <=1 [[sticker:...]], 0 [bot:...]
  assert.equal(
    enforceChannelReplyHygiene('收到[bot:happy] 没问题[[sticker:happy]] 妥妥的[[sticker:calm]]', { channel: 'wechat', turnKind: 'chat' }),
    '收到 没问题[[sticker:happy]] 妥妥的',
  );

  // Stripped on dispatch, worker_event, xiaoai, telegram
  assert.equal(
    enforceChannelReplyHygiene('开始查日志了[bot:inspecting]', { channel: 'local', turnKind: 'dispatch' }),
    '开始查日志了',
  );
  assert.equal(
    enforceChannelReplyHygiene('改好了[[sticker:happy]]', { channel: 'wechat', turnKind: 'worker_event' }),
    '改好了',
  );
  assert.equal(
    enforceChannelReplyHygiene('灯关了。[bot:happy] [[END]]', { channel: 'xiaoai', turnKind: 'chat' }),
    '灯关了。 [[END]]',
  );
  assert.equal(
    enforceChannelReplyHygiene('收到[bot:happy][[sticker:happy]]', { channel: 'telegram', turnKind: 'chat' }),
    '收到',
  );
});

test('T-03: XiaoAI voice hygiene strips Markdown/URLs, fixes malformed directives, resolves conflicts, and collapses long reports', () => {
  // Malformed brackets + Markdown + URL
  const cleaned = enforceChannelReplyHygiene(
    '## 检查结果\n**空调**已关闭，详情见 [文档](https://example.com/a) https://raw.example.com/x [ END ]',
    { channel: 'xiaoai', turnKind: 'chat' },
  );
  assert.equal(cleaned.includes('##'), false);
  assert.equal(cleaned.includes('**'), false);
  assert.equal(cleaned.includes('https://'), false);
  assert.ok(cleaned.endsWith('[[END]]'));

  // Conflict: [[END]] + [[LISTEN]] -> [[LISTEN]] wins in both reply-filter and utterance-utils
  const conflict = enforceChannelReplyHygiene('要发你微信吗？ [END] 【【LISTEN】】', { channel: 'xiaoai', turnKind: 'chat' });
  assert.equal(conflict, '要发你微信吗？ [[LISTEN]]');
  assert.deepEqual(
    stripXiaoaiDialogDirective('要发你微信吗？ [[END]] [[LISTEN]]'),
    { text: '要发你微信吗？', directive: 'listen' },
  );

  // Oversized multi-line report collapses into spoken lead + channel handoff [[LISTEN]]
  const longReport = [
    '第一段先给核心结论：昨晚后台构建全部失败，根因是依赖锁文件与 Node 22 版本冲突。',
    '第二段详细日志：在 packages/core/src/index.ts 第 42 行出现了原生模块 ABI 不匹配，同时前端 Vite 打包阶段也报了 Rollup 缺失错误，这里还有一大串超过两百字的多行详细排查过程与堆栈细节。',
    '第三段修复建议：需要先重新执行 npm ci，再重新编译原生插件并重启两个 systemd 用户服务，最后做端到端烟雾测试确认。',
  ].join('\n');
  const clamped = enforceChannelReplyHygiene(longReport, { channel: 'xiaoai', turnKind: 'worker_event' });
  assert.ok(clamped.length < 160, `Expected clamped XiaoAI report < 160 chars, got ${clamped.length}: ${clamped}`);
  assert.ok(clamped.includes('详细内容发你微信还是放网页端？ [[LISTEN]]'));
});

test('T-04: resolveVoiceActionAckText covers new plugins and manifest action metadata', () => {
  assert.equal(resolveVoiceActionAckText('printer', 'print'), '好的，开始打印。');
  assert.equal(resolveVoiceActionAckText('ninebot', 'lock'), '好的，正在操作九号电动车。');
  assert.equal(resolveVoiceActionAckText('laifen', 'sync'), '好的，正在同步牙刷状态。');
  assert.equal(resolveVoiceActionAckText('cs80-face', 'mood'), '好的，正在调整桌面副屏。');

  // Manifest defaultAck takes precedence over built-in fallback, while customAck overrides manifest
  assert.equal(
    resolveVoiceActionAckText('custom-tool', 'status', undefined, undefined, { slow: true, defaultAck: '正在拉取远端诊断' }),
    '正在拉取远端诊断。',
  );
  assert.equal(
    resolveVoiceActionAckText('custom-tool', 'status', undefined, '马上帮你查', { slow: true, defaultAck: '正在拉取远端诊断' }),
    '马上帮你查。',
  );
  // Explicit fast non-mutating metadata opts out of ack
  assert.equal(
    resolveVoiceActionAckText('custom-tool', 'ping', undefined, undefined, { slow: false, mutating: false }),
    undefined,
  );
});

test('T-05: run_plugin enforces per-turn camera visual tuning cap (max 4 attempts)', async () => {
  const home = await makeTempDir('friday-t05-');
  const store = new Store(home);
  let pluginExecCount = 0;
  try {
    const now = Date.now();
    const msg = store.conversation.create({
      id: randomUUID(),
      role: 'user',
      text: '看看客厅摄像头',
      status: 'streaming',
      mode: 'offline',
      paths: [],
      origin: { channel: 'local' },
    });
    const chatContext: ChatRun = {
      message: msg,
      controller: new AbortController(),
      revisions: new Map(),
      settled: false,
      firstAt: now,
      coalesceUntil: now,
      mergeVersion: 0,
      hasSideEffectTool: false,
    };
    const turn = createRouterTurnScope({ chatContext });
    const host: RouterToolsHost = {
      home,
      store,
      im: {} as RouterToolsHost['im'],
      isClosing: () => false,
      getTurn: () => turn,
      hasInboundHold: () => false,
      runs: new Map(),
      reportAutoDispatches: new BoundedCounterMap(),
      concurrentTasksInCwd: () => [],
      newChatWork: async () => { throw new Error('unused'); },
      followup: () => { throw new Error('unused'); },
      stop: () => { throw new Error('unused'); },
      resume: () => { throw new Error('unused'); },
      addTimer: () => { throw new Error('unused'); },
      toggleTimer: () => { throw new Error('unused'); },
      removeTimer: () => false,
      resolveChannelOrigin: () => undefined,
      listPluginsFn: () => [{
        name: 'camera',
        title: 'Camera',
        description: 'Mock camera',
        entry: 'index.mjs',
        entryPath: join(home, 'plugins/camera/index.mjs'),
        dir: join(home, 'plugins/camera'),
        dataDir: join(home, 'plugin-data/camera'),
        enabled: true,
        runtime: 'subprocess',
        voiceFastpath: false,
        actions: ['ptz', 'snapshot', 'status'],
      }],
      runPluginFn: async (_h, plugin, action = 'status') => {
        pluginExecCount++;
        return { ok: true, plugin, action, notify: false, message: `mock ${action} ok`, data: { pan: 10, tilt: 5 } };
      },
    };
    const tools = createRouterTools(host, () => 'req-t05');
    const runPluginTool = tools.find(t => t.name === 'run_plugin')!;
    assert.ok(runPluginTool);

    for (let i = 1; i <= MAX_CAMERA_VISUAL_ATTEMPTS_PER_TURN; i++) {
      const raw = await runPluginTool.execute(JSON.stringify({ plugin: 'camera', pluginAction: i % 2 === 1 ? 'ptz' : 'snapshot' }), `c-${i}`);
      const parsed = JSON.parse(raw) as { ok: boolean; capped?: boolean };
      assert.equal(parsed.ok, true);
      assert.equal(parsed.capped, undefined);
    }
    assert.equal(pluginExecCount, MAX_CAMERA_VISUAL_ATTEMPTS_PER_TURN);

    // 5th visual attempt in same turn must be deterministically capped without invoking hardware plugin
    const fifthRaw = await runPluginTool.execute(JSON.stringify({ plugin: 'camera', pluginAction: 'ptz' }), 'c-5');
    const fifth = JSON.parse(fifthRaw) as { ok: boolean; capped?: boolean; maxAttempts?: number };
    assert.equal(fifth.ok, false);
    assert.equal(fifth.capped, true);
    assert.equal(fifth.maxAttempts, MAX_CAMERA_VISUAL_ATTEMPTS_PER_TURN);
    assert.equal(pluginExecCount, MAX_CAMERA_VISUAL_ATTEMPTS_PER_TURN);

    // Non-visual status query still works even after visual tuning hits cap
    const statusRaw = await runPluginTool.execute(JSON.stringify({ plugin: 'camera', pluginAction: 'status' }), 'c-status');
    const statusParsed = JSON.parse(statusRaw) as { ok: boolean; capped?: boolean };
    assert.equal(statusParsed.ok, true);
    assert.equal(pluginExecCount, MAX_CAMERA_VISUAL_ATTEMPTS_PER_TURN + 1);
  } finally {
    store.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('T-06: start_work supports direct deliverChannel AND switch_channel back-syncs tasks created earlier in the same turn', async () => {
  const home = await makeTempDir('friday-t06-');
  const store = new Store(home);
  try {
    const now = Date.now();
    const xiaoaiOrigin: MessageOrigin = { channel: 'xiaoai', channelId: 'xa-1', conversationId: 'dev-1' };
    const wechatOrigin: MessageOrigin = { channel: 'wechat', channelId: 'wx-1', senderId: 'boss-wx', conversationId: 'boss-wx' };
    const msg = store.conversation.create({
      id: randomUUID(),
      role: 'user',
      text: '帮我查完日志发我微信',
      status: 'streaming',
      mode: 'offline',
      paths: [],
      origin: xiaoaiOrigin,
    });
    const reply = store.conversation.create({
      id: randomUUID(),
      role: 'assistant',
      text: '',
      status: 'streaming',
      mode: 'offline',
      paths: [],
      origin: xiaoaiOrigin,
    });
    const chatContext: ChatRun = {
      message: msg,
      replyId: reply.id,
      controller: new AbortController(),
      revisions: new Map(),
      settled: false,
      firstAt: now,
      coalesceUntil: now,
      mergeVersion: 0,
      hasSideEffectTool: false,
    };
    const turn = createRouterTurnScope({ chatContext });
    const runs = new Map<string, Run>();
    const notices: string[] = [];

    const host: RouterToolsHost = {
      home,
      store,
      im: {
        enqueueXiaoaiNotice: (_ch: string, _conv: string, notice: string) => { notices.push(notice); },
      } as unknown as RouterToolsHost['im'],
      isClosing: () => false,
      getTurn: () => turn,
      hasInboundHold: () => false,
      runs,
      reportAutoDispatches: new BoundedCounterMap(),
      concurrentTasksInCwd: () => [],
      newChatWork: async (ctx, instruction, _paths, _callId, _source, _cwd, extra) => {
        const origin = extra?.origin ?? ctx.deliveryOrigin ?? ctx.message.origin;
        const task = makeTaskFixture({
          prompt: instruction,
          origin,
          originMessageId: ctx.message.id,
        });
        store.create(task);
        runs.set(task.id, {
          id: task.id,
          revision: task.revision,
          controller: new AbortController(),
          jobs: 0,
          activeCalls: 0,
          clockUncertain: false,
          reads: new Map(),
          completions: [],
          lastTick: Date.now(),
          lastWall: Date.now(),
          deliveryOrigin: origin,
        });
        return task;
      },
      followup: () => { throw new Error('unused'); },
      stop: () => { throw new Error('unused'); },
      resume: () => { throw new Error('unused'); },
      addTimer: () => { throw new Error('unused'); },
      toggleTimer: () => { throw new Error('unused'); },
      removeTimer: () => false,
      resolveChannelOrigin: (spec) => (spec === 'wechat' ? wechatOrigin : undefined),
    };

    const tools = createRouterTools(host, () => 'req-t06');
    const startWorkTool = tools.find(t => t.name === 'start_work')!;
    const switchChannelTool = tools.find(t => t.name === 'switch_channel')!;

    // Case A: start_work called BEFORE switch_channel in same turn
    const taskARes = JSON.parse(await startWorkTool.execute(JSON.stringify({ instruction: '检查昨日日志' }), 'sw-1')) as { taskId: string };
    assert.equal(store.get(taskARes.taskId).origin?.channel, 'xiaoai');
    assert.equal(runs.get(taskARes.taskId)?.deliveryOrigin?.channel, 'xiaoai');

    const switchRes = JSON.parse(await switchChannelTool.execute(JSON.stringify({ channel: 'wechat' }), 'sc-1')) as {
      switched: boolean;
      resyncedTaskIds?: string[];
    };
    assert.equal(switchRes.switched, true);
    assert.deepEqual(switchRes.resyncedTaskIds, [taskARes.taskId]);
    assert.equal(store.get(taskARes.taskId).origin?.channel, 'wechat');
    assert.equal(runs.get(taskARes.taskId)?.deliveryOrigin?.channel, 'wechat');
    assert.equal(notices.length, 1);

    // Case B: direct deliverChannel on start_work (even from a fresh turn on xiaoai)
    chatContext.deliveryOrigin = undefined;
    turn.createdTaskIds = [];
    const taskBRes = JSON.parse(await startWorkTool.execute(JSON.stringify({
      instruction: '汇总一周数据',
      deliverChannel: 'wechat',
    }), 'sw-2')) as { taskId: string; deliveryChannel?: string };
    assert.equal(taskBRes.deliveryChannel, 'wechat');
    assert.equal(store.get(taskBRes.taskId).origin?.channel, 'wechat');
    assert.equal(runs.get(taskBRes.taskId)?.deliveryOrigin?.channel, 'wechat');
  } finally {
    store.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('T-07 & T-09: runPreDeliveryMachineCheck auto-discovers staged attachments and flags dirty Friday repo', async () => {
  const home = await makeTempDir('friday-t07-t09-');
  const repoDir = join(home, 'friday-repo');
  const outboxDir = join(home, 'wechat-files');
  await mkdir(repoDir, { recursive: true });
  await mkdir(outboxDir, { recursive: true });

  // Prepare an older pre-existing attachment (should NOT be picked up) and a fresh one (SHOULD be picked up)
  const oldFile = join(outboxDir, 'old-notes.md');
  await writeFile(oldFile, 'old', 'utf8');
  const oldDate = new Date(Date.now() - 120_000);
  await utimes(oldFile, oldDate, oldDate);

  // Initialize a fake Friday git repo with one committed file and one dirty modification
  await writeFile(join(repoDir, 'package.json'), JSON.stringify({ name: 'friday', version: '1.0.0' }), 'utf8');
  await writeFile(join(repoDir, 'index.ts'), 'export const a = 1;\n', 'utf8');
  await execFileAsync('git', ['init'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  await execFileAsync('git', ['add', '.'], { cwd: repoDir });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });
  await writeFile(join(repoDir, 'index.ts'), 'export const a = 2;\n', 'utf8');

  const store = new Store(home);
  const prevAttachmentEnv = process.env.FRIDAY_WECHAT_ATTACHMENT_DIR;
  try {
    process.env.FRIDAY_WECHAT_ATTACHMENT_DIR = outboxDir;
    const task = makeTaskFixture({
      prompt: '更新 Friday 代码并导出报告',
      mode: 'real',
      execution: 'native',
      cwd: repoDir,
    });
    store.create(task);
    // Write a new file after task.createdAt
    await writeFile(join(outboxDir, 'weekly-report.pdf'), 'PDF-BYTES', 'utf8');

    const { check } = await runPreDeliveryMachineCheck({
      home,
      task,
      report: '已完成修改并通过测试。',
      operations: [],
    });

    assert.deepEqual(check.stagedAttachments, ['weekly-report.pdf']);
    assert.equal(check.isFridayRepo, true);
    assert.ok(check.dirtyRepoNotice?.includes('Friday'), `Expected dirtyRepoNotice, got: ${check.dirtyRepoNotice}`);
    assert.ok(check.gitChangedFiles?.some(line => line.includes('index.ts')));
  } finally {
    if (prevAttachmentEnv === undefined) delete process.env.FRIDAY_WECHAT_ATTACHMENT_DIR;
    else process.env.FRIDAY_WECHAT_ATTACHMENT_DIR = prevAttachmentEnv;
    store.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('T-08: detectUnbackedWorkPromise and Coordinator flag hallucinated background-work promises without tool calls', async () => {
  assert.equal(detectUnbackedWorkPromise('已经帮你派发后台去查日志了，稍后同步你。').matched, true);
  assert.equal(detectUnbackedWorkPromise('今天天气不错，适合散步。').matched, false);

  const home = await makeTempDir('friday-t08-');
  const factory: AgentFactory = {
    mode: 'offline',
    nativeTools: false,
    async create() {
      return {
        close() {},
        async prompt() {
          return '已经帮你下发后台排查日志了，查完第一时间告诉你。';
        },
      };
    },
  };
  const coordinator = new Coordinator(home, factory, { skipExecutor: true });
  try {
    await coordinator.ready();
    const message = coordinator.chat('req-t08', '帮我看下昨天报错日志', []);
    // Wait briefly for chat turn settlement
    for (let i = 0; i < 60; i++) {
      const m = coordinator.store.conversation.get(message.id);
      if (m.status === 'completed' || m.status === 'failed') break;
      await new Promise(r => setTimeout(r, 25));
    }
    const traces = coordinator.store.conversation.trace({ messageId: message.id });
    assert.ok(
      traces.some(t => t.kind === 'empty_promise_detected'),
      `Expected empty_promise_detected trace event, got kinds: ${traces.map(t => t.kind).join(', ')}`,
    );
  } finally {
    await coordinator.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('T-10: normalizeBashToolArgs strips short timeouts on build/typecheck/test commands and keeps them elsewhere', () => {
  const buildArgs = normalizeBashToolArgs({ command: 'npm run build', timeout: 15 }) as Record<string, unknown>;
  assert.equal(buildArgs.command, 'npm run build');
  assert.equal('timeout' in buildArgs, false);

  const tscArgs = normalizeBashToolArgs({ command: 'npx tsc --noEmit', timeout: 30 }) as Record<string, unknown>;
  assert.equal('timeout' in tscArgs, false);

  const testArgs = normalizeBashToolArgs({ command: 'npx tsx --test test/foo.test.ts', timeout: 45 }) as Record<string, unknown>;
  assert.equal('timeout' in testArgs, false);

  // Generous timeout >= 120s is kept
  const longBuild = normalizeBashToolArgs({ command: 'npm run build', timeout: 240 }) as Record<string, unknown>;
  assert.equal(longBuild.timeout, 240);

  // Non-build quick command keeps its short timeout
  const lsArgs = normalizeBashToolArgs({ command: 'ls -la', timeout: 10 }) as Record<string, unknown>;
  assert.equal(lsArgs.timeout, 10);
});

test('T-11: auditBlogPostForPublish and writeCommitAndPushPost enforce privacy redlines and ungrounded URL downgrade', async () => {
  const leaky = auditBlogPostForPublish({
    title: '架构复盘',
    description: '联系我 13812345678',
    content: [
      '密钥 sk-abcdef1234567890abcd',
      '邮箱 boss@private-company.cn',
      '内网 192.168.1.196 与路径 /Users/duty/ai/Friday/src/index.ts',
    ].join('\n'),
  });
  assert.equal(leaky.passed, false);
  assert.ok(leaky.violations.some(v => v.includes('API Key')));
  assert.ok(leaky.violations.some(v => v.includes('手机号')));
  assert.ok(leaky.violations.some(v => v.includes('私有局域网 IP')));
  assert.ok(leaky.violations.some(v => v.includes('个人宿主机路径')));
  assert.ok(leaky.violations.some(v => v.includes('个人邮箱')));

  // Public allowlisted email + grounded URL pass; ungrounded external URL downgraded to plain text
  const clean = auditBlogPostForPublish({
    title: '工程实践',
    description: '联系 friday@lyvis.ai 或 demo@example.com',
    content: '参考 [官方论文](https://verified.org/paper) 与 [本站文章](https://blog.lyvis.ai/agent/1) 以及 [编造链接](https://hallucinated.invalid/foo)。',
    allowedSourceUrls: ['https://verified.org/paper/'],
  });
  assert.equal(clean.passed, true);
  assert.deepEqual(clean.strippedUrls, ['https://hallucinated.invalid/foo']);
  assert.ok(clean.sanitizedContent.includes('[官方论文](https://verified.org/paper)'));
  assert.ok(clean.sanitizedContent.includes('[本站文章](https://blog.lyvis.ai/agent/1)'));
  assert.ok(clean.sanitizedContent.includes('编造链接'));
  assert.equal(clean.sanitizedContent.includes('hallucinated.invalid'), false);

  // writeCommitAndPushPost rejects leaky post BEFORE touching git/filesystem
  const dummyConfig: AgentBlogConfig = {
    enabled: true,
    repoDir: '/nonexistent/blog-repo',
    remoteUrl: 'https://example.com/repo.git',
    branch: 'main',
    siteUrl: 'https://blog.lyvis.ai',
    author: 'F.R.I.D.A.Y.',
    category: 'Agent',
    windowStartHHMM: '08:00',
    windowEndHHMM: '22:00',
    deliverChannelId: '',
    modelMode: 'custom',
    models: [],
    modelSelection: 'priority',
    collaborationMode: 'single',
    discussionRounds: 1,
    researchEnabled: false,
  };
  await assert.rejects(
    () => writeCommitAndPushPost(dummyConfig, {
      title: 'Leak test',
      description: 'desc',
      content: 'My server is at 192.168.50.10',
      tags: ['test'],
      mode: 'chat',
      modelSpec: 'openai/gpt-4o',
      modelName: 'GPT-4o',
    }),
    BlogPublishGuardError,
  );
});

test('T-12: sanitizeMemoryWriteFields and Store.saveMemory globally redact secrets and strip automated noise', async () => {
  // Automated/router writes strip noisy prefixes + banned tags + inline secrets
  const autoSanitized = sanitizeMemoryWriteFields({
    topic: '任务经验：打印机部署配置',
    content: 'token=ghp_1234567890abcdefghijklmno Bearer secretTokenValue999999 api_key=mySuperSecret123',
    tags: ['printer', 'auto-consolidated', 'dream', '梦境'],
    originKind: 'router',
  });
  assert.equal(autoSanitized.topic, '打印机部署配置');
  assert.equal(autoSanitized.content.includes('ghp_1234567890'), false);
  assert.equal(autoSanitized.content.includes('secretTokenValue999999'), false);
  assert.equal(autoSanitized.content.includes('mySuperSecret123'), false);
  assert.deepEqual(autoSanitized.tags, ['printer']);

  // Manual writes still redact raw credentials, while preserving legacy `auto-consolidated` seed compatibility
  const home = await makeTempDir('friday-t12-');
  const store = new Store(home);
  try {
    const manualCard = store.saveMemory({
      topic: 'Legacy seed',
      content: 'Configured with key sk-abcdef1234567890 and bot123456:ABCDEF1234567890',
      tags: ['auto-consolidated', 'dream', 'keep-me'],
    });
    assert.equal(manualCard.content.includes('sk-abcdef'), false);
    assert.equal(manualCard.content.includes('bot123456:ABCDEF'), false);
    assert.ok(manualCard.tags.includes('auto-consolidated'));
    assert.ok(manualCard.tags.includes('keep-me'));
    assert.equal(manualCard.tags.includes('dream'), false);

    const distilledCard = store.saveMemory({
      topic: 'Dream: 夜间整理习惯',
      content: '老板喜欢简洁回复',
      tags: ['auto-consolidated', 'preference', '做梦'],
      originKind: 'dream',
    });
    assert.equal(distilledCard.topic, '夜间整理习惯');
    assert.deepEqual(distilledCard.tags, ['preference']);
  } finally {
    store.close();
    await rm(home, { recursive: true, force: true });
  }
});
