import { execFile, spawn } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  clampInt,
  ensurePrivateDir,
  readJsonSafe,
  writeJsonAtomic,
} from '../_shared/config-store.mjs';
import { computeGridDiff, computeLumaGridFromJpeg } from './greeter.mjs';

const execFileAsync = promisify(execFile);

export const PERSON_DETECTOR_MODEL_URLS = Object.freeze([
  'https://hf-mirror.com/Kalray/yolov8/resolve/main/yolov8n.onnx',
  'https://raw.githubusercontent.com/Hyuto/yolov8-onnxruntime-web/master/public/model/yolov8n.onnx',
  'https://huggingface.co/Kalray/yolov8/resolve/main/yolov8n.onnx',
]);

export const DEFAULT_PERSON_CLASSIFIER_CONFIG = Object.freeze({
  enabled: true,
  threshold: 0.30,
  deleteEmpty: true,
  motionDiffThreshold: 3.0,
  liveSampleIntervalSec: 4,
  fallbackYoloIntervalSec: 30,
  backfillEnabled: true,
  backfillSampleIntervalSec: 20,
});

const DEFAULT_INPUT_WIDTH = 640;
const DEFAULT_INPUT_HEIGHT = 640;
const MIN_VALID_MODEL_BYTES = 5_000_000;
const MAX_RECENT_EVENTS = 20;

/**
 * @typedef {{
 *   enabled: boolean;
 *   threshold: number;
 *   deleteEmpty: boolean;
 *   motionDiffThreshold: number;
 *   liveSampleIntervalSec: number;
 *   fallbackYoloIntervalSec: number;
 *   backfillEnabled: boolean;
 *   backfillSampleIntervalSec: number;
 * }} PersonClassifierConfig
 */

/**
 * @typedef {{
 *   relPath: string;
 *   cameraId: string;
 *   label: 'person' | 'empty' | 'unknown';
 *   maxScore: number;
 *   personCount: number;
 *   deleted: boolean;
 *   source: string;
 *   at: number;
 * }} PersonClassifierEvent
 */

/**
 * @typedef {{
 *   classifiedPersonCount: number;
 *   classifiedEmptyCount: number;
 *   deletedEmptyCount: number;
 *   freedEmptyBytes: number;
 *   lastRunAt: number;
 *   lastLatencyMs: number;
 *   lastResult: PersonClassifierEvent | null;
 *   recentEvents: PersonClassifierEvent[];
 * }} PersonClassifierState
 */

/**
 * @typedef {{
 *   score: number;
 *   box: [number, number, number, number];
 * }} YoloPersonDetection
 */

/**
 * Normalize and clamp person classifier configuration.
 * @param {unknown} raw
 * @returns {PersonClassifierConfig}
 */
export function normalizePersonClassifierConfig(raw) {
  const obj = /** @type {Record<string, any>} */ (raw && typeof raw === 'object' ? raw : {});
  const thRaw = Number(obj.threshold);
  const threshold = Number.isFinite(thRaw)
    ? Math.max(0.15, Math.min(0.90, Math.round(thRaw * 100) / 100))
    : DEFAULT_PERSON_CLASSIFIER_CONFIG.threshold;

  const mdRaw = Number(obj.motionDiffThreshold);
  const motionDiffThreshold = Number.isFinite(mdRaw)
    ? Math.max(1.0, Math.min(25.0, Math.round(mdRaw * 10) / 10))
    : DEFAULT_PERSON_CLASSIFIER_CONFIG.motionDiffThreshold;

  return {
    enabled: obj.enabled !== undefined
      ? Boolean(obj.enabled)
      : DEFAULT_PERSON_CLASSIFIER_CONFIG.enabled,
    threshold,
    deleteEmpty: obj.deleteEmpty !== undefined
      ? Boolean(obj.deleteEmpty)
      : DEFAULT_PERSON_CLASSIFIER_CONFIG.deleteEmpty,
    motionDiffThreshold,
    liveSampleIntervalSec: clampInt(obj.liveSampleIntervalSec, 2, 30)
      ?? DEFAULT_PERSON_CLASSIFIER_CONFIG.liveSampleIntervalSec,
    fallbackYoloIntervalSec: clampInt(obj.fallbackYoloIntervalSec, 10, 180)
      ?? DEFAULT_PERSON_CLASSIFIER_CONFIG.fallbackYoloIntervalSec,
    backfillEnabled: obj.backfillEnabled !== undefined
      ? Boolean(obj.backfillEnabled)
      : DEFAULT_PERSON_CLASSIFIER_CONFIG.backfillEnabled,
    backfillSampleIntervalSec: clampInt(obj.backfillSampleIntervalSec, 10, 90)
      ?? DEFAULT_PERSON_CLASSIFIER_CONFIG.backfillSampleIntervalSec,
  };
}

/**
 * Resolve on-disk path to the local YOLOv8n ONNX model inside pluginDataDir.
 * @param {string} pluginDataDir
 * @returns {string}
 */
export function resolvePersonDetectorModelPath(pluginDataDir) {
  return join(resolve(pluginDataDir), 'models', 'yolov8n.onnx');
}

/**
 * Inspect whether the local YOLOv8n ONNX model exists and appears valid.
 * @param {string} pluginDataDir
 * @returns {{ modelPath: string; modelReady: boolean; modelSizeBytes: number }}
 */
export function getPersonDetectorModelInfo(pluginDataDir) {
  const modelPath = resolvePersonDetectorModelPath(pluginDataDir);
  if (!existsSync(modelPath)) {
    return { modelPath, modelReady: false, modelSizeBytes: 0 };
  }
  try {
    const st = lstatSync(modelPath);
    const size = st.isFile() && !st.isSymbolicLink() ? st.size : 0;
    return {
      modelPath,
      modelReady: size >= MIN_VALID_MODEL_BYTES,
      modelSizeBytes: size,
    };
  } catch {
    return { modelPath, modelReady: false, modelSizeBytes: 0 };
  }
}

/**
 * Normalize a single classifier event record.
 * @param {unknown} raw
 * @returns {PersonClassifierEvent | null}
 */
function normalizeClassifierEvent(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const obj = /** @type {Record<string, any>} */ (raw);
  const label = obj.label === 'person' || obj.label === 'empty' ? obj.label : 'unknown';
  return {
    relPath: String(obj.relPath ?? ''),
    cameraId: String(obj.cameraId ?? ''),
    label,
    maxScore: Number.isFinite(Number(obj.maxScore)) ? Number(obj.maxScore) : 0,
    personCount: Number.isFinite(Number(obj.personCount)) ? Math.max(0, Math.trunc(Number(obj.personCount))) : 0,
    deleted: Boolean(obj.deleted),
    source: String(obj.source ?? ''),
    at: Number.isFinite(Number(obj.at)) ? Number(obj.at) : 0,
  };
}

/**
 * @param {string} pluginDataDir
 * @returns {PersonClassifierState}
 */
export function loadPersonClassifierState(pluginDataDir) {
  const p = join(resolve(pluginDataDir), 'person-classifier-state.json');
  const raw = readJsonSafe(p, /** @type {Record<string, any>} */ ({}));
  const recentEvents = Array.isArray(raw?.recentEvents)
    ? raw.recentEvents.map(normalizeClassifierEvent).filter(Boolean).slice(0, MAX_RECENT_EVENTS)
    : [];
  const lastResult = normalizeClassifierEvent(raw?.lastResult);
  return {
    classifiedPersonCount: Number.isFinite(raw?.classifiedPersonCount) && raw.classifiedPersonCount >= 0
      ? Math.trunc(raw.classifiedPersonCount)
      : 0,
    classifiedEmptyCount: Number.isFinite(raw?.classifiedEmptyCount) && raw.classifiedEmptyCount >= 0
      ? Math.trunc(raw.classifiedEmptyCount)
      : 0,
    deletedEmptyCount: Number.isFinite(raw?.deletedEmptyCount) && raw.deletedEmptyCount >= 0
      ? Math.trunc(raw.deletedEmptyCount)
      : 0,
    freedEmptyBytes: Number.isFinite(raw?.freedEmptyBytes) && raw.freedEmptyBytes >= 0
      ? Math.trunc(raw.freedEmptyBytes)
      : 0,
    lastRunAt: Number.isFinite(raw?.lastRunAt) ? Number(raw.lastRunAt) : 0,
    lastLatencyMs: Number.isFinite(raw?.lastLatencyMs) ? Math.max(0, Number(raw.lastLatencyMs)) : 0,
    lastResult,
    recentEvents: /** @type {PersonClassifierEvent[]} */ (recentEvents),
  };
}

/**
 * @param {string} pluginDataDir
 * @param {PersonClassifierState} state
 */
export function savePersonClassifierState(pluginDataDir, state) {
  ensurePrivateDir(resolve(pluginDataDir));
  const p = join(resolve(pluginDataDir), 'person-classifier-state.json');
  writeJsonAtomic(p, {
    classifiedPersonCount: Math.max(0, Math.trunc(state.classifiedPersonCount || 0)),
    classifiedEmptyCount: Math.max(0, Math.trunc(state.classifiedEmptyCount || 0)),
    deletedEmptyCount: Math.max(0, Math.trunc(state.deletedEmptyCount || 0)),
    freedEmptyBytes: Math.max(0, Math.trunc(state.freedEmptyBytes || 0)),
    lastRunAt: state.lastRunAt || 0,
    lastLatencyMs: Math.max(0, Math.round(state.lastLatencyMs || 0)),
    lastResult: state.lastResult ?? null,
    recentEvents: Array.isArray(state.recentEvents) ? state.recentEvents.slice(0, MAX_RECENT_EVENTS) : [],
  });
}

/**
 * Record a classification result into persistent telemetry state.
 * @param {string} pluginDataDir
 * @param {PersonClassifierEvent & { latencyMs?: number; freedBytes?: number }} event
 */
export function recordPersonClassifierEvent(pluginDataDir, event) {
  const st = loadPersonClassifierState(pluginDataDir);
  st.lastRunAt = event.at || Date.now();
  if (Number.isFinite(event.latencyMs) && Number(event.latencyMs) > 0) {
    st.lastLatencyMs = Math.round(Number(event.latencyMs));
  }
  if (event.label === 'person') {
    st.classifiedPersonCount += 1;
  } else if (event.label === 'empty') {
    st.classifiedEmptyCount += 1;
  }
  if (event.deleted) {
    st.deletedEmptyCount += 1;
    st.freedEmptyBytes += Math.max(0, Math.trunc(event.freedBytes || 0));
  }
  const cleanEvent = {
    relPath: event.relPath,
    cameraId: event.cameraId,
    label: event.label,
    maxScore: Math.round((Number(event.maxScore) || 0) * 1000) / 1000,
    personCount: Math.max(0, Math.trunc(event.personCount || 0)),
    deleted: Boolean(event.deleted),
    source: event.source,
    at: st.lastRunAt,
  };
  st.lastResult = cleanEvent;
  st.recentEvents = [cleanEvent, ...st.recentEvents].slice(0, MAX_RECENT_EVENTS);
  savePersonClassifierState(pluginDataDir, st);
  return st;
}

/**
 * Record deferred deletions of previously classified `empty` segments without
 * double-counting `classifiedEmptyCount`.
 * @param {string} pluginDataDir
 * @param {number} deletedCount
 * @param {number} freedBytes
 * @param {number} [at]
 */
export function recordDeferredEmptyPrune(pluginDataDir, deletedCount, freedBytes, at = Date.now()) {
  const count = Math.max(0, Math.trunc(deletedCount || 0));
  if (count <= 0) {
    return loadPersonClassifierState(pluginDataDir);
  }
  const st = loadPersonClassifierState(pluginDataDir);
  st.deletedEmptyCount += count;
  st.freedEmptyBytes += Math.max(0, Math.trunc(freedBytes || 0));
  st.lastRunAt = Math.max(st.lastRunAt || 0, at);
  savePersonClassifierState(pluginDataDir, st);
  return st;
}

/**
 * Ensure `yolov8n.onnx` exists locally in pluginDataDir, downloading from mirror URLs if missing.
 * @param {string} pluginDataDir
 * @param {{ fetchFn?: typeof fetch; force?: boolean; urls?: readonly string[] }} [deps]
 * @returns {Promise<{ modelPath: string; modelReady: boolean; modelSizeBytes: number; downloaded: boolean; sourceUrl?: string }>}
 */
export async function ensurePersonDetectorModel(pluginDataDir, deps = {}) {
  const info = getPersonDetectorModelInfo(pluginDataDir);
  if (info.modelReady && !deps.force) {
    return { ...info, downloaded: false };
  }

  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  const urls = deps.urls?.length ? deps.urls : PERSON_DETECTOR_MODEL_URLS;
  const modelsDir = join(resolve(pluginDataDir), 'models');
  ensurePrivateDir(resolve(pluginDataDir));
  mkdirSync(modelsDir, { recursive: true, mode: 0o750 });

  /** @type {string[]} */
  const errors = [];
  for (const url of urls) {
    const tmpPath = join(modelsDir, `.tmp-yolov8n-${process.pid}-${Date.now()}.onnx`);
    try {
      const res = await fetchFn(url, { signal: AbortSignal.timeout(120_000) });
      if (!res.ok) {
        errors.push(`${url} -> HTTP ${res.status}`);
        continue;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < MIN_VALID_MODEL_BYTES) {
        errors.push(`${url} -> truncated (${buf.length} bytes)`);
        continue;
      }
      writeFileSync(tmpPath, buf, { mode: 0o640 });
      renameSync(tmpPath, info.modelPath);
      const refreshed = getPersonDetectorModelInfo(pluginDataDir);
      return {
        ...refreshed,
        downloaded: true,
        sourceUrl: url,
      };
    } catch (err) {
      errors.push(`${url} -> ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath);
      } catch {
        /* ignore cleanup error */
      }
    }
  }

  throw new Error(`下载本地人物检测模型失败：${errors.join('；')}`);
}

/**
 * Compute IoU between two [x1, y1, x2, y2] boxes.
 * @param {[number, number, number, number]} a
 * @param {[number, number, number, number]} b
 * @returns {number}
 */
function boxIou(a, b) {
  const x1 = Math.max(a[0], b[0]);
  const y1 = Math.max(a[1], b[1]);
  const x2 = Math.min(a[2], b[2]);
  const y2 = Math.min(a[3], b[3]);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  if (inter <= 0) return 0;
  const areaA = Math.max(0, a[2] - a[0]) * Math.max(0, a[3] - a[1]);
  const areaB = Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
  const union = areaA + areaB - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * Parse YOLOv8 COCO output tensor (`[1, 84, N]` or `[1, N, 84]`), inspecting class 0 (`person` at index 4)
 * across all anchors and applying IoU NMS.
 * @param {Float32Array | ArrayLike<number>} data
 * @param {readonly number[]} dims
 * @param {{ threshold?: number; iouThreshold?: number; numClasses?: number }} [options]
 * @returns {{
 *   hasPerson: boolean;
 *   personCount: number;
 *   maxScore: number;
 *   maxRawScore: number;
 *   detections: YoloPersonDetection[];
 * }}
 */
export function parseYoloPersonOutput(data, dims, options = {}) {
  const threshold = Number.isFinite(options.threshold)
    ? Math.max(0.05, Math.min(0.95, Number(options.threshold)))
    : DEFAULT_PERSON_CLASSIFIER_CONFIG.threshold;
  const iouThreshold = Number.isFinite(options.iouThreshold) ? Number(options.iouThreshold) : 0.45;

  if (!Array.isArray(dims) || dims.length < 3) {
    return { hasPerson: false, personCount: 0, maxScore: 0, maxRawScore: 0, detections: [] };
  }

  const d1 = Number(dims[1]);
  const d2 = Number(dims[2]);
  if (!Number.isFinite(d1) || !Number.isFinite(d2) || d1 <= 0 || d2 <= 0) {
    return { hasPerson: false, personCount: 0, maxScore: 0, maxRawScore: 0, detections: [] };
  }

  const expectedStride = Number.isFinite(options.numClasses) && Number(options.numClasses) >= 1
    ? 4 + Math.trunc(Number(options.numClasses))
    : 84;

  /** @type {'channels_first' | 'anchors_first' | null} */
  let layout = null;
  let stride = 0;
  let numAnchors = 0;

  if (d1 === expectedStride && d2 !== expectedStride) {
    layout = 'channels_first';
    stride = d1;
    numAnchors = d2;
  } else if (d2 === expectedStride && d1 !== expectedStride) {
    layout = 'anchors_first';
    stride = d2;
    numAnchors = d1;
  } else if (d1 >= 5 && d1 <= 128 && d2 > d1) {
    layout = 'channels_first';
    stride = d1;
    numAnchors = d2;
  } else if (d2 >= 5 && d2 <= 128 && d1 >= d2) {
    layout = 'anchors_first';
    stride = d2;
    numAnchors = d1;
  } else if (d1 >= 5 && d1 <= 128) {
    layout = 'channels_first';
    stride = d1;
    numAnchors = d2;
  } else if (d2 >= 5 && d2 <= 128) {
    layout = 'anchors_first';
    stride = d2;
    numAnchors = d1;
  }

  if (!layout || numAnchors <= 0 || stride < 5) {
    return { hasPerson: false, personCount: 0, maxScore: 0, maxRawScore: 0, detections: [] };
  }

  const readVal = (anchorIdx, chIdx) => (
    layout === 'channels_first'
      ? Number(data[chIdx * numAnchors + anchorIdx] ?? 0)
      : Number(data[anchorIdx * stride + chIdx] ?? 0)
  );

  let maxRawScore = 0;
  /** @type {YoloPersonDetection[]} */
  const rawCandidates = [];

  for (let i = 0; i < numAnchors; i += 1) {
    const score = readVal(i, 4); // COCO class 0 = person
    if (!Number.isFinite(score)) continue;
    if (score > maxRawScore) maxRawScore = score;
    if (score < threshold) continue;

    const cx = readVal(i, 0);
    const cy = readVal(i, 1);
    const w = Math.max(0, readVal(i, 2));
    const h = Math.max(0, readVal(i, 3));
    rawCandidates.push({
      score,
      box: [cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2],
    });
  }

  rawCandidates.sort((a, b) => b.score - a.score);

  /** @type {YoloPersonDetection[]} */
  const detections = [];
  for (const cand of rawCandidates) {
    let suppressed = false;
    for (const prev of detections) {
      if (boxIou(prev.box, cand.box) > iouThreshold) {
        suppressed = true;
        break;
      }
    }
    if (!suppressed) {
      detections.push(cand);
    }
  }

  const maxScore = detections.length > 0 ? detections[0].score : 0;
  return {
    hasPerson: detections.length > 0,
    personCount: detections.length,
    maxScore,
    maxRawScore,
    detections,
  };
}

/**
 * Decode an encoded JPEG image into a 1x3xHxW planar NCHW Float32Array ([0..1]) via local `ffmpeg`.
 * @param {Buffer} jpegBytes
 * @param {number} [width]
 * @param {number} [height]
 * @param {{ spawnFn?: typeof spawn }} [deps]
 * @returns {Promise<Float32Array>}
 */
export async function decodeJpegToNchw(
  jpegBytes,
  width = DEFAULT_INPUT_WIDTH,
  height = DEFAULT_INPUT_HEIGHT,
  deps = {},
) {
  const spawnFn = deps.spawnFn ?? spawn;
  const w = Math.max(128, Math.min(1280, Math.trunc(width)));
  const h = Math.max(128, Math.min(1280, Math.trunc(height)));

  const rgbBytes = await new Promise((resolveRgb, rejectRgb) => {
    const child = spawnFn('ffmpeg', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'image2pipe',
      '-i',
      'pipe:0',
      '-frames:v',
      '1',
      '-vf',
      `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:black`,
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb24',
      'pipe:1',
    ], { stdio: ['pipe', 'pipe', 'pipe'] });

    /** @type {Buffer[]} */
    const outChunks = [];
    /** @type {Buffer[]} */
    const errChunks = [];
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      rejectRgb(err);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      fail(new Error('ffmpeg RGB decode timeout'));
    }, 8000);
    timer.unref?.();

    child.on('error', err => {
      clearTimeout(timer);
      fail(err);
    });
    child.stdin?.on('error', () => { /* ignore EPIPE if ffmpeg exits early */ });
    child.stdout?.on('data', c => outChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    child.stderr?.on('data', c => errChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    child.once('close', code => {
      clearTimeout(timer);
      if (settled) return;
      const merged = Buffer.concat(outChunks);
      const expected = w * h * 3;
      if (code !== 0 || merged.length < expected) {
        const msg = Buffer.concat(errChunks).toString('utf8').trim();
        settled = true;
        rejectRgb(new Error(msg || `ffmpeg exited code=${code}, bytes=${merged.length}`));
        return;
      }
      settled = true;
      resolveRgb(merged.subarray(0, expected));
    });
    child.stdin?.end(jpegBytes);
  });

  const plane = w * h;
  const nchw = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i += 1) {
    const base = i * 3;
    nchw[i] = rgbBytes[base] / 255;
    nchw[plane + i] = rgbBytes[base + 1] / 255;
    nchw[2 * plane + i] = rgbBytes[base + 2] / 255;
  }
  return nchw;
}

/** @type {Map<string, Promise<any>>} */
const SESSION_CACHE = new Map();

/**
 * Load or reuse CPU-bounded ONNX Runtime session for `yolov8n.onnx`.
 * @param {string} modelPath
 */
async function getOrCreateSession(modelPath) {
  const st = statSync(modelPath);
  const key = `${modelPath}|${Math.trunc(st.mtimeMs)}`;
  let pending = SESSION_CACHE.get(key);
  if (!pending) {
    SESSION_CACHE.clear();
    pending = (async () => {
      const ort = await import('onnxruntime-node');
      return ort.InferenceSession.create(modelPath, {
        executionProviders: ['cpu'],
        intraOpNumThreads: 2,
        interOpNumThreads: 1,
      });
    })();
    SESSION_CACHE.set(key, pending);
  }
  try {
    return await pending;
  } catch (err) {
    SESSION_CACHE.delete(key);
    throw err;
  }
}

/**
 * Resolve input [height, width] from ONNX session metadata when statically defined.
 * @param {any} session
 * @returns {{ width: number; height: number }}
 */
export function resolveSessionInputSize(session) {
  const meta = session?.inputMetadata?.[0];
  const shape = meta && 'shape' in meta && Array.isArray(meta.shape) ? meta.shape : null;
  if (shape && shape.length >= 4) {
    const h = Number(shape[2]);
    const w = Number(shape[3]);
    if (
      Number.isInteger(h) && Number.isInteger(w)
      && h >= 128 && h <= 1280
      && w >= 128 && w <= 1280
    ) {
      return { width: w, height: h };
    }
  }
  return { width: DEFAULT_INPUT_WIDTH, height: DEFAULT_INPUT_HEIGHT };
}

/**
 * Run local CPU YOLOv8n COCO person detection against a JPEG buffer.
 * @param {Buffer} jpegBytes
 * @param {Partial<PersonClassifierConfig>} rawCfg
 * @param {string} pluginDataDir
 * @param {{
 *   spawnFn?: typeof spawn;
 *   detectPersonFn?: (args: {
 *     jpegBytes: Buffer;
 *     config: PersonClassifierConfig;
 *     pluginDataDir: string;
 *   }) => Promise<{
 *     hasPerson: boolean;
 *     personCount?: number;
 *     maxScore?: number;
 *     maxRawScore?: number;
 *     latencyMs?: number;
 *     detections?: YoloPersonDetection[];
 *     modelReady?: boolean;
 *   }>;
 * }} [deps]
 * @returns {Promise<{
 *   hasPerson: boolean;
 *   personCount: number;
 *   maxScore: number;
 *   maxRawScore: number;
 *   latencyMs: number;
 *   detections: YoloPersonDetection[];
 *   modelReady: boolean;
 * }>}
 */
export async function runLocalPersonDetection(jpegBytes, rawCfg, pluginDataDir, deps = {}) {
  const cfg = normalizePersonClassifierConfig(rawCfg);

  if (typeof deps.detectPersonFn === 'function') {
    const startedAt = Date.now();
    const custom = await deps.detectPersonFn({ jpegBytes, config: cfg, pluginDataDir });
    const hasPerson = Boolean(custom.hasPerson);
    const maxScore = Number.isFinite(custom.maxScore) ? Number(custom.maxScore) : (hasPerson ? cfg.threshold : 0);
    const maxRawScore = Number.isFinite(custom.maxRawScore) ? Number(custom.maxRawScore) : maxScore;
    return {
      hasPerson,
      personCount: Number.isFinite(custom.personCount)
        ? Math.max(0, Math.trunc(Number(custom.personCount)))
        : (hasPerson ? 1 : 0),
      maxScore,
      maxRawScore,
      latencyMs: Number.isFinite(custom.latencyMs) ? Math.max(1, Number(custom.latencyMs)) : Math.max(1, Date.now() - startedAt),
      detections: Array.isArray(custom.detections) ? custom.detections : [],
      modelReady: custom.modelReady ?? true,
    };
  }

  const info = getPersonDetectorModelInfo(pluginDataDir);
  if (!info.modelReady) {
    throw new Error('Person detector ONNX model not downloaded');
  }

  const startedAt = Date.now();
  const ort = await import('onnxruntime-node');
  const session = await getOrCreateSession(info.modelPath);
  const { width, height } = resolveSessionInputSize(session);
  const nchw = await decodeJpegToNchw(jpegBytes, width, height, deps);
  const inputName = session.inputNames?.[0] || 'images';
  const inputTensor = new ort.Tensor('float32', nchw, [1, 3, height, width]);
  const outputs = await session.run({ [inputName]: inputTensor });
  const outputName = session.outputNames?.[0] || Object.keys(outputs)[0];
  const outTensor = outputName ? outputs[outputName] : undefined;
  const parsed = outTensor
    ? parseYoloPersonOutput(/** @type {Float32Array} */ (outTensor.data), outTensor.dims, {
        threshold: cfg.threshold,
      })
    : { hasPerson: false, personCount: 0, maxScore: 0, maxRawScore: 0, detections: [] };
  const latencyMs = Math.max(1, Date.now() - startedAt);

  return {
    ...parsed,
    latencyMs,
    modelReady: true,
  };
}

/**
 * Probe video duration in seconds via `ffprobe`.
 * @param {string} videoPath
 * @returns {Promise<number | null>}
 */
export async function probeVideoDurationSec(videoPath) {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'error',
        '-show_entries',
        'format=duration',
        '-of',
        'default=noprint_wrappers=1:nokey=1',
        videoPath,
      ],
      { timeout: 8000 },
    );
    const dur = Number(String(stdout ?? '').trim());
    return Number.isFinite(dur) && dur > 0 ? dur : null;
  } catch {
    return null;
  }
}

/**
 * Extract a single JPEG frame at `offsetSec` from an MP4 recording segment.
 * @param {string} videoPath
 * @param {number} offsetSec
 * @returns {Promise<Buffer | null>}
 */
export async function extractFrameJpegAt(videoPath, offsetSec) {
  try {
    const sec = Math.max(0, Number(offsetSec) || 0).toFixed(2);
    const { stdout } = await execFileAsync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-skip_frame',
        'nokey',
        '-noaccurate_seek',
        '-ss',
        sec,
        '-i',
        videoPath,
        '-an',
        '-sn',
        '-dn',
        '-frames:v',
        '1',
        '-vf',
        'scale=640:-2',
        '-f',
        'image2',
        '-c:v',
        'mjpeg',
        '-q:v',
        '4',
        'pipe:1',
      ],
      { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024, timeout: 10_000 },
    );
    return Buffer.isBuffer(stdout) && stdout.length >= 256 ? stdout : null;
  } catch {
    return null;
  }
}

/**
 * Parse a `raw` relative path (`YYYY-MM-DD/HH-MM-SS.mp4`) using the host local clock
 * (matching `ffmpeg -strftime 1`).
 * @param {string} relPath
 * @returns {number | null}
 */
export function parseRawRelPathLocalMs(relPath) {
  const m = /^(\d{4})-(\d{2})-(\d{2})\/(\d{2})-(\d{2})-(\d{2})\.mp4$/.exec(String(relPath ?? '').trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const hh = Number(m[4]);
  const mm = Number(m[5]);
  const ss = Number(m[6]);
  const dt = new Date(y, mo - 1, d, hh, mm, ss, 0);
  const ms = dt.getTime();
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Build evenly distributed sample timestamps across a segment duration.
 * @param {number} durationSec
 * @param {number} intervalSec
 * @returns {number[]}
 */
export function buildSegmentSampleTimes(durationSec, intervalSec) {
  const dur = Math.max(1, Number(durationSec) || 600);
  const step = Math.max(10, Number(intervalSec) || 20);
  if (dur <= 15) {
    const raw = [
      Math.max(0.5, Math.round(dur * 0.15 * 10) / 10),
      Math.max(0.5, Math.round(dur * 0.5 * 10) / 10),
      Math.max(0.5, Math.round(dur * 0.85 * 10) / 10),
    ];
    return [...new Set(raw.map(t => Math.min(dur - 0.5, t)))];
  }

  const start = Math.min(5, Math.max(1, Math.floor(dur * 0.05)));
  const end = Math.max(start, Math.floor(dur - 3));
  const effectiveStep = Math.max(step, Math.ceil(Math.max(1, end - start) / 59));
  /** @type {number[]} */
  const times = [];
  for (let t = start; t <= end; t += effectiveStep) {
    times.push(t);
  }
  if (times.length === 0 || end - times[times.length - 1] >= 4) {
    times.push(end);
  }
  return times;
}

const TERMINAL_UNKNOWN_BACKFILL_REASONS = new Set([
  'insufficient_coverage',
  'file_unreadable',
  'file_empty',
]);

/**
 * Return true if an `unknown` backfill reason indicates a file-level failure that
 * will not resolve on repeated periodic retries without manual intervention/repair.
 * @param {string | null | undefined} reason
 * @returns {boolean}
 */
export function isTerminalUnknownBackfillReason(reason) {
  return TERMINAL_UNKNOWN_BACKFILL_REASONS.has(String(reason ?? ''));
}

/**
 * Return true if automatic backfill/scan-now should skip a segment
 * (already labeled `person`/`empty`, or previously settled as `unknown` by backfill/manual).
 * @param {{ personLabel?: string; classifySource?: string | null } | null | undefined} seg
 * @returns {boolean}
 */
export function shouldSkipAutoBackfillSegment(seg) {
  if (!seg || seg.personLabel !== 'unknown') return true;
  if (typeof seg.classifySource === 'string') {
    const src = seg.classifySource.trim();
    if (src.startsWith('backfill:') || src.startsWith('manual:')) {
      return true;
    }
  }
  return false;
}

/**
 * Classify a finished MP4 video segment offline with high-recall anti-false-delete safeguards:
 * - Motion gating + periodic fallback YOLO checks
 * - Boundary +-5s re-check on borderline scores or high motion spikes
 * - Early exit as `person` on first detection >= threshold
 * - Fail-safe `unknown` whenever model is missing, coverage < 80%, or inference fails
 *
 * @param {string} videoPath
 * @param {Partial<PersonClassifierConfig>} rawCfg
 * @param {string} pluginDataDir
 * @param {{
 *   fallbackDurationSec?: number;
 *   probeDurationFn?: (videoPath: string) => Promise<number | null>;
 *   extractFrameFn?: (videoPath: string, offsetSec: number) => Promise<Buffer | null>;
 *   computeLumaGridFn?: (jpegBytes: Buffer) => Promise<Buffer | null>;
 *   detectPersonFn?: Parameters<typeof runLocalPersonDetection>[3]['detectPersonFn'];
 *   spawnFn?: typeof spawn;
 * }} [deps]
 * @returns {Promise<{
 *   label: 'person' | 'empty' | 'unknown';
 *   reason: string;
 *   maxScore: number;
 *   maxRawScore: number;
 *   personCount: number;
 *   hits: number;
 *   sampledFrames: number;
 *   yoloFrames: number;
 *   durationSec: number;
 *   latencyMs: number;
 * }>}
 */
export async function classifyVideoSegment(videoPath, rawCfg, pluginDataDir, deps = {}) {
  const startedAt = Date.now();
  const cfg = normalizePersonClassifierConfig(rawCfg);

  if (!deps.detectPersonFn) {
    const info = getPersonDetectorModelInfo(pluginDataDir);
    if (!info.modelReady) {
      return {
        label: 'unknown',
        reason: 'model_missing',
        maxScore: 0,
        maxRawScore: 0,
        personCount: 0,
        hits: 0,
        sampledFrames: 0,
        yoloFrames: 0,
        durationSec: 0,
        latencyMs: Math.max(1, Date.now() - startedAt),
      };
    }
  }

  let fileSize = 0;
  try {
    const st = statSync(videoPath);
    if (!st.isFile()) {
      return {
        label: 'unknown',
        reason: 'file_unreadable',
        maxScore: 0,
        maxRawScore: 0,
        personCount: 0,
        hits: 0,
        sampledFrames: 0,
        yoloFrames: 0,
        durationSec: 0,
        latencyMs: Math.max(1, Date.now() - startedAt),
      };
    }
    fileSize = st.size;
  } catch {
    if (!deps.probeDurationFn && !deps.extractFrameFn) {
      return {
        label: 'unknown',
        reason: 'file_unreadable',
        maxScore: 0,
        maxRawScore: 0,
        personCount: 0,
        hits: 0,
        sampledFrames: 0,
        yoloFrames: 0,
        durationSec: 0,
        latencyMs: Math.max(1, Date.now() - startedAt),
      };
    }
    fileSize = 1;
  }

  if (fileSize <= 0) {
    return {
      label: 'unknown',
      reason: 'file_empty',
      maxScore: 0,
      maxRawScore: 0,
      personCount: 0,
      hits: 0,
      sampledFrames: 0,
      yoloFrames: 0,
      durationSec: 0,
      latencyMs: Math.max(1, Date.now() - startedAt),
    };
  }

  const probedDuration = deps.probeDurationFn
    ? await deps.probeDurationFn(videoPath).catch(() => null)
    : await probeVideoDurationSec(videoPath);
  const durationSec = Number.isFinite(probedDuration) && Number(probedDuration) > 0
    ? Number(probedDuration)
    : (Number.isFinite(deps.fallbackDurationSec) && Number(deps.fallbackDurationSec) > 0
        ? Number(deps.fallbackDurationSec)
        : 600);

  const extractFn = deps.extractFrameFn ?? extractFrameJpegAt;
  const lumaFn = deps.computeLumaGridFn ?? computeLumaGridFromJpeg;
  const times = buildSegmentSampleTimes(durationSec, cfg.backfillSampleIntervalSec);
  const fallbackSpanSec = Math.min(40, cfg.backfillSampleIntervalSec * 2);
  const borderlineFloor = Math.max(0.18, Math.round((cfg.threshold - 0.12) * 100) / 100);

  /** @type {Map<string, Buffer | null>} */
  const frameCache = new Map();
  /** @type {Set<string>} */
  const yoloVisited = new Set();

  const fetchFrameCached = async (sec) => {
    const key = sec.toFixed(1);
    if (frameCache.has(key)) return frameCache.get(key) ?? null;
    const buf = await extractFn(videoPath, sec).catch(() => null);
    const valid = Buffer.isBuffer(buf) && buf.length >= 128 ? buf : null;
    frameCache.set(key, valid);
    return valid;
  };

  let sampledFrames = 0;
  let yoloFrames = 0;
  let maxRawScore = 0;
  let lastYoloSec = -Infinity;
  /** @type {Buffer | null} */
  let prevLumaGrid = null;
  let boundaryCheckFailed = false;

  const runYoloAt = async (sec, jpeg) => {
    const key = sec.toFixed(1);
    yoloVisited.add(key);
    const res = await runLocalPersonDetection(jpeg, cfg, pluginDataDir, deps);
    yoloFrames += 1;
    lastYoloSec = sec;
    if (res.maxRawScore > maxRawScore) maxRawScore = res.maxRawScore;
    return res;
  };

  try {
    for (let idx = 0; idx < times.length; idx += 1) {
      const sec = times[idx];
      const jpeg = await fetchFrameCached(sec);
      if (!jpeg) {
        continue;
      }
      sampledFrames += 1;

      const grid = await lumaFn(jpeg).catch(() => null);
      const diff = prevLumaGrid && grid ? computeGridDiff(prevLumaGrid, grid) : 0;
      if (grid) prevLumaGrid = grid;

      const isEdgeFrame = idx === 0 || idx === times.length - 1;
      const shouldRunYolo = isEdgeFrame
        || diff >= cfg.motionDiffThreshold
        || (sec - lastYoloSec) >= fallbackSpanSec;
      if (!shouldRunYolo) continue;

      const res = await runYoloAt(sec, jpeg);
      if (res.hasPerson) {
        return {
          label: 'person',
          reason: 'detected',
          maxScore: res.maxScore,
          maxRawScore,
          personCount: res.personCount,
          hits: 1,
          sampledFrames,
          yoloFrames,
          durationSec,
          latencyMs: Math.max(1, Date.now() - startedAt),
        };
      }

      const needsBoundaryRecheck = res.maxRawScore >= borderlineFloor || diff >= cfg.motionDiffThreshold * 1.5;
      if (needsBoundaryRecheck) {
        for (const offset of [-5, 5]) {
          const targetSec = Math.round((sec + offset) * 10) / 10;
          if (targetSec < 0 || targetSec >= durationSec) continue;
          const key = targetSec.toFixed(1);
          if (yoloVisited.has(key)) continue;

          const neighborJpeg = await fetchFrameCached(targetSec);
          if (!neighborJpeg) {
            boundaryCheckFailed = true;
            continue;
          }
          const neighborRes = await runYoloAt(targetSec, neighborJpeg);
          if (neighborRes.hasPerson) {
            return {
              label: 'person',
              reason: 'boundary_recheck',
              maxScore: neighborRes.maxScore,
              maxRawScore,
              personCount: neighborRes.personCount,
              hits: 1,
              sampledFrames,
              yoloFrames,
              durationSec,
              latencyMs: Math.max(1, Date.now() - startedAt),
            };
          }
        }
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      label: 'unknown',
      reason: msg.includes('not downloaded') ? 'model_missing' : 'inference_error',
      maxScore: maxRawScore,
      maxRawScore,
      personCount: 0,
      hits: 0,
      sampledFrames,
      yoloFrames,
      durationSec,
      latencyMs: Math.max(1, Date.now() - startedAt),
    };
  }

  const minRequiredFrames = times.length >= 3
    ? Math.max(2, Math.ceil(times.length * 0.8))
    : Math.min(2, times.length);
  if (sampledFrames < minRequiredFrames || yoloFrames < 2 || boundaryCheckFailed) {
    return {
      label: 'unknown',
      reason: 'insufficient_coverage',
      maxScore: maxRawScore,
      maxRawScore,
      personCount: 0,
      hits: 0,
      sampledFrames,
      yoloFrames,
      durationSec,
      latencyMs: Math.max(1, Date.now() - startedAt),
    };
  }

  return {
    label: 'empty',
    reason: 'no_person_detected',
    maxScore: maxRawScore,
    maxRawScore,
    personCount: 0,
    hits: 0,
    sampledFrames,
    yoloFrames,
    durationSec,
    latencyMs: Math.max(1, Date.now() - startedAt),
  };
}
