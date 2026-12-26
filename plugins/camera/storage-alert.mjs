import { join } from 'node:path';
import { clampInt, readJsonSafe, writeJsonAtomic } from '../_shared/config-store.mjs';
import { shouldPauseRecording } from './recordings.mjs';

const GIB = 1024 ** 3;
export const STORAGE_ALERT_STATE_FILENAME = 'storage-alert-state.json';

/**
 * @typedef {'ok' | 'warn' | 'critical'} StorageAlertLevel
 */

/**
 * @typedef {'wechat_first' | 'telegram_only' | 'both'} StorageAlertDeliveryChannel
 */

/**
 * @typedef {{
 *   enabled: boolean;
 *   deliveryChannel: StorageAlertDeliveryChannel;
 *   warnFreeBufferGb: number;
 *   criticalFreeBufferGb: number;
 *   protectedQuotaWarnPct: number;
 *   protectedQuotaCriticalPct: number;
 *   minRollingBufferWarnGb: number;
 *   minRollingBufferCriticalGb: number;
 *   repeatCooldownMinutes: number;
 *   recorderStaleSeconds: number;
 *   notifyRecovery: boolean;
 * }} StorageAlertConfig
 */

/**
 * @typedef {{
 *   code: string;
 *   severity: 'warn' | 'critical';
 *   summary: string;
 * }} StorageAlertIssue
 */

/**
 * @typedef {{
 *   code: string;
 *   message?: string;
 *   path?: string;
 * }} StorageIoError
 */

/**
 * @typedef {{
 *   level: StorageAlertLevel;
 *   issues: StorageAlertIssue[];
 *   metrics: {
 *     storageDir: string;
 *     storageIoError: { code: string; path: string } | null;
 *     storageDirMissing: boolean;
 *     fsFreeBytes: number | null;
 *     fsTotalBytes: number | null;
 *     fsFreeGb: number | null;
 *     minFreeGb: number;
 *     warnFreeGb: number;
 *     criticalFreeGb: number;
 *     totalBytes: number;
 *     totalGb: number;
 *     maxStorageGb: number;
 *     rawBytes: number;
 *     savedBytes: number;
 *     markedBytes: number;
 *     markedCount: number;
 *     savedCount: number;
 *     protectedBytes: number;
 *     protectedGb: number;
 *     protectedPct: number;
 *     rollingHeadroomGb: number;
 *     preserveRecordings: boolean;
 *     storagePaused: boolean;
 *     recorderRunning: boolean | null;
 *     recorderAgeSec: number | null;
 *     inactiveCameras: string[];
 *   };
 * }} CameraStorageHealth
 */

/**
 * @typedef {{
 *   level: StorageAlertLevel;
 *   issueCodes: string[];
 *   lastAlertAt: number;
 *   lastAlertLevel: StorageAlertLevel;
 *   lastAlertCodes: string[];
 *   lastCheckedAt: number;
 *   lastRecoveryAt: number;
 *   alertCount: number;
 *   lastSummary: string;
 * }} StorageAlertState
 */

export const DEFAULT_STORAGE_ALERT_CONFIG = Object.freeze(/** @type {StorageAlertConfig} */ ({
  enabled: true,
  deliveryChannel: 'wechat_first',
  warnFreeBufferGb: 5,
  criticalFreeBufferGb: 1.5,
  protectedQuotaWarnPct: 75,
  protectedQuotaCriticalPct: 90,
  minRollingBufferWarnGb: 10,
  minRollingBufferCriticalGb: 4,
  repeatCooldownMinutes: 180,
  recorderStaleSeconds: 180,
  notifyRecovery: true,
}));

/**
 * Normalize delivery channel preference.
 * @param {unknown} raw
 * @returns {StorageAlertDeliveryChannel}
 */
export function normalizeStorageAlertDeliveryChannel(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'telegram_only' || s === 'telegram' || s === 'tg') return 'telegram_only';
  if (s === 'both' || s === 'all' || s === 'wechat_and_telegram') return 'both';
  return 'wechat_first';
}

/**
 * Clamp a floating number cleanly.
 * @param {unknown} raw
 * @param {number} min
 * @param {number} max
 * @param {number} fallback
 * @returns {number}
 */
function clampFloat(raw, min, max, fallback) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Number(Math.max(min, Math.min(max, n)).toFixed(2));
}

/**
 * Normalize persisted/user storage alert settings.
 * @param {unknown} raw
 * @returns {StorageAlertConfig}
 */
export function normalizeStorageAlertConfig(raw) {
  const obj = raw && typeof raw === 'object' ? /** @type {Record<string, unknown>} */ (raw) : {};
  const criticalFreeBufferGb = clampFloat(obj.criticalFreeBufferGb, 0.25, 200, DEFAULT_STORAGE_ALERT_CONFIG.criticalFreeBufferGb);
  const warnFreeBufferGb = Math.max(
    Number((criticalFreeBufferGb + 0.5).toFixed(2)),
    clampFloat(obj.warnFreeBufferGb, 1, 500, DEFAULT_STORAGE_ALERT_CONFIG.warnFreeBufferGb),
  );
  const protectedQuotaWarnPct = clampInt(obj.protectedQuotaWarnPct, 20, 95) ?? DEFAULT_STORAGE_ALERT_CONFIG.protectedQuotaWarnPct;
  const protectedQuotaCriticalPct = Math.max(
    protectedQuotaWarnPct + 5,
    clampInt(obj.protectedQuotaCriticalPct, 25, 99) ?? DEFAULT_STORAGE_ALERT_CONFIG.protectedQuotaCriticalPct,
  );
  const minRollingBufferCriticalGb = clampFloat(obj.minRollingBufferCriticalGb, 0.5, 500, DEFAULT_STORAGE_ALERT_CONFIG.minRollingBufferCriticalGb);
  const minRollingBufferWarnGb = Math.max(
    Number((minRollingBufferCriticalGb + 1).toFixed(2)),
    clampFloat(obj.minRollingBufferWarnGb, 1, 1000, DEFAULT_STORAGE_ALERT_CONFIG.minRollingBufferWarnGb),
  );

  return {
    enabled: obj.enabled !== undefined ? Boolean(obj.enabled) : DEFAULT_STORAGE_ALERT_CONFIG.enabled,
    deliveryChannel: obj.deliveryChannel !== undefined
      ? normalizeStorageAlertDeliveryChannel(obj.deliveryChannel)
      : DEFAULT_STORAGE_ALERT_CONFIG.deliveryChannel,
    warnFreeBufferGb,
    criticalFreeBufferGb,
    protectedQuotaWarnPct,
    protectedQuotaCriticalPct: Math.min(99, protectedQuotaCriticalPct),
    minRollingBufferWarnGb,
    minRollingBufferCriticalGb,
    repeatCooldownMinutes: clampInt(obj.repeatCooldownMinutes, 5, 1440) ?? DEFAULT_STORAGE_ALERT_CONFIG.repeatCooldownMinutes,
    recorderStaleSeconds: clampInt(obj.recorderStaleSeconds, 60, 3600) ?? DEFAULT_STORAGE_ALERT_CONFIG.recorderStaleSeconds,
    notifyRecovery: obj.notifyRecovery !== undefined ? Boolean(obj.notifyRecovery) : DEFAULT_STORAGE_ALERT_CONFIG.notifyRecovery,
  };
}

/**
 * @returns {StorageAlertState}
 */
export function emptyStorageAlertState() {
  return {
    level: 'ok',
    issueCodes: [],
    lastAlertAt: 0,
    lastAlertLevel: 'ok',
    lastAlertCodes: [],
    lastCheckedAt: 0,
    lastRecoveryAt: 0,
    alertCount: 0,
    lastSummary: '',
  };
}

/**
 * @param {string} pluginDataDir
 * @returns {StorageAlertState}
 */
export function loadStorageAlertState(pluginDataDir) {
  const raw = readJsonSafe(join(pluginDataDir, STORAGE_ALERT_STATE_FILENAME), /** @type {Record<string, unknown>} */ ({}));
  const base = emptyStorageAlertState();
  const level = raw?.level === 'warn' || raw?.level === 'critical' ? raw.level : 'ok';
  const lastAlertLevel = raw?.lastAlertLevel === 'warn' || raw?.lastAlertLevel === 'critical' ? raw.lastAlertLevel : 'ok';
  return {
    level,
    issueCodes: Array.isArray(raw?.issueCodes) ? raw.issueCodes.map(String).filter(Boolean) : base.issueCodes,
    lastAlertAt: Number.isFinite(Number(raw?.lastAlertAt)) ? Number(raw.lastAlertAt) : 0,
    lastAlertLevel,
    lastAlertCodes: Array.isArray(raw?.lastAlertCodes) ? raw.lastAlertCodes.map(String).filter(Boolean) : base.lastAlertCodes,
    lastCheckedAt: Number.isFinite(Number(raw?.lastCheckedAt)) ? Number(raw.lastCheckedAt) : 0,
    lastRecoveryAt: Number.isFinite(Number(raw?.lastRecoveryAt)) ? Number(raw.lastRecoveryAt) : 0,
    alertCount: Number.isFinite(Number(raw?.alertCount)) ? Math.max(0, Math.trunc(Number(raw.alertCount))) : 0,
    lastSummary: typeof raw?.lastSummary === 'string' ? raw.lastSummary : '',
  };
}

/**
 * @param {string} pluginDataDir
 * @param {StorageAlertState} state
 */
export function saveStorageAlertState(pluginDataDir, state) {
  writeJsonAtomic(join(pluginDataDir, STORAGE_ALERT_STATE_FILENAME), state, { mode: 0o600 });
}

/**
 * @param {number} bytes
 * @returns {string}
 */
function fmtGb(bytes) {
  return `${(Math.max(0, bytes) / GIB).toFixed(1)} GB`;
}

/**
 * Evaluate full-scope camera storage and recording health:
 * 1) Volume accessibility & free disk space approaching pause/full reserve
 * 2) Recorder pause state, daemon heartbeat staleness, and active camera workers
 * 3) Protected recordings (marked + saved) crowding out rolling recording headroom
 *
 * @param {{
 *   config: {
 *     storageDir: string;
 *     preserveRecordings: boolean;
 *     maxStorageGb: number;
 *     minFreeGb: number;
 *     cameras: Array<{ id: string; name: string; enabled: boolean; record: boolean }>;
 *     storageAlert?: StorageAlertConfig;
 *   };
 *   overview: {
 *     rawBytes: number;
 *     savedBytes: number;
 *     totalBytes: number;
 *     markedBytes?: number;
 *     markedCount?: number;
 *     savedCount?: number;
 *     fsFreeBytes: number | null;
 *     fsTotalBytes: number | null;
 *     ioError?: StorageIoError | null;
 *     storageDirMissing?: boolean;
 *   };
 *   recorderStatus: {
 *     running?: boolean;
 *     storagePaused?: boolean;
 *     updatedAt?: number;
 *     cameras?: Record<string, { active?: boolean; lastError?: string | null }>;
 *   } | null;
 *   recorderStatusError?: StorageIoError | null;
 *   nowMs?: number;
 * }} input
 * @returns {CameraStorageHealth}
 */
export function evaluateCameraStorageHealth(input) {
  const nowMs = input.nowMs ?? Date.now();
  const cfg = input.config;
  const alertCfg = normalizeStorageAlertConfig(cfg.storageAlert);
  const ov = input.overview;
  const rec = input.recorderStatus && typeof input.recorderStatus === 'object' ? input.recorderStatus : null;
  const rawIoError = ov.ioError ?? input.recorderStatusError ?? null;
  const storageIoError = rawIoError && typeof rawIoError === 'object'
    ? {
        code: typeof rawIoError.code === 'string' && rawIoError.code.trim() ? rawIoError.code.trim() : 'EIO',
        path: typeof rawIoError.path === 'string' && rawIoError.path.trim() ? rawIoError.path.trim() : cfg.storageDir,
      }
    : null;
  const storageDirMissing = ov.storageDirMissing === true;
  const storageUnavailable = Boolean(storageIoError || storageDirMissing);

  const fsFreeBytes = typeof ov.fsFreeBytes === 'number' && Number.isFinite(ov.fsFreeBytes) ? ov.fsFreeBytes : null;
  const fsTotalBytes = typeof ov.fsTotalBytes === 'number' && Number.isFinite(ov.fsTotalBytes) ? ov.fsTotalBytes : null;
  const fsFreeGb = fsFreeBytes !== null ? Number((fsFreeBytes / GIB).toFixed(2)) : null;
  const totalBytes = Math.max(0, Number(ov.totalBytes || 0));
  const rawBytes = Math.max(0, Number(ov.rawBytes || 0));
  const savedBytes = Math.max(0, Number(ov.savedBytes || 0));
  const markedBytes = Math.max(0, Number(ov.markedBytes || 0));
  const markedCount = Math.max(0, Math.trunc(Number(ov.markedCount || 0)));
  const savedCount = Math.max(0, Math.trunc(Number(ov.savedCount || 0)));
  const protectedBytes = markedBytes + savedBytes;
  const protectedGb = Number((protectedBytes / GIB).toFixed(2));
  const maxStorageGb = Math.max(1, Number(cfg.maxStorageGb || 75));
  const minFreeGb = Math.max(0, Number(cfg.minFreeGb || 0));
  const protectedPct = Number(((protectedGb / maxStorageGb) * 100).toFixed(1));
  const rollingHeadroomGb = Number(Math.max(0, maxStorageGb - protectedGb).toFixed(2));
  const criticalFreeGb = Number((minFreeGb + alertCfg.criticalFreeBufferGb).toFixed(2));
  const warnFreeGb = Number((minFreeGb + alertCfg.warnFreeBufferGb).toFixed(2));

  const recordingCams = (cfg.cameras ?? []).filter(c => c.enabled && c.record);
  const storagePaused = rec?.storagePaused === true;
  const recorderUpdatedAt = typeof rec?.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : null;
  const recorderAgeSec = recorderUpdatedAt !== null ? Math.max(0, Math.round((nowMs - recorderUpdatedAt) / 1000)) : null;
  const recorderRunning = !storageUnavailable && rec
    ? (rec.running === true && recorderAgeSec !== null && recorderAgeSec <= alertCfg.recorderStaleSeconds)
    : false;

  /** @type {StorageAlertIssue[]} */
  const issues = [];
  /** @type {string[]} */
  const inactiveCameras = [];

  // 1. Volume accessibility, I/O errors & physical disk free space
  if (storageIoError) {
    issues.push({
      code: 'storage_io_error',
      severity: 'critical',
      summary: `录像目录 ${cfg.storageDir} 发生磁盘读写错误（${storageIoError.code}），外接硬盘可能已掉线、断开或文件系统异常，当前无法持续录像`,
    });
  } else if (storageDirMissing) {
    issues.push({
      code: 'storage_dir_missing',
      severity: 'critical',
      summary: `录像目录 ${cfg.storageDir} 不存在（录像磁盘可能已卸载或未挂载），当前无法持续录像`,
    });
  } else if (fsFreeBytes === null) {
    issues.push({
      code: 'fs_unreadable',
      severity: 'critical',
      summary: `无法读取录像目录 ${cfg.storageDir} 的磁盘剩余空间（磁盘可能未挂载或不可访问）`,
    });
  } else {
    const wouldPause = cfg.preserveRecordings && shouldPauseRecording(fsFreeBytes, minFreeGb, storagePaused);
    if (wouldPause || fsFreeGb <= criticalFreeGb) {
      issues.push({
        code: 'disk_free_critical',
        severity: 'critical',
        summary: `录像磁盘剩余仅 ${fsFreeGb.toFixed(1)} GB（保留底线 ${minFreeGb} GB，严重线 ${criticalFreeGb.toFixed(1)} GB），随时可能暂停或写满丢画面`,
      });
    } else if (fsFreeGb <= warnFreeGb) {
      issues.push({
        code: 'disk_free_warn',
        severity: 'warn',
        summary: `录像磁盘剩余偏低：仅剩 ${fsFreeGb.toFixed(1)} GB（保留底线 ${minFreeGb} GB，预警线 ${warnFreeGb.toFixed(1)} GB）`,
      });
    }
  }

  // 2. Recorder pause, daemon liveness, and per-camera recording workers
  // Skip ambiguous recorder_offline when underlying storage itself is offline/unmounted.
  if (recordingCams.length > 0 && !storageUnavailable) {
    if (storagePaused) {
      issues.push({
        code: 'recording_paused',
        severity: 'critical',
        summary: '录像已因磁盘余量触底自动暂停（storagePaused），当前不会保留新画面',
      });
    } else if (!rec || rec.running !== true) {
      issues.push({
        code: 'recorder_offline',
        severity: 'critical',
        summary: '录像守护进程（friday-cam-recorder）未运行或缺少状态文件，当前未在持续录像',
      });
    } else if (recorderAgeSec !== null && recorderAgeSec > alertCfg.recorderStaleSeconds) {
      issues.push({
        code: 'recorder_stale',
        severity: 'critical',
        summary: `录像守护进程心跳已超时 ${recorderAgeSec} 秒（阈值 ${alertCfg.recorderStaleSeconds} 秒），请检查录制服务是否卡死或退出`,
      });
    } else {
      for (const cam of recordingCams) {
        const camState = rec.cameras?.[cam.id];
        if (!camState || camState.active !== true) {
          inactiveCameras.push(cam.id);
          const errDetail = camState?.lastError ? `（${camState.lastError}）` : '';
          issues.push({
            code: `camera_worker_inactive:${cam.id}`,
            severity: 'critical',
            summary: `摄像头「${cam.name}」录像进程未在运行${errDetail}`,
          });
        }
      }
    }
  }

  // 3. Protected recordings (marked + saved) crowding out rolling quota/buffer
  const effectiveCritRollingGb = Math.min(alertCfg.minRollingBufferCriticalGb, Number((maxStorageGb * 0.12).toFixed(2)));
  const effectiveWarnRollingGb = Math.max(
    effectiveCritRollingGb + 1,
    Math.min(alertCfg.minRollingBufferWarnGb, Number((maxStorageGb * 0.25).toFixed(2))),
  );
  const protectedDetail = `已标记 ${markedCount} 片 (${fmtGb(markedBytes)}) + 收藏 ${savedCount} 片 (${fmtGb(savedBytes)})`;
  if (!storageUnavailable) {
    if (!cfg.preserveRecordings) {
      if (protectedPct >= alertCfg.protectedQuotaCriticalPct || rollingHeadroomGb <= effectiveCritRollingGb) {
        issues.push({
          code: 'protected_buffer_critical',
          severity: 'critical',
          summary: `受保护录像已占 ${protectedGb.toFixed(1)}/${maxStorageGb} GB（${protectedPct}%，${protectedDetail}），剩余可循环缓冲仅 ${rollingHeadroomGb.toFixed(1)} GB，新未标记片段将极快被顶掉`,
        });
      } else if (protectedPct >= alertCfg.protectedQuotaWarnPct || rollingHeadroomGb <= effectiveWarnRollingGb) {
        issues.push({
          code: 'protected_buffer_warn',
          severity: 'warn',
          summary: `受保护录像占比较高：${protectedGb.toFixed(1)}/${maxStorageGb} GB（${protectedPct}%，${protectedDetail}），可循环缓冲剩 ${rollingHeadroomGb.toFixed(1)} GB`,
        });
      }
    } else if (fsTotalBytes && fsTotalBytes > 0) {
      const usableDiskBytes = Math.max(0, fsTotalBytes - minFreeGb * GIB);
      const protectedDiskPct = usableDiskBytes > 0 ? Number(((protectedBytes / usableDiskBytes) * 100).toFixed(1)) : 0;
      if (protectedDiskPct >= alertCfg.protectedQuotaCriticalPct) {
        issues.push({
          code: 'protected_disk_critical',
          severity: 'critical',
          summary: `暂停自动清理模式下，受保护录像已占可用磁盘 ${protectedDiskPct}%（${fmtGb(protectedBytes)}，${protectedDetail}），即将无法继续录制`,
        });
      } else if (protectedDiskPct >= alertCfg.protectedQuotaWarnPct) {
        issues.push({
          code: 'protected_disk_warn',
          severity: 'warn',
          summary: `暂停自动清理模式下，受保护录像已占可用磁盘 ${protectedDiskPct}%（${fmtGb(protectedBytes)}，${protectedDetail}），建议及时清理或导出`,
        });
      }
    }
  }

  /** @type {StorageAlertLevel} */
  const level = issues.some(i => i.severity === 'critical')
    ? 'critical'
    : issues.some(i => i.severity === 'warn')
      ? 'warn'
      : 'ok';

  return {
    level,
    issues,
    metrics: {
      storageDir: cfg.storageDir,
      storageIoError,
      storageDirMissing,
      fsFreeBytes,
      fsTotalBytes,
      fsFreeGb,
      minFreeGb,
      warnFreeGb,
      criticalFreeGb,
      totalBytes,
      totalGb: Number((totalBytes / GIB).toFixed(2)),
      maxStorageGb,
      rawBytes,
      savedBytes,
      markedBytes,
      markedCount,
      savedCount,
      protectedBytes,
      protectedGb,
      protectedPct,
      rollingHeadroomGb,
      preserveRecordings: Boolean(cfg.preserveRecordings),
      storagePaused,
      recorderRunning: recordingCams.length > 0 ? recorderRunning : null,
      recorderAgeSec,
      inactiveCameras,
    },
  };
}

/**
 * Format an actionable Chinese alert or recovery message for IM delivery.
 * @param {CameraStorageHealth} health
 * @param {'alert' | 'escalated' | 'repeat' | 'recovery' | 'manual'} kind
 * @returns {{ title: string; message: string }}
 */
export function formatStorageAlertMessage(health, kind) {
  const m = health.metrics;
  const storageDir = m.storageDir || '/mnt/camera/friday';
  const freeStr = m.fsFreeGb !== null ? `${m.fsFreeGb.toFixed(1)} GB` : '不可读';
  const defaultSnapshotLine = `当前快照：录像总计 ${m.totalGb.toFixed(1)} GB（配额 ${m.maxStorageGb} GB，${m.preserveRecordings ? '已暂停配额清理' : '自动循环清理'}）｜受保护 ${m.protectedGb.toFixed(1)} GB（${m.protectedPct}%，标记 ${m.markedCount} 片 + 收藏 ${m.savedCount} 片）｜磁盘余量 ${freeStr}（底线 ${m.minFreeGb} GB）`;

  if (kind === 'recovery' || (kind === 'manual' && health.level === 'ok')) {
    const title = kind === 'recovery' ? '摄像头存储状态已恢复' : '摄像头存储健康正常';
    const headline = kind === 'recovery'
      ? '✅ 老板，摄像头录像存储与录制状态已恢复正常。'
      : '✅ 摄像头录像存储与录制状态正常。';
    return {
      title,
      message: `${headline}\n${defaultSnapshotLine}`,
    };
  }

  const issueCodes = new Set(health.issues.map(i => i.code));
  const hasStorageIo = issueCodes.has('storage_io_error');
  const hasStorageMount = issueCodes.has('storage_dir_missing') || issueCodes.has('fs_unreadable');
  const hasStorageFault = hasStorageIo || hasStorageMount;
  const hasSpacePressure = issueCodes.has('disk_free_critical')
    || issueCodes.has('disk_free_warn')
    || issueCodes.has('recording_paused')
    || issueCodes.has('protected_buffer_critical')
    || issueCodes.has('protected_buffer_warn')
    || issueCodes.has('protected_disk_critical')
    || issueCodes.has('protected_disk_warn');
  const hasRecorderFault = issueCodes.has('recorder_offline')
    || issueCodes.has('recorder_stale')
    || [...issueCodes].some(c => c.startsWith('camera_worker_inactive:'));

  const isCrit = health.level === 'critical';
  const prefix = isCrit ? '🚨' : '⚠️';

  let title;
  let headline;
  let snapshotLine = defaultSnapshotLine;
  let advice;

  if (hasStorageFault) {
    title = hasStorageIo
      ? (kind === 'escalated' ? '摄像头录像硬盘读写异常升级（严重）' : '摄像头录像硬盘读写异常（严重）')
      : (kind === 'escalated' ? '摄像头录像磁盘不可访问升级（严重）' : '摄像头录像磁盘未挂载或不可访问（严重）');
    headline = `${prefix} 老板，196 摄像头录像磁盘出现异常（严重），当前无法正常录像，请尽快排查：`;
    const faultDetail = hasStorageIo
      ? `读写异常（${m.storageIoError?.code || 'EIO'}）`
      : '未挂载或不可访问';
    snapshotLine = `当前状态：录像目录 ${storageDir} ${faultDetail}｜磁盘余量与录像统计暂不可信（配额 ${m.maxStorageGb} GB，底线 ${m.minFreeGb} GB）`;
    advice = hasStorageIo
      ? `建议操作：检查 196 录像硬盘（${storageDir}）电源、USB/SATA 连接及内核日志（journalctl -k），确认磁盘重新挂载且无 I/O 错误后重启 friday-cam-recorder。`
      : `建议操作：检查 196 录像盘挂载状态（mount / lsblk），确认 ${storageDir} 已正确挂载并可读写后重启 friday-cam-recorder。`;
  } else if (!hasSpacePressure && hasRecorderFault) {
    title = kind === 'escalated'
      ? '摄像头录制告警升级（严重）'
      : '摄像头录制服务异常（严重）';
    headline = `${prefix} 老板，196 摄像头录像服务异常（严重），当前可能正在漏录画面，请尽快检查：`;
    advice = `建议操作：在 196 上检查 friday-cam-recorder 服务状态与日志（systemctl --user status friday-cam-recorder），确认摄像头视频流及 ${storageDir} 正常后重启录制服务。`;
  } else {
    title = kind === 'escalated'
      ? '摄像头存储告警升级（严重）'
      : isCrit
        ? '摄像头存储严重告警'
        : '摄像头存储空间预警';
    headline = isCrit
      ? `${prefix} 老板，196 摄像头录像存储已接近不可用（严重），请尽快处理避免漏录珍贵画面：`
      : `${prefix} 老板，196 摄像头录像存储出现预警，建议提前清理或导出：`;
    advice = m.storagePaused || m.recorderRunning === false
      ? `建议操作：先释放 ${storageDir} 所在磁盘空间或取消部分已标记片段保护，并确认 friday-cam-recorder 恢复录像。`
      : '建议操作：前往监控「录像回放」按日期清理未标记片段，或导出已标记/收藏片段释放空间。';
  }

  const issueLines = health.issues.map(i => `- [${i.severity === 'critical' ? '严重' : '预警'}] ${i.summary}`);

  return {
    title,
    message: [headline, ...issueLines, '', snapshotLine, advice].join('\n'),
  };
}

/**
 * Level rank helper.
 * @param {StorageAlertLevel} level
 * @returns {number}
 */
function levelRank(level) {
  if (level === 'critical') return 2;
  if (level === 'warn') return 1;
  return 0;
}

/**
 * Evaluate transition between previous persisted alert state and fresh health snapshot.
 * Handles immediate escalation, new critical issue bypass, cooldown dedup, and recovery notification.
 *
 * @param {{
 *   health: CameraStorageHealth;
 *   prevState: StorageAlertState;
 *   alertConfig: StorageAlertConfig;
 *   nowMs?: number;
 *   force?: boolean;
 * }} input
 * @returns {{
 *   shouldNotify: boolean;
 *   kind: 'alert' | 'escalated' | 'repeat' | 'recovery' | 'manual' | 'silent';
 *   title: string;
 *   message: string;
 *   nextState: StorageAlertState;
 * }}
 */
export function evaluateStorageAlertTransition(input) {
  const nowMs = input.nowMs ?? Date.now();
  const { health, prevState, alertConfig, force = false } = input;
  const currentCodes = health.issues.map(i => i.code);
  const currentCriticalCodes = health.issues.filter(i => i.severity === 'critical').map(i => i.code);
  const prevAlertCodes = new Set(prevState.lastAlertCodes ?? []);
  const cooldownMs = Math.max(5, alertConfig.repeatCooldownMinutes) * 60_000;

  if (force) {
    const formatted = formatStorageAlertMessage(health, 'manual');
    return {
      shouldNotify: true,
      kind: 'manual',
      title: formatted.title,
      message: formatted.message,
      nextState: {
        ...prevState,
        level: health.level,
        issueCodes: currentCodes,
        lastCheckedAt: nowMs,
        lastSummary: formatted.message.split('\n')[0] || '',
      },
    };
  }

  if (!alertConfig.enabled) {
    return {
      shouldNotify: false,
      kind: 'silent',
      title: '摄像头存储告警已关闭',
      message: '',
      nextState: {
        ...prevState,
        level: health.level,
        issueCodes: currentCodes,
        lastCheckedAt: nowMs,
      },
    };
  }

  // Recovery transition: previously alerted warn/critical -> now ok
  if (health.level === 'ok') {
    const hadActiveAlert = prevState.lastAlertLevel !== 'ok';
    const shouldNotify = hadActiveAlert && alertConfig.notifyRecovery;
    const formatted = formatStorageAlertMessage(health, 'recovery');
    return {
      shouldNotify,
      kind: shouldNotify ? 'recovery' : 'silent',
      title: formatted.title,
      message: shouldNotify ? formatted.message : '',
      nextState: {
        ...prevState,
        level: 'ok',
        issueCodes: [],
        lastAlertLevel: 'ok',
        lastAlertCodes: [],
        lastCheckedAt: nowMs,
        ...(shouldNotify ? { lastRecoveryAt: nowMs, lastSummary: formatted.title } : {}),
      },
    };
  }

  // Active warn or critical
  const prevRank = levelRank(prevState.lastAlertLevel);
  const currRank = levelRank(health.level);
  const hasNewCriticalIssue = currentCriticalCodes.some(c => !prevAlertCodes.has(c));
  const cooldownElapsed = prevState.lastAlertAt <= 0 || (nowMs - prevState.lastAlertAt) >= cooldownMs;

  /** @type {'alert' | 'escalated' | 'repeat' | 'silent'} */
  let kind = 'silent';
  if (prevRank === 0) {
    kind = 'alert';
  } else if (currRank > prevRank || hasNewCriticalIssue) {
    kind = 'escalated';
  } else if (cooldownElapsed) {
    kind = 'repeat';
  }

  const shouldNotify = kind !== 'silent';
  const formatted = formatStorageAlertMessage(health, kind !== 'silent' ? kind : 'alert');
  return {
    shouldNotify,
    kind,
    title: formatted.title,
    message: shouldNotify ? formatted.message : '',
    nextState: {
      level: health.level,
      issueCodes: currentCodes,
      lastCheckedAt: nowMs,
      lastRecoveryAt: prevState.lastRecoveryAt,
      lastAlertAt: shouldNotify ? nowMs : prevState.lastAlertAt,
      lastAlertLevel: shouldNotify ? health.level : prevState.lastAlertLevel,
      lastAlertCodes: shouldNotify ? currentCodes : prevState.lastAlertCodes,
      alertCount: shouldNotify ? prevState.alertCount + 1 : prevState.alertCount,
      lastSummary: shouldNotify ? (health.issues[0]?.summary || formatted.title) : prevState.lastSummary,
    },
  };
}
