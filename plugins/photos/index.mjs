#!/usr/bin/env node
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reverseGeocodeWithCache } from '../_shared/amap-geo.mjs';
import {
  clampInt,
  ensurePrivateDir,
  errMsg,
  readConfig,
  resolvePluginPaths,
  writeConfig,
} from '../_shared/config-store.mjs';
import {
  DEFAULT_CLASSIFY_MODEL,
  DEFAULT_CONCURRENCY,
  DEFAULT_EMBED_DIMENSIONS,
  DEFAULT_EMBED_MODEL,
  DEFAULT_SERVICE_TIER,
  PHOTO_CATEGORIES,
  PHOTO_ID_RE,
  resolveDefaultDataRoot,
  resolveDefaultPhotosDir,
  resolveDefaultTrashDir,
  SIGNED_URL_TTL_SEC,
  STREAM_SECRET_HEX_RE,
  TRASH_FLAG_LABELS,
  TRASH_FLAG_SET,
} from './constants.mjs';
import {
  computeBurstGroups,
  createJobRecord,
  findSimilarPhotos,
  getDashboardStats,
  getLatestJob,
  getPhotoById,
  hybridSearchPhotos,
  listPhotos,
  markMissingPhotos,
  openPhotoDb,
  reconcileStaleJobs,
  syncPhotoFts,
  updateJobRecord,
  upsertPhotoAi,
  upsertPhotoEmbedding,
  upsertScannedPhoto,
} from './db.mjs';
import {
  classifyPhotoWithGemini,
  embedImageWithGemini,
  embedTextQueryWithGemini,
} from './gemini.mjs';
import {
  extractImageMetadata,
  generateJpegVariant,
  hashFileSha256,
  safeMoveFile,
  scanPhotoFiles,
  selectStratifiedSample,
} from './media.mjs';

/**
 * In-memory active background job registry keyed by resolved dataRoot.
 * @type {Map<string, { id: string; kind: string; controller: AbortController; promise: Promise<void> }>}
 */
const ACTIVE_JOBS = new Map();

/**
 * @param {string} rootReal
 * @param {string} targetReal
 * @returns {boolean}
 */
function isPathInside(rootReal, targetReal) {
  if (targetReal === rootReal) return true;
  const prefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`;
  return targetReal.startsWith(prefix);
}

/**
 * Ensure and load 64-hex HMAC secret for signing `/media/photos/*` URLs.
 * @param {string} pluginDataDir
 * @returns {string}
 */
export function ensurePhotosStreamSecret(pluginDataDir) {
  ensurePrivateDir(pluginDataDir);
  const secretPath = join(pluginDataDir, 'stream-secret');
  if (existsSync(secretPath)) {
    try {
      const existing = readFileSync(secretPath, 'utf8').trim().toLowerCase();
      if (STREAM_SECRET_HEX_RE.test(existing)) return existing;
    } catch {
      // regenerate
    }
  }
  const secret = randomBytes(32).toString('hex');
  writeFileSync(secretPath, `${secret}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(secretPath, 0o600);
  } catch {
    // ignore
  }
  return secret;
}

/**
 * Sign a scoped photo media URL token.
 * @param {string} secret
 * @param {string} scope
 * @param {number} expSec
 * @returns {string}
 */
export function signPhotoMediaToken(secret, scope, expSec) {
  return createHmac('sha256', secret.toLowerCase()).update(`${scope}:${expSec}`).digest('hex');
}

/**
 * Resolve merged plugin config with safe defaults.
 * @param {import('../_shared/types.d.ts').PluginPaths} paths
 */
export function loadPhotosConfig(paths) {
  const raw = /** @type {Record<string, any>} */ (readConfig(paths.configPath, {}));
  const photosDir = typeof raw.photosDir === 'string' && raw.photosDir.trim()
    ? resolve(raw.photosDir.trim())
    : resolveDefaultPhotosDir(paths.homeDir);
  const dataRoot = typeof raw.dataRoot === 'string' && raw.dataRoot.trim()
    ? resolve(raw.dataRoot.trim())
    : resolveDefaultDataRoot(paths.pluginDataDir);
  const trashDir = typeof raw.trashDir === 'string' && raw.trashDir.trim()
    ? resolve(raw.trashDir.trim())
    : resolveDefaultTrashDir(photosDir, dataRoot);
  const classifyModel = typeof raw.classifyModel === 'string' && raw.classifyModel.trim()
    ? raw.classifyModel.trim()
    : DEFAULT_CLASSIFY_MODEL;
  const embedModel = typeof raw.embedModel === 'string' && raw.embedModel.trim()
    ? raw.embedModel.trim()
    : DEFAULT_EMBED_MODEL;
  const embedDimensions = clampInt(raw.embedDimensions, 128, 3072) ?? DEFAULT_EMBED_DIMENSIONS;
  const serviceTier = raw.serviceTier === 'flex' ? 'flex' : DEFAULT_SERVICE_TIER;
  const concurrency = clampInt(raw.concurrency, 1, 16) ?? DEFAULT_CONCURRENCY;
  const enableGeo = raw.enableGeo !== false;
  const enableHdOcrPass = raw.enableHdOcrPass !== false;
  const categories = Array.isArray(raw.categories) && raw.categories.length > 0
    ? raw.categories.map(c => String(c).trim()).filter(Boolean)
    : [...PHOTO_CATEGORIES];

  return {
    photosDir,
    dataRoot,
    trashDir,
    dbPath: join(dataRoot, 'photos.sqlite'),
    thumbsDir: join(dataRoot, 'thumbs'),
    previewsDir: join(dataRoot, 'previews'),
    classifyModel,
    embedModel,
    embedDimensions,
    serviceTier: /** @type {'standard' | 'flex'} */ (serviceTier),
    concurrency,
    enableGeo,
    enableHdOcrPass,
    categories,
  };
}

/**
 * Resolve Google API credentials from Friday host context or env fallback.
 * @param {import('../_shared/types.d.ts').PluginExecutionContext} deps
 */
function resolveGoogleCredentials(deps) {
  if (typeof deps.getDecisionCredentials === 'function') {
    const creds = deps.getDecisionCredentials();
    if (creds?.apiKey) return creds;
  }
  const envKey = String(
    deps.env?.GEMINI_API_KEY
    ?? deps.env?.GOOGLE_API_KEY
    ?? process.env.GEMINI_API_KEY
    ?? process.env.GOOGLE_API_KEY
    ?? '',
  ).trim();
  if (envKey) {
    const envBase = String(deps.env?.GEMINI_BASE_URL ?? process.env.GEMINI_BASE_URL ?? '').trim() || undefined;
    return { apiKey: envKey, ...(envBase ? { baseUrl: envBase } : {}) };
  }
  return undefined;
}

/**
 * Attach signed media URLs, local filePath, and friendly labels to a formatted photo record.
 * @param {any} photo
 * @param {ReturnType<typeof loadPhotosConfig>} cfg
 * @param {string} secret
 */
function decoratePhotoView(photo, cfg, secret) {
  if (!photo) return null;
  const expSec = Math.floor(Date.now() / 1000) + SIGNED_URL_TTL_SEC;
  const thumbSig = signPhotoMediaToken(secret, `thumb:${photo.id}`, expSec);
  const previewSig = signPhotoMediaToken(secret, `preview:${photo.id}`, expSec);
  const origSig = signPhotoMediaToken(secret, `original:${photo.id}`, expSec);

  const filePath = photo.trashedAt && photo.trashRelPath
    ? join(cfg.trashDir, photo.trashRelPath)
    : join(cfg.photosDir, photo.relPath);

  return {
    ...photo,
    filePath,
    trashLabel: TRASH_FLAG_LABELS[photo.trashFlag] ?? '正常',
    thumbUrl: `/media/photos/thumb/${photo.id}.jpg?exp=${expSec}&sig=${thumbSig}`,
    previewUrl: `/media/photos/preview/${photo.id}.jpg?exp=${expSec}&sig=${previewSig}`,
    originalUrl: `/media/photos/original/${photo.id}?exp=${expSec}&sig=${origSig}&download=1`,
    viewOriginalUrl: `/media/photos/original/${photo.id}?exp=${expSec}&sig=${origSig}&inline=1`,
  };
}

/**
 * Run bounded parallel work across items with abort support.
 * @template T
 * @param {T[]} items
 * @param {number} concurrency
 * @param {AbortSignal | undefined} signal
 * @param {(item: T, index: number) => Promise<void>} worker
 */
async function runPool(items, concurrency, signal, worker) {
  let cursor = 0;
  const width = Math.max(1, Math.min(concurrency, items.length || 1));
  const runners = Array.from({ length: width }, async () => {
    while (cursor < items.length) {
      if (signal?.aborted) break;
      const idx = cursor;
      cursor += 1;
      await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
}

/**
 * Format compact Chinese location label from Amap reverse geocode result.
 * @param {{ shortAddress?: string | null; address?: string | null; poiName?: string | null }} geo
 * @returns {string | null}
 */
function formatLocationLabel(geo) {
  const base = (geo?.shortAddress || geo?.address || '').trim();
  const poi = (geo?.poiName || '').trim();
  if (!base && !poi) return null;
  if (poi && base && !base.includes(poi)) {
    return `${base} · ${poi}`.slice(0, 64);
  }
  return (base || poi).slice(0, 64);
}

/**
 * Perform incremental scan of photosDir, generating EXIF metadata, thumbnails, and optional GPS geo names.
 * @param {ReturnType<typeof loadPhotosConfig>} cfg
 * @param {import('../_shared/types.d.ts').PluginExecutionContext} deps
 * @param {{ force?: boolean; jobId?: string; signal?: AbortSignal; generateThumbs?: boolean }} [opts]
 */
export async function executeScan(cfg, deps, opts = {}) {
  mkdirSync(cfg.dataRoot, { recursive: true, mode: 0o700 });
  mkdirSync(cfg.thumbsDir, { recursive: true, mode: 0o700 });
  const db = openPhotoDb(cfg.dbPath);

  try {
    const files = scanPhotoFiles(cfg.photosDir, { trashDir: cfg.trashDir });
    const seenIds = new Set(files.map(f => f.id));

    if (opts.jobId) {
      updateJobRecord(db, opts.jobId, {
        total: files.length,
        message: `发现 ${files.length} 张图片，开始提取元数据与缩略图…`,
      });
    }

    /** @type {Map<string, { mtime_ms: number; size_bytes: number; width: number | null; thumb_rel_path: string | null; location_name: string | null; gps_lat: number | null; gps_lng: number | null }>} */
    const existingMap = new Map();
    const existingRows = /** @type {any[]} */ (db.prepare(
      'SELECT id, mtime_ms, size_bytes, width, thumb_rel_path, location_name, gps_lat, gps_lng FROM photos',
    ).all());
    for (const row of existingRows) {
      existingMap.set(row.id, row);
    }

    /** @type {Map<string, string | null>} */
    const geoCellCache = new Map();
    let processed = 0;
    let added = 0;
    let updated = 0;
    let skipped = 0;
    let failed = 0;

    const wantThumbs = opts.generateThumbs === true;
    await runPool(files, Math.min(cfg.concurrency, 4), opts.signal, async (file) => {
      try {
        const prev = existingMap.get(file.id);
        const thumbRelPath = `${file.id.slice(0, 2)}/${file.id}.jpg`;
        const thumbAbsPath = join(cfg.thumbsDir, thumbRelPath);
        const thumbReady = !wantThumbs || existsSync(thumbAbsPath);

        // Fast skip unchanged files that already have parsed image dimensions
        if (
          !opts.force
          && prev
          && Number(prev.mtime_ms) === file.mtimeMs
          && Number(prev.size_bytes) === file.sizeBytes
          && prev.width !== null
          && thumbReady
        ) {
          skipped += 1;
          processed += 1;
          if (opts.jobId && processed % 40 === 0) {
            updateJobRecord(db, opts.jobId, {
              processed,
              succeeded: added + updated + skipped,
              failed,
              message: `扫描中 ${processed}/${files.length}（新增 ${added}，跳过 ${skipped}）`,
            });
          }
          return;
        }

        const [sha256, meta] = await Promise.all([
          hashFileSha256(file.absPath),
          extractImageMetadata(file.absPath, file.relPath, file.mtimeMs),
        ]);

        let locationName = prev?.location_name ?? null;
        if (!locationName && cfg.enableGeo && meta.gpsLat !== null && meta.gpsLng !== null) {
          const cellKey = `${meta.gpsLat.toFixed(3)},${meta.gpsLng.toFixed(3)}`;
          if (geoCellCache.has(cellKey)) {
            locationName = geoCellCache.get(cellKey) ?? null;
          } else {
            try {
              const geo = await reverseGeocodeWithCache({
                homeDir: deps.homeDir,
                env: deps.env,
                lat: meta.gpsLat,
                lon: meta.gpsLng,
                coordSys: 'wgs84',
              });
              locationName = geo?.valid ? formatLocationLabel(geo) : null;
            } catch {
              locationName = null;
            }
            geoCellCache.set(cellKey, locationName);
          }
        }

        let finalThumbRel = prev?.thumb_rel_path ?? null;
        if (wantThumbs) {
          const ok = await generateJpegVariant(file.absPath, thumbAbsPath, { force: Boolean(opts.force) });
          if (ok) finalThumbRel = thumbRelPath;
        }

        const res = upsertScannedPhoto(db, {
          id: file.id,
          relPath: file.relPath,
          fileName: file.fileName,
          ext: file.ext,
          sizeBytes: file.sizeBytes,
          mtimeMs: file.mtimeMs,
          sha256,
          width: meta.width,
          height: meta.height,
          takenAt: meta.takenAt,
          takenTs: meta.takenTs,
          year: meta.year,
          cameraModel: meta.cameraModel,
          gpsLat: meta.gpsLat,
          gpsLng: meta.gpsLng,
          locationName,
          liveVideoRelPath: file.liveVideoRelPath,
          thumbRelPath: finalThumbRel,
          scannedAt: Date.now(),
        });
        if (res.isNew) added += 1;
        else if (res.changed) updated += 1;
        else skipped += 1;
      } catch {
        failed += 1;
      } finally {
        processed += 1;
        if (opts.jobId && (processed % 20 === 0 || processed === files.length)) {
          updateJobRecord(db, opts.jobId, {
            processed,
            succeeded: added + updated + skipped,
            failed,
            message: `扫描中 ${processed}/${files.length}（新增 ${added}，更新 ${updated}，跳过 ${skipped}）`,
          });
        }
      }
    });

    const missingMarked = opts.signal?.aborted ? 0 : markMissingPhotos(db, seenIds);
    const summary = {
      totalFound: files.length,
      processed,
      added,
      updated,
      skipped,
      failed,
      missingMarked,
      aborted: Boolean(opts.signal?.aborted),
    };

    if (opts.jobId) {
      updateJobRecord(db, opts.jobId, {
        status: opts.signal?.aborted ? 'cancelled' : 'done',
        processed,
        succeeded: added + updated + skipped,
        failed,
        message: opts.signal?.aborted
          ? `扫描已取消（已处理 ${processed}/${files.length}）`
          : `扫描完成：共 ${files.length} 张（新增 ${added}，更新 ${updated}，跳过 ${skipped}${missingMarked ? `，移除缺失 ${missingMarked}` : ''}）`,
        finishedAt: Date.now(),
      });
    }
    return summary;
  } finally {
    db.close();
  }
}

/**
 * Run Gemini classification + multimodal embedding over selected photos.
 * @param {ReturnType<typeof loadPhotosConfig>} cfg
 * @param {import('../_shared/types.d.ts').PluginExecutionContext} deps
 * @param {{
 *   mode: 'sample' | 'pending' | 'retry_failed' | 'reclassify';
 *   limit: number;
 *   photoIds?: string[];
 *   serviceTier?: 'standard' | 'flex';
 *   includeEmbed?: boolean;
 *   jobId?: string;
 *   signal?: AbortSignal;
 *   fetchFn?: typeof fetch;
 * }} opts
 */
export async function executeClassify(cfg, deps, opts) {
  const creds = resolveGoogleCredentials(deps);
  if (!creds?.apiKey) {
    throw new Error('未检测到 Google Gemini API Key，请先在 Friday 模型中心启用 google 提供商或配置 GEMINI_API_KEY。');
  }

  // Ensure library is scanned at least once if DB has 0 active rows
  mkdirSync(cfg.dataRoot, { recursive: true, mode: 0o700 });
  mkdirSync(cfg.thumbsDir, { recursive: true, mode: 0o700 });
  let db = openPhotoDb(cfg.dbPath);
  const activeCountRow = /** @type {any} */ (db.prepare(
    'SELECT COUNT(*) AS cnt FROM photos WHERE missing = 0 AND trashed_at IS NULL',
  ).get());
  db.close();

  if ((Number(activeCountRow?.cnt) || 0) === 0) {
    await executeScan(cfg, deps, { signal: opts.signal });
  }

  db = openPhotoDb(cfg.dbPath);
  try {
    let targetRows = [];
    if (Array.isArray(opts.photoIds) && opts.photoIds.length > 0) {
      const cleanIds = opts.photoIds.filter(id => PHOTO_ID_RE.test(String(id)));
      const placeholders = cleanIds.map(() => '?').join(',');
      if (cleanIds.length > 0) {
        targetRows = /** @type {any[]} */ (db.prepare(`
          SELECT p.*, a.status AS ai_status, CASE WHEN e.photo_id IS NOT NULL THEN 1 ELSE 0 END AS has_embedding
          FROM photos p
          LEFT JOIN photo_ai a ON a.photo_id = p.id
          LEFT JOIN photo_embeddings e ON e.photo_id = p.id
          WHERE p.missing = 0 AND p.trashed_at IS NULL AND p.id IN (${placeholders})
        `).all(...cleanIds));
      }
    } else if (opts.mode === 'retry_failed') {
      targetRows = /** @type {any[]} */ (db.prepare(`
        SELECT p.*, a.status AS ai_status, CASE WHEN e.photo_id IS NOT NULL THEN 1 ELSE 0 END AS has_embedding
        FROM photos p
        JOIN photo_ai a ON a.photo_id = p.id
        LEFT JOIN photo_embeddings e ON e.photo_id = p.id
        WHERE p.missing = 0 AND p.trashed_at IS NULL AND a.status = 'error'
        ORDER BY COALESCE(p.taken_ts, p.mtime_ms) DESC
      `).all());
      if (opts.limit > 0) targetRows = targetRows.slice(0, opts.limit);
    } else if (opts.mode === 'reclassify') {
      targetRows = /** @type {any[]} */ (db.prepare(`
        SELECT p.*, a.status AS ai_status, CASE WHEN e.photo_id IS NOT NULL THEN 1 ELSE 0 END AS has_embedding
        FROM photos p
        LEFT JOIN photo_ai a ON a.photo_id = p.id
        LEFT JOIN photo_embeddings e ON e.photo_id = p.id
        WHERE p.missing = 0 AND p.trashed_at IS NULL AND COALESCE(a.manual_override, 0) = 0
        ORDER BY COALESCE(p.taken_ts, p.mtime_ms) DESC
      `).all());
      if (opts.limit > 0) targetRows = targetRows.slice(0, opts.limit);
    } else {
      // 'sample' or 'pending': pick unclassified or unembedded active photos
      const candidates = /** @type {any[]} */ (db.prepare(`
        SELECT p.*, a.status AS ai_status, CASE WHEN e.photo_id IS NOT NULL THEN 1 ELSE 0 END AS has_embedding
        FROM photos p
        LEFT JOIN photo_ai a ON a.photo_id = p.id
        LEFT JOIN photo_embeddings e ON e.photo_id = p.id
        WHERE p.missing = 0 AND p.trashed_at IS NULL
          AND (a.status IS NULL OR a.status != 'done' OR e.photo_id IS NULL)
        ORDER BY COALESCE(p.taken_ts, p.mtime_ms) DESC
      `).all());

      if (opts.mode === 'sample') {
        const mapped = candidates.map(r => ({
          ...r,
          takenTs: r.taken_ts ?? r.mtime_ms,
        }));
        targetRows = selectStratifiedSample(mapped, opts.limit > 0 ? opts.limit : 100);
      } else {
        targetRows = opts.limit > 0 ? candidates.slice(0, opts.limit) : candidates;
      }
    }

    if (opts.jobId) {
      updateJobRecord(db, opts.jobId, {
        total: targetRows.length,
        message: targetRows.length === 0
          ? '没有需要处理的照片'
          : `准备处理 ${targetRows.length} 张照片（${cfg.classifyModel} + ${cfg.embedModel}）…`,
      });
    }

    let processed = 0;
    let succeeded = 0;
    let failed = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCostUsd = 0;
    const errors = [];
    const tier = opts.serviceTier ?? cfg.serviceTier;
    const includeEmbed = opts.includeEmbed !== false;

    await runPool(targetRows, cfg.concurrency, opts.signal, async (row) => {
      try {
        const srcAbsPath = join(cfg.photosDir, row.rel_path);
        const thumbRelPath = row.thumb_rel_path || `${row.id.slice(0, 2)}/${row.id}.jpg`;
        const thumbAbsPath = join(cfg.thumbsDir, thumbRelPath);
        if (!existsSync(thumbAbsPath)) {
          const ok = await generateJpegVariant(srcAbsPath, thumbAbsPath);
          if (!ok) {
            throw new Error(`无法生成缩略图：${row.rel_path}`);
          }
          db.prepare('UPDATE photos SET thumb_rel_path = ? WHERE id = ?').run(thumbRelPath, row.id);
        }
        const imageBytes = readFileSync(thumbAbsPath);

        const needClassify = opts.mode === 'reclassify' || row.ai_status !== 'done';
        const needEmbed = includeEmbed && (opts.mode === 'reclassify' || !row.has_embedding);

        const tasks = [];
        /** @type {any} */
        let classifyRes = null;
        /** @type {any} */
        let embedRes = null;

        if (needClassify) {
          tasks.push(
            classifyPhotoWithGemini({
              apiKey: creds.apiKey,
              baseUrl: creds.baseUrl,
              imageBytes,
              mimeType: 'image/jpeg',
              metaHint: {
                takenAt: row.taken_at,
                locationName: row.location_name,
                cameraModel: row.camera_model,
                ext: row.ext,
                fileName: row.file_name,
              },
              model: cfg.classifyModel,
              serviceTier: tier,
              resolution: 'low',
              categories: cfg.categories,
              enableHdOcrPass: cfg.enableHdOcrPass,
              signal: opts.signal,
              fetchFn: opts.fetchFn,
            }).then((r) => { classifyRes = r; }),
          );
        }

        if (needEmbed) {
          tasks.push(
            embedImageWithGemini({
              apiKey: creds.apiKey,
              baseUrl: creds.baseUrl,
              imageBytes,
              mimeType: 'image/jpeg',
              model: cfg.embedModel,
              dimensions: cfg.embedDimensions,
              signal: opts.signal,
              fetchFn: opts.fetchFn,
            }).then((r) => { embedRes = r; }),
          );
        }

        await Promise.all(tasks);

        if (classifyRes) {
          upsertPhotoAi(db, row.id, {
            status: 'done',
            category: classifyRes.category,
            tags: classifyRes.tags,
            caption: classifyRes.caption,
            ocrText: classifyRes.ocrText,
            qualityScore: classifyRes.qualityScore,
            trashFlag: classifyRes.trashFlag,
            trashReason: classifyRes.trashReason,
            isSensitive: classifyRes.isSensitive,
            model: classifyRes.model,
            serviceTier: classifyRes.serviceTier,
            resolution: classifyRes.resolution,
            inputTokens: classifyRes.inputTokens,
            outputTokens: classifyRes.outputTokens,
            estimatedCostUsd: classifyRes.estimatedCostUsd,
            error: null,
          });
          totalInputTokens += classifyRes.inputTokens;
          totalOutputTokens += classifyRes.outputTokens;
          totalCostUsd += classifyRes.estimatedCostUsd;
        }

        if (embedRes) {
          upsertPhotoEmbedding(db, row.id, embedRes.model, embedRes.vector, embedRes.estimatedCostUsd);
          totalCostUsd += embedRes.estimatedCostUsd;
        }

        succeeded += 1;
      } catch (err) {
        const message = errMsg(err).slice(0, 300);
        failed += 1;
        if (errors.length < 10) errors.push({ photoId: row.id, relPath: row.rel_path, error: message });
        upsertPhotoAi(db, row.id, {
          status: 'error',
          error: message,
          model: cfg.classifyModel,
          serviceTier: tier,
        });
      } finally {
        processed += 1;
        if (opts.jobId) {
          updateJobRecord(db, opts.jobId, {
            processed,
            succeeded,
            failed,
            inputTokens: totalInputTokens,
            outputTokens: totalOutputTokens,
            estimatedCostUsd: Number(totalCostUsd.toFixed(6)),
            message: `AI 分类中 ${processed}/${targetRows.length}（成功 ${succeeded}，失败 ${failed}，估算 \$${totalCostUsd.toFixed(4)}）`,
          });
        }
      }
    });

    const aborted = Boolean(opts.signal?.aborted);
    if (opts.jobId) {
      updateJobRecord(db, opts.jobId, {
        status: aborted ? 'cancelled' : (failed > 0 && succeeded === 0 ? 'error' : 'done'),
        processed,
        succeeded,
        failed,
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        estimatedCostUsd: Number(totalCostUsd.toFixed(6)),
        message: aborted
          ? `任务已取消（已完成 ${succeeded}/${targetRows.length}）`
          : `完成 ${succeeded}/${targetRows.length} 张（失败 ${failed}，估算费用 \$${totalCostUsd.toFixed(4)}）`,
        finishedAt: Date.now(),
      });
    }

    return {
      total: targetRows.length,
      processed,
      succeeded,
      failed,
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      estimatedCostUsd: Number(totalCostUsd.toFixed(6)),
      aborted,
      errors,
    };
  } finally {
    db.close();
  }
}

/**
 * Start a tracked background job if none is running for dataRoot.
 * @param {ReturnType<typeof loadPhotosConfig>} cfg
 * @param {'scan' | 'classify' | 'sample'} kind
 * @param {number} initialTotal
 * @param {string} initialMessage
 * @param {(jobId: string, signal: AbortSignal) => Promise<void>} runner
 */
function startBackgroundJob(cfg, kind, initialTotal, initialMessage, runner) {
  const existing = ACTIVE_JOBS.get(cfg.dataRoot);
  if (existing) {
    throw new Error(`已有正在运行的任务（${existing.kind} / ${existing.id}），请先等待完成或取消。`);
  }
  const jobId = `job-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
  const controller = new AbortController();
  const db = openPhotoDb(cfg.dbPath);
  try {
    createJobRecord(db, { id: jobId, kind, total: initialTotal, message: initialMessage });
  } finally {
    db.close();
  }

  const promise = Promise.resolve()
    .then(() => runner(jobId, controller.signal))
    .catch((err) => {
      const dbErr = openPhotoDb(cfg.dbPath);
      try {
        updateJobRecord(dbErr, jobId, {
          status: 'error',
          message: `任务异常终止：${errMsg(err).slice(0, 260)}`,
          finishedAt: Date.now(),
        });
      } finally {
        dbErr.close();
      }
    })
    .finally(() => {
      if (ACTIVE_JOBS.get(cfg.dataRoot)?.id === jobId) {
        ACTIVE_JOBS.delete(cfg.dataRoot);
      }
    });

  ACTIVE_JOBS.set(cfg.dataRoot, { id: jobId, kind, controller, promise });
  return { jobId, promise };
}

/**
 * Soft-move photos (and companion Live Photo video) into trashDir.
 * @param {ReturnType<typeof loadPhotosConfig>} cfg
 * @param {string[]} photoIds
 */
function executeTrash(cfg, photoIds) {
  const cleanIds = [...new Set(photoIds.map(id => String(id).trim()).filter(id => PHOTO_ID_RE.test(id)))];
  if (cleanIds.length === 0) {
    return { moved: [], failed: [], message: '未提供有效的 photoIds' };
  }
  mkdirSync(cfg.trashDir, { recursive: true, mode: 0o700 });
  const photosRootReal = realpathSync(cfg.photosDir);
  const trashRootReal = realpathSync(cfg.trashDir);
  const db = openPhotoDb(cfg.dbPath);

  const moved = [];
  const failed = [];
  const now = Date.now();

  try {
    for (const id of cleanIds) {
      const photo = getPhotoById(db, id);
      if (!photo) {
        failed.push({ id, error: '照片记录不存在' });
        continue;
      }
      if (photo.trashedAt) {
        failed.push({ id, error: '已在回收站中' });
        continue;
      }
      const srcAbs = resolve(cfg.photosDir, photo.relPath);
      let srcReal;
      try {
        srcReal = realpathSync(srcAbs);
      } catch {
        failed.push({ id, error: '源文件不存在' });
        continue;
      }
      if (!isPathInside(photosRootReal, srcReal)) {
        failed.push({ id, error: '源文件路径越界' });
        continue;
      }

      // Unique target inside trashDir preserving relative path
      let trashRel = photo.relPath;
      let dstAbs = resolve(cfg.trashDir, trashRel);
      if (existsSync(dstAbs)) {
        trashRel = `${now}/${photo.relPath}`;
        dstAbs = resolve(cfg.trashDir, trashRel);
      }
      const dstParent = resolve(dirname(dstAbs));
      if (!isPathInside(trashRootReal, dstParent)) {
        failed.push({ id, error: '回收站路径越界' });
        continue;
      }
      mkdirSync(dstParent, { recursive: true, mode: 0o700 });
      const dstParentReal = realpathSync(dstParent);
      if (!isPathInside(trashRootReal, dstParentReal)) {
        failed.push({ id, error: '回收站路径越界' });
        continue;
      }

      try {
        safeMoveFile(srcReal, dstAbs);
        // Move companion Live Photo video if present
        if (photo.liveVideoRelPath) {
          const liveSrc = resolve(cfg.photosDir, photo.liveVideoRelPath);
          if (existsSync(liveSrc)) {
            const liveSrcReal = realpathSync(liveSrc);
            if (isPathInside(photosRootReal, liveSrcReal)) {
              const liveDst = resolve(cfg.trashDir, photo.liveVideoRelPath);
              if (!existsSync(liveDst)) {
                safeMoveFile(liveSrcReal, liveDst);
              }
            }
          }
        }
        db.prepare('UPDATE photos SET trashed_at = ?, trash_rel_path = ? WHERE id = ?')
          .run(now, trashRel, id);
        moved.push({ id, relPath: photo.relPath, trashRelPath: trashRel });
      } catch (err) {
        failed.push({ id, error: errMsg(err) });
      }
    }
  } finally {
    db.close();
  }

  return {
    moved,
    failed,
    message: `已安全移入回收站 ${moved.length} 张${failed.length ? `，失败 ${failed.length} 张` : ''}`,
  };
}

/**
 * Restore trashed photos back to their original paths inside photosDir.
 * @param {ReturnType<typeof loadPhotosConfig>} cfg
 * @param {string[]} photoIds
 */
function executeRestore(cfg, photoIds) {
  const cleanIds = [...new Set(photoIds.map(id => String(id).trim()).filter(id => PHOTO_ID_RE.test(id)))];
  if (cleanIds.length === 0) {
    return { restored: [], failed: [], message: '未提供有效的 photoIds' };
  }
  const photosRootReal = realpathSync(cfg.photosDir);
  const trashRootReal = existsSync(cfg.trashDir) ? realpathSync(cfg.trashDir) : resolve(cfg.trashDir);
  const db = openPhotoDb(cfg.dbPath);

  const restored = [];
  const failed = [];

  try {
    for (const id of cleanIds) {
      const photo = getPhotoById(db, id);
      if (!photo || !photo.trashedAt || !photo.trashRelPath) {
        failed.push({ id, error: '该照片不在回收站中' });
        continue;
      }
      const srcAbs = resolve(cfg.trashDir, photo.trashRelPath);
      const dstAbs = resolve(cfg.photosDir, photo.relPath);
      let srcReal;
      try {
        srcReal = realpathSync(srcAbs);
      } catch {
        failed.push({ id, error: '回收站文件已丢失' });
        continue;
      }
      if (!isPathInside(trashRootReal, srcReal)) {
        failed.push({ id, error: '回收站路径越界' });
        continue;
      }
      mkdirSync(dirname(dstAbs), { recursive: true });
      const dstParentReal = realpathSync(dirname(dstAbs));
      if (!isPathInside(photosRootReal, dstParentReal)) {
        failed.push({ id, error: '目标恢复路径越界' });
        continue;
      }

      try {
        safeMoveFile(srcReal, dstAbs);
        if (photo.liveVideoRelPath) {
          const liveSrc = resolve(cfg.trashDir, photo.liveVideoRelPath);
          const liveDst = resolve(cfg.photosDir, photo.liveVideoRelPath);
          if (existsSync(liveSrc) && !existsSync(liveDst)) {
            const liveSrcReal = realpathSync(liveSrc);
            if (isPathInside(trashRootReal, liveSrcReal)) {
              safeMoveFile(liveSrcReal, liveDst);
            }
          }
        }
        db.prepare('UPDATE photos SET trashed_at = NULL, trash_rel_path = NULL WHERE id = ?').run(id);
        restored.push({ id, relPath: photo.relPath });
      } catch (err) {
        failed.push({ id, error: errMsg(err) });
      }
    }
  } finally {
    db.close();
  }

  return {
    restored,
    failed,
    message: `已恢复 ${restored.length} 张照片${failed.length ? `，失败 ${failed.length} 张` : ''}`,
  };
}

/**
 * Wait for any active background jobs (primarily used in tests for clean teardown).
 */
export async function waitForActivePhotoJobs() {
  const jobs = [...ACTIVE_JOBS.values()];
  await Promise.allSettled(jobs.map(j => j.promise));
}

/**
 * Main Friday in-process plugin entrypoint.
 * @param {string} [action]
 * @param {Record<string, unknown>} [args]
 * @param {import('../_shared/types.d.ts').PluginExecutionContext} [deps]
 * @returns {Promise<import('../_shared/types.d.ts').PluginActionResult>}
 */
export async function runAction(action = 'dashboard', args = {}, deps = {}) {
  const cleanAction = String(action || 'dashboard').trim().toLowerCase();
  const paths = resolvePluginPaths('photos', deps);
  ensurePrivateDir(paths.pluginDataDir);
  const cfg = loadPhotosConfig(paths);
  const secret = ensurePhotosStreamSecret(paths.pluginDataDir);

  if (cleanAction === 'config') {
    const hasWrite = [
      'photosDir',
      'dataRoot',
      'trashDir',
      'classifyModel',
      'embedModel',
      'embedDimensions',
      'serviceTier',
      'concurrency',
      'enableGeo',
      'enableHdOcrPass',
      'categories',
    ].some(k => Object.hasOwn(args, k) && args[k] !== undefined);

    if (hasWrite) {
      const current = /** @type {Record<string, any>} */ (readConfig(paths.configPath, {}));
      /** @type {Record<string, any>} */
      const next = { ...current };
      if (typeof args.photosDir === 'string' && args.photosDir.trim()) next.photosDir = resolve(args.photosDir.trim());
      if (typeof args.dataRoot === 'string' && args.dataRoot.trim()) next.dataRoot = resolve(args.dataRoot.trim());
      if (typeof args.trashDir === 'string' && args.trashDir.trim()) next.trashDir = resolve(args.trashDir.trim());
      if (typeof args.classifyModel === 'string' && args.classifyModel.trim()) next.classifyModel = args.classifyModel.trim();
      if (typeof args.embedModel === 'string' && args.embedModel.trim()) next.embedModel = args.embedModel.trim();
      if (args.embedDimensions !== undefined) next.embedDimensions = clampInt(args.embedDimensions, 128, 3072) ?? DEFAULT_EMBED_DIMENSIONS;
      if (args.serviceTier === 'flex' || args.serviceTier === 'standard') next.serviceTier = args.serviceTier;
      if (args.concurrency !== undefined) next.concurrency = clampInt(args.concurrency, 1, 16) ?? DEFAULT_CONCURRENCY;
      if (typeof args.enableGeo === 'boolean') next.enableGeo = args.enableGeo;
      if (typeof args.enableHdOcrPass === 'boolean') next.enableHdOcrPass = args.enableHdOcrPass;
      if (Array.isArray(args.categories)) {
        const cleanCats = [...new Set(args.categories.map(c => String(c).trim()).filter(Boolean))];
        if (cleanCats.length > 0) next.categories = cleanCats;
      }
      writeConfig(paths.configPath, next);
    }

    const updatedCfg = loadPhotosConfig(paths);
    const creds = resolveGoogleCredentials(deps);
    return {
      ok: true,
      notify: false,
      title: '智能相册配置',
      message: hasWrite ? '相册配置已保存' : `照片目录：${updatedCfg.photosDir}`,
      data: {
        config: {
          photosDir: updatedCfg.photosDir,
          dataRoot: updatedCfg.dataRoot,
          trashDir: updatedCfg.trashDir,
          classifyModel: updatedCfg.classifyModel,
          embedModel: updatedCfg.embedModel,
          embedDimensions: updatedCfg.embedDimensions,
          serviceTier: updatedCfg.serviceTier,
          concurrency: updatedCfg.concurrency,
          enableGeo: updatedCfg.enableGeo,
          enableHdOcrPass: updatedCfg.enableHdOcrPass,
          categories: updatedCfg.categories,
        },
        googleConfigured: Boolean(creds?.apiKey),
        photosDirExists: existsSync(updatedCfg.photosDir),
      },
    };
  }

  if (cleanAction === 'dashboard' || cleanAction === 'status') {
    mkdirSync(cfg.dataRoot, { recursive: true, mode: 0o700 });
    const db = openPhotoDb(cfg.dbPath);
    try {
      const active = ACTIVE_JOBS.get(cfg.dataRoot);
      reconcileStaleJobs(db, active?.id ?? null);
      const stats = getDashboardStats(db, cfg.categories);
      const latestJob = getLatestJob(db);
      const creds = resolveGoogleCredentials(deps);
      return {
        ok: true,
        notify: false,
        title: '智能相册概览',
        message: `共扫描 ${stats.totalActive} 张，已 AI 分类 ${stats.classified} 张，待分类 ${stats.pending} 张，疑似废片 ${stats.trashCandidates} 张`,
        data: {
          stats,
          job: latestJob,
          jobRunning: Boolean(active),
          googleConfigured: Boolean(creds?.apiKey),
          photosDirExists: existsSync(cfg.photosDir),
          config: {
            photosDir: cfg.photosDir,
            dataRoot: cfg.dataRoot,
            trashDir: cfg.trashDir,
            classifyModel: cfg.classifyModel,
            embedModel: cfg.embedModel,
            embedDimensions: cfg.embedDimensions,
            serviceTier: cfg.serviceTier,
            concurrency: cfg.concurrency,
            enableGeo: cfg.enableGeo,
            enableHdOcrPass: cfg.enableHdOcrPass,
            categories: cfg.categories,
          },
        },
      };
    } finally {
      db.close();
    }
  }

  if (cleanAction === 'job') {
    const op = String(args.op ?? 'status').trim().toLowerCase();
    const active = ACTIVE_JOBS.get(cfg.dataRoot);
    if (op === 'cancel') {
      if (active) {
        active.controller.abort(new Error('用户取消了后台任务'));
        return {
          ok: true,
          notify: false,
          title: '正在取消任务',
          message: `已发送取消信号给任务 ${active.id}`,
          data: { cancelled: true, jobId: active.id },
        };
      }
      return {
        ok: true,
        notify: false,
        title: '无运行中任务',
        message: '当前没有正在运行的扫描或分类任务',
        data: { cancelled: false },
      };
    }

    mkdirSync(cfg.dataRoot, { recursive: true, mode: 0o700 });
    const db = openPhotoDb(cfg.dbPath);
    try {
      reconcileStaleJobs(db, active?.id ?? null);
      const latest = getLatestJob(db);
      return {
        ok: true,
        notify: false,
        title: '任务状态',
        message: latest ? `${latest.kind} · ${latest.status}：${latest.message}` : '暂无历史任务',
        data: { job: latest, jobRunning: Boolean(active) },
      };
    } finally {
      db.close();
    }
  }

  if (cleanAction === 'scan') {
    if (!existsSync(cfg.photosDir)) {
      return {
        ok: false,
        notify: false,
        title: '照片目录不存在',
        message: `未找到照片目录：${cfg.photosDir}`,
      };
    }
    const force = Boolean(args.force);
    const generateThumbs = args.generateThumbs === true;
    const asyncMode = args.async === true;

    if (asyncMode) {
      const { jobId } = startBackgroundJob(cfg, 'scan', 0, '正在扫描照片目录…', async (id, signal) => {
        await executeScan(cfg, deps, { force, generateThumbs, jobId: id, signal });
      });
      return {
        ok: true,
        notify: false,
        title: '后台扫描已启动',
        message: `已启动后台目录扫描（${jobId}）`,
        data: { async: true, jobId },
      };
    }

    const summary = await executeScan(cfg, deps, { force, generateThumbs, signal: deps.signal });
    return {
      ok: true,
      notify: false,
      title: '照片扫描完成',
      message: `扫描完成：共 ${summary.totalFound} 张（新增 ${summary.added}，更新 ${summary.updated}，跳过 ${summary.skipped}）`,
      data: summary,
    };
  }

  if (cleanAction === 'classify') {
    const rawMode = String(args.mode ?? 'sample').trim().toLowerCase();
    const mode = /** @type {'sample' | 'pending' | 'retry_failed' | 'reclassify'} */ (
      ['sample', 'pending', 'retry_failed', 'reclassify'].includes(rawMode) ? rawMode : 'sample'
    );
    const defaultLimit = mode === 'sample' ? 100 : 0;
    const limit = args.limit === undefined ? defaultLimit : Math.max(0, Math.round(Number(args.limit) || 0));
    const serviceTier = args.serviceTier === 'flex'
      ? 'flex'
      : (args.serviceTier === 'standard' ? 'standard' : cfg.serviceTier);
    const photoIds = Array.isArray(args.photoIds) ? args.photoIds.map(String) : undefined;
    const includeEmbed = args.includeEmbed !== false;
    const asyncMode = args.async === true;

    const creds = resolveGoogleCredentials(deps);
    if (!creds?.apiKey) {
      return {
        ok: false,
        notify: false,
        title: '未配置 Google API',
        message: '未检测到 Google Gemini API Key，请先在 Friday 模型中心启用 google 提供商或配置 GEMINI_API_KEY。',
      };
    }

    if (asyncMode) {
      const kind = mode === 'sample' ? 'sample' : 'classify';
      const { jobId } = startBackgroundJob(
        cfg,
        kind,
        limit,
        mode === 'sample' ? `正在分层抽样 ${limit || 100} 张并调用 Gemini 分类…` : '正在后台执行 Gemini 智能分类…',
        async (id, signal) => {
          await executeClassify(cfg, deps, {
            mode,
            limit,
            photoIds,
            serviceTier,
            includeEmbed,
            jobId: id,
            signal,
            fetchFn: /** @type {any} */ (deps).fetchFn,
          });
        },
      );
      return {
        ok: true,
        notify: false,
        title: 'AI 分类任务已启动',
        message: `已在后台启动 ${mode === 'sample' ? `抽样 ${limit || 100} 张` : '智能分类'}任务（${jobId}）`,
        data: { async: true, jobId, mode, limit, serviceTier },
      };
    }

    const result = await executeClassify(cfg, deps, {
      mode,
      limit,
      photoIds,
      serviceTier,
      includeEmbed,
      signal: deps.signal,
      fetchFn: /** @type {any} */ (deps).fetchFn,
    });
    return {
      ok: result.failed === 0 || result.succeeded > 0,
      notify: false,
      title: 'AI 照片分类完成',
      message: `处理 ${result.succeeded}/${result.total} 张（失败 ${result.failed}，估算 \$${result.estimatedCostUsd.toFixed(4)}）`,
      data: result,
    };
  }

  if (cleanAction === 'list') {
    mkdirSync(cfg.dataRoot, { recursive: true, mode: 0o700 });
    const db = openPhotoDb(cfg.dbPath);
    try {
      const page = listPhotos(db, {
        category: typeof args.category === 'string' ? args.category : undefined,
        year: typeof args.year === 'string' ? args.year : undefined,
        location: typeof args.location === 'string' ? args.location : undefined,
        tag: typeof args.tag === 'string' ? args.tag : undefined,
        status: typeof args.status === 'string' ? args.status : undefined,
        trashOnly: Boolean(args.trashOnly),
        sensitiveOnly: Boolean(args.sensitiveOnly),
        inTrash: Boolean(args.inTrash),
        sort: typeof args.sort === 'string' ? args.sort : 'taken_desc',
        limit: Number(args.limit) || 60,
        offset: Number(args.offset) || 0,
      });
      const items = page.items.map(item => decoratePhotoView(item, cfg, secret));
      return {
        ok: true,
        notify: false,
        title: '相册列表',
        message: `返回 ${items.length} / ${page.total} 张照片`,
        data: { ...page, items },
      };
    } finally {
      db.close();
    }
  }

  if (cleanAction === 'search') {
    const query = String(args.query ?? '').trim();
    const limit = clampInt(args.limit, 1, 100) ?? 24;
    mkdirSync(cfg.dataRoot, { recursive: true, mode: 0o700 });

    let queryVector = null;
    let semanticUsed = false;
    let semanticFallbackReason = null;

    if (query) {
      const creds = resolveGoogleCredentials(deps);
      if (creds?.apiKey) {
        try {
          queryVector = await embedTextQueryWithGemini({
            apiKey: creds.apiKey,
            baseUrl: creds.baseUrl,
            text: query,
            model: cfg.embedModel,
            dimensions: cfg.embedDimensions,
            signal: deps.signal,
            fetchFn: /** @type {any} */ (deps).fetchFn,
          });
          semanticUsed = true;
        } catch (err) {
          semanticFallbackReason = errMsg(err);
        }
      } else {
        semanticFallbackReason = '未配置 Google API Key，仅使用本地关键词/OCR 检索';
      }
    }

    const db = openPhotoDb(cfg.dbPath);
    try {
      const items = hybridSearchPhotos(db, {
        query,
        queryVector,
        category: typeof args.category === 'string' ? args.category : undefined,
        year: typeof args.year === 'string' ? args.year : undefined,
        location: typeof args.location === 'string' ? args.location : undefined,
        includeTrash: Boolean(args.includeTrash),
        limit,
      }).map(item => decoratePhotoView(item, cfg, secret));

      const sensitiveHits = items.filter(i => i?.isSensitive).length;
      const summaryLines = items.slice(0, 5).map(
        (p, idx) => `${idx + 1}. [${p.category || '未分类'}] ${p.takenAt || ''} ${p.locationName || ''} ${p.caption || p.fileName}${p.isSensitive ? ' [敏感证件]' : ''}`,
      );

      return {
        ok: true,
        notify: false,
        title: query ? `搜图：${query}` : '照片检索',
        message: items.length > 0
          ? `找到 ${items.length} 张相关照片${semanticUsed ? '（多模态语义+OCR融合）' : '（本地关键词/OCR）'}${sensitiveHits > 0 ? `，含 ${sensitiveHits} 张敏感图请先确认再外发` : ''}\n${summaryLines.join('\n')}`
          : `未找到与「${query}」匹配的照片`,
        data: {
          query,
          semanticUsed,
          semanticFallbackReason,
          total: items.length,
          items,
        },
      };
    } finally {
      db.close();
    }
  }

  if (cleanAction === 'detail') {
    const photoId = String(args.photoId ?? '').trim();
    if (!PHOTO_ID_RE.test(photoId)) {
      return { ok: false, notify: false, title: '参数错误', message: '请提供有效的 photoId' };
    }
    const db = openPhotoDb(cfg.dbPath);
    try {
      const photo = getPhotoById(db, photoId);
      if (!photo) {
        return { ok: false, notify: false, title: '未找到照片', message: `未找到照片 ${photoId}` };
      }
      const similar = findSimilarPhotos(db, photoId, 8).map(item => decoratePhotoView(item, cfg, secret));
      return {
        ok: true,
        notify: false,
        title: photo.fileName,
        message: `${photo.category || '未分类'} · ${photo.takenAt || ''} · ${photo.caption || photo.relPath}`,
        data: {
          photo: decoratePhotoView(photo, cfg, secret),
          similar,
        },
      };
    } finally {
      db.close();
    }
  }

  if (cleanAction === 'bursts') {
    mkdirSync(cfg.dataRoot, { recursive: true, mode: 0o700 });
    const db = openPhotoDb(cfg.dbPath);
    try {
      const groups = computeBurstGroups(db, {
        minSimilarity: Number(args.minSimilarity) || 0.90,
        maxGapSec: Number(args.maxGapSec) || 120,
        limit: Number(args.limit) || 40,
      }).map(group => ({
        ...group,
        members: group.members.map(m => decoratePhotoView(m, cfg, secret)),
      }));
      const totalExtra = groups.reduce((acc, g) => acc + Math.max(0, g.count - 1), 0);
      return {
        ok: true,
        notify: false,
        title: '连拍与相似去重',
        message: `检测到 ${groups.length} 组连拍/重复照片（可精简候选 ${totalExtra} 张）`,
        data: {
          groupCount: groups.length,
          totalRedundantCandidates: totalExtra,
          groups,
        },
      };
    } finally {
      db.close();
    }
  }

  if (cleanAction === 'trash') {
    const photoIds = Array.isArray(args.photoIds)
      ? args.photoIds.map(String)
      : (typeof args.photoId === 'string' ? [args.photoId] : []);
    const result = executeTrash(cfg, photoIds);
    return {
      ok: result.moved.length > 0 || result.failed.length === 0,
      notify: false,
      title: '移入安全回收站',
      message: result.message,
      data: result,
    };
  }

  if (cleanAction === 'restore') {
    const photoIds = Array.isArray(args.photoIds)
      ? args.photoIds.map(String)
      : (typeof args.photoId === 'string' ? [args.photoId] : []);
    const result = executeRestore(cfg, photoIds);
    return {
      ok: result.restored.length > 0 || result.failed.length === 0,
      notify: false,
      title: '从回收站恢复',
      message: result.message,
      data: result,
    };
  }

  if (cleanAction === 'update') {
    const photoId = String(args.photoId ?? '').trim();
    if (!PHOTO_ID_RE.test(photoId)) {
      return { ok: false, notify: false, title: '参数错误', message: '请提供有效的 photoId' };
    }
    const db = openPhotoDb(cfg.dbPath);
    try {
      const existing = getPhotoById(db, photoId);
      if (!existing) {
        return { ok: false, notify: false, title: '未找到照片', message: `未找到照片 ${photoId}` };
      }
      const nextCategory = typeof args.category === 'string' && args.category.trim()
        ? args.category.trim()
        : existing.category;
      const nextTags = Array.isArray(args.tags)
        ? [...new Set(args.tags.map(t => String(t).trim()).filter(Boolean))].slice(0, 12)
        : existing.tags;
      const nextManualKeep = typeof args.manualKeep === 'boolean' ? args.manualKeep : existing.manualKeep;
      const nextSensitive = typeof args.isSensitive === 'boolean' ? args.isSensitive : existing.isSensitive;
      const nextTrashFlag = typeof args.trashFlag === 'string' && TRASH_FLAG_SET.has(args.trashFlag)
        ? args.trashFlag
        : (nextManualKeep ? 'none' : existing.trashFlag);

      db.prepare(`
        INSERT INTO photo_ai (
          photo_id, status, category, tags_json, tags_text, caption, ocr_text,
          quality_score, trash_flag, trash_reason, is_sensitive, manual_keep, manual_override, classified_at
        ) VALUES (?, 'done', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
        ON CONFLICT(photo_id) DO UPDATE SET
          status = 'done',
          category = excluded.category,
          tags_json = excluded.tags_json,
          tags_text = excluded.tags_text,
          trash_flag = excluded.trash_flag,
          is_sensitive = excluded.is_sensitive,
          manual_keep = excluded.manual_keep,
          manual_override = 1,
          error = NULL
      `).run(
        photoId,
        nextCategory ?? '其他',
        JSON.stringify(nextTags),
        nextTags.join(' '),
        existing.caption ?? '',
        existing.ocrText ?? '',
        existing.qualityScore ?? 3,
        nextTrashFlag,
        nextTrashFlag === 'none' ? '' : (existing.trashReason ?? ''),
        nextSensitive ? 1 : 0,
        nextManualKeep ? 1 : 0,
        Date.now(),
      );
      syncPhotoFts(db, photoId);
      const updated = getPhotoById(db, photoId);
      return {
        ok: true,
        notify: false,
        title: '已更新标注',
        message: `已保存对 ${existing.fileName} 的手动标注`,
        data: { photo: decoratePhotoView(updated, cfg, secret) },
      };
    } finally {
      db.close();
    }
  }

  return {
    ok: false,
    notify: false,
    title: '未知动作',
    message: `photos 插件不支持动作：${cleanAction}`,
  };
}

// CLI execution fallback
const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const action = process.argv[2] || 'dashboard';
  /** @type {Record<string, unknown>} */
  let parsedArgs = {};
  if (process.argv[3]) {
    try {
      parsedArgs = JSON.parse(process.argv[3]);
    } catch {
      parsedArgs = {};
    }
  }
  runAction(action, parsedArgs, { env: process.env })
    .then((res) => {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      process.exit(res.ok ? 0 : 1);
    })
    .catch((err) => {
      process.stderr.write(`${errMsg(err)}\n`);
      process.exit(1);
    });
}
