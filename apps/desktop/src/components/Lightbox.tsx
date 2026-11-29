import { isVideoPath } from "../lib/videoGeneration";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { usePortalTarget } from "../lib/portalTarget";
import { convertFileSrc } from "@tauri-apps/api/core";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { useImageZoom } from "../lib/useImageZoom";
import { useCompatibleImagePath } from "../lib/useCompatibleImagePath";
import { VideoPlayer } from "./VideoPlayer";
import type { VideoFrame } from "../lib/videoFrame";
import type { SaveVideoTrim } from "../lib/videoTrim";

function LightboxImage({ source, index }: { source: string; index: number }) {
  const [failed, setFailed] = useState(false);
  const imagePath = useCompatibleImagePath(source, () => setFailed(true));
  const zoom = useImageZoom(failed ? undefined : imagePath);

  if (failed || !source) return <p role="status" className="text-sm text-white">图片加载失败，请检查原文件是否可访问。</p>;
  if (!imagePath) return <p role="status" className="text-sm text-white">正在转换图片格式…</p>;

  return <img
    ref={zoom.imgRef}
    src={convertFileSrc(imagePath)}
    alt={`预览图 ${index + 1}`}
    draggable={false}
    onClick={event => event.stopPropagation()}
    onError={() => setFailed(true)}
    onMouseDown={zoom.onMouseDown}
    onDoubleClick={event => {
      event.stopPropagation();
      zoom.onDoubleClick(event);
    }}
    className="max-h-[92vh] max-w-[92vw] select-none object-contain"
    style={zoom.style}
  />;
}

/**
 * 图片放大查看器（全屏遮罩）。
 * 关闭：点背景 / Esc / ✕；多图 ←/→ 切换。
 */
export function Lightbox({
  images,
  index,
  onClose,
  onIndexChange,
  onAddVideoFrame,
  onAddFrameToCanvas,
  onSaveVideoTrim,
  videoFrameTarget,
  videoSourceKey,
}: {
  images: string[];
  index: number;
  onClose: () => void;
  onIndexChange: (i: number) => void;
  onAddVideoFrame?: (frame: VideoFrame) => Promise<void>;
  onAddFrameToCanvas?: (frame: VideoFrame) => Promise<void>;
  onSaveVideoTrim?: SaveVideoTrim;
  videoFrameTarget?: "canvas" | "reference" | "library";
  videoSourceKey?: string;
}) {
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const backdropPress = useRef<{ x: number; y: number } | null>(null);
  const portalTarget = usePortalTarget();
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const frame = requestAnimationFrame(() => closeButtonRef.current?.focus({ preventScroll: true }));
    return () => {
      cancelAnimationFrame(frame);
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.target instanceof Element && e.target.closest('[role="combobox"][aria-expanded="true"], [role="listbox"], [role="menu"], [aria-haspopup="menu"][aria-expanded="true"]')) return;
      if (e.key !== "Escape" && e.target instanceof Element && e.target.closest('[role="slider"], input, textarea, select')) return;
      // Video arrows belong to time seeking; previous/next media keep explicit buttons.
      if (isVideoPath(images[index]) && e.key !== "Escape") return;
      if (e.key === "Escape" && document.fullscreenElement) return;
      if (["Escape", "ArrowLeft", "ArrowRight"].includes(e.key)) e.stopPropagation();
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        onIndexChange(Math.max(0, index - 1));
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        onIndexChange(Math.min(images.length - 1, index + 1));
      }
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [images.length, index, onClose, onIndexChange]);

  const source = images[index];
  const multi = images.length > 1;

  // Portal escapes the preview's clipping parents while respecting an embedded workspace.
  // 确保 fixed 全屏遮罩不受任何祖先层叠上下文/transform 影响，一定盖住整屏。
  return createPortal(
    <div
      className="media-lightbox fixed inset-0 z-[90] flex items-center justify-center bg-black/90"
      onPointerDownCapture={event => {
        backdropPress.current = event.isPrimary && event.button === 0 && event.target === event.currentTarget
          ? { x: event.clientX, y: event.clientY } : null;
      }}
      onPointerMoveCapture={event => {
        const start = backdropPress.current;
        if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) >= 4) backdropPress.current = null;
      }}
      onPointerCancelCapture={() => { backdropPress.current = null; }}
      onClick={event => {
        const start = backdropPress.current;
        backdropPress.current = null;
        if (event.target === event.currentTarget && start && Math.hypot(event.clientX - start.x, event.clientY - start.y) < 4) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-label={`媒体预览，${index + 1} / ${images.length}`}
      onKeyDown={event => {
        event.stopPropagation();
        if (event.key !== "Tab") return;
        const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex="0"]'))
          .filter(item => item.getClientRects().length && !item.closest('[inert], [aria-hidden="true"]'));
        const first = items[0], last = items[items.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }}
    >
      {isVideoPath(source) ? <VideoPlayer key={`${source}:${videoSourceKey ?? ""}`} path={source} sourceKey={videoSourceKey} frameTarget={videoFrameTarget} onAddFrame={onAddVideoFrame} onAddFrameToCanvas={onAddFrameToCanvas} onSaveTrim={onSaveVideoTrim} />
        : <LightboxImage key={source} source={source} index={index} />}
      <button
        ref={closeButtonRef}
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
        className="absolute right-3 top-3 z-10 flex h-8 w-8 items-center justify-center rounded-full bg-white/10 text-lg text-white hover:bg-white/20"
        title="关闭（Esc）"
        aria-label="关闭预览"
      >
        <X size={18} aria-hidden="true" />
      </button>
      {multi && (
        <>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onIndexChange(Math.max(0, index - 1));
            }}
            disabled={index === 0}
            className="absolute left-3 top-1/2 z-10 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full bg-white/10 text-xl text-white hover:bg-white/20 disabled:opacity-20"
            title="上一张（←）"
            aria-label="上一张"
          >
            <ChevronLeft size={22} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onIndexChange(Math.min(images.length - 1, index + 1));
            }}
            disabled={index === images.length - 1}
            className="absolute right-3 top-1/2 z-10 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full bg-white/10 text-xl text-white hover:bg-white/20 disabled:opacity-20"
            title="下一张（→）"
            aria-label="下一张"
          >
            <ChevronRight size={22} aria-hidden="true" />
          </button>
          <div className="media-lightbox-count absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full bg-black/60 px-3 py-1 text-xs tabular-nums text-white">
            {index + 1} / {images.length}
          </div>
        </>
      )}
    </div>,
    portalTarget
  );
}
