import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Writable } from 'node:stream';
import { open } from 'node:fs/promises';
import {
  buildVirtualFmp4Snapshot,
  clearVirtualFmp4Cache,
  ensureCameraStreamSecret,
  hasTrailingMfraBox,
  serveCameraMedia,
  signCameraToken,
  verifyCameraToken,
} from '../src/camera-media.js';
import { runPlugin } from '../src/plugin.js';
import { runAction as runCamera } from '../plugins/camera/index.mjs';
import {
  buildWsseHeader,
  parseDeviceInfoXml,
  parsePresetsXml,
  parsePtzStatusXml,
  parseSystemTimeXml,
} from '../plugins/camera/onvif.mjs';
import {
  archiveRecording,
  createTimestampAnomalyWatchdog,
  deleteRawRecordingSegment,
  deleteSavedRecording,
  enforceDiskQuota,
  loadSegmentLabels,
  saveSegmentLabels,
  scanCameraRecordings,
  setSegmentLabel,
} from '../plugins/camera/recordings.mjs';
import {
  encodeSlpPassword,
  getDeviceFeatures,
  setAutoTrack,
  setDeviceFeatures,
  setPrivacyMask,
} from '../plugins/camera/slp.mjs';
import {
  armPeopleOnGlobalAbsence,
  computeEligiblePeople,
  formatLocalTimestamp,
  isWithinQuietHours,
  localDateKey,
  normalizeGreeterConfig,
  parseGreeterVisionJson,
  parseIpNeighOutput,
  probePersonPresence,
  reconcilePersonPresence,
  scanLanNeighbors,
} from '../plugins/camera/greeter.mjs';
import {
  alignFaceTo112Nchw,
  averageNormalizedEmbeddings,
  composeLocalGreeting,
  cosineSimilarity,
  identifyPeopleLocally,
  l2Normalize,
  LOCAL_FACE_MODEL_ID,
  matchDetectedFacesToPeople,
  parseScrfdOutputs,
  readImageDimensions,
} from '../plugins/camera/local-face.mjs';
import {
  cropAndLetterboxRgb320,
  evaluatePrivacyGuard,
  mapYoloBoxToImageCrop,
  NUDENET_V3_LABELS,
  normalizePrivacyGuardConfig,
  parseNudeNetOutput,
} from '../plugins/camera/privacy-guard.mjs';
import {
  buildSegmentSampleTimes,
  classifyVideoSegment,
  ensurePersonDetectorModel,
  isTerminalUnknownBackfillReason,
  normalizePersonClassifierConfig,
  parseRawRelPathLocalMs,
  parseYoloPersonOutput,
  shouldSkipAutoBackfillSegment,
} from '../plugins/camera/person-classifier.mjs';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeMockRes() {
  const chunks: Buffer[] = [];
  let statusCode = 200;
  let headers: Record<string, string> = {};
  const emitter = new EventEmitter();

  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      cb();
    },
  });

  const res = Object.assign(stream, {
    headersSent: false,
    destroyed: false,
    socket: { setTimeout: () => {} },
    writeHead(code: number, hdrs?: Record<string, string>) {
      statusCode = code;
      headers = Object.fromEntries(
        Object.entries(hdrs ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]),
      );
      this.headersSent = true;
      return this;
    },
    setHeader(k: string, v: string) {
      headers[k.toLowerCase()] = String(v);
    },
    on: emitter.on.bind(emitter),
    once: emitter.once.bind(emitter),
    off: emitter.off.bind(emitter),
    emit: emitter.emit.bind(emitter),
  });

  return {
    res: res as unknown as ServerResponse,
    getStatus: () => statusCode,
    getHeaders: () => headers,
    getBody: () => Buffer.concat(chunks),
  };
}

test('onvif XML parsers & WS-Security header', () => {
  const wsse = buildWsseHeader('admin', 'dummy-pass', new Date('2026-12-05T06:00:00Z'));
  assert.match(wsse, /<wsse:Username>admin<\/wsse:Username>/);
  assert.match(wsse, /<wsu:Created>2026-12-05T06:00:00\.000Z<\/wsu:Created>/);
  assert.doesNotMatch(wsse, /dummy-pass/);

  const devXml = `<tds:GetDeviceInformationResponse>
    <tds:Manufacturer>TP-Link</tds:Manufacturer>
    <tds:Model>TL-IPC48AW-PLUS</tds:Model>
    <tds:FirmwareVersion>1.0.3</tds:FirmwareVersion>
    <tds:SerialNumber>8621c04b</tds:SerialNumber>
    <tds:HardwareId>5.0</tds:HardwareId>
  </tds:GetDeviceInformationResponse>`;
  assert.deepEqual(parseDeviceInfoXml(devXml), {
    manufacturer: 'TP-Link',
    model: 'TL-IPC48AW-PLUS',
    firmwareVersion: '1.0.3',
    serialNumber: '8621c04b',
    hardwareId: '5.0',
  });

  const ptzXml = `<tptz:GetStatusResponse><tptz:PTZStatus>
    <tt:Position><tt:PanTilt x="0.25" y="-0.5" /><tt:Zoom x="0.0" /></tt:Position>
    <tt:MoveStatus><tt:PanTilt>idle</tt:PanTilt></tt:MoveStatus>
    <tt:UtcTime>2026-12-05T06:00:00Z</tt:UtcTime>
  </tptz:PTZStatus></tptz:GetStatusResponse>`;
  assert.deepEqual(parsePtzStatusXml(ptzXml), {
    x: 0.25,
    y: -0.5,
    zoom: 0,
    moveStatus: 'idle',
    utcTime: '2026-12-05T06:00:00Z',
  });

  const presetsXml = `<tptz:GetPresetsResponse>
    <tptz:Preset token="1"><tt:Name>客厅全景</tt:Name><tt:PTZPosition><tt:PanTilt x="0.1" y="-0.2" /></tt:PTZPosition></tptz:Preset>
    <tptz:Preset token="2"><tt:Name>门口</tt:Name></tptz:Preset>
  </tptz:GetPresetsResponse>`;
  assert.deepEqual(parsePresetsXml(presetsXml), [
    { token: '1', name: '客厅全景', x: 0.1, y: -0.2 },
    { token: '2', name: '门口', x: null, y: null },
  ]);

  const timeXml = `<tds:SystemDateAndTime><tt:DateTimeType>Manual</tt:DateTimeType>
    <tt:TimeZone><tt:TZ>CST-8</tt:TZ></tt:TimeZone>
    <tt:UTCDateTime>
      <tt:Time><tt:Hour>6</tt:Hour><tt:Minute>15</tt:Minute><tt:Second>30</tt:Second></tt:Time>
      <tt:Date><tt:Year>2026</tt:Year><tt:Month>12</tt:Month><tt:Day>5</tt:Day></tt:Date>
    </tt:UTCDateTime></tds:SystemDateAndTime>`;
  assert.deepEqual(parseSystemTimeXml(timeXml), {
    dateTimeType: 'Manual',
    timeZone: 'CST-8',
    utcIso: '2026-12-05T06:15:30.000Z',
  });
});

test('recordings scan, quota cleanup (protects active & saved), archive & delete', () => {
  const dir = makeTempDir('friday-cam-rec-');
  try {
    const camId = 'living-room';
    const d1 = join(dir, camId, 'raw', '2026-12-04');
    const d2 = join(dir, camId, 'raw', '2026-12-05');
    const savedDir = join(dir, camId, 'saved');
    mkdirSync(d1, { recursive: true });
    mkdirSync(d2, { recursive: true });
    mkdirSync(savedDir, { recursive: true });

    const nowMs = Date.UTC(2026, 11, 5, 12, 0, 0);
    const oldFile = join(d1, '08-00-00.mp4');
    const midFile = join(d2, '10-00-00.mp4');
    const activeFile = join(d2, '11-59-00.mp4');
    const savedFile = join(savedDir, '20261204-important.mp4');

    writeFileSync(oldFile, Buffer.alloc(600_000, 1));
    writeFileSync(midFile, Buffer.alloc(600_000, 2));
    writeFileSync(activeFile, Buffer.alloc(600_000, 3));
    writeFileSync(savedFile, Buffer.alloc(400_000, 4));

    utimesSync(oldFile, new Date(nowMs - 86_400_000), new Date(nowMs - 86_400_000));
    utimesSync(midFile, new Date(nowMs - 3_600_000), new Date(nowMs - 3_600_000));
    utimesSync(activeFile, new Date(nowMs - 20_000), new Date(nowMs - 20_000)); // active within 90s/120s grace
    utimesSync(savedFile, new Date(nowMs - 172_800_000), new Date(nowMs - 172_800_000));

    const scan = scanCameraRecordings(dir, camId, { nowMs });
    assert.deepEqual(scan.dates, ['2026-12-05', '2026-12-04']);
    assert.equal(scan.raw.length, 3);
    assert.equal(scan.saved.length, 1);
    assert.equal(scan.raw[0]?.recordingActive, true);
    assert.equal(scan.raw[1]?.recordingActive, false);

    // Trigger quota via minFreeGb vs mocked statfs (free < 10GB) -> deletes oldFile & midFile, skips activeFile & savedFile
    const cleanup = enforceDiskQuota(dir, {
      maxStorageGb: 75,
      minFreeGb: 10,
      nowMs,
      statfsFn: () => ({ bavail: 1000, bsize: 4096, blocks: 100_000 }),
    });
    assert.equal(cleanup.deletedCount, 2);
    assert.equal(existsSync(oldFile), false);
    assert.equal(existsSync(d1), false); // empty past date dir removed
    assert.equal(existsSync(midFile), false);
    assert.equal(existsSync(activeFile), true);
    assert.equal(existsSync(savedFile), true);

    // Archive activeFile safely
    const archived = archiveRecording(dir, camId, '2026-12-05/11-59-00.mp4', 'fish');
    assert.equal(archived.filename, '20261205-115900-fish.mp4');
    assert.equal(existsSync(archived.fullPath), true);

    // Path traversal blocked
    assert.throws(() => archiveRecording(dir, camId, '../../etc/passwd'));
    assert.throws(() => deleteSavedRecording(dir, camId, '../raw/2026-12-05/11-59-00.mp4'));

    const del = deleteSavedRecording(dir, camId, archived.filename);
    assert.equal(del.deleted, true);
    assert.equal(existsSync(archived.fullPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('camera-media HMAC token verification & Range recording streaming', async () => {
  const home = makeTempDir('friday-cam-media-');
  try {
    const pluginDir = join(home, 'plugins', 'camera');
    const storageDir = join(home, 'camera');
    mkdirSync(pluginDir, { recursive: true });
    mkdirSync(join(storageDir, 'living-room', 'raw', '2026-12-05'), { recursive: true });
    writeFileSync(join(pluginDir, 'config.json'), JSON.stringify({ storageDir }), 'utf8');

    const mp4Path = join(storageDir, 'living-room', 'raw', '2026-12-05', '12-00-00.mp4');
    writeFileSync(mp4Path, Buffer.from('0123456789abcdef'));

    const secret = await ensureCameraStreamSecret(home);
    assert.equal(secret.length, 64);

    const scope = 'rec:living-room:raw:2026-12-05/12-00-00.mp4';
    const nowSec = Math.floor(Date.now() / 1000);
    const exp = nowSec + 300;
    const sig = signCameraToken(secret, scope, exp);

    assert.equal(verifyCameraToken(secret, scope, exp, sig, nowSec), true);
    assert.equal(verifyCameraToken(secret, scope, nowSec - 1, sig, nowSec), false);
    assert.equal(verifyCameraToken(secret, `${scope}x`, exp, sig, nowSec), false);

    // Valid Range request
    const req = Object.assign(new EventEmitter(), {
      method: 'GET',
      headers: { range: 'bytes=4-9' },
    }) as unknown as IncomingMessage;
    const mock = makeMockRes();
    const url = new URL(`http://127.0.0.1:3210/media/camera/recording/living-room/raw/2026-12-05/12-00-00.mp4?exp=${exp}&sig=${sig}`);
    await serveCameraMedia(home, req, mock.res, url);

    assert.equal(mock.getStatus(), 206);
    assert.equal(mock.getHeaders()['content-range'], 'bytes 4-9/16');
    assert.equal(mock.getBody().toString('utf8'), '456789');

    // Invalid signature rejected
    const badReq = Object.assign(new EventEmitter(), { method: 'GET', headers: {} }) as unknown as IncomingMessage;
    const badMock = makeMockRes();
    const badUrl = new URL(`http://127.0.0.1:3210/media/camera/recording/living-room/raw/2026-12-05/12-00-00.mp4?exp=${exp}&sig=${'0'.repeat(64)}`);
    await assert.rejects(() => serveCameraMedia(home, badReq, badMock.res, badUrl), /Invalid or expired/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('camera plugin config redaction, dashboard URLs, snapshot & AI analyze', async () => {
  const home = makeTempDir('friday-cam-plug-');
  try {
    const storageDir = join(home, 'camera');
    mkdirSync(join(storageDir, 'living-room', 'raw', '2026-12-05'), { recursive: true });
    writeFileSync(join(storageDir, 'living-room', 'raw', '2026-12-05', '12-00-00.mp4'), Buffer.alloc(1024, 9));

    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Buffer.alloc(300, 0x11), 0xff, 0xd9]);
    let geminiCalled = false;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/api/streams')) {
        return new Response(JSON.stringify({ 'living-room_main': {}, 'living-room_sub': {} }), { status: 200 });
      }
      if (url.includes('/api/frame.jpeg')) {
        return new Response(fakeJpeg, { status: 200, headers: { 'content-type': 'image/jpeg' } });
      }
      if (url.includes(':generateContent')) {
        geminiCalled = true;
        const headers = (init?.headers ?? {}) as Record<string, string>;
        assert.equal(headers['x-goog-api-key'], 'test-google-key');
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: '客厅灯光正常，无人移动。' }] } }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };

    const deps = {
      homeDir: home,
      fetch: mockFetch,
      getDecisionCredentials: () => ({ apiKey: 'test-google-key', baseUrl: 'https://generativelanguage.googleapis.com/v1beta' }),
      nowFn: () => Date.UTC(2026, 11, 5, 12, 5, 0),
      privacyGuardFn: async () => ({
        blocked: false,
        skipped: false,
        reason: 'clean',
        modelReady: true,
        latencyMs: 2,
        detections: [],
        blockedDetections: [],
        allowedMaleShirtless: false,
      }),
    };

    const up = await runCamera(
      'config',
      {
        op: 'upsert-camera',
        camera: {
          id: 'living-room',
          name: '客厅摄像头',
          host: '192.0.2.56',
          password: 'super-secret-password',
        },
      },
      deps,
    );
    assert.equal(up.ok, true);
    const upCfg = (up.data as any).config;
    assert.equal(upCfg.cameras[0].hasPassword, true);
    assert.equal('password' in upCfg.cameras[0], false);
    assert.doesNotMatch(JSON.stringify(up), /super-secret-password/);

    // Updating camera without password keeps existing password
    const set1 = await runCamera('config', { op: 'set', storageDir, maxStorageGb: 80, preserveRecordings: true }, deps);
    assert.equal((set1.data as any).config.preserveRecordings, true);
    const set2 = await runCamera('config', { op: 'set', preserveRecordings: false }, deps);
    assert.equal((set2.data as any).config.preserveRecordings, false);
    const up2 = await runCamera(
      'config',
      { op: 'upsert-camera', camera: { id: 'living-room', name: '客厅主摄', host: '192.0.2.56' } },
      deps,
    );
    assert.equal((up2.data as any).config.cameras[0].hasPassword, true);

    const dash = await runCamera('dashboard', { live: false }, deps);
    assert.equal(dash.ok, true);
    assert.doesNotMatch(JSON.stringify(dash), /super-secret-password/);
    assert.match((dash.data as any).streamUrls.liveSubUrl, /^\/media\/camera\/live\/living-room\/sub\.mp4\?exp=\d+&sig=[a-f0-9]{64}$/);
    assert.match((dash.data as any).recordings.raw[0].playUrl, /^\/media\/camera\/recording\/living-room\/raw\/2026-12-05\/12-00-00\.mp4\?/);

    const snap = await runCamera('snapshot', { stageFile: true }, deps);
    assert.equal(snap.ok, true);
    const stagedPath = (snap.data as any).stagedFilePath;
    assert.equal(existsSync(stagedPath), true);
    assert.equal(readFileSync(stagedPath).length, fakeJpeg.length);

    const ai = await runCamera('analyze', { prompt: '看看画面' }, deps);
    assert.equal(ai.ok, true);
    assert.equal(geminiCalled, true);
    assert.equal(ai.message, '客厅灯光正常，无人移动。');

    // Verify in-process loader via src/plugin.ts (requires runAction export)
    const viaHost = await runPlugin(home, 'camera', 'dashboard', { live: false }, 10_000);
    assert.equal(viaHost.ok, true);
    assert.equal(viaHost.plugin, 'camera');
    assert.equal((viaHost.data as any).selectedCamera.id, 'living-room');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('camera presets dispatch ONVIF operations and preserve names truncated by firmware', async () => {
  const home = makeTempDir('friday-cam-presets-');
  const cameraId = 'living-room';
  const name = '鱼缸居中';
  const truncatedName = '%E9%B1%BC%E7%BC%B8%E5%B1%85%E4%B';
  const slots = new Map<string, string>();
  let calls: string[] = [];
  try {
    const deps = {
      homeDir: home,
      fetch: (async (url, init) => {
        if (!String(url).endsWith('/onvif/service')) return new Response('not found', { status: 404 });
        const body = String(init?.body);
        const op = /<s:Body><(\w+)/.exec(body)?.[1];
        assert.ok(op);
        calls.push(op);
        assert.match(body, /<ProfileToken>profile_1<\/ProfileToken>/);
        const token = /<PresetToken>([^<]+)<\/PresetToken>/.exec(body)?.[1];
        if (op === 'SetPreset') {
          const wireName = /<PresetName>([^<]+)<\/PresetName>/.exec(body)?.[1];
          assert.ok(wireName);
          if (wireName === name) assert.equal(token, '8');
          if (wireName === '书架') assert.equal(token, undefined);
          const savedToken = token ?? '9';
          slots.set(savedToken, wireName === name ? truncatedName : wireName);
          return new Response(`<tptz:SetPresetResponse><tptz:PresetToken>${savedToken}</tptz:PresetToken></tptz:SetPresetResponse>`);
        }
        if (op === 'GotoPreset') {
          assert.equal(token, '8');
          return new Response('<tptz:GotoPresetResponse/>');
        }
        assert.equal(op, 'GetPresets');
        const xml = [...slots].map(([t, n]) => `<tptz:Preset token="${t}"><tt:Name>${n}</tt:Name></tptz:Preset>`).join('');
        return new Response(`<tptz:GetPresetsResponse>${xml}</tptz:GetPresetsResponse>`);
      }) satisfies typeof fetch,
    };
    const config = await runCamera('config', { op: 'upsert-camera', camera: { id: cameraId, host: '192.0.2.56' } }, deps);
    assert.equal(config.ok, true);
    const presets = async (args: Record<string, unknown>, expectedCalls: string[]) => {
      calls = [];
      const result = await runCamera('presets', { cameraId, ...args }, deps);
      assert.deepEqual(calls, expectedCalls, result.message);
      return result;
    };

    const first = await presets({}, ['GetPresets']);
    assert.deepEqual(first.data, { presets: [] });
    assert.match((await presets({ token: 8, name }, [])).message ?? '', /op=set/);
    assert.equal((await presets({ op: 'set' }, [])).ok, false);
    assert.equal((await presets({ op: 'goto' }, [])).ok, false);
    assert.equal((await presets({ op: 'invalid' }, [])).ok, false);

    const saved = await presets({ op: 'set', token: 8, name }, ['SetPreset', 'GetPresets']);
    assert.equal(saved.ok, true);
    assert.deepEqual((saved.data as any).saved, { presetToken: '8', presetName: name });
    assert.equal(slots.get('8'), truncatedName);
    const listed = await presets({ op: 'list' }, ['GetPresets']);
    assert.deepEqual(listed.data, { presets: [{ token: '8', name, x: null, y: null }] });
    const byName = await presets({ op: 'goto', name }, ['GetPresets', 'GotoPreset']);
    assert.deepEqual(byName.data, { presetToken: '8' });
    const byToken = await presets({ op: 'goto', presetToken: '8' }, ['GotoPreset']);
    assert.deepEqual(byToken.data, { presetToken: '8' });

    slots.set('2', name);
    const ambiguous = await presets({ op: 'goto', name }, ['GetPresets']);
    assert.equal(ambiguous.ok, false);
    assert.match(ambiguous.message ?? '', /多个/);
    slots.delete('2');
    slots.set('8', '新名字');
    assert.equal((await presets({ op: 'goto', name }, ['GetPresets'])).ok, false);
    assert.deepEqual((await presets({}, ['GetPresets'])).data, {
      presets: [{ token: '8', name: '新名字', x: null, y: null }],
    });

    const legacy = await presets({ action: 'save', name: '书架' }, ['SetPreset', 'GetPresets']);
    assert.equal(legacy.ok, true);
    assert.deepEqual((legacy.data as any).saved, { presetToken: '9', presetName: '书架' });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('TP-LINK SLP encoding, features get/set, and plugin privacy/track/features actions', async () => {
  const encoded = encodeSlpPassword('We9621895_dummy');
  assert.ok(encoded.length >= 15);
  assert.doesNotMatch(encoded, /We9621895_dummy/);

  const state: Record<string, any> = {
    lens_mask: { lens_mask_info: { enabled: 'off' } },
    target_track: { target_track_info: { enabled: 'off', people_enabled: 'off', track_mode: 'pan', back_time: '30' } },
    led: { config: { enabled: 'on' } },
    timing_reboot: { reboot: { enabled: 'off', day: '7', time: '03%3a00%3a00' } },
    image: {
      common: { wide_dynamic: 'off', noise_reduce_3d: 'off' },
      switch: { ldc_dynamic_mode: 'off', night_vision_mode: 'inf_night_vision' },
    },
  };

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (url.endsWith('/')) {
      return new Response(JSON.stringify({ error_code: 0, stok: 'mock-stok-123' }), { status: 200 });
    }
    if (url.includes('/stok=mock-stok-123/ds')) {
      if (body.method === 'get') {
        const out: Record<string, any> = { error_code: 0 };
        for (const key of Object.keys(body)) {
          if (key !== 'method' && state[key]) out[key] = state[key];
        }
        return new Response(JSON.stringify(out), { status: 200 });
      }
      if (body.method === 'set') {
        if (body.lens_mask?.lens_mask_info) Object.assign(state.lens_mask.lens_mask_info, body.lens_mask.lens_mask_info);
        if (body.target_track?.target_track_info) Object.assign(state.target_track.target_track_info, body.target_track.target_track_info);
        if (body.led?.config) Object.assign(state.led.config, body.led.config);
        if (body.timing_reboot?.reboot) Object.assign(state.timing_reboot.reboot, body.timing_reboot.reboot);
        if (body.image?.common) Object.assign(state.image.common, body.image.common);
        if (body.image?.switch) Object.assign(state.image.switch, body.image.switch);
        return new Response(JSON.stringify({ error_code: 0 }), { status: 200 });
      }
    }
    return new Response('not found', { status: 404 });
  };

  const cam = { host: '192.0.2.56', username: 'admin', password: 'dummy-password' };
  const initial = await getDeviceFeatures(cam, { fetchFn: mockFetch });
  assert.equal(initial.privacy, false);
  assert.equal(initial.autoTrack, false);
  assert.equal(initial.timingReboot?.time, '03:00:00');

  const priv = await setPrivacyMask(cam, true, { fetchFn: mockFetch });
  assert.equal(priv.privacy, true);

  const trk = await setAutoTrack(cam, { enabled: true, peopleOnly: true }, { fetchFn: mockFetch });
  assert.equal(trk.autoTrack, true);
  assert.equal(trk.autoTrackPeopleOnly, true);

  const patched = await setDeviceFeatures(
    cam,
    { privacy: false, timingReboot: true, wideDynamic: true, noiseReduce3d: true, ldc: true },
    { fetchFn: mockFetch },
  );
  assert.deepEqual(patched.errors, {});
  assert.equal(patched.features.privacy, false);
  assert.equal(patched.features.timingReboot?.enabled, true);
  assert.equal(patched.features.wideDynamic, true);
  assert.equal(patched.features.noiseReduce3d, true);
  assert.equal(patched.features.ldc, true);

  // Test plugin actions end-to-end
  const home = makeTempDir('friday-cam-slp-plug-');
  try {
    const deps = { homeDir: home, fetch: mockFetch };
    await runCamera('config', { op: 'upsert-camera', camera: { id: 'living-room', host: '192.0.2.56', password: 'dummy-password' } }, deps);

    const pRes = await runCamera('privacy', { enabled: true }, deps);
    assert.equal(pRes.ok, true);
    assert.equal((pRes.data as any).features.privacy, true);

    // Missing or unrecognized args must fail closed instead of silently enabling privacy mask
    const pMissing = await runCamera('privacy', {}, deps);
    assert.equal(pMissing.ok, false);
    assert.match(pMissing.message ?? '', /enabled/);
    const pBad = await runCamera('privacy', { mode: 'maybe' }, deps);
    assert.equal(pBad.ok, false);

    // Explicit alias mode='off' or privacy=false must turn privacy mask off
    const pModeOff = await runCamera('privacy', { mode: 'off' }, deps);
    assert.equal(pModeOff.ok, true);
    assert.equal((pModeOff.data as any).features.privacy, false);

    const tMissing = await runCamera('track', {}, deps);
    assert.equal(tMissing.ok, false);

    const tRes = await runCamera('track', { enabled: false }, deps);
    assert.equal(tRes.ok, true);
    assert.equal((tRes.data as any).features.autoTrack, false);

    const fRes = await runCamera('features', { op: 'set', privacy: false, led: false }, deps);
    assert.equal(fRes.ok, true);
    assert.equal((fRes.data as any).features.privacy, false);
    assert.equal((fRes.data as any).features.led, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('greeter quiet hours, away reset, multi-person eligibility, and JSON parser', () => {
  assert.equal(isWithinQuietHours(new Date(2026, 11, 5, 23, 30), '23:30', '07:00'), true);
  assert.equal(isWithinQuietHours(new Date(2026, 11, 6, 3, 15), '23:30', '07:00'), true);
  assert.equal(isWithinQuietHours(new Date(2026, 11, 6, 7, 0), '23:30', '07:00'), false);
  assert.equal(isWithinQuietHours(new Date(2026, 11, 6, 12, 0), '23:30', '07:00'), false);

  const cfg = normalizeGreeterConfig(undefined);
  assert.deepEqual(cfg.people.map(p => [p.id, p.name]), [['boss', '老板'], ['guodandan', '郭蛋蛋']]);

  const now = new Date(2026, 11, 6, 10, 0);
  const today = localDateKey(now);
  const state = {
    lastMotionAt: now.getTime() - 10 * 60_000,
    lastCheckAt: 0,
    lastEvent: null,
    people: {
      // Stale lastSeenAt (180m ago) while room motion was 10m ago must NOT trigger away_return
      boss: { lastSeenAt: now.getTime() - 180 * 60_000, lastGreetedAt: now.getTime() - 3600_000, lastGreetedDate: today, armed: false },
      guodandan: { lastSeenAt: 0, lastGreetedAt: 0, lastGreetedDate: '', armed: true },
    },
  };

  // boss already greeted today & room active 10m ago -> only guodandan eligible
  const e1 = computeEligiblePeople(cfg, state, { boss: 1, guodandan: 1 }, now);
  assert.deepEqual(e1.map(p => p.id), ['guodandan']);

  // global absence > 120 min -> armPeopleOnGlobalAbsence persists armed=true across refreshed lastMotionAt
  const laterMs = now.getTime() + 125 * 60_000;
  const later = new Date(laterMs);
  assert.equal(armPeopleOnGlobalAbsence(cfg, state, now.getTime()), false);
  assert.equal(armPeopleOnGlobalAbsence(cfg, state, laterMs), true);
  state.lastMotionAt = laterMs;
  const e2 = computeEligiblePeople(cfg, state, { boss: 1, guodandan: 1 }, later);
  assert.deepEqual(e2.map(p => [p.id, p.reason]), [['boss', 'away_return'], ['guodandan', 'first_today']]);

  const parsed = parseGreeterVisionJson('```json\n{"matched":[{"id":"boss","confidence":0.91,"sceneNote":"客厅"},{"id":"guodandan","confidence":0.88,"sceneNote":"门口"}],"greeting":"老板和郭蛋蛋回来啦"}\n```');
  assert.equal(parsed.matched.length, 2);
  assert.equal(parsed.greeting, '老板和郭蛋蛋回来啦');
});

test('camera greeter plugin runs strictly locally (zero cloud uploads, enroll, download-models, test, rearm)', async () => {
  const home = makeTempDir('friday-cam-greeter-plug-');
  try {
    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Buffer.alloc(400, 0x22), 0xff, 0xd9]);
    let cs80Called = false;
    let cloudApiCalls = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/api/streams')) {
        return new Response(JSON.stringify({ 'living-room_main': {} }), { status: 200 });
      }
      if (url.includes('/api/frame.jpeg')) {
        return new Response(fakeJpeg, { status: 200, headers: { 'content-type': 'image/jpeg' } });
      }
      if (url.includes('detection/model.onnx')) {
        return new Response(Buffer.alloc(1_600_000, 0xaa), { status: 200 });
      }
      if (url.includes('recognition/model.onnx')) {
        return new Response(Buffer.alloc(8_200_000, 0xbb), { status: 200 });
      }
      if (url.includes(':generateContent') || url.endsWith('/decisions') || url.includes('googleapis.com')) {
        cloudApiCalls += 1;
        return new Response('cloud must never be called by greeter', { status: 500 });
      }
      if (url.includes('127.0.0.1:8788/api/control')) {
        cs80Called = true;
        const body = JSON.parse(String(init?.body ?? '{}'));
        assert.equal(body.expr, 'happy');
        assert.match(String(body.text ?? ''), /郭蛋蛋/);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const nowMs = Date.now();
    const guoEmb = l2Normalize([1, 0, 0, 0]);
    const deps = {
      homeDir: home,
      fetch: mockFetch,
      nowFn: () => nowMs,
      extractFacesFn: async () => ({
        faces: [{
          score: 0.92,
          box: [100, 80, 180, 180] as [number, number, number, number],
          kps: [[120, 110], [160, 110], [140, 135], [125, 160], [155, 160]] as Array<[number, number]>,
          embedding: guoEmb,
        }],
        latencyMs: 18,
        imageWidth: 1280,
        imageHeight: 720,
      }),
    };

    await runCamera('config', { op: 'upsert-camera', camera: { id: 'living-room', host: '192.0.2.56', password: 'dummy' } }, deps);

    const st0 = await runCamera('greeter', { op: 'status' }, deps);
    assert.equal(st0.ok, true);
    assert.equal((st0.data as any).greeter.localOnly, true);
    assert.equal((st0.data as any).greeter.faceModels.ready, false);
    assert.deepEqual((st0.data as any).greeter.people.map((p: any) => p.id), ['boss', 'guodandan']);

    // Enroll current frame for guodandan
    const enroll = await runCamera('greeter', { op: 'enroll-current', personId: 'guodandan' }, deps);
    assert.equal(enroll.ok, true);
    const refs = (enroll.data as any).greeter.people.find((p: any) => p.id === 'guodandan').refs;
    assert.equal(refs.length, 1);
    assert.equal(refs[0].faceDetected, true);
    assert.match(refs[0].thumbUrl, /^\/media\/camera\/ref\/guodandan\/ref-/);

    // Without downloaded models & without injected extractFacesFn -> fails closed, zero cloud calls
    const missingModelRes = await runCamera('greeter', { op: 'test' }, {
      homeDir: home,
      fetch: mockFetch,
      nowFn: () => nowMs,
    });
    assert.equal(missingModelRes.ok, false);
    assert.equal((missingModelRes.data as any).modelsMissing, true);
    assert.equal(cloudApiCalls, 0);

    // Download local SCRFD + ArcFace ONNX models
    const dlModels = await runCamera('greeter', { op: 'download-models' }, deps);
    assert.equal(dlModels.ok, true);
    assert.equal((dlModels.data as any).ready, true);
    assert.equal((dlModels.data as any).greeter.faceModels.ready, true);

    // Config updates minSimilarity cleanly
    const cfgSim = await runCamera('greeter', { op: 'config', minSimilarity: 0.42 }, deps);
    assert.equal(cfgSim.ok, true);
    assert.equal((cfgSim.data as any).greeter.config.minSimilarity, 0.42);

    // Serve signed ref image via src/camera-media.ts
    const refUrl = new URL(`http://127.0.0.1:3210${refs[0].thumbUrl}`);
    const refReq = Object.assign(new EventEmitter(), { method: 'GET', headers: {} }) as unknown as IncomingMessage;
    const refMock = makeMockRes();
    await serveCameraMedia(home, refReq, refMock.res, refUrl);
    assert.equal(refMock.getStatus(), 200);
    assert.equal(refMock.getHeaders()['content-type'], 'image/jpeg');
    assert.ok(refMock.getBody().length > 100);

    // Run greeter test WITHOUT any Gemini credentials -> pure local recognition + local greeting -> CS80 happy face
    const testRes = await runCamera('greeter', { op: 'test' }, deps);
    assert.equal(testRes.ok, true);
    assert.equal(cloudApiCalls, 0);
    assert.equal(cs80Called, true);
    assert.equal((testRes.data as any).localOnly, true);
    assert.equal((testRes.data as any).recognitionModel, LOCAL_FACE_MODEL_ID);
    assert.equal((testRes.data as any).greetingModel, 'local-template');
    assert.match(String((testRes.data as any).greeting), /郭蛋蛋/);
    const gState = (testRes.data as any).greeter.people.find((p: any) => p.id === 'guodandan');
    assert.equal(gState.greetedToday, true);

    // Rearm resets greetedToday
    const rearmRes = await runCamera('greeter', { op: 'rearm' }, deps);
    assert.equal(rearmRes.ok, true);
    const gState2 = (rearmRes.data as any).greeter.people.find((p: any) => p.id === 'guodandan');
    assert.equal(gState2.greetedToday, false);

    // Delete ref
    const delRes = await runCamera('greeter', { op: 'delete-ref', personId: 'guodandan', filename: refs[0].filename }, deps);
    assert.equal(delRes.ok, true);
    assert.equal((delRes.data as any).greeter.people.find((p: any) => p.id === 'guodandan').refs.length, 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('local face recognition primitives: SCRFD decoding, alignment, matching, ambiguity margin, and local greetings', async () => {
  // 1. Embeddings & cosine math
  const u1 = l2Normalize([3, 4, 0, 0]);
  const u2 = l2Normalize([6, 8, 0, 0]);
  const uOrth = l2Normalize([0, 0, 1, 0]);
  assert.ok(Math.abs(cosineSimilarity(u1, u2) - 1) < 1e-5);
  assert.ok(Math.abs(cosineSimilarity(u1, uOrth)) < 1e-5);
  const avg = averageNormalizedEmbeddings([u1, uOrth]);
  assert.ok(avg && Math.abs(cosineSimilarity(avg, u1) - Math.SQRT1_2) < 1e-5);

  // 2. readImageDimensions for PNG IHDR & JPEG SOF0
  const pngHdr = Buffer.alloc(32);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(pngHdr, 0);
  pngHdr.write('IHDR', 12, 'ascii');
  pngHdr.writeUInt32BE(1280, 16);
  pngHdr.writeUInt32BE(720, 20);
  assert.deepEqual(readImageDimensions(pngHdr), { width: 1280, height: 720 });

  const jpgHdr = Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08,
    0x04, 0x38, // height = 1080
    0x07, 0x80, // width = 1920
    0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    0xff, 0xd9, 0x00, 0x00,
  ]);
  assert.deepEqual(readImageDimensions(jpgHdr), { width: 1920, height: 1080 });

  // 3. alignFaceTo112Nchw produces 3x112x112 normalized tensor and mirrors horizontally on flipHorizontal
  const rgb = Buffer.alloc(112 * 112 * 3, 0);
  for (let y = 0; y < 112; y += 1) {
    for (let x = 0; x < 112; x += 1) {
      const idx = (y * 112 + x) * 3;
      rgb[idx] = x * 2;
      rgb[idx + 1] = y * 2;
      rgb[idx + 2] = 128;
    }
  }
  const idKps: Array<[number, number]> = [
    [38.2946, 51.6963],
    [73.5318, 51.5014],
    [56.0252, 71.7366],
    [41.5493, 92.3655],
    [70.7299, 92.2041],
  ];
  const aligned = alignFaceTo112Nchw(rgb, 112, 112, idKps);
  const alignedFlip = alignFaceTo112Nchw(rgb, 112, 112, idKps, { flipHorizontal: true });
  assert.equal(aligned.length, 3 * 112 * 112);
  // Pixel (10, 20) in original should match pixel (101, 20) in horizontally flipped tensor
  assert.ok(Math.abs((aligned[20 * 112 + 10] ?? 0) - (alignedFlip[20 * 112 + (111 - 10)] ?? 0)) < 1e-4);

  // 4. parseScrfdOutputs decodes stride 32 detection + landmarks & applies NMS
  const s8Scores = new Float32Array(12800);
  const s8Boxes = new Float32Array(12800 * 4);
  const s8Kps = new Float32Array(12800 * 10);
  const s16Scores = new Float32Array(3200);
  const s16Boxes = new Float32Array(3200 * 4);
  const s16Kps = new Float32Array(3200 * 10);
  const s32Scores = new Float32Array(800);
  const s32Boxes = new Float32Array(800 * 4);
  const s32Kps = new Float32Array(800 * 10);
  // Place a high-confidence face at stride=32 cell (row=5, col=10 -> cx=320, cy=160), anchor 0 & overlapping anchor 1
  const cellIdx = 5 * 20 + 10;
  for (const [anchorOffset, sc] of [[0, 0.89], [1, 0.72]] as const) {
    const i = cellIdx * 2 + anchorOffset;
    s32Scores[i] = sc;
    s32Boxes[i * 4 + 0] = 1.0; // left = 320 - 32 = 288
    s32Boxes[i * 4 + 1] = 1.0; // top = 160 - 32 = 128
    s32Boxes[i * 4 + 2] = 1.0; // right = 320 + 32 = 352
    s32Boxes[i * 4 + 3] = 1.5; // bottom = 160 + 48 = 208
    for (let k = 0; k < 5; k += 1) {
      s32Kps[i * 10 + k * 2] = (k - 2) * 0.2;
      s32Kps[i * 10 + k * 2 + 1] = (k - 2) * 0.2;
    }
  }
  const scrfdFaces = parseScrfdOutputs(
    {
      a: { data: s8Scores, dims: [12800, 1] },
      b: { data: s16Scores, dims: [3200, 1] },
      c: { data: s32Scores, dims: [800, 1] },
      d: { data: s8Boxes, dims: [12800, 4] },
      e: { data: s16Boxes, dims: [3200, 4] },
      f: { data: s32Boxes, dims: [800, 4] },
      g: { data: s8Kps, dims: [12800, 10] },
      h: { data: s16Kps, dims: [3200, 10] },
      i: { data: s32Kps, dims: [800, 10] },
    },
    ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'],
    { scale: 0.5, imgW: 1280, imgH: 720, detThreshold: 0.45, minFacePx: 20 },
  );
  assert.equal(scrfdFaces.length, 1); // overlapping duplicate suppressed by NMS
  const firstFace = scrfdFaces[0]!;
  assert.ok(Math.abs(firstFace.score - 0.89) < 1e-4);
  assert.deepEqual(firstFace.box.map(Math.round), [576, 256, 704, 416]);

  // 5. matchDetectedFacesToPeople: multi-person match, stranger reject, ambiguity margin guard
  const bossVec = l2Normalize([1, 0, 0, 0]);
  const guoVec = l2Normalize([0, 1, 0, 0]);
  const profiles = [
    { id: 'boss', name: '老板', embeddings: [bossVec], centroid: null },
    { id: 'guodandan', name: '郭蛋蛋', embeddings: [guoVec], centroid: null },
  ];
  const dummyKps: Array<[number, number]> = [[0, 0], [1, 0], [0.5, 0.5], [0, 1], [1, 1]];
  const matchMulti = matchDetectedFacesToPeople(
    [
      { score: 0.88, box: [10, 10, 70, 90], kps: dummyKps, embedding: l2Normalize([0.92, 0.1, 0, 0]) },
      { score: 0.81, box: [200, 20, 260, 100], kps: dummyKps, embedding: l2Normalize([0.05, 0.95, 0, 0]) },
      { score: 0.75, box: [400, 20, 460, 100], kps: dummyKps, embedding: l2Normalize([0, 0, 1, 0]) }, // stranger
      { score: 0.77, box: [600, 20, 660, 100], kps: dummyKps, embedding: l2Normalize([0.71, 0.70, 0, 0]) }, // ambiguous tie
    ],
    profiles,
    { minSimilarity: 0.36, ambiguityMargin: 0.05 },
  );
  assert.equal(matchMulti.faceCount, 4);
  assert.deepEqual(matchMulti.matched.map(m => m.id).sort(), ['boss', 'guodandan']);

  const ambiguousOnly = matchDetectedFacesToPeople(
    [{ score: 0.85, box: [10, 10, 70, 90], kps: dummyKps, embedding: l2Normalize([0.71, 0.70, 0, 0]) }],
    profiles,
    { minSimilarity: 0.36, ambiguityMargin: 0.05 },
  );
  assert.equal(ambiguousOnly.matched.length, 0);

  // 6. composeLocalGreeting & identifyPeopleLocally never invoke fetch
  const gMorning = composeLocalGreeting([{ id: 'boss', name: '老板', reason: 'first_today' }], new Date(2026, 11, 6, 9, 30));
  assert.match(gMorning, /老板/);
  const gReturn = composeLocalGreeting(
    [{ id: 'boss', name: '老板', reason: 'away_return' }, { id: 'guodandan', name: '郭蛋蛋', reason: 'first_today' }],
    new Date(2026, 11, 6, 19, 30),
  );
  assert.match(gReturn, /老板/);
  assert.match(gReturn, /郭蛋蛋/);
  assert.match(gReturn, /回来|回家/);

  const tmpDir = makeTempDir('friday-local-face-');
  try {
    const resMissing = await identifyPeopleLocally({
      currentJpeg: Buffer.alloc(64),
      people: [{ id: 'boss', name: '老板' }],
      pluginDataDir: tmpDir,
    });
    assert.equal(resMissing.modelsMissing, true);
    assert.equal(resMissing.localOnly, true);
    assert.deepEqual(resMissing.matched, []);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('greeter per-person LAN phone presence, away/return re-arm, scan-lan, and local timestamps', async () => {
  const neighbors = parseIpNeighOutput([
    '192.168.31.182 dev enp1s0 lladdr 94:62:6D:2D:FC:DD REACHABLE',
    '192.168.31.229 dev enp1s0 lladdr 1a:65:b5:d3:4f:ec STALE',
    '192.168.31.99 dev enp1s0 FAILED',
  ].join('\n'));
  assert.deepEqual(neighbors, [
    { ip: '192.168.31.182', mac: '94:62:6d:2d:fc:dd', state: 'REACHABLE', dev: 'enp1s0' },
    { ip: '192.168.31.229', mac: '1a:65:b5:d3:4f:ec', state: 'STALE', dev: 'enp1s0' },
  ]);

  const probeHit = await probePersonPresence(['94:62:6d:2d:fc:dd'], neighbors, {
    udpNudgeFn: async () => {},
    execFileFn: (async () => { throw new Error('ping blocked'); }) as any,
    scanNeighborsFn: async () => neighbors,
  });
  assert.deepEqual(probeHit, { online: true, matchedHost: '94:62:6d:2d:fc:dd' });

  const cfg = normalizeGreeterConfig({
    awayResetMinutes: 120,
    people: [
      { id: 'boss', name: '老板', role: 'owner', enabled: true, presenceHosts: ['192.168.31.182'] },
      { id: 'guodandan', name: '郭蛋蛋', role: 'member', enabled: true, presenceHosts: ['192.168.31.229'] },
    ],
  });
  const baseMs = new Date(2026, 11, 7, 9, 0, 0).getTime();
  const today = localDateKey(new Date(baseMs));
  const state: any = {
    lastMotionAt: baseMs,
    lastCheckAt: baseMs,
    lastEvent: null,
    people: {
      boss: { lastSeenAt: baseMs, lastGreetedAt: baseMs, lastGreetedDate: today, armed: false, presenceState: 'online', lastOnlineAt: baseMs, offlineSinceAt: 0 },
      guodandan: { lastSeenAt: baseMs, lastGreetedAt: baseMs, lastGreetedDate: today, armed: false, presenceState: 'online', lastOnlineAt: baseMs, offlineSinceAt: 0 },
    },
  };

  // Boss leaves home while guodandan remains online at home
  const t1 = baseMs + 5 * 60_000;
  const r1 = reconcilePersonPresence(cfg, state, { boss: false, guodandan: true }, t1);
  assert.equal(r1.changed, true);
  assert.deepEqual(r1.rearmedIds, []);
  assert.equal(state.people.boss.presenceState, 'offline');
  assert.equal(state.people.boss.offlineSinceAt, t1);
  assert.equal(state.people.boss.armed, false);

  // Brief 10-minute reconnect does NOT re-arm
  const tShort = t1 + 10 * 60_000;
  const rShort = reconcilePersonPresence(cfg, state, { boss: true, guodandan: true }, tShort);
  assert.equal(rShort.rearmedIds.length, 0);
  assert.equal(state.people.boss.armed, false);

  // Leaves again and returns after >= 120 minutes -> boss re-arms independently while guodandan stays false
  const tAwayStart = tShort + 60_000;
  reconcilePersonPresence(cfg, state, { boss: false, guodandan: true }, tAwayStart);
  const tReturn = tAwayStart + 125 * 60_000;
  const rReturn = reconcilePersonPresence(cfg, state, { boss: true, guodandan: true }, tReturn);
  assert.deepEqual(rReturn.rearmedIds, ['boss']);
  assert.equal(state.people.boss.armed, true);
  assert.equal(state.people.guodandan.armed, false);
  // Even if the living room is empty (globalAway), guodandan's phone is still online so only boss is eligible;
  // and when the living room is busy (lastMotionAt = 2m ago), boss is still eligible via phone return.
  assert.deepEqual(computeEligiblePeople(cfg, state, { boss: 1, guodandan: 1 }, new Date(tReturn)).map(p => [p.id, p.reason]), [['boss', 'away_return']]);
  state.lastMotionAt = tReturn - 2 * 60_000;
  const eligible = computeEligiblePeople(cfg, state, { boss: 1, guodandan: 1 }, new Date(tReturn));
  assert.deepEqual(eligible.map(p => [p.id, p.reason]), [['boss', 'away_return']]);

  // Plugin upsert-person preserves presenceHosts on partial toggle, scan-lan returns entries, and view has *Local fields
  const home = makeTempDir('friday-cam-presence-plug-');
  try {
    const deps = {
      homeDir: home,
      execFileFn: (async () => ({
        stdout: '192.168.31.182 dev enp1s0 lladdr 94:62:6d:2d:fc:dd REACHABLE\n',
        stderr: '',
      })) as any,
    };
    await runCamera('config', { op: 'upsert-camera', camera: { id: 'living-room', host: '192.0.2.56', password: 'dummy' } }, deps);
    await runCamera('greeter', {
      op: 'upsert-person',
      person: { id: 'boss', name: '老板', role: 'owner', enabled: true, presenceHosts: ['192.168.31.182', '94:62:6d:2d:fc:dd'] },
    }, deps);
    const toggled = await runCamera('greeter', {
      op: 'upsert-person',
      person: { id: 'boss', enabled: true },
    }, deps);
    assert.equal(toggled.ok, true);
    const bossView = (toggled.data as any).greeter.people.find((p: any) => p.id === 'boss');
    assert.deepEqual(bossView.presenceHosts, ['192.168.31.182', '94:62:6d:2d:fc:dd']);
    assert.equal(formatLocalTimestamp(0), null);
    assert.equal((toggled.data as any).greeter.lastCheckAtLocal, null);

    const scanRes = await runCamera('greeter', { op: 'scan-lan' }, deps);
    assert.equal(scanRes.ok, true);
    assert.equal((scanRes.data as any).neighbors.length, 1);
    assert.equal((scanRes.data as any).neighbors[0].ip, '192.168.31.182');

    // scanLanNeighbors sorts REACHABLE ahead of STALE and by numeric IPv4 order, and triggers activeSweep
    let swept = false;
    const sortedNeighbors = await scanLanNeighbors({
      activeSweep: true,
      sweepSubnetFn: async () => { swept = true; },
      execFileFn: (async () => ({
        stdout: [
          '192.168.31.229 dev enp1s0 lladdr 1a:65:b5:d3:4f:ec STALE',
          '192.168.31.117 dev enp1s0 lladdr 64:31:35:0e:66:3e REACHABLE',
          '192.168.31.5 dev enp1s0 lladdr 50:5a:65:4a:0e:9f REACHABLE',
        ].join('\n'),
        stderr: '',
      })) as any,
    });
    assert.equal(swept, true);
    assert.deepEqual(sortedNeighbors.map(n => n.ip), ['192.168.31.5', '192.168.31.117', '192.168.31.229']);

    // MAC-only binding with empty initial neighbor cache triggers sweepSubnetFn and rediscovers online phone
    let macSweepCount = 0;
    const rediscovered = await probePersonPresence(['64:31:35:0e:66:3e'], [], {
      sweepSubnetFn: async () => { macSweepCount += 1; },
      udpNudgeFn: async () => {},
      execFileFn: (async () => { throw new Error('icmp blocked'); }) as any,
      scanNeighborsFn: async () => [
        { ip: '192.168.31.117', mac: '64:31:35:0e:66:3e', state: 'REACHABLE', dev: 'enp1s0' },
      ],
    });
    assert.equal(macSweepCount, 1);
    assert.deepEqual(rediscovered, { online: true, matchedHost: '64:31:35:0e:66:3e' });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

function mp4Box(type: string, payload: Buffer): Buffer {
  const out = Buffer.allocUnsafe(8 + payload.length);
  out.writeUInt32BE(out.length, 0);
  out.write(type, 4, 'ascii');
  payload.copy(out, 8);
  return out;
}

function buildMockFragment(seq: number, trackDecodeTimes: Array<{ trackId: number; decodeTime: number }>, payloadSize = 64): { moof: Buffer; mdat: Buffer } {
  const mfhdPayload = Buffer.alloc(8);
  mfhdPayload.writeUInt32BE(seq, 4);
  const mfhd = mp4Box('mfhd', mfhdPayload);

  const trafs = trackDecodeTimes.map(({ trackId, decodeTime }) => {
    const tfhdPayload = Buffer.alloc(8);
    tfhdPayload.writeUInt32BE(trackId, 4);
    const tfhd = mp4Box('tfhd', tfhdPayload);

    const tfdtPayload = Buffer.alloc(12);
    tfdtPayload[0] = 1; // version 1
    tfdtPayload.writeBigUInt64BE(BigInt(decodeTime), 4);
    const tfdt = mp4Box('tfdt', tfdtPayload);

    return mp4Box('traf', Buffer.concat([tfhd, tfdt]));
  });

  const moof = mp4Box('moof', Buffer.concat([mfhd, ...trafs]));
  const mdat = mp4Box('mdat', Buffer.alloc(payloadSize, seq & 0xff));
  return { moof, mdat };
}

test('camera-media synthesizes virtual fMP4 snapshot & Range-stable stream for actively recording raw segments', async () => {
  clearVirtualFmp4Cache();
  const home = makeTempDir('friday-cam-live-rec-');
  const storageDir = join(home, 'storage');
  const dataDir = join(home, 'plugins', 'camera');
  mkdirSync(join(storageDir, 'living-room', 'raw', '2026-12-07'), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ storageDir }));
  const secret = await ensureCameraStreamSecret(home);

  const ftyp = mp4Box('ftyp', Buffer.from('iso5\x00\x00\x02\x00iso5iso6mp41', 'latin1'));
  const moov = mp4Box('moov', Buffer.alloc(32, 0x11));
  const frag1 = buildMockFragment(1, [{ trackId: 1, decodeTime: 0 }, { trackId: 2, decodeTime: 0 }], 64);
  const frag2 = buildMockFragment(2, [{ trackId: 1, decodeTime: 180000 }, { trackId: 2, decodeTime: 32000 }], 80);
  // Truncated in-flight third fragment (header says size=1000, only 40 bytes on disk)
  const frag3 = buildMockFragment(3, [{ trackId: 1, decodeTime: 360000 }, { trackId: 2, decodeTime: 64000 }], 992);
  const partialFrag3 = Buffer.concat([frag3.moof, frag3.mdat.subarray(0, 40)]);

  const relPath = '2026-12-07/22-30-01.mp4';
  const recPath = join(storageDir, 'living-room', 'raw', relPath);
  const activeBuf = Buffer.concat([ftyp, moov, frag1.moof, frag1.mdat, frag2.moof, frag2.mdat, partialFrag3]);
  writeFileSync(recPath, activeBuf);

  try {
    // 1. Direct snapshot inspection trims truncated frag3 and synthesizes mfra pointing to frag1 & frag2
    const expectedSafeSize = ftyp.length + moov.length + frag1.moof.length + frag1.mdat.length + frag2.moof.length + frag2.mdat.length;
    const oldMtime = Date.now() - 10_000;
    const snap = await buildVirtualFmp4Snapshot(recPath, activeBuf.length, oldMtime, Date.now());
    assert.ok(snap);
    assert.equal(snap.fragmentCount, 2);
    assert.equal(snap.safeSize, expectedSafeSize);
    assert.equal(snap.mfra.toString('ascii', 4, 8), 'mfra');
    assert.equal(snap.mfra.toString('ascii', snap.mfra.length - 12, snap.mfra.length - 8), 'mfro');
    assert.equal(snap.mfra.readUInt32BE(snap.mfra.length - 4), snap.mfra.length);

    // 2. Active recent mtime (<4s) pops one trailing clean pair if >=2 pairs & EOF matches, keeping at least 1 fragment
    const cleanOnlyBuf = Buffer.concat([ftyp, moov, frag1.moof, frag1.mdat, frag2.moof, frag2.mdat]);
    const recentPath = join(storageDir, 'living-room', 'raw', '2026-12-07', '22-40-01.mp4');
    writeFileSync(recentPath, cleanOnlyBuf);
    const snapRecent = await buildVirtualFmp4Snapshot(recentPath, cleanOnlyBuf.length, 50_000, 51_000);
    assert.ok(snapRecent);
    assert.equal(snapRecent.fragmentCount, 1);
    assert.equal(snapRecent.safeSize, ftyp.length + moov.length + frag1.moof.length + frag1.mdat.length);

    // 3. Finalized file with mfra returns null (served untouched) & non-MP4 files return null
    const finalizedBuf = Buffer.concat([cleanOnlyBuf, snap.mfra]);
    const finalPath = join(storageDir, 'living-room', 'raw', '2026-12-07', '22-20-01.mp4');
    writeFileSync(finalPath, finalizedBuf);
    const fhFinal = await open(finalPath, 'r');
    try {
      assert.equal(await hasTrailingMfraBox(fhFinal, finalizedBuf.length), true);
    } finally {
      await fhFinal.close();
    }
    assert.equal(await buildVirtualFmp4Snapshot(finalPath, finalizedBuf.length, oldMtime, Date.now()), null);

    // 4. HTTP serving: 200 full virtual stream, Range within disk, Range spanning disk->mfra, Range inside mfra
    const expSec = Math.floor(Date.now() / 1000) + 600;
    const sig = signCameraToken(secret, `rec:living-room:raw:${relPath}`, expSec);
    const totalVirtualLen = expectedSafeSize + snap.mfra.length;

    // Force old mtime so frag2 is kept deterministically in HTTP snapshot
    const oldSec = Math.floor(oldMtime / 1000);
    utimesSync(recPath, oldSec, oldSec);

    const urlR1 = new URL(`http://127.0.0.1:3210/media/camera/recording/living-room/raw/${relPath}?exp=${expSec}&sig=${sig}&_r=1`);
    const fullRes = makeMockRes();
    await serveCameraMedia(home, Object.assign(new EventEmitter(), { method: 'GET', headers: {} }) as unknown as IncomingMessage, fullRes.res, urlR1);
    assert.equal(fullRes.getStatus(), 200);
    assert.equal(fullRes.getHeaders()['cache-control'], 'no-store');
    assert.equal(Number(fullRes.getHeaders()['content-length']), totalVirtualLen);
    assert.deepEqual(fullRes.getBody(), Buffer.concat([activeBuf.subarray(0, expectedSafeSize), snap.mfra]));

    // Cross-boundary Range spanning last 20 bytes of disk + first 20 bytes of mfra
    const spanStart = expectedSafeSize - 20;
    const spanEnd = expectedSafeSize + 19;
    const spanRes = makeMockRes();
    await serveCameraMedia(home, Object.assign(new EventEmitter(), { method: 'GET', headers: { range: `bytes=${spanStart}-${spanEnd}` } }) as unknown as IncomingMessage, spanRes.res, urlR1);
    assert.equal(spanRes.getStatus(), 206);
    assert.equal(spanRes.getHeaders()['content-range'], `bytes ${spanStart}-${spanEnd}/${totalVirtualLen}`);
    assert.deepEqual(spanRes.getBody(), Buffer.concat([activeBuf.subarray(spanStart, expectedSafeSize), snap.mfra.subarray(0, 20)]));

    // Pure mfra tail Range
    const tailStart = expectedSafeSize + 10;
    const tailEnd = totalVirtualLen - 1;
    const tailRes = makeMockRes();
    await serveCameraMedia(home, Object.assign(new EventEmitter(), { method: 'GET', headers: { range: `bytes=${tailStart}-${tailEnd}` } }) as unknown as IncomingMessage, tailRes.res, urlR1);
    assert.equal(tailRes.getStatus(), 206);
    assert.equal(tailRes.getHeaders()['content-range'], `bytes ${tailStart}-${tailEnd}/${totalVirtualLen}`);
    assert.deepEqual(tailRes.getBody(), snap.mfra.subarray(10));

    // 5. Append frag3 completely on disk: same _r=1 stays pinned to original virtual length; _r=2 sees all 3 fragments
    const grownBuf = Buffer.concat([ftyp, moov, frag1.moof, frag1.mdat, frag2.moof, frag2.mdat, frag3.moof, frag3.mdat]);
    writeFileSync(recPath, grownBuf);
    utimesSync(recPath, oldSec, oldSec);

    const pinnedRes = makeMockRes();
    await serveCameraMedia(home, Object.assign(new EventEmitter(), { method: 'GET', headers: { range: 'bytes=0-15' } }) as unknown as IncomingMessage, pinnedRes.res, urlR1);
    assert.equal(pinnedRes.getStatus(), 206);
    assert.equal(pinnedRes.getHeaders()['content-range'], `bytes 0-15/${totalVirtualLen}`);

    const urlR2 = new URL(`http://127.0.0.1:3210/media/camera/recording/living-room/raw/${relPath}?exp=${expSec}&sig=${sig}&_r=2`);
    const refreshedRes = makeMockRes();
    await serveCameraMedia(home, Object.assign(new EventEmitter(), { method: 'GET', headers: { range: 'bytes=0-15' } }) as unknown as IncomingMessage, refreshedRes.res, urlR2);
    assert.equal(refreshedRes.getStatus(), 206);
    const rangeHdr = refreshedRes.getHeaders()['content-range']!;
    const refreshedTotal = Number(rangeHdr.split('/')[1]);
    assert.ok(refreshedTotal > totalVirtualLen);
  } finally {
    clearVirtualFmp4Cache();
    rmSync(home, { recursive: true, force: true });
  }
});

test('NudeNet local privacy guard: allows male shirtless, blocks sensitive exposed nudity, fails closed safely, and gates Gemini calls', async () => {
  // 1. parseNudeNetOutput decodes [1, 22, N] with class-aware NMS & allowMaleShirtless policy
  const stride = 4 + NUDENET_V3_LABELS.length; // 22
  assert.equal(stride, 22);
  const anchors = 4;
  const tensor = new Float32Array(stride * anchors);
  const setAnchor = (aIdx: number, box: [number, number, number, number], label: string, score: number) => {
    tensor[0 * anchors + aIdx] = box[0];
    tensor[1 * anchors + aIdx] = box[1];
    tensor[2 * anchors + aIdx] = box[2];
    tensor[3 * anchors + aIdx] = box[3];
    const cIdx = NUDENET_V3_LABELS.indexOf(label);
    assert.ok(cIdx >= 0, `Unknown label ${label}`);
    tensor[(4 + cIdx) * anchors + aIdx] = score;
  };
  // Anchor 0: MALE_BREAST_EXPOSED (0.82)
  setAnchor(0, [160, 140, 80, 70], 'MALE_BREAST_EXPOSED', 0.82);
  // Anchor 1: overlapping duplicate MALE_BREAST_EXPOSED (0.65) -> suppressed by NMS
  setAnchor(1, [162, 142, 78, 68], 'MALE_BREAST_EXPOSED', 0.65);
  // Anchor 2: FACE_MALE (0.91)
  setAnchor(2, [160, 70, 40, 40], 'FACE_MALE', 0.91);
  // Anchor 3: FEMALE_BREAST_EXPOSED below threshold (0.31 < 0.50)
  setAnchor(3, [50, 200, 30, 30], 'FEMALE_BREAST_EXPOSED', 0.31);

  const maleAllow = parseNudeNetOutput(tensor, [1, 22, anchors], { threshold: 0.5, allowMaleShirtless: true });
  assert.equal(maleAllow.blockedDetections.length, 0);
  assert.equal(maleAllow.allowedMaleShirtless, true);
  assert.deepEqual(maleAllow.detections.map(d => d.label), ['FACE_MALE', 'MALE_BREAST_EXPOSED']);

  const maleDisallow = parseNudeNetOutput(tensor, [1, 22, anchors], { threshold: 0.5, allowMaleShirtless: false });
  assert.equal(maleDisallow.blockedDetections.length, 1);
  assert.equal(maleDisallow.blockedDetections[0]?.label, 'MALE_BREAST_EXPOSED');

  // Anchor 3 turns high-confidence BUTTOCKS_EXPOSED (0.76) -> blocked even with allowMaleShirtless: true
  tensor[(4 + NUDENET_V3_LABELS.indexOf('FEMALE_BREAST_EXPOSED')) * anchors + 3] = 0;
  tensor[(4 + NUDENET_V3_LABELS.indexOf('BUTTOCKS_EXPOSED')) * anchors + 3] = 0.76;
  const exposedBlocked = parseNudeNetOutput(tensor, [1, 22, anchors], { threshold: 0.5, allowMaleShirtless: true });
  assert.equal(exposedBlocked.blockedDetections.length, 1);
  assert.equal(exposedBlocked.blockedDetections[0]?.label, 'BUTTOCKS_EXPOSED');

  // BELLY_EXPOSED is blocked when allowMaleShirtless is false
  tensor[(4 + NUDENET_V3_LABELS.indexOf('BUTTOCKS_EXPOSED')) * anchors + 3] = 0;
  tensor[(4 + NUDENET_V3_LABELS.indexOf('BELLY_EXPOSED')) * anchors + 3] = 0.72;
  const bellyBlocked = parseNudeNetOutput(tensor, [1, 22, anchors], { threshold: 0.5, allowMaleShirtless: false });
  assert.ok(bellyBlocked.blockedDetections.some(d => d.label === 'BELLY_EXPOSED'));

  // YOLO 640x640 letterboxed box maps accurately back to 1280x720 with padding & crops cleanly to 320x320 NCHW
  const cropBox = mapYoloBoxToImageCrop([320, 220, 420, 460], 1280, 720, 640, 0.12);
  assert.ok(cropBox);
  assert.ok(cropBox[0] < 640 && cropBox[2] > 840);
  assert.ok(cropBox[1] < 160 && cropBox[3] > 640);
  const sampleRgb = Buffer.alloc(1280 * 720 * 3, 255);
  const cropNchw = cropAndLetterboxRgb320(sampleRgb, 1280, 720, cropBox);
  assert.equal(cropNchw.length, 3 * 320 * 320);
  // Center pixel of letterboxed 320x320 tensor should be white (1.0)
  assert.ok(Math.abs((cropNchw[160 * 320 + 160] ?? 0) - 1) < 1e-4);

  // 2. evaluatePrivacyGuard failClosed when model missing vs disabled/failOpen
  const guardHome = makeTempDir('friday-cam-pg-');
  try {
    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Buffer.alloc(300, 0x22), 0xff, 0xd9]);
    const missClosed = await evaluatePrivacyGuard(fakeJpeg, { enabled: true, failClosed: true }, guardHome);
    assert.equal(missClosed.blocked, true);
    assert.equal(missClosed.reason, 'model_missing');

    const missOpen = await evaluatePrivacyGuard(fakeJpeg, { enabled: true, failClosed: false }, guardHome);
    assert.equal(missOpen.blocked, false);
    assert.equal(missOpen.reason, 'model_missing_open');

    const offRes = await evaluatePrivacyGuard(fakeJpeg, { enabled: false }, guardHome);
    assert.equal(offRes.blocked, false);
    assert.equal(offRes.skipped, true);

    assert.equal(normalizePrivacyGuardConfig({ threshold: 2.0 }).threshold, 0.95);
    assert.equal(normalizePrivacyGuardConfig({ threshold: 0.05 }).threshold, 0.25);

    // 3. End-to-end analyze & greeter test make ZERO Gemini fetch calls when blocked by local privacy guard
    let geminiCalls = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/api/streams')) {
        return new Response(JSON.stringify({ 'living-room_main': {}, 'living-room_sub': {} }), { status: 200 });
      }
      if (url.includes('/api/frame.jpeg')) {
        return new Response(fakeJpeg, { status: 200, headers: { 'content-type': 'image/jpeg' } });
      }
      if (url.includes(':generateContent') || url.endsWith('/decisions')) {
        geminiCalls += 1;
        return new Response('should not be called', { status: 500 });
      }
      return new Response('not found', { status: 404 });
    };

    const deps = {
      homeDir: guardHome,
      fetch: mockFetch,
      getDecisionCredentials: () => ({ apiKey: 'test-key', baseUrl: 'https://generativelanguage.googleapis.com/v1beta' }),
      privacyGuardFn: async () => ({
        blocked: true,
        skipped: false,
        reason: 'nudity_detected',
        modelReady: true,
        latencyMs: 12,
        detections: [{ label: 'FEMALE_BREAST_EXPOSED', score: 0.88, box: [10, 10, 80, 80] as [number, number, number, number] }],
        blockedDetections: [{ label: 'FEMALE_BREAST_EXPOSED', score: 0.88, box: [10, 10, 80, 80] as [number, number, number, number] }],
        allowedMaleShirtless: false,
      }),
    };
    await runCamera('config', { op: 'upsert-camera', camera: { id: 'living-room', host: '192.0.2.56', password: 'dummy' } }, deps);
    await runCamera('greeter', { op: 'enroll-current', personId: 'boss' }, deps);

    const blockedAnalyze = await runCamera('analyze', { prompt: '看看客厅' }, deps);
    assert.equal(blockedAnalyze.ok, true);
    assert.equal((blockedAnalyze.data as any).privacyBlocked, true);
    assert.equal(geminiCalls, 0);

    // Greeter is strictly local-only and never calls Gemini even when privacyGuard is configured
    const localGreeter = await runCamera('greeter', { op: 'test' }, {
      ...deps,
      localFaceRecognizeFn: async () => ({
        matched: [],
        scores: { boss: 0.12 },
        faceCount: 0,
        latencyMs: 10,
      }),
    });
    assert.equal(localGreeter.ok, true);
    assert.equal((localGreeter.data as any).localOnly, true);
    assert.equal(geminiCalls, 0);

    const cfgPg = await runCamera('privacy-guard', { op: 'config', enabled: true, allowMaleShirtless: true, threshold: 0.55 }, deps);
    assert.equal(cfgPg.ok, true);
    assert.equal((cfgPg.data as any).privacyGuard.config.threshold, 0.55);
    assert.equal((cfgPg.data as any).privacyGuard.config.allowMaleShirtless, true);
  } finally {
    rmSync(guardHome, { recursive: true, force: true });
  }
});

test('YOLOv8n person classifier: tensor parsing, high-recall boundary recheck, tiered quota, and plugin actions', async () => {
  // 1. parseYoloPersonOutput handles [1, 84, N] and [1, N, 84], ignores non-person classes, runs NMS
  const anchors = 3;
  const stride = 84;
  const cfTensor = new Float32Array(stride * anchors);
  const setCf = (aIdx: number, box: [number, number, number, number], clsIdx: number, score: number) => {
    cfTensor[0 * anchors + aIdx] = box[0];
    cfTensor[1 * anchors + aIdx] = box[1];
    cfTensor[2 * anchors + aIdx] = box[2];
    cfTensor[3 * anchors + aIdx] = box[3];
    cfTensor[(4 + clsIdx) * anchors + aIdx] = score;
  };
  setCf(0, [320, 320, 120, 220], 0, 0.72); // person
  setCf(1, [324, 318, 118, 218], 0, 0.55); // duplicate person -> suppressed by NMS
  setCf(2, [100, 100, 80, 80], 2, 0.95);   // car (class 2) -> ignored

  const parsedCf = parseYoloPersonOutput(cfTensor, [1, 84, anchors], { threshold: 0.3 });
  assert.equal(parsedCf.hasPerson, true);
  assert.equal(parsedCf.personCount, 1);
  assert.ok(Math.abs(parsedCf.maxScore - 0.72) < 1e-4);

  const afTensor = new Float32Array(anchors * stride);
  const setAf = (aIdx: number, box: [number, number, number, number], clsIdx: number, score: number) => {
    afTensor[aIdx * stride + 0] = box[0];
    afTensor[aIdx * stride + 1] = box[1];
    afTensor[aIdx * stride + 2] = box[2];
    afTensor[aIdx * stride + 3] = box[3];
    afTensor[aIdx * stride + 4 + clsIdx] = score;
  };
  setAf(0, [100, 200, 60, 150], 0, 0.35);
  setAf(1, [500, 220, 70, 160], 0, 0.61);
  setAf(2, [300, 300, 50, 50], 0, 0.24); // below 0.30

  const parsedAf = parseYoloPersonOutput(afTensor, [1, anchors, 84], { threshold: 0.3 });
  assert.equal(parsedAf.hasPerson, true);
  assert.equal(parsedAf.personCount, 2);
  assert.ok(Math.abs(parsedAf.maxRawScore - 0.61) < 1e-4);

  const parsedHighThresh = parseYoloPersonOutput(afTensor, [1, anchors, 84], { threshold: 0.8 });
  assert.equal(parsedHighThresh.hasPerson, false);
  assert.ok(Math.abs(parsedHighThresh.maxRawScore - 0.61) < 1e-4);

  // 2. normalizePersonClassifierConfig & parseRawRelPathLocalMs
  const defCfg = normalizePersonClassifierConfig({});
  assert.equal(defCfg.enabled, true);
  assert.equal(defCfg.threshold, 0.3);
  assert.equal(defCfg.deleteEmpty, true);
  assert.equal(defCfg.backfillEnabled, true);
  assert.equal(normalizePersonClassifierConfig({ threshold: 0.01 }).threshold, 0.15);
  assert.equal(normalizePersonClassifierConfig({ threshold: 1.9 }).threshold, 0.9);
  assert.equal(normalizePersonClassifierConfig({ liveSampleIntervalSec: 0 }).liveSampleIntervalSec, 2);
  assert.ok(Number.isFinite(parseRawRelPathLocalMs('2026-12-08/14-20-00.mp4')));
  assert.equal(parseRawRelPathLocalMs('bad-path.mp4'), null);

  // 3. classifyVideoSegment: early exit on hit, borderline ±5s recheck, empty, fail-safe unknown
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Buffer.alloc(300, 0x33), 0xff, 0xd9]);
  const zeroGrid = Buffer.alloc(32 * 18, 100);
  const pluginDataDir = makeTempDir('friday-cam-pc-data-');
  try {
    // 3a. Stationary scene (diff=0) caught by fallback YOLO check at 65s
    let hitCalls = 0;
    const hitRes = await classifyVideoSegment('/tmp/unused-hit.mp4', { threshold: 0.3, backfillSampleIntervalSec: 20 }, pluginDataDir, {
      probeDurationFn: async () => 120,
      extractFrameFn: async () => fakeJpeg,
      computeLumaGridFn: async () => zeroGrid,
      detectPersonFn: async () => {
        // Return hit on 2nd YOLO call
        hitCalls += 1;
        return hitCalls >= 2
          ? { hasPerson: true, personCount: 1, maxScore: 0.66, maxRawScore: 0.66 }
          : { hasPerson: false, personCount: 0, maxScore: 0, maxRawScore: 0.05 };
      },
    });
    assert.equal(hitRes.label, 'person');
    assert.equal(hitRes.reason, 'detected');
    assert.equal(hitRes.yoloFrames, 2);

    // 3b. Borderline score (0.22 < 0.30) triggers ±5s recheck which catches person at +5s (0.44)
    const seenOffsets: number[] = [];
    const borderlineRes = await classifyVideoSegment('/tmp/unused-border.mp4', { threshold: 0.3, backfillSampleIntervalSec: 20 }, pluginDataDir, {
      probeDurationFn: async () => 60,
      extractFrameFn: async (_p, sec) => {
        seenOffsets.push(sec);
        return fakeJpeg;
      },
      computeLumaGridFn: async () => zeroGrid,
      detectPersonFn: async () => {
        const lastSec = seenOffsets[seenOffsets.length - 1] ?? 0;
        if (lastSec === 3) return { hasPerson: false, personCount: 0, maxScore: 0, maxRawScore: 0.22 };
        if (lastSec === 8) return { hasPerson: true, personCount: 1, maxScore: 0.44, maxRawScore: 0.44 };
        return { hasPerson: false, personCount: 0, maxScore: 0, maxRawScore: 0.04 };
      },
    });
    assert.equal(borderlineRes.label, 'person');
    assert.equal(borderlineRes.reason, 'boundary_recheck');
    assert.ok(seenOffsets.includes(8));

    // 3c. Clean empty segment
    const emptyRes = await classifyVideoSegment('/tmp/unused-empty.mp4', { threshold: 0.3, backfillSampleIntervalSec: 20 }, pluginDataDir, {
      probeDurationFn: async () => 120,
      extractFrameFn: async () => fakeJpeg,
      computeLumaGridFn: async () => zeroGrid,
      detectPersonFn: async () => ({ hasPerson: false, personCount: 0, maxScore: 0, maxRawScore: 0.08 }),
    });
    assert.equal(emptyRes.label, 'empty');
    assert.equal(emptyRes.reason, 'no_person_detected');

    // 3d. Inference failure -> fail-safe unknown (never empty)
    const errRes = await classifyVideoSegment('/tmp/unused-err.mp4', { threshold: 0.3, backfillSampleIntervalSec: 20 }, pluginDataDir, {
      probeDurationFn: async () => 120,
      extractFrameFn: async () => fakeJpeg,
      computeLumaGridFn: async () => zeroGrid,
      detectPersonFn: async () => {
        throw new Error('ORT failed');
      },
    });
    assert.equal(errRes.label, 'unknown');
    assert.equal(errRes.reason, 'inference_error');

    // 3e. Insufficient frame extraction coverage -> fail-safe unknown
    let countExtract = 0;
    const lowCovRes = await classifyVideoSegment('/tmp/unused-cov.mp4', { threshold: 0.3, backfillSampleIntervalSec: 20 }, pluginDataDir, {
      probeDurationFn: async () => 120,
      extractFrameFn: async () => {
        countExtract += 1;
        return countExtract <= 2 ? fakeJpeg : null;
      },
      computeLumaGridFn: async () => zeroGrid,
      detectPersonFn: async () => ({ hasPerson: false, personCount: 0, maxScore: 0, maxRawScore: 0.05 }),
    });
    assert.equal(lowCovRes.label, 'unknown');
    assert.equal(lowCovRes.reason, 'insufficient_coverage');
  } finally {
    rmSync(pluginDataDir, { recursive: true, force: true });
  }

  // 4. Tiered enforceDiskQuota (empty -> unknown -> person) + deleteRawRecordingSegment safety + plugin actions
  const home = makeTempDir('friday-cam-pc-e2e-');
  const storageDir = join(home, 'recordings');
  try {
    const camId = 'living-room';
    const rawOldDir = join(storageDir, camId, 'raw', '2026-12-07');
    const rawNewDir = join(storageDir, camId, 'raw', '2026-12-08');
    const savedDir = join(storageDir, camId, 'saved');
    mkdirSync(rawOldDir, { recursive: true });
    mkdirSync(rawNewDir, { recursive: true });
    mkdirSync(savedDir, { recursive: true });

    const nowMs = Date.UTC(2026, 11, 8, 12, 0, 0);
    const oldSec = Math.floor((nowMs - 3600_000) / 1000);
    const newerOldSec = Math.floor((nowMs - 1800_000) / 1000);
    const activeSec = Math.floor((nowMs - 10_000) / 1000);

    // Create 4 files of 600MB each? No, use maxStorageGb=1 and 600MB? Still big for disk; use 1MB?
    // maxStorageGb clamps >= 1GB, OR lowDisk via statfsFn triggers eviction cleanly with small files!
    const segPersonOld = join(rawOldDir, '01-00-00.mp4');
    const segUnknownMid = join(rawOldDir, '02-00-00.mp4');
    const segEmptyNewer = join(rawNewDir, '03-00-00.mp4');
    const segActive = join(rawNewDir, '11-50-00.mp4');
    const segSaved = join(savedDir, '20261207-010000-keep.mp4');

    writeFileSync(segPersonOld, Buffer.alloc(1024 * 1024, 0x01));
    writeFileSync(segUnknownMid, Buffer.alloc(1024 * 1024, 0x02));
    writeFileSync(segEmptyNewer, Buffer.alloc(1024 * 1024, 0x03));
    writeFileSync(segActive, Buffer.alloc(1024 * 1024, 0x04));
    writeFileSync(segSaved, Buffer.alloc(1024 * 1024, 0x05));

    utimesSync(segPersonOld, oldSec, oldSec);
    utimesSync(segUnknownMid, newerOldSec, newerOldSec);
    utimesSync(segEmptyNewer, newerOldSec, newerOldSec);
    utimesSync(segActive, activeSec, activeSec);
    utimesSync(segSaved, oldSec, oldSec);

    setSegmentLabel(storageDir, camId, '2026-12-07/01-00-00.mp4', {
      label: 'person', maxScore: 0.88, personCount: 1, classifiedAt: nowMs - 1000, source: 'live',
    });
    setSegmentLabel(storageDir, camId, '2026-12-08/03-00-00.mp4', {
      label: 'empty', maxScore: 0.05, personCount: 0, classifiedAt: nowMs - 1000, source: 'live',
    });
    // Also inject a stale label entry that should be pruned by enforceDiskQuota
    const preDoc = loadSegmentLabels(storageDir, camId);
    preDoc.segments['2026-12-01/00-00-00.mp4'] = {
      label: 'person', maxScore: 0.5, personCount: 1, classifiedAt: nowMs - 9000, source: 'live',
    };
    saveSegmentLabels(storageDir, camId, preDoc);

    // Active segment cannot be deleted by deleteRawRecordingSegment
    assert.throws(
      () => deleteRawRecordingSegment(storageDir, camId, '2026-12-08/11-50-00.mp4', { nowMs }),
      /active or recently modified/,
    );

    // lowDisk forces deleting 2 segments (1MB each to reach 10GB free from 10GB - 1.5MB)
    const minFree10G = 10 * 1024 * 1024 * 1024;
    const quotaRes = enforceDiskQuota(storageDir, {
      maxStorageGb: 75,
      minFreeGb: 10,
      nowMs,
      statfsFn: () => ({ bsize: 1024 * 1024, blocks: 20_000, bavail: Math.floor((minFree10G - 1.5 * 1024 * 1024) / (1024 * 1024)) }),
    });
    assert.equal(quotaRes.deletedCount, 2);
    // Empty (even though newer) is deleted first, then unknown, while oldest person & saved remain!
    assert.deepEqual(quotaRes.deletedPaths, [
      'living-room/raw/2026-12-08/03-00-00.mp4',
      'living-room/raw/2026-12-07/02-00-00.mp4',
    ]);
    assert.equal(existsSync(segPersonOld), true);
    assert.equal(existsSync(segSaved), true);
    assert.equal(existsSync(segActive), true);

    const postDoc = loadSegmentLabels(storageDir, camId);
    assert.equal(Boolean(postDoc.segments['2026-12-01/00-00-00.mp4']), false);
    assert.equal(Boolean(postDoc.segments['2026-12-08/03-00-00.mp4']), false);
    assert.equal(postDoc.segments['2026-12-07/01-00-00.mp4']?.label, 'person');

    // 5. Plugin actions: config, download, test, scan-now, recordings personFilter, dashboard
    const segScanEmpty = join(rawOldDir, '04-00-00.mp4');
    writeFileSync(segScanEmpty, Buffer.alloc(4096, 0x06));
    utimesSync(segScanEmpty, oldSec, oldSec);

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('yolov8n.onnx')) {
        return new Response(Buffer.alloc(5_100_000, 0xaa), { status: 200 });
      }
      if (url.includes('/api/streams')) {
        return new Response(JSON.stringify({ 'living-room_sub': {} }), { status: 200 });
      }
      if (url.includes('/api/frame.jpeg')) {
        return new Response(fakeJpeg, { status: 200, headers: { 'content-type': 'image/jpeg' } });
      }
      return new Response('not found', { status: 404 });
    };

    const deps = {
      homeDir: home,
      fetch: mockFetch,
      nowFn: () => nowMs,
      probeDurationFn: async () => 120,
      extractFrameFn: async () => fakeJpeg,
      computeLumaGridFn: async () => zeroGrid,
      detectPersonFn: async () => ({ hasPerson: false, personCount: 0, maxScore: 0, maxRawScore: 0.06 }),
    };

    await runCamera('config', { op: 'set', storageDir }, deps);
    await runCamera('config', { op: 'upsert-camera', camera: { id: camId, host: '192.0.2.56', password: 'dummy' } }, deps);

    const dlRes = await runCamera('person-classifier', { op: 'download' }, deps);
    assert.equal(dlRes.ok, true);
    assert.equal((dlRes.data as any).modelReady, true);

    const cfgRes = await runCamera('person-classifier', { op: 'config', threshold: 0.32, deleteEmpty: true }, deps);
    assert.equal(cfgRes.ok, true);
    assert.equal((cfgRes.data as any).personClassifier.config.threshold, 0.32);

    const testRes = await runCamera('person-classifier', { op: 'test' }, {
      ...deps,
      detectPersonFn: async () => ({ hasPerson: true, personCount: 2, maxScore: 0.85, maxRawScore: 0.85 }),
    });
    assert.equal(testRes.ok, true);
    assert.equal((testRes.data as any).hasPerson, true);
    assert.equal((testRes.data as any).personCount, 2);

    const scanNowRes = await runCamera('person-classifier', { op: 'scan-now', relPath: '2026-12-07/04-00-00.mp4' }, deps);
    assert.equal(scanNowRes.ok, true);
    assert.equal((scanNowRes.data as any).results[0]?.label, 'empty');
    assert.equal((scanNowRes.data as any).results[0]?.deleted, true);
    assert.equal(existsSync(segScanEmpty), false);

    const recPersonOnly = await runCamera('recordings', { bucket: 'raw', personFilter: 'person' }, deps);
    assert.equal(recPersonOnly.ok, true);
    assert.equal((recPersonOnly.data as any).items.length, 1);
    assert.equal((recPersonOnly.data as any).items[0].relPath, '2026-12-07/01-00-00.mp4');
    assert.equal((recPersonOnly.data as any).items[0].personLabel, 'person');

    const dash = await runCamera('dashboard', {}, deps);
    assert.equal(dash.ok, true);
    assert.equal((dash.data as any).personClassifier.personCount, 1);
    assert.equal((dash.data as any).personClassifier.deletedEmptyCount, 1);
    assert.equal((dash.data as any).storage.personCount, 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('timestamp anomaly watchdog triggers only on dense DTS discontinuity bursts', () => {
  const watchdog = createTimestampAnomalyWatchdog({ threshold: 8, windowMs: 10_000 });
  const baseMs = 1_796_825_000_000;

  assert.equal(watchdog.recordLine('frame= 120 fps=20 q=-1.0', baseMs).matched, false);
  assert.equal(watchdog.recordLine('Non-monotonic DTS; previous: 100, current: 20', baseMs + 1000).triggered, false);
  assert.equal(watchdog.recordLine('Non-monotonic DTS; previous: 101, current: 21', baseMs + 2000).triggered, false);

  // Advance past windowMs so earlier 2 sparse hits expire and do not trigger on 6 new hits
  for (let i = 0; i < 6; i += 1) {
    const r = watchdog.recordLine(
      `[mp4 @ 0x1] Packet duration: -146288 / dts: ${4633 + i} in stream 1 is out of range`,
      baseMs + 20_000 + i * 200,
    );
    assert.equal(r.matched, true);
    assert.equal(r.triggered, false);
  }

  // 7th and 8th hits inside window trigger
  assert.equal(
    watchdog.recordLine('[aost#0:1/copy] Non-monotonic DTS; previous: 100, current: 20', baseMs + 21_500).triggered,
    false,
  );
  const eighth = watchdog.recordLine(
    '[mp4 @ 0x1] Packet duration: -146288 / dts: 4640 in stream 1 is out of range',
    baseMs + 21_700,
  );
  assert.equal(eighth.triggered, true);
  assert.equal(eighth.count, 8);
});

test('person classifier bounds sample times on corrupted durations and skips settled unknown segments', () => {
  const normalTimes = buildSegmentSampleTimes(600, 20);
  assert.equal(normalTimes[0], 5);
  assert.ok(normalTimes.length <= 31);

  const hugeTimes = buildSegmentSampleTimes(15536, 20);
  assert.ok(hugeTimes.length <= 60);
  assert.ok(hugeTimes.length >= 30);

  assert.equal(isTerminalUnknownBackfillReason('insufficient_coverage'), true);
  assert.equal(isTerminalUnknownBackfillReason('file_unreadable'), true);
  assert.equal(isTerminalUnknownBackfillReason('file_empty'), true);
  assert.equal(isTerminalUnknownBackfillReason('model_missing'), false);
  assert.equal(isTerminalUnknownBackfillReason('inference_error'), false);

  assert.equal(shouldSkipAutoBackfillSegment({ personLabel: 'unknown', classifySource: null }), false);
  assert.equal(
    shouldSkipAutoBackfillSegment({ personLabel: 'unknown', classifySource: 'backfill:insufficient_coverage' }),
    true,
  );
  assert.equal(
    shouldSkipAutoBackfillSegment({ personLabel: 'unknown', classifySource: 'manual:insufficient_coverage' }),
    true,
  );
  assert.equal(shouldSkipAutoBackfillSegment({ personLabel: 'person', classifySource: 'live' }), true);
  assert.equal(shouldSkipAutoBackfillSegment({ personLabel: 'empty', classifySource: 'backfill:no_person_detected' }), true);
});
