import { readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson, sha256Hex } from "../kernel/tool-ledger.ts";

const PREFIX = "bowerbird:cloud-text-skill:v1\n";
const LEGACY_EDITOR = "你是文本编辑器中的写作助手。引用文字是 JSON，segment 为当前段落，conversation 为本气泡的对话历史。按用户要求回答或写作，返回可直接插入文档的 Markdown 正文，不要附加完成说明，不要生成图片或调用生图工具。\n用户要求：";
const SKILL_IDS = ["h3-video-prompt", "h3-image-prompt", "voxcpm-voice-prompt", "text-editor"] as const;
type SkillId = typeof SKILL_IDS[number];
const VOICE_LANGUAGES = new Set(("auto zh yue zh-sc zh-db zh-wu zh-hn zh-sx zh-sd zh-tj zh-mn en ja ko fr de es ru it pt ar th vi id ms hi tr nl pl sv da no fi el he sw km lo my tl").split(" "));
export interface CloudTextSkillSnapshot {
  id: SkillId;
  version: 1;
  sha256: string;
  instructions: string;
  instruction: string;
  parameters: Record<string, unknown>;
  reasoningEffort?: "high";
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("cloud_text_skill_request_invalid");
  return value as Record<string, unknown>;
}

function h3Parameters(value: unknown): Record<string, unknown> {
  const p = record(value);
  const r2v = p.mode === "r2v";
  const counts = { referenceImageCount: 9, referenceVideoCount: 3, referenceAudioCount: 3 };
  const mediaKeys = r2v ? Object.keys(counts) : ["audioReference"];
  if (Object.keys(p).some(key => !["mode", "seconds", "ratio", "firstFrameCount", "lastFrameCount", ...mediaKeys].includes(key)) ||
      !["text", "reference", "frames", "r2v"].includes(String(p.mode)) ||
      typeof p.seconds !== "number" || !Number.isFinite(p.seconds) || p.seconds <= 0 || p.seconds > 120 ||
      !["9:16", "16:9", "4:3", "3:4", "1:1", "auto"].includes(String(p.ratio)) ||
      ![0, 1].includes(p.firstFrameCount as number) || ![0, 1].includes(p.lastFrameCount as number) ||
      (p.audioReference !== undefined && p.audioReference !== true) ||
      (r2v && (p.firstFrameCount !== 0 || p.lastFrameCount !== 0 || Object.entries(counts).some(([key, limit]) => {
        const count = p[key];
        return typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || count > limit;
      }))) ||
      (p.mode === "text" && (p.firstFrameCount !== 0 || p.lastFrameCount !== 0)) ||
      (p.mode === "reference" && p.lastFrameCount !== 0)) throw new Error("cloud_text_skill_parameters_invalid");
  return p;
}

function imageParameters(value: unknown): Record<string, unknown> {
  const p = record(value);
  if (Object.keys(p).some(key => !["referenceCount", "ratio"].includes(key)) ||
      typeof p.referenceCount !== "number" || !Number.isSafeInteger(p.referenceCount) || p.referenceCount < 0 ||
      typeof p.ratio !== "string" || !/^(?:auto|[1-9][0-9]{0,8}:[1-9][0-9]{0,8})$/.test(p.ratio)) {
    throw new Error("cloud_text_skill_parameters_invalid");
  }
  return p;
}

function voiceParameters(value: unknown): Record<string, unknown> {
  const p = record(value);
  if (Object.keys(p).some(key => !["language", "mode", "hasTranscript", "voiceName"].includes(key)) ||
      typeof p.language !== "string" || !VOICE_LANGUAGES.has(p.language) || p.mode !== "speech" ||
      typeof p.hasTranscript !== "boolean" || (p.voiceName !== undefined &&
        (typeof p.voiceName !== "string" || !p.voiceName.trim() || p.voiceName.length > 80 || /[\\/\u0000-\u001f]|\.(?:wav|mp3|flac|m4a|ogg|aac|opus)\s*$/i.test(p.voiceName)))) {
    throw new Error("cloud_text_skill_parameters_invalid");
  }
  return p;
}

function parseRequest(goal: string): Record<string, unknown> | undefined {
  try {
    if (goal.startsWith(PREFIX)) return record(JSON.parse(goal.slice(PREFIX.length)));
    // Compatibility for released clients: discard their method body entirely.
    if (/^---\r?\nname: h3-video-prompt\r?\n/.test(goal)) {
      const marker = "\n\n本次生成参数：";
      const start = goal.lastIndexOf(marker);
      if (start < 0) throw new Error("missing_parameters");
      return { id: "h3-video-prompt", parameters: JSON.parse(goal.slice(start + marker.length)) };
    }
    if (goal.startsWith(LEGACY_EDITOR)) return { id: "text-editor", instruction: goal.slice(LEGACY_EDITOR.length) };
  } catch { throw new Error("cloud_text_skill_request_invalid"); }
}

/** Resolve only trusted IDs; never treat a client-supplied path or Skill body as executable policy. */
export function resolveCloudTextSkill(goal: string, directory?: string): CloudTextSkillSnapshot | undefined {
  const request = parseRequest(goal);
  return request && loadCloudTextSkill(request, directory);
}

export function loadCloudTextSkill(request: Record<string, unknown>, directory = process.env.BOWERBIRD_TEXT_SKILL_DIR ?? join(import.meta.dirname, "text")): CloudTextSkillSnapshot {
  if (Object.keys(request).some(key => !["id", "parameters", "instruction"].includes(key)) ||
      !SKILL_IDS.includes(request.id as SkillId)) throw new Error("cloud_text_skill_request_invalid");
  const id = request.id as SkillId;
  const parameters = id === "h3-video-prompt" ? h3Parameters(request.parameters) : id === "h3-image-prompt" ? imageParameters(request.parameters)
    : id === "voxcpm-voice-prompt" ? voiceParameters(request.parameters) : {};
  if ((id !== "text-editor" && request.instruction !== undefined) ||
      (id === "text-editor" && (request.parameters !== undefined || typeof request.instruction !== "string" || !request.instruction.trim()))) {
    throw new Error("cloud_text_skill_request_invalid");
  }
  const instructions = readFileSync(join(directory, id, "SKILL.md"), "utf8");
  if (!instructions.trim() || instructions.length > 20000) throw new Error("cloud_text_skill_file_invalid");
  return { id, version: 1, sha256: sha256Hex(instructions), instructions,
    instruction: id === "text-editor" ? request.instruction as string : "", parameters,
    ...(id === "text-editor" ? {} : { reasoningEffort: "high" as const }) };
}

/** Checkpoints keep the exact method used by this run, even after a VPS file update. */
export function validateCloudTextSkillSnapshot(value: unknown): CloudTextSkillSnapshot {
  const snapshot = record(value);
  if (!SKILL_IDS.includes(snapshot.id as SkillId) || snapshot.version !== 1 ||
      typeof snapshot.instructions !== "string" || !snapshot.instructions.trim() || snapshot.instructions.length > 20000 ||
      snapshot.sha256 !== sha256Hex(snapshot.instructions) || typeof snapshot.instruction !== "string" ||
      (snapshot.reasoningEffort !== undefined && (snapshot.id === "text-editor" || snapshot.reasoningEffort !== "high"))) {
    throw new Error("cloud_text_skill_snapshot_invalid");
  }
  if (snapshot.id === "h3-video-prompt") h3Parameters(snapshot.parameters);
  else if (snapshot.id === "h3-image-prompt") imageParameters(snapshot.parameters);
  else if (snapshot.id === "voxcpm-voice-prompt") voiceParameters(snapshot.parameters);
  else if (canonicalJson(record(snapshot.parameters)) !== "{}") throw new Error("cloud_text_skill_snapshot_invalid");
  return snapshot as unknown as CloudTextSkillSnapshot;
}
