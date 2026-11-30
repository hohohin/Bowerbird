import { LoaderCircle, Magnet, Maximize2, Minus, Plus, Redo2, Undo2 } from "lucide-react";
import type { RefObject } from "react";
import { notifyError } from "../../lib/notify";
import type { useImeGuard } from "../../lib/useImeGuard";
import { userErrorMessage } from "../../lib/userError";
import type { ActiveCanvasState } from "./canvasWorkspaceHelpers";

interface CanvasWorkspaceHeaderProps {
  activeCanvas: Pick<ActiveCanvasState, "id" | "title">;
  activeCanvasRef: { readonly current: ActiveCanvasState };
  replaceActive: (draft: ActiveCanvasState) => void;
  commitProjectTitle: () => void;
  cancelProjectTitle: () => void;
  titleIme: ReturnType<typeof useImeGuard>;
  boardOpen: boolean;
  genEditing: string | null;
  selectedCanvasNodeIds: ReadonlySet<string>;
  opening: boolean;
  savingVisible: boolean;
  loading: boolean;
  currentWorkflowEntry: { error: string | null; retry: () => void } | null;
  workflow: { readonly ready: boolean; readonly error: string | null } | null;
  error: string | null;
  writeFailed: boolean;
  retryPendingWrites: () => Promise<void>;
  canUndo: boolean;
  canRedo: boolean;
  undoCanvasAction: () => boolean;
  redoCanvasAction: () => boolean;
  snapEnabled: boolean;
  toggleCanvasSnap: () => void;
  middleWheelZoomActive: boolean;
  stageRef: RefObject<HTMLDivElement>;
  zoomRef: { readonly current: number };
  zoomLabelRef: RefObject<HTMLSpanElement>;
  zoomAround: (clientX: number, clientY: number, requested: number) => void;
  fitCanvas: () => void;
  resetCanvasZoom: () => void;
}

export function CanvasWorkspaceHeader({
  activeCanvas, activeCanvasRef, replaceActive, commitProjectTitle, cancelProjectTitle, titleIme,
  boardOpen, genEditing, selectedCanvasNodeIds, opening, savingVisible, loading,
  currentWorkflowEntry, workflow, error, writeFailed, retryPendingWrites,
  canUndo, canRedo, undoCanvasAction, redoCanvasAction, snapEnabled, toggleCanvasSnap,
  middleWheelZoomActive, stageRef, zoomRef, zoomLabelRef, zoomAround, fitCanvas, resetCanvasZoom,
}: CanvasWorkspaceHeaderProps) {
  return (
    <div className="canvas-board-toolbar">
      <div>
        <span className="canvas-board-title-field" data-title={activeCanvas.title || " "}>
          <input
            className="canvas-board-title"
            aria-label="项目名称"
            title="点击重命名项目"
            value={activeCanvas.title}
            onFocus={(event) => event.currentTarget.select()}
            onChange={(event) => {
              const draft = activeCanvasRef.current;
              draft.title = event.target.value;
              replaceActive(draft);
            }}
            onBlur={commitProjectTitle}
            onCompositionStart={titleIme.onCompositionStart}
            onCompositionEnd={titleIme.onCompositionEnd}
            onKeyDown={(event) => {
              if (titleIme.isComposing(event.nativeEvent)) { event.stopPropagation(); return; }
              if (event.key === "Enter") event.currentTarget.blur();
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                cancelProjectTitle();
                event.currentTarget.blur();
              }
            }}
          />
        </span>
        <span className="canvas-toolbar-divider" aria-hidden="true" />
        <div className="canvas-history-controls" role="group" aria-label="画板编辑历史">
          <button type="button" title="撤销（Ctrl / ⌘ Z）" aria-label="撤销画布操作" disabled={!canUndo}
            onPointerDown={event => event.preventDefault()} onClick={undoCanvasAction}><Undo2 size={14} /></button>
          <button type="button" title="重做（Ctrl / ⌘ Shift Z）" aria-label="重做画布操作" disabled={!canRedo}
            onPointerDown={event => event.preventDefault()} onClick={redoCanvasAction}><Redo2 size={14} /></button>
        </div>
        <span className="canvas-toolbar-divider" aria-hidden="true" />
        <small className="canvas-board-mode" title={boardOpen || genEditing ? undefined : "双指滑动或按住空格加左键平移"}>
          {boardOpen || genEditing ? "创作模式 · 点击素材加入创作" : "中键拖动平移 · 单击中键后滚轮缩放"}
        </small>
        {selectedCanvasNodeIds.size > 0 && (
          <small className="canvas-selection-count">
            已选择 {selectedCanvasNodeIds.size} 项 · 拖动可整体移动
          </small>
        )}
        <small className={`canvas-save-state${!opening && savingVisible ? " is-visible" : ""}`} aria-hidden={opening || !savingVisible}>
          <LoaderCircle size={12} /> 保存中
        </small>
        {!loading && currentWorkflowEntry?.error !== null && (currentWorkflowEntry?.error
          ? <small className="canvas-save-error" role="alert">{workflow?.ready && workflow.error ? "工作流保存失败" : "工作流加载失败"}
              <button type="button" className="ml-2 underline" onClick={currentWorkflowEntry.retry}>{workflow?.ready && workflow.error ? "重试保存工作流" : "重新加载工作流"}</button></small>
          : <small className="canvas-save-state is-visible" role="status">正在加载工作流…</small>)}
        {error && <small className="canvas-save-error" title={userErrorMessage(error, "画板未能保存，请重试保存。")}>保存失败，修改仍保留在当前画面
          {writeFailed && <button type="button" className="ml-2 underline" onClick={() => { void retryPendingWrites().catch(error => notifyError(error, "画板保存失败")); }}>重试保存画板</button>}
        </small>}
      </div>
      <div className="canvas-zoom-controls" role="toolbar" aria-label="画板控制">
        <button type="button" title="磁吸 N" aria-label="吸附对齐" aria-keyshortcuts="N" data-canvas-control="snap"
          aria-pressed={snapEnabled} onClick={toggleCanvasSnap}><Magnet size={14} /></button>
        <span className="canvas-toolbar-divider" aria-hidden="true" />
        <button
          type="button"
          title="缩小"
          aria-label="缩小"
          onClick={() => {
            const rect = stageRef.current?.getBoundingClientRect();
            if (rect) zoomAround(rect.left + rect.width / 2, rect.top + rect.height / 2, zoomRef.current - 0.15);
          }}
        >
          <Minus size={14} />
        </button>
        <button type="button" className={middleWheelZoomActive ? "is-active" : undefined}
          title="重置缩放到 100%（Shift+0）" aria-label="重置缩放到 100%" aria-keyshortcuts="Shift+0"
          onClick={resetCanvasZoom} style={{ width: 44, fontSize: 10 }}>
          <span ref={zoomLabelRef}>{Math.round(zoomRef.current * 100)}%</span>
        </button>
        <button
          type="button"
          title="放大"
          aria-label="放大"
          onClick={() => {
            const rect = stageRef.current?.getBoundingClientRect();
            if (rect) zoomAround(rect.left + rect.width / 2, rect.top + rect.height / 2, zoomRef.current + 0.15);
          }}
        >
          <Plus size={14} />
        </button>
        <button type="button" title="适应内容（Shift+1），适应选中项（Shift+2）" aria-label="适应内容" aria-keyshortcuts="Shift+1" onClick={fitCanvas}>
          <Maximize2 size={14} />
        </button>
        <div className="canvas-wheel-zoom-status" role="status">{middleWheelZoomActive && "滚轮缩放中 · 中键或 Esc 退出"}</div>
      </div>
    </div>
  );
}

export function CanvasWorkspaceLoadFailure({
  error,
  onRetry,
  onExit,
}: {
  error: string | null;
  onRetry: () => void;
  onExit?: () => void;
}) {
  return (
    <div className="canvas-load-failure" role="alert">
      <div className="canvas-load-failure-card">
        <span className="panel-kicker">项目画板</span>
        <h2>未能载入项目</h2>
        <p>为避免把暂时读取失败误当成空画板，编辑功能已暂停。原项目数据没有被覆盖。</p>
        {error && <p>{userErrorMessage(error, "画板暂时无法加载，请重新打开项目。")}</p>}
        <div>
          <button type="button" className="app-button-primary" onClick={onRetry}>
            重试载入
          </button>
          {onExit && (
            <button type="button" className="app-button-secondary" onClick={onExit}>
              返回主页
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
