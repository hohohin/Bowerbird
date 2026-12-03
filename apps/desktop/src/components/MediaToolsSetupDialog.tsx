import { useEffect, useRef, useSyncExternalStore } from "react";
import { cancelMediaTools, retryMediaTools, useMediaTools } from "../lib/mediaTools";
import { PortalTargetContext } from "../lib/portalTarget";
import { ModalShell } from "./ModalShell";
import "./MediaToolsSetupDialog.css";

function watchFullscreen(listener: () => void) {
  document.addEventListener("fullscreenchange", listener);
  return () => document.removeEventListener("fullscreenchange", listener);
}

export function MediaToolsSetupDialog() {
  const { open, reason, phase, downloadedBytes, totalBytes, message, error } = useMediaTools();
  const retry = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const fullscreen = useSyncExternalStore(watchFullscreen, () => document.fullscreenElement);
  const failed = phase === "error";
  const cancelling = phase === "cancelling";
  useEffect(() => {
    if (open && failed) retry.current?.focus({ preventScroll: true });
  }, [open, failed]);
  if (!open) return null;
  const percent = totalBytes > 0 ? Math.min(100, Math.floor(100 * downloadedBytes / totalBytes)) : 0;
  const close = () => void cancelMediaTools();

  return (
    <PortalTargetContext.Provider value={fullscreen instanceof HTMLElement ? fullscreen : null}>
      <ModalShell
        key={fullscreen ? "fullscreen" : "window"}
        title="准备视频处理组件"
        width="sm"
        className="media-tools-setup"
        description={`首次使用${reason}，需要准备视频处理组件。完成后将自动继续。`}
        showCloseButton={false}
        preventClose={cancelling}
        onClose={close}
        footer={<>
          <button ref={cancel} type="button" className="app-modal-button" disabled={cancelling} onClick={close}>
            {cancelling ? "正在取消" : "取消"}
          </button>
          {failed && <button
            ref={retry}
            type="button"
            className="app-modal-button is-primary"
            onClick={() => {
              void retryMediaTools();
              cancel.current?.focus({ preventScroll: true });
            }}
          >重试</button>}
        </>}
      >
        {failed ? <p className="media-tools-setup-error" role="alert">{error}</p> : <>
          <div className="media-tools-setup-summary">
            <span role="status">{message}</span>
            {totalBytes > 0 && <span>{percent}%</span>}
          </div>
          <div
            className="media-tools-setup-track"
            role="progressbar"
            aria-label="组件下载进度"
            aria-valuenow={totalBytes > 0 ? percent : undefined}
          >
            <div className="media-tools-setup-fill" style={{ transform: `scaleX(${percent / 100})` }} />
          </div>
          {totalBytes > 0 && <p className="media-tools-setup-size">
            {(downloadedBytes / 1_000_000).toFixed(1)} / {(totalBytes / 1_000_000).toFixed(1)} MB
          </p>}
        </>}
      </ModalShell>
    </PortalTargetContext.Provider>
  );
}
