import assert from 'node:assert/strict';
import { mkdir, stat } from 'node:fs/promises';
import { createServer } from 'vite';
import { chromium } from '../../html-renderer/node_modules/playwright/index.mjs';
import { checkContextLookup, checkContextRangeSelection } from './helpers/catalog-context-selection.mjs';

const server = await createServer({ cacheDir: '.tmp/connected-collections/vite', server: { host: '127.0.0.1', port: 17951, strictPort: true, hmr: false, watch: null } });
await server.listen();
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 840 }, reducedMotion: 'reduce' });
const thumbnailWidth = 160;
await page.addInitScript(width => localStorage.setItem('bowerbird.libraryThumbnailWidth', String(width)), thumbnailWidth);
const errors = []; page.on('pageerror', error => errors.push(error.message));
const row = id => page.locator(`[data-collection-id="${id}"]`);
const card = id => page.locator(`[data-connection-entry="${id}"] .folder-media-card`);
const active = async id => page.waitForFunction(id => document.querySelector(`[data-collection-id="${id}"]`)?.getAttribute('aria-selected') === 'true', id);
const allFolders = () => page.getByRole('button', { name: '全部文件夹素材', exact: true });
const section = id => page.locator(`[data-catalog-section="${id}"]`);
const scroller = page.locator('.catalog-scroller');
const dividerFor = id => page.locator('.connected-empty-divider').filter({ has: section(id) });
const menu = name => page.getByRole('menuitem', { name, exact: true });
const dialog = () => page.getByRole('dialog');
const captureTargetAt = locator => locator.evaluate(async element => {
  const { captureDropMessage, resolveCaptureDropTarget } = await import('/src/lib/captureDropTarget.ts');
  const target = resolveCaptureDropTarget(element, { activeProjectId: null, projects: [] });
  return { id: target.id, message: captureDropMessage(target) };
});
async function navigate(id) { await row(id).click(); await active(id); await page.waitForTimeout(120); }
async function context(id) { await card(id).click({ button: 'right' }); await page.getByRole('menu').waitFor(); }
async function checkRelocation() {
  await page.goto('http://127.0.0.1:17951/scripts/fixtures/connected-collections/preview.html?relocation');
  await allFolders().click();
  await navigate('second');
  const status = page.locator('.catalog-gallery .connected-status');
  const openMore = async (id = 'second', name = '另一目录') => {
    await row(id).hover();
    await row(id).getByRole('button', { name: '「' + name + '」的更多操作' }).click();
  };
  const relocate = status.getByRole('button', { name: '重新定位', exact: true });
  const currentRevision = () => page.evaluate(async () => (await import('/src/lib/catalogCache.ts')).catalogCache.revision());
  const requestCount = command => page.evaluate(command => window.requests.filter(r => r.command === command).length, command);

  await page.evaluate(() => {
    Object.assign(window.folders.find(f => f.id === 'second'), { path: '\\\\?\\E:\\fixture\\second', available: false });
    window.connectionAvailability({ rootId: 'second', available: false });
    window.picker = new Promise(resolve => { window.cancelPicker = () => resolve(null); });
  });
  await status.getByText(/已离线/).waitFor();
  const beforeCancel = await currentRevision();
  await openMore();
  assert.equal(await menu('断开连接').isEnabled(), true);
  assert.equal(await menu('重新定位').isEnabled(), true);
  assert.equal(await menu('重命名文件夹').isDisabled(), true);
  assert.equal(await menu('移动文件夹').isDisabled(), true);
  assert.equal(await menu('移到回收站').count(), 0);
  await menu('重新定位').click();
  await page.waitForFunction(() => window.requests.some(r => r.command === 'plugin:dialog|open'));
  const options = await page.evaluate(() => window.requests.find(r => r.command === 'plugin:dialog|open').args.options);
  assert.equal(options.defaultPath, undefined);
  assert.equal(options.title, '选择「另一目录」的新位置');
  await openMore();
  assert.equal(await menu('断开连接').isEnabled(), true);
  assert.equal(await menu('重新定位').isEnabled(), true);
  await menu('重新定位').click();
  assert.equal(await requestCount('plugin:dialog|open'), 1, 'a second click cannot open a second directory picker');
  await page.evaluate(() => window.cancelPicker());
  await openMore();
  assert.equal(await menu('断开连接').isEnabled(), true);
  assert.equal(await menu('重新定位').isEnabled(), true);
  assert.equal(await requestCount('relocate_folder'), 0);
  assert.equal(await currentRevision(), beforeCancel);

  await page.evaluate(() => {
    window.picker = 'F:\\fixture\\second';
    window.relocateError = 'native relocation failed';
    window.relocateGate = new Promise(resolve => { window.finishRelocate = () => { window.relocateGate = null; resolve(); }; });
  });
  await menu('重新定位').click();
  await status.getByText('正在重新定位「另一目录」…', { exact: true }).waitFor();
  assert.equal(await relocate.isDisabled(), true);
  await openMore();
  assert.equal(await menu('断开连接').isDisabled(), true);
  assert.equal(await menu('重新定位').isDisabled(), true);
  await page.keyboard.press('Escape');
  await openMore('offline', '离线目录');
  assert.equal(await menu('断开连接').isEnabled(), true);
  assert.equal(await menu('重新定位').isEnabled(), true);
  await page.keyboard.press('Escape');
  await page.evaluate(() => window.finishRelocate());
  await page.getByRole('alert').getByText('重新定位文件夹失败，请确认所选目录与原目录一致后重试', { exact: true }).waitFor();
  assert.equal(await relocate.isEnabled(), true);
  await openMore();
  assert.equal(await menu('断开连接').isEnabled(), true);
  assert.equal(await menu('重新定位').isEnabled(), true);

  await page.evaluate(() => {
    window.relocateError = null;
    window.catalogGate = new Promise(resolve => { window.finishRead = resolve; });
  });
  await menu('重新定位').click();
  await page.getByText('文件夹已重新定位，正在同步素材', { exact: true }).waitFor();
  const offlineRow = row('second').locator('[aria-label="连接不可用"]');
  await offlineRow.waitFor({ state: 'detached' });
  assert.deepEqual(await page.evaluate(() => window.requests.filter(r => r.command === 'relocate_folder').at(-1).args),
    { id: 'second', path: 'F:\\fixture\\second' });
  await page.evaluate(() => { window.finishRead(); window.catalogGate = null; });
  await page.waitForFunction(() => document.querySelector('[data-collection-id="second"]')?.title === 'F:\\fixture\\second');
  assert.equal(await offlineRow.count(), 0);

  await page.evaluate(() => {
    window.connectionProgress({ rootId: 'second', scanning: true, error: null });
    window.connectionAvailability({ rootId: 'second', available: true });
    window.connectionProgress({ rootId: 'second', scanning: false, error: null });
  });
  await status.waitFor({ state: 'detached' });

  await page.evaluate(() => {
    window.folders.find(f => f.id === 'second').available = false;
    window.connectionAvailability({ rootId: 'second', available: false });
    window.catalogGate = new Promise(resolve => { window.finishRead = resolve; });
  });
  await offlineRow.waitFor();
  await page.getByRole('button', { name: '建立连接', exact: true }).click();
  await offlineRow.waitFor({ state: 'detached' });
  await active('second');
  await page.evaluate(() => {
    window.folders.find(f => f.id === 'second').available = true;
    window.connectionProgress({ rootId: 'second', scanning: true, error: null });
    window.connectionProgress({ rootId: 'second', scanning: false, error: null });
    window.finishRead();
    window.catalogGate = null;
  });
  await status.waitFor({ state: 'detached' });
  assert.deepEqual(await page.evaluate(async () => {
    const { userErrorMessage } = await import('/src/lib/userError.ts');
    return [21, 1167, 55].map(code => userErrorMessage('storage failure (os error ' + code + ')'));
  }), Array(3).fill('外接盘或存储设备当前不可用，请检查连接后重试'));
}
async function scrollToSection(id) {
  await section(id).evaluate(el => { el.closest('.catalog-scroller').scrollTop = el.offsetTop; });
  await section(id).locator('.catalog-section-heading').waitFor();
}
async function hoverInPlace(locator) {
  const { x, y, width, height } = await locator.boundingBox();
  await page.mouse.move(x + width / 2, y + height / 2);
}
async function checkGalleryWidth(width) {
  await page.setViewportSize({ width, height: 840 });
  const columns = await scroller.evaluate((el, preferred) => Math.floor((el.clientWidth - 8) / (preferred + 8)), thumbnailWidth);
  await page.locator(`[data-catalog-page="root:0"][data-columns="${columns}"]`).waitFor();
  const rightGap = await scroller.evaluate(el => el.getBoundingClientRect().right - Math.max(
    ...[...el.querySelectorAll('[data-catalog-page="root:0"] .connected-media')].map(card => card.getBoundingClientRect().right),
  ));
  assert.ok(Math.abs(rightGap - 8) < 2, `expected the rightmost card near the scroller edge at ${width}px, got a ${rightGap}px gap`);
  return columns;
}
async function checkEmptyDivider(id, viewportWidth, screenshot) {
  await section('second').evaluate(el => { el.closest('.catalog-scroller').scrollTop = el.offsetTop - 16; });
  await card('second-0').waitFor();
  await section('nested').locator('.is-pinned').waitFor({ state: 'attached' });
  const divider = dividerFor(id);
  const trigger = divider.getByRole('button', { name: '查看 1 个空文件夹' });
  const drawer = divider.locator('.connected-empty-drawer');
  const { y, height } = await divider.boundingBox();
  assert.equal(height, 16);
  assert.ok(Math.abs(y - (await scroller.boundingBox()).y) < 1);
  assert.equal((await section('second').boundingBox()).y - y, 16);
  assert.equal(await drawer.evaluate(el => getComputedStyle(el).visibility), 'hidden');
  assert.equal(await drawer.evaluate(el => getComputedStyle(el).opacity), '0');
  assert.equal(await trigger.getAttribute('title'), null);
  const before = await card('second-0').boundingBox();
  const scrollHeight = await scroller.evaluate(el => el.scrollHeight);
  await hoverInPlace(trigger);
  const crumb = drawer.getByRole('button', { name: '空集合', exact: true });
  await crumb.waitFor();
  await hoverInPlace(crumb);
  assert.equal(await drawer.evaluate(el => getComputedStyle(el).opacity), '1');
  assert.equal(await divider.locator('.is-pinned').count(), 0);
  assert.deepEqual(await card('second-0').boundingBox(), before, 'expanding the drawer keeps the next card in place');
  assert.equal(await scroller.evaluate(el => el.scrollHeight), scrollHeight);
  await page.screenshot({ path: screenshot });
  assert.ok((await stat(screenshot)).size > 0);
  await page.mouse.move(viewportWidth - 10, 0);
  await drawer.waitFor({ state: 'hidden' });
  return { divider, trigger, drawer, crumb };
}
async function checkExpandedEmpty(id, label, notice, path = label) {
  const expanded = section(id);
  assert.equal(await expanded.evaluate(el => el.matches('section.is-empty')), true);
  assert.equal((await expanded.boundingBox()).height, 40);
  assert.equal(await expanded.locator('.catalog-section-title').getAttribute('title'), path);
  assert.equal(await expanded.getAttribute('data-file-import-collection-id'), id);
  assert.equal(await expanded.getAttribute('data-file-import-collection-name'), label);
  if (notice) await expanded.getByText(notice, { exact: true }).waitFor();
}
async function checkTreeIndent() {
  const [root, second, child, empty, nested] = await Promise.all(['root', 'second', 'child', 'empty', 'nested'].map(async id =>
    (await row(id).locator('.catalog-tree-name').boundingBox()).x));
  assert.equal(root, second, 'root names align with and without an expand arrow');
  assert.equal(child, empty, 'sibling names align with and without an expand arrow');
  assert.ok(nested > child, 'child names are indented according to depth');
  for (const id of ['root', 'second', 'offline']) assert.equal(await row(id).locator('[data-folder-glyph]').count(), 1);
  for (const id of ['child', 'empty', 'nested']) assert.equal(await row(id).locator('[data-folder-glyph]').count(), 0);
}
try {
  await mkdir('.tmp/connected-collections', { recursive: true });
  await page.goto('http://127.0.0.1:17951/scripts/fixtures/connected-collections/preview.html');
  await allFolders().click();
  await card('root-0').waitFor();
  const initialColumns = await checkGalleryWidth(1280);
  assert.ok(initialColumns >= 6);
  assert.ok(await checkGalleryWidth(1600) > initialColumns);
  assert.ok(await checkGalleryWidth(900) < initialColumns);
  await checkGalleryWidth(1280);
  await checkTreeIndent();
  await checkContextLookup(page, index => card(`root-${index}`), page.getByRole('button', { name: '取消选择', exact: true }),
    { idsCommand: 'connection_entry_ids', lookupCommand: 'resolve_connection_entries', firstId: 'root-0', secondId: 'root-1', coldId: 'root-124' });
  await checkContextRangeSelection(page, index => card(`root-${index}`), page.locator('.catalog-selection').getByRole('button', { name: '取消选择', exact: true }));
  await card('root-0').click({ modifiers: ['Shift'] });
  await card('root-1').click();
  assert.equal(await card('root-1').getAttribute('aria-pressed'), 'true', 'the first Shift selection must keep subsequent clicks in selection mode');
  assert.equal(await page.getByRole('dialog').count(), 0, 'selection must not open a media preview');
  assert.equal(await page.evaluate(() => window.requests.some(r => r.command === 'external_files_media')), false);
  await card('root-0').click();
  assert.equal(await card('root-0').getAttribute('aria-pressed'), 'false', 'plain clicks toggle items while selecting');
  await card('root-3').click({ modifiers: ['Shift'] });
  await page.waitForFunction(() => document.querySelector('[data-connection-entry="root-2"] .folder-media-card')?.getAttribute('aria-pressed') === 'true');
  await page.locator('.catalog-selection').getByRole('button', { name: '取消选择', exact: true }).click();
  assert.deepEqual(await page.locator('[data-catalog-section]').evaluateAll(items => items.map(item => item.dataset.catalogSection)), ['root', 'child', 'nested', 'empty', 'second', 'offline']);
  assert.equal(await page.getByText(/父文件夹|子文件夹|全部展开/).count(), 0);
  const plus = row('child').getByRole('button', { name: /新建文件夹/ });
  assert.equal(await plus.evaluate(el => getComputedStyle(el.parentElement).opacity), '0');
  assert.equal(await plus.locator('svg').getAttribute('width'), '12');
  await row('child').hover();
  assert.equal(await plus.evaluate(el => getComputedStyle(el.parentElement).opacity), '1');
  await page.mouse.move(1270, 0);
  assert.equal(await plus.evaluate(el => getComputedStyle(el.parentElement).opacity), '0');
  await plus.focus();
  assert.equal(await plus.evaluate(el => getComputedStyle(el.parentElement).opacity), '1');
  await plus.press('Enter'); await page.getByRole('dialog', { name: '新建文件夹', exact: true }).waitFor(); await page.keyboard.press('Escape');
  const heading = page.locator('.library-folder-heading');
  const rootPlus = heading.getByRole('button', { name: '新建文件夹', exact: true });
  assert.equal(await rootPlus.isVisible(), true);
  await page.mouse.move(1270, 0);
  const { divider, trigger, drawer } = await checkEmptyDivider('empty', 1280, '.tmp/connected-collections/compact-empty-dark.png');
  await scroller.evaluate(el => {
    const divider = el.querySelector('.connected-empty-divider');
    el.scrollTop = divider.offsetTop - el.clientHeight + 24;
  });
  await hoverInPlace(trigger);
  await drawer.waitFor();
  const [viewportBox, drawerBox] = await Promise.all([scroller.boundingBox(), drawer.boundingBox()]);
  assert.ok(drawerBox.y >= viewportBox.y && drawerBox.y + drawerBox.height <= viewportBox.y + viewportBox.height,
    'the drawer stays inside the scroll viewport near its lower edge');
  await page.mouse.move(1270, 0);
  await drawer.waitFor({ state: 'hidden' });
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
  await page.setViewportSize({ width: 900, height: 840 });
  await page.waitForFunction(columns => !!document.querySelector(`[data-catalog-page][data-columns="${columns}"]`),
    await scroller.evaluate((el, preferred) => Math.floor((el.clientWidth - 8) / (preferred + 8)), thumbnailWidth));
  const { crumb } = await checkEmptyDivider('empty', 900, '.tmp/connected-collections/compact-empty-light.png');
  await checkTreeIndent();
  await trigger.focus();
  await drawer.waitFor();
  await page.keyboard.press('Tab');
  assert.equal(await crumb.evaluate(el => el === document.activeElement), true);
  await scroller.evaluate(el => { el.scrollTop = 0; });
  await card('root-0').waitFor();
  assert.equal(await crumb.evaluate(el => el === document.activeElement), true, 'a focused divider remains mounted outside the overscan range');
  await allFolders().focus();
  await divider.waitFor({ state: 'detached' });
  await scrollToSection('offline');
  await checkExpandedEmpty('offline', '离线目录', '文件夹已离线');
  await scroller.evaluate(el => { el.scrollTop = el.querySelector('[data-catalog-section="second"]').offsetTop - 16; });
  await trigger.focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await active('empty');
  assert.deepEqual(await page.locator('[data-catalog-section]').evaluateAll(items => items.map(item => item.dataset.catalogSection)), ['empty']);
  await checkExpandedEmpty('empty', '空集合');
  assert.equal(await page.locator('.connected-empty-divider').count(), 0);
  await page.setViewportSize({ width: 1280, height: 840 });
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  await navigate('offline');
  await checkExpandedEmpty('offline', '离线目录', '文件夹已离线');
  assert.equal(await page.locator('.connected-empty-divider').count(), 0);
  await navigate('root');
  assert.ok((await page.evaluate(() => window.requests.filter(r => r.command === 'connection_entries'))).every(r => r.args.limit <= 60));
  assert.ok(await page.locator('[data-connection-entry]').count() < 125);
  await navigate('child');
  await page.locator('.catalog-scroller').evaluate(el => { el.scrollTop += 40; });
  await page.waitForFunction(() => document.querySelector('.catalog-section-heading.is-pinned .catalog-section-title')?.textContent === '风景');
  await card('ref-one').click({ modifiers: [process.platform === 'darwin' ? 'Meta' : 'Control'] }); await card('ref-two').click({ modifiers: [process.platform === 'darwin' ? 'Meta' : 'Control'] });
  assert.equal(await card('ref-one').getAttribute('aria-pressed'), 'true'); assert.equal(await card('ref-two').getAttribute('aria-pressed'), 'true');
  assert.equal(await card('child-0').getAttribute('aria-pressed'), 'false');
  await page.evaluate(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (command === 'local_classification_labels') return [{ id: 'tag', name: '测试标签' }];
      if (command === 'local_classification_example') { window.tagWrite = args; return; }
      return invoke(command, args);
    };
  });
  const tagsTrigger = page.locator('.catalog-selection').getByRole('button', { name: '标签', exact: true });
  await tagsTrigger.click();
  const tags = page.getByRole('dialog', { name: '编辑标签', exact: true });
  await tags.getByText('已选 1 项素材', { exact: true }).waitFor();
  await tags.getByRole('radio', { name: '测试标签', exact: true }).check();
  await tags.getByRole('button', { name: '添加标签', exact: true }).click();
  await tags.getByText('添加标签「测试标签」完成 · 已处理 1 项', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.tagWrite.assetIds), ['root-0'], 'tagging applies to the asset shared by both references');
  await tags.getByRole('button', { name: '关闭', exact: true }).click();
  await page.waitForFunction(() => document.activeElement?.textContent.trim() === '标签');
  await page.locator('.catalog-selection').getByRole('button', { name: '添加到文件夹', exact: true }).click();
  await dialog().getByText('另一目录', { exact: true }).click(); await dialog().getByRole('button', { name: '添加', exact: true }).click();
  await dialog().waitFor({ state: 'detached' });
  assert.deepEqual(await page.evaluate(() => window.requests.find(r => r.command === 'start_file_task').args.request), { kind: 'add', ids: ['root-0'], folderId: 'second' });
  await context('ref-one'); await menu('重命名').click(); await dialog().getByRole('textbox').fill('新分身'); await dialog().getByRole('button', { name: '重命名分身', exact: true }).click();
  assert.equal(await page.evaluate(() => window.entries.find(e => e.id === 'root-0').name), 'root-0.png');
  await context('ref-one'); await menu('删除').click(); await menu('删除此分身').click(); await dialog().getByRole('button', { name: '删除此分身', exact: true }).click();
  assert.ok(await page.evaluate(() => window.entries.some(e => e.id === 'root-0') && !window.entries.some(e => e.id === 'ref-one')));
  await row('child').hover(); await plus.click(); await dialog().getByRole('textbox').fill('新集合'); await dialog().getByRole('button', { name: '保存', exact: true }).click();
  const created = await page.evaluate(() => window.folders.find(f => f.name === '新集合').id); await active(created);
  assert.equal(await page.evaluate(() => window.requests.find(r => r.command === 'create_connected_collection').args.parentId), 'child');
  await navigate('root'); await row('root').getByRole('button', { name: '收起素材目录' }).click();
  assert.equal(await row('nested').count(), 0);
  await scrollToSection('nested');
  assert.equal(await row('nested').count(), 0);
  assert.equal(await section('nested').locator('.catalog-section-title').textContent(), '晨间');
  await row('root').getByRole('button', { name: '展开素材目录' }).click();
  await row('nested').waitFor();
  await navigate('offline'); await page.getByRole('button', { name: '重新定位', exact: true }).click();
  assert.equal(await page.evaluate(() => window.requests.filter(r => r.command === 'relocate_folder').length), 0);
  await row('second').click({ button: 'right' }); await menu('断开连接').click();
  await dialog().getByRole('button', { name: '断开连接', exact: true }).click();
  assert.ok(await page.evaluate(() => window.entries.some(e => e.id === 'second-0')));
  await page.getByRole('button', { name: '建立连接', exact: true }).click();
  assert.equal(await page.evaluate(() => window.requests.filter(r => r.command === 'connect_folder').length), 0);
  await page.evaluate(() => { window.picker = '/fixture/new'; });
  await page.getByRole('button', { name: '建立连接', exact: true }).click();
  await page.getByRole('treeitem', { name: '新连接', exact: true }).waitFor();
  const connected = await page.evaluate(() => window.folders.find(f => f.name === '新连接')?.id); await active(connected);
  await allFolders().click();
  await scrollToSection('offline');
  const connectedDivider = dividerFor(connected);
  assert.equal(await section(connected).locator('.catalog-section-title').textContent(), '新连接');
  assert.equal((await connectedDivider.boundingBox()).y - (await section('offline').boundingBox()).y, 40);
  for (const key of ['e', 'q']) {
    await page.keyboard.press(key);
    await page.waitForTimeout(150);
    assert.equal(await page.locator('.local-file-workspace').count(), 0);
    assert.equal(await page.getByRole('button', { name: '打开系统文件浏览器', exact: true }).count(), 0);
  }
  await navigate('root');
  await page.screenshot({ path: '.tmp/connected-collections/production-dark.png' });
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
  await page.waitForTimeout(250);
  await page.screenshot({ path: '.tmp/connected-collections/production-light.png' });
  await navigate('offline');
  const status = page.locator('.connected-status');
  const zoom = page.locator('.connected-collections .thumbnail-size-slider.is-floating');
  await status.getByText(/已离线/).waitFor();
  assert.equal(await zoom.isVisible(), false, 'home hides the thumbnail slider');
  await page.locator('.library-home').evaluate(el => {
    Object.assign(el.style, { position: 'relative', flex: '1', minHeight: '0', height: '100%' });
    el.classList.remove('library-home'); // Use the visible-slider layout of a docked gallery.
  });
  await zoom.waitFor();
  for (const [board, generation] of [[0, 0], [40, 0], [180, 0], [40, 96]]) {
    await page.evaluate(([board, generation]) => {
      document.documentElement.style.setProperty('--board-dock-h', `${board}px`);
      document.documentElement.style.setProperty('--gen-dock-h', `${generation}px`);
    }, [board, generation]);
    const [notice, slider] = await Promise.all([status.boundingBox(), zoom.boundingBox()]);
    assert.ok(notice.x < slider.x + slider.width && slider.x < notice.x + notice.width);
    assert.ok(notice.y + notice.height + 8 <= slider.y, `status clears the slider at board ${board}px and generation ${generation}px`);
  }
  await page.evaluate(() => {
    document.documentElement.style.removeProperty('--board-dock-h');
    document.documentElement.style.removeProperty('--gen-dock-h');
    const home = document.querySelector('.library-browser');
    home.classList.add('library-home');
    home.removeAttribute('style');
  });
  await row('offline').click({ button: 'right' });
  assert.equal(await menu('断开连接').isEnabled(), true);
  assert.equal(await menu('删除文件夹').count(), 0);
  assert.equal(await menu('移到回收站').count(), 0);
  await menu('断开连接').click();
  const disconnect = page.getByRole('dialog', { name: '断开连接', exact: true });
  await disconnect.getByText('仅移除应用内的文件夹连接，磁盘原文件和创作资料均保留。').waitFor();
  await dialog().getByRole('button', { name: '取消', exact: true }).click();
  assert.equal(await row('offline').count(), 1);
  await row('offline').getByRole('button', { name: '「离线目录」的更多操作' }).click();
  await menu('断开连接').click();
  await disconnect.getByRole('button', { name: '断开连接', exact: true }).click();
  await row('offline').waitFor({ state: 'detached' });
  assert.equal(await allFolders().getAttribute('aria-current'), 'true');
  assert.equal(await page.getByText('此文件夹当前不可用。', { exact: true }).count(), 0);
  assert.ok(await page.evaluate(() => window.requests.some(r => r.command === 'disconnect_folder' && r.args.id === 'offline')));
  const batching = await page.evaluate(async () => {
    const sample = window.entries[0], start = window.requests.length;
    window.entries.push(...Array.from({ length: 2505 }, (_, i) => ({ ...sample, id: `bulk-${i}`, folder_id: 'bulk', is_reference: true })));
    const ids = await window.connections.ids('bulk');
    const resolved = await window.connections.resolve(ids);
    await window.connections.moveEntries(ids, 'empty');
    await window.connections.removeReferences(ids);
    return { ids: ids.length, resolved: resolved.length, requests: window.requests.slice(start) };
  });
  assert.equal(batching.ids, 2505); assert.equal(batching.resolved, 2505);
  assert.deepEqual(batching.requests.filter(r => r.command === 'connection_entry_ids').map(r => r.args.offset), [0, 2000]);
  for (const command of ['resolve_connection_entries', 'move_connection_entries', 'remove_connection_references']) assert.deepEqual(batching.requests.filter(r => r.command === command).map(r => r.args.ids.length), [2000, 505]);
  await heading.hover();
  await rootPlus.click();
  await dialog().getByRole('textbox').fill('默认目录');
  await dialog().getByText('保存位置 /fixture/BowerbirdLibrary/默认目录').waitFor();
  assert.equal(await dialog().getByRole('button', { name: '更改父目录' }).count(), 0);
  const beforePick = await page.evaluate(() => window.requests.filter(r => r.command === 'plugin:dialog|open').length);
  await dialog().getByRole('button', { name: '保存', exact: true }).click();
  await dialog().waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => window.requests.filter(r => r.command === 'plugin:dialog|open').length), beforePick);
  assert.equal(await page.evaluate(() => window.requests.filter(r => r.command === 'create_connected_collection').at(-1).args.path), null);
  await active(await page.evaluate(() => window.folders.find(folder => folder.name === '默认目录').id));
  await navigate('root');
  await row('root').click(); // Re-click the selected folder to reset its remembered scroll position.
  await card('root-0').click({ modifiers: ['Control'] });
  await page.locator('.catalog-selection').getByRole('button', { name: '添加到文件夹', exact: true }).click();
  await dialog().getByText('新建文件夹', { exact: true }).click();
  await dialog().getByLabel('文件夹名称').fill('内联目录');
  await dialog().getByText('保存位置 /fixture/BowerbirdLibrary/内联目录').waitFor();
  await page.evaluate(() => { window.picker = '/fixture/elsewhere'; });
  await dialog().getByRole('button', { name: '更改父目录' }).click();
  await dialog().getByText('保存位置 /fixture/elsewhere/内联目录').waitFor();
  await page.evaluate(() => { window.picker = null; });
  await dialog().getByRole('button', { name: '更改父目录' }).click();
  await dialog().getByRole('button', { name: '添加', exact: true }).click();
  await dialog().waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => window.requests.filter(r => r.command === 'create_connected_collection').at(-1).args.path), '/fixture/elsewhere');
  await page.reload();
  await allFolders().click();
  await navigate('child');
  for (const id of ['ref-one', 'ref-two']) await card(id).click({ modifiers: ['Control'] });
  await context('ref-one');
  await menu('移动到文件夹').click();
  await dialog().getByText('另一目录', { exact: true }).click();
  await dialog().getByRole('button', { name: '移动到文件夹', exact: true }).click();
  await dialog().waitFor({ state: 'detached' });
  const moved = await page.evaluate(() => window.requests.find(r => r.command === 'start_file_task').args.request);
  assert.equal(moved.kind, 'move');
  assert.equal(moved.folderId, 'second');
  assert.deepEqual(moved.ids.sort(), ['ref-one', 'ref-two']);
  assert.deepEqual(moved.versions, { 'ref-one': '1', 'ref-two': '1' });
  await navigate('root');
  for (const id of ['root-0','root-1']) await card(id).click({ modifiers: ['Control'] });
  await page.locator('.catalog-selection').getByText('2 项', { exact: true }).waitFor();
  const originalResolves = () => page.evaluate(() => window.requests.filter(r => r.command === 'resolve_connection_entries' && r.args.verifyOriginals !== false).length);
  const beforeCleanup = await originalResolves();
  // A different pane cleaned root-1. root-0 is offline but remains a valid entry.
  await page.evaluate(() => {
    window.entries = window.entries.filter(e => e.id !== 'root-1');
    window.entries.find(e => e.id === 'root-0').available = false;
    window.changed();
  });
  await page.locator('.catalog-selection').getByText('1 项', { exact: true }).waitFor();
  assert.equal(await card('root-0').getAttribute('aria-pressed'), 'true');
  await page.evaluate(() => { window.entries = window.entries.filter(e => e.id !== 'root-0'); window.changed(); });
  await page.locator('.catalog-selection').waitFor({ state: 'detached' });
  assert.equal(await originalResolves(), beforeCleanup, 'external index changes prune checked entries without verifying the originals');

  await page.evaluate(() => {
    const root = window.folders.find(folder => folder.id === 'root');
    function addFolder(id, parent_id, name, available = true) {
      const root_id = window.folders.find(folder => folder.id === parent_id)?.root_id ?? id;
      window.folders.push({ ...root, id, parent_id, root_id, name, available, path: `/fixture/${id}` });
    }
    addFolder('missing-child', 'root', '失联子目录', false);
    addFolder('fold-root', null, 'Bowerbird');
    addFolder('fold-parent', 'fold-root', 'A文件夹');
    addFolder('fold-leaf', 'fold-parent', 'A.1文件夹');
    addFolder('fold-empty', 'fold-root', '空目录');
    addFolder('fold-empty-2', 'fold-root', '空目录2');
    addFolder('fold-scanning', 'fold-root', '扫描目录');
    window.folders.at(-1).scanning = true;
    window.entries.push(...window.entries.filter(entry => entry.folder_id === 'root').slice(0, 12)
      .map(entry => ({ ...entry, id: `fold-${entry.id}`, folder_id: 'fold-leaf' })));

    const original = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if ((command === 'disconnect_folder' && args.id === 'missing-child')
        || (command === 'trash_connected_collection' && args.id === 'fold-parent')) {
        const removed = new Set([args.id]);
        for (const folder of window.folders) if (removed.has(folder.parent_id)) removed.add(folder.id);
        window.folders = window.folders.filter(folder => !removed.has(folder.id));
        if (command === 'trash_connected_collection') window.entries = window.entries.filter(entry => !removed.has(entry.folder_id));
        window.requests.push({ command, args });
        return;
      }
      return original(command, args);
    };
    window.changed();
  });
  await navigate('missing-child');
  await row('missing-child').click({ button: 'right' });
  assert.equal(await menu('删除文件夹').count(), 0);
  assert.equal(await menu('断开连接').count(), 0);
  await menu('移除失效记录').click();
  const remove = page.getByRole('dialog', { name: '移除失效记录', exact: true });
  await remove.getByText('仅移除应用内的失效记录，磁盘原文件和创作资料均保留。目录恢复可访问后，刷新会重新显示。').waitFor();
  await remove.getByRole('button', { name: '移除失效记录', exact: true }).click();
  await active('root');
  await row('missing-child').waitFor({ state: 'detached' });

  await navigate('fold-root');
  const folded = section('fold-leaf');
  const foldedTitle = folded.locator('.catalog-section-title');
  await foldedTitle.waitFor();
  assert.deepEqual(await page.locator('[data-catalog-section]').evaluateAll(items => items.map(item => item.dataset.catalogSection)), ['fold-leaf', 'fold-empty', 'fold-empty-2', 'fold-scanning']);
  assert.deepEqual(await foldedTitle.locator('.catalog-section-crumb').allTextContents(), ['Bowerbird', 'A文件夹', 'A.1文件夹']);
  assert.equal(await foldedTitle.getAttribute('title'), 'Bowerbird > A文件夹 > A.1文件夹');
  assert.equal(await foldedTitle.getAttribute('data-library-count'), '12 项');
  assert.equal(await folded.getAttribute('data-file-import-collection-id'), 'fold-leaf');
  assert.equal(await folded.getAttribute('data-file-import-collection-name'), 'A.1文件夹');
  assert.deepEqual(await captureTargetAt(foldedTitle.getByRole('button', { name: 'Bowerbird', exact: true })),
    { id: 'fold-leaf', message: '素材即将采集到文件夹【A.1文件夹】中' });
  const mergedDivider = dividerFor('fold-empty');
  const mergedDrawer = mergedDivider.locator('.connected-empty-drawer');
  assert.equal(await page.locator('.connected-empty-divider').count(), 1);
  assert.equal((await mergedDivider.boundingBox()).height, 16);
  await checkExpandedEmpty('fold-scanning', '扫描目录', '正在读取文件夹…', 'Bowerbird > 扫描目录');
  assert.equal((await section('fold-scanning').boundingBox()).y - (await mergedDivider.boundingBox()).y, 16);
  await mergedDivider.evaluate(el => { el.closest('.catalog-scroller').scrollTop = el.offsetTop + 5; });
  await page.setViewportSize({ width: 900, height: 840 });
  await page.locator('[data-catalog-page="fold-leaf:0"][data-columns="4"]').waitFor({ state: 'attached' });
  assert.equal(await mergedDivider.evaluate(el => el.closest('.catalog-scroller').scrollTop - el.offsetTop), 5,
    'resizing preserves the scroll offset inside the merged divider');
  await page.setViewportSize({ width: 1280, height: 840 });
  await page.locator('[data-catalog-page="fold-leaf:0"][data-columns="6"]').waitFor({ state: 'attached' });
  await scroller.evaluate(el => { el.scrollTop = 0; });
  await mergedDivider.getByRole('button', { name: '查看 2 个空文件夹' }).hover();
  await mergedDrawer.waitFor();
  for (const [id, name] of [['fold-empty', '空目录'], ['fold-empty-2', '空目录2']]) {
    const emptyRow = mergedDrawer.locator(`[data-catalog-section="${id}"]`);
    assert.deepEqual(await emptyRow.locator('.catalog-section-crumb').allTextContents(), ['Bowerbird', name]);
    assert.equal(await emptyRow.locator('.catalog-section-title').getAttribute('data-library-count'), '00 项');
    assert.equal(await emptyRow.getAttribute('data-file-import-collection-id'), id);
    assert.equal(await emptyRow.getAttribute('data-file-import-collection-name'), name);
    assert.equal(await emptyRow.getAttribute('data-file-import-collection-available'), 'true');
    assert.deepEqual(await captureTargetAt(emptyRow.getByRole('button', { name, exact: true })),
      { id, message: `素材即将采集到文件夹【${name}】中` });
  }
  await mergedDrawer.getByRole('button', { name: '空目录2', exact: true }).click();
  await active('fold-empty-2');
  await checkExpandedEmpty('fold-empty-2', '空目录2');
  await navigate('fold-root');
  await page.locator('.catalog-scroller').evaluate(el => { el.scrollTop += 40; });
  await folded.locator('.is-pinned').waitFor();
  await foldedTitle.getByRole('button', { name: 'A文件夹', exact: true }).click();
  await active('fold-parent');
  assert.equal(await foldedTitle.getAttribute('title'), 'A文件夹 > A.1文件夹');
  await foldedTitle.getByRole('button', { name: 'A.1文件夹', exact: true }).press('Enter');
  await active('fold-leaf');
  await row('fold-parent').click({ button: 'right' });
  await menu('移到回收站').click();
  await dialog().getByRole('button', { name: '移到回收站', exact: true }).click();
  await active('fold-root');
  await row('fold-leaf').waitFor({ state: 'detached' });
  assert.equal(await page.getByText('此文件夹当前不可用。', { exact: true }).count(), 0);
  await checkRelocation();
  assert.deepEqual(errors, []);
  console.log('PASS production connected collections: responsive columns, empty dividers, paging, selection, file operations, folded navigation, removal fallback, dock clearance and manual reconnect');
} catch (error) {
  await page.screenshot({ path: '.tmp/connected-collections/failure.png' });
  console.error(await page.evaluate(() => ({ text: document.body.innerText, scroll: document.querySelector('.catalog-scroller')?.scrollTop, headings: [...document.querySelectorAll('.catalog-section-heading')].map(el => ({ text: el.textContent, className: el.className })), requests: window.requests.slice(-8) })), errors);
  throw error;
} finally { await browser.close(); await server.close(); }
