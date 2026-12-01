import { useEffect, useId, useState } from "react";
import { ScanLine } from "lucide-react";
import { create } from "zustand";
import { getVideoAnalysisCapabilities, getVideoAnalysisProgress, quoteVideoAnalysis, startVideoAnalysis, formatVideoAnalysisDuration, hasVideoAnalysisPrice, type PricedVideoAnalysisQuote } from "../lib/videoAnalysis";
import { selectedVideoBatchScope, videoBatchScopeIds, type VideoBatchScope } from "../lib/videoBatchScope";
import { isPendingOriginal } from "../lib/pendingOriginalDeletion";
import { notify } from "../lib/notify";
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
};
const useBatch = create<{ task?: Task }>(() => ({}));

function updateTask(patch: Partial<Task>) {
  const task = useBatch.getState().task;
  if (task) useBatch.setState({ task: { ...task, ...patch } });
}

async function runBatch(plan: Plan, label: string) {
  if (useBatch.getState().task?.running) return;
  useBatch.setState({ task: { owner: plan.owner, label, total: plan.videos.length, done: 0, stopping: false, running: true } });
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
      while (result?.status === "running" && useStore.getState().cloudAuth?.user_id === plan.owner) {
        await new Promise(resolve => setTimeout(resolve, 1500));
        const progress = await getVideoAnalysisProgress(assetId);
        if (!progress) break;
        result = progress;
      }
      if (result.status !== "completed") {
        message = "当前视频尚未完成，剩余视频未提交。请在视频预览查看进度。";
        break;
      }
      updateTask({ done: ++done });
    }
  } catch (reason) {
    message = userErrorMessage(reason, "当前视频尚未完成，剩余视频未提交。");
  } finally {
    updateTask({ running: false, message });
  }
}

export function VideoAnalysisBatchButton({ onClick, disabled }: { onClick: () => void; disabled?: boolean }) {
  return <button type="button" className="library-video-batch-button" title="批量画面分析" aria-label="批量画面分析"
    aria-haspopup="dialog" disabled={disabled} onClick={onClick}>
    <ScanLine size={14} aria-hidden="true"/><span>批量分析</span>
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
  const { projectId, label, folderId, assetIds } = scope;
  const auth = useStore(state => state.cloudAuth);
  const owner = auth?.logged_in && auth.cloud_available ? auth.user_id : null;
  const task = useBatch(state => state.task?.owner === owner ? state.task : undefined);
  const [descendants, setDescendants] = useState(false);
  const [plan, setPlan] = useState<Plan>();
  const currentPlan = plan?.owner === owner ? plan : undefined;
  const [error, setError] = useState("");
  const busy = useBatch(state => !!state.task?.running);
  useEffect(() => {
    if (task || !owner) return;
    let current = true;
    setPlan(undefined);
    setError("");
    void (async () => {
      const capability = await getVideoAnalysisCapabilities();
      if (!current) return;
      if (!capability.available) { setError("画面分析服务暂未开放。"); return; }
      const ids = await videoBatchScopeIds({ projectId, folderId, label, assetIds }, descendants, () => current);
      const next: Plan = { owner, videos: [], exclusions: new Map() };
      const exclude = (reason: string) => next.exclusions.set(reason, (next.exclusions.get(reason) ?? 0) + 1);
      for (const assetId of ids) {
        if (!current) break;
        try {
          const quote = await quoteVideoAnalysis(assetId);
          if (quote.cloudPending) exclude("已有未完成任务");
          else if (!quote.chargeRequired) exclude("已有当前版本的画面描述");
          else if (hasVideoAnalysisPrice(quote)) next.videos.push({ assetId, quote });
          else exclude("报价暂不可用");
        } catch {
          exclude("原件或报价暂不可用");
        }
      }
      if (current) setPlan(next);
    })().catch(reason => { if (current) setError(userErrorMessage(reason, "无法读取当前范围的视频。")); });
    return () => { current = false; };
  }, [projectId, folderId, label, assetIds, descendants, owner, task]);

  return <ModalShell title="批量画面分析" onClose={onClose} footer={task
    ? task.running
      ? <button type="button" className="app-button-secondary" disabled={task.stopping} onClick={() => updateTask({ stopping: true })}>
        {task.stopping ? "等待当前视频结束" : "停止剩余视频"}
      </button>
      : <button type="button" className="app-button-secondary" onClick={() => useBatch.setState({ task: undefined })}>选择新的范围</button>
    : <button type="button" className="app-button-primary" disabled={busy || !currentPlan?.videos.length}
      onClick={() => { if (currentPlan) void runBatch(currentPlan, label); }}>开始分析</button>}>
    {task ? <div className="grid gap-3" role="status">
      <p>{task.label} · {task.done} / {task.total}</p>
      <progress className="w-full" max={task.total} value={task.done} aria-label="批量画面分析进度"/>
      {task.message && <p>{task.message}</p>}
    </div> : <div className="grid gap-3">
      <p>{label}</p>
      {folderId && assetIds === undefined && <label className="flex items-center gap-2"><input type="checkbox" checked={descendants}
        onChange={event => { setPlan(undefined); setDescendants(event.target.checked); }}/>包含子文件夹</label>}
      {!auth?.logged_in ? <p>请先登录 Bowerbird 账号。</p> : !owner ? <p role="status">画面分析服务暂不可用。</p> : error ? <p role="status">{error}</p> : currentPlan ? <>
        <p>本次可处理 {currentPlan.videos.length} 个视频</p>
        {Array.from(currentPlan.exclusions, ([reason, count]) => <p key={reason}>{reason}（{count} 个视频）</p>)}
        {!!currentPlan.videos.length && <>
          <p>总时长 {formatVideoAnalysisDuration(currentPlan.videos.reduce((sum, { quote }) => sum + quote.durationSeconds, 0))}
            {" · 共 "}{currentPlan.videos.reduce((sum, { quote }) => sum + quote.segmentCount, 0)} 段</p>
          <p>预估上限 <BcoinAmount amount={currentPlan.videos.reduce((sum, { quote }) => sum + quote.credits, 0)}/></p>
        </>}
      </> : <p role="status">正在核对时长和费用…</p>}
    </div>}
  </ModalShell>;
}
