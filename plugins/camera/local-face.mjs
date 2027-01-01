import { spawn } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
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
import { listPersonRefs } from './greeter.mjs';

export const LOCAL_FACE_MODEL_ID = 'local-buffalo-s';
export const LOCAL_FACE_DET_FILENAME = 'face-det-scrfd-500m.onnx';
export const LOCAL_FACE_REC_FILENAME = 'face-rec-w600k-mbf.onnx';

export const LOCAL_FACE_DET_URLS = Object.freeze([
  'https://hf-mirror.com/immich-app/buffalo_s/resolve/main/detection/model.onnx',
  'https://huggingface.co/immich-app/buffalo_s/resolve/main/detection/model.onnx',
]);

export const LOCAL_FACE_REC_URLS = Object.freeze([
  'https://hf-mirror.com/immich-app/buffalo_s/resolve/main/recognition/model.onnx',
  'https://huggingface.co/immich-app/buffalo_s/resolve/main/recognition/model.onnx',
]);

export const DEFAULT_LOCAL_FACE_MIN_SIMILARITY = 0.36;
export const DEFAULT_FACE_DET_THRESHOLD = 0.45;
export const DEFAULT_MIN_FACE_PX = 20;
export const DEFAULT_AMBIGUITY_MARGIN = 0.05;

const MIN_VALID_DET_BYTES = 1_500_000;
const MIN_VALID_REC_BYTES = 8_000_000;
const SCRFD_INPUT_SIZE = 640;
const ARCFACE_INPUT_SIZE = 112;
const MAX_DECODE_WIDTH = 1920;
const MAX_FACES_PER_FRAME = 8;
const EMBEDDING_CACHE_VERSION = 1;

/** Standard InsightFace 5-point ArcFace 112x112 landmark template. */
export const ARCFACE_DST_112 = Object.freeze([
  Object.freeze([38.2946, 51.6963]),
  Object.freeze([73.5318, 51.5014]),
  Object.freeze([56.0252, 71.7366]),
  Object.freeze([41.5493, 92.3655]),
  Object.freeze([70.7299, 92.2041]),
]);

/**
 * @typedef {{
 *   score: number;
 *   box: [number, number, number, number];
 *   kps: Array<[number, number]>;
 * }} DetectedFace
 */

/**
 * @typedef {DetectedFace & { embedding: Float32Array }} EmbeddedFace
 */

/**
 * @typedef {{
 *   id: string;
 *   name: string;
 *   role?: string;
 *   reason?: string;
 *   embeddings: Float32Array[];
 *   centroid: Float32Array | null;
 * }} PersonFaceProfile
 */

/**
 * Clamp local ArcFace cosine similarity threshold to [0.20, 0.80].
 * @param {unknown} raw
 * @returns {number}
 */
export function normalizeLocalFaceSimilarity(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_LOCAL_FACE_MIN_SIMILARITY;
  return Math.max(0.2, Math.min(0.8, Math.round(n * 100) / 100));
}

/**
 * Resolve on-disk paths for the local SCRFD detector and ArcFace recognizer models.
 * @param {string} pluginDataDir
 * @returns {{ detPath: string; recPath: string; modelsDir: string }}
 */
export function resolveLocalFaceModelPaths(pluginDataDir) {
  const modelsDir = join(resolve(pluginDataDir), 'models');
  return {
    modelsDir,
    detPath: join(modelsDir, LOCAL_FACE_DET_FILENAME),
    recPath: join(modelsDir, LOCAL_FACE_REC_FILENAME),
  };
}

/**
 * Inspect local face detection & recognition ONNX model readiness.
 * @param {string} pluginDataDir
 * @returns {{
 *   modelId: string;
 *   ready: boolean;
 *   detPath: string;
 *   detReady: boolean;
 *   detSizeBytes: number;
 *   recPath: string;
 *   recReady: boolean;
 *   recSizeBytes: number;
 *   totalSizeBytes: number;
 * }}
 */
export function getLocalFaceModelInfo(pluginDataDir) {
  const { detPath, recPath } = resolveLocalFaceModelPaths(pluginDataDir);
  const check = (p, minBytes) => {
    if (!existsSync(p)) return { ready: false, sizeBytes: 0 };
    try {
      const st = lstatSync(p);
      const size = st.isFile() && !st.isSymbolicLink() ? st.size : 0;
      return { ready: size >= minBytes, sizeBytes: size };
    } catch {
      return { ready: false, sizeBytes: 0 };
    }
  };
  const det = check(detPath, MIN_VALID_DET_BYTES);
  const rec = check(recPath, MIN_VALID_REC_BYTES);
  return {
    modelId: LOCAL_FACE_MODEL_ID,
    ready: det.ready && rec.ready,
    detPath,
    detReady: det.ready,
    detSizeBytes: det.sizeBytes,
    recPath,
    recReady: rec.ready,
    recSizeBytes: rec.sizeBytes,
    totalSizeBytes: det.sizeBytes + rec.sizeBytes,
  };
}

/**
 * Download a single ONNX model atomically with mirror fallback.
 * @param {{
 *   targetPath: string;
 *   modelsDir: string;
 *   minBytes: number;
 *   urls: readonly string[];
 *   label: string;
 *   fetchFn: typeof fetch;
 * }} opts
 * @returns {Promise<{ downloaded: boolean; sourceUrl: string }>}
 */
async function downloadModelFile(opts) {
  /** @type {string[]} */
  const errors = [];
  for (const url of opts.urls) {
    const tmpPath = join(opts.modelsDir, `.tmp-${opts.label}-${process.pid}-${Date.now()}.onnx`);
    try {
      const res = await opts.fetchFn(url, { signal: AbortSignal.timeout(120_000) });
      if (!res.ok) {
        errors.push(`${url} -> HTTP ${res.status}`);
        continue;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < opts.minBytes) {
        errors.push(`${url} -> truncated (${buf.length} bytes)`);
        continue;
      }
      writeFileSync(tmpPath, buf, { mode: 0o640 });
      renameSync(tmpPath, opts.targetPath);
      return { downloaded: true, sourceUrl: url };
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
  throw new Error(`下载本地人脸模型（${opts.label}）失败：${errors.join('；')}`);
}

/**
 * Ensure both SCRFD-500M and ArcFace w600k_mbf ONNX models exist locally on disk.
 * @param {string} pluginDataDir
 * @param {{
 *   fetchFn?: typeof fetch;
 *   force?: boolean;
 *   detUrls?: readonly string[];
 *   recUrls?: readonly string[];
 * }} [deps]
 */
export async function ensureLocalFaceModels(pluginDataDir, deps = {}) {
  const info = getLocalFaceModelInfo(pluginDataDir);
  if (info.ready && !deps.force) {
    return { ...info, downloaded: false, downloadedFiles: /** @type {string[]} */ ([]) };
  }

  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  const { modelsDir, detPath, recPath } = resolveLocalFaceModelPaths(pluginDataDir);
  ensurePrivateDir(resolve(pluginDataDir));
  mkdirSync(modelsDir, { recursive: true, mode: 0o750 });

  /** @type {string[]} */
  const downloadedFiles = [];
  if (!info.detReady || deps.force) {
    await downloadModelFile({
      targetPath: detPath,
      modelsDir,
      minBytes: MIN_VALID_DET_BYTES,
      urls: deps.detUrls?.length ? deps.detUrls : LOCAL_FACE_DET_URLS,
      label: 'scrfd-500m',
      fetchFn,
    });
    downloadedFiles.push(LOCAL_FACE_DET_FILENAME);
  }
  if (!info.recReady || deps.force) {
    await downloadModelFile({
      targetPath: recPath,
      modelsDir,
      minBytes: MIN_VALID_REC_BYTES,
      urls: deps.recUrls?.length ? deps.recUrls : LOCAL_FACE_REC_URLS,
      label: 'w600k-mbf',
      fetchFn,
    });
    downloadedFiles.push(LOCAL_FACE_REC_FILENAME);
  }

  const refreshed = getLocalFaceModelInfo(pluginDataDir);
  return {
    ...refreshed,
    downloaded: downloadedFiles.length > 0,
    downloadedFiles,
  };
}

/**
 * L2-normalize a numeric vector into a unit-length Float32Array.
 * @param {ArrayLike<number>} vec
 * @returns {Float32Array}
 */
export function l2Normalize(vec) {
  const out = new Float32Array(vec.length);
  let sumSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const v = Number(vec[i]) || 0;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (!(norm > 1e-12)) return out;
  for (let i = 0; i < vec.length; i += 1) {
    out[i] = (Number(vec[i]) || 0) / norm;
  }
  return out;
}

/**
 * Compute cosine similarity between two embedding vectors in [-1, 1].
 * @param {ArrayLike<number>} a
 * @param {ArrayLike<number>} b
 * @returns {number}
 */
export function cosineSimilarity(a, b) {
  if (!a || !b || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const va = Number(a[i]) || 0;
    const vb = Number(b[i]) || 0;
    dot += va * vb;
    na += va * va;
    nb += vb * vb;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  if (!(denom > 1e-12)) return 0;
  return Math.max(-1, Math.min(1, dot / denom));
}

/**
 * Average multiple embeddings and L2-normalize the resulting centroid vector.
 * @param {Array<ArrayLike<number>>} embeddings
 * @returns {Float32Array | null}
 */
export function averageNormalizedEmbeddings(embeddings) {
  if (!Array.isArray(embeddings) || embeddings.length === 0) return null;
  const dim = embeddings[0]?.length ?? 0;
  if (dim <= 0) return null;
  const sum = new Float32Array(dim);
  let used = 0;
  for (const emb of embeddings) {
    if (!emb || emb.length !== dim) continue;
    const unit = l2Normalize(emb);
    for (let i = 0; i < dim; i += 1) {
      sum[i] += unit[i];
    }
    used += 1;
  }
  if (used === 0) return null;
  return l2Normalize(sum);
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
 * Parse image pixel dimensions directly from JPEG / PNG / WebP header bytes.
 * @param {Buffer} buf
 * @returns {{ width: number; height: number } | null}
 */
export function readImageDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A, IHDR width/height at offsets 16..23
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf.subarray(12, 16).toString('ascii') === 'IHDR'
  ) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  // WebP: RIFF....WEBP
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF'
    && buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    const chunk = buf.subarray(12, 16).toString('ascii');
    if (chunk === 'VP8X' && buf.length >= 30) {
      const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === 'VP8 ' && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === 'VP8L' && buf.length >= 25 && buf[20] === 0x2f) {
      const bits = buf.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    return null;
  }

  // JPEG: scan SOF markers
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      while (offset < buf.length && buf[offset] === 0xff) offset += 1;
      if (offset >= buf.length) break;
      const marker = buf[offset];
      offset += 1;
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        continue;
      }
      if (offset + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > buf.length) break;
      // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
      const isSof = (marker >= 0xc0 && marker <= 0xc3)
        || (marker >= 0xc5 && marker <= 0xc7)
        || (marker >= 0xc9 && marker <= 0xcb)
        || (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segLen >= 7) {
        const height = buf.readUInt16BE(offset + 3);
        const width = buf.readUInt16BE(offset + 5);
        return width > 0 && height > 0 ? { width, height } : null;
      }
      offset += segLen;
    }
  }
  return null;
}

/**
 * Fallback dimension probe via ffprobe when header parsing cannot determine dimensions.
 * @param {Buffer} imageBytes
 * @param {{ spawnFn?: typeof spawn }} [deps]
 * @returns {Promise<{ width: number; height: number }>}
 */
async function probeImageDimensionsViaFfprobe(imageBytes, deps = {}) {
  const spawnFn = deps.spawnFn ?? spawn;
  return await new Promise((resolveDim, rejectDim) => {
    const child = spawnFn('ffprobe', [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height',
      '-of', 'csv=p=0:s=x',
      '-',
    ], { stdio: ['pipe', 'pipe', 'pipe'] });
    /** @type {Buffer[]} */
    const out = [];
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      rejectDim(err);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      fail(new Error('ffprobe image size timeout'));
    }, 5000);
    timer.unref?.();
    child.on('error', err => { clearTimeout(timer); fail(err); });
    child.stdin?.on('error', () => {});
    child.stdout?.on('data', c => out.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    child.once('close', code => {
      clearTimeout(timer);
      if (settled) return;
      const m = Buffer.concat(out).toString('utf8').trim().match(/(\d+)x(\d+)/);
      if (code === 0 && m) {
        settled = true;
        resolveDim({ width: Number(m[1]), height: Number(m[2]) });
      } else {
        fail(new Error(`ffprobe image size failed (code=${code})`));
      }
    });
    child.stdin?.end(imageBytes);
  });
}

/**
 * Decode an encoded image (JPEG/PNG/WebP) into tightly packed RGB24 bytes once,
 * downscaling proportionally when wider than `maxWidth`.
 * @param {Buffer} imageBytes
 * @param {number} [maxWidth]
 * @param {{ spawnFn?: typeof spawn }} [deps]
 * @returns {Promise<{ rgb: Buffer; width: number; height: number }>}
 */
export async function decodeImageToRgb(imageBytes, maxWidth = MAX_DECODE_WIDTH, deps = {}) {
  const dims = readImageDimensions(imageBytes) ?? await probeImageDimensionsViaFfprobe(imageBytes, deps);
  let width = dims.width;
  let height = dims.height;
  if (width > maxWidth && maxWidth > 0) {
    const ratio = maxWidth / width;
    width = Math.max(2, Math.floor((width * ratio) / 2) * 2);
    height = Math.max(2, Math.floor((height * ratio) / 2) * 2);
  }

  const spawnFn = deps.spawnFn ?? spawn;
  const rgb = await new Promise((resolveRgb, rejectRgb) => {
    const args = [
      '-hide_banner',
      '-loglevel', 'error',
      '-f', 'image2pipe',
      '-i', 'pipe:0',
      '-frames:v', '1',
      '-vf', `scale=${width}:${height}`,
      '-f', 'rawvideo',
      '-pix_fmt', 'rgb24',
      'pipe:1',
    ];
    const child = spawnFn('ffmpeg', args, { stdio: ['pipe', 'pipe', 'pipe'] });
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
    child.on('error', err => { clearTimeout(timer); fail(err); });
    child.stdin?.on('error', () => {});
    child.stdout?.on('data', c => outChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    child.stderr?.on('data', c => errChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    child.once('close', code => {
      clearTimeout(timer);
      if (settled) return;
      const merged = Buffer.concat(outChunks);
      const expected = width * height * 3;
      if (code !== 0 || merged.length < expected) {
        const msg = Buffer.concat(errChunks).toString('utf8').trim();
        fail(new Error(msg || `ffmpeg RGB decode exited code=${code}, bytes=${merged.length}`));
        return;
      }
      settled = true;
      resolveRgb(merged.subarray(0, expected));
    });
    child.stdin?.end(imageBytes);
  });

  return { rgb, width, height };
}

/**
 * Convert full RGB24 image into SCRFD top-left padded 640x640 NCHW tensor normalized by (v - 127.5) / 128.0.
 * @param {Buffer | Uint8Array} rgb
 * @param {number} imgW
 * @param {number} imgH
 * @param {number} [detSize]
 * @returns {{ nchw: Float32Array; scale: number; detSize: number }}
 */
export function rgbToScrfdNchw(rgb, imgW, imgH, detSize = SCRFD_INPUT_SIZE) {
  const scale = Math.min(detSize / imgW, detSize / imgH);
  const dstW = Math.max(1, Math.min(detSize, Math.round(imgW * scale)));
  const dstH = Math.max(1, Math.min(detSize, Math.round(imgH * scale)));
  const plane = detSize * detSize;
  const nchw = new Float32Array(3 * plane);
  nchw.fill(-127.5 / 128.0);

  for (let y = 0; y < dstH; y += 1) {
    const sy = Math.min(imgH - 1, (y + 0.5) / scale - 0.5);
    const y0 = Math.max(0, Math.floor(sy));
    const y1 = Math.min(imgH - 1, y0 + 1);
    const fy = Math.max(0, sy - y0);
    const fy0 = 1 - fy;
    const row0 = y0 * imgW;
    const row1 = y1 * imgW;

    for (let x = 0; x < dstW; x += 1) {
      const sx = Math.min(imgW - 1, (x + 0.5) / scale - 0.5);
      const x0 = Math.max(0, Math.floor(sx));
      const x1 = Math.min(imgW - 1, x0 + 1);
      const fx = Math.max(0, sx - x0);
      const fx0 = 1 - fx;

      const i00 = (row0 + x0) * 3;
      const i10 = (row0 + x1) * 3;
      const i01 = (row1 + x0) * 3;
      const i11 = (row1 + x1) * 3;
      const di = y * detSize + x;

      const r = fx0 * fy0 * rgb[i00] + fx * fy0 * rgb[i10] + fx0 * fy * rgb[i01] + fx * fy * rgb[i11];
      const g = fx0 * fy0 * rgb[i00 + 1] + fx * fy0 * rgb[i10 + 1] + fx0 * fy * rgb[i01 + 1] + fx * fy * rgb[i11 + 1];
      const b = fx0 * fy0 * rgb[i00 + 2] + fx * fy0 * rgb[i10 + 2] + fx0 * fy * rgb[i01 + 2] + fx * fy * rgb[i11 + 2];

      nchw[di] = (r - 127.5) / 128.0;
      nchw[plane + di] = (g - 127.5) / 128.0;
      nchw[2 * plane + di] = (b - 127.5) / 128.0;
    }
  }
  return { nchw, scale, detSize };
}

/**
 * Decode SCRFD-500M 9-tensor outputs across strides [8, 16, 32] into image-space faces with 5 landmarks.
 * @param {Record<string, { data: ArrayLike<number>; dims?: readonly number[] }>} outputs
 * @param {readonly string[]} outputNames
 * @param {{
 *   scale: number;
 *   imgW: number;
 *   imgH: number;
 *   detSize?: number;
 *   detThreshold?: number;
 *   minFacePx?: number;
 *   iouThreshold?: number;
 * }} options
 * @returns {DetectedFace[]}
 */
export function parseScrfdOutputs(outputs, outputNames, options) {
  const detSize = options.detSize ?? SCRFD_INPUT_SIZE;
  const detThreshold = options.detThreshold ?? DEFAULT_FACE_DET_THRESHOLD;
  const minFacePx = options.minFacePx ?? DEFAULT_MIN_FACE_PX;
  const iouThreshold = options.iouThreshold ?? 0.4;
  const scale = options.scale > 0 ? options.scale : 1;
  const strides = [8, 16, 32];
  const numAnchors = 2;

  /** @type {Map<number, { scores?: ArrayLike<number>; bboxes?: ArrayLike<number>; kps?: ArrayLike<number> }>} */
  const byStride = new Map();
  for (const s of strides) byStride.set(s, {});

  for (const name of outputNames) {
    const tensor = outputs?.[name];
    if (!tensor?.data) continue;
    const dims = Array.isArray(tensor.dims) ? tensor.dims.map(Number) : [];
    const lastDim = dims.length >= 2 ? dims[dims.length - 1] : 0;
    const rows = dims.length >= 2 ? dims[dims.length - 2] : 0;
    for (const s of strides) {
      const expectedRows = (detSize / s) * (detSize / s) * numAnchors;
      if (rows !== expectedRows) continue;
      const bucket = byStride.get(s);
      if (!bucket) continue;
      if (lastDim === 1) bucket.scores = tensor.data;
      else if (lastDim === 4) bucket.bboxes = tensor.data;
      else if (lastDim === 10) bucket.kps = tensor.data;
    }
  }

  /** @type {DetectedFace[]} */
  const candidates = [];
  for (const stride of strides) {
    const bucket = byStride.get(stride);
    if (!bucket?.scores || !bucket?.bboxes || !bucket?.kps) continue;
    const fw = detSize / stride;
    const count = bucket.scores.length;
    for (let i = 0; i < count; i += 1) {
      const score = Number(bucket.scores[i] ?? 0);
      if (score < detThreshold) continue;
      const cell = Math.floor(i / numAnchors);
      const cy = Math.floor(cell / fw) * stride;
      const cx = (cell % fw) * stride;
      const bBase = i * 4;
      const x1 = Math.max(0, Math.min(options.imgW, (cx - Number(bucket.bboxes[bBase]) * stride) / scale));
      const y1 = Math.max(0, Math.min(options.imgH, (cy - Number(bucket.bboxes[bBase + 1]) * stride) / scale));
      const x2 = Math.max(0, Math.min(options.imgW, (cx + Number(bucket.bboxes[bBase + 2]) * stride) / scale));
      const y2 = Math.max(0, Math.min(options.imgH, (cy + Number(bucket.bboxes[bBase + 3]) * stride) / scale));
      if (x2 - x1 < minFacePx || y2 - y1 < minFacePx) continue;

      /** @type {Array<[number, number]>} */
      const kps = [];
      const kBase = i * 10;
      for (let k = 0; k < 5; k += 1) {
        kps.push([
          (cx + Number(bucket.kps[kBase + k * 2]) * stride) / scale,
          (cy + Number(bucket.kps[kBase + k * 2 + 1]) * stride) / scale,
        ]);
      }
      candidates.push({ score, box: [x1, y1, x2, y2], kps });
    }
  }

  candidates.sort((a, b) => b.score - a.score);

  /** @type {DetectedFace[]} */
  const kept = [];
  for (const cand of candidates) {
    if (kept.some(prev => boxIou(prev.box, cand.box) > iouThreshold)) continue;
    kept.push(cand);
    if (kept.length >= MAX_FACES_PER_FRAME) break;
  }
  return kept;
}

/**
 * Align a 5-landmark face from RGB24 buffer into a 1x3x112x112 ArcFace NCHW tensor
 * using an exact closed-form 2D similarity transform (Umeyama without reflection).
 * @param {Buffer | Uint8Array} rgb
 * @param {number} imgW
 * @param {number} imgH
 * @param {Array<[number, number]>} kps
 * @param {{ flipHorizontal?: boolean }} [options]
 * @returns {Float32Array}
 */
export function alignFaceTo112Nchw(rgb, imgW, imgH, kps, options = {}) {
  const size = ARCFACE_INPUT_SIZE;
  let sx = 0;
  let sy = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < 5; i += 1) {
    sx += kps[i][0];
    sy += kps[i][1];
    dx += ARCFACE_DST_112[i][0];
    dy += ARCFACE_DST_112[i][1];
  }
  sx /= 5;
  sy /= 5;
  dx /= 5;
  dy /= 5;

  let varSrc = 0;
  let aNum = 0;
  let bNum = 0;
  for (let i = 0; i < 5; i += 1) {
    const X = kps[i][0] - sx;
    const Y = kps[i][1] - sy;
    const U = ARCFACE_DST_112[i][0] - dx;
    const V = ARCFACE_DST_112[i][1] - dy;
    varSrc += X * X + Y * Y;
    aNum += X * U + Y * V;
    bNum += X * V - Y * U;
  }
  const a = aNum / (varSrc || 1e-6);
  const b = bNum / (varSrc || 1e-6);
  const det = a * a + b * b || 1e-6;

  const flip = Boolean(options.flipHorizontal);
  const plane = size * size;
  const out = new Float32Array(3 * plane);

  for (let v = 0; v < size; v += 1) {
    const dv = v - dy;
    for (let u = 0; u < size; u += 1) {
      const dstU = flip ? size - 1 - u : u;
      const du = dstU - dx;
      const x = (a * du + b * dv) / det + sx;
      const y = (-b * du + a * dv) / det + sy;
      const x0 = Math.floor(x);
      const y0 = Math.floor(y);
      const fx = x - x0;
      const fy = y - y0;
      const fx0 = 1 - fx;
      const fy0 = 1 - fy;
      const idx = v * size + u;

      for (let c = 0; c < 3; c += 1) {
        const s00 = (x0 < 0 || y0 < 0 || x0 >= imgW || y0 >= imgH) ? 0 : rgb[(y0 * imgW + x0) * 3 + c];
        const s10 = (x0 + 1 < 0 || y0 < 0 || x0 + 1 >= imgW || y0 >= imgH) ? 0 : rgb[(y0 * imgW + x0 + 1) * 3 + c];
        const s01 = (x0 < 0 || y0 + 1 < 0 || x0 >= imgW || y0 + 1 >= imgH) ? 0 : rgb[((y0 + 1) * imgW + x0) * 3 + c];
        const s11 = (x0 + 1 < 0 || y0 + 1 < 0 || x0 + 1 >= imgW || y0 + 1 >= imgH) ? 0 : rgb[((y0 + 1) * imgW + x0 + 1) * 3 + c];
        const val = fx0 * fy0 * s00 + fx * fy0 * s10 + fx0 * fy * s01 + fx * fy * s11;
        out[c * plane + idx] = (val - 127.5) / 127.5;
      }
    }
  }
  return out;
}

/** @type {Map<string, Promise<any>>} */
const FACE_SESSION_CACHE = new Map();

/**
 * Load or reuse CPU-bounded ONNX Runtime session for a local face model.
 * @param {string} modelPath
 */
async function getOrCreateFaceSession(modelPath) {
  const st = statSync(modelPath);
  const key = `${modelPath}|${Math.trunc(st.mtimeMs)}`;
  let pending = FACE_SESSION_CACHE.get(key);
  if (!pending) {
    for (const oldKey of FACE_SESSION_CACHE.keys()) {
      if (oldKey.startsWith(`${modelPath}|`)) FACE_SESSION_CACHE.delete(oldKey);
    }
    pending = (async () => {
      const ort = await import('onnxruntime-node');
      return ort.InferenceSession.create(modelPath, {
        executionProviders: ['cpu'],
        intraOpNumThreads: 2,
        interOpNumThreads: 1,
      });
    })();
    FACE_SESSION_CACHE.set(key, pending);
  }
  try {
    return await pending;
  } catch (err) {
    FACE_SESSION_CACHE.delete(key);
    throw err;
  }
}

/**
 * Run local SCRFD-500M face detection + ArcFace w600k_mbf embedding extraction strictly on host CPU.
 * @param {Buffer} imageBytes
 * @param {string} pluginDataDir
 * @param {{
 *   detThreshold?: number;
 *   minFacePx?: number;
 *   flipAverage?: boolean;
 *   maxWidth?: number;
 * }} [options]
 * @param {{ spawnFn?: typeof spawn }} [deps]
 * @returns {Promise<{ faces: EmbeddedFace[]; latencyMs: number; imageWidth: number; imageHeight: number }>}
 */
export async function extractFacesFromImage(imageBytes, pluginDataDir, options = {}, deps = {}) {
  const info = getLocalFaceModelInfo(pluginDataDir);
  if (!info.ready) {
    throw new Error('Local face ONNX models not downloaded');
  }
  const startedAt = Date.now();
  const { rgb, width, height } = await decodeImageToRgb(imageBytes, options.maxWidth ?? MAX_DECODE_WIDTH, deps);
  const { nchw, scale, detSize } = rgbToScrfdNchw(rgb, width, height, SCRFD_INPUT_SIZE);

  const ort = await import('onnxruntime-node');
  const [detSess, recSess] = await Promise.all([
    getOrCreateFaceSession(info.detPath),
    getOrCreateFaceSession(info.recPath),
  ]);

  const detInputName = detSess.inputNames?.[0] || 'input.1';
  const detOutputs = await detSess.run({
    [detInputName]: new ort.Tensor('float32', nchw, [1, 3, detSize, detSize]),
  });

  const detected = parseScrfdOutputs(detOutputs, detSess.outputNames ?? Object.keys(detOutputs), {
    scale,
    imgW: width,
    imgH: height,
    detSize,
    detThreshold: options.detThreshold ?? DEFAULT_FACE_DET_THRESHOLD,
    minFacePx: options.minFacePx ?? DEFAULT_MIN_FACE_PX,
  });

  const recInputName = recSess.inputNames?.[0] || 'input.1';
  const recOutputName = recSess.outputNames?.[0];
  const flipAverage = options.flipAverage !== false;

  /** @type {EmbeddedFace[]} */
  const faces = [];
  for (const face of detected) {
    const alignedOrig = alignFaceTo112Nchw(rgb, width, height, face.kps, { flipHorizontal: false });
    const rOrig = await recSess.run({
      [recInputName]: new ort.Tensor('float32', alignedOrig, [1, 3, ARCFACE_INPUT_SIZE, ARCFACE_INPUT_SIZE]),
    });
    const outOrig = rOrig[recOutputName || Object.keys(rOrig)[0]];
    const embOrig = l2Normalize(/** @type {Float32Array} */ (outOrig.data));

    let finalEmb = embOrig;
    if (flipAverage) {
      const alignedFlip = alignFaceTo112Nchw(rgb, width, height, face.kps, { flipHorizontal: true });
      const rFlip = await recSess.run({
        [recInputName]: new ort.Tensor('float32', alignedFlip, [1, 3, ARCFACE_INPUT_SIZE, ARCFACE_INPUT_SIZE]),
      });
      const outFlip = rFlip[recOutputName || Object.keys(rFlip)[0]];
      const embFlip = l2Normalize(/** @type {Float32Array} */ (outFlip.data));
      finalEmb = averageNormalizedEmbeddings([embOrig, embFlip]) ?? embOrig;
    }

    faces.push({
      ...face,
      embedding: finalEmb,
    });
  }

  return {
    faces,
    latencyMs: Math.max(1, Date.now() - startedAt),
    imageWidth: width,
    imageHeight: height,
  };
}

function resolveEmbeddingCachePath(pluginDataDir) {
  return join(resolve(pluginDataDir), 'person-refs', '.face-embeddings.json');
}

/**
 * Synchronously inspect cached per-reference face metadata (no inference).
 * @param {string} pluginDataDir
 * @returns {Record<string, { faceDetected: boolean; faceScore: number; faceWidth: number; faceHeight: number }>}
 */
export function inspectRefFaceCache(pluginDataDir) {
  const raw = readJsonSafe(resolveEmbeddingCachePath(pluginDataDir), /** @type {Record<string, any>} */ ({}));
  if (raw?.version !== EMBEDDING_CACHE_VERSION || !raw?.refs || typeof raw.refs !== 'object') {
    return {};
  }
  /** @type {Record<string, { faceDetected: boolean; faceScore: number; faceWidth: number; faceHeight: number }>} */
  const out = {};
  for (const [key, entry] of Object.entries(raw.refs)) {
    if (!entry || typeof entry !== 'object') continue;
    out[key] = {
      faceDetected: Array.isArray(entry.embedding) && entry.embedding.length > 0,
      faceScore: Number.isFinite(Number(entry.faceScore)) ? Number(entry.faceScore) : 0,
      faceWidth: Number.isFinite(Number(entry.faceWidth)) ? Math.round(Number(entry.faceWidth)) : 0,
      faceHeight: Number.isFinite(Number(entry.faceHeight)) ? Math.round(Number(entry.faceHeight)) : 0,
    };
  }
  return out;
}

/**
 * Load cached reference face embeddings and compute any missing/updated entries locally on CPU.
 * @param {string} pluginDataDir
 * @param {Array<{ id: string; name: string; role?: string; reason?: string }>} people
 * @param {{
 *   spawnFn?: typeof spawn;
 *   extractFacesFn?: typeof extractFacesFromImage;
 * }} [deps]
 * @returns {Promise<{
 *   profiles: PersonFaceProfile[];
 *   refIndexStats: Record<string, { faceDetected: boolean; faceScore: number; faceWidth: number; faceHeight: number }>;
 * }>}
 */
export async function loadOrBuildPersonEmbeddings(pluginDataDir, people, deps = {}) {
  const cachePath = resolveEmbeddingCachePath(pluginDataDir);
  const rawCache = readJsonSafe(cachePath, /** @type {Record<string, any>} */ ({}));
  const prevRefs = rawCache?.version === EMBEDDING_CACHE_VERSION && rawCache?.refs && typeof rawCache.refs === 'object'
    ? rawCache.refs
    : {};
  /** @type {Record<string, any>} */
  const nextRefs = {};
  let cacheDirty = rawCache?.version !== EMBEDDING_CACHE_VERSION;

  const extractFn = deps.extractFacesFn ?? extractFacesFromImage;
  /** @type {PersonFaceProfile[]} */
  const profiles = [];
  /** @type {Record<string, { faceDetected: boolean; faceScore: number; faceWidth: number; faceHeight: number }>} */
  const refIndexStats = {};

  for (const person of people) {
    const refs = listPersonRefs(pluginDataDir, person.id);
    /** @type {Float32Array[]} */
    const embeddings = [];

    for (const ref of refs) {
      const key = `${person.id}/${ref.filename}`;
      const mtimeMs = Math.trunc(ref.mtimeMs);
      const cached = prevRefs[key];
      let entry = cached;

      if (
        !cached
        || cached.mtimeMs !== mtimeMs
        || cached.sizeBytes !== ref.sizeBytes
        || (cached.embedding !== null && !Array.isArray(cached.embedding))
      ) {
        const bytes = readFileSync(ref.fullPath);
        const extracted = await extractFn(bytes, pluginDataDir, {
          detThreshold: 0.35,
          minFacePx: 18,
          flipAverage: true,
        }, deps);
        // Pick the clearest foreground face in the reference photo
        let best = null;
        let bestRank = -1;
        for (const f of extracted.faces) {
          const w = Math.max(1, f.box[2] - f.box[0]);
          const h = Math.max(1, f.box[3] - f.box[1]);
          const rank = f.score * Math.sqrt(w * h);
          if (rank > bestRank) {
            bestRank = rank;
            best = f;
          }
        }
        entry = best
          ? {
              mtimeMs,
              sizeBytes: ref.sizeBytes,
              faceScore: Math.round(best.score * 1000) / 1000,
              faceWidth: Math.round(best.box[2] - best.box[0]),
              faceHeight: Math.round(best.box[3] - best.box[1]),
              embedding: Array.from(best.embedding, v => Math.round(v * 1e6) / 1e6),
            }
          : {
              mtimeMs,
              sizeBytes: ref.sizeBytes,
              faceScore: 0,
              faceWidth: 0,
              faceHeight: 0,
              embedding: null,
            };
        cacheDirty = true;
      }

      nextRefs[key] = entry;
      const hasFace = Array.isArray(entry.embedding) && entry.embedding.length > 0;
      refIndexStats[key] = {
        faceDetected: hasFace,
        faceScore: Number(entry.faceScore) || 0,
        faceWidth: Number(entry.faceWidth) || 0,
        faceHeight: Number(entry.faceHeight) || 0,
      };
      if (hasFace) {
        embeddings.push(l2Normalize(entry.embedding));
      }
    }

    profiles.push({
      id: person.id,
      name: person.name,
      role: person.role,
      reason: person.reason,
      embeddings,
      centroid: embeddings.length >= 2 ? averageNormalizedEmbeddings(embeddings) : null,
    });
  }

  // Keep unrelated cached entries only if still referenced, otherwise prune stale keys
  if (Object.keys(prevRefs).length !== Object.keys(nextRefs).length) {
    cacheDirty = true;
  }
  if (cacheDirty) {
    try {
      ensurePrivateDir(join(resolve(pluginDataDir), 'person-refs'));
      writeJsonAtomic(cachePath, {
        version: EMBEDDING_CACHE_VERSION,
        model: LOCAL_FACE_MODEL_ID,
        updatedAt: Date.now(),
        refs: nextRefs,
      }, { mode: 0o600 });
    } catch {
      /* ignore cache write failure */
    }
  }

  return { profiles, refIndexStats };
}

/**
 * Pure face-to-person matcher with per-face exclusive assignment and ambiguity margin.
 * @param {EmbeddedFace[]} detectedFaces
 * @param {PersonFaceProfile[]} profiles
 * @param {{
 *   minSimilarity?: number;
 *   minDetScore?: number;
 *   ambiguityMargin?: number;
 * }} [options]
 * @returns {{
 *   matched: Array<{
 *     id: string;
 *     confidence: number;
 *     similarity: number;
 *     faceScore: number;
 *     faceBox: [number, number, number, number];
 *     sceneNote: string;
 *   }>;
 *   scores: Record<string, number>;
 *   faceCount: number;
 * }}
 */
export function matchDetectedFacesToPeople(detectedFaces, profiles, options = {}) {
  const minSimilarity = normalizeLocalFaceSimilarity(options.minSimilarity);
  const minDetScore = Number.isFinite(options.minDetScore) ? Number(options.minDetScore) : DEFAULT_FACE_DET_THRESHOLD;
  const ambiguityMargin = Number.isFinite(options.ambiguityMargin) ? Math.max(0, Number(options.ambiguityMargin)) : DEFAULT_AMBIGUITY_MARGIN;

  /** @type {Record<string, number>} */
  const bestScores = {};
  for (const p of profiles) {
    bestScores[p.id] = 0;
  }

  const validFaces = (detectedFaces ?? []).filter(
    f => f && f.score >= minDetScore && f.embedding && f.embedding.length > 0,
  );

  /** @type {Map<string, { id: string; confidence: number; similarity: number; faceScore: number; faceBox: [number, number, number, number]; sceneNote: string }>} */
  const matchedByPerson = new Map();

  for (const face of validFaces) {
    /** @type {Array<{ profile: PersonFaceProfile; sim: number }>} */
    const ranked = [];
    for (const profile of profiles) {
      if (profile.embeddings.length === 0) continue;
      let maxSim = -1;
      for (const refEmb of profile.embeddings) {
        const s = cosineSimilarity(face.embedding, refEmb);
        if (s > maxSim) maxSim = s;
      }
      if (profile.centroid) {
        const cs = cosineSimilarity(face.embedding, profile.centroid);
        if (cs > maxSim) maxSim = cs;
      }
      const clamped = Math.max(0, Math.round(maxSim * 1000) / 1000);
      if (clamped > (bestScores[profile.id] ?? 0)) {
        bestScores[profile.id] = clamped;
      }
      ranked.push({ profile, sim: maxSim });
    }

    ranked.sort((a, b) => b.sim - a.sim);
    const top1 = ranked[0];
    const top2 = ranked[1];
    if (!top1 || top1.sim < minSimilarity) continue;
    if (top2 && top1.sim - top2.sim < ambiguityMargin && top2.sim >= minSimilarity - ambiguityMargin) {
      continue;
    }

    const simRounded = Math.max(0, Math.min(1, Math.round(top1.sim * 1000) / 1000));
    const prev = matchedByPerson.get(top1.profile.id);
    if (!prev || simRounded > prev.similarity) {
      const fw = Math.round(face.box[2] - face.box[0]);
      const fh = Math.round(face.box[3] - face.box[1]);
      matchedByPerson.set(top1.profile.id, {
        id: top1.profile.id,
        confidence: simRounded,
        similarity: simRounded,
        faceScore: Math.round(face.score * 1000) / 1000,
        faceBox: [
          Math.round(face.box[0]),
          Math.round(face.box[1]),
          Math.round(face.box[2]),
          Math.round(face.box[3]),
        ],
        sceneNote: `本地人脸 ${fw}×${fh}px`,
      });
    }
  }

  const matched = Array.from(matchedByPerson.values()).sort((a, b) => b.similarity - a.similarity);
  return {
    matched,
    scores: bestScores,
    faceCount: validFaces.length,
  };
}

/**
 * Generate a warm, natural, 100% local spoken Chinese greeting (zero cloud API calls).
 * @param {Array<{ id: string; name: string; reason?: string }>} matchedPeople
 * @param {Date} [nowDate]
 * @returns {string}
 */
export function composeLocalGreeting(matchedPeople, nowDate = new Date()) {
  if (!Array.isArray(matchedPeople) || matchedPeople.length === 0) return '';
  const names = matchedPeople.map(p => String(p.name || p.id || '').trim()).filter(Boolean);
  if (names.length === 0) return '';

  const addressee = names.length === 1
    ? names[0]
    : names.length === 2
      ? `${names[0]}、${names[1]}`
      : `${names[0]}、${names[1]}你们`;

  const h = nowDate.getHours();
  const hasAwayReturn = matchedPeople.some(p => p.reason === 'away_return');
  const daySeed = nowDate.getFullYear() * 1000 + (nowDate.getMonth() + 1) * 37 + nowDate.getDate() * 7 + h;

  /** @param {string[]} list */
  const pick = (list) => list[Math.abs(daySeed) % list.length];

  if (hasAwayReturn) {
    if (h >= 11 && h < 14) return pick([`${addressee}，回来啦，记得吃午饭呀！`, `${addressee}，回来啦，先歇会儿准备吃饭吧！`]);
    if (h >= 18 && h < 23) return pick([`${addressee}，回来啦，辛苦一天先歇会儿吧！`, `${addressee}，欢迎回家，晚上好！`]);
    return pick([`${addressee}，回来啦，欢迎回家！`, `${addressee}，回来啦，先坐下歇会儿吧！`]);
  }

  if (h >= 5 && h < 9) return pick([`${addressee}，早安，新的一天开始啦！`, `${addressee}，早上好呀！`]);
  if (h >= 9 && h < 11) return pick([`${addressee}，早上好！`, `${addressee}，上午好呀！`]);
  if (h >= 11 && h < 14) return pick([`${addressee}，中午好，记得按时吃午饭呀！`, `${addressee}，中午好呀！`]);
  if (h >= 14 && h < 18) return pick([`${addressee}，下午好！`, `${addressee}，下午好呀，注意休息！`]);
  if (h >= 18 && h < 23) return pick([`${addressee}，晚上好！`, `${addressee}，晚上好呀，放松休息一下吧！`]);
  return `${addressee}，夜深了，注意早点休息呀！`;
}

/**
 * Identify enrolled people strictly locally on host CPU (SCRFD-500M + ArcFace w600k_mbf)
 * and compose a local spoken greeting. NEVER transmits any image or metadata off-host.
 * @param {{
 *   currentJpeg: Buffer;
 *   people: Array<{ id: string; name: string; role?: string; reason?: string }>;
 *   pluginDataDir: string;
 *   minSimilarity?: number;
 *   nowDate?: Date;
 *   deps?: {
 *     spawnFn?: typeof spawn;
 *     extractFacesFn?: typeof extractFacesFromImage;
 *     localFaceRecognizeFn?: (args: {
 *       currentJpeg: Buffer;
 *       people: Array<{ id: string; name: string; role?: string; reason?: string }>;
 *       pluginDataDir: string;
 *       minSimilarity: number;
 *       nowDate: Date;
 *     }) => Promise<{
 *       matched: Array<{ id: string; confidence: number; similarity?: number; sceneNote?: string }>;
 *       scores: Record<string, number>;
 *       faceCount?: number;
 *       latencyMs?: number;
 *       greeting?: string;
 *       modelsMissing?: boolean;
 *     }>;
 *   };
 * }} params
 */
export async function identifyPeopleLocally(params) {
  const nowDate = params.nowDate ?? new Date();
  const minSimilarity = normalizeLocalFaceSimilarity(params.minSimilarity);
  const deps = params.deps ?? {};

  if (typeof deps.localFaceRecognizeFn === 'function') {
    const custom = await deps.localFaceRecognizeFn({
      currentJpeg: params.currentJpeg,
      people: params.people,
      pluginDataDir: params.pluginDataDir,
      minSimilarity,
      nowDate,
    });
    if (custom.modelsMissing) {
      return {
        model: LOCAL_FACE_MODEL_ID,
        recognitionModel: LOCAL_FACE_MODEL_ID,
        greetingModel: null,
        localOnly: true,
        modelsMissing: true,
        sceneTag: 'models_missing',
        faceCount: 0,
        latencyMs: custom.latencyMs ?? 0,
        scores: {},
        matched: [],
        greeting: '',
      };
    }
    const byId = new Map(params.people.map(p => [p.id, p]));
    const matched = (custom.matched ?? []).map(m => ({
      id: m.id,
      confidence: m.confidence,
      similarity: m.similarity ?? m.confidence,
      sceneNote: m.sceneNote ?? '本地人脸识别',
    }));
    const matchedPeople = matched.map(m => ({
      id: m.id,
      name: byId.get(m.id)?.name || m.id,
      reason: byId.get(m.id)?.reason,
    }));
    const greeting = matched.length > 0
      ? (custom.greeting ?? composeLocalGreeting(matchedPeople, nowDate))
      : '';
    return {
      model: LOCAL_FACE_MODEL_ID,
      recognitionModel: LOCAL_FACE_MODEL_ID,
      greetingModel: matched.length > 0 ? 'local-template' : null,
      localOnly: true,
      modelsMissing: false,
      sceneTag: matched.length > 0 ? 'local_face_matched' : ((custom.faceCount ?? 0) > 0 ? 'local_face_unmatched' : 'no_face'),
      faceCount: custom.faceCount ?? matched.length,
      latencyMs: custom.latencyMs ?? 0,
      scores: custom.scores ?? {},
      matched,
      greeting,
    };
  }

  const info = getLocalFaceModelInfo(params.pluginDataDir);
  if (!info.ready && typeof deps.extractFacesFn !== 'function') {
    return {
      model: LOCAL_FACE_MODEL_ID,
      recognitionModel: LOCAL_FACE_MODEL_ID,
      greetingModel: null,
      localOnly: true,
      modelsMissing: true,
      sceneTag: 'models_missing',
      faceCount: 0,
      latencyMs: 0,
      scores: {},
      matched: [],
      greeting: '',
    };
  }

  const startedAt = Date.now();
  const extractFn = deps.extractFacesFn ?? extractFacesFromImage;
  const { profiles } = await loadOrBuildPersonEmbeddings(params.pluginDataDir, params.people, deps);
  const hasAnyProfile = profiles.some(p => p.embeddings.length > 0);
  if (!hasAnyProfile) {
    /** @type {Record<string, number>} */
    const emptyScores = {};
    for (const p of params.people) emptyScores[p.id] = 0;
    return {
      model: LOCAL_FACE_MODEL_ID,
      recognitionModel: LOCAL_FACE_MODEL_ID,
      greetingModel: null,
      localOnly: true,
      modelsMissing: false,
      sceneTag: 'no_enrolled_face',
      faceCount: 0,
      latencyMs: Math.max(1, Date.now() - startedAt),
      scores: emptyScores,
      matched: [],
      greeting: '',
    };
  }
  const liveExtracted = await extractFn(params.currentJpeg, params.pluginDataDir, {
    detThreshold: DEFAULT_FACE_DET_THRESHOLD,
    minFacePx: DEFAULT_MIN_FACE_PX,
    flipAverage: true,
  }, deps);

  const matchRes = matchDetectedFacesToPeople(liveExtracted.faces, profiles, {
    minSimilarity,
    minDetScore: DEFAULT_FACE_DET_THRESHOLD,
    ambiguityMargin: DEFAULT_AMBIGUITY_MARGIN,
  });

  const byId = new Map(params.people.map(p => [p.id, p]));
  const matchedPeople = matchRes.matched.map(m => ({
    id: m.id,
    name: byId.get(m.id)?.name || m.id,
    reason: byId.get(m.id)?.reason,
  }));
  const greeting = matchRes.matched.length > 0
    ? composeLocalGreeting(matchedPeople, nowDate)
    : '';

  return {
    model: LOCAL_FACE_MODEL_ID,
    recognitionModel: LOCAL_FACE_MODEL_ID,
    greetingModel: matchRes.matched.length > 0 ? 'local-template' : null,
    localOnly: true,
    modelsMissing: false,
    sceneTag: matchRes.matched.length > 0
      ? 'local_face_matched'
      : (matchRes.faceCount > 0 ? 'local_face_unmatched' : 'no_face'),
    faceCount: matchRes.faceCount,
    latencyMs: Math.max(1, Date.now() - startedAt),
    scores: matchRes.scores,
    matched: matchRes.matched,
    greeting,
  };
}
