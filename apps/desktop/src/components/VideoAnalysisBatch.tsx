import { useEffect, useId, useMemo } from "react";
import { ScanLine } from "lucide-react";
import { create } from "zustand";
import { getVideoAnalysisCapabilities, getVideoAnalysisProgress, quoteVideoAnalysis, startVideoAnalysis, formatVideoAnalysisDuration, hasVideoAnalysisPrice, type PricedVideoAnalysisQuote } from "../lib/videoAnalysis";
import { selectedVideoBatchScope, videoBatchScopeIds, type VideoBatchScope } from "../lib/videoBatchScope";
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
  videos: { assetId: string; quote: PricedVideoAnalysisQuote }[];
  exclusions: Map<string, number>;
};
type Task = {
  owner: string; label: string; total: number; done: number;
  stopping: boolean; running: boolean; message?: string;
  currentSegments?: { completed: number; total: number };
};
type Preparation = {
  token: number; owner: string; scopeKey: string; label: string; descendants: boolean;
  total: number; checked: number; running: boolean; plan?: Plan; error?: string;
};
const useBatch = create<{ task?: Task; preparation?: Preparation }>(() => ({}));
let nextPreparationToken = 0;
let preparationQueue = Promise.resolve();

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
      const capability = await getVideoAnalysisCapabilities();
      if (!isCurrent()) return;
      if (!capability.available) {
        updatePreparation(token, { error: "画面分析服务暂未开放。" });
        return;
      }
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
          const quote = await quoteVideoAnalysis(assetId, { reuseCachedCapabilities: true });
          if (quote.cloudPending) exclude("已有未完成任务");
          else if (!quote.chargeRequired) exclude("已有当前版本的画面描述");
          else if (hasVideoAnalysisPrice(quote)) plan.videos.push({ assetId, quote });
          else exclude("报价暂不可用");
        } catch (reason) {
          exclude(userErrorMessage(reason, "原件或报价暂不可用。"));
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
  try {
    for (const { assetId, quote } of plan.videos) {
      if (useBatch.getState().task?.stopping) break;
      if (useStore.getState().cloudAuth?.user_id !== plan.owner) {
        message = "账号已切换，剩余视频未提交。";
        break;
      }
      if (isPendingOriginal(assetId)) {
        message = "视频原件已变更，请重新核对批量报价。";
        break;
      }
      let result = await startVideoAnalysis(assetId, plan.owner, quote);
      while (result.status === "running" && useStore.getState().cloudAuth?.user_id === plan.owner) {
        updateTask({ currentSegments: result.segmentCount > 0
          ? { completed: result.completedSegments, total: result.segmentCount }
          : undefined });
        await new Promise(resolve => setTimeout(resolve, 1500));
        if (useStore.getState().cloudAuth?.user_id !== plan.owner) break;
        const progress = await getVideoAnalysisProgress(assetId);
        if (!progress) break;
        result = progress;
      }
      if (result.status !== "completed") {
        message = result.priceChanged
          ? "画面分析价格已变化，请重新核对报价，剩余视频未提交。"
          : "当前视频尚未完成，剩余视频未提交。请在视频预览查看进度。";
        break;
      }
      updateTask({ done: ++done, currentSegments: undefined });
    }
  } catch (reason) {
    message = userErrorMessage(reason, "当前视频尚未完成，剩余视频未提交。");
  } finally {
    const completed = done === total;
    const summary = message ?? (completed
      ? `批量画面分析全部完成（${done} / ${total} 个视频）。`
      : `批量画面分析已停止（完成 ${done} / ${total} 个视频）。`);
    updateTask({ running: false, currentSegments: undefined, message: summary });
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
    {task ? <div className="grid gap-3" role="status">
      {task.running && <p>关闭此窗口后，分析将在后台继续进行。</p>}
      <p>{task.label} · {task.done} / {task.total}</p>
      <progress className="w-full" max={task.total} value={task.done} aria-label="批量画面分析进度"/>
      {task.currentSegments && <p>当前视频分段进度（{task.currentSegments.completed} / {task.currentSegments.total}）</p>}
      {task.message && <p>{task.message}</p>}
    </div> : <div className="grid gap-3">
      <p>{label}</p>
      {folderId && assetIds === undefined && <label className="flex items-center gap-2"><input type="checkbox"
        checked={current?.descendants ?? false} disabled={!owner || busy}
        onChange={event => { if (owner) prepareBatch(owner, scope, event.target.checked); }}/>包含子文件夹</label>}
      {!loggedIn ? <p>请先登录 Bowerbird 账号。</p> : !owner ? <p role="status">画面分析服务暂不可用。</p>
        : busy ? <p role="status">已有批量画面分析在运行。</p> : current?.error ? <p role="status">{current.error}</p> : plan ? <>
        <p>本次可处理 {plan.videos.length} 个视频</p>
        {Array.from(plan.exclusions, ([reason, count]) => <p key={reason}>{reason}（{count} 个视频）</p>)}
        {!!plan.videos.length && <>
          <p>总时长 {formatVideoAnalysisDuration(plan.videos.reduce((sum, { quote }) => sum + quote.durationSeconds, 0))}
            {" · 共 "}{plan.videos.reduce((sum, { quote }) => sum + quote.segmentCount, 0)} 段</p>
          <p>预估上限 <BcoinAmount amount={plan.videos.reduce((sum, { quote }) => sum + quote.credits, 0)}/></p>
        </>}
      </> : <>
        <p role="status">{current && current.total > 0 ? `正在核对时长和费用（${current.checked} / ${current.total}）…` : "正在读取视频列表…"}</p>
        {current && current.total > 0 && <progress className="w-full" max={current.total} value={current.checked} aria-label="核对时长和费用进度"/>}
        <p>核对期间可关闭此窗口，再次打开查看进度。</p>
      </>}
    </div>}
  </ModalShell>;
}
