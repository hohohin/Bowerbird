import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { createServer } from 'vite';
import { chromium } from '../../html-renderer/node_modules/playwright/index.mjs';

// Mount extra overlays alongside the existing preview, catalog and screenshot fixtures.
const moduleUrl = '/scripts/ux-p2-zindex-layers.fixture.jsx';
const moduleId = resolve(`.${moduleUrl}`).replaceAll('\\', '/');
const fixtureModule = `
  import React from 'react';
  import { flushSync } from 'react-dom';
  import { createRoot } from 'react-dom/client';
  import { useStore } from '/src/store.ts';
  import { DescribeProviderPicker } from '/src/components/DescribeProviderPicker.tsx';
  import { Lightbox } from '/src/components/Lightbox.tsx';
  import { ModalShell } from '/src/components/ModalShell.tsx';
  import { WindowTitlebar } from '/src/components/WindowTitlebar.tsx';

  function mount(element, host = document.body.appendChild(document.createElement('div'))) {
    const root = createRoot(host);
    root.render(element);
    return () => root.unmount();
  }

  export function preparePreview() {
    const { assets, genJobs } = useStore.getState();
    const [job] = Object.values(genJobs);
    const reference = { ...assets[0], name: '参考图', sections: [{ title: '光线', body: '柔和的侧光' }] };
    const prompt = '@参考图.png 的【光线】：柔和的侧光';
    job.turns[1] = { ...job.turns[1], prompt, promptRaw: prompt, refAssets: [reference] };
  }

  export function mountPickerInPreview() {
    useStore.setState({
      defaultUnderstandProvider: 'auto',
      cloudAuth: { cloud_available: true, logged_in: true },
      cloudEntitlement: { balances: { daily: 1, sub: 0, topup: 0 } },
    });
    // The detail action also navigates away from the preview. Keep the real preview
    // mounted here so it can receive any Escape that leaks out of the picker.
    const header = document.querySelector('.creation-image-preview-conversation-head');
    mount(<>
      <button type="button" onClick={event => {
        const { left, bottom } = event.currentTarget.getBoundingClientRect();
        useStore.getState().openDescribePicker(
          { kind: 'single', assetId: 'review-two', instruction: '回归测试' },
          { x: left, y: bottom },
        );
      }}>打开反推浮层</button>
      <DescribeProviderPicker />
    </>, header.appendChild(document.createElement('div')));
  }

  export function showOverlay(kind) {
    const close = () => unmount();
    const unmount = mount(kind === 'modal'
      ? <ModalShell title="回归测试对话框" onClose={close} />
      : <Lightbox images={['/src-tauri/resources/samples/preset-13.png']} index={0} onIndexChange={() => {}} onClose={close} />);
  }

  export function replacePickerWithModal() {
    flushSync(() => {
      showOverlay('modal');
      useStore.getState().closeDescribePicker();
    });
  }

  export function escapeBeforePickerFocus(trigger) {
    const requestFrame = window.requestAnimationFrame;
    const cancelFrame = window.cancelAnimationFrame;
    const frames = [];
    const cancelled = new Set();
    window.requestAnimationFrame = callback => {
      const frame = requestFrame(callback);
      frames.push(frame);
      return frame;
    };
    window.cancelAnimationFrame = frame => {
      cancelled.add(frame);
      cancelFrame(frame);
    };
    try {
      flushSync(() => trigger.click());
      const opened = !!document.querySelector('#describe-provider-picker');
      const focusFrame = frames.at(-1);
      const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      flushSync(() => trigger.dispatchEvent(escape));
      return { opened, consumed: escape.defaultPrevented, focusFrameCancelled: cancelled.has(focusFrame) };
    } finally {
      window.requestAnimationFrame = requestFrame;
      window.cancelAnimationFrame = cancelFrame;
    }
  }

  export function showTitlebar() {
    window.isTauri = true;
    Object.defineProperty(navigator, 'platform', { value: 'Win32' });
    const shell = document.createElement('div');
    shell.className = 'app-shell';
    document.body.prepend(shell);
    mount(<WindowTitlebar />, shell);
  }
`;

let server;
let browser;
before(async () => {
  server = await createServer({
    plugins: [{
      name: 'ux-p2-zindex-layers-fixture',
      resolveId(id) { if (id === moduleUrl) return moduleId; },
      load(id) { if (id === moduleId) return fixtureModule; },
    }],
    server: { host: '127.0.0.1', port: 17984, strictPort: false, hmr: false, watch: null },
  });
  await server.listen();
  browser = await chromium.launch({ channel: 'chrome', headless: true });
});
after(async () => {
  await browser?.close();
  await server?.close();
});

async function openFixture(t, fixture, width = 1440) {
  const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion: 'reduce' });
  t.after(() => page.close());
  page.setDefaultTimeout(10000);
  await page.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort());
  await page.goto(new URL(`scripts/fixtures/${fixture}`, server.resolvedUrls.local[0]).href);
  return page;
}

const readLayer = locator => locator.evaluate(element => Number(getComputedStyle(element).zIndex));
const hasFocus = locator => locator.evaluate(element => document.activeElement === element);
const receivesPointer = locator => locator.evaluate(element => {
  const bounds = element.getBoundingClientRect();
  return element.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2));
});
const runFixture = (page, action, argument) => page.evaluate(
  async ({ url, action, argument }) => (await import(url))[action](argument),
  { url: moduleUrl, action, argument },
);

test('the root layer tokens are ordered and drive the shared modal and context menu', async t => {
  const page = await openFixture(t, 'screenshot-history/preview.html');
  const layers = await page.evaluate(() => {
    const style = getComputedStyle(document.documentElement);
    return ['popover', 'modal', 'fullscreen', 'floating-menu', 'toast', 'window-titlebar']
      .map(name => Number(style.getPropertyValue(`--z-${name}`)));
  });
  assert.deepEqual(layers, [60, 80, 90, 1600, 2000, 10000]);

  await runFixture(page, 'showOverlay', 'modal');
  const modal = page.getByRole('dialog', { name: '回归测试对话框' });
  assert.equal(await readLayer(modal), layers[1]);
  // Open the actual context menu from the underlying toolbar.
  await page.getByRole('button', { name: '截图工具' }).evaluate(button => button.click());
  const menu = page.getByRole('menu', { name: '截图工具' });
  assert.equal(await readLayer(menu), layers[3]);
  assert.ok(await receivesPointer(menu.getByRole('menuitem', { name: '历史截图' })));
});

test('DescribeProviderPicker sits above CreationImagePreview and owns Escape and focus', async t => {
  const page = await openFixture(t, 'creation-image-review/preview.html');
  const preview = page.locator('.creation-image-preview');
  await preview.waitFor();
  await runFixture(page, 'mountPickerInPreview');
  const trigger = preview.getByRole('button', { name: '打开反推浮层', exact: true });
  await trigger.click();
  const menu = page.getByRole('menu', { name: '选择反推引擎' });
  const option = menu.getByRole('menuitem', { name: /Bowerbird Cloud/ });
  await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'menuitem');
  assert.ok(await readLayer(menu) > await readLayer(preview));
  assert.ok(await receivesPointer(option));

  await option.dispatchEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true });
  assert.ok(await menu.isVisible());
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'detached' });
  assert.ok(await preview.isVisible());
  assert.ok(await hasFocus(trigger));

  // Before the focus frame runs, Escape originates in the outer preview itself.
  const earlyEscape = await trigger.evaluate(async (element, url) => (await import(url)).escapeBeforePickerFocus(element), moduleUrl);
  assert.deepEqual(earlyEscape, { opened: true, consumed: true, focusFrameCancelled: true });
  assert.ok(await preview.isVisible());
  assert.ok(await hasFocus(trigger));

  await trigger.click();
  await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'menuitem');
  await trigger.evaluate(element => element.addEventListener('focus', () => { window.triggerRefocused = true; }, { once: true }));
  await runFixture(page, 'replacePickerWithModal');
  const close = page.getByRole('dialog', { name: '回归测试对话框' }).getByRole('button', { name: '关闭' });
  await page.waitForFunction(() => document.activeElement?.closest('[role="dialog"]')?.querySelector('h2')?.textContent === '回归测试对话框');
  assert.ok(await hasFocus(close));
  assert.equal(await menu.count(), 0);
  assert.equal(await page.evaluate(() => window.triggerRefocused), undefined);
});

test('both read-only chip previews escape the generation record panel', async t => {
  const page = await openFixture(t, 'creation-image-review/preview.html');
  const preview = page.locator('.creation-image-preview');
  await preview.waitFor();
  await runFixture(page, 'preparePreview');
  await preview.getByRole('button', { name: '关闭预览' }).click();
  await page.getByTitle('重播展开动效').click();
  const record = preview.locator('.creation-image-preview-history .creation-editor-readonly');
  const imageChip = record.locator('[data-asset-id="review-one"]');
  const keywordChip = record.locator('[data-keyword][data-body="柔和的侧光"]');
  for (const [chip, tooltip] of [
    [imageChip, page.locator('body > img.pointer-events-none.fixed[alt=""]')],
    [keywordChip, page.locator('body > .pointer-events-none.fixed').filter({ hasText: /^柔和的侧光$/ })],
  ]) {
    await chip.scrollIntoViewIfNeeded();
    await page.mouse.move(1, 1);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await chip.hover();
    await tooltip.waitFor();
    assert.ok(await readLayer(tooltip) > await readLayer(preview));
  }
});

test('narrow library controls stay open during search interactions and the panel yields to overlays', async t => {
  const page = await openFixture(t, 'catalog-paging/preview.html?navigation&home&semantic', 360);
  await page.evaluate(() => {
    window.semanticInvoke = async () => ({
      supported: true, libraryId: 'test', modelState: 'ready', indexState: 'running',
      backfillComplete: true, eligible: 1, indexed: 1,
    });
  });
  const overflow = page.getByRole('button', { name: '更多素材库控件' });
  await overflow.click();
  const controls = page.getByRole('dialog', { name: '素材库控件' });
  const trigger = controls.getByRole('button', { name: '以文搜图' });
  const panel = page.getByRole('dialog', { name: '以文搜图', exact: true });
  const field = panel.getByRole('textbox', { name: '描述想找的图片' });

  await trigger.click();
  await field.click();
  await field.fill('侧光');
  const layer = await readLayer(panel);
  assert.equal(layer, 60);
  assert.equal(await overflow.getAttribute('aria-expanded'), 'true');
  assert.equal(await controls.evaluate(element => element.inert), false);
  assert.ok(await hasFocus(field));
  for (const [kind, selector] of [['modal', '.app-modal-backdrop'], ['lightbox', '.media-lightbox']]) {
    await runFixture(page, 'showOverlay', kind);
    const overlay = page.locator(selector);
    assert.ok(await readLayer(overlay) > layer);
    await panel.waitFor({ state: 'detached' });
    await overlay.getByRole('button', { name: /关闭/ }).press('Escape');
    await overlay.waitFor({ state: 'detached' });
    await trigger.click();
    assert.equal(await field.inputValue(), '侧光');
  }

  await field.fill('图'.repeat(513));
  assert.ok(await panel.getByRole('alert').evaluate(element => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--bb-danger-strong)';
    element.append(probe);
    const matches = getComputedStyle(element).color === getComputedStyle(probe).color;
    probe.remove();
    return matches;
  }));
  await page.mouse.click(12, 880);
  await panel.waitFor({ state: 'detached' });
  await controls.waitFor({ state: 'hidden' });
  assert.equal(await overflow.getAttribute('aria-expanded'), 'false');
});

test('the history backdrop leaves the isolated WindowTitlebar interactive and restores keyboard focus visibility', async t => {
  const page = await openFixture(t, 'screenshot-history/preview.html');
  await runFixture(page, 'showTitlebar');
  await page.getByRole('button', { name: '截图工具' }).click();
  await page.getByRole('menuitem', { name: '历史截图' }).click();
  const history = page.getByRole('dialog', { name: '历史截图' });
  const titlebar = page.locator('.app-window-titlebar');
  assert.equal(await readLayer(history), 90);
  assert.ok(await readLayer(titlebar) > await readLayer(history));
  const minimize = titlebar.getByRole('button', { name: '最小化窗口' });
  assert.ok(await receivesPointer(minimize));
  await minimize.click();
  await page.waitForFunction(() => window.calls.some(call => call.command === 'plugin:window|minimize'));
  await history.getByRole('button', { name: '查看这张历史截图' }).first().press('Enter');
  await history.getByRole('button', { name: '返回列表' }).press('Enter');
  const content = history.locator('.screenshot-history-content');
  await page.waitForFunction(() => document.activeElement?.matches('.screenshot-history-content'));
  assert.ok(await content.evaluate(element => element.matches(':focus-visible') && getComputedStyle(element).outlineStyle === 'solid'));
});
