import { useEffect, useId, useRef, useState } from "react";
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
    anchors: () => { id: string; rect: Rect }[];
    displayId: (nodeId: string) => string;
    onOpen: (sequence: Sequence, slot: string) => void;
    onDisconnect: (sequence: Sequence, left: string, right: string) => void;
}
type Slot = Sequence["slots"][number];
const portHeight = 19;
const portGap = 3;

const wireStyle = `
.canvas-sequence-wires{position:absolute;inset:0;width:1px;height:1px;overflow:visible;pointer-events:none;z-index:2;--playline:#d47aa0}
html[data-theme="light"] .canvas-sequence-wires{--playline:#a8467a}
.canvas-sequence-wire{fill:none;stroke:var(--bb-line-strong);stroke-width:2.2;stroke-dasharray:9 3 2 3;vector-effect:non-scaling-stroke}
.canvas-sequence-edge .canvas-sequence-wire{animation:canvas-sequence-wire-fade-in 180ms cubic-bezier(.22,1,.36,1)}
.canvas-sequence-edge[data-selected=true] .canvas-sequence-wire{stroke:var(--playline)}
.canvas-sequence-edge[data-active=true] .canvas-sequence-wire,.canvas-sequence-edge[data-drop-target] .canvas-sequence-wire{stroke:var(--playline);stroke-width:3.2}
.canvas-sequence-wire[data-playline-draft]{stroke:var(--playline);stroke-dasharray:6 4;opacity:.85}
@keyframes canvas-sequence-wire-fade-in{from{opacity:0}to{opacity:1}}
@media (prefers-reduced-motion: reduce){.canvas-sequence-edge .canvas-sequence-wire{animation:none}}
.canvas-sequence-hit{fill:none;stroke:transparent;stroke-width:14;vector-effect:non-scaling-stroke;pointer-events:stroke;cursor:pointer}
.canvas-sequence-hit:focus-visible{outline:1px solid var(--playline)}
.canvas-sequence-tools{visibility:hidden;pointer-events:none}
.canvas-sequence-edge[data-touched=true] .canvas-sequence-tools{visibility:visible;pointer-events:auto}
.canvas-sequence-tools g{cursor:pointer}
.canvas-sequence-tools rect,.canvas-sequence-port rect{fill:var(--cs-surface,var(--bb-surface,#242627));stroke:var(--bb-line-strong)}
.canvas-sequence-tools text,.canvas-sequence-port[data-selected=true] text{fill:var(--cs-ink,var(--bb-ink,#eee))}
.canvas-sequence-tools text,.canvas-sequence-port text{font:11px system-ui;user-select:none}
.canvas-sequence-wires[data-drawing=false] .canvas-sequence-port{pointer-events:visiblePainted;cursor:pointer}
.canvas-sequence-port text{fill:var(--bb-muted,#949da3);font-variant-numeric:tabular-nums}
.canvas-sequence-port[data-selected=true] rect{stroke:var(--playline)}
.canvas-sequence-port[data-active=true] rect{fill:color-mix(in srgb,var(--playline) 16%,var(--cs-surface,var(--bb-surface,#242627)))}
.canvas-sequence-port:focus-visible rect,.canvas-sequence-tools g:focus-visible rect,.canvas-sequence-tools g:hover rect{stroke:var(--playline);stroke-width:2}
[data-sequence-progress]::after{content:"";position:absolute;inset:auto 0 0;height:3px;background:#4385e9;transform-origin:left;transform:scaleX(var(--sequence-fraction,0));pointer-events:none;z-index:2}
[data-sequence-playing]{outline:3px solid #4a87ea!important;outline-offset:4px}
`;

function playlineBezier(outPt: Point, inPt: Point) {
    const drop = Math.max(36, Math.min(140, 0.18 * Math.abs(inPt.x - outPt.x) + 28));
    const p1 = { x: outPt.x + 16, y: outPt.y + drop };
    const p2 = { x: inPt.x - 16, y: inPt.y + drop };
    return {
        d: `M${outPt.x} ${outPt.y} C${p1.x} ${p1.y},${p2.x} ${p2.y},${inPt.x} ${inPt.y}`,
        mid: {
            x: (outPt.x + 3 * p1.x + 3 * p2.x + inPt.x) / 8,
            y: (outPt.y + 3 * p1.y + 3 * p2.y + inPt.y) / 8,
        },
    };
}

function card(stage: Props["stage"], displayId: string) {
    const id = CSS.escape(displayId);
    return stage?.querySelector<HTMLElement>(`[data-canvas-node-id="${id}"],[data-workflow-card="${id}"]`);
}

export function CanvasPlaylineLayer(props: Props) {
    const markerId = useId();
    const [point, setPoint] = useState<Point | null>(null);
    const [touched, setTouched] = useState<string | null>(null);
    const keyboard = useRef(false);
    useEffect(() => {
        const press = (e: PointerEvent) => {
            keyboard.current = false;
            if (!(e.target instanceof Element) || !e.target.closest("[data-sequence-edge]")) setTouched(null);
        };
        const key = (e: KeyboardEvent) => {
            if (e.key === "Tab" || e.key.startsWith("Arrow")) keyboard.current = true;
        };
        document.addEventListener("pointerdown", press, true);
        document.addEventListener("keydown", key, true);
        return () => {
            document.removeEventListener("pointerdown", press, true);
            document.removeEventListener("keydown", key, true);
        };
    }, []);

    const [, tick] = useState(0);
    const ref = useRef(props);
    ref.current = props;
    useEffect(() => {
        if (!props.moving) return;
        let frame = 0;
        const update = () => {
            tick(n => n + 1);
            frame = requestAnimationFrame(update);
        };
        frame = requestAnimationFrame(update);
        return () => cancelAnimationFrame(frame);
    }, [props.moving]);
    useEffect(() => {
        const stage = props.stage;
        setPoint(null);
        if (!props.drawing || !props.draftNodeId || !stage) return;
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
        return () => {
            stage.removeEventListener("pointermove", move, true);
            stage.removeEventListener("pointerleave", leave);
        };
    }, [props.drawing, props.draftNodeId, props.stage]);

    const selected = props.sequences.find(seq => seq.id === props.selectedId);
    const highlightedSlot = selected?.slots.find(slot => slot.id === props.highlightedNodeId);
    const highlightedNodeId = highlightedSlot?.primaryNodeId ?? props.highlightedNodeId;
    const highlightedDisplayId = highlightedNodeId ? props.displayId(highlightedNodeId) : null;
    useEffect(() => {
        const el = highlightedDisplayId ? card(props.stage, highlightedDisplayId) : undefined;
        el?.setAttribute("data-sequence-playing", "");
        return () => el?.removeAttribute("data-sequence-playing");
    }, [highlightedDisplayId, props.stage]);
    if (!props.sequences.length && !props.draftNodeId) return null;

    const anchors = new Map(props.anchors().map(a => [a.id, a.rect]));
    const rect = (displayId: string) => {
        if (props.moving) {
            const bounds = card(props.stage, displayId)?.getBoundingClientRect();
            if (bounds) {
                const top = props.toBoard(bounds.left, bounds.top), bottom = props.toBoard(bounds.right, bounds.bottom);
                return { ...top, width: bottom.x - top.x, height: bottom.y - top.y };
            }
        }
        return anchors.get(displayId);
    };
    const offsets = new Map<string, number>();
    let draftPort: Point | undefined;
    let selectedDraftPort = false;
    const playlines = props.sequences.map(seq => {
        const isSelected = seq.id === props.selectedId;
        const ports = seq.slots.map((slot, index) => {
            const displayId = props.displayId(slot.primaryNodeId);
            const box = rect(displayId);
            if (!box) return null;
            const offset = offsets.get(displayId) ?? 0;
            offsets.set(displayId, offset + 1);
            const number = String(index + 1).padStart(2, "0");
            const label = isSelected ? `#${number} · ${(slot.effectiveMs / 1000).toFixed(1)}s` : number;
            const width = 18 + label.length * 6.6;
            const x = box.x + (box.width - width) / 2, y = box.y + box.height + portGap + offset * 22;
            const inPt = { x, y: y + portHeight / 2 }, outPt = { x: x + width, y: inPt.y };
            if (slot.primaryNodeId === props.draftNodeId && (isSelected || !selectedDraftPort)) {
                draftPort = outPt;
                selectedDraftPort = isSelected;
            }
            return { slot, displayId, label, width, x, y, inPt, outPt };
        });
        return { seq, isSelected, ports };
    });
    const isHighlighted = (slot: Slot) => highlightedSlot ? slot.id === highlightedSlot.id : slot.primaryNodeId === highlightedNodeId;
    const draft = props.draftNodeId && rect(props.displayId(props.draftNodeId));
    const draftStart = draftPort ?? (draft ? { x: draft.x + draft.width / 2, y: draft.y + draft.height + portGap + portHeight / 2 } : null);

    return <svg className="canvas-sequence-wires" data-drawing={props.drawing} aria-label="画板播放线">
        <style>{wireStyle}</style>
        <defs>
            <marker id={markerId + "-selected"} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
                <path d="M0 1 L7 4 L0 7 Z" fill="var(--playline)"/>
            </marker>
            <marker id={markerId + "-muted"} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
                <path d="M0 1 L7 4 L0 7 Z" fill="var(--bb-faint)"/>
            </marker>
        </defs>
        {playlines.flatMap(({ seq, isSelected, ports }) => ports.slice(1).map((to, index) => {
            const from = ports[index];
            if (!from || !to) return null;
            const { d, mid } = playlineBezier(from.outPt, to.inPt);
            const key = `${seq.id}:${from.slot.id}:${to.slot.id}`;
            const disconnect = () => props.onDisconnect(seq, from.slot.id, to.slot.id);
            return <g key={key} className="canvas-sequence-edge" data-selected={isSelected} data-touched={touched === key}
                data-sequence-edge={key} data-playline-id={seq.id} data-left-slot={from.slot.id} data-right-slot={to.slot.id}
                data-active={isSelected && isHighlighted(to.slot)}
                onPointerEnter={e => { if (e.pointerType !== "touch") setTouched(key); }}
                onPointerLeave={e => { if (e.pointerType !== "touch") setTouched(old => old === key ? null : old); }}
                onFocus={() => { if (keyboard.current) setTouched(key); }}
                onBlur={e => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setTouched(old => old === key ? null : old);
                }}
                onPointerDown={e => e.stopPropagation()}
                onContextMenu={e => {
                    if (props.drawing) return;
                    e.preventDefault();
                    e.stopPropagation();
                    disconnect();
                }}>
                <path className="canvas-sequence-wire" d={d} markerEnd={`url(#${markerId}-${isSelected ? "selected" : "muted"})`}/>
                <path className="canvas-sequence-hit" d={d} role="button" tabIndex={0} aria-label={`播放线，第 ${index + 1} 段连接`}
                    onPointerDown={e => { if (e.pointerType === "touch") setTouched(old => old === key ? null : key); }}
                    onClick={e => { e.stopPropagation(); props.onOpen(seq, from.slot.id); }}
                    onKeyDown={e => {
                        if (e.key === "Enter") {
                            e.preventDefault();
                            props.onOpen(seq, from.slot.id);
                        } else if (e.key === "Delete") {
                            e.preventDefault();
                            e.stopPropagation();
                            disconnect();
                        }
                    }}/>
                <g className="canvas-sequence-tools" transform={`translate(${mid.x} ${mid.y})`}>
                    <g tabIndex={0} role="button" aria-label="断开连线"
                        onClick={e => { e.stopPropagation(); disconnect(); }}
                        onKeyDown={e => {
                            if (e.key !== "Enter" && e.key !== " ") return;
                            e.preventDefault();
                            e.stopPropagation();
                            disconnect();
                        }}>
                        <title>断开连线</title>
                        <rect x={-18} y={-11} width={36} height={22} rx={6}/>
                        <text y={4} textAnchor="middle">断开</text>
                    </g>
                </g>
            </g>;
        }))}
        {playlines.flatMap(({ seq, isSelected, ports }) => ports.map(port => {
            if (!port) return null;
            const { slot, displayId, label, x, y, width } = port;
            return <g key={`${seq.id}:${slot.id}`} className="canvas-sequence-port"
                data-playline-badge={isSelected ? displayId : undefined} data-playline-port={isSelected ? undefined : ""}
                data-selected={isSelected} data-active={isSelected && isHighlighted(slot)}
                transform={`translate(${x} ${y})`} role="button" tabIndex={props.drawing ? -1 : 0} aria-label={label}
                aria-disabled={props.drawing || undefined}
                onPointerDown={e => { if (!props.drawing) e.stopPropagation(); }}
                onClick={e => {
                    if (props.drawing) return;
                    e.stopPropagation();
                    props.onOpen(seq, slot.id);
                }}
                onKeyDown={e => {
                    if (props.drawing || (e.key !== "Enter" && e.key !== " ")) return;
                    e.preventDefault();
                    e.stopPropagation();
                    props.onOpen(seq, slot.id);
                }}>
                <rect width={width} height={portHeight} rx={portHeight / 2}/>
                <text x={width / 2} y={portHeight / 2} textAnchor="middle" dominantBaseline="central">{label}</text>
            </g>;
        }))}
        {draftStart && point && <path data-playline-draft="" className="canvas-sequence-wire" d={playlineBezier(draftStart, point).d}/>}
    </svg>;
}
