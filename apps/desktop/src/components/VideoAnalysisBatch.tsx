import { useEffect, useId, useRef, useState } from "react";
import { ScanLine } from "lucide-react";
import { create } from "zustand";
import { selectedVideoBatchScope, videoBatchScopeItems, type VideoBatchScope } from "../lib/videoBatchScope";
import {
  getVideoAnalysisCapabilities, getVideoAnalysisProgress, hasVideoAnalysisPrice, quoteVideoAnalysis,
  startVideoAnalysis, type PricedVideoAnalysisQuote, type VideoAnalysisProgress,
} from "../lib/videoAnalysis";
import {
  cancelVideoShotDetect, detectVideoShots, getVideoShotsPlan, getVideoShotsProgress, quoteVideoShots,
  startVideoShots, updateVideoShots, type ShotBatchQuote,
} from "../lib/videoShotBatch";
import { segments } from "../lib/videoShots";
import { accountEntitlement } from "../lib/entitlement";
import { MediaToolsCancelledError, requireMediaTools } from "../lib/mediaTools";
import { useVideoTranscriptPrice, type VideoTranscript } from "../lib/videoTranscript";
import { isPendingOriginal } from "../lib/pendingOriginalDeletion";
import { notify, notifySuccess } from "../lib/notify";
import type { Asset } from "../lib/types";
import { userErrorMessage } from "../lib/userError";
import { useStore } from "../store";
import { BcoinAmount } from "./BcoinAmount";
import { ModalShell } from "./ModalShell";
import { prepareBatchTranscript, runBatchTranscript, transcriptUnavailableReason, type BatchTranscriptQuote } from "./VideoTranscriptBatch";
import "./LibrarySidebar.css";
import "./VideoAnalysisBatch.css";

type VisualMode = "fast" | "shots";
type Selection = { visual: boolean; visualMode: VisualMode; transcript: boolean };
const visualModes = [
  { id: "fast", title: "快速分析", description: "将整段视频直接发送给模型生成画面描述，无需检测切点，速度更快。" },
  { id: "shots", title: "逐镜分析", description: "先检测镜头切点，再逐镜分析画面、结构化要素与复刻提示词，结果可直接用于「逐镜复刻」。" },
] as const;
type VisualQuote = { kind: "fast"; quote: PricedVideoAnalysisQuote } | { kind: "shots"; allShotIds: string[]; quote: ShotBatchQuote };
type VideoQuote = { assetId: string; name: string; visual?: VisualQuote; transcript?: BatchTranscriptQuote };
type Plan = {
  videos: VideoQuote[];
  visualExclusions: Map<string, number>;
  transcriptExclusions: Map<string, number>;
};
type ActivePreflightItem = { assetId: string; name: string };
type Preparation = {
  owner: string; scopeKey: string; label: string; folderScope: boolean; selection: Selection; descendants: boolean; active: ActivePreflightItem[];
  total: number; checked: number; running: boolean; plan?: Plan; error?: string;
};
type TranscriptLive = { stage?: VideoTranscript["stage"]; stageLabel?: string | null; percent: number };
type ActiveItem = {
  assetId: string; name: string; visualKind?: VisualMode; hasTranscript: boolean;
  visualFraction: number; transcriptFraction: number; visualDone: boolean; transcriptDone: boolean;
  currentSegments?: { completed: number; total: number };
  currentShots?: { completed: number; total: number };
  visualLive?: VideoAnalysisProgress;
  transcriptLive?: TranscriptLive;
};
type Task = {
  owner: string; label: string; total: number; done: number; selection: Selection;
  completed: number; skipped: number; failed: number; noSpeech: number;
  stopping: boolean; running: boolean; message: string; fraction: number; active: ActiveItem[];
};

const useBatch = create<{ task?: Task; preparation?: Preparation }>(() => ({}));
let preparationQueue = Promise.resolve();
const BATCH_CONCURRENCY = 3;
const PREFLIGHT_CONCURRENCY = 4;
const CUT_THRESHOLD = 0.35;
const REQUOTE_MESSAGE = "镜头或报价已变化，请重新核对。";
const ACCOUNT_CHANGED_MESSAGE = "账号已切换，剩余视频未提交。";
const VISUAL_UNAVAILABLE = "逐镜分析尚未开放。";
const FAST_UNAVAILABLE = "画面分析服务暂未开放。";

function signedInOwner({ cloudAuth }: ReturnType<typeof useStore.getState>) {
  return cloudAuth?.logged_in ? cloudAuth.user_id : null;
}

function batchOwner(state: ReturnType<typeof useStore.getState>) {
  return state.cloudAuth?.cloud_available ? signedInOwner(state) : null;
}

function batchScopeKey(owner: string, scope: VideoBatchScope) {
  return JSON.stringify([owner, scope.projectId, scope.folderId, scope.assets?.map(item => item.id) ?? scope.assetIds, scope.label]);
}

function addExclusion(exclusions: Map<string, number>, reason: string) {
  exclusions.set(reason, (exclusions.get(reason) ?? 0) + 1);
}

async function prepareVisualQuote(assetId: string, isCurrent: () => boolean): Promise<VisualQuote | string | undefined> {
  try {
    if (isPendingOriginal(assetId)) return "原件暂不可用。";
    let shotPlan = await getVideoShotsPlan(assetId);
    if (!isCurrent()) return;
    const { status } = await getVideoShotsProgress(assetId, shotPlan.sourceHash);
    if (!isCurrent()) return;
    if (status === "running" || status === "interrupted") return "已有未完成任务";
    if (!shotPlan.hardCutsDetected && Object.keys(shotPlan.results).length === 0) {
      const { sourceHash, revision } = shotPlan;
      const [first] = segments(shotPlan.cuts, shotPlan.durationMs);
      if (!first || shotPlan.durationMs <= 0) return "没有可分析的镜头";
      await quoteVideoShots(assetId, sourceHash, [first.id], false);
      if (!isCurrent()) return;
      const cuts = await detectVideoShots(assetId, sourceHash, revision, CUT_THRESHOLD, true, isCurrent);
      if (!isCurrent()) return;
      shotPlan = await updateVideoShots(assetId, sourceHash, revision, {
        type: "cuts", cuts, threshold: CUT_THRESHOLD, confirmed: [],
      });
      if (!isCurrent()) return;
    }
    const shots = segments(shotPlan.cuts, shotPlan.durationMs);
    if (!shots.length || shotPlan.durationMs <= 0) return "没有可分析的镜头";
    if (shots.length > 2000) return "镜头数超过 2000 个";
    if (shots.some(shot => shot.end - shot.start > 60_000)) return "单镜超过 60 秒";
    const allShotIds = shots.map(shot => shot.id);
    const quote = await quoteVideoShots(assetId, shotPlan.sourceHash, allShotIds, false);
    return { kind: "shots", allShotIds, quote };
  } catch (reason) {
    if (reason instanceof MediaToolsCancelledError) throw reason;
    const error = reason instanceof Error ? reason.message : String(reason);
    if (error.includes("尚未开放")) return VISUAL_UNAVAILABLE;
    if (error.includes("所选镜头均已分析")) return "已有镜头分析";
    if (error.includes("单镜超过 60 秒")) return "单镜超过 60 秒";
    if (/正在运行|待恢复/.test(error)) return "已有未完成任务";
    return userErrorMessage(reason, "原件或报价暂不可用。");
  }
}

async function prepareFastVisual(assetId: string, isCurrent: () => boolean, prepareTools?: () => Promise<void>): Promise<VisualQuote | string | undefined> {
  try {
    if (isPendingOriginal(assetId)) return "原件暂不可用。";
    const progress = await getVideoAnalysisProgress(assetId);
    if (!isCurrent()) return;
    if (progress?.status === "running" || progress?.cloudPending) return "已有未完成任务";
    if (progress?.status === "completed") return "已有画面描述";
    const readQuote = () => quoteVideoAnalysis(assetId, { reuseCachedCapabilities: true });
    const quote = await readQuote().catch(async reason => {
      if (!prepareTools || !isCurrent() || !String(reason).includes("尚未准备就绪")) throw reason;
      await prepareTools();
      if (isCurrent()) return readQuote();
    });
    if (!quote || !isCurrent()) return;
    if (quote.cloudPending) return "请在视频预览中恢复原任务。";
    if (!quote.chargeRequired) return "已有画面描述";
    if (!hasVideoAnalysisPrice(quote)) return FAST_UNAVAILABLE;
    return { kind: "fast", quote };
  } catch (reason) {
    if (reason instanceof MediaToolsCancelledError) throw reason;
    return userErrorMessage(reason, "无法核对画面分析报价。");
  }
}

function prepareBatch(owner: string, scope: VideoBatchScope, selection: Selection, descendants: boolean,
  price: ReturnType<typeof useVideoTranscriptPrice>) {
  const previous = useBatch.getState().preparation;
  let current: Preparation = {
    owner, scopeKey: batchScopeKey(owner, scope), label: scope.label, folderScope: !!scope.folderId && !scope.assetIds && !scope.assets,
    selection, descendants, active: [], total: 0, checked: 0, running: true,
  };
  useBatch.setState({ preparation: current });
  if (previous?.running && previous.selection.visual && previous.selection.visualMode === "shots") {
    void cancelVideoShotDetect().catch(() => {});
  }
  const isCurrent = () => useBatch.getState().preparation === current && batchOwner(useStore.getState()) === owner;
  let visualUnavailable: string | null = null;
  let toolsReady = false;
  let toolsPromise: Promise<void> | null = null;
  function prepareTools() {
    if (toolsReady) return Promise.resolve();
    if (!toolsPromise) {
      toolsPromise = requireMediaTools(selection.visual ? "视频分析" : "视频转录")
        .then(() => { toolsReady = true; })
        .catch(reason => {
          toolsPromise = null;
          throw reason;
        });
    }
    return toolsPromise;
  }
  async function prepareVisual(assetId: string, activeCheck: () => boolean) {
    if (visualUnavailable) return visualUnavailable;
    if (selection.visualMode === "fast") return prepareFastVisual(assetId, activeCheck, toolsReady ? undefined : prepareTools);
    const result = await prepareVisualQuote(assetId, activeCheck);
    if (result === VISUAL_UNAVAILABLE) visualUnavailable = result;
    return result;
  }
  const update = (patch: Partial<Preparation>) => {
    if (!isCurrent()) return;
    current = { ...current, ...patch };
    useBatch.setState({ preparation: current });
  };

  // Let the current read settle before reading another range on a connected disk or NAS.
  preparationQueue = preparationQueue.then(async () => {
    try {
      if (!isCurrent()) return;
      const items = await videoBatchScopeItems(scope, descendants, isCurrent);
      if (!isCurrent()) return;
      if (!items.length) {
        const folder = scope.folderId && !scope.assetIds && !scope.assets;
        update({ error: folder ? descendants ? "当前文件夹及子文件夹中没有视频。"
          : "当前文件夹没有直属视频，可勾选「包含子文件夹」读取下级目录中的视频。" : "当前范围没有视频。" });
        return;
      }
      update({ total: items.length });
      if (selection.transcript || selection.visualMode === "shots") {
        await prepareTools();
        if (!isCurrent()) return;
      }
      if (selection.visual && selection.visualMode === "fast") {
        try {
          const caps = await getVideoAnalysisCapabilities();
          if (!caps.available) visualUnavailable = FAST_UNAVAILABLE;
        } catch (reason) {
          visualUnavailable = userErrorMessage(reason, "暂时无法连接画面分析服务。");
        }
        if (!isCurrent()) return;
      }

      type ItemResult = { assetId: string; name: string; visual?: VisualQuote | string; transcript?: BatchTranscriptQuote | string };
      const results: Array<ItemResult | undefined> = Array.from({ length: items.length });
      const activeMap = new Map<string, ActivePreflightItem>();
      let nextIndex = 0;
      let checkedCount = 0;
      let fatalError: unknown = null;
      let progressTimer: ReturnType<typeof setTimeout> | null = null;
      let dirtyProgress = false;
      let publishedInitial = false;
      const hasFatal = () => fatalError !== null;
      const stillRunning = () => isCurrent() && !hasFatal();
      const flushProgress = () => {
        if (progressTimer) {
          clearTimeout(progressTimer);
          progressTimer = null;
        }
        if (!dirtyProgress) return;
        dirtyProgress = false;
        if (isCurrent()) update({ checked: checkedCount, active: Array.from(activeMap.values(), item => ({ ...item })) });
      };
      const publishProgress = (immediate = false) => {
        dirtyProgress = true;
        if (immediate || !publishedInitial || checkedCount >= items.length) {
          publishedInitial = true;
          flushProgress();
          return;
        }
        if (!progressTimer) progressTimer = setTimeout(flushProgress, 60);
      };

      async function worker() {
        while (nextIndex < items.length) {
          if (!stillRunning()) break;
          const index = nextIndex++;
          const { id: assetId, name } = items[index];
          activeMap.set(assetId, { assetId, name });
          publishProgress();
          try {
            const [visual, transcript] = await Promise.all([
              selection.visual ? prepareVisual(assetId, stillRunning) : undefined,
              selection.transcript ? prepareBatchTranscript(assetId, price, stillRunning) : undefined,
            ]);
            if (!stillRunning()) break;
            results[index] = { assetId, name, visual, transcript };
            checkedCount++;
          } catch (reason) {
            if (!hasFatal()) fatalError = reason;
            break;
          } finally {
            activeMap.delete(assetId);
            if (isCurrent()) publishProgress(checkedCount >= items.length);
          }
        }
      }

      const poolSize = selection.visual && selection.visualMode === "shots" ? 2 : PREFLIGHT_CONCURRENCY;
      try {
        await Promise.all(Array.from({ length: Math.min(poolSize, items.length) }, worker));
      } finally {
        if (progressTimer) {
          clearTimeout(progressTimer);
          progressTimer = null;
        }
      }
      if (hasFatal()) throw fatalError;
      if (!isCurrent()) return;
      flushProgress();

      const plan: Plan = { videos: [], visualExclusions: new Map(), transcriptExclusions: new Map() };
      for (const entry of results) {
        if (!entry) continue;
        const video: VideoQuote = { assetId: entry.assetId, name: entry.name };
        if (selection.visual && entry.visual !== undefined) {
          if (typeof entry.visual === "string") addExclusion(plan.visualExclusions, entry.visual);
          else video.visual = entry.visual;
        }
        if (selection.transcript && entry.transcript !== undefined) {
          if (typeof entry.transcript === "string") addExclusion(plan.transcriptExclusions, entry.transcript);
          else video.transcript = entry.transcript;
        }
        if (video.visual || video.transcript) plan.videos.push(video);
      }
      update({ plan, active: [] });
    } catch (reason) {
      update({ error: userErrorMessage(reason, "无法读取当前范围的视频。"), active: [] });
    } finally {
      if (useBatch.getState().preparation === current) {
        if (isCurrent() && !useBatchDialog.getState().request) {
          if (current.error) notify(current.error, "error");
          else if (current.plan?.videos.length) notifySuccess("视频预检已完成，点击「分析」确认费用并开始。");
          else notify("视频预检已完成，当前范围没有需要处理的视频。");
        }
        useBatch.setState({ preparation: { ...current, active: [], running: false,
          error: isCurrent() ? current.error : "账号已切换，请重新核对。" } });
      }
    }
  });
}

function updateTask(patch: Partial<Task>) {
  const task = useBatch.getState().task;
  if (task) useBatch.setState({ task: { ...task, ...patch } });
}

function formatVisualLiveStage(progress: VideoAnalysisProgress) {
  if (!progress.stage) return undefined;
  const pct = typeof progress.progressPercent === "number" ? ` ${progress.progressPercent}%` : "";
  const total = Math.max(1, progress.segmentCount || 1);
  const segments = total > 1 ? `（${progress.completedSegments} / ${total} 段）` : "";
  switch (progress.stage) {
    case "checking": return `校验原件${pct}${segments}`;
    case "queued_encode": return `排队压制画面${segments}`;
    case "encoding": return `压制画面${pct}${segments}`;
    case "uploading": return `上传画面代理${segments}`;
    case "analyzing": return `${progress.stageLabel?.includes("排队") ? "云端排队分析画面" : "云端分析画面"}${segments}`;
    default: return progress.stageLabel ?? undefined;
  }
}

function visualLiveFraction(completed: number, total: number, progress?: VideoAnalysisProgress) {
  const count = Math.max(1, total);
  if (!progress?.stage) return Math.min(1, completed / count);
  const pct = Math.min(100, Math.max(0, progress.progressPercent ?? 0)) / 100;
  const sub = progress.stage === "checking" ? 0.02 + 0.13 * pct
    : progress.stage === "queued_encode" ? 0.15
    : progress.stage === "encoding" ? 0.15 + 0.45 * pct
    : progress.stage === "uploading" ? 0.65
    : progress.stage === "analyzing" ? 0.78
    : 0;
  return Math.min(0.99, (completed + sub) / count);
}

function formatTranscriptLiveStage(live?: TranscriptLive) {
  if (!live?.stage) return undefined;
  const pct = typeof live.percent === "number" && (live.stage === "checking" || live.stage === "extracting")
    ? ` ${live.percent}%` : "";
  switch (live.stage) {
    case "checking": return `校验原件${pct}`;
    case "extracting": return `提取音轨${pct}`;
    case "uploading": return "上传音轨";
    case "transcribing": return live.stageLabel?.includes("排队") ? "云端排队转录" : "云端转录口播";
    default: return live.stageLabel ?? undefined;
  }
}

function transcriptLiveFraction(percent: number, stage?: VideoTranscript["stage"]) {
  if (!stage) return Math.min(1, percent / 100);
  const pct = Math.min(100, Math.max(0, percent)) / 100;
  return stage === "checking" ? 0.02 + 0.13 * pct
    : stage === "extracting" ? 0.15 + 0.45 * pct
    : stage === "uploading" ? 0.65
    : stage === "transcribing" ? 0.78
    : pct;
}

async function runFastVisual(assetId: string, owner: string, quote: PricedVideoAnalysisQuote, canSubmit: () => boolean,
  sameAccount: () => boolean, onSubmitted: () => void,
  onProgress: (completed: number, total: number, progress?: VideoAnalysisProgress) => void) {
  const fresh = await quoteVideoAnalysis(assetId, { reuseCachedCapabilities: true }).catch(() => undefined);
  if (!canSubmit()) return false;
  if (!hasVideoAnalysisPrice(fresh) || !fresh.chargeRequired || fresh.cloudPending || fresh.sourceHash !== quote.sourceHash ||
      fresh.credits !== quote.credits || fresh.pricingVersion !== quote.pricingVersion) throw new Error(REQUOTE_MESSAGE);
  let result = await startVideoAnalysis(assetId, owner, atSubmission(fresh, () => {
    if (!canSubmit()) throw new Error("已停止提交剩余视频。");
    onSubmitted();
  }));
  while (result.status === "running") {
    onProgress(result.completedSegments, result.segmentCount || 1, result);
    await new Promise(resolve => setTimeout(resolve, 1500));
    if (!sameAccount()) return false;
    const progress = await getVideoAnalysisProgress(assetId);
    if (!progress) throw new Error("无法确认画面分析进度，剩余视频未提交。请在视频预览中查看原任务。");
    result = progress;
  }
  if (result.status === "completed") return true;
  throw new Error(result.error
    ? `${userErrorMessage(result.error, "当前视频画面分析未完成。")} 剩余视频未提交。`
    : "当前视频画面分析已中断，剩余视频未提交。请在视频预览的「分析」区恢复原任务。");
}

async function runVisual(assetId: string, owner: string, { allShotIds, quote }: Extract<VisualQuote, { kind: "shots" }>, canSubmit: () => boolean,
  sameAccount: () => boolean, onSubmitted: () => void, onProgress: (completed: number, total: number) => void) {
  let fresh: ShotBatchQuote;
  try {
    fresh = await quoteVideoShots(assetId, quote.sourceHash, allShotIds, false);
  } catch {
    if (!canSubmit()) return false;
    throw new Error(REQUOTE_MESSAGE);
  }
  if (!canSubmit()) return false;
  if (fresh.sourceHash !== quote.sourceHash || fresh.planRevision !== quote.planRevision ||
      fresh.totalMilli !== quote.totalMilli || quote.owner !== owner || fresh.owner !== owner || fresh.pricingVersion !== quote.pricingVersion ||
      fresh.shotIds.length !== quote.shotIds.length || fresh.shotIds.some((id, index) => id !== quote.shotIds[index])) {
    throw new Error(REQUOTE_MESSAGE);
  }
  let result = await startVideoShots(assetId, fresh, () => {
    if (!canSubmit()) throw new Error("已停止提交剩余视频。");
    onSubmitted();
  });
  while (result.status === "running") {
    const total = fresh.shotIds.length;
    onProgress(total - result.remaining.length, total);
    await new Promise(resolve => setTimeout(resolve, 1500));
    if (!sameAccount()) return false;
    result = await getVideoShotsProgress(assetId, fresh.sourceHash);
  }
  if (result.status === "completed") return true;
  if (result.status === "interrupted") {
    throw new Error("当前视频分析已中断，剩余视频未提交。请打开视频的「逐镜复刻」恢复原任务。");
  }
  const fallback = result.status === "stopped" ? "当前视频的镜头分析已停止。"
    : result.status === "failed" ? "当前视频的镜头分析失败。" : "当前视频尚未完成，请在视频预览查看进度。";
  throw new Error(`${userErrorMessage(result.error, fallback)} 剩余视频未提交。`);
}

// The fast and transcript helpers have no beforeSubmit callback. Both read this field
// when constructing the start IPC, after async checks that can still cancel or skip it.
function atSubmission<T extends { sourceHash: string }>(quote: T, beforeSubmit: () => void): T {
  return {
    ...quote,
    get sourceHash() {
      beforeSubmit();
      return quote.sourceHash;
    },
  };
}

async function runBatch(preparation: Preparation) {
  const { owner, selection, total, label, plan } = preparation;
  if (!plan?.videos.length || useBatch.getState().task?.running ||
      useBatch.getState().preparation !== preparation || batchOwner(useStore.getState()) !== owner) return;
  let skipped = total - plan.videos.length;
  let completed = 0;
  let failed = 0;
  let noSpeech = 0;
  let message = "";
  let halted = false;
  let accountChanged = false;
  useBatch.setState({ preparation: undefined, task: {
    owner, selection, label, total, done: skipped, skipped, completed, failed, noSpeech,
    running: true, stopping: false, fraction: 0, message, active: [],
  } });
  const videos = plan.videos;
  const activeMap = new Map<string, ActiveItem>();
  let nextIndex = 0;
  function publish() {
    const active = Array.from(activeMap.values(), item => ({ ...item }));
    const fraction = active.reduce((sum, item) => sum + (item.visualFraction + item.transcriptFraction)
      / (item.visualKind && item.hasTranscript ? 2 : 1), 0);
    updateTask({ done: completed + skipped + failed, completed, skipped, failed, noSpeech, active, fraction, message });
  }
  function halt(reason: string) {
    if (!halted) message = reason;
    halted = true;
  }
  function sameAccount() {
    return !accountChanged && signedInOwner(useStore.getState()) === owner;
  }
  const canSubmit = () => sameAccount() && !halted && !useBatch.getState().task?.stopping;

  async function processVideo({ assetId, name, visual, transcript }: VideoQuote) {
    const item: ActiveItem = { assetId, name, visualKind: visual?.kind, hasTranscript: !!transcript,
      visualFraction: 0, transcriptFraction: 0, visualDone: false, transcriptDone: false };
    activeMap.set(assetId, item);
    publish();
    let visualSubmitted = false;
    let transcriptSubmitted = false;
    async function analyze() {
      if (!visual) return false;
      const onSubmitted = () => { visualSubmitted = true; };
      const onProgress = (completed: number, total: number, progress?: VideoAnalysisProgress) => {
        const key = visual.kind === "fast" ? "currentSegments" : "currentShots";
        const prevCounts = item[key];
        const nextLive = visual.kind === "fast" && progress?.stage ? progress : undefined;
        const nextFraction = Math.max(item.visualFraction, visualLiveFraction(completed, total, nextLive));
        const changed = prevCounts?.completed !== completed || prevCounts?.total !== total
          || nextFraction !== item.visualFraction
          || item.visualLive?.stage !== nextLive?.stage
          || item.visualLive?.stageLabel !== nextLive?.stageLabel
          || item.visualLive?.progressPercent !== nextLive?.progressPercent;
        item[key] = { completed, total };
        item.visualLive = nextLive;
        item.visualFraction = nextFraction;
        if (changed) publish();
      };
      try {
        if (visual.kind === "shots") onProgress(0, visual.quote.shotIds.length);
        const finished = visual.kind === "fast"
          ? await runFastVisual(assetId, owner, visual.quote, canSubmit, sameAccount, onSubmitted, onProgress)
          : await runVisual(assetId, owner, visual, canSubmit, sameAccount, onSubmitted, onProgress);
        if (finished) item.visualFraction = 1;
        return finished;
      } catch (reason) {
        if (!visualSubmitted && !canSubmit()) return false;
        halt(userErrorMessage(reason, "当前视频尚未完成，剩余视频未提交。"));
        throw reason;
      } finally {
        item.visualDone = true;
        publish();
      }
    }
    async function transcribe() {
      if (!transcript) return;
      try {
        const quote = atSubmission(transcript.quote, () => { transcriptSubmitted = true; });
        const result = await runBatchTranscript(assetId, owner, { ...transcript, quote }, canSubmit, sameAccount, (percent, stage, stageLabel) => {
          const nextLive = stage ? { stage, stageLabel, percent } : undefined;
          const nextFraction = Math.max(item.transcriptFraction, Math.min(1, transcriptLiveFraction(percent, stage)));
          const changed = nextFraction !== item.transcriptFraction
            || item.transcriptLive?.stage !== nextLive?.stage
            || item.transcriptLive?.stageLabel !== nextLive?.stageLabel
            || item.transcriptLive?.percent !== nextLive?.percent;
          item.transcriptLive = nextLive;
          item.transcriptFraction = nextFraction;
          if (changed) publish();
        });
        if (result.status === "failed" && result.halt) halt(result.message);
        if (result.status === "completed" || (result.status === "skipped" && transcriptSubmitted)) item.transcriptFraction = 1;
        return result;
      } catch (reason) {
        halt(userErrorMessage(reason, "有视频未完成转录。"));
        throw reason;
      } finally {
        item.transcriptDone = true;
        publish();
      }
    }
    const [picture, speech] = await Promise.allSettled([analyze(), transcribe()]);
    const visualFinished = picture.status === "fulfilled" && picture.value;
    const result = speech.status === "fulfilled" ? speech.value : undefined;
    const transcriptFailed = speech.status === "rejected" || result?.status === "failed"
      || (result?.status === "cancelled" && result.submitted);
    if (transcriptFailed) {
      const detail = result?.status === "failed" ? result.message : result?.status === "cancelled"
        ? "转录已提交，请用原账号查看结果。剩余视频未提交。" : "有视频未完成转录。";
      if (!halted || message === detail || (accountChanged && result?.status === "cancelled")) {
        message = (visualFinished ? "有视频画面分析已完成，" : "") + detail;
      }
    } else if (visualFinished && result?.status === "cancelled" && (!message || message === ACCOUNT_CHANGED_MESSAGE)) {
      message = "有视频画面分析已完成，" + (accountChanged ? "账号已切换，" : "") + "后续转录与剩余视频未提交。";
    }
    if (visualSubmitted || transcriptSubmitted) {
      if (picture.status === "rejected" || (visualSubmitted && !visualFinished) || transcriptFailed) failed++;
      else if (visualFinished || result?.status === "completed") {
        completed++;
        if (result?.status === "completed" && result.noSpeech) noSpeech++;
      } else if (result?.status === "skipped") skipped++;
    }
    activeMap.delete(assetId);
    publish();
  }

  async function worker() {
    while (nextIndex < videos.length) {
      if (halted || !canSubmit()) break;
      const video = videos[nextIndex++];
      if (video.visual && isPendingOriginal(video.assetId)) {
        halt("视频原件已变更，请重新核对批量报价。");
        break;
      }
      await processVideo(video);
    }
  }

  const unsubscribe = useStore.subscribe(state => {
    if (signedInOwner(state) !== owner) {
      accountChanged = true;
      halt(ACCOUNT_CHANGED_MESSAGE);
    }
  });
  try {
    if (videos.some(video => video.visual?.kind === "fast" || video.transcript)) {
      try {
        await requireMediaTools(selection.visual ? "视频分析" : "视频转录");
      } catch (reason) {
        halt(userErrorMessage(reason, "已取消准备视频处理组件。"));
      }
    }
    if (!halted && videos.some(video => video.visual?.kind === "fast")) {
      await getVideoAnalysisCapabilities().catch(() => undefined);
    }
    await Promise.all(Array.from({ length: Math.min(BATCH_CONCURRENCY, videos.length) }, worker));
  } finally {
    unsubscribe();
  }
  const name = selection.visual ? "批量分析" : "批量转录";
  const summary = message || (completed + skipped === total ? `${name}已完成。` : `${name}已停止。`);
  updateTask({ running: false, message: summary });
  if (halted) notify(`${name}已中止。${summary}`, "error");
  else if (failed > 0) notify(summary, "error");
  else if (completed + skipped === total) notifySuccess(summary);
  else notify(summary);
}

export function VideoAnalysisBatchButton({ onClick, disabled }: { onClick: () => void; disabled?: boolean }) {
  const owner = useStore(signedInOwner);
  const progress = useBatch(({ task, preparation }) => {
    if (task?.owner === owner && task.running) return `${task.done}/${task.total}`;
    if (preparation?.owner === owner && preparation.running) return `${preparation.checked}/${preparation.total}`;
    if (preparation?.owner === owner && !preparation.error && preparation.plan?.videos.length) return "待确认";
  });
  return <button type="button" className={`library-video-batch-button${progress ? " is-running" : ""}`} title="分析" aria-label="分析"
    aria-description={progress === "待确认" ? "预检完成，待确认报价" : progress ? `进度 ${progress}` : undefined} aria-haspopup="dialog" disabled={disabled} onClick={onClick}>
    <ScanLine size={14} aria-hidden="true"/><span>分析</span>
    {progress && <span className="library-video-batch-progress">{progress}</span>}
  </button>;
}

const useBatchDialog = create<{ request: { host: string; scope: VideoBatchScope } | null }>(() => ({ request: null }));

export function useVideoBatchDialogs(enabled = true) {
  const host = useId();
  const request = useBatchDialog(state => enabled && state.request?.host === host ? state.request : null);
  useEffect(() => () => {
    if (useBatchDialog.getState().request?.host === host) useBatchDialog.setState({ request: null });
  }, [host, enabled]);
  const close = () => {
    if (useBatchDialog.getState().request === request) useBatchDialog.setState({ request: null });
  };
  const openVideoBatch = (scope: VideoBatchScope) => {
    if (enabled && !useBatchDialog.getState().request) useBatchDialog.setState({ request: { host, scope } });
  };
  return {
    openVideoBatch,
    openSelectedVideoBatch: (assets: readonly (Asset | undefined)[], projectId: string | null) => {
      const scope = selectedVideoBatchScope(assets, projectId);
      if (scope) openVideoBatch(scope);
      else {
        const owner = signedInOwner(useStore.getState());
        const { task, preparation } = useBatch.getState();
        if (task?.running && task.owner === owner) openVideoBatch({ projectId, label: task.label });
        else if (preparation?.owner === owner && (preparation.running || (!preparation.error && preparation.plan?.videos.length))) {
          openVideoBatch({ projectId, label: preparation.label });
        } else notify("所选素材中没有视频。");
      }
    },
    videoBatchDialog: request && <VideoAnalysisBatchDialog scope={request.scope} onClose={close}/>,
  };
}

function BatchProgress({ label, done, total, fraction = 0 }: { label: string; done: number; total: number; fraction?: number }) {
  const value = Math.min(total, Math.max(0, done + fraction));
  return <div className="video-batch-progress" role="progressbar" aria-label={label} aria-valuemin={0}
    aria-valuemax={total || undefined} aria-valuenow={total ? value : undefined} aria-valuetext={total ? `${done} / ${total}` : undefined}>
    <div className="video-batch-progress-fill" style={{ transform: `scaleX(${total ? value / total : 0})` }}/>
  </div>;
}

function activeStage(item: ActiveItem, compact: boolean) {
  const stages = [];
  if (item.visualKind === "fast" && !item.visualDone) {
    const live = item.visualLive ? formatVisualLiveStage(item.visualLive) : undefined;
    const segments = item.currentSegments;
    stages.push(live ?? (segments ? `${compact ? "快速分析画面（" : "正在快速分析画面（已完成 "}${segments.completed} / ${segments.total} 段）`
      : "正在准备快速画面分析…"));
  }
  if (item.visualKind === "shots" && !item.visualDone) {
    const shots = item.currentShots;
    stages.push(shots ? `${compact ? "逐镜分析（" : "正在分析画面（当前视频已完成 "}${shots.completed} / ${shots.total} 镜）` : "逐镜分析");
  }
  if (item.hasTranscript && !item.transcriptDone) {
    stages.push(formatTranscriptLiveStage(item.transcriptLive) ?? (compact ? "转录口播" : "正在提取口播文稿"));
  }
  return stages.join(" · ");
}

function ActiveProgress({ active }: { active: ActiveItem[] }) {
  if (!active.length) return null;
  if (active.length === 1) {
    const [item] = active;
    return <>
      <p className="video-batch-current" title={item.name}>当前素材：{item.name}</p>
      <p>{activeStage(item, false)}</p>
    </>;
  }
  return <>
    <p>正在并行处理 {active.length} 个素材：</p>
    <ul className="video-batch-active-list">{active.map(item => <li key={item.assetId} className="video-batch-active-item">
      <span className="video-batch-current" title={item.name}>{item.name}</span>
      <span>{activeStage(item, true)}</span>
    </li>)}</ul>
  </>;
}

function QuoteSummary({ plan, selection, total }: { plan: Plan; selection: Selection; total: number }) {
  const fast = plan.videos.flatMap(({ visual }) => visual?.kind === "fast" ? [visual.quote] : []);
  const shots = plan.videos.flatMap(({ visual }) => visual?.kind === "shots" ? [visual.quote] : []);
  const transcripts = plan.videos.flatMap(video => video.transcript ? [video.transcript] : []);
  const fastCredits = fast.reduce((sum, quote) => sum + quote.credits, 0);
  const shotMilli = shots.reduce((sum, quote) => sum + quote.totalMilli, 0);
  const transcriptMilli = transcripts.reduce((sum, transcript) => sum + transcript.estimatedMilli, 0);
  const reserve = transcripts.reduce((sum, transcript) => sum + transcript.credits, 0);
  return <>
    <p>本次可处理 {plan.videos.length} 个视频，跳过 {total - plan.videos.length} 个。</p>
    {selection.visual && <section className="video-batch-summary" aria-label="画面分析报价">
      <h3>画面分析</h3>
      {selection.visualMode === "fast"
        ? <p>{fast.length} 个视频 · {fast.reduce((sum, quote) => sum + quote.segmentCount, 0)} 段 · <BcoinAmount amount={fastCredits}/></p>
        : <p>{shots.length} 个视频 · {shots.reduce((sum, quote) => sum + quote.shotIds.length, 0)} 个镜头 · <BcoinAmount amount={shotMilli / 1000}/></p>}
      {fast.some(quote => quote.billingMode === "actual_token_1_6x") && <p className="video-batch-muted">按实际 Token 消耗结算。</p>}
      {Array.from(plan.visualExclusions, ([reason, count]) => <p className="video-batch-muted" key={reason}>{reason}（{count} 个视频）</p>)}
    </section>}
    {selection.transcript && <section className="video-batch-summary" aria-label="口播转录报价">
      <h3>口播转录</h3>
      <p>{transcripts.length} 条音轨 · <BcoinAmount amount={transcriptMilli / 1000}/></p>
      {reserve * 1000 !== transcriptMilli && <p className="video-batch-muted">按实际音轨时长结算 · 预授权 <BcoinAmount amount={reserve}/></p>}
      {Array.from(plan.transcriptExclusions, ([reason, count]) => <p className="video-batch-muted" key={reason}>{reason}（{count} 个视频）</p>)}
    </section>}
    <p className="video-batch-total">预计合计 <BcoinAmount amount={fastCredits + (shotMilli + transcriptMilli) / 1000}/></p>
  </>;
}

function preflightStatus({ visual, visualMode, transcript }: Selection) {
  if (!visual) return "正在检查音轨与转录报价";
  if (visualMode === "shots") return transcript ? "正在扫描镜头切点与音轨" : "正在扫描镜头切点";
  return transcript ? "正在核对快速画面分析与口播转录报价" : "正在核对快速画面分析报价";
}

function VideoAnalysisBatchDialog({ scope, onClose }: { scope: VideoBatchScope; onClose: () => void }) {
  const { label } = scope;
  const folderScope = !!scope.folderId && !scope.assetIds && !scope.assets;
  const account = useStore(signedInOwner);
  const owner = useStore(batchOwner);
  const entitlement = useStore(state => accountEntitlement(state.cloudEntitlement, owner));
  const balances = entitlement?.offline_state === "fresh" ? entitlement.balances : null;
  const balance = balances ? balances.daily + balances.sub + balances.topup : null;
  const task = useBatch(state => state.task?.owner === account ? state.task : undefined);
  const busy = useBatch(state => !!state.task?.running);
  const scopeKey = owner ? batchScopeKey(owner, scope) : null;
  const current = useBatch(({ preparation }) => {
    if (!preparation || preparation.owner !== owner) return undefined;
    if (preparation.scopeKey === scopeKey) return preparation;
    if (preparation.running || (!preparation.error && preparation.plan?.videos.length)) return preparation;
    return undefined;
  });
  const [selection, setSelection] = useState<Selection>(current?.selection ?? { visual: true, visualMode: "fast", transcript: true });
  const [descendants, setDescendants] = useState(current?.descendants ?? true);
  const price = useVideoTranscriptPrice(task || current || !selection.transcript ? null : owner);
  const radioName = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const firstOption = useRef<HTMLInputElement>(null);
  const step = task ? "running" : current?.running ? "preflight" : current ? "quote" : "select";
  const previousStep = useRef(step);
  useEffect(() => {
    if (step === previousStep.current) return;
    previousStep.current = step;
    (step === "select" ? firstOption.current : heading.current)?.focus({ preventScroll: true });
  }, [step]);
  const chosen = current?.selection ?? selection;
  const startLabel = chosen.visual ? chosen.transcript ? "开始分析" : "开始分析画面" : "开始转录";
  const emptySelection = !selection.visual && !selection.transcript;
  const transcriptUnavailable = !selection.visual && selection.transcript && !price.loading && price.credits === null;
  const canCheck = !!owner && !busy && !emptySelection && !(selection.transcript && price.loading) && !transcriptUnavailable;
  const requiredMilli = current?.plan?.videos.reduce((sum, { visual, transcript }) => {
    const visualMilli = visual?.kind === "fast" ? visual.quote.credits * 1000 : visual?.quote.totalMilli ?? 0;
    return sum + visualMilli + (transcript?.credits ?? 0) * 1000;
  }, 0) ?? 0;
  const insufficientBalance = balance !== null && requiredMilli > 0 && balance < requiredMilli / 1000;
  const back = () => {
    const preparation = useBatch.getState().preparation;
    if (!preparation || preparation !== current) return;
    useBatch.setState({ preparation: undefined });
    if (preparation.running && preparation.selection.visual && preparation.selection.visualMode === "shots") {
      void cancelVideoShotDetect().catch(() => {});
    }
  };
  const close = () => {
    if (task && !task.running) useBatch.setState({ task: undefined });
    if (current && !current.running && (current.error || !current.plan?.videos.length)) {
      useBatch.setState({ preparation: undefined });
    }
    onClose();
  };

  return <ModalShell title="批量分析" onClose={close} width="md" className="video-batch-dialog" footer={task
    ? task.running ? <button type="button" className="app-button-secondary" disabled={task.stopping} onClick={() => updateTask({ stopping: true })}>
        {task.stopping ? "等待已提交的任务结束" : "停止剩余视频"}
      </button>
    : <button type="button" className="app-button-secondary" onClick={() => useBatch.setState({ task: undefined })}>选择新的范围</button>
    : current ? <>
      <button type="button" className="app-button-secondary" onClick={back}>返回选择方式</button>
      <button type="button" className="app-button-primary" disabled={current.running || busy || insufficientBalance || !current.plan?.videos.length}
        onClick={() => void runBatch(current)}>{startLabel}</button>
    </> : <button type="button" className="app-button-primary" disabled={!canCheck}
      onClick={() => { if (owner && canCheck) prepareBatch(owner, scope, selection, descendants, price); }}>核对视频与费用</button>}>
    <div className="video-batch-content">
      {task ? <>
        <h3 ref={heading} tabIndex={-1}>{task.running ? task.selection.visual ? "正在分析视频" : "正在转录口播" : "批量处理结果"}</h3>
        <p>{task.label} · {task.done} / {task.total}</p>
        <BatchProgress label="批量分析进度" done={task.done} total={task.total} fraction={task.fraction}/>
        <div role="status" className="video-batch-status">
          {task.running && <ActiveProgress active={task.active}/>}
          <p>完成 {task.completed}，跳过 {task.skipped}，未完成 {task.failed}{!task.running && task.done < task.total ? `，未提交 ${task.total - task.done}` : ""}</p>
          {task.noSpeech > 0 && <p>已完成的视频中，{task.noSpeech} 个未识别到语音。</p>}
          {task.message && <p>{task.message}</p>}
        </div>
      </> : current?.running ? <>
        <h3 ref={heading} tabIndex={-1}>正在本机预检视频以核算费用</h3>
        <p className="video-batch-muted">{chosen.visual && chosen.transcript ? "仅在本机读取视频结构与音轨，不会扣费"
          : chosen.visual ? "仅在本机读取视频结构，不会扣费" : "仅在本机检查音轨，不会扣费"}</p>
        <p role="status">{preflightStatus(current.selection)}（{current.checked} / {current.total}）</p>
        {current.active.length === 1 && (
          <p className="video-batch-current" title={current.active[0].name}>正在处理：{current.active[0].name}</p>
        )}
        {current.active.length > 1 && <>
          <p>正在并行预检 {current.active.length} 个素材：</p>
          <ul className="video-batch-active-list">
            {current.active.map(item => (
              <li key={item.assetId} className="video-batch-current" title={item.name}>{item.name}</li>
            ))}
          </ul>
        </>}
        <BatchProgress label="视频预检进度" done={current.checked} total={current.total}/>
      </> : current ? <>
        <h3 ref={heading} tabIndex={-1}>确认分析费用</h3>
        <p className="video-batch-muted">{current.label}{current.folderScope && current.descendants ? " · 包含子文件夹" : ""}
          {chosen.visual && ` · ${chosen.visualMode === "fast" ? "快速分析" : "逐镜分析"}`}{chosen.transcript && " · 转录口播"}</p>
        {current.error && <p role="alert">{current.error}</p>}
        {current.plan && <QuoteSummary plan={current.plan} selection={chosen} total={current.total}/>}
        {insufficientBalance && <p role="status" className="video-batch-muted">可用积分不足，请补充积分后继续。</p>}
      </> : <>
        <h3>选择分析内容</h3>
        <p className="video-batch-muted">{label}</p>
        {folderScope && <label className="video-batch-folder">
          <input type="checkbox" checked={descendants} onChange={event => setDescendants(event.target.checked)}/>包含子文件夹
        </label>}
        <div className="video-batch-options" role="group" aria-label="选择分析内容">
          <div className="video-batch-option">
            <label>
              <input type="checkbox" checked={selection.visual} ref={firstOption} data-modal-autofocus
                aria-label="分析画面" aria-describedby={`${radioName}-visual`}
                onChange={event => setSelection({ ...selection, visual: event.target.checked })}/>
              <span><strong>分析画面</strong><span id={`${radioName}-visual`}>识别视频画面内容，供素材库检索、标签归类或复刻使用。</span></span>
            </label>
            {selection.visual && <div className="video-batch-submodes" role="radiogroup" aria-label="画面分析方式">
              {visualModes.map(mode => <label key={mode.id}>
                <input type="radio" name={radioName} checked={selection.visualMode === mode.id} aria-label={mode.title}
                  aria-describedby={`${radioName}-${mode.id}`} onChange={() => setSelection({ ...selection, visualMode: mode.id })}/>
                <span><strong>{mode.title}</strong><span id={`${radioName}-${mode.id}`}>{mode.description}</span></span>
              </label>)}
            </div>}
          </div>
          <div className="video-batch-option">
            <label>
              <input type="checkbox" checked={selection.transcript} aria-label="转录口播" aria-describedby={`${radioName}-speech`}
                onChange={event => setSelection({ ...selection, transcript: event.target.checked })}/>
              <span><strong>转录口播</strong><span id={`${radioName}-speech`}>提取音轨生成带时间轴的口播文稿；已有结果、无音轨或静音项会自动跳过。</span></span>
            </label>
          </div>
        </div>
        {emptySelection && <p role="status">请至少选择一项分析内容。</p>}
        {!account ? <p role="status">请先登录 Bowerbird 账号。</p>
          : !owner ? <p role="status">视频分析服务暂不可用。</p>
          : busy ? <p role="status">已有批量分析在运行。</p>
          : selection.transcript && price.loading ? <p role="status">正在读取转录服务状态…</p>
          : transcriptUnavailable && <>
            <p role="status">{transcriptUnavailableReason(price)}</p>
            <button type="button" className="app-button-secondary" onClick={price.refresh}>刷新服务状态</button>
          </>}
      </>}
    </div>
  </ModalShell>;
}
