import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, realpath, stat, writeFile, type FileHandle } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, extname, join, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import { resolvePluginDataDir } from './paths.js';

const SECRET_HEX_RE = /^[a-f0-9]{64}$/i;
const CAM_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const PERSON_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const RAW_REL_RE = /^\d{4}-\d{2}-\d{2}\/\d{2}-\d{2}-\d{2}\.mp4$/;
const SAVED_REL_RE = /^[A-Za-z0-9._-]{1,120}\.mp4$/;
const REF_FILE_RE = /^[A-Za-z0-9._-]{1,120}\.(?:jpg|jpeg|png|webp)$/i;
const LIVE_PATH_RE = /^\/media\/camera\/live\/([a-z0-9][a-z0-9_-]{0,31})\/(sub|main)\.mp4$/;
const SNAPSHOT_PATH_RE = /^\/media\/camera\/snapshot\/([a-z0-9][a-z0-9_-]{0,31})\.jpg$/;
const RECORDING_PATH_RE = /^\/media\/camera\/recording\/([a-z0-9][a-z0-9_-]{0,31})\/(raw|saved)\/(.+)$/;
const REF_PATH_RE = /^\/media\/camera\/ref\/([a-z0-9][a-z0-9_-]{0,31})\/([A-Za-z0-9._-]{1,120}\.(?:jpg|jpeg|png|webp))$/i;
const MAX_REF_UPLOAD_BYTES = 8 * 1024 * 1024;
const MAX_REFS_PER_PERSON = 3;

const DEFAULT_GO2RTC_URL = 'http://127.0.0.1:1984';
const VIRTUAL_FMP4_CACHE_TTL_MS = 5 * 60_000;
const VIRTUAL_FMP4_CACHE_MAX = 24;

type VirtualFmp4Snapshot = {
  safeSize: number;
  mfra: Buffer;
  fragmentCount: number;
};

type CachedVirtualFmp4 = VirtualFmp4Snapshot & {
  createdAt: number;
};

const VIRTUAL_FMP4_CACHE = new Map<string, CachedVirtualFmp4>();

export function clearVirtualFmp4Cache(): void {
  VIRTUAL_FMP4_CACHE.clear();
}

export async function hasTrailingMfraBox(fh: FileHandle, fileSize: number): Promise<boolean> {
  if (fileSize < 24) return false;
  const mfroBuf = Buffer.allocUnsafe(16);
  const tailRead = await fh.read(mfroBuf, 0, 16, fileSize - 16);
  if (tailRead.bytesRead < 16) return false;
  if (mfroBuf.toString('ascii', 4, 8) !== 'mfro') return false;
  const mfraSize = mfroBuf.readUInt32BE(12);
  if (mfraSize < 24 || mfraSize > fileSize) return false;
  const mfraHdr = Buffer.allocUnsafe(8);
  const hdrRead = await fh.read(mfraHdr, 0, 8, fileSize - mfraSize);
  if (hdrRead.bytesRead < 8) return false;
  return mfraHdr.toString('ascii', 4, 8) === 'mfra';
}

function buildSyntheticMfra(
  trackEntries: Map<number, Array<{ time: bigint; moofOffset: bigint }>>,
): Buffer | null {
  if (trackEntries.size === 0) return null;
  const tfraBuffers: Buffer[] = [];
  let tfraTotalBytes = 0;

  for (const [trackId, entries] of trackEntries.entries()) {
    if (entries.length === 0) continue;
    const sz = 24 + entries.length * 19;
    const buf = Buffer.allocUnsafe(sz);
    buf.writeUInt32BE(sz, 0);
    buf.write('tfra', 4, 'ascii');
    buf.writeUInt32BE(0x01000000, 8); // version 1, flags 0
    buf.writeUInt32BE(trackId >>> 0, 12);
    buf.writeUInt32BE(0, 16); // length fields all 0 (1-byte traf/trun/sample numbers)
    buf.writeUInt32BE(entries.length, 20);
    let offset = 24;
    for (const entry of entries) {
      buf.writeBigUInt64BE(entry.time, offset);
      buf.writeBigUInt64BE(entry.moofOffset, offset + 8);
      buf[offset + 16] = 1;
      buf[offset + 17] = 1;
      buf[offset + 18] = 1;
      offset += 19;
    }
    tfraBuffers.push(buf);
    tfraTotalBytes += sz;
  }

  if (tfraBuffers.length === 0) return null;

  const mfraSize = 8 + tfraTotalBytes + 16;
  const mfra = Buffer.allocUnsafe(mfraSize);
  mfra.writeUInt32BE(mfraSize, 0);
  mfra.write('mfra', 4, 'ascii');
  let cursor = 8;
  for (const tfra of tfraBuffers) {
    tfra.copy(mfra, cursor);
    cursor += tfra.length;
  }
  mfra.writeUInt32BE(16, cursor);
  mfra.write('mfro', cursor + 4, 'ascii');
  mfra.writeUInt32BE(0, cursor + 8);
  mfra.writeUInt32BE(mfraSize, cursor + 12);
  return mfra;
}

export async function buildVirtualFmp4Snapshot(
  filePath: string,
  fileSize: number,
  mtimeMs: number,
  nowMs = Date.now(),
): Promise<VirtualFmp4Snapshot | null> {
  if (fileSize < 64) return null;
  let fh: FileHandle | undefined;
  try {
    fh = await open(filePath, 'r');
    const hdr = Buffer.allocUnsafe(16);
    const first = await fh.read(hdr, 0, 8, 0);
    if (first.bytesRead < 8 || hdr.toString('ascii', 4, 8) !== 'ftyp') {
      return null;
    }
    if (await hasTrailingMfraBox(fh, fileSize)) {
      return null;
    }

    let pos = 0;
    let hasMoov = false;
    let pendingMoof: { pos: number; size: number } | null = null;
    const pairs: Array<{ moofPos: number; moofSize: number; endPos: number }> = [];

    while (pos + 8 <= fileSize) {
      const readLen = Math.min(16, fileSize - pos);
      const { bytesRead } = await fh.read(hdr, 0, readLen, pos);
      if (bytesRead < 8) break;
      let size = hdr.readUInt32BE(0);
      const type = hdr.toString('ascii', 4, 8);
      if (size === 1) {
        if (bytesRead < 16) break;
        const big = hdr.readBigUInt64BE(8);
        if (big > BigInt(Number.MAX_SAFE_INTEGER)) break;
        size = Number(big);
      } else if (size === 0) {
        break;
      }
      if (size < 8 || pos + size > fileSize) break;

      if (type === 'moov') {
        hasMoov = true;
        pendingMoof = null;
      } else if (type === 'moof') {
        pendingMoof = { pos, size };
      } else if (type === 'mdat' && pendingMoof && pendingMoof.pos + pendingMoof.size === pos) {
        pairs.push({ moofPos: pendingMoof.pos, moofSize: pendingMoof.size, endPos: pos + size });
        pendingMoof = null;
      } else {
        pendingMoof = null;
      }

      pos += size;
    }

    if (!hasMoov || pairs.length === 0) return null;

    if (nowMs - mtimeMs < 4000 && pairs.length >= 2 && pairs[pairs.length - 1]!.endPos === fileSize) {
      pairs.pop();
    }

    const safeSize = pairs[pairs.length - 1]!.endPos;
    const trackEntries = new Map<number, Array<{ time: bigint; moofOffset: bigint }>>();

    for (const pair of pairs) {
      if (pair.moofSize > 256 * 1024) continue;
      const moofBuf = Buffer.allocUnsafe(pair.moofSize);
      const { bytesRead } = await fh.read(moofBuf, 0, pair.moofSize, pair.moofPos);
      if (bytesRead < pair.moofSize) continue;

      let off = 8;
      while (off + 8 <= moofBuf.length) {
        const cSize = moofBuf.readUInt32BE(off);
        const cType = moofBuf.toString('ascii', off + 4, off + 8);
        if (cSize < 8 || off + cSize > moofBuf.length) break;
        if (cType === 'traf') {
          let tOff = off + 8;
          const trafEnd = off + cSize;
          let trackId: number | null = null;
          let decodeTime: bigint | null = null;
          while (tOff + 8 <= trafEnd) {
            const tSize = moofBuf.readUInt32BE(tOff);
            const tType = moofBuf.toString('ascii', tOff + 4, tOff + 8);
            if (tSize < 8 || tOff + tSize > trafEnd) break;
            if (tType === 'tfhd' && tSize >= 16) {
              trackId = moofBuf.readUInt32BE(tOff + 12);
            } else if (tType === 'tfdt' && tSize >= 16) {
              const ver = moofBuf[tOff + 8] ?? 0;
              if (ver === 1 && tSize >= 20) {
                decodeTime = moofBuf.readBigUInt64BE(tOff + 12);
              } else if (ver === 0) {
                decodeTime = BigInt(moofBuf.readUInt32BE(tOff + 12));
              }
            }
            tOff += tSize;
          }
          if (trackId !== null && decodeTime !== null) {
            let list = trackEntries.get(trackId);
            if (!list) {
              list = [];
              trackEntries.set(trackId, list);
            }
            list.push({ time: decodeTime, moofOffset: BigInt(pair.moofPos) });
          }
        }
        off += cSize;
      }
    }

    const mfra = buildSyntheticMfra(trackEntries);
    if (!mfra) return null;

    return {
      safeSize,
      mfra,
      fragmentCount: pairs.length,
    };
  } finally {
    await fh?.close().catch(() => {});
  }
}

async function resolveVirtualFmp4ForRequest(
  fileReal: string,
  fileSize: number,
  mtimeMs: number,
  bucket: 'raw' | 'saved',
  url: URL,
): Promise<VirtualFmp4Snapshot | null> {
  if (bucket !== 'raw') return null;
  const nowMs = Date.now();
  const nonce = url.searchParams.get('_r') || url.searchParams.get('exp') || 'default';
  const cacheKey = `${fileReal}|${nonce}`;
  const cached = VIRTUAL_FMP4_CACHE.get(cacheKey);
  if (cached) {
    if (nowMs - cached.createdAt < VIRTUAL_FMP4_CACHE_TTL_MS && fileSize >= cached.safeSize) {
      return cached;
    }
    VIRTUAL_FMP4_CACHE.delete(cacheKey);
  }

  const snap = await buildVirtualFmp4Snapshot(fileReal, fileSize, mtimeMs, nowMs);
  if (!snap) return null;

  if (VIRTUAL_FMP4_CACHE.size >= VIRTUAL_FMP4_CACHE_MAX) {
    const oldestKey = VIRTUAL_FMP4_CACHE.keys().next().value;
    if (oldestKey !== undefined) VIRTUAL_FMP4_CACHE.delete(oldestKey);
  }
  VIRTUAL_FMP4_CACHE.set(cacheKey, { ...snap, createdAt: nowMs });
  return snap;
}

export class CameraMediaError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'CameraMediaError';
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

export function normalizeLoopbackGo2rtcUrl(rawUrl: unknown): string {
  const candidate = typeof rawUrl === 'string' && rawUrl.trim() ? rawUrl.trim() : DEFAULT_GO2RTC_URL;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new CameraMediaError(500, 'Invalid go2rtcUrl configuration');
  }
  if (parsed.protocol !== 'http:') {
    throw new CameraMediaError(500, 'go2rtcUrl must use http://');
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost') {
    throw new CameraMediaError(500, 'go2rtcUrl must bind to loopback (127.0.0.1 or localhost)');
  }
  return parsed.origin;
}

export async function resolveCameraConfig(home: string): Promise<{ storageDir: string; go2rtcUrl: string }> {
  const dataDir = resolvePluginDataDir(home, 'camera');
  const cfg = await readJsonSafe<{ storageDir?: unknown; go2rtcUrl?: unknown }>(join(dataDir, 'config.json'));
  const configuredStorage = typeof cfg?.storageDir === 'string' ? cfg.storageDir.trim() : '';
  const storageDir = configuredStorage
    ? resolve(configuredStorage)
    : (existsSync('/mnt/data/camera') ? '/mnt/data/camera' : join(resolve(home), 'camera'));
  const go2rtcUrl = normalizeLoopbackGo2rtcUrl(cfg?.go2rtcUrl);
  return { storageDir, go2rtcUrl };
}

export async function ensureCameraStreamSecret(home: string): Promise<string> {
  const dataDir = resolvePluginDataDir(home, 'camera');
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const existing = await readCameraStreamSecret(home);
  if (existing) return existing;
  const secretPath = join(dataDir, 'stream-secret');
  const secret = randomBytes(32).toString('hex');
  await writeFile(secretPath, `${secret}\n`, { encoding: 'utf8', mode: 0o600 });
  return secret;
}

export async function readCameraStreamSecret(home: string): Promise<string | undefined> {
  try {
    const secretPath = join(resolvePluginDataDir(home, 'camera'), 'stream-secret');
    const raw = (await readFile(secretPath, 'utf8')).trim();
    return SECRET_HEX_RE.test(raw) ? raw.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

export function signCameraToken(secret: string, scope: string, expSec: number): string {
  return createHmac('sha256', secret).update(`${scope}:${expSec}`).digest('hex');
}

export function verifyCameraToken(
  secret: string,
  scope: string,
  expSec: number,
  sig: string,
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  if (!SECRET_HEX_RE.test(secret)) return false;
  if (!scope || !Number.isSafeInteger(expSec) || expSec < nowSec) return false;
  if (!SECRET_HEX_RE.test(sig)) return false;
  const expected = signCameraToken(secret.toLowerCase(), scope, expSec);
  const sigBuf = Buffer.from(sig.toLowerCase(), 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');
  return sigBuf.length === expBuf.length && timingSafeEqual(sigBuf, expBuf);
}

function parseByteRange(
  rangeHeader: string,
  size: number,
): { ok: true; start: number; end: number } | { ok: false } {
  const trimmed = rangeHeader.trim();
  const match = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
  if (!match) return { ok: false };
  const rawStart = match[1] ?? '';
  const rawEnd = match[2] ?? '';
  if (!rawStart && !rawEnd) return { ok: false };
  if (size <= 0) return { ok: false };

  let start: number;
  let end: number;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { ok: false };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return { ok: false };
    if (start < 0 || start >= size) return { ok: false };
    end = Math.min(end, size - 1);
    if (end < start) return { ok: false };
  }
  return { ok: true, start, end };
}

async function requireValidToken(home: string, url: URL, scope: string): Promise<void> {
  const rawExp = url.searchParams.get('exp') ?? '';
  const rawSig = url.searchParams.get('sig') ?? '';
  const expSec = /^\d+$/.test(rawExp) ? Number(rawExp) : NaN;
  const secret = await readCameraStreamSecret(home);
  if (!secret || !verifyCameraToken(secret, scope, expSec, rawSig)) {
    throw new CameraMediaError(403, 'Invalid or expired camera media token');
  }
}

async function serveLiveProxy(
  home: string,
  incoming: IncomingMessage,
  response: ServerResponse,
  url: URL,
  camId: string,
  quality: 'sub' | 'main',
): Promise<void> {
  await requireValidToken(home, url, `live:${camId}:${quality}`);
  const { go2rtcUrl } = await resolveCameraConfig(home);
  const method = incoming.method ?? 'GET';
  if (method === 'HEAD') {
    response.writeHead(200, {
      'content-type': 'video/mp4',
      'cache-control': 'no-store',
      'cross-origin-resource-policy': 'same-origin',
      'x-content-type-options': 'nosniff',
    });
    response.end();
    return;
  }

  const controller = new AbortController();
  const onClose = () => controller.abort();
  incoming.once('close', onClose);
  response.once('close', onClose);
  response.socket?.setTimeout(0);

  const upstreamUrl = `${go2rtcUrl}/api/stream.mp4?src=${encodeURIComponent(`${camId}_${quality}`)}`;
  let upstream: Response;
  try {
    upstream = await fetch(upstreamUrl, { signal: controller.signal });
  } catch (err) {
    incoming.off('close', onClose);
    response.off('close', onClose);
    if (controller.signal.aborted) return;
    const msg = err instanceof Error ? err.message : String(err);
    throw new CameraMediaError(502, `Camera stream hub unavailable: ${msg}`);
  }

  if (!upstream.ok || !upstream.body) {
    incoming.off('close', onClose);
    response.off('close', onClose);
    throw new CameraMediaError(upstream.status === 404 ? 404 : 502, `Upstream stream failed (${upstream.status})`);
  }

  const contentType = upstream.headers.get('content-type') || 'video/mp4';
  response.writeHead(200, {
    'content-type': contentType,
    'cache-control': 'no-store',
    'cross-origin-resource-policy': 'same-origin',
    'x-content-type-options': 'nosniff',
  });

  const nodeStream = Readable.fromWeb(upstream.body as unknown as NodeWebReadableStream);
  await new Promise<void>(resolveStream => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      incoming.off('close', onClose);
      response.off('close', onClose);
      nodeStream.off('error', onErr);
      response.off('finish', done);
      resolveStream();
    };
    const onErr = () => {
      nodeStream.destroy();
      if (!response.destroyed) response.destroy();
      done();
    };
    response.once('finish', done);
    response.once('close', () => {
      nodeStream.destroy();
      done();
    });
    nodeStream.once('error', onErr);
    nodeStream.pipe(response);
  });
}

async function serveSnapshotProxy(
  home: string,
  incoming: IncomingMessage,
  response: ServerResponse,
  url: URL,
  camId: string,
): Promise<void> {
  await requireValidToken(home, url, `snapshot:${camId}`);
  const { go2rtcUrl } = await resolveCameraConfig(home);
  const method = incoming.method ?? 'GET';
  if (method === 'HEAD') {
    response.writeHead(200, {
      'content-type': 'image/jpeg',
      'cache-control': 'no-store',
      'cross-origin-resource-policy': 'same-origin',
      'x-content-type-options': 'nosniff',
    });
    response.end();
    return;
  }

  let bytes: Buffer | undefined;
  let lastStatus = 502;
  for (const suffix of ['main', 'sub']) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    timer.unref?.();
    try {
      const upstream = await fetch(
        `${go2rtcUrl}/api/frame.jpeg?src=${encodeURIComponent(`${camId}_${suffix}`)}`,
        { signal: controller.signal },
      );
      lastStatus = upstream.status;
      if (upstream.ok) {
        const arr = await upstream.arrayBuffer();
        if (arr.byteLength > 0) {
          bytes = Buffer.from(arr);
          break;
        }
      }
    } catch {
      lastStatus = 502;
    } finally {
      clearTimeout(timer);
    }
  }

  if (!bytes) {
    throw new CameraMediaError(lastStatus === 404 ? 404 : 502, 'Failed to capture camera snapshot');
  }

  response.writeHead(200, {
    'content-type': 'image/jpeg',
    'content-length': String(bytes.length),
    'cache-control': 'no-store',
    'cross-origin-resource-policy': 'same-origin',
    'x-content-type-options': 'nosniff',
  });
  response.end(bytes);
}

async function serveRecordingFile(
  home: string,
  incoming: IncomingMessage,
  response: ServerResponse,
  url: URL,
  camId: string,
  bucket: 'raw' | 'saved',
  rawRelPath: string,
): Promise<void> {
  let relPath: string;
  try {
    relPath = decodeURIComponent(rawRelPath);
  } catch {
    throw new CameraMediaError(400, 'Invalid recording path');
  }
  if (bucket === 'raw' && !RAW_REL_RE.test(relPath)) {
    throw new CameraMediaError(400, 'Invalid raw recording path');
  }
  if (bucket === 'saved' && !SAVED_REL_RE.test(relPath)) {
    throw new CameraMediaError(400, 'Invalid saved recording path');
  }

  await requireValidToken(home, url, `rec:${camId}:${bucket}:${relPath}`);

  const { storageDir } = await resolveCameraConfig(home);
  const bucketRoot = resolve(storageDir, camId, bucket);
  const candidatePath = resolve(bucketRoot, relPath);

  let rootReal: string;
  let fileReal: string;
  try {
    [rootReal, fileReal] = await Promise.all([realpath(bucketRoot), realpath(candidatePath)]);
  } catch {
    throw new CameraMediaError(404, 'Recording not found');
  }
  if (!isPathInside(rootReal, fileReal)) {
    throw new CameraMediaError(403, 'Recording path outside storage root');
  }

  let fileSize: number;
  let mtimeMs: number;
  try {
    const info = await stat(fileReal);
    if (!info.isFile()) throw new CameraMediaError(404, 'Recording not found');
    fileSize = info.size;
    mtimeMs = info.mtimeMs;
  } catch (err) {
    if (err instanceof CameraMediaError) throw err;
    throw new CameraMediaError(404, 'Recording not found');
  }

  const virtualSnap = await resolveVirtualFmp4ForRequest(fileReal, fileSize, mtimeMs, bucket, url);
  const size = virtualSnap ? virtualSnap.safeSize + virtualSnap.mfra.length : fileSize;
  const cacheControl = virtualSnap ? 'no-store' : 'private, max-age=3600';

  response.socket?.setTimeout(0);
  const method = incoming.method ?? 'GET';
  const download = url.searchParams.get('download') === '1';
  const safeName = basename(fileReal).replace(/[^A-Za-z0-9._-]/g, '_');

  const rangeHeader = typeof incoming.headers.range === 'string' ? incoming.headers.range : undefined;
  let status = 200;
  let start = 0;
  let end = size > 0 ? size - 1 : 0;

  if (rangeHeader !== undefined) {
    const parsedRange = parseByteRange(rangeHeader, size);
    if (!parsedRange.ok) {
      response.writeHead(416, {
        'content-range': `bytes */${size}`,
        'accept-ranges': 'bytes',
        'content-length': '0',
        'cache-control': cacheControl,
      });
      response.end();
      return;
    }
    status = 206;
    start = parsedRange.start;
    end = parsedRange.end;
  }

  const contentLength = size === 0 ? 0 : end - start + 1;
  const headers: Record<string, string> = {
    'content-type': 'video/mp4',
    'content-length': String(contentLength),
    'accept-ranges': 'bytes',
    'content-disposition': download ? `attachment; filename="${safeName}"` : 'inline',
    'cache-control': cacheControl,
    'cross-origin-resource-policy': 'same-origin',
    'x-content-type-options': 'nosniff',
  };
  if (status === 206) {
    headers['content-range'] = `bytes ${start}-${end}/${size}`;
  }

  response.writeHead(status, headers);
  if (method === 'HEAD' || contentLength === 0) {
    response.end();
    return;
  }

  if (virtualSnap && start >= virtualSnap.safeSize) {
    const mfraStart = start - virtualSnap.safeSize;
    const mfraEnd = end - virtualSnap.safeSize + 1;
    response.end(virtualSnap.mfra.subarray(mfraStart, mfraEnd));
    return;
  }

  const diskEnd = virtualSnap ? Math.min(end, virtualSnap.safeSize - 1) : end;
  const mfraTail = virtualSnap && end >= virtualSnap.safeSize
    ? virtualSnap.mfra.subarray(0, end - virtualSnap.safeSize + 1)
    : null;

  await new Promise<void>((resolveStream, rejectStream) => {
    const stream = createReadStream(fileReal, { start, end: diskEnd });
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      response.off('close', onClose);
      response.off('finish', onFinish);
      stream.off('error', onError);
      stream.off('end', onDiskEnd);
      if (err) {
        stream.destroy();
        rejectStream(err);
      } else {
        resolveStream();
      }
    };
    const onClose = () => {
      stream.destroy();
      finish();
    };
    const onFinish = () => finish();
    const onDiskEnd = () => {
      if (mfraTail && !response.destroyed && !response.writableEnded) {
        response.end(mfraTail);
      }
    };
    const onError = (err: Error) => {
      if (!response.headersSent) {
        finish(new CameraMediaError(404, 'Unable to read recording file'));
        return;
      }
      response.destroy(err);
      finish();
    };
    response.once('close', onClose);
    response.once('finish', onFinish);
    stream.once('error', onError);
    if (mfraTail) {
      stream.once('end', onDiskEnd);
      stream.pipe(response, { end: false });
    } else {
      stream.pipe(response);
    }
  });
}

export async function serveCameraMedia(
  home: string,
  incoming: IncomingMessage,
  response: ServerResponse,
  url: URL,
): Promise<void> {
  const method = incoming.method ?? 'GET';
  if (method !== 'GET' && method !== 'HEAD') {
    throw new CameraMediaError(405, 'Method not allowed');
  }

  const liveMatch = LIVE_PATH_RE.exec(url.pathname);
  if (liveMatch) {
    const camId = liveMatch[1]!;
    const quality = liveMatch[2]! as 'sub' | 'main';
    if (!CAM_ID_RE.test(camId)) throw new CameraMediaError(400, 'Invalid camera ID');
    await serveLiveProxy(home, incoming, response, url, camId, quality);
    return;
  }

  const snapMatch = SNAPSHOT_PATH_RE.exec(url.pathname);
  if (snapMatch) {
    const camId = snapMatch[1]!;
    if (!CAM_ID_RE.test(camId)) throw new CameraMediaError(400, 'Invalid camera ID');
    await serveSnapshotProxy(home, incoming, response, url, camId);
    return;
  }

  const recMatch = RECORDING_PATH_RE.exec(url.pathname);
  if (recMatch) {
    const camId = recMatch[1]!;
    const bucket = recMatch[2]! as 'raw' | 'saved';
    const relPath = recMatch[3]!;
    if (!CAM_ID_RE.test(camId)) throw new CameraMediaError(400, 'Invalid camera ID');
    await serveRecordingFile(home, incoming, response, url, camId, bucket, relPath);
    return;
  }

  const refMatch = REF_PATH_RE.exec(url.pathname);
  if (refMatch) {
    const personId = refMatch[1]!;
    const filename = refMatch[2]!;
    await servePersonRefImage(home, incoming, response, url, personId, filename);
    return;
  }

  throw new CameraMediaError(404, 'Not found');
}

function detectRefImageType(buf: Buffer): { mime: string; ext: '.jpg' | '.png' | '.webp' } | null {
  if (buf.length < 16) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: '.jpg' };
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return { mime: 'image/png', ext: '.png' };
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { mime: 'image/webp', ext: '.webp' };
  }
  return null;
}

async function servePersonRefImage(
  home: string,
  incoming: IncomingMessage,
  response: ServerResponse,
  url: URL,
  personId: string,
  filename: string,
): Promise<void> {
  if (!PERSON_ID_RE.test(personId) || !REF_FILE_RE.test(filename)) {
    throw new CameraMediaError(400, 'Invalid reference image path');
  }
  await requireValidToken(home, url, `ref:${personId}:${filename}`);

  const personDir = resolve(resolvePluginDataDir(home, 'camera'), 'person-refs', personId);
  const candidate = resolve(personDir, filename);
  let rootReal: string;
  let fileReal: string;
  try {
    [rootReal, fileReal] = await Promise.all([realpath(personDir), realpath(candidate)]);
  } catch {
    throw new CameraMediaError(404, 'Reference image not found');
  }
  if (!isPathInside(rootReal, fileReal)) {
    throw new CameraMediaError(403, 'Reference image path outside allowed directory');
  }

  const info = await lstat(fileReal).catch(() => null);
  if (!info || !info.isFile() || info.isSymbolicLink()) {
    throw new CameraMediaError(404, 'Reference image not found');
  }

  const ext = extname(fileReal).toLowerCase();
  const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
  const bytes = await readFile(fileReal);
  response.writeHead(200, {
    'content-type': mime,
    'content-length': String(bytes.length),
    'cache-control': 'private, max-age=300',
    'cross-origin-resource-policy': 'same-origin',
    'x-content-type-options': 'nosniff',
  });
  if ((incoming.method ?? 'GET') === 'HEAD') {
    response.end();
    return;
  }
  response.end(bytes);
}

export async function handleCameraRefUpload(
  home: string,
  incoming: IncomingMessage,
): Promise<{ personId: string; filename: string; mime: string; sizeBytes: number }> {
  const rawPersonId = incoming.headers['x-camera-person-id'];
  const personId = ((Array.isArray(rawPersonId) ? rawPersonId[0] : rawPersonId) ?? '').trim().toLowerCase();
  if (!PERSON_ID_RE.test(personId)) {
    throw new CameraMediaError(400, 'Invalid x-camera-person-id header');
  }

  const contentLength = Number(incoming.headers['content-length']);
  if (Number.isFinite(contentLength) && contentLength > MAX_REF_UPLOAD_BYTES) {
    throw new CameraMediaError(413, 'Reference image exceeds 8 MiB limit');
  }

  const bytes = await new Promise<Buffer>((resolveBytes, rejectBytes) => {
    let size = 0;
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      cleanup();
      incoming.pause();
      rejectBytes(new CameraMediaError(408, 'Upload timed out'));
    }, 30_000);
    timer.unref?.();
    const cleanup = () => {
      clearTimeout(timer);
      incoming.off('data', onData);
      incoming.off('end', onEnd);
      incoming.off('error', onError);
      incoming.off('aborted', onAborted);
    };
    const onError = (err: Error) => {
      cleanup();
      rejectBytes(err);
    };
    const onAborted = () => onError(new CameraMediaError(400, 'Upload aborted'));
    const onEnd = () => {
      cleanup();
      resolveBytes(Buffer.concat(chunks));
    };
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_REF_UPLOAD_BYTES) {
        cleanup();
        incoming.pause();
        rejectBytes(new CameraMediaError(413, 'Reference image exceeds 8 MiB limit'));
        return;
      }
      chunks.push(chunk);
    };
    incoming.on('data', onData);
    incoming.once('end', onEnd);
    incoming.once('error', onError);
    incoming.once('aborted', onAborted);
  });

  if (bytes.length < 32) {
    throw new CameraMediaError(400, 'Uploaded image is empty or invalid');
  }
  const detected = detectRefImageType(bytes);
  if (!detected) {
    throw new CameraMediaError(415, 'Only JPG, PNG, and WebP images are supported');
  }

  const dataDir = resolvePluginDataDir(home, 'camera');
  const refsRoot = resolve(dataDir, 'person-refs');
  const personDir = resolve(refsRoot, personId);
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await mkdir(refsRoot, { recursive: true, mode: 0o700 });
  await mkdir(personDir, { recursive: true, mode: 0o700 });

  const existing = (await readdir(personDir).catch(() => []))
    .filter(name => REF_FILE_RE.test(name));
  if (existing.length >= MAX_REFS_PER_PERSON) {
    throw new CameraMediaError(409, `每人最多保留 ${MAX_REFS_PER_PERSON} 张参考照，请先删除旧照片`);
  }

  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  let filename = `ref-${stamp}${detected.ext}`;
  let suffix = 1;
  while (existsSync(join(personDir, filename)) && suffix < 50) {
    filename = `ref-${stamp}-${suffix}${detected.ext}`;
    suffix += 1;
  }

  const destPath = join(personDir, filename);
  await writeFile(destPath, bytes, { mode: 0o600 });
  return {
    personId,
    filename,
    mime: detected.mime,
    sizeBytes: bytes.length,
  };
}
