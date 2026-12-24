#!/usr/bin/env node
import { setTimeout as sleep } from 'node:timers/promises';
import { ensurePrivateDir, resolvePluginPaths } from '../plugins/_shared/config-store.mjs';
import { computeKeepaliveSleepMs, keepaliveTick } from '../plugins/apple-devices/keepalive.mjs';

const { pluginDataDir } = resolvePluginPaths('apple-devices');
ensurePrivateDir(pluginDataDir);
const stop = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop.abort());

let lastAlert = null;
while (!stop.signal.aborted) {
  let sleepMs = 30_000;
  try {
    const status = await keepaliveTick(pluginDataDir, {
      signal: AbortSignal.any([stop.signal, AbortSignal.timeout(60_000)]),
    });
    sleepMs = computeKeepaliveSleepMs(status.nextRetryAt);
    if (status.result !== 'idle') {
      console.log('[apple-keepalive]', status.result, 'attempts', status.recoveryAttempts, 'nextRetryAt', status.nextRetryAt);
    }
    if (status.needsLoginAt && status.needsLoginAt !== lastAlert) {
      console.warn('[apple-keepalive] Find My requires interactive login');
    }
    lastAlert = status.needsLoginAt;
  } catch {
    if (!stop.signal.aborted) console.error('[apple-keepalive] maintenance failed; retrying on next tick');
  }
  await sleep(sleepMs, undefined, { signal: stop.signal }).catch(() => {});
}
