import { useEffect, useRef, useState } from "react";
import { voiceApi } from "../../lib/voice";
import { listen } from "@tauri-apps/api/event";
import { listCanvasSequences, mutateCanvasSequence, type CanvasVideoSequenceSnapshot as Sequence, type SequenceEditOp, type SequenceMutation, type SequenceSlotInput } from "../../lib/canvasVideoSequence";
import type { CanvasUndoEntry, ConsumeCanvasHistory } from "./useCanvasUndo";
type HistoryEntry = Extract<CanvasUndoEntry, {
    kind: "sequence";
}>;
interface Options {
    projectId: string | null;
    routeRevision: number;
    pushHistory: (entry: HistoryEntry) => void;
    beforeWrite: () => Promise<unknown>;
    focusCard: (nodeId: string, follow: boolean) => void;
    onError: (reason: unknown) => void;
}
type Chain = {
    attempts: number;
    tail: SequenceSlotInput;
    sequenceId: string | null;
};
type OpenRequest = {
    projectId: string;
    sequenceId: string;
    slotId?: string;
    play?: boolean;
};
export function useCanvasVideoSequence(options: Options) {
    const latest = useRef(options);
    latest.current = options;
    const [rows, setRows] = useState<Sequence[]>([]);
    const [chosen, setChosen] = useState<string | null>(null);
    const [selectedSlotId, setSelected] = useState<string | null>(null);
    const [selectionRequest, requestSelection] = useState(0);
    const [remembered, setRemembered] = useState<{ sequenceId: string; slotId: string | null } | null>(null);
    const closeSerial = useRef(0);
    const [playingSlot, setPlaying] = useState<string | null>(null);
    const [follow, setFollow] = useState(false);
    const [playRequest, setPlayRequest] = useState(0);
    const [draftId, setDraftId] = useState<string | null>(null);
    const chain = useRef<Chain | null>(null);
    const cache = useRef<Sequence[]>([]);
    const versions = useRef(new Map<string, number>());
    const reads = useRef(0);
    const queue = useRef<Promise<unknown>>(Promise.resolve());
    const current = (id: string) => latest.current.projectId === id && latest.current.routeRevision === options.routeRevision;
    function cancel() { chain.current = null; setDraftId(null); }
    async function refresh(project: string) {
        const serial = ++reads.current;
        const found = await listCanvasSequences(project, true);
        if (!current(project) || serial !== reads.current || !Array.isArray(found))
            return;
        cache.current = found;
        for (const s of found)
            versions.current.set(s.id, s.revision);
        setRows(found);
    }
    function schedule<T>(work: () => Promise<T>): Promise<T> {
        const origin = latest.current;
        const task = queue.current.then(() => {
            if (latest.current.projectId !== origin.projectId || latest.current.routeRevision !== origin.routeRevision) throw Error("项目已切换");
            return work();
        });
        queue.current = task.catch(() => { });
        return task;
    }
    const nextPlayRequest=useRef(0);
    function select(sequence: Sequence, slotId: string | null, focus: boolean) {
        setPlayRequest(0);
        setChosen(sequence.id);
        setSelected(slotId);
        requestSelection(request => request + 1);
        const slot = sequence.slots.find(s => s.id === slotId);
        if (focus && slot)
            latest.current.focusCard(slot.primaryNodeId, true);
    }
    useEffect(() => {
        const project = options.projectId;
        ++reads.current;
        cache.current = [];
        versions.current.clear();
        setRows([]);
        setChosen(null);
        setSelected(null);
        setRemembered(null);
        setPlaying(null);
        setPlayRequest(0);
        cancel();
        if (!project)
            return;
        let live = true;
        const fail = (error: unknown) => { if (live && current(project))
            latest.current.onError(error); };
        void refresh(project).catch(fail);
        let timer: ReturnType<typeof setTimeout>;
        const changed = (id: string) => {
            if (!live || id !== project) return;
            clearTimeout(timer);
            timer = setTimeout(() => void refresh(project).catch(fail), 24);
        };
        const stops = [
            listen<{projectId:string}>("canvas-sequence://updated", e => changed(e.payload.projectId)),
            listen<{projectId:string}>("local-chat://cards-changed", e => changed(e.payload.projectId)),
            listen<string>("project-canvas://nodes-changed", e => changed(e.payload)),
            voiceApi.onJobUpdated(job => {
                if (job.status === "succeeded" && job.purpose !== "preview" && cache.current.some(row => row.voiceClips?.some(clip => clip.voiceNodeId))) changed(job.project);
            })
        ];
        const open = (e: Event) => {
            const req = (e as CustomEvent<OpenRequest>).detail;
            if (req?.projectId !== project)
                return;
            void schedule(async () => {
                await refresh(project);
                if (!live || !current(project))
                    return;
                const seq = cache.current.find(s => s.id === req.sequenceId && !s.loose);
                if (!seq)
                    return;
                const slot = seq.slots.find(s => s.id === req.slotId) ?? seq.slots[0];
                select(seq, slot?.id ?? null, true);
                if (req.play)
                    setPlayRequest(++nextPlayRequest.current);
            }).catch(fail);
        };
        window.addEventListener("canvas-video-sequence:open", open);
        return () => { live = false; window.removeEventListener("canvas-video-sequence:open", open); clearTimeout(timer); for (const stop of stops) void stop.then(fn => fn()).catch(() => {}); };
    }, [options.projectId, options.routeRevision]);
    async function commit(project: string, id: string | null, revision: number | null, op: SequenceEditOp, record = true) {
        const closeAtStart = closeSerial.current;
        await latest.current.beforeWrite();
        if (!current(project))
            throw Error("项目已切换");
        const result = await mutateCanvasSequence(project, id, revision, op);
        if (current(project)) {
            versions.current.set(result.sequenceId, result.revision);
            if (record)
                latest.current.pushHistory({ kind: "sequence", projectId: project, sequenceId: result.sequenceId, op: result.inverseOp });
            const changed = result.snapshot;
            const other = cache.current.filter(s => s.id !== result.sequenceId);
            cache.current = changed ? [changed, ...other] : other;
            setRows(cache.current);
            if (changed && closeAtStart === closeSerial.current) { setPlayRequest(0); setChosen(changed.id); }
            // Re-read secondary chains and isolated endpoints changed by the same transaction.
            await refresh(project).catch(latest.current.onError);
        }
        return result;
    }
    function createFromCards(cards: SequenceSlotInput[]) {
        const project = latest.current.projectId;
        if (!project || cards.length < 2) return;
        cancel();
        void schedule(async () => {
            const op: SequenceEditOp = cards.every(card => card.slotKind === "clip")
                ? { type: "create_sequence", nodeIds: cards.map(card => card.primaryNodeId) }
                : { type: "create_sequence", slots: cards };
            const { snapshot } = await commit(project, null, null, op);
            if (snapshot && current(project)) select(snapshot, snapshot.slots[0]?.id ?? null, false);
        }).catch(latest.current.onError);
    }
    function clickCard(card: SequenceSlotInput) {
        const project = latest.current.projectId;
        if (!project)
            return;
        if (!chain.current) {
            chain.current = { attempts: 0, tail: card, sequenceId: null };
            setDraftId(card.primaryNodeId);
            return;
        }
        const gesture = chain.current, attempt = gesture.attempts;
        void schedule(async () => {
            if (attempt !== gesture.attempts || !current(project))
                return;
            const left = gesture.tail;
            if (left.primaryNodeId === card.primaryNodeId)
                throw Error("请选择另一张视频卡");
            const tail = cache.current.find(s => s.id === gesture.sequenceId) ?? cache.current.find(s => s.slots[s.slots.length - 1]?.primaryNodeId === left.primaryNodeId);
            const head = cache.current.find(s => s.slots[0]?.primaryNodeId === card.primaryNodeId);
            let result: SequenceMutation;
            if (tail && head && tail.id !== head.id) {
                result = await commit(project, tail.id, tail.revision, { type: "join_sequences", leftSlotId: tail.slots[tail.slots.length - 1].id, rightSlotId: head.slots[0].id, otherSequenceId: head.id, otherRevision: head.revision });
            }
            else if (tail) {
                result = await commit(project, tail.id, tail.revision, { type: "insert_slot", index: tail.slots.length, ...card });
            }
            else if (head) {
                result = await commit(project, head.id, head.revision, { type: "insert_slot", index: 0, ...left });
            }
            else {
                const slots = [left, card];
                result = await commit(project, null, null, slots.every(s => s.slotKind === "clip") ? { type: "create_sequence", nodeIds: slots.map(s => s.primaryNodeId) } : { type: "create_sequence", slots });
            }
            if (current(project) && result.snapshot) {
                const end = result.snapshot.slots[result.snapshot.slots.length - 1];
                gesture.sequenceId = result.sequenceId;
                gesture.tail = { slotKind: end.slotKind, primaryNodeId: end.primaryNodeId };
                if (chain.current === gesture)
                    setDraftId(end.primaryNodeId);
            }
        }).catch(error => { gesture.attempts++; if (current(project)) latest.current.onError(error); });
    }
    const all = rows.filter(s => !s.loose);
    const active = all.find(s => s.id === chosen) ?? null;
    const reopenChoice = all.find(s => s.id === remembered?.sequenceId) ?? all[0];
    function reopen() {
        if (!reopenChoice) return;
        const slot = reopenChoice.slots.find(s => s.id === remembered?.slotId) ?? reopenChoice.slots[0];
        select(reopenChoice, slot?.id ?? null, false);
    }
    function edit(id: string, op: SequenceEditOp, revision?: number) {
        const project = latest.current.projectId;
        if (!project)
            return Promise.resolve(null);
        return schedule(async () => {
            if (!current(project))
                return null;
            const seq = cache.current.find(s => s.id === id);
            if (!seq)
                throw Error("播放线已移除");
            const result = await commit(project, id, revision ?? seq.revision, op);
            if (!result.snapshot && current(project))
                setChosen(cache.current.find(s => !s.loose)?.id ?? null);
            return result.snapshot;
        });
    }
    function history(entry: HistoryEntry, consume: ConsumeCanvasHistory) {
        return schedule(async () => {
            if (!current(entry.projectId))
                return;
            const rev = versions.current.get(entry.sequenceId);
            if (rev == null)
                throw Error("播放线已修改，请重新打开");
            const result = await commit(entry.projectId, entry.sequenceId, rev, entry.op, false);
            if (!current(entry.projectId))
                return;
            consume()({ ...entry, op: result.inverseOp });
            if (chain.current) {
                const tail = result.snapshot?.slots[result.snapshot.slots.length - 1];
                if (tail) {
                    chain.current.sequenceId = result.sequenceId;
                    chain.current.tail = { slotKind: tail.slotKind, primaryNodeId: tail.primaryNodeId };
                    setDraftId(tail.primaryNodeId);
                }
                else
                    cancel();
            }
        });
    }
    function playback(id: string | null, playing: boolean) {
        setPlaying(playing ? id : null);
        if (playing && follow && id && active) {
            const s = active.slots.find(s => s.id === id);
            if (s)
                latest.current.focusCard(s.primaryNodeId, true);
        }
    }
    return { refresh, all, active, selectedSlotId, selectionRequest, reopenChoice, reopen, playingSlot, follow, setFollow, playRequest, draftId, cancel, createFromCards, clickCard, edit, history, playback,
        focusSource: (nodeId: string) => latest.current.focusCard(nodeId, true),
        open: (seq: Sequence, slot?: string) => select(seq, slot ?? null, false), choose: (id: string) => { setPlayRequest(0); setChosen(id); setSelected(null); },
        close: () => {
            if (chosen) setRemembered({ sequenceId: chosen, slotId: selectedSlotId });
            closeSerial.current++;
            setPlayRequest(0); setChosen(null); setSelected(null); setPlaying(null);
        },
        select: (id: string, focus: boolean) => { if (active)
            select(active, id, focus); } };
}
