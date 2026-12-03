import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import type { Asset } from "./types";
import type { PlaybackPlan, PlaybackSegment } from "./sequencePlaybackEngine";
import { readVideoBoundaryFrame } from "./videoFrame";
import { requireMediaTools } from "./mediaTools";

export interface SequenceSourceKey { projectId: string; sequenceId: string; revision: number; slotId: string }

export function sequenceMediaUrl(path: string, version: string) {
  const url = convertFileSrc(path);
  return url + (url.includes("?") ? "&" : "?") + "media=" + encodeURIComponent(version);
}

export function readSequencePlan(projectId: string, sequenceId: string) {
  return invoke<PlaybackPlan>("canvas_sequence_preview_plan", {projectId, sequenceId});
}

/** Capture locally through the WebView, with exact decoded-timestamp fallback if native seek cannot supply a frame. */
export async function captureSequenceBoundary(key: SequenceSourceKey, segment: PlaybackSegment, position: "first" | "last") {
  if (!segment.path || segment.slotId !== key.slotId) throw new Error("请先生成或替换该镜头");
  let captured: {dataUrl:string; timeSeconds:number} | undefined;
  try {
    const frame = await readVideoBoundaryFrame(sequenceMediaUrl(segment.path, segment.version), segment.path, position, segment);
    const target = (position === "first" ? segment.inMs : segment.outMs - .01) / 1000;
    if (Math.abs(frame.time - target) <= .001 && (position === "first" || frame.time < segment.outMs / 1000)) {
      captured = {dataUrl: frame.dataUrl, timeSeconds: frame.time};
    }
  } catch { /* Rust decodes the same frozen range if this WebView cannot. */ }
  return invoke<Asset>("canvas_sequence_boundary_frame", {...key,position,captured});
}

/** Called by a confirmed workflow run. Save the private Asset ID in the frozen provider input for recovery. */
export async function prepareSequenceReference(key: SequenceSourceKey, runId: string) {
  await requireMediaTools("视频参考片段");
  return invoke<Asset>("canvas_sequence_prepare_reference", {...key,runId});
}


export interface SequenceFrameBinding {
  projectId: string;
  sequenceId: string;
  slotId: string;
  position: "first" | "last";
}

/** Resolve a card binding once, when the existing workflow freezes an explicitly requested run. */
export async function prepareSequenceFrameBinding(projectId: string, binding: SequenceFrameBinding) {
  if (binding.projectId !== projectId) throw new Error("镜头引用属于其他项目");
  const plan = await readSequencePlan(projectId, binding.sequenceId);
  const segment = plan.segments.find(value => value.slotId === binding.slotId);
  if (!segment) throw new Error("所引用的镜头已移出播放线");
  const key = {projectId, sequenceId: plan.sequenceId, slotId: segment.slotId, revision: plan.revision};
  const asset = await captureSequenceBoundary(key, segment, binding.position);
  return {assetId: asset.id, sequenceRevision: plan.revision};
}
