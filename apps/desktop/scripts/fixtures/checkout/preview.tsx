import "../../../src/styles.css";
import "../../../src/components/IndustrialTheme.css";
import React from "react";
import { createRoot } from "react-dom/client";
import { AccountBilling } from "../../../src/components/AccountBilling";
import { useWebBillingReturnSync } from "../../../src/lib/webBillingReturn";
import type { AuthSnapshot, EntitlementSnapshot } from "../../../src/lib/types";
import { FREE_POLICY } from "../../../src/lib/entitlement";
import { useStore } from "../../../src/store";

const w = window as any;
w.calls = [];
w.openedUrls = [];
w.store = useStore;
const free: EntitlementSnapshot = {
  user_id: "user-a", tier: "free", balances: { daily: 0, sub: 200, topup: 0 }, policy: FREE_POLICY,
  recent_transactions: [], generation_services: [], offline_state: "fresh",
  issued_at: "2026-12-01T00:00:00Z", refresh_after: "2026-12-01T06:00:00Z", grace_until: "2026-12-02T00:00:00Z",
  entitlement_version: 1, signature_version: 1, signature: null,
};
w.switchAccount = (id: string | null) => {
  const auth: AuthSnapshot = {
    cloud_available: true, logged_in: !!id, user_id: id, email: id ? id + "@example.test" : null,
    display_name: id, avatar_url: null, access_expires_at: null, reason: null,
  };
  useStore.setState({ cloudAuth: auth, cloudEntitlement: id ? { ...free, user_id: id } : null });
};
w.switchAccount("user-a");
w.__TAURI_INTERNALS__ = {
  invoke: async (command: string, args: { path?: string }) => {
    w.calls.push({ command, args });
    if (command === "plugin:shell|open") {
      if (w.shellError) throw w.shellError;
      w.openedUrls.push(args.path);
      return;
    }
    if (command === "cloud_sync_entitlement") {
      return { ...free, user_id: useStore.getState().cloudAuth!.user_id, tier: "pro", balances: { daily: 0, sub: 1000, topup: 0 } };
    }
    throw new Error("Unexpected IPC " + command);
  },
};

function Preview() {
  useWebBillingReturnSync();
  const auth = useStore(s => s.cloudAuth);
  const entitlement = useStore(s => s.cloudEntitlement);
  return <main style={{ maxWidth: 640, margin: "20px auto" }}>
    <AccountBilling key={auth?.user_id} loggedIn={!!auth?.logged_in} entitlement={entitlement} />
  </main>;
}

createRoot(document.getElementById("root")!).render(<Preview />);
