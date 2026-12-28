import { SelectField, SelectItem } from '@/components/ui/select-field';
import {
  buildContinuousDayTimeline,
  buildRecordingSrc,
  chronologicalRawClips,
  clipKey,
  formatClipClockRange,
  isStandbySlotReady,
  locateContinuousDayPosition,
  playbackClock,
  type PlaybackSlot,
  resolveEffectiveClipTime,
  resolveSlotSelection,
  shouldPreloadNextClip,
  startSecond,
} from '@friday/web/shared/camera-playback.js';
import {
  AlertCircleIcon,
  BookmarkCheckIcon,
  BookmarkIcon,
  CalendarDaysIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  Maximize2Icon,
  Minimize2Icon,
  PauseIcon,
  PlayIcon,
  RotateCcwIcon,
  ScanEyeIcon,
  SkipBackIcon,
  SkipForwardIcon,
  Trash2Icon,
  Volume2Icon,
  VolumeXIcon,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogHeader, DialogPopup, DialogTitle } from '@/components/ui/dialog';
import { Spinner } from '@/components/ui/spinner';

export interface InspectRecordingItem {
  cameraId: string;
  bucket: 'raw' | 'saved';
  relPath: string;
  date: string;
  filename: string;
  sizeBytes: number;
  mtimeMs: number;
  recordingActive: boolean;
  durationSec?: number;
  personLabel?: 'person' | 'empty' | 'unknown';
  personScore?: number | null;
  marked?: boolean;
  markedAt?: number | null;
  playUrl: string;
  downloadUrl: string;
}

interface CameraInspectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  cameraName: string;
  date: string;
  dates: string[];
  items: InspectRecordingItem[];
  segmentSeconds: number;
  loading: boolean;
  busyMark: boolean;
  busyPrune?: boolean;
  onChangeDate: (date: string) => void;
  onToggleMark: (item: InspectRecordingItem) => Promise<boolean | null>;
  onRequestPruneUnmarkedDay?: () => void;
}

function emptySlot(): PlaybackSlot<InspectRecordingItem> {
  return { clip: null, src: '', nonce: 0 };
}

function formatDateLabel(dateStr: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) return dateStr;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const weekday = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getDay()] ?? '';
  return `${m[1]}-${m[2]}-${m[3]} ${weekday}`;
}

function formatDurationLabel(totalSec: number): string {
  const sec = Math.max(0, Math.round(totalSec));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (h > 0) return `${h} 小时 ${m} 分钟`;
  return `${Math.max(1, m)} 分钟`;
}

export function CameraInspectDialog({
  open,
  onOpenChange,
  cameraName,
  date,
  dates,
  items,
  segmentSeconds,
  loading,
  busyMark,
  busyPrune = false,
  onChangeDate,
  onToggleMark,
  onRequestPruneUnmarkedDay,
}: CameraInspectDialogProps) {
  const chronological = useMemo(() => chronologicalRawClips(items), [items]);
  const timeline = useMemo(
    () => buildContinuousDayTimeline(chronological, segmentSeconds),
    [chronological, segmentSeconds],
  );
  const markedEntries = useMemo(
    () => timeline.entries.filter(entry => entry.clip.marked),
    [timeline],
  );
  const cleanableCount = useMemo(
    () => chronological.filter(c => !c.marked && !c.recordingActive).length,
    [chronological],
  );

  const openRef = useRef(open);
  openRef.current = open;
  const stageRef = useRef<HTMLDivElement>(null);
  const slotVideoRefs = useRef<[HTMLVideoElement | null, HTMLVideoElement | null]>([null, null]);
  const activeSlotRef = useRef<0 | 1>(0);
  const [activeSlot, setActiveSlot] = useState<0 | 1>(0);
  const [videoSlots, setVideoSlots] = useState<[PlaybackSlot<InspectRecordingItem>, PlaybackSlot<InspectRecordingItem>]>([
    emptySlot(),
    emptySlot(),
  ]);
  const videoSlotsRef = useRef(videoSlots);
  const standbyFailedRef = useRef(false);
  const nonceRef = useRef(1);
  const seekOffsetRef = useRef(0);
  const logicalClipTimeRef = useRef(0);
  const pendingSeekRef = useRef<number | null>(null);
  const previewRef = useRef<number | null>(null);
  const slotLoadedSrcRef = useRef<[string, string]>(['', '']);
  const playOnReadyRef = useRef(true);
  const initializedKeyRef = useRef('');
  const hudTimerRef = useRef<number | undefined>(undefined);
  const hideControlsTimerRef = useRef<number | undefined>(undefined);

  const [activeRelPath, setActiveRelPath] = useState('');
  const activeRelPathRef = useRef('');
  const chronologicalRef = useRef(chronological);
  chronologicalRef.current = chronological;
  const [clipElapsed, setClipElapsed] = useState(0);
  const [previewContinuous, setPreviewContinuous] = useState<number | null>(null);
  const [recStatus, setRecStatus] = useState<'loading' | 'playing' | 'error'>('loading');
  const [paused, setPaused] = useState(true);
  const [muted, setMuted] = useState(false);
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const [playbackRate, setPlaybackRate] = useState<1 | 2 | 4 | 8>(1);
  const [dayCompleted, setDayCompleted] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [fitFrame, setFitFrame] = useState(false);
  const [showControls, setShowControls] = useState(true);
  const [markHud, setMarkHud] = useState<{ text: string; marked: boolean } | null>(null);

  const activeIndex = activeRelPath
    ? chronological.findIndex(c => c.relPath === activeRelPath)
    : -1;
  const activeEntry = activeIndex >= 0 ? timeline.entries[activeIndex] ?? null : null;
  const activeClip = activeEntry?.clip ?? null;
  const nextClip = activeIndex >= 0 && activeIndex + 1 < chronological.length
    ? chronological[activeIndex + 1]
    : undefined;

  const dateIndex = dates.indexOf(date);
  const olderDate = dateIndex >= 0 ? dates[dateIndex + 1] : undefined;
  const newerDate = dateIndex > 0 ? dates[dateIndex - 1] : undefined;

  const releaseVideoElement = useCallback((slot: 0 | 1) => {
    slotLoadedSrcRef.current[slot] = '';
    const el = slotVideoRefs.current[slot];
    if (!el) return;
    el.pause();
    el.muted = true;
    if (el.hasAttribute('src')) {
      el.removeAttribute('src');
      el.load();
    }
  }, []);

  const attemptPlay = useCallback((video: HTMLVideoElement, slot: 0 | 1) => {
    if (!openRef.current) {
      video.pause();
      video.muted = true;
      setPaused(true);
      return Promise.resolve();
    }
    const source = video.currentSrc;
    video.muted = slot === activeSlotRef.current ? mutedRef.current : true;
    return video.play().catch(async error => {
      if (!openRef.current || slot !== activeSlotRef.current || video !== slotVideoRefs.current[slot] || video.currentSrc !== source || error.name === 'AbortError') return;
      if (error.name === 'NotAllowedError' && !video.muted) {
        video.muted = true;
        mutedRef.current = true;
        setMuted(true);
        try {
          if (!openRef.current) return;
          await video.play();
          return;
        } catch { /* Show manual play control if muted playback is also blocked. */ }
      }
      if (openRef.current && slot === activeSlotRef.current && video === slotVideoRefs.current[slot] && video.currentSrc === source) {
        setPaused(video.paused);
      }
    });
  }, []);

  const revealControls = useCallback(() => {
    setShowControls(true);
    window.clearTimeout(hideControlsTimerRef.current);
    if (fullscreen) {
      hideControlsTimerRef.current = window.setTimeout(() => setShowControls(false), 2500);
    }
  }, [fullscreen]);

  useEffect(() => {
    const syncFullscreen = () => {
      const isFs = Boolean(stageRef.current && document.fullscreenElement === stageRef.current);
      setFullscreen(isFs);
      setShowControls(true);
      window.clearTimeout(hideControlsTimerRef.current);
      if (isFs) {
        hideControlsTimerRef.current = window.setTimeout(() => setShowControls(false), 2500);
      }
    };
    document.addEventListener('fullscreenchange', syncFullscreen);
    return () => {
      document.removeEventListener('fullscreenchange', syncFullscreen);
      window.clearTimeout(hideControlsTimerRef.current);
      window.clearTimeout(hudTimerRef.current);
    };
  }, []);

  useEffect(() => {
    const el = slotVideoRefs.current[activeSlot];
    if (el) el.playbackRate = playbackRate;
  }, [playbackRate, activeSlot, videoSlots]);

  useEffect(() => {
    for (const slot of [0, 1] as const) {
      const el = slotVideoRefs.current[slot];
      if (el) el.muted = slot === activeSlot ? muted : true;
    }
  }, [muted, activeSlot, videoSlots]);

  const selectIndex = useCallback((index: number, offset = 0, stayPaused = false, forceRefresh = false) => {
    const target = chronological[index];
    if (!target) return;

    const clampedOffset = Math.max(0, offset);
    setDayCompleted(false);
    activeRelPathRef.current = target.relPath;
    setActiveRelPath(target.relPath);
    previewRef.current = null;
    setPreviewContinuous(null);
    logicalClipTimeRef.current = clampedOffset;
    pendingSeekRef.current = clampedOffset > 0 ? clampedOffset : null;
    setClipElapsed(Math.floor(clampedOffset));

    const prevSlot = activeSlotRef.current;
    const res = resolveSlotSelection({
      slots: videoSlotsRef.current,
      activeSlot: prevSlot,
      target,
      forceRefresh,
      nextNonce: ++nonceRef.current,
      standbyFailed: standbyFailedRef.current,
    });

    if (res.reusedStandby) {
      const nextSlot = res.activeSlot;
      const nextVideo = slotVideoRefs.current[nextSlot];
      const expectedSrc = res.slots[nextSlot].src;
      const standbyReady = Boolean(
        nextVideo &&
        isStandbySlotReady({
          expectedSrc,
          loadedSrc: slotLoadedSrcRef.current[nextSlot],
          domSrc: nextVideo.getAttribute('src'),
          readyState: nextVideo.readyState,
        }),
      );
      // Flip activeSlotRef and release the previous slot immediately so stale frames/events cannot leak
      activeSlotRef.current = nextSlot;
      setActiveSlot(nextSlot);
      releaseVideoElement(prevSlot);
      videoSlotsRef.current = res.slots;
      setVideoSlots(res.slots);
      standbyFailedRef.current = false;

      if (nextVideo) {
        nextVideo.muted = muted;
        nextVideo.playbackRate = playbackRate;
        if (nextVideo.readyState >= 1) {
          const maxSafe = Number.isFinite(nextVideo.duration) && nextVideo.duration > 0.5
            ? Math.max(0, nextVideo.duration - 0.5)
            : clampedOffset;
          const targetSec = Math.min(clampedOffset, maxSafe);
          logicalClipTimeRef.current = targetSec;
          if (Math.abs(nextVideo.currentTime - targetSec) > 0.05) {
            pendingSeekRef.current = targetSec;
            nextVideo.currentTime = targetSec;
          } else {
            pendingSeekRef.current = null;
          }
          seekOffsetRef.current = 0;
        } else {
          seekOffsetRef.current = clampedOffset;
        }
      } else {
        seekOffsetRef.current = clampedOffset;
      }

      if (stayPaused) {
        playOnReadyRef.current = false;
        nextVideo?.pause();
        setPaused(true);
        setRecStatus(standbyReady ? 'playing' : 'loading');
      } else if (standbyReady && nextVideo) {
        playOnReadyRef.current = false;
        setRecStatus('playing');
        setPaused(false);
        void attemptPlay(nextVideo, nextSlot);
      } else {
        playOnReadyRef.current = true;
        setRecStatus('loading');
        setPaused(true);
      }
      return;
    }

    if (res.unchanged) {
      const video = slotVideoRefs.current[prevSlot];
      if (video && video.readyState >= 1) {
        const maxSafe = Number.isFinite(video.duration) && video.duration > 0.5
          ? Math.max(0, video.duration - 0.5)
          : clampedOffset;
        const targetSec = Math.min(clampedOffset, maxSafe);
        logicalClipTimeRef.current = targetSec;
        seekOffsetRef.current = 0;
        if (Math.abs(video.currentTime - targetSec) > 0.05) {
          pendingSeekRef.current = targetSec;
          video.currentTime = targetSec;
        } else {
          pendingSeekRef.current = null;
        }
      } else {
        seekOffsetRef.current = clampedOffset;
      }
      if (stayPaused) {
        playOnReadyRef.current = false;
        video?.pause();
        setPaused(true);
      } else if (video && video.readyState >= 2) {
        playOnReadyRef.current = false;
        setRecStatus('playing');
        setPaused(false);
        void attemptPlay(video, prevSlot);
      } else {
        playOnReadyRef.current = true;
        setRecStatus('loading');
      }
      return;
    }

    const standbySlot = (1 - prevSlot) as 0 | 1;
    releaseVideoElement(prevSlot);
    releaseVideoElement(standbySlot);
    videoSlotsRef.current = res.slots;
    setVideoSlots(res.slots);
    standbyFailedRef.current = false;
    playOnReadyRef.current = !stayPaused;
    seekOffsetRef.current = clampedOffset;
    setRecStatus('loading');
  }, [attemptPlay, chronological, muted, playbackRate, releaseVideoElement]);

  // Reset or start from beginning when opened or date changes
  useEffect(() => {
    if (!open) {
      initializedKeyRef.current = '';
      releaseVideoElement(0);
      releaseVideoElement(1);
      const cleared: [PlaybackSlot<InspectRecordingItem>, PlaybackSlot<InspectRecordingItem>] = [emptySlot(), emptySlot()];
      videoSlotsRef.current = cleared;
      setVideoSlots(cleared);
      standbyFailedRef.current = false;
      activeRelPathRef.current = '';
      setActiveRelPath('');
      logicalClipTimeRef.current = 0;
      pendingSeekRef.current = null;
      previewRef.current = null;
      setClipElapsed(0);
      setPreviewContinuous(null);
      setDayCompleted(false);
      setMarkHud(null);
      if (document.fullscreenElement && stageRef.current === document.fullscreenElement) {
        void document.exitFullscreen().catch(() => undefined);
      }
      return;
    }
    if (loading) return;
    if (chronological.length === 0) {
      initializedKeyRef.current = date;
      releaseVideoElement(0);
      releaseVideoElement(1);
      const cleared: [PlaybackSlot<InspectRecordingItem>, PlaybackSlot<InspectRecordingItem>] = [emptySlot(), emptySlot()];
      videoSlotsRef.current = cleared;
      setVideoSlots(cleared);
      activeRelPathRef.current = '';
      setActiveRelPath('');
      return;
    }
    if (date && chronological[0]!.date !== date) return;
    if (initializedKeyRef.current !== date || activeIndex < 0) {
      initializedKeyRef.current = date;
      selectIndex(0, 0, false);
    }
  }, [open, loading, date, chronological, activeIndex, releaseVideoElement, selectIndex]);

  // Background preload next chronological clip into standby video slot
  useEffect(() => {
    if (!open) return;
    const standby = (1 - activeSlot) as 0 | 1;
    const clearStandbySlot = () => {
      const sb = videoSlotsRef.current[standby];
      if (!sb.clip && !sb.src) return;
      releaseVideoElement(standby);
      const nextSlots: [PlaybackSlot<InspectRecordingItem>, PlaybackSlot<InspectRecordingItem>] = [
        { ...videoSlotsRef.current[0] },
        { ...videoSlotsRef.current[1] },
      ];
      nextSlots[standby] = emptySlot();
      videoSlotsRef.current = nextSlots;
      setVideoSlots(nextSlots);
    };

    if (nextClip && shouldPreloadNextClip(activeClip, nextClip, recStatus === 'playing')) {
      const sb = videoSlotsRef.current[standby];
      if (sb.clip && clipKey(sb.clip) === clipKey(nextClip) && sb.src) return;
      releaseVideoElement(standby);
      standbyFailedRef.current = false;
      const nextSlots: [PlaybackSlot<InspectRecordingItem>, PlaybackSlot<InspectRecordingItem>] = [
        { ...videoSlotsRef.current[0] },
        { ...videoSlotsRef.current[1] },
      ];
      nextSlots[standby] = {
        clip: nextClip,
        src: buildRecordingSrc(nextClip.playUrl, 0),
        nonce: 0,
      };
      videoSlotsRef.current = nextSlots;
      setVideoSlots(nextSlots);
    } else if (recStatus === 'playing' || !activeClip || !nextClip || nextClip.recordingActive) {
      clearStandbySlot();
    }
  }, [open, activeSlot, recStatus, activeClip, nextClip, releaseVideoElement]);

  const togglePlayback = useCallback(() => {
    if (dayCompleted) {
      selectIndex(0, 0, false);
      return;
    }
    const video = slotVideoRefs.current[activeSlotRef.current];
    if (!video) return;
    playOnReadyRef.current = false;
    if (video.paused) void attemptPlay(video, activeSlotRef.current);
    else video.pause();
  }, [attemptPlay, dayCompleted, selectIndex]);

  const seekContinuous = useCallback((continuousSec: number) => {
    previewRef.current = null;
    setPreviewContinuous(null);
    const hit = locateContinuousDayPosition(timeline, continuousSec);
    if (!hit) return;
    const video = slotVideoRefs.current[activeSlotRef.current];
    const stayPaused = Boolean(video?.paused && !video.ended && !dayCompleted);
    selectIndex(hit.entry.index, hit.clipOffset, stayPaused);
  }, [dayCompleted, selectIndex, timeline]);

  const seekContinuousBy = useCallback((deltaSec: number) => {
    const curRel = videoSlotsRef.current[activeSlotRef.current].clip?.relPath || activeRelPathRef.current;
    const entry = timeline.entries.find(e => e.clip.relPath === curRel);
    if (!entry) return;
    const video = slotVideoRefs.current[activeSlotRef.current];
    const currentInClip = resolveEffectiveClipTime({
      pendingSeekSec: pendingSeekRef.current,
      logicalClipSec: logicalClipTimeRef.current,
      videoCurrentTime: video?.currentTime ?? 0,
      videoReadyState: video?.readyState ?? 0,
      videoSeeking: Boolean(video?.seeking),
    });
    const target = Math.max(0, Math.min(Math.max(0, timeline.totalSec - 1), entry.startOffset + currentInClip + deltaSec));
    seekContinuous(target);
  }, [seekContinuous, timeline]);

  const resolveCurrentClip = useCallback((): InspectRecordingItem | null => {
    const rel = videoSlotsRef.current[activeSlotRef.current].clip?.relPath || activeRelPathRef.current;
    if (!rel) return null;
    return chronologicalRef.current.find(c => c.relPath === rel) ?? videoSlotsRef.current[activeSlotRef.current].clip ?? null;
  }, []);

  const triggerToggleMark = useCallback(async (clip: InspectRecordingItem) => {
    const result = await onToggleMark(clip);
    if (result === null) return;
    const range = formatClipClockRange(clip, segmentSeconds);
    setMarkHud({
      marked: result,
      text: result ? `已标记保护（禁止删除）· ${range}` : `已取消保护标记 · ${range}`,
    });
    window.clearTimeout(hudTimerRef.current);
    hudTimerRef.current = window.setTimeout(() => setMarkHud(null), 1800);
  }, [onToggleMark, segmentSeconds]);

  const toggleFullscreen = useCallback(() => {
    if (!document.fullscreenEnabled) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
    } else {
      void stageRef.current?.requestFullscreen().catch(() => undefined);
    }
  }, []);

  const triggerPruneDay = useCallback(() => {
    if (!onRequestPruneUnmarkedDay) return;
    if (document.fullscreenElement && document.fullscreenElement === stageRef.current) {
      void document.exitFullscreen().catch(() => undefined);
    }
    onRequestPruneUnmarkedDay();
  }, [onRequestPruneUnmarkedDay]);

  const jumpMarked = useCallback((direction: -1 | 1) => {
    if (!markedEntries.length) return;
    if (direction > 0) {
      const next = markedEntries.find(e => e.index > activeIndex) ?? markedEntries[0]!;
      selectIndex(next.index, 0, false);
    } else {
      const prev = [...markedEntries].reverse().find(e => e.index < activeIndex) ?? markedEntries.at(-1)!;
      selectIndex(prev.index, 0, false);
    }
  }, [activeIndex, markedEntries, selectIndex]);

  // Global keyboard shortcuts while inspect dialog is open
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
        return;
      }
      if (document.querySelector('[role="alertdialog"]')) return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable || target.closest('input:not([type="range"]), textarea, select, [role="combobox"], [role="alertdialog"]'))
      ) {
        return;
      }
      const lower = event.key.toLowerCase();
      if (lower === 'b' && !event.repeat) {
        const currentClip = resolveCurrentClip();
        if (!currentClip) return;
        event.preventDefault();
        event.stopPropagation();
        revealControls();
        void triggerToggleMark(currentClip);
        return;
      }
      if (lower === 'f' && !event.repeat && document.fullscreenEnabled) {
        event.preventDefault();
        event.stopPropagation();
        toggleFullscreen();
        return;
      }
      if ((event.code === 'Space' || event.key === ' ') && !event.repeat) {
        if (target instanceof HTMLElement && target.closest('button, a, [role="button"]')) return;
        event.preventDefault();
        event.stopPropagation();
        revealControls();
        togglePlayback();
        return;
      }
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        event.stopPropagation();
        revealControls();
        seekContinuousBy(event.key === 'ArrowLeft' ? -10 : 10);
        return;
      }
      if (event.key === '[' || event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        revealControls();
        if (activeIndex > 0) selectIndex(activeIndex - 1, 0, false);
        return;
      }
      if (event.key === ']' || event.key === 'ArrowDown') {
        event.preventDefault();
        event.stopPropagation();
        revealControls();
        if (activeIndex >= 0 && activeIndex + 1 < chronological.length) {
          selectIndex(activeIndex + 1, 0, false);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [
    open,
    activeIndex,
    chronological.length,
    resolveCurrentClip,
    revealControls,
    seekContinuousBy,
    selectIndex,
    toggleFullscreen,
    togglePlayback,
    triggerToggleMark,
  ]);

  const currentContinuous = activeEntry
    ? Math.min(Math.max(0, timeline.totalSec - 1), activeEntry.startOffset + clipElapsed)
    : 0;
  const sliderPos = previewContinuous ?? currentContinuous;
  const previewHit = useMemo(
    () => (previewContinuous !== null ? locateContinuousDayPosition(timeline, previewContinuous) : null),
    [previewContinuous, timeline],
  );
  const currentWallClock = previewHit
    ? playbackClock(startSecond(previewHit.entry.clip) + previewHit.clipOffset)
    : activeClip
      ? playbackClock(startSecond(activeClip) + clipElapsed)
      : '--:--:--';

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup
        className="h-[min(92dvh,900px)] max-w-[96vw] gap-0 overflow-hidden p-0 sm:max-w-6xl"
        closeProps={{ 'aria-label': '关闭整日录像检查' }}
      >
        <DialogHeader className="shrink-0 flex-row flex-wrap items-center justify-between gap-2 border-b px-4 py-2.5 pe-12">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <DialogTitle className="flex items-center gap-2 text-sm font-semibold">
              <ScanEyeIcon className="size-4 shrink-0 text-primary" />
              <span>整日录像检查 · {cameraName}</span>
            </DialogTitle>
            {dates.length > 0 && (
              <div className="flex items-center gap-1">
                <Button
                  type="button"
                  size="icon-xs"
                  variant="outline"
                  aria-label="前一天录像"
                  disabled={!olderDate || loading}
                  onClick={() => olderDate && onChangeDate(olderDate)}
                >
                  <ChevronLeftIcon className="size-3.5" />
                </Button>
                <SelectField
                  aria-label="选择检查日期"
                  icon={<CalendarDaysIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />}
                  className="h-7 min-w-40 text-xs tabular-nums"
                  value={date}
                  onValueChange={val => val && val !== date && onChangeDate(val)}
                >
                  {dates.map(d => (
                    <SelectItem key={d} value={d} className="cursor-pointer text-xs tabular-nums">
                      {formatDateLabel(d)}
                    </SelectItem>
                  ))}
                </SelectField>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="outline"
                  aria-label="后一天录像"
                  disabled={!newerDate || loading}
                  onClick={() => newerDate && onChangeDate(newerDate)}
                >
                  <ChevronRightIcon className="size-3.5" />
                </Button>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <Badge variant="outline" className="text-[11px] tabular-nums">
              共 {chronological.length} 段 · {formatDurationLabel(timeline.totalSec)}
            </Badge>
            <Badge
              variant={markedEntries.length > 0 ? 'default' : 'secondary'}
              className={markedEntries.length > 0 ? 'bg-amber-600 text-[11px] text-white tabular-nums' : 'text-[11px] tabular-nums'}
            >
              已标记保护 {markedEntries.length} 段
            </Badge>
            {markedEntries.length > 0 && (
              <div className="flex items-center gap-1">
                <Button type="button" size="xs" variant="outline" onClick={() => jumpMarked(-1)}>
                  上一个标记
                </Button>
                <Button type="button" size="xs" variant="outline" onClick={() => jumpMarked(1)}>
                  下一个标记
                </Button>
              </div>
            )}
            {onRequestPruneUnmarkedDay && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={loading || busyPrune || cleanableCount === 0}
                className="text-muted-foreground hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive"
                onClick={triggerPruneDay}
              >
                <Trash2Icon className="size-3.5" />
                <span>{busyPrune ? '清理中…' : `清理当天未标记 (${cleanableCount})`}</span>
              </Button>
            )}
          </div>
        </DialogHeader>

        <div
          ref={stageRef}
          onPointerMove={fullscreen ? revealControls : undefined}
          onPointerDown={fullscreen ? revealControls : undefined}
          className={fullscreen
            ? `relative flex h-full w-full flex-col overflow-hidden bg-black ${showControls ? '' : 'cursor-none'}`
            : 'flex min-h-0 flex-1 flex-col overflow-hidden bg-black'}
        >
          {/* Fullscreen floating status header */}
          {fullscreen && activeClip && (
            <div
              className={`absolute inset-x-0 top-0 z-20 flex flex-wrap items-center justify-between gap-2 bg-gradient-to-b from-black/80 via-black/45 to-transparent px-4 py-3 text-xs text-white transition-opacity ${
                showControls || markHud ? 'opacity-100' : 'pointer-events-none opacity-0'
              }`}
            >
              <div className="flex flex-wrap items-center gap-2 tabular-nums">
                <span className="font-semibold">{formatDateLabel(date)}</span>
                <span className="rounded bg-white/15 px-1.5 py-0.5 font-mono">{currentWallClock}</span>
                <span className="text-white/75">
                  第 {activeIndex + 1}/{chronological.length} 段
                </span>
                {activeClip.marked && (
                  <Badge className="bg-amber-500 text-[10px] text-black">已标记保护</Badge>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                <span className="hidden text-white/70 sm:inline">B 标记 · 空格播放 · ←/→ 快退快进 · F 退出全屏</span>
                <Button type="button" size="xs" variant="secondary" onClick={toggleFullscreen}>
                  <Minimize2Icon className="size-3.5" />
                  <span>退出全屏</span>
                </Button>
              </div>
            </div>
          )}

          {/* Main double-buffered video stage */}
          <div className="relative min-h-0 flex-1 overflow-hidden bg-black">
            {loading && chronological.length === 0 ? (
              <div className="flex h-full items-center justify-center gap-2 text-xs text-white/80">
                <Spinner className="size-4" />
                <span>正在载入当天全部录像片段…</span>
              </div>
            ) : chronological.length === 0 ? (
              <div className="flex h-full items-center justify-center text-xs text-white/70">
                {date ? `${date} 暂无原始录像` : '暂无录像'}
              </div>
            ) : (
              <>
                {([0, 1] as const).map(slot => {
                  const isActive = slot === activeSlot;
                  const slotSrc = videoSlots[slot].src;
                  return (
                    <video
                      key={slot}
                      ref={el => {
                        slotVideoRefs.current[slot] = el;
                      }}
                      src={slotSrc || undefined}
                      muted={isActive ? muted : true}
                      preload="auto"
                      playsInline
                      aria-hidden={!isActive}
                      tabIndex={isActive ? undefined : -1}
                      onPlay={e => {
                        if (!openRef.current) {
                          e.currentTarget.pause();
                          e.currentTarget.muted = true;
                          setPaused(true);
                          return;
                        }
                        if (slot !== activeSlotRef.current) return;
                        setPaused(false);
                      }}
                      onPause={() => {
                        if (slot !== activeSlotRef.current) return;
                        setPaused(true);
                      }}
                      onTimeUpdate={e => {
                        if (slot !== activeSlotRef.current) return;
                        const v = e.currentTarget;
                        if (v.seeking || pendingSeekRef.current !== null || v.readyState < 2) return;
                        logicalClipTimeRef.current = v.currentTime;
                        setClipElapsed(Math.floor(v.currentTime));
                      }}
                      onLoadStart={() => {
                        slotLoadedSrcRef.current[slot] = '';
                        if (slot !== activeSlotRef.current) return;
                        setRecStatus('loading');
                        setClipElapsed(Math.floor(seekOffsetRef.current));
                        setPaused(true);
                      }}
                      onLoadedMetadata={e => {
                        if (slot !== activeSlotRef.current) return;
                        const video = e.currentTarget;
                        video.muted = mutedRef.current;
                        video.playbackRate = playbackRate;
                        const maxSafe = Number.isFinite(video.duration) && video.duration > 0.5
                          ? Math.max(0, video.duration - 0.5)
                          : seekOffsetRef.current;
                        const targetSec = Math.min(seekOffsetRef.current, maxSafe);
                        seekOffsetRef.current = 0;
                        if (targetSec > 0) {
                          pendingSeekRef.current = targetSec;
                          logicalClipTimeRef.current = targetSec;
                          video.currentTime = targetSec;
                        }
                      }}
                      onLoadedData={event => {
                        const video = event.currentTarget;
                        const expectedSrc = videoSlotsRef.current[slot].src;
                        if (expectedSrc && video.getAttribute('src') === expectedSrc && video.readyState >= 2) {
                          slotLoadedSrcRef.current[slot] = expectedSrc;
                        }
                      }}
                      onSeeked={event => {
                        if (slot !== activeSlotRef.current) return;
                        pendingSeekRef.current = null;
                        const video = event.currentTarget;
                        logicalClipTimeRef.current = video.currentTime;
                        setClipElapsed(Math.floor(video.currentTime));
                      }}
                      onCanPlay={event => {
                        const video = event.currentTarget;
                        const expectedSrc = videoSlotsRef.current[slot].src;
                        if (expectedSrc && video.getAttribute('src') === expectedSrc && video.readyState >= 2) {
                          slotLoadedSrcRef.current[slot] = expectedSrc;
                        }
                        if (!openRef.current) {
                          video.pause();
                          video.muted = true;
                          return;
                        }
                        if (slot !== activeSlotRef.current) return;
                        video.muted = mutedRef.current;
                        setRecStatus('playing');
                        if (!playOnReadyRef.current) return;
                        playOnReadyRef.current = false;
                        void attemptPlay(video, slot);
                      }}
                      onPlaying={() => {
                        if (slot !== activeSlotRef.current) return;
                        setRecStatus('playing');
                      }}
                      onError={() => {
                        if (slot !== activeSlotRef.current) {
                          standbyFailedRef.current = true;
                          return;
                        }
                        setRecStatus('error');
                      }}
                      onEnded={() => {
                        if (!openRef.current || slot !== activeSlotRef.current) return;
                        if (activeIndex + 1 < chronological.length) {
                          selectIndex(activeIndex + 1, 0, false);
                        } else {
                          setDayCompleted(true);
                          setPaused(true);
                          setRecStatus('playing');
                        }
                      }}
                      className={`absolute inset-0 h-full w-full ${fullscreen && !fitFrame ? 'object-cover' : 'object-contain'} ${isActive ? 'z-[1] opacity-100' : 'pointer-events-none z-0 opacity-0'}`}
                    />
                  );
                })}

                {markHud && (
                  <div className="pointer-events-none absolute left-1/2 top-14 z-20 -translate-x-1/2">
                    <div
                      className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-medium shadow-lg ${
                        markHud.marked
                          ? 'bg-amber-500 text-black'
                          : 'border border-white/25 bg-black/80 text-white'
                      }`}
                    >
                      {markHud.marked ? <BookmarkCheckIcon className="size-3.5" /> : <BookmarkIcon className="size-3.5" />}
                      <span>{markHud.text}</span>
                    </div>
                  </div>
                )}

                {paused && recStatus === 'playing' && !dayCompleted && (
                  <span
                    role="img"
                    aria-label="已暂停"
                    className="pointer-events-none absolute left-1/2 top-1/2 z-10 flex size-16 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border border-white/30 bg-black/60 text-white shadow-lg"
                  >
                    <PauseIcon className="size-8 fill-current" />
                  </span>
                )}

                {recStatus === 'loading' && (
                  <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-black/35">
                    <div className="inline-flex items-center gap-2 rounded-lg bg-black/75 px-3 py-1.5 text-xs text-white">
                      <Spinner className="size-3.5" />
                      <span>正在加载录像片段…</span>
                    </div>
                  </div>
                )}

                {recStatus === 'error' && activeClip && (
                  <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2.5 bg-black/75 p-4 text-center text-xs text-white">
                    <div className="inline-flex items-center gap-1.5 font-medium text-red-300">
                      <AlertCircleIcon className="size-4" />
                      <span>该片段无法直接解码播放，可重试或跳过到下一段</span>
                    </div>
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      <Button
                        type="button"
                        size="xs"
                        variant="secondary"
                        onClick={() => selectIndex(activeIndex, 0, false, true)}
                      >
                        重试当前段
                      </Button>
                      {activeIndex + 1 < chronological.length && (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          onClick={() => selectIndex(activeIndex + 1, 0, false)}
                        >
                          跳过播下一段
                        </Button>
                      )}
                    </div>
                  </div>
                )}

                {dayCompleted && (
                  <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-black/75 p-4 text-center text-xs text-white">
                    <div className="text-sm font-semibold">
                      {formatDateLabel(date)} 整日录像已全部检查完毕（共 {chronological.length} 段，已标记 {markedEntries.length} 段）
                    </div>
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      <Button type="button" size="xs" variant="secondary" onClick={() => selectIndex(0, 0, false)}>
                        <RotateCcwIcon className="size-3.5" />
                        <span>从头再看</span>
                      </Button>
                      {onRequestPruneUnmarkedDay && cleanableCount > 0 && (
                        <Button
                          type="button"
                          size="xs"
                          variant="destructive"
                          disabled={loading || busyPrune}
                          onClick={triggerPruneDay}
                        >
                          <Trash2Icon className="size-3.5" />
                          <span>清理当天未标记 ({cleanableCount} 段)</span>
                        </Button>
                      )}
                      {newerDate && (
                        <Button type="button" size="xs" onClick={() => onChangeDate(newerDate)}>
                          <span>检查下一天 ({newerDate})</span>
                        </Button>
                      )}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>

          {/* Bottom continuous controls & whole-day SVG timeline */}
          {chronological.length > 0 && (
            <div
              className={fullscreen
                ? `absolute inset-x-0 bottom-0 z-20 flex flex-col gap-2 border-t border-white/15 bg-card/90 px-4 py-2.5 backdrop-blur transition-opacity ${
                  showControls || previewContinuous !== null ? 'opacity-100' : 'pointer-events-none opacity-0'
                }`
                : 'flex shrink-0 flex-col gap-2 border-t bg-card px-4 py-2.5'}
            >
              {/* Continuous day progress bar + SVG segment/mark map */}
              <div className="flex flex-col gap-1 text-xs tabular-nums">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <strong className="font-mono text-sm text-primary">{currentWallClock}</strong>
                    {activeClip && (
                      <span className="text-muted-foreground">
                        第 {activeIndex + 1}/{chronological.length} 段
                      </span>
                    )}
                    {activeClip?.personLabel === 'person' && (
                      <Badge variant="default" className="bg-emerald-600 px-1.5 py-0 text-[10px] text-white">
                        有人{activeClip.personScore ? ` ${Math.round(activeClip.personScore * 100)}%` : ''}
                      </Badge>
                    )}
                    {activeClip?.marked && (
                      <Badge className="bg-amber-500 px-1.5 py-0 text-[10px] text-black">
                        已标记保护
                      </Badge>
                    )}
                  </div>
                  <span className="text-muted-foreground">
                    累计进度 {playbackClock(sliderPos)} / {playbackClock(timeline.totalSec)}
                  </span>
                </div>

                {timeline.totalSec > 0 && (
                  <svg
                    viewBox="0 0 1000 16"
                    preserveAspectRatio="none"
                    aria-hidden="true"
                    className="h-2.5 w-full rounded bg-muted/50"
                  >
                    <rect x={0} y={5} width={1000} height={6} rx={2} className="fill-muted" />
                    {timeline.entries.map(entry => {
                      if (!entry.clip.marked && entry.clip.personLabel !== 'person') return null;
                      const x = (entry.startOffset / timeline.totalSec) * 1000;
                      const w = Math.max(1.5, (entry.durationSec / timeline.totalSec) * 1000);
                      return (
                        <rect
                          key={entry.clip.relPath}
                          x={x}
                          y={entry.clip.marked ? 1 : 5}
                          width={w}
                          height={entry.clip.marked ? 14 : 6}
                          rx={1}
                          className={entry.clip.marked ? 'fill-amber-500' : 'fill-emerald-500/75'}
                        />
                      );
                    })}
                    <rect
                      x={Math.max(0, Math.min(996, (sliderPos / timeline.totalSec) * 1000 - 2))}
                      y={0}
                      width={4}
                      height={16}
                      rx={1}
                      className="fill-primary"
                    />
                  </svg>
                )}

                <input
                  type="range"
                  aria-label="整日连续检查进度"
                  className="h-5 w-full cursor-pointer accent-primary"
                  min={0}
                  max={Math.max(0, timeline.totalSec - 1)}
                  step={1}
                  value={sliderPos}
                  aria-valuetext={`${currentWallClock} (${playbackClock(sliderPos)})`}
                  onChange={e => {
                    const val = e.currentTarget.valueAsNumber;
                    previewRef.current = val;
                    setPreviewContinuous(val);
                  }}
                  onPointerUp={e => {
                    const val = previewRef.current ?? e.currentTarget.valueAsNumber;
                    seekContinuous(val);
                    e.currentTarget.blur();
                  }}
                  onPointerCancel={() => {
                    previewRef.current = null;
                    setPreviewContinuous(null);
                  }}
                  onKeyUp={e => {
                    if (previewRef.current !== null) seekContinuous(e.currentTarget.valueAsNumber);
                  }}
                  onBlur={() => {
                    previewRef.current = null;
                    setPreviewContinuous(null);
                  }}
                />
              </div>

              {/* Action buttons */}
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex flex-wrap items-center gap-1">
                  <Button type="button" size="xs" onClick={togglePlayback}>
                    {paused ? <PlayIcon className="size-3.5" /> : <PauseIcon className="size-3.5" />}
                    <span>{paused ? '播放' : '暂停'}</span>
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={activeIndex <= 0}
                    onClick={() => activeIndex > 0 && selectIndex(activeIndex - 1, 0, false)}
                  >
                    <SkipBackIcon className="size-3.5" />
                    <span>上一段</span>
                  </Button>
                  <Button type="button" size="xs" variant="outline" onClick={() => seekContinuousBy(-10)}>
                    -10s
                  </Button>
                  <Button type="button" size="xs" variant="outline" onClick={() => seekContinuousBy(10)}>
                    +10s
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={activeIndex < 0 || activeIndex + 1 >= chronological.length}
                    onClick={() => activeIndex + 1 < chronological.length && selectIndex(activeIndex + 1, 0, false)}
                  >
                    <span>下一段</span>
                    <SkipForwardIcon className="size-3.5" />
                  </Button>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {activeClip && (
                    <Button
                      type="button"
                      size="xs"
                      variant={activeClip.marked ? 'default' : 'outline'}
                      className={activeClip.marked ? 'bg-amber-500 text-black hover:bg-amber-400' : ''}
                      onClick={() => {
                        const clip = resolveCurrentClip();
                        if (clip) void triggerToggleMark(clip);
                      }}
                    >
                      {activeClip.marked ? <BookmarkCheckIcon className="size-3.5" /> : <BookmarkIcon className="size-3.5" />}
                      <span>{activeClip.marked ? '已标记保护 (B)' : '标记片段 (B)'}</span>
                    </Button>
                  )}

                  <div className="inline-flex items-center rounded-md bg-muted p-0.5">
                    {([1, 2, 4, 8] as const).map(rate => (
                      <Button
                        key={rate}
                        type="button"
                        size="xs"
                        variant={playbackRate === rate ? 'default' : 'ghost'}
                        onClick={() => setPlaybackRate(rate)}
                      >
                        {rate}×
                      </Button>
                    ))}
                  </div>

                  <Button type="button" size="xs" variant="ghost" onClick={() => setMuted(v => !v)}>
                    {muted ? <VolumeXIcon className="size-3.5" /> : <Volume2Icon className="size-3.5" />}
                    <span>{muted ? '取消静音' : '静音'}</span>
                  </Button>

                  {fullscreen && (
                    <Button type="button" size="xs" variant="ghost" onClick={() => setFitFrame(v => !v)}>
                      {fitFrame ? '完整画面' : '铺满屏幕'}
                    </Button>
                  )}

                  {document.fullscreenEnabled && (
                    <Button type="button" size="xs" variant="outline" onClick={toggleFullscreen}>
                      {fullscreen ? <Minimize2Icon className="size-3.5" /> : <Maximize2Icon className="size-3.5" />}
                      <span>{fullscreen ? '退出全屏' : '全屏查看'}</span>
                    </Button>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </DialogPopup>
    </Dialog>
  );
}
