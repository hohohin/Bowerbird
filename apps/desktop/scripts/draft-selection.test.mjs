import assert from "node:assert/strict";
import test from "node:test";
import { appendDraftLassoPoint, combineDraftSelection, createDraftLasso, DRAFT_SELECTION_MAX_POINTS, DRAFT_SELECTION_MAX_RUNS, draftSelectionBounds,
  draftSelectionContains, draftSelectionFeatherBounds, draftSelectionFeatherMask, draftSelectionMask, draftSelectionSvgPath,
  draftSelectionToLayer, invertDraftSelection } from "../src/lib/draftSelection.ts";
import { draftWandSelection } from "../src/lib/draftWand.ts";

const p = (x, y) => ({ x, y });
const concave = () => createDraftLasso([p(1, 1), p(7, 1), p(7, 3), p(3, 3), p(3, 7), p(1, 7)]);
function assertMaskMatches(selection, bounds) {
  const mask = draftSelectionMask(selection, bounds);
  for (let y = 0; y < bounds.height; y++) for (let x = 0; x < bounds.width; x++) {
    assert.equal(mask[y * bounds.width + x], draftSelectionContains(selection, bounds.x + x + .5, bounds.y + y + .5) ? 255 : 0, `mask at ${x},${y}`);
  }
  return mask;
}

test("legacy rectangular selections retain fractional half-open pixel-centre semantics", () => {
  const rect = { x: -.5, y: 1.5, width: 4, height: 3 };
  assert.deepEqual(draftSelectionBounds(rect), rect);
  assert.equal(draftSelectionContains(rect, -.5, 1.5), true);
  assert.equal(draftSelectionContains(rect, 3.5, 2), false);
  assert.equal(draftSelectionContains(rect, 0, 4.5), false);
  assert.equal(assertMaskMatches(rect, { x: -2, y: -1, width: 8, height: 8 }).filter(value => value === 255).length, 12);
  assert.throws(() => draftSelectionMask(rect, { x: 0, y: 0, width: 4097, height: 1 }));
  assert.throws(() => draftSelectionMask(rect, { x: .5, y: 0, width: 1, height: 1 }));
});

test("concave and self-crossing paths use actual even-odd interiors, never their bounding box", () => {
  const lasso = concave();
  assert.deepEqual(draftSelectionBounds(lasso), { x: 1, y: 1, width: 6, height: 6 });
  assert.equal(draftSelectionContains(lasso, 2, 5), true);
  assert.equal(draftSelectionContains(lasso, 5, 5), false);
  assert.equal(assertMaskMatches(lasso, { x: 0, y: 0, width: 9, height: 9 }).filter(Boolean).length, 20);
  const bow = createDraftLasso([p(1, 1), p(7, 7), p(1, 7), p(7, 1)]);
  assert.ok(bow, "zero signed area must not reject a self-crossing lasso");
  assert.equal(draftSelectionContains(bow, 4, 2), true);
  assert.equal(draftSelectionContains(bow, 1.5, 4), false);
  assertMaskMatches(bow, { x: -1, y: -1, width: 11, height: 11 });
  const twice = createDraftLasso([p(1, 1), p(7, 1), p(7, 7), p(1, 7), p(1, 1), p(7, 1), p(7, 7), p(1, 7)]);
  assert.equal(draftSelectionContains(twice, 4, 4), false, "a twice-traced contour cancels under even-odd");
  assert.equal(assertMaskMatches(twice, { x: 0, y: 0, width: 9, height: 9 }).some(Boolean), false);
});

test("empty gestures and collinear lines cancel while closure and inputs remain immutable", () => {
  for (const points of [[], [p(2, 2)], [p(0, 0), p(8, 8)], [p(0, 0), p(4, 4), p(8, 8), p(0, 0)], [p(NaN, 2)]]) assert.equal(createDraftLasso(points), null);
  const points = [p(1, 1), p(1, 1), p(7, 1), p(4, 7), p(1, 1)];
  const saved = structuredClone(points), lasso = createDraftLasso(points);
  assert.deepEqual(points, saved); assert.equal(lasso.points.length, 3);
  points[0].x = 999;
  assert.equal(lasso.points[0].x, 1, "closed selection owns its samples");
  assert.equal(draftSelectionSvgPath(lasso), "M1 1 L7 1 L4 7 Z");
});

test("long gestures cap sample/path size while retaining their origin and terminal sample", () => {
  let samples = [];
  for (let index = 0; index < 12000; index++) {
    samples = appendDraftLassoPoint(samples, p(index, Math.sin(index / 40) * 200));
    assert.ok(samples.length <= DRAFT_SELECTION_MAX_POINTS);
  }
  assert.deepEqual(samples[0], p(0, 0)); assert.equal(samples.at(-1).x, 11999);
  const before = structuredClone(samples);
  appendDraftLassoPoint(samples, p(13000, 100));
  assert.deepEqual(samples, before, "sampling does not mutate a previous preview array");
  const large = Array.from({ length: 12000 }, (_, index) => p(index, Math.sin(index / 40) * 200));
  const selection = createDraftLasso(large);
  assert.equal(selection.points.length, DRAFT_SELECTION_MAX_POINTS);
  assert.equal(selection.points.at(-1).x, 11999);
  assert.equal((draftSelectionSvgPath(selection).match(/L/g) ?? []).length, DRAFT_SELECTION_MAX_POINTS - 1);
});

test("document selection maps through translated/non-uniformly scaled layers without clamping vertices", () => {
  const selection = createDraftLasso([p(8, -4), p(16, -4), p(16, -1), p(12, -1), p(12, 3), p(8, 3)]);
  const layer = { x: 10, y: -3, width: 8, height: 4, canvas: { width: 32, height: 24 } };
  const local = draftSelectionToLayer(selection, layer);
  assert.deepEqual(draftSelectionBounds(local), { x: -8, y: -6, width: 32, height: 42 });
  assert.deepEqual(local.points[0], p(-8, -6));
  assertMaskMatches(local, { x: 0, y: 0, width: 32, height: 24 });
  assert.equal(draftSelectionContains(local, 4, 20), true);
  assert.equal(draftSelectionContains(local, 20, 20), false);
  assert.deepEqual(draftSelectionToLayer({ x: 8, y: -4, width: 8, height: 7 }, layer), { x: -8, y: -6, width: 32, height: 42 });
});


test("add is a true union with disconnected islands and subtract preserves holes", () => {
  const a = { x: 1, y: 1, width: 8, height: 8 }, b = { x: 5, y: 3, width: 8, height: 4 };
  const saved = structuredClone(a), union = combineDraftSelection(a, b, "add");
  assert.deepEqual(a, saved);
  const expected = (x, y) => draftSelectionContains(a, x, y) || draftSelectionContains(b, x, y);
  const mask = assertMaskMatches(union, { x: 0, y: 0, width: 16, height: 12 });
  for (let y = 0; y < 12; y++) for (let x = 0; x < 16; x++) assert.equal(mask[y * 16 + x] > 0, expected(x + .5, y + .5));
  assert.equal(draftSelectionContains(union, 7, 4), true, "overlap remains selected rather than XOR");
  const island = combineDraftSelection(union, { x: 20, y: 2, width: 2, height: 3 }, "add");
  assert.equal(draftSelectionContains(island, 21, 3), true);
  assert.equal(draftSelectionContains(island, 17, 3), false);
  const holed = combineDraftSelection(island, { x: 3, y: 3, width: 3, height: 3 }, "subtract");
  assert.equal(draftSelectionContains(holed, 4, 4), false); assert.equal(draftSelectionContains(holed, 2, 4), true);
  assert.equal(draftSelectionContains(holed, 21, 3), true);
  const restored = combineDraftSelection(holed, { x: 3, y: 3, width: 3, height: 3 }, "add");
  assert.deepEqual(draftSelectionMask(restored, { x: 0, y: 0, width: 24, height: 12 }), draftSelectionMask(island, { x: 0, y: 0, width: 24, height: 12 }));
});

test("rectangle/lasso combinations use actual interiors and expose an explicit empty selection", () => {
  const lasso = concave(), rect = { x: 2, y: 2, width: 4, height: 4 }, bounds = { x: 0, y: 0, width: 9, height: 9 };
  for (const mode of ["add", "subtract"]) {
    const result = combineDraftSelection(lasso, rect, mode, bounds), mask = assertMaskMatches(result, bounds);
    for (let y = 0; y < 9; y++) for (let x = 0; x < 9; x++) {
      const a = draftSelectionContains(lasso, x + .5, y + .5), b = draftSelectionContains(rect, x + .5, y + .5);
      assert.equal(mask[y * 9 + x] > 0, mode === "add" ? a || b : a && !b);
    }
  }
  const empty = combineDraftSelection(lasso, bounds, "subtract", bounds);
  assert.ok(empty, "no selected pixels is not the unrestricted null state");
  assert.equal(empty.width, 0); assert.equal(empty.height, 0);
  assert.equal(draftSelectionSvgPath(empty), ""); assert.equal(draftSelectionMask(empty, bounds).some(Boolean), false);
  assert.equal(draftSelectionContains(empty, 1, 1), false);
  assert.equal(combineDraftSelection(null, rect, "add"), rect);
  assert.ok(combineDraftSelection(null, rect, "subtract"));
  assert.equal(combineDraftSelection(lasso, null, "add"), lasso);
  assert.equal(combineDraftSelection(lasso, rect, "replace"), rect);
  assert.equal(combineDraftSelection(lasso, null, "replace"), null);
});

test("combined contours map to layer pixels and omit every internal scanline edge", () => {
  const outer = { x: 2, y: 2, width: 8, height: 6 }, hole = { x: 4, y: 3, width: 2, height: 2 };
  const selection = combineDraftSelection(outer, hole, "subtract");
  const saved = structuredClone(selection);
  const local = draftSelectionToLayer(selection, { x: 1, y: -1, width: 10, height: 10, canvas: { width: 20, height: 30 } });
  assert.deepEqual(draftSelectionBounds(local), { x: 2, y: 9, width: 16, height: 18 });
  assert.equal(draftSelectionContains(local, 8, 15), false);
  assert.equal(draftSelectionContains(local, 4, 15), true);
  assertMaskMatches(local, { x: 0, y: 0, width: 25, height: 30 });
  assert.deepEqual(selection, saved, "coordinate mapping does not mutate original region");
  const path = draftSelectionSvgPath(selection);
  assert.equal((path.match(/M/g) ?? []).length, 2, "rectangle with a rectangular hole has two continuous contours");
  assert.equal((path.match(/Z/g) ?? []).length, 2, "each contour closes without resetting its dash phase");
  assert.equal((path.match(/[HV]/g) ?? []).length, 6, "collinear scanline steps collapse into the eight sides, with each final side closed by Z");
  assert.equal(path.includes("M2 4 H10"), false, "middle scanline is not drawn across a selected region");
});

test("combination work is bounded by the document and region complexity budget", () => {
  const huge = { x: -1e9, y: -1e9, width: 2e9, height: 2e9 }, bounds = { x: 0, y: 0, width: 4096, height: 4096 };
  const cut = { x: 1000, y: 1000, width: 2000, height: 2000 }, result = combineDraftSelection(huge, cut, "subtract", bounds);
  assert.deepEqual(draftSelectionBounds(result), bounds);
  assert.ok(result.region.rows.length <= 4096);
  assert.equal(draftSelectionContains(result, 2000, 2000), false);
  assert.equal(draftSelectionContains(result, 500, 500), true);
  assert.throws(() => combineDraftSelection(huge, cut, "add"), /选区像素范围无效/);
  const row = Array.from({ length: 2048 }, (_, index) => index * 2);
  const complicated = { ...bounds, region: { x: 0, y: 0, pixelWidth: 1, pixelHeight: 1,
    rows: Array.from({ length: DRAFT_SELECTION_MAX_RUNS / 1024 + 1 }, () => row) } };
  assert.throws(() => combineDraftSelection(complicated, { x: 0, y: 4095, width: 1, height: 1 }, "add", bounds), /选区轮廓过于复杂/);
});


test("inverse is the bounded complement, including none/empty/full and out-of-canvas selections", () => {
  const bounds = { x: 0, y: 0, width: 12, height: 10 };
  const none = invertDraftSelection(null, bounds), empty = invertDraftSelection(none, bounds);
  assert.equal(draftSelectionMask(none, bounds).every(value => value === 255), true);
  assert.ok(empty); assert.equal(draftSelectionMask(empty, bounds).some(Boolean), false);
  assert.equal(draftSelectionSvgPath(empty), "");
  assert.deepEqual(draftSelectionMask(invertDraftSelection(empty, bounds), bounds), draftSelectionMask(none, bounds));
  const polygon = createDraftLasso([p(-4, -4), p(7, -4), p(7, 3), p(3, 3), p(3, 14), p(-4, 14)]);
  const original = structuredClone(polygon), inverse = invertDraftSelection(polygon, bounds);
  const sourceMask = draftSelectionMask(polygon, bounds), inverseMask = assertMaskMatches(inverse, bounds);
  assert.deepEqual(inverseMask, sourceMask.map(value => 255 - value));
  assert.deepEqual(draftSelectionMask(invertDraftSelection(inverse, bounds), bounds), sourceMask, "double inversion restores every in-canvas pixel");
  assert.equal(draftSelectionContains(inverse, -1, 2), false); assert.equal(draftSelectionContains(inverse, 13, 2), false);
  assert.deepEqual(polygon, original); assert.deepEqual(bounds, { x: 0, y: 0, width: 12, height: 10 });
  assert.throws(() => invertDraftSelection(null, { ...bounds, width: 4097 }), /选区像素范围无效/);
});

test("continuous contours keep diagonal selected contacts separate and close islands and holes", () => {
  const bounds = { x: 0, y: 0, width: 10, height: 10 };
  let islands = combineDraftSelection({ x: 1, y: 1, width: 2, height: 2 }, { x: 3, y: 3, width: 2, height: 2 }, "add", bounds);
  islands = combineDraftSelection(islands, { x: 7, y: 1, width: 2, height: 2 }, "add", bounds);
  const saved = structuredClone(islands), path = draftSelectionSvgPath(islands);
  assert.equal((path.match(/M/g) ?? []).length, 3, "point contact does not join the two selected islands");
  assert.equal((path.match(/Z/g) ?? []).length, 3);
  assert.equal((path.match(/[HV]/g) ?? []).length, 9, "each rectangle uses three continuous sides and closure");
  assert.equal(draftSelectionSvgPath(islands), path, "cached outline remains stable");
  assert.deepEqual(islands, saved, "tracing does not consume or modify source spans");
  const complement = invertDraftSelection(islands, bounds), inversePath = draftSelectionSvgPath(complement);
  assert.equal((inversePath.match(/M/g) ?? []).length, (inversePath.match(/Z/g) ?? []).length, "touching hole contours still close");
  assert.deepEqual(draftSelectionMask(invertDraftSelection(complement, bounds), bounds), draftSelectionMask(islands, bounds));
  const full = invertDraftSelection(null, { x: 0, y: 0, width: 4096, height: 4096 });
  assert.equal((draftSelectionSvgPath(full).match(/[MHVZ]/g) ?? []).length, 5, "4096 scanlines collapse to one four-sided closed path");
});


test("contour tracing handles the region budget as 65,536 disconnected pixel islands", () => {
  const row = Array.from({ length: 512 }, (_, index) => index);
  const selection = { x: 0, y: 0, width: 511, height: 511,
    region: { x: 0, y: 0, pixelWidth: 1, pixelHeight: 1,
      rows: Array.from({ length: 511 }, (_, y) => y % 2 ? [] : row) } };
  const path = draftSelectionSvgPath(selection);
  assert.equal((path.match(/M/g) ?? []).length, DRAFT_SELECTION_MAX_RUNS);
  assert.equal((path.match(/Z/g) ?? []).length, DRAFT_SELECTION_MAX_RUNS);
  assert.equal((path.match(/[HV]/g) ?? []).length, DRAFT_SELECTION_MAX_RUNS * 3);
  assert.equal(draftSelectionSvgPath(selection), path, "maximum-complexity outlines are cached");
});

test("wand uses four-neighbour connectivity and the maximum difference across all RGBA channels", () => {
  const width = 6, height = 4, data = new Uint8ClampedArray(width * height * 4).fill(255), image = { width, height, data };
  const seedColor = [90, 80, 70, 120], set = (x, y, rgba) => data.set(rgba, (y * width + x) * 4);
  set(1, 1, seedColor);
  set(1, 0, [122, 48, 102, 88]); // Equal to tolerance in every channel.
  set(0, 1, [123, 80, 70, 120]); // One channel above tolerance.
  set(2, 1, [90, 80, 70, 153]); // Alpha above tolerance even though RGB matches.
  set(2, 2, seedColor); // Diagonal but disconnected.
  set(5, 3, seedColor);
  const connected = draftWandSelection(image, 1.4, 1.9);
  assert.deepEqual(connected.region.rows, [[1, 2], [1, 2]]);
  assert.deepEqual(draftSelectionBounds(connected), { x: 1, y: 0, width: 1, height: 2 });
  const all = draftWandSelection(image, 1, 1, { tolerance: 32, contiguous: false });
  assert.deepEqual(all.region.rows, [[1, 2], [1, 2], [2, 3], [5, 6]]);
  const exact = draftWandSelection(image, 1, 1, { tolerance: 0 });
  assert.deepEqual(draftSelectionBounds(exact), { x: 1, y: 1, width: 1, height: 1 });
  const every = draftWandSelection(image, 1, 1, { tolerance: 255 });
  assert.equal(draftSelectionMask(every, { x: 0, y: 0, width, height }).every(value => value === 255), true);
  assert.equal(draftWandSelection(image, width, 0), null);
  assert.equal(draftWandSelection(image, -0.1, 0), null);
  assert.equal(draftWandSelection(image, 0, NaN), null);
  assert.throws(() => draftWandSelection(image, 0, 0, { tolerance: 256 }), /魔棒容差/);
  assert.throws(() => draftWandSelection({ ...image, height: 2 }, 0, 0), /魔棒取样范围/);
  const inside = (x, y) => x + y >= 3 && x + y <= 5;
  assert.equal(draftWandSelection(image, 1, 1, { tolerance: 255, inside }), null);
  const clipped = draftWandSelection(image, 3, 1, { tolerance: 255, inside });
  const mask = draftSelectionMask(clipped, { x: 0, y: 0, width, height });
  assert.equal(mask.every((value, index) => value === (inside(index % width, Math.floor(index / width)) ? 255 : 0)), true);
});

test("wand normalises scanline discovery order and enforces the run budget for both modes", () => {
  const image = (width, height, selected) => {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data[(y * width + x) * 4 + 3] = selected(x, y) ? 255 : 0;
    return { width, height, data };
  };
  const comb = (x, y) => y === 2 || x % 2 === 0;
  const shape = image(8, 5, comb);
  const connected = draftWandSelection(shape, 6, 1, { tolerance: 0 });
  assert.deepEqual(connected.region.rows, draftWandSelection(shape, 6, 1, { tolerance: 0, contiguous: false }).region.rows);
  assert.deepEqual(connected.region.rows[0], [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(draftSelectionContains(connected, 3.5, 1.5), false);
  assert.throws(() => draftWandSelection(image(513, 257, comb), 0, 2), /选区轮廓过于复杂/);
  const checker = (x, y) => (x + y) % 2 === 0;
  const atLimit = draftWandSelection(image(512, 256, checker), 0, 0, { contiguous: false });
  assert.equal(atLimit.region.rows.reduce((total, row) => total + row.length / 2, 0), DRAFT_SELECTION_MAX_RUNS);
  assert.throws(() => draftWandSelection(image(512, 257, checker), 0, 0, { contiguous: false }), /选区轮廓过于复杂/);
});

test("wand scanline overlaps match a four-neighbour pixel reference around corners and holes", () => {
  const width = 17, height = 11, bounds = { x: 0, y: 0, width, height };
  let state = 0x728243a1;
  for (let sample = 0; sample < 40; sample++) {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
      data[i * 4 + 3] = (state >>> 0) % 100 < 63 ? 255 : 0;
    }
    const seed = (state >>> 0) % (width * height), alpha = data[seed * 4 + 3];
    const queue = [seed], expected = new Uint8Array(width * height);
    expected[seed] = 255;
    for (let i = 0; i < queue.length; i++) {
      const pixel = queue[i], column = pixel % width;
      const neighbours = [column ? pixel - 1 : -1, column + 1 < width ? pixel + 1 : -1, pixel - width, pixel + width];
      for (const next of neighbours) {
        if (next < 0 || next >= expected.length || expected[next] || data[next * 4 + 3] !== alpha) continue;
        expected[next] = 255;
        queue.push(next);
      }
    }
    const selection = draftWandSelection({ width, height, data }, seed % width, Math.floor(seed / width), { tolerance: 0 });
    assert.deepEqual(draftSelectionMask(selection, bounds), expected);
  }
});

function assertFeatherTiles(selection, bounds, mask) {
  for (let y = 0; y < bounds.height; y += 128) for (let x = 0; x < bounds.width; x += 128) {
    const tile = { x: bounds.x + x, y: bounds.y + y, width: Math.min(128, bounds.width - x), height: Math.min(128, bounds.height - y) };
    const computed = draftSelectionFeatherMask(selection, tile);
    for (let row = 0; row < tile.height; row++) {
      const wholeRow = (y + row) * bounds.width + x, tileRow = row * tile.width;
      assert.deepEqual(computed.subarray(tileRow, tileRow + tile.width), mask.subarray(wholeRow, wholeRow + tile.width));
    }
  }
}

test("feather softens an edge and a hole identically across horizontal and vertical 128px tile seams", () => {
  const bounds = { x: 0, y: 0, width: 337, height: 283 };
  const outer = { x: 121, y: 29, width: 192, height: 228, feather: 18 };
  const hole = { x: 180, y: 111, width: 66, height: 74 };
  const selection = combineDraftSelection(outer, hole, "subtract", bounds);
  const hard = draftSelectionMask(selection, bounds), mask = draftSelectionFeatherMask(selection, bounds);
  const at = (x, y) => mask[y * bounds.width + x];
  assert.deepEqual(draftSelectionFeatherMask(selection, bounds, 0), hard);
  assert.ok(0 < at(117, 80) && at(117, 80) < 128 && at(124, 80) > 128 && at(124, 80) < 255);
  assert.equal(at(260, 80), 255);
  assert.equal(at(213, 149), 0);
  assert.ok(at(238, 150) > 0 && at(238, 150) < 128);
  assert.equal(draftSelectionSvgPath(selection), draftSelectionSvgPath({ ...selection, feather: 0 }));
  assert.deepEqual(draftSelectionFeatherBounds(selection), { x: 94, y: 2, width: 246, height: 282 });
  assert.equal(invertDraftSelection(selection, bounds).feather, 18);
  assertFeatherTiles(selection, bounds, mask);
});

test("feather supports the full 4096 side, keeps explicit empty selections, and validates radius limits", () => {
  const bounds = { x: 0, y: 0, width: 4096, height: 3 };
  const edge = { x: 3584, y: -200, width: 512, height: 403, feather: 100 };
  const mask = draftSelectionFeatherMask(edge, bounds);
  assert.equal(mask.length, bounds.width * bounds.height);
  assert.equal(mask[3400], 0);
  assert.ok(mask[3580] > 0 && mask[3580] < 128);
  assert.equal(mask[3840], 255);
  assert.ok(mask[4095] >= 128 && mask[4095] < 255);
  const empty = { ...invertDraftSelection(bounds, bounds), feather: 100 };
  assert.equal(draftSelectionFeatherMask(empty, bounds).some(Boolean), false);
  assert.deepEqual(draftSelectionFeatherBounds(empty), draftSelectionBounds(empty));
  assert.throws(() => draftSelectionFeatherMask(edge, bounds, -1), /羽化范围/);
  assert.throws(() => draftSelectionFeatherMask(edge, bounds, 100.1), /羽化范围/);
});

test("affine mapping preserves holed regions, rectangular and lasso hits through rotation, flip and unequal scale", () => {
  const documentBounds = { x: 0, y: 0, width: 50, height: 40 };
  const holed = combineDraftSelection({ x: 2, y: 3, width: 40, height: 31 }, { x: 16, y: 7, width: 11, height: 14 }, "subtract", documentBounds);
  const layer = { ...documentBounds, canvas: { width: 128, height: 100 } };
  const theta = .47, [a, b, c, d, e, f] = [-1.6 * Math.cos(theta), -1.6 * Math.sin(theta), -1.2 * Math.sin(theta), 1.2 * Math.cos(theta), 103, 52];
  const bounds = { x: 0, y: 0, width: 128, height: 100 };
  for (const selection of [holed, concave(), { x: 12, y: 4, width: 12, height: 10 }]) {
    const local = draftSelectionToLayer(selection, layer, [a, b, c, d, e, f]);
    const mask = assertMaskMatches(local, bounds);
    for (let y = 0; y < bounds.height; y++) for (let x = 0; x < bounds.width; x++) {
      const dx = x + .5 - e, dy = y + .5 - f, determinant = a * d - b * c;
      const documentX = (d * dx - c * dy) / determinant, documentY = (a * dy - b * dx) / determinant;
      assert.equal(mask[y * bounds.width + x], draftSelectionContains(selection, documentX, documentY) ? 255 : 0);
    }
    assert.ok(mask.some(Boolean));
  }
  const path = draftSelectionSvgPath(draftSelectionToLayer(holed, layer, [a, b, c, d, e, f]));
  assert.equal((path.match(/M/g) ?? []).length, 2);
  assert.equal((path.match(/Z/g) ?? []).length, 2);
  assert.throws(() => draftSelectionToLayer(holed, layer, [1, 1, 1, 1, 0, 0]), /选区变换无效/);
});

test("transformed feather stays in document pixels and its tile results equal full-rectangle sampling", () => {
  const source = { x: 5, y: 30, width: 118, height: 135, feather: 16 };
  const layer = { x: 0, y: 0, width: 200, height: 200, canvas: { width: 300, height: 300 } };
  const bounds = { x: 0, y: 0, width: 283, height: 263 };
  const transformed = draftSelectionToLayer(source, layer, [0, -1.5, -1.25, 0, 230.5, 236.5]);
  const mask = draftSelectionFeatherMask(transformed, bounds);
  assertFeatherTiles(transformed, bounds, mask);
  const docBounds = { x: 0, y: 0, width: 200, height: 200 };
  const docMask = draftSelectionFeatherMask(source, docBounds);
  // These backing centres map to document pixel centres despite the unequal scales.
  for (const y of [93, 96, 120, 138, 177, 228]) {
    const x = 107, docX = (236.5 - y - .5) / 1.5, docY = (230.5 - x - .5) / 1.25;
    const left = Math.floor(docX - .5), top = Math.floor(docY - .5), fraction = docX - .5 - left;
    const expected = Math.round(docMask[top * docBounds.width + left] * (1 - fraction)
      + docMask[top * docBounds.width + left + 1] * fraction);
    assert.equal(mask[y * bounds.width + x], expected);
  }
});
