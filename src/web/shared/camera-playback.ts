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
