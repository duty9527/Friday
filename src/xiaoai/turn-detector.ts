import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { resolveEnv } from '../paths.js';
import { fftRadix2 } from './audio-frontend.js';

export const TURN_DETECTOR_MODEL_FILENAME = 'smart-turn-v3.2-cpu.onnx';
export const DEFAULT_TURN_DETECTOR_MODEL_URLS = [
  'https://hf-mirror.com/pipecat-ai/smart-turn-v3/resolve/main/smart-turn-v3.2-cpu.onnx',
  'https://huggingface.co/pipecat-ai/smart-turn-v3/resolve/main/smart-turn-v3.2-cpu.onnx',
] as const;

export const TURN_DETECTOR_SAMPLE_RATE = 16_000;
export const TURN_DETECTOR_WINDOW_SAMPLES = TURN_DETECTOR_SAMPLE_RATE * 8; // 128,000 samples (8s)
export const TURN_DETECTOR_N_MELS = 80;
export const TURN_DETECTOR_N_FRAMES = 800;
const TURN_DETECTOR_N_FFT = 400;
const TURN_DETECTOR_HOP = 160;
const TURN_DETECTOR_HALF_FFT = TURN_DETECTOR_N_FFT / 2; // 200
const TURN_DETECTOR_N_BINS = TURN_DETECTOR_HALF_FFT + 1; // 201
const BLUESTEIN_FFT_SIZE = 1024;
const MAX_TURN_MODEL_BYTES = 40 * 1024 * 1024;
const MIN_TURN_MODEL_BYTES = 1_000_000;

export interface LocalTurnDetectionResult {
  complete: boolean;
  probability: number;
  latencyMs: number;
  source: 'smart-turn-v3' | 'unavailable';
  error?: string;
}

export interface XiaoaiTurnDetectorLike {
  isEnabled: () => boolean;
  isModelReady: () => boolean;
  prewarm: () => void;
  predict: (samples: Float32Array, sampleRate?: number) => Promise<LocalTurnDetectionResult>;
  close?: () => void;
}

interface BluesteinPlan {
  chirpRe: Float64Array;
  chirpIm: Float64Array;
  kernelRe: Float64Array;
  kernelIm: Float64Array;
  hann: Float64Array;
}

let cachedBluesteinPlan: BluesteinPlan | undefined;
let cachedSlaneyFilters: Float32Array | undefined;

function getBluestein400Plan(): BluesteinPlan {
  if (cachedBluesteinPlan) return cachedBluesteinPlan;
  const n = TURN_DETECTOR_N_FFT;
  const m = BLUESTEIN_FFT_SIZE;
  const chirpRe = new Float64Array(n);
  const chirpIm = new Float64Array(n);
  const bRe = new Float64Array(m);
  const bIm = new Float64Array(m);

  for (let k = 0; k < n; k++) {
    const angle = (Math.PI * ((k * k) % (2 * n))) / n;
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    chirpRe[k] = c;
    chirpIm[k] = -s; // e^{-i pi k^2 / N}
    bRe[k] = c;
    bIm[k] = s; // e^{+i pi k^2 / N}
    if (k > 0) {
      bRe[m - k] = c;
      bIm[m - k] = s;
    }
  }
  fftRadix2(bRe, bIm, false);

  const hann = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    // Periodic Hann window matching torch.hann_window(400, periodic=True)
    hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / n));
  }

  cachedBluesteinPlan = { chirpRe, chirpIm, kernelRe: bRe, kernelIm: bIm, hann };
  return cachedBluesteinPlan;
}

function hzToMelSlaney(freq: number): number {
  const fMin = 0.0;
  const fSp = 200.0 / 3.0;
  const minLogHz = 1000.0;
  const minLogMel = (minLogHz - fMin) / fSp;
  const logStep = Math.log(6.4) / 27.0;
  if (freq >= minLogHz) {
    return minLogMel + Math.log(freq / minLogHz) / logStep;
  }
  return (freq - fMin) / fSp;
}

function melToHzSlaney(mel: number): number {
  const fMin = 0.0;
  const fSp = 200.0 / 3.0;
  const minLogHz = 1000.0;
  const minLogMel = (minLogHz - fMin) / fSp;
  const logStep = Math.log(6.4) / 27.0;
  if (mel >= minLogMel) {
    return minLogHz * Math.exp(logStep * (mel - minLogMel));
  }
  return fMin + fSp * mel;
}

/** Build Slaney area-normalized 80×201 mel filterbank matching HuggingFace WhisperFeatureExtractor. */
export function getWhisperSlaneyMelFilters(): Float32Array {
  if (cachedSlaneyFilters) return cachedSlaneyFilters;
  const nMels = TURN_DETECTOR_N_MELS;
  const nBins = TURN_DETECTOR_N_BINS;
  const nyquist = TURN_DETECTOR_SAMPLE_RATE / 2;
  const melMin = hzToMelSlaney(0);
  const melMax = hzToMelSlaney(nyquist);

  const melPts = new Float64Array(nMels + 2);
  for (let i = 0; i < nMels + 2; i++) {
    melPts[i] = melMin + ((melMax - melMin) * i) / (nMels + 1);
  }
  const hzPts = new Float64Array(nMels + 2);
  for (let i = 0; i < nMels + 2; i++) {
    hzPts[i] = melToHzSlaney(melPts[i]!);
  }

  const binFreqs = new Float64Array(nBins);
  for (let k = 0; k < nBins; k++) {
    binFreqs[k] = (nyquist * k) / (nBins - 1);
  }

  const filters = new Float32Array(nMels * nBins);
  for (let m = 0; m < nMels; m++) {
    const fLeft = hzPts[m]!;
    const fCenter = hzPts[m + 1]!;
    const fRight = hzPts[m + 2]!;
    const enorm = 2.0 / Math.max(1e-12, fRight - fLeft);
    const leftDenom = Math.max(1e-12, fCenter - fLeft);
    const rightDenom = Math.max(1e-12, fRight - fCenter);
    const rowOff = m * nBins;
    for (let k = 0; k < nBins; k++) {
      const f = binFreqs[k]!;
      const lower = (f - fLeft) / leftDenom;
      const upper = (fRight - f) / rightDenom;
      const w = Math.max(0, Math.min(lower, upper)) * enorm;
      filters[rowOff + k] = w;
    }
  }

  cachedSlaneyFilters = filters;
  return filters;
}

/**
 * Extract `[80, 800]` Whisper log-mel spectrogram matching `pipecat-ai/smart-turn-v3`:
 * right-aligned trailing 8s (left-padded with zeros), `do_normalize=True` zero-mean unit-var waveform norm,
 * `n_fft=400`, `hop=160`, center reflect padding, Slaney mel filterbank, `log10` + 8dB clamp + `(x + 4) / 4`.
 */
export function extractWhisperLogMel8s(samples: Float32Array, sampleRate = TURN_DETECTOR_SAMPLE_RATE): Float32Array {
  const totalLen = TURN_DETECTOR_WINDOW_SAMPLES;
  const padded = new Float32Array(totalLen);

  // Resample linearly only if caller passed a non-16kHz buffer
  let src = samples;
  if (sampleRate > 0 && Math.round(sampleRate) !== TURN_DETECTOR_SAMPLE_RATE && samples.length > 1) {
    const ratio = TURN_DETECTOR_SAMPLE_RATE / sampleRate;
    const outLen = Math.max(1, Math.round(samples.length * ratio));
    const resampled = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const pos = i / ratio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const a = samples[idx] ?? 0;
      const b = samples[Math.min(samples.length - 1, idx + 1)] ?? a;
      resampled[i] = a + (b - a) * frac;
    }
    src = resampled;
  }

  const copyLen = Math.min(totalLen, src.length);
  const startOffset = totalLen - copyLen;
  if (copyLen > 0) {
    padded.set(src.length > totalLen ? src.subarray(src.length - totalLen) : src, startOffset);
    // Pre-normalize low-gain far-field microphone audio (e.g. LX06 at -48 dBFS, rms ~ 0.0004-0.004)
    // to standard speech level (~0.08 RMS) so `var + 1e-7` in zero-mean unit-variance normalization
    // never suppresses speech toward silence (which biases smart-turn-v3 toward false complete=0.98).
    let activeSumSq = 0;
    let activePeak = 0;
    for (let i = startOffset; i < totalLen; i++) {
      const v = padded[i]!;
      activeSumSq += v * v;
      const av = v < 0 ? -v : v;
      if (av > activePeak) activePeak = av;
    }
    const activeRms = Math.sqrt(activeSumSq / copyLen);
    if (activeRms >= 2e-5 && activePeak > 1e-6) {
      const targetGain = Math.min(0.08 / activeRms, 0.95 / activePeak);
      if (Math.abs(targetGain - 1) > 1e-3) {
        for (let i = startOffset; i < totalLen; i++) {
          padded[i] = padded[i]! * targetGain;
        }
      }
    }
  }

  // Zero-mean, unit-variance normalization across the 8s window (`do_normalize=True`)
  let sum = 0;
  for (let i = startOffset; i < totalLen; i++) {
    sum += padded[i]!;
  }
  const mean = sum / totalLen;
  let varSum = 0;
  const negMean = -mean;
  if (startOffset > 0) {
    varSum += startOffset * negMean * negMean;
  }
  for (let i = startOffset; i < totalLen; i++) {
    const d = padded[i]! - mean;
    varSum += d * d;
  }
  const invStd = 1 / Math.sqrt(varSum / totalLen + 1e-7);
  const constLeadVal = negMean * invStd;
  for (let i = 0; i < startOffset; i++) {
    padded[i] = constLeadVal;
  }
  for (let i = startOffset; i < totalLen; i++) {
    padded[i] = (padded[i]! - mean) * invStd;
  }

  // Center reflect padding (200 samples on each side) matching torch.stft(center=True, pad_mode='reflect')
  const pad = TURN_DETECTOR_HALF_FFT;
  const reflected = new Float32Array(totalLen + 2 * pad);
  for (let i = 0; i < pad; i++) {
    reflected[i] = padded[pad - i]!;
  }
  reflected.set(padded, pad);
  for (let i = 0; i < pad; i++) {
    reflected[pad + totalLen + i] = padded[totalLen - 2 - i]!;
  }

  const { chirpRe, chirpIm, kernelRe, kernelIm, hann } = getBluestein400Plan();
  const melFilters = getWhisperSlaneyMelFilters();
  const nFrames = TURN_DETECTOR_N_FRAMES;
  const nMels = TURN_DETECTOR_N_MELS;
  const nBins = TURN_DETECTOR_N_BINS;
  const nFft = TURN_DETECTOR_N_FFT;
  const bluesteinSize = BLUESTEIN_FFT_SIZE;

  const aRe = new Float64Array(bluesteinSize);
  const aIm = new Float64Array(bluesteinSize);
  const magSq = new Float64Array(nBins);
  const logMel = new Float32Array(nMels * nFrames);

  // Leading constant frames (entirely inside the left zero-padded region) all have identical spectrum.
  const firstActiveSample = pad + startOffset;
  const firstActiveFrame = startOffset > 0
    ? Math.max(0, Math.floor((firstActiveSample - nFft) / TURN_DETECTOR_HOP))
    : 0;

  let cachedConstCol: Float32Array | undefined;
  let globalMax = -Infinity;

  const computeFrameLogMel = (frameStart: number, outCol: Float32Array | undefined, frameIdx: number): void => {
    aRe.fill(0);
    aIm.fill(0);
    for (let n = 0; n < nFft; n++) {
      const x = reflected[frameStart + n]! * hann[n]!;
      aRe[n] = x * chirpRe[n]!;
      aIm[n] = x * chirpIm[n]!;
    }
    fftRadix2(aRe, aIm, false);
    for (let k = 0; k < bluesteinSize; k++) {
      const ar = aRe[k]!;
      const ai = aIm[k]!;
      const br = kernelRe[k]!;
      const bi = kernelIm[k]!;
      aRe[k] = ar * br - ai * bi;
      aIm[k] = ar * bi + ai * br;
    }
    fftRadix2(aRe, aIm, true);
    for (let k = 0; k < nBins; k++) {
      const re = aRe[k]! * chirpRe[k]! - aIm[k]! * chirpIm[k]!;
      const im = aRe[k]! * chirpIm[k]! + aIm[k]! * chirpRe[k]!;
      magSq[k] = re * re + im * im;
    }

    for (let m = 0; m < nMels; m++) {
      const rowOff = m * nBins;
      let acc = 0;
      for (let k = 0; k < nBins; k++) {
        const w = melFilters[rowOff + k]!;
        if (w > 0) acc += w * magSq[k]!;
      }
      const val = Math.log10(acc > 1e-10 ? acc : 1e-10);
      if (val > globalMax) globalMax = val;
      if (outCol) {
        outCol[m] = val;
      } else {
        logMel[m * nFrames + frameIdx] = val;
      }
    }
  };

  if (firstActiveFrame > 0) {
    cachedConstCol = new Float32Array(nMels);
    computeFrameLogMel(0, cachedConstCol, 0);
    for (let m = 0; m < nMels; m++) {
      const v = cachedConstCol[m]!;
      const rowStart = m * nFrames;
      for (let f = 0; f < firstActiveFrame && f < nFrames; f++) {
        logMel[rowStart + f] = v;
      }
    }
  }

  for (let f = firstActiveFrame; f < nFrames; f++) {
    computeFrameLogMel(f * TURN_DETECTOR_HOP, undefined, f);
  }

  const floorVal = (Number.isFinite(globalMax) ? globalMax : -10) - 8.0;
  for (let i = 0; i < logMel.length; i++) {
    const clamped = logMel[i]! < floorVal ? floorVal : logMel[i]!;
    logMel[i] = (clamped + 4.0) * 0.25;
  }

  return logMel;
}

const inFlightTurnDownloads = new Map<string, Promise<string>>();

export async function ensureTurnDetectorModel(options: {
  homeDir: string;
  modelsDir?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<string> {
  const dir = options.modelsDir ?? join(options.homeDir, 'xiaoai-kws', 'turn');
  const targetPath = join(dir, TURN_DETECTOR_MODEL_FILENAME);
  if (existsSync(targetPath)) return targetPath;

  const inflight = inFlightTurnDownloads.get(dir);
  if (inflight) return inflight;

  const task = (async () => {
    if (existsSync(targetPath)) return targetPath;
    mkdirSync(dir, { recursive: true });
    const partPath = `${targetPath}.part.${process.pid}`;
    const fetchFn = options.fetchImpl ?? globalThis.fetch;
    const customUrl = resolveEnv('FRIDAY_TURN_MODEL_URL')?.trim();
    const urls = customUrl ? [customUrl, ...DEFAULT_TURN_DETECTOR_MODEL_URLS] : [...DEFAULT_TURN_DETECTOR_MODEL_URLS];

    let lastError: unknown;
    for (const url of urls) {
      rmSync(partPath, { force: true });
      try {
        const timeoutSignal = AbortSignal.timeout(60_000);
        const signal = options.signal ? AbortSignal.any([timeoutSignal, options.signal]) : timeoutSignal;
        const res = await fetchFn(url, { method: 'GET', redirect: 'follow', signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.byteLength < MIN_TURN_MODEL_BYTES || buf.byteLength > MAX_TURN_MODEL_BYTES) {
          throw new Error(`unexpected model size: ${buf.byteLength} bytes`);
        }
        writeFileSync(partPath, buf);
        renameSync(partPath, targetPath);
        console.log(`[xiaoai-turn] downloaded ${TURN_DETECTOR_MODEL_FILENAME} (${(buf.byteLength / 1024 / 1024).toFixed(1)} MB)`);
        return targetPath;
      } catch (err) {
        lastError = err;
        rmSync(partPath, { force: true });
      }
    }
    throw new Error(
      `smart-turn 模型下载失败: ${lastError instanceof Error ? lastError.message : String(lastError ?? '未知错误')}`,
    );
  })().finally(() => {
    inFlightTurnDownloads.delete(dir);
  });

  inFlightTurnDownloads.set(dir, task);
  return task;
}

interface OrtSessionLike {
  inputNames: readonly string[];
  outputNames: readonly string[];
  run: (feeds: Record<string, unknown>) => Promise<Record<string, { data: ArrayLike<number> }>>;
  release?: () => Promise<void>;
}

interface OrtModuleLike {
  InferenceSession: {
    create: (path: string, opts: Record<string, unknown>) => Promise<OrtSessionLike>;
  };
  Tensor: new (type: string, data: Float32Array, dims: readonly number[]) => unknown;
}

export function isLocalTurnDetectorEnabled(): boolean {
  const raw = resolveEnv('FRIDAY_LOCAL_TURN_DETECTOR')?.trim().toLowerCase();
  return raw !== '0' && raw !== 'false' && raw !== 'off';
}

/**
 * Local ONNX turn-completion detector powered by Pipecat Smart Turn v3.2 (~8.3MB INT8, 23 languages incl. Chinese).
 * Runs exclusively during VAD silence pauses with `intraOpNumThreads: 2` so low-power CPUs (e.g. Celeron N3450)
 * stay responsive without cloud RTT or token overhead.
 */
export class XiaoaiTurnDetectorManager implements XiaoaiTurnDetectorLike {
  private readonly homeDir: string;
  private readonly modelsDir: string;
  private readonly fetchImpl?: typeof fetch;
  private readonly predictorOverride?: (samples: Float32Array, sampleRate: number) => Promise<LocalTurnDetectionResult>;
  private ort?: OrtModuleLike;
  private session?: OrtSessionLike;
  private sessionPromise?: Promise<OrtSessionLike | undefined>;
  private downloadStarted = false;
  private closed = false;
  private inferChain: Promise<void> = Promise.resolve();

  constructor(options: {
    homeDir: string;
    modelsDir?: string;
    fetchImpl?: typeof fetch;
    predictor?: (samples: Float32Array, sampleRate: number) => Promise<LocalTurnDetectionResult>;
  }) {
    this.homeDir = options.homeDir;
    this.modelsDir = options.modelsDir ?? join(options.homeDir, 'xiaoai-kws', 'turn');
    this.fetchImpl = options.fetchImpl;
    this.predictorOverride = options.predictor;
  }

  isEnabled(): boolean {
    if (this.closed) return false;
    if (this.predictorOverride) return true;
    return isLocalTurnDetectorEnabled();
  }

  isModelReady(): boolean {
    if (this.closed) return false;
    if (this.predictorOverride) return true;
    if (this.session) return true;
    return existsSync(join(this.modelsDir, TURN_DETECTOR_MODEL_FILENAME));
  }

  prewarm(): void {
    if (this.closed || !this.isEnabled() || this.predictorOverride) return;
    if (this.session || this.sessionPromise || this.downloadStarted) return;
    this.downloadStarted = true;
    void ensureTurnDetectorModel({
      homeDir: this.homeDir,
      modelsDir: this.modelsDir,
      fetchImpl: this.fetchImpl,
    })
      .then(() => this.ensureSession())
      .catch((err) => {
        this.downloadStarted = false;
        console.warn('[xiaoai-turn] 模型预热失败:', err instanceof Error ? err.message : String(err));
      });
  }

  private async ensureSession(): Promise<OrtSessionLike | undefined> {
    if (this.closed || !this.isEnabled()) return undefined;
    if (this.session) return this.session;
    if (this.sessionPromise) return this.sessionPromise;
    const modelPath = join(this.modelsDir, TURN_DETECTOR_MODEL_FILENAME);
    if (!existsSync(modelPath)) {
      this.prewarm();
      return undefined;
    }

    this.sessionPromise = (async () => {
      try {
        const req = createRequire(import.meta.url);
        const ort = req('onnxruntime-node') as OrtModuleLike;
        this.ort = ort;
        const sess = await ort.InferenceSession.create(modelPath, {
          executionProviders: ['cpu'],
          intraOpNumThreads: 2,
          interOpNumThreads: 1,
          executionMode: 'sequential',
          graphOptimizationLevel: 'all',
        });
        if (this.closed) {
          await sess.release?.().catch(() => {});
          return undefined;
        }
        this.session = sess;
        return sess;
      } catch (err) {
        console.warn('[xiaoai-turn] ONNX 会话初始化失败:', err instanceof Error ? err.message : String(err));
        return undefined;
      } finally {
        this.sessionPromise = undefined;
      }
    })();

    return this.sessionPromise;
  }

  async predict(samples: Float32Array, sampleRate = TURN_DETECTOR_SAMPLE_RATE): Promise<LocalTurnDetectionResult> {
    if (this.closed || !this.isEnabled()) {
      return { complete: false, probability: 0.5, latencyMs: 0, source: 'unavailable' };
    }
    if (this.predictorOverride) {
      return this.predictorOverride(samples, sampleRate);
    }

    const session = await this.ensureSession();
    const ort = this.ort;
    if (!session || !ort) {
      return { complete: false, probability: 0.5, latencyMs: 0, source: 'unavailable' };
    }

    let result: LocalTurnDetectionResult = { complete: false, probability: 0.5, latencyMs: 0, source: 'unavailable' };
    const run = this.inferChain.then(async () => {
      if (this.closed || !this.session) return;
      const t0 = performance.now();
      try {
        const features = extractWhisperLogMel8s(samples, sampleRate);
        const inputName = session.inputNames[0] ?? 'input_features';
        const outputName = session.outputNames[0] ?? 'logits';
        const tensor = new ort.Tensor('float32', features, [1, TURN_DETECTOR_N_MELS, TURN_DETECTOR_N_FRAMES]);
        const outputs = await session.run({ [inputName]: tensor });
        const raw = Number(outputs[outputName]?.data?.[0] ?? NaN);
        const latencyMs = Math.max(0, Math.round(performance.now() - t0));
        if (!Number.isFinite(raw)) {
          result = { complete: false, probability: 0.5, latencyMs, source: 'unavailable', error: 'non-finite output' };
          return;
        }
        const probability = Number(Math.max(0, Math.min(1, raw)).toFixed(3));
        result = {
          complete: probability >= 0.5,
          probability,
          latencyMs,
          source: 'smart-turn-v3',
        };
      } catch (err) {
        result = {
          complete: false,
          probability: 0.5,
          latencyMs: Math.max(0, Math.round(performance.now() - t0)),
          source: 'unavailable',
          error: err instanceof Error ? err.message : String(err),
        };
      }
    });
    this.inferChain = run.catch(() => {});
    await run;
    return result;
  }

  close(): void {
    this.closed = true;
    const sess = this.session;
    this.session = undefined;
    if (sess?.release) {
      void sess.release().catch(() => {});
    }
  }
}
