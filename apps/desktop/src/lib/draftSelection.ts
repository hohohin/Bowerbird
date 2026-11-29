export type DraftSelectionPoint = { x: number; y: number };
export type DraftSelectionBounds = { x: number; y: number; width: number; height: number };
/** Coordinates are document pixels until draftSelectionToLayer maps them to backing pixels. */
export type DraftSelectionRegion = {
  x: number; y: number; pixelWidth: number; pixelHeight: number;
  /** Sorted half-open [left,right] pairs in grid coordinates; disjoint within each row. */
  rows: readonly (readonly number[])[];
};
/** Canvas affine convention: x' = a*x + c*y + e, y' = b*x + d*y + f. */
type DraftSelectionTransform = readonly [a: number, b: number, c: number, d: number, e: number, f: number];
type DraftSelectionProjection = {
  source: DraftSelection;
  toLayer: DraftSelectionTransform;
  toDocument: DraftSelectionTransform;
};
export type DraftSelection = DraftSelectionBounds & {
  points?: readonly DraftSelectionPoint[];
  region?: DraftSelectionRegion;
  feather?: number;
  /** Present on backing-space selections that still need their document-space shape or distance. */
  projection?: DraftSelectionProjection;
};
export type DraftSelectionMode = "replace" | "add" | "subtract";
export const DRAFT_SELECTION_MAX_POINTS = 2048;
export const DRAFT_SELECTION_MAX_RUNS = 65536;
const MAX_SELECTION_SIDE = 4096;
const MAX_FEATHER = 100;
const regionOutlines = new WeakMap<DraftSelectionRegion, string>();

const finitePoint = (point: DraftSelectionPoint) => Number.isFinite(point.x) && Number.isFinite(point.y);
const samePoint = (a: DraftSelectionPoint, b: DraftSelectionPoint) => Math.hypot(a.x - b.x, a.y - b.y) < 0.000001;

function boundedPoints(points: readonly DraftSelectionPoint[]): readonly DraftSelectionPoint[] {
  if (points.length <= DRAFT_SELECTION_MAX_POINTS) return points;
  const step = (points.length - 1) / (DRAFT_SELECTION_MAX_POINTS - 1);
  return Array.from({ length: DRAFT_SELECTION_MAX_POINTS }, (_, index) => points[Math.round(index * step)]);
}

/** Sampling is transient: keep the first/current point and thin long gestures before paths grow large. */
export function appendDraftLassoPoint(points: readonly DraftSelectionPoint[], point: DraftSelectionPoint, minDistance = 1): DraftSelectionPoint[] {
  const previous = points[points.length - 1];
  if (!finitePoint(point) || (previous && Math.hypot(point.x - previous.x, point.y - previous.y) < Math.max(0, minDistance))) return points as DraftSelectionPoint[];
  const next = points.length >= DRAFT_SELECTION_MAX_POINTS ? boundedPoints(points).filter((_, index) => index % 2 === 0) : [...points];
  if (points.length >= DRAFT_SELECTION_MAX_POINTS && previous && !samePoint(next[next.length - 1], previous)) next.push({ ...previous });
  next.push({ x: point.x, y: point.y });
  return next;
}

export function draftSelectionBounds(selection: DraftSelection): DraftSelectionBounds {
  if (!selection.points?.length) return { x: selection.x, y: selection.y, width: selection.width, height: selection.height };
  let x = Infinity, y = Infinity, right = -Infinity, bottom = -Infinity;
  for (const point of boundedPoints(selection.points)) {
    x = Math.min(x, point.x); y = Math.min(y, point.y); right = Math.max(right, point.x); bottom = Math.max(bottom, point.y);
  }
  return { x, y, width: right - x, height: bottom - y };
}

/** Closure is implicit. A zero signed area is valid for self-crossing even-odd paths. */
export function createDraftLasso(input: readonly DraftSelectionPoint[]): DraftSelection | null {
  const points: DraftSelectionPoint[] = [];
  for (const point of boundedPoints(input)) {
    if (finitePoint(point) && (!points.length || !samePoint(points[points.length - 1], point))) points.push({ x: point.x, y: point.y });
  }
  if (points.length > 1 && samePoint(points[0], points[points.length - 1])) points.pop();
  if (points.length < 3) return null;
  const a = points[0], b = points[1], dx = b.x - a.x, dy = b.y - a.y;
  if (!points.some(point => Math.abs(dx * (point.y - a.y) - dy * (point.x - a.x)) > Math.hypot(dx, dy) * 0.000001)) return null;
  return { ...draftSelectionBounds({ x: 0, y: 0, width: 0, height: 0, points }), points };
}

function mapPoint([a, b, c, d, e, f]: DraftSelectionTransform, x: number, y: number): DraftSelectionPoint {
  return { x: a * x + c * y + e, y: b * x + d * y + f };
}

function mapBounds(bounds: DraftSelectionBounds, matrix: DraftSelectionTransform): DraftSelectionBounds {
  const { x, y, width, height } = bounds;
  const origin = mapPoint(matrix, x, y);
  if (width <= 0 || height <= 0) return { ...origin, width: 0, height: 0 };
  const [a, b, c, d] = matrix;
  return {
    x: origin.x + Math.min(0, a * width) + Math.min(0, c * height),
    y: origin.y + Math.min(0, b * width) + Math.min(0, d * height),
    width: Math.abs(a * width) + Math.abs(c * height),
    height: Math.abs(b * width) + Math.abs(d * height),
  };
}

export function draftSelectionToLayer(selection: DraftSelection, layer: {
  x: number; y: number; width: number; height: number; canvas: { width: number; height: number };
}, docToLayer?: DraftSelectionTransform): DraftSelection {
  const sx = layer.canvas.width / layer.width, sy = layer.canvas.height / layer.height;
  const toLayer: DraftSelectionTransform = docToLayer ?? [sx, 0, 0, sy, -layer.x * sx, -layer.y * sy];
  const [a, b, c, d, e, f] = toLayer;
  const determinant = a * d - b * c;
  if (!toLayer.every(Number.isFinite) || determinant === 0 || !Number.isFinite(determinant)) throw new Error("选区变换无效");
  const points = selection.points ? boundedPoints(selection.points).map(point => mapPoint(toLayer, point.x, point.y)) : undefined;
  const axisAligned = b === 0 && c === 0 && a > 0 && d > 0;
  const region = axisAligned && selection.region ? {
    ...selection.region, ...mapPoint(toLayer, selection.region.x, selection.region.y),
    pixelWidth: selection.region.pixelWidth * a, pixelHeight: selection.region.pixelHeight * d,
  } : undefined;
  const result: DraftSelection = {
    ...mapBounds(selection, toLayer),
    ...(points ? { points } : {}),
    ...(region ? { region } : {}),
    ...(selection.feather !== undefined ? { feather: selection.feather } : {}),
  };
  const preservesPixelGrid = axisAligned && a === 1 && d === 1 && Number.isInteger(e) && Number.isInteger(f);
  if (!preservesPixelGrid && (!axisAligned || (selection.feather ?? 0) > 0)) {
    result.projection = {
      source: selection, toLayer,
      toDocument: [d / determinant, -b / determinant, -c / determinant, a / determinant,
        (c * f - d * e) / determinant, (b * e - a * f) / determinant],
    };
  }
  return result;
}

function traceSelection(path: Pick<Path2D, "moveTo" | "lineTo" | "closePath" | "rect">, selection: DraftSelection) {
  if (selection.region) {
    const region = selection.region;
    region.rows.forEach((row, y) => {
      for (let index = 0; index < row.length; index += 2) path.rect(region.x + row[index] * region.pixelWidth,
        region.y + y * region.pixelHeight, (row[index + 1] - row[index]) * region.pixelWidth, region.pixelHeight);
    });
  } else if (selection.points) {
    const points = boundedPoints(selection.points);
    if (points.length < 3) return;
    path.moveTo(points[0].x, points[0].y);
    for (let index = 1; index < points.length; index++) path.lineTo(points[index].x, points[index].y);
    path.closePath();
  } else path.rect(selection.x, selection.y, Math.max(0, selection.width), Math.max(0, selection.height));
}

export function draftSelectionPath(selection: DraftSelection): Path2D {
  const path = new Path2D();
  if (selection.projection) {
    const { source, toLayer: [a, b, c, d, e, f] } = selection.projection;
    path.addPath(draftSelectionPath(source), { a, b, c, d, e, f });
  } else traceSelection(path, selection);
  return path;
}

export function draftSelectionSvgPath(selection: DraftSelection): string {
  if (selection.projection) {
    const { source, toLayer } = selection.projection;
    if (source.region) return regionOutline(source.region, toLayer);
    if (source.points) return draftSelectionSvgPath({ ...selection, projection: undefined });
    const { x, y, width, height } = source;
    const point = (x: number, y: number) => mapPoint(toLayer, x, y);
    return draftSelectionSvgPath({ ...selection, projection: undefined, points: [point(x, y),
      point(x + width, y), point(x + width, y + height), point(x, y + height)] });
  }
  if (selection.region) return regionOutline(selection.region);
  if (selection.points) {
    const points = boundedPoints(selection.points);
    return points.length >= 3 ? `${points.map((point, index) => `${index ? "L" : "M"}${point.x} ${point.y}`).join(" ")} Z` : "";
  }
  return `M${selection.x} ${selection.y} h${Math.max(0, selection.width)} v${Math.max(0, selection.height)} h${-Math.max(0, selection.width)} Z`;
}

/** Canvas naturally intersects the path with its backing store; out-of-canvas vertices stay intact. */
export function clipDraftSelection(context: CanvasRenderingContext2D, selection: DraftSelection | null): void {
  if (!selection) return;
  if (selection.projection) {
    context.clip(draftSelectionPath(selection), "evenodd");
    return;
  }
  context.beginPath(); traceSelection(context, selection); context.clip("evenodd");
}

function regionContains(region: DraftSelectionRegion, x: number, y: number): boolean {
  const row = region.rows[Math.floor((y - region.y) / region.pixelHeight)];
  if (!row) return false;
  const column = (x - region.x) / region.pixelWidth;
  // The parity of boundaries to the left is the even-odd membership of a sorted row.
  let left = 0, right = row.length;
  while (left < right) {
    const middle = (left + right) >>> 1;
    if (row[middle] <= column) left = middle + 1;
    else right = middle;
  }
  return left % 2 === 1;
}

/** Half-open edges match the scanline mask: include left/top, exclude right/bottom. */
export function draftSelectionContains(selection: DraftSelection, x: number, y: number): boolean {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  if (!selection.points && !selection.region && selection.projection) {
    const { source, toDocument } = selection.projection, point = mapPoint(toDocument, x, y);
    return draftSelectionContains(source, point.x, point.y);
  }
  if (selection.region) return regionContains(selection.region, x, y);
  if (!selection.points) return x >= selection.x && y >= selection.y && x < selection.x + selection.width && y < selection.y + selection.height;
  const points = boundedPoints(selection.points);
  let inside = false;
  for (let index = 0, previous = points.length - 1; index < points.length; previous = index++) {
    const a = points[previous], b = points[index];
    if ((a.y > y) !== (b.y > y) && x < a.x + (y - a.y) * (b.x - a.x) / (b.y - a.y)) inside = !inside;
  }
  return inside;
}

/** Binary pixel-centre mask for a bounded tile/dirty rectangle, row-major with values 0 or 255. */
export function draftSelectionMask(selection: DraftSelection, bounds: DraftSelectionBounds): Uint8Array {
  validateMaskBounds(bounds);
  return binaryMask(selection, bounds);
}

function validateMaskBounds(bounds: DraftSelectionBounds) {
  if (![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isSafeInteger)
    || bounds.width < 0 || bounds.height < 0 || bounds.width > MAX_SELECTION_SIDE || bounds.height > MAX_SELECTION_SIDE
    || !Number.isSafeInteger(bounds.x + bounds.width) || !Number.isSafeInteger(bounds.y + bounds.height)) {
    throw new Error("选区像素范围无效");
  }
}

function binaryMask(selection: DraftSelection, bounds: DraftSelectionBounds): Uint8Array {
  const mask = new Uint8Array(bounds.width * bounds.height);
  if (!selection.points && !selection.region && selection.projection) {
    const { source, toDocument: [a, b, c, d, e, f] } = selection.projection;
    for (let row = 0; row < bounds.height; row++) {
      const y = bounds.y + row + .5, offset = row * bounds.width;
      for (let column = 0; column < bounds.width; column++) {
        const x = bounds.x + column + .5;
        if (draftSelectionContains(source, a * x + c * y + e, b * x + d * y + f)) mask[offset + column] = 255;
      }
    }
    return mask;
  }
  const fill = (row: number, left: number, right: number) => {
    const start = Math.max(0, Math.ceil(left - bounds.x - 0.5));
    const end = Math.min(bounds.width, Math.ceil(right - bounds.x - 0.5));
    if (end > start) mask.fill(255, row * bounds.width + start, row * bounds.width + end);
  };
  for (let row = 0; row < bounds.height; row++) {
    const spans = selectionSpans(selection, bounds.y + row + 0.5);
    for (let index = 0; index + 1 < spans.length; index += 2) fill(row, spans[index], spans[index + 1]);
  }
  return mask;
}

function featherPadding(feather: number): number {
  if (!Number.isFinite(feather) || feather < 0 || feather > MAX_FEATHER) throw new Error("羽化范围需为 0 到 100 px");
  return Math.ceil(feather * 1.5);
}

function padBounds({ x, y, width, height }: DraftSelectionBounds, pad: number): DraftSelectionBounds {
  return { x: x - pad, y: y - pad, width: width + pad * 2, height: height + pad * 2 };
}

/** Conservative backing-space bounds include the whole feather, even after a transform. */
export function draftSelectionFeatherBounds(selection: DraftSelection, feather = selection.feather ?? 0): DraftSelectionBounds {
  const pad = featherPadding(feather);
  const sourceBounds = draftSelectionBounds(selection.projection?.source ?? selection);
  if (!pad || sourceBounds.width <= 0 || sourceBounds.height <= 0) return draftSelectionBounds(selection);
  if (!selection.projection) return padBounds(sourceBounds, pad);
  return mapBounds(padBounds(sourceBounds, pad + 1), selection.projection.toLayer);
}

function boxBlur(input: Uint8Array, output: Uint8Array, width: number, height: number, radius: number) {
  const divisor = radius * 2 + 1, rounding = radius;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let sum = 0;
    for (let x = 0; x < Math.min(width, radius); x++) sum += input[row + x];
    for (let x = 0; x < width; x++) {
      if (x + radius < width) sum += input[row + x + radius];
      if (x > radius) sum -= input[row + x - radius - 1];
      output[row + x] = (sum + rounding) / divisor;
    }
  }
  const sums = new Int32Array(width);
  for (let y = 0; y < Math.min(height, radius); y++) {
    for (let x = 0; x < width; x++) sums[x] += output[y * width + x];
  }
  for (let y = 0; y < height; y++) {
    const row = y * width;
    const added = y + radius < height, removed = y > radius;
    const addRow = (y + radius) * width, removeRow = (y - radius - 1) * width;
    for (let x = 0; x < width; x++) {
      if (added) sums[x] += output[addRow + x];
      if (removed) sums[x] -= output[removeRow + x];
      input[row + x] = (sums[x] + rounding) / divisor;
    }
  }
}

function blurSelection(selection: DraftSelection, bounds: DraftSelectionBounds, pad: number): Uint8Array {
  const padded = padBounds(bounds, pad);
  const source = binaryMask(selection, padded), scratch = new Uint8Array(source.length);
  // The three integer radii sum to the padding. No discarded sample can influence the result.
  for (let pass = 0; pass < 3; pass++) {
    const radius = Math.ceil((pad - pass) / 3);
    if (radius) boxBlur(source, scratch, padded.width, padded.height, radius);
  }
  const result = new Uint8Array(bounds.width * bounds.height);
  for (let row = 0; row < bounds.height; row++) {
    const start = (row + pad) * padded.width + pad;
    result.set(source.subarray(start, start + bounds.width), row * bounds.width);
  }
  return result;
}

/** Soft weights on the global document pixel grid so independently sampled tiles meet without seams. */
export function draftSelectionFeatherMask(selection: DraftSelection, bounds: DraftSelectionBounds, feather = selection.feather ?? 0): Uint8Array {
  validateMaskBounds(bounds);
  const pad = featherPadding(feather);
  if (!pad) return binaryMask(selection, bounds);
  const source = selection.projection?.source ?? selection, extent = draftSelectionBounds(source);
  if (!bounds.width || !bounds.height || extent.width <= 0 || extent.height <= 0) {
    return new Uint8Array(bounds.width * bounds.height);
  }
  if (!selection.projection) return blurSelection(selection, bounds, pad);
  const { toDocument } = selection.projection, [a, b, c, d, e, f] = toDocument;
  const coverage = mapBounds(bounds, toDocument), support = padBounds(extent, pad);
  // Bilinear sampling needs the neighbouring document pixel centres. Intersect the source
  // with support first so small or heavily downscaled layers don't allocate off-image masks.
  const x = Math.max(Math.floor(coverage.x - .5), Math.floor(support.x));
  const y = Math.max(Math.floor(coverage.y - .5), Math.floor(support.y));
  const width = Math.min(Math.ceil(coverage.x + coverage.width + 1.5), Math.ceil(support.x + support.width)) - x;
  const height = Math.min(Math.ceil(coverage.y + coverage.height + 1.5), Math.ceil(support.y + support.height)) - y;
  const mask = new Uint8Array(bounds.width * bounds.height);
  if (width <= 0 || height <= 0) return mask;
  const samples = blurSelection(source, { x, y, width, height }, pad);
  const sample = (column: number, row: number) =>
    column >= 0 && row >= 0 && column < width && row < height ? samples[row * width + column] : 0;
  for (let row = 0; row < bounds.height; row++) {
    const py = bounds.y + row + .5;
    for (let column = 0; column < bounds.width; column++) {
      const px = bounds.x + column + .5;
      const dx = a * px + c * py + e - .5, dy = b * px + d * py + f - .5;
      const left = Math.floor(dx) - x, top = Math.floor(dy) - y, wx = dx - Math.floor(dx), wy = dy - Math.floor(dy);
      mask[row * bounds.width + column] = Math.round((sample(left, top) * (1 - wx) + sample(left + 1, top) * wx) * (1 - wy)
        + (sample(left, top + 1) * (1 - wx) + sample(left + 1, top + 1) * wx) * wy);
    }
  }
  return mask;
}

/** Intersections at one scanline, in selection coordinates. */
function selectionSpans(selection: DraftSelection, y: number): readonly number[] {
  if (selection.region) {
    const region = selection.region, row = region.rows[Math.floor((y - region.y) / region.pixelHeight)] ?? [];
    return row.map(x => region.x + x * region.pixelWidth);
  }
  if (!selection.points) return y >= selection.y && y < selection.y + selection.height
    ? [selection.x, selection.x + Math.max(0, selection.width)] : [];
  const points = boundedPoints(selection.points), intersections: number[] = [];
  for (let index = 0, previous = points.length - 1; index < points.length; previous = index++) {
    const a = points[previous], b = points[index];
    if ((a.y > y) !== (b.y > y)) intersections.push(a.x + (y - a.y) * (b.x - a.x) / (b.y - a.y));
  }
  return intersections.sort((a, b) => a - b);
}

function combineSpans(a: readonly number[], b: readonly number[], mode: "add" | "subtract"): number[] {
  const result: number[] = [];
  if (mode === "add") {
    let ai = 0, bi = 0;
    while (ai < a.length || bi < b.length) {
      const takeA = bi >= b.length || (ai < a.length && a[ai] <= b[bi]);
      const line = takeA ? a : b, index = takeA ? ai : bi;
      const left = line[index], right = line[index + 1];
      if (result.length && left <= result[result.length - 1]) result[result.length - 1] = Math.max(right, result[result.length - 1]);
      else result.push(left, right);
      if (takeA) ai += 2; else bi += 2;
    }
  } else {
    let bi = 0;
    for (let ai = 0; ai < a.length; ai += 2) {
      let left = a[ai]; const right = a[ai + 1];
      while (bi < b.length && b[bi + 1] <= left) bi += 2;
      for (let index = bi; index < b.length && b[index] < right; index += 2) {
        if (b[index] > left) result.push(left, Math.min(right, b[index]));
        left = Math.max(left, b[index + 1]);
        if (left >= right) break;
      }
      if (left < right) result.push(left, right);
    }
  }
  return result;
}

/** Pixel-centre grid is introduced only for boolean operations; primitives retain vector edges. */
export function combineDraftSelection(current: DraftSelection | null, incoming: DraftSelection | null,
  mode: DraftSelectionMode, bounds?: DraftSelectionBounds): DraftSelection | null {
  if (mode === "replace") return incoming;
  if (!incoming) return current;
  if (!current && mode === "add") return incoming;
  const empty: DraftSelection = { x: 0, y: 0, width: 0, height: 0, region: { x: 0, y: 0, pixelWidth: 1, pixelHeight: 1, rows: [] } };
  if (!current) return incoming.feather === undefined ? empty : { ...empty, feather: incoming.feather };
  const feather = incoming.feather ?? current.feather;
  const x = Math.floor(bounds?.x ?? Math.min(current.x, incoming.x));
  const y = Math.floor(bounds?.y ?? Math.min(current.y, incoming.y));
  const right = Math.ceil(bounds ? bounds.x + bounds.width : Math.max(current.x + current.width, incoming.x + incoming.width));
  const bottom = Math.ceil(bounds ? bounds.y + bounds.height : Math.max(current.y + current.height, incoming.y + incoming.height));
  const width = right - x, height = bottom - y;
  if (![x, y, width, height].every(Number.isSafeInteger) || width < 0 || height < 0 || width > MAX_SELECTION_SIDE || height > MAX_SELECTION_SIDE)
    throw new Error("选区像素范围无效");
  const quantize = (selection: DraftSelection, scanY: number) => {
    const spans = selectionSpans(selection, scanY), result: number[] = [];
    for (let index = 0; index + 1 < spans.length; index += 2) {
      const left = Math.max(0, Math.ceil(spans[index] - x - 0.5));
      const end = Math.min(width, Math.ceil(spans[index + 1] - x - 0.5));
      if (left >= end) continue;
      if (result.length && left <= result[result.length - 1]) result[result.length - 1] = Math.max(end, result[result.length - 1]);
      else result.push(left, end);
    }
    return result;
  };
  const rows: number[][] = [];
  let minX = width, minY = height, maxX = 0, maxY = 0, runs = 0;
  for (let row = 0; row < height; row++) {
    const line = combineSpans(quantize(current, y + row + .5), quantize(incoming, y + row + .5), mode);
    runs += line.length / 2;
    if (runs > DRAFT_SELECTION_MAX_RUNS) throw new Error("选区轮廓过于复杂，请缩小范围后重试");
    rows.push(line);
    if (line.length) { minX = Math.min(minX, line[0]); maxX = Math.max(maxX, line[line.length - 1]); minY = Math.min(minY, row); maxY = row + 1; }
  }
  if (!maxY) return feather === undefined ? empty : { ...empty, feather };
  return { x: x + minX, y: y + minY, width: maxX - minX, height: maxY - minY,
    ...(feather !== undefined ? { feather } : {}),
    region: { x, y: y + minY, pixelWidth: 1, pixelHeight: 1, rows: rows.slice(minY, maxY) } };
}

/** Inversion is always bounded by the document; an empty result stays an explicit selection. */
export function invertDraftSelection(current: DraftSelection | null, bounds: DraftSelectionBounds): DraftSelection {
  return combineDraftSelection(bounds, current ?? { x: 0, y: 0, width: 0, height: 0 }, "subtract", bounds)!;
}

/** Trace directed boundaries with selected pixels on the right, including holes and islands. */
function regionOutline(region: DraftSelectionRegion, transform?: DraftSelectionTransform): string {
  const cached = transform ? undefined : regionOutlines.get(region);
  if (cached !== undefined) return cached;
  type Edge = { end: number; direction: number };
  // Region coordinates are integer grid indices, even after document-to-layer scaling.
  const stride = 4097, outgoing = new Map<number, Edge[]>();
  const addEdge = (x: number, y: number, endX: number, endY: number, direction: number) => {
    const start = y * stride + x, edges = outgoing.get(start) ?? [];
    edges.push({ end: endY * stride + endX, direction }); outgoing.set(start, edges);
  };
  let previous: readonly number[] = [];
  for (let y = 0; y <= region.rows.length; y++) {
    const row = region.rows[y] ?? [];
    const top = combineSpans(row, previous, "subtract"), bottom = combineSpans(previous, row, "subtract");
    for (let index = 0; index < top.length; index += 2) addEdge(top[index], y, top[index + 1], y, 0);
    for (let index = 0; index < bottom.length; index += 2) addEdge(bottom[index + 1], y, bottom[index], y, 2);
    for (let index = 0; index < row.length; index += 2) {
      addEdge(row[index], y + 1, row[index], y, 3);
      addEdge(row[index + 1], y, row[index + 1], y + 1, 1);
    }
    previous = row;
  }
  const takeEdge = (start: number, incoming: number): Edge => {
    const edges = outgoing.get(start)!;
    // Right turns keep diagonally touching selected pixels on separate closed contours.
    const priority = [1, 0, 3, 2];
    const index = edges.length === 1 ? 0 : priority.map(turn => edges.findIndex(edge => (edge.direction - incoming + 4) % 4 === turn)).find(index => index >= 0)!;
    const [edge] = edges.splice(index, 1);
    if (!edges.length) outgoing.delete(start);
    return edge;
  };
  const x = (vertex: number) => region.x + vertex % stride * region.pixelWidth;
  const y = (vertex: number) => region.y + Math.floor(vertex / stride) * region.pixelHeight;
  const coordinates = (vertex: number) => {
    if (!transform) return `${x(vertex)} ${y(vertex)}`;
    const point = mapPoint(transform, x(vertex), y(vertex));
    return `${point.x} ${point.y}`;
  };
  const commands: string[] = [];
  // Keep one iterator as edges are consumed; restarting it per island rescans deleted entries.
  for (const start of outgoing.keys()) {
    while (outgoing.has(start)) {
      commands.push(`M${coordinates(start)}`);
      let edge = takeEdge(start, 0);
      while (edge.end !== start) {
        const next = takeEdge(edge.end, edge.direction);
        // Merge collinear steps without breaking the subpath or resetting its dash phase.
        if (next.direction !== edge.direction) {
          commands.push(transform ? `L${coordinates(edge.end)}` : edge.direction % 2 ? `V${y(edge.end)}` : `H${x(edge.end)}`);
        }
        edge = next;
      }
      commands.push("Z");
    }
  }
  const path = commands.join(" ");
  if (!transform) regionOutlines.set(region, path);
  return path;
}
