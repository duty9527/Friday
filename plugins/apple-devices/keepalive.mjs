import { join } from 'node:path';
import { readJsonSafe, writeJsonAtomic } from '../_shared/config-store.mjs';
import { runAction } from './index.mjs';
import { passiveRefreshDue } from './maintenance.mjs';

export const NETWORK_NOT_READY_BACKOFF_MS = [5_000, 10_000, 20_000, 60_000, 180_000, 480_000, 900_000];
export const TRANSIENT_FAILURE_BACKOFF_MS = [15_000, 60_000, 180_000, 480_000, 900_000];

const NETWORK_NOT_READY_CODES = new Set([
  'EAI_AGAIN',
  'EAI_NONAME',
  'ENOTFOUND',
  'ENETUNREACH',
  'ENETDOWN',
  'EHOSTUNREACH',
  'ECONNREFUSED',
]);

/**
 * Detect local network/DNS readiness errors (common immediately after boot before DHCP finishes).
 * @param {Record<string, any> | undefined} lastError
 * @param {string | undefined} message
 * @returns {boolean}
 */
export function isNetworkNotReadyError(lastError, message) {
  const code = String(lastError?.code ?? '').trim().toUpperCase();
  if (NETWORK_NOT_READY_CODES.has(code)) return true;
  const text = `${String(lastError?.message ?? '')} ${String(message ?? '')}`;
  return /\b(EAI_AGAIN|EAI_NONAME|ENOTFOUND|ENETUNREACH|ENETDOWN|EHOSTUNREACH|ECONNREFUSED)\b|network is unreachable/i.test(text);
}

/**
 * Compute the worker loop sleep duration so fast retries wake right after `nextRetryAt`
 * while keeping heartbeat writes at most `maxSleepMs` (default 30s) apart.
 * @param {number | null | undefined} nextRetryAt
 * @param {number} [nowMs]
 * @param {number} [maxSleepMs]
 * @returns {number}
 */
export function computeKeepaliveSleepMs(nextRetryAt, nowMs = Date.now(), maxSleepMs = 30_000) {
  if (typeof nextRetryAt === 'number' && Number.isFinite(nextRetryAt) && nextRetryAt > 0) {
    return Math.max(1_000, Math.min(maxSleepMs, Math.ceil(nextRetryAt - nowMs) + 250));
  }
  return maxSleepMs;
}

/**
 * One passive maintenance pass. Never request location, replay a password,
 * submit a code or retry a device action. Persist network backoff across restarts.
 * @param {string} dir
 * @param {import('../_shared/types.d.ts').PluginExecutionContext & { fetchFn?: typeof fetch }} [deps]
 */
export async function keepaliveTick(dir, deps = {}) {
  const now = deps.nowFn ?? Date.now;
  const sessionFile = join(dir, 'session.json');
  const statusFile = join(dir, 'keepalive.json');
  const session = readJsonSafe(sessionFile, null);
  const previous = readJsonSafe(statusFile, null);
  let failures = previous?.failures || 0;
  let retryAt = previous?.retryAt || 0;
  const lastGood = session?.lastFindMySuccessAt ?? session?.fmipContextUpdatedAt ?? 0;
  if (!session || lastGood > (previous?.lastGood ?? 0)) {
    failures = 0;
    retryAt = 0;
  }
  let result = 'idle';
  if (passiveRefreshDue(session, now()) && now() >= retryAt) {
    const response = await runAction('status', { refresh: true, locate: false }, {
      ...deps, pluginDataDir: dir, passiveWorker: true,
    });
    const data = /** @type {Record<string, any>} */ (response.data ?? {});
    if (response.ok || data.lastError?.code === 'FMIP_RECOVERING' || data.lastError?.code === 'AUTH_EXPIRED') {
      failures = 0;
      retryAt = 0;
      result = response.ok ? (data.skipped || data.fromCache ? 'deferred' : 'refreshed') : 'auth_rejected';
    } else {
      const schedule = isNetworkNotReadyError(data.lastError, response.message)
        ? NETWORK_NOT_READY_BACKOFF_MS
        : TRANSIENT_FAILURE_BACKOFF_MS;
      failures = Math.min(NETWORK_NOT_READY_BACKOFF_MS.length, failures + 1);
      retryAt = now() + schedule[Math.min(failures, schedule.length) - 1];
      result = 'transient_failure';
    }
  }
  const current = readJsonSafe(sessionFile, null);
  const status = {
    heartbeatAt: now(), failures, retryAt,
    lastGood: current?.lastFindMySuccessAt ?? current?.fmipContextUpdatedAt ?? 0,
    recoveryAttempts: current?.fmipRecovery?.failures ?? 0,
    nextRetryAt: retryAt || current?.fmipRecovery?.nextRetryAt || null,
    needsLoginAt: current?.fmipRecovery?.exhaustedAt ?? current?.expiredAt ?? null,
  };
  writeJsonAtomic(statusFile, status, { mode: 0o600 });
  return { result, ...status };
}
