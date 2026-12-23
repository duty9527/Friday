import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { offlineFactory } from '../src/agent/offline-simulator.js';
import { Coordinator } from '../src/coordinator.js';
import { evaluateWeiboInterest } from '../src/decision.js';
import { ImGateway } from '../src/im.js';
import { isOriginAccessible } from '../src/orchestrator/router-tools.js';
import {
  parseContextFilterJsonReply,
  parseObserverJsonReply,
  WeiboCommentaryController,
} from '../src/orchestrator/weibo-commentary.js';
import {
  cleanWeiboMediaFileName,
  DEFAULT_WEIBO_COMMENTARY_CONFIG,
  escapeTelegramHtml,
  formatGroupRelayTelegramPayload,
  isInShanghaiQuietWindow,
  isTrivialWeiboCandidate,
  loadWeiboCommentaryConfig,
  parseWeiboQuoteMessage,
  resolveSafeLocalImages,
  resolveSafeWeiboMediaFiles,
  saveWeiboCommentaryConfig,
  scanWeiboArchives,
  scanWeiboGroupRelayBatches,
  selectFallbackGroupContext,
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

test('Weibo groupchat relay parses native quotes, formats expandable blockquotes safely, resolves photos/PDFs, and filters context', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'weibo-relay-unit-'));
  try {
    const cleanDir = join(dir, 'clean_history');
    const chatMediaDir = join(dir, 'chat_media_downloads');
    mkdirSync(cleanDir, { recursive: true });
    mkdirSync(chatMediaDir, { recursive: true });

    const pdfPath = join(chatMediaDir, 'img_5379052739498940_AI 重要信号讨论纪要（拾象 Best Ideas）.pdf');
    const pngPath = join(chatMediaDir, 'img_5379049795095501_IMG_20261222.png');
    writeFileSync(pdfPath, '%PDF-1.4 sample pdf body');
    writeFileSync(pngPath, TINY_PNG);

    assert.equal(cleanWeiboMediaFileName(pdfPath), 'AI 重要信号讨论纪要（拾象 Best Ideas）.pdf');
    assert.equal(escapeTelegramHtml('a < b & c > d'), 'a &lt; b &amp; c &gt; d');

    const parsedQuote = parseWeiboQuoteMessage(
      '「@金陵琥珀雪:好奇怪，我左手臂打的疫苗，右手臂发胀」\n- - - - - - - - - - - - - - -\n你可能练成了乾坤大挪移',
    );
    assert.equal(parsedQuote.quote, '@金陵琥珀雪:好奇怪，我左手臂打的疫苗，右手臂发胀');
    assert.equal(parsedQuote.body, '你可能练成了乾坤大挪移');

    writeFileSync(
      join(cleanDir, '2026-12-22.jsonl'),
      [
        JSON.stringify({
          id: 'm1',
          time: '2026-12-22 22:17:39',
          date: '2026-12-22',
          sender: 'tombkeeper',
          sender_uid: '1401527553',
          message: '拾象科技的《深度讨论 AI 重要信号》值得看看',
          text_clean: '拾象科技的《深度讨论 AI 重要信号》值得看看',
          msg_type: 'text',
        }),
        JSON.stringify({
          id: 'm2',
          time: '2026-12-22 22:25:00',
          date: '2026-12-22',
          sender: '系统',
          sender_uid: '0',
          message: '某人加入了群聊',
          msg_type: 'system',
        }),
        JSON.stringify({
          id: 'm3',
          time: '2026-12-22 22:26:16',
          date: '2026-12-22',
          sender: '梦星河200602',
          sender_uid: '7953761169',
          message: '分享文件',
          text_clean: '分享文件',
          msg_type: 'image',
          downloaded_media: pdfPath,
        }),
        JSON.stringify({
          id: 'm4',
          time: '2026-12-22 22:26:21',
          date: '2026-12-22',
          sender: '梦星河200602',
          sender_uid: '7953761169',
          message: '这个吗',
          text_clean: '这个吗',
          msg_type: 'text',
        }),
        JSON.stringify({
          id: 'm5',
          time: '2026-12-22 22:27:58',
          date: '2026-12-22',
          sender: 'tombkeeper',
          sender_uid: '1401527553',
          message: '对',
          text_clean: '对',
          msg_type: 'text',
        }),
      ].join('\n') + '\n',
    );

    const cfg = {
      ...DEFAULT_WEIBO_COMMENTARY_CONFIG,
      sourceDir: dir,
      relaySettleSec: 15,
      relayMaxContextMessages: 6,
      relayContextWindowMin: 30,
    };

    const scan = scanWeiboGroupRelayBatches({
      config: cfg,
      relayedGroupIds: new Set(['m1']),
      nowMs: Date.parse('2026-12-22T22:28:30+08:00'),
    });
    assert.equal(scan.sourceAvailable, true);
    assert.equal(scan.pendingBatches.length, 1);
    const batch = scan.pendingBatches[0]!;
    assert.equal(batch.itemId, 'm5');
    // System notice m2 skipped; earlier tombkeeper opener m1 + m3 + m4 are in beforeContext!
    assert.deepEqual(batch.beforeContext.map(m => m.id), ['m1', 'm3', 'm4']);

    // Heuristic fallback selects recent context & PDF record for short reply "对"
    const fallbackSel = selectFallbackGroupContext(batch, 6);
    assert.ok(fallbackSel.selectedContext.some(m => m.id === 'm3'));
    assert.ok(fallbackSel.selectedContext.some(m => m.id === 'm4'));
    assert.equal(fallbackSel.mediaContextRecords[0]?.id, 'm3');

    // Media resolver classifies PNG as photo, PDF as document, and blocks traversal
    const resolvedMedia = await resolveSafeWeiboMediaFiles(
      [{ path: pngPath }, { path: pdfPath }, { path: '/etc/passwd' }],
      dir,
      4,
    );
    assert.equal(resolvedMedia.length, 2);
    assert.equal(resolvedMedia[0]!.kind, 'photo');
    assert.equal(resolvedMedia[1]!.kind, 'document');
    assert.equal(resolvedMedia[1]!.displayName, 'AI 重要信号讨论纪要（拾象 Best Ideas）.pdf');

    // Expandable blockquote HTML rendering
    const formatted = formatGroupRelayTelegramPayload({
      batch,
      selectedContext: batch.beforeContext,
      contextSummary: '群友分享拾象科技纪要 PDF 询问是否是前面推荐的文章',
    });
    assert.match(formatted.telegramHtml, /<b>#群聊 · tombkeeper<\/b>/);
    assert.match(formatted.telegramHtml, /<blockquote expandable>💬 <b>相关上下文<\/b>（3 条）/);
    assert.match(formatted.telegramHtml, /AI 重要信号讨论纪要（拾象 Best Ideas）\.pdf/);
    assert.ok(formatted.telegramHtml.endsWith('</blockquote>'));
    assert.ok(formatted.telegramHtml.length <= 3800);
    assert.match(formatted.plainText, /#群聊 · tombkeeper/);
    assert.match(formatted.plainText, /相关上下文/);

    // AI context filter JSON parser sanitizes out-of-range & non-relevant media indices
    const parsedAi = parseContextFilterJsonReply(
      '```json\n{"relevantIndices":[3,1,99,1],"includeMediaIndices":[2,3],"summary":"  确认推荐文档  "}\n```',
      3,
      6,
    );
    assert.equal(parsedAi.ok, true);
    if (parsedAi.ok) {
      assert.deepEqual(parsedAi.relevantIndices, [1, 3]);
      assert.deepEqual(parsedAi.includeMediaIndices, [3]);
      assert.equal(parsedAi.summary, '确认推荐文档');
    }
    assert.equal(parseContextFilterJsonReply('not json', 3, 6).ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WeiboCommentaryController relays groupchat with AI-selected context & PDF even during quiet hours and delivers HTML + media via ImGateway', async () => {
  const home = mkdtempSync(join(tmpdir(), 'friday-weibo-relay-e2e-'));
  const weiboDir = join(home, 'weibo_cron');
  const cleanDir = join(weiboDir, 'clean_history');
  const chatMediaDir = join(weiboDir, 'chat_media_downloads');
  mkdirSync(cleanDir, { recursive: true });
  mkdirSync(chatMediaDir, { recursive: true });

  const pdfPath = join(chatMediaDir, 'img_5379052739498940_AI纪要.pdf');
  const pngPath = join(chatMediaDir, 'img_5379052739498941_chart.png');
  writeFileSync(pdfPath, '%PDF-1.4 test document');
  writeFileSync(pngPath, TINY_PNG);

  // Seed historical message for baseline watermark
  writeFileSync(
    join(cleanDir, '2026-12-22.jsonl'),
    `${JSON.stringify({
      id: 'old-g1',
      time: '2026-12-22 20:00:00',
      date: '2026-12-22',
      sender: 'tombkeeper',
      sender_uid: '1401527553',
      message: '历史消息不应补推',
      msg_type: 'text',
    })}\n`,
  );

  // Use 02:00 Shanghai time (inside quiet hours 23:30-07:30!) to verify relay still works while commentary stays silent!
  let fakeNow = Date.parse('2026-12-23T02:00:00+08:00');
  const coord = new Coordinator(home, offlineFactory(1), {
    skipExecutor: true,
    now: () => fakeNow,
    weiboCommentaryEnabled: true,
    weiboCheckIntervalMs: 1_000,
    cameraStorageWatchdogEnabled: false,
    pluginAutoRefresh: false,
  });

  const sentCalls: Array<{ url: string; json?: Record<string, unknown>; formMethod?: string }> = [];
  const originalFetch = globalThis.fetch;
  let failHtmlOnce = true;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/sendMessage')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      sentCalls.push({ url, json: body });
      // Verify graceful plain-text fallback if HTML parsing fails on first attempt
      if (body.parse_mode === 'HTML' && failHtmlOnce) {
        failHtmlOnce = false;
        return new Response(JSON.stringify({ ok: false, description: 'Bad Request: can\'t parse entities' }), { status: 400 });
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 777 } }), { status: 200 });
    }
    if (url.includes('/sendPhoto') || url.includes('/sendDocument')) {
      const method = url.includes('/sendPhoto') ? 'sendPhoto' : 'sendDocument';
      sentCalls.push({ url, formMethod: method });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 778 } }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
  }) as typeof fetch;

  const gateway = new ImGateway(coord);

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
      inboundCount: 0,
      outboundCount: 0,
      createdAt: fakeNow,
      updatedAt: fakeNow,
    });

    saveWeiboCommentaryConfig(home, {
      enabled: true,
      sourceDir: weiboDir,
      relayGroupChat: true,
      relaySettleSec: 10,
      relayAiContextFilter: true,
      targetChatId: '-1003746814794',
      targetThreadId: 16,
      quietStartHHMM: '23:30',
      quietEndHHMM: '07:30',
    });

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

    // 1. First boot establishes both commentary & relay watermarks without replaying old-g1
    const initRes = await ctrl.scanNow({ force: false });
    assert.equal(initRes.relayed, 0);
    assert.equal(initRes.posted, 0);

    // 2. New groupchat messages arrive at 02:05 (during quiet hours!): PDF + question + tk's "对" + tk's image
    writeFileSync(
      join(cleanDir, '2026-12-23.jsonl'),
      [
        JSON.stringify({
          id: 'ctx-1',
          time: '2026-12-23 02:04:00',
          date: '2026-12-23',
          sender: '梦星河200602',
          sender_uid: '7953761169',
          message: '分享文件',
          msg_type: 'image',
          downloaded_media: pdfPath,
        }),
        JSON.stringify({
          id: 'ctx-2',
          time: '2026-12-23 02:04:08',
          date: '2026-12-23',
          sender: '梦星河200602',
          sender_uid: '7953761169',
          message: '这个吗',
          msg_type: 'text',
        }),
        JSON.stringify({
          id: 'tk-1',
          time: '2026-12-23 02:04:30',
          date: '2026-12-23',
          sender: 'tombkeeper',
          sender_uid: '1401527553',
          message: '对',
          msg_type: 'text',
          downloaded_media: pngPath,
        }),
      ].join('\n') + '\n',
    );
    fakeNow = Date.parse('2026-12-23T02:05:00+08:00');

    // Dry-run preview works cleanly without posting
    const dryPreview = await ctrl.scanNow({ force: true, dryRun: true, mode: 'relay' });
    assert.equal(dryPreview.relayed, 0);
    assert.equal(dryPreview.relays.length, 1);
    assert.equal(dryPreview.relays[0]!.outcome, 'dry_run');
    assert.match(dryPreview.relays[0]!.telegramHtml ?? '', /<blockquote expandable>/);
    assert.equal(dryPreview.relays[0]!.mediaCount, 2);

    // Live automatic scan during quiet hours STILL relays tk-1 immediately, while commentary stays silent!
    const liveRes = await ctrl.scanNow({ force: false });
    assert.equal(liveRes.relayed, 1);
    assert.equal(liveRes.posted, 0);
    assert.equal(liveRes.relays[0]!.outcome, 'relayed');
    assert.equal(liveRes.relays[0]!.filterSource, 'ai');
    assert.equal(liveRes.relays[0]!.mediaCount, 2);

    // Flush ImGateway outbound delivery -> sends HTML (retries plain on 400), then photo + PDF document!
    await gateway.flushOutboundUpdates();
    const htmlCall = sentCalls.find(c => c.json?.parse_mode === 'HTML');
    assert.ok(htmlCall, 'expected HTML sendMessage attempt');
    assert.equal(htmlCall.json?.message_thread_id, 16);
    assert.match(String(htmlCall.json?.text ?? ''), /<blockquote expandable>/);
    const plainRetry = sentCalls.find(c => c.json && !c.json.parse_mode);
    assert.ok(plainRetry, 'expected automatic plain-text fallback after HTTP 400 HTML error');
    assert.ok(sentCalls.some(c => c.formMethod === 'sendPhoto'), 'expected sendPhoto for PNG');
    assert.ok(sentCalls.some(c => c.formMethod === 'sendDocument'), 'expected sendDocument for PDF');
  } finally {
    globalThis.fetch = originalFetch;
    await gateway.close();
    await coord.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('Weibo groupchat relay preserves recalled context slips with [已撤回], filters 粉丝群 notices, and deduplicates recently sent context media', async () => {
  const home = mkdtempSync(join(tmpdir(), 'friday-weibo-recalled-'));
  const weiboDir = join(home, 'weibo_cron');
  const cleanDir = join(weiboDir, 'clean_history');
  const chatMediaDir = join(weiboDir, 'chat_media_downloads');
  mkdirSync(cleanDir, { recursive: true });
  mkdirSync(chatMediaDir, { recursive: true });

  const shotPath = join(chatMediaDir, 'img_5379222566863573_Screenshot_20261223_093805.png');
  writeFileSync(shotPath, TINY_PNG);

  writeFileSync(
    join(cleanDir, '2026-12-23.jsonl'),
    [
      JSON.stringify({
        id: 'bot-notice',
        time: '2026-12-23 09:36:01',
        date: '2026-12-23',
        sender: '粉丝群',
        sender_uid: '0',
        message: '涉及资金问题请务必提高警惕，谨防诈骗。查看案例',
        msg_type: 'text',
      }),
      JSON.stringify({
        id: 'm-img',
        time: '2026-12-23 09:41:04',
        date: '2026-12-23',
        sender: '小大饼',
        sender_uid: '1176117365',
        message: '分享图片',
        msg_type: 'image',
        downloaded_media: shotPath,
      }),
      JSON.stringify({
        id: 'm-ask',
        time: '2026-12-23 09:41:40',
        date: '2026-12-23',
        sender: '小大饼',
        sender_uid: '1176117365',
        message: '姐妹们，拾象科技的是这个公众号的这篇文章吗？',
        msg_type: 'text',
      }),
      JSON.stringify({
        id: 'tk-yes',
        time: '2026-12-23 09:41:54',
        date: '2026-12-23',
        sender: 'tombkeeper',
        sender_uid: '1401527553',
        message: '「姐妹们，拾象科技的是这个公众号的这篇文章吗？」\n- - - - - - - - - - - - - - -\n@小大饼 是',
        msg_type: 'text',
      }),
    ].join('\n') + '\n',
  );

  let fakeNow = Date.parse('2026-12-23T09:42:15+08:00');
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
      inboundCount: 0,
      outboundCount: 0,
      createdAt: fakeNow,
      updatedAt: fakeNow,
    });
    saveWeiboCommentaryConfig(home, {
      enabled: true,
      sourceDir: weiboDir,
      relayGroupChat: true,
      relaySettleSec: 15,
      relayAiContextFilter: true,
      targetChatId: '-1003746814794',
      targetThreadId: 16,
    });

    // Mark state pre-initialized so our simulated morning messages trigger relay directly
    coord.store.conversation.setMeta('weibo_commentary_state', {
      initialized: true,
      relayInitialized: true,
      seenWeiboIds: [],
      seenGroupIds: [],
      relayedGroupIds: [],
      recentRelayedMedia: {},
      firstSeenAt: {},
      postedTimestamps: [],
      dailyCount: 0,
      recentDecisions: [],
      recentRelays: [],
    });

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

    // Relay #1: tk-yes attaches Screenshot_20261223_093805.png once and omits 粉丝群 notice
    const r1 = await ctrl.scanNow({ force: false, mode: 'relay' });
    assert.equal(r1.relayed, 1);
    assert.equal(r1.relays[0]!.mediaCount, 1);
    assert.deepEqual(r1.relays[0]!.mediaNames, ['Screenshot_20261223_093805.png']);

    // Now 小大饼 slips "谢谢姐妹", recalls it 5s later, corrects to "谢谢 TK 老师", and everyone teases!
    writeFileSync(
      join(cleanDir, '2026-12-23.jsonl'),
      [
        JSON.stringify({ id: 'bot-notice', time: '2026-12-23 09:36:01', date: '2026-12-23', sender: '粉丝群', sender_uid: '0', message: '涉及资金问题请务必提高警惕，谨防诈骗。查看案例', msg_type: 'text' }),
        JSON.stringify({ id: 'm-img', time: '2026-12-23 09:41:04', date: '2026-12-23', sender: '小大饼', sender_uid: '1176117365', message: '分享图片', msg_type: 'image', downloaded_media: shotPath }),
        JSON.stringify({ id: 'm-ask', time: '2026-12-23 09:41:40', date: '2026-12-23', sender: '小大饼', sender_uid: '1176117365', message: '姐妹们，拾象科技的是这个公众号的这篇文章吗？', msg_type: 'text' }),
        JSON.stringify({ id: 'tk-yes', time: '2026-12-23 09:41:54', date: '2026-12-23', sender: 'tombkeeper', sender_uid: '1401527553', message: '「姐妹们，拾象科技的是这个公众号的这篇文章吗？」\n- - - - - - - - - - - - - - -\n@小大饼 是', msg_type: 'text' }),
        JSON.stringify({ id: 'm-slip', time: '2026-12-23 09:42:00', date: '2026-12-23', sender: '小大饼', sender_uid: '1176117365', message: '谢谢姐妹', msg_type: 'text', recalled: true, recalled_at: '2026-12-23 09:42:05', recall_text: '小大饼 撤回了一条消息' }),
        JSON.stringify({ id: 'm-fix', time: '2026-12-23 09:42:09', date: '2026-12-23', sender: '小大饼', sender_uid: '1176117365', message: '谢谢 TK 老师', msg_type: 'text' }),
        JSON.stringify({ id: 'm-tease1', time: '2026-12-23 09:42:24', date: '2026-12-23', sender: '自由的西瓜L', sender_uid: '7900922268', message: '我看到了，大饼', msg_type: 'text' }),
        JSON.stringify({ id: 'm-tease2', time: '2026-12-23 09:42:36', date: '2026-12-23', sender: '在公车上吃花生酱的浣熊', sender_uid: '123456', message: '我也看到了，大饼', msg_type: 'text' }),
        JSON.stringify({ id: 'tk-saw', time: '2026-12-23 09:42:46', date: '2026-12-23', sender: 'tombkeeper', sender_uid: '1401527553', message: '我也看到了，大饼', msg_type: 'text' }),
      ].join('\n') + '\n',
    );
    fakeNow = Date.parse('2026-12-23T09:43:10+08:00');

    const r2 = await ctrl.scanNow({ force: false, mode: 'relay' });
    assert.equal(r2.relayed, 1);
    assert.equal(r2.relays[0]!.mediaCount, 0, 'screenshot already sent 1 minute ago must not be re-sent');

    const msgs = coord.store.conversation.history(undefined, 10).items;
    const latestAssistant = [...msgs].reverse().find(m => m.role === 'assistant');
    assert.ok(latestAssistant, 'expected latest relay assistant message');
    assert.match(latestAssistant.telegramHtml ?? '', /\[已撤回\].*谢谢姐妹/);
    assert.match(latestAssistant.telegramHtml ?? '', /谢谢 TK 老师/);
    assert.doesNotMatch(latestAssistant.telegramHtml ?? '', /粉丝群|谨防诈骗/);
    assert.equal(latestAssistant.outboundMedia, undefined);
  } finally {
    await coord.close();
    rmSync(home, { recursive: true, force: true });
  }
});
