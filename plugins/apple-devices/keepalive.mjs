import { join } from 'node:path';
import { readJsonSafe, writeJsonAtomic } from '../_shared/config-store.mjs';
import { runAction } from './index.mjs';
import { passiveRefreshDue } from './maintenance.mjs';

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
      failures = Math.min(4, failures + 1);
      retryAt = now() + [60_000, 180_000, 480_000, 900_000][failures - 1];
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
