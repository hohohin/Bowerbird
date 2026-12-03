import { invoke } from "@tauri-apps/api/core";
export type SequenceSlotKind = "clip" | "generation" | "bridge";
export type SequenceTransition = {
    type: "cut";
} | {
    type: "dissolve";
    durationMs: number;
};
export interface SequenceClip {
    inMs: number;
    outMs: number;
    speed: number;
    volume: number;
    muted: boolean;
    fadeInMs: number;
    fadeOutMs: number;
    beatLabel?: string;
    sourceReason?: string;
}
export interface SequenceSlot {
    id: string;
    slotKind: SequenceSlotKind;
    sourceNodeId: string;
    primaryNodeId: string;
    activeTakeId: string | null;
    plannedDurationMs: number;
    transition: SequenceTransition;
    takes: {
        id: string;
        nodeId: string;
        assetId: string;
        sourceVersion: string;
        outputKey: string | null;
    }[];
    state: "ready" | "pending" | "unavailable";
    prompt: string | null;
    referenceAssetId: string | null;
    mediaError: string | null;
    assetId: string | null;
    clip: SequenceClip | null;
    effectiveMs: number;
    startMs: number;
}

export interface SequenceStackMember {
    nodeId: string;
    assetId: string | null;
    name: string;
    index: number;
    total: number;
    isVideo: boolean;
    thumbPath: string | null;
    storePath: string | null;
}

export interface SequenceStackInfo {
    anchorId: string;
    currentIndex: number;
    members: readonly SequenceStackMember[];
}

export function sequenceStackMemberStatus(member: SequenceStackMember, slots: readonly SequenceSlot[], slotId: string) {
    if (!member.isVideo) return "非视频";
    if (slots.some(slot => slot.id !== slotId &&
        (slot.primaryNodeId === member.nodeId || slot.takes.some(take => take.nodeId === member.nodeId)))) return "已用";
    return null;
}

export function adjacentSequenceStackMember(stack: SequenceStackInfo, slots: readonly SequenceSlot[], slotId: string, delta: number) {
    const { currentIndex, members } = stack;
    for (let step = 1; step < members.length; step++) {
        const member = members[(currentIndex + delta * step + members.length) % members.length];
        if (!sequenceStackMemberStatus(member, slots, slotId)) return member;
    }
    return null;
}

export interface SequenceBgm {
    assetId: string;
    volume: number;
    fadeInMs: number;
    fadeOutMs: number;
    offsetMs: number;
    loop: boolean;
}

export interface SequenceVoiceClip {
    id: string;
    voiceNodeId: string | null;
    assetId: string | null;
    linkedSlotId: string | null;
    startMs: number;
    inMs: number;
    outMs: number;
    volume: number;
    muted: boolean;
    duckBgmDb: number;
    state: "ready" | "pending" | "unavailable";
    sourceVersion: string | null;
    sourceDurationMs: number | null;
}
export type SequenceVoiceSource = {voiceNodeId: string; assetId?: never} | {assetId: string; voiceNodeId?: never};
export type SequenceVoicePatch = Partial<Pick<SequenceVoiceClip, "startMs" | "inMs" | "volume" | "muted" | "duckBgmDb" | "linkedSlotId">> & {outMs?: number | null};

export interface CanvasVideoSequenceSnapshot {
    voiceClips?: SequenceVoiceClip[];
    bgm: SequenceBgm | null;
    id: string;
    projectId: string;
    title: string;
    revision: number;
    loose?: boolean;
    sectionNodeId: string | null;
    aspectRatio: string;
    fpsNum: number;
    fpsDen: number;
    durationMs: number;
    slots: SequenceSlot[];
    latestExport: {
        id: string;
        status: "queued" | "running" | "succeeded" | "failed" | "cancelled" | "interrupted";
        progress: number;
        outputAssetId: string | null;
        outputNodeId: string | null;
        errorCode: string | null;
        errorMessage: string | null;
    } | null;
}
export interface SequenceSlotInput {
    slotKind: SequenceSlotKind;
    primaryNodeId: string;
    plannedDurationMs?: number;
}
export type SequenceEditOp = {
    type: "create_sequence";
    nodeIds?: string[];
    slots?: SequenceSlotInput[];
    title?: string;
    aspectRatio?: string;
    sectionNodeId?: string;
} | ({
    type: "insert_slot";
    index: number;
} & SequenceSlotInput) | {
    type: "reorder_slots";
    orderedSlotIds: string[];
} | {
    type: "remove_slot";
    slotId: string;
} | ({
    type: "update_clip_range";
    nodeId: string;
    inMs: number;
    outMs: number;
} & Partial<Omit<SequenceClip, "inMs" | "outMs" | "beatLabel" | "sourceReason">>) | {
    type: "split_slot";
    slotId: string;
    atTimelineOffsetMs: number;
} | {
    type: "attach_alt_take";
    slotId: string;
    nodeId: string;
} | {
    type: "switch_active_take";
    slotId: string;
    takeId?: string;
    targetNodeId?: string;
} | {
    type: "replace_slot_node";
    slotId: string;
    nodeId: string;
} | {
    type: "set_transition";
    slotId: string;
    transition: SequenceTransition;
} | {
    type: "disconnect_slots";
    leftSlotId: string;
    rightSlotId: string;
} | {
    type: "join_sequences";
    leftSlotId: string;
    rightSlotId: string;
    otherSequenceId: string;
    otherRevision: number;
} | {
    type: "create_bridge";
    leftSlotId: string;
    rightSlotId: string;
    card: import("./canvasWorkflow").WorkflowNode;
} | {
    type: "create_derivative";
    slotId: string;
    card: import("./canvasWorkflow").WorkflowNode;
} | {
    type: "attach_voice_clip";
    startMs: number;
    linkedSlotId?: string | null;
} & SequenceVoiceSource | {
    type: "update_voice_clip";
    voiceClipId: string;
    patch: SequenceVoicePatch;
} | {
    type: "remove_voice_clip" | "align_slot_to_voice";
    voiceClipId: string;
} | {
    type: "set_bgm";
    bgm: SequenceBgm;
} | {
    type: "clear_bgm";
} | {
    type: "delete_sequence";
} | {
    type: "restore";
    token: string;
};
export interface SequenceMutation {
    sequenceId: string;
    revision: number;
    snapshot: CanvasVideoSequenceSnapshot | null;
    inverseOp: SequenceEditOp;
}
export const listCanvasSequences = (projectId: string, includeLoose = false) => invoke<CanvasVideoSequenceSnapshot[]>("canvas_sequence_list", { projectId, includeLoose });
export const mutateCanvasSequence = (projectId: string, sequenceId: string | null, expectedRevision: number | null, op: SequenceEditOp) => invoke<SequenceMutation>("canvas_sequence_mutate", { request: { projectId, sequenceId, expectedRevision, gestureId: crypto.randomUUID(), op } });
