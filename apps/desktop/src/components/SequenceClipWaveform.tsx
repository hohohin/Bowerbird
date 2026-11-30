import { useEffect, useState } from "react";
import { requestAudioWaveform, requestSequenceWaveform, type AudioWaveformData } from "../lib/audioPreviewPeaks";
import { useMediaVisibility } from "../lib/useMediaVisibility";
import { paintAudioWaveform } from "./AudioWaveform";

export function SequenceClipWaveform({ assetId, version, inMs, outMs, audio = false }: {
  assetId: string; version: string; inMs: number; outMs: number; audio?: boolean;
}) {
  const { ref, visible, width, height } = useMediaVisibility<HTMLCanvasElement>();
  const key = JSON.stringify([audio ? "sequence-audio" : "sequence-video", assetId, version]);
  const [loaded, setLoaded] = useState<{key: string; waveform: AudioWaveformData | null}>();
  const data = loaded?.key === key ? loaded.waveform : null;
  useEffect(() => {
    if (!visible) return;
    const receive = (waveform: AudioWaveformData | null) => setLoaded({key, waveform});
    if (audio) return requestAudioWaveform({assetId, key}, result => receive(result.data ?? null));
    return requestSequenceWaveform({assetId, version}, receive);
  }, [visible, assetId, version, audio, key]);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas || !visible) return;
    if (data) paintAudioWaveform(canvas, data, 1, { inMs, outMs });
    else canvas.getContext("2d")?.clearRect(0, 0, canvas.width, canvas.height);
  }, [ref, data, visible, width, height, inMs, outMs]);
  return <canvas ref={ref} aria-hidden="true" className="sequence-clip-waveform" />;
}
