import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'vite';
import { chromium } from '../../html-renderer/node_modules/playwright/index.mjs';

let server;
let browser;
before(async () => {
  server = await createServer({ server: { host: '127.0.0.1', port: 17983, strictPort: false, hmr: false, watch: null } });
  await server.listen();
  browser = await chromium.launch({ channel: 'chrome', headless: true });
});
after(async () => {
  await browser?.close();
  await server?.close();
});

async function openFixture(t, fixture, width = 1440) {
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  t.after(() => page.close());
  page.setDefaultTimeout(15000);
  await page.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort());
  await page.goto(new URL(`scripts/fixtures/${fixture}`, server.resolvedUrls.local[0]).href);
  return page;
}

async function openHomeLibrary(t) {
  const page = await openFixture(t, 'library-creation-parity/preview.html?source-library&detail-route&canvas-library');
  await page.getByRole('button', { name: '返回主页', exact: true }).click();
  await page.getByRole('navigation', { name: '首页' }).getByRole('button', { name: '素材库', exact: true }).click();
  return page;
}

test('global Toast covers a real modal, announces errors, and pauses dismissal', async t => {
  const page = await openFixture(t, 'canvas-reference/preview.html');
  const viewport = page.locator('.toast-viewport');
  await viewport.waitFor({ state: 'attached' });
  await page.evaluate(() => {
    const state = window.store.getState();
    state.openContextMenu(300, 180, state.assets[0].id);
  });
  await page.getByRole('menu', { name: '素材操作' }).getByRole('menuitem', { name: '重命名', exact: true }).click();
  const modal = page.getByRole('dialog', { name: '重命名素材' });
  await modal.waitFor();
  await page.clock.install();
  await page.evaluate(async () => {
    const { notify } = await import('/src/lib/notify.ts');
    notify('普通提示');
    notify('操作成功', 'success');
    notify('操作失败', 'error');
  });
  const error = viewport.getByRole('alert').filter({ hasText: '操作失败' });
  await error.waitFor();
  assert.ok(await error.evaluate(element => {
    const toastViewport = element.closest('.toast-viewport');
    const rect = element.getBoundingClientRect();
    return toastViewport.parentElement === document.body
      && getComputedStyle(toastViewport).zIndex === '2000'
      && element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  }), 'the Toast receives pointer hits above the modal backdrop');
  assert.ok(await modal.isVisible());
  assert.equal(await viewport.getByRole('status').count(), 2);
  await page.clock.fastForward(4300);
  assert.equal(await viewport.getByRole('status').count(), 0);
  assert.ok(await error.isVisible(), 'errors outlast ordinary notifications');
  const close = error.getByRole('button', { name: '关闭通知' });
  await error.hover();
  await page.clock.fastForward(7600);
  assert.ok(await error.isVisible(), 'hover pauses dismissal');
  await close.focus();
  await page.mouse.move(0, 0);
  await page.clock.fastForward(7600);
  assert.ok(await error.isVisible(), 'keyboard focus pauses dismissal');
  await modal.getByRole('textbox').focus();
  await page.clock.fastForward(7400);
  assert.ok(await error.isVisible(), 'error remains until the longer timeout');
  await page.clock.fastForward(200);
  await error.waitFor({ state: 'detached' });
});

test('narrow canvas shows save progress and the retry action after a failed write', async t => {
  const page = await openFixture(t, 'canvas-reference/preview.html', 940);
  await page.locator('[data-canvas-node-id="old"]').waitFor();
  await page.evaluate(() => { window.holdViewSave = true; });
  await page.getByRole('button', { name: '放大', exact: true }).click();
  await page.waitForFunction(() => window.releaseViewSave);
  await page.locator('.canvas-save-state.is-visible').waitFor();
  await page.evaluate(() => {
    window.failViewSave = true;
    window.holdViewSave = false;
    window.releaseViewSave();
  });
  const failure = page.locator('.canvas-save-error').filter({ hasText: '保存失败' });
  await failure.waitFor();
  await page.evaluate(() => { window.failViewSave = false; });
  await failure.getByRole('button', { name: '重试保存画板' }).click();
  await failure.waitFor({ state: 'detached' });
});

test('opening another context menu preserves dialog drafts and the audio preview', async t => {
  const page = await openFixture(t, 'asset-multi-menu/preview.html');
  const assetMenu = page.getByRole('menu', { name: '素材操作' });
  const projectMenu = page.getByRole('menu', { name: '项目操作' });
  const openAsset = id => page.evaluate(id => window.openMenu(id, 100, 160), id);
  const openProject = () => page.evaluate(() => window.fixtureStore.getState().openProjectContextMenu(120, 160, 'p1'));
  const closeMenu = type => page.evaluate(type => {
    const state = window.fixtureStore.getState();
    if (type === 'asset') state.closeContextMenu();
    else state.closeProjectContextMenu();
  }, type);

  await page.locator('#trigger').click({ button: 'right' });
  await assetMenu.getByRole('menuitem', { name: '重命名', exact: true }).click();
  const assetRename = page.getByRole('dialog', { name: '重命名素材' });
  await assetRename.getByRole('textbox').fill('素材未提交名称');
  await openAsset('a2');
  await assetMenu.waitFor();
  assert.equal(await assetRename.getByRole('textbox').inputValue(), '素材未提交名称');
  await closeMenu('asset');
  await assetRename.getByRole('button', { name: '取消', exact: true }).click();

  await openProject();
  await projectMenu.getByRole('menuitem', { name: '重命名', exact: true }).click();
  const projectRename = page.getByRole('dialog', { name: '重命名项目' });
  await projectRename.getByRole('textbox').fill('项目未提交名称');
  await openProject();
  await projectMenu.waitFor();
  assert.equal(await projectRename.getByRole('textbox').inputValue(), '项目未提交名称');
  await closeMenu('project');
  await projectRename.getByRole('button', { name: '取消', exact: true }).click();

  const audioPage = await openFixture(t, 'audio-library/preview.html?guards');
  const audioMenu = audioPage.getByRole('menu', { name: '素材操作' });
  const openAudioFixtureMenu = id => audioPage.evaluate(id => {
    const asset = window.assets.find(asset => asset.id === id);
    window.store.getState().openContextMenu(100, 160, id, { asset });
  }, id);
  await openAudioFixtureMenu('wav');
  await audioMenu.getByRole('menuitem', { name: '打开音频详情' }).click();
  const preview = audioPage.getByRole('dialog', { name: '音频详情' });
  const player = preview.getByRole('region', { name: '音频播放器' });
  await player.waitFor();
  await preview.evaluate(element => { window.originalPreview = element; });
  await openAudioFixtureMenu('image');
  await audioMenu.waitFor();
  assert.ok(await preview.evaluate(element => element === window.originalPreview));
  await audioPage.evaluate(() => window.store.getState().closeContextMenu());
  await player.press('Escape');
  await preview.waitFor({ state: 'detached' });
});

test('Explorer passes through closed and internal drags and keeps external text fallback', async t => {
  const page = await openFixture(t, 'explorer/preview.html');
  const draft = page.getByRole('textbox', { name: '主页面草稿' });
  const hint = page.locator('.explore-drop-hint');
  const drag = options => draft.evaluate((element, { internal, overOnly, outsideEnd }) => {
    const transfer = new DataTransfer();
    transfer.setData('text/plain', '拖选普通文本');
    const protectedTransfer = new DataTransfer();
    protectedTransfer.setData('text/plain', '');
    const send = (type, data, target = element) => target.dispatchEvent(
      new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data }));
    if (internal) send('dragstart', transfer);
    const seen = [];
    const record = event => seen.push(event.type);
    document.addEventListener('dragover', record);
    document.addEventListener('drop', record);
    const allowed = [send('dragover', protectedTransfer)];
    if (!overOnly) allowed.push(send('drop', transfer));
    document.removeEventListener('dragover', record);
    document.removeEventListener('drop', record);
    if (outsideEnd) send('dragend', transfer, window);
    return { allowed, seen };
  }, options);
  const passesThrough = { allowed: [true, true], seen: ['dragover', 'drop'] };
  await draft.waitFor();
  assert.deepEqual(await drag({}), passesThrough);
  assert.equal(await hint.count(), 0);

  await page.getByRole('button', { name: '探索', exact: true }).click();
  await page.locator('.explore-workspace.is-open').waitFor();
  const toastLeft = await page.locator('body > .toast-viewport').evaluate(el => getComputedStyle(el).left);
  assert.equal(toastLeft, '12px', 'the body-level Explorer placement still applies');
  assert.deepEqual(await drag({ internal: true, outsideEnd: true }), passesThrough);
  assert.equal(await hint.count(), 0);
  assert.deepEqual(await drag({ overOnly: true }), { allowed: [false], seen: [] });
  await hint.waitFor();
});

test('keyword search fits beneath normal and narrow headings in both themes', async t => {
  const page = await openHomeLibrary(t);
  const heading = page.locator('.library-home .categorized-library:visible .file-view-heading');
  for (const { width, theme } of [{ width: 1440, theme: 'dark' }, { width: 640, theme: 'light' }]) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    const height = (await heading.boundingBox()).height;
    const trigger = heading.getByRole('button', { name: '搜索素材' });
    await trigger.click();
    const panel = heading.locator('.library-keyword-search-panel');
    const input = panel.getByRole('searchbox', { name: '搜索素材' });
    await input.waitFor();
    assert.ok(await input.evaluate(element => element === document.activeElement));
    const layout = await panel.evaluate(el => {
      const panelRect = el.getBoundingClientRect();
      const headingRect = el.closest('.file-view-heading').getBoundingClientRect();
      const css = getComputedStyle(el);
      const probe = document.createElement('span');
      probe.style.color = 'var(--bb-blue)';
      probe.style.backgroundColor = 'var(--bb-surface)';
      el.append(probe);
      const theme = getComputedStyle(probe);
      const result = {
        panelWidth: panelRect.width,
        headingHeight: headingRect.height,
        fits: panelRect.left >= headingRect.left && panelRect.right <= headingRect.right && panelRect.top >= headingRect.bottom,
        hit: el.contains(document.elementFromPoint(panelRect.x + panelRect.width / 2, panelRect.y + panelRect.height / 2)),
        positioned: ['absolute', 'fixed'].includes(css.position),
        square: css.borderRadius === '0px',
        border: css.borderTopWidth === '1px',
        focus: css.outlineWidth === '1px' && css.outlineColor === theme.color,
        surface: css.backgroundColor === theme.backgroundColor && css.backgroundColor.startsWith('rgb('),
      };
      probe.remove();
      return result;
    });
    const { panelWidth, headingHeight, ...appearance } = layout;
    assert.ok(panelWidth >= 100 && panelWidth <= 240, JSON.stringify(layout));
    assert.equal(headingHeight, 49);
    assert.equal(headingHeight, height);
    assert.ok(Object.values(appearance).every(Boolean), JSON.stringify(layout));
    await input.fill('分页素材');
    await panel.getByRole('button', { name: '清空搜索' }).click();
    assert.equal(await input.inputValue(), '');
    await input.press('Escape');
    await panel.waitFor({ state: 'detached' });
    assert.ok(await trigger.evaluate(element => element === document.activeElement));
  }
});

test('top bar selection leaves the real home composer and scroller in place', async t => {
  const page = await openHomeLibrary(t);
  const home = page.locator('.library-home');
  const composer = page.locator('.library-composer');
  const scroller = home.locator('.catalog-scroller:visible');
  const selection = home.locator('.file-view-heading > .catalog-selection');
  await scroller.waitFor();
  for (const width of [1440, 680]) {
    await page.setViewportSize({ width, height: 900 });
    const state = async () => ({
      bottom: await composer.evaluate(el => getComputedStyle(el).bottom),
      padding: await scroller.evaluate(el => getComputedStyle(el).paddingBottom),
    });
    const before = await state();
    await scroller.locator('[data-asset-id]').first().click({ modifiers: [process.platform === 'darwin' ? 'Meta' : 'Control'] });
    await selection.getByText('1 项', { exact: true }).waitFor();
    assert.deepEqual(await state(), before);
    await selection.getByRole('button', { name: '取消选择' }).click();
    await selection.waitFor({ state: 'detached' });
  }
});
