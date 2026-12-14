import { useEffect, useState } from 'react';
import type { MemoryCard } from '@friday/view.js';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SelectField, SelectItem } from '@/components/ui/select-field';
import { useFriday } from '@/lib/friday-store';
import { notify } from '@/lib/notify';

type Item = Pick<MemoryCard, 'id' | 'topic' | 'updatedAt' | 'pinned' | 'supersededBy'> & {
  entities: string[];
  category: string;
  recalls: number;
  uses: number;
  access: number;
  pending: boolean;
  indexed: boolean;
};
type Scan = {
  at: number;
  active: number;
  history: number;
  issues: number;
  merged: number;
  compressed: number;
  archived: number;
  repaired: number;
  traced: number;
  checked: number;
  paused: number;
  links: number;
  weekly: boolean;
  monthly: boolean;
};
type Health = {
  active: number;
  history: number;
  categories: string[];
  items: Item[];
  issues: { kind: string; reason: string; ids: string[]; score?: number }[];
  lastScan?: Scan;
  trend: Scan[];
  weekly?: { at: number; counts: Record<string, number> };
};
type RecordRow = { seq: number; at: number; summary: string; action: string; undone: number };
type Detail = {
  hints: { messages: string[]; tasks: string[] };
  card: MemoryCard;
  messages: string[];
  tasks: string[];
  recalls: { id: string; at: number; reason?: string; score: number }[];
};
type Diff = { before?: MemoryCard; after?: MemoryCard };
const endpoint = '/api/memory-health';
const block = 'space-y-3 rounded-xl border bg-card p-3';
const line = 'flex flex-wrap items-center gap-2';
const muted = 'text-xs text-muted-foreground';
const date = (n: number) => new Date(n).toLocaleString('zh-CN', { hour12: false });
const actions = {
  verify: '确认有效',
  correct: '纠正',
  split: '拆分',
  merge: '合并',
  separate: '分别保留',
  source: '修订来源',
  hold: '暂停召回',
  unlink: '解除关联',
  archive: '归档',
};
type Action = keyof typeof actions;
function choices(label: string, values: string[], value: string, set: (s: string) => void) {
  return (
    <SelectField aria-label={label} value={value} onValueChange={set}>
      {values.map((v) => (
        <SelectItem key={v} value={v}>
          {v}
        </SelectItem>
      ))}
    </SelectField>
  );
}
function snapshot(card?: MemoryCard) {
  return card ? (
    <>
      <strong>{card.topic}</strong>
      <p className="whitespace-pre-wrap">{card.content}</p>
      <details>
        <summary>完整记录</summary>
        <pre className="whitespace-pre-wrap text-xs">{JSON.stringify(card, null, 2)}</pre>
      </details>
    </>
  ) : (
    <span>无记录</span>
  );
}
export function MemoryHealth() {
  const [previews, preview] = useState<Record<string, string>>({});
  const { api, refreshView, jumpMessage, setActiveHub, selectTrace, setMobilePanel } = useFriday();
  const [data, set] = useState<Health>(),
    [history, log] = useState<RecordRow[]>([]),
    [error, fail] = useState('');
  const [tab, switchTab] = useState('需要你决定'),
    [filter, choose] = useState('全部问题'),
    [category, group] = useState('全部类别'),
    [entity, focus] = useState('全部实体'),
    [query, search] = useState('');
  const [details, show] = useState<Detail[]>([]),
    [change, compare] = useState<{ seq: number; rows: Diff[] }>();
  const [action, edit] = useState<Action>(),
    [kind, classify] = useState(''),
    [busy, lock] = useState(false);
  async function run(job: () => Promise<void>) {
    lock(true);
    fail('');
    try {
      await job();
    } catch (e) {
      fail(String(e));
      notify('err', String(e));
    } finally {
      lock(false);
    }
  }
  async function load() {
    const [report, rows] = await Promise.all([api<Health>(endpoint), api<RecordRow[]>(endpoint + '?history=1')]);
    set(report);
    log(rows);
  }
  useEffect(() => {
    void run(load);
  }, [api]);
  function reset() {
    show([]);
    compare(undefined);
    edit(undefined);
  }
  function open(ids: string[]) {
    void run(async () => {
      const result = await Promise.all(ids.map((id) => api<Detail>(endpoint + '?id=' + encodeURIComponent(id))));
      reset();
      show(result);
      classify(data?.items.find((i) => i.id === ids[0])?.category ?? '操作经验');
    });
  }
  function submit(operation: string, fields: Record<string, unknown> = {}) {
    void run(async () => {
      const [a, b] = details.map((d) => d.card);
      await api('/api/memory-govern', {
        operation,
        id: a?.id,
        updatedAt: a?.updatedAt,
        other: b?.id,
        otherUpdatedAt: b?.updatedAt,
        ...fields,
      });
      reset();
      notify('ok', '已完成整理');
      await Promise.all([load(), refreshView()]);
    });
  }
  if (!data) return <p>{error || '正在读取记忆…'}</p>;
  const items = new Map(data.items.map((i) => [i.id, i]));
  const live = data.items.filter((i) => !i.supersededBy);
  const selected = details[0]?.card;
  const peer = details[1]?.card;
  const info = selected && items.get(selected.id);
  const decisions = data.issues.filter((i) => ['可能冲突', '待复核'].includes(i.kind));
  const pool = tab === '需要你决定' ? decisions : data.issues;
  const scan = data.lastScan;
  const issues = pool.filter((i) => filter === '全部问题' || i.kind === filter);
  const filtered = live.filter(
    (i) =>
      (category === '全部类别' || i.category === category) &&
      (entity === '全部实体' || i.entities.includes(entity)) &&
      [i.topic, ...i.entities].join(' ').toLowerCase().includes(query.toLowerCase()),
  );
  const sub = !!selected || !!change;
  const jump = (id: string) => {
    setActiveHub(null);
    void jumpMessage(id);
  };
  return (
    <fieldset
      disabled={busy}
      className="min-w-0 space-y-3 pb-8 pr-1 text-sm [overflow-wrap:anywhere] [&_summary]:cursor-pointer"
    >
      {error && <p role="alert">{error}</p>}
      <div className={line}>
        {sub ? (
          <Button size="sm" variant="outline" onClick={reset}>
            返回列表
          </Button>
        ) : (
          ['需要你决定', '自动整理', '健康报告', '记忆档案'].map((t) => (
            <Button
              key={t}
              size="sm"
              variant={tab === t ? 'default' : 'ghost'}
              onClick={() => {
                choose('全部问题');
                switchTab(t);
              }}
            >
              {t}
              {t === '需要你决定' ? ' ' + decisions.length : ''}
            </Button>
          ))
        )}
      </div>
      {!sub && tab === '健康报告' && (
        <>
          <div className={block}>
            <div className="grid grid-cols-3 gap-2">
              {[
                ['有效', data.active],
                ['历史版本', data.history],
                ['已建索引', live.filter((i) => i.indexed).length],
              ].map(([label, value]) => (
                <div key={label}>
                  <p className={muted}>{label}</p>
                  <strong className="text-xl">{value}</strong>
                </div>
              ))}
            </div>
            <div className={line}>
              <Button size="sm" variant="outline" onClick={() => submit('scan')}>
                立即巡检
              </Button>
              <span className={muted}>
                {data.lastScan ? date(data.lastScan.at) + ' · 合并 ' + data.lastScan.merged + ' 条' : '尚未巡检'}
              </span>
            </div>
            <p className={muted}>
              每天核对来源与重复内容，每周检查配置和关联，每 30 天压缩普通历史版本。普通记忆最多保留 3 个旧版本，超过 30
              天转入可恢复记录。
            </p>
            {data.weekly && (
              <details>
                <summary>每周报告 · {date(data.weekly.at)}</summary>
                {Object.entries(data.weekly.counts).map(([k, n]) => (
                  <p key={k}>
                    {k} · {n}
                  </p>
                ))}
                {!Object.keys(data.weekly.counts).length && '未发现问题'}
              </details>
            )}
          </div>
          {data.trend.length > 0 && (
            <details className={block}>
              <summary>最近 {data.trend.length} 次巡检趋势</summary>
              <div className="grid grid-cols-[2fr_1fr_1fr_1fr] gap-2 text-xs">
                <span>日期</span>
                <span>有效</span>
                <span>历史</span>
                <span>检查项</span>
              </div>
              {data.trend.map((r) => (
                <div key={r.at} className="grid grid-cols-[2fr_1fr_1fr_1fr] gap-2 text-xs">
                  <span>{date(r.at)}</span>
                  <span>{r.active}</span>
                  <span>{r.history}</span>
                  <span>{r.issues}</span>
                </div>
              ))}
            </details>
          )}
          <p className={muted}>全部检查项 · 包括已追溯的历史依据和仅供参考的相似内容，同一条记忆可能出现多次。</p>
        </>
      )}
      {!sub && (tab === '需要你决定' || tab === '健康报告') && (
        <>
          {tab === '需要你决定' && (
            <div className={block}>
              <strong>{decisions.length ? '核对冲突与适用条件' : '目前没有需要你决定的事项'}</strong>
              <p className={muted}>如果两条记忆适用于不同场景，选择「分别保留」。缺少来源和相似内容可在健康报告中查看。</p>
              <div className={line}>
                <Button size="sm" variant="outline" onClick={() => submit('scan')}>
                  立即巡检
                </Button>
                {scan && <span className={muted}>上次巡检 {date(scan.at)}</span>}
              </div>
            </div>
          )}
          {choices(
            '问题类型',
            [
              '全部问题',
              ...new Set(pool.map((i) => i.kind)),
              ...(pool.some((i) => i.kind === filter) || filter === '全部问题' ? [] : [filter]),
            ],
            filter,
            choose,
          )}
          {!issues.length && pool.length > 0 && <p>当前范围内没有待处理项</p>}
          {issues.map((i, n) => (
            <button key={n} className={block + ' block w-full text-left hover:bg-muted'} onClick={() => open(i.ids)}>
              <p className={muted}>
                {i.kind} {i.score !== undefined && ' · 相似度 ' + Math.round(i.score * 100) + '%'}
              </p>
              {i.ids.map((id) => (
                <p key={id} className="font-medium">
                  {items.get(id)?.topic ?? id}
                </p>
              ))}
              <p className={muted}>{i.reason}</p>
            </button>
          ))}
        </>
      )}
      {!sub && tab === '记忆档案' && (
        <>
          <Input placeholder="搜索主题或实体" value={query} onChange={(e) => search(e.target.value)} />
          <div className={line}>
            {choices('类别', ['全部类别', ...data.categories], category, group)}
            {choices('实体', ['全部实体', ...new Set(live.flatMap((i) => i.entities))], entity, focus)}
            <span>{filtered.length} 条</span>
          </div>
          {filtered.map((i) => (
            <button key={i.id} className={block + ' block w-full text-left hover:bg-muted'} onClick={() => open([i.id])}>
              <p>
                {i.pinned && '置顶 · '}
                {i.topic}
              </p>
              <p className={muted}>
                {[i.category, ...i.entities].join(' · ')} {i.pending && ' · 暂停召回'}
              </p>
              <p className={muted}>
                召回 {i.recalls} · 任务引用 {i.uses} · 访问 {i.access}
              </p>
            </button>
          ))}
        </>
      )}
      {!sub && tab === '自动整理' && (
        <>
          <div className={block}>
            <strong>自动整理完成</strong>
            {scan?.monthly !== undefined ? (
              <>
                <p className={muted}>
                  {date(scan.at)} · {scan.monthly ? '月度整理' : scan.weekly ? '每周检查' : '每日巡检'}
                </p>
                <div className="grid grid-cols-2 gap-2">
                  {[
                    ['合并重复', scan.merged],
                    ['补录原话', scan.repaired],
                    ['追溯旧版', scan.traced],
                    ['压缩历史', scan.compressed],
                    ['归档', scan.archived],
                    ['暂停召回', scan.paused],
                    ['核对配置', scan.checked],
                    ['清理关联', scan.links],
                  ].map(([label, n]) => (
                    <div key={label} className="flex justify-between rounded-lg bg-muted p-2">
                      <span>{label}</span>
                      <strong>{n}</strong>
                    </div>
                  ))}
                </div>
              </>
            ) : (
              <p>等待首次巡检</p>
            )}
          </div>
          <strong>整理记录</strong>
          <p className={muted}>包含自动和手动操作，点开可查看前后内容或回滚。</p>
          {!history.length && <p>尚无整理记录</p>}
          {history.map((h) => (
            <button
              key={h.seq}
              className={block + ' block w-full text-left hover:bg-muted'}
              onClick={() =>
                void run(async () => compare({ seq: h.seq, rows: await api<Diff[]>(endpoint + '?diff=' + h.seq) }))
              }
            >
              <p className={muted}>
                {date(h.at)} · {h.action} {h.undone ? ' · 已回滚' : ''}
              </p>
              {h.summary}
            </button>
          ))}
          {history.length % 30 === 0 && history.length > 0 && (
            <Button
              variant="outline"
              onClick={() =>
                void run(async () => {
                  const more = await api<RecordRow[]>(endpoint + '?history=1&before=' + history.at(-1)?.seq);
                  if (!more.length) notify('ok', '已到末尾');
                  log([...history, ...more]);
                })
              }
            >
              更早记录
            </Button>
          )}
        </>
      )}
      {change && (
        <>
          {change.rows.map((r, n) => (
            <div key={n} className={block}>
              <p className={muted}>整理前</p>
              {snapshot(r.before)}
              <hr />
              <p className={muted}>整理后</p>
              {snapshot(r.after)}
            </div>
          ))}
          {!history.find((h) => h.seq === change.seq)?.undone && (
            <details>
              <summary>回滚这次整理</summary>
              <p>将恢复以上所有记录和关联。若有后续修改，系统会中止回滚。</p>
              <Button onClick={() => submit('undo', { seq: change.seq })}>确认回滚</Button>
            </details>
          )}
        </>
      )}
      {details.map(({ card: c, messages, tasks, hints, recalls }) => {
        const row = items.get(c.id);
        return (
          <div className={block} key={c.id}>
            <p className={muted}>
              {row?.category} · {c.cwd || '全局'} · {date(c.updatedAt)}
            </p>
            {snapshot(c)}
            {c.configCheck && (
              <p className={muted}>
                插件配置 · {c.configCheck.name} {c.configCheck.enabled ? '启用' : '禁用'} · {date(c.configCheck.at)}
              </p>
            )}
            {row?.pending && <p>{c.pendingReview || '涉及身份推断，确认有效或纠正后方可恢复召回'}</p>}
            <p className={muted}>
              自动召回 {row?.recalls} · 任务引用 {row?.uses} · 确认 {c.confirmations ?? 0} · 纠正 {c.corrections ?? 0}
            </p>
            {[
              { label: '原始来源', messages, tasks },
              ...(c.historicalEvidence ? [{ label: '历史依据，仅支持部分内容', ...c.historicalEvidence }] : []),
              {
                label: '其他旧版线索',
                messages: hints.messages.filter((id) => !c.historicalEvidence?.messages.includes(id)),
                tasks: hints.tasks.filter((id) => !c.historicalEvidence?.tasks.includes(id)),
              },
            ].map(
              (group) =>
                group.messages.length + group.tasks.length > 0 && (
                  <details key={group.label}>
                    <summary>
                      {group.label} ({group.messages.length + group.tasks.length})
                    </summary>
                    {group.messages.map((id) => (
                      <div key={id} className="my-2 rounded-lg bg-muted p-2">
                        <p className="select-text">{id}</p>
                        <p className="whitespace-pre-wrap">{previews[id]}</p>
                        <div className={line}>
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() =>
                              void run(async () => {
                                const msg = await api<{ text: string }>('/api/message?messageId=' + encodeURIComponent(id));
                                preview((old) => ({ ...old, [id]: msg.text }));
                              })
                            }
                          >
                            查看原文
                          </Button>
                          <Button size="sm" variant="ghost" onClick={() => jump(id)}>
                            跳到对话
                          </Button>
                        </div>
                      </div>
                    ))}
                    {group.tasks.map((id) => (
                      <div key={id}>
                        <p className="select-text">{id}</p>
                        <button
                          className="block py-2 text-left underline"
                          onClick={() => {
                            selectTrace({ type: 'task', id, label: c.topic }, true);
                            setMobilePanel('trace');
                            setActiveHub(null);
                          }}
                        >
                          查看任务
                        </button>
                      </div>
                    ))}
                  </details>
                ),
            )}
            {recalls.length > 0 && (
              <details>
                <summary>最近召回</summary>
                {recalls.map((r) => (
                  <button className="block py-2 text-left underline" key={r.id} onClick={() => jump(r.id)}>
                    {date(r.at)} · {r.reason || '旧记录未保存原因'} · {r.score}
                  </button>
                ))}
              </details>
            )}
            {data.items
              .filter((i) => i.supersededBy === c.id || i.id === c.supersededBy)
              .map((i) => (
                <button key={i.id} className="block text-left underline" onClick={() => open([i.id])}>
                  {i.id === c.supersededBy ? '后续' : '之前'}版本 · {i.topic}
                </button>
              ))}
          </div>
        );
      })}
      {selected && info && !selected.supersededBy && (
        <>
          <div className={line}>
            {(Object.keys(actions) as Action[])
              .filter((k) =>
                peer
                  ? ['merge', 'separate', 'unlink'].includes(k) &&
                    (k !== 'unlink' || selected.synapses?.some((s) => s.targetId === peer.id))
                  : !['merge', 'separate', 'unlink'].includes(k),
              )
              .map((k) => (
                <Button key={k} size="sm" variant={action === k ? 'default' : 'outline'} onClick={() => edit(k)}>
                  {actions[k]}
                </Button>
              ))}
            {peer &&
              details.map((d, i) => (
                <Button key={d.card.id} variant="outline" size="sm" onClick={() => open([d.card.id])}>
                  单独查看第 {i + 1} 条
                </Button>
              ))}
          </div>
          {action && (
            <form
              key={action}
              className={block}
              onSubmit={(e) => {
                e.preventDefault();
                submit(action, { ...Object.fromEntries(new FormData(e.currentTarget)), category: kind });
              }}
            >
              {['correct', 'merge', 'split'].includes(action) && (
                <>
                  <Input required name="topic" aria-label="主题" defaultValue={selected.topic} />
                  <textarea
                    required
                    name="content"
                    aria-label="正文"
                    className="min-h-36 w-full rounded-lg border p-2"
                    defaultValue={selected.content + (peer ? '\n' + peer.content : '')}
                  />
                  {action !== 'merge' && (
                    <>
                      {choices('记忆类别', data.categories, kind, classify)}
                      <Input
                        name="entities"
                        aria-label="关联实体"
                        placeholder="实体，用逗号分隔"
                        defaultValue={info.entities.join(',')}
                      />
                    </>
                  )}
                  {peer && peer.cwd !== selected.cwd && (
                    <label>
                      <input required type="checkbox" name="crossScope" value="yes" /> 跨目录合并到 {selected.cwd || '全局'}
                    </label>
                  )}
                  {action === 'split' && (
                    <>
                      <Input required name="secondTopic" placeholder="新主题" />
                      <textarea
                        required
                        name="secondContent"
                        placeholder="拆分出的正文"
                        className="min-h-24 w-full rounded-lg border p-2"
                      />
                    </>
                  )}
                </>
              )}
              {action === 'source' && (
                <>
                  <label>
                    消息 ID，多个用逗号分隔
                    <Input name="messages" defaultValue={details[0]?.messages.join(',')} />
                  </label>
                  <label>
                    任务 ID
                    <Input name="tasks" defaultValue={details[0]?.tasks.join(',')} />
                  </label>
                </>
              )}
              <p className={muted}>本次操作会保留版本，可在自动整理页回滚。</p>
              <div className={line}>
                <Button type="submit">{action === 'verify' ? '确认有效并解除待复核' : '确认' + actions[action]}</Button>
                <Button type="button" variant="ghost" onClick={() => edit(undefined)}>
                  取消
                </Button>
              </div>
            </form>
          )}
        </>
      )}
    </fieldset>
  );
}
