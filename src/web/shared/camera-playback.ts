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
    return { activeSlot: standbySlot, slots, reusedStandby: true, unchanged: false };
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
