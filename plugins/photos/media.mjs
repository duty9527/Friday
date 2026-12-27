import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import {
  DEFAULT_PREVIEW_MAX_EDGE,
  DEFAULT_THUMB_MAX_EDGE,
  DEFAULT_THUMB_QUALITY,
  LIVE_VIDEO_EXTS,
  SUPPORTED_IMAGE_EXTS,
} from './constants.mjs';

const execFileAsync = promisify(execFile);
const IGNORED_DIRS = new Set(['.git', '@eaDir', '.friday-trash', '.Trash', 'node_modules', '__MACOSX']);

// Throttle local ImageMagick convert processes on low-power CPUs (e.g. N3450)
// even when network concurrency for Gemini Flex requests is set to 8-16.
const MAX_LOCAL_CONVERTS = 2;
let activeConverts = 0;
/** @type {Array<() => void>} */
const convertWaitQueue = [];

async function withConvertSlot(fn) {
  if (activeConverts >= MAX_LOCAL_CONVERTS) {
    await new Promise(resolveSlot => convertWaitQueue.push(() => resolveSlot(undefined)));
  }
  activeConverts += 1;
  try {
    return await fn();
  } finally {
    activeConverts -= 1;
    const next = convertWaitQueue.shift();
    if (next) next();
  }
}

/**
 * Derive stable 20-hex photo ID from its normalized relative path inside photosDir.
 * @param {string} relPath
 * @returns {string}
 */
export function makePhotoId(relPath) {
  const normalized = relPath.split(sep).join('/');
  return createHash('sha256').update(normalized).digest('hex').slice(0, 20);
}

/**
 * Stream SHA-256 digest of a file.
 * @param {string} filePath
 * @returns {Promise<string>}
 */
export function hashFileSha256(filePath) {
  return new Promise((res, rej) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', rej);
    stream.on('end', () => res(hash.digest('hex')));
  });
}

/**
 * Recursively scan supported image files inside photosDir, detecting companion Live Photo videos.
 * @param {string} photosDir
 * @param {{ trashDir?: string }} [opts]
 * @returns {Array<{
 *   id: string;
 *   relPath: string;
 *   absPath: string;
 *   fileName: string;
 *   ext: string;
 *   sizeBytes: number;
 *   mtimeMs: number;
 *   liveVideoRelPath: string | null;
 * }>}
 */
export function scanPhotoFiles(photosDir, opts = {}) {
  const root = resolve(photosDir);
  if (!existsSync(root)) return [];
  const trashRoot = opts.trashDir ? resolve(opts.trashDir) : '';
  const results = [];

  /** @param {string} dir */
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const fileNamesInDir = new Set(entries.filter(e => e.isFile()).map(e => e.name));

    for (const entry of entries) {
      if (entry.name.startsWith('.') || IGNORED_DIRS.has(entry.name)) continue;
      const fullPath = join(dir, entry.name);
      if (trashRoot && (fullPath === trashRoot || fullPath.startsWith(`${trashRoot}${sep}`))) {
        continue;
      }
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = extname(entry.name).toLowerCase();
      if (!SUPPORTED_IMAGE_EXTS.has(ext)) continue;

      let st;
      try {
        st = statSync(fullPath);
      } catch {
        continue;
      }
      if (!st.isFile() || st.size <= 0) continue;

      const relPath = relative(root, fullPath).split(sep).join('/');
      const stem = entry.name.slice(0, entry.name.length - extname(entry.name).length);
      let liveVideoRelPath = null;
      if (ext === '.heic' || ext === '.heif' || ext === '.jpg' || ext === '.jpeg') {
        for (const vExt of LIVE_VIDEO_EXTS) {
          const candidate = `${stem}${vExt}`;
          if (fileNamesInDir.has(candidate)) {
            liveVideoRelPath = relative(root, join(dir, candidate)).split(sep).join('/');
            break;
          }
        }
      }

      results.push({
        id: makePhotoId(relPath),
        relPath,
        absPath: fullPath,
        fileName: entry.name,
        ext,
        sizeBytes: st.size,
        mtimeMs: Math.round(st.mtimeMs),
        liveVideoRelPath,
      });
    }
  };

  walk(root);
  results.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return results;
}

/**
 * Parse EXIF DMS rational string like "31/1, 14/1, 2534/100" + ref "N"/"S"/"E"/"W".
 * @param {string} raw
 * @param {string} ref
 * @returns {number | null}
 */
export function parseExifGpsCoord(raw, ref) {
  const clean = String(raw ?? '').trim();
  if (!clean) return null;
  const parts = clean.split(/[,\s]+/).filter(Boolean);
  if (parts.length < 2) return null;
  const nums = parts.slice(0, 3).map((token) => {
    if (token.includes('/')) {
      const [n, d] = token.split('/').map(Number);
      if (!Number.isFinite(n) || !Number.isFinite(d) || d === 0) return NaN;
      return n / d;
    }
    return Number(token);
  });
  if (nums.some(v => !Number.isFinite(v))) return null;
  const deg = nums[0] ?? 0;
  const min = nums[1] ?? 0;
  const sec = nums[2] ?? 0;
  let decimal = Math.abs(deg) + min / 60 + sec / 3600;
  const r = String(ref ?? '').trim().toUpperCase();
  if (r === 'S' || r === 'W' || deg < 0) decimal = -decimal;
  if (!Number.isFinite(decimal) || Math.abs(decimal) > 180) return null;
  return Number(decimal.toFixed(6));
}

/**
 * Parse EXIF datetime "YYYY:MM:DD HH:MM:SS" into ISO string, epoch ms, and year.
 * @param {string} raw
 * @returns {{ takenAt: string; takenTs: number; year: string } | null}
 */
export function parseExifDateTime(raw) {
  const m = String(raw ?? '').trim().match(/^(\d{4})[:-](\d{2})[:-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m;
  const yearNum = Number(y);
  if (yearNum < 1990 || yearNum > 2100) return null;
  const iso = `${y}-${mo}-${d} ${h}:${mi}:${s}`;
  const ts = Date.parse(`${y}-${mo}-${d}T${h}:${mi}:${s}`);
  if (!Number.isFinite(ts)) return null;
  return { takenAt: iso, takenTs: ts, year: y };
}

/**
 * Fallback date extraction from filename/directory path or mtime.
 * @param {string} relPath
 * @param {number} mtimeMs
 * @returns {{ takenAt: string; takenTs: number; year: string }}
 */
export function inferFallbackDate(relPath, mtimeMs) {
  const name = basename(relPath);
  const fnMatch = name.match(/(20[0-3]\d)[-_]?([01]\d)[-_]?([0-3]\d)(?:[-_ T]?([0-2]\d)([0-5]\d)([0-5]\d))?/);
  if (fnMatch) {
    const [, y, mo, d, h = '12', mi = '00', s = '00'] = fnMatch;
    const monthNum = Number(mo);
    const dayNum = Number(d);
    if (monthNum >= 1 && monthNum <= 12 && dayNum >= 1 && dayNum <= 31) {
      const ts = Date.parse(`${y}-${mo}-${d}T${h}:${mi}:${s}`);
      if (Number.isFinite(ts)) {
        return { takenAt: `${y}-${mo}-${d} ${h}:${mi}:${s}`, takenTs: ts, year: y };
      }
    }
  }
  const dirYearMatch = relPath.match(/(?:^|\/)(20[0-3]\d)(?:\/|$)/);
  const dt = new Date(mtimeMs || Date.now());
  const pad = (n) => String(n).padStart(2, '0');
  const y = dirYearMatch ? dirYearMatch[1] : String(dt.getFullYear());
  const takenAt = `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}`;
  return { takenAt, takenTs: dt.getTime(), year: y };
}

/**
 * Extract image dimensions & EXIF metadata via ImageMagick `identify` (supports JPG/HEIC/DNG/PNG/WebP).
 * @param {string} absPath
 * @param {string} relPath
 * @param {number} mtimeMs
 */
export async function extractImageMetadata(absPath, relPath, mtimeMs) {
  let width = null;
  let height = null;
  let parsedDate = null;
  let cameraModel = null;
  let gpsLat = null;
  let gpsLng = null;

  try {
    // Use literal tab (\x09) separators because ImageMagick's -format strips backslash from \t.
    const SEP = '\t';
    const fmt = [
      '%w',
      '%h',
      '%[EXIF:DateTimeOriginal]',
      '%[EXIF:DateTime]',
      '%[EXIF:Make]',
      '%[EXIF:Model]',
      '%[EXIF:GPSLatitude]',
      '%[EXIF:GPSLatitudeRef]',
      '%[EXIF:GPSLongitude]',
      '%[EXIF:GPSLongitudeRef]',
    ].join(SEP) + '\n';
    const { stdout } = await execFileAsync('identify', ['-ping', '-quiet', '-format', fmt, `${absPath}[0]`], {
      timeout: 15_000,
      maxBuffer: 256 * 1024,
    });
    const firstLine = stdout.split('\n')[0] ?? '';
    const cols = firstLine.split(SEP);
    const w = Number(cols[0]);
    const h = Number(cols[1]);
    if (Number.isFinite(w) && w > 0) width = Math.round(w);
    if (Number.isFinite(h) && h > 0) height = Math.round(h);
    parsedDate = parseExifDateTime(cols[2]) ?? parseExifDateTime(cols[3]);

    const make = String(cols[4] ?? '').trim();
    const model = String(cols[5] ?? '').trim();
    if (model) {
      cameraModel = make && !model.toLowerCase().startsWith(make.toLowerCase())
        ? `${make} ${model}`
        : model;
    } else if (make) {
      cameraModel = make;
    }

    const lat = parseExifGpsCoord(cols[6], cols[7]);
    const lng = parseExifGpsCoord(cols[8], cols[9]);
    if (lat !== null && lng !== null && (Math.abs(lat) > 0.0001 || Math.abs(lng) > 0.0001)) {
      gpsLat = lat;
      gpsLng = lng;
    }
  } catch {
    // Graceful fallback when identify is missing or image has malformed EXIF
  }

  const finalDate = parsedDate ?? inferFallbackDate(relPath, mtimeMs);
  return {
    width,
    height,
    takenAt: finalDate.takenAt,
    takenTs: finalDate.takenTs,
    year: finalDate.year,
    cameraModel,
    gpsLat,
    gpsLng,
  };
}

/**
 * Generate a normalized JPEG thumbnail (or web preview) using ImageMagick `convert`.
 * @param {string} srcAbsPath
 * @param {string} dstAbsPath
 * @param {{ maxEdge?: number; quality?: number; force?: boolean }} [opts]
 * @returns {Promise<boolean>}
 */
export async function generateJpegVariant(srcAbsPath, dstAbsPath, opts = {}) {
  const maxEdge = Math.max(256, Math.min(2400, Math.round(Number(opts.maxEdge) || DEFAULT_THUMB_MAX_EDGE)));
  const quality = Math.max(60, Math.min(95, Math.round(Number(opts.quality) || DEFAULT_THUMB_QUALITY)));
  if (!opts.force && existsSync(dstAbsPath)) {
    try {
      const st = statSync(dstAbsPath);
      if (st.size > 0) return true;
    } catch {
      // regenerate
    }
  }

  mkdirSync(dirname(dstAbsPath), { recursive: true, mode: 0o700 });
  const tmpPath = `${dstAbsPath}.${process.pid}.${Date.now()}.tmp.jpg`;
  const srcExt = extname(srcAbsPath).toLowerCase();
  const decodeHints = (srcExt === '.jpg' || srcExt === '.jpeg')
    ? ['-define', `jpeg:size=${maxEdge * 2}x${maxEdge * 2}`]
    : [];
  try {
    await withConvertSlot(() => execFileAsync('convert', [
      '-quiet',
      ...decodeHints,
      `${srcAbsPath}[0]`,
      '-auto-orient',
      '-thumbnail',
      `${maxEdge}x${maxEdge}>`,
      '-strip',
      '-colorspace',
      'sRGB',
      '-quality',
      String(quality),
      `jpeg:${tmpPath}`,
    ], {
      timeout: 60_000,
      maxBuffer: 1024 * 1024,
    }));
    renameSync(tmpPath, dstAbsPath);
    return true;
  } catch {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    // Fallback for test environments without ImageMagick: copy native jpeg/png directly
    const ext = extname(srcAbsPath).toLowerCase();
    if (ext === '.jpg' || ext === '.jpeg' || ext === '.png' || ext === '.webp') {
      try {
        copyFileSync(srcAbsPath, dstAbsPath);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }
}

/**
 * Ensure full-size web preview exists for HEIC/DNG/unsupported browser formats.
 * @param {string} srcAbsPath
 * @param {string} previewAbsPath
 * @returns {Promise<boolean>}
 */
export function ensureWebPreview(srcAbsPath, previewAbsPath) {
  return generateJpegVariant(srcAbsPath, previewAbsPath, {
    maxEdge: DEFAULT_PREVIEW_MAX_EDGE,
    quality: 88,
  });
}

/**
 * Stratified sample across years and image formats (ensuring jpg/heic/png/dng representation).
 * @template {{ id: string; year?: string | null; ext?: string | null; takenTs?: number | null }} T
 * @param {T[]} candidates
 * @param {number} limit
 * @returns {T[]}
 */
export function selectStratifiedSample(candidates, limit) {
  const maxCount = Math.max(1, Math.round(Number(limit) || 100));
  if (candidates.length <= maxCount) return [...candidates];

  // Build strata keyed by `${year}:${ext}`
  /** @type {Map<string, T[]>} */
  const buckets = new Map();
  for (const item of candidates) {
    const key = `${item.year || 'unknown'}:${(item.ext || '').toLowerCase()}`;
    const list = buckets.get(key);
    if (list) list.push(item);
    else buckets.set(key, [item]);
  }

  // Spread picks evenly within each bucket by timestamp/index
  const orderedKeys = [...buckets.keys()].sort();
  /** @type {Map<string, number>} */
  const cursors = new Map();
  /** @type {Map<string, number[]>} */
  const pickOrders = new Map();

  for (const key of orderedKeys) {
    const list = buckets.get(key);
    list.sort((a, b) => (a.takenTs ?? 0) - (b.takenTs ?? 0));
    // Interleave indices across the span of the bucket using van der Corput-like stride
    const indices = [];
    const step = Math.max(1, Math.floor(list.length / Math.max(1, Math.min(list.length, maxCount))));
    for (let offset = 0; offset < step; offset += 1) {
      for (let i = offset; i < list.length; i += step) {
        indices.push(i);
      }
    }
    pickOrders.set(key, indices);
    cursors.set(key, 0);
  }

  /** @type {T[]} */
  const picked = [];
  const pickedIds = new Set();

  // First guarantee representation of rare formats (dng, png, heic) & years via round-robin across strata
  let progress = true;
  while (picked.length < maxCount && progress) {
    progress = false;
    for (const key of orderedKeys) {
      if (picked.length >= maxCount) break;
      const list = buckets.get(key);
      const order = pickOrders.get(key);
      let cursor = cursors.get(key) ?? 0;
      while (cursor < order.length) {
        const item = list[order[cursor]];
        cursor += 1;
        if (!pickedIds.has(item.id)) {
          pickedIds.add(item.id);
          picked.push(item);
          progress = true;
          break;
        }
      }
      cursors.set(key, cursor);
    }
  }

  return picked;
}

/**
 * Safely move a file without overwriting destination; handles cross-device EXDEV fallback.
 * @param {string} srcAbs
 * @param {string} dstAbs
 */
export function safeMoveFile(srcAbs, dstAbs) {
  const srcStat = lstatSync(srcAbs);
  if (!srcStat.isFile() || srcStat.isSymbolicLink()) {
    throw new Error(`Source is not a regular file: ${srcAbs}`);
  }
  if (existsSync(dstAbs)) {
    throw new Error(`Destination already exists: ${dstAbs}`);
  }
  mkdirSync(dirname(dstAbs), { recursive: true, mode: 0o700 });
  try {
    renameSync(srcAbs, dstAbs);
  } catch (err) {
    if (err && typeof err === 'object' && /** @type {any} */ (err).code === 'EXDEV') {
      copyFileSync(srcAbs, dstAbs);
      unlinkSync(srcAbs);
      return;
    }
    throw err;
  }
}
