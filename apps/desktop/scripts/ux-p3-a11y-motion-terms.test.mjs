import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { createServer } from 'vite';
import { chromium } from '../../html-renderer/node_modules/playwright/index.mjs';

const fixtureModule = '/ux-p3-fixture.js';
let server;
let browser;
before(async () => {
  server = await createServer({
    plugins: [{
      name: 'ux-p3-fixture',
      resolveId(id) { if (id === fixtureModule) return id; },
      transform(source, id) {
        // Exercise the gated legacy sidebar with synthetic folders only.
        if (id.endsWith('/src/lib/featureFlags.ts')) return source.replace('COLLECTIONS_FEATURE_ENABLED = false', 'COLLECTIONS_FEATURE_ENABLED = true');
      },
      load(id) {
        if (id !== fixtureModule) return;
        return `
          import { createElement, useState } from 'react';
          import { createRoot } from 'react-dom/client';
          import { AssetDetail } from '/src/components/AssetDetail.tsx';
          import { GenerationPanel } from '/src/components/GenerationPanel.tsx';
          import { Lightbox } from '/src/components/Lightbox.tsx';

          export function mount(Component, props = {}) {
            const host = document.body.appendChild(document.createElement('div'));
            host.id = 'ux-p3-fixture';
            createRoot(host).render(createElement({ AssetDetail, GenerationPanel, Lightbox: Preview }[Component], props));
          }

          function Preview({ images }) {
            const [index, setIndex] = useState(0);
            const [open, setOpen] = useState(true);
            return open && createElement(Lightbox, { images, index, onIndexChange: setIndex, onClose: () => setOpen(false) });
          }
        `;
      },
    }],
    server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false, watch: null },
  });
  await server.listen();
  browser = await chromium.launch({ channel: 'chrome', headless: true });
});
after(async () => {
  await browser?.close();
  await server?.close();
});

async function openFixture(t, fixture) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, reducedMotion: 'reduce' });
  t.after(() => page.close());
  page.setDefaultTimeout(15000);
  await page.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort());
  await page.goto(new URL(`scripts/fixtures/${fixture}`, server.resolvedUrls.local[0]).href);
  return page;
}

test('Lightbox preserves zoomed drags and announces conversion and image errors', async t => {
  const page = await openFixture(t, 'project-drop/preview.html?layout');
  await page.waitForFunction(() => window.store);
  await page.route('**/missing-image.png', route => route.fulfill({ status: 404, body: '' }));
  await page.evaluate(async path => {
    const { mount } = await import(path);
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const image = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="160" height="120"><rect width="160" height="120" fill="green"/></svg>');
    window.__TAURI_INTERNALS__.invoke = (command, args) => command === 'external_files_media'
      ? new Promise(resolve => { window.finishConversion = () => resolve(image); }) : invoke(command, args);
    mount('Lightbox', { images: [image, 'photo.heic', '/missing-image.png'] });
  }, fixtureModule);

  const dialog = page.getByRole('dialog', { name: /^媒体预览/ });
  const close = dialog.getByRole('button', { name: '关闭预览', exact: true });
  const previous = dialog.getByRole('button', { name: '上一张', exact: true });
  const next = dialog.getByRole('button', { name: '下一张', exact: true });
  await close.waitFor();
  assert.equal(await previous.isDisabled(), true);
  const image = dialog.getByRole('img', { name: '预览图 1' });
  await image.dblclick();
  assert.match(await image.evaluate(el => el.style.transform), /scale\(2\)/);
  const bounds = await image.boundingBox();
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await page.mouse.down();
  await page.mouse.move(30, 50);
  // Retarget the native release to the backdrop even if the panned image followed the pointer.
  await image.evaluate(el => { el.style.pointerEvents = 'none'; });
  await dialog.evaluate(el => el.addEventListener('mouseup', event => { window.releasedOnBackdrop = event.target === el; }, { once: true }));
  await page.mouse.up();
  assert.equal(await page.evaluate(() => window.releasedOnBackdrop), true);
  assert.equal(await dialog.isVisible(), true);

  await next.click();
  await dialog.getByRole('status').filter({ hasText: '正在转换图片格式' }).waitFor();
  await page.waitForFunction(() => window.finishConversion);
  await page.evaluate(() => window.finishConversion());
  await dialog.getByRole('img', { name: '预览图 2' }).waitFor();
  await next.click();
  await dialog.getByRole('status').filter({ hasText: '图片加载失败' }).waitFor();
  assert.equal(await next.isDisabled(), true);
  assert.equal(await previous.isEnabled(), true);

  await page.mouse.move(30, 50);
  await page.mouse.down();
  await page.mouse.move(50, 50);
  await page.mouse.move(30, 50);
  await page.mouse.up();
  assert.equal(await dialog.isVisible(), true, 'moving away and back is still a drag');
  await page.mouse.click(30, 50);
  await dialog.waitFor({ state: 'detached' });
});

test('project card tilt is skipped under reduced motion and batched otherwise', async t => {
  const page = await openFixture(t, 'project-drop/preview.html?layout');
  await page.getByRole('navigation', { name: '首页' }).getByRole('button', { name: '项目', exact: true }).click();
  const panel = page.locator('.project-manager-panel');
  const search = panel.getByRole('textbox', { name: '搜索项目' });
  await search.focus();
  assert.deepEqual(await search.evaluate(el => {
    const field = el.closest('.project-manager-search');
    const style = getComputedStyle(field);
    field.style.color = 'var(--bb-blue)';
    const blue = getComputedStyle(field).color;
    field.style.removeProperty('color');
    return [style.outlineStyle, style.outlineWidth, style.outlineColor === blue];
  }), ['solid', '1px', true]);

  const slot = panel.locator('.project-manager-slot').first();
  const burst = () => slot.evaluate(async el => {
    let reads = 0;
    const original = el.getBoundingClientRect;
    el.getBoundingClientRect = () => { reads++; return original.call(el); };
    try {
      for (const x of [10, 20, 30]) {
        el.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', clientX: x }));
      }
      const immediate = reads;
      await new Promise(resolve => requestAnimationFrame(resolve));
      return [immediate, reads, Boolean(el.style.getPropertyValue('--pm-tilt-x'))];
    } finally {
      el.getBoundingClientRect = original;
    }
  });
  assert.deepEqual(await burst(), [0, 0, false]);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  assert.deepEqual(await burst(), [0, 1, true]);
});

test('reduced motion keeps save and hover-to-drop status indicators static', async t => {
  const page = await openFixture(t, 'project-drop/preview.html?layout');
  const states = await page.evaluate(async () => {
    await import('/src/components/CanvasNotes.css');
    const probe = document.body.appendChild(document.createElement('div'));
    probe.innerHTML = `<div class="canvas-board-toolbar"><span class="canvas-save-state is-visible"><svg></svg></span></div>
      <div class="canvas-cell-drop-target"></div>`;
    const spinner = getComputedStyle(probe.querySelector('svg')).animationName;
    const target = probe.querySelector('.canvas-cell-drop-target');
    const waiting = getComputedStyle(target, '::after');
    const pending = [waiting.animationName, new DOMMatrixReadOnly(waiting.transform).a];
    target.classList.add('is-ready');
    const ready = getComputedStyle(target, '::after');
    return { spinner, pending, ready: [ready.animationName, ready.transform] };
  });
  assert.deepEqual(states, { spinner: 'none', pending: ['none', 0], ready: ['none', 'none'] });
});

test('sidebar folder actions appear on keyboard focus and rejected drops announce an error', async t => {
  const page = await openFixture(t, 'project-drop/preview.html');
  await page.waitForFunction(() => window.store);
  await page.evaluate(() => {
    window.store.setState({ folders: [{ id: 'a11y-folder', name: '测试文件夹', kind: 'folder' }] });
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = (command, args) => command === 'move_assets_to_folder'
      ? Promise.reject(new Error('synthetic folder move rejected')) : invoke(command, args);
  });
  const folder = page.getByRole('button', { name: '测试文件夹', exact: true });
  const row = folder.locator('..');
  const rename = row.getByTitle('改名', { exact: true });
  const opacity = () => rename.evaluate(async el => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return getComputedStyle(el.parentElement).opacity;
  });
  assert.equal(await opacity(), '0');
  await folder.focus();
  assert.equal(await opacity(), '1');
  await page.keyboard.press('Tab');
  assert.equal(await rename.evaluate(el => el === document.activeElement), true);
  await row.evaluate(async el => {
    const { setDragAssets } = await import('/src/lib/dragPayload.ts');
    setDragAssets(['one']);
    el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: new DataTransfer() }));
    setDragAssets(null);
  });
  await page.getByRole('alert').filter({ hasText: '添加到文件夹失败' }).waitFor();
});

test('the library project menu inherits the opaque industrial surface in both themes', async t => {
  const page = await openFixture(t, 'library-composer/preview.html');
  await page.getByRole('combobox', { name: '选择项目', exact: true }).click();
  const menu = page.getByRole('listbox', { name: '选择项目' });
  await menu.waitFor();
  for (const theme of ['dark', 'light']) {
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    const style = await menu.evaluate(el => {
      const surface = getComputedStyle(el);
      const selected = el.querySelector('[aria-selected="true"]');
      const point = getComputedStyle(selected, '::before');
      return { filter: surface.backdropFilter, background: surface.backgroundColor, shadow: surface.boxShadow,
        selection: getComputedStyle(selected).backgroundImage, point: [point.width, point.height] };
    });
    assert.equal(style.filter, 'none');
    assert.match(style.background, /^rgb\(/);
    assert.match(style.shadow, /8px 8px/);
    assert.equal(style.selection, 'none');
    assert.deepEqual(style.point, ['4px', '4px']);
  }
});

test('AssetDetail exposes the full name and process image actions without decorative English', async t => {
  const page = await openFixture(t, 'creation-image-review/preview.html');
  await page.getByRole('button', { name: '关闭预览', exact: true }).click();
  await page.evaluate(async path => {
    const { useStore } = await import('/src/store.ts');
    const { mount } = await import(path);
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = (command, args) => command === 'list_generation_group'
      ? Promise.resolve(useStore.getState().assets) : invoke(command, args);
    useStore.setState({ detailAssetId: 'review-one' });
    mount('AssetDetail');
  }, fixtureModule);
  const detail = page.locator('#ux-p3-fixture .asset-detail');
  await detail.getByTitle('城市肖像 · 画面一', { exact: true }).waitFor();
  assert.doesNotMatch(await detail.innerText(), /Asset workspace|Asset intelligence/);
  assert.equal(await detail.getByRole('button', { name: '上一张过程图', exact: true }).isDisabled(), true);
  await detail.getByRole('button', { name: '下一张过程图', exact: true }).click();
  await detail.getByTitle('花影 · 画面二', { exact: true }).waitFor();
});

test('generation icon actions are named and workflow prices use Bcoin', async t => {
  const page = await openFixture(t, 'creation-image-review/preview.html');
  await page.getByRole('button', { name: '关闭预览', exact: true }).click();
  await page.evaluate(async path => {
    const { useStore } = await import('/src/store.ts');
    useStore.setState({ activeJobId: 'review-job', genPanelOpen: true, activeSessionKind: 'generation' });
    (await import(path)).mount('GenerationPanel');
  }, fixtureModule);
  const panel = page.locator('#ux-p3-fixture');
  for (const name of ['重新编辑首轮', '重试首轮', '复用首轮到创作板', '编辑这一轮并继续生成', '重试这一轮']) {
    const button = panel.getByRole('button', { name, exact: true });
    await button.waitFor();
    assert.equal(await button.locator('svg').getAttribute('aria-hidden'), 'true');
  }

  // Preset creation is feature-gated. Check its cancel controls in source as well.
  for (const component of ['CreationBoard', 'GenerationPanel', 'CloudAgentPanel', 'WorkflowCardItem']) {
    const source = await readFile(new URL(`../src/components/${component}.tsx`, import.meta.url), 'utf8');
    assert.doesNotMatch(source.replaceAll('即梦积分', ''), /积分/, component);
    if (component === 'CreationBoard' || component === 'GenerationPanel') {
      assert.match(source, /<button\s+type="button"\s+aria-label="取消新建用途"[^>]*[\s\S]*?<span aria-hidden="true">✕<\/span>/);
    }
  }
});

test('Chinese DSH effort labels still submit the existing max and off values', async t => {
  const page = await openFixture(t, 'local-chat/preview.html');
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.locator('.canvas-workspace[aria-busy="false"]').waitFor();
  await page.evaluate(async () => {
    const { setupChatDsh } = await import('/src/lib/chatCapabilities.ts');
    await setupChatDsh({ mode: 'auto' });
  });
  const panel = page.locator('[data-project-inspector="chat"]');
  const effort = scope => scope.getByRole('combobox', { name: 'DSH 推理强度', exact: true });
  const list = page.getByRole('listbox');
  for (const [provider, label, value] of [['dsh-cloud', '最高', 'max'], ['dsh-local', '无推理', 'off']]) {
    const id = await page.evaluate(async provider => {
      const { useLocalChatStore } = await import('/src/lib/localChatStore.ts');
      const { finish } = await import('/scripts/fixtures/local-chat/mock.ts');
      const chat = await useLocalChatStore.getState().send({ projectId: 'p', provider, text: '旧配置', referenceAssetIds: [],
        placement: { x: 300, y: provider === 'dsh-cloud' ? 160 : 520, width: 350, height: 220, zIndex: 4 } });
      finish(chat.id);
      return chat.nodeId;
    }, provider);
    const card = page.locator(`[data-workflow-card="${id}"]`);
    await effort(card).click();
    await list.waitFor();
    assert.deepEqual(await list.getByRole('option').allTextContents(), ['无推理', '低', '高', '最高']);
    await list.getByRole('option', { name: '高', exact: true, selected: true }).waitFor();
    await page.keyboard.press('Escape');
    await card.getByRole('button', { name: '查看 Agent 详情' }).click();
    await effort(panel).click();
    await list.getByRole('option', { name: label, exact: true }).click();
    await panel.getByRole('textbox').fill('继续对话');
    await panel.getByRole('button', { name: '发送对话消息' }).click();
    const sent = await page.waitForFunction(async provider => {
      const { calls } = await import('/scripts/fixtures/local-chat/mock.ts');
      return calls.find(call => call.command === 'local_chat_send' && call.args.input.provider === provider && call.args.input.text === '继续对话')?.args.input.codexOptions;
    }, provider);
    assert.deepEqual(await sent.jsonValue(), { model: 'deepseek-flash', reasoningEffort: value });
    await panel.getByRole('button', { name: '关闭对话详情' }).click();
  }
});
