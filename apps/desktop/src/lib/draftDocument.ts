import { decodeLayerImage, paintLayerText, textFont, type LayerDocument, type LayerText } from "./layerDocument";
import { draftSelectionToLayer, type DraftSelection } from "./draftSelection";

export const DRAFT_MAX_SIDE = 4096;
export const DRAFT_MAX_LAYERS = 32;
export const DRAFT_MAX_PIXELS = 64_000_000;
const DRAFT_MAX_PNG_BYTES = 30 * 1024 * 1024;
const DRAFT_MAX_DOCUMENT_BYTES = 256 * 1024 * 1024;
const PNG_PREFIX = "data:image/png;base64,";

export const DRAFT_BLEND_MODES = ["normal", "multiply", "screen", "overlay", "darken", "lighten", "soft-light", "hard-light"] as const;
export type DraftBlendMode = typeof DRAFT_BLEND_MODES[number];

export interface DraftLayer {
  id: string;
  name: string;
  kind: "raster" | "text";
  x: number;
  y: number;
  width: number;
  height: number;
  opacity: number;
  visible: boolean;
  locked: boolean;
  rotation?: number;
  flipX?: boolean;
  flipY?: boolean;
  blendMode?: DraftBlendMode;
  dataUrl?: string;
  maskDataUrl?: string;
  maskEnabled?: boolean;
  text?: LayerText;
}
export interface DraftDocument {
  schemaVersion: 1;
  documentId: string;
  width: number;
  height: number;
  layers: DraftLayer[];
  backgroundLayerId?: string;
}
export type DraftSurface = Omit<DraftLayer, "dataUrl" | "maskDataUrl"> & { canvas: HTMLCanvasElement; maskCanvas?: HTMLCanvasElement };
export type DraftWorkingDocument = Omit<DraftDocument, "layers"> & { layers: DraftSurface[] };
export type DraftRect = { x: number; y: number; width: number; height: number };

type DraftPoint = { x: number; y: number };
export type DraftLayerMatrix = [a: number, b: number, c: number, d: number, e: number, f: number];
type DraftLayerGeometry = Pick<DraftLayer, "x" | "y" | "width" | "height" | "rotation" | "flipX" | "flipY">
  & { canvas: { width: number; height: number } };

function hasDraftOrientation(layer: DraftLayerGeometry): boolean {
  return (layer.rotation ?? 0) % 360 !== 0 || layer.flipX === true || layer.flipY === true;
}

/** Map backing pixels to document pixels. Scale in local axes, then rotate around the display center. */
export function draftLayerTransform(layer: DraftLayerGeometry): DraftLayerMatrix {
  const theta = ((layer.rotation ?? 0) % 360) * Math.PI / 180;
  const cos = Math.cos(theta), sin = Math.sin(theta);
  // Snap the exact quarter turns so an integer-aligned PSD layer keeps its original pixel bounds.
  const cosine = Math.abs(cos) < 1e-12 ? 0 : cos, sine = Math.abs(sin) < 1e-12 ? 0 : sin;
  const sx = layer.width / layer.canvas.width * (layer.flipX ? -1 : 1);
  const sy = layer.height / layer.canvas.height * (layer.flipY ? -1 : 1);
  const a = cosine * sx, b = sine * sx, c = -sine * sy, d = cosine * sy;
  if (!hasDraftOrientation(layer)) return [a, 0, 0, d, layer.x, layer.y];
  const e = layer.x + (layer.width - a * layer.canvas.width - c * layer.canvas.height) / 2;
  const f = layer.y + (layer.height - b * layer.canvas.width - d * layer.canvas.height) / 2;
  return [a, b, c, d, e, f];
}

export function draftLayerInverseTransform(layer: DraftLayerGeometry): DraftLayerMatrix {
  const [a, b, c, d, e, f] = draftLayerTransform(layer);
  const determinant = a * d - b * c;
  return [d / determinant, -b / determinant, -c / determinant, a / determinant,
    (c * f - d * e) / determinant, (b * e - a * f) / determinant];
}

function transformPoint([a, b, c, d, e, f]: DraftLayerMatrix, { x, y }: DraftPoint): DraftPoint {
  return { x: a * x + c * y + e, y: b * x + d * y + f };
}

export function layerToDocPoint(layer: DraftLayerGeometry, point: DraftPoint): DraftPoint {
  return transformPoint(draftLayerTransform(layer), point);
}

export function docToLayerPoint(layer: DraftLayerGeometry, point: DraftPoint): DraftPoint {
  return transformPoint(draftLayerInverseTransform(layer), point);
}

function transformBounds(matrix: DraftLayerMatrix, { x, y, width, height }: DraftRect): DraftRect {
  const [a, b, c, d] = matrix;
  const origin = transformPoint(matrix, { x, y });
  return { x: origin.x + Math.min(0, a * width) + Math.min(0, c * height),
    y: origin.y + Math.min(0, b * width) + Math.min(0, d * height),
    width: Math.abs(a * width) + Math.abs(c * height),
    height: Math.abs(b * width) + Math.abs(d * height) };
}

export function draftLayerDocumentBounds(layer: DraftLayerGeometry, bounds: DraftRect = {
  x: 0, y: 0, width: layer.canvas.width, height: layer.canvas.height,
}): DraftRect {
  return transformBounds(draftLayerTransform(layer), bounds);
}

/** Linear sampling can touch the neighbors of any changed backing pixel. */
export function draftLayerDamageBounds(layer: DraftLayerGeometry, bounds: DraftRect): DraftRect {
  return draftLayerDocumentBounds(layer, { x: bounds.x - 1, y: bounds.y - 1,
    width: bounds.width + 2, height: bounds.height + 2 });
}

function checkDraftSize(width: number, height: number) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > DRAFT_MAX_SIDE || height > DRAFT_MAX_SIDE) {
    throw new Error("画布宽高需为 1 到 4096 的整数");
  }
}

export function draftCanvas(width: number, height: number): HTMLCanvasElement {
  checkDraftSize(width, height);
  const canvas = document.createElement("canvas");
  canvas.width = width; canvas.height = height;
  return canvas;
}

export function rasterLayer(width: number, height: number, name = "绘画图层"): DraftSurface {
  return { id: crypto.randomUUID(), name, kind: "raster", x: 0, y: 0, width, height, opacity: 1,
    visible: true, locked: false, canvas: draftCanvas(width, height) };
}

function whiteBackground(width: number, height: number): DraftSurface {
  const background = rasterLayer(width, height, "背景");
  background.locked = true;
  const context = background.canvas.getContext("2d")!;
  context.fillStyle = "#ffffff"; context.fillRect(0, 0, width, height);
  return background;
}

export function newDraftDocument(width: number, height: number, transparent: boolean): DraftWorkingDocument {
  const layers: DraftSurface[] = transparent ? [] : [whiteBackground(width, height)];
  layers.push(rasterLayer(width, height));
  return { schemaVersion: 1, documentId: crypto.randomUUID(), width, height, layers,
    ...(!transparent ? { backgroundLayerId: layers[0].id } : {}) };
}

function spansDraftCanvas(layer: DraftSurface, doc: DraftWorkingDocument): boolean {
  return layer.kind === "raster" && !hasDraftOrientation(layer) && layer.x <= 0 && layer.y <= 0
    && layer.width === layer.canvas.width && layer.height === layer.canvas.height
    && layer.x + layer.width >= doc.width && layer.y + layer.height >= doc.height;
}

function applyDraftCrop(doc: DraftWorkingDocument, rect: DraftRect, transparent?: boolean): DraftWorkingDocument {
  const { width, height } = rect;
  checkDraftSize(width, height);
  if (!Number.isFinite(rect.x) || !Number.isFinite(rect.y)) throw new Error("裁剪位置无效");
  const background = doc.layers.find(layer => layer.id === doc.backgroundLayerId);
  const addBackground = transparent === false && !background;
  const plans = doc.layers.map(layer => {
    const spansCanvas = spansDraftCanvas(layer, doc);
    // Align extension to this layer's pixel grid so translated artwork is never resampled.
    const left = spansCanvas ? Math.max(0, Math.ceil(layer.x - rect.x)) : 0;
    const top = spansCanvas ? Math.max(0, Math.ceil(layer.y - rect.y)) : 0;
    const right = spansCanvas ? Math.max(0, Math.ceil(rect.x + width - layer.x - layer.width)) : 0;
    const bottom = spansCanvas ? Math.max(0, Math.ceil(rect.y + height - layer.y - layer.height)) : 0;
    const x = layer.x - left, y = layer.y - top;
    const bufferWidth = layer.canvas.width + left + right;
    const bufferHeight = layer.canvas.height + top + bottom;
    if (bufferWidth > DRAFT_MAX_SIDE || bufferHeight > DRAFT_MAX_SIDE) {
      throw new Error("保留画布外内容后的图层边长超过 4096，请缩小裁剪范围后重试");
    }
    if (!Number.isFinite(x - rect.x) || !Number.isFinite(y - rect.y)
      || Math.abs(x - rect.x) > 100_000 || Math.abs(y - rect.y) > 100_000) throw new Error("裁剪范围离原画布过远，请移近后重试");
    return { layer, x, y, width: bufferWidth, height: bufferHeight };
  });
  if (plans.length + Number(addBackground) > DRAFT_MAX_LAYERS) throw new Error("草稿最多支持 32 个图层，请删除不需要的图层后重试");
  if (plans.reduce((sum, p) => sum + p.width * p.height * (p.layer.maskCanvas ? 2 : 1), addBackground ? width * height : 0) > DRAFT_MAX_PIXELS) {
    throw new Error("图层总尺寸过大，请缩小画布或删除不需要的图层后重试");
  }
  let changed = width !== doc.width || height !== doc.height || rect.x !== 0 || rect.y !== 0;
  const layers = plans.map(plan => {
    let layer = plan.layer;
    if (plan.width !== layer.canvas.width || plan.height !== layer.canvas.height) {
      const canvas = draftCanvas(plan.width, plan.height), context = canvas.getContext("2d")!;
      const offsetX = layer.x - plan.x, offsetY = layer.y - plan.y;
      if (layer.id === doc.backgroundLayerId) {
        context.fillStyle = "#ffffff"; context.fillRect(0, 0, plan.width, plan.height);
        context.clearRect(offsetX, offsetY, layer.canvas.width, layer.canvas.height);
      }
      context.drawImage(layer.canvas, offsetX, offsetY);
      let maskCanvas = layer.maskCanvas;
      if (maskCanvas) {
        const expanded = draftCanvas(plan.width, plan.height), mask = expanded.getContext("2d")!;
        mask.fillStyle = "#fff"; mask.fillRect(0, 0, plan.width, plan.height);
        mask.clearRect(offsetX, offsetY, maskCanvas.width, maskCanvas.height);
        mask.drawImage(maskCanvas, offsetX, offsetY);
        maskCanvas = expanded;
      }
      layer = { ...layer, width: plan.width, height: plan.height, canvas, ...(maskCanvas ? { maskCanvas } : {}) };
      changed = true;
    }
    const x = plan.x - rect.x, y = plan.y - rect.y;
    if (layer.x !== x || layer.y !== y) layer = { ...layer, x, y };
    if (transparent !== undefined && layer.id === doc.backgroundLayerId && layer.visible === transparent) {
      layer = { ...layer, visible: !transparent }; changed = true;
    }
    return layer;
  });
  let backgroundLayerId = doc.backgroundLayerId;
  if (addBackground) {
    const layer = whiteBackground(width, height);
    layers.unshift(layer); backgroundLayerId = layer.id; changed = true;
  }
  return changed ? { ...doc, width, height, layers, backgroundLayerId } : doc;
}

/** Non-destructive crop/extension: retain off-canvas pixels and move layers into the new origin. */
export function cropDraftDocument(doc: DraftWorkingDocument, rect: DraftRect): DraftWorkingDocument {
  return applyDraftCrop(doc, rect);
}

/** Compatibility for top-left size/background controls; new crop UI uses cropDraftDocument. */
export function resizeDraftDocument(doc: DraftWorkingDocument, width: number, height: number, transparent: boolean): DraftWorkingDocument {
  return applyDraftCrop(doc, { x: 0, y: 0, width, height }, transparent);
}

function checkDraftPixels(pixels: number) {
  if (pixels > DRAFT_MAX_PIXELS) throw new Error("图层总尺寸过大，请缩小图片或删除不需要的图层后重试");
}

function checkDraftLayerOptions(layer: DraftLayer) {
  if ((layer.rotation !== undefined && (!Number.isFinite(layer.rotation) || Math.abs(layer.rotation) > 360))
    || (layer.flipX !== undefined && typeof layer.flipX !== "boolean")
    || (layer.flipY !== undefined && typeof layer.flipY !== "boolean")
    || (layer.blendMode !== undefined && !DRAFT_BLEND_MODES.includes(layer.blendMode))
    || (layer.maskEnabled !== undefined && typeof layer.maskEnabled !== "boolean")) {
    throw new Error("草稿图层属性无效");
  }
}

function draftPngDimensions(url: string): { width: number; height: number } {
  if (typeof url !== "string" || !url.startsWith(PNG_PREFIX)) throw new Error("草稿图层需要 PNG 图像");
  const length = url.length - PNG_PREFIX.length;
  const padding = url.endsWith("==") ? 2 : url.endsWith("=") ? 1 : 0;
  if (length < 32 || length % 4 !== 0 || length / 4 * 3 - padding > DRAFT_MAX_PNG_BYTES) {
    throw new Error("草稿图层 PNG 无效或超过 30 MiB");
  }
  const header = atob(url.slice(PNG_PREFIX.length, PNG_PREFIX.length + 32));
  if (header.slice(0, 16) !== "\x89PNG\r\n\x1a\n\0\0\0\rIHDR") throw new Error("草稿图层需要 PNG 图像");
  const size = new DataView(Uint8Array.from(header, char => char.charCodeAt(0)).buffer);
  const width = size.getUint32(16), height = size.getUint32(20);
  checkDraftSize(width, height);
  return { width, height };
}

export function checkDraftBudget(doc: DraftWorkingDocument) {
  if (doc.layers.length > DRAFT_MAX_LAYERS) throw new Error("草稿最多支持 32 个图层，请删除不需要的图层后重试");
  let pixels = 0;
  for (const layer of doc.layers) {
    const { width, height } = layer.canvas;
    checkDraftSize(width, height);
    checkDraftLayerOptions(layer);
    const mask = layer.maskCanvas;
    if (mask && (layer.kind !== "raster" || mask.width !== width || mask.height !== height)) {
      throw new Error("蒙版尺寸必须与绘画图层一致");
    }
    pixels += width * height * (mask ? 2 : 1);
  }
  checkDraftPixels(pixels);
}

export async function openDraftDocument(saved: DraftDocument): Promise<DraftWorkingDocument> {
  if (saved.schemaVersion !== 1 || !Array.isArray(saved.layers) || saved.layers.length > DRAFT_MAX_LAYERS) {
    throw new Error("草稿工程格式不支持，请更新应用后重试");
  }
  checkDraftSize(saved.width, saved.height);
  const layers: DraftSurface[] = [];
  let pixels = 0;
  for (const { dataUrl, maskDataUrl, ...layer } of saved.layers) {
    checkDraftLayerOptions(layer);
    if (layer.kind === "text" && layer.text && maskDataUrl === undefined) {
      const { boxWidth, boxHeight } = layer.text;
      checkDraftSize(boxWidth, boxHeight);
      checkDraftPixels(pixels += boxWidth * boxHeight);
      const canvas = draftCanvas(boxWidth, boxHeight);
      await document.fonts.load(textFont(layer.text));
      layers.push({ ...layer, canvas });
    } else if (layer.kind === "raster" && dataUrl) {
      const { width, height } = draftPngDimensions(dataUrl);
      if (maskDataUrl !== undefined) {
        const mask = draftPngDimensions(maskDataUrl);
        if (mask.width !== width || mask.height !== height) throw new Error("蒙版尺寸必须与绘画图层一致");
      }
      checkDraftPixels(pixels += width * height * (maskDataUrl === undefined ? 1 : 2));
      const canvas = draftCanvas(width, height);
      canvas.getContext("2d")!.drawImage(await decodeLayerImage(dataUrl), 0, 0);
      let maskCanvas: HTMLCanvasElement | undefined;
      if (maskDataUrl !== undefined) {
        maskCanvas = draftCanvas(width, height);
        maskCanvas.getContext("2d")!.drawImage(await decodeLayerImage(maskDataUrl), 0, 0);
      }
      layers.push({ ...layer, canvas, ...(maskCanvas ? { maskCanvas } : {}) });
    } else throw new Error("草稿图层不完整，请重新打开工程");
  }
  // Older snapshots used the default locked first layer before an explicit background ID existed.
  const first = layers[0];
  const backgroundLayerId = saved.backgroundLayerId ?? (first?.kind === "raster" && first.name === "背景" && first.locked
    && first.x === 0 && first.y === 0 && first.width === saved.width && first.height === saved.height ? first.id : undefined);
  return { ...saved, layers, backgroundLayerId };
}

export function serializeDraft(doc: DraftWorkingDocument): DraftDocument {
  checkDraftBudget(doc);
  const encoder = new TextEncoder();
  let bytes = encoder.encode(JSON.stringify({ ...doc, layers: [] })).byteLength;
  const encodePng = (canvas: HTMLCanvasElement): string => {
    const url = canvas.toDataURL("image/png");
    draftPngDimensions(url);
    return url;
  };
  const layers = doc.layers.map(({ canvas, maskCanvas, ...layer }, i) => {
    const dataUrl = layer.kind === "raster" ? encodePng(canvas) : undefined;
    const maskDataUrl = maskCanvas ? encodePng(maskCanvas) : undefined;
    // Base64 is ASCII and needs no JSON escaping. Count its characters without copying it at document scale.
    bytes += (dataUrl?.length ?? 0) + (maskDataUrl?.length ?? 0) + Number(i > 0)
      + encoder.encode(JSON.stringify({ ...layer, dataUrl: dataUrl && "", maskDataUrl: maskDataUrl && "" })).byteLength;
    if (bytes > DRAFT_MAX_DOCUMENT_BYTES) throw new Error("草稿工程超过 256 MiB");
    return { ...layer, ...(dataUrl ? { dataUrl } : {}), ...(maskDataUrl ? { maskDataUrl } : {}) };
  });
  return { ...doc, layers };
}

/** Allocate an independent mask, keeping the original document available for undo. */
export function createDraftLayerMask(doc: DraftWorkingDocument, layer: DraftSurface, alpha?: Uint8Array): HTMLCanvasElement {
  const { width, height } = layer.canvas;
  if (layer.kind !== "raster" || layer.maskCanvas || !doc.layers.some(current => current.id === layer.id)) {
    throw new Error("当前图层无法添加蒙版");
  }
  if (alpha && alpha.length !== width * height) throw new Error("蒙版尺寸必须与绘画图层一致");
  checkDraftBudget({ ...doc, layers: doc.layers.map(current => current.id === layer.id ? { ...layer, maskCanvas: layer.canvas } : current) });
  const mask = draftCanvas(width, height), ctx = mask.getContext("2d")!;
  if (!alpha) {
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, width, height);
  } else {
    const image = ctx.createImageData(width, height);
    image.data.fill(255);
    for (let i = 0; i < alpha.length; i++) image.data[i * 4 + 3] = alpha[i];
    ctx.putImageData(image, 0, 0);
  }
  return mask;
}

export function applyDraftLayerMask(layer: DraftSurface): DraftSurface {
  const { maskCanvas, maskEnabled: _maskEnabled, ...source } = layer;
  if (!maskCanvas || layer.kind !== "raster") return layer;
  const canvas = draftCanvas(layer.canvas.width, layer.canvas.height);
  const context = canvas.getContext("2d")!;
  context.drawImage(layer.canvas, 0, 0);
  context.globalCompositeOperation = "destination-in";
  context.drawImage(maskCanvas, 0, 0);
  context.globalCompositeOperation = "source-over";
  return { ...source, canvas };
}

const textPainted = new WeakMap<HTMLCanvasElement, LayerText>();
export function layerSurface(layer: DraftSurface): HTMLCanvasElement {
  if (layer.kind === "text" && layer.text && textPainted.get(layer.canvas) !== layer.text) {
    const text = layer.text;
    if (layer.canvas.width !== text.boxWidth) layer.canvas.width = text.boxWidth;
    if (layer.canvas.height !== text.boxHeight) layer.canvas.height = text.boxHeight;
    paintLayerText(layer.canvas.getContext("2d")!, text);
    textPainted.set(layer.canvas, text);
  }
  return layer.canvas;
}

let paintMaskBuffer: HTMLCanvasElement | undefined;

/** Draw one layer's pixels, keeping the caller's opacity/composite operation and coordinate space. */
export function paintDraftLayerPixels(context: CanvasRenderingContext2D, layer: DraftSurface, damage?: DraftRect) {
  const source = layerSurface(layer), mask = layer.maskCanvas;
  context.save();
  context.transform(...draftLayerTransform(layer));
  if (!mask || layer.maskEnabled === false) {
    context.drawImage(source, 0, 0);
  } else {
    const region = damage && transformBounds(draftLayerInverseTransform(layer), damage);
    // Include neighboring backing pixels needed by interpolation around the damaged rectangle.
    const x = region ? Math.max(0, Math.floor(region.x) - 2) : 0;
    const y = region ? Math.max(0, Math.floor(region.y) - 2) : 0;
    const right = region ? Math.min(source.width, Math.ceil(region.x + region.width) + 2) : source.width;
    const bottom = region ? Math.min(source.height, Math.ceil(region.y + region.height) + 2) : source.height;
    const width = right - x, height = bottom - y;
    if (width > 0 && height > 0) {
      paintMaskBuffer ??= draftCanvas(width, height);
      if (paintMaskBuffer.width < width) paintMaskBuffer.width = width;
      if (paintMaskBuffer.height < height) paintMaskBuffer.height = height;
      const scratch = paintMaskBuffer.getContext("2d")!;
      scratch.save();
      // destination-in otherwise affects the full reusable backing, even on a small dirty repaint.
      scratch.beginPath(); scratch.rect(0, 0, width, height); scratch.clip();
      scratch.clearRect(0, 0, width, height);
      scratch.drawImage(source, x, y, width, height, 0, 0, width, height);
      scratch.globalCompositeOperation = "destination-in";
      scratch.drawImage(mask, x, y, width, height, 0, 0, width, height);
      scratch.restore();
      context.drawImage(paintMaskBuffer, 0, 0, width, height, x, y, width, height);
    }
  }
  context.restore();
}

/** Composite ordered layers into a context whose transform already maps document coordinates. */
export function paintDraftLayers(context: CanvasRenderingContext2D, doc: DraftWorkingDocument,
  { crop, damage }: { crop?: DraftRect; damage?: DraftRect } = {}) {
  context.save();
  for (const layer of doc.layers) {
    if (!layer.visible || layer.opacity === 0) continue;
    context.globalAlpha = layer.opacity;
    context.globalCompositeOperation = layer.blendMode && layer.blendMode !== "normal" ? layer.blendMode : "source-over";
    if (crop && layer.id === doc.backgroundLayerId && spansDraftCanvas(layer, doc)) {
      context.save(); context.beginPath();
      context.rect(crop.x, crop.y, crop.width, crop.height);
      context.rect(layer.x, layer.y, layer.width, layer.height);
      context.clip("evenodd");
      context.fillStyle = "#fff"; context.fillRect(crop.x, crop.y, crop.width, crop.height);
      context.restore();
    }
    paintDraftLayerPixels(context, layer, damage);
  }
  context.restore();
}

/** Display and output share this compositor; optional damage is in document pixels. */
export function paintDraft(canvas: HTMLCanvasElement, doc: DraftWorkingDocument, damage?: DraftRect) {
  if (canvas.width !== doc.width) canvas.width = doc.width;
  if (canvas.height !== doc.height) canvas.height = doc.height;
  const context = canvas.getContext("2d")!;
  context.save();
  const clip = damage && { x: Math.floor(damage.x), y: Math.floor(damage.y),
    width: Math.ceil(damage.width) + 2, height: Math.ceil(damage.height) + 2 };
  if (clip) {
    context.beginPath(); context.rect(clip.x, clip.y, clip.width, clip.height); context.clip();
  }
  context.clearRect(0, 0, doc.width, doc.height);
  paintDraftLayers(context, doc, { damage: clip });
  context.restore();
}

export function draftPng(doc: DraftWorkingDocument): string {
  const canvas = draftCanvas(doc.width, doc.height);
  paintDraft(canvas, doc);
  return canvas.toDataURL("image/png");
}

export async function importedDraftLayer(url: string, name: string, doc: DraftWorkingDocument): Promise<DraftSurface> {
  const image = await decodeLayerImage(url);
  const layer = rasterLayer(image.naturalWidth, image.naturalHeight, name.slice(0, 200) || "图片");
  checkDraftBudget({ ...doc, layers: [...doc.layers, layer] });
  layer.canvas.getContext("2d")!.drawImage(image, 0, 0);
  const scale = Math.min(1, doc.width / layer.width, doc.height / layer.height);
  layer.width *= scale; layer.height *= scale;
  layer.x = (doc.width - layer.width) / 2; layer.y = (doc.height - layer.height) / 2;
  return layer;
}

export function duplicateDraftLayer(layer: DraftSurface, doc?: DraftWorkingDocument): DraftSurface {
  if (doc) checkDraftBudget({ ...doc, layers: [...doc.layers, layer] });
  const canvas = draftCanvas(layer.canvas.width, layer.canvas.height);
  canvas.getContext("2d")!.drawImage(layerSurface(layer), 0, 0);
  let maskCanvas: HTMLCanvasElement | undefined;
  if (layer.maskCanvas) {
    maskCanvas = draftCanvas(layer.maskCanvas.width, layer.maskCanvas.height);
    maskCanvas.getContext("2d")!.drawImage(layer.maskCanvas, 0, 0);
  }
  return { ...layer, id: crypto.randomUUID(), name: `${layer.name} 副本`.slice(0, 200),
    locked: false, canvas, ...(maskCanvas ? { maskCanvas } : {}), ...(layer.text ? { text: { ...layer.text } } : {}) };
}

export function draftHit(doc: DraftWorkingDocument, x: number, y: number): DraftSurface | undefined {
  let fallback: DraftSurface | undefined;
  for (let i = doc.layers.length - 1; i >= 0; i--) {
    const layer = doc.layers[i];
    if (!layer.visible || layer.opacity === 0) continue;
    const point = docToLayerPoint(layer, { x, y });
    const px = Math.floor(point.x), py = Math.floor(point.y);
    if (px < 0 || py < 0 || px >= layer.canvas.width || py >= layer.canvas.height) continue;
    const mask = layer.maskEnabled !== false && layer.maskCanvas;
    const maskAlpha = mask ? mask.getContext("2d")!.getImageData(px, py, 1, 1).data[3] : 255;
    if (maskAlpha <= 8) continue;
    fallback ??= layer;
    if (layer.kind === "text" || layer.canvas.getContext("2d")!.getImageData(px, py, 1, 1).data[3] * maskAlpha / 255 > 8) return layer;
  }
  return fallback;
}

export function draftSelection(a: { x: number; y: number }, b: { x: number; y: number }, doc: DraftWorkingDocument): DraftRect | null {
  const x = Math.max(0, Math.floor(Math.min(a.x, b.x))), y = Math.max(0, Math.floor(Math.min(a.y, b.y)));
  const right = Math.min(doc.width, Math.ceil(Math.max(a.x, b.x))), bottom = Math.min(doc.height, Math.ceil(Math.max(a.y, b.y)));
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null;
}

export function draftLayerSelection(layer: DraftSurface, selection: DraftSelection | null): DraftSelection | null {
  return selection ? draftSelectionToLayer(selection, layer, draftLayerInverseTransform(layer)) : null;
}

export function draftAsLayerDocument(doc: DraftWorkingDocument): LayerDocument {
  return { schemaVersion: 1, width: doc.width, height: doc.height, layers: doc.layers.map((layer, i) => ({
    id: layer.id, name: layer.name, description: "", dataUrl: layerSurface(layer).toDataURL("image/png"),
    x: layer.x, y: layer.y, width: layer.width, height: layer.height, opacity: layer.opacity, visible: layer.visible,
    background: i === 0, ...(layer.text ? { text: layer.text } : {}),
  })) };
}
