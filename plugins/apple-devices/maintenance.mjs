import { AsyncLocalStorage } from 'node:async_hooks';
import { closeSync, constants, openSync, writeSync, lstatSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';

// SQLite's OS lock is released even on a crash. No cookies or other data enter the DB.
/**
 * @template T
 * @param {string} dir
 * @param {AbortSignal | undefined} signal
 * @param {() => Promise<T>} work
 */
export async function withAppleSessionLock(dir, signal, work) {
  const db = new DatabaseSync(join(dir, 'session-lock.sqlite'));
  try {
    const deadline = Date.now() + 20_000;
    for (;;) {
      signal?.throwIfAborted();
      try {
        db.exec('BEGIN IMMEDIATE');
        break;
      } catch (err) {
        if (err.errcode !== 5 || Date.now() >= deadline) throw err;
        await sleep(100, undefined, { signal });
      }
    }
    return await work();
  } finally {
    db.close();
  }
}

/** @type {AsyncLocalStorage<string>} */
export const diagnosticDirectory = new AsyncLocalStorage();
const stages = new Map([
  ['accountLogin', 'account_login'], ['validate', 'validate'],
  ['initClient', 'fmip_init'], ['refreshClient', 'fmip_refresh'],
]);

// Strict allowlist: never write the URL, query, headers, body or exception text.
/** @param {string} url @param {number} status */
export function logRenewalStep(url, status) {
  const dir = diagnosticDirectory.getStore();
  if (!dir) return;
  try {
    const stage = stages.get(new URL(url).pathname.split('/').pop());
    if (!stage) return;
    const file = join(dir, 'renewal.log');
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (st && !st.isFile()) return;
    if (st && st.size > 128 * 1024) renameSync(file, file + '.previous');
    const result = Number.isInteger(status) && status > 0 ? status : 'network_error';
    const fd = openSync(file, constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    try {
      writeSync(fd, `${new Date().toISOString()} stage=${stage} http=${result}\n`);
    } finally {
      closeSync(fd);
    }
  } catch { /* diagnostics never block session renewal */ }
}

/** @param {Record<string, any>} session @param {number} now */
export function passiveRefreshDue(session, now) {
  if (session?.state !== 'authenticated' || session.fmipRecovery?.exhaustedAt) return false;
  if (session.fmipRecovery?.nextRetryAt) return now >= session.fmipRecovery.nextRetryAt;
  const lifespan = Number(session.fmipServerContext?.sessionLifespan);
  const interval = Math.max(180_000, Math.min(480_000, lifespan > 0 ? lifespan * 0.55 : 480_000));
  const last = session.fmipContextUpdatedAt || session.lastFindMySuccessAt || 0;
  return !last || now < last || now - last >= interval;
}
