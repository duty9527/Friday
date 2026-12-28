import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clampViewerPan,
  computeEffectiveImageDims,
  computeFitScale,
  computeScaleBounds,
  normalizeRotationDeg,
  zoomViewerAtPoint,
} from '../src/web/shared/photo-viewer.js';

test('normalizeRotationDeg and computeEffectiveImageDims handle 90-degree increments cleanly', () => {
  assert.equal(normalizeRotationDeg(0), 0);
  assert.equal(normalizeRotationDeg(90), 90);
  assert.equal(normalizeRotationDeg(270), 270);
  assert.equal(normalizeRotationDeg(-90), 270);
  assert.equal(normalizeRotationDeg(450), 90);

  assert.deepEqual(computeEffectiveImageDims(4000, 3000, 0), { width: 4000, height: 3000 });
  assert.deepEqual(computeEffectiveImageDims(4000, 3000, 90), { width: 3000, height: 4000 });
  assert.deepEqual(computeEffectiveImageDims(4000, 3000, 180), { width: 4000, height: 3000 });
  assert.deepEqual(computeEffectiveImageDims(4000, 3000, 270), { width: 3000, height: 4000 });
});

test('computeFitScale fits oversized photos and avoids upscaling tiny images past 1x', () => {
  const fitTall = computeFitScale(1440, 900, 1080, 2400, 0, 24);
  assert.ok(Math.abs(fitTall - (852 / 2400)) < 1e-6);

  const fitRotated = computeFitScale(1440, 900, 1080, 2400, 90, 24);
  assert.ok(Math.abs(fitRotated - (1392 / 2400)) < 1e-6);

  const fitTiny = computeFitScale(1440, 900, 320, 240, 0, 24);
  assert.equal(fitTiny, 1);
});

test('clampViewerPan centers smaller-than-viewport images and clamps overflow cleanly', () => {
  const centered = clampViewerPan({
    panX: 120,
    panY: -80,
    scale: 0.2,
    viewportW: 1000,
    viewportH: 800,
    imgW: 2000,
    imgH: 1000,
    rotationDeg: 0,
  });
  assert.deepEqual(centered, { panX: 0, panY: 0 });

  const clamped = clampViewerPan({
    panX: 999,
    panY: -999,
    scale: 1,
    viewportW: 1000,
    viewportH: 800,
    imgW: 2000,
    imgH: 1200,
    rotationDeg: 0,
  });
  assert.deepEqual(clamped, { panX: 500, panY: -200 });
});

test('zoomViewerAtPoint anchors pointer pixel and respects scale bounds', () => {
  const fit = computeFitScale(1000, 800, 4000, 2000, 0, 24);
  const { minScale, maxScale } = computeScaleBounds(fit);
  assert.ok(minScale <= 0.1);
  assert.ok(maxScale >= 8);

  // Zoom 2x around pointer at (700, 500) -> viewport center is (500, 400), offset = (+200, +100)
  const z = zoomViewerAtPoint({
    scale: 1,
    panX: 0,
    panY: 0,
    nextScale: 2,
    pointerX: 700,
    pointerY: 500,
    viewportW: 1000,
    viewportH: 800,
    imgW: 4000,
    imgH: 2000,
    rotationDeg: 0,
    fitScale: fit,
  });
  assert.equal(z.scale, 2);
  // Before zoom: image point under (700,500) is (+200, +100). After 2x zoom: center shifts by (-200, -100) so point stays under (700,500)
  assert.equal(z.panX, -200);
  assert.equal(z.panY, -100);

  // Overshooting maxScale clamps cleanly
  const capped = zoomViewerAtPoint({
    scale: 2,
    panX: 0,
    panY: 0,
    nextScale: 999,
    pointerX: 500,
    pointerY: 400,
    viewportW: 1000,
    viewportH: 800,
    imgW: 4000,
    imgH: 2000,
    rotationDeg: 0,
    fitScale: fit,
  });
  assert.equal(capped.scale, maxScale);
});
