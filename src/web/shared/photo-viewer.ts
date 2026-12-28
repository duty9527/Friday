export interface ViewerDims {
  width: number;
  height: number;
}

export interface ViewerPan {
  panX: number;
  panY: number;
}

export interface ViewerTransform {
  scale: number;
  panX: number;
  panY: number;
}

export function normalizeRotationDeg(deg: number): 0 | 90 | 180 | 270 {
  const n = ((Math.round(deg / 90) * 90) % 360 + 360) % 360;
  if (n === 90 || n === 180 || n === 270) return n;
  return 0;
}

export function computeEffectiveImageDims(imgW: number, imgH: number, rotationDeg: number): ViewerDims {
  const w = Math.max(1, Number.isFinite(imgW) ? imgW : 1);
  const h = Math.max(1, Number.isFinite(imgH) ? imgH : 1);
  const rot = normalizeRotationDeg(rotationDeg);
  return rot === 90 || rot === 270 ? { width: h, height: w } : { width: w, height: h };
}

export function computeFitScale(
  viewportW: number,
  viewportH: number,
  imgW: number,
  imgH: number,
  rotationDeg = 0,
  padding = 24,
): number {
  if (!Number.isFinite(viewportW) || !Number.isFinite(viewportH) || viewportW <= 0 || viewportH <= 0) {
    return 1;
  }
  const eff = computeEffectiveImageDims(imgW, imgH, rotationDeg);
  const availW = Math.max(32, viewportW - padding * 2);
  const availH = Math.max(32, viewportH - padding * 2);
  const raw = Math.min(availW / eff.width, availH / eff.height);
  if (!Number.isFinite(raw) || raw <= 0) return 1;
  return Math.min(1, raw);
}

export function computeScaleBounds(fitScale: number): { minScale: number; maxScale: number } {
  const safeFit = Number.isFinite(fitScale) && fitScale > 0 ? fitScale : 1;
  return {
    minScale: Math.min(0.1, safeFit * 0.5),
    maxScale: Math.max(8, safeFit * 12),
  };
}

export function clampViewerPan(params: {
  panX: number;
  panY: number;
  scale: number;
  viewportW: number;
  viewportH: number;
  imgW: number;
  imgH: number;
  rotationDeg: number;
}): ViewerPan {
  const { panX, panY, scale, viewportW, viewportH, imgW, imgH, rotationDeg } = params;
  const eff = computeEffectiveImageDims(imgW, imgH, rotationDeg);
  const renderedW = eff.width * scale;
  const renderedH = eff.height * scale;
  const maxPanX = Math.max(0, (renderedW - viewportW) / 2);
  const maxPanY = Math.max(0, (renderedH - viewportH) / 2);
  return {
    panX: maxPanX <= 0 ? 0 : Math.max(-maxPanX, Math.min(maxPanX, panX)),
    panY: maxPanY <= 0 ? 0 : Math.max(-maxPanY, Math.min(maxPanY, panY)),
  };
}

export function zoomViewerAtPoint(params: {
  scale: number;
  panX: number;
  panY: number;
  nextScale: number;
  pointerX: number;
  pointerY: number;
  viewportW: number;
  viewportH: number;
  imgW: number;
  imgH: number;
  rotationDeg: number;
  fitScale: number;
}): ViewerTransform {
  const {
    scale,
    panX,
    panY,
    nextScale,
    pointerX,
    pointerY,
    viewportW,
    viewportH,
    imgW,
    imgH,
    rotationDeg,
    fitScale,
  } = params;
  const { minScale, maxScale } = computeScaleBounds(fitScale);
  const safeCurrent = Math.max(minScale, Number.isFinite(scale) ? scale : fitScale);
  const clampedScale = Math.max(minScale, Math.min(maxScale, nextScale));
  const ratio = clampedScale / safeCurrent;
  const dx = pointerX - viewportW / 2;
  const dy = pointerY - viewportH / 2;
  const rawPanX = dx - (dx - panX) * ratio;
  const rawPanY = dy - (dy - panY) * ratio;
  const clamped = clampViewerPan({
    panX: rawPanX,
    panY: rawPanY,
    scale: clampedScale,
    viewportW,
    viewportH,
    imgW,
    imgH,
    rotationDeg,
  });
  return {
    scale: clampedScale,
    panX: clamped.panX,
    panY: clamped.panY,
  };
}
