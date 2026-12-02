import { VideoTrimTimeline } from "./VideoTrimTimeline";
import { TacticalSelect } from "./TacticalSelect";
import { VideoExportMenu } from "./VideoExportMenu";
import { ConfirmDialog } from "./ConfirmDialog";
import { createVideoAudioExport } from "../lib/videoAudio";
import { useStore } from "../store";
import { userErrorMessage } from "../lib/userError";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import { PortalTargetContext, usePortalTarget } from "../lib/portalTarget";
import { isEditableKeyTarget, isImeKeyEvent } from "../lib/isEditableKeyTarget";
import { convertFileSrc } from "@tauri-apps/api/core";
import { ImagePlus, Music2, Maximize, Minimize, Pause, Play, Scissors, Volume2, VolumeX } from "lucide-react";
import { api } from "../lib/api";
import type { SaveVideoTrim } from "../lib/videoTrim";
import { captureVideoFrame, invalidateVideoStrip, loadVideoStrip, seekVideoLastFrame, videoTime, type VideoFrame } from "../lib/videoFrame";
import "./VideoPlayer.css";

const SEEK_EPSILON = 0.001;
const SEEK_FALLBACK_MS = 180;

export function VideoPlayer({ path, sourceKey, seekRequest, onMediaElement, onAddFrame, onAddFrameToCanvas, onReferenceFrame, onSaveTrim, embedded = false, fitContainer = false, showTrim = !embedded, frameTarget = "canvas" }: { path: string; sourceKey?: string; onMediaElement?: (element: HTMLVideoElement | null) => void; seekRequest?: { time: number; revision: number }; onAddFrame?: (frame: VideoFrame) => Promise<void>; onAddFrameToCanvas?: (frame: VideoFrame) => Promise<void>; onReferenceFrame?: (frame: VideoFrame) => Promise<void>; onSaveTrim?: SaveVideoTrim; embedded?: boolean; fitContainer?: boolean; showTrim?: boolean; frameTarget?: "canvas" | "reference" | "library" }) {
  const playerRef = useRef<HTMLElement>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const attachVideo = useCallback((element: HTMLVideoElement | null) => {
    videoRef.current = element;
    onMediaElement?.(element);
  }, [onMediaElement]);
  const drag = useRef<{ id: number; time: number; target: HTMLDivElement } | null>(null);
  const pendingSeekRef = useRef<number | null>(null);
  const scrubbingRef = useRef(false);
  const seekFallbackTimerRef = useRef<number | null>(null);
  const savingRef = useRef(false);
  const [duration, setDuration] = useState(0);
  const [time, setTime] = useState(0);
  const [hoverTime, setHoverTime] = useState<number | null>(null);
  const [buffered, setBuffered] = useState<{ start: number; end: number }[]>([]);
  const [paused, setPaused] = useState(true);
  const [readySource, setReadySource] = useState<string | null>(null);
  const [seeking, setSeeking] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [speed, setSpeed] = useState(1);
  const [fullscreen, setFullscreen] = useState(false);
  const [buffering, setBuffering] = useState(false);
  const [playbackFailure, setPlaybackFailure] = useState<{ message: string; diagnostic: string } | null>(null);
  const [reload, setReload] = useState(0);
  const retryTime = useRef(0);
  const [savingTarget, setSavingTarget] = useState<"current" | "last" | "canvas" | "copy" | "overwrite" | "reference" | "audio" | null>(null);
  const projectId = useStore(state => state.activeProjectId);
  const audioExports = useRef(new Map<string, () => Promise<void>>());
  const [savedAudioTargets, setSavedAudioTargets] = useState<string[]>([]);
  const saving = savingTarget !== null;
  const [savedLastFrame, setSavedLastFrame] = useState(false);
  const [savedTime, setSavedTime] = useState<number | null>(null);
  const [savedCanvasTime, setSavedCanvasTime] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [strip, setStrip] = useState<{ key: string; images: string[] }>({ key: "", images: [] });
  const [trimming, setTrimming] = useState(false);
  const [confirmingOverwrite, setConfirmingOverwrite] = useState(false);
  const [confirmationHost, setConfirmationHost] = useState<HTMLDivElement | null>(null);
  const overwriteDialogHostId = useId();
  const portalTarget = usePortalTarget();
  const [inPoint, setInPoint] = useState(0);
  const [outPoint, setOutPoint] = useState(0);
  const [savedMessage, setSavedMessage] = useState("");
  const [revision, setRevision] = useState(0);
  const trimRestoreRef = useRef<{ start: number; end: number } | null>(null);
  const fileSrc = convertFileSrc(path);
  const mediaRevision = [sourceKey, revision || ""].filter(Boolean).join(":");
  const src = fileSrc + (mediaRevision ? `${fileSrc.includes("?") ? "&" : "?"}media=${encodeURIComponent(mediaRevision)}` : "");
  const ready = readySource === src;
  const trimChanged = duration > 0 && (inPoint > 0 || outPoint < duration) && outPoint > inPoint;
  const stripKey = `${src}|${duration}`;
  const thumbnails = strip.key === stripKey ? strip.images : [];
  const progress = duration > 0 ? time / duration : 0;

  const clearSeekFallback = useCallback(() => {
    if (seekFallbackTimerRef.current !== null) window.clearTimeout(seekFallbackTimerRef.current);
    seekFallbackTimerRef.current = null;
  }, []);
  const clearScrub = useCallback(() => {
    clearSeekFallback();
    pendingSeekRef.current = null;
    scrubbingRef.current = false;
    drag.current = null;
  }, [clearSeekFallback]);

  const settleSeek = useCallback(function settleSeek(video: HTMLVideoElement) {
    clearSeekFallback();
    if (videoRef.current !== video) return;
    if (video.seeking) setSeeking(true);
    else {
      const next = pendingSeekRef.current;
      pendingSeekRef.current = null;
      if (next === null || Math.abs(video.currentTime - next) <= SEEK_EPSILON) {
        setSeeking(false);
        if (!scrubbingRef.current) setTime(video.currentTime);
        return;
      }
      setSeeking(true);
      if (scrubbingRef.current && typeof video.fastSeek === "function") video.fastSeek(next);
      else video.currentTime = next;
    }
    // Poll if a WebView drops seeked. Leave the decoder alone while it is busy.
    seekFallbackTimerRef.current = window.setTimeout(() => settleSeek(video), SEEK_FALLBACK_MS);
  }, [clearSeekFallback]);

  const queueSeek = useCallback((video: HTMLVideoElement, next: number) => {
    if (!video.paused) video.pause();
    setTime(next);
    pendingSeekRef.current = next;
    if (!video.seeking || seekFallbackTimerRef.current === null) settleSeek(video);
  }, [settleSeek]);

  const seek = useCallback((value: number) => {
    const video = videoRef.current;
    if (!video || !ready || !duration || !Number.isFinite(value) || savingRef.current) return;
    queueSeek(video, Math.max(0, Math.min(duration, value)));
  }, [duration, ready, queueSeek]);

  function beginScrub() {
    scrubbingRef.current = true;
    setDragging(true);
    videoRef.current?.pause();
  }

  function scrubSeek(value: number) {
    if (scrubbingRef.current) seek(value);
  }

  const finishScrub = useCallback((value: number) => {
    if (!scrubbingRef.current) return;
    scrubbingRef.current = false;
    setDragging(false);
    seek(value);
  }, [seek]);

  useEffect(() => {
    const cancel = () => {
      const current = drag.current;
      if (current) {
        drag.current = null;
        finishScrub(current.time);
        if (current.target.hasPointerCapture(current.id)) current.target.releasePointerCapture(current.id);
      }
      setHoverTime(null);
    };
    const hidden = () => { if (document.hidden) cancel(); };
    window.addEventListener("blur", cancel);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("blur", cancel);
      document.removeEventListener("visibilitychange", hidden);
    };
  }, [finishScrub]);

  useEffect(() => {
    if (!trimming || duration <= 0 || !ready || dragging) return;
    return loadVideoStrip(src, duration, (index, url) => {
      setStrip(previous => {
        const images = previous.key === stripKey ? [...previous.images] : [];
        images[index] = url;
        return { key: stripKey, images };
      });
    });
  }, [src, duration, ready, dragging, trimming, stripKey]);
  useLayoutEffect(() => {
    const video = videoRef.current;
    setReadySource(null); setSeeking(false); setDragging(false); setPaused(true);
    setBuffering(false); setPlaybackFailure(null); setTime(0); setDuration(0); setHoverTime(null); setBuffered([]);
    retryTime.current = 0;
    // StrictMode and Fast Refresh replay cleanup/setup on the same DOM node.
    // Restore the source that cleanup removed so the opened preview loads its first frame.
    if (video && video.getAttribute("src") !== src) video.src = src;
    return () => { clearScrub(); video?.pause(); video?.removeAttribute("src"); video?.load(); };
  }, [src, clearScrub]);
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !seekRequest || !Number.isFinite(seekRequest.time)) return;
    const seekRequestedTime = () => {
      if (Number.isFinite(video.duration) && video.duration > 0) {
        queueSeek(video, Math.max(0, Math.min(seekRequest.time, video.duration - SEEK_EPSILON)));
      }
    };
    if (video.readyState >= 1) seekRequestedTime();
    else video.addEventListener("loadedmetadata", seekRequestedTime, { once: true });
    return () => video.removeEventListener("loadedmetadata", seekRequestedTime);
  }, [src, seekRequest, queueSeek]);
  useEffect(() => {
    const video = videoRef.current;
    if (video) { video.volume = volume; video.playbackRate = speed; }
  }, [volume, speed, src]);
  useEffect(() => {
    const update = () => setFullscreen(document.fullscreenElement === playerRef.current);
    document.addEventListener("fullscreenchange", update);
    return () => document.removeEventListener("fullscreenchange", update);
  }, []);
  const failPlayback = useCallback((message: string, cause?: unknown) => {
    const video = videoRef.current;
    setBuffering(false);
    setPlaybackFailure({ message, diagnostic: JSON.stringify({ path, code: video?.error?.code,
      message: video?.error?.message, cause: cause instanceof Error ? cause.message : cause,
      readyState: video?.readyState, networkState: video?.networkState }, null, 2) });
  }, [path]);
  useEffect(() => {
    if ((ready && !buffering) || playbackFailure || saving) return;
    const timeout = window.setTimeout(() => failPlayback("视频加载等待过久，请重新加载或检查原文件是否可访问。", "media load timed out"), 15000);
    return () => clearTimeout(timeout);
  }, [src, reload, ready, buffering, playbackFailure, saving, failPlayback]);

  function retryPlayback() {
    const video = videoRef.current;
    if (!video || savingRef.current) return;
    retryTime.current = pendingSeekRef.current ?? video.currentTime;
    clearScrub();
    video.pause(); setReadySource(null); setSeeking(false); setDragging(false); setHoverTime(null); setBuffered([]);
    setBuffering(false); setPlaybackFailure(null); setError("");
    setReload(value => value + 1); video.load();
  }
  async function toggleFullscreen() {
    try {
      if (document.fullscreenElement === playerRef.current) await document.exitFullscreen();
      else await playerRef.current?.requestFullscreen();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  }

  const togglePlay = useCallback(async () => {
    const video = videoRef.current;
    if (!video || savingRef.current || scrubbingRef.current) return;
    setError("");
    if (!video.paused) video.pause();
    else {
      const position = pendingSeekRef.current ?? video.currentTime;
      if (trimming && (position < inPoint || position >= outPoint)) queueSeek(video, inPoint);
      try { await video.play(); } catch (cause) { failPlayback("视频暂时无法播放，请重新加载后再试。", cause); }
    }
  }, [trimming, inPoint, outPoint, failPlayback, queueSeek]);
  const stopAtOutPoint = useCallback((video: HTMLVideoElement) => {
    if (!trimming || video.currentTime < outPoint) return false;
    queueSeek(video, outPoint);
    return true;
  }, [trimming, outPoint, queueSeek]);
  useEffect(() => {
    const video = videoRef.current;
    if (!video || paused || dragging || !ready) return;
    let frame: number;
    const tick = () => {
      if (video.paused || scrubbingRef.current) return;
      if (!video.seeking && seekFallbackTimerRef.current === null) {
        if (stopAtOutPoint(video)) return;
        setTime(video.currentTime);
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [src, paused, dragging, ready, stopAtOutPoint]);

  const seekWithKey = useCallback((event: { key: string; shiftKey: boolean }) => {
    if (scrubbingRef.current) return;
    const position = pendingSeekRef.current ?? videoRef.current?.currentTime ?? 0;
    seek(event.key === "Home" ? 0 : event.key === "End" ? duration : position + (event.key === "ArrowLeft" ? -1 : 1) * (event.shiftKey ? 0.01 : 0.1));
  }, [duration, seek]);
  useEffect(() => {
    function onPlaybackKey(event: KeyboardEvent) {
      if (confirmingOverwrite || savingTarget === "overwrite") return;
      const space = event.code === "Space";
      if ((!space && !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) || event.ctrlKey || event.metaKey || event.altKey || isEditableKeyTarget(event)) return;
      const target = event.target;
      if (target instanceof Element) {
        if (target.closest('[role="listbox"], [role="menu"]')) return;
        const modal = target.closest(".app-modal-backdrop");
        if (modal && modal !== playerRef.current?.closest(".app-modal-backdrop")) return;
      }
      if (embedded && (!(target instanceof HTMLElement) || !videoRef.current?.closest(".video-player")?.contains(target))) return;
      if (!space && target instanceof Element && target.closest('[role="slider"]')) return;
      const topDialog = Array.from(document.querySelectorAll('[role="dialog"][aria-modal="true"]'))
        .reverse().find(dialog => dialog.getClientRects().length > 0 && getComputedStyle(dialog).visibility === "visible");
      if (topDialog && !topDialog.contains(playerRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.type !== "keydown") return;
      if (space) { if (!event.repeat) void togglePlay(); }
      else seekWithKey(event);
    }
    window.addEventListener("keydown", onPlaybackKey, true);
    window.addEventListener("keyup", onPlaybackKey, true);
    return () => {
      window.removeEventListener("keydown", onPlaybackKey, true);
      window.removeEventListener("keyup", onPlaybackKey, true);
    };
  }, [togglePlay, embedded, seekWithKey, confirmingOverwrite, savingTarget]);

  useLayoutEffect(() => {
    // Lightbox captures Escape and stops Tab before the shared modal's bubble listener.
    // A fullscreen dialog also needs to keep these keys inside the player.
    const player = playerRef.current;
    if (!player) return;
    function onPreviewKey(event: KeyboardEvent) {
      if (isImeKeyEvent(event) || !(player?.closest(".media-lightbox") || document.fullscreenElement === player)) return;
      const dialog = document.getElementById(overwriteDialogHostId)?.querySelector('[role="dialog"]');
      const active = document.activeElement;
      if (!dialog || !dialog.contains(active)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!event.repeat) setConfirmingOverwrite(false);
      } else if (event.key === "Tab") {
        const buttons = dialog.querySelectorAll<HTMLButtonElement>("button:not(:disabled)");
        const first = buttons[0], last = buttons[buttons.length - 1];
        if (event.shiftKey ? active !== first : active !== last) return;
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    }
    window.addEventListener("keydown", onPreviewKey, true);
    return () => window.removeEventListener("keydown", onPreviewKey, true);
  }, [overwriteDialogHostId]);
  function timeAtPointer(event: PointerEvent<HTMLDivElement>) {
    const { left, width } = event.currentTarget.getBoundingClientRect();
    return Math.max(0, Math.min(1, (event.clientX - left) / width)) * duration;
  }

  function endDrag(event: PointerEvent<HTMLDivElement>, cancelled = false) {
    const current = drag.current;
    if (!current || current.id !== event.pointerId) return;
    drag.current = null;
    const target = cancelled ? current.time : timeAtPointer(event);
    finishScrub(target);
    const bounds = event.currentTarget.getBoundingClientRect();
    setHoverTime(!cancelled && event.pointerType === "mouse" && event.clientX >= bounds.left && event.clientX <= bounds.right
      && event.clientY >= bounds.top && event.clientY <= bounds.bottom ? target : null);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }

  function updateBuffered(video: HTMLVideoElement) {
    const ranges = video.buffered;
    setBuffered(Array.from({ length: ranges.length }, (_, index) => ({ start: ranges.start(index), end: ranges.end(index) })));
  }
  async function addFrame(last = false, toCanvas = false) {
    const video = videoRef.current;
    const save = toCanvas ? onAddFrameToCanvas : onAddFrame;
    if (!video || !save || savingRef.current || (last && savedLastFrame)) return;
    savingRef.current = true;
    setSavingTarget(toCanvas ? "canvas" : last ? "last" : "current"); setError(""); setSavedMessage("");
    try {
      if (last) {
        await seekVideoLastFrame(video);
        if (videoRef.current !== video) return;
        setTime(video.currentTime);
      }
      const frame = captureVideoFrame(video, path);
      await save(frame);
      if (toCanvas) setSavedCanvasTime(frame.time); else setSavedTime(frame.time);
      if (last) setSavedLastFrame(true);
      setSavedMessage(last ? "尾帧已添加" : toCanvas || frameTarget === "canvas" ? "已添加到画板" : frameTarget === "library" ? "已保存到素材库" : "已选作参考图");
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { savingRef.current = false; setSavingTarget(null); }
  }

  async function exportAudio(target: "canvas" | "library") {
    if (savingRef.current) return;
    savingRef.current = true; setSavingTarget("audio"); setError(""); setSavedMessage("");
    videoRef.current?.pause();
    const key = `${src}:${target}`;
    let save = audioExports.current.get(key);
    if (!save) { save = createVideoAudioExport(path, target === "canvas" ? projectId : null, target); audioExports.current.set(key, save); }
    try { await save(); setSavedAudioTargets(previous => [...previous, key]); setSavedMessage(target === "canvas" ? "音轨已添加到画板" : "音轨已保存到素材库"); }
    catch (cause) { setError(String(cause)); }
    finally { savingRef.current = false; setSavingTarget(null); }
  }

  function changeTrim(edge: "in" | "out", value: number) {
    if (savingRef.current || !Number.isFinite(value)) return;
    const gap = Math.min(0.01, duration / 2);
    const next = edge === "in" ? Math.max(0, Math.min(outPoint - gap, value)) : Math.min(duration, Math.max(inPoint + gap, value));
    if (edge === "in") setInPoint(next); else setOutPoint(next);
    setSavedMessage(""); seek(next);
  }
  async function referenceFrame() {
    const video = videoRef.current;
    if (!video || !onReferenceFrame || savingRef.current || !video.paused || !ready || seeking || dragging) return;
    savingRef.current = true; setSavingTarget("reference"); setError("");
    try { await onReferenceFrame(captureVideoFrame(video, path)); setSavedMessage("已选作参考图"); }
    catch (cause) { setError(String(cause)); }
    finally { savingRef.current = false; setSavingTarget(null); }
  }
  async function saveTrim(overwrite: boolean) {
    const video = videoRef.current;
    if (!video || savingRef.current || scrubbingRef.current || !trimChanged) return;
    savingRef.current = true;
    setSavingTarget(overwrite ? "overwrite" : "copy"); setError(""); setSavedMessage("");
    video.pause();
    if (overwrite) {
      // Release both decoders before replacing a file held by the native WebView.
      clearScrub(); setSeeking(false);
      setReadySource(null);
      video.removeAttribute("src"); video.load();
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    }
    try {
      await (onSaveTrim ?? api.trimVideo)({ sourcePath: path, start: inPoint, end: outPoint, overwrite });
      setSavedMessage(overwrite ? "原视频已覆盖" : onSaveTrim ? "新视频已保存到画板" : "新视频已保存到素材库");
      if (overwrite) { invalidateVideoStrip(fileSrc); setSavedLastFrame(false); setSavedTime(null); setSavedCanvasTime(null); setTime(0); setStrip({ key: "", images: [] }); setTrimming(false); }
    } catch (cause) {
      if (overwrite) trimRestoreRef.current = { start: inPoint, end: outPoint };
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (overwrite) setRevision(value => value + 1);
      savingRef.current = false; setSavingTarget(null);
    }
  }

  return <><section ref={playerRef} className={`video-player${trimming ? " is-trimming" : ""}${fitContainer ? " is-contained" : embedded ? " is-embedded" : ""}`} aria-label="视频播放器" onClick={event => event.stopPropagation()}
    onPointerDown={event => event.stopPropagation()} tabIndex={0}>
    <div className="video-player-screen">
      <video ref={attachVideo} crossOrigin="anonymous" src={src} preload="auto" playsInline muted={muted}
        aria-label="视频画面" onClick={() => void togglePlay()}
        onLoadedMetadata={event => {
          const video = event.currentTarget;
          setDuration(Number.isFinite(video.duration) ? video.duration : 0);
          const restored = trimRestoreRef.current;
          setInPoint(restored && restored.start < video.duration ? restored.start : 0);
          setOutPoint(Number.isFinite(video.duration) ? Math.min(restored?.end ?? video.duration, video.duration) : 0);
          trimRestoreRef.current = null;
          video.volume = volume; video.playbackRate = speed;
          if (retryTime.current && video.duration > 0) {
            queueSeek(video, Math.min(retryTime.current, video.duration));
            retryTime.current = 0;
          }
        }}
        onLoadedData={event => { setReadySource(src); setPlaybackFailure(null); setBuffering(false); updateBuffered(event.currentTarget); }}
        onProgress={event => updateBuffered(event.currentTarget)} onPlay={() => setPaused(false)} onPause={() => setPaused(true)}
        onWaiting={() => setBuffering(true)} onStalled={() => setBuffering(true)} onCanPlay={() => setBuffering(false)} onPlaying={() => setBuffering(false)}
        onEnded={event => {
          setPaused(true);
          const video = event.currentTarget;
          if (scrubbingRef.current || pendingSeekRef.current !== null) return;
          if (trimming && video.currentTime > outPoint) queueSeek(video, outPoint);
          else setTime(video.currentTime);
        }} onSeeking={event => {
          if (event.currentTarget.seeking && seekFallbackTimerRef.current === null) settleSeek(event.currentTarget);
        }} onSeeked={event => settleSeek(event.currentTarget)}
        onTimeUpdate={event => {
          const video = event.currentTarget;
          if (video.seeking || scrubbingRef.current || seekFallbackTimerRef.current !== null) return;
          if (video.paused) setTime(video.currentTime);
          else stopAtOutPoint(video);
        }}
        onError={event => {
          clearScrub(); setReadySource(null); setDragging(false); setSeeking(false); setHoverTime(null);
          const code = event.currentTarget.error?.code;
          failPlayback(code === 3 ? "视频解码失败，请检查文件是否完整，或尝试兼容的编码格式。"
            : code === 4 ? "当前视频格式无法播放，或原文件不可访问，请检查原文件。"
            : code === 2 ? "视频读取中断，请检查原文件或连接后重新加载。" : "视频加载中断，请重新加载后再试。");
        }} />
      {(!ready || buffering) && !playbackFailure && <div className="video-player-start" role="status">{ready ? "正在缓冲…" : "正在加载视频…"}</div>}
    </div>
    <div className="video-player-controls">
      <div className="video-player-toolbar">
        <button aria-label={paused ? "播放" : "暂停"} title={paused ? "播放（空格）" : "暂停（空格）"} aria-keyshortcuts="Space" disabled={saving} onClick={() => void togglePlay()}>{paused ? <Play size={18} /> : <Pause size={18} />}</button>
        <output className="video-player-time" aria-label="当前播放时间">{videoTime(time)} <span>/ {videoTime(duration)}</span></output>
        <button aria-label={muted ? "取消静音" : "静音"} onClick={() => setMuted(!muted)}>{muted ? <VolumeX size={17} /> : <Volume2 size={17} />}</button>
        <input className="video-player-volume" aria-label="音量" type="range" min={0} max={1} step={0.05} value={muted ? 0 : volume}
          onChange={event => { setVolume(event.target.valueAsNumber); setMuted(event.target.valueAsNumber === 0); }} />
        <TacticalSelect className="video-speed-trigger" menuClassName="video-speed-menu" portalContainer={fullscreen ? playerRef.current : undefined} aria-label="播放速度" value={speed} onValueChange={value => setSpeed(Number(value))}>
          {[0.5,0.75,1,1.25,1.5,2].map(value => <option key={value} value={value}>{value}×</option>)}
        </TacticalSelect>
        <button aria-label={fullscreen ? "退出全屏" : "全屏"} onClick={() => void toggleFullscreen()}>{fullscreen ? <Minimize size={17} /> : <Maximize size={17} />}</button>

      </div>
      {trimming ? <VideoTrimTimeline key={`${src}|${reload}`} duration={duration} start={inPoint} end={outPoint} time={time}
        images={thumbnails} disabled={saving || !ready} change={changeTrim} seek={scrubSeek} onScrubStart={beginScrub} onScrubEnd={finishScrub} /> :
      <div className={`video-player-progress${dragging ? " is-dragging" : ""}`} role="slider" tabIndex={0}
        aria-label="视频时间轴" aria-valuemin={0} aria-valuemax={duration} aria-valuenow={time} aria-valuetext={videoTime(time)}
        aria-disabled={!ready || saving} onPointerDown={event => {
          if (event.button !== 0 || drag.current || !ready || saving) return;
          event.preventDefault(); event.currentTarget.focus();
          const target = timeAtPointer(event);
          drag.current = { id: event.pointerId, time: target, target: event.currentTarget };
          event.currentTarget.setPointerCapture(event.pointerId);
          beginScrub(); setHoverTime(target); scrubSeek(target);
        }} onPointerMove={event => {
          if (!ready || saving) return;
          const current = drag.current;
          if (current && current.id !== event.pointerId) return;
          const target = timeAtPointer(event);
          if (current || event.pointerType === "mouse" || event.pointerType === "pen") setHoverTime(target);
          if (current) { current.time = target; scrubSeek(target); }
        }} onPointerLeave={() => {
          if (!drag.current) setHoverTime(null);
        }} onPointerUp={event => endDrag(event)} onPointerCancel={event => endDrag(event, true)}
        onLostPointerCapture={event => endDrag(event, true)} onKeyDown={event => {
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
          event.preventDefault(); event.stopPropagation();
          seekWithKey(event);
        }}>
        <div className="video-player-progress-track" aria-hidden="true">
          {duration > 0 && buffered.map(({ start, end }) => <span className="video-player-progress-buffered" key={start}
            style={{ left: `${start / duration * 100}%`, width: `${(end - start) / duration * 100}%` }} />)}
          <span className="video-player-progress-fill" style={{ transform: `scaleX(${progress})` }} />
        </div>
        <span className="video-player-progress-thumb" style={{ left: `${progress * 100}%` }} aria-hidden="true" />
        {hoverTime !== null && ready && !saving && <span className="video-player-progress-tooltip" aria-hidden="true"
          style={{ "--video-hover-position": `${hoverTime / duration * 100}%` } as CSSProperties}>{videoTime(hoverTime).padStart(9, "0")}</span>}
      </div>}
      <div className="video-player-footer">
        <div className="video-player-tools">
          {showTrim && <button aria-label="裁剪视频" title="调整入点和出点" aria-pressed={trimming} disabled={!ready || saving || dragging}
            onClick={() => { videoRef.current?.pause(); setTrimming(!trimming); setHoverTime(null); setSavedMessage(""); }}><Scissors size={16} />{trimming ? "结束裁剪" : "裁剪"}</button>}
        </div>
        {trimming && <div className="video-trim-actions" aria-label="视频裁剪范围">
          <div className="video-player-frame-actions">
            <button className="video-player-add" disabled={!trimChanged || saving || dragging} onClick={() => void saveTrim(false)}>{savingTarget === "copy" ? "正在保存…" : "另存为新视频"}</button>
            <button title="覆盖会同步影响此视频的其他引用" disabled={!trimChanged || saving || dragging} onClick={() => setConfirmingOverwrite(true)}>{savingTarget === "overwrite" ? "正在覆盖…" : "覆盖原视频"}</button>
            <button disabled={saving || dragging} onClick={() => { setInPoint(0); setOutPoint(duration); setSavedMessage(""); }}>重置</button>
          </div>
        </div>}
        {!trimming && <>
          {(onAddFrame || onReferenceFrame || onAddFrameToCanvas) && <VideoExportMenu label="导出帧" icon={<ImagePlus size={16} />}
            portal={playerRef.current} disabled={saving || !ready || seeking || dragging}
            items={[
              ...(onReferenceFrame ? [{ label: "添加该帧为参考图", disabled: !paused, run: () => void referenceFrame() }] : []),
              ...(onAddFrame ? [{ label: frameTarget === "reference" ? "截取当前帧作参考" : frameTarget === "library" ? "保存该帧到素材库" : "添加该帧到画板",
                disabled: !paused || savedTime === time, run: () => void addFrame() }] : []),
              ...(onAddFrame && frameTarget === "canvas" ? [{ label: "添加尾帧到画板", disabled: !duration || savedLastFrame, run: () => void addFrame(true) }] : []),
              ...(frameTarget === "library" && onAddFrameToCanvas ? [{ label: "添加该帧到画板", disabled: !paused || savedCanvasTime === time, run: () => void addFrame(false, true) }] : []),
            ]} />}
          <VideoExportMenu label="提取视频音轨" icon={<Music2 size={16} />} portal={playerRef.current}
            disabled={saving || !ready || dragging} items={[
              { label: "添加到画板", disabled: !projectId || savedAudioTargets.includes(`${src}:canvas`), run: () => void exportAudio("canvas") },
              { label: "保存到素材库", disabled: savedAudioTargets.includes(`${src}:library`), run: () => void exportAudio("library") },
            ]} />
        </>}
      </div>
      {savingTarget === "audio" && <p className="video-player-saved" role="status">正在提取音轨…</p>}
      {savingTarget && ["current", "last", "canvas", "reference"].includes(savingTarget) && <p className="video-player-saved" role="status">正在导出帧…</p>}
      {error && <p className="video-player-error" role="alert">{userErrorMessage(error, "视频操作未完成，请检查原文件和保存位置后重试。")}</p>}
      {playbackFailure && <div className="video-player-error" role="alert">
        <p>{playbackFailure.message}</p>
        <button disabled={saving} onClick={retryPlayback}>重新加载视频</button>
        <button onClick={() => void navigator.clipboard.writeText(playbackFailure.diagnostic).catch(cause => setError(String(cause)))}>复制诊断</button>
      </div>}
      {savedMessage && <p className="video-player-saved" role="status">{savedMessage}</p>}
    </div>
  </section>
    {confirmingOverwrite && createPortal(
      <div id={overwriteDialogHostId} ref={setConfirmationHost} className="fixed inset-0 z-[91]" onClick={event => event.stopPropagation()}
        onKeyDown={event => { if (event.code === "Space") event.stopPropagation(); }}
        onKeyUp={event => { if (event.code === "Space") event.stopPropagation(); }}>
        {confirmationHost && <PortalTargetContext.Provider value={confirmationHost}>
          <ConfirmDialog open title="覆盖原视频？" danger confirmLabel="确认覆盖"
            message="裁剪会直接覆盖原视频文件并同步影响引用此原件的位置，无法撤销。"
            onCancel={() => setConfirmingOverwrite(false)}
            onConfirm={() => { setConfirmingOverwrite(false); void saveTrim(true); }} />
        </PortalTargetContext.Provider>}
      </div>, fullscreen && playerRef.current ? playerRef.current : portalTarget)}
  </>;
}
