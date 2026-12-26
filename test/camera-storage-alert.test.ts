import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runAction as runCameraAction } from '../plugins/camera/index.mjs';
import { getStorageOverview, setSegmentLabel, setSegmentMarked } from '../plugins/camera/recordings.mjs';
import {
  DEFAULT_STORAGE_ALERT_CONFIG,
  evaluateCameraStorageHealth,
  evaluateStorageAlertTransition,
  emptyStorageAlertState,
  formatStorageAlertMessage,
  normalizeStorageAlertConfig,
} from '../plugins/camera/storage-alert.mjs';
import { CameraStorageWatchdog } from '../src/orchestrator/camera-storage-watchdog.js';
import { Store } from '../src/store.js';

const GIB = 1024 ** 3;

function makeBaseConfig(overrides: Record<string, unknown> = {}) {
  return {
    storageDir: '/mnt/data/camera',
    preserveRecordings: false,
    maxStorageGb: 75,
    minFreeGb: 3,
    cameras: [{ id: 'living-room', name: '客厅摄像头', enabled: true, record: true }],
    storageAlert: { ...DEFAULT_STORAGE_ALERT_CONFIG },
    ...overrides,
  };
}

function makeBaseOverview(overrides: Record<string, unknown> = {}) {
  return {
    rawBytes: 40 * GIB,
    savedBytes: 1 * GIB,
    totalBytes: 41 * GIB,
    markedBytes: 15 * GIB,
    markedCount: 300,
    savedCount: 3,
    fsFreeBytes: 40 * GIB,
    fsTotalBytes: 117 * GIB,
    ...overrides,
  };
}

function makeHealthyRecorder(nowMs: number, overrides: Record<string, unknown> = {}) {
  return {
    running: true,
    storagePaused: false,
    updatedAt: nowMs - 15_000,
    cameras: {
      'living-room': { active: true, lastError: null },
    },
    ...overrides,
  };
}

test('getStorageOverview accumulates markedCount and markedBytes accurately', () => {
  const dir = mkdtempSync(join(tmpdir(), 'camera-overview-marked-'));
  try {
    const baseMs = new Date(2026, 11, 22, 10, 0, 0).getTime();
    const files = [
      ['2026-12-22/10-00-00.mp4', 'aaaaaaaaaa', true],
      ['2026-12-22/10-01-00.mp4', 'bbbbb', false],
      ['2026-12-22/10-02-00.mp4', 'ccccccccccccccc', true],
    ] as const;
    for (const [rel, body, marked] of files) {
      const full = join(dir, 'cam1', 'raw', rel);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, body);
      const t = new Date(baseMs);
      utimesSync(full, t, t);
      setSegmentLabel(dir, 'cam1', rel, {
        label: 'person',
        maxScore: 0.9,
        personCount: 1,
        classifiedAt: baseMs,
        source: 'test',
      });
      if (marked) setSegmentMarked(dir, 'cam1', rel, true, baseMs);
    }
    const ov = getStorageOverview(dir, {
      nowMs: baseMs + 300_000,
      statfsFn: () => ({ bavail: 40 * GIB, bsize: 1, blocks: 100 * GIB }),
    });
    assert.equal(ov.markedCount, 2);
    assert.equal(ov.markedBytes, 25);
    assert.equal(ov.rawBytes, 30);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('evaluateCameraStorageHealth detects disk pressure, pause/offline, and protected crowding', () => {
  const nowMs = Date.UTC(2026, 11, 22, 14, 0, 0);

  // Healthy
  const ok = evaluateCameraStorageHealth({
    config: makeBaseConfig(),
    overview: makeBaseOverview(),
    recorderStatus: makeHealthyRecorder(nowMs),
    nowMs,
  });
  assert.equal(ok.level, 'ok');
  assert.equal(ok.issues.length, 0);

  // Low disk warning (minFreeGb=3, warnFreeBufferGb=5 -> warn at <= 8 GB)
  const diskWarn = evaluateCameraStorageHealth({
    config: makeBaseConfig(),
    overview: makeBaseOverview({ fsFreeBytes: 7 * GIB }),
    recorderStatus: makeHealthyRecorder(nowMs),
    nowMs,
  });
  assert.equal(diskWarn.level, 'warn');
  assert.deepEqual(diskWarn.issues.map(i => i.code), ['disk_free_warn']);

  // Critical disk + recording paused
  const diskCrit = evaluateCameraStorageHealth({
    config: makeBaseConfig({ preserveRecordings: true }),
    overview: makeBaseOverview({ fsFreeBytes: 3.1 * GIB }),
    recorderStatus: makeHealthyRecorder(nowMs, { storagePaused: true }),
    nowMs,
  });
  assert.equal(diskCrit.level, 'critical');
  assert.ok(diskCrit.issues.some(i => i.code === 'disk_free_critical'));
  assert.ok(diskCrit.issues.some(i => i.code === 'recording_paused'));

  // Stale recorder heartbeat
  const stale = evaluateCameraStorageHealth({
    config: makeBaseConfig(),
    overview: makeBaseOverview(),
    recorderStatus: makeHealthyRecorder(nowMs, { updatedAt: nowMs - 400_000 }),
    nowMs,
  });
  assert.equal(stale.level, 'critical');
  assert.ok(stale.issues.some(i => i.code === 'recorder_stale'));

  // Protected recordings crowding out rolling buffer (>= 90% of 75 GB)
  const crowded = evaluateCameraStorageHealth({
    config: makeBaseConfig(),
    overview: makeBaseOverview({ markedBytes: 68 * GIB, savedBytes: 2 * GIB, totalBytes: 72 * GIB }),
    recorderStatus: makeHealthyRecorder(nowMs),
    nowMs,
  });
  assert.equal(crowded.level, 'critical');
  assert.ok(crowded.issues.some(i => i.code === 'protected_buffer_critical'));

  // Unreadable filesystem
  const unreadable = evaluateCameraStorageHealth({
    config: makeBaseConfig(),
    overview: makeBaseOverview({ fsFreeBytes: null, fsTotalBytes: null }),
    recorderStatus: makeHealthyRecorder(nowMs),
    nowMs,
  });
  assert.equal(unreadable.level, 'critical');
  assert.ok(unreadable.issues.some(i => i.code === 'fs_unreadable'));
});

test('evaluateStorageAlertTransition handles escalation, cooldown, new critical issues, and recovery', () => {
  const alertConfig = normalizeStorageAlertConfig({ repeatCooldownMinutes: 60, notifyRecovery: true });
  const t0 = 1_700_000_000_000;
  let state = emptyStorageAlertState();

  const warnHealth = evaluateCameraStorageHealth({
    config: makeBaseConfig(),
    overview: makeBaseOverview({ fsFreeBytes: 6.5 * GIB }),
    recorderStatus: makeHealthyRecorder(t0),
    nowMs: t0,
  });
  const tr1 = evaluateStorageAlertTransition({ health: warnHealth, prevState: state, alertConfig, nowMs: t0 });
  assert.equal(tr1.shouldNotify, true);
  assert.equal(tr1.kind, 'alert');
  assert.match(tr1.message, /预警/);
  state = tr1.nextState;

  // Same warn within cooldown -> silent
  const tr2 = evaluateStorageAlertTransition({ health: warnHealth, prevState: state, alertConfig, nowMs: t0 + 10 * 60_000 });
  assert.equal(tr2.shouldNotify, false);
  assert.equal(tr2.kind, 'silent');
  state = tr2.nextState;

  // Escalate warn -> critical within cooldown -> immediate alert!
  const critHealth = evaluateCameraStorageHealth({
    config: makeBaseConfig(),
    overview: makeBaseOverview({ fsFreeBytes: 3.5 * GIB }),
    recorderStatus: makeHealthyRecorder(t0 + 15 * 60_000),
    nowMs: t0 + 15 * 60_000,
  });
  const tr3 = evaluateStorageAlertTransition({ health: critHealth, prevState: state, alertConfig, nowMs: t0 + 15 * 60_000 });
  assert.equal(tr3.shouldNotify, true);
  assert.equal(tr3.kind, 'escalated');
  assert.match(tr3.message, /严重/);
  state = tr3.nextState;

  // New critical issue (recording_paused) while already critical -> bypass cooldown!
  const pausedHealth = evaluateCameraStorageHealth({
    config: makeBaseConfig(),
    overview: makeBaseOverview({ fsFreeBytes: 3.1 * GIB }),
    recorderStatus: makeHealthyRecorder(t0 + 20 * 60_000, { storagePaused: true }),
    nowMs: t0 + 20 * 60_000,
  });
  const tr4 = evaluateStorageAlertTransition({ health: pausedHealth, prevState: state, alertConfig, nowMs: t0 + 20 * 60_000 });
  assert.equal(tr4.shouldNotify, true);
  assert.equal(tr4.kind, 'escalated');
  state = tr4.nextState;

  // Cooldown elapsed while still critical -> repeat notification
  const tr5 = evaluateStorageAlertTransition({ health: pausedHealth, prevState: state, alertConfig, nowMs: t0 + 90 * 60_000 });
  assert.equal(tr5.shouldNotify, true);
  assert.equal(tr5.kind, 'repeat');
  state = tr5.nextState;

  // Recovery -> single recovery notification, then silent on next ok tick
  const okHealth = evaluateCameraStorageHealth({
    config: makeBaseConfig(),
    overview: makeBaseOverview({ fsFreeBytes: 35 * GIB }),
    recorderStatus: makeHealthyRecorder(t0 + 100 * 60_000),
    nowMs: t0 + 100 * 60_000,
  });
  const tr6 = evaluateStorageAlertTransition({ health: okHealth, prevState: state, alertConfig, nowMs: t0 + 100 * 60_000 });
  assert.equal(tr6.shouldNotify, true);
  assert.equal(tr6.kind, 'recovery');
  assert.match(tr6.message, /已恢复正常/);
  state = tr6.nextState;

  const tr7 = evaluateStorageAlertTransition({ health: okHealth, prevState: state, alertConfig, nowMs: t0 + 105 * 60_000 });
  assert.equal(tr7.shouldNotify, false);
  assert.equal(tr7.kind, 'silent');
});

test('camera plugin storage-alert action and CameraStorageWatchdog honor configurable deliveryChannel (wechat_first, telegram_only, both)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'friday-cam-alert-wd-'));
  const storageDir = join(home, 'cam-storage');
  mkdirSync(storageDir, { recursive: true });
  const pluginDir = join(home, 'plugins', 'camera');
  mkdirSync(pluginDir, { recursive: true });
  const nowMs = Date.UTC(2026, 11, 22, 15, 0, 0);

  writeFileSync(
    join(pluginDir, 'config.json'),
    JSON.stringify({
      storageDir,
      preserveRecordings: false,
      maxStorageGb: 75,
      minFreeGb: 3,
      cameras: [{ id: 'living-room', name: '客厅摄像头', host: '192.168.31.56', enabled: true, record: true }],
    }),
  );
  writeFileSync(
    join(storageDir, '.recorder-status.json'),
    JSON.stringify({
      running: true,
      storagePaused: true,
      updatedAt: nowMs - 10_000,
      cameras: { 'living-room': { active: false, lastError: 'low space' } },
    }),
  );

  // Default deliveryChannel is wechat_first; verify config op updates repeatCooldownMinutes & deliveryChannel
  const cfgRes = await runCameraAction('storage-alert', { op: 'config', repeatCooldownMinutes: 90 }, {
    homeDir: home,
    pluginDataDir: pluginDir,
    nowFn: () => nowMs,
    statfsFn: () => ({ bavail: 4 * GIB, bsize: 1, blocks: 100 * GIB }),
  });
  assert.equal(cfgRes.ok, true);
  assert.equal(cfgRes.data.storageAlert.config.repeatCooldownMinutes, 90);
  assert.equal(cfgRes.data.storageAlert.config.deliveryChannel, 'wechat_first');

  const store = new Store(home);
  try {
    store.saveImChannel({
      id: 'wechat-main',
      platform: 'wechat',
      name: '微信',
      enabled: true,
      notifyAll: true,
      botToken: 'wx-tok',
      defaultTarget: 'wx-boss',
      allowedSenders: ['wx-boss'],
      contextTokens: { 'wx-boss': 'fresh-ctx-tok' },
      contextTokenUpdatedAt: { 'wx-boss': nowMs - 60_000 },
      inboundCount: 0,
      outboundCount: 0,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    store.saveImChannel({
      id: 'tg-main',
      platform: 'telegram',
      name: 'Livis',
      enabled: true,
      notifyAll: false,
      botToken: '123456:TESTTOKEN',
      accountId: '@livis_duty_bot',
      defaultTarget: '5094804721',
      allowedSenders: [],
      inboundCount: 0,
      outboundCount: 0,
      createdAt: nowMs,
      updatedAt: nowMs,
    });

    let outboundCalls = 0;
    const ac = new AbortController();
    let freeGb = 4;
    const wd = new CameraStorageWatchdog({
      home,
      store,
      mode: 'real',
      closingSignal: ac.signal,
      isClosing: () => false,
      notifyOutbound: () => { outboundCalls += 1; },
      enabled: true,
      nowFn: () => nowMs,
      platform: 'linux',
      listPluginsFn: () => [{
        name: 'camera',
        title: 'camera',
        description: '',
        entry: 'index.mjs',
        entryPath: '',
        dir: '',
        dataDir: pluginDir,
        enabled: true,
        runtime: 'in-process',
        voiceFastpath: false,
        actions: ['storage-alert'],
      }],
      runPluginFn: async (_home, _name, action = 'storage-alert', args = {}) => {
        const res = await runCameraAction(action, args, {
          homeDir: home,
          pluginDataDir: pluginDir,
          nowFn: () => nowMs,
          statfsFn: () => ({ bavail: freeGb * GIB, bsize: 1, blocks: 100 * GIB }),
        });
        return {
          ok: Boolean(res.ok),
          plugin: 'camera',
          action,
          notify: Boolean(res.notify),
          title: res.title,
          message: String(res.message ?? ''),
          data: res.data,
        };
      },
    });

    // 1) Default wechat_first routes to WeChat
    await wd.runCheckOnce();
    assert.equal(outboundCalls, 1);

    const msgs = store.conversation.history(undefined, 10).items;
    const alertReply = msgs.find(m => m.role === 'assistant');
    assert.ok(alertReply, 'expected persisted alert assistant message');
    assert.equal(alertReply.origin?.channel, 'wechat');
    assert.equal(alertReply.origin?.channelId, 'wechat-main');
    assert.equal(alertReply.origin?.conversationId, 'wx-boss');
    assert.match(alertReply.text, /严重/);
    assert.match(alertReply.text, /自动暂停/);

    // Second check immediately -> deduplicated (no duplicate spam)
    await wd.runCheckOnce();
    assert.equal(outboundCalls, 1);

    // 2) Switch to telegram_only -> recovery routes strictly to Telegram private chat
    await runCameraAction('storage-alert', { op: 'config', deliveryChannel: 'telegram_only' }, {
      homeDir: home,
      pluginDataDir: pluginDir,
      nowFn: () => nowMs,
      statfsFn: () => ({ bavail: 40 * GIB, bsize: 1, blocks: 100 * GIB }),
    });
    freeGb = 40;
    writeFileSync(
      join(storageDir, '.recorder-status.json'),
      JSON.stringify({
        running: true,
        storagePaused: false,
        updatedAt: nowMs - 5_000,
        cameras: { 'living-room': { active: true, lastError: null } },
      }),
    );
    await wd.runCheckOnce();
    assert.equal(outboundCalls, 2);
    const latest = store.conversation.history(undefined, 10).items.at(-1);
    assert.equal(latest?.origin?.channel, 'telegram');
    assert.equal(latest?.origin?.conversationId, '5094804721');
    assert.match(latest?.text ?? '', /恢复正常/);

    // 3) Switch to both with fresh WeChat + force check -> sends both WeChat and Telegram
    await runCameraAction('storage-alert', { op: 'config', deliveryChannel: 'both' }, {
      homeDir: home,
      pluginDataDir: pluginDir,
      nowFn: () => nowMs,
      statfsFn: () => ({ bavail: 40 * GIB, bsize: 1, blocks: 100 * GIB }),
    });
    const beforeBothCount = store.conversation.history(undefined, 20).items.filter(m => m.role === 'assistant').length;
    await wd.runCheckOnce({ force: true });
    const afterBothAssistants = store.conversation.history(undefined, 20).items.filter(m => m.role === 'assistant');
    assert.equal(afterBothAssistants.length, beforeBothCount + 2);
    const lastTwoChannels = afterBothAssistants.slice(-2).map(m => m.origin?.channel).sort();
    assert.deepEqual(lastTwoChannels, ['telegram', 'wechat']);

    // 4) wechat_first when WeChat channel is disabled -> falls back directly to Telegram private chat
    const wx = store.getImChannel('wechat-main');
    wx.enabled = false;
    store.saveImChannel(wx);
    await runCameraAction('storage-alert', { op: 'config', deliveryChannel: 'wechat_first' }, {
      homeDir: home,
      pluginDataDir: pluginDir,
      nowFn: () => nowMs,
      statfsFn: () => ({ bavail: 40 * GIB, bsize: 1, blocks: 100 * GIB }),
    });
    await wd.runCheckOnce({ force: true });
    const fallbackMsg = store.conversation.history(undefined, 20).items.at(-1);
    assert.equal(fallbackMsg?.origin?.channel, 'telegram');
    assert.match(fallbackMsg?.text ?? '', /Telegram 私聊兜底/);
  } finally {
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('storage alert reports disk I/O disconnect accurately without misleading /mnt/data or recorder_offline noise', async () => {
  const home = mkdtempSync(join(tmpdir(), 'friday-cam-alert-eio-'));
  const storageDir = join(home, 'mnt-camera', 'friday');
  mkdirSync(storageDir, { recursive: true });
  const pluginDir = join(home, 'plugins', 'camera');
  mkdirSync(pluginDir, { recursive: true });
  const nowMs = Date.UTC(2026, 11, 27, 2, 10, 0);

  try {
    writeFileSync(
      join(pluginDir, 'config.json'),
      JSON.stringify({
        storageDir,
        preserveRecordings: false,
        maxStorageGb: 3193,
        minFreeGb: 15,
        cameras: [{ id: 'living-room', name: '客厅摄像头', host: '192.168.31.56', enabled: true, record: true }],
      }),
    );

    const makeEio = (p: string) => {
      const err = new Error(`EIO: i/o error, open '${p}'`) as NodeJS.ErrnoException;
      err.code = 'EIO';
      return err;
    };

    // Simulate Linux cached dentry on disconnected USB disk: statfs still returns cached 3115 GB,
    // while reading .recorder-status.json throws EIO.
    const res = await runCameraAction('storage-alert', { op: 'check', dryRun: true }, {
      homeDir: home,
      pluginDataDir: pluginDir,
      nowFn: () => nowMs,
      statfsFn: () => ({ bavail: 3115 * GIB, bsize: 1, blocks: 3200 * GIB }),
      readFileFn: (p: string) => {
        throw makeEio(p);
      },
    });

    assert.equal(res.ok, true);
    assert.equal(res.notify, true);
    assert.equal(res.data.storageAlert.health.level, 'critical');
    assert.deepEqual(
      res.data.storageAlert.health.issues.map((i: { code: string }) => i.code),
      ['storage_io_error'],
    );
    const msg = res.message ?? '';
    assert.match(res.title ?? '', /硬盘读写异常/);
    assert.match(msg, /磁盘读写错误（EIO）/);
    assert.match(msg, /外接硬盘可能已掉线/);
    assert.match(msg, /磁盘余量与录像统计暂不可信/);
    assert.ok(msg.includes(storageDir));
    assert.doesNotMatch(msg, /\/mnt\/data/);
    assert.doesNotMatch(msg, /录像总计 0\.0 GB/);
    assert.doesNotMatch(msg, /释放 .* 空间/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('storage alert reports missing/unmounted storageDir without misreporting root disk low space', async () => {
  const home = mkdtempSync(join(tmpdir(), 'friday-cam-alert-unmount-'));
  const mountRoot = join(home, 'mnt-camera');
  mkdirSync(mountRoot, { recursive: true });
  const missingStorageDir = join(mountRoot, 'friday'); // absent when disk is unmounted
  const pluginDir = join(home, 'plugins', 'camera');
  mkdirSync(pluginDir, { recursive: true });
  const nowMs = Date.UTC(2026, 11, 27, 2, 18, 42);

  try {
    writeFileSync(
      join(pluginDir, 'config.json'),
      JSON.stringify({
        storageDir: missingStorageDir,
        preserveRecordings: false,
        maxStorageGb: 3193,
        minFreeGb: 15,
        cameras: [{ id: 'living-room', name: '客厅摄像头', host: '192.168.31.56', enabled: true, record: true }],
      }),
    );

    // Even when parent rootfs only has 14.7 GB free (< 15 GB minFreeGb), report storage_dir_missing, not disk_free_critical.
    const res = await runCameraAction('storage-alert', { op: 'check', dryRun: true }, {
      homeDir: home,
      pluginDataDir: pluginDir,
      nowFn: () => nowMs,
      statfsFn: () => ({ bavail: 14.7 * GIB, bsize: 1, blocks: 58 * GIB }),
    });

    assert.equal(res.ok, true);
    assert.equal(res.notify, true);
    assert.deepEqual(
      res.data.storageAlert.health.issues.map((i: { code: string }) => i.code),
      ['storage_dir_missing'],
    );
    const msg = res.message ?? '';
    assert.match(res.title ?? '', /未挂载或不可访问/);
    assert.match(msg, /未挂载/);
    assert.ok(msg.includes(missingStorageDir));
    assert.doesNotMatch(msg, /\/mnt\/data/);
    assert.doesNotMatch(msg, /14\.7 GB/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('formatStorageAlertMessage distinguishes recorder-only outage from disk space shortage and uses actual storageDir', () => {
  const nowMs = Date.UTC(2026, 11, 27, 3, 0, 0);
  const cfg = makeBaseConfig({ storageDir: '/mnt/camera/friday', maxStorageGb: 3193, minFreeGb: 15 });

  // Pure recorder offline with healthy disk
  const recorderOnly = evaluateCameraStorageHealth({
    config: cfg,
    overview: makeBaseOverview({ fsFreeBytes: 3100 * GIB, fsTotalBytes: 3200 * GIB }),
    recorderStatus: null,
    nowMs,
  });
  const recFormatted = formatStorageAlertMessage(recorderOnly, 'alert');
  assert.match(recFormatted.title, /录制服务异常/);
  assert.match(recFormatted.message, /录像服务异常/);
  assert.match(recFormatted.message, /systemctl --user status friday-cam-recorder/);
  assert.doesNotMatch(recFormatted.message, /释放 .* 空间/);
  assert.doesNotMatch(recFormatted.message, /\/mnt\/data/);

  // Real low disk space -> references actual storageDir instead of hardcoded /mnt/data
  const lowDisk = evaluateCameraStorageHealth({
    config: cfg,
    overview: makeBaseOverview({ fsFreeBytes: 15.5 * GIB, fsTotalBytes: 3200 * GIB }),
    recorderStatus: makeHealthyRecorder(nowMs, { storagePaused: true }),
    nowMs,
  });
  const spaceFormatted = formatStorageAlertMessage(lowDisk, 'alert');
  assert.match(spaceFormatted.message, /\/mnt\/camera\/friday/);
  assert.doesNotMatch(spaceFormatted.message, /\/mnt\/data/);
});
