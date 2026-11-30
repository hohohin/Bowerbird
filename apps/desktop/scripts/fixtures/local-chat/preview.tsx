import "../../../src/styles.css";
import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { CanvasWorkspace } from "../../../src/components/CanvasWorkspace";
import { AccountOnboarding } from "../../../src/components/AccountOnboarding";
import { AssetContextMenu } from "../../../src/components/AssetContextMenu";
import { ToastViewport } from "../../../src/components/ToastViewport";
import { OverlayScrollbars } from "../../../src/components/OverlayScrollbars";
import { ChatPaidConfirmation } from "../../../src/components/ChatPaidConfirmation";
import { useStore } from "../../../src/store";
import { startChatCapabilityChecks } from "../../../src/lib/chatCapabilities";
import { installCatalogPagingMock } from "../catalogPagingMock";
import { advance, assets, controls, createCards, failRunning, finish, inspect, install, interrupt, projects, releaseReplies, reset, setDelayReply, setFault, setHold, staleEvent, subscribe } from "./mock";

import "./preview.css";

install(window);
installCatalogPagingMock(window);
const account = location.search === "?settings" || new URLSearchParams(location.search).has("toolbar-pro")
  ? "local-chat-toolbar-fixture" : undefined;
const entitlement = (enabled: boolean) => ({ plan: enabled ? "pro" : "free", policy: { can_use_byo: enabled, can_use_cloud: true, max_parallel_jobs: 3 }, balances: { daily: 0, sub: 0, topup: 0 },
  ...(account ? { user_id: account, tier: enabled ? "pro" : "free", offline_state: "fresh" } : {}) });
useStore.setState({ projects: projects as any, activeProjectId: inspect().activeProjectId, assets: assets as any, boardOpen: false,
  settings: inspect().settings, cloudAuth: { logged_in: true, cloud_available: true, ...(account ? { user_id: account } : {}) } as any, cloudEntitlement: entitlement(true) as any,
  activeGenProvider: "codex", codexHealth: { ok: true, reason: "" }, dreaminaHealth: { ok: true, reason: "" } });

function Fixture() {
  useEffect(startChatCapabilityChecks, []);
  const projectId = useStore(state => state.activeProjectId)!;
  const [snapshot, setSnapshot] = useState(inspect);
  const [authenticated, setAuthenticated] = useState(true);
  const [entitled, setEntitled] = useState(true);
  const [cloudAuthenticated, setCloudAuthenticated] = useState(true);
  const [hold, updateHold] = useState(controls.hold);
  const [fault, updateFault] = useState(controls.fault);
  const [delayReply, updateDelayReply] = useState(controls.delayReply);
  const [dark, setDark] = useState(false);
  useEffect(() => subscribe(() => setSnapshot(inspect())), []);
  const chats = Object.values(snapshot.conversations);
  const running = chats.some(chat => chat.status === "running" || chat.status === "stopping");
  const localCalls = snapshot.calls.filter(call => call.command.startsWith("local_chat_"));
  return <div className="chat-fixture app-shell">
    <header className="chat-fixture-bar">
      <strong>本机对话 · 隔离验收</strong><span>合成 IPC；不连接模型／用户素材库</span>
      <label>项目 <select aria-label="测试项目" value={projectId} onChange={event => void useStore.getState().enterProject(event.target.value)}>
        {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
      </select></label>
      <button type="button" onClick={() => { setDark(!dark); document.documentElement.dataset.theme = dark ? "light" : "dark"; }}>{dark ? "浅色" : "深色"}</button>
      <button type="button" onClick={() => location.reload()}>刷新界面</button>
      <button type="button" onClick={reset}>重置验收数据</button>
    </header>
    <details className="chat-fixture-controls" open>
      <summary>测试控制 <output data-fixture-summary>项目 {projectId.toUpperCase()}：{chats.filter(chat => chat.projectId === projectId).length} 条对话；全部：{chats.length} 条</output></summary>
      <div className="chat-fixture-actions">
        <label><input type="checkbox" checked={hold} onChange={event => { updateHold(event.target.checked); setHold(event.target.checked); }} />手动推进回复</label>
        <button type="button" disabled={!running} onClick={() => advance()}>追加回复片段</button>
        <button type="button" disabled={!running} onClick={() => finish()}>完成回复</button>
        <button type="button" disabled={!running} onClick={interrupt}>模拟进程中断</button>
        <button type="button" disabled={!running} onClick={failRunning}>模拟本轮失败</button>
        <button type="button" disabled={!chats.length} onClick={staleEvent}>发送过期事件</button>
        <button type="button" disabled={!chats.length} onClick={() => void createCards("rows")}>创建逐行循环四卡</button>
        <button type="button" disabled={!chats.length} onClick={() => void createCards("count")}>创建按次数循环四卡</button>
        <button type="button" disabled={!chats.length} onClick={() => void createCards("sections")}>创建分区与流程卡片</button>
        <button type="button" disabled={!chats.length} onClick={() => void createCards("sections_large")}>创建大表与长提示词分区</button>
        <label><input type="checkbox" checked={delayReply} onChange={event => { updateDelayReply(event.target.checked); setDelayReply(event.target.checked); }} />延迟发送回执</label>
        <button type="button" disabled={!snapshot.pendingReplies} onClick={releaseReplies}>释放发送回执（{snapshot.pendingReplies}）</button>
        <label>故障 <select aria-label="测试故障" value={fault} onChange={event => { updateFault(event.target.value); setFault(event.target.value); }}>
          <option value="none">无</option><option value="send">发送失败</option><option value="stop">停止失败</option><option value="read">读取失败</option><option value="quote">Cloud 报价失败</option><option value="recover">云端仍处理中</option><option value="models">Codex 模型列表失败</option><option value="dsh-status">DSH 状态失败</option><option value="dsh-setup">DSH 连接失败</option>
        </select></label>
        <label><input type="checkbox" checked={authenticated} onChange={event => { const value = event.target.checked; setAuthenticated(value); controls.authenticated = value; useStore.setState({ codexHealth: { ok: value, reason: value ? "" : "尚未登录" } }); }} />Codex 已登录</label>
        <label><input type="checkbox" checked={entitled} onChange={event => { const value = event.target.checked; setEntitled(value); controls.entitled = value; useStore.setState({ cloudEntitlement: entitlement(value) as any }); }} />本机权益</label>
        <label><input type="checkbox" checked={cloudAuthenticated} onChange={event => { const value = event.target.checked; setCloudAuthenticated(value); controls.cloudAuthenticated = value; useStore.setState({ cloudAuth: { ...useStore.getState().cloudAuth!, logged_in: value } }); }} />Cloud 已登录</label>
      </div>
      <details className="chat-fixture-evidence"><summary>IPC 记录（{localCalls.length}）</summary><pre aria-label="合成 IPC 记录">{JSON.stringify(localCalls, null, 2)}</pre></details>
    </details>
    <main className="chat-fixture-workspace"><CanvasWorkspace key={projectId} projectId={projectId} /><AssetContextMenu /><ToastViewport /><ChatPaidConfirmation /></main>
    {location.search === "?settings" && <AccountOnboarding />}
  </div>;
}
createRoot(document.getElementById("root")!).render(<React.StrictMode>
  {new URLSearchParams(location.search).has("redesign") && <OverlayScrollbars />}
  <Fixture />
</React.StrictMode>);

import "../../../src/components/TacticalDialogs.css";
import "../../../src/components/CanvasSecondaryTactical.css";
import "../../../src/components/IndustrialTheme.css";
import "../../../src/components/IndustrialCanvas.css";
import "../../../src/components/MediaTactical.css";
