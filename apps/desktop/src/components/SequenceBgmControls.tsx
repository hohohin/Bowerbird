import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { materialCatalog } from "../lib/materialCatalog";
import type { SequenceBgm, SequenceEditOp, CanvasVideoSequenceSnapshot } from "../lib/canvasVideoSequence";
import type { Asset } from "../lib/types";

export function SequenceBgmControls({ projectId, bgm, anchor, viewport, disabled, onClose, onPicked, onEdit, onError }: {
  projectId: string;
  bgm: SequenceBgm | null;
  anchor: RefObject<HTMLDivElement | null>;
  viewport: RefObject<HTMLDivElement | null>;
  disabled: boolean;
  onClose: () => void;
  onPicked: (assetId: string) => void;
  onEdit: (op: SequenceEditOp) => Promise<CanvasVideoSequenceSnapshot | null>;
  onError: (reason: unknown) => void;
}) {
  const picker = useRef<HTMLDivElement>(null);
  const error = useRef(onError);
  error.current = onError;
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(40);
  const [choices, setChoices] = useState<Asset[]>([]);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    let live = true;
    setLoaded(false);
    void materialCatalog.page({ kind: "all", id: null, projectId, media: "audios", query, generated: null, color: null }, 0, limit)
      .then(list => { if (live) { setChoices(list); setLoaded(true); } })
      .catch(reason => { if (live) error.current(reason); });
    return () => { live = false; };
  }, [projectId, query, limit]);

  useLayoutEffect(() => {
    const element = picker.current, lane = anchor.current, scroll = viewport.current;
    const host = element?.offsetParent;
    if (!element || !lane || !scroll || !host) return;
    const update = () => {
      const view = scroll.getBoundingClientRect();
      const top = Math.max(view.top, Math.min(view.bottom, lane.getBoundingClientRect().top));
      element.style.top = Math.round(top - host.getBoundingClientRect().top - 4) + "px";
    };
    const observer = new ResizeObserver(update);
    if (lane.parentElement) observer.observe(lane.parentElement);
    observer.observe(scroll);
    scroll.addEventListener("scroll", update, { passive: true });
    update();
    return () => { observer.disconnect(); scroll.removeEventListener("scroll", update); };
  }, [anchor, viewport]);

  useEffect(() => {
    function dismiss(event: globalThis.PointerEvent) {
      if (event.target instanceof Element && !picker.current?.contains(event.target) && !event.target.closest("[data-sequence-music-picker-trigger]")) onClose();
    }
    document.addEventListener("pointerdown", dismiss, true);
    return () => document.removeEventListener("pointerdown", dismiss, true);
  }, [onClose]);

  async function pick(asset: Asset) {
    const result = await onEdit({ type: "set_bgm", bgm: {
      assetId: asset.id, volume: bgm?.volume ?? 1, fadeInMs: bgm?.fadeInMs ?? 0,
      fadeOutMs: bgm?.fadeOutMs ?? 0, offsetMs: 0, loop: bgm?.loop ?? false,
    } });
    if (result) onPicked(asset.id);
  }

  return <div className="sequence-music-picker" ref={picker} aria-label="选择配乐"
    onKeyDown={e => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    }}>
    <input type="search" autoFocus aria-label="搜索项目音频" placeholder="搜索项目音频" value={query}
      onChange={e => { setQuery(e.target.value); setLimit(40); setChoices([]); }}/>
    <div aria-label="项目音频" className="sequence-music-choices">
      {choices.map(asset => <button type="button" key={asset.id} disabled={disabled} onClick={() => void pick(asset)}>{asset.name}</button>)}
      {loaded && !choices.length && <small>没有匹配的项目音频</small>}
      {choices.length === limit && <button type="button" onClick={() => setLimit(limit + 40)}>更多音频</button>}
    </div>
  </div>;
}
