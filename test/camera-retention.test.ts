import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadCameraConfig } from '../plugins/camera/index.mjs';
import {
  deleteConfirmedRecordings,
  deleteRawRecordingSegment,
  enforceDiskQuota,
  isRecordingContext,
  loadSegmentLabels,
  pruneUnprotectedEmptySegments,
  setSegmentLabel,
  setSegmentMarked,
  shouldPauseRecording,
} from '../plugins/camera/recordings.mjs';

test('preservation overrides deletion and pauses with a reserve before resuming', () => {
  const gb = 1024 ** 3;
  assert.equal(shouldPauseRecording(null, 10, false), true);
  assert.equal(shouldPauseRecording(10.2 * gb, 10, false), true);
  assert.equal(shouldPauseRecording(10.6 * gb, 10, true), true);
  assert.equal(shouldPauseRecording(12 * gb, 10, true), false);
});

test('preserve files under quota pressure and protect context across midnight and short segments', () => {
  const dir = mkdtempSync(join(tmpdir(), 'camera-preserve-'));
  try {
    const configPath = join(dir, 'config.json');
    writeFileSync(configPath, JSON.stringify({ storageDir: dir, preserveRecordings: true, personClassifier: { deleteEmpty: true } }));
    const cfg = loadCameraConfig({ configPath, pluginDataDir: dir } as Parameters<typeof loadCameraConfig>[0]);
    assert.equal(cfg.personClassifier.deleteEmpty, true);
    const midnight = new Date(2026, 11, 13).getTime();
    const clips = [
      ['2026-12-12/23-58-00.mp4', -60, 'empty'],
      ['2026-12-12/23-59-00.mp4', -20, 'empty'],
      ['2026-12-12/23-59-40.mp4', 0, 'empty'],
      ['2026-12-13/00-00-00.mp4', 60, 'person'],
      ['2026-12-13/00-01-00.mp4', 120, 'empty'],
      ['2026-12-13/00-02-00.mp4', 180, 'empty'],
      ['2026-12-13/00-03-00.mp4', 240, 'unknown'],
    ] as const;
    for (const [path, end, label] of clips) {
      const file = join(dir, 'cam', 'raw', path);
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, 'video');
      const time = new Date(midnight + end * 1000);
      utimesSync(file, time, time);
      setSegmentLabel(dir, 'cam', path, { label, personCount: 0, maxScore: 0, classifiedAt: midnight, source: 'test' });
    }
    for (const i of [1, 2, 4, 5]) assert.equal(isRecordingContext(dir, 'cam', clips[i]![0]), true);
    assert.equal(isRecordingContext(dir, 'cam', clips[0][0]), false);
    const overQuotaEnoughSpace = { nowMs: midnight + 3600000, maxStorageGb: 0, statfsFn: () => ({ bavail: 20 * 1024 ** 3, bsize: 1, blocks: 30 * 1024 ** 3 }) };
    assert.equal(enforceDiskQuota(dir, { ...overQuotaEnoughSpace, preserveRecordings: cfg.preserveRecordings }).deletedCount, 0);
    const pressure = { nowMs: midnight + 3600000, statfsFn: () => ({ bavail: 0, bsize: 1, blocks: 1 }) };
    assert.equal(enforceDiskQuota(dir, pressure).deletedPaths.includes('cam/raw/' + clips[1]![0]), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pruneUnprotectedEmptySegments removes empty clips outside person/unknown context', () => {
  const dir = mkdtempSync(join(tmpdir(), 'camera-prune-empty-'));
  try {
    const midnight = new Date(2026, 11, 13).getTime();
    const clips = [
      ['2026-12-12/23-58-00.mp4', -60, 'empty'],
      ['2026-12-12/23-59-00.mp4', -20, 'empty'],
      ['2026-12-12/23-59-40.mp4', 0, 'empty'],
      ['2026-12-13/00-00-00.mp4', 60, 'person'],
      ['2026-12-13/00-01-00.mp4', 120, 'empty'],
      ['2026-12-13/00-02-00.mp4', 180, 'empty'],
      ['2026-12-13/00-03-00.mp4', 240, 'unknown'],
    ] as const;
    for (const [path, end, label] of clips) {
      const file = join(dir, 'cam', 'raw', path);
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, 'video');
      const time = new Date(midnight + end * 1000);
      utimesSync(file, time, time);
      setSegmentLabel(dir, 'cam', path, { label, personCount: 0, maxScore: 0, classifiedAt: midnight, source: 'test' });
    }

    const firstPrune = pruneUnprotectedEmptySegments(dir, 'cam', { nowMs: midnight + 3600000 });
    assert.deepEqual(firstPrune.deletedPaths, ['cam/raw/2026-12-12/23-58-00.mp4']);
    assert.equal(existsSync(join(dir, 'cam', 'raw', clips[0][0])), false);
    for (const i of [1, 2, 3, 4, 5, 6]) {
      assert.equal(existsSync(join(dir, 'cam', 'raw', clips[i]![0])), true);
    }

    setSegmentLabel(dir, 'cam', clips[6][0], { label: 'empty', personCount: 0, maxScore: 0, classifiedAt: midnight + 300_000, source: 'test' });
    const secondPrune = pruneUnprotectedEmptySegments(dir, 'cam', { nowMs: midnight + 3600000 });
    assert.deepEqual(secondPrune.deletedPaths.sort(), [
      'cam/raw/2026-12-13/00-02-00.mp4',
      'cam/raw/2026-12-13/00-03-00.mp4',
    ]);
    for (const i of [1, 2, 3, 4]) {
      assert.equal(existsSync(join(dir, 'cam', 'raw', clips[i]![0])), true);
    }
    for (const i of [5, 6]) {
      assert.equal(existsSync(join(dir, 'cam', 'raw', clips[i]![0])), false);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('marked segments resist manual deletion, empty pruning, and low-disk eviction while unmarked clips clean oldest-first', () => {
  const dir = mkdtempSync(join(tmpdir(), 'camera-marked-protect-'));
  try {
    const baseMs = new Date(2026, 11, 14, 9, 0, 0).getTime();
    const specs = [
      ['2026-12-14/09-00-00.mp4', 60_000, 'person', false],
      ['2026-12-14/09-03-00.mp4', 240_000, 'empty', true],
      ['2026-12-14/09-04-00.mp4', 300_000, 'empty', false],
      ['2026-12-14/09-07-00.mp4', 480_000, 'person', true],
      ['2026-12-14/09-09-00.mp4', 600_000, 'unknown', false],
    ] as const;

    for (const [relPath, offset, label, mark] of specs) {
      const file = join(dir, 'cam', 'raw', relPath);
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, '0123456789');
      const mtime = new Date(baseMs + offset);
      utimesSync(file, mtime, mtime);
      setSegmentLabel(dir, 'cam', relPath, {
        label,
        personCount: label === 'person' ? 1 : 0,
        maxScore: label === 'person' ? 0.9 : 0,
        classifiedAt: baseMs,
        source: 'test',
      });
      if (mark) {
        const res = setSegmentMarked(dir, 'cam', relPath, true, baseMs + 5000);
        assert.equal(res.marked, true);
      }
    }

    // Re-running setSegmentLabel without marked preserves the existing marked flag
    setSegmentLabel(dir, 'cam', specs[1][0], {
      label: 'empty',
      personCount: 0,
      maxScore: 0,
      classifiedAt: baseMs + 10_000,
      source: 'recheck',
    });
    assert.equal(loadSegmentLabels(dir, 'cam').segments[specs[1][0]]?.marked, true);

    // Manual single/batch deletions refuse marked segments
    assert.throws(
      () => deleteRawRecordingSegment(dir, 'cam', specs[1][0], { nowMs: baseMs + 900_000 }),
      /已标记保护/,
    );
    assert.throws(
      () => deleteConfirmedRecordings(
        dir,
        'cam',
        '2026-12-14',
        [
          ['09-04-00.mp4', 10, baseMs + 300_000],
          ['09-07-00.mp4', 10, baseMs + 480_000],
        ],
        baseMs + 900_000,
      ),
      /已标记保护/,
    );
    assert.equal(existsSync(join(dir, 'cam', 'raw', specs[2][0])), true);

    // pruneUnprotectedEmptySegments skips marked empty clips (09-03-00) while deleting unmarked (09-04-00)
    const pruned = pruneUnprotectedEmptySegments(dir, 'cam', { nowMs: baseMs + 900_000 });
    assert.deepEqual(pruned.deletedPaths, ['cam/raw/2026-12-14/09-04-00.mp4']);
    assert.equal(existsSync(join(dir, 'cam', 'raw', specs[1][0])), true);
    assert.equal(existsSync(join(dir, 'cam', 'raw', specs[2][0])), false);

    // Under preserveRecordings=true + low disk (5 bytes short of minFreeGb), evict unmarked oldest-first (09-00-00 first, stopping once freed >= shortfall)
    let free = 1024 ** 3 - 5;
    const preserveLowDisk = enforceDiskQuota(dir, {
      preserveRecordings: true,
      minFreeGb: 1,
      nowMs: baseMs + 900_000,
      statfsFn: () => ({ bavail: free, bsize: 1, blocks: 2 * 1024 ** 3 }),
    });
    assert.deepEqual(preserveLowDisk.deletedPaths, ['cam/raw/2026-12-14/09-00-00.mp4']);
    assert.equal(existsSync(join(dir, 'cam', 'raw', specs[0][0])), false);
    assert.equal(existsSync(join(dir, 'cam', 'raw', specs[4][0])), true);
    assert.equal(existsSync(join(dir, 'cam', 'raw', specs[1][0])), true);
    assert.equal(existsSync(join(dir, 'cam', 'raw', specs[3][0])), true);

    // Extreme low disk under preserveRecordings=false still spares all marked clips
    const extremeLow = enforceDiskQuota(dir, {
      preserveRecordings: false,
      minFreeGb: 10,
      nowMs: baseMs + 900_000,
      statfsFn: () => ({ bavail: 0, bsize: 1, blocks: 1024 ** 3 }),
    });
    assert.deepEqual(extremeLow.deletedPaths, ['cam/raw/2026-12-14/09-09-00.mp4']);
    assert.equal(existsSync(join(dir, 'cam', 'raw', specs[1][0])), true);
    assert.equal(existsSync(join(dir, 'cam', 'raw', specs[3][0])), true);

    // Unmarking allows manual deletion
    const unmark = setSegmentMarked(dir, 'cam', specs[1][0], false, baseMs + 950_000);
    assert.equal(unmark.marked, false);
    assert.equal(deleteRawRecordingSegment(dir, 'cam', specs[1][0], { nowMs: baseMs + 1_000_000 }).deleted, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
