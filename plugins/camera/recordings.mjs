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
import { parseRawRelPathLocalMs } from './person-classifier.mjs';
import { promisify } from 'node:util';
import { readJsonSafe, writeJsonAtomic } from '../_shared/config-store.mjs';

const execFileAsync = promisify(execFile);

export const DATE_DIR_RE = /^\d{4}-\d{2}-\d{2}$/;
export const RAW_FILE_RE = /^\d{2}-\d{2}-\d{2}\.mp4$/;
export const RAW_REL_RE = /^\d{4}-\d{2}-\d{2}\/\d{2}-\d{2}-\d{2}\.mp4$/;
export const SAVED_FILE_RE = /^[A-Za-z0-9._-]{1,120}\.mp4$/;
export const CAM_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const SEGMENT_LABELS_FILENAME = '.segment-labels.json';

/**
 * @typedef {'person' | 'empty' | 'unknown'} PersonSegmentLabel
 */

/**
 * @typedef {{
 *   label: PersonSegmentLabel;
 *   maxScore: number | null;
 *   personCount: number | null;
 *   classifiedAt: number | null;
 *   source: string | null;
 *   marked?: boolean;
 *   markedAt?: number | null;
 * }} SegmentLabelEntry
 */

/**
 * @typedef {{
 *   version: number;
 *   updatedAt: number;
 *   segments: Record<string, SegmentLabelEntry>;
 * }} SegmentLabelsDoc
 */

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
 *   personLabel: PersonSegmentLabel;
 *   personScore: number | null;
 *   personCount: number | null;
 *   classifiedAt: number | null;
 *   classifySource: string | null;
 *   marked: boolean;
 *   markedAt: number | null;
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
 * @typedef {{ code: string; message: string; path: string }} StorageIoError
 */

/**
 * Extract a storage I/O error descriptor for filesystem errors other than ENOENT.
 * @param {unknown} err
 * @param {string} targetPath
 * @returns {StorageIoError | null}
 */
function toStorageIoError(err, targetPath) {
  if (!err || typeof err !== 'object') return null;
  const e = /** @type {NodeJS.ErrnoException} */ (err);
  const code = typeof e.code === 'string' ? e.code : '';
  if (code === 'ENOENT') return null;
  return {
    code: code || 'IO_ERROR',
    message: typeof e.message === 'string' && e.message.trim() ? e.message.trim() : String(err),
    path: targetPath,
  };
}

/**
 * Safe readdir returning Dirent[] plus an optional non-ENOENT I/O error descriptor.
 * @param {string} dirPath
 * @param {(p: string, opts: { withFileTypes: true }) => import('node:fs').Dirent[]} [readdirFn]
 * @returns {{ entries: import('node:fs').Dirent[]; missing: boolean; ioError: StorageIoError | null }}
 */
function readDirEntriesWithDiagnostics(dirPath, readdirFn = readdirSync) {
  try {
    return { entries: readdirFn(dirPath, { withFileTypes: true }), missing: false, ioError: null };
  } catch (err) {
    const e = /** @type {NodeJS.ErrnoException | null} */ (err && typeof err === 'object' ? err : null);
    if (e?.code === 'ENOENT') {
      return { entries: [], missing: true, ioError: null };
    }
    return { entries: [], missing: false, ioError: toStorageIoError(err, dirPath) };
  }
}

/**
 * Safe readdir returning Dirent[] or empty array if missing.
 * @param {string} dirPath
 */
function readDirEntriesSafe(dirPath) {
  return readDirEntriesWithDiagnostics(dirPath).entries;
}

/**
 * Remove an empty raw date directory when it is not today's recording folder.
 * @param {string} dateDir
 * @param {string} dirName
 * @param {number} nowMs
 */
function cleanupEmptyPastDateDir(dateDir, dirName, nowMs) {
  if (dirName === localDateStrFromMs(nowMs) || dirName === new Date(nowMs).toISOString().slice(0, 10)) {
    return;
  }
  try {
    if (readdirSync(dateDir).length === 0) {
      rmdirSync(dateDir);
    }
  } catch {
    /* ignore */
  }
}

/**
 * Format local YYYY-MM-DD string.
 * @param {number} nowMs
 * @returns {string}
 */
function localDateStrFromMs(nowMs) {
  const d = new Date(nowMs);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * Resolve `.segment-labels.json` path for a camera.
 * @param {string} storageDir
 * @param {string} cameraId
 * @returns {string}
 */
export function resolveSegmentLabelsPath(storageDir, cameraId) {
  if (!CAM_ID_RE.test(cameraId)) {
    throw new Error(`Invalid cameraId: ${cameraId}`);
  }
  return join(resolve(storageDir, cameraId), SEGMENT_LABELS_FILENAME);
}

/**
 * Normalize a single stored segment label entry.
 * @param {unknown} raw
 * @returns {SegmentLabelEntry | null}
 */
function normalizeSegmentLabelEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const obj = /** @type {Record<string, any>} */ (raw);
  const label = obj.label === 'person' || obj.label === 'empty' ? obj.label : 'unknown';
  const marked = obj.marked === true;
  return {
    label,
    maxScore: Number.isFinite(Number(obj.maxScore)) ? Number(obj.maxScore) : null,
    personCount: Number.isFinite(Number(obj.personCount)) ? Math.max(0, Math.trunc(Number(obj.personCount))) : null,
    classifiedAt: Number.isFinite(Number(obj.classifiedAt)) ? Number(obj.classifiedAt) : null,
    source: typeof obj.source === 'string' && obj.source.trim() ? obj.source.trim() : null,
    ...(marked
      ? {
          marked: true,
          markedAt: Number.isFinite(Number(obj.markedAt)) ? Number(obj.markedAt) : null,
        }
      : {}),
  };
}

/**
 * Load `.segment-labels.json` safely for one camera.
 * @param {string} storageDir
 * @param {string} cameraId
 * @returns {SegmentLabelsDoc}
 */
export function loadSegmentLabels(storageDir, cameraId) {
  const labelsPath = resolveSegmentLabelsPath(storageDir, cameraId);
  const raw = readJsonSafe(labelsPath, /** @type {Record<string, any>} */ ({}));
  /** @type {Record<string, SegmentLabelEntry>} */
  const segments = {};
  if (raw?.segments && typeof raw.segments === 'object') {
    for (const [relPath, val] of Object.entries(raw.segments)) {
      if (!RAW_REL_RE.test(relPath)) continue;
      const normalized = normalizeSegmentLabelEntry(val);
      if (normalized) segments[relPath] = normalized;
    }
  }
  return {
    version: 1,
    updatedAt: Number.isFinite(Number(raw?.updatedAt)) ? Number(raw.updatedAt) : 0,
    segments,
  };
}

/**
 * Atomically save `.segment-labels.json` for one camera.
 * @param {string} storageDir
 * @param {string} cameraId
 * @param {SegmentLabelsDoc} labelsDoc
 */
export function saveSegmentLabels(storageDir, cameraId, labelsDoc) {
  const labelsPath = resolveSegmentLabelsPath(storageDir, cameraId);
  writeJsonAtomic(
    labelsPath,
    {
      version: 1,
      updatedAt: Number.isFinite(labelsDoc?.updatedAt) ? labelsDoc.updatedAt : Date.now(),
      segments: labelsDoc?.segments ?? {},
    },
    { mode: 0o640 },
  );
}

/**
 * Set or update one segment's classification label in `.segment-labels.json`.
 * @param {string} storageDir
 * @param {string} cameraId
 * @param {string} relPath
 * @param {SegmentLabelEntry} entry
 * @returns {SegmentLabelsDoc}
 */
export function setSegmentLabel(storageDir, cameraId, relPath, entry) {
  if (!RAW_REL_RE.test(relPath)) {
    throw new Error(`Invalid raw recording path: ${relPath}`);
  }
  const doc = loadSegmentLabels(storageDir, cameraId);
  const existing = doc.segments[relPath];
  const normalized = normalizeSegmentLabelEntry(entry) ?? {
    label: 'unknown',
    maxScore: null,
    personCount: null,
    classifiedAt: Date.now(),
    source: null,
  };
  if (entry?.marked === undefined && existing?.marked) {
    normalized.marked = true;
    normalized.markedAt = existing.markedAt ?? null;
  }
  doc.segments[relPath] = normalized;
  doc.updatedAt = Date.now();
  saveSegmentLabels(storageDir, cameraId, doc);
  return doc;
}

/**
 * Mark or unmark a raw recording segment as protected from manual and automatic deletion.
 * @param {string} storageDir
 * @param {string} cameraId
 * @param {string} relPath
 * @param {boolean} marked
 * @param {number} [nowMs]
 * @returns {{ relPath: string; marked: boolean; markedAt: number | null }}
 */
export function setSegmentMarked(storageDir, cameraId, relPath, marked, nowMs = Date.now()) {
  if (!CAM_ID_RE.test(cameraId)) throw new Error(`Invalid cameraId: ${cameraId}`);
  if (!RAW_REL_RE.test(relPath)) throw new Error(`Invalid raw recording path: ${relPath}`);

  const rawRoot = resolve(storageDir, cameraId, 'raw');
  const targetPath = resolve(rawRoot, relPath);
  if (!isInside(rawRoot, targetPath) || !existsSync(targetPath)) {
    throw new Error(`Raw recording not found: ${relPath}`);
  }
  const st = lstatSync(targetPath);
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new Error(`Invalid raw recording file: ${relPath}`);
  }

  const nextMarked = Boolean(marked);
  const nextMarkedAt = nextMarked ? nowMs : null;
  const doc = loadSegmentLabels(storageDir, cameraId);
  const existing = doc.segments[relPath];
  const entry = {
    label: existing?.label ?? 'unknown',
    maxScore: existing?.maxScore ?? null,
    personCount: existing?.personCount ?? null,
    classifiedAt: existing?.classifiedAt ?? null,
    source: existing?.source ?? null,
    ...(nextMarked ? { marked: true, markedAt: nextMarkedAt } : {}),
  };
  doc.segments[relPath] = entry;
  doc.updatedAt = nowMs;
  saveSegmentLabels(storageDir, cameraId, doc);
  return { relPath, marked: nextMarked, markedAt: nextMarkedAt };
}

/**
 * Remove one or more segment label entries from `.segment-labels.json`.
 * @param {string} storageDir
 * @param {string} cameraId
 * @param {string[]} relPaths
 * @returns {boolean}
 */
export function removeSegmentLabels(storageDir, cameraId, relPaths) {
  if (!Array.isArray(relPaths) || relPaths.length === 0) return false;
  const doc = loadSegmentLabels(storageDir, cameraId);
  let changed = false;
  for (const relPath of relPaths) {
    if (Object.prototype.hasOwnProperty.call(doc.segments, relPath)) {
      delete doc.segments[relPath];
      changed = true;
    }
  }
  if (changed) {
    doc.updatedAt = Date.now();
    saveSegmentLabels(storageDir, cameraId, doc);
  }
  return changed;
}

/**
 * Safely delete an inactive `raw/` recording segment and prune its label entry.
 * Refuses symlinks, non-regular files, path traversal, and files modified within `activeGraceMs`.
 * @param {string} storageDir
 * @param {string} cameraId
 * @param {string} relPath
 * @param {{ nowMs?: number; activeGraceMs?: number }} [options]
 * @returns {{ deleted: boolean; freedBytes: number; relPath: string }}
 */
export function deleteRawRecordingSegment(storageDir, cameraId, relPath, options = {}) {
  if (!CAM_ID_RE.test(cameraId)) throw new Error(`Invalid cameraId: ${cameraId}`);
  if (!RAW_REL_RE.test(relPath)) throw new Error(`Invalid raw recording path: ${relPath}`);

  const nowMs = options.nowMs ?? Date.now();
  const activeGraceMs = options.activeGraceMs ?? 120_000;
  const rawRoot = resolve(storageDir, cameraId, 'raw');
  const targetPath = resolve(rawRoot, relPath);
  if (!isInside(rawRoot, targetPath) || !existsSync(targetPath)) {
    throw new Error(`Raw recording not found: ${relPath}`);
  }

  const st = lstatSync(targetPath);
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new Error(`Refusing non-regular raw recording file: ${relPath}`);
  }
  if (nowMs - st.mtimeMs <= activeGraceMs) {
    throw new Error(`Refusing to delete active or recently modified recording: ${relPath}`);
  }
  if (loadSegmentLabels(storageDir, cameraId).segments[relPath]?.marked === true) {
    throw new Error('已标记保护的录像不允许删除');
  }

  unlinkSync(targetPath);
  const dateDir = resolve(targetPath, '..');
  cleanupEmptyPastDateDir(dateDir, basename(dateDir), nowMs);

  try {
    removeSegmentLabels(storageDir, cameraId, [relPath]);
  } catch {
    /* ignore label cleanup failure */
  }

  return { deleted: true, freedBytes: st.size, relPath };
}

/**
 * Delete only the exact files confirmed in the player. Validate the entire
 * snapshot before touching disk, then clean the label index in one write.
 * @param {string} storageDir
 * @param {string} cameraId
 * @param {string} date
 * @param {unknown} files
 * @param {number} nowMs
 */
export function deleteConfirmedRecordings(storageDir, cameraId, date, files, nowMs) {
  if (!CAM_ID_RE.test(cameraId) || !DATE_DIR_RE.test(date) ||
      !Array.isArray(files) || !files.length || files.length > 2000) {
    throw new Error('请选择同一天的录像片段');
  }
  let dir = storageDir;
  for (const part of [cameraId, 'raw', date]) {
    dir = join(dir, part);
    if (!lstatSync(dir).isDirectory()) throw new Error('录像目录无效');
  }
  const labelsDoc = loadSegmentLabels(storageDir, cameraId);
  const names = new Set();
  const targets = files.map(file => {
    if (!Array.isArray(file) || file.length !== 3 || typeof file[0] !== 'string' ||
        !RAW_FILE_RE.test(file[0]) || names.has(file[0])) throw new Error('录像文件名无效或重复');
    const [filename, size, mtime] = file;
    names.add(filename);
    const relPath = date + '/' + filename;
    if (labelsDoc.segments[relPath]?.marked === true) {
      throw new Error('包含已标记保护的录像，不允许删除');
    }
    const path = join(dir, filename);
    const st = lstatSync(path);
    if (!st.isFile() || st.size !== size || st.mtimeMs !== mtime || nowMs - st.mtimeMs <= 120_000) {
      throw new Error('录像仍在写入或已变化，请刷新后重试');
    }
    return { path, relPath, size };
  });
  const deleted = [];
  let freedBytes = 0;
  for (const target of targets) {
    try {
      unlinkSync(target.path);
      deleted.push(target.relPath);
      freedBytes += target.size;
    } catch {
      break;
    }
  }
  if (deleted.length) {
    removeSegmentLabels(storageDir, cameraId, deleted);
    cleanupEmptyPastDateDir(dir, date, nowMs);
  }
  return { deletedCount: deleted.length, requestedCount: targets.length, freedBytes };
}

/**
 * Delete all finalized, unmarked raw segments for a single date, preserving
 * marked segments and segments still within the active write grace window.
 * @param {string} storageDir
 * @param {string} cameraId
 * @param {string} date
 * @param {{ nowMs?: number; activeGraceMs?: number }} [options]
 * @returns {{
 *   date: string;
 *   deletedCount: number;
 *   freedBytes: number;
 *   keptMarkedCount: number;
 *   keptActiveCount: number;
 * }}
 */
export function pruneUnmarkedDayRecordings(storageDir, cameraId, date, options = {}) {
  if (!CAM_ID_RE.test(cameraId) || !DATE_DIR_RE.test(date)) {
    throw new Error('摄像头或日期格式无效');
  }
  const rawRoot = resolve(storageDir, cameraId, 'raw');
  const dateDir = resolve(rawRoot, date);
  if (!isInside(rawRoot, dateDir)) {
    throw new Error('录像目录无效');
  }
  if (!existsSync(dateDir)) {
    return { date, deletedCount: 0, freedBytes: 0, keptMarkedCount: 0, keptActiveCount: 0 };
  }
  const dirStat = lstatSync(dateDir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new Error('录像目录无效');
  }

  const nowMs = options.nowMs ?? Date.now();
  const activeGraceMs = options.activeGraceMs ?? 120_000;
  const labelsDoc = loadSegmentLabels(storageDir, cameraId);

  const deleted = [];
  let freedBytes = 0;
  let keptMarkedCount = 0;
  let keptActiveCount = 0;

  for (const entry of readDirEntriesSafe(dateDir)) {
    if (!entry.isFile() || entry.isSymbolicLink() || !RAW_FILE_RE.test(entry.name)) {
      continue;
    }
    const relPath = `${date}/${entry.name}`;
    if (labelsDoc.segments[relPath]?.marked === true) {
      keptMarkedCount += 1;
      continue;
    }
    const fullPath = join(dateDir, entry.name);
    let st;
    try {
      st = lstatSync(fullPath);
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err)?.code === 'ENOENT') continue;
      throw err;
    }
    if (!st.isFile() || st.isSymbolicLink()) continue;
    if (nowMs - st.mtimeMs <= activeGraceMs) {
      keptActiveCount += 1;
      continue;
    }
    try {
      unlinkSync(fullPath);
      deleted.push(relPath);
      freedBytes += st.size;
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err)?.code === 'ENOENT') continue;
      throw err;
    }
  }

  if (deleted.length > 0) {
    removeSegmentLabels(storageDir, cameraId, deleted);
  }
  cleanupEmptyPastDateDir(dateDir, date, nowMs);

  return {
    date,
    deletedCount: deleted.length,
    freedBytes,
    keptMarkedCount,
    keptActiveCount,
  };
}

/**
 * Scan raw/ and saved/ recordings for one camera.
 * @param {string} storageDir
 * @param {string} cameraId
 * @param {{
 *   nowMs?: number;
 *   activeGraceMs?: number;
 *   dateFilter?: string;
 *   personFilter?: 'all' | PersonSegmentLabel;
 *   readdirFn?: (p: string, opts: { withFileTypes: true }) => import('node:fs').Dirent[];
 * }} [options]
 * @returns {{
 *   dates: string[];
 *   raw: RecordingSegment[];
 *   saved: RecordingSegment[];
 *   rawBytes: number;
 *   savedBytes: number;
 *   totalBytes: number;
 *   segmentCount: number;
 *   personCount: number;
 *   emptyCount: number;
 *   unclassifiedCount: number;
 *   markedCount: number;
 *   personBytes: number;
 *   emptyBytes: number;
 *   unclassifiedBytes: number;
 *   markedBytes: number;
 *   ioError: StorageIoError | null;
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
  const personFilter = options.personFilter === 'person'
    || options.personFilter === 'empty'
    || options.personFilter === 'unknown'
    ? options.personFilter
    : 'all';

  const camRoot = resolve(storageDir, cameraId);
  const rawRoot = join(camRoot, 'raw');
  const savedRoot = join(camRoot, 'saved');
  const labelsDoc = loadSegmentLabels(storageDir, cameraId);

  /** @type {string[]} */
  const dates = [];
  /** @type {RecordingSegment[]} */
  const raw = [];
  /** @type {RecordingSegment[]} */
  const saved = [];
  let rawBytes = 0;
  let savedBytes = 0;
  let personCount = 0;
  let emptyCount = 0;
  let unclassifiedCount = 0;
  let markedCount = 0;
  let personBytes = 0;
  let emptyBytes = 0;
  let unclassifiedBytes = 0;
  let markedBytes = 0;
  /** @type {StorageIoError | null} */
  let ioError = null;
  const readdirFn = options.readdirFn ?? readdirSync;

  const rawRootRead = readDirEntriesWithDiagnostics(rawRoot, readdirFn);
  if (!ioError && rawRootRead.ioError) ioError = rawRootRead.ioError;
  for (const dateEntry of rawRootRead.entries) {
    if (!dateEntry.isDirectory() || dateEntry.isSymbolicLink() || !DATE_DIR_RE.test(dateEntry.name)) {
      continue;
    }
    const dateStr = dateEntry.name;
    const dateDir = join(rawRoot, dateStr);
    let hasFiles = false;
    const dateDirRead = readDirEntriesWithDiagnostics(dateDir, readdirFn);
    if (!ioError && dateDirRead.ioError) ioError = dateDirRead.ioError;
    for (const fileEntry of dateDirRead.entries) {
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
      const relPath = `${dateStr}/${fileEntry.name}`;
      const meta = labelsDoc.segments[relPath];
      const personLabel = meta?.label ?? 'unknown';
      const marked = meta?.marked === true;
      const markedAt = marked ? (meta?.markedAt ?? null) : null;
      if (marked) {
        markedCount += 1;
        markedBytes += st.size;
      }
      if (personLabel === 'person') {
        personCount += 1;
        personBytes += st.size;
      } else if (personLabel === 'empty') {
        emptyCount += 1;
        emptyBytes += st.size;
      } else {
        unclassifiedCount += 1;
        unclassifiedBytes += st.size;
      }

      const matchesDate = !dateFilter || dateStr === dateFilter;
      const matchesPerson = personFilter === 'all' || personLabel === personFilter;
      if (matchesDate && matchesPerson) {
        raw.push({
          cameraId,
          bucket: 'raw',
          relPath,
          date: dateStr,
          filename: fileEntry.name,
          sizeBytes: st.size,
          mtimeMs: st.mtimeMs,
          recordingActive: nowMs - st.mtimeMs <= activeGraceMs,
          fullPath,
          personLabel,
          personScore: meta?.maxScore ?? null,
          personCount: meta?.personCount ?? null,
          classifiedAt: meta?.classifiedAt ?? null,
          classifySource: meta?.source ?? null,
          marked,
          markedAt,
        });
      }
    }
    if (hasFiles) dates.push(dateStr);
  }

  const savedRootRead = readDirEntriesWithDiagnostics(savedRoot, readdirFn);
  if (!ioError && savedRootRead.ioError) ioError = savedRootRead.ioError;
  for (const fileEntry of savedRootRead.entries) {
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
      personLabel: 'unknown',
      personScore: null,
      personCount: null,
      classifiedAt: null,
      classifySource: null,
      marked: false,
      markedAt: null,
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
    personCount,
    emptyCount,
    unclassifiedCount,
    markedCount,
    personBytes,
    emptyBytes,
    unclassifiedBytes,
    markedBytes,
    ioError,
  };
}

/**
 * Scan all cameras under storageDir and summarize disk usage + free space.
 * @param {string} storageDir
 * @param {{
 *   nowMs?: number;
 *   statfsFn?: (p: string) => { bavail: number; bsize: number; blocks: number };
 *   readdirFn?: (p: string, opts: { withFileTypes: true }) => import('node:fs').Dirent[];
 * }} [options]
 */
export function getStorageOverview(storageDir, options = {}) {
  const root = resolve(storageDir);
  const readdirFn = options.readdirFn ?? readdirSync;
  let totalRawBytes = 0;
  let totalSavedBytes = 0;
  let rawCount = 0;
  let savedCount = 0;
  let personCount = 0;
  let emptyCount = 0;
  let unclassifiedCount = 0;
  let markedCount = 0;
  let personBytes = 0;
  let emptyBytes = 0;
  let unclassifiedBytes = 0;
  let markedBytes = 0;
  /** @type {RecordingSegment[]} */
  const allRaw = [];

  const rootRead = readDirEntriesWithDiagnostics(root, readdirFn);
  /** @type {StorageIoError | null} */
  let ioError = rootRead.ioError;
  const storageDirMissing = rootRead.missing;

  for (const camEntry of rootRead.entries) {
    if (!camEntry.isDirectory() || camEntry.isSymbolicLink() || !CAM_ID_RE.test(camEntry.name)) {
      continue;
    }
    const scan = scanCameraRecordings(root, camEntry.name, { nowMs: options.nowMs, readdirFn });
    if (!ioError && scan.ioError) ioError = scan.ioError;
    totalRawBytes += scan.rawBytes;
    totalSavedBytes += scan.savedBytes;
    rawCount += scan.raw.length;
    savedCount += scan.saved.length;
    personCount += scan.personCount;
    emptyCount += scan.emptyCount;
    unclassifiedCount += scan.unclassifiedCount;
    markedCount += scan.markedCount;
    personBytes += scan.personBytes;
    emptyBytes += scan.emptyBytes;
    unclassifiedBytes += scan.unclassifiedBytes;
    markedBytes += scan.markedBytes;
    allRaw.push(...scan.raw);
  }

  let fsFreeBytes = null;
  let fsTotalBytes = null;
  const statTarget = !storageDirMissing && existsSync(root) ? root : resolve(root, '..');
  if (existsSync(statTarget)) {
    try {
      const fn = options.statfsFn ?? statfsSync;
      const fsInfo = fn(statTarget);
      fsFreeBytes = Number(fsInfo.bavail) * Number(fsInfo.bsize);
      fsTotalBytes = Number(fsInfo.blocks) * Number(fsInfo.bsize);
    } catch (err) {
      if (!ioError) ioError = toStorageIoError(err, statTarget);
    }
  }

  return {
    storageDir: root,
    rawBytes: totalRawBytes,
    savedBytes: totalSavedBytes,
    totalBytes: totalRawBytes + totalSavedBytes,
    rawCount,
    savedCount,
    personCount,
    emptyCount,
    unclassifiedCount,
    markedCount,
    personBytes,
    emptyBytes,
    unclassifiedBytes,
    markedBytes,
    allRaw,
    fsFreeBytes,
    fsTotalBytes,
    ioError,
    storageDirMissing,
  };
}

/**
 * Quota eviction priority: empty (0) -> unknown (1) -> person (2).
 * @param {PersonSegmentLabel} label
 * @returns {number}
 */
function quotaTierRank(label) {
  if (label === 'empty') return 0;
  if (label === 'unknown') return 1;
  return 2;
}

/**
 * Segments are in descending start order per camera. Cover every overlapping
 * file, including short restart fragments and midnight boundaries. Unknown
 * neighbours may still be classified as people by a later offline pass.
 * @param {RecordingSegment[]} raw
 * @param {string} [candidate] a newly classified empty clip, before label persistence
 */
function protectedContext(raw, candidate) {
  const keep = new Set();
  for (const reverse of [false, true]) {
    let cameraId = '';
    let boundary = 0;
    for (const seg of reverse ? [...raw].reverse() : raw) {
      if (cameraId !== seg.cameraId) {
        cameraId = seg.cameraId;
        boundary = reverse ? -Infinity : Infinity;
      }
      if (seg.marked) {
        keep.add(seg);
      }
      const start = parseRawRelPathLocalMs(seg.relPath);
      if (start === null) {
        keep.add(seg);
        continue;
      }
      // Copied files may have a new mtime years after their actual recording.
      const end = Math.min(start + 3610_000, Math.max(start, seg.mtimeMs));
      if (seg.personLabel !== 'empty' && seg.relPath !== candidate) {
        boundary = reverse ? Math.max(boundary, end + 60_000) : start - 60_000;
      } else if (reverse ? start < boundary : end > boundary) {
        keep.add(seg);
      }
    }
  }
  return keep;
}

/** @param {string} storageDir @param {string} cameraId @param {string} relPath */
export function isRecordingContext(storageDir, cameraId, relPath) {
  const { raw } = scanCameraRecordings(storageDir, cameraId);
  const target = raw.find(seg => seg.relPath === relPath);
  return !target || protectedContext(raw, relPath).has(target);
}

/**
 * Batch-delete inactive `empty` raw segments that fall outside `protectedContext`,
 * updating `.segment-labels.json` once and pruning emptied non-today date directories.
 * @param {string} storageDir
 * @param {string} cameraId
 * @param {{ nowMs?: number; activeGraceMs?: number }} [options]
 * @returns {{ deletedCount: number; freedBytes: number; deletedPaths: string[] }}
 */
export function pruneUnprotectedEmptySegments(storageDir, cameraId, options = {}) {
  if (!CAM_ID_RE.test(cameraId)) {
    return { deletedCount: 0, freedBytes: 0, deletedPaths: [] };
  }
  const nowMs = options.nowMs ?? Date.now();
  const activeGraceMs = options.activeGraceMs ?? 120_000;
  const rawRoot = resolve(storageDir, cameraId, 'raw');
  const { raw } = scanCameraRecordings(storageDir, cameraId, { nowMs });
  const keep = protectedContext(raw);

  let deletedCount = 0;
  let freedBytes = 0;
  /** @type {string[]} */
  const deletedPaths = [];
  /** @type {string[]} */
  const removedRelPaths = [];
  /** @type {Set<string>} */
  const touchedDateDirs = new Set();

  for (const seg of raw) {
    if (seg.marked) continue;
    if (seg.personLabel !== 'empty') continue;
    if (nowMs - seg.mtimeMs <= activeGraceMs) continue;
    if (keep.has(seg)) continue;
    const targetPath = resolve(rawRoot, seg.relPath);
    if (!isInside(rawRoot, targetPath) || !existsSync(targetPath)) continue;
    try {
      const st = lstatSync(targetPath);
      if (!st.isFile() || st.isSymbolicLink() || nowMs - st.mtimeMs <= activeGraceMs) {
        continue;
      }
      unlinkSync(targetPath);
      deletedCount += 1;
      freedBytes += st.size;
      deletedPaths.push(`${cameraId}/raw/${seg.relPath}`);
      removedRelPaths.push(seg.relPath);
      touchedDateDirs.add(resolve(targetPath, '..'));
    } catch {
      /* ignore single-file delete error */
    }
  }

  if (removedRelPaths.length > 0) {
    try {
      removeSegmentLabels(storageDir, cameraId, removedRelPaths);
    } catch {
      /* ignore label cleanup failure */
    }
  }

  const todayUtc = new Date(nowMs).toISOString().slice(0, 10);
  const todayLocal = localDateStrFromMs(nowMs);
  for (const dirPath of touchedDateDirs) {
    const dirName = basename(dirPath);
    if (dirName === todayUtc || dirName === todayLocal) continue;
    try {
      if (readdirSync(dirPath).length === 0) {
        rmdirSync(dirPath);
      }
    } catch {
      /* ignore */
    }
  }

  return { deletedCount, freedBytes, deletedPaths };
}

/**
 * In preservation mode stop writing before using the disk reserve. Leave
 * room for the in-flight segment and require extra space before resuming.
 * @param {number | null} freeBytes
 * @param {number} minFreeGb
 * @param {boolean} paused
 */
export function shouldPauseRecording(freeBytes, minFreeGb, paused) {
  return freeBytes === null || freeBytes <= (minFreeGb + (paused ? 1 : 0.25)) * 1024 ** 3;
}

/**
 * Enforce disk quota by deleting raw segments (empty -> unknown -> person, oldest first per tier),
 * never deleting saved/ or active files, and pruning stale `.segment-labels.json` entries.
 * @param {string} storageDir
 * @param {{
 *   preserveRecordings?: boolean;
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

  const preserveMode = Boolean(options.preserveRecordings);
  const lowDiskAtStart = currentFree !== null && currentFree < minFreeBytes;
  if (preserveMode && !lowDiskAtStart) {
    return { deletedCount: 0, freedBytes: 0, remainingTotalBytes: currentTotal, deletedPaths: [] };
  }
  const context = preserveMode ? null : protectedContext(overview.allRaw);
  // In preserve mode when disk is low, evict unmarked segments oldest-first.
  // Otherwise evict empty -> unknown -> person (oldest first within each tier), always sparing marked segments.
  const candidates = overview.allRaw
    .filter(seg => nowMs - seg.mtimeMs > activeGraceMs && !seg.marked && (!context || !context.has(seg)))
    .sort((a, b) =>
      (preserveMode ? 0 : quotaTierRank(a.personLabel) - quotaTierRank(b.personLabel))
      || (a.mtimeMs - b.mtimeMs)
      || a.relPath.localeCompare(b.relPath),
    );

  let deletedCount = 0;
  let freedBytes = 0;
  /** @type {string[]} */
  const deletedPaths = [];
  /** @type {Set<string>} */
  const deletedKeySet = new Set();
  /** @type {Set<string>} */
  const touchedDateDirs = new Set();
  /** @type {Map<string, Set<string>>} */
  const remainingByCam = new Map();

  for (const seg of overview.allRaw) {
    let set = remainingByCam.get(seg.cameraId);
    if (!set) {
      set = new Set();
      remainingByCam.set(seg.cameraId, set);
    }
    set.add(seg.relPath);
  }

  for (const seg of candidates) {
    const overQuota = !preserveMode && currentTotal > maxBytes;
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
      deletedKeySet.add(`${seg.cameraId}\0${seg.relPath}`);
      remainingByCam.get(seg.cameraId)?.delete(seg.relPath);
      touchedDateDirs.add(resolve(seg.fullPath, '..'));
    } catch {
      /* ignore file already removed */
    }
  }

  // Prune deleted and stale entries from each camera's `.segment-labels.json`
  const root = resolve(storageDir);
  for (const camEntry of readDirEntriesSafe(root)) {
    if (!camEntry.isDirectory() || camEntry.isSymbolicLink() || !CAM_ID_RE.test(camEntry.name)) {
      continue;
    }
    const camId = camEntry.name;
    try {
      const labelsPath = resolveSegmentLabelsPath(root, camId);
      if (!existsSync(labelsPath)) continue;
      const doc = loadSegmentLabels(root, camId);
      const validSet = remainingByCam.get(camId) ?? new Set();
      let changed = false;
      for (const relPath of Object.keys(doc.segments)) {
        if (deletedKeySet.has(`${camId}\0${relPath}`) || !validSet.has(relPath)) {
          delete doc.segments[relPath];
          changed = true;
        }
      }
      if (changed) {
        doc.updatedAt = nowMs;
        saveSegmentLabels(root, camId, doc);
      }
    } catch {
      /* ignore label prune failures */
    }
  }

  // Remove empty date folders that are not today's date
  const todayUtc = new Date(nowMs).toISOString().slice(0, 10);
  const todayLocal = localDateStrFromMs(nowMs);
  for (const dirPath of touchedDateDirs) {
    const dirName = basename(dirPath);
    if (dirName === todayUtc || dirName === todayLocal) continue;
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

const TIMESTAMP_ANOMALY_PATTERNS = [
  /non-monotonic dts/i,
  /packet duration:\s*-\d+/i,
  /dts:\s*\d+\s+in stream \d+\s+is out of range/i,
];

/**
 * Return true if an ffmpeg stderr line indicates an upstream RTP/DTS discontinuity.
 * @param {string} line
 * @returns {boolean}
 */
export function isTimestampAnomalyLine(line) {
  const text = String(line ?? '');
  return TIMESTAMP_ANOMALY_PATTERNS.some(re => re.test(text));
}

/**
 * Sliding-window detector for repeated ffmpeg timestamp discontinuity errors
 * (e.g. after go2rtc reconnects upstream while keeping the downstream RTSP socket open).
 * @param {{ threshold?: number; windowMs?: number }} [options]
 */
export function createTimestampAnomalyWatchdog(options = {}) {
  const threshold = Math.max(1, Number.isFinite(Number(options.threshold)) ? Math.trunc(Number(options.threshold)) : 8);
  const windowMs = Math.max(1000, Number.isFinite(Number(options.windowMs)) ? Math.trunc(Number(options.windowMs)) : 10_000);
  /** @type {number[]} */
  let hits = [];

  return {
    /**
     * @param {string} line
     * @param {number} [nowMs]
     * @returns {{ matched: boolean; triggered: boolean; count: number; sample: string | null }}
     */
    recordLine(line, nowMs = Date.now()) {
      if (!isTimestampAnomalyLine(line)) {
        return { matched: false, triggered: false, count: hits.length, sample: null };
      }
      const cutoff = nowMs - windowMs;
      hits = hits.filter(ts => ts >= cutoff);
      hits.push(nowMs);
      const sample = String(line ?? '').trim().slice(0, 180) || null;
      return {
        matched: true,
        triggered: hits.length >= threshold,
        count: hits.length,
        sample,
      };
    },
    reset() {
      hits = [];
    },
  };
}
