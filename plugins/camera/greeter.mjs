import { execFile, spawn } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, extname, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import {
  clampInt,
  ensurePrivateDir,
  readJsonSafe,
  writeJsonAtomic,
} from '../_shared/config-store.mjs';
import {
  discoverOptionalXiaoaiSshFromSqlite,
  execSshText,
  shellQuote,
} from '../_shared/ssh.mjs';

export const PERSON_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const REF_FILE_RE = /^[A-Za-z0-9._-]{1,120}\.(?:jpg|jpeg|png|webp)$/i;
export const MAX_REFS_PER_PERSON = 3;
export const MAX_REF_BYTES = 8 * 1024 * 1024;
export const GREETER_DECISION_MODEL = 'gemini-decision-1';
const DEFAULT_GOOGLE_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
const FALLBACK_VISION_MODELS = ['gemini-3.8-flash', 'gemini-3.5-flash', 'gemini-4-hydrogen'];

/**
 * @typedef {{ id: string; name: string; role: 'owner' | 'member'; enabled: boolean; presenceHosts?: string[] }} GreeterPerson
 * @typedef {{
 *   enabled: boolean;
 *   cameraId: string;
 *   quietStart: string;
 *   quietEnd: string;
 *   awayResetMinutes: number;
 *   verifyCooldownSec: number;
 *   minConfidence: number;
 *   xiaoaiEnabled: boolean;
 *   cs80Enabled: boolean;
 *   people: GreeterPerson[];
 * }} GreeterConfig
 * @typedef {{
 *   lastSeenAt: number;
 *   lastGreetedAt: number;
 *   lastGreetedDate: string;
 *   armed: boolean;
 *   presenceState?: 'online' | 'offline' | 'unknown';
 *   lastOnlineAt?: number;
 *   offlineSinceAt?: number;
 * }} PersonGreeterState
 * @typedef {{
 *   lastMotionAt: number;
 *   lastCheckAt: number;
 *   lastEvent: Record<string, unknown> | null;
 *   people: Record<string, PersonGreeterState>;
 * }} GreeterState
 */

/** @type {readonly GreeterPerson[]} */
export const DEFAULT_GREETER_PEOPLE = Object.freeze([
  { id: 'boss', name: '老板', role: 'owner', enabled: true },
  { id: 'guodandan', name: '郭蛋蛋', role: 'member', enabled: true },
]);

/** @type {Readonly<GreeterConfig>} */
export const DEFAULT_GREETER_CONFIG = Object.freeze({
  enabled: true,
  cameraId: '',
  quietStart: '23:30',
  quietEnd: '07:00',
  awayResetMinutes: 120,
  verifyCooldownSec: 120,
  minConfidence: 0.75,
  xiaoaiEnabled: true,
  cs80Enabled: true,
  people: /** @type {GreeterPerson[]} */ (/** @type {unknown} */ (DEFAULT_GREETER_PEOPLE)),
});

/**
 * Validate and normalize `HH:MM`.
 * @param {unknown} raw
 * @param {string} fallback
 * @returns {string}
 */
export function normalizeHm(raw, fallback) {
  const s = String(raw ?? '').trim();
  const m = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (!m) return fallback;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (!Number.isInteger(h) || !Number.isInteger(mi) || h < 0 || h > 23 || mi < 0 || mi > 59) {
    return fallback;
  }
  return `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}`;
}

const MAC_ADDR_RE = /^(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i;

/**
 * Normalize optional phone IP/MAC bindings (`presenceHosts`) for a greeter person.
 * @param {unknown} raw
 * @returns {string[]}
 */
export function normalizePresenceHosts(raw) {
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[\s,，;；]+/)
      : [];
  /** @type {string[]} */
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const s = String(item ?? '').trim();
    if (!s) continue;
    let normalized = '';
    if (isIP(s) === 4) {
      normalized = s;
    } else if (MAC_ADDR_RE.test(s)) {
      normalized = s.replace(/-/g, ':').toLowerCase();
    } else {
      continue;
    }
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (out.length >= 4) break;
  }
  return out;
}

/**
 * @param {unknown} raw
 * @returns {GreeterPerson}
 */
export function normalizeGreeterPerson(raw) {
  const obj = /** @type {Record<string, any>} */ (raw && typeof raw === 'object' ? raw : {});
  const id = String(obj.id ?? '').trim().toLowerCase();
  if (!PERSON_ID_RE.test(id)) {
    throw new Error(`Invalid person id "${id}" (use lowercase letters, digits, - or _)`);
  }
  const name = String(obj.name ?? id).trim().slice(0, 32) || id;
  const role = obj.role === 'owner' ? 'owner' : 'member';
  const enabled = obj.enabled !== false;
  const presenceHosts = normalizePresenceHosts(obj.presenceHosts);
  return {
    id,
    name,
    role,
    enabled,
    ...(presenceHosts.length > 0 ? { presenceHosts } : {}),
  };
}

/**
 * @param {unknown} raw
 * @returns {GreeterConfig}
 */
export function normalizeGreeterConfig(raw) {
  const obj = /** @type {Record<string, any>} */ (raw && typeof raw === 'object' ? raw : {});
  /** @type {GreeterPerson[]} */
  const people = [];
  if (Array.isArray(obj.people)) {
    const seen = new Set();
    for (const item of obj.people) {
      try {
        const p = normalizeGreeterPerson(item);
        if (seen.has(p.id)) continue;
        seen.add(p.id);
        people.push(p);
      } catch {
        /* skip malformed person */
      }
    }
  } else {
    for (const p of DEFAULT_GREETER_PEOPLE) {
      people.push({ ...p });
    }
  }

  const confNum = Number(obj.minConfidence);
  const minConfidence = Number.isFinite(confNum)
    ? Math.max(0.4, Math.min(0.98, Math.round(confNum * 100) / 100))
    : DEFAULT_GREETER_CONFIG.minConfidence;

  return {
    enabled: obj.enabled !== undefined ? Boolean(obj.enabled) : DEFAULT_GREETER_CONFIG.enabled,
    cameraId: String(obj.cameraId ?? '').trim().toLowerCase(),
    quietStart: normalizeHm(obj.quietStart, DEFAULT_GREETER_CONFIG.quietStart),
    quietEnd: normalizeHm(obj.quietEnd, DEFAULT_GREETER_CONFIG.quietEnd),
    awayResetMinutes: clampInt(obj.awayResetMinutes, 5, 1440) ?? DEFAULT_GREETER_CONFIG.awayResetMinutes,
    verifyCooldownSec: clampInt(obj.verifyCooldownSec, 15, 3600) ?? DEFAULT_GREETER_CONFIG.verifyCooldownSec,
    minConfidence,
    xiaoaiEnabled: obj.xiaoaiEnabled !== undefined ? Boolean(obj.xiaoaiEnabled) : DEFAULT_GREETER_CONFIG.xiaoaiEnabled,
    cs80Enabled: obj.cs80Enabled !== undefined ? Boolean(obj.cs80Enabled) : DEFAULT_GREETER_CONFIG.cs80Enabled,
    people,
  };
}

/**
 * Format local `YYYY-MM-DD HH:mm:ss` timestamp string (or null if empty).
 * @param {number | null | undefined} ms
 * @returns {string | null}
 */
export function formatLocalTimestamp(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return null;
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return null;
  const pad = v => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * Format local YYYY-MM-DD key.
 * @param {Date} [nowDate]
 * @returns {string}
 */
export function localDateKey(nowDate = new Date()) {
  const y = nowDate.getFullYear();
  const m = String(nowDate.getMonth() + 1).padStart(2, '0');
  const d = String(nowDate.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Check whether nowDate falls in [quietStart, quietEnd) local time (handles midnight wrap).
 * @param {Date} nowDate
 * @param {string} quietStart
 * @param {string} quietEnd
 * @returns {boolean}
 */
export function isWithinQuietHours(nowDate, quietStart, quietEnd) {
  const sStr = normalizeHm(quietStart, '');
  const eStr = normalizeHm(quietEnd, '');
  if (!sStr || !eStr) return false;
  const [sh, sm] = sStr.split(':').map(Number);
  const [eh, em] = eStr.split(':').map(Number);
  const startMin = sh * 60 + sm;
  const endMin = eh * 60 + em;
  if (startMin === endMin) return false;
  const curMin = nowDate.getHours() * 60 + nowDate.getMinutes();
  if (startMin < endMin) {
    return curMin >= startMin && curMin < endMin;
  }
  return curMin >= startMin || curMin < endMin;
}

/**
 * @param {string} pluginDataDir
 * @returns {GreeterState}
 */
export function loadGreeterState(pluginDataDir) {
  const statePath = join(pluginDataDir, 'greeter-state.json');
  const raw = readJsonSafe(statePath, /** @type {Record<string, any>} */ ({}));
  /** @type {Record<string, PersonGreeterState>} */
  const people = {};
  if (raw?.people && typeof raw.people === 'object') {
    for (const [id, st] of Object.entries(raw.people)) {
      if (!PERSON_ID_RE.test(id) || !st || typeof st !== 'object') continue;
      const presenceState = st.presenceState === 'online' || st.presenceState === 'offline'
        ? st.presenceState
        : 'unknown';
      people[id] = {
        lastSeenAt: Number.isFinite(Number(st.lastSeenAt)) ? Number(st.lastSeenAt) : 0,
        lastGreetedAt: Number.isFinite(Number(st.lastGreetedAt)) ? Number(st.lastGreetedAt) : 0,
        lastGreetedDate: typeof st.lastGreetedDate === 'string' ? st.lastGreetedDate : '',
        armed: st.armed !== undefined ? Boolean(st.armed) : true,
        presenceState,
        lastOnlineAt: Number.isFinite(Number(st.lastOnlineAt)) ? Number(st.lastOnlineAt) : 0,
        offlineSinceAt: Number.isFinite(Number(st.offlineSinceAt)) ? Number(st.offlineSinceAt) : 0,
      };
    }
  }
  return {
    lastMotionAt: Number.isFinite(Number(raw?.lastMotionAt)) ? Number(raw.lastMotionAt) : 0,
    lastCheckAt: Number.isFinite(Number(raw?.lastCheckAt)) ? Number(raw.lastCheckAt) : 0,
    lastEvent: raw?.lastEvent && typeof raw.lastEvent === 'object' ? raw.lastEvent : null,
    people,
  };
}

/**
 * @param {string} pluginDataDir
 * @param {GreeterState} state
 */
export function saveGreeterState(pluginDataDir, state) {
  ensurePrivateDir(pluginDataDir);
  writeJsonAtomic(join(pluginDataDir, 'greeter-state.json'), state, { mode: 0o600 });
}

/**
 * Arm all enabled people when global living-room motion has been absent for >= awayResetMinutes.
 * This ensures a fleeting initial motion frame (before a face is visible) preserves re-arm state
 * even after `state.lastMotionAt` is refreshed to `nowMs`.
 * @param {GreeterConfig} greeterCfg
 * @param {GreeterState} state
 * @param {number} [nowMs]
 * @returns {boolean}
 */
export function armPeopleOnGlobalAbsence(greeterCfg, state, nowMs = Date.now()) {
  const awayMs = Math.max(5, Number(greeterCfg.awayResetMinutes ?? 120)) * 60_000;
  if (!(state.lastMotionAt > 0 && nowMs - state.lastMotionAt >= awayMs)) {
    return false;
  }
  for (const p of greeterCfg.people) {
    if (!p.enabled) continue;
    const prev = state.people[p.id] ?? {
      lastSeenAt: 0,
      lastGreetedAt: 0,
      lastGreetedDate: '',
      armed: true,
      presenceState: 'unknown',
      lastOnlineAt: 0,
      offlineSinceAt: 0,
    };
    const hasPresenceHosts = normalizePresenceHosts(p.presenceHosts).length > 0;
    if (hasPresenceHosts && prev.presenceState === 'online') {
      continue;
    }
    state.people[p.id] = {
      ...prev,
      lastSeenAt: prev.lastSeenAt,
      lastGreetedAt: prev.lastGreetedAt,
      lastGreetedDate: prev.lastGreetedDate,
      armed: true,
    };
  }
  return true;
}

const execFileAsync = promisify(execFile);
const ONLINE_NEIGH_STATES = new Set(['REACHABLE', 'DELAY', 'PROBE']);

/**
 * Parse `ip neigh show` stdout lines into structured IPv4 LAN neighbor entries.
 * @param {string} stdout
 * @returns {Array<{ ip: string; mac: string; state: string; dev: string }>}
 */
export function parseIpNeighOutput(stdout) {
  /** @type {Array<{ ip: string; mac: string; state: string; dev: string }>} */
  const entries = [];
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const tokens = line.split(/\s+/);
    const ip = tokens[0] ?? '';
    if (isIP(ip) !== 4) continue;
    let mac = '';
    let dev = '';
    for (let i = 1; i < tokens.length - 1; i++) {
      if (tokens[i] === 'lladdr' && MAC_ADDR_RE.test(tokens[i + 1] ?? '')) {
        mac = tokens[i + 1].replace(/-/g, ':').toLowerCase();
      } else if (tokens[i] === 'dev') {
        dev = tokens[i + 1] ?? '';
      }
    }
    const state = (tokens[tokens.length - 1] ?? '').toUpperCase();
    if (state === 'FAILED' || state === 'INCOMPLETE') continue;
    entries.push({ ip, mac, state, dev });
  }
  return entries;
}

function neighborStateRank(state) {
  switch (String(state ?? '').toUpperCase()) {
    case 'REACHABLE':
      return 0;
    case 'DELAY':
      return 1;
    case 'PROBE':
      return 2;
    case 'STALE':
      return 3;
    default:
      return 4;
  }
}

function compareIpv4(a, b) {
  const pa = String(a ?? '').split('.').map(Number);
  const pb = String(b ?? '').split('.').map(Number);
  for (let i = 0; i < 4; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function isPrivateLanIpv4(ip) {
  const parts = String(ip ?? '').split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 10) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  return false;
}

/**
 * Send lightweight unprivileged UDP nudges across local /24 LAN subnets so online phones
 * (including ICMP-blocking iPhones) populate the kernel ARP neighbor cache.
 * @param {{ networkInterfacesFn?: typeof networkInterfaces; waitMs?: number }} [deps]
 * @returns {Promise<void>}
 */
export async function sweepLanSubnet(deps = {}) {
  const ifaces = (deps.networkInterfacesFn ?? networkInterfaces)();
  /** @type {Array<{ prefix: string; selfLast: number }>} */
  const targets = [];
  const seenPrefixes = new Set();

  for (const [ifName, addrs] of Object.entries(ifaces ?? {})) {
    if (!Array.isArray(addrs)) continue;
    if (/^(?:docker|br-|veth|virbr|tailscale|wg|tun|tap|lo)/i.test(ifName)) continue;
    for (const addr of addrs) {
      if (!addr || addr.internal || addr.family !== 'IPv4' || !isPrivateLanIpv4(addr.address)) continue;
      const octets = addr.address.split('.');
      const prefix = `${octets[0]}.${octets[1]}.${octets[2]}`;
      if (seenPrefixes.has(prefix)) continue;
      seenPrefixes.add(prefix);
      targets.push({ prefix, selfLast: Number(octets[3]) });
      if (targets.length >= 2) break;
    }
    if (targets.length >= 2) break;
  }
  if (targets.length === 0) return;

  const sock = createSocket('udp4');
  const payload = Buffer.alloc(1);
  try {
    await new Promise(resolveSend => {
      let pending = 0;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolveSend();
      };
      const timer = setTimeout(finish, 600);
      sock.once('error', () => {
        clearTimeout(timer);
        finish();
      });
      for (const { prefix, selfLast } of targets) {
        for (let i = 1; i <= 254; i += 1) {
          if (i === selfLast) continue;
          pending += 1;
          sock.send(payload, 5353, `${prefix}.${i}`, () => {
            pending -= 1;
            if (pending <= 0) {
              clearTimeout(timer);
              finish();
            }
          });
        }
      }
      if (pending === 0) {
        clearTimeout(timer);
        finish();
      }
    });
  } finally {
    try { sock.close(); } catch { /* ignore */ }
  }

  const waitMs = Math.max(0, Number(deps.waitMs ?? 350));
  if (waitMs > 0) {
    await new Promise(r => setTimeout(r, waitMs));
  }
}

/**
 * Read current LAN IPv4 neighbor cache via `ip -4 neigh show` (optionally preceded by active UDP ARP sweep).
 * @param {{ execFileFn?: typeof execFileAsync; activeSweep?: boolean; sweepSubnetFn?: () => Promise<void> }} [deps]
 * @returns {Promise<Array<{ ip: string; mac: string; state: string; dev: string }>>}
 */
export async function scanLanNeighbors(deps = {}) {
  if (deps.activeSweep) {
    if (deps.sweepSubnetFn) {
      await deps.sweepSubnetFn().catch(() => {});
    } else if (!deps.execFileFn) {
      await sweepLanSubnet().catch(() => {});
    }
  }
  const runExec = deps.execFileFn ?? execFileAsync;
  try {
    const { stdout } = await runExec('ip', ['-4', 'neigh', 'show'], { timeout: 3000 });
    return parseIpNeighOutput(String(stdout ?? '')).sort(
      (a, b) => (neighborStateRank(a.state) - neighborStateRank(b.state)) || compareIpv4(a.ip, b.ip),
    );
  } catch {
    return [];
  }
}

/**
 * Send an unprivileged UDP nudge + 1s ICMP ping to refresh kernel ARP/neighbor reachability.
 * @param {string} ip
 * @param {{ execFileFn?: typeof execFileAsync; udpNudgeFn?: (ip: string) => Promise<void> }} [deps]
 * @returns {Promise<boolean>}
 */
async function probeIpv4Reachable(ip, deps = {}) {
  const nudge = deps.udpNudgeFn ?? (async targetIp => {
    await new Promise(resolveNudge => {
      const sock = createSocket('udp4');
      const timer = setTimeout(() => {
        try { sock.close(); } catch { /* ignore */ }
        resolveNudge();
      }, 200);
      sock.send(Buffer.alloc(1), 5353, targetIp, () => {
        clearTimeout(timer);
        try { sock.close(); } catch { /* ignore */ }
        resolveNudge();
      });
    });
  });
  await nudge(ip).catch(() => {});

  const runExec = deps.execFileFn ?? execFileAsync;
  try {
    await runExec('ping', ['-c', '1', '-W', '1', ip], { timeout: 1800 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Probe whether any bound IP/MAC in `presenceHosts` is currently online on the LAN.
 * @param {string[]} presenceHosts
 * @param {Array<{ ip: string; mac: string; state: string; dev: string }>} neighbors
 * @param {{
 *   execFileFn?: typeof execFileAsync;
 *   udpNudgeFn?: (ip: string) => Promise<void>;
 *   scanNeighborsFn?: () => Promise<Array<{ ip: string; mac: string; state: string; dev: string }>>;
 *   sweepSubnetFn?: () => Promise<void>;
 * }} [deps]
 * @returns {Promise<{ online: boolean; matchedHost?: string }>}
 */
export async function probePersonPresence(presenceHosts, neighbors, deps = {}) {
  const hosts = normalizePresenceHosts(presenceHosts);
  if (hosts.length === 0) return { online: false };

  const resolveTargets = list => {
    /** @type {Array<{ host: string; ip: string }>} */
    const out = [];
    for (const host of hosts) {
      if (isIP(host) === 4) {
        out.push({ host, ip: host });
      } else {
        const matched = list.find(n => n.mac === host);
        if (matched?.ip) out.push({ host, ip: matched.ip });
      }
    }
    return out;
  };

  let targets = resolveTargets(neighbors);
  if (targets.length === 0 && hosts.some(h => isIP(h) !== 4)) {
    if (deps.sweepSubnetFn) {
      await deps.sweepSubnetFn().catch(() => {});
    } else if (!deps.execFileFn) {
      await sweepLanSubnet().catch(() => {});
    }
    const sweptNeighbors = deps.scanNeighborsFn
      ? await deps.scanNeighborsFn()
      : await scanLanNeighbors(deps);
    targets = resolveTargets(sweptNeighbors);
  }
  if (targets.length === 0) return { online: false };

  for (const target of targets) {
    const pingOk = await probeIpv4Reachable(target.ip, deps);
    if (pingOk) return { online: true, matchedHost: target.host };
  }

  const freshNeighbors = deps.scanNeighborsFn
    ? await deps.scanNeighborsFn()
    : await scanLanNeighbors(deps);
  for (const target of targets) {
    const entry = freshNeighbors.find(
      n => n.ip === target.ip || (n.mac && n.mac === target.host),
    );
    if (entry && ONLINE_NEIGH_STATES.has(entry.state)) {
      return { online: true, matchedHost: target.host };
    }
  }
  return { online: false };
}

/**
 * Reconcile per-person LAN presence into `state.people`.
 * When a bound phone stays offline for >= `awayResetMinutes` and later comes back online,
 * re-arm only that person without waiting for the whole living room to become empty.
 * @param {GreeterConfig} greeterCfg
 * @param {GreeterState} state
 * @param {Record<string, boolean>} onlineByPersonId
 * @param {number} [nowMs]
 * @returns {{ changed: boolean; rearmedIds: string[] }}
 */
export function reconcilePersonPresence(greeterCfg, state, onlineByPersonId, nowMs = Date.now()) {
  const awayMs = Math.max(5, Number(greeterCfg.awayResetMinutes ?? 120)) * 60_000;
  let changed = false;
  /** @type {string[]} */
  const rearmedIds = [];

  for (const person of greeterCfg.people) {
    if (!person.enabled) continue;
    const hosts = normalizePresenceHosts(person.presenceHosts);
    if (hosts.length === 0) continue;
    if (!(person.id in onlineByPersonId)) continue;

    const isOnline = Boolean(onlineByPersonId[person.id]);
    const prev = state.people[person.id] ?? {
      lastSeenAt: 0,
      lastGreetedAt: 0,
      lastGreetedDate: '',
      armed: true,
      presenceState: 'unknown',
      lastOnlineAt: 0,
      offlineSinceAt: 0,
    };

    if (isOnline) {
      const wasAwayLongEnough = prev.offlineSinceAt && prev.offlineSinceAt > 0
        ? nowMs - prev.offlineSinceAt >= awayMs
        : false;
      const nextArmed = wasAwayLongEnough ? true : prev.armed;
      if (wasAwayLongEnough && !prev.armed) {
        rearmedIds.push(person.id);
      }
      if (
        prev.presenceState !== 'online'
        || prev.offlineSinceAt !== 0
        || prev.armed !== nextArmed
        || nowMs - (prev.lastOnlineAt ?? 0) >= 60_000
      ) {
        changed = true;
      }
      state.people[person.id] = {
        ...prev,
        armed: nextArmed,
        presenceState: 'online',
        lastOnlineAt: nowMs,
        offlineSinceAt: 0,
      };
    } else {
      const hasKnownBaseline = prev.presenceState === 'online'
        || (prev.lastOnlineAt ?? 0) > 0
        || prev.lastSeenAt > 0
        || prev.lastGreetedAt > 0;
      const nextOfflineSince = (prev.offlineSinceAt ?? 0) > 0
        ? prev.offlineSinceAt
        : (hasKnownBaseline ? nowMs : 0);
      if (prev.presenceState !== 'offline' || prev.offlineSinceAt !== nextOfflineSince) {
        changed = true;
      }
      state.people[person.id] = {
        ...prev,
        presenceState: 'offline',
        offlineSinceAt: nextOfflineSince,
      };
    }
  }

  return { changed, rearmedIds };
}

/**
 * Determine which enrolled people are currently eligible to be greeted.
 * Uses global living-room absence (`state.lastMotionAt`) instead of stale `ps.lastSeenAt`
 * so continuously occupied living rooms do not re-trigger every 2 hours.
 * @param {GreeterConfig} greeterCfg
 * @param {GreeterState} state
 * @param {Record<string, number>} refCounts
 * @param {Date} [nowDate]
 * @returns {Array<GreeterPerson & { reason: 'first_today' | 'away_return' | 'armed' }>}
 */
export function computeEligiblePeople(greeterCfg, state, refCounts, nowDate = new Date()) {
  const nowMs = nowDate.getTime();
  const today = localDateKey(nowDate);
  const awayMs = Math.max(5, Number(greeterCfg.awayResetMinutes ?? 120)) * 60_000;
  const globalAway = state.lastMotionAt > 0 && nowMs - state.lastMotionAt >= awayMs;

  /** @type {Array<GreeterPerson & { reason: 'first_today' | 'away_return' | 'armed' }>} */
  const eligible = [];
  for (const p of greeterCfg.people) {
    if (!p.enabled) continue;
    if ((refCounts[p.id] ?? 0) <= 0) continue;
    const ps = state.people[p.id] ?? { lastSeenAt: 0, lastGreetedAt: 0, lastGreetedDate: '', armed: true };
    const firstToday = ps.lastGreetedDate !== today;
    const hasPresenceHosts = normalizePresenceHosts(p.presenceHosts).length > 0;
    const allowGlobalAway = !(hasPresenceHosts && ps.presenceState === 'online');
    if (firstToday) {
      eligible.push({ ...p, reason: 'first_today' });
    } else if (globalAway && allowGlobalAway) {
      eligible.push({ ...p, reason: 'away_return' });
    } else if (ps.armed) {
      eligible.push({ ...p, reason: ps.lastGreetedDate === today ? 'away_return' : 'armed' });
    }
  }
  return eligible;
}

/**
 * Detect image MIME type from magic header bytes.
 * @param {Buffer} buf
 * @returns {{ mime: string; ext: '.jpg' | '.png' | '.webp' } | null}
 */
export function detectRefImageType(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: 'image/jpeg', ext: '.jpg' };
  }
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { mime: 'image/png', ext: '.png' };
  }
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mime: 'image/webp', ext: '.webp' };
  }
  return null;
}

/**
 * List reference images for a person.
 * @param {string} pluginDataDir
 * @param {string} personId
 * @returns {Array<{ personId: string; filename: string; mime: string; sizeBytes: number; mtimeMs: number; fullPath: string }>}
 */
export function listPersonRefs(pluginDataDir, personId) {
  if (!PERSON_ID_RE.test(personId)) {
    throw new Error(`Invalid personId: ${personId}`);
  }
  const dir = join(resolve(pluginDataDir), 'person-refs', personId);
  if (!existsSync(dir)) return [];
  const entries = readdirSync(dir, { withFileTypes: true });
  const out = [];
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink() || !REF_FILE_RE.test(entry.name)) continue;
    const fullPath = join(dir, entry.name);
    let st;
    try {
      st = lstatSync(fullPath);
    } catch {
      continue;
    }
    if (!st.isFile() || st.isSymbolicLink()) continue;
    const ext = extname(entry.name).toLowerCase();
    const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    out.push({
      personId,
      filename: entry.name,
      mime,
      sizeBytes: st.size,
      mtimeMs: st.mtimeMs,
      fullPath,
    });
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out;
}

/**
 * Save a reference image for a person (up to MAX_REFS_PER_PERSON).
 * @param {string} pluginDataDir
 * @param {string} personId
 * @param {Buffer} bytes
 * @param {string} [label]
 */
export function savePersonRef(pluginDataDir, personId, bytes, label = '') {
  if (!PERSON_ID_RE.test(personId)) {
    throw new Error(`Invalid personId: ${personId}`);
  }
  if (!Buffer.isBuffer(bytes) || bytes.length < 32 || bytes.length > MAX_REF_BYTES) {
    throw new Error('参考照文件大小必须在 32B 到 8MB 之间');
  }
  const detected = detectRefImageType(bytes);
  if (!detected) {
    throw new Error('仅支持 JPG / PNG / WebP 格式的参考照');
  }

  const existing = listPersonRefs(pluginDataDir, personId);
  if (existing.length >= MAX_REFS_PER_PERSON) {
    throw new Error(`每人最多保留 ${MAX_REFS_PER_PERSON} 张参考照，请先删除一张旧照片后再录入`);
  }

  const root = join(resolve(pluginDataDir), 'person-refs');
  const personDir = join(root, personId);
  ensurePrivateDir(resolve(pluginDataDir));
  ensurePrivateDir(root);
  ensurePrivateDir(personDir);

  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const cleanLabel = String(label ?? '')
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 24);
  let filename = cleanLabel ? `ref-${stamp}-${cleanLabel}${detected.ext}` : `ref-${stamp}${detected.ext}`;
  let idx = 1;
  while (existsSync(join(personDir, filename)) && idx < 50) {
    filename = `ref-${stamp}-${idx}${detected.ext}`;
    idx += 1;
  }

  const fullPath = join(personDir, filename);
  writeFileSync(fullPath, bytes, { mode: 0o600 });
  try {
    chmodSync(fullPath, 0o600);
  } catch {
    /* ignore */
  }
  return {
    personId,
    filename,
    mime: detected.mime,
    sizeBytes: bytes.length,
    fullPath,
  };
}

/**
 * Delete a reference image for a person.
 * @param {string} pluginDataDir
 * @param {string} personId
 * @param {string} filename
 */
export function deletePersonRef(pluginDataDir, personId, filename) {
  if (!PERSON_ID_RE.test(personId)) throw new Error(`Invalid personId: ${personId}`);
  const cleanName = basename(String(filename ?? '').trim());
  if (!REF_FILE_RE.test(cleanName)) throw new Error(`Invalid ref filename: ${filename}`);

  const personDir = resolve(pluginDataDir, 'person-refs', personId);
  const target = resolve(personDir, cleanName);
  if (!target.startsWith(`${personDir}${sep}`) || !existsSync(target)) {
    throw new Error(`参考照不存在: ${cleanName}`);
  }
  const st = lstatSync(target);
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new Error('Refusing non-regular ref file');
  }
  unlinkSync(target);
  return { deleted: true, personId, filename: cleanName };
}

/**
 * Extract structured JSON from Gemini's vision response.
 * @param {string} rawText
 * @returns {{ matched: Array<{ id: string; confidence: number; sceneNote: string }>; greeting: string }}
 */
export function parseGreeterVisionJson(rawText) {
  const cleaned = String(rawText ?? '').trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(cleaned);
  const candidate = fenced ? fenced[1].trim() : cleaned;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) {
    throw new Error('Vision response did not contain JSON');
  }
  const parsed = /** @type {Record<string, any>} */ (JSON.parse(candidate.slice(start, end + 1)));
  /** @type {Array<{ id: string; confidence: number; sceneNote: string }>} */
  const matched = [];
  if (Array.isArray(parsed.matched)) {
    for (const item of parsed.matched) {
      if (!item || typeof item !== 'object') continue;
      const id = String(item.id ?? '').trim().toLowerCase();
      const conf = Number(item.confidence);
      if (!PERSON_ID_RE.test(id) || !Number.isFinite(conf)) continue;
      matched.push({
        id,
        confidence: Math.max(0, Math.min(1, conf)),
        sceneNote: String(item.sceneNote ?? '').trim().slice(0, 120),
      });
    }
  }
  const greeting = String(parsed.greeting ?? '')
    .replace(/[*_`#[\]()]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return { matched, greeting };
}

/**
 * Downscale JPEG to max 1280px wide for fast reference storage / vision inference.
 * @param {Buffer} jpegBytes
 * @param {number} [maxWidth]
 * @returns {Promise<Buffer>}
 */
export async function resizeJpegForRef(jpegBytes, maxWidth = 1280) {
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
          `scale='min(${maxWidth},iw)':-2`,
          '-f',
          'image2',
          '-c:v',
          'mjpeg',
          '-q:v',
          '3',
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
      }, 8_000);
      timer.unref?.();
      child.stdout.on('data', chunk => {
        total += chunk.length;
        if (total <= 6 * 1024 * 1024) chunks.push(chunk);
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
    /* keep original */
  }
  return jpegBytes;
}

/**
 * Decode a JPEG into a 32x18 grayscale buffer (576 bytes) for ultra-cheap local motion check.
 * @param {Buffer} jpegBytes
 * @returns {Promise<Buffer | null>}
 */
export async function computeLumaGridFromJpeg(jpegBytes) {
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
          'scale=32:18,format=gray',
          '-f',
          'rawvideo',
          'pipe:1',
        ],
        { stdio: ['pipe', 'pipe', 'ignore'] },
      );
      /** @type {Buffer[]} */
      const chunks = [];
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        rejectOut(new Error('ffmpeg luma timeout'));
      }, 4_000);
      timer.unref?.();
      child.stdout.on('data', chunk => chunks.push(chunk));
      child.once('error', err => {
        clearTimeout(timer);
        rejectOut(err);
      });
      child.once('exit', code => {
        clearTimeout(timer);
        if (code === 0) resolveOut(Buffer.concat(chunks));
        else rejectOut(new Error(`ffmpeg luma exited ${code}`));
      });
      child.stdin.on('error', () => {});
      child.stdin.end(jpegBytes);
    });
    return Buffer.isBuffer(out) && out.length === 32 * 18 ? out : null;
  } catch {
    return null;
  }
}

/**
 * Compute mean absolute pixel difference between two equal-sized grayscale buffers.
 * @param {Buffer} a
 * @param {Buffer} b
 * @returns {number}
 */
export function computeGridDiff(a, b) {
  if (!a || !b || a.length === 0 || a.length !== b.length) return 0;
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) {
    sum += Math.abs(a[i] - b[i]);
  }
  return sum / a.length;
}

const SCENE_CRITERIA = Object.freeze({
  entering: 'The person appears to have just entered or arrived near the doorway or living room entrance.',
  sitting: 'The person is seated or resting in the living room (e.g. sofa, chair, or table).',
  walking: 'The person is walking or standing/moving across the living room.',
  working: 'The person is focused on a laptop, phone, desk work, or chores in the room.',
  empty_or_unclear: 'Nobody recognized is clearly facing or the scene activity is unclear.',
});

const SCENE_HINT_TEXT = /** @type {Record<string, string>} */ ({
  entering: '刚进门/刚到客厅',
  sitting: '坐在客厅里',
  walking: '在客厅走动',
  working: '在客厅忙着',
  empty_or_unclear: '在客厅里',
});

/**
 * Resolve Gemini Decisions API endpoint (`.../decisions`).
 * @param {string} [baseUrl]
 * @returns {string}
 */
export function resolveDecisionEndpoint(baseUrl) {
  const clean = String(baseUrl || DEFAULT_GOOGLE_BASE_URL).trim().replace(/\/+$/, '');
  if (clean.endsWith('/decisions')) return clean;
  if (/\/v\d+(?:alpha|beta)?$/i.test(clean)) return `${clean}/decisions`;
  return `${clean}/v1beta/decisions`;
}

/**
 * Resolve Gemini generateContent endpoint URL (`.../models/<model>:generateContent`).
 * @param {string} [baseUrl]
 * @param {string} [model]
 * @returns {string}
 */
export function buildGenerateContentUrl(baseUrl, model = 'gemini-3.8-flash') {
  const clean = String(baseUrl || DEFAULT_GOOGLE_BASE_URL)
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/decisions$/i, '');
  const prefix = /\/v\d+(?:alpha|beta)?$/i.test(clean) ? clean : `${clean}/v1beta`;
  return `${prefix}/models/${encodeURIComponent(model)}:generateContent`;
}

/**
 * Clean single-line spoken Chinese greeting for TTS.
 * @param {unknown} raw
 * @returns {string}
 */
function sanitizeSpokenGreeting(raw) {
  return String(raw ?? '')
    .replace(/[*_`#[\]()「」"']/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40);
}

/**
 * Deterministic fallback greeting used only if Flash greeting generation fails after a JEV match.
 * @param {Array<{ id: string; name: string; reason?: string }>} matchedPeople
 * @param {Date} [nowDate]
 * @param {string} [sceneTag]
 * @returns {string}
 */
export function buildFallbackGreeting(matchedPeople, nowDate = new Date(), sceneTag = '') {
  if (!Array.isArray(matchedPeople) || matchedPeople.length === 0) return '';
  const names = matchedPeople.map(p => p.name || p.id).filter(Boolean);
  if (names.length === 0) return '';
  const addressee = names.length === 1
    ? names[0]
    : names.length === 2
      ? `${names[0]}和${names[1]}`
      : `${names[0]}、${names[1]}你们`;
  const hasAwayReturn = matchedPeople.some(p => p.reason === 'away_return');
  if (hasAwayReturn || sceneTag === 'entering') {
    return `${addressee}，回来啦`;
  }
  const h = nowDate.getHours();
  if (h >= 5 && h < 11) return `${addressee}，早上好`;
  if (h >= 11 && h < 14) return `${addressee}，中午好`;
  if (h >= 14 && h < 18) return `${addressee}，下午好`;
  if (h >= 18 && h < 23) return `${addressee}，晚上好`;
  return `${addressee}，辛苦啦`;
}

/**
 * Identify enrolled people cleanly & fast via Gemini Decisions API (`gemini-decision-1`).
 * @param {{
 *   apiKey: string;
 *   baseUrl?: string;
 *   currentJpeg: Buffer;
 *   peopleWithRefs: Array<{ id: string; name: string; role: string; reason?: string; refs: Array<{ mime: string; bytes: Buffer }> }>;
 *   nowDate?: Date;
 *   minConfidence?: number;
 *   fetchFn?: typeof fetch;
 * }} params
 * @returns {Promise<{
 *   model: string;
 *   matched: Array<{ id: string; confidence: number; sceneNote: string }>;
 *   scores: Record<string, number>;
 *   sceneTag: string;
 * }>}
 */
export async function identifyPeopleViaJev(params) {
  const fetchFn = params.fetchFn ?? globalThis.fetch;
  const nowDate = params.nowDate ?? new Date();
  const minConfidence = Number.isFinite(params.minConfidence) ? Number(params.minConfidence) : 0.75;
  const timeStr = `${String(nowDate.getHours()).padStart(2, '0')}:${String(nowDate.getMinutes()).padStart(2, '0')}`;

  /** @type {Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mime_type: string }>} */
  const input = [];
  const activePeople = [];
  for (const person of params.peopleWithRefs) {
    if (!person.refs.length) continue;
    activePeople.push(person);
    input.push({
      type: 'text',
      text: `Reference photos for person id="${person.id}" (name="${person.name}"):`,
    });
    for (const ref of person.refs.slice(0, MAX_REFS_PER_PERSON)) {
      input.push({
        type: 'image',
        data: ref.bytes.toString('base64'),
        mime_type: ref.mime || 'image/jpeg',
      });
    }
  }

  if (activePeople.length === 0) {
    return { model: GREETER_DECISION_MODEL, matched: [], scores: {}, sceneTag: 'empty_or_unclear' };
  }

  input.push({
    type: 'text',
    text: `Live living-room camera snapshot captured at local time ${timeStr}:`,
  });
  input.push({
    type: 'image',
    data: params.currentJpeg.toString('base64'),
    mime_type: 'image/jpeg',
  });

  /** @type {Record<string, Record<string, unknown>>} */
  const questions = {
    scene: {
      type: 'choice',
      instructions: 'Classify the overall visible activity in the live living-room camera snapshot.',
      criteria: SCENE_CRITERIA,
    },
  };
  for (const p of activePeople) {
    questions[`person_${p.id}`] = {
      type: 'noul',
      instructions: `Is person id="${p.id}" ("${p.name}") from the reference photos clearly present and recognizable in the live living-room camera snapshot? Answer false for empty room, strangers, pets, or unrecognizable back-views/silhouettes.`,
    };
  }

  const res = await fetchFn(resolveDecisionEndpoint(params.baseUrl), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      Accept: 'application/json',
      'x-goog-api-key': params.apiKey,
    },
    body: JSON.stringify({
      model: GREETER_DECISION_MODEL,
      input,
      questions,
    }),
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`Gemini Decision API HTTP ${res.status}: ${detail.slice(0, 200)}`);
  }

  const payload = /** @type {Record<string, any>} */ (await res.json());
  const answers = payload?.answers;
  if (!answers || typeof answers !== 'object') {
    throw new Error(payload?.error?.message || 'Gemini Decision API response missing answers');
  }

  let sceneTag = 'empty_or_unclear';
  const sceneAns = answers.scene;
  if (sceneAns && typeof sceneAns === 'object') {
    if (typeof sceneAns.choice === 'string' && sceneAns.choice in SCENE_CRITERIA) {
      sceneTag = sceneAns.choice;
    } else if (sceneAns.probabilities && typeof sceneAns.probabilities === 'object') {
      let bestKey = sceneTag;
      let bestProb = -Infinity;
      for (const [k, prob] of Object.entries(sceneAns.probabilities)) {
        if (k in SCENE_CRITERIA && typeof prob === 'number' && prob > bestProb) {
          bestProb = prob;
          bestKey = k;
        }
      }
      sceneTag = bestKey;
    }
  }

  /** @type {Record<string, number>} */
  const scores = {};
  /** @type {Array<{ id: string; confidence: number; sceneNote: string }>} */
  const matched = [];
  for (const p of activePeople) {
    const ans = answers[`person_${p.id}`];
    // IMPORTANT: For noul questions, `ans.noul` is the true probability in [0, 1].
    // Never read `ans.confidence`, which equals max(noul, 1 - noul) and is high even when noul=0.05!
    const rawNoul = Number(ans?.noul);
    const prob = Number.isFinite(rawNoul) ? Math.max(0, Math.min(1, Math.round(rawNoul * 1000) / 1000)) : 0;
    scores[p.id] = prob;
    if (prob >= minConfidence) {
      matched.push({
        id: p.id,
        confidence: prob,
        sceneNote: SCENE_HINT_TEXT[sceneTag] || sceneTag,
      });
    }
  }
  matched.sort((a, b) => b.confidence - a.confidence);

  return {
    model: GREETER_DECISION_MODEL,
    matched,
    scores,
    sceneTag,
  };
}

/**
 * Extract only non-thought answer text and finishReason from a Gemini generateContent payload.
 * @param {Record<string, any>} payload
 * @returns {{ text: string; finishReason: string }}
 */
export function extractAnswerText(payload) {
  const cand = payload?.candidates?.[0];
  const finishReason = String(cand?.finishReason ?? '').trim();
  const parts = cand?.content?.parts;
  const text = Array.isArray(parts)
    ? parts
        .filter(p => p && p.thought !== true && typeof p.text === 'string')
        .map(p => p.text)
        .join('')
        .trim()
    : '';
  return { text, finishReason };
}

/**
 * Validate that a generated spoken greeting is complete, contains the addressee's name,
 * and does not look truncated or leaked from English reasoning.
 * @param {string} text
 * @param {Array<{ id: string; name: string }>} matchedPeople
 * @param {string} [finishReason]
 * @returns {boolean}
 */
export function isValidSpokenGreeting(text, matchedPeople, finishReason = '') {
  if (finishReason === 'MAX_TOKENS') return false;
  const trimmed = String(text ?? '').trim();
  if (!trimmed || trimmed.length < 4) return false;
  if (/[，,、：:（(\-—]$/.test(trimmed)) return false;

  const names = matchedPeople.map(p => String(p.name || p.id || '').trim()).filter(Boolean);
  if (names.length === 0) return false;

  const lowerText = trimmed.toLowerCase();
  const hasAnyName = names.some(name => (
    /[\u4e00-\u9fff]/.test(name)
      ? trimmed.includes(name)
      : lowerText.includes(name.toLowerCase())
  ));
  if (!hasAnyName) return false;

  let remainder = trimmed;
  for (const name of names) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    remainder = remainder.replace(new RegExp(escaped, 'gi'), '');
  }
  remainder = remainder.replace(/[\s，,。.！!？?、：:~～·\-—]/g, '');
  if (remainder.length < 2) return false;

  const expectsChinese = names.some(name => /[\u4e00-\u9fff]/.test(name));
  if (expectsChinese && !/[\u4e00-\u9fff]/.test(remainder)) return false;

  return true;
}

/**
 * Call Gemini generateContent with `low` thinking level and automatically retry without
 * `thinkingConfig` if an endpoint/model rejects thinking parameters with HTTP 400.
 * @param {{
 *   endpoint: string;
 *   apiKey: string;
 *   body: Record<string, any>;
 *   timeoutMs: number;
 *   fetchFn: typeof fetch;
 * }} req
 */
async function postGenerateContentWithThinking(req) {
  const send = body => req.fetchFn(req.endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-goog-api-key': req.apiKey,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(req.timeoutMs),
  });

  const first = await send(req.body);
  if (first.status === 400 && req.body?.generationConfig?.thinkingConfig) {
    const errTxt = await first.text().catch(() => '');
    if (/thinking/i.test(errTxt)) {
      const { thinkingConfig: _drop, ...restGen } = req.body.generationConfig;
      return send({ ...req.body, generationConfig: restGen });
    }
    return new Response(errTxt, { status: first.status, headers: first.headers });
  }
  return first;
}

/**
 * Compose a natural short spoken greeting using Flash vision (live frame only, no ref photos).
 * @param {{
 *   apiKey: string;
 *   baseUrl?: string;
 *   model?: string;
 *   currentJpeg: Buffer;
 *   matchedPeople: Array<{ id: string; name: string; reason?: string; confidence: number }>;
 *   nowDate?: Date;
 *   sceneTag?: string;
 *   fetchFn?: typeof fetch;
 * }} params
 * @returns {Promise<{ greeting: string; greetingModel: string; fallbackError?: string }>}
 */
export async function composeGreetingViaFlash(params) {
  const fetchFn = params.fetchFn ?? globalThis.fetch;
  const nowDate = params.nowDate ?? new Date();
  const timeStr = `${String(nowDate.getHours()).padStart(2, '0')}:${String(nowDate.getMinutes()).padStart(2, '0')}`;
  const sceneHint = SCENE_HINT_TEXT[params.sceneTag || ''] || '在客厅里';
  const roster = params.matchedPeople
    .map(p => `- 称呼：${p.name}（触发原因：${p.reason || 'armed'}，置信度 ${Math.round(p.confidence * 100)}%）`)
    .join('\n');
  const isReturning = params.sceneTag === 'entering' || params.matchedPeople.some(p => p.reason === 'away_return');
  const returnRule = isReturning
    ? '可自然带一句刚回来的寒暄（如“回来啦”）或结合时间与画面状态打招呼。'
    : '请直接按当前时间和画面状态自然问候（例如早/午/晚安好、在忙什么或休息一下），不要说“回来啦”。';

  const prompt = `你是家庭 AI 管家 F.R.I.D.A.Y.。系统已确认画面中出现了以下家人：
${roster}
当前本地时间：${timeStr}；动作状态参考：${sceneHint}。

请结合这张客厅实时画面，生成 1 句自然、简短、有人情味的中文口语问候给智能音箱直接朗读：
1. 称呼必须严格使用上面给出的“称呼”（例如“老板”或“郭蛋蛋”；如果多人在场就自然合并成一句）。
2. ${returnRule}
3. 输出完整的一句话（约 6 到 24 个汉字），直接输出纯中文文本，不要英文、引号、括号、表情符号、Markdown 或解释。`;

  const candidates = [params.model || 'gemini-3.8-flash', ...FALLBACK_VISION_MODELS].filter(
    (m, idx, arr) => Boolean(m) && arr.indexOf(m) === idx,
  );

  let lastErr = 'Flash greeting failed';
  for (const model of candidates) {
    try {
      const endpoint = buildGenerateContentUrl(params.baseUrl, model);
      const res = await postGenerateContentWithThinking({
        endpoint,
        apiKey: params.apiKey,
        timeoutMs: 12_000,
        fetchFn,
        body: {
          contents: [
            {
              role: 'user',
              parts: [
                { inline_data: { mime_type: 'image/jpeg', data: params.currentJpeg.toString('base64') } },
                { text: prompt },
              ],
            },
          ],
          generationConfig: {
            temperature: 0.45,
            maxOutputTokens: 1024,
            thinkingConfig: { thinkingLevel: 'low' },
          },
        },
      });
      if (res.status === 404) {
        lastErr = `Model ${model} returned 404`;
        continue;
      }
      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        lastErr = `Flash HTTP ${res.status}: ${txt.slice(0, 160)}`;
        break;
      }
      const payload = /** @type {Record<string, any>} */ (await res.json());
      const { text: answerText, finishReason } = extractAnswerText(payload);
      const clean = sanitizeSpokenGreeting(answerText);
      if (isValidSpokenGreeting(clean, params.matchedPeople, finishReason)) {
        return { greeting: clean, greetingModel: model };
      }
      lastErr = `Rejected invalid/truncated flash output (model=${model}, finishReason=${finishReason || 'unknown'}, text=${JSON.stringify(clean)})`;
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
      break;
    }
  }

  return {
    greeting: buildFallbackGreeting(params.matchedPeople, nowDate, params.sceneTag),
    greetingModel: 'fallback-template',
    fallbackError: lastErr,
  };
}

/**
 * Legacy single-shot Flash recognition + greeting fallback (used if Decisions API is unavailable).
 * @param {{
 *   apiKey: string;
 *   baseUrl?: string;
 *   model?: string;
 *   currentJpeg: Buffer;
 *   peopleWithRefs: Array<{ id: string; name: string; role: string; reason?: string; refs: Array<{ mime: string; bytes: Buffer }> }>;
 *   nowDate?: Date;
 *   minConfidence?: number;
 *   fetchFn?: typeof fetch;
 * }} params
 */
async function identifyAndComposeViaFlash(params) {
  const fetchFn = params.fetchFn ?? globalThis.fetch;
  const nowDate = params.nowDate ?? new Date();
  const minConfidence = Number.isFinite(params.minConfidence) ? Number(params.minConfidence) : 0.75;
  const timeStr = `${String(nowDate.getHours()).padStart(2, '0')}:${String(nowDate.getMinutes()).padStart(2, '0')}`;

  /** @type {Array<Record<string, unknown>>} */
  const parts = [];
  for (const person of params.peopleWithRefs) {
    if (!person.refs.length) continue;
    parts.push({
      text: `参考人物【${person.name}】(id=${person.id}, reason=${person.reason || 'armed'}) 的参考照片如下：`,
    });
    for (const ref of person.refs.slice(0, MAX_REFS_PER_PERSON)) {
      parts.push({
        inline_data: {
          mime_type: ref.mime,
          data: ref.bytes.toString('base64'),
        },
      });
    }
  }

  parts.push({ text: `当前客厅监控实时画面（当前时间 ${timeStr}）：` });
  parts.push({
    inline_data: {
      mime_type: 'image/jpeg',
      data: params.currentJpeg.toString('base64'),
    },
  });

  const personRoster = params.peopleWithRefs
    .map(p => `- id="${p.id}", name="${p.name}" (${p.reason || 'armed'})`)
    .join('\n');

  parts.push({
    text: `你是家庭 AI 管家 F.R.I.D.A.Y.。请比对上面的参考照与“当前客厅监控实时画面”，判断画面里是否出现了以下已录入人员：
${personRoster}

严格要求：
1. 只有能清晰辨认为某位参考人物本人时才列入 matched（拿不准、背影完全看不清或只是路人请勿列入）。
2. 为命中人员生成 1 句简短自然的中文口语问候 greeting（最多 24 个汉字，称呼必须严格使用对方的 name，如“老板”或“郭蛋蛋”；如果两人都在画面里则自然合并成一句；不要带 Markdown、括号或表情符号，适合智能音箱直接朗读；可根据时间 ${timeStr} 或画面状态比如刚回来/在忙自然寒暄）。
3. 如果 matched 为空，greeting 设为空字符串 ""。
4. 仅输出纯 JSON，不要任何多余解释：
{"matched":[{"id":"boss","confidence":0.92,"sceneNote":"坐在沙发前"}],"greeting":"老板，回来啦"}`,
  });

  const candidates = [params.model || 'gemini-3.8-flash', ...FALLBACK_VISION_MODELS].filter(
    (m, idx, arr) => Boolean(m) && arr.indexOf(m) === idx,
  );

  let lastErr = 'Vision request failed';
  for (const model of candidates) {
    const endpoint = buildGenerateContentUrl(params.baseUrl, model);
    const res = await postGenerateContentWithThinking({
      endpoint,
      apiKey: params.apiKey,
      timeoutMs: 25_000,
      fetchFn,
      body: {
        contents: [{ role: 'user', parts }],
        generationConfig: {
          temperature: 0.2,
          maxOutputTokens: 1024,
          thinkingConfig: { thinkingLevel: 'low' },
        },
      },
    });

    if (res.status === 404) {
      lastErr = `Model ${model} returned 404`;
      continue;
    }
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Vision API HTTP ${res.status}: ${txt.slice(0, 200)}`);
    }
    const payload = /** @type {Record<string, any>} */ (await res.json());
    const { text: rawText } = extractAnswerText(payload);
    const parsed = parseGreeterVisionJson(rawText);
    const allowedIds = new Set(params.peopleWithRefs.map(p => p.id));
    const matched = parsed.matched.filter(m => allowedIds.has(m.id) && m.confidence >= minConfidence);
    return {
      model,
      matched,
      greeting: matched.length > 0 ? parsed.greeting : '',
    };
  }
  throw new Error(lastErr);
}

/**
 * Identify enrolled people via JEV (`gemini-decision-1`) and, only when matched,
 * compose a personalized spoken greeting via Flash (`gemini-3.8-flash`).
 * @param {{
 *   apiKey: string;
 *   baseUrl: string;
 *   model: string;
 *   currentJpeg: Buffer;
 *   peopleWithRefs: Array<{ id: string; name: string; role: string; reason?: string; refs: Array<{ mime: string; bytes: Buffer }> }>;
 *   nowDate?: Date;
 *   minConfidence?: number;
 *   fetchFn?: typeof fetch;
 * }} params
 * @returns {Promise<{
 *   model: string;
 *   recognitionModel: string;
 *   greetingModel: string | null;
 *   sceneTag: string;
 *   scores: Record<string, number>;
 *   matched: Array<{ id: string; confidence: number; sceneNote: string }>;
 *   greeting: string;
 *   jevFallbackReason?: string;
 *   flashFallbackError?: string;
 * }>}
 */
export async function identifyAndComposeGreeting(params) {
  const nowDate = params.nowDate ?? new Date();
  try {
    const jev = await identifyPeopleViaJev(params);
    if (jev.matched.length === 0) {
      return {
        model: jev.model,
        recognitionModel: jev.model,
        greetingModel: null,
        sceneTag: jev.sceneTag,
        scores: jev.scores,
        matched: [],
        greeting: '',
      };
    }

    const byId = new Map(params.peopleWithRefs.map(p => [p.id, p]));
    const matchedPeople = jev.matched.map(m => {
      const p = byId.get(m.id);
      return {
        id: m.id,
        name: p?.name || m.id,
        reason: p?.reason,
        confidence: m.confidence,
      };
    });

    const flash = await composeGreetingViaFlash({
      apiKey: params.apiKey,
      baseUrl: params.baseUrl,
      model: params.model,
      currentJpeg: params.currentJpeg,
      matchedPeople,
      nowDate,
      sceneTag: jev.sceneTag,
      fetchFn: params.fetchFn,
    });

    return {
      model: `${jev.model}+${flash.greetingModel}`,
      recognitionModel: jev.model,
      greetingModel: flash.greetingModel,
      sceneTag: jev.sceneTag,
      scores: jev.scores,
      matched: jev.matched,
      greeting: flash.greeting,
      ...(flash.fallbackError ? { flashFallbackError: flash.fallbackError } : {}),
    };
  } catch (jevErr) {
    const jevFallbackReason = jevErr instanceof Error ? jevErr.message : String(jevErr);
    const legacy = await identifyAndComposeViaFlash(params);
    /** @type {Record<string, number>} */
    const scores = {};
    for (const m of legacy.matched) scores[m.id] = m.confidence;
    return {
      model: legacy.model,
      recognitionModel: legacy.model,
      greetingModel: legacy.matched.length > 0 ? legacy.model : null,
      sceneTag: legacy.matched[0]?.sceneNote || '',
      scores,
      matched: legacy.matched,
      greeting: legacy.greeting,
      jevFallbackReason,
    };
  }
}

/**
 * Speak greeting via local XiaoAI speaker (LX06) over SSH.
 * @param {string} greetingText
 * @param {{ homeDir?: string; env?: Record<string, string | undefined>; execSshFn?: typeof execSshText }} [options]
 */
export async function speakViaXiaoai(greetingText, options = {}) {
  const text = String(greetingText ?? '').trim();
  if (!text) return { ok: false, reason: 'empty greeting' };
  const discovered = discoverOptionalXiaoaiSshFromSqlite(
    { homeDir: options.homeDir, env: options.env },
    'lx06',
  );
  if (!discovered?.target) {
    return { ok: false, reason: '未发现可用的小爱音箱 SSH 目标' };
  }
  const execFn = options.execSshFn ?? execSshText;
  const payload = JSON.stringify({ text, save: 0 });
  const cmd = `ubus call mibrain text_to_speech ${shellQuote(payload)} >/dev/null 2>&1 || /usr/sbin/tts_play.sh ${shellQuote(text)}`;
  const res = await execFn(discovered.target, cmd, {
    timeoutMs: 12_000,
    homeDir: options.homeDir,
    allowLegacyRsa: true,
  });
  if (res.code !== 0) {
    return { ok: false, reason: res.stderr.trim() || `exit=${res.code}` };
  }
  return { ok: true, targetId: discovered.target.id };
}

/**
 * Trigger happy expression and greeting banner on local CS80 companion face daemon.
 * @param {string} greetingText
 * @param {{ fetchFn?: typeof fetch; cs80Url?: string }} [options]
 */
export async function expressViaCs80(greetingText, options = {}) {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const baseUrl = String(options.cs80Url || 'http://127.0.0.1:8788').replace(/\/+$/, '');
  try {
    const res = await fetchFn(`${baseUrl}/api/control`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'express',
        expr: 'happy',
        poke: 'bounce',
        holdSec: 12,
        text: greetingText,
      }),
      signal: AbortSignal.timeout(4_000),
    });
    return { ok: res.ok, status: res.status };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}
