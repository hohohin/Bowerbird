import { useStore } from "../store";
import { folderConnections } from "./folderConnections";
import { materialCatalog } from "./materialCatalog";
import { isPendingOriginal } from "./pendingOriginalDeletion";
import { isVideoAsset } from "./videoGeneration";
import type { Asset } from "./types";

export type VideoBatchItem = { id: string; name: string };
export type VideoBatchScope = { projectId: string | null; label: string; folderId?: string; assetIds?: string[]; assets?: VideoBatchItem[] };

export function selectedVideoBatchScope(assets: readonly (Asset | undefined)[], projectId: string | null): VideoBatchScope | null {
  const items = new Map<string, VideoBatchItem>();
  for (const asset of assets) {
    if (asset && !items.has(asset.id) && isVideoAsset(asset) && !isPendingOriginal(asset.id, asset.store_path)) {
      items.set(asset.id, { id: asset.id, name: asset.name });
    }
  }
  return items.size ? { projectId, label: `已选视频（${items.size} 个）`, assetIds: [...items.keys()], assets: [...items.values()] } : null;
}

export async function videoBatchScopeItems(scope: VideoBatchScope, descendants: boolean, isCurrent: () => boolean): Promise<VideoBatchItem[]> {
  const items = new Map<string, VideoBatchItem>();
  function add(id: string, name?: string, path?: string | null) {
    if (!items.has(id) && !isPendingOriginal(id, path)) items.set(id, { id, name: name || id });
  }
  if (scope.assets) {
    for (const item of scope.assets) add(item.id, item.name);
  } else if (scope.assetIds) {
    const known = new Map(useStore.getState().assets.map(asset => [asset.id, asset]));
    for (const id of scope.assetIds) {
      const asset = known.get(id);
      add(id, asset?.name, asset?.store_path);
    }
  } else if (scope.folderId) {
    const folders = [scope.folderId];
    if (descendants) {
      const listed = await folderConnections.list(scope.projectId, "videos");
      const children = new Map<string, string[]>();
      for (const folder of listed) {
        if (!folder.parent_id || !folder.available) continue;
        const siblings = children.get(folder.parent_id) ?? [];
        siblings.push(folder.id);
        children.set(folder.parent_id, siblings);
      }
      const seen = new Set(folders);
      for (const folder of folders) {
        for (const child of children.get(folder) ?? []) {
          if (seen.has(child)) continue;
          seen.add(child);
          folders.push(child);
        }
      }
    }
    for (const folderId of folders) {
      if (!isCurrent()) break;
      const entries = await folderConnections.ids(folderId, "videos", scope.projectId);
      for (const entry of await folderConnections.resolve(entries, isCurrent)) {
        if (entry.available) add(entry.asset_id, entry.name);
      }
    }
  } else {
    const filter = { kind: "all", id: null, projectId: scope.projectId, media: "videos", query: "", generated: null, color: null } as const;
    let after: string | null = null;
    do {
      const page = await materialCatalog.graphPage(filter, after);
      after = page.after;
      for (const asset of page.assets) {
        add(asset.id, asset.name, asset.store_path);
      }
    } while (after && isCurrent());
  }
  return [...items.values()];
}

export async function videoBatchScopeIds(scope: VideoBatchScope, descendants: boolean, isCurrent: () => boolean): Promise<string[]> {
  return (await videoBatchScopeItems(scope, descendants, isCurrent)).map(item => item.id);
}
