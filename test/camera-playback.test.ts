import assert from 'node:assert/strict';
import test from 'node:test';
import { locateRecording, playbackPeriods } from '../src/web/shared/camera-playback.js';

function clip(time: string, durationSec = 60) {
  return { bucket: 'raw' as const, filename: time + '.mp4', date: '2026-12-12', durationSec };
}

test('mixed ten-minute and minute recordings group across keyframe jitter but skip missing minutes', () => {
  const items = [clip('10-12-00'), clip('10-10-01'), clip('10-00-00', 600)];
  const periods = playbackPeriods(items, 60);
  assert.equal(periods.length, 2);
  assert.equal(periods[1]?.first, items[2]);
  assert.equal(periods[1]?.last, items[1]);
  assert.deepEqual(locateRecording(items, 36300, 60), { clip: items[2], offset: 300 });
  assert.deepEqual(locateRecording(items, 36690, 60), { clip: items[0], offset: 0 });
  assert.equal(locateRecording(items, 37000, 60), null);
  assert.equal(playbackPeriods(items.map(i => ({ ...i, bucket: 'saved' as const })), 60).length, 3);
});

test('a full day has one continuous period and every minute is addressable', () => {
  const items = Array.from({ length: 1440 }, (_, i) => clip(new Date(i * 60000).toISOString().slice(11, 19).replaceAll(':', '-'))).reverse();
  assert.equal(playbackPeriods(items, 60).length, 1);
  for (let i = 0; i < 1440; i++) assert.equal(locateRecording(items, i * 60, 60)?.clip, items[1439 - i]);
});

test('17:00 through 17:20 is one row, removing 17:09 splits it into two exact file lists', () => {
  const items = Array.from({ length: 20 }, (_, i) => clip(`17-${String(i).padStart(2, '0')}-00`)).reverse();
  const periods = playbackPeriods(items, 60);
  assert.equal(periods.length, 1);
  assert.deepEqual(periods[0]?.clips, [...items].reverse());
  assert.equal(periods[0]?.end, 17 * 3600 + 1200);
  const split = playbackPeriods(items.filter(item => item.filename !== '17-09-00.mp4'), 60);
  assert.deepEqual(split.map(p => p.clips.length), [10, 9]);
  assert.equal(split[0]?.first.filename, '17-10-00.mp4');
  assert.equal(split[1]?.last.filename, '17-08-00.mp4');
});
