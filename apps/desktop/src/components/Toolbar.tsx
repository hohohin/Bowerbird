import { projectCanvasCallbacks } from "../lib/projectCanvasCallbacks";
import { useEffect, useRef } from "react";
import { ArrowLeft, Compass, Images, LayoutDashboard, Link2, LoaderCircle } from "lucide-react";
import { SidebarAccount } from "./SidebarAccount";
import { ScreenshotMenu } from "./ScreenshotMenu";
import { QuickTransfer } from "./QuickTransferPanel";
import { GeneratedImageFilter } from "./GeneratedImageFilter";
import { MediaTypeFilter } from "./MediaTypeFilter";
import { useStore, type LibraryHomeView } from "../store";
import { useActiveLibraryModeStore, useActiveLibraryPane } from "../lib/libraryPane";
import { api } from "../lib/api";
import { catalogCache } from "../lib/catalogCache";
import { folderConnections, navigateConnectedFolder, type FolderConnection } from "../lib/folderConnections";
import { invalidateCatalog, markConnectionAvailable } from "../lib/useCatalogRevision";
import { prepareMediaImport } from "../lib/mediaImport";
import { notifyError, notifySuccess } from "../lib/notify";
import { beginOnboardingOperation, useOnboarding } from "../lib/onboardingStore";
import "./LibraryTactical.css";
import "./HomeNavigation.css";

/** 顶部工具栏：素材库入口、建立连接、项目/主页入口与用户中心。 */
export function Toolbar({
  onRefresh,
  canvasMode,
  onCanvasModeChange,
  onHomeViewChange,
  onExplore,
  exploring = false,
  localFilesOpen = false,
}: {
  onRefresh: () => Promise<void>;
  canvasMode: boolean;
  onCanvasModeChange: (active: boolean) => void;
  onCreateCreative?: (blank: boolean) => void;
  onHomeViewChange?: (view: LibraryHomeView) => void;
  onExplore?: () => void;
  exploring?: boolean;
  localFilesOpen?: boolean;
}) {
  const useLocalFileMode = useActiveLibraryModeStore();
  const setLoading = useStore((s) => s.setLoading);
  const busy = useStore((s) => s.loading);
  const canvasLibraryOpen = useStore(s => s.canvasLibraryOpen);
  const setCanvasLibraryOpen = useStore(s => s.setCanvasLibraryOpen);
  const activeProjectId = useStore((s) => s.activeProjectId);
  const setLibraryQuery = useStore((s) => s.setSearchQuery);
  const setFolderQuery = useLocalFileMode(s => s.setQuery);
  const setSearchQuery = localFilesOpen ? setFolderQuery : setLibraryQuery;
  const collectedNotice = useStore((s) => s.collectedNotice);
  const setCollectedNotice = useStore((s) => s.setCollectedNotice);
  const setCurrentFolder = useStore((s) => s.setCurrentFolder);
  const setCurrentCollection = useStore((s) => s.setCurrentCollection);
  const setSmartFilter = useStore((s) => s.setSmartFilter);
  const homeView = useStore(s => s.libraryHomeView);
  const projectRoutePending = useStore(s => s.projectRoutePending);
  const setColorFilter = useStore((s) => s.setColorFilter);
  const toolbarRef = useRef<HTMLElement>(null);
  const homeNavigation = !canvasMode;
  const tactical = homeNavigation;
  const showLibraryActions = canvasMode || homeView === "library";
  const changeHomeView = onHomeViewChange ?? useStore.getState().setLibraryHomeView;

  useEffect(() => {
    if (!tactical) return;
    const toolbar = toolbarRef.current!;
    const sync = () => { toolbar.dataset.libraryMotionPaused = String(document.hidden); };
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => {
      delete toolbar.dataset.libraryMotionPaused;
      document.removeEventListener("visibilitychange", sync);
    };
  }, [tactical]);

  // 扩展采集入根库；清空当前范围让用户立刻看见新素材。
  function showCollectedAsset() {
    setCurrentCollection(null);
    setCurrentFolder(null);
    setSearchQuery("");
    setSmartFilter(null);
    setColorFilter(null);
    setCollectedNotice(null);
  }

  async function withBusy(fn: () => Promise<string | null>) {
    const route = useStore.getState();
    const routeRevision = route.projectRouteRevision;
    setLoading(true);
    try {
      const message = await fn();
      if (!message) return;
      const current = useStore.getState();
      if (current.activeProjectId === route.activeProjectId
        && current.projectRouteRevision === routeRevision && !current.projectRoutePending) {
        showCollectedAsset();
      }
      await onRefresh();
      notifySuccess(message);
    } catch (error) {
      console.error(error);
      notifyError(error, "建立连接失败，请检查文件夹是否可访问");
    } finally {
      setLoading(false);
    }
  }

  function toggleCanvasLibrary() {
    if (canvasLibraryOpen) useLocalFileMode.getState().setOpen(false);
    else {
      useLocalFileMode.getState().setOpen(true);
      useStore.getState().clearSelect();
      beginOnboardingOperation("expand-source", activeProjectId)();
    }
    setCanvasLibraryOpen(!canvasLibraryOpen);
  }

  function connectFolder() {
    const routeRevision = useStore.getState().projectRouteRevision;
    const guide = useOnboarding.getState().guide;
    const completeLesson = beginOnboardingOperation(guide.role === "designer" ? "folder" : "import", activeProjectId);
    const pane = useActiveLibraryPane.getState().pane;
    const starterFolder = guide.status === "active" && guide.role === "designer"
      && [1, 7, 8].includes(guide.sessions.designer?.step ?? -1) && guide.sessions.designer?.projectId === activeProjectId;
    void withBusy(async () => {
      const parent = starterFolder ? await api.releasePresetPack() : undefined;
      const path = await api.pickFolder(parent);
      if (!path) return null;
      await prepareMediaImport(activeProjectId, routeRevision);
      if (parent) {
        const normalize = (value: string) => value.replace(/\\/g, "/").replace(/\/$/, "").toLowerCase();
        if (normalize(path) !== normalize(parent + "/初始引导")) throw new Error("请选择「初始引导」文件夹，再继续入门引导");
        await projectCanvasCallbacks.flush?.();
        await api.importFolder(path, activeProjectId);
      }
      const id = await folderConnections.connect(path, activeProjectId);
      const knownFolders = catalogCache.entries<FolderConnection[]>("folders:").flatMap(([, { value }]) => value);
      const rootId = knownFolders.find(folder => folder.id === id)?.root_id ?? id;
      if (knownFolders.some(folder => folder.id === rootId && !folder.available)) markConnectionAvailable(rootId);
      else invalidateCatalog();
      const current = useStore.getState();
      if (current.activeProjectId === activeProjectId && current.projectRouteRevision === routeRevision && !current.projectRoutePending) {
        navigateConnectedFolder(id, pane?.id, pane?.mode ?? useLocalFileMode);
      }
      completeLesson();
      return "已建立连接，正在读取素材";
    });
  }

  return (
    <header ref={toolbarRef} className={`app-topbar is-search-hidden${canvasMode ? " canvas-tactical" : " is-library"}${tactical ? " library-tactical" : ""}${homeNavigation ? " has-home-navigation" : ""}${exploring ? " is-exploring" : ""}${localFilesOpen ? " is-global-materials" : ""}`} aria-busy={busy}>
      <div className="app-topbar-leading">
        {canvasMode && <div className="canvas-pane-controls" role="group" aria-label="画板分屏">
          <button type="button" className="app-button-dark"
            aria-label={canvasLibraryOpen ? "收起素材库" : "打开素材库"} title={canvasLibraryOpen ? "收起素材库" : "打开素材库"}
            aria-expanded={canvasLibraryOpen} disabled={projectRoutePending} onClick={toggleCanvasLibrary}>
            <Images size={15} aria-hidden="true"/><span className="app-topbar-button-label">素材库</span>
          </button>
          {onExplore && <button type="button" data-tour="explore" className="app-button-dark"
            aria-controls="explore-browser-panel" aria-pressed={exploring} disabled={projectRoutePending} onClick={onExplore} title="探索">
            <Compass size={15} aria-hidden="true"/><span className="app-topbar-button-label">探索</span>
          </button>}
        </div>}
        {showLibraryActions && (!canvasMode || canvasLibraryOpen) && <div className="app-topbar-import">
          <button type="button" data-import-trigger data-tour="import-folder" onClick={connectFolder} disabled={busy}
            className="app-button-dark disabled:opacity-50" aria-label={busy ? "连接中" : "建立连接"} title="建立连接">
            {busy ? <LoaderCircle size={15} className="animate-spin" /> : <Link2 size={15} />}
            <span className="app-topbar-button-label">{busy ? "连接中" : "建立连接"}</span>
          </button>
        </div>}
        <QuickTransfer showTrigger={showLibraryActions} canvasMode={canvasMode} activeProjectId={activeProjectId} />
        {canvasMode && (
          <button
            type="button"
            className="app-button-dark canvas-mode-toggle is-active"
            title="返回主页"
            aria-label="返回主页"
            disabled={projectRoutePending}
            onClick={() => onCanvasModeChange(false)}
          >
            <ArrowLeft size={15} />
            <span className="app-topbar-button-label">返回主页</span>
          </button>
        )}
      </div>

      {homeNavigation && <nav aria-label="首页" className="home-page-navigation">
        <button type="button" aria-current={!canvasMode && homeView === "library" ? "page" : undefined} disabled={projectRoutePending} onClick={() => changeHomeView("library")}>
          <Images size={15} aria-hidden="true"/><span>素材库</span>
        </button>
        <button type="button" data-tour="new-creation" aria-current={!canvasMode && homeView === "projects" ? "page" : undefined} disabled={projectRoutePending} onClick={() => changeHomeView("projects")}>
          <LayoutDashboard size={15} aria-hidden="true"/><span>项目</span>
        </button>
        <button type="button" data-tour="explore" aria-current={homeView === "explore" ? "page" : undefined} disabled={projectRoutePending} onClick={() => changeHomeView("explore")}>
          <Compass size={15} aria-hidden="true"/><span>探索</span>
        </button>
      </nav>}

      <div className="app-topbar-actions" aria-label="视图与账号">
        {!localFilesOpen && (canvasMode || homeView === "library") && <div className="app-topbar-view-controls" role="group" aria-label="素材视图">
          <GeneratedImageFilter />
          <MediaTypeFilter />

        </div>}
        <ScreenshotMenu />
        <SidebarAccount placement="topbar" />
      </div>
      {collectedNotice && (
        <button
          onClick={showCollectedAsset}
          className="toolbar-import-notice absolute right-4 top-[calc(100%+22px)] z-50 max-w-72 truncate rounded-full border border-lime/25 bg-panel px-3 py-2 text-xs text-lime shadow-panel hover:bg-panel2"
          title={`已采集：${collectedNotice}。点击回到总库查看。`}
        >
          已采集「{collectedNotice}」 · 查看
        </button>
      )}
      {busy && <div className="app-progress-line" aria-hidden="true" />}
    </header>
  );
}
