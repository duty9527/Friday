import { setTimeout as delay } from 'node:timers/promises';
import {
  buildClassifyResponseSchema,
  DEFAULT_CLASSIFY_MODEL,
  DEFAULT_EMBED_DIMENSIONS,
  DEFAULT_EMBED_MODEL,
  DEFAULT_GEMINI_BASE_URL,
  estimateClassifyCostUsd,
  estimateEmbedImageCostUsd,
  INTERACTIONS_API_REVISION,
  OCR_PRIORITY_CATEGORIES,
  OCR_REFINE_SCHEMA,
  PHOTO_CATEGORIES,
  TRASH_FLAG_SET,
} from './constants.mjs';

const QUERY_EMBED_CACHE = new Map();
const MAX_QUERY_EMBED_CACHE = 64;

/**
 * Normalize a configured Google/Gemini base URL to a clean v1beta root.
 * @param {string | undefined} rawBaseUrl
 * @returns {string}
 */
export function normalizeGeminiV1BetaBase(rawBaseUrl) {
  const raw = typeof rawBaseUrl === 'string' ? rawBaseUrl.trim() : '';
  if (!raw) return DEFAULT_GEMINI_BASE_URL;
  const trimmed = raw.replace(/\/+$/, '');
  if (/\/v1beta$/i.test(trimmed)) return trimmed;
  if (/\/v1$/i.test(trimmed)) return `${trimmed.slice(0, -3)}/v1beta`;
  if (/\/v1beta\/(?:interactions|decisions|models)$/i.test(trimmed)) {
    return trimmed.replace(/\/(?:interactions|decisions|models)$/i, '');
  }
  return `${trimmed}/v1beta`;
}

/**
 * Extract final text output from an Interactions API REST payload.
 * @param {any} payload
 * @returns {string}
 */
export function extractInteractionText(payload) {
  if (!payload || typeof payload !== 'object') return '';
  if (typeof payload.output_text === 'string' && payload.output_text.trim()) {
    return payload.output_text.trim();
  }
  if (Array.isArray(payload.steps)) {
    const parts = [];
    for (let i = payload.steps.length - 1; i >= 0; i -= 1) {
      const step = payload.steps[i];
      if (!step || step.type !== 'model_output') continue;
      if (Array.isArray(step.content)) {
        const texts = [];
        for (const item of step.content) {
          if (item && item.type === 'text' && typeof item.text === 'string') {
            texts.push(item.text);
          }
        }
        if (texts.length > 0) {
          parts.unshift(texts.join(''));
          break;
        }
      }
    }
    if (parts.length > 0) return parts.join('').trim();
  }
  if (Array.isArray(payload.outputs)) {
    const texts = [];
    for (const item of payload.outputs) {
      if (item && item.type === 'text' && typeof item.text === 'string') {
        texts.push(item.text);
      }
    }
    if (texts.length > 0) return texts.join('').trim();
  }
  return '';
}

/**
 * Extract token usage from an Interactions API REST payload.
 * @param {any} payload
 * @returns {{ inputTokens: number; outputTokens: number }}
 */
export function extractInteractionUsage(payload) {
  const u = payload?.usage ?? payload?.usage_metadata ?? {};
  const inputTokens = Math.max(0, Math.round(Number(u.total_input_tokens ?? u.prompt_token_count ?? 0) || 0));
  const outRaw = Number(u.total_output_tokens ?? u.candidates_token_count ?? 0) || 0;
  const thoughtRaw = Number(u.total_thought_tokens ?? u.thoughts_token_count ?? 0) || 0;
  const outputTokens = Math.max(0, Math.round(outRaw + thoughtRaw));
  return { inputTokens, outputTokens };
}

/**
 * L2-normalize an embedding vector into Float32Array.
 * @param {number[]} values
 * @returns {Float32Array}
 */
export function l2NormalizeFloat32(values) {
  const arr = new Float32Array(values.length);
  let sumSq = 0;
  for (let i = 0; i < values.length; i += 1) {
    const v = Number(values[i]) || 0;
    arr[i] = v;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (norm > 1e-12) {
    for (let i = 0; i < arr.length; i += 1) {
      arr[i] = arr[i] / norm;
    }
  }
  return arr;
}

/**
 * Strip optional markdown code fences before JSON.parse.
 * @param {string} raw
 * @returns {any}
 */
function parseJsonLoose(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) throw new Error('Empty JSON output from Gemini');
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const candidate = fenced ? fenced[1] : trimmed;
  return JSON.parse(candidate);
}

/**
 * Check whether an HTTP error status is transient and safe to retry.
 * @param {number} status
 * @returns {boolean}
 */
function isRetryableStatus(status) {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

/**
 * Choose the lowest valid thinking_level for a Gemini model.
 * `gemini-3.8-flash` and Gemini 4 models reject `minimal` (HTTP 400) and require at least `low`.
 * @param {string} model
 * @returns {'minimal' | 'low'}
 */
export function resolveDefaultThinkingLevel(model) {
  return /flash-lite/i.test(model) ? 'minimal' : 'low';
}

/**
 * Call Gemini Interactions API with retry + Flex fallback to Standard + thinking_level fallback.
 * @param {{
 *   url: string;
 *   apiKey: string;
 *   body: Record<string, unknown>;
 *   signal?: AbortSignal;
 *   fetchFn?: typeof fetch;
 *   timeoutMs?: number;
 *   maxRetries?: number;
 * }} opts
 */
async function postInteractionWithRetry(opts) {
  const fetchImpl = opts.fetchFn ?? fetch;
  let currentBody = { ...opts.body };
  let effectiveTier = currentBody.service_tier === 'flex' ? 'flex' : 'standard';
  const maxRetries = Math.max(1, opts.maxRetries ?? (effectiveTier === 'flex' ? 5 : 3));
  const timeoutMs = opts.timeoutMs ?? (effectiveTier === 'flex' ? 600_000 : 90_000);
  let adjustedThinking = false;
  let lastError = null;

  for (let attempt = 0; attempt < maxRetries; attempt += 1) {
    if (opts.signal?.aborted) {
      throw new Error('Photo classification aborted');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Gemini API request timed out')), timeoutMs);
    const onExtAbort = () => controller.abort(opts.signal?.reason);
    opts.signal?.addEventListener('abort', onExtAbort, { once: true });

    try {
      const resp = await fetchImpl(opts.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': opts.apiKey,
          'Api-Revision': INTERACTIONS_API_REVISION,
        },
        body: JSON.stringify(currentBody),
        signal: controller.signal,
      });

      const text = await resp.text();
      if (resp.ok) {
        const json = JSON.parse(text);
        return { payload: json, effectiveTier };
      }

      const snippet = text.slice(0, 320);
      lastError = new Error(`Gemini Interactions HTTP ${resp.status}: ${snippet}`);

      // Automatic fallback when a model rejects THINKING_LEVEL_MINIMAL
      if (resp.status === 400 && !adjustedThinking && /THINKING_LEVEL_MINIMAL/i.test(text)) {
        const prevGen = /** @type {Record<string, unknown>} */ (currentBody.generation_config ?? {});
        currentBody = {
          ...currentBody,
          generation_config: { ...prevGen, thinking_level: 'low' },
        };
        adjustedThinking = true;
        continue;
      }

      // Only drop service_tier=flex if API rejects the parameter itself (HTTP 400);
      // on 429/503 keep Flex and retry with backoff so we never silently charge 2x Standard!
      if (effectiveTier === 'flex' && resp.status === 400) {
        const nextBody = { ...currentBody };
        delete nextBody.service_tier;
        currentBody = nextBody;
        effectiveTier = 'standard';
        continue;
      }

      if (!isRetryableStatus(resp.status)) {
        throw lastError;
      }
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (opts.signal?.aborted) throw lastError;
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onExtAbort);
    }

    if (attempt < maxRetries - 1) {
      const baseMs = effectiveTier === 'flex' ? 2500 : 900;
      const maxBackoffMs = effectiveTier === 'flex' ? 30_000 : 8_000;
      const backoffMs = Math.min(maxBackoffMs, baseMs * (2 ** attempt));
      await delay(backoffMs, undefined, { signal: opts.signal }).catch(() => {});
    }
  }

  throw lastError ?? new Error('Gemini Interactions call failed');
}

/**
 * Build Chinese classification prompt with optional EXIF context.
 * @param {readonly string[]} categories
 * @param {{ takenAt?: string | null; locationName?: string | null; cameraModel?: string | null; ext?: string | null; fileName?: string | null }} [metaHint]
 * @returns {string}
 */
function buildClassifyPrompt(categories, metaHint = {}) {
  const metaParts = [];
  if (metaHint.takenAt) metaParts.push(`拍摄时间=${metaHint.takenAt}`);
  if (metaHint.locationName) metaParts.push(`地点=${metaHint.locationName}`);
  if (metaHint.cameraModel) metaParts.push(`设备=${metaHint.cameraModel}`);
  if (metaHint.ext) metaParts.push(`格式=${metaHint.ext}`);
  const metaLine = metaParts.length > 0 ? `\n附加元数据参考：${metaParts.join('，')}。` : '';

  return [
    '你是一位严谨的个人相册整理专家，请分析这张图片并严格按 JSON Schema 输出结构化标注：',
    `1. 主分类（category）必须从以下列表中精确选 1 个：${categories.join('、')}。`,
    '   - 区分指南：单人自拍/肖像选「人物与自拍」，两人及以上亲友/家庭同框选「家人与合影」；猫狗水族等选「宠物动物」；汽车/电摩/电脑手机相机智能家居设备选「车与数码设备」；PPT/白板/书页笔记/代码终端/技术图选「工作与学习资料」；发票/小票/水电账单/快递单/支付订单选「票据与账单」；身份证/护照/驾照/合同/体检医疗报告选「证件与重要文档」；聊天记录/App网页截图/二维码/梗图选「截图与信息备忘」。',
    '2. 标签（tags）：3-8 个简短中文关键词，覆盖具体物体、食物名、景点/建筑特征、活动、天气/时段等，方便自然语言检索。',
    '3. 描述（caption）：20-60 字自然中文描述画面内容。',
    '4. OCR（ocr_text）：若为票据/证件/工作资料/截图或有明显招牌文字，提取关键文字；否则留空字符串。',
    '5. 废片判定（trash_flag）：保持克制，宁缺毋滥。只有明显失焦全糊（blurry）、严重黑屏/白片过曝（exposure）、明显误触拍地板口袋或构图全毁（bad_framing）、过期一次性验证码/取件码/临时无价值截图（temp_screenshot）才标记，其余均标 none。',
    '6. 隐私标记（is_sensitive）：仅当画面包含身份证、护照、驾照、银行卡、病历体检单、合同印章、住址或密码等高敏信息时标 true。',
    '7. 高清 OCR 需求（needs_hd_ocr）：仅当图片含密集小字（发票明细、合同正文、长截图、表格、报告）且当前清晰度难以完整辨认时标 true。',
    metaLine,
  ].filter(Boolean).join('\n');
}

/**
 * Classify a single photo via Gemini Interactions API (`gemini-3.5-flash-lite`),
 * with automatic 2nd-pass medium-resolution OCR refinement when `needs_hd_ocr` is true.
 *
 * @param {{
 *   apiKey: string;
 *   baseUrl?: string;
 *   imageBytes: Buffer;
 *   mimeType?: string;
 *   metaHint?: { takenAt?: string | null; locationName?: string | null; cameraModel?: string | null; ext?: string | null; fileName?: string | null };
 *   model?: string;
 *   serviceTier?: 'standard' | 'flex';
 *   resolution?: 'low' | 'medium' | 'high';
 *   categories?: readonly string[];
 *   enableHdOcrPass?: boolean;
 *   signal?: AbortSignal;
 *   fetchFn?: typeof fetch;
 * }} opts
 */
export async function classifyPhotoWithGemini(opts) {
  const model = (opts.model || DEFAULT_CLASSIFY_MODEL).trim();
  const base = normalizeGeminiV1BetaBase(opts.baseUrl);
  const url = `${base}/interactions`;
  const categories = Array.isArray(opts.categories) && opts.categories.length > 0
    ? opts.categories
    : PHOTO_CATEGORIES;
  const categorySet = new Set(categories);
  const mimeType = opts.mimeType || 'image/jpeg';
  const resolution = opts.resolution || 'low';
  const base64Data = opts.imageBytes.toString('base64');

  const thinkingLevel = resolveDefaultThinkingLevel(model);
  const body = {
    model,
    store: false,
    ...(opts.serviceTier === 'flex' ? { service_tier: 'flex' } : {}),
    generation_config: {
      temperature: 0.1,
      thinking_level: thinkingLevel,
    },
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: buildClassifyResponseSchema(categories),
    },
    input: [
      {
        type: 'image',
        data: base64Data,
        mime_type: mimeType,
        resolution,
      },
      {
        type: 'text',
        text: buildClassifyPrompt(categories, opts.metaHint),
      },
    ],
  };

  const first = await postInteractionWithRetry({
    url,
    apiKey: opts.apiKey,
    body,
    signal: opts.signal,
    fetchFn: opts.fetchFn,
  });

  const parsed = parseJsonLoose(extractInteractionText(first.payload));
  const usage1 = extractInteractionUsage(first.payload);
  let totalInputTokens = usage1.inputTokens;
  let totalOutputTokens = usage1.outputTokens;
  let effectiveTier = first.effectiveTier;
  let finalResolution = resolution;

  const rawCategory = typeof parsed?.category === 'string' ? parsed.category.trim() : '';
  const category = categorySet.has(rawCategory) ? rawCategory : '其他';
  const tags = Array.isArray(parsed?.tags)
    ? [...new Set(parsed.tags.map(t => String(t).trim()).filter(Boolean))].slice(0, 8)
    : [];
  const caption = typeof parsed?.caption === 'string' ? parsed.caption.trim().slice(0, 240) : '';
  let ocrText = typeof parsed?.ocr_text === 'string' ? parsed.ocr_text.trim().slice(0, 1200) : '';
  const qualityScore = Math.max(1, Math.min(5, Math.round(Number(parsed?.quality_score) || 3)));
  const rawTrash = typeof parsed?.trash_flag === 'string' ? parsed.trash_flag.trim() : 'none';
  const trashFlag = TRASH_FLAG_SET.has(rawTrash) ? rawTrash : 'none';
  const trashReason = trashFlag === 'none'
    ? ''
    : (typeof parsed?.trash_reason === 'string' ? parsed.trash_reason.trim().slice(0, 160) : '');
  let isSensitive = Boolean(parsed?.is_sensitive) || category === '证件与重要文档';
  const needsHdOcr = Boolean(parsed?.needs_hd_ocr);

  // Automatic 2nd-pass medium-res OCR for dense receipts/documents/work slides/screenshots
  if (
    opts.enableHdOcrPass !== false
    && resolution === 'low'
    && needsHdOcr
    && OCR_PRIORITY_CATEGORIES.has(category)
  ) {
    try {
      const hdBody = {
        model,
        store: false,
        ...(effectiveTier === 'flex' ? { service_tier: 'flex' } : {}),
        generation_config: {
          temperature: 0.0,
          thinking_level: thinkingLevel,
        },
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: OCR_REFINE_SCHEMA,
        },
        input: [
          {
            type: 'image',
            data: base64Data,
            mime_type: mimeType,
            resolution: 'medium',
          },
          {
            type: 'text',
            text: '请仔细辨认这张图片中的清晰文字内容，准确提取关键信息（如标题、日期、金额、商家、单号、要点等，不超过600字），并判断其中是否包含身份证号、银行卡、病历、合同或密码等敏感隐私。',
          },
        ],
      };
      const second = await postInteractionWithRetry({
        url,
        apiKey: opts.apiKey,
        body: hdBody,
        signal: opts.signal,
        fetchFn: opts.fetchFn,
        maxRetries: 2,
      });
      const parsed2 = parseJsonLoose(extractInteractionText(second.payload));
      const usage2 = extractInteractionUsage(second.payload);
      totalInputTokens += usage2.inputTokens;
      totalOutputTokens += usage2.outputTokens;
      finalResolution = 'medium';
      if (typeof parsed2?.ocr_text === 'string' && parsed2.ocr_text.trim().length > ocrText.length) {
        ocrText = parsed2.ocr_text.trim().slice(0, 1500);
      }
      if (parsed2?.is_sensitive) {
        isSensitive = true;
      }
    } catch {
      // Keep 1st-pass result if HD OCR pass transiently fails
    }
  }

  const estimatedCostUsd = estimateClassifyCostUsd(
    model,
    totalInputTokens,
    totalOutputTokens,
    effectiveTier === 'flex' ? 'flex' : 'standard',
  );

  return {
    category,
    tags,
    caption,
    ocrText,
    qualityScore,
    trashFlag,
    trashReason,
    isSensitive,
    model,
    serviceTier: effectiveTier,
    resolution: finalResolution,
    inputTokens: totalInputTokens,
    outputTokens: totalOutputTokens,
    estimatedCostUsd,
  };
}

/**
 * Call Gemini embedContent REST API with retry.
 * @param {{
 *   apiKey: string;
 *   baseUrl?: string;
 *   model?: string;
 *   dimensions?: number;
 *   parts: Array<Record<string, unknown>>;
 *   signal?: AbortSignal;
 *   fetchFn?: typeof fetch;
 * }} opts
 * @returns {Promise<Float32Array>}
 */
async function callEmbedContent(opts) {
  const fetchImpl = opts.fetchFn ?? fetch;
  const model = (opts.model || DEFAULT_EMBED_MODEL).trim();
  const dimensions = Math.max(128, Math.min(3072, Math.round(Number(opts.dimensions) || DEFAULT_EMBED_DIMENSIONS)));
  const base = normalizeGeminiV1BetaBase(opts.baseUrl);
  const url = `${base}/models/${encodeURIComponent(model)}:embedContent`;

  const body = {
    content: { parts: opts.parts },
    outputDimensionality: dimensions,
  };

  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (opts.signal?.aborted) throw new Error('Embedding aborted');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Gemini embedContent timed out')), 45_000);
    const onExtAbort = () => controller.abort(opts.signal?.reason);
    opts.signal?.addEventListener('abort', onExtAbort, { once: true });
    try {
      const resp = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': opts.apiKey,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await resp.text();
      if (resp.ok) {
        const json = JSON.parse(text);
        const values = json?.embedding?.values ?? json?.embeddings?.[0]?.values;
        if (!Array.isArray(values) || values.length === 0) {
          throw new Error('Empty embedding vector returned by Gemini');
        }
        return l2NormalizeFloat32(values);
      }
      lastError = new Error(`Gemini embedContent HTTP ${resp.status}: ${text.slice(0, 280)}`);
      if (!isRetryableStatus(resp.status)) throw lastError;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (opts.signal?.aborted) throw lastError;
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onExtAbort);
    }
    if (attempt < 2) {
      await delay(800 * (2 ** attempt), undefined, { signal: opts.signal }).catch(() => {});
    }
  }
  throw lastError ?? new Error('Gemini embedContent failed');
}

/**
 * Generate a normalized multimodal image embedding via `gemini-embedding-2`.
 * @param {{
 *   apiKey: string;
 *   baseUrl?: string;
 *   imageBytes: Buffer;
 *   mimeType?: string;
 *   model?: string;
 *   dimensions?: number;
 *   signal?: AbortSignal;
 *   fetchFn?: typeof fetch;
 * }} opts
 */
export async function embedImageWithGemini(opts) {
  const vector = await callEmbedContent({
    apiKey: opts.apiKey,
    baseUrl: opts.baseUrl,
    model: opts.model,
    dimensions: opts.dimensions,
    parts: [
      {
        inline_data: {
          mime_type: opts.mimeType || 'image/jpeg',
          data: opts.imageBytes.toString('base64'),
        },
      },
    ],
    signal: opts.signal,
    fetchFn: opts.fetchFn,
  });
  return {
    vector,
    model: (opts.model || DEFAULT_EMBED_MODEL).trim(),
    estimatedCostUsd: estimateEmbedImageCostUsd(1),
  };
}

/**
 * Generate a normalized text query embedding in the same multimodal space as images, with LRU cache.
 * @param {{
 *   apiKey: string;
 *   baseUrl?: string;
 *   text: string;
 *   model?: string;
 *   dimensions?: number;
 *   signal?: AbortSignal;
 *   fetchFn?: typeof fetch;
 * }} opts
 * @returns {Promise<Float32Array>}
 */
export async function embedTextQueryWithGemini(opts) {
  const cleanText = String(opts.text ?? '').trim();
  const model = (opts.model || DEFAULT_EMBED_MODEL).trim();
  const dimensions = Math.max(128, Math.min(3072, Math.round(Number(opts.dimensions) || DEFAULT_EMBED_DIMENSIONS)));
  const cacheKey = `${model}:${dimensions}:${cleanText}`;
  const cached = QUERY_EMBED_CACHE.get(cacheKey);
  if (cached) {
    QUERY_EMBED_CACHE.delete(cacheKey);
    QUERY_EMBED_CACHE.set(cacheKey, cached);
    return cached;
  }

  const vector = await callEmbedContent({
    apiKey: opts.apiKey,
    baseUrl: opts.baseUrl,
    model,
    dimensions,
    parts: [{ text: cleanText }],
    signal: opts.signal,
    fetchFn: opts.fetchFn,
  });

  QUERY_EMBED_CACHE.set(cacheKey, vector);
  while (QUERY_EMBED_CACHE.size > MAX_QUERY_EMBED_CACHE) {
    const oldest = QUERY_EMBED_CACHE.keys().next().value;
    if (oldest !== undefined) QUERY_EMBED_CACHE.delete(oldest);
    else break;
  }
  return vector;
}
