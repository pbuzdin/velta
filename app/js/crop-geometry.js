// crop-geometry.js — the selection math of the image cropper (chat-view.js
// openImageCropper). Pure functions over canvas coordinates, so the corners
// are tested by behaviour here instead of by reading chat-view's source.

/** The corners that get a handle, in DOM order. */
export const CROP_CORNERS = ["nw", "ne", "sw", "se"];

/** A selection smaller than this, on either side, is an accidental tap. */
export const CROP_MIN_SIZE = 12;

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

/** Where the handle of `corner` sits for selection `box`. */
export function cropCornerPoint(box, corner) {
  return {
    x: corner.includes("w") ? box.x : box.x + box.w,
    y: corner.startsWith("n") ? box.y : box.y + box.h,
  };
}

/** Move `box` by (dx, dy); the selection stays inside the canvas. */
export function moveCropBox(box, dx, dy, canvasW, canvasH) {
  return {
    x: clamp(box.x + dx, 0, canvasW - box.w),
    y: clamp(box.y + dy, 0, canvasH - box.h),
    w: box.w,
    h: box.h,
  };
}

/**
 * Drag `corner` of `box` to the canvas point (px, py), clamped to the canvas.
 * The opposite corner stays where it is and clamps the dragged edge, so the
 * selection shrinks instead of flipping when the pointer goes past it.
 */
export function resizeCropBox(box, corner, px, py, canvasW, canvasH) {
  const x2 = clamp(px, 0, canvasW);
  const y2 = clamp(py, 0, canvasH);
  const west = corner.includes("w");
  const north = corner.startsWith("n");
  const east = west ? box.x + box.w : Math.max(x2, box.x);
  const south = north ? box.y + box.h : Math.max(y2, box.y);
  const x = west ? Math.min(x2, east) : box.x;
  const y = north ? Math.min(y2, south) : box.y;
  return { x, y, w: east - x, h: south - y };
}

/** A new selection from (ax, ay) to (bx, by), both clamped to the canvas. */
export function cropBoxBetween(ax, ay, bx, by, canvasW, canvasH) {
  const x1 = clamp(ax, 0, canvasW);
  const y1 = clamp(ay, 0, canvasH);
  const x2 = clamp(bx, 0, canvasW);
  const y2 = clamp(by, 0, canvasH);
  return { x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) };
}
