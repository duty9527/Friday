import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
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
import type { McpServerProbeView, McpServerStatusView } from './view.js';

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

function redactMcpText(raw: string, home: string): string {
  return raw
    .split(resolve(home)).join('<home>')
    .split(REPO_ROOT).join('<repo>');
}

function buildSafeTargetHint(entry: McpServerEntry): string {
  if ('url' in entry.config) {
    try {
      const parsed = new URL(entry.config.url);
      return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
    } catch {
      return 'http (invalid url)';
    }
  }
  if (entry.scope === 'extension' && entry.name === 'tv') {
    return 'builtin: tv-server.mjs';
  }
  return `stdio: ${basename(entry.config.command)}`;
}

async function probeStdioMcpServer(
  entry: McpServerEntry,
  home: string,
  timeoutMs = 3_500,
): Promise<McpServerProbeView> {
  if ('url' in entry.config) {
    return { ok: false, latencyMs: 0, error: 'HTTP MCP probe not supported in quick check' };
  }
  const stdioConfig = entry.config;
  const startedAt = Date.now();
  return new Promise<McpServerProbeView>(resolveProbe => {
    let settled = false;
    let stderrText = '';
    const finish = (result: McpServerProbeView) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      resolveProbe(result);
    };

    const child = spawn(stdioConfig.command, stdioConfig.args ?? [], {
      cwd: stdioConfig.cwd ?? process.cwd(),
      env: { ...process.env, ...(stdioConfig.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const timer = setTimeout(() => {
      finish({ ok: false, latencyMs: Date.now() - startedAt, error: `Probe timed out (${timeoutMs}ms)` });
    }, timeoutMs);

    child.on('error', err => {
      finish({ ok: false, latencyMs: Date.now() - startedAt, error: redactMcpText(err.message, home) });
    });
    child.stderr?.on('data', chunk => {
      if (stderrText.length < 512) stderrText += String(chunk);
    });
    child.on('close', code => {
      if (!settled) {
        const msg = stderrText.trim() || `Exited with code ${code ?? 'unknown'}`;
        finish({ ok: false, latencyMs: Date.now() - startedAt, error: redactMcpText(msg.slice(0, 200), home) });
      }
    });

    const rl = createInterface({ input: child.stdout });
    rl.on('line', line => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: { id?: unknown; result?: { tools?: Array<{ name?: unknown }> }; error?: { message?: unknown } };
      try {
        parsed = JSON.parse(trimmed) as typeof parsed;
      } catch {
        return;
      }
      if (parsed.id === 1 && parsed.error) {
        finish({ ok: false, latencyMs: Date.now() - startedAt, error: String(parsed.error.message ?? 'initialize failed') });
        return;
      }
      if (parsed.id === 2) {
        if (parsed.error) {
          finish({ ok: false, latencyMs: Date.now() - startedAt, error: String(parsed.error.message ?? 'tools/list failed') });
          return;
        }
        const tools = Array.isArray(parsed.result?.tools)
          ? parsed.result.tools.map(t => (typeof t?.name === 'string' ? t.name : '')).filter(Boolean)
          : [];
        finish({
          ok: true,
          latencyMs: Date.now() - startedAt,
          toolCount: tools.length,
          tools,
        });
      }
    });

    try {
      child.stdin.write(`${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'friday-probe', version: '1.0' } },
      })}\n`);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
      child.stdin.end();
    } catch (err) {
      finish({ ok: false, latencyMs: Date.now() - startedAt, error: redactMcpText(err instanceof Error ? err.message : String(err), home) });
    }
  });
}

/**
 * Builds a redacted, UI-safe status overview of configured MCP servers (never exposes env/headers/tokens/paths).
 * When `probe: true`, runs a quick read-only JSON-RPC initialize + tools/list check on enabled stdio servers.
 */
export async function buildMcpStatusView(
  home: string,
  options?: FridayMcpOptions & { probe?: boolean },
): Promise<{
  servers: McpServerStatusView[];
  errors: string[];
  autoEnableCodemode: boolean;
  configExists: boolean;
}> {
  const resolvedHome = resolve(home);
  const loaded = loadFridayMcpConfig(resolvedHome, options);
  const servers: McpServerStatusView[] = await Promise.all(
    loaded.servers.map(async entry => {
      const enabled = entry.config.enabled !== false;
      const transport: 'stdio' | 'http' = 'url' in entry.config ? 'http' : 'stdio';
      const exposure = entry.config.exposure ?? 'direct';
      const scope: 'builtin' | 'user' = entry.scope === 'extension' ? 'builtin' : 'user';
      const probe = options?.probe && enabled && exposure !== 'hidden' && transport === 'stdio'
        ? await probeStdioMcpServer(entry, resolvedHome)
        : undefined;
      return {
        name: entry.name,
        enabled,
        transport,
        exposure,
        scope,
        memberAllowed: MEMBER_ALLOWED_MCP_SERVERS.has(entry.name),
        toolPrefix: mcpServerToolPrefix(entry.name),
        ...(entry.config.description ? { description: entry.config.description } : {}),
        targetHint: buildSafeTargetHint(entry),
        ...(probe ? { probe } : {}),
      };
    }),
  );
  return {
    servers,
    errors: loaded.errors.map(err => redactMcpText(err, resolvedHome)),
    autoEnableCodemode: Boolean(loaded.autoEnableCodemode),
    configExists: existsSync(resolveMcpConfigPath(resolvedHome)),
  };
}
