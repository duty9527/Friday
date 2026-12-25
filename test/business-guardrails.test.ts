import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import type { AgentFactory } from '../src/agent.js';
import { normalizeBashToolArgs } from '../src/agent/sdk-runtime.js';
import {
  auditBlogPostForPublish,
  BlogPublishGuardError,
  redactBlogSensitiveText,
  sanitizeBlogProcessTrace,
  saveAgentBlogConfig,
  writeCommitAndPushPost,
  type AgentBlogConfig,
  type BlogProcessTrace,
} from '../src/blog-repo.js';
import { Coordinator } from '../src/coordinator.js';
import type { AgentBlogController } from '../src/orchestrator/agent-blog.js';
import { parseDeliveryVerifierOutput, runPreDeliveryMachineCheck } from '../src/orchestrator/delivery-check.js';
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
  sanitizePublicReply,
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
  // Markdown leading indentation is preserved while mid-line multi-spaces still collapse
  assert.equal(
    enforceChannelReplyHygiene('- top\n  - nested  item\n    - deep', { channel: 'local', turnKind: 'chat' }),
    '- top\n  - nested item\n    - deep',
  );
  assert.equal(
    sanitizePublicReply('- top\n  - nested  item', []),
    '- top\n  - nested item',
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

    // Non-visual status query and presets op=list still work even after visual tuning hits cap
    const statusRaw = await runPluginTool.execute(JSON.stringify({ plugin: 'camera', pluginAction: 'status' }), 'c-status');
    const statusParsed = JSON.parse(statusRaw) as { ok: boolean; capped?: boolean };
    assert.equal(statusParsed.ok, true);
    const listPresetsRaw = await runPluginTool.execute(JSON.stringify({ plugin: 'camera', pluginAction: 'presets', args: { op: 'list' } }), 'c-plist');
    assert.equal((JSON.parse(listPresetsRaw) as { ok: boolean }).ok, true);
    // presets op=goto IS counted as a visual tuning attempt and must be capped at >4
    const gotoPresetsRaw = await runPluginTool.execute(JSON.stringify({ plugin: 'camera', pluginAction: 'presets', args: { op: 'goto', presetToken: '1' } }), 'c-pgoto');
    const gotoParsed = JSON.parse(gotoPresetsRaw) as { ok: boolean; capped?: boolean };
    assert.equal(gotoParsed.ok, false);
    assert.equal(gotoParsed.capped, true);
    assert.equal(pluginExecCount, MAX_CAMERA_VISUAL_ATTEMPTS_PER_TURN + 2);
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

    // Baseline isolation, exclude list, and concurrent auto-camera filtering
    await writeFile(join(outboxDir, 'camera-snapshot-1.jpg'), 'JPG', 'utf8');
    await writeFile(join(outboxDir, 'claimed-by-other.pdf'), 'PDF', 'utf8');
    const baseline = new Map<string, number>([
      ['old-notes.md', Date.now() + 10_000],
      ['weekly-report.pdf', Date.now() + 10_000],
    ]);
    const { check: isolatedCheck } = await runPreDeliveryMachineCheck({
      home,
      task: makeTaskFixture({ prompt: '生成财务总结', mode: 'real', execution: 'native', cwd: repoDir }),
      report: '已整理完成，无摄像头操作。',
      operations: [],
      baselineStagedMtimes: baseline,
      excludeStagedNames: new Set(['claimed-by-other.pdf']),
      hasConcurrentTasks: true,
    });
    assert.equal(isolatedCheck.stagedAttachments, undefined);

    // Fail-closed verifier parser on non-JSON output
    const invalidVer = parseDeliveryVerifierOutput('I think it looks fine probably');
    assert.equal(invalidVer.verified, false);
    assert.ok(invalidVer.gaps.length > 0);
  } finally {
    if (prevAttachmentEnv === undefined) delete process.env.FRIDAY_WECHAT_ATTACHMENT_DIR;
    else process.env.FRIDAY_WECHAT_ATTACHMENT_DIR = prevAttachmentEnv;
    store.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('T-08: detectUnbackedWorkPromise intercepts hallucinated dispatch, retries via HOST_CORRECTION, and falls back honestly if stubborn', async () => {
  assert.equal(detectUnbackedWorkPromise('已经帮你派发后台去查日志了，稍后同步你。').matched, true);
  assert.equal(detectUnbackedWorkPromise('今天天气不错，适合散步。').matched, false);
  // Truthful status replies must NOT false-positive when active work exists or inspect_work ran
  assert.equal(detectUnbackedWorkPromise('后台任务正在执行排查中，稍等。', { hasActiveWork: true }).matched, false);
  assert.equal(detectUnbackedWorkPromise('后台任务正在排查中。', { inspectedWork: true }).matched, false);
  assert.equal(detectUnbackedWorkPromise('后台任务正在排查中。').matched, true);
  assert.equal(detectUnbackedWorkPromise('已经帮你下发后台了。', { hasActiveWork: true }).matched, true);

  // Scenario A: Attempt 1 hallucinates -> Coordinator sends HOST_CORRECTION -> Attempt 2 genuinely calls start_work
  const homeA = await makeTempDir('friday-t08-fix-');
  const seenPayloadsA: Array<Record<string, unknown>> = [];
  const factoryA: AgentFactory = {
    mode: 'offline',
    nativeTools: false,
    async create(role, _id, tools) {
      if (role !== 'router') {
        return { close() {}, async prompt() { return 'ok'; } };
      }
      return {
        close() {},
        async prompt(input) {
          const parsed = JSON.parse(input) as Record<string, unknown>;
          seenPayloadsA.push(parsed);
          if (parsed.kind === 'HOST_CORRECTION') {
            const startWork = tools.find(t => t.name === 'start_work')!;
            await startWork.execute(JSON.stringify({ instruction: '排查昨天报错日志' }), 'fix-call-1');
            return '好，刚已真正拉起后台排查昨天报错日志。';
          }
          if (parsed.kind === 'CHAT') {
            return '已经帮你下发后台排查日志了，查完第一时间告诉你。';
          }
          return '收到。';
        },
      };
    },
  };
  const coordA = new Coordinator(homeA, factoryA, { skipExecutor: true });
  try {
    await coordA.ready();
    const msg = coordA.chat('req-t08-a', '帮我看下昨天报错日志', []);
    for (let i = 0; i < 80; i++) {
      const m = coordA.store.conversation.get(msg.id);
      if (m.status === 'completed' || m.status === 'failed') break;
      await new Promise(r => setTimeout(r, 25));
    }
    const correctionTurn = seenPayloadsA.find(p => p.kind === 'HOST_CORRECTION');
    assert.ok(correctionTurn, 'Expected Coordinator to send HOST_CORRECTION on intercepted empty promise');
    assert.equal(correctionTurn.reason, 'UNBACKED_WORK_PROMISE');
    assert.ok(coordA.store.list().length >= 1, 'Expected corrective retry to create a real background task');

    const tracesA = coordA.store.conversation.trace({ messageId: msg.id });
    assert.ok(tracesA.some(t => t.kind === 'empty_promise_detected'));
    assert.ok(tracesA.some(t => t.kind === 'empty_promise_resolved'));

    const repliesA = coordA.store.conversation.allMessages(10).filter(m => m.replyTo === msg.id);
    assert.ok(
      repliesA.some(m => m.text === '好，刚已真正拉起后台排查昨天报错日志。'),
      `Expected corrected dispatch reply in messages, got: ${repliesA.map(m => m.text).join(' | ')}`,
    );
    assert.equal(
      repliesA.some(m => m.text.includes('已经帮你下发后台排查日志了')),
      false,
      'Intercepted fake promise must never be stored as a completed assistant reply',
    );
  } finally {
    await coordA.close();
    await rm(homeA, { recursive: true, force: true });
  }

  // Scenario B: Stubborn model hallucinates on both attempts -> Coordinator blocks fake promise with honest fallback
  const homeB = await makeTempDir('friday-t08-stubborn-');
  let promptCallsB = 0;
  const factoryB: AgentFactory = {
    mode: 'offline',
    nativeTools: false,
    async create() {
      return {
        close() {},
        async prompt() {
          promptCallsB++;
          return '已经帮你下发后台排查日志了，查完第一时间告诉你。';
        },
      };
    },
  };
  const coordB = new Coordinator(homeB, factoryB, { skipExecutor: true });
  try {
    await coordB.ready();
    const msg = coordB.chat('req-t08-b', '帮我看下昨天报错日志', []);
    for (let i = 0; i < 80; i++) {
      const m = coordB.store.conversation.get(msg.id);
      if (m.status === 'completed' || m.status === 'failed') break;
      await new Promise(r => setTimeout(r, 25));
    }
    assert.equal(promptCallsB, 2, 'Expected 1 original attempt + 1 HOST_CORRECTION retry');
    const tracesB = coordB.store.conversation.trace({ messageId: msg.id });
    assert.ok(tracesB.some(t => t.kind === 'empty_promise_detected'));
    assert.ok(tracesB.some(t => t.kind === 'empty_promise_blocked'));

    const replyB = coordB.store.conversation.allMessages(10).find(m => m.replyTo === msg.id);
    assert.ok(replyB?.text.includes('没有成功创建后台任务'), `Expected honest fallback reply, got: ${replyB?.text}`);
    assert.equal(replyB?.text.includes('已经帮你下发后台'), false);
  } finally {
    await coordB.close();
    await rm(homeB, { recursive: true, force: true });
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

test('T-11: blog privacy gate bounces leaky draft for natural rewrite first and keeps hard fuse as final safety net', async () => {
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
  assert.equal(leaky.violations.some(v => v.includes('boss@private-company.cn')), false, 'violations must mask raw emails');
  assert.ok(leaky.violations.some(v => v.includes('b***@private-company.cn')));
  assert.ok(leaky.categories.includes('个人邮箱地址'));
  assert.equal(leaky.categories.some(c => c.includes('boss@private-company.cn')), false, 'categories must stay leak-free');

  // Additional secret rules: Telegram bot token, fine-grained GitHub token, inline secret assignment
  const extraSecrets = auditBlogPostForPublish({
    title: '配置说明',
    content: 'bot123456:ABCDEF1234567890 github_pat_1234567890abcdefghij password=myRealPassword1',
  });
  assert.equal(extraSecrets.passed, false);
  assert.ok(extraSecrets.violations.some(v => v.includes('API Key / Token')));
  assert.ok(extraSecrets.violations.some(v => v.includes('内联敏感凭证赋值')));

  // redactBlogSensitiveText + sanitizeBlogProcessTrace redact prior thinking/reviews and drop privacy_revision.thinking
  assert.equal(redactBlogSensitiveText('IP 192.168.1.196 email boss@private-company.cn'), 'IP [已脱敏] email [已脱敏]');
  const cleanedTrace = sanitizeBlogProcessTrace({
    version: 1,
    title: '测试 192.168.1.196',
    mode: 'autonomous',
    collaborationMode: 'single',
    roundtableRequested: false,
    createdAt: '2026-12-25 18:00',
    leadModel: { spec: 'openai/gpt-6.3-astra', name: 'Astra' },
    collaborators: [],
    researchEngines: [],
    researchSourceCount: 0,
    steps: [
      {
        stage: 'draft',
        title: '初稿 /Users/duty/ai/Friday',
        timestamp: '2026-12-25 18:00',
        thinking: '包含 192.168.1.196 和 boss@private-company.cn 与 sk-abcdef1234567890abcd',
        summary: '密码 password=secretValue123',
      },
      {
        stage: 'privacy_revision',
        title: '修订',
        timestamp: '2026-12-25 18:01',
        thinking: '这里绝不能出现 192.168.1.196',
        summary: '已脱敏',
      },
    ],
  });
  const cleanedTraceJson = JSON.stringify(cleanedTrace);
  assert.equal(cleanedTraceJson.includes('192.168.1.196'), false);
  assert.equal(cleanedTraceJson.includes('/Users/duty/'), false);
  assert.equal(cleanedTraceJson.includes('boss@private-company.cn'), false);
  assert.equal(cleanedTraceJson.includes('sk-abcdef1234567890abcd'), false);
  assert.equal(cleanedTraceJson.includes('secretValue123'), false);
  assert.equal(cleanedTrace.steps.find(s => s.stage === 'privacy_revision')?.thinking, undefined);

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
  // Hard fuse also blocks leaked values inside processTrace sources[].url before touching git/filesystem
  await assert.rejects(
    () => writeCommitAndPushPost(dummyConfig, {
      title: 'Clean post',
      description: 'Clean desc',
      content: 'Clean public body.',
      tags: ['test'],
      mode: 'chat',
      modelSpec: 'openai/gpt-4o',
      modelName: 'GPT-4o',
      processTrace: {
        version: 1,
        title: 'Clean',
        mode: 'chat',
        collaborationMode: 'single',
        roundtableRequested: false,
        createdAt: '2026-12-25 18:00',
        leadModel: { spec: 'openai/gpt-4o', name: 'GPT-4o' },
        collaborators: [],
        researchEngines: [],
        researchSourceCount: 1,
        steps: [{
          stage: 'research',
          title: 'Research',
          timestamp: '2026-12-25 18:00',
          sources: [{ title: 'Internal', url: 'http://192.168.1.196/secret' }],
        }],
      },
    }),
    BlogPublishGuardError,
  );

  // E2E Stage 1 + Stage 2 via AgentBlogController.writeAutonomous:
  // Seed a local bare blog repo
  const gitRoot = await makeTempDir('friday-t11-git-');
  const bareDir = join(gitRoot, 'blog.git');
  const seedDir = join(gitRoot, 'seed');
  try {
    const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    await execFileAsync('git', ['init', '--bare', '--initial-branch=main', bareDir], { env: gitEnv });
    await execFileAsync('git', ['init', '--initial-branch=main', seedDir], { env: gitEnv });
    await mkdir(join(seedDir, 'src', 'content', 'blog'), { recursive: true });
    await writeFile(join(seedDir, 'src', 'content', 'blog', 'init.md'), '---\ntitle: "init"\ndescription: "init"\npubDate: "2026-11-01T10:00:00+08:00"\ncategory: "随笔"\ntags: ["随笔"]\nauthor: "Lyvis"\ndraft: false\n---\n\ninit\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: seedDir, env: gitEnv });
    await execFileAsync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'], { cwd: seedDir, env: gitEnv });
    await execFileAsync('git', ['remote', 'add', 'origin', bareDir], { cwd: seedDir, env: gitEnv });
    await execFileAsync('git', ['push', '-u', 'origin', 'main'], { cwd: seedDir, env: gitEnv });

    // E2E Case A: Draft leaks IP & home path -> auto-bounced with privacyAuditViolations -> natural rewrite succeeds & publishes cleanly
    const homeOk = await makeTempDir('friday-t11-ok-');
    const seenStagesOk: Array<{ stage?: unknown; privacyAuditViolations?: unknown }> = [];
    saveAgentBlogConfig(homeOk, {
      repoDir: join(homeOk, 'duty-blog'),
      remoteUrl: bareDir,
      branch: 'main',
      collaborationMode: 'single',
      researchEnabled: false,
      modelMode: 'custom',
      models: ['openai/gpt-6.3-astra'],
    });
    const factoryOk: AgentFactory = {
      mode: 'offline',
      nativeTools: false,
      async create(role, _id, tools, options) {
        if (role !== 'blogger') return { close() {}, async prompt() { return 'ok'; } };
        return {
          close() {},
          async prompt(rawInput) {
            const payload = JSON.parse(rawInput) as { stage?: string; privacyAuditViolations?: string[] };
            seenStagesOk.push({ stage: payload.stage, privacyAuditViolations: payload.privacyAuditViolations });
            const submit = tools.find(t => t.name === 'submit_blog_post');
            if (payload.stage === 'draft' && submit) {
              options?.onEvent?.({
                kind: 'thinking',
                text: '草稿思考中提到了 192.168.1.196 和 boss@private-company.cn 以及 /Users/duty/ai/Friday',
                data: { final: true },
              });
              await submit.execute(JSON.stringify({
                title: '常驻智能体的安全边界',
                slug: 'always-on-safety-boundary',
                description: '讨论本地常驻系统的隐私与工程隔离。',
                tags: ['Agent', '工程'],
                content: '我们在 192.168.1.196 上部署了守护进程，源码放在 /Users/duty/ai/Friday/src/index.ts，联系 boss@private-company.cn。',
              }));
              return '{"submitted":true}';
            }
            if (payload.stage === 'synthesize' && submit && Array.isArray(payload.privacyAuditViolations)) {
              options?.onEvent?.({
                kind: 'thinking',
                text: '正在移除 192.168.1.196 和 sk-abcdef1234567890abcd 以及 boss@private-company.cn',
                data: { final: true },
              });
              await submit.execute(JSON.stringify({
                title: '常驻智能体的安全边界',
                slug: 'always-on-safety-boundary',
                description: '讨论本地常驻系统的隐私与工程隔离。',
                tags: ['Agent', '工程'],
                content: '我们在局域网宿主机上部署了守护进程，源码位于项目根目录，并通过抽象化的工程配置完成隔离。',
              }));
              return '{"submitted":true}';
            }
            return '{"ok":true}';
          },
        };
      },
    };
    const coordOk = new Coordinator(homeOk, factoryOk, { skipExecutor: true });
    try {
      await coordOk.ready();
      const blogCtrl = (coordOk as unknown as { agentBlog: AgentBlogController }).agentBlog;
      const result = await blogCtrl.writeAutonomous({ force: true, notify: false });
      assert.equal(result.skipped, false);
      if (result.skipped) throw new Error('expected published post');

      // Verify bounce happened with concrete violations
      const revisionCall = seenStagesOk.find(s => s.stage === 'synthesize' && Array.isArray(s.privacyAuditViolations));
      assert.ok(revisionCall, 'Expected leaky draft to bounce back for privacy revision instead of failing immediately');

      // Verify published markdown and trace JSON contain ZERO raw leaked IP/path/email
      const publishedMd = await readFile(join(homeOk, 'duty-blog', result.post.relativePath), 'utf8');
      assert.ok(publishedMd.includes('局域网宿主机'));
      assert.equal(publishedMd.includes('192.168.1.196'), false);
      assert.equal(publishedMd.includes('/Users/duty/'), false);
      assert.equal(publishedMd.includes('boss@private-company.cn'), false);

      assert.ok(result.post.traceRelativePath);
      const traceRaw = await readFile(join(homeOk, 'duty-blog', result.post.traceRelativePath), 'utf8');
      const traceDoc = JSON.parse(traceRaw) as BlogProcessTrace;
      const revStep = traceDoc.steps.find(s => s.stage === 'privacy_revision');
      assert.ok(revStep);
      assert.equal(revStep.thinking, undefined, 'privacy_revision.thinking must never be published');
      assert.equal(traceRaw.includes('192.168.1.196'), false, 'trace JSON must never echo raw leaked IP');
      assert.equal(traceRaw.includes('/Users/duty/'), false, 'trace JSON must never echo raw home path');
      assert.equal(traceRaw.includes('sk-abcdef1234567890abcd'), false, 'trace JSON must never echo raw key');
      assert.equal(traceRaw.includes('boss@private-company.cn'), false, 'trace JSON must never echo raw leaked email');
    } finally {
      await coordOk.close();
      await rm(homeOk, { recursive: true, force: true });
    }

    // E2E Case B: Model refuses to remove leak during rewrite -> final hard fuse blocks publish
    const homeBlocked = await makeTempDir('friday-t11-blocked-');
    saveAgentBlogConfig(homeBlocked, {
      repoDir: join(homeBlocked, 'duty-blog'),
      remoteUrl: bareDir,
      branch: 'main',
      collaborationMode: 'single',
      researchEnabled: false,
      modelMode: 'custom',
      models: ['openai/gpt-6.3-astra'],
    });
    const factoryBlocked: AgentFactory = {
      mode: 'offline',
      nativeTools: false,
      async create(role, _id, tools) {
        if (role !== 'blogger') return { close() {}, async prompt() { return 'ok'; } };
        return {
          close() {},
          async prompt() {
            const submit = tools.find(t => t.name === 'submit_blog_post');
            if (submit) {
              await submit.execute(JSON.stringify({
                title: '顽固泄密测试',
                slug: 'stubborn-leak-test',
                description: '依然包含私钥',
                tags: ['Agent'],
                content: '泄露的密钥依然是 sk-abcdef1234567890abcd。',
              }));
            }
            return '{"submitted":true}';
          },
        };
      },
    };
    const coordBlocked = new Coordinator(homeBlocked, factoryBlocked, { skipExecutor: true });
    try {
      await coordBlocked.ready();
      const blogCtrl = (coordBlocked as unknown as { agentBlog: AgentBlogController }).agentBlog;
      await assert.rejects(
        () => blogCtrl.writeAutonomous({ force: true, notify: false }),
        BlogPublishGuardError,
      );
    } finally {
      await coordBlocked.close();
      await rm(homeBlocked, { recursive: true, force: true });
    }
  } finally {
    await rm(gitRoot, { recursive: true, force: true });
  }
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

    // saveMemoryAsync must sanitize secrets & noise prefix BEFORE calling semantic.embed
    const embeddedTexts: string[] = [];
    store.attachSemanticEngine({
      modelId: 'mock-embed-v1',
      dim: 3,
      isReady: () => true,
      embed: async (t: string) => {
        embeddedTexts.push(t);
        return new Float32Array([1, 0, 0]);
      },
      embedBatch: async (items: string[]) => items.map(() => new Float32Array([1, 0, 0])),
    });
    await store.saveMemoryAsync({
      topic: '任务经验：API 接入说明',
      content: '密钥 sk-secret1234567890abcd 不可外泄',
      tags: ['auto-consolidated', 'api'],
      originKind: 'router',
    });
    assert.equal(embeddedTexts.length, 1);
    assert.equal(embeddedTexts[0]!.includes('sk-secret1234567890abcd'), false, 'secrets must be redacted before embedding');
    assert.equal(embeddedTexts[0]!.includes('任务经验'), false, 'noise prefixes must be stripped before embedding');
    assert.equal(embeddedTexts[0]!.includes('auto-consolidated'), false, 'banned tags must be stripped before embedding');
  } finally {
    store.close();
    await rm(home, { recursive: true, force: true });
  }
});
