import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const server = await createServer({
  root: fileURLToPath(new URL('../', import.meta.url)),
  configFile: false,
  cacheDir: '.tmp/folder-path-folding/vite',
  server: { middlewareMode: true, hmr: false, watch: null },
});
try {
  const { connectedRows, connectedSubtreeRows, foldConnectedFolderSections } = await server.ssrLoadModule('/src/lib/folderConnections.ts');
  const folder = (id, name, parent_id, count, available = true) => ({
    id, name, parent_id, count, available, root_id: parent_id ? 'root' : id,
    path: `/fixture/${id}`, scanning: false, error: null,
  });
  const root = folder('root', 'Bowerbird', null, 0);
  const a = folder('a', 'A文件夹', 'root', 0);
  const a1 = folder('a1', 'A.1文件夹', 'a', 12);
  const b = folder('b', 'B文件夹', 'root', 3);
  const empty = folder('empty', '空目录', 'root', 0);
  const offline = folder('offline', '离线目录', null, 0, false);
  const section = (item, ...ancestors) => ({
    item,
    pathSegments: [...ancestors, item].map(({ id, name }) => ({ id, name })),
  });
  const fold = (folders, searching = false) => foldConnectedFolderSections(connectedRows(folders), searching);

  assert.deepEqual(fold([root, a, a1]), [section(a1, root, a)], 'empty chain is folded in full');
  const populatedA = { ...a, count: 5 };
  assert.deepEqual(fold([root, populatedA, b]), [section(populatedA, root), section(b, root)], 'each branch carries the shared prefix');
  const populatedRoot = { ...root, count: 2 };
  assert.deepEqual(fold([populatedRoot, a, a1]), [section(populatedRoot), section(a1, a)], 'a populated ancestor keeps its own section');
  assert.deepEqual(fold([root, a, a1, empty, offline]), [section(a1, root, a), section(empty, root), section(offline)], 'empty leaves keep their section and prefix');
  assert.deepEqual(fold([root, a, a1, b, empty, offline], true), [section(a1, root, a), section(b, root)], 'search keeps only hits with their folded prefixes');
  assert.deepEqual(foldConnectedFolderSections(connectedSubtreeRows([root, a, a1], 'a'), false), [section(a1, a)], 'prefixes stay inside the requested subtree');
  console.log('PASS folder path folding: chains, branches, populated ancestors, empty leaves, search and subtree scope');
} finally {
  await server.close();
}
