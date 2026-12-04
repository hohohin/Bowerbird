import { useCallback, useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import { catalogCache, type CatalogChange, type CatalogPreviewChange, type ConnectionProgress } from "./catalogCache";

const subscribers = new Set<() => void>();
const previewSubscribers = new Set<(change: CatalogPreviewChange) => void>();
const progressSubscribers = new Set<(progress: ConnectionProgress) => void>();
const reconnected = new Map<string, "waiting" | "scanning">();
export const waitingForConnectionScan = (rootId: string) => reconnected.has(rootId);
let listening: Promise<unknown> | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
export function invalidateCatalog() {
  publishChange();
}
function publishChange(change?: CatalogChange | null) {
  catalogCache.invalidate(change);
  notifyRevision();
}
function notifyRevision() {
  clearTimeout(timer);
  timer = setTimeout(() => { for (const notify of subscribers) notify(); }, 100);
}
export function subscribeCatalogPreviews(notify: (change: CatalogPreviewChange) => void) {
  previewSubscribers.add(notify);
  return () => { previewSubscribers.delete(notify); };
}
export function subscribeConnectionProgress(notify: (progress: ConnectionProgress) => void) {
  progressSubscribers.add(notify);
  return () => { progressSubscribers.delete(notify); };
}
function publishProgress(progress: ConnectionProgress) {
  catalogCache.updateConnectionProgress(progress);
  for (const notify of progressSubscribers) notify(progress);
}
export function markConnectionAvailable(rootId: string) {
  // The command response and the watcher may report the same recovery.
  if (reconnected.has(rootId)) return;
  reconnected.set(rootId, "waiting");
  publishProgress({ rootId, rootAvailable: true, scanning: true, error: null });
  publishChange({ rootIds: [rootId] });
}
export function observeCatalogChanges() {
  // Keep observing changes even when every library pane is closed.
  listening ??= Promise.all([
    listen<CatalogChange | null>("library://assets-changed", event => publishChange(event.payload)),
    listen<{ asset_id?: string; kind?: string } | null>("analyses://changed", event => {
      if (!event.payload?.kind || event.payload.kind === "caption") publishChange();
    }),
    listen<CatalogPreviewChange>("library://previews-changed", event => {
      if (!event.payload?.assets?.length) return;
      catalogCache.updatePreviews(event.payload);
      for (const notify of previewSubscribers) notify(event.payload);
      notifyRevision();
    }),
    listen<ConnectionProgress>("library://connection-progress", event => {
      const progress = event.payload;
      if (!progress?.rootId) return;
      const phase = progress.folderId || progress.activeFolderId ? undefined : reconnected.get(progress.rootId);
      // A previous scan may finish while the reconnect scan is still queued.
      if (phase === "waiting" && !progress.scanning) return;
      if (phase && progress.scanning) reconnected.set(progress.rootId, "scanning");
      if (phase === "scanning" && !progress.scanning) reconnected.delete(progress.rootId);
      publishProgress(progress);
      if (phase === "scanning" && !progress.scanning) publishChange({ rootIds: [progress.rootId] });
    }),
    listen<{ rootId: string; available: boolean }>("library://connection-availability", event => {
      const change = event.payload;
      if (!change?.rootId || typeof change.available !== "boolean") return;
      if (change.available) {
        markConnectionAvailable(change.rootId);
        return;
      }
      reconnected.delete(change.rootId);
      publishProgress({ rootId: change.rootId, rootAvailable: false, scanning: false, error: null });
      publishChange({ rootIds: [change.rootId] });
    }),
  ]).catch(error => {
    listening = undefined;
    console.warn("catalog change listener", error);
  });
  return listening;
}
function subscribe(notify: () => void) {
  subscribers.add(notify);
  void observeCatalogChanges();
  return () => { subscribers.delete(notify); };
}
export function useCatalogRevision(colorFiltered = false) {
  const snapshot = useCallback(() => catalogCache.revision(colorFiltered), [colorFiltered]);
  return useSyncExternalStore(subscribe, snapshot);
}
