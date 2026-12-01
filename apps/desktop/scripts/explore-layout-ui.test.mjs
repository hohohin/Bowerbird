import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { chromium } from '../../html-renderer/node_modules/playwright/index.mjs';

const server = await createServer({ cacheDir: '.tmp/explore-layout-vite', server: { host: '127.0.0.1', hmr: false, watch: null } });
await server.listen();
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
const errors = [];
page.on('pageerror', error => errors.push(error.message));
const tab = name => page.getByRole('navigation', { name: '首页', exact: true }).getByRole('button', { name, exact: true });
const native = page.locator('[data-source-browser-viewport]');
const middle = page.locator('.explore-home-content [data-explore-middle]');
const directory = page.locator('.explore-home-content [data-explore-directory]');
const grip = page.getByRole('separator', { name: '调整素材流宽度' });
const panel = page.getByRole('complementary', { name: '探索面板', exact: true });
const toggles = panel.getByRole('group', { name: '面板显示' });
const sidebarToggle = toggles.getByRole('button').nth(0);
const middleToggle = toggles.getByRole('button').nth(1);

async function openExplore() {
  const back = page.getByRole('button', { name: '返回主页', exact: true });
  await page.waitForFunction(() => document.querySelector('.home-page-navigation, .canvas-workspace[aria-busy="false"]'));
  if (await back.isVisible()) await back.click();
  const explore = tab('探索');
  if (await explore.getAttribute('aria-current') !== 'page') await explore.click();
  await page.waitForFunction(() => window.calls.filter(call => call.command === 'resize_source_browser').at(-1)?.args.visible);
}

const readMiddle = () => middle.evaluate(el => Math.round(el.getBoundingClientRect().width));

async function assertPaneToggles(sidebarOpen, middleOpen) {
  assert.equal(await toggles.getByRole('button').count(), 2);
  assert.equal(await sidebarToggle.getAttribute('aria-pressed'), String(sidebarOpen));
  assert.equal(await sidebarToggle.getAttribute('aria-label'), sidebarOpen ? '收起侧栏' : '展开侧栏');
  assert.equal(await sidebarToggle.getAttribute('title'), sidebarOpen ? '收起目录侧栏' : '展开目录侧栏');
  assert.equal(await middleToggle.getAttribute('aria-pressed'), String(middleOpen));
  assert.equal(await middleToggle.getAttribute('aria-label'), middleOpen ? '收起素材流' : '展开素材流');
  assert.equal(await middleToggle.getAttribute('aria-controls'), 'explore-material-stream');
}

async function assertUncutViewport() {
  assert.equal(await panel.locator('.explore-panel-handle').count(), 0);
  const latest = await page.waitForFunction(() => {
    const rect = document.querySelector('[data-source-browser-viewport]').getBoundingClientRect();
    const args = window.calls.filter(call => call.command === 'resize_source_browser').at(-1)?.args;
    return args?.visible && args.bounds.x === Math.round(rect.x) && args.bounds.y === Math.round(rect.y)
      && args.bounds.width === Math.round(rect.width) && args.bounds.height === Math.round(rect.height) && args;
  });
  assert.equal((await latest.jsonValue()).bounds.overlay ?? null, null);
  await latest.dispose();
}

async function toggleOffsets() {
  return toggles.evaluate(el => {
    const heading = el.closest('.source-browser-heading');
    const { left, right } = heading.getBoundingClientRect();
    const title = heading.lastElementChild.getBoundingClientRect();
    const buttons = [...el.querySelectorAll('button')].map(button => button.getBoundingClientRect());
    return { offsets: buttons.map(button => button.left - left), fits: heading.firstElementChild === el
      && buttons[0].left >= left && buttons[0].right <= buttons[1].left && buttons[1].right <= title.left
      && title.width > 0 && title.right <= right };
  });
}

try {
  await page.goto(new URL('scripts/fixtures/home-navigation-live/preview.html?source-library&detail-route&canvas-library', server.resolvedUrls.local[0]).href);
  await openExplore();
  await assertUncutViewport();
  await assertPaneToggles(true, true);
  const toggleLayout = await toggleOffsets();
  assert.equal(toggleLayout.fits, true);
  assert.equal(await readMiddle(), 360);
  const initial = await native.boundingBox();
  assert.ok(initial.width / 1440 >= .60 && initial.width / 1440 <= .65, 'the website gets 60–65% at the reference desktop width');
  assert.ok((await middle.boundingBox()).x >= (await directory.boundingBox()).width - 1);
  assert.equal(await grip.getAttribute('aria-orientation'), 'vertical');
  assert.equal(await grip.getAttribute('aria-controls'), 'explore-material-stream');
  assert.equal(await grip.getAttribute('aria-valuemin'), '240');
  assert.equal(await grip.getAttribute('aria-valuemax'), '560');
  assert.equal(await grip.getAttribute('aria-valuenow'), '360');
  const main = await page.locator('.is-home-explore > .explore-main').boundingBox();
  const separator = await grip.boundingBox();
  assert.ok(separator.x >= main.x && separator.y >= main.y && separator.y + separator.height <= main.y + main.height);
  assert.equal(separator.x + separator.width, main.x + main.width);
  assert.ok(separator.x + separator.width <= initial.x, 'the separator stays outside the native viewport');
  await grip.focus();
  await page.keyboard.press('ArrowLeft');
  assert.equal(await readMiddle(), 340);
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  assert.equal(await readMiddle(), 380);
  const box = await grip.boundingBox();
  assert.equal(await grip.evaluate(el => {
    const { x, y, width, height } = el.getBoundingClientRect();
    const hit = document.elementFromPoint(x + width / 2, y + height / 2);
    return hit === el ? 'separator' : hit?.outerHTML.slice(0, 200);
  }), 'separator', 'the resize edge is reachable by pointer');
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForFunction(() => window.calls.filter(call => call.command === 'resize_source_browser').at(-1)?.args.visible === false);
  await page.mouse.move(box.x + box.width / 2 + 66, box.y + box.height / 2, { steps: 4 });
  assert.equal(await grip.getAttribute('data-resizing'), 'true');
  assert.equal(await readMiddle(), 446);
  assert.equal(await page.evaluate(() => localStorage.getItem('bowerbird.explorer.middleWidth')), '380');
  await page.mouse.up();
  assert.equal(await grip.getAttribute('data-resizing'), null);
  await page.waitForFunction(() => localStorage.getItem('bowerbird.explorer.middleWidth') === '446');
  await assertUncutViewport();

  await middle.getByRole('button', { name: '关闭素材流' }).click();
  await assertPaneToggles(true, false);
  await page.locator('.explore-middle-resize').waitFor({ state: 'detached' });
  assert.equal(await middleToggle.evaluate(el => el === document.activeElement), true);
  assert.deepEqual(await toggleOffsets(), toggleLayout);
  assert.ok((await native.boundingBox()).width > initial.width + 350);
  assert.equal(await page.evaluate(() => window.calls.filter(call => call.command === 'open_source_browser').length), 1);
  await middleToggle.click();
  await assertPaneToggles(true, true);
  assert.equal(await readMiddle(), 446);
  await middleToggle.click();
  await assertPaneToggles(true, false);
  await middleToggle.click();
  await sidebarToggle.click();
  await assertPaneToggles(false, true);
  await directory.waitFor({ state: 'hidden' });
  await sidebarToggle.click();
  await assertPaneToggles(true, true);
  await directory.waitFor();
  await page.reload();
  await openExplore();
  await assertPaneToggles(true, true);
  assert.equal(await readMiddle(), 446);
  await page.setViewportSize({ width: 760, height: 800 });
  await page.waitForFunction(() => {
    const viewport = document.querySelector('[data-source-browser-viewport]').getBoundingClientRect();
    const separator = document.querySelector('.explore-middle-resize');
    return viewport.width >= 319 && Number(separator.getAttribute('aria-valuenow')) < 446;
  });
  for (const theme of ['light', 'dark']) {
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    assert.deepEqual(await toggleOffsets(), toggleLayout, `panel controls and the title fit at 760px in ${theme} mode`);
  }
  assert.ok(await readMiddle() < 446);
  assert.equal(await page.evaluate(() => localStorage.getItem('bowerbird.explorer.middleWidth')), '446');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForFunction(() => Math.round(document.querySelector('.explore-home-content [data-explore-middle]').getBoundingClientRect().width) === 446);
  await grip.focus();
  await page.keyboard.press('Home');
  assert.equal(await readMiddle(), 240);
  await page.keyboard.press('End');
  assert.equal(await readMiddle(), 560);
  await grip.dblclick();
  assert.equal(await readMiddle(), 360);
  await page.waitForFunction(() => localStorage.getItem('bowerbird.explorer.middleWidth') === '360');

  await middle.getByRole('button', { name: '关闭素材流' }).click();
  await directory.getByRole('button', { name: '收起侧栏' }).click();
  await assertPaneToggles(false, false);
  assert.deepEqual(await toggleOffsets(), toggleLayout);
  assert.equal(await sidebarToggle.evaluate(el => el === document.activeElement), true);
  await assertUncutViewport();
  const full = await native.boundingBox();
  assert.ok(full.x < 2 && full.width > 1438, 'closing both panes gives the site the full width');
  const drag = { id: '0123456789abcdef0123456789abcdef', imageUrl: 'https://img.example.org/collected.png', pageUrl: 'https://www.pinterest.com/', mediaKind: 'image' };
  await page.evaluate(payload => window.emitFixtureEvent('source-browser://drag', { ...payload, phase: 'start' }), drag);
  await directory.waitFor();
  await assertPaneToggles(false, false);
  assert.equal(await page.locator('.explore-middle-resize').count(), 0);
  assert.ok((await native.boundingBox()).x >= (await directory.boundingBox()).width - 1, 'the native viewport yields real space to the drop dock');
  const row = directory.getByRole('button', { name: '山野品牌 1', exact: true });
  const dragEvent = (type) => row.evaluate((element, { type, payload }) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.setData('application/x-bowerbird-explorer', JSON.stringify({ version: 1, imageUrl: payload.imageUrl, pageUrl: payload.pageUrl, dragId: payload.id }));
    const event = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer, clientX: 55, clientY: 150 });
    element.dispatchEvent(event);
    return event.defaultPrevented;
  }, { type, payload: drag });
  assert.equal(await dragEvent('dragenter'), true, 'the browser drag is accepted on entry');
  await page.locator('.explore-drop-hint[data-capture-drop-hint="ready"]').waitFor();
  assert.equal(await dragEvent('dragover'), true);
  await dragEvent('drop');
  await directory.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => window.calls.some(call => call.command === 'capture_source_browser_image' && call.args.projectId === 'p'));
  assert.equal(await page.evaluate(() => window.store.getState().activeProjectId), null);
  await page.evaluate(payload => window.emitFixtureEvent('source-browser://drag', { ...payload, phase: 'start' }), drag);
  await directory.waitFor();
  await page.evaluate(payload => window.emitFixtureEvent('source-browser://drag', { ...payload, phase: 'end' }), drag);
  await directory.waitFor({ state: 'hidden' });
  await page.reload();
  await openExplore();
  assert.equal(await directory.isVisible(), false);
  await assertPaneToggles(false, false);
  await assertUncutViewport();
  await sidebarToggle.click();
  await directory.waitFor();
  await middleToggle.click();
  await assertPaneToggles(true, true);
  assert.equal(await readMiddle(), 360);
  assert.deepEqual(errors, []);
  console.log('PASS three-column Explore, independent width and visibility memory, fit on resize, and temporary full-width drop dock');
} finally {
  await browser.close();
  await server.close();
}
