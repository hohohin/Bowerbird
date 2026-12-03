import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { sequenceStackMemberStatus, type CanvasVideoSequenceSnapshot, type SequenceBgm, type SequenceEditOp, type SequenceSlot, type SequenceStackInfo, type SequenceVoiceClip, type SequenceVoicePatch } from "../lib/canvasVideoSequence";
import type { Asset } from "../lib/types";
import { SequenceStackNavigation } from "./SequenceStackPicker";

export type SequenceSelection = { kind: "slot" | "voice" | "music"; id: string };
export type SequenceEdit = SequenceEditOp | ((sequence: CanvasVideoSequenceSnapshot) => SequenceEditOp | null);

export function sequenceSlotName(slot: SequenceSlot, assets: Map<string, Asset>) {
  return slot.clip?.beatLabel || assets.get(slot.assetId ?? slot.referenceAssetId ?? "")?.name || slot.prompt || "待生成镜头";
}

type Commit = (value: number | null) => Promise<boolean>;
function CommitInput({ label, name, value, min, max, step = .01, time, optional, range, onCommit }: {
  label: string; name?: string; value: number; min: number; max?: number; step?: number;
  time?: boolean; optional?: boolean; range?: boolean; onCommit: Commit;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const options = useRef({ value, min, max, time, optional, onCommit });
  options.current = { value, min, max, time, optional, onCommit };
  const pending = useRef<{ value: number | null } | null>(null);
  const format = (n: number, seconds?: boolean) => seconds ? (n / 1000).toFixed(2) : String(n);

  useLayoutEffect(() => {
    if (ref.current) ref.current.value = format(value, time);
    pending.current = null;
  }, [value, time]);

  function commit() {
    const input = ref.current;
    if (!input) return;
    const { value, min, max, time, optional, onCommit } = options.current;
    if (input.value === format(value, time)) return;
    const number = input.valueAsNumber;
    const next = optional && !input.value && !input.validity.badInput ? null : time ? Math.round(number * 1000) : number;
    if (next !== null && (!Number.isFinite(next) || next < min || (max !== undefined && next > max))) {
      if (input.reportValidity()) input.value = format(value, time);
      return;
    }
    if (next !== null) input.value = format(next, time);
    if (next === value || (pending.current && pending.current.value === next)) return;
    const request = { value: next };
    pending.current = request;
    void onCommit(next).then(ok => {
      if (pending.current !== request) return;
      pending.current = null;
      if (!ok && input.value === (next === null ? "" : format(next, time))) input.value = format(options.current.value, time);
    });
  }

  useEffect(() => {
    const input = ref.current;
    input?.addEventListener("change", commit);
    return () => input?.removeEventListener("change", commit);
  }, []);

  return <label className="sequence-inspector-field">{label}
    <input ref={ref} type={range ? "range" : "number"} name={name} min={time ? min / 1000 : min}
      max={max === undefined ? undefined : time ? max / 1000 : max} step={step}
      required={!range && !optional} placeholder={optional ? "源结尾" : undefined} title={optional ? "留空以跟随源结尾" : undefined}
      defaultValue={format(value, time)}
      onBlur={range ? undefined : commit}
      onKeyDown={e => {
        if (!range && e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); commit(); }
      }}/>
  </label>;
}

interface Props {
  sequence: CanvasVideoSequenceSnapshot;
  selection: SequenceSelection;
  assets: Map<string, Asset>;
  disabled: boolean;
  pickerOpen: boolean;
  stack?: SequenceStackInfo;
  stackPickerOpen: boolean;
  onEdit: (action: SequenceEdit) => Promise<CanvasVideoSequenceSnapshot | null>;
  onTogglePicker: () => void;
  onToggleStackPicker: () => void;
  onReplaceSlotNode: (slotId: string, nodeId: string) => void;
  onSource: (clip: SequenceVoiceClip) => void;
  onGenerate?: (id: string) => void;
}

export function SequenceInspector({ sequence, selection, assets, disabled, pickerOpen, stack, stackPickerOpen, onEdit,
  onTogglePicker, onToggleStackPicker, onReplaceSlotNode, onSource, onGenerate }: Props) {
  const [saved, setSaved] = useState(false);
  const [feedback, setFeedback] = useState("");
  const timer = useRef(0);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; window.clearTimeout(timer.current); };
  }, []);

  async function save(action: SequenceEdit) {
    setFeedback("");
    const result = await onEdit(action);
    if (result && live.current) {
      setSaved(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setSaved(false), 1400);
    }
    return result;
  }
  const fields = (action: (value: number | null) => SequenceEdit): Commit => async value => !!(await save(action(value)));
  let body: ReactNode, typeLabel: string;

  if (selection.kind === "slot") {
    const index = sequence.slots.findIndex(s => s.id === selection.id);
    const slot = sequence.slots[index];
    if (!slot) return null;
    typeLabel = "镜头 #" + String(index + 1).padStart(2, "0");
    const clip = slot.clip;
    function update(values: Partial<Pick<NonNullable<SequenceSlot["clip"]>, "speed" | "volume" | "muted" | "fadeInMs" | "fadeOutMs">>): SequenceEdit {
      return latest => {
        const current = latest.slots.find(s => s.id === slot.id);
        const take = current?.takes.find(t => t.id === current.activeTakeId);
        if (!current?.clip || !take) return null;
        return { type: "update_clip_range", nodeId: take.nodeId, inMs: current.clip.inMs, outMs: current.clip.outMs, ...values };
      };
    }
    const next = sequence.slots[index + 1];
    const dissolve = slot.transition.type === "dissolve";
    const transitionMs = slot.transition.type === "dissolve" ? slot.transition.durationMs : 0;
    const transitionMax = Math.max(0, Math.min(slot.effectiveMs, next?.effectiveMs ?? 0) - 1);
    const transition = (durationMs: number): SequenceEditOp => ({
      type: "set_transition", slotId: slot.id, transition: durationMs ? { type: "dissolve", durationMs } : { type: "cut" },
    });
    const chooseMember = (nodeId: string) => onReplaceSlotNode(slot.id, nodeId);
    body = <>
      {slot.takes.length >= 2 && <div className="sequence-inspector-field" title="快捷键 ↑ / ↓ 切换版本">版本
        <div className="sequence-segments">{slot.takes.map((take, i) => <button key={take.id} type="button" disabled={disabled}
          title={assets.get(take.assetId)?.name ?? take.assetId}
          aria-pressed={take.id === slot.activeTakeId} onClick={() => {
            if (take.id !== slot.activeTakeId) void save({ type: "switch_active_take", slotId: slot.id, takeId: take.id });
          }}>v{i + 1}</button>)}</div>
      </div>}
      {stack && <div className="sequence-inspector-field sequence-inspector-stack" role="group" aria-label="组图">
        <span>组图</span>
        <SequenceStackNavigation stack={stack} slots={sequence.slots} slotId={slot.id} disabled={disabled} onChoose={chooseMember}/>
        {stack.members.length <= 8 && <div className="sequence-segments">{stack.members.map(member => {
          const status = sequenceStackMemberStatus(member, sequence.slots, slot.id);
          const active = member.index === stack.currentIndex;
          return <button key={member.nodeId} type="button" disabled={disabled || !!status} aria-pressed={active}
            aria-label={`组图第 ${member.index + 1} 项${status ? ` · ${status}` : ""}`}
            title={status ? `${member.name} · ${status}` : member.name}
            onClick={() => { if (!active) chooseMember(member.nodeId); }}>{member.index + 1}</button>;
        })}</div>}
        <button type="button" data-sequence-stack-trigger="" aria-label="展开组图缩略图"
          aria-expanded={stackPickerOpen} disabled={disabled} onClick={onToggleStackPicker}>
          {stack.members.length <= 8 ? "缩略图" : `${stack.currentIndex + 1}/${stack.members.length}`}
        </button>
      </div>}
      {slot.state === "pending" && onGenerate && <button type="button" onClick={() => onGenerate(slot.id)}>去生成</button>}
      {slot.state === "unavailable" && <span className="sequence-field-error">{slot.mediaError || "原件不可用"}</span>}
      {clip && <>
        <span className="sequence-inspector-field" title="快捷键 [ 与 ] 设置入出点">
          入点 s <output>{(clip.inMs / 1000).toFixed(2)}</output>
          出点 s <output>{(clip.outMs / 1000).toFixed(2)}</output>
          <small>[ / ]</small>
        </span>
        <div className="sequence-inspector-field">速度
          <div className="sequence-segments">{[.5, 1, 1.5, 2].map(speed => <button type="button" key={speed} disabled={disabled}
            aria-pressed={clip.speed === speed} onClick={() => { if (speed !== clip.speed) void save(update({ speed })); }}>{speed}×</button>)}</div>
        </div>
        <CommitInput label="自定义速度" name="speed" value={clip.speed} min={.5} max={2} onCommit={fields(speed => update({ speed: speed! }))}/>
        <CommitInput label="音量" name="volume" range value={clip.volume} min={0} max={2} onCommit={fields(volume => update({ volume: volume! }))}/>
        <label className="sequence-inspector-field"><input type="checkbox" checked={clip.muted} onChange={e => void save(update({ muted: e.target.checked }))}/>静音</label>
        <CommitInput label="淡入 s" name="fadeInMs" time value={clip.fadeInMs} min={0} max={slot.effectiveMs} onCommit={fields(fadeInMs => update({ fadeInMs: fadeInMs! }))}/>
        <CommitInput label="淡出 s" name="fadeOutMs" time value={clip.fadeOutMs} min={0} max={slot.effectiveMs} onCommit={fields(fadeOutMs => update({ fadeOutMs: fadeOutMs! }))}/>
      </>}
      {next && <>
        <label className="sequence-inspector-field">转场
          <select value={slot.transition.type} onChange={e => void save(transition(e.target.value === "cut" ? 0 : Math.min(300, transitionMax)))}>
            <option value="cut">硬切</option><option value="dissolve" disabled={!transitionMax}>叠化</option>
          </select>
        </label>
        {dissolve && <CommitInput label="叠化 s" name="dissolve" time value={transitionMs} min={0} max={transitionMax}
          onCommit={fields(duration => transition(duration!))}/>}
      </>}
    </>;
  } else if (selection.kind === "voice") {
    const clip = sequence.voiceClips?.find(c => c.id === selection.id);
    if (!clip) return null;
    typeLabel = "旁白";
    const { inMs, outMs } = clip;
    const update = (patch: SequenceVoicePatch): SequenceEditOp => ({ type: "update_voice_clip", voiceClipId: clip.id, patch });
    function range(side: "inMs" | "outMs"): Commit {
      return async value => {
        if ((side === "inMs" && value! >= outMs) || (side === "outMs" && value !== null && value <= inMs)) {
          setFeedback("旁白出点须晚于入点");
          return false;
        }
        return !!(await save(update(side === "inMs" ? { inMs: value! } : { outMs: value })));
      };
    }
    const align = async () => {
      const updated = await save({ type: "align_slot_to_voice", voiceClipId: clip.id });
      const slot = updated?.slots.find(s => s.id === clip.linkedSlotId);
      if (slot && live.current) setFeedback("镜头已对齐至 " + (slot.effectiveMs / 1000).toFixed(2) + " 秒");
    };
    body = <>
      <CommitInput label="开始 s" name="startMs" time value={clip.startMs} min={0} onCommit={fields(startMs => update({ startMs: startMs! }))}/>
      {clip.state === "ready" && <>
        <CommitInput label="入点 s" name="inMs" time value={clip.inMs} min={0} max={clip.sourceDurationMs ?? undefined} onCommit={range("inMs")}/>
        <CommitInput label="出点 s" name="outMs" time optional value={clip.outMs} min={1} max={clip.sourceDurationMs ?? undefined} onCommit={range("outMs")}/>
      </>}
      <CommitInput label="音量" name="volume" range value={clip.volume} min={0} max={2} onCommit={fields(volume => update({ volume: volume! }))}/>
      <label className="sequence-inspector-field"><input type="checkbox" checked={clip.muted} onChange={e => void save(update({ muted: e.target.checked }))}/>静音</label>
      <CommitInput label="配乐闪避 dB" name="duckBgmDb" value={clip.duckBgmDb} min={-60} max={0} step={.1} onCommit={fields(duckBgmDb => update({ duckBgmDb: duckBgmDb! }))}/>
      <label className="sequence-inspector-field">绑定镜头<select value={clip.linkedSlotId ?? ""}
        onChange={e => void save(update({ linkedSlotId: e.target.value || null }))}>
        <option value="">无</option>
        {sequence.slots.map((slot, i) => <option key={slot.id} value={slot.id}>#{String(i + 1).padStart(2, "0")}</option>)}
      </select></label>
      <button type="button" disabled={disabled || !clip.linkedSlotId || clip.state !== "ready"} onClick={() => void align()}>按旁白时长对齐镜头</button>
      {!clip.voiceNodeId && clip.assetId && <button type="button" onClick={() => onSource(clip)}>打开原音频</button>}
      <button type="button" disabled={disabled} onClick={() => void save({ type: "remove_voice_clip", voiceClipId: clip.id })}>移出旁白</button>
    </>;
  } else {
    const music = sequence.bgm;
    if (!music) return null;
    typeLabel = "配乐";
    const change = (patch: Partial<SequenceBgm>): SequenceEdit => latest => latest.bgm?.assetId === music.assetId
      ? { type: "set_bgm", bgm: { ...latest.bgm, ...patch } } : null;
    body = <>
      <strong className="sequence-inspector-name" title={assets.get(music.assetId)?.name}>{assets.get(music.assetId)?.name ?? "项目音频"}</strong>
      <button type="button" disabled={disabled} data-sequence-music-picker-trigger="" aria-expanded={pickerOpen} onClick={onTogglePicker}>更换</button>
      <button type="button" disabled={disabled} onClick={() => void save({ type: "clear_bgm" })}>移除</button>
      <CommitInput label="音量" name="volume" range value={music.volume} min={0} max={2} onCommit={fields(volume => change({ volume: volume! }))}/>
      <CommitInput label="音乐起点 s" name="offsetMs" time value={music.offsetMs} min={0} onCommit={fields(offsetMs => change({ offsetMs: offsetMs! }))}/>
      <CommitInput label="淡入 s" name="fadeInMs" time value={music.fadeInMs} min={0} onCommit={fields(fadeInMs => change({ fadeInMs: fadeInMs! }))}/>
      <CommitInput label="淡出 s" name="fadeOutMs" time value={music.fadeOutMs} min={0} onCommit={fields(fadeOutMs => change({ fadeOutMs: fadeOutMs! }))}/>
      <label className="sequence-inspector-field"><input type="checkbox" checked={music.loop}
        onChange={e => void save(change({ loop: e.target.checked }))}/>循环</label>
    </>;
  }
  return <section className={"sequence-inspector sequence-" + selection.kind + "-parameters"} aria-label={typeLabel + "检查器"}>
    <strong className="sequence-inspector-tag">{typeLabel}</strong>
    {body}
    {(saved || feedback) && <span className="sequence-inspector-feedback" role="status">
      {feedback}{saved && <span className="sequence-inspector-saved">✓ 已保存</span>}
    </span>}
  </section>;
}
