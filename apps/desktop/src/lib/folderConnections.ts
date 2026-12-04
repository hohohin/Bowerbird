import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import type { Asset } from "./types";
import { useLocalFileMode } from "./localFileMode.ts";

export interface FolderConnection {
  id: string; parent_id: string | null; root_id: string; name: string; path: string;
  available: boolean; count: number; scanning: boolean; error: string | null;
}
export interface ConnectionEntry {
  id: string; folder_id: string; asset_id: string; name: string; path: string;
  is_reference: boolean; available: boolean; has_analysis?: boolean; version?: string | null; asset: Asset; group?: ConnectionEntry[];
}
export interface ConnectionFilter { generated?: boolean | null; color?: string | null; grouped?: boolean; query?: string; firstAssetId?: string }
export type ConnectionMedia = "all" | "images" | "videos" | "audios" | "texts" | null;
async function entryBatches(command: string, ids: string[], key: string, args: Record<string, unknown> = {}) {
  for (let offset = 0; offset < ids.length; offset += 2000) await invoke<void>(command, { ...args, [key]: ids.slice(offset, offset + 2000) });
}
async function resolveEntries(ids: string[], isCurrent: (() => boolean) | undefined, verifyOriginals: boolean) {
  const result: ConnectionEntry[] = [];
  for (let offset = 0; offset < ids.length; offset += 2000) {
    if (isCurrent && !isCurrent()) return [];
    const batch = { ids: ids.slice(offset, offset + 2000) };
    result.push(...await invoke<ConnectionEntry[]>("resolve_connection_entries", verifyOriginals ? batch : { ...batch, verifyOriginals: false }));
  }
  return result;
}
export const folderConnections = {
  list: (projectId: string | null = null, media: ConnectionMedia = null, filter: ConnectionFilter = {}) => invoke<FolderConnection[]>("folder_connections", { projectId, filter, media: media === "all" ? null : media }),
  connect: (path: string, projectId: string | null = null) => invoke<string>("connect_folder", { path, projectId }),
  refresh: (folderId: string | null = null, force = true) => invoke<void>("refresh_folder_connections", { folderId, force }),
  page: (folderId: string | null, offset: number, limit: number, media: ConnectionMedia = null, projectId: string | null = null, filter: ConnectionFilter = {}) => invoke<ConnectionEntry[]>("connection_entries", { folderId, offset, limit, filter, media: media === "all" ? null : media, projectId }),
  ids: async (folderId: string | null = null, media: ConnectionMedia = null, projectId: string | null = null, start = 0, count = Infinity, filter: ConnectionFilter = {}, subtree = false) => {
    const result: string[] = [];
    for (let offset = start; offset < start + count; offset += 2000) {
      const limit = Math.min(2000, start + count - offset);
      const page = await invoke<string[]>("connection_entry_ids", { folderId, filter, media: media === "all" ? null : media, projectId, offset, limit, subtree });
      result.push(...page); if (page.length < limit) break;
    }
    return result;
  },
  resolve: (ids: string[], isCurrent?: () => boolean) => resolveEntries(ids, isCurrent, true),
  resolveIndexed: (ids: string[], isCurrent?: () => boolean) => resolveEntries(ids, isCurrent, false),
  references: (assetIds: string[], folderId: string) => entryBatches("create_material_references", assetIds, "assetIds", { folderId }),
  create: (parentId: string | null, name: string, path: string | null = null, projectId: string | null = null) => invoke<string>("create_connected_collection", { parentId, name, path, projectId }),
  renameFolder: (id: string, name: string) => invoke<void>("rename_connected_collection", { id, name }),
  moveFolder: (id: string, targetId: string) => invoke<void>("move_connected_collection", { id, targetId }),
  disconnect: (id: string) => invoke<void>("disconnect_folder", { id }),
  relocate: (id: string, path: string) => invoke<void>("relocate_folder", { id, path }),
  trashFolder: (id: string) => invoke<void>("trash_connected_collection", { id }),
  renameEntry: (id: string, name: string) => invoke<void>("rename_connection_entry", { id, name }),
  moveEntries: (ids: string[], folderId: string) => entryBatches("move_connection_entries", ids, "ids", { folderId }),
  removeReferences: (ids: string[]) => entryBatches("remove_connection_references", ids, "ids"),
};

// Retain a connect request while the destination view is still mounting.
export const useConnectedNavigation = create<{ id: string | null; paneId: string | null; sequence: number }>(() => ({ id: null, paneId: null, sequence: 0 }));
export function navigateConnectedFolder(id: string, paneId: string | null = null, mode = useLocalFileMode) {
  mode.getState().selectHierarchy({ kind: "folders", folderId: id });
  mode.getState().setOpen(true);
  useConnectedNavigation.setState(state => ({ id, paneId, sequence: state.sequence + 1 }));
}

export function connectedRows(folders: FolderConnection[]) {
  return folderRows(folders, null);
}

export function connectedSubtreeRows(folders: FolderConnection[], folderId: string) {
  const root = folders.find(item => item.id === folderId);
  return root ? folderRows(folders, root) : [];
}

export function foldConnectedFolderSections(rows: readonly { item: FolderConnection }[], searching: boolean) {
  const parents = new Set(rows.map(({ item }) => item.parent_id));
  const folded = new Map(rows.filter(({ item }) => item.count === 0 && parents.has(item.id))
    .map(({ item }) => [item.id, item]));
  return rows.flatMap(({ item }) => {
    if (folded.has(item.id) || (searching && item.count <= 0)) return [];
    const pathSegments = [{ id: item.id, name: item.name }];
    let parent = item.parent_id ? folded.get(item.parent_id) : undefined;
    while (parent) {
      pathSegments.push({ id: parent.id, name: parent.name });
      parent = parent.parent_id ? folded.get(parent.parent_id) : undefined;
    }
    pathSegments.reverse();
    return [{ item, pathSegments }];
  });
}

function folderRows(folders: FolderConnection[], root: FolderConnection | null) {
  const result: { item: FolderConnection; depth: number }[] = [], seen = new Set<string>();
  const children = new Map<string | null, FolderConnection[]>();
  for (const item of folders) { const siblings = children.get(item.parent_id); if (siblings) siblings.push(item); else children.set(item.parent_id, [item]); }
  function visit(parent: string | null, depth: number) {
    for (const item of children.get(parent) ?? []) {
      if (seen.has(item.id)) continue;
      seen.add(item.id); result.push({ item, depth }); visit(item.id, depth + 1);
    }
  }
  if (root) { seen.add(root.id); result.push({ item: root, depth: 0 }); visit(root.id, 1); }
  else visit(null, 0);
  return result;
}
