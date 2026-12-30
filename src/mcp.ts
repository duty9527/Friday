import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createMcpExtension,
  createToolSearchExtension,
  type ExtensionFactory,
  type LoadedMcpConfig,
  type McpExposure,
  type McpServerConfig,
  type McpServerEntry,
} from '@earendil-works/pi-coding-agent';
import { resolveEnv } from './paths.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BUILTIN_MCP_DIR = resolve(REPO_ROOT, 'mcp');
const VALID_EXPOSURES = new Set<McpExposure>(['direct', 'deferred', 'codemode', 'hidden']);
const VALID_SERVER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** Household-safe MCP servers exposed to family members on shared voice channels. */
export const MEMBER_ALLOWED_MCP_SERVERS: ReadonlySet<string> = new Set(['tv']);

export interface FridayMcpOptions {
  allowedServers?: ReadonlySet<string>;
  startupWaitMs?: number;
  includeBuiltin?: boolean;
  builtinDir?: string;
}

export interface FridayMcpSessionBundle {
  config: LoadedMcpConfig;
  extensionFactories: ExtensionFactory[];
  serverNames: string[];
  allowedToolPatterns: string[];
  usesToolSearch: boolean;
}

export function resolveBuiltinMcpDir(): string {
  return BUILTIN_MCP_DIR;
}

export function resolveMcpConfigPath(home: string): string {
  return join(resolve(home), 'mcp.json');
}

export function resolveMcpServerDataDir(home: string, serverName: string): string {
  return join(resolve(home), 'mcp', serverName);
}

/** Sanitizes an MCP server name to match `@earendil-works/pi-mcp`'s `mcp__<server>__<tool>` prefix. */
export function mcpServerToolPrefix(serverName: string): string {
  return `mcp__${serverName}__`.replace(/[^A-Za-z0-9_]/g, '_');
}

/** Returns true when the built-in TV MCP server has local config or env pointing at a TV host. */
export function isBuiltinTvMcpConfigured(home: string): boolean {
  if (resolveEnv('FRIDAY_TV_HOST')) return true;
  const configPath = join(resolveMcpServerDataDir(home, 'tv'), 'config.json');
  return existsSync(configPath);
}

function normalizeExposure(raw: unknown, fallback: McpExposure = 'direct'): McpExposure {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim().toLowerCase() as McpExposure;
  return VALID_EXPOSURES.has(trimmed) ? trimmed : fallback;
}

function normalizeToolExposure(raw: unknown): Record<string, McpExposure> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, McpExposure> = {};
  for (const [tool, value] of Object.entries(raw as Record<string, unknown>)) {
    const cleanTool = tool.trim();
    if (!cleanTool) continue;
    out[cleanTool] = normalizeExposure(value, 'direct');
  }
  return Object.keys(out).length ? out : undefined;
}

function parseUserServerEntry(name: string, raw: unknown, sourcePath: string): {
  entry?: McpServerEntry;
  override?: { enabled?: boolean; exposure?: McpExposure; toolExposure?: Record<string, McpExposure> };
  error?: string;
} {
  if (!VALID_SERVER_NAME_RE.test(name)) {
    return { error: `Invalid MCP server name "${name}" in ${sourcePath}` };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: `MCP server "${name}" must be an object in ${sourcePath}` };
  }
  const rec = raw as Record<string, unknown>;
  const enabled = rec.enabled === undefined ? true : Boolean(rec.enabled);
  const exposure = normalizeExposure(rec.exposure, 'direct');
  const toolExposure = normalizeToolExposure(rec.toolExposure);
  const description = typeof rec.description === 'string' && rec.description.trim()
    ? rec.description.trim()
    : undefined;

  const hasCommand = typeof rec.command === 'string' && rec.command.trim().length > 0;
  const hasUrl = typeof rec.url === 'string' && rec.url.trim().length > 0;
  if (!hasCommand && !hasUrl) {
    // Allow override-only entries for built-in servers (e.g. { "tv": { "enabled": false } }).
    return {
      override: {
        ...(rec.enabled !== undefined ? { enabled } : {}),
        ...(rec.exposure !== undefined ? { exposure } : {}),
        ...(toolExposure ? { toolExposure } : {}),
      },
    };
  }

  let config: McpServerConfig;
  if (hasCommand) {
    const args = Array.isArray(rec.args)
      ? rec.args.filter((item): item is string => typeof item === 'string')
      : undefined;
    const env = rec.env && typeof rec.env === 'object' && !Array.isArray(rec.env)
      ? Object.fromEntries(
          Object.entries(rec.env as Record<string, unknown>)
            .filter(([, value]) => typeof value === 'string')
            .map(([k, v]) => [k, v as string]),
        )
      : undefined;
    const cwd = typeof rec.cwd === 'string' && rec.cwd.trim() ? rec.cwd.trim() : undefined;
    config = {
      command: (rec.command as string).trim(),
      ...(args ? { args } : {}),
      ...(env ? { env } : {}),
      ...(cwd ? { cwd } : {}),
      enabled,
      exposure,
      ...(toolExposure ? { toolExposure } : {}),
      ...(description ? { description } : {}),
    };
  } else {
    const url = (rec.url as string).trim();
    const headers = rec.headers && typeof rec.headers === 'object' && !Array.isArray(rec.headers)
      ? Object.fromEntries(
          Object.entries(rec.headers as Record<string, unknown>)
            .filter(([, value]) => typeof value === 'string')
            .map(([k, v]) => [k, v as string]),
        )
      : undefined;
    config = {
      url,
      ...(headers ? { headers } : {}),
      enabled,
      exposure,
      ...(toolExposure ? { toolExposure } : {}),
      ...(description ? { description } : {}),
    };
  }

  return {
    entry: {
      name,
      config,
      source: sourcePath,
      scope: 'global',
    },
  };
}

/**
 * Loads Friday's MCP server configuration from `<home>/mcp.json` merged with configured built-in MCP servers
 * (such as the local TV MCP server when `<home>/mcp/tv/config.json` or `FRIDAY_TV_HOST` is present).
 */
export function loadFridayMcpConfig(home: string, options?: FridayMcpOptions): LoadedMcpConfig {
  const resolvedHome = resolve(home);
  const configPath = resolveMcpConfigPath(resolvedHome);
  const errors: string[] = [];
  const entries = new Map<string, McpServerEntry>();
  const overrides = new Map<string, { enabled?: boolean; exposure?: McpExposure; toolExposure?: Record<string, McpExposure> }>();
  let autoEnableCodemode = false;

  if (existsSync(configPath)) {
    try {
      const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
      if (typeof parsed.autoEnableCodemode === 'boolean') {
        autoEnableCodemode = parsed.autoEnableCodemode;
      }
      const rawServers = parsed.mcpServers;
      if (rawServers !== undefined && (!rawServers || typeof rawServers !== 'object' || Array.isArray(rawServers))) {
        errors.push(`mcpServers in ${configPath} must be an object`);
      } else if (rawServers) {
        for (const [name, raw] of Object.entries(rawServers as Record<string, unknown>)) {
          const result = parseUserServerEntry(name, raw, configPath);
          if (result.error) {
            errors.push(result.error);
          } else if (result.entry) {
            entries.set(name, result.entry);
          } else if (result.override) {
            overrides.set(name, result.override);
          }
        }
      }
    } catch (error) {
      errors.push(`Failed to read ${configPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // Register built-in TV MCP server when configured and not explicitly replaced in mcp.json.
  if (options?.includeBuiltin !== false && !entries.has('tv') && isBuiltinTvMcpConfigured(resolvedHome)) {
    const builtinDir = options?.builtinDir ?? BUILTIN_MCP_DIR;
    const tvServerScript = join(builtinDir, 'tv-server.mjs');
    if (existsSync(tvServerScript)) {
      const ov = overrides.get('tv');
      entries.set('tv', {
        name: 'tv',
        config: {
          command: process.execPath,
          args: [tvServerScript, '--home', resolvedHome],
          enabled: ov?.enabled ?? true,
          exposure: ov?.exposure ?? 'direct',
          ...(ov?.toolExposure ? { toolExposure: ov.toolExposure } : {}),
          description: 'Living room smart TV control via local :8989 HTTP agent with LX06 IR power fallback',
        },
        source: tvServerScript,
        scope: 'extension',
      });
    }
  }

  const allowed = options?.allowedServers;
  const servers = [...entries.values()]
    .filter(entry => !allowed || allowed.has(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name));

  return {
    servers,
    autoEnableCodemode,
    errors,
  };
}

export function listEnabledMcpServerNames(home: string, options?: FridayMcpOptions): string[] {
  const loaded = loadFridayMcpConfig(home, options);
  return loaded.servers
    .filter(entry => entry.config.enabled !== false && entry.config.exposure !== 'hidden')
    .map(entry => entry.name);
}

/**
 * Builds the SDK extension bundle (`createMcpExtension` + optional `createToolSearchExtension`)
 * and strict allowlist patterns for a Friday agent session. Returns undefined when no MCP servers are active.
 */
export function createFridayMcpSessionBundle(
  home: string,
  options?: FridayMcpOptions,
): FridayMcpSessionBundle | undefined {
  const resolvedHome = resolve(home);
  const loaded = loadFridayMcpConfig(resolvedHome, options);
  const enabledServers = loaded.servers.filter(
    entry => entry.config.enabled !== false && entry.config.exposure !== 'hidden',
  );
  if (enabledServers.length === 0) {
    return undefined;
  }

  const usesToolSearch = enabledServers.some(entry => {
    if (entry.config.exposure === 'deferred') return true;
    return Object.values(entry.config.toolExposure ?? {}).includes('deferred');
  });

  const mcpFactory = createMcpExtension({
    loadConfig: () => loaded,
    logPath: join(resolvedHome, 'mcp.log'),
    startupWaitMs: options?.startupWaitMs ?? 8_000,
  });

  const extensionFactories: ExtensionFactory[] = [mcpFactory];
  if (usesToolSearch) {
    extensionFactories.push(createToolSearchExtension());
  }

  const serverNames = enabledServers.map(entry => entry.name);
  const allowedToolPatterns = [
    ...serverNames.map(name => `${mcpServerToolPrefix(name)}*`),
    ...(usesToolSearch ? ['tool_search'] : []),
  ];

  return {
    config: loaded,
    extensionFactories,
    serverNames,
    allowedToolPatterns,
    usesToolSearch,
  };
}
