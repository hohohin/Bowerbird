import { ChatSequenceGrantControl, useChatSequenceGrant } from "./ChatSequenceGrantControl";
import { generationTaskNavigation, agentTaskNavigation } from "../lib/projectActivity";
import { TacticalSelect } from "./TacticalSelect";
import { userErrorMessage } from "../lib/userError";
import { beginOnboardingOperation } from "../lib/onboardingStore";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Node as ProseMirrorNode } from "prosemirror-model";
import { DEFAULT_VIDEO_OPTIONS, VIDEO_RATIOS, imageInputError, isVideoPath, resolveVideoOptions, videoInputError, videoModelLabel, videoProvider, type GenerationSettings } from "../lib/videoGeneration";
import { VideoControls } from "./creation/VideoControls";
import { LocalVideoFrames } from "./creation/LocalVideoFrames";
import { H3OptimizeButton } from "./creation/H3OptimizeButton";
import { ComfyEnvironmentControl, type ComfyEnvironmentState } from "./ComfyVideoCard";
import { canUseComfyVideo, comfyAudioHint, comfyEnvironment, comfyEnvironmentReady, comfyVideoMode, DEFAULT_COMFY_VIDEO, h3R2VInputError, localVideoFrames, localVideoInputError, requireColabReady, type ComposerLocalVideoRequest } from "../lib/comfyVideo";
import { isAudioAsset } from "../lib/audioMedia";
import { selectedH3ComputeTarget } from "../lib/comfyEnvironmentState";
import { h3R2VPromptReferences, restoreH3R2VReferences, restoreH3VideoAudioReference } from "../lib/h3PromptOptimization";
import { ProviderQuota } from "./creation/ProviderQuota";
import { useStore } from "../store";
import { canStartAnotherAgentRun, canStartAnotherJob, countLimitedGenerationJobs, canUseAgentRun } from "../lib/entitlement";
import { generationProviderIssue } from "../lib/generationAvailability";
import { ProviderIssueNotice } from "./creation/ProviderIssueNotice";
import { H3_IMAGE, imageProviderLabel, isCloudProvider, supportsAnnotationCoordinates } from "../lib/genProviders";
import { api } from "../lib/api";
import {
  acquireCreativeSubmission,
  resolveContinuationParent,
  type CreativeParentCandidate,
  type CreativeParentSelection,
  type CreativeThreadResolution,
} from "../lib/creativeGeneration";
import { AGENT_DS_ENABLED, AGENT_Z_ENABLED, PRESET_FEATURE_ENABLED } from "../lib/featureFlags";
import { notify, notifyError, notifySuccess } from "../lib/notify";
import { isWorkspaceOperationCurrent } from "../lib/workspaceRoute";
import { captureGenerationSubmissionAuthority } from "../lib/generationIntent";
import { reportGalleryMerge } from "../lib/generationGallery";
import { DSH_AGENT_RUNTIME, UNIFIED_AGENT_SKILL } from "../lib/cloudAgentSelection";
import type { Asset } from "../lib/types";
import {
  BOARD_ASSET_PICK_EVENT,
  BOARD_PROMPT_LOADED_EVENT,
  useCreationEditor,
  type CreationEditorDraft,
} from "./creation/useCreationEditor";
import type { CreativePromptLoadRequest } from "../lib/creativeLaunch";
import type { CreativeComposerMode } from "../lib/creativeDraft";
import { CHAT_PROVIDER_LABELS, chatCodexOptionError, localChatInputError, type ChatCodexOptions, type ChatComposeRequest, type ChatProvider } from "../lib/localChat";
import { ChatPaymentCancelled } from "../lib/localChatPaid";
import { ChatProviderSelect, useChatProviderAccess } from "./creation/ChatProviderSelect";
import { CodexModelSelect, useChatCodexModels } from "./creation/CodexModelSelect";
import { RATIOS } from "./creation/ratios";
import { RatioSelect } from "./creation/RatioSelect";
import { ImageGenOptions } from "./creation/ImageGenOptions";
import { JoinPreviousGeneration } from "./creation/JoinPreviousGeneration";
import { ProviderSelect } from "./creation/ProviderSelect";
import { VisualProfileSelect } from "./creation/VisualProfileSelect";
import { BoardChipPreview } from "./creation/BoardChipPreview";
import { ArrowUp, ChevronDown, History, Image, Info, Maximize2, Palette, Sparkles, Video, X } from "lucide-react";
import { useTextWorkspace } from "./useTextWorkspace";
import { OverlayScrollArea } from "./CollectionScrollArea";
import { AgentCardIcon } from "./WorkflowLayerPresentation";
import "./CreationBoard.css";
import { ComposerProjection } from "./creation/ComposerProjection";
import { useTerminalCaret } from "./creation/useTerminalCaret";

// 画面比例偏好记忆（照 AssetDetail 的 localStorage 范式：bowerbird.<name> 前缀、try/catch 兜底）。
const BOARD_RATIO_KEY = "bowerbird.boardRatio";
function loadBoardRatio(): string | null {
  try {
    const v = localStorage.getItem(BOARD_RATIO_KEY);
    return v && RATIOS.some((r) => r.key === v) ? v : null;
  } catch {
    return null;
  }
}
function saveBoardRatio(v: string | null) {
  try {
    if (v) localStorage.setItem(BOARD_RATIO_KEY, v);
    else localStorage.removeItem(BOARD_RATIO_KEY);
  } catch {
    // ignore storage errors
  }
}

// Agent DS 一轮对话结束（done/error）的窗口事件：App 监听后端 agent-z://output 分流派发，
// CreationBoard 在此解除 agentDsBusy（一轮可长达数分钟，发送 invoke 本身立即返回）。
export const AGENT_DS_DONE_EVENT = "bowerbird://agent-ds-done";

/**
 * 主屏素材库与画板共用的工业制图创作框，顶部选择图片／视频／对话与视觉规范，
 * 正文保留句中引用，输出参数和发送集中在底部。编辑器
 * 内核（ProseMirror doc / 光标 / 序列化）下沉到 useCreationEditor + creation/* 模块，
 * 本组件只管「组稿周边」：用途（preset）CRUD / 复制 / 发送 / 预览。
 *
 * 两态：常驻未激活（普通浏览）⇄ 创作模式激活（store.boardOpen）；宿主用
 * CreationModeIndicator 呈现共用的边框与状态标签。编辑框
 * 获得焦点（onFocus，ProseMirror contenteditable 冒泡）即激活；右上角收起按钮退出。
 * 本框不提供续轮入口，续轮由绘画详情承载。会话「重新编辑」坞期间本组件整体让位
 * （App 按 !genEditing 挂载）。
 *
 * 非创作模式未聚焦时只露出正文首行（复用原编辑器，不复制文本）；点击或键盘聚焦后展开。
 * 在工具栏与内部菜单间操作保持展开，草稿与创作模式不因失焦被清空。
 *
 * 参考图入口：宿主处理图片预览与引用手势，引用事件在光标处插 image chip；也可手输 @图名，
 * 空格/标点后自动识别为 image chip。维度环（CaptionRing）为全局组件（长按图片呼出），
 * 点环上扇区经 store.pendingKeyword 由本板编辑器消费插入 keyword chip。
 */
export interface CreationBoardProps {
  embedded?: boolean;
  projectId?: string;
  header?: ReactNode;
  initialDraft?: CreationEditorDraft | null;
  initialAssetIds?: string[];
  continuationCandidates?: CreativeParentCandidate[];
  focusedContinuationNodeId?: string | null;
  focusedContinuationThreadId?: string | null;
  promptLoadRequest?: CreativePromptLoadRequest | null;
  onPromptLoadConsumed?: (requestId: string) => void;
  onDraftChange?: (draft: CreationEditorDraft) => void;
  onOpenLibrary?: () => void;
  registerDraftFlush?: (flush: (() => void) | null) => void;
  beforeGenerate?: () => Promise<void>;
  prepareProject?: () => Promise<string>;
  onGenerationSubmitted?: (projectId: string, threadId?: string | null, nodeId?: string | null) => void;
  onGenerateLocalVideo?: (request: ComposerLocalVideoRequest, projectId?: string) => Promise<void>;
  onOptimizeLocalVideo?: (request: ComposerLocalVideoRequest, projectId?: string) => Promise<string>;
  composerMode?: CreativeComposerMode;
  onComposerModeChange?: (mode: CreativeComposerMode) => void;
  onSendChat?: (request: ChatComposeRequest, projectId?: string, sentDraftJson?: string) => Promise<void>;
  chatProvider?: ChatProvider;
  chatCodexOptions?: ChatCodexOptions;
  onChatCodexOptionsChange?: (options: ChatCodexOptions) => void;
  onChatProviderChange?: (provider: ChatProvider) => void;
  onOpenChatHistory?: () => void;
  chatHistoryOpen?: boolean;
  resolveCreativeThread?: (
    parentAssetId: string | null,
    prompt: string,
    routeRevision?: number,
    continuationRequestId?: string | null,
    parentNodeId?: string | null,
    projectId?: string,
  ) => Promise<CreativeThreadResolution>;
}

export function CreationBoard({
  embedded = false,
  projectId,
  header,
  initialDraft,
  initialAssetIds = [],
  continuationCandidates = [],
  focusedContinuationNodeId = null,
  focusedContinuationThreadId = null,
  promptLoadRequest = null,
  onPromptLoadConsumed,
  onDraftChange,
  registerDraftFlush,
  beforeGenerate,
  prepareProject,
  onGenerationSubmitted,
  onGenerateLocalVideo,
  onOptimizeLocalVideo,
  composerMode,
  onComposerModeChange,
  onSendChat,
  chatProvider = "codex-local",
  chatCodexOptions,
  onChatCodexOptionsChange,
  onChatProviderChange,
  onOpenChatHistory,
  chatHistoryOpen,
  resolveCreativeThread,
}: CreationBoardProps = {}) {
  const editorLabelId = useId();
  const profilePanelId = useId();
  const [profileOpen, setProfileOpen] = useState(false);
  const profileTriggerRef = useRef<HTMLButtonElement>(null);
  const editorScrollRef = useRef<HTMLDivElement>(null);
  const agentMenuRef = useRef<HTMLDivElement>(null);
  const agentTriggerRef = useRef<HTMLButtonElement>(null);
  const [agentMenuOpen, setAgentMenuOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const codexHealth = useStore((s) => s.codexHealth);
  const creating = useStore((s) => s.boardOpen);
  const activeProjectId = useStore((s) => s.activeProjectId);
  const genJobOrder = useStore((s) => s.genJobOrder);
  const galleryProjectId = projectId ?? activeProjectId;
  const [joinPrevious, setJoinPrevious] = useState(false);
  const [previousJobId, setPreviousJobId] = useState<string | null>(null);
  const [galleryInspection, setGalleryInspection] = useState(0);
  useEffect(() => { setJoinPrevious(false); setPreviousJobId(null); }, [galleryProjectId]);
  useEffect(() => {
    let current = true;
    if (!galleryProjectId) return;
    void api.previousGalleryGeneration(galleryProjectId).then(id => { if (current) setPreviousJobId(id); }).catch(() => {});
    return () => { current = false; };
  }, [galleryProjectId, genJobOrder, creating, galleryInspection]);
  const setBoardActive = useStore((s) => s.setBoardActive);
  const dreaminaHealth = useStore((s) => s.dreaminaHealth);
  const cloudAuth = useStore((s) => s.cloudAuth);
  const cloudEntitlement = useStore((s) => s.cloudEntitlement);
  const cloudAvailable = cloudAuth?.cloud_available ?? false;
  const isTestAccount = cloudEntitlement?.is_test_account === true;
  const runningJobCount = useStore((s) => countLimitedGenerationJobs(s.genJobs));
  const selectedImageProvider = useStore((s) => s.activeGenProvider);
  const [generation, setGeneration] = useState<GenerationSettings>(() => initialDraft?.generation ?? { media: "image" });
  const isChat = composerMode === "chat";
  const sequence = useChatSequenceGrant(prepareProject ? projectId : galleryProjectId ?? undefined, chatProvider, composerMode);
  const chatAccess = useChatProviderAccess();
  const chatModels = useChatCodexModels();
  const isVideo = generation.media === "video";
  const isLocalVideo = isVideo && !!generation.localVideo;
  const localAllowed = canUseComfyVideo(cloudAuth, cloudEntitlement);
  const [localEnvironment, setLocalEnvironment] = useState<ComfyEnvironmentState>({ ready: false, checking: true, message: "正在检测环境…" });
  const activeGenProvider = isChat ? "codex" : isLocalVideo ? "comfy-video" : isVideo ? videoProvider(generation.videoChannel, generation.videoOptions ?? DEFAULT_VIDEO_OPTIONS) : selectedImageProvider;
  const draftRef = useRef<CreationEditorDraft | null>(initialDraft ?? null);
  const generationRef = useRef(generation);
  generationRef.current = generation;
  const persistGenerationDraft = (draft: CreationEditorDraft) => {
    draftRef.current = draft;
    onDraftChange?.({ ...draft, generation: generationRef.current });
  };
  useEffect(() => {
    if (draftRef.current) onDraftChange?.({ ...draftRef.current, generation });
  }, [generation]);
  const setActiveGenProvider = useStore((s) => s.setActiveGenProvider);
  const defaultProvider = useStore((s) => s.defaultProvider);
  const setDefaultProvider = useStore((s) => s.setDefaultProvider);
  const startGeneration = useStore((s) => s.startGeneration);
  const presets = useStore((s) => s.presets);
  const activePresetId = useStore((s) => s.activePresetId);
  const setActivePreset = useStore((s) => s.setActivePreset);
  const reloadPresets = useStore((s) => s.reloadPresets);
  const updateCloudAgentRun = useStore((s) => s.updateCloudAgentRun);
  const cloudAgentRuns = useStore((s) => s.cloudAgentRuns);
  const pendingComposerMode = useStore((s) => s.pendingComposerMode);
  const clearPendingComposerMode = useStore((s) => s.clearPendingComposerMode);
  const ackPendingCreativeContinuation = useStore((s) => s.ackPendingCreativeContinuation);
  const settings = useStore((s) => s.settings);
  const activeVisualProfileId = useStore((s) => s.activeVisualProfileId);
  const setActiveVisualProfile = useStore((s) => s.setActiveVisualProfile);

  // consumePendingKeyword：本板是维度环点选（pendingKeyword）的唯一消费方（编辑坞不抢）。
  // initialEmpty：空文档开局（配 is-empty 占位「描述你的意图，开始创作吧」；有草稿仍恢复），
  // 取代旧「请参考」预填——提示职责交给占位文字。
  const {
    hostRef,
    viewRef,
    focus,
    flushDraft,
    loadPrompt,
    getDraft,
    finalPrompt,
    promptWithAssetToken,
    rawPrompt,
    references,
    referenceNodeIds,
    dimensionSources,
    graphSources,
    agentPromptReferences,
  } = useCreationEditor({
    consumePendingKeyword: true,
    initialEmpty: true,
    enterInsertsParagraph: isChat,
    draftKey: embedded ? null : undefined,
    initialDraft,
    onDraftChange: persistGenerationDraft,
  });
  const textWorkspace = useTextWorkspace({ scopeKey: `${embedded ? projectId ?? "library" : "board"}:${composerMode ?? generation.media}`, projectId, getDraft, loadPrompt, focus });
  useTerminalCaret(viewRef, hostRef);
  const videoOptions = resolveVideoOptions(generation.videoOptions ?? DEFAULT_VIDEO_OPTIONS, references);
  const localFrames = useMemo(() => localVideoFrames(references), [references]);
  const localMode = comfyVideoMode(generation.localVideo ?? DEFAULT_COMFY_VIDEO);
  const r2v = isLocalVideo && localMode === "r2v";
  const localFrameCount = localMode === "r2v" ? localFrames.length : localMode === "text" ? 0 : localMode === "reference" ? 1 : 2;
  const localAudio = isLocalVideo ? references.filter(isAudioAsset) : [];
  const localVideos = r2v ? references.filter(asset => isVideoPath(asset.store_path)) : [];
  const audioAssetId = r2v ? undefined : localAudio[0]?.id;
  const audioToken = localMode === "reference" && !finalPrompt.includes("<Audio 1>") ? "<Audio 1>" : "";
  const r2vRefs = r2v ? { referenceImages: localFrames.map(asset => asset.id), referenceVideos: localVideos.map(asset => asset.id),
    referenceAudios: localAudio.map(asset => asset.id) } : undefined;
  const localPrompt = r2vRefs ? promptWithAssetToken(id => {
    const image = r2vRefs.referenceImages.indexOf(id), video = r2vRefs.referenceVideos.indexOf(id), audio = r2vRefs.referenceAudios.indexOf(id);
    const tag = image >= 0 ? `<Picture ${image + 1}>` : video >= 0 ? `<Video ${video + 1}>`
      : audio >= 0 && !r2vRefs.referenceVideos.length ? `<Audio ${audio + 1}>` : "";
    return !tag || finalPrompt.includes(tag) ? "" : tag;
  }) : audioAssetId ? promptWithAssetToken(id => id === audioAssetId ? audioToken : undefined) : finalPrompt;
  const [optimizingH3, setOptimizingH3] = useState(false);
  const h3Scope = JSON.stringify([projectId, cloudAuth?.user_id, isLocalVideo, localMode, generation.localVideo?.seconds, generation.localVideo?.ratio, audioAssetId, r2vRefs]);
  const h3ScopeRef = useRef(h3Scope);
  h3ScopeRef.current = h3Scope;
  const localVideoRequest = (): ComposerLocalVideoRequest => ({ prompt: localPrompt, options: { ...generation.localVideo! },
    firstFrame: localMode === "frames" || localMode === "reference" ? localFrames[0]?.id ?? "" : "",
    lastFrame: localMode === "frames" ? localFrames[1]?.id : undefined, audioAssetId, ...r2vRefs });
  const localOptimizationError = r2v ? h3R2VInputError(localFrames.length, localVideos.length, localAudio.length, false)
    : localAudio.length > 1 ? "本地 H3 每次可使用一段录音，请移除多余录音。" : null;

  async function optimizeH3Prompt() {
    if (!onOptimizeLocalVideo || !isLocalVideo || optimizingH3 || submitting || !localPrompt.trim()) return;
    if (localOptimizationError) { notifyError(localOptimizationError, "参考素材不适用"); return; }
    const origin = useStore.getState();
    const originId = prepareProject ? origin.activeProjectId : projectId ?? origin.activeProjectId;
    const claim = acquireCreativeSubmission(originId);
    if (!claim) return;
    const scope = h3Scope;
    const request = localVideoRequest();
    const current = () => {
      const state = useStore.getState();
      return mounted.current && h3ScopeRef.current === scope && claim.isCurrent()
        && state.cloudAuth?.user_id === origin.cloudAuth?.user_id
        && (!prepareProject || state.libraryHomeView === origin.libraryHomeView)
        && isWorkspaceOperationCurrent(originId, state.activeProjectId, state.projectRoutePending, origin.projectRouteRevision, state.projectRouteRevision);
    };
    setOptimizingH3(true);
    flushDraft();
    try {
      if (!localAllowed) throw new Error("本地 H3 需要有效的 Pro／Studio 权益或测试账号资格");
      if (!isTestAccount || !canUseAgentRun(origin.cloudEntitlement, UNIFIED_AGENT_SKILL)) throw new Error("当前账号尚未开放 Cloud DSH，请使用已获授权的测试账号");
      if (request.prompt.trim().length > 16000) throw new Error("提示词不能超过 16000 字");
      if (!current()) return;
      const result = await onOptimizeLocalVideo(request, projectId);
      if (current() && (!audioAssetId || localMode !== "reference" || restoreH3VideoAudioReference(request.prompt, result) === result)) {
        const restored = r2v ? restoreH3R2VReferences(request.prompt, result, h3R2VPromptReferences(request)) : result;
        if (restored === result) applyH3Prompt(result);
      }
    } catch (error) { if (current()) notifyError(error, "提示词优化未完成，请在任务中心查看原任务。"); }
    finally { claim.release(); if (mounted.current) setOptimizingH3(false); }
  }

  function applyH3Prompt(result: string) {
    const view = viewRef.current;
    if (!view || !result.trim()) return;
    // Preserve media identity/order, including canvas references, while replacing text.
    const images: ProseMirrorNode[] = [];
    view.state.doc.descendants(node => { if (node.type.name === "image") images.push(node); });
    const { schema } = view.state;
    const paragraphs = result.trim().split(/\r?\n/).map(line => schema.nodes.paragraph.create(null, line ? schema.text(line) : undefined));
    if (images.length) paragraphs.push(schema.nodes.paragraph.create(null, images));
    view.dispatch(view.state.tr.replaceWith(0, view.state.doc.content.size, paragraphs));
    flushDraft();
    view.focus();
  }

  useEffect(() => {
    registerDraftFlush?.(flushDraft);
    return () => registerDraftFlush?.(null);
  }, [flushDraft, registerDraftFlush]);

  const initialAssetsAppliedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!embedded || !projectId || initialAssetsAppliedRef.current === projectId) return;
    initialAssetsAppliedRef.current = projectId;
    if (initialAssetIds.length === 0) return;
    const timer = window.setTimeout(() => {
      for (const assetId of initialAssetIds) {
        // 新建项目的参考图预填不代表用户已点击对话框。
        window.dispatchEvent(new CustomEvent(BOARD_ASSET_PICK_EVENT, { detail: { assetId, focus: false } }));
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [projectId, embedded, initialAssetIds]);

  const appliedPromptLoadRef = useRef<string | null>(null);
  useEffect(() => {
    if (!embedded || !promptLoadRequest || appliedPromptLoadRef.current === promptLoadRequest.id) return;
    // 避开开发态 StrictMode 的首次挂载重放：首次 timer 会在 cleanup 中取消，稳定实例
    // 才真正覆盖草稿并确认请求，避免同一 prompt 被两个临时编辑器重复消费。
    const timer = window.setTimeout(() => {
      if (!loadPrompt(promptLoadRequest)) return;
      setGeneration(promptLoadRequest.generation ?? { media: "image" });
      if (promptLoadRequest.generation?.media === "video") {
        setCloudAgentMode(false); setAgentMode("off"); setAgentZMode(false); setAgentGMode(false); setAgentDsMode(false);
      }
      if (promptLoadRequest.generation?.ratio !== undefined) setRatio(promptLoadRequest.generation.ratio ?? null);
      appliedPromptLoadRef.current = promptLoadRequest.id;
      setBoardActive(true);
      window.dispatchEvent(new CustomEvent(BOARD_PROMPT_LOADED_EVENT, {
        detail: { requestId: promptLoadRequest.id },
      }));
      notifySuccess("生成提示词已载入创作框");
      onPromptLoadConsumed?.(promptLoadRequest.id);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [embedded, loadPrompt, onPromptLoadConsumed, promptLoadRequest, setBoardActive]);

  // 画面比例（null=自动/不指定，发送时不注入 instruction）。记忆进 localStorage，跨会话保留。
  const [ratio, setRatio] = useState<string | null>(() => {
    const restored = initialDraft?.generation?.ratio ?? loadBoardRatio();
    return isVideo && !VIDEO_RATIOS.includes(restored ?? "") ? "16:9" : restored;
  });
  const selectRatio = (v: string | null) => {
    setRatio(v);
    setGeneration((current) => ({ ...current, ratio: v }));
    saveBoardRatio(v);
  };
  // 生成选项（仅即梦 / Cloud 生图引擎）：张数（1–4）与透明图层（background:
  // transparent）都不再常驻工具条，统一收进「生成选项」弹层（ImageGenOptions）；
  // codex 沿用提示词驱动张数、不支持透明参数。
  const [genCount, setGenCount] = useState<number>(() => initialDraft?.generation?.count ?? 1);
  const [transparentLayer, setTransparentLayer] = useState<boolean>(() => initialDraft?.generation?.transparent ?? false);
  const selectGenCount = (v: number) => {
    setGenCount(v);
    setGeneration((current) => ({ ...current, count: v }));
  };
  const selectTransparentLayer = (v: boolean) => {
    setTransparentLayer(v);
    setGeneration((current) => ({ ...current, transparent: v }));
  };
  // 创作板「用途」（preset）登记：只需用途名，body 取当前编辑框内容
  const [creatingPreset, setCreatingPreset] = useState(false);
  const [newName, setNewName] = useState("");
  // 用途编辑/删除（inline）
  const [editingPresetId, setEditingPresetId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [editBody, setEditBody] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  // Agent 方案开关：off = 直发；a = 方案A（子句挑选）；b = 方案B（skill 审查修复）。两者互斥。
  const [agentMode, setAgentMode] = useState<"off" | "a" | "b">("off");
  const [agentAvailable, setAgentAvailable] = useState(false);
  const [agentBusy, setAgentBusy] = useState(false);
  // 正式 Agent 只有一个开关；新 Run 固定使用统一 DSH，历史 runtime 由各 Run 快照保留。
  // 失去权限时保留用户的 Agent 意图并禁用发送，避免静默改走普通生成。
  const [cloudAgentMode, setCloudAgentMode] = useState(false);
  const [cloudAgentBusy, setCloudAgentBusy] = useState(false);
  // Agent Z（dev-only）：创作板消息投递到 Claude Code TUI 终端，Bowerbird 侧不走生图链路；与 A/B 互斥。
  const [agentZMode, setAgentZMode] = useState(false);
  const [agentZAvailable, setAgentZAvailable] = useState(false);
  const [agentZBusy, setAgentZBusy] = useState(false);
  // Agent G（dev-only）：同机制投递到 codex TUI 终端（独立窗口会话）；与 A/B/Z/DS 互斥。
  // busy 与 Z 共用（同一后端命令通路）。可用性 = Z 通道探活（release 构建后端拒绝 → 不渲染，
  // 约定 30/36 同款门控）+ codexHealth（codex CLI 安装 + 登录态）。
  const [agentGMode, setAgentGMode] = useState(false);
  // Agent DS（dev-only）：把编辑器内容 + 参考图投递到本机 DSH 队列（.agent-z/ds-inbox/pending/），
  // 由用户自己那条 DSH 会话接住（借用其全量工具与既有上下文）；回传不回流创作板，故投递成功即
  // 立即解除 busy。与 A/B/Z/G 互斥；可用性仍沿用 A/B 同源的 agent-worker 探活。
  const agentDsAvailable = agentAvailable && AGENT_DS_ENABLED;
  const [agentDsMode, setAgentDsMode] = useState(false);
  const [agentDsBusy, setAgentDsBusy] = useState(false);
  // 设置「开发者选项」的对话框模式开关（settings 未加载 = 默认：仅正式 Agent 开）。
  // 关闭的模式按钮不渲染；可用性健康检查（agentAvailable / agentZAvailable / codexHealth）照常叠加。
  const agentModeOn = settings?.agent_mode_enabled ?? true;
  const agentAOn = settings?.agent_a_mode_enabled ?? false;
  const agentBOn = settings?.agent_b_mode_enabled ?? false;
  const agentZOn = settings?.agent_z_mode_enabled ?? false;
  const agentGOn = settings?.agent_g_mode_enabled ?? false;
  const agentDsOn = settings?.agent_ds_mode_enabled ?? false;
  // 生成选项（张数 + 透明图层）只在即梦 / Cloud 生图（且非 Agent 模式）下显示。
  const countSupported = !isVideo && !cloudAgentMode
    && (activeGenProvider === "jimeng" || isCloudProvider(activeGenProvider));
  const activePreset = useMemo(
    () => presets.find((p) => p.id === activePresetId) ?? null,
    [presets, activePresetId]
  );

  useEffect(() => {
    api.localAgentHealth().then(setAgentAvailable).catch(() => setAgentAvailable(false));
    if (AGENT_Z_ENABLED) {
      api.agentZHealth().then((status) => setAgentZAvailable(status.ok)).catch(() => setAgentZAvailable(false));
    }
  }, []);

  // Agent DS 一轮结束（harness 落 done/error 状态事件 → App 派发）即解除 busy
  useEffect(() => {
    const onDone = () => setAgentDsBusy(false);
    window.addEventListener(AGENT_DS_DONE_EVENT, onDone);
    return () => window.removeEventListener(AGENT_DS_DONE_EVENT, onDone);
  }, []);

  // 执行结果回到创作器时显式恢复 Agent / 普通生成模式；消费即清，防止重挂载误触发。
  useEffect(() => {
    if (!pendingComposerMode) return;
    setCloudAgentMode(pendingComposerMode === "agent");
    setAgentMode("off");
    setAgentZMode(false);
    setAgentGMode(false);
    setAgentDsMode(false);
    clearPendingComposerMode();
  }, [pendingComposerMode, clearPendingComposerMode]);

  // 设置里关闭的模式：隐藏按钮同时复位其激活态（含「开启 Agent 模式再试」等异步置位路径）。
  useEffect(() => {
    if ((isVideo || !agentModeOn) && cloudAgentMode) {
      setCloudAgentMode(false);
    }
    if ((isVideo || !agentAOn) && agentMode === "a") setAgentMode("off");
    if ((isVideo || !agentBOn) && agentMode === "b") setAgentMode("off");
    if ((isVideo || !agentZOn) && agentZMode) setAgentZMode(false);
    if ((isVideo || !agentGOn) && agentGMode) setAgentGMode(false);
    if ((isVideo || !agentDsOn) && agentDsMode) setAgentDsMode(false);
  }, [
    isVideo, agentModeOn, agentAOn, agentBOn, agentZOn, agentGOn, agentDsOn,
    cloudAgentMode, agentMode, agentZMode, agentGMode, agentDsMode,
  ]);

  // 记录焦点收起状态；创作模式优先保持展开，退出后恢复收起。
  const dockRef = useRef<HTMLDivElement>(null);
  const [collapsed, setCollapsed] = useState(true);
  const isCollapsed = !creating && collapsed;
  // A mode mounts already expanded; only a real collapsed-to-open entry animates.
  const [canAnimateExpansion, setCanAnimateExpansion] = useState(isCollapsed);
  useLayoutEffect(() => {
    if (isCollapsed) {
      setCanAnimateExpansion(true);
      if (editorScrollRef.current) editorScrollRef.current.scrollTop = 0;
    }
  }, [isCollapsed]);
  useEffect(() => {
    const editor = hostRef.current?.querySelector(".ProseMirror");
    editor?.setAttribute("role", "textbox");
    editor?.setAttribute("aria-labelledby", editorLabelId);
    editor?.setAttribute("aria-multiline", "true");
  }, [hostRef, editorLabelId]);
  useEffect(() => {
    if (!agentMenuOpen) return;
    const frame = requestAnimationFrame(() => agentMenuRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus());
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !agentMenuRef.current?.contains(event.target)
        && !agentTriggerRef.current?.contains(event.target)) setAgentMenuOpen(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setAgentMenuOpen(false);
      agentTriggerRef.current?.focus();
    }
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => { cancelAnimationFrame(frame); document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape); };
  }, [agentMenuOpen]);
  useEffect(() => {
    function onPointerDown(event: PointerEvent) {
      const menu = event.target instanceof Element ? event.target.closest(".model-select-menu, .composer-local-frames, .comfy-environment-panel, .tactical-select-menu, .ratio-select-menu, .image-options-menu") : null;
      const ownMenu = menu && dockRef.current?.querySelector(`[aria-controls="${menu.id}"]`);
      if (event.target instanceof Node && !dockRef.current?.contains(event.target) && !ownMenu) {
        setCollapsed(true);
        setProfileOpen(false);
      }
    }
    const onWindowBlur = () => setCollapsed(true);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, []);
  function exitCreationMode() {
    setAgentMenuOpen(false);
    setProfileOpen(false);
    setBoardActive(false);
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && dockRef.current?.contains(focused)) focused.blur();
    setCollapsed(true);
  }

  function selectMedia(media: "image" | "video") {
    if (onComposerModeChange && composerMode !== media) { onComposerModeChange(media); return; }
    const nextRatio = media === "video" && !VIDEO_RATIOS.includes(ratio ?? "") ? "16:9" : ratio;
    setRatio(nextRatio);
    setGeneration({ ...generation, media, videoOptions, ratio: nextRatio });
    setCloudAgentMode(false); setAgentMode("off"); setAgentZMode(false); setAgentGMode(false); setAgentDsMode(false);
    setAgentMenuOpen(false);
  }

  const exitCreationModeRef = useRef(exitCreationMode);
  exitCreationModeRef.current = exitCreationMode;

  useEffect(() => {
    let composing = false;
    let escapeBlocked = false;
    const onCompositionStart = () => { composing = true; };
    const onCompositionEnd = () => { composing = false; };
    function captureEscape(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      // 在弹层处理按键前记录状态，防止同一次 Esc 关闭弹层后继续退出创作。
      const state = useStore.getState();
      escapeBlocked = composing || event.isComposing || event.keyCode === 229
        || !!hostRef.current?.closest("[inert]")
        || !!state.captionRing || !!state.contextMenu
        || !!document.querySelector(
          '[role="dialog"][aria-modal="true"], [role="menu"], [role="listbox"], [aria-haspopup][aria-expanded="true"]',
        );
    }
    function onEscape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.repeat || event.defaultPrevented
        || escapeBlocked || !useStore.getState().boardOpen) return;
      event.preventDefault();
      // 与点击退出页签一致地离开编辑焦点，之后再次点击编辑框可重新激活。
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && hostRef.current?.contains(focused)) focused.blur();
      exitCreationModeRef.current();
    }
    window.addEventListener("compositionstart", onCompositionStart, true);
    window.addEventListener("compositionend", onCompositionEnd, true);
    window.addEventListener("keydown", captureEscape, true);
    // ProseMirror 会消费 Escape 来选择父节点；创作框中用退出创作替代该默认动作。
    const editorHost = hostRef.current;
    editorHost?.addEventListener("keydown", onEscape, true);
    window.addEventListener("keydown", onEscape);
    return () => {
      window.removeEventListener("compositionstart", onCompositionStart, true);
      window.removeEventListener("compositionend", onCompositionEnd, true);
      window.removeEventListener("keydown", captureEscape, true);
      editorHost?.removeEventListener("keydown", onEscape, true);
      window.removeEventListener("keydown", onEscape);
    };
  }, [hostRef]);

  // 对话框高度 → --board-dock-h：瀑布流滚动容器据此留底部 padding，最后一行素材
  // 不被对话框盖住；收起和展开按实际可见高度更新。
  useEffect(() => {
    if (embedded) return;
    const el = dockRef.current;
    if (!el) return;
    const apply = () =>
      document.documentElement.style.setProperty("--board-dock-h", `${el.offsetHeight}px`);
    apply();
    const obs = new ResizeObserver(apply);
    obs.observe(el);
    return () => {
      obs.disconnect();
      document.documentElement.style.removeProperty("--board-dock-h");
    };
  }, [embedded]);

  // 按当前选中的 provider 判健康（云端需开关+登录+余额，其余读各自 health）。
  const cloudBalance = cloudEntitlement
    ? cloudEntitlement.balances.daily + cloudEntitlement.balances.sub + cloudEntitlement.balances.topup
    : 0;
  const providerIssue = isChat ? chatAccess.issue(chatProvider)
    : isLocalVideo || cloudAgentMode || agentZMode || agentGMode || agentDsMode ? null
    : generationProviderIssue(activeGenProvider, { cloudAuth, cloudEntitlement, codexHealth, dreaminaHealth });
  const targetUnavailableReason = isLocalVideo
    ? !localAllowed ? "本地 H3 需要有效的 Pro／Studio 权益或测试账号资格。"
      : !onGenerateLocalVideo ? "请在项目画板中使用本地视频生成。"
      : !localEnvironment.ready ? userErrorMessage(localEnvironment.message, "当前环境未设置好，点击配置。") : null
    : providerIssue?.message ?? null;
  const targetReady = targetUnavailableReason === null;
  // 统一 Agent 使用云端工具；普通生成的引擎选择不改变 Agent 路线。
  const activeCloudAgentRunCount = Object.values(cloudAgentRuns).filter((run) =>
    !["succeeded", "failed", "cancelled"].includes(run.status)
  ).length;
  const cloudAgentEntitled = isTestAccount && cloudEntitlement?.user_id === cloudAuth?.user_id &&
    canUseAgentRun(cloudEntitlement, UNIFIED_AGENT_SKILL);
  const cloudAgentHasCapacity = canStartAnotherAgentRun(cloudEntitlement, activeCloudAgentRunCount, UNIFIED_AGENT_SKILL);
  const cloudAgentRequiredBalance = 30;
  const projectAgentContextReady = (!!projectId || !!prepareProject) && !!resolveCreativeThread;
  const cloudAgentReady =
    projectAgentContextReady &&
    cloudAgentEntitled &&
    cloudAgentHasCapacity &&
    cloudAvailable &&
    !!cloudAuth?.logged_in &&
    cloudBalance >= cloudAgentRequiredBalance;
  const targetProviderLabel = isLocalVideo ? "本地 H3" : isVideo ? videoModelLabel(videoOptions.model_version) : imageProviderLabel(activeGenProvider, cloudEntitlement, settings?.dreamina_model_version);
  const sendTooltipId = useId();
  const referenceError = isLocalVideo ? localVideoInputError(localPrompt, localFrames, generation.localVideo!, localAudio, localVideos) : !isVideo && !cloudAgentMode && !agentZMode && !agentGMode && !agentDsMode
    ? imageInputError(references) : null;
  const imageReferenceError = !isChat && !isLocalVideo ? referenceError : null;
  const sendDisabledReason = isChat
    ? submitting ? "正在发送消息，请稍候。" : providerIssue?.message
      ?? (chatProvider === "codex-local" ? chatCodexOptionError(chatCodexOptions ?? {}, chatModels.models) : null)
      ?? localChatInputError(finalPrompt, references.map(asset => asset.id))
    : optimizingH3 ? "正在优化提示词，请等待结果后再生成。" : submitting
    ? "正在提交指令，任务启动后即可继续生成。"
    : agentZBusy
      ? "正在投递到 Agent 终端，请等待投递完成。"
      : agentDsBusy
        ? "正在投递到 DSH 队列，请等待投递完成。"
        : cloudAgentBusy
          ? "正在创建 Agent 会话，请稍候。"
          : cloudAgentMode
            ? !projectAgentContextReady
              ? "Bowerbird Agent 需要在项目画板中启动，请先打开一个项目。"
              : !cloudAvailable
                ? "当前版本未配置 Bowerbird Cloud，暂时无法使用 Agent。"
                : !cloudAuth?.logged_in
                  ? "请通过左侧账号入口登录 Bowerbird 账号后使用 Agent。"
                  : !cloudAgentEntitled
                    ? "当前账号暂未开放 Agent，仅已获授权的测试账号可用。"
                    : !cloudAgentHasCapacity
                      ? "Agent 并发任务已达上限，请等待已有任务完成或取消任务。"
                      : cloudBalance < cloudAgentRequiredBalance
                        ? "Bcoin 余额不足：Agent 需要预授权 30 Bcoin，请补充余额后重试。"
                        : !(rawPrompt || finalPrompt).trim() ? "请先输入创作要求。" : null
            : agentZMode || agentGMode || agentDsMode
              ? !(rawPrompt || finalPrompt).trim() ? "请先输入创作要求。" : null
              : agentBusy
                ? "Agent 正在整理意图，请等待处理完成。"
                : referenceError ?? targetUnavailableReason
                  ?? (!isLocalVideo && !canStartAnotherJob(cloudEntitlement, runningJobCount, activeGenProvider)
                    ? "已达当前档位的并行生成上限，请等待已有任务完成或取消任务。"
                    : !finalPrompt ? "请先输入创作要求或添加参考内容。" : null);
  const hasAnnotationDimension = graphSources.some((source) =>
    source.dimensions.some((title) => title === "标注" || title === "标记")
  );
  const annotationWarning =
    !isChat && !cloudAgentMode && !agentZMode && !agentGMode && !agentDsMode && hasAnnotationDimension && !supportsAnnotationCoordinates(activeGenProvider);

  // 把当前组稿发 provider 生成。生成期间编辑器仍可继续组下一轮稿（prompt 在此快照进 store）。
  // provider / visual profile 与 prompt、refs 一样在点击时冻结；异步 Agent
  // 整理或画板准备期间的 UI 切换只影响下一次发送。
  // 普通生成任务启动、会话卡片创建成功后退出创作模式，后台继续生成；
  // 校验不过或提交失败保留组稿。后续任务结算不影响用户重新开启的创作模式。
  async function send() {
    if (providerIssue) return;
    if (isChat) {
      if (sendDisabledReason || !onSendChat) return;
      const origin = useStore.getState();
      const originId = prepareProject ? origin.activeProjectId : projectId ?? origin.activeProjectId;
      const claim = acquireCreativeSubmission(originId);
      if (!claim) return;
      setSubmitting(true);
      flushDraft();
      const sentDraft = JSON.stringify({ ...draftRef.current, generation: generationRef.current });
      try {
        const targetProjectId = prepareProject ? await prepareProject() : projectId;
        const route = useStore.getState();
        if ((prepareProject && (!mounted.current || route.libraryHomeView !== origin.libraryHomeView))
          || !isWorkspaceOperationCurrent(originId, route.activeProjectId, route.projectRoutePending, origin.projectRouteRevision, route.projectRouteRevision)) return;
        await onSendChat({ sequenceGrant:sequence.grant, prompt: finalPrompt.trim(), references: [...references], provider: chatProvider,
          ...(chatCodexOptions !== undefined ? { codexOptions: { ...chatCodexOptions } } : {}) }, targetProjectId, sentDraft);
        sequence.accepted(sequence.grant);
        const current = useStore.getState();
        if (mounted.current && (!prepareProject || current.libraryHomeView === origin.libraryHomeView)
          && claim.isCurrent() && isWorkspaceOperationCurrent(originId, current.activeProjectId, current.projectRoutePending, origin.projectRouteRevision, current.projectRouteRevision)) exitCreationMode();
      } catch (error) { if (!(error instanceof ChatPaymentCancelled)) notifyError(error, "对话未能发送，请检查连接后重试。"); }
      finally { claim.release(); setSubmitting(false); }
      return;
    }
    if (isLocalVideo && sendDisabledReason) { notifyError(sendDisabledReason, "本地生成暂不可用"); return; }
    const originRoute = useStore.getState();
    const originProjectId = projectId ?? originRoute.activeProjectId;
    const galleryParent = !isVideo && !cloudAgentMode && !terminalAgent && joinPrevious ? previousJobId : null;
    const routeProjectId = prepareProject ? originRoute.activeProjectId : originProjectId;
    const originRouteRevision = originRoute.projectRouteRevision;
    const submissionClaim = acquireCreativeSubmission(originProjectId);
    if (!submissionClaim) {
      notify("上一条指令正在提交，请稍候再试", "info");
      return;
    }
    setSubmitting(true);
    try {
    const submissionAuthority = captureGenerationSubmissionAuthority({
      provider: isVideo ? activeGenProvider : originRoute.activeGenProvider,
      visualProfileId: originRoute.activeVisualProfileId,
    });
    const originContinuation = !prepareProject && originRoute.pendingCreativeContinuation?.projectId === originProjectId
      ? { ...originRoute.pendingCreativeContinuation }
      : null;
    const isCurrentWorkspace = () => {
      const state = useStore.getState();
      return isWorkspaceOperationCurrent(
        routeProjectId,
        state.activeProjectId,
        state.projectRoutePending,
        originRouteRevision,
        state.projectRouteRevision,
      );
    };
    const isCurrentSubmission = () => submissionClaim.isCurrent() && isCurrentWorkspace()
      && (!prepareProject || (mounted.current && useStore.getState().libraryHomeView === originRoute.libraryHomeView));
    let submissionProjectId = projectId;
    const prepareSubmissionProject = async () => {
      await beforeGenerate?.();
      if (prepareProject) submissionProjectId = await prepareProject();
    };
    if (!isCurrentSubmission()) return;
    if (referenceError) { notifyError(referenceError, "参考素材不适用"); return; }
    if (isLocalVideo) {
      const request = localVideoRequest();
      const computeTarget = selectedH3ComputeTarget();
      await prepareSubmissionProject();
      if (!isCurrentSubmission()) return;
      if (computeTarget === "colab") await requireColabReady();
      const environment = computeTarget === "local"
        ? await comfyEnvironment("detect", request.options.endpoint, undefined, undefined, localMode, "local") : undefined;
      if (!isCurrentSubmission()) return;
      const account = useStore.getState();
      if (account.cloudAuth?.user_id !== originRoute.cloudAuth?.user_id || !canUseComfyVideo(account.cloudAuth, account.cloudEntitlement)) throw new Error("账号或本地生成权限已变化，请重新检查。");
      if (environment) {
        if (!comfyEnvironmentReady(environment)) { setLocalEnvironment({ ready: false, checking: false, message: environment.message }); throw new Error(environment.message || "当前环境未设置好，点击配置。"); }
        request.options.endpoint = environment.endpoint;
      } else {
        request.options.computeTarget = "colab";
      }
      await onGenerateLocalVideo!(request, submissionProjectId);
      if (isCurrentSubmission()) exitCreationMode();
      return;
    }
    if (isVideo) {
      const error = videoInputError(videoOptions, references, ratio, activeGenProvider);
      if (error) { notifyError(error, "视频参数无效"); return; }
    }

    if (cloudAgentMode) {
      const body = (rawPrompt || finalPrompt).trim();
      if (!body || cloudAgentBusy || !cloudAgentReady) return;
      setCloudAgentBusy(true);
      try {
        await prepareSubmissionProject();
        if (!isCurrentSubmission()) return;
        const parentSelection = resolveContinuationParent(
          references,
          continuationCandidates,
          {
            sidecar: originContinuation,
            focusedNodeId: focusedContinuationNodeId,
            focusedThreadId: focusedContinuationThreadId,
          },
        );
        const parentAsset = parentSelection?.asset ?? null;
        const continuation = await resolveCreativeThread?.(
          parentAsset?.id ?? null,
          body,
          originRouteRevision,
          originContinuation?.requestId ?? null,
          parentSelection?.nodeId ?? null,
          submissionProjectId,
        ) ?? null;
        if (!isCurrentSubmission()) return;
        const currentAccount = useStore.getState();
        if (currentAccount.cloudAuth?.user_id !== originRoute.cloudAuth?.user_id ||
          !currentAccount.cloudAuth?.logged_in ||
          !currentAccount.cloudEntitlement?.is_test_account ||
          currentAccount.cloudEntitlement.user_id !== currentAccount.cloudAuth.user_id ||
          !canUseAgentRun(currentAccount.cloudEntitlement, UNIFIED_AGENT_SKILL)) {
          notify("账号或 Agent 权限已变化，请确认当前账号后重新发送", "info");
          return;
        }
        const threadId = continuation?.threadId ?? null;
        const run = await api.cloudAgentStart({
          intentPrompt: body,
          references: references.map((reference, index) => ({
            assetId: reference.id,
            nodeId: referenceNodeIds[index] ?? null,
            promptToken: agentPromptReferences.find((item) => item.assetId === reference.id)?.name ?? reference.name,
          })),
          ratio,
          projectId: submissionProjectId ?? originProjectId,
          threadId,
          parentNodeId: continuation?.parentNodeId ?? null,
          parentAssetId: parentAsset?.id ?? null,
          imageProvider: "cloud",
          visualProfileId: submissionAuthority.visualProfileId,
          skillId: UNIFIED_AGENT_SKILL,
          agentRuntime: DSH_AGENT_RUNTIME,
          htmlOptions: {
            viewportWidth: 900,
            viewportHeight: 700,
            deviceScaleFactor: 1,
            captureMode: "full_page_and_slices",
            sliceHeight: 900,
            overlap: 0,
            background: "opaque",
          },
        });
        const submittedLocation = agentTaskNavigation(run);
        if (submittedLocation) onGenerationSubmitted?.(submittedLocation.projectId, submittedLocation.threadId, submittedLocation.nodeId);
        if (continuation?.continuationRequestId) {
          ackPendingCreativeContinuation(continuation.continuationRequestId);
        }
        if (!isCurrentSubmission()) {
          updateCloudAgentRun(run);
          return;
        }
        updateCloudAgentRun(run);
        if (!onGenerationSubmitted) notifySuccess("Agent 会话已创建，将根据目标选择所需工具");
        exitCreationMode();
      } catch (error) {
        if (isCurrentSubmission()) notifyError(error, "启动 Bowerbird Agent 失败");
      } finally {
        setCloudAgentBusy(false);
      }
      return;
    }
    // Agent Z：不走生图链路（无 job/ratio/provider，不受引擎可用性与并行配额限制），
    // 把编辑器原文 + 参考图路径投递到 Claude Code TUI 终端。
    if (agentZMode) {
      const body = (rawPrompt || finalPrompt).trim();
      if (!body || agentZBusy) return;
      setAgentZBusy(true);
      try {
        const refPairs = references
          .map((r) => ({ path: r.store_path, name: r.name }))
          .filter((p): p is { path: string; name: string } => !!p.path);
        await api.agentZSend(
          body,
          refPairs.map((p) => p.path),
          refPairs.map((p) => p.name),
          "z",
          submissionAuthority.visualProfileId,
        );
        if (!isCurrentSubmission()) return;
        notifySuccess("已发送到 Agent Z 终端");
        exitCreationMode();
      } catch (error) {
        if (isCurrentSubmission()) notifyError(error, "发送到 Agent Z 失败");
      } finally {
        setAgentZBusy(false);
      }
      return;
    }
    // Agent G：同 Z 的投递机制，终端会话为 codex TUI（engine 参数区分，独立窗口）。
    if (agentGMode) {
      const body = (rawPrompt || finalPrompt).trim();
      if (!body || agentZBusy) return;
      setAgentZBusy(true);
      try {
        const refPairs = references
          .map((r) => ({ path: r.store_path, name: r.name }))
          .filter((p): p is { path: string; name: string } => !!p.path);
        await api.agentZSend(
          body,
          refPairs.map((p) => p.path),
          refPairs.map((p) => p.name),
          "g",
          submissionAuthority.visualProfileId,
        );
        if (!isCurrentSubmission()) return;
        notifySuccess("已发送到 Agent G 终端");
        exitCreationMode();
      } catch (error) {
        if (isCurrentSubmission()) notifyError(error, "发送到 Agent G 失败");
      } finally {
        setAgentZBusy(false);
      }
      return;
    }
    // Agent DS：DeepSeek harness 对话（不走生图链路）。invoke 只负责拉起 detached 子进程
    // 即返回；busy 保持到本轮 done/error 状态事件回来（工具轮里含即梦生图可长达数分钟）。
    if (agentDsMode) {
      const body = (rawPrompt || finalPrompt).trim();
      if (!body || agentDsBusy) return;
      setAgentDsBusy(true);
      try {
        const refPairs = references
          .map((reference) => ({
            path: reference.store_path,
            name: agentPromptReferences.find((item) => item.assetId === reference.id)?.name ?? reference.name,
          }))
          .filter((pair): pair is { path: string; name: string } => !!pair.path);
        const outcome = await api.agentDsChat(
          body,
          refPairs.map((pair) => pair.path),
          refPairs.map((pair) => pair.name),
          submissionAuthority.visualProfileId,
        );
        if (!isCurrentSubmission()) return;
        setAgentDsBusy(false);
        notifySuccess(
          outcome.autoDelivered
            ? `已送达 DSH 会话${outcome.sessionTitle ? `「${outcome.sessionTitle}」` : ""}`
            : `已投递到 DSH 队列（未自动送达：${outcome.notice ?? "未知原因"}）；可在 DSH 里说「看队列」`,
        );
        exitCreationMode();
      } catch (error) {
        if (isCurrentSubmission()) notifyError(error, "暂时无法启动本机助手，请检查服务是否已启动。");
        setAgentDsBusy(false);
      }
      return;
    }
    if (!targetReady || !finalPrompt) return;
    if (!canStartAnotherJob(cloudEntitlement, runningJobCount, activeGenProvider)) return;
    const computeTarget = !isVideo && submissionAuthority.provider === H3_IMAGE && selectedH3ComputeTarget() === "colab" ? "colab" : undefined;
    if (computeTarget === "colab") {
      await requireColabReady();
      if (!isCurrentSubmission()) return;
    }
    let prompt = finalPrompt;
    if (agentMode !== "off") {
      setAgentBusy(true);
      try {
        const result = await api.localAgentCompilePrompt({
          originalPrompt: rawPrompt || finalPrompt,
          // 方案 B 需要模板展开后的完整 prompt（= 直发版），Agent 在其上做审查修复。
          ...(agentMode === "b" ? { expandedPrompt: finalPrompt } : {}),
          references: agentPromptReferences,
          output: { kind: "图片", ...(ratio ? { ratio } : {}) },
        });
        if (!isCurrentSubmission()) return;
        prompt = result.prompt;
      } catch (error) {
        if (isCurrentSubmission()) notifyError(error, "Agent 意图分析失败");
        return;
      } finally {
        setAgentBusy(false);
      }
    }
    try {
      await prepareSubmissionProject();
    } catch (error) {
      if (isCurrentSubmission()) notifyError(error, "无法准备项目画板");
      return;
    }
    if (!isCurrentSubmission()) return;
    let parentSelection: CreativeParentSelection<Asset> | null;
    let continuation: CreativeThreadResolution | null;
    try {
      parentSelection = resolveContinuationParent(
        references,
        continuationCandidates,
        {
          sidecar: originContinuation,
          focusedNodeId: focusedContinuationNodeId,
          focusedThreadId: focusedContinuationThreadId,
          referenceNodeIds,
        },
      );
      const parentAsset = parentSelection?.asset ?? null;
      continuation = await resolveCreativeThread?.(
        parentAsset?.id ?? null,
        rawPrompt || prompt,
        originRouteRevision,
        originContinuation?.requestId ?? null,
        parentSelection?.nodeId ?? null,
        submissionProjectId,
      ) ?? null;
    } catch (error) {
      if (isCurrentSubmission()) notifyError(error, "无法确定要继续的画板结果");
      return;
    }
    if (!isCurrentSubmission()) return;
    const parentAsset = parentSelection?.asset ?? null;
    const threadId = continuation?.threadId ?? null;
    const startedGeneration = await startGeneration(
      prompt,
      references,
      ratio,
      submissionAuthority.provider,
      rawPrompt,
      undefined,
      undefined,
      dimensionSources,
      submissionAuthority.visualProfileId,
      submissionProjectId && threadId ? {
        projectId: submissionProjectId,
        threadId,
        parentNodeId: continuation?.parentNodeId ?? null,
        parentAssetPath: parentAsset?.store_path ?? null,
        referenceNodeIds,
        relation: parentAsset ? "continued" : null,
      } : undefined,
      true,
      isVideo ? { media: "video", videoOptions: { ...videoOptions }, videoChannel: generation.videoChannel }
        : { media: "image", ...(computeTarget ? { computeTarget } : {}), ...(countSupported && genCount > 1 ? { count: genCount } : {}), ...(countSupported && transparentLayer ? { transparent: true } : {}) },
    );
    if (!startedGeneration.accepted) {
      if (isCurrentSubmission()) notifyError(startedGeneration.error, "生成任务启动失败，请重试");
      return;
    }
    const submittedJob = useStore.getState().genJobs[startedGeneration.jobId];
    if (galleryParent && submittedJob?.projectId === originProjectId) {
      try {
        const edit = await api.mergeGenerationGalleries({ jobIds: [galleryParent, startedGeneration.jobId], projectId: originProjectId });
        reportGalleryMerge(edit, originProjectId);
      } catch (error) { notifyError(error, "生成已提交，但未能合组；结果会独立保留"); }
    }
    const submittedLocation = submittedJob ? generationTaskNavigation(submittedJob) : null;
    if (submittedLocation) onGenerationSubmitted?.(submittedLocation.projectId, submittedLocation.threadId, submittedLocation.nodeId);
    if (continuation?.continuationRequestId) {
      ackPendingCreativeContinuation(continuation.continuationRequestId);
    }
    if (isCurrentSubmission()) exitCreationMode();
    } catch (error) {
      if (submissionClaim.isCurrent()) notifyError(error, "无法提交生成任务");
    } finally {
      submissionClaim.release();
      setSubmitting(false);
    }
  }

  // 登记=把当前编辑框内容（finalPrompt）存为用途，只需用户给个名字。
  async function savePreset() {
    const name = newName.trim();
    const body = finalPrompt.trim();
    if (!name || !body) return;
    try {
      const id = await api.createPreset(name, body);
      await reloadPresets();
      setActivePreset(id);
      setCreatingPreset(false);
      setNewName("");
      notifySuccess("用途已保存");
    } catch (e) {
      console.error("createPreset failed", e);
      notifyError(e, "保存用途失败");
    }
  }

  function startEditPreset() {
    if (!activePreset) return;
    setEditingPresetId(activePreset.id);
    setEditName(activePreset.name);
    setEditBody(activePreset.body);
    setConfirmDeleteId(null);
  }

  async function saveEditPreset() {
    if (!editingPresetId) return;
    const name = editName.trim();
    const body = editBody.trim();
    if (!name || !body) return;
    try {
      await api.updatePreset(editingPresetId, name, body);
      setEditingPresetId(null);
      notifySuccess("用途已更新");
    } catch (e) {
      console.error("updatePreset failed", e);
      notifyError(e, "更新用途失败");
    }
  }

  async function deletePresetById(id: string) {
    try {
      await api.deletePreset(id);
      if (activePreset?.id === id) setActivePreset(null);
      notifySuccess("用途已删除");
    } catch (e) {
      console.error("deletePreset failed", e);
      notifyError(e, "删除用途失败");
    }
  }

  const terminalAgent = agentZMode || agentGMode || agentDsMode;
  const agentSelected = cloudAgentMode || agentMode !== "off" || terminalAgent;
  const showAgent = !isChat && (agentSelected || (agentModeOn && cloudAgentEntitled)
    || (agentAvailable && (agentAOn || agentBOn)) || (agentZAvailable && agentZOn)
    || (agentZAvailable && codexHealth?.ok && agentGOn) || (agentDsAvailable && agentDsOn));
  const agentLabel = cloudAgentMode ? "Agent" : agentZMode ? "Agent Z" : agentGMode ? "Agent G"
    : agentDsMode ? "Agent DS" : agentMode === "a" ? "Agent A" : agentMode === "b" ? "Agent B" : "Agent";

  return (
    // 外层横向定位条（pointer-events-none 不挡瀑布流点击），section 内 pointer-events-auto。
    // z-20：盖过瀑布流与生成会话面板（z-10，发送后面板弹出、板仍可继续组稿），
    // 让位右键菜单(60)/维度环(65)/tour(70)。
    <div className={`composer-host-glass pointer-events-none absolute inset-x-0 bottom-0 z-20 flex justify-center ${embedded ? "canvas-composer-host" : ""}`}>
      {textWorkspace.workspace}
      <section
        ref={dockRef}
        onPointerDown={(e) => {
          if (e.target instanceof Element && !e.target.closest(".composer-profile")) setProfileOpen(false);
          if (!(e.target instanceof Element && e.target.closest(".creation-exit-tab, .composer-expand, .library-composer-target"))) {
            setCollapsed(false);
          }
        }}
        onClick={(e) => {
          if (e.target === e.currentTarget) focus();
        }}
        onFocusCapture={event => {
          if (!(event.target instanceof Element && event.target.closest(".composer-expand, .library-composer-target"))) setCollapsed(false);
        }}
        onBlurCapture={(e) => {
          const modelMenu = e.relatedTarget instanceof Element ? e.relatedTarget.closest(".model-select-menu, .composer-local-frames, .comfy-environment-panel, .tactical-select-menu, .ratio-select-menu, .image-options-menu") : null;
          const ownModelMenu = modelMenu && e.currentTarget.querySelector(`[aria-controls="${modelMenu.id}"]`);
          if (!e.currentTarget.contains(e.relatedTarget as Node | null) && !ownModelMenu) {
            setCollapsed(true);
            setAgentMenuOpen(false);
            setProfileOpen(false);
          }
        }}
        aria-label="创作板"
        data-video-references={isVideo || isChat ? "true" : undefined}
        className={`creation-dock composer-glass pointer-events-auto relative ${canAnimateExpansion ? "can-animate-expansion" : ""} ${creating ? "is-creating" : ""} ${embedded ? "is-canvas-composer" : ""} ${
          isCollapsed ? "is-collapsed" : ""
        }`}
      >
        <ComposerProjection collapsed={isCollapsed} />
        <div className="composer-heading">
          {header}
          {header && isCollapsed && <button type="button" className="composer-expand" aria-label="展开创作描述" title="展开创作描述" onClick={focus}><ArrowUp size={15} aria-hidden="true" /></button>}
          <div className="composer-mode-picker" role="group" aria-label="创作方式">
            <button type="button" aria-pressed={!isChat && !isVideo && !agentSelected} onClick={() => selectMedia("image")}><Image size={15} aria-hidden="true" />图片</button>
            <button type="button" aria-pressed={!isChat && isVideo && !agentSelected} onClick={() => selectMedia("video")}><Video size={15} aria-hidden="true" />视频</button>
            {onSendChat && <button type="button" className="composer-agent-tab" aria-pressed={isChat} onClick={() => onComposerModeChange?.("chat")}><AgentCardIcon size={15} aria-hidden="true" />Agent</button>}
            {showAgent && <button ref={agentTriggerRef} type="button" aria-pressed={agentSelected}
              aria-label="选择 Agent 模式" aria-haspopup="dialog" aria-expanded={agentMenuOpen}
              onClick={() => setAgentMenuOpen(open => !open)}><Sparkles size={15} aria-hidden="true" />{agentLabel}<ChevronDown size={12} aria-hidden="true" /></button>}
            {agentMenuOpen && <div ref={agentMenuRef} className="composer-agent-menu app-popover" role="dialog" aria-label="Agent 模式"
              onClick={event => {
                const button = (event.target as HTMLElement).closest("button");
                if (!button || button.disabled) return;
                setGeneration(current => ({ ...current, media: "image" }));
                setAgentMenuOpen(false);
                agentTriggerRef.current?.focus();
              }}>
              <div className="app-popover-title">选择 Agent</div>
          {agentModeOn && (cloudAgentEntitled || cloudAgentMode) && (
          <div className="flex items-center gap-1">
          <button
            type="button"
            role="switch"
            aria-checked={cloudAgentMode}
            disabled={cloudAgentBusy || (!cloudAgentMode && !cloudAgentReady)}
            onClick={() => {
              setCloudAgentMode((enabled) => !enabled);
              setAgentMode("off");
              setAgentZMode(false);
              setAgentGMode(false);
              setAgentDsMode(false);
            }}
            title={!projectAgentContextReady
              ? "Bowerbird Agent 需要在项目画板中启动，才能固定线程与结果归属"
              : !cloudAuth?.logged_in
                ? "请先登录 Bowerbird 账号"
                : !cloudAgentEntitled
                  ? "当前账号暂未开放 Agent，仅已获授权的测试账号可用"
                  : !cloudAgentHasCapacity
                    ? "当前 Agent 并发任务已达上限，请等待已有任务完成"
                    : cloudBalance < cloudAgentRequiredBalance
                      ? "Bcoin 余额不足：Agent 需要预授权 30 Bcoin，结束后按实际模型与工具调用结算"
                      : "根据目标选择生图、排版和检查工具；获得授权后执行"}
            className={`generation-mode-button flex h-7 items-center rounded-[3px] px-2.5 text-xs font-medium disabled:opacity-40 ${
              cloudAgentMode ? "" : "is-off"
            }`}
          >
            <span className="generation-button-content gap-1.5">
              <span className={`h-2 w-2 rounded-full ${cloudAgentMode ? "bg-lime" : "bg-muted/50"}`} />
              Agent
            </span>
          </button>
          </div>
          )}
          {agentAvailable && (agentAOn || agentBOn) && (
            <>
              {agentAOn && (
              <button
                type="button"
                role="switch"
                aria-checked={agentMode === "a"}
                disabled={agentBusy}
                onClick={() => { setAgentMode((mode) => (mode === "a" ? "off" : "a")); setCloudAgentMode(false); setAgentZMode(false); setAgentGMode(false); setAgentDsMode(false); }}
                title="方案A（子句挑选）：Agent 按你的意图从参考图维度原文中挑选子句，确定性拼合后再发送"
                className={`generation-mode-button flex h-7 items-center rounded-[3px] px-2.5 text-xs font-medium disabled:opacity-40 ${
                  agentMode === "a" ? "" : "is-off"
                }`}
              >
                <span className="generation-button-content gap-1.5">
                  <span className={`h-2 w-2 rounded-full ${agentMode === "a" ? "bg-lime" : "bg-muted/50"}`} />
                  Agent A
                </span>
              </button>
              )}
              {agentBOn && (
              <button
                type="button"
                role="switch"
                aria-checked={agentMode === "b"}
                disabled={agentBusy}
                onClick={() => { setAgentMode((mode) => (mode === "b" ? "off" : "b")); setCloudAgentMode(false); setAgentZMode(false); setAgentGMode(false); setAgentDsMode(false); }}
                title="方案B（skill 审查）：Agent 按官方 skill 审查并修复展开后的完整 prompt，再发送"
                className={`generation-mode-button flex h-7 items-center rounded-[3px] px-2.5 text-xs font-medium disabled:opacity-40 ${
                  agentMode === "b" ? "" : "is-off"
                }`}
              >
                <span className="generation-button-content gap-1.5">
                  <span className={`h-2 w-2 rounded-full ${agentMode === "b" ? "bg-lime" : "bg-muted/50"}`} />
                  Agent B
                </span>
              </button>
              )}
            </>
          )}
          {agentZAvailable && agentZOn && (
            <button
              type="button"
              role="switch"
              aria-checked={agentZMode}
              disabled={agentZBusy}
              onClick={() => {
                setAgentZMode((on) => !on);
                setCloudAgentMode(false);
                setAgentMode("off");
                setAgentGMode(false);
                setAgentDsMode(false);
              }}
              title="Agent Z（dev）：把编辑器内容 + 参考图发到 Claude Code 终端（TUI）对话；涉及生图由 Claude Code 理解后自行调用 dreamina CLI，不占 Bowerbird 生成会话"
              className={`generation-mode-button flex h-7 items-center rounded-[3px] px-2.5 text-xs font-medium disabled:opacity-40 ${
                agentZMode ? "" : "is-off"
              }`}
            >
              <span className="generation-button-content gap-1.5">
                <span className={`h-2 w-2 rounded-full ${agentZMode ? "bg-lime" : "bg-muted/50"}`} />
                Agent Z
              </span>
            </button>
          )}
          {agentZAvailable && codexHealth?.ok && agentGOn && (
            <button
              type="button"
              role="switch"
              aria-checked={agentGMode}
              disabled={agentZBusy}
              onClick={() => {
                setAgentGMode((on) => !on);
                setCloudAgentMode(false);
                setAgentMode("off");
                setAgentZMode(false);
                setAgentDsMode(false);
              }}
              title="Agent G（dev）：把编辑器内容 + 参考图发到 codex 终端（TUI）对话；涉及生图/反推由 codex 调用 Bowerbird 的 MCP 工具（即梦/反推链路），不占 Bowerbird 生成会话"
              className={`generation-mode-button flex h-7 items-center rounded-[3px] px-2.5 text-xs font-medium disabled:opacity-40 ${
                agentGMode ? "" : "is-off"
              }`}
            >
              <span className="generation-button-content gap-1.5">
                <span className={`h-2 w-2 rounded-full ${agentGMode ? "bg-lime" : "bg-muted/50"}`} />
                Agent G
              </span>
            </button>
          )}
          {agentDsAvailable && agentDsOn && (
            <button
              type="button"
              role="switch"
              aria-checked={agentDsMode}
              disabled={agentDsBusy}
              onClick={() => {
                setAgentDsMode((on) => !on);
                setCloudAgentMode(false);
                setAgentMode("off");
                setAgentZMode(false);
                setAgentGMode(false);
              }}
              title="Agent DS（dev）：把编辑器内容 + 参考图投递到本机 DSH 队列（.agent-z/ds-inbox/pending/），由你自己开着的 DSH 会话接住（参考图给绝对路径与素材名，能否直接看图取决于该会话模型）；不占生成会话、不经 DeepSeek key"
              className={`generation-mode-button flex h-7 items-center rounded-[3px] px-2.5 text-xs font-medium disabled:opacity-40 ${
                agentDsMode ? "" : "is-off"
              }`}
            >
              <span className="generation-button-content gap-1.5">
                <span className={`h-2 w-2 rounded-full ${agentDsMode ? "bg-lime" : "bg-muted/50"}`} />
                Agent DS
              </span>
            </button>
          )}

            </div>}
          </div>
        </div>
        {!isChat && !isCollapsed && <div className="composer-profile" onKeyDown={event => {
            if (event.key === "Escape" && profileOpen) {
              event.stopPropagation();
              setProfileOpen(false);
              profileTriggerRef.current?.focus();
            }
          }}>
            <button ref={profileTriggerRef} type="button" className="composer-profile-trigger" aria-label="品牌规范" title="品牌规范"
              aria-haspopup="dialog" aria-expanded={profileOpen} aria-controls={profilePanelId} onClick={() => setProfileOpen(open => !open)}><Palette size={16} aria-hidden="true" /></button>
            {profileOpen && <div id={profilePanelId} className="composer-profile-panel app-popover" role="dialog" aria-label="品牌规范设置"><VisualProfileSelect value={activeVisualProfileId} onChange={setActiveVisualProfile} /></div>}
          </div>}
          <button type="button" className="composer-collapse creation-exit-tab" data-tour="board-exit"
            title="退出创作模式，收起并保留草稿" aria-label="退出创作模式" onClick={exitCreationMode}><X size={14} aria-hidden="true" /></button>
        {/* 用途（preset）：发送时作为基底注入；登记=把当前编辑框内容存为用途（只需用途名）。
            功能未完成，PRESET_FEATURE_ENABLED 关闭整块 UI（store 注入逻辑随之不可达）。 */}
        {PRESET_FEATURE_ENABLED && (
        <>
        <div className="mb-2 flex flex-wrap items-center gap-1.5 text-xs">
          <span className="shrink-0 text-muted">用途</span>
          <TacticalSelect
            value={activePresetId ?? ""}
            onValueChange={value => setActivePreset(value || null)}
            className="min-w-0 flex-1 rounded bg-panel2 px-1.5 py-1 text-ink outline-none ring-1 ring-edge focus:ring-accent"
          >
            <option value="">默认</option>
            {presets.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </TacticalSelect>
          {creatingPreset ? (
            <>
              <input
                autoFocus
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void savePreset();
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setCreatingPreset(false);
                  }
                }}
                placeholder="用途名"
                className="w-24 rounded bg-panel2 px-1.5 py-1 text-ink outline-none ring-1 ring-edge focus:ring-accent"
              />
              <button
                onClick={savePreset}
                disabled={!newName.trim() || !finalPrompt.trim()}
                className="shrink-0 rounded bg-accent px-2 py-1 font-semibold text-black disabled:opacity-50"
                title="把当前编辑框内容存为该用途"
              >
                ✓
              </button>
              <button
                type="button"
                aria-label="取消新建用途"
                onClick={() => {
                  setCreatingPreset(false);
                  setNewName("");
                }}
                className="shrink-0 rounded bg-panel2 px-2 py-1 text-ink hover:bg-edge"
              >
                <span aria-hidden="true">✕</span>
              </button>
            </>
          ) : (
            <button
              onClick={() => setCreatingPreset(true)}
              disabled={!finalPrompt.trim()}
              className="shrink-0 rounded bg-panel2 px-2 py-1 text-ink hover:bg-edge disabled:opacity-50"
              title={finalPrompt.trim() ? "把当前编辑框内容登记为一个用途" : "编辑框为空，无内容可登记"}
            >
              登记
            </button>
          )}
        </div>
        {activePreset && editingPresetId === activePreset.id ? (
          <div className="mb-2 space-y-1.5 rounded bg-panel2 p-2">
            <input
              autoFocus
              value={editName}
              onChange={(e) => setEditName(e.target.value)}
              placeholder="用途名"
              className="w-full rounded bg-panel px-1.5 py-1 text-xs text-ink outline-none ring-1 ring-edge focus:ring-accent"
            />
            <textarea
              value={editBody}
              onChange={(e) => setEditBody(e.target.value)}
              rows={4}
              placeholder="用途内容（发送时作为基底注入）"
              className="max-h-40 w-full resize-y overflow-y-auto rounded bg-panel px-1.5 py-1 text-[11px] leading-5 text-ink outline-none ring-1 ring-edge focus:ring-accent"
            />
            <div className="flex gap-1.5">
              <button
                onClick={saveEditPreset}
                disabled={!editName.trim() || !editBody.trim()}
                className="shrink-0 rounded bg-accent px-2 py-1 text-xs font-semibold text-black disabled:opacity-50"
              >
                保存
              </button>
              <button
                onClick={() => setEditingPresetId(null)}
                className="shrink-0 rounded bg-panel px-2 py-1 text-xs text-ink hover:bg-edge"
              >
                取消
              </button>
            </div>
          </div>
        ) : activePreset ? (
          <div className="mb-2 space-y-1">
            <div className="flex items-start gap-2">
              <div
                className="line-clamp-2 flex-1 text-[10px] leading-4 text-muted"
                title={activePreset.body}
              >
                基底：{activePreset.body}
              </div>
              <button
                onClick={startEditPreset}
                className="shrink-0 text-[10px] text-accent hover:underline"
                title="编辑该用途的名字与内容"
              >
                编辑
              </button>
              {confirmDeleteId === activePreset.id ? (
                <>
                  <button
                    onClick={() => {
                      void deletePresetById(activePreset.id);
                      setConfirmDeleteId(null);
                    }}
                    className="shrink-0 text-[10px] text-red-400 hover:underline"
                  >
                    确认删除
                  </button>
                  <button
                    onClick={() => setConfirmDeleteId(null)}
                    className="shrink-0 text-[10px] text-muted hover:underline"
                  >
                    取消
                  </button>
                </>
              ) : (
                <button
                  onClick={() => setConfirmDeleteId(activePreset.id)}
                  className="shrink-0 text-[10px] text-muted hover:text-red-400 hover:underline"
                  title="删除该用途"
                >
                  删除
                </button>
              )}
            </div>
          </div>
        ) : null}
        </>
        )}
        {/* 编辑框：随主题切换的独立输入区；超高后内部滚动（不触发主区滚动收起）。
            获得焦点（contenteditable 冒泡）= 激活创作模式（等同旧「创作板」按钮）。 */}
        <div className="composer-writing">
        <div className="composer-description-heading">
          <span id={editorLabelId}>{isChat ? "聊聊你的创作想法" : "创作描述"}</span>
          <div className="composer-description-actions">
            <button type="button" className="composer-text-expand" aria-label="放大编辑文本" title="放大编辑文本" onMouseDown={event => event.preventDefault()} onClick={textWorkspace.openEditor}><Maximize2 size={16}/></button>
            {isChat && onOpenChatHistory && <button type="button" className="composer-chat-history" aria-label="打开对话记录" aria-expanded={chatHistoryOpen} aria-controls="project-chat-history"
              onClick={() => { flushDraft(); onOpenChatHistory(); }}><History size={13} aria-hidden="true" />对话记录</button>}
            {isCollapsed && <button type="button" className="composer-expand" aria-label="展开创作描述" title="展开创作描述" onClick={focus}><ArrowUp size={15} aria-hidden="true" /></button>}
          </div>
        </div>
        <div className={`composer-input-area${isLocalVideo && onOptimizeLocalVideo && !isCollapsed ? " has-h3-action" : ""}`}>
        <OverlayScrollArea className="composer-editor-scroll" scrollRef={editorScrollRef} label="创作描述滚动条">
        <div
          ref={hostRef}
          onClick={(event) => {
            // 正文点击完全交给 ProseMirror 原生定位：冒泡后再 focus() 会把编辑器
            // 旧选区写回 DOM、覆盖点击落点（光标跳到别行，同官网 2026-08-02 踩坑）。
            // 只有点到内容区外的宿主空白（内边距）才手动聚焦。
            if (!(event.target instanceof Element && event.target.closest(".ProseMirror"))) focus();
          }}
          onFocus={() => { setBoardActive(true); beginOnboardingOperation("activate-composer", useStore.getState().activeProjectId)(); }}
          onKeyDownCapture={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229
              && (event.ctrlKey || event.metaKey)) {
              event.preventDefault();
              void send();
            }
          }}
          data-onboarding-composer
          data-tour="creation-editor"
          className="creation-editor composer-description cursor-text text-ink"
        />
        </OverlayScrollArea>
        {isLocalVideo && onOptimizeLocalVideo && !isCollapsed && <H3OptimizeButton disabled={submitting || !localPrompt.trim() || !!localOptimizationError} busy={optimizingH3} onClick={() => void optimizeH3Prompt()} />}
        </div>
        {!isCollapsed && (isChat || providerIssue || imageReferenceError) && <div className="composer-feedback">
          {isChat && <p className="composer-chat-key-hint">Enter 换行 · Ctrl / ⌘ + Enter 发送</p>}
          {isChat && chatProvider !== "codex-local" && references.length > 0 && <p className="composer-chat-key-hint">所选素材可用于建卡。图片内容分析可选择本机 Codex。</p>}
          <ProviderIssueNotice issue={providerIssue} />
          {imageReferenceError && <p role="alert" className="text-xs text-red-400">{imageReferenceError}</p>}
        </div>}
        </div>
        {/* 编辑框内 image/keyword chip 的交互浮层（hover 放大图/维度正文 + 点击定位瀑布流） */}
        <BoardChipPreview hostRef={hostRef} />
        {/* 素材、模型参数、帮助与发送保持同一条底栏。 */}
        <div className={`generation-toolbar composer-toolbar${isVideo ? " is-video" : ""}`}>
          {!isChat && !isVideo && !cloudAgentMode && !terminalAgent && <JoinPreviousGeneration key={galleryProjectId}
            projectId={galleryProjectId} jobId={previousJobId} checked={joinPrevious} submitting={submitting}
            onChange={setJoinPrevious} onInspect={() => setGalleryInspection(value => value + 1)} />}
          {!isChat && (isVideo || cloudAgentMode || terminalAgent) && <div className="group relative flex shrink-0 items-center composer-help">
            <button
              type="button"
              className="flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-white/10 hover:text-ink"
              aria-label="使用说明"
            >
              <Info size={13} />
            </button>
            <div className="pointer-events-none absolute bottom-full left-0 z-10 mb-1.5 hidden w-60 rounded-lg bg-panel2 p-2 text-[11px] leading-4 text-muted ring-1 ring-edge group-hover:block group-focus-within:block">
              像跟 AI 输入 prompt 一样书写；<span className="text-accent">点击素材库图片</span>，将参考图插入当前光标处。也可输入 <span className="text-accent">@图名</span> 插入参考图（空格/标点后自动识别）。<span className="text-accent">长按任意图片</span>四周会出现<span className="text-accent">维度环</span>，点环上扇区即可把该维度加入创作板（创作板未打开会自动打开）；无维度数据的图会提示先右键反推。
              {isLocalVideo ? <p className="mt-2 text-[11px] leading-4 text-muted">{r2v ? "可组合添加参考图片、视频和录音。" : "可在编辑框中加入一段录音。"}{comfyAudioHint(localMode)}生成进度与结果在画板显示。</p> : isVideo && <p className="mt-2 text-[11px] leading-4 text-muted">{videoOptions.kind === "frames2video" ? "按编辑框中的参考顺序：第 1 张为首帧，第 2 张为尾帧。" : videoOptions.kind === "multimodal2video" ? `支持图片与视频参考；参考视频每段及总时长均须为 2–${videoOptions.model_version === "seedance2.5" ? 30 : 15} 秒。` : ""}{generation.videoChannel === "cloud" ? "使用 Bowerbird Bcoin，按提交时锁定的任务报价结算。" : "使用即梦积分，模型权限以官方账号为准。"}提交后停止等待，远端任务仍可能完成并计费。</p>}
              {cloudAgentMode && (
                <p className="mt-2 text-[10px] leading-4 text-muted">
                  隐私说明：本次文字和所选参考图会加密上传至 Bowerbird Cloud，仅用于规划与执行。输入和过程内容通常最长保留 24 小时，最终结果最长保留 7 天；取消会停止后续调用，已上传副本仍按上述期限清理。接受后的图片保存到本地素材库，其余素材和本地数据库不会上传。
                </p>
              )}
            </div>
          </div>}
          <div className="composer-parameters">
          {isChat ? <><ChatSequenceGrantControl state={sequence} disabled={submitting} /><ChatProviderSelect value={chatProvider} onChange={onChatProviderChange} access={chatAccess} disabled={submitting} />
            <CodexModelSelect allowServiceDefault provider={chatProvider} value={chatCodexOptions ?? {}} onChange={options => onChatCodexOptionsChange?.(options)} catalog={chatModels} disabled={submitting} /></> : <>
          {isVideo && <VideoControls composer channel={generation.videoChannel} options={videoOptions} onChange={(options, videoChannel = generation.videoChannel) => setGeneration({ ...generation, localVideo: undefined, media: "video", videoChannel, videoOptions: options, ratio })} ratio={ratio} onRatioChange={selectRatio}
            local={onGenerateLocalVideo ? { options: generation.localVideo, onSelect: () => { setLocalEnvironment({ ready: false, checking: true, message: "正在检测环境…" }); setGeneration({ ...generation, localVideo: { ...DEFAULT_COMFY_VIDEO } }); }, onChange: localVideo => setGeneration({ ...generation, localVideo }) } : undefined} />}
          {isLocalVideo && !isCollapsed && (localMode !== "text" || references.length > 0) && <LocalVideoFrames mode={localMode}
            frames={localFrames.slice(0, localFrameCount)} videos={localVideos} audio={localAudio}
            ignored={references.length - localAudio.length - localVideos.length - Math.min(localFrameCount, localFrames.length)} />}
          {isLocalVideo && localAllowed && <ComfyEnvironmentControl key={cloudAuth?.user_id} composer node={{ comfyVideo: generation.localVideo }} disabled={submitting} onChange={patch => { if (patch.comfyVideo) setGeneration(current => ({ ...current, localVideo: patch.comfyVideo })); }} onStatusChange={setLocalEnvironment} />}
          {/* Cloud Agent 仍接受显式比例；仅终端型 Agent 不走 Bowerbird 生图参数。
              flex：比例 / 生成选项两个选择器水平并排（外层缺 flex 时 block 根会竖着叠成
              两行，按钮挤在同一列）。 */}
          {!terminalAgent && !isVideo && <div className="composer-image-options flex shrink-0 items-center gap-2">
            {!isVideo && <RatioSelect value={ratio} onChange={selectRatio} />}
            {countSupported && (
              <ImageGenOptions
                alwaysShowCount
                count={genCount}
                onCountChange={selectGenCount}
                transparent={transparentLayer}
                onTransparentChange={selectTransparentLayer}
              />
            )}
          </div>}
          {isVideo || terminalAgent ? null : cloudAgentMode ? (
            <ProviderQuota source="bowerbird" badge />
          ) : (
          <div>
            <ProviderSelect hasReferences={references.length > 0}
              value={activeGenProvider}
              onChange={setActiveGenProvider}
              codexHealth={codexHealth}
              dreaminaHealth={dreaminaHealth}
              cloudAuth={cloudAuth}
              cloudEntitlement={cloudEntitlement}
              defaultProvider={defaultProvider}
              onSetDefaultProvider={setDefaultProvider}
            />
          </div>
          )}
          </>}
          </div>
          {annotationWarning && (
            <span className="composer-annotation-warning flex shrink-0 items-center text-red-400" title="该模型不支持标注参数，标注图可以被发送，但控制效果可能不及预期。">
              <Info size={14} aria-label="该模型不支持标注参数，标注图可以被发送，但控制效果可能不及预期。" />
            </span>
          )}
          <div
            className="group relative ml-auto composer-send"
            tabIndex={sendDisabledReason ? 0 : undefined}
            aria-label={sendDisabledReason ? (isChat ? "对话暂不可用" : "生成暂不可用") : undefined}
            aria-describedby={sendDisabledReason ? sendTooltipId : undefined}
          >
            <button
              onClick={() => void send()}
              disabled={sendDisabledReason !== null}
              aria-describedby={sendDisabledReason ? sendTooltipId : undefined}
              title={sendDisabledReason ? undefined : isChat ? `发送到${CHAT_PROVIDER_LABELS[chatProvider]}` : cloudAgentMode
                ? "创建 Bowerbird Agent 会话：明确目标并获得授权后执行"
                : agentZMode
                  ? "发送到 Agent Z 终端（Claude Code TUI）"
                  : agentGMode
                    ? "发送到 Agent G 终端（Codex TUI）"
                    : agentDsMode
                      ? "投递到 DSH 队列（本机 harness 会话接住）"
                      : agentMode !== "off"
                        ? `先由 Agent（${agentMode === "a" ? "方案A" : "方案B"}）整理意图，再发 ${targetProviderLabel} 生成${isVideo ? "视频" : "图像"}`
                        : `把当前 prompt + 参考图发 ${targetProviderLabel} 生成${isVideo ? "视频" : "图像"}`}
              className={`generation-send-button ${sendDisabledReason ? "pointer-events-none" : ""}`}
            >
              <span className="generation-button-content gap-1.5">
                {isChat ? (submitting ? "正在发送…" : "发送") : submitting && !cloudAgentBusy && !agentZBusy && !agentDsBusy && !agentBusy
                  ? "正在提交…"
                  : cloudAgentBusy
                  ? "正在创建 Agent 会话…"
                  : cloudAgentMode
                    ? "交给 Agent"
                    : agentZBusy
                  ? "正在投递到 Agent…"
                  : agentZMode
                    ? "发送到 Agent Z"
                    : agentGMode
                      ? "发送到 Agent G"
                      : agentDsBusy
                        ? "正在投递…"
                        : agentDsMode
                          ? "投递到 DSH"
                          : agentBusy
                            ? "Agent 正在整理意图…"
                            : isVideo ? "生成视频" : "生成图像"}
                <ArrowUp size={15} aria-hidden="true" />
              </span>
            </button>
            {sendDisabledReason && (
              <div id={sendTooltipId} role="tooltip" className="pointer-events-none absolute bottom-full right-0 z-40 mb-2 hidden w-72 max-w-[calc(100vw-2rem)] whitespace-normal rounded-lg bg-panel2 p-2.5 text-xs leading-5 text-ink shadow-lg ring-1 ring-edge group-hover:block group-focus-within:block">
                {sendDisabledReason}
              </div>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
