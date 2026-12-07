#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { resolvePluginPaths, writeJsonAtomic } from '../plugins/_shared/config-store.mjs';
import {
  buildRtspUrl,
  loadCameraConfig,
  resolveVisionCredentials,
  sanitizeCameraError,
} from '../plugins/camera/index.mjs';
import {
  armPeopleOnGlobalAbsence,
  computeEligiblePeople,
  computeGridDiff,
  computeLumaGridFromJpeg,
  expressViaCs80,
  identifyAndComposeGreeting,
  isWithinQuietHours,
  listPersonRefs,
  loadGreeterState,
  localDateKey,
  normalizePresenceHosts,
  probePersonPresence,
  reconcilePersonPresence,
  resizeJpegForRef,
  saveGreeterState,
  scanLanNeighbors,
  speakViaXiaoai,
} from '../plugins/camera/greeter.mjs';
import {
  createPullPointSubscription,
  pullMessages,
  syncCameraTime,
  unsubscribePullPoint,
} from '../plugins/camera/onvif.mjs';
import { enforceDiskQuota, getStorageOverview } from '../plugins/camera/recordings.mjs';
import { getDeviceFeatures } from '../plugins/camera/slp.mjs';
import { evaluatePrivacyGuard } from '../plugins/camera/privacy-guard.mjs';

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
  let lastNtpSyncAt = 0;
  let lastQuotaCheckAt = 0;
  let lastCleanup = null;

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
        pid: process.pid,
        updatedAt: Date.now(),
        lastNtpSyncAt: lastNtpSyncAt || null,
        lastQuotaCheckAt: lastQuotaCheckAt || null,
        lastCleanup,
        totalBytes: overview.totalBytes,
        cameras: camStates,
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
    if (stopping) return;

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
        stderrLines.push(clean);
        if (stderrLines.length > 6) stderrLines.shift();
        console.warn(`[camera-recorder:${w.cam.id}] ${clean}`);
      }
    });

    child.once('exit', (code, signal) => {
      if (w.child === child) {
        w.child = null;
        w.startedAt = null;
      }
      if (stopping || !workers.has(id)) {
        writeStatus();
        return;
      }
      const aliveMs = Date.now() - startedAt;
      if (aliveMs > 60_000) {
        w.backoffIdx = 0;
      } else {
        w.backoffIdx = Math.min(BACKOFF_MS.length - 1, w.backoffIdx + 1);
      }
      w.restartCount += 1;
      w.lastError = stderrLines.at(-1) || `exited (code=${code}, signal=${signal})`;
      const waitMs = BACKOFF_MS[w.backoffIdx];
      console.warn(`[camera-recorder] ${w.cam.id} exited after ${Math.round(aliveMs / 1000)}s, retrying in ${waitMs}ms`);
      writeStatus();
      w.timer = setTimeout(() => {
        spawnWorker(id).catch(err => console.error('[camera-recorder] respawn err:', err));
      }, waitMs);
    });
  }

  function reconcileWorkers() {
    const desired = new Map(
      cfg.cameras.filter(c => c.enabled && c.record).map(c => [c.id, c]),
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

  mkdirSync(cfg.storageDir, { recursive: true, mode: 0o750 });
  reconcileWorkers();
  await syncAllCameraClocks();
  writeStatus();

  // Background multi-person greeter watcher (ONVIF PullPoint + lightweight luma diff)
  let greeterBusy = false;
  let lastMotionPersistAt = 0;
  /** @type {Buffer | null} */
  let prevLumaGrid = null;

  function pickGreeterCamera() {
    const reqId = cfg.greeter?.cameraId || cfg.defaultCameraId;
    return (reqId ? cfg.cameras.find(c => c.id === reqId && c.enabled) : undefined)
      ?? cfg.cameras.find(c => c.enabled);
  }

  function collectGreeterRefs() {
    /** @type {Record<string, number>} */
    const refCounts = {};
    /** @type {Array<{ id: string; name: string; role: string; refs: Array<{ mime: string; bytes: Buffer }> }>} */
    const peopleWithRefs = [];
    for (const p of cfg.greeter?.people ?? []) {
      if (!p.enabled) continue;
      let refs = [];
      try {
        refs = listPersonRefs(paths.pluginDataDir, p.id).map(r => ({
          mime: r.mime,
          bytes: readFileSync(r.fullPath),
        }));
      } catch {
        refs = [];
      }
      refCounts[p.id] = refs.length;
      if (refs.length > 0) {
        peopleWithRefs.push({ id: p.id, name: p.name, role: p.role, refs });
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

      const features = await getDeviceFeatures(cam, { timeoutMs: 2500 }).catch(() => null);
      if (features?.privacy === true) {
        return;
      }

      const creds = resolveVisionCredentials({}, paths, {});
      if (!creds) return;

      const frameRes = await fetch(
        `${cfg.go2rtcUrl}/api/frame.jpeg?src=${encodeURIComponent(`${cam.id}_main`)}`,
        { signal: AbortSignal.timeout(6000) },
      );
      if (!frameRes.ok) return;
      const rawJpeg = Buffer.from(await frameRes.arrayBuffer());
      if (rawJpeg.length < 512) return;
      const currentJpeg = await resizeJpegForRef(rawJpeg, 1280);

      const guard = await evaluatePrivacyGuard(currentJpeg, cfg.privacyGuard, paths.pluginDataDir, {});
      if (guard.blocked) {
        state.lastCheckAt = nowMs;
        state.lastEvent = {
          at: nowMs,
          mode: 'auto',
          trigger: source,
          privacyBlocked: true,
          reason: guard.reason,
          blockedLabels: guard.blockedDetections.map(d => d.label),
          matched: [],
          greeting: '',
        };
        saveGreeterState(paths.pluginDataDir, state);
        console.log(
          `[camera-greeter] local privacy guard blocked cloud upload (reason=${guard.reason}, latencyMs=${guard.latencyMs})`,
        );
        return;
      }

      const eligibleMap = new Map(eligible.map(e => [e.id, e]));
      const candidates = peopleWithRefs
        .filter(p => eligibleMap.has(p.id))
        .map(p => ({ ...p, reason: eligibleMap.get(p.id)?.reason || 'armed' }));
      if (candidates.length === 0) return;

      state.lastCheckAt = nowMs;
      const vision = await identifyAndComposeGreeting({
        apiKey: creds.apiKey,
        baseUrl: creds.baseUrl,
        model: cfg.visionModel || 'gemini-3.8-flash',
        currentJpeg,
        peopleWithRefs: candidates,
        nowDate,
        minConfidence: cfg.greeter.minConfidence,
      });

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
          recognitionModel: vision.recognitionModel,
          greetingModel: vision.greetingModel,
          sceneTag: vision.sceneTag,
          scores: vision.scores,
          matched: vision.matched,
          greeting: vision.greeting,
          ...(vision.flashFallbackError ? { flashFallbackError: vision.flashFallbackError } : {}),
          xiaoaiResult,
          cs80Result,
        };
        console.log(`[camera-greeter] (${source}) greeted: ${vision.greeting}`);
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

  // Periodic maintenance: ensure date directories, check config reload, run disk quota
  const tickTimer = setInterval(() => {
    if (stopping) return;
    try {
      if (existsSync(paths.configPath)) {
        const st = statSync(paths.configPath);
        if (st.mtimeMs !== lastConfigMtimeMs) {
          lastConfigMtimeMs = st.mtimeMs;
          cfg = loadCameraConfig(paths);
          reconcileWorkers();
        }
      }
      for (const w of workers.values()) {
        ensureDateDirs(cfg.storageDir, w.cam.id);
      }
      const now = Date.now();
      if (now - lastQuotaCheckAt >= 60_000) {
        lastQuotaCheckAt = now;
        const cleanup = enforceDiskQuota(cfg.storageDir, {
          maxStorageGb: cfg.maxStorageGb,
          minFreeGb: cfg.minFreeGb,
          nowMs: now,
        });
        if (cleanup.deletedCount > 0) {
          lastCleanup = { at: now, ...cleanup };
          console.log(
            `[camera-recorder] quota cleanup removed ${cleanup.deletedCount} segments, freed ${(cleanup.freedBytes / (1024 ** 3)).toFixed(2)} GB`,
          );
        }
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
