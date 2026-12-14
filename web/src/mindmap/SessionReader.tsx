import { useEffect, useMemo, useState } from 'react';
import {
  ArrowDownIcon,
  ChevronRightIcon,
  CopyIcon,
  CpuIcon,
  ExpandIcon,
  ListChecksIcon,
  MessageCircleIcon,
  WrenchIcon,
} from 'lucide-react';
import type { InspectorPayload, MindmapTaskFlow, MindmapWorkerStep } from '@friday/mindmap-types.js';
import { formatClockShort, formatDuration, statusLabel } from '@friday/web/mindmap-data.js';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { notify } from '@/lib/notify';
import type { FullContentPayload } from '@/components/shared/FullContentViewer';

type RecordData = Record<string, unknown>;
type Reader = { read: (url: string) => Promise<RecordData>; open: (payload: FullContentPayload) => void };
type Entry = {
  id: string;
  label: string;
  payload: InspectorPayload;
  status?: string;
  at: number;
  duration?: number;
  brief?: string;
};
type Field = { label: string; value: unknown; preview?: boolean; prose?: boolean };

export function sessionEntries(flow: MindmapTaskFlow): Entry[] {
  const list: Entry[] = [];
  const add = (
    id: string,
    label: string,
    data: Partial<InspectorPayload>,
    at: number,
    status?: string,
    duration?: number,
    brief?: string,
  ) => list.push({ id: flow.id + ':' + id, label, payload: { flow, ...data }, status, at, duration, brief });
  add('input', '用户输入', {}, flow.createdAt, undefined, undefined, flow.ingress.text);
  add('context', '上下文 · 召回 ' + flow.memoryRecall.recalledItems.length + ' 条记录', {}, flow.createdAt);
  if (flow.directPlugin)
    add('plugin', flow.directPlugin.plugin + ' · ' + flow.directPlugin.pluginAction, {}, flow.createdAt);
  for (const routerTurn of flow.routerTurns) {
    add(
      routerTurn.spanId,
      '主控决策 · ' + routerTurn.llmTurns + ' 轮推理',
      { routerTurn },
      routerTurn.startedAt,
      routerTurn.status,
      routerTurn.durationMs,
    );
    for (const workerStep of routerTurn.modelCalls ?? [])
      add(workerStep.id, workerStep.title, { workerStep }, workerStep.at, workerStep.status, workerStep.durationMs);
    for (const routerTool of routerTurn.tools)
      add(
        routerTool.spanId,
        routerTool.toolName,
        { routerTurn, routerTool },
        routerTool.at,
        routerTool.status,
        routerTool.durationMs,
      );
  }
  for (const task of flow.tasks) {
    add(
      task.id,
      '执行任务 · ' + (task.profile || 'Worker'),
      { task },
      task.createdAt,
      task.status,
      task.activeMs,
      task.prompt,
    );
    if (task.jevRoute)
      add(
        task.id + ':route',
        'JEV · 模型选择',
        { task, jevRoute: task.jevRoute },
        task.jevRoute.at ?? task.createdAt,
        task.jevRoute.status,
      );
    for (const workerStep of task.workerSteps)
      add(
        task.id + ':' + workerStep.id,
        workerStep.title,
        { task, workerStep },
        workerStep.at,
        workerStep.status,
        workerStep.durationMs,
      );
    for (const jevQuality of task.jevQualityGates)
      add(task.id + ':gate:' + jevQuality.index, 'JEV · 质量检查', { task, jevQuality }, jevQuality.at, jevQuality.status);
  }
  for (const consolidatedMemory of flow.consolidatedMemories)
    add(
      'memory:' + consolidatedMemory.id,
      '保存记忆 · ' + consolidatedMemory.topic,
      { consolidatedMemory },
      consolidatedMemory.createdAt,
    );
  for (const delivery of flow.deliveries)
    add('reply:' + delivery.messageId, '最终回复', { delivery }, delivery.at, delivery.status, undefined, delivery.text);
  return [...list.slice(0, 2), ...list.slice(2).sort((a, b) => a.at - b.at)];
}

function display(value: unknown): string {
  if (typeof value !== 'string') return JSON.stringify(value, null, 2) ?? '';
  if (/^\s*[{[]/.test(value)) {
    try {
      return JSON.stringify(JSON.parse(value), null, 2);
    } catch {
      /* plain text */
    }
  }
  return value;
}

function Content({ field, open }: { field: Field; open: Reader['open'] }) {
  const text = field.prose && typeof field.value === 'string' ? field.value : display(field.value);
  const [query, setQuery] = useState('');
  const [match, setMatch] = useState(0);
  const [limit, setLimit] = useState(16000);
  const hits = useMemo(() => {
    const found: number[] = [];
    if (query) {
      const lower = text.toLowerCase();
      const key = query.toLowerCase();
      for (let pos = lower.indexOf(key); pos >= 0; pos = lower.indexOf(key, pos + key.length)) found.push(pos);
    }
    return found;
  }, [text, query]);
  const pos = hits[match];
  const preview = field.preview || text.includes('[truncated]') || text.includes('[nested value omitted]');
  return (
    <section className="min-w-0 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <h4 className="font-medium">{field.label}</h4>
        <span className="text-xs text-muted-foreground">{text.length.toLocaleString()} 字符</span>
        {preview && <Badge variant="warning">仅留存摘要</Badge>}
        <Button
          size="xs"
          className="ms-auto"
          variant="ghost"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(text);
              notify('ok', '已复制');
            } catch {
              notify('err', '无法访问剪贴板，请手动选择文本');
            }
          }}
        >
          <CopyIcon />
          复制
        </Button>
        <Button
          size="xs"
          variant="outline"
          onClick={() =>
            open({
              fullscreen: true,
              title: field.label + (preview ? ' · 摘要' : ''),
              content: text,
              mode: field.prose ? 'markdown' : 'code',
            })
          }
        >
          <ExpandIcon />
          {preview ? '查看摘要' : '全屏阅读'}
        </Button>
      </div>
      {text.length > 240 && (
        <div className="flex items-center gap-2">
          <Input
            size="sm"
            placeholder="在此内容中查找"
            aria-label={'查找' + field.label}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setMatch(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && hits.length && !e.nativeEvent.isComposing) setMatch((match + 1) % hits.length);
            }}
          />
          {query && (
            <Button size="xs" variant="ghost" disabled={!hits.length} onClick={() => setMatch((match + 1) % hits.length)}>
              {hits.length ? match + 1 + '/' + hits.length : '无匹配'}
              <ArrowDownIcon />
            </Button>
          )}
        </div>
      )}
      <pre
        key={pos}
        className="max-h-[52vh] overflow-auto whitespace-pre-wrap rounded-lg border bg-muted/30 p-3 text-[13px] leading-6 [overflow-wrap:anywhere] select-text"
      >
        {pos === undefined ? (
          text.slice(0, limit)
        ) : (
          <>
            {text.slice(Math.max(0, pos - 80), pos)}
            <mark>{text.slice(pos, pos + query.length)}</mark>
            {text.slice(pos + query.length, pos + query.length + 800)}
          </>
        )}
      </pre>
      {pos !== undefined && (
        <Button variant="ghost" size="xs" onClick={() => setQuery('')}>
          退出匹配片段
        </Button>
      )}
      {pos === undefined && text.length > limit && (
        <Button variant="outline" size="sm" onClick={() => setLimit(limit + 16000)}>
          继续显示 · 余 {text.length - limit} 字符
        </Button>
      )}
    </section>
  );
}

function describe(p: InspectorPayload, kind: string, data: RecordData) {
  const { flow, task, routerTool, routerTurn, workerStep, delivery, consolidatedMemory, memoryItem } = p;
  const fields: Field[] = [];
  const add = (label: string, value: unknown, preview = false, prose = false) => {
    if (value != null && value !== '') fields.push({ label, value, preview, prose });
  };
  const urls: string[] = [];
  const trace = routerTool ?? workerStep ?? routerTurn;
  const memory = consolidatedMemory ?? memoryItem;
  if (trace) {
    if (trace.startSeq || trace.endSeq) {
      const id = 'spanId' in trace ? trace.spanId : trace.id;
      urls.push(
        '/api/mindmap-detail?spanId=' +
          encodeURIComponent(id) +
          (trace.startSeq ? '&start=' + trace.startSeq : '') +
          (trace.endSeq ? '&end=' + trace.endSeq : ''),
      );
    }
    if (workerStep?.kind === 'llm_turn') {
      if (workerStep.requestSpanId && workerStep.requestSeq) {
        urls.push(
          '/api/mindmap-detail?spanId=' + encodeURIComponent(workerStep.requestSpanId) + '&start=' + workerStep.requestSeq,
        );
      }
      if (task?.promptTruncated) urls.push('/api/work?taskId=' + encodeURIComponent(task.id));
      if (flow?.ingress.textTruncated && flow.ingress.messageId)
        urls.push('/api/message?messageId=' + encodeURIComponent(flow.ingress.messageId));
      if (task) add('原始任务指令', data.prompt ?? task.prompt, !!task.promptTruncated && !data.prompt, true);
      if (flow?.ingress.messageId)
        add('本轮用户消息', data.text ?? flow.ingress.text, !!flow.ingress.textTruncated && !data.text, true);
      const request = data.request as RecordData | undefined;
      if (request && Object.keys(request).length) add('调用配置', request);
      add('请求上下文统计', data.contextSummary);
      const input = data.input as RecordData | undefined;
      add(
        'Agent 请求内容',
        (input?.truncated ? input.preview : input) ?? '此调用未留存关联的请求内容',
        !!data.inputTruncated,
      );
      add(
        '公开回复',
        data.output || workerStep.outputPreview,
        !!data.outputTruncated || (!data.output && !!workerStep.outputPreview),
      );
      if (Array.isArray(data.tools) && data.tools.length) add('请求调用的工具', data.tools);
      add('错误信息', data.failure);
      add('调用记录', {
        spanId: workerStep.id,
        parent: workerStep.requestSpanId,
        at: new Date(workerStep.at).toLocaleString(),
        usage: workerStep.usage,
        stopReason: workerStep.stopReason,
      });
      return { urls, fields };
    }
    if (workerStep?.operationId && task)
      urls.push(
        '/api/operation?taskId=' +
          encodeURIComponent(task.id) +
          '&operationId=' +
          encodeURIComponent(workerStep.operationId),
      );
    if (workerStep?.kind === 'followup' && task) urls.push('/api/work?taskId=' + encodeURIComponent(task.id));
    const follow = (data.followups as { id: string; text: string }[] | undefined)?.find(
      (f) => 'followup:' + f.id === workerStep?.id,
    );
    const input = data.input ?? follow?.text;
    const output = data.result ?? data.error ?? data.output;
    add(
      routerTurn && !routerTool ? 'Agent 请求内容' : '调用参数',
      input ?? routerTool?.inputPreview ?? workerStep?.inputPreview,
      input == null || !!data.inputTruncated,
    );
    add(
      '输出结果',
      output ?? data.preview ?? trace.outputPreview,
      output == null || (data.result == null && !!data.outputTruncated),
    );
    if (!routerTool && routerTurn)
      add('触发与用量', {
        trigger: routerTurn.triggerKind,
        usage: routerTurn.usage,
        tools: routerTurn.tools.map((t) => t.toolName),
      });
    if (workerStep?.usage) add('用量', workerStep.usage);
  } else if (delivery || kind === 'ingress' || kind === 'input' || kind === 'flow_root') {
    const msg = delivery ?? flow?.ingress;
    if (msg?.textTruncated && msg.messageId) urls.push('/api/message?messageId=' + encodeURIComponent(msg.messageId));
    else if (msg?.textTruncated && flow?.tasks[0]) urls.push('/api/work?taskId=' + encodeURIComponent(flow.tasks[0].id));
    add(
      delivery ? '回复正文' : '原始输入',
      data.text ?? data.prompt ?? msg?.text,
      !!msg?.textTruncated && data.text == null && data.prompt == null,
      true,
    );
    if (delivery) add('交付状态', { reason: delivery.reason, ...flow?.imPush });
    else if (flow)
      add('来源与附件', {
        channel: flow.ingress.channelLabel,
        origin: flow.ingress.origin,
        attachments: flow.ingress.attachments,
        paths: flow.ingress.paths,
        timer: flow.ingress.timerInfo,
      });
  } else if (memory) {
    if (!memoryItem || memoryItem.kind === 'memory')
      urls.push('/api/mindmap-detail?memoryId=' + encodeURIComponent(memory.id));
    else if (memoryItem.kind === 'work') urls.push('/api/work?taskId=' + encodeURIComponent(memory.id));
    else urls.push('/api/message?messageId=' + encodeURIComponent(memory.id));
    const full = data.content ?? data.report ?? data.text ?? data.prompt;
    add('记忆内容', full ?? memoryItem?.snippet ?? consolidatedMemory?.contentPreview, full == null, true);
    add('关联信息', memory);
  } else if (p.jevRoute || p.jevQuality) {
    const decision = p.jevRoute ?? p.jevQuality!;
    add('决策结果', decision.response);
    add('决策请求', decision.request);
  } else if (task) {
    if (task.promptTruncated || task.reportTruncated) urls.push('/api/work?taskId=' + encodeURIComponent(task.id));
    add('执行异常', task.reason);
    add('任务指令', data.prompt ?? task.prompt, !!task.promptTruncated && !data.prompt, true);
    add('执行报告', data.report ?? task.reportPreview, !!task.reportTruncated && !data.report, true);
    add('执行信息', {
      id: task.id,
      profile: task.profile,
      cwd: task.cwd,
      steps: task.totalSteps,
      succeeded: task.succeededOps,
      failed: task.failedOps,
      phase: p.phase,
      context: task.contextBrief,
    });
  } else if (flow) {
    if (kind === 'context' || kind === 'memory_group')
      add('上下文', { ...flow.memoryRecall, recalledItems: flow.memoryRecall.recalledItems.length });
    else if (kind === 'im_delivery') add('交付信息', flow.imPush);
    else if (kind === 'memory_consolidate') add('记忆列表', flow.consolidatedMemories);
    else add('会话信息', flow.directPlugin ?? p.session ?? flow.ingress);
  } else add('会话信息', p.session ?? p.snapshot?.summary);
  return { urls, fields };
}

export function Details({ payload, kind, read, open }: Reader & { payload: InspectorPayload; kind: string }) {
  const [data, setData] = useState<RecordData>({});
  const [state, setState] = useState('loading');
  const [attempt, retry] = useState(0);
  const { urls, fields } = describe(payload, kind, data);
  const [raw, setRaw] = useState(false);
  const key = urls.join('\n');
  useEffect(() => {
    let alive = true;
    if (!key) {
      setState('ready');
      return;
    }
    setState('loading');
    void Promise.allSettled(key.split('\n').map(read)).then((results) => {
      if (!alive) return;
      setData(Object.assign({}, ...results.map((r) => (r.status === 'fulfilled' ? r.value : {}))));
      setState(results.some((r) => r.status === 'rejected') ? 'error' : 'ready');
    });
    return () => {
      alive = false;
    };
  }, [key, read, attempt]);
  const memories = payload.flow?.memoryRecall.recalledItems;
  const model = payload.workerStep?.kind === 'llm_turn' ? payload.workerStep : null;
  const calls =
    !payload.routerTool && !payload.workerStep
      ? (payload.routerTurn?.modelCalls ??
        (payload.phase &&
          payload.task?.workerSteps.filter((step) => step.kind === 'llm_turn' && step.phaseIndex === payload.phase?.index)))
      : undefined;
  return (
    <div className="space-y-5 text-sm [overflow-wrap:anywhere]">
      {model && (
        <section className="space-y-2 rounded-xl border bg-muted/30 p-3">
          <h3 className="flex items-center gap-2 font-semibold">
            <CpuIcon className="size-4 shrink-0" />
            {model.model || '未记录模型名称'}
          </h3>
          <p className="text-xs text-muted-foreground">
            {model.provider || '未记录服务商'} · {statusLabel(model.status)} ·{' '}
            {model.durationMs == null ? '耗时未知' : formatDuration(model.durationMs)}
            {model.stopReason && ' · ' + model.stopReason}
          </p>
          {model.usage && (
            <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {[
                ['输入', model.usage.input],
                ['输出', model.usage.output],
                ['缓存读取', model.usage.cacheRead],
                ['总 Token', model.usage.totalTokens],
              ].map(([name, num]) => (
                <div key={name}>
                  <dt className="text-xs text-muted-foreground">{name}</dt>
                  <dd className="font-mono font-semibold">{num?.toLocaleString()}</dd>
                </div>
              ))}
            </dl>
          )}
          <p className="text-xs leading-5 text-muted-foreground">
            下方展示所属 Agent 的请求。同一请求可触发多次调用，每次发往服务商的完整报文未留存。
          </p>
        </section>
      )}
      {!!calls?.length && (
        <section className="space-y-2">
          <h3 className="font-semibold">模型调用 · {calls.length} 次</h3>
          {calls.map((call) => (
            <ModelRow
              key={call.id}
              call={call}
              source={{ flow: payload.flow, task: payload.phase ? payload.task : undefined }}
              read={read}
              open={open}
            />
          ))}
        </section>
      )}
      {state === 'loading' && key ? (
        <p role="status">正在读取原始记录…</p>
      ) : (
        <>
          {state === 'error' && (
            <div role="alert">
              部分原始记录读取失败，已保留现有内容。
              <Button size="xs" variant="outline" onClick={() => retry(attempt + 1)}>
                重试
              </Button>
            </div>
          )}
          {fields.length === 0 && <p className="text-muted-foreground">没有留存可展示的输入或输出。</p>}
          {fields.map((field) => (
            <Content key={field.label} field={field} open={open} />
          ))}
          {(kind === 'context' || kind === 'memory_group') &&
            memories?.map((m) => (
              <Memory key={m.id} payload={{ flow: payload.flow, memoryItem: m }} read={read} open={open} />
            ))}
          <details onToggle={(e) => setRaw(e.currentTarget.open)}>
            <summary className="cursor-pointer text-xs text-muted-foreground">查看节点数据</summary>
            {raw && (
              <Content
                field={{ label: '节点数据', value: Object.fromEntries(fields.map((f) => [f.label, f.value])) }}
                open={open}
              />
            )}
          </details>
        </>
      )}
    </div>
  );
}

function ModelRow({ call, source, ...reader }: Reader & { call: MindmapWorkerStep; source: InspectorPayload }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <section className="rounded-lg border">
      <button
        type="button"
        aria-expanded={expanded}
        className="flex w-full items-center gap-2 rounded-lg p-3 text-start hover:bg-muted"
        onClick={() => setExpanded(!expanded)}
      >
        <ChevronRightIcon className={'size-4 shrink-0 ' + (expanded ? 'rotate-90' : '')} />
        <span className="min-w-0 flex-1">{call.title}</span>
        <span className="text-xs text-muted-foreground">
          {call.usage ? call.usage.totalTokens + ' tok · ' : ''}
          {call.durationMs == null ? statusLabel(call.status) : formatDuration(call.durationMs)}
        </span>
      </button>
      {expanded && (
        <div className="p-3">
          <Details {...reader} kind="llm_turn" payload={{ ...source, workerStep: call }} />
        </div>
      )}
    </section>
  );
}

function Memory({ payload, ...reader }: Reader & { payload: InspectorPayload }) {
  const [shown, toggle] = useState(false);
  return (
    <details onToggle={(e) => toggle(e.currentTarget.open)}>
      <summary className="cursor-pointer">{payload.memoryItem?.title}</summary>
      {shown && <Details {...reader} payload={payload} kind="memory_item" />}
    </details>
  );
}

export function Timeline({
  turns,
  query,
  loadSteps,
  ...reader
}: Reader & {
  turns: MindmapTaskFlow[];
  query: string;
  loadSteps: (id: string) => Promise<void>;
}) {
  const [expanded, setExpanded] = useState(new Set<string>());
  const [busy, setBusy] = useState('');
  const groups = useMemo(() => turns.map((flow) => ({ flow, entries: sessionEntries(flow) })), [turns]);
  const failed = (entry: Entry) => ['failed', 'interrupted', 'error', 'unknown'].includes(entry.status ?? '');
  const errors = groups.flatMap((g) => g.entries.filter(failed));
  const [cursor, setCursor] = useState(0);
  const [roundIndex, setRoundIndex] = useState(0);
  const goTo = (index: number) => {
    const group = groups[index];
    if (!group) return;
    setRoundIndex(index);
    document.getElementById('round-' + group.flow.id)?.scrollIntoView();
  };
  const jump = (entry: Entry) => {
    setExpanded((prev) => new Set(prev).add(entry.id));
    document.getElementById(entry.id)?.scrollIntoView({ block: 'start' });
  };
  const matches = query
    ? groups.flatMap((g) =>
        g.entries.filter((e) =>
          [
            e.label,
            e.brief,
            e.payload.routerTool?.inputPreview,
            e.payload.routerTool?.outputPreview,
            e.payload.workerStep?.provider,
            e.payload.workerStep?.outputPreview,
            e.payload.workerStep?.inputPreview,
            e.payload.routerTurn?.outputPreview,
            e.payload.task?.reportPreview,
          ]
            .join(' ')
            .toLowerCase()
            .includes(query.toLowerCase()),
        ),
      )
    : [];
  return (
    <div className="min-h-0 flex-1 overflow-y-auto bg-background">
      <nav
        aria-label="轮次导航"
        className="sticky top-0 z-10 flex flex-wrap items-center gap-2 border-b bg-background px-4 py-2 text-xs"
      >
        <span className="shrink-0 text-muted-foreground">{turns.length} 轮</span>
        {groups.length > 3 ? (
          <div className="flex min-w-0 flex-1 items-center gap-1">
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="上一轮"
              disabled={!roundIndex}
              onClick={() => goTo(roundIndex - 1)}
            >
              <ChevronRightIcon className="rotate-180" />
            </Button>
            <details className="relative">
              <summary className="cursor-pointer whitespace-nowrap rounded-lg bg-muted px-2.5 py-1.5">
                第 {roundIndex + 1} 轮
              </summary>
              <div className="absolute start-0 top-full mt-1 max-h-[45vh] w-56 max-w-[65vw] overflow-y-auto rounded-xl border bg-popover p-1.5 shadow-lg">
                {groups.map(({ flow }, i) => (
                  <button
                    key={flow.id}
                    className="block w-full truncate rounded-md p-2 text-start hover:bg-muted"
                    onClick={(e) => {
                      e.currentTarget.closest('details')?.removeAttribute('open');
                      goTo(i);
                    }}
                  >
                    {i + 1} · {flow.ingress.text}
                  </button>
                ))}
              </div>
            </details>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="下一轮"
              disabled={roundIndex >= groups.length - 1}
              onClick={() => goTo(roundIndex + 1)}
            >
              <ChevronRightIcon />
            </Button>
          </div>
        ) : (
          <div className="flex min-w-0 flex-1 flex-wrap gap-1">
            {groups.map(({ flow }, i) => (
              <Button
                key={flow.id}
                size="xs"
                variant="secondary"
                title={flow.ingress.text}
                onClick={() => document.getElementById('round-' + flow.id)?.scrollIntoView()}
              >
                第 {i + 1} 轮
              </Button>
            ))}
          </div>
        )}
        {!!matches.length && (
          <Button
            variant="outline"
            size="xs"
            onClick={() => {
              jump(matches[cursor % matches.length]!);
              setCursor(cursor + 1);
            }}
          >
            定位匹配 · {matches.length}
          </Button>
        )}
        {!!errors.length && (
          <Button
            size="xs"
            variant="outline"
            className="text-destructive"
            onClick={() => {
              jump(errors[cursor % errors.length]!);
              setCursor(cursor + 1);
            }}
          >
            定位异常 · {errors.length}
          </Button>
        )}
      </nav>
      <div className="mx-auto max-w-4xl space-y-10 px-4 py-6 sm:px-8">
        {groups.map(({ flow, entries }, i) => (
          <article
            key={flow.id}
            id={'round-' + flow.id}
            className="scroll-mt-16 [content-visibility:auto] [contain-intrinsic-size:auto_380px]"
          >
            <header className="mb-4 flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
              <h2 className="text-sm font-semibold text-foreground">第 {i + 1} 轮</h2>
              <span>
                {flow.ingress.channelLabel} · {formatClockShort(flow.createdAt)}
              </span>
              <span>
                {entries.filter((e) => e.payload.routerTool || e.payload.workerStep?.kind === 'tool_call').length} 次工具调用
              </span>
              {flow.completedAt && <span>{formatDuration(flow.completedAt - flow.createdAt)}</span>}
              <Badge variant={flow.status === 'failed' ? 'error' : 'secondary'}>{statusLabel(flow.status)}</Badge>
            </header>
            {flow.tasks
              .filter((t) => t.omittedSteps)
              .map((t) => (
                <Button
                  key={t.id}
                  disabled={!!busy}
                  variant="outline"
                  size="sm"
                  className="mb-3"
                  onClick={async () => {
                    setBusy(t.id);
                    try {
                      await loadSteps(t.id);
                    } catch {
                      notify('err', '未能补全步骤，请重试');
                    } finally {
                      setBusy('');
                    }
                  }}
                >
                  {busy === t.id ? '载入中…' : '显示中间省略的 ' + t.omittedSteps + ' 步'}
                </Button>
              ))}
            <ol className="ms-3 border-s ps-5">
              {entries.map((entry) => {
                const { payload: p, id, label } = entry;
                const kind = id.slice(flow.id.length + 1);
                const isMessage = !!p.delivery || kind === 'input';
                const Icon =
                  p.workerStep?.kind === 'llm_turn'
                    ? CpuIcon
                    : isMessage
                      ? MessageCircleIcon
                      : p.workerStep || p.routerTool
                        ? WrenchIcon
                        : ListChecksIcon;
                const shown = expanded.has(id);
                return (
                  <li key={id} id={id} className="relative scroll-mt-16 py-1">
                    <Icon
                      className={
                        'absolute -start-[33px] top-3.5 size-6 rounded-full bg-background p-1 ' +
                        (failed(entry) ? 'text-destructive' : 'text-muted-foreground')
                      }
                    />
                    <div
                      className={
                        'rounded-xl border ' +
                        (failed(entry)
                          ? 'border-destructive/40 bg-destructive/5'
                          : shown
                            ? 'bg-card'
                            : isMessage
                              ? 'border-transparent bg-muted/55'
                              : 'border-transparent hover:bg-muted/40')
                      }
                    >
                      <button
                        type="button"
                        aria-expanded={shown}
                        onClick={() =>
                          setExpanded((prev) => {
                            const next = new Set(prev);
                            if (shown) next.delete(id);
                            else next.add(id);
                            return next;
                          })
                        }
                        className="block w-full rounded-xl px-3 py-2.5 text-start"
                      >
                        <span className="flex flex-wrap items-center gap-2 text-sm">
                          <span className="min-w-0 flex-1 font-medium [overflow-wrap:anywhere]">{label}</span>
                          {entry.status && (
                            <span className={'text-xs ' + (failed(entry) ? 'text-destructive' : 'text-muted-foreground')}>
                              {statusLabel(entry.status)}
                            </span>
                          )}
                          {entry.duration != null && (
                            <span className="text-xs tabular-nums text-muted-foreground">
                              {formatDuration(entry.duration)}
                            </span>
                          )}
                          <ChevronRightIcon className={'size-4 text-muted-foreground ' + (shown ? 'rotate-90' : '')} />
                        </span>
                        {!shown && entry.brief && (
                          <span className="mt-1 block whitespace-pre-wrap text-sm leading-6 [overflow-wrap:anywhere]">
                            {entry.brief.slice(0, 500)}
                            {entry.brief.length > 500 ||
                            p.delivery?.textTruncated ||
                            (kind === 'input' && flow.ingress.textTruncated) ||
                            p.task?.promptTruncated
                              ? '  … 展开阅读'
                              : ''}
                          </span>
                        )}
                      </button>
                      {shown && (
                        <div className="border-t p-3">
                          <Details {...reader} payload={p} kind={kind} />
                        </div>
                      )}
                    </div>
                  </li>
                );
              })}
            </ol>
          </article>
        ))}
        {!groups.length && <p className="text-sm text-muted-foreground">暂无匹配记录，可清除筛选或加载更早的会话。</p>}
      </div>
    </div>
  );
}
