import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildContinuousDayTimeline,
  buildRecordingSrc,
  chronologicalRawClips,
  formatClipClockRange,
  isStandbySlotReady,
  locateContinuousDayPosition,
  locateRecording,
  playbackPeriods,
  type PlaybackSlot,
  resolveAdjacentPlaybackClip,
  resolveEffectiveClipTime,
  resolveSlotSelection,
  shouldPreloadNextClip,
} from '../src/web/shared/camera-playback.js';

function clip(time: string, durationSec = 60, extra: Partial<{ bucket: 'raw' | 'saved'; recordingActive: boolean }> = {}) {
  return {
    bucket: extra.bucket ?? ('raw' as const),
    filename: time + '.mp4',
    relPath: `2026-12-12/${time}.mp4`,
    date: '2026-12-12',
    durationSec,
    playUrl: `/api/camera-media/recording?file=${time}.mp4`,
    recordingActive: extra.recordingActive ?? false,
  };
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

test('buildRecordingSrc omits _r when nonce <= 0 and appends cleanly when > 0', () => {
  assert.equal(buildRecordingSrc('/media/a.mp4?t=1', 0), '/media/a.mp4?t=1');
  assert.equal(buildRecordingSrc('/media/a.mp4?t=1', 3), '/media/a.mp4?t=1&_r=3');
  assert.equal(buildRecordingSrc('/media/a.mp4', 2), '/media/a.mp4?_r=2');
});

test('shouldPreloadNextClip only preloads completed raw clips while active clip is ready', () => {
  const c1 = clip('10-00-00');
  const c2 = clip('10-01-00');
  const activeRec = clip('10-02-00', 60, { recordingActive: true });
  const saved = clip('10-03-00', 60, { bucket: 'saved' });

  assert.equal(shouldPreloadNextClip(c1, c2, false), false);
  assert.equal(shouldPreloadNextClip(c1, undefined, true), false);
  assert.equal(shouldPreloadNextClip(c1, activeRec, true), false);
  assert.equal(shouldPreloadNextClip(c1, saved, true), false);
  assert.equal(shouldPreloadNextClip(saved, c2, true), false);
  assert.equal(shouldPreloadNextClip(c1, c2, true), true);
});

test('resolveSlotSelection reuses preloaded standby slot unless forced, active, or failed', () => {
  const c1 = clip('10-00-00');
  const c2 = clip('10-01-00');
  const c3 = clip('10-02-00');
  const slots: [PlaybackSlot<typeof c1>, PlaybackSlot<typeof c1>] = [
    { clip: c1, src: c1.playUrl, nonce: 0 },
    { clip: c2, src: c2.playUrl, nonce: 0 },
  ];

  // Hit preloaded standby slot 1 without modifying its src
  const hitStandby = resolveSlotSelection({
    slots,
    activeSlot: 0,
    target: c2,
    forceRefresh: false,
    nextNonce: 5,
    standbyFailed: false,
  });
  assert.equal(hitStandby.reusedStandby, true);
  assert.equal(hitStandby.unchanged, false);
  assert.equal(hitStandby.activeSlot, 1);
  assert.equal(hitStandby.slots[1].src, c2.playUrl);
  assert.equal(hitStandby.slots[0].clip, null);
  assert.equal(hitStandby.slots[0].src, '');

  // Hit current slot 0 when not forced -> unchanged
  const hitCurrent = resolveSlotSelection({
    slots,
    activeSlot: 0,
    target: c1,
    forceRefresh: false,
    nextNonce: 5,
    standbyFailed: false,
  });
  assert.equal(hitCurrent.reusedStandby, false);
  assert.equal(hitCurrent.unchanged, true);
  assert.equal(hitCurrent.activeSlot, 0);

  // standbyFailed prevents standby reuse and reloads into current slot while clearing standby
  const failedStandby = resolveSlotSelection({
    slots,
    activeSlot: 0,
    target: c2,
    forceRefresh: false,
    nextNonce: 5,
    standbyFailed: true,
  });
  assert.equal(failedStandby.reusedStandby, false);
  assert.equal(failedStandby.activeSlot, 0);
  assert.equal(failedStandby.slots[0].src, c2.playUrl);
  assert.equal(failedStandby.slots[1].src, '');

  // forceRefresh uses nonce and clears standby
  const forced = resolveSlotSelection({
    slots,
    activeSlot: 0,
    target: c2,
    forceRefresh: true,
    nextNonce: 7,
    standbyFailed: false,
  });
  assert.equal(forced.reusedStandby, false);
  assert.equal(forced.slots[0].src, `${c2.playUrl}&_r=7`);
  assert.equal(forced.slots[1].clip, null);

  // Cold miss loads c3 into current slot and clears standby
  const cold = resolveSlotSelection({
    slots,
    activeSlot: 0,
    target: c3,
    forceRefresh: false,
    nextNonce: 8,
    standbyFailed: false,
  });
  assert.equal(cold.reusedStandby, false);
  assert.equal(cold.slots[0].src, c3.playUrl);
  assert.equal(cold.slots[1].clip, null);

  // recordingActive target always gets cache-busted nonce
  const liveClip = clip('10-04-00', 60, { recordingActive: true });
  const liveSlots: [PlaybackSlot<typeof c1>, PlaybackSlot<typeof c1>] = [
    { clip: c1, src: c1.playUrl, nonce: 0 },
    { clip: liveClip, src: liveClip.playUrl, nonce: 0 },
  ];
  const livePick = resolveSlotSelection({
    slots: liveSlots,
    activeSlot: 0,
    target: liveClip,
    forceRefresh: false,
    nextNonce: 9,
    standbyFailed: false,
  });
  assert.equal(livePick.reusedStandby, false);
  assert.equal(livePick.slots[0].src, `${liveClip.playUrl}&_r=9`);
});

test('chronologicalRawClips, buildContinuousDayTimeline, and locateContinuousDayPosition map whole day continuously', () => {
  const newestFirst = [
    clip('14-05-00', 45),
    clip('10-01-00', 60),
    clip('10-00-00', 60),
    clip('09-00-00', 60, { bucket: 'saved' }),
  ];
  const ordered = chronologicalRawClips(newestFirst);
  assert.deepEqual(ordered.map(c => c.filename), ['10-00-00.mp4', '10-01-00.mp4', '14-05-00.mp4']);

  const tl = buildContinuousDayTimeline(ordered, 60);
  assert.equal(tl.totalSec, 165);
  assert.deepEqual(
    tl.entries.map(e => [e.index, e.startOffset, e.endOffset]),
    [
      [0, 0, 60],
      [1, 60, 120],
      [2, 120, 165],
    ],
  );

  assert.equal(locateContinuousDayPosition(tl, -5)?.entry.index, 0);
  assert.equal(locateContinuousDayPosition(tl, -5)?.clipOffset, 0);
  assert.equal(locateContinuousDayPosition(tl, 75)?.entry.index, 1);
  assert.equal(locateContinuousDayPosition(tl, 75)?.clipOffset, 15);
  assert.equal(locateContinuousDayPosition(tl, 120)?.entry.index, 2);
  assert.equal(locateContinuousDayPosition(tl, 120)?.clipOffset, 0);
  assert.equal(locateContinuousDayPosition(tl, 999)?.entry.index, 2);
  assert.equal(locateContinuousDayPosition(tl, 999)?.clipOffset, 44);
  assert.equal(locateContinuousDayPosition(buildContinuousDayTimeline([], 60), 0), null);
});

test('resolveEffectiveClipTime avoids 0-second snapback while loading or seeking', () => {
  assert.equal(resolveEffectiveClipTime({
    pendingSeekSec: 590,
    logicalClipSec: 590,
    videoCurrentTime: 0,
    videoReadyState: 0,
    videoSeeking: false,
  }), 590);
  assert.equal(resolveEffectiveClipTime({
    pendingSeekSec: null,
    logicalClipSec: 420,
    videoCurrentTime: 0,
    videoReadyState: 1,
    videoSeeking: false,
  }), 420);
  assert.equal(resolveEffectiveClipTime({
    pendingSeekSec: null,
    logicalClipSec: 420,
    videoCurrentTime: 12,
    videoReadyState: 4,
    videoSeeking: true,
  }), 420);
  assert.equal(resolveEffectiveClipTime({
    pendingSeekSec: null,
    logicalClipSec: 420,
    videoCurrentTime: 425.6,
    videoReadyState: 4,
    videoSeeking: false,
  }), 425.6);
});

test('isStandbySlotReady requires matching loadedSrc, domSrc, and readyState >= 2', () => {
  const url = '/media/camera/recording/cam/raw/2026-12-08/19-00-00.mp4';
  assert.equal(isStandbySlotReady({ expectedSrc: url, loadedSrc: url, domSrc: url, readyState: 4 }), true);
  assert.equal(isStandbySlotReady({ expectedSrc: url, loadedSrc: '', domSrc: url, readyState: 4 }), false);
  assert.equal(isStandbySlotReady({ expectedSrc: url, loadedSrc: '/other.mp4', domSrc: url, readyState: 4 }), false);
  assert.equal(isStandbySlotReady({ expectedSrc: url, loadedSrc: url, domSrc: null, readyState: 4 }), false);
  assert.equal(isStandbySlotReady({ expectedSrc: url, loadedSrc: url, domSrc: url, readyState: 1 }), false);
  assert.equal(isStandbySlotReady({ expectedSrc: '', loadedSrc: '', domSrc: '', readyState: 4 }), false);
});

test('formatClipClockRange formats start and end clock range cleanly', () => {
  assert.equal(formatClipClockRange(clip('18-50-01', 599), 60), '18:50:01 – 19:00:00');
  assert.equal(formatClipClockRange(clip('19-30-00', 177), 60), '19:30:00 – 19:32:57');
});

test('resolveAdjacentPlaybackClip steps chronologically for raw clips and by list order for saved clips', () => {
  const newestFirstRaw = [
    clip('14-05-00'),
    clip('10-01-00'),
    clip('10-00-00'),
  ];
  assert.equal(
    resolveAdjacentPlaybackClip({ items: newestFirstRaw, active: newestFirstRaw[2]!, bucket: 'raw', direction: -1 }),
    null,
  );
  assert.equal(
    resolveAdjacentPlaybackClip({ items: newestFirstRaw, active: newestFirstRaw[2]!, bucket: 'raw', direction: 1 })?.filename,
    '10-01-00.mp4',
  );
  assert.equal(
    resolveAdjacentPlaybackClip({ items: newestFirstRaw, active: newestFirstRaw[1]!, bucket: 'raw', direction: 1 })?.filename,
    '14-05-00.mp4',
  );
  assert.equal(
    resolveAdjacentPlaybackClip({ items: newestFirstRaw, active: newestFirstRaw[0]!, bucket: 'raw', direction: -1 })?.filename,
    '10-01-00.mp4',
  );
  assert.equal(
    resolveAdjacentPlaybackClip({ items: newestFirstRaw, active: newestFirstRaw[0]!, bucket: 'raw', direction: 1 }),
    null,
  );

  const savedItems = [
    clip('15-00-00', 60, { bucket: 'saved' }),
    clip('12-00-00', 60, { bucket: 'saved' }),
    clip('09-00-00', 60, { bucket: 'saved' }),
  ];
  assert.equal(
    resolveAdjacentPlaybackClip({ items: savedItems, active: savedItems[0]!, bucket: 'saved', direction: -1 }),
    null,
  );
  assert.equal(
    resolveAdjacentPlaybackClip({ items: savedItems, active: savedItems[0]!, bucket: 'saved', direction: 1 })?.filename,
    '12-00-00.mp4',
  );
  assert.equal(
    resolveAdjacentPlaybackClip({ items: savedItems, active: savedItems[1]!, bucket: 'saved', direction: -1 })?.filename,
    '15-00-00.mp4',
  );
  assert.equal(
    resolveAdjacentPlaybackClip({ items: savedItems, active: savedItems[2]!, bucket: 'saved', direction: 1 }),
    null,
  );
});
