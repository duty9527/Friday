#!/usr/bin/env node
/**
 * Friday Built-in TV MCP Server (stdio JSON-RPC 2.0)
 *
 * Bridges standard MCP tool calls (`mcp__tv__*`) directly to:
 *   1. On-TV FridayTvAgent v2.0.0 HTTP daemon (`http://<tvHost>:8989`, `X-TV-Token` auth):
 *      - Native AudioManager exact volume & mute
 *      - Native MediaSessionManager + AudioManager playback awareness & transport control
 *      - Event-driven DPAD/OK/Back/Home key & sequence injection
 *      - Invisible IME bridge for Chinese/Unicode text input (auto-restoring user IME)
 *      - Accessibility UI tree, node click/focus/scroll, app launch & JPEG screenshot
 *   2. Optional XiaoAI LX06 IR emitter over SSH (`ubus call ir_agent play`) ONLY for
 *      physical power-on/off when TV is asleep/offline and IR-only keys (`menu`, `source`).
 *
 * Zero external npm dependencies; all secrets stay in `<home>/mcp/tv/config.json` (0600)
 * and are never returned in tool outputs or logs.
 */

import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const SERVER_INFO = Object.freeze({
  name: 'friday-tv-mcp',
  version: '2.1.0',
});

const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

const DEFAULT_AGENT_PORT = 8989;
const PROBE_TIMEOUT_MS = 2_000;
const AGENT_TIMEOUT_MS = 8_000;
const SSH_TIMEOUT_MS = 8_000;
const DEFAULT_IR_FREQ_HZ = 38_000;
const MAX_SEQUENCE_PRESSES = 20;

export const BUILTIN_APP_ALIASES = Object.freeze({
  'com.bili.tv.bili_tv_app': ['bili', 'bilibili', 'b站', '哔哩哔哩', 'bilitv'],
  'org.smarttube.stable': ['youtube', '油管', 'smarttube', 'yt'],
  'com.spocky.projengmenu': ['home', '桌面', '主页', 'projectivy'],
});

/** Xiaomi / Redmi TV 20-bit 4-PPM IR presets (Device 0x86, Power 0x3C). */
export const IR_PRESET_KEYS = Object.freeze({
  power: { device: 0x3c, func: 0xcc, frames: 4, label: '电源' },
  power_alt: { device: 0x86, func: 0x03, frames: 4, label: '备用电源' },
  menu: { device: 0x86, func: 0x04, frames: 2, label: '菜单' },
  up: { device: 0x86, func: 0x05, frames: 2, label: '上' },
  down: { device: 0x86, func: 0x06, frames: 2, label: '下' },
  back: { device: 0x86, func: 0x07, frames: 2, label: '返回' },
  home: { device: 0x86, func: 0x08, frames: 2, label: '主页' },
  left: { device: 0x86, func: 0x0b, frames: 2, label: '左' },
  right: { device: 0x86, func: 0x0c, frames: 2, label: '右' },
  ok: { device: 0x86, func: 0x0d, frames: 2, label: '确认' },
  vol_up: { device: 0x86, func: 0x0e, frames: 2, label: '音量+' },
  vol_down: { device: 0x86, func: 0x0f, frames: 2, label: '音量-' },
});

const NATIVE_AGENT_KEYS = new Set([
  'up', 'down', 'left', 'right', 'ok', 'back', 'home', 'recents',
  'vol_up', 'vol_down', 'mute', 'unmute',
  'play', 'pause', 'play_pause', 'stop', 'next', 'previous',
]);

const HELPER_NATIVE_KEYS = new Set([
  'menu', 'source', 'settings', 'info', 'del', 'escape', 'search',
  'page_up', 'page_down', 'channel_up', 'channel_down',
]);

const IR_ONLY_KEYS = new Set(['power', 'power_alt', 'menu', 'source']);

const HELPER_BOOTSTRAP_COOLDOWN_MS = 5 * 60 * 1000;
let lastHelperBootstrapAtMs = 0;
let helperBootstrapInFlight = null;
let lastPreviewPlayerNodeId = '';

const TV_KEY_ALIASES = new Map([
  ['up', 'up'], ['dpad_up', 'up'], ['上', 'up'], ['向上', 'up'], ['往上', 'up'], ['上键', 'up'], ['方向上', 'up'],
  ['down', 'down'], ['dpad_down', 'down'], ['下', 'down'], ['向下', 'down'], ['往下', 'down'], ['下键', 'down'], ['方向下', 'down'],
  ['left', 'left'], ['dpad_left', 'left'], ['左', 'left'], ['向左', 'left'], ['往左', 'left'], ['左键', 'left'], ['方向左', 'left'],
  ['right', 'right'], ['dpad_right', 'right'], ['右', 'right'], ['向右', 'right'], ['往右', 'right'], ['右键', 'right'], ['方向右', 'right'],
  ['ok', 'ok'], ['enter', 'ok'], ['center', 'ok'], ['dpad_center', 'ok'], ['select', 'ok'],
  ['确认', 'ok'], ['确定', 'ok'], ['点击', 'ok'], ['选中', 'ok'], ['回车', 'ok'], ['点一下', 'ok'],
  ['back', 'back'], ['return', 'back'], ['esc', 'back'], ['返回', 'back'], ['后退', 'back'], ['退回', 'back'], ['上一页', 'back'], ['上一步', 'back'],
  ['home', 'home'], ['主页', 'home'], ['首页', 'home'], ['桌面', 'home'], ['回主页', 'home'], ['回首页', 'home'], ['回桌面', 'home'],
  ['recents', 'recents'], ['recent', 'recents'], ['多任务', 'recents'], ['最近应用', 'recents'],
  ['vol_up', 'vol_up'], ['volume_up', 'vol_up'], ['vol+', 'vol_up'], ['音量+', 'vol_up'], ['音量加', 'vol_up'], ['加音量', 'vol_up'], ['大声点', 'vol_up'], ['大声一点', 'vol_up'], ['调大音量', 'vol_up'],
  ['vol_down', 'vol_down'], ['volume_down', 'vol_down'], ['vol-', 'vol_down'], ['音量-', 'vol_down'], ['音量减', 'vol_down'], ['减音量', 'vol_down'], ['小声点', 'vol_down'], ['小声一点', 'vol_down'], ['调小音量', 'vol_down'],
  ['mute', 'mute'], ['静音', 'mute'],
  ['unmute', 'unmute'], ['取消静音', 'unmute'],
  ['play', 'play'], ['resume', 'play'], ['播放', 'play'], ['继续播放', 'play'], ['恢复播放', 'play'],
  ['pause', 'pause'], ['暂停', 'pause'],
  ['play_pause', 'play_pause'], ['播放暂停', 'play_pause'],
  ['stop', 'stop'], ['停止', 'stop'], ['停止播放', 'stop'],
  ['next', 'next'], ['下一集', 'next'], ['下一首', 'next'], ['下一个', 'next'],
  ['previous', 'previous'], ['prev', 'previous'], ['上一集', 'previous'], ['上一首', 'previous'], ['上一个', 'previous'],
  ['menu', 'menu'], ['菜单', 'menu'], ['选项', 'menu'],
  ['settings', 'settings'], ['设置', 'settings'], ['系统设置', 'settings'],
  ['info', 'info'], ['信息', 'info'], ['详情', 'info'],
  ['del', 'del'], ['backspace', 'del'], ['删除', 'del'], ['退格', 'del'],
  ['escape', 'escape'], ['取消', 'escape'],
  ['search', 'search'], ['搜索', 'search'],
  ['page_up', 'page_up'], ['上一页翻页', 'page_up'], ['上翻页', 'page_up'],
  ['page_down', 'page_down'], ['下一页翻页', 'page_down'], ['下翻页', 'page_down'],
  ['channel_up', 'channel_up'], ['频道加', 'channel_up'], ['下一个频道', 'channel_up'],
  ['channel_down', 'channel_down'], ['频道减', 'channel_down'], ['上一个频道', 'channel_down'],
  ['power', 'power'], ['电源', 'power'], ['开关', 'power'], ['开关机', 'power'], ['待机', 'power'],
  ['power_alt', 'power_alt'], ['备用电源', 'power_alt'],
  ['source', 'source'], ['信号源', 'source'], ['输入源', 'source'], ['hdmi', 'source'],
]);

export const TOOL_DEFINITIONS = [
  {
    name: 'status',
    description: 'Check TV online/awake state, active foreground app/focus, native AudioManager volume/mute, real playback state (isPlaying/audioActive/mediaTitle), and IME bridge readiness.',
    inputSchema: {
      type: 'object',
      properties: {
        includeApps: {
          type: 'boolean',
          description: 'Include full list of installed launchable TV apps (default false).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'power',
    description: 'Idempotently power the TV on, off, or toggle. Uses native Xiaomi TvService STR sleep for "off" when :8989 is online (falling back to LX06 IR if needed), and wakes or sends LX06 IR power for "on".',
    inputSchema: {
      type: 'object',
      properties: {
        state: {
          type: 'string',
          enum: ['on', 'off', 'toggle'],
          description: 'Desired power state: "on", "off", or "toggle".',
        },
      },
      required: ['state'],
      additionalProperties: false,
    },
  },
  {
    name: 'display',
    description: 'Read or control native TV hardware display/input/audio-output settings (zero-root): screen-off audio-only mode (息屏听歌), backlight brightness (0..100), picture mode (standard/movie/game/bright/soft/colorful/monitor/sports/user), color temperature (standard/warm/cool), eye protection, direct HDMI/AV/home input switching, and speaker/HDMI ARC audio output.',
    inputSchema: {
      type: 'object',
      properties: {
        screenOff: { type: 'boolean', description: 'Set true to turn LCD panel & backlight off while keeping TV awake and audio playing (息屏听歌); set false to turn screen back on and restore saved backlight.' },
        backlight: { type: 'integer', minimum: 0, maximum: 100, description: 'Exact TV backlight brightness (0..100).' },
        pictureMode: { type: 'string', description: 'Picture preset: standard/标准, movie/电影, game/游戏, bright/鲜艳, soft/柔和, colorful/炫彩, monitor/显示器, sports/体育, user/自定义.' },
        colorTemp: { type: 'string', description: 'Color temperature: standard/标准, warm/暖色, cool/冷色, warmer/偏暖, cooler/偏冷.' },
        eyeProtection: { type: 'boolean', description: 'Toggle low-blue-light eye protection mode (护眼模式).' },
        inputSource: { type: 'string', description: 'Direct input switch: hdmi1, hdmi2, av1, or android/home.' },
        audioOutput: { type: 'string', description: 'Audio output device: speaker/本机扬声器 or arc/HDMI ARC.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'volume',
    description: 'Read or set TV volume and mute via native Android AudioManager (exact integer level, percentage, relative delta, or mute toggle). Calling with no arguments returns current volume.',
    inputSchema: {
      type: 'object',
      properties: {
        level: { type: 'integer', minimum: 0, maximum: 100, description: 'Exact integer volume level (0..maxVolume, typically 0..100).' },
        percent: { type: 'integer', minimum: 0, maximum: 100, description: 'Target volume percentage (0..100).' },
        delta: { type: 'integer', minimum: -30, maximum: 30, description: 'Relative volume step delta (e.g. +5 or -5).' },
        mute: { type: 'boolean', description: 'Set true to mute or false to unmute.' },
        showUi: { type: 'boolean', description: 'Show on-screen volume bar (default true).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'media',
    description: 'Read real TV playback status or send native MediaSession transport commands (play, pause, play_pause, stop, next, previous, fast_forward, rewind, seek). If stop/pause still returns isPlaying=true (app has no MediaSession, e.g. Bilibili TV), exit playback via keys(["back","back"]) or act({action:"force_stop"}) and verify isPlaying=false.',
    inputSchema: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          enum: ['status', 'play', 'pause', 'play_pause', 'stop', 'next', 'previous', 'fast_forward', 'rewind', 'seek'],
          description: 'Playback action (default "status").',
        },
        positionSec: { type: 'number', minimum: 0, description: 'Target playback position in seconds (used with command="seek").' },
        deltaSec: { type: 'number', description: 'Relative seek offset in seconds (positive=forward, negative=rewind).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'open_app',
    description: 'Launch (or force-stop and restart) a TV app by Chinese/English alias (e.g. 影视仓, B站, YouTube, 直播, 桌面) or Android package name, waiting until it reaches foreground. Pass listApps=true to list installed apps.',
    inputSchema: {
      type: 'object',
      properties: {
        app: { type: 'string', description: 'App alias, display name, or Android package name.' },
        restart: { type: 'boolean', description: 'Force-stop the app first via helper before relaunching (useful when an app freezes/black-screens).' },
        listApps: { type: 'boolean', description: 'Set true to return installed launchable apps and aliases without launching.' },
        waitForegroundMs: { type: 'integer', minimum: 0, maximum: 8000, description: 'Event-driven foreground wait timeout in ms (default 4000).' },
        settleMs: { type: 'integer', minimum: 0, maximum: 2000, description: 'Post-foreground settle delay in ms (default 350).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'keys',
    description: 'Send one or more TV remote keys (e.g. ["down*2","ok"], ["back","back"], ["menu"], or [{key:"ok",longPress:true}]) via native :8989 agent + local uinput helper. Never blindly chain multiple "ok" across loading transitions. Exiting Bilibili TV playback requires ["back","back"]. Always verify returned packageName/focusedText/isPlaying and warnings before reporting.',
    inputSchema: {
      type: 'object',
      properties: {
        keys: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          description: 'Ordered list of keys (strings like "down", "down*2", "ok", "long_ok", "back", "home", "menu", "source", "settings" or objects {key, count?, longPress?, durationMs?, waitChangeMs?, delayMs?}).',
          items: {
            oneOf: [
              { type: 'string' },
              {
                type: 'object',
                properties: {
                  key: { type: 'string' },
                  count: { type: 'integer', minimum: 1, maximum: 20 },
                  longPress: { type: 'boolean' },
                  durationMs: { type: 'integer', minimum: 400, maximum: 4500 },
                  waitChangeMs: { type: 'integer', minimum: 0, maximum: 5000 },
                  delayMs: { type: 'integer', minimum: 0, maximum: 5000 },
                },
                required: ['key'],
                additionalProperties: false,
              },
            ],
          },
        },
        waitChangeMs: { type: 'integer', minimum: 0, maximum: 5000, description: 'Event-driven wait for UI/focus change after each key (default 900ms for ok/back/home, 450ms for directional keys).' },
        intervalMs: { type: 'integer', minimum: 0, maximum: 2000, description: 'Interval between consecutive presses in ms (default 140).' },
        stopOnNoChange: { type: 'boolean', description: 'Stop sequence early if a step causes no UI/focus change (default false).' },
        useIr: { type: 'boolean', description: 'Force sending via LX06 IR instead of native :8989 agent (default false).' },
      },
      required: ['keys'],
      additionalProperties: false,
    },
  },
  {
    name: 'ui_tree',
    description: 'Inspect the current TV Accessibility UI tree (foreground package, specific leaf focused node, clickable/editable/text nodes with ids and bounds) before navigating or clicking. When asked to pick something good to watch, read all candidate titles here and match the user\'s interests (call search_memory if needed) instead of blindly opening the first card.',
    inputSchema: {
      type: 'object',
      properties: {
        maxNodes: { type: 'integer', minimum: 10, maximum: 300, description: 'Maximum nodes to return (default 120).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'act',
    description: 'Perform a UI or system action on the TV: click (by node id, clickText, or x/y), focus (by id), set_text (Chinese/Unicode via IME bridge), scroll, global, open_uri, force_stop, or wake. In 影视仓 DetailActivity, clicking a result only opens a small preview — also click com.huawei.himovceie:id/previewPlayerBlock for fullscreen. On custom TV apps (e.g. Bilibili), if click returns changed=false or a warning, do NOT claim it opened; navigate with DPAD keys + ok instead.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['click', 'focus', 'set_text', 'scroll', 'global', 'open_uri', 'force_stop', 'wake'],
          description: 'Action type.',
        },
        id: { type: 'string', description: 'Node id from ui_tree (for click/focus/set_text/scroll).' },
        clickText: { type: 'string', description: 'Convenience for action="click": matches a node in current ui_tree by text or content description and clicks it.' },
        x: { type: 'integer', description: 'Screen X coordinate for action="click".' },
        y: { type: 'integer', description: 'Screen Y coordinate for action="click".' },
        text: { type: 'string', description: 'Text to input for action="set_text" (supports Chinese via IME bridge).' },
        submit: { type: 'boolean', description: 'Press search/enter after set_text (default false).' },
        clear: { type: 'boolean', description: 'Clear existing text before set_text (default true).' },
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'], description: 'Scroll direction for action="scroll".' },
        name: { type: 'string', description: 'Global action name for action="global" (back, home, recents, notifications, power_dialog).' },
        uri: { type: 'string', description: 'Deep-link URI for action="open_uri".' },
        package: { type: 'string', description: 'Optional target Android package for action="open_uri" or action="force_stop".' },
        app: { type: 'string', description: 'Optional app alias or name for action="force_stop".' },
        waitChangeMs: { type: 'integer', minimum: 0, maximum: 5000, description: 'Wait up to N ms for UI change after action (default 1000).' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'screenshot',
    description: 'Capture a live JPEG screenshot of the TV screen (returns both metadata and the image block) when ui_tree lacks labels or visual confirmation is needed.',
    inputSchema: {
      type: 'object',
      properties: {
        maxWidth: { type: 'integer', minimum: 320, maximum: 1920, description: 'Max output width in pixels (default 960).' },
        quality: { type: 'integer', minimum: 30, maximum: 95, description: 'JPEG quality 30..95 (default 72).' },
      },
      additionalProperties: false,
    },
  },
];

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function errMsg(err) {
  return err instanceof Error ? err.message : String(err);
}

export function normalizeTvKey(raw) {
  const cleaned = String(raw ?? '').trim().toLowerCase().replace(/\s+/g, '');
  if (!cleaned) return undefined;
  return TV_KEY_ALIASES.get(cleaned);
}

export function parseKeySequence(rawKeys) {
  if (!Array.isArray(rawKeys) || rawKeys.length === 0) {
    return { error: 'keys must be a non-empty array' };
  }
  const steps = [];
  let totalPresses = 0;
  for (const item of rawKeys) {
    let rawKey = '';
    let count = 1;
    let longPress = false;
    let durationMs;
    let waitChangeMs;
    let delayMs;
    if (typeof item === 'string') {
      let token = item.trim();
      const longPrefix = /^(?:long[_\-\s]+|长按)(.+)$/i.exec(token);
      if (longPrefix) {
        longPress = true;
        token = longPrefix[1].trim();
      }
      const m = /^(.+?)(?:\*|×|x)(\d+)$/i.exec(token);
      if (m) {
        rawKey = m[1].trim();
        count = clampInt(m[2], 1, 1, MAX_SEQUENCE_PRESSES);
      } else {
        rawKey = token;
      }
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      rawKey = String(item.key ?? '').trim();
      if (item.count !== undefined) count = clampInt(item.count, 1, 1, MAX_SEQUENCE_PRESSES);
      if (item.longPress !== undefined) longPress = Boolean(item.longPress);
      if (item.durationMs !== undefined) durationMs = clampInt(item.durationMs, 800, 400, 4500);
      if (item.waitChangeMs !== undefined) waitChangeMs = clampInt(item.waitChangeMs, 0, 0, 5000);
      if (item.delayMs !== undefined) delayMs = clampInt(item.delayMs, 0, 0, 5000);
    } else {
      return { error: `Invalid key step: ${String(item)}` };
    }
    const canonical = normalizeTvKey(rawKey);
    if (!canonical) {
      return { error: `Unsupported TV key "${rawKey}"` };
    }
    totalPresses += count;
    if (totalPresses > MAX_SEQUENCE_PRESSES) {
      return { error: `Total key presses cannot exceed ${MAX_SEQUENCE_PRESSES}` };
    }
    steps.push({
      key: canonical,
      count,
      ...(longPress ? { longPress: true } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(waitChangeMs !== undefined ? { waitChangeMs } : {}),
      ...(delayMs !== undefined ? { delayMs } : {}),
    });
  }
  return { steps, totalPresses };
}

/**
 * Encodes a Xiaomi / Redmi TV 20-bit 4-PPM IR frame sequence into microsecond pulses.
 */
export function encodeXiaomiIrFrame(deviceByte, funcByte, frames = 2) {
  const d = Number(deviceByte) & 0xff;
  const f = Number(funcByte) & 0xff;
  const repeat = clampInt(frames, 2, 1, 16);
  const checksum = ((d >> 4) & 0xf) ^ (d & 0xf) ^ ((f >> 4) & 0xf) ^ (f & 0xf);
  const value20 = (d << 12) | (f << 4) | (checksum & 0xf);
  const singleFrame = [1000, 570];
  for (let shift = 18; shift >= 0; shift -= 2) {
    const sym = (value20 >> shift) & 0x3;
    singleFrame.push(600, 570 + sym * 300);
  }
  singleFrame.push(600, 10510);
  const pulses = [];
  for (let i = 0; i < repeat; i++) {
    pulses.push(...singleFrame);
  }
  return {
    code: pulses.join(','),
    hex20: `0x${value20.toString(16).toUpperCase().padStart(5, '0')}`,
    frames: repeat,
  };
}

export function resolveHomeDir(explicitHome) {
  const explicit = explicitHome?.trim();
  if (explicit) return resolve(explicit);
  const fridayEnv = process.env.FRIDAY_HOME?.trim();
  if (fridayEnv) return resolve(fridayEnv);
  const legacyEnv = process.env.SUPER_AGENT_HOME?.trim();
  if (legacyEnv) return resolve(legacyEnv);
  const fridayDefault = resolve(homedir(), '.friday');
  if (existsSync(fridayDefault)) return fridayDefault;
  const legacyDefault = resolve(homedir(), '.super-agent');
  if (existsSync(legacyDefault)) return legacyDefault;
  return fridayDefault;
}

export function loadTvMcpConfig(homeDir) {
  const resolvedHome = resolveHomeDir(homeDir);
  const configPath = join(resolvedHome, 'mcp', 'tv', 'config.json');
  let disk = {};
  if (existsSync(configPath)) {
    try {
      const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        disk = parsed;
      }
    } catch {
      // Fall back to defaults + env overrides if config file is temporarily unreadable
    }
  }
  const tvHost = (process.env.FRIDAY_TV_HOST?.trim() || String(disk.tvHost ?? '').trim());
  const tvToken = (process.env.FRIDAY_TV_TOKEN?.trim() || String(disk.tvToken ?? '').trim());
  const agentPort = clampInt(process.env.FRIDAY_TV_PORT ?? disk.agentPort, DEFAULT_AGENT_PORT, 1, 65535);
  const irSshTarget = (process.env.FRIDAY_TV_IR_SSH?.trim() || String(disk.irSshTarget ?? disk.sshTarget ?? '').trim());
  const adbTarget = (process.env.FRIDAY_TV_ADB_TARGET?.trim() || String(disk.adbTarget ?? '').trim());
  const customAliases = (disk.appAliases && typeof disk.appAliases === 'object' && !Array.isArray(disk.appAliases))
    ? disk.appAliases
    : {};
  const mergedAliases = { ...BUILTIN_APP_ALIASES };
  for (const [pkg, names] of Object.entries(customAliases)) {
    if (typeof pkg === 'string' && pkg.trim() && Array.isArray(names)) {
      const cleanNames = names.filter(n => typeof n === 'string' && n.trim()).map(n => n.trim());
      if (cleanNames.length) mergedAliases[pkg.trim()] = cleanNames;
    }
  }
  return {
    homeDir: resolvedHome,
    configPath,
    tvHost,
    tvToken,
    agentPort,
    irSshTarget,
    adbTarget,
    appAliases: mergedAliases,
  };
}

function parseSshTarget(rawSpec) {
  const cleaned = String(rawSpec ?? '').trim();
  if (!cleaned) return undefined;
  const withoutScheme = cleaned.replace(/^ssh:\/\//i, '').split('?')[0].split(',')[0].trim();
  const eqIdx = withoutScheme.indexOf('=');
  const hostSpec = eqIdx > 0 ? withoutScheme.slice(eqIdx + 1).trim() : withoutScheme;
  const atIdx = hostSpec.lastIndexOf('@');
  const user = atIdx > 0 ? hostSpec.slice(0, atIdx).trim() : 'root';
  const hostPort = atIdx > 0 ? hostSpec.slice(atIdx + 1).trim() : hostSpec;
  const colonIdx = hostPort.lastIndexOf(':');
  let host = hostPort;
  let port = 22;
  if (colonIdx > 0 && !hostPort.endsWith(']')) {
    const maybePort = Number.parseInt(hostPort.slice(colonIdx + 1), 10);
    if (Number.isFinite(maybePort) && maybePort >= 1 && maybePort <= 65535) {
      host = hostPort.slice(0, colonIdx);
      port = maybePort;
    }
  }
  host = host.trim();
  if (!host || !/^[A-Za-z0-9._-]+$/.test(host) || !/^[A-Za-z0-9._-]+$/.test(user)) {
    throw new Error(`Invalid SSH target "${cleaned}"`);
  }
  return { user, host, port };
}

async function defaultSshExec(targetSpec, remoteCommand, timeoutMs = SSH_TIMEOUT_MS) {
  const target = parseSshTarget(targetSpec);
  if (!target) {
    throw new Error('LX06 IR SSH target is not configured (set irSshTarget in mcp/tv/config.json)');
  }
  const sshArgs = [
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=5',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'HostKeyAlgorithms=+ssh-rsa',
    '-o', 'PubkeyAcceptedAlgorithms=+ssh-rsa',
    '-p', String(target.port),
    `${target.user}@${target.host}`,
    remoteCommand,
  ];
  const { stdout, stderr } = await execFileAsync('ssh', sshArgs, {
    timeout: timeoutMs,
    maxBuffer: 512 * 1024,
  });
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
}

async function sendIrKey(cfg, keyName, deps) {
  const preset = IR_PRESET_KEYS[keyName];
  if (!preset) {
    throw new Error(`IR preset not available for key "${keyName}"`);
  }
  const encoded = encodeXiaomiIrFrame(preset.device, preset.func, preset.frames);
  const payload = JSON.stringify({ freq: DEFAULT_IR_FREQ_HZ, code: encoded.code });
  const cmd = `ubus -t 3 call ir_agent play ${shellQuote(payload)}`;
  const sshExec = deps.sshExec ?? defaultSshExec;
  const { stdout } = await sshExec(cfg.irSshTarget, cmd, SSH_TIMEOUT_MS);
  let parsed;
  try {
    const m = /\{[\s\S]*\}/.exec(stdout);
    parsed = m ? JSON.parse(m[0]) : undefined;
  } catch {
    parsed = undefined;
  }
  return {
    ok: parsed?.code === undefined ? true : parsed.code === 0,
    via: 'lx06_ir',
    key: keyName,
    label: preset.label,
    hex20: encoded.hex20,
    frames: encoded.frames,
    ...(parsed ? { ubus: parsed } : {}),
  };
}

export async function tvHttpRequest(cfg, path, { method = 'GET', body, timeoutMs = AGENT_TIMEOUT_MS } = {}, deps = {}) {
  if (!cfg.tvHost) {
    throw new Error(`TV host not configured. Set tvHost & tvToken in ${cfg.configPath}`);
  }
  const url = `http://${cfg.tvHost}:${cfg.agentPort}${path}`;
  const headers = {};
  if (cfg.tvToken) headers['X-TV-Token'] = cfg.tvToken;
  let payload;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchFn(url, {
      method,
      headers,
      ...(payload !== undefined ? { body: payload } : {}),
      signal: controller.signal,
    });
    const rawText = await response.text();
    let json;
    try {
      json = JSON.parse(rawText);
    } catch {
      json = undefined;
    }
    if (!response.ok) {
      const reason = json?.error || `HTTP ${response.status}`;
      throw new Error(`TV agent ${method} ${path} failed (${response.status}): ${reason}`);
    }
    return json ?? { ok: true, raw: rawText };
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error(`TV agent ${method} ${path} timed out after ${timeoutMs}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function resolveAdbBin() {
  const candidates = [
    process.env.FRIDAY_ADB_BIN?.trim(),
    join(homedir(), '.local', 'bin', 'adb'),
    join(homedir(), '.local', 'opt', 'platform-tools', 'adb'),
    '/usr/bin/adb',
    '/usr/local/bin/adb',
  ].filter(Boolean);
  for (const bin of candidates) {
    if (existsSync(bin)) return bin;
  }
  return 'adb';
}

async function defaultAdbBootstrap(adbTarget) {
  const target = String(adbTarget ?? '').trim();
  if (!target || !/^[A-Za-z0-9._:-]+$/.test(target)) return false;
  const adbBin = resolveAdbBin();
  const shellCmd = [
    'if [ ! -w /dev/uinput ] && [ -x /data/local/tmp/rootnow ]; then /data/local/tmp/rootnow chgrp shell /dev/uinput >/dev/null 2>&1 || true; fi',
    'if [ -x /data/local/tmp/friday-tv-helper ]; then',
    '  TOK="$(am broadcast -a local.friday.tvagent.GET_TOKEN -n local.friday.tvagent/.TvAgentBootReceiver 2>/dev/null | sed -n \'s/.*data="\\([^"]*\\)".*/\\1/p\' | head -n 1)"',
    '  if [ -n "$TOK" ]; then umask 077; printf "%s\\n" "$TOK" > /data/local/tmp/friday-tv-helper.token; chmod 0600 /data/local/tmp/friday-tv-helper.token; fi',
    '  if [ -f /data/local/tmp/friday-tv-helper.pid ]; then kill "$(cat /data/local/tmp/friday-tv-helper.pid 2>/dev/null)" 2>/dev/null || true; sleep 0.2; fi',
    '  /data/local/tmp/friday-tv-helper --daemon',
    '  sleep 0.3',
    '  if [ -x /data/local/tmp/rootnow ] && [ -f /data/local/tmp/friday-tv-helper.pid ] && [ -f /sys/fs/cgroup/cgroup.procs ]; then',
    '    /data/local/tmp/rootnow sh -c "echo $(cat /data/local/tmp/friday-tv-helper.pid) > /sys/fs/cgroup/cgroup.procs" >/dev/null 2>&1 || true',
    '  fi',
    'fi',
  ].join('\n');
  try {
    await execFileAsync(adbBin, ['connect', target], { timeout: 5_000, maxBuffer: 64 * 1024 });
    await execFileAsync(adbBin, ['-s', target, 'shell', shellCmd], { timeout: 10_000, maxBuffer: 128 * 1024 });
    return true;
  } catch {
    return false;
  }
}

async function maybeBootstrapHelper(cfg, probe, deps = {}) {
  if (!probe?.online || probe.data?.helperReady || !cfg.adbTarget) return false;
  const now = Date.now();
  if (helperBootstrapInFlight) return helperBootstrapInFlight;
  if (!deps.adbBootstrap && (now - lastHelperBootstrapAtMs) < HELPER_BOOTSTRAP_COOLDOWN_MS) return false;
  lastHelperBootstrapAtMs = now;
  const bootstrapFn = deps.adbBootstrap ?? defaultAdbBootstrap;
  helperBootstrapInFlight = Promise.resolve()
    .then(() => bootstrapFn(cfg.adbTarget))
    .catch(() => false)
    .finally(() => {
      helperBootstrapInFlight = null;
    });
  return helperBootstrapInFlight;
}

async function probeStatus(cfg, deps) {
  try {
    const data = await tvHttpRequest(cfg, '/status', { method: 'GET', timeoutMs: PROBE_TIMEOUT_MS }, deps);
    return { online: true, data };
  } catch (err) {
    return { online: false, error: errMsg(err) };
  }
}

function summarizeStatus(probe, cfg, includeApps = false) {
  if (!probe.online) {
    return {
      online: false,
      awake: false,
      error: probe.error,
      tvHost: cfg.tvHost || null,
      irFallbackConfigured: Boolean(cfg.irSshTarget),
      appAliases: cfg.appAliases,
    };
  }
  const d = probe.data ?? {};
  const apps = Array.isArray(d.apps) ? d.apps : [];
  return {
    online: true,
    version: d.version,
    awake: Boolean(d.awake),
    a11yBound: Boolean(d.a11yBound),
    imeBridgeReady: Boolean(d.imeBridgeReady),
    ...(d.adbEnabled !== undefined ? { adbEnabled: Boolean(d.adbEnabled) } : {}),
    ...(d.adbPortOpen !== undefined ? { adbPortOpen: Boolean(d.adbPortOpen) } : {}),
    ...(d.tvServiceReady !== undefined ? { tvServiceReady: Boolean(d.tvServiceReady) } : {}),
    ...(d.systemControlReady !== undefined ? { systemControlReady: Boolean(d.systemControlReady) } : {}),
    ...(d.helperReady !== undefined ? { helperReady: Boolean(d.helperReady) } : {}),
    ...(d.uinputReady !== undefined ? { uinputReady: Boolean(d.uinputReady) } : {}),
    ...(d.screenOff !== undefined ? { screenOff: Boolean(d.screenOff) } : {}),
    ...(d.resolution ? { resolution: d.resolution } : {}),
    ...(d.backlight !== undefined ? { backlight: d.backlight } : {}),
    ...(d.pictureMode ? { pictureMode: d.pictureMode } : {}),
    ...(d.colorTemp ? { colorTemp: d.colorTemp } : {}),
    ...(d.eyeProtection !== undefined ? { eyeProtection: Boolean(d.eyeProtection) } : {}),
    ...(d.hdrType ? { hdrType: d.hdrType } : {}),
    ...(d.inputSource ? { inputSource: d.inputSource } : {}),
    ...(d.audioOutput ? { audioOutput: d.audioOutput } : {}),
    packageName: d.packageName ?? '',
    className: d.className ?? '',
    focusedText: d.focusedText ?? '',
    focusedViewId: d.focusedViewId ?? '',
    volume: d.volume,
    maxVolume: d.maxVolume,
    volumePercent: d.volumePercent,
    muted: Boolean(d.muted),
    audioActive: Boolean(d.audioActive),
    playbackState: d.playbackState ?? 'none',
    isPlaying: Boolean(d.isPlaying),
    ...(d.mediaPackage ? { mediaPackage: d.mediaPackage } : {}),
    ...(d.mediaTitle ? { mediaTitle: d.mediaTitle } : {}),
    ...(d.mediaSubtitle ? { mediaSubtitle: d.mediaSubtitle } : {}),
    appsCount: apps.length,
    ...(includeApps ? { apps } : {}),
    appAliases: cfg.appAliases,
    irFallbackConfigured: Boolean(cfg.irSshTarget),
  };
}

function resolveAppPackage(rawApp, cfg, installedApps = []) {
  const query = String(rawApp ?? '').trim();
  if (!query) return undefined;
  const lower = query.toLowerCase();

  // 1. Exact package match in aliases or installed apps
  if (cfg.appAliases[query]) return { packageName: query, matchedBy: 'alias_package' };
  for (const app of installedApps) {
    const pkg = String(app?.packageName ?? app?.package ?? '');
    if (pkg && pkg.toLowerCase() === lower) {
      return { packageName: pkg, label: app?.label ?? pkg, matchedBy: 'installed_package' };
    }
  }

  // 2. Configured/built-in alias match
  for (const [pkg, aliases] of Object.entries(cfg.appAliases)) {
    if (aliases.some(a => a.toLowerCase() === lower || lower.includes(a.toLowerCase()))) {
      return { packageName: pkg, matchedBy: 'alias' };
    }
  }

  // 3. Installed app label exact or substring match
  for (const app of installedApps) {
    const label = String(app?.label ?? '').trim();
    const pkg = String(app?.packageName ?? app?.package ?? '').trim();
    if (label && pkg && label.toLowerCase() === lower) {
      return { packageName: pkg, label, matchedBy: 'label_exact' };
    }
  }
  for (const app of installedApps) {
    const label = String(app?.label ?? '').trim();
    const pkg = String(app?.packageName ?? app?.package ?? '').trim();
    if (label && pkg && (label.toLowerCase().includes(lower) || lower.includes(label.toLowerCase()))) {
      return { packageName: pkg, label, matchedBy: 'label_partial' };
    }
  }

  // 4. Looks like a dotted Android package name
  if (/^[a-zA-Z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/.test(query)) {
    return { packageName: query, matchedBy: 'raw_package' };
  }
  return undefined;
}

function compactTreeNode(node) {
  const out = {};
  if (node.id !== undefined) out.id = node.id;
  if (node.text) out.text = String(node.text).slice(0, 120);
  if (node.desc && node.desc !== node.text) out.desc = String(node.desc).slice(0, 120);
  if (node.viewId) out.viewId = node.viewId;
  if (node.bounds) out.bounds = node.bounds;
  if (node.focused) out.focused = true;
  if (node.selected) out.selected = true;
  if (node.clickable) out.clickable = true;
  if (node.editable) out.editable = true;
  if (node.scrollable) out.scrollable = true;
  return out;
}

function boundsArea(bounds) {
  if (Array.isArray(bounds) && bounds.length === 4) {
    const w = Math.max(0, Number(bounds[2]) - Number(bounds[0]));
    const h = Math.max(0, Number(bounds[3]) - Number(bounds[1]));
    return w * h;
  }
  if (bounds && typeof bounds === 'object') {
    const w = Math.max(0, Number(bounds.right ?? 0) - Number(bounds.left ?? 0));
    const h = Math.max(0, Number(bounds.bottom ?? 0) - Number(bounds.top ?? 0));
    return w * h;
  }
  return Infinity;
}

/**
 * Picks the most specific focused UI node, avoiding full-screen root containers
 * (like Bilibili TV's n0 [0,0,1280,720]) that otherwise mask the actual focused card.
 */
export function pickBestFocusedNode(nodes) {
  if (!Array.isArray(nodes)) return undefined;
  const focusedNodes = nodes.filter(n => n?.focused);
  if (focusedNodes.length === 0) return undefined;
  if (focusedNodes.length === 1) return focusedNodes[0];

  let maxArea = 0;
  for (const n of nodes) {
    const a = boundsArea(n?.bounds);
    if (Number.isFinite(a) && a > maxArea) maxArea = a;
  }
  const fullScreenThreshold = maxArea > 0 ? maxArea * 0.85 : Infinity;

  const ranked = focusedNodes.map((node, idx) => {
    const area = boundsArea(node.bounds);
    const hasMeta = Boolean(node.text || node.desc || node.viewId || node.clickable || node.editable);
    const isFullScreenContainer = area >= fullScreenThreshold && !node.text && !node.desc && !node.clickable && !node.editable;
    return { node, idx, area, hasMeta, isFullScreenContainer };
  });

  ranked.sort((a, b) => {
    if (a.isFullScreenContainer !== b.isFullScreenContainer) {
      return a.isFullScreenContainer ? 1 : -1;
    }
    if (a.hasMeta !== b.hasMeta) {
      return a.hasMeta ? -1 : 1;
    }
    if (a.area !== b.area) {
      return a.area - b.area;
    }
    return b.idx - a.idx;
  });
  return ranked[0]?.node;
}

function attachPostActionHints(kind, meta, res) {
  if (!res || typeof res !== 'object') return res;
  const pkg = String(res.packageName ?? '');
  const cls = String(res.className ?? '');
  const isPlaying = Boolean(res.isPlaying);
  const audioActive = Boolean(res.audioActive);
  const warnings = [];
  const hints = [];

  if (kind === 'media' && (meta.command === 'stop' || meta.command === 'pause')) {
    if (isPlaying || audioActive) {
      warnings.push('media_command_did_not_stop_playback');
      hints.push('Playback is still active (isPlaying=true/audioActive=true); the foreground app may not honor MediaSession keys. Exit playback via keys(["back","back"]) or act({action:"force_stop"}) and verify isPlaying=false.');
    }
  }

  if (kind === 'keys') {
    const keys = Array.isArray(meta.keys) ? meta.keys : [];
    const lastKey = keys.at(-1);
    if (lastKey === 'back' && (isPlaying || audioActive)) {
      warnings.push('still_playing_after_back');
      hints.push('TV is STILL playing (isPlaying=true/audioActive=true) after back. Many TV players (e.g. Bilibili TV) require pressing back twice (keys:["back","back"]) to exit playback — do NOT claim you returned to home/feed yet.');
    }
    if (lastKey === 'home') {
      const stillInPlayerApp = pkg && pkg !== 'com.spocky.projengmenu' && !pkg.includes('launcher');
      if (stillInPlayerApp || isPlaying || audioActive) {
        warnings.push('still_in_app_or_playing_after_home');
        hints.push(`Home key returned with packageName="${pkg}" and isPlaying=${isPlaying}. Verify with status or exit playback (back*2 / force_stop) before claiming playback stopped or launcher opened.`);
      }
    }
  }

  if (kind === 'act' && meta.action === 'click') {
    const noNav = res.navChanged === false || res.changed === false;
    if (res.ok && noNav && !isPlaying) {
      warnings.push('click_no_nav_change');
      hints.push('Click produced no navigation/focus change (common on Flutter/TV custom cards like Bilibili TV). Do NOT claim the item opened — inspect ui_tree and use DPAD keys + ok to select and verify.');
    }
  }

  if ((kind === 'act' || kind === 'keys') && pkg === 'com.huawei.himovceie' && cls.includes('DetailActivity')) {
    const clickedPreview = meta.action === 'click' && Boolean(meta.clickedPreviewPlayer);
    if (!clickedPreview && !(isPlaying && audioActive)) {
      hints.push('Landed on 影视仓 DetailActivity (small-window preview, NOT fullscreen yet). Call ui_tree and click node with viewId "com.huawei.himovceie:id/previewPlayerBlock" to enter fullscreen playback before reporting.');
    }
  }

  if (warnings.length === 0 && hints.length === 0) return res;
  return {
    ...res,
    ...(warnings.length ? { warning: warnings[0], warnings } : {}),
    ...(hints.length ? { hint: hints.join(' ') } : {}),
  };
}

function findNodeByText(nodes, needle) {
  const q = needle.trim().toLowerCase();
  if (!q || !Array.isArray(nodes)) return undefined;
  const textOf = n => `${n?.text ?? ''} ${n?.desc ?? ''}`.trim().toLowerCase();
  return nodes.find(n => String(n?.text ?? '').trim().toLowerCase() === q || String(n?.desc ?? '').trim().toLowerCase() === q)
    ?? nodes.find(n => textOf(n).includes(q));
}

export async function executeTvTool(name, rawArgs, deps = {}) {
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
  const cfg = deps.config ?? loadTvMcpConfig(deps.homeDir);
  const sleepFn = deps.sleepFn ?? (ms => delay(ms));

  switch (name) {
    case 'status': {
      const probe = await probeStatus(cfg, deps);
      return {
        content: [{ type: 'text', text: JSON.stringify(summarizeStatus(probe, cfg, Boolean(args.includeApps)), null, 2) }],
      };
    }

    case 'power': {
      const state = String(args.state ?? '').trim().toLowerCase();
      if (!['on', 'off', 'toggle'].includes(state)) {
        return { isError: true, content: [{ type: 'text', text: 'power requires state: "on" | "off" | "toggle"' }] };
      }
      const before = await probeStatus(cfg, deps);
      const isAwake = before.online && Boolean(before.data?.awake);
      const isScreenOff = before.online && Boolean(before.data?.screenOff);

      if (state === 'on' && isAwake && !isScreenOff) {
        return {
          content: [{ type: 'text', text: JSON.stringify({ ok: true, noop: true, state: 'on', detail: 'TV is already on and awake', awake: true, online: true }, null, 2) }],
        };
      }
      if (state === 'off' && !isAwake) {
        return {
          content: [{ type: 'text', text: JSON.stringify({ ok: true, noop: true, state: 'off', detail: 'TV is already off or asleep', awake: false, online: before.online }, null, 2) }],
        };
      }

      // If turning on while screen was turned off via audio-only mode (4301), restore screen immediately without IR!
      if (state === 'on' && before.online && (isScreenOff || !isAwake)) {
        try {
          const wakeRes = await tvHttpRequest(cfg, '/act', { method: 'POST', body: { action: 'wake' } }, deps);
          await sleepFn(deps.powerVerifyDelayMs ?? 600);
          const after = await probeStatus(cfg, deps);
          const afterAwake = after.online && Boolean(after.data?.awake) && !Boolean(after.data?.screenOff);
          if (wakeRes.ok && afterAwake) {
            return {
              content: [{
                type: 'text',
                text: JSON.stringify({
                  ok: true,
                  via: isScreenOff ? 'tvservice_4301_wake' : 'agent_wake',
                  requested: state,
                  beforeAwake: isAwake,
                  afterOnline: after.online,
                  afterAwake,
                }, null, 2),
              }],
            };
          }
        } catch {
          // Fall through to IR power if agent wake did not restore display
        }
      }

      // For turning off (or toggle while awake) when :8989 reports tvServiceReady, prefer deterministic native STR sleep (TvService 5600) over IR!
      if ((state === 'off' || (state === 'toggle' && isAwake)) && before.online && before.data?.tvServiceReady) {
        try {
          const sleepRes = await tvHttpRequest(cfg, '/act', { method: 'POST', body: { action: 'sleep' } }, deps);
          if (sleepRes?.ok) {
            await sleepFn(deps.powerVerifyDelayMs ?? 1600);
            const after = await probeStatus(cfg, deps);
            const afterAwake = after.online && Boolean(after.data?.awake);
            if (!afterAwake) {
              return {
                content: [{
                  type: 'text',
                  text: JSON.stringify({
                    ok: true,
                    requested: state,
                    via: sleepRes.via || 'tvservice_5600',
                    beforeOnline: before.online,
                    beforeAwake: isAwake,
                    afterOnline: after.online,
                    afterAwake: false,
                  }, null, 2),
                }],
              };
            }
          }
        } catch {
          // Fall through to LX06 IR fallback
        }
      }

      if (!cfg.irSshTarget) {
        return {
          isError: true,
          content: [{ type: 'text', text: 'Cannot toggle hardware TV power: native sleep unavailable and irSshTarget is not configured in mcp/tv/config.json' }],
        };
      }

      const irRes = await sendIrKey(cfg, 'power', deps);
      await sleepFn(deps.powerVerifyDelayMs ?? 1800);
      const after = await probeStatus(cfg, deps);
      const afterAwake = after.online && Boolean(after.data?.awake);
      if ((state === 'on' || (state === 'toggle' && !isAwake)) && after.online && !after.data?.helperReady && cfg.adbTarget) {
        void maybeBootstrapHelper(cfg, after, deps);
      }
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: irRes.ok,
            requested: state,
            via: irRes.via,
            beforeOnline: before.online,
            beforeAwake: isAwake,
            afterOnline: after.online,
            afterAwake,
            ...(after.online ? { packageName: after.data?.packageName ?? '' } : {}),
          }, null, 2),
        }],
      };
    }

    case 'display': {
      const hasMutation = args.screenOff !== undefined
        || args.backlight !== undefined
        || args.pictureMode !== undefined
        || args.colorTemp !== undefined
        || args.eyeProtection !== undefined
        || args.inputSource !== undefined
        || args.audioOutput !== undefined;
      if (!hasMutation) {
        const info = await tvHttpRequest(cfg, '/display', { method: 'GET' }, deps);
        return { content: [{ type: 'text', text: JSON.stringify(info, null, 2) }] };
      }
      const body = { action: 'display' };
      if (args.screenOff !== undefined) body.screenOff = Boolean(args.screenOff);
      if (args.backlight !== undefined) body.backlight = clampInt(args.backlight, 50, 0, 100);
      if (args.pictureMode !== undefined) body.pictureMode = String(args.pictureMode).trim();
      if (args.colorTemp !== undefined) body.colorTemp = String(args.colorTemp).trim();
      if (args.eyeProtection !== undefined) body.eyeProtection = Boolean(args.eyeProtection);
      if (args.inputSource !== undefined) body.inputSource = String(args.inputSource).trim();
      if (args.audioOutput !== undefined) body.audioOutput = String(args.audioOutput).trim();
      const res = await tvHttpRequest(cfg, '/act', { method: 'POST', body }, deps);
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    }

    case 'volume': {
      const hasMutation = args.level !== undefined || args.percent !== undefined || args.delta !== undefined || args.mute !== undefined;
      if (!hasMutation) {
        const media = await tvHttpRequest(cfg, '/media', { method: 'GET' }, deps);
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: Boolean(media.ok),
              volume: media.volume,
              maxVolume: media.maxVolume,
              volumePercent: media.volumePercent,
              muted: Boolean(media.muted),
            }, null, 2),
          }],
        };
      }
      const body = { action: 'set_volume', showUi: args.showUi !== false };
      if (args.level !== undefined) body.level = clampInt(args.level, 0, 0, 100);
      if (args.percent !== undefined) body.percent = clampInt(args.percent, 0, 0, 100);
      if (args.delta !== undefined) body.delta = clampInt(args.delta, 0, -30, 30);
      if (args.mute !== undefined) body.mute = Boolean(args.mute);
      const res = await tvHttpRequest(cfg, '/act', { method: 'POST', body }, deps);
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    }

    case 'media': {
      const command = String(args.command ?? 'status').trim().toLowerCase();
      if (command === 'status') {
        const media = await tvHttpRequest(cfg, '/media', { method: 'GET' }, deps);
        return { content: [{ type: 'text', text: JSON.stringify(media, null, 2) }] };
      }
      const body = { action: 'media', op: command };
      if (args.positionSec !== undefined && Number.isFinite(Number(args.positionSec))) {
        body.positionMs = Math.max(0, Math.round(Number(args.positionSec) * 1000));
      }
      if (args.deltaSec !== undefined && Number.isFinite(Number(args.deltaSec))) {
        body.deltaMs = Math.round(Number(args.deltaSec) * 1000);
      }
      const res = await tvHttpRequest(cfg, '/act', { method: 'POST', body }, deps);
      return { content: [{ type: 'text', text: JSON.stringify(attachPostActionHints('media', { command }, res), null, 2) }] };
    }

    case 'open_app': {
      const statusProbe = await probeStatus(cfg, deps);
      const installedApps = statusProbe.online && Array.isArray(statusProbe.data?.apps) ? statusProbe.data.apps : [];
      if (args.listApps || String(args.app ?? '').trim().toLowerCase() === 'list') {
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: statusProbe.online,
              appAliases: cfg.appAliases,
              installedApps,
            }, null, 2),
          }],
        };
      }
      const resolved = resolveAppPackage(args.app, cfg, installedApps);
      if (!resolved) {
        return {
          isError: true,
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: false,
              error: `Could not resolve TV app "${String(args.app ?? '')}". Call open_app({ listApps: true }) to inspect installed apps.`,
              appAliases: cfg.appAliases,
            }, null, 2),
          }],
        };
      }
      const waitForegroundMs = clampInt(args.waitForegroundMs, 4000, 0, 8000);
      const settleMs = clampInt(args.settleMs, 350, 0, 2000);
      const restart = Boolean(args.restart);
      if (restart && statusProbe.online && !statusProbe.data?.helperReady && cfg.adbTarget) {
        await maybeBootstrapHelper(cfg, statusProbe, deps);
      }
      const res = await tvHttpRequest(cfg, '/act', {
        method: 'POST',
        body: {
          action: 'launch_app',
          package: resolved.packageName,
          ...(restart ? { restart: true } : {}),
          waitForegroundMs,
          settleMs,
        },
        timeoutMs: Math.max(AGENT_TIMEOUT_MS, waitForegroundMs + settleMs + 3000),
      }, deps);
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({ ...res, resolvedPackage: resolved.packageName, matchedBy: resolved.matchedBy }, null, 2),
        }],
      };
    }

    case 'keys': {
      const parsed = parseKeySequence(args.keys);
      if (parsed.error) {
        return { isError: true, content: [{ type: 'text', text: parsed.error }] };
      }
      const useIr = Boolean(args.useIr);
      const needsHelper = !useIr && parsed.steps.some(step => Boolean(step.longPress) || HELPER_NATIVE_KEYS.has(step.key));
      let helperReady = false;
      if (needsHelper) {
        let probe = await probeStatus(cfg, deps);
        helperReady = probe.online && Boolean(probe.data?.helperReady);
        if (!helperReady && probe.online && cfg.adbTarget) {
          const booted = await maybeBootstrapHelper(cfg, probe, deps);
          if (booted) {
            probe = await probeStatus(cfg, deps);
            helperReady = probe.online && Boolean(probe.data?.helperReady);
          }
        }
      }

      const isStepNative = step => {
        if (useIr) return false;
        if (step.longPress) return helperReady;
        if (NATIVE_AGENT_KEYS.has(step.key)) return true;
        if (HELPER_NATIVE_KEYS.has(step.key)) return helperReady;
        return false;
      };
      const allNative = !useIr && parsed.steps.every(isStepNative);

      if (allNative) {
        if (parsed.steps.length === 1) {
          const only = parsed.steps[0];
          const defaultWait = ['ok', 'back', 'home', 'recents', 'menu', 'source', 'settings'].includes(only.key) ? 900 : 450;
          const waitChangeMs = only.waitChangeMs ?? clampInt(args.waitChangeMs, defaultWait, 0, 5000);
          const intervalMs = clampInt(args.intervalMs, 140, 0, 2000);
          const res = await tvHttpRequest(cfg, '/act', {
            method: 'POST',
            body: {
              action: 'key',
              key: only.key,
              count: only.count,
              ...(only.longPress ? { longPress: true } : {}),
              ...(only.durationMs !== undefined ? { durationMs: only.durationMs } : {}),
              intervalMs,
              waitChangeMs,
            },
            timeoutMs: Math.max(AGENT_TIMEOUT_MS, only.count * (intervalMs + (only.durationMs ?? 0)) + waitChangeMs + 3000),
          }, deps);
          return {
            content: [{
              type: 'text',
              text: JSON.stringify(attachPostActionHints('keys', { keys: [only.key] }, res), null, 2),
            }],
          };
        }

        const intervalMs = clampInt(args.intervalMs, 150, 0, 2000);
        const body = {
          action: 'sequence',
          keys: parsed.steps,
          intervalMs,
          stopOnNoChange: Boolean(args.stopOnNoChange),
          ...(args.waitChangeMs !== undefined ? { waitChangeMs: clampInt(args.waitChangeMs, 800, 0, 5000) } : {}),
        };
        const res = await tvHttpRequest(cfg, '/act', {
          method: 'POST',
          body,
          timeoutMs: Math.max(AGENT_TIMEOUT_MS, parsed.totalPresses * 1500 + 3000),
        }, deps);
        return {
          content: [{
            type: 'text',
            text: JSON.stringify(attachPostActionHints('keys', { keys: parsed.steps.map(s => s.key) }, res), null, 2),
          }],
        };
      }

      // Check if any non-native step cannot be satisfied by IR (e.g. longPress or non-IR helper-only key when helper is offline)
      const unsupportedWithoutHelper = parsed.steps.find(step => !isStepNative(step) && (step.longPress || !IR_PRESET_KEYS[step.key]));
      if (unsupportedWithoutHelper) {
        return {
          isError: true,
          content: [{
            type: 'text',
            text: `Key "${unsupportedWithoutHelper.key}"${unsupportedWithoutHelper.longPress ? ' (longPress)' : ''} requires friday-tv-helper running on the TV (127.0.0.1:8990).`,
          }],
        };
      }

      // Mixed or IR-forced / IR-fallback sequence: execute step by step routing each step appropriately.
      const hasIrStep = useIr || parsed.steps.some(step => !isStepNative(step));
      if (hasIrStep && !cfg.irSshTarget) {
        return {
          isError: true,
          content: [{ type: 'text', text: 'Requested IR key requires irSshTarget configured in mcp/tv/config.json' }],
        };
      }
      const results = [];
      const intervalMs = clampInt(args.intervalMs, 240, 50, 2000);
      for (const step of parsed.steps) {
        for (let i = 0; i < step.count; i++) {
          if (useIr || !isStepNative(step)) {
            results.push(await sendIrKey(cfg, step.key, deps));
          } else {
            const waitChangeMs = step.waitChangeMs ?? clampInt(args.waitChangeMs, 450, 0, 5000);
            results.push(await tvHttpRequest(cfg, '/act', {
              method: 'POST',
              body: {
                action: 'key',
                key: step.key,
                count: 1,
                ...(step.longPress ? { longPress: true } : {}),
                ...(step.durationMs !== undefined ? { durationMs: step.durationMs } : {}),
                waitChangeMs,
              },
            }, deps));
          }
          if (step.delayMs || intervalMs) {
            await sleepFn(step.delayMs ?? intervalMs);
          }
        }
      }
      return { content: [{ type: 'text', text: JSON.stringify({ ok: results.every(r => r.ok !== false), steps: results }, null, 2) }] };
    }

    case 'ui_tree': {
      const maxNodes = clampInt(args.maxNodes, 120, 10, 300);
      const tree = await tvHttpRequest(cfg, `/tree?maxNodes=${maxNodes}`, { method: 'GET' }, deps);
      const nodes = Array.isArray(tree.nodes) ? tree.nodes.map(compactTreeNode) : [];
      const focused = pickBestFocusedNode(nodes);
      const previewNode = tree.packageName === 'com.huawei.himovceie'
        ? nodes.find(n => n.viewId === 'com.huawei.himovceie:id/previewPlayerBlock')
        : undefined;
      lastPreviewPlayerNodeId = previewNode?.id ? String(previewNode.id) : '';
      const hint = previewNode
        ? `影视仓 DetailActivity small-window preview detected: click id="${previewNode.id}" (previewPlayerBlock) to enter fullscreen playback.`
        : undefined;
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: Boolean(tree.ok),
            awake: Boolean(tree.awake),
            a11yBound: Boolean(tree.a11yBound),
            packageName: tree.packageName ?? '',
            className: tree.className ?? '',
            windowCount: tree.windowCount ?? 0,
            ...(focused ? { focused } : {}),
            ...(hint ? { hint } : {}),
            nodeCount: nodes.length,
            nodes,
            ...(tree.error ? { error: tree.error } : {}),
          }, null, 2),
        }],
      };
    }

    case 'act': {
      const action = String(args.action ?? '').trim().toLowerCase();
      if (!['click', 'focus', 'set_text', 'scroll', 'global', 'open_uri', 'force_stop', 'wake'].includes(action)) {
        return { isError: true, content: [{ type: 'text', text: `Unsupported act action "${action}"` }] };
      }
      const waitChangeMs = clampInt(args.waitChangeMs, 1000, 0, 5000);
      const body = { action, waitChangeMs };

      if (action === 'force_stop') {
        let pkg = typeof args.package === 'string' ? args.package.trim() : '';
        if (!pkg && typeof args.app === 'string' && args.app.trim()) {
          const probe = await probeStatus(cfg, deps);
          const installed = probe.online && Array.isArray(probe.data?.apps) ? probe.data.apps : [];
          const resolved = resolveAppPackage(args.app, cfg, installed);
          if (!resolved) {
            return { isError: true, content: [{ type: 'text', text: `Could not resolve app "${args.app}" for force_stop` }] };
          }
          pkg = resolved.packageName;
        }
        if (!pkg) {
          return { isError: true, content: [{ type: 'text', text: 'force_stop requires package or app' }] };
        }
        body.package = pkg;
      } else if (action === 'click') {
        if (typeof args.clickText === 'string' && args.clickText.trim() && !args.id) {
          const tree = await tvHttpRequest(cfg, '/tree?maxNodes=180', { method: 'GET' }, deps);
          const hit = findNodeByText(tree.nodes, args.clickText);
          if (!hit) {
            return {
              isError: true,
              content: [{ type: 'text', text: `No UI node matched clickText "${args.clickText}" in current screen (${tree.packageName ?? 'unknown'}). Call ui_tree or screenshot to inspect.` }],
            };
          }
          if (hit.id !== undefined) {
            body.id = String(hit.id);
          } else if (hit.bounds && typeof hit.bounds === 'object') {
            body.x = Math.round(((hit.bounds.left ?? 0) + (hit.bounds.right ?? 0)) / 2);
            body.y = Math.round(((hit.bounds.top ?? 0) + (hit.bounds.bottom ?? 0)) / 2);
          }
        } else {
          if (args.id !== undefined) body.id = String(args.id);
          if (args.x !== undefined && args.y !== undefined) {
            body.x = Math.round(Number(args.x));
            body.y = Math.round(Number(args.y));
          }
        }
      } else if (action === 'focus') {
        if (!args.id) return { isError: true, content: [{ type: 'text', text: 'focus requires id' }] };
        body.id = String(args.id);
      } else if (action === 'set_text') {
        if (typeof args.text !== 'string') return { isError: true, content: [{ type: 'text', text: 'set_text requires text string' }] };
        if (args.id !== undefined) body.id = String(args.id);
        body.text = args.text;
        body.submit = Boolean(args.submit);
        body.clear = args.clear !== false;
        body.useIme = true;
      } else if (action === 'scroll') {
        if (args.id !== undefined) body.id = String(args.id);
        body.direction = String(args.direction ?? 'down').trim().toLowerCase();
      } else if (action === 'global') {
        if (!args.name) return { isError: true, content: [{ type: 'text', text: 'global requires name (back|home|recents|notifications|power_dialog)' }] };
        body.name = String(args.name).trim().toLowerCase();
      } else if (action === 'open_uri') {
        if (!args.uri) return { isError: true, content: [{ type: 'text', text: 'open_uri requires uri' }] };
        body.uri = String(args.uri).trim();
        if (args.package) body.package = String(args.package).trim();
      }

      const res = await tvHttpRequest(cfg, '/act', {
        method: 'POST',
        body,
        timeoutMs: Math.max(AGENT_TIMEOUT_MS, waitChangeMs + 4000),
      }, deps);
      const clickedPreviewPlayer = action === 'click'
        && (
          (lastPreviewPlayerNodeId !== '' && body.id !== undefined && String(body.id) === lastPreviewPlayerNodeId)
          || String(args.clickText ?? '').includes('全屏')
          || String(res.focusedViewId ?? '').includes('previewPlayerBlock')
        );
      if (clickedPreviewPlayer) {
        lastPreviewPlayerNodeId = '';
      }
      return {
        content: [{
          type: 'text',
          text: JSON.stringify(attachPostActionHints('act', { action, clickedPreviewPlayer }, res), null, 2),
        }],
      };
    }

    case 'screenshot': {
      const maxWidth = clampInt(args.maxWidth, 960, 320, 1920);
      const quality = clampInt(args.quality, 72, 30, 95);
      const shot = await tvHttpRequest(cfg, `/screenshot?maxWidth=${maxWidth}&quality=${quality}`, { method: 'GET', timeoutMs: 10_000 }, deps);
      if (!shot.ok || typeof shot.base64 !== 'string' || !shot.base64) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ ok: false, error: shot.error || 'Screenshot unavailable' }, null, 2) }],
        };
      }
      const { base64, ...meta } = shot;
      return {
        content: [
          { type: 'text', text: JSON.stringify(meta, null, 2) },
          { type: 'image', data: base64, mimeType: shot.mimeType || 'image/jpeg' },
        ],
      };
    }

    default:
      return {
        isError: true,
        content: [{ type: 'text', text: `Unknown TV MCP tool "${name}"` }],
      };
  }
}

/**
 * Handles one decoded MCP JSON-RPC 2.0 message and returns a response object (or null for notifications).
 */
export async function handleJsonRpcMessage(msg, deps = {}) {
  if (!msg || typeof msg !== 'object') {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  }
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
  const method = msg.method;

  // Notifications have no id and expect no reply.
  if (!hasId) {
    return null;
  }

  try {
    switch (method) {
      case 'initialize': {
        const requested = typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : DEFAULT_PROTOCOL_VERSION;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
            instructions: 'Local smart TV control via on-TV :8989 HTTP agent (v3.1) + uinput/tap helper with LX06 IR power fallback. Critical rules: (1) Always verify returned packageName/focusedText/isPlaying/changed/warning before claiming success; never claim stopped or exited while isPlaying=true. (2) In 影视仓 DetailActivity, clicking a result only opens small-window preview — also click previewPlayerBlock to enter fullscreen. (3) In Bilibili TV, exiting playback requires keys:["back","back"], and if node click has no nav change use DPAD keys + ok. (4) When asked to pick something good to watch, inspect ui_tree titles and match user preferences (search_memory if needed) instead of blindly picking the first item. Read skill "tv-control" for full SOP.',
          },
        };
      }
      case 'ping':
        return { jsonrpc: '2.0', id: msg.id, result: {} };
      case 'tools/list':
        return { jsonrpc: '2.0', id: msg.id, result: { tools: TOOL_DEFINITIONS } };
      case 'tools/call': {
        const toolName = typeof msg.params?.name === 'string' ? msg.params.name : '';
        const toolArgs = msg.params?.arguments ?? {};
        const result = await executeTvTool(toolName, toolArgs, deps);
        return { jsonrpc: '2.0', id: msg.id, result };
      }
      default:
        return {
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `Method not found: ${String(method)}` },
        };
    }
  } catch (err) {
    return {
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        isError: true,
        content: [{ type: 'text', text: errMsg(err) }],
      },
    };
  }
}

function parseCliHome(argv) {
  const idx = argv.indexOf('--home');
  if (idx >= 0 && argv[idx + 1]) return argv[idx + 1];
  return undefined;
}

function runStdioServer() {
  const homeDir = parseCliHome(process.argv.slice(2));
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = obj => {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  };
  let pending = 0;
  let stdinClosed = false;
  const maybeExit = () => {
    if (stdinClosed && pending === 0) {
      process.exit(0);
    }
  };

  rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    pending++;
    void handleJsonRpcMessage(parsed, { homeDir })
      .then(reply => {
        if (reply) send(reply);
      })
      .finally(() => {
        pending--;
        maybeExit();
      });
  });

  rl.on('close', () => {
    stdinClosed = true;
    maybeExit();
  });
}

const isMain = process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);
if (isMain) {
  runStdioServer();
}
