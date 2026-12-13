import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { homedir } from 'node:os';
import { join, extname } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream/promises';

const base = join(homedir(), '.local/share/friday-library');
const root = '/mnt/photos';
const image = join(root, 'photos.dmg');
const sessions = new Map<string, number>();
type Entry = { path: string; size: number; offset?: number };
const mime: Record<string, string> = {
  jpg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  wav: 'audio/wav',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  heic: 'image/heic',
  dng: 'image/x-adobe-dng',
};
function describe(item: Entry, id: number) {
  const ext = extname(item.path).slice(1).toLowerCase();
  const type = mime[ext]?.split('/')[0] ?? 'document';
  const search = item.path
    .toLowerCase()
    .replace(/(20\d\d)[/-]?(\d\d)[/-]?(\d\d)/g, '$1-$2-$3');
  return { ...item, id, ext, type, search };
}
type Row = ReturnType<typeof describe>;
let catalog: Row[][] | undefined;
async function load() {
  if (!catalog) {
    const data: Entry[][] = JSON.parse(
      await readFile(join(base, 'catalog.json'), 'utf8'),
    );
    catalog = data.map((group) =>
      group
        .map(describe)
        .sort((a, b) => (a.path < b.path ? 1 : a.path > b.path ? -1 : 0)),
    );
  }
  return catalog;
}

export function range(header: string | undefined, size: number) {
  if (!header) return { start: 0, end: size - 1 };
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2])) return;
  const start = match[1]
    ? Number(match[1])
    : Math.max(0, size - Number(match[2]));
  const end =
    match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  if (start <= end) return { start, end };
}

let busy = 0;
const waiting: Array<() => void> = [];
async function preview(row: Row, file: string, width: number) {
  if (busy >= 2) await new Promise<void>((resolve) => waiting.push(resolve));
  else busy++;
  try {
    const start = row.offset ?? 0;
    const options = {
      encoding: 'buffer' as const,
      maxBuffer: 12 * 1024 * 1024,
      timeout: 25000,
    };
    if (row.type === 'video') {
      const source =
        row.offset === undefined
          ? file
          : `subfile,,start,${start},end,${start + row.size},,:${file}`;
      return (
        await promisify(execFile)(
          'ffmpeg',
          [
            '-loglevel',
            'error',
            '-threads',
            '2',
            '-i',
            source,
            '-frames:v',
            '1',
            '-vf',
            'scale=360:-2',
            '-f',
            'mjpeg',
            'pipe:1',
          ],
          options,
        )
      ).stdout;
    }
    return await new Promise<Buffer>((resolve, reject) => {
      const proc = execFile(
        'magick',
        [
          '-limit',
          'thread',
          '2',
          row.ext + ':-[0]',
          '-auto-orient',
          '-thumbnail',
          width + 'x' + width + '>',
          '-strip',
          'jpeg:-',
        ],
        options,
        (err, out) => (err ? reject(err) : resolve(out)),
      );
      if (proc.stdin)
        void pipeline(
          createReadStream(file, { start, end: start + row.size - 1 }),
          proc.stdin,
        ).catch(reject);
    });
  } finally {
    const next = waiting.shift();
    if (next) next();
    else busy--;
  }
}

export async function library(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
) {
  function reply(status: number, value: unknown = {}) {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(value));
  }
  if (req.method !== 'GET') return reply(405);
  const token =
    /\bfriday_library=([a-f0-9]{48})\b/.exec(req.headers.cookie ?? '')?.[1] ??
    '';
  for (const [id, expires] of sessions)
    if (expires <= Date.now()) sessions.delete(id);
  if (url.pathname === '/api/library/lock') {
    sessions.delete(token);
    return reply(200);
  }
  if (!sessions.has(token)) {
    const supplied = Buffer.from(String(req.headers['x-library-key'] ?? ''));
    if (!supplied.length) return reply(401);
    const key = Buffer.from((await readFile(join(base, 'key'), 'utf8')).trim());
    if (key.length !== supplied.length || !timingSafeEqual(key, supplied))
      return reply(401);
    const id = randomBytes(24).toString('hex');
    sessions.set(id, Date.now() + 3600000);
    res.setHeader(
      'Set-Cookie',
      `friday_library=${id}; HttpOnly; SameSite=Strict; Path=/api/library; Max-Age=3600`,
    );
  }
  const params = url.searchParams;
  const album = params.get('source') === 'album';
  await stat(image);
  const rows = (await load())[album ? 0 : 1]!;
  if (url.pathname === '/api/library') {
    const terms = (params.get('q') ?? '')
      .slice(0, 160)
      .toLowerCase()
      .trim()
      .split(/\s+/);
    const kind = params.get('kind');
    const result = rows.filter(
      (r) =>
        (!kind || r.type === kind) &&
        terms.every(
          (t) => r.search.includes(t) || r.path.toLowerCase().includes(t),
        ),
    );
    const start = Math.max(0, Number(params.get('page')) || 0) * 24;
    return reply(200, {
      total: result.length,
      items: result
        .slice(start, start + 24)
        .map(({ id, path, size, ext, type }) => ({
          id,
          path,
          size,
          ext,
          type,
        })),
    });
  }
  if (url.pathname !== '/api/library/file') return reply(404);
  const row = rows.find((r) => String(r.id) === params.get('id'));
  if (
    !row ||
    (!album && !/^(wechat|video|file)\//.test(row.path)) ||
    row.path.split('/').includes('..')
  )
    return reply(404);
  const file = album ? image : join(root, row.path);
  const offset = row.offset ?? 0;
  if (
    params.has('preview') &&
    ['video', 'image'].includes(row.type) &&
    row.size
  ) {
    if (res.destroyed) return;
    try {
      const bytes = await preview(
        row,
        file,
        params.get('preview') === 'large' ? 1920 : 360,
      );
      res.writeHead(200, { 'content-type': 'image/jpeg' });
      res.end(bytes);
    } catch {
      reply(422);
    }
    return;
  }
  const part = range(req.headers.range, row.size);
  if (!part) {
    res.setHeader('Content-Range', 'bytes */' + row.size);
    return reply(416);
  }
  if (params.has('download') || row.type === 'document')
    res.setHeader(
      'Content-Disposition',
      "attachment; filename*=UTF-8''" +
        encodeURIComponent(row.path.split('/').pop()!),
    );
  if (req.headers.range)
    res.setHeader(
      'Content-Range',
      `bytes ${part.start}-${part.end}/${row.size}`,
    );
  res.writeHead(req.headers.range ? 206 : 200, {
    'Content-Type': mime[row.ext] ?? 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Content-Length': part.end - part.start + 1,
  });
  if (!row.size) return res.end();
  await pipeline(
    createReadStream(file, {
      start: offset + part.start,
      end: offset + part.end,
    }),
    res,
  ).catch(() => res.destroy());
}
