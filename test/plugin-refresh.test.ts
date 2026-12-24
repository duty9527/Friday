import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  PLUGIN_REFRESH_INTERVALS,
  PluginRefreshScheduler,
  isBlePeerBusy,
  isFundMarketHours,
} from '../src/orchestrator/plugin-refresh.js';
import type { PluginManifest, PluginRunResult } from '../src/plugin.js';
import { Store } from '../src/store.js';

function withTmpHome(fn: (home: string) => Promise<void> | void): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'friday-plugin-refresh-'));
  return Promise.resolve(fn(home)).finally(() => {
    rmSync(home, { recursive: true, force: true });
  });
}

function makeManifests(home: string, enabledNames: string[]): PluginManifest[] {
  const enabledSet = new Set(enabledNames);
  return ['fund-tracker', 'miot', 'ninebot', 'netlea', 'laifen', 'apple-devices'].map(name => ({
    name,
    title: name,
    description: name,
    entry: 'index.mjs',
    entryPath: join(home, 'plugins', name, 'index.mjs'),
    dir: join(home, 'plugins', name),
    dataDir: join(home, 'plugins', name),
    enabled: enabledSet.has(name),
    runtime: 'in-process' as const,
    voiceFastpath: false,
    actions: ['status', 'dashboard'],
  }));
}

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, JSON.stringify(value, null, 2));
}

function seedFundDb(home: string, snapshotCreatedAt: number): void {
  const dir = join(home, 'plugins', 'fund-tracker');
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'funds.sqlite'));
  db.exec(`
    CREATE TABLE IF NOT EXISTS holdings (code TEXT PRIMARY KEY, name TEXT, cost REAL, shares REAL, last_nav REAL, last_nav_date TEXT);
    CREATE TABLE IF NOT EXISTS snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, date TEXT, total_cost REAL, total_asset REAL, daily_pnl REAL, total_pnl REAL, detail_json TEXT, created_at INTEGER);
    DELETE FROM holdings;
    DELETE FROM snapshots;
  `);
  db.prepare('INSERT INTO holdings VALUES (?, ?, ?, ?, ?, ?)').run('000001', '测试基金', 1000, 1000, 1.0, '2026-11-20');
  if (snapshotCreatedAt > 0) {
    db.prepare('INSERT INTO snapshots (kind, date, total_cost, total_asset, daily_pnl, total_pnl, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('status', '2026-11-20', 1000, 1010, 10, 10, '[]', snapshotCreatedAt);
  }
  db.close();
}

function seedNinebotDb(home: string, capturedAt: number, odometerKm: number, withTrip = true): void {
  const dir = join(home, 'plugins', 'ninebot');
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'ninebot.sqlite'));
  db.exec(`
    CREATE TABLE IF NOT EXISTS snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, sn TEXT, captured_at INTEGER, odometer_km REAL, payload_json TEXT);
    CREATE TABLE IF NOT EXISTS trips (sn TEXT, travel_id TEXT, end_time INTEGER, distance_km REAL);
    DELETE FROM snapshots;
    DELETE FROM trips;
  `);
  if (capturedAt > 0) {
    db.prepare('INSERT INTO snapshots (sn, captured_at, odometer_km, payload_json) VALUES (?, ?, ?, ?)')
      .run('NB-1', capturedAt, odometerKm, '{}');
  }
  if (withTrip) {
    db.prepare('INSERT INTO trips VALUES (?, ?, ?, ?)').run('NB-1', 'T1', Math.floor(capturedAt / 1000), 3.2);
  }
  db.close();
}

test('isFundMarketHours accurately covers A-share, HK, US evening/overnight, and off-hours in Asia/Shanghai', () => {
  // 2026-11-16 is Monday
  assert.equal(isFundMarketHours(Date.parse('2026-11-16T02:00:00+08:00')), false, 'Monday 02:00 (US Sun closed)');
  assert.equal(isFundMarketHours(Date.parse('2026-11-16T09:14:00+08:00')), false, 'Monday 09:14 before open');
  assert.equal(isFundMarketHours(Date.parse('2026-11-16T09:15:00+08:00')), true, 'Monday 09:15 A-share open');
  assert.equal(isFundMarketHours(Date.parse('2026-11-16T15:30:00+08:00')), true, 'Monday 15:30 HK trading');
  assert.equal(isFundMarketHours(Date.parse('2026-11-16T16:15:00+08:00')), true, 'Monday 16:15 HK close');
  assert.equal(isFundMarketHours(Date.parse('2026-11-16T19:00:00+08:00')), false, 'Monday 19:00 NAV disclosure off-hours');
  assert.equal(isFundMarketHours(Date.parse('2026-11-16T21:00:00+08:00')), true, 'Monday 21:00 US pre/open');
  // 2026-11-17 is Tuesday
  assert.equal(isFundMarketHours(Date.parse('2026-11-17T02:00:00+08:00')), true, 'Tuesday 02:00 US overnight');
  // 2026-11-21 is Saturday
  assert.equal(isFundMarketHours(Date.parse('2026-11-21T02:00:00+08:00')), true, 'Saturday 02:00 Friday night US session');
  assert.equal(isFundMarketHours(Date.parse('2026-11-21T05:01:00+08:00')), false, 'Saturday 05:01 after US close');
  // 2026-11-22 is Sunday
  assert.equal(isFundMarketHours(Date.parse('2026-11-22T10:00:00+08:00')), false, 'Sunday off-hours');
});

test('PluginRefreshScheduler skips unconfigured, unauthenticated, and disabled plugins with zero calls', async () => {
  await withTmpHome(async home => {
    const calls: Array<{ plugin: string; action: string; args: Record<string, unknown> }> = [];
    // Pending 2FA / expired Apple account + empty ninebot config + non-linux netlea -> none eligible
    writeJson(join(home, 'plugins', 'apple-devices', 'session.json'), { state: 'expired' });
    writeJson(join(home, 'plugins', 'ninebot', 'config.json'), { username: '', password: '' });
    writeJson(join(home, 'plugins', 'miot', 'config.json'), { routerSsh: '' });
    writeJson(join(home, 'plugins', 'netlea', 'config.json'), { targetMac: 'AA:BB:CC:DD:EE:FF' });

    let now = Date.parse('2026-11-16T10:00:00+08:00');
    const ac = new AbortController();
    const scheduler = new PluginRefreshScheduler({
      home,
      mode: 'real',
      closingSignal: ac.signal,
      isClosing: () => false,
      enabled: true,
      nowFn: () => now,
      platform: 'darwin', // netlea disabled on non-linux
      initialDelayMs: 0,
      checkIntervalMs: 0,
      staggerMs: 0,
      listPluginsFn: h => makeManifests(h, ['fund-tracker', 'miot', 'ninebot', 'apple-devices']),
      runPluginFn: async (_h, plugin, action = 'status', args = {}) => {
        calls.push({ plugin, action, args });
        return { ok: true, plugin, action, notify: false, message: 'ok' };
      },
    });

    scheduler.tick();
    await scheduler.awaitSettled();
    now += 60_000;
    scheduler.tick();
    await scheduler.awaitSettled();

    assert.equal(calls.length, 0);
  });
});

test('PluginRefreshScheduler enforces tiered intervals, disk freshness reuse, and ninebot trips follow-up', async () => {
  await withTmpHome(async home => {
    // 2026-11-16 10:00 +08:00 (Monday market hours)
    let now = Date.parse('2026-11-16T10:00:00+08:00');

    // Seed fund-tracker fresh 30s ago -> not due yet; ninebot fresh 10m ago -> not due yet;
    // miot hub fresh 3m ago, live missing -> miot live due; apple fresh 30m ago -> not due yet; netlea fresh 5m ago -> not due
    seedFundDb(home, now - 30_000);
    writeJson(join(home, 'plugins', 'miot', 'config.json'), { routerSsh: 'root@192.0.2.1' });
    writeJson(join(home, 'plugins', 'miot', 'hub-cache.json'), {
      fetchedAt: now - 3 * 60_000,
      hotDataFetchedAt: now - 3 * 60_000,
      devices: [],
    });
    writeJson(join(home, 'plugins', 'ninebot', 'session.json'), { accessToken: 'tok' });
    seedNinebotDb(home, now - 10 * 60_000, 100.0, true);
    writeJson(join(home, 'plugins', 'netlea', 'config.json'), { targetMac: '11:22:33:44:55:66' });
    writeJson(join(home, 'plugins', 'netlea', 'last-state.json'), {
      updatedAt: now - 5 * 60_000,
      schedule: { trips: [] },
    });
    writeJson(join(home, 'plugins', 'apple-devices', 'session.json'), { state: 'authenticated' });
    writeJson(join(home, 'plugins', 'apple-devices', 'devices-cache.json'), {
      fetchedAt: now - 30 * 60_000,
      entries: [],
    });

    const calls: Array<{ plugin: string; action: string; args: Record<string, unknown> }> = [];
    const ac = new AbortController();
    let ninebotOdo = 100.0;

    const scheduler = new PluginRefreshScheduler({
      home,
      mode: 'real',
      closingSignal: ac.signal,
      isClosing: () => false,
      enabled: true,
      nowFn: () => now,
      platform: 'linux',
      initialDelayMs: 0,
      checkIntervalMs: 0,
      staggerMs: 5_000,
      listPluginsFn: h => makeManifests(h, ['fund-tracker', 'miot', 'ninebot', 'netlea', 'apple-devices']),
      runPluginFn: async (_h, plugin, action = 'status', args = {}): Promise<PluginRunResult> => {
        calls.push({ plugin, action, args });
        if (plugin === 'ninebot' && action === 'dashboard') {
          return {
            ok: true,
            plugin,
            action,
            notify: false,
            message: 'ok',
            data: {
              config: { effectiveBackend: 'account' },
              snapshot: { odometerKm: ninebotOdo },
            },
          };
        }
        return { ok: true, plugin, action, notify: false, message: 'ok' };
      },
    });

    // 1. Only miot live is due (liveFetchedAt missing)
    scheduler.tick();
    await scheduler.awaitSettled();
    assert.deepEqual(calls.map(c => [c.plugin, c.action, c.args]), [
      ['miot', 'devices', { refresh: true, live: true, silent: true }],
    ]);

    // 2. Advance 2 min (10:02): fund-tracker market-hours 2m interval is due! (now - (T0-30s) = 2m30s >= 2m)
    now += 2 * 60_000;
    scheduler.tick();
    await scheduler.awaitSettled();
    assert.deepEqual(calls.at(-1), {
      plugin: 'fund-tracker',
      action: 'dashboard',
      args: { refresh: true, silent: true },
    });

    // 3. Advance to 10:11:50: miot hub 10m interval is due (while live 30m is NOT due yet)
    now += 10 * 60_000 - 10_000; // 10:11:50 -> miot live was at 10:00, so +11m50s < 30m, >= 10m
    seedFundDb(home, now - 10_000);
    scheduler.tick();
    await scheduler.awaitSettled();
    assert.deepEqual(calls.at(-1), {
      plugin: 'miot',
      action: 'devices',
      args: { refresh: true, live: false, silent: true },
    });

    // 4. Advance to 10:21 (ninebot was at T0-10m = 09:50 -> now 31m old, and odometer increased!)
    now = Date.parse('2026-11-16T10:21:00+08:00');
    seedFundDb(home, now - 10_000);
    ninebotOdo = 104.5; // increased > 0.05km -> triggers trips follow-up!
    scheduler.tick();
    await scheduler.awaitSettled();
    assert.deepEqual(calls.slice(-2), [
      { plugin: 'ninebot', action: 'dashboard', args: { refresh: true, limit: 16, silent: true } },
      { plugin: 'ninebot', action: 'trips', args: { silent: true } },
    ]);

    // 5. Advance to 10:26 (netlea was at T0-5m = 09:55 -> 31m old -> due with minimal:false even when schedule exists)
    now = Date.parse('2026-11-16T10:26:00+08:00');
    seedFundDb(home, now - 10_000);
    writeJson(join(home, 'plugins', 'miot', 'hub-cache.json'), {
      fetchedAt: now - 5 * 60_000,
      hotDataFetchedAt: now - 5 * 60_000,
      liveFetchedAt: now - 25 * 60_000,
      devices: [],
    });
    scheduler.tick();
    await scheduler.awaitSettled();
    assert.deepEqual(calls.at(-1), {
      plugin: 'netlea',
      action: 'status',
      args: { minimal: false, silent: true },
    });

    // 6. Advance to 10:31 (apple was at T0-30m = 09:30 -> 61m old -> due!)
    now = Date.parse('2026-11-16T10:31:00+08:00');
    seedFundDb(home, now - 10_000);
    writeJson(join(home, 'plugins', 'miot', 'hub-cache.json'), {
      fetchedAt: now,
      hotDataFetchedAt: now,
      liveFetchedAt: now,
      devices: [],
    });
    scheduler.tick();
    await scheduler.awaitSettled();
    assert.deepEqual(calls.at(-1), {
      plugin: 'apple-devices',
      action: 'status',
      args: { refresh: true, silent: true },
    });

    // 7. Off-hours fund-tracker check: at 19:00 (off-hours), 15-min-old snapshot is NOT due (< 30m),
    // and becomes due at 31m!
    now = Date.parse('2026-11-16T19:00:00+08:00');
    seedFundDb(home, now - 15 * 60_000);
    // Keep other plugins fresh
    writeJson(join(home, 'plugins', 'miot', 'hub-cache.json'), { fetchedAt: now, hotDataFetchedAt: now, liveFetchedAt: now, devices: [] });
    seedNinebotDb(home, now, 104.5, true);
    writeJson(join(home, 'plugins', 'netlea', 'last-state.json'), { updatedAt: now, schedule: { trips: [] } });
    writeJson(join(home, 'plugins', 'apple-devices', 'devices-cache.json'), { fetchedAt: now, entries: [] });

    const countBeforeOffHours = calls.length;
    scheduler.tick();
    await scheduler.awaitSettled();
    assert.equal(calls.length, countBeforeOffHours, 'off-hours 15m fund snapshot must not refresh (< 30m)');

    now += 16 * 60_000; // total 31m since fund snapshot
    writeJson(join(home, 'plugins', 'miot', 'hub-cache.json'), { fetchedAt: now, hotDataFetchedAt: now, liveFetchedAt: now, devices: [] });
    scheduler.tick();
    await scheduler.awaitSettled();
    assert.equal(calls.length, countBeforeOffHours + 1);
    assert.equal(calls.at(-1)?.plugin, 'fund-tracker');
  });
});

test('PluginRefreshScheduler defers netlea when BLE peer is active and applies exponential failure backoff', async () => {
  await withTmpHome(async home => {
    let now = Date.now();
    writeJson(join(home, 'plugins', 'netlea', 'config.json'), { targetMac: '11:22:33:44:55:66' });
    writeJson(join(home, 'plugins', 'health-scale', 'live-session.json'), { phase: 'measuring', updatedAt: now });

    assert.equal(isBlePeerBusy(home, now), true);

    let shouldFail = true;
    const calls: string[] = [];
    const ac = new AbortController();
    const scheduler = new PluginRefreshScheduler({
      home,
      mode: 'real',
      closingSignal: ac.signal,
      isClosing: () => false,
      enabled: true,
      nowFn: () => now,
      platform: 'linux',
      initialDelayMs: 0,
      checkIntervalMs: 0,
      staggerMs: 0,
      listPluginsFn: h => makeManifests(h, ['netlea']),
      runPluginFn: async (_h, plugin, action = 'status') => {
        calls.push(`${plugin}:${action}`);
        if (shouldFail) {
          return { ok: false, plugin, action, notify: false, message: 'ble timeout' };
        }
        return { ok: true, plugin, action, notify: false, message: 'ok' };
      },
    });

    // 1. Busy health-scale defers netlea by 60s WITHOUT recording a failure
    scheduler.tick();
    await scheduler.awaitSettled();
    assert.equal(calls.length, 0);
    assert.equal(scheduler.status().entries.netlea?.consecutiveFailures, 0);
    assert.equal(scheduler.status().entries.netlea?.deferredUntil, now + PLUGIN_REFRESH_INTERVALS.bleDeferMs);

    // 2. Peer clears, still within 60s defer -> wait; after 60s -> runs and fails once (5m backoff)
    writeJson(join(home, 'plugins', 'health-scale', 'live-session.json'), { phase: 'completed', updatedAt: now });
    now += 30_000;
    scheduler.tick();
    await scheduler.awaitSettled();
    assert.equal(calls.length, 0);

    now += 31_000;
    scheduler.tick();
    await scheduler.awaitSettled();
    assert.equal(calls.length, 1);
    assert.equal(scheduler.status().entries.netlea?.consecutiveFailures, 1);
    assert.equal(scheduler.status().entries.netlea?.nextRetryAt, now + 5 * 60_000);

    // 3. Before 5m backoff -> skipped; at 5m -> runs & fails again (10m backoff)
    now += 4 * 60_000;
    scheduler.tick();
    await scheduler.awaitSettled();
    assert.equal(calls.length, 1);

    now += 60_000;
    scheduler.tick();
    await scheduler.awaitSettled();
    assert.equal(calls.length, 2);
    assert.equal(scheduler.status().entries.netlea?.consecutiveFailures, 2);
    assert.equal(scheduler.status().entries.netlea?.nextRetryAt, now + 10 * 60_000);

    // 4. Recovery resets failure counter
    shouldFail = false;
    now += 10 * 60_000;
    scheduler.tick();
    await scheduler.awaitSettled();
    assert.equal(calls.length, 3);
    assert.equal(scheduler.status().entries.netlea?.consecutiveFailures, 0);
    assert.equal(scheduler.status().entries.netlea?.nextRetryAt, 0);

    // 5. Stale BLE session file (older than 90s) no longer blocks netlea
    const oldSec = (now - 120_000) / 1000;
    writeJson(join(home, 'plugins', 'health-scale', 'live-session.json'), { phase: 'measuring' });
    utimesSync(join(home, 'plugins', 'health-scale', 'live-session.json'), oldSec, oldSec);
    assert.equal(isBlePeerBusy(home, now), false);
  });
});

test('PluginRefreshScheduler enforces single-flight sequential execution and clean abort on shutdown', async () => {
  await withTmpHome(async home => {
    const now = Date.now();
    writeJson(join(home, 'plugins', 'miot', 'config.json'), { routerSsh: 'root@192.0.2.1' });
    writeJson(join(home, 'plugins', 'apple-devices', 'session.json'), { state: 'authenticated' });

    let releaseFirst!: () => void;
    let firstAborted = false;
    const inFlight: string[] = [];
    const ac = new AbortController();
    let closing = false;

    const scheduler = new PluginRefreshScheduler({
      home,
      mode: 'real',
      closingSignal: ac.signal,
      isClosing: () => closing,
      enabled: true,
      nowFn: () => now,
      initialDelayMs: 0,
      checkIntervalMs: 0,
      staggerMs: 0,
      listPluginsFn: h => makeManifests(h, ['miot', 'apple-devices']),
      runPluginFn: async (_h, plugin, action = 'status', _args, _timeout, opts) => {
        inFlight.push(plugin);
        await new Promise<void>(resolve => {
          releaseFirst = resolve;
          opts?.signal?.addEventListener('abort', () => {
            firstAborted = true;
            resolve();
          }, { once: true });
        });
        return { ok: true, plugin, action, notify: false, message: 'done' };
      },
    });

    scheduler.tick();
    scheduler.tick(); // second tick while active must not spawn concurrent job
    assert.deepEqual(inFlight, ['miot']);
    assert.equal(scheduler.status().activePlugin, 'miot');

    closing = true;
    ac.abort(new Error('shutdown'));
    releaseFirst();
    await scheduler.awaitSettled();
    assert.equal(firstAborted, true);
    assert.equal(scheduler.status().activePlugin, null);
  });
});

test('PluginRefreshScheduler runs laifen maintenance on pending outbox or autoWakeSync recovery, and isBlePeerBusy honors reconnecting', async () => {
  await withTmpHome(async home => {
    let now = Date.now();
    const laifenDir = join(home, 'plugins', 'laifen');

    // 1. isBlePeerBusy detects laifen live-session and watch-state in 'reconnecting' phase
    writeJson(join(laifenDir, 'live-session.json'), { phase: 'reconnecting', updatedAt: now });
    assert.equal(isBlePeerBusy(home, now), true);
    writeJson(join(laifenDir, 'live-session.json'), { phase: 'completed', updatedAt: now });
    assert.equal(isBlePeerBusy(home, now), false);

    writeJson(join(laifenDir, 'watch-state.json'), { phase: 'reconnecting', updatedAt: now });
    assert.equal(isBlePeerBusy(home, now), true);
    writeJson(join(laifenDir, 'watch-state.json'), { phase: 'watching', updatedAt: now });
    assert.equal(isBlePeerBusy(home, now), false);

    // 2. Clean idle laifen triggers zero refresh calls
    const calls: Array<{ plugin: string; action: string }> = [];
    const ac = new AbortController();
    const scheduler = new PluginRefreshScheduler({
      home,
      mode: 'real',
      closingSignal: ac.signal,
      isClosing: () => false,
      enabled: true,
      nowFn: () => now,
      platform: 'linux',
      initialDelayMs: 0,
      checkIntervalMs: 0,
      staggerMs: 0,
      listPluginsFn: h => makeManifests(h, ['laifen']),
      runPluginFn: async (_h, plugin, action = 'status') => {
        calls.push({ plugin, action });
        return { ok: true, plugin, action, notify: false, message: 'ok' };
      },
    });
    scheduler.tick();
    await scheduler.awaitSettled();
    assert.equal(calls.length, 0);

    // 3. Pending watch-outbox event triggers laifen/status
    writeJson(join(laifenDir, 'watch-outbox', 'ev-001.json'), { eventId: 'ev-001', kind: 'session' });
    scheduler.tick();
    await scheduler.awaitSettled();
    assert.deepEqual(calls, [{ plugin: 'laifen', action: 'status' }]);

    // 4. autoWakeSync enabled with stopped watch-state triggers recovery after maintenance interval
    rmSync(join(laifenDir, 'watch-outbox', 'ev-001.json'));
    writeJson(join(laifenDir, 'config.json'), { autoWakeSync: true });
    writeJson(join(laifenDir, 'watch-state.json'), { phase: 'stopped', pid: null });
    now += PLUGIN_REFRESH_INTERVALS.laifenMaintenanceMs;
    scheduler.tick();
    await scheduler.awaitSettled();
    assert.deepEqual(calls, [
      { plugin: 'laifen', action: 'status' },
      { plugin: 'laifen', action: 'status' },
    ]);
  });
});

test('PluginRefreshScheduler runs 8m passive apple keepalive without waking GPS, prioritizes 60m active locate, backs off failures, and stops when expired', async () => {
  await withTmpHome(async home => {
    let now = Date.parse('2026-11-23T10:00:00+08:00');
    const appleDir = join(home, 'plugins', 'apple-devices');
    writeJson(join(appleDir, 'session.json'), {
      state: 'authenticated',
      fmipServerContext: { sessionLifespan: 900_000 },
      fmipContextUpdatedAt: now - 8 * 60_000,
    });
    writeJson(join(appleDir, 'devices-cache.json'), {
      fetchedAt: now - 8 * 60_000,
      locatedAt: now - 20 * 60_000,
      entries: [],
    });

    let failNext = false;
    const calls: Array<{ plugin: string; action: string; args: Record<string, unknown> }> = [];
    const ac = new AbortController();
    const scheduler = new PluginRefreshScheduler({
      home,
      mode: 'real',
      closingSignal: ac.signal,
      isClosing: () => false,
      enabled: true,
      nowFn: () => now,
      platform: 'linux',
      initialDelayMs: 0,
      checkIntervalMs: 0,
      staggerMs: 0,
      listPluginsFn: h => makeManifests(h, ['apple-devices']),
      runPluginFn: async (_h, plugin, action = 'status', args = {}): Promise<PluginRunResult> => {
        calls.push({ plugin, action, args });
        if (failNext) {
          failNext = false;
          return { ok: false, plugin, action, notify: false, message: 'transient error' };
        }
        return { ok: true, plugin, action, notify: false, message: 'ok' };
      },
    });

    // 1. At 8m keepalive age & 20m locate age -> passive keepalive (locate: false)
    scheduler.tick();
    await scheduler.awaitSettled();
    assert.deepEqual(calls.at(-1), {
      plugin: 'apple-devices',
      action: 'status',
      args: { refresh: true, locate: false, silent: true },
    });

    // 2. +5m (only 5m since keepalive, 25m since locate) -> fires nothing
    const callsAfterKeepalive = calls.length;
    now += 5 * 60_000;
    scheduler.tick();
    await scheduler.awaitSettled();
    assert.equal(calls.length, callsAfterKeepalive);

    // 3. Advance to 60m since initial locatedAt -> active refresh (prioritized over keepalive)
    now += 35 * 60_000; // total 60m since locatedAt (T0 - 20m -> T0 + 40m)
    scheduler.tick();
    await scheduler.awaitSettled();
    assert.deepEqual(calls.at(-1), {
      plugin: 'apple-devices',
      action: 'status',
      args: { refresh: true, silent: true },
    });

    // 4. Failure on next keepalive triggers 5m failure backoff, then 10m on 2nd failure
    now += 8 * 60_000;
    failNext = true;
    scheduler.tick();
    await scheduler.awaitSettled();
    assert.equal(scheduler.status().entries['apple-devices']?.consecutiveFailures, 1);
    assert.equal(scheduler.status().entries['apple-devices']?.nextRetryAt, now + 5 * 60_000);

    now += 4 * 60_000;
    const countBeforeBackoff = calls.length;
    scheduler.tick();
    await scheduler.awaitSettled();
    assert.equal(calls.length, countBeforeBackoff);

    now += 60_000;
    failNext = true;
    scheduler.tick();
    await scheduler.awaitSettled();
    assert.equal(calls.length, countBeforeBackoff + 1);
    assert.equal(scheduler.status().entries['apple-devices']?.consecutiveFailures, 2);
    assert.equal(scheduler.status().entries['apple-devices']?.nextRetryAt, now + 10 * 60_000);

    // 5. Once session transitions to expired, scheduler stops attempting even after backoff
    writeJson(join(appleDir, 'session.json'), { state: 'expired' });
    now += 60 * 60_000;
    scheduler.tick();
    await scheduler.awaitSettled();
    assert.equal(calls.length, countBeforeBackoff + 1);
  });
});

test('Apple passive worker heartbeat suppresses duplicate refresh and stale heartbeat restores fallback', async () => {
  await withTmpHome(async home => {
    let now = Date.now();
    const dir = join(home, 'plugins', 'apple-devices');
    const session = { state: 'authenticated', fmipServerContext: { sessionLifespan: 900_000 }, fmipContextUpdatedAt: now - 500_000 };
    writeJson(join(dir, 'session.json'), session);
    writeJson(join(dir, 'devices-cache.json'), { locatedAt: now - 100_000 });
    writeJson(join(dir, 'keepalive.json'), { heartbeatAt: now });
    const calls: unknown[] = [];
    const scheduler = new PluginRefreshScheduler({
      home, mode: 'real', enabled: true, closingSignal: new AbortController().signal,
      isClosing: () => false, nowFn: () => now, initialDelayMs: 0, checkIntervalMs: 0, staggerMs: 0,
      listPluginsFn: h => makeManifests(h, ['apple-devices']),
      runPluginFn: async (_h, plugin, action = 'status', args = {}) => {
        calls.push(args);
        return { ok: true, notify: false, message: '', plugin, action };
      },
    });
    scheduler.tick();
    await scheduler.awaitSettled();
    assert.equal(calls.length, 0);
    now += 110_000;
    scheduler.tick();
    await scheduler.awaitSettled();
    assert.deepEqual(calls, [{ refresh: true, locate: false, silent: true }]);
    writeJson(join(dir, 'session.json'), { ...session, fmipRecovery: { exhaustedAt: now } });
    assert.equal(scheduler.appleNeedsLogin(), true);
    writeJson(join(dir, 'session.json'), { state: 'pending_2fa' });
    assert.equal(scheduler.appleNeedsLogin(), false);
  });
});

test('PluginRefreshScheduler sends deduplicated WeChat-first / Telegram-fallback IM alert when Apple Find My requires login', async () => {
  await withTmpHome(async home => {
    let now = Date.parse('2026-12-24T13:30:20+08:00');
    const dir = join(home, 'plugins', 'apple-devices');
    const store = new Store(home);
    try {
      store.saveImChannel({
        id: 'wechat-main',
        platform: 'wechat',
        name: '微信',
        enabled: true,
        notifyAll: true,
        botToken: 'wx-tok',
        defaultTarget: 'wx-boss',
        allowedSenders: ['wx-boss'],
        contextTokens: { 'wx-boss': 'fresh-ctx' },
        contextTokenUpdatedAt: { 'wx-boss': now - 60_000 },
        inboundCount: 0,
        outboundCount: 0,
        createdAt: now,
        updatedAt: now,
      });
      store.saveImChannel({
        id: 'tg-main',
        platform: 'telegram',
        name: 'Livis',
        enabled: true,
        notifyAll: false,
        botToken: '123456:TESTTOKEN',
        accountId: '@livis_duty_bot',
        defaultTarget: '5094804721',
        allowedSenders: [],
        inboundCount: 0,
        outboundCount: 0,
        createdAt: now,
        updatedAt: now,
      });

      let outboundCalls = 0;
      const makeScheduler = (enabledPlugins = ['apple-devices']) => new PluginRefreshScheduler({
        home,
        store,
        mode: 'real',
        enabled: true,
        closingSignal: new AbortController().signal,
        isClosing: () => false,
        notifyOutbound: () => { outboundCalls += 1; },
        nowFn: () => now,
        initialDelayMs: 0,
        checkIntervalMs: 0,
        staggerMs: 0,
        listPluginsFn: h => makeManifests(h, enabledPlugins),
        runPluginFn: async (_h, plugin, action = 'status') => ({
          ok: true,
          notify: false,
          message: '',
          plugin,
          action,
        }),
      });

      // 1. Recovering state (no exhaustedAt yet) -> must NOT send IM alert
      writeJson(join(dir, 'session.json'), {
        state: 'authenticated',
        appleId: 'alice99@icloud.com',
        lastFindMySuccessAt: now - 38 * 60_000,
        fmipRecovery: { failures: 2, scope: 'findmy', nextRetryAt: now + 180_000 },
      });
      writeJson(join(dir, 'keepalive.json'), { heartbeatAt: now });
      const scheduler = makeScheduler();
      scheduler.tick();
      await scheduler.awaitSettled();
      assert.equal(outboundCalls, 0);

      // 2. Recovery exhausted -> sends exactly 1 WeChat-first IM alert with masked Apple ID & diagnostics
      const exhaustedAt = now - 7_000;
      writeJson(join(dir, 'session.json'), {
        state: 'authenticated',
        appleId: 'alice99@icloud.com',
        lastFindMySuccessAt: Date.parse('2026-12-24T12:51:55+08:00'),
        fmipRecovery: { failures: 4, scope: 'findmy', exhaustedAt },
        lastError: { at: exhaustedAt, action: 'devices', stage: 'fmip_init', code: 'AUTH_EXPIRED', status: 450, message: 'err' },
      });
      scheduler.tick();
      await scheduler.awaitSettled();
      assert.equal(outboundCalls, 1);

      const firstReply = store.conversation.history(undefined, 10).items.find(m => m.role === 'assistant');
      assert.ok(firstReply, 'expected persisted assistant alert message');
      assert.equal(firstReply.origin?.channel, 'wechat');
      assert.equal(firstReply.origin?.channelId, 'wechat-main');
      assert.equal(firstReply.origin?.conversationId, 'wx-boss');
      assert.match(firstReply.text, /Apple 查找需要重新登录/);
      assert.match(firstReply.text, /a\*\*\*9@icloud\.com/);
      assert.equal(firstReply.text.includes('alice99@icloud.com'), false, 'raw Apple ID must be masked');
      assert.match(firstReply.text, /fmip_init \(HTTP 450\)/);
      assert.match(firstReply.text, /12\/24 12:51/);

      // 3. Repeated ticks AND a fresh scheduler instance (simulating friday.service restart) must NOT duplicate
      now += 60_000;
      scheduler.tick();
      await scheduler.awaitSettled();
      const restarted = makeScheduler();
      restarted.tick();
      await restarted.awaitSettled();
      assert.equal(outboundCalls, 1);

      // 4. User re-logs in -> clears dedup state cleanly with zero alerts
      now += 60_000;
      writeJson(join(dir, 'session.json'), {
        state: 'authenticated',
        appleId: 'alice99@icloud.com',
        lastFindMySuccessAt: now,
        fmipContextUpdatedAt: now,
      });
      writeJson(join(dir, 'keepalive.json'), { heartbeatAt: now });
      restarted.tick();
      await restarted.awaitSettled();
      assert.equal(outboundCalls, 1);

      // 5. Disable WeChat & trigger a new expired incident -> falls back directly to Telegram private chat
      const wx = store.getImChannel('wechat-main');
      wx.enabled = false;
      store.saveImChannel(wx);
      now += 3_600_000;
      writeJson(join(dir, 'session.json'), {
        state: 'expired',
        appleId: 'alice99@icloud.com',
        expiredAt: now,
        lastError: { at: now, action: 'devices', stage: 'validate', code: 'AUTH_EXPIRED', status: 421, message: 'expired' },
      });
      restarted.tick();
      await restarted.awaitSettled();
      assert.equal(outboundCalls, 2);

      const tgReply = store.conversation.history(undefined, 20).items.filter(m => m.role === 'assistant').at(-1);
      assert.ok(tgReply);
      assert.equal(tgReply.origin?.channel, 'telegram');
      assert.equal(tgReply.origin?.conversationId, '5094804721');
      assert.match(tgReply.text, /Apple ID 登录会话已过期/);
      assert.match(tgReply.text, /Telegram 私聊兜底/);

      // 6. Disabled apple-devices plugin suppresses alerts even on a brand new incident
      now += 3_600_000;
      writeJson(join(dir, 'session.json'), { state: 'expired', expiredAt: now });
      const disabledScheduler = makeScheduler([]);
      disabledScheduler.tick();
      await disabledScheduler.awaitSettled();
      assert.equal(outboundCalls, 2);
    } finally {
      store.close();
    }
  });
});
