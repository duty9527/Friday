import { createHash } from 'node:crypto';
import type { Store } from '../store.js';
import type { WorkflowCandidate } from '../view.js';

const LOOKBACK_DAYS = 14;
const MIN_REPEATS = 2;
const MAX_CANDIDATES_PER_SCAN = 3;

const TRIVIAL_UTTERANCE_RE = /^(?:好|好的|收到|行|可以|嗯|谢谢|哈哈|ok|yes|no|取消|算了|继续|再试一次|看看)$/i;

function normalizePatternText(raw: string): string {
  return raw
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\d{1,4}[-/:年月日点分秒]\d{0,4}/g, '<NUM>')
    .replace(/\b\d+(?:\.\d+)?\b/g, '<NUM>')
    .replace(/[，。！？、；：""''（）()\s]+/g, ' ')
    .trim()
    .toLowerCase();
}

function fingerprintPattern(kind: string, key: string): string {
  return createHash('sha256').update(`${kind}:${key}`).digest('hex').slice(0, 20);
}

/**
 * Zero-token idle workflow miner invoked during NREM consolidation.
 * Scans recent manual user messages and plugin invocations for recurring
 * workflows (>=2 occurrences across distinct sessions/days) and records
 * low-noise L1 workflow candidates without popping up notifications.
 */
export function mineRecurringWorkflowCandidates(
  store: Store,
  now = Date.now(),
): WorkflowCandidate[] {
  const cutoff = now - LOOKBACK_DAYS * 86_400_000;
  const messages = store.conversation
    .allMessages(400)
    .filter(
      m =>
        m.role === 'user'
        && m.source !== 'system'
        && m.origin?.speakerRole !== 'member'
        && m.at >= cutoff
        && m.text.trim().length >= 6,
    );

  const buckets = new Map<
    string,
    {
      kind: 'timer' | 'plugin';
      title: string;
      sampleText: string;
      count: number;
      lastAt: number;
      sessions: Set<string>;
    }
  >();

  for (const msg of messages) {
    const clean = msg.text.trim();
    if (TRIVIAL_UTTERANCE_RE.test(clean)) continue;
    const norm = normalizePatternText(clean);
    if (norm.length < 5 || norm.length > 80) continue;

    // Group by normalized user intent text
    const pluginAction = msg.routing?.actions?.find(a => a.kind === 'plugin' && a.status === 'accepted');
    const workAction = msg.routing?.actions?.find(a => a.kind === 'new_work' && a.status === 'accepted');
    const kind: 'timer' | 'plugin' = pluginAction ? 'timer' : (workAction ? 'plugin' : 'timer');
    const key = norm;
    const existing = buckets.get(key);
    const sessionKey = msg.sessionId ?? `${Math.floor(msg.at / 3_600_000)}`;
    if (existing) {
      if (!existing.sessions.has(sessionKey)) {
        existing.sessions.add(sessionKey);
        existing.count++;
        existing.lastAt = Math.max(existing.lastAt, msg.at);
      }
    } else {
      buckets.set(key, {
        kind,
        title: clean.slice(0, 40),
        sampleText: clean.slice(0, 200),
        count: 1,
        lastAt: msg.at,
        sessions: new Set([sessionKey]),
      });
    }
  }

  // Skip workflows already automated by an enabled timer
  const existingTimerNorms = new Set(
    store.listTimers()
      .filter(t => t.enabled)
      .map(t => normalizePatternText(`${t.name} ${t.instruction}`))
      .filter(s => s.length >= 3),
  );

  const created: WorkflowCandidate[] = [];
  const ranked = [...buckets.entries()]
    .filter(([, b]) => b.count >= MIN_REPEATS)
    .sort((a, b) => b[1].count - a[1].count || b[1].lastAt - a[1].lastAt);

  for (const [normKey, bucket] of ranked) {
    if (created.length >= MAX_CANDIDATES_PER_SCAN) break;
    let alreadyAutomated = false;
    for (const timerNorm of existingTimerNorms) {
      if (timerNorm.includes(normKey) || normKey.includes(timerNorm)) {
        alreadyAutomated = true;
        break;
      }
    }
    if (alreadyAutomated) continue;

    const fp = fingerprintPattern(bucket.kind, normKey);
    const existing = store.harness.getWorkflowCandidateByFingerprint(fp);
    if (existing) {
      if (existing.status === 'dismissed' || existing.status === 'accepted') continue;
      if (existing.status === 'snoozed' && (existing.cooldownUntil ?? 0) > now) continue;
      const updated = store.harness.upsertWorkflowCandidate({
        fingerprint: fp,
        kind: bucket.kind,
        title: bucket.title,
        suggestion: bucket.kind === 'timer'
          ? `近期已手动重复 ${bucket.count} 次「${bucket.title}」，可沉淀为定时巡检例程。`
          : `近期已手动重复 ${bucket.count} 次「${bucket.title}」，可沉淀为可复用插件/技能。`,
        samplePrompt: bucket.sampleText,
        occurrences: bucket.count,
        lastSeenAt: bucket.lastAt,
        now,
      });
      created.push(updated);
      continue;
    }

    const candidate = store.harness.upsertWorkflowCandidate({
      fingerprint: fp,
      kind: bucket.kind,
      title: bucket.title,
      suggestion: bucket.kind === 'timer'
        ? `近期已手动重复 ${bucket.count} 次「${bucket.title}」，可沉淀为定时巡检例程。`
        : `近期已手动重复 ${bucket.count} 次「${bucket.title}」，可沉淀为可复用插件/技能。`,
      samplePrompt: bucket.sampleText,
      occurrences: bucket.count,
      lastSeenAt: bucket.lastAt,
      now,
    });
    created.push(candidate);
  }

  return created;
}
