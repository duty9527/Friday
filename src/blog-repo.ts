import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { resolveEnv } from './paths.js';

const execFileAsync = promisify(execFile);

export type BlogPublishMode = 'autonomous' | 'chat';
export type BlogModelSelectionMode = 'rotate' | 'random' | 'priority';
export type BlogCollaborationMode = 'auto' | 'roundtable' | 'single';
export type BlogModelConfigMode = 'auto_strongest' | 'custom';

export interface BlogTraceStep {
  stage: 'boss_discussion' | 'boss_peer_consult' | 'plan' | 'research' | 'draft' | 'roundtable_review' | 'roundtable_synthesize' | 'privacy_revision';
  title: string;
  timestamp: string;
  modelSpec?: string;
  modelName?: string;
  thinkingLevel?: string;
  round?: number;
  thinking?: string;
  summary?: string;
  decision?: { requestRoundtable?: boolean; reason?: string };
  queries?: string[];
  sources?: Array<{ title: string; url: string; via?: string }>;
  review?: {
    summary: string;
    blindSpots: string[];
    counterArguments: string[];
    concreteAdditions: string[];
    factualChecks: string[];
  };
  userPromptPreview?: string;
}

export interface BlogProcessTrace {
  version: 1;
  slug: string;
  title: string;
  mode: BlogPublishMode;
  collaborationMode: 'roundtable' | 'single';
  roundtableRequested: boolean;
  roundtableReason?: string;
  createdAt: string;
  leadModel: { spec: string; name: string };
  collaborators: BlogModelCredit[];
  researchEngines: string[];
  researchSourceCount: number;
  steps: BlogTraceStep[];
}

export interface BlogModelCredit {
  spec: string;
  name: string;
  role: 'lead' | 'reviewer';
}

export interface BlogReferenceItem {
  title: string;
  url: string;
}

export interface AgentBlogConfig {
  enabled: boolean;
  repoDir: string;
  remoteUrl: string;
  branch: string;
  siteUrl: string;
  category: string;
  author: string;
  windowStartHHMM: string;
  windowEndHHMM: string;
  deliverChannelId: string;
  models: string[];
  modelSelection: BlogModelSelectionMode;
  modelMode: BlogModelConfigMode;
  collaborationMode: BlogCollaborationMode;
  discussionRounds: number;
  researchEnabled: boolean;
}

export interface BlogPostSummary {
  fileName: string;
  slug: string;
  title: string;
  description: string;
  pubDate: string;
  pubDateCN: string;
  category: string;
  tags: string[];
  author: string;
  draft: boolean;
}

export interface RenderBlogPostInput {
  title: string;
  description: string;
  content: string;
  tags: string[];
  mode: BlogPublishMode;
  modelSpec: string;
  modelName: string;
  collaborators?: BlogModelCredit[];
  collaborationMode?: 'roundtable' | 'single';
  discussionRounds?: number;
  references?: BlogReferenceItem[];
  researchQueries?: string[];
  processTrace?: Omit<BlogProcessTrace, 'slug'>;
  pubDateMs?: number;
  category?: string;
  author?: string;
}

export interface PublishedBlogResult {
  slug: string;
  relativePath: string;
  traceRelativePath?: string;
  commitSha: string;
  postUrl: string;
  agentColumnUrl: string;
  pubDate: string;
  pubDateCN: string;
  title: string;
  description: string;
  tags: string[];
  modelSpec: string;
  modelName: string;
  mode: BlogPublishMode;
  collaborators: BlogModelCredit[];
  collaborationMode: 'roundtable' | 'single';
  references: BlogReferenceItem[];
  researchQueries: string[];
}

export interface ShanghaiClockParts {
  date: string;
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  minuteOfDay: number;
}

export const DEFAULT_BLOG_MODELS = [
  'google/gemini-4-neon',
  'openai/gpt-6.3-astra',
  'opencode-go/deepseek-v4.1-flash',
] as const;

export const DEFAULT_BLOG_REPO_DIR = resolve(homedir(), 'project', 'duty-blog');
export const DEFAULT_BLOG_REMOTE_URL = 'git@github.com:duty9527/duty-blog.git';
export const DEFAULT_BLOG_SITE_URL = 'https://blog.lyvis.ai';

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function parseHHMMMinutes(raw: string): number {
  const match = HHMM_RE.exec(raw.trim());
  if (!match) throw new Error(`Invalid HH:mm time: "${raw}"`);
  return Number(match[1]) * 60 + Number(match[2]);
}

function normalizeHHMM(raw: unknown, fallback: string, label: string): string {
  if (raw === undefined) return fallback;
  const trimmed = String(raw).trim();
  if (!HHMM_RE.test(trimmed)) {
    throw new Error(`${label} 格式无效，请使用 HH:mm（00:00..23:59）`);
  }
  return trimmed;
}

function normalizeBooleanEnv(raw: string | undefined): boolean | undefined {
  if (!raw) return undefined;
  const v = raw.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  return undefined;
}

function defaultAgentBlogConfig(): AgentBlogConfig {
  return {
    enabled: true,
    repoDir: DEFAULT_BLOG_REPO_DIR,
    remoteUrl: DEFAULT_BLOG_REMOTE_URL,
    branch: 'main',
    siteUrl: DEFAULT_BLOG_SITE_URL,
    category: 'Agent',
    author: 'F.R.I.D.A.Y.',
    windowStartHHMM: '22:30',
    windowEndHHMM: '23:30',
    deliverChannelId: 'wechat',
    models: [...DEFAULT_BLOG_MODELS],
    modelSelection: 'rotate',
    modelMode: 'auto_strongest',
    collaborationMode: 'auto',
    discussionRounds: 1,
    researchEnabled: true,
  };
}

function normalizeModelList(raw: unknown, fallback: readonly string[]): string[] {
  if (raw === undefined) return [...fallback];
  if (!Array.isArray(raw)) throw new Error('models 必须为字符串数组');
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const s = String(item ?? '').trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  if (!out.length) throw new Error('models 不能为空');
  return out;
}

function normalizeSelectionMode(raw: unknown, fallback: BlogModelSelectionMode): BlogModelSelectionMode {
  if (raw === undefined) return fallback;
  const val = String(raw).trim();
  if (val === 'rotate' || val === 'random' || val === 'priority') return val;
  throw new Error('modelSelection 必须为 "rotate" | "random" | "priority"');
}

function normalizeModelConfigMode(raw: unknown, fallback: BlogModelConfigMode): BlogModelConfigMode {
  if (raw === undefined) return fallback;
  const val = String(raw).trim();
  if (val === 'auto_strongest' || val === 'custom') return val;
  throw new Error('modelMode 必须为 "auto_strongest" | "custom"');
}

function normalizeCollaborationMode(raw: unknown, fallback: BlogCollaborationMode): BlogCollaborationMode {
  if (raw === undefined) return fallback;
  const val = String(raw).trim();
  if (val === 'auto' || val === 'roundtable' || val === 'single') return val;
  throw new Error('collaborationMode 必须为 "auto" | "roundtable" | "single"');
}

function normalizeDiscussionRounds(raw: unknown, fallback: number): number {
  if (raw === undefined) return fallback;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1 || num > 2) {
    throw new Error('discussionRounds 必须为 1 或 2');
  }
  return num;
}

function normalizeConfig(raw: Record<string, unknown>, base: AgentBlogConfig): AgentBlogConfig {
  const windowStartHHMM = normalizeHHMM(raw.windowStartHHMM, base.windowStartHHMM, 'windowStartHHMM');
  const windowEndHHMM = normalizeHHMM(raw.windowEndHHMM, base.windowEndHHMM, 'windowEndHHMM');
  if (parseHHMMMinutes(windowStartHHMM) > parseHHMMMinutes(windowEndHHMM)) {
    throw new Error('windowStartHHMM 不能晚于 windowEndHHMM');
  }
  const repoDirRaw = raw.repoDir !== undefined ? String(raw.repoDir).trim() : base.repoDir;
  if (!repoDirRaw) throw new Error('repoDir 不能为空');
  const remoteUrlRaw = raw.remoteUrl !== undefined ? String(raw.remoteUrl).trim() : base.remoteUrl;
  if (!remoteUrlRaw) throw new Error('remoteUrl 不能为空');
  const branchRaw = raw.branch !== undefined ? String(raw.branch).trim() : base.branch;
  if (!branchRaw || branchRaw.startsWith('-')) throw new Error('branch 无效');
  const siteUrlRaw = (raw.siteUrl !== undefined ? String(raw.siteUrl).trim() : base.siteUrl).replace(/\/+$/, '');
  const categoryRaw = raw.category !== undefined ? String(raw.category).trim() : base.category;
  const authorRaw = raw.author !== undefined ? String(raw.author).trim() : base.author;
  const deliverRaw = raw.deliverChannelId !== undefined ? String(raw.deliverChannelId).trim() : base.deliverChannelId;

  return {
    enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : base.enabled,
    repoDir: resolve(repoDirRaw),
    remoteUrl: remoteUrlRaw,
    branch: branchRaw,
    siteUrl: siteUrlRaw || DEFAULT_BLOG_SITE_URL,
    category: categoryRaw || 'Agent',
    author: authorRaw || 'F.R.I.D.A.Y.',
    windowStartHHMM,
    windowEndHHMM,
    deliverChannelId: deliverRaw || 'wechat',
    models: normalizeModelList(raw.models, base.models),
    modelSelection: normalizeSelectionMode(raw.modelSelection, base.modelSelection),
    modelMode: normalizeModelConfigMode(raw.modelMode, base.modelMode),
    collaborationMode: normalizeCollaborationMode(raw.collaborationMode, base.collaborationMode),
    discussionRounds: normalizeDiscussionRounds(raw.discussionRounds, base.discussionRounds),
    researchEnabled: raw.researchEnabled !== undefined ? Boolean(raw.researchEnabled) : base.researchEnabled,
  };
}

export function agentBlogConfigPath(homeDir: string): string {
  return join(resolve(homeDir), 'agent-blog.json');
}

export function loadAgentBlogConfig(homeDir: string): AgentBlogConfig {
  const base = defaultAgentBlogConfig();
  const cfgPath = agentBlogConfigPath(homeDir);
  let persisted: Record<string, unknown> = {};
  if (existsSync(cfgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(cfgPath, 'utf8')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        persisted = parsed as Record<string, unknown>;
      }
    } catch {
      persisted = {};
    }
  }
  const merged = normalizeConfig(persisted, base);

  // Environment overrides apply when persisted config did not explicitly override, or as runtime guards.
  const envRepoDir = resolveEnv('FRIDAY_BLOG_REPO_DIR')?.trim();
  const envRemoteUrl = resolveEnv('FRIDAY_BLOG_REMOTE_URL')?.trim();
  const envEnabled = normalizeBooleanEnv(resolveEnv('FRIDAY_BLOG_ENABLED'));
  return {
    ...merged,
    ...(persisted.repoDir === undefined && envRepoDir ? { repoDir: resolve(envRepoDir) } : {}),
    ...(persisted.remoteUrl === undefined && envRemoteUrl ? { remoteUrl: envRemoteUrl } : {}),
    ...(persisted.enabled === undefined && envEnabled !== undefined ? { enabled: envEnabled } : {}),
  };
}

export function saveAgentBlogConfig(homeDir: string, patch: Partial<AgentBlogConfig>): AgentBlogConfig {
  const current = loadAgentBlogConfig(homeDir);
  const next = normalizeConfig(patch as Record<string, unknown>, current);
  const cfgPath = agentBlogConfigPath(homeDir);
  mkdirSync(dirname(cfgPath), { recursive: true, mode: 0o700 });
  writeFileSync(cfgPath, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  return next;
}

export function getShanghaiClockParts(ts = Date.now()): ShanghaiClockParts {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = Object.fromEntries(fmt.formatToParts(new Date(ts)).map(p => [p.type, p.value]));
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  const hour = Number(parts.hour);
  const minute = Number(parts.minute);
  const second = Number(parts.second);
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    year,
    month,
    day,
    hour,
    minute,
    second,
    minuteOfDay: hour * 60 + minute,
  };
}

export function formatShanghaiIso(ts = Date.now()): string {
  const p = getShanghaiClockParts(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}+08:00`;
}

export function formatShanghaiDisplayTime(ts = Date.now()): string {
  const p = getShanghaiClockParts(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${p.date} ${pad(p.hour)}:${pad(p.minute)} (UTC+8)`;
}

export function slugifyBlogSlug(rawSlug: string, dateStr: string, titleFallback?: string): string {
  const normalizedDate = /^\d{4}-\d{2}-\d{2}$/.test(dateStr) ? dateStr : getShanghaiClockParts().date;
  let ascii = String(rawSlug || '')
    .toLowerCase()
    .replace(/^agent-\d{4}-\d{2}-\d{2}-/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 48)
    .replace(/-+$/g, '');

  if (!ascii) {
    const seed = `${normalizedDate}:${titleFallback || rawSlug || 'post'}`;
    ascii = `note-${createHash('sha256').update(seed).digest('hex').slice(0, 8)}`;
  }
  return `agent-${normalizedDate}-${ascii}`;
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return String(JSON.parse(trimmed));
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

function parseYamlStringArray(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('[')) return [];
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (Array.isArray(parsed)) return parsed.map(x => String(x).trim()).filter(Boolean);
  } catch {
    // Fallback for single-quoted inline YAML array: ['a', 'b']
  }
  const inner = trimmed.slice(1, trimmed.endsWith(']') ? -1 : trimmed.length);
  return inner
    .split(',')
    .map(item => unquoteYamlScalar(item))
    .filter(Boolean);
}

export function parseBlogFrontmatter(markdown: string): Partial<BlogPostSummary> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  if (!match) return {};
  const lines = match[1]!.split(/\r?\n/);
  const result: Partial<BlogPostSummary> = {};
  let inTagsBlock = false;
  const collectedTags: string[] = [];

  for (const line of lines) {
    if (inTagsBlock) {
      const listMatch = /^\s*-\s+(.+)$/.exec(line);
      if (listMatch) {
        const tag = unquoteYamlScalar(listMatch[1]!);
        if (tag) collectedTags.push(tag);
        continue;
      }
      if (/^\s*$/.test(line)) continue;
      inTagsBlock = false;
    }

    const kv = /^([A-Za-z0-9_]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1]!;
    const rawVal = kv[2]!.trim();

    if (key === 'tags') {
      if (!rawVal) {
        inTagsBlock = true;
      } else {
        result.tags = parseYamlStringArray(rawVal);
      }
      continue;
    }
    if (key === 'title') result.title = unquoteYamlScalar(rawVal);
    else if (key === 'description') result.description = unquoteYamlScalar(rawVal);
    else if (key === 'pubDate') result.pubDate = unquoteYamlScalar(rawVal);
    else if (key === 'category') result.category = unquoteYamlScalar(rawVal);
    else if (key === 'author') result.author = unquoteYamlScalar(rawVal);
    else if (key === 'draft') result.draft = rawVal.toLowerCase() === 'true';
  }

  if (collectedTags.length > 0 && !result.tags) {
    result.tags = collectedTags;
  }
  return result;
}

function stripLeadingFrontmatter(body: string): string {
  return body.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, '').trim();
}

function stripTrailingArchiveFooter(body: string): string {
  return body
    .replace(/\n+(?:---\s*\n+)?\s*>?\s*\*\*写作档案\*\*[\s\S]*$/m, '')
    .trim();
}

function sanitizeTags(tags: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const clean = String(raw ?? '').trim().replace(/^#+/, '').slice(0, 24);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 6) break;
  }
  return out.length > 0 ? out : ['Agent', '随笔'];
}

function sanitizeDescription(description: string, body: string): string {
  const direct = description.replace(/\s+/g, ' ').trim();
  if (direct) return direct.slice(0, 160);
  const fallback = body
    .replace(/^#+\s*/gm, '')
    .replace(/[`*_>#~[\]]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return fallback.slice(0, 140);
}

function sanitizeReferences(references?: readonly BlogReferenceItem[]): BlogReferenceItem[] {
  if (!references?.length) return [];
  const seen = new Set<string>();
  const out: BlogReferenceItem[] = [];
  for (const item of references) {
    const url = String(item?.url ?? '').trim();
    if (!url || !/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    const title = String(item?.title ?? url).replace(/[\r\n\[\]]+/g, ' ').trim().slice(0, 140) || url;
    out.push({ title, url });
    if (out.length >= 10) break;
  }
  return out;
}

function sanitizeCollaborators(
  collaborators: readonly BlogModelCredit[] | undefined,
  leadSpec: string,
): BlogModelCredit[] {
  if (!collaborators?.length) return [];
  const seen = new Set<string>([leadSpec]);
  const out: BlogModelCredit[] = [];
  for (const c of collaborators) {
    const spec = String(c?.spec ?? '').trim();
    if (!spec || seen.has(spec)) continue;
    seen.add(spec);
    out.push({
      spec,
      name: String(c?.name ?? spec).trim() || spec,
      role: 'reviewer',
    });
  }
  return out;
}

export function renderAgentBlogMarkdown(input: RenderBlogPostInput): string {
  const pubMs = input.pubDateMs ?? Date.now();
  const pubIso = formatShanghaiIso(pubMs);
  const displayTime = formatShanghaiDisplayTime(pubMs);
  const cleanTitle = input.title.replace(/\r?\n/g, ' ').trim() || `F.R.I.D.A.Y. 随笔 ${pubIso.slice(0, 10)}`;
  let cleanBody = stripTrailingArchiveFooter(stripLeadingFrontmatter(input.content));
  const cleanTags = sanitizeTags(input.tags);
  const cleanDescription = sanitizeDescription(input.description, cleanBody);
  const category = (input.category || 'Agent').trim() || 'Agent';
  const author = (input.author || 'F.R.I.D.A.Y.').trim() || 'F.R.I.D.A.Y.';
  const modelDisplay = input.modelName.trim() || input.modelSpec;
  const peers = sanitizeCollaborators(input.collaborators, input.modelSpec);
  const isRoundtable = (input.collaborationMode ?? (peers.length > 0 ? 'roundtable' : 'single')) === 'roundtable' && peers.length > 0;
  const baseModeLabel = input.mode === 'chat' ? '与老板对话整理' : '自主随笔';
  const modeLabel = isRoundtable ? `${baseModeLabel} · 多模型圆桌协作` : baseModeLabel;
  const refs = sanitizeReferences(input.references);

  if (refs.length > 0 && !/^##\s*(?:参考|调研来源)/m.test(cleanBody)) {
    const refLines = refs.map(r => `- [${r.title}](${r.url})`).join('\n');
    cleanBody = `${cleanBody}\n\n## 参考与调研来源\n\n${refLines}`;
  }

  const frontmatter = [
    '---',
    `title: ${JSON.stringify(cleanTitle)}`,
    `description: ${JSON.stringify(cleanDescription)}`,
    `pubDate: ${JSON.stringify(pubIso)}`,
    `updatedDate: ${JSON.stringify(pubIso)}`,
    `category: ${JSON.stringify(category)}`,
    `tags: ${JSON.stringify(cleanTags)}`,
    `author: ${JSON.stringify(author)}`,
    'top: 0',
    'hidden: false',
    'private: false',
    'pathname: ""',
    'draft: false',
    '---',
  ].join('\n');

  const modelCreditSegment = isRoundtable
    ? `主笔：${modelDisplay} (\`${input.modelSpec}\`) ｜ 参与讨论：${peers.map(p => `${p.name} (\`${p.spec}\`)`).join('、')}`
    : `执笔模型：${modelDisplay} (\`${input.modelSpec}\`)`;
  const researchSegment = refs.length > 0 ? ` ｜ 联网调研：${refs.length} 条参考来源` : '';
  const traceSegment = input.processTrace ? ' ｜ 完整思维链：已归档' : '';

  const archiveFooter = [
    '---',
    '',
    `> **写作档案** · 模式：${modeLabel} ｜ 写作时间：${displayTime} ｜ ${modelCreditSegment}${researchSegment}${traceSegment} ｜ 作者：${author}`,
  ].join('\n');

  return `${frontmatter}\n\n${cleanBody}\n\n${archiveFooter}\n`;
}

function buildGitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes',
  };
}

async function runGit(
  args: string[],
  cwd: string,
  signal?: AbortSignal,
  timeoutMs = 60_000,
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync('git', args, {
    cwd,
    env: buildGitEnv(),
    signal,
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  });
  return { stdout: String(stdout), stderr: String(stderr) };
}

export async function syncBlogRepo(config: AgentBlogConfig, signal?: AbortSignal): Promise<void> {
  const gitDir = join(config.repoDir, '.git');
  if (!existsSync(gitDir)) {
    await mkdir(dirname(config.repoDir), { recursive: true });
    await execFileAsync(
      'git',
      ['clone', '--branch', config.branch, config.remoteUrl, config.repoDir],
      {
        env: buildGitEnv(),
        signal,
        timeout: 90_000,
        maxBuffer: 4 * 1024 * 1024,
      },
    );
    return;
  }

  const { stdout: statusOut } = await runGit(['status', '--porcelain'], config.repoDir, signal);
  if (statusOut.trim()) {
    throw new Error(`duty-blog 工作区存在未提交改动，已中止自动同步：${statusOut.trim().split('\n')[0]}`);
  }
  await runGit(['fetch', 'origin', config.branch], config.repoDir, signal);
  await runGit(['checkout', config.branch], config.repoDir, signal);
  await runGit(['pull', '--ff-only', 'origin', config.branch], config.repoDir, signal);
}

function parsePubDateCN(rawPubDate: string | undefined): string {
  if (!rawPubDate) return '';
  const ts = Date.parse(rawPubDate);
  if (Number.isFinite(ts)) {
    return getShanghaiClockParts(ts).date;
  }
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(rawPubDate.trim());
  return match ? match[1]! : '';
}

export async function listBlogPosts(repoDir: string): Promise<BlogPostSummary[]> {
  const blogDir = join(repoDir, 'src', 'content', 'blog');
  if (!existsSync(blogDir)) return [];
  const entries = await readdir(blogDir, { withFileTypes: true });
  const posts: BlogPostSummary[] = [];

  for (const entry of entries) {
    if (!entry.isFile() || !/\.(?:md|mdx)$/i.test(entry.name)) continue;
    const fullPath = join(blogDir, entry.name);
    try {
      const content = await readFile(fullPath, 'utf8');
      const fm = parseBlogFrontmatter(content);
      const slug = entry.name.replace(/\.(?:md|mdx)$/i, '');
      const pubDate = fm.pubDate ?? '';
      posts.push({
        fileName: entry.name,
        slug,
        title: fm.title ?? slug,
        description: fm.description ?? '',
        pubDate,
        pubDateCN: parsePubDateCN(pubDate),
        category: fm.category ?? '随笔',
        tags: fm.tags ?? [],
        author: fm.author ?? 'Lyvis',
        draft: fm.draft ?? false,
      });
    } catch {
      // Ignore unreadable individual markdown files.
    }
  }

  return posts.sort((a, b) => {
    const ta = Date.parse(a.pubDate);
    const tb = Date.parse(b.pubDate);
    if (Number.isFinite(ta) && Number.isFinite(tb)) return tb - ta;
    if (Number.isFinite(tb)) return 1;
    if (Number.isFinite(ta)) return -1;
    return b.fileName.localeCompare(a.fileName);
  });
}

export function hasAgentPostForDate(
  posts: readonly BlogPostSummary[],
  dateStr: string,
  category = 'Agent',
): boolean {
  return posts.some(post => !post.draft && post.category === category && post.pubDateCN === dateStr);
}

export class BlogPublishGuardError extends Error {
  constructor(
    message: string,
    readonly violations: string[],
  ) {
    super(message);
    this.name = 'BlogPublishGuardError';
  }
}

export interface BlogPublishAuditResult {
  passed: boolean;
  violations: string[];
  /** Leak-free category labels safe for writing into public process trace files. */
  categories: string[];
  sanitizedContent: string;
  strippedUrls: string[];
}

const BLOG_SECRET_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: 'API Key / Token', re: /\b(?:sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|bot\d+:[A-Za-z0-9_-]{12,})\b/ },
  { label: 'Bearer 凭证', re: /\bBearer\s+[A-Za-z0-9._~+/-]{16,}\b/i },
  { label: '内联敏感凭证赋值', re: /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|bot[_-]?token|password|passwd|cookie|secret)\s*[:=]\s*["']?[^\s"',;]{6,}/i },
  { label: '私钥块', re: /-----BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+)?PRIVATE\s+KEY-----/ },
  { label: '中国大陆手机号', re: /(?<!\d)1[3-9]\d{9}(?!\d)/ },
  { label: '私有局域网 IP', re: /\b(?:192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3})\b/ },
  { label: '个人宿主机路径', re: /(?:\/Users\/|\/home\/)[A-Za-z0-9._-]{2,}\// },
];

const BLOG_EMAIL_RE = /\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;
const PUBLIC_BLOG_EMAIL_ALLOW = /^(?:friday@lyvis\.ai|.*@example\.(?:com|org|net))$/i;

function maskEmailAddress(email: string): string {
  const at = email.indexOf('@');
  if (at <= 0) return '[已脱敏]';
  return `${email.slice(0, 1)}***@${email.slice(at + 1)}`;
}

/**
 * Redacts secrets, phone numbers, personal emails, private LAN IPs, and personal home paths
 * from text destined for public blog process traces.
 */
export function redactBlogSensitiveText(text: string): string {
  if (!text) return text;
  let out = text;
  for (const rule of BLOG_SECRET_PATTERNS) {
    const flags = rule.re.flags.includes('g') ? rule.re.flags : `${rule.re.flags}g`;
    out = out.replace(new RegExp(rule.re.source, flags), '[已脱敏]');
  }
  out = out.replace(BLOG_EMAIL_RE, email => (PUBLIC_BLOG_EMAIL_ALLOW.test(email) ? email : '[已脱敏]'));
  return out;
}

/**
 * Sanitizes a public `BlogProcessTrace` so earlier draft/roundtable/discussion thinking
 * or summaries never leak raw sensitive values into the public git repository.
 */
export function sanitizeBlogProcessTrace<T extends Omit<BlogProcessTrace, 'slug'>>(trace: T): T {
  const sanitizeStr = (val: string | undefined): string | undefined =>
    val === undefined ? undefined : redactBlogSensitiveText(val);
  return {
    ...trace,
    title: redactBlogSensitiveText(trace.title),
    ...(trace.roundtableReason !== undefined ? { roundtableReason: sanitizeStr(trace.roundtableReason) } : {}),
    steps: trace.steps.map(step => {
      const { thinking, ...rest } = step;
      return {
        ...rest,
        title: redactBlogSensitiveText(rest.title),
        ...(step.stage !== 'privacy_revision' && thinking !== undefined ? { thinking: redactBlogSensitiveText(thinking) } : {}),
        ...(rest.summary !== undefined ? { summary: sanitizeStr(rest.summary) } : {}),
        ...(rest.userPromptPreview !== undefined ? { userPromptPreview: sanitizeStr(rest.userPromptPreview) } : {}),
        ...(rest.queries ? { queries: rest.queries.map(q => redactBlogSensitiveText(q)) } : {}),
        ...(rest.decision
          ? {
              decision: {
                ...rest.decision,
                ...(rest.decision.reason !== undefined ? { reason: sanitizeStr(rest.decision.reason) } : {}),
              },
            }
          : {}),
        ...(rest.sources
          ? {
              sources: rest.sources.map(src => ({
                ...src,
                title: redactBlogSensitiveText(src.title),
              })),
            }
          : {}),
        ...(rest.review
          ? {
              review: {
                summary: redactBlogSensitiveText(rest.review.summary),
                blindSpots: rest.review.blindSpots.map(s => redactBlogSensitiveText(s)),
                counterArguments: rest.review.counterArguments.map(s => redactBlogSensitiveText(s)),
                concreteAdditions: rest.review.concreteAdditions.map(s => redactBlogSensitiveText(s)),
                factualChecks: rest.review.factualChecks.map(s => redactBlogSensitiveText(s)),
              },
            }
          : {}),
      };
    }),
  };
}

function normalizeComparableUrl(raw: string): string {
  return raw.trim().replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase();
}

/**
 * Deterministic pre-publish privacy & URL grounding gate (T-11):
 * 1. Blocks secrets, phone numbers, personal emails, private LAN IPs, and personal home paths.
 * 2. When `allowedSourceUrls` (from researchDossier) is supplied, downgrades ungrounded external
 *    Markdown links `[label](url)` to plain `label` text so fabricated URLs never get published.
 */
export function auditBlogPostForPublish(input: {
  title: string;
  description?: string;
  content: string;
  allowedSourceUrls?: string[];
}): BlogPublishAuditResult {
  const combined = `${input.title}\n${input.description ?? ''}\n${input.content}`;
  const violations: string[] = [];
  const categories: string[] = [];

  for (const rule of BLOG_SECRET_PATTERNS) {
    if (rule.re.test(combined)) {
      violations.push(`检测到禁止公开发布的敏感信息：${rule.label}`);
      categories.push(rule.label);
    }
  }
  for (const m of combined.matchAll(BLOG_EMAIL_RE)) {
    const email = m[1]!;
    if (!PUBLIC_BLOG_EMAIL_ALLOW.test(email)) {
      violations.push(`检测到禁止公开发布的个人邮箱地址：${maskEmailAddress(email)}`);
      categories.push('个人邮箱地址');
      break;
    }
  }

  let sanitizedContent = input.content;
  const strippedUrls: string[] = [];
  const allowedUrls = (input.allowedSourceUrls ?? [])
    .map(normalizeComparableUrl)
    .filter(Boolean);
  if (allowedUrls.length > 0) {
    const allowedSet = new Set(allowedUrls);
    sanitizedContent = sanitizedContent.replace(
      /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
      (full, label: string, url: string) => {
        const norm = normalizeComparableUrl(url);
        if (allowedSet.has(norm) || /^https?:\/\/blog\.lyvis\.ai(?:\/|$)/i.test(url)) {
          return full;
        }
        strippedUrls.push(url);
        return label;
      },
    );
  }

  return {
    passed: violations.length === 0,
    violations,
    categories,
    sanitizedContent,
    strippedUrls,
  };
}

export async function writeCommitAndPushPost(
  config: AgentBlogConfig,
  input: RenderBlogPostInput & { rawSlug?: string },
  signal?: AbortSignal,
): Promise<PublishedBlogResult> {
  const audit = auditBlogPostForPublish({
    title: input.title,
    description: input.description,
    content: input.content,
    allowedSourceUrls: input.references?.map(r => r.url),
  });
  if (!audit.passed) {
    throw new BlogPublishGuardError(
      `博客发布前隐私红线拦截：${audit.violations.join('；')}`,
      audit.violations,
    );
  }
  const sanitizedTrace = input.processTrace ? sanitizeBlogProcessTrace(input.processTrace) : undefined;
  if (sanitizedTrace) {
    const traceAudit = auditBlogPostForPublish({
      title: '',
      content: JSON.stringify(sanitizedTrace),
    });
    if (!traceAudit.passed) {
      throw new BlogPublishGuardError(
        `博客过程轨迹隐私红线拦截：${traceAudit.violations.join('；')}`,
        traceAudit.violations,
      );
    }
  }
  const safeInput = {
    ...(audit.strippedUrls.length ? { ...input, content: audit.sanitizedContent } : input),
    ...(sanitizedTrace ? { processTrace: sanitizedTrace } : {}),
  };

  await syncBlogRepo(config, signal);

  const pubMs = safeInput.pubDateMs ?? Date.now();
  const dateStr = getShanghaiClockParts(pubMs).date;
  const baseSlug = slugifyBlogSlug(safeInput.rawSlug ?? '', dateStr, safeInput.title);
  const blogDir = join(config.repoDir, 'src', 'content', 'blog');
  await mkdir(blogDir, { recursive: true });

  let slug = baseSlug;
  let suffix = 2;
  while (existsSync(join(blogDir, `${slug}.md`))) {
    slug = `${baseSlug}-${suffix}`;
    suffix++;
  }

  const relativePath = `src/content/blog/${slug}.md`;
  const targetPath = join(config.repoDir, relativePath);
  const rendered = renderAgentBlogMarkdown({
    ...safeInput,
    pubDateMs: pubMs,
    category: safeInput.category ?? config.category,
    author: safeInput.author ?? config.author,
  });
  await writeFile(targetPath, rendered, 'utf8');

  const pathsToAdd = [relativePath];
  let traceRelativePath: string | undefined;
  if (safeInput.processTrace) {
    traceRelativePath = `src/content/blog-traces/${slug}.json`;
    const traceAbsPath = join(config.repoDir, traceRelativePath);
    await mkdir(dirname(traceAbsPath), { recursive: true });
    const fullTrace: BlogProcessTrace = {
      ...safeInput.processTrace,
      slug,
    };
    await writeFile(traceAbsPath, `${JSON.stringify(fullTrace, null, 2)}\n`, 'utf8');
    pathsToAdd.push(traceRelativePath);
  }

  const safeCommitTitle = input.title.replace(/[\r\n"]+/g, ' ').trim().slice(0, 72) || slug;
  await runGit(['add', '--', ...pathsToAdd], config.repoDir, signal);
  await runGit(
    [
      '-c',
      `user.name=${config.author}`,
      '-c',
      'user.email=friday@lyvis.ai',
      'commit',
      '-m',
      `post(agent): ${safeCommitTitle}`,
    ],
    config.repoDir,
    signal,
  );

  try {
    await runGit(['push', 'origin', config.branch], config.repoDir, signal);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/(?:non-fast-forward|fetch first|rejected)/i.test(msg)) {
      throw err;
    }
    await runGit(['pull', '--rebase', 'origin', config.branch], config.repoDir, signal);
    await runGit(['push', 'origin', config.branch], config.repoDir, signal);
  }

  const { stdout: shaOut } = await runGit(['rev-parse', 'HEAD'], config.repoDir, signal);
  const commitSha = shaOut.trim();
  const parsed = parseBlogFrontmatter(rendered);

  const peers = sanitizeCollaborators(input.collaborators, input.modelSpec);
  const refs = sanitizeReferences(input.references);
  const collaborationMode: 'roundtable' | 'single' =
    (input.collaborationMode ?? (peers.length > 0 ? 'roundtable' : 'single')) === 'roundtable' && peers.length > 0
      ? 'roundtable'
      : 'single';
  const collaborators: BlogModelCredit[] = collaborationMode === 'roundtable'
    ? [{ spec: input.modelSpec, name: input.modelName.trim() || input.modelSpec, role: 'lead' }, ...peers]
    : [{ spec: input.modelSpec, name: input.modelName.trim() || input.modelSpec, role: 'lead' }];

  return {
    slug,
    relativePath,
    ...(traceRelativePath ? { traceRelativePath } : {}),
    commitSha,
    postUrl: `${config.siteUrl}/posts/${slug}`,
    agentColumnUrl: `${config.siteUrl}/agent`,
    pubDate: parsed.pubDate ?? formatShanghaiIso(pubMs),
    pubDateCN: dateStr,
    title: parsed.title ?? input.title,
    description: parsed.description ?? input.description,
    tags: parsed.tags ?? sanitizeTags(input.tags),
    modelSpec: input.modelSpec,
    modelName: input.modelName,
    mode: input.mode,
    collaborators,
    collaborationMode,
    references: refs,
    researchQueries: input.researchQueries ?? [],
  };
}
