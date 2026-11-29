import { userErrorMessage } from "../lib/userError";
import { useEffect, useId, useRef, useState, type CSSProperties } from "react";
import { canvasCardNameError } from "../lib/canvasCardNames";

export function CanvasCardName({ id, name, names, activeIds, nameCounts, style, disabled, onSave, sectionMenu }: {
  id: string; name: string; names: Record<string, string>; activeIds: Set<string>; nameCounts: Map<string, number>; style?: CSSProperties;
  disabled?: boolean; onSave: (name: string) => Promise<void>;
  sectionMenu?: (event: React.MouseEvent<HTMLElement>, id: string) => void;
}) {
  const [draft, setDraft] = useState(name);
  const [saveError, setSaveError] = useState("");
  const saving = useRef(false);
  const cancelBlur = useRef(false);
  const messageId = useId();
  useEffect(() => { setDraft(name); setSaveError(""); }, [name]);
  const validationError = canvasCardNameError(id, draft, names, activeIds, nameCounts);
  const error = validationError || saveError;
  async function commit() {
    if (cancelBlur.current || validationError || draft.trim() === name || saving.current) return;
    saving.current = true;
    setSaveError("");
    try { await onSave(draft.trim()); }
    catch (error) { setSaveError(String(error instanceof Error ? error.message : error)); }
    finally { saving.current = false; }
  }
  return <div className={`canvas-card-name ${sectionMenu ? "is-section-name" : ""} ${error ? "is-invalid" : ""}`} data-card-name={id} style={style}
    onPointerDown={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()}
    onClick={event => event.stopPropagation()} onContextMenu={event => sectionMenu ? sectionMenu(event, id) : event.stopPropagation()}>
    <input aria-label="卡片名称" title={name} value={draft} maxLength={80} disabled={disabled}
      aria-invalid={!!error} aria-describedby={error ? messageId : undefined}
      style={{ width: `${Math.max(8, [...draft].reduce((width, char) => width + (char.charCodeAt(0) > 255 ? 2 : 1), 2))}ch` }}
      onChange={event => { setDraft(event.target.value); setSaveError(""); }} onBlur={() => void commit()}
      onKeyDown={event => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Enter") { event.preventDefault(); event.currentTarget.blur(); }
        if (event.key === "Escape") {
          event.preventDefault();
          setDraft(name);
          setSaveError("");
          cancelBlur.current = true;
          event.currentTarget.blur();
          cancelBlur.current = false;
        }
      }} />
    {error && <span id={messageId} role="alert">{userErrorMessage(error, "名称未保存，请稍后重试。")}</span>}
  </div>;
}
