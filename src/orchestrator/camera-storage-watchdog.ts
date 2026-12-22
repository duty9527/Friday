import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { findFallbackTelegramChannel, WECHAT_PROACTIVE_WINDOW_MS } from '../im/types.js';
import { listPluginsSync, runPlugin, type PluginRunResult } from '../plugin.js';
import { formatFlowSessionId } from '../session.js';
import type { Store } from '../store.js';
import type { MessageOrigin } from '../view.js';
import { isRunningUnderNodeTest } from './subconscious-loop.js';
import { resolveStoreChannelOrigin } from './timer-scheduler.js';

export const DEFAULT_CAMERA_STORAGE_CHECK_INTERVAL_MS = 2 * 60_000;
export const DEFAULT_CAMERA_STORAGE_INITIAL_DELAY_MS = 20_000;

export type CameraAlertDeliveryMode = 'wechat_first' | 'telegram_only' | 'both';

export interface CameraStorageWatchdogHost {
  home: string;
  store: Store;
  mode: 'real' | 'offline';
  closingSignal: AbortSignal;
  isClosing: () => boolean;
  notifyOutbound: () => void;
  enabled?: boolean;
  nowFn?: () => number;
  platform?: string;
  checkIntervalMs?: number;
  initialDelayMs?: number;
  runPluginFn?: typeof runPlugin;
  listPluginsFn?: typeof listPluginsSync;
}

function readJsonRecordSafe(filePath: string): Record<string, unknown> | null {
  try {
    if (!existsSync(filePath)) return null;
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function normalizeDeliveryMode(raw: unknown): CameraAlertDeliveryMode {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'telegram_only' || s === 'telegram' || s === 'tg') return 'telegram_only';
  if (s === 'both' || s === 'all' || s === 'wechat_and_telegram') return 'both';
  return 'wechat_first';
}

/**
 * Zero-token periodic watchdog that monitors camera recording storage health
 * (disk space, pause/daemon status, protected segment crowding) and delivers
 * alerts according to `storageAlert.deliveryChannel` (`wechat_first` default
 * with automatic Telegram private fallback, `telegram_only`, or `both`).
 */
export class CameraStorageWatchdog {
  private readonly home: string;
  private readonly store: Store;
  private readonly mode: 'real' | 'offline';
  private readonly closingSignal: AbortSignal;
  private readonly isClosing: () => boolean;
  private readonly notifyOutbound: () => void;
  private readonly enabled: boolean;
  private readonly nowFn: () => number;
  private readonly platform: string;
  private readonly checkIntervalMs: number;
  private readonly initialDelayMs: number;
  private readonly runPluginFn: typeof runPlugin;
  private readonly listPluginsFn: typeof listPluginsSync;

  private readonly startedAt: number;
  private lastCheckAt?: number;
  private lastAlertAt?: number;
  private lastError?: string;
  private activeJob?: Promise<void>;

  constructor(host: CameraStorageWatchdogHost) {
    this.home = host.home;
    this.store = host.store;
    this.mode = host.mode;
    this.closingSignal = host.closingSignal;
    this.isClosing = host.isClosing;
    this.notifyOutbound = host.notifyOutbound;
    this.enabled =
      host.enabled ??
      (host.mode === 'real'
        && !isRunningUnderNodeTest()
        && process.env.FRIDAY_CAMERA_STORAGE_WATCHDOG !== '0');
    this.nowFn = host.nowFn ?? Date.now;
    this.platform = host.platform ?? process.platform;
    this.checkIntervalMs = Math.max(5_000, host.checkIntervalMs ?? DEFAULT_CAMERA_STORAGE_CHECK_INTERVAL_MS);
    this.initialDelayMs = Math.max(0, host.initialDelayMs ?? DEFAULT_CAMERA_STORAGE_INITIAL_DELAY_MS);
    this.runPluginFn = host.runPluginFn ?? runPlugin;
    this.listPluginsFn = host.listPluginsFn ?? listPluginsSync;
    this.startedAt = this.nowFn();
  }

  private readCameraConfig(): Record<string, unknown> | null {
    return readJsonRecordSafe(join(this.home, 'plugins', 'camera', 'config.json'));
  }

  private hasConfiguredCameras(): boolean {
    const cfg = this.readCameraConfig();
    if (!cfg) return false;
    const alertCfg = cfg.storageAlert && typeof cfg.storageAlert === 'object'
      ? (cfg.storageAlert as Record<string, unknown>)
      : undefined;
    if (alertCfg?.enabled === false) return false;
    const cameras = Array.isArray(cfg.cameras) ? cfg.cameras : [];
    return cameras.some(item => item && typeof item === 'object' && (item as { enabled?: unknown }).enabled !== false);
  }

  private resolveDeliveryMode(res: PluginRunResult): CameraAlertDeliveryMode {
    const dataObj = res.data && typeof res.data === 'object' ? (res.data as Record<string, unknown>) : undefined;
    const sa = dataObj?.storageAlert && typeof dataObj.storageAlert === 'object'
      ? (dataObj.storageAlert as Record<string, unknown>)
      : undefined;
    const saCfg = sa?.config && typeof sa.config === 'object'
      ? (sa.config as Record<string, unknown>)
      : undefined;
    if (saCfg?.deliveryChannel !== undefined) {
      return normalizeDeliveryMode(saCfg.deliveryChannel);
    }
    const cfg = this.readCameraConfig();
    const diskSa = cfg?.storageAlert && typeof cfg.storageAlert === 'object'
      ? (cfg.storageAlert as Record<string, unknown>)
      : undefined;
    return normalizeDeliveryMode(diskSa?.deliveryChannel);
  }

  private resolveTelegramPrivateOrigin(): MessageOrigin | undefined {
    const tg = findFallbackTelegramChannel(this.store.listImChannels());
    if (!tg) return undefined;
    return {
      channel: 'telegram',
      channelId: tg.channel.id,
      accountId: tg.channel.accountId,
      conversationId: tg.target,
      senderId: tg.target,
      replyWebhook: tg.channel.webhookUrl,
    };
  }

  private isWechatProactivelyReachable(origin: MessageOrigin, nowMs: number): boolean {
    if (origin.channel !== 'wechat' || !origin.channelId || !origin.conversationId) return false;
    const ch = this.store.listImChannels().find(c => c.id === origin.channelId);
    if (!ch || !ch.enabled) return false;
    if (ch.webhookUrl) return true;
    if (!ch.botToken) return false;
    const token = (ch.contextTokens?.[origin.conversationId] || origin.contextToken || '').trim();
    if (!token) return false;
    const lastActiveAt = ch.contextTokenUpdatedAt?.[origin.conversationId] ?? ch.lastInboundAt;
    if (typeof lastActiveAt === 'number' && lastActiveAt > 0 && nowMs - lastActiveAt > WECHAT_PROACTIVE_WINDOW_MS) {
      return false;
    }
    return true;
  }

  private resolveDeliveryTargets(
    mode: CameraAlertDeliveryMode,
    nowMs: number,
  ): Array<{ origin: MessageOrigin; fallbackNote?: string }> {
    const wechatOrigin = resolveStoreChannelOrigin(this.store, 'wechat');
    const telegramOrigin = this.resolveTelegramPrivateOrigin();

    if (mode === 'telegram_only') {
      return [{ origin: telegramOrigin ?? { channel: 'local' } }];
    }

    if (mode === 'both') {
      const targets: Array<{ origin: MessageOrigin; fallbackNote?: string }> = [];
      // Only enqueue WeChat alongside Telegram when WeChat is actively reachable;
      // otherwise ImGateway's WeChat fallback would send a second duplicate Telegram alert.
      if (wechatOrigin && (!telegramOrigin || this.isWechatProactivelyReachable(wechatOrigin, nowMs))) {
        targets.push({ origin: wechatOrigin });
      }
      if (telegramOrigin) {
        targets.push({ origin: telegramOrigin });
      }
      return targets.length > 0 ? targets : [{ origin: { channel: 'local' } }];
    }

    // Default: wechat_first (WeChat primary; ImGateway automatically falls back to Telegram private on 22h window/failure)
    if (wechatOrigin) {
      return [{ origin: wechatOrigin }];
    }
    if (telegramOrigin) {
      return [{
        origin: telegramOrigin,
        fallbackNote: '微信通道当前未激活或已停用，本次摄像头存储告警已自动通过 Telegram 私聊兜底投递。',
      }];
    }
    return [{ origin: { channel: 'local' } }];
  }

  private deliverAlert(res: PluginRunResult): void {
    const baseText = res.message.trim();
    if (!baseText) return;
    const now = this.nowFn();
    const deliveryMode = this.resolveDeliveryMode(res);
    const targets = this.resolveDeliveryTargets(deliveryMode, now);
    const title = res.title?.trim() || '摄像头存储告警';
    const dataObj = res.data && typeof res.data === 'object' ? (res.data as { kind?: unknown }) : undefined;
    const kind = typeof dataObj?.kind === 'string' ? dataObj.kind : 'alert';

    const channelLabels: string[] = [];
    this.store.transaction(() => {
      targets.forEach((entry, idx) => {
        const msgId = randomUUID();
        const sessionId = formatFlowSessionId(msgId);
        const deliveredText = entry.fallbackNote ? `${baseText}\n\n> ℹ️ ${entry.fallbackNote}` : baseText;
        const ts = now + idx * 2;
        const userMsg = this.store.conversation.create({
          id: msgId,
          role: 'user',
          source: 'system',
          origin: entry.origin,
          sessionId,
          text: `[摄像头存储巡检 · ${title}]`,
          status: 'completed',
          paths: [],
          mode: this.mode,
          at: ts,
        });
        this.store.conversation.create({
          id: randomUUID(),
          replyTo: userMsg.id,
          role: 'assistant',
          source: 'system',
          origin: entry.origin,
          sessionId,
          text: deliveredText,
          status: 'completed',
          paths: [],
          mode: this.mode,
          at: ts + 1,
        });
        channelLabels.push(
          entry.origin.channel === 'wechat'
            ? '微信'
            : entry.origin.channel === 'telegram'
              ? 'Telegram 私聊'
              : '本地会话',
        );
      });
    });

    this.store.notice(
      'system',
      kind === 'recovery' ? 'camera_storage_recovered' : 'camera_storage_alert',
      `${title}（已推送：${[...new Set(channelLabels)].join(' + ')}）`,
    );
    this.lastAlertAt = now;
    this.notifyOutbound();
  }

  async runCheckOnce(options?: { force?: boolean }): Promise<PluginRunResult | null> {
    if (this.isClosing() || this.closingSignal.aborted) return null;
    if (!options?.force) {
      const manifests = this.listPluginsFn(this.home, { platform: this.platform });
      const cameraEnabled = manifests.some(p => p.name === 'camera' && p.enabled);
      if (!cameraEnabled || !this.hasConfiguredCameras()) return null;
    }

    try {
      const res = await this.runPluginFn(
        this.home,
        'camera',
        'storage-alert',
        { op: 'check', ...(options?.force ? { force: true } : {}) },
        15_000,
        { signal: this.closingSignal },
      );
      if (this.isClosing() || this.closingSignal.aborted) return null;
      this.lastError = undefined;
      if (res.ok && res.notify && res.message.trim()) {
        this.deliverAlert(res);
      }
      return res;
    } catch (err) {
      if (!this.isClosing()) {
        this.lastError = err instanceof Error ? err.message : String(err);
      }
      return null;
    }
  }

  tick(): void {
    if (!this.enabled || this.isClosing() || this.activeJob) return;
    const now = this.nowFn();
    if (now - this.startedAt < this.initialDelayMs) return;
    if (this.lastCheckAt !== undefined && now - this.lastCheckAt < this.checkIntervalMs) return;

    this.lastCheckAt = now;
    this.activeJob = this.runCheckOnce().then(() => undefined).finally(() => {
      this.activeJob = undefined;
    });
  }

  async awaitSettled(): Promise<void> {
    if (this.activeJob) {
      await this.activeJob.catch(() => {});
    }
  }

  status(): {
    enabled: boolean;
    lastCheckAt?: number;
    lastAlertAt?: number;
    lastError?: string;
  } {
    return {
      enabled: this.enabled,
      ...(this.lastCheckAt !== undefined ? { lastCheckAt: this.lastCheckAt } : {}),
      ...(this.lastAlertAt !== undefined ? { lastAlertAt: this.lastAlertAt } : {}),
      ...(this.lastError !== undefined ? { lastError: this.lastError } : {}),
    };
  }
}
