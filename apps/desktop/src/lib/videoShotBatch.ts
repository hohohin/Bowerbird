import { invoke } from "@tauri-apps/api/core";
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

export function detectVideoShots(assetId: string, sourceHash: string, revision: number, threshold = 0.35, background = true) {
  return invoke<Cut[]>("video_shots_detect", { assetId, sourceHash, revision, threshold, background });
}

export function updateVideoShots(assetId: string, sourceHash: string, revision: number, change: ShotChange) {
  return invoke<ShotPlan>("video_shots_update", { assetId, sourceHash, revision, change });
}

export function quoteVideoShots(assetId: string, sourceHash: string, shotIds: string[], rerun = false) {
  return invoke<ShotBatchQuote>("video_shots_quote", { assetId, sourceHash, shotIds, rerun });
}

export function startVideoShots(assetId: string, quote: ShotBatchQuote) {
  return invoke<ShotBatchProgress>("video_shots_start", { assetId, quote });
}

export function getVideoShotsProgress(assetId: string, sourceHash: string) {
  return invoke<ShotBatchProgress>("video_shots_progress", { assetId, sourceHash });
}
