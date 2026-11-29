import { useEffect, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { RotateCcw, Save } from "lucide-react";
import type { Asset } from "../lib/types";
import type { DocumentMedia, DocumentValue } from "../lib/documentTypes";
import { api } from "../lib/api";
import { parseMarkdown, parseMarkdownWithState, serializeMarkdown } from "../lib/documentCodec";
import { serializeMarkdownInWorker } from "../lib/documentSerialization";
import type { DocumentStateMismatch } from "../lib/documentState";
import { recoverTextDocumentState } from "../lib/recoverTextDocumentState";
import { documentMedia, documentReferenceIds, textDocuments } from "../lib/textDocuments";
import { finishTextDocumentSave, getTextDocumentDraft, keepTextDocumentDraft, subscribeTextDocumentDraft, type TextDocumentDraft } from "../lib/textDocumentDrafts";
import { userErrorMessage } from "../lib/userError";
import { TextPlateEditor, type TextPlateHandle } from "./TextPlateEditor";
import { TextDocumentStateChoice } from "./TextDocumentStateChoice";
import { ConfirmDialog } from "./ConfirmDialog";
import "./TextDocumentEditor.css";

interface Props { asset: Asset; onSaved?(): void; onDirtyChange?(dirty: boolean): void }

export function TextDocumentEditor({ asset, onSaved, onDirtyChange }: Props) {
  return <DocumentSession key={`${asset.id}:${asset.store_path ?? asset.origin_path}`} asset={asset} onSaved={onSaved} onDirtyChange={onDirtyChange}/>;
}

function DocumentSession({ asset, onSaved, onDirtyChange }: Props) {
  const key = `${asset.id}:${asset.store_path ?? asset.origin_path ?? ""}`;
  const [draft, setDraft] = useState<TextDocumentDraft | null>(null);
  const [value, setValue] = useState<DocumentValue>([]);
  const [media, setMedia] = useState<DocumentMedia[]>([]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false), [inserting, setInserting] = useState(false);
  const [confirmReload, setConfirmReload] = useState(false);
  const [stateChoice, setStateChoice] = useState<{ draft: TextDocumentDraft; value: DocumentValue; mismatch: DocumentStateMismatch }>();
  const [recovering, setRecovering] = useState(false);
  const current = useRef(draft), mounted = useRef(true), plate = useRef<TextPlateHandle>(null);
  const canonical = useRef("");
  const pendingValue = useRef<DocumentValue>();
  const draftTimer = useRef<ReturnType<typeof setTimeout>>();
  const [editing, setEditing] = useState(false);
  const readEpoch = useRef(0), mediaEpoch = useRef(0);
  const dirty = editing || (!!draft && draft.text !== draft.base.text);

  function replace(next: TextDocumentDraft) {
    readEpoch.current++;
    current.current = next; setDraft(next);
    if (!keepTextDocumentDraft(key, next)) setNotice("草稿已保留在内存，请保存原文件后再退出应用。");
  }
  function hydrateMedia(nextValue: DocumentValue) {
    const ticket = ++mediaEpoch.current;
    void resolveMedia(documentReferenceIds(nextValue)).then(items => {
      if (mounted.current && ticket === mediaEpoch.current) setMedia(previous => [...previous.filter(item => !items.some(next => next.asset.id === item.asset.id)), ...items]);
    }).catch(() => { if (mounted.current && ticket === mediaEpoch.current) setNotice("部分参考素材暂不可用，原引用已保留。"); });
  }
  async function resolveMedia(ids: string[]) {
    if (!ids.length) return [];
    const assets = await api.getAssetsByIds(ids);
    return assets.map(documentMedia).filter((item): item is DocumentMedia => item !== null);
  }
  function displayDraft(next: TextDocumentDraft, nextValue: DocumentValue) {
    setStateChoice(undefined);
    canonical.current = next.base.format !== "text" ? serializeMarkdown(nextValue) : next.text;
    setValue(nextValue); replace(next);
    hydrateMedia(nextValue);
  }
  function loadDraft(next: TextDocumentDraft) {
    const parsed = next.base.format === "text" ? { value: [] } : parseMarkdownWithState(next.text);
    if (parsed.mismatch) {
      readEpoch.current++;
      setStateChoice({ draft: { ...next, mode: "body" }, value: parsed.value, mismatch: parsed.mismatch });
      return;
    }
    displayDraft(next, parsed.value);
  }
  function openLatest() {
    if (!stateChoice) return;
    displayDraft(stateChoice.draft, stateChoice.value);
    setError("");
  }
  async function keepRichDraft() {
    if (!stateChoice || recovering) return;
    const ticket = readEpoch.current;
    setRecovering(true); setError("");
    try {
      await recoverTextDocumentState(asset.name, stateChoice.mismatch);
      if (!mounted.current || ticket !== readEpoch.current) return;
      openLatest();
      setNotice("原富状态已另存到工作区的最近文档。");
    } catch (reason) {
      if (mounted.current && ticket === readEpoch.current) setError(userErrorMessage(reason, "富状态草稿暂时无法另存，请重试。"));
    } finally { if (mounted.current) setRecovering(false); }
  }
  useEffect(() => {
    mounted.current = true;
    const ticket = ++readEpoch.current;
    const unsubscribe = subscribeTextDocumentDraft(key, next => {
      if (!mounted.current) return;
      if (current.current?.text !== next.text) loadDraft(next);
      else replace(next);
    }, captureValue);
    const cached = getTextDocumentDraft(key);
    if (cached) { loadDraft(cached); setNotice("已恢复未保存的草稿。"); }
    else void textDocuments.read(asset.id).then(base => {
      if (mounted.current && ticket === readEpoch.current) loadDraft({ base, text: base.text, mode: "body" });
    }).catch(reason => { if (mounted.current && ticket === readEpoch.current) setError(userErrorMessage(reason, "文本暂时无法打开，请检查文件后重试。")); });
    const hidden = () => { if (document.hidden) captureValue(); };
    document.addEventListener("visibilitychange", hidden);
    return () => {
      captureValue(); mounted.current = false; readEpoch.current++; mediaEpoch.current++;
      document.removeEventListener("visibilitychange", hidden); unsubscribe();
    };
  }, [key, asset.id]);
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);

  function changeText(text: string) { if (current.current) replace({ ...current.current, text }); }
  function changeValue(next: DocumentValue) {
    readEpoch.current++; pendingValue.current = next; setEditing(true);
    clearTimeout(draftTimer.current);
    draftTimer.current = setTimeout(() => {
      void serializeMarkdownInWorker(next).then(text => applyValue(next, text)).catch(reason => {
        if (mounted.current && pendingValue.current === next) setError(userErrorMessage(reason, "文档暂时无法保存，当前内容仍保留。"));
      });
    }, 300);
  }
  function captureValue() {
    clearTimeout(draftTimer.current);
    const next = pendingValue.current;
    if (next) applyValue(next, serializeMarkdown(next));
  }
  function applyValue(next: DocumentValue, text: string) {
    if (pendingValue.current !== next) return;
    pendingValue.current = undefined;
    if (mounted.current) setEditing(false);
    if (text !== canonical.current) { canonical.current = text; changeText(text); }
  }
  function switchMode(mode: "body" | "source") {
    try {
      captureValue();
      const draft = current.current;
      if (!draft || draft.mode === mode) return;
      if (mode === "body") {
        const next = parseMarkdown(draft.text); setValue(next); canonical.current = serializeMarkdown(next);
        hydrateMedia(next);
      }
      replace({ ...draft, mode }); setError("");
    } catch { setError("源码暂时无法转换，请检查格式；内容仍保留在编辑区。"); }
  }
  async function save() {
    if (stateChoice) return;
    captureValue();
    const start = current.current;
    if (!start || saving || start.text === start.base.text) return;
    setSaving(true); setError("");
    try {
      const result = await textDocuments.save(asset.id, start.base.version, start.text, start.base.format);
      const next = finishTextDocumentSave(key, start, result);
      if (mounted.current && next) { current.current = next; setDraft(next); setNotice(next.text === next.base.text ? "已保存" : "已保存提交的内容，仍有新的更改。"); onSaved?.(); }
    } catch (reason) {
      if (mounted.current) setError(userErrorMessage(reason, "保存未完成，草稿已保留，请检查原文件后重试。"));
    } finally { if (mounted.current) setSaving(false); }
  }
  async function reload() {
    if (saving) return;
    captureValue();
    const ticket = ++readEpoch.current;
    try { const base = await textDocuments.read(asset.id); if (mounted.current && ticket === readEpoch.current) { loadDraft({ base, text: base.text, mode: draft?.mode ?? "body" }); setError(""); setNotice(""); } }
    catch (reason) { if (mounted.current && ticket === readEpoch.current) setError(userErrorMessage(reason, "原文件暂时无法读取，请稍后重试。")); }
  }
  async function attachAssets(ids: string[]): Promise<DocumentMedia[]> {
    try { const items = await resolveMedia(ids); if (!mounted.current) return []; setMedia(previous => [...previous.filter(item => !items.some(next => next.asset.id === item.asset.id)), ...items]); return items; }
    catch (reason) { if (mounted.current) setError(userErrorMessage(reason, "素材暂时无法插入，请重试。")); return []; }
  }
  async function insertFiles() {
    if (inserting) return;
    const insertion = plate.current?.reserveInsertion();
    setInserting(true);
    try {
      const selected = await open({ multiple: true, directory: false, filters: [{ name: "图片、音频和视频", extensions: ["png", "jpg", "jpeg", "webp", "gif", "avif", "bmp", "wav", "mp3", "flac", "m4a", "ogg", "mp4", "mov", "webm", "m4v", "mkv"] }] });
      if (!selected || !mounted.current) return;
      const paths = typeof selected === "string" ? [selected] : selected;
      const inserted = await api.importFiles(paths);
      if (!mounted.current) return;
      const items = await attachAssets(inserted.map(item => item.id));
      if (mounted.current) insertion?.insert(items);
    } catch (reason) { if (mounted.current) setError(userErrorMessage(reason, "素材暂时无法插入，请检查原文件后重试。")); }
    finally { insertion?.cancel(); if (mounted.current) setInserting(false); }
  }

  return <><section className="text-document-editor" data-text-document-editor onKeyDown={event => {
    event.stopPropagation();
    if (!event.nativeEvent.isComposing && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") { event.preventDefault(); void save(); }
  }}>
    <div className="text-document-toolbar">
      {!stateChoice && draft?.base.format === "markdown" && <div className="text-document-modes"><button aria-pressed={draft.mode === "body"} onClick={() => switchMode("body")}>正文</button><button aria-pressed={draft.mode === "source"} onClick={() => switchMode("source")}>源码</button></div>}
      <span className="text-document-save-state">{dirty ? "磁盘原件 · 有未保存更改" : "磁盘原件 · 手动保存"}</span>
      <button aria-label="重新读取原文件" title="重新读取原文件" disabled={saving || !!stateChoice} onClick={event => {
        if (dirty) { event.currentTarget.focus({ preventScroll: true }); setConfirmReload(true); }
        else void reload();
      }}><RotateCcw size={14}/></button>
      <button disabled={!dirty || saving || !!stateChoice} onClick={() => void save()}><Save size={14}/>{saving ? "保存中…" : "保存"}</button>
    </div>
    {error && <div className="text-document-error" role="alert">{error}</div>}
    {notice && <div className="text-document-notice" role="status">{notice}</div>}
    {draft?.base.format === "docx" && <div className="text-document-notice">保存为 Word 文档；复杂排版可能变化，正文与基础格式会保留。</div>}
    {stateChoice ? <TextDocumentStateChoice saving={recovering} onOpenLatest={openLatest} onSaveDraft={() => void keepRichDraft()}/>
      : !draft ? <div className="text-document-loading">{error ? "" : "正在读取文本…"}</div> : draft.base.format === "text" ? <textarea className="text-document-source is-plain" aria-label="文本内容" value={draft.text} onChange={event => changeText(event.target.value)} />
      : draft.mode === "source" ? <textarea className="text-document-source" aria-label="Markdown 源码" value={draft.text} spellCheck={false} onChange={event => changeText(event.target.value)} />
      : <TextPlateEditor ref={plate} value={value} media={media} onChange={changeValue} onDropAssets={attachAssets}
          insertSource={{ label: "从电脑连接素材原件", disabled: inserting, run: () => void insertFiles() }} />}
  </section>
    <ConfirmDialog open={confirmReload} title="重新读取原文件？"
      message="重新读取会放弃当前未保存的更改，是否继续？" confirmLabel="确认重新读取" danger
      onConfirm={() => { setConfirmReload(false); void reload(); }} onCancel={() => setConfirmReload(false)} />
  </>;
}
