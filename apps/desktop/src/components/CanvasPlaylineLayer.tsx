import { useEffect, useRef, useState } from "react";
import type { CanvasVideoSequenceSnapshot as Sequence } from "../lib/canvasVideoSequence";
interface Point {
    x: number;
    y: number;
}
interface Rect extends Point {
    width: number;
    height: number;
}
interface Props {
    sequences: Sequence[];
    selectedId: string | null;
    highlightedNodeId: string | null;
    draftNodeId: string | null;
    stage: HTMLDivElement | null;
    drawing: boolean;
    moving: boolean;
    toBoard: (x: number, y: number) => Point;
    anchors: () => {
        id: string;
        rect: Rect;
    }[];
    onOpen: (sequence: Sequence, slot: string) => void;
    onDisconnect: (sequence: Sequence, left: string, right: string) => void;
    onBridge: (sequence: Sequence, left: string, right: string) => void;
}
const wireStyle = `
.canvas-sequence-wires{position:absolute;inset:0;width:1px;height:1px;overflow:visible;pointer-events:none;z-index:2}
.canvas-sequence-wire{fill:none;stroke:#708298;stroke-width:2.4;vector-effect:non-scaling-stroke}
.canvas-sequence-edge[data-selected=true] .canvas-sequence-wire{stroke:#3570c7}
.canvas-sequence-edge[data-active=true] .canvas-sequence-wire,.canvas-sequence-edge[data-drop-target] .canvas-sequence-wire{stroke:#4385e9;stroke-width:4}
.canvas-sequence-hit{fill:none;stroke:transparent;stroke-width:14;vector-effect:non-scaling-stroke;pointer-events:stroke;cursor:pointer}
.canvas-sequence-tools{visibility:hidden;pointer-events:none}
.canvas-sequence-edge[data-touched=true] .canvas-sequence-tools{visibility:visible;pointer-events:auto}
.canvas-sequence-tools g{cursor:pointer}.canvas-sequence-tools rect{fill:var(--panel,#fff);stroke:#8a96a8}.canvas-sequence-tools text{fill:#31445d;font:12px system-ui;user-select:none}
[data-sequence-progress]::after{content:"";position:absolute;inset:auto 0 0;height:3px;background:#4385e9;transform-origin:left;transform:scaleX(var(--sequence-fraction,0));pointer-events:none;z-index:2}
[data-sequence-playing]{outline:3px solid #4a87ea!important;outline-offset:4px}
`;
function geometry(a: Rect, b: Rect | Point) {
    const forward = a.x + a.width / 2 <= b.x + ("width" in b ? b.width / 2 : 0);
    const x1 = a.x + (forward ? a.width : 0), y1 = a.y + a.height / 2;
    const x2 = b.x + ("width" in b && !forward ? b.width : 0), y2 = b.y + ("height" in b ? b.height / 2 : 0);
    const bend = Math.max(48, Math.abs(x2 - x1) * .48) * (forward ? 1 : -1);
    return { d: `M${x1} ${y1} C${x1 + bend} ${y1},${x2 - bend} ${y2},${x2} ${y2}`, mid: { x: (x1 + x2) / 2, y: (y1 + y2) / 2 } };
}
export function CanvasPlaylineLayer(props: Props) {
    const [point, setPoint] = useState<Point | null>(null);
    const [touched, setTouched] = useState<string | null>(null);
    const keyboard = useRef(false);
    useEffect(() => {
        const press = (e: PointerEvent) => {
            keyboard.current = false;
            const edge = e.target instanceof Element ? e.target.closest("[data-sequence-edge]")?.getAttribute("data-sequence-edge") : null;
            if (!edge)
                setTouched(null);
        };
        const key = (e: KeyboardEvent) => { if (e.key === "Tab" || e.key.startsWith("Arrow"))
            keyboard.current = true; };
        document.addEventListener("pointerdown", press, true);
        document.addEventListener("keydown", key, true);
        return () => { document.removeEventListener("pointerdown", press, true); document.removeEventListener("keydown", key, true); };
    }, []);
    const [, tick] = useState(0);
    const ref = useRef(props);
    ref.current = props;
    useEffect(() => {
        if (!props.moving)
            return;
        let frame = 0;
        const update = () => { tick(n => n + 1); frame = requestAnimationFrame(update); };
        frame = requestAnimationFrame(update);
        return () => cancelAnimationFrame(frame);
    }, [props.moving]);
    useEffect(() => {
        const stage = props.stage;
        setPoint(null);
        if (!props.drawing || !props.draftNodeId || !stage)
            return;
        const move = (e: PointerEvent) => {
            if (!(e.target instanceof Element) || e.target.closest(".canvas-drawing-tools,[data-sequence-dock],.sequence-editor-dock")) {
                setPoint(null);
                return;
            }
            setPoint(ref.current.toBoard(e.clientX, e.clientY));
        };
        const leave = () => setPoint(null);
        stage.addEventListener("pointermove", move, true);
        stage.addEventListener("pointerleave", leave);
        return () => { stage.removeEventListener("pointermove", move, true); stage.removeEventListener("pointerleave", leave); };
    }, [props.drawing, props.draftNodeId, props.stage]);
    function card(id: string) { return props.stage?.querySelector<HTMLElement>(`[data-canvas-node-id="${CSS.escape(id)}"],[data-workflow-card="${CSS.escape(id)}"]`); }
    useEffect(() => {
        const el = props.highlightedNodeId ? card(props.highlightedNodeId) : undefined;
        el?.setAttribute("data-sequence-playing", "");
        return () => el?.removeAttribute("data-sequence-playing");
    }, [props.highlightedNodeId, props.stage]);
    if (!props.sequences.length && !props.draftNodeId)
        return null;
    const anchors = new Map(props.anchors().map(a => [a.id, a.rect]));
    const rect = (id: string) => {
        if (props.moving) {
            const b = card(id)?.getBoundingClientRect();
            if (b) {
                const top = props.toBoard(b.left, b.top), bottom = props.toBoard(b.right, b.bottom);
                return { ...top, width: bottom.x - top.x, height: bottom.y - top.y };
            }
        }
        return anchors.get(id);
    };
    const draft = props.draftNodeId && rect(props.draftNodeId);
    return <svg className="canvas-sequence-wires" aria-label="画板播放线"><style>{wireStyle}</style>
    {props.sequences.flatMap(seq => seq.slots.slice(1).map((next, index) => {
            const slot = seq.slots[index], from = rect(slot.primaryNodeId), to = rect(next.primaryNodeId);
            if (!from || !to)
                return null;
            const { d, mid } = geometry(from, to), key = seq.id + ":" + slot.id + ":" + next.id;
            return <g key={key} className="canvas-sequence-edge" data-selected={seq.id === props.selectedId} data-touched={touched === key} data-sequence-edge={key}
              data-playline-id={seq.id} data-left-slot={slot.id} data-right-slot={next.id}
              data-active={seq.id===props.selectedId&&next.primaryNodeId===props.highlightedNodeId} onPointerEnter={e => { if (e.pointerType !== "touch")
                setTouched(key); }} onPointerLeave={e => { if (e.pointerType !== "touch")
                setTouched(old => old === key ? null : old); }} onFocus={() => { if (keyboard.current)
                setTouched(key); }} onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null))
                setTouched(old => old === key ? null : old); }} onPointerDown={e => e.stopPropagation()} onContextMenu={e => { if (props.drawing)
                return; e.preventDefault(); e.stopPropagation(); props.onDisconnect(seq, slot.id, next.id); }}>
        <path className="canvas-sequence-wire" d={d}/><path className="canvas-sequence-hit" d={d} role="button" tabIndex={0} aria-label={`播放线，第 ${index + 1} 段连接`} onPointerDown={e => { if (e.pointerType === "touch")
                setTouched(old => old === key ? null : key); }} onClick={e => { e.stopPropagation(); props.onOpen(seq, slot.id); }} onKeyDown={e => { if (e.key === "Enter") {
                e.preventDefault();
                props.onOpen(seq, slot.id);
            }
            else if (e.key === "Delete") {
                e.preventDefault();
                e.stopPropagation();
                props.onDisconnect(seq, slot.id, next.id);
            } }}/>
        <g className="canvas-sequence-tools" transform={`translate(${mid.x} ${mid.y})`}>
          {([{ x: -27, w: 22, label: "＋", title: "插入 AI 桥接", action: props.onBridge }, { x: -3, w: 36, label: "断开", title: "断开连线", action: props.onDisconnect }]).map(item => <g key={item.title} tabIndex={0} role="button" aria-label={item.title} onClick={e => { e.stopPropagation(); item.action(seq, slot.id, next.id); }} onKeyDown={e => { if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    e.stopPropagation();
                    item.action(seq, slot.id, next.id);
                } }}>
              <title>{item.title}</title><rect x={item.x} y={-11} width={item.w} height={22} rx={6}/>
              <text x={item.x + item.w / 2} y={4} textAnchor="middle">{item.label}</text></g>)}
        </g></g>;
        }))}
    {props.sequences.find(seq => seq.id === props.selectedId)?.slots.map((slot, index) => {
        const box = rect(slot.primaryNodeId);
        if (!box) return null;
        const label = `#${String(index + 1).padStart(2, "0")} · ${(slot.effectiveMs / 1000).toFixed(1)}s`;
        const width = 12 + label.length * 7;
        return <g key={slot.id} data-playline-badge={slot.primaryNodeId} transform={`translate(${box.x},${box.y - 18})`} aria-label={label}>
          <rect width={width} height="18" fill="var(--cs-surface,#242627)" stroke="var(--cs-rule,#89939c)"/>
          <text x="6" y="12.5" fill="var(--cs-ink,#eee)" fontSize="11">{label}</text>
        </g>;
    })}
    {draft && point && <path data-playline-draft="" className="canvas-sequence-wire" strokeDasharray="6 5" d={geometry(draft, point).d}/>}
  </svg>;
}
