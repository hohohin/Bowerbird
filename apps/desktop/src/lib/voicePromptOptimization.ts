import type { WorkflowNode, WorkflowValue } from "./canvasWorkflow";

export interface VoicePromptInput {
  prompt: string;
  language: string;
  voiceId: string;
  hasTranscript: boolean;
}

export interface VoiceCardPrompt {
  language: string;
  voiceId: string;
  source: string;
  result: string;
  original: string;
  edited?: string;
  paused?: boolean;
  expanded?: boolean;
}

export function voiceDraftForResult(input: VoicePromptInput, result: string, original = input.prompt): VoiceCardPrompt {
  return { voiceId: input.voiceId, language: input.language, source: input.prompt, result, original };
}

export function voicePromptPatch(draft: VoiceCardPrompt) {
  return { voicePrompt: draft, prompt: draft.paused ? draft.original : draft.edited ?? draft.result };
}

export function voiceCardDraft(node: WorkflowNode) {
  const draft = node.voicePrompt;
  if (node.kind === "voice" && draft && voicePromptPatch(draft).prompt === node.prompt) return draft;
}

export function voiceOriginalPrompt(node: WorkflowNode) {
  return voiceCardDraft(node)?.original ?? node.prompt;
}

export function voiceDraftStale(node: WorkflowNode, draft: VoiceCardPrompt) {
  return draft.original.trim() !== draft.source.trim() || draft.language !== (node.voice?.language || "auto") || draft.voiceId !== node.voice?.id;
}

export function voiceOptimizationInstruction({ language, hasTranscript }: VoicePromptInput) {
  return `bowerbird:cloud-text-skill:v1\n${JSON.stringify({ id: "voxcpm-voice-prompt", parameters: { language, hasTranscript, mode: "speech" } })}`;
}

export function splitVoicePrompt(text: string) {
  const value = text.trimStart();
  const prefix = /^\(([A-Za-z][A-Za-z0-9 ,.'’!?-]*)\)/.exec(value);
  return prefix ? { control: prefix[1], body: value.slice(prefix[0].length).trimStart() } : { control: "", body: value };
}

export function formatVoicePrompt(control: string, body: string) {
  return control.trim() ? `(${control})${body.trimStart()}` : body;
}

export function cleanVoiceOptimizedPrompt(text: string) {
  const { control, body } = splitVoicePrompt(text);
  if (!control || !body.trim() || splitVoicePrompt(body).control || /(?:^|\n)\s*```/.test(body)) {
    throw new Error("Cloud DSH 未返回有效的表演指令和配音台词，请查看优化记录");
  }
  return formatVoicePrompt(control.trim(), body.trim());
}

export function voiceLinkedText(values?: readonly WorkflowValue[]) {
  return (values ?? []).map(value => value.text).filter(Boolean).join("\n").trim();
}

export function voiceSpeechText(node: WorkflowNode, values?: readonly WorkflowValue[]) {
  const draft = voiceCardDraft(node);
  if (draft && !draft.paused && !draft.source.trim()) return node.prompt.trim();
  const { control, body } = splitVoicePrompt(node.prompt);
  return formatVoicePrompt(control, [voiceLinkedText(values), body].filter(Boolean).join("\n")).trim();
}
