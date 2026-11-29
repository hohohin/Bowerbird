import { DRAFT_SELECTION_MAX_RUNS, type DraftSelection, type DraftSelectionRegion } from "./draftSelection.ts";

type WandImage = Pick<ImageData, "data" | "width" | "height">;
type WandOptions = { tolerance?: number; contiguous?: boolean; inside?: (x: number, y: number) => boolean };

/** Image-space seed with per-channel RGBA tolerance and four-neighbour connectivity. */
export function draftWandSelection(image: WandImage, x: number, y: number,
  { tolerance = 32, contiguous = true, inside }: WandOptions = {}): DraftSelection | null {
  const { data, width, height } = image;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1
    || width > 4096 || height > 4096 || data.length !== width * height * 4) throw new Error("魔棒取样范围无效");
  if (!Number.isFinite(tolerance) || tolerance < 0 || tolerance > 255) throw new Error("魔棒容差需为 0 到 255");
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= width || y >= height) return null;
  const seedX = Math.floor(x), seedY = Math.floor(y), seed = (seedY * width + seedX) * 4;
  if (inside && !inside(seedX, seedY)) return null;
  const red = data[seed], green = data[seed + 1], blue = data[seed + 2], alpha = data[seed + 3];
  const matches = (pixel: number) => {
    const i = pixel * 4;
    return Math.abs(data[i] - red) <= tolerance && Math.abs(data[i + 1] - green) <= tolerance
      && Math.abs(data[i + 2] - blue) <= tolerance && Math.abs(data[i + 3] - alpha) <= tolerance
      && (!inside || inside(pixel % width, Math.floor(pixel / width)));
  };

  const rows: number[][] = Array.from({ length: height }, () => []);
  let runs = 0, minX = width, minY = height, maxX = 0, maxY = 0;
  const record = (row: number, left: number, right: number) => {
    if (++runs > DRAFT_SELECTION_MAX_RUNS) throw new Error("选区轮廓过于复杂，请缩小范围后重试");
    rows[row].push(left, right);
    minX = Math.min(minX, left); minY = Math.min(minY, row);
    maxX = Math.max(maxX, right); maxY = Math.max(maxY, row + 1);
  };

  if (contiguous) {
    const visited = new Uint8Array(width * height), fullRows = new Uint8Array(height);
    // The stack keeps one entry per span. Remember its discovered overlap so a
    // large run does not scan the same pixels again on the parent row.
    const stack: number[] = [];
    const claim = (row: number, column: number, direction: number, parentFrom: number, parentTo: number) => {
      const offset = row * width;
      let left = column, right = column + 1;
      while (left > 0 && !visited[offset + left - 1] && matches(offset + left - 1)) left--;
      while (right < width && !visited[offset + right] && matches(offset + right)) right++;
      record(row, left, right);
      visited.fill(1, offset + left, offset + right);
      if (left === 0 && right === width) fullRows[row] = 1;
      stack.push(offset + left, offset + right, direction, parentFrom, parentTo);
      return right;
    };
    const visit = (row: number, from: number, to: number, direction: number) => {
      if (row < 0 || row >= height || fullRows[row]) return;
      const offset = row * width;
      for (let x = from; x < to;) {
        if (!visited[offset + x] && matches(offset + x)) x = claim(row, x, direction, from, to);
        else x++;
      }
    };
    claim(seedY, seedX, 0, 0, 0);
    while (stack.length) {
      const parentTo = stack.pop()!, parentFrom = stack.pop()!, direction = stack.pop()!;
      const end = stack.pop()!, start = stack.pop()!;
      const row = Math.floor(start / width), offset = row * width;
      const from = start - offset, to = end - offset;
      if (direction) {
        visit(row - direction, from, Math.min(to, parentFrom), -direction);
        visit(row - direction, Math.max(from, parentTo), to, -direction);
        visit(row + direction, from, to, direction);
      } else {
        visit(row - 1, from, to, -1);
        visit(row + 1, from, to, 1);
      }
    }
    // Discovery order follows the stack; disjoint boundaries can be sorted in place.
    for (const row of rows) if (row.length > 2) row.sort((a, b) => a - b);
  } else {
    for (let row = 0; row < height; row++) {
      const offset = row * width;
      for (let x = 0; x < width;) {
        if (!matches(offset + x)) { x++; continue; }
        const left = x++;
        while (x < width && matches(offset + x)) x++;
        record(row, left, x);
      }
    }
  }
  const region: DraftSelectionRegion = { x: 0, y: minY, pixelWidth: 1, pixelHeight: 1, rows: rows.slice(minY, maxY) };
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY, region };
}
