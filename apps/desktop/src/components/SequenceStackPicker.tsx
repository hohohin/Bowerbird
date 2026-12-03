import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { adjacentSequenceStackMember, sequenceStackMemberStatus, type SequenceSlot, type SequenceStackInfo } from "../lib/canvasVideoSequence";
import { sequenceMediaUrl } from "../lib/sequenceSlotMedia";

interface StackControls {
  stack: SequenceStackInfo;
  slots: readonly SequenceSlot[];
  slotId: string;
  disabled: boolean;
  onChoose: (nodeId: string) => void;
}

export function SequenceStackNavigation({ stack, slots, slotId, disabled, onChoose }: StackControls) {
  return <>
    {([-1, 1] as const).map(delta => {
      const member = adjacentSequenceStackMember(stack, slots, slotId, delta);
      return <button key={delta} type="button" aria-label={delta < 0 ? "上一个组图素材" : "下一个组图素材"}
        disabled={disabled || !member} onClick={() => { if (member) onChoose(member.nodeId); }}>
        {delta < 0 ? "‹" : "›"}
      </button>;
    })}
  </>;
}

const triggerSelector = "[data-sequence-stack-trigger]";

export function SequenceStackPicker({ viewport, anchorLeft, onClose, ...controls }: StackControls & {
  viewport: RefObject<HTMLDivElement | null>;
  anchorLeft: number;
  onClose: () => void;
}) {
  const { stack, slots, slotId, disabled, onChoose } = controls;
  const picker = useRef<HTMLDivElement>(null), closeButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<() => void>(() => {});
  const close = useRef(onClose);
  close.current = onClose;

  useLayoutEffect(() => {
    const element = picker.current, scroll = viewport.current;
    const host = element?.parentElement;
    const anchor = scroll?.querySelector<HTMLElement>(`[data-slot-id="${CSS.escape(slotId)}"]`);
    if (!element || !host || !scroll || !anchor) return;
    const windowControls = host.parentElement?.querySelector<HTMLElement>(".sequence-dock-window-controls");
    const update = () => {
      const view = scroll.getBoundingClientRect();
      const bounds = host.getBoundingClientRect();
      const shot = anchor.getBoundingClientRect();
      const minLeft = view.left + 2;
      let left = Math.max(minLeft, Math.min(view.right - element.offsetWidth - 2, shot.left));
      let top = Math.max(view.top, Math.min(view.bottom, shot.top));
      const actions = windowControls?.getBoundingClientRect();
      if (actions && left + element.offsetWidth + 4 > actions.left) {
        const spaceBeforeControls = actions.left - element.offsetWidth - 4;
        if (spaceBeforeControls >= minLeft) left = spaceBeforeControls;
        else top = Math.min(top, actions.top);
      }
      element.style.left = Math.round(left - bounds.left) + "px";
      element.style.top = Math.round(top - bounds.top - 4) + "px";
      const minTop = Math.max(0, host.closest(".canvas-stage")?.getBoundingClientRect().top ?? 0) + 4;
      element.style.maxHeight = Math.max(0, Math.floor(top - 4 - minTop)) + "px";
    };
    const observer = new ResizeObserver(update);
    observer.observe(host);
    observer.observe(scroll);
    observer.observe(anchor);
    if (windowControls) observer.observe(windowControls);
    scroll.addEventListener("scroll", update, { passive: true });
    update();
    return () => { observer.disconnect(); scroll.removeEventListener("scroll", update); };
  }, [viewport, slotId, anchorLeft]);

  useEffect(() => {
    const trigger = document.activeElement instanceof HTMLElement && document.activeElement.matches(triggerSelector)
      ? document.activeElement : null;
    const element = picker.current;
    returnFocus.current = () => {
      const anchor = viewport.current?.querySelector<HTMLElement>(`[data-slot-id="${CSS.escape(slotId)}"]`);
      (trigger?.isConnected ? trigger : anchor?.querySelector<HTMLElement>(triggerSelector) ?? anchor)?.focus({ preventScroll: true });
    };
    function dismiss(event: globalThis.PointerEvent) {
      if (event.target instanceof Element && !element?.contains(event.target) && !event.target.closest(triggerSelector)) close.current();
    }
    function escape(event: globalThis.KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      close.current();
      returnFocus.current();
    }
    closeButton.current?.focus({ preventScroll: true });
    document.addEventListener("pointerdown", dismiss, true);
    window.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("pointerdown", dismiss, true);
      window.removeEventListener("keydown", escape, true);
      if (element?.contains(document.activeElement)) returnFocus.current();
    };
  }, [viewport, slotId]);

  return <div className="sequence-stack-picker" ref={picker} role="group" aria-label="切换组图素材">
    <div className="sequence-stack-picker-header">
      <strong aria-live="polite">组图成员 · 第 {stack.currentIndex + 1}/{stack.members.length} 项</strong>
      <SequenceStackNavigation {...controls}/>
      <button type="button" ref={closeButton} aria-label="关闭组图素材选择" onClick={() => {
        returnFocus.current();
        onClose();
      }}>×</button>
    </div>
    <div className="sequence-stack-picker-grid">
      {stack.members.map(member => {
        const status = sequenceStackMemberStatus(member, slots, slotId);
        const active = member.index === stack.currentIndex;
        return <button type="button" key={member.nodeId} className="sequence-stack-member"
          aria-label={`第 ${member.index + 1} 项 · ${member.name}${status ? ` · ${status}` : ""}`}
          aria-pressed={active} disabled={disabled || !!status} title={member.name}
          onClick={() => { if (!active) onChoose(member.nodeId); }}>
          <span className="sequence-stack-thumb" aria-hidden="true">
            {member.thumbPath && <img src={sequenceMediaUrl(member.thumbPath, member.assetId ?? member.nodeId)}
              alt="" loading="lazy" draggable={false} onError={e => { e.currentTarget.hidden = true; }}/>}
          </span>
          <span className="sequence-stack-caption">#{member.index + 1}{status && <small>{status}</small>}</span>
        </button>;
      })}
    </div>
  </div>;
}
