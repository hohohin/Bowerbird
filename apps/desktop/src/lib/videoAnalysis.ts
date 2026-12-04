import { invoke } from "@tauri-apps/api/core";
import { requireMediaTools } from "./mediaTools";

export type VideoAnalysisQuote = {
  durationSeconds: number;
  durationMs: number;
  sourceHash: string;
  segmentCount: number;
  credits: number | null;
  chargeRequired: boolean;
  cloudPending: boolean;
  pricingVersion: number | null;
  billingMode?: "actual_token_1_6x" | null;
};
export type PricedVideoAnalysisQuote = VideoAnalysisQuote & { credits: number; pricingVersion: number };

export function hasVideoAnalysisPrice(quote?: VideoAnalysisQuote): quote is PricedVideoAnalysisQuote {
  return quote?.credits != null && quote.pricingVersion != null;
}

export type VideoAnalysisProgress = {
  status: "completed" | "running" | "interrupted";
  segmentCount: number;
  completedSegments: number;
  cloudPending?: boolean;
  quoteRequired?: boolean;
  priceChanged?: boolean;
  actualMilli?: number | null;
  error?: unknown;
  stage?: "checking" | "queued_encode" | "encoding" | "uploading" | "analyzing" | null;
  stageLabel?: string | null;
  progressPercent?: number | null;
};

export function getVideoAnalysisCapabilities() {
  return invoke<{ available: boolean; billingMode?: "actual_token_1_6x" | null }>("video_analysis_capabilities");
}

export function quoteVideoAnalysis(assetId: string, options?: { reuseCachedCapabilities?: boolean }) {
  return invoke<VideoAnalysisQuote>("video_analysis_quote", options?.reuseCachedCapabilities === true
    ? { assetId, reuseCachedCapabilities: true }
    : { assetId });
}

export function getVideoAnalysisProgress(assetId: string) {
  return invoke<VideoAnalysisProgress | null>("video_analysis_progress", { assetId });
}

export function pauseVideoAnalysis(assetId: string, expectedUserId: string) {
  return invoke<boolean>("video_analysis_pause", { assetId, expectedUserId });
}

export async function startVideoAnalysis(assetId: string, expectedUserId: string, quote: PricedVideoAnalysisQuote) {
  await requireMediaTools("视频分析");
  return invoke<VideoAnalysisProgress>("video_analysis_start", {
    assetId, expectedUserId, expectedCredits: quote.credits,
    expectedSourceHash: quote.sourceHash, expectedPricingVersion: quote.pricingVersion,
  });
}

export function formatVideoAnalysisDuration(seconds: number) {
  const whole = Math.ceil(seconds);
  return [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60]
    .map(part => String(part).padStart(2, "0")).join(":");
}
