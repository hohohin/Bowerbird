import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Download, Maximize2, Minimize2, Pause, Play, Scissors, X } from "lucide-react";
import { api } from "../lib/api";
import type { Asset } from "../lib/types";
import { adjacentSequenceStackMember, sequenceStackMemberStatus, type CanvasVideoSequenceSnapshot, type SequenceEditOp, type SequenceSlot, type SequenceStackInfo, type SequenceVoiceClip } from "../lib/canvasVideoSequence";
import { SequencePlaybackEngine, type PlaybackPlan, type PlaybackState } from "../lib/sequencePlaybackEngine";
import { buildExportResolutionOptions, EXPORT_RATIOS, resolveFirstSlotResolution } from "../lib/sequenceExportResolution";
import { readSequencePlan, sequenceMediaUrl } from "../lib/sequenceSlotMedia";
import { ConfirmDialog } from "./ConfirmDialog";
import { isEditableKeyTarget } from "../lib/isEditableKeyTarget";
import { mediaToolsReadyForAction } from "../lib/mediaTools";
import { SequenceTimeline, type TimelineControls, type TimelineZoom } from "./SequenceTimeline";
import { SequenceInspector, sequenceSlotName, type SequenceEdit, type SequenceSelection } from "./SequenceInspector";
import { useSequenceStageInset } from "./SequenceDockLauncher";
import "./SequenceEditorDock.css";

type Export = NonNullable<CanvasVideoSequenceSnapshot["latestExport"]>;
type EventJob = {
  jobId: string; projectId: string; sequenceId: string; status: Export["status"]; progress: number;
  assetId: string | null; nodeId: string | null; errorCode: string | null; errorMessage: string | null;
};
interface Props {
  sequence: CanvasVideoSequenceSnapshot;
  stackByNodeId?: ReadonlyMap<string, SequenceStackInfo>;
  choices: { id: string; title: string }[];
  onChoose: (id: string) => void;
  onClose: () => void;
  playRequest?: number;
  selectionRequest: number;
  onSlotProgress?: (id: string | null, fraction: number) => void;
  selectedSlotId: string | null;
  onSelect: (id: string, focus: boolean) => void;
  onPlayback: (id: string | null, playing: boolean) => void;
  follow: boolean;
  onFollow: (enabled: boolean) => void;
  onEdit: (op: SequenceEditOp) => Promise<CanvasVideoSequenceSnapshot | null>;
  onVoiceSource: (clip: SequenceVoiceClip) => void;
  onGenerate?: (id: string) => void;
  onError: (error: unknown) => void;
}

const heightKey = "bowerbird.sequenceDock.height";
const minHeight = 180;
const motionMs = 220;
const initial: PlaybackState = { playheadMs: 0, activeSlotId: null, isPlaying: false, buffering: false, error: null };
const busy = (job: Export | null) => job?.status === "queued" || job?.status === "running";
const dockMessage = (message: string | null) => message?.replace(/背景音乐|\bBGM\b/gi, "配乐");
const jobView = (e: EventJob): Export => ({
  id: e.jobId, status: e.status, progress: e.progress, outputAssetId: e.assetId,
  outputNodeId: e.nodeId, errorCode: e.errorCode, errorMessage: e.errorMessage,
});

function timecode(value: number) {
  const centiseconds = Math.round(Math.max(0, value) / 10);
  const minutes = Math.floor(centiseconds / 6000);
  return String(minutes).padStart(2, "0") + ":" + ((centiseconds % 6000) / 100).toFixed(2).padStart(5, "0");
}

function savedHeight() {
  try { return Number(localStorage.getItem(heightKey)) || 280; }
  catch { return 280; }
}

function SequenceMonitor({ canvas, expanded }: { canvas: RefObject<HTMLCanvasElement>; expanded: boolean }) {
  const monitor = useRef<HTMLDialogElement>(null), cinemaButton = useRef<HTMLButtonElement>(null);
  const [cinema, setCinema] = useState(false);
  function toggleCinema() {
    const dialog = monitor.current;
    if (!dialog) return;
    dialog.close();
    if (cinema) {
      dialog.show();
      cinemaButton.current?.focus({ preventScroll: true });
    } else {
      dialog.showModal();
      canvas.current?.focus({ preventScroll: true });
    }
    setCinema(!cinema);
  }
  return <dialog ref={monitor} open className="sequence-dock-review" role={cinema ? "dialog" : "region"} aria-modal={cinema || undefined}
    aria-label="审片监视器" data-cinema={cinema} onCancel={e => { if (cinema) { e.preventDefault(); toggleCinema(); } }}>
    <canvas ref={canvas} tabIndex={expanded ? 0 : -1} className="sequence-dock-monitor" aria-label="当前镜头画面"/>
    <button type="button" ref={cinemaButton} className="sequence-cinema-toggle" onClick={toggleCinema}
      aria-label={cinema ? "退出影院预览" : "影院放大预览"} title={cinema ? "退出影院预览 (Esc)" : "影院放大预览"}>
      {cinema ? <Minimize2 size={14}/> : <Maximize2 size={14}/>}
    </button>
  </dialog>;
}

export default function SequenceEditorDock(props: Props) {
  const { sequence, selectedSlotId } = props;
  const latest = useRef(props);
  latest.current = props;
  const live = useRef(true);
  const dock = useRef<HTMLElement>(null), transport = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null), engine = useRef<SequencePlaybackEngine | null>(null);
  const time = useRef<HTMLSpanElement>(null), progress = useRef<HTMLDivElement>(null), timeline = useRef<TimelineControls>(null);
  const zoomMemory = useRef<TimelineZoom>({ manual: null, scrollLeft: 0 });
  const plan = useRef<PlaybackPlan | null>(null);
  const [clock, setClock] = useState(initial), [expanded, setExpanded] = useState(true), [closing, setClosing] = useState(false);
  const clockState = useRef(initial);
  const [rate, setRate] = useState(1);
  const position = useRef(0), resumeOnExpand = useRef(false);
  const [assets, setAssets] = useState(new Map<string, Asset>()), [ready, setReady] = useState(false);
  const [musicDurationMs, setMusicDuration] = useState<number | null>(null);
  const voiceMedia = JSON.stringify(sequence.voiceClips?.map(c => [c.id, c.state, c.assetId, c.sourceVersion, c.inMs, c.outMs]) ?? []);
  const [job, setJob] = useState<Export | null>(sequence.latestExport), [starting, setStarting] = useState(false);
  const [ratioId, setRatioId] = useState<string>("source");
  const [resolutionId, setResolutionId] = useState<string>("source");
  const [confirmSample, setConfirmSample] = useState(false), [saving, setSaving] = useState(false);
  const [item, setSelection] = useState<SequenceSelection | null>(selectedSlotId ? { kind: "slot", id: selectedSlotId } : null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [stackPickerSlotId, setStackPickerSlotId] = useState<string | null>(null);
  const [stackClones, setStackClones] = useState<ReadonlyMap<string, string>>(() => new Map());
  const pendingStackChange = useRef<{ slotId: string; previousNodeId: string; nodeId: string; assetId: string | null } | null>(null);
  const pendingChange = pendingStackChange.current;
  const pendingSlot = pendingChange && sequence.slots.find(slot => slot.id === pendingChange.slotId);
  const pendingCloneId = pendingChange && pendingSlot && pendingSlot.primaryNodeId !== pendingChange.previousNodeId
    && pendingSlot.assetId === pendingChange.assetId ? pendingSlot.primaryNodeId : null;
  const pendingMemberId = pendingChange?.nodeId;
  const stackByNodeId = useMemo(() => {
    if (!stackClones.size && !pendingCloneId) return props.stackByNodeId;
    const stacks = new Map(props.stackByNodeId);
    for (const [cloneId, memberId] of stackClones) {
      const stack = stacks.get(memberId);
      if (stack) stacks.set(cloneId, stack);
    }
    const pendingStack = pendingMemberId && stacks.get(pendingMemberId);
    if (pendingCloneId && pendingStack) stacks.set(pendingCloneId, pendingStack);
    return stacks;
  }, [props.stackByNodeId, stackClones, pendingCloneId, pendingMemberId]);
  const selection: SequenceSelection | null = item && (
    item.kind === "slot" ? sequence.slots.some(slot => slot.id === item.id)
      : item.kind === "voice" ? sequence.voiceClips?.some(clip => clip.id === item.id)
      : sequence.bgm?.assetId === item.id
  ) ? item : null;
  const selectedSlot = selection?.kind === "slot" ? sequence.slots.find(slot => slot.id === selection.id) : undefined;
  const selectedStack = selectedSlot?.slotKind === "clip" ? stackByNodeId?.get(selectedSlot.primaryNodeId) : undefined;
  const openStackSlotId = selection?.id === stackPickerSlotId && selectedStack ? stackPickerSlotId : null;
  useEffect(() => {
    if (stackPickerSlotId && stackPickerSlotId !== selection?.id) setStackPickerSlotId(null);
  }, [selection?.id, stackPickerSlotId]);
  const lastRequest = useRef(0), localSelection = useRef<string | null>(null);
  const closeTimer = useRef(0);
  const writing = useRef<Promise<unknown>>(Promise.resolve());
  const writeCount = useRef(0), written = useRef<CanvasVideoSequenceSnapshot | null>(null);
  const desiredHeight = useRef(savedHeight());
  const resize = useRef<{ pointer: number; y: number; height: number } | null>(null);
  const exportBusy = busy(job), unavailable = sequence.slots.some(s => s.state === "unavailable");
  const defaultResolution = resolveFirstSlotResolution(sequence.slots, assets, plan.current?.preset);
  const resolutionOptions = buildExportResolutionOptions(defaultResolution, ratioId);
  const selectedResolution = resolutionOptions.find(option => option.id === resolutionId) ?? resolutionOptions[0];
  const previewPreset = useRef({ width: selectedResolution.width, height: selectedResolution.height });
  previewPreset.current = { width: selectedResolution.width, height: selectedResolution.height };
  const pending = sequence.slots.filter(s => s.state === "pending").length;
  const runningSlot = sequence.slots.find(s => s.id === clock.activeSlotId)
    ?? sequence.slots.find(s => s.id === selectedSlotId) ?? sequence.slots[0];
  const previewTitle = runningSlot ? sequenceSlotName(runningSlot, assets) : "空播放线";

  useSequenceStageInset(dock);

  useLayoutEffect(() => {
    const root = dock.current, stage = root?.parentElement, bar = transport.current;
    if (!root || !stage || !bar) return;
    const layout = () => {
      root.style.setProperty("--sequence-height", clampHeight(desiredHeight.current) + "px");
      root.style.setProperty("--sequence-collapsed-height", bar.offsetHeight + 15 + "px");
    };
    const observer = new ResizeObserver(layout);
    observer.observe(stage);
    observer.observe(bar);
    layout();
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    live.current = true;
    return () => { live.current = false; window.clearTimeout(closeTimer.current); };
  }, []);

  function paintClock(ms: number, playing: boolean) {
    const label = timecode(ms);
    if (time.current && time.current.textContent !== label) time.current.textContent = label;
    if (progress.current) progress.current.style.transform = "scaleX(" + (latest.current.sequence.durationMs ? ms / latest.current.sequence.durationMs : 0) + ")";
    timeline.current?.playhead(ms, playing);
    syncSplit.current();
  }
  useLayoutEffect(() => paintClock(position.current, false), [expanded, sequence.durationMs]);
  useLayoutEffect(() => { if (dock.current) dock.current.inert = closing; }, [closing]);

  useEffect(() => {
    const target = canvas.current;
    if (!expanded || !target) return;
    let stopped = false, unsubscribe = () => {};
    const measure = () => {
      const { clientWidth, clientHeight } = target;
      if (clientWidth && clientHeight) engine.current?.resize(clientWidth, clientHeight, window.devicePixelRatio || 1);
    };
    const create = () => {
      if (stopped) return;
      unsubscribe();
      engine.current?.dispose();
      const resumeAt = position.current;
      const player = new SequencePlaybackEngine(target, sequenceMediaUrl);
      engine.current = player;
      let previousSlot: string | null = null, previousPlay = false;
      unsubscribe = player.subscribe(state => {
        if (stopped) return;
        position.current = state.playheadMs;
        paintClock(state.playheadMs, state.isPlaying);
        const last = clockState.current;
        if (last.activeSlotId !== state.activeSlotId || last.isPlaying !== state.isPlaying
          || last.buffering !== state.buffering || last.error !== state.error) {
          clockState.current = state;
          setClock(state);
        }
        if (state.isPlaying && state.activeSlotId && latest.current.onSlotProgress) {
          const slot = latest.current.sequence.slots.find(s => s.id === state.activeSlotId);
          if (slot) latest.current.onSlotProgress(slot.id, Math.max(0, Math.min(1, (state.playheadMs - slot.startMs) / slot.effectiveMs)));
        } else if (previousPlay) latest.current.onSlotProgress?.(null, 0);
        if (previousSlot !== state.activeSlotId || previousPlay !== state.isPlaying) {
          previousSlot = state.activeSlotId;
          previousPlay = state.isPlaying;
          latest.current.onPlayback(state.activeSlotId, state.isPlaying);
        }
      });
      measure();
      if (plan.current) {
        player.load({ ...plan.current, preset: previewPreset.current });
        player.seek(resumeAt);
      }
      if (resumeOnExpand.current && plan.current) {
        resumeOnExpand.current = false;
        player.setPlaybackRate(rate);
        void player.play();
      }
    };
    create();
    const observer = new ResizeObserver(measure);
    observer.observe(target);
    window.addEventListener("resize", measure);
    const visibility = () => { if (!document.hidden && engine.current?.isDisposed) create(); };
    document.addEventListener("visibilitychange", visibility);
    return () => {
      stopped = true;
      unsubscribe();
      engine.current?.dispose();
      engine.current = null;
      observer.disconnect();
      window.removeEventListener("resize", measure);
      document.removeEventListener("visibilitychange", visibility);
      latest.current.onPlayback(null, false);
      latest.current.onSlotProgress?.(null, 0);
    };
  }, [expanded]);

  useEffect(() => {
    const liveUpdate = plan.current?.revision === sequence.revision;
    const resumeAt = position.current, playing = !!engine.current?.isPlaying;
    let current = true;
    setReady(false);
    engine.current?.pause();
    if (!sequence.slots.length) { plan.current = null; setAssets(new Map()); setMusicDuration(null); return; }
    const ids = new Set(sequence.slots.flatMap(s => [s.assetId, s.referenceAssetId, ...s.takes.map(t => t.assetId)].filter((id): id is string => !!id)));
    if (sequence.bgm) ids.add(sequence.bgm.assetId);
    for (const clip of sequence.voiceClips ?? []) if (clip.assetId) ids.add(clip.assetId);
    void api.getAssetsByIds([...ids]).then(rows => {
      if (current) setAssets(new Map(rows.map(a => [a.id, a])));
    }).catch(e => { if (current) latest.current.onError(e); });
    void readSequencePlan(sequence.projectId, sequence.id).then(value => {
      if (!current || value.revision !== sequence.revision) return;
      plan.current = value;
      if (engine.current && !engine.current.isDisposed) engine.current.load({ ...value, preset: previewPreset.current });
      setMusicDuration(value.bgm?.durationMs ?? null);
      setReady(true);
      const selected = value.segments.find(s => s.slotId === latest.current.selectedSlotId);
      if (liveUpdate) {
        engine.current?.seek(resumeAt);
        if (playing) void engine.current?.play();
      } else if (selected) engine.current?.seek(selected.startMs);
    }).catch(e => { if (current) latest.current.onError(e); });
    return () => { current = false; };
  }, [sequence.projectId, sequence.id, sequence.revision, voiceMedia]);

  useEffect(() => {
    if (expanded && ready) engine.current?.setPreset(selectedResolution.width, selectedResolution.height);
  }, [selectedResolution.width, selectedResolution.height, ready, expanded]);

  useLayoutEffect(() => {
    setSelection(selectedSlotId ? { kind: "slot", id: selectedSlotId } : null);
    if (localSelection.current === selectedSlotId) { localSelection.current = null; return; }
    const part = plan.current?.segments.find(s => s.slotId === selectedSlotId);
    if (part && !engine.current?.isPlaying) engine.current?.seek(part.startMs);
  }, [selectedSlotId, props.selectionRequest]);

  useEffect(() => {
    const request = props.playRequest;
    if (!ready || !request || request === lastRequest.current || plan.current?.revision !== sequence.revision) return;
    if (!expanded) { setExpanded(true); return; }
    if (!engine.current || engine.current.isDisposed) return;
    lastRequest.current = request;
    const part = plan.current.segments.find(s => s.slotId === selectedSlotId);
    engine.current.seek(part?.startMs ?? 0);
    void engine.current.play();
  }, [ready, expanded, sequence.revision, props.playRequest, selectedSlotId]);

  useEffect(() => { if (sequence.latestExport) setJob(sequence.latestExport); }, [sequence.latestExport?.id, sequence.latestExport?.status]);
  useEffect(() => {
    let current = true;
    const unlisten = listen<EventJob>("canvas-sequence://export-progress", ({ payload }) => {
      if (current && payload.projectId === sequence.projectId && payload.sequenceId === sequence.id)
        setJob(existing => existing && existing.id !== payload.jobId ? existing : jobView(payload));
    }).catch(e => { if (current) latest.current.onError(e); return () => {}; });
    return () => { current = false; void unlisten.then(remove => remove()); };
  }, [sequence.projectId, sequence.id]);
  useEffect(() => {
    if (!job?.id || !exportBusy) return;
    let current = true, busyPoll = false;
    const read = async () => {
      if (busyPoll) return;
      busyPoll = true;
      try {
        const value = await invoke<EventJob>("canvas_sequence_export_status", { projectId: sequence.projectId, jobId: job.id });
        if (current) setJob(jobView(value));
      } catch (e) { if (current) latest.current.onError(e); }
      finally { busyPoll = false; }
    };
    void read();
    const timer = window.setInterval(() => void read(), 1000);
    return () => { current = false; clearInterval(timer); };
  }, [sequence.projectId, job?.id, exportBusy]);

  function edit(action: SequenceEdit) {
    engine.current?.pause();
    writeCount.current++;
    setSaving(true);
    const task = writing.current.then(async () => {
      if (!live.current) return null;
      try {
        const current = latest.current.sequence;
        const newer = written.current && written.current.revision > current.revision ? written.current : current;
        const op = typeof action === "function" ? action(newer) : action;
        if (!op) return null;
        const result = await latest.current.onEdit(op);
        if (!live.current) return null;
        written.current = result;
        return result;
      } catch (e) { if (live.current) latest.current.onError(e); return null; }
    }).finally(() => {
      if (--writeCount.current === 0 && live.current) setSaving(false);
    });
    writing.current = task;
    return task;
  }

  function seek(ms: number) {
    engine.current?.pause();
    engine.current?.seek(ms);
  }
  function select(slot: SequenceSlot, offset: number) {
    localSelection.current = slot.id;
    setSelection({ kind: "slot", id: slot.id });
    props.onSelect(slot.id, true);
    seek(slot.startMs + offset);
  }
  function openStackPicker(slotId: string | null) {
    if (slotId) setPickerOpen(false);
    setStackPickerSlotId(slotId);
  }
  function toggleMusicPicker() {
    setStackPickerSlotId(null);
    setPickerOpen(open => !open);
  }
  function replaceSlotNode(slotId: string, nodeId: string) {
    void edit(current => {
      const slot = current.slots.find(s => s.id === slotId);
      const stack = slot?.slotKind === "clip" ? stackByNodeId?.get(slot.primaryNodeId) : undefined;
      const member = stack?.members.find(item => item.nodeId === nodeId);
      if (!slot || !member || member.index === stack?.currentIndex || sequenceStackMemberStatus(member, current.slots, slotId)) return null;
      pendingStackChange.current = { slotId, previousNodeId: slot.primaryNodeId, nodeId, assetId: member.assetId };
      return { type: "replace_slot_node", slotId, nodeId };
    }).then(result => {
      pendingStackChange.current = null;
      const actual = result?.slots.find(slot => slot.id === slotId)?.primaryNodeId;
      if (actual && actual !== nodeId) {
        // Another playline owns the original node. Retain the member's identity for the isolated clone.
        setStackClones(clones => new Map(clones).set(actual, nodeId));
      }
    });
  }
  function alternate(delta: number) {
    if (!selectedSlot || saving) return;
    if (selectedSlot.takes.length >= 2) {
      const index = selectedSlot.takes.findIndex(t => t.id === selectedSlot.activeTakeId);
      const take = selectedSlot.takes[(index + delta + selectedSlot.takes.length) % selectedSlot.takes.length];
      void edit({ type: "switch_active_take", slotId: selectedSlot.id, takeId: take.id });
    } else if (selectedStack) {
      const member = adjacentSequenceStackMember(selectedStack, sequence.slots, selectedSlot.id, delta);
      if (member) replaceSlotNode(selectedSlot.id, member.nodeId);
    }
  }
  function canSplit(slot: SequenceSlot | undefined) {
    if (!slot?.clip || saving || !ready || !expanded) return false;
    const source = slot.clip.inMs + Math.round((position.current - slot.startMs) * slot.clip.speed);
    const minimum = Math.max(200, Math.ceil(200 * slot.clip.speed));
    return source - slot.clip.inMs >= minimum && slot.clip.outMs - source >= minimum;
  }
  const splitButton = useRef<HTMLButtonElement>(null);
  const syncSplit = useRef<() => void>(() => {});
  syncSplit.current = () => {
    if (splitButton.current) {
      const slot = latest.current.sequence.slots.find(s => s.id === clockState.current.activeSlotId) ?? runningSlot;
      const disabled = !canSplit(slot);
      if (splitButton.current.disabled !== disabled) splitButton.current.disabled = disabled;
    }
  };

  function split() {
    if (runningSlot && canSplit(runningSlot)) void edit({
      type: "split_slot", slotId: runningSlot.id, atTimelineOffsetMs: Math.round(position.current - runningSlot.startMs),
    });
  }
  function markRange(side: "in" | "out") {
    if (selection?.kind !== "slot" || saving) return;
    const slot = sequence.slots.find(s => s.id === selection.id);
    const clip = slot?.clip, take = slot?.takes.find(t => t.id === slot.activeTakeId);
    if (!slot || !clip || !take) return;
    const offset = position.current - slot.startMs;
    if (offset < 0 || offset > slot.effectiveMs) return;
    const point = Math.min(clip.outMs, clip.inMs + Math.round(offset * clip.speed));
    const inMs = side === "in" ? point : clip.inMs, outMs = side === "out" ? point : clip.outMs;
    if (outMs - inMs < Math.max(200, Math.ceil(200 * clip.speed)) || (inMs === clip.inMs && outMs === clip.outMs)) return;
    void edit({ type: "update_clip_range", nodeId: take.nodeId, inMs, outMs });
  }

  async function startExport(sample: boolean, retry = false) {
    setConfirmSample(false);
    setStarting(true);
    try {
      if (retry ? !job : !ready || plan.current?.revision !== sequence.revision) return;
      if (!await mediaToolsReadyForAction("成片导出") || !live.current) return;
      const requestId = crypto.randomUUID();
      const id = retry && job ? await invoke<string>("canvas_sequence_export_retry", { projectId: sequence.projectId, jobId: job.id, requestId })
        : await invoke<string>("canvas_sequence_export_start", { projectId: sequence.projectId, sequenceId: sequence.id, requestId,
          preset: { width: selectedResolution.width, height: selectedResolution.height,
            fps: sequence.fpsNum / sequence.fpsDen, crf: 22, includePlaceholderFallback: sample } });
      if (!live.current) return;
      const state = await invoke<EventJob>("canvas_sequence_export_status", { projectId: sequence.projectId, jobId: id });
      if (live.current) setJob(jobView(state));
    } catch (e) { if (live.current) props.onError(e); }
    finally { if (live.current) setStarting(false); }
  }
  function cancelExport() {
    if (!job) return;
    void invoke<EventJob>("canvas_sequence_export_cancel", { projectId: sequence.projectId, jobId: job.id })
      .then(value => { if (live.current) setJob(jobView(value)); }).catch(props.onError);
  }

  function playAt(speed: number) {
    if (!ready || closing) return;
    setRate(speed);
    if (!expanded) { resumeOnExpand.current = true; setExpanded(true); return; }
    engine.current?.setPlaybackRate(speed);
    void engine.current?.play();
  }

  function togglePlay() { if (engine.current?.isPlaying) engine.current.pause(); else playAt(1); }

  function toggleExpanded() {
    if (expanded) {
      engine.current?.pause();
      setRate(1);
      setPickerOpen(false);
      setStackPickerSlotId(null);
    }
    setExpanded(!expanded);
  }

  function close() {
    if (closing) return;
    engine.current?.pause();
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) { props.onClose(); return; }
    setClosing(true);
    setPickerOpen(false);
    setStackPickerSlotId(null);
    closeTimer.current = window.setTimeout(finishClose, motionMs + 40);
  }
  function finishClose() {
    window.clearTimeout(closeTimer.current);
    latest.current.onClose();
  }

  function clampHeight(height: number) {
    const stage = dock.current?.parentElement;
    const maxHeight = stage ? Math.max(minHeight, stage.clientHeight * .7) : height;
    return Math.max(minHeight, Math.min(maxHeight, height));
  }

  function resizeMove(e: PointerEvent<HTMLDivElement>) {
    const held = resize.current, root = dock.current;
    if (held?.pointer !== e.pointerId || !root) return;
    desiredHeight.current = clampHeight(held.height + held.y - e.clientY);
    root.style.setProperty("--sequence-height", desiredHeight.current + "px");
  }
  function resizeEnd(e: PointerEvent<HTMLDivElement>) {
    if (resize.current?.pointer !== e.pointerId) return;
    resize.current = null;
    delete dock.current?.dataset.resizing;
    try { localStorage.setItem(heightKey, String(desiredHeight.current)); } catch { /* Storage may be disabled. */ }
  }

  function shortcut(e: KeyboardEvent<HTMLElement>) {
    if (closing || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || isEditableKeyTarget(e.nativeEvent)) return;
    if (e.target instanceof Element && e.target.closest("button,summary,a") && (e.key === " " || e.key === "Enter")) return;
    const key = e.key.toLowerCase();
    if (e.shiftKey && !["arrowleft", "arrowright"].includes(key)) return;
    if (![" ", "j", "k", "l", "arrowleft", "arrowright", "arrowup", "arrowdown", "s", "backspace", "delete", "[", "]", "=", "-", "\\"].includes(key)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat && !["arrowleft", "arrowright"].includes(key)) return;
    if (key === "=" || key === "-" || key === "\\") {
      timeline.current?.zoom(key === "=" ? "in" : key === "-" ? "out" : "fit");
    } else if (key === " ") togglePlay();
    else if (key === "k") engine.current?.pause();
    else if (key === "j" || key === "l") playAt(key === "j" ? .5 : 2);
    else if ((key === "delete" || key === "backspace") && expanded && selection && !saving) {
      if (selection.kind === "slot") void edit({ type: "remove_slot", slotId: selection.id });
      else if (selection.kind === "voice") void edit({ type: "remove_voice_clip", voiceClipId: selection.id });
      else void edit({ type: "clear_bgm" });
    } else if (!expanded || !ready) return;
    else if (key === "arrowleft" || key === "arrowright") seek(position.current + (key === "arrowleft" ? -1 : 1) * (e.shiftKey ? 200 : 40));
    else if (key === "arrowup" || key === "arrowdown") alternate(key === "arrowup" ? -1 : 1);
    else if (key === "s") split();
    else if (key === "[" || key === "]") markRange(key === "[" ? "in" : "out");
  }

  return <section ref={dock} className="sequence-editor-dock" data-canvas-sequence-dock="" data-expanded={expanded} data-closing={closing}
    tabIndex={0} aria-label="播放器坞"
    onAnimationEnd={e => { if (closing && e.target === e.currentTarget && e.animationName === "sequence-dock-out") finishClose(); }}
    onPointerDown={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()} onKeyDown={shortcut}>
    {expanded && <div className="sequence-dock-resize" title="拖动调整播放器高度" aria-hidden="true"
      onPointerDown={e => {
        const root = dock.current;
        if (e.button !== 0 || !root) return;
        e.preventDefault();
        root.dataset.resizing = "";
        resize.current = { pointer: e.pointerId, y: e.clientY, height: root.getBoundingClientRect().height };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={resizeMove} onPointerUp={resizeEnd} onPointerCancel={resizeEnd} onLostPointerCapture={resizeEnd}/>}
    <div className="sequence-dock-layout">
      <SequenceMonitor canvas={canvas} expanded={expanded}/>
      <div className="sequence-dock-main">
        <div className="sequence-dock-transport" ref={transport}>
          <button type="button" className="sequence-dock-play" aria-label={clock.isPlaying ? "暂停序列" : "播放序列"} disabled={!ready}
            onClick={togglePlay}>{clock.isPlaying ? <Pause size={14}/> : <Play size={14}/>}</button>
          {clock.isPlaying && rate !== 1 && <small>{rate}×</small>}
          <time><span ref={time}>{timecode(position.current)}</span> <small>/ {timecode(sequence.durationMs)}</small></time>
          <select value={sequence.id} aria-label="选择播放线" onChange={e => props.onChoose(e.target.value)}>
            {props.choices.map(choice => <option key={choice.id} value={choice.id}>{choice.title}</option>)}
          </select>
          <strong className="sequence-current-slot" title={previewTitle}>{previewTitle}</strong>
          <button type="button" ref={splitButton} disabled={!canSplit(runningSlot)} title="在播放头处分割 (S)" onClick={split}><Scissors size={12}/>分割</button>
          <span className="sequence-dock-spacer"/>
          <button type="button" aria-pressed={props.follow} onClick={() => props.onFollow(!props.follow)}>镜头跟随</button>
          <div className="sequence-export-controls">
            <select className="sequence-export-ratio" aria-label="导出比例" value={ratioId}
              disabled={starting || exportBusy || !ready} onChange={e => setRatioId(e.target.value)}>
              {EXPORT_RATIOS.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
            </select>
            <select className="sequence-export-resolution" aria-label="导出分辨率" value={selectedResolution.id}
              disabled={starting || exportBusy || !ready} onChange={e => setResolutionId(e.target.value)}>
              {resolutionOptions.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
            </select>
            <button type="button" disabled={starting || exportBusy || !ready || unavailable}
              onClick={() => pending ? setConfirmSample(true) : void startExport(false)}><Download size={13}/>导出 MP4</button>
          </div>
          <div className="sequence-dock-window-controls">
            <button type="button" aria-expanded={expanded} aria-label={expanded ? "收起播放条" : "展开播放条"} onClick={toggleExpanded}>
              {expanded ? "收起" : "展开"}
            </button>
            <button type="button" aria-label="关闭播放器" onClick={close}><X size={14}/></button>
          </div>
        </div>
        {expanded ? <>
          <SequenceTimeline controls={timeline} zoomMemory={zoomMemory} sequence={sequence} assets={assets} position={position}
            selection={selection} playingSlotId={clock.isPlaying ? clock.activeSlotId : null} disabled={saving} ready={ready}
            musicDurationMs={plan.current?.bgm?.assetId === sequence.bgm?.assetId ? musicDurationMs : null}
            pickerOpen={pickerOpen} onTogglePicker={toggleMusicPicker} onClosePicker={() => setPickerOpen(false)}
            stackByNodeId={stackByNodeId} stackPickerSlotId={openStackSlotId} onOpenStackPicker={openStackPicker} onReplaceSlotNode={replaceSlotNode}
            onSelectSlot={select} onSelectVoice={id => setSelection({ kind: "voice", id })}
            onSelectMusic={id => setSelection({ kind: "music", id })} onVoiceSource={props.onVoiceSource}
            onSeek={seek} onPause={() => engine.current?.pause()} onTrimPreview={(id, ms) => engine.current?.scrub(id, ms)}
            onEdit={edit} onError={props.onError}/>
          {selection && <SequenceInspector key={selection.kind + ":" + selection.id} sequence={sequence} selection={selection} assets={assets} disabled={saving}
            pickerOpen={pickerOpen} onTogglePicker={toggleMusicPicker} stack={selectedStack} stackPickerOpen={openStackSlotId === selection.id}
            onToggleStackPicker={() => openStackPicker(openStackSlotId ? null : selection.id)} onReplaceSlotNode={replaceSlotNode}
            onEdit={edit} onGenerate={props.onGenerate} onSource={props.onVoiceSource}/>}
          {(clock.buffering || clock.error) && <div className="sequence-dock-job" role="status">{clock.buffering ? "缓冲中" : dockMessage(clock.error)}</div>}
          {job && <div className="sequence-dock-job" role="status">{exportBusy ? <>
            <span>正在导出 {Math.round(job.progress * 100)}%</span><progress value={job.progress} max={1}/><button onClick={cancelExport}>取消导出</button>
          </> : job.status === "succeeded" ? <span>已导出到原项目画板</span> : <>
            <span>{dockMessage(job.errorMessage) || (job.status === "cancelled" ? "导出已取消" : "导出已中断")}</span>
            <button disabled={starting} onClick={() => void startExport(false, true)}>重试原版本</button>
          </>}</div>}
        </> : <div className="sequence-collapsed-progress" aria-hidden="true"><div ref={progress}/></div>}
      </div>
    </div>
    <ConfirmDialog open={confirmSample} title={"仍有 " + pending + " 个未生成镜头"} message="这些镜头将按规划时长使用占位画面。"
      confirmLabel="按占位画面导出样片" cancelLabel="返回编辑" onCancel={() => setConfirmSample(false)} onConfirm={() => void startExport(true)}/>
  </section>;
}
