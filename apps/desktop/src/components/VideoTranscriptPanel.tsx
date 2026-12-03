import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { create } from "zustand";
import { useStore } from "../store";
import { accountEntitlement } from "../lib/entitlement";
import { userErrorMessage } from "../lib/userError";
import { formatMilliBcoin, quoteVideoTranscript, refreshVideoTranscriptTiming, startVideoTranscript, transcriptDurationPrice, useVideoTranscript, type useVideoTranscriptPrice } from "../lib/videoTranscript";
import { VideoTranscriptReader } from "./VideoTranscriptReader";
import { BcoinAmount } from "./BcoinAmount";

// A confirmed click can outlive its preview while the local quote RPC is in flight.
const useSubmissions = create<ReadonlySet<string>>(() => new Set<string>());
function setSubmission(key: string, pending: boolean) {
  const next = new Set(useSubmissions.getState());
  if (pending) next.add(key);
  else next.delete(key);
  useSubmissions.setState(next, true);
}

export type VideoAnalysisView = "analysis" | "transcript";

export function VideoTranscriptPanel({ assetId, sourceKey, active, durationSeconds, onSeek, onRead, price, mediaKind = "video" }: {
  assetId: string;
  sourceKey: string;
  active: boolean;
  durationSeconds?: number | null;
  onSeek: (time: number) => void;
  onRead?: () => void;
  price: ReturnType<typeof useVideoTranscriptPrice>;
  mediaKind?: "video" | "audio";
}) {
  const auth = useStore(state => state.cloudAuth);
  const owner = auth?.logged_in ? auth.user_id : null;
  const entitlement = useStore(state => accountEntitlement(state.cloudEntitlement, owner));
  const submissionKey = JSON.stringify([assetId, sourceKey, owner]);
  const submitting = useSubmissions(keys => keys.has(submissionKey));
  const { transcript, error: loadError, update, refresh } = useVideoTranscript(assetId, sourceKey, owner, submitting);
  const balances = entitlement?.offline_state === "fresh" ? entitlement.balances : null;
  const balance = balances ? balances.daily + balances.sub + balances.topup : null;
  const displayed = transcriptDurationPrice(price, durationSeconds);
  const insufficient = displayed.credits !== null && balance !== null && balance < displayed.credits;
  const mediaLabel = mediaKind === "audio" ? "音频" : "视频";
  const durationLimit = price.maxDurationMs ?? (mediaKind === "audio" ? 7_200_000 : undefined);
  const overLimit = durationSeconds != null && Number.isFinite(durationSeconds) && durationLimit != null
    && durationSeconds * 1000 > durationLimit;
  const [startError, setStartError] = useState("");
  const [refreshingTiming, setRefreshingTiming] = useState(false);
  const [timingError, setTimingError] = useState<{ owner: string; message: string }>();
  const [lastAttempt, setLastAttempt] = useState<{ owner: string; priceRevision: number }>();
  const panel = useRef<HTMLDivElement>(null);
  const pending = useRef(false);
  const mounted = useRef(false);
  const context = useRef(0);
  const focusPanel = () => panel.current?.focus({ preventScroll: true });
  const priceNeedsRefresh = !submitting && transcript?.status === "interrupted" && !transcript.cloudPending
    && !!lastAttempt && lastAttempt.owner === owner && lastAttempt.priceRevision === price.revision;
  const refreshPrice = price.refresh;

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useLayoutEffect(() => {
    return () => { context.current++; };
  }, [assetId, sourceKey, active, owner]);
  useEffect(() => {
    if (priceNeedsRefresh) refreshPrice();
  }, [priceNeedsRefresh, refreshPrice]);

  function isCurrent(requestContext: number, expectedOwner: string) {
    const currentAuth = useStore.getState().cloudAuth;
    return mounted.current && context.current === requestContext && !!currentAuth?.logged_in && currentAuth.user_id === expectedOwner;
  }

  async function start(resume: boolean) {
    if (pending.current || useSubmissions.getState().has(submissionKey) || !owner || !active) return;
    const expectedCredits = resume ? undefined : displayed.credits ?? undefined;
    if (!resume && (expectedCredits === undefined || overLimit || insufficient || priceNeedsRefresh)) return;
    const requestContext = context.current;
    if (!isCurrent(requestContext, owner)) return;
    pending.current = true;
    focusPanel();
    setSubmission(submissionKey, true);
    setStartError("");
    let startInvoked = false;
    try {
      const quote = resume ? undefined : await quoteVideoTranscript(assetId);
      const auth = useStore.getState().cloudAuth;
      if (!auth?.logged_in || auth.user_id !== owner) return;
      if (quote && !quote.noAudio && (!quote.chargeRequired || quote.cloudPending)) return;
      if (expectedCredits !== undefined && isCurrent(requestContext, owner)) {
        setLastAttempt({ owner, priceRevision: price.revision });
      }
      startInvoked = true;
      const current = await startVideoTranscript(assetId, owner, quote?.noAudio ? undefined : expectedCredits, quote);
      if (!isCurrent(requestContext, owner)) return;
      update(current);
    } catch (reason) {
      if (isCurrent(requestContext, owner)) {
        setStartError(userErrorMessage(reason, "转录暂未完成，请检查原件和任务状态后重试。"));
        refresh();
        if (startInvoked && expectedCredits !== undefined) refreshPrice();
      }
    } finally {
      pending.current = false;
      setSubmission(submissionKey, false);
    }
  }

  async function refreshTiming() {
    if (pending.current || !owner || !active || !transcript?.canRefreshTiming) return;
    const requestContext = context.current;
    if (!isCurrent(requestContext, owner)) return;
    pending.current = true;
    focusPanel();
    setRefreshingTiming(true);
    setTimingError(undefined);
    try {
      const completed = await refreshVideoTranscriptTiming(assetId, owner);
      if (isCurrent(requestContext, owner)) update(completed);
    } catch (reason) {
      if (isCurrent(requestContext, owner)) {
        setTimingError({ owner, message: userErrorMessage(reason, "暂时无法补齐字级时间，请稍后重试。") });
      }
    } finally {
      pending.current = false;
      if (mounted.current) setRefreshingTiming(false);
    }
  }

  let content;
  if (loadError) {
    content = <>
      <p role="alert">{userErrorMessage(loadError, "转录状态暂时无法读取，请刷新。")}</p>
      <button type="button" onClick={() => { focusPanel(); refresh(); }}>刷新转录状态</button>
    </>;
  } else if (transcript?.status === "running") {
    content = <>
      <p role="status">{transcript.stageLabel || "正在转录，关闭窗口后可回来查看。"}</p>
      {transcript.progressPercent != null && <div>
        <div className="media-progress-bar" role="progressbar" aria-label="转录进度"
          aria-valuemin={0} aria-valuemax={100} aria-valuenow={transcript.progressPercent}>
          <div className="media-progress-bar-fill" style={{ transform: `scaleX(${transcript.progressPercent / 100})` }}/>
        </div>
        <span className="tabular-nums">{transcript.progressPercent}%</span>
      </div>}
      {transcript.stageLabel && <p>关闭窗口后任务会在后台继续，可随时回来查看。</p>}
    </>;
  } else if (submitting) {
    content = <p role="status">正在提交转录任务…</p>;
  } else if (transcript === undefined) {
    content = <p role="status">正在读取转录文稿…</p>;
  } else if (transcript?.status === "completed") {
    content = onRead ? <>
      <p role="status">已完成转录。</p>
      {transcript.actualMilli != null && <p>实际扣除 {formatMilliBcoin(transcript.actualMilli)}</p>}
      <button type="button" className="app-button-primary" onClick={onRead}>查看转录文稿</button>
    </> : <>
      <VideoTranscriptReader transcript={transcript} onSeek={onSeek}/>
      {transcript.actualMilli != null && <p>实际扣除 {formatMilliBcoin(transcript.actualMilli)}</p>}
      {(transcript.canRefreshTiming && owner || timingError?.owner === owner) && <div className="video-analysis-reader-note">
        {timingError && timingError.owner === owner && <p role="alert">{timingError.message}</p>}
        {transcript.canRefreshTiming && owner && <div className="video-analysis-repair">
          <button type="button" className="app-button-secondary" disabled={refreshingTiming || !active}
            onClick={() => void refreshTiming()}>补齐字级时间</button>
          <span role="status">{refreshingTiming ? "正在补齐字级时间…" : "原任务补齐，不消耗 Bcoin"}</span>
        </div>}
      </div>}
    </>;
  } else if (transcript?.status === "no_audio" || transcript?.status === "no_speech") {
    const noAudio = mediaKind === "audio" ? "此音频没有可用音轨。" : "此视频没有音轨。";
    content = <><p role="status">{transcript.status === "no_audio" ? noAudio : "未识别到语音。"}</p>
      {transcript.actualMilli != null && <p>实际扣除 {formatMilliBcoin(transcript.actualMilli)}</p>}</>;
  } else {
    let action;
    if (transcript?.cloudPending) {
      action = owner ? <button type="button" className="app-button-primary" onClick={() => void start(true)}>恢复原任务</button>
        : <p>请登录原 Bowerbird 账号后恢复。</p>;
    } else if (mediaKind === "audio" && overLimit) {
      action = <p role="status">音频时长超过转录上限，请先裁剪后重试。</p>;
    } else if (!owner && auth?.cloud_available) {
      action = <p>请先登录 Bowerbird 账号。</p>;
    } else if (price.loading || priceNeedsRefresh) {
      action = <p role="status">正在读取转录价格…</p>;
    } else if (displayed.credits === null) {
      const message = price.connectionError ? "暂时无法连接转录服务。"
        : price.reason === "pilot_exhausted" ? "本次试转录名额已使用。" : `${mediaLabel}转录服务暂不可用。`;
      action = <>
        <p role="status">{message}</p>
        {(price.connectionError || price.unavailable) &&
          <button type="button" onClick={() => { focusPanel(); refreshPrice(); }}>刷新服务状态</button>}
      </>;
    } else if (overLimit) {
      action = <p role="status">{mediaLabel}时长超过转录上限，请先裁剪后重试。</p>;
    } else {
      action = <>
        {mediaKind === "audio" && <p>将完整音轨发送至 Bowerbird Cloud，文稿保存在素材库。</p>}
        {displayed.metered && <p>按实际音轨时长结算{displayed.estimatedMilli != null && <> · 预计 {formatMilliBcoin(displayed.estimatedMilli)}</>}</p>}
        {insufficient && <p role="status">可用积分不足，请补充积分后继续。</p>}
        <button type="button" className="app-button-primary" disabled={!active || insufficient} onClick={() => void start(false)}>
          转录 · <BcoinAmount amount={displayed.credits}/>
        </button>
      </>;
    }
    content = <>
      {!onRead && transcript === null && <p className="video-analysis-empty-title">暂无转录文稿</p>}
      {startError && <p role="alert">{startError}</p>}
      {transcript?.status === "interrupted" && <p role="status">{transcript.priceChanged ? "转录价格已变化，请确认新价格。"
        : userErrorMessage(transcript.error, transcript.cloudPending ? "转录尚未完成，可恢复原任务。" : "转录尚未完成。")}</p>}
      {action}
    </>;
  }
  return <div ref={panel} className="video-transcript-panel" tabIndex={-1}>
    {content}
  </div>;
}
