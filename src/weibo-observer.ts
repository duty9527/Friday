import { constants, existsSync, openSync, readFileSync, readSync, realpathSync, closeSync, statSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, join, resolve, sep } from 'node:path';
import type { AttachmentView, OutboundMediaItem } from './view.js';
import { imageMime, MEDIA_LIMIT } from './wechat-inbound.js';

export const WEIBO_COMMENTARY_CONFIG_FILENAME = 'weibo-commentary.json';
const MAX_WEIBO_TAIL_BYTES = 512 * 1024;
const GROUP_BATCH_MERGE_WINDOW_MS = 180_000;
const GROUP_RELAY_MERGE_WINDOW_MS = 30_000;
const GROUP_CONTEXT_BEFORE_MS = 40 * 60_000;
const GROUP_CONTEXT_AFTER_MS = 3 * 60_000;
const GROUP_CONTEXT_MAX_BEFORE = 16;
const GROUP_CONTEXT_MAX_AFTER = 4;
const GROUP_RELAY_CANDIDATE_CONTEXT_MAX = 20;
const TELEGRAM_RELAY_MAX_HTML_CHARS = 3_800;
const TELEGRAM_PHOTO_MAX_BYTES = 10 * 1024 * 1024;
const TELEGRAM_DOCUMENT_MAX_BYTES = 45 * 1024 * 1024;

export interface WeiboCommentaryConfig {
  enabled: boolean;
  sourceDir: string;
  watchWeiboPosts: boolean;
  watchGroupChat: boolean;
  relayGroupChat: boolean;
  relaySettleSec: number;
  relayMaxContextMessages: number;
  relayContextWindowMin: number;
  relayAiContextFilter: boolean;
  relayContextModel?: string;
  targetSenderUids: string[];
  targetChatId: string;
  targetThreadId?: number;
  channelId?: string;
  pollIntervalSec: number;
  weiboPostSettleSec: number;
  groupchatSettleSec: number;
  minInterestScore: number;
  cooldownMinutes: number;
  maxPerHour: number;
  maxPerDay: number;
  quietStartHHMM: string;
  quietEndHHMM: string;
  maxItemAgeHours: number;
  model?: string;
}

export const DEFAULT_WEIBO_COMMENTARY_CONFIG: Readonly<WeiboCommentaryConfig> = Object.freeze({
  enabled: true,
  sourceDir: '/home/duty/weibo_cron',
  watchWeiboPosts: true,
  watchGroupChat: true,
  relayGroupChat: true,
  relaySettleSec: 15,
  relayMaxContextMessages: 6,
  relayContextWindowMin: 30,
  relayAiContextFilter: true,
  targetSenderUids: ['1401527553'],
  targetChatId: '-1003746814794',
  targetThreadId: 16,
  pollIntervalSec: 20,
  weiboPostSettleSec: 25,
  groupchatSettleSec: 90,
  minInterestScore: 0.62,
  cooldownMinutes: 20,
  maxPerHour: 2,
  maxPerDay: 8,
  quietStartHHMM: '23:30',
  quietEndHHMM: '07:30',
  maxItemAgeHours: 6,
});

export interface WeiboPostRecord {
  id: string;
  createdAtMs: number;
  createdAtRaw: string;
  author?: string;
  text: string;
  sourceUrl?: string;
  localMediaPaths: string[];
  isRetweet: boolean;
}

export interface WeiboGroupMessageRecord {
  id: string;
  timestampMs: number;
  timeRaw: string;
  date: string;
  sender: string;
  senderUid: string;
  text: string;
  msgType: string;
  downloadedMedia: string[];
  recalled: boolean;
  recalledAt?: string;
  recallText?: string;
}

export function isAutomatedGroupNotice(m: Pick<WeiboGroupMessageRecord, 'msgType' | 'sender' | 'text'>): boolean {
  if (m.msgType === 'system') return true;
  if (m.sender === '粉丝群') return true;
  return false;
}

export interface WeiboCandidate {
  source: 'weibo_post' | 'weibo_groupchat';
  itemId: string;
  itemIds: string[];
  author: string;
  authorUid?: string;
  timestampMs: number;
  timeLabel: string;
  content: string;
  isRetweet?: boolean;
  sourceUrl?: string;
  contextLines: string[];
  mediaPaths: string[];
}

export interface ValidatedWeiboImage {
  attachment: AttachmentView;
  decisionBlock: { data: string; mime_type: string };
}

const SHANGHAI_PARTS_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export function getShanghaiDateAndMinute(nowMs = Date.now()): { date: string; minuteOfDay: number } {
  const parts = SHANGHAI_PARTS_FMT.formatToParts(new Date(nowMs));
  let year = '1970';
  let month = '01';
  let day = '01';
  let hour = 0;
  let minute = 0;
  for (const part of parts) {
    if (part.type === 'year') year = part.value;
    else if (part.type === 'month') month = part.value;
    else if (part.type === 'day') day = part.value;
    else if (part.type === 'hour') hour = Number(part.value);
    else if (part.type === 'minute') minute = Number(part.value);
  }
  return { date: `${year}-${month}-${day}`, minuteOfDay: hour * 60 + minute };
}

export function parseHHMM(raw: string | undefined, fallbackMin: number): number {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(raw ?? '').trim());
  if (!m) return fallbackMin;
  return Number(m[1]) * 60 + Number(m[2]);
}

export function isInShanghaiQuietWindow(nowMs: number, startHHMM: string, endHHMM: string): boolean {
  const start = parseHHMM(startHHMM, -1);
  const end = parseHHMM(endHHMM, -1);
  if (start < 0 || end < 0 || start === end) return false;
  const { minuteOfDay } = getShanghaiDateAndMinute(nowMs);
  if (start < end) {
    return minuteOfDay >= start && minuteOfDay < end;
  }
  // Overnight quiet window, e.g. 23:30 -> 07:30
  return minuteOfDay >= start || minuteOfDay < end;
}

function clampNum(raw: unknown, min: number, max: number, fallback: number, round = true): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.max(min, Math.min(max, n));
  return round ? Math.round(clamped) : Number(clamped.toFixed(2));
}

function normalizeHHMM(raw: unknown, fallback: string): string {
  const s = String(raw ?? '').trim();
  return /^([01]\d|2[0-3]):([0-5]\d)$/.test(s) ? s : fallback;
}

/**
 * Safely read non-secret routing hints (chat_id, message_thread_id, target_uid)
 * from local weibo_cron YAML configs if present. Never parses tokens or cookies.
 */
function discoverWeiboCronDefaults(sourceDir: string): Partial<Pick<WeiboCommentaryConfig, 'targetChatId' | 'targetThreadId' | 'targetSenderUids'>> {
  const out: Partial<Pick<WeiboCommentaryConfig, 'targetChatId' | 'targetThreadId' | 'targetSenderUids'>> = {};
  for (const fname of ['config.groupchat.yaml', 'config.weibo.yaml']) {
    const filePath = join(sourceDir, fname);
    if (!existsSync(filePath)) continue;
    try {
      const content = readFileSync(filePath, 'utf8');
      if (!out.targetChatId) {
        const chatMatch = /^\s*chat_id:\s*["']?(-\d+)["']?/m.exec(content);
        if (chatMatch?.[1]) out.targetChatId = chatMatch[1];
      }
      if (out.targetThreadId === undefined) {
        const threadMatch = /^\s*message_thread_id:\s*(\d+)/m.exec(content);
        if (threadMatch?.[1]) {
          const tid = Number(threadMatch[1]);
          if (Number.isSafeInteger(tid) && tid > 0) out.targetThreadId = tid;
        }
      }
      if (!out.targetSenderUids) {
        const uidMatch = /^\s*target_uid:\s*["']?(\d+)["']?/m.exec(content);
        if (uidMatch?.[1]) out.targetSenderUids = [uidMatch[1]];
      }
    } catch {
      /* ignore unreadable optional yaml */
    }
  }
  return out;
}

export function normalizeWeiboCommentaryConfig(
  raw: unknown,
  discovered?: Partial<Pick<WeiboCommentaryConfig, 'targetChatId' | 'targetThreadId' | 'targetSenderUids'>>,
): WeiboCommentaryConfig {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const sourceDir = typeof obj.sourceDir === 'string' && obj.sourceDir.trim()
    ? resolve(obj.sourceDir.trim())
    : DEFAULT_WEIBO_COMMENTARY_CONFIG.sourceDir;
  const fallbackChat = discovered?.targetChatId || DEFAULT_WEIBO_COMMENTARY_CONFIG.targetChatId;
  const targetChatId = typeof obj.targetChatId === 'string' && /^-?\d+$/.test(obj.targetChatId.trim())
    ? obj.targetChatId.trim()
    : fallbackChat;

  let targetThreadId: number | undefined = discovered?.targetThreadId ?? DEFAULT_WEIBO_COMMENTARY_CONFIG.targetThreadId;
  if (obj.targetThreadId !== undefined) {
    if (obj.targetThreadId === null || obj.targetThreadId === '' || obj.targetThreadId === 0) {
      targetThreadId = undefined;
    } else {
      const n = Number(obj.targetThreadId);
      if (Number.isSafeInteger(n) && n > 0) targetThreadId = n;
    }
  }

  const rawUids = Array.isArray(obj.targetSenderUids)
    ? obj.targetSenderUids.map(v => String(v ?? '').trim()).filter(Boolean)
    : undefined;
  const targetSenderUids = rawUids && rawUids.length > 0
    ? [...new Set(rawUids)]
    : (discovered?.targetSenderUids?.length ? discovered.targetSenderUids : [...DEFAULT_WEIBO_COMMENTARY_CONFIG.targetSenderUids]);

  const channelId = typeof obj.channelId === 'string' && obj.channelId.trim() ? obj.channelId.trim() : undefined;
  const rawModel = typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : undefined;
  // Respect global rule: never actively pick Claude models
  const model = rawModel && !/claude/i.test(rawModel) ? rawModel : undefined;
  const rawRelayModel = typeof obj.relayContextModel === 'string' && obj.relayContextModel.trim()
    ? obj.relayContextModel.trim()
    : undefined;
  const relayContextModel = rawRelayModel && !/claude/i.test(rawRelayModel) ? rawRelayModel : undefined;

  return {
    enabled: obj.enabled !== undefined ? Boolean(obj.enabled) : DEFAULT_WEIBO_COMMENTARY_CONFIG.enabled,
    sourceDir,
    watchWeiboPosts: obj.watchWeiboPosts !== undefined ? Boolean(obj.watchWeiboPosts) : DEFAULT_WEIBO_COMMENTARY_CONFIG.watchWeiboPosts,
    watchGroupChat: obj.watchGroupChat !== undefined ? Boolean(obj.watchGroupChat) : DEFAULT_WEIBO_COMMENTARY_CONFIG.watchGroupChat,
    relayGroupChat: obj.relayGroupChat !== undefined ? Boolean(obj.relayGroupChat) : DEFAULT_WEIBO_COMMENTARY_CONFIG.relayGroupChat,
    relaySettleSec: clampNum(obj.relaySettleSec, 0, 180, DEFAULT_WEIBO_COMMENTARY_CONFIG.relaySettleSec),
    relayMaxContextMessages: clampNum(obj.relayMaxContextMessages, 0, 15, DEFAULT_WEIBO_COMMENTARY_CONFIG.relayMaxContextMessages),
    relayContextWindowMin: clampNum(obj.relayContextWindowMin, 5, 180, DEFAULT_WEIBO_COMMENTARY_CONFIG.relayContextWindowMin),
    relayAiContextFilter: obj.relayAiContextFilter !== undefined ? Boolean(obj.relayAiContextFilter) : DEFAULT_WEIBO_COMMENTARY_CONFIG.relayAiContextFilter,
    ...(relayContextModel ? { relayContextModel } : {}),
    targetSenderUids,
    targetChatId,
    ...(targetThreadId !== undefined ? { targetThreadId } : {}),
    ...(channelId ? { channelId } : {}),
    pollIntervalSec: clampNum(obj.pollIntervalSec, 15, 600, DEFAULT_WEIBO_COMMENTARY_CONFIG.pollIntervalSec),
    weiboPostSettleSec: clampNum(obj.weiboPostSettleSec, 0, 600, DEFAULT_WEIBO_COMMENTARY_CONFIG.weiboPostSettleSec),
    groupchatSettleSec: clampNum(obj.groupchatSettleSec, 0, 600, DEFAULT_WEIBO_COMMENTARY_CONFIG.groupchatSettleSec),
    minInterestScore: clampNum(obj.minInterestScore, 0.2, 0.95, DEFAULT_WEIBO_COMMENTARY_CONFIG.minInterestScore, false),
    cooldownMinutes: clampNum(obj.cooldownMinutes, 1, 720, DEFAULT_WEIBO_COMMENTARY_CONFIG.cooldownMinutes),
    maxPerHour: clampNum(obj.maxPerHour, 1, 20, DEFAULT_WEIBO_COMMENTARY_CONFIG.maxPerHour),
    maxPerDay: clampNum(obj.maxPerDay, 1, 100, DEFAULT_WEIBO_COMMENTARY_CONFIG.maxPerDay),
    quietStartHHMM: normalizeHHMM(obj.quietStartHHMM, DEFAULT_WEIBO_COMMENTARY_CONFIG.quietStartHHMM),
    quietEndHHMM: normalizeHHMM(obj.quietEndHHMM, DEFAULT_WEIBO_COMMENTARY_CONFIG.quietEndHHMM),
    maxItemAgeHours: clampNum(obj.maxItemAgeHours, 1, 72, DEFAULT_WEIBO_COMMENTARY_CONFIG.maxItemAgeHours),
    ...(model ? { model } : {}),
  };
}

export function loadWeiboCommentaryConfig(home: string): WeiboCommentaryConfig {
  const cfgPath = join(home, WEIBO_COMMENTARY_CONFIG_FILENAME);
  let raw: Record<string, unknown> = {};
  if (existsSync(cfgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(cfgPath, 'utf8')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        raw = parsed as Record<string, unknown>;
      }
    } catch {
      raw = {};
    }
  }
  const sourceDir = typeof raw.sourceDir === 'string' && raw.sourceDir.trim()
    ? resolve(raw.sourceDir.trim())
    : DEFAULT_WEIBO_COMMENTARY_CONFIG.sourceDir;
  const discovered = existsSync(sourceDir) ? discoverWeiboCronDefaults(sourceDir) : undefined;
  return normalizeWeiboCommentaryConfig(raw, discovered);
}

export function saveWeiboCommentaryConfig(home: string, patch: Partial<WeiboCommentaryConfig>): WeiboCommentaryConfig {
  const current = loadWeiboCommentaryConfig(home);
  const merged = normalizeWeiboCommentaryConfig({ ...current, ...patch });
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const cfgPath = join(home, WEIBO_COMMENTARY_CONFIG_FILENAME);
  const tmpPath = `${cfgPath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, `${JSON.stringify(merged, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmpPath, cfgPath);
  return merged;
}

function readTailLines(filePath: string, maxBytes = MAX_WEIBO_TAIL_BYTES): string[] {
  if (!existsSync(filePath)) return [];
  let fd: number | undefined;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size === 0) return [];
    const readSize = Math.min(st.size, maxBytes);
    const offset = st.size - readSize;
    const buf = Buffer.allocUnsafe(readSize);
    fd = openSync(filePath, 'r');
    const bytesRead = readSync(fd, buf, 0, readSize, offset);
    let text = buf.subarray(0, bytesRead).toString('utf8');
    if (offset > 0) {
      // Drop potentially truncated first line
      const firstNewline = text.indexOf('\n');
      text = firstNewline >= 0 ? text.slice(firstNewline + 1) : '';
    }
    return text.split(/\r?\n/).filter(l => l.trim().length > 0);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function parseShanghaiTimeMs(raw: string | undefined): number {
  const s = String(raw ?? '').trim();
  if (!s) return NaN;
  const localMatch = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})$/.exec(s);
  if (localMatch) {
    return Date.parse(`${localMatch[1]}T${localMatch[2]}+08:00`);
  }
  return Date.parse(s);
}

export function parseWeiboPostLine(line: string): WeiboPostRecord | undefined {
  try {
    const obj = JSON.parse(line) as Record<string, unknown>;
    const id = String(obj.id ?? '').trim();
    if (!id) return undefined;
    const createdAtRaw = String(obj.created_at ?? '').trim();
    const createdAtMs = parseShanghaiTimeMs(createdAtRaw);
    if (!Number.isFinite(createdAtMs)) return undefined;
    const text = String(obj.text ?? '').trim();
    const author = typeof obj.author === 'string' && obj.author.trim()
      ? obj.author.trim()
      : (typeof obj.screen_name === 'string' && obj.screen_name.trim() ? obj.screen_name.trim() : undefined);
    const sourceUrl = typeof obj.source_url === 'string' && obj.source_url.trim() ? obj.source_url.trim() : undefined;
    const localMediaPaths = Array.isArray(obj.local_media_paths)
      ? obj.local_media_paths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
      : [];
    return {
      id,
      createdAtMs,
      createdAtRaw,
      ...(author ? { author } : {}),
      text,
      ...(sourceUrl ? { sourceUrl } : {}),
      localMediaPaths,
      isRetweet: Boolean(obj.is_retweet),
    };
  } catch {
    return undefined;
  }
}

export function parseWeiboGroupLine(line: string): WeiboGroupMessageRecord | undefined {
  try {
    const obj = JSON.parse(line) as Record<string, unknown>;
    const id = String(obj.id ?? '').trim();
    if (!id) return undefined;
    const timeRaw = String(obj.time ?? '').trim();
    const timestampMs = parseShanghaiTimeMs(timeRaw);
    if (!Number.isFinite(timestampMs)) return undefined;
    const date = String(obj.date ?? timeRaw.slice(0, 10)).trim();
    const sender = String(obj.sender ?? obj.sender_uid ?? 'unknown').trim();
    const senderUid = String(obj.sender_uid ?? '').trim();
    const rawClean = typeof obj.text_clean === 'string' ? obj.text_clean.trim() : '';
    const rawMsg = typeof obj.message === 'string' ? obj.message.trim() : '';
    const text = rawClean || rawMsg;
    const msgType = String(obj.msg_type ?? 'text').trim() || 'text';
    const rawMedia = obj.downloaded_media;
    const downloadedMedia = typeof rawMedia === 'string' && rawMedia.trim()
      ? [rawMedia.trim()]
      : Array.isArray(rawMedia)
        ? rawMedia.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
        : [];
    const recalledAt = typeof obj.recalled_at === 'string' && obj.recalled_at.trim() ? obj.recalled_at.trim() : undefined;
    const recallText = typeof obj.recall_text === 'string' && obj.recall_text.trim() ? obj.recall_text.trim() : undefined;
    return {
      id,
      timestampMs,
      timeRaw,
      date,
      sender,
      senderUid,
      text,
      msgType,
      downloadedMedia,
      recalled: obj.recalled === true,
      ...(recalledAt ? { recalledAt } : {}),
      ...(recallText ? { recallText } : {}),
    };
  } catch {
    return undefined;
  }
}

function formatShanghaiTimeLabel(ms: number): string {
  const { date } = getShanghaiDateAndMinute(ms);
  const d = new Date(ms + 8 * 3600_000);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${date} ${hh}:${mm}`;
}

export interface WeiboArchiveScanResult {
  sourceAvailable: boolean;
  latestWeiboIds: string[];
  latestGroupIds: string[];
  pendingCandidates: WeiboCandidate[];
  unsettledItemIds: string[];
  latestPosts: WeiboPostRecord[];
  latestGroupMessages: WeiboGroupMessageRecord[];
}

export function scanWeiboArchives(params: {
  config: WeiboCommentaryConfig;
  seenWeiboIds: ReadonlySet<string>;
  seenGroupIds: ReadonlySet<string>;
  firstSeenAt: Readonly<Record<string, number>>;
  nowMs?: number;
  ignoreSeenAndSettle?: boolean;
}): WeiboArchiveScanResult {
  const { config, seenWeiboIds, seenGroupIds, firstSeenAt, ignoreSeenAndSettle = false } = params;
  const nowMs = params.nowMs ?? Date.now();
  const weiboFile = join(config.sourceDir, 'weibo_history.jsonl');
  const cleanHistoryDir = join(config.sourceDir, 'clean_history');
  const sourceAvailable = existsSync(weiboFile) || existsSync(cleanHistoryDir);
  if (!sourceAvailable) {
    return {
      sourceAvailable: false,
      latestWeiboIds: [],
      latestGroupIds: [],
      pendingCandidates: [],
      unsettledItemIds: [],
      latestPosts: [],
      latestGroupMessages: [],
    };
  }

  const maxAgeMs = Math.max(1, config.maxItemAgeHours) * 3600_000;
  const minAcceptedTs = nowMs - maxAgeMs;
  const postSettleMs = Math.max(0, config.weiboPostSettleSec) * 1000;
  const groupSettleMs = Math.max(0, config.groupchatSettleSec) * 1000;
  const targetUidSet = new Set(config.targetSenderUids);

  const pendingCandidates: WeiboCandidate[] = [];
  const unsettledItemIds: string[] = [];

  // 1. Scan weibo_history.jsonl
  const latestPosts: WeiboPostRecord[] = [];
  const latestWeiboIds: string[] = [];
  if (config.watchWeiboPosts && existsSync(weiboFile)) {
    const lines = readTailLines(weiboFile);
    const byId = new Map<string, WeiboPostRecord>();
    for (const line of lines) {
      const rec = parseWeiboPostLine(line);
      if (rec) byId.set(rec.id, rec);
    }
    const ordered = [...byId.values()].sort((a, b) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id));
    latestPosts.push(...ordered);
    for (const rec of ordered) latestWeiboIds.push(rec.id);

    for (const rec of ordered) {
      if (!ignoreSeenAndSettle) {
        if (seenWeiboIds.has(rec.id)) continue;
        if (rec.createdAtMs < minAcceptedTs) continue;
        const observedAt = firstSeenAt[`post:${rec.id}`] ?? nowMs;
        if (postSettleMs > 0 && nowMs - Math.max(rec.createdAtMs, observedAt) < postSettleMs) {
          unsettledItemIds.push(`post:${rec.id}`);
          continue;
        }
      }
      const uidFromUrl = rec.sourceUrl ? /weibo\.com\/(\d+)\//.exec(rec.sourceUrl)?.[1] : undefined;
      const authorUid = uidFromUrl ?? config.targetSenderUids[0];
      const author = rec.author || (authorUid === '1401527553' ? 'tombkeeper' : (authorUid ? `uid:${authorUid}` : 'weibo'));
      pendingCandidates.push({
        source: 'weibo_post',
        itemId: rec.id,
        itemIds: [rec.id],
        author,
        authorUid,
        timestampMs: rec.createdAtMs,
        timeLabel: formatShanghaiTimeLabel(rec.createdAtMs),
        content: rec.text,
        isRetweet: rec.isRetweet,
        sourceUrl: rec.sourceUrl,
        contextLines: [],
        mediaPaths: rec.localMediaPaths,
      });
    }
  }

  // 2. Scan clean_history/YYYY-MM-DD.jsonl (yesterday + today in Asia/Shanghai)
  const latestGroupMessages: WeiboGroupMessageRecord[] = [];
  const latestGroupIds: string[] = [];
  if (config.watchGroupChat && existsSync(cleanHistoryDir)) {
    const today = getShanghaiDateAndMinute(nowMs).date;
    const yesterday = getShanghaiDateAndMinute(nowMs - 86_400_000).date;
    const dayFiles = [yesterday, today].map(d => join(cleanHistoryDir, `${d}.jsonl`));
    const byId = new Map<string, WeiboGroupMessageRecord>();
    for (const file of dayFiles) {
      for (const line of readTailLines(file)) {
        const rec = parseWeiboGroupLine(line);
        if (rec) byId.set(rec.id, rec);
      }
    }
    const allMsgs = [...byId.values()].sort((a, b) => a.timestampMs - b.timestampMs || a.id.localeCompare(b.id));
    latestGroupMessages.push(...allMsgs);

    const targetMsgs = allMsgs.filter(m => !m.recalled && !isAutomatedGroupNotice(m) && targetUidSet.has(m.senderUid));
    for (const m of targetMsgs) latestGroupIds.push(m.id);

    const unseenTargets = ignoreSeenAndSettle
      ? targetMsgs
      : targetMsgs.filter(m => !seenGroupIds.has(m.id) && m.timestampMs >= minAcceptedTs);

    // Coalesce consecutive target messages within GROUP_BATCH_MERGE_WINDOW_MS into one batch
    const batches: WeiboGroupMessageRecord[][] = [];
    for (const m of unseenTargets) {
      const lastBatch = batches.at(-1);
      const lastMsg = lastBatch?.at(-1);
      if (lastBatch && lastMsg && m.timestampMs - lastMsg.timestampMs <= GROUP_BATCH_MERGE_WINDOW_MS) {
        lastBatch.push(m);
      } else {
        batches.push([m]);
      }
    }

    for (const batch of batches) {
      const firstMsg = batch[0]!;
      const lastMsg = batch.at(-1)!;
      if (!ignoreSeenAndSettle && groupSettleMs > 0 && nowMs - lastMsg.timestampMs < groupSettleMs) {
        for (const m of batch) unsettledItemIds.push(`group:${m.id}`);
        continue;
      }

      const batchIdSet = new Set(batch.map(m => m.id));
      // Keep recalled context messages (annotated as [已撤回]) because group banter often reacts directly to a just-recalled slip!
      const beforeContext = allMsgs
        .filter(m =>
          !isAutomatedGroupNotice(m)
          && !batchIdSet.has(m.id)
          && m.timestampMs <= firstMsg.timestampMs
          && firstMsg.timestampMs - m.timestampMs <= GROUP_CONTEXT_BEFORE_MS,
        )
        .slice(-GROUP_CONTEXT_MAX_BEFORE);

      const afterContext = allMsgs
        .filter(m =>
          !isAutomatedGroupNotice(m)
          && !batchIdSet.has(m.id)
          && m.timestampMs > lastMsg.timestampMs
          && m.timestampMs - lastMsg.timestampMs <= GROUP_CONTEXT_AFTER_MS,
        )
        .slice(0, GROUP_CONTEXT_MAX_AFTER);

      const formatContext = (m: WeiboGroupMessageRecord) => {
        const recallTag = m.recalled ? ' [已撤回]' : '';
        const mediaNote = m.downloadedMedia.length > 0 ? ` [附媒体:${m.downloadedMedia.map(p => basename(p)).join(',')}]` : '';
        return `[${m.timeRaw.slice(11, 16)}] ${m.sender}${recallTag}: ${m.text || `(${m.msgType})`}${mediaNote}`;
      };
      const contextLines = [
        ...beforeContext.map(formatContext),
        ...afterContext.map(m => `(后续) ${formatContext(m)}`),
      ];

      // Collect media from the target batch + up to last 4 immediately preceding context messages
      const mediaPaths: string[] = [];
      for (const m of batch) mediaPaths.push(...m.downloadedMedia);
      for (const m of beforeContext.slice(-4)) mediaPaths.push(...m.downloadedMedia);
      const uniqueMedia = [...new Set(mediaPaths)];

      const combinedText = batch
        .map(m => m.text || (m.downloadedMedia.length > 0 ? `[图片/文件: ${basename(m.downloadedMedia[0]!)}]` : ''))
        .filter(Boolean)
        .join('\n');

      pendingCandidates.push({
        source: 'weibo_groupchat',
        itemId: lastMsg.id,
        itemIds: batch.map(m => m.id),
        author: firstMsg.sender || 'tombkeeper',
        authorUid: firstMsg.senderUid,
        timestampMs: lastMsg.timestampMs,
        timeLabel: formatShanghaiTimeLabel(lastMsg.timestampMs),
        content: combinedText,
        contextLines,
        mediaPaths: uniqueMedia,
      });
    }
  }

  pendingCandidates.sort((a, b) => a.timestampMs - b.timestampMs);
  return {
    sourceAvailable: true,
    latestWeiboIds,
    latestGroupIds,
    pendingCandidates,
    unsettledItemIds,
    latestPosts,
    latestGroupMessages,
  };
}

const TRIVIAL_REACTION_RE = /^(?:[哈哈呵嘻嘿嗯哦啊噢唉诶哇呀嘛呢吧啦哟哈]+|收到|好的?|明白|确实|是的?|没错|对的?|同意|厉害|牛逼?|牛的?|赞|可以|行|OK|ok|\+1|666|233+|👍|😂|🤣|😅|🙏|👏|👀|\[[^\]]{1,8}\]|[\p{P}\p{S}\s])+$/u;

export function isTrivialWeiboCandidate(candidate: WeiboCandidate): boolean {
  const clean = candidate.content
    .replace(/\[[^\]]{1,12}\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const hasMedia = candidate.mediaPaths.length > 0;
  if (!clean && !hasMedia) return true;
  if (!hasMedia && clean.length < 6 && TRIVIAL_REACTION_RE.test(candidate.content.trim())) {
    return true;
  }
  if (!hasMedia && clean.length <= 2 && candidate.contextLines.length === 0) {
    return true;
  }
  return false;
}

/**
 * Safely resolve and validate local image paths inside `allowedRoot` (verifying realpath,
 * size <= MEDIA_LIMIT, and image magic bytes so PDFs/videos/missing files are cleanly skipped).
 */
export async function resolveSafeLocalImages(
  mediaPaths: readonly string[],
  allowedRoot: string,
  maxImages = 3,
): Promise<ValidatedWeiboImage[]> {
  if (!mediaPaths.length || !existsSync(allowedRoot)) return [];
  let realRoot: string;
  try {
    realRoot = realpathSync(allowedRoot);
  } catch {
    return [];
  }

  const out: ValidatedWeiboImage[] = [];
  for (const rawPath of mediaPaths) {
    if (out.length >= maxImages) break;
    const candidatePath = resolve(allowedRoot, rawPath);
    let realPath: string;
    try {
      realPath = realpathSync(candidatePath);
    } catch {
      continue;
    }
    if (realPath !== realRoot && !realPath.startsWith(`${realRoot}${sep}`)) {
      continue;
    }
    try {
      const handle = await open(realPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const st = await handle.stat();
        if (!st.isFile() || st.size <= 0 || st.size > MEDIA_LIMIT) continue;
        const bytes = await handle.readFile();
        const mimeType = imageMime(bytes);
        if (!mimeType) continue; // cleanly skips PDFs, videos, non-images
        out.push({
          attachment: {
            kind: 'image',
            name: basename(realPath),
            status: 'ready',
            path: realPath,
            mimeType,
            bytes: bytes.length,
          },
          decisionBlock: {
            data: bytes.toString('base64'),
            mime_type: mimeType,
          },
        });
      } finally {
        await handle.close();
      }
    } catch {
      continue;
    }
  }
  return out;
}

export interface WeiboGroupRelayBatch {
  itemId: string;
  itemIds: string[];
  author: string;
  authorUid: string;
  timestampMs: number;
  timeLabel: string;
  messages: WeiboGroupMessageRecord[];
  beforeContext: WeiboGroupMessageRecord[];
}

export interface WeiboGroupRelayScanResult {
  sourceAvailable: boolean;
  latestGroupIds: string[];
  pendingBatches: WeiboGroupRelayBatch[];
  unsettledGroupIds: string[];
}

/**
 * Scan `clean_history/YYYY-MM-DD.jsonl` independently for near-realtime groupchat relay.
 * Never skips trivial replies ("对", "哈哈") so Boss never misses a target sender's remark.
 */
export function scanWeiboGroupRelayBatches(params: {
  config: WeiboCommentaryConfig;
  relayedGroupIds: ReadonlySet<string>;
  nowMs?: number;
  ignoreRelayedAndSettle?: boolean;
}): WeiboGroupRelayScanResult {
  const { config, relayedGroupIds, ignoreRelayedAndSettle = false } = params;
  const nowMs = params.nowMs ?? Date.now();
  const cleanHistoryDir = join(config.sourceDir, 'clean_history');
  if (!existsSync(cleanHistoryDir)) {
    return {
      sourceAvailable: false,
      latestGroupIds: [],
      pendingBatches: [],
      unsettledGroupIds: [],
    };
  }

  const today = getShanghaiDateAndMinute(nowMs).date;
  const yesterday = getShanghaiDateAndMinute(nowMs - 86_400_000).date;
  const dayFiles = [yesterday, today].map(d => join(cleanHistoryDir, `${d}.jsonl`));
  const byId = new Map<string, WeiboGroupMessageRecord>();
  for (const file of dayFiles) {
    for (const line of readTailLines(file)) {
      const rec = parseWeiboGroupLine(line);
      if (rec) byId.set(rec.id, rec);
    }
  }
  const allMsgs = [...byId.values()].sort((a, b) => a.timestampMs - b.timestampMs || a.id.localeCompare(b.id));
  const targetUidSet = new Set(config.targetSenderUids);
  const targetMsgs = allMsgs.filter(m => !m.recalled && !isAutomatedGroupNotice(m) && targetUidSet.has(m.senderUid));
  const latestGroupIds = targetMsgs.map(m => m.id);

  const maxAgeMs = Math.max(1, config.maxItemAgeHours) * 3600_000;
  const minAcceptedTs = nowMs - maxAgeMs;
  const settleMs = Math.max(0, config.relaySettleSec) * 1000;
  const contextWindowMs = Math.max(5, config.relayContextWindowMin) * 60_000;

  const unseenTargets = ignoreRelayedAndSettle
    ? targetMsgs
    : targetMsgs.filter(m => !relayedGroupIds.has(m.id) && m.timestampMs >= minAcceptedTs);

  const rawBatches: WeiboGroupMessageRecord[][] = [];
  for (const m of unseenTargets) {
    const lastBatch = rawBatches.at(-1);
    const lastMsg = lastBatch?.at(-1);
    if (lastBatch && lastMsg && m.timestampMs - lastMsg.timestampMs <= GROUP_RELAY_MERGE_WINDOW_MS) {
      lastBatch.push(m);
    } else {
      rawBatches.push([m]);
    }
  }

  const pendingBatches: WeiboGroupRelayBatch[] = [];
  const unsettledGroupIds: string[] = [];

  for (const batch of rawBatches) {
    const firstMsg = batch[0]!;
    const lastMsg = batch.at(-1)!;
    if (!ignoreRelayedAndSettle && settleMs > 0 && nowMs - lastMsg.timestampMs < settleMs) {
      for (const m of batch) unsettledGroupIds.push(m.id);
      continue;
    }

    const batchIdSet = new Set(batch.map(m => m.id));
    // Preserve recalled messages inside beforeContext (annotated as [已撤回]) so replies to recalled slips stay intelligible!
    const beforeContext = allMsgs
      .filter(m =>
        !isAutomatedGroupNotice(m)
        && !batchIdSet.has(m.id)
        && m.timestampMs <= firstMsg.timestampMs
        && firstMsg.timestampMs - m.timestampMs <= contextWindowMs,
      )
      .slice(-GROUP_RELAY_CANDIDATE_CONTEXT_MAX);

    pendingBatches.push({
      itemId: lastMsg.id,
      itemIds: batch.map(m => m.id),
      author: firstMsg.sender || 'tombkeeper',
      authorUid: firstMsg.senderUid,
      timestampMs: lastMsg.timestampMs,
      timeLabel: formatShanghaiTimeLabel(lastMsg.timestampMs),
      messages: batch,
      beforeContext,
    });
  }

  return {
    sourceAvailable: true,
    latestGroupIds,
    pendingBatches,
    unsettledGroupIds,
  };
}

/**
 * Strip weibo_monitor's internal `img_<messageId>_` filename prefix when presenting attachments.
 */
export function cleanWeiboMediaFileName(rawPath: string): string {
  const base = basename(rawPath.trim());
  const cleaned = base.replace(/^img_\d+_/, '').trim();
  return cleaned || base || 'attachment';
}

export function escapeTelegramHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

const WEIBO_QUOTE_RE = /^「([\s\S]+)」\s*\r?\n(?:- ){5,}-\s*\r?\n([\s\S]+)$/;

export function parseWeiboQuoteMessage(rawText: string): { quote?: string; body: string } {
  const trimmed = rawText.trim();
  const match = WEIBO_QUOTE_RE.exec(trimmed);
  if (!match?.[1] || !match[2]) {
    return { body: trimmed };
  }
  const quote = match[1].trim();
  const body = match[2].trim();
  return quote && body ? { quote, body } : { body: trimmed };
}

export interface SafeWeiboMediaFile extends OutboundMediaItem {
  realPath: string;
  displayName: string;
  kind: 'photo' | 'document';
  bytes: number;
}

/**
 * Safely resolve local images AND documents (PDF, zip, etc.) inside `allowedRoot` for Telegram relay.
 */
export async function resolveSafeWeiboMediaFiles(
  entries: ReadonlyArray<{ path: string; caption?: string }>,
  allowedRoot: string,
  maxFiles = 4,
): Promise<SafeWeiboMediaFile[]> {
  if (!entries.length || !existsSync(allowedRoot)) return [];
  let realRoot: string;
  try {
    realRoot = realpathSync(allowedRoot);
  } catch {
    return [];
  }

  const out: SafeWeiboMediaFile[] = [];
  const seenPaths = new Set<string>();
  for (const entry of entries) {
    if (out.length >= maxFiles) break;
    const rawPath = entry.path?.trim();
    if (!rawPath) continue;
    const candidatePath = resolve(allowedRoot, rawPath);
    let realPath: string;
    try {
      realPath = realpathSync(candidatePath);
    } catch {
      continue;
    }
    if (seenPaths.has(realPath)) continue;
    if (realPath !== realRoot && !realPath.startsWith(`${realRoot}${sep}`)) {
      continue;
    }
    try {
      const handle = await open(realPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const st = await handle.stat();
        if (!st.isFile() || st.size <= 0 || st.size > TELEGRAM_DOCUMENT_MAX_BYTES) continue;
        const headBuf = Buffer.allocUnsafe(Math.min(st.size, 64));
        const { bytesRead } = await handle.read(headBuf, 0, headBuf.length, 0);
        const mime = imageMime(headBuf.subarray(0, bytesRead));
        const isPhoto = Boolean(
          mime
          && (mime === 'image/jpeg' || mime === 'image/png' || mime === 'image/webp')
          && st.size <= TELEGRAM_PHOTO_MAX_BYTES,
        );
        const displayName = cleanWeiboMediaFileName(realPath);
        seenPaths.add(realPath);
        out.push({
          path: realPath,
          realPath,
          name: displayName,
          displayName,
          kind: isPhoto ? 'photo' : 'document',
          bytes: st.size,
          ...(entry.caption ? { caption: entry.caption } : {}),
        });
      } finally {
        await handle.close();
      }
    } catch {
      continue;
    }
  }
  return out;
}

const CONTEXT_REPLY_CUE_RE = /^(?:对|对的|是的?|没错|确实|同意|赞同|不是|不对|不行|可以|行|好|好的|有道理|差不多|嗯+|哦+|啊+|哈哈+|笑死|确实如此|就是这个|这个|那个|楼上|上面|前面|图里|文件里)/u;

export interface GroupContextSelection {
  selectedContext: WeiboGroupMessageRecord[];
  mediaContextRecords: WeiboGroupMessageRecord[];
  summary?: string;
  source: 'ai' | 'heuristic' | 'none';
}

/**
 * Deterministic fallback when AI context filtering is disabled, offline, or temporarily unavailable.
 */
export function selectFallbackGroupContext(
  batch: WeiboGroupRelayBatch,
  maxContext = 6,
): GroupContextSelection {
  if (maxContext <= 0 || batch.beforeContext.length === 0) {
    return { selectedContext: [], mediaContextRecords: [], source: 'none' };
  }
  const allHaveNativeQuote = batch.messages.every(m => Boolean(parseWeiboQuoteMessage(m.text).quote));
  if (allHaveNativeQuote) {
    return { selectedContext: [], mediaContextRecords: [], source: 'heuristic' };
  }
  const combinedBody = batch.messages.map(m => parseWeiboQuoteMessage(m.text).body).join(' ').trim();
  const hasExplicitReplyCue = CONTEXT_REPLY_CUE_RE.test(combinedBody)
    || combinedBody.length <= 16
    || /[@]|这[个条篇张份]|那[个条篇张份]|上面|楼上|前面/.test(combinedBody);
  if (!hasExplicitReplyCue && combinedBody.length >= 28 && !batch.messages.some(m => m.downloadedMedia.length > 0)) {
    // Likely a self-contained new topic opener; avoid pasting unrelated group chatter
    return { selectedContext: [], mediaContextRecords: [], source: 'heuristic' };
  }

  const firstTs = batch.messages[0]!.timestampMs;
  const recentWindow = batch.beforeContext
    .filter(m => firstTs - m.timestampMs <= 15 * 60_000)
    .slice(-Math.min(maxContext, 5));
  const mediaContextRecords = recentWindow
    .slice(-3)
    .filter(m => m.downloadedMedia.length > 0)
    .slice(-2);

  return {
    selectedContext: recentWindow,
    mediaContextRecords,
    source: 'heuristic',
  };
}

function summarizeMediaInline(m: WeiboGroupMessageRecord): string {
  if (m.downloadedMedia.length === 0) return '';
  return m.downloadedMedia
    .map(p => {
      const name = cleanWeiboMediaFileName(p);
      const isImg = /\.(?:jpe?g|png|webp|gif)$/i.test(name);
      return isImg ? `[图片: ${name}]` : `[文件: ${name}]`;
    })
    .join(' ');
}

function formatMessageTextCompact(m: WeiboGroupMessageRecord, maxLen = 220): string {
  const parsed = parseWeiboQuoteMessage(m.text);
  const mediaNote = summarizeMediaInline(m);
  const rawBody = parsed.body.replace(/\s+/g, ' ').trim();
  const isMediaPlaceholder = rawBody === '分享图片' || rawBody === '分享文件';
  let text = '';
  if (parsed.quote) {
    const qShort = parsed.quote.replace(/\s+/g, ' ').trim().slice(0, 72);
    text = `「${qShort}${parsed.quote.length > 72 ? '…' : ''}」↪ ${rawBody}`;
  } else if (isMediaPlaceholder && mediaNote) {
    text = mediaNote;
  } else if (rawBody && mediaNote) {
    text = `${rawBody} ${mediaNote}`;
  } else {
    text = rawBody || mediaNote || `(${m.msgType})`;
  }
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
}

export interface FormattedGroupRelayPayload {
  telegramHtml: string;
  plainText: string;
}

/**
 * Render a relayed Weibo groupchat batch into:
 * 1) Telegram HTML with `<blockquote expandable>` for filtered context (guaranteed balanced & <= 3800 chars)
 * 2) Clean plain text for Friday Web UI, conversation history, Router follow-up context, and fallback.
 */
export function formatGroupRelayTelegramPayload(params: {
  batch: WeiboGroupRelayBatch;
  selectedContext: readonly WeiboGroupMessageRecord[];
  contextSummary?: string;
  attachedMediaCount?: number;
}): FormattedGroupRelayPayload {
  const { batch, selectedContext, contextSummary } = params;
  const hhmm = batch.timeLabel.slice(-5);
  const headerHtml = `<b>#群聊 · ${escapeTelegramHtml(batch.author)}</b>  <code>${escapeTelegramHtml(hhmm)}</code>`;
  const headerPlain = `#群聊 · ${batch.author} (${batch.timeLabel})`;

  const bodyHtmlParts: string[] = [];
  const bodyPlainParts: string[] = [];

  for (const m of batch.messages) {
    const parsed = parseWeiboQuoteMessage(m.text);
    const mediaNote = summarizeMediaInline(m);
    const bodyClean = parsed.body.trim();
    const isMediaPlaceholder = bodyClean === '分享图片' || bodyClean === '分享文件';

    if (parsed.quote) {
      const q = parsed.quote.slice(0, 500);
      bodyHtmlParts.push(`<blockquote>${escapeTelegramHtml(q)}</blockquote>\n${escapeTelegramHtml(bodyClean)}`);
      bodyPlainParts.push(`> ${q}\n${bodyClean}`);
    } else if (isMediaPlaceholder && mediaNote) {
      bodyHtmlParts.push(escapeTelegramHtml(mediaNote));
      bodyPlainParts.push(mediaNote);
    } else if (bodyClean && mediaNote) {
      bodyHtmlParts.push(`${escapeTelegramHtml(bodyClean)}\n<i>${escapeTelegramHtml(mediaNote)}</i>`);
      bodyPlainParts.push(`${bodyClean}\n${mediaNote}`);
    } else {
      const fallbackLine = bodyClean || mediaNote || `(${m.msgType})`;
      bodyHtmlParts.push(escapeTelegramHtml(fallbackLine));
      bodyPlainParts.push(fallbackLine);
    }
  }

  let mainHtml = `${headerHtml}\n${bodyHtmlParts.join('\n')}`;
  if (mainHtml.length > TELEGRAM_RELAY_MAX_HTML_CHARS - 200) {
    mainHtml = `${headerHtml}\n${escapeTelegramHtml(bodyPlainParts.join('\n').slice(0, 2800))}…`;
  }
  const mainPlain = `${headerPlain}\n${bodyPlainParts.join('\n')}`;

  const cleanSummary = contextSummary?.replace(/\s+/g, ' ').trim().slice(0, 100) || '';
  if (selectedContext.length === 0 && !cleanSummary) {
    return { telegramHtml: mainHtml, plainText: mainPlain };
  }

  const buildContextBlocks = (ctxItems: readonly WeiboGroupMessageRecord[], maxLineLen: number) => {
    const htmlLines: string[] = [
      `💬 <b>相关上下文</b>${ctxItems.length > 0 ? `（${ctxItems.length} 条）` : ''}`,
    ];
    const plainLines: string[] = [
      `--- 相关上下文${ctxItems.length > 0 ? `（${ctxItems.length} 条）` : ''} ---`,
    ];
    if (cleanSummary) {
      htmlLines.push(`<i>背景：${escapeTelegramHtml(cleanSummary)}</i>`);
      plainLines.push(`背景：${cleanSummary}`);
    }
    for (const cm of ctxItems) {
      const cmTime = cm.timeRaw.slice(11, 16) || formatShanghaiTimeLabel(cm.timestampMs).slice(-5);
      const lineText = formatMessageTextCompact(cm, maxLineLen);
      const recallHtml = cm.recalled ? ' <i>[已撤回]</i>' : '';
      const recallPlain = cm.recalled ? ' [已撤回]' : '';
      htmlLines.push(`[${escapeTelegramHtml(cmTime)}] <b>${escapeTelegramHtml(cm.sender)}</b>${recallHtml}：${escapeTelegramHtml(lineText)}`);
      plainLines.push(`[${cmTime}] ${cm.sender}${recallPlain}: ${lineText}`);
    }
    return {
      html: `<blockquote expandable>${htmlLines.join('\n')}</blockquote>`,
      plain: plainLines.join('\n'),
    };
  };

  let ctxSlice = [...selectedContext];
  let maxLineLen = 200;
  let rendered = buildContextBlocks(ctxSlice, maxLineLen);
  while (`${mainHtml}\n\n${rendered.html}`.length > TELEGRAM_RELAY_MAX_HTML_CHARS && (ctxSlice.length > 1 || maxLineLen > 80)) {
    if (maxLineLen > 100) {
      maxLineLen = Math.max(80, maxLineLen - 40);
    } else {
      ctxSlice = ctxSlice.slice(1);
    }
    rendered = buildContextBlocks(ctxSlice, maxLineLen);
  }

  const telegramHtml = `${mainHtml}\n\n${rendered.html}`.length <= TELEGRAM_RELAY_MAX_HTML_CHARS
    ? `${mainHtml}\n\n${rendered.html}`
    : mainHtml;
  const plainText = `${mainPlain}\n\n${rendered.plain}`;
  return { telegramHtml, plainText };
}
