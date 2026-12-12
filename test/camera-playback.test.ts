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
