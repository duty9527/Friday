import { execFile } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmdirSync,
  statSync,
  statfsSync,
  unlinkSync,
} from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DATE_DIR_RE = /^\d{4}-\d{2}-\d{2}$/;
export const RAW_FILE_RE = /^\d{2}-\d{2}-\d{2}\.mp4$/;
export const RAW_REL_RE = /^\d{4}-\d{2}-\d{2}\/\d{2}-\d{2}-\d{2}\.mp4$/;
export const SAVED_FILE_RE = /^[A-Za-z0-9._-]{1,120}\.mp4$/;
export const CAM_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/**
 * @typedef {{
 *   cameraId: string;
 *   bucket: 'raw' | 'saved';
 *   relPath: string;
 *   date: string;
 *   filename: string;
 *   sizeBytes: number;
 *   mtimeMs: number;
 *   recordingActive: boolean;
 *   fullPath: string;
 * }} RecordingSegment
 */

/**
 * @param {string} baseDir
 * @param {string} targetPath
 * @returns {boolean}
 */
function isInside(baseDir, targetPath) {
  const b = resolve(baseDir);
  const t = resolve(targetPath);
  return t === b || t.startsWith(`${b}${sep}`);
}

/**
 * Safe readdir returning Dirent[] or empty array if missing.
 * @param {string} dirPath
 */
function readDirEntriesSafe(dirPath) {
  try {
    return readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

/**
 * Scan raw/ and saved/ recordings for one camera.
 * @param {string} storageDir
 * @param {string} cameraId
 * @param {{ nowMs?: number; activeGraceMs?: number; dateFilter?: string }} [options]
 * @returns {{
 *   dates: string[];
 *   raw: RecordingSegment[];
 *   saved: RecordingSegment[];
 *   rawBytes: number;
 *   savedBytes: number;
 *   totalBytes: number;
 *   segmentCount: number;
 * }}
 */
export function scanCameraRecordings(storageDir, cameraId, options = {}) {
  if (!CAM_ID_RE.test(cameraId)) {
    throw new Error(`Invalid cameraId: ${cameraId}`);
  }
  const nowMs = options.nowMs ?? Date.now();
  const activeGraceMs = options.activeGraceMs ?? 90_000;
  const dateFilter = typeof options.dateFilter === 'string' && DATE_DIR_RE.test(options.dateFilter)
    ? options.dateFilter
    : '';

  const camRoot = resolve(storageDir, cameraId);
  const rawRoot = join(camRoot, 'raw');
  const savedRoot = join(camRoot, 'saved');

  /** @type {string[]} */
  const dates = [];
  /** @type {RecordingSegment[]} */
  const raw = [];
  /** @type {RecordingSegment[]} */
  const saved = [];
  let rawBytes = 0;
  let savedBytes = 0;

  for (const dateEntry of readDirEntriesSafe(rawRoot)) {
    if (!dateEntry.isDirectory() || dateEntry.isSymbolicLink() || !DATE_DIR_RE.test(dateEntry.name)) {
      continue;
    }
    const dateStr = dateEntry.name;
    const dateDir = join(rawRoot, dateStr);
    let hasFiles = false;
    for (const fileEntry of readDirEntriesSafe(dateDir)) {
      if (!fileEntry.isFile() || fileEntry.isSymbolicLink() || !RAW_FILE_RE.test(fileEntry.name)) {
        continue;
      }
      const fullPath = join(dateDir, fileEntry.name);
      let st;
      try {
        st = statSync(fullPath);
      } catch {
        continue;
      }
      hasFiles = true;
      rawBytes += st.size;
      if (!dateFilter || dateStr === dateFilter) {
        raw.push({
          cameraId,
          bucket: 'raw',
          relPath: `${dateStr}/${fileEntry.name}`,
          date: dateStr,
          filename: fileEntry.name,
          sizeBytes: st.size,
          mtimeMs: st.mtimeMs,
          recordingActive: nowMs - st.mtimeMs <= activeGraceMs,
          fullPath,
        });
      }
    }
    if (hasFiles) dates.push(dateStr);
  }

  for (const fileEntry of readDirEntriesSafe(savedRoot)) {
    if (!fileEntry.isFile() || fileEntry.isSymbolicLink() || !SAVED_FILE_RE.test(fileEntry.name)) {
      continue;
    }
    const fullPath = join(savedRoot, fileEntry.name);
    let st;
    try {
      st = statSync(fullPath);
    } catch {
      continue;
    }
    savedBytes += st.size;
    const m = /^(\d{4})(\d{2})(\d{2})-/.exec(fileEntry.name);
    const dateStr = m ? `${m[1]}-${m[2]}-${m[3]}` : new Date(st.mtimeMs).toISOString().slice(0, 10);
    saved.push({
      cameraId,
      bucket: 'saved',
      relPath: fileEntry.name,
      date: dateStr,
      filename: fileEntry.name,
      sizeBytes: st.size,
      mtimeMs: st.mtimeMs,
      recordingActive: false,
      fullPath,
    });
  }

  dates.sort((a, b) => b.localeCompare(a));
  raw.sort((a, b) => b.relPath.localeCompare(a.relPath));
  saved.sort((a, b) => b.mtimeMs - a.mtimeMs);

  return {
    dates,
    raw,
    saved,
    rawBytes,
    savedBytes,
    totalBytes: rawBytes + savedBytes,
    segmentCount: raw.length + saved.length,
  };
}

/**
 * Scan all cameras under storageDir and summarize disk usage + free space.
 * @param {string} storageDir
 * @param {{ nowMs?: number; statfsFn?: (p: string) => { bavail: number; bsize: number; blocks: number } }} [options]
 */
export function getStorageOverview(storageDir, options = {}) {
  const root = resolve(storageDir);
  let totalRawBytes = 0;
  let totalSavedBytes = 0;
  let rawCount = 0;
  let savedCount = 0;
  /** @type {RecordingSegment[]} */
  const allRaw = [];

  for (const camEntry of readDirEntriesSafe(root)) {
    if (!camEntry.isDirectory() || camEntry.isSymbolicLink() || !CAM_ID_RE.test(camEntry.name)) {
      continue;
    }
    const scan = scanCameraRecordings(root, camEntry.name, { nowMs: options.nowMs });
    totalRawBytes += scan.rawBytes;
    totalSavedBytes += scan.savedBytes;
    rawCount += scan.raw.length;
    savedCount += scan.saved.length;
    allRaw.push(...scan.raw);
  }

  let fsFreeBytes = null;
  let fsTotalBytes = null;
  const statTarget = existsSync(root) ? root : resolve(root, '..');
  if (existsSync(statTarget)) {
    try {
      const fn = options.statfsFn ?? statfsSync;
      const fsInfo = fn(statTarget);
      fsFreeBytes = Number(fsInfo.bavail) * Number(fsInfo.bsize);
      fsTotalBytes = Number(fsInfo.blocks) * Number(fsInfo.bsize);
    } catch {
      /* ignore statfs failure */
    }
  }

  return {
    storageDir: root,
    rawBytes: totalRawBytes,
    savedBytes: totalSavedBytes,
    totalBytes: totalRawBytes + totalSavedBytes,
    rawCount,
    savedCount,
    allRaw,
    fsFreeBytes,
    fsTotalBytes,
  };
}

/**
 * Enforce disk quota by deleting oldest raw segments (never saved/) while skipping active files.
 * @param {string} storageDir
 * @param {{
 *   maxStorageGb?: number;
 *   minFreeGb?: number;
 *   activeGraceMs?: number;
 *   nowMs?: number;
 *   statfsFn?: (p: string) => { bavail: number; bsize: number; blocks: number };
 * }} [options]
 * @returns {{ deletedCount: number; freedBytes: number; remainingTotalBytes: number; deletedPaths: string[] }}
 */
export function enforceDiskQuota(storageDir, options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const activeGraceMs = options.activeGraceMs ?? 120_000;
  const maxBytes = Math.max(1, Number(options.maxStorageGb ?? 75)) * 1024 * 1024 * 1024;
  const minFreeBytes = Math.max(0, Number(options.minFreeGb ?? 10)) * 1024 * 1024 * 1024;

  const overview = getStorageOverview(storageDir, { nowMs, statfsFn: options.statfsFn });
  let currentTotal = overview.totalBytes;
  let currentFree = overview.fsFreeBytes;

  // Oldest first by relPath (YYYY-MM-DD/HH-MM-SS.mp4), then mtimeMs
  const candidates = overview.allRaw
    .filter(seg => nowMs - seg.mtimeMs > activeGraceMs)
    .sort((a, b) => a.mtimeMs - b.mtimeMs || a.relPath.localeCompare(b.relPath));

  let deletedCount = 0;
  let freedBytes = 0;
  /** @type {string[]} */
  const deletedPaths = [];
  /** @type {Set<string>} */
  const touchedDateDirs = new Set();

  for (const seg of candidates) {
    const overQuota = currentTotal > maxBytes;
    const lowDisk = currentFree !== null && currentFree < minFreeBytes;
    if (!overQuota && !lowDisk) break;

    try {
      const st = lstatSync(seg.fullPath);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      unlinkSync(seg.fullPath);
      deletedCount += 1;
      freedBytes += seg.sizeBytes;
      currentTotal = Math.max(0, currentTotal - seg.sizeBytes);
      if (currentFree !== null) currentFree += seg.sizeBytes;
      deletedPaths.push(`${seg.cameraId}/raw/${seg.relPath}`);
      touchedDateDirs.add(resolve(seg.fullPath, '..'));
    } catch {
      /* ignore file already removed */
    }
  }

  // Remove empty date folders that are not today's date
  const todayStr = new Date(nowMs).toISOString().slice(0, 10);
  for (const dirPath of touchedDateDirs) {
    if (basename(dirPath) === todayStr) continue;
    try {
      if (readdirSync(dirPath).length === 0) {
        rmdirSync(dirPath);
      }
    } catch {
      /* ignore */
    }
  }

  return {
    deletedCount,
    freedBytes,
    remainingTotalBytes: currentTotal,
    deletedPaths,
  };
}

/**
 * Lock/archive a raw recording segment into saved/ so quota cleanup never deletes it.
 * @param {string} storageDir
 * @param {string} cameraId
 * @param {string} rawRelPath
 * @param {string} [label]
 * @returns {{ filename: string; relPath: string; sizeBytes: number; fullPath: string }}
 */
export function archiveRecording(storageDir, cameraId, rawRelPath, label = '') {
  if (!CAM_ID_RE.test(cameraId)) throw new Error(`Invalid cameraId: ${cameraId}`);
  if (!RAW_REL_RE.test(rawRelPath)) throw new Error(`Invalid raw recording path: ${rawRelPath}`);

  const rawRoot = resolve(storageDir, cameraId, 'raw');
  const srcPath = resolve(rawRoot, rawRelPath);
  if (!isInside(rawRoot, srcPath) || !existsSync(srcPath)) {
    throw new Error(`Raw recording not found: ${rawRelPath}`);
  }
  const srcStat = lstatSync(srcPath);
  if (!srcStat.isFile() || srcStat.isSymbolicLink()) {
    throw new Error(`Invalid raw recording file: ${rawRelPath}`);
  }

  const savedRoot = resolve(storageDir, cameraId, 'saved');
  mkdirSync(savedRoot, { recursive: true, mode: 0o750 });

  const stamp = rawRelPath.replace(/\//g, '-').replace(/-/g, '').replace(/\.mp4$/, '');
  // rawRelPath YYYY-MM-DD/HH-MM-SS.mp4 -> YYYYMMDD-HHMMSS
  const parts = rawRelPath.replace(/\.mp4$/, '').split('/');
  const cleanStamp = `${parts[0].replace(/-/g, '')}-${parts[1].replace(/-/g, '')}`;
  const cleanLabel = String(label ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  const baseName = cleanLabel ? `${cleanStamp}-${cleanLabel}` : cleanStamp;
  let filename = `${baseName}.mp4`;
  let suffix = 1;
  while (existsSync(join(savedRoot, filename)) && suffix < 100) {
    filename = `${baseName}-${suffix}.mp4`;
    suffix += 1;
  }

  const destPath = join(savedRoot, filename);
  const tmpPath = join(savedRoot, `.tmp-${process.pid}-${Date.now()}-${filename}`);
  copyFileSync(srcPath, tmpPath);
  renameSync(tmpPath, destPath);
  const destStat = statSync(destPath);
  void stamp;

  return {
    filename,
    relPath: filename,
    sizeBytes: destStat.size,
    fullPath: destPath,
  };
}

/**
 * Delete a file from saved/ only.
 * @param {string} storageDir
 * @param {string} cameraId
 * @param {string} savedFilename
 * @returns {{ deleted: boolean; filename: string }}
 */
export function deleteSavedRecording(storageDir, cameraId, savedFilename) {
  if (!CAM_ID_RE.test(cameraId)) throw new Error(`Invalid cameraId: ${cameraId}`);
  if (!SAVED_FILE_RE.test(savedFilename)) throw new Error(`Invalid saved filename: ${savedFilename}`);

  const savedRoot = resolve(storageDir, cameraId, 'saved');
  const targetPath = resolve(savedRoot, savedFilename);
  if (!isInside(savedRoot, targetPath) || !existsSync(targetPath)) {
    throw new Error(`Saved recording not found: ${savedFilename}`);
  }
  const st = lstatSync(targetPath);
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new Error(`Refusing non-regular file: ${savedFilename}`);
  }
  unlinkSync(targetPath);
  return { deleted: true, filename: savedFilename };
}

/**
 * Extract a clip from an existing raw or saved MP4 recording.
 * Tries stream copy first; if maxBytes is exceeded, transcodes to 720p H.264 to fit IM limits.
 * @param {string} storageDir
 * @param {string} cameraId
 * @param {{
 *   bucket?: 'raw' | 'saved';
 *   relPath: string;
 *   startSec?: number;
 *   durationSec?: number;
 *   outputPath: string;
 *   maxBytes?: number;
 * }} params
 * @returns {Promise<{ outputPath: string; sizeBytes: number; transcoded: boolean }>}
 */
export async function extractClipFromRecording(storageDir, cameraId, params) {
  if (!CAM_ID_RE.test(cameraId)) throw new Error(`Invalid cameraId: ${cameraId}`);
  const bucket = params.bucket === 'saved' ? 'saved' : 'raw';
  const relPath = String(params.relPath ?? '');
  if (bucket === 'raw' && !RAW_REL_RE.test(relPath)) {
    throw new Error(`Invalid raw path: ${relPath}`);
  }
  if (bucket === 'saved' && !SAVED_FILE_RE.test(relPath)) {
    throw new Error(`Invalid saved path: ${relPath}`);
  }

  const bucketRoot = resolve(storageDir, cameraId, bucket);
  const srcPath = resolve(bucketRoot, relPath);
  if (!isInside(bucketRoot, srcPath) || !existsSync(srcPath)) {
    throw new Error(`Recording not found: ${relPath}`);
  }

  const startSec = Math.max(0, Math.round(Number.isFinite(params.startSec) ? Number(params.startSec) : 0));
  const durationSec = Math.max(3, Math.min(180, Math.round(Number.isFinite(params.durationSec) ? Number(params.durationSec) : 30)));
  const maxBytes = Number.isFinite(params.maxBytes) ? Number(params.maxBytes) : 15 * 1024 * 1024;

  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-v',
      'error',
      '-ss',
      String(startSec),
      '-i',
      srcPath,
      '-t',
      String(durationSec),
      '-c',
      'copy',
      '-movflags',
      '+faststart',
      params.outputPath,
    ],
    { timeout: 45_000 },
  );

  let st = statSync(params.outputPath);
  if (st.size <= maxBytes) {
    return { outputPath: params.outputPath, sizeBytes: st.size, transcoded: false };
  }

  // Fit within IM attachment budget by re-encoding to compact 720p H.264
  const targetVideoKbps = Math.max(350, Math.min(2000, Math.floor(((maxBytes * 8) / durationSec / 1000) * 0.78)));
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-v',
      'error',
      '-ss',
      String(startSec),
      '-i',
      srcPath,
      '-t',
      String(durationSec),
      '-vf',
      'scale=-2:720',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-b:v',
      `${targetVideoKbps}k`,
      '-maxrate',
      `${targetVideoKbps}k`,
      '-bufsize',
      `${targetVideoKbps * 2}k`,
      '-c:a',
      'aac',
      '-b:a',
      '64k',
      '-movflags',
      '+faststart',
      params.outputPath,
    ],
    { timeout: 120_000 },
  );
  st = statSync(params.outputPath);
  return { outputPath: params.outputPath, sizeBytes: st.size, transcoded: true };
}
