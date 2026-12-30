import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { buildAgentSystemPrompts, realFactory } from '../src/agent.js';
import { classifyMcpToolCs80Scene } from '../src/cs80-scene.js';
import { resolveMcpVoiceActionAckText } from '../src/xiaoai/action-ack.js';
import {
  buildMcpStatusView,
  createFridayMcpSessionBundle,
  isBuiltinTvMcpConfigured,
  listEnabledMcpServerNames,
  loadFridayMcpConfig,
  MEMBER_ALLOWED_MCP_SERVERS,
} from '../src/mcp.js';
import {
  buildRouterSkillsPrompt,
  buildSkillsStatusView,
  discoverSkills,
  MEMBER_ALLOWED_SKILLS,
  readSkillFile,
  readSkillView,
} from '../src/skills.js';
import {
  encodeXiaomiIrFrame,
  executeTvTool,
  handleJsonRpcMessage,
  normalizeTvKey,
  parseKeySequence,
  pickBestFocusedNode,
  TOOL_DEFINITIONS,
} from '../mcp/tv-server.mjs';

async function withTmpHome<T>(prefix: string, fn: (home: string) => Promise<T>): Promise<T> {
  const home = await mkdtemp(join(await realpath(tmpdir()), prefix));
  try {
    return await fn(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

test('1. Skills discovery, user override, member allowlist, prompt summary, and sandboxed readSkillFile', async () => {
  await withTmpHome('friday-skills-', async home => {
    // Built-in skills (tv-control, camera-control, miot-home) are discovered automatically
    const base = discoverSkills(home);
    assert.ok(base.skills.some(s => s.name === 'tv-control'), 'built-in tv-control skill must be discovered');
    assert.ok(base.skills.some(s => s.name === 'camera-control'), 'built-in camera-control skill must be discovered');
    assert.ok(base.skills.some(s => s.name === 'miot-home'), 'built-in miot-home skill must be discovered');

    const promptSummary = buildRouterSkillsPrompt(home);
    assert.match(promptSummary, /tv-control:/);
    assert.match(promptSummary, /camera-control:/);
    assert.match(promptSummary, /miot-home:/);
    assert.ok(promptSummary.length <= 1_600);

    // Full Router prompt includes skill summaries and stays within prompt diet
    const routerPrompt = buildAgentSystemPrompts({ home, role: 'router', native: false }).systemPrompt;
    assert.match(routerPrompt, /read_skill/);
    assert.match(routerPrompt, /tv-control/);
    assert.match(routerPrompt, /camera-control/);
    assert.match(routerPrompt, /miot-home/);

    // Read built-in SKILL.md files
    const tvSkill = readSkillFile(home, 'tv-control');
    assert.equal(tvSkill.name, 'tv-control');
    assert.equal(tvSkill.relativePath, 'SKILL.md');
    assert.match(tvSkill.content, /mcp__tv__volume/);
    assert.match(tvSkill.content, /mcp__tv__power/);
    assert.match(tvSkill.content, /previewPlayerBlock/);
    assert.match(tvSkill.content, /\["back", "back"\]/);
    assert.match(tvSkill.content, /search_memory/);

    const camSkill = readSkillFile(home, 'camera-control');
    assert.match(camSkill.content, /presets/);
    assert.match(camSkill.content, /privacy/);

    const miotSkill = readSkillFile(home, 'miot-home');
    assert.match(miotSkill.content, /protectedDevices/);
    assert.match(miotSkill.content, /create-schedule/);

    // User skill overrides built-in skill of same name and adds private skills
    const privateDir = join(home, 'skills', 'owner-secret');
    await mkdir(privateDir, { recursive: true });
    await writeFile(join(privateDir, 'SKILL.md'), '---\nname: owner-secret\ndescription: Owner private routine\n---\n# Secret\n');
    await writeFile(join(privateDir, 'notes.md'), 'extra note');

    const overrideDir = join(home, 'skills', 'tv-control');
    await mkdir(overrideDir, { recursive: true });
    await writeFile(join(overrideDir, 'SKILL.md'), '---\nname: tv-control\ndescription: Custom TV override\n---\n# Custom Override\n');

    const merged = discoverSkills(home);
    assert.equal(merged.skills.find(s => s.name === 'tv-control')?.description, 'Custom TV override');
    assert.ok(merged.skills.some(s => s.name === 'owner-secret'));

    // Member allowlist exposes only household-safe skills (miot-home + tv-control; hides camera-control & owner-secret)
    const memberSkills = discoverSkills(home, { allowedSkills: MEMBER_ALLOWED_SKILLS });
    assert.deepEqual(memberSkills.skills.map(s => s.name), ['miot-home', 'tv-control']);
    assert.throws(() => readSkillFile(home, 'owner-secret', undefined, { allowedSkills: MEMBER_ALLOWED_SKILLS }), /Unknown skill/);
    assert.throws(() => readSkillFile(home, 'camera-control', undefined, { allowedSkills: MEMBER_ALLOWED_SKILLS }), /Unknown skill/);

    // UI status & read views redact host filesystem paths
    const statusView = buildSkillsStatusView(home);
    const statusJson = JSON.stringify(statusView);
    assert.equal(statusJson.includes(home), false, 'status view must not leak home directory path');
    const tvStatus = statusView.skills.find(s => s.name === 'tv-control');
    assert.equal(tvStatus?.source, 'user');
    assert.equal(tvStatus?.memberAllowed, true);
    const camStatus = statusView.skills.find(s => s.name === 'camera-control');
    assert.equal(camStatus?.source, 'builtin');
    assert.equal(camStatus?.memberAllowed, false);

    const readView = readSkillView(home, 'camera-control');
    assert.equal('filePath' in (readView as unknown as Record<string, unknown>), false);
    assert.equal('baseDir' in (readView as unknown as Record<string, unknown>), false);

    // Supporting file inside skill dir is readable; traversal & symlink escape are blocked
    const subFile = readSkillFile(home, 'owner-secret', 'notes.md');
    assert.equal(subFile.content, 'extra note');
    assert.throws(() => readSkillFile(home, 'owner-secret', '../tv-control/SKILL.md'), /escapes/);
    assert.throws(() => readSkillFile(home, 'owner-secret', '/etc/passwd'), /relative path/);

    const outside = join(home, 'outside.txt');
    await writeFile(outside, 'secret-outside');
    await symlink(outside, join(privateDir, 'escape.md'));
    assert.throws(() => readSkillFile(home, 'owner-secret', 'escape.md'), /symlink escapes/);
  });
});

test('2. MCP config loader: conditional built-in tv activation, mcp.json overrides, deferred tool_search, and member allowlist', async () => {
  await withTmpHome('friday-mcp-cfg-', async home => {
    const savedEnvHost = process.env.FRIDAY_TV_HOST;
    delete process.env.FRIDAY_TV_HOST;
    try {
      // Fresh home without mcp.json or mcp/tv/config.json spawns zero MCP servers
      assert.equal(isBuiltinTvMcpConfigured(home), false);
      assert.deepEqual(listEnabledMcpServerNames(home), []);
      assert.equal(createFridayMcpSessionBundle(home), undefined);

      // Adding <home>/mcp/tv/config.json auto-enables built-in tv MCP server (exposure=direct)
      await mkdir(join(home, 'mcp', 'tv'), { recursive: true });
      await writeFile(join(home, 'mcp', 'tv', 'config.json'), JSON.stringify({ tvHost: '192.0.2.182', tvToken: 'tok123' }));
      assert.equal(isBuiltinTvMcpConfigured(home), true);
      assert.deepEqual(listEnabledMcpServerNames(home), ['tv']);

      const bundle = createFridayMcpSessionBundle(home);
      assert.ok(bundle);
      assert.deepEqual(bundle.serverNames, ['tv']);
      assert.deepEqual(bundle.allowedToolPatterns, ['mcp__tv__*']);
      assert.equal(bundle.usesToolSearch, false);

      // User mcp.json can add a deferred server and override built-in tv server
      await writeFile(join(home, 'mcp.json'), JSON.stringify({
        mcpServers: {
          tv: { enabled: false },
          notes: { command: 'node', args: ['-e', ''], exposure: 'deferred', description: 'Private notes MCP' },
        },
      }));
      const loaded = loadFridayMcpConfig(home);
      assert.equal(loaded.servers.find(s => s.name === 'tv')?.config.enabled, false);
      assert.equal(loaded.servers.find(s => s.name === 'notes')?.config.exposure, 'deferred');

      const deferredBundle = createFridayMcpSessionBundle(home);
      assert.ok(deferredBundle);
      assert.deepEqual(deferredBundle.serverNames, ['notes']);
      assert.equal(deferredBundle.usesToolSearch, true);
      assert.deepEqual(deferredBundle.allowedToolPatterns, ['mcp__notes__*', 'tool_search']);

      // Member allowlist excludes private "notes" MCP server
      assert.equal(createFridayMcpSessionBundle(home, { allowedServers: MEMBER_ALLOWED_MCP_SERVERS }), undefined);
    } finally {
      if (savedEnvHost !== undefined) process.env.FRIDAY_TV_HOST = savedEnvHost;
    }
  });
});

test('2b. buildMcpStatusView redacts secrets/query strings and live stdio probe discovers built-in TV MCP tools', async () => {
  await withTmpHome('friday-mcp-status-', async home => {
    await mkdir(join(home, 'mcp', 'tv'), { recursive: true });
    await writeFile(join(home, 'mcp', 'tv', 'config.json'), JSON.stringify({
      tvHost: '192.0.2.182',
      tvToken: 'TOP_SECRET_TV_TOKEN_123456',
    }));
    await writeFile(join(home, 'mcp.json'), JSON.stringify({
      mcpServers: {
        remote_docs: {
          url: 'https://user:pass@docs.example.com/mcp?api_key=SECRET_QUERY_KEY',
          headers: { Authorization: 'Bearer SECRET_HEADER_TOKEN' },
          exposure: 'deferred',
          description: 'Docs server',
        },
      },
    }));

    const view = await buildMcpStatusView(home, { probe: true });
    const serialized = JSON.stringify(view);
    assert.equal(serialized.includes('TOP_SECRET_TV_TOKEN_123456'), false);
    assert.equal(serialized.includes('SECRET_QUERY_KEY'), false);
    assert.equal(serialized.includes('SECRET_HEADER_TOKEN'), false);
    assert.equal(serialized.includes('user:pass'), false);
    assert.equal(serialized.includes(home), false);

    const remote = view.servers.find(s => s.name === 'remote_docs');
    assert.equal(remote?.targetHint, 'https://docs.example.com/mcp');
    assert.equal(remote?.exposure, 'deferred');

    const tv = view.servers.find(s => s.name === 'tv');
    assert.equal(tv?.scope, 'builtin');
    assert.equal(tv?.targetHint, 'builtin: tv-server.mjs');
    assert.equal(tv?.memberAllowed, true);
    assert.equal(tv?.probe?.ok, true, `expected TV MCP probe ok, got error: ${tv?.probe?.error}`);
    assert.equal(tv?.probe?.toolCount, TOOL_DEFINITIONS.length);
    assert.ok(tv?.probe?.tools?.includes('status'));
    assert.ok(tv?.probe?.tools?.includes('volume'));
  });
});

function firstText(res: { content: Array<{ type: string; text?: string }> }): string {
  const first = res.content[0];
  assert.ok(first && typeof first.text === 'string', 'expected text content block');
  return first.text;
}

test('3. TV MCP server tools & JSON-RPC 2.0 handlers: status, idempotent power+IR, volume, media, open_app, keys, ui_tree, act, screenshot', async () => {
  // Key alias + sequence + Xiaomi 20-bit 4-PPM IR encoding checks
  assert.equal(normalizeTvKey('确认'), 'ok');
  assert.equal(normalizeTvKey('下键'), 'down');
  assert.equal(normalizeTvKey('菜单'), 'menu');
  const seq = parseKeySequence(['下*2', '确认']);
  assert.deepEqual(seq.steps, [{ key: 'down', count: 2 }, { key: 'ok', count: 1 }]);
  const irPower = encodeXiaomiIrFrame(0x3c, 0xcc, 4);
  assert.equal(irPower.hex20, '0x3CCCF');
  assert.equal(irPower.frames, 4);
  assert.ok(irPower.code.startsWith('1000,570,'));

  // JSON-RPC handshake & tools/list
  const initRes = await handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
  }) as { result?: { protocolVersion?: string; serverInfo?: { name?: string } } } | null;
  assert.equal(initRes?.result?.protocolVersion, '2025-03-26');
  assert.equal(initRes?.result?.serverInfo?.name, 'friday-tv-mcp');
  assert.equal(await handleJsonRpcMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);

  const listRes = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) as {
    result?: { tools?: unknown[] };
  } | null;
  assert.equal(listRes?.result?.tools?.length, TOOL_DEFINITIONS.length);

  // Mock HTTP TV Agent v3 + mock LX06 IR SSH
  const requests: Array<{ path: string; method: string; body?: Record<string, unknown>; token?: string }> = [];
  const sshCommands: string[] = [];
  let awake = true;
  let screenOff = false;
  let tvServiceReady = true;
  let helperReady = true;
  const mockConfig = {
    homeDir: '/tmp/unused',
    configPath: '/tmp/unused/config.json',
    tvHost: '192.0.2.182',
    tvToken: 'SUPER_SECRET_TV_TOKEN_DO_NOT_LEAK',
    agentPort: 8989,
    irSshTarget: 'root@192.0.2.104',
    adbTarget: '',
    appAliases: {
      'com.huawei.himovceie': ['tvbox', '影视仓'],
      'com.bili.tv.bili_tv_app': ['bili', 'b站'],
    },
  };
  const deps = {
    config: mockConfig,
    sleepFn: async () => {},
    powerVerifyDelayMs: 0,
    sshExec: async (_target: string, cmd: string) => {
      sshCommands.push(cmd);
      if (cmd.includes('ir_agent play')) awake = !awake;
      return { stdout: '{"code":0}', stderr: '' };
    },
    fetchFn: async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      const token = (init?.headers as Record<string, string>)?.['X-TV-Token'];
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ path: `${u.pathname}${u.search}`, method: init?.method ?? 'GET', body, token });

      if (u.pathname === '/status') {
        return new Response(JSON.stringify({
          ok: true,
          version: '3.0.0',
          awake,
          screenOff,
          a11yBound: true,
          imeBridgeReady: true,
          adbEnabled: true,
          adbPortOpen: true,
          tvServiceReady,
          systemControlReady: true,
          helperReady,
          uinputReady: helperReady,
          backlight: 100,
          pictureMode: 'standard',
          inputSource: 'android',
          audioOutput: 'speaker',
          packageName: 'com.huawei.himovceie',
          focusedText: '历史',
          volume: 15,
          maxVolume: 100,
          volumePercent: 15,
          muted: false,
          audioActive: true,
          playbackState: 'playing',
          isPlaying: true,
          apps: [{ packageName: 'com.huawei.himovceie', label: '影视仓' }],
        }), { status: 200 });
      }
      if (u.pathname === '/display') {
        return new Response(JSON.stringify({
          ok: true,
          version: '3.0.0',
          tvServiceReady,
          systemControlReady: true,
          screenOff,
          backlight: 100,
          pictureMode: 'standard',
          inputSource: 'android',
          audioOutput: 'speaker',
          helperReady,
          uinputReady: helperReady,
        }), { status: 200 });
      }
      if (u.pathname === '/media') {
        return new Response(JSON.stringify({ ok: true, volume: 15, maxVolume: 100, volumePercent: 15, muted: false, isPlaying: true }), { status: 200 });
      }
      if (u.pathname === '/tree') {
        return new Response(JSON.stringify({
          ok: true,
          awake: true,
          a11yBound: true,
          packageName: 'com.huawei.himovceie',
          nodes: [
            { id: 'n1', text: '历史记录', clickable: true, focused: true, bounds: { left: 10, top: 20, right: 110, bottom: 80 } },
            { id: 'n2', text: '搜索', editable: true },
          ],
        }), { status: 200 });
      }
      if (u.pathname === '/screenshot') {
        return new Response(JSON.stringify({ ok: true, source: 'helper_screencap', width: 960, height: 540, mimeType: 'image/jpeg', base64: 'RkFLRV9KUEVH' }), { status: 200 });
      }
      if (u.pathname === '/act') {
        if (body?.action === 'sleep') {
          awake = false;
          return new Response(JSON.stringify({ ok: true, action: 'sleep', via: 'tvservice_5600' }), { status: 200 });
        }
        if (body?.action === 'wake') {
          awake = true;
          screenOff = false;
          return new Response(JSON.stringify({ ok: true, action: 'wake' }), { status: 200 });
        }
        if (body?.action === 'display') {
          if (typeof body.screenOff === 'boolean') screenOff = body.screenOff;
          return new Response(JSON.stringify({ ok: true, action: 'display', ...body }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true, action: body?.action, via: helperReady ? 'helper_uinput' : 'a11y_global', changed: true, packageName: 'com.huawei.himovceie' }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: false, error: 'not found' }), { status: 404 });
    },
  };

  // status never leaks token
  const stRes = await executeTvTool('status', {}, deps);
  assert.ok(!stRes.isError);
  const stText = firstText(stRes);
  assert.ok(!stText.includes('SUPER_SECRET_TV_TOKEN_DO_NOT_LEAK'));
  const stJson = JSON.parse(stText);
  assert.equal(stJson.online, true);
  assert.equal(stJson.isPlaying, true);
  assert.equal(stJson.helperReady, true);
  assert.equal(stJson.backlight, 100);
  assert.equal(requests[0]?.token, 'SUPER_SECRET_TV_TOKEN_DO_NOT_LEAK');

  // power("on") when already awake is idempotent noop (0 IR frames sent!)
  const pwrOnNoop = await executeTvTool('power', { state: 'on' }, deps);
  assert.equal(JSON.parse(firstText(pwrOnNoop)).noop, true);
  assert.equal(sshCommands.length, 0);

  // power("off") prefers native TvService STR sleep (0 IR frames sent!)
  const pwrOffNative = await executeTvTool('power', { state: 'off' }, deps);
  const pwrOffNativeJson = JSON.parse(firstText(pwrOffNative));
  assert.equal(pwrOffNativeJson.ok, true);
  assert.equal(pwrOffNativeJson.via, 'tvservice_5600');
  assert.equal(pwrOffNativeJson.afterAwake, false);
  assert.equal(sshCommands.length, 0);

  // power("off") falls back to LX06 IR when tvServiceReady is false
  awake = true;
  tvServiceReady = false;
  const pwrOffIr = await executeTvTool('power', { state: 'off' }, deps);
  const pwrOffIrJson = JSON.parse(firstText(pwrOffIr));
  assert.equal(pwrOffIrJson.ok, true);
  assert.equal(pwrOffIrJson.via, 'lx06_ir');
  assert.equal(pwrOffIrJson.afterAwake, false);
  assert.equal(sshCommands.length, 1);
  assert.match(sshCommands[0] ?? '', /ubus -t 3 call ir_agent play/);
  awake = true;
  tvServiceReady = true;

  // display: read state, enable screenOff audio-only mode, wake back via power("on") without IR, and adjust backlight/pictureMode/inputSource
  const dispRead = await executeTvTool('display', {}, deps);
  assert.equal(JSON.parse(firstText(dispRead)).backlight, 100);
  await executeTvTool('display', { screenOff: true }, deps);
  assert.equal(screenOff, true);
  const wakeFromScreenOff = await executeTvTool('power', { state: 'on' }, deps);
  assert.equal(JSON.parse(firstText(wakeFromScreenOff)).via, 'tvservice_4301_wake');
  assert.equal(sshCommands.length, 1);
  await executeTvTool('display', { backlight: 65, pictureMode: 'movie', eyeProtection: true, inputSource: 'hdmi1', audioOutput: 'arc' }, deps);
  assert.deepEqual(requests.at(-1)?.body, {
    action: 'display',
    backlight: 65,
    pictureMode: 'movie',
    eyeProtection: true,
    inputSource: 'hdmi1',
    audioOutput: 'arc',
  });

  // volume set & media seek
  await executeTvTool('volume', { level: 20 }, deps);
  assert.deepEqual(requests.at(-1)?.body, { action: 'set_volume', showUi: true, level: 20 });
  await executeTvTool('media', { command: 'seek', positionSec: 95.5 }, deps);
  assert.deepEqual(requests.at(-1)?.body, { action: 'media', op: 'seek', positionMs: 95500 });

  // open_app resolves Chinese alias -> packageName and forwards restart flag
  const appRes = await executeTvTool('open_app', { app: '影视仓', restart: true }, deps);
  assert.equal(JSON.parse(firstText(appRes)).resolvedPackage, 'com.huawei.himovceie');
  assert.equal(requests.at(-1)?.body?.action, 'launch_app');
  assert.equal(requests.at(-1)?.body?.restart, true);

  // keys routes native sequence, longPress, and menu to :8989 when helperReady=true (0 extra IR calls)
  await executeTvTool('keys', { keys: ['下*2', '确认'] }, deps);
  assert.equal(requests.at(-1)?.body?.action, 'sequence');
  assert.deepEqual(requests.at(-1)?.body?.keys, [{ key: 'down', count: 2 }, { key: 'ok', count: 1 }]);

  const longPressRes = await executeTvTool('keys', { keys: ['long_ok'] }, deps);
  assert.equal(JSON.parse(firstText(longPressRes)).via, 'helper_uinput');
  assert.equal(requests.at(-1)?.body?.longPress, true);

  const menuNativeRes = await executeTvTool('keys', { keys: ['menu'] }, deps);
  assert.equal(JSON.parse(firstText(menuNativeRes)).via, 'helper_uinput');
  assert.equal(sshCommands.length, 1);

  // When helperReady=false, menu automatically falls back to LX06 IR
  helperReady = false;
  const menuIrRes = await executeTvTool('keys', { keys: ['menu'] }, deps);
  assert.equal(JSON.parse(firstText(menuIrRes)).steps[0].via, 'lx06_ir');
  assert.equal(sshCommands.length, 2);
  helperReady = true;

  // act force_stop resolves app alias -> package
  await executeTvTool('act', { action: 'force_stop', app: '影视仓' }, deps);
  assert.equal(requests.at(-1)?.body?.action, 'force_stop');
  assert.equal(requests.at(-1)?.body?.package, 'com.huawei.himovceie');

  // act clickText finds node in /tree and posts click with node id
  await executeTvTool('act', { action: 'click', clickText: '历史记录' }, deps);
  assert.equal(requests.at(-1)?.body?.action, 'click');
  assert.equal(requests.at(-1)?.body?.id, 'n1');

  // act set_text enables IME bridge
  await executeTvTool('act', { action: 'set_text', id: 'n2', text: '觉醒年代', submit: true }, deps);
  assert.equal(requests.at(-1)?.body?.action, 'set_text');
  assert.equal(requests.at(-1)?.body?.useIme, true);
  assert.equal(requests.at(-1)?.body?.text, '觉醒年代');

  // screenshot returns metadata text + MCP image block
  const shotRes = await executeTvTool('screenshot', { maxWidth: 800, quality: 70 }, deps);
  assert.equal(shotRes.content.length, 2);
  const shotMeta = shotRes.content[0] as { type: string; text?: string };
  const shotImg = shotRes.content[1] as { type: string; mimeType?: string; data?: string };
  assert.equal(shotMeta.type, 'text');
  assert.equal(shotImg.type, 'image');
  assert.equal(shotImg.mimeType, 'image/jpeg');
  assert.equal(shotImg.data, 'RkFLRV9KUEVH');
});

test('3b. TV MCP leaf focus selection and anti-false-success warnings (Bilibili & 影视仓)', async () => {
  // pickBestFocusedNode skips full-screen root n0 [0,0,1280,720] and picks real focused card n8
  const best = pickBestFocusedNode([
    { id: 'n0', bounds: [0, 0, 1280, 720], focused: true },
    { id: 'n7', text: '3D打印', bounds: [142, 133, 397, 356], clickable: true },
    { id: 'n8', desc: '大咖视野', bounds: [423, 133, 678, 356], focused: true },
  ]);
  assert.equal(best?.id, 'n8');

  let treeMode: 'bili' | 'himovceie_detail' = 'bili';
  let actResponse: Record<string, unknown> = {};
  const deps = {
    config: {
      homeDir: '/tmp/unused',
      configPath: '/tmp/unused/config.json',
      tvHost: '192.0.2.182',
      tvToken: 'tok',
      agentPort: 8989,
      irSshTarget: '',
      adbTarget: '',
      appAliases: {},
    },
    sleepFn: async () => {},
    fetchFn: async (url: string) => {
      const u = new URL(url);
      if (u.pathname === '/tree') {
        if (treeMode === 'bili') {
          return new Response(JSON.stringify({
            ok: true,
            awake: true,
            a11yBound: true,
            packageName: 'com.bili.tv.bili_tv_app',
            className: 'com.bili.tv.bili_tv_app.MainActivity',
            nodes: [
              { id: 'n0', bounds: [0, 0, 1280, 720], focused: true },
              { id: 'n8', desc: '小Lin说', bounds: [423, 133, 678, 356], focused: true },
            ],
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          ok: true,
          awake: true,
          a11yBound: true,
          packageName: 'com.huawei.himovceie',
          className: 'com.github.tvbox.osc.ui.activity.DetailActivity',
          nodes: [
            { id: 'n0', text: '复仇者联盟5', viewId: 'com.huawei.himovceie:id/tvName', bounds: [550, 10, 1230, 48] },
            { id: 'n11', viewId: 'com.huawei.himovceie:id/previewPlayerBlock', bounds: [50, 10, 530, 330], focused: true, clickable: true },
          ],
        }), { status: 200 });
      }
      return new Response(JSON.stringify(actResponse), { status: 200 });
    },
  };

  // Bilibili ui_tree exposes leaf focused card n8, not full-screen n0
  const biliTree = JSON.parse(firstText(await executeTvTool('ui_tree', {}, deps)));
  assert.equal(biliTree.focused?.id, 'n8');
  assert.equal(biliTree.hint, undefined);

  // 影视仓 DetailActivity ui_tree surfaces explicit fullscreen hint for previewPlayerBlock
  treeMode = 'himovceie_detail';
  const detailTree = JSON.parse(firstText(await executeTvTool('ui_tree', {}, deps)));
  assert.match(detailTree.hint ?? '', /previewPlayerBlock/);
  assert.match(detailTree.hint ?? '', /n11/);

  // Clicking previewPlayerBlock id="n11" does not emit a redundant small-window hint
  actResponse = {
    action: 'click',
    ok: true,
    changed: true,
    navChanged: true,
    packageName: 'com.huawei.himovceie',
    className: 'com.github.tvbox.osc.ui.activity.DetailActivity',
    focusedViewId: 'com.huawei.himovceie:id/seriesItem',
    isPlaying: true,
    audioActive: true,
  };
  const clickFull = JSON.parse(firstText(await executeTvTool('act', { action: 'click', id: 'n11' }, deps)));
  assert.equal(clickFull.warning, undefined);
  assert.equal(clickFull.hint, undefined);

  // Clicking search result landing on DetailActivity small preview (isPlaying=false) emits fullscreen hint
  actResponse = {
    action: 'click',
    ok: true,
    changed: true,
    navChanged: true,
    packageName: 'com.huawei.himovceie',
    className: 'com.github.tvbox.osc.ui.activity.DetailActivity',
    isPlaying: false,
    audioActive: false,
  };
  const clickResult = JSON.parse(firstText(await executeTvTool('act', { action: 'click', id: 'n16' }, deps)));
  assert.match(clickResult.hint ?? '', /previewPlayerBlock/);

  // Click returning ok=true but navChanged=false warns against false-success claims
  actResponse = {
    action: 'click',
    ok: true,
    changed: false,
    navChanged: false,
    packageName: 'com.bili.tv.bili_tv_app',
    className: 'com.bili.tv.bili_tv_app.MainActivity',
    isPlaying: false,
    audioActive: false,
  };
  const clickNoop = JSON.parse(firstText(await executeTvTool('act', { action: 'click', id: 'n14' }, deps)));
  assert.equal(clickNoop.warning, 'click_no_nav_change');
  assert.match(clickNoop.hint ?? '', /DPAD/);

  // Single back while still playing warns to use double-back
  actResponse = {
    action: 'key',
    key: 'back',
    ok: true,
    changed: true,
    packageName: 'com.bili.tv.bili_tv_app',
    isPlaying: true,
    audioActive: true,
  };
  const backPlaying = JSON.parse(firstText(await executeTvTool('keys', { keys: ['back'] }, deps)));
  assert.equal(backPlaying.warning, 'still_playing_after_back');

  // media stop while still playing warns to use back*2 / force_stop
  actResponse = {
    action: 'media',
    op: 'stop',
    ok: true,
    isPlaying: true,
    audioActive: true,
  };
  const stopPlaying = JSON.parse(firstText(await executeTvTool('media', { command: 'stop' }, deps)));
  assert.equal(stopPlaying.warning, 'media_command_did_not_stop_playback');

  // home key while still in Bilibili or playing warns
  actResponse = {
    action: 'key',
    key: 'home',
    ok: true,
    packageName: 'com.bili.tv.bili_tv_app',
    isPlaying: true,
    audioActive: true,
  };
  const homeStillInApp = JSON.parse(firstText(await executeTvTool('keys', { keys: ['home'] }, deps)));
  assert.equal(homeStillInApp.warning, 'still_in_app_or_playing_after_home');
});

test('4. CS80 scene classifier & XiaoAI voice ack for MCP TV tools distinguish mutating vs read-only calls', () => {
  assert.equal(classifyMcpToolCs80Scene('mcp__tv__status', {}), undefined);
  assert.equal(classifyMcpToolCs80Scene('mcp__tv__ui_tree', {}), undefined);
  assert.equal(classifyMcpToolCs80Scene('mcp__tv__screenshot', {}), undefined);
  assert.equal(classifyMcpToolCs80Scene('mcp__tv__media', { command: 'status' }), undefined);
  assert.equal(classifyMcpToolCs80Scene('mcp__tv__volume', {}), undefined);
  assert.equal(classifyMcpToolCs80Scene('mcp__tv__display', {}), undefined);
  assert.equal(classifyMcpToolCs80Scene('mcp__tv__volume', { level: 18 })?.scene, 'operating_tv');
  assert.equal(classifyMcpToolCs80Scene('mcp__tv__display', { pictureMode: 'movie' })?.scene, 'operating_tv');
  assert.equal(classifyMcpToolCs80Scene('mcp__tv__power', { state: 'on' })?.scene, 'operating_tv');
  assert.equal(classifyMcpToolCs80Scene('mcp__tv__open_app', { app: '影视仓' })?.scene, 'operating_tv');
  assert.equal(classifyMcpToolCs80Scene('mcp__tv__keys', { keys: ['ok'] })?.scene, 'operating_tv');
  assert.equal(classifyMcpToolCs80Scene('mcp__tv__media', { command: 'pause' })?.scene, 'operating_tv');

  assert.equal(resolveMcpVoiceActionAckText('mcp__tv__power', { state: 'off' }), '好的，开始关闭电视。');
  assert.equal(resolveMcpVoiceActionAckText('mcp__tv__open_app', { app: '影视仓' }), '好的，开始打开电视应用。');
  assert.equal(resolveMcpVoiceActionAckText('mcp__tv__open_app', { listApps: true }), undefined);
  assert.equal(resolveMcpVoiceActionAckText('mcp__tv__display', {}), undefined);
  assert.equal(resolveMcpVoiceActionAckText('mcp__tv__display', { screenOff: true }), undefined);
  assert.equal(resolveMcpVoiceActionAckText('mcp__tv__display', { inputSource: 'hdmi1' }), undefined);
  assert.equal(resolveMcpVoiceActionAckText('mcp__tv__display', { backlight: 60 }), undefined);
  assert.equal(resolveMcpVoiceActionAckText('mcp__tv__keys', { keys: ['ok'] }), undefined);
  assert.equal(resolveMcpVoiceActionAckText('mcp__tv__act', { action: 'click', clickText: '全屏' }), undefined);
});

test('5. Live E2E: realFactory Router connects built-in stdio TV MCP server and executes mcp__tv__volume through SDK tool loop', async () => {
  await withTmpHome('friday-mcp-e2e-', async home => {
    const tvToken = 'e2e-test-tv-token-998877';
    const tvAgentCalls: Array<{ path: string; body?: unknown; token?: string }> = [];

    // 1. Local mock TV Agent HTTP server
    const tvServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = raw ? JSON.parse(raw) : undefined;
        tvAgentCalls.push({
          path: req.url ?? '',
          body,
          token: typeof req.headers['x-tv-token'] === 'string' ? req.headers['x-tv-token'] : undefined,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, volume: 18, maxVolume: 100, volumePercent: 18, muted: false }));
      });
    });
    await new Promise<void>(resolve => tvServer.listen(0, '127.0.0.1', () => resolve()));
    const tvPort = (tvServer.address() as { port: number }).port;

    // 2. Local mock OpenAI-compatible SSE model server that calls mcp__tv__volume on turn 1, then replies on turn 2
    let llmTurns = 0;
    let seenToolNames: string[] = [];
    const llmServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          tools?: Array<{ function?: { name?: string } }>;
        };
        llmTurns++;
        if (llmTurns === 1) {
          seenToolNames = (body.tools ?? []).map(t => t.function?.name ?? '').filter(Boolean);
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          const frames = [
            {
              id: 'chatcmpl-1',
              object: 'chat.completion.chunk',
              choices: [{
                index: 0,
                delta: {
                  role: 'assistant',
                  tool_calls: [{
                    index: 0,
                    id: 'call_tv_vol_1',
                    type: 'function',
                    function: { name: 'mcp__tv__volume', arguments: '{"level":18}' },
                  }],
                },
                finish_reason: null,
              }],
            },
            {
              id: 'chatcmpl-1',
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
            },
          ];
          for (const frame of frames) res.write(`data: ${JSON.stringify(frame)}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const frames = [
          {
            id: 'chatcmpl-2',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { role: 'assistant', content: '电视音量已经调到 18 了。' }, finish_reason: null }],
          },
          {
            id: 'chatcmpl-2',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          },
        ];
        for (const frame of frames) res.write(`data: ${JSON.stringify(frame)}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });
    await new Promise<void>(resolve => llmServer.listen(0, '127.0.0.1', () => resolve()));
    const llmPort = (llmServer.address() as { port: number }).port;

    let agent: Awaited<ReturnType<Awaited<ReturnType<typeof realFactory>>['create']>> | undefined;
    try {
      await mkdir(join(home, 'mcp', 'tv'), { recursive: true });
      await writeFile(join(home, 'mcp', 'tv', 'config.json'), JSON.stringify({
        tvHost: '127.0.0.1',
        agentPort: tvPort,
        tvToken,
      }));

      const runtime = await ModelRuntime.create({ authPath: join(home, 'sdk', 'auth.json'), modelsPath: null, refreshOnCreate: false });
      runtime.registerProvider('fixture', {
        baseUrl: `http://127.0.0.1:${llmPort}/v1`,
        api: 'openai-completions',
        apiKey: 'fixture-key',
        models: [{
          id: 'fixture',
          name: 'fixture',
          reasoning: false,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 4096,
        }],
      });

      const factory = await realFactory(home, {
        provider: 'fixture',
        model: 'fixture',
        apiKey: 'fixture-key',
        retry: { enabled: false },
      }, runtime);

      const observedTools: string[] = [];
      agent = await factory.create('router', 'router-mcp-e2e', [], {
        onEvent: ev => {
          if (ev.kind === 'tool_start' && ev.toolName) observedTools.push(ev.toolName);
        },
      });

      const reply = await agent.prompt('把电视音量调到18', AbortSignal.timeout(15_000));
      assert.equal(reply, '电视音量已经调到 18 了。');
      assert.ok(seenToolNames.includes('mcp__tv__volume'), `expected mcp__tv__volume in model tools, got: ${seenToolNames.join(', ')}`);
      assert.ok(seenToolNames.includes('mcp__tv__status'));
      assert.deepEqual(observedTools, ['mcp__tv__volume']);
      assert.equal(tvAgentCalls.length, 1);
      assert.equal(tvAgentCalls[0]?.path, '/act');
      assert.equal(tvAgentCalls[0]?.token, tvToken);
      assert.deepEqual(tvAgentCalls[0]?.body, { action: 'set_volume', showUi: true, level: 18 });
    } finally {
      agent?.close();
      // Give stdio child a moment to exit cleanly on session_shutdown
      await new Promise(resolve => setTimeout(resolve, 150));
      await new Promise<void>(resolve => tvServer.close(() => resolve()));
      await new Promise<void>(resolve => llmServer.close(() => resolve()));
    }
  });
});
