import { useLayoutEffect, useRef, useState } from "react";
import { Pencil } from "lucide-react";
import { voiceLanguageLabel } from "../../lib/voiceCard";
import { formatVoicePrompt, splitVoicePrompt, type VoiceCardPrompt } from "../../lib/voicePromptOptimization";
import { CanvasInput, CanvasTextarea } from "../CanvasTextarea";

export function VoicePromptPreview({ draft, disabled, update, readText }: {
  draft: VoiceCardPrompt; disabled: boolean; update: (changes: Partial<VoiceCardPrompt>) => void; readText: () => string;
}) {
  const [raw, setRaw] = useState(false);
  const peek = useRef<HTMLButtonElement>(null), editor = useRef<HTMLDivElement>(null);
  const moveFocus = useRef(false);
  useLayoutEffect(() => {
    if (moveFocus.current) {
      (draft.expanded ? editor.current?.querySelector<HTMLElement>("input,textarea") : peek.current)?.focus({ preventScroll: true });
      moveFocus.current = false;
    }
  }, [draft.expanded]);
  const expand = (expanded: boolean) => { moveFocus.current = true; update({ expanded }); };
  const text = draft.edited ?? draft.result;
  const { control, body } = splitVoicePrompt(text);
  const edit = (edited: string) => update({ edited: edited === draft.result ? undefined : edited });
  if (!draft.expanded) return <button ref={peek} type="button" className="h3-prompt-peek voice-opt-peek" disabled={disabled}
    aria-expanded="false" aria-label="展开编辑优化后提示词" onClick={() => expand(true)}>
    <span className="h3-peek-facts">{draft.paused ? "已停用 · 运行时使用原文" : [voiceLanguageLabel(draft.language), control].filter(Boolean).join(" · ")}</span>
    <span className="h3-peek-excerpt">{body || "配音台词为空"}</span><span className="h3-peek-cue"><Pencil size={11} />点击展开编辑</span>
  </button>;
  return <div ref={editor} className="h3-prompt-editor">
    <div className="h3-editor-bar">
      <div role="group" aria-label="优化后提示词编辑视图">
        <button type="button" aria-pressed={!raw} onClick={() => setRaw(false)}>结构化</button>
        <button type="button" aria-pressed={raw} onClick={() => setRaw(true)}>原文 (Raw)</button>
      </div>
      {draft.edited !== undefined && <button type="button" disabled={disabled} onClick={() => update({ edited: undefined })}>还原</button>}
      <button type="button" disabled={disabled} aria-expanded="true" onClick={() => expand(false)}>收起</button>
    </div>
    {raw ? <CanvasTextarea className="h3-raw-field" aria-label="优化后提示词全文" rows={5} disabled={disabled}
      value={text} readCurrentValue={readText} onValueChange={edit} /> : <>
      <label className="h3-struct-field"><span>表演指令 (...)</span>
        <CanvasInput aria-label="表演指令 (英文)" value={control} disabled={disabled} spellCheck={false}
          readCurrentValue={() => splitVoicePrompt(readText()).control}
          onValueChange={value => edit(formatVoicePrompt(value.replace(/[^A-Za-z0-9 ,.'’!?-]/g, "").replace(/^[^A-Za-z]+/, ""), splitVoicePrompt(readText()).body))} />
      </label>
      <label className="h3-struct-field"><span>配音台词正文</span>
        <CanvasTextarea aria-label="配音台词正文" value={body} rows={3} disabled={disabled}
          readCurrentValue={() => splitVoicePrompt(readText()).body}
          onValueChange={value => edit(formatVoicePrompt(splitVoicePrompt(readText()).control, value))} />
      </label>
    </>}
  </div>;
}
