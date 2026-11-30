import { useState, type FormEvent } from "react";
import type { Asset } from "../lib/types";
import type { CanvasVideoSequenceSnapshot, SequenceEditOp, SequenceVoiceClip, SequenceVoicePatch } from "../lib/canvasVideoSequence";
import { SequenceClipWaveform } from "./SequenceClipWaveform";

interface Props {
  sequence: CanvasVideoSequenceSnapshot;
  assets: Map<string, Asset>;
  disabled: boolean;
  onEdit: (op: SequenceEditOp) => Promise<CanvasVideoSequenceSnapshot | null>;
  onSource: (clip: SequenceVoiceClip) => void;
  headMs: number;
  bgmDurationMs: number | null;
  onSeek: (ms: number) => void;
}

export function SequenceVoiceTrack({sequence, assets, disabled, onEdit, onSource, headMs, bgmDurationMs, onSeek}: Props) {
  const clips = sequence.voiceClips ?? [];
  const [selection, setSelection] = useState<string | null>(null);
  const [feedback, setFeedback] = useState("");
  const selected = clips.find(clip => clip.id === selection);
  const lanes: number[] = [];
  const total = Math.max(1, sequence.durationMs);
  const music = sequence.bgm;
  const cycleMs = music && bgmDurationMs !== null ? Math.max(0, bgmDurationMs - music.offsetMs) : 0;
  const musicMs = cycleMs && music ? (music.loop ? total : Math.min(total, cycleMs)) : 0;
  const pct = (ms: number) => Math.max(0, Math.min(100, 100 * ms / total)) + "%";
  const blocks = clips.filter(clip => clip.startMs < total).sort((a,b) => a.startMs - b.startMs).map(clip => {
    const start = Math.min(100, clip.startMs / total * 100);
    const width = Math.min(100 - start, clip.state === "ready" ? Math.max(0, (clip.outMs - clip.inMs) / total * 100) : 2);
    let lane = lanes.findIndex(end => end <= start);
    if (lane < 0) lane = lanes.length;
    lanes[lane] = start + width;
    return {clip, start, width, lane};
  });

  async function align(clip: SequenceVoiceClip) {
    const updated = await onEdit({type:"align_slot_to_voice", voiceClipId:clip.id});
    const slot = updated?.slots.find(s => s.id === clip.linkedSlotId);
    if (slot) setFeedback("镜头已对齐至 " + (slot.effectiveMs / 1000).toFixed(2) + " 秒");
  }
  function save(event: FormEvent<HTMLFormElement>, clip: SequenceVoiceClip) {
    event.preventDefault();
    const form = event.currentTarget;
    if (!form.reportValidity()) return;
    const values = new FormData(form), inMs = Number(values.get("inMs")), out = values.get("outMs");
    const patch: SequenceVoicePatch = {};
    const startMs = Number(values.get("startMs")), volume = Number(values.get("volume")), duck = Number(values.get("duckBgmDb"));
    const linked = String(values.get("slot") ?? "") || null, muted = values.has("muted");
    if (linked !== clip.linkedSlotId) patch.linkedSlotId = linked;
    if (clip.startMs !== startMs) patch.startMs = startMs;
    if (clip.state === "ready" && clip.inMs !== inMs) patch.inMs = inMs;
    if (clip.state === "ready" && out !== "" && Number(out) <= inMs) { setFeedback("旁白出点须晚于入点"); return; }
    if (clip.state === "ready" && out === "") patch.outMs = null;
    else if (clip.state === "ready" && clip.outMs !== Number(out)) patch.outMs = Number(out);
    if (volume !== clip.volume) patch.volume = volume;
    if (duck !== clip.duckBgmDb) patch.duckBgmDb = duck;
    if (muted !== clip.muted) patch.muted = muted;
    setFeedback("");
    if (Object.keys(patch).length) void onEdit({type:"update_voice_clip", voiceClipId:clip.id, patch});
  }
  return <section className="sequence-voice-track" aria-label="旁白轨">
    <div className="sequence-track-scroll"><div className="sequence-track-grid">
    <strong>镜头</strong>
    <div className="sequence-cut-map" aria-label="镜头时间尺">
      {sequence.slots.map((slot,i) => <button type="button" key={slot.id} data-cut-slot={slot.id}
        title={"定位镜头 " + (i+1) + " · " + (slot.startMs/1000).toFixed(2) + " 秒"} onClick={() => onSeek(slot.startMs)}
        style={{left:pct(slot.startMs), width:pct(Math.min(total-slot.startMs,slot.effectiveMs))}}>
        {"#" + String(i+1).padStart(2,"0")}
      </button>)}
      {sequence.slots.map((slot,index) => {
        const next = sequence.slots[index+1];
        if (!next || slot.transition.type !== "dissolve") return null;
        const overlap = slot.startMs + slot.effectiveMs - next.startMs;
        return overlap > 0 && <i key={slot.id} role="img" aria-label="叠化" style={{left:pct(next.startMs),width:pct(overlap)}}/>;
      })}
    </div>
    <strong>旁白</strong>
    <div data-sequence-voice-drop="" className="sequence-voice-lanes" style={{height: Math.max(1, lanes.length) * 27}}>
      {!clips.length && <small>拖入角色声音卡或音频素材</small>}
      {blocks.map(({clip,start,width,lane}) => {
        const sourceName = assets.get(clip.assetId ?? "")?.name ?? (clip.voiceNodeId ? "角色声音" : "音频素材");
        const label = clip.state === "ready" ? sourceName : clip.state === "pending" ? "待生成旁白" : "原音频不可用";
        return <button type="button" key={clip.id} data-voice-clip={clip.id} data-state={clip.state} aria-pressed={selection === clip.id}
          className="sequence-voice-block" title={label + " · " + (clip.startMs / 1000).toFixed(2) + " 秒"}
          style={{left:start+"%", width:width+"%", top:lane*27}} onClick={() => {
            setSelection(clip.id); setFeedback("");
            if (clip.voiceNodeId) onSource(clip);
          }}>
          <span>{label}</span>
          {clip.state === "ready" && clip.assetId && clip.sourceVersion &&
            <SequenceClipWaveform audio assetId={clip.assetId} version={clip.sourceVersion} inMs={clip.inMs} outMs={Math.min(clip.outMs, clip.inMs + total - clip.startMs)}/>}
        </button>;
      })}
    </div>
    <strong>配乐</strong>
    <div className="sequence-music-lane" aria-label="配乐轨">
      {music && musicMs > 0 && <span data-bgm-end-ms={musicMs} data-loop={music.loop} style={{
        width:pct(musicMs), backgroundSize:music.loop ? (cycleMs / musicMs * 100) + "% 100%" : undefined,
      }}>{music.loop ? "循环" : "配乐"} · {(musicMs/1000).toFixed(1)}s</span>}
    </div>
    <div className="sequence-track-head" aria-hidden="true"><i style={{left:pct(headMs)}}/></div>
    </div></div>
    {clips.filter(clip => clip.startMs >= total).map(clip => <button key={clip.id} type="button" data-voice-clip={clip.id}
      aria-pressed={selection===clip.id} onClick={() => { setSelection(clip.id); if (clip.voiceNodeId) onSource(clip); }}>片尾外旁白 · {(clip.startMs/1000).toFixed(2)} 秒</button>)}
    {selected && <form key={JSON.stringify(selected)} className="sequence-dock-parameters sequence-voice-parameters" onSubmit={e => save(e, selected)}>
      <label>开始 ms<input name="startMs" type="number" min="0" required defaultValue={selected.startMs}/></label>
      {selected.state === "ready" && <>
        <label>入点 ms<input name="inMs" type="number" min="0" max={selected.sourceDurationMs ?? undefined} required defaultValue={selected.inMs}/></label>
        <label>出点 ms<input name="outMs" type="number" min="1" max={selected.sourceDurationMs ?? undefined} placeholder="源结尾" title="留空以跟随源结尾" defaultValue={selected.outMs}/></label>
      </>}
      <label>音量 ×<input name="volume" type="number" min="0" max="2" step=".01" required defaultValue={selected.volume}/></label>
      <label>配乐闪避 dB<input name="duckBgmDb" type="number" min="-60" max="0" step=".1" required defaultValue={selected.duckBgmDb}/></label>
      <label><input name="muted" type="checkbox" defaultChecked={selected.muted}/>静音</label>
      <label>绑定镜头<select name="slot" defaultValue={selected.linkedSlotId ?? ""}>
        <option value="">无</option>
        {sequence.slots.map((slot,i) => <option key={slot.id} value={slot.id}>{"#" + String(i+1).padStart(2,"0")}</option>)}
      </select></label>
      {!selected.voiceNodeId && selected.state === "ready" && <button type="button" onClick={() => onSource(selected)}>打开原音频</button>}
      <button disabled={disabled} type="submit">应用旁白设置</button>
      <button disabled={disabled || !selected.linkedSlotId || selected.state !== "ready"} type="button" onClick={() => void align(selected)}>按旁白时长对齐镜头</button>
      <button disabled={disabled} type="button" onClick={() => void onEdit({type:"remove_voice_clip", voiceClipId:selected.id})}>移出旁白</button>
    </form>}
    {feedback && <small role="status">{feedback}</small>}
  </section>;
}
