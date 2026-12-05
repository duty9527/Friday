import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, extname, join, resolve, sep } from 'node:path';
import {
  clampInt,
  ensurePrivateDir,
  readJsonSafe,
  writeJsonAtomic,
} from '../_shared/config-store.mjs';
import {
  discoverOptionalXiaoaiSshFromSqlite,
  execSshText,
  shellQuote,
} from '../_shared/ssh.mjs';

export const PERSON_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const REF_FILE_RE = /^[A-Za-z0-9._-]{1,120}\.(?:jpg|jpeg|png|webp)$/i;
export const MAX_REFS_PER_PERSON = 3;
export const MAX_REF_BYTES = 8 * 1024 * 1024;
const DEFAULT_GOOGLE_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
const FALLBACK_VISION_MODELS = ['gemini-3.8-flash', 'gemini-3.5-flash', 'gemini-4-hydrogen'];

/**
 * @typedef {{ id: string; name: string; role: 'owner' | 'member'; enabled: boolean }} GreeterPerson
 * @typedef {{
 *   enabled: boolean;
 *   cameraId: string;
 *   quietStart: string;
 *   quietEnd: string;
 *   awayResetMinutes: number;
 *   verifyCooldownSec: number;
 *   minConfidence: number;
 *   xiaoaiEnabled: boolean;
 *   cs80Enabled: boolean;
 *   people: GreeterPerson[];
 * }} GreeterConfig
 * @typedef {{ lastSeenAt: number; lastGreetedAt: number; lastGreetedDate: string; armed: boolean }} PersonGreeterState
 * @typedef {{
 *   lastMotionAt: number;
 *   lastCheckAt: number;
 *   lastEvent: Record<string, unknown> | null;
 *   people: Record<string, PersonGreeterState>;
 * }} GreeterState
 */

/** @type {readonly GreeterPerson[]} */
export const DEFAULT_GREETER_PEOPLE = Object.freeze([
  { id: 'boss', name: '老板', role: 'owner', enabled: true },
  { id: 'guodandan', name: '郭蛋蛋', role: 'member', enabled: true },
]);

/** @type {Readonly<GreeterConfig>} */
export const DEFAULT_GREETER_CONFIG = Object.freeze({
  enabled: true,
  cameraId: '',
  quietStart: '23:30',
  quietEnd: '07:00',
  awayResetMinutes: 120,
  verifyCooldownSec: 120,
  minConfidence: 0.75,
  xiaoaiEnabled: true,
  cs80Enabled: true,
  people: /** @type {GreeterPerson[]} */ (/** @type {unknown} */ (DEFAULT_GREETER_PEOPLE)),
});

/**
 * Validate and normalize `HH:MM`.
 * @param {unknown} raw
 * @param {string} fallback
 * @returns {string}
 */
export function normalizeHm(raw, fallback) {
  const s = String(raw ?? '').trim();
  const m = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (!m) return fallback;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (!Number.isInteger(h) || !Number.isInteger(mi) || h < 0 || h > 23 || mi < 0 || mi > 59) {
    return fallback;
  }
  return `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}`;
}

/**
 * @param {unknown} raw
 * @returns {GreeterPerson}
 */
export function normalizeGreeterPerson(raw) {
  const obj = /** @type {Record<string, any>} */ (raw && typeof raw === 'object' ? raw : {});
  const id = String(obj.id ?? '').trim().toLowerCase();
  if (!PERSON_ID_RE.test(id)) {
    throw new Error(`Invalid person id "${id}" (use lowercase letters, digits, - or _)`);
  }
  const name = String(obj.name ?? id).trim().slice(0, 32) || id;
  const role = obj.role === 'owner' ? 'owner' : 'member';
  const enabled = obj.enabled !== false;
  return { id, name, role, enabled };
}

/**
 * @param {unknown} raw
 * @returns {GreeterConfig}
 */
export function normalizeGreeterConfig(raw) {
  const obj = /** @type {Record<string, any>} */ (raw && typeof raw === 'object' ? raw : {});
  /** @type {GreeterPerson[]} */
  const people = [];
  if (Array.isArray(obj.people)) {
    const seen = new Set();
    for (const item of obj.people) {
      try {
        const p = normalizeGreeterPerson(item);
        if (seen.has(p.id)) continue;
        seen.add(p.id);
        people.push(p);
      } catch {
        /* skip malformed person */
      }
    }
  } else {
    for (const p of DEFAULT_GREETER_PEOPLE) {
      people.push({ ...p });
    }
  }

  const confNum = Number(obj.minConfidence);
  const minConfidence = Number.isFinite(confNum)
    ? Math.max(0.4, Math.min(0.98, Math.round(confNum * 100) / 100))
    : DEFAULT_GREETER_CONFIG.minConfidence;

  return {
    enabled: obj.enabled !== undefined ? Boolean(obj.enabled) : DEFAULT_GREETER_CONFIG.enabled,
    cameraId: String(obj.cameraId ?? '').trim().toLowerCase(),
    quietStart: normalizeHm(obj.quietStart, DEFAULT_GREETER_CONFIG.quietStart),
    quietEnd: normalizeHm(obj.quietEnd, DEFAULT_GREETER_CONFIG.quietEnd),
    awayResetMinutes: clampInt(obj.awayResetMinutes, 5, 1440) ?? DEFAULT_GREETER_CONFIG.awayResetMinutes,
    verifyCooldownSec: clampInt(obj.verifyCooldownSec, 15, 3600) ?? DEFAULT_GREETER_CONFIG.verifyCooldownSec,
    minConfidence,
    xiaoaiEnabled: obj.xiaoaiEnabled !== undefined ? Boolean(obj.xiaoaiEnabled) : DEFAULT_GREETER_CONFIG.xiaoaiEnabled,
    cs80Enabled: obj.cs80Enabled !== undefined ? Boolean(obj.cs80Enabled) : DEFAULT_GREETER_CONFIG.cs80Enabled,
    people,
  };
}

/**
 * Format local YYYY-MM-DD key.
 * @param {Date} [nowDate]
 * @returns {string}
 */
export function localDateKey(nowDate = new Date()) {
  const y = nowDate.getFullYear();
  const m = String(nowDate.getMonth() + 1).padStart(2, '0');
  const d = String(nowDate.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Check whether nowDate falls in [quietStart, quietEnd) local time (handles midnight wrap).
 * @param {Date} nowDate
 * @param {string} quietStart
 * @param {string} quietEnd
 * @returns {boolean}
 */
export function isWithinQuietHours(nowDate, quietStart, quietEnd) {
  const sStr = normalizeHm(quietStart, '');
  const eStr = normalizeHm(quietEnd, '');
  if (!sStr || !eStr) return false;
  const [sh, sm] = sStr.split(':').map(Number);
  const [eh, em] = eStr.split(':').map(Number);
  const startMin = sh * 60 + sm;
  const endMin = eh * 60 + em;
  if (startMin === endMin) return false;
  const curMin = nowDate.getHours() * 60 + nowDate.getMinutes();
  if (startMin < endMin) {
    return curMin >= startMin && curMin < endMin;
  }
  return curMin >= startMin || curMin < endMin;
}

/**
 * @param {string} pluginDataDir
 * @returns {GreeterState}
 */
export function loadGreeterState(pluginDataDir) {
  const statePath = join(pluginDataDir, 'greeter-state.json');
  const raw = readJsonSafe(statePath, /** @type {Record<string, any>} */ ({}));
  /** @type {Record<string, PersonGreeterState>} */
  const people = {};
  if (raw?.people && typeof raw.people === 'object') {
    for (const [id, st] of Object.entries(raw.people)) {
      if (!PERSON_ID_RE.test(id) || !st || typeof st !== 'object') continue;
      people[id] = {
        lastSeenAt: Number.isFinite(Number(st.lastSeenAt)) ? Number(st.lastSeenAt) : 0,
        lastGreetedAt: Number.isFinite(Number(st.lastGreetedAt)) ? Number(st.lastGreetedAt) : 0,
        lastGreetedDate: typeof st.lastGreetedDate === 'string' ? st.lastGreetedDate : '',
        armed: st.armed !== undefined ? Boolean(st.armed) : true,
      };
    }
  }
  return {
    lastMotionAt: Number.isFinite(Number(raw?.lastMotionAt)) ? Number(raw.lastMotionAt) : 0,
    lastCheckAt: Number.isFinite(Number(raw?.lastCheckAt)) ? Number(raw.lastCheckAt) : 0,
    lastEvent: raw?.lastEvent && typeof raw.lastEvent === 'object' ? raw.lastEvent : null,
    people,
  };
}

/**
 * @param {string} pluginDataDir
 * @param {GreeterState} state
 */
export function saveGreeterState(pluginDataDir, state) {
  ensurePrivateDir(pluginDataDir);
  writeJsonAtomic(join(pluginDataDir, 'greeter-state.json'), state, { mode: 0o600 });
}

/**
 * Determine which enrolled people are currently eligible to be greeted.
 * @param {GreeterConfig} greeterCfg
 * @param {GreeterState} state
 * @param {Record<string, number>} refCounts
 * @param {Date} [nowDate]
 * @returns {Array<GreeterPerson & { reason: 'first_today' | 'away_return' | 'armed' }>}
 */
export function computeEligiblePeople(greeterCfg, state, refCounts, nowDate = new Date()) {
  const nowMs = nowDate.getTime();
  const today = localDateKey(nowDate);
  const awayMs = Math.max(5, Number(greeterCfg.awayResetMinutes ?? 120)) * 60_000;
  const globalAway = state.lastMotionAt > 0 && nowMs - state.lastMotionAt >= awayMs;

  /** @type {Array<GreeterPerson & { reason: 'first_today' | 'away_return' | 'armed' }>} */
  const eligible = [];
  for (const p of greeterCfg.people) {
    if (!p.enabled) continue;
    if ((refCounts[p.id] ?? 0) <= 0) continue;
    const ps = state.people[p.id] ?? { lastSeenAt: 0, lastGreetedAt: 0, lastGreetedDate: '', armed: true };
    const firstToday = ps.lastGreetedDate !== today;
    const awayReturned = globalAway || (ps.lastSeenAt > 0 && nowMs - ps.lastSeenAt >= awayMs);
    if (firstToday) {
      eligible.push({ ...p, reason: 'first_today' });
    } else if (awayReturned) {
      eligible.push({ ...p, reason: 'away_return' });
    } else if (ps.armed) {
      eligible.push({ ...p, reason: 'armed' });
    }
  }
  return eligible;
}

/**
 * Detect image MIME type from magic header bytes.
 * @param {Buffer} buf
 * @returns {{ mime: string; ext: '.jpg' | '.png' | '.webp' } | null}
 */
export function detectRefImageType(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: 'image/jpeg', ext: '.jpg' };
  }
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { mime: 'image/png', ext: '.png' };
  }
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mime: 'image/webp', ext: '.webp' };
  }
  return null;
}

/**
 * List reference images for a person.
 * @param {string} pluginDataDir
 * @param {string} personId
 * @returns {Array<{ personId: string; filename: string; mime: string; sizeBytes: number; mtimeMs: number; fullPath: string }>}
 */
export function listPersonRefs(pluginDataDir, personId) {
  if (!PERSON_ID_RE.test(personId)) {
    throw new Error(`Invalid personId: ${personId}`);
  }
  const dir = join(resolve(pluginDataDir), 'person-refs', personId);
  if (!existsSync(dir)) return [];
  const entries = readdirSync(dir, { withFileTypes: true });
  const out = [];
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink() || !REF_FILE_RE.test(entry.name)) continue;
    const fullPath = join(dir, entry.name);
    let st;
    try {
      st = lstatSync(fullPath);
    } catch {
      continue;
    }
    if (!st.isFile() || st.isSymbolicLink()) continue;
    const ext = extname(entry.name).toLowerCase();
    const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    out.push({
      personId,
      filename: entry.name,
      mime,
      sizeBytes: st.size,
      mtimeMs: st.mtimeMs,
      fullPath,
    });
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out;
}

/**
 * Save a reference image for a person (up to MAX_REFS_PER_PERSON).
 * @param {string} pluginDataDir
 * @param {string} personId
 * @param {Buffer} bytes
 * @param {string} [label]
 */
export function savePersonRef(pluginDataDir, personId, bytes, label = '') {
  if (!PERSON_ID_RE.test(personId)) {
    throw new Error(`Invalid personId: ${personId}`);
  }
  if (!Buffer.isBuffer(bytes) || bytes.length < 32 || bytes.length > MAX_REF_BYTES) {
    throw new Error('参考照文件大小必须在 32B 到 8MB 之间');
  }
  const detected = detectRefImageType(bytes);
  if (!detected) {
    throw new Error('仅支持 JPG / PNG / WebP 格式的参考照');
  }

  const existing = listPersonRefs(pluginDataDir, personId);
  if (existing.length >= MAX_REFS_PER_PERSON) {
    throw new Error(`每人最多保留 ${MAX_REFS_PER_PERSON} 张参考照，请先删除一张旧照片后再录入`);
  }

  const root = join(resolve(pluginDataDir), 'person-refs');
  const personDir = join(root, personId);
  ensurePrivateDir(resolve(pluginDataDir));
  ensurePrivateDir(root);
  ensurePrivateDir(personDir);

  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const cleanLabel = String(label ?? '')
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 24);
  let filename = cleanLabel ? `ref-${stamp}-${cleanLabel}${detected.ext}` : `ref-${stamp}${detected.ext}`;
  let idx = 1;
  while (existsSync(join(personDir, filename)) && idx < 50) {
    filename = `ref-${stamp}-${idx}${detected.ext}`;
    idx += 1;
  }

  const fullPath = join(personDir, filename);
  writeFileSync(fullPath, bytes, { mode: 0o600 });
  try {
    chmodSync(fullPath, 0o600);
  } catch {
    /* ignore */
  }
  return {
    personId,
    filename,
    mime: detected.mime,
    sizeBytes: bytes.length,
    fullPath,
  };
}

/**
 * Delete a reference image for a person.
 * @param {string} pluginDataDir
 * @param {string} personId
 * @param {string} filename
 */
export function deletePersonRef(pluginDataDir, personId, filename) {
  if (!PERSON_ID_RE.test(personId)) throw new Error(`Invalid personId: ${personId}`);
  const cleanName = basename(String(filename ?? '').trim());
  if (!REF_FILE_RE.test(cleanName)) throw new Error(`Invalid ref filename: ${filename}`);

  const personDir = resolve(pluginDataDir, 'person-refs', personId);
  const target = resolve(personDir, cleanName);
  if (!target.startsWith(`${personDir}${sep}`) || !existsSync(target)) {
    throw new Error(`参考照不存在: ${cleanName}`);
  }
  const st = lstatSync(target);
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new Error('Refusing non-regular ref file');
  }
  unlinkSync(target);
  return { deleted: true, personId, filename: cleanName };
}

/**
 * Extract structured JSON from Gemini's vision response.
 * @param {string} rawText
 * @returns {{ matched: Array<{ id: string; confidence: number; sceneNote: string }>; greeting: string }}
 */
export function parseGreeterVisionJson(rawText) {
  const cleaned = String(rawText ?? '').trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(cleaned);
  const candidate = fenced ? fenced[1].trim() : cleaned;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) {
    throw new Error('Vision response did not contain JSON');
  }
  const parsed = /** @type {Record<string, any>} */ (JSON.parse(candidate.slice(start, end + 1)));
  /** @type {Array<{ id: string; confidence: number; sceneNote: string }>} */
  const matched = [];
  if (Array.isArray(parsed.matched)) {
    for (const item of parsed.matched) {
      if (!item || typeof item !== 'object') continue;
      const id = String(item.id ?? '').trim().toLowerCase();
      const conf = Number(item.confidence);
      if (!PERSON_ID_RE.test(id) || !Number.isFinite(conf)) continue;
      matched.push({
        id,
        confidence: Math.max(0, Math.min(1, conf)),
        sceneNote: String(item.sceneNote ?? '').trim().slice(0, 120),
      });
    }
  }
  const greeting = String(parsed.greeting ?? '')
    .replace(/[*_`#[\]()]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return { matched, greeting };
}

/**
 * Downscale JPEG to max 1280px wide for fast reference storage / vision inference.
 * @param {Buffer} jpegBytes
 * @param {number} [maxWidth]
 * @returns {Promise<Buffer>}
 */
export async function resizeJpegForRef(jpegBytes, maxWidth = 1280) {
  try {
    const out = await new Promise((resolveOut, rejectOut) => {
      const child = spawn(
        'ffmpeg',
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-f',
          'image2pipe',
          '-i',
          'pipe:0',
          '-vf',
          `scale='min(${maxWidth},iw)':-2`,
          '-f',
          'image2',
          '-c:v',
          'mjpeg',
          '-q:v',
          '3',
          'pipe:1',
        ],
        { stdio: ['pipe', 'pipe', 'ignore'] },
      );
      /** @type {Buffer[]} */
      const chunks = [];
      let total = 0;
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        rejectOut(new Error('ffmpeg resize timeout'));
      }, 8_000);
      timer.unref?.();
      child.stdout.on('data', chunk => {
        total += chunk.length;
        if (total <= 6 * 1024 * 1024) chunks.push(chunk);
      });
      child.once('error', err => {
        clearTimeout(timer);
        rejectOut(err);
      });
      child.once('exit', code => {
        clearTimeout(timer);
        if (code === 0) resolveOut(Buffer.concat(chunks));
        else rejectOut(new Error(`ffmpeg exited ${code}`));
      });
      child.stdin.on('error', () => {});
      child.stdin.end(jpegBytes);
    });
    if (Buffer.isBuffer(out) && out.length > 256) return out;
  } catch {
    /* keep original */
  }
  return jpegBytes;
}

/**
 * Decode a JPEG into a 32x18 grayscale buffer (576 bytes) for ultra-cheap local motion check.
 * @param {Buffer} jpegBytes
 * @returns {Promise<Buffer | null>}
 */
export async function computeLumaGridFromJpeg(jpegBytes) {
  try {
    const out = await new Promise((resolveOut, rejectOut) => {
      const child = spawn(
        'ffmpeg',
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-f',
          'image2pipe',
          '-i',
          'pipe:0',
          '-vf',
          'scale=32:18,format=gray',
          '-f',
          'rawvideo',
          'pipe:1',
        ],
        { stdio: ['pipe', 'pipe', 'ignore'] },
      );
      /** @type {Buffer[]} */
      const chunks = [];
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        rejectOut(new Error('ffmpeg luma timeout'));
      }, 4_000);
      timer.unref?.();
      child.stdout.on('data', chunk => chunks.push(chunk));
      child.once('error', err => {
        clearTimeout(timer);
        rejectOut(err);
      });
      child.once('exit', code => {
        clearTimeout(timer);
        if (code === 0) resolveOut(Buffer.concat(chunks));
        else rejectOut(new Error(`ffmpeg luma exited ${code}`));
      });
      child.stdin.on('error', () => {});
      child.stdin.end(jpegBytes);
    });
    return Buffer.isBuffer(out) && out.length === 32 * 18 ? out : null;
  } catch {
    return null;
  }
}

/**
 * Compute mean absolute pixel difference between two equal-sized grayscale buffers.
 * @param {Buffer} a
 * @param {Buffer} b
 * @returns {number}
 */
export function computeGridDiff(a, b) {
  if (!a || !b || a.length === 0 || a.length !== b.length) return 0;
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) {
    sum += Math.abs(a[i] - b[i]);
  }
  return sum / a.length;
}

/**
 * Identify enrolled people in the live frame and compose a natural F.R.I.D.A.Y. greeting.
 * @param {{
 *   apiKey: string;
 *   baseUrl: string;
 *   model: string;
 *   currentJpeg: Buffer;
 *   peopleWithRefs: Array<{ id: string; name: string; role: string; reason?: string; refs: Array<{ mime: string; bytes: Buffer }> }>;
 *   nowDate?: Date;
 *   minConfidence?: number;
 *   fetchFn?: typeof fetch;
 * }} params
 */
export async function identifyAndComposeGreeting(params) {
  const fetchFn = params.fetchFn ?? globalThis.fetch;
  const nowDate = params.nowDate ?? new Date();
  const minConfidence = Number.isFinite(params.minConfidence) ? Number(params.minConfidence) : 0.75;
  const timeStr = `${String(nowDate.getHours()).padStart(2, '0')}:${String(nowDate.getMinutes()).padStart(2, '0')}`;

  /** @type {Array<Record<string, unknown>>} */
  const parts = [];
  for (const person of params.peopleWithRefs) {
    if (!person.refs.length) continue;
    parts.push({
      text: `参考人物【${person.name}】(id=${person.id}, reason=${person.reason || 'armed'}) 的参考照片如下：`,
    });
    for (const ref of person.refs.slice(0, MAX_REFS_PER_PERSON)) {
      parts.push({
        inline_data: {
          mime_type: ref.mime,
          data: ref.bytes.toString('base64'),
        },
      });
    }
  }

  parts.push({ text: `当前客厅监控实时画面（当前时间 ${timeStr}）：` });
  parts.push({
    inline_data: {
      mime_type: 'image/jpeg',
      data: params.currentJpeg.toString('base64'),
    },
  });

  const personRoster = params.peopleWithRefs
    .map(p => `- id="${p.id}", name="${p.name}" (${p.reason || 'armed'})`)
    .join('\n');

  parts.push({
    text: `你是家庭 AI 管家 F.R.I.D.A.Y.。请比对上面的参考照与“当前客厅监控实时画面”，判断画面里是否出现了以下已录入人员：
${personRoster}

严格要求：
1. 只有能清晰辨认为某位参考人物本人时才列入 matched（拿不准、背影完全看不清或只是路人请勿列入）。
2. 为命中人员生成 1 句简短自然的中文口语问候 greeting（最多 24 个汉字，称呼必须严格使用对方的 name，如“老板”或“郭蛋蛋”；如果两人都在画面里则自然合并成一句；不要带 Markdown、括号或表情符号，适合智能音箱直接朗读；可根据时间 ${timeStr} 或画面状态比如刚回来/在忙自然寒暄）。
3. 如果 matched 为空，greeting 设为空字符串 ""。
4. 仅输出纯 JSON，不要任何多余解释：
{"matched":[{"id":"boss","confidence":0.92,"sceneNote":"坐在沙发前"}],"greeting":"老板，回来啦"}`,
  });

  const cleanBase = String(params.baseUrl || DEFAULT_GOOGLE_BASE_URL).trim().replace(/\/+$/, '');
  const prefix = /\/v\d+(?:alpha|beta)?$/i.test(cleanBase) ? cleanBase : `${cleanBase}/v1beta`;
  const candidates = [params.model, ...FALLBACK_VISION_MODELS].filter(
    (m, idx, arr) => Boolean(m) && arr.indexOf(m) === idx,
  );

  let lastErr = 'Vision request failed';
  for (const model of candidates) {
    const endpoint = `${prefix}/models/${encodeURIComponent(model)}:generateContent`;
    const res = await fetchFn(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': params.apiKey,
      },
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: { temperature: 0.2, maxOutputTokens: 400 },
      }),
      signal: AbortSignal.timeout(25_000),
    });

    if (res.status === 404) {
      lastErr = `Model ${model} returned 404`;
      continue;
    }
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Vision API HTTP ${res.status}: ${txt.slice(0, 200)}`);
    }
    const payload = /** @type {Record<string, any>} */ (await res.json());
    const respParts = payload?.candidates?.[0]?.content?.parts;
    const rawText = Array.isArray(respParts)
      ? respParts.map(p => (typeof p?.text === 'string' ? p.text : '')).join('').trim()
      : '';
    const parsed = parseGreeterVisionJson(rawText);
    const allowedIds = new Set(params.peopleWithRefs.map(p => p.id));
    const matched = parsed.matched.filter(m => allowedIds.has(m.id) && m.confidence >= minConfidence);
    return {
      model,
      matched,
      greeting: matched.length > 0 ? parsed.greeting : '',
    };
  }
  throw new Error(lastErr);
}

/**
 * Speak greeting via local XiaoAI speaker (LX06) over SSH.
 * @param {string} greetingText
 * @param {{ homeDir?: string; env?: Record<string, string | undefined>; execSshFn?: typeof execSshText }} [options]
 */
export async function speakViaXiaoai(greetingText, options = {}) {
  const text = String(greetingText ?? '').trim();
  if (!text) return { ok: false, reason: 'empty greeting' };
  const discovered = discoverOptionalXiaoaiSshFromSqlite(
    { homeDir: options.homeDir, env: options.env },
    'lx06',
  );
  if (!discovered?.target) {
    return { ok: false, reason: '未发现可用的小爱音箱 SSH 目标' };
  }
  const execFn = options.execSshFn ?? execSshText;
  const payload = JSON.stringify({ text, save: 0 });
  const cmd = `ubus call mibrain text_to_speech ${shellQuote(payload)} >/dev/null 2>&1 || /usr/sbin/tts_play.sh ${shellQuote(text)}`;
  const res = await execFn(discovered.target, cmd, { timeoutMs: 12_000 });
  if (res.code !== 0) {
    return { ok: false, reason: res.stderr.trim() || `exit=${res.code}` };
  }
  return { ok: true, targetId: discovered.target.id };
}

/**
 * Trigger happy expression and greeting banner on local CS80 companion face daemon.
 * @param {string} greetingText
 * @param {{ fetchFn?: typeof fetch; cs80Url?: string }} [options]
 */
export async function expressViaCs80(greetingText, options = {}) {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const baseUrl = String(options.cs80Url || 'http://127.0.0.1:8788').replace(/\/+$/, '');
  try {
    const res = await fetchFn(`${baseUrl}/api/control`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'express',
        expr: 'happy',
        poke: 'bounce',
        holdSec: 12,
        text: greetingText,
      }),
      signal: AbortSignal.timeout(4_000),
    });
    return { ok: res.ok, status: res.status };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}
