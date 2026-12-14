import type { MemoryCard } from '../view.js';
import { computeLexicalConceptOverlap, normalizeCwd } from '../semantic.js';

export const categories = ['核心规则', '用户偏好', '实体档案', '环境事实', '操作经验', '未来意向', '历史事件'] as const;
export type Category = (typeof categories)[number];
const names: [string, RegExp][] = [
  ['摄像头', /摄像头|云台|预置位|camera/i],
  ['小爱音箱', /小爱|音箱|lx06|oh2p/i],
  ['鱼缸灯', /鱼缸灯|尼特利|netlea/i],
  ['鱼缸', /鱼缸|观鱼|水质/],
  ['电视', /电视|影视仓/],
  ['牙刷', /牙刷|徕芬/],
  ['体脂秤', /体脂秤|称重/],
  ['家庭网络', /家庭网络|上游拓扑|路由器|fttr|be6500/i],
  ['打印机', /打印机|HP\s*1020|CUPS/i],
  ['Apple', /苹果设备|apple|iphone|icloud/i],
  ['投资', /股票|基金|投资|持仓|fund-tracker/i],
  ['微信', /微信|wechat/i],
  ['Telegram', /telegram/i],
  ['NAS', /\bnas\b|n100/i],
  ['Airhand', /airhand/i],
  ['空气炸锅', /空气炸锅/],
  ['Friday', /friday|systemd/i],
  ['协作方式', /派单|任务授权|复盘|闲聊|反馈|工作方式|汇报/],
  ['文字格式', /标点|表情|逗号/],
];
type Subject = Pick<MemoryCard, 'topic' | 'content' | 'tags' | 'category' | 'entities'> & {
  verifiedAt?: number;
};
export function classify(c: Subject): Category {
  if (c.category && categories.includes(c.category)) return c.category;
  const s = c.topic;
  if (/计划|意向|有意|后续集成|未来打算/.test(s)) return '未来意向';
  if (/隐私|授权|权限|叫停|严禁|必须|保护|禁用|禁对|要求任务|指令边界/.test(s)) return '核心规则';
  if (/偏好|老板要求|口吻|格式|标点|习惯|协作|简报|反馈|复盘/.test(s) || c.tags.some((t) => /偏好|preference/.test(t)))
    return '用户偏好';
  if (/\d{4}[-年]\d|日志|事故|当时|口误|那位|前次|误报/.test(s)) return '历史事件';
  if (/拓扑|网络|架构|环境|版本|systemd|配置|部署|路径/i.test(s)) return '环境事实';
  if (/档案|尺寸|规格|视角|名称|型号|设备信息|别名|预置位/.test(s)) return '实体档案';
  return '操作经验';
}
export function entities(c: Subject): string[] {
  if (c.entities) return c.entities;
  return names.filter(([, re]) => re.test(c.topic + ' ' + c.tags.join(' '))).map(([name]) => name);
}
export function protectedCard(c: MemoryCard) {
  return (
    c.pinned ||
    !!c.pendingReview ||
    risky(c) ||
    ['核心规则', '用户偏好'].includes(classify(c)) ||
    /明确要求记住|长期保留|不要删除|未经授权/.test(c.content)
  );
}
export function risky(c: Subject) {
  if (c.verifiedAt) return false;
  return /摄像头|画面|沙发/.test(c.topic) && /认人|那位就是|以后.{0,18}就叫/.test(c.topic + c.content);
}
export function common(a: Subject, b: Subject) {
  const labels = entities(b);
  return entities(a).some((t) => labels.includes(t));
}
export function contradict(a: Subject, b: Subject) {
  const x = a.topic + ' ' + a.content,
    y = b.topic + ' ' + b.content;
  const opposing = (yes: RegExp, no: RegExp) => (yes.test(x) && no.test(y)) || (yes.test(y) && no.test(x));
  if (common(a, b) && opposing(/以后.{0,18}就叫|那位就是/, /不.{0,16}泛化|不能确认|不.{0,10}认出来/)) return true;
  if (common(a, b) && /回位/.test(a.topic) && /回位/.test(b.topic) && opposing(/回位失败/, /已.{0,12}回位|回位成功/))
    return true;
  if (a.topic !== b.topic && (!common(a, b) || computeLexicalConceptOverlap(a.topic, b.topic).sharedTerms < 2)) return false;
  // A shared device name alone says nothing about whether two directives govern the same action.
  if (a.topic !== b.topic) {
    const clashes = (negative: string, positive: string) => {
      const verbs = Array.from(
        negative.matchAll(/(?:禁止|不允许|不要|严禁|不得|从不|不能|不应)(?:再|直接)?([一-龥a-zA-Z]{2,8})/g),
        (m) => m[1]!,
      );
      return verbs.some((verb) =>
        Array.from(positive.matchAll(/(?:必须|总是|默认允许|可以直接|务必)(?:直接)?([一-龥a-zA-Z]{2,8})/g)).some(
          (m) => m[1]!.slice(0, 2) === verb.slice(0, 2),
        ),
      );
    };
    return clashes(x, y) || clashes(y, x);
  }
  return (
    opposing(/禁止|不允许|不要|严禁|不得|从不|不能/, /必须|默认开启|总是|默认允许|可以直接|务必/) ||
    opposing(/默认关闭|已停用/, /默认开启|已启用/)
  );
}
export function sameScope(a: MemoryCard, b: MemoryCard) {
  return normalizeCwd(a.cwd) === normalizeCwd(b.cwd);
}
export function sources(c: MemoryCard) {
  return [...new Set([...(c.sourceMessageIds ?? []), ...(c.sourceMessageId ? [c.sourceMessageId] : [])])];
}
export function taskSources(c: MemoryCard) {
  return [...new Set([...(c.sourceTaskIds ?? []), ...(c.sourceTaskId ? [c.sourceTaskId] : [])])];
}
export function relevance(c: MemoryCard, query: string, lex: number, sim: number) {
  const type = classify(c);
  if (c.pendingReview || risky(c)) return false;
  if (type === '未来意向' || type === '历史事件') {
    const match = entities(c).some((t) => query.toLowerCase().includes(t.toLowerCase()));
    if (!match && !computeLexicalConceptOverlap(query, c.topic).sharedTerms) return false;
  }
  return lex >= 12 || sim >= 0.67;
}
export function historicalSources(cards: MemoryCard[]) {
  const children = new Map<string, MemoryCard[]>();
  for (const c of cards) if (c.supersededBy) children.set(c.supersededBy, [...(children.get(c.supersededBy) ?? []), c]);
  return (card: MemoryCard) => {
    const seen = new Set([card.id]),
      queue = [...(children.get(card.id) ?? [])],
      messages = new Set<string>(card.archivedHints?.messages),
      tasks = new Set<string>(card.archivedHints?.tasks);
    while (queue.length) {
      const c = queue.pop()!;
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      c.archivedHints?.messages.forEach((id) => messages.add(id));
      c.archivedHints?.tasks.forEach((id) => tasks.add(id));
      sources(c).forEach((id) => messages.add(id));
      taskSources(c).forEach((id) => tasks.add(id));
      queue.push(...(children.get(c.id) ?? []));
    }
    sources(card).forEach((id) => messages.delete(id));
    taskSources(card).forEach((id) => tasks.delete(id));
    return { messages: [...messages], tasks: [...tasks] };
  };
}
export function auditCards(cards: MemoryCard[], similarity: (a: string, b: string) => number | undefined, now: number) {
  const issues: Array<{ kind: string; ids: string[]; reason: string; score?: number }> = [];
  const previous = historicalSources(cards);
  const active = cards.filter((c) => !c.supersededBy);
  const ids = new Set(cards.map((c) => c.id));
  const byId = new Map(active.map((c) => [c.id, c]));
  for (const a of cards) {
    if (a.supersededBy) {
      if (!ids.has(a.supersededBy)) issues.push({ kind: '版本断链', ids: [a.id], reason: '历史版本的后继记录已不存在' });
      continue;
    }
    const add = (kind: string, reason: string) => issues.push({ kind, ids: [a.id], reason });
    if (!a.verifiedAt && !a.configCheck?.matches && !sources(a).length && !taskSources(a).length) {
      const hints = previous(a);
      if (a.historicalEvidence) add('已追溯旧版', '找到内容相关的历史依据，仅支持部分内容');
      else if (hints.messages.length + hints.tasks.length) add('历史来源待核', '旧版本有来源线索，需核对是否支持当前内容');
      else add('缺少来源', '没有可直接核对的消息或任务');
    }
    if (a.pendingReview || risky(a)) add('待复核', a.pendingReview || '单次画面称呼不应泛化成长期身份规则');
    if (!a.verifiedAt && classify(a) === '未来意向' && a.pinned) add('待复核', '置顶计划会挤占常用记忆目录');
    if (
      ['实体档案', '环境事实', '操作经验'].includes(classify(a)) &&
      now - (a.configCheck?.at ?? a.verifiedAt ?? a.createdAt) > 30 * 86400000
    )
      add('待验证', '超过 30 天没有确认');
    for (const link of a.synapses ?? []) {
      const b = byId.get(link.targetId);
      if (!b) {
        add('异常关联', '关联目标已不在有效记忆中');
        continue;
      }
      if (a.id > b.id || link.weight < 0.6 || common(a, b)) continue;
      const score = similarity(a.id, b.id);
      if (score !== undefined && score < 0.62)
        issues.push({ kind: '异常关联', ids: [a.id, b.id], score, reason: '强关联缺少共同实体且内容相似度低' });
    }
  }
  for (let i = 0; i < active.length; i++) {
    const a = active[i]!;
    for (let j = i + 1; j < active.length; j++) {
      const b = active[j]!;
      if (a.reviewedPairs?.[b.id] === b.updatedAt || b.reviewedPairs?.[a.id] === a.updatedAt) continue;
      const score = similarity(a.id, b.id);
      const equal = a.content.trim() === b.content.trim();
      const related = a.topic === b.topic || common(a, b);
      if (!related && !equal && (score ?? 0) < 0.84) continue;
      const conflict = contradict(a, b);
      if (
        !conflict &&
        !equal &&
        a.topic !== b.topic &&
        (score ?? 0) < 0.84 &&
        computeLexicalConceptOverlap(a.content, b.content).jaccard < 0.55
      )
        continue;
      issues.push({
        kind: conflict ? '可能冲突' : '重复候选',
        ids: [a.id, b.id],
        score,
        reason:
          (conflict ? '描述可能不一致，请核对时间和适用条件' : equal ? '正文相同' : '主题或内容相近') +
          (sameScope(a, b) ? '' : ' · 跨目录'),
      });
    }
  }
  return { at: now, active: active.length, history: cards.length - active.length, issues };
}
