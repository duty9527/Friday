import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { offlineFactory, type AgentFactory } from '../src/agent.js';
import {
  DEFAULT_BLOG_MODELS,
  formatShanghaiIso,
  hasAgentPostForDate,
  listBlogPosts,
  loadAgentBlogConfig,
  parseBlogFrontmatter,
  renderAgentBlogMarkdown,
  saveAgentBlogConfig,
  slugifyBlogSlug,
  syncBlogRepo,
  type BlogProcessTrace,
  writeCommitAndPushPost,
} from '../src/blog-repo.js';
import {
  conductBlogResearch,
  isSafePublicHttpUrl,
} from '../src/blog-research.js';
import { Coordinator } from '../src/coordinator.js';
import {
  AGENT_BLOG_DISCUSSIONS_META_KEY,
  AGENT_BLOG_STATE_META_KEY,
  evaluateNightlyBlogWindow,
  resolveStrongestModelsPerProvider,
  selectBlogModelCandidates,
} from '../src/orchestrator/agent-blog.js';
import {
  createRouterTools,
  createRouterTurnScope,
  type RouterToolsHost,
} from '../src/orchestrator/router-tools.js';
import { serve } from '../src/server.js';
import { Store } from '../src/store.js';
import type { ModelProviderView } from '../src/view.js';
import { startWeb } from '../src/web-server.js';
import { until } from './helpers/async.js';
import { withTempHome } from './helpers/tmp-home.js';

const execFileAsync = promisify(execFile);

async function runGit(args: string[], cwd?: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    timeout: 30_000,
  });
  return String(stdout);
}

async function createSeededBareBlogRepo(): Promise<{
  rootDir: string;
  bareDir: string;
  cleanup: () => Promise<void>;
}> {
  const rootDir = await mkdtemp(join(tmpdir(), 'friday-blog-git-'));
  const bareDir = join(rootDir, 'duty-blog.git');
  const seedDir = join(rootDir, 'seed');
  await runGit(['init', '--bare', '--initial-branch=main', bareDir]);
  await runGit(['init', '--initial-branch=main', seedDir]);
  await mkdir(join(seedDir, 'src', 'content', 'blog'), { recursive: true });
  await writeFile(
    join(seedDir, 'src', 'content', 'blog', '1.md'),
    [
      '---',
      'title: "旧文章示例"',
      'description: "早期随笔"',
      'pubDate: "2026-11-01T10:00:00+08:00"',
      'category: "随笔"',
      'tags: ["随笔"]',
      'author: "Lyvis"',
      'draft: false',
      '---',
      '',
      '旧文章正文。',
      '',
    ].join('\n'),
    'utf8',
  );
  await runGit(['add', '.'], seedDir);
  await runGit(
    ['-c', 'user.name=Lyvis', '-c', 'user.email=lyvis@example.com', 'commit', '-m', 'init blog'],
    seedDir,
  );
  await runGit(['remote', 'add', 'origin', bareDir], seedDir);
  await runGit(['push', '-u', 'origin', 'main'], seedDir);
  return {
    rootDir,
    bareDir,
    cleanup: () => rm(rootDir, { recursive: true, force: true }),
  };
}

test('blog-repo slugifyBlogSlug, parseBlogFrontmatter, and renderAgentBlogMarkdown handle edge cases', () => {
  assert.equal(
    slugifyBlogSlug('AI Agent Memory & Boundary!', '2026-12-09'),
    'agent-2026-12-09-ai-agent-memory-boundary',
  );
  assert.equal(
    slugifyBlogSlug('agent-2026-12-09-clean-slug', '2026-12-09'),
    'agent-2026-12-09-clean-slug',
  );
  const zhFallback = slugifyBlogSlug('纯中文无英文', '2026-12-09', '纯中文标题');
  assert.match(zhFallback, /^agent-2026-12-09-note-[a-f0-9]{8}$/);

  const pubMs = Date.parse('2026-12-09T14:45:12.000Z'); // 22:45:12 +08:00
  assert.equal(formatShanghaiIso(pubMs), '2026-12-09T22:45:12+08:00');

  const rendered = renderAgentBlogMarkdown({
    title: '记忆的分层与遗忘',
    description: '聊聊本地 Agent 的三层记忆与夜间整理。',
    content: [
      '---',
      'title: "模型误加的 frontmatter"',
      '---',
      '',
      '## 为什么需要遗忘',
      '',
      '正文段落。',
      '',
      '---',
      '> **写作档案** · 模式：模型瞎编的尾注',
    ].join('\n'),
    tags: ['Agent', '记忆', 'Agent'],
    mode: 'chat',
    modelSpec: 'google/gemini-4-neon',
    modelName: 'Gemini 4 Neon',
    pubDateMs: pubMs,
  });

  const fm = parseBlogFrontmatter(rendered);
  assert.equal(fm.title, '记忆的分层与遗忘');
  assert.equal(fm.category, 'Agent');
  assert.equal(fm.author, 'F.R.I.D.A.Y.');
  assert.equal(fm.draft, false);
  assert.equal(fm.pubDate, '2026-12-09T22:45:12+08:00');
  assert.deepEqual(fm.tags, ['Agent', '记忆']);
  assert.equal(rendered.includes('模型误加的 frontmatter'), false);
  assert.equal(rendered.includes('模型瞎编的尾注'), false);
  assert.equal(
    rendered.includes('> **写作档案** · 模式：与老板对话整理 ｜ 写作时间：2026-12-09 22:45 (UTC+8) ｜ 执笔模型：Gemini 4 Neon (`google/gemini-4-neon`) ｜ 作者：F.R.I.D.A.Y.'),
    true,
  );

  // Multi-model roundtable + research references rendering
  const collabRendered = renderAgentBlogMarkdown({
    title: '多模型圆桌与实证写作',
    description: '多个前沿模型互相审稿并附带调研来源。',
    content: '## 为什么需要讨论\n\n单模型容易盲区固化。',
    tags: ['Agent', '协作'],
    mode: 'autonomous',
    modelSpec: 'google/gemini-4-neon',
    modelName: 'Gemini 4 Neon',
    collaborators: [
      { spec: 'openai/gpt-6.2-sol', name: 'GPT-6.2-Sol', role: 'reviewer' },
    ],
    collaborationMode: 'roundtable',
    references: [
      { title: 'Multi-Agent Debate Paper', url: 'https://example.org/debate' },
      { title: 'Multi-Agent Debate Paper', url: 'https://example.org/debate' },
    ],
    pubDateMs: pubMs,
  });
  assert.equal(collabRendered.includes('## 参考与调研来源'), true);
  assert.equal(collabRendered.includes('- [Multi-Agent Debate Paper](https://example.org/debate)'), true);
  assert.equal(
    collabRendered.includes('模式：自主随笔 · 多模型圆桌协作 ｜ 写作时间：2026-12-09 22:45 (UTC+8) ｜ 主笔：Gemini 4 Neon (`google/gemini-4-neon`) ｜ 参与讨论：GPT-6.2-Sol (`openai/gpt-6.2-sol`) ｜ 联网调研：1 条参考来源 ｜ 作者：F.R.I.D.A.Y.'),
    true,
  );
});

test('blog-repo syncBlogRepo, writeCommitAndPushPost, collision suffix, and dirty-tree guard', async () => {
  const bare = await createSeededBareBlogRepo();
  try {
    await withTempHome('friday-blog-repo-', async home => {
      const repoDir = join(home, 'duty-blog-checkout');
      const config = saveAgentBlogConfig(home, {
        repoDir,
        remoteUrl: bare.bareDir,
        branch: 'main',
      });
      assert.deepEqual(loadAgentBlogConfig(home).models, [...DEFAULT_BLOG_MODELS]);

      await syncBlogRepo(config);
      assert.equal(existsSync(join(repoDir, 'src', 'content', 'blog', '1.md')), true);

      const pubMs = Date.parse('2026-12-09T14:50:00.000Z');
      const first = await writeCommitAndPushPost(config, {
        title: '第一篇 Agent 随笔',
        rawSlug: 'agent-thought',
        description: '第一篇描述',
        content: '## 小节\n\n第一篇正文。',
        tags: ['Agent'],
        mode: 'autonomous',
        modelSpec: 'google/gemini-4-neon',
        modelName: 'Gemini 4 Neon',
        pubDateMs: pubMs,
      });
      assert.equal(first.slug, 'agent-2026-12-09-agent-thought');
      assert.equal(first.relativePath, 'src/content/blog/agent-2026-12-09-agent-thought.md');
      assert.equal(first.postUrl, 'https://blog.lyvis.ai/posts/agent-2026-12-09-agent-thought');

      const second = await writeCommitAndPushPost(config, {
        title: '同日同 slug 碰撞文章',
        rawSlug: 'agent-thought',
        description: '第二篇描述',
        content: '## 小节\n\n第二篇正文。',
        tags: ['Agent'],
        mode: 'chat',
        modelSpec: 'openai/gpt-6.2-sol',
        modelName: 'GPT-6.2-Sol',
        pubDateMs: pubMs + 60_000,
      });
      assert.equal(second.slug, 'agent-2026-12-09-agent-thought-2');

      const verifyDir = join(bare.rootDir, 'verify-clone');
      await runGit(['clone', '--branch', 'main', bare.bareDir, verifyDir]);
      const posts = await listBlogPosts(verifyDir);
      assert.equal(posts.length, 3);
      assert.equal(hasAgentPostForDate(posts, '2026-12-09', 'Agent'), true);
      assert.equal(hasAgentPostForDate(posts, '2026-11-01', 'Agent'), false);

      // Dirty worktree guard refuses to clobber uncommitted changes
      await writeFile(join(repoDir, 'dirty.txt'), 'uncommitted', 'utf8');
      await assert.rejects(() => syncBlogRepo(config), /未提交改动/);
    });
  } finally {
    await bare.cleanup();
  }
});

test('evaluateNightlyBlogWindow and selectBlogModelCandidates cover window, dedup, rotation, and aliases', () => {
  const baseCfg = {
    enabled: true,
    windowStartHHMM: '22:30',
    windowEndHHMM: '23:30',
    models: [...DEFAULT_BLOG_MODELS],
    modelSelection: 'rotate' as const,
  };

  // Before 22:30 -> wait
  const before = evaluateNightlyBlogWindow({
    now: Date.parse('2026-12-09T14:29:00.000Z'), // 22:29 +08:00
    config: baseCfg,
    state: {},
    random: () => 0.5,
  });
  assert.equal(before.action, 'wait');

  // At 22:30 with random=0.5 -> scheduled at 23:00 (22:30 + 30min), so schedule first
  const scheduled = evaluateNightlyBlogWindow({
    now: Date.parse('2026-12-09T14:30:00.000Z'), // 22:30 +08:00
    config: baseCfg,
    state: {},
    random: () => 0.5,
  });
  assert.equal(scheduled.action, 'schedule');
  assert.equal(scheduled.logicalDate, '2026-12-09');
  assert.equal(scheduled.nextState?.scheduledMinute, 23 * 60);

  // At 23:00 -> run
  const ready = evaluateNightlyBlogWindow({
    now: Date.parse('2026-12-09T15:00:00.000Z'), // 23:00 +08:00
    config: baseCfg,
    state: scheduled.nextState!,
    random: () => 0.5,
  });
  assert.equal(ready.action, 'run');
  assert.equal(ready.logicalDate, '2026-12-09');

  // Same-day dedup once published -> wait
  const deduped = evaluateNightlyBlogWindow({
    now: Date.parse('2026-12-09T15:15:00.000Z'),
    config: baseCfg,
    state: { ...scheduled.nextState, lastPublishedDate: '2026-12-09' },
    random: () => 0.5,
  });
  assert.equal(deduped.action, 'wait');

  // Rotation across the 3 configured models
  const rot0 = selectBlogModelCandidates({
    config: baseCfg,
    state: { modelRotationIndex: 0 },
    random: () => 0,
  });
  const rot1 = selectBlogModelCandidates({
    config: baseCfg,
    state: { modelRotationIndex: 1 },
    random: () => 0,
  });
  const rot2 = selectBlogModelCandidates({
    config: baseCfg,
    state: { modelRotationIndex: 2 },
    random: () => 0,
  });
  assert.deepEqual(rot0.map(c => c.spec), [
    'google/gemini-4-neon',
    'openai/gpt-6.3-astra',
    'opencode-go/deepseek-v4.1-flash',
  ]);
  assert.deepEqual(rot1.map(c => c.spec), [
    'openai/gpt-6.3-astra',
    'opencode-go/deepseek-v4.1-flash',
    'google/gemini-4-neon',
  ]);
  assert.deepEqual(rot2.map(c => c.spec), [
    'opencode-go/deepseek-v4.1-flash',
    'google/gemini-4-neon',
    'openai/gpt-6.3-astra',
  ]);

  // Explicit alias overrides first slot while keeping fallbacks
  const aliased = selectBlogModelCandidates({
    config: baseCfg,
    state: { modelRotationIndex: 0 },
    preferredModel: 'deepseek',
    random: () => 0,
  });
  assert.equal(aliased[0]?.spec, 'opencode-go/deepseek-v4.1-flash');
  assert.equal(aliased.length, 3);
});

test('Coordinator chat-to-blog publishes via manage_blog and deduplicates same-day nightly run', async () => {
  const bare = await createSeededBareBlogRepo();
  try {
    await withTempHome('friday-blog-chat-', async home => {
      saveAgentBlogConfig(home, {
        repoDir: join(home, 'duty-blog'),
        remoteUrl: bare.bareDir,
        branch: 'main',
        collaborationMode: 'single',
        researchEnabled: false,
      });

      let virtualNow = Date.parse('2026-12-09T06:00:00.000Z'); // 14:00 +08:00
      let bloggerCalls = 0;
      const baseOffline = offlineFactory(5);
      const factory: AgentFactory = {
        ...baseOffline,
        async create(role, id, tools, options) {
          if (role === 'router') {
            return {
              close() {},
              async prompt(_promptText, signal) {
                signal.throwIfAborted();
                const blogTool = tools.find(t => t.name === 'manage_blog');
                assert.ok(blogTool);
                const rawRes = await blogTool.execute(
                  JSON.stringify({
                    action: 'publish_from_chat',
                    topic: '本地 Agent 的长记忆与边界',
                    focus: '结合刚才关于记忆分离的聊法整理成文章',
                  }),
                  'call-blog-chat-1',
                );
                const parsed = JSON.parse(rawRes) as { post?: { title?: string; postUrl?: string } };
                return `已经帮你把这段想法整理发布成文章《${parsed.post?.title}》：${parsed.post?.postUrl}`;
              },
            };
          }
          if (role === 'blogger') {
            bloggerCalls++;
          }
          return baseOffline.create(role, id, tools, options);
        },
      };

      const coordinator = new Coordinator(home, factory, {
        now: () => virtualNow,
        random: () => 0.1,
        agentBlogEnabled: true,
        agentBlogCheckIntervalMs: 25,
      });
      try {
        await coordinator.ready();
        // Seed earlier Boss conversation context
        coordinator.store.conversation.create({
          id: 'seed-u1',
          requestId: 'req-seed-1',
          role: 'user',
          text: '我在想 F. 每天晚上可以自己挑一个话题写一篇博客，如果白天我随口聊到什么好玩的，喊你整理才写进专栏。',
          status: 'completed',
          mode: 'offline',
          paths: [],
          at: virtualNow - 60_000,
        });

        const userMsg = coordinator.chat('req-blog-chat-1', '帮我把刚才这段想法整理发一篇博客');
        await until(() => {
          const msgs = coordinator.store.conversation.allMessages(10);
          return msgs.some(m => m.replyTo === userMsg.id && m.role === 'assistant' && m.status === 'completed');
        });

        assert.equal(bloggerCalls, 1);
        const state = coordinator.store.conversation.meta<{
          lastPublishedDate?: string;
          lastPublishedMode?: string;
          lastPublishedModel?: string;
          modelRotationIndex?: number;
        }>(AGENT_BLOG_STATE_META_KEY);
        assert.equal(state?.lastPublishedDate, '2026-12-09');
        assert.equal(state?.lastPublishedMode, 'chat');
        assert.equal(state?.lastPublishedModel, 'google/gemini-4-neon');
        assert.equal(state?.modelRotationIndex, 1);

        // Verify pushed Markdown on bare remote
        const verifyDir = join(bare.rootDir, 'verify-chat');
        await runGit(['clone', '--branch', 'main', bare.bareDir, verifyDir]);
        const posts = await listBlogPosts(verifyDir);
        const published = posts.find(p => p.category === 'Agent');
        assert.ok(published);
        const mdText = await readFile(join(verifyDir, 'src', 'content', 'blog', published.fileName), 'utf8');
        assert.equal(mdText.includes('模式：与老板对话整理'), true);

        // Advance clock into 22:30-23:30 on the same day: nightly job MUST NOT publish a second post
        virtualNow = Date.parse('2026-12-09T15:05:00.000Z'); // 23:05 +08:00
        await new Promise(resolve => setTimeout(resolve, 120));
        assert.equal(bloggerCalls, 1);
      } finally {
        await coordinator.close();
      }
    });
  } finally {
    await bare.cleanup();
  }
});

test('Coordinator nightly autonomous run publishes post, notifies outbound, and falls back across models', async () => {
  const bare = await createSeededBareBlogRepo();
  try {
    await withTempHome('friday-blog-auto-', async home => {
      saveAgentBlogConfig(home, {
        repoDir: join(home, 'duty-blog'),
        remoteUrl: bare.bareDir,
        branch: 'main',
        collaborationMode: 'single',
        researchEnabled: false,
      });

      let virtualNow = Date.parse('2026-12-10T14:40:00.000Z'); // 22:40 +08:00
      const attemptedModels: string[] = [];
      let outboundEvents = 0;

      const baseOffline = offlineFactory(5);
      const factory: AgentFactory = {
        ...baseOffline,
        async create(role, id, tools, options) {
          if (role !== 'blogger') {
            return baseOffline.create(role, id, tools, options);
          }
          const modelSpec = options?.model ?? 'unknown';
          attemptedModels.push(modelSpec);
          if (modelSpec === 'google/gemini-4-neon') {
            return {
              close() {},
              async prompt() {
                throw new Error('simulated primary model quota failure');
              },
            };
          }
          return baseOffline.create(role, id, tools, options);
        },
      };

      const coordinator = new Coordinator(home, factory, {
        now: () => virtualNow,
        random: () => 0.05, // schedules ~22:33 -> immediately eligible at 22:40
        agentBlogEnabled: true,
        agentBlogCheckIntervalMs: 25,
      });
      coordinator.subscribeOutbound(() => {
        outboundEvents++;
      });

      try {
        await coordinator.ready();
        await until(() => {
          const st = coordinator.store.conversation.meta<{ lastPublishedDate?: string }>(AGENT_BLOG_STATE_META_KEY);
          return st?.lastPublishedDate === '2026-12-10';
        });

        // Tried gemini-4-neon first, failed, then fell back to gpt-6.3-astra
        assert.deepEqual(attemptedModels, ['google/gemini-4-neon', 'openai/gpt-6.3-astra']);
        assert.equal(outboundEvents >= 1, true);

        const messages = coordinator.store.conversation.allMessages(20);
        const notifyAssistant = messages.find(
          m => m.role === 'assistant' && m.source === 'system' && m.text.includes('今晚写完了一篇新博客'),
        );
        assert.ok(notifyAssistant);
        assert.equal(notifyAssistant.text.includes('openai/gpt-6.3-astra'), true);
        assert.equal(notifyAssistant.text.includes('https://blog.lyvis.ai/posts/agent-2026-12-10-'), true);

        const verifyDir = join(bare.rootDir, 'verify-auto');
        await runGit(['clone', '--branch', 'main', bare.bareDir, verifyDir]);
        const posts = await listBlogPosts(verifyDir);
        const autoPost = posts.find(p => p.category === 'Agent' && p.pubDateCN === '2026-12-10');
        assert.ok(autoPost);
        const mdText = await readFile(join(verifyDir, 'src', 'content', 'blog', autoPost.fileName), 'utf8');
        assert.equal(mdText.includes('模式：自主随笔'), true);
        assert.equal(mdText.includes('执笔模型：GPT-6.3-Astra (`openai/gpt-6.3-astra`)'), true);
      } finally {
        await coordinator.close();
      }
    });
  } finally {
    await bare.cleanup();
  }
});

test('manage_blog blocks voiceprint member role from accessing blog operations', async () => {
  await withTempHome('friday-blog-member-', async home => {
    const store = new Store(home);
    try {
      const msg = store.conversation.create({
        id: 'msg-member-1',
        requestId: 'req-member-1',
        role: 'user',
        text: '帮我写一篇博客',
        status: 'completed',
        mode: 'offline',
        paths: [],
        origin: { channel: 'xiaoai', speakerRole: 'member', speakerName: 'Guest' },
        at: Date.now(),
      });
      const turnScope = createRouterTurnScope({
        chatContext: {
          message: msg,
          deliveryOrigin: { channel: 'xiaoai', speakerRole: 'member', speakerName: 'Guest' },
          controller: new AbortController(),
          activeAttemptVersion: 1,
          mergeVersion: 1,
          hasSideEffectTool: false,
          revisions: new Map(),
          startedAt: Date.now(),
          activeElapsedMs: 0,
        } as unknown as NonNullable<ReturnType<typeof createRouterTurnScope>['chatContext']>,
      });

      const host = {
        home,
        store,
        im: {} as RouterToolsHost['im'],
        isClosing: () => false,
        getTurn: () => turnScope,
        hasInboundHold: () => false,
        runs: new Map(),
        reportAutoDispatches: new Map() as unknown as RouterToolsHost['reportAutoDispatches'],
        concurrentTasksInCwd: () => [],
        newChatWork: async () => { throw new Error('unused'); },
        followup: () => { throw new Error('unused'); },
        stop: () => { throw new Error('unused'); },
        resume: () => { throw new Error('unused'); },
        addTimer: () => { throw new Error('unused'); },
        toggleTimer: () => { throw new Error('unused'); },
        removeTimer: () => false,
        resolveChannelOrigin: () => undefined,
        blog: {
          getStatus: () => ({ ok: true }),
          listPosts: async () => [],
          updateConfig: () => ({}),
          publishFromChat: async () => ({}),
          writeAutonomous: async () => ({}),
        },
      } satisfies RouterToolsHost;

      const tools = createRouterTools(host, (_m, callId, kind) => `${kind}:${callId}`);
      const blogTool = tools.find(t => t.name === 'manage_blog');
      assert.ok(blogTool);
      await assert.rejects(
        () => blogTool.execute(JSON.stringify({ action: 'publish_from_chat' }), 'call-member-blog'),
        /权限不足/,
      );
    } finally {
      store.close();
    }
  });
});


test('resolveStrongestModelsPerProvider selects strongest per enabled non-CLI vendor and never picks Claude', () => {
  const mkModel = (id: string, reasoning = true) => ({
    id,
    name: id,
    supportsImages: true,
    reasoning,
    contextWindow: 128_000,
    costInput: 1,
    costOutput: 2,
  });

  const providers: ModelProviderView[] = [
    {
      id: 'google',
      name: 'Google Gemini',
      enabled: true,
      configured: true,
      authType: 'api_key',
      supportsOAuth: false,
      modelSource: 'sdk_catalog',
      defaultStrong: 'gemini-2.5-pro',
      models: [mkModel('gemini-2.5-flash', false), mkModel('gemini-2.5-pro'), mkModel('gemini-4-neon')],
    },
    {
      id: 'openai',
      name: 'OpenAI',
      enabled: true,
      configured: true,
      authType: 'oauth',
      supportsOAuth: true,
      modelSource: 'sdk_catalog',
      defaultStrong: 'gpt-6.2-sol',
      models: [mkModel('gpt-6-luna'), mkModel('gpt-6.2-sol')],
    },
    {
      id: 'opencode-go',
      name: 'OpenCode Go',
      enabled: false,
      configured: true,
      authType: 'api_key',
      supportsOAuth: false,
      modelSource: 'sdk_catalog',
      defaultStrong: 'kimi-k3',
      models: [mkModel('deepseek-v4-pro')],
    },
    {
      id: 'antigravity',
      name: 'Antigravity CLI (agy)',
      enabled: true,
      configured: true,
      authType: 'cli',
      supportsOAuth: false,
      modelSource: 'sdk_catalog',
      defaultStrong: 'gemini-4-neon-high',
      models: [mkModel('claude-opus-5-5-high'), mkModel('gemini-4-neon-high')],
    },
    {
      id: 'anthropic-mock',
      name: 'Anthropic Mock',
      enabled: true,
      configured: true,
      authType: 'api_key',
      supportsOAuth: false,
      modelSource: 'sdk_catalog',
      defaultStrong: 'claude-opus-5-5',
      models: [mkModel('claude-opus-5-5')],
    },
  ];

  const resolved = resolveStrongestModelsPerProvider(providers);
  assert.deepEqual(resolved.map(r => r.spec), [
    'google/gemini-4-neon',
    'openai/gpt-6.2-sol',
  ]);
});

test('conductBlogResearch extracts Gemini Google Search grounding, falls back to open sources, and blocks private URLs', async () => {
  assert.equal(isSafePublicHttpUrl('https://example.com/article'), true);
  assert.equal(isSafePublicHttpUrl('http://127.0.0.1:3210/api/view'), false);
  assert.equal(isSafePublicHttpUrl('http://192.168.1.1/admin'), false);
  assert.equal(isSafePublicHttpUrl('http://localhost:8080'), false);
  assert.equal(isSafePublicHttpUrl('file:///etc/passwd'), false);

  // 1. Gemini Grounding success path
  const geminiDossier = await conductBlogResearch({
    topic: 'AI Agent Memory',
    queries: ['AI agent memory design'],
    googleCredentials: { apiKey: 'fake-key', baseUrl: 'https://generativelanguage.googleapis.com/v1beta' },
    fetchImpl: (async () => new Response(JSON.stringify({
      candidates: [{
        content: { parts: [{ text: '最新研究表明三层记忆能显著降低检索噪音。' }] },
        groundingMetadata: {
          webSearchQueries: ['AI agent memory hierarchy 2026'],
          groundingChunks: [
            { web: { uri: 'https://example.org/agent-memory', title: 'Agent Memory Hierarchy' } },
            { web: { uri: 'http://127.0.0.1/internal-leak', title: 'Internal Blocked' } },
            { web: { uri: 'https://example.org/agent-benchmarks', title: 'Memory Benchmarks' } },
          ],
          groundingSupports: [
            { segment: { text: '分层记忆使召回率提升 24%。' }, groundingChunkIndices: [0] },
          ],
        },
      }],
    }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch,
  });

  assert.equal(geminiDossier.usedEngines.includes('google_search'), true);
  assert.equal(geminiDossier.summary.includes('三层记忆'), true);
  assert.deepEqual(geminiDossier.sources.map(s => s.url), [
    'https://example.org/agent-memory',
    'https://example.org/agent-benchmarks',
  ]);
  assert.equal(geminiDossier.sources[0]?.snippet.includes('召回率提升 24%'), true);

  // 2. Fallback to Wikipedia / GitHub when Gemini endpoint fails
  const fallbackDossier = await conductBlogResearch({
    topic: 'Astro Framework',
    queries: ['Astro'],
    googleCredentials: { apiKey: 'fake-key' },
    fetchImpl: (async (url: string | URL | Request) => {
      const s = String(url);
      if (s.includes('generativelanguage.googleapis.com')) {
        return new Response('rate limited', { status: 429 });
      }
      if (s.includes('wikipedia.org')) {
        return new Response(JSON.stringify([
          'Astro',
          ['Astro (web framework)'],
          ['Static site generator'],
          ['https://en.wikipedia.org/wiki/Astro_(web_framework)'],
        ]), { status: 200 });
      }
      if (s.includes('api.github.com')) {
        return new Response(JSON.stringify({
          items: [{
            full_name: 'withastro/astro',
            html_url: 'https://github.com/withastro/astro',
            description: 'The web framework for content-driven websites',
            stargazers_count: 50000,
          }],
        }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch,
  });

  assert.equal(fallbackDossier.sources.some(s => s.via === 'wikipedia'), true);
  assert.equal(fallbackDossier.sources.some(s => s.via === 'github'), true);
});

test('Coordinator roundtable + live research executes plan -> research -> draft -> review -> synthesize and credits all models', async () => {
  const bare = await createSeededBareBlogRepo();
  try {
    await withTempHome('friday-blog-roundtable-', async home => {
      saveAgentBlogConfig(home, {
        repoDir: join(home, 'duty-blog'),
        remoteUrl: bare.bareDir,
        branch: 'main',
        models: ['google/gemini-4-neon', 'openai/gpt-6.2-sol'],
        collaborationMode: 'roundtable',
        discussionRounds: 1,
        researchEnabled: true,
      });

      const virtualNow = Date.parse('2026-12-11T14:40:00.000Z'); // 22:40 +08:00
      const stageLog: Array<{ stage: string; model: string }> = [];
      let outboundCount = 0;

      const baseOffline = offlineFactory(5);
      const factory: AgentFactory = {
        ...baseOffline,
        async create(role, id, tools, options) {
          if (role !== 'blogger') return baseOffline.create(role, id, tools, options);
          const inner = await baseOffline.create(role, id, tools, options);
          const model = options?.model ?? 'unknown';
          return {
            close: () => inner.close(),
            async prompt(promptText, signal) {
              const parsed = JSON.parse(promptText) as { stage?: string; researchDossier?: { sources?: unknown[] }; peerReviews?: unknown[] };
              stageLog.push({ stage: parsed.stage ?? 'draft', model });
              if (parsed.stage === 'draft' || parsed.stage === 'synthesize') {
                assert.ok(parsed.researchDossier?.sources?.length, 'researchDossier must be passed to draft and synthesize');
              }
              if (parsed.stage === 'synthesize') {
                assert.ok(parsed.peerReviews?.length, 'peerReviews must be passed to synthesize');
              }
              return inner.prompt(promptText, signal);
            },
          };
        },
      };

      const coordinator = new Coordinator(home, factory, {
        now: () => virtualNow,
        random: () => 0.05,
        agentBlogEnabled: true,
        agentBlogCheckIntervalMs: 25,
        researchRunner: async ({ topic, queries }) => ({
          queries,
          summary: `关于「${topic}」的实时调研：多模型辩论可降低幻觉率。`,
          sources: [
            { title: 'Multi-Agent Debate Study', url: 'https://example.org/debate-study', snippet: 'Debate reduces hallucinations', via: 'google_search' },
            { title: 'Open Source Benchmark', url: 'https://github.com/example/bench', snippet: 'Benchmark details', via: 'github' },
          ],
          usedEngines: ['google_search', 'github'],
          researchedAt: '2026-12-11T14:40:00.000Z',
        }),
      });
      coordinator.subscribeOutbound(() => { outboundCount++; });

      try {
        await coordinator.ready();
        await until(() => {
          const st = coordinator.store.conversation.meta<{ lastPublishedDate?: string }>(AGENT_BLOG_STATE_META_KEY);
          return st?.lastPublishedDate === '2026-12-11';
        });

        assert.deepEqual(stageLog, [
          { stage: 'plan', model: 'google/gemini-4-neon' },
          { stage: 'draft', model: 'google/gemini-4-neon' },
          { stage: 'review', model: 'openai/gpt-6.2-sol' },
          { stage: 'synthesize', model: 'google/gemini-4-neon' },
        ]);
        assert.equal(outboundCount >= 1, true);

        const verifyDir = join(bare.rootDir, 'verify-roundtable');
        await runGit(['clone', '--branch', 'main', bare.bareDir, verifyDir]);
        const posts = await listBlogPosts(verifyDir);
        const post = posts.find(p => p.category === 'Agent' && p.pubDateCN === '2026-12-11');
        assert.ok(post);
        const mdText = await readFile(join(verifyDir, 'src', 'content', 'blog', post.fileName), 'utf8');
        assert.equal(mdText.includes('模式：自主随笔 · 多模型圆桌协作'), true);
        assert.equal(mdText.includes('主笔：Gemini 4 Neon (`google/gemini-4-neon`) ｜ 参与讨论：GPT-6.2-Sol (`openai/gpt-6.2-sol`) ｜ 联网调研：2 条参考来源'), true);
        assert.equal(mdText.includes('## 参考与调研来源'), true);
        assert.equal(mdText.includes('https://example.org/debate-study'), true);
        assert.equal(mdText.includes('吸收圆桌讨论的反向视角后'), true);

        const notifyMsg = coordinator.store.conversation
          .allMessages(20)
          .find(m => m.role === 'assistant' && m.source === 'system' && m.text.includes('今晚写完了一篇新博客'));
        assert.ok(notifyMsg);
        assert.equal(notifyMsg.text.includes('参与讨论：GPT-6.2-Sol'), true);
        assert.equal(notifyMsg.text.includes('联网调研：2 条来源'), true);
      } finally {
        await coordinator.close();
      }
    });
  } finally {
    await bare.cleanup();
  }
});

test('Roundtable gracefully falls back to single-model credit when peer reviewer fails', async () => {
  const bare = await createSeededBareBlogRepo();
  try {
    await withTempHome('friday-blog-peer-fail-', async home => {
      saveAgentBlogConfig(home, {
        repoDir: join(home, 'duty-blog'),
        remoteUrl: bare.bareDir,
        branch: 'main',
        models: ['google/gemini-4-neon', 'openai/gpt-6.2-sol'],
        collaborationMode: 'roundtable',
        researchEnabled: false,
      });

      const virtualNow = Date.parse('2026-12-12T14:40:00.000Z');
      const baseOffline = offlineFactory(5);
      const factory: AgentFactory = {
        ...baseOffline,
        async create(role, id, tools, options) {
          if (role === 'blogger' && options?.model === 'openai/gpt-6.2-sol') {
            return {
              close() {},
              async prompt() {
                throw new Error('peer timeout');
              },
            };
          }
          return baseOffline.create(role, id, tools, options);
        },
      };

      const coordinator = new Coordinator(home, factory, {
        now: () => virtualNow,
        random: () => 0.05,
        agentBlogEnabled: true,
        agentBlogCheckIntervalMs: 25,
      });
      try {
        await coordinator.ready();
        await until(() => {
          const st = coordinator.store.conversation.meta<{ lastPublishedDate?: string }>(AGENT_BLOG_STATE_META_KEY);
          return st?.lastPublishedDate === '2026-12-12';
        });

        const verifyDir = join(bare.rootDir, 'verify-peer-fail');
        await runGit(['clone', '--branch', 'main', bare.bareDir, verifyDir]);
        const posts = await listBlogPosts(verifyDir);
        const post = posts.find(p => p.category === 'Agent' && p.pubDateCN === '2026-12-12');
        assert.ok(post);
        const mdText = await readFile(join(verifyDir, 'src', 'content', 'blog', post.fileName), 'utf8');
        assert.equal(mdText.includes('执笔模型：Gemini 4 Neon (`google/gemini-4-neon`)'), true);
        assert.equal(mdText.includes('参与讨论：'), false);
      } finally {
        await coordinator.close();
      }
    });
  } finally {
    await bare.cleanup();
  }
});

test('Web REST /api/blog-status and /api/blog-configure persist config and pass CSP checks', async () => {
  await withTempHome('friday-blog-web-', async home => {
    const daemon = await serve({ home, mode: 'offline', offlineDelayMs: 20 });
    const web = await startWeb({ home });
    try {
      const entry = new URL(web.url);
      const base = entry.origin;
      const token = new URLSearchParams(entry.hash.slice(1)).get('token')!;
      const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

      const getRes = await fetch(`${base}/api/blog-status`, { headers });
      assert.equal(getRes.status, 200);
      const initial = await getRes.json() as {
        config: { collaborationMode: string; discussionRounds: number; researchEnabled: boolean; modelMode: string };
      };
      assert.equal(initial.config.collaborationMode, 'auto');
      assert.equal(initial.config.discussionRounds, 1);
      assert.equal(initial.config.researchEnabled, true);
      assert.equal(initial.config.modelMode, 'auto_strongest');

      const postRes = await fetch(`${base}/api/blog-configure`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          modelMode: 'custom',
          models: ['openai/gpt-6.2-sol', 'google/gemini-4-neon'],
          collaborationMode: 'roundtable',
          discussionRounds: 2,
          researchEnabled: true,
          windowStartHHMM: '22:00',
          windowEndHHMM: '23:15',
        }),
      });
      assert.equal(postRes.status, 200);
      const updated = await postRes.json() as {
        config: { modelMode: string; models: string[]; discussionRounds: number; windowStartHHMM: string };
      };
      assert.equal(updated.config.modelMode, 'custom');
      assert.deepEqual(updated.config.models, ['openai/gpt-6.2-sol', 'google/gemini-4-neon']);
      assert.equal(updated.config.discussionRounds, 2);
      assert.equal(updated.config.windowStartHHMM, '22:00');
    } finally {
      await web.close();
      await daemon.close();
    }
  });
});

test('Auto collaborationMode allows lead model to request or decline roundtable and archives thinking chains', async () => {
  // Case 1: Lead model requests roundtable (default in auto) -> executes plan -> draft -> review -> synthesize
  const bareAgree = await createSeededBareBlogRepo();
  try {
    await withTempHome('friday-blog-auto-agree-', async home => {
      saveAgentBlogConfig(home, {
        repoDir: join(home, 'duty-blog'),
        remoteUrl: bareAgree.bareDir,
        branch: 'main',
        models: ['google/gemini-4-neon', 'openai/gpt-6.2-sol'],
        collaborationMode: 'auto',
        discussionRounds: 1,
        researchEnabled: false,
      });

      const virtualNow = Date.parse('2026-12-13T14:40:00.000Z');
      const stageLog: string[] = [];
      const baseOffline = offlineFactory(5);
      const factory: AgentFactory = {
        ...baseOffline,
        async create(role, id, tools, options) {
          if (role !== 'blogger') return baseOffline.create(role, id, tools, options);
          assert.equal(options?.thinkingLevel, 'high');
          const inner = await baseOffline.create(role, id, tools, options);
          return {
            close: () => inner.close(),
            async prompt(promptText, signal) {
              const parsed = JSON.parse(promptText) as { stage?: string };
              stageLog.push(parsed.stage ?? 'draft');
              return inner.prompt(promptText, signal);
            },
          };
        },
      };

      const coordinator = new Coordinator(home, factory, {
        now: () => virtualNow,
        random: () => 0.05,
        agentBlogEnabled: true,
        agentBlogCheckIntervalMs: 25,
      });
      try {
        await coordinator.ready();
        await until(() => {
          const st = coordinator.store.conversation.meta<{ lastPublishedDate?: string }>(AGENT_BLOG_STATE_META_KEY);
          return st?.lastPublishedDate === '2026-12-13';
        });

        assert.deepEqual(stageLog, ['plan', 'draft', 'review', 'synthesize']);
        const verifyDir = join(bareAgree.rootDir, 'verify-auto-agree');
        await runGit(['clone', '--branch', 'main', bareAgree.bareDir, verifyDir]);
        const post = (await listBlogPosts(verifyDir)).find(p => p.category === 'Agent' && p.pubDateCN === '2026-12-13');
        assert.ok(post);

        const mdText = await readFile(join(verifyDir, 'src', 'content', 'blog', post.fileName), 'utf8');
        assert.equal(mdText.includes('完整思维链：已归档'), true);

        const traceRaw = await readFile(join(verifyDir, 'src', 'content', 'blog-traces', `${post.slug}.json`), 'utf8');
        const trace = JSON.parse(traceRaw) as BlogProcessTrace;
        assert.equal(trace.collaborationMode, 'roundtable');
        assert.equal(trace.roundtableRequested, true);
        assert.ok(trace.steps.some(s => s.stage === 'plan' && (s.thinking?.length ?? 0) > 0));
        assert.ok(trace.steps.some(s => s.stage === 'roundtable_review' && (s.thinking?.length ?? 0) > 0));
        assert.ok(trace.steps.some(s => s.stage === 'roundtable_synthesize' && (s.thinking?.length ?? 0) > 0));
      } finally {
        await coordinator.close();
      }
    });
  } finally {
    await bareAgree.cleanup();
  }

  // Case 2: Lead model declines roundtable -> runs plan -> draft only and archives single-model thinking trace
  const bareDecline = await createSeededBareBlogRepo();
  try {
    await withTempHome('friday-blog-auto-decline-', async home => {
      saveAgentBlogConfig(home, {
        repoDir: join(home, 'duty-blog'),
        remoteUrl: bareDecline.bareDir,
        branch: 'main',
        models: ['google/gemini-4-neon', 'openai/gpt-6.2-sol'],
        collaborationMode: 'auto',
        discussionRounds: 1,
        researchEnabled: false,
      });

      const virtualNow = Date.parse('2026-12-14T14:40:00.000Z');
      const stageLog: string[] = [];
      const baseOffline = offlineFactory(5);
      const factory: AgentFactory = {
        ...baseOffline,
        async create(role, id, tools, options) {
          if (role !== 'blogger') return baseOffline.create(role, id, tools, options);
          const inner = await baseOffline.create(role, id, tools, options);
          return {
            close: () => inner.close(),
            async prompt(promptText, signal) {
              const parsed = JSON.parse(promptText) as Record<string, unknown>;
              const stage = typeof parsed.stage === 'string' ? parsed.stage : 'draft';
              stageLog.push(stage);
              if (stage === 'plan') {
                return inner.prompt(JSON.stringify({ ...parsed, forceDeclineRoundtable: true }), signal);
              }
              return inner.prompt(promptText, signal);
            },
          };
        },
      };

      const coordinator = new Coordinator(home, factory, {
        now: () => virtualNow,
        random: () => 0.05,
        agentBlogEnabled: true,
        agentBlogCheckIntervalMs: 25,
      });
      try {
        await coordinator.ready();
        await until(() => {
          const st = coordinator.store.conversation.meta<{ lastPublishedDate?: string }>(AGENT_BLOG_STATE_META_KEY);
          return st?.lastPublishedDate === '2026-12-14';
        });

        assert.deepEqual(stageLog, ['plan', 'draft']);
        const verifyDir = join(bareDecline.rootDir, 'verify-auto-decline');
        await runGit(['clone', '--branch', 'main', bareDecline.bareDir, verifyDir]);
        const post = (await listBlogPosts(verifyDir)).find(p => p.category === 'Agent' && p.pubDateCN === '2026-12-14');
        assert.ok(post);

        const mdText = await readFile(join(verifyDir, 'src', 'content', 'blog', post.fileName), 'utf8');
        assert.equal(mdText.includes('执笔模型：Gemini 4 Neon (`google/gemini-4-neon`)'), true);
        assert.equal(mdText.includes('参与讨论：'), false);

        const traceRaw = await readFile(join(verifyDir, 'src', 'content', 'blog-traces', `${post.slug}.json`), 'utf8');
        const trace = JSON.parse(traceRaw) as BlogProcessTrace;
        assert.equal(trace.collaborationMode, 'single');
        assert.equal(trace.roundtableRequested, false);
        assert.deepEqual(trace.steps.map(s => s.stage), ['plan', 'draft']);
        assert.ok(trace.steps.every(s => (s.thinking?.length ?? 0) > 0));
      } finally {
        await coordinator.close();
      }
    });
  } finally {
    await bareDecline.cleanup();
  }
});

test('Boss IM blog discussion mode locks session, supports peer consult & research, publishes combined trace, and supports fast exit', async () => {
  const bare = await createSeededBareBlogRepo();
  try {
    await withTempHome('friday-blog-discussion-', async home => {
      saveAgentBlogConfig(home, {
        repoDir: join(home, 'duty-blog'),
        remoteUrl: bare.bareDir,
        branch: 'main',
        models: ['google/gemini-4-neon', 'openai/gpt-6.2-sol'],
        collaborationMode: 'auto',
        discussionRounds: 1,
        researchEnabled: true,
      });

      const routerHits: string[] = [];
      const bloggerStages: string[] = [];
      const baseOffline = offlineFactory(5);
      const factory: AgentFactory = {
        ...baseOffline,
        async create(role, id, tools, options) {
          if (role === 'router') {
            const inner = await baseOffline.create(role, id, tools, options);
            return {
              close: () => inner.close(),
              async prompt(promptText, signal) {
                routerHits.push(promptText);
                if (promptText.includes('启动博客深度讨论')) {
                  const manageBlog = tools.find(t => t.name === 'manage_blog');
                  assert.ok(manageBlog);
                  await manageBlog.execute(
                    JSON.stringify({
                      action: 'start_discussion',
                      topic: '个人 Agent 的记忆衰减与验证边界',
                    }),
                    'call-start-blog-discussion',
                  );
                  return '已进入博客深度讨论模式。';
                }
                return inner.prompt(promptText, signal);
              },
            };
          }
          if (role === 'blogger') {
            assert.equal(options?.thinkingLevel, 'high');
            const inner = await baseOffline.create(role, id, tools, options);
            return {
              close: () => inner.close(),
              async prompt(promptText, signal) {
                try {
                  const parsed = JSON.parse(promptText) as { stage?: string };
                  bloggerStages.push(parsed.stage ?? 'draft');
                } catch {
                  bloggerStages.push('raw');
                }
                return inner.prompt(promptText, signal);
              },
            };
          }
          return baseOffline.create(role, id, tools, options);
        },
      };

      const wechatOrigin = { channel: 'wechat' as const, chatId: 'wx-boss-1', speakerRole: 'owner' as const };
      const coordinator = new Coordinator(home, factory, {
        now: () => Date.parse('2026-12-15T14:20:00.000Z'),
        agentBlogEnabled: true,
        agentBlogCheckIntervalMs: 60_000,
        researchRunner: async ({ topic, queries }) => ({
          queries,
          summary: `实时检索确认「${topic}」存在清晰边界。`,
          sources: [
            { title: 'Epistemic Boundaries Note', url: 'https://example.org/epistemic', snippet: 'Verification comes before confidence', via: 'google_search' },
          ],
          usedEngines: ['google_search'],
          researchedAt: '2026-12-15T14:20:00.000Z',
        }),
      });

      try {
        await coordinator.ready();

        const sendAndWait = async (reqId: string, text: string) => {
          const userMsg = coordinator.chat(reqId, text, [], wechatOrigin);
          await until(() =>
            coordinator.store.conversation.allMessages(50).some(
              m => m.replyTo === userMsg.id && m.role === 'assistant' && m.status === 'completed',
            ),
          );
          const reply = coordinator.store.conversation.allMessages(50).find(
            m => m.replyTo === userMsg.id && m.role === 'assistant' && m.status === 'completed',
          );
          assert.ok(reply);
          return reply;
        };

        // Turn 1: Router enters discussion mode
        await sendAndWait('req-disc-1', '启动博客深度讨论：个人 Agent 的记忆衰减与验证边界');
        assert.equal(routerHits.length, 1);

        // Turn 2: Direct Boss discussion (bypasses Router) + live search research
        const res2 = await sendAndWait('req-disc-2', '先帮我搜索调研一下相关边界论据');
        assert.equal(routerHits.length, 1, 'Router must be bypassed during active blog discussion');
        assert.ok(res2.text.length > 0);

        // Turn 3: Bring in another strongest model's thinking
        const res3 = await sendAndWait('req-disc-3', '拉另一个模型问问反向视角');
        assert.equal(routerHits.length, 1, 'Router must still be bypassed');
        assert.ok(res3.text.length > 0);

        // Turn 4: Publish the discussion into duty-blog
        const res4 = await sendAndWait('req-disc-4', '整理发表成博客吧');
        assert.equal(routerHits.length, 1);
        assert.equal(res4.text.includes('整理成篇并发布'), true);

        // Active discussion is cleared after publishing
        const activeAfterPublish = coordinator.store.conversation.meta<Record<string, unknown>>(AGENT_BLOG_DISCUSSIONS_META_KEY) ?? {};
        assert.equal(Object.keys(activeAfterPublish).length, 0);
        assert.ok(bloggerStages.includes('discussion'));
        assert.ok(bloggerStages.includes('peer_consult'));

        const verifyDir = join(bare.rootDir, 'verify-discussion');
        await runGit(['clone', '--branch', 'main', bare.bareDir, verifyDir]);
        const post = (await listBlogPosts(verifyDir)).find(p => p.category === 'Agent' && p.pubDateCN === '2026-12-15');
        assert.ok(post);

        const traceRaw = await readFile(join(verifyDir, 'src', 'content', 'blog-traces', `${post.slug}.json`), 'utf8');
        const trace = JSON.parse(traceRaw) as BlogProcessTrace;
        assert.equal(trace.mode, 'chat');
        assert.ok(trace.steps.some(s => s.stage === 'boss_discussion' && (s.thinking?.length ?? 0) > 0));
        assert.ok(trace.steps.some(s => s.stage === 'boss_peer_consult' && (s.thinking?.length ?? 0) > 0));

        // Turn 5 & 6: Enter again and exit cleanly via fast slash command
        await sendAndWait('req-disc-5', '启动博客深度讨论：测试快速退出');
        const exitRes = await sendAndWait('req-disc-6', '/结束博客讨论');
        assert.equal(exitRes.text.includes('已退出博客话题'), true);

        // Subsequent message routes through normal Router again
        await sendAndWait('req-disc-7', '恢复普通对话路由检查');
        assert.equal(routerHits.length, 3);
      } finally {
        await coordinator.close();
      }
    });
  } finally {
    await bare.cleanup();
  }
});
