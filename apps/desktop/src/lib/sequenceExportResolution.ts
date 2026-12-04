import { RATIOS } from "../components/creation/ratios.ts";
import type { SequenceSlot } from "./canvasVideoSequence";
import type { Asset } from "./types";

interface Dimensions {
  width: number;
  height: number;
}

export interface ExportResolutionOption extends Dimensions {
  id: string;
  label: string;
}

export interface ExportRatioOption {
  id: string;
  label: string;
  w: number | null;
  h: number | null;
}

export const EXPORT_RATIOS: readonly ExportRatioOption[] = [
  { id: "source", label: "原比例", w: null, h: null },
  ...["16:9", "9:16", "1:1", "4:3", "3:4", "3:2", "2:3"].flatMap(id => {
    const ratio = RATIOS.find(option => option.key === id);
    return ratio ? [{ id, label: id, w: ratio.w, h: ratio.h }] : [];
  }),
];

const maxDimension = 8192;
const levels = [[480, "480p"], [720, "720p"], [1080, "1080p"], [1440, "2K"], [2160, "4K"]] as const;

export function normalizeExportDimensions(width?: number | null, height?: number | null): Dimensions | null {
  if (width == null || height == null || !Number.isInteger(width) || !Number.isInteger(height) ||
      Math.min(width, height) < 2 || Math.max(width, height) > 0xffffffff) return null;
  const scale = Math.min(1, maxDimension / Math.max(width, height));
  const even = (size: number) => Math.max(2, Math.min(maxDimension, Math.floor(size / 2) * 2));
  return { width: even(width * scale), height: even(height * scale) };
}

export function resolveFirstSlotResolution(
  slots: readonly SequenceSlot[],
  assets: ReadonlyMap<string, Asset>,
  fallback?: Dimensions | null,
): Dimensions {
  for (const slot of slots) {
    const asset = assets.get(slot.assetId ?? slot.referenceAssetId ?? "");
    const dimensions = normalizeExportDimensions(asset?.width, asset?.height);
    if (dimensions) return dimensions;
  }
  return normalizeExportDimensions(fallback?.width, fallback?.height) ?? { width: 1280, height: 720 };
}

export function applyExportAspectRatio(source: Dimensions, ratioId: string): Dimensions {
  const ratio = EXPORT_RATIOS.find(option => option.id === ratioId);
  if (!ratio || ratio.w === null || ratio.h === null) return source;
  const short = Math.min(source.width, source.height);
  const landscape = ratio.w >= ratio.h;
  const long = Math.round(short * (landscape ? ratio.w / ratio.h : ratio.h / ratio.w));
  return normalizeExportDimensions(landscape ? long : short, landscape ? short : long) ?? source;
}

export function buildExportResolutionOptions(source: Dimensions, ratioId = "source"): ExportResolutionOption[] {
  const target = applyExportAspectRatio(source, ratioId);
  const sizeLabel = ({ width, height }: Dimensions) => `${width}×${height}`;
  const options = [{ id: "source", ...target, label: `默认 · ${sizeLabel(target)}` }];
  const seen = new Set([sizeLabel(target)]);
  const ratio = EXPORT_RATIOS.find(option => option.id === ratioId);
  const explicit = ratio && ratio.w !== null && ratio.h !== null;
  const width = ratio?.w ?? target.width, height = ratio?.h ?? target.height;
  const landscape = width >= height;
  const aspect = landscape ? width / height : height / width;
  for (const [short, label] of levels) {
    const long = Math.round(short * aspect);
    const dimensions = landscape ? normalizeExportDimensions(long, short) : normalizeExportDimensions(short, long);
    if (!dimensions) continue;
    const size = sizeLabel(dimensions);
    if (!explicit && seen.has(size)) continue;
    seen.add(size);
    options.push({ id: String(short), ...dimensions, label: `${label} · ${size}` });
  }
  return options;
}
