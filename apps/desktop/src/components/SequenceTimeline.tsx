import { useImperativeHandle, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent, type Ref } from "react";
import type { CanvasVideoSequenceSnapshot, SequenceEditOp, SequenceSlot, SequenceStackInfo, SequenceVoiceClip } from "../lib/canvasVideoSequence";
import type { Asset } from "../lib/types";
import { sequenceMediaUrl } from "../lib/sequenceSlotMedia";
import { SequenceClipWaveform } from "./SequenceClipWaveform";
import { SequenceVoiceOverflow, SequenceVoiceTrack } from "./SequenceVoiceTrack";
import { SequenceBgmControls } from "./SequenceBgmControls";
import { SequenceStackPicker } from "./SequenceStackPicker";
import { sequenceSlotName, type SequenceSelection } from "./SequenceInspector";

const maxZoom = .4;
const ticks = [40, 100, 200, 500, 1000, 2000, 5000, 10000, 15000, 30000, 60000];
const lastTick = ticks[ticks.length - 1];
const limit = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

type Trim = { slot: SequenceSlot; pointer: number; side: "in" | "out"; x: number; scroll: number; scale: number; max: number };
type Move = { slotId: string; pointer: number; x: number; y: number; moved: boolean };
export interface TimelineControls {
  playhead: (ms: number, playing: boolean) => void;
  zoom: (direction: "in" | "out" | "fit") => void;
}
export interface TimelineZoom { manual: number | null; scrollLeft: number }
interface Props {
  controls: Ref<TimelineControls>;
  zoomMemory: { current: TimelineZoom };
  sequence: CanvasVideoSequenceSnapshot;
  assets: Map<string, Asset>;
  selection: SequenceSelection | null;
  position: { current: number };
  playingSlotId: string | null;
  disabled: boolean;
  ready: boolean;
  musicDurationMs: number | null;
  pickerOpen: boolean;
  stackByNodeId?: ReadonlyMap<string, SequenceStackInfo>;
  stackPickerSlotId: string | null;
  onOpenStackPicker: (slotId: string | null) => void;
  onReplaceSlotNode: (slotId: string, nodeId: string) => void;
  onTogglePicker: () => void;
  onClosePicker: () => void;
  onSelectSlot: (slot: SequenceSlot, offset: number) => void;
  onSelectVoice: (id: string) => void;
  onSelectMusic: (id: string) => void;
  onVoiceSource: (clip: SequenceVoiceClip) => void;
  onSeek: (ms: number) => void;
  onPause: () => void;
  onTrimPreview: (slotId: string, sourceMs: number) => void;
  onEdit: (op: SequenceEditOp) => Promise<CanvasVideoSequenceSnapshot | null>;
  onError: (reason: unknown) => void;
}

export function SequenceTimeline(props: Props) {
  const { sequence, assets, selection, position, disabled, ready, zoomMemory } = props;
  const duration = sequence.durationMs;
  const viewport = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLDivElement>(null), musicLane = useRef<HTMLDivElement>(null);
  const ruler = useRef<HTMLDivElement>(null), head = useRef<HTMLDivElement>(null), snap = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(1);
  const [manual, setManual] = useState(zoomMemory.current.manual);
  const [animationScale, setAnimationScale] = useState<number | null>(null);
  const fit = manual === null;
  const minimum = Math.min(maxZoom, Math.max(1, width - 1) / Math.max(1, duration));
  const pxPerMs = limit(animationScale ?? manual ?? minimum, Math.min(minimum, animationScale ?? minimum), maxZoom);
  const contentWidth = Math.max(width, Math.ceil(duration * pxPerMs + 1));
  const zoomFrame = useRef(0);
  const nextScroll = useRef<number | null>(null), ownScroll = useRef<number | null>(null);
  const manualScrollAt = useRef(-Infinity);
  const [visible, setVisible] = useState({ left: 0, width: 1 });
  const rangeDrag = useRef<Trim | null>(null);
  const moveDrag = useRef<Move | null>(null);
  const [trim, setTrim] = useState<{ slotId: string; inMs: number; outMs: number } | null>(null);
  const [insertion, setInsertion] = useState<number | null>(null);

  function scrollTo(left: number) {
    const view = viewport.current;
    if (!view) return;
    view.scrollLeft = left;
    ownScroll.current = view.scrollLeft;
    zoomMemory.current.scrollLeft = view.scrollLeft;
  }

  function playhead(ms: number, playing: boolean) {
    const x = ms * pxPerMs, view = viewport.current;
    if (head.current) head.current.style.left = x + "px";
    ruler.current?.setAttribute("aria-valuenow", String(Math.round(ms)));
    if (playing && view && performance.now() - manualScrollAt.current >= 1500
      && (x > view.scrollLeft + width - 1 || x < view.scrollLeft)) scrollTo(x - width * .1);
  }

  function zoom(next: number | null, animated: boolean, clientX?: number) {
    const view = viewport.current, track = ruler.current;
    if (!view || !track) return;
    const target = limit(next ?? minimum, minimum, maxZoom);
    const anchor = clientX === undefined ? width * .35 : limit(clientX - (track.getBoundingClientRect().left + view.scrollLeft), 0, width);
    const anchorTime = (view.scrollLeft + anchor) / pxPerMs;
    const start = pxPerMs;
    cancelAnimationFrame(zoomFrame.current);
    manualScrollAt.current = performance.now();
    zoomMemory.current.manual = next === null ? null : target;
    setManual(zoomMemory.current.manual);
    const commit = (scale: number, finished: boolean) => {
      nextScroll.current = next === null && finished ? 0 : anchorTime * scale - anchor;
      setAnimationScale(finished ? null : scale);
      if (start === target) {
        scrollTo(nextScroll.current);
        nextScroll.current = null;
      }
    };
    if (!animated || start === target || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      commit(target, true);
      return;
    }
    setAnimationScale(start);
    const began = performance.now();
    const animate = (now: number) => {
      const linear = Math.min(1, (now - began) / 200);
      // Map elapsed time through cubic-bezier(.22, 1, .36, 1).
      let lo = 0, hi = 1;
      for (let i = 0; i < 12; i++) {
        const t = (lo + hi) / 2, u = 1 - t;
        if (3 * .22 * u * u * t + 3 * .36 * u * t * t + t ** 3 < linear) lo = t;
        else hi = t;
      }
      const progress = 1 - (1 - (lo + hi) / 2) ** 3;
      commit(start + (target - start) * progress, linear === 1);
      if (linear < 1) zoomFrame.current = requestAnimationFrame(animate);
    };
    zoomFrame.current = requestAnimationFrame(animate);
  }

  useImperativeHandle(props.controls, () => ({
    playhead,
    zoom: direction => zoom(direction === "fit" ? null : pxPerMs * (direction === "in" ? 1.5 : 1 / 1.5), true),
  }));
  useLayoutEffect(() => {
    if (nextScroll.current !== null) {
      scrollTo(nextScroll.current);
      nextScroll.current = null;
    }
    playhead(position.current, false);
  });

  const wheelZoom = useRef(zoom);
  wheelZoom.current = zoom;
  const scale = useRef(pxPerMs);
  scale.current = pxPerMs;
  useLayoutEffect(() => {
    const view = viewport.current, rail = grid.current?.querySelector<HTMLElement>(".sequence-track-header");
    if (!view || !rail) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const width = Math.max(1, view.clientWidth - rail.offsetWidth);
      setWidth(width);
      setVisible(previous => previous.left === view.scrollLeft && previous.width === width ? previous : { left: view.scrollLeft, width });
    };
    const update = () => { if (!frame) frame = requestAnimationFrame(measure); };
    const observer = new ResizeObserver(update);
    observer.observe(view);
    observer.observe(rail);
    if (zoomMemory.current.manual !== null) scrollTo(zoomMemory.current.scrollLeft);
    measure();
    const scroll = () => {
      if (view.scrollLeft !== ownScroll.current) manualScrollAt.current = performance.now();
      ownScroll.current = null;
      zoomMemory.current.scrollLeft = view.scrollLeft;
      update();
    };
    const wheel = (event: WheelEvent) => {
      manualScrollAt.current = performance.now();
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        const delta = (event.deltaY || event.deltaX) * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 120 : 1);
        wheelZoom.current(scale.current * Math.exp(-delta * .002), false, event.clientX);
      } else if (event.deltaY && Math.abs(event.deltaY) > Math.abs(event.deltaX) && !event.shiftKey) {
        event.preventDefault();
        view.scrollLeft += event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? view.clientWidth : 1);
      }
      event.stopPropagation();
    };
    view.addEventListener("wheel", wheel, { passive: false });
    view.addEventListener("scroll", scroll, { passive: true });
    return () => {
      observer.disconnect();
      view.removeEventListener("wheel", wheel);
      view.removeEventListener("scroll", scroll);
      cancelAnimationFrame(frame);
      cancelAnimationFrame(zoomFrame.current);
    };
  }, []);

  function seekFromPointer(event: PointerEvent<HTMLDivElement>) {
    const x = event.clientX - event.currentTarget.getBoundingClientRect().left;
    props.onSeek(limit(Math.round(x / pxPerMs), 0, duration));
  }

  function trimMove(event: PointerEvent<HTMLButtonElement>) {
    const drag = rangeDrag.current, clip = drag?.slot.clip;
    if (!drag || !clip || drag.pointer !== event.pointerId) return;
    const delta = Math.round((event.clientX - drag.x + (viewport.current?.scrollLeft ?? 0) - drag.scroll) * clip.speed / drag.scale);
    const minimum = Math.max(200, Math.ceil(200 * clip.speed));
    const inMs = drag.side === "in" ? limit(clip.inMs + delta, 0, clip.outMs - minimum) : clip.inMs;
    const outMs = drag.side === "out" ? limit(clip.outMs + delta, clip.inMs + minimum, drag.max) : clip.outMs;
    props.onTrimPreview(drag.slot.id, drag.side === "in" ? inMs : outMs - 1);
    const result = { slotId: drag.slot.id, inMs, outMs };
    setTrim(result);
    return result;
  }

  function trimEnd(event: PointerEvent<HTMLButtonElement>, cancelled = false) {
    const drag = rangeDrag.current;
    if (!drag || drag.pointer !== event.pointerId) return;
    const result = cancelled ? undefined : trimMove(event);
    rangeDrag.current = null;
    const clip = drag.slot.clip, take = drag.slot.takes.find(t => t.id === drag.slot.activeTakeId);
    if (result && clip && take && (result.inMs !== clip.inMs || result.outMs !== clip.outMs)) {
      void props.onEdit({ type: "update_clip_range", nodeId: take.nodeId, inMs: result.inMs, outMs: result.outMs })
        .then(updated => {
          setTrim(null);
          if (!updated) props.onSeek(position.current);
        });
    } else {
      setTrim(null);
      props.onSeek(position.current);
    }
  }

  function moveTarget(event: PointerEvent<HTMLDivElement>) {
    const drag = moveDrag.current;
    if (!drag || drag.pointer !== event.pointerId) return;
    if (!drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 5) return;
    drag.moved = true;
    const under = document.elementsFromPoint(event.clientX, event.clientY)
      .map(el => el.closest<HTMLElement>(".sequence-dock-clip")).find(el => el && grid.current?.contains(el));
    const target = sequence.slots.find(s => s.id === under?.dataset.slotId);
    if (!under || !target || target.id === drag.slotId) { setInsertion(null); return; }
    const bounds = under.getBoundingClientRect();
    const after = event.clientX > bounds.left + bounds.width / 2;
    setInsertion(target.startMs + (after ? target.effectiveMs : 0));
    return { target, after };
  }

  function moveEnd(event: PointerEvent<HTMLDivElement>, slot: SequenceSlot, cancelled = false) {
    if (moveDrag.current?.pointer !== event.pointerId) return;
    const drop = cancelled ? undefined : moveTarget(event);
    const moved = moveDrag.current.moved;
    moveDrag.current = null;
    setInsertion(null);
    if (cancelled) return;
    if (!moved) {
      const left = event.currentTarget.getBoundingClientRect().left;
      props.onSelectSlot(slot, limit(Math.round((event.clientX - left) / pxPerMs), 0, Math.max(0, slot.effectiveMs - 1)));
    } else if (drop) {
      const order = sequence.slots.map(s => s.id).filter(id => id !== slot.id);
      order.splice(order.indexOf(drop.target.id) + Number(drop.after), 0, slot.id);
      if (order.some((id, i) => id !== sequence.slots[i].id)) void props.onEdit({ type: "reorder_slots", orderedSlotIds: order });
    }
  }

  const step = ticks.find(ms => ms * pxPerMs >= 64) ?? lastTick;
  const labelStep = step * Math.max(1, Math.ceil(64 / (step * pxPerMs)));
  const first = Math.max(0, Math.floor(visible.left / (labelStep * pxPerMs)));
  const last = Math.min(Math.floor(duration / labelStep), Math.ceil((visible.left + visible.width) / (labelStep * pxPerMs)));
  const labels = Array.from({ length: Math.max(0, last - first + 1) }, (_, i) => (first + i) * labelStep);
  const music = sequence.bgm;
  const musicAsset = music && assets.get(music.assetId);
  const cycle = music ? Math.max(0, (props.musicDurationMs ?? Math.round((musicAsset?.duration ?? 0) * 1000)) - music.offsetMs) : 0;
  const musicEnd = music && cycle > 0 ? music.loop ? duration : Math.min(duration, cycle) : 0;
  const voiceId = selection?.kind === "voice" ? selection.id : undefined;
  const zoomRange = Math.log(maxZoom / minimum);
  const pickerSlot = sequence.slots.find(slot => slot.id === props.stackPickerSlotId && slot.slotKind === "clip");
  const pickerStack = pickerSlot && props.stackByNodeId?.get(pickerSlot.primaryNodeId);
  return <div className="sequence-timeline">
    <div className="sequence-timeline-toolbar">
      <small>滚轮横向浏览 · Ctrl/⌘ + 滚轮锚定缩放 · 拖动旁白自动吸附</small>
      <div className="sequence-zoom">
        <button type="button" title="缩小 (-)" onClick={() => zoom(pxPerMs / 1.5, true)}>−</button>
        <input type="range" min={0} max={100} aria-label="时间线缩放" disabled={!zoomRange}
          value={zoomRange ? Math.round(limit(Math.log(pxPerMs / minimum) / zoomRange, 0, 1) * 100) : 0}
          onChange={e => zoom(minimum * Math.exp(zoomRange * Number(e.target.value) / 100), false)}/>
        <button type="button" title="放大 (=)" onClick={() => zoom(pxPerMs * 1.5, true)}>＋</button>
        <button type="button" title={"适应全长 (\\)"} aria-pressed={fit} onClick={() => zoom(null, true)}>适应</button>
      </div>
    </div>
    <div ref={viewport} className="sequence-track-scroll">
      <div ref={grid} className="sequence-timeline-grid" style={{ width: "calc(var(--sequence-track-head) + " + contentWidth + "px)" }}>
        <div className="sequence-track-header">标尺</div>
        <div ref={ruler} className="sequence-ruler" role="slider" aria-label="序列播放头" tabIndex={0}
          aria-valuemin={0} aria-valuemax={duration} aria-valuenow={Math.round(position.current)} aria-disabled={!ready}
          onPointerDown={e => {
            if (e.button !== 0 || !ready) return;
            e.preventDefault();
            e.currentTarget.focus({ preventScroll: true });
            e.currentTarget.setPointerCapture(e.pointerId);
            seekFromPointer(e);
          }}
          onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) seekFromPointer(e); }}
          onPointerUp={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) seekFromPointer(e); }}
          onKeyDown={e => {
            if (!ready || e.altKey || e.metaKey || e.ctrlKey || !["Home", "End", "ArrowLeft", "ArrowRight"].includes(e.key)) return;
            e.preventDefault();
            e.stopPropagation();
            const target = e.key === "Home" ? 0 : e.key === "End" ? duration
              : position.current + (e.key === "ArrowLeft" ? -1 : 1) * (e.shiftKey ? 200 : 40);
            props.onSeek(target);
            const x = limit(target, 0, duration) * pxPerMs;
            const left = viewport.current?.scrollLeft ?? 0;
            if (x < left || x >= left + width) scrollTo(x - width * .1);
          }}>
          {labels.map(ms => <span key={ms} className="sequence-ruler-tick" style={{ left: ms * pxPerMs }} aria-hidden="true">
            <span className={contentWidth - ms * pxPerMs < 54 ? "end" : undefined}>{(ms / 1000).toFixed(2)}s</span>
          </span>)}
          <div className="sequence-ruler-minor" aria-hidden="true" style={{ backgroundSize: (labelStep * pxPerMs / 4) + "px 100%" }}/>
        </div>
        <div className="sequence-track-header">镜头</div>
        <div className="sequence-shot-lane" aria-label="镜头顺序">
          {sequence.slots.map((slot, i) => {
            const asset = assets.get(slot.assetId ?? slot.referenceAssetId ?? "");
            const label = sequenceSlotName(slot, assets);
            const take = slot.takes.find(t => t.id === slot.activeTakeId);
            const live = trim?.slotId === slot.id ? trim : null;
            const duration = live && slot.clip ? (live.outMs - live.inMs) / slot.clip.speed : slot.effectiveMs;
            const start = live && slot.clip ? slot.startMs + (live.inMs - slot.clip.inMs) / slot.clip.speed : slot.startMs;
            const width = duration * pxPerMs;
            const selected = selection?.kind === "slot" && selection.id === slot.id;
            const thumb = asset?.thumb_path ? sequenceMediaUrl(asset.thumb_path, String(asset.file_mtime ?? "")) : null;
            const stack = slot.slotKind === "clip" ? props.stackByNodeId?.get(slot.primaryNodeId) : undefined;
            const stackCount = stack && `${stack.currentIndex + 1}/${stack.members.length}`;
            const pickerActive = props.stackPickerSlotId === slot.id;
            return <div key={slot.id} data-slot-id={slot.id} data-state={slot.state} data-playing={props.playingSlotId === slot.id}
              className={"sequence-dock-clip" + (selected ? " selected" : "") + (width < 44 ? " is-narrow" : "")}
              style={{ left: start * pxPerMs, width, backgroundImage: thumb ? 'url("' + thumb + '")' : undefined }}
              role="button" tabIndex={0} aria-label={label} aria-pressed={selected}
              onClick={e => { if (!e.detail) props.onSelectSlot(slot, 0); }}
              onKeyDown={e => {
                if (e.target === e.currentTarget && e.key === "Enter") { e.preventDefault(); e.stopPropagation(); props.onSelectSlot(slot, 0); }
              }}
              onPointerDown={e => {
                if (e.button !== 0 || disabled || rangeDrag.current || moveDrag.current) return;
                moveDrag.current = { slotId: slot.id, pointer: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
                e.currentTarget.setPointerCapture(e.pointerId);
              }}
              onPointerMove={moveTarget}
              onPointerUp={e => moveEnd(e, slot)}
              onPointerCancel={e => moveEnd(e, slot, true)}
              onLostPointerCapture={e => moveEnd(e, slot, true)}>
              <span className="sequence-clip-label">#{String(i + 1).padStart(2, "0")} · {label}</span>
              {(stack || slot.takes.length >= 2) && <div className="sequence-clip-badges">
                {slot.takes.length >= 2 && <small className="sequence-takes" title={slot.takes.length + " 个版本"}>⧉{slot.takes.length}</small>}
                {stack && <button type="button" className="sequence-stack-badge" data-sequence-stack-trigger=""
                  aria-label={`切换组图素材（第 ${stackCount} 项）`} aria-expanded={pickerActive} disabled={disabled}
                  onPointerDown={e => e.stopPropagation()} onClick={e => {
                    e.stopPropagation();
                    props.onSelectSlot(slot, 0);
                    props.onOpenStackPicker(pickerActive ? null : slot.id);
                  }}>{stackCount}</button>}
              </div>}
              {slot.clip && slot.assetId && take && <SequenceClipWaveform assetId={slot.assetId} version={take.sourceVersion}
                inMs={live?.inMs ?? slot.clip.inMs} outMs={live?.outMs ?? slot.clip.outMs} viewport={viewport} leftPx={start * pxPerMs}/>}
              {slot.state === "ready" && slot.clip && (["in", "out"] as const).map(side => <button key={side} type="button"
                className={"sequence-trim " + side} aria-label={side === "in" ? "调整入点" : "调整出点"}
                title={side === "in" ? "调整入点" : "调整出点"} tabIndex={-1} disabled={disabled || !ready}
                onClick={e => e.stopPropagation()}
                onPointerDown={e => {
                  e.stopPropagation();
                  if (e.button !== 0 || !slot.clip || rangeDrag.current) return;
                  e.preventDefault();
                  props.onPause();
                  rangeDrag.current = { slot, pointer: e.pointerId, side, x: e.clientX, scroll: viewport.current?.scrollLeft ?? 0,
                    scale: pxPerMs, max: Math.max(slot.clip.outMs, Math.round((asset?.duration ?? 0) * 1000)) };
                  e.currentTarget.setPointerCapture(e.pointerId);
                }}
                onPointerMove={trimMove} onPointerUp={trimEnd}
                onPointerCancel={e => trimEnd(e, true)} onLostPointerCapture={e => trimEnd(e, true)}/>)}
            </div>;
          })}
          {sequence.slots.map((slot, i) => {
            const next = sequence.slots[i + 1];
            if (!next || slot.transition.type !== "dissolve") return null;
            const overlap = slot.startMs + slot.effectiveMs - next.startMs;
            return overlap > 0 && <i key={slot.id} className="sequence-dissolve" role="img" aria-label="叠化"
              style={{ left: next.startMs * pxPerMs, width: overlap * pxPerMs }}/>;
          })}
          {insertion !== null && <i className="sequence-shot-insertion" aria-hidden="true" style={{ left: insertion * pxPerMs }}/>}
        </div>
        <div className="sequence-track-header">旁白</div>
        <SequenceVoiceTrack sequence={sequence} assets={assets} pxPerMs={pxPerMs} viewport={viewport} position={position} selectedId={voiceId}
          disabled={disabled} onSelect={props.onSelectVoice} onEdit={props.onEdit} onSource={props.onVoiceSource}
          onSnap={ms => {
            if (!snap.current) return;
            snap.current.hidden = ms === null;
            if (ms !== null) snap.current.style.left = ms * pxPerMs + "px";
          }}/>
        <div className="sequence-track-header">配乐</div>
        <div ref={musicLane} className="sequence-music-lane" aria-label="配乐轨" data-sequence-music-drop="" data-px-per-ms={pxPerMs}>
          {music ? <button type="button" className="sequence-music-clip" data-bgm-end-ms={musicEnd} data-loop={music.loop}
            title={musicAsset?.name ?? "项目音频"} aria-pressed={selection?.kind === "music" && selection.id === music.assetId}
            style={{ width: musicEnd ? musicEnd * pxPerMs : undefined, "--music-cycle": music.loop && cycle ? Math.max(1, cycle * pxPerMs) + "px" : undefined } as CSSProperties}
            onClick={() => props.onSelectMusic(music.assetId)}><span>{musicAsset?.name ?? "项目音频"}</span></button>
            : <button type="button" className="sequence-music-empty sequence-lane-hint" data-sequence-music-picker-trigger=""
              disabled={disabled} aria-label="添加配乐" aria-expanded={props.pickerOpen} onClick={props.onTogglePicker}>
              <span>拖入音频，或点击添加配乐</span><span>松开以添加</span>
            </button>}
        </div>
        <div className="sequence-playhead-layer" aria-hidden="true">
          <div ref={head} className="sequence-playhead"><i/></div>
          <div ref={snap} className="sequence-snap" hidden/>
        </div>
      </div>
      <SequenceVoiceOverflow clips={sequence.voiceClips ?? []} durationMs={duration} selectedId={voiceId}
        onSelect={props.onSelectVoice} onSource={props.onVoiceSource}/>
    </div>
    {pickerSlot && pickerStack && <SequenceStackPicker key={pickerSlot.id} viewport={viewport}
      anchorLeft={pickerSlot.startMs * pxPerMs} stack={pickerStack} slots={sequence.slots} slotId={pickerSlot.id}
      disabled={disabled} onClose={() => props.onOpenStackPicker(null)}
      onChoose={nodeId => props.onReplaceSlotNode(pickerSlot.id, nodeId)}/>}
    {props.pickerOpen && <SequenceBgmControls projectId={sequence.projectId} bgm={music} viewport={viewport} anchor={musicLane} disabled={disabled}
      onClose={props.onClosePicker} onPicked={id => { props.onSelectMusic(id); props.onClosePicker(); }}
      onEdit={props.onEdit} onError={props.onError}/>}
  </div>;
}
