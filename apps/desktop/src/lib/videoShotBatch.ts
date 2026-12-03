import { invoke } from "@tauri-apps/api/core";
import { requireMediaTools } from "./mediaTools";
import type { Asset } from "./types";
import type { Cut, ShotChange, ShotPlan } from "./videoShots";

export type ShotBatchQuote = {
  sourceHash: string;
  planRevision: number;
  owner: string;
  shotIds: string[];
  rerun: boolean;
  pricingVersion: number;
  totalMilli: number;
  expiresAt: number;
};

export type ShotBatchProgress = {
  status: "idle" | "running" | "interrupted" | "stopped" | "completed" | "failed";
  remaining: string[];
  stopping: boolean;
  error: string | null;
};

export function getVideoShotsPlan(assetId: string) {
  return invoke<ShotPlan>("video_shots_get", { assetId });
}

export function peekVideoShotsPlan(assetId: string) {
  return invoke<ShotPlan | null>("video_shots_peek", { assetId });
}

export function cancelVideoShotDetect() {
  return invoke<void>("video_shots_detect_cancel");
}

export async function detectVideoShots(assetId: string, sourceHash: string, revision: number, threshold = 0.35, background = true,
  isCurrent?: () => boolean) {
  await requireMediaTools("镜头检测");
  if (isCurrent && !isCurrent()) throw new Error("已取消镜头检测");
  return invoke<Cut[]>("video_shots_detect", { assetId, sourceHash, revision, threshold, background });
}

export function updateVideoShots(assetId: string, sourceHash: string, revision: number, change: ShotChange) {
  return invoke<ShotPlan>("video_shots_update", { assetId, sourceHash, revision, change });
}

export function quoteVideoShots(assetId: string, sourceHash: string, shotIds: string[], rerun = false) {
  return invoke<ShotBatchQuote>("video_shots_quote", { assetId, sourceHash, shotIds, rerun });
}

export async function startVideoShots(assetId: string, quote: ShotBatchQuote, beforeSubmit?: () => void) {
  await requireMediaTools("镜头分析");
  beforeSubmit?.();
  return invoke<ShotBatchProgress>("video_shots_start", { assetId, quote });
}

export function getVideoShotsProgress(assetId: string, sourceHash: string) {
  return invoke<ShotBatchProgress>("video_shots_progress", { assetId, sourceHash });
}

export async function resumeVideoShots(assetId: string, sourceHash: string) {
  await requireMediaTools("镜头分析");
  return invoke<ShotBatchProgress>("video_shots_resume", { assetId, sourceHash });
}

export function getVideoShotFrame(assetId: string, sourceHash: string, startMs: number) {
  return invoke<string>("video_shots_frame", { assetId, sourceHash, startMs });
}

export async function createVideoShotFrameAsset(assetId: string, sourceHash: string, startMs: number) {
  await requireMediaTools("镜头截帧");
  return invoke<Asset>("video_shots_frame_asset", { assetId, sourceHash, startMs });
}
