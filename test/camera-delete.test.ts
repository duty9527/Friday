import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runAction } from '../plugins/camera/index.mjs';
import { loadSegmentLabels, setSegmentLabel } from '../plugins/camera/recordings.mjs';

test('manual raw deletion validates the entire selection and leaves saved, recent and unrelated files alone', async () => {
  const homeDir = mkdtempSync(join(tmpdir(), 'friday-manual-delete-'));
  try {
    const storageDir = join(homeDir, 'media');
    const date = '2026-12-08';
    const raw = join(storageDir, 'cam', 'raw', date);
    const saved = join(storageDir, 'cam', 'saved');
    const plugin = join(homeDir, 'plugins', 'camera');
    for (const dir of [plugin, raw, saved]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(plugin, 'config.json'), JSON.stringify({
      storageDir, preserveRecordings: true, cameras: [{ id: 'cam', host: '192.0.2.1' }],
    }));
    const savedFile = join(saved, '20261208-170000.mp4');
    writeFileSync(savedFile, 'saved');
    const files = ['17-00-00.mp4', '17-01-00.mp4', '17-03-00.mp4', '17-04-00.mp4'].map((filename, i) => {
      const path = join(raw, filename);
      writeFileSync(path, 'demo');
      if (i !== 3) utimesSync(path, 100, 100);
      setSegmentLabel(storageDir, 'cam', date + '/' + filename, {
        label: 'person', personCount: 1, classifiedAt: Date.now(), maxScore: 1, source: 'test',
      });
      return [filename, 4, statSync(path).mtimeMs];
    });
    const del = (args: Record<string, unknown>) => runAction('delete-raw', {
      cameraId: 'cam', confirm: true, date, files: files.slice(0, 2), ...args,
    }, { homeDir });
    for (const args of [{ confirm: false }, { cameraId: 'missing' }, { date: '../saved' }, { files },
      { files: [files[0], files[0]] }, { files: [files[0], ['17-01-00.mp4', 1, 2]] },
      { files: [['../17-00-00.mp4', 4, 100000]] }]) {
      assert.equal((await del(args)).ok, false);
      assert.ok(existsSync(join(raw, '17-00-00.mp4')));
    }
    const res = await del({});
    assert.equal(res.ok, true, res.message);
    assert.equal(existsSync(join(raw, '17-00-00.mp4')), false);
    assert.equal(existsSync(join(raw, '17-01-00.mp4')), false);
    assert.ok(existsSync(join(raw, '17-03-00.mp4')));
    assert.ok(existsSync(join(raw, '17-04-00.mp4')));
    assert.ok(existsSync(savedFile));
    assert.equal(Object.keys(loadSegmentLabels(storageDir, 'cam').segments).length, 2);

    // Mark 17-03-00 via mark-raw action and verify delete-raw refuses it
    const markOn = await runAction('mark-raw', { cameraId: 'cam', relPath: `${date}/17-03-00.mp4` }, { homeDir });
    assert.equal(markOn.ok, true);
    assert.equal((markOn.data as Record<string, unknown>)?.marked, true);
    const listMarked = await runAction('recordings', { cameraId: 'cam', bucket: 'raw', date }, { homeDir });
    const item1703 = ((listMarked.data as Record<string, unknown>)?.items as Array<Record<string, unknown>>)
      ?.find(i => i.filename === '17-03-00.mp4');
    assert.equal(item1703?.marked, true);
    const blockedDel = await runAction('delete-raw', {
      cameraId: 'cam',
      confirm: true,
      date,
      files: [files[2]],
    }, { homeDir });
    assert.equal(blockedDel.ok, false);
    assert.ok(existsSync(join(raw, '17-03-00.mp4')));

    const markOff = await runAction('mark-raw', { cameraId: 'cam', relPath: `${date}/17-03-00.mp4`, marked: false }, { homeDir });
    assert.equal(markOff.ok, true);
    assert.equal((markOff.data as Record<string, unknown>)?.marked, false);
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});
