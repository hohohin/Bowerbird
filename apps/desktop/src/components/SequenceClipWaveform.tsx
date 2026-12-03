import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { requestAudioWaveform, requestSequenceWaveform, type AudioWaveformData } from "../lib/audioPreviewPeaks";
import { paintAudioWaveform } from "./AudioWaveform";

export function SequenceClipWaveform({ assetId, version, inMs, outMs, viewport, leftPx, audio = false }: {
  assetId: string; version: string; inMs: number; outMs: number;
  viewport: RefObject<HTMLDivElement | null>; leftPx: number; audio?: boolean;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(false);
  const [loaded, setLoaded] = useState<{ key: string; waveform: AudioWaveformData | null }>();
  const key = JSON.stringify([audio ? "sequence-audio" : "sequence-video", assetId, version]);
  const data = loaded?.key === key ? loaded.waveform : null;

  useEffect(() => {
    const parent = ref.current?.parentElement, root = viewport.current;
    if (!parent || !root) return;
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting), { root });
    observer.observe(parent);
    return () => observer.disconnect();
  }, [viewport]);

  useEffect(() => {
    if (!visible) return;
    const receive = (waveform: AudioWaveformData | null) => setLoaded({ key, waveform });
    if (audio) return requestAudioWaveform({ assetId, key }, result => receive(result.data ?? null));
    return requestSequenceWaveform({ assetId, version }, receive);
  }, [visible, assetId, version, audio, key]);

  useLayoutEffect(() => {
    const canvas = ref.current, clip = canvas?.parentElement, root = viewport.current;
    if (!canvas || !clip || !root) return;
    if (!visible || !data) {
      canvas.style.width = "0px";
      canvas.width = 0;
      return;
    }

    let frame = 0;
    const paint = () => {
      frame = 0;
      const rect = clip.getBoundingClientRect(), view = root.getBoundingClientRect();
      const left = rect.left + clip.clientLeft, width = clip.clientWidth;
      const trackHead = root.querySelector<HTMLElement>(".sequence-track-header")?.offsetWidth ?? 0;
      const start = Math.max(0, view.left + root.clientLeft + trackHead - left);
      const end = Math.min(width, view.left + root.clientLeft + root.clientWidth - left);
      if (end <= start || !width) {
        canvas.style.width = "0px";
        canvas.width = 0;
        return;
      }
      canvas.style.left = start + "px";
      canvas.style.width = end - start + "px";
      const span = outMs - inMs;
      paintAudioWaveform(canvas, data, 1, {
        inMs: inMs + start / width * span,
        outMs: inMs + end / width * span,
      });
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(paint); };
    const observer = new ResizeObserver(schedule);
    observer.observe(clip);
    observer.observe(root);
    root.addEventListener("scroll", schedule, { passive: true });
    schedule();
    return () => {
      observer.disconnect();
      root.removeEventListener("scroll", schedule);
      cancelAnimationFrame(frame);
    };
  }, [viewport, visible, data, inMs, outMs, leftPx]);

  return <canvas ref={ref} aria-hidden="true" className="sequence-clip-waveform" />;
}
