import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getVideoShotsProgress, type ShotBatchProgress } from "../lib/videoShotBatch";
import { segments, shotStamp, type ShotFacts, type ShotPlan } from "../lib/videoShots";

export function useVideoShotSummary(assetId: string | undefined, sourceKey: string) {
  const [record, setRecord] = useState<{
    assetId: string; sourceKey: string; plan: ShotPlan | null; progress: ShotBatchProgress | null;
  }>();
  useEffect(() => {
    if (!assetId) return;
    let revision = 0;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      if (disposed) return;
      const request = ++revision;
      clearTimeout(timer);
      const saved = await invoke<ShotPlan | null>("video_shots_peek", { assetId }).catch(() => null);
      if (disposed || request !== revision) return;
      const plan = saved && Array.isArray(saved.cuts) && saved.results ? saved : null;
      const progress = plan ? await getVideoShotsProgress(assetId, plan.sourceHash).catch(() => null) : null;
      if (disposed || request !== revision) return;
      setRecord({ assetId, sourceKey, plan, progress: progress ?? null });
      if (progress?.status === "running") timer = setTimeout(refresh, 1500);
    };
    const listeners = ["library://video-shots-updated", "library://assets-changed"].map(event =>
      listen(event, refresh).catch(() => undefined));
    void refresh();
    return () => {
      disposed = true;
      clearTimeout(timer);
      for (const listener of listeners) void listener.then(remove => remove?.()).catch(() => {});
    };
  }, [assetId, sourceKey]);
  const current = record && record.assetId === assetId && record.sourceKey === sourceKey ? record : undefined;
  const plan = current?.plan ?? null;
  const shots = useMemo(() => plan ? segments(plan.cuts, plan.durationMs) : [], [plan]);
  const analyzedShots = useMemo(() => plan ? shots.flatMap(shot => {
    const texts = plan.results[shot.id];
    return texts ? [{ ...shot, texts, facts: plan.facts?.[shot.id] }] : [];
  }) : [], [plan, shots]);
  return { plan, progress: current?.progress ?? null, totalShots: shots.length, analyzedShots };
}

function factsLabels(facts?: ShotFacts) {
  if (!facts) return [];
  return [...new Set([facts.shot_size, facts.camera_motion, facts.scene,
    ...(facts.subjects?.slice(0, 3) ?? []), ...(facts.mood?.slice(0, 2) ?? [])].filter(Boolean))];
}

export function VideoShotSummary({ summary, onSeek, onOpenReplication }: {
  summary: ReturnType<typeof useVideoShotSummary>;
  onSeek: (seconds: number) => void;
  onOpenReplication: () => void;
}) {
  const { plan, progress, totalShots, analyzedShots } = summary;
  const running = progress?.status === "running";
  const interrupted = progress?.status === "interrupted";
  if (!plan || (!analyzedShots.length && !running && !interrupted)) return null;
  return <section className="video-shot-summary" aria-label="逐镜画面分析">
    <h4>逐镜画面分析 · 已分析 {analyzedShots.length} / {totalShots} 镜</h4>
    {running && <p role="status">正在分析镜头…</p>}
    {interrupted && <p role="status">任务已中断 · <button type="button" onClick={onOpenReplication}>前往复刻恢复</button></p>}
    {analyzedShots.length > 0 && <ol className="video-shot-summary-list">
      {analyzedShots.map(shot => <li key={shot.id}>
        <button type="button" aria-label={`跳转至 ${shotStamp(shot.start)}`} onClick={() => onSeek(shot.start / 1000)}>
          {shotStamp(shot.start)}
        </button>
        <div><p>{shot.texts[0]}</p>
          {shot.facts && <div className="video-shot-facts">{factsLabels(shot.facts).map(label => <span key={label}>{label}</span>)}</div>}
        </div>
      </li>)}
    </ol>}
  </section>;
}
