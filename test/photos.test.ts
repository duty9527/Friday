import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  PHOTO_CATEGORIES,
} from '../plugins/photos/constants.mjs';
import {
  extractInteractionText,
  normalizeGeminiV1BetaBase,
} from '../plugins/photos/gemini.mjs';
import {
  runAction,
  waitForActivePhotoJobs,
} from '../plugins/photos/index.mjs';
import {
  inferFallbackDate,
  parseExifDateTime,
  parseExifGpsCoord,
  selectStratifiedSample,
} from '../plugins/photos/media.mjs';
import {
  PhotosMediaError,
  readPhotosStreamSecret,
  servePhotosMedia,
  signPhotosMediaToken,
  verifyPhotosMediaToken,
} from '../src/photos-media.js';
import { listPluginsSync, runPlugin } from '../src/plugin.js';

// Minimal valid 1x1 JPEG bytes
const TINY_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
  'base64',
);

function makeTempWorkspace(prefix = 'friday-photos-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const homeDir = join(root, 'home');
  const photosDir = join(root, 'photos');
  const dataRoot = join(root, 'data');
  const trashDir = join(root, 'trash');
  const pluginDataDir = join(homeDir, 'plugins', 'photos');
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(photosDir, { recursive: true });
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(pluginDataDir, { recursive: true });
  return { root, homeDir, photosDir, dataRoot, trashDir, pluginDataDir };
}

test('photos metadata helpers parse EXIF GPS DMS, EXIF dates, fallback dates, and Gemini base URLs', () => {
  assert.equal(parseExifGpsCoord('31/1, 14/1, 2534/100', 'N'), 31.240372);
  assert.equal(parseExifGpsCoord('121/1, 28/1, 0/1', 'W'), -121.466667);
  assert.equal(parseExifGpsCoord('', 'N'), null);

  const dt = parseExifDateTime('2024:08:15 18:32:10');
  assert.ok(dt);
  assert.equal(dt.year, '2024');
  assert.equal(dt.takenAt, '2024-08-15 18:32:10');

  const fb = inferFallbackDate('2023/IMG_20230501_091522.jpg', Date.UTC(2025, 0, 1));
  assert.equal(fb.year, '2023');
  assert.equal(fb.takenAt, '2023-05-01 09:15:22');

  assert.equal(normalizeGeminiV1BetaBase(''), 'https://generativelanguage.googleapis.com/v1beta');
  assert.equal(normalizeGeminiV1BetaBase('https://generativelanguage.googleapis.com/v1'), 'https://generativelanguage.googleapis.com/v1beta');
  assert.equal(normalizeGeminiV1BetaBase('https://proxy.example.com/gemini'), 'https://proxy.example.com/gemini/v1beta');

  assert.equal(
    extractInteractionText({
      steps: [
        { type: 'thought', content: [{ type: 'thought', text: 'internal' }] },
        { type: 'model_output', content: [{ type: 'text', text: '{"category":"美食饮品"}' }] },
      ],
    }),
    '{"category":"美食饮品"}',
  );
});

test('selectStratifiedSample balances picks across years and file extensions', () => {
  const candidates = [
    ...Array.from({ length: 30 }, (_, i) => ({ id: `2022-jpg-${i}`, year: '2022', ext: '.jpg', takenTs: 1000 + i })),
    ...Array.from({ length: 20 }, (_, i) => ({ id: `2024-heic-${i}`, year: '2024', ext: '.heic', takenTs: 2000 + i })),
    ...Array.from({ length: 5 }, (_, i) => ({ id: `2025-dng-${i}`, year: '2025', ext: '.dng', takenTs: 3000 + i })),
    ...Array.from({ length: 5 }, (_, i) => ({ id: `2023-png-${i}`, year: '2023', ext: '.png', takenTs: 4000 + i })),
  ];
  const sample = selectStratifiedSample(candidates, 12);
  assert.equal(sample.length, 12);
  const exts = new Set(sample.map(s => s.ext));
  const years = new Set(sample.map(s => s.year));
  assert.deepEqual([...exts].sort(), ['.dng', '.heic', '.jpg', '.png']);
  assert.deepEqual([...years].sort(), ['2022', '2023', '2024', '2025']);
});

test('photos plugin end-to-end: scan, classify (with 2nd-pass HD OCR), search, bursts, update, soft-trash & restore', async () => {
  const ws = makeTempWorkspace();
  try {
    // Create synthetic album across years including a Live Photo companion .mov, a receipt, a blurry shot, and a burst pair
    mkdirSync(join(ws.photosDir, '2024'), { recursive: true });
    mkdirSync(join(ws.photosDir, '2025'), { recursive: true });
    writeFileSync(join(ws.photosDir, '2024', 'IMG_20240501_180000.jpg'), TINY_JPEG);
    writeFileSync(join(ws.photosDir, '2024', 'IMG_20240501_180000.MOV'), Buffer.from('mock-live-photo-mov'));
    writeFileSync(join(ws.photosDir, '2024', 'IMG_20240501_180005.jpg'), Buffer.concat([TINY_JPEG, Buffer.from([0x00, 0x01])]));
    writeFileSync(join(ws.photosDir, '2025', 'IMG_20250110_100000.jpg'), Buffer.concat([TINY_JPEG, Buffer.from([0x02, 0x03])]));
    writeFileSync(join(ws.photosDir, '2025', 'IMG_20250112_210000.jpg'), Buffer.concat([TINY_JPEG, Buffer.from([0x04, 0x05])]));

    const baseDeps = {
      homeDir: ws.homeDir,
      pluginDataDir: ws.pluginDataDir,
      getDecisionCredentials: () => ({ apiKey: 'test-google-key', baseUrl: 'https://mock.gemini.test/v1beta' }),
    };

    const cfgRes = await runAction('config', {
      photosDir: ws.photosDir,
      dataRoot: ws.dataRoot,
      trashDir: ws.trashDir,
      enableGeo: false,
      concurrency: 2,
    }, baseDeps);
    assert.equal(cfgRes.ok, true);
    assert.equal(cfgRes.data.config.categories.length, PHOTO_CATEGORIES.length);

    const scanRes = await runAction('scan', { async: false }, baseDeps);
    assert.equal(scanRes.ok, true);
    assert.equal(scanRes.data.totalFound, 4);
    assert.equal(scanRes.data.added, 4);

    let hdOcrCalls = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? '{}'));

      if (url.endsWith('/interactions')) {
        const promptText = Array.isArray(body.input)
          ? String(body.input.find((p: any) => p.type === 'text')?.text ?? '')
          : '';
        const imgPart = Array.isArray(body.input)
          ? body.input.find((p: any) => p.type === 'image')
          : null;

        // 2nd-pass medium-res OCR
        if (imgPart?.resolution === 'medium') {
          hdOcrCalls += 1;
          return new Response(JSON.stringify({
            steps: [{
              type: 'model_output',
              content: [{
                type: 'text',
                text: JSON.stringify({
                  ocr_text: '中国电信宽带账单 2025年1月 金额 199.00元 发票号码 88991234',
                  is_sensitive: false,
                }),
              }],
            }],
            usage: { total_input_tokens: 620, total_output_tokens: 45 },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }

        let payload;
        if (promptText.includes('2024-05-01 18:00:00')) {
          payload = {
            category: '风景与旅行',
            tags: ['海边', '日落', '晚霞', '沙滩'],
            caption: '傍晚海边金色日落与柔和晚霞映照海面。',
            ocr_text: '',
            quality_score: 5,
            trash_flag: 'none',
            trash_reason: '',
            is_sensitive: false,
            needs_hd_ocr: false,
          };
        } else if (promptText.includes('2024-05-01 18:00:05')) {
          payload = {
            category: '风景与旅行',
            tags: ['海边', '日落', '晚霞'],
            caption: '海边日落连拍第二张，略有轻微晃动。',
            ocr_text: '',
            quality_score: 3,
            trash_flag: 'none',
            trash_reason: '',
            is_sensitive: false,
            needs_hd_ocr: false,
          };
        } else if (promptText.includes('2025-01-10')) {
          payload = {
            category: '票据与账单',
            tags: ['宽带账单', '发票', '电信'],
            caption: '一张中国电信宽带月度缴费电子发票截图。',
            ocr_text: '电信宽带',
            quality_score: 4,
            trash_flag: 'none',
            trash_reason: '',
            is_sensitive: false,
            needs_hd_ocr: true,
          };
        } else {
          payload = {
            category: '生活日常',
            tags: ['虚焦', '夜间'],
            caption: '夜间行走时误触拍到的严重虚焦地面照片。',
            ocr_text: '',
            quality_score: 1,
            trash_flag: 'blurry',
            trash_reason: '整张画面严重抖动虚焦，无有效主体',
            is_sensitive: false,
            needs_hd_ocr: false,
          };
        }

        return new Response(JSON.stringify({
          steps: [{ type: 'model_output', content: [{ type: 'text', text: JSON.stringify(payload) }] }],
          usage: { total_input_tokens: 460, total_output_tokens: 75 },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }

      if (url.includes(':embedContent')) {
        const part = body?.content?.parts?.[0];
        const dims = Number(body?.outputDimensionality) || 768;
        const vec = new Array(dims).fill(0);
        if (part?.text) {
          // Query vector
          const q = String(part.text);
          if (q.includes('海边') || q.includes('日落')) vec[0] = 1;
          else if (q.includes('宽带') || q.includes('账单')) vec[1] = 1;
          else vec[2] = 1;
        } else {
          // Image vector differentiated by base64 payload bytes
          const rawBuf = Buffer.from(String(part?.inline_data?.data ?? ''), 'base64');
          const tail = rawBuf[rawBuf.length - 1] ?? 0;
          if (tail === 0x03) {
            vec[1] = 1; // receipt
          } else if (tail === 0x05) {
            vec[2] = 1; // blurry
          } else {
            // Burst pair: sunset 1 & sunset 2 share near-identical direction
            vec[0] = 0.99;
            vec[3] = tail === 0x01 ? 0.14 : 0.10;
          }
        }
        return new Response(JSON.stringify({ embedding: { values: vec } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      throw new Error(`Unexpected mock URL: ${url}`);
    };

    const classifyRes = await runAction('classify', { mode: 'pending', limit: 10, async: false }, {
      ...baseDeps,
      fetchFn: mockFetch,
    });
    assert.equal(classifyRes.ok, true);
    assert.equal(classifyRes.data.succeeded, 4);
    assert.equal(classifyRes.data.failed, 0);
    assert.equal(hdOcrCalls, 1, 'Receipt with needs_hd_ocr=true should trigger 2nd-pass medium OCR');

    // Dashboard stats
    const dashRes = await runAction('dashboard', {}, baseDeps);
    assert.equal(dashRes.ok, true);
    assert.equal(dashRes.data.stats.totalActive, 4);
    assert.equal(dashRes.data.stats.classified, 4);
    assert.equal(dashRes.data.stats.embedded, 4);
    assert.equal(dashRes.data.stats.trashCandidates, 1);

    // Hybrid search: OCR hit for invoice number
    const ocrSearch = await runAction('search', { query: '88991234' }, { ...baseDeps, fetchFn: mockFetch });
    assert.equal(ocrSearch.ok, true);
    assert.equal(ocrSearch.data.items[0].category, '票据与账单');
    assert.match(ocrSearch.data.items[0].ocrText, /199\.00/);

    // Hybrid search: semantic query for sunset
    const sunsetSearch = await runAction('search', { query: '海边日落' }, { ...baseDeps, fetchFn: mockFetch });
    assert.equal(sunsetSearch.ok, true);
    assert.equal(sunsetSearch.data.semanticUsed, true);
    assert.equal(sunsetSearch.data.items[0].category, '风景与旅行');

    // Burst detection should group the two sunset shots (5s apart, cosine > 0.99) and recommend quality=5 shot
    const burstRes = await runAction('bursts', { minSimilarity: 0.9, maxGapSec: 120 }, baseDeps);
    assert.equal(burstRes.ok, true);
    assert.equal(burstRes.data.groupCount, 1);
    const group = burstRes.data.groups[0];
    assert.equal(group.count, 2);
    assert.equal(group.members[0].recommendedKeep, true);
    assert.equal(group.members[0].qualityScore, 5);
    assert.equal(group.members[1].recommendedKeep, false);

    // Detail + manual keep override on trash candidate
    const trashList = await runAction('list', { trashOnly: true }, baseDeps);
    assert.equal(trashList.data.total, 1);
    const blurryPhoto = trashList.data.items[0];
    const updRes = await runAction('update', { photoId: blurryPhoto.id, manualKeep: true }, baseDeps);
    assert.equal(updRes.ok, true);
    assert.equal(updRes.data.photo.manualKeep, true);
    const trashListAfterKeep = await runAction('list', { trashOnly: true }, baseDeps);
    assert.equal(trashListAfterKeep.data.total, 0);

    // Soft-trash the Live Photo (checks companion .MOV also moves!) and restore it cleanly
    const livePhoto = group.members[0];
    const origPhotoPath = join(ws.photosDir, '2024', 'IMG_20240501_180000.jpg');
    const origMovPath = join(ws.photosDir, '2024', 'IMG_20240501_180000.MOV');
    const trashPhotoPath = join(ws.trashDir, '2024', 'IMG_20240501_180000.jpg');
    const trashMovPath = join(ws.trashDir, '2024', 'IMG_20240501_180000.MOV');

    const trashRes = await runAction('trash', { photoIds: [livePhoto.id] }, baseDeps);
    assert.equal(trashRes.ok, true);
    assert.equal(trashRes.data.moved.length, 1);
    assert.equal(existsSync(origPhotoPath), false);
    assert.equal(existsSync(origMovPath), false);
    assert.equal(existsSync(trashPhotoPath), true);
    assert.equal(existsSync(trashMovPath), true);

    const restoreRes = await runAction('restore', { photoIds: [livePhoto.id] }, baseDeps);
    assert.equal(restoreRes.ok, true);
    assert.equal(restoreRes.data.restored.length, 1);
    assert.equal(existsSync(origPhotoPath), true);
    assert.equal(existsSync(origMovPath), true);
    assert.equal(existsSync(trashPhotoPath), false);

    await waitForActivePhotoJobs();
  } finally {
    rmSync(ws.root, { recursive: true, force: true });
  }
});

test('photos-media HMAC signing, verification, and HTTP thumb/preview/original streaming', async () => {
  const ws = makeTempWorkspace('friday-photos-media-');
  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    servePhotosMedia(ws.homeDir, req, res, url).catch((err) => {
      const status = err instanceof PhotosMediaError ? err.status : 500;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    });
  });

  try {
    writeFileSync(join(ws.photosDir, 'sample.jpg'), TINY_JPEG);
    const deps = { homeDir: ws.homeDir, pluginDataDir: ws.pluginDataDir };
    await runAction('config', {
      photosDir: ws.photosDir,
      dataRoot: ws.dataRoot,
      trashDir: ws.trashDir,
      enableGeo: false,
    }, deps);
    await runAction('scan', { async: false }, deps);
    const listRes = await runAction('list', {}, deps);
    const photo = listRes.data.items[0];
    assert.ok(photo);

    const secret = await readPhotosStreamSecret(ws.homeDir);
    assert.ok(secret);
    const exp = Math.floor(Date.now() / 1000) + 300;
    const sig = signPhotosMediaToken(secret, `thumb:${photo.id}`, exp);
    assert.equal(verifyPhotosMediaToken(secret, `thumb:${photo.id}`, exp, sig), true);
    assert.equal(verifyPhotosMediaToken(secret, `thumb:${photo.id}`, exp - 600, sig), false);
    assert.equal(verifyPhotosMediaToken(secret, `preview:${photo.id}`, exp, sig), false);

    await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', () => resolveListen()));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const base = `http://127.0.0.1:${addr.port}`;

    // Reject missing signature
    const badResp = await fetch(`${base}/media/photos/thumb/${photo.id}.jpg`);
    assert.equal(badResp.status, 403);

    // Valid thumb, preview, and original download
    const thumbResp = await fetch(`${base}${photo.thumbUrl}`);
    assert.equal(thumbResp.status, 200);
    assert.match(thumbResp.headers.get('content-type') || '', /^image\/jpeg/);
    assert.ok((await thumbResp.arrayBuffer()).byteLength > 0);

    const previewResp = await fetch(`${base}${photo.previewUrl}`);
    assert.equal(previewResp.status, 200);
    assert.match(previewResp.headers.get('content-type') || '', /^image\/jpeg/);

    const origResp = await fetch(`${base}${photo.originalUrl}`);
    assert.equal(origResp.status, 200);
    assert.match(origResp.headers.get('content-disposition') || '', /attachment/);

    assert.ok(photo.viewOriginalUrl, 'photo view must include inline viewOriginalUrl');
    const inlineOrigResp = await fetch(`${base}${photo.viewOriginalUrl}`);
    assert.equal(inlineOrigResp.status, 200);
    assert.match(inlineOrigResp.headers.get('content-type') || '', /^image\/jpeg/);
    assert.equal(inlineOrigResp.headers.get('content-disposition'), null);
    assert.ok((await inlineOrigResp.arrayBuffer()).byteLength > 0);
  } finally {
    await new Promise<void>(resolveClose => server.close(() => resolveClose()));
    rmSync(ws.root, { recursive: true, force: true });
  }
});

test('listPluginsSync discovers photos builtin and runPlugin injects host Google credentials from sdk/model-hub.json & sdk/auth.json', async () => {
  const ws = makeTempWorkspace('friday-photos-host-');
  try {
    const manifest = listPluginsSync(ws.homeDir).find(p => p.name === 'photos');
    assert.ok(manifest, 'photos builtin manifest should be discovered');
    assert.equal(manifest.runtime, 'in-process');
    assert.equal(manifest.isBuiltin, true);

    const sdkDir = join(ws.homeDir, 'sdk');
    mkdirSync(sdkDir, { recursive: true });
    writeFileSync(join(sdkDir, 'auth.json'), JSON.stringify({ google: { type: 'api_key', key: 'host-auth-google-key' } }));

    const res = await runPlugin(ws.homeDir, 'photos', 'config', {
      photosDir: ws.photosDir,
      dataRoot: ws.dataRoot,
      trashDir: ws.trashDir,
    });
    assert.equal(res.ok, true);
    assert.equal((res.data as { googleConfigured?: boolean })?.googleConfigured, true);
  } finally {
    rmSync(ws.root, { recursive: true, force: true });
  }
});
