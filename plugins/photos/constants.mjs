import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const PHOTO_CATEGORIES = Object.freeze([
  '人物与自拍',
  '家人与合影',
  '风景与旅行',
  '美食饮品',
  '宠物动物',
  '车与数码设备',
  '生活日常',
  '工作与学习资料',
  '票据与账单',
  '证件与重要文档',
  '截图与信息备忘',
  '其他',
]);

export const PHOTO_CATEGORY_SET = new Set(PHOTO_CATEGORIES);

export const OCR_PRIORITY_CATEGORIES = new Set([
  '工作与学习资料',
  '票据与账单',
  '证件与重要文档',
  '截图与信息备忘',
]);

export const TRASH_FLAGS = Object.freeze([
  'none',
  'blurry',
  'exposure',
  'bad_framing',
  'temp_screenshot',
  'duplicate_low_value',
]);

export const TRASH_FLAG_SET = new Set(TRASH_FLAGS);

export const TRASH_FLAG_LABELS = Object.freeze({
  none: '正常',
  blurry: '模糊/抖动',
  exposure: '过曝/欠曝',
  bad_framing: '构图差/闭眼/误拍',
  temp_screenshot: '临时无用截图',
  duplicate_low_value: '低价值重复图',
});

export const SUPPORTED_IMAGE_EXTS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.heic',
  '.heif',
  '.webp',
  '.dng',
]);

export const LIVE_VIDEO_EXTS = ['.mov', '.MOV', '.mp4', '.MP4'];

export const DEFAULT_CLASSIFY_MODEL = 'gemini-3.5-flash-lite';
export const DEFAULT_EMBED_MODEL = 'gemini-embedding-2';
export const DEFAULT_EMBED_DIMENSIONS = 768;
export const DEFAULT_SERVICE_TIER = 'standard';
export const DEFAULT_CONCURRENCY = 4;
export const DEFAULT_THUMB_MAX_EDGE = 768;
export const DEFAULT_THUMB_QUALITY = 82;
export const DEFAULT_PREVIEW_MAX_EDGE = 1600;
export const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
export const INTERACTIONS_API_REVISION = '2026-05-20';
export const PHOTO_ID_RE = /^[a-f0-9]{16,32}$/i;
export const STREAM_SECRET_HEX_RE = /^[a-f0-9]{64}$/i;
export const SIGNED_URL_TTL_SEC = 6 * 3600;

/**
 * USD pricing per 1M tokens (Paid Tier) for cost transparency.
 */
export const MODEL_PRICING_USD = Object.freeze({
  'gemini-3.5-flash-lite': {
    standard: { inputPer1M: 0.30, outputPer1M: 2.50 },
    flex: { inputPer1M: 0.15, outputPer1M: 1.25 },
  },
  'gemini-3.8-flash': {
    // Introductory pricing through Dec 31, 2026 ($0.75/$3.75), standard ($1.50/$7.50) from Jan 1, 2027
    promoStandard: { inputPer1M: 0.75, outputPer1M: 3.75 },
    promoFlex: { inputPer1M: 0.375, outputPer1M: 1.875 },
    standard: { inputPer1M: 1.50, outputPer1M: 7.50 },
    flex: { inputPer1M: 0.75, outputPer1M: 3.75 },
  },
  'gemini-4-hydrogen': {
    standard: { inputPer1M: 1.50, outputPer1M: 7.50 },
    flex: { inputPer1M: 0.75, outputPer1M: 3.75 },
  },
  'gemini-helium': {
    standard: { inputPer1M: 0.50, outputPer1M: 3.00 },
    flex: { inputPer1M: 0.25, outputPer1M: 1.50 },
  },
  'gemini-embedding-2': {
    imageStandardPerItem: 0.00012,
    imageBatchPerItem: 0.00006,
    textInputPer1M: 0.20,
  },
});

/**
 * @param {string} model
 * @param {number} inputTokens
 * @param {number} outputTokens
 * @param {'standard' | 'flex'} serviceTier
 * @returns {number}
 */
export function estimateClassifyCostUsd(model, inputTokens, outputTokens, serviceTier = 'standard') {
  let tier;
  if (model === 'gemini-3.8-flash') {
    const isPromo = Date.now() < Date.UTC(2027, 0, 1);
    const t38 = MODEL_PRICING_USD['gemini-3.8-flash'];
    tier = serviceTier === 'flex'
      ? (isPromo ? t38.promoFlex : t38.flex)
      : (isPromo ? t38.promoStandard : t38.standard);
  } else if (model === 'gemini-4-hydrogen') {
    const t4 = MODEL_PRICING_USD['gemini-4-hydrogen'];
    tier = serviceTier === 'flex' ? t4.flex : t4.standard;
  } else if (model === 'gemini-helium') {
    const th = MODEL_PRICING_USD['gemini-helium'];
    tier = serviceTier === 'flex' ? th.flex : th.standard;
  } else {
    const tLite = MODEL_PRICING_USD['gemini-3.5-flash-lite'];
    tier = serviceTier === 'flex' ? tLite.flex : tLite.standard;
  }
  const inCost = (Math.max(0, Number(inputTokens) || 0) / 1_000_000) * tier.inputPer1M;
  const outCost = (Math.max(0, Number(outputTokens) || 0) / 1_000_000) * tier.outputPer1M;
  return Number((inCost + outCost).toFixed(7));
}

/**
 * @param {number} imageCount
 * @returns {number}
 */
export function estimateEmbedImageCostUsd(imageCount = 1) {
  return Number((Math.max(0, Number(imageCount) || 0) * MODEL_PRICING_USD['gemini-embedding-2'].imageStandardPerItem).toFixed(7));
}

/**
 * @param {string} homeDir
 * @returns {string}
 */
export function resolveDefaultPhotosDir(homeDir) {
  if (existsSync('/mnt/photos/photos')) return '/mnt/photos/photos';
  return join(resolve(homeDir), 'photos');
}

/**
 * Store SQLite DB & thumbnail cache off the small root disk whenever /mnt/data is available.
 * @param {string} pluginDataDir
 * @returns {string}
 */
export function resolveDefaultDataRoot(pluginDataDir) {
  if (existsSync('/mnt/data')) return '/mnt/data/friday-photos';
  return resolve(pluginDataDir);
}

/**
 * Place soft-trash on the same partition as /mnt/photos so rename() is atomic and instant.
 * @param {string} photosDir
 * @param {string} dataRoot
 * @returns {string}
 */
export function resolveDefaultTrashDir(photosDir, dataRoot) {
  const cleanPhotos = resolve(photosDir);
  if (cleanPhotos === '/mnt/photos/photos' || cleanPhotos.startsWith('/mnt/photos/')) {
    return '/mnt/photos/.friday-trash';
  }
  return join(resolve(dataRoot), 'trash');
}

/**
 * Build strict JSON Schema for Gemini Interactions API structured output.
 * @param {readonly string[]} categories
 */
export function buildClassifyResponseSchema(categories = PHOTO_CATEGORIES) {
  const validCategories = Array.isArray(categories) && categories.length > 0
    ? [...categories]
    : [...PHOTO_CATEGORIES];
  return {
    type: 'object',
    properties: {
      category: {
        type: 'string',
        enum: validCategories,
        description: '最匹配的一个主分类，必须严格从枚举列表中选择。',
      },
      tags: {
        type: 'array',
        items: { type: 'string' },
        minItems: 2,
        maxItems: 8,
        description: '3到8个精炼的中文语义标签（场景、主体、物体、氛围、食物名、事件等），不要重复主分类名。',
      },
      caption: {
        type: 'string',
        description: '一句简洁自然的中文图片描述（20-60字），突出画面主体、动作、环境与特征，便于日后自然语言搜图。',
      },
      ocr_text: {
        type: 'string',
        description: '如果图片是票据/账单/证件/文档/白板/PPT/截图或含关键文字，提取其中关键可读文本（不超过300字）；普通风景/人像无关键文字时返回空字符串。',
      },
      quality_score: {
        type: 'integer',
        minimum: 1,
        maximum: 5,
        description: '画面综合质量评分：5=构图清晰出片，4=良好正常，3=一般可用，2=明显瑕疵（偏糊/过暗/杂乱），1=严重废片（全糊/黑屏/误触/无价值临时截图）。',
      },
      trash_flag: {
        type: 'string',
        enum: [...TRASH_FLAGS],
        description: '废片判定：none=正常保留；blurry=明显模糊抖动失焦；exposure=严重过曝或漆黑欠曝；bad_framing=误拍地面口袋/严重闭眼歪斜/主体裁切失败；temp_screenshot=过期的验证码/取件码/临时群聊/一次性无保存价值截图；duplicate_low_value=极低信息量随手误拍。对有纪念价值的照片宁可标 none，不要误杀。',
      },
      trash_reason: {
        type: 'string',
        description: '当 trash_flag 不为 none 时，用一句简短中文说明原因；为 none 时返回空字符串。',
      },
      is_sensitive: {
        type: 'boolean',
        description: '是否包含高敏感隐私内容（如身份证/护照/驾照/银行卡/病历体检单/合同印章/详细家庭住址或密码明文）。',
      },
      needs_hd_ocr: {
        type: 'boolean',
        description: '如果图片包含密集小字（如发票明细、合同正文、体检报告、密密麻麻的表格或聊天长截图）且当前低清图难以看清全部关键文字，设为 true，否则 false。',
      },
    },
    required: [
      'category',
      'tags',
      'caption',
      'ocr_text',
      'quality_score',
      'trash_flag',
      'trash_reason',
      'is_sensitive',
      'needs_hd_ocr',
    ],
    additionalProperties: false,
  };
}

/**
 * Schema for 2nd-pass medium-resolution OCR refinement when needs_hd_ocr is true.
 */
export const OCR_REFINE_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    ocr_text: {
      type: 'string',
      description: '准确提取图片中全部关键可读文字（如商家/金额/日期/单号/标题/要点，不超过600字）。',
    },
    is_sensitive: {
      type: 'boolean',
      description: '看清文字后再次确认是否含身份证号、银行卡、病历、合同或密码等敏感信息。',
    },
  },
  required: ['ocr_text', 'is_sensitive'],
  additionalProperties: false,
});
