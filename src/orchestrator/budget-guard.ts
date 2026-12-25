import { resolveEnv } from '../paths.js';
import type { Store } from '../store.js';

export type BackgroundLoopKind = 'dream' | 'evening_diary' | 'distiller' | 'agent_blog' | 'weibo_commentary';

export interface BackgroundBudgetDecision {
  allowed: boolean;
  dailyBudgetUsd?: number;
  todayCostUsd: number;
  remainingRatio?: number;
  reserveRatio: number;
  reason?: string;
}

export const DEFAULT_BG_RESERVE_RATIO = 0.2;
const BUDGET_NOTICE_COOLDOWN_MS = 60 * 60_000;
const lastNoticeByKind = new Map<string, number>();

function parsePositiveNumber(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function parseReserveRatio(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_BG_RESERVE_RATIO;
  return Math.max(0.05, Math.min(0.95, n));
}

/**
 * Evaluates whether low-priority background LLM loops may run under the
 * configured daily budget ceiling. Interactive user turns and critical alerts
 * are never blocked by this guard.
 *
 * When remaining budget drops below `reserveRatio` (default 20%, i.e., >=80%
 * spent), background autonomous loops pause cleanly so quota is preserved for
 * foreground human interaction.
 */
export function evaluateBackgroundBudget(
  store: Store,
  loopKind: BackgroundLoopKind,
  options?: {
    now?: number;
    dailyBudgetUsdOverride?: number;
    reserveRatioOverride?: number;
    emitNotice?: boolean;
  },
): BackgroundBudgetDecision {
  const prefs = store.getUsagePrefs();
  const envBudget = parsePositiveNumber(resolveEnv('FRIDAY_BG_DAILY_BUDGET_USD'));
  const dailyBudgetUsd = options?.dailyBudgetUsdOverride ?? envBudget ?? prefs.bgDailyBudgetUsd;
  const envReserve = resolveEnv('FRIDAY_BG_BUDGET_RESERVE_RATIO');
  const reserveRatio = options?.reserveRatioOverride
    ?? (envReserve !== undefined ? parseReserveRatio(envReserve) : parseReserveRatio(prefs.bgReserveRatio ?? DEFAULT_BG_RESERVE_RATIO));

  const today = store.todayUsageSummary();
  const todayCostUsd = today.costUsd;

  if (!dailyBudgetUsd || dailyBudgetUsd <= 0) {
    return {
      allowed: true,
      todayCostUsd,
      reserveRatio,
    };
  }

  const remainingUsd = Math.max(0, dailyBudgetUsd - todayCostUsd);
  const remainingRatio = Number((remainingUsd / dailyBudgetUsd).toFixed(4));
  const allowed = remainingRatio >= reserveRatio;

  if (!allowed) {
    const pctLeft = Math.round(remainingRatio * 100);
    const pctReserve = Math.round(reserveRatio * 100);
    const reason = `后台预算硬熔断：今日已消费 $${todayCostUsd.toFixed(3)} / $${dailyBudgetUsd.toFixed(2)}（余量 ${pctLeft}% < ${pctReserve}% 保留阈值），已暂停 ${loopKind} 后台任务以保留前台交互额度。`;
    if (options?.emitNotice !== false) {
      const now = options?.now ?? Date.now();
      const noticeKey = `${store.home}:${loopKind}`;
      const prev = lastNoticeByKind.get(noticeKey) ?? 0;
      if (now - prev >= BUDGET_NOTICE_COOLDOWN_MS) {
        lastNoticeByKind.set(noticeKey, now);
        try {
          store.notice('system', 'budget_circuit_open', reason);
        } catch {
          // ignore notice write failure on shutdown
        }
      }
    }
    return {
      allowed: false,
      dailyBudgetUsd,
      todayCostUsd,
      remainingRatio,
      reserveRatio,
      reason,
    };
  }

  return {
    allowed: true,
    dailyBudgetUsd,
    todayCostUsd,
    remainingRatio,
    reserveRatio,
  };
}

export function resetBackgroundBudgetNoticeCache(): void {
  lastNoticeByKind.clear();
}
