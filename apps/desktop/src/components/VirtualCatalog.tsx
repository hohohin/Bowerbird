import { userErrorMessage } from "../lib/userError";
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject, type ReactNode, type CSSProperties } from "react";
import { materialCatalog, type CatalogFilter } from "../lib/materialCatalog";
import { catalogLayout, catalogScrollScale, masonryGeometry, masonryRatios, visibleCatalogBlocks, CATALOG_CACHE_PAGES, CATALOG_GAP, CATALOG_PAGE_SIZE, type CatalogSectionInfo, type CatalogPlacementCache } from "../lib/catalogVirtualLayout";
import type { Asset } from "../lib/types";
import { api } from "../lib/api";
import { CatalogAssetCard } from "./CatalogAssetCard";
import { catalogCache, patchCatalogPage, type CatalogFolderScope, type CatalogPreviewChange } from "../lib/catalogCache";
import { subscribeCatalogPreviews } from "../lib/useCatalogRevision";
import { originalDeletionEpoch, originalDeletionFor, usePendingOriginalDeletion } from "../lib/pendingOriginalDeletion";

export interface CatalogLocation { section: string; index: number; assetId?: string }
export interface CatalogJump { id: string }
type PageSection = CatalogSectionInfo & {
  collection?: CatalogFolderScope & { available: boolean; name?: string };
  pathSegments?: { id: string; name: string }[];
};
type Page = { assets: Asset[]; groups: Record<string, Asset[]>; revision: number; deletionEpoch: number };
type EntryAsset = Asset & { connectionGroup?: EntryAsset[] };
function visiblePage(page: Page, hasPending: boolean): Page & { sourceIndices?: number[] } {
  if (!hasPending && page.deletionEpoch === originalDeletionEpoch()) return page;
  const visible = (asset: Asset) => !originalDeletionFor(asset.id, asset.store_path, page.deletionEpoch);
  const groups: Page["groups"] = {};
  const assets: Asset[] = [];
  const sourceIndices: number[] = [];
  for (const [index, head] of (page.assets as EntryAsset[]).entries()) {
    const group = head.connectionGroup ?? page.groups[head.id];
    if (!group?.length) {
      if (visible(head)) { assets.push(head); sourceIndices.push(index); }
      continue;
    }
    const remaining = group.filter(visible);
    if (!remaining.length) continue;
    sourceIndices.push(index);
    const representative = visible(head) ? head : remaining[remaining.length - 1];
    if (head.connectionGroup) assets.push({ ...representative, connectionGroup: remaining } as EntryAsset);
    else { assets.push(representative); groups[representative.id] = remaining; }
  }
  return { ...page, assets, groups, sourceIndices };
}
// Keep only visited pages' ratios after asset eviction/view switches. A page's
// total height alone cannot continue uneven columns or adapt to a new width.
const layoutHistory = new Map<string, Map<string, readonly number[]>>();
const assetKey = (asset: Asset) => asset.id;
const EMPTY_DIVIDER_HEIGHT = 16;
function sectionImportAttributes(section: PageSection) {
  return {
    "data-catalog-section": section.id,
    "data-file-import-collection-id": section.collection?.id,
    "data-file-import-collection-name": section.collection ? section.collection.name ?? section.name : undefined,
    "data-file-import-collection-available": section.collection?.available,
  };
}
export function VirtualCatalog({ filter, sections, headings, width: thumbnailWidth, compact = false, responsive = false, revision, scroll, selected, jump, onJumped, initialTop, onActive, onNavigateSection, onAssetsChange, onBrowseGroup, onSelect, onActivate, onOpen, onContextMenu, readPage, pageScope, browseScope, itemKey = assetKey, renderItem, emptySection }: {
  filter: CatalogFilter; sections: PageSection[]; headings: boolean; width: number; compact?: boolean; responsive?: boolean; revision: number;
  scroll: RefObject<HTMLDivElement>; selected: Set<string>; jump: CatalogJump | null; onJumped?: (jump: CatalogJump) => void; initialTop?: number;
  onActive: (id: string | null) => void; onNavigateSection?: (id: string) => void; onAssetsChange?: (assets: Asset[]) => void;
  onBrowseGroup?: (head: string, shown: string | null) => void;
  onSelect: (asset: Asset, additive: boolean, range: boolean, location: CatalogLocation) => void;
  onActivate?: (asset: Asset, location: CatalogLocation) => void; onOpen: (asset: Asset, location: CatalogLocation) => void;
  onContextMenu: (asset: Asset, x: number, y: number, location: CatalogLocation) => void;
  readPage?: (sectionId: string, offset: number, limit: number) => Promise<Asset[]>;
  pageScope?: string; browseScope?: string | null;
  itemKey?: (asset: Asset) => string;
  renderItem?: (asset: Asset, style: CSSProperties, ratio: number, location: CatalogLocation, pageRevision: number) => ReactNode;
  emptySection?: (sectionId: string) => ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const resolveScrollView = useCallback(
    () => scroll.current ?? root.current?.closest<HTMLElement>(".collection-scroll-viewport") ?? null,
    [scroll],
  );
  const observedView = useRef<HTMLElement | null>(null);
  const [resolvedScroll, setResolvedScroll] = useState<HTMLElement | null>(null);
  const pendingDeletion = usePendingOriginalDeletion();
  const colorFiltered = !!filter.color;
  const [viewport, setViewport] = useState(() => ({ top: initialTop ?? 0, height: scroll.current?.clientHeight || 800, width: scroll.current?.clientWidth || 800 }));
  const columns = viewport.width >= 340 ? 3 : 2;
  const width = compact ? Math.max(96, Math.floor((viewport.width - 16 + CATALOG_GAP) / columns) - CATALOG_GAP) : thumbnailWidth;
  const [tick, setTick] = useState(0);
  const geometryKey = JSON.stringify(pageScope ? [filter, pageScope] : filter);
  const pagePrefix = `pages:${geometryKey}:`;
  const [pages] = useState(() => new Map(catalogCache.entries<Omit<Page, "revision">>(pagePrefix)
    .slice(-CATALOG_CACHE_PAGES).map(([key, entry]) => [key.slice(pagePrefix.length), { ...entry.value, revision: entry.revision }])));
  const cache = useRef(pages);
  const [geometryRevision, setGeometryRevision] = useState(0);
  const placements = useRef<CatalogPlacementCache>(new Map());
  const measured = useRef(new Map<string, readonly number[]>());
  const errors = useRef(new Map<string, { revision: number; message: string }>());
  const pending = useRef(new Set<string>());
  const alive = useRef(true);
  const version = useRef(revision); version.current = revision;
  const anchor = useRef<{ key: string; delta: number; asset?: { id: string; delta: number } } | { section: string; delta: number } | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  const [focusedDivider, setFocusedDivider] = useState<string | null>(null);
  const oldGeometry = useRef("");
  const activeScope = useRef(browseScope);
  const changingScope = activeScope.current !== browseScope;
  const sectionsRef = useRef(sections); sectionsRef.current = sections;
  const showEmpty = !!emptySection;
  const folderEmptySection = filter.kind === "connections" ? emptySection : undefined;
  if (oldGeometry.current !== geometryKey) {
    measured.current = layoutHistory.get(geometryKey) ?? new Map();
    layoutHistory.delete(geometryKey); layoutHistory.set(geometryKey, measured.current);
    if (layoutHistory.size > 16) layoutHistory.delete(layoutHistory.keys().next().value!);
    placements.current.clear();
    for (const [key, page] of cache.current) measured.current.set(key, masonryRatios(page.assets));
    oldGeometry.current = geometryKey;
  }
  const layout = useMemo(() => {
    const layout = catalogLayout(sections, viewport.width, width, measured.current, headings, placements.current, responsive);
    const emptyRuns = new Map<number, { first: number; end: number }>();
    const emptyNotices = new Map<number, ReactNode>();
    if (showEmpty) {
      let extra = 0;
      const offsets: number[] = [];
      layout.groups.forEach((group, index) => {
        offsets[index] = extra;
        group.top += extra;
        const section = sections[index];
        if (section.count) return;
        const emptyNotice = folderEmptySection?.(section.id);
        emptyNotices.set(index, emptyNotice);
        let height = 40;
        if (folderEmptySection && headings && sections.length > 1 && !emptyNotice) {
          const previous = emptyRuns.get(index - 1);
          const run = previous ?? { first: index, end: index };
          run.end = index + 1;
          emptyRuns.set(index, run);
          group.top = layout.groups[run.first].top;
          height = previous ? 0 : EMPTY_DIVIDER_HEIGHT;
        }
        extra += height - group.height;
        group.height = height;
      });
      for (const block of layout.blocks) { block.top += offsets[block.section]; block.maxBottom += offsets[block.section]; }
      layout.height += extra;
    }
    const last = layout.groups[layout.groups.length - 1];
    if (headings && last) {
      // Leave scroll room for the final collection without stretching its empty row.
      if (!showEmpty || sections[sections.length - 1].count) last.height = Math.max(last.height, viewport.height);
      layout.height = last.top + Math.max(last.height, viewport.height);
    }
    return { ...layout, emptyRuns, emptyNotices };
  }, [sections, viewport.width, viewport.height, width, responsive, headings, geometryRevision, geometryKey, showEmpty, folderEmptySection]);
  const layoutRef = useRef(layout); layoutRef.current = layout;
  const scale = catalogScrollScale(layout.height + 100, viewport.height);
  const top = changingScope ? initialTop ?? 0 : viewport.top;
  const logicalTop = top / scale;
  const visible = visibleCatalogBlocks(layout.blocks, logicalTop, viewport.height);
  const focusBlock = !changingScope && focused ? layout.blocks.find(block => block.key === focused) : undefined;
  if (focusBlock && !visible.some(block => block.key === focused)) visible.push(focusBlock);
  const wanted = useRef(visible); wanted.current = visible;
  const pump = useRef<() => void>(() => {});
  const applyPreviews = useRef<(change: CatalogPreviewChange) => void>(() => {});
  const anchorBeforeResize = useRef<() => void>(() => {});
  function rememberAnchor() {
    const view = resolveScrollView();
    if (!view || anchor.current) return;
    const top = view.scrollTop / catalogScrollScale(layoutRef.current.height + 100, viewport.height);
    const currentSections = sectionsRef.current;
    const emptyIndex = showEmpty ? layoutRef.current.groups.findIndex((group, index) =>
      !currentSections[index].count && group.height > 0 && group.top <= top + 1 && group.top + group.height > top) : -1;
    if (emptyIndex >= 0) {
      anchor.current = { section: currentSections[emptyIndex].id, delta: top - layoutRef.current.groups[emptyIndex].top };
      return;
    }
    const visible = visibleCatalogBlocks(layoutRef.current.blocks, top, view.clientHeight, 0);
    let distance = Infinity;
    // Overlapping pages can include a much earlier portrait. Anchor the nearest
    // visible card, so replacing estimates does not move the user's current row.
    for (const block of visible) {
      const page = cache.current.get(block.key);
      if (!page) continue;
      const geometry = masonryGeometry(page.assets, viewport.width, width, block.columnTops, responsive);
      geometry.cells.forEach((cell, index) => {
        const y = block.top + cell.top;
        if (y + cell.height < top || y > top + view.clientHeight || Math.abs(y - top) >= distance) return;
        distance = Math.abs(y - top);
        anchor.current = { key: block.key, delta: top - block.top, asset: { id: itemKey(page.assets[index]), delta: top - y } };
      });
    }
    if (anchor.current) return;
    const intersecting = visibleCatalogBlocks(layoutRef.current.blocks, top, 1, 0);
    const block = intersecting[intersecting.length - 1];
    if (block) anchor.current = { key: block.key, delta: top - block.top };
  }
  anchorBeforeResize.current = rememberAnchor;
  function measurePage(key: string, assets: Asset[]) {
    const next = masonryRatios(assets);
    const before = measured.current.get(key);
    // Missing entries have always used square estimates.
    if (before?.length === next.length && next.every((ratio, i) => ratio === before[i])) return;
    if (!before && next.every(ratio => ratio === 1)) return;
    rememberAnchor();
    measured.current.set(key, next);
    setGeometryRevision(value => value + 1);
  }
  applyPreviews.current = change => {
    let changed = false;
    for (const [key, page] of cache.current) {
      const next = patchCatalogPage(page, change);
      if (next !== page) { measurePage(key, next.assets); cache.current.set(key, next); changed = true; }
    }
    if (changed) setTick(value => value + 1);
  };
  useEffect(() => subscribeCatalogPreviews(change => applyPreviews.current(change)), []);
  pump.current = () => {
    if (!alive.current) return;
    for (const block of wanted.current) {
      if (pending.current.size >= 3) break;
      const section = sections[block.section];
      const scope = section.collection;
      const requestedRevision = catalogCache.revision(colorFiltered, scope);
      if (!scope && version.current !== requestedRevision) continue;
      if (pending.current.has(block.key) || errors.current.get(block.key)?.revision === requestedRevision || cache.current.get(block.key)?.revision === requestedRevision) continue;
      pending.current.add(block.key);
      const isCurrent = () => alive.current && (!!scope || version.current === requestedRevision) && catalogCache.revision(colorFiltered, scope) === requestedRevision;
      const pageFilter = { ...filter, id: section.tagId ?? filter.id, projectId: section.projectId ?? filter.projectId };
      void catalogCache.read(`${pagePrefix}${block.key}`, async () => {
        const deletionEpoch = originalDeletionEpoch();
        const assets = await (readPage ? readPage(section.id, block.offset, CATALOG_PAGE_SIZE) : materialCatalog.page(pageFilter, block.offset, CATALOG_PAGE_SIZE));
        const ids = readPage ? [] : assets.map(asset => asset.id);
        const groups = ids.length ? await api.listGenerationGroups(ids, pageFilter.projectId, pageFilter) ?? {} : {};
        return { assets, groups, deletionEpoch };
      }, colorFiltered, scope).then(page => {
        if (!isCurrent()) return;
        measurePage(block.key, page.assets);
        errors.current.delete(block.key);
        cache.current.delete(block.key); cache.current.set(block.key, { ...page, revision: requestedRevision });
        const keep = new Set(wanted.current.map(item => item.key));
        for (const key of cache.current.keys()) {
          if (cache.current.size <= CATALOG_CACHE_PAGES) break;
          if (!keep.has(key)) cache.current.delete(key);
        }
        setTick(v => v + 1);
      }).catch(error => {
        if (isCurrent()) { errors.current.set(block.key, { revision: requestedRevision, message: String(error) }); setTick(v => v + 1); }
      }).finally(() => { pending.current.delete(block.key); pump.current(); });
    }
  };
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const wantedKey = visible.map(block => block.key).join("|");
  useEffect(() => { pump.current(); }, [wantedKey, revision, tick]);
  useEffect(() => {
    if (!onAssetsChange) return;
    const ids = new Set(sections.map(section => section.id));
    const pages = [...cache.current].filter(([key]) => ids.has(key.slice(0, key.lastIndexOf(":"))))
      .map(([, page]) => visiblePage(page, pendingDeletion.size > 0));
    onAssetsChange([...new Map(pages.flatMap(page => [...page.assets, ...Object.values(page.groups).flat()]).map(asset => [itemKey(asset), asset])).values()]);
  }, [tick, pendingDeletion, onAssetsChange, itemKey, sections]);
  useEffect(() => () => onAssetsChange?.([]), [onAssetsChange]);
  useEffect(() => {
    // A custom viewport's ancestor ref can be attached after the child's layout effect.
    if (!observedView.current && scroll.current) setResolvedScroll(scroll.current);
  }, [scroll]);
  useLayoutEffect(() => {
    const view = resolveScrollView();
    if (!view) return;
    observedView.current = view;
    let frame = 0, lastWidth = view.clientWidth;
    const update = () => {
      frame = 0;
      const width = view.clientWidth;
      if (width <= 0) return;
      if (width !== lastWidth) {
        // Capture against the currently rendered columns before reflow.
        anchorBeforeResize.current();
        lastWidth = width;
      }
      const top = view.scrollTop, height = view.clientHeight;
      setViewport(current => current.top === top && current.height === height && current.width === width ? current : { top, height, width });
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    const observer = new ResizeObserver(schedule); observer.observe(view);
    const wheel = (event: WheelEvent) => {
      const scale = catalogScrollScale(layoutRef.current.height + 100, view.clientHeight);
      if (scale === 1 || event.ctrlKey || event.metaKey) return;
      if (event.target instanceof Element && event.target.closest(".connected-empty-drawer")) return;
      event.preventDefault();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? view.clientHeight : 1;
      view.scrollTop += event.deltaY * unit * scale;
    };
    view.addEventListener("wheel", wheel, { passive: false });
    view.addEventListener("scroll", schedule); update();
    return () => {
      observedView.current = null;
      observer.disconnect();
      view.removeEventListener("scroll", schedule);
      view.removeEventListener("wheel", wheel);
      cancelAnimationFrame(frame);
    };
  }, [resolveScrollView, resolvedScroll]);
  useLayoutEffect(() => {
    if (changingScope) { anchor.current = null; return; }
    const view = resolveScrollView();
    if (anchor.current && view) {
      const saved = anchor.current;
      if ("section" in saved) {
        const index = sections.findIndex(section => section.id === saved.section);
        const group = layout.groups[layout.emptyRuns.get(index)?.first ?? index];
        if (group) {
          view.scrollTop = (group.top + Math.min(saved.delta, group.height - 1)) * scale;
          const scrollTop = view.scrollTop;
          setViewport(current => current.top === scrollTop ? current : { ...current, top: scrollTop });
        }
        anchor.current = null;
        return;
      }
      const block = layout.blocks.find(item => item.key === saved.key);
      if (block) {
        const page = cache.current.get(block.key);
        const index = saved.asset && page ? page.assets.findIndex(asset => itemKey(asset) === saved.asset!.id) : -1;
        const cell = index >= 0 ? masonryGeometry(page!.assets, viewport.width, width, block.columnTops, responsive).cells[index] : null;
        const top = cell ? block.top + cell.top + saved.asset!.delta : block.top + Math.min(saved.delta, Math.max(0, block.height - 1));
        view.scrollTop = top * scale;
        const scrollTop = view.scrollTop;
        setViewport(current => current.top === scrollTop ? current : { ...current, top: scrollTop });
      }
      anchor.current = null;
    }
  }, [layout, resolveScrollView, resolvedScroll, changingScope]);
  const restored = useRef(false);
  const jumped = useRef<typeof jump>(null);
  useLayoutEffect(() => {
    if (changingScope) {
      activeScope.current = browseScope;
      restored.current = false;
      setFocused(null);
      setFocusedDivider(null);
    }
    const view = resolveScrollView();
    if (!restored.current && (changingScope || layout.blocks.length) && view) {
      view.scrollTop = initialTop ?? 0;
      const top = view.scrollTop;
      setViewport(previous => previous.top === top ? previous : { ...previous, top });
      restored.current = true;
    }
  }, [layout, initialTop, resolveScrollView, resolvedScroll, browseScope, changingScope]);
  useLayoutEffect(() => {
    const view = resolveScrollView();
    if (!jump || jumped.current === jump || !view) return;
    const destination = layout.groups[sections.findIndex(section => section.id === jump.id)];
    if (!destination) return;
    jumped.current = jump;
    anchor.current = null;
    view.scrollTop = destination.top * scale;
    const top = view.scrollTop;
    setViewport(current => current.top === top ? current : { ...current, top });
    onJumped?.(jump);
  }, [jump, sections, layout, scale, resolveScrollView, resolvedScroll, onJumped]);
  let current: string | null = null;
  if (headings) {
    sections.forEach((section, index) => {
      if (!layout.emptyRuns.has(index) && (current === null || layout.groups[index].top <= logicalTop + 1)) current = section.id;
    });
    current ??= sections[0]?.id ?? null;
  }
  useEffect(() => { onActive(current); }, [current, onActive]);
  function renderSectionPath(section: PageSection, allowSingle = false) {
    const segments = section.pathSegments ?? [section];
    if (!onNavigateSection || (!allowSingle && segments.length <= 1)) return section.name;
    return <span className="catalog-section-path">{segments.map((segment, index) => <Fragment key={segment.id}>
      {index > 0 && <span className="catalog-section-sep" aria-hidden="true">&gt;</span>}
      <button type="button" className="catalog-section-crumb" title={segment.name} onClick={() => onNavigateSection(segment.id)}>{segment.name}</button>
    </Fragment>)}</span>;
  }
  return <div ref={root} className={`catalog-sections catalog-virtual${filter.kind === "tags" ? " catalog-tag-sections" : ""}`} aria-label="分类素材" style={{ height: Math.min(layout.height + 100, 8_000_000), position: "relative", overflow: "clip", overflowAnchor: "none" }} data-cached-pages={cache.current.size}>
    {sections.map((section, index) => {
      const group = layout.groups[index];
      const run = layout.emptyRuns.get(index);
      const nearViewport = group.top + group.height >= logicalTop - 500 && group.top <= logicalTop + viewport.height + 500;
      if (run) {
        if (run.first !== index) return null;
        const folders = sections.slice(index, run.end);
        // Keep the ordered section IDs available while the controls are virtualized.
        if (!nearViewport && (changingScope || focusedDivider !== section.id)) {
          return <Fragment key={section.id}>{folders.map(folder => <span key={folder.id} hidden data-catalog-section={folder.id}/>)}</Fragment>;
        }
        const dividerTop = group.top * scale;
        const spaceBelow = viewport.height - (dividerTop - top);
        const spaceAbove = dividerTop - top + EMPTY_DIVIDER_HEIGHT;
        const opensAbove = spaceBelow < 240 && spaceBelow < spaceAbove;
        const drawerSpace = Math.max(EMPTY_DIVIDER_HEIGHT, opensAbove ? spaceAbove : spaceBelow);
        return <div key={section.id} className={`connected-empty-divider${opensAbove ? " opens-above" : ""}`}
          style={{ top: dividerTop, height: EMPTY_DIVIDER_HEIGHT, "--connected-empty-drawer-space": `${drawerSpace}px` } as CSSProperties}
          onFocusCapture={() => setFocusedDivider(section.id)} onBlurCapture={event => {
            if (!event.currentTarget.contains(event.relatedTarget as Node)) setFocusedDivider(null);
          }}>
          <button type="button" className="connected-empty-divider-trigger" aria-label={`查看 ${run.end - run.first} 个空文件夹`}/>
          <div className="connected-empty-drawer">
            {folders.map(folder => <div key={folder.id} className="connected-empty-row" {...sectionImportAttributes(folder)}>
              <span className="catalog-section-title" title={folder.name} data-library-count="00 项">{renderSectionPath(folder, true)}</span>
            </div>)}
          </div>
        </div>;
      }
      return <section key={section.id} {...sectionImportAttributes(section)}
        data-tag-section={section.tagId ?? undefined} data-tag-name={section.tagId ? section.name : undefined}
        className={showEmpty && !section.count ? "is-empty" : undefined}
        aria-label={headings ? `${section.name}${section.tagId && filter.media === "images" ? "图片" : "素材"}` : undefined} style={{ position: "absolute", top: group.top * scale, height: group.height * scale, width: "100%" }}>
        {headings && (current === section.id || visible.some(block => block.section === index) || (showEmpty && !section.count && nearViewport)) && <h3 style={{ position: "absolute", width: "100%", top: Math.min(Math.max(group.top, logicalTop), group.top + group.height - 40) - logicalTop + top - group.top * scale }} className={`catalog-section-heading${current === section.id && top > 0 ? " is-pinned" : ""}`}>
          <span title={section.name} data-library-count={`${String(section.count).padStart(2, "0")} 项`} className={`catalog-section-title${current === section.id && top > 0 ? " library-floating-surface" : ""}`}>
            {renderSectionPath(section)}
          </span>
          {!section.count && emptySection && <span className="connected-empty-section">{folderEmptySection ? layout.emptyNotices.get(index) : emptySection(section.id)}</span>}
        </h3>}
        {visible.filter(block => block.section === index).map(block => {
          const local = cache.current.get(block.key);
          // Paint warm session pages immediately after local eviction. The pump
          // will restore them to the bounded local cache and update measurements.
          const snapshot = local ? undefined : catalogCache.peek<Omit<Page, "revision">>(`${pagePrefix}${block.key}`);
          const raw = snapshot && catalogCache.fresh(snapshot) ? { ...snapshot.value, revision: snapshot.revision } : local;
          const failed = errors.current.get(block.key);
          const error = failed?.revision === catalogCache.revision(colorFiltered, section.collection) ? failed.message : null;
          const page = raw && visiblePage(raw, pendingDeletion.size > 0);
          const geometry = page ? masonryGeometry(page.assets, viewport.width, width, block.columnTops, responsive) : null;
          return <div key={block.key} data-catalog-page={block.key} data-columns={geometry?.columns} className="folder-masonry catalog-virtual-page" style={{ position: "absolute", top: block.top - logicalTop + top - group.top * scale, height: block.height, pointerEvents: "none" }}
            onFocusCapture={() => setFocused(block.key)} onBlurCapture={event => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setFocused(null); }}>
            {error && <p className="catalog-error" role="alert" style={{ position: "relative", zIndex: 1, width: "fit-content", background: "var(--lt-screen)", pointerEvents: "auto" }}>{userErrorMessage(error, "素材列表暂时无法读取，请重试。")}<button onClick={() => { errors.current.delete(block.key); setTick(v => v + 1); }}>重试</button></p>}
            {!page && !error && <p className="catalog-hint" role="status">正在读取素材…</p>}
            {page?.assets.map((asset, index) => {
              const cell = geometry!.cells[index];
              const sourceIndex = page.sourceIndices?.[index] ?? index;
              // Cull inside a page too: tall portraits must not multiply DOM work.
              const y = block.top + cell.top;
              if (y + cell.height < logicalTop - 500 || y > logicalTop + viewport.height + 500) {
                if (focused !== block.key) return null;
              }
              if (renderItem) return renderItem(asset, { width: cell.width, height: cell.height, transform: `translate3d(${cell.left}px,${cell.top}px,0)`, pointerEvents: "auto" }, cell.ratio, { section: section.id, index: block.offset + sourceIndex }, page.revision);
              const locationOf = (shown: Asset): CatalogLocation => ({ section: section.id, index: block.offset + sourceIndex, assetId: shown.id });
              return <CatalogAssetCard key={section.projectId ? `${section.id}:${itemKey(asset)}` : itemKey(asset)} asset={asset} projectSection={section.projectId} group={page.groups[asset.id]} style={{ width: cell.width, height: cell.height, transform: `translate3d(${cell.left}px,${cell.top}px,0)`, pointerEvents: "auto" }}
                ratio={cell.ratio} selected={selected} revision={revision} onBrowseGroup={onBrowseGroup}
                onSelect={(shown, additive, range) => onSelect(shown, additive, range, locationOf(shown))}
                onActivate={onActivate ? shown => onActivate(shown, locationOf(shown)) : undefined}
                onOpen={shown => onOpen(shown, locationOf(shown))} onContextMenu={(shown,x,y) => onContextMenu(shown,x,y,locationOf(shown))}/>;
            })}
          </div>;
        })}
      </section>;
    })}
  </div>;
}
