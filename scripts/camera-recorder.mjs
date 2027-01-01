#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, statfsSync, statSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { resolvePluginPaths, writeJsonAtomic } from '../plugins/_shared/config-store.mjs';
import {
  buildRtspUrl,
  loadCameraConfig,
  sanitizeCameraError,
} from '../plugins/camera/index.mjs';
import {
  armPeopleOnGlobalAbsence,
  computeEligiblePeople,
  computeGridDiff,
  computeLumaGridFromJpeg,
  expressViaCs80,
  isWithinQuietHours,
  listPersonRefs,
  loadGreeterState,
  localDateKey,
  normalizePresenceHosts,
  probePersonPresence,
  reconcilePersonPresence,
  saveGreeterState,
  scanLanNeighbors,
  speakViaXiaoai,
} from '../plugins/camera/greeter.mjs';
import {
  ensureLocalFaceModels,
  getLocalFaceModelInfo,
  identifyPeopleLocally,
} from '../plugins/camera/local-face.mjs';
import {
  createPullPointSubscription,
  pullMessages,
  syncCameraTime,
  unsubscribePullPoint,
} from '../plugins/camera/onvif.mjs';
import {
  createTimestampAnomalyWatchdog,
  deleteRawRecordingSegment,
  enforceDiskQuota,
  getStorageOverview,
  isRecordingContext,
  shouldPauseRecording,
  isTimestampAnomalyLine,
  pruneUnprotectedEmptySegments,
  scanCameraRecordings,
  setSegmentLabel,
} from '../plugins/camera/recordings.mjs';
import { getDeviceFeatures } from '../plugins/camera/slp.mjs';
import {
  classifyVideoSegment,
  ensurePersonDetectorModel,
  getPersonDetectorModelInfo,
  isTerminalUnknownBackfillReason,
  parseRawRelPathLocalMs,
  recordDeferredEmptyPrune,
  recordPersonClassifierEvent,
  runLocalPersonDetection,
  shouldSkipAutoBackfillSegment,
} from '../plugins/camera/person-classifier.mjs';

const BACKOFF_MS = [2000, 5000, 15000, 30000];
const NTP_INTERVAL_MS = 6 * 3600 * 1000;

/**
 * Format local YYYY-MM-DD matching ffmpeg -strftime 1 local clock.
 * @param {Date} d
 * @returns {string}
 */
function localDateStr(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Ensure today's and tomorrow's raw/YYYY-MM-DD directories exist before segment rollover.
 * @param {string} storageDir
 * @param {string} cameraId
 */
function ensureDateDirs(storageDir, cameraId) {
  const now = new Date();
  const tomorrow = new Date(now.getTime() + 24 * 3600 * 1000);
  for (const d of [now, tomorrow]) {
    mkdirSync(join(storageDir, cameraId, 'raw', localDateStr(d)), { recursive: true, mode: 0o750 });
  }
  mkdirSync(join(storageDir, cameraId, 'saved'), { recursive: true, mode: 0o750 });
}

/**
 * Check if local go2rtc RTSP port (127.0.0.1:8554) is accepting connections.
 * @returns {Promise<boolean>}
 */
function isLocalRtspHubUp(port = 8554) {
  return new Promise(resolve => {
    const sock = net.createConnection({ host: '127.0.0.1', port });
    sock.setTimeout(1000);
    sock.once('connect', () => {
      sock.destroy();
      resolve(true);
    });
    sock.once('timeout', () => {
      sock.destroy();
      resolve(false);
    });
    sock.once('error', () => {
      sock.destroy();
      resolve(false);
    });
  });
}

async function main() {
  const paths = resolvePluginPaths('camera', {});
  let cfg = loadCameraConfig(paths);
  let lastConfigMtimeMs = existsSync(paths.configPath) ? statSync(paths.configPath).mtimeMs : 0;
  let stopping = false;
  let storagePaused = false;
  let lastNtpSyncAt = 0;
  let lastQuotaCheckAt = 0;
  let lastEmptyPruneAt = 0;
  let lastCleanup = null;
  /** @type {{ pendingBackfillCount: number; scanningRelPath: string | null; lastClassifiedAt: number | null; lastScanError: string | null }} */
  const classifierStatus = {
    pendingBackfillCount: 0,
    scanningRelPath: null,
    lastClassifiedAt: null,
    lastScanError: null,
  };

  /** @type {Map<string, {
   *   cam: ReturnType<typeof loadCameraConfig>['cameras'][number];
   *   child: import('node:child_process').ChildProcess | null;
   *   startedAt: number | null;
   *   restartCount: number;
   *   backoffIdx: number;
   *   source: 'go2rtc' | 'direct';
   *   lastError: string | null;
   *   timer: NodeJS.Timeout | null;
   * }>} */
  const workers = new Map();

  function writeStatus() {
    try {
      mkdirSync(cfg.storageDir, { recursive: true, mode: 0o750 });
      const overview = getStorageOverview(cfg.storageDir);
      /** @type {Record<string, unknown>} */
      const camStates = {};
      for (const [id, w] of workers.entries()) {
        camStates[id] = {
          active: Boolean(w.child && !w.child.killed),
          pid: w.child?.pid ?? null,
          startedAt: w.startedAt,
          restartCount: w.restartCount,
          source: w.source,
          lastError: w.lastError,
        };
      }
      writeJsonAtomic(join(cfg.storageDir, '.recorder-status.json'), {
        running: !stopping,
        storagePaused,
        preserveRecordings: cfg.preserveRecordings,
        pid: process.pid,
        updatedAt: Date.now(),
        lastNtpSyncAt: lastNtpSyncAt || null,
        lastQuotaCheckAt: lastQuotaCheckAt || null,
        lastCleanup,
        totalBytes: overview.totalBytes,
        cameras: camStates,
        personClassifier: {
          enabled: Boolean(cfg.personClassifier?.enabled),
          modelReady: getPersonDetectorModelInfo(paths.pluginDataDir).modelReady,
          ...classifierStatus,
        },
      });
    } catch (err) {
      console.error('[camera-recorder] status write failed:', err);
    }
  }

  async function spawnWorker(id) {
    const w = workers.get(id);
    if (!w || stopping) return;
    if (w.timer) {
      clearTimeout(w.timer);
      w.timer = null;
    }

    ensureDateDirs(cfg.storageDir, w.cam.id);
    const hubUp = await isLocalRtspHubUp(8554);
    if (stopping || workers.get(id) !== w) return;

    const inputUrl = hubUp
      ? `rtsp://127.0.0.1:8554/${w.cam.id}_main`
      : buildRtspUrl(w.cam, 'main');
    w.source = hubUp ? 'go2rtc' : 'direct';

    const outPattern = join(cfg.storageDir, w.cam.id, 'raw', '%Y-%m-%d', '%H-%M-%S.mp4');
    const ffmpegArgs = [
      '-hide_banner',
      '-loglevel',
      'warning',
      '-rtsp_transport',
      'tcp',
      '-timeout',
      '15000000',
      '-i',
      inputUrl,
      '-map',
      '0:v:0',
      '-map',
      '0:a:0?',
      '-c',
      'copy',
      '-f',
      'segment',
      '-segment_time',
      String(cfg.segmentSeconds),
      '-segment_atclocktime',
      '1',
      '-segment_format',
      'mp4',
      '-segment_format_options',
      'movflags=+frag_keyframe+empty_moov+default_base_moof',
      '-reset_timestamps',
      '1',
      '-strftime',
      '1',
      outPattern,
    ];

    const startedAt = Date.now();
    const stderrLines = [];
    const dtsWatchdog = createTimestampAnomalyWatchdog();
    let dtsRestartRequested = false;
    /** @type {NodeJS.Timeout | null} */
    let forceKillTimer = null;
    const child = spawn('ffmpeg', ffmpegArgs, { stdio: ['ignore', 'ignore', 'pipe'] });
    w.child = child;
    w.startedAt = startedAt;
    w.lastError = null;
    console.log(`[camera-recorder] started ${w.cam.id} via ${w.source} (pid=${child.pid})`);
    writeStatus();

    child.stderr.on('data', chunk => {
      const text = chunk.toString('utf8').trim();
      if (!text) return;
      for (const line of text.split(/\r?\n/)) {
        const clean = sanitizeCameraError(line, cfg.cameras);
        const anomaly = dtsWatchdog.recordLine(clean);
        if (anomaly.triggered && !dtsRestartRequested && !stopping) {
          dtsRestartRequested = true;
          w.lastError = 'timestamp discontinuity detected, restarting recorder';
          console.warn(
            `[camera-recorder:${w.cam.id}] timestamp discontinuity detected (${anomaly.count}x/10s, sample="${anomaly.sample}"), restarting ffmpeg to protect segment durations`,
          );
          try {
            child.kill('SIGINT');
          } catch {
            /* ignore */
          }
          forceKillTimer = setTimeout(() => {
            if (w.child === child && !child.killed) {
              try {
                child.kill('SIGKILL');
              } catch {
                /* ignore */
              }
            }
          }, 3000);
          forceKillTimer.unref?.();
        }
        if (
          dtsRestartRequested &&
          (isTimestampAnomalyLine(clean) || /pts has no value/i.test(clean) || /changing to \d+/i.test(clean))
        ) {
          continue;
        }
        stderrLines.push(clean);
        if (stderrLines.length > 6) stderrLines.shift();
        console.warn(`[camera-recorder:${w.cam.id}] ${clean}`);
      }
    });

    child.once('exit', (code, signal) => {
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
        forceKillTimer = null;
      }
      if (w.child === child) {
        w.child = null;
        w.startedAt = null;
      }
      if (stopping || workers.get(id) !== w) {
        writeStatus();
        return;
      }
      const aliveMs = Date.now() - startedAt;
      if (aliveMs > 60_000 || (dtsRestartRequested && aliveMs > 15_000)) {
        w.backoffIdx = 0;
      } else {
        w.backoffIdx = Math.min(BACKOFF_MS.length - 1, w.backoffIdx + 1);
      }
      w.restartCount += 1;
      if (!dtsRestartRequested) {
        w.lastError = stderrLines.at(-1) || `exited (code=${code}, signal=${signal})`;
      }
      const waitMs = BACKOFF_MS[w.backoffIdx];
      console.warn(`[camera-recorder] ${w.cam.id} exited after ${Math.round(aliveMs / 1000)}s, retrying in ${waitMs}ms`);
      writeStatus();
      w.timer = setTimeout(() => {
        spawnWorker(id).catch(err => console.error('[camera-recorder] respawn err:', err));
      }, waitMs);
    });
  }

  function reconcileWorkers() {
    let freeBytes = null;
    if (cfg.preserveRecordings) {
      try {
        const fs = statfsSync(cfg.storageDir);
        freeBytes = fs.bavail * fs.bsize;
      } catch {
        // Fail closed if the recording volume cannot be checked.
      }
    }
    const pause = cfg.preserveRecordings && shouldPauseRecording(freeBytes, cfg.minFreeGb, storagePaused);
    if (pause !== storagePaused) {
      console.warn(pause ? '[camera-recorder] low space: recording paused, files preserved'
        : '[camera-recorder] space available: recording resumed');
      storagePaused = pause;
    }
    const desired = new Map(
      cfg.cameras.filter(c => !storagePaused && c.enabled && c.record).map(c => [c.id, c]),
    );

    for (const [id, w] of workers.entries()) {
      const nextCam = desired.get(id);
      if (!nextCam) {
        if (w.timer) clearTimeout(w.timer);
        if (w.child) w.child.kill('SIGINT');
        workers.delete(id);
      } else {
        const changed =
          w.cam.host !== nextCam.host ||
          w.cam.rtspPort !== nextCam.rtspPort ||
          w.cam.mainPath !== nextCam.mainPath ||
          w.cam.username !== nextCam.username ||
          w.cam.password !== nextCam.password;
        w.cam = nextCam;
        if (changed && w.child) {
          w.child.kill('SIGINT');
        }
      }
    }

    for (const [id, cam] of desired.entries()) {
      if (!workers.has(id)) {
        workers.set(id, {
          cam,
          child: null,
          startedAt: null,
          restartCount: 0,
          backoffIdx: 0,
          source: 'go2rtc',
          lastError: null,
          timer: null,
        });
        spawnWorker(id).catch(err => console.error('[camera-recorder] spawn err:', err));
      }
    }
  }

  async function syncAllCameraClocks() {
    for (const cam of cfg.cameras) {
      if (!cam.enabled) continue;
      try {
        await syncCameraTime(cam, new Date(), { timeoutMs: 5000 });
        lastNtpSyncAt = Date.now();
        console.log(`[camera-recorder] synced ONVIF time for ${cam.id}`);
      } catch (err) {
        console.warn(`[camera-recorder] ONVIF time sync failed for ${cam.id}: ${sanitizeCameraError(err, cfg.cameras)}`);
      }
    }
  }

  async function shutdown(signal) {
    if (stopping) return;
    stopping = true;
    console.log(`[camera-recorder] received ${signal}, finalizing segments...`);
    const waitPromises = [];
    for (const w of workers.values()) {
      if (w.timer) clearTimeout(w.timer);
      if (w.child && !w.child.killed) {
        const child = w.child;
        waitPromises.push(
          new Promise(resolve => {
            const killTimer = setTimeout(() => {
              try {
                child.kill('SIGKILL');
              } catch {
                /* ignore */
              }
              resolve();
            }, 5000);
            child.once('exit', () => {
              clearTimeout(killTimer);
              resolve();
            });
            try {
              child.kill('SIGINT');
            } catch {
              clearTimeout(killTimer);
              resolve();
            }
          }),
        );
      }
    }
    await Promise.all(waitPromises);
    writeStatus();
    process.exit(0);
  }

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  function pruneAllUnprotectedEmptySegments(nowMs = Date.now()) {
    if (!cfg.personClassifier?.enabled || !cfg.personClassifier?.deleteEmpty) {
      return { deletedCount: 0, freedBytes: 0 };
    }
    let totalDeleted = 0;
    let totalFreed = 0;
    for (const cam of cfg.cameras) {
      if (!cam.enabled) continue;
      try {
        const res = pruneUnprotectedEmptySegments(cfg.storageDir, cam.id, { nowMs });
        totalDeleted += res.deletedCount;
        totalFreed += res.freedBytes;
      } catch (err) {
        console.warn(`[camera-classifier:${cam.id}] empty prune failed: ${sanitizeCameraError(err, cfg.cameras)}`);
      }
    }
    if (totalDeleted > 0) {
      recordDeferredEmptyPrune(paths.pluginDataDir, totalDeleted, totalFreed, nowMs);
      console.log(
        `[camera-classifier] pruned ${totalDeleted} unprotected empty segments, freed ${(totalFreed / (1024 * 1024)).toFixed(1)} MB`,
      );
    }
    return { deletedCount: totalDeleted, freedBytes: totalFreed };
  }

  function enforceStorageSpace(nowMs = Date.now()) {
    const cleanup = enforceDiskQuota(cfg.storageDir, {
      preserveRecordings: cfg.preserveRecordings,
      maxStorageGb: cfg.maxStorageGb,
      minFreeGb: cfg.preserveRecordings ? cfg.minFreeGb + 1.5 : cfg.minFreeGb,
      nowMs,
    });
    if (cleanup.deletedCount > 0) {
      lastCleanup = { at: nowMs, ...cleanup };
      console.log(
        `[camera-recorder] quota cleanup removed ${cleanup.deletedCount} segments, freed ${(cleanup.freedBytes / (1024 ** 3)).toFixed(2)} GB`,
      );
    }
    return cleanup;
  }

  mkdirSync(cfg.storageDir, { recursive: true, mode: 0o750 });
  pruneAllUnprotectedEmptySegments();
  enforceStorageSpace();
  reconcileWorkers();
  await syncAllCameraClocks();
  writeStatus();

  // Shared ONNX CPU serialization lock & download backoff for N3450 (used by local face greeter + YOLO classifier)
  const MODEL_RETRY_BACKOFF_MS = [60_000, 300_000, 900_000];
  let yoloMutex = Promise.resolve();

  /**
   * Serialize local ONNX CPU inference so live checks, local face greeter, and offline backfill never contend on N3450.
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  function withYoloLock(fn) {
    const run = yoloMutex.then(fn, fn);
    yoloMutex = run.then(() => undefined, () => undefined);
    return run;
  }

  // Background multi-person local-only face greeter watcher (ONVIF PullPoint + lightweight luma diff)
  // NEVER transmits any camera frame or reference photo outside 196 LAN.
  let greeterBusy = false;
  let lastMotionPersistAt = 0;
  /** @type {Buffer | null} */
  let prevLumaGrid = null;
  let faceModelDownloadPromise = null;
  let faceModelBackoffIdx = 0;
  let nextFaceModelDownloadAt = 0;

  async function ensureFaceModelsBackground() {
    if (stopping || !cfg.greeter?.enabled) return false;
    if (getLocalFaceModelInfo(paths.pluginDataDir).ready) return true;
    const now = Date.now();
    if (now < nextFaceModelDownloadAt) return false;
    if (!faceModelDownloadPromise) {
      faceModelDownloadPromise = ensureLocalFaceModels(paths.pluginDataDir)
        .then(res => {
          faceModelBackoffIdx = 0;
          nextFaceModelDownloadAt = 0;
          console.log(
            `[camera-greeter] local face models ready (${(res.totalSizeBytes / (1024 * 1024)).toFixed(1)} MB${res.downloaded ? `, downloaded ${res.downloadedFiles.join(', ')}` : ''})`,
          );
          return res.ready;
        })
        .catch(err => {
          const waitMs = MODEL_RETRY_BACKOFF_MS[Math.min(faceModelBackoffIdx, MODEL_RETRY_BACKOFF_MS.length - 1)];
          faceModelBackoffIdx += 1;
          nextFaceModelDownloadAt = Date.now() + waitMs;
          console.warn(
            `[camera-greeter] local face model download failed, retrying in ${Math.round(waitMs / 1000)}s: ${sanitizeCameraError(err, cfg.cameras)}`,
          );
          return false;
        })
        .finally(() => {
          faceModelDownloadPromise = null;
        });
    }
    return await faceModelDownloadPromise;
  }

  function pickGreeterCamera() {
    const reqId = cfg.greeter?.cameraId || cfg.defaultCameraId;
    return (reqId ? cfg.cameras.find(c => c.id === reqId && c.enabled) : undefined)
      ?? cfg.cameras.find(c => c.enabled);
  }

  function collectGreeterRefs() {
    /** @type {Record<string, number>} */
    const refCounts = {};
    /** @type {Array<{ id: string; name: string; role: string }>} */
    const peopleWithRefs = [];
    for (const p of cfg.greeter?.people ?? []) {
      if (!p.enabled) continue;
      let count = 0;
      try {
        count = listPersonRefs(paths.pluginDataDir, p.id).length;
      } catch {
        count = 0;
      }
      refCounts[p.id] = count;
      if (count > 0) {
        peopleWithRefs.push({ id: p.id, name: p.name, role: p.role });
      }
    }
    return { refCounts, peopleWithRefs };
  }

  async function handleGreeterTrigger(source) {
    if (stopping || greeterBusy || !cfg.greeter?.enabled) return;
    const cam = pickGreeterCamera();
    if (!cam) return;

    const { refCounts, peopleWithRefs } = collectGreeterRefs();
    if (peopleWithRefs.length === 0) return;

    greeterBusy = true;
    try {
      const nowMs = Date.now();
      const nowDate = new Date(nowMs);
      const state = loadGreeterState(paths.pluginDataDir);
      const quiet = isWithinQuietHours(nowDate, cfg.greeter.quietStart, cfg.greeter.quietEnd);
      if (!quiet) {
        armPeopleOnGlobalAbsence(cfg.greeter, state, nowMs);
      }
      const eligible = computeEligiblePeople(cfg.greeter, state, refCounts, nowDate);
      state.lastMotionAt = nowMs;

      const cooldownMs = Math.max(15, Number(cfg.greeter.verifyCooldownSec ?? 120)) * 1000;
      const inCooldown = state.lastCheckAt > 0 && nowMs - state.lastCheckAt < cooldownMs;

      if (quiet || inCooldown || eligible.length === 0) {
        if (nowMs - lastMotionPersistAt >= 30_000) {
          lastMotionPersistAt = nowMs;
          saveGreeterState(paths.pluginDataDir, state);
        }
        return;
      }

      const faceModelsReady = await ensureFaceModelsBackground();
      if (!faceModelsReady) {
        return;
      }

      const features = await getDeviceFeatures(cam, { timeoutMs: 2500 }).catch(() => null);
      if (features?.privacy === true) {
        return;
      }

      const frameRes = await fetch(
        `${cfg.go2rtcUrl}/api/frame.jpeg?src=${encodeURIComponent(`${cam.id}_main`)}`,
        { signal: AbortSignal.timeout(6000) },
      );
      if (!frameRes.ok) return;
      const rawJpeg = Buffer.from(await frameRes.arrayBuffer());
      if (rawJpeg.length < 512) return;

      const eligibleMap = new Map(eligible.map(e => [e.id, e]));
      const candidates = peopleWithRefs
        .filter(p => eligibleMap.has(p.id))
        .map(p => ({ ...p, reason: eligibleMap.get(p.id)?.reason || 'armed' }));
      if (candidates.length === 0) return;

      const vision = await withYoloLock(() =>
        identifyPeopleLocally({
          currentJpeg: rawJpeg,
          people: candidates,
          pluginDataDir: paths.pluginDataDir,
          minSimilarity: cfg.greeter.minSimilarity,
          nowDate,
        }),
      );
      if (vision.modelsMissing) {
        return;
      }

      state.lastCheckAt = nowMs;
      if (vision.matched.length > 0 && vision.greeting) {
        const today = localDateKey(nowDate);
        for (const m of vision.matched) {
          const prev = state.people[m.id];
          state.people[m.id] = {
            lastSeenAt: nowMs,
            lastGreetedAt: nowMs,
            lastGreetedDate: today,
            armed: false,
            ...(prev?.presenceState ? { presenceState: prev.presenceState } : {}),
            ...(prev?.lastOnlineAt ? { lastOnlineAt: prev.lastOnlineAt } : {}),
            ...(prev?.offlineSinceAt ? { offlineSinceAt: prev.offlineSinceAt } : {}),
          };
        }
        const [xiaoaiResult, cs80Result] = await Promise.all([
          cfg.greeter.xiaoaiEnabled
            ? speakViaXiaoai(vision.greeting, { homeDir: paths.homeDir })
            : Promise.resolve(null),
          cfg.greeter.cs80Enabled
            ? expressViaCs80(vision.greeting)
            : Promise.resolve(null),
        ]);
        state.lastEvent = {
          at: nowMs,
          mode: 'auto',
          trigger: source,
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
        console.log(`[camera-greeter] (${source}, local ${vision.latencyMs}ms) greeted: ${vision.greeting}`);
      }
      lastMotionPersistAt = nowMs;
      saveGreeterState(paths.pluginDataDir, state);
    } catch (err) {
      console.warn(`[camera-greeter] trigger error (${source}):`, sanitizeCameraError(err, cfg.cameras));
    } finally {
      greeterBusy = false;
    }
  }

  // Loop A: ONVIF PullPoint event listener (zero CPU idle wait)
  void (async () => {
    let activePullUrl = '';
    let activeCamHost = '';
    while (!stopping) {
      const cam = pickGreeterCamera();
      const { peopleWithRefs } = collectGreeterRefs();
      if (!cfg.greeter?.enabled || !cam || peopleWithRefs.length === 0) {
        if (activePullUrl) {
          await unsubscribePullPoint(cam ?? { host: activeCamHost }, activePullUrl).catch(() => {});
          activePullUrl = '';
        }
        await new Promise(r => setTimeout(r, 10_000));
        continue;
      }
      try {
        if (!activePullUrl || activeCamHost !== cam.host) {
          activePullUrl = await createPullPointSubscription(cam, { terminationTime: 'PT120S', timeoutMs: 5000 });
          activeCamHost = cam.host;
        }
        const events = await pullMessages(cam, activePullUrl, { timeoutSec: 8, limit: 10 });
        if (events.hasActivity) {
          markLiveOnvifMotionHint(cam.id);
          await handleGreeterTrigger('onvif');
        }
      } catch {
        activePullUrl = '';
        await new Promise(r => setTimeout(r, 5000));
      }
    }
  })();

  // Loop B: 8s lightweight luma-diff fallback via local go2rtc sub stream
  const lumaTimer = setInterval(() => {
    if (stopping || greeterBusy || !cfg.greeter?.enabled) return;
    const cam = pickGreeterCamera();
    if (!cam) return;
    const { peopleWithRefs } = collectGreeterRefs();
    if (peopleWithRefs.length === 0) {
      prevLumaGrid = null;
      return;
    }
    void (async () => {
      try {
        const res = await fetch(
          `${cfg.go2rtcUrl}/api/frame.jpeg?src=${encodeURIComponent(`${cam.id}_sub`)}`,
          { signal: AbortSignal.timeout(4000) },
        );
        if (!res.ok) return;
        const buf = Buffer.from(await res.arrayBuffer());
        const grid = await computeLumaGridFromJpeg(buf);
        if (!grid) return;
        const diff = prevLumaGrid ? computeGridDiff(prevLumaGrid, grid) : 0;
        prevLumaGrid = grid;
        if (diff >= 6.5) {
          await handleGreeterTrigger('luma');
        }
      } catch {
        /* ignore transient hub grab errors */
      }
    })();
  }, 8_000);
  lumaTimer.unref?.();

  // Loop C: periodic LAN presence probe for per-person phone away/return re-arm
  let presenceBusy = false;
  async function runPresenceProbe() {
    if (stopping || presenceBusy || greeterBusy || !cfg.greeter?.enabled) return;
    const trackedPeople = (cfg.greeter.people ?? []).filter(
      p => p.enabled && normalizePresenceHosts(p.presenceHosts).length > 0,
    );
    if (trackedPeople.length === 0) return;

    presenceBusy = true;
    try {
      const neighbors = await scanLanNeighbors();
      /** @type {Record<string, boolean>} */
      const onlineByPersonId = {};
      for (const person of trackedPeople) {
        const probe = await probePersonPresence(person.presenceHosts ?? [], neighbors);
        onlineByPersonId[person.id] = probe.online;
      }
      if (greeterBusy) return;
      const state = loadGreeterState(paths.pluginDataDir);
      const { changed, rearmedIds } = reconcilePersonPresence(cfg.greeter, state, onlineByPersonId, Date.now());
      if (changed) {
        saveGreeterState(paths.pluginDataDir, state);
      }
      if (rearmedIds.length > 0) {
        console.log(`[camera-greeter] presence re-armed: ${rearmedIds.join(', ')}`);
      }
    } catch (err) {
      console.warn('[camera-greeter] presence probe error:', sanitizeCameraError(err, cfg.cameras));
    } finally {
      presenceBusy = false;
    }
  }
  const presenceTimer = setInterval(() => {
    void runPresenceProbe();
  }, 45_000);
  presenceTimer.unref?.();

  // Loop D & E: Local YOLOv8n person detection (live motion-gated + offline high-recall backfill)
  const LIVE_CHECK_RETENTION_MS = 45 * 60_000;
  const BACKFILL_COOLDOWN_MS = 10 * 60_000;
  const BACKFILL_TERMINAL_UNKNOWN_MAX_ATTEMPTS = 2;
  let modelDownloadPromise = null;
  let modelDownloadBackoffIdx = 0;
  let nextModelDownloadAt = 0;
  /** @type {Map<string, number>} */
  const backfillCooldownUntil = new Map();
  /** @type {Map<string, number>} */
  const backfillUnknownAttempts = new Map();

  /** @type {Map<string, {
   *   prevLumaGrid: Buffer | null;
   *   lastYoloAt: number;
   *   lastPersonLogAt: number;
   *   onvifMotionHint: boolean;
   *   checks: Array<{ at: number; hasPerson: boolean; score: number; count: number; ok: boolean }>;
   *   skippedHighMotionAt: number[];
   * }>} */
  const liveObservers = new Map();

  /** @param {string} camId */
  function getOrCreateLiveObserver(camId) {
    let obs = liveObservers.get(camId);
    if (!obs) {
      obs = {
        prevLumaGrid: null,
        lastYoloAt: 0,
        lastPersonLogAt: 0,
        onvifMotionHint: false,
        checks: [],
        skippedHighMotionAt: [],
      };
      liveObservers.set(camId, obs);
    }
    return obs;
  }

  /** @param {string} camId */
  function markLiveOnvifMotionHint(camId) {
    getOrCreateLiveObserver(camId).onvifMotionHint = true;
  }

  async function ensurePersonModelBackground() {
    if (stopping || !cfg.personClassifier?.enabled) return false;
    if (getPersonDetectorModelInfo(paths.pluginDataDir).modelReady) return true;
    const now = Date.now();
    if (now < nextModelDownloadAt) return false;
    if (!modelDownloadPromise) {
      modelDownloadPromise = ensurePersonDetectorModel(paths.pluginDataDir)
        .then(res => {
          modelDownloadBackoffIdx = 0;
          nextModelDownloadAt = 0;
          classifierStatus.lastScanError = null;
          console.log(
            `[camera-classifier] YOLOv8n model ready (${(res.modelSizeBytes / (1024 * 1024)).toFixed(1)} MB${res.downloaded ? `, downloaded from ${res.sourceUrl}` : ''})`,
          );
          return true;
        })
        .catch(err => {
          const waitMs = MODEL_RETRY_BACKOFF_MS[Math.min(modelDownloadBackoffIdx, MODEL_RETRY_BACKOFF_MS.length - 1)];
          modelDownloadBackoffIdx += 1;
          nextModelDownloadAt = Date.now() + waitMs;
          classifierStatus.lastScanError = sanitizeCameraError(err, cfg.cameras);
          console.warn(`[camera-classifier] model download failed, retrying in ${Math.round(waitMs / 1000)}s: ${classifierStatus.lastScanError}`);
          return false;
        })
        .finally(() => {
          modelDownloadPromise = null;
        });
    }
    return await modelDownloadPromise;
  }

  /**
   * Evaluate live YOLO observations over [segStartMs, segEndMs] with strict empty gating.
   * @param {ReturnType<typeof getOrCreateLiveObserver> | undefined} obs
   * @param {number | null} segStartMs
   * @param {number} segEndMs
   */
  function evaluateLiveSegmentWindow(obs, segStartMs, segEndMs) {
    if (!obs || !segStartMs || segEndMs <= segStartMs + 30_000) {
      return { decision: /** @type {const} */ ('inconclusive'), maxScore: 0, personCount: 0 };
    }
    const winStart = segStartMs - 5_000;
    const winEnd = segEndMs + 5_000;
    const windowChecks = obs.checks.filter(c => c.at >= winStart && c.at <= winEnd);
    const personHits = windowChecks.filter(c => c.ok && c.hasPerson);
    if (personHits.length > 0) {
      let maxScore = 0;
      let personCount = 1;
      for (const h of personHits) {
        if (h.score > maxScore) maxScore = h.score;
        if (h.count > personCount) personCount = h.count;
      }
      return { decision: /** @type {const} */ ('person'), maxScore, personCount };
    }

    // Strict anti-false-delete gate before trusting live observations to declare a segment empty
    const hasFailedCheck = windowChecks.some(c => !c.ok);
    const hasSkippedMotion = obs.skippedHighMotionAt.some(at => at >= winStart && at <= winEnd);
    if (hasFailedCheck || hasSkippedMotion) {
      return { decision: /** @type {const} */ ('inconclusive'), maxScore: 0, personCount: 0 };
    }

    const durationMs = segEndMs - segStartMs;
    const minChecks = Math.max(10, Math.floor(durationMs / 60_000));
    if (windowChecks.length < minChecks) {
      return { decision: /** @type {const} */ ('inconclusive'), maxScore: 0, personCount: 0 };
    }

    const firstAt = windowChecks[0].at;
    const lastAt = windowChecks[windowChecks.length - 1].at;
    if (firstAt > segStartMs + 60_000 || lastAt < segEndMs - 60_000) {
      return { decision: /** @type {const} */ ('inconclusive'), maxScore: 0, personCount: 0 };
    }

    let maxGap = 0;
    let maxRawScore = 0;
    for (let i = 0; i < windowChecks.length; i += 1) {
      if (windowChecks[i].score > maxRawScore) maxRawScore = windowChecks[i].score;
      if (i > 0) {
        const gap = windowChecks[i].at - windowChecks[i - 1].at;
        if (gap > maxGap) maxGap = gap;
      }
    }
    if (maxGap > 75_000) {
      return { decision: /** @type {const} */ ('inconclusive'), maxScore: maxRawScore, personCount: 0 };
    }

    return { decision: /** @type {const} */ ('empty'), maxScore: maxRawScore, personCount: 0 };
  }

  // Loop D: Live sub-stream motion-gated + periodic fallback YOLOv8n observation
  void (async () => {
    while (!stopping) {
      const pcCfg = cfg.personClassifier;
      const intervalMs = Math.max(2, Number(pcCfg?.liveSampleIntervalSec ?? 4)) * 1000;
      if (!pcCfg?.enabled) {
        await new Promise(r => setTimeout(r, 5_000));
        continue;
      }

      const modelReady = await ensurePersonModelBackground();
      if (!modelReady || stopping) {
        await new Promise(r => setTimeout(r, 10_000));
        continue;
      }

      for (const cam of cfg.cameras) {
        if (stopping) break;
        if (!cam.enabled || !cam.record) continue;
        if (greeterBusy) continue;

        const obs = getOrCreateLiveObserver(cam.id);
        const nowMs = Date.now();
        let isMotion = obs.onvifMotionHint;
        const isFallbackDue = nowMs - obs.lastYoloAt >= Math.max(10, Number(pcCfg.fallbackYoloIntervalSec ?? 30)) * 1000;

        try {
          const res = await fetch(
            `${cfg.go2rtcUrl}/api/frame.jpeg?src=${encodeURIComponent(`${cam.id}_sub`)}`,
            { signal: AbortSignal.timeout(4000) },
          );
          if (!res.ok) continue;
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.length < 256) continue;

          const grid = await computeLumaGridFromJpeg(buf);
          const diff = obs.prevLumaGrid && grid ? computeGridDiff(obs.prevLumaGrid, grid) : 0;
          if (grid) obs.prevLumaGrid = grid;
          if (diff >= Number(pcCfg.motionDiffThreshold ?? 3.0)) {
            isMotion = true;
          }

          if (isMotion || isFallbackDue) {
            obs.onvifMotionHint = false;
            try {
              const det = await withYoloLock(() =>
                runLocalPersonDetection(buf, pcCfg, paths.pluginDataDir),
              );
              const checkAt = Date.now();
              obs.lastYoloAt = checkAt;
              obs.checks.push({
                at: checkAt,
                hasPerson: det.hasPerson,
                score: det.hasPerson ? det.maxScore : det.maxRawScore,
                count: det.personCount,
                ok: true,
              });
              if (det.hasPerson && checkAt - obs.lastPersonLogAt >= 60_000) {
                obs.lastPersonLogAt = checkAt;
                console.log(
                  `[camera-classifier:${cam.id}] live person detected (count=${det.personCount}, score=${det.maxScore.toFixed(2)}, ${det.latencyMs}ms)`,
                );
              }
            } catch {
              const errAt = Date.now();
              obs.checks.push({ at: errAt, hasPerson: false, score: 0, count: 0, ok: false });
              if (isMotion) obs.skippedHighMotionAt.push(errAt);
            }
          }
        } catch {
          /* ignore transient hub grab errors */
        }

        const cutoff = Date.now() - LIVE_CHECK_RETENTION_MS;
        if (obs.checks.length > 0 && obs.checks[0].at < cutoff) {
          obs.checks = obs.checks.filter(c => c.at >= cutoff);
        }
        if (obs.skippedHighMotionAt.length > 0 && obs.skippedHighMotionAt[0] < cutoff) {
          obs.skippedHighMotionAt = obs.skippedHighMotionAt.filter(at => at >= cutoff);
        }
      }

      await new Promise(r => setTimeout(r, intervalMs));
    }
  })();

  // Loop E: Serialized segment finalization & oldest-first historical backfill classification
  void (async () => {
    await new Promise(r => setTimeout(r, 8_000));
    while (!stopping) {
      const pcCfg = cfg.personClassifier;
      if (!pcCfg?.enabled) {
        classifierStatus.pendingBackfillCount = 0;
        classifierStatus.scanningRelPath = null;
        await new Promise(r => setTimeout(r, 15_000));
        continue;
      }

      const modelReady = getPersonDetectorModelInfo(paths.pluginDataDir).modelReady;
      const nowMs = Date.now();

      /** @type {Array<{ camId: string; seg: ReturnType<typeof scanCameraRecordings>['raw'][number]; liveEval: ReturnType<typeof evaluateLiveSegmentWindow> }>} */
      const liveReady = [];
      /** @type {Array<{ camId: string; seg: ReturnType<typeof scanCameraRecordings>['raw'][number] }>} */
      const backfillQueue = [];

      for (const cam of cfg.cameras) {
        if (!cam.enabled) continue;
        try {
          const scan = scanCameraRecordings(cfg.storageDir, cam.id, { nowMs });
          const obs = liveObservers.get(cam.id);
          for (const seg of scan.raw) {
            if (shouldSkipAutoBackfillSegment(seg)) continue;
            if (nowMs - seg.mtimeMs <= 120_000) continue;
            const cooldownKey = `${cam.id}/${seg.relPath}`;
            const until = backfillCooldownUntil.get(cooldownKey) ?? 0;
            if (until > nowMs) continue;

            const segStartMs = parseRawRelPathLocalMs(seg.relPath);
            const liveEval = evaluateLiveSegmentWindow(obs, segStartMs, seg.mtimeMs);
            if (liveEval.decision !== 'inconclusive') {
              liveReady.push({ camId: cam.id, seg, liveEval });
            } else if (pcCfg.backfillEnabled && modelReady) {
              backfillQueue.push({ camId: cam.id, seg });
            }
          }
        } catch {
          /* ignore per-camera scan error */
        }
      }

      // Oldest unclassified backfill segments first so quota never evicts older person clips prematurely
      backfillQueue.sort((a, b) => a.seg.mtimeMs - b.seg.mtimeMs || a.seg.relPath.localeCompare(b.seg.relPath));
      classifierStatus.pendingBackfillCount = liveReady.length + backfillQueue.length;

      let processedOne = false;

      if (liveReady.length > 0) {
        const item = liveReady[0];
        const { camId, seg, liveEval } = item;
        const doneAt = Date.now();
        try {
          let deleted = false;
          let freedBytes = 0;
          if (liveEval.decision === 'person') {
            setSegmentLabel(cfg.storageDir, camId, seg.relPath, {
              label: 'person',
              maxScore: liveEval.maxScore,
              personCount: liveEval.personCount,
              classifiedAt: doneAt,
              source: 'live',
            });
            console.log(
              `[camera-classifier:${camId}] ${seg.relPath} -> person (live, score=${liveEval.maxScore.toFixed(2)})`,
            );
          } else {
            if (cfg.personClassifier.deleteEmpty && !isRecordingContext(cfg.storageDir, camId, seg.relPath)) {
              const del = deleteRawRecordingSegment(cfg.storageDir, camId, seg.relPath, { nowMs: doneAt });
              deleted = del.deleted;
              freedBytes = del.freedBytes;
              console.log(
                `[camera-classifier:${camId}] ${seg.relPath} -> empty (live, maxRaw=${liveEval.maxScore.toFixed(2)}), deleted freed ${(freedBytes / (1024 * 1024)).toFixed(1)} MB`,
              );
            } else {
              setSegmentLabel(cfg.storageDir, camId, seg.relPath, {
                label: 'empty',
                maxScore: liveEval.maxScore,
                personCount: 0,
                classifiedAt: doneAt,
                source: 'live',
              });
              console.log(
                `[camera-classifier:${camId}] ${seg.relPath} -> empty (live, maxRaw=${liveEval.maxScore.toFixed(2)}, kept)`,
              );
            }
          }
          recordPersonClassifierEvent(paths.pluginDataDir, {
            relPath: seg.relPath,
            cameraId: camId,
            label: liveEval.decision,
            maxScore: liveEval.maxScore,
            personCount: liveEval.personCount,
            deleted,
            freedBytes,
            source: 'live',
            at: doneAt,
          });
          classifierStatus.lastClassifiedAt = doneAt;
          classifierStatus.lastScanError = null;
          processedOne = true;
        } catch (err) {
          classifierStatus.lastScanError = sanitizeCameraError(err, cfg.cameras);
          backfillCooldownUntil.set(`${camId}/${seg.relPath}`, Date.now() + BACKFILL_COOLDOWN_MS);
        }
      } else if (backfillQueue.length > 0 && modelReady) {
        const item = backfillQueue[0];
        const { camId, seg } = item;
        classifierStatus.scanningRelPath = `${camId}/${seg.relPath}`;
        writeStatus();
        try {
          const cls = await classifyVideoSegment(seg.fullPath, pcCfg, paths.pluginDataDir, {
            detectPersonFn: async ({ jpegBytes, config, pluginDataDir }) =>
              withYoloLock(() => runLocalPersonDetection(jpegBytes, config, pluginDataDir)),
          });
          const doneAt = Date.now();
          let deleted = false;
          let freedBytes = 0;

          if (cls.label === 'person') {
            backfillUnknownAttempts.delete(`${camId}/${seg.relPath}`);
            setSegmentLabel(cfg.storageDir, camId, seg.relPath, {
              label: 'person',
              maxScore: cls.maxScore,
              personCount: cls.personCount,
              classifiedAt: doneAt,
              source: `backfill:${cls.reason}`,
            });
            recordPersonClassifierEvent(paths.pluginDataDir, {
              relPath: seg.relPath,
              cameraId: camId,
              label: 'person',
              maxScore: cls.maxScore,
              personCount: cls.personCount,
              deleted: false,
              source: `backfill:${cls.reason}`,
              at: doneAt,
              latencyMs: cls.latencyMs,
            });
            console.log(
              `[camera-classifier:${camId}] ${seg.relPath} -> person (${cls.reason}, score=${cls.maxScore.toFixed(2)}, yolo=${cls.yoloFrames}, ${cls.latencyMs}ms)`,
            );
          } else if (cls.label === 'empty') {
            backfillUnknownAttempts.delete(`${camId}/${seg.relPath}`);
            if (cfg.personClassifier.deleteEmpty && !isRecordingContext(cfg.storageDir, camId, seg.relPath)) {
              const del = deleteRawRecordingSegment(cfg.storageDir, camId, seg.relPath, { nowMs: doneAt });
              deleted = del.deleted;
              freedBytes = del.freedBytes;
              console.log(
                `[camera-classifier:${camId}] ${seg.relPath} -> empty (yolo=${cls.yoloFrames}, maxRaw=${cls.maxRawScore.toFixed(2)}), deleted freed ${(freedBytes / (1024 * 1024)).toFixed(1)} MB (${cls.latencyMs}ms)`,
              );
            } else {
              setSegmentLabel(cfg.storageDir, camId, seg.relPath, {
                label: 'empty',
                maxScore: cls.maxRawScore,
                personCount: 0,
                classifiedAt: doneAt,
                source: `backfill:${cls.reason}`,
              });
              console.log(
                `[camera-classifier:${camId}] ${seg.relPath} -> empty (yolo=${cls.yoloFrames}, maxRaw=${cls.maxRawScore.toFixed(2)}, kept)`,
              );
            }
            recordPersonClassifierEvent(paths.pluginDataDir, {
              relPath: seg.relPath,
              cameraId: camId,
              label: 'empty',
              maxScore: cls.maxRawScore,
              personCount: 0,
              deleted,
              freedBytes,
              source: `backfill:${cls.reason}`,
              at: doneAt,
              latencyMs: cls.latencyMs,
            });
          } else {
            const segKey = `${camId}/${seg.relPath}`;
            if (isTerminalUnknownBackfillReason(cls.reason)) {
              const attempts = (backfillUnknownAttempts.get(segKey) ?? 0) + 1;
              if (attempts >= BACKFILL_TERMINAL_UNKNOWN_MAX_ATTEMPTS) {
                setSegmentLabel(cfg.storageDir, camId, seg.relPath, {
                  label: 'unknown',
                  maxScore: cls.maxRawScore,
                  personCount: 0,
                  classifiedAt: doneAt,
                  source: `backfill:${cls.reason}`,
                });
                backfillUnknownAttempts.delete(segKey);
                backfillCooldownUntil.delete(segKey);
                console.warn(
                  `[camera-classifier:${camId}] ${seg.relPath} -> unknown (${cls.reason}, sampled=${cls.sampledFrames}, yolo=${cls.yoloFrames}) after ${attempts} attempts, marked settled & kept safely`,
                );
              } else {
                backfillUnknownAttempts.set(segKey, attempts);
                backfillCooldownUntil.set(segKey, doneAt + BACKFILL_COOLDOWN_MS);
                console.warn(
                  `[camera-classifier:${camId}] ${seg.relPath} -> unknown (${cls.reason}, sampled=${cls.sampledFrames}, yolo=${cls.yoloFrames}, attempt=${attempts}/${BACKFILL_TERMINAL_UNKNOWN_MAX_ATTEMPTS}), kept safely`,
                );
              }
            } else {
              backfillCooldownUntil.set(segKey, doneAt + BACKFILL_COOLDOWN_MS);
              console.warn(
                `[camera-classifier:${camId}] ${seg.relPath} -> unknown (${cls.reason}, sampled=${cls.sampledFrames}, yolo=${cls.yoloFrames}), kept safely`,
              );
            }
          }

          classifierStatus.lastClassifiedAt = doneAt;
          classifierStatus.lastScanError = null;
          processedOne = true;
        } catch (err) {
          classifierStatus.lastScanError = sanitizeCameraError(err, cfg.cameras);
          backfillCooldownUntil.set(`${camId}/${seg.relPath}`, Date.now() + BACKFILL_COOLDOWN_MS);
          console.warn(`[camera-classifier:${camId}] backfill error on ${seg.relPath}: ${classifierStatus.lastScanError}`);
        } finally {
          classifierStatus.scanningRelPath = null;
        }
      }

      if (processedOne) {
        const pruned = pruneAllUnprotectedEmptySegments();
        if (pruned.deletedCount > 0 && storagePaused) {
          reconcileWorkers();
        }
        writeStatus();
      }
      await new Promise(r => setTimeout(r, processedOne ? 1_500 : 15_000));
    }
  })();

  // Periodic maintenance: ensure date directories, check config reload, run disk quota
  const tickTimer = setInterval(() => {
    if (stopping) return;
    try {
      if (existsSync(paths.configPath)) {
        const st = statSync(paths.configPath);
        if (st.mtimeMs !== lastConfigMtimeMs) {
          lastConfigMtimeMs = st.mtimeMs;
          cfg = loadCameraConfig(paths);
        }
      }
      const now = Date.now();
      if (now - lastEmptyPruneAt >= 60_000) {
        lastEmptyPruneAt = now;
        pruneAllUnprotectedEmptySegments(now);
      }
      if (now - lastQuotaCheckAt >= 60_000) {
        lastQuotaCheckAt = now;
        enforceStorageSpace(now);
      }
      reconcileWorkers();
      for (const w of workers.values()) {
        ensureDateDirs(cfg.storageDir, w.cam.id);
      }
      if (now - lastNtpSyncAt >= NTP_INTERVAL_MS) {
        void syncAllCameraClocks();
      }
      writeStatus();
    } catch (err) {
      console.error('[camera-recorder] maintenance tick error:', sanitizeCameraError(err, cfg.cameras));
    }
  }, 30_000);
  tickTimer.unref?.();
}

main().catch(err => {
  console.error('[camera-recorder] fatal:', err);
  process.exit(1);
});
