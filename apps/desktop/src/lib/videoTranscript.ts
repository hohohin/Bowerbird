import { invoke } from "@tauri-apps/api/core";
import { requireMediaTools } from "./mediaTools";
import { useCallback, useEffect, useState } from "react";

type TranscriptWord = { startMs: number; endMs: number; text: string };

export interface VideoTranscript {
  status: "running" | "completed" | "no_audio" | "no_speech" | "interrupted";
  stage?: "checking" | "extracting" | "uploading" | "transcribing" | null;
  stageLabel?: string | null;
  progressPercent?: number | null;
  text: string;
  utterances: (TranscriptWord & { words?: TranscriptWord[] })[];
  error?: string;
  cloudPending?: boolean;
  quoteRequired?: boolean;
  priceChanged?: boolean;
  canRefreshTiming?: boolean;
  actualMilli?: number | null;
}

export interface VideoTranscriptQuote {
  sourceHash: string;
  durationSeconds: number;
  chargeRequired: boolean;
  cloudPending: boolean;
  noAudio: boolean;
  billingMode?: "actual_usage_1_6x" | null;
  reserveCredits?: number | null;
  estimatedMilli?: number | null;
}

interface VideoTranscriptCapabilities {
  available: boolean;
  credits: number | null;
  maxDurationMs: number;
  reason?: "pilot_exhausted";
  billingMode?: "actual_usage_1_6x" | null;
  milliPerHour?: number | null;
  ceilingCreditsPerHour?: number | null;
}

export function formatMilliBcoin(milli: number) {
  return (milli / 1000).toFixed(3) + " Bcoin";
}

export function transcriptDurationPrice(price: ReturnType<typeof useVideoTranscriptPrice>, seconds?: number | null) {
  const ceiling = price.ceilingCreditsPerHour;
  const metered = price.billingMode === "actual_usage_1_6x";
  if (!metered || ceiling == null || seconds == null || !Number.isFinite(seconds) || seconds <= 0) {
    return { credits: price.credits, metered, estimatedMilli: null };
  }
  const duration = Math.ceil(seconds * 1000);
  return {
    credits: Math.max(1, Math.ceil(duration * ceiling / 3_600_000)), metered,
    estimatedMilli: price.milliPerHour == null ? null : Math.max(1, Math.ceil(duration * price.milliPerHour / 3_600_000)),
  };
}

const capabilityRequests = new Map<string, Promise<VideoTranscriptCapabilities>>();

function requestCapabilities(owner: string) {
  const pending = capabilityRequests.get(owner);
  if (pending) return pending;
  const request = invoke<VideoTranscriptCapabilities>("video_transcript_capabilities").finally(() => {
    capabilityRequests.delete(owner);
  });
  capabilityRequests.set(owner, request);
  return request;
}

export function useVideoTranscriptPrice(owner: string | null) {
  const [revision, setRevision] = useState(0);
  const [price, setPrice] = useState<{ owner: string; revision: number; credits: number | null;
    reason?: VideoTranscriptCapabilities["reason"]; connectionError: boolean; maxDurationMs?: number;
    billingMode?: VideoTranscriptCapabilities["billingMode"]; milliPerHour?: number; ceilingCreditsPerHour?: number }>();
  const refresh = useCallback(() => setRevision(value => value + 1), []);

  useEffect(() => {
    if (!owner) return;
    let current = true;
    void requestCapabilities(owner).then(value => {
      const credits = value?.available && typeof value.credits === "number"
        && Number.isSafeInteger(value.credits) && value.credits > 0 ? value.credits : null;
      const maxDurationMs = Number.isFinite(value?.maxDurationMs) && value.maxDurationMs > 0 ? value.maxDurationMs : undefined;
      const metered = credits !== null && value.billingMode === "actual_usage_1_6x" && value.ceilingCreditsPerHour === credits &&
        typeof value.milliPerHour === "number" && Number.isSafeInteger(value.milliPerHour) && value.milliPerHour > 0;
      // Consumers without a duration can authorize up to the maximum supported file.
      const ceilingCredits = metered && maxDurationMs != null ? Math.ceil(credits * maxDurationMs / 3_600_000) : credits;
      if (current) setPrice({ owner, revision, credits: ceilingCredits, connectionError: false,
        reason: value?.reason === "pilot_exhausted" ? value.reason : undefined,
        maxDurationMs, billingMode: metered ? value.billingMode : undefined,
        milliPerHour: metered ? value.milliPerHour ?? undefined : undefined,
        ceilingCreditsPerHour: metered ? value.ceilingCreditsPerHour ?? undefined : undefined });
    }).catch(() => {
      if (current) setPrice({ owner, revision, credits: null, connectionError: true });
    });
    return () => { current = false; };
  }, [owner, revision]);

  const result = price?.owner === owner && price.revision === revision ? price : undefined;
  return { credits: result?.credits ?? null, reason: result?.reason, maxDurationMs: result?.maxDurationMs,
    billingMode: result?.billingMode, milliPerHour: result?.milliPerHour, ceilingCreditsPerHour: result?.ceilingCreditsPerHour,
    unavailable: result?.credits === null && !result.connectionError,
    connectionError: Boolean(result?.connectionError), loading: Boolean(owner && !result), revision, refresh };
}

export function getVideoTranscript(assetId: string) {
  return invoke<VideoTranscript | null>("video_transcript_get", { assetId });
}

export function useVideoTranscript(assetId: string | null, sourceKey: string, owner?: string | null, submitting = false) {
  const [state, setState] = useState<{ key: string; owner?: string | null; transcript?: VideoTranscript | null; error: unknown }>();
  const [revision, setRevision] = useState(0);
  const current = state?.key === sourceKey && (state.owner === owner || state.transcript?.status === "completed") ? state : undefined;

  useEffect(() => {
    if (!assetId || submitting) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function read(id: string) {
      try {
        const transcript = await getVideoTranscript(id);
        if (disposed) return;
        setState({ key: sourceKey, owner, transcript, error: null });
        if (transcript?.status === "running") timer = setTimeout(() => void read(id), 900);
      } catch (error) {
        if (!disposed) setState(previous => ({
          key: sourceKey, owner,
          transcript: previous?.key === sourceKey && previous.owner === owner ? previous.transcript : undefined, error,
        }));
      }
    }
    void read(assetId);
    return () => { disposed = true; clearTimeout(timer); };
  }, [assetId, sourceKey, owner, revision, submitting]);

  const transcript = current?.transcript;
  return {
    transcript: transcript?.canRefreshTiming && current?.owner !== owner
      ? { ...transcript, canRefreshTiming: false }
      : transcript,
    error: current?.error,
    update: (transcript: VideoTranscript) => setState({ key: sourceKey, owner, transcript, error: null }),
    refresh: () => setRevision(value => value + 1),
  };
}

export async function quoteVideoTranscript(assetId: string) {
  await requireMediaTools("视频转录");
  return invoke<VideoTranscriptQuote>("video_transcript_quote", { assetId });
}

export function refreshVideoTranscriptTiming(assetId: string, expectedUserId: string) {
  return invoke<VideoTranscript>("video_transcript_refresh_timing", { assetId, expectedUserId });
}

export async function startVideoTranscript(assetId: string, expectedUserId?: string, expectedCredits?: number, quote?: VideoTranscriptQuote) {
  await requireMediaTools("视频转录");
  const reserve = quote?.reserveCredits;
  return invoke<VideoTranscript>("video_transcript_start", {
    assetId, expectedUserId, expectedCredits: expectedCredits != null && reserve != null
      ? Math.min(expectedCredits, reserve) : expectedCredits,
    quote: quote && { sourceHash: quote.sourceHash },
  });
}
