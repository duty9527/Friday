import { execFile } from 'node:child_process';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { lstat, mkdir, readFile, realpath, rename, stat, unlink } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { resolvePluginDataDir } from './paths.js';

const execFileAsync = promisify(execFile);

const PHOTO_ID_RE = /^[a-f0-9]{16,32}$/i;
const SECRET_HEX_RE = /^[a-f0-9]{64}$/i;
const THUMB_PATH_RE = /^\/media\/photos\/thumb\/([a-f0-9]{16,32})\.jpg$/i;
const PREVIEW_PATH_RE = /^\/media\/photos\/preview\/([a-f0-9]{16,32})\.jpg$/i;
const ORIGINAL_PATH_RE = /^\/media\/photos\/original\/([a-f0-9]{16,32})$/i;

const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.dng': 'image/x-adobe-dng',
};

const BROWSER_NATIVE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);
const DIRECT_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;
const FULL_TRANSCODE_MAX_EDGE = 4096;

export class PhotosMediaError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'PhotosMediaError';
  }
}

function isPathInside(rootReal: string, targetReal: string): boolean {
  if (targetReal === rootReal) return true;
  const prefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`;
  return targetReal.startsWith(prefix);
}

async function readJsonSafe<T>(filePath: string): Promise<T | undefined> {
  try {
    const raw = await readFile(filePath, 'utf8');
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

export interface PhotosMediaPaths {
  pluginDataDir: string;
  photosDir: string;
  dataRoot: string;
  trashDir: string;
  dbPath: string;
  thumbsDir: string;
  previewsDir: string;
}

export async function resolvePhotosMediaPaths(home: string): Promise<PhotosMediaPaths> {
  const pluginDataDir = resolvePluginDataDir(home, 'photos');
  const cfg = await readJsonSafe<{
    photosDir?: unknown;
    dataRoot?: unknown;
    trashDir?: unknown;
  }>(join(pluginDataDir, 'config.json'));

  const photosDir = typeof cfg?.photosDir === 'string' && cfg.photosDir.trim()
    ? resolve(cfg.photosDir.trim())
    : (existsSync('/mnt/photos/photos') ? '/mnt/photos/photos' : join(resolve(home), 'photos'));
  const dataRoot = typeof cfg?.dataRoot === 'string' && cfg.dataRoot.trim()
    ? resolve(cfg.dataRoot.trim())
    : (existsSync('/mnt/data') ? '/mnt/data/friday-photos' : resolve(pluginDataDir));
  const trashDir = typeof cfg?.trashDir === 'string' && cfg.trashDir.trim()
    ? resolve(cfg.trashDir.trim())
    : (photosDir === '/mnt/photos/photos' || photosDir.startsWith('/mnt/photos/')
      ? '/mnt/photos/.friday-trash'
      : join(dataRoot, 'trash'));

  return {
    pluginDataDir,
    photosDir,
    dataRoot,
    trashDir,
    dbPath: join(dataRoot, 'photos.sqlite'),
    thumbsDir: join(dataRoot, 'thumbs'),
    previewsDir: join(dataRoot, 'previews'),
  };
}

export async function readPhotosStreamSecret(home: string): Promise<string | undefined> {
  try {
    const secretPath = join(resolvePluginDataDir(home, 'photos'), 'stream-secret');
    const raw = (await readFile(secretPath, 'utf8')).trim();
    return SECRET_HEX_RE.test(raw) ? raw.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

export function signPhotosMediaToken(secret: string, scope: string, expSec: number): string {
  return createHmac('sha256', secret.toLowerCase()).update(`${scope}:${expSec}`).digest('hex');
}

export function verifyPhotosMediaToken(
  secret: string,
  scope: string,
  expSec: number,
  sig: string,
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  if (!SECRET_HEX_RE.test(secret)) return false;
  if (!scope) return false;
  if (!Number.isSafeInteger(expSec) || expSec < nowSec) return false;
  if (!SECRET_HEX_RE.test(sig)) return false;
  const expected = signPhotosMediaToken(secret, scope, expSec);
  const sigBuf = Buffer.from(sig.toLowerCase(), 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');
  return sigBuf.length === expBuf.length && timingSafeEqual(sigBuf, expBuf);
}

async function requireValidPhotoToken(home: string, url: URL, scope: string): Promise<void> {
  const secret = await readPhotosStreamSecret(home);
  if (!secret) throw new PhotosMediaError(403, 'Photos stream secret unavailable');
  const expRaw = url.searchParams.get('exp');
  const sig = url.searchParams.get('sig') ?? '';
  const expSec = expRaw !== null ? Number(expRaw) : NaN;
  if (!verifyPhotosMediaToken(secret, scope, expSec, sig)) {
    throw new PhotosMediaError(403, 'Invalid or expired photo media token');
  }
}

interface PhotoDbLookup {
  id: string;
  rel_path: string;
  file_name: string;
  ext: string;
  thumb_rel_path: string | null;
  trashed_at: number | null;
  trash_rel_path: string | null;
}

function lookupPhotoRow(dbPath: string, photoId: string): PhotoDbLookup | undefined {
  if (!existsSync(dbPath)) return undefined;
  const db = new DatabaseSync(dbPath, { open: true, readOnly: true });
  try {
    const row = db.prepare(`
      SELECT id, rel_path, file_name, ext, thumb_rel_path, trashed_at, trash_rel_path
      FROM photos
      WHERE id = ?
    `).get(photoId) as PhotoDbLookup | undefined;
    return row ?? undefined;
  } finally {
    db.close();
  }
}

async function resolveContainedRegularFile(rootDir: string, candidatePath: string): Promise<{ filePath: string; size: number } | undefined> {
  let rootReal: string;
  let fileReal: string;
  try {
    [rootReal, fileReal] = await Promise.all([realpath(rootDir), realpath(candidatePath)]);
  } catch {
    return undefined;
  }
  if (!isPathInside(rootReal, fileReal)) return undefined;
  const info = await lstat(fileReal).catch(() => null);
  if (!info || !info.isFile() || info.isSymbolicLink()) return undefined;
  return { filePath: fileReal, size: info.size };
}

async function convertJpegOnDemand(srcPath: string, dstPath: string, maxEdge: number, quality: number): Promise<boolean> {
  await mkdir(dirname(dstPath), { recursive: true, mode: 0o700 });
  const tmpPath = `${dstPath}.${process.pid}.${Date.now()}.tmp.jpg`;
  const srcExt = extname(srcPath).toLowerCase();
  const decodeHints = (srcExt === '.jpg' || srcExt === '.jpeg')
    ? ['-define', `jpeg:size=${maxEdge * 2}x${maxEdge * 2}`]
    : [];
  try {
    await execFileAsync('convert', [
      '-quiet',
      ...decodeHints,
      `${srcPath}[0]`,
      '-auto-orient',
      '-thumbnail',
      `${maxEdge}x${maxEdge}>`,
      '-strip',
      '-colorspace',
      'sRGB',
      '-quality',
      String(quality),
      `jpeg:${tmpPath}`,
    ], { timeout: 60_000, maxBuffer: 1024 * 1024 });
    await rename(tmpPath, dstPath);
    return true;
  } catch {
    await unlink(tmpPath).catch(() => {});
    return false;
  }
}

function streamFileResponse(
  incoming: IncomingMessage,
  response: ServerResponse,
  filePath: string,
  size: number,
  mime: string,
  downloadName?: string,
): Promise<void> {
  const headers: Record<string, string> = {
    'content-type': mime,
    'content-length': String(size),
    'cache-control': 'private, max-age=3600',
    'x-content-type-options': 'nosniff',
  };
  if (downloadName) {
    const safeAscii = basename(downloadName).replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    const encoded = encodeURIComponent(basename(downloadName));
    headers['content-disposition'] = `attachment; filename="${safeAscii}"; filename*=UTF-8''${encoded}`;
  }
  response.writeHead(200, headers);
  if ((incoming.method ?? 'GET') === 'HEAD') {
    response.end();
    return Promise.resolve();
  }
  return new Promise<void>((resolveStream, rejectStream) => {
    const stream = createReadStream(filePath);
    const cleanup = () => {
      stream.off('error', onError);
      response.off('close', onClose);
      response.off('finish', onFinish);
    };
    const onError = (err: Error) => {
      cleanup();
      if (!response.headersSent) rejectStream(err);
      else response.destroy(err);
    };
    const onClose = () => {
      cleanup();
      stream.destroy();
      resolveStream();
    };
    const onFinish = () => {
      cleanup();
      resolveStream();
    };
    stream.once('error', onError);
    response.once('close', onClose);
    response.once('finish', onFinish);
    stream.pipe(response);
  });
}

async function resolveOriginalSource(paths: PhotosMediaPaths, row: PhotoDbLookup): Promise<{ filePath: string; size: number } | undefined> {
  if (row.trashed_at && row.trash_rel_path) {
    return resolveContainedRegularFile(paths.trashDir, resolve(paths.trashDir, row.trash_rel_path));
  }
  return resolveContainedRegularFile(paths.photosDir, resolve(paths.photosDir, row.rel_path));
}

export async function servePhotosMedia(
  home: string,
  incoming: IncomingMessage,
  response: ServerResponse,
  url: URL,
): Promise<void> {
  const method = incoming.method ?? 'GET';
  if (method !== 'GET' && method !== 'HEAD') {
    throw new PhotosMediaError(405, 'Method not allowed');
  }

  const thumbMatch = THUMB_PATH_RE.exec(url.pathname);
  if (thumbMatch) {
    const photoId = thumbMatch[1]!.toLowerCase();
    if (!PHOTO_ID_RE.test(photoId)) throw new PhotosMediaError(400, 'Invalid photo ID');
    await requireValidPhotoToken(home, url, `thumb:${photoId}`);
    const paths = await resolvePhotosMediaPaths(home);
    const row = lookupPhotoRow(paths.dbPath, photoId);
    if (!row) throw new PhotosMediaError(404, 'Photo not found');

    const thumbRel = row.thumb_rel_path || `${photoId.slice(0, 2)}/${photoId}.jpg`;
    const thumbCandidate = resolve(paths.thumbsDir, thumbRel);
    let resolvedThumb = await resolveContainedRegularFile(paths.thumbsDir, thumbCandidate);
    if (!resolvedThumb) {
      const source = await resolveOriginalSource(paths, row);
      if (!source) throw new PhotosMediaError(404, 'Photo source file missing');
      const ok = await convertJpegOnDemand(source.filePath, thumbCandidate, 768, 82);
      if (ok) {
        resolvedThumb = await resolveContainedRegularFile(paths.thumbsDir, thumbCandidate);
      } else if (BROWSER_NATIVE_EXTS.has(row.ext.toLowerCase())) {
        resolvedThumb = source;
      }
    }
    if (!resolvedThumb) throw new PhotosMediaError(404, 'Thumbnail unavailable');
    const mime = IMAGE_MIME_BY_EXT[extname(resolvedThumb.filePath).toLowerCase()] ?? 'image/jpeg';
    await streamFileResponse(incoming, response, resolvedThumb.filePath, resolvedThumb.size, mime);
    return;
  }

  const previewMatch = PREVIEW_PATH_RE.exec(url.pathname);
  if (previewMatch) {
    const photoId = previewMatch[1]!.toLowerCase();
    if (!PHOTO_ID_RE.test(photoId)) throw new PhotosMediaError(400, 'Invalid photo ID');
    await requireValidPhotoToken(home, url, `preview:${photoId}`);
    const paths = await resolvePhotosMediaPaths(home);
    const row = lookupPhotoRow(paths.dbPath, photoId);
    if (!row) throw new PhotosMediaError(404, 'Photo not found');

    const source = await resolveOriginalSource(paths, row);
    if (!source) throw new PhotosMediaError(404, 'Photo source file missing');

    const ext = extname(source.filePath).toLowerCase();
    if (BROWSER_NATIVE_EXTS.has(ext) && source.size <= DIRECT_PREVIEW_MAX_BYTES) {
      const mime = IMAGE_MIME_BY_EXT[ext] ?? 'image/jpeg';
      await streamFileResponse(incoming, response, source.filePath, source.size, mime);
      return;
    }

    const previewCandidate = resolve(paths.previewsDir, `${photoId.slice(0, 2)}/${photoId}.jpg`);
    let resolvedPreview = await resolveContainedRegularFile(paths.previewsDir, previewCandidate);
    if (!resolvedPreview) {
      const ok = await convertJpegOnDemand(source.filePath, previewCandidate, 1600, 88);
      if (ok) {
        resolvedPreview = await resolveContainedRegularFile(paths.previewsDir, previewCandidate);
      }
    }
    if (resolvedPreview) {
      await streamFileResponse(incoming, response, resolvedPreview.filePath, resolvedPreview.size, 'image/jpeg');
      return;
    }

    // Fallback to thumbnail or native source
    const thumbRel = row.thumb_rel_path || `${photoId.slice(0, 2)}/${photoId}.jpg`;
    const thumbFallback = await resolveContainedRegularFile(paths.thumbsDir, resolve(paths.thumbsDir, thumbRel));
    if (thumbFallback) {
      await streamFileResponse(incoming, response, thumbFallback.filePath, thumbFallback.size, 'image/jpeg');
      return;
    }
    if (BROWSER_NATIVE_EXTS.has(ext)) {
      const mime = IMAGE_MIME_BY_EXT[ext] ?? 'image/jpeg';
      await streamFileResponse(incoming, response, source.filePath, source.size, mime);
      return;
    }
    throw new PhotosMediaError(404, 'Preview unavailable');
  }

  const origMatch = ORIGINAL_PATH_RE.exec(url.pathname);
  if (origMatch) {
    const photoId = origMatch[1]!.toLowerCase();
    if (!PHOTO_ID_RE.test(photoId)) throw new PhotosMediaError(400, 'Invalid photo ID');
    await requireValidPhotoToken(home, url, `original:${photoId}`);
    const paths = await resolvePhotosMediaPaths(home);
    const row = lookupPhotoRow(paths.dbPath, photoId);
    if (!row) throw new PhotosMediaError(404, 'Photo not found');

    const source = await resolveOriginalSource(paths, row);
    if (!source) throw new PhotosMediaError(404, 'Photo source file missing');
    const ext = extname(source.filePath).toLowerCase();
    const inlineView = url.searchParams.get('inline') === '1';

    if (inlineView && !BROWSER_NATIVE_EXTS.has(ext)) {
      const fullCandidate = resolve(paths.previewsDir, `${photoId.slice(0, 2)}/${photoId}.full.jpg`);
      let resolvedFull = await resolveContainedRegularFile(paths.previewsDir, fullCandidate);
      if (!resolvedFull) {
        const ok = await convertJpegOnDemand(source.filePath, fullCandidate, FULL_TRANSCODE_MAX_EDGE, 92);
        if (ok) {
          resolvedFull = await resolveContainedRegularFile(paths.previewsDir, fullCandidate);
        }
      }
      if (!resolvedFull) {
        const previewCandidate = resolve(paths.previewsDir, `${photoId.slice(0, 2)}/${photoId}.jpg`);
        resolvedFull = await resolveContainedRegularFile(paths.previewsDir, previewCandidate);
      }
      if (!resolvedFull) {
        const thumbRel = row.thumb_rel_path || `${photoId.slice(0, 2)}/${photoId}.jpg`;
        resolvedFull = await resolveContainedRegularFile(paths.thumbsDir, resolve(paths.thumbsDir, thumbRel));
      }
      if (!resolvedFull) throw new PhotosMediaError(404, 'Original image unavailable for browser preview');
      await streamFileResponse(incoming, response, resolvedFull.filePath, resolvedFull.size, 'image/jpeg');
      return;
    }

    const mime = IMAGE_MIME_BY_EXT[ext] ?? 'application/octet-stream';
    const download = !inlineView && url.searchParams.get('download') === '1';
    const info = await stat(source.filePath);
    await streamFileResponse(
      incoming,
      response,
      source.filePath,
      info.size,
      mime,
      download ? row.file_name : undefined,
    );
    return;
  }

  throw new PhotosMediaError(404, 'Not found');
}
