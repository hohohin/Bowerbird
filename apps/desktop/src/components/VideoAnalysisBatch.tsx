import { useEffect, useId, useMemo } from "react";
import { ScanLine } from "lucide-react";
import { create } from "zustand";
import { selectedVideoBatchScope, videoBatchScopeIds, type VideoBatchScope } from "../lib/videoBatchScope";
import {
  detectVideoShots, getVideoShotsPlan, getVideoShotsProgress, quoteVideoShots,
  startVideoShots, updateVideoShots, type ShotBatchQuote,
} from "../lib/videoShotBatch";
import { segments } from "../lib/videoShots";
import { isPendingOriginal } from "../lib/pendingOriginalDeletion";
import { notify, notifySuccess } from "../lib/notify";
import type { Asset } from "../lib/types";
import { userErrorMessage } from "../lib/userError";
import { useStore } from "../store";
import { BcoinAmount } from "./BcoinAmount";
import { ModalShell } from "./ModalShell";
import { VideoTranscriptBatchButton, VideoTranscriptBatchDialog } from "./VideoTranscriptBatch";
import "./LibrarySidebar.css";

type Plan = {
  owner: string;
  videos: { assetId: string; allShotIds: string[]; quote: ShotBatchQuote }[];
  exclusions: Map<string, number>;
};
type Task = {
  owner: string; label: string; total: number; done: number;
  stopping: boolean; running: boolean; message?: string;
  currentShots?: { completed: number; total: number };
};
type Preparation = {
  token: number; owner: string; scopeKey: string; label: string; descendants: boolean;
  total: number; checked: number; running: boolean; plan?: Plan; error?: string;
};
const useBatch = create<{ task?: Task; preparation?: Preparation }>(() => ({}));
let nextPreparationToken = 0;
let preparationQueue = Promise.resolve();
const CUT_THRESHOLD = 0.35;
const REQUOTE_MESSAGE = "镜头或报价已变化，请重新核对。";
const ACCOUNT_CHANGED_MESSAGE = "账号已切换，剩余视频未提交。";

function ipcErrorText(reason: unknown) {
  return reason instanceof Error ? reason.message : String(reason);
}

function batchOwner({ cloudAuth }: ReturnType<typeof useStore.getState>) {
  return cloudAuth?.logged_in && cloudAuth.cloud_available ? cloudAuth.user_id : null;
}

function batchScopeKey(owner: string, scope: VideoBatchScope, descendants: boolean) {
  return JSON.stringify([owner, scope.label, scope.folderId ?? null, descendants, scope.assetIds ?? null, scope.projectId]);
}

function updatePreparation(token: number, patch: Partial<Preparation>) {
  const preparation = useBatch.getState().preparation;
  if (preparation?.token === token) useBatch.setState({ preparation: { ...preparation, ...patch } });
}

function prepareBatch(owner: string, scope: VideoBatchScope, choice?: boolean) {
  const token = ++nextPreparationToken;
  const descendants = choice ?? false;
  useBatch.setState({ preparation: {
    token, owner, scopeKey: batchScopeKey(owner, scope, descendants), label: scope.label,
    descendants, total: 0, checked: 0, running: true,
  } });
  const isCurrent = () => useBatch.getState().preparation?.token === token && batchOwner(useStore.getState()) === owner;

  // Let the previous read settle before touching the next range on a connected disk or NAS.
  preparationQueue = preparationQueue.then(async () => {
    try {
      if (!isCurrent()) return;
      let ids = await videoBatchScopeIds(scope, descendants, isCurrent);
      if (!isCurrent()) return;
      if (!ids.length && scope.folderId && scope.assetIds === undefined) {
        if (!descendants) ids = await videoBatchScopeIds(scope, true, isCurrent);
        if (!isCurrent()) return;
        if (!ids.length) throw new Error("当前文件夹及子文件夹中没有视频。");
        if (choice === false) throw new Error("当前文件夹没有直属视频，可勾选「包含子文件夹」读取下级目录中的视频。");
        updatePreparation(token, { descendants: true, scopeKey: batchScopeKey(owner, scope, true) });
      }
      updatePreparation(token, { total: ids.length });
      const plan: Plan = { owner, videos: [], exclusions: new Map() };
      const exclude = (reason: string) => plan.exclusions.set(reason, (plan.exclusions.get(reason) ?? 0) + 1);
      for (const [index, assetId] of ids.entries()) {
        if (!isCurrent()) return;
        try {
          let shotPlan = await getVideoShotsPlan(assetId);
          if (!isCurrent()) return;
          // A native quote can be available while this video has a task to finish or resume.
          const { status } = await getVideoShotsProgress(assetId, shotPlan.sourceHash);
          if (!isCurrent()) return;
          if (status === "running" || status === "interrupted") {
            exclude("已有未完成任务");
          } else {
            if (!shotPlan.hardCutsDetected && Object.keys(shotPlan.results).length === 0) {
              const { sourceHash, revision } = shotPlan;
              const cuts = await detectVideoShots(assetId, sourceHash, revision, CUT_THRESHOLD, true);
              if (!isCurrent()) return;
              shotPlan = await updateVideoShots(assetId, sourceHash, revision, {
                type: "cuts", cuts, threshold: CUT_THRESHOLD, confirmed: [],
              });
              if (!isCurrent()) return;
            }
            const shots = segments(shotPlan.cuts, shotPlan.durationMs);
            if (!shots.length || shotPlan.durationMs <= 0) exclude("没有可分析的镜头");
            else if (shots.length > 2000) exclude("镜头数超过 2000 个");
            else if (shots.some(shot => shot.end - shot.start > 60_000)) exclude("单镜超过 60 秒");
            else {
              const allShotIds = shots.map(shot => shot.id);
              const quote = await quoteVideoShots(assetId, shotPlan.sourceHash, allShotIds, false);
              plan.videos.push({ assetId, allShotIds, quote });
            }
          }
        } catch (reason) {
          if (!isCurrent()) return;
          const error = ipcErrorText(reason);
          if (error.includes("尚未开放")) {
            updatePreparation(token, { error: "逐镜分析尚未开放。", running: false });
            return;
          }
          if (error.includes("所选镜头均已分析")) exclude("已有镜头分析");
          else if (error.includes("单镜超过 60 秒")) exclude("单镜超过 60 秒");
          else if (/正在运行|待恢复/.test(error)) exclude("已有未完成任务");
          else exclude(userErrorMessage(reason, "原件或报价暂不可用。"));
        }
        if (!isCurrent()) return;
        updatePreparation(token, { checked: index + 1 });
      }
      updatePreparation(token, { plan, running: false });
    } catch (reason) {
      if (isCurrent()) updatePreparation(token, { error: userErrorMessage(reason, "无法读取当前范围的视频。") });
    } finally {
      if (useBatch.getState().preparation?.running) updatePreparation(token, { running: false });
    }
  });
}

function updateTask(patch: Partial<Task>) {
  const task = useBatch.getState().task;
  if (task) useBatch.setState({ task: { ...task, ...patch } });
}

async function runBatch(plan: Plan) {
  const { task, preparation } = useBatch.getState();
  if (task?.running || preparation?.plan !== plan || batchOwner(useStore.getState()) !== plan.owner) return;
  const total = plan.videos.length;
  useBatch.setState({ preparation: undefined, task: { owner: plan.owner, label: preparation.label, total, done: 0, stopping: false, running: true } });
  let done = 0;
  let message: string | undefined;
  function sameAccount() {
    const { cloudAuth } = useStore.getState();
    return cloudAuth?.logged_in && cloudAuth.user_id === plan.owner;
  }
  function canSubmit(assetId: string) {
    if (useBatch.getState().task?.stopping) return false;
    if (!sameAccount()) message = ACCOUNT_CHANGED_MESSAGE;
    else if (isPendingOriginal(assetId)) message = "视频原件已变更，请重新核对批量报价。";
    return !message;
  }
  try {
    for (const { assetId, allShotIds, quote } of plan.videos) {
      if (!canSubmit(assetId)) break;
      let fresh: ShotBatchQuote;
      try {
        fresh = await quoteVideoShots(assetId, quote.sourceHash, allShotIds, false);
      } catch {
        if (canSubmit(assetId)) message = REQUOTE_MESSAGE;
        break;
      }
      if (!canSubmit(assetId)) break;
      if (fresh.sourceHash !== quote.sourceHash || fresh.planRevision !== quote.planRevision ||
          fresh.totalMilli !== quote.totalMilli || fresh.owner !== plan.owner ||
          fresh.shotIds.length !== quote.shotIds.length ||
          fresh.shotIds.some((id, index) => id !== quote.shotIds[index])) {
        message = REQUOTE_MESSAGE;
        break;
      }
      let result = await startVideoShots(assetId, fresh);
      while (result.status === "running" && sameAccount()) {
        const total = fresh.shotIds.length;
        updateTask({ currentShots: { completed: total - result.remaining.length, total } });
        await new Promise(resolve => setTimeout(resolve, 1500));
        if (!sameAccount()) break;
        result = await getVideoShotsProgress(assetId, fresh.sourceHash);
      }
      if (result.status === "completed") {
        updateTask({ done: ++done, currentShots: undefined });
        continue;
      }
      if (!sameAccount()) message = ACCOUNT_CHANGED_MESSAGE;
      else if (result.status === "interrupted") {
        message = "当前视频分析已中断，剩余视频未提交。请前往视频预览的「分析 → 复刻」，按原任务恢复。";
      } else {
        const fallback = result.status === "stopped" ? "当前视频的镜头分析已停止。"
          : result.status === "failed" ? "当前视频的镜头分析失败。"
          : "当前视频尚未完成，请在视频预览查看进度。";
        message = `${userErrorMessage(result.error, fallback)} 剩余视频未提交。`;
      }
      break;
    }
  } catch (reason) {
    if (!sameAccount()) message = ACCOUNT_CHANGED_MESSAGE;
    else if (/尚未开放|报价|所选镜头均已分析|镜头已变|原件(?:版本)?已变化/.test(ipcErrorText(reason))) message = REQUOTE_MESSAGE;
    else message = userErrorMessage(reason, "当前视频尚未完成，剩余视频未提交。");
  } finally {
    const completed = done === total;
    const summary = message ?? (completed
      ? `批量画面分析全部完成（${done} / ${total} 个视频）。`
      : `批量画面分析已停止（完成 ${done} / ${total} 个视频）。`);
    updateTask({ running: false, currentShots: undefined, message: summary });
    if (message) notify(`批量画面分析已中止。${message}`, "error");
    else if (completed) notifySuccess(summary);
    else notify(summary);
  }
}

export function VideoAnalysisBatchButton({ onClick, disabled }: { onClick: () => void; disabled?: boolean }) {
  const owner = useStore(batchOwner);
  const progress = useBatch(({ task, preparation }) => {
    if (task?.owner === owner && task.running) return `${task.done}/${task.total}`;
    if (preparation?.owner === owner && preparation.running && preparation.total > 0) return `${preparation.checked}/${preparation.total}`;
  });
  return <button type="button" className={`library-video-batch-button${progress ? " is-running" : ""}`} title="批量画面分析" aria-label="批量画面分析"
    aria-description={progress ? `进度 ${progress}` : undefined} aria-haspopup="dialog" disabled={disabled} onClick={onClick}>
    <ScanLine size={14} aria-hidden="true"/><span>批量分析</span>
    {progress && <span className="library-video-batch-progress">{progress}</span>}
  </button>;
}

export type VideoBatchKind = "transcript" | "analysis";

export function VideoBatchButtons({ onSelect, disabled }: { onSelect: (kind: VideoBatchKind) => void; disabled?: boolean }) {
  return <>
    <VideoTranscriptBatchButton onClick={() => onSelect("transcript")} disabled={disabled}/>
    <VideoAnalysisBatchButton onClick={() => onSelect("analysis")} disabled={disabled}/>
  </>;
}

const useBatchDialog = create<{ request: { host: string; kind: VideoBatchKind; scope: VideoBatchScope } | null }>(() => ({ request: null }));

export function useVideoBatchDialogs(enabled = true) {
  const host = useId();
  const request = useBatchDialog(state => enabled && state.request?.host === host ? state.request : null);
  useEffect(() => () => {
    if (useBatchDialog.getState().request?.host === host) useBatchDialog.setState({ request: null });
  }, [host, enabled]);
  const close = () => {
    if (useBatchDialog.getState().request === request) useBatchDialog.setState({ request: null });
  };
  const openVideoBatch = (kind: VideoBatchKind, scope: VideoBatchScope) => {
    if (enabled && !useBatchDialog.getState().request) useBatchDialog.setState({ request: { host, kind, scope } });
  };
  return {
    openVideoBatch,
    openSelectedVideoBatch: (kind: VideoBatchKind, assets: readonly (Asset | undefined)[], projectId: string | null) => {
      const scope = selectedVideoBatchScope(assets, projectId);
      if (scope) openVideoBatch(kind, scope);
      else notify("所选素材中没有视频。");
    },
    videoBatchDialog: request && (request.kind === "transcript"
      ? <VideoTranscriptBatchDialog scope={request.scope} onClose={close}/>
      : <VideoAnalysisBatchDialog scope={request.scope} onClose={close}/>),
  };
}

export function VideoAnalysisBatchDialog({ scope, onClose }: { scope: VideoBatchScope; onClose: () => void }) {
  const { label, folderId, assetIds } = scope;
  const loggedIn = useStore(state => !!state.cloudAuth?.logged_in);
  const owner = useStore(batchOwner);
  const task = useBatch(state => state.task?.owner === owner ? state.task : undefined);
  const scopeKeys = useMemo(() => owner ? [batchScopeKey(owner, scope, false), batchScopeKey(owner, scope, true)] : [], [owner, scope]);
  const current = useBatch(({ preparation }) => preparation && scopeKeys.includes(preparation.scopeKey) ? preparation : undefined);
  const plan = current?.plan;
  const busy = useBatch(state => !!state.task?.running);
  useEffect(() => {
    if (task || busy || !owner) return;
    const saved = useBatch.getState().preparation;
    if (saved && (saved.running || saved.plan) && scopeKeys.includes(saved.scopeKey)) return;
    prepareBatch(owner, scope);
  }, [owner, scope, scopeKeys, task, busy]);

  return <ModalShell title="批量画面分析" onClose={onClose} footer={task
    ? task.running
      ? <>
        <button type="button" className="app-button-secondary" disabled={task.stopping} onClick={() => updateTask({ stopping: true })}>
          {task.stopping ? "等待当前视频结束" : "停止剩余视频"}
        </button>
        <button type="button" className="app-button-secondary" onClick={onClose}>后台运行</button>
      </>
      : <button type="button" className="app-button-secondary" onClick={() => useBatch.setState({ task: undefined })}>选择新的范围</button>
    : <>
      {current?.running && <button type="button" className="app-button-secondary" onClick={onClose}>后台核对</button>}
      <button type="button" className="app-button-primary" disabled={busy || !plan?.videos.length}
        onClick={() => { if (plan) void runBatch(plan); }}>开始分析</button>
    </>}>
    {task ? <div className="grid gap-3 tabular-nums" role="status">
      {task.running && <p>关闭此窗口后，分析将在后台继续进行。</p>}
      <p>{task.label} · {task.done} / {task.total}</p>
      <progress className="w-full" max={task.total} value={task.done} aria-label="批量画面分析进度"/>
      <p>{task.running
        ? task.currentShots
          ? `当前视频镜头进度（${task.currentShots.completed} / ${task.currentShots.total}）`
          : "正在核对当前视频的镜头和费用…"
        : task.message}</p>
    </div> : <div className="grid gap-3 tabular-nums">
      <p>{label}</p>
      {folderId && assetIds === undefined && <label className="flex items-center gap-2"><input type="checkbox"
        checked={current?.descendants ?? false} disabled={!owner || busy}
        onChange={event => { if (owner) prepareBatch(owner, scope, event.target.checked); }}/>包含子文件夹</label>}
      {!loggedIn ? <p>请先登录 Bowerbird 账号。</p> : !owner ? <p role="status">逐镜分析服务暂不可用。</p>
        : busy ? <p role="status">已有批量画面分析在运行。</p> : current?.error ? <p role="status">{current.error}</p> : plan ? <>
        <p>本次可处理 {plan.videos.length} 个视频</p>
        {Array.from(plan.exclusions, ([reason, count]) => <p key={reason}>{reason}（{count} 个视频）</p>)}
        {!!plan.videos.length && <>
          <p>共 {plan.videos.reduce((sum, { quote }) => sum + quote.shotIds.length, 0)} 个镜头</p>
          <p>预计费用 <BcoinAmount amount={plan.videos.reduce((sum, { quote }) => sum + quote.totalMilli, 0) / 1000}/></p>
        </>}
      </> : <>
        <p role="status">{current && current.total > 0 ? `正在识别镜头（${current.checked} / ${current.total}）…` : "正在读取视频列表…"}</p>
        {current && current.total > 0 && <progress className="w-full" max={current.total} value={current.checked} aria-label="识别镜头进度"/>}
        <p>核对期间可关闭此窗口，再次打开查看进度。</p>
      </>}
    </div>}
  </ModalShell>;
}
