import { DEFAULT_GEMINI_DECISION_BASE_URL } from './decision.js';

export interface BlogResearchSource {
  title: string;
  url: string;
  snippet: string;
  via: 'google_search' | 'wikipedia' | 'github' | 'web_fetch';
}

export interface BlogResearchDossier {
  queries: string[];
  summary: string;
  sources: BlogResearchSource[];
  usedEngines: string[];
  researchedAt: string;
}

export interface BlogResearchOptions {
  topic: string;
  queries: string[];
  googleCredentials?: { apiKey: string; baseUrl?: string };
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  maxSources?: number;
}

const GROUNDING_MODELS = ['gemini-4-carbon', 'gemini-2.5-flash'] as const;

function isPrivateOrReservedIpv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4 || !parts.every(p => /^\d{1,3}$/.test(p))) return false;
  const nums = parts.map(Number);
  if (nums.some(n => n < 0 || n > 255)) return false;
  const [a, b] = nums as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

export function isSafePublicHttpUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  if (!host) return false;
  if (
    host === 'localhost'
    || host === '0.0.0.0'
    || host === '::1'
    || host === '[::1]'
    || host.endsWith('.local')
    || host.endsWith('.internal')
    || host.endsWith('.localhost')
  ) {
    return false;
  }
  if (isPrivateOrReservedIpv4(host)) return false;
  if (host.startsWith('fe80:') || host.startsWith('[fe80:') || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('[fc') || host.startsWith('[fd')) {
    return false;
  }
  return true;
}

function combineSignals(parent: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return parent ? AbortSignal.any([parent, timeout]) : timeout;
}

function normalizeQueries(topic: string, rawQueries: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const q of [...rawQueries, topic]) {
    const clean = String(q ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!clean || seen.has(clean.toLowerCase())) continue;
    seen.add(clean.toLowerCase());
    out.push(clean);
    if (out.length >= 4) break;
  }
  return out;
}

function deduplicateSources(sources: readonly BlogResearchSource[], limit: number): BlogResearchSource[] {
  const byUrl = new Map<string, BlogResearchSource>();
  for (const src of sources) {
    if (!src.url || !isSafePublicHttpUrl(src.url)) continue;
    const key = src.url.trim();
    const existing = byUrl.get(key);
    if (!existing) {
      byUrl.set(key, {
        title: (src.title || key).replace(/\s+/g, ' ').trim().slice(0, 160),
        url: key,
        snippet: src.snippet.replace(/\s+/g, ' ').trim().slice(0, 500),
        via: src.via,
      });
    } else if (!existing.snippet && src.snippet) {
      existing.snippet = src.snippet.replace(/\s+/g, ' ').trim().slice(0, 500);
    }
    if (byUrl.size >= limit) break;
  }
  return [...byUrl.values()];
}

async function runGeminiSearchGrounding(input: {
  topic: string;
  queries: string[];
  credentials: { apiKey: string; baseUrl?: string };
  signal?: AbortSignal;
  fetchImpl: typeof fetch;
}): Promise<{ summary: string; queries: string[]; sources: BlogResearchSource[] } | undefined> {
  const baseUrl = (input.credentials.baseUrl || DEFAULT_GEMINI_DECISION_BASE_URL).replace(/\/+$/, '');
  const researchPrompt = [
    `请围绕以下博客主题进行实时联网检索调研，提炼出最新事实、关键工程实践、数据/基准表现、争议与不同视角（使用中文输出清晰、紧凑的研究摘要，避免空话）：`,
    `主题：${input.topic}`,
    `调研关键词：\n${input.queries.map((q, i) => `${i + 1}. ${q}`).join('\n')}`,
    `请重点提供具体技术细节、发布时间节点、优缺点权衡与有价值的参考线索。`,
  ].join('\n\n');

  for (const model of GROUNDING_MODELS) {
    input.signal?.throwIfAborted();
    try {
      const res = await input.fetchImpl(`${baseUrl}/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': input.credentials.apiKey,
        },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: researchPrompt }] }],
          tools: [{ google_search: {} }],
          generationConfig: { temperature: 0.2 },
        }),
        signal: combineSignals(input.signal, 25_000),
      });
      if (!res.ok) continue;

      const data = await res.json() as {
        candidates?: Array<{
          content?: { parts?: Array<{ text?: string }> };
          groundingMetadata?: {
            webSearchQueries?: unknown[];
            groundingChunks?: Array<{ web?: { uri?: string; title?: string } }>;
            groundingSupports?: Array<{ segment?: { text?: string }; groundingChunkIndices?: number[] }>;
          };
        }>;
      };
      const candidate = data.candidates?.[0];
      const summary = (candidate?.content?.parts ?? [])
        .map(p => (typeof p.text === 'string' ? p.text : ''))
        .join('\n')
        .trim();

      const meta = candidate?.groundingMetadata;
      const webQueries = Array.isArray(meta?.webSearchQueries)
        ? meta.webSearchQueries.map(q => String(q ?? '').trim()).filter(Boolean)
        : [];

      const chunkSnippets = new Map<number, string>();
      for (const sup of meta?.groundingSupports ?? []) {
        const segText = sup.segment?.text?.trim();
        if (!segText) continue;
        for (const idx of sup.groundingChunkIndices ?? []) {
          if (!chunkSnippets.has(idx)) chunkSnippets.set(idx, segText);
        }
      }

      const rawChunks = meta?.groundingChunks ?? [];
      const sources: BlogResearchSource[] = [];
      for (let i = 0; i < rawChunks.length; i++) {
        const web = rawChunks[i]?.web;
        const uri = typeof web?.uri === 'string' ? web.uri.trim() : '';
        if (!uri || !isSafePublicHttpUrl(uri)) continue;
        const title = typeof web?.title === 'string' && web.title.trim() ? web.title.trim() : uri;
        sources.push({
          title,
          url: uri,
          snippet: chunkSnippets.get(i) ?? '',
          via: 'google_search',
        });
      }

      if (summary || sources.length > 0) {
        return { summary, queries: webQueries, sources };
      }
    } catch (err) {
      if (input.signal?.aborted) throw err;
    }
  }
  return undefined;
}

async function searchWikipediaLang(
  lang: 'zh' | 'en',
  query: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<BlogResearchSource[]> {
  const endpoint = `https://${lang}.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(query)}&limit=3&namespace=0&format=json`;
  const res = await fetchImpl(endpoint, {
    headers: { 'User-Agent': 'friday-agent-blog-researcher/1.0' },
    signal: combineSignals(signal, 8_000),
  });
  if (!res.ok) return [];
  const json = await res.json() as unknown;
  if (!Array.isArray(json) || json.length < 4) return [];
  const titles = Array.isArray(json[1]) ? json[1] : [];
  const descriptions = Array.isArray(json[2]) ? json[2] : [];
  const urls = Array.isArray(json[3]) ? json[3] : [];
  const out: BlogResearchSource[] = [];
  for (let i = 0; i < urls.length; i++) {
    const url = String(urls[i] ?? '').trim();
    const title = String(titles[i] ?? '').trim();
    const snippet = String(descriptions[i] ?? '').trim();
    if (!url || !isSafePublicHttpUrl(url)) continue;
    out.push({
      title: title ? `${title} - Wikipedia` : url,
      url,
      snippet,
      via: 'wikipedia',
    });
  }
  return out;
}

async function searchGithubRepos(
  query: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<BlogResearchSource[]> {
  const endpoint = `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&sort=stars&per_page=3`;
  const res = await fetchImpl(endpoint, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'friday-agent-blog-researcher/1.0',
    },
    signal: combineSignals(signal, 8_000),
  });
  if (!res.ok) return [];
  const json = await res.json() as {
    items?: Array<{
      full_name?: string;
      html_url?: string;
      description?: string;
      stargazers_count?: number;
    }>;
  };
  const out: BlogResearchSource[] = [];
  for (const item of json.items ?? []) {
    const url = typeof item.html_url === 'string' ? item.html_url.trim() : '';
    if (!url || !isSafePublicHttpUrl(url)) continue;
    const stars = typeof item.stargazers_count === 'number' ? ` (★${item.stargazers_count})` : '';
    out.push({
      title: `${item.full_name ?? url}${stars}`,
      url,
      snippet: typeof item.description === 'string' ? item.description.trim() : '',
      via: 'github',
    });
  }
  return out;
}

async function runOpenSourceSearch(input: {
  queries: string[];
  signal?: AbortSignal;
  fetchImpl: typeof fetch;
}): Promise<BlogResearchSource[]> {
  const firstQueries = input.queries.slice(0, 2);
  const tasks: Array<Promise<BlogResearchSource[]>> = [];
  for (const q of firstQueries) {
    tasks.push(searchWikipediaLang('zh', q, input.fetchImpl, input.signal).catch(() => []));
    tasks.push(searchWikipediaLang('en', q, input.fetchImpl, input.signal).catch(() => []));
  }
  if (firstQueries[0]) {
    tasks.push(searchGithubRepos(firstQueries[0], input.fetchImpl, input.signal).catch(() => []));
  }
  const settled = await Promise.all(tasks);
  return settled.flat();
}

export async function fetchPublicUrlSnippet(
  url: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<string | undefined> {
  if (!isSafePublicHttpUrl(url)) return undefined;
  try {
    const res = await fetchImpl(url, {
      redirect: 'error',
      headers: { 'User-Agent': 'friday-agent-blog-researcher/1.0' },
      signal: combineSignals(signal, 8_000),
    });
    if (!res.ok) return undefined;
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    if (!contentType.includes('text/') && !contentType.includes('json')) return undefined;
    const reader = res.body?.getReader();
    if (!reader) {
      const text = await res.text();
      return stripHtmlToSnippet(text);
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    const maxBytes = 128 * 1024;
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      total += value.byteLength;
    }
    await reader.cancel().catch(() => {});
    const raw = Buffer.concat(chunks).toString('utf8');
    return stripHtmlToSnippet(raw);
  } catch {
    return undefined;
  }
}

function stripHtmlToSnippet(raw: string): string {
  return raw
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 2000);
}

export async function conductBlogResearch(options: BlogResearchOptions): Promise<BlogResearchDossier> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxSources = Math.max(1, Math.min(16, options.maxSources ?? 8));
  const queries = normalizeQueries(options.topic, options.queries);
  const collectedSources: BlogResearchSource[] = [];
  const usedEngines: string[] = [];
  const summaryParts: string[] = [];

  if (options.googleCredentials?.apiKey) {
    try {
      const geminiRes = await runGeminiSearchGrounding({
        topic: options.topic,
        queries,
        credentials: options.googleCredentials,
        signal: options.signal,
        fetchImpl,
      });
      if (geminiRes) {
        usedEngines.push('google_search');
        if (geminiRes.summary) summaryParts.push(geminiRes.summary);
        for (const q of geminiRes.queries) {
          if (!queries.includes(q) && queries.length < 6) queries.push(q);
        }
        collectedSources.push(...geminiRes.sources);
      }
    } catch (err) {
      if (options.signal?.aborted) throw err;
    }
  }

  if (collectedSources.length < 2 && queries.length > 0) {
    try {
      const openSources = await runOpenSourceSearch({
        queries,
        signal: options.signal,
        fetchImpl,
      });
      if (openSources.length > 0) {
        for (const src of openSources) {
          if (!usedEngines.includes(src.via)) usedEngines.push(src.via);
        }
        collectedSources.push(...openSources);
      }
    } catch (err) {
      if (options.signal?.aborted) throw err;
    }
  }

  const dedupedSources = deduplicateSources(collectedSources, maxSources);
  if (summaryParts.length === 0 && dedupedSources.length > 0) {
    summaryParts.push(
      dedupedSources
        .map(s => `- ${s.title}${s.snippet ? `：${s.snippet}` : ''}`)
        .join('\n'),
    );
  }

  return {
    queries,
    summary: summaryParts.join('\n\n').slice(0, 6000),
    sources: dedupedSources,
    usedEngines,
    researchedAt: new Date().toISOString(),
  };
}
