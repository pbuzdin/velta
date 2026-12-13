import test from "node:test";
import assert from "node:assert/strict";
import {
  CROP_CORNERS,
  CROP_MIN_SIZE,
  cropBoxBetween,
  cropCornerPoint,
  moveCropBox,
  resizeCropBox,
} from "../app/js/crop-geometry.js";

// Canvas coordinates. The canvas is 1000 x 800.
const W = 1000;
const H = 800;
const box = { x: 200, y: 100, w: 400, h: 300 }; // corners (200,100) (600,400)

test("each handle sits on its own corner of the selection", () => {
  assert.deepEqual(CROP_CORNERS.map(c => cropCornerPoint(box, c)), [
    { x: 200, y: 100 },
    { x: 600, y: 100 },
    { x: 200, y: 400 },
    { x: 600, y: 400 },
  ]);
});

test("moving keeps the size and stays inside the canvas", () => {
  assert.deepEqual(moveCropBox(box, 50, 80, W, H), { x: 250, y: 180, w: 400, h: 300 });
  // Past each edge the selection stops at the canvas, it does not leave it.
  assert.deepEqual(moveCropBox(box, -500, 0, W, H), { x: 0, y: 100, w: 400, h: 300 });
  assert.deepEqual(moveCropBox(box, 0, 5000, W, H), { x: 200, y: 500, w: 400, h: 300 });
  assert.deepEqual(moveCropBox(box, 5000, 5000, W, H), { x: 600, y: 500, w: 400, h: 300 });
  assert.equal(moveCropBox(box, 50, 80, W, H).w, box.w);
});

test("dragging a corner outwards grows the selection and leaves the opposite corner put", () => {
  assert.deepEqual(resizeCropBox(box, "se", 700, 500, W, H), { x: 200, y: 100, w: 500, h: 400 });
  assert.deepEqual(resizeCropBox(box, "nw", 100, 50, W, H), { x: 100, y: 50, w: 500, h: 350 });
  assert.deepEqual(resizeCropBox(box, "ne", 800, 60, W, H), { x: 200, y: 60, w: 600, h: 340 });
  assert.deepEqual(resizeCropBox(box, "sw", 150, 600, W, H), { x: 150, y: 100, w: 450, h: 500 });
});

test("dragging a corner inwards shrinks the selection", () => {
  assert.deepEqual(resizeCropBox(box, "se", 500, 350, W, H), { x: 200, y: 100, w: 300, h: 250 });
  assert.deepEqual(resizeCropBox(box, "nw", 300, 200, W, H), { x: 300, y: 200, w: 300, h: 200 });
});

test("dragging past the opposite corner collapses to it, it never flips", () => {
  // Far past on both axes: the selection is the opposite corner itself.
  assert.deepEqual(resizeCropBox(box, "se", 100, 20, W, H), { x: 200, y: 100, w: 0, h: 0 });
  assert.deepEqual(resizeCropBox(box, "nw", 900, 700, W, H), { x: 600, y: 400, w: 0, h: 0 });
  assert.deepEqual(resizeCropBox(box, "ne", 100, 700, W, H), { x: 200, y: 400, w: 0, h: 0 });
  // Past on one axis only: that side collapses, the other still follows.
  assert.deepEqual(resizeCropBox(box, "se", 100, 350, W, H), { x: 200, y: 100, w: 0, h: 250 });
  assert.deepEqual(resizeCropBox(box, "ne", 800, 700, W, H), { x: 200, y: 400, w: 600, h: 0 });
  assert.deepEqual(resizeCropBox(box, "sw", 900, 250, W, H), { x: 600, y: 100, w: 0, h: 150 });
  // The collapsed side is under the tap guard, so a drag like this puts
  // the original box back.
  assert.ok(resizeCropBox(box, "se", 100, 20, W, H).w < CROP_MIN_SIZE);
});

test("a corner dragged outside the canvas stops at the canvas edge", () => {
  assert.deepEqual(resizeCropBox(box, "se", 5000, 700, W, H), { x: 200, y: 100, w: 800, h: 600 });
  assert.deepEqual(resizeCropBox(box, "nw", 50, 20, W, H), { x: 50, y: 20, w: 550, h: 380 });
  assert.deepEqual(resizeCropBox(box, "ne", 5000, -5000, W, H), { x: 200, y: 0, w: 800, h: 400 });
  assert.deepEqual(resizeCropBox(box, "sw", -5000, 5000, W, H), { x: 0, y: 100, w: 600, h: 700 });
  // Past the canvas AND past the anchored edge: the anchored edge wins.
  assert.deepEqual(resizeCropBox(box, "se", 5000, -5000, W, H), { x: 200, y: 100, w: 800, h: 0 });
});

test("a selection never has a negative side, whichever corner is dragged", () => {
  for (const corner of CROP_CORNERS) {
    for (const [px, py] of [[-10, -10], [1010, -10], [-10, 810], [1010, 810], [400, 250], [0, 0], [W, H]]) {
      const out = resizeCropBox(box, corner, px, py, W, H);
      assert.ok(out.w >= 0 && out.h >= 0, `${corner} to (${px}, ${py}): ${JSON.stringify(out)}`);
      assert.ok(out.x >= 0 && out.y >= 0 && out.x + out.w <= W && out.y + out.h <= H, `${corner} stays inside`);
    }
  }
});

test("a new selection spans the two points in either direction and stays inside", () => {
  assert.deepEqual(cropBoxBetween(300, 200, 500, 450, W, H), { x: 300, y: 200, w: 200, h: 250 });
  assert.deepEqual(cropBoxBetween(500, 450, 300, 200, W, H), { x: 300, y: 200, w: 200, h: 250 });
  assert.deepEqual(cropBoxBetween(300, 200, 100, 50, W, H), { x: 100, y: 50, w: 200, h: 150 });
  assert.deepEqual(cropBoxBetween(900, 700, 5000, -5000, W, H), { x: 900, y: 0, w: 100, h: 700 });
  assert.deepEqual(cropBoxBetween(-50, -50, 5000, 5000, W, H), { x: 0, y: 0, w: W, h: H });
  assert.deepEqual(cropBoxBetween(300, 200, 300, 200, W, H), { x: 300, y: 200, w: 0, h: 0 });
});
