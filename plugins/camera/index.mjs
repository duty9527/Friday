#!/usr/bin/env node
import { execFile, spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  clampInt,
  ensurePrivateDir,
  errMsg,
  readConfig,
  readJsonSafe,
  resolvePluginPaths,
  withFileLock,
  writeConfig,
  writeJsonAtomic,
} from '../_shared/config-store.mjs';
import {
  escapeXml,
  getDeviceInfo,
  getPresets,
  getPtzStatus,
  getSystemTime,
  gotoPreset,
  ptzContinuousMove,
  setPreset,
  syncCameraTime,
} from './onvif.mjs';
import {
  archiveRecording,
  CAM_ID_RE,
  DATE_DIR_RE,
  deleteConfirmedRecordings,
  deleteRawRecordingSegment,
  deleteSavedRecording,
  extractClipFromRecording,
  getStorageOverview,
  isRecordingContext,
  loadSegmentLabels,
  pruneUnmarkedDayRecordings,
  RAW_REL_RE,
  resolveSegmentLabelsPath,
  scanCameraRecordings,
  setSegmentLabel,
  setSegmentMarked,
} from './recordings.mjs';
import {
  getDeviceFeatures,
  setAutoTrack,
  setDeviceFeatures,
  setPrivacyMask,
} from './slp.mjs';
import {
  computeEligiblePeople,
  DEFAULT_GREETER_CONFIG,
  deletePersonRef,
  expressViaCs80,
  formatLocalTimestamp,
  listPersonRefs,
  loadGreeterState,
  localDateKey,
  normalizeGreeterConfig,
  normalizeGreeterPerson,
  normalizePresenceHosts,
  resizeJpegForRef,
  saveGreeterState,
  savePersonRef,
  scanLanNeighbors,
  speakViaXiaoai,
} from './greeter.mjs';
import {
  ensureLocalFaceModels,
  getLocalFaceModelInfo,
  identifyPeopleLocally,
  inspectRefFaceCache,
  loadOrBuildPersonEmbeddings,
  LOCAL_FACE_MODEL_ID,
} from './local-face.mjs';
import {
  DEFAULT_PRIVACY_GUARD_CONFIG,
  ensurePrivacyGuardModel,
  evaluatePrivacyGuard,
  getPrivacyGuardModelInfo,
  loadPrivacyGuardState,
  normalizePrivacyGuardConfig,
} from './privacy-guard.mjs';
import {
  classifyVideoSegment,
  DEFAULT_PERSON_CLASSIFIER_CONFIG,
  ensurePersonDetectorModel,
  getPersonDetectorModelInfo,
  loadPersonClassifierState,
  normalizePersonClassifierConfig,
  parseRawRelPathLocalMs,
  recordPersonClassifierEvent,
  runLocalPersonDetection,
  shouldSkipAutoBackfillSegment,
} from './person-classifier.mjs';

import {
  DEFAULT_STORAGE_ALERT_CONFIG,
  evaluateCameraStorageHealth,
  evaluateStorageAlertTransition,
  loadStorageAlertState,
  normalizeStorageAlertConfig,
  saveStorageAlertState,
} from './storage-alert.mjs';

const execFileAsync = promisify(execFile);

export const ACTIONS = [
  'dashboard',
  'status',
  'storage-alert',
  'snapshot',
  'analyze',
  'ptz',
  'presets',
  'privacy',
  'track',
  'features',
  'privacy-guard',
  'person-classifier',
  'greeter',
  'recordings',
  'mark-raw',
  'prune-unmarked-day',
  'archive',
  'delete-raw',
  'delete-saved',
  'clip',
  'ntp-sync',
  'config',
];

const DEFAULT_GOOGLE_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
const FALLBACK_VISION_MODELS = ['gemini-helium', 'gemini-3.8-flash', 'gemini-4-hydrogen'];
const SECRET_HEX_RE = /^[a-f0-9]{64}$/i;
const URL_TTL_SEC = 6 * 3600;
const HOST_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export const DEFAULT_CONFIG = Object.freeze({
  storageDir: '',
  preserveRecordings: /** @type {boolean} */ (false),
  maxStorageGb: 75,
  minFreeGb: 10,
  segmentSeconds: 60,
  go2rtcUrl: 'http://127.0.0.1:1984',
  go2rtcConfigPath: '',
  visionModel: 'gemini-helium',
  defaultCameraId: '',
  cameras: [],
  greeter: DEFAULT_GREETER_CONFIG,
  privacyGuard: DEFAULT_PRIVACY_GUARD_CONFIG,
  personClassifier: DEFAULT_PERSON_CLASSIFIER_CONFIG,
  storageAlert: DEFAULT_STORAGE_ALERT_CONFIG,
});

/**
 * @typedef {{
 *   id: string;
 *   name: string;
 *   host: string;
 *   rtspPort: number;
 *   onvifPort: number;
 *   username: string;
 *   password: string;
 *   mainPath: string;
 *   subPath: string;
 *   enabled: boolean;
 *   record: boolean;
 * }} CameraEntry
 */

/**
 * @param {string} title
 * @param {string} message
 * @param {unknown} [data]
 * @returns {import('../_shared/types.d.ts').PluginActionResult}
 */
function success(title, message, data = undefined) {
  return { ok: true, notify: false, title, message, ...(data !== undefined ? { data } : {}) };
}

/**
 * @param {string} title
 * @param {string} message
 * @param {unknown} [data]
 * @returns {import('../_shared/types.d.ts').PluginActionResult}
 */
function failure(title, message, data = undefined) {
  return { ok: false, notify: false, title, message, ...(data !== undefined ? { data } : {}) };
}

/**
 * Strip any camera password or RTSP credentials from error strings.
 * @param {unknown} err
 * @param {CameraEntry[]} [cameras]
 * @returns {string}
 */
export function sanitizeCameraError(err, cameras = []) {
  let msg = errMsg(err).replace(/rtsp:\/\/[^@\s/]+@/gi, 'rtsp://***@');
  for (const cam of cameras) {
    if (cam.password) {
      msg = msg.split(cam.password).join('***');
    }
  }
  return msg;
}

/**
 * @param {Partial<CameraEntry>} raw
 * @param {CameraEntry | undefined} [existing]
 * @returns {CameraEntry}
 */
export function normalizeCameraEntry(raw, existing = undefined) {
  const id = String(raw?.id ?? existing?.id ?? '').trim().toLowerCase();
  if (!CAM_ID_RE.test(id)) {
    throw new Error(`Invalid camera id "${id}" (use lowercase letters, digits, - or _)`);
  }
  const host = String(raw?.host ?? existing?.host ?? '').trim();
  if (!host || !HOST_RE.test(host)) {
    throw new Error(`Invalid camera host for "${id}"`);
  }
  const cleanPath = (val, fallback) => String(val ?? fallback).trim().replace(/^\/+/, '') || fallback;
  const rawPassword = raw?.password;
  const password = typeof rawPassword === 'string' && rawPassword.length > 0
    ? rawPassword
    : (existing?.password ?? '');
  return {
    id,
    name: String(raw?.name ?? existing?.name ?? id).trim() || id,
    host,
    rtspPort: clampInt(raw?.rtspPort ?? existing?.rtspPort, 1, 65535) ?? 554,
    onvifPort: clampInt(raw?.onvifPort ?? existing?.onvifPort, 1, 65535) ?? 2020,
    username: String(raw?.username ?? existing?.username ?? 'admin').trim() || 'admin',
    password,
    mainPath: cleanPath(raw?.mainPath ?? existing?.mainPath, 'stream1'),
    subPath: cleanPath(raw?.subPath ?? existing?.subPath, 'stream2'),
    enabled: raw?.enabled !== undefined ? Boolean(raw.enabled) : (existing?.enabled ?? true),
    record: raw?.record !== undefined ? Boolean(raw.record) : (existing?.record ?? true),
  };
}

/**
 * @param {CameraEntry} cam
 */
export function sanitizeCameraForView(cam) {
  return {
    id: cam.id,
    name: cam.name,
    host: cam.host,
    rtspPort: cam.rtspPort,
    onvifPort: cam.onvifPort,
    username: cam.username,
    hasPassword: Boolean(cam.password),
    mainPath: cam.mainPath,
    subPath: cam.subPath,
    enabled: cam.enabled,
    record: cam.record,
  };
}

/**
 * @param {string} rawUrl
 * @returns {string}
 */
function normalizeLoopbackGo2rtcUrl(rawUrl) {
  const candidate = String(rawUrl || 'http://127.0.0.1:1984').trim();
  const parsed = new URL(candidate);
  if (parsed.protocol !== 'http:') throw new Error('go2rtcUrl must use http://');
  const h = parsed.hostname.toLowerCase();
  if (h !== '127.0.0.1' && h !== 'localhost') {
    throw new Error('go2rtcUrl must bind to 127.0.0.1 or localhost');
  }
  return parsed.origin;
}

/**
 * @param {import('../_shared/types.d.ts').PluginPaths} paths
 */
export function loadCameraConfig(paths) {
  const raw = readConfig(paths.configPath, DEFAULT_CONFIG);
  const storageRaw = typeof raw.storageDir === 'string' ? raw.storageDir.trim() : '';
  const storageDir = storageRaw
    ? resolve(storageRaw)
    : (existsSync('/mnt/data/camera') ? '/mnt/data/camera' : join(paths.homeDir, 'camera'));

  /** @type {CameraEntry[]} */
  const cameras = [];
  if (Array.isArray(raw.cameras)) {
    for (const item of raw.cameras) {
      if (!item || typeof item !== 'object') continue;
      try {
        cameras.push(normalizeCameraEntry(item));
      } catch {
        /* skip malformed camera entry */
      }
    }
  }
  let go2rtcUrl = 'http://127.0.0.1:1984';
  try {
    go2rtcUrl = normalizeLoopbackGo2rtcUrl(raw.go2rtcUrl);
  } catch {
    go2rtcUrl = 'http://127.0.0.1:1984';
  }
  const defaultCameraId = String(raw.defaultCameraId || cameras[0]?.id || '').trim();
  const go2rtcConfigPath = typeof raw.go2rtcConfigPath === 'string' && raw.go2rtcConfigPath.trim()
    ? resolve(raw.go2rtcConfigPath.trim())
    : '';

  return {
    storageDir,
    preserveRecordings: raw.preserveRecordings === true,
    maxStorageGb: clampInt(raw.maxStorageGb, 1, 20_000) ?? 75,
    minFreeGb: clampInt(raw.minFreeGb, 1, 2_000) ?? 10,
    segmentSeconds: clampInt(raw.segmentSeconds, 60, 3600) ?? 60,
    go2rtcUrl,
    go2rtcConfigPath,
    visionModel: String(raw.visionModel || 'gemini-helium').trim() || 'gemini-helium',
    defaultCameraId,
    cameras,
    greeter: normalizeGreeterConfig(raw.greeter),
    privacyGuard: normalizePrivacyGuardConfig(raw.privacyGuard),
    personClassifier: normalizePersonClassifierConfig(raw.personClassifier),
    storageAlert: normalizeStorageAlertConfig(raw.storageAlert),
  };
}

/**
 * @param {ReturnType<typeof loadCameraConfig>} cfg
 */
function configToPersistable(cfg) {
  return {
    storageDir: cfg.storageDir,
    preserveRecordings: cfg.preserveRecordings,
    maxStorageGb: cfg.maxStorageGb,
    minFreeGb: cfg.minFreeGb,
    segmentSeconds: cfg.segmentSeconds,
    go2rtcUrl: cfg.go2rtcUrl,
    ...(cfg.go2rtcConfigPath ? { go2rtcConfigPath: cfg.go2rtcConfigPath } : {}),
    visionModel: cfg.visionModel,
    defaultCameraId: cfg.defaultCameraId,
    cameras: cfg.cameras,
    greeter: cfg.greeter,
    privacyGuard: cfg.privacyGuard,
    personClassifier: cfg.personClassifier,
    storageAlert: cfg.storageAlert,
  };
}

/**
 * @param {ReturnType<typeof loadCameraConfig>} cfg
 */
function sanitizeConfigForView(cfg) {
  return {
    storageDir: cfg.storageDir,
    preserveRecordings: cfg.preserveRecordings,
    maxStorageGb: cfg.maxStorageGb,
    minFreeGb: cfg.minFreeGb,
    segmentSeconds: cfg.segmentSeconds,
    go2rtcUrl: cfg.go2rtcUrl,
    visionModel: cfg.visionModel,
    defaultCameraId: cfg.defaultCameraId,
    cameras: cfg.cameras.map(sanitizeCameraForView),
    greeter: cfg.greeter,
    privacyGuard: cfg.privacyGuard,
    personClassifier: cfg.personClassifier,
    storageAlert: cfg.storageAlert,
  };
}

/**
 * @param {ReturnType<typeof loadCameraConfig>} cfg
 * @param {import('../_shared/types.d.ts').PluginPaths} paths
 * @param {ReturnType<typeof getStorageOverview>} [overview]
 */
function buildPersonClassifierView(cfg, paths, overview) {
  const modelInfo = getPersonDetectorModelInfo(paths.pluginDataDir);
  const st = loadPersonClassifierState(paths.pluginDataDir);
  return {
    config: cfg.personClassifier,
    modelReady: modelInfo.modelReady,
    modelSizeBytes: modelInfo.modelSizeBytes,
    classifiedPersonCount: st.classifiedPersonCount,
    classifiedEmptyCount: st.classifiedEmptyCount,
    deletedEmptyCount: st.deletedEmptyCount,
    freedEmptyBytes: st.freedEmptyBytes,
    lastRunAt: st.lastRunAt || null,
    lastRunAtLocal: formatLocalTimestamp(st.lastRunAt),
    lastLatencyMs: st.lastLatencyMs,
    lastResult: st.lastResult,
    recentEvents: st.recentEvents,
    personCount: overview?.personCount ?? 0,
    emptyCount: overview?.emptyCount ?? 0,
    unclassifiedCount: overview?.unclassifiedCount ?? 0,
    personBytes: overview?.personBytes ?? 0,
    emptyBytes: overview?.emptyBytes ?? 0,
    unclassifiedBytes: overview?.unclassifiedBytes ?? 0,
  };
}

/**
 * @param {ReturnType<typeof loadCameraConfig>} cfg
 * @param {import('../_shared/types.d.ts').PluginPaths} paths
 */
function buildPrivacyGuardView(cfg, paths) {
  const modelInfo = getPrivacyGuardModelInfo(paths.pluginDataDir);
  const st = loadPrivacyGuardState(paths.pluginDataDir);
  return {
    config: cfg.privacyGuard,
    modelReady: modelInfo.modelReady,
    modelSizeBytes: modelInfo.modelSizeBytes,
    blockCount: st.blockCount,
    lastCheckedAt: st.lastCheckedAt || null,
    lastCheckedAtLocal: formatLocalTimestamp(st.lastCheckedAt),
    lastBlockedAt: st.lastBlockedAt || null,
    lastBlockedAtLocal: formatLocalTimestamp(st.lastBlockedAt),
    lastBlockedLabels: st.lastBlockedLabels,
    lastLatencyMs: st.lastLatencyMs,
  };
}

/**
 * Build greeter status payload with signed reference thumbnails.
 * @param {ReturnType<typeof loadCameraConfig>} cfg
 * @param {import('../_shared/types.d.ts').PluginPaths} paths
 * @param {string} secret
 * @param {number} nowSec
 * @param {number} nowMs
 */
function buildGreeterView(cfg, paths, secret, nowSec, nowMs) {
  const gCfg = cfg.greeter;
  const state = loadGreeterState(paths.pluginDataDir);
  const faceModels = getLocalFaceModelInfo(paths.pluginDataDir);
  const refFaceCache = inspectRefFaceCache(paths.pluginDataDir);
  const today = localDateKey(new Date(nowMs));
  /** @type {Record<string, number>} */
  const refCounts = {};

  const people = gCfg.people.map(person => {
    const refs = listPersonRefs(paths.pluginDataDir, person.id).map(ref => {
      const faceMeta = refFaceCache[`${person.id}/${ref.filename}`];
      return {
        filename: ref.filename,
        sizeBytes: ref.sizeBytes,
        mtimeMs: ref.mtimeMs,
        ...(faceMeta
          ? {
              faceDetected: faceMeta.faceDetected,
              faceScore: faceMeta.faceScore,
              faceWidth: faceMeta.faceWidth,
              faceHeight: faceMeta.faceHeight,
            }
          : {}),
        thumbUrl: signCameraMediaUrl(
          `/media/camera/ref/${person.id}/${ref.filename}`,
          secret,
          `ref:${person.id}:${ref.filename}`,
          nowSec,
        ),
      };
    });
    refCounts[person.id] = refs.length;
    const ps = state.people[person.id] ?? {
      lastSeenAt: 0,
      lastGreetedAt: 0,
      lastGreetedDate: '',
      armed: true,
      presenceState: 'unknown',
      lastOnlineAt: 0,
      offlineSinceAt: 0,
    };
    return {
      ...person,
      presenceHosts: person.presenceHosts ?? [],
      refs,
      greetedToday: ps.lastGreetedDate === today,
      lastSeenAt: ps.lastSeenAt || null,
      lastSeenAtLocal: formatLocalTimestamp(ps.lastSeenAt),
      lastGreetedAt: ps.lastGreetedAt || null,
      lastGreetedAtLocal: formatLocalTimestamp(ps.lastGreetedAt),
      lastGreetedDate: ps.lastGreetedDate || '',
      armed: ps.armed,
      presenceState: ps.presenceState ?? 'unknown',
      lastOnlineAt: ps.lastOnlineAt || null,
      lastOnlineAtLocal: formatLocalTimestamp(ps.lastOnlineAt),
      offlineSinceAt: ps.offlineSinceAt || null,
      offlineSinceAtLocal: formatLocalTimestamp(ps.offlineSinceAt),
    };
  });

  const eligible = computeEligiblePeople(gCfg, state, refCounts, new Date(nowMs)).map(p => ({
    id: p.id,
    name: p.name,
    reason: p.reason,
  }));

  return {
    config: gCfg,
    localOnly: true,
    faceModels: {
      modelId: faceModels.modelId,
      ready: faceModels.ready,
      detReady: faceModels.detReady,
      recReady: faceModels.recReady,
      detSizeBytes: faceModels.detSizeBytes,
      recSizeBytes: faceModels.recSizeBytes,
      totalSizeBytes: faceModels.totalSizeBytes,
    },
    lastMotionAt: state.lastMotionAt || null,
    lastMotionAtLocal: formatLocalTimestamp(state.lastMotionAt),
    lastCheckAt: state.lastCheckAt || null,
    lastCheckAtLocal: formatLocalTimestamp(state.lastCheckAt),
    lastEvent: state.lastEvent,
    eligibleNow: eligible,
    people,
  };
}

/**
 * @param {ReturnType<typeof loadCameraConfig>} cfg
 * @param {Record<string, unknown>} [args]
 * @returns {CameraEntry}
 */
function pickCamera(cfg, args = {}) {
  const requestedId = String(args?.cameraId ?? cfg.defaultCameraId ?? '').trim().toLowerCase();
  const cam = (requestedId ? cfg.cameras.find(c => c.id === requestedId) : undefined)
    ?? cfg.cameras.find(c => c.enabled)
    ?? cfg.cameras[0];
  if (!cam) {
    throw new Error('尚未配置摄像头；请先在配置中添加摄像头 IP 与本地访问凭据');
  }
  return cam;
}

/**
 * @param {CameraEntry} cam
 * @param {'main' | 'sub'} [quality]
 * @returns {string}
 */
export function buildRtspUrl(cam, quality = 'main') {
  const path = quality === 'sub' ? cam.subPath : cam.mainPath;
  const user = encodeURIComponent(cam.username || 'admin');
  const pass = encodeURIComponent(cam.password || '');
  const auth = cam.password ? `${user}:${pass}@` : `${user}@`;
  return `rtsp://${auth}${cam.host}:${cam.rtspPort}/${path}`;
}

/**
 * @param {string} pluginDataDir
 * @returns {string}
 */
export function ensureStreamSecretSync(pluginDataDir) {
  ensurePrivateDir(pluginDataDir);
  const secretPath = join(pluginDataDir, 'stream-secret');
  if (existsSync(secretPath)) {
    const raw = readFileSync(secretPath, 'utf8').trim();
    if (SECRET_HEX_RE.test(raw)) return raw.toLowerCase();
  }
  const secret = randomBytes(32).toString('hex');
  writeFileSync(secretPath, `${secret}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(secretPath, 0o600);
  } catch {
    /* ignore */
  }
  return secret;
}

/**
 * @param {string} path
 * @param {string} secret
 * @param {string} scope
 * @param {number} [nowSec]
 * @param {Record<string, string>} [extraQuery]
 * @returns {string}
 */
export function signCameraMediaUrl(path, secret, scope, nowSec = Math.floor(Date.now() / 1000), extraQuery = {}) {
  const exp = nowSec + URL_TTL_SEC;
  const sig = createHmac('sha256', secret).update(`${scope}:${exp}`).digest('hex');
  const params = new URLSearchParams({ exp: String(exp), sig, ...extraQuery });
  return `${path}?${params.toString()}`;
}

/**
 * @param {string} str
 * @returns {string}
 */
function yamlQuote(str) {
  return JSON.stringify(String(str ?? ''));
}

/**
 * Sync go2rtc config YAML if configured or present at ~/.config/friday/camera-go2rtc.yaml.
 * @param {ReturnType<typeof loadCameraConfig>} cfg
 * @param {typeof fetch} fetchFn
 */
async function syncGo2rtcConfig(cfg, fetchFn) {
  const defaultYamlPath = join(homedir(), '.config', 'friday', 'camera-go2rtc.yaml');
  const yamlPath = cfg.go2rtcConfigPath || (existsSync(defaultYamlPath) ? defaultYamlPath : '');
  if (!yamlPath) return;

  const lines = [
    'api:',
    '  listen: "127.0.0.1:1984"',
    'rtsp:',
    '  listen: "127.0.0.1:8554"',
    'streams:',
  ];
  for (const cam of cfg.cameras) {
    if (!cam.enabled) continue;
    lines.push(`  ${cam.id}_main: ${yamlQuote(buildRtspUrl(cam, 'main'))}`);
    lines.push(`  ${cam.id}_sub: ${yamlQuote(buildRtspUrl(cam, 'sub'))}`);
  }
  const yamlDir = resolve(yamlPath, '..');
  mkdirSync(yamlDir, { recursive: true, mode: 0o700 });
  writeFileSync(yamlPath, `${lines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(yamlPath, 0o600);
  } catch {
    /* ignore */
  }

  // Hot-update go2rtc streams if running
  for (const cam of cfg.cameras) {
    if (!cam.enabled) continue;
    for (const quality of /** @type {const} */ (['main', 'sub'])) {
      try {
        const u = new URL(`${cfg.go2rtcUrl}/api/streams`);
        u.searchParams.set('name', `${cam.id}_${quality}`);
        u.searchParams.set('src', buildRtspUrl(cam, quality));
        await fetchFn(u.toString(), { method: 'PUT', signal: AbortSignal.timeout(2500) });
      } catch {
        /* go2rtc may not be running in tests or offline */
      }
    }
  }
}

/**
 * Probe go2rtc loopback API for registered stream status.
 * @param {string} go2rtcUrl
 * @param {typeof fetch} fetchFn
 */
async function probeGo2rtc(go2rtcUrl, fetchFn) {
  try {
    const res = await fetchFn(`${go2rtcUrl}/api/streams`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return { running: false, status: res.status, streamCount: 0, streams: [] };
    const data = /** @type {Record<string, unknown>} */ (await res.json());
    const names = data && typeof data === 'object' ? Object.keys(data) : [];
    return { running: true, status: res.status, streamCount: names.length, streams: names };
  } catch {
    return { running: false, status: null, streamCount: 0, streams: [] };
  }
}

/**
 * Capture a real-time JPEG frame from go2rtc or fallback to ffmpeg RTSP grab.
 * @param {CameraEntry} cam
 * @param {ReturnType<typeof loadCameraConfig>} cfg
 * @param {'main' | 'sub'} quality
 * @param {typeof fetch} fetchFn
 * @returns {Promise<{ bytes: Buffer; source: 'go2rtc' | 'rtsp' }>}
 */
async function captureJpegBytes(cam, cfg, quality, fetchFn) {
  const srcName = `${cam.id}_${quality === 'sub' ? 'sub' : 'main'}`;
  try {
    const res = await fetchFn(`${cfg.go2rtcUrl}/api/frame.jpeg?src=${encodeURIComponent(srcName)}`, {
      signal: AbortSignal.timeout(6000),
    });
    if (res.ok) {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 256) {
        return { bytes: buf, source: 'go2rtc' };
      }
    }
  } catch {
    /* fallback to direct ffmpeg */
  }

  const rtspUrl = buildRtspUrl(cam, quality === 'sub' ? 'sub' : 'main');
  const { stdout } = await execFileAsync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-rtsp_transport',
      'tcp',
      '-timeout',
      '10000000',
      '-i',
      rtspUrl,
      '-frames:v',
      '1',
      '-f',
      'image2',
      '-c:v',
      'mjpeg',
      '-q:v',
      '2',
      'pipe:1',
    ],
    { encoding: 'buffer', maxBuffer: 12 * 1024 * 1024, timeout: 15_000 },
  );
  if (!stdout || stdout.length < 256) {
    throw new Error('Captured empty JPEG frame');
  }
  return { bytes: stdout, source: 'rtsp' };
}

/**
 * Downscale JPEG if larger than maxBytes or too wide for fast multimodal inference.
 * @param {Buffer} jpegBytes
 * @returns {Promise<Buffer>}
 */
async function shrinkJpegForVisionIfNeeded(jpegBytes) {
  if (jpegBytes.length <= 1_400_000) return jpegBytes;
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
          'scale=1920:-2',
          '-f',
          'image2',
          '-c:v',
          'mjpeg',
          '-q:v',
          '4',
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
      }, 10_000);
      timer.unref?.();
      child.stdout.on('data', chunk => {
        total += chunk.length;
        if (total <= 8 * 1024 * 1024) chunks.push(chunk);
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
    /* fallback to original bytes */
  }
  return jpegBytes;
}

/**
 * Resolve staging directory for IM attachments (`FRIDAY_WECHAT_ATTACHMENT_DIR` or `<homeDir>/wechat-files`).
 * @param {string} homeDir
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function resolveAttachmentOutboxDir(homeDir, env = process.env) {
  const override = String(env.FRIDAY_WECHAT_ATTACHMENT_DIR || env.SUPER_AGENT_WECHAT_ATTACHMENT_DIR || '').trim();
  return override ? resolve(override) : join(resolve(homeDir), 'wechat-files');
}

/**
 * Stage a binary file in the attachment outbox so Router `send_file` can deliver it.
 * @param {string} homeDir
 * @param {Record<string, string | undefined>} env
 * @param {string} fileName
 * @param {Buffer} bytes
 */
function stageBinaryBuffer(homeDir, env, fileName, bytes) {
  const outboxDir = resolveAttachmentOutboxDir(homeDir, env);
  ensurePrivateDir(outboxDir);
  const targetPath = join(outboxDir, fileName);
  writeFileSync(targetPath, bytes, { mode: 0o600 });
  try {
    chmodSync(targetPath, 0o600);
  } catch {
    /* ignore */
  }
  return { fileName, filePath: targetPath, sizeBytes: bytes.length };
}

/**
 * Resolve Google Vision / Gemini API credentials from deps or host model-hub.json.
 * @param {Record<string, unknown>} args
 * @param {import('../_shared/types.d.ts').PluginPaths} paths
 * @param {import('../_shared/types.d.ts').PluginExecutionContext} deps
 */
export function resolveVisionCredentials(args = {}, paths, deps = {}) {
  const explicitKey = typeof args?.apiKey === 'string' ? args.apiKey.trim() : '';
  const explicitBase = typeof args?.baseUrl === 'string' ? args.baseUrl.trim() : '';
  if (explicitKey) {
    return { apiKey: explicitKey, baseUrl: explicitBase || DEFAULT_GOOGLE_BASE_URL };
  }
  if (typeof deps?.getDecisionCredentials === 'function') {
    try {
      const creds = deps.getDecisionCredentials();
      const key = typeof creds?.apiKey === 'string' ? creds.apiKey.trim() : '';
      if (key) {
        return {
          apiKey: key,
          baseUrl: explicitBase || (typeof creds?.baseUrl === 'string' ? creds.baseUrl.trim() : '') || DEFAULT_GOOGLE_BASE_URL,
        };
      }
    } catch {
      /* fall through */
    }
  }
  const hubPath = join(paths.homeDir, 'sdk', 'model-hub.json');
  const hub = readJsonSafe(hubPath, /** @type {Record<string, any>} */ ({}));
  const key = String(hub?.decision?.apiKey || hub?.providers?.google?.apiKey || '').trim();
  if (key) {
    const base = String(hub?.decision?.baseUrl || hub?.providers?.google?.baseUrl || '').trim();
    return { apiKey: key, baseUrl: explicitBase || base || DEFAULT_GOOGLE_BASE_URL };
  }
  return undefined;
}

/**
 * Build Gemini generateContent endpoint URL.
 * @param {string} baseUrl
 * @param {string} model
 * @returns {string}
 */
export function buildGeminiGenerateUrl(baseUrl, model) {
  const clean = String(baseUrl || DEFAULT_GOOGLE_BASE_URL).trim().replace(/\/+$/, '');
  const prefix = /\/v\d+(?:alpha|beta)?$/i.test(clean) ? clean : `${clean}/v1beta`;
  return `${prefix}/models/${encodeURIComponent(model)}:generateContent`;
}

/**
 * Analyze JPEG image via Gemini multimodal generateContent API.
 * @param {{
 *   apiKey: string;
 *   baseUrl: string;
 *   model: string;
 *   prompt: string;
 *   jpegBytes: Buffer;
 *   fetchFn: typeof fetch;
 * }} params
 * @returns {Promise<{ text: string; model: string }>}
 */
export async function analyzeImageWithGemini(params) {
  const candidates = [params.model, ...FALLBACK_VISION_MODELS].filter(
    (m, idx, arr) => Boolean(m) && arr.indexOf(m) === idx,
  );
  const b64 = params.jpegBytes.toString('base64');
  let lastErr = 'Vision request failed';

  for (const model of candidates) {
    const endpoint = buildGeminiGenerateUrl(params.baseUrl, model);
    const res = await params.fetchFn(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': params.apiKey,
      },
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [
              { text: params.prompt },
              { inline_data: { mime_type: 'image/jpeg', data: b64 } },
            ],
          },
        ],
        generationConfig: {
          temperature: 0.2,
          maxOutputTokens: 1024,
        },
      }),
      signal: AbortSignal.timeout(25_000),
    });

    if (res.status === 404) {
      lastErr = `Model ${model} returned 404`;
      continue;
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Vision API HTTP ${res.status}: ${errText.slice(0, 240)}`);
    }
    const payload = /** @type {Record<string, any>} */ (await res.json());
    const parts = payload?.candidates?.[0]?.content?.parts;
    const text = Array.isArray(parts)
      ? parts
          .filter(p => p && p.thought !== true && typeof p.text === 'string')
          .map(p => p.text)
          .join('')
          .trim()
      : '';
    if (!text) {
      throw new Error('Vision API returned empty text');
    }
    return { text, model };
  }

  throw new Error(lastErr);
}

/**
 * Build signed recording segment items for UI and API responses.
 * @param {import('./recordings.mjs').RecordingSegment[]} items
 * @param {string} secret
 * @param {number} nowSec
 */
function signRecordingItems(items, secret, nowSec) {
  return items.map((seg, index) => {
    // Estimate on the recorder's local clock so old ten-minute clips keep their range.
    const start = parseRawRelPathLocalMs(seg.relPath);
    const elapsed = start === null ? 0 : Math.round((seg.mtimeMs - start) / 1000);
    const scope = `rec:${seg.cameraId}:${seg.bucket}:${seg.relPath}`;
    const basePath = `/media/camera/recording/${seg.cameraId}/${seg.bucket}/${seg.relPath}`;
    return {
      cameraId: seg.cameraId,
      bucket: seg.bucket,
      relPath: seg.relPath,
      date: seg.date,
      filename: seg.filename,
      sizeBytes: seg.sizeBytes,
      mtimeMs: seg.mtimeMs,
      durationSec: elapsed > 0 && elapsed <= 3610 ? elapsed : undefined,
      recordingActive: index === 0 && seg.recordingActive,
      personLabel: seg.personLabel,
      personScore: seg.personScore,
      personCount: seg.personCount,
      classifiedAt: seg.classifiedAt,
      classifySource: seg.classifySource,
      marked: Boolean(seg.marked),
      markedAt: seg.markedAt ?? null,
      playUrl: signCameraMediaUrl(basePath, secret, scope, nowSec),
      downloadUrl: signCameraMediaUrl(basePath, secret, scope, nowSec, { download: '1' }),
    };
  });
}

/**
 * Format timestamp compactly for staged filenames.
 * @param {Date} [d]
 */
function compactTimestamp(d = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/**
 * Parse an explicit boolean switch argument across accepted keys.
 * Returns `undefined` when absent, `null` when present but invalid, or a boolean.
 * @param {Record<string, unknown> | undefined} args
 * @param {string[]} keys
 * @returns {boolean | null | undefined}
 */
function parseExplicitBooleanArg(args, keys) {
  if (!args || typeof args !== 'object') return undefined;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(args, key) || args[key] === undefined || args[key] === null) {
      continue;
    }
    const raw = args[key];
    if (typeof raw === 'boolean') return raw;
    if (typeof raw === 'number') {
      if (raw === 1) return true;
      if (raw === 0) return false;
      return null;
    }
    if (typeof raw === 'string') {
      const s = raw.trim().toLowerCase();
      if (['true', 'on', 'enable', 'enabled', 'yes', '1'].includes(s)) return true;
      if (['false', 'off', 'disable', 'disabled', 'no', '0'].includes(s)) return false;
      return null;
    }
    return null;
  }
  return undefined;
}

/** @typedef {{ cameraId: string; token: string; deviceName: string; name: string }} PresetName */

/** @param {string} path */
function loadPresetNames(path) {
  const names = readJsonSafe(path, /** @type {PresetName[]} */ ([]));
  return Array.isArray(names) ? names : [];
}

/**
 * @param {string} cameraId
 * @param {Awaited<ReturnType<typeof getPresets>>} presets
 * @param {PresetName[]} names
 */
function applyPresetNames(cameraId, presets, names) {
  return presets.map(preset => {
    const alias = names.find(n => n?.cameraId === cameraId && n.token === preset.token && n.deviceName === preset.name);
    return alias && typeof alias.name === 'string' ? { ...preset, name: alias.name } : preset;
  });
}

/**
 * Read `.recorder-status.json` while preserving non-ENOENT filesystem I/O errors
 * (e.g. EIO when a USB disk disconnects while the mountpoint dentry stays cached).
 * @param {string} storageDir
 * @param {(p: string, enc: BufferEncoding) => string} [readFileFn]
 * @returns {{ status: Record<string, any> | null; ioError: { code: string; message: string; path: string } | null }}
 */
function readRecorderStatusWithDiagnostics(storageDir, readFileFn = readFileSync) {
  const statusPath = join(storageDir, '.recorder-status.json');
  try {
    const raw = readFileFn(statusPath, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      status: parsed && typeof parsed === 'object' ? parsed : null,
      ioError: null,
    };
  } catch (err) {
    const e = /** @type {NodeJS.ErrnoException | null} */ (err && typeof err === 'object' ? err : null);
    if (e?.code === 'ENOENT' || err instanceof SyntaxError) {
      return { status: null, ioError: null };
    }
    return {
      status: null,
      ioError: {
        code: typeof e?.code === 'string' && e.code ? e.code : 'IO_ERROR',
        message: typeof e?.message === 'string' && e.message.trim() ? e.message.trim() : String(err),
        path: statusPath,
      },
    };
  }
}

/**
 * Execute a camera plugin action (Friday in-process entrypoint).
 * @param {string} action
 * @param {Record<string, unknown>} [args]
 * @param {import('../_shared/types.d.ts').PluginExecutionContext & Record<string, any>} [deps]
 * @returns {Promise<import('../_shared/types.d.ts').PluginActionResult>}
 */
export async function runAction(action = 'dashboard', args = {}, deps = {}) {
  const paths = resolvePluginPaths('camera', deps, { streamSecretPath: 'stream-secret' });
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const nowMs = typeof deps.nowFn === 'function' ? deps.nowFn() : Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const env = deps.env ?? process.env;

  const cfg = loadCameraConfig(paths);
  const onvifOpts = { fetchFn, timeoutMs: 5000 };
  const presetNamesPath = join(paths.pluginDataDir, 'preset-names.json');
  /** @param {CameraEntry} camera */
  const listPresets = async camera => applyPresetNames(
    camera.id, await getPresets(camera, 'profile_1', onvifOpts), loadPresetNames(presetNamesPath),
  );

  try {
    if (action === 'config') {
      const op = String(args?.op ?? 'get').trim().toLowerCase();
      if (op === 'get') {
        return success('摄像头配置', `已配置 ${cfg.cameras.length} 台摄像头，存储目录 ${cfg.storageDir}`, {
          config: sanitizeConfigForView(cfg),
        });
      }

      const updated = await withFileLock(paths.configPath, async () => {
        const current = loadCameraConfig(paths);
        if (op === 'set') {
          if (args?.storageDir !== undefined) {
            const sd = String(args.storageDir).trim();
            if (!sd) throw new Error('storageDir cannot be empty');
            current.storageDir = resolve(sd);
          }
          if (args?.maxStorageGb !== undefined) {
            current.maxStorageGb = clampInt(args.maxStorageGb, 1, 20_000) ?? current.maxStorageGb;
          }
          if (args?.minFreeGb !== undefined) {
            current.minFreeGb = clampInt(args.minFreeGb, 1, 2_000) ?? current.minFreeGb;
          }
          if (args?.segmentSeconds !== undefined) {
            current.segmentSeconds = clampInt(args.segmentSeconds, 60, 3600) ?? current.segmentSeconds;
          }
          if (args?.go2rtcUrl !== undefined) {
            current.go2rtcUrl = normalizeLoopbackGo2rtcUrl(String(args.go2rtcUrl ?? ''));
          }
          if (args?.visionModel !== undefined) {
            const vm = String(args.visionModel).trim();
            if (vm) current.visionModel = vm;
          }
          if (args?.defaultCameraId !== undefined) {
            current.defaultCameraId = String(args.defaultCameraId).trim().toLowerCase();
          }
          if (args?.preserveRecordings !== undefined) {
            current.preserveRecordings = Boolean(args.preserveRecordings);
          }
          if (args?.storageAlert && typeof args.storageAlert === 'object') {
            current.storageAlert = normalizeStorageAlertConfig({
              ...current.storageAlert,
              ...args.storageAlert,
            });
          }
        } else if (op === 'upsert-camera') {
          const camPayload = /** @type {Record<string, any>} */ (
            args?.camera && typeof args.camera === 'object' ? args.camera : args
          );
          const targetId = String(camPayload?.id ?? '').trim().toLowerCase();
          const idx = current.cameras.findIndex(c => c.id === targetId);
          const nextCam = normalizeCameraEntry(camPayload, idx >= 0 ? current.cameras[idx] : undefined);
          if (idx >= 0) current.cameras[idx] = nextCam;
          else current.cameras.push(nextCam);
          if (!current.defaultCameraId) current.defaultCameraId = nextCam.id;
        } else if (op === 'remove-camera') {
          const targetId = String(args?.cameraId ?? args?.id ?? '').trim().toLowerCase();
          const before = current.cameras.length;
          current.cameras = current.cameras.filter(c => c.id !== targetId);
          if (current.cameras.length === before) {
            throw new Error(`Camera not found: ${targetId}`);
          }
          if (current.defaultCameraId === targetId) {
            current.defaultCameraId = current.cameras[0]?.id ?? '';
          }
        } else {
          throw new Error(`Unknown config op: ${op}`);
        }

        writeConfig(paths.configPath, configToPersistable(current));
        await syncGo2rtcConfig(current, fetchFn);
        return current;
      });

      return success('配置已更新', `摄像头数量：${updated.cameras.length}，配额 ${updated.maxStorageGb} GB`, {
        config: sanitizeConfigForView(updated),
      });
    }

    if (action === 'storage-alert') {
      const op = String(args?.op ?? 'status').trim().toLowerCase();
      if (op === 'config') {
        const updated = await withFileLock(paths.configPath, async () => {
          const current = loadCameraConfig(paths);
          current.storageAlert = normalizeStorageAlertConfig({
            ...current.storageAlert,
            ...(args?.enabled !== undefined ? { enabled: Boolean(args.enabled) } : {}),
            ...(args?.deliveryChannel !== undefined ? { deliveryChannel: args.deliveryChannel } : {}),
            ...(args?.warnFreeBufferGb !== undefined ? { warnFreeBufferGb: Number(args.warnFreeBufferGb) } : {}),
            ...(args?.criticalFreeBufferGb !== undefined ? { criticalFreeBufferGb: Number(args.criticalFreeBufferGb) } : {}),
            ...(args?.protectedQuotaWarnPct !== undefined ? { protectedQuotaWarnPct: Number(args.protectedQuotaWarnPct) } : {}),
            ...(args?.protectedQuotaCriticalPct !== undefined ? { protectedQuotaCriticalPct: Number(args.protectedQuotaCriticalPct) } : {}),
            ...(args?.minRollingBufferWarnGb !== undefined ? { minRollingBufferWarnGb: Number(args.minRollingBufferWarnGb) } : {}),
            ...(args?.minRollingBufferCriticalGb !== undefined ? { minRollingBufferCriticalGb: Number(args.minRollingBufferCriticalGb) } : {}),
            ...(args?.repeatCooldownMinutes !== undefined ? { repeatCooldownMinutes: Number(args.repeatCooldownMinutes) } : {}),
            ...(args?.recorderStaleSeconds !== undefined ? { recorderStaleSeconds: Number(args.recorderStaleSeconds) } : {}),
            ...(args?.notifyRecovery !== undefined ? { notifyRecovery: Boolean(args.notifyRecovery) } : {}),
          });
          writeConfig(paths.configPath, configToPersistable(current));
          return current;
        });
        const overview = getStorageOverview(updated.storageDir, { nowMs, statfsFn: deps.statfsFn, readdirFn: deps.readdirFn });
        const { status: recorderStatus, ioError: recorderStatusError } = readRecorderStatusWithDiagnostics(updated.storageDir, deps.readFileFn);
        const health = evaluateCameraStorageHealth({ config: updated, overview, recorderStatus, recorderStatusError, nowMs });
        const state = loadStorageAlertState(paths.pluginDataDir);
        const channelLabel = updated.storageAlert.deliveryChannel === 'telegram_only'
          ? '仅 Telegram 私聊'
          : updated.storageAlert.deliveryChannel === 'both'
            ? '微信 + Telegram 私聊双发'
            : '微信优先（受限时自动兜底 Telegram 私聊）';
        return success(
          '存储告警配置已保存',
          `摄像头存储告警${updated.storageAlert.enabled ? '已开启' : '已关闭'}（渠道：${channelLabel}，余量预警 +${updated.storageAlert.warnFreeBufferGb} GB / 严重 +${updated.storageAlert.criticalFreeBufferGb} GB，受保护占比 ${updated.storageAlert.protectedQuotaWarnPct}%/${updated.storageAlert.protectedQuotaCriticalPct}%）`,
          {
            storageAlert: {
              config: updated.storageAlert,
              health,
              state,
            },
          },
        );
      }

      const overview = getStorageOverview(cfg.storageDir, { nowMs, statfsFn: deps.statfsFn, readdirFn: deps.readdirFn });
      const { status: recorderStatus, ioError: recorderStatusError } = readRecorderStatusWithDiagnostics(cfg.storageDir, deps.readFileFn);
      const health = evaluateCameraStorageHealth({ config: cfg, overview, recorderStatus, recorderStatusError, nowMs });
      const prevState = loadStorageAlertState(paths.pluginDataDir);

      if (op === 'check') {
        const force = Boolean(args?.force);
        const dryRun = Boolean(args?.dryRun);
        const transition = evaluateStorageAlertTransition({
          health,
          prevState,
          alertConfig: cfg.storageAlert,
          nowMs,
          force,
        });
        if (!dryRun) {
          saveStorageAlertState(paths.pluginDataDir, transition.nextState);
        }
        return {
          ok: true,
          notify: transition.shouldNotify,
          title: transition.title,
          message: transition.message,
          data: {
            kind: transition.kind,
            dryRun,
            storageAlert: {
              config: cfg.storageAlert,
              health,
              state: dryRun ? prevState : transition.nextState,
            },
          },
        };
      }

      if (op === 'status') {
        const levelLabel = health.level === 'critical' ? '严重告警' : health.level === 'warn' ? '空间预警' : '正常';
        const detail = health.issues.length > 0 ? health.issues.map(i => i.summary).join('；') : `磁盘余 ${health.metrics.fsFreeGb ?? '?'} GB，受保护占比 ${health.metrics.protectedPct}%`;
        return success(
          '摄像头存储健康状态',
          `[${levelLabel}] ${detail}`,
          {
            storageAlert: {
              config: cfg.storageAlert,
              health,
              state: prevState,
            },
          },
        );
      }

      return failure('未知 storage-alert 操作', `不支持 op=${op}，请使用 status / check / config`);
    }

    if (action === 'dashboard' || action === 'status') {
      const secret = ensureStreamSecretSync(paths.pluginDataDir);
      const overview = getStorageOverview(cfg.storageDir, { nowMs, statfsFn: deps.statfsFn, readdirFn: deps.readdirFn });
      const go2rtc = await probeGo2rtc(cfg.go2rtcUrl, fetchFn);
      const { status: recorderStatus, ioError: recorderStatusError } = readRecorderStatusWithDiagnostics(cfg.storageDir, deps.readFileFn);
      const storageHealth = evaluateCameraStorageHealth({ config: cfg, overview, recorderStatus, recorderStatusError, nowMs });
      const storageAlertState = loadStorageAlertState(paths.pluginDataDir);

      const selectedCam = cfg.cameras.length > 0 ? pickCamera(cfg, args) : null;
      const scan = selectedCam
        ? scanCameraRecordings(cfg.storageDir, selectedCam.id, {
            nowMs,
            dateFilter: typeof args?.date === 'string' ? args.date : undefined,
          })
        : {
            dates: [],
            raw: [],
            saved: [],
            rawBytes: 0,
            savedBytes: 0,
            totalBytes: 0,
            segmentCount: 0,
            personCount: 0,
            emptyCount: 0,
            unclassifiedCount: 0,
            markedCount: 0,
            personBytes: 0,
            emptyBytes: 0,
            unclassifiedBytes: 0,
            markedBytes: 0,
            ioError: null,
          };

      let onvifInfo = null;
      let onvifTime = null;
      let ptzStatus = null;
      let presets = [];
      let online = null;
      let features = null;

      if (selectedCam && (action === 'status' || args?.live === true)) {
        try {
          onvifInfo = await getDeviceInfo(selectedCam, onvifOpts);
          online = true;
        } catch {
          online = false;
        }
        if (online) {
          onvifTime = await getSystemTime(selectedCam, onvifOpts).catch(() => null);
          ptzStatus = await getPtzStatus(selectedCam, 'profile_1', onvifOpts).catch(() => null);
          presets = await listPresets(selectedCam).catch(() => []);
        }
      }
      if (selectedCam) {
        features = await getDeviceFeatures(selectedCam, { fetchFn, timeoutMs: 2500 }).catch(() => null);
      }

      const streamUrls = selectedCam
        ? {
            liveSubUrl: signCameraMediaUrl(`/media/camera/live/${selectedCam.id}/sub.mp4`, secret, `live:${selectedCam.id}:sub`, nowSec),
            liveMainUrl: signCameraMediaUrl(`/media/camera/live/${selectedCam.id}/main.mp4`, secret, `live:${selectedCam.id}:main`, nowSec),
            snapshotUrl: signCameraMediaUrl(`/media/camera/snapshot/${selectedCam.id}.jpg`, secret, `snapshot:${selectedCam.id}`, nowSec),
          }
        : null;

      const maxBytes = cfg.maxStorageGb * 1024 * 1024 * 1024;
      // The newest day may be incomplete and quota eviction trims the oldest.
      const sampleDays = new Set(scan.dates.slice(1, -1).slice(0, 7));
      const sampleBytes = scan.raw.reduce((sum, seg) => sum + (sampleDays.has(seg.date) ? seg.sizeBytes : 0), 0);
      const estimatedDays = sampleBytes && overview.rawBytes === scan.rawBytes
        ? Math.max(0, maxBytes - overview.savedBytes) * sampleDays.size / sampleBytes
        : null;
      const usedGb = (overview.totalBytes / (1024 ** 3)).toFixed(2);
      const freeGb = overview.fsFreeBytes !== null ? (overview.fsFreeBytes / (1024 ** 3)).toFixed(1) : '?';

      const msg = selectedCam
        ? `${selectedCam.name} (${selectedCam.host})｜已录 ${usedGb}/${cfg.maxStorageGb} GB（磁盘余 ${freeGb} GB）｜go2rtc ${go2rtc.running ? '在线' : '未连接'}`
        : '尚未配置摄像头';

      return success('本地监控概览', msg, {
        updatedAt: nowMs,
        config: sanitizeConfigForView(cfg),
        selectedCamera: selectedCam ? sanitizeCameraForView(selectedCam) : null,
        online,
        onvifInfo,
        onvifTime,
        ptzStatus,
        presets,
        features,
        go2rtc,
        recorder: recorderStatus,
        privacyGuard: buildPrivacyGuardView(cfg, paths),
        personClassifier: buildPersonClassifierView(cfg, paths, overview),
        greeter: buildGreeterView(cfg, paths, secret, nowSec, nowMs),
        storageAlert: {
          config: cfg.storageAlert,
          health: storageHealth,
          state: storageAlertState,
        },
        storage: {
          storageDir: overview.storageDir,
          rawBytes: overview.rawBytes,
          savedBytes: overview.savedBytes,
          totalBytes: overview.totalBytes,
          maxBytes,
          estimatedDays,
          maxStorageGb: cfg.maxStorageGb,
          minFreeGb: cfg.minFreeGb,
          fsFreeBytes: overview.fsFreeBytes,
          fsTotalBytes: overview.fsTotalBytes,
          rawCount: overview.rawCount,
          savedCount: overview.savedCount,
          markedCount: overview.markedCount,
          markedBytes: overview.markedBytes,
          protectedBytes: overview.markedBytes + overview.savedBytes,
          personCount: overview.personCount,
          emptyCount: overview.emptyCount,
          unclassifiedCount: overview.unclassifiedCount,
          personBytes: overview.personBytes,
          emptyBytes: overview.emptyBytes,
          unclassifiedBytes: overview.unclassifiedBytes,
        },
        streamUrls,
        recordings: {
          dates: scan.dates,
          raw: signRecordingItems(scan.raw.slice(0, 60), secret, nowSec),
          saved: signRecordingItems(scan.saved.slice(0, 60), secret, nowSec),
        },
      });
    }

    if (action === 'person-classifier') {
      const op = String(args?.op ?? 'status').trim().toLowerCase();
      if (op === 'status') {
        const overview = getStorageOverview(cfg.storageDir, { nowMs });
        const pc = buildPersonClassifierView(cfg, paths, overview);
        return success(
          '本地人物分类器状态',
          `${pc.config.enabled ? '已启用' : '已关闭'} · 模型${pc.modelReady ? '已就绪' : '未下载'} · 有人 ${pc.personCount} 片 / 待分类 ${pc.unclassifiedCount} 片 / 已删无人 ${pc.deletedEmptyCount} 片`,
          { personClassifier: pc },
        );
      }
      if (op === 'config') {
        const updated = await withFileLock(paths.configPath, async () => {
          const current = loadCameraConfig(paths);
          current.personClassifier = normalizePersonClassifierConfig({
            ...current.personClassifier,
            ...(args?.enabled !== undefined ? { enabled: Boolean(args.enabled) } : {}),
            ...(args?.threshold !== undefined ? { threshold: Number(args.threshold) } : {}),
            ...(args?.deleteEmpty !== undefined ? { deleteEmpty: Boolean(args.deleteEmpty) } : {}),
            ...(args?.motionDiffThreshold !== undefined ? { motionDiffThreshold: Number(args.motionDiffThreshold) } : {}),
            ...(args?.liveSampleIntervalSec !== undefined ? { liveSampleIntervalSec: args.liveSampleIntervalSec } : {}),
            ...(args?.fallbackYoloIntervalSec !== undefined ? { fallbackYoloIntervalSec: args.fallbackYoloIntervalSec } : {}),
            ...(args?.backfillEnabled !== undefined ? { backfillEnabled: Boolean(args.backfillEnabled) } : {}),
            ...(args?.backfillSampleIntervalSec !== undefined ? { backfillSampleIntervalSec: args.backfillSampleIntervalSec } : {}),
          });
          writeConfig(paths.configPath, configToPersistable(current));
          return current;
        });
        const overview = getStorageOverview(updated.storageDir, { nowMs });
        const pc = buildPersonClassifierView(updated, paths, overview);
        return success(
          '人物分类策略已更新',
          `${pc.config.enabled ? '已启用' : '已关闭'}（阈值 ${pc.config.threshold}，无人片段${pc.config.deleteEmpty ? '自动删除' : '仅标记'}，历史补扫${pc.config.backfillEnabled ? '开启' : '关闭'}）`,
          { personClassifier: pc },
        );
      }
      if (op === 'download') {
        const dl = await ensurePersonDetectorModel(paths.pluginDataDir, {
          fetchFn,
          force: Boolean(args?.force),
        });
        const overview = getStorageOverview(cfg.storageDir, { nowMs });
        const pc = buildPersonClassifierView(cfg, paths, overview);
        return success(
          '本地人物模型已就绪',
          `${dl.downloaded ? '已下载' : '已校验'} YOLOv8n（${(dl.modelSizeBytes / (1024 * 1024)).toFixed(1)} MB）`,
          { ...dl, personClassifier: pc },
        );
      }
      if (op === 'test') {
        const targetCam = pickCamera(cfg, args);
        const quality = args?.quality === 'main' ? 'main' : 'sub';
        const { bytes } = await captureJpegBytes(targetCam, cfg, quality, fetchFn);
        const det = await runLocalPersonDetection(bytes, cfg.personClassifier, paths.pluginDataDir, {
          ...(typeof deps.detectPersonFn === 'function' ? { detectPersonFn: deps.detectPersonFn } : {}),
          ...(typeof deps.spawnFn === 'function' ? { spawnFn: deps.spawnFn } : {}),
        });
        const overview = getStorageOverview(cfg.storageDir, { nowMs });
        const pc = buildPersonClassifierView(cfg, paths, overview);
        const msg = det.hasPerson
          ? `检测到 ${det.personCount} 个人形目标（最高置信度 ${Math.round(det.maxScore * 100)}%，耗时 ${det.latencyMs}ms）`
          : `当前画面未检测到人物（最高候选得分 ${Math.round(det.maxRawScore * 100)}%，阈值 ${Math.round(cfg.personClassifier.threshold * 100)}%，耗时 ${det.latencyMs}ms）`;
        return success('本地人物检测测试完成', msg, {
          cameraId: targetCam.id,
          ...det,
          personClassifier: pc,
        });
      }
      if (op === 'scan-now') {
        const targetCam = pickCamera(cfg, args);
        const scan = scanCameraRecordings(cfg.storageDir, targetCam.id, { nowMs });
        const dryRun = Boolean(args?.dryRun);
        const requestedRel = typeof args?.relPath === 'string' ? args.relPath.trim() : '';
        let targets;
        if (requestedRel) {
          if (!RAW_REL_RE.test(requestedRel)) {
            return failure('参数无效', `非法录像路径: ${requestedRel}`);
          }
          const found = scan.raw.find(seg => seg.relPath === requestedRel);
          if (!found) {
            return failure('未找到分片', `未找到原片分片: ${requestedRel}`);
          }
          if (nowMs - found.mtimeMs <= 120_000) {
            return failure('分片仍在录制或宽限期内', `分片 ${requestedRel} 尚在 120s 安全宽限期内，暂不离线分类`);
          }
          targets = [found];
        } else {
          const limit = clampInt(args?.limit, 1, 5) ?? 1;
          targets = scan.raw
            .filter(seg => !shouldSkipAutoBackfillSegment(seg) && nowMs - seg.mtimeMs > 120_000)
            .sort((a, b) => a.mtimeMs - b.mtimeMs || a.relPath.localeCompare(b.relPath))
            .slice(0, limit);
        }

        const results = [];
        for (const seg of targets) {
          const cls = await classifyVideoSegment(seg.fullPath, cfg.personClassifier, paths.pluginDataDir, {
            ...(typeof deps.detectPersonFn === 'function' ? { detectPersonFn: deps.detectPersonFn } : {}),
            ...(typeof deps.probeDurationFn === 'function' ? { probeDurationFn: deps.probeDurationFn } : {}),
            ...(typeof deps.extractFrameFn === 'function' ? { extractFrameFn: deps.extractFrameFn } : {}),
            ...(typeof deps.computeLumaGridFn === 'function' ? { computeLumaGridFn: deps.computeLumaGridFn } : {}),
            ...(typeof deps.spawnFn === 'function' ? { spawnFn: deps.spawnFn } : {}),
            ...(Number.isFinite(deps.fallbackDurationSec) ? { fallbackDurationSec: Number(deps.fallbackDurationSec) } : {}),
          });
          let deleted = false;
          let freedBytes = 0;
          if (cls.label === 'person') {
            setSegmentLabel(cfg.storageDir, targetCam.id, seg.relPath, {
              label: 'person',
              maxScore: cls.maxScore,
              personCount: cls.personCount,
              classifiedAt: nowMs,
              source: `manual:${cls.reason}`,
            });
            recordPersonClassifierEvent(paths.pluginDataDir, {
              relPath: seg.relPath,
              cameraId: targetCam.id,
              label: 'person',
              maxScore: cls.maxScore,
              personCount: cls.personCount,
              deleted: false,
              source: `manual:${cls.reason}`,
              at: nowMs,
              latencyMs: cls.latencyMs,
            });
          } else if (cls.label === 'empty') {
            if (cfg.personClassifier.deleteEmpty && !dryRun && !isRecordingContext(cfg.storageDir, targetCam.id, seg.relPath)) {
              const del = deleteRawRecordingSegment(cfg.storageDir, targetCam.id, seg.relPath, { nowMs });
              deleted = del.deleted;
              freedBytes = del.freedBytes;
            } else {
              setSegmentLabel(cfg.storageDir, targetCam.id, seg.relPath, {
                label: 'empty',
                maxScore: cls.maxRawScore,
                personCount: 0,
                classifiedAt: nowMs,
                source: `manual:${cls.reason}`,
              });
            }
            recordPersonClassifierEvent(paths.pluginDataDir, {
              relPath: seg.relPath,
              cameraId: targetCam.id,
              label: 'empty',
              maxScore: cls.maxRawScore,
              personCount: 0,
              deleted,
              freedBytes,
              source: `manual:${cls.reason}`,
              at: nowMs,
              latencyMs: cls.latencyMs,
            });
          }
          results.push({
            relPath: seg.relPath,
            ...cls,
            deleted,
            freedBytes,
          });
        }

        const overview = getStorageOverview(cfg.storageDir, { nowMs });
        const pc = buildPersonClassifierView(cfg, paths, overview);
        const summary = results.length === 0
          ? '当前没有待补扫的已结束分片'
          : results.map(r => `${r.relPath}:${r.label}${r.deleted ? '(已删除)' : ''}`).join('，');
        return success('分片人物扫描完成', summary, {
          cameraId: targetCam.id,
          dryRun,
          results,
          personClassifier: pc,
        });
      }
      return failure('未知 person-classifier 操作', `不支持 op=${op}`);
    }

    const cam = pickCamera(cfg, args);

    if (action === 'snapshot') {
      const quality = args?.quality === 'sub' ? 'sub' : 'main';
      const stageFile = args?.stageFile !== false;
      const { bytes, source } = await captureJpegBytes(cam, cfg, quality, fetchFn);
      let staged = null;
      if (stageFile) {
        const fileName = `camera-${cam.id}-${compactTimestamp(new Date(nowMs))}.jpg`;
        staged = stageBinaryBuffer(paths.homeDir, env, fileName, bytes);
      }
      const secret = ensureStreamSecretSync(paths.pluginDataDir);
      return success(
        '抓拍完成',
        `已从 ${cam.name} 抓拍 ${quality === 'sub' ? '流畅' : '4K 高清'}画面（${Math.round(bytes.length / 1024)} KB）${staged ? `，已暂存 ${staged.fileName}` : ''}`,
        {
          cameraId: cam.id,
          quality,
          source,
          sizeBytes: bytes.length,
          snapshotUrl: signCameraMediaUrl(`/media/camera/snapshot/${cam.id}.jpg`, secret, `snapshot:${cam.id}`, nowSec),
          ...(staged ? { stagedFileName: staged.fileName, stagedFilePath: staged.filePath } : {}),
        },
      );
    }

    if (action === 'analyze') {
      const creds = resolveVisionCredentials(args, paths, deps);
      if (!creds) {
        return failure('视觉分析未配置', '未找到 Google / Gemini API 凭据，请在模型中心配置后重试。');
      }
      const prompt = String(
        args?.prompt || '请用中文简明描述当前监控画面中的主要场景、人物/宠物/物品状态及有无异常。',
      ).trim();
      const quality = args?.quality === 'sub' ? 'sub' : 'main';
      const stageFile = Boolean(args?.stageFile);

      const { bytes, source } = await captureJpegBytes(cam, cfg, quality, fetchFn);
      const visionBytes = await shrinkJpegForVisionIfNeeded(bytes);
      const guard = await evaluatePrivacyGuard(visionBytes, cfg.privacyGuard, paths.pluginDataDir, {
        ...deps,
        nowFn: () => nowMs,
      });
      if (guard.blocked) {
        const reasonDesc = guard.reason === 'model_missing'
          ? '本地 NudeNet 320n 模型尚未下载（Fail-Closed 已阻止外发）'
          : guard.reason === 'inference_error'
            ? '本地隐私推理异常（Fail-Closed 已阻止外发）'
            : `检测到敏感裸露画面（${guard.blockedDetections.map(d => d.label).join(', ') || 'sensitive'}）`;
        return success('本地隐私门禁已拦截', `${reasonDesc}，本次画面未上传云端`, {
          cameraId: cam.id,
          cameraName: cam.name,
          privacyBlocked: true,
          reason: guard.reason,
          blockedLabels: guard.blockedDetections.map(d => d.label),
          latencyMs: guard.latencyMs,
          privacyGuard: buildPrivacyGuardView(cfg, paths),
        });
      }

      let staged = null;
      if (stageFile) {
        const fileName = `camera-${cam.id}-${compactTimestamp(new Date(nowMs))}.jpg`;
        staged = stageBinaryBuffer(paths.homeDir, env, fileName, bytes);
      }
      const model = String(args?.model || cfg.visionModel || 'gemini-helium').trim();
      const result = await analyzeImageWithGemini({
        apiKey: creds.apiKey,
        baseUrl: creds.baseUrl,
        model,
        prompt,
        jpegBytes: visionBytes,
        fetchFn,
      });

      return success('AI 画面分析', result.text, {
        cameraId: cam.id,
        cameraName: cam.name,
        model: result.model,
        captureSource: source,
        analyzedAt: nowMs,
        analysis: result.text,
        privacyGuard: buildPrivacyGuardView(cfg, paths),
        ...(staged ? { stagedFileName: staged.fileName, stagedFilePath: staged.filePath } : {}),
      });
    }

    if (action === 'privacy-guard') {
      const op = String(args?.op ?? 'status').trim().toLowerCase();
      if (op === 'status') {
        const pg = buildPrivacyGuardView(cfg, paths);
        return success(
          '本地隐私门禁状态',
          `${pg.config.enabled ? '已启用' : '已关闭'} · 模型${pg.modelReady ? '已就绪' : '未下载'} · 已拦截 ${pg.blockCount} 次`,
          { privacyGuard: pg },
        );
      }
      if (op === 'config') {
        const updated = await withFileLock(paths.configPath, async () => {
          const current = loadCameraConfig(paths);
          current.privacyGuard = normalizePrivacyGuardConfig({
            ...current.privacyGuard,
            ...(args?.enabled !== undefined ? { enabled: Boolean(args.enabled) } : {}),
            ...(args?.threshold !== undefined ? { threshold: Number(args.threshold) } : {}),
            ...(args?.allowMaleShirtless !== undefined ? { allowMaleShirtless: Boolean(args.allowMaleShirtless) } : {}),
            ...(args?.failClosed !== undefined ? { failClosed: Boolean(args.failClosed) } : {}),
          });
          writeConfig(paths.configPath, configToPersistable(current));
          return current;
        });
        const pg = buildPrivacyGuardView(updated, paths);
        return success(
          '本地隐私门禁已更新',
          `${pg.config.enabled ? '已启用' : '已关闭'}（阈值 ${pg.config.threshold}，男士赤膊${pg.config.allowMaleShirtless ? '放行' : '拦截'}）`,
          { privacyGuard: pg },
        );
      }
      if (op === 'download') {
        const dl = await ensurePrivacyGuardModel(paths.pluginDataDir, {
          fetchFn,
          force: Boolean(args?.force),
        });
        const pg = buildPrivacyGuardView(cfg, paths);
        return success(
          '本地隐私模型已就绪',
          `${dl.downloaded ? '已下载' : '已校验'} NudeNet 320n（${(dl.modelSizeBytes / (1024 * 1024)).toFixed(1)} MB）`,
          { ...dl, privacyGuard: pg },
        );
      }
      if (op === 'test') {
        if (!cam) return failure('摄像头未配置', '请先配置摄像头后再测试本地隐私门禁。');
        const quality = args?.quality === 'sub' ? 'sub' : 'main';
        const { bytes } = await captureJpegBytes(cam, cfg, quality, fetchFn);
        const testBytes = await shrinkJpegForVisionIfNeeded(bytes);
        const guard = await evaluatePrivacyGuard(
          testBytes,
          { ...cfg.privacyGuard, enabled: true },
          paths.pluginDataDir,
          { ...deps, nowFn: () => nowMs },
        );
        const pg = buildPrivacyGuardView(cfg, paths);
        const msg = guard.blocked
          ? guard.reason === 'model_missing'
            ? '本地模型未下载（Fail-Closed 将阻止上传云端）'
            : `检测拦截：发现 ${guard.blockedDetections.map(d => `${d.label}(${Math.round(d.score * 100)}%)`).join('、')}（耗时 ${guard.latencyMs}ms）`
          : guard.allowedMaleShirtless
            ? `检测放行：识别到男士上身裸露，按策略允许（耗时 ${guard.latencyMs}ms）`
            : `检测通过：未见敏感裸露，允许正常识别（耗时 ${guard.latencyMs}ms）`;
        return success('本地隐私门禁测试完成', msg, {
          ...guard,
          privacyGuard: pg,
        });
      }
      return failure('未知 privacy-guard 操作', `不支持 op=${op}`);
    }

    if (action === 'ptz') {
      const direction = String(args?.direction ?? 'stop').trim().toLowerCase();
      if (!['left', 'right', 'up', 'down', 'stop'].includes(direction)) {
        return failure('云台参数无效', 'direction 必须是 left / right / up / down / stop 之一');
      }
      const res = await ptzContinuousMove(
        cam,
        {
          direction: /** @type {'left' | 'right' | 'up' | 'down' | 'stop'} */ (direction),
          speed: args?.speed !== undefined ? Number(args.speed) : undefined,
          durationMs: args?.durationMs !== undefined ? Number(args.durationMs) : undefined,
        },
        { fetchFn, timeoutMs: 5000 },
      );
      const status = await getPtzStatus(cam, 'profile_1', onvifOpts).catch(() => null);
      return success('云台控制完成', `${cam.name} 云台操作：${direction}`, { ...res, ptzStatus: status });
    }

    if (action === 'presets') {
      const requestedOp = args?.op ?? args?.action;
      const name = String(args?.name ?? '').trim();
      const presetToken = String(args?.presetToken ?? args?.token ?? '').trim();
      if (requestedOp == null && (name || presetToken)) {
        return failure('缺少预置位操作', '请明确传入 op=set（保存）或 op=goto（跳转）');
      }
      const op = String(requestedOp ?? 'list').trim().toLowerCase();
      if (op === 'list') {
        const presets = await listPresets(cam);
        return success('云台预置位', `共读取到 ${presets.length} 个预置位`, { presets });
      }
      if (op === 'goto') {
        let token = presetToken;
        if (!token) {
          if (!name) return failure('缺少预置位参数', '请传入 presetToken 或 name');
          const presets = await listPresets(cam);
          const matches = presets.filter(p => p.name === name);
          if (matches.length === 0) return failure('未找到预置位', `没有名为「${name}」的预置位`);
          if (matches.length > 1) {
            return failure('预置位名称重复', `有多个名为「${name}」的预置位，请改用 presetToken：${matches.map(p => p.token).join('、')}`);
          }
          token = matches[0].token;
        }
        await gotoPreset(cam, token, 'profile_1', onvifOpts);
        return success('已下发预置位跳转', `${cam.name} 正在转至预置位 ${token}`, { presetToken: token });
      }
      if (op === 'set' || op === 'save') {
        if (op === 'set' && !name) return failure('缺少预置位名称', '请传入 name');
        const presetName = name || `preset_${nowMs}`;
        return await withFileLock(presetNamesPath, async () => {
          const saved = await setPreset(cam, presetName, presetToken || undefined, 'profile_1', onvifOpts);
          if (!saved.presetToken) return failure('未确认预置位保存', '摄像头未返回预置位编号，请先查询列表确认结果');
          const presets = await getPresets(cam, 'profile_1', onvifOpts).catch(() => []);
          const devicePreset = presets.find(p => p.token === saved.presetToken);
          if (!devicePreset) {
            return failure('未确认预置位保存', `摄像头已受理，但未读回编号 ${saved.presetToken}；请先查询列表`, { saved });
          }
          const deviceName = devicePreset.name;
          const renamed = deviceName !== presetName;
          // Some firmware truncates the percent-encoded name to 32 bytes, possibly mid-escape.
          if (renamed && deviceName !== escapeXml(presetName)
              && !(deviceName.includes('%') && encodeURIComponent(presetName).startsWith(deviceName))) {
            return failure('未确认预置位名称', `编号 ${saved.presetToken} 读回名称「${deviceName}」，与请求不一致`, { saved, presets });
          }
          const previous = loadPresetNames(presetNamesPath);
          const names = previous.filter(n => n?.cameraId !== cam.id || n.token !== saved.presetToken);
          if (renamed) names.push({ cameraId: cam.id, token: saved.presetToken, deviceName, name: presetName });
          if (renamed || names.length !== previous.length) writeJsonAtomic(presetNamesPath, names);
          return success('预置位已保存', `已保存预置位 "${presetName}" (token=${saved.presetToken})`, {
            saved,
            presets: applyPresetNames(cam.id, presets, names),
          });
        });
      }
      return failure('未知预置位操作', `不支持 op=${op}，请使用 list / set / goto`);
    }

    if (action === 'recordings') {
      const secret = ensureStreamSecretSync(paths.pluginDataDir);
      const bucket = args?.bucket === 'saved' ? 'saved' : 'raw';
      const dateFilter = typeof args?.date === 'string' && DATE_DIR_RE.test(args.date) ? args.date : undefined;
      const personFilterRaw = String(args?.personFilter ?? 'all').trim().toLowerCase();
      const personFilter = personFilterRaw === 'person' || personFilterRaw === 'empty' || personFilterRaw === 'unknown'
        ? personFilterRaw
        : 'all';
      const latestDay = bucket === 'raw' && args?.latestDay === true && !dateFilter;
      const limit = clampInt(args?.limit, 1, dateFilter || latestDay ? 2000 : 500) ?? 100;
      const scan = scanCameraRecordings(cfg.storageDir, cam.id, { nowMs, dateFilter, personFilter });
      const list = bucket === 'saved' ? scan.saved
        : latestDay ? scan.raw.filter(seg => seg.date === scan.dates[0]) : scan.raw;
      return success(
        '录像原片列表',
        `${cam.name} ${bucket === 'saved' ? '锁定归档' : '循环原片'} 共 ${list.length} 个分片`,
        {
          cameraId: cam.id,
          bucket,
          personFilter,
          dates: scan.dates,
          rawBytes: scan.rawBytes,
          savedBytes: scan.savedBytes,
          personCount: scan.personCount,
          emptyCount: scan.emptyCount,
          unclassifiedCount: scan.unclassifiedCount,
          markedCount: scan.markedCount,
          personBytes: scan.personBytes,
          emptyBytes: scan.emptyBytes,
          unclassifiedBytes: scan.unclassifiedBytes,
          markedBytes: scan.markedBytes,
          items: signRecordingItems(list.slice(0, limit), secret, nowSec),
        },
      );
    }

    if (action === 'mark-raw') {
      const relPath = String(args?.relPath ?? '').trim();
      if (!RAW_REL_RE.test(relPath)) {
        return failure('录像路径无效', '请提供有效的录像分片路径（YYYY-MM-DD/HH-MM-SS.mp4）');
      }
      const res = await withFileLock(resolveSegmentLabelsPath(cfg.storageDir, cam.id), async () => {
        const nextMarked = args?.marked !== undefined
          ? Boolean(args.marked)
          : !Boolean(loadSegmentLabels(cfg.storageDir, cam.id).segments[relPath]?.marked);
        return setSegmentMarked(cfg.storageDir, cam.id, relPath, nextMarked, nowMs);
      });
      return success(
        res.marked ? '已标记保护' : '已取消标记',
        res.marked ? `片段 ${relPath} 已标记保护，禁止手动与自动清理` : `片段 ${relPath} 已取消保护标记`,
        { cameraId: cam.id, ...res },
      );
    }

    if (action === 'archive') {
      const relPath = String(args?.relPath ?? '').trim();
      const label = String(args?.label ?? '').trim();
      const archived = archiveRecording(cfg.storageDir, cam.id, relPath, label);
      return success('已锁定归档', `原片已永久保存到 saved/${archived.filename}`, archived);
    }

    if (action === 'prune-unmarked-day') {
      const dateStr = typeof args.date === 'string' ? args.date.trim() : '';
      if (args.cameraId !== cam.id || args.confirm !== true || !DATE_DIR_RE.test(dateStr)) {
        return failure('未清理录像', '请确认摄像头和日期后再执行清理');
      }
      const result = pruneUnmarkedDayRecordings(cfg.storageDir, cam.id, dateStr, { nowMs });
      if (result.deletedCount === 0) {
        const reasons = [];
        if (result.keptMarkedCount > 0) reasons.push(`已保留 ${result.keptMarkedCount} 个标记保护片段`);
        if (result.keptActiveCount > 0) reasons.push(`跳过 ${result.keptActiveCount} 个录制中或刚结束片段`);
        return success(
          '无可清理片段',
          reasons.length ? `${dateStr} 无可清理的未标记片段（${reasons.join('，')}）` : `${dateStr} 没有可清理的未标记片段`,
          { cameraId: cam.id, ...result },
        );
      }
      const notes = [];
      if (result.keptMarkedCount > 0) notes.push(`保留 ${result.keptMarkedCount} 个已标记保护片段`);
      if (result.keptActiveCount > 0) notes.push(`跳过 ${result.keptActiveCount} 个录制中或刚结束片段`);
      const suffix = notes.length ? `（${notes.join('，')}）` : '';
      return success(
        '已清理未标记片段',
        `已清理 ${dateStr} 共 ${result.deletedCount} 个未标记片段，释放 ${(result.freedBytes / 1024 ** 2).toFixed(1)} MB${suffix}`,
        { cameraId: cam.id, ...result },
      );
    }

    if (action === 'delete-raw') {
      if (args.cameraId !== cam.id || args.confirm !== true || typeof args.date !== 'string') {
        return failure('未删除录像', '请确认摄像头、日期和待删除文件');
      }
      const result = deleteConfirmedRecordings(cfg.storageDir, cam.id, args.date, args.files, nowMs);
      if (result.deletedCount !== result.requestedCount) {
        return failure('部分录像未删除', `已删除 ${result.deletedCount}/${result.requestedCount} 个片段，请刷新确认`, result);
      }
      return success('原片已删除', `已删除 ${result.deletedCount} 个片段，释放 ${(result.freedBytes / 1024 ** 2).toFixed(1)} MB`, result);
    }

    if (action === 'delete-saved') {
      const filename = String(args?.filename ?? args?.relPath ?? '').trim();
      const res = deleteSavedRecording(cfg.storageDir, cam.id, filename);
      return success('已删除归档', `已删除 saved/${res.filename}`, res);
    }

    if (action === 'clip') {
      const bucket = args?.bucket === 'saved' ? 'saved' : 'raw';
      const scan = scanCameraRecordings(cfg.storageDir, cam.id, { nowMs });
      let relPath = String(args?.relPath ?? '').trim();
      if (!relPath) {
        const list = bucket === 'saved' ? scan.saved : scan.raw;
        const finished = list.find(item => !item.recordingActive) ?? list[0];
        if (!finished) {
          return failure('暂无可用录像', `${cam.name} 当前在 ${bucket}/ 中没有可截取的原片文件`);
        }
        relPath = finished.relPath;
      }

      const startSec = args?.startSec !== undefined ? Number(args.startSec) : 0;
      const durationSec = args?.durationSec !== undefined ? Number(args.durationSec) : 30;
      const outboxDir = resolveAttachmentOutboxDir(paths.homeDir, env);
      ensurePrivateDir(outboxDir);
      const fileName = `camera-clip-${cam.id}-${compactTimestamp(new Date(nowMs))}.mp4`;
      const outputPath = join(outboxDir, fileName);

      const res = await extractClipFromRecording(cfg.storageDir, cam.id, {
        bucket,
        relPath,
        startSec,
        durationSec,
        outputPath,
        maxBytes: 15 * 1024 * 1024,
      });

      return success(
        '短片截取完成',
        `已从 ${relPath} 截取 ${durationSec}s 短片（${(res.sizeBytes / (1024 * 1024)).toFixed(2)} MB${res.transcoded ? '，已压缩适配发送' : '，无损原片截取'}），暂存为 ${fileName}`,
        {
          cameraId: cam.id,
          sourceRelPath: relPath,
          sizeBytes: res.sizeBytes,
          transcoded: res.transcoded,
          stagedFileName: fileName,
          stagedFilePath: outputPath,
        },
      );
    }

    if (action === 'ntp-sync') {
      const res = await syncCameraTime(cam, new Date(nowMs), onvifOpts);
      const statusFile = join(cfg.storageDir, '.recorder-status.json');
      if (existsSync(cfg.storageDir)) {
        const prev = readJsonSafe(statusFile, /** @type {Record<string, any>} */ ({}));
        writeJsonAtomic(statusFile, { ...prev, lastNtpSyncAt: nowMs });
      }
      return success('本地校时成功', `已使用主机本地时间同步 ${cam.name} (${cam.host}) 时钟（${res.timeZone}）`, res);
    }

    if (action === 'privacy') {
      const enabled = parseExplicitBooleanArg(args, ['enabled', 'privacy', 'mode', 'state']);
      if (enabled === undefined || enabled === null) {
        return failure(
          '缺少开关参数',
          '请明确传入 enabled: true（开启物理隐私遮蔽）或 enabled: false（关闭遮蔽并恢复画面）。',
        );
      }
      const features = await setPrivacyMask(cam, enabled, { fetchFn, timeoutMs: 5000 });
      return success(
        enabled ? '已开启隐私遮蔽' : '已恢复监控画面',
        `${cam.name} 物理隐私遮蔽已${features.privacy ? '开启（镜头已藏入机身）' : '关闭（镜头已恢复）'}`,
        { cameraId: cam.id, features },
      );
    }

    if (action === 'track') {
      const enabled = parseExplicitBooleanArg(args, ['enabled', 'autoTrack', 'track', 'mode', 'state']);
      if (enabled === undefined || enabled === null) {
        return failure(
          '缺少开关参数',
          '请明确传入 enabled: true（开启自动跟人）或 enabled: false（关闭自动跟人）。',
        );
      }
      const peopleOnly = args?.peopleOnly === undefined ? true : Boolean(args.peopleOnly);
      const features = await setAutoTrack(cam, { enabled, peopleOnly }, { fetchFn, timeoutMs: 5000 });
      return success(
        enabled ? '已开启自动跟人' : '已关闭自动跟人',
        `${cam.name} ${features.autoTrack ? `已开启自动追踪（${features.autoTrackPeopleOnly ? '仅追人形' : '全目标'}）` : '已关闭自动追踪'}`,
        { cameraId: cam.id, features },
      );
    }

    if (action === 'features') {
      const op = String(args?.op ?? 'get').trim().toLowerCase();
      if (op === 'get') {
        const features = await getDeviceFeatures(cam, { fetchFn, timeoutMs: 5000 });
        return success(
          '摄像头内置功能状态',
          `${cam.name}｜隐私遮蔽:${features.privacy ? '开' : '关'}｜自动跟人:${features.autoTrack ? '开' : '关'}｜WDR:${features.wideDynamic ? '开' : '关'}｜3D降噪:${features.noiseReduce3d ? '开' : '关'}｜畸变矫正:${features.ldc ? '开' : '关'}｜定时重启:${features.timingReboot?.enabled ? '开' : '关'}`,
          { cameraId: cam.id, features },
        );
      }
      if (op === 'set') {
        /** @type {Record<string, any>} */
        const patch = {};
        if (args?.privacy !== undefined) patch.privacy = Boolean(args.privacy);
        if (args?.autoTrack !== undefined) patch.autoTrack = Boolean(args.autoTrack);
        if (args?.autoTrackPeopleOnly !== undefined) patch.autoTrackPeopleOnly = Boolean(args.autoTrackPeopleOnly);
        if (args?.led !== undefined) patch.led = Boolean(args.led);
        if (args?.timingReboot !== undefined) patch.timingReboot = Boolean(args.timingReboot);
        if (args?.rebootDay !== undefined) patch.rebootDay = String(args.rebootDay);
        if (args?.rebootTime !== undefined) patch.rebootTime = String(args.rebootTime);
        if (args?.wideDynamic !== undefined) patch.wideDynamic = Boolean(args.wideDynamic);
        if (args?.noiseReduce3d !== undefined) patch.noiseReduce3d = Boolean(args.noiseReduce3d);
        if (args?.ldc !== undefined) patch.ldc = Boolean(args.ldc);

        const res = await setDeviceFeatures(cam, patch, { fetchFn, timeoutMs: 6000 });
        const errKeys = Object.keys(res.errors);
        const msg = errKeys.length > 0
          ? `已应用 ${res.applied.join(', ') || '0 项'}；部分受限：${errKeys.map(k => `${k}(${res.errors[k]})`).join('；')}`
          : `已更新 ${cam.name} 内置功能：${res.applied.join(', ') || '无变更'}`;
        return {
          ok: res.applied.length > 0 || errKeys.length === 0,
          notify: false,
          title: '内置功能更新',
          message: msg,
          data: { cameraId: cam.id, ...res },
        };
      }
      return failure('未知 features 操作', `不支持 op=${op}`);
    }

    if (action === 'greeter') {
      const secret = ensureStreamSecretSync(paths.pluginDataDir);
      const op = String(args?.op ?? 'status').trim().toLowerCase();
      const localFaceDeps = {
        ...(deps.spawnFn ? { spawnFn: deps.spawnFn } : {}),
        ...(deps.extractFacesFn ? { extractFacesFn: deps.extractFacesFn } : {}),
        ...(deps.localFaceRecognizeFn ? { localFaceRecognizeFn: deps.localFaceRecognizeFn } : {}),
      };

      if (op === 'status') {
        const view = buildGreeterView(cfg, paths, secret, nowSec, nowMs);
        const refTotal = view.people.reduce((sum, p) => sum + p.refs.length, 0);
        return success(
          '迎宾认人状态',
          `纯本地迎宾${view.config.enabled ? '已开启' : '已关闭'}｜人脸模型${view.faceModels.ready ? '已就绪' : '未下载'}｜已配置 ${view.people.length} 人，共 ${refTotal} 张参考照`,
          { greeter: view },
        );
      }

      if (op === 'download-models') {
        const dl = await ensureLocalFaceModels(paths.pluginDataDir, {
          fetchFn,
          force: Boolean(args?.force),
        });
        let indexedMsg = '';
        if (dl.ready) {
          try {
            const { profiles } = await loadOrBuildPersonEmbeddings(paths.pluginDataDir, cfg.greeter.people, localFaceDeps);
            const okRefs = profiles.reduce((s, p) => s + p.embeddings.length, 0);
            indexedMsg = `，已索引 ${okRefs} 张参考照人脸特征`;
          } catch {
            /* best-effort initial index */
          }
        }
        return success(
          '本地人脸模型已就绪',
          `${dl.downloaded ? '已下载' : '已校验'} ${LOCAL_FACE_MODEL_ID}（${(dl.totalSizeBytes / (1024 * 1024)).toFixed(1)} MB${indexedMsg}）`,
          {
            ...dl,
            greeter: buildGreeterView(cfg, paths, secret, nowSec, nowMs),
          },
        );
      }

      if (op === 'index-refs') {
        const info = getLocalFaceModelInfo(paths.pluginDataDir);
        if (!info.ready && typeof deps.extractFacesFn !== 'function') {
          return failure('本地人脸模型未下载', '请先下载本地人脸识别模型（SCRFD + ArcFace）后再建立参考照特征。');
        }
        const { profiles, refIndexStats } = await loadOrBuildPersonEmbeddings(paths.pluginDataDir, cfg.greeter.people, localFaceDeps);
        const okCount = profiles.reduce((s, p) => s + p.embeddings.length, 0);
        const totalRefs = Object.keys(refIndexStats).length;
        return success(
          '本地人脸特征已更新',
          `共索引 ${totalRefs} 张参考照，其中 ${okCount} 张提取到清晰人脸特征`,
          {
            refIndexStats,
            greeter: buildGreeterView(cfg, paths, secret, nowSec, nowMs),
          },
        );
      }

      if (op === 'config') {
        const updated = await withFileLock(paths.configPath, async () => {
          const current = loadCameraConfig(paths);
          const merged = normalizeGreeterConfig({
            ...current.greeter,
            ...(args?.enabled !== undefined ? { enabled: Boolean(args.enabled) } : {}),
            ...(args?.cameraId !== undefined ? { cameraId: String(args.cameraId) } : {}),
            ...(args?.quietStart !== undefined ? { quietStart: String(args.quietStart) } : {}),
            ...(args?.quietEnd !== undefined ? { quietEnd: String(args.quietEnd) } : {}),
            ...(args?.awayResetMinutes !== undefined ? { awayResetMinutes: args.awayResetMinutes } : {}),
            ...(args?.verifyCooldownSec !== undefined ? { verifyCooldownSec: args.verifyCooldownSec } : {}),
            ...(args?.minConfidence !== undefined ? { minConfidence: args.minConfidence } : {}),
            ...(args?.minSimilarity !== undefined ? { minSimilarity: args.minSimilarity } : {}),
            ...(args?.xiaoaiEnabled !== undefined ? { xiaoaiEnabled: Boolean(args.xiaoaiEnabled) } : {}),
            ...(args?.cs80Enabled !== undefined ? { cs80Enabled: Boolean(args.cs80Enabled) } : {}),
          });
          current.greeter = merged;
          writeConfig(paths.configPath, configToPersistable(current));
          return current;
        });
        return success('迎宾策略已保存', `纯本地迎宾${updated.greeter.enabled ? '已开启' : '已关闭'}（相似度阈值 ${updated.greeter.minSimilarity}）`, {
          greeter: buildGreeterView(updated, paths, secret, nowSec, nowMs),
        });
      }

      if (op === 'upsert-person') {
        const personPayload = /** @type {Record<string, any>} */ (
          args?.person && typeof args.person === 'object' ? args.person : args
        );
        const updated = await withFileLock(paths.configPath, async () => {
          const current = loadCameraConfig(paths);
          const targetId = String(personPayload?.id ?? '').trim().toLowerCase();
          const existing = current.greeter.people.find(p => p.id === targetId);
          const mergedPayload = {
            ...(existing ?? {}),
            ...personPayload,
            ...(personPayload.presenceHosts !== undefined
              ? { presenceHosts: normalizePresenceHosts(personPayload.presenceHosts) }
              : existing?.presenceHosts
                ? { presenceHosts: existing.presenceHosts }
                : {}),
          };
          const nextPerson = normalizeGreeterPerson(mergedPayload);
          const idx = current.greeter.people.findIndex(p => p.id === nextPerson.id);
          if (idx >= 0) current.greeter.people[idx] = nextPerson;
          else current.greeter.people.push(nextPerson);
          writeConfig(paths.configPath, configToPersistable(current));
          return current;
        });
        return success('人物档案已保存', `已更新人物「${String(personPayload.name || personPayload.id)}」`, {
          greeter: buildGreeterView(updated, paths, secret, nowSec, nowMs),
        });
      }

      if (op === 'scan-lan') {
        const neighbors = await scanLanNeighbors({
          activeSweep: true,
          ...(deps.execFileFn ? { execFileFn: deps.execFileFn } : {}),
          ...(deps.sweepSubnetFn ? { sweepSubnetFn: deps.sweepSubnetFn } : {}),
        });
        return success(
          '局域网设备列表',
          neighbors.length > 0
            ? `发现 ${neighbors.length} 台局域网活跃/缓存设备`
            : '当前未扫描到局域网邻居记录',
          {
            neighbors,
            greeter: buildGreeterView(cfg, paths, secret, nowSec, nowMs),
          },
        );
      }

      if (op === 'remove-person') {
        const personId = String(args?.personId ?? args?.id ?? '').trim().toLowerCase();
        const updated = await withFileLock(paths.configPath, async () => {
          const current = loadCameraConfig(paths);
          const before = current.greeter.people.length;
          current.greeter.people = current.greeter.people.filter(p => p.id !== personId);
          if (current.greeter.people.length === before) {
            throw new Error(`未找到人物档案: ${personId}`);
          }
          writeConfig(paths.configPath, configToPersistable(current));
          return current;
        });
        return success('人物档案已删除', `已移除人物 ${personId}`, {
          greeter: buildGreeterView(updated, paths, secret, nowSec, nowMs),
        });
      }

      if (op === 'enroll-current') {
        const personId = String(args?.personId ?? args?.id ?? '').trim().toLowerCase();
        const person = cfg.greeter.people.find(p => p.id === personId);
        if (!person) return failure('人物不存在', `未找到人物 ID "${personId}"`);
        const { bytes } = await captureJpegBytes(cam, cfg, 'main', fetchFn);
        const resized = await resizeJpegForRef(bytes, 1280);
        const savedRef = savePersonRef(paths.pluginDataDir, person.id, resized, 'cam');
        let faceHint = '';
        if (getLocalFaceModelInfo(paths.pluginDataDir).ready || typeof deps.extractFacesFn === 'function') {
          try {
            const { refIndexStats } = await loadOrBuildPersonEmbeddings(paths.pluginDataDir, cfg.greeter.people, localFaceDeps);
            const stat = refIndexStats[`${person.id}/${savedRef.filename}`];
            if (stat?.faceDetected) {
              faceHint = `（本地检测到清晰人脸 ${stat.faceWidth}×${stat.faceHeight}px）`;
            } else if (stat) {
              faceHint = '（提示：该图未检测到清晰人脸，建议面向镜头再补录 1 张正面照）';
            }
          } catch {
            /* best-effort face index check */
          }
        }
        return success('参考照录入成功', `已从当前画面为「${person.name}」保存参考照 ${savedRef.filename}${faceHint}`, {
          savedRef: { personId: savedRef.personId, filename: savedRef.filename, sizeBytes: savedRef.sizeBytes },
          greeter: buildGreeterView(cfg, paths, secret, nowSec, nowMs),
        });
      }

      if (op === 'delete-ref') {
        const personId = String(args?.personId ?? '').trim().toLowerCase();
        const filename = String(args?.filename ?? '').trim();
        deletePersonRef(paths.pluginDataDir, personId, filename);
        return success('已删除参考照', `已删除 ${personId}/${filename}`, {
          greeter: buildGreeterView(cfg, paths, secret, nowSec, nowMs),
        });
      }

      if (op === 'rearm') {
        const personId = String(args?.personId ?? '').trim().toLowerCase();
        const st = loadGreeterState(paths.pluginDataDir);
        if (personId) {
          const prev = st.people[personId];
          st.people[personId] = {
            lastSeenAt: 0,
            lastGreetedAt: 0,
            lastGreetedDate: '',
            armed: true,
            ...(prev?.presenceState ? { presenceState: prev.presenceState } : {}),
            ...(prev?.lastOnlineAt ? { lastOnlineAt: prev.lastOnlineAt } : {}),
            ...(prev?.offlineSinceAt ? { offlineSinceAt: prev.offlineSinceAt } : {}),
          };
        } else {
          st.lastMotionAt = 0;
          for (const p of cfg.greeter.people) {
            const prev = st.people[p.id];
            st.people[p.id] = {
              lastSeenAt: 0,
              lastGreetedAt: 0,
              lastGreetedDate: '',
              armed: true,
              ...(prev?.presenceState ? { presenceState: prev.presenceState } : {}),
              ...(prev?.lastOnlineAt ? { lastOnlineAt: prev.lastOnlineAt } : {}),
              ...(prev?.offlineSinceAt ? { offlineSinceAt: prev.offlineSinceAt } : {}),
            };
          }
        }
        saveGreeterState(paths.pluginDataDir, st);
        return success('已重置迎宾状态', personId ? `已重置 ${personId} 今日问候状态` : '已重置全部人物今日问候状态', {
          greeter: buildGreeterView(cfg, paths, secret, nowSec, nowMs),
        });
      }

      if (op === 'test') {
        const peopleWithRefs = cfg.greeter.people
          .filter(p => p.enabled && listPersonRefs(paths.pluginDataDir, p.id).length > 0)
          .map(p => ({ id: p.id, name: p.name, role: p.role, reason: 'manual_test' }));

        if (peopleWithRefs.length === 0) {
          return failure('尚无参考照', '请先为「老板」或「郭蛋蛋」录入至少一张参考照后再测试认人。');
        }

        const { bytes } = await captureJpegBytes(cam, cfg, 'main', fetchFn);
        const vision = await identifyPeopleLocally({
          currentJpeg: bytes,
          people: peopleWithRefs,
          pluginDataDir: paths.pluginDataDir,
          minSimilarity: cfg.greeter.minSimilarity,
          nowDate: new Date(nowMs),
          deps: localFaceDeps,
        });

        if (vision.modelsMissing) {
          return failure(
            '本地人脸模型未下载',
            '纯本地迎宾需要下载 SCRFD + ArcFace 离线模型（约 15.4 MB），画面绝不上传云端；请先点击「下载本地人脸模型」。',
            {
              modelsMissing: true,
              greeter: buildGreeterView(cfg, paths, secret, nowSec, nowMs),
            },
          );
        }

        let xiaoaiResult = null;
        let cs80Result = null;
        const dryRun = Boolean(args?.dryRun);
        if (vision.matched.length > 0 && vision.greeting && !dryRun) {
          [xiaoaiResult, cs80Result] = await Promise.all([
            cfg.greeter.xiaoaiEnabled
              ? speakViaXiaoai(vision.greeting, { homeDir: paths.homeDir, env })
              : Promise.resolve(null),
            cfg.greeter.cs80Enabled
              ? expressViaCs80(vision.greeting, { fetchFn })
              : Promise.resolve(null),
          ]);
        }

        const st = loadGreeterState(paths.pluginDataDir);
        const today = localDateKey(new Date(nowMs));
        st.lastCheckAt = nowMs;
        if (vision.matched.length > 0) {
          st.lastMotionAt = nowMs;
          for (const m of vision.matched) {
            const prev = st.people[m.id];
            st.people[m.id] = {
              lastSeenAt: nowMs,
              lastGreetedAt: dryRun ? (prev?.lastGreetedAt ?? 0) : nowMs,
              lastGreetedDate: dryRun ? (prev?.lastGreetedDate ?? '') : today,
              armed: dryRun ? (prev?.armed ?? true) : false,
              ...(prev?.presenceState ? { presenceState: prev.presenceState } : {}),
              ...(prev?.lastOnlineAt ? { lastOnlineAt: prev.lastOnlineAt } : {}),
              ...(prev?.offlineSinceAt ? { offlineSinceAt: prev.offlineSinceAt } : {}),
            };
          }
        }
        st.lastEvent = {
          at: nowMs,
          mode: 'test',
          localOnly: true,
          recognitionModel: vision.recognitionModel,
          greetingModel: vision.greetingModel,
          sceneTag: vision.sceneTag,
          faceCount: vision.faceCount,
          latencyMs: vision.latencyMs,
          scores: vision.scores,
          matched: vision.matched,
          greeting: vision.greeting,
          xiaoaiResult,
          cs80Result,
        };
        saveGreeterState(paths.pluginDataDir, st);

        const names = vision.matched
          .map(m => cfg.greeter.people.find(p => p.id === m.id)?.name || m.id)
          .join('、');
        const scoreSummary = Object.entries(vision.scores ?? {})
          .map(([id, score]) => {
            const pName = cfg.greeter.people.find(p => p.id === id)?.name || id;
            return `${pName} ${Math.round(Number(score) * 100)}%`;
          })
          .join('，');
        const msg = vision.matched.length > 0
          ? `纯本地认出：${names}｜${dryRun ? '试运行未播报' : '已播报'}：「${vision.greeting}」（${vision.latencyMs}ms，画面未出网）`
          : vision.faceCount > 0
            ? `纯本地检测到 ${vision.faceCount} 张人脸，未达阈值 ${Math.round(cfg.greeter.minSimilarity * 100)}%（${scoreSummary}）`
            : `纯本地未在当前画面中检测到清晰人脸（${vision.latencyMs}ms，画面未出网）`;

        return success('纯本地认人迎宾测试完成', msg, {
          ...vision,
          dryRun,
          xiaoaiResult,
          cs80Result,
          greeter: buildGreeterView(cfg, paths, secret, nowSec, nowMs),
        });
      }

      return failure('未知 greeter 操作', `不支持 op=${op}`);
    }

    return failure('未知动作', `camera 插件不支持动作: ${action}`);
  } catch (err) {
    return failure('操作失败', sanitizeCameraError(err, cfg.cameras));
  }
}

export const run = runAction;

export default { actions: ACTIONS, runAction, run };
