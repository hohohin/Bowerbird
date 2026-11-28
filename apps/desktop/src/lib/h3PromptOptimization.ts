import type { ComfyVideoMode, ComfyVideoOptions } from "./comfyVideo";

export interface H3R2VPromptReferences {
  referenceImageCount: number;
  referenceVideoCount: number;
  referenceAudioCount: number;
}

export interface H3PromptInput extends Partial<H3R2VPromptReferences> {
  prompt: string; mode: ComfyVideoMode; seconds: number; ratio: ComfyVideoOptions["ratio"];
  firstFrameCount: number; lastFrameCount: number;
  audioReference?: true;
}

export function h3R2VPromptReferences(references: import("./comfyVideo").H3VideoReferences): H3R2VPromptReferences {
  return { referenceImageCount: references.referenceImages?.length ?? 0, referenceVideoCount: references.referenceVideos?.length ?? 0,
    referenceAudioCount: references.referenceAudios?.length ?? 0 };
}

/** Keep explicit reference roles and reject tags that cannot exist in the submitted graph. */
export function restoreH3R2VReferences(original: string, optimized: string, counts: Partial<H3R2VPromptReferences>): string {
  const tags = /<(Picture|Video|Audio) (\d+)>/gi;
  const limits = { picture: counts.referenceImageCount ?? 0, video: counts.referenceVideoCount ?? 0,
    audio: (counts.referenceAudioCount ?? 0) + (counts.referenceVideoCount ?? 0) };
  const found = new Set<string>();
  for (const match of optimized.matchAll(tags)) {
    const type = match[1].toLowerCase() as keyof typeof limits;
    const index = Number(match[2]);
    if (index < 1 || index > limits[type]) return original;
    found.add(match[0].toLowerCase());
  }
  return [...original.matchAll(tags)].every(match => found.has(match[0].toLowerCase())) ? optimized : original;
}

export interface H3ImagePromptInput {
  prompt: string; ratio: string; referenceCount: number;
}

const cardToken = /@\[([^\]]*)\]/g;
const pictureTag = /<Picture\s+(\d+)>/gi;
const retiredImageMarker = /\{\{REF_\d+\}\}/i;

export function prepareH3ImageOptimizationSource(prompt: string, referenceCount: number, references: Record<string, string> = {}): string {
  const source = prompt.replace(cardToken, (token, id: string) => Object.prototype.hasOwnProperty.call(references, id) ? references[id] : token);
  if (source.match(cardToken) || retiredImageMarker.test(source)) throw new Error("提示词中有尚未解析的引用，请检查素材或文本连接后再优化");
  return source.replace(/@(?:图片|图|image)([1-9][0-9]*)/gi, (token, digits: string) => {
    const index = Number(digits);
    return index <= referenceCount ? `<Picture ${index}>` : token;
  });
}

export function restoreImageOptimization(sourcePrompt: string, result: string, referenceCount: number, originalDraft = sourcePrompt) {
  const original = { text: originalDraft, keptOriginal: true };
  if (!result.trim() || result.match(cardToken) || retiredImageMarker.test(result) || /<(?:Video|Audio)\s+\d+>/i.test(result)) return original;

  const found = new Set<number>();
  for (const [, digits] of result.matchAll(pictureTag)) {
    const index = Number(digits);
    if (index < 1 || index > referenceCount) return original;
    found.add(index);
  }
  if ([...sourcePrompt.matchAll(pictureTag)].some(([, digits]) => !found.has(Number(digits)))) return original;
  return { text: result.trim().replace(pictureTag, (_, digits: string) => `<Picture ${Number(digits)}>`), keptOriginal: false };
}

/** Send only generation constraints, never local endpoints, paths or asset identifiers. */
export function h3OptimizationInstruction(input: H3PromptInput | H3ImagePromptInput): string {
  const { prompt: _source, ...parameters } = input;
  return `bowerbird:cloud-text-skill:v1\n${JSON.stringify({ id: "referenceCount" in input ? "h3-image-prompt" : "h3-video-prompt", parameters })}`;
}

/** Legacy body-only results carried the field label; a complete H3 structure keeps both label and sound fields. */
export function cleanH3OptimizedPrompt(text: string): string {
  if (/(?:^|\n)[\t ]*(?:subject_definitions|retention_analysis|detailed_description|overall_soundscape|non_diegetic_music)[\t ]*[:：]/i.test(text)) return text.trim();
  return text.replace(/^[\t ]*integrated_multimodal_description[\t ]*[:：][\t ]*/gim, "").trim();
}

export function restoreH3VideoAudioReference(original: string, optimized: string): string {
  const tags = /<Audio\s+\d+>/gi;
  const references = optimized.match(tags) ?? [];
  // A connected Ref2VA recording may be cited in multiple sections.
  if (references.some(tag => tag !== "<Audio 1>") || !references.length && original.match(tags)) return original;
  return optimized;
}
