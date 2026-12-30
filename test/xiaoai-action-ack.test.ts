import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { handleAppleVoiceFastpath } from '../plugins/apple-devices/fastpath.mjs';
import { handleMiotVoiceFastpath } from '../plugins/miot/fastpath.mjs';
import { offlineFactory, type AgentFactory } from '../src/agent.js';
import { runAction as runMusicAction, stopAllMusicWatchers } from '../plugins/music/index.mjs';
import { Coordinator } from '../src/coordinator.js';
import { createRouterTools, createRouterTurnScope } from '../src/orchestrator/router-tools.js';
import { resolvePluginDataDir } from '../src/paths.js';
import {
  resolveMcpVoiceActionAckText,
  resolveVoiceActionAckText,
  shouldEmitVoiceActionAck,
} from '../src/xiaoai/action-ack.js';

test('1. action-ack classifies device-control/write vs read-only fast queries and sanitizes custom ack', () => {
  assert.equal(resolveMcpVoiceActionAckText('mcp__tv__power', { state: 'off' }), '好的，开始关闭电视。');
  assert.equal(resolveMcpVoiceActionAckText('mcp__tv__power', { state: 'on' }), '好的，开始打开电视。');
  assert.equal(resolveMcpVoiceActionAckText('mcp__tv__open_app', { app: '影视仓' }), '好的，开始打开电视应用。');
  assert.equal(resolveMcpVoiceActionAckText('mcp__tv__open_app', { listApps: true }), undefined);
  // Fast local TV controls and read-only queries skip pre-ack
  assert.equal(resolveMcpVoiceActionAckText('mcp__tv__volume', { level: 15 }), undefined);
  assert.equal(resolveMcpVoiceActionAckText('mcp__tv__volume', {}), undefined);
  assert.equal(resolveMcpVoiceActionAckText('mcp__tv__media', { command: 'pause' }), undefined);
  assert.equal(resolveMcpVoiceActionAckText('mcp__tv__media', { command: 'status' }), undefined);
  assert.equal(resolveMcpVoiceActionAckText('mcp__tv__display', { backlight: 60 }), undefined);
  assert.equal(resolveMcpVoiceActionAckText('mcp__tv__keys', { keys: ['ok'] }), undefined);
  assert.equal(resolveMcpVoiceActionAckText('mcp__tv__act', { action: 'click', clickText: '全屏' }), undefined);
  assert.equal(resolveMcpVoiceActionAckText('mcp__tv__status', {}), undefined);
  assert.equal(resolveMcpVoiceActionAckText('mcp__tv__ui_tree', {}), undefined);
  assert.equal(resolveVoiceActionAckText('miot', 'set', { power: false }), '好的，开始关闭设备。');
  assert.equal(resolveVoiceActionAckText('netlea', 'power', { power: true }), '好的，开始打开鱼缸灯。');
  assert.equal(resolveVoiceActionAckText('camera', 'snapshot', {}), '好的，马上拍一张看看。');
  assert.equal(resolveVoiceActionAckText('apple-devices', 'play-sound', {}), '好的，马上让设备响铃。');
  assert.equal(resolveVoiceActionAckText('camera', 'presets', { op: 'save', name: '沙发' }), '好的，开始转动摄像头。');

  // Read-only fast queries, start-guidance actions, and music playback controls skip pre-ack
  assert.equal(shouldEmitVoiceActionAck('miot', 'get', { device: '客厅灯' }), false);
  assert.equal(shouldEmitVoiceActionAck('miot', 'devices', {}), false);
  assert.equal(shouldEmitVoiceActionAck('apple-devices', 'devices', {}), false);
  assert.equal(shouldEmitVoiceActionAck('ninebot', 'status', {}), false);
  assert.equal(shouldEmitVoiceActionAck('camera', 'presets', { op: 'list' }), false);
  assert.equal(shouldEmitVoiceActionAck('system-pulse', 'telemetry', {}), false);
  assert.equal(shouldEmitVoiceActionAck('health-scale', 'measure-start', {}), false);
  assert.equal(shouldEmitVoiceActionAck('laifen', 'monitor-start', {}), false);
  assert.equal(shouldEmitVoiceActionAck('music', 'next', {}), false);
  assert.equal(resolveVoiceActionAckText('music', 'play', {}, '好的，开始播放音乐。'), undefined);
  assert.equal(shouldEmitVoiceActionAck('miot', 'say', { text: '测试' }), false);
  assert.equal(resolveVoiceActionAckText('miot', 'get', {}, '好的，查询中'), undefined);

  // Custom ack is sanitized and used for eligible actions
  assert.equal(
    resolveVoiceActionAckText('miot', 'set', { power: false }, '**好的**，开始关闭客厅灯 [[END]]'),
    '好的，开始关闭客厅灯。',
  );
});

test('2. voice fastpaths emit pre-action ack before awaiting slow control actions and skip ack on read-only queries', async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'friday-fastpath-ack-'));
  try {
    // 2a. miot fastpath emits ack on control ("打开客厅灯"), skips ack on query ("客厅灯开着吗")
    const miotDataDir = resolvePluginDataDir(home, 'miot');
    const miotDevices = [{ did: 'd1', name: '客厅灯', room: '客厅', category: 'light', online: true, isOn: true }];
    const miotControlTimeline: string[] = [];
    const miotOnRes = await handleMiotVoiceFastpath(
      { text: '打开客厅灯', channelId: 'xiaoai-1', platform: 'xiaoai' },
      {
        homeDir: home,
        dataDir: miotDataDir,
        devices: miotDevices,
        emitAck: (text: string) => miotControlTimeline.push(`ack:${text}`),
      },
      async (action: string) => {
        miotControlTimeline.push(`run:${action}`);
        await delay(20);
        return { ok: true, message: '已打开客厅灯。', data: { ok: true } };
      },
    );
    assert.equal(miotOnRes.handled, true);
    assert.deepEqual(miotControlTimeline, ['ack:好的，开始打开客厅灯。', 'run:set']);

    const miotQueryAcks: string[] = [];
    const miotQueryRes = await handleMiotVoiceFastpath(
      { text: '客厅灯开着吗', channelId: 'xiaoai-1', platform: 'xiaoai' },
      {
        homeDir: home,
        dataDir: miotDataDir,
        devices: miotDevices,
        emitAck: (text: string) => miotQueryAcks.push(text),
      },
      async () => ({ ok: true, message: '开着', data: { devices: miotDevices } }),
    );
    assert.equal(miotQueryRes.handled, true);
    assert.deepEqual(miotQueryAcks, []);

    // 2c. apple-devices fastpath emits ack on play_sound, skips ack on battery_all
    const appleTimeline: string[] = [];
    const appleSoundRes = await handleAppleVoiceFastpath(
      { text: '让我的 iPhone 响铃', channelId: 'xiaoai-1', platform: 'xiaoai' },
      {
        homeDir: home,
        dataDir: resolvePluginDataDir(home, 'apple-devices'),
        emitAck: (text: string) => appleTimeline.push(`ack:${text}`),
      },
      async (action: string) => {
        appleTimeline.push(`run:${action}`);
        return { ok: true, data: { device: { name: 'iPhone' } } };
      },
    );
    assert.equal(appleSoundRes.handled, true);
    assert.equal(appleTimeline[0], 'ack:好的，开始让手机响铃。');
    assert.equal(appleTimeline[1], 'run:play-sound');

    const appleBatAcks: string[] = [];
    const appleBatRes = await handleAppleVoiceFastpath(
      { text: '查一下苹果设备电量', channelId: 'xiaoai-1', platform: 'xiaoai' },
      {
        homeDir: home,
        dataDir: resolvePluginDataDir(home, 'apple-devices'),
        emitAck: (text: string) => appleBatAcks.push(text),
      },
      async () => ({ ok: true, data: { devices: [{ name: 'iPhone', batteryLevel: 0.85 }] } }),
    );
    assert.equal(appleBatRes.handled, true);
    assert.deepEqual(appleBatAcks, []);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('3. XiaoaiChannelAdapter serializes pre-action ack before final TTS, suppresses during Live call, and isolates non-xiaoai channels', async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'friday-xiaoai-ack-serial-'));
  const coordinator = new Coordinator(home, offlineFactory(5), { skipExecutor: true });
  try {
    await coordinator.ready();
    const speechEvents: string[] = [];
    coordinator.im.xiaoaiDeps = {
      sshRunner: async (_target, cmd) => {
        if (cmd.includes('text_to_speech')) {
          const m = /text_to_speech '(\{[^']+\})'/.exec(cmd);
          const text = m ? String((JSON.parse(m[1]!) as { text?: string }).text ?? '') : '';
          speechEvents.push(`start:${text}`);
          if (text.includes('开始关闭电视')) {
            await delay(80);
          }
          speechEvents.push(`end:${text}`);
          return { stdout: '{"code":0}', stderr: '', code: 0 };
        }
        return { stdout: '{"state":0}', stderr: '', code: 0 };
      },
    };
    coordinator.im.saveChannel({
      id: 'xiaoai-lx06',
      platform: 'xiaoai',
      name: '客厅小爱',
      apiBase: 'ssh://lx06=root@192.0.2.102?prefix=星期五',
      defaultTarget: 'lx06',
      enabled: true,
    });
    coordinator.im.saveChannel({
      id: 'wx-1',
      platform: 'wechat',
      name: '微信',
      botToken: 'tok-wx',
      defaultTarget: 'wx-user',
      enabled: true,
    });

    // Non-xiaoai origins are strictly ignored
    assert.equal(coordinator.im.emitXiaoaiActionAck(undefined, '好的，开始处理。'), false);
    assert.equal(
      coordinator.im.emitXiaoaiActionAck({ channel: 'wechat', channelId: 'wx-1', senderId: 'wx-user' }, '好的，开始处理。'),
      false,
    );
    assert.equal(
      coordinator.im.emitXiaoaiActionAck({ channel: 'local' }, '好的，开始处理。'),
      false,
    );

    // Emit pre-action ack (non-blocking) and immediately send final speech: final speech must wait for ack end
    const emitted = coordinator.im.emitXiaoaiActionAck(
      { channel: 'xiaoai', channelId: 'xiaoai-lx06', conversationId: 'lx06', senderId: 'lx06' },
      '好的，开始关闭电视。',
    );
    assert.equal(emitted, true);
    await coordinator.im.sendToChannel('xiaoai-lx06', '电视已经关机。', { target: 'lx06' });
    assert.deepEqual(speechEvents, [
      'start:好的开始关闭电视。',
      'end:好的开始关闭电视。',
      'start:电视已经关机。',
      'end:电视已经关机。',
    ]);

    // When an active Live call exists on the speaker, SSH pre-ack is suppressed
    const adapter = (coordinator.im as unknown as {
      xiaoaiAdapter: {
        activeLiveCalls: Map<string, unknown>;
        enqueueActionAck: (ch: string, tgt: string | undefined, text: string) => boolean;
      };
    }).xiaoaiAdapter;
    adapter.activeLiveCalls.set('xiaoai-lx06:lx06', { close() {} });
    assert.equal(adapter.enqueueActionAck('xiaoai-lx06', 'lx06', '好的，开始处理。'), false);
    adapter.activeLiveCalls.clear();
  } finally {
    await coordinator.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('4. Router run_plugin emits pre-action ack once per xiaoai turn for control actions and skips read-only/non-xiaoai', async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'friday-router-ack-'));
  const pluginDir = join(home, 'plugins', 'mock-tv');
  await mkdir(pluginDir, { recursive: true });
  await writeFile(join(pluginDir, 'plugin.json'), JSON.stringify({
    name: 'mock-tv',
    title: 'Mock TV',
    entry: 'index.mjs',
    runtime: 'in-process',
    actions: ['power', 'status'],
  }));
  await writeFile(join(pluginDir, 'index.mjs'), `
    export async function runAction(action, args) {
      await new Promise(r => setTimeout(r, 25));
      return { ok: true, notify: true, title: 'TV', message: action === 'power' ? '电视已经关机' : '运行中', data: args };
    }
  `);

  const coordinator = new Coordinator(home, offlineFactory(5), { skipExecutor: true });
  try {
    await coordinator.ready();
    const emitted: Array<{ channel: string; text: string }> = [];
    const makeScope = (channel: 'xiaoai' | 'wechat' | 'local') => {
      const origin = channel === 'local'
        ? ({ channel: 'local' } as const)
        : ({ channel, channelId: `${channel}-1`, conversationId: 'target-1', senderId: 'target-1' } as const);
      const msg = coordinator.store.conversation.create({
        id: `msg-${channel}`,
        role: 'user',
        text: '关闭电视',
        status: 'processing',
        mode: 'offline',
        paths: [],
        origin,
      });
      return createRouterTurnScope({
        chatContext: {
          message: msg,
          controller: new AbortController(),
          revisions: new Map(),
          firstAt: Date.now(),
          coalesceUntil: 0,
          mergeVersion: 0,
        },
      });
    };

    let activeScope = makeScope('xiaoai');
    const tools = createRouterTools(
      {
        home,
        store: coordinator.store,
        im: coordinator.im,
        isClosing: () => false,
        getTurn: () => activeScope,
        hasInboundHold: () => false,
        runs: new Map(),
        reportAutoDispatches: new (await import('../src/orchestrator/chat-coalescer.js')).BoundedCounterMap(),
        concurrentTasksInCwd: () => [],
        newChatWork: async () => { throw new Error('unused'); },
        followup: () => { throw new Error('unused'); },
        stop: () => { throw new Error('unused'); },
        resume: () => { throw new Error('unused'); },
        addTimer: () => { throw new Error('unused'); },
        toggleTimer: () => { throw new Error('unused'); },
        removeTimer: () => false,
        resolveChannelOrigin: () => undefined,
        emitVoiceActionAck: (origin, ackText) => {
          emitted.push({ channel: origin?.channel ?? 'none', text: ackText });
          return true;
        },
      },
      (mId, cId, kind) => `${mId}:${cId ?? 'x'}:${kind}`,
    );
    const runPluginTool = tools.find(t => t.name === 'run_plugin')!;

    // Read-only status on xiaoai does NOT emit ack
    await runPluginTool.execute(JSON.stringify({ action: 'run', plugin: 'mock-tv', pluginAction: 'status', ack: '查询中' }), 'c1');
    assert.equal(emitted.length, 0);

    // Control action on xiaoai emits ack BEFORE plugin finishes, and dedups subsequent calls in the same turn
    const res1 = JSON.parse(await runPluginTool.execute(
      JSON.stringify({ action: 'run', plugin: 'mock-tv', pluginAction: 'power', args: { state: 'off' }, ack: '好的，开始关闭电视。' }),
      'c2',
    )) as { ok: boolean; message: string };
    assert.equal(res1.ok, true);
    assert.equal(res1.message, '电视已经关机');
    assert.deepEqual(emitted, [{ channel: 'xiaoai', text: '好的，开始关闭电视。' }]);

    await runPluginTool.execute(
      JSON.stringify({ action: 'run', plugin: 'mock-tv', pluginAction: 'power', args: { state: 'on' }, ack: '第二次不应重复' }),
      'c3',
    );
    assert.equal(emitted.length, 1);

    // WeChat and local turns do NOT emit voice ack
    activeScope = makeScope('wechat');
    await runPluginTool.execute(
      JSON.stringify({ action: 'run', plugin: 'mock-tv', pluginAction: 'power', args: { state: 'off' }, ack: '好的，开始关闭电视。' }),
      'c4',
    );
    activeScope = makeScope('local');
    await runPluginTool.execute(
      JSON.stringify({ action: 'run', plugin: 'mock-tv', pluginAction: 'power', args: { state: 'off' }, ack: '好的，开始关闭电视。' }),
      'c5',
    );
    assert.equal(emitted.length, 1);
  } finally {
    await coordinator.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('XiaoAI Router playback keeps success in history without TTS and still speaks a failure', async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'friday-music-speech-'));
  const originalPath = process.env.PATH ?? '';
  const bin = join(home, 'bin');
  const musicDir = join(home, 'tracks');
  const refusal = join(home, 'reject-play');
  const factory: AgentFactory = {
    mode: 'real',
    nativeTools: true,
    async create(role, id, tools) {
      if (role !== 'router') return offlineFactory().create(role, id, tools);
      return {
        close() {},
        async prompt() {
          const output = await tools.find(t => t.name === 'run_plugin')!.execute(JSON.stringify({
            action: 'run', plugin: 'music', pluginAction: 'play', ack: '好的，开始播放音乐。',
          }));
          const result = JSON.parse(output) as { ok: boolean };
          return result.ok ? '音乐已经开始。[[END]]' : '音乐没能开始。[[END]]';
        },
      };
    },
  };
  const coordinator = new Coordinator(home, factory, { skipExecutor: true });
  try {
    await coordinator.ready();
    await mkdir(bin);
    await mkdir(musicDir);
    await writeFile(join(musicDir, '测试.mp3'), 'ID3mock');
    await writeFile(join(bin, 'ssh'), `#!/bin/sh
case "$*" in
  *player_get_play_status*) echo '{"code":0,"info":{"status":1,"volume":41}}' ;;
  *player_play_url*) if [ -f '${refusal}' ]; then echo '{"code":7}'; else echo '{"code":0}'; fi ;;
  *) echo '{"code":0}' ;;
esac
`, { mode: 0o700 });
    process.env.PATH = `${bin}:${originalPath}`;
    await runMusicAction('config', { musicDir, speakerSsh: 'lx06=root@192.0.2.102' }, { homeDir: home });

    const spoken: string[] = [];
    coordinator.im.xiaoaiDeps = {
      sshRunner: async (_target, cmd) => {
        if (cmd.includes('text_to_speech')) spoken.push(cmd);
        return { stdout: '{"code":0}', stderr: '', code: 0 };
      },
    };
    coordinator.im.saveChannel({
      id: 'xiaoai-lx06', platform: 'xiaoai', name: '测试小爱',
      apiBase: 'ssh://lx06=root@192.0.2.102', defaultTarget: 'lx06', enabled: true,
    });
    coordinator.im.start();
    const send = (id: string) => coordinator.im.ingestMessage({
      channelId: 'xiaoai-lx06', externalId: id, senderId: 'lx06', target: 'lx06',
      text: '播放音乐。', explicitWake: false,
    });
    const until = async (check: () => boolean) => {
      for (let i = 0; i < 250; i++) {
        if (check()) return;
        await delay(20);
      }
      assert.fail('timed out waiting for XiaoAI reply');
    };
    const reply = (text: string) => coordinator.store.conversation.history().items.find(
      msg => msg.role === 'assistant' && msg.status === 'completed' && msg.text.includes(text),
    );

    assert.equal((await send('music-ok')).action, 'routed_to_chat');
    await until(() => Boolean(reply('音乐已经开始')));
    assert.equal(reply('音乐已经开始')?.suppressXiaoaiSpeech, true);

    await writeFile(refusal, '1');
    assert.equal((await send('music-refused')).action, 'routed_to_chat');
    await until(() => spoken.some(cmd => cmd.includes('音乐没能开始')));
    assert.equal(reply('音乐没能开始')?.suppressXiaoaiSpeech, undefined);
    assert.equal(spoken.length, 1, 'neither the successful reply nor either pre-ack should be spoken');
  } finally {
    stopAllMusicWatchers();
    await coordinator.close();
    process.env.PATH = originalPath;
    await rm(home, { recursive: true, force: true });
  }
});
