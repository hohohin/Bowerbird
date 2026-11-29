import { userErrorMessage } from "../lib/userError";
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { LoaderCircle } from "lucide-react";
import type { ReplicationReference } from "../lib/videoReplication";

interface Acquisition {
  id: string;
  state: "starting" | "waiting" | "downloading" | "needs_login" | "failed" | "cancelled" | "interrupted" | "ready";
  message: string;
  shareText: string;
  sourceUrl: string;
  reference?: ReplicationReference;
}
const acquisitionRunning = (task: Acquisition) => ["starting", "waiting", "downloading"].includes(task.state);

export function DouyinReferencePicker({ projectId, ensureProject, onUse, caseId, shareText, onShareText }: { projectId: string; ensureProject: () => Promise<void>; onUse: (reference: ReplicationReference) => void; caseId?: string; shareText?: string; onShareText?: (value: string) => void }) {
  const call = <T,>(action: string, data: object = {}) => invoke<T>("video_replication", { projectId, action: `douyin-${action}`, data: { ...data, ...(caseId ? { caseId } : {}) } });
  const [text, setText] = useState("");
  const [tasks, setTasks] = useState<Acquisition[]>([]);
  const [listedScope, setListedScope] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const guard = useRef(false);
  const alive = useRef(true);
  const revision = useRef(0);
  const pendingId = useRef<string | null>(null);
  const onUseRef = useRef(onUse);
  onUseRef.current = onUse;
  function useCompleted(task?: Acquisition) {
    if (task?.id === pendingId.current && task.state === "ready" && task.reference) {
      pendingId.current = null;
      onUseRef.current(task.reference);
    }
  }
  const scope = JSON.stringify([projectId, caseId]);
  const listed = listedScope === scope;
  const active = tasks.some(acquisitionRunning);
  const value = shareText ?? text;
  const needsVerification = tasks[0]?.state === "needs_login" && (!value.trim() || value.trim() === tasks[0].shareText.trim());
  useEffect(() => {
    alive.current = true;
    pendingId.current = null;
    return () => { alive.current = false; revision.current++; };
  }, [scope]);
  useEffect(() => {
    if (busy || (listed && !active)) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      const version = revision.current;
      const current = () => !disposed && !guard.current && revision.current === version;
      let keepPolling = active;
      try {
        const next = await call<Acquisition[]>("list");
        keepPolling = next.some(acquisitionRunning);
        if (current()) {
          // Resume an in-flight acquisition, but never replace the reference with old history.
          pendingId.current ??= next.find(task => acquisitionRunning(task) || (!listed && caseId && task.state === "ready"))?.id ?? null;
          setTasks(previous => JSON.stringify(previous) === JSON.stringify(next) ? previous : next);
          setError("");
          useCompleted(next.find(task => task.id === pendingId.current));
        }
      }
      catch (e) { if (current()) setError(String(e)); }
      if (!current()) return;
      if (!listed) setListedScope(scope);
      else if (keepPolling) timer = setTimeout(poll, 1500);
    }
    if (listed) timer = setTimeout(poll, 1500);
    else void poll();
    return () => { disposed = true; clearTimeout(timer); };
  }, [projectId, caseId, scope, listed, active, busy]);
  async function run(action: string, data: object) {
    if (guard.current) return;
    const version = ++revision.current;
    guard.current = true; setBusy(true); setError("");
    try {
      await ensureProject();
      const value = await call<Acquisition>(action, data);
      if (!alive.current || revision.current !== version) return;
      setTasks(items => [value, ...items.filter(item => item.id !== value.id)]);
      pendingId.current = action === "cancel" ? null : value.id;
      useCompleted(value);
    } catch (e) { if (alive.current && revision.current === version) setError(String(e)); }
    finally { guard.current = false; if (alive.current) setBusy(false); }
  }
  return <section className="vr-picker" aria-label="抖音视频获取">
    <label className="vr-field"><textarea aria-label="抖音分享内容" rows={3} maxLength={8000} value={value} onChange={event => { setText(event.target.value); onShareText?.(event.target.value); }} placeholder="粘贴完整分享文案或视频链接" /></label>
    {error && <p className="vr-message is-error" role="alert">{userErrorMessage(error, "视频获取未完成，请检查分享链接后重试。")}</p>}
    {!needsVerification && <div className="vr-actions"><button type="button" disabled={busy || active || !value.trim()} onClick={() => void run("create", { text: value })}>获取抖音视频</button></div>}
    {tasks.map(task => <div className="vr-douyin-record" key={task.id}>
      <p className="vr-hint" title={task.shareText} style={{ display: "-webkit-box", WebkitBoxOrient: "vertical", WebkitLineClamp: 2, overflow: "hidden", overflowWrap: "anywhere" }}>{task.shareText}</p>
      <p className="vr-hint" role={task.state === "failed" ? "alert" : "status"}>{acquisitionRunning(task) && <LoaderCircle size={13} className="animate-spin inline" />} {task.state === "failed" || task.state === "interrupted" ? userErrorMessage(task.message, "视频获取未完成，请重新获取。") : task.message}</p>
      <div className="vr-actions">
        {task.state === "ready" && task.reference ? <button type="button" onClick={() => onUse(task.reference!)}>使用 {task.reference.name}</button>
          : acquisitionRunning(task) ? <button type="button" disabled={busy} onClick={() => void run("cancel", { id: task.id })}>取消获取</button>
          : task.state === "needs_login" ? <button type="button" className="is-primary" disabled={busy || active} onClick={() => void run("login", { id: task.id })}>打开抖音窗口</button>
          : <button type="button" disabled={busy || active} onClick={() => void run("retry", { id: task.id })}>重新获取</button>}
      </div>
    </div>)}
  </section>;
}
