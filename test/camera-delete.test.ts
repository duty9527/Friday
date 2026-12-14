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

test('prune-unmarked-day removes only finalized unmarked clips for the chosen day and removes empty past date dirs', async () => {
  const homeDir = mkdtempSync(join(tmpdir(), 'friday-prune-day-'));
  try {
    const storageDir = join(homeDir, 'media');
    const dateA = '2026-12-08';
    const dateB = '2026-12-07';
    const rawA = join(storageDir, 'cam', 'raw', dateA);
    const rawB = join(storageDir, 'cam', 'raw', dateB);
    const saved = join(storageDir, 'cam', 'saved');
    const plugin = join(homeDir, 'plugins', 'camera');
    for (const dir of [plugin, rawA, rawB, saved]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(plugin, 'config.json'), JSON.stringify({
      storageDir, preserveRecordings: false, cameras: [{ id: 'cam', host: '192.0.2.1' }],
    }));

    const savedFile = join(saved, '20261208-170000.mp4');
    writeFileSync(savedFile, 'saved');

    // dateA: two finalized unmarked, one finalized marked, one active (recent mtime)
    for (const [name, marked, recent] of [
      ['10-00-00.mp4', false, false],
      ['10-10-00.mp4', false, false],
      ['10-20-00.mp4', true, false],
      ['10-30-00.mp4', false, true],
    ] as const) {
      const path = join(rawA, name);
      writeFileSync(path, 'demo');
      if (!recent) utimesSync(path, 100, 100);
      setSegmentLabel(storageDir, 'cam', `${dateA}/${name}`, {
        label: marked ? 'person' : 'empty',
        personCount: marked ? 1 : 0,
        classifiedAt: Date.now(),
        maxScore: marked ? 0.9 : 0.1,
        source: 'test',
        ...(marked ? { marked: true, markedAt: Date.now() } : {}),
      });
    }

    // dateB: all unmarked finalized -> directory should be removed once cleaned
    for (const name of ['09-00-00.mp4', '09-10-00.mp4']) {
      const path = join(rawB, name);
      writeFileSync(path, 'old');
      utimesSync(path, 100, 100);
      setSegmentLabel(storageDir, 'cam', `${dateB}/${name}`, {
        label: 'empty',
        personCount: 0,
        classifiedAt: Date.now(),
        maxScore: 0.1,
        source: 'test',
      });
    }

    // Validation rejections
    for (const bad of [
      { cameraId: 'cam', date: dateA },
      { cameraId: 'missing', confirm: true, date: dateA },
      { cameraId: 'cam', confirm: true, date: '../saved' },
    ]) {
      const badRes = await runAction('prune-unmarked-day', bad, { homeDir });
      assert.equal(badRes.ok, false);
    }

    // Clean dateA
    const resA = await runAction('prune-unmarked-day', { cameraId: 'cam', confirm: true, date: dateA }, { homeDir });
    assert.equal(resA.ok, true, resA.message);
    assert.equal((resA.data as Record<string, unknown>)?.deletedCount, 2);
    assert.equal((resA.data as Record<string, unknown>)?.keptMarkedCount, 1);
    assert.equal((resA.data as Record<string, unknown>)?.keptActiveCount, 1);
    assert.equal(existsSync(join(rawA, '10-00-00.mp4')), false);
    assert.equal(existsSync(join(rawA, '10-10-00.mp4')), false);
    assert.ok(existsSync(join(rawA, '10-20-00.mp4')));
    assert.ok(existsSync(join(rawA, '10-30-00.mp4')));
    assert.ok(existsSync(join(rawB, '09-00-00.mp4')));
    assert.ok(existsSync(savedFile));

    const labelsAfterA = loadSegmentLabels(storageDir, 'cam').segments;
    assert.equal(labelsAfterA[`${dateA}/10-00-00.mp4`], undefined);
    assert.equal(labelsAfterA[`${dateA}/10-10-00.mp4`], undefined);
    assert.equal(labelsAfterA[`${dateA}/10-20-00.mp4`]?.marked, true);
    assert.ok(labelsAfterA[`${dateA}/10-30-00.mp4`]);

    // Clean dateB completely -> dateB folder should also be removed
    const resB = await runAction('prune-unmarked-day', { cameraId: 'cam', confirm: true, date: dateB }, { homeDir });
    assert.equal(resB.ok, true, resB.message);
    assert.equal((resB.data as Record<string, unknown>)?.deletedCount, 2);
    assert.equal(existsSync(rawB), false);
    const labelsAfterB = loadSegmentLabels(storageDir, 'cam').segments;
    assert.equal(labelsAfterB[`${dateB}/09-00-00.mp4`], undefined);
    assert.equal(labelsAfterB[`${dateB}/09-10-00.mp4`], undefined);
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});
