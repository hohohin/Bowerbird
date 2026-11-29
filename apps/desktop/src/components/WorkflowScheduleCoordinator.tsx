import { useEffect, useMemo, useRef } from "react";
import { listen, emit } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { notifyError } from "../lib/notify";
import { useStore } from "../store";
import { api } from "../lib/api";
import { canvasWorkflowController, notifyWorkflowSessionCompletion, setActiveWorkflowCanvas, wakeWorkflowSchedules } from "../lib/canvasWorkflowRuntime";
import { activeTriggerSchedule } from "../lib/workflowTriggerSchedule";
import type { CodexChunk } from "../lib/types";

/** Restore appointments independently of the currently open canvas. */
export function WorkflowScheduleCoordinator() {
  const projects = useStore(state => state.projects);
  const activeProjectKey = useMemo(() => JSON.stringify(projects
    .filter(project => project.archived_at == null && !project.provisional)
    .map(project => project.id).sort()), [projects]);
  const registrations = useRef(new Map<string, { controller: ReturnType<typeof canvasWorkflowController> }>());
  const activeCanvasProject = useStore(state => state.projectRoutePending ? null : state.activeProjectId);
  useEffect(() => { setActiveWorkflowCanvas(activeCanvasProject); }, [activeCanvasProject]);
  useEffect(() => {
    let alive = true;
    const listening = listen<string>("local-chat://start-card", async ({ payload: actionId }) => {
      if (!alive) return;
      try {
        const target = await invoke<[string, string] | null>("local_chat_claim_card_run", { actionId });
        if (!target) return;
        const [projectId, nodeId] = target;
        const controller = canvasWorkflowController(projectId);
        await controller.refreshExternalCards();
        const node = controller.document.nodes.find(node => node.id === nodeId);
        if (!node) throw new Error("运行目标已从画板移除");
        await controller.start(node.id, node.kind !== "trigger", true);
      } catch (error) {
        notifyError(error, "卡片启动失败");
        await emit(`local-chat://run-result-${actionId}`, false);
        return;
      }
      await emit(`local-chat://run-result-${actionId}`, true);
    });
    const schedules = listen<{ projectId: string; scheduled?: boolean }>("local-chat://cards-changed", ({ payload }) => {
      if (alive && payload.scheduled) void canvasWorkflowController(payload.projectId).refreshExternalCards()
        .catch(error => notifyError(error, "读取触发卡预约失败"));
    });
    const canvasChanges = listen<{ projectId: string }>("creative://changed", ({ payload }) => {
      if (alive && payload.projectId) notifyWorkflowSessionCompletion(payload.projectId);
    });
    const generationEnds = listen<CodexChunk>("codex://chunk", ({ payload }) => {
      if (!alive || (payload.kind !== "done" && payload.kind !== "error") || !payload.job_id) return;
      const projectId = useStore.getState().genJobs[payload.job_id]?.projectId;
      if (projectId) notifyWorkflowSessionCompletion(projectId);
    });
    const wake = () => { if (document.visibilityState === "visible") wakeWorkflowSchedules(); };
    document.addEventListener("visibilitychange", wake);
    return () => {
      alive = false;
      document.removeEventListener("visibilitychange", wake);
      void listening.then(unlisten => unlisten());
      void schedules.then(unlisten => unlisten());
      void canvasChanges.then(unlisten => unlisten());
      void generationEnds.then(unlisten => unlisten());
    };
  }, []);
  useEffect(() => {
    const active = registrations.current;
    return () => {
      for (const { controller } of active.values()) controller.setTriggerTimersEnabled(false);
      active.clear();
    };
  }, []);
  useEffect(() => {
    const active = registrations.current;
    const nextIds = new Set<string>(JSON.parse(activeProjectKey));
    for (const [id, { controller }] of active) {
      if (nextIds.has(id)) continue;
      active.delete(id);
      controller.setTriggerTimersEnabled(false);
    }
    for (const id of nextIds) {
      if (active.has(id)) continue;
      const controller = canvasWorkflowController(id);
      const registration = { controller };
      active.set(id, registration);
      controller.setTriggerTimersEnabled(true);
      // Defer the probe so a StrictMode mount replay drops the first registration.
      void Promise.resolve().then(async () => {
        if (active.get(id) !== registration || controller.ready) return;
        const snapshot = await api.canvasWorkflowGet(id);
        if (active.get(id) === registration && !controller.ready
          && snapshot.document.nodes.some(node => activeTriggerSchedule(node)?.status === "armed")) await controller.load();
      }).catch(error => {
        if (active.get(id) === registration) console.warn("读取工作流定时设置失败", error);
      });
    }
  }, [activeProjectKey]);
  return null;
}
