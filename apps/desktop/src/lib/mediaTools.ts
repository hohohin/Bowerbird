import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { create } from "zustand";
import { userErrorMessage } from "./userError";

type Progress = {
  phase: "downloading" | "verifying" | "extracting" | "checking" | "ready" | "cancelled" | "error";
  downloadedBytes: number;
  totalBytes: number;
  message: string;
  error?: string;
};

type SetupState = Omit<Progress, "phase"> & {
  open: boolean;
  reason: string;
  phase: Progress["phase"] | "cancelling";
};

const defaultReason = "视频处理";
const networkError = "视频处理组件暂未就绪，请检查网络后重试。";
const initial: SetupState = {
  open: false,
  reason: defaultReason,
  phase: "downloading",
  downloadedBytes: 0,
  totalBytes: 0,
  message: "正在连接下载服务器",
};

export const useMediaTools = create<SetupState>(() => initial);
const setSetup = useMediaTools.setState;
let pending: Promise<boolean> | null = null;
let stopCurrent: (() => Promise<void>) | null = null;

async function prepare(reason: string): Promise<boolean> {
  let unlisten: UnlistenFn | undefined;
  let started = false;
  let cancelled = false;
  stopCurrent = async () => {
    if (cancelled) return;
    cancelled = true;
    setSetup({ phase: "cancelling", message: "正在取消准备" });
    if (started) await invoke("media_tools_cancel");
  };

  try {
    const status = await invoke<{ ready?: boolean } | null>("media_tools_status").catch((error: unknown) => {
      const message = error instanceof Error ? error.message : error;
      // Older browser fixtures may reject commands they don't mock.
      if (typeof message === "string" && /^Unexpected IPC(?::|\s)+media_tools_status\b/i.test(message)) {
        return undefined;
      }
      throw error;
    });
    if (cancelled) return false;
    // Browser fixtures that predate this IPC command leave the response undefined.
    if (!status || typeof status !== "object" || typeof status.ready !== "boolean" || status.ready) {
      setSetup({ open: false, phase: "ready", error: undefined });
      return true;
    }
    setSetup({ ...initial, open: true, reason, error: undefined });
    unlisten = await listen<Progress>("media-tools://progress", ({ payload }) => {
      if (payload.phase === "cancelled") cancelled = true;
      if (!cancelled && payload.phase !== "ready" && payload.phase !== "error") setSetup(payload);
    });
    if (cancelled) return false;
    started = true;
    const ready = await invoke<{ ready: boolean }>("media_tools_ensure");
    if (cancelled) return false;
    if (ready?.ready !== true) throw new Error(networkError);
    setSetup({ open: false, phase: "ready", error: undefined });
    return true;
  } catch (error) {
    if (!cancelled) {
      const message = userErrorMessage(error, networkError);
      setSetup({
        open: true, reason, phase: "error",
        error: message.includes("请勿重复提交") ? networkError : message,
      });
    }
    return false;
  } finally {
    unlisten?.();
    if (cancelled) setSetup({ open: false, phase: "cancelled", error: undefined });
  }
}

export function ensureMediaTools(reason = defaultReason): Promise<boolean> {
  if (pending) return pending;
  if (useMediaTools.getState().phase === "error") return Promise.resolve(false);
  pending = prepare(reason).finally(() => {
    pending = null;
    stopCurrent = null;
  });
  return pending;
}

export async function cancelMediaTools() {
  if (useMediaTools.getState().phase === "error") {
    setSetup({ open: false, phase: "cancelled", error: undefined });
  } else if (stopCurrent) {
    await stopCurrent().catch(() => {
      setSetup({ open: false, phase: "cancelled", error: undefined });
    });
  }
}

export function retryMediaTools(): Promise<boolean> {
  const { phase, reason } = useMediaTools.getState();
  if (phase !== "error") return pending ?? Promise.resolve(false);
  setSetup({ phase: "downloading", message: initial.message, error: undefined });
  return ensureMediaTools(reason);
}

/** Keep the triggering action suspended while the user can retry in the dialog. */
export async function mediaToolsReadyForAction(reason: string): Promise<boolean> {
  if (await ensureMediaTools(reason)) return true;
  const { open, phase } = useMediaTools.getState();
  if (!open) return phase === "ready";
  return new Promise(resolve => {
    const unsubscribe = useMediaTools.subscribe(state => {
      if (state.open) return;
      unsubscribe();
      resolve(state.phase === "ready");
    });
  });
}

export class MediaToolsCancelledError extends Error {}

export async function requireMediaTools(reason: string): Promise<void> {
  if (!await mediaToolsReadyForAction(reason)) throw new MediaToolsCancelledError("已取消准备视频处理组件，请重新发起操作。");
}
