import { useEffect, useState } from "react";
import { materialCatalog } from "../lib/materialCatalog";
import type { SequenceBgm, SequenceEditOp } from "../lib/canvasVideoSequence";
import type { Asset } from "../lib/types";

export function SequenceBgmControls({ projectId, bgm, name, disabled, onEdit, onError }: {
  projectId: string;
  bgm: SequenceBgm | null;
  name?: string;
  disabled: boolean;
  onEdit: (op: SequenceEditOp) => void;
  onError: (reason: unknown) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(40);
  const [choices, setChoices] = useState<Asset[]>([]);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    if (!open) return;
    let live = true;
    setLoaded(false);
    setChoices([]);
    void materialCatalog.page({ kind: "all", id: null, projectId, media: "audios", query, generated: null, color: null }, 0, limit)
      .then(list => { if (live) { setChoices(list); setLoaded(true); } })
      .catch(reason => { if (live) onError(reason); });
    return () => { live = false; };
  }, [projectId, open, query, limit, onError]);

  return <div className="sequence-dock-bgm">
    <div className="sequence-dock-tools">
      <strong>BGM</strong>
      {bgm && <span>{name ?? "背景音乐"}</span>}
      <button type="button" disabled={disabled} aria-expanded={open}
        onClick={() => setOpen(!open)}>{bgm ? "更换音乐" : "添加音乐"}</button>
      {bgm && <button type="button" disabled={disabled} onClick={() => onEdit({ type: "clear_bgm" })}>移除音乐</button>}
    </div>
    {open && <div className="sequence-bgm-picker">
      <input type="search" aria-label="搜索项目音频" placeholder="搜索项目音频" value={query} onChange={e => { setQuery(e.target.value); setLimit(40); }}/>
      <div aria-label="项目音频" className="sequence-bgm-choices">{choices.map(asset => <button type="button" key={asset.id} disabled={disabled}
        onClick={() => {
          onEdit({ type: "set_bgm", bgm: { assetId: asset.id, volume: bgm?.volume ?? 1, fadeInMs: 0, fadeOutMs: 0, offsetMs: 0, loop: bgm?.loop ?? false } });
          setOpen(false);
        }}>{asset.name}</button>)}
        {loaded && !choices.length && <small>没有匹配的项目音频</small>}
        {choices.length === limit && <button type="button" onClick={() => setLimit(limit + 40)}>更多音频</button>}
      </div>
    </div>}
    {bgm && <form className="sequence-dock-parameters" key={JSON.stringify(bgm)} onSubmit={e => {
      e.preventDefault();
      const values = new FormData(e.currentTarget);
      onEdit({ type: "set_bgm", bgm: { assetId: bgm.assetId, volume: Number(values.get("gain")), offsetMs: Number(values.get("offset")),
        fadeInMs: Number(values.get("fadeIn")), fadeOutMs: Number(values.get("fadeOut")), loop: values.has("loop") } });
    }}>
      <label>音量 ×<input type="number" name="gain" min="0" max="2" step="0.01" required defaultValue={bgm.volume}/></label>
      <label>音乐起点 ms<input type="number" name="offset" min="0" required defaultValue={bgm.offsetMs}/></label>
      <label>淡入 ms<input type="number" name="fadeIn" min="0" required defaultValue={bgm.fadeInMs}/></label>
      <label>淡出 ms<input type="number" name="fadeOut" min="0" required defaultValue={bgm.fadeOutMs}/></label>
      <label><input type="checkbox" name="loop" defaultChecked={bgm.loop}/>循环</label>
      <button disabled={disabled} type="submit">应用音乐设置</button>
    </form>}
  </div>;
}
