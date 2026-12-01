import "../../../src/styles.css";
import React from "react";
import { createRoot } from "react-dom/client";
import { SidebarAccount } from "../../../src/components/SidebarAccount";
import { AccountOnboarding } from "../../../src/components/AccountOnboarding";
import { OverlayScrollbars } from "../../../src/components/OverlayScrollbars";
import { SettingsDialog } from "../../../src/components/SettingsDialog";
import { ScreenshotMenu } from "../../../src/components/ScreenshotMenu";
import { useStore } from "../../../src/store";


// Synthetic IPC only: the real SettingsDialog, store action and API wrapper run without native IO.
const w = window as any;
w.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
w.store = useStore;
w.calls = [];
w.openedUrls = [];
w.mode = "success";
const policy = { can_use_byo: false, can_use_cloud: true, max_parallel_jobs: 1, understand_daily_limit: 10,
  can_use_priority_queue: false, can_hd_export: false, can_use_agent_runs: false,
  max_parallel_agent_runs: 1, allowed_agent_skills: [], agent_budget_options: [], can_use_visual_profiles: false };
const free: any = { user_id: "test-user", tier: "free", balances: { daily: 30, sub: 0, topup: 0 }, policy,
  recent_transactions: [], generation_services: [], prompt_configs: [], is_test_account: false };
const pro = { ...free, tier: "pro", balances: { daily: 30, sub: 1100, topup: 0 },
  policy: { ...policy, can_use_byo: true, max_parallel_jobs: 4, understand_daily_limit: null } };
const monthlyPro = { ...pro, balances: { daily: 0, sub: 1000, topup: 400 } };
w.free = free;
w.pro = pro;
w.settings = { theme: 'light', auto_analyze_on_ingest: false, auto_analyze_prompt: '', board_shift_pick: true, hide_project_assets: true, dreamina_model_version: '4.7', screenshot_shortcuts: { capture: 'F1', paste: 'F3' } };
const callbacks = new Map();
w.__TAURI_INTERNALS__ = {
  transformCallback: (callback: any) => { const id = callbacks.size + 1; callbacks.set(id, callback); return id; },
  unregisterCallback: (id: number) => callbacks.delete(id),
  metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
  invoke: async (command: string, args: any) => {
    w.calls.push({ command, args });
    if (command === "plugin:event|listen") return args.handler;
    if (command === "plugin:event|unlisten") return;
    if (command === "plugin:shell|open") {
      if (w.shellError) throw w.shellError;
      w.openedUrls.push(args.path);
      return;
    }
    if (command === "plugin:app|version") return "26.9.14";
    if (command === "screenshot_shortcut_status") return { error: w.shortcutError ?? null };
    if (command === "screenshot_record_shortcut") return;
    if (command === "get_settings") return { ...w.settings };
    if (command === "update_settings") {
      if (args.applyScreenshotShortcuts && w.shortcutError) throw w.shortcutError;
      w.settings = args.settings;
      return;
    }
    if (command === "screenshot_start" || command === "screenshot_paste") { if (w.screenshotError) throw w.screenshotError; return; }
    if (command === "file_workspace_status") return { proposed_root: "D:/fixture/BowerbirdLibrary" };
    if (command === "library_root") return "synthetic-library";
    if (command === "codex_health") return { ok: false, reason: "未检测到可用的 Codex CLI" };
    if (command === "dreamina_health") return { ok: false, reason: "即梦未登录", status: "login_required" };
    if (command === "local_chat_dsh_account") return { state: "signedOut" };
    if (command === "cloud_logout") return { cloud_available: true, logged_in: false, user_id: null };
    if (command === "cloud_entitlement") return null;
    if (command === "cloud_sync_entitlement") return pro;
    if (command === "cloud_start_pro_trial") {
      if (w.trialMode === "hold") await new Promise((resolve) => { w.releaseTrial = resolve; });
      if (w.trialMode === "error") throw "暂时无法领取体验，请稍后重试。";
      return { ...(w.trialMode === "expired" ? free : pro), balances: useStore.getState().cloudEntitlement?.balances ?? { daily: 0, sub: 0, topup: 0 } };
    }
    if (command === "cloud_redeem_code") {
      if (w.mode === "error") throw "兑换码无效、已过期或已被使用";
      if (w.mode === "hold") await new Promise((resolve) => { w.release = resolve; });
      if (w.mode === "new") return { already_redeemed: false, period_end: "2026-12-02T00:00:00Z", credits: 800,
        credits_expires_at: "2026-12-02T00:00:00Z", scheduled_credits: null, credits_scheduled_at: null, entitlement: monthlyPro };
      if (w.mode === "scheduled" || w.mode === "scheduled-replay") return { already_redeemed: w.mode === "scheduled-replay",
        period_end: "2027-01-02T00:00:00Z", credits: 0, credits_expires_at: "2027-01-01T00:00:00Z",
        scheduled_credits: 800, credits_scheduled_at: "2026-12-02T00:00:00Z", entitlement: monthlyPro };
      return { already_redeemed: w.mode === "replay", period_end: "2026-10-14T00:00:00Z", credits: w.mode === "empty" ? 0 : 1100,
        credits_expires_at: "2026-10-14T00:00:00Z", entitlement: w.mode === "pending" ? null : pro };
    }
    throw new Error(`Unexpected synthetic IPC: ${command}`);
  },
};
useStore.setState({ cloudAuth: { cloud_available: true, logged_in: true, user_id: "test-user", email: "test@example.test",
  display_name: null, avatar_url: null, access_expires_at: null, reason: null }, cloudEntitlement: free,
  cloudBusy: false, defaultProvider: "codex", settings: w.settings });
createRoot(document.getElementById("root")!).render(location.search === "?journey"
  ? <><ScreenshotMenu /><SidebarAccount placement="topbar" /><AccountOnboarding /></>
  : location.search === "?sidebar"
    ? <SidebarAccount />
    : <><OverlayScrollbars /><SettingsDialog onClose={() => {}} /></>);

import "../../../src/components/TacticalDialogs.css";
import "../../../src/components/CanvasSecondaryTactical.css";
import "../../../src/components/MediaTactical.css";
import "../../../src/components/IndustrialTheme.css";
