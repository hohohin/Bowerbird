import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Minus, Play, Plus, Square } from "lucide-react";
import { workflowRuns, type CanvasWorkflow, type WorkflowNode } from "../lib/canvasWorkflow";
import { TacticalSelect } from "./TacticalSelect";
import { TRIGGER_MODES } from "./WorkflowLayerPresentation";
import { WorkflowTriggerSchedule } from "./WorkflowTriggerSchedule";
import "./WorkflowTriggerCard.css";

type TriggerMode = NonNullable<WorkflowNode["triggerMode"]>;
const twoDigits = (value: number) => String(value).padStart(2, "0");

export function WorkflowTriggerCard({
  node, document, mode, disabled, startDisabled, onStart, stopDisabled, onStop,
  onModeChange, onScheduleChange, onCountChange, bindings,
}: {
  node: WorkflowNode; document: CanvasWorkflow; mode: TriggerMode; disabled: boolean;
  startDisabled: boolean; onStart: () => void; stopDisabled: boolean; onStop?: () => void;
  onModeChange: (mode: TriggerMode) => void; onScheduleChange: (schedule: WorkflowNode["triggerSchedule"]) => void;
  onCountChange: (count: number) => void; bindings: ReactNode;
}) {
  const [clapping, setClapping] = useState(false);
  const slateReadout = useId();
  const clapTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(clapTimer.current), []);

  const count = node.triggerCount ?? 0;
  const take = mode === "manual" ? workflowRuns(document).filter(run => run.startId === node.id).length : 0;
  const link = mode === "manual" ? document.nodes.filter(candidate =>
    candidate.inputs.signal?.some(input => input.nodeId === node.id && input.portId === "signal")).length : 0;
  const actionLabel = onStop ? "停止工作流" : "触发下游";
  const actionDisabled = onStop ? stopDisabled : startDisabled;
  function action() {
    if (onStop) { onStop(); return; }
    window.clearTimeout(clapTimer.current);
    setClapping(true);
    clapTimer.current = window.setTimeout(() => setClapping(false), 280);
    onStart();
  }

  return <>
    {mode === "manual" && <div className={`workflow-trigger-slate${clapping ? " is-clapping" : ""}`}>
      <button type="button" className="slate-stick" aria-label={onStop ? "扣合拍杆并停止工作流" : "点击拍杆触发下游"}
        disabled={actionDisabled} onClick={action} onPointerDown={event => event.stopPropagation()} />
      <span className="slate-hinge" aria-hidden="true" />
      <span className="slate-seam-flash" aria-hidden="true" />
      <button type="button" className="slate-face" aria-label={actionLabel} aria-describedby={slateReadout} disabled={actionDisabled}
        onClick={action} onPointerDown={event => event.stopPropagation()}>
        <span className="slate-readout" id={slateReadout}>
          <span className="slate-cell"><span>TAKE</span><b>{twoDigits(take)}</b></span>
          <span className="slate-cell"><span>LINK</span><b>{twoDigits(link)}</b></span>
        </span>
        <span className="slate-action">{onStop ? <><Square size={11} fill="currentColor" aria-hidden="true" /> CUT</>
          : <><Play size={12} fill="currentColor" aria-hidden="true" /> ACTION</>}</span>
      </button>
    </div>}
    {(mode === "daily" || mode === "once") && <WorkflowTriggerSchedule key={mode} mode={mode} schedule={node.triggerSchedule}
      disabled={disabled} onChange={onScheduleChange} />}
    {mode === "completion" && <div className={`workflow-trigger-fuse${count === 0 ? " is-depleted" : ""}`}
      title="上游成功完成后扣 1 次；为 0 时停止完成触发。" onPointerDown={event => event.stopPropagation()}>
      <button type="button" aria-label="减少触发次数" disabled={disabled || count <= 0} onClick={() => onCountChange(count - 1)}>
        <Minus size={12} aria-hidden="true" />
      </button>
      <div className="trigger-fuse-readout">
        <div className="trigger-fuse-value">
          <input aria-label="剩余触发次数" type="number" min={0} max={9999} step={1} value={count} disabled={disabled}
            onChange={event => onCountChange(event.currentTarget.valueAsNumber)} />
          <span aria-hidden="true">×</span>
        </div>
        <span className="trigger-fuse-caption">{count === 0 ? "已暂停" : "完成后触发"}</span>
      </div>
      <button type="button" aria-label="增加触发次数" disabled={disabled || count >= 9999} onClick={() => onCountChange(count + 1)}>
        <Plus size={12} aria-hidden="true" />
      </button>
    </div>}
    <div className="workflow-trigger-mode" onPointerDown={event => event.stopPropagation()}>
      <TacticalSelect aria-label="触发方式" value={mode} disabled={disabled} onValueChange={value => {
        if (value !== mode) onModeChange(value as TriggerMode);
      }}>{TRIGGER_MODES.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}</TacticalSelect>
    </div>
    {mode === "completion" && bindings}
  </>;
}
