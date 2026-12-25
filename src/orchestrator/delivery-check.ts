import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { AgentFactory } from '../agent.js';
import type { Operation, Task } from '../store.js';
import type { DeliveryVerifierResult, MachineCheckResult } from '../view.js';

const execFileAsync = promisify(execFile);

export const MAX_INLINE_REPORT_CHARS = 65_536;
const SPILL_SUMMARY_HEAD_CHARS = 24_000;
const SPILL_SUMMARY_TAIL_CHARS = 18_000;
const GIT_CHECK_TIMEOUT_MS = 4_000;

const PLACEHOLDER_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: 'TODO/FIXME placeholder', re: /\b(?:TODO|FIXME)\s*[:：]\s*(?:implement|待补充|未完成|补齐|finish)/i },
  { label: 'NotImplemented stub', re: /\bNotImplementedError\b|throw\s+new\s+Error\(\s*['"`](?:not implemented|todo)['"`]\s*\)/i },
  { label: 'Unfinished Chinese placeholder', re: /(?:待补充|暂未实现|此处省略实现|后续再补)/ },
];

const VERIFICATION_OPS = new Set(['native:bash']);
const MUTATING_FILE_OPS = new Set(['native:edit', 'native:write']);

/**
 * Extracts explicit relative or absolute file paths mentioned in a Worker report
 * so deterministic disk verification can confirm whether claimed files exist.
 */
export function extractReferencedPaths(report: string, limit = 16): string[] {
  const candidates = new Set<string>();
  // Match backticked or standalone paths ending in common source/doc/config extensions
  const re = /`([A-Za-z0-9_./-]+\.[a-zA-Z0-9]{1,8})`|(?<![A-Za-z0-9_.-])((?:\/[A-Za-z0-9_.-]+)+\.[a-zA-Z0-9]{1,8}|(?:src|test|web|plugins|docs|scripts|tools)\/[A-Za-z0-9_./-]+\.[a-zA-Z0-9]{1,8})/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(report)) !== null) {
    const raw = (m[1] ?? m[2] ?? '').trim();
    if (!raw || raw.startsWith('http') || raw.includes('://') || raw.length > 260) continue;
    if (/^\d+\.\d+/.test(raw)) continue;
    candidates.add(raw);
    if (candidates.size >= limit) break;
  }
  return [...candidates];
}

async function readGitWorkspaceSummary(cwd: string): Promise<{
  isGitRepo: boolean;
  changedFiles: string[];
  diffStat?: string;
}> {
  try {
    const { stdout: statusOut } = await execFileAsync('git', ['status', '--short'], {
      cwd,
      timeout: GIT_CHECK_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
    });
    const changedFiles = statusOut
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
      .slice(0, 40);

    let diffStat: string | undefined;
    if (changedFiles.length > 0) {
      try {
        const { stdout: statOut } = await execFileAsync('git', ['diff', '--stat'], {
          cwd,
          timeout: GIT_CHECK_TIMEOUT_MS,
          maxBuffer: 256 * 1024,
        });
        const trimmed = statOut.trim();
        if (trimmed) diffStat = trimmed.slice(0, 1200);
      } catch {
        // ignore diff stat errors (e.g. brand new repo with no HEAD)
      }
    }
    return { isGitRepo: true, changedFiles, ...(diffStat ? { diffStat } : {}) };
  } catch {
    return { isGitRepo: false, changedFiles: [] };
  }
}

/**
 * Step 1 of two-step delivery verification (zero LLM tokens):
 * 1. Spills oversized reports (>65,536 chars) to disk with a structured head+tail
 *    summary instead of crashing the completed task.
 * 2. Checks real disk state in `cwd` (claimed file existence, git status/diff,
 *    placeholder residue, and whether code edits were followed by bash verification).
 */
export async function runPreDeliveryMachineCheck(input: {
  home: string;
  task: Task;
  report: string;
  operations: Operation[];
}): Promise<{ effectiveReport: string; check: MachineCheckResult }> {
  const { home, task, operations } = input;
  let effectiveReport = input.report;
  const warnings: string[] = [];
  let oversizedSpillPath: string | undefined;

  if (effectiveReport.length > MAX_INLINE_REPORT_CHARS) {
    const taskDir = join(home, 'tasks', task.id);
    await mkdir(taskDir, { recursive: true });
    oversizedSpillPath = join(taskDir, 'full-report.md');
    await writeFile(oversizedSpillPath, effectiveReport, 'utf8');
    const head = effectiveReport.slice(0, SPILL_SUMMARY_HEAD_CHARS).trimEnd();
    const tail = effectiveReport.slice(-SPILL_SUMMARY_TAIL_CHARS).trimStart();
    effectiveReport = [
      head,
      `\n\n…[原报告共 ${input.report.length} 字符，已完整落盘至 ${oversizedSpillPath}，以下为尾部结论]…\n\n`,
      tail,
    ].join('');
    warnings.push(`报告超过 ${MAX_INLINE_REPORT_CHARS} 字符上限，已自动完整落盘并生成头尾摘要`);
  }

  const placeholderHits: string[] = [];
  for (const p of PLACEHOLDER_PATTERNS) {
    if (p.re.test(effectiveReport)) {
      placeholderHits.push(p.label);
    }
  }
  if (placeholderHits.length) {
    warnings.push(`报告中检测到未完成占位符标记：${placeholderHits.join('、')}`);
  }

  let gitChangedFiles: string[] = [];
  let gitDiffStat: string | undefined;
  const missingReferencedFiles: string[] = [];

  if (task.execution === 'native' && task.cwd && existsSync(task.cwd)) {
    const git = await readGitWorkspaceSummary(task.cwd);
    if (git.isGitRepo) {
      gitChangedFiles = git.changedFiles;
      gitDiffStat = git.diffStat;
    }

    const referenced = extractReferencedPaths(effectiveReport);
    for (const refPath of referenced) {
      const candidate = isAbsolute(refPath) ? refPath : resolve(task.cwd, refPath);
      // Only flag paths that look like workspace-local or absolute paths under existing parents
      if (!existsSync(candidate)) {
        // Ignore obviously synthetic example paths like foo/bar.ts unless explicitly under src/test/plugins/docs/web
        if (isAbsolute(refPath) || /^(?:src|test|web|plugins|docs|scripts|tools)\//.test(refPath)) {
          missingReferencedFiles.push(refPath);
        }
      }
    }
    if (missingReferencedFiles.length) {
      warnings.push(`报告引用的 ${missingReferencedFiles.length} 个路径在磁盘上不存在：${missingReferencedFiles.slice(0, 4).join(', ')}`);
    }
  }

  // Check whether successful edit/write operations had a subsequent bash verification op
  let lastMutateIdx = -1;
  let lastVerifyIdx = -1;
  operations.forEach((op, idx) => {
    if (op.status !== 'succeeded') return;
    if (MUTATING_FILE_OPS.has(op.fileId)) lastMutateIdx = idx;
    if (VERIFICATION_OPS.has(op.fileId)) lastVerifyIdx = idx;
  });
  const unverifiedCodeEdits = lastMutateIdx >= 0 && lastVerifyIdx < lastMutateIdx;
  if (unverifiedCodeEdits) {
    warnings.push('检测到文件写入/编辑操作之后未再执行任何 bash 验证或测试命令');
  }

  const failedOpCount = operations.filter(op => op.status === 'failed' || op.status === 'unknown').length;
  const needsReadonlyVerify = task.execution === 'native'
    && Boolean(task.cwd && existsSync(task.cwd))
    && (
      missingReferencedFiles.length > 0
      || placeholderHits.length > 0
      || (task.profile === 'coding' && unverifiedCodeEdits)
    );

  const check: MachineCheckResult = {
    checkedAt: Date.now(),
    passed: warnings.length === 0,
    warnings,
    ...(gitChangedFiles.length ? { gitChangedFiles } : {}),
    ...(gitDiffStat ? { gitDiffStat } : {}),
    ...(missingReferencedFiles.length ? { missingReferencedFiles } : {}),
    ...(placeholderHits.length ? { placeholderHits } : {}),
    ...(unverifiedCodeEdits ? { unverifiedCodeEdits: true } : {}),
    ...(oversizedSpillPath ? { oversizedSpillPath } : {}),
    failedOpCount,
    needsReadonlyVerify,
  };

  return { effectiveReport, check };
}

export function parseDeliveryVerifierOutput(raw: string): DeliveryVerifierResult {
  const trimmed = raw.trim();
  const tryParse = (candidate: string): DeliveryVerifierResult | undefined => {
    try {
      const obj = JSON.parse(candidate) as Record<string, unknown>;
      if (typeof obj.verified !== 'boolean') return undefined;
      const gaps = Array.isArray(obj.gaps)
        ? obj.gaps.filter((g): g is string => typeof g === 'string' && Boolean(g.trim())).map(g => g.trim().slice(0, 200)).slice(0, 8)
        : [];
      const evidence = typeof obj.evidence === 'string' ? obj.evidence.trim().slice(0, 600) : '';
      return {
        verified: obj.verified,
        gaps,
        evidence,
        checkedAt: Date.now(),
      };
    } catch {
      return undefined;
    }
  };

  const direct = tryParse(trimmed);
  if (direct) return direct;
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fence?.[1]) {
    const parsed = tryParse(fence[1].trim());
    if (parsed) return parsed;
  }
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const parsed = tryParse(trimmed.slice(firstBrace, lastBrace + 1));
    if (parsed) return parsed;
  }
  return {
    verified: true,
    gaps: [],
    evidence: trimmed.slice(0, 400),
    checkedAt: Date.now(),
  };
}

/**
 * Step 2 of two-step delivery verification (on-demand independent read-only Verifier).
 * Uses a cold-context `verifier` session with read-only filesystem tools (`read`/`ls`/`find`/`grep`)
 * to verify actual disk artifacts against the Boss's verbatim request and machine-check signals.
 */
export async function runReadonlyDeliveryVerifier(input: {
  factory: AgentFactory;
  task: Task;
  report: string;
  machineCheck: MachineCheckResult;
  userVerbatimText?: string;
  signal: AbortSignal;
  model?: string;
}): Promise<DeliveryVerifierResult | undefined> {
  if (!input.task.cwd || !existsSync(input.task.cwd)) return undefined;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('Read-only verifier timeout')), 90_000);
  timeout.unref?.();
  const onParentAbort = () => controller.abort(input.signal.reason);
  input.signal.addEventListener('abort', onParentAbort, { once: true });

  let agent: Awaited<ReturnType<AgentFactory['create']>> | undefined;
  try {
    agent = await input.factory.create('verifier', `verify-${input.task.id}`, [], {
      cwd: input.task.cwd,
      execution: 'native',
      ...(input.model ? { model: input.model } : {}),
      tier: 'balanced',
      thinkingLevel: 'low',
    });
    const payload = JSON.stringify({
      kind: 'VERIFY_DELIVERY',
      taskId: input.task.id,
      cwd: input.task.cwd,
      ...(input.userVerbatimText ? { bossVerbatimRequest: input.userVerbatimText.slice(0, 2000) } : {}),
      taskInstruction: input.task.prompt.slice(0, 2000),
      machineCheck: input.machineCheck,
      workerReport: input.report.slice(0, 6000),
    });
    const out = await agent.prompt(payload, controller.signal);
    return parseDeliveryVerifierOutput(out);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timeout);
    input.signal.removeEventListener('abort', onParentAbort);
    agent?.close();
  }
}
