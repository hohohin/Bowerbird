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

export function buildExportResolutionOptions(source: Dimensions): ExportResolutionOption[] {
  const sizeLabel = ({ width, height }: Dimensions) => `${width}×${height}`;
  const options = [{ id: "source", ...source, label: `默认 · ${sizeLabel(source)}` }];
  const seen = new Set([sizeLabel(source)]);
  const landscape = source.width >= source.height;
  const ratio = landscape ? source.width / source.height : source.height / source.width;
  for (const [short, label] of levels) {
    const long = Math.round(short * ratio);
    const dimensions = landscape ? normalizeExportDimensions(long, short) : normalizeExportDimensions(short, long);
    if (!dimensions) continue;
    const size = sizeLabel(dimensions);
    if (seen.has(size)) continue;
    seen.add(size);
    options.push({ id: String(short), ...dimensions, label: `${label} · ${size}` });
  }
  return options;
}
