import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { History, Image as ImageIcon } from "lucide-react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { api } from "../lib/api";
import { canvasSessionImages, workflowSessionIds } from "../lib/canvasSessionOutputs";
import type { WorkflowNode, WorkflowRun } from "../lib/canvasWorkflow";
import { notifyError, notifySuccess } from "../lib/notify";
import { userErrorMessage } from "../lib/userError";
import type { Asset, CanvasNode } from "../lib/types";
import { BoardChipPreview } from "./creation/BoardChipPreview";
import { VideoPoster } from "./VideoPoster";
import { isVideoPath } from "../lib/videoGeneration";

export function WorkflowGenerationHistory({ node, graphNodes, onOpen, h3Runs }: {
  node: WorkflowNode; graphNodes: CanvasNode[]; onOpen: (node: CanvasNode) => void; h3Runs?: WorkflowRun[];
}) {
  const [open, setOpen] = useState(false);
  const [assets, setAssets] = useState<Asset[]>([]);
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const button = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const ids = workflowSessionIds([node]);
  const dispatches = h3Runs?.filter(run => {
    const step = run.steps[node.id];
    return step && (!step.comfyOptimization || step.comfyAutoGeneration);
  }).reverse() ?? [];
  const rows = graphNodes.filter(card => card.kind === "prompt" && card.hiddenAt == null && ids.has(card.id))
    .sort((a, b) => b.createdAt - a.createdAt || [...ids].indexOf(b.id) - [...ids].indexOf(a.id));
  const outputs = new Map(rows.map(card => [card.id, [...new Set(canvasSessionImages(card, graphNodes).map(output => output.assetId!))]]));
  const coverKey = JSON.stringify([...new Set([...outputs.values()].flatMap(ids => ids.slice(0, 1)))]);
  useEffect(() => {
    if (!open) return;
    let current = true;
    void api.getAssetsByIds(JSON.parse(coverKey)).then(value => { if (current) setAssets(value); })
      .catch(() => { if (current) setAssets([]); });
    return () => { current = false; };
  }, [open, coverKey]);
  useLayoutEffect(() => {
    if (!open) return;
    const trigger = button.current!, panel = popup.current!;
    const place = () => {
      const rect = trigger.getBoundingClientRect();
      const next = { left: Math.max(8, Math.min(rect.right - 320, window.innerWidth - 328)),
        top: Math.max(8, Math.min(rect.bottom + 8, window.innerHeight - panel.offsetHeight - 8)) };
      setPosition(current => current.left === next.left && current.top === next.top ? current : next);
    };
    place();
    let frame: number | null = null;
    let focusOnOpen = true;
    const schedule = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        place();
        if (focusOnOpen) {
          focusOnOpen = false;
          (panel.querySelector("button") ?? panel).focus({ preventScroll: true });
        }
      });
    };
    schedule();
    const resize = new ResizeObserver(schedule);
    resize.observe(trigger); resize.observe(panel);
    // The canvas and card can move via inline styles without resizing the trigger.
    const transforms = new MutationObserver(schedule);
    for (const selector of [".canvas-plane", ".workflow-card"]) {
      const ancestor = trigger.closest(selector);
      if (ancestor) transforms.observe(ancestor, { attributes: true, attributeFilter: ["style"] });
    }
    const scroll = (event: Event) => {
      if (!(event.target instanceof Node) || !panel.contains(event.target)) schedule();
    };
    const outside = (event: PointerEvent) => {
      if (!popup.current?.contains(event.target as Node) && !button.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.stopPropagation(); setOpen(false); button.current?.focus(); }
    };
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("keydown", escape, true);
    window.addEventListener("resize", schedule);
    window.addEventListener("scroll", scroll, true);
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      resize.disconnect(); transforms.disconnect();
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", scroll, true);
    };
  }, [open]);
  return <>
    <button ref={button} type="button" className="workflow-generation-history" aria-label="生成历史" aria-expanded={open}
      title={h3Runs ? "生成会话与调度记录" : "生成历史"} data-has-runs={h3Runs && (rows.length || dispatches.length) ? true : undefined}
      aria-controls={`generation-history-${node.id}`} aria-haspopup="dialog"
      onPointerDown={event => event.stopPropagation()} onClick={() => setOpen(value => !value)}>
      <History size={h3Runs ? 14 : 12} />生成历史{rows.length > 0 && <span>{rows.length}</span>}
    </button>
    {open && createPortal(<div ref={popup} id={`generation-history-${node.id}`} role="dialog" aria-label="生成历史" tabIndex={-1}
      className="workflow-generation-history-popover" style={position}
      onPointerDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()}
      onKeyDown={event => { if (event.key !== "Escape") event.stopPropagation(); }}
      onContextMenu={event => event.stopPropagation()} onWheel={event => event.stopPropagation()}>
      <strong>生成历史 <span>{rows.length}</span></strong>
      {!rows.length ? !dispatches.length && <p>暂无生成会话</p> : <ul>{rows.map((card, index) => {
        let saved: { text?: string; status?: string; provider?: string } = {};
        try { saved = JSON.parse(card.payloadJson); } catch { /* The snapshot can still be opened. */ }
        const status = ({ done: "已完成", succeeded: "已完成", running: "生成中", queued: "排队中", failed: "失败", cancelled: "已取消", canceled: "已取消" } as Record<string, string>)[saved.status ?? ""] ?? "已记录";
        const created = new Date(card.createdAt * 1000);
        const products = outputs.get(card.id)!;
        const cover = assets.find(asset => asset.id === products[0]);
        const thumbnail = cover?.thumb_path || cover?.store_path;
        return <li key={card.id}><button type="button" data-workflow-history-session={card.id} onClick={() => { setOpen(false); onOpen(card); }}>
          <span className="workflow-history-thumbnail" data-asset-id={thumbnail ? cover?.id : undefined}>
            {cover && isVideoPath(cover.store_path) ? <VideoPoster path={cover.store_path} poster={cover.thumb_path} alt="视频产物" /> : thumbnail ? <img src={convertFileSrc(thumbnail)} alt="会话产物" draggable={false} /> : <ImageIcon size={18} aria-label={products.length ? "产物暂不可用" : "暂无产物"} />}
            {products.length > 1 && <span className="workflow-history-image-count">{products.length} 张</span>}
          </span>
          <span className="workflow-history-summary">
            <span className="workflow-history-title">{saved.text?.trim() || `生成会话 ${rows.length - index}`}</span>
            <small><time dateTime={created.toISOString()}>{created.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}</time><span>{status}</span></small>
          </span>
        </button></li>;
      })}</ul>}
      {dispatches.map((run, i) => {
        const step = run.steps[node.id];
        const status = run.status === "stopped" && step.status !== "done" ? "已停止"
          : ({ pending: "待执行", running: "执行中", waiting: "等待继续", done: "完成", failed: "失败" })[step.status];
        const issue = step.diagnostic?.message || step.error;
        const recordedAt = step.dispatchAt ?? step.diagnostic?.timestamp;
        const date = recordedAt == null ? null : new Date(recordedAt);
        const phase = step.diagnostic ? (step.diagnostic.phase === "validation" ? "检查输入与配置" : "执行生成")
          : step.detail && userErrorMessage(step.detail, "执行生成");
        const report = JSON.stringify({ runId: run.id, jobId: step.jobId, status: step.status, detail: step.detail,
          dispatchAt: step.dispatchAt, cardInput: step.generationRunInput, error: step.error, diagnostic: step.diagnostic }, null, 2);
        return <details key={run.id} className="h3-dispatch-record">
          <summary>第 {dispatches.length - i} 次调度 · {status}</summary>
          <dl>
            {date && Number.isFinite(date.getTime()) && <><dt>{step.dispatchAt != null ? "调度时间" : "诊断时间"}</dt>
              <dd><time dateTime={date.toISOString()}>{date.toLocaleString("zh-CN")}</time></dd></>}
            {phase && <><dt>执行阶段</dt><dd>{phase}</dd></>}
            {(issue || step.status === "failed") && <><dt>失败原因</dt>
              <dd>{userErrorMessage(issue, "本次调度未完成，请复制调度记录以便排查。")}</dd></>}
            {step.diagnostic?.action && <><dt>建议操作</dt>
              <dd>{userErrorMessage(step.diagnostic.action, "请先核对原任务状态，再决定是否重试。")}</dd></>}
          </dl>
          <button type="button" onClick={() => void navigator.clipboard.writeText(report)
            .then(() => notifySuccess("调度记录已复制")).catch(error => notifyError(error, "未能复制调度记录"))}>复制调度记录</button></details>;
      })}
      <BoardChipPreview hostRef={popup} extraAssets={assets} clickToFocus={false} zIndex={100000} />
    </div>, document.body)}
  </>;
}
