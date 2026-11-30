import type { ChatSequenceGrant } from "./localChat";

export interface SequenceOpenRequest {
  projectId: string;
  sequenceId: string;
  slotId?: string;
  play?: boolean;
}

export function openChatSequence(request: SequenceOpenRequest) {
  window.dispatchEvent(new CustomEvent("canvas-video-sequence:open", { detail: request }));
}

export function sequenceScopeLabel(grant: ChatSequenceGrant) {
  return grant.library.scope === "project" ? "当前项目" : grant.library.scope === "folder" ? "所选文件夹" : "全部素材";
}

type ManualGrant = { grant: ChatSequenceGrant; consume: () => void };
const manualGrants = new Map<string, ManualGrant>();

export function holdManualSequenceGrant(projectId:string, nodeId:string, provider:string, account:string, item:ManualGrant) {
  const key = JSON.stringify([projectId,nodeId,provider,account]);
  manualGrants.set(key,item);
  return () => { if (manualGrants.get(key) === item) manualGrants.delete(key); };
}

export function takeManualSequenceGrant(projectId:string, nodeId:string, provider:string, account?:string | null) {
  if (!account) return {};
  const key = JSON.stringify([projectId,nodeId,provider,account]);
  const item = manualGrants.get(key);
  if (!item) return {};
  manualGrants.delete(key);
  item.consume();
  return { sequenceGrant:item.grant, sequenceGrantAccount:account };
}
