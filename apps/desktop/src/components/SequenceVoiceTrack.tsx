import { useRef, useState, type PointerEvent, type RefObject } from "react";
import type { CanvasVideoSequenceSnapshot, SequenceEditOp, SequenceVoiceClip } from "../lib/canvasVideoSequence";
import type { Asset } from "../lib/types";
import { SequenceClipWaveform } from "./SequenceClipWaveform";

interface Props {
  sequence: CanvasVideoSequenceSnapshot;
  assets: Map<string, Asset>;
  pxPerMs: number;
  viewport: RefObject<HTMLDivElement | null>;
  position: { current: number };
  selectedId?: string;
  disabled: boolean;
  onSelect: (id: string) => void;
  onEdit: (op: SequenceEditOp) => Promise<CanvasVideoSequenceSnapshot | null>;
  onSource: (clip: SequenceVoiceClip) => void;
  onSnap: (ms: number | null) => void;
}

export function SequenceVoiceTrack({ sequence, assets, pxPerMs, viewport, position, selectedId, disabled, onSelect, onEdit, onSource, onSnap }: Props) {
  const total = sequence.durationMs;
  const clips = sequence.voiceClips ?? [];
  const rows: number[] = [];
  const gesture = useRef<{ id: string; pointer: number; clientX: number; scroll: number; moved: boolean } | null>(null);
  const [moving, setMoving] = useState<{ id: string; start: number } | null>(null);
  const blocks = clips.filter(clip => clip.startMs < total).sort((a, b) => a.startMs - b.startMs).map(clip => {
    const duration = clip.state === "ready" ? Math.max(0, clip.outMs - clip.inMs) : Math.max(40, total * .02);
    const end = Math.min(total, clip.startMs + duration);
    let row = rows.findIndex(otherEnd => otherEnd <= clip.startMs);
    if (row < 0) row = rows.length;
    rows[row] = end;
    return { clip, duration, row };
  });

  function select(clip: SequenceVoiceClip) {
    onSelect(clip.id);
    if (clip.voiceNodeId) onSource(clip);
  }

  function move(event: PointerEvent<HTMLButtonElement>, clip: SequenceVoiceClip) {
    const drag = gesture.current;
    if (!drag || drag.id !== clip.id || drag.pointer !== event.pointerId) return;
    const delta = event.clientX - drag.clientX + (viewport.current?.scrollLeft ?? 0) - drag.scroll;
    if (!drag.moved && Math.abs(delta) < 4) return;
    drag.moved = true;
    const max = Math.max(0, total - 1);
    const raw = Math.max(0, Math.min(max, clip.startMs + delta / pxPerMs));
    let snap: number | null = null, distance = 8;
    for (const boundary of [Math.round(position.current), ...sequence.slots.flatMap(slot => [slot.startMs, slot.startMs + slot.effectiveMs])]) {
      const gap = Math.abs(boundary - raw) * pxPerMs;
      if (gap <= distance && boundary >= 0 && boundary <= total) {
        snap = boundary;
        distance = gap;
      }
    }
    const start = Math.round(Math.min(max, snap ?? raw));
    onSnap(snap);
    setMoving({ id: clip.id, start });
    return start;
  }

  function finish(event: PointerEvent<HTMLButtonElement>, clip: SequenceVoiceClip, cancelled = false) {
    if (gesture.current?.pointer !== event.pointerId) return;
    const start = cancelled ? undefined : move(event, clip);
    const dragged = gesture.current.moved;
    gesture.current = null;
    onSnap(null);
    if (!cancelled && dragged) {
      onSelect(clip.id);
      if (start !== undefined && start !== clip.startMs) {
        void onEdit({ type: "update_voice_clip", voiceClipId: clip.id, patch: { startMs: start } }).finally(() => setMoving(null));
        return;
      }
    }
    setMoving(null);
    if (!cancelled && !dragged) select(clip);
  }

  return <div data-sequence-voice-drop="" data-px-per-ms={pxPerMs} className="sequence-voice-lanes"
    aria-label="旁白轨" style={{ height: Math.max(1, rows.length) * 28 }}>
    {!blocks.length && <small className="sequence-lane-hint"><span>拖入角色声音卡或音频素材</span><span>松开以添加</span></small>}
    {blocks.map(({ clip, duration, row }) => {
      const start = moving?.id === clip.id ? moving.start : clip.startMs;
      const length = Math.min(total - start, duration);
      const sourceName = assets.get(clip.assetId ?? "")?.name ?? (clip.voiceNodeId ? "角色声音" : "音频素材");
      const label = clip.state === "ready" ? sourceName : clip.state === "pending" ? "待生成旁白" : "原音频不可用";
      return <button type="button" key={clip.id} data-voice-clip={clip.id} data-state={clip.state}
        aria-pressed={selectedId === clip.id} className="sequence-voice-block" title={label + " · " + (start / 1000).toFixed(2) + " s"}
        style={{ left: start * pxPerMs, width: length * pxPerMs, top: row * 28 + 3 }}
        onClick={e => { if (!e.detail) select(clip); }}
        onPointerDown={e => {
          if (e.button !== 0 || gesture.current) return;
          if (disabled) return;
          gesture.current = { id: clip.id, pointer: e.pointerId, clientX: e.clientX, scroll: viewport.current?.scrollLeft ?? 0, moved: false };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={e => move(e, clip)}
        onPointerUp={e => finish(e, clip)}
        onPointerCancel={e => finish(e, clip, true)}
        onLostPointerCapture={e => finish(e, clip, true)}>
        <span>{label}</span>
        {clip.state === "ready" && clip.assetId && clip.sourceVersion && <SequenceClipWaveform audio
          assetId={clip.assetId} version={clip.sourceVersion} inMs={clip.inMs} outMs={clip.inMs + length} viewport={viewport} leftPx={start * pxPerMs} />}
      </button>;
    })}
  </div>;
}

export function SequenceVoiceOverflow({ clips, durationMs, selectedId, onSelect, onSource }: {
  clips: SequenceVoiceClip[]; durationMs: number; selectedId?: string;
  onSelect: (id: string) => void; onSource: (clip: SequenceVoiceClip) => void;
}) {
  const overflow = clips.filter(clip => clip.startMs >= durationMs);
  if (!overflow.length) return null;
  return <div className="sequence-voice-overflow">{overflow.map(clip =>
    <button key={clip.id} type="button" data-voice-clip={clip.id} data-state={clip.state} aria-pressed={selectedId === clip.id}
      onClick={() => { onSelect(clip.id); if (clip.voiceNodeId) onSource(clip); }}>
      片尾外旁白 · {(clip.startMs / 1000).toFixed(2)} 秒
    </button>)}</div>;
}
