import { ChatSequenceGrantControl, useChatSequenceGrant } from "./ChatSequenceGrantControl";
import { openChatSequence } from "../lib/localChatSequence";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { ArrowDown, ArrowUp, Check, ChevronRight, Coins, Copy, History, ImagePlus, LoaderCircle, LocateFixed, MessageCircle, Plus, RotateCw, Search, Square, Undo2, UserRound, Wrench, X } from "lucide-react";
import { api } from "../lib/api";
import { CHAT_PROVIDER_LABELS, LOCAL_CHAT_MAX_REFERENCES, agentChatOptions, chatAssistantLabel, chatCodexOptionError, chatUsesCloud, localChatRunning, localChatStatusLabel, type ChatCardAction, type ChatCardDefaults, type ChatComposeRequest, type ChatConversation, type ChatMessage, type ChatSummary } from "../lib/localChat";
import { localChatDraft, pinLocalChat, useProjectChatSummaries, useLocalChatStore, type LocalChatDraft } from "../lib/localChatStore";
import { ChatPaymentCancelled } from "../lib/localChatPaid";
import { ChatPaidReceipt } from "./ChatPaidReceipt";
import { AgentCardIcon } from "./WorkflowLayerPresentation";
import { notifyError } from "../lib/notify";
import { terminalDshTurnFailure } from "../lib/workflowAgentChat";
import { cloudChatEndedMessage, userErrorMessage } from "../lib/userError";
import { isVideoPath } from "../lib/videoGeneration";
import { isAudioPath } from "../lib/audioMedia";
import type { Asset } from "../lib/types";
import { ModalShell } from "./ModalShell";
import { VideoPlayer } from "./VideoPlayer";
import { MediaPreview } from "./MediaPreview";
import { BOARD_ASSET_PICK_EVENT } from "./creation/useCreationEditor";
import { QUOTA_SOURCES } from "./creation/ProviderQuota";
import { useChatProviderAccess } from "./creation/ChatProviderSelect";
import { ProviderIssueNotice } from "./creation/ProviderIssueNotice";
import { CodexModelSelect, useChatCodexModels } from "./creation/CodexModelSelect";
import "./LocalChatPanel.css";

const emptyDraft: LocalChatDraft = { text: "", referenceAssetIds: [] };
const scrollPositions = new Map<string, { top: number; follow: boolean }>();
function timeLabel(at: number) {
  return new Date(at).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
}

function ChatGptIcon() {
  return <svg className="chat-gpt-icon" width={18} height={18} viewBox="0 0 24 24" aria-hidden="true">
    <path fill="currentColor" d="M22.282 9.821a5.985 5.985 0 0 0-.516-4.91 6.046 6.046 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a5.985 5.985 0 0 0-3.998 2.9 6.046 6.046 0 0 0 .743 7.097 5.98 5.98 0 0 0 .51 4.911 6.051 6.051 0 0 0 6.515 2.9A5.985 5.985 0 0 0 13.26 24a6.056 6.056 0 0 0 5.772-4.206 5.99 5.99 0 0 0 3.997-2.9 6.056 6.056 0 0 0-.747-7.073zM13.26 22.43a4.476 4.476 0 0 1-2.876-1.04l.141-.081 4.779-2.758a.795.795 0 0 0 .392-.681v-6.737l2.02 1.168a.071.071 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494zM3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085 4.783 2.759a.771.771 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646zM2.34 7.896a4.485 4.485 0 0 1 2.366-1.973V11.6a.766.766 0 0 0 .388.676l5.815 3.355-2.02 1.168a.076.076 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855l-5.833-3.387L15.119 7.2a.076.076 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667zm2.01-3.023l-.141-.085-4.774-2.782a.776.776 0 0 0-.785 0L9.409 9.23V6.897a.066.066 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135l-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.795.795 0 0 0-.393.681zm1.097-2.365l2.602-1.5 2.607 1.5v2.999l-2.597 1.5-2.607-1.5z" />
  </svg>;
}

function replyDuration(message: ChatMessage) {
  // Only a completed native turn guarantees that updatedAt marks the end of the reply.
  const elapsed = message.updatedAt - message.createdAt;
  if (message.status !== "done" || !Number.isFinite(elapsed) || message.createdAt <= 0 || elapsed <= 0) return null;
  if (elapsed < 1000) return "不到 1 秒";
  const seconds = Math.floor(elapsed / 1000);
  const minutes = Math.floor(seconds / 60);
  return minutes ? `${minutes} 分 ${seconds % 60} 秒` : `${seconds} 秒`;
}

function toolStatusLabel(status: ChatMessage["status"]) {
  return { running: "处理中", done: "已完成", stopped: "已停止", interrupted: "未完成", failed: "未完成" }[status];
}

function toolRecordText(message: ChatMessage) {
  return message.status === "failed" ? userErrorMessage(message.text, "本次工具操作未完成，请查看回复内容。") : message.text;
}

function CodexReplyMetadata({ duration, records }: { duration: string | null; records?: ChatMessage[] }) {
  const label = duration ? `用时 ${duration}` : null;
  if (!records?.length) return label && <div className="local-chat-duration">{label}</div>;
  return <details className="local-chat-duration local-chat-turn-tools" onKeyDown={event => {
    if (event.key !== "Escape" || !event.currentTarget.open || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.open = false;
    event.currentTarget.querySelector("summary")?.focus({ preventScroll: true });
  }}>
    <summary>{label ?? "公开工具记录"}<ChevronRight size={12} aria-hidden="true" /></summary>
    <ul>{records.map(record => <li key={record.id}><span>{toolStatusLabel(record.status)}</span><p>{toolRecordText(record)}</p></li>)}</ul>
  </details>;
}

/** Plain React nodes only: model output is never interpreted as HTML. */
function inlineText(text: string): ReactNode[] {
  return text.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/g).map((piece, index) => piece.startsWith("**") && piece.endsWith("**")
    ? <strong key={index}>{piece.slice(2, -2)}</strong>
    : piece.startsWith("`") && piece.endsWith("`") ? <code key={index}>{piece.slice(1, -1)}</code> : piece);
}
export function MessageText({ text }: { text: string }) {
  return <div className="local-chat-text">{text.split(/(```[\s\S]*?(?:```|$))/g).map((part, index) => {
    if (part.startsWith("```")) {
      const content = part.replace(/^```[^\n]*\n?/, "").replace(/```$/, "");
      return <pre key={index}><code>{content}</code></pre>;
    }
    return part.split(/\n\s*\n/).filter(Boolean).map((paragraph, line) => {
      if (/^#{1,4}\s/.test(paragraph)) return <h3 key={`${index}:${line}`}>{inlineText(paragraph.replace(/^#{1,4}\s/, ""))}</h3>;
      return <p key={`${index}:${line}`}>{inlineText(paragraph)}</p>;
    });
  })}</div>;
}

export function useCopyChatReply(feedbackMs = 1600) {
  const [copied, setCopied] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  async function copyMessage(message: ChatMessage) {
    try {
      await navigator.clipboard.writeText(message.text);
      clearTimeout(timer.current);
      setCopied(message.id);
      timer.current = setTimeout(() => setCopied(null), feedbackMs);
    } catch (error) {
      notifyError(error, "复制回复失败，请重试。");
    }
  }
  return { copied, copyMessage };
}

export function LocalChatCard({ conversation }: { conversation: ChatSummary }) {
  const running = localChatRunning(conversation);
  return <div className="local-chat-card-content" data-local-chat-id={conversation.id} data-chat-status={conversation.status}>
    <div className="local-chat-card-heading"><span><MessageCircle size={15} />Agent</span><small>{CHAT_PROVIDER_LABELS[conversation.provider]}</small></div>
    <strong className="local-chat-card-title">{conversation.title || "新对话"}</strong>
    <div className="local-chat-card-footer"><span className={running ? "is-running" : ""}>{running && <span className="local-chat-status-dot" />}{localChatStatusLabel(conversation.status, conversation.turnCount)}</span><span>{conversation.turnCount} 轮 · {timeLabel(conversation.updatedAt)}</span></div>
  </div>;
}

export function LocalChatHistory({ projectId, activeConversationId, onOpen, onClose }: {
  projectId: string; activeConversationId?: string; onOpen: (conversationId: string) => void; onClose?: () => void;
}) {
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const summaries = useProjectChatSummaries(projectId);
  const loading = useLocalChatStore(state => !!state.loadingProjects[projectId]);
  const error = useLocalChatStore(state => state.errors[projectId]);
  useEffect(() => { void useLocalChatStore.getState().loadProject(projectId).catch(() => {}); }, [projectId]);
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    searchRef.current?.focus({ preventScroll: true });
    return () => { if (previous?.isConnected) previous.focus({ preventScroll: true }); };
  }, []);
  const chats = useMemo(() => Object.values(summaries).filter(chat => chat.projectId === projectId
    && `${chat.title}\n${chat.preview}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
    .sort((a, b) => b.updatedAt - a.updatedAt), [summaries, projectId, query]);
  return <div className="local-chat-history" aria-label="本项目对话历史" onKeyDown={event => {
    event.stopPropagation();
    if (event.key === "Escape" && !event.nativeEvent.isComposing) { event.preventDefault(); onClose?.(); }
  }}>
    <div className="local-chat-history-title"><strong>对话历史</strong>{onClose && <button type="button" className="app-icon-button" onClick={onClose} aria-label="关闭对话历史"><X size={15} /></button>}</div>
    <label className="local-chat-search"><Search size={14} /><input ref={searchRef} value={query} onChange={event => setQuery(event.target.value)} aria-label="搜索对话历史" placeholder="搜索标题或最近内容" /></label>
    {error != null && <div className="local-chat-notice" role="alert"><p>{userErrorMessage(error, "对话历史暂时无法读取，请重试。")}</p><button type="button" onClick={() => void useLocalChatStore.getState().loadProject(projectId).catch(() => {})}>重新读取</button></div>}
    <div className="local-chat-history-list">{chats.map(chat => <button type="button" key={chat.id} className="local-chat-history-entry" aria-current={chat.id === activeConversationId ? "true" : undefined} onClick={() => onOpen(chat.id)}>
      <span className="local-chat-history-entry-title"><AgentCardIcon size={14} aria-hidden="true" /><strong>{chat.title}</strong></span>
      <small>{CHAT_PROVIDER_LABELS[chat.provider]} · {chat.turnCount} 轮 · {localChatStatusLabel(chat.status, chat.turnCount)} · {new Date(chat.updatedAt).toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" })}</small>
    </button>)}</div>
    {!chats.length && <p className="local-chat-empty">{loading ? "正在读取对话…" : query.trim() ? "没有找到匹配的对话。" : "还没有对话，发送第一条消息即可开始。"}</p>}
  </div>;
}

function CardAction({ action, projectId, onLocate, onUndo }: {
  projectId: string;
  action: ChatCardAction; onLocate?: (action: ChatCardAction) => Promise<void>; onUndo?: (action: ChatCardAction) => Promise<ChatConversation>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const act = async (undo: boolean) => {
    if (busy) return;
    setBusy(true); setError(null);
    try {
      if (undo && onUndo) useLocalChatStore.getState().applyConversation(await onUndo(action));
      else if (action.sequenceId) openChatSequence({projectId, sequenceId:action.sequenceId, slotId:action.slotId});
      else await onLocate?.(action);
    } catch (reason) { setError(userErrorMessage(reason, undo ? "卡片暂未撤销，请稍后重试。" : "暂时无法定位卡片，请稍后重试。")); }
    finally { setBusy(false); }
  };
  const labels = { asset: "素材", generation: "生成", "comfy-video": "本地 H3", content: "内容", trigger: "触发", loop: "循环", section: "分区" };
  const sections = action.cards.filter(card => card.kind === "section").length;
  const sequenceEdit = !!action.sequenceId && !sections;
  return <div className="local-chat-card-action" data-chat-action-id={action.id}>
    <strong><Check size={14} />{action.status === "undone" ? "已撤销此次操作" : sequenceEdit ? "已更新播放线" : `已创建 ${action.cards.length - sections} 张卡片${sections ? ` · ${sections} 个分区` : ""}`}</strong>
    <ul>{action.cards.slice(0,12).map(card => <li key={card.id}><span>{labels[card.kind]}</span>{card.title}</li>)}</ul>
    {action.cards.length > 12 && <small>另有 {action.cards.length - 12} 张卡片</small>}
    {action.status === "created" && <><small>{action.runStatus === "started" ? "已启动，可在画板查看运行结果。" : action.runStatus === "failed" ? "卡片已创建，启动失败。" : action.runStatus ? "已请求运行，请在画板核对状态。" : "已放入画板。"}</small><div className="local-chat-card-action-buttons">
      {onLocate && <button type="button" disabled={busy} onClick={() => void act(false)}><LocateFixed size={13} />{action.sequenceId ? "定位播放线" : "定位卡片"}</button>}
      {action.sequenceId && <button type="button" disabled={busy} onClick={() => openChatSequence({projectId,sequenceId:action.sequenceId!,slotId:action.slotId,play:true})}>预览成片</button>}
      {onUndo && <button type="button" className="is-danger" disabled={busy} onClick={() => void act(true)}><Undo2 size={13} />{sequenceEdit ? "撤销此次修改" : "撤销此次创建"}</button>}
    </div></>}
    {error && <p className="local-chat-notice" role="alert">{error}</p>}
  </div>;
}

export function LocalChatPanel({ conversationId, projectId, onClose, onOpenLibrary, onSelectConversation, onNewConversation, getCardDefaults, onLocateCards, onUndoCards, onApplyPrompt, onRerun }: {
  conversationId: string; projectId: string; onClose: () => void; onOpenLibrary?: () => void;
  onSelectConversation?: (conversationId: string) => void; onNewConversation?: () => void;
  getCardDefaults?: () => ChatCardDefaults;
  onLocateCards?: (action: ChatCardAction) => Promise<void>;
  onUndoCards?: (action: ChatCardAction) => Promise<ChatConversation>;
  onApplyPrompt?: (text: string) => Promise<void>;
  onRerun?: (request: ChatComposeRequest, isSourceCurrent: () => boolean) => Promise<void>;
}) {
  const chat = useLocalChatStore(state => state.conversations[conversationId]);
  const draft = useLocalChatStore(state => state.drafts[conversationId] ?? emptyDraft);
  const loading = useLocalChatStore(state => !!state.loadingConversations[conversationId]);
  const sending = useLocalChatStore(state => !!state.sending[conversationId]);
  const loadError = useLocalChatStore(state => state.errors[conversationId]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [assets, setAssets] = useState<Record<string, Asset>>({});
  const [preview, setPreview] = useState<Asset | null>(null);
  const [stopPending, setStopPending] = useState(false);
  const [recoverPending, setRecoverPending] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [follow, setFollow] = useState(true);
  const { copied, copyMessage } = useCopyChatReply(1500);
  const [rerunPending, setRerunPending] = useState(false);
  const rerunningRef = useRef(false);
  const panelRef = useRef<HTMLElement>(null);
  const messagesRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const currentId = useRef(conversationId);
  currentId.current = conversationId;
  const followRef = useRef(true);
  const ownedChat = chat?.projectId === projectId ? chat : null;
  const provider = ownedChat?.provider ?? "codex-local";
  const sequence = useChatSequenceGrant(projectId,provider,conversationId);
  const codexSkin = ownedChat?.provider === "codex-local";
  const latestTurnId = ownedChat?.messages[ownedChat.messages.length - 1]?.turnId;
  const terminalFailure = ownedChat && latestTurnId && terminalDshTurnFailure(ownedChat, latestTurnId);
  const cloud = chatUsesCloud(provider);
  const codex = provider === "codex-local";
  const access = useChatProviderAccess();
  const ProviderIcon = cloud ? Coins : UserRound;
  const providerLabel = cloud && access.cloudPrice ? `${CHAT_PROVIDER_LABELS[provider]} · ${access.cloudPrice}` : CHAT_PROVIDER_LABELS[provider];
  const providerQuota = cloud ? "使用 Bowerbird Bcoin" : "使用本机 DSH 的登录配置";
  const running = localChatRunning(ownedChat);
  const chatStatus = ownedChat?.status;
  const showStatusMark = !codexSkin || running || chatStatus === "failed" || chatStatus === "interrupted";
  const savedOptions = draft.codexOptions ?? ownedChat?.codexOptions;
  const codexOptions = onApplyPrompt ? savedOptions : agentChatOptions(provider, savedOptions);
  const chatModels = useChatCodexModels();
  const providerIssue = access.issue(provider);
  const blockedReason = providerIssue?.message ?? (codex ? chatCodexOptionError(codexOptions ?? {}, chatModels.models) : null);
  const canSend = !blockedReason;
  const rerunOptions = agentChatOptions(provider, ownedChat?.codexOptions);
  const rerunBlocked = !!providerIssue || (codex && !!chatCodexOptionError(rerunOptions ?? {}, chatModels.models));
  const rerunInputs = useMemo(() => new Map(ownedChat?.messages
    .filter(message => message.role === "user" && message.text.trim())
    .map(message => [message.turnId, message])), [ownedChat?.messages]);
  const { toolsByReply, groupedTools } = useMemo(() => {
    const toolsByReply = new Map<string, ChatMessage[]>();
    const groupedTools = new Set<string>();
    if (codexSkin && ownedChat) {
      const replies = new Map(ownedChat.messages.filter(message => message.role === "assistant").map(message => [message.turnId, message.id]));
      for (const message of ownedChat.messages) {
        // Video delivery stays inline, including the player and its status.
        if (message.role !== "tool" || message.id.endsWith("-video") || !message.text.trim()) continue;
        const replyId = replies.get(message.turnId);
        if (!replyId) continue;
        const records = toolsByReply.get(replyId) ?? [];
        records.push(message);
        toolsByReply.set(replyId, records);
        groupedTools.add(message.id);
      }
    }
    return { toolsByReply, groupedTools };
  }, [codexSkin, ownedChat?.messages]);
  const referenceKey = JSON.stringify([...new Set([...(ownedChat?.messages.flatMap(message => message.referenceAssetIds) ?? []), ...draft.referenceAssetIds])]);

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panelRef.current?.focus({ preventScroll: true });
    return () => { if (previous?.isConnected) previous.focus({ preventScroll: true }); };
  }, []);
  useEffect(() => {
    setLocalError(null); setHistoryOpen(false); setPreview(null); setStopPending(false); setRecoverPending(false);
    const position = scrollPositions.get(conversationId);
    followRef.current = position?.follow ?? true;
    setFollow(followRef.current);
    const release = pinLocalChat(conversationId);
    void useLocalChatStore.getState().loadConversation(conversationId).catch(() => {});
    return release;
  }, [conversationId]);
  useEffect(() => {
    let cancelled = false;
    const ids: string[] = JSON.parse(referenceKey);
    if (ids.length) void api.getAssetsByIds(ids).then(items => {
      if (!cancelled) setAssets(previous => ({ ...previous, ...Object.fromEntries(items.map(item => [item.id, item])) }));
    }).catch(() => { if (!cancelled) setLocalError("参考素材暂时无法读取，请稍后重新打开对话。"); });
    return () => { cancelled = true; };
  }, [referenceKey]);
  useEffect(() => {
    const onPick = (event: Event) => {
      const detail = (event as CustomEvent<string | { assetId?: string; id?: string; target?: string }>).detail;
      if (typeof detail === "object" && detail?.target === "creation-board") return;
      const id = typeof detail === "string" ? detail : detail?.assetId || detail?.id;
      if (!id || !ownedChat) return;
      const targetId = conversationId;
      void api.getAssetsByIds([id]).then(items => {
        const asset = items[0];
        if (!asset) throw new Error("找不到所选参考素材，请重新选择。");
        const current = localChatDraft(targetId);
        if (!current.referenceAssetIds.includes(id) && current.referenceAssetIds.length >= LOCAL_CHAT_MAX_REFERENCES) throw new Error("每条消息最多添加 8 个参考素材，请移除部分素材后继续。");
        if (!current.referenceAssetIds.includes(id)) useLocalChatStore.getState().setDraft(targetId, { ...current, referenceAssetIds: [...current.referenceAssetIds, id] });
        if (currentId.current === targetId) { setAssets(previous => ({ ...previous, [id]: asset })); setLocalError(null); }
      }).catch(error => { if (currentId.current === targetId) setLocalError(userErrorMessage(error, "添加参考素材失败，请重新选择。")); });
    };
    window.addEventListener(BOARD_ASSET_PICK_EVENT, onPick);
    return () => window.removeEventListener(BOARD_ASSET_PICK_EVENT, onPick);
  }, [conversationId, ownedChat?.id]);
  useLayoutEffect(() => {
    const element = messagesRef.current;
    if (!element) return;
    if (followRef.current) element.scrollTop = element.scrollHeight;
    else element.scrollTop = scrollPositions.get(conversationId)?.top ?? element.scrollTop;
  }, [conversationId, ownedChat?.revision, historyOpen]);
  useLayoutEffect(() => {
    const element = inputRef.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, 144)}px`;
  }, [draft.text]);

  const references = (ids: string[], removable = false) => ids.length ? <div className={`local-chat-references${removable ? " is-draft" : ""}`}>{ids.map((id, index) => {
    const asset = assets[id];
    const video = isVideoPath(asset?.store_path);
    const audio = isAudioPath(asset?.store_path);
    const label = `${video ? "参考视频" : audio ? "参考音频" : "参考图"} ${index + 1}`;
    return <div className="local-chat-reference" key={id}>
      <button type="button" disabled={!asset?.store_path} onClick={() => asset && setPreview(asset)} aria-label={`查看${label}${asset ? `：${asset.name}` : ""}`}>
        {audio ? <span>{label}</span> : asset?.store_path && (!video || asset.thumb_path) ? <img src={convertFileSrc(asset.thumb_path || asset.store_path)} alt={asset.name || label} /> : <span>{label}</span>}
      </button>
      {removable && <button type="button" className="local-chat-reference-remove" onClick={() => useLocalChatStore.getState().setDraft(conversationId, { ...draft, referenceAssetIds: draft.referenceAssetIds.filter(value => value !== id) })} aria-label={`移除${label}`}><X size={11} /></button>}
    </div>;
  })}</div> : null;
  const recover = async () => {
    if (!ownedChat || recoverPending || sending || running || rerunningRef.current) return;
    const targetId = conversationId;
    setRecoverPending(true); setLocalError(null);
    try { await useLocalChatStore.getState().recover(targetId); }
    catch (error) { if (currentId.current === targetId) setLocalError(userErrorMessage(error, "回复暂未取回，请稍后重试。")); }
    finally { if (currentId.current === targetId) setRecoverPending(false); }
  };
  const send = async () => {
    if (!ownedChat || running || sending || recoverPending || rerunningRef.current || !canSend || !draft.text.trim()) return;
    const snapshot = { text: draft.text, referenceAssetIds: [...draft.referenceAssetIds] };
    const targetId = conversationId;
    setLocalError(null); followRef.current = true; setFollow(true);
    try {
      await useLocalChatStore.getState().send({ projectId, conversationId: targetId, provider, sequenceGrant: sequence.grant, ...(codexOptions !== undefined ? { codexOptions: { ...codexOptions } } : {}), text: snapshot.text.trim(), referenceAssetIds: snapshot.referenceAssetIds, cardDefaults: getCardDefaults?.() }, true);
      sequence.accepted(sequence.grant);
      const current = localChatDraft(targetId);
      // Preserve typing or newly selected references added while the request was being accepted.
      if (current.text === snapshot.text && JSON.stringify(current.referenceAssetIds) === JSON.stringify(snapshot.referenceAssetIds)) useLocalChatStore.getState().setDraft(targetId, emptyDraft);
      if (currentId.current === targetId) inputRef.current?.focus();
    } catch (error) { if (currentId.current === targetId && !(error instanceof ChatPaymentCancelled)) setLocalError(userErrorMessage(error, "消息暂未发送，请查看对话状态后重试。")); }
  };
  const rerun = async (input: ChatMessage) => {
    if (!onRerun || onApplyPrompt || running || sending || recoverPending || rerunBlocked || rerunningRef.current) return;
    const panel = panelRef.current;
    const isSourceCurrent = () => !!panel?.isConnected;
    rerunningRef.current = true;
    setRerunPending(true);
    setLocalError(null);
    try {
      const ids = input.referenceAssetIds;
      const available = ids.length ? await api.getAssetsByIds(ids) : [];
      const byId = new Map(available.map(asset => [asset.id, asset]));
      const references = ids.map(id => {
        const asset = byId.get(id);
        if (!asset?.store_path) throw new Error("部分参考素材暂时无法读取，请重新选择素材后发送。");
        return asset;
      });
      if (isSourceCurrent()) await onRerun({ prompt: input.text, references, provider, codexOptions: rerunOptions }, isSourceCurrent);
    } catch (error) {
      if (isSourceCurrent() && !(error instanceof ChatPaymentCancelled)) setLocalError(userErrorMessage(error, "未能发起重跑，请稍后重试。"));
    } finally {
      rerunningRef.current = false;
      if (isSourceCurrent()) setRerunPending(false);
    }
  };
  const stop = async () => {
    if (stopPending || ownedChat?.status === "stopping") return;
    const targetId = conversationId;
    setStopPending(true); setLocalError(null);
    try { await useLocalChatStore.getState().stop(targetId); }
    catch (error) { if (currentId.current === targetId) setLocalError(userErrorMessage(error, "尚未确认停止，请稍后查看状态后重试。")); }
    finally { if (currentId.current === targetId) setStopPending(false); }
  };

  const addReference = onOpenLibrary && <button type="button" className="local-chat-add-image" onClick={onOpenLibrary}
    aria-label="添加对话参考素材" title="从素材库选择参考素材">
    {codexSkin ? <Plus size={16} aria-hidden="true" /> : <ImagePlus size={16} aria-hidden="true" />}
  </button>;

  return <section ref={panelRef} tabIndex={-1} role="complementary" aria-label="对话详情" className="project-inspector-shell local-chat-panel"
    data-project-inspector="chat" data-local-chat-id={conversationId} data-chat-provider={ownedChat?.provider} onKeyDown={event => {
    if (document.querySelector('[role="dialog"]')) return;
    // Reading/copying/chat editing belongs to this panel, not canvas undo or Space-to-pan.
    event.stopPropagation();
    if (event.key === "Escape" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (historyOpen) setHistoryOpen(false); else onClose();
    }
  }}>
    <header className="project-inspector-header local-chat-panel-header">
      <span className={`local-chat-heading-icon${running ? " is-running" : ""}`} aria-hidden="true">{codexSkin ? <ChatGptIcon /> : <AgentCardIcon size={18} />}</span>
      <div>
        <strong title={ownedChat?.title}>{ownedChat?.title || "Agent 对话详情"}</strong>
        <small aria-live="polite">
          {showStatusMark && <span className={`local-chat-status-sq${running ? " is-running"
            : chatStatus === "failed" ? " is-danger"
            : chatStatus === "interrupted" || chatStatus === "stopped" ? " is-warning"
            : ownedChat && chatStatus === "idle" && ownedChat.turnCount > 0 ? " is-done" : ""}`} aria-hidden="true" />}
          <span title={codexSkin ? QUOTA_SOURCES.chatgpt.detail : undefined}>{ownedChat ? `${CHAT_PROVIDER_LABELS[provider]} · ${localChatStatusLabel(ownedChat.status, ownedChat.turnCount)}`
            : loading ? "正在读取" : "对话暂不可用"}</span>
        </small>
      </div>
      {onSelectConversation && <button type="button" className="app-icon-button" onClick={() => setHistoryOpen(value => !value)} aria-label="查看对话历史" aria-expanded={historyOpen}><History size={16} /></button>}
      {onNewConversation && <button type="button" className="app-icon-button" onClick={onNewConversation} aria-label="发起新对话"><Plus size={16} /></button>}
      <button type="button" className="app-icon-button" onClick={onClose} aria-label="关闭对话详情" title="关闭详情（进行中的回复不会中断）"><X size={16} /></button>
    </header>
    {historyOpen && onSelectConversation ? <LocalChatHistory projectId={projectId} activeConversationId={conversationId} onOpen={id => { setHistoryOpen(false); onSelectConversation(id); }} onClose={() => setHistoryOpen(false)} /> : <>
      <div className="local-chat-reading"><div ref={messagesRef} className="local-chat-messages" tabIndex={0} aria-label="对话消息" onScroll={event => {
        const element = event.currentTarget;
        const nearBottom = element.scrollHeight - element.clientHeight - element.scrollTop < 44;
        followRef.current = nearBottom; setFollow(nearBottom);
        scrollPositions.set(conversationId, { top: element.scrollTop, follow: nearBottom });
      }}>
        {!ownedChat && <div className="local-chat-empty">{loadError != null ? <><p>{userErrorMessage(loadError, "对话暂时无法读取，请重试。")}</p><button type="button" onClick={() => void useLocalChatStore.getState().loadConversation(conversationId).catch(() => {})}>重新读取</button></> : loading ? "正在读取对话…" : "这段对话暂不可用，请返回画板重新打开。"}</div>}
        {ownedChat?.messages.map((message, index) => {
          const input = onRerun && !onApplyPrompt ? rerunInputs.get(message.turnId) : undefined;
          const duration = codexSkin && message.role === "assistant" ? replyDuration(message) : null;
          const roleLabel = message.role === "user" ? "你" : chatAssistantLabel(provider);
          return <Fragment key={message.id}>
          {message.role === "user" && ownedChat.vpsHistoryStartTurnId === message.turnId && <p className="local-chat-reply-hint">云端会话从这里开始。此前的对话保存在本机。</p>}
          {message.role === "tool" && message.id.endsWith("-video") ? <div className="local-chat-video" data-chat-video-status={message.status}>
          <p role="status">{message.status === "running" && <LoaderCircle size={13} className="local-chat-spin" />}{message.status === "failed" ? userErrorMessage(message.text, "视频制作未完成，可以继续对话修改。") : message.status === "stopped" || message.status === "interrupted" ? "视频制作已中断，可以继续对话。" : message.text}</p>
          {message.referenceAssetIds.map(id => { const path = assets[id]?.store_path; return path && isVideoPath(path) ? <VideoPlayer key={id} path={path} sourceKey={`chat:${conversationId}:${id}`} embedded /> : <p key={id}>视频暂时无法读取，请检查素材文件。</p>; })}
        </div> : message.role === "tool" ? !groupedTools.has(message.id) && <details className="local-chat-tool">
          <summary><Wrench size={12} aria-hidden="true" />公开工具记录<span>{toolStatusLabel(message.status)}</span></summary>
          <p>{toolRecordText(message)}</p>
        </details>
          : <article key={message.id} className={`local-chat-message is-${message.role}`} data-message-id={message.id} data-message-role={message.role}>
            {codexSkin ? <>
              <span className="sr-only">{roleLabel}</span>
              {message.role === "assistant" && <CodexReplyMetadata duration={duration} records={toolsByReply.get(message.id)} />}
            </> : <div className="local-chat-message-label">
              <strong>{message.role === "assistant" && <AgentCardIcon size={13} aria-hidden="true" />}{roleLabel}</strong>
              <time dateTime={new Date(message.createdAt).toISOString()}>{timeLabel(message.createdAt)}</time>
            </div>}
            {references(message.referenceAssetIds)}
            {message.text ? <MessageText text={message.text} /> : <p className="local-chat-pending">{message.status === "running" ? <><LoaderCircle size={13} className="local-chat-spin" />正在准备回复…</> : "本轮尚未收到回复。"}</p>}
            {message.role === "assistant" && (message.status !== "running" || message.paidCloudChat) &&
              <div className="local-chat-message-actions" role="group" aria-label="回复操作">
                {message.status !== "running" && message.text && (
                  <button type="button" className={`local-chat-icon-action${copied === message.id ? " is-copied" : ""}`}
                    onClick={() => void copyMessage(message)} aria-label="复制 Agent 回答"
                    title={copied === message.id ? "已复制" : "复制 Agent 回答"}>
                    {copied === message.id ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                  </button>
                )}
                {message.status !== "running" && input && (
                  <button type="button" className="local-chat-icon-action" onClick={() => void rerun(input)}
                    disabled={running || sending || recoverPending || rerunPending || rerunBlocked}
                    aria-label="按当前输入重跑" title="按当前输入重跑（开启新对话）">
                    <RotateCw size={14} aria-hidden="true" />
                  </button>
                )}
                {onApplyPrompt && message.status === "done" && message.text && (
                  <button type="button" className="local-chat-apply-prompt"
                    onClick={() => void onApplyPrompt(message.text).catch(error => notifyError(error, "回复未能应用到优化后提示词"))}>
                    应用到优化后提示词
                  </button>
                )}
                {message.status !== "done" && message.status !== "running" && <small>{message.dshTerminalError
                  ? userErrorMessage(message.dshTerminalError, "本机 DSH 本轮失败。")
                  : { stopped: "已停止 · 已收到的内容已保留", interrupted: "回复已中断 · 可以继续对话", failed: "本轮未完成" }[message.status]}</small>}
                {message.paidCloudChat && <ChatPaidReceipt conversationId={conversationId} turnId={message.turnId} />}
              </div>}
          </article>}
          {ownedChat.messages[index + 1]?.turnId !== message.turnId && ownedChat.actions?.filter(action => action.turnId === message.turnId).map(action =>
            <CardAction key={action.id} projectId={projectId} action={action} onLocate={onLocateCards} onUndo={onUndoCards} />)}
          </Fragment>;
        })}
        <span className="sr-only" role="status">{copied ? "已复制" : ""}</span>
        {ownedChat?.error && !ownedChat.messages.some(m => m.turnId === latestTurnId && m.dshTerminalError) && <p className="local-chat-notice" role="alert">{userErrorMessage(ownedChat.error, "本轮回复未完成，请检查连接后继续对话。")}</p>}
        {ownedChat?.status === "interrupted" && !ownedChat.error && <p className="local-chat-notice" role="status">上次回复已中断，已收到的内容已保留。可以发送消息继续对话。</p>}
        {!codex && ownedChat && !terminalFailure && !cloudChatEndedMessage(ownedChat.error) && ["interrupted", "stopped", "failed"].includes(ownedChat.status) && <button type="button" className="local-chat-recover" disabled={recoverPending || sending || rerunPending} onClick={() => void recover()}>{recoverPending ? "正在取回…" : "取回回复"}</button>}
      </div>
      {!follow && <button type="button" className="local-chat-latest" onClick={() => { followRef.current = true; setFollow(true); if (messagesRef.current) messagesRef.current.scrollTop = messagesRef.current.scrollHeight; }}><ArrowDown size={12} />回到最新消息</button>}
      </div>
      <div className="local-chat-reply-area">
        {localError && <p className="local-chat-notice" role="alert">{userErrorMessage(localError, "对话操作暂未完成，请稍后重试。")}</p>}
        {providerIssue ? <ProviderIssueNotice issue={providerIssue} className="local-chat-access-notice" />
          : blockedReason && <p className="local-chat-access-notice">{blockedReason}</p>}
        {cloud && access.error && <button type="button" onClick={access.retry}>重新获取报价</button>}
        {!codex && draft.referenceAssetIds.length > 0 && <p className="local-chat-access-notice">所选素材可用于建卡。图片内容分析可选择本机 Codex。</p>}
        <div className="local-chat-reply-box">
          {references(draft.referenceAssetIds, true)}
          <textarea ref={inputRef} aria-label="继续对话" placeholder={running ? "可以先写下一条消息…" : "继续对话…"} value={draft.text} rows={2}
            onChange={event => useLocalChatStore.getState().setDraft(conversationId, { ...draft, text: event.target.value })}
            onCompositionStart={() => { composingRef.current = true; }} onCompositionEnd={() => { composingRef.current = false; }}
            onKeyDown={event => { if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !composingRef.current && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) { event.preventDefault(); void send(); } }} />
          <div className="local-chat-reply-toolbar">
            {ownedChat && !onApplyPrompt && <ChatSequenceGrantControl state={sequence} disabled={running || sending || recoverPending} />}
            {codexSkin && addReference}
            {ownedChat && !codexSkin && <span className="local-chat-provider" data-quota={cloud ? "bowerbird" : "chatgpt"} title={`${providerLabel} · ${providerQuota}`}>
              <ProviderIcon size={12} strokeWidth={2.8} aria-hidden="true" />
              <span>{providerLabel}</span>
            </span>}
            {ownedChat && <CodexModelSelect compact codexStyle={codexSkin} allowServiceDefault={!!onApplyPrompt} provider={provider} value={codexOptions ?? {}} catalog={chatModels} disabled={running || sending || recoverPending}
              onChange={options => useLocalChatStore.getState().setDraft(conversationId, { ...draft, codexOptions: options })} />}
            {!codexSkin && addReference}
            {running ? <button type="button" className="local-chat-send is-stop" onClick={() => void stop()}
              disabled={stopPending || ownedChat?.status === "stopping"} aria-label="停止回复" title={codexSkin ? "停止回复" : undefined}>
              {stopPending || ownedChat?.status === "stopping"
                ? <LoaderCircle size={14} className="local-chat-spin" aria-hidden="true" />
                : <Square size={12} aria-hidden="true" />}
              {!codexSkin && "停止"}
            </button> : <button type="button" className="local-chat-send" onClick={() => void send()}
              disabled={!ownedChat || !canSend || !draft.text.trim() || sending || recoverPending || rerunPending}
              aria-label="发送对话消息" aria-keyshortcuts="Control+Enter Meta+Enter" title={codexSkin ? "发送对话消息（Ctrl / ⌘ + Enter）" : undefined}>
              {sending ? <LoaderCircle size={16} className="local-chat-spin" aria-hidden="true" /> : <ArrowUp size={17} aria-hidden="true" />}
              {!codexSkin && "发送"}
            </button>}
          </div>
        </div>
        <small className={codexSkin ? "sr-only" : "local-chat-reply-hint"}>Enter 换行 · Ctrl / ⌘ + Enter 发送</small>
      </div>
    </>}
    {preview && <ModalShell title={preview.name || "对话参考素材"} width="lg" onClose={() => setPreview(null)}>
      {isVideoPath(preview.store_path) ? <VideoPlayer path={preview.store_path!} /> : isAudioPath(preview.store_path) ? <MediaPreview playback asset={preview} /> : <img className="local-chat-image-preview" src={convertFileSrc(preview.store_path!)} alt={preview.name || "对话参考图"} />}
    </ModalShell>}
  </section>;
}
