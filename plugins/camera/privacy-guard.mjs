import { spawn } from 'node:child_process';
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
import {
  ensurePrivateDir,
  readJsonSafe,
  writeJsonAtomic,
} from '../_shared/config-store.mjs';
import { decodeImageToRgb } from './local-face.mjs';
import {
  getPersonDetectorModelInfo,
  runLocalPersonDetection,
} from './person-classifier.mjs';

export const NUDENET_V3_LABELS = Object.freeze([
  'FEMALE_GENITALIA_COVERED',
  'FACE_FEMALE',
  'BUTTOCKS_EXPOSED',
  'FEMALE_BREAST_EXPOSED',
  'FEMALE_GENITALIA_EXPOSED',
  'MALE_BREAST_EXPOSED',
  'ANUS_EXPOSED',
  'FEET_EXPOSED',
  'BELLY_COVERED',
  'FEET_COVERED',
  'ARMPITS_COVERED',
  'ARMPITS_EXPOSED',
  'FACE_MALE',
  'BELLY_EXPOSED',
  'MALE_GENITALIA_EXPOSED',
  'ANUS_COVERED',
  'FEMALE_BREAST_COVERED',
  'BUTTOCKS_COVERED',
]);

export const SENSITIVE_EXPOSED_LABELS = Object.freeze([
  'FEMALE_BREAST_EXPOSED',
  'FEMALE_GENITALIA_EXPOSED',
  'MALE_GENITALIA_EXPOSED',
  'BUTTOCKS_EXPOSED',
  'ANUS_EXPOSED',
]);

export const MALE_SHIRTLESS_LABEL = 'MALE_BREAST_EXPOSED';
export const EXPOSED_BELLY_LABEL = 'BELLY_EXPOSED';

export const PRIVACY_GUARD_MODEL_URLS = Object.freeze([
  'https://hf-mirror.com/zhangsongbo365/nudenet_onnx/resolve/main/320n.onnx',
  'https://raw.githubusercontent.com/notAI-tech/NudeNet/v3/nudenet/320n.onnx',
  'https://huggingface.co/zhangsongbo365/nudenet_onnx/resolve/main/320n.onnx',
]);

export const DEFAULT_PRIVACY_GUARD_CONFIG = Object.freeze({
  enabled: true,
  threshold: 0.5,
  allowMaleShirtless: true,
  failClosed: true,
});

const MODEL_INPUT_SIZE = 320;
const MIN_VALID_MODEL_BYTES = 5_000_000;

/**
 * @typedef {{
 *   enabled: boolean;
 *   threshold: number;
 *   allowMaleShirtless: boolean;
 *   failClosed: boolean;
 * }} PrivacyGuardConfig
 */

/**
 * @typedef {{
 *   blockCount: number;
 *   lastCheckedAt: number;
 *   lastBlockedAt: number;
 *   lastBlockedLabels: string[];
 *   lastLatencyMs: number;
 * }} PrivacyGuardState
 */

/**
 * @typedef {{
 *   label: string;
 *   score: number;
 *   box: [number, number, number, number];
 * }} NudeNetDetection
 */

/**
 * @param {unknown} raw
 * @returns {PrivacyGuardConfig}
 */
export function normalizePrivacyGuardConfig(raw) {
  const obj = /** @type {Record<string, any>} */ (raw && typeof raw === 'object' ? raw : {});
  const thRaw = Number(obj.threshold);
  const threshold = Number.isFinite(thRaw)
    ? Math.max(0.25, Math.min(0.95, Math.round(thRaw * 100) / 100))
    : DEFAULT_PRIVACY_GUARD_CONFIG.threshold;
  return {
    enabled: obj.enabled !== undefined ? Boolean(obj.enabled) : DEFAULT_PRIVACY_GUARD_CONFIG.enabled,
    threshold,
    allowMaleShirtless: obj.allowMaleShirtless !== undefined
      ? Boolean(obj.allowMaleShirtless)
      : DEFAULT_PRIVACY_GUARD_CONFIG.allowMaleShirtless,
    failClosed: obj.failClosed !== undefined ? Boolean(obj.failClosed) : DEFAULT_PRIVACY_GUARD_CONFIG.failClosed,
  };
}

/**
 * Compute the set of NudeNet v3 labels considered sensitive/blocked under current policy.
 * When `allowMaleShirtless` is true, `MALE_BREAST_EXPOSED` and `BELLY_EXPOSED` are allowed;
 * when false, both exposed male chest and exposed belly are also blocked.
 * @param {Partial<PrivacyGuardConfig>} [rawCfg]
 * @returns {Set<string>}
 */
export function getBlockedPrivacyLabels(rawCfg) {
  const cfg = normalizePrivacyGuardConfig(rawCfg);
  const blocked = new Set(SENSITIVE_EXPOSED_LABELS);
  if (!cfg.allowMaleShirtless) {
    blocked.add(MALE_SHIRTLESS_LABEL);
    blocked.add(EXPOSED_BELLY_LABEL);
  }
  return blocked;
}

/**
 * Resolve on-disk path to the quantized/lightweight NudeNet 320n ONNX model inside pluginDataDir.
 * @param {string} pluginDataDir
 * @returns {string}
 */
export function resolvePrivacyGuardModelPath(pluginDataDir) {
  return join(resolve(pluginDataDir), 'models', 'nudenet-320n.onnx');
}

/**
 * @param {string} pluginDataDir
 * @returns {PrivacyGuardState}
 */
export function loadPrivacyGuardState(pluginDataDir) {
  const p = join(resolve(pluginDataDir), 'privacy-guard-state.json');
  const raw = readJsonSafe(p, /** @type {Record<string, any>} */ ({}));
  return {
    blockCount: Number.isFinite(raw?.blockCount) && raw.blockCount >= 0 ? Math.trunc(raw.blockCount) : 0,
    lastCheckedAt: Number.isFinite(raw?.lastCheckedAt) ? Number(raw.lastCheckedAt) : 0,
    lastBlockedAt: Number.isFinite(raw?.lastBlockedAt) ? Number(raw.lastBlockedAt) : 0,
    lastBlockedLabels: Array.isArray(raw?.lastBlockedLabels)
      ? raw.lastBlockedLabels.map(x => String(x)).filter(Boolean).slice(0, 10)
      : [],
    lastLatencyMs: Number.isFinite(raw?.lastLatencyMs) ? Math.max(0, Number(raw.lastLatencyMs)) : 0,
  };
}

/**
 * @param {string} pluginDataDir
 * @param {PrivacyGuardState} state
 */
export function savePrivacyGuardState(pluginDataDir, state) {
  ensurePrivateDir(resolve(pluginDataDir));
  const p = join(resolve(pluginDataDir), 'privacy-guard-state.json');
  writeJsonAtomic(p, {
    blockCount: Math.max(0, Math.trunc(state.blockCount || 0)),
    lastCheckedAt: state.lastCheckedAt || 0,
    lastBlockedAt: state.lastBlockedAt || 0,
    lastBlockedLabels: Array.isArray(state.lastBlockedLabels) ? state.lastBlockedLabels.slice(0, 10) : [],
    lastLatencyMs: Math.max(0, Math.round(state.lastLatencyMs || 0)),
  });
}

/**
 * Inspect whether the local ONNX model exists and appears valid.
 * @param {string} pluginDataDir
 * @returns {{ modelPath: string; modelReady: boolean; modelSizeBytes: number }}
 */
export function getPrivacyGuardModelInfo(pluginDataDir) {
  const modelPath = resolvePrivacyGuardModelPath(pluginDataDir);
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
 * Parse YOLOv8 NudeNet v3 output tensor (`[1, 22, N]` or `[1, N, 22]`), run class-aware NMS,
 * and evaluate against configured privacy policy (`allowMaleShirtless`).
 * @param {Float32Array | ArrayLike<number>} data
 * @param {readonly number[]} dims
 * @param {Partial<PrivacyGuardConfig> & { iouThreshold?: number }} [options]
 * @returns {{
 *   detections: NudeNetDetection[];
 *   blockedDetections: NudeNetDetection[];
 *   allowedMaleShirtless: boolean;
 * }}
 */
export function parseNudeNetOutput(data, dims, options = {}) {
  const cfg = normalizePrivacyGuardConfig(options);
  const iouThreshold = Number.isFinite(options.iouThreshold) ? Number(options.iouThreshold) : 0.45;
  const numClasses = NUDENET_V3_LABELS.length;
  const stride = 4 + numClasses; // 22

  if (!Array.isArray(dims) || dims.length < 3) {
    return { detections: [], blockedDetections: [], allowedMaleShirtless: false };
  }
  const d1 = Number(dims[1]);
  const d2 = Number(dims[2]);
  /** @type {'channels_first' | 'anchors_first' | null} */
  let layout = null;
  let numAnchors = 0;
  if (d1 === stride && d2 > 0) {
    layout = 'channels_first';
    numAnchors = d2;
  } else if (d2 === stride && d1 > 0) {
    layout = 'anchors_first';
    numAnchors = d1;
  }
  if (!layout || numAnchors <= 0) {
    return { detections: [], blockedDetections: [], allowedMaleShirtless: false };
  }

  const readVal = (anchorIdx, chIdx) => (
    layout === 'channels_first'
      ? Number(data[chIdx * numAnchors + anchorIdx] ?? 0)
      : Number(data[anchorIdx * stride + chIdx] ?? 0)
  );

  const minScore = Math.min(cfg.threshold, 0.25);
  /** @type {NudeNetDetection[]} */
  const rawCandidates = [];

  for (let i = 0; i < numAnchors; i += 1) {
    let bestClassIdx = -1;
    let bestScore = -1;
    for (let c = 0; c < numClasses; c += 1) {
      const s = readVal(i, 4 + c);
      if (s > bestScore) {
        bestScore = s;
        bestClassIdx = c;
      }
    }
    if (bestClassIdx < 0 || bestScore < minScore) continue;
    const cx = readVal(i, 0);
    const cy = readVal(i, 1);
    const w = Math.max(0, readVal(i, 2));
    const h = Math.max(0, readVal(i, 3));
    const x1 = cx - w / 2;
    const y1 = cy - h / 2;
    const x2 = cx + w / 2;
    const y2 = cy + h / 2;
    rawCandidates.push({
      label: NUDENET_V3_LABELS[bestClassIdx] ?? `CLASS_${bestClassIdx}`,
      score: bestScore,
      box: [x1, y1, x2, y2],
    });
  }

  rawCandidates.sort((a, b) => b.score - a.score);

  /** @type {NudeNetDetection[]} */
  const keptAfterNms = [];
  for (const cand of rawCandidates) {
    let suppressed = false;
    for (const prev of keptAfterNms) {
      if (prev.label === cand.label && boxIou(prev.box, cand.box) > iouThreshold) {
        suppressed = true;
        break;
      }
    }
    if (!suppressed) {
      keptAfterNms.push(cand);
    }
  }

  const detections = keptAfterNms.filter(d => d.score >= cfg.threshold);
  const blockedLabels = getBlockedPrivacyLabels(cfg);
  const blockedDetections = detections.filter(d => blockedLabels.has(d.label));
  const allowedMaleShirtless = cfg.allowMaleShirtless
    && detections.some(d => d.label === MALE_SHIRTLESS_LABEL);

  return { detections, blockedDetections, allowedMaleShirtless };
}

/**
 * Decode an encoded JPEG image into a 1x3x320x320 planar NCHW Float32Array ([0..1]) via local `ffmpeg`.
 * @param {Buffer} jpegBytes
 * @param {{ spawnFn?: typeof spawn }} [deps]
 * @returns {Promise<Float32Array>}
 */
export async function decodeJpegToNchw320(jpegBytes, deps = {}) {
  const spawnFn = deps.spawnFn ?? spawn;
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
      `scale=${MODEL_INPUT_SIZE}:${MODEL_INPUT_SIZE}:force_original_aspect_ratio=decrease,pad=${MODEL_INPUT_SIZE}:${MODEL_INPUT_SIZE}:(ow-iw)/2:(oh-ih)/2:black`,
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
    }, 6000);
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
      const expected = MODEL_INPUT_SIZE * MODEL_INPUT_SIZE * 3;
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

  const plane = MODEL_INPUT_SIZE * MODEL_INPUT_SIZE;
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
 * Load or reuse CPU-bounded ONNX Runtime session for `nudenet-320n.onnx`.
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
 * Ensure `nudenet-320n.onnx` exists locally in pluginDataDir, downloading from mirror URLs if missing.
 * @param {string} pluginDataDir
 * @param {{ fetchFn?: typeof fetch; force?: boolean; urls?: readonly string[] }} [deps]
 * @returns {Promise<{ modelPath: string; modelReady: boolean; modelSizeBytes: number; downloaded: boolean; sourceUrl?: string }>}
 */
export async function ensurePrivacyGuardModel(pluginDataDir, deps = {}) {
  const info = getPrivacyGuardModelInfo(pluginDataDir);
  if (info.modelReady && !deps.force) {
    return { ...info, downloaded: false };
  }

  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  const urls = deps.urls?.length ? deps.urls : PRIVACY_GUARD_MODEL_URLS;
  const modelsDir = join(resolve(pluginDataDir), 'models');
  ensurePrivateDir(resolve(pluginDataDir));
  mkdirSync(modelsDir, { recursive: true, mode: 0o750 });

  /** @type {string[]} */
  const errors = [];
  for (const url of urls) {
    const tmpPath = join(modelsDir, `.tmp-320n-${process.pid}-${Date.now()}.onnx`);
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
      const refreshed = getPrivacyGuardModelInfo(pluginDataDir);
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

  throw new Error(`下载本地隐私检测模型失败：${errors.join('；')}`);
}

/**
 * Map a center-padded YOLOv8 640x640 person bounding box back into full-image pixel crop bounds
 * with safety padding around the person so distant bodies fill NudeNet's 320x320 input cleanly.
 * @param {[number, number, number, number]} yoloBox
 * @param {number} imgW
 * @param {number} imgH
 * @param {number} [yoloSize]
 * @param {number} [padRatio]
 * @returns {[number, number, number, number] | null}
 */
export function mapYoloBoxToImageCrop(yoloBox, imgW, imgH, yoloSize = 640, padRatio = 0.12) {
  if (!(imgW > 0 && imgH > 0)) return null;
  const scale = Math.min(yoloSize / imgW, yoloSize / imgH);
  if (!(scale > 0)) return null;
  const padX = (yoloSize - imgW * scale) / 2;
  const padY = (yoloSize - imgH * scale) / 2;
  const rawX1 = (yoloBox[0] - padX) / scale;
  const rawY1 = (yoloBox[1] - padY) / scale;
  const rawX2 = (yoloBox[2] - padX) / scale;
  const rawY2 = (yoloBox[3] - padY) / scale;
  const bw = Math.max(0, rawX2 - rawX1);
  const bh = Math.max(0, rawY2 - rawY1);
  if (bw < 12 || bh < 12) return null;
  const mx = bw * padRatio;
  const my = bh * padRatio;
  const x1 = Math.max(0, Math.floor(rawX1 - mx));
  const y1 = Math.max(0, Math.floor(rawY1 - my));
  const x2 = Math.min(imgW, Math.ceil(rawX2 + mx));
  const y2 = Math.min(imgH, Math.ceil(rawY2 + my));
  if (x2 - x1 < 16 || y2 - y1 < 16) return null;
  return [x1, y1, x2, y2];
}

/**
 * Crop a sub-region `[x1, y1, x2, y2]` from an in-memory RGB24 image and letterbox-resize it
 * into a 1x3x320x320 planar NCHW Float32Array ([0..1]) without spawning extra ffmpeg processes.
 * @param {Buffer | Uint8Array} rgb
 * @param {number} imgW
 * @param {number} imgH
 * @param {[number, number, number, number]} cropBox
 * @returns {Float32Array}
 */
export function cropAndLetterboxRgb320(rgb, imgW, imgH, cropBox) {
  const cx1 = Math.max(0, Math.min(imgW - 1, Math.floor(cropBox[0])));
  const cy1 = Math.max(0, Math.min(imgH - 1, Math.floor(cropBox[1])));
  const cx2 = Math.max(cx1 + 1, Math.min(imgW, Math.ceil(cropBox[2])));
  const cy2 = Math.max(cy1 + 1, Math.min(imgH, Math.ceil(cropBox[3])));
  const cropW = cx2 - cx1;
  const cropH = cy2 - cy1;

  const scale = Math.min(MODEL_INPUT_SIZE / cropW, MODEL_INPUT_SIZE / cropH);
  const dstW = Math.max(1, Math.min(MODEL_INPUT_SIZE, Math.round(cropW * scale)));
  const dstH = Math.max(1, Math.min(MODEL_INPUT_SIZE, Math.round(cropH * scale)));
  const offX = Math.floor((MODEL_INPUT_SIZE - dstW) / 2);
  const offY = Math.floor((MODEL_INPUT_SIZE - dstH) / 2);

  const plane = MODEL_INPUT_SIZE * MODEL_INPUT_SIZE;
  const nchw = new Float32Array(3 * plane);

  for (let y = 0; y < dstH; y += 1) {
    const sy = cy1 + Math.min(cropH - 1, (y + 0.5) / scale - 0.5);
    const y0 = Math.max(cy1, Math.floor(sy));
    const y1 = Math.min(cy2 - 1, y0 + 1);
    const fy = Math.max(0, sy - y0);
    const fy0 = 1 - fy;
    const row0 = y0 * imgW;
    const row1 = y1 * imgW;
    const dstRow = (offY + y) * MODEL_INPUT_SIZE + offX;

    for (let x = 0; x < dstW; x += 1) {
      const sx = cx1 + Math.min(cropW - 1, (x + 0.5) / scale - 0.5);
      const x0 = Math.max(cx1, Math.floor(sx));
      const x1 = Math.min(cx2 - 1, x0 + 1);
      const fx = Math.max(0, sx - x0);
      const fx0 = 1 - fx;

      const i00 = (row0 + x0) * 3;
      const i10 = (row0 + x1) * 3;
      const i01 = (row1 + x0) * 3;
      const i11 = (row1 + x1) * 3;
      const di = dstRow + x;

      const r = fx0 * fy0 * rgb[i00] + fx * fy0 * rgb[i10] + fx0 * fy * rgb[i01] + fx * fy * rgb[i11];
      const g = fx0 * fy0 * rgb[i00 + 1] + fx * fy0 * rgb[i10 + 1] + fx0 * fy * rgb[i01 + 1] + fx * fy * rgb[i11 + 1];
      const b = fx0 * fy0 * rgb[i00 + 2] + fx * fy0 * rgb[i10 + 2] + fx0 * fy * rgb[i01 + 2] + fx * fy * rgb[i11 + 2];

      nchw[di] = r / 255;
      nchw[plane + di] = g / 255;
      nchw[2 * plane + di] = b / 255;
    }
  }
  return nchw;
}

/**
 * Run local CPU NudeNet v3 inference against a JPEG buffer, running both full-frame detection
 * and per-person YOLO-cropped magnification (when local YOLOv8n is available) so distant figures
 * in wide-angle indoor rooms are not missed due to 320px downscaling.
 * @param {Buffer} jpegBytes
 * @param {Partial<PrivacyGuardConfig>} rawCfg
 * @param {string} pluginDataDir
 * @param {{ spawnFn?: typeof spawn }} [deps]
 * @returns {Promise<{
 *   blocked: boolean;
 *   modelReady: boolean;
 *   latencyMs: number;
 *   personCropsChecked: number;
 *   detections: NudeNetDetection[];
 *   blockedDetections: NudeNetDetection[];
 *   allowedMaleShirtless: boolean;
 * }>}
 */
export async function runLocalNudeNetDetection(jpegBytes, rawCfg, pluginDataDir, deps = {}) {
  const cfg = normalizePrivacyGuardConfig(rawCfg);
  const info = getPrivacyGuardModelInfo(pluginDataDir);
  if (!info.modelReady) {
    throw new Error('Privacy guard ONNX model not downloaded');
  }

  const startedAt = Date.now();
  const ort = await import('onnxruntime-node');
  const session = await getOrCreateSession(info.modelPath);
  const inputName = session.inputNames?.[0] || 'images';

  /** @param {Float32Array} nchw */
  const inferTensor = async (nchw) => {
    const inputTensor = new ort.Tensor('float32', nchw, [1, 3, MODEL_INPUT_SIZE, MODEL_INPUT_SIZE]);
    const outputs = await session.run({ [inputName]: inputTensor });
    const outputName = session.outputNames?.[0] || Object.keys(outputs)[0];
    const outTensor = outputName ? outputs[outputName] : undefined;
    return outTensor
      ? parseNudeNetOutput(/** @type {Float32Array} */ (outTensor.data), outTensor.dims, cfg)
      : { detections: [], blockedDetections: [], allowedMaleShirtless: false };
  };

  /** @type {NudeNetDetection[]} */
  const allDetections = [];
  /** @type {NudeNetDetection[]} */
  const allBlocked = [];
  let allowedMaleShirtless = false;
  let personCropsChecked = 0;

  // Decode once into full RGB (up to 1280px) so full-frame + every person crop share one decode
  let decoded = null;
  try {
    decoded = await decodeImageToRgb(jpegBytes, 1280, deps);
  } catch {
    decoded = null;
  }

  const fullNchw = decoded
    ? cropAndLetterboxRgb320(decoded.rgb, decoded.width, decoded.height, [0, 0, decoded.width, decoded.height])
    : await decodeJpegToNchw320(jpegBytes, deps);

  const fullParsed = await inferTensor(fullNchw);
  allDetections.push(...fullParsed.detections);
  allBlocked.push(...fullParsed.blockedDetections);
  allowedMaleShirtless = allowedMaleShirtless || fullParsed.allowedMaleShirtless;

  // Stage 2: magnify each detected person via local YOLOv8n so far-away figures don't shrink to a few pixels
  if (decoded && getPersonDetectorModelInfo(pluginDataDir).modelReady) {
    try {
      const yolo = await runLocalPersonDetection(jpegBytes, { threshold: 0.2 }, pluginDataDir, deps);
      const topPersons = (yolo.detections ?? []).slice(0, 4);
      for (const person of topPersons) {
        const cropBox = mapYoloBoxToImageCrop(person.box, decoded.width, decoded.height, 640, 0.12);
        if (!cropBox) continue;
        // Skip crop if the person already fills almost the entire frame (>80% width & height)
        if ((cropBox[2] - cropBox[0]) >= decoded.width * 0.85 && (cropBox[3] - cropBox[1]) >= decoded.height * 0.85) {
          continue;
        }
        const cropNchw = cropAndLetterboxRgb320(decoded.rgb, decoded.width, decoded.height, cropBox);
        const cropParsed = await inferTensor(cropNchw);
        personCropsChecked += 1;
        allDetections.push(...cropParsed.detections);
        allBlocked.push(...cropParsed.blockedDetections);
        allowedMaleShirtless = allowedMaleShirtless || cropParsed.allowedMaleShirtless;
      }
    } catch {
      /* YOLO crop stage is best-effort enhancement on top of full-frame NudeNet */
    }
  }

  // Deduplicate merged detections by keeping the highest score per label
  /** @param {NudeNetDetection[]} list */
  const dedupeByLabel = (list) => {
    /** @type {Map<string, NudeNetDetection>} */
    const byLabel = new Map();
    for (const d of list) {
      const prev = byLabel.get(d.label);
      if (!prev || d.score > prev.score) byLabel.set(d.label, d);
    }
    return Array.from(byLabel.values()).sort((a, b) => b.score - a.score);
  };

  const detections = dedupeByLabel(allDetections);
  const blockedDetections = dedupeByLabel(allBlocked);
  const latencyMs = Math.max(1, Date.now() - startedAt);

  return {
    blocked: blockedDetections.length > 0,
    modelReady: true,
    latencyMs,
    personCropsChecked,
    detections,
    blockedDetections,
    allowedMaleShirtless,
  };
}

/**
 * Evaluate local privacy guard on a frame before any external upload to Gemini API.
 * Always runs strictly locally on 196 CPU without sending images off-host.
 * @param {Buffer} jpegBytes
 * @param {Partial<PrivacyGuardConfig>} rawCfg
 * @param {string} pluginDataDir
 * @param {{
 *   nowFn?: () => number;
 *   spawnFn?: typeof spawn;
 *   privacyGuardFn?: (args: {
 *     jpegBytes: Buffer;
 *     config: PrivacyGuardConfig;
 *     pluginDataDir: string;
 *   }) => Promise<{
 *     blocked: boolean;
 *     skipped?: boolean;
 *     reason: string;
 *     modelReady?: boolean;
 *     latencyMs?: number;
 *     detections?: NudeNetDetection[];
 *     blockedDetections?: NudeNetDetection[];
 *     allowedMaleShirtless?: boolean;
 *   }>;
 * }} [deps]
 * @returns {Promise<{
 *   blocked: boolean;
 *   skipped: boolean;
 *   reason: string;
 *   modelReady: boolean;
 *   latencyMs: number;
 *   detections: NudeNetDetection[];
 *   blockedDetections: NudeNetDetection[];
 *   allowedMaleShirtless: boolean;
 * }>}
 */
export async function evaluatePrivacyGuard(jpegBytes, rawCfg, pluginDataDir, deps = {}) {
  const cfg = normalizePrivacyGuardConfig(rawCfg);
  const nowMs = typeof deps.nowFn === 'function' ? deps.nowFn() : Date.now();
  const info = getPrivacyGuardModelInfo(pluginDataDir);

  if (!cfg.enabled) {
    return {
      blocked: false,
      skipped: true,
      reason: 'disabled',
      modelReady: info.modelReady,
      latencyMs: 0,
      detections: [],
      blockedDetections: [],
      allowedMaleShirtless: false,
    };
  }

  /** @param {{ blocked: boolean; latencyMs: number; blockedLabels?: string[] }} entry */
  const recordTelemetry = (entry) => {
    try {
      const st = loadPrivacyGuardState(pluginDataDir);
      st.lastCheckedAt = nowMs;
      st.lastLatencyMs = entry.latencyMs;
      if (entry.blocked) {
        st.blockCount += 1;
        st.lastBlockedAt = nowMs;
        if (entry.blockedLabels?.length) {
          st.lastBlockedLabels = entry.blockedLabels;
        }
      }
      savePrivacyGuardState(pluginDataDir, st);
    } catch {
      /* ignore state persistence errors */
    }
  };

  if (typeof deps.privacyGuardFn === 'function') {
    const custom = await deps.privacyGuardFn({ jpegBytes, config: cfg, pluginDataDir });
    const blockedLabels = (custom.blockedDetections ?? []).map(d => d.label);
    const out = {
      blocked: Boolean(custom.blocked),
      skipped: Boolean(custom.skipped),
      reason: custom.reason || (custom.blocked ? 'custom_blocked' : 'ok'),
      modelReady: custom.modelReady ?? true,
      latencyMs: custom.latencyMs ?? 0,
      detections: custom.detections ?? [],
      blockedDetections: custom.blockedDetections ?? [],
      allowedMaleShirtless: Boolean(custom.allowedMaleShirtless),
    };
    recordTelemetry({ blocked: out.blocked, latencyMs: out.latencyMs, blockedLabels });
    return out;
  }

  if (!info.modelReady) {
    const blocked = cfg.failClosed;
    recordTelemetry({ blocked, latencyMs: 0, blockedLabels: blocked ? ['MODEL_MISSING'] : [] });
    return {
      blocked,
      skipped: !blocked,
      reason: blocked ? 'model_missing' : 'model_missing_open',
      modelReady: false,
      latencyMs: 0,
      detections: [],
      blockedDetections: [],
      allowedMaleShirtless: false,
    };
  }

  try {
    const res = await runLocalNudeNetDetection(jpegBytes, cfg, pluginDataDir, deps);
    const blockedLabels = res.blockedDetections.map(d => d.label);
    recordTelemetry({ blocked: res.blocked, latencyMs: res.latencyMs, blockedLabels });
    return {
      blocked: res.blocked,
      skipped: false,
      reason: res.blocked ? 'nudity_detected' : (res.allowedMaleShirtless ? 'male_shirtless_allowed' : 'clean'),
      modelReady: true,
      latencyMs: res.latencyMs,
      detections: res.detections,
      blockedDetections: res.blockedDetections,
      allowedMaleShirtless: res.allowedMaleShirtless,
    };
  } catch (err) {
    const blocked = cfg.failClosed;
    recordTelemetry({ blocked, latencyMs: 0, blockedLabels: blocked ? ['INFERENCE_ERROR'] : [] });
    return {
      blocked,
      skipped: !blocked,
      reason: blocked ? 'inference_error' : `inference_error_open:${err instanceof Error ? err.message : String(err)}`,
      modelReady: info.modelReady,
      latencyMs: 0,
      detections: [],
      blockedDetections: [],
      allowedMaleShirtless: false,
    };
  }
}
