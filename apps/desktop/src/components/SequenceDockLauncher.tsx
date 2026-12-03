import { useLayoutEffect, useRef, type RefObject } from "react";

export function useSequenceStageInset(ref: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const root = ref.current, stage = root?.parentElement;
    const composer = stage?.closest(".canvas-board-shell")?.querySelector(".canvas-composer-host");
    if (!root || !stage || !composer) return;
    const update = () => {
      const overlap = Math.max(0, stage.getBoundingClientRect().bottom - composer.getBoundingClientRect().top);
      root.style.setProperty("--sequence-composer-inset", overlap + "px");
    };
    const observer = new ResizeObserver(update);
    observer.observe(stage);
    observer.observe(composer);
    update();
    return () => observer.disconnect();
  }, [ref]);
}

export function SequenceDockLauncher({ title, count, onOpen }: { title: string; count: number; onOpen: () => void }) {
  const ref = useRef<HTMLButtonElement>(null);
  useSequenceStageInset(ref);
  return <button ref={ref} type="button" className="sequence-dock-launcher" title={title}
    onPointerDown={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()} onClick={onOpen}>
    <span className="sequence-launcher-title"><span aria-hidden="true">▶ </span>播放线 · {title}</span>
    {count > 1 && <span> · {count} 条</span>}
  </button>;
}
