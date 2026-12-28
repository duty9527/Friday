interface Clip {
  bucket: 'raw' | 'saved';
  date: string;
  filename: string;
  durationSec?: number;
}

export function startSecond(clip: Clip) {
  const [h, m, s] = clip.filename.slice(0, 8).split('-').map(Number);
  return h! * 3600 + m! * 60 + s!;
}

// API order is newest first. Allow for keyframe alignment and filesystem timestamp jitter.
export function playbackPeriods<T extends Clip>(clips: T[], fallback: number) {
  const periods: { first: T; last: T; clips: T[]; start: number; end: number }[] = [];
  for (const clip of [...clips].reverse()) {
    const start = clip.bucket === 'raw' ? startSecond(clip) : 0;
    const end = start + (clip.durationSec ?? fallback);
    const previous = periods.at(-1);
    if (previous && clip.bucket === 'raw' && previous.last.bucket === 'raw' &&
        previous.last.date === clip.date && start <= previous.end + 5) {
      previous.last = clip;
      previous.clips.push(clip);
      previous.end = Math.max(previous.end, end);
    } else {
      periods.push({ first: clip, last: clip, clips: [clip], start, end });
    }
  }
  return periods.reverse();
}

export function locateRecording<T extends Clip>(clips: T[], second: number, fallback: number) {
  let next: T | undefined;
  for (const clip of clips) {
    const start = startSecond(clip);
    if (start > second) next = clip;
    else if (second < start + (clip.durationSec ?? fallback)) return { clip, offset: second - start };
    else break;
  }
  return next ? { clip: next, offset: 0 } : null;
}

export function playbackClock(second: number): string {
  const time = Math.min(86400, Math.max(0, Math.floor(second)));
  return [Math.floor(time / 3600), Math.floor(time / 60) % 60, time % 60]
    .map(part => String(part).padStart(2, '0')).join(':');
}

export function chronologicalRawClips<T extends Clip>(clips: readonly T[]): T[] {
  return clips
    .filter(clip => clip.bucket === 'raw')
    .sort((a, b) =>
      a.date.localeCompare(b.date)
      || (startSecond(a) - startSecond(b))
      || a.filename.localeCompare(b.filename),
    );
}

export interface ContinuousDayEntry<T extends Clip = Clip> {
  clip: T;
  index: number;
  startOffset: number;
  durationSec: number;
  endOffset: number;
}

export interface ContinuousDayTimeline<T extends Clip = Clip> {
  totalSec: number;
  entries: ContinuousDayEntry<T>[];
}

export function buildContinuousDayTimeline<T extends Clip>(
  chronological: readonly T[],
  fallbackSec: number,
): ContinuousDayTimeline<T> {
  const entries: ContinuousDayEntry<T>[] = [];
  let cursor = 0;
  const fallback = Math.max(1, Math.round(fallbackSec || 60));
  for (let i = 0; i < chronological.length; i += 1) {
    const clip = chronological[i]!;
    const durationSec = Math.max(1, Math.round(clip.durationSec ?? fallback));
    entries.push({
      clip,
      index: i,
      startOffset: cursor,
      durationSec,
      endOffset: cursor + durationSec,
    });
    cursor += durationSec;
  }
  return { totalSec: cursor, entries };
}

export function locateContinuousDayPosition<T extends Clip>(
  timeline: ContinuousDayTimeline<T>,
  continuousSec: number,
): { entry: ContinuousDayEntry<T>; clipOffset: number } | null {
  if (!timeline.entries.length || timeline.totalSec <= 0) return null;
  const clamped = Math.max(0, Math.min(timeline.totalSec - 1, Math.floor(continuousSec)));
  let lo = 0;
  let hi = timeline.entries.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const entry = timeline.entries[mid]!;
    if (clamped < entry.startOffset) hi = mid - 1;
    else if (clamped >= entry.endOffset) lo = mid + 1;
    else return { entry, clipOffset: clamped - entry.startOffset };
  }
  const last = timeline.entries.at(-1)!;
  return { entry: last, clipOffset: Math.max(0, last.durationSec - 1) };
}

export interface PlaybackSlot<T extends Clip = Clip> {
  clip: T | null;
  src: string;
  nonce: number;
}

export function clipKey(clip: Pick<Clip, 'bucket' | 'date' | 'filename'> & { relPath?: string }): string {
  return `${clip.bucket}:${clip.relPath ?? `${clip.date}/${clip.filename}`}`;
}

export function buildRecordingSrc(playUrl: string, nonce: number): string {
  if (nonce <= 0) return playUrl;
  const sep = playUrl.includes('?') ? '&' : '?';
  return `${playUrl}${sep}_r=${nonce}`;
}

export function shouldPreloadNextClip<T extends Clip & { recordingActive?: boolean; playUrl?: string }>(
  active: T | null,
  next: T | undefined,
  activeReady: boolean,
): boolean {
  return Boolean(
    active &&
    activeReady &&
    next &&
    active.bucket === 'raw' &&
    next.bucket === 'raw' &&
    !next.recordingActive &&
    next.playUrl,
  );
}

export function resolveSlotSelection<T extends Clip & { relPath: string; playUrl: string; recordingActive?: boolean }>(params: {
  slots: [PlaybackSlot<T>, PlaybackSlot<T>];
  activeSlot: 0 | 1;
  target: T;
  forceRefresh: boolean;
  nextNonce: number;
  standbyFailed: boolean;
}): {
  activeSlot: 0 | 1;
  slots: [PlaybackSlot<T>, PlaybackSlot<T>];
  reusedStandby: boolean;
  unchanged: boolean;
} {
  const { slots, activeSlot, target, forceRefresh, nextNonce, standbyFailed } = params;
  const standbySlot = (1 - activeSlot) as 0 | 1;
  const targetKey = clipKey(target);

  const standby = slots[standbySlot];
  if (
    !forceRefresh &&
    !target.recordingActive &&
    !standbyFailed &&
    standby.clip &&
    clipKey(standby.clip) === targetKey &&
    standby.src
  ) {
    const nextSlots: [PlaybackSlot<T>, PlaybackSlot<T>] = [
      { ...slots[0] },
      { ...slots[1] },
    ];
    nextSlots[activeSlot] = { clip: null, src: '', nonce: 0 };
    return { activeSlot: standbySlot, slots: nextSlots, reusedStandby: true, unchanged: false };
  }

  const current = slots[activeSlot];
  if (
    !forceRefresh &&
    !target.recordingActive &&
    current.clip &&
    clipKey(current.clip) === targetKey &&
    current.src
  ) {
    return { activeSlot, slots, reusedStandby: false, unchanged: true };
  }

  const useNonce = forceRefresh || Boolean(target.recordingActive) ? nextNonce : 0;
  const nextSlots: [PlaybackSlot<T>, PlaybackSlot<T>] = [
    { ...slots[0] },
    { ...slots[1] },
  ];
  nextSlots[activeSlot] = {
    clip: target,
    src: buildRecordingSrc(target.playUrl, useNonce),
    nonce: useNonce,
  };
  nextSlots[standbySlot] = { clip: null, src: '', nonce: 0 };
  return { activeSlot, slots: nextSlots, reusedStandby: false, unchanged: false };
}

export function resolveEffectiveClipTime(params: {
  pendingSeekSec: number | null;
  logicalClipSec: number;
  videoCurrentTime: number;
  videoReadyState: number;
  videoSeeking: boolean;
}): number {
  const { pendingSeekSec, logicalClipSec, videoCurrentTime, videoReadyState, videoSeeking } = params;
  if (
    pendingSeekSec !== null ||
    videoReadyState < 2 ||
    videoSeeking ||
    !Number.isFinite(videoCurrentTime)
  ) {
    return Math.max(0, pendingSeekSec ?? logicalClipSec);
  }
  return Math.max(0, videoCurrentTime);
}

export function isStandbySlotReady(params: {
  expectedSrc: string;
  loadedSrc: string;
  domSrc: string | null;
  readyState: number;
}): boolean {
  const { expectedSrc, loadedSrc, domSrc, readyState } = params;
  return Boolean(expectedSrc && loadedSrc === expectedSrc && domSrc === expectedSrc && readyState >= 2);
}

export function formatClipClockRange(clip: Clip, fallbackSec: number): string {
  const start = startSecond(clip);
  const dur = Math.max(1, Math.round(clip.durationSec ?? fallbackSec));
  return `${playbackClock(start)} – ${playbackClock(start + dur)}`;
}

export function resolveAdjacentPlaybackClip<T extends Clip & { relPath: string }>(params: {
  items: readonly T[];
  active: Pick<T, 'relPath'> | null;
  bucket: 'raw' | 'saved';
  direction: -1 | 1;
}): T | null {
  const { items, active, bucket, direction } = params;
  if (!active || items.length === 0) return null;
  if (bucket === 'raw') {
    const ordered = chronologicalRawClips(items);
    const idx = ordered.findIndex(item => item.relPath === active.relPath);
    if (idx < 0) return null;
    return ordered[idx + direction] ?? null;
  }
  const idx = items.findIndex(item => item.relPath === active.relPath);
  if (idx < 0) return null;
  return items[idx + direction] ?? null;
}
