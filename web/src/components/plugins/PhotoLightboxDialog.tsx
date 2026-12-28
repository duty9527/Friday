import {
  clampViewerPan,
  computeEffectiveImageDims,
  computeFitScale,
  computeScaleBounds,
  normalizeRotationDeg,
  zoomViewerAtPoint,
} from '@friday/web/shared/photo-viewer.js';
import {
  AlertCircleIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  DownloadIcon,
  Maximize2Icon,
  Minimize2Icon,
  RotateCwIcon,
  ScanIcon,
  XIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from 'lucide-react';
import { type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, useCallback, useEffect, useRef, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogClose, DialogPopup, DialogTitle } from '@/components/ui/dialog';
import { Spinner } from '@/components/ui/spinner';

export interface LightboxPhotoItem {
  id: string;
  fileName: string;
  relPath: string;
  ext: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  caption: string;
  takenAt: string | null;
  locationName: string | null;
  previewUrl: string;
  originalUrl: string;
  viewOriginalUrl?: string;
}

interface PhotoLightboxDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  photo: LightboxPhotoItem | null;
  hasPrev?: boolean;
  hasNext?: boolean;
  onPrev?: () => void;
  onNext?: () => void;
  positionLabel?: string;
}

const BROWSER_NATIVE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function resolveInlineOriginalUrl(photo: LightboxPhotoItem): string {
  if (photo.viewOriginalUrl) return photo.viewOriginalUrl;
  if (photo.originalUrl.includes('download=1')) {
    return photo.originalUrl.replace(/([?&])download=1\b/, '$1inline=1');
  }
  const sep = photo.originalUrl.includes('?') ? '&' : '?';
  return `${photo.originalUrl}${sep}inline=1`;
}

export function PhotoLightboxDialog({
  open,
  onOpenChange,
  photo,
  hasPrev = false,
  hasNext = false,
  onPrev,
  onNext,
  positionLabel,
}: PhotoLightboxDialogProps) {
  const fullscreenRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [stageEl, setStageEl] = useState<HTMLDivElement | null>(null);
  const setStageNode = useCallback((node: HTMLDivElement | null) => {
    stageRef.current = node;
    setStageEl(node);
  }, []);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const loadedImgRef = useRef<HTMLImageElement | null>(null);
  const stageSizeRef = useRef<{ width: number; height: number }>({ width: 0, height: 0 });
  const transformRef = useRef<{
    scale: number;
    panX: number;
    panY: number;
    rotation: 0 | 90 | 180 | 270;
    fitMode: boolean;
  }>({
    scale: 1,
    panX: 0,
    panY: 0,
    rotation: 0,
    fitMode: true,
  });
  const rafRef = useRef<number | null>(null);
  const loadGenRef = useRef(0);

  // Active pointers for mouse/touch drag and 2-finger pinch zoom
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchStateRef = useRef<{
    distance: number;
    midX: number;
    midY: number;
  } | null>(null);

  const [imageTier, setImageTier] = useState<'loading' | 'preview' | 'original' | 'preview-fallback' | 'error'>('loading');
  const [loadedDims, setLoadedDims] = useState<{ width: number; height: number } | null>(null);
  const [scalePct, setScalePct] = useState(100);
  const [isFitMode, setIsFitMode] = useState(true);
  const [canPan, setCanPan] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [rotationDeg, setRotationDeg] = useState<0 | 90 | 180 | 270>(0);
  const [isBrowserFullscreen, setIsBrowserFullscreen] = useState(false);

  const syncUiTransform = useCallback(() => {
    const img = loadedImgRef.current;
    const { width: vw, height: vh } = stageSizeRef.current;
    const t = transformRef.current;
    setScalePct(Math.max(1, Math.round(t.scale * 100)));
    setIsFitMode(t.fitMode);
    setRotationDeg(t.rotation);
    if (img && vw > 0 && vh > 0) {
      const eff = computeEffectiveImageDims(img.naturalWidth, img.naturalHeight, t.rotation);
      setCanPan(eff.width * t.scale > vw + 1 || eff.height * t.scale > vh + 1);
    } else {
      setCanPan(false);
    }
  }, []);

  const drawCanvasNow = useCallback(() => {
    rafRef.current = null;
    const canvas = canvasRef.current;
    if (!canvas) return;
    let { width: vw, height: vh } = stageSizeRef.current;
    if ((vw <= 0 || vh <= 0) && stageRef.current) {
      const cw = stageRef.current.clientWidth;
      const ch = stageRef.current.clientHeight;
      if (cw > 0 && ch > 0) {
        vw = cw;
        vh = ch;
        stageSizeRef.current = { width: vw, height: vh };
      }
    }
    if (vw <= 0 || vh <= 0) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const targetW = Math.max(1, Math.round(vw * dpr));
    const targetH = Math.max(1, Math.round(vh * dpr));
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, vw, vh);

    const img = loadedImgRef.current;
    if (!img || !img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) return;

    const t = transformRef.current;
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.translate(vw / 2 + t.panX, vh / 2 + t.panY);
    if (t.rotation !== 0) {
      ctx.rotate((t.rotation * Math.PI) / 180);
    }
    ctx.scale(t.scale, t.scale);
    ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);
    ctx.restore();
  }, []);

  const scheduleDraw = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = window.requestAnimationFrame(drawCanvasNow);
  }, [drawCanvasNow]);

  const applyFitToStage = useCallback((rotationOverride?: 0 | 90 | 180 | 270) => {
    const img = loadedImgRef.current;
    const { width: vw, height: vh } = stageSizeRef.current;
    const rot = rotationOverride ?? transformRef.current.rotation;
    if (!img || vw <= 0 || vh <= 0) {
      transformRef.current = { scale: 1, panX: 0, panY: 0, rotation: rot, fitMode: true };
      syncUiTransform();
      scheduleDraw();
      return;
    }
    const fit = computeFitScale(vw, vh, img.naturalWidth, img.naturalHeight, rot, 24);
    transformRef.current = {
      scale: fit,
      panX: 0,
      panY: 0,
      rotation: rot,
      fitMode: true,
    };
    syncUiTransform();
    scheduleDraw();
  }, [scheduleDraw, syncUiTransform]);

  const applyScaleAtPoint = useCallback((nextScale: number, pointerX: number, pointerY: number) => {
    const img = loadedImgRef.current;
    const { width: vw, height: vh } = stageSizeRef.current;
    if (!img || vw <= 0 || vh <= 0) return;
    const t = transformRef.current;
    const fit = computeFitScale(vw, vh, img.naturalWidth, img.naturalHeight, t.rotation, 24);
    const updated = zoomViewerAtPoint({
      scale: t.scale,
      panX: t.panX,
      panY: t.panY,
      nextScale,
      pointerX,
      pointerY,
      viewportW: vw,
      viewportH: vh,
      imgW: img.naturalWidth,
      imgH: img.naturalHeight,
      rotationDeg: t.rotation,
      fitScale: fit,
    });
    const nearFit = Math.abs(updated.scale - fit) < 0.002 && Math.abs(updated.panX) < 1 && Math.abs(updated.panY) < 1;
    transformRef.current = {
      ...t,
      scale: updated.scale,
      panX: updated.panX,
      panY: updated.panY,
      fitMode: nearFit,
    };
    syncUiTransform();
    scheduleDraw();
  }, [scheduleDraw, syncUiTransform]);

  const zoomByFactor = useCallback((factor: number) => {
    const { width: vw, height: vh } = stageSizeRef.current;
    if (vw <= 0 || vh <= 0) return;
    applyScaleAtPoint(transformRef.current.scale * factor, vw / 2, vh / 2);
  }, [applyScaleAtPoint]);

  const zoomActualSize = useCallback(() => {
    const { width: vw, height: vh } = stageSizeRef.current;
    if (vw <= 0 || vh <= 0) return;
    applyScaleAtPoint(1, vw / 2, vh / 2);
  }, [applyScaleAtPoint]);

  const rotateClockwise = useCallback(() => {
    const nextRot = normalizeRotationDeg(transformRef.current.rotation + 90);
    applyFitToStage(nextRot);
  }, [applyFitToStage]);

  const toggleBrowserFullscreen = useCallback(() => {
    if (!document.fullscreenEnabled) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
    } else {
      void fullscreenRef.current?.requestFullscreen().catch(() => undefined);
    }
  }, []);

  const handleOpenChange = useCallback((nextOpen: boolean) => {
    if (!nextOpen && document.fullscreenElement && fullscreenRef.current?.contains(document.fullscreenElement)) {
      void document.exitFullscreen().catch(() => undefined);
    } else if (!nextOpen && document.fullscreenElement === fullscreenRef.current) {
      void document.exitFullscreen().catch(() => undefined);
    }
    onOpenChange(nextOpen);
  }, [onOpenChange]);

  // Sync browser fullscreen state
  useEffect(() => {
    const syncFs = () => {
      const active = Boolean(fullscreenRef.current && document.fullscreenElement === fullscreenRef.current);
      setIsBrowserFullscreen(active);
    };
    document.addEventListener('fullscreenchange', syncFs);
    return () => document.removeEventListener('fullscreenchange', syncFs);
  }, []);

  // Cancel pending animation frames on unmount
  useEffect(() => () => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  // Observe stage dimensions (handles portal mount, window resize, and OS fullscreen)
  useEffect(() => {
    if (!open || !stageEl) return;

    const updateSize = () => {
      const cw = stageEl.clientWidth;
      const ch = stageEl.clientHeight;
      if (cw <= 0 || ch <= 0) return;
      stageSizeRef.current = { width: cw, height: ch };
      const img = loadedImgRef.current;
      if (img && img.complete && img.naturalWidth > 0) {
        if (transformRef.current.fitMode) {
          applyFitToStage();
        } else {
          const t = transformRef.current;
          const clamped = clampViewerPan({
            panX: t.panX,
            panY: t.panY,
            scale: t.scale,
            viewportW: cw,
            viewportH: ch,
            imgW: img.naturalWidth,
            imgH: img.naturalHeight,
            rotationDeg: t.rotation,
          });
          transformRef.current = { ...t, panX: clamped.panX, panY: clamped.panY };
          syncUiTransform();
          scheduleDraw();
        }
      } else {
        scheduleDraw();
      }
    };

    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(stageEl);
    return () => ro.disconnect();
  }, [open, stageEl, photo?.id, applyFitToStage, scheduleDraw, syncUiTransform]);

  // Progressive image loading: fast preview first, seamless swap to full-resolution original
  useEffect(() => {
    if (!open || !photo) {
      loadedImgRef.current = null;
      setLoadedDims(null);
      setImageTier('loading');
      return;
    }

    const gen = ++loadGenRef.current;
    loadedImgRef.current = null;
    pointersRef.current.clear();
    pinchStateRef.current = null;
    setIsDragging(false);
    transformRef.current = { scale: 1, panX: 0, panY: 0, rotation: 0, fitMode: true };
    setRotationDeg(0);
    setLoadedDims(null);
    setImageTier('loading');
    scheduleDraw();

    let previewReady = false;
    let previewFailed = false;
    let originalDone = false;
    let originalFailed = false;

    const applyLoadedImage = (img: HTMLImageElement, tier: 'preview' | 'original') => {
      if (gen !== loadGenRef.current) return;
      const prevImg = loadedImgRef.current;
      loadedImgRef.current = img;
      setLoadedDims({ width: img.naturalWidth, height: img.naturalHeight });
      setImageTier(tier);

      const { width: vw, height: vh } = stageSizeRef.current;
      if (vw > 0 && vh > 0) {
        const t = transformRef.current;
        if (t.fitMode || !prevImg || prevImg.naturalWidth <= 0) {
          applyFitToStage(t.rotation);
        } else {
          // Keep visual zoom level continuous when swapping from preview resolution to original resolution
          const ratio = prevImg.naturalWidth / img.naturalWidth;
          const fit = computeFitScale(vw, vh, img.naturalWidth, img.naturalHeight, t.rotation, 24);
          const { minScale, maxScale } = computeScaleBounds(fit);
          const nextScale = Math.max(minScale, Math.min(maxScale, t.scale * ratio));
          const clamped = clampViewerPan({
            panX: t.panX,
            panY: t.panY,
            scale: nextScale,
            viewportW: vw,
            viewportH: vh,
            imgW: img.naturalWidth,
            imgH: img.naturalHeight,
            rotationDeg: t.rotation,
          });
          transformRef.current = { ...t, scale: nextScale, panX: clamped.panX, panY: clamped.panY };
          syncUiTransform();
          scheduleDraw();
        }
      } else {
        syncUiTransform();
        scheduleDraw();
      }
    };

    const previewImg = new Image();
    previewImg.decoding = 'async';
    previewImg.onload = () => {
      if (gen !== loadGenRef.current || originalDone) return;
      previewReady = true;
      applyLoadedImage(previewImg, 'preview');
      if (originalFailed) {
        setImageTier('preview-fallback');
      }
    };
    previewImg.onerror = () => {
      if (gen !== loadGenRef.current) return;
      previewFailed = true;
      if (originalFailed && !originalDone) {
        setImageTier('error');
      }
    };
    previewImg.src = photo.previewUrl;

    const origUrl = resolveInlineOriginalUrl(photo);
    const origImg = new Image();
    origImg.decoding = 'async';
    origImg.onload = () => {
      if (gen !== loadGenRef.current) return;
      originalDone = true;
      applyLoadedImage(origImg, 'original');
    };
    origImg.onerror = () => {
      if (gen !== loadGenRef.current) return;
      originalFailed = true;
      if (previewReady) {
        setImageTier('preview-fallback');
      } else if (previewFailed) {
        setImageTier('error');
      }
    };
    origImg.src = origUrl;

    return () => {
      previewImg.onload = null;
      previewImg.onerror = null;
      origImg.onload = null;
      origImg.onerror = null;
    };
  }, [open, photo, applyFitToStage, scheduleDraw, syncUiTransform]);

  // Non-passive mouse wheel zoom anchored at cursor
  useEffect(() => {
    if (!open || !stageEl) return;

    const onWheel = (event: WheelEvent) => {
      if (!loadedImgRef.current) return;
      event.preventDefault();
      const rect = stageEl.getBoundingClientRect();
      const pointerX = event.clientX - rect.left;
      const pointerY = event.clientY - rect.top;
      const factor = Math.exp(-event.deltaY * 0.0018);
      applyScaleAtPoint(transformRef.current.scale * factor, pointerX, pointerY);
    };

    stageEl.addEventListener('wheel', onWheel, { passive: false });
    return () => stageEl.removeEventListener('wheel', onWheel);
  }, [open, stageEl, applyScaleAtPoint]);

  // Global keyboard shortcuts while Lightbox is open
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) {
        return;
      }
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable || target.closest('input, textarea, select, [role="combobox"]'))
      ) {
        return;
      }

      if (event.key === '+' || event.key === '=') {
        event.preventDefault();
        event.stopPropagation();
        zoomByFactor(1.25);
        return;
      }
      if (event.key === '-' || event.key === '_') {
        event.preventDefault();
        event.stopPropagation();
        zoomByFactor(1 / 1.25);
        return;
      }
      if (event.key === '0' && !event.repeat) {
        event.preventDefault();
        event.stopPropagation();
        applyFitToStage();
        return;
      }
      if (event.key === '1' && !event.repeat) {
        event.preventDefault();
        event.stopPropagation();
        zoomActualSize();
        return;
      }
      const lower = event.key.toLowerCase();
      if (lower === 'r' && !event.repeat) {
        event.preventDefault();
        event.stopPropagation();
        rotateClockwise();
        return;
      }
      if (lower === 'f' && !event.repeat && document.fullscreenEnabled) {
        event.preventDefault();
        event.stopPropagation();
        toggleBrowserFullscreen();
        return;
      }
      if (event.key === 'ArrowLeft' && hasPrev && onPrev) {
        event.preventDefault();
        event.stopPropagation();
        onPrev();
        return;
      }
      if (event.key === 'ArrowRight' && hasNext && onNext) {
        event.preventDefault();
        event.stopPropagation();
        onNext();
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [
    open,
    hasPrev,
    hasNext,
    onPrev,
    onNext,
    applyFitToStage,
    rotateClockwise,
    toggleBrowserFullscreen,
    zoomActualSize,
    zoomByFactor,
  ]);

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!loadedImgRef.current || event.button === 2) return;
    if (event.target instanceof Element && event.target.closest('button, a')) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });

    if (pointersRef.current.size === 1) {
      pinchStateRef.current = null;
      if (canPan) setIsDragging(true);
    } else if (pointersRef.current.size === 2) {
      const [p1, p2] = [...pointersRef.current.values()];
      pinchStateRef.current = {
        distance: Math.max(1, Math.hypot(p2!.x - p1!.x, p2!.y - p1!.y)),
        midX: (p1!.x + p2!.x) / 2,
        midY: (p1!.y + p2!.y) / 2,
      };
      setIsDragging(false);
    }
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const prev = pointersRef.current.get(event.pointerId);
    if (!prev || !loadedImgRef.current) return;
    const nextPt = { x: event.clientX, y: event.clientY };
    pointersRef.current.set(event.pointerId, nextPt);

    const stage = stageRef.current;
    const img = loadedImgRef.current;
    const { width: vw, height: vh } = stageSizeRef.current;
    if (!stage || vw <= 0 || vh <= 0) return;

    if (pointersRef.current.size === 1) {
      const dx = nextPt.x - prev.x;
      const dy = nextPt.y - prev.y;
      if (dx === 0 && dy === 0) return;
      const t = transformRef.current;
      const clamped = clampViewerPan({
        panX: t.panX + dx,
        panY: t.panY + dy,
        scale: t.scale,
        viewportW: vw,
        viewportH: vh,
        imgW: img.naturalWidth,
        imgH: img.naturalHeight,
        rotationDeg: t.rotation,
      });
      if (clamped.panX !== t.panX || clamped.panY !== t.panY) {
        transformRef.current = { ...t, panX: clamped.panX, panY: clamped.panY, fitMode: false };
        setIsFitMode(false);
        scheduleDraw();
      }
      return;
    }

    if (pointersRef.current.size === 2 && pinchStateRef.current) {
      const [p1, p2] = [...pointersRef.current.values()];
      const newDist = Math.max(1, Math.hypot(p2!.x - p1!.x, p2!.y - p1!.y));
      const newMidX = (p1!.x + p2!.x) / 2;
      const newMidY = (p1!.y + p2!.y) / 2;
      const ratio = newDist / pinchStateRef.current.distance;
      const rect = stage.getBoundingClientRect();
      const pointerX = newMidX - rect.left;
      const pointerY = newMidY - rect.top;
      const t = transformRef.current;
      const fit = computeFitScale(vw, vh, img.naturalWidth, img.naturalHeight, t.rotation, 24);
      const zoomed = zoomViewerAtPoint({
        scale: t.scale,
        panX: t.panX + (newMidX - pinchStateRef.current.midX),
        panY: t.panY + (newMidY - pinchStateRef.current.midY),
        nextScale: t.scale * ratio,
        pointerX,
        pointerY,
        viewportW: vw,
        viewportH: vh,
        imgW: img.naturalWidth,
        imgH: img.naturalHeight,
        rotationDeg: t.rotation,
        fitScale: fit,
      });
      pinchStateRef.current = { distance: newDist, midX: newMidX, midY: newMidY };
      transformRef.current = { ...t, scale: zoomed.scale, panX: zoomed.panX, panY: zoomed.panY, fitMode: false };
      syncUiTransform();
      scheduleDraw();
    }
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    pointersRef.current.delete(event.pointerId);
    if (pointersRef.current.size < 2) {
      pinchStateRef.current = null;
    }
    if (pointersRef.current.size === 0) {
      setIsDragging(false);
    }
  };

  const handleDoubleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!loadedImgRef.current) return;
    if (event.target instanceof Element && event.target.closest('button, a')) return;
    const stage = stageRef.current;
    const img = loadedImgRef.current;
    const { width: vw, height: vh } = stageSizeRef.current;
    if (!stage || vw <= 0 || vh <= 0) return;

    const t = transformRef.current;
    const fit = computeFitScale(vw, vh, img.naturalWidth, img.naturalHeight, t.rotation, 24);
    if (t.fitMode || t.scale <= fit * 1.05) {
      const rect = stage.getBoundingClientRect();
      const targetScale = fit < 0.5 ? Math.min(1, fit * 2.5) : fit * 2;
      applyScaleAtPoint(Math.max(fit * 1.5, targetScale), event.clientX - rect.left, event.clientY - rect.top);
    } else {
      applyFitToStage();
    }
  };

  const isNativeExt = photo ? BROWSER_NATIVE_EXTS.has(photo.ext.toLowerCase()) : true;
  const displayWidth = loadedDims?.width ?? photo?.width ?? null;
  const displayHeight = loadedDims?.height ?? photo?.height ?? null;

  return (
    <Dialog open={open && Boolean(photo)} onOpenChange={handleOpenChange}>
      <DialogPopup
        id="photo-lightbox-dialog"
        showCloseButton={false}
        viewportClassName="grid-rows-[1fr] p-0 max-sm:grid-rows-[1fr] max-sm:p-0 max-sm:pt-0"
        className="row-start-1 h-dvh w-screen max-w-none gap-0 overflow-hidden rounded-none border-0 bg-black/95 text-white before:hidden max-sm:h-dvh"
      >
        <DialogTitle className="sr-only">
          {photo ? `原图查看器 · ${photo.fileName}` : '原图查看器'}
        </DialogTitle>

        <div
          ref={fullscreenRef}
          className="flex h-full w-full min-h-0 flex-col overflow-hidden bg-black text-white select-none"
        >
          {/* Top Viewer Toolbar (single top-right X close button, remains accessible inside OS fullscreen) */}
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-black/85 px-3 py-2 text-xs backdrop-blur-sm">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <span className="max-w-[32vw] truncate font-medium text-white" title={photo?.relPath}>
                {photo?.fileName || '原图查看器'}
              </span>
              {positionLabel && (
                <span className="inline-flex shrink-0 items-center rounded-md border border-white/20 bg-white/10 px-1.5 py-0.5 text-[11px] font-medium text-white/90 tabular-nums">
                  {positionLabel}
                </span>
              )}
              {displayWidth && displayHeight && (
                <span className="hidden shrink-0 text-[11px] text-white/70 tabular-nums sm:inline">
                  {displayWidth}×{displayHeight}
                  {photo ? ` · ${formatBytes(photo.sizeBytes)}` : ''}
                </span>
              )}
              {imageTier === 'loading' || imageTier === 'preview' ? (
                <Badge variant="secondary" className="shrink-0 gap-1 bg-white/15 text-[10px] text-white">
                  <Spinner className="size-3" />
                  <span>正在加载原图…</span>
                </Badge>
              ) : imageTier === 'original' ? (
                <Badge variant="secondary" className="shrink-0 bg-emerald-600/80 text-[10px] text-white">
                  {isNativeExt ? '原图' : '高清转码原图'}
                </Badge>
              ) : imageTier === 'preview-fallback' ? (
                <Badge variant="warning" className="shrink-0 text-[10px]">
                  预览图（原图无法解码）
                </Badge>
              ) : null}
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-1">
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                className="text-white hover:bg-white/15 hover:text-white"
                aria-label="缩小"
                title="缩小 (-)"
                disabled={imageTier === 'error' || !loadedDims}
                onClick={() => zoomByFactor(1 / 1.25)}
              >
                <ZoomOutIcon className="size-4" />
              </Button>
              <span
                data-testid="photo-lightbox-zoom"
                className="min-w-12 text-center font-mono text-xs text-white/90 tabular-nums"
              >
                {scalePct}%
              </span>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                className="text-white hover:bg-white/15 hover:text-white"
                aria-label="放大"
                title="放大 (+)"
                disabled={imageTier === 'error' || !loadedDims}
                onClick={() => zoomByFactor(1.25)}
              >
                <ZoomInIcon className="size-4" />
              </Button>
              <Button
                type="button"
                size="xs"
                variant={scalePct === 100 && !isFitMode ? 'secondary' : 'ghost'}
                className={scalePct === 100 && !isFitMode ? 'bg-white/25 text-white hover:bg-white/30' : 'text-white/90 hover:bg-white/15 hover:text-white'}
                title="按 1:1 原始像素查看 (1)"
                disabled={imageTier === 'error' || !loadedDims}
                onClick={zoomActualSize}
              >
                1:1
              </Button>
              <Button
                type="button"
                size="xs"
                variant={isFitMode ? 'secondary' : 'ghost'}
                className={isFitMode ? 'bg-white/25 text-white hover:bg-white/30' : 'text-white/90 hover:bg-white/15 hover:text-white'}
                title="适配屏幕 (0)"
                disabled={imageTier === 'error' || !loadedDims}
                onClick={() => applyFitToStage()}
              >
                <ScanIcon className="size-3.5" />
                <span className="max-sm:hidden">适配</span>
              </Button>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                className="text-white hover:bg-white/15 hover:text-white"
                aria-label="顺时针旋转 90 度"
                title={`旋转 90° (R)${rotationDeg ? ` · 当前 ${rotationDeg}°` : ''}`}
                disabled={imageTier === 'error' || !loadedDims}
                onClick={rotateClockwise}
              >
                <RotateCwIcon className="size-4" />
              </Button>
              {document.fullscreenEnabled && (
                <Button
                  id="photo-lightbox-fullscreen-toggle"
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="text-white/90 hover:bg-white/15 hover:text-white"
                  aria-label={isBrowserFullscreen ? '退出系统全屏' : '全屏查看'}
                  aria-pressed={isBrowserFullscreen}
                  title="全屏查看 (F)"
                  onClick={toggleBrowserFullscreen}
                >
                  {isBrowserFullscreen ? <Minimize2Icon className="size-3.5" /> : <Maximize2Icon className="size-3.5" />}
                  <span className="max-sm:hidden">{isBrowserFullscreen ? '退出全屏' : '全屏'}</span>
                </Button>
              )}
              {photo && (
                <a
                  href={photo.originalUrl}
                  download={photo.fileName}
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-white/20 px-2 text-xs text-white/90 hover:bg-white/15"
                  title={`下载原文件 (${formatBytes(photo.sizeBytes)})`}
                >
                  <DownloadIcon className="size-3.5" />
                  <span className="max-md:hidden">下载</span>
                </a>
              )}
              <DialogClose
                aria-label="关闭原图查看器"
                className="ms-1 text-white hover:bg-white/15 hover:text-white"
                render={<Button size="icon-sm" variant="ghost" />}
              >
                <XIcon className="size-4" />
              </DialogClose>
            </div>
          </div>

          {/* Interactive 2D Canvas Stage */}
          <div
            ref={setStageNode}
            data-testid="photo-lightbox-stage"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            onDoubleClick={handleDoubleClick}
            className={`relative min-h-0 flex-1 overflow-hidden bg-black touch-none ${
              isDragging
                ? 'cursor-grabbing'
                : canPan
                  ? 'cursor-grab'
                  : 'cursor-zoom-in'
            }`}
          >
            <canvas
              ref={canvasRef}
              aria-label={photo?.caption || photo?.fileName || '原图预览画布'}
              className="block h-full w-full"
            />

            {imageTier === 'loading' && (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                <div className="inline-flex items-center gap-2 rounded-lg bg-black/75 px-3.5 py-2 text-xs text-white/90">
                  <Spinner className="size-4" />
                  <span>正在载入原图…</span>
                </div>
              </div>
            )}

            {imageTier === 'error' && photo && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 p-6 text-center text-sm text-white/85">
                <AlertCircleIcon className="size-8 text-amber-400" />
                <div className="space-y-1">
                  <p className="font-medium">无法在浏览器中直接解码此原图</p>
                  <p className="text-xs text-white/60">
                    文件可能格式不受浏览器支持或原始文件已损坏（{photo.fileName} · {formatBytes(photo.sizeBytes)}）。
                  </p>
                </div>
                <a
                  href={photo.originalUrl}
                  download={photo.fileName}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md border border-white/25 bg-white/10 px-3 text-xs font-medium text-white hover:bg-white/20"
                >
                  <DownloadIcon className="size-3.5" />
                  <span>下载原文件到本地查看</span>
                </a>
              </div>
            )}

            {hasPrev && onPrev && (
              <Button
                type="button"
                size="icon"
                variant="ghost"
                aria-label="上一张照片"
                title="上一张 (←)"
                className="absolute left-3 top-1/2 z-10 -translate-y-1/2 rounded-full bg-black/55 text-white hover:bg-black/80 hover:text-white"
                onClick={onPrev}
              >
                <ChevronLeftIcon className="size-5" />
              </Button>
            )}
            {hasNext && onNext && (
              <Button
                type="button"
                size="icon"
                variant="ghost"
                aria-label="下一张照片"
                title="下一张 (→)"
                className="absolute right-3 top-1/2 z-10 -translate-y-1/2 rounded-full bg-black/55 text-white hover:bg-black/80 hover:text-white"
                onClick={onNext}
              >
                <ChevronRightIcon className="size-5" />
              </Button>
            )}
          </div>

          {/* Subtle Bottom Info / Shortcut Hint */}
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-white/10 bg-black/85 px-4 py-1.5 text-[11px] text-white/65">
            <div className="min-w-0 flex-1 truncate">
              {photo?.takenAt && <span>{photo.takenAt}</span>}
              {photo?.locationName && <span> · {photo.locationName}</span>}
              {photo?.caption && <span> · {photo.caption}</span>}
            </div>
            <span className="hidden shrink-0 md:inline">
              滚轮 / 双击缩放 · 拖拽平移 · +/- 缩放 · 1 原尺寸 · 0 适配 · R 旋转 · F 全屏{hasPrev || hasNext ? ' · ←/→ 切换' : ''}
            </span>
          </div>
        </div>
      </DialogPopup>
    </Dialog>
  );
}
