import { useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-shell";
import { useStore } from "../store";
import { pricingUrl } from "./constants";
import { userErrorMessage } from "./userError";

type BillingSection = Parameters<typeof pricingUrl>[0];
type BillingReturn = { userId: string; armedAt: number; lastSyncedAt: number };

const RETURN_WINDOW_MS = 15 * 60_000;
const SYNC_COOLDOWN_MS = 5_000;
let pendingReturn: BillingReturn | null = null;

function signedInUserId(auth: ReturnType<typeof useStore.getState>["cloudAuth"]) {
  return auth?.logged_in ? auth.user_id : null;
}

export async function openWebBilling(section?: BillingSection): Promise<void> {
  const userId = signedInUserId(useStore.getState().cloudAuth);
  await open(pricingUrl(section));
  if (userId && userId === signedInUserId(useStore.getState().cloudAuth)) {
    pendingReturn = { userId, armedAt: Date.now(), lastSyncedAt: 0 };
  }
}

function syncWebBillingReturn() {
  if (!pendingReturn) return;
  const state = useStore.getState();
  const now = Date.now();
  if (signedInUserId(state.cloudAuth) !== pendingReturn.userId || now - pendingReturn.armedAt >= RETURN_WINDOW_MS) {
    pendingReturn = null;
    return;
  }
  if (state.cloudBusy || now - pendingReturn.lastSyncedAt < SYNC_COOLDOWN_MS) return;
  pendingReturn.lastSyncedAt = now;
  void state.syncCloudEntitlement().catch(() => {});
}

export function useWebBillingReturnSync() {
  useEffect(() => {
    const unsubscribe = useStore.subscribe(({ cloudAuth }) => {
      if (pendingReturn && signedInUserId(cloudAuth) !== pendingReturn.userId) pendingReturn = null;
    });
    function onVisibilityChange() {
      if (document.visibilityState === "visible") syncWebBillingReturn();
    }
    window.addEventListener("focus", syncWebBillingReturn);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      unsubscribe();
      window.removeEventListener("focus", syncWebBillingReturn);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);
}

export function useWebBillingLink() {
  const [feedback, setFeedback] = useState<{ role: "status" | "alert"; message: string } | null>(null);

  async function openBilling(section: BillingSection) {
    setFeedback(null);
    try {
      await openWebBilling(section);
      const message = signedInUserId(useStore.getState().cloudAuth)
        ? "已在浏览器打开 Bowerbird 订阅与充值页，完成付款后切回应用将自动同步权益。"
        : "已在浏览器打开 Bowerbird 订阅与充值页。";
      setFeedback({ role: "status", message });
      return true;
    } catch (error) {
      setFeedback({ role: "alert", message: userErrorMessage(error, "无法打开系统浏览器，请检查默认浏览器设置后重试。") });
      return false;
    }
  }

  return { openBilling, feedback };
}
