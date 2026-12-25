#!/usr/bin/env node
/**
 * Extracts sanitized shadow-replay benchmark cases from a local Friday
 * `state.sqlite` database into JSONL format for repeatable Harness evaluation.
 *
 * Usage:
 *   node scripts/extract-shadow-cases.mjs [--db ~/.friday/state.sqlite] [--out shadow-cases.jsonl] [--limit 40]
 */
import { existsSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function parseArgs(argv) {
  const opts = {
    db: join(homedir(), '.friday', 'state.sqlite'),
    out: '',
    limit: 40,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--db' && argv[i + 1]) opts.db = resolve(argv[++i]);
    else if (arg === '--out' && argv[i + 1]) opts.out = resolve(argv[++i]);
    else if (arg === '--limit' && argv[i + 1]) opts.limit = Math.max(1, Math.min(200, Number(argv[++i]) || 40));
  }
  return opts;
}

function redactText(raw) {
  return String(raw ?? '')
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]{12,}/gi, 'Bearer [REDACTED_TOKEN]')
    .replace(/\b1[3-9]\d{9}\b/g, '[REDACTED_PHONE]')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[REDACTED_IP]')
    .replace(/\/Users\/[^/\s"'`]+/g, '/Users/[USER]')
    .replace(/\/home\/[^/\s"'`]+/g, '/home/[USER]');
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!existsSync(opts.db)) {
    console.error(`SQLite database not found: ${opts.db}`);
    process.exit(1);
  }
  const db = new DatabaseSync(opts.db, { readOnly: true });
  try {
    const msgRows = db.prepare('SELECT seq, id, body FROM messages ORDER BY seq DESC LIMIT 600').all();
    const taskRows = db.prepare('SELECT id, body FROM tasks ORDER BY rowid DESC LIMIT 300').all();

    const tasksByOrigin = new Map();
    for (const row of taskRows) {
      try {
        const task = JSON.parse(String(row.body));
        if (!task.originMessageId) continue;
        const list = tasksByOrigin.get(task.originMessageId) ?? [];
        list.push(task);
        tasksByOrigin.set(task.originMessageId, list);
      } catch {
        // ignore corrupt row
      }
    }

    const cases = [];
    for (const row of msgRows) {
      if (cases.length >= opts.limit) break;
      let msg;
      try {
        msg = JSON.parse(String(row.body));
      } catch {
        continue;
      }
      if (msg.role !== 'user' || msg.source === 'system') continue;
      const linkedTasks = tasksByOrigin.get(msg.id) ?? [];
      const hasInterestingSignal =
        linkedTasks.length > 0
        || (msg.routing?.actions?.length ?? 0) > 1
        || linkedTasks.some(t => t.qualityGate?.shouldSupplement || t.status === 'failed' || t.pendingQuestion);
      if (!hasInterestingSignal) continue;

      cases.push({
        caseId: `shadow-${row.seq}`,
        channel: msg.origin?.channel ?? 'local',
        userText: redactText(msg.text).slice(0, 1200),
        actionKinds: (msg.routing?.actions ?? []).map(a => `${a.kind}:${a.status}`),
        tasks: linkedTasks.map(t => ({
          profile: t.profile ?? 'general',
          status: t.status,
          prompt: redactText(t.prompt).slice(0, 400),
          qualityScore: t.qualityGate?.score,
          shouldSupplement: t.qualityGate?.shouldSupplement,
          machineCheckPassed: t.machineCheck?.passed,
          verifierVerified: t.verifierResult?.verified,
        })),
      });
    }

    const output = cases.map(c => JSON.stringify(c)).join('\n') + (cases.length ? '\n' : '');
    if (opts.out) {
      writeFileSync(opts.out, output, 'utf8');
      console.log(`Extracted ${cases.length} sanitized shadow cases to ${opts.out}`);
    } else {
      process.stdout.write(output);
    }
  } finally {
    db.close();
  }
}

main();
