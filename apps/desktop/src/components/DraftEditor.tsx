import { useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { save as saveFileDialog } from "@tauri-apps/plugin-dialog";
import { ArrowDown, ArrowUp, Brush, Check, Circle, Copy, Crop, Ellipsis, Eraser, Eye, EyeOff, FlipHorizontal2, FlipVertical2, Hand, ImagePlus, Lasso, Layers, Lock, Maximize, MousePointer2, MoveUpRight, PaintBucket, Pipette, Plus, Redo2, RotateCw, Save, Scan, Square, Trash2, Type, Undo2, Unlock, WandSparkles, X } from "lucide-react";
import { useStore, type DraftEditorRequest } from "../store";
import { api } from "../lib/api";
import { notifySuccess } from "../lib/notify";
import { userErrorMessage } from "../lib/userError";
import { usePortalTarget } from "../lib/portalTarget";
import { ModalShell } from "./ModalShell";
import { ContextMenu } from "./ContextMenu";
import { TacticalSelect } from "./TacticalSelect";
import { useLayerViewport } from "./useLayerViewport";
import { DraftBrushStroke, applyPixelPatches, type BrushPoint, type DraftBrushTip, type PixelPatch } from "../lib/draftBrush";
import { fitDraftCropRatio, resizeDraftCrop, setDraftCropSize, type DraftCropHandle } from "../lib/draftCrop";
import { useDraftLibrary } from "./useDraftLibrary";
import { useDraftBrushPreferences } from "./useDraftBrushPreferences";
import { DraftCropPreview } from "./DraftCropPreview";
import { DraftCropOverlay } from "./DraftCropOverlay";
import { appendDraftLassoPoint, clipDraftSelection, combineDraftSelection, createDraftLasso, draftSelectionFeatherBounds, draftSelectionFeatherMask, draftSelectionSvgPath, invertDraftSelection, type DraftSelection, type DraftSelectionMode } from "../lib/draftSelection";
import { draftWandSelection } from "../lib/draftWand";
import { DraftBrushSizeInput } from "./DraftBrushSizeInput";
import { stepDraftBrushSize } from "../lib/draftBrushSize";
import { DraftColorPanel } from "./DraftColorPanel";
import { DraftHistory } from "../lib/draftHistory";
import { DRAFT_BLEND_MODES, applyDraftLayerMask, checkDraftBudget, createDraftLayerMask, docToLayerPoint, draftCanvas, draftHit, draftLayerDamageBounds, draftLayerDocumentBounds, draftLayerInverseTransform, draftLayerSelection, draftLayerTransform, draftPng, draftSelection, duplicateDraftLayer, importedDraftLayer, layerSurface, layerToDocPoint, newDraftDocument, openDraftDocument, paintDraft, rasterLayer, cropDraftDocument, serializeDraft, type DraftBlendMode, type DraftRect, type DraftSurface, type DraftWorkingDocument } from "../lib/draftDocument";
import { exportBytesBase64, exportDraftPsd } from "../lib/layerExport";
import { decodeLayerImage, type LayerText } from "../lib/layerDocument";
import "./DraftEditor.css";

type Tool = "brush" | "eraser" | "move" | "text" | "eyedropper" | "select" | "lasso" | "wand" | "crop" | "rect" | "ellipse" | "arrow";
type Point = { x: number; y: number };
type EditTarget = "layer" | "mask";
type LayerHandle = typeof LAYER_HANDLES[number];
type Gesture = { id: number; start: Point; last: Point; before: DraftWorkingDocument; layer?: DraftSurface;
  kind: "brush" | "move" | "resize" | "rotate" | "select" | "lasso" | "crop" | "rect" | "ellipse" | "arrow";
  stroke?: DraftBrushStroke; lastBrushSample?: BrushPoint; target?: HTMLCanvasElement; layerHandle?: LayerHandle; rotation?: number;
  cropRect?: DraftRect; cropHandle?: DraftCropHandle; lassoPoints?: Point[]; selectionMode?: DraftSelectionMode; selectionBefore?: DraftSelection | null };
const TOOLS = [
  ["move", "移动", "V", MousePointer2], ["brush", "画笔", "B", Brush], ["eraser", "橡皮", "E", Eraser],
  ["eyedropper", "吸管", "I", Pipette], ["select", "选区", "M", Scan], ["lasso", "自由选区", "L", Lasso], ["wand", "魔棒", "W", WandSparkles], ["crop", "裁剪", "C", Crop],
  ["text", "文字", "T", Type], ["rect", "矩形", "U", Square], ["ellipse", "椭圆", "", Circle], ["arrow", "箭头", "", MoveUpRight],
] as const;
const typing = (node: EventTarget | null) => node instanceof HTMLElement && !!node.closest('input,textarea,select,[role="combobox"],[contenteditable=true],[data-draft-color-panel]');
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const LAYER_HANDLES = [
  ["nw", 0, 0, "缩放图层左上角", "nwse-resize"], ["n", .5, 0, "缩放图层上边", "ns-resize"],
  ["ne", 1, 0, "缩放图层右上角", "nesw-resize"], ["e", 1, .5, "缩放图层右边", "ew-resize"],
  ["se", 1, 1, "等比缩放图层", "nwse-resize"], ["s", .5, 1, "缩放图层下边", "ns-resize"],
  ["sw", 0, 1, "缩放图层左下角", "nesw-resize"], ["w", 0, .5, "缩放图层左边", "ew-resize"],
] as const;
const BLEND_LABELS: Record<DraftBlendMode, string> = {
  normal: "正常", multiply: "正片叠底", screen: "滤色", overlay: "叠加", darken: "变暗", lighten: "变亮", "soft-light": "柔光", "hard-light": "强光",
};
const TIP_LABELS: Record<DraftBrushTip, string> = { round: "圆刷", pencil: "铅笔", chisel: "扁平笔尖" };
const metadataBytes = (doc: DraftWorkingDocument) => JSON.stringify(doc, (key, value) =>
  key === "canvas" || key === "maskCanvas" ? undefined : value).length * 2;

function historyDocumentBytes(before: DraftWorkingDocument, after: DraftWorkingDocument): number {
  const canvases = (doc: DraftWorkingDocument) => new Set(doc.layers.flatMap(layer =>
    layer.maskCanvas ? [layer.canvas, layer.maskCanvas] : [layer.canvas]));
  const old = canvases(before), next = canvases(after);
  let bytes = metadataBytes(before) + metadataBytes(after);
  for (const canvas of old) if (!next.has(canvas)) bytes += canvas.width * canvas.height * 4;
  for (const canvas of next) if (!old.has(canvas)) bytes += canvas.width * canvas.height * 4;
  return bytes;
}

function layerFramePoint(layer: DraftSurface, x: number, y: number): Point {
  // A flip changes content orientation; it does not move the visual resize frame.
  return layerToDocPoint(layer, { x: (layer.flipX ? 1 - x : x) * layer.canvas.width,
    y: (layer.flipY ? 1 - y : y) * layer.canvas.height });
}

function resizeLayerFromHandle(layer: DraftSurface, handle: LayerHandle, delta: Point, stretch: boolean): Partial<DraftSurface> {
  const [, u, v] = handle;
  const dx = u * 2 - 1, dy = v * 2 - 1;
  const theta = (layer.rotation ?? 0) * Math.PI / 180, cos = Math.cos(theta), sin = Math.sin(theta);
  const lx = delta.x * cos + delta.y * sin, ly = -delta.x * sin + delta.y * cos;
  let width = dx ? clamp(layer.width + lx * dx, 1, 4096) : layer.width;
  let height = dy ? clamp(layer.height + ly * dy, 1, 4096) : layer.height;
  if (dx && dy && !stretch) {
    // Project the pointer onto the line from the anchor to the original corner.
    const diagonal = layer.width ** 2 + layer.height ** 2;
    const factor = clamp(1 + (lx * dx * layer.width + ly * dy * layer.height) / diagonal,
      Math.max(1 / layer.width, 1 / layer.height), Math.min(4096 / layer.width, 4096 / layer.height));
    width = layer.width * factor; height = layer.height * factor;
  }
  const anchor = layerFramePoint(layer, 1 - u, 1 - v);
  const ax = dx * width / 2, ay = dy * height / 2;
  return { width, height, x: clamp(anchor.x + ax * cos - ay * sin - width / 2, -100000, 100000),
    y: clamp(anchor.y + ax * sin + ay * cos - height / 2, -100000, 100000) };
}

function maskColourAlpha(hex: string): number {
  const rgb = Number.parseInt(hex.slice(1), 16);
  return 0.2126 * ((rgb >> 16) & 255) + 0.7152 * ((rgb >> 8) & 255) + 0.0722 * (rgb & 255);
}

function pointerSamples(event: PointerEvent): readonly PointerEvent[] {
  const samples = event.getCoalescedEvents?.();
  return samples?.length ? samples : [event];
}

function sameBrushContact(a: BrushPoint | undefined, b: BrushPoint) {
  return a?.x === b.x && a.y === b.y && a.pressure === b.pressure && a.tiltX === b.tiltX && a.tiltY === b.tiltY;
}

function MaskThumbnail({ mask, revision }: { mask: HTMLCanvasElement; revision: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current!, ctx = canvas.getContext("2d")!;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const scale = Math.min(canvas.width / mask.width, canvas.height / mask.height);
    const w = mask.width * scale, h = mask.height * scale;
    ctx.drawImage(mask, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
    ctx.fillStyle = "#fff"; ctx.globalCompositeOperation = "source-in"; ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = "#000"; ctx.globalCompositeOperation = "destination-over"; ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.globalCompositeOperation = "source-over";
  }, [mask, revision]);
  return <canvas ref={ref} width={28} height={28} aria-hidden="true" />;
}

function SelectionOutline({ path, zoom, preview = false, lasso = false }: { path: string; zoom: number; preview?: boolean; lasso?: boolean }) {
  // vector-effect handles viewBox fitting; the outer CSS zoom still needs compensation.
  return <g className={`draft-selection-outline${lasso ? " draft-lasso-preview" : ""}`} style={{ "--draft-selection-zoom": zoom } as CSSProperties} aria-hidden="true">
    <path className="draft-selection-base" d={path} vectorEffect="non-scaling-stroke" />
    <path className="draft-selection-ants" data-draft-selection={preview ? undefined : true} data-draft-selection-preview={preview ? true : undefined} d={path} vectorEffect="non-scaling-stroke" />
  </g>;
}

export function DraftEditor() {
  const request = useStore(state => state.draftEditor);
  return request ? <DraftEditorPanel key={`${request.assetId ?? "new"}:${request.projectId ?? ""}`} request={request} /> : null;
}

function DraftEditorPanel({ request }: { request: DraftEditorRequest }) {
  const close = useStore(state => state.closeDraftEditor);
  const portalContainer = usePortalTarget();
  const [epoch, setEpoch] = useState(0);
  const [initialDocument] = useState(() => request.assetId ? null : newDraftDocument(1600, 1200, false));
  const working = useRef<DraftWorkingDocument | null>(initialDocument);
  const history = useRef(new DraftHistory());
  const revision = useRef(0), savedRevision = useRef(0);
  const saveAttempt = useRef<{ revision: number; id: string } | null>(null);
  const [selectedId, setSelectedId] = useState(initialDocument?.layers[initialDocument.layers.length - 1]?.id ?? "");
  const [maskTargetId, setMaskTargetId] = useState("");
  const [maskMenu, setMaskMenu] = useState<{ layerId: string; anchor: HTMLButtonElement } | null>(null);
  const [angleDraft, setAngleDraft] = useState<string | null>(null);
  const [tool, setTool] = useState<Tool>("brush");
  const [color, setColorState] = useState("#222222");
  const foreground = useRef(color);
  function setColor(value: string) { foreground.current = value; setColorState(value); }
  const { size, setSize, hardness, setHardness, opacity, setOpacity, smoothing, setSmoothing, pressure, setPressure, inertia, setInertia,
    tip, setTip, tilt, setTilt } = useDraftBrushPreferences(tool === "eraser" ? "eraser" : "brush");
  const [selection, setSelection] = useState<DraftSelection | null>(null);
  const [selectionMode, setSelectionMode] = useState<DraftSelectionMode>("replace");
  const [feather, setFeather] = useState(0);
  const [tolerance, setTolerance] = useState(32);
  const [wandContiguous, setWandContiguous] = useState(true);
  const [wandAllLayers, setWandAllLayers] = useState(false);
  const selectionPath = useMemo(() => selection ? draftSelectionSvgPath(selection) : "", [selection]);
  const [lassoPreview, setLassoPreview] = useState<Point[] | null>(null);
  const [rubber, setRubber] = useState<{ kind: Gesture["kind"]; a: Point; b: Point } | null>(null);
  const [cursor, setCursor] = useState<Point | null>(null);
  const cursorPosition = useRef<Point | null>(null);
  const [loading, setLoading] = useState(!!request.assetId), [busy, setBusy] = useState(false);
  const busyRef = useRef(false), mounted = useRef(true);
  const [error, setError] = useState("");
  const [closeConfirm, setCloseConfirm] = useState(false), [showLayers, setShowLayers] = useState(true);
  const [cropRect, setCropRect] = useState<DraftRect | null>(null);
  const [cropRatio, setCropRatio] = useState("free");
  const [cropViewBounds, setCropViewBounds] = useState<DraftRect | null>(null);
  const [altHeld, setAltHeld] = useState(false);
  const [editingText, setEditingText] = useState("");
  const textBefore = useRef<DraftWorkingDocument | null>(null);
  const propertyBefore = useRef<DraftWorkingDocument | null>(null);
  const [fonts, setFonts] = useState(["Arial", "PingFang SC", "Microsoft YaHei", "sans-serif"]);
  const preview = useRef<HTMLDivElement>(null), stage = useRef<HTMLDivElement>(null), composite = useRef<HTMLCanvasElement>(null);
  const selectionScratch = useRef<HTMLCanvasElement>();
  const fileInput = useRef<HTMLInputElement>(null), inlineText = useRef<HTMLTextAreaElement>(null);
  const gesture = useRef<Gesture | null>(null), frame = useRef(0);
  const cursorCircle = useRef<SVGCircleElement>(null);
  const damage = useRef<DraftRect | null | undefined>(undefined);
  const library = useDraftLibrary({ projectId: request.projectId, disabled: busy || loading || closeConfirm,
    onImportFiles: importFiles, onError: reason => fail(reason, "导入素材失败，请重试") });
  const interactionBusy = busy || library.importing;
  const viewport = useLayerViewport(preview, !loading && !!working.current && !library.open && !interactionBusy && !closeConfirm);
  const [viewportSize, setViewportSize] = useState({ width: 800, height: 600 });
  const doc = working.current;
  const selected = doc?.layers.find(layer => layer.id === selectedId);
  const editTarget: EditTarget = selected?.maskCanvas && maskTargetId === selectedId ? "mask" : "layer";
  const maskMenuLayer = maskMenu ? doc?.layers.find(layer => layer.id === maskMenu.layerId) : undefined;
  const pendingCrop = !!doc && !!cropRect && (cropRect.x !== 0 || cropRect.y !== 0 || cropRect.width !== doc.width || cropRect.height !== doc.height);
  const dirty = revision.current !== savedRevision.current || pendingCrop;
  const fitBounds = tool === "crop" && cropViewBounds ? cropViewBounds : doc;
  const margin = tool === "crop" ? 128 : 64;
  const fit = fitBounds ? Math.max(.01, Math.min((viewportSize.width - margin) / fitBounds.width, (viewportSize.height - margin) / fitBounds.height, 1)) : 1;
  const effectiveScale = fit * viewport.view.zoom;

  function fail(reason: unknown, fallback = "草稿操作失败，请重试") {
    console.error("Draft editor:", reason);
    setError(userErrorMessage(reason, fallback));
  }
  function repaint(rect?: DraftRect) {
    if (!rect) damage.current = null;
    else if (damage.current !== null) {
      const old = damage.current;
      damage.current = old ? { x: Math.min(old.x, rect.x), y: Math.min(old.y, rect.y),
        width: Math.max(old.x + old.width, rect.x + rect.width) - Math.min(old.x, rect.x),
        height: Math.max(old.y + old.height, rect.y + rect.height) - Math.min(old.y, rect.y) } : rect;
    }
    if (frame.current) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      if (working.current && composite.current) paintDraft(composite.current, working.current, damage.current ?? undefined);
      damage.current = undefined;
    });
  }
  function refresh(next = working.current, changed = false) {
    working.current = next;
    if (changed) revision.current++;
    setEpoch(n => n + 1); repaint();
  }
  function record(before: DraftWorkingDocument, after: DraftWorkingDocument) {
    if (before === after) return;
    checkDraftBudget(after);
    history.current.push({ bytes: historyDocumentBytes(before, after),
      undo: () => { working.current = before; }, redo: () => { working.current = after; } });
    refresh(after, true);
  }
  function commit(next: DraftWorkingDocument) {
    const before = working.current;
    if (!before) return;
    try { record(before, next); } catch (e) { fail(e); }
  }
  function patchLayer(id: string, values: Partial<DraftSurface>, checkpoint = true) {
    if (checkpoint) { cancelGesture(); finishProperty(); }
    const current = working.current;
    const layer = current?.layers.find(candidate => candidate.id === id);
    if (!current || !layer || (Object.keys(values) as (keyof DraftSurface)[]).every(key => layer[key] === values[key])) return;
    const next = { ...current, layers: current.layers.map(candidate => candidate === layer ? { ...layer, ...values } : candidate) };
    if (checkpoint) commit(next); else refresh(next);
  }
  function addLayer(layer: DraftSurface) {
    cancelGesture();
    const current = working.current;
    if (!current) return;
    const next = { ...current, layers: [...current.layers, layer] };
    record(current, next);
    selectLayer(layer.id);
  }
  function selectLayer(id: string, target: EditTarget = "layer") {
    setSelectedId(id); setMaskTargetId(target === "mask" ? id : "");
    setAngleDraft(null);
  }
  function cropAspect(value = cropRatio) {
    if (value === "free") return null;
    if (value === "original") return working.current ? working.current.width / working.current.height : null;
    const [width, height] = value.split(":").map(Number); return width / height;
  }
  function frameCrop(rect: DraftRect) {
    const current = working.current;
    if (!current) return;
    const x = Math.min(0, rect.x), y = Math.min(0, rect.y);
    setCropViewBounds({ x, y, width: Math.max(current.width, rect.x + rect.width) - x,
      height: Math.max(current.height, rect.y + rect.height) - y });
  }
  function changeCropSize(axis: "width" | "height", value: number) {
    if (!cropRect || !Number.isFinite(value)) return;
    const next = setDraftCropSize(cropRect, axis, value, cropAspect());
    setCropRect(next); frameCrop(next);
  }
  function changeCropRatio(value: string) {
    if (!cropRect) return;
    setCropRatio(value);
    const next = fitDraftCropRatio(cropRect, cropAspect(value));
    setCropRect(next); frameCrop(next);
  }
  function applyCrop() {
    if (busyRef.current || !working.current || !cropRect || gesture.current) return false;
    finishText(); finishProperty();
    try {
      const before = working.current, next = cropDraftDocument(before, cropRect);
      record(before, next); setSelection(null); setCropRect(null); setCropViewBounds(null);
      setTool("move"); viewport.reset(); setError(""); return true;
    } catch (e) { fail(e); return false; }
  }

  useEffect(() => {
    mounted.current = true;
    let cancelled = false;
    if (request.assetId) void (async () => {
      try {
        const saved = await api.draftWorkspaceLoad(request.assetId!);
        let loaded: DraftWorkingDocument;
        if (saved) loaded = await openDraftDocument(saved);
        else {
          const [asset] = await api.getAssetsByIds([request.assetId!]);
          if (!asset?.store_path) throw new Error("素材文件不可用，请重新选择图片");
          const url = await api.readImageDataUrl(asset.store_path);
          const image = await decodeLayerImage(url);
          loaded = newDraftDocument(image.naturalWidth, image.naturalHeight, true);
          loaded.layers = [await importedDraftLayer(url, asset.name, { ...loaded, layers: [] })];
        }
        if (cancelled) return;
        working.current = loaded; selectLayer(loaded.layers[loaded.layers.length - 1]?.id ?? ""); refresh();
      } catch (e) { if (!cancelled) fail(e, "草稿读取失败，请关闭后重试"); }
      finally { if (!cancelled) setLoading(false); }
    })();
    void api.layerFonts().then(names => { if (!cancelled && names.length) setFonts(names); }).catch(() => {});
    return () => {
      cancelled = true; mounted.current = false;
      if (frame.current) cancelAnimationFrame(frame.current);
      // StrictMode replays effects: a cancelled frame must not block the next repaint.
      frame.current = 0; damage.current = undefined;
    };
  }, [request]);

  useEffect(() => {
    const node = preview.current;
    if (!node) return;
    const observer = new ResizeObserver(entries => {
      const { width, height } = entries[0].contentRect; setViewportSize({ width, height });
    });
    observer.observe(node); return () => observer.disconnect();
  }, [loading, !!doc]);
  useEffect(() => { repaint(); }, [!!doc, loading, epoch]);

  useEffect(() => { if (editingText) inlineText.current?.focus({ preventScroll: true }); }, [editingText]);

  function finishText() {
    const before = textBefore.current;
    textBefore.current = null;
    if (before && working.current && before !== working.current) record(before, working.current);
    setEditingText("");
  }
  function startText(layer: DraftSurface) {
    if (layer.kind !== "text" || layer.locked) return;
    finishText(); selectLayer(layer.id); textBefore.current = working.current; setEditingText(layer.id);
  }
  function patchText(values: Partial<LayerText>) {
    const current = working.current?.layers.find(l => l.id === selectedId);
    if (!current?.text || current.locked) return;
    patchLayer(current.id, { text: { ...current.text, ...values } }, false);
  }
  function beginProperty() { cancelGesture(); if (!propertyBefore.current) propertyBefore.current = working.current; }
  function finishProperty() {
    const before = propertyBefore.current; propertyBefore.current = null;
    if (before && working.current && before !== working.current) record(before, working.current);
  }
  function chooseTool(next: Tool) {
    cancelGesture(); finishText(); finishProperty(); setTool(next); setRubber(null); setCursor(null); setAngleDraft(null);
    const current = working.current;
    if (next === "crop" && current) {
      const rect = fitDraftCropRatio({ x: 0, y: 0, width: current.width, height: current.height }, cropAspect());
      setSelection(null); setCropRect(rect); frameCrop(rect); viewport.reset();
    } else { setCropRect(null); setCropViewBounds(null); }
  }

  function point(event: { clientX: number; clientY: number }): Point {
    const box = stage.current!.getBoundingClientRect(), current = working.current!;
    return { x: (event.clientX - box.left) * current.width / box.width, y: (event.clientY - box.top) * current.height / box.height };
  }
  function brushPoint(event: PointerEvent, layer: DraftSurface): BrushPoint {
    const pen = event.pointerType === "pen";
    let tiltX = pen ? clamp(event.tiltX || 0, -90, 90) : 0, tiltY = pen ? clamp(event.tiltY || 0, -90, 90) : 0;
    if (pen && (layer.rotation || layer.flipX || layer.flipY)) {
      const degrees = Math.PI / 180, theta = (layer.rotation ?? 0) * degrees;
      const x = Math.tan(tiltX * degrees), y = Math.tan(tiltY * degrees);
      tiltX = Math.atan((x * Math.cos(theta) + y * Math.sin(theta)) * (layer.flipX ? -1 : 1)) / degrees;
      tiltY = Math.atan((-x * Math.sin(theta) + y * Math.cos(theta)) * (layer.flipY ? -1 : 1)) / degrees;
    }
    return { ...docToLayerPoint(layer, point(event)), pressure: pen ? event.pressure : 1, tiltX, tiltY, time: event.timeStamp };
  }
  function strokeDamage(g: Gesture) {
    const rect = g.stroke?.takeDirtyBounds();
    if (!rect || !g.layer) return;
    repaint(draftLayerDamageBounds(g.layer, rect));
  }
  function pickColor(p: Point) {
    if (!composite.current || !working.current) return;
    paintDraft(composite.current, working.current);
    if (p.x < 0 || p.y < 0 || p.x >= working.current.width || p.y >= working.current.height) return;
    const pixel = composite.current.getContext("2d")!.getImageData(Math.floor(p.x), Math.floor(p.y), 1, 1).data;
    if (pixel[3]) setColor(`#${[pixel[0], pixel[1], pixel[2]].map(v => v.toString(16).padStart(2, "0")).join("")}`);
  }
  function scratchContext(width: number, height: number): CanvasRenderingContext2D {
    const canvas = selectionScratch.current ??= draftCanvas(width, height);
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const context = canvas.getContext("2d", { willReadFrequently: true })!;
    context.clearRect(0, 0, width, height);
    return context;
  }
  function wandSelect(p: Point, current: DraftWorkingDocument) {
    if (p.x < 0 || p.y < 0 || p.x >= current.width || p.y >= current.height) return;
    try {
      let image: ImageData, x = 0, y = 0;
      let inside: ((x: number, y: number) => boolean) | undefined;
      if (wandAllLayers) {
        const canvas = composite.current;
        if (!canvas) return;
        paintDraft(canvas, current);
        image = canvas.getContext("2d")!.getImageData(0, 0, current.width, current.height);
      } else {
        const layer = current.layers.find(candidate => candidate.id === selectedId);
        if (!layer || !layer.visible) { setError("请先选择要取样的可见图层"); return; }
        const backing = layerSurface(layer), bounds = draftLayerDocumentBounds(layer);
        const point = docToLayerPoint(layer, p);
        if (point.x < 0 || point.y < 0 || point.x >= backing.width || point.y >= backing.height) return;
        x = Math.max(0, Math.floor(bounds.x)); y = Math.max(0, Math.floor(bounds.y));
        const width = Math.min(current.width, Math.ceil(bounds.x + bounds.width)) - x;
        const height = Math.min(current.height, Math.ceil(bounds.y + bounds.height)) - y;
        if (width <= 0 || height <= 0) return;
        const context = scratchContext(width, height);
        const [a, b, c, d, e, f] = draftLayerTransform(layer);
        context.save(); context.setTransform(a, b, c, d, e - x, f - y);
        context.drawImage(backing, 0, 0); context.restore();
        image = context.getImageData(0, 0, width, height);
        // Exclude pixels whose centres only fall inside the transformed layer's bounding box.
        const [ix, iy, jx, jy, tx, ty] = draftLayerInverseTransform(layer);
        if (b !== 0 || c !== 0 || ![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isInteger)) inside = (px, py) => {
          const docX = x + px + .5, docY = y + py + .5;
          const layerX = ix * docX + jx * docY + tx, layerY = iy * docX + jy * docY + ty;
          return layerX >= 0 && layerY >= 0 && layerX < backing.width && layerY < backing.height;
        };
      }
      const found = draftWandSelection(image, p.x - x, p.y - y, { tolerance, contiguous: wandContiguous, inside });
      if (!found?.region) return;
      const incoming: DraftSelection = { ...found, x: found.x + x, y: found.y + y, feather,
        region: { ...found.region, x: found.region.x + x, y: found.region.y + y } };
      setSelection(combineDraftSelection(selection, incoming, selectionMode, { x: 0, y: 0, width: current.width, height: current.height }));
    } catch (e) { fail(e, "魔棒选区未能完成，请缩小范围后重试"); }
  }
  function changeFeather(value: number) {
    if (!Number.isFinite(value)) return;
    cancelGesture();
    const next = clamp(value, 0, 100);
    setFeather(next);
    setSelection(previous => previous ? { ...previous, feather: next } : null);
  }
  function paintable(): DraftSurface | null {
    const layer = working.current?.layers.find(l => l.id === selectedId);
    if (!layer || layer.kind !== "raster" || layer.locked || !layer.visible) {
      setError("请先选择可见且未锁定的绘画图层，或点击新建绘画层"); return null;
    }
    return layer;
  }
  function paintTarget(layer: DraftSurface): HTMLCanvasElement {
    return editTarget === "mask" && layer.maskCanvas ? layer.maskCanvas : layer.canvas;
  }
  function updateMask(layerId: string, action: "add" | "toggle" | "remove" | "apply") {
    cancelGesture(); finishText(); finishProperty(); setMaskMenu(null);
    const current = working.current, layer = current?.layers.find(candidate => candidate.id === layerId);
    if (!current || layer?.kind !== "raster" || layer.locked || interactionBusy) return;
    try {
      let next: DraftSurface;
      if (action === "add") {
        if (layer.maskCanvas) return;
        // Include the prospective mask before allocating its full-sized selection weights.
        checkDraftBudget({ ...current, layers: current.layers.map(candidate => candidate === layer ? { ...layer, maskCanvas: layer.canvas } : candidate) });
        const local = draftLayerSelection(layer, selection);
        const alpha = local ? draftSelectionFeatherMask(local, { x: 0, y: 0, width: layer.canvas.width, height: layer.canvas.height }) : undefined;
        next = { ...layer, maskCanvas: createDraftLayerMask(current, layer, alpha), maskEnabled: true };
      } else {
        if (!layer.maskCanvas) return;
        if (action === "toggle") next = { ...layer, maskEnabled: layer.maskEnabled === false };
        else if (action === "apply") next = applyDraftLayerMask(layer);
        else {
          const { maskCanvas: _canvas, maskEnabled: _enabled, ...base } = layer;
          next = base;
        }
      }
      record(current, { ...current, layers: current.layers.map(candidate => candidate === layer ? next : candidate) });
      if (action === "add") selectLayer(layer.id, "mask");
      else if (!next.maskCanvas && maskTargetId === layer.id) selectLayer(layer.id);
    } catch (error) { fail(error, "无法更新图层蒙版"); }
  }
  function onDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (busyRef.current || library.importing || loading || !working.current || gesture.current || event.button !== 0 || typing(event.target)
      || (event.target as Element).closest(".draft-view-tools")) return;
    event.preventDefault(); event.stopPropagation(); preview.current?.focus({ preventScroll: true });
    finishText(); finishProperty(); setError("");
    const p = point(event), current = working.current;
    cursorPosition.current = p; setCursor(p); setAltHeld(event.altKey);
    if (tool === "crop" && cropRect) {
      const handle = (event.target as HTMLElement).closest<HTMLElement>("[data-draft-crop-handle]")?.dataset.draftCropHandle as DraftCropHandle | undefined;
      if (!handle && (p.x < cropRect.x || p.y < cropRect.y || p.x > cropRect.x + cropRect.width || p.y > cropRect.y + cropRect.height)) return;
      gesture.current = { id: event.pointerId, start: p, last: p, before: current, kind: "crop", cropRect, cropHandle: handle ?? "move" };
      event.currentTarget.setPointerCapture(event.pointerId); return;
    }
    if (event.altKey || tool === "eyedropper") { pickColor(p); return; }
    if (tool === "wand") { wandSelect(p, current); return; }
    if (tool === "text") {
      const hit = draftHit(current, p.x, p.y);
      if (hit?.kind === "text") { startText(hit); return; }
      try {
        const width = Math.min(480, current.width), height = Math.min(200, current.height);
        const layer: DraftSurface = { ...rasterLayer(width, height, "文字"), kind: "text", x: clamp(p.x, 0, current.width - 1), y: clamp(p.y, 0, current.height - 1),
          text: { content: "", fontFamily: fonts[0], fontSize: 48, color: foreground.current, bold: false, align: "left", lineHeight: 1.25, letterSpacing: 0, boxWidth: width, boxHeight: height } };
        addLayer(layer); startText(layer);
      } catch (e) { fail(e); }
      return;
    }
    let layer: DraftSurface | undefined;
    let layerHandle: LayerHandle | undefined;
    let kind: Gesture["kind"] = tool === "eraser" ? "brush" : tool as Gesture["kind"];
    if (tool === "move") {
      const target = (event.target as Element).closest<HTMLElement>("[data-draft-resize], [data-draft-rotate]");
      layerHandle = LAYER_HANDLES.find(([name]) => name === target?.dataset.draftResize);
      layer = target ? current.layers.find(l => l.id === selectedId) : draftHit(current, p.x, p.y);
      if (layer?.id !== selectedId) selectLayer(layer?.id ?? "");
      if (!layer || layer.locked) return;
      kind = layerHandle ? "resize" : target?.dataset.draftRotate !== undefined ? "rotate" : "move";
    } else if (["brush", "eraser", "rect", "ellipse", "arrow"].includes(tool)) {
      layer = paintable() ?? undefined; if (!layer) return;
    }
    const g: Gesture = { id: event.pointerId, start: p, last: p, before: current, layer, kind, layerHandle };
    if (kind === "select" || kind === "lasso") { g.selectionMode = selectionMode; g.selectionBefore = selection; }
    if (kind === "lasso") { g.lassoPoints = [p]; setLassoPreview([p]); }
    if (layer && (kind === "brush" || kind === "rect" || kind === "ellipse" || kind === "arrow")) {
      g.target = paintTarget(layer);
      g.selectionBefore = draftLayerSelection(layer, selection);
    }
    if (kind === "brush" && layer && g.target) {
      g.lastBrushSample = brushPoint(event.nativeEvent, layer);
      g.stroke = new DraftBrushStroke(g.target, { color: foreground.current, size: size * layer.canvas.width / layer.width,
        hardness, opacity, flow: 1, smoothing, pressure, inertia, tip, tilt, mask: g.target === layer.maskCanvas,
        erase: tool === "eraser", selection: g.selectionBefore }, g.lastBrushSample);
      strokeDamage(g);
    }
    gesture.current = g;
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function updateLayerGesture(g: Gesture, p: Point, shift: boolean) {
    const layer = g.layer;
    if (!layer) return;
    const delta = { x: p.x - g.start.x, y: p.y - g.start.y };
    if (g.kind === "resize" && g.layerHandle) {
      patchLayer(layer.id, resizeLayerFromHandle(layer, g.layerHandle, delta, shift), false);
    } else if (g.kind === "rotate") {
      const cx = layer.x + layer.width / 2, cy = layer.y + layer.height / 2;
      const oldAngle = Math.atan2(g.last.y - cy, g.last.x - cx), angle = Math.atan2(p.y - cy, p.x - cx);
      const change = ((angle - oldAngle + 3 * Math.PI) % (2 * Math.PI) - Math.PI) * 180 / Math.PI;
      const previous = g.rotation ?? layer.rotation ?? 0;
      g.rotation = previous + change;
      const rotation = shift ? Math.round(g.rotation / 15) * 15 : g.rotation;
      const normalized = Math.abs(rotation) > 360 ? rotation % 360 : rotation;
      if (change || (working.current?.layers.find(candidate => candidate.id === layer.id)?.rotation ?? 0) !== normalized)
        patchLayer(layer.id, { rotation: normalized }, false);
    } else if (g.kind === "move") {
      patchLayer(layer.id, { x: clamp(layer.x + delta.x, -100000, 100000), y: clamp(layer.y + delta.y, -100000, 100000) }, false);
    }
    g.last = p;
  }
  function onMove(event: ReactPointerEvent<HTMLDivElement>) {
    viewport.onPointerMove(event);
    if (!working.current || !stage.current || event.isPropagationStopped()) return;
    const p = point(event);
    cursorPosition.current = p; setAltHeld(event.altKey);
    if ((event.target as Element).closest(".draft-view-tools,button,textarea")) {
      setCursor(null);
      if (!gesture.current) return;
    }
    cursorCircle.current?.setAttribute("cx", String(p.x)); cursorCircle.current?.setAttribute("cy", String(p.y));
    if (!gesture.current) { setCursor(library.open ? null : p); return; }
    const g = gesture.current;
    if (event.pointerId !== g.id) return;
    if (g.kind === "move" || g.kind === "resize" || g.kind === "rotate") {
      updateLayerGesture(g, p, event.shiftKey);
      return;
    }
    g.last = p;
    if (g.kind === "lasso") {
      let points = g.lassoPoints ?? [g.start];
      for (const sample of pointerSamples(event.nativeEvent)) points = appendDraftLassoPoint(points, point(sample));
      g.lassoPoints = points; setLassoPreview(points);
    } else if (g.kind === "crop" && g.cropRect && g.cropHandle) {
      setCropRect(resizeDraftCrop(g.cropRect, g.cropHandle, p.x - g.start.x, p.y - g.start.y, cropAspect()));
    } else if (g.stroke && g.layer) {
      const points: BrushPoint[] = [];
      for (const sample of pointerSamples(event.nativeEvent)) {
        const next = brushPoint(sample, g.layer);
        if (!sameBrushContact(g.lastBrushSample, next) || g.lastBrushSample?.time !== next.time) points.push(next);
        g.lastBrushSample = next;
      }
      g.stroke.append(points);
      strokeDamage(g);
    } else {
      let b = p;
      if (event.shiftKey && (g.kind === "rect" || g.kind === "ellipse")) {
        const side = Math.min(Math.abs(p.x - g.start.x), Math.abs(p.y - g.start.y));
        b = { x: g.start.x + Math.sign(p.x - g.start.x) * side, y: g.start.y + Math.sign(p.y - g.start.y) * side }; g.last = b;
      }
      setRubber({ kind: g.kind, a: g.start, b });
    }
  }
  function recordPixels(canvas: HTMLCanvasElement, patches: PixelPatch[]) {
    if (!patches.length) return;
    history.current.push({ bytes: patches.reduce((n, p) => n + p.before.byteLength + p.after.byteLength, 0),
      undo: () => applyPixelPatches(canvas, patches, "before"), redo: () => applyPixelPatches(canvas, patches, "after") });
    refresh(undefined, true);
  }
  function editPixels(canvas: HTMLCanvasElement, region: DraftRect | null, local: DraftSelection | null,
    edit: (context: CanvasRenderingContext2D) => void, { clear = false, maskAlpha }: { clear?: boolean; maskAlpha?: number } = {}) {
    const context = canvas.getContext("2d")!, selectionBounds = local ? draftSelectionFeatherBounds(local) : null;
    if (selectionBounds && (selectionBounds.width <= 0 || selectionBounds.height <= 0)) return;
    const x = clamp(Math.floor(Math.max(region?.x ?? 0, selectionBounds?.x ?? 0)), 0, canvas.width);
    const y = clamp(Math.floor(Math.max(region?.y ?? 0, selectionBounds?.y ?? 0)), 0, canvas.height);
    const right = clamp(Math.ceil(Math.min(region ? region.x + region.width : canvas.width,
      selectionBounds ? selectionBounds.x + selectionBounds.width : canvas.width)), 0, canvas.width);
    const bottom = clamp(Math.ceil(Math.min(region ? region.y + region.height : canvas.height,
      selectionBounds ? selectionBounds.y + selectionBounds.height : canvas.height)), 0, canvas.height);
    if (right <= x || bottom <= y) return;
    const width = right - x, height = bottom - y, bounds = { x, y, width, height };
    const before = context.getImageData(x, y, width, height).data;
    let after: Uint8ClampedArray;
    const feathered = local && (local.feather ?? 0) > 0;
    if (!feathered && maskAlpha === undefined) {
      context.save(); context.beginPath(); context.rect(x, y, width, height); context.clip();
      clipDraftSelection(context, local);
      if (clear) context.clearRect(x, y, width, height); else edit(context);
      context.restore();
      after = context.getImageData(x, y, width, height).data;
    } else {
      const scratch = scratchContext(width, height);
      scratch.save(); scratch.translate(-x, -y);
      if (!feathered) clipDraftSelection(scratch, local);
      if (clear) { scratch.fillStyle = "#fff"; scratch.fillRect(x, y, width, height); }
      else edit(scratch);
      scratch.restore();
      const pixels = scratch.getImageData(0, 0, width, height), weights = feathered && local ? draftSelectionFeatherMask(local, bounds) : null;
      const rgba = pixels.data;
      if (maskAlpha !== undefined) {
        for (let i = 0, j = 0; j < rgba.length; i++, j += 4) {
          const coverage = rgba[j + 3] / 255 * (weights ? weights[i] / 255 : 1), originalAlpha = before[j + 3];
          const alpha = Math.round(originalAlpha + (maskAlpha - originalAlpha) * coverage);
          if (alpha !== originalAlpha) {
            rgba[j] = rgba[j + 1] = rgba[j + 2] = alpha ? 255 : 0;
            rgba[j + 3] = alpha;
          } else {
            rgba[j] = before[j]; rgba[j + 1] = before[j + 1]; rgba[j + 2] = before[j + 2]; rgba[j + 3] = originalAlpha;
          }
        }
        context.putImageData(pixels, x, y);
        after = rgba;
      } else {
        if (weights) for (let i = 0; i < weights.length; i++) rgba[i * 4 + 3] *= weights[i] / 255;
        scratch.putImageData(pixels, 0, 0);
        context.save(); context.globalCompositeOperation = clear ? "destination-out" : "source-over";
        context.drawImage(scratch.canvas, x, y); context.restore();
        after = context.getImageData(x, y, width, height).data;
      }
    }
    if (after.some((channel, i) => channel !== before[i])) recordPixels(canvas, [{ ...bounds, before, after }]);
  }
  function drawShape(g: Gesture) {
    if (!g.layer || !g.target) return;
    const { layer, target, start: a, last: b } = g, mask = target === layer.maskCanvas;
    // Describe the same document-space shape the preview displays, then paint into backing space.
    const margin = Math.max(size * 5, 12 + size);
    const left = Math.min(a.x, b.x) - margin, top = Math.min(a.y, b.y) - margin;
    const right = Math.max(a.x, b.x) + margin, bottom = Math.max(a.y, b.y) + margin;
    const corners = [docToLayerPoint(layer, { x: left, y: top }), docToLayerPoint(layer, { x: right, y: top }),
      docToLayerPoint(layer, { x: right, y: bottom }), docToLayerPoint(layer, { x: left, y: bottom })];
    const x = Math.min(...corners.map(point => point.x)), y = Math.min(...corners.map(point => point.y));
    const region = { x, y, width: Math.max(...corners.map(point => point.x)) - x, height: Math.max(...corners.map(point => point.y)) - y };
    editPixels(target, region, g.selectionBefore ?? null, ctx => {
      ctx.transform(...draftLayerInverseTransform(layer));
      ctx.strokeStyle = mask ? "#fff" : foreground.current; ctx.lineWidth = size; ctx.lineJoin = "round"; ctx.lineCap = "round"; ctx.globalAlpha = opacity;
      ctx.beginPath();
      if (g.kind === "rect") ctx.rect(a.x, a.y, b.x - a.x, b.y - a.y);
      else if (g.kind === "ellipse") ctx.ellipse((a.x + b.x) / 2, (a.y + b.y) / 2, Math.abs(b.x - a.x) / 2, Math.abs(b.y - a.y) / 2, 0, 0, Math.PI * 2);
      else {
        ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y);
        const angle = Math.atan2(b.y - a.y, b.x - a.x), length = Math.max(size * 4, 12);
        ctx.moveTo(b.x + Math.cos(angle - Math.PI * .8) * length, b.y + Math.sin(angle - Math.PI * .8) * length);
        ctx.lineTo(b.x, b.y); ctx.lineTo(b.x + Math.cos(angle + Math.PI * .8) * length, b.y + Math.sin(angle + Math.PI * .8) * length);
      }
      ctx.stroke();
    }, { maskAlpha: mask ? maskColourAlpha(foreground.current) : undefined });
  }
  function onUp(event: ReactPointerEvent<HTMLDivElement>) {
    viewport.endPan();
    if (working.current && stage.current) {
      const p = point(event); cursorPosition.current = p;
      const bounds = preview.current?.getBoundingClientRect();
      setCursor(bounds && event.clientX >= bounds.left && event.clientX <= bounds.right && event.clientY >= bounds.top && event.clientY <= bounds.bottom ? p : null);
    }
    const g = gesture.current;
    if (!g || g.id !== event.pointerId) return;
    gesture.current = null;
    if (g.stroke && g.layer && g.target) {
      const last = brushPoint(event.nativeEvent, g.layer), previous = g.lastBrushSample;
      const samePosition = previous && previous.x === last.x && previous.y === last.y;
      recordPixels(g.target, g.stroke.finish(samePosition && (last.pressure === 0 || sameBrushContact(previous, last)) ? undefined : last));
    } else if (g.kind === "move" || g.kind === "resize" || g.kind === "rotate") {
      const end = point(event);
      if (end.x !== g.last.x || end.y !== g.last.y) updateLayerGesture(g, end, event.shiftKey);
      if (working.current && g.before !== working.current) record(g.before, working.current);
    } else if (g.kind === "crop") {
      if (cropRect) frameCrop(cropRect);
    } else if (g.kind === "lasso" || g.kind === "select") {
      const next = g.kind === "lasso" ? createDraftLasso(appendDraftLassoPoint(g.lassoPoints ?? [g.start], point(event), 0))
        : draftSelection(g.start, point(event), g.before);
      try { setSelection(combineDraftSelection(g.selectionBefore ?? null, next ? { ...next, feather } : null, g.selectionMode ?? "replace", { x: 0, y: 0, width: g.before.width, height: g.before.height })); }
      catch (e) { fail(e); }
    } else if (Math.hypot(g.last.x - g.start.x, g.last.y - g.start.y) > .5) drawShape(g);
    setRubber(null); setLassoPreview(null);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }
  function cancelGesture() {
    const g = gesture.current; gesture.current = null;
    if (g?.kind === "crop" && g.cropRect) setCropRect(g.cropRect);
    else if (g) { g.stroke?.cancel(); refresh(g.before); }
    setRubber(null); setLassoPreview(null); viewport.endPan();
    if (g && preview.current?.hasPointerCapture(g.id)) preview.current.releasePointerCapture(g.id);
  }
  useEffect(() => {
    const blur = () => { cancelGesture(); setCursor(null); setAltHeld(false); };
    const visibility = () => { if (document.hidden) blur(); };
    window.addEventListener("blur", blur); document.addEventListener("visibilitychange", visibility);
    return () => { window.removeEventListener("blur", blur); document.removeEventListener("visibilitychange", visibility); };
  }, []);

  function undo(redo = false) {
    if (busyRef.current || library.importing) return;
    if (gesture.current) { cancelGesture(); return; }
    finishText(); finishProperty();
    if (tool === "crop") { setCropRect(null); setCropViewBounds(null); setTool("move"); }
    if (redo ? history.current.redo() : history.current.undo()) {
      const layers = working.current?.layers ?? [];
      const layer = layers.find(candidate => candidate.id === selectedId);
      if (!layer) selectLayer(layers[layers.length - 1]?.id ?? "");
      else if (!layer.maskCanvas) setMaskTargetId("");
      setSelection(null); refresh(undefined, true);
    }
  }
  function fillOrClear(clear: boolean) {
    if (busyRef.current) return;
    cancelGesture(); finishText(); finishProperty();
    const layer = paintable(); if (!layer) return;
    const canvas = paintTarget(layer), mask = canvas === layer.maskCanvas;
    editPixels(canvas, null, draftLayerSelection(layer, selection), ctx => {
      ctx.globalAlpha = opacity; ctx.fillStyle = mask ? "#fff" : foreground.current;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }, { clear, maskAlpha: mask ? clear ? 0 : maskColourAlpha(foreground.current) : undefined });
  }
  function invertSelection() {
    const current = working.current;
    if (!current || !selection || interactionBusy || loading || closeConfirm) return;
    cancelGesture();
    try { setSelection(invertDraftSelection(selection, { x: 0, y: 0, width: current.width, height: current.height })); }
    catch (e) { fail(e); }
  }
  function removeLayer() {
    cancelGesture();
    const current = working.current, layer = current?.layers.find(l => l.id === selectedId);
    if (!current || !layer || layer.locked) return;
    finishText(); finishProperty();
    commit({ ...current, layers: current.layers.filter(l => l.id !== layer.id) });
    selectLayer(current.layers.find(l => l.id !== layer.id)?.id ?? "");
  }
  function reorder(direction: number) {
    cancelGesture(); finishText(); finishProperty();
    const current = working.current; if (!current) return;
    const index = current.layers.findIndex(l => l.id === selectedId), next = index + direction;
    if (index < 0 || next < 0 || next >= current.layers.length || current.layers[index].locked) return;
    const layers = [...current.layers]; [layers[index], layers[next]] = [layers[next], layers[index]]; commit({ ...current, layers });
  }
  async function importFiles(files: File[]) {
    if (!working.current || busyRef.current || !files.length) return;
    finishText(); finishProperty(); cancelGesture(); busyRef.current = true; setBusy(true); setError("");
    try {
      const before = working.current; let next = before;
      for (const file of files) {
        if (!file.type.startsWith("image/") || file.size > 30 * 1024 * 1024) throw new Error("请选择 30 MB 以内的图片");
        const url = URL.createObjectURL(file);
        try { const layer = await importedDraftLayer(url, file.name.replace(/\.[^.]+$/, ""), next); next = { ...next, layers: [...next.layers, layer] }; }
        finally { URL.revokeObjectURL(url); }
      }
      if (!mounted.current) return;
      record(before, next); selectLayer(next.layers[next.layers.length - 1].id);
      setSelection(null); chooseTool("move"); preview.current?.focus({ preventScroll: true });
    } catch (e) { if (mounted.current) fail(e, "导入图片失败，请重试"); }
    finally { busyRef.current = false; if (mounted.current) setBusy(false); }
  }
  function requestClose() {
    if (busyRef.current || library.importing) return;
    cancelGesture(); finishText(); finishProperty();
    if (revision.current !== savedRevision.current || pendingCrop) setCloseConfirm(true); else close();
  }
  async function save() {
    if (!working.current || busyRef.current || library.importing) return;
    cancelGesture(); finishText(); finishProperty();
    if (cropRect && !applyCrop()) return;
    const current = working.current;
    if (!dirty && !request.assetId && revision.current === 0) { close(); return; }
    busyRef.current = true; setBusy(true); setError("");
    try {
      const document = serializeDraft(current), dataUrl = draftPng(current);
      const attempt = saveAttempt.current?.revision === revision.current ? saveAttempt.current : { revision: revision.current, id: crypto.randomUUID() };
      saveAttempt.current = attempt;
      if (request.saveToCanvas) await request.saveToCanvas(document, dataUrl, attempt.id);
      else await api.saveDraftWorkspace({ document, dataUrl, projectId: request.projectId, saveId: attempt.id });
      savedRevision.current = attempt.revision;
      notifySuccess(request.saveToCanvas ? "草稿工程已保存到画板和素材库" : "草稿工程已保存到素材库"); close();
    } catch (e) { if (mounted.current) fail(e, "草稿保存失败，请重试"); }
    finally { busyRef.current = false; if (mounted.current) setBusy(false); }
  }
  async function exportPsd() {
    if (!working.current || busyRef.current || library.importing) return;
    finishText(); finishProperty(); cancelGesture();
    if (cropRect && !applyCrop()) return;
    busyRef.current = true; setBusy(true); setError("");
    try {
      const path = await saveFileDialog({ title: "导出草稿 PSD", defaultPath: "草稿.psd", filters: [{ name: "Photoshop", extensions: ["psd"] }] });
      if (!path) return;
      const current = working.current;
      const names = await api.layerExportFontNames(current.layers.flatMap(l => l.text ? [l.text.fontFamily] : []));
      const bytes = await exportDraftPsd(current, names);
      await api.layerExportPsd(path, exportBytesBase64(bytes)); notifySuccess("PSD 已导出");
    } catch (e) { fail(e, "导出 PSD 失败，请重试"); }
    finally { busyRef.current = false; if (mounted.current) setBusy(false); }
  }

  useEffect(() => {
    function key(event: KeyboardEvent) {
      if (closeConfirm || maskMenu) return;
      const command = event.ctrlKey || event.metaKey;
      const saveShortcut = command && event.key.toLowerCase() === "s";
      const select = event.target instanceof Element ? event.target.closest('[role="combobox"]') : null;
      if (select && !saveShortcut && (event.key !== "Escape" || select.getAttribute("aria-expanded") === "true")) return;
      if (library.handleKeyDown(event)) {
        if (event.key === "Tab" && !typing(event.target)) { cancelGesture(); finishText(); finishProperty(); }
        return;
      }
      if (event.target instanceof Element && event.target.closest("[data-draft-color-panel]") && !saveShortcut) return;
      if (event.key === "Alt") setAltHeld(true);
      if (event.isComposing) return;
      if (event.code === "Space") return; // useLayerViewport owns the temporary Hand.
      const input = typing(event.target);
      let handled = true;
      if (event.key === "Escape") {
        if (busyRef.current) { /* Keep the in-flight save and panel. */ }
        else if (gesture.current) cancelGesture();
        else if (editingText) finishText();
        else if (tool === "crop") chooseTool("move");
        else if (selection) setSelection(null);
        else requestClose();
      } else if (busyRef.current || loading) handled = false;
      else if (saveShortcut) void save();
      else if (input) handled = false;
      else if (command && event.key.toLowerCase() === "z") undo(event.shiftKey);
      else if (command && event.key.toLowerCase() === "y") undo(true);
      else if (command && event.key.toLowerCase() === "d") { cancelGesture(); setSelection(null); }
      else if (command && event.key.toLowerCase() === "a" && working.current) {
        cancelGesture(); setSelection({ x: 0, y: 0, width: working.current.width, height: working.current.height, feather });
      }
      else if (command && event.shiftKey && !event.altKey && event.key.toLowerCase() === "i") { if (!event.repeat) invertSelection(); }
      else if (event.key === "Enter" && tool === "crop") applyCrop();
      else if (event.key === "Delete" || event.key === "Backspace") { if (selection || editTarget === "mask") fillOrClear(true); else removeLayer(); }
      else if (!command && !event.altKey && event.key === "[") setSize(v => stepDraftBrushSize(v, -1));
      else if (!command && !event.altKey && event.key === "]") setSize(v => stepDraftBrushSize(v, 1));
      else if (!command && !event.altKey) {
        const entry = TOOLS.find(t => t[2] && t[2].toLowerCase() === event.key.toLowerCase());
        if (entry) chooseTool(entry[0]); else handled = false;
      } else handled = false;
      if (handled) { event.preventDefault(); event.stopImmediatePropagation(); }
    }
    const keyUp = (event: KeyboardEvent) => { if (event.key === "Alt") setAltHeld(false); };
    window.addEventListener("keydown", key, true); window.addEventListener("keyup", keyUp, true);
    return () => { window.removeEventListener("keydown", key, true); window.removeEventListener("keyup", keyUp, true); };
  });

  const property = (name: string, value: number, min: number, max: number, onChange: (value: number) => void, step = 1) => <label>{name}<input aria-label={name} type="number" value={Math.round(value * 100) / 100} min={min} max={max} step={step}
    onFocus={beginProperty} onBlur={finishProperty} onChange={event => { beginProperty(); const v = event.currentTarget.valueAsNumber; if (Number.isFinite(v)) onChange(clamp(v, min, max)); }} /></label>;
  const brushCursor = !!cursor && ["brush", "eraser"].includes(tool) && !viewport.spaceHeld && !viewport.panning && !altHeld && !interactionBusy && !library.open && !closeConfirm;
  const cropOffset = tool === "crop" && cropViewBounds && doc ? {
    x: (doc.width / 2 - cropViewBounds.x - cropViewBounds.width / 2) * effectiveScale,
    y: (doc.height / 2 - cropViewBounds.y - cropViewBounds.height / 2) * effectiveScale,
  } : { x: 0, y: 0 };
  const layerFrame = selected?.visible && tool === "move" ? selected : undefined;
  const frameCorners = layerFrame ? [layerFramePoint(layerFrame, 0, 0), layerFramePoint(layerFrame, 1, 0),
    layerFramePoint(layerFrame, 1, 1), layerFramePoint(layerFrame, 0, 1)] : [];
  const frameRotation = layerFrame ? layerFramePoint(layerFrame, .5, -25 / (effectiveScale * layerFrame.height)) : null;
  const frameTop = layerFrame ? layerFramePoint(layerFrame, .5, 0) : null;
  const isSelectionTool = tool === "select" || tool === "lasso" || tool === "wand";
  const inlineTransform = selected?.text ? draftLayerTransform(selected).map(value => value * fit).join(",") : "";
  const rubberRect = rubber && doc ? draftSelection(rubber.a, rubber.b, doc) : null;
  return <><ModalShell title="草稿编辑器" className="draft-editor" width="lg" preventClose showCloseButton={false} onClose={requestClose}
    panelProps={{ onKeyDown: event => { if (event.key !== "Tab") event.stopPropagation(); }, onKeyUp: event => event.stopPropagation(), onPaste: event => {
      if (typing(event.target) || library.open || interactionBusy) return; const files = Array.from(event.clipboardData.files); if (files.length) { event.preventDefault(); void importFiles(files); }
    } }} headerActions={<>
      <button className="draft-action" aria-label="素材库" title="素材库 · Tab" aria-expanded={library.open} disabled={!doc || interactionBusy || loading || closeConfirm} onClick={() => { cancelGesture(); finishText(); finishProperty(); library.toggle(); }}><ImagePlus size={15} />素材库 <kbd>Tab</kbd></button>
      <span className="draft-save-state">{dirty ? "有未保存的修改" : doc ? "本地草稿" : ""}</span>
      <button className="draft-action" disabled={!doc || interactionBusy} onClick={() => void exportPsd()}>导出 PSD</button>
      <button className="draft-primary" disabled={!doc || interactionBusy || loading || (!dirty && !request.assetId)} onClick={() => void save()}><Save size={15} />{interactionBusy ? "正在处理…" : request.saveToCanvas ? "保存到画板" : "保存工程"}</button>
      <button className="draft-icon" aria-label="关闭草稿" title="关闭草稿" disabled={interactionBusy} onClick={event => {
        event.currentTarget.focus({ preventScroll: true }); requestClose();
      }}><X size={18} /></button>
    </>}>
    {error && !closeConfirm && <div role="alert" className="draft-error">{userErrorMessage(error, "草稿操作失败，请重试")}<button aria-label="收起提示" onClick={() => setError("")}><X size={14} /></button></div>}
    {loading ? <div className="draft-empty" role="status">正在读取草稿…</div> : !doc ? <div className="draft-empty"><p>草稿未能打开。关闭后重新选择图片。</p></div> : <>
      <div className="draft-options"><div className="draft-history"><button title="撤销 · ⌘/Ctrl Z" aria-label="撤销" disabled={interactionBusy || !history.current.canUndo} onClick={() => undo()}><Undo2 size={17} /></button><button title="重做 · ⌘/Ctrl Shift Z" aria-label="重做" disabled={interactionBusy || !history.current.canRedo} onClick={() => undo(true)}><Redo2 size={17} /></button></div>
        {tool === "crop" && cropRect ? <>
          <label>比例<TacticalSelect aria-label="裁剪比例" value={cropRatio} disabled={interactionBusy}
            portalContainer={portalContainer} menuClassName="draft-select-menu" onValueChange={changeCropRatio}>
            <option value="free">自由</option><option value="original">原始比例</option>{["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3"].map(ratio => <option key={ratio}>{ratio}</option>)}
          </TacticalSelect></label>
          <label>宽<input aria-label="裁剪宽度" type="number" min="1" max="4096" value={cropRect.width} disabled={interactionBusy} onChange={e => changeCropSize("width", e.currentTarget.valueAsNumber)} />px</label>
          <label>高<input aria-label="裁剪高度" type="number" min="1" max="4096" value={cropRect.height} disabled={interactionBusy} onChange={e => changeCropSize("height", e.currentTarget.valueAsNumber)} />px</label>
          <button className="draft-primary" disabled={interactionBusy} onClick={applyCrop}><Check size={14} />应用裁剪</button>
          <button className="draft-action" disabled={interactionBusy} onClick={() => chooseTool("move")}>取消裁剪</button>
        </> : <>
        {isSelectionTool && <><div className="draft-selection-modes" role="group" aria-label="选区模式">
          {([["replace", "新选区"], ["add", "增选"], ["subtract", "减选"]] as const).map(([mode, label]) => <button key={mode} aria-pressed={selectionMode === mode} disabled={interactionBusy} onClick={() => { cancelGesture(); setSelectionMode(mode); }}>{label}</button>)}
        </div><button className="draft-action" disabled={interactionBusy || closeConfirm || !selection} title="反选 · ⌘/Ctrl Shift I" onClick={invertSelection}>反选</button>
          <label>羽化<input aria-label="羽化" type="number" min="0" max="100" value={feather} disabled={interactionBusy} onChange={e => changeFeather(e.currentTarget.valueAsNumber)} />px</label></>}
        {tool === "wand" && <>
          <label>容差<input aria-label="容差" type="number" min="0" max="255" value={tolerance} disabled={interactionBusy}
            onChange={e => { const value = e.currentTarget.valueAsNumber; if (Number.isFinite(value)) setTolerance(clamp(value, 0, 255)); }} /></label>
          <label className="draft-pressure"><input type="checkbox" checked={wandContiguous} disabled={interactionBusy} onChange={e => setWandContiguous(e.currentTarget.checked)} />连续</label>
          <label className="draft-pressure"><input type="checkbox" checked={wandAllLayers} disabled={interactionBusy} onChange={e => setWandAllLayers(e.currentTarget.checked)} />对所有图层取样</label>
        </>}
        {tool === "move" && selected && <>
          <label>角度<input aria-label="旋转角度" type="number" min="-360" max="360" step="0.01" disabled={interactionBusy || selected.locked}
            value={angleDraft ?? Math.round((selected.rotation ?? 0) * 100) / 100} onFocus={beginProperty}
            onKeyDown={event => { if (event.key === "Enter") event.currentTarget.blur(); }}
            onBlur={() => { setAngleDraft(null); finishProperty(); }}
            onChange={event => {
              beginProperty(); setAngleDraft(event.currentTarget.value);
              const value = event.currentTarget.valueAsNumber;
              if (Number.isFinite(value)) patchLayer(selected.id, { rotation: clamp(value, -360, 360) }, false);
            }} />°</label>
          <button className="draft-icon" title="水平翻转" aria-label="水平翻转" aria-pressed={selected.flipX ?? false}
            disabled={interactionBusy || selected.locked} onClick={() => patchLayer(selected.id, { flipX: !selected.flipX })}><FlipHorizontal2 size={16} /></button>
          <button className="draft-icon" title="垂直翻转" aria-label="垂直翻转" aria-pressed={selected.flipY ?? false}
            disabled={interactionBusy || selected.locked} onClick={() => patchLayer(selected.id, { flipY: !selected.flipY })}><FlipVertical2 size={16} /></button>
        </>}
        {selection && <button className="draft-action" disabled={interactionBusy} title="取消选区 · ⌘/Ctrl D" onClick={() => { cancelGesture(); setSelection(null); }}>取消选区</button>}
        <label className="draft-color">颜色<input aria-label="前景颜色" type="color" value={color} onChange={e => setColor(e.target.value)} disabled={interactionBusy} /></label>
        <label>大小<DraftBrushSizeInput key={tool === "eraser" ? "eraser" : "brush"} aria-label={`${tool === "eraser" ? "橡皮" : "画笔"}大小`} value={size} onChange={setSize} disabled={interactionBusy} />px</label>
        <label>硬度<input aria-label={`${tool === "eraser" ? "橡皮" : "画笔"}硬度`} type="range" min="0" max="100" value={hardness * 100} disabled={interactionBusy} onChange={e => setHardness(Number(e.target.value) / 100)} /></label>
        <label>不透明度<input aria-label={`${tool === "eraser" ? "橡皮" : "画笔"}不透明度`} type="number" min="1" max="100" value={Math.round(opacity * 100)} disabled={interactionBusy} onChange={e => setOpacity(clamp(Number(e.target.value), 1, 100) / 100)} />%</label>
        <label>平滑<input aria-label={`${tool === "eraser" ? "橡皮" : "画笔"}平滑`} type="range" min="0" max="80" value={smoothing * 100} disabled={interactionBusy} onChange={e => setSmoothing(Number(e.target.value) / 100)} /></label>
        {["brush", "eraser"].includes(tool) && <><label className="draft-pressure" title="数位笔力度控制笔径，鼠标保持设定大小"><input type="checkbox" aria-label="压感" checked={pressure} disabled={interactionBusy} onChange={e => setPressure(e.target.checked)} />压感</label>
          <label title="拖动时笔迹延后跟随，强度越大越稳定；松笔补齐到末端">惯性<input aria-label={`${tool === "eraser" ? "橡皮" : "画笔"}惯性`} type="range" min="0" max="100" value={inertia * 100} disabled={interactionBusy} onChange={e => setInertia(Number(e.target.value) / 100)} /><output>{Math.round(inertia * 100)}%</output></label>
          <label>笔尖<TacticalSelect className="draft-tip-select" aria-label="笔尖" value={tip} disabled={interactionBusy}
            portalContainer={portalContainer} menuClassName="draft-select-menu" onValueChange={value => setTip(value as DraftBrushTip)}>
            {(Object.keys(TIP_LABELS) as DraftBrushTip[]).map(value => <option key={value} value={value}>{TIP_LABELS[value]}</option>)}
          </TacticalSelect></label>
          <label className="draft-pressure" title="使用数位笔倾斜方向改变笔尖"><input type="checkbox" aria-label="笔尖倾斜" checked={tilt}
            disabled={interactionBusy} onChange={e => setTilt(e.target.checked)} />倾斜</label></>}
        </>}
        <button className="draft-icon draft-layers-toggle" aria-label="切换图层面板" aria-pressed={showLayers} onClick={() => setShowLayers(v => !v)}><Layers size={18} /></button>
      </div>
      <div className={`draft-layout${showLayers ? "" : " is-layers-hidden"}`}>
        <div className="draft-tools" role="toolbar" aria-label="草稿工具">{TOOLS.map(([id, label, key, Icon]) => <button key={id} aria-label={label} aria-pressed={tool === id} title={`${label}${key ? ` · ${key}` : ""}`} disabled={interactionBusy} onClick={() => chooseTool(id)}><Icon size={19} /></button>)}<div className="draft-tools-rule" /><button aria-label="导入图片" title="导入图片，也可粘贴或拖入" disabled={interactionBusy} onClick={() => fileInput.current?.click()}><ImagePlus size={20} /></button></div>
        <div ref={preview} tabIndex={0} aria-label="草稿画布" className={`draft-preview${brushCursor ? " is-brush-cursor" : ""}${tool === "crop" ? " is-cropping" : ""}${viewport.spaceHeld ? " is-pan-ready" : ""}${viewport.panning ? " is-panning" : ""}`}
          onPointerDownCapture={event => { if (!interactionBusy && !gesture.current) viewport.onPointerDownCapture(event); }} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp}
          onPointerCancel={cancelGesture} onLostPointerCapture={() => { if (gesture.current) cancelGesture(); }} onPointerLeave={() => setCursor(null)}
          onDoubleClick={event => { if (viewport.blocksDoubleClick() || interactionBusy || (event.target as Element).closest("button")) return; if (tool === "crop") { applyCrop(); return; } const layer = draftHit(doc, point(event).x, point(event).y); if (layer?.kind === "text") startText(layer); }}
          onDragOver={event => { event.preventDefault(); event.stopPropagation(); }} onDrop={event => { if (library.handleDrop(event)) return; event.preventDefault(); event.stopPropagation(); if (interactionBusy) return; void importFiles(Array.from(event.dataTransfer.files)); }}>
          <div className="draft-stage" ref={stage} style={{ width: doc.width * fit, height: doc.height * fit, transform: `translate(${viewport.view.x + cropOffset.x}px, ${viewport.view.y + cropOffset.y}px) scale(${viewport.view.zoom})` }}>
            <canvas data-draft-canvas ref={composite} width={doc.width} height={doc.height} />
            {tool === "crop" && cropRect && <DraftCropPreview doc={doc} rect={cropRect} fit={fit} scale={effectiveScale} epoch={epoch} />}
            <svg className="draft-overlay" viewBox={`0 0 ${doc.width} ${doc.height}`}>
              {selection && (!lassoPreview || selectionMode !== "replace") && <SelectionOutline path={selectionPath} zoom={viewport.view.zoom} />}
              {lassoPreview && <SelectionOutline preview lasso path={lassoPreview.map((p, i) => `${i ? "L" : "M"}${p.x},${p.y}`).join(" ")} zoom={viewport.view.zoom} />}
              {rubber && rubber.kind === "arrow" ? <line x1={rubber.a.x} y1={rubber.a.y} x2={rubber.b.x} y2={rubber.b.y} stroke={color} strokeWidth={size} /> : rubberRect && (rubber?.kind === "select" ? <SelectionOutline preview path={draftSelectionSvgPath(rubberRect)} zoom={viewport.view.zoom} /> : rubber?.kind === "ellipse" ? <ellipse cx={rubberRect.x + rubberRect.width / 2} cy={rubberRect.y + rubberRect.height / 2} rx={rubberRect.width / 2} ry={rubberRect.height / 2} fill="none" stroke={color} strokeWidth={size} /> : <rect {...rubberRect} fill="none" stroke={rubber?.kind === "rect" ? color : "#588af8"} strokeWidth={rubber?.kind === "rect" ? size : 1 / effectiveScale} />)}
              {layerFrame && <polygon data-draft-selected-layer={layerFrame.id} points={frameCorners.map(point => `${point.x},${point.y}`).join(" ")}
                className="draft-layer-frame" fill="none" strokeWidth={1.5 / effectiveScale} />}
              {layerFrame && !layerFrame.locked && frameRotation && frameTop && <line className="draft-layer-frame" x1={frameTop.x} y1={frameTop.y}
                x2={frameRotation.x} y2={frameRotation.y} strokeWidth={1 / effectiveScale} />}
              {brushCursor && cursor && <circle className="draft-brush-cursor" ref={cursorCircle} cx={cursorPosition.current?.x ?? cursor.x} cy={cursorPosition.current?.y ?? cursor.y} r={size / 2} fill="none" stroke="#777" strokeWidth={1 / effectiveScale} />}
            </svg>
            {tool === "crop" && cropRect && <DraftCropOverlay rect={cropRect} width={doc.width} height={doc.height} fit={fit} zoom={viewport.view.zoom} disabled={interactionBusy}
              onNudge={(handle, dx, dy) => { const next = resizeDraftCrop(cropRect, handle, dx, dy, cropAspect()); setCropRect(next); frameCrop(next); }} />}
            {layerFrame && !layerFrame.locked && LAYER_HANDLES.map(([name, u, v, label, cursor]) => {
              const handle = layerFramePoint(layerFrame, u, v);
              return <button key={name} type="button" data-draft-resize={name} aria-label={label} tabIndex={-1}
                title={u !== .5 && v !== .5 ? "拖动等比缩放 · Shift 自由缩放" : label} disabled={interactionBusy}
                className="draft-resize" style={{ left: handle.x * fit, top: handle.y * fit, cursor, transform: `translate(-50%, -50%) scale(${1 / viewport.view.zoom})` }} />;
            })}
            {layerFrame && !layerFrame.locked && frameRotation && <button type="button" data-draft-rotate aria-label="旋转图层" tabIndex={-1}
              title="拖动旋转 · Shift 按 15° 吸附" className="draft-layer-rotate" disabled={interactionBusy}
              style={{ left: frameRotation.x * fit, top: frameRotation.y * fit, transform: `translate(-50%, -50%) scale(${1 / viewport.view.zoom})` }}><RotateCw size={14} /></button>}
            {editingText && selected?.id === editingText && selected.text && <textarea ref={inlineText} className="draft-inline-text" aria-label="画布文字" value={selected.text.content} placeholder="输入文字" maxLength={5000}
              style={{ left: 0, top: 0, width: selected.text.boxWidth, height: selected.text.boxHeight,
                transform: `matrix(${inlineTransform})`, fontFamily: selected.text.fontFamily,
                fontSize: selected.text.fontSize, fontWeight: selected.text.bold ? 700 : 400, lineHeight: selected.text.lineHeight, letterSpacing: selected.text.letterSpacing, textAlign: selected.text.align, color: "transparent", caretColor: selected.text.color }}
              onPointerDown={event => event.stopPropagation()} onChange={e => patchText({ content: e.target.value })} onBlur={finishText} />}
          </div>
          <div className="draft-view-tools layer-view-tools"><button aria-label="缩小视图" onClick={() => viewport.zoomBy(.8)}>−</button><output>{Math.round(effectiveScale * 100)}%</output><button aria-label="放大视图" onClick={() => viewport.zoomBy(1.25)}>+</button><button title="适应窗口" aria-label="适应窗口" onClick={viewport.reset}><Maximize size={14} /></button></div>
        </div>
        {showLayers && <aside className="draft-sidebar" aria-label="图层面板">
          <div className="draft-color-tools">
            <button className="draft-fill-selection" aria-label="填充选区" title="用前景色填充选区" disabled={interactionBusy || closeConfirm || !selection || selection.width <= 0 || selection.height <= 0 || selected?.kind !== "raster" || selected.locked || !selected.visible} onClick={() => fillOrClear(false)}><PaintBucket size={18} /><span>填充</span></button>
            <DraftColorPanel color={color} onChange={setColor} disabled={interactionBusy || closeConfirm} />
          </div>
          <div className="draft-sidebar-title"><strong>图层</strong><span>{doc.layers.length} / 32</span></div>
          {selected && <fieldset className="draft-layer-composite" disabled={interactionBusy || selected.locked}>
            <label>混合模式<TacticalSelect aria-label="混合模式" value={selected.blendMode ?? "normal"}
              portalContainer={portalContainer} menuClassName="draft-select-menu" onValueChange={value => patchLayer(selected.id, { blendMode: value as DraftBlendMode })}>
              {DRAFT_BLEND_MODES.map(mode => <option key={mode} value={mode}>{BLEND_LABELS[mode]}</option>)}
            </TacticalSelect></label>
            <label>不透明度<input aria-label="图层不透明度" type="range" min="0" max="100" value={selected.opacity * 100}
              onPointerDown={beginProperty} onPointerUp={finishProperty} onFocus={beginProperty} onBlur={finishProperty}
              onChange={e => { beginProperty(); patchLayer(selected.id, { opacity: Number(e.target.value) / 100 }, false); }} /></label>
          </fieldset>}
          <div className="draft-layer-actions">
            <button aria-label="新建绘画层" title="新建绘画层" disabled={interactionBusy} onClick={() => { try { addLayer(rasterLayer(doc.width, doc.height, `绘画图层 ${doc.layers.length + 1}`)); } catch (e) { fail(e); } }}><Plus size={17} /></button>
            <button aria-label="复制图层" title="复制图层" disabled={interactionBusy || !selected} onClick={() => {
              cancelGesture(); finishText(); finishProperty();
              const current = working.current, source = current?.layers.find(layer => layer.id === selectedId);
              if (current && source) try { addLayer(duplicateDraftLayer(source, current)); } catch (e) { fail(e); }
            }}><Copy size={15} /></button>
            <button aria-label="添加蒙版" title="添加蒙版" disabled={interactionBusy || selected?.kind !== "raster" || selected.locked || !!selected.maskCanvas}
              onClick={() => updateMask(selectedId, "add")}><Scan size={16} /></button>
            <button aria-label="图层上移" title="图层上移" disabled={interactionBusy || !selected || selected.locked} onClick={() => reorder(1)}><ArrowUp size={16} /></button>
            <button aria-label="图层下移" title="图层下移" disabled={interactionBusy || !selected || selected.locked} onClick={() => reorder(-1)}><ArrowDown size={16} /></button>
            <button aria-label="删除图层" title="删除图层" disabled={interactionBusy || !selected || selected.locked} onClick={removeLayer}><Trash2 size={15} /></button>
          </div>
          <div className="draft-layer-list">{[...doc.layers].reverse().map(layer => <div className={`draft-layer-row${layer.id === selectedId ? " is-selected" : ""}`} key={layer.id} data-draft-layer={layer.id}>
            <button aria-label={`${layer.visible ? "隐藏" : "显示"} ${layer.name}`} disabled={interactionBusy} onClick={() => patchLayer(layer.id, { visible: !layer.visible })}>{layer.visible ? <Eye size={15} /> : <EyeOff size={15} />}</button>
            <button className="draft-layer-select" aria-pressed={layer.id === selectedId && editTarget === "layer"} disabled={interactionBusy}
              onClick={() => { cancelGesture(); finishText(); finishProperty(); selectLayer(layer.id); }} onDoubleClick={() => startText(layer)}>
              <span className="draft-layer-symbol">{layer.kind === "text" ? <Type size={17} /> : <Square size={16} />}</span><span>{layer.name}</span>
            </button>
            {layer.maskCanvas && <>
              <button className="draft-mask-thumbnail" aria-label={`编辑蒙版 ${layer.name}`} aria-pressed={layer.id === selectedId && editTarget === "mask"}
                title={layer.maskEnabled === false ? "编辑蒙版（已停用）" : "编辑蒙版"} disabled={interactionBusy || layer.locked}
                onClick={() => { cancelGesture(); finishText(); finishProperty(); selectLayer(layer.id, "mask"); }}>
                <MaskThumbnail mask={layer.maskCanvas} revision={revision.current} />
                {layer.maskEnabled === false && <span className="draft-mask-status"><X size={16} /></span>}
              </button>
              <button className="draft-mask-actions" aria-label={`蒙版操作 ${layer.name}`} title="蒙版操作" aria-haspopup="menu"
                aria-expanded={maskMenu?.layerId === layer.id} disabled={interactionBusy || layer.locked}
                onClick={event => {
                  const anchor = event.currentTarget;
                  cancelGesture(); finishText(); finishProperty();
                  setMaskMenu(previous => previous?.layerId === layer.id ? null : { layerId: layer.id, anchor });
                }}><Ellipsis size={15} /></button>
            </>}
            <button aria-label={`${layer.locked ? "解锁" : "锁定"} ${layer.name}`} disabled={interactionBusy} onClick={() => patchLayer(layer.id, { locked: !layer.locked })}>{layer.locked ? <Lock size={14} /> : <Unlock size={14} />}</button>
          </div>)}</div>
          {maskMenu && maskMenuLayer?.maskCanvas && <ContextMenu anchor={maskMenu.anchor} className="draft-select-menu" label="蒙版操作" onClose={() => setMaskMenu(null)}>
            <button type="button" role="menuitem" className="app-context-item" onClick={() => updateMask(maskMenu.layerId, "toggle")}>
              {maskMenuLayer.maskEnabled === false ? "启用蒙版" : "停用蒙版"}
            </button>
            <button type="button" role="menuitem" className="app-context-item" onClick={() => updateMask(maskMenu.layerId, "apply")}>应用蒙版</button>
            <button type="button" role="menuitem" className="app-context-item is-danger" onClick={() => updateMask(maskMenu.layerId, "remove")}>删除蒙版</button>
          </ContextMenu>}
          {selected && <fieldset className="draft-properties" disabled={interactionBusy || selected.locked}><label>名称<input aria-label="图层名称" maxLength={200} value={selected.name} onFocus={beginProperty} onBlur={finishProperty} onChange={e => { beginProperty(); patchLayer(selected.id, { name: e.target.value }, false); }} /></label>
            <div className="draft-fields">{property("位置 X", selected.x, -100000, 100000, x => patchLayer(selected.id, { x }, false))}{property("位置 Y", selected.y, -100000, 100000, y => patchLayer(selected.id, { y }, false))}
              {property("图层宽度", selected.width, 1, Math.min(4096, 4096 * selected.width / selected.height), width => patchLayer(selected.id, { width, height: selected.height * width / selected.width }, false))}{property("图层高度", selected.height, 1, Math.min(4096, 4096 * selected.height / selected.width), height => patchLayer(selected.id, { height, width: selected.width * height / selected.height }, false))}</div>
            {selected.text && <div className="draft-text-properties"><button className="draft-action" onClick={() => startText(selected)}>编辑画布文字</button>
              <label>字体<TacticalSelect aria-label="文字字体" value={selected.text.fontFamily}
                portalContainer={portalContainer} menuClassName="draft-select-menu" onValueChange={fontFamily => patchLayer(selected.id, { text: { ...selected.text!, fontFamily } })}>
                {Array.from(new Set([selected.text.fontFamily, ...fonts])).map(font => <option key={font} value={font}>{font}</option>)}
              </TacticalSelect></label>
              {property("字号", selected.text.fontSize, 1, 2000, fontSize => patchText({ fontSize }))}
              <label>文字颜色<input type="color" aria-label="文字颜色" value={selected.text.color} onChange={e => patchLayer(selected.id, { text: { ...selected.text!, color: e.target.value } })} /></label>
              <label className="draft-check"><input type="checkbox" checked={selected.text.bold} onChange={e => patchLayer(selected.id, { text: { ...selected.text!, bold: e.target.checked } })} />粗体</label>
              <label>对齐<TacticalSelect aria-label="文字对齐" value={selected.text.align}
                portalContainer={portalContainer} menuClassName="draft-select-menu" onValueChange={align => patchLayer(selected.id, { text: { ...selected.text!, align: align as LayerText["align"] } })}>
                <option value="left">左对齐</option><option value="center">居中</option><option value="right">右对齐</option>
              </TacticalSelect></label>
            </div>}
          </fieldset>}
        </aside>}
      </div>
      <div className="draft-status"><span>{doc.width} × {doc.height} px</span><span><Hand size={13} />{tool === "crop" ? "拖动边框裁剪或扩展 · Enter 确认 · Esc 取消" : isSelectionTool ? `${tool === "wand" ? "单击选取相近颜色" : tool === "lasso" ? "拖动圈出范围 · 松手闭合" : "拖动框选范围"} · Delete 清除像素 · Esc 取消` : "空格拖动 · Alt 取色 · [ ] 调整笔径"}</span><span>撤销占用 {(history.current.bytes / 1024 / 1024).toFixed(1)} MB</span></div>
    </>}
    {library.panel}
    <input ref={fileInput} type="file" accept="image/png,image/jpeg,image/webp,image/gif,image/bmp" multiple hidden onChange={e => { void importFiles(Array.from(e.target.files ?? [])); e.target.value = ""; }} />
  </ModalShell>
    {closeConfirm && <ModalShell title="保存草稿修改？" className="draft-close-dialog" preventClose={interactionBusy}
      onClose={() => setCloseConfirm(false)} footer={<>
        <button type="button" className="app-modal-button is-danger" disabled={interactionBusy} onClick={close}>放弃修改</button>
        <button type="button" className="app-modal-button" data-modal-autofocus disabled={interactionBusy} onClick={() => setCloseConfirm(false)}>继续编辑</button>
        <button type="button" className="app-modal-button is-primary" disabled={interactionBusy} onClick={() => void save()}>保存并退出</button>
      </>}>
      <p className="text-[13px] leading-6 text-muted">保存后可再次打开并继续编辑图层。</p>
      {error && <p role="alert" className="draft-error">{userErrorMessage(error, "草稿操作失败，请重试")}</p>}
    </ModalShell>}
  </>;
}
