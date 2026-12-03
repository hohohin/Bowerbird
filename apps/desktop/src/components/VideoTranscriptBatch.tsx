import { isPendingOriginal } from "../lib/pendingOriginalDeletion";
import { userErrorMessage } from "../lib/userError";
import {
  getVideoTranscript, quoteVideoTranscript, startVideoTranscript, type useVideoTranscriptPrice,
  type VideoTranscript, type VideoTranscriptQuote,
} from "../lib/videoTranscript";

type TranscriptPrice = ReturnType<typeof useVideoTranscriptPrice>;

export type BatchTranscriptQuote = {
  quote: VideoTranscriptQuote;
  credits: number;
  estimatedMilli: number;
};

export async function prepareBatchTranscript(assetId: string, price: TranscriptPrice, isCurrent: () => boolean) {
  try {
    if (isPendingOriginal(assetId)) return "原件暂不可用。";
    const saved = await getVideoTranscript(assetId);
    if (!isCurrent()) return;
    if (saved?.status === "completed" || saved?.status === "no_speech") return "已有转录结果。";
    if (saved?.status === "no_audio") return "视频没有音轨。";
    if (saved?.status === "running") return "视频正在转录。";
    if (saved?.cloudPending) return "请在视频预览中恢复原任务。";
    if (price.credits === null) {
      if (price.reason === "pilot_exhausted") return "本次试转录名额已使用。";
      return price.connectionError ? "暂时无法连接转录服务。" : "视频转录服务暂不可用。";
    }

    const quote = await quoteVideoTranscript(assetId);
    if (!isCurrent()) return;
    if (quote.cloudPending) return "请在视频预览中恢复原任务。";
    if (quote.noAudio) return "视频没有音轨。";
    if (!quote.chargeRequired) return "已有转录结果。";
    const credits = quote.reserveCredits ?? price.credits;
    if (credits > price.credits || (price.billingMode && !quote.billingMode)) return "转录报价已变化，请重新核对。";
    return { quote, credits, estimatedMilli: quote.estimatedMilli ?? credits * 1000 };
  } catch (reason) {
    return userErrorMessage(reason, "无法核对原件和音轨。");
  }
}

type TranscriptOutcome =
  | { status: "completed"; noSpeech: boolean }
  | { status: "skipped" | "cancelled" }
  | { status: "failed"; message: string; halt: boolean };

export async function runBatchTranscript(assetId: string, owner: string, { quote, credits }: BatchTranscriptQuote,
  canSubmit: () => boolean, sameAccount: () => boolean, onProgress: (percent: number) => void): Promise<TranscriptOutcome> {
  const uncertain = "当前视频的云端任务尚未确认，剩余视频未提交。请在视频预览中恢复原任务。";
  const fallback = "有视频未完成转录，可在视频预览中查看或恢复原任务。";
  let submitted = false;
  try {
    const saved = await getVideoTranscript(assetId);
    if (!canSubmit()) return { status: "cancelled" };
    if (saved?.cloudPending) return { status: "failed", message: uncertain, halt: true };
    if ((saved && saved.status !== "interrupted") || isPendingOriginal(assetId)) return { status: "skipped" };

    submitted = true;
    let result: VideoTranscript | null = await startVideoTranscript(assetId, owner, credits, quote);
    while (result?.status === "running") {
      onProgress(result.progressPercent ?? 0);
      await new Promise(resolve => setTimeout(resolve, 1600));
      if (!sameAccount()) return { status: "cancelled" };
      result = await getVideoTranscript(assetId);
    }
    if (result?.status === "completed" || result?.status === "no_speech") {
      return { status: "completed", noSpeech: result.status === "no_speech" };
    }
    if (result?.status === "no_audio") return { status: "skipped" };
    if (!result || result.cloudPending) return { status: "failed", message: uncertain, halt: true };
    if (result.quoteRequired || result.priceChanged) {
      return { status: "failed", message: "需要重新核对音轨和费用，剩余视频未提交。", halt: true };
    }
    return { status: "failed", message: userErrorMessage(result.error, fallback), halt: false };
  } catch (reason) {
    return { status: "failed", message: submitted ? uncertain : userErrorMessage(reason, fallback), halt: submitted };
  }
}
