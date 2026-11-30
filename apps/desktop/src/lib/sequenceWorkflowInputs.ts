import { newWorkflowNode, H3_R2V_INPUT_PORTS, type WorkflowNode, type WorkflowValue } from "./canvasWorkflow";
import { comfyVideoOptionsForMode, DEFAULT_COMFY_VIDEO } from "./comfyVideo";
import type { SequenceEditOp } from "./canvasVideoSequence";
import { captureSequenceBoundary, prepareSequenceReference, readSequencePlan, type SequenceFrameBinding } from "./sequenceSlotMedia";

type SlotBinding = Omit<SequenceFrameBinding, "position">;
export interface SequenceWorkflowInputs {
  firstFrame?: SequenceFrameBinding;
  lastFrame?: SequenceFrameBinding;
  referenceVideo?: SlotBinding;
}
export interface FrozenSequenceInputs {
  revision: number;
  firstFrame?: string;
  lastFrame?: string;
  referenceVideo?: string;
}

export function sequenceBridgeOp(projectId: string, sequenceId: string, leftSlotId: string, rightSlotId: string, x: number, y: number): SequenceEditOp {
  const card = newWorkflowNode("comfy-video", x, y, "comfy-video");
  card.comfyVideo = { ...DEFAULT_COMFY_VIDEO, mode: "frames" };
  card.prompt = "从首帧自然过渡至尾帧，保持主体和运动连贯。";
  card.sequenceInputs = { firstFrame: {projectId, sequenceId, slotId: leftSlotId, position: "last"},
    lastFrame: {projectId, sequenceId, slotId: rightSlotId, position: "first"} };
  return { type: "create_bridge", leftSlotId, rightSlotId, card };
}

export function sequenceDerivativeOp(projectId: string, sequenceId: string, slotId: string, x: number, y: number): SequenceEditOp {
  const card = newWorkflowNode("comfy-video", x, y, "comfy-video");
  card.comfyVideo = comfyVideoOptionsForMode(DEFAULT_COMFY_VIDEO, "r2v");
  card.prompt = "参考 <Video 1> 的镜头内容和运动，生成一个备选镜头。";
  card.sequenceInputs = {referenceVideo: {projectId, sequenceId, slotId}};
  return { type: "create_derivative", slotId, card };
}

/** The executor calls this only after a run has been accepted. Both bridge ends share one plan revision. */
export async function freezeSequenceInputs(projectId: string, node: WorkflowNode, runId: string, automatic: boolean,
  halted: () => boolean, services = { readSequencePlan, captureSequenceBoundary, prepareSequenceReference }): Promise<FrozenSequenceInputs|undefined> {
  const bindings = node.sequenceInputs ?? (node.sequenceReference ? { firstFrame: node.sequenceReference } : undefined);
  if (!bindings) return;
  if (automatic) throw new Error("请手动运行此卡片以使用播放线镜头");
  const anchor = bindings.firstFrame ?? bindings.lastFrame ?? bindings.referenceVideo;
  if (!anchor || Object.values(bindings).some(binding => binding.projectId !== projectId || binding.sequenceId !== anchor.sequenceId))
    throw new Error("播放线引用属于其他项目或序列");
  const plan = await services.readSequencePlan(projectId, anchor.sequenceId);
  const result: FrozenSequenceInputs = {revision: plan.revision};
  for (const name of ["firstFrame", "lastFrame", "referenceVideo"] as const) {
    const binding = bindings[name];
    if (!binding) continue;
    if (halted()) return;
    const segment = plan.segments.find(item => item.slotId === binding.slotId);
    if (!segment?.path) throw new Error("镜头已移除或原件不可用");
    const key = {projectId, sequenceId: anchor.sequenceId, slotId: binding.slotId, revision: plan.revision};
    const asset = name === "referenceVideo" ? await services.prepareSequenceReference(key, runId)
      : await services.captureSequenceBoundary(key, segment, bindings[name]!.position);
    result[name] = asset.id;
  }
  return halted() ? undefined : result;
}

export function bindSequenceInputValues(node: WorkflowNode, frozen: FrozenSequenceInputs, values: Record<string, WorkflowValue[]>) {
  const insert = (port: string, assetId?: string) => {
    if (assetId) values[port] = [{type:"image", assetIds:[assetId]}, ...(values[port] ?? []).filter(value => !value.assetIds?.includes(assetId))];
  };
  if (node.kind === "comfy-video") {
    insert("first-frame", frozen.firstFrame);
    insert("last-frame", frozen.lastFrame);
    insert(H3_R2V_INPUT_PORTS.video, frozen.referenceVideo);
  } else if (node.kind === "generation" && node.generation?.media === "video") {
    insert("image", frozen.lastFrame);
    insert("image", frozen.firstFrame);
  } else throw new Error("播放线输入仅用于视频生成卡片");
}
