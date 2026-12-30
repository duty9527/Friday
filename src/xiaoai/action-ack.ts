const READ_ONLY_ACTIONS = new Set([
  'status',
  'list',
  'dashboard',
  'devices',
  'keys',
  'get',
  'query',
  'info',
  'check',
  'history',
  'sessions',
  'summary',
  'trips',
  'tracks',
  'playlists',
  'queue',
  'state',
  'monitor-status',
  'measure-status',
  'mesh',
  'geek',
  'features',
  'noon',
  'settle',
  'remind',
  'telemetry',
  'patrol',
  'scan-lan',
]);

const MUSIC_SILENT_ACTIONS = new Set(['play', 'resume', 'next', 'prev', 'volume', 'loop']);
const CONFIG_READ_ONLY_KEYS = new Set(['action', 'dryRun', 'live', 'refresh', 'verbose']);

function sanitizeSpokenAck(raw: string): string | undefined {
  let cleaned = raw
    .replace(/\[\[\s*(?:END|LISTEN|GOAL_MET:[^\]]*)\s*\]\]/gi, '')
    .replace(/\[\s*(?:END|LISTEN)\s*\]/gi, '')
    .replace(/[*`#~_>]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return undefined;
  if (cleaned.length > 36) {
    cleaned = cleaned.slice(0, 36).trim();
  }
  if (!/[。！？!?]$/.test(cleaned)) {
    cleaned += '。';
  }
  return cleaned;
}

/**
 * Determines whether a plugin invocation warrants a pre-action spoken confirmation on XiaoAI.
 * Pure read-only fast queries and non-intrusive playback controls skip the pre-ack.
 */
export function shouldEmitVoiceActionAck(
  plugin: string,
  action: string,
  args?: Record<string, unknown>,
): boolean {
  const p = plugin.trim().toLowerCase();
  const a = action.trim().toLowerCase();
  if (!p || !a) return false;

  if (p === 'camera' && a === 'presets') {
    const op = String(args?.op ?? args?.action ?? 'list').trim().toLowerCase();
    return op !== 'list';
  }
  if (p === 'music' && MUSIC_SILENT_ACTIONS.has(a)) {
    return false;
  }
  if (p === 'miot' && a === 'say') {
    return false;
  }
  if (p === 'health-scale' && a === 'measure-start') {
    return false;
  }
  if (p === 'laifen' && a === 'monitor-start') {
    return false;
  }
  if (a === 'config') {
    const keys = Object.keys(args ?? {}).filter(k => args?.[k] !== undefined && !CONFIG_READ_ONLY_KEYS.has(k));
    return keys.length > 0;
  }
  if (READ_ONLY_ACTIONS.has(a)) {
    return false;
  }
  return true;
}

function buildDefaultVoiceActionAck(
  plugin: string,
  action: string,
  args?: Record<string, unknown>,
): string {
  const p = plugin.trim().toLowerCase();
  const a = action.trim().toLowerCase();

  if (p === 'miot') {
    if (a === 'cook') return '好的，开始操作空气炸锅。';
    if (a === 'scene') return '好的，开始执行场景。';
    if (a === 'set' || a === 'action' || a === 'command') {
      if (args?.power === false || args?.on === false) return '好的，开始关闭设备。';
      if (args?.power === true || args?.on === true) return '好的，开始打开设备。';
      return '好的，开始控制设备。';
    }
    return '好的，开始控制米家设备。';
  }

  if (p === 'netlea') {
    if (args?.power === false || a === 'off') return '好的，开始关闭鱼缸灯。';
    if (args?.power === true || a === 'on') return '好的，开始打开鱼缸灯。';
    return '好的，正在调节鱼缸灯。';
  }

  if (p === 'camera') {
    if (a === 'snapshot' || a === 'analyze') return '好的，马上拍一张看看。';
    if (['ptz', 'move', 'preset', 'goto', 'presets'].includes(a)) return '好的，开始转动摄像头。';
    if (a === 'privacy') return '好的，正在切换摄像头隐私遮挡。';
    return '好的，开始操作摄像头。';
  }

  if (p === 'apple-devices') {
    if (a === 'play-sound') return '好的，马上让设备响铃。';
    if (a === 'locate') return '好的，正在定位设备。';
  }

  if (p === 'music') {
    return '好的，开始为你处理音乐。';
  }

  if (p === 'printer') {
    if (a === 'print') return '好的，开始打印。';
    return '好的，正在处理打印机。';
  }

  if (p === 'ninebot') {
    return '好的，正在操作九号电动车。';
  }

  if (p === 'laifen') {
    return '好的，正在同步牙刷状态。';
  }

  if (p === 'cs80-face') {
    return '好的，正在调整桌面副屏。';
  }

  return '好的，开始处理。';
}

export interface VoiceActionAckMeta {
  slow?: boolean;
  mutating?: boolean;
  defaultAck?: string;
}

/**
 * Resolves the spoken pre-action confirmation text for a plugin call on XiaoAI,
 * or returns `undefined` if the action should run silently until completion.
 */
export function resolveVoiceActionAckText(
  plugin: string,
  action: string,
  args?: Record<string, unknown>,
  customAck?: string,
  actionMeta?: string | VoiceActionAckMeta,
): string | undefined {
  const meta: VoiceActionAckMeta | undefined = typeof actionMeta === 'string'
    ? { defaultAck: actionMeta }
    : actionMeta;
  const forceEmit = meta?.slow === true || meta?.mutating === true;
  const forceSilent = meta?.slow === false && meta?.mutating === false;
  if (forceSilent) return undefined;
  if (!forceEmit && !shouldEmitVoiceActionAck(plugin, action, args)) {
    return undefined;
  }
  if (typeof customAck === 'string' && customAck.trim()) {
    const sanitized = sanitizeSpokenAck(customAck);
    if (sanitized) return sanitized;
  }
  if (typeof meta?.defaultAck === 'string' && meta.defaultAck.trim()) {
    const sanitized = sanitizeSpokenAck(meta.defaultAck);
    if (sanitized) return sanitized;
  }
  return buildDefaultVoiceActionAck(plugin, action, args);
}

/**
 * Resolves a concise XiaoAI pre-action spoken confirmation for mutating MCP tool calls
 * (e.g. `mcp__tv__power`, `mcp__tv__open_app`), returning undefined for read-only/fast queries.
 */
export function resolveMcpVoiceActionAckText(
  toolName: string,
  args?: Record<string, unknown>,
): string | undefined {
  const clean = toolName.trim().toLowerCase();
  if (!clean.startsWith('mcp__tv__')) return undefined;
  const action = clean.slice('mcp__tv__'.length);
  if (action === 'status' || action === 'ui_tree' || action === 'screenshot') return undefined;
  if (action === 'media') {
    const cmd = String(args?.command ?? 'status').trim().toLowerCase();
    return cmd === 'status' ? undefined : '好的，正在控制电视播放。';
  }
  if (action === 'volume') {
    const mutates = args?.level !== undefined || args?.percent !== undefined || args?.delta !== undefined || args?.mute !== undefined;
    return mutates ? '好的，正在调节电视音量。' : undefined;
  }
  if (action === 'display') {
    const mutates = args?.screenOff !== undefined
      || args?.backlight !== undefined
      || args?.pictureMode !== undefined
      || args?.colorTemp !== undefined
      || args?.eyeProtection !== undefined
      || args?.inputSource !== undefined
      || args?.audioOutput !== undefined;
    if (!mutates) return undefined;
    if (args?.screenOff === true) return '好的，正在关闭电视屏幕，保留声音播放。';
    if (args?.screenOff === false) return '好的，正在点亮电视屏幕。';
    if (args?.inputSource !== undefined) return '好的，正在切换电视信号源。';
    return '好的，正在调整电视画面设置。';
  }
  if (action === 'power') {
    const state = String(args?.state ?? '').trim().toLowerCase();
    if (state === 'off') return '好的，开始关闭电视。';
    if (state === 'on') return '好的，开始打开电视。';
    return '好的，开始切换电视电源。';
  }
  if (action === 'open_app') return '好的，开始打开电视应用。';
  if (action === 'keys' || action === 'act') return '好的，开始操作电视。';
  return undefined;
}
