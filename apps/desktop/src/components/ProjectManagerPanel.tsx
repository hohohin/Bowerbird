import { TacticalSelect } from "./TacticalSelect";
import { type CSSProperties, type PointerEvent, useEffect, useMemo, useState } from "react";
import { LayoutGrid, List, Search } from "lucide-react";
import { api } from "../lib/api";
import { useCatalogRevision } from "../lib/useCatalogRevision";
import { useStore } from "../store";
import { useThumbnailPinch } from "../lib/useThumbnailPinch";
import { ProjectFolder } from "./ProjectFolder";
import { ThumbnailSizeSlider } from "./ThumbnailSizeSlider";
import { OverlayScrollArea } from "./CollectionScrollArea";
import { ProjectManagerBackdrop } from "./ProjectManagerBackdrop";
import { ProjectCreateCard } from "./ProjectCreateCard";
import { MIN_THUMBNAIL_WIDTH } from "../lib/thumbnailSize";
import "./ProjectManagerPanel.css";
import "./ProjectCreateCard.css";

const projectCardTiltFrames = new WeakMap<HTMLDivElement, number>();

function tiltProjectCard(event: PointerEvent<HTMLDivElement>) {
  if (event.pointerType !== "mouse") return;
  const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  if (motion.matches) return;
  const { currentTarget: slot, clientX, clientY } = event;
  const pending = projectCardTiltFrames.get(slot);
  if (pending !== undefined) cancelAnimationFrame(pending);
  projectCardTiltFrames.set(slot, requestAnimationFrame(() => {
    projectCardTiltFrames.delete(slot);
    if (!slot.isConnected || motion.matches) return;
    const bounds = slot.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const x = (clientX - bounds.left) / bounds.width, y = (clientY - bounds.top) / bounds.height;
    slot.style.setProperty("--pm-tilt-x", `${((.5 - y) * 7).toFixed(2)}deg`);
    slot.style.setProperty("--pm-tilt-y", `${((x - .5) * 7).toFixed(2)}deg`);
    slot.style.setProperty("--pm-pointer-x", `${x * 100}%`);
    slot.style.setProperty("--pm-pointer-y", `${y * 100}%`);
  }));
}

function resetProjectCardTilt({ currentTarget: slot }: PointerEvent<HTMLDivElement>) {
  const pending = projectCardTiltFrames.get(slot);
  if (pending !== undefined) cancelAnimationFrame(pending);
  projectCardTiltFrames.delete(slot);
  slot.removeAttribute("style");
}

export function ProjectManagerPanel({ active, onCreate, onOpen, selection }: { active: boolean; onCreate?: () => void; onOpen?: () => void; selection?: { id: string | null; onSelect: (id: string) => void; onCancel?: () => void } }) {
  const projects = useStore(s => s.projects);
  const projectRoutePending = useStore(s => s.projectRoutePending);
  const [search, setSearch] = useState("");
  const [covers, setCovers] = useState<Awaited<ReturnType<typeof api.projectCovers>>>({});
  const catalogRevision = useCatalogRevision();
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [view, setView] = useState<"grid" | "list">("grid");
  const [sort, setSort] = useState("recent");
  const sharedWidth = useStore(s => s.projectsThumbnailWidth);
  const [pickerWidth, setPickerWidth] = useState(MIN_THUMBNAIL_WIDTH);
  const width = selection ? pickerWidth : sharedWidth;
  const pinchRef = useThumbnailPinch("projects");
  const visibleProjects = useMemo(() => projects.filter(p => !p.provisional && !p.archived_at), [projects]);
  useEffect(() => {
    if (!active) return;
    let current = true;
    setError("");
    void api.projectCovers().then(value => { if (current) setCovers(value); })
      .catch(e => { if (current) { setCovers({}); setError(String(e)); } });
    return () => { current = false; };
  }, [active, catalogRevision, revision, projects]);
  const groups = useMemo(() => {
    return visibleProjects.filter(p => p.name.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()))
      .sort((a, b) => sort === "name" ? a.name.localeCompare(b.name, "zh-CN") : (b.updated_at ?? b.created_at) - (a.updated_at ?? a.created_at))
      .map(project => {
        const cover = covers[project.id];
        return { project: { ...project, asset_count: cover?.asset_count ?? 0 }, paths: cover?.paths ?? [] };
      });
  }, [visibleProjects, covers, search, sort]);
  return <section aria-label={selection ? "选择素材库项目" : "项目管理"} className={`project-manager-panel home-projects-page${selection ? " is-library-picker" : ""}`}>
    {active && <ProjectManagerBackdrop />}
    {!selection && <aside className="project-manager-index" aria-label="项目目录">
      <span className="project-manager-count" aria-label={`${visibleProjects.length} 个项目`}>{String(visibleProjects.length).padStart(2, "0")}</span>
      <span className="project-manager-index-caption">个项目</span>
      <div className="project-manager-views" role="group" aria-label="项目展示方式">
        <button type="button" aria-label="网格视图" title="网格视图" aria-pressed={view === "grid"} onClick={() => setView("grid")}><LayoutGrid size={16} aria-hidden="true"/><span>网格浏览</span></button>
        <button type="button" aria-label="列表视图" title="列表视图" aria-pressed={view === "list"} onClick={() => setView("list")}><List size={16} aria-hidden="true"/><span>列表浏览</span></button>
      </div>
    </aside>}
    <div className="project-manager-main"><div className="project-manager-toolbar">
      {selection && <div className="library-project-picker-prompt">选择要查看素材库的项目{selection.onCancel && <button type="button" onClick={selection.onCancel}>取消</button>}</div>}
      <div className="project-manager-search"><Search size={18} aria-hidden="true"/><input aria-label="搜索项目" placeholder="搜索项目…" value={search} onChange={e => setSearch(e.target.value)}/></div>
      <TacticalSelect aria-label="项目排序" value={sort} disabled={!active || projectRoutePending} onValueChange={value => setSort(value)}><option value="recent">最近更新</option><option value="name">项目名称</option></TacticalSelect>
    </div>
    {error && <p className="project-manager-error" role="alert">项目封面加载失败 <button type="button" onClick={() => setRevision(r => r + 1)}>重试</button></p>}
    <div ref={selection ? undefined : pinchRef} className="project-manager-gallery">
      <OverlayScrollArea className="library-browser-scroll" viewportClassName="library-project-page" label="项目滚动条">
        <div className={`project-manager-grid is-${view}`} style={{ "--project-card-width": `${width + 100}px` } as CSSProperties}>
          {!selection && onCreate && <div className="project-manager-slot" onPointerMove={tiltProjectCard} onPointerLeave={resetProjectCardTilt}><ProjectCreateCard onCreate={onCreate} disabled={projectRoutePending}/></div>}
          {groups.map((group, index) =>
          <div key={group.project.id} className="project-manager-slot" onPointerMove={tiltProjectCard} onPointerLeave={resetProjectCardTilt}>
            <ProjectFolder group={group} detailed serial={index + 1} onOpen={onOpen} selection={selection}/>
          </div>
        )}</div>
        {!!search && !groups.length && <div className="library-page-empty">没有匹配的项目</div>}
        {selection && !search && !groups.length && <div className="library-page-empty">暂无可查看的项目</div>}
      </OverlayScrollArea>
    </div>
    <footer className="home-projects-footer"><ThumbnailSizeSlider scope="projects" appearance="project-manager" size={selection ? { width: pickerWidth, setWidth: setPickerWidth } : undefined}/></footer>
    </div>
  </section>;
}
