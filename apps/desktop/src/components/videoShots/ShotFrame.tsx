import { convertFileSrc } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { ImageOff } from "lucide-react";
import { mediaToolsReadyForAction } from "../../lib/mediaTools";
import { getVideoShotFrame } from "../../lib/videoShotBatch";

export function shotFrameLoader(assetId: string, sourceHash: string) {
  const cached = new Map<number, string>();
  const pending = new Map<number, Set<(path: string | null) => void>>();
  let running = false;
  let readyPromise: Promise<boolean> | undefined;
  let aborted = false;
  async function drain() {
    if (running) return;
    running = true;
    try {
      while (pending.size) {
        const startMs = pending.keys().next().value!;
        let url: string | null = null;
        try {
          readyPromise ??= mediaToolsReadyForAction("镜头首帧").catch(() => false);
          aborted = !await readyPromise;
          if (!aborted && pending.has(startMs)) {
            url = convertFileSrc(await getVideoShotFrame(assetId, sourceHash, startMs));
            cached.set(startMs, url);
          }
        } catch { /* Keep a visible placeholder when this frame cannot be decoded. */ }
        pending.get(startMs)?.forEach(fn => fn(url));
        pending.delete(startMs);
      }
    } finally { running = false; }
  }
  return (startMs: number, receive: (path: string | null) => void) => {
    if (aborted) { receive(null); return () => {}; }
    const url = cached.get(startMs);
    if (url) { receive(url); return () => {}; }
    const listeners = pending.get(startMs) ?? new Set();
    listeners.add(receive);
    pending.set(startMs, listeners);
    void drain();
    return () => { listeners.delete(receive); if (!listeners.size) pending.delete(startMs); };
  };
}

export function ShotFrame({ load, start, label = "" }: { load: ReturnType<typeof shotFrameLoader>; start: number; label?: string }) {
  const host = useRef<HTMLSpanElement>(null);
  const [url,setUrl] = useState<string | null>();
  useEffect(() => {
    setUrl(undefined);
    const el = host.current;
    if (!el) return;
    let release: (() => void) | undefined;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting && !release) release = load(start, setUrl);
      else if (!entry.isIntersecting && release) { release(); release = undefined; }
    });
    observer.observe(el);
    return () => { observer.disconnect(); release?.(); };
  }, [start,load]);
  return <span ref={host} className="shot-frame" role={label ? "img" : undefined} aria-label={label || undefined}>
    {url ? <img src={url} alt=""/> : url === null ? <ImageOff size={16} aria-hidden="true"/> : null}
  </span>;
}
