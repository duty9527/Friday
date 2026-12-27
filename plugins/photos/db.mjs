import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PHOTO_CATEGORIES, TRASH_FLAG_SET } from './constants.mjs';

/**
 * Open and initialize the Photos SQLite database (WAL + FTS5).
 * @param {string} dbPath
 * @returns {DatabaseSync}
 */
export function openPhotoDb(dbPath) {
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS photos (
      id TEXT PRIMARY KEY,
      rel_path TEXT NOT NULL UNIQUE,
      file_name TEXT NOT NULL,
      ext TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      mtime_ms INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      width INTEGER,
      height INTEGER,
      taken_at TEXT,
      taken_ts INTEGER,
      year TEXT,
      camera_model TEXT,
      gps_lat REAL,
      gps_lng REAL,
      location_name TEXT,
      live_video_rel_path TEXT,
      thumb_rel_path TEXT,
      scanned_at INTEGER NOT NULL,
      trashed_at INTEGER,
      trash_rel_path TEXT,
      missing INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_photos_year ON photos(year);
    CREATE INDEX IF NOT EXISTS idx_photos_taken_ts ON photos(taken_ts);
    CREATE INDEX IF NOT EXISTS idx_photos_sha256 ON photos(sha256);
    CREATE INDEX IF NOT EXISTS idx_photos_trashed ON photos(trashed_at, missing);

    CREATE TABLE IF NOT EXISTS photo_ai (
      photo_id TEXT PRIMARY KEY REFERENCES photos(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'pending',
      category TEXT,
      tags_json TEXT,
      tags_text TEXT,
      caption TEXT,
      ocr_text TEXT,
      quality_score INTEGER,
      trash_flag TEXT NOT NULL DEFAULT 'none',
      trash_reason TEXT,
      is_sensitive INTEGER NOT NULL DEFAULT 0,
      manual_keep INTEGER NOT NULL DEFAULT 0,
      manual_override INTEGER NOT NULL DEFAULT 0,
      model TEXT,
      service_tier TEXT,
      resolution TEXT,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      estimated_cost_usd REAL NOT NULL DEFAULT 0,
      error TEXT,
      classified_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_photo_ai_status ON photo_ai(status);
    CREATE INDEX IF NOT EXISTS idx_photo_ai_category ON photo_ai(category);
    CREATE INDEX IF NOT EXISTS idx_photo_ai_trash ON photo_ai(trash_flag, manual_keep);
    CREATE INDEX IF NOT EXISTS idx_photo_ai_sensitive ON photo_ai(is_sensitive);

    CREATE TABLE IF NOT EXISTS photo_embeddings (
      photo_id TEXT PRIMARY KEY REFERENCES photos(id) ON DELETE CASCADE,
      model TEXT NOT NULL,
      dims INTEGER NOT NULL,
      vector BLOB NOT NULL,
      estimated_cost_usd REAL NOT NULL DEFAULT 0,
      embedded_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS photo_jobs (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      total INTEGER NOT NULL DEFAULT 0,
      processed INTEGER NOT NULL DEFAULT 0,
      succeeded INTEGER NOT NULL DEFAULT 0,
      failed INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      estimated_cost_usd REAL NOT NULL DEFAULT 0,
      message TEXT,
      started_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      finished_at INTEGER
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS photos_fts USING fts5(
      photo_id UNINDEXED,
      category,
      tags_text,
      caption,
      ocr_text,
      location_name,
      rel_path
    );
  `);
  return db;
}

/**
 * Safely parse tags JSON into a string array.
 * @param {unknown} raw
 * @returns {string[]}
 */
export function parseTagsJson(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(item => (typeof item === 'string' ? item.trim() : ''))
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Synchronize one photo's searchable text fields into photos_fts.
 * @param {DatabaseSync} db
 * @param {string} photoId
 */
export function syncPhotoFts(db, photoId) {
  const row = /** @type {any} */ (db.prepare(`
    SELECT
      p.id,
      p.rel_path,
      p.location_name,
      a.category,
      a.tags_text,
      a.caption,
      a.ocr_text
    FROM photos p
    LEFT JOIN photo_ai a ON a.photo_id = p.id
    WHERE p.id = ?
  `).get(photoId));
  db.prepare('DELETE FROM photos_fts WHERE photo_id = ?').run(photoId);
  if (!row) return;
  db.prepare(`
    INSERT INTO photos_fts (photo_id, category, tags_text, caption, ocr_text, location_name, rel_path)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.id,
    row.category ?? '',
    row.tags_text ?? '',
    row.caption ?? '',
    row.ocr_text ?? '',
    row.location_name ?? '',
    row.rel_path ?? '',
  );
}

/**
 * Upsert scanned photo metadata. Preserves existing AI/trash data unless file content changed.
 * @param {DatabaseSync} db
 * @param {{
 *   id: string;
 *   relPath: string;
 *   fileName: string;
 *   ext: string;
 *   sizeBytes: number;
 *   mtimeMs: number;
 *   sha256: string;
 *   width: number | null;
 *   height: number | null;
 *   takenAt: string | null;
 *   takenTs: number | null;
 *   year: string | null;
 *   cameraModel: string | null;
 *   gpsLat: number | null;
 *   gpsLng: number | null;
 *   locationName: string | null;
 *   liveVideoRelPath: string | null;
 *   thumbRelPath: string | null;
 *   scannedAt: number;
 * }} rec
 * @returns {{ changed: boolean; isNew: boolean }}
 */
export function upsertScannedPhoto(db, rec) {
  const existing = /** @type {any} */ (db.prepare(
    'SELECT id, sha256, mtime_ms, size_bytes, location_name, thumb_rel_path FROM photos WHERE id = ?',
  ).get(rec.id));

  const contentChanged = Boolean(existing && existing.sha256 !== rec.sha256);
  const effectiveLocation = rec.locationName ?? existing?.location_name ?? null;
  const effectiveThumb = rec.thumbRelPath ?? existing?.thumb_rel_path ?? null;

  db.prepare(`
    INSERT INTO photos (
      id, rel_path, file_name, ext, size_bytes, mtime_ms, sha256,
      width, height, taken_at, taken_ts, year, camera_model,
      gps_lat, gps_lng, location_name, live_video_rel_path, thumb_rel_path,
      scanned_at, missing
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
    ON CONFLICT(id) DO UPDATE SET
      rel_path = excluded.rel_path,
      file_name = excluded.file_name,
      ext = excluded.ext,
      size_bytes = excluded.size_bytes,
      mtime_ms = excluded.mtime_ms,
      sha256 = excluded.sha256,
      width = COALESCE(excluded.width, photos.width),
      height = COALESCE(excluded.height, photos.height),
      taken_at = COALESCE(excluded.taken_at, photos.taken_at),
      taken_ts = COALESCE(excluded.taken_ts, photos.taken_ts),
      year = COALESCE(excluded.year, photos.year),
      camera_model = COALESCE(excluded.camera_model, photos.camera_model),
      gps_lat = COALESCE(excluded.gps_lat, photos.gps_lat),
      gps_lng = COALESCE(excluded.gps_lng, photos.gps_lng),
      location_name = COALESCE(excluded.location_name, photos.location_name),
      live_video_rel_path = excluded.live_video_rel_path,
      thumb_rel_path = COALESCE(excluded.thumb_rel_path, photos.thumb_rel_path),
      scanned_at = excluded.scanned_at,
      missing = 0
  `).run(
    rec.id,
    rec.relPath,
    rec.fileName,
    rec.ext,
    rec.sizeBytes,
    rec.mtimeMs,
    rec.sha256,
    rec.width,
    rec.height,
    rec.takenAt,
    rec.takenTs,
    rec.year,
    rec.cameraModel,
    rec.gpsLat,
    rec.gpsLng,
    effectiveLocation,
    rec.liveVideoRelPath,
    effectiveThumb,
    rec.scannedAt,
  );

  if (contentChanged) {
    db.prepare(`
      UPDATE photo_ai
      SET status = 'pending', error = NULL
      WHERE photo_id = ? AND manual_override = 0
    `).run(rec.id);
    db.prepare('DELETE FROM photo_embeddings WHERE photo_id = ?').run(rec.id);
  } else if (!existing) {
    db.prepare(`
      INSERT OR IGNORE INTO photo_ai (photo_id, status) VALUES (?, 'pending')
    `).run(rec.id);
  }

  syncPhotoFts(db, rec.id);
  return { changed: !existing || contentChanged, isNew: !existing };
}

/**
 * Mark non-trashed DB rows absent from the current scan pass as missing=1.
 * @param {DatabaseSync} db
 * @param {Set<string>} seenIds
 * @returns {number}
 */
export function markMissingPhotos(db, seenIds) {
  const rows = /** @type {Array<{ id: string }>} */ (db.prepare(
    'SELECT id FROM photos WHERE trashed_at IS NULL AND missing = 0',
  ).all());
  let marked = 0;
  const stmt = db.prepare('UPDATE photos SET missing = 1 WHERE id = ?');
  for (const row of rows) {
    if (!seenIds.has(row.id)) {
      stmt.run(row.id);
      marked += 1;
    }
  }
  return marked;
}

/**
 * Save AI classification result for a photo.
 * @param {DatabaseSync} db
 * @param {string} photoId
 * @param {{
 *   status: 'done' | 'error' | 'pending';
 *   category?: string | null;
 *   tags?: string[];
 *   caption?: string | null;
 *   ocrText?: string | null;
 *   qualityScore?: number | null;
 *   trashFlag?: string | null;
 *   trashReason?: string | null;
 *   isSensitive?: boolean;
 *   model?: string | null;
 *   serviceTier?: string | null;
 *   resolution?: string | null;
 *   inputTokens?: number;
 *   outputTokens?: number;
 *   estimatedCostUsd?: number;
 *   error?: string | null;
 *   classifiedAt?: number;
 * }} ai
 */
export function upsertPhotoAi(db, photoId, ai) {
  const cleanTags = Array.isArray(ai.tags)
    ? [...new Set(ai.tags.map(t => String(t).trim()).filter(Boolean))].slice(0, 12)
    : [];
  const tagsJson = JSON.stringify(cleanTags);
  const tagsText = cleanTags.join(' ');
  const cleanTrash = ai.trashFlag && TRASH_FLAG_SET.has(ai.trashFlag) ? ai.trashFlag : 'none';
  const quality = Number.isFinite(Number(ai.qualityScore))
    ? Math.max(1, Math.min(5, Math.round(Number(ai.qualityScore))))
    : null;

  db.prepare(`
    INSERT INTO photo_ai (
      photo_id, status, category, tags_json, tags_text, caption, ocr_text,
      quality_score, trash_flag, trash_reason, is_sensitive,
      model, service_tier, resolution, input_tokens, output_tokens,
      estimated_cost_usd, error, classified_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(photo_id) DO UPDATE SET
      status = excluded.status,
      category = CASE WHEN excluded.status = 'done' THEN excluded.category ELSE photo_ai.category END,
      tags_json = CASE WHEN excluded.status = 'done' THEN excluded.tags_json ELSE photo_ai.tags_json END,
      tags_text = CASE WHEN excluded.status = 'done' THEN excluded.tags_text ELSE photo_ai.tags_text END,
      caption = CASE WHEN excluded.status = 'done' THEN excluded.caption ELSE photo_ai.caption END,
      ocr_text = CASE WHEN excluded.status = 'done' THEN excluded.ocr_text ELSE photo_ai.ocr_text END,
      quality_score = CASE WHEN excluded.status = 'done' THEN excluded.quality_score ELSE photo_ai.quality_score END,
      trash_flag = CASE WHEN excluded.status = 'done' THEN excluded.trash_flag ELSE photo_ai.trash_flag END,
      trash_reason = CASE WHEN excluded.status = 'done' THEN excluded.trash_reason ELSE photo_ai.trash_reason END,
      is_sensitive = CASE WHEN excluded.status = 'done' THEN excluded.is_sensitive ELSE photo_ai.is_sensitive END,
      model = COALESCE(excluded.model, photo_ai.model),
      service_tier = COALESCE(excluded.service_tier, photo_ai.service_tier),
      resolution = COALESCE(excluded.resolution, photo_ai.resolution),
      input_tokens = CASE WHEN excluded.status = 'done' THEN excluded.input_tokens ELSE photo_ai.input_tokens END,
      output_tokens = CASE WHEN excluded.status = 'done' THEN excluded.output_tokens ELSE photo_ai.output_tokens END,
      estimated_cost_usd = CASE WHEN excluded.status = 'done' THEN excluded.estimated_cost_usd ELSE photo_ai.estimated_cost_usd END,
      error = excluded.error,
      classified_at = excluded.classified_at
  `).run(
    photoId,
    ai.status,
    ai.category ?? null,
    tagsJson,
    tagsText,
    ai.caption ?? '',
    ai.ocrText ?? '',
    quality,
    cleanTrash,
    ai.trashReason ?? '',
    ai.isSensitive ? 1 : 0,
    ai.model ?? null,
    ai.serviceTier ?? null,
    ai.resolution ?? null,
    Math.max(0, Math.round(Number(ai.inputTokens) || 0)),
    Math.max(0, Math.round(Number(ai.outputTokens) || 0)),
    Number(ai.estimatedCostUsd) || 0,
    ai.error ?? null,
    ai.classifiedAt ?? Date.now(),
  );
  syncPhotoFts(db, photoId);
}

/**
 * Save normalized Float32 embedding vector for a photo.
 * @param {DatabaseSync} db
 * @param {string} photoId
 * @param {string} model
 * @param {Float32Array} vector
 * @param {number} [estimatedCostUsd]
 */
export function upsertPhotoEmbedding(db, photoId, model, vector, estimatedCostUsd = 0) {
  const bytes = new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength);
  db.prepare(`
    INSERT INTO photo_embeddings (photo_id, model, dims, vector, estimated_cost_usd, embedded_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(photo_id) DO UPDATE SET
      model = excluded.model,
      dims = excluded.dims,
      vector = excluded.vector,
      estimated_cost_usd = excluded.estimated_cost_usd,
      embedded_at = excluded.embedded_at
  `).run(photoId, model, vector.length, bytes, Number(estimatedCostUsd) || 0, Date.now());
}

/**
 * Convert SQLite BLOB back to Float32Array.
 * @param {Uint8Array | Buffer} blob
 * @returns {Float32Array}
 */
export function blobToFloat32(blob) {
  const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob);
  const out = new Float32Array(Math.floor(buf.byteLength / 4));
  for (let i = 0; i < out.length; i += 1) {
    out[i] = buf.readFloatLE(i * 4);
  }
  return out;
}

/**
 * Compute cosine similarity between two L2-normalized Float32Arrays.
 * @param {Float32Array} a
 * @param {Float32Array} b
 * @returns {number}
 */
export function dotProduct(a, b) {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let sum = 0;
  for (let i = 0; i < len; i += 1) {
    sum += a[i] * b[i];
  }
  return sum;
}

/**
 * Format a joined DB row into a clean API object.
 * @param {any} row
 */
export function formatPhotoRow(row) {
  if (!row) return null;
  const tags = parseTagsJson(row.tags_json);
  return {
    id: row.id,
    relPath: row.rel_path,
    fileName: row.file_name,
    ext: row.ext,
    sizeBytes: Number(row.size_bytes) || 0,
    mtimeMs: Number(row.mtime_ms) || 0,
    sha256: row.sha256,
    width: row.width ?? null,
    height: row.height ?? null,
    takenAt: row.taken_at ?? null,
    takenTs: row.taken_ts ?? null,
    year: row.year ?? null,
    cameraModel: row.camera_model ?? null,
    gpsLat: row.gps_lat ?? null,
    gpsLng: row.gps_lng ?? null,
    locationName: row.location_name ?? null,
    liveVideoRelPath: row.live_video_rel_path ?? null,
    thumbRelPath: row.thumb_rel_path ?? null,
    trashedAt: row.trashed_at ?? null,
    trashRelPath: row.trash_rel_path ?? null,
    missing: Boolean(row.missing),
    aiStatus: row.ai_status ?? 'pending',
    category: row.category ?? null,
    tags,
    caption: row.caption ?? '',
    ocrText: row.ocr_text ?? '',
    qualityScore: row.quality_score ?? null,
    trashFlag: row.trash_flag ?? 'none',
    trashReason: row.trash_reason ?? '',
    isSensitive: Boolean(row.is_sensitive),
    manualKeep: Boolean(row.manual_keep),
    manualOverride: Boolean(row.manual_override),
    model: row.model ?? null,
    serviceTier: row.service_tier ?? null,
    resolution: row.resolution ?? null,
    inputTokens: Number(row.input_tokens) || 0,
    outputTokens: Number(row.output_tokens) || 0,
    estimatedCostUsd: Number(row.estimated_cost_usd) || 0,
    error: row.error ?? null,
    classifiedAt: row.classified_at ?? null,
    hasEmbedding: Boolean(row.has_embedding),
  };
}

const PHOTO_SELECT_SQL = `
  SELECT
    p.*,
    a.status AS ai_status,
    a.category,
    a.tags_json,
    a.tags_text,
    a.caption,
    a.ocr_text,
    a.quality_score,
    a.trash_flag,
    a.trash_reason,
    a.is_sensitive,
    a.manual_keep,
    a.manual_override,
    a.model,
    a.service_tier,
    a.resolution,
    a.input_tokens,
    a.output_tokens,
    a.estimated_cost_usd,
    a.error,
    a.classified_at,
    CASE WHEN e.photo_id IS NOT NULL THEN 1 ELSE 0 END AS has_embedding
  FROM photos p
  LEFT JOIN photo_ai a ON a.photo_id = p.id
  LEFT JOIN photo_embeddings e ON e.photo_id = p.id
`;

/**
 * @param {DatabaseSync} db
 * @param {string} photoId
 */
export function getPhotoById(db, photoId) {
  const row = db.prepare(`${PHOTO_SELECT_SQL} WHERE p.id = ?`).get(photoId);
  return formatPhotoRow(row);
}

/**
 * Query filtered, sorted, paginated photos.
 * @param {DatabaseSync} db
 * @param {{
 *   category?: string;
 *   year?: string;
 *   location?: string;
 *   tag?: string;
 *   status?: string;
 *   trashOnly?: boolean;
 *   sensitiveOnly?: boolean;
 *   inTrash?: boolean;
 *   sort?: string;
 *   limit?: number;
 *   offset?: number;
 * }} opts
 */
export function listPhotos(db, opts = {}) {
  const where = ['p.missing = 0'];
  const params = [];

  if (opts.inTrash) {
    where.push('p.trashed_at IS NOT NULL');
  } else {
    where.push('p.trashed_at IS NULL');
  }
  if (opts.category && opts.category !== 'all') {
    if (opts.category === 'unclassified') {
      where.push("(a.status IS NULL OR a.status != 'done')");
    } else {
      where.push('a.category = ?');
      params.push(opts.category);
    }
  }
  if (opts.year && opts.year !== 'all') {
    where.push('p.year = ?');
    params.push(opts.year);
  }
  if (opts.location && opts.location !== 'all') {
    where.push('p.location_name LIKE ?');
    params.push(`%${opts.location}%`);
  }
  if (opts.tag) {
    where.push('a.tags_text LIKE ?');
    params.push(`%${opts.tag}%`);
  }
  if (opts.status && opts.status !== 'all') {
    if (opts.status === 'pending') {
      where.push("(a.status IS NULL OR a.status = 'pending')");
    } else {
      where.push('a.status = ?');
      params.push(opts.status);
    }
  }
  if (opts.trashOnly) {
    where.push("a.status = 'done' AND a.trash_flag != 'none' AND COALESCE(a.manual_keep, 0) = 0");
  }
  if (opts.sensitiveOnly) {
    where.push('a.is_sensitive = 1');
  }

  let orderBy = 'COALESCE(p.taken_ts, p.mtime_ms) DESC, p.id ASC';
  if (opts.sort === 'taken_asc') {
    orderBy = 'COALESCE(p.taken_ts, p.mtime_ms) ASC, p.id ASC';
  } else if (opts.sort === 'quality_desc') {
    orderBy = 'COALESCE(a.quality_score, 0) DESC, COALESCE(p.taken_ts, p.mtime_ms) DESC';
  } else if (opts.sort === 'quality_asc') {
    orderBy = 'COALESCE(a.quality_score, 9) ASC, COALESCE(p.taken_ts, p.mtime_ms) DESC';
  } else if (opts.sort === 'classified_desc') {
    orderBy = 'COALESCE(a.classified_at, 0) DESC, p.id ASC';
  }

  const limit = Math.max(1, Math.min(200, Math.round(Number(opts.limit) || 60)));
  const offset = Math.max(0, Math.round(Number(opts.offset) || 0));

  const whereSql = where.join(' AND ');
  const countRow = /** @type {any} */ (db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM photos p
    LEFT JOIN photo_ai a ON a.photo_id = p.id
    WHERE ${whereSql}
  `).get(...params));

  const rows = db.prepare(`
    ${PHOTO_SELECT_SQL}
    WHERE ${whereSql}
    ORDER BY ${orderBy}
    LIMIT ? OFFSET ?
  `).all(...params, limit, offset);

  return {
    total: Number(countRow?.cnt) || 0,
    limit,
    offset,
    items: rows.map(formatPhotoRow),
  };
}

/**
 * Aggregate counts, categories, years, locations, token/cost totals for dashboard.
 * @param {DatabaseSync} db
 * @param {readonly string[]} [configuredCategories]
 */
export function getDashboardStats(db, configuredCategories = PHOTO_CATEGORIES) {
  const counts = /** @type {any} */ (db.prepare(`
    SELECT
      COUNT(*) AS total_active,
      SUM(CASE WHEN a.status = 'done' THEN 1 ELSE 0 END) AS classified,
      SUM(CASE WHEN a.status IS NULL OR a.status = 'pending' THEN 1 ELSE 0 END) AS pending,
      SUM(CASE WHEN a.status = 'error' THEN 1 ELSE 0 END) AS failed,
      SUM(CASE WHEN e.photo_id IS NOT NULL THEN 1 ELSE 0 END) AS embedded,
      SUM(CASE WHEN a.status = 'done' AND a.trash_flag != 'none' AND COALESCE(a.manual_keep, 0) = 0 THEN 1 ELSE 0 END) AS trash_candidates,
      SUM(CASE WHEN a.is_sensitive = 1 THEN 1 ELSE 0 END) AS sensitive_count,
      SUM(COALESCE(a.input_tokens, 0)) AS total_input_tokens,
      SUM(COALESCE(a.output_tokens, 0)) AS total_output_tokens,
      SUM(COALESCE(a.estimated_cost_usd, 0)) AS classify_cost_usd,
      SUM(COALESCE(e.estimated_cost_usd, 0)) AS embed_cost_usd
    FROM photos p
    LEFT JOIN photo_ai a ON a.photo_id = p.id
    LEFT JOIN photo_embeddings e ON e.photo_id = p.id
    WHERE p.missing = 0 AND p.trashed_at IS NULL
  `).get());

  const trashedRow = /** @type {any} */ (db.prepare(
    'SELECT COUNT(*) AS cnt FROM photos WHERE trashed_at IS NOT NULL',
  ).get());

  const catRows = /** @type {Array<{ category: string; cnt: number }>} */ (db.prepare(`
    SELECT a.category AS category, COUNT(*) AS cnt
    FROM photos p
    JOIN photo_ai a ON a.photo_id = p.id
    WHERE p.missing = 0 AND p.trashed_at IS NULL AND a.status = 'done' AND a.category IS NOT NULL
    GROUP BY a.category
  `).all());
  const catMap = new Map(catRows.map(r => [r.category, Number(r.cnt) || 0]));
  const categories = configuredCategories.map(name => ({
    name,
    count: catMap.get(name) ?? 0,
  }));
  for (const [name, count] of catMap.entries()) {
    if (!configuredCategories.includes(name)) {
      categories.push({ name, count });
    }
  }

  const yearRows = /** @type {Array<{ year: string; total: number; classified: number }>} */ (db.prepare(`
    SELECT
      COALESCE(p.year, '未知') AS year,
      COUNT(*) AS total,
      SUM(CASE WHEN a.status = 'done' THEN 1 ELSE 0 END) AS classified
    FROM photos p
    LEFT JOIN photo_ai a ON a.photo_id = p.id
    WHERE p.missing = 0 AND p.trashed_at IS NULL
    GROUP BY COALESCE(p.year, '未知')
    ORDER BY year DESC
  `).all());

  const locationRows = /** @type {Array<{ location: string; cnt: number }>} */ (db.prepare(`
    SELECT p.location_name AS location, COUNT(*) AS cnt
    FROM photos p
    WHERE p.missing = 0 AND p.trashed_at IS NULL AND p.location_name IS NOT NULL AND p.location_name != ''
    GROUP BY p.location_name
    ORDER BY cnt DESC
    LIMIT 24
  `).all());

  const extRows = /** @type {Array<{ ext: string; cnt: number }>} */ (db.prepare(`
    SELECT p.ext AS ext, COUNT(*) AS cnt
    FROM photos p
    WHERE p.missing = 0 AND p.trashed_at IS NULL
    GROUP BY p.ext
    ORDER BY cnt DESC
  `).all());

  const classifyCostUsd = Number(counts?.classify_cost_usd) || 0;
  const embedCostUsd = Number(counts?.embed_cost_usd) || 0;

  return {
    totalActive: Number(counts?.total_active) || 0,
    classified: Number(counts?.classified) || 0,
    pending: Number(counts?.pending) || 0,
    failed: Number(counts?.failed) || 0,
    embedded: Number(counts?.embedded) || 0,
    trashCandidates: Number(counts?.trash_candidates) || 0,
    sensitiveCount: Number(counts?.sensitive_count) || 0,
    inTrashCount: Number(trashedRow?.cnt) || 0,
    totalInputTokens: Number(counts?.total_input_tokens) || 0,
    totalOutputTokens: Number(counts?.total_output_tokens) || 0,
    classifyCostUsd: Number(classifyCostUsd.toFixed(6)),
    embedCostUsd: Number(embedCostUsd.toFixed(6)),
    estimatedCostUsd: Number((classifyCostUsd + embedCostUsd).toFixed(6)),
    categories,
    years: yearRows.map(r => ({
      year: r.year,
      total: Number(r.total) || 0,
      classified: Number(r.classified) || 0,
    })),
    locations: locationRows.map(r => ({
      name: r.location,
      count: Number(r.cnt) || 0,
    })),
    formats: extRows.map(r => ({
      ext: r.ext,
      count: Number(r.cnt) || 0,
    })),
  };
}

/**
 * Hybrid semantic + Chinese keyword/OCR/location/FTS search.
 * @param {DatabaseSync} db
 * @param {{
 *   query: string;
 *   queryVector?: Float32Array | null;
 *   category?: string;
 *   year?: string;
 *   location?: string;
 *   includeTrash?: boolean;
 *   limit?: number;
 * }} opts
 */
export function hybridSearchPhotos(db, opts) {
  const cleanQuery = String(opts.query ?? '').trim();
  const limit = Math.max(1, Math.min(100, Math.round(Number(opts.limit) || 24)));
  const where = ['p.missing = 0'];
  const params = [];

  if (!opts.includeTrash) {
    where.push('p.trashed_at IS NULL');
  }
  if (opts.category && opts.category !== 'all') {
    where.push('a.category = ?');
    params.push(opts.category);
  }
  if (opts.year && opts.year !== 'all') {
    where.push('p.year = ?');
    params.push(opts.year);
  }
  if (opts.location && opts.location !== 'all') {
    where.push('p.location_name LIKE ?');
    params.push(`%${opts.location}%`);
  }

  const whereSql = where.join(' AND ');
  const rows = /** @type {any[]} */ (db.prepare(`
    SELECT
      p.*,
      a.status AS ai_status,
      a.category,
      a.tags_json,
      a.tags_text,
      a.caption,
      a.ocr_text,
      a.quality_score,
      a.trash_flag,
      a.trash_reason,
      a.is_sensitive,
      a.manual_keep,
      a.manual_override,
      a.model,
      a.service_tier,
      a.resolution,
      a.input_tokens,
      a.output_tokens,
      a.estimated_cost_usd,
      a.error,
      a.classified_at,
      e.vector AS embed_vector,
      CASE WHEN e.photo_id IS NOT NULL THEN 1 ELSE 0 END AS has_embedding
    FROM photos p
    LEFT JOIN photo_ai a ON a.photo_id = p.id
    LEFT JOIN photo_embeddings e ON e.photo_id = p.id
    WHERE ${whereSql}
  `).all(...params));

  const queryLower = cleanQuery.toLowerCase();
  const terms = queryLower
    .split(/[\s,，。、；;!?！？/|]+/)
    .map(t => t.trim())
    .filter(Boolean);

  // Extract optional 4-digit year hint from natural language (e.g. "2023年海边")
  const yearMatch = cleanQuery.match(/(20[0-3]\d)/);
  const yearHint = yearMatch ? yearMatch[1] : null;

  /** @type {Array<{ row: any; vectorSim: number; textScore: number; reasons: string[] }>} */
  const scored = [];

  for (const row of rows) {
    let vectorSim = 0;
    if (opts.queryVector && row.embed_vector) {
      const vec = blobToFloat32(row.embed_vector);
      if (vec.length === opts.queryVector.length) {
        vectorSim = dotProduct(opts.queryVector, vec);
      }
    }

    let textScore = 0;
    const reasons = [];

    if (terms.length > 0) {
      const caption = String(row.caption ?? '').toLowerCase();
      const tagsText = String(row.tags_text ?? '').toLowerCase();
      const ocrText = String(row.ocr_text ?? '').toLowerCase();
      const locationName = String(row.location_name ?? '').toLowerCase();
      const category = String(row.category ?? '').toLowerCase();
      const relPath = String(row.rel_path ?? '').toLowerCase();
      const takenAt = String(row.taken_at ?? '').toLowerCase();

      let hitOcr = false;
      let hitTags = false;
      let hitCaption = false;
      let hitLocation = false;
      let hitCategory = false;

      // Exact full query phrase boosts
      if (queryLower.length >= 2) {
        if (ocrText.includes(queryLower)) { textScore += 3.0; hitOcr = true; }
        if (tagsText.includes(queryLower)) { textScore += 2.4; hitTags = true; }
        if (caption.includes(queryLower)) { textScore += 2.0; hitCaption = true; }
        if (locationName.includes(queryLower)) { textScore += 2.2; hitLocation = true; }
        if (category.includes(queryLower)) { textScore += 1.6; hitCategory = true; }
      }

      for (const term of terms) {
        if (term.length < 1) continue;
        if (ocrText.includes(term)) { textScore += 1.8; hitOcr = true; }
        if (tagsText.includes(term)) { textScore += 1.4; hitTags = true; }
        if (caption.includes(term)) { textScore += 1.1; hitCaption = true; }
        if (locationName.includes(term)) { textScore += 1.5; hitLocation = true; }
        if (category.includes(term)) { textScore += 1.0; hitCategory = true; }
        if (relPath.includes(term) || takenAt.includes(term)) { textScore += 0.6; }
      }

      if (yearHint && row.year === yearHint) {
        textScore += 0.9;
        reasons.push(`${yearHint} 年`);
      }
      if (hitOcr) reasons.push('OCR 文字命中');
      if (hitTags) reasons.push('标签命中');
      if (hitLocation) reasons.push('地点命中');
      if (hitCategory) reasons.push('分类命中');
      if (hitCaption && !hitTags && !hitOcr) reasons.push('画面描述命中');
    }

    if (opts.queryVector && vectorSim > 0.22) {
      reasons.unshift(`语义相关 ${Math.round(vectorSim * 100)}%`);
    }

    if (cleanQuery && textScore <= 0 && vectorSim < 0.24) {
      continue;
    }

    scored.push({ row, vectorSim, textScore, reasons });
  }

  // Reciprocal Rank Fusion (RRF) between vector ranking and lexical ranking
  const byVector = [...scored]
    .filter(item => item.vectorSim > 0)
    .sort((a, b) => b.vectorSim - a.vectorSim);
  const byText = [...scored]
    .filter(item => item.textScore > 0)
    .sort((a, b) => b.textScore - a.textScore);

  const vecRank = new Map(byVector.map((item, idx) => [item.row.id, idx + 1]));
  const textRank = new Map(byText.map((item, idx) => [item.row.id, idx + 1]));

  const K = 40;
  const ranked = scored.map(item => {
    const vr = vecRank.get(item.row.id);
    const tr = textRank.get(item.row.id);
    const rrf = (vr ? 1.2 / (K + vr) : 0) + (tr ? 1.5 / (K + tr) : 0);
    // Add direct calibrated cosine signal so strong semantic hits surface cleanly even with few rows
    const combined = rrf * 100 + item.vectorSim * 3.2 + Math.min(4.0, item.textScore * 0.55);
    return {
      ...formatPhotoRow(item.row),
      matchScore: Number(combined.toFixed(4)),
      vectorSimilarity: item.vectorSim > 0 ? Number(item.vectorSim.toFixed(4)) : null,
      matchReasons: item.reasons.slice(0, 4),
    };
  });

  ranked.sort((a, b) => b.matchScore - a.matchScore);
  return ranked.slice(0, limit);
}

/**
 * Find exact-duplicate (sha256) and burst/near-duplicate groups (time window + vector similarity).
 * @param {DatabaseSync} db
 * @param {{ minSimilarity?: number; maxGapSec?: number; limit?: number }} [opts]
 */
export function computeBurstGroups(db, opts = {}) {
  const minSimilarity = Math.max(0.75, Math.min(0.995, Number(opts.minSimilarity) || 0.90));
  const maxGapMs = Math.max(5, Math.min(86400, Number(opts.maxGapSec) || 120)) * 1000;
  const limit = Math.max(1, Math.min(100, Math.round(Number(opts.limit) || 40)));

  const rows = /** @type {any[]} */ (db.prepare(`
    SELECT
      p.*,
      a.status AS ai_status,
      a.category,
      a.tags_json,
      a.tags_text,
      a.caption,
      a.ocr_text,
      a.quality_score,
      a.trash_flag,
      a.trash_reason,
      a.is_sensitive,
      a.manual_keep,
      a.manual_override,
      a.model,
      a.service_tier,
      a.resolution,
      a.input_tokens,
      a.output_tokens,
      a.estimated_cost_usd,
      a.error,
      a.classified_at,
      e.vector AS embed_vector,
      CASE WHEN e.photo_id IS NOT NULL THEN 1 ELSE 0 END AS has_embedding
    FROM photos p
    LEFT JOIN photo_ai a ON a.photo_id = p.id
    LEFT JOIN photo_embeddings e ON e.photo_id = p.id
    WHERE p.missing = 0 AND p.trashed_at IS NULL
    ORDER BY COALESCE(p.taken_ts, p.mtime_ms) ASC, p.id ASC
  `).all());

  /** @type {Map<number, number>} */
  const parent = new Map();
  /** @type {Map<number, { reason: 'exact_duplicate' | 'burst_similar'; maxSim: number }>} */
  const edgeMeta = new Map();

  const find = (i) => {
    let cur = i;
    while (parent.get(cur) !== cur) {
      cur = parent.get(cur);
    }
    let walk = i;
    while (parent.get(walk) !== cur) {
      const next = parent.get(walk);
      parent.set(walk, cur);
      walk = next;
    }
    return cur;
  };

  const union = (a, b, reason, sim) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) {
      parent.set(rb, ra);
    }
    const root = find(a);
    const prev = edgeMeta.get(root);
    if (!prev) {
      edgeMeta.set(root, { reason, maxSim: sim });
    } else {
      edgeMeta.set(root, {
        reason: prev.reason === 'exact_duplicate' || reason === 'exact_duplicate'
          ? 'exact_duplicate'
          : 'burst_similar',
        maxSim: Math.max(prev.maxSim, sim),
      });
    }
  };

  for (let i = 0; i < rows.length; i += 1) {
    parent.set(i, i);
  }

  // 1. Exact SHA-256 duplicates
  /** @type {Map<string, number>} */
  const firstBySha = new Map();
  for (let i = 0; i < rows.length; i += 1) {
    const sha = rows[i].sha256;
    if (!sha) continue;
    const prevIdx = firstBySha.get(sha);
    if (prevIdx !== undefined) {
      union(prevIdx, i, 'exact_duplicate', 1.0);
    } else {
      firstBySha.set(sha, i);
    }
  }

  // 2. Time-windowed multimodal vector bursts
  const vectors = rows.map(r => (r.embed_vector ? blobToFloat32(r.embed_vector) : null));
  const timestamps = rows.map(r => Number(r.taken_ts ?? r.mtime_ms) || 0);

  for (let i = 0; i < rows.length; i += 1) {
    const vi = vectors[i];
    if (!vi) continue;
    const ti = timestamps[i];
    for (let j = i + 1; j < rows.length; j += 1) {
      const tj = timestamps[j];
      if (tj - ti > maxGapMs) break;
      const vj = vectors[j];
      if (!vj || vj.length !== vi.length) continue;
      const sim = dotProduct(vi, vj);
      if (sim >= minSimilarity) {
        union(i, j, 'burst_similar', sim);
      }
    }
  }

  /** @type {Map<number, number[]>} */
  const buckets = new Map();
  for (let i = 0; i < rows.length; i += 1) {
    const r = find(i);
    const list = buckets.get(r);
    if (list) list.push(i);
    else buckets.set(r, [i]);
  }

  const groups = [];
  for (const [root, indices] of buckets.entries()) {
    if (indices.length < 2) continue;
    const meta = edgeMeta.get(root) ?? { reason: 'burst_similar', maxSim: minSimilarity };
    const members = indices.map(idx => formatPhotoRow(rows[idx]));
    // Rank best photo to keep: manualKeep > non-trash > higher qualityScore > larger file > earlier shot
    members.sort((a, b) => {
      if (a.manualKeep !== b.manualKeep) return a.manualKeep ? -1 : 1;
      const aOk = a.trashFlag === 'none' ? 1 : 0;
      const bOk = b.trashFlag === 'none' ? 1 : 0;
      if (aOk !== bOk) return bOk - aOk;
      const qa = a.qualityScore ?? 3;
      const qb = b.qualityScore ?? 3;
      if (qa !== qb) return qb - qa;
      if (a.sizeBytes !== b.sizeBytes) return b.sizeBytes - a.sizeBytes;
      return (a.takenTs ?? a.mtimeMs) - (b.takenTs ?? b.mtimeMs);
    });
    const bestId = members[0].id;
    const tsValues = members.map(m => m.takenTs ?? m.mtimeMs).filter(Boolean);
    const latestTs = tsValues.length > 0 ? Math.max(...tsValues) : 0;
    groups.push({
      groupId: `grp-${bestId}`,
      reason: meta.reason,
      maxSimilarity: Number(meta.maxSim.toFixed(4)),
      count: members.length,
      recommendedKeepId: bestId,
      latestTs,
      takenAt: members[0].takenAt,
      locationName: members.find(m => m.locationName)?.locationName ?? null,
      members: members.map(m => ({
        ...m,
        recommendedKeep: m.id === bestId,
      })),
    });
  }

  groups.sort((a, b) => b.latestTs - a.latestTs);
  return groups.slice(0, limit);
}

/**
 * Find visually similar neighbors for a photo detail panel.
 * @param {DatabaseSync} db
 * @param {string} photoId
 * @param {number} [limit]
 */
export function findSimilarPhotos(db, photoId, limit = 8) {
  const target = /** @type {any} */ (db.prepare(
    'SELECT vector FROM photo_embeddings WHERE photo_id = ?',
  ).get(photoId));
  if (!target?.vector) return [];
  const targetVec = blobToFloat32(target.vector);

  const rows = /** @type {any[]} */ (db.prepare(`
    SELECT
      p.*,
      a.status AS ai_status,
      a.category,
      a.tags_json,
      a.tags_text,
      a.caption,
      a.ocr_text,
      a.quality_score,
      a.trash_flag,
      a.trash_reason,
      a.is_sensitive,
      a.manual_keep,
      a.manual_override,
      a.model,
      a.service_tier,
      a.resolution,
      a.input_tokens,
      a.output_tokens,
      a.estimated_cost_usd,
      a.error,
      a.classified_at,
      e.vector AS embed_vector,
      1 AS has_embedding
    FROM photo_embeddings e
    JOIN photos p ON p.id = e.photo_id
    LEFT JOIN photo_ai a ON a.photo_id = p.id
    WHERE p.id != ? AND p.missing = 0 AND p.trashed_at IS NULL
  `).all(photoId));

  const scored = [];
  for (const row of rows) {
    const vec = blobToFloat32(row.embed_vector);
    if (vec.length !== targetVec.length) continue;
    const sim = dotProduct(targetVec, vec);
    if (sim >= 0.65) {
      scored.push({
        ...formatPhotoRow(row),
        similarity: Number(sim.toFixed(4)),
      });
    }
  }
  scored.sort((a, b) => b.similarity - a.similarity);
  return scored.slice(0, limit);
}

/**
 * Job helpers
 * @param {DatabaseSync} db
 * @param {{ id: string; kind: string; total: number; message?: string }} job
 */
export function createJobRecord(db, job) {
  const now = Date.now();
  db.prepare(`
    INSERT INTO photo_jobs (
      id, kind, status, total, processed, succeeded, failed,
      input_tokens, output_tokens, estimated_cost_usd, message,
      started_at, updated_at, finished_at
    ) VALUES (?, ?, 'running', ?, 0, 0, 0, 0, 0, 0, ?, ?, ?, NULL)
  `).run(job.id, job.kind, job.total, job.message ?? '', now, now);
}

/**
 * @param {DatabaseSync} db
 * @param {string} jobId
 * @param {{
 *   status?: string;
 *   total?: number;
 *   processed?: number;
 *   succeeded?: number;
 *   failed?: number;
 *   inputTokens?: number;
 *   outputTokens?: number;
 *   estimatedCostUsd?: number;
 *   message?: string;
 *   finishedAt?: number | null;
 * }} patch
 */
export function updateJobRecord(db, jobId, patch) {
  const cur = /** @type {any} */ (db.prepare('SELECT * FROM photo_jobs WHERE id = ?').get(jobId));
  if (!cur) return;
  db.prepare(`
    UPDATE photo_jobs SET
      status = ?,
      total = ?,
      processed = ?,
      succeeded = ?,
      failed = ?,
      input_tokens = ?,
      output_tokens = ?,
      estimated_cost_usd = ?,
      message = ?,
      updated_at = ?,
      finished_at = ?
    WHERE id = ?
  `).run(
    patch.status ?? cur.status,
    patch.total ?? cur.total,
    patch.processed ?? cur.processed,
    patch.succeeded ?? cur.succeeded,
    patch.failed ?? cur.failed,
    patch.inputTokens ?? cur.input_tokens,
    patch.outputTokens ?? cur.output_tokens,
    patch.estimatedCostUsd ?? cur.estimated_cost_usd,
    patch.message ?? cur.message,
    Date.now(),
    patch.finishedAt !== undefined ? patch.finishedAt : cur.finished_at,
    jobId,
  );
}

/**
 * @param {DatabaseSync} db
 */
export function getLatestJob(db) {
  const row = /** @type {any} */ (db.prepare(
    'SELECT * FROM photo_jobs ORDER BY started_at DESC LIMIT 1',
  ).get());
  if (!row) return null;
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    total: Number(row.total) || 0,
    processed: Number(row.processed) || 0,
    succeeded: Number(row.succeeded) || 0,
    failed: Number(row.failed) || 0,
    inputTokens: Number(row.input_tokens) || 0,
    outputTokens: Number(row.output_tokens) || 0,
    estimatedCostUsd: Number(row.estimated_cost_usd) || 0,
    message: row.message ?? '',
    startedAt: Number(row.started_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
    finishedAt: row.finished_at ? Number(row.finished_at) : null,
  };
}

/**
 * Mark orphaned running jobs after process restart as interrupted/cancelled.
 * @param {DatabaseSync} db
 * @param {string | null} activeJobId
 */
export function reconcileStaleJobs(db, activeJobId) {
  const now = Date.now();
  if (activeJobId) {
    db.prepare(`
      UPDATE photo_jobs
      SET status = 'cancelled', message = '后台进程重启，任务已中断（可续跑）', updated_at = ?, finished_at = ?
      WHERE status = 'running' AND id != ?
    `).run(now, now, activeJobId);
  } else {
    db.prepare(`
      UPDATE photo_jobs
      SET status = 'cancelled', message = '后台进程重启，任务已中断（可续跑）', updated_at = ?, finished_at = ?
      WHERE status = 'running'
    `).run(now, now);
  }
}
