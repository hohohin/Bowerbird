import type { Asset } from "../lib/types";
import { useEffect, useRef, useState } from "react";
import { History, LoaderCircle } from "lucide-react";
import { api } from "../lib/api";
import { collectVideo, collectionProgress, collectionRunning, saveCollectedVideo, type VideoCollectionTask } from "../lib/videoCollection";
import { userErrorMessage } from "../lib/userError";
import { ModalShell } from "./ModalShell";
import "./VideoCollectionDialog.css";

export function VideoCollectionDialog({ projectId, onClose, onCollected, ensureProject, toolbox }: {
  projectId: string | null;
  onClose: () => void;
  onCollected: (asset: Asset, projectId: string | null, addToCanvas: boolean) => Promise<void>;
  ensureProject?: () => Promise<void>;
  toolbox?: { projectName: string; onHistory: () => void; onOpenReplication: (asset: Asset) => void };
}) {
  // Ownership is fixed when opening. A parent may close/remount when changing projects.
  const [owner] = useState(projectId);
  const [text,setText] = useState("");
  const [tasks,setTasks] = useState<VideoCollectionTask[]>([]);
  const [listedToolkit,setListedToolkit] = useState<boolean>();
  const [error,setError] = useState("");
  const [busy,setBusy] = useState(false);
  const [saving,setSaving] = useState(false);
  const alive = useRef(true), guard = useRef(false), revision = useRef(0);
  const savedAssets = useRef(new Map<string,Asset>());
  const attempted = useRef(new Set<string>());
  const [placed,setPlaced] = useState<Set<string>>(() => new Set());
  const toolkit = !!toolbox;
  useEffect(() => {
    if (!toolkit || !owner) return;
    let live = true;
    void api.projectCanvasGet(owner).then(board => {
      if (live) setPlaced(previous => new Set([...previous,...board.nodes.flatMap(n => !n.hiddenAt && n.assetId ? [n.assetId] : [])]));
    }).catch(() => {}); // The canvas write still checks its stable operation ID.
    return () => { live = false; };
  },[owner,toolkit]);
  const hasActive = tasks.some(collectionRunning);
  const listed = listedToolkit === toolkit;
  const merge = (task: VideoCollectionTask) => setTasks(items => [task,...items.filter(item => item.id !== task.id)]);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  },[]);
  useEffect(() => {
    if (busy || saving || (listed && !hasActive)) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      const version = revision.current;
      const current = () => !disposed && revision.current === version && !guard.current;
      let keepPolling = hasActive;
      try {
        const items = await collectVideo<VideoCollectionTask[]>(owner,"list");
        const shown = toolkit ? items.filter(item => item.kind === "douyin" && item.autoSave) : items;
        keepPolling = shown.some(collectionRunning);
        if (current()) setTasks(previous => JSON.stringify(previous) === JSON.stringify(shown) ? previous : shown);
      } catch(e) { if (current()) setError(userErrorMessage(e,"采集记录未能读取，请重新打开窗口。")); }
      if (!current()) return;
      if (!listed) setListedToolkit(toolkit);
      else if (keepPolling) timer = setTimeout(poll,1000);
    }
    if (listed) timer = setTimeout(poll,1000);
    else void poll();
    return () => { disposed = true; clearTimeout(timer); };
  },[owner,toolkit,listed,hasActive,busy,saving]);

  async function act(action: string,data: object) {
    if (action === "create" && !text.trim()) return;
    if (guard.current) return;
    guard.current = true; revision.current++; setBusy(true); setError("");
    try {
      if (action === "create") await ensureProject?.();
      const task = await collectVideo(owner,toolkit && action === "create" ? "create-douyin" : action,data);
      if (alive.current) {
        merge(task);
        if (action === "create") setText(current => current === text ? "" : current);
      }
    } catch(e) { if (alive.current) setError(userErrorMessage(e,"视频获取未完成，请检查链接后重试。")); }
    finally { guard.current = false; revision.current++; if (alive.current) setBusy(false); }
  }

  async function save(task: VideoCollectionTask,addToCanvas: boolean) {
    if (guard.current) return;
    guard.current = true; revision.current++; setSaving(true); setError("");
    try {
      await ensureProject?.();
      const asset = savedAssets.current.get(task.id) ?? await saveCollectedVideo(owner,task.id);
      savedAssets.current.set(task.id,asset);
      await onCollected(asset,owner,addToCanvas);
      if (alive.current) {
        merge({...task,assetId:asset.id});
        if (toolkit && addToCanvas) setPlaced(previous => new Set([...previous,asset.id]));
      }
    } catch(e) { if (alive.current) setError(userErrorMessage(e,"视频未能保存，请重试；已获取的视频会保留。")); }
    finally { guard.current = false; revision.current++; if (alive.current) setSaving(false); }
  }

  useEffect(() => {
    if (!toolkit || busy || saving || guard.current) return;
    const ready = tasks.find(t => t.autoSave && t.state === "ready" && !t.assetId && !attempted.current.has(t.id));
    if (ready) { attempted.current.add(ready.id); void save(ready,false); }
  },[toolkit,tasks,busy,saving]);
  async function openAsset(task: VideoCollectionTask) {
    if (!toolbox || !task.assetId || guard.current) return;
    guard.current = true; setBusy(true); setError("");
    try {
      const asset = savedAssets.current.get(task.id) ?? (await api.getAssetsByIds([task.assetId]))[0];
      if (!asset?.store_path) throw Error("视频原件不可用，请检查素材库。");
      if (alive.current) toolbox.onOpenReplication(asset);
    } catch (e) { if (alive.current) setError(userErrorMessage(e,"无法打开这段视频，请检查原件。")); }
    finally { guard.current=false; if (alive.current) setBusy(false); }
  }
  return <ModalShell title={toolbox ? "抖音视频采集" : "采集视频"} width="md" className="video-collection-dialog" onClose={onClose} preventClose={saving}
    headerActions={toolbox && <button type="button" disabled={saving || busy} className="app-button-secondary" onClick={toolbox.onHistory}><History size={14}/>历史复刻记录</button>}>
    <div className="video-collection-content">
      <form onSubmit={event => {event.preventDefault(); void act("create",{text});}}>
        <textarea aria-label="视频链接" data-modal-autofocus rows={3} maxLength={8000} value={text} onChange={event => setText(event.target.value)} placeholder={toolbox ? "粘贴抖音分享文案或链接" : "粘贴抖音分享文案或视频文件链接"}/>
        <div className="video-collection-actions"><button className="is-primary" disabled={busy || saving || hasActive || !text.trim()} type="submit">{toolbox ? "解析并下载入库" : "获取视频"}</button></div>
      </form>
      {error && <p className="video-collection-error" role="alert">{error}</p>}
      <div className="video-collection-list">
        {tasks.map(task => {
          const running = collectionRunning(task);
          const progress = collectionProgress(task);
          return <article key={task.id}>
            <p className="video-collection-name" title={task.sourceUrl}>{task.reference?.name || task.sourceUrl}</p>
            <div className="video-collection-status" role="status">
              {running && <LoaderCircle aria-hidden size={14} className="animate-spin"/>}
              <span>{task.state === "ready" && toolbox && task.assetId ? "已保存到「" + toolbox.projectName + "」素材库" : task.state === "ready" ? "视频已获取" : task.state === "cancelled" ? "已取消视频获取" : userErrorMessage(task.message,"视频获取未完成，请重新获取。")}</span>
              {progress && <span>{progress}</span>}
            </div>
            {running && !!task.totalBytes && <progress aria-label="视频下载进度" max={task.totalBytes} value={task.downloadedBytes || 0}/>}
            <div className="video-collection-actions">
              {task.state === "ready" ? <>
                {toolbox && task.assetId ? <button className="is-primary" disabled={busy || saving} onClick={() => void openAsset(task)}>打开复刻</button>
                  : <button disabled={busy || saving || !!task.assetId} onClick={() => void save(task,false)}>{saving && toolbox ? "正在保存…" : task.assetId ? "已保存" : "保存到素材库"}</button>}
                {owner && (!toolbox || task.assetId) && <button disabled={busy || saving || !!(toolbox && task.assetId && placed.has(task.assetId))} onClick={() => void save(task,true)}>{toolbox && task.assetId && placed.has(task.assetId) ? "已添加到画板" : "添加到画板"}</button>}
              </> : running ? <button disabled={busy || saving} onClick={() => void act("cancel",{id:task.id})}>取消获取</button>
                : task.state === "needs_login" ? <button className="is-primary" disabled={busy || saving || hasActive} onClick={() => void act("login",{id:task.id})}>打开抖音窗口</button>
                : <button disabled={busy || saving || hasActive} onClick={() => void act("retry",{id:task.id})}>重新获取</button>}
            </div>
          </article>;
        })}
      </div>
    </div>
  </ModalShell>;
}
