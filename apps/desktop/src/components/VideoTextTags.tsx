import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { api } from "../lib/api";
import type { AssetTag } from "../lib/types";
import { userErrorMessage } from "../lib/userError";
import { formatMilliBcoin } from "../lib/videoTranscript";
import { useStore } from "../store";
import { BcoinAmount } from "./BcoinAmount";
import { ModalShell } from "./ModalShell";

interface VideoTextTagStatus {
  hasTranscript: boolean;
  hasDescription: boolean;
  available: boolean;
  credits: number | null;
  pricingVersion?: number | null;
  billingMode?: "actual_token_1_6x" | null;
}

type Quote = { credits: number; pricingVersion: number; billingMode: "actual_token_1_6x" };

interface Props {
  assetId: string;
  placement?: "detail" | "classification";
  onTagsChanged?: (tags: AssetTag[]) => void;
  onOpenAnalysis?: (view: "analysis" | "transcript") => void;
}

export function VideoTextTags({ assetId, placement = "detail", onTagsChanged, onOpenAnalysis }: Props) {
  const owner = useStore(state => state.cloudAuth?.logged_in ? state.cloudAuth.user_id : null);
  const [status, setStatus] = useState<VideoTextTagStatus>();
  const [confirmation, setConfirmation] = useState<Quote | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState("");
  const token = useRef(0);
  const pending = useRef<string | null>(null);
  const storageKey = owner ? JSON.stringify(["video-text-tag-request", owner, assetId]) : null;

  useEffect(() => {
    const request = ++token.current;
    let refreshId = 0;
    const refresh = () => {
      const id = ++refreshId;
      void invoke<VideoTextTagStatus>("video_text_tags_status", { assetId })
        .then(value => { if (token.current === request && id === refreshId) setStatus(value); })
        .catch(reason => {
          if (token.current === request && id === refreshId) {
            setStatus(undefined);
            setError(userErrorMessage(reason, "暂时无法读取视频文本状态。"));
          }
        });
    };
    setStatus(undefined);
    setConfirmation(null);
    setError("");
    setResult("");
    setBusy(false);
    pending.current = storageKey ? sessionStorage.getItem(storageKey) : null;
    refresh();
    const unlisten = listen("library://assets-changed", refresh).catch(() => undefined);
    window.addEventListener("focus", refresh);
    return () => {
      ++token.current;
      window.removeEventListener("focus", refresh);
      void unlisten.then(remove => remove?.());
    };
  }, [assetId, owner, storageKey]);

  async function submit(quote: Quote) {
    if (busy || !owner) return;
    const request = token.current;
    const requestId = pending.current ?? crypto.randomUUID();
    pending.current = requestId;
    if (storageKey) sessionStorage.setItem(storageKey, requestId);
    const clearRequest = () => {
      if (storageKey && sessionStorage.getItem(storageKey) === requestId) sessionStorage.removeItem(storageKey);
      if (token.current === request) pending.current = null;
    };
    setBusy(true);
    setError("");
    setResult("");
    try {
      const outcome = await invoke<{ appliedCount: number; actualMilli: number }>("video_text_tags_start", {
        assetId, expectedCredits: quote.credits, pricingVersion: quote.pricingVersion, expectedUserId: owner, requestId,
      });
      clearRequest();
      if (token.current === request) {
        setResult(`已应用 ${outcome.appliedCount} 个标签 · 实际扣除 ${formatMilliBcoin(outcome.actualMilli)}`);
      }
      const tags = await api.listAssetTags(assetId);
      if (token.current === request) onTagsChanged?.(tags);
    } catch (reason) {
      if (typeof reason === "object" && reason !== null && "retrySameRequest" in reason && reason.retrySameRequest === false) clearRequest();
      if (token.current === request) setError(userErrorMessage(reason, "视频文本打标签失败，请重试。"));
    } finally {
      if (token.current === request) {
        setBusy(false);
        setConfirmation(null);
      }
    }
  }

  const sources = [status?.hasTranscript && "转录文稿", status?.hasDescription && "画面描述"].filter(Boolean);
  const title = placement === "detail" ? "云端打标签" : "视频文本打标签";
  const price: Quote | null = status?.available && status.credits != null && status.pricingVersion != null &&
    status.billingMode === "actual_token_1_6x" ? {
      credits: status.credits, pricingVersion: status.pricingVersion, billingMode: status.billingMode,
    } : null;
  return <section aria-label={title} className={placement === "detail" ? "asset-detail-card space-y-2" : "classification-section space-y-2"}>
    <h3 className="text-xs font-medium text-muted">{title}</h3>
    {status && (sources.length === 0
      ? <>
        <p className="text-xs text-muted">先转录文稿或生成画面描述。</p>
        {onOpenAnalysis && <div className="flex flex-wrap gap-2">
          <button type="button" className="app-button-secondary" onClick={() => onOpenAnalysis("transcript")}>转录文稿</button>
          <button type="button" className="app-button-secondary" onClick={() => onOpenAnalysis("analysis")}>画面分析</button>
        </div>}
      </>
      : price !== null
        ? <button type="button" className="app-button-primary" disabled={busy} onClick={() => setConfirmation(price)}>
          云端打标签 · 预留上限 <BcoinAmount amount={price.credits}/>
        </button>
        : <p className="text-xs text-muted">服务暂未开放。</p>)}
    {error && <p role="alert" className="text-xs text-muted">{error}</p>}
    {result && <p role="status" className="text-xs text-muted">{result}</p>}
    {confirmation !== null && <ModalShell title="确认云端打标签" width="sm" preventClose={busy} onClose={() => setConfirmation(null)}
      footer={<>
        <button type="button" className="app-modal-button" disabled={busy} onClick={() => setConfirmation(null)}>取消</button>
        <button type="button" className="app-modal-button is-primary" disabled={busy || confirmation.credits !== price?.credits ||
          confirmation.pricingVersion !== price?.pricingVersion || confirmation.billingMode !== price?.billingMode}
          onClick={() => void submit(confirmation)}>{busy ? "正在打标签…" : "确认"}</button>
      </>}>
      <p>仅发送{sources.join("、")}的正文与标签定义。</p>
      <p>按实际 Token 消耗 1.6× 结算 · 预留上限 <BcoinAmount amount={confirmation.credits}/></p>
    </ModalShell>}
  </section>;
}
