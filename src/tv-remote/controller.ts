import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveEnv, resolvePluginDataDir } from '../paths.js';
import {
  collectVoiceHotwords,
  encodeFloat32ToWavBuffer,
  transcribeWithGemini,
} from '../xiaoai/asr-engine.js';
import { normalizeUtteranceSamples } from '../xiaoai/audio-frontend.js';
import { cleanXiaoaiAsrUtterance } from '../xiaoai/utterance-utils.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_BRIDGE_SCRIPT = resolve(REPO_ROOT, 'scripts', 'g9n9n-ble-bridge.py');
const DEFAULT_TV_SERVER_MODULE = resolve(REPO_ROOT, 'mcp', 'tv-server.mjs');

const NAV_AND_MEDIA_KEYS = new Set([
  'up',
  'down',
  'left',
  'right',
  'ok',
  'back',
  'home',
  'menu',
  'play_pause',
]);

const VOLUME_KEYS = new Set(['vol_up', 'vol_down']);

const DEFAULT_MAX_NAV_QUEUE = 2;
const DEFAULT_POWER_DEBOUNCE_MS = 1_500;
const DEFAULT_MUTE_DEBOUNCE_MS = 350;
const DEFAULT_APP_LAUNCH_DEBOUNCE_MS = 500;
const DEFAULT_MIN_VOICE_DURATION_MS = 200;
const DEFAULT_MIN_VOICE_RMS = 0.0002;
const DEFAULT_RESTART_BACKOFF_MS = [1_500, 3_000, 6_000, 12_000, 25_000];

export interface TvRemoteBridgeEvent {
  type: 'ready' | 'connection' | 'key' | 'voice_start' | 'voice_mode' | 'voice_end' | 'voice_cancel' | 'error';
  ts?: number;
  mac?: string;
  name?: string;
  connected?: boolean;
  attached?: boolean;
  battery?: number | null;
  reason?: string;
  key?: string;
  action?: 'press' | 'repeat' | 'long_press';
  code?: number;
  mode?: 'pending' | 'hands_free' | 'ptt';
  trigger?: string;
  heldMs?: number;
  sampleRate?: number;
  channels?: number;
  durationMs?: number;
  frames?: number;
  syncCount?: number;
  syncExact?: number;
  syncResyncs?: number;
  pcmBase64?: string;
  message?: string;
}

export interface TvRemoteConfig {
  enabled?: boolean;
  mode?: 'embedded' | 'external';
  mac?: string;
  channelId?: string;
  targetId?: string;
  youtubeApp?: string;
  netflixApp?: string;
  asrProvider?: 'local' | 'cloud';
  holdThresholdMs?: number;
  maxHandsfreeMs?: number;
}

export interface ExternalTvRemoteVoiceUtterance {
  pcmPath: string;
  sampleRate?: number;
  durationMs?: number;
  mode?: 'hands_free' | 'ptt';
  frames?: number;
  syncCount?: number;
  syncExact?: number;
  syncResyncs?: number;
  channelId?: string;
  targetId?: string;
}

export type MappedRemoteAction =
  | { kind: 'nav_key'; key: string; longPress: boolean }
  | { kind: 'volume_step'; delta: number }
  | { kind: 'toggle_mute' }
  | { kind: 'launch_app'; app: string; sourceKey: string }
  | { kind: 'toggle_power' }
  | { kind: 'ignore' };

export interface TvServerModuleLike {
  loadTvMcpConfig(homeDir?: string): {
    homeDir: string;
    configPath: string;
    tvHost: string;
    tvToken: string;
    agentPort: number;
    irSshTarget: string;
    adbTarget: string;
    appAliases: Record<string, string[]>;
  };
  tvHttpRequest(
    cfg: unknown,
    path: string,
    opts?: { method?: string; body?: unknown; timeoutMs?: number },
    deps?: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  executeTvTool(
    name: string,
    rawArgs?: Record<string, unknown>,
    deps?: Record<string, unknown>,
  ): Promise<{ isError?: boolean; content: Array<{ type: string; text?: string }> }>;
}

export interface TvRemoteStatusSnapshot {
  enabled: boolean;
  running: boolean;
  mac: string;
  name: string;
  connected: boolean;
  attached: boolean;
  battery: number | null;
  voiceState: 'idle' | 'listening' | 'transcribing';
  lastKey?: { key: string; action: string; at: number };
  lastVoice?: { text: string; mode: string; durationMs: number; at: number };
  lastError?: string;
}

export interface TvRemoteControllerOptions {
  homeDir: string;
  bridgeScriptPath?: string;
  tvServerModule?: TvServerModuleLike;
  resolveGoogleCredentials: () => Promise<{ apiKey: string; baseUrl?: string } | undefined>;
  onVoicePhase: (
    phase: 'listening' | 'transcribing' | 'idle',
    opts?: { channelId?: string; targetId?: string },
  ) => Promise<void> | void;
  onVoiceUtterance: (input: {
    text: string;
    samples?: Float32Array;
    sampleRate?: number;
    channelId?: string;
    targetId?: string;
  }) => Promise<{ ok: boolean; action: string; reason?: string }>;
  onVoiceNotice?: (text: string, opts?: { channelId?: string; targetId?: string }) => boolean | void;
  transcribeAudio?: (params: {
    samples: Float32Array;
    sampleRate: number;
    apiKey: string;
    baseUrl?: string;
    hotwords: readonly string[];
  }) => Promise<{ text: string; latencyMs: number }>;
  transcribeLocalFallback?: (params: {
    samples: Float32Array;
    sampleRate: number;
    hotwords: readonly string[];
  }) => Promise<string | undefined>;
  spawnBridge?: (scriptPath: string, args: string[]) => ChildProcessByStdio<null, Readable, Readable>;
  now?: () => number;
  platform?: NodeJS.Platform;
}

/** Decode signed 16-bit little-endian mono PCM bytes into normalized [-1, 1] Float32Array. */
export function pcm16LeToFloat32(buf: Buffer): Float32Array {
  const sampleCount = Math.floor(buf.length / 2);
  const out = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    out[i] = buf.readInt16LE(i * 2) / 32768;
  }
  return out;
}

/** Compute root-mean-square energy of normalized Float32 PCM samples. */
export function computePcmRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i]!;
    sum += v * v;
  }
  return Math.sqrt(sum / samples.length);
}

/**
 * Trim dead leading/trailing thumb-press silence before offline SenseVoice ASR
 * (keeping 140ms lead + 160ms trail padding) to cut CPU latency without clipping speech.
 */
export function trimRemoteUtteranceSilence(samples: Float32Array, sampleRate = 16_000): Float32Array {
  const frameSize = Math.max(1, Math.round(sampleRate * 0.02));
  if (samples.length <= frameSize * 20) return samples;
  const frameCount = Math.floor(samples.length / frameSize);
  const frameRms = new Float32Array(frameCount);
  let peakRms = 0;
  for (let f = 0; f < frameCount; f++) {
    let sum = 0;
    const base = f * frameSize;
    for (let i = 0; i < frameSize; i++) {
      const v = samples[base + i]!;
      sum += v * v;
    }
    const r = Math.sqrt(sum / frameSize);
    frameRms[f] = r;
    if (r > peakRms) peakRms = r;
  }
  if (peakRms < 0.002) return samples;
  const threshold = Math.max(0.0025, peakRms * 0.08);
  let first = -1;
  let last = -1;
  for (let f = 0; f < frameCount; f++) {
    if (frameRms[f]! >= threshold) {
      if (first === -1) first = f;
      last = f;
    }
  }
  if (first === -1 || last === -1) return samples;
  const leadPad = Math.round(sampleRate * 0.14);
  const trailPad = Math.round(sampleRate * 0.16);
  const startIdx = Math.max(0, first * frameSize - leadPad);
  const endIdx = Math.min(samples.length, (last + 1) * frameSize + trailPad);
  if (endIdx - startIdx >= samples.length * 0.92) return samples;
  return samples.subarray(startIdx, endIdx);
}

/** Map a G9N9N remote key event to its configured TV action. */
export function mapRemoteKeyAction(
  key: string,
  action: 'press' | 'repeat' | 'long_press' = 'press',
  config: TvRemoteConfig = {},
): MappedRemoteAction {
  const k = key.trim().toLowerCase();
  if (!k) return { kind: 'ignore' };
  if (NAV_AND_MEDIA_KEYS.has(k)) {
    return { kind: 'nav_key', key: k, longPress: k === 'ok' && action === 'long_press' };
  }
  if (VOLUME_KEYS.has(k)) {
    return { kind: 'volume_step', delta: k === 'vol_up' ? 1 : -1 };
  }
  if (k === 'mute') {
    return { kind: 'toggle_mute' };
  }
  if (k === 'youtube') {
    return { kind: 'launch_app', app: config.youtubeApp?.trim() || 'bilibili', sourceKey: 'youtube' };
  }
  if (k === 'netflix') {
    return { kind: 'launch_app', app: config.netflixApp?.trim() || '影视仓', sourceKey: 'netflix' };
  }
  if (k === 'input') {
    return { kind: 'nav_key', key: 'menu', longPress: false };
  }
  if (k === 'power') {
    return { kind: 'toggle_power' };
  }
  return { kind: 'ignore' };
}

/**
 * Supervises `scripts/g9n9n-ble-bridge.py`, dispatches physical TV keys with
 * ultra-low latency (`waitChangeMs: 0`), handles custom function/power keys,
 * and routes ATVV 16 kHz voice utterances directly into Friday's XiaoAI pipeline.
 */
export class TvRemoteController {
  private readonly homeDir: string;
  private readonly bridgeScriptPath: string;
  private readonly now: () => number;
  private readonly platform: NodeJS.Platform;

  private tvModulePromise?: Promise<TvServerModuleLike>;
  private child?: ChildProcessByStdio<null, Readable, Readable>;
  private restartTimer?: ReturnType<typeof setTimeout>;
  private restartAttempts = 0;
  private started = false;
  private closing = false;

  // Bounded nav key queue so D-pad stops instantly on release without backlog overshoot
  private navQueue: Array<{ key: string; longPress: boolean }> = [];
  private navInFlight = false;

  // Coalesced volume delta sender so rapid holds stay smooth
  private pendingVolumeDelta = 0;
  private volumeInFlight = false;

  // Single-flight / debounced guards for state-toggling keys
  private powerInFlight = false;
  private lastPowerAt = 0;
  private muteInFlight = false;
  private lastMuteAt = 0;
  private lastAppLaunchAt = 0;

  // Serialized voice processing chain
  private voiceChain: Promise<void> = Promise.resolve();
  private inFlightOperations = new Set<Promise<unknown>>();

  private snapshot: TvRemoteStatusSnapshot = {
    enabled: false,
    running: false,
    mac: '',
    name: '',
    connected: false,
    attached: false,
    battery: null,
    voiceState: 'idle',
  };

  constructor(private readonly options: TvRemoteControllerOptions) {
    this.homeDir = options.homeDir;
    this.bridgeScriptPath = options.bridgeScriptPath ?? DEFAULT_BRIDGE_SCRIPT;
    this.now = options.now ?? (() => Date.now());
    this.platform = options.platform ?? process.platform;
    if (options.tvServerModule) {
      this.tvModulePromise = Promise.resolve(options.tvServerModule);
    }
  }

  private dataDir(): string {
    return resolvePluginDataDir(this.homeDir, 'tv-remote');
  }

  private loadConfig(): TvRemoteConfig {
    const cfgPath = join(this.dataDir(), 'config.json');
    let disk: TvRemoteConfig = {};
    if (existsSync(cfgPath)) {
      try {
        const parsed = JSON.parse(readFileSync(cfgPath, 'utf8')) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          disk = parsed as TvRemoteConfig;
        }
      } catch {
        // Ignore malformed optional config file
      }
    }
    const envMac = resolveEnv('FRIDAY_TV_REMOTE_MAC')?.trim();
    const envMode = resolveEnv('FRIDAY_TV_REMOTE_MODE')?.trim().toLowerCase();
    const envChannel = resolveEnv('FRIDAY_TV_REMOTE_CHANNEL_ID')?.trim();
    const envTarget = resolveEnv('FRIDAY_TV_REMOTE_TARGET_ID')?.trim();
    const envAsr = resolveEnv('FRIDAY_TV_REMOTE_ASR')?.trim().toLowerCase();
    const mode: 'embedded' | 'external' | undefined = envMode === 'external'
      ? 'external'
      : envMode === 'embedded'
        ? 'embedded'
        : disk.mode;
    const asrProvider: 'local' | 'cloud' | undefined = envAsr === 'cloud'
      ? 'cloud'
      : envAsr === 'local'
        ? 'local'
        : disk.asrProvider;
    return {
      ...disk,
      ...(mode ? { mode } : {}),
      ...(envMac ? { mac: envMac } : {}),
      ...(envChannel ? { channelId: envChannel } : {}),
      ...(envTarget ? { targetId: envTarget } : {}),
      ...(asrProvider ? { asrProvider } : {}),
    };
  }

  /** Detect whether the standalone `friday-tv-remote.service` daemon owns the BLE remote. */
  isStandaloneDaemonActive(): { active: boolean; pid?: number; reason?: string } {
    const cfg = this.loadConfig();
    if (cfg.mode === 'external') {
      return { active: true, reason: 'config' };
    }
    if (cfg.mode === 'embedded') {
      return { active: false };
    }
    const lockPath = join(this.dataDir(), 'daemon.lock');
    if (existsSync(lockPath)) {
      try {
        const raw = readFileSync(lockPath, 'utf8').trim();
        const pid = Number.parseInt(raw, 10);
        if (Number.isInteger(pid) && pid > 1) {
          process.kill(pid, 0);
          return { active: true, pid, reason: 'daemon.lock' };
        }
      } catch {
        // Stale lock file (process exited) -> fall back cleanly
      }
    }
    return { active: false };
  }

  shouldEnable(): boolean {
    const envFlag = resolveEnv('FRIDAY_TV_REMOTE_ENABLED')?.trim().toLowerCase();
    if (envFlag === '0' || envFlag === 'false' || envFlag === 'off') return false;
    if (this.platform !== 'linux') return false;
    const cfg = this.loadConfig();
    if (cfg.enabled === false) return false;
    if (envFlag === '1' || envFlag === 'true' || envFlag === 'on' || cfg.enabled === true) {
      return existsSync(this.bridgeScriptPath);
    }
    // Auto-enable when running on a host with TV MCP configured and the bridge script present
    const tvConfigPath = join(this.homeDir, 'mcp', 'tv', 'config.json');
    return existsSync(tvConfigPath) && existsSync(this.bridgeScriptPath);
  }

  getStatus(): TvRemoteStatusSnapshot {
    return { ...this.snapshot };
  }

  start(): boolean {
    if (this.started || this.closing) return false;
    if (!this.shouldEnable()) {
      this.snapshot.enabled = false;
      return false;
    }
    this.started = true;
    this.snapshot.enabled = true;
    const standalone = this.isStandaloneDaemonActive();
    if (standalone.active) {
      console.log(
        `[tv-remote] standalone daemon active (${standalone.reason}${standalone.pid ? ` pid=${standalone.pid}` : ''}); `
        + 'skipping embedded bridge and serving voice IPC only',
      );
      return true;
    }
    this.spawnBridgeProcess();
    return true;
  }

  /** Handle voice phase notifications pushed by the standalone `friday-tv-remote` daemon. */
  async handleExternalVoicePhase(
    phase: 'listening' | 'idle',
    opts?: { channelId?: string; targetId?: string },
  ): Promise<{ ok: true; phase: 'listening' | 'idle' }> {
    const cfg = this.loadConfig();
    this.snapshot.voiceState = phase;
    this.writeControllerState();
    await Promise.resolve(
      this.options.onVoicePhase(phase, {
        channelId: opts?.channelId?.trim() || cfg.channelId,
        targetId: opts?.targetId?.trim() || cfg.targetId,
      }),
    ).catch((err) => {
      console.warn(`[tv-remote] external voice phase (${phase}) hook failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    return { ok: true, phase };
  }

  /** Handle PCM utterance files pushed by the standalone `friday-tv-remote` daemon over service.sock. */
  handleExternalVoiceUtterance(input: ExternalTvRemoteVoiceUtterance): { ok: true; queued: true } {
    const dir = resolve(this.dataDir());
    const resolvedPath = resolve(String(input.pcmPath ?? ''));
    const rel = relative(dir, resolvedPath);
    const fname = basename(resolvedPath);
    if (!rel || rel.startsWith('..') || rel.includes('/') || rel.includes('\\') || !/^voice-[A-Za-z0-9._-]+\.pcm$/.test(fname)) {
      throw new Error('Invalid tv-remote voice pcmPath');
    }
    const maxPcmBytes = 4 * 1024 * 1024;
    let pcmBuf: Buffer;
    try {
      const st = statSync(resolvedPath);
      if (!st.isFile() || st.size <= 0 || st.size > maxPcmBytes) {
        throw new Error(`Invalid tv-remote PCM file size: ${st.size}`);
      }
      pcmBuf = readFileSync(resolvedPath);
    } finally {
      try {
        unlinkSync(resolvedPath);
      } catch {
        // Ignore cleanup failure if file was missing
      }
    }
    this.enqueueVoicePcm(pcmBuf, {
      mode: input.mode ?? 'ptt',
      sampleRate: input.sampleRate,
      frames: input.frames,
      syncCount: input.syncCount,
      syncExact: input.syncExact,
      syncResyncs: input.syncResyncs,
      channelId: input.channelId,
      targetId: input.targetId,
    });
    return { ok: true, queued: true };
  }

  async close(): Promise<void> {
    this.closing = true;
    this.started = false;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
    const child = this.child;
    this.child = undefined;
    this.snapshot.running = false;
    this.snapshot.connected = false;
    this.snapshot.attached = false;
    if (child && child.exitCode === null && !child.killed) {
      await new Promise<void>((done) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(killTimer);
          done();
        };
        const killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // Process may have exited
          }
          finish();
        }, 2_500);
        killTimer.unref?.();
        child.once('exit', finish);
        try {
          child.kill('SIGTERM');
        } catch {
          finish();
        }
      });
    }
    if (this.inFlightOperations.size > 0) {
      await Promise.allSettled([...this.inFlightOperations]);
    }
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    this.inFlightOperations.add(promise);
    void promise.finally(() => this.inFlightOperations.delete(promise));
    return promise;
  }

  private loadTvModule(): Promise<TvServerModuleLike> {
    if (!this.tvModulePromise) {
      const modUrl = pathToFileURL(DEFAULT_TV_SERVER_MODULE).href;
      this.tvModulePromise = import(modUrl) as Promise<TvServerModuleLike>;
    }
    return this.tvModulePromise;
  }

  private spawnBridgeProcess(): void {
    if (this.closing || !this.started) return;
    const cfg = this.loadConfig();
    const dir = this.dataDir();
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch {
      // Ignore directory creation failure
    }
    const args = [
      this.bridgeScriptPath,
      '--voice-lock-file', join(dir, 'ble-voice.lock'),
      '--laifen-state-file', join(resolvePluginDataDir(this.homeDir, 'laifen'), 'watch-state.json'),
      '--state-file', join(dir, 'bridge-state.json'),
    ];
    if (cfg.mac?.trim()) {
      args.push('--mac', cfg.mac.trim());
    }
    if (typeof cfg.holdThresholdMs === 'number' && Number.isFinite(cfg.holdThresholdMs)) {
      args.push('--hold-threshold-ms', String(Math.round(cfg.holdThresholdMs)));
    }
    if (typeof cfg.maxHandsfreeMs === 'number' && Number.isFinite(cfg.maxHandsfreeMs)) {
      args.push('--max-handsfree-ms', String(Math.round(cfg.maxHandsfreeMs)));
    }

    const child = this.options.spawnBridge
      ? this.options.spawnBridge(this.bridgeScriptPath, args.slice(1))
      : spawn('/usr/bin/python3', ['-u', ...args], {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, PYTHONUNBUFFERED: '1' },
        });
    this.child = child;
    this.snapshot.running = true;

    const rl = createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const event = JSON.parse(trimmed) as TvRemoteBridgeEvent;
        this.handleBridgeEvent(event);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[tv-remote] invalid bridge JSON: ${msg}`);
      }
    });

    const errRl = createInterface({ input: child.stderr });
    errRl.on('line', (line) => {
      const trimmed = line.trim();
      if (trimmed) {
        console.log(trimmed);
      }
    });

    child.once('error', (err) => {
      this.snapshot.lastError = err.message;
      console.warn(`[tv-remote] bridge spawn error: ${err.message}`);
    });

    child.once('exit', (code, signal) => {
      rl.close();
      errRl.close();
      if (this.child === child) {
        this.child = undefined;
      }
      this.snapshot.running = false;
      this.snapshot.connected = false;
      this.snapshot.attached = false;
      if (this.closing || !this.started) return;
      const delayMs = DEFAULT_RESTART_BACKOFF_MS[Math.min(this.restartAttempts, DEFAULT_RESTART_BACKOFF_MS.length - 1)]!;
      this.restartAttempts += 1;
      console.warn(`[tv-remote] bridge exited (code=${code}, signal=${signal}); restarting in ${delayMs}ms`);
      this.restartTimer = setTimeout(() => {
        this.restartTimer = undefined;
        this.spawnBridgeProcess();
      }, delayMs);
      this.restartTimer.unref?.();
    });
  }

  /** Exposed for deterministic unit testing as well as live bridge event routing. */
  handleBridgeEvent(event: TvRemoteBridgeEvent): void {
    if (this.closing || !event || typeof event !== 'object') return;
    switch (event.type) {
      case 'ready': {
        this.restartAttempts = 0;
        if (event.mac) this.snapshot.mac = event.mac;
        if (event.name) this.snapshot.name = event.name;
        this.snapshot.connected = Boolean(event.connected);
        this.snapshot.attached = Boolean(event.attached);
        if (event.battery !== undefined) this.snapshot.battery = event.battery;
        this.writeControllerState();
        console.log(
          `[tv-remote] ready mac=${this.snapshot.mac || 'auto'} connected=${this.snapshot.connected} battery=${this.snapshot.battery ?? '--'}%`,
        );
        return;
      }
      case 'connection': {
        if (event.mac) this.snapshot.mac = event.mac;
        if (event.name) this.snapshot.name = event.name;
        this.snapshot.connected = Boolean(event.connected);
        this.snapshot.attached = Boolean(event.connected);
        if (event.battery !== undefined) this.snapshot.battery = event.battery;
        this.writeControllerState();
        return;
      }
      case 'key': {
        if (!event.key) return;
        const action = event.action ?? 'press';
        this.snapshot.lastKey = { key: event.key, action, at: this.now() };
        const codeHex = typeof event.code === 'number' ? ` code=0x${event.code.toString(16).padStart(2, '0')}` : '';
        console.log(`[tv-remote] key=${event.key} action=${action}${codeHex}`);
        this.dispatchKey(event.key, action);
        return;
      }
      case 'voice_start': {
        this.snapshot.voiceState = 'listening';
        this.writeControllerState();
        const cfg = this.loadConfig();
        void this.track(
          Promise.resolve(
            this.options.onVoicePhase('listening', {
              channelId: cfg.channelId,
              targetId: cfg.targetId,
            }),
          ).catch((err) => {
            console.warn(`[tv-remote] voice_start phase hook failed: ${err instanceof Error ? err.message : String(err)}`);
          }),
        );
        return;
      }
      case 'voice_mode': {
        console.log(`[tv-remote] voice mode=${event.mode} heldMs=${event.heldMs ?? 0}`);
        return;
      }
      case 'voice_cancel': {
        this.snapshot.voiceState = 'idle';
        this.writeControllerState();
        const cfg = this.loadConfig();
        void this.track(
          Promise.resolve(
            this.options.onVoicePhase('idle', {
              channelId: cfg.channelId,
              targetId: cfg.targetId,
            }),
          ).catch(() => {}),
        );
        return;
      }
      case 'voice_end': {
        this.enqueueVoiceUtterance(event);
        return;
      }
      case 'error': {
        this.snapshot.lastError = event.message ?? 'unknown bridge error';
        this.writeControllerState();
        console.warn(`[tv-remote] bridge error: ${this.snapshot.lastError}`);
        return;
      }
    }
  }

  private dispatchKey(key: string, action: 'press' | 'repeat' | 'long_press'): void {
    const cfg = this.loadConfig();
    const mapped = mapRemoteKeyAction(key, action, cfg);
    switch (mapped.kind) {
      case 'nav_key': {
        this.enqueueNavKey(mapped.key, mapped.longPress);
        return;
      }
      case 'volume_step': {
        this.enqueueVolumeDelta(mapped.delta);
        return;
      }
      case 'toggle_mute': {
        const now = this.now();
        if (this.muteInFlight || now - this.lastMuteAt < DEFAULT_MUTE_DEBOUNCE_MS) return;
        this.lastMuteAt = now;
        void this.track(this.runToggleMute());
        return;
      }
      case 'launch_app': {
        const now = this.now();
        if (now - this.lastAppLaunchAt < DEFAULT_APP_LAUNCH_DEBOUNCE_MS) return;
        this.lastAppLaunchAt = now;
        void this.track(this.runLaunchApp(mapped.app, mapped.sourceKey));
        return;
      }
      case 'toggle_power': {
        const now = this.now();
        if (this.powerInFlight || now - this.lastPowerAt < DEFAULT_POWER_DEBOUNCE_MS) return;
        this.lastPowerAt = now;
        void this.track(this.runTogglePower());
        return;
      }
      case 'ignore':
        return;
    }
  }

  private enqueueNavKey(key: string, longPress: boolean): void {
    // Drop oldest queued directional repeat if queue exceeds cap so release stops immediately
    if (this.navQueue.length >= DEFAULT_MAX_NAV_QUEUE && ['up', 'down', 'left', 'right'].includes(key)) {
      this.navQueue.shift();
    }
    this.navQueue.push({ key, longPress });
    if (!this.navInFlight) {
      void this.track(this.drainNavQueue());
    }
  }

  private async drainNavQueue(): Promise<void> {
    this.navInFlight = true;
    try {
      while (!this.closing && this.navQueue.length > 0) {
        const next = this.navQueue.shift()!;
        try {
          const tvMod = await this.loadTvModule();
          const tvCfg = tvMod.loadTvMcpConfig(this.homeDir);
          const res = await tvMod.tvHttpRequest(tvCfg, '/act', {
            method: 'POST',
            body: {
              action: 'key',
              key: next.key,
              count: 1,
              ...(next.longPress ? { longPress: true, durationMs: 800 } : {}),
              waitChangeMs: 0,
            },
            timeoutMs: 2_500,
          });
          if (res?.ok === false) {
            const detail = String(res.detail ?? res.error ?? 'tv_agent_rejected');
            console.warn(`[tv-remote] nav key "${next.key}"${next.longPress ? ' (longPress)' : ''} returned ok=false: ${detail}`);
            if (next.longPress || next.key === 'menu') {
              // Auto-bootstrap friday-tv-helper (or fall back to IR for menu) via executeTvTool
              await tvMod.executeTvTool('keys', {
                keys: [{
                  key: next.key,
                  ...(next.longPress ? { longPress: true, durationMs: 800 } : {}),
                  waitChangeMs: 0,
                }],
                waitChangeMs: 0,
              }, { homeDir: this.homeDir });
            }
          }
        } catch (err) {
          this.snapshot.lastError = err instanceof Error ? err.message : String(err);
          console.warn(`[tv-remote] nav key "${next.key}" failed: ${this.snapshot.lastError}`);
          // Clear backlog when TV is asleep/unreachable
          this.navQueue.length = 0;
        }
      }
    } finally {
      this.navInFlight = false;
    }
  }

  private enqueueVolumeDelta(delta: number): void {
    this.pendingVolumeDelta = Math.max(-15, Math.min(15, this.pendingVolumeDelta + delta));
    if (!this.volumeInFlight) {
      void this.track(this.drainVolumeDelta());
    }
  }

  private async drainVolumeDelta(): Promise<void> {
    this.volumeInFlight = true;
    try {
      while (!this.closing && this.pendingVolumeDelta !== 0) {
        const delta = this.pendingVolumeDelta;
        this.pendingVolumeDelta = 0;
        try {
          const tvMod = await this.loadTvModule();
          const tvCfg = tvMod.loadTvMcpConfig(this.homeDir);
          await tvMod.tvHttpRequest(tvCfg, '/act', {
            method: 'POST',
            body: {
              action: 'set_volume',
              delta,
              showUi: true,
            },
            timeoutMs: 2_500,
          });
        } catch (err) {
          this.snapshot.lastError = err instanceof Error ? err.message : String(err);
          console.warn(`[tv-remote] volume delta ${delta} failed: ${this.snapshot.lastError}`);
          this.pendingVolumeDelta = 0;
        }
      }
    } finally {
      this.volumeInFlight = false;
    }
  }

  private async runToggleMute(): Promise<void> {
    this.muteInFlight = true;
    try {
      const tvMod = await this.loadTvModule();
      const tvCfg = tvMod.loadTvMcpConfig(this.homeDir);
      const media = await tvMod.tvHttpRequest(tvCfg, '/media', { method: 'GET', timeoutMs: 2_500 });
      const targetMute = !Boolean(media?.muted);
      await tvMod.tvHttpRequest(tvCfg, '/act', {
        method: 'POST',
        body: {
          action: 'set_volume',
          mute: targetMute,
          showUi: true,
        },
        timeoutMs: 2_500,
      });
      console.log(`[tv-remote] mute -> muted=${targetMute}`);
    } catch (err) {
      this.snapshot.lastError = err instanceof Error ? err.message : String(err);
      console.warn(`[tv-remote] mute toggle failed: ${this.snapshot.lastError}`);
    } finally {
      this.muteInFlight = false;
    }
  }

  private async runLaunchApp(app: string, sourceKey: string): Promise<void> {
    try {
      const tvMod = await this.loadTvModule();
      const res = await tvMod.executeTvTool('open_app', {
        app,
        waitForegroundMs: 0,
        settleMs: 0,
      }, { homeDir: this.homeDir });
      if (res.isError) {
        console.warn(`[tv-remote] shortcut ${sourceKey}->${app} error: ${res.content[0]?.text ?? 'unknown'}`);
      } else {
        console.log(`[tv-remote] shortcut ${sourceKey} -> open_app(${app}) ok`);
      }
    } catch (err) {
      this.snapshot.lastError = err instanceof Error ? err.message : String(err);
      console.warn(`[tv-remote] shortcut ${sourceKey}->${app} failed: ${this.snapshot.lastError}`);
    }
  }

  private async runTogglePower(): Promise<void> {
    this.powerInFlight = true;
    try {
      const tvMod = await this.loadTvModule();
      const res = await tvMod.executeTvTool('power', { state: 'toggle' }, { homeDir: this.homeDir });
      console.log(`[tv-remote] power toggle -> ${res.content[0]?.text?.replace(/\s+/g, ' ').slice(0, 180) ?? 'ok'}`);
    } catch (err) {
      this.snapshot.lastError = err instanceof Error ? err.message : String(err);
      console.warn(`[tv-remote] power toggle failed: ${this.snapshot.lastError}`);
    } finally {
      this.powerInFlight = false;
    }
  }

  private enqueueVoiceUtterance(event: TvRemoteBridgeEvent): void {
    const rawB64 = event.pcmBase64 ?? '';
    const pcmBuf = rawB64 ? Buffer.from(rawB64, 'base64') : Buffer.alloc(0);
    this.enqueueVoicePcm(pcmBuf, {
      mode: event.mode,
      sampleRate: event.sampleRate,
      frames: event.frames,
      syncCount: event.syncCount,
      syncExact: event.syncExact,
      syncResyncs: event.syncResyncs,
    });
  }

  private enqueueVoicePcm(
    pcmBuf: Buffer,
    meta: {
      mode?: 'pending' | 'hands_free' | 'ptt';
      sampleRate?: number;
      frames?: number;
      syncCount?: number;
      syncExact?: number;
      syncResyncs?: number;
      channelId?: string;
      targetId?: string;
    },
  ): void {
    this.voiceChain = this.voiceChain
      .then(() => this.processVoicePcm(pcmBuf, meta))
      .catch((err) => {
        console.warn(`[tv-remote] voice pipeline error: ${err instanceof Error ? err.message : String(err)}`);
      });
    void this.track(this.voiceChain);
  }

  private async processVoicePcm(
    pcmBuf: Buffer,
    event: {
      mode?: 'pending' | 'hands_free' | 'ptt';
      sampleRate?: number;
      frames?: number;
      syncCount?: number;
      syncExact?: number;
      syncResyncs?: number;
      channelId?: string;
      targetId?: string;
    },
  ): Promise<void> {
    const cfg = this.loadConfig();
    const targetOpts = {
      channelId: event.channelId?.trim() || cfg.channelId,
      targetId: event.targetId?.trim() || cfg.targetId,
    };
    const sampleRate = typeof event.sampleRate === 'number' && event.sampleRate >= 8_000 ? event.sampleRate : 16_000;
    if (pcmBuf.length === 0) {
      this.snapshot.voiceState = 'idle';
      this.writeControllerState();
      await Promise.resolve(this.options.onVoicePhase('idle', targetOpts)).catch(() => {});
      return;
    }

    const samples = pcm16LeToFloat32(pcmBuf);
    const durationMs = Math.round((samples.length * 1000) / sampleRate);
    const rms = computePcmRms(samples);

    // Save last captured clip for quick audio-quality diagnostics
    try {
      const dir = this.dataDir();
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, 'last-voice.wav'), encodeFloat32ToWavBuffer(samples, sampleRate), { mode: 0o600 });
    } catch {
      // Best-effort diagnostics clip
    }

    if (durationMs < DEFAULT_MIN_VOICE_DURATION_MS || rms < DEFAULT_MIN_VOICE_RMS) {
      console.log(
        `[tv-remote] ignored silent/short utterance dur=${durationMs}ms rms=${rms.toFixed(5)} `
        + `frames=${event.frames ?? 0} sync=${event.syncCount ?? 0} (exact=${event.syncExact ?? 0} resync=${event.syncResyncs ?? 0})`,
      );
      this.snapshot.voiceState = 'idle';
      this.writeControllerState();
      await Promise.resolve(this.options.onVoicePhase('idle', targetOpts)).catch(() => {});
      return;
    }

    this.snapshot.voiceState = 'transcribing';
    this.writeControllerState();
    await Promise.resolve(this.options.onVoicePhase('transcribing', targetOpts)).catch(() => {});

    let rawText = '';
    const hotwords = collectVoiceHotwords(this.homeDir);
    const trimmedSamples = trimRemoteUtteranceSilence(samples, sampleRate);
    const trimmedDurationMs = Math.round((trimmedSamples.length * 1000) / sampleRate);
    const asrSamples = normalizeUtteranceSamples(trimmedSamples);
    const preferLocal = cfg.asrProvider !== 'cloud' && Boolean(this.options.transcribeLocalFallback);

    let handledByLocal = false;
    if (preferLocal && this.options.transcribeLocalFallback) {
      try {
        const t0 = Date.now();
        const local = await this.options.transcribeLocalFallback({
          samples: asrSamples,
          sampleRate,
          hotwords,
        });
        if (typeof local === 'string') {
          handledByLocal = true;
          rawText = local.trim();
          console.log(
            `[tv-remote] ASR engine=local-sensevoice mode=${event.mode ?? 'ptt'} `
            + `dur=${durationMs}ms trimmed=${trimmedDurationMs}ms rms=${rms.toFixed(4)} `
            + `frames=${event.frames ?? 0} asrMs=${Date.now() - t0} text=${JSON.stringify(rawText)}`,
          );
        }
      } catch (localErr) {
        console.warn(
          `[tv-remote] local SenseVoice ASR error: ${localErr instanceof Error ? localErr.message : String(localErr)}`,
        );
      }
    }

    if (!handledByLocal) {
      try {
        const creds = await this.options.resolveGoogleCredentials();
        if (!creds?.apiKey) {
          throw new Error('Google Gemini API credentials are not configured');
        }
        const transcribeFn = this.options.transcribeAudio
          ?? ((p: { samples: Float32Array; sampleRate: number; apiKey: string; baseUrl?: string; hotwords: readonly string[] }) =>
            transcribeWithGemini({
              samples: p.samples,
              sampleRate: p.sampleRate,
              apiKey: p.apiKey,
              baseUrl: p.baseUrl,
              hotwords: p.hotwords,
            }));
        const asr = await transcribeFn({
          samples: asrSamples,
          sampleRate,
          apiKey: creds.apiKey,
          baseUrl: creds.baseUrl,
          hotwords,
        });
        rawText = asr.text.trim();
        console.log(
          `[tv-remote] ASR engine=gemini mode=${event.mode ?? 'ptt'} dur=${durationMs}ms trimmed=${trimmedDurationMs}ms rms=${rms.toFixed(4)} `
          + `frames=${event.frames ?? 0} sync=${event.syncCount ?? 0} `
          + `(exact=${event.syncExact ?? 0} resync=${event.syncResyncs ?? 0}) `
          + `asrMs=${asr.latencyMs} text=${JSON.stringify(rawText)}`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        let fallbackText = '';
        if (!preferLocal && this.options.transcribeLocalFallback) {
          try {
            const t0 = Date.now();
            const local = await this.options.transcribeLocalFallback({ samples: asrSamples, sampleRate, hotwords });
            fallbackText = (local ?? '').trim();
            if (fallbackText) {
              console.log(
                `[tv-remote] ASR cloud failed (${msg}); local SenseVoice fallback succeeded `
                + `dur=${durationMs}ms trimmed=${trimmedDurationMs}ms rms=${rms.toFixed(4)} asrMs=${Date.now() - t0} text=${JSON.stringify(fallbackText)}`,
              );
            }
          } catch (localErr) {
            console.warn(
              `[tv-remote] local ASR fallback also failed: ${localErr instanceof Error ? localErr.message : String(localErr)}`,
            );
          }
        }
        if (!fallbackText) {
          this.snapshot.lastError = msg;
          this.snapshot.voiceState = 'idle';
          this.writeControllerState();
          console.warn(`[tv-remote] ASR failed: ${msg}`);
          await Promise.resolve(this.options.onVoicePhase('idle', targetOpts)).catch(() => {});
          this.options.onVoiceNotice?.('刚刚没听清，语音识别开小差了，再试一次吧。', targetOpts);
          return;
        }
        rawText = fallbackText;
      }
    }

    const cleaned = cleanXiaoaiAsrUtterance(rawText).trim() || rawText;
    if (!cleaned) {
      this.snapshot.voiceState = 'idle';
      this.writeControllerState();
      await Promise.resolve(this.options.onVoicePhase('idle', targetOpts)).catch(() => {});
      return;
    }

    this.snapshot.lastVoice = {
      text: cleaned,
      mode: event.mode ?? 'ptt',
      durationMs,
      at: this.now(),
    };
    this.snapshot.voiceState = 'idle';
    this.writeControllerState();

    const res = await this.options.onVoiceUtterance({
      text: cleaned,
      samples,
      sampleRate,
      channelId: targetOpts.channelId,
      targetId: targetOpts.targetId,
    });
    if (!res.ok) {
      console.warn(`[tv-remote] utterance ingest rejected: action=${res.action} reason=${res.reason ?? 'unknown'}`);
    }
  }

  private writeControllerState(): void {
    try {
      const dir = this.dataDir();
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, 'controller-state.json'), JSON.stringify({
        ...this.snapshot,
        updatedAt: this.now(),
      }, null, 2), { mode: 0o600 });
    } catch {
      // Best-effort diagnostics snapshot
    }
  }
}
