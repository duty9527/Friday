import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { resolveEnv } from '../paths.js';
import type { ApprovalBinding } from '../view.js';

export interface HighRiskCommandAssessment {
  blocked: boolean;
  ruleId?: string;
  severity?: 'critical' | 'high';
  reason?: string;
  suggestedQuestion?: string;
}

interface RiskRule {
  id: string;
  severity: 'critical' | 'high';
  pattern: RegExp;
  reason: string;
}

const HIGH_RISK_COMMAND_RULES: RiskRule[] = [
  {
    id: 'rm_root_or_home',
    severity: 'critical',
    pattern: /(?:^|[\r\n;&|]\s*)(?:sudo\s+)?rm\s+(?:(?:-[a-zA-Z]*[rf][a-zA-Z]*|--recursive|--force)\s+)+(?:\/(?:\s|$|[\r\n;&|*])|~(?:\/(?:\s|$|[\r\n;&|*])|\s|$|[\r\n;&|])|\$HOME(?:\/(?:\s|$|[\r\n;&|*])|\s|$|[\r\n;&|])|\.\.(?:\/\.\.)*(?:\s|$|[\r\n;&|]))/,
    reason: '检测到针对根目录、用户主目录或上级目录的递归强制删除命令',
  },
  {
    id: 'raw_disk_overwrite',
    severity: 'critical',
    pattern: /(?:^|[\r\n;&|]\s*)(?:sudo\s+)?(?:mkfs(?:\.[a-z0-9]+)?|fdisk|parted|wipefs|dd\b[^\r\n;&|]*\bof=\/dev\/)/i,
    reason: '检测到可能直接格式化或覆写底层块设备的危险命令',
  },
  {
    id: 'system_power_control',
    severity: 'critical',
    pattern: /(?:^|[\r\n;&|]\s*)(?:sudo\s+)?(?:shutdown|reboot|poweroff|halt|init\s+[06])\b/,
    reason: '检测到宿主机关机或重启命令',
  },
  {
    id: 'chmod_root_recursive',
    severity: 'critical',
    pattern: /(?:^|[\r\n;&|]\s*)(?:sudo\s+)?chmod\s+(?:-[a-zA-Z]*R[a-zA-Z]*\s+)+(?:777|a\+rwx)\s+\/(?:\s|$|[\r\n;&|])/,
    reason: '检测到对系统根目录递归放开全权限的危险命令',
  },
  {
    id: 'git_hard_reset',
    severity: 'high',
    pattern: /(?:^|[\r\n;&|]\s*)git\s+(?:-C\s+\S+\s+)?reset\s+--hard\b/,
    reason: '检测到 git reset --hard，可能永久丢弃未提交代码',
  },
  {
    id: 'git_clean_force',
    severity: 'high',
    pattern: /(?:^|[\r\n;&|]\s*)git\s+(?:-C\s+\S+\s+)?clean\s+(?:-[a-zA-Z]*f[a-zA-Z]*d|-[a-zA-Z]*d[a-zA-Z]*f|-f\s+-[a-zA-Z]*d|-d\s+-[a-zA-Z]*f)\b/,
    reason: '检测到 git clean -fd，可能永久删除未跟踪目录与文件',
  },
  {
    id: 'git_force_push',
    severity: 'high',
    pattern: /(?:^|[\r\n;&|]\s*)git\s+(?:-C\s+\S+\s+)?push\b[^\r\n;&|]*(?:\s--force\b|\s-f\b|\s--force-with-lease\b)/,
    reason: '检测到 git force push，可能覆写远端分支历史',
  },
  {
    id: 'git_checkout_discard_all',
    severity: 'high',
    pattern: /(?:^|[\r\n;&|]\s*)git\s+(?:-C\s+\S+\s+)?checkout\s+--\s+\.\s*(?:$|[\r\n;&|])/,
    reason: '检测到 git checkout -- .，会丢弃整个工作区修改',
  },
  {
    id: 'sql_drop_database_or_table',
    severity: 'high',
    pattern: /\bDROP\s+(?:DATABASE|SCHEMA|TABLE)\b/i,
    reason: '检测到破坏性数据库 DROP 语句',
  },
];

const BOSS_REJECTION_RE = /(?:取消|拒绝|不同意|不批准|不执行|别执行|不要执行|别删|不要删|别动|不要动|别改|别推|不要推|别覆盖|停止|算了|放弃|先别|暂不|换个?方案|改用|不行|不可以|不能|禁止|否决|\bcancel\b|\breject\b|\bdeny\b|\bdenied\b|\babort\b|\bstop\b|\bno\b|\bdon't\b|\bdo not\b|\bnever\b)/i;
const BOSS_APPROVAL_PHRASE_RE = /(?:批准|同意|确认|允许|通过|放行|执行吧|继续执行|可以执行|照办|按这个来)/i;
const BOSS_APPROVAL_EXACT_RE = /^(?:好|好的|好嘞|行|可以|嗯|确认|同意|批准|继续|执行|ok|okay|yes|approve|approved|confirm|confirmed|proceed|go ahead)[。！!.\s]*$/i;

/**
 * Fail-closed classifier deciding whether Boss follow-up text explicitly approves
 * executing a blocked high-risk command after ASK_BOSS.
 */
export function isBossApprovalGranted(replies: readonly string[]): boolean {
  const joined = replies.map(r => r.trim()).filter(Boolean).join('\n');
  if (!joined) return false;
  if (BOSS_REJECTION_RE.test(joined)) return false;
  return BOSS_APPROVAL_PHRASE_RE.test(joined) || BOSS_APPROVAL_EXACT_RE.test(joined);
}

export function isSafetyGuardEnabled(): boolean {
  return resolveEnv('FRIDAY_SAFETY_GUARD') !== '0';
}

/**
 * Deterministic pre-execution risk classifier for Worker bash commands.
 * Blocks irreversible destructive commands unless explicitly disabled or
 * already approved via an ASK_BOSS decision binding.
 */
export function assessHighRiskBashCommand(
  command: string,
  options?: { approvedCommandHashes?: ReadonlySet<string> },
): HighRiskCommandAssessment {
  if (!isSafetyGuardEnabled()) return { blocked: false };
  const trimmed = command.trim();
  if (!trimmed) return { blocked: false };

  const cmdHash = hashApprovalText(trimmed);
  if (options?.approvedCommandHashes?.has(cmdHash)) {
    return { blocked: false };
  }

  for (const rule of HIGH_RISK_COMMAND_RULES) {
    if (rule.pattern.test(trimmed)) {
      return {
        blocked: true,
        ruleId: rule.id,
        severity: rule.severity,
        reason: rule.reason,
        suggestedQuestion: `即将执行高危不可逆命令（${rule.reason}）：\`${trimmed.slice(0, 180)}\`，是否确认执行？`,
      };
    }
  }
  return { blocked: false };
}

export function hashApprovalText(value: string): string {
  return createHash('sha256').update(value.trim()).digest('hex').slice(0, 24);
}

/**
 * Computes a deterministic snapshot hash over target file paths and/or a
 * proposed command/recipient so an ASK_BOSS approval binds to a concrete
 * artifact version rather than an arbitrary mutable state.
 */
export function computeApprovalBinding(input: {
  scope: string;
  cwd?: string;
  targetPaths?: string[];
  command?: string;
  recipient?: string;
  summary?: string;
}): ApprovalBinding {
  const hash = createHash('sha256');
  hash.update(`scope:${input.scope}\n`);
  if (input.command) hash.update(`cmd:${input.command.trim()}\n`);
  if (input.recipient) hash.update(`recipient:${input.recipient.trim()}\n`);

  const fileOnlyHash = input.command ? createHash('sha256') : undefined;
  if (fileOnlyHash) {
    fileOnlyHash.update(`scope:${input.scope}\n`);
    if (input.recipient) fileOnlyHash.update(`recipient:${input.recipient.trim()}\n`);
  }

  const normalizedPaths: string[] = [];
  for (const raw of (input.targetPaths ?? []).slice(0, 16)) {
    const abs = input.cwd ? resolve(input.cwd, raw) : resolve(raw);
    normalizedPaths.push(abs);
    let line: string;
    if (!existsSync(abs)) {
      line = `file:${abs}:MISSING\n`;
    } else {
      try {
        const st = statSync(abs);
        if (st.isFile() && st.size <= 512 * 1024) {
          const body = readFileSync(abs);
          line = `file:${abs}:bytes=${st.size}:sha=${createHash('sha256').update(body).digest('hex')}\n`;
        } else {
          line = `file:${abs}:size=${st.size}:mtime=${st.mtimeMs}\n`;
        }
      } catch {
        line = `file:${abs}:UNREADABLE\n`;
      }
    }
    hash.update(line);
    fileOnlyHash?.update(line);
  }

  return {
    scope: input.scope,
    targetHash: hash.digest('hex').slice(0, 32),
    ...(normalizedPaths.length ? { targetPaths: normalizedPaths } : {}),
    ...(input.command ? { commandHash: hashApprovalText(input.command) } : {}),
    ...(fileOnlyHash && normalizedPaths.length ? { fileSnapshotHash: fileOnlyHash.digest('hex').slice(0, 32) } : {}),
    ...(input.recipient ? { recipient: input.recipient.trim() } : {}),
    ...(input.summary ? { summary: input.summary.slice(0, 240) } : {}),
    capturedAt: Date.now(),
  };
}

export function verifyApprovalBinding(
  binding: ApprovalBinding | undefined,
  cwd?: string,
): { intact: boolean; currentHash?: string; reason?: string } {
  if (!binding) return { intact: true };
  if (!binding.targetPaths?.length) {
    return { intact: true, currentHash: binding.targetHash };
  }
  const recomputed = computeApprovalBinding({
    scope: binding.scope,
    cwd,
    targetPaths: binding.targetPaths,
    recipient: binding.recipient,
  });
  // If a command was also bound originally, compare file-only snapshot when command isn't passed.
  if (binding.commandHash) {
    // Re-check individual path drift via file snapshot hash check.
    const fileOnlyOriginal = binding.fileSnapshotHash;
    if (fileOnlyOriginal && recomputed.targetHash !== fileOnlyOriginal) {
      return {
        intact: false,
        currentHash: recomputed.targetHash,
        reason: '等待审批期间目标文件内容已发生变化，旧审批不再直接对应当前产物版本，请核对变更后再执行或重新请示老板。',
      };
    }
    return { intact: true, currentHash: recomputed.targetHash };
  }
  if (recomputed.targetHash !== binding.targetHash) {
    return {
      intact: false,
      currentHash: recomputed.targetHash,
      reason: '等待审批期间目标文件内容已发生变化，旧审批不再直接对应当前产物版本，请核对变更后再执行或重新请示老板。',
    };
  }
  return { intact: true, currentHash: recomputed.targetHash };
}
