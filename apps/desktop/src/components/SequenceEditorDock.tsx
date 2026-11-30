import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { ChevronDown, ChevronUp, Crosshair, Download, Maximize2, Minimize2, Pause, Play, Scissors, X } from "lucide-react";
import { api } from "../lib/api";
import type { Asset } from "../lib/types";
import type { CanvasVideoSequenceSnapshot, SequenceEditOp, SequenceVoiceClip } from "../lib/canvasVideoSequence";
import { SequencePlaybackEngine, type PlaybackPlan, type PlaybackState } from "../lib/sequencePlaybackEngine";
import { readSequencePlan, sequenceMediaUrl } from "../lib/sequenceSlotMedia";
import { videoTime } from "../lib/videoFrame";
import { ContextMenu } from "./ContextMenu";
import { ContextMenuItems } from "./ContextMenuItems";
import { ConfirmDialog } from "./ConfirmDialog";
import { isEditableKeyTarget } from "../lib/isEditableKeyTarget";
import { SequenceVoiceTrack } from "./SequenceVoiceTrack";
import { SequenceBgmControls } from "./SequenceBgmControls";
import { SequenceClipWaveform } from "./SequenceClipWaveform";
import "./SequenceEditorDock.css";

type Slot = CanvasVideoSequenceSnapshot["slots"][number];
type Export = NonNullable<CanvasVideoSequenceSnapshot["latestExport"]>;
type EventJob = {jobId:string;projectId:string;sequenceId:string;status:Export["status"];progress:number;
  assetId:string|null;nodeId:string|null;errorCode:string|null;errorMessage:string|null};
interface Props {
  sequence:CanvasVideoSequenceSnapshot; choices:{id:string;title:string}[]; onChoose:(id:string)=>void; onClose:()=>void;
  playRequest?: number;
  onSlotProgress?:(id:string|null,fraction:number)=>void;
  selectedSlotId:string|null; onSelect:(id:string,focus:boolean)=>void; onPlayback:(id:string|null,playing:boolean)=>void;
  follow:boolean; onFollow:(enabled:boolean)=>void; onEdit:(op:SequenceEditOp)=>Promise<CanvasVideoSequenceSnapshot|null>;
  onVoiceSource: (clip: SequenceVoiceClip) => void;
  onGenerate?:(id:string)=>void; onDerive?:(id:string)=>void; onError:(error:unknown)=>void;
}
const initial:PlaybackState={playheadMs:0,activeSlotId:null,isPlaying:false,buffering:false,error:null};
const busy=(job:Export|null)=>job?.status==="queued"||job?.status==="running";
const ms=(value:number)=>videoTime(value/1000);
const jobView=(e:EventJob):Export=>({id:e.jobId,status:e.status,progress:e.progress,outputAssetId:e.assetId,outputNodeId:e.nodeId,errorCode:e.errorCode,errorMessage:e.errorMessage});
const nameFor=(s:Slot,a:Asset|undefined)=>s.clip?.beatLabel||a?.name||s.prompt||(s.slotKind==="bridge"?"AI 桥接":"待生成镜头");

export default function SequenceEditorDock(props:Props) {
  const {sequence,selectedSlotId}=props;
  const identity=sequence.projectId+"\n"+sequence.id;
  const latest=useRef(props);latest.current=props;
  const canvas=useRef<HTMLCanvasElement>(null),engine=useRef<SequencePlaybackEngine|null>(null);
  const plan=useRef<PlaybackPlan|null>(null),ctx=useRef(identity);ctx.current=identity;
  const [clock,setClock]=useState(initial),[expanded,setExpanded]=useState(true);
  const dock = useRef<HTMLElement>(null);
  const monitor = useRef<HTMLDialogElement>(null), cinemaButton = useRef<HTMLButtonElement>(null);
  const [cinema, setCinema] = useState(false), [rate, setRate] = useState(1);
  const position = useRef(0), resumeOnExpand = useRef(false);
  const [assets,setAssets]=useState(new Map<string,Asset>()),[ready,setReady]=useState(false);
  const voiceMedia = JSON.stringify(sequence.voiceClips?.map(c => [c.id,c.state,c.assetId,c.sourceVersion,c.inMs,c.outMs]) ?? []);
  const [job,setJob]=useState<Export|null>(sequence.latestExport??null),[starting,setStarting]=useState(false);
  const [showParameters,setShowParameters]=useState(false);
  const [slotMenu,setSlotMenu]=useState<{id:string;x:number;y:number;trigger:HTMLElement}|null>(null);
  const [confirmSample,setConfirmSample]=useState(false),[saving,setSaving]=useState(false);
  const [range,setRange]=useState<{id:string;start:number;end:number}|null>(null);
  const held=useRef<{id:string;side:"in"|"out";x:number;msPerPx:number;start:number;end:number;max:number;speed:number}|null>(null);
  const blockSelect=useRef(false),dragged=useRef<string|null>(null);
  const lastRequest=useRef(0), localSelection=useRef<string|null>(null);
  const active=sequence.slots.find(s=>s.id===(selectedSlotId??clock.activeSlotId))??sequence.slots[0];
  const runningSlot=sequence.slots.find(s=>s.id===clock.activeSlotId)??active;
  const previewTitle=runningSlot?nameFor(runningSlot,assets.get(runningSlot.assetId??"")):"空播放线";
  const exportBusy=busy(job),unavailable=sequence.slots.some(s=>s.state==="unavailable");
  const pending=sequence.slots.filter(s=>s.state==="pending").length;

  useEffect(() => {
    plan.current = null;
    position.current = 0;
    resumeOnExpand.current = false;
    setClock(initial); setReady(false); setExpanded(true); setRate(1); setCinema(false);
    setStarting(false); setConfirmSample(false); setRange(null); held.current = null; setSaving(false);
    setJob(latest.current.sequence.latestExport ?? null);
  }, [identity]);

  useEffect(() => {
    const root = dock.current;
    const stage = root?.parentElement;
    const composer = stage?.closest(".canvas-board-shell")?.querySelector(".canvas-composer-host");
    if (!root || !stage || !composer) return;
    const update = () => {
      const overlap = Math.max(0, stage.getBoundingClientRect().bottom - composer.getBoundingClientRect().top);
      root.style.setProperty("--sequence-composer-inset", overlap + "px");
    };
    const observer = new ResizeObserver(update);
    observer.observe(stage); observer.observe(composer); update();
    return () => observer.disconnect();
  }, []);

  useEffect(()=>{
    const target = canvas.current;
    if (!expanded || !target) return;
    let stopped=false,unsubscribe=()=>{};
    const resize = () => {
      const rect = target.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) engine.current?.resize(rect.width, rect.height, window.devicePixelRatio || 1);
    };
    const create=()=>{
      if(stopped||!canvas.current)return;
      unsubscribe();engine.current?.dispose();
      const resumeAt = position.current;
      const player=new SequencePlaybackEngine(canvas.current,sequenceMediaUrl);
      engine.current=player;let previousSlot:string|null=null,previousPlay=false;
      unsubscribe=player.subscribe(state=>{
        if(stopped)return;position.current = state.playheadMs; setClock(state);
        if(state.isPlaying&&state.activeSlotId&&latest.current.onSlotProgress){
          const slot=latest.current.sequence.slots.find(s=>s.id===state.activeSlotId);
          if(slot)latest.current.onSlotProgress(slot.id,Math.max(0,Math.min(1,(state.playheadMs-slot.startMs)/slot.effectiveMs)));
        }else if(previousPlay){latest.current.onSlotProgress?.(null,0);}
        if(previousSlot!==state.activeSlotId||previousPlay!==state.isPlaying){
          previousSlot=state.activeSlotId;previousPlay=state.isPlaying;latest.current.onPlayback(state.activeSlotId,state.isPlaying);
        }
      });
      if(plan.current) {
        player.load(plan.current);
        player.seek(resumeAt);
      }
      resize();
      if (resumeOnExpand.current && plan.current) {
        resumeOnExpand.current = false;
        void player.play();
      }
    };
    create();
    const observer = new ResizeObserver(resize);
    observer.observe(target);
    window.addEventListener("resize", resize);
    const visibility=()=>{if(!document.hidden&&engine.current?.isDisposed)create();};
    document.addEventListener("visibilitychange",visibility);
    return ()=>{stopped=true;unsubscribe();engine.current?.dispose();engine.current=null;
      observer.disconnect(); window.removeEventListener("resize", resize);
      document.removeEventListener("visibilitychange",visibility);latest.current.onPlayback(null,false);latest.current.onSlotProgress?.(null,0);};
  },[identity, expanded]);

  useEffect(()=>{
    const liveUpdate = plan.current?.revision === sequence.revision;
    const resumeAt = position.current, playing = !!engine.current?.isPlaying;
    let current=true;setReady(false);setRange(null);setSlotMenu(null);held.current=null;engine.current?.pause();
    if(!sequence.slots.length){plan.current=null;setAssets(new Map());return;}
    const ids = new Set(sequence.slots.flatMap(s => [s.assetId, s.referenceAssetId, ...s.takes.map(t => t.assetId)].filter((id): id is string => !!id)));
    if (sequence.bgm) ids.add(sequence.bgm.assetId);
    for (const clip of sequence.voiceClips ?? []) if (clip.assetId) ids.add(clip.assetId);
    void api.getAssetsByIds([...ids]).then(rows=>{if(current)setAssets(new Map(rows.map(a=>[a.id,a])));}).catch(e=>{if(current)latest.current.onError(e);});
    void readSequencePlan(sequence.projectId,sequence.id).then(value=>{
      if(!current||value.revision!==sequence.revision)return;
      plan.current=value;if(engine.current&&!engine.current.isDisposed)engine.current.load(value);setReady(true);
      const selected=value.segments.find(s=>s.slotId===latest.current.selectedSlotId);
      if (liveUpdate) {
        engine.current?.seek(resumeAt);
        if (playing) void engine.current?.play();
      } else if(selected)engine.current?.seek(selected.startMs);
    }).catch(e=>{if(current)latest.current.onError(e);});
    return ()=>{current=false;};
  },[identity,sequence.revision,voiceMedia]);

  useEffect(()=>{
    if(localSelection.current===selectedSlotId){localSelection.current=null;return;}
    const part=plan.current?.segments.find(s=>s.slotId===selectedSlotId);
    if(part && !engine.current?.isPlaying && !held.current)engine.current?.seek(part.startMs);
  },[identity,selectedSlotId]);

  useEffect(()=>{
    const request=props.playRequest;
    if (!ready || !request || request === lastRequest.current || plan.current?.revision !== sequence.revision) return;
    if (!expanded) { setExpanded(true); return; }
    if (!engine.current || engine.current.isDisposed) return;
    lastRequest.current=request;
    const part=plan.current.segments.find(s=>s.slotId===selectedSlotId);
    engine.current.seek(part?.startMs??0);
    void engine.current.play();
  },[identity,ready,expanded,sequence.revision,props.playRequest,selectedSlotId]);

  useEffect(()=>{if(sequence.latestExport)setJob(sequence.latestExport);},[identity,sequence.latestExport?.id,sequence.latestExport?.status]);
  useEffect(()=>{
    let live=true;
    const unlisten=listen<EventJob>("canvas-sequence://export-progress",({payload})=>{
      if(live&&payload.projectId===sequence.projectId&&payload.sequenceId===sequence.id)
        setJob(existing=>existing&&existing.id!==payload.jobId?existing:jobView(payload));
    }).catch(e=>{if(live)latest.current.onError(e);return ()=>{};});
    return ()=>{live=false;void unlisten.then(remove=>remove());};
  },[identity]);
  useEffect(()=>{
    if(!job?.id||!exportBusy)return;let live=true,busyPoll=false;
    const read=async()=>{if(busyPoll)return;busyPoll=true;try{const v=await invoke<EventJob>("canvas_sequence_export_status",{projectId:sequence.projectId,jobId:job.id});
      if(live)setJob(jobView(v));}catch(e){if(live)latest.current.onError(e);}finally{busyPoll=false;}};
    void read();const timer=window.setInterval(()=>void read(),1000);return ()=>{live=false;clearInterval(timer);};
  },[identity,job?.id,exportBusy]);

  async function edit(op:SequenceEditOp){
    const key=ctx.current;engine.current?.pause();setSaving(true);
    try{const result = await props.onEdit(op); return ctx.current === key ? result : null;}catch(e){if(ctx.current===key)props.onError(e);return null;}finally{if(ctx.current===key)setSaving(false);}
  }
  function select(s:Slot,offset=0){localSelection.current=s.id===selectedSlotId?null:s.id;props.onSelect(s.id,true);engine.current?.seek(Math.max(0,Math.min(sequence.durationMs,s.startMs+offset)));}
  function alternate(delta:number){if(!active||active.takes.length<2||saving)return;
    const index=active.takes.findIndex(t=>t.id===active.activeTakeId);
    const next=active.takes[(index+delta+active.takes.length)%active.takes.length];void edit({type:"switch_active_take",slotId:active.id,takeId:next.id});
  }
  function canSplit(slot: Slot | undefined) {
    if (!slot?.clip || saving) return false;
    const offset = clock.playheadMs - slot.startMs;
    const source = slot.clip.inMs + Math.round(offset * slot.clip.speed);
    const minimum = Math.max(200, Math.ceil(200 * slot.clip.speed));
    return source - slot.clip.inMs >= minimum && slot.clip.outMs - source >= minimum;
  }
  function split() {
    if (runningSlot && canSplit(runningSlot)) void edit({type:"split_slot",slotId:runningSlot.id,atTimelineOffsetMs:Math.round(clock.playheadMs-runningSlot.startMs)});
  }
  function markRange(side: "in" | "out") {
    const slot = sequence.slots.find(s => s.id === selectedSlotId);
    const clip = slot?.clip, take = slot?.takes.find(t => t.id === slot.activeTakeId);
    if (!slot || !clip || !take || saving) return;
    const offset = clock.playheadMs - slot.startMs;
    if (offset < 0 || offset > slot.effectiveMs) return;
    const point = Math.min(clip.outMs, clip.inMs + Math.round(offset * clip.speed));
    const inMs = side === "in" ? point : clip.inMs, outMs = side === "out" ? point : clip.outMs;
    if (outMs - inMs < Math.max(200, Math.ceil(200 * clip.speed)) || (inMs === clip.inMs && outMs === clip.outMs)) return;
    void edit({ type:"update_clip_range", nodeId:take.nodeId, inMs, outMs });
  }
  function beginTrim(e:PointerEvent<HTMLButtonElement>,s:Slot,side:"in"|"out"){
    if(e.button!==0||!s.clip||saving)return; e.preventDefault();e.stopPropagation();engine.current?.pause();
    const width=e.currentTarget.parentElement?.getBoundingClientRect().width??1;const clip=s.clip;
    held.current={id:s.id,side,x:e.clientX,msPerPx:(clip.outMs-clip.inMs)/Math.max(1,width),start:clip.inMs,end:clip.outMs,
      max:Math.max(clip.outMs,Math.round((assets.get(s.assetId??"")?.duration??0)*1000)),speed:clip.speed};
    blockSelect.current=true;e.currentTarget.setPointerCapture(e.pointerId);setRange({id:s.id,start:clip.inMs,end:clip.outMs});
  }
  function movingTrim(e:PointerEvent<HTMLButtonElement>){
    const h=held.current;if(!h)return;
    const delta=Math.round((e.clientX-h.x)*h.msPerPx);const minimum=Math.max(200,Math.ceil(200*h.speed));
    const start=h.side==="in"?Math.max(0,Math.min(h.end-minimum,h.start+delta)):h.start;
    const end=h.side==="out"?Math.min(h.max,Math.max(h.start+minimum,h.end+delta)):h.end;
    engine.current?.scrub(h.id,h.side==="in"?start:Math.max(start,end-1));setRange({id:h.id,start,end});return {start,end};
  }
  function endTrim(e:PointerEvent<HTMLButtonElement>,s:Slot,cancel=false){
    const h=held.current;if(!h)return;e.stopPropagation();const proposed=cancel?null:movingTrim(e);held.current=null;setRange(null);
    window.setTimeout(()=>{blockSelect.current=false;},0);
    if(proposed&&(proposed.start!==h.start||proposed.end!==h.end)){
      const take=s.takes.find(t=>t.id===s.activeTakeId);if(take)void edit({type:"update_clip_range",nodeId:take.nodeId,inMs:proposed.start,outMs:proposed.end});
    }else engine.current?.seek(clock.playheadMs);
  }
  function reorder(sourceId:string,s:Slot,after:boolean){
    const order=sequence.slots.map(slot=>slot.id).filter(id=>id!==sourceId);
    const index=order.indexOf(s.id);if(index<0||!sequence.slots.some(slot=>slot.id===sourceId))return;
    order.splice(index+(after?1:0),0,sourceId);if(order.some((id,i)=>id!==sequence.slots[i].id))void edit({type:"reorder_slots",orderedSlotIds:order});
  }
  async function startExport(sample:boolean,retry=false){
    const key=ctx.current;setConfirmSample(false);setStarting(true);
    try{
      const preset=plan.current?.preset;if(!retry&&!preset)return;
      const requestId=crypto.randomUUID();const id=retry&&job?
        await invoke<string>("canvas_sequence_export_retry",{projectId:sequence.projectId,jobId:job.id,requestId}):
        await invoke<string>("canvas_sequence_export_start",{projectId:sequence.projectId,sequenceId:sequence.id,requestId,preset:{width:preset!.width,height:preset!.height,fps:sequence.fpsNum/sequence.fpsDen,crf:22,includePlaceholderFallback:sample}});
      if(ctx.current!==key)return;
      const state=await invoke<EventJob>("canvas_sequence_export_status",{projectId:sequence.projectId,jobId:id});
      if(ctx.current===key)setJob(jobView(state));
    }catch(e){if(ctx.current===key)props.onError(e);}finally{if(ctx.current===key)setStarting(false);}
  }
  function cancelExport(){if(!job)return;const key=ctx.current;
    void invoke<EventJob>("canvas_sequence_export_cancel",{projectId:sequence.projectId,jobId:job.id}).then(v=>{if(ctx.current===key)setJob(jobView(v));}).catch(props.onError);}
  function playAt(speed: number) {
    if (!ready) return;
    setRate(speed);
    if (!expanded) { resumeOnExpand.current = true; setExpanded(true); return; }
    engine.current?.setPlaybackRate(speed);
    void engine.current?.play();
  }
  function togglePlay() { if (clock.isPlaying) engine.current?.pause(); else playAt(1); }
  function toggleExpanded() {
    if (expanded) { engine.current?.pause(); setRate(1); }
    setExpanded(!expanded);
  }
  function toggleCinema() {
    const dialog = monitor.current;
    if (!dialog) return;
    dialog.close();
    if (cinema) {
      dialog.show();
      cinemaButton.current?.focus({preventScroll:true});
    } else {
      dialog.showModal();
      canvas.current?.focus({preventScroll:true});
    }
    setCinema(!cinema);
  }
  function shortcut(e: KeyboardEvent<HTMLElement>) {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || isEditableKeyTarget(e.nativeEvent)) return;
    if (e.target instanceof Element && e.target.closest('button,summary,a') && (e.key === " " || e.key === "Enter")) return;
    if (!expanded || !ready) return;
    const key = e.key.toLowerCase();
    if (e.shiftKey && !["arrowleft", "arrowright"].includes(key)) return;
    if (![" ", "j", "k", "l", "arrowleft", "arrowright", "arrowup", "arrowdown", "s", "backspace", "[", "]"].includes(key)) return;
    e.preventDefault(); e.stopPropagation();
    if (e.repeat && !["arrowleft", "arrowright"].includes(key)) return;
    if (key === " ") togglePlay();
    else if (key === "k") engine.current?.pause();
    else if (key === "j" || key === "l") playAt(key === "j" ? .5 : 2);
    else if (key === "arrowleft" || key === "arrowright") {
      engine.current?.pause();
      engine.current?.seek(position.current + (key === "arrowleft" ? -1 : 1) * (e.shiftKey ? 200 : 40));
    } else if (key === "arrowup" || key === "arrowdown") alternate(key === "arrowup" ? -1 : 1);
    else if (key === "s") split();
    else if (key === "backspace" && selectedSlotId && !saving && sequence.slots.some(s=>s.id===selectedSlotId)) void edit({type:"remove_slot",slotId:selectedSlotId});
    else if (key === "[" || key === "]") markRange(key === "[" ? "in" : "out");
  }
  const [ratioWidth, ratioHeight] = sequence.aspectRatio.split(":").map(Number);
  const ratio = ratioWidth / ratioHeight || 16 / 9;
  return <section ref={dock} className="sequence-editor-dock" data-canvas-sequence-dock="" data-expanded={expanded} tabIndex={0} aria-label="磁吸播放条"
    onPointerDown={e=>e.stopPropagation()} onDoubleClick={e=>e.stopPropagation()} onKeyDown={shortcut}>
    <dialog ref={monitor} open className="sequence-dock-review" role={cinema ? "dialog" : "region"} aria-modal={cinema || undefined}
      aria-label="审片监视器" data-cinema={cinema} style={{"--seq-ratio":ratio, "--seq-aspect":ratio} as CSSProperties}
      onCancel={e => { if (cinema) { e.preventDefault(); toggleCinema(); } }}>
      <canvas ref={canvas} tabIndex={expanded ? 0 : -1} className="sequence-dock-monitor" aria-label="当前镜头画面" />
      {expanded && <button type="button" ref={cinemaButton} className="sequence-cinema-toggle" onClick={toggleCinema}
        aria-label={cinema ? "退出影院预览" : "影院放大预览"} title={cinema ? "退出影院预览 (Esc)" : "影院放大预览"}>
        {cinema ? <Minimize2 size={16}/> : <Maximize2 size={16}/>}
      </button>}
    </dialog>
    <div className="sequence-dock-transport">
      <div className="sequence-dock-current">{props.choices.length>1?
        <select value={sequence.id} aria-label="选择播放线" onChange={e=>props.onChoose(e.target.value)}>{props.choices.map(c=><option key={c.id} value={c.id}>{c.title}</option>)}</select>:<small>{sequence.title}</small>}
        <strong title={previewTitle}>{previewTitle}</strong></div>
      <button className="sequence-dock-play" aria-label={clock.isPlaying?"暂停序列":"播放序列"} disabled={!ready} onClick={togglePlay}>{clock.isPlaying?<Pause size={14}/>:<Play size={14}/>}</button>
      {clock.isPlaying && rate !== 1 && <small>{rate}×</small>}
      <time>{ms(clock.playheadMs)} <small>/ {ms(sequence.durationMs)}</small></time>
      <input className="sequence-dock-seek" aria-label="序列播放头" type="range" min="0" max={Math.max(1,sequence.durationMs)} step="1" value={clock.playheadMs} disabled={!ready || !expanded} onChange={e=>engine.current?.seek(Number(e.target.value))}/>
      <button aria-label="镜头跟随" title="镜头跟随" aria-pressed={props.follow} onClick={()=>props.onFollow(!props.follow)}><Crosshair size={14}/></button>
      <button aria-expanded={expanded} onClick={toggleExpanded}>{expanded?"收起":"展开"}播放条 {expanded?<ChevronDown size={12}/>:<ChevronUp size={12}/>}</button>
      <button aria-label="关闭预览坞" onClick={props.onClose}><X size={14}/></button>
    </div>
    {expanded&&<div className="sequence-dock-body">
      <div className="sequence-dock-tools"><strong>磁吸播放条</strong><span>{clock.buffering?"缓冲中":clock.error}</span>
        <button disabled={!canSplit(runningSlot)} onClick={split}><Scissors size={12}/>分割片段</button>
        {active?.clip&&<button aria-expanded={showParameters} onClick={()=>setShowParameters(!showParameters)}>镜头设置</button>}
        <button disabled={saving||!active||active.takes.length<2} onClick={()=>alternate(1)}>切换备选</button>
        {active?.state==="pending"&&props.onGenerate&&<button onClick={()=>props.onGenerate?.(active.id)}>去生成</button>}
        {active?.state==="ready"&&props.onDerive&&<button onClick={()=>props.onDerive?.(active.id)}>AI 特效衍生</button>}
        <button disabled={starting||exportBusy||!ready||unavailable} onClick={()=>pending?setConfirmSample(true):void startExport(false)}><Download size={13}/>导出 MP4</button>
      </div>
      {active?.clip&&showParameters&&<div className="sequence-dock-parameters" key={active.id+":"+sequence.revision}>
        <form onSubmit={event=>{
          event.preventDefault();
          const clip=active.clip, take=active.takes.find(t=>t.id===active.activeTakeId);
          if(!clip||!take)return;
          const values=new FormData(event.currentTarget);
          void edit({type:"update_clip_range",nodeId:take.nodeId,inMs:clip.inMs,outMs:clip.outMs,speed:Number(values.get("speed")),
            volume:Number(values.get("volume")),muted:values.has("muted"),fadeInMs:Number(values.get("fadeIn")),fadeOutMs:Number(values.get("fadeOut"))});
        }}>
          <label>速度 ×<input name="speed" type="number" min=".5" max="2" step=".01" required defaultValue={active.clip.speed}/></label>
          <label>音量 ×<input name="volume" type="number" min="0" max="2" step=".01" required defaultValue={active.clip.volume}/></label>
          <label>淡入 ms<input name="fadeIn" type="number" min="0" max={active.effectiveMs} required defaultValue={active.clip.fadeInMs}/></label>
          <label>淡出 ms<input name="fadeOut" type="number" min="0" max={active.effectiveMs} required defaultValue={active.clip.fadeOutMs}/></label>
          <label><input name="muted" type="checkbox" defaultChecked={active.clip.muted}/>静音</label>
          <button disabled={saving}>应用镜头设置</button>
        </form>
        {sequence.slots[sequence.slots.length-1]?.id!==active.id&&<form onSubmit={event=>{
          event.preventDefault();const durationMs=Number(new FormData(event.currentTarget).get("dissolve"));
          void edit({type:"set_transition",slotId:active.id,transition:durationMs?{type:"dissolve",durationMs}:{type:"cut"}});
        }}>
          <label title="0 毫秒为硬切">至下个镜头叠化 ms<input name="dissolve" type="number" defaultValue={active.transition.type==="dissolve"?active.transition.durationMs:0} min="0" max={active.effectiveMs-1} required/></label>
          <button disabled={saving}>应用转场</button>
        </form>}
      </div>}
      <div className="sequence-dock-film" aria-label="镜头顺序">{!sequence.slots.length&&<span className="sequence-dock-empty">在画板上连接两个素材，建立播放线。</span>}
        {sequence.slots.map(s=>{
          const a=assets.get(s.assetId??s.referenceAssetId??""),label=nameFor(s,a),taken=s.id===selectedSlotId||s.id===clock.activeSlotId;
          const live=range?.id===s.id?range:null;
          const dur=live&&s.clip?Math.round((live.end-live.start)/s.clip.speed):s.effectiveMs;
          const progress=Math.max(0,Math.min(100,(clock.playheadMs-s.startMs)*100/Math.max(1,s.effectiveMs)));
          const take = s.takes.find(t => t.id === s.activeTakeId);
          const style:CSSProperties={width:Math.max(94,Math.min(1400,dur*.058)),backgroundImage:a?.thumb_path?'url("'+sequenceMediaUrl(a.thumb_path,String(a.file_mtime??""))+'")':undefined};
          return <div key={s.id} data-slot-id={s.id} className={"sequence-dock-clip "+(taken?"selected ":"")+(s.state!=="ready"?"missing":"")} style={style}
            role="button" tabIndex={0} aria-label={label} draggable={!saving&&!range}
            onContextMenu={e=>{
              if(s.state!=="ready"||!props.onDerive)return;
              e.preventDefault();e.stopPropagation();const r=e.currentTarget.getBoundingClientRect();
              setSlotMenu({id:s.id,x:e.clientX||r.left,y:e.clientY||r.bottom,trigger:e.currentTarget});
            }}
            onClick={e=>{if(blockSelect.current)return;const r=e.currentTarget.getBoundingClientRect();select(s,Math.min(s.effectiveMs-1,Math.max(0,((e.clientX-r.left)/r.width)*s.effectiveMs)));}}
            onKeyDown={e=>{if(e.key==="Enter"){e.preventDefault();e.stopPropagation();select(s);}}}
            onDragStart={e=>{if(held.current){e.preventDefault();return;}dragged.current=s.id;e.dataTransfer.setData("application/x-bowerbird-sequence-slot",s.id);e.dataTransfer.effectAllowed="move";}}
            onDragEnd={()=>{dragged.current=null;}} onDragOver={e=>{if(dragged.current){e.preventDefault();e.stopPropagation();}}}
            onDrop={e=>{if(!dragged.current)return;e.preventDefault();e.stopPropagation();const r=e.currentTarget.getBoundingClientRect();reorder(dragged.current,s,e.clientX>r.left+r.width/2);dragged.current=null;}}>
            <span>{label}</span>{s.state!=="ready"&&<small>{s.state==="pending"?"待生成":"原件不可用"}</small>}
            {s.clip && s.assetId && take && <SequenceClipWaveform assetId={s.assetId}
              version={take.sourceVersion} inMs={live?.start??s.clip.inMs} outMs={live?.end??s.clip.outMs} />}
            {s.id===clock.activeSlotId&&<i className="sequence-dock-cursor" style={{left:progress+"%"}}/>}
            {s.state==="ready"&&(["in","out"] as const).map(side=><button key={side} className={"sequence-dock-handle "+side} title={side==="in"?"调整入点":"调整出点"} aria-label={side==="in"?"调整入点":"调整出点"}
              disabled={saving} onClick={e=>e.stopPropagation()} onPointerDown={e=>beginTrim(e,s,side)} onPointerMove={movingTrim} onPointerUp={e=>endTrim(e,s)} onPointerCancel={e=>endTrim(e,s,true)}/>)}
          </div>;
        })}</div>
      {active?.clip&&<div className="sequence-dock-range">素材入点 {ms(range?.id===active.id?range.start:active.clip.inMs)}　/　出点 {ms(range?.id===active.id?range.end:active.clip.outMs)}</div>}
      <SequenceVoiceTrack sequence={sequence} assets={assets} disabled={saving} onEdit={edit} onSource={props.onVoiceSource}
        headMs={clock.playheadMs} bgmDurationMs={plan.current?.bgm?.durationMs ?? null} onSeek={time => engine.current?.seek(time)}/>
      <SequenceBgmControls projectId={sequence.projectId} bgm={sequence.bgm} name={sequence.bgm ? assets.get(sequence.bgm.assetId)?.name : undefined}
        disabled={saving} onEdit={op => void edit(op)} onError={props.onError} />
      {job&&<div className="sequence-dock-job" role="status">{exportBusy?<><span>正在导出 {Math.round(job.progress*100)}%</span><progress value={job.progress} max={1}/><button onClick={cancelExport}>取消导出</button></>:
        job.status==="succeeded"?<span>已导出到原项目画板</span>:<><span>{job.errorMessage||(job.status==="cancelled"?"导出已取消":"导出已中断")}</span><button disabled={starting} onClick={()=>void startExport(false,true)}>重试原版本</button></>}</div>}
    </div>}
    {slotMenu&&<ContextMenu label="镜头操作" x={slotMenu.x} y={slotMenu.y} trigger={slotMenu.trigger} onClose={()=>setSlotMenu(null)}>
      <ContextMenuItems icons={{}} items={[{kind:"action",id:"derive",label:"AI 特效衍生"}]} onSelect={()=>{setSlotMenu(null);props.onDerive?.(slotMenu.id);}}/>
    </ContextMenu>}
    <ConfirmDialog open={confirmSample} title={"仍有 "+pending+" 个未生成镜头"} message="这些镜头将按规划时长使用占位画面。" confirmLabel="按占位画面导出样片" cancelLabel="返回编辑" onCancel={()=>setConfirmSample(false)} onConfirm={()=>void startExport(true)}/>
  </section>;
}
