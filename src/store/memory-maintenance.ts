import type { MemoryCard, PluginView } from '../view.js';
import { classify, contradict, entities, protectedCard, sameScope, sources, taskSources } from './memory-policy.js';

export const day = 86400000;
export function retain(c: MemoryCard) {
  return (
    protectedCard(c) ||
    !!c.confirmations ||
    !!c.verifiedAt ||
    /(记住|牢记|永久保留|长期记忆|始终遵守)/.test(c.topic + c.content)
  );
}

// Whitespace between tokens and punctuation can change numbers, paths and negation.
const normalize = (text: string) => text.trim();
export function compatible(a: MemoryCard, b: MemoryCard) {
  if (
    a.reviewedPairs ||
    b.reviewedPairs ||
    retain(a) ||
    retain(b) ||
    !sameScope(a, b) ||
    classify(a) !== classify(b) ||
    contradict(a, b)
  )
    return false;
  if (new Set([...a.tags, ...b.tags]).size > 16) return false;
  const x = normalize(a.content),
    y = normalize(b.content);
  const sameTopic = normalize(a.topic) === normalize(b.topic);
  if (x === y) return sameTopic;
  if (!sameTopic || Math.min(x.length, y.length) < 12) return false;
  // A whole, unchanged paragraph may be absorbed. Never discard a condition based on cosine alone.
  const [short, long] = x.length < y.length ? [x, y] : [y, x];
  return (
    long.split(/\n+/).some((p) => p.trim() === short) &&
    long.length <= 8192 &&
    !/改为|改成|不再|取消|作废|停用|例外|除外|但是|仅限|授权|禁止|撤销|过期/.test(long)
  );
}

export function messageKey(text: string) {
  return text
    .trim()
    .replace(/^(?:请)?(?:帮我)?(?:记住|记一下|记下来)[：:，,\s]*/, '')
    .replace(/[。！]$/, '')
    .trim();
}
export function configEvidence(c: MemoryCard, plugins: PluginView[]) {
  const match = c.content.trim().match(/^插件\s*([a-z0-9_-]+)\s*(?:已|状态为)?(启用|禁用|关闭|开启)[。.]?$/i);
  if (!match) return;
  const plugin = plugins.find((p) => p.name === match[1]);
  if (!plugin || plugin.enabled === undefined) return;
  return { name: plugin.name, enabled: plugin.enabled, matches: plugin.enabled === ['启用', '开启'].includes(match[2]!) };
}

export function historyPlans(cards: MemoryCard[], now: number, excluded: Set<string>) {
  const byId = new Map(cards.map((c) => [c.id, c]));
  const families = new Map<MemoryCard, MemoryCard[]>();
  const orphan: MemoryCard[] = [];
  for (const c of cards) {
    if (!c.supersededBy) continue;
    let root: MemoryCard | undefined = c;
    const seen = new Set<string>();
    while (root?.supersededBy && !seen.has(root.id)) {
      seen.add(root.id);
      root = byId.get(root.supersededBy);
    }
    if (!root || root.supersededBy) {
      if (!retain(c) && !excluded.has(c.id)) orphan.push(c);
      continue;
    }
    const group = families.get(root) ?? [];
    group.push(c);
    families.set(root, group);
  }
  const plans: { remove: MemoryCard[]; rewrite: MemoryCard[] }[] = [];
  for (const [root, group] of families) {
    if (retain(root) || excluded.has(root.id)) continue;
    group.sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt);
    const key = (c: MemoryCard) => JSON.stringify([c.cwd, c.topic, c.content, c.tags, c.category, c.entities]);
    const seen = new Set([key(root)]);
    let keep = 0;
    const remove = group.filter((c) => {
      if (retain(c) || excluded.has(c.id)) return false;
      if (seen.has(key(c)) || now - c.updatedAt > 30 * day || keep >= 3) return true;
      seen.add(key(c));
      keep++;
      return false;
    });
    if (!remove.length) continue;
    const gone = new Set(remove.map((c) => c.id));
    const remaining = [root, ...group.filter((c) => !gone.has(c.id))];
    const rewrite: MemoryCard[] = [];
    const next = new Map<string, string>();
    for (const c of remaining) {
      let id = c.supersededBy;
      while (id && gone.has(id)) id = byId.get(id)?.supersededBy;
      if (id) next.set(c.id, id);
    }
    for (const c of remaining) {
      const parents = remaining.filter((p) => next.get(p.id) === c.id).map((p) => p.id);
      const changed =
        c.supersededBy !== next.get(c.id) ||
        !!(c.supersedes && gone.has(c.supersedes)) ||
        c.predecessors?.some((id) => gone.has(id));
      if (!changed && c !== root) continue;
      const card = { ...c, supersededBy: next.get(c.id), predecessors: parents, supersedes: parents[0] };
      if (c === root) {
        card.archivedHints = {
          messages: [
            ...new Set([
              ...(root.archivedHints?.messages ?? []),
              ...remove.flatMap((p) => [...sources(p), ...(p.archivedHints?.messages ?? [])]),
            ]),
          ],
          tasks: [
            ...new Set([
              ...(root.archivedHints?.tasks ?? []),
              ...remove.flatMap((p) => [...taskSources(p), ...(p.archivedHints?.tasks ?? [])]),
            ]),
          ],
        };
      }
      rewrite.push(card);
    }
    plans.push({ remove, rewrite });
  }
  // Only detached leaves can be archived without creating a new dangling pointer.
  for (const c of orphan) if (!cards.some((p) => p.supersededBy === c.id)) plans.push({ remove: [c], rewrite: [] });
  return plans;
}

export function mergedEntities(a: MemoryCard, b: MemoryCard) {
  return [...new Set([...entities(a), ...entities(b)])];
}
