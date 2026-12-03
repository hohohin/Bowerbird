import { projectCanvasCallbacks } from "./lib/projectCanvasCallbacks";
// Shared library layout must load before component and theme overrides.
import "./components/LocalFileWorkspace.css";
import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { useLocalFileMode } from "./lib/localFileMode";
import { PreservedWorkspace } from "./components/PreservedWorkspace";
import { OPEN_LOCAL_FILES } from "./lib/externalFiles";
import { Toolbar } from "./components/Toolbar";
import { WindowTitlebar } from "./components/WindowTitlebar";
import { Sidebar } from "./components/Sidebar";
import { HomeWorkspace } from "./components/HomeWorkspace";
import { CreationModeIndicator } from "./components/CreationModeIndicator";
import { CanvasWorkspace } from "./components/CanvasWorkspace";
import { AssetDetail } from "./components/AssetDetail";
import { AssetContextMenu } from "./components/AssetContextMenu";
import { ProjectContextMenu } from "./components/ProjectContextMenu";
import { VisualProfileDialog } from "./components/VisualProfileDialog";
import { MediaToolsSetupDialog } from "./components/MediaToolsSetupDialog";
import { ImageAnnotator } from "./components/ImageAnnotator";
import { DraftEditor } from "./components/DraftEditor";
import { LayerEditor } from "./components/LayerEditor";
import { CaptionRing } from "./components/creation/CaptionRing";
import { DescribeProviderPicker } from "./components/DescribeProviderPicker";
import { BatchBar } from "./components/BatchBar";
import { CollectionAddMode } from "./components/CollectionAddMode";
import { AGENT_DS_DONE_EVENT } from "./components/CreationBoard";
import { APPEND_TEXT_EVENT } from "./components/creation/useCreationEditor";
import { GenerationPanel } from "./components/GenerationPanel";
import { CloudAgentSession } from "./components/CloudAgentPanel";
import { LibraryGenerationCoordinator } from "./components/LibraryGenerationCoordinator";
import { WorkflowScheduleCoordinator } from "./components/WorkflowScheduleCoordinator";
import { CloudAgentRuntimeCoordinator } from "./components/CloudAgentRuntimeCoordinator";
import { ONBOARDING_FEATURE_ENABLED, COLLECTIONS_FEATURE_ENABLED, LEGACY_CREATIVE_SESSION_FALLBACK_ENABLED } from "./lib/featureFlags";
import { ExploreWorkspace } from "./components/ExploreWorkspace";
import { DEFAULT_EXPLORER_URL } from "./lib/explorer";
import { readLastSourceAddress } from "./lib/sourceDiscovery";
import { cancelPinterestSearch, isPinterestSearchCurrent, PINTEREST_SEARCH_URL, usePinterestSearch } from "./lib/pinterestSearch";
import { CodexOnboarding } from "./components/CodexOnboarding";
import { ExtensionOnboarding } from "./components/ExtensionOnboarding";
import { DreaminaOnboarding } from "./components/DreaminaOnboarding";
import { AccountOnboarding } from "./components/AccountOnboarding";
import { beginOnboardingOperation, useOnboarding } from "./lib/onboardingStore";
import { OnboardingTour } from "./components/OnboardingTour";
import { ToastViewport } from "./components/ToastViewport";
import { FileTaskStatusPanel } from "./components/FileTaskStatus";
import { AppUpdateMonitor } from "./components/AppUpdateMonitor";
import { ChatPaidConfirmation } from "./components/ChatPaidConfirmation";
import { FileDropImport } from "./components/FileDropImport";
import { prepareGenerationSound } from "./lib/generationNotifications";
import { useStore } from "./store";
import { codexModelCatalog, startChatCapabilityChecks } from "./lib/chatCapabilities";
import { api } from "./lib/api";
import { prepareFileWorkspace } from "./lib/fileWorkspace";
import { importDroppedMedia, prepareMediaImport, readClipboardMediaPaths } from "./lib/mediaImport";
import { clipboardEditing, clipboardMediaFiles, isClipboardImage } from "./lib/clipboardMedia";
import { notify, notifyError, notifySuccess } from "./lib/notify";
import { userErrorMessage } from "./lib/userError";
import { useWebBillingReturnSync } from "./lib/webBillingReturn";
import {
  creativeLaunchAssetIds,
  creativeLaunchTargetsProject,
  type CreativeLaunchRequest,
} from "./lib/creativeLaunch";
import { resolveProjectInspectorPlacement } from "./lib/projectInspector";
import {
  isWorkspaceOperationCurrent,
  resolveWorkspaceProjectId,
  shouldDiscardCreativeTarget,
} from "./lib/workspaceRoute";
import type { AnnotationMeta, AuthSnapshot, CodexChunk, CodexHealth, DreaminaHealth, JimengOrphanTask } from "./lib/types";
import "./components/TacticalProjection.css";
import "./components/TacticalDialogs.css";
import "./components/CanvasSecondaryTactical.css";
import "./components/MediaTactical.css";
import "./components/ManagementTactical.css";
import "./components/TacticalMenus.css";
import "./components/IndustrialTheme.css";
import "./components/IndustrialCanvas.css";
import "./components/IndustrialMenus.css";

let refreshVersion = 0;

type ScreenshotCanvasRequest = { requestId: string; dataUrl: string; meta: AnnotationMeta; fileName: string };
type ScreenshotCanvasReceipt = {
  save?: (dataUrl: string, meta: AnnotationMeta, fileName: string) => Promise<void>;
  savedToLibrary: boolean;
  pending?: Promise<void>;
  completed?: boolean;
};

function LibraryLoadingState() {
  return (
    <div className="library-loading" role="status" aria-label="正在加载素材库">
      <div className="library-loading-grid" aria-hidden="true">
        {Array.from({ length: 12 }, (_, index) => <span key={index} />)}
      </div>
      <span className="sr-only">正在加载素材库</span>
    </div>
  );
}

function App() {
  useWebBillingReturnSync();
  useEffect(startChatCapabilityChecks, []);
  const [initializing, setInitializing] = useState(true);
  const localFilesOpen = useLocalFileMode(s => s.open);
  const setLocalFilesOpen = useLocalFileMode(s => s.setOpen);
  useEffect(() => {
    const show = () => {
      const state = useStore.getState();
      state.setLibraryHomeView("library");
      if (state.activeProjectId) setCanvasSourceBrowserOpen(false);
      useLocalFileMode.getState().openBrowser();
    };
    window.addEventListener(OPEN_LOCAL_FILES, show);
    return () => window.removeEventListener(OPEN_LOCAL_FILES, show);
  }, []);
  const [creativeLaunch, setCreativeLaunch] = useState<CreativeLaunchRequest | null>(null);
  const [creativeTarget, setCreativeTarget] = useState<{
    projectId: string;
    projectNode?: boolean;
    threadId: string | null;
    nodeId: string | null;
    requestId: string;
  } | null>(null);
  const [sourceBrowserUrl, setSourceBrowserUrl] = useState<string | null>(null);
  const [canvasSourceBrowserOpen, setCanvasSourceBrowserOpen] = useState<boolean | null>(null);
  const [sourceBrowserNavigation, setSourceBrowserNavigation] = useState(0);
  const pinterestSearch = usePinterestSearch(state => state.request);
  const setAssets = useStore((s) => s.setAssets);
  const setTotal = useStore((s) => s.setTotal);
  const setPromptedAssets = useStore((s) => s.setPromptedAssets);
  const setCaptionedIds = useStore((s) => s.setCaptionedIds);
  const reloadFolders = useStore((s) => s.reloadFolders);
  const reloadProjects = useStore((s) => s.reloadProjects);
  const reloadAutoTags = useStore((s) => s.reloadAutoTags);
  const colorFilter = useStore((s) => s.colorFilter);
  const reloadPalette = useStore((s) => s.reloadPalette);
  const reloadPresets = useStore((s) => s.reloadPresets);
  const setClassifyProgress = useStore((s) => s.setClassifyProgress);
  const setColorRebuild = useStore((s) => s.setColorRebuild);
  const setAutoAnalyzing = useStore((s) => s.setAutoAnalyzing);
  const currentFolderId = useStore((s) => s.currentFolderId);
  const activeProjectId = useStore((s) => s.activeProjectId);
  const projectRoutePending = useStore((s) => s.projectRoutePending);
  const projectRouteRevision = useStore((s) => s.projectRouteRevision);
  useEffect(() => {
    if (pinterestSearch && !isPinterestSearchCurrent(pinterestSearch)) cancelPinterestSearch(pinterestSearch.requestId);
  }, [pinterestSearch, projectRoutePending, projectRouteRevision, activeProjectId]);
  const projects = useStore((s) => s.projects);
  const currentCollectionId = useStore((s) => s.currentCollectionId);
  const searchQuery = useStore((s) => s.searchQuery);
  const smartFilter = useStore((s) => s.smartFilter);
  const libraryHomeView = useStore(s => s.libraryHomeView);
  const mode = useStore((s) => s.mode);
  const collectionAddTargetId = useStore((s) => s.collectionAddTargetId);
  const detailAssetId = useStore((s) => s.detailAssetId);
  const boardOpen = useStore((s) => s.boardOpen);
  const genEditing = useStore((s) => s.genEditing);
  // 「隐藏项目素材」等设置在后端命令层生效；订阅 settings 让设置变化后重拉瀑布流。
  const settings = useStore((s) => s.settings);
  const generationSoundEnabled = settings != null && (settings.generation_completion_sound ?? true);
  useEffect(() => prepareGenerationSound(generationSoundEnabled), [generationSoundEnabled]);
  const genPanelOpen = useStore((s) => s.genPanelOpen);
  const activeSessionKind = useStore((s) => s.activeSessionKind);
  const genJobs = useStore((s) => s.genJobs);
  const activeJobId = useStore((s) => s.activeJobId);
  const cloudAgentRuns = useStore((s) => s.cloudAgentRuns);
  const activeCloudAgentRunId = useStore((s) => s.activeCloudAgentRunId);
  const setCodexHealth = useStore((s) => s.setCodexHealth);
  const setDreaminaHealth = useStore((s) => s.setDreaminaHealth);
  const setExtensionConnected = useStore((s) => s.setExtensionConnected);
  const setCollectedNotice = useStore((s) => s.setCollectedNotice);
  const loadSettings = useStore((s) => s.loadSettings);
  const loadCloudAccount = useStore((s) => s.loadCloudAccount);
  const setCloudAuth = useStore((s) => s.setCloudAuth);
  const setCloudError = useStore((s) => s.setCloudError);
  const creativeNavigation = useStore((s) => s.creativeNavigation);
  const clearCreativeNavigation = useStore((s) => s.clearCreativeNavigation);
  const pendingCreativeReuse = useStore((s) => s.pendingCreativeReuse);
  const ackPendingCreativeReuse = useStore((s) => s.ackPendingCreativeReuse);
  const cancelPendingCreativeReuse = useStore((s) => s.cancelPendingCreativeReuse);
  const activeProjectIsProvisional = projects.find((project) => project.id === activeProjectId)?.provisional === true;
  const workspaceProjectId = resolveWorkspaceProjectId(activeProjectId, projects);
  const projectWorkspaceActive = workspaceProjectId !== null;
  const homeExplore = !projectWorkspaceActive && libraryHomeView === "explore";
  const transferHomeBrowser = libraryHomeView === "explore" && sourceBrowserUrl !== null;
  const canvasExplore = canvasSourceBrowserOpen ?? transferHomeBrowser;
  const sourceBrowserOpen = !collectionAddTargetId && (projectWorkspaceActive ? canvasExplore : homeExplore);

  useLayoutEffect(() => {
    // Keep an open homepage browser visible through the first canvas commit.
    setCanvasSourceBrowserOpen(current => projectWorkspaceActive ? current ?? transferHomeBrowser : null);
  }, [projectWorkspaceActive, transferHomeBrowser]);

  useEffect(() => {
    if (sourceBrowserOpen && !sourceBrowserUrl) setSourceBrowserUrl(readLastSourceAddress() ?? DEFAULT_EXPLORER_URL);
  }, [sourceBrowserOpen, sourceBrowserUrl]);

  const revealSourceBrowser = useCallback(() => {
    if (projectWorkspaceActive) setCanvasSourceBrowserOpen(true);
    else if (useStore.getState().libraryHomeView !== "explore") useStore.getState().setLibraryHomeView("explore");
  }, [projectWorkspaceActive]);

  useEffect(() => {
    if (!pinterestSearch || !isPinterestSearchCurrent(pinterestSearch)) return;
    setSourceBrowserUrl(PINTEREST_SEARCH_URL);
    setSourceBrowserNavigation(id => id + 1);
    revealSourceBrowser();
  }, [pinterestSearch, revealSourceBrowser]);

  const openSourceBrowser = useCallback((url: string) => {
    cancelPinterestSearch();
    setSourceBrowserUrl(url);
    setSourceBrowserNavigation(id => id + 1);
    revealSourceBrowser();
  }, [revealSourceBrowser]);

  const closeSourceBrowser = useCallback(() => {
    if (projectWorkspaceActive) setCanvasSourceBrowserOpen(false);
    else useStore.getState().setLibraryHomeView("library");
  }, [projectWorkspaceActive]);

  const activeInspectorExecution = activeSessionKind === "generation"
    ? (activeJobId ? genJobs[activeJobId] ?? null : null)
    : (activeCloudAgentRunId ? cloudAgentRuns[activeCloudAgentRunId] ?? null : null);
  const legacyInspectorOpen = LEGACY_CREATIVE_SESSION_FALLBACK_ENABLED
    && resolveProjectInspectorPlacement({
      open: genPanelOpen,
      loading: initializing,
      navigationPending: creativeNavigation != null || projectRoutePending,
      activeProjectId: workspaceProjectId,
      execution: activeInspectorExecution,
    }) === "legacy";

  useEffect(() => {
    if (!creativeNavigation) return;
    let cancelled = false;
    const target = creativeNavigation;
    const requestId = crypto.randomUUID();
    setCreativeLaunch(null);
    setCreativeTarget({ ...target, requestId });
    void useStore.getState().enterProject(target.projectId).then(() => {
      if (cancelled) return;
      const state = useStore.getState();
      if (state.activeProjectId !== target.projectId) return;
      state.setFocusedThreadId(target.threadId);
      if (target.threadId) {
        state.clearProjectThreadUnread(target.projectId, target.threadId);
      }
    }).catch((error) => {
      if (cancelled || useStore.getState().creativeNavigation !== target) return;
      console.error("creative task navigation failed", error);
      notifyError(error, "无法打开任务所属项目");
      setCreativeTarget((current) => current?.requestId === requestId ? null : current);
      useStore.getState().setGenPanelOpen(false);
    }).finally(() => {
      if (useStore.getState().creativeNavigation === target) clearCreativeNavigation();
    });
    return () => {
      cancelled = true;
    };
  }, [creativeNavigation, clearCreativeNavigation]);

  useEffect(() => {
    if (!pendingCreativeReuse) return;
    let cancelled = false;
    const request = pendingCreativeReuse;
    void (async () => {
      try {
        let targetProjectId = request.targetProjectId;
        const state = useStore.getState();
        if (targetProjectId) {
          await state.enterProject(targetProjectId);
        } else {
          targetProjectId = await state.beginProvisionalProject();
        }
        if (cancelled || useStore.getState().pendingCreativeReuse?.id !== request.id) return;
        const route = useStore.getState();
        if (!isWorkspaceOperationCurrent(
          targetProjectId,
          route.activeProjectId,
          route.projectRoutePending,
        )) {
          throw new Error("复用目标项目已变化");
        }
        setCreativeLaunch({
          id: request.id,
          projectId: targetProjectId,
          assetIds: [],
          promptLoad: request.promptLoad,
        });
        setCreativeTarget(null);
        if (route.mode === "manage") route.exitManage();
        ackPendingCreativeReuse(request.id);
      } catch (error) {
        if (cancelled || useStore.getState().pendingCreativeReuse?.id !== request.id) return;
        console.error("creative prompt reuse routing failed", error);
        cancelPendingCreativeReuse(request.id);
        notifyError(error, "无法打开复用提示词的创作项目");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [pendingCreativeReuse, ackPendingCreativeReuse, cancelPendingCreativeReuse]);

  useEffect(() => {
    if (!shouldDiscardCreativeTarget(creativeTarget, activeProjectId, creativeNavigation)) return;
    const requestId = creativeTarget?.requestId;
    setCreativeTarget((current) => current?.requestId === requestId ? null : current);
  }, [activeProjectId, creativeNavigation, creativeTarget]);

  // 应用设置：App 挂载时加载一次。
  useEffect(() => {
    void loadSettings();
    void loadCloudAccount();
  }, [loadSettings, loadCloudAccount]);

  // 在线账号每 6 小时刷新一次权益；具体操作前 Rust 仍会对过期/无可信缓存再同步。
  useEffect(() => {
    const timer = window.setInterval(() => {
      const state = useStore.getState();
      if (state.cloudAuth?.logged_in) void state.syncCloudEntitlement();
    }, 6 * 60 * 60 * 1000);
    return () => window.clearInterval(timer);
  }, []);

  // 每分钟静默对账：Fresh 时只是本地读（无网络）；降级态由 Rust 在线自愈并回写 store。
  // 修复：Pro 账号在重启/网络瞬断/超 6h 窗口后被显示成 free，需要手动刷新才恢复。
  useEffect(() => {
    const timer = window.setInterval(() => {
      void useStore.getState().reconcileCloudEntitlement();
    }, 60 * 1000);
    return () => window.clearInterval(timer);
  }, []);

  // Auth callback 由 Rust deep-link/single-instance 处理，只把脱敏 snapshot/error 推给前端。
  useEffect(() => {
    let unlistenChanged: UnlistenFn | undefined;
    let unlistenError: UnlistenFn | undefined;
    let unlistenBalance: UnlistenFn | undefined;
    let alive = true;
    listen<AuthSnapshot>("cloud://auth-changed", (e) => {
      setCloudAuth(e.payload);
      setCloudError(null);
      void useStore.getState().syncCloudEntitlement();
    }).then((u) => alive ? (unlistenChanged = u) : u());
    listen<string>("cloud://auth-error", (e) => setCloudError(e.payload)).then((u) =>
      alive ? (unlistenError = u) : u()
    );
    listen<string>("cloud://shot-balance-changed", ({ payload: owner }) => {
      const state = useStore.getState();
      if (alive && state.cloudAuth?.logged_in && state.cloudAuth.user_id === owner) void state.syncCloudEntitlement();
    }).then(u => alive ? (unlistenBalance = u) : u());
    return () => {
      alive = false;
      unlistenChanged?.();
      unlistenError?.();
      unlistenBalance?.();
    };
  }, [setCloudAuth, setCloudError]);

  async function refresh() {
    const version = ++refreshVersion;
    const initial = useStore.getState();
    const expectedProjectId = initial.activeProjectId;
    const expectedRouteRevision = initial.projectRouteRevision;
    if (initial.projectRoutePending) return;
    const activeProject = initial.projects.find((project) => project.id === expectedProjectId);
    // provisional 项目还没有数据库成员，素材栏先展示中央库；第一次拖入时再连同项目/节点原子落库。
    const assetProjectId = activeProject?.provisional ? null : expectedProjectId;
    const isCurrentRefresh = () => {
      const current = useStore.getState();
      return version === refreshVersion && isWorkspaceOperationCurrent(
        expectedProjectId,
        current.activeProjectId,
        current.projectRoutePending,
        expectedRouteRevision,
        current.projectRouteRevision,
      );
    };
    // 创作板 / 会话底部编辑坞（重新编辑、底部对话框续轮）共用挑图语义：默认显示全部资产
    // （含未反推），任意图点一下即可插为参考图；promptedAssets 给编辑器补 caption/sections ——
    // 有反推的图可展开维度片段，没反推的作纯参考图。创作板常驻后为不吞掉库的浏览能力，
    // 用户显式筛选（搜索 / 文件夹 / 收藏 / 颜色 / 智能）仍生效，筛出的结果照样可点插 chip。
    const pickAll = (initial.boardOpen || initial.genEditing)
      && !initial.searchQuery
      && !initial.currentFolderId
      && !initial.currentCollectionId
      && !initial.colorFilter
      && !initial.smartFilter;
    try {
      if (!expectedProjectId) {
        // The catalog owns its paged reads. Keep only a small legacy picker seed,
        // otherwise opening the homepage still hydrates the entire library here.
        const [assets, total] = await Promise.all([api.listAssets(undefined, null, 200), api.countAssets(null)]);
        if (!isCurrentRefresh()) return;
        useStore.setState({ assets, total, libraryMemberships: [] });
      } else {
        const [assets, total] = await Promise.all([
          pickAll
            ? api.listAssets(undefined, assetProjectId)
            : initial.searchQuery
              ? api.searchAssets(initial.searchQuery, assetProjectId)
              : initial.smartFilter
                ? api.listAssetsSmart(initial.smartFilter, assetProjectId)
                : initial.currentCollectionId
                  ? api.listAssetsByCollection(initial.currentCollectionId, assetProjectId)
                  : initial.colorFilter
                    ? api.listAssetsByColor(
                        initial.colorFilter,
                        initial.currentFolderId ?? undefined,
                        assetProjectId
                      )
                    : api.listAssets(initial.currentFolderId ?? undefined, assetProjectId),
          api.countAssets(assetProjectId),
        ]);
        if (!isCurrentRefresh()) return;
        setAssets(assets);
        setTotal(total);
      }
      // Project captions remain scoped; global picker chips/rings hydrate by ID.
      const prompted = assetProjectId ? await api.listPromptedAssets(assetProjectId) : [];
      if (!isCurrentRefresh()) return;
      setPromptedAssets(prompted);
      await reloadFolders();
      if (!isCurrentRefresh()) return;
      await reloadProjects();
      if (!isCurrentRefresh()) return;
      await reloadAutoTags(expectedProjectId);
      if (!isCurrentRefresh()) return;
      await reloadPalette(expectedProjectId);
      if (!isCurrentRefresh()) return;
      await reloadPresets();
    } catch (e) {
      if (isCurrentRefresh()) {
        console.error("refresh failed", e);
        notifyError(e, "素材库加载失败");
      }
    } finally {
      if (isCurrentRefresh()) setInitializing(false);
    }
  }

  useEffect(() => {
    refresh();
    // 依赖 currentFolderId / searchQuery / boardOpen / genEditing / settings：切换文件夹、搜索、
    // 开关创作板/进入会话编辑、或改了影响列表的设置（如隐藏项目素材）时重拉
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeProjectId, activeProjectIsProvisional, projectRoutePending, projectRouteRevision, currentFolderId, currentCollectionId, searchQuery, smartFilter, colorFilter, boardOpen, genEditing, settings]);

  // 有反推的资产 id 集合（project 级，缩略图标 🏷️ 用）：只随项目切换重拉，切 folder/filter 不重拉。
  useEffect(() => {
    if (projectRoutePending) return;
    let alive = true;
    const expectedProjectId = activeProjectId;
    const expectedRouteRevision = projectRouteRevision;
    const assetProjectId = activeProjectIsProvisional ? null : activeProjectId;
    api
      .listCaptionedAssetIds(assetProjectId)
      .then((ids) => {
        const current = useStore.getState();
        if (alive && isWorkspaceOperationCurrent(
          expectedProjectId,
          current.activeProjectId,
          current.projectRoutePending,
          expectedRouteRevision,
          current.projectRouteRevision,
        )) setCaptionedIds(ids);
      })
      .catch((e) => {
        if (alive) console.error("load captionedIds failed", e);
      });
    return () => {
      alive = false;
    };
  }, [activeProjectId, activeProjectIsProvisional, projectRoutePending, projectRouteRevision, setCaptionedIds]);

  useEffect(() => {
    let alive = true;
    void api.layerWorkspaceAssetIds().then(ids => {
      if (alive) useStore.setState(state => ({ layerWorkspaceIds: new Set([...ids, ...state.layerWorkspaceIds]) }));
    }).catch(error => console.error("load layer workspace badges failed", error));
    return () => { alive = false; };
  }, []);

  // 浏览器扩展采集入库后后端 emit `library://assets-changed`，
  // 去抖合并（扩展批量采集会连发多条 WS 消息）后刷新。
  useEffect(() => {
    let unlisten: UnlistenFn | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let alive = true;
    listen<{ name?: string }>("library://assets-changed", (e) => {
      if (e.payload?.name) setCollectedNotice(e.payload.name);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => refresh(), 300);
    }).then((u) => {
      // StrictMode 双挂载：cleanup 先于 listen 完成时必须立刻注销，
      // 否则监听器带着首帧（全局 scope）refresh 闭包永久泄漏，
      // 后续 scope 切换也清不掉它的去抖定时器（见踩坑）。
      if (alive) unlisten = u;
      else u();
    });
    return () => {
      alive = false;
      unlisten?.();
      if (timer) clearTimeout(timer);
    };
    // boardOpen 进依赖：保证刷新闭包看到最新 boardOpen（创作板模式下取全量资产 + prompted 集合）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeProjectId, currentFolderId, currentCollectionId, searchQuery, smartFilter, colorFilter, boardOpen, setCollectedNotice]);

  // 项目成员/列表变化：刷新侧栏项目计数；项目被删时 reloadProjects 会安全退回全局。
  useEffect(() => {
    let unlisten: UnlistenFn | undefined;
    let alive = true;
    listen("projects://changed", () => {
      void reloadProjects();
    }).then((u) => {
      if (alive) unlisten = u;
      else u();
    });
    return () => {
      alive = false;
      unlisten?.();
    };
  }, [reloadProjects]);

  useEffect(() => {
    let alive = true;
    let unlisten: UnlistenFn | undefined;
    const receipts = new Map<string, ScreenshotCanvasReceipt>();
    void listen<ScreenshotCanvasRequest>("screenshot://canvas", async ({ payload }) => {
      if (!alive) return;
      const { requestId, dataUrl, meta, fileName } = payload;
      let receipt = receipts.get(requestId);
      if (!receipt) {
        const save = projectCanvasCallbacks.prepareAnnotation?.() ?? undefined;
        receipt = { save, savedToLibrary: !save };
        receipts.set(requestId, receipt);
        if (receipts.size > 64) {
          const entries = [...receipts];
          const oldest = entries.find(([, value]) => value.completed)
            ?? entries.find(([id, value]) => id !== requestId && !value.pending);
          if (oldest) receipts.delete(oldest[0]);
        }
      }
      const current = receipt;
      let error: string | null = null;
      if (!current.completed) {
        current.pending ??= (async () => {
          if (current.save) {
            await current.save(dataUrl, meta, fileName);
            notifySuccess("截图已添加到画板");
          } else {
            await api.saveAnnotatedImage({ dataUrl, fileName, annotationJson: JSON.stringify(meta) });
            notifySuccess("当前未打开画板，截图已保存到素材库");
          }
          current.completed = true;
          current.save = undefined;
        })().finally(() => { current.pending = undefined; });
        try { await current.pending; }
        catch (cause) { error = userErrorMessage(cause, "截图交付失败，请重试。"); }
      }
      // A timed-out caller may already have closed. Keep the receipt for its retry.
      void invoke("screenshot_canvas_result", { requestId, error, savedToLibrary: current.savedToLibrary }).catch(() => {});
    }, { target: "main" }).then(off => { if (alive) unlisten = off; else off(); });
    return () => { alive = false; unlisten?.(); };
  }, []);

  // 用途（preset）CRUD 后后端 emit `presets://changed`，刷新创作板下拉。
  useEffect(() => {
    let unlisten: UnlistenFn | undefined;
    let alive = true;
    listen("presets://changed", () => {
      void reloadPresets();
    }).then((u) => {
      if (alive) unlisten = u;
      else u();
    });
    return () => {
      alive = false;
      unlisten?.();
    };
  }, [reloadPresets]);

  // 反推后台化后，触发反推的组件可能早已卸载；后端 emit `analyses://changed`
  // 通知数据落地。创作板模式刷新 promptedAssets；任何模式都刷新 captionedIds（瀑布流 🏷️ 标记）。
  useEffect(() => {
    let unlisten: UnlistenFn | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let alive = true;
    let requestVersion = 0;
    listen<{ asset_id: string; kind: string }>("analyses://changed", () => {
      if (timer) clearTimeout(timer);
      const version = ++requestVersion;
      timer = setTimeout(async () => {
        const st = useStore.getState();
        if (st.projectRoutePending) return;
        const expectedProjectId = st.activeProjectId;
        const expectedRouteRevision = st.projectRouteRevision;
        const activeProject = st.projects.find((project) => project.id === expectedProjectId);
        const assetProjectId = activeProject?.provisional ? null : expectedProjectId;
        const isCurrentRead = () => {
          const current = useStore.getState();
          return alive
            && version === requestVersion
            && isWorkspaceOperationCurrent(
              expectedProjectId,
              current.activeProjectId,
              current.projectRoutePending,
              expectedRouteRevision,
              current.projectRouteRevision,
            );
        };
        try {
          // caption（反推）变化 → 🏷️ 标记集合刷新（轻量，始终拉）。
          const captionedIds = await api.listCaptionedAssetIds(assetProjectId);
          if (!isCurrentRead()) return;
          setCaptionedIds(captionedIds);
          // 创作板与会话编辑坞同款对待（二者挑图/维度数据同源）：任一开着都刷新
          // promptedAssets，编辑坞期间新反推的维度也能进编辑器 assetById 供展开。
          const current = useStore.getState();
          if (current.boardOpen || current.genEditing) {
            const promptedAssets = assetProjectId ? await api.listPromptedAssets(assetProjectId)
              : (await Promise.all(current.promptedAssets.map(asset => api.getPromptedAsset(asset.id)))).filter((asset): asset is NonNullable<typeof asset> => asset !== null);
            if (!isCurrentRead()) return;
            setPromptedAssets(promptedAssets);
          }
        } catch (e) {
          if (isCurrentRead()) console.error("refresh after analyses changed failed", e);
        }
      }, 300);
    }).then((u) => {
      if (alive) unlisten = u;
      else u();
    });
    return () => {
      alive = false;
      requestVersion += 1;
      unlisten?.();
      if (timer) clearTimeout(timer);
    };
  }, [setPromptedAssets, setCaptionedIds]);

  // 批量重归类进度（P2）：classify://progress {done,total,ended?}；ended 时清空。
  useEffect(() => {
    let unlisten: UnlistenFn | undefined;
    let alive = true;
    listen<{ done: number; total: number; ended?: boolean }>(
      "classify://progress",
      (e) => {
        setClassifyProgress(
          e.payload.ended ? null : { done: e.payload.done, total: e.payload.total }
        );
      }
    ).then((u) => {
      if (alive) unlisten = u;
      else u();
    });
    return () => {
      alive = false;
      unlisten?.();
    };
  }, [setClassifyProgress]);

  // 重建色板进度（P3）：color://rebuild-progress {done,total,ended?}；ended 时清空。
  // 从 Toolbar 提到全局——设置面板开关不影响后台重建进度的跟踪。
  useEffect(() => {
    let unlisten: UnlistenFn | undefined;
    let alive = true;
    listen<{ done: number; total: number; ended?: boolean }>(
      "color://rebuild-progress",
      (e) => {
        setColorRebuild(
          e.payload.ended ? null : { done: e.payload.done, total: e.payload.total }
        );
      }
    ).then((u) => {
      if (alive) unlisten = u;
      else u();
    });
    return () => {
      alive = false;
      unlisten?.();
    };
  }, [setColorRebuild]);

  // 导入即基础分析在途计数（autoname 后台跑，fire-and-forget 否则前端无感）：
  // 后端拿到信号量 +1 / 释放 -1 时 emit `codex://auto-active`，>0 顶部状态圈算分析中。
  useEffect(() => {
    let unlisten: UnlistenFn | undefined;
    let alive = true;
    listen<number>("codex://auto-active", (e) => setAutoAnalyzing(e.payload)).then(
      (u) => {
        if (alive) unlisten = u;
        else u();
      }
    );
    return () => {
      alive = false;
      unlisten?.();
    };
  }, [setAutoAnalyzing]);

  // 生成结果流式回显（创作板「发送」/ 生成面板「继续修改」触发）：
  // 生成 UI 独立成面板后，codex://chunk 监听挪到全局。App 单次挂载，但 StrictMode 双挂载下
  // 仍需 alive 守卫——否则同一 Done 被两个监听器各收一次 → 同一张图 append 两次（见踩坑）。
  useEffect(() => {
    let unlisten: UnlistenFn | undefined;
    let alive = true;
    listen<CodexChunk>("codex://chunk", (e) => useStore.getState().applyGenChunk(e.payload)).then(
      (u) => {
        if (alive) unlisten = u;
        else u();
      }
    );
    return () => {
      alive = false;
      unlisten?.();
    };
  }, []);

  // 即梦孤儿任务（约定 23 阶段 3）：启动 list_task 比对发现的远端在跑/未取回任务，
  // 进会话面板「生成」tab 顶部的取回入口。
  useEffect(() => {
    let unlisten: UnlistenFn | undefined;
    let alive = true;
    listen<JimengOrphanTask[]>("codex://jimeng-orphans", (e) => {
      useStore.getState().setJimengOrphans(e.payload);
    }).then((u) => {
      if (alive) unlisten = u;
      else u();
    });
    return () => {
      alive = false;
      unlisten?.();
    };
  }, []);

  // Agent Z / Agent DS（dev-only）回传：后端 watcher 转发 .agent-z/inbox 事件。无 kind =
  // Claude Code TUI 桥的纯文本回传 → 追加进创作板（原行为）；ds_reply = Agent DS 终答
  // （同追加）；ds_status = Agent DS 阶段通知（tool 进行中提示 / done、error 解除 busy）。
  useEffect(() => {
    let unlisten: UnlistenFn | undefined;
    let alive = true;
    listen<{ text: string; kind?: string | null; phase?: string | null }>("agent-z://output", (e) => {
      const { text, kind, phase } = e.payload;
      if (kind === "ds_status") {
        if (phase === "done" || phase === "error") {
          if (phase === "error") notifyError(text, "Agent DS 本轮处理失败");
          window.dispatchEvent(new CustomEvent(AGENT_DS_DONE_EVENT));
        } else if (text) {
          notify(userErrorMessage(text, "助手正在处理，请稍候。"), "info");
        }
        return;
      }
      window.dispatchEvent(new CustomEvent(APPEND_TEXT_EVENT, { detail: text }));
      notifySuccess(kind === "ds_reply" ? "Agent DS 回复已追加到创作板" : "Agent Z 输出已追加到创作板");
    }).then((u) => {
      if (alive) unlisten = u;
      else u();
    });
    return () => {
      alive = false;
      unlisten?.();
    };
  }, []);

  // 启动恢复：先恢复普通生成 job，再恢复独立持久化的 Cloud Agent Run；若 Agent 正在
  // 等待用户或执行中，则复用同一会话详情主区并优先显示它。两者仍保持独立数据源。
  useEffect(() => {
    void (async () => {
      await useStore.getState().loadGenJobs();
      await useStore.getState().loadCloudAgentRuns();
    })();
  }, []);

  // 全局粘贴入库（Ctrl+V）：截图后直接粘贴图片进当前项目 scope（source=clipboard）。
  // 焦点在 input/textarea/contenteditable（搜索框/创作板 ProseMirror）时不拦截，让正常文本/图片粘贴。
  useEffect(() => {
    function onPaste(e: ClipboardEvent) {
      const state = useStore.getState();
      if (e.defaultPrevented || state.collectionPanelId || !e.clipboardData || clipboardEditing(e)) return;
      // LibraryHome also marks file mode open. Only the active canvas drawer owns that paste surface.
      const stage = useLocalFileMode.getState().open && document.querySelector('[data-canvas-stage]:not(.is-view-hidden)');
      if (stage && !stage.closest('[inert]')) return;
      const file = clipboardMediaFiles(e.clipboardData).find(isClipboardImage);
      if (!file) return;
      e.preventDefault();
      const { activeProjectId: projectId, projectRouteRevision: revision } = state;
      void Promise.all([readClipboardMediaPaths([file]), prepareMediaImport(projectId, revision)])
        .then(([paths]) => importDroppedMedia(file, projectId, "clipboard", { paths, multiple: false }))
        .then(() => notifySuccess("剪贴板图片已加入素材库"))
        .catch(err => {
          console.error("paste failed", err);
          notifyError(err, "粘贴图片失败");
        });
    }
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, []);

  // codex 可用性：App 挂载取一次，创作板/生成面板共用（约定 7 置灰依据）。
  useEffect(() => {
    api
      .codexHealth()
      .then(setCodexHealth)
      .catch(() => setCodexHealth({ ok: false, reason: "codex 状态检测失败" }));
  }, [setCodexHealth]);

  // 安装/登录成功后端 emit `codex://health-changed` → 重取 codexHealth（创作板/生成面板置灰按钮
  // 据此刷新；AssetDetail 有独立 codexHealth 副本，自己监听自刷新）。
  useEffect(() => {
    let unlisten: UnlistenFn | undefined;
    let alive = true;
    listen<CodexHealth | null>("codex://health-changed", ({ payload }) => {
      (payload ? Promise.resolve(payload) : api.codexHealth()).then(health => {
        codexModelCatalog.check(null);
        setCodexHealth(health);
      }).catch(() => {});
    }).then((u) => (alive ? (unlisten = u) : u()));
    return () => {
      alive = false;
      unlisten?.();
    };
  }, [setCodexHealth]);

  // Subscribe before reading the snapshot so an initial read cannot hide a newer transition.
  useEffect(() => {
    const unlisteners: UnlistenFn[] = [];
    let alive = true;
    let revision = 0;
    const onConnection = (connected: boolean) => {
      if (!alive) return;
      revision += 1;
      setExtensionConnected(connected);
    };
    void Promise.allSettled([
      listen("collect://extension-connected", () => onConnection(true)),
      listen("collect://extension-disconnected", () => onConnection(false)),
    ].map(registration => registration.then(unlisten => {
      if (alive) unlisteners.push(unlisten);
      else unlisten();
    }))).then(() => {
      if (!alive) return;
      const requestedAt = revision;
      void api.extensionStatus().then(connected => {
        if (alive && revision === requestedAt) setExtensionConnected(connected);
      }).catch(() => {});
    });
    return () => {
      alive = false;
      unlisteners.forEach(unlisten => unlisten());
    };
  }, [setExtensionConnected]);

  // 即梦可用性：同 codex，挂载取一次（吃后端 TTL 缓存；provider 切换置灰依据）。
  useEffect(() => {
    api
      .dreaminaHealth()
      .then(setDreaminaHealth)
      .catch(() => setDreaminaHealth({ ok: false, status: "unconfirmed", reason: "即梦状态检测失败，请重新检测。" }));
  }, [setDreaminaHealth]);

  // dreamina 一键安装成功后端 emit `dreamina://health-changed` → 强制重取 dreaminaHealth
  // （provider 切换置灰依据 + DreaminaOnboarding 自动重检回一级）。
  useEffect(() => {
    let unlisten: UnlistenFn | undefined;
    let alive = true;
    listen<DreaminaHealth | null>("dreamina://health-changed", ({ payload }) => {
      if (payload) setDreaminaHealth(payload);
      else api.dreaminaHealth(true).then(setDreaminaHealth).catch(() => {});
    }).then((u) => (alive ? (unlisten = u) : u()));
    return () => {
      alive = false;
      unlisten?.();
    };
  }, [setDreaminaHealth]);

  // dreamina 登录（OAuth Device Flow）：dreamina_login 命令逐行透传 stdout 到 store，
  // DreaminaLoginDialog 读 dreaminaLoginLines 展示 verification_uri/user_code。
  useEffect(() => {
    let unlisten: UnlistenFn | undefined;
    listen<string>("dreamina://login", (e) => {
      useStore.getState().pushDreaminaLoginLine(e.payload);
    }).then((u) => (unlisten = u));
    return () => unlisten?.();
  }, []);

  // 登录子进程结束 → 标记流程结束 + 强制刷 dreaminaHealth（登录态可能已变）。
  useEffect(() => {
    let unlisten: UnlistenFn | undefined;
    listen("dreamina://login-done", () => {
      useStore.getState().setDreaminaLoginActive(false);
      api.dreaminaHealth(true).then(setDreaminaHealth).catch(() => {});
    }).then((u) => (unlisten = u));
    return () => unlisten?.();
  }, [setDreaminaHealth]);

  const showDetail = mode === "browse" && detailAssetId !== null;

  const acknowledgeCreativeLaunch = useCallback((requestId: string) => {
    setCreativeLaunch((current) => current?.id === requestId ? null : current);
  }, []);

  const acknowledgeCreativeTarget = useCallback((requestId: string) => {
    setCreativeTarget((current) => current?.requestId === requestId ? null : current);
  }, []);

  async function createCreative(blank: boolean) {
    const state = useStore.getState();
    const assetIds = creativeLaunchAssetIds(blank, state.selectedIds);
    const completeLesson = beginOnboardingOperation("create-project", state.activeProjectId);
    const guide = useOnboarding.getState().guide;
    const designerStart = ONBOARDING_FEATURE_ENABLED && guide.status === "active" && guide.role === "designer" && !guide.sessions.designer?.projectId;
    const createdProjectId = await state.beginProvisionalProject(designerStart ? "设计师 · 入门创作" : undefined);
    const route = useStore.getState();
    if (!isWorkspaceOperationCurrent(
      createdProjectId,
      route.activeProjectId,
      route.projectRoutePending,
    )) return;
    completeLesson({ projectId: createdProjectId });
    setCreativeLaunch({ id: crypto.randomUUID(), projectId: createdProjectId, assetIds });
    setCreativeTarget(null);
    if (state.mode === "manage") state.exitManage();
  }

  async function createProjectFromAssets(assetIds?: string[]) {
    if (!assetIds?.length) return createCreative(true);
    const revision = useStore.getState().projectRouteRevision;
    await prepareFileWorkspace();
    const { project } = await api.createBlankProject("未命名项目");
    try {
      await api.addAssetsToProject(project.id, assetIds);
    } finally {
      await useStore.getState().reloadProjects();
    }
    const state = useStore.getState();
    if (state.projectRouteRevision !== revision || state.projectRoutePending) return;
    setCreativeLaunch(null);
    setCreativeTarget(null);
    await state.enterProject(project.id);
  }

  async function exitCreative() {
    try {
      await useStore.getState().exitProject();
      setCreativeLaunch(null);
      setCreativeTarget(null);
    } catch (error) {
      notifyError(error, "项目仍有未保存修改，已留在当前画板");
    }
  }

  return (
    <div className="app-shell flex h-full w-full flex-col">
      <CloudAgentRuntimeCoordinator />
      <LibraryGenerationCoordinator />
      <WorkflowScheduleCoordinator />
      <ToastViewport />
      <FileTaskStatusPanel />
      <AppUpdateMonitor ready={!initializing} />
      <ChatPaidConfirmation />
      <FileDropImport />
      {/* 环境引导：codex/扩展/即梦由设置面板对应分区直接唤起，不再有「环境状态」总览 */}
      <CodexOnboarding />
      <ExtensionOnboarding />
      <DreaminaOnboarding />
      <AccountOnboarding />
      {/* 版本化入门引导，独立保存学习进度 */}
      {ONBOARDING_FEATURE_ENABLED && <OnboardingTour />}
      {/* 图片右键菜单（全局单实例，store.contextMenu 驱动） */}
      <AssetContextMenu />
      {/* 项目右键菜单（全局单实例，store.projectContextMenu 驱动） */}
      <ProjectContextMenu />
      <VisualProfileDialog />
      {/* 图片标注面板（全局单实例，store.annotator 驱动，全屏遮罩） */}
      <ImageAnnotator />
      <DraftEditor />
      <LayerEditor />
      {/* 反推引擎选择浮层（全局单实例，store.describePicker 驱动） */}
      <DescribeProviderPicker />
      {/* 维度环形菜单（全局单实例，store.captionRing 驱动，长按图片呼出） */}
      <CaptionRing />
      <WindowTitlebar />
      <Toolbar
        onRefresh={refresh}
        localFilesOpen={!homeExplore && localFilesOpen}
        canvasMode={projectWorkspaceActive}
        onCanvasModeChange={(active) => { setLocalFilesOpen(false); return active ? createCreative(false) : exitCreative(); }}
        onHomeViewChange={useStore.getState().setLibraryHomeView}
        exploring={sourceBrowserOpen}
        onExplore={() => setCanvasSourceBrowserOpen(!canvasExplore)}
      />
      <div className="relative flex flex-1 overflow-hidden">
        {COLLECTIONS_FEATURE_ENABLED && !projectWorkspaceActive && !homeExplore && !localFilesOpen && <Sidebar />}
        <main className="app-workspace relative flex flex-1 flex-col overflow-hidden bg-canvas">
          <ExploreWorkspace layout={projectWorkspaceActive ? "canvas" : "home"} onCreateProject={createProjectFromAssets}
            onOpenProject={useStore.getState().enterProject} url={sourceBrowserUrl} navigationId={sourceBrowserNavigation} open={sourceBrowserOpen}
            onClose={closeSourceBrowser} foreground={showDetail && <div className="absolute inset-0 z-30 bg-canvas">
              <AssetDetail onExploreSource={openSourceBrowser} />
            </div>}>
          <PreservedWorkspace suspended={showDetail}>
          <div className="relative flex min-h-0 flex-1">
            <div className="home-workspace-route" data-suspended={projectWorkspaceActive}>
              <PreservedWorkspace suspended={projectWorkspaceActive}>
              {libraryHomeView === "library" && mode === "manage" && !collectionAddTargetId && <BatchBar />}
              <div className={`relative min-h-0 flex-1 overflow-clip ${collectionAddTargetId ? "collection-add-workspace" : ""}`}>
                {initializing ? (
                  <LibraryLoadingState />
                ) : (
                  <HomeWorkspace active={!projectWorkspaceActive} onCreateProject={createProjectFromAssets}
                    shortcutsEnabled={!sourceBrowserOpen && !showDetail && !collectionAddTargetId && !legacyInspectorOpen} />
                )}
                {/* 生成结果面板：主区覆盖层（像详情页） */}
                {!projectWorkspaceActive && libraryHomeView === "library" && !collectionAddTargetId && legacyInspectorOpen && activeSessionKind === "generation" && <GenerationPanel readOnly />}
                {!projectWorkspaceActive && libraryHomeView === "library" && !collectionAddTargetId && legacyInspectorOpen && activeSessionKind === "agent" && <CloudAgentSession readOnly />}
                {/* 主屏与画板共用创作状态标记；会话面板或详情覆盖时隐藏。 */}
                {!projectWorkspaceActive && libraryHomeView === "library" && boardOpen && !genEditing && !genPanelOpen && !showDetail && (
                  <CreationModeIndicator className="library-creation-mode-indicator"/>
                )}
              </div>
              </PreservedWorkspace>
            </div>
            {projectWorkspaceActive && (initializing ? <LibraryLoadingState /> : (
              <CanvasWorkspace
                key={workspaceProjectId}
                projectId={workspaceProjectId}
                exploring={sourceBrowserOpen}
                focusThreadId={creativeTarget?.projectId === workspaceProjectId ? creativeTarget.threadId : null}
                focusProjectNode={creativeTarget?.projectId === workspaceProjectId && creativeTarget.projectNode}
                focusNodeId={creativeTarget?.projectId === workspaceProjectId ? creativeTarget.nodeId : null}
                focusRequestId={creativeTarget?.projectId === workspaceProjectId ? creativeTarget.requestId : null}
                onFocusConsumed={acknowledgeCreativeTarget}
                launchRequest={creativeLaunchTargetsProject(creativeLaunch, workspaceProjectId) ? creativeLaunch : null}
                onLaunchConsumed={acknowledgeCreativeLaunch}
                onExit={() => void exitCreative()}
              />
            ))}
          </div>
          <CollectionAddMode />
          </PreservedWorkspace>
          </ExploreWorkspace>
        </main>
      </div>
      <MediaToolsSetupDialog />
    </div>
  );
}

export default App;
