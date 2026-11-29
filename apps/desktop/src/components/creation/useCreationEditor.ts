import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { EditorState } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { Slice, Fragment } from "prosemirror-model";
import type { Node as PmNode, ResolvedPos } from "prosemirror-model";
import { useStore, type BoardAssetRequest } from "../../store";
import { api } from "../../lib/api";
import type { CreativePromptLoad } from "../../lib/creativeLaunch";
import type { CaptionSection, PromptedAsset } from "../../lib/types";
import { creationSchema, imageAttrs } from "./schema";
import { agentPromptReferencesFromDoc, graphSourcesFromDoc, serializeDoc } from "./serialize";
import { buildAssetByName, parsePromptToDoc, parsePromptToInline } from "./parse";
import { buildPlugins } from "./plugins";

export type BoardAssetPick = string | { assetId: string; canvasNodeId?: string | null; focus?: boolean };
export const BOARD_ASSET_PICK_EVENT = "bowerbird://board-asset-picked";
export const BOARD_PROMPT_LOADED_EVENT = "bowerbird://board-prompt-loaded";
const LOAD_EVENT = "bowerbird://board-load-prompt";
// Agent Z（dev-only）回传：detail = string，追加到编辑器末尾（每行一段，不覆盖既有草稿）。
// 由 App.tsx 监听 Tauri 事件 agent-z://output 后派发。
export const APPEND_TEXT_EVENT = "bowerbird://board-append-text";

function initialDoc(empty = false) {
  // 空初始文档（会话底部对话框用）：不预填「请参考」，避免续轮误发送占位文字。
  if (empty) return creationSchema.topNodeType.create(null, [creationSchema.nodes.paragraph.create()]);
  return creationSchema.topNodeType.create(null, [
    creationSchema.nodes.paragraph.create(null, [creationSchema.text("请参考")]),
  ]);
}

// 创作板草稿即时持久化：用户常暂时收起创作板去找素材 / 看详情再回来，其间组件卸载、
// EditorView 销毁。把 doc 序列化进 localStorage（跨会话也保留），重挂载时 nodeFromJSON
// 恢复 —— 保真保留 image/keyword chip（而非展开成纯文本，那样维度 token 会降级）。
const BOARD_DRAFT_KEY = "bowerbird.boardDraft";
export type CreationEditorDraft = { doc: unknown; refs: PromptedAsset[]; generation?: import("../../lib/videoGeneration").GenerationSettings };
function loadDraft(key: string): CreationEditorDraft | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const v = JSON.parse(raw);
    if (!v || typeof v !== "object" || !Array.isArray(v.refs)) return null;
    return { doc: v.doc, refs: v.refs };
  } catch {
    return null;
  }
}
function saveDraft(key: string, doc: unknown, refs: PromptedAsset[]) {
  try {
    localStorage.setItem(key, JSON.stringify({ doc, refs }));
  } catch {
    // ignore storage errors（quota / 无痕模式）
  }
}

function isTransientAnnotation(asset: PromptedAsset) {
  return asset.source === "annotation";
}

/**
 * 草稿里的 image attrs 只是 UI 快照，素材库迁移/重命名后可能已经过期。恢复时用当前资产
 * 重建 attrs；暂时查不到的普通库资产先清空路径，避免 WebView 立刻请求旧绝对路径。
 */
function refreshDraftImageAttrs(value: unknown, assets: Map<string, PromptedAsset>): unknown {
  if (Array.isArray(value)) return value.map((item) => refreshDraftImageAttrs(item, assets));
  if (!value || typeof value !== "object") return value;
  const node = value as Record<string, unknown>;
  const refreshed: Record<string, unknown> = { ...node };
  if (Array.isArray(node.content)) {
    refreshed.content = node.content.map((item) => refreshDraftImageAttrs(item, assets));
  }
  if (node.type === "image" && node.attrs && typeof node.attrs === "object") {
    const attrs = node.attrs as Record<string, unknown>;
    const assetId = typeof attrs.assetId === "string" ? attrs.assetId : "";
    refreshed.attrs = {
      ...attrs,
      ...imageAttrs(
        assetId,
        assets.get(assetId),
        attrs.silent === true,
        typeof attrs.canvasNodeId === "string" ? attrs.canvasNodeId : null,
      ),
    };
  }
  return refreshed;
}

/**
 * 创作板 ProseMirror 编辑器 hook：非受控 EditorView（doc 不进 React state，只持 tick 计数器
 * 触发派生数据重算）。注册 window 事件（点图插入 / 外部载入），暴露 finalPrompt / references
 * 供 UI 外壳消费。维度环（CaptionRing）为全局组件：本 hook 只负责消费环点选的
 * pendingKeyword（插入创作板）和给 smartPunct 供最近呼环图的 chipSections。
 *
 * opts.draftKey：草稿持久化的 localStorage key。缺省 = 创作板自己的 bowerbird.boardDraft；
 * 传 null = 不持久化（生成会话编辑坞用——会话本身即记录，且不能覆盖创作板草稿）。
 * opts.initialEmpty：true = 初始文档为空（不预填「请参考」），会话底部对话框（续轮）用。
 * opts.consumePendingKeyword：true = 消费 store.pendingKeyword（环点扇区待插的维度）。
 * 创作板与会话编辑坞实例都传 true——二者由 App 派生互斥挂载（genEditing 期间板卸载），
 * 任意时刻只有一个实例在消费：板未开时点扇区先开板、板实例挂载后插入；编辑坞开着时
 * 坞实例就地插入（不退出坞）。
 */
export function useCreationEditor(opts?: {
  draftKey?: string | null;
  initialEmpty?: boolean;
  enterInsertsParagraph?: boolean;
  consumePendingKeyword?: boolean;
  generationJobId?: string;
  initialDraft?: CreationEditorDraft | null;
  onDraftChange?: (draft: CreationEditorDraft) => void;
}) {
  const draftKey = opts?.draftKey === undefined ? BOARD_DRAFT_KEY : opts.draftKey;
  const promptedAssets = useStore((s) => s.promptedAssets);
  // boardOpen 时 s.assets = 全部挑图（含未反推）；并入 assetById 让无 caption 图也能插为参考图，
  // 否则 serialize 的 references 收集不到 → 发送时不传 codex，且 chip 只能拿 assetId 兜底显示。
  // promptedAssets 后置覆盖，给有反推的图补 caption/sections（展开维度片段）。
  const allAssets = useStore((s) => s.assets);
  const [extraAssets, setExtraAssets] = useState<PromptedAsset[]>([]);
  const extraAssetsRef = useRef(extraAssets);
  extraAssetsRef.current = extraAssets;

  const loadPromptRef = useRef<(request: CreativePromptLoad) => boolean>(() => false);
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const consumeAsset = useRef<(request: BoardAssetRequest) => void>();
  const pendingBoardAssets = useStore((s) => s.pendingBoardAssets);
  const flushDraftRef = useRef<() => void>(() => {});
  const [tick, setTick] = useState(0);

  // 最近呼环的图（store.ringAssetId，环收起后仍保留）：驱动 smartPunct 的维度名→chip 匹配正文
  const ringAssetId = useStore((s) => s.ringAssetId);
  const assetById = useMemo(() => {
    const m = new Map<string, PromptedAsset>();
    for (const a of allAssets) m.set(a.id, a); // boardOpen 时 = 全部挑图（含未反推，无 caption）
    for (const a of extraAssets) m.set(a.id, a);
    for (const a of promptedAssets) m.set(a.id, a); // promptedAssets 优先覆盖（含 caption）
    return m;
  }, [allAssets, promptedAssets, extraAssets]);

  const chipSections: CaptionSection[] = useMemo(() => {
    const asset = ringAssetId ? assetById.get(ringAssetId) : undefined;
    return asset?.sections && asset.sections.length > 0 ? asset.sections : [];
  }, [ringAssetId, assetById]);

  // ref 镜像：plugin handler / window listener 在 useEffect([]) 闭包里，读 ref 拿最新值
  const assetByIdRef = useRef(assetById);
  assetByIdRef.current = assetById;
  const chipSectionsRef = useRef(chipSections);
  chipSectionsRef.current = chipSections;
  const ringAssetIdRef = useRef<string | null>(ringAssetId);
  ringAssetIdRef.current = ringAssetId;

  useEffect(() => {
    if (!hostRef.current) return;
    const plugins = buildPlugins({
      enterInsertsParagraph: opts?.enterInsertsParagraph,
      viewRef,
      assetByIdRef,
      chipSectionsRef,
      chipAssetIdRef: ringAssetIdRef,
    });
    // 恢复上次草稿：nodeFromJSON 保真恢复 doc；refs 补进 extraAssets 供序列化匹配。
    const saved = opts?.initialDraft ?? (draftKey ? loadDraft(draftKey) : null);
    const restoredRefs = (saved?.refs ?? []).map((savedAsset) => {
      const current = assetByIdRef.current.get(savedAsset.id);
      if (current) return current;
      // 不入库标注图仍由草稿独占，保留其现有路径；普通库资产路径则等待按 id 补拉。
      return isTransientAnnotation(savedAsset)
        ? savedAsset
        : { ...savedAsset, store_path: null, thumb_path: null };
    });
    const restoreAssets = new Map(assetByIdRef.current);
    for (const asset of restoredRefs) restoreAssets.set(asset.id, asset);
    let startDoc;
    try {
      startDoc = saved
        ? creationSchema.nodeFromJSON(refreshDraftImageAttrs(saved.doc, restoreAssets))
        : initialDoc(opts?.initialEmpty === true);
    } catch {
      startDoc = initialDoc(opts?.initialEmpty === true);
    }
    if (restoredRefs.length) setExtraAssets(restoredRefs);
    // 去抖保存：编辑频繁，400ms 静止后落盘（避免每次按键都写 localStorage）。
    let saveTimer: ReturnType<typeof setTimeout> | undefined;
    let draftDirty = false;
    const commitDraft = () => {
      const draft = { doc: view.state.doc.toJSON(), refs: extraAssetsRef.current };
      if (draftKey) saveDraft(draftKey, draft.doc, draft.refs);
      opts?.onDraftChange?.(draft);
      draftDirty = false;
    };
    const scheduleSave = () => {
      if (!draftKey && !opts?.onDraftChange) return;
      draftDirty = true;
      if (saveTimer) clearTimeout(saveTimer);
      saveTimer = setTimeout(commitDraft, 400);
    };
    const view = new EditorView(hostRef.current, {
      state: EditorState.create({ doc: startDoc, plugins }),
      dispatchTransaction: (tr) => {
        view.updateState(view.state.apply(tr));
        setTick((t) => t + 1);
        if (tr.docChanged) scheduleSave();
      },
      clipboardTextParser: (text: string, $context: ResolvedPos) => {
        // 粘贴也走 @图名 解析：按换行分段，每段 parsePromptToInline。单段返回 inline slice
        // （首尾是 text 时开放以融入相邻文字），多段返回 block slice。
        const schema = $context.parent.type.schema;
        const assetByName = buildAssetByName(assetByIdRef.current);
        const lines = text.replace(/\r\n/g, "\n").split("\n");
        const blocks: PmNode[] = lines.map((line) =>
          schema.nodes.paragraph.create(
            null,
            parsePromptToInline(line, assetByName, schema)
          )
        );
        if (blocks.length === 1) {
          const frag = blocks[0].content;
          return new Slice(
            frag,
            frag.firstChild?.isText ? 1 : 0,
            frag.lastChild?.isText ? 1 : 0
          );
        }
        return new Slice(Fragment.from(blocks), 0, 0);
      },
    });
    viewRef.current = view;
    // A mode switch remounts an existing draft. Publish the restored document
    // immediately so submission does not stay disabled until the next edit.
    setTick((value) => value + 1);
    flushDraftRef.current = () => {
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = undefined;
      }
      commitDraft();
    };

    // 当前瀑布流可能因筛选/折叠不含草稿引用；按 id 从 DB 补拉，拿到迁移后的权威路径，
    // 再同步更新 extraAssets 与 ProseMirror image attrs。标注临时图没有 DB 行，不参与。
    const refreshIds = Array.from(
      new Set((saved?.refs ?? []).filter((a) => !isTransientAnnotation(a)).map((a) => a.id))
    );
    let cancelled = false;
    if (refreshIds.length) {
      void Promise.all(refreshIds.map((assetId) => api.getPromptedAsset(assetId)))
        .then((assets) => {
          if (cancelled) return;
          const fetched = assets.filter((asset): asset is PromptedAsset => asset !== null);
          if (!fetched.length) return;
          const fetchedById = new Map(fetched.map((asset) => [asset.id, asset]));
          setExtraAssets((prev) => {
            const next = new Map(prev.map((asset) => [asset.id, asset]));
            for (const asset of fetched) next.set(asset.id, asset);
            return Array.from(next.values());
          });
          const currentView = viewRef.current;
          if (!currentView) return;
          let tr = currentView.state.tr;
          currentView.state.doc.descendants((node, pos) => {
            if (node.type.name !== "image") return true;
            const asset = fetchedById.get(node.attrs.assetId);
            if (asset) {
              tr = tr.setNodeMarkup(pos, undefined, {
                ...node.attrs,
                ...imageAttrs(
                  asset.id,
                  asset,
                  node.attrs.silent === true,
                  typeof node.attrs.canvasNodeId === "string" ? node.attrs.canvasNodeId : null,
                ),
              });
            }
            return true;
          });
          if (tr.docChanged) currentView.dispatch(tr);
        })
        .catch(console.error);
    }

    function pickAsset(detail: BoardAssetPick) {
      const assetId = typeof detail === "string" ? detail : detail?.assetId;
      const canvasNodeId = typeof detail === "string" ? null : detail?.canvasNodeId ?? null;
      const shouldFocus = typeof detail === "string" || detail?.focus !== false;
      if (!assetId) return;
      const asset = assetByIdRef.current.get(assetId);
      const v = viewRef.current;
      if (!v) return;
      // 查表 miss：瀑布流列表经 collapse 折叠，同会话过程图只在轮播组里（不在 s.assets），
      // 轮播 / 右键「插入创作板」点到它们时 assetById 没有——按 id 补拉一次并 upsert 进
      // extraAssets（随草稿持久化），否则 chip 是 IMG 占位、序列化时该图不进 references
      // （发送即丢参考图，即梦续轮 text2image 无图）。资产已删（拉不到）保持旧行为兜底。
      if (!asset) {
        void api
          .getPromptedAsset(assetId)
          .then((fetched) => {
            const view = viewRef.current;
            if (!fetched || view !== v) return;
            setExtraAssets((prev) => [...prev.filter((a) => a.id !== assetId), { ...fetched }]);
            view.dispatch(
              view.state.tr
                .replaceSelectionWith(
                  view.state.schema.nodes.image.create(imageAttrs(assetId, fetched, false, canvasNodeId))
                )
                .scrollIntoView()
            );
            if (shouldFocus) view.focus();
          })
          .catch(console.error);
        return;
      }
      const node = v.state.schema.nodes.image.create(imageAttrs(assetId, asset, false, canvasNodeId));
      v.dispatch(v.state.tr.replaceSelectionWith(node).scrollIntoView());
      if (shouldFocus) v.focus();
    }

    function injectAsset(asset: PromptedAsset) {
      // 标注图注入（不入库）：upsert 进 extraAssets（同 id 覆盖，防草稿 refs 膨胀），
      // 插 image chip 后紧跟「标注」keyword——用户无需再从维度环手动引用，
      // serialize 自动展开为 `@图名 的【标注】：<bbox>/<point> 坐标`。
      if (!asset || typeof asset.id !== "string") return;
      setExtraAssets((prev) => [...prev.filter((a) => a.id !== asset.id), { ...asset }]);
      const v = viewRef.current;
      if (!v) return;
      const schema = v.state.schema;
      let tr = v.state.tr.replaceSelectionWith(
        schema.nodes.image.create(imageAttrs(asset.id, asset, false))
      );
      const anno = asset.sections?.find((s) => s.title === "标注");
      if (anno) {
        tr = tr.replaceSelectionWith(
          schema.nodes.keyword.create({
            title: anno.title,
            body: anno.body,
            assetId: asset.id,
            sectionId: anno.id ?? null,
          })
        );
      }
      v.dispatch(tr.scrollIntoView());
      v.focus();
      scheduleSave();
    }

    function applyPromptLoad(detail: CreativePromptLoad) {
      if (!detail || typeof detail.prompt !== "string") return false;
      const body = detail.prompt.trim();
      if (!body) return false;
      const refAssets: PromptedAsset[] = (detail.refs ?? []).map((a) => ({ ...a }));
      // 借用维度源图（复用 sidecar）：随草稿 refs 一起进 extraAssets（车牌寻址要能查到资产），
      // 但不进 parse 的 refs（不作为 silent 参考图还原）——图本来就没被发送。
      const dimRefs: PromptedAsset[] = (detail.dimRefs ?? []).map((a) => ({ ...a }));
      setExtraAssets([...refAssets, ...dimRefs]);
      // 传 assetByIdRef.current（含已反推图的 sections）；parsePromptToDoc 内部按「只补充」并入 refs，
      // 不让 refs（无 sections）覆盖已反推图，以保证【维度】能按 sections 精确匹配 fragment。
      const doc = detail.document ? creationSchema.nodeFromJSON(detail.document) : parsePromptToDoc(body, refAssets, assetByIdRef.current, undefined, dimRefs, detail.referenceNodeIds,
        new Map((detail.refs ?? []).map(asset => [asset.id, [asset.name ?? "", ...(asset.referenceNames ?? [])]])));
      const v = viewRef.current;
      if (!v) return false;
      v.updateState(EditorState.create({ doc, plugins: v.state.plugins }));
      setTick((t) => t + 1);
      scheduleSave();
      setTimeout(() => v.focus(), 0);
      return true;
    }

    function onLoad(e: Event) {
      const detail = (e as CustomEvent<CreativePromptLoad>).detail;
      applyPromptLoad(detail);
    }
    loadPromptRef.current = applyPromptLoad;

    function onAppendText(e: Event) {
      const text = (e as CustomEvent<string>).detail;
      if (typeof text !== "string" || !text.trim()) return;
      const v = viewRef.current;
      if (!v) return;
      const lines = text.replace(/\r\n?/g, "\n").split("\n");
      let tr = v.state.tr;
      let pos = tr.doc.content.size;
      lines.forEach((line, index) => {
        // 追加语义：编辑器已有内容时首行也另起一段，不与既有文字粘连。
        if (index > 0 || pos > 0) {
          tr = tr.split(pos);
          pos = tr.doc.content.size;
        }
        if (line) {
          tr = tr.insertText(line, pos);
          pos = tr.doc.content.size;
        }
      });
      v.dispatch(tr.scrollIntoView());
      v.focus();
    }

    // 生成成功关闭创作板 / 手动收起 / 切项目 → 卸载。卸载即把当前 doc 落盘
    // （比 400ms 去抖更可靠——刚编辑完就关板时去抖计时器还挂着），重开创作板恢复。
    const onPick = (e: Event) => pickAsset((e as CustomEvent<BoardAssetPick>).detail);
    consumeAsset.current = request => request.kind === "pick" ? pickAsset(request.assetId) : injectAsset(request.asset);
    window.addEventListener(BOARD_ASSET_PICK_EVENT, onPick);
    window.addEventListener(LOAD_EVENT, onLoad);
    window.addEventListener(APPEND_TEXT_EVENT, onAppendText);
    return () => {
      cancelled = true;
      window.removeEventListener(BOARD_ASSET_PICK_EVENT, onPick);
      window.removeEventListener(LOAD_EVENT, onLoad);
      window.removeEventListener(APPEND_TEXT_EVENT, onAppendText);
      consumeAsset.current = undefined;
      if (saveTimer) clearTimeout(saveTimer);
      if (draftKey) saveDraft(draftKey, view.state.doc.toJSON(), extraAssetsRef.current);
      if (draftDirty) opts?.onDraftChange?.({ doc: view.state.doc.toJSON(), refs: extraAssetsRef.current });
      flushDraftRef.current = () => {};
      loadPromptRef.current = () => false;
      view.destroy();
      viewRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const generationJobId = opts?.generationJobId ?? null;
  useEffect(() => {
    if (!pendingBoardAssets.length) return;
    let mounted = true;
    // Keep the request queued through StrictMode's setup/cleanup replay.
    queueMicrotask(() => {
      const consume = consumeAsset.current;
      if (!mounted || !consume) return;
      const state = useStore.getState();
      const activeJobId = state.genPanelOpen && state.genEditing ? state.activeJobId : null;
      if (state.projectRoutePending || generationJobId !== activeJobId) return;
      const current = state.pendingBoardAssets.filter(request => request.routeRevision === state.projectRouteRevision);
      const pending = current.filter(request => request.generationJobId !== generationJobId);
      if (pending.length === state.pendingBoardAssets.length) return;
      useStore.setState({ pendingBoardAssets: pending });
      for (const request of current) if (request.generationJobId === generationJobId) consume(request);
    });
    return () => { mounted = false; };
  }, [pendingBoardAssets, generationJobId]);

  const serialized = useMemo(() => {
    const doc = viewRef.current?.state.doc;
    if (!doc)
      return {
        finalPrompt: "",
        references: [] as PromptedAsset[],
        referenceNodeIds: [] as Array<string | null>,
        dimensionSources: [] as PromptedAsset[],
      };
    return serializeDoc(doc, assetByIdRef.current);
  }, [tick, assetById]);

  // 未铺开的「原始编辑框文本」（维度只出【title】、不展开 body）：存 generation_meta.prompt_raw，
  // 复用时载入它还原 chip，避免铺开版 round-trip 的 body 残留 / 多吞。
  const rawPrompt = useMemo(() => {
    const doc = viewRef.current?.state.doc;
    if (!doc) return "";
    return serializeDoc(doc, assetByIdRef.current, { unfold: false }).finalPrompt;
  }, [tick, assetById]);

  // 节点图数据：与序列化同源（同一个 doc / assetById），随编辑实时更新。
  const graphSources = useMemo(() => {
    const doc = viewRef.current?.state.doc;
    if (!doc) return [];
    return graphSourcesFromDoc(doc, assetByIdRef.current);
  }, [tick, assetById]);

  const agentPromptReferences = useMemo(() => {
    const doc = viewRef.current?.state.doc;
    if (!doc) return [];
    return agentPromptReferencesFromDoc(doc, assetByIdRef.current);
  }, [tick, assetById]);

  const focus = useCallback(() => viewRef.current?.focus(), []);
  const flushDraft = useCallback(() => flushDraftRef.current(), []);
  const loadPrompt = useCallback((request: CreativePromptLoad) => loadPromptRef.current(request), []);
  const getDraft = useCallback((): CreationEditorDraft => {
    const doc = viewRef.current?.state.doc;
    const ids = new Set<string>();
    doc?.descendants(node => { if (node.attrs.assetId) ids.add(node.attrs.assetId); });
    const available = new Map([...assetByIdRef.current, ...extraAssetsRef.current.map(asset => [asset.id, asset] as const)]);
    return { doc: doc?.toJSON(), refs: [...ids].flatMap(id => available.has(id) ? [available.get(id)!] : []) };
  }, []);

  // 环点扇区待插的维度：板已开 → 本 effect 即时插；板未开点扇区 → store 先开板再挂载本 hook，
  // 挂载 commit 内本 effect 排在建 view 的 effect 之后运行，同样能消费。
  // 延迟一拍（setTimeout 0 + cleanup 取消）再消费：dev StrictMode 挂载期 setup→cleanup→setup
  // 重放本 effect，同步消费会插两次（首次插进随即被销毁的重放 view，板实例还会经草稿
  // 落盘留下双份【维度】）；取消重放拍的定时器，只在最终稳定的那次插入一生效。
  const pendingKeyword = useStore((s) => s.pendingKeyword);
  const clearPendingKeyword = useStore((s) => s.clearPendingKeyword);
  const consumePending = opts?.consumePendingKeyword === true;
  useEffect(() => {
    if (!consumePending || !pendingKeyword) return;
    const t = window.setTimeout(() => {
      const v = viewRef.current;
      if (!v) return;
      const schema = v.state.schema;
      // 维度保留来源身份用于展开正文，不自动把来源图片加入参考图。
      const tr = v.state.tr
        .replaceSelectionWith(
          schema.nodes.keyword.create({
            title: pendingKeyword.title,
            body: pendingKeyword.body,
            assetId: pendingKeyword.assetId ?? null,
            sectionId: pendingKeyword.sectionId ?? null,
          })
        )
        .scrollIntoView();
      v.dispatch(tr);
      v.focus();
      clearPendingKeyword();
    });
    return () => window.clearTimeout(t);
  }, [pendingKeyword, clearPendingKeyword, consumePending]);

  return {
    hostRef,
    viewRef,
    focus,
    flushDraft,
    loadPrompt,
    getDraft,
    finalPrompt: serialized.finalPrompt,
    promptWithAssetToken: (assetToken: (assetId: string) => string | undefined) => {
      const doc = viewRef.current?.state.doc;
      return doc ? serializeDoc(doc, assetByIdRef.current, { assetToken }).finalPrompt : "";
    },
    rawPrompt,
    references: serialized.references,
    referenceNodeIds: serialized.referenceNodeIds,
    dimensionSources: serialized.dimensionSources,
    graphSources,
    agentPromptReferences,
  };
}
