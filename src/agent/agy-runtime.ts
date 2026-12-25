import { execFile, spawn, type ChildProcessByStdio } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { promisify } from 'node:util';
import type { ThinkingLevel } from '../decision.js';
import { resolveEnv } from '../paths.js';
import type { ModelCatalogEntry, WorkerProfile } from '../view.js';
import type { AgentObservation, AgentPort } from './sdk-runtime.js';

const execFileAsync = promisify(execFile);

export const ANTIGRAVITY_PROVIDER_ID = 'antigravity';
const MAX_REPORT_CHARS = 64_000;
const MAX_STDERR_CHARS = 8_192;

function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolves the local `agy` CLI executable path, or `undefined` if not installed. */
export function resolveAgyBinary(customBin?: string): string | undefined {
  const explicit = customBin?.trim() || resolveEnv('FRIDAY_AGY_BIN', 'SUPER_AGENT_AGY_BIN')?.trim();
  if (explicit) {
    if (explicit.includes('/')) {
      return existsSync(explicit) && isExecutableFile(explicit) ? explicit : undefined;
    }
    const pathDirs = (process.env.PATH ?? '').split(':').filter(Boolean);
    for (const dir of pathDirs) {
      const candidate = join(dir, explicit);
      if (existsSync(candidate) && isExecutableFile(candidate)) return candidate;
    }
    return undefined;
  }

  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const dir of (process.env.PATH ?? '').split(':').filter(Boolean)) {
    const candidate = join(dir, 'agy');
    if (!seen.has(candidate)) {
      seen.add(candidate);
      candidates.push(candidate);
    }
  }
  for (const fallback of [join(homedir(), '.local', 'bin', 'agy'), '/usr/local/bin/agy', '/usr/bin/agy']) {
    if (!seen.has(fallback)) {
      seen.add(fallback);
      candidates.push(fallback);
    }
  }
  for (const candidate of candidates) {
    if (existsSync(candidate) && isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

export function isAgyInstalled(customBin?: string): boolean {
  return Boolean(resolveAgyBinary(customBin));
}

/** Maps an agy model slug suffix/family to Friday's canonical thinking level. */
export function inferAgyThinkingLevel(modelId: string): ThinkingLevel {
  const lower = modelId.trim().toLowerCase();
  if (lower.endsWith('-xhigh')) return 'xhigh';
  if (lower.endsWith('-max')) return 'max';
  if (lower.endsWith('-high')) return 'high';
  if (lower.endsWith('-medium')) return 'medium';
  if (lower.endsWith('-low')) return 'low';
  if (lower.includes('orchestrator')) return 'high';
  return 'medium';
}

/** Parses `agy models` stdout lines into catalog entries. */
export function parseAgyModelsOutput(stdout: string): ModelCatalogEntry[] {
  const entries: ModelCatalogEntry[] = [];
  const seen = new Set<string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^(?:fetching|loading|available\s+models)/i.test(line)) continue;
    const tabIdx = line.indexOf('\t');
    let slug = '';
    let displayName = '';
    if (tabIdx > 0) {
      slug = line.slice(0, tabIdx).trim();
      displayName = line.slice(tabIdx + 1).trim();
    } else {
      const match = line.match(/^([^\s]+)(?:\s{2,}(.+))?$/);
      if (!match) continue;
      slug = match[1]!.trim();
      displayName = (match[2] ?? '').trim();
    }
    if (!/^[a-z0-9][a-z0-9._-]{1,127}$/i.test(slug)) continue;
    if (seen.has(slug)) continue;
    seen.add(slug);
    const contextWindow = /gemini/i.test(slug) ? 1_000_000 : /claude/i.test(slug) ? 200_000 : 256_000;
    entries.push({
      id: slug,
      name: displayName || slug,
      supportsImages: true,
      reasoning: true,
      contextWindow,
      maxTokens: 65_536,
      costInput: 0,
      costOutput: 0,
      thinkingLevels: [inferAgyThinkingLevel(slug)],
    });
  }
  return entries;
}

function isAuthErrorText(text: string): boolean {
  return /(?:authentication\s+required|not\s+authenticated|please\s+sign\s+in|login\s+required|unauthorized|oauth)/i.test(text);
}

/** Fetches available models by invoking `agy models`. */
export async function fetchAgyModels(options?: { bin?: string; timeoutMs?: number }): Promise<ModelCatalogEntry[]> {
  const bin = resolveAgyBinary(options?.bin);
  if (!bin) {
    throw new Error(
      '未检测到 agy CLI，请先安装 Antigravity CLI（curl -fsSL https://antigravity.google/cli/install.sh | bash）并运行 agy 完成登录',
    );
  }
  try {
    const { stdout, stderr } = await execFileAsync(bin, ['models'], {
      timeout: options?.timeoutMs ?? 15_000,
      maxBuffer: 2 * 1024 * 1024,
      env: process.env,
    });
    const combined = `${stderr ?? ''}\n${stdout ?? ''}`;
    if (isAuthErrorText(combined)) {
      throw new Error('agy CLI 尚未完成 Google 登录，请先在终端运行 agy（或 agy acp --login）完成授权');
    }
    const models = parseAgyModelsOutput(stdout ?? '');
    if (!models.length) {
      const detail = (stderr || stdout || '').trim().slice(0, 240);
      throw new Error(detail ? `agy models 未返回有效模型列表: ${detail}` : 'agy models 未返回任何可用模型');
    }
    return models;
  } catch (error) {
    if (error instanceof Error && (error.message.includes('未检测到 agy') || error.message.includes('agy CLI') || error.message.includes('agy models'))) {
      throw error;
    }
    const errObj = error as { stderr?: string; stdout?: string; message?: string };
    const detail = `${errObj.stderr ?? ''}\n${errObj.stdout ?? ''}\n${errObj.message ?? ''}`.trim();
    if (isAuthErrorText(detail)) {
      throw new Error('agy CLI 尚未完成 Google 登录，请先在终端运行 agy（或 agy acp --login）完成授权');
    }
    throw new Error(`执行 agy models 失败: ${detail.slice(0, 260) || '未知错误'}`);
  }
}

/** Probes a specific agy model with a single headless non-destructive turn. */
export async function probeAgyModel(
  modelId: string,
  promptText?: string,
  options?: { bin?: string; timeoutMs?: number },
): Promise<{ ok: boolean; reply?: string; error?: string; latencyMs: number }> {
  const start = Date.now();
  const bin = resolveAgyBinary(options?.bin);
  if (!bin) {
    return {
      ok: false,
      error: '未检测到 agy CLI，请先安装 Antigravity CLI 并完成 Google 登录。',
      latencyMs: Math.max(1, Date.now() - start),
    };
  }
  const prompt = promptText?.trim() || '请用简短一句话回复：确认你的模型名称并报告连接正常。不要调用任何工具。';
  try {
    const { stdout, stderr } = await execFileAsync(
      bin,
      [
        '-p', prompt,
        '--model', modelId,
        '--output-format', 'json',
        '--disable-slash-commands',
        '--print-timeout', '25s',
      ],
      {
        timeout: options?.timeoutMs ?? 30_000,
        maxBuffer: 4 * 1024 * 1024,
        env: process.env,
      },
    );
    const latencyMs = Math.max(1, Date.now() - start);
    const parsed = parseLastJsonObject(stdout ?? '');
    if (parsed && typeof parsed.status === 'string') {
      if (parsed.status === 'SUCCESS') {
        const reply = typeof parsed.response === 'string' ? parsed.response.trim() : '';
        return { ok: true, reply: reply || '(agy 已成功响应，无文本内容)', latencyMs };
      }
      const errMsg = typeof parsed.error === 'string' && parsed.error.trim()
        ? parsed.error.trim()
        : `agy 返回状态: ${parsed.status}`;
      return { ok: false, error: errMsg, latencyMs };
    }
    const fallbackOut = (stdout ?? '').trim();
    if (fallbackOut) {
      return { ok: true, reply: fallbackOut.slice(0, 500), latencyMs };
    }
    const errText = (stderr ?? '').trim();
    return { ok: false, error: errText || 'agy 探针未返回有效输出', latencyMs };
  } catch (error) {
    const latencyMs = Math.max(1, Date.now() - start);
    const errObj = error as { stdout?: string; stderr?: string; message?: string };
    const parsed = parseLastJsonObject(errObj.stdout ?? '');
    if (parsed && typeof parsed.error === 'string' && parsed.error.trim()) {
      const msg = parsed.error.trim();
      return {
        ok: false,
        error: isAuthErrorText(msg)
          ? 'agy CLI 尚未完成 Google 登录，请先在终端运行 agy（或 agy acp --login）完成授权'
          : msg,
        latencyMs,
      };
    }
    const detail = `${errObj.stderr ?? ''}\n${errObj.message ?? ''}`.trim();
    return {
      ok: false,
      error: isAuthErrorText(detail)
        ? 'agy CLI 尚未完成 Google 登录，请先在终端运行 agy（或 agy acp --login）完成授权'
        : (detail.slice(0, 300) || 'agy 探针执行失败'),
      latencyMs,
    };
  }
}

function parseLastJsonObject(text: string): Record<string, unknown> | undefined {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed: unknown = JSON.parse(lines[i]!);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // ignore non-JSON line
    }
  }
  return undefined;
}

/** Formats Friday's structured task JSON envelope into a clear prompt for `agy`. */
export function formatAgyWorkerPrompt(
  rawInput: string,
  options: { isFirstTurn: boolean; profile?: WorkerProfile; cwd: string },
): string {
  let payload: Record<string, unknown> | undefined;
  try {
    const parsed: unknown = JSON.parse(rawInput);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    return rawInput;
  }
  if (!payload) return rawInput;

  const followups = Array.isArray(payload.followups)
    ? payload.followups.filter((f): f is { id?: string; text?: string } => Boolean(f && typeof f === 'object'))
    : [];
  const concurrentPeers = Array.isArray(payload.concurrentPeers)
    ? payload.concurrentPeers
    : (payload.compiledContext && typeof payload.compiledContext === 'object' && Array.isArray((payload.compiledContext as Record<string, unknown>).concurrentPeers))
      ? (payload.compiledContext as Record<string, unknown>).concurrentPeers as unknown[]
      : [];

  if (!options.isFirstTurn) {
    const sections: string[] = [];
    if (followups.length > 0) {
      sections.push('F.R.I.D.A.Y. 发来补充要求 / 后续指示（FOLLOWUP）：');
      for (const item of followups) {
        if (typeof item.text === 'string' && item.text.trim()) {
          sections.push(`- ${item.text.trim()}`);
        }
      }
    } else if (payload.kind === 'BOSS_DECISION') {
      sections.push(`老板已拍板（BOSS_DECISION）：\n${JSON.stringify(payload, null, 2)}`);
    } else if (typeof payload.prompt === 'string' && payload.prompt.trim()) {
      sections.push(payload.prompt.trim());
    } else {
      sections.push(rawInput);
    }
    if (concurrentPeers.length > 0) {
      sections.push(`当前同目录并发 Worker（请保持文件范围隔离，严禁执行 git reset --hard / git checkout -- . / git clean -fd）：\n${JSON.stringify(concurrentPeers)}`);
    }
    return sections.join('\n\n');
  }

  const profileHintMap: Record<WorkerProfile, string> = {
    coding: 'Specialist profile: CODING — 聚焦干净实现、最小精准改动与实际测试/构建验证。',
    research: 'Specialist profile: RESEARCH — 聚焦深入源码调研、根因追踪与结构化证据汇总。',
    review: 'Specialist profile: REVIEW — 聚焦正确性审计、边界条件、回归风险与安全检查。',
    general: 'Specialist profile: GENERAL — 聚焦高效完成指派任务并汇报真实执行结果。',
  };
  const effectiveProfile = (typeof payload.profile === 'string' && payload.profile in profileHintMap
    ? payload.profile as WorkerProfile
    : options.profile) ?? 'general';

  const lines: string[] = [
    '你是 F.R.I.D.A.Y. 调度下的本地 Antigravity (agy) 执行 Worker，仅向 F.R.I.D.A.Y. 汇报（不要直接面向终端用户寒暄）。',
    profileHintMap[effectiveProfile],
    `工作目录 (cwd): ${typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : options.cwd}`,
    '执行规范：',
    '1. 直接使用你的文件读写、搜索和终端命令工具在 cwd 中完成任务；禁止虚构未实际读取的文件内容或未实际运行通过的命令/测试结果。',
    '2. 保持改动聚焦，不要修改无关代码；所有命令必须前台运行完成，不要留下后台守护进程。',
    '3. 如遇不可逆高风险破坏操作或必须由老板拍板的重大业务分叉，才可仅输出如下单行 JSON 暂停请示：{"kind":"ASK_BOSS","question":"简洁中文问题","options":["选项A","选项B"]}；普通技术实现决策请自行果断处理。',
    '4. 完成后用清晰简洁的中文向 F.R.I.D.A.Y. 汇报：改动文件、核心逻辑与实际验证结果。',
  ];

  if (concurrentPeers.length > 0) {
    lines.push(
      `并发协作约束：当前同一工作目录还有其他 Worker 并行工作中（${JSON.stringify(concurrentPeers)}）。请严格限定在你负责的文件内，绝对禁止执行 git reset --hard、git checkout -- .、git clean -fd 等全库破坏性命令。`,
    );
  }

  const promptText = typeof payload.prompt === 'string' ? payload.prompt.trim() : '';
  if (promptText) {
    lines.push(`\n## 主任务\n${promptText}`);
  }

  const userVerbatim = payload.userVerbatim && typeof payload.userVerbatim === 'object'
    ? payload.userVerbatim as { originalText?: unknown; recentUserTurns?: unknown; note?: unknown }
    : undefined;
  if (userVerbatim && typeof userVerbatim.originalText === 'string' && userVerbatim.originalText.trim()) {
    const verbatimParts = [`老板原话（最高优先级约束，即使主任务已转述也必须严格遵守）：\n${userVerbatim.originalText.trim()}`];
    if (Array.isArray(userVerbatim.recentUserTurns) && userVerbatim.recentUserTurns.length > 0) {
      const turnLines = userVerbatim.recentUserTurns
        .filter((t): t is { text?: unknown } => Boolean(t && typeof t === 'object'))
        .map(t => (typeof t.text === 'string' ? t.text.trim() : ''))
        .filter(Boolean)
        .map(t => `- ${t}`);
      if (turnLines.length > 0) {
        verbatimParts.push(`近期同会话老板补充原话：\n${turnLines.join('\n')}`);
      }
    }
    lines.push(`\n## 老板原话约束 (userVerbatim)\n${verbatimParts.join('\n\n')}`);
  }

  const compiled = payload.compiledContext && typeof payload.compiledContext === 'object'
    ? payload.compiledContext as Record<string, unknown>
    : undefined;
  if (compiled && Array.isArray(compiled.activeConstraints) && compiled.activeConstraints.length > 0) {
    const constraintLines = compiled.activeConstraints
      .filter((c): c is string => typeof c === 'string' && Boolean(c.trim()))
      .map(c => `- ${c.trim()}`);
    if (constraintLines.length > 0) {
      lines.push(`\n## 活跃事项已拍板约束 (activeConstraints)\n${constraintLines.join('\n')}`);
    }
  }
  if (compiled && typeof compiled.contextBrief === 'string' && compiled.contextBrief.trim()) {
    lines.push(`\n## 上下文摘要 (contextBrief)\n${compiled.contextBrief.trim()}`);
  }
  if (compiled && Array.isArray(compiled.recalledMemories) && compiled.recalledMemories.length > 0) {
    lines.push(`\n## 关联长期记忆\n${JSON.stringify(compiled.recalledMemories, null, 2)}`);
  }

  if (Array.isArray(payload.paths) && payload.paths.length > 0) {
    lines.push(`\n## 关注路径\n${payload.paths.map(p => `- ${String(p)}`).join('\n')}`);
  }
  if (Array.isArray(payload.attachments) && payload.attachments.length > 0) {
    lines.push(`\n## 附件（本地路径，可用 view_file 查看图片或文件内容）\n${JSON.stringify(payload.attachments, null, 2)}`);
  }
  if (payload.priorWork && typeof payload.priorWork === 'object') {
    lines.push(`\n## 前置任务参考 (priorWork)\n${JSON.stringify(payload.priorWork, null, 2)}`);
  }
  if (payload.resumed) {
    const resumeCtx: Record<string, unknown> = {
      resumed: true,
      ...(payload.priorFollowups ? { priorFollowups: payload.priorFollowups } : {}),
      ...(payload.priorReport ? { priorReport: payload.priorReport } : {}),
    };
    lines.push(`\n## 恢复上下文\n${JSON.stringify(resumeCtx, null, 2)}`);
  }
  if (followups.length > 0) {
    lines.push(`\n## 补充指示\n${followups.map(f => `- ${f.text ?? ''}`).join('\n')}`);
  }

  return lines.join('\n');
}

interface AgyUsageRaw {
  input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
  total_tokens?: number;
}

interface AgyStreamEvent {
  event?: string;
  conversation_id?: string;
  init?: {
    conversation_id?: string;
    cwd?: string;
    model?: string;
    permission_mode?: string;
  };
  step_update?: {
    conversation_id?: string;
    step_index?: number;
    state?: string;
    step_type?: string;
    tool_name?: string;
    text_delta?: string;
    usage?: AgyUsageRaw;
    tool_info?: {
      name?: string;
      parameters?: unknown;
      output?: unknown;
      error?: unknown;
    };
    subagent_info?: unknown;
  };
  result?: {
    conversation_id?: string;
    status?: string;
    response?: string;
    error?: string;
    duration_seconds?: number;
    num_turns?: number;
    usage?: AgyUsageRaw;
  };
}

export interface AgyAgentPortOptions {
  modelId: string;
  thinkingLevel?: ThinkingLevel;
  cwd: string;
  sessionDir: string;
  profile?: WorkerProfile;
  restoreConversationId?: string;
  onEvent?: (event: AgentObservation) => void;
  nativeTool?: (event: { id: string; name: string; phase: 'start' | 'end'; error?: boolean; interrupted?: boolean }) => void;
  onModelUsage?: (entry: {
    actor: 'worker';
    provider: string;
    model: string;
    status: 'completed' | 'failed' | 'interrupted';
    usage: unknown;
  }) => void;
  checkDisabled?: () => string | undefined;
  bin?: string;
}

interface ActiveTurnState {
  resolve: (text: string) => void;
  reject: (err: unknown) => void;
  signal: AbortSignal;
  abortHandler: () => void;
  turnIndex: number;
  currentTurnSpanId?: string;
  currentResponseStepIndex?: number;
  currentTurnText: string;
  activeTools: Map<string, { name: string; parentId?: string }>;
}

/**
 * Persistent AgentPort backed by `agy --input-format stream-json --output-format stream-json`.
 * Keeps one subprocess alive across turns in a task and maps NDJSON events into Friday's trace & usage pipeline.
 */
export class AgyAgentPort implements AgentPort {
  readonly sessionFile: string;
  private conversationId?: string;
  private child?: ChildProcessByStdio<Writable, Readable, Readable>;
  private stdoutBuffer = '';
  private stderrBuffer = '';
  private closed = false;
  private turnCounter = 0;
  private hasSentAnyTurn = false;
  private activeTurn?: ActiveTurnState;
  private prevCumulativeUsage = { input: 0, output: 0, cacheRead: 0, thinking: 0, total: 0 };
  private killTimers: NodeJS.Timeout[] = [];

  constructor(private readonly options: AgyAgentPortOptions) {
    this.sessionFile = join(options.sessionDir, 'agy-session.json');
    if (options.restoreConversationId?.trim()) {
      this.conversationId = options.restoreConversationId.trim();
    }
  }

  get leafId(): string | null {
    return this.conversationId ?? null;
  }

  get checkpoint(): { sessionFile: string; leafId: string } | undefined {
    return this.conversationId && existsSync(this.sessionFile)
      ? { sessionFile: this.sessionFile, leafId: this.conversationId }
      : undefined;
  }

  private persistSessionFile(): void {
    if (!this.conversationId) return;
    try {
      mkdirSync(dirname(this.sessionFile), { recursive: true, mode: 0o700 });
      writeFileSync(
        this.sessionFile,
        JSON.stringify({
          provider: ANTIGRAVITY_PROVIDER_ID,
          modelId: this.options.modelId,
          conversationId: this.conversationId,
          cwd: this.options.cwd,
          updatedAt: Date.now(),
        }),
        'utf8',
      );
    } catch {
      // Non-fatal: checkpoint persistence must not interrupt live execution.
    }
  }

  private ensureProcess(): ChildProcessByStdio<Writable, Readable, Readable> {
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return this.child;
    }
    const bin = resolveAgyBinary(this.options.bin);
    if (!bin) {
      throw new Error(
        '未检测到 agy CLI，请先安装 Antigravity CLI（curl -fsSL https://antigravity.google/cli/install.sh | bash）并运行 agy 完成登录',
      );
    }
    const args: string[] = [
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--dangerously-skip-permissions',
      '--model', this.options.modelId,
    ];
    const hasModelEffortSuffix = /-(?:low|medium|high|xhigh|max)$/i.test(this.options.modelId);
    if (
      !hasModelEffortSuffix
      && this.options.thinkingLevel
      && ['low', 'medium', 'high', 'xhigh', 'max'].includes(this.options.thinkingLevel)
    ) {
      args.push('--effort', this.options.thinkingLevel);
    }
    if (this.conversationId) {
      args.push('--conversation', this.conversationId);
    }

    this.stdoutBuffer = '';
    this.stderrBuffer = '';
    const child = spawn(bin, args, {
      cwd: this.options.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    });
    this.child = child;

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      this.stdoutBuffer += chunk;
      let nlIdx = this.stdoutBuffer.indexOf('\n');
      while (nlIdx !== -1) {
        const line = this.stdoutBuffer.slice(0, nlIdx).trim();
        this.stdoutBuffer = this.stdoutBuffer.slice(nlIdx + 1);
        if (line) {
          this.handleStdoutLine(line);
        }
        nlIdx = this.stdoutBuffer.indexOf('\n');
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      this.stderrBuffer = (this.stderrBuffer + chunk).slice(-MAX_STDERR_CHARS);
    });

    child.on('error', err => {
      if (this.child === child) this.child = undefined;
      this.failActiveTurn(err);
    });

    child.on('exit', (code, sig) => {
      if (this.child === child) this.child = undefined;
      if (this.stdoutBuffer.trim()) {
        const trailing = this.stdoutBuffer.trim();
        this.stdoutBuffer = '';
        this.handleStdoutLine(trailing);
      }
      if (this.activeTurn) {
        const errHint = this.stderrBuffer.trim();
        const msg = isAuthErrorText(errHint)
          ? 'agy CLI 尚未完成 Google 登录，请先在终端运行 agy（或 agy acp --login）完成授权'
          : `agy 进程意外退出 (code=${code ?? 'null'}, signal=${sig ?? 'null'})${errHint ? `: ${errHint.slice(-400)}` : ''}`;
        this.failActiveTurn(new Error(msg));
      }
    });

    return child;
  }

  private emitSafe(event: AgentObservation): void {
    try {
      this.options.onEvent?.(event);
    } catch {
      // ignore trace observer error
    }
  }

  private notifyNativeToolSafe(event: { id: string; name: string; phase: 'start' | 'end'; error?: boolean; interrupted?: boolean }): void {
    try {
      this.options.nativeTool?.(event);
    } catch {
      // ignore native tool bookkeeping error (e.g. if task already stopped)
    }
  }

  private closeOpenResponseTurn(turn: ActiveTurnState, stopReason: 'stop' | 'error' | 'aborted', usage?: AgyUsageRaw): void {
    if (!turn.currentTurnSpanId) return;
    this.emitSafe({
      kind: 'turn_end',
      id: turn.currentTurnSpanId,
      data: {
        stopReason,
        provider: ANTIGRAVITY_PROVIDER_ID,
        model: this.options.modelId,
        ...(usage ? { usage } : {}),
        publicText: turn.currentTurnText.slice(0, 1600),
        publicTextTruncated: turn.currentTurnText.length > 1600,
      },
    });
    turn.currentTurnSpanId = undefined;
    turn.currentResponseStepIndex = undefined;
    turn.currentTurnText = '';
  }

  private settleOpenTools(turn: ActiveTurnState, interrupted: boolean): void {
    for (const [toolCallId, info] of turn.activeTools) {
      this.emitSafe({
        kind: 'tool_end',
        id: toolCallId,
        parentId: info.parentId,
        toolName: info.name,
        error: true,
        data: { error: interrupted ? '已中断' : 'agy 进程已退出' },
      });
      this.notifyNativeToolSafe({
        id: toolCallId,
        name: info.name,
        phase: 'end',
        ...(interrupted ? { interrupted: true } : { error: true }),
      });
    }
    turn.activeTools.clear();
  }

  private cleanupTurnListeners(turn: ActiveTurnState): void {
    turn.signal.removeEventListener('abort', turn.abortHandler);
    if (this.activeTurn === turn) {
      this.activeTurn = undefined;
    }
  }

  private failActiveTurn(error: unknown): void {
    const turn = this.activeTurn;
    if (!turn) return;
    this.cleanupTurnListeners(turn);
    const interrupted = Boolean(turn.signal.aborted);
    this.settleOpenTools(turn, interrupted);
    this.closeOpenResponseTurn(turn, interrupted ? 'aborted' : 'error');
    turn.reject(error);
  }

  private handleStdoutLine(line: string): void {
    let parsed: AgyStreamEvent;
    try {
      parsed = JSON.parse(line) as AgyStreamEvent;
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;

    const convId = parsed.conversation_id
      ?? parsed.init?.conversation_id
      ?? parsed.step_update?.conversation_id
      ?? parsed.result?.conversation_id;
    if (typeof convId === 'string' && convId.trim()) {
      const changed = this.conversationId !== convId.trim();
      this.conversationId = convId.trim();
      if (changed) this.persistSessionFile();
    }

    const turn = this.activeTurn;
    if (!turn) return;

    if (parsed.event === 'step_update' && parsed.step_update) {
      this.emitSafe({ kind: 'activity' });
      const step = parsed.step_update;
      const stepIdx = typeof step.step_index === 'number' ? step.step_index : 0;

      if (step.step_type === 'agent_response') {
        if (!turn.currentTurnSpanId || turn.currentResponseStepIndex !== stepIdx) {
          this.closeOpenResponseTurn(turn, 'stop');
          turn.currentTurnSpanId = randomUUID();
          turn.currentResponseStepIndex = stepIdx;
          turn.currentTurnText = '';
          this.emitSafe({
            kind: 'turn_start',
            id: turn.currentTurnSpanId,
            data: { provider: ANTIGRAVITY_PROVIDER_ID, model: this.options.modelId },
          });
        }
        if (typeof step.text_delta === 'string' && step.text_delta) {
          turn.currentTurnText += step.text_delta;
          this.emitSafe({
            kind: 'text_delta',
            id: turn.currentTurnSpanId,
            text: step.text_delta,
          });
        }
        if (step.state === 'DONE') {
          this.closeOpenResponseTurn(turn, 'stop', step.usage);
        }
      } else if (step.step_type === 'tool') {
        const toolCallId = `agy-${turn.turnIndex}-${stepIdx}`;
        const toolName = step.tool_name || step.tool_info?.name || 'tool';
        if (!turn.activeTools.has(toolCallId)) {
          turn.activeTools.set(toolCallId, { name: toolName, parentId: turn.currentTurnSpanId });
          this.emitSafe({
            kind: 'tool_start',
            id: toolCallId,
            parentId: turn.currentTurnSpanId,
            toolName,
            data: step.tool_info?.parameters,
          });
          this.notifyNativeToolSafe({ id: toolCallId, name: toolName, phase: 'start' });
        }
        if (step.state === 'DONE') {
          const info = turn.activeTools.get(toolCallId);
          turn.activeTools.delete(toolCallId);
          const isError = Boolean(step.tool_info?.error);
          this.emitSafe({
            kind: 'tool_end',
            id: toolCallId,
            parentId: info?.parentId ?? turn.currentTurnSpanId,
            toolName,
            data: isError ? step.tool_info?.error : step.tool_info?.output,
            error: isError,
          });
          this.notifyNativeToolSafe({ id: toolCallId, name: toolName, phase: 'end', error: isError });
        }
      } else if (step.step_type === 'subagent' || step.subagent_info) {
        const callId = `agy-subagent-${turn.turnIndex}-${stepIdx}`;
        if (!turn.activeTools.has(callId)) {
          turn.activeTools.set(callId, { name: 'invoke_subagent', parentId: turn.currentTurnSpanId });
          this.emitSafe({
            kind: 'tool_start',
            id: callId,
            parentId: turn.currentTurnSpanId,
            toolName: 'invoke_subagent',
            data: step.subagent_info,
          });
        }
        if (step.state === 'DONE') {
          const info = turn.activeTools.get(callId);
          turn.activeTools.delete(callId);
          this.emitSafe({
            kind: 'tool_end',
            id: callId,
            parentId: info?.parentId ?? turn.currentTurnSpanId,
            toolName: 'invoke_subagent',
            data: step.subagent_info,
            error: false,
          });
        }
      }
      return;
    }

    if (parsed.event === 'result' && parsed.result) {
      const res = parsed.result;
      this.persistSessionFile();
      const status = typeof res.status === 'string' ? res.status : 'ERROR';
      const usageStatus: 'completed' | 'failed' | 'interrupted' =
        status === 'SUCCESS'
          ? 'completed'
          : (status === 'INTERRUPTED' || status === 'CANCELED')
            ? 'interrupted'
            : 'failed';

      if (res.usage) {
        const rawIn = Math.max(0, Number(res.usage.input_tokens ?? 0) || 0);
        const rawOut = Math.max(0, Number(res.usage.output_tokens ?? 0) || 0);
        const rawCr = Math.max(0, Number(res.usage.cache_read_tokens ?? 0) || 0);
        const rawThink = Math.max(0, Number(res.usage.thinking_tokens ?? 0) || 0);
        const rawTotal = Math.max(0, Number(res.usage.total_tokens ?? 0) || 0);

        const deltaInRaw = Math.max(0, rawIn - this.prevCumulativeUsage.input);
        const deltaCacheRead = Math.max(0, rawCr - this.prevCumulativeUsage.cacheRead);
        const deltaOutput = Math.max(0, rawOut - this.prevCumulativeUsage.output);
        const deltaThinking = Math.max(0, rawThink - this.prevCumulativeUsage.thinking);
        const deltaTotal = Math.max(0, rawTotal - this.prevCumulativeUsage.total);

        this.prevCumulativeUsage = {
          input: Math.max(this.prevCumulativeUsage.input, rawIn),
          output: Math.max(this.prevCumulativeUsage.output, rawOut),
          cacheRead: Math.max(this.prevCumulativeUsage.cacheRead, rawCr),
          thinking: Math.max(this.prevCumulativeUsage.thinking, rawThink),
          total: Math.max(this.prevCumulativeUsage.total, rawTotal),
        };

        const inputExclusive = Math.max(0, deltaInRaw - deltaCacheRead);
        const canonicalTotal = Math.max(deltaTotal, inputExclusive + deltaCacheRead + deltaOutput);
        try {
          this.options.onModelUsage?.({
            actor: 'worker',
            provider: ANTIGRAVITY_PROVIDER_ID,
            model: this.options.modelId,
            status: usageStatus,
            usage: {
              input: inputExclusive,
              output: deltaOutput,
              cacheRead: deltaCacheRead,
              reasoning: deltaThinking,
              totalTokens: canonicalTotal,
            },
          });
        } catch {
          // Never allow usage telemetry errors to fail turn completion.
        }
      }

      if (status !== 'SUCCESS') {
        const errText = typeof res.error === 'string' && res.error.trim()
          ? res.error.trim()
          : `agy 执行失败 (${status})`;
        const normalizedErr = isAuthErrorText(errText)
          ? 'agy CLI 尚未完成 Google 登录，请先在终端运行 agy（或 agy acp --login）完成授权'
          : errText;
        this.failActiveTurn(new Error(normalizedErr));
        return;
      }

      this.cleanupTurnListeners(turn);
      this.settleOpenTools(turn, false);
      this.closeOpenResponseTurn(turn, 'stop', res.usage);

      let responseText = typeof res.response === 'string' ? res.response.trim() : '';
      if (!responseText) {
        responseText = '(agy 已完成执行，未返回额外文本)';
      }
      if (responseText.length > MAX_REPORT_CHARS) {
        responseText = `${responseText.slice(0, MAX_REPORT_CHARS - 32)}\n\n[内容过长，已截断]`;
      }
      turn.resolve(responseText);
    }
  }

  private terminateChild(): void {
    const child = this.child;
    if (!child) return;
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    if (child.exitCode !== null || child.killed) return;
    try {
      child.kill('SIGINT');
    } catch {
      // ignore
    }
    const termTimer = setTimeout(() => {
      if (child.exitCode === null) {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
      }
    }, 1500);
    termTimer.unref();
    const killTimer = setTimeout(() => {
      if (child.exitCode === null) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }, 3000);
    killTimer.unref();
    this.killTimers.push(termTimer, killTimer);
  }

  async prompt(text: string, signal: AbortSignal): Promise<string> {
    if (this.closed) throw new Error('AgyAgentPort is closed');
    signal.throwIfAborted();
    const disabledProv = this.options.checkDisabled?.();
    if (disabledProv) throw new Error(`提供方 "${disabledProv}" 已禁用，无法调用`);
    if (this.activeTurn) {
      throw new Error('AgyAgentPort does not support concurrent prompt calls');
    }

    const child = this.ensureProcess();
    const isFirstTurn = !this.hasSentAnyTurn && !this.options.restoreConversationId;
    this.hasSentAnyTurn = true;
    const formattedPrompt = formatAgyWorkerPrompt(text, {
      isFirstTurn,
      profile: this.options.profile,
      cwd: this.options.cwd,
    });
    const turnIndex = ++this.turnCounter;

    return new Promise<string>((resolve, reject) => {
      const abortHandler = () => {
        this.terminateChild();
        const reason = signal.reason instanceof Error
          ? signal.reason
          : new Error(typeof signal.reason === 'string' && signal.reason ? signal.reason : 'Aborted');
        this.failActiveTurn(reason);
      };

      const turnState: ActiveTurnState = {
        resolve,
        reject,
        signal,
        abortHandler,
        turnIndex,
        currentTurnText: '',
        activeTools: new Map(),
      };
      this.activeTurn = turnState;
      signal.addEventListener('abort', abortHandler, { once: true });

      const messageLine = `${JSON.stringify({ event: 'user', message: { content: formattedPrompt } })}\n`;
      try {
        child.stdin.write(messageLine, err => {
          if (err && this.activeTurn === turnState) {
            this.failActiveTurn(err);
          }
        });
      } catch (err) {
        this.failActiveTurn(err);
      }
    });
  }

  close(): void {
    this.closed = true;
    if (this.activeTurn) {
      this.failActiveTurn(new Error('AgyAgentPort closed'));
    }
    this.terminateChild();
    for (const t of this.killTimers) clearTimeout(t);
    this.killTimers = [];
  }
}
