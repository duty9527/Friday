import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { offlineFactory } from '../src/agent/offline-simulator.js';
import { Coordinator } from '../src/coordinator.js';
import { evaluateWeiboInterest } from '../src/decision.js';
import { isOriginAccessible } from '../src/orchestrator/router-tools.js';
import {
  parseObserverJsonReply,
  WeiboCommentaryController,
} from '../src/orchestrator/weibo-commentary.js';
import {
  DEFAULT_WEIBO_COMMENTARY_CONFIG,
  isInShanghaiQuietWindow,
  isTrivialWeiboCandidate,
  loadWeiboCommentaryConfig,
  resolveSafeLocalImages,
  saveWeiboCommentaryConfig,
  scanWeiboArchives,
} from '../src/weibo-observer.js';

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c6360000000020001e221bc330000000049454e44ae426082',
  'hex',
);

test('Weibo observer parses archives, coalesces groupchat bursts with context, skips recalled & trivial items, and validates local images', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'weibo-observer-'));
  try {
    const cleanDir = join(dir, 'clean_history');
    const mediaDir = join(dir, 'media_downloads');
    const chatMediaDir = join(dir, 'chat_media_downloads');
    mkdirSync(cleanDir, { recursive: true });
    mkdirSync(mediaDir, { recursive: true });
    mkdirSync(chatMediaDir, { recursive: true });

    const validImgPath = join(mediaDir, 'post1.png');
    const chatImgPath = join(chatMediaDir, 'ctx.png');
    const pdfPath = join(chatMediaDir, 'doc.pdf');
    writeFileSync(validImgPath, TINY_PNG);
    writeFileSync(chatImgPath, TINY_PNG);
    writeFileSync(pdfPath, '%PDF-1.4 fake pdf content');

    writeFileSync(
      join(dir, 'weibo_history.jsonl'),
      [
        JSON.stringify({
          id: 'w1',
          created_at: 'Tue Dec 22 21:00:00 +0800 2026',
          text: '今天聊一个关于 AI Coding 反馈闭环的观察：开源仓库里被人类筛选并合并的代码成了新的高质量训练语料。',
          source_url: 'https://weibo.com/1401527553/RxTest1',
          media_urls: ['https://wx1.sinaimg.cn/large/test.png'],
          local_media_paths: [validImgPath],
          is_retweet: false,
        }),
      ].join('\n') + '\n',
    );

    writeFileSync(
      join(cleanDir, '2026-12-22.jsonl'),
      [
        JSON.stringify({
          id: 'g1',
          time: '2026-12-22 21:10:00',
          date: '2026-12-22',
          hour: 21,
          sender: '群友A',
          sender_uid: '9999',
          message: '大家觉得本地小主机跑开源模型值不值？',
          text_clean: '大家觉得本地小主机跑开源模型值不值？',
          msg_type: 'image',
          downloaded_media: chatImgPath,
        }),
        JSON.stringify({
          id: 'g2',
          time: '2026-12-22 21:11:00',
          date: '2026-12-22',
          hour: 21,
          sender: '群友B',
          sender_uid: '8888',
          message: '附一份 PDF 纪要',
          text_clean: '附一份 PDF 纪要',
          msg_type: 'file',
          downloaded_media: pdfPath,
        }),
        JSON.stringify({
          id: 'g3',
          time: '2026-12-22 21:12:00',
          date: '2026-12-22',
          hour: 21,
          sender: 'tombkeeper',
          sender_uid: '1401527553',
          message: '关键不在于单次推理有多快，',
          text_clean: '关键不在于单次推理有多快，',
          msg_type: 'text',
          downloaded_media: null,
        }),
        JSON.stringify({
          id: 'g4',
          time: '2026-12-22 21:12:40',
          date: '2026-12-22',
          hour: 21,
          sender: 'tombkeeper',
          sender_uid: '1401527553',
          message: '而在于 24 小时常驻和私有数据不离本地。',
          text_clean: '而在于 24 小时常驻和私有数据不离本地。',
          msg_type: 'text',
          downloaded_media: null,
        }),
        JSON.stringify({
          id: 'g5',
          time: '2026-12-22 21:15:00',
          date: '2026-12-22',
          hour: 21,
          sender: 'tombkeeper',
          sender_uid: '1401527553',
          message: '这条撤回了',
          text_clean: '这条撤回了',
          msg_type: 'text',
          downloaded_media: null,
          recalled: true,
        }),
      ].join('\n') + '\n',
    );

    const cfg = {
      ...DEFAULT_WEIBO_COMMENTARY_CONFIG,
      sourceDir: dir,
      weiboPostSettleSec: 25,
      groupchatSettleSec: 90,
    };

    const nowMs = Date.parse('2026-12-22T21:15:00+08:00');
    const scan1 = scanWeiboArchives({
      config: cfg,
      seenWeiboIds: new Set(),
      seenGroupIds: new Set(),
      firstSeenAt: {},
      nowMs,
    });
    assert.equal(scan1.sourceAvailable, true);
    // w1 is unsettled on first observation because observedAt = nowMs
    assert.ok(scan1.unsettledItemIds.includes('post:w1'));
    // g3+g4 coalesced into ONE groupchat candidate (settled since 21:12:40 + 90s <= 21:15:00), g5 recalled skipped!
    assert.equal(scan1.pendingCandidates.length, 1);
    const grp = scan1.pendingCandidates[0]!;
    assert.equal(grp.source, 'weibo_groupchat');
    assert.deepEqual(grp.itemIds, ['g3', 'g4']);
    assert.match(grp.content, /单次推理有多快/);
    assert.match(grp.content, /私有数据不离本地/);
    assert.ok(grp.contextLines.some(l => l.includes('群友A')));
    assert.ok(grp.mediaPaths.includes(chatImgPath));
    assert.ok(grp.mediaPaths.includes(pdfPath));

    // Image validator keeps valid PNG inside sourceDir, drops PDF and traversal paths
    const imgs = await resolveSafeLocalImages([chatImgPath, pdfPath, '/etc/passwd'], dir, 3);
    assert.equal(imgs.length, 1);
    assert.equal(imgs[0]!.attachment.mimeType, 'image/png');
    assert.equal(imgs[0]!.decisionBlock.mime_type, 'image/png');

    // Second scan after postSettleSec yields w1 as well
    const scan2 = scanWeiboArchives({
      config: cfg,
      seenWeiboIds: new Set(),
      seenGroupIds: new Set(['g3', 'g4']),
      firstSeenAt: { 'post:w1': nowMs },
      nowMs: nowMs + 30_000,
    });
    assert.equal(scan2.pendingCandidates.length, 1);
    assert.equal(scan2.pendingCandidates[0]!.source, 'weibo_post');
    assert.equal(scan2.pendingCandidates[0]!.itemId, 'w1');

    // Trivial filter & quiet hours & JSON parser
    assert.equal(isTrivialWeiboCandidate({ ...grp, content: '哈哈', mediaPaths: [] }), true);
    assert.equal(isTrivialWeiboCandidate(grp), false);
    assert.equal(isInShanghaiQuietWindow(Date.parse('2026-12-22T23:45:00+08:00'), '23:30', '07:30'), true);
    assert.equal(isInShanghaiQuietWindow(Date.parse('2026-12-23T06:50:00+08:00'), '23:30', '07:30'), true);
    assert.equal(isInShanghaiQuietWindow(Date.parse('2026-12-23T10:00:00+08:00'), '23:30', '07:30'), false);

    assert.equal(parseObserverJsonReply('```json\n{"speak":true,"reason":"ok","commentary":"有道理"}\n```').speak, true);
    assert.equal(parseObserverJsonReply('not json at all').speak, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('evaluateWeiboInterest calls Gemini Decision API with multimodal blocks and applies threshold/category gate', async () => {
  const originalFetch = globalThis.fetch;
  let capturedBody: Record<string, unknown> | undefined;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    return new Response(JSON.stringify({
      answers: {
        worth_commenting: { type: 'noul', noul: 0.84, confidence: 0.91 },
        topic_category: { type: 'choice', choice: 'tech_ai', confidence: 0.88 },
      },
      usage: { total_input_tokens: 120, total_output_tokens: 8, total_tokens: 128 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  try {
    const res = await evaluateWeiboInterest(
      {
        source: 'weibo_post',
        author: 'tombkeeper',
        content: '关于 AI Coding 与公开代码反馈循环的深度分析',
        images: [{ data: TINY_PNG.toString('base64'), mime_type: 'image/png' }],
      },
      { apiKey: 'test-key', baseUrl: 'https://example.test/v1beta' },
      0.62,
    );
    assert.equal(res.worthCommenting, true);
    assert.equal(res.probability, 0.84);
    assert.equal(res.category, 'tech_ai');
    assert.equal(res.source, 'gemini-decision-1');
    assert.equal(Array.isArray(capturedBody?.input), true);
    assert.equal((capturedBody?.input as unknown[]).length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('WeiboCommentaryController initializes baseline without replaying old posts, comments on new posts to topic 16, respects cooldown, and never selects Claude', async () => {
  const home = mkdtempSync(join(tmpdir(), 'friday-weibo-ctrl-'));
  const weiboDir = join(home, 'weibo_cron');
  mkdirSync(join(weiboDir, 'clean_history'), { recursive: true });

  // Seed one historical post before first startup
  writeFileSync(
    join(weiboDir, 'weibo_history.jsonl'),
    `${JSON.stringify({
      id: 'hist-1',
      created_at: 'Tue Dec 22 10:00:00 +0800 2026',
      text: '历史旧微博，首次初始化不应该被回放评论。',
      source_url: 'https://weibo.com/1401527553/Old1',
      media_urls: [],
      local_media_paths: [],
      is_retweet: false,
    })}\n`,
  );

  let fakeNow = Date.parse('2026-12-22T15:00:00+08:00');
  const coord = new Coordinator(home, offlineFactory(1), {
    skipExecutor: true,
    now: () => fakeNow,
    weiboCommentaryEnabled: true,
    weiboCheckIntervalMs: 1_000,
    cameraStorageWatchdogEnabled: false,
    pluginAutoRefresh: false,
  });

  try {
    coord.store.saveImChannel({
      id: 'tg-livis',
      platform: 'telegram',
      name: 'Livis',
      enabled: true,
      notifyAll: false,
      botToken: '123456:FAKE',
      accountId: '@livis_duty_bot',
      defaultTarget: '5094804721',
      allowedSenders: [],
      telegramMentionExempt: ['-1003746814794:3934'],
      inboundCount: 0,
      outboundCount: 0,
      createdAt: fakeNow,
      updatedAt: fakeNow,
    });

    // Ensure saving a Claude model override is rejected/stripped automatically
    const savedCfg = saveWeiboCommentaryConfig(home, {
      enabled: true,
      sourceDir: weiboDir,
      targetChatId: '-1003746814794',
      targetThreadId: 16,
      weiboPostSettleSec: 10,
      groupchatSettleSec: 10,
      cooldownMinutes: 20,
      model: 'anthropic/claude-opus-4',
    });
    assert.equal(savedCfg.model, undefined);
    assert.equal(loadWeiboCommentaryConfig(home).targetThreadId, 16);

    // First run initializes baseline without posting on hist-1
    const ctrl = new WeiboCommentaryController({
      home,
      store: coord.store,
      factory: offlineFactory(1),
      modelHub: coord.modelHub,
      mode: 'offline',
      runtime: { now: () => fakeNow, weiboCommentaryEnabled: true, weiboCheckIntervalMs: 1_000 },
      isClosing: () => false,
      notifyOutbound: () => {},
    });

    const initScan = await ctrl.scanNow({ force: false });
    assert.equal(initScan.posted, 0);
    assert.match(initScan.note ?? '', /初始化/);

    // Now a brand new substantive Weibo post arrives
    fakeNow = Date.parse('2026-12-22T15:05:00+08:00');
    writeFileSync(
      join(weiboDir, 'weibo_history.jsonl'),
      [
        JSON.stringify({
          id: 'hist-1',
          created_at: 'Tue Dec 22 10:00:00 +0800 2026',
          text: '历史旧微博',
          local_media_paths: [],
          is_retweet: false,
        }),
        JSON.stringify({
          id: 'new-1',
          created_at: 'Tue Dec 22 15:04:00 +0800 2026',
          text: '在算力过剩的时代，真正的稀缺品变成高质量人类验证与反馈闭环。',
          source_url: 'https://weibo.com/1401527553/New1',
          media_urls: [],
          local_media_paths: [],
          is_retweet: false,
        }),
      ].join('\n') + '\n',
    );

    // First poll sees new-1 and starts settle window
    const s1 = await ctrl.scanNow({ force: false });
    assert.equal(s1.posted, 0);

    // 15s later, new-1 is settled -> analyzed & posted to topic 16!
    fakeNow += 15_000;
    const s2 = await ctrl.scanNow({ force: false });
    assert.equal(s2.posted, 1);
    assert.equal(s2.decisions[0]?.outcome, 'posted');

    const history = coord.store.conversation.history(undefined, 10).items;
    const postedMsg = history.find(m => m.role === 'assistant');
    assert.ok(postedMsg, 'expected proactive commentary message in conversation');
    assert.equal(postedMsg.origin?.channel, 'telegram');
    assert.equal(postedMsg.origin?.conversationId, '-1003746814794');
    assert.equal(postedMsg.origin?.messageThreadId, 16);
    assert.equal(postedMsg.origin?.senderId, '5094804721');

    // Verify Boss replying in topic 16 can seamlessly access this proactive message context!
    assert.equal(
      isOriginAccessible(
        {
          channel: 'telegram',
          channelId: 'tg-livis',
          accountId: '@livis_duty_bot',
          conversationId: '-1003746814794',
          senderId: '5094804721',
          messageThreadId: 16,
        },
        postedMsg.origin,
      ),
      true,
    );

    // Second new post arrives 1 minute later -> blocked by 20-min cooldown (not posted!)
    fakeNow += 60_000;
    writeFileSync(
      join(weiboDir, 'weibo_history.jsonl'),
      [
        JSON.stringify({ id: 'hist-1', created_at: 'Tue Dec 22 10:00:00 +0800 2026', text: 'old', local_media_paths: [], is_retweet: false }),
        JSON.stringify({ id: 'new-1', created_at: 'Tue Dec 22 15:04:00 +0800 2026', text: 'first', local_media_paths: [], is_retweet: false }),
        JSON.stringify({ id: 'new-2', created_at: 'Tue Dec 22 15:05:30 +0800 2026', text: '另一条非常值得讨论的系统设计观点。', local_media_paths: [], is_retweet: false }),
      ].join('\n') + '\n',
    );
    await ctrl.scanNow({ force: false });
    fakeNow += 15_000;
    const sCooldown = await ctrl.scanNow({ force: false });
    assert.equal(sCooldown.posted, 0);

    // Manual dryRun bypasses cooldown and returns preview without posting
    const dryRes = await ctrl.scanNow({ force: true, dryRun: true, itemId: 'new-2' });
    assert.equal(dryRes.posted, 0);
    assert.equal(dryRes.decisions[0]?.outcome, 'dry_run');
    assert.ok((dryRes.decisions[0]?.commentary ?? '').length > 5);

    const status = await ctrl.getStatus();
    assert.equal(status.state.initialized, true);
    assert.equal(status.state.dailyCount, 1);

    // Verify Coordinator convenience methods work end-to-end
    const coordStatus = await coord.getWeiboCommentaryStatus();
    assert.equal(coordStatus.config.targetThreadId, 16);
    const updatedCfg = coord.configureWeiboCommentary({ maxPerDay: 6 });
    assert.equal(updatedCfg.maxPerDay, 6);
  } finally {
    await coord.close();
    rmSync(home, { recursive: true, force: true });
  }
});
