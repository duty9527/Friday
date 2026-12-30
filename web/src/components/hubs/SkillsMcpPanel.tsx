import type {
  McpServerStatusView,
  SkillReadView,
  SkillsMcpStatusView,
  SkillStatusView,
} from '@friday/view.js';
import { errorText } from '@friday/web/shared/format.js';
import {
  AlertTriangleIcon,
  BookOpenIcon,
  CheckCircle2Icon,
  CpuIcon,
  EyeIcon,
  RadioIcon,
  RefreshCwIcon,
  XCircleIcon,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import {
  FullContentDialog,
  type FullContentPayload,
} from '@/components/shared/FullContentViewer';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Spinner } from '@/components/ui/spinner';
import { Tabs, TabsList, TabsPanel, TabsTab } from '@/components/ui/tabs';
import { useFriday } from '@/lib/friday-store';

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function exposureLabel(exposure: McpServerStatusView['exposure']): string {
  switch (exposure) {
    case 'direct':
      return 'direct (直连工具)';
    case 'deferred':
      return 'deferred (按需搜索)';
    case 'codemode':
      return 'codemode';
    case 'hidden':
      return 'hidden (隐藏)';
    default:
      return exposure;
  }
}

export function SkillsMcpPanel() {
  const { ready, authExpired, api } = useFriday();
  const [data, setData] = useState<SkillsMcpStatusView | null>(null);
  const [loading, setLoading] = useState(false);
  const [probing, setProbing] = useState(false);
  const [error, setError] = useState('');
  const [activeTab, setActiveTab] = useState<'skills' | 'mcp'>('skills');
  const [loadingSkillName, setLoadingSkillName] = useState<string | null>(null);
  const [viewerPayload, setViewerPayload] = useState<FullContentPayload | null>(null);

  const loadStatus = useCallback(async (probe = false) => {
    if (!ready || authExpired) return;
    if (probe) setProbing(true);
    else setLoading(true);
    setError('');
    try {
      const res = await api<SkillsMcpStatusView>(probe ? '/api/skills-mcp?probe=1' : '/api/skills-mcp');
      setData(res);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
      setProbing(false);
    }
  }, [ready, authExpired, api]);

  useEffect(() => {
    void loadStatus(false);
  }, [loadStatus]);

  const openSkillDocument = async (skill: SkillStatusView) => {
    if (!ready || authExpired || loadingSkillName) return;
    setLoadingSkillName(skill.name);
    setError('');
    try {
      const doc = await api<SkillReadView>(`/api/skills-mcp?skill=${encodeURIComponent(skill.name)}`);
      setViewerPayload({
        title: `${doc.name} · ${doc.relativePath}`,
        subtitle: doc.description,
        badges: [
          { label: skill.source === 'user' ? '用户技能' : '内置技能', variant: skill.source === 'user' ? 'info' : 'secondary' },
          ...(skill.memberAllowed ? [{ label: '家庭成员可用', variant: 'success' as const }] : []),
          ...(doc.truncated ? [{ label: '已截断 (32 KB)', variant: 'warning' as const }] : []),
        ],
        content: doc.content,
        mode: 'markdown',
      });
    } catch (err) {
      setError(`读取技能 "${skill.name}" 失败：${errorText(err)}`);
    } finally {
      setLoadingSkillName(null);
    }
  };

  const skills = data?.skills ?? [];
  const skillDiagnostics = data?.skillDiagnostics ?? [];
  const servers = data?.mcp.servers ?? [];
  const mcpErrors = data?.mcp.errors ?? [];
  const busy = loading || probing;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <h3 className="text-sm font-semibold">Agent Skills &amp; MCP 运行态</h3>
          <p className="text-xs text-muted-foreground">
            只读查看当前发现的 SKILL.md 技能目录与已配置的 MCP 服务（已脱敏，不含密钥与本机路径）。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={busy || !ready || authExpired}
            onClick={() => void loadStatus(false)}
          >
            <RefreshCwIcon aria-hidden="true" className={`size-3 ${loading ? 'animate-spin' : ''}`} />
            <span>刷新</span>
          </Button>
          <Button
            type="button"
            size="xs"
            variant="default"
            disabled={busy || !ready || authExpired}
            onClick={() => {
              setActiveTab('mcp');
              void loadStatus(true);
            }}
          >
            <RadioIcon aria-hidden="true" className={`size-3 ${probing ? 'animate-pulse' : ''}`} />
            <span>{probing ? '正在探测 MCP…' : '实时探测 MCP 工具'}</span>
          </Button>
        </div>
      </div>

      {error && (
        <Alert variant="error" role="alert">
          <AlertDescription className="text-xs">{error}</AlertDescription>
        </Alert>
      )}

      {loading && !data ? (
        <div className="flex h-40 items-center justify-center gap-2 text-xs text-muted-foreground">
          <Spinner className="size-4" />
          <span>正在读取 Skills 与 MCP 状态…</span>
        </div>
      ) : (
        <Tabs value={activeTab} onValueChange={v => setActiveTab(v as 'skills' | 'mcp')}>
          <TabsList
            variant="underline"
            activateOnFocus
            aria-label="Skills 与 MCP 状态分类"
            className="w-full justify-start overflow-x-auto border-b"
          >
            <TabsTab id="skills-mcp-tab-skills" value="skills">
              <BookOpenIcon aria-hidden="true" className="mr-1.5 size-3.5" />
              <span>Skills ({skills.length})</span>
            </TabsTab>
            <TabsTab id="skills-mcp-tab-mcp" value="mcp">
              <CpuIcon aria-hidden="true" className="mr-1.5 size-3.5" />
              <span>MCP 服务 ({servers.length})</span>
            </TabsTab>
          </TabsList>

          <TabsPanel id="skills-mcp-panel-skills" value="skills" className="mt-3 space-y-3">
            {skillDiagnostics.length > 0 && (
              <Alert variant="warning">
                <AlertDescription className="space-y-1 text-xs">
                  <div className="flex items-center gap-1.5 font-medium">
                    <AlertTriangleIcon aria-hidden="true" className="size-3.5" />
                    <span>技能发现诊断（{skillDiagnostics.length}）</span>
                  </div>
                  <ul className="list-disc space-y-0.5 pl-4">
                    {skillDiagnostics.map((diag, idx) => (
                      <li key={`${diag.type}-${idx}`}>[{diag.type}] {diag.message}</li>
                    ))}
                  </ul>
                </AlertDescription>
              </Alert>
            )}

            {skills.length === 0 ? (
              <Card>
                <CardContent className="py-8 text-center text-xs text-muted-foreground">
                  当前未发现任何已注册的 Agent Skill。可在内置 <code className="font-mono">skills/&lt;name&gt;/SKILL.md</code> 或用户目录 <code className="font-mono">~/.friday/skills/</code> 下新增技能。
                </CardContent>
              </Card>
            ) : (
              <ul className="space-y-2.5">
                {skills.map(skill => (
                  <li key={skill.name}>
                    <Card>
                      <CardHeader className="pb-2">
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0 space-y-1">
                            <CardTitle className="flex flex-wrap items-center gap-1.5 text-sm">
                              <code className="font-mono font-semibold">{skill.name}</code>
                              <Badge size="sm" variant={skill.source === 'user' ? 'info' : 'secondary'}>
                                {skill.source === 'user' ? '用户技能' : '内置技能'}
                              </Badge>
                              {skill.memberAllowed && (
                                <Badge size="sm" variant="success">家庭成员可用</Badge>
                              )}
                              {skill.disableModelInvocation && (
                                <Badge size="sm" variant="warning">仅手动调用</Badge>
                              )}
                              <Badge size="sm" variant="outline" className="font-mono">
                                {formatBytes(skill.contentBytes)}
                              </Badge>
                            </CardTitle>
                            <CardDescription className="text-xs leading-relaxed">
                              {skill.description}
                            </CardDescription>
                          </div>
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={loadingSkillName === skill.name || !ready || authExpired}
                            aria-label={`查看 ${skill.name} 技能正文`}
                            onClick={() => void openSkillDocument(skill)}
                          >
                            <EyeIcon aria-hidden="true" className="size-3" />
                            <span>{loadingSkillName === skill.name ? '读取中…' : '查看全文'}</span>
                          </Button>
                        </div>
                      </CardHeader>
                    </Card>
                  </li>
                ))}
              </ul>
            )}

            <p className="text-[11px] text-muted-foreground">
              Router 通过只读 <code className="font-mono">read_skill</code> 工具按需加载正文；Native Worker 自动获得全部技能目录并可直接读取。
            </p>
          </TabsPanel>

          <TabsPanel id="skills-mcp-panel-mcp" value="mcp" className="mt-3 space-y-3">
            {mcpErrors.length > 0 && (
              <Alert variant="error" role="alert">
                <AlertDescription className="space-y-1 text-xs">
                  <div className="font-medium">MCP 配置解析错误（{mcpErrors.length}）</div>
                  <ul className="list-disc space-y-0.5 pl-4">
                    {mcpErrors.map((err, idx) => (
                      <li key={idx}>{err}</li>
                    ))}
                  </ul>
                </AlertDescription>
              </Alert>
            )}

            {servers.length === 0 ? (
              <Card>
                <CardContent className="py-8 text-center text-xs text-muted-foreground">
                  当前未启用任何 MCP 服务。可在用户数据目录的 <code className="font-mono">mcp.json</code> 中配置 <code className="font-mono">mcpServers</code>，或在 <code className="font-mono">mcp/tv/config.json</code> 中启用内置电视 MCP 服务。
                </CardContent>
              </Card>
            ) : (
              <ul className="space-y-2.5">
                {servers.map(server => (
                  <li key={server.name}>
                    <Card>
                      <CardHeader className="pb-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <CardTitle className="flex flex-wrap items-center gap-1.5 text-sm">
                            <code className="font-mono font-semibold">{server.name}</code>
                            <Badge size="sm" variant={server.enabled ? 'success' : 'secondary'}>
                              {server.enabled ? '已启用' : '已禁用'}
                            </Badge>
                            <Badge size="sm" variant={server.scope === 'builtin' ? 'secondary' : 'info'}>
                              {server.scope === 'builtin' ? '内置' : '用户配置'}
                            </Badge>
                            <Badge size="sm" variant="outline" className="font-mono">
                              {server.transport}
                            </Badge>
                            <Badge size="sm" variant="outline">
                              {exposureLabel(server.exposure)}
                            </Badge>
                            {server.memberAllowed && (
                              <Badge size="sm" variant="success">家庭成员可用</Badge>
                            )}
                          </CardTitle>
                          <code className="font-mono text-[11px] text-muted-foreground">
                            {server.toolPrefix}*
                          </code>
                        </div>
                        {server.description && (
                          <CardDescription className="text-xs leading-relaxed">
                            {server.description}
                          </CardDescription>
                        )}
                      </CardHeader>
                      <CardContent className="space-y-2 pt-0 text-xs">
                        {server.targetHint && (
                          <div className="text-[11px] text-muted-foreground">
                            目标：<code className="font-mono">{server.targetHint}</code>
                          </div>
                        )}
                        {server.probe && (
                          <div className="rounded-lg border bg-muted/30 p-2.5 space-y-1.5">
                            <div className="flex flex-wrap items-center gap-2">
                              {server.probe.ok ? (
                                <>
                                  <CheckCircle2Icon aria-hidden="true" className="size-3.5 text-emerald-500" />
                                  <span className="font-medium text-emerald-600 dark:text-emerald-400">
                                    探测连通 · {server.probe.toolCount ?? 0} 个工具 · {server.probe.latencyMs}ms
                                  </span>
                                </>
                              ) : (
                                <>
                                  <XCircleIcon aria-hidden="true" className="size-3.5 text-destructive" />
                                  <span className="font-medium text-destructive">
                                    探测失败（{server.probe.latencyMs}ms）：{server.probe.error || '未知错误'}
                                  </span>
                                </>
                              )}
                            </div>
                            {server.probe.ok && server.probe.tools && server.probe.tools.length > 0 && (
                              <ul className="flex flex-wrap gap-1">
                                {server.probe.tools.map(tool => (
                                  <li key={tool}>
                                    <Badge size="sm" variant="outline" className="font-mono text-[11px]">
                                      {server.toolPrefix}{tool}
                                    </Badge>
                                  </li>
                                ))}
                              </ul>
                            )}
                          </div>
                        )}
                      </CardContent>
                    </Card>
                  </li>
                ))}
              </ul>
            )}

            <p className="text-[11px] text-muted-foreground">
              配置文件状态：{data?.mcp.configExists ? '已检测到用户 mcp.json' : '未创建用户 mcp.json（当前使用内置自动发现）'} · 环境变量、请求头与认证令牌不会回传至浏览器。
            </p>
          </TabsPanel>
        </Tabs>
      )}

      <FullContentDialog
        payload={viewerPayload}
        onClose={() => setViewerPayload(null)}
      />
    </div>
  );
}
