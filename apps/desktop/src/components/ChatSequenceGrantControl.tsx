import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Film } from "lucide-react";
import { useStore } from "../store";
import { folderConnections, type FolderConnection } from "../lib/folderConnections";
import type { ChatProvider, ChatSequenceGrant } from "../lib/localChat";
import { sequenceScopeLabel } from "../lib/localChatSequence";
import { ModalShell } from "./ModalShell";

export function useChatSequenceGrant(projectId: string | undefined, provider: ChatProvider, conversation?: string) {
  const account = useStore(s => s.cloudAuth?.user_id);
  const key = JSON.stringify([projectId,provider,conversation,account]);
  const [selection,setSelection] = useState<{ key: string; value: ChatSequenceGrant }>();
  useEffect(() => { setSelection(undefined); }, [key]);
  return {
    key, projectId, provider, grant: selection?.key === key ? selection.value : undefined,
    setGrant: (value?: ChatSequenceGrant) => setSelection(value ? { key,value } : undefined),
    accepted: (value?: ChatSequenceGrant) => setSelection(current => current?.key === key && current.value === value ? undefined : current),
  };
}

export function ChatSequenceGrantControl({ state, disabled }: { state: ReturnType<typeof useChatSequenceGrant>; disabled?: boolean }) {
  const [open,setOpen] = useState(false);
  const [draft,setDraft] = useState<ChatSequenceGrant>({ library:{scope:"project"}, allowWrite:false });
  const [folders,setFolders] = useState<FolderConnection[]>([]);
  const [sequences,setSequences] = useState<{id:string; title:string}[]>([]);
  const [loadError,setLoadError] = useState("");
  useEffect(() => { setOpen(false); },[state.key]);
  useEffect(() => {
    if (!open || !state.projectId) return;
    let active = true;
    setFolders([]); setSequences([]); setLoadError("");
    folderConnections.list(null,"videos").then(rows => { if (active) setFolders(rows.filter(row => row.available)); })
      .catch(() => { if (active) setLoadError("文件夹列表暂不可用"); });
    invoke<{id:string; title:string}[]>("canvas_sequence_list",{projectId:state.projectId})
      .then(rows => { if (active) setSequences(rows); }).catch(() => { if (active) setLoadError("播放线列表暂不可用"); });
    return () => { active = false; };
  },[open,state.projectId]);
  const scope = draft.library.scope;
  const grant = state.grant;
  const folderId = draft.library.scope === "folder" ? draft.library.folderId : undefined;
  const valid = folderId === undefined || folders.some(f => f.id === folderId);
  return <>
    <button className="chat-sequence-trigger" type="button" disabled={disabled || !state.projectId} aria-haspopup="dialog" aria-pressed={!!grant}
      title={state.projectId ? "设置本轮视频检索权限" : "先选择目标项目"} onClick={() => {
        setDraft(grant ?? {library:{scope:"project"},allowWrite:false}); setOpen(true);
      }}><Film size={14} aria-hidden="true" />{grant ? sequenceScopeLabel(grant) + (grant.allowWrite ? " · 可编辑" : " · 只读") : "视频检索"}</button>
    {open && <ModalShell title="本轮视频检索" onClose={() => setOpen(false)} footer={<>
      <button type="button" onClick={() => { state.setGrant(undefined); setOpen(false); }}>关闭检索</button>
      <button type="button" className="app-button-primary" disabled={!valid || disabled} onClick={() => {state.setGrant(draft);setOpen(false);}}>允许本轮使用</button>
    </>}>
      <div className="chat-sequence-settings">
        <label>检索范围<select aria-label="检索范围" value={scope} onChange={({target:{value}}) => setDraft({...draft,library:value === "folder" ? {scope:"folder",folderId:""} : {scope:value === "all" ? "all" : "project"}})}>
          <option value="project">当前项目</option><option value="folder">已连接文件夹</option><option value="all">全部素材</option>
        </select></label>
        {draft.library.scope === "folder" && <label>文件夹<select aria-label="文件夹" value={draft.library.folderId} onChange={({target:{value:folderId}}) => setDraft({...draft,library:{scope:"folder",folderId}})}>
          <option value="">请选择文件夹</option>{folders.map(f => <option key={f.id} value={f.id}>{f.path}</option>)}
        </select></label>}
        <label>目标播放线<select aria-label="目标播放线" value={draft.sequenceId ?? ""} onChange={({target:{value}}) => setDraft({...draft,sequenceId:value || undefined})}>
          <option value="">最近修改的播放线</option>{sequences.map(s => <option key={s.id} value={s.id}>{s.title}</option>)}
        </select></label>
        <label><input type="checkbox" checked={draft.allowWrite} onChange={event => setDraft({...draft,allowWrite:event.target.checked})} />允许本轮在画板创建或修改播放线</label>
        <p>所选对话服务将收到命中的视频摘要、时间码和播放线信息。</p>
        {loadError && <p role="status">{loadError}</p>}
      </div>
    </ModalShell>}
  </>;
}
