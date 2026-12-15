export const VECTOR_ZOOM_MIN = 0.5;
export const VECTOR_ZOOM_MAX = 5.0;
export const VECTOR_ZOOM_DOUBLE_TAP = 2.2;
export const VECTOR_ZOOM_OVERSCROLL_PAD = 28;

export interface VectorZoomPan {
  x: number;
  y: number;
}

export interface VectorZoomTransform {
  scale: number;
  pan: VectorZoomPan;
}

export interface VectorStageMetrics {
  stageW: number;
  stageH: number;
  baseW: number;
  baseH: number;
}

export function clampZoomNumber(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min;
  return Math.min(max, Math.max(min, val));
}

/**
 * Clamps pan offsets so magnified diagrams/charts can reach both left/right and top/bottom edges
 * comfortably (with breathing room) while never losing the visual offscreen.
 */
export function clampVectorZoomPan(
  x: number,
  y: number,
  scale: number,
  metrics: VectorStageMetrics
): VectorZoomPan {
  const safeScale = clampZoomNumber(scale, VECTOR_ZOOM_MIN, VECTOR_ZOOM_MAX);
  const stageW = Math.max(1, Number.isFinite(metrics.stageW) ? metrics.stageW : 360);
  const stageH = Math.max(1, Number.isFinite(metrics.stageH) ? metrics.stageH : 640);
  const baseW = metrics.baseW > 0 && Number.isFinite(metrics.baseW) ? metrics.baseW : stageW;
  const baseH = metrics.baseH > 0 && Number.isFinite(metrics.baseH) ? metrics.baseH : stageH;

  const scaledW = baseW * safeScale;
  const scaledH = baseH * safeScale;

  if (safeScale <= 1.001 && scaledW <= stageW && scaledH <= stageH) {
    return { x: 0, y: 0 };
  }

  const extraSlack = safeScale > 1.01 ? Math.min(40, (safeScale - 1) * 24) : 0;
  const maxX =
    scaledW > stageW
      ? (scaledW - stageW) / 2 + VECTOR_ZOOM_OVERSCROLL_PAD
      : extraSlack;
  const maxY =
    scaledH > stageH
      ? (scaledH - stageH) / 2 + VECTOR_ZOOM_OVERSCROLL_PAD
      : extraSlack;

  return {
    x: Number(clampZoomNumber(x, -maxX, maxX).toFixed(2)),
    y: Number(clampZoomNumber(y, -maxY, maxY).toFixed(2)),
  };
}

/**
 * Computes anchored zoom transform (used by mouse wheel, double-tap, and button zoom) so the point
 * under `(anchorX, anchorY)` stays visually stationary as scale changes.
 */
export function computeAnchoredZoomTransform(params: {
  currentScale: number;
  currentPan: VectorZoomPan;
  nextScale: number;
  anchorX: number;
  anchorY: number;
  stageCenterX: number;
  stageCenterY: number;
  metrics: VectorStageMetrics;
}): VectorZoomTransform {
  const clampedScale = clampZoomNumber(
    Number(params.nextScale.toFixed(3)),
    VECTOR_ZOOM_MIN,
    VECTOR_ZOOM_MAX
  );
  if (clampedScale <= 1) {
    return {
      scale: clampedScale,
      pan: clampVectorZoomPan(0, 0, clampedScale, params.metrics),
    };
  }
  const safeCur = Math.max(0.01, params.currentScale);
  const ratio = clampedScale / safeCur;
  const ox = params.anchorX - params.stageCenterX;
  const oy = params.anchorY - params.stageCenterY;
  const rawX = ox - (ox - params.currentPan.x) * ratio;
  const rawY = oy - (oy - params.currentPan.y) * ratio;
  return {
    scale: clampedScale,
    pan: clampVectorZoomPan(rawX, rawY, clampedScale, params.metrics),
  };
}

/**
 * Computes true two-finger pinch-to-zoom + simultaneous pan anchored to the live midpoint of the
 * two fingers relative to the stage center.
 */
export function computePinchZoomTransform(params: {
  originScale: number;
  originPan: VectorZoomPan;
  originDist: number;
  originMidX: number;
  originMidY: number;
  currentDist: number;
  currentMidX: number;
  currentMidY: number;
  stageCenterX: number;
  stageCenterY: number;
  metrics: VectorStageMetrics;
}): VectorZoomTransform {
  const safeOriginDist = Math.max(1, params.originDist);
  const nextScale = clampZoomNumber(
    Number((params.originScale * (params.currentDist / safeOriginDist)).toFixed(3)),
    VECTOR_ZOOM_MIN,
    VECTOR_ZOOM_MAX
  );
  if (nextScale <= 1) {
    return {
      scale: nextScale,
      pan: clampVectorZoomPan(0, 0, nextScale, params.metrics),
    };
  }
  const safeOriginScale = Math.max(0.01, params.originScale);
  const ratio = nextScale / safeOriginScale;
  const ox = params.originMidX - params.stageCenterX;
  const oy = params.originMidY - params.stageCenterY;
  const nx = params.currentMidX - params.stageCenterX;
  const ny = params.currentMidY - params.stageCenterY;
  const rawX = nx - (ox - params.originPan.x) * ratio;
  const rawY = ny - (oy - params.originPan.y) * ratio;
  return {
    scale: nextScale,
    pan: clampVectorZoomPan(rawX, rawY, nextScale, params.metrics),
  };
}

/**
 * Returns whether single-finger drag panning is currently meaningful for the given scale & metrics.
 */
export function canPanVectorContent(scale: number, metrics: VectorStageMetrics): boolean {
  if (scale > 1.01) return true;
  const stageW = Math.max(1, metrics.stageW || 360);
  const stageH = Math.max(1, metrics.stageH || 640);
  return metrics.baseW * scale > stageW + 1 || metrics.baseH * scale > stageH + 1;
}
