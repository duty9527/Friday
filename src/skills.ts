import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadSkillsFromDir,
  type LoadSkillsResult,
  type Skill,
} from '@earendil-works/pi-coding-agent';
import type { SkillReadView, SkillStatusView } from './view.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BUILTIN_SKILLS_DIR = resolve(REPO_ROOT, 'skills');
const MAX_SKILL_FILE_BYTES = 32 * 1024;
const MAX_ROUTER_SKILL_DESC_CHARS = 180;
const MAX_ROUTER_SKILLS_PROMPT_CHARS = 1_600;

/** Household-safe skills exposed to family members on shared voice channels. */
export const MEMBER_ALLOWED_SKILLS: ReadonlySet<string> = new Set(['tv-control', 'miot-home']);

export interface SkillDiscoveryOptions {
  allowedSkills?: ReadonlySet<string>;
  includeBuiltin?: boolean;
  builtinDir?: string;
}

export interface ReadSkillFileResult {
  name: string;
  description: string;
  filePath: string;
  baseDir: string;
  relativePath: string;
  content: string;
  truncated: boolean;
}

export function resolveBuiltinSkillsDir(): string {
  return BUILTIN_SKILLS_DIR;
}

export function resolveUserSkillsDir(home: string): string {
  return join(resolve(home), 'skills');
}

/**
 * Discovers Agent Skills (`<name>/SKILL.md`) from `<home>/skills/` (user, higher precedence)
 * and `<repoRoot>/skills/` (built-in). Uses `@earendil-works/pi-coding-agent`'s `loadSkillsFromDir`.
 */
export function discoverSkills(home: string, options?: SkillDiscoveryOptions): LoadSkillsResult {
  const skillMap = new Map<string, Skill>();
  const diagnostics: LoadSkillsResult['diagnostics'] = [];
  const allowed = options?.allowedSkills;

  const mergeDir = (dir: string, source: string) => {
    if (!existsSync(dir)) return;
    const loaded = loadSkillsFromDir({ dir, source });
    diagnostics.push(...loaded.diagnostics);
    for (const skill of loaded.skills) {
      if (allowed && !allowed.has(skill.name)) continue;
      if (!skillMap.has(skill.name)) {
        skillMap.set(skill.name, skill);
      }
    }
  };

  mergeDir(resolveUserSkillsDir(home), 'user');
  if (options?.includeBuiltin !== false) {
    mergeDir(options?.builtinDir ?? BUILTIN_SKILLS_DIR, 'builtin');
  }

  return {
    skills: [...skillMap.values()].sort((a, b) => a.name.localeCompare(b.name)),
    diagnostics,
  };
}

function compactSkillText(raw: string, maxChars: number): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/**
 * Builds a concise skills summary for Router's system prompt (bounded for prompt-diet compliance).
 * Router reads full instructions on demand via the sandboxed `read_skill` tool.
 */
export function buildRouterSkillsPrompt(home: string, options?: SkillDiscoveryOptions): string {
  const { skills } = discoverSkills(home, options);
  const visible = skills.filter(skill => !skill.disableModelInvocation);
  if (visible.length === 0) return '';

  const entries = visible.map(
    skill => `${skill.name}: ${compactSkillText(skill.description, MAX_ROUTER_SKILL_DESC_CHARS)}`,
  );
  const prefix = 'SKILLS (when a request matches a skill below, call read_skill({name}) first to follow its SOP): ';
  const kept: string[] = [];
  for (const entry of entries) {
    const candidate = `${prefix}${[...kept, entry].join(' | ')}`;
    if (candidate.length > MAX_ROUTER_SKILLS_PROMPT_CHARS && kept.length > 0) {
      const remaining = entries.length - kept.length;
      return `${prefix}${kept.join(' | ')} | (+${remaining} more via read_skill)`;
    }
    kept.push(entry);
  }
  return `${prefix}${kept.join(' | ')}`;
}

/**
 * Safely reads `SKILL.md` (or a supporting relative file inside the skill directory) for a discovered skill.
 * Enforces strict directory containment via realpath to prevent path traversal or symlink escape.
 */
export function readSkillFile(
  home: string,
  name: string,
  relativePath?: string,
  options?: SkillDiscoveryOptions,
): ReadSkillFileResult {
  const cleanName = name.trim();
  if (!cleanName) {
    throw new Error('Skill name is required');
  }
  const { skills } = discoverSkills(home, options);
  const skill = skills.find(item => item.name === cleanName);
  if (!skill) {
    const available = skills.map(item => item.name);
    throw new Error(
      available.length
        ? `Unknown skill "${cleanName}". Available skills: ${available.join(', ')}`
        : `Unknown skill "${cleanName}". No skills are currently available.`,
    );
  }

  const cleanRel = relativePath?.trim() || 'SKILL.md';
  if (cleanRel.includes('\0') || isAbsolute(cleanRel)) {
    throw new Error('Skill path must be a relative path inside the skill directory');
  }

  const realBaseDir = realpathSync(skill.baseDir);
  const candidatePath = resolve(realBaseDir, cleanRel);
  const relFromBase = relative(realBaseDir, candidatePath);
  if (relFromBase.startsWith('..') || isAbsolute(relFromBase)) {
    throw new Error('Skill path escapes the skill directory');
  }
  if (!existsSync(candidatePath)) {
    throw new Error(`Skill file not found: ${cleanRel}`);
  }
  const realTarget = realpathSync(candidatePath);
  const realRel = relative(realBaseDir, realTarget);
  if (realRel.startsWith('..') || isAbsolute(realRel) || realTarget !== realBaseDir && !realTarget.startsWith(`${realBaseDir}${sep}`)) {
    throw new Error('Skill file symlink escapes the skill directory');
  }
  const st = lstatSync(realTarget);
  if (!st.isFile()) {
    throw new Error(`Skill path is not a regular file: ${cleanRel}`);
  }

  const rawBuffer = readFileSync(realTarget);
  const truncated = rawBuffer.byteLength > MAX_SKILL_FILE_BYTES;
  const content = truncated
    ? `${rawBuffer.subarray(0, MAX_SKILL_FILE_BYTES).toString('utf8')}\n\n[truncated at ${MAX_SKILL_FILE_BYTES} bytes]`
    : rawBuffer.toString('utf8');

  return {
    name: skill.name,
    description: skill.description,
    filePath: realTarget,
    baseDir: realBaseDir,
    relativePath: cleanRel,
    content,
    truncated,
  };
}

function redactHostPath(message: string, home: string): string {
  const resolvedHome = resolve(home);
  return message
    .split(resolvedHome).join('<home>')
    .split(REPO_ROOT).join('<repo>');
}

/**
 * Builds a redacted, UI-safe status list of discovered Agent Skills (never exposes host paths).
 */
export function buildSkillsStatusView(
  home: string,
  options?: SkillDiscoveryOptions,
): { skills: SkillStatusView[]; diagnostics: Array<{ type: string; message: string }> } {
  const { skills, diagnostics } = discoverSkills(home, options);
  return {
    skills: skills.map(skill => {
      let contentBytes = 0;
      try {
        contentBytes = statSync(skill.filePath).size;
      } catch {
        contentBytes = 0;
      }
      const source: 'builtin' | 'user' = skill.sourceInfo.scope === 'user' ? 'user' : 'builtin';
      return {
        name: skill.name,
        description: skill.description,
        source,
        memberAllowed: MEMBER_ALLOWED_SKILLS.has(skill.name),
        disableModelInvocation: skill.disableModelInvocation,
        contentBytes,
      };
    }),
    diagnostics: diagnostics.map(d => ({
      type: d.type,
      message: redactHostPath(d.message, home),
    })),
  };
}

/**
 * Reads a skill document for Web UI presentation, omitting host filesystem paths.
 */
export function readSkillView(
  home: string,
  name: string,
  relativePath?: string,
  options?: SkillDiscoveryOptions,
): SkillReadView {
  const file = readSkillFile(home, name, relativePath, options);
  return {
    name: file.name,
    description: file.description,
    relativePath: file.relativePath,
    truncated: file.truncated,
    content: file.content,
  };
}
