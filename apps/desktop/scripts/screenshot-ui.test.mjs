import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'vite';
import { chromium } from '../../html-renderer/node_modules/playwright/index.mjs';
const server = await createServer({ cacheDir: '.tmp/screenshot-vite', optimizeDeps: { entries: ['scripts/fixtures/screenshot/preview.html'] }, server: { host: '127.0.0.1', port: 1579, strictPort: true, hmr: false, watch: null } });
await server.listen();
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
const errors = []; page.on('pageerror', e => errors.push(e.message));
const url = 'http://127.0.0.1:1579/scripts/fixtures/screenshot/preview.html';
async function drag(x1, y1, x2, y2) {
  await page.mouse.move(x1, y1); await page.mouse.down(); await page.mouse.move(x2, y2, { steps: 8 }); await page.mouse.up();
}
async function output() { return page.evaluate(() => window.calls.filter(c => c.command === 'screenshot_output').at(-1)?.args); }
async function selectionRect() { return page.locator('.snip-selection').evaluate(el => ({ x: Math.round(parseFloat(el.style.left) * 16), y: Math.round(parseFloat(el.style.top) * 12), width: Math.round(parseFloat(el.style.width) * 16), height: Math.round(parseFloat(el.style.height) * 12) })); }
async function toolbarGeometry(placement) {
  await page.waitForFunction(placement => {
    const selection = document.querySelector('.snip-selection')?.getBoundingClientRect();
    const toolbar = document.querySelector('.snip-toolbar')?.getBoundingClientRect();
    if (!selection || !toolbar) return false;
    const edge = placement === 'outside' ? toolbar.top - selection.bottom
      : placement === 'above' ? selection.top - toolbar.bottom : selection.bottom - toolbar.bottom;
    return Math.abs(edge - 8) < 1 && toolbar.left >= 7.5 && toolbar.top >= 7.5
      && toolbar.right <= innerWidth - 7.5 && toolbar.bottom <= innerHeight - 7.5;
  }, placement);
  return page.evaluate(() => ({
    selection: document.querySelector('.snip-selection').getBoundingClientRect().toJSON(),
    toolbar: document.querySelector('.snip-toolbar').getBoundingClientRect().toJSON(),
  }));
}
async function loupePixel() { return page.locator('.snip-loupe canvas').evaluate(el => [...el.getContext('2d').getImageData(57, 57, 1, 1).data]); }
async function pixels(data) {
  return page.evaluate(async data => {
    const image = new Image(); image.src = data; await image.decode();
    const canvas = document.createElement('canvas'); canvas.width = image.width; canvas.height = image.height;
    const ctx = canvas.getContext('2d'); ctx.drawImage(image, 0, 0);
    return { width: canvas.width, height: canvas.height, pixel: [...ctx.getImageData(20, 20, 1, 1).data] };
  }, data);
}
try {
  await page.goto(url); await page.waitForFunction(() => window.calls?.some(c => c.command === 'screenshot_show'));
  await page.evaluate(() => document.addEventListener('keydown', event => event.stopPropagation(), { once: true }));
  await page.keyboard.press('Escape');
  assert.ok(await page.evaluate(() => window.calls.some(c => c.command === 'screenshot_cancel')), 'Esc must exit even when a child layer consumes bubbling keys');
  await page.getByRole('button', { name: '历史截图', exact: true }).click();
  const history = page.getByRole('dialog', { name: '历史截图' });
  await history.getByRole('button', { name: '添加到画板', exact: true }).click();
  await history.getByText('当前未打开画板，截图已保存到素材库', { exact: true }).waitFor();
  await page.goto(url + '?pendingDecode');
  await page.waitForFunction(() => window.calls?.some(c => c.command === 'screenshot_show'), null, { timeout: 5000 });
  assert.ok(await page.evaluate(() => window.basePaints > 0), 'hidden frame is drawn before showing without awaiting decode');
  await page.goto(url + '?mode=pin'); await page.getByAltText('置顶截图').waitFor();
  assert.equal(await page.locator('.snip-pin-bar').count(), 0, 'pinned screenshot has no permanent toolbar');
  assert.deepEqual(await page.locator('.snip-pin').evaluate(el => ({ border: getComputedStyle(el).borderWidth, background: getComputedStyle(el).backgroundColor })), { border: '0px', background: 'rgba(0, 0, 0, 0)' });
  const pinImage = page.getByAltText('置顶截图');
  assert.deepEqual(await pinImage.boundingBox(), { x: 0, y: 0, width: 800, height: 600 });
  assert.equal(await page.evaluate(() => [document.documentElement, document.body, document.querySelector('#root')].every(el => getComputedStyle(el).backgroundColor === 'rgba(0, 0, 0, 0)')), true, 'pin page has no opaque application backdrop');
  await pinImage.hover(); await page.mouse.wheel(0, -100);
  await page.waitForFunction(() => window.calls?.some(c => c.command === 'plugin:window|set_size'));
  const scaled = await page.evaluate(() => window.calls.find(c => c.command === 'plugin:window|set_size').args.value.size);
  assert.ok(Math.abs(scaled.width / scaled.height - 4 / 3) < .001, 'wheel zoom preserves the image aspect ratio');
  await page.setViewportSize({ width: 80, height: 60 });
  assert.deepEqual(await pinImage.boundingBox(), { x: 0, y: 0, width: 80, height: 60 }, 'small pins retain image-only geometry');
  await page.setViewportSize({ width: 800, height: 600 });
  await pinImage.click();
  assert.equal(await page.evaluate(() => window.calls.some(c => c.command === 'plugin:window|start_dragging')), false, 'a click must not enter the native move loop');
  await drag(100, 100, 110, 110);
  assert.equal(await page.evaluate(() => window.calls.filter(c => c.command === 'plugin:window|start_dragging').length), 1, 'one native drag starts after moving past the threshold');
  await pinImage.dblclick();
  assert.equal(await page.evaluate(() => window.calls.filter(c => c.command === 'plugin:window|close').length), 1, 'double click closes the pin');
  await page.goto(url); await page.waitForFunction(() => window.calls?.some(c => c.command === 'plugin:window|show'));
  // Odd-sized nearest-neighbour loupe: the labelled source pixel is its exact centre.
  await page.mouse.move(500, 150); await page.getByText('1000, 300 px', { exact: true }).waitFor();
  await page.getByText('#FF0000', { exact: true }).waitFor(); assert.deepEqual(await loupePixel(), [255, 0, 0, 255]);
  const initialPaints = await page.evaluate(() => window.basePaints);
  await page.keyboard.press('ArrowRight'); await page.getByText('1001, 300 px', { exact: true }).waitFor();
  await page.getByText('#00FF00', { exact: true }).waitFor(); assert.deepEqual(await loupePixel(), [0, 255, 0, 255]);
  assert.ok(await page.evaluate(() => window.calls.some(c => c.command === 'plugin:window|set_cursor_position' && c.args.value.position.x === 500.5 && c.args.value.position.y === 150)));
  await page.keyboard.press('a'); await page.getByText('1000, 300 px', { exact: true }).waitFor();
  await page.keyboard.down('w'); await page.keyboard.down('w'); await page.keyboard.up('w'); await page.getByText('1000, 298 px', { exact: true }).waitFor();
  await page.keyboard.press('s'); await page.keyboard.press('s'); await page.getByText('1000, 300 px', { exact: true }).waitFor();
  await page.keyboard.press('c');
  assert.ok(await page.evaluate(() => window.readbacks.some(r => r.canvasWidth === 1 && r.canvasHeight === 1)), 'colour sampling uses a one-pixel buffer');
  assert.equal(await page.evaluate(() => window.basePaints), initialPaints, 'cursor/loupe never repaint the full screenshot');
  // Loupe flips away from edges and clamps source reads at all four corners.
  for (const [x, y] of [[0, 0], [799, 0], [0, 599], [799, 599]]) {
    await page.mouse.move(x, y); await page.getByText(`${x * 2}, ${y * 2} px`, { exact: true }).waitFor();
    const box = await page.locator('.snip-loupe').boundingBox();
    assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= 800 && box.y + box.height <= 600);
  }
  // Retina fixture: the 400×300 CSS selection must export 800×600 source pixels.
  await drag(500, 380, 100, 80); await page.getByText('800 × 600', { exact: true }).waitFor();
  const originalRect = await selectionRect();
  await page.keyboard.press('ArrowRight'); assert.deepEqual(await selectionRect(), { ...originalRect, x: originalRect.x + 1 });
  // Real repeated keydown events must continue to move one source pixel per event.
  await page.keyboard.down('ArrowDown'); await page.keyboard.down('ArrowDown'); await page.keyboard.up('ArrowDown');
  assert.deepEqual(await selectionRect(), { ...originalRect, x: originalRect.x + 1, y: originalRect.y + 2 });
  await page.keyboard.press('ArrowLeft'); await page.keyboard.press('ArrowUp'); await page.keyboard.press('ArrowUp');
  for (const modifier of ['Control', 'Meta']) {
    await page.keyboard.press(`${modifier}+ArrowRight`); assert.equal((await selectionRect()).width, originalRect.width + 1);
    await page.keyboard.press('Shift+ArrowRight'); assert.deepEqual(await selectionRect(), originalRect);
  }
  await page.keyboard.press('Control+ArrowLeft'); assert.deepEqual(await selectionRect(), { ...originalRect, x: originalRect.x - 1, width: originalRect.width + 1 });
  await page.keyboard.press('Shift+ArrowLeft'); assert.deepEqual(await selectionRect(), originalRect);
  assert.equal(await page.evaluate(() => window.basePaints), initialPaints, 'selection movement never repaints pixels');
  await page.getByRole('button', { name: '复制截图', exact: true }).click();
  let exported = await output(); assert.equal(exported.action, 'copy');
  const base = exported.data; assert.deepEqual(await pixels(base), { width: 800, height: 600, pixel: [255, 255, 255, 255] });
  await page.getByRole('button', { name: '箭头', exact: true }).click(); await drag(140, 140, 300, 200);
  await page.getByRole('button', { name: '添加到画板', exact: true }).click();
  assert.equal((await output()).action, 'canvas');
  assert.equal((await output()).shapes[0].token, '<point>100 200</point> → <point>500 400</point>', 'tokens use cropped source pixels');
  await page.keyboard.press('Meta+Enter');
  await page.waitForFunction(() => window.calls.filter(c => c.command === 'screenshot_output' && c.args.action === 'canvas').length === 2);
  await page.getByRole('button', { name: '撤销', exact: true }).click();
  // All annotation tools produce pixels, undo returns byte-identical crop, redo restores them.
  for (const name of ['矩形', '椭圆', '直线／折线', '箭头', '画笔', '荧光笔', '马赛克', '高斯模糊']) {
    await page.getByRole('button', { name, exact: true }).click();
    const before = await page.evaluate(() => window.basePaints);
    await page.mouse.move(150, 160); await page.mouse.down(); await page.mouse.move(340, 260, { steps: 8 });
    await page.waitForFunction(() => document.querySelector('.snip-draft').width === 1600);
    assert.equal(await page.evaluate(() => window.basePaints), before, `${name} preview does not replay committed pixels`);
    await page.mouse.up();
    assert.equal(await page.evaluate(() => window.basePaints), before, `${name} appends to the committed bitmap`);
    if (name === '矩形') {
      await page.mouse.move(200, 160); await page.keyboard.down('Alt');
      await page.getByText('#FF0000', { exact: true }).waitFor(); await page.keyboard.up('Alt');
      await page.getByRole('button', { name: '颜色 #4d9fff', exact: true }).click(); await page.keyboard.press('c');
      assert.equal(await page.getByLabel('自定义颜色', { exact: true }).inputValue(), '#ff0000', 'C samples committed annotations as shown by the loupe');
    }
    const beforeExport = await page.evaluate(() => window.basePaints);
    await page.getByRole('button', { name: '复制截图', exact: true }).click();
    assert.equal(await page.evaluate(() => window.basePaints), beforeExport, 'export crops the cached composition');
    const drawn = (await output()).data; assert.notEqual(drawn, base, name);
    await page.getByRole('button', { name: '撤销', exact: true }).click();
    assert.equal(await page.evaluate(() => window.basePaints), beforeExport + 1, `${name} undo rebuilds the committed bitmap`);
    if (name === '矩形') {
      await page.keyboard.down('Alt'); await page.getByText('#FFFFFF', { exact: true }).waitFor(); await page.keyboard.up('Alt');
    }
    await page.getByRole('button', { name: '复制截图', exact: true }).click(); assert.equal((await output()).data, base, `${name} undo`);
    await page.getByRole('button', { name: '重做', exact: true }).click();
    await page.getByRole('button', { name: '复制截图', exact: true }).click(); assert.equal((await output()).data, drawn, `${name} redo`);
    await page.getByRole('button', { name: '撤销', exact: true }).click();
  }
  // The same hovered-object wheel rule as the image annotator; a burst is one undo step.
  await page.getByRole('button', { name: '矩形', exact: true }).click(); await drag(150, 160, 340, 260);
  await page.getByRole('button', { name: '复制截图', exact: true }).click(); const thin = (await output()).data;
  await page.getByRole('button', { name: '直线／折线', exact: true }).click(); await page.mouse.click(220, 300);
  await page.mouse.move(150, 200); await page.mouse.wheel(0, -100);
  await page.getByRole('button', { name: '复制截图', exact: true }).click();
  assert.ok((await output()).data === thin, 'pending polyline prevents edits to existing objects');
  await page.getByRole('button', { name: '矩形', exact: true }).click();
  await page.mouse.move(150, 200); await page.mouse.wheel(0, -100); await page.mouse.wheel(0, -100);
  await page.getByRole('button', { name: '复制截图', exact: true }).click();
  assert.notEqual((await output()).data, thin, 'wheel changes the existing hovered stroke');
  await page.getByRole('button', { name: '撤销', exact: true }).click();
  await page.getByRole('button', { name: '复制截图', exact: true }).click();
  assert.equal((await output()).data, thin, 'one undo restores the whole thickness gesture');
  await page.getByRole('button', { name: '撤销', exact: true }).click();
  // Filled shapes, erasing annotations and undo restore actual pixels.
  await page.getByRole('button', { name: '矩形', exact: true }).click();
  await page.getByRole('checkbox', { name: '实心' }).check(); await drag(150, 160, 340, 260);
  await page.getByRole('button', { name: '复制截图', exact: true }).click(); const filled = (await output()).data;
  await page.getByRole('button', { name: '橡皮擦', exact: true }).click(); await drag(180, 200, 300, 200);
  await page.getByRole('button', { name: '复制截图', exact: true }).click(); assert.notEqual((await output()).data, filled, 'eraser restores screenshot under brush');
  await page.getByRole('button', { name: '撤销', exact: true }).click();
  await page.getByRole('button', { name: '复制截图', exact: true }).click(); assert.equal((await output()).data, filled, 'erase undo restores annotation');
  await page.getByRole('button', { name: '撤销', exact: true }).click();
  for (const name of ['直线／折线', '箭头', '画笔', '荧光笔']) {
    await page.getByRole('button', { name, exact: true }).click(); await drag(170, 280, 320, 280);
    await page.getByRole('button', { name: '复制截图', exact: true }).click();
    const stroke = (await output()).data;
    assert.ok(stroke !== base, `${name} remains a visible stroke after filled rectangle`);
    await page.mouse.move(240, 280); await page.mouse.wheel(0, -100);
    await page.getByRole('button', { name: '复制截图', exact: true }).click();
    assert.ok((await output()).data !== stroke, `${name} remains editable after filled rectangle`);
    await page.getByRole('button', { name: '撤销', exact: true }).click();
    await page.getByRole('button', { name: '撤销', exact: true }).click();
  }
  await page.getByRole('button', { name: '矩形', exact: true }).click(); await page.getByRole('checkbox', { name: '实心' }).uncheck();
  // Line strip ends on right click without losing the screenshot selection.
  await page.getByRole('button', { name: '直线／折线', exact: true }).click();
  await page.mouse.click(160, 180); await page.mouse.click(240, 260); await page.mouse.click(330, 180);
  await page.evaluate(() => { window.cancelSave = true; });
  await page.getByRole('button', { name: '保存截图', exact: true }).click();
  const pendingLine = (await output()).data;
  assert.notEqual(pendingLine, base, 'direct save includes confirmed points of the unfinished line strip');
  assert.ok(await page.locator('.snip-draft').evaluate(el => el.width > 0), 'cancelled save preserves the pending line strip');
  await page.evaluate(() => { window.cancelSave = false; });
  await page.mouse.click(330, 180, { button: 'right' });
  assert.equal(await page.locator('.snip-selection').count(), 1);
  await page.getByRole('button', { name: '复制截图', exact: true }).click(); assert.equal((await output()).data, pendingLine, 'pending and committed line strips export identical pixels');
  await page.getByRole('button', { name: '撤销', exact: true }).click();
  await page.keyboard.press('Tab'); assert.equal(await page.getByRole('button', { name: '箭头', exact: true }).getAttribute('aria-pressed'), 'true');
  const widthBefore = Number(await page.getByLabel('标注粗细').inputValue());
  await page.keyboard.press('2'); assert.equal(Number(await page.getByLabel('标注粗细').inputValue()), widthBefore + 1);
  await page.keyboard.press('1'); assert.equal(Number(await page.getByLabel('标注粗细').inputValue()), widthBefore);
  await page.getByRole('button', { name: '文字', exact: true }).click();
  await page.mouse.click(160, 190); await page.getByRole('textbox', { name: '标注文字' }).fill('中文标注\nScreenshot');
  await page.getByRole('combobox', { name: '字体', exact: true }).selectOption({ label: '宋体' });
  await page.getByLabel('字号', { exact: true }).fill('26');
  await page.getByRole('button', { name: '粗体', exact: true }).click();
  const textWidth = (await page.getByRole('textbox', { name: '标注文字' }).boundingBox()).width;
  const textHandle = await page.getByRole('button', { name: '调整文本框宽度', exact: true }).boundingBox();
  await drag(textHandle.x + 8, textHandle.y + 8, textHandle.x - 160, textHandle.y + 8);
  assert.ok((await page.getByRole('textbox', { name: '标注文字' }).boundingBox()).width < textWidth - 100, 'shared text editor resizes and wraps capture text');
  assert.equal(await page.getByRole('textbox', { name: '标注文字' }).inputValue(), '中文标注\nScreenshot', 'style edits retain text');
  await page.getByRole('button', { name: '保存截图', exact: true }).evaluate(el => el.click());
  const pendingText = (await output()).data;
  assert.notEqual(pendingText, base, 'direct output includes text even before the editor blurs');
  await page.getByRole('textbox', { name: '标注文字' }).waitFor();
  await page.keyboard.press('Control+Enter');
  await page.getByRole('button', { name: '复制截图', exact: true }).click(); assert.equal((await output()).data, pendingText, 'pending and committed text export identical pixels');
  const beforeTyping = await selectionRect();
  await page.mouse.click(180, 220); await page.getByRole('textbox', { name: '标注文字' }).focus(); await page.keyboard.press('ArrowLeft'); await page.keyboard.press('Control+ArrowRight'); await page.keyboard.type('wasd');
  assert.deepEqual(await selectionRect(), beforeTyping, 'text editing must not move selection');
  await page.getByRole('button', { name: '文字', exact: true }).click();
  await page.keyboard.down('Alt'); await page.locator('.snip-loupe').waitFor(); await page.keyboard.up('Alt'); await page.locator('.snip-loupe').waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: '调整选区', exact: true }).click();
  await drag(250, 300, 300, 320); await page.getByText('800 × 600', { exact: true }).waitFor();
  // Resize a corner after moving selection.
  await drag(550, 400, 590, 420); await page.getByText('880 × 640', { exact: true }).waitFor();
  await page.evaluate(() => { window.cancelSave = true; }); await page.getByRole('button', { name: '保存截图', exact: true }).click();
  assert.equal((await output()).action, 'save'); await page.getByRole('toolbar').waitFor();
  await page.evaluate(() => { window.failOutput = true; }); await page.getByRole('button', { name: '复制截图', exact: true }).click();
  await page.getByRole('alert').filter({ hasText: '剪贴板暂时不可用' }).waitFor();
  await page.evaluate(() => { window.failOutput = false; }); await page.getByRole('button', { name: '置顶贴图', exact: true }).click();
  assert.equal((await output()).action, 'pin');
  await mkdir('.tmp/screenshot', { recursive: true }); await page.screenshot({ path: '.tmp/screenshot/editor.png' });
  await page.keyboard.press('Escape'); assert.ok(await page.evaluate(() => window.calls.some(c => c.command === 'screenshot_cancel')));
  // Reuse the same mounted webview: cancel releases pixels and all editing state.
  await page.evaluate(() => window.nextSession(null));
  await page.waitForFunction(() => document.querySelector('.snip-stage canvas').width === 0);
  await page.getByRole('toolbar').waitFor({ state: 'hidden' });
  assert.equal(await page.getByRole('toolbar').count(), 0);
  await page.evaluate(() => window.nextSession('second'));
  await page.waitForFunction(() => window.calls?.some(c => c.command === 'plugin:window|show' && c.args.session === 'second'));
  await drag(100, 80, 500, 380);
  assert.equal(await page.getByRole('button', { name: '撤销', exact: true }).isEnabled(), false);
  await page.getByRole('button', { name: '复制截图', exact: true }).click();
  assert.equal((await output()).data, base, 'reused window has fresh unmarked pixels');
  // A delayed old load cannot show after cancellation or replace a newer frame.
  await page.evaluate(async () => { window.imageDelay = 250; await window.nextSession('stale'); });
  await page.waitForFunction(() => window.calls?.some(c => c.command === 'screenshot_image' && c.args.session === 'stale'));
  await page.evaluate(async () => { await window.nextSession(null); window.imageDelay = 0; await window.nextSession('latest'); });
  await page.waitForFunction(() => window.calls?.some(c => c.command === 'plugin:window|show' && c.args.session === 'latest'));
  await page.waitForTimeout(350);
  assert.equal(await page.evaluate(() => window.calls.some(c => c.command === 'screenshot_show' && c.args.session === 'stale')), false);
  await page.goto(url + '?mode=warm');
  await page.waitForFunction(() => window.calls?.some(c => c.command === 'screenshot_session'));
  assert.equal(await page.evaluate(() => window.calls.some(c => c.command === 'screenshot_image' || c.command === 'screenshot_show')), false);
  await page.evaluate(() => window.nextSession('first-warm'));
  await page.waitForFunction(() => window.calls?.some(c => c.command === 'plugin:window|show' && c.args.session === 'first-warm'));
  // Fractional and unequal X/Y display scales must still resolve exact source pixels.
  for (const viewport of [{ width: 640, height: 480 }, { width: 800, height: 480 }]) {
    await page.setViewportSize(viewport); await page.mouse.move(1000 / 1600 * viewport.width, 300 / 1200 * viewport.height);
    await page.getByText('1000, 300 px', { exact: true }).waitFor(); await page.getByText('#FF0000', { exact: true }).waitFor();
    await page.keyboard.press('ArrowRight'); await page.getByText('1001, 300 px', { exact: true }).waitFor();
    assert.deepEqual(await loupePixel(), [0, 255, 0, 255]);
  }
  await page.setViewportSize({ width: 800, height: 600 });
  // Minimum one-pixel selection survives adjustment; no edge may escape the frame.
  await drag(0, 0, 1, 1);
  await page.keyboard.press('ArrowLeft'); await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Control+ArrowLeft'); await page.keyboard.press('Control+ArrowUp');
  assert.deepEqual(await selectionRect(), { x: 0, y: 0, width: 2, height: 2 });
  await page.keyboard.press('Shift+ArrowRight'); await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.press('Shift+ArrowDown'); await page.keyboard.press('Shift+ArrowDown');
  assert.deepEqual(await selectionRect(), { x: 0, y: 0, width: 1, height: 1 });
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(async data => { const img = new Image(); img.src = data; await img.decode(); return img.width * img.height; }, (await output()).data), 1);
  // Toolbar follows the real selection edges, including movement and resizing.
  await page.goto(url);
  await page.waitForFunction(() => window.calls?.some(c => c.command === 'plugin:window|show'));
  await drag(100, 80, 748, 300);
  const initialToolbar = await toolbarGeometry('outside');
  const expectedLeft = ({selection, toolbar}) => Math.max(8, Math.min(selection.right - toolbar.width, 800 - toolbar.width - 8));
  assert.ok(Math.abs(initialToolbar.toolbar.left - expectedLeft(initialToolbar)) < 1, 'toolbar aligns to the selection right edge within the viewport');
  const geometryPaints = await page.evaluate(() => window.basePaints);
  await drag(200, 160, 240, 180);
  const movedToolbar = await toolbarGeometry('outside');
  assert.equal(movedToolbar.selection.x - initialToolbar.selection.x, 40);
  assert.ok(Math.abs(movedToolbar.toolbar.left - expectedLeft(movedToolbar)) < 1);
  assert.equal(movedToolbar.toolbar.y - initialToolbar.toolbar.y, 20);
  await drag(movedToolbar.selection.right, movedToolbar.selection.bottom, 760, 350);
  const resizedToolbar = await toolbarGeometry('outside');
  assert.equal(resizedToolbar.selection.right, 760);
  assert.equal(resizedToolbar.selection.bottom, 350);
  assert.ok(Math.abs(resizedToolbar.toolbar.left - expectedLeft(resizedToolbar)) < 1);
  assert.equal(await page.evaluate(() => window.basePaints), geometryPaints, 'toolbar movement never repaints screenshot pixels');
  // Choose a boundary where the compact toolbar fits below, but text options do not.
  await page.getByRole('button', { name: '文字', exact: true }).click();
  const expandedToolbar = await toolbarGeometry('outside');
  assert.ok(expandedToolbar.toolbar.height > resizedToolbar.toolbar.height);
  await page.getByRole('button', { name: '调整选区', exact: true }).click();
  await page.mouse.click(20, 20, { button: 'right' });
  const thresholdBottom = Math.round(600 - 16 - (resizedToolbar.toolbar.height + expandedToolbar.toolbar.height) / 2);
  await drag(100, 80, 700, thresholdBottom);
  const compactBoundary = await toolbarGeometry('outside');
  await page.screenshot({ path: '.tmp/screenshot/toolbar-outside.png' });
  await page.getByRole('button', { name: '文字', exact: true }).click();
  const textBoundary = await toolbarGeometry('inside');
  assert.deepEqual(textBoundary.selection, compactBoundary.selection, 'tool changes do not move the selection');
  await page.screenshot({ path: '.tmp/screenshot/toolbar-inside.png' });
  await page.getByRole('button', { name: '调整选区', exact: true }).click();
  const collapsedBoundary = await toolbarGeometry('outside');
  assert.deepEqual(collapsedBoundary.toolbar, compactBoundary.toolbar, 'closing text options returns the toolbar below the selection');
  // Resizing only the viewport Y dimension must still follow the visible bottom edge.
  await page.mouse.click(20, 20, { button: 'right' });
  await drag(100, 80, 790, 590);
  await toolbarGeometry('inside');
  await page.setViewportSize({ width: 800, height: 480 });
  const unequalToolbar = await toolbarGeometry('inside');
  assert.ok(Math.abs(unequalToolbar.selection.bottom - 472) < 1);
  assert.equal(unequalToolbar.selection.right, 790);
  // A tiny edge selection cannot contain the toolbar: keep its controls on screen.
  await page.setViewportSize({ width: 320, height: 260 });
  await page.goto(url);
  await page.waitForFunction(() => window.calls?.some(c => c.command === 'plugin:window|show'));
  await drag(314, 252, 318, 258);
  await toolbarGeometry('above');
  await page.getByRole('button', { name: '文字', exact: true }).click();
  await toolbarGeometry('above');
  const narrowButtons = await page.getByRole('toolbar').locator('button').evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect().toJSON()));
  assert.ok(narrowButtons.every(box => box.left >= 8 && box.top >= 8 && box.right <= 312 && box.bottom <= 252), 'all toolbar buttons remain reachable on a narrow viewport');
  await page.screenshot({ path: '.tmp/screenshot/toolbar-narrow.png' });
  await page.getByRole('button', { name: '复制截图', exact: true }).click();
  assert.equal((await output()).action, 'copy');
  await page.setViewportSize({ width: 800, height: 600 });
  for (const state of ['empty', 'input', 'drawing', 'polyline', 'loading']) {
    await page.goto(url); await page.waitForFunction(() => window.calls?.some(c => c.command === 'screenshot_show'));
    const editing = ['input', 'drawing', 'polyline'].includes(state);
    if (editing) {
      await drag(100, 80, 500, 380);
      await page.getByRole('button', { name: '矩形', exact: true }).click();
      await drag(120, 110, 150, 140);
      const tool = { input: '文字', drawing: '画笔', polyline: '直线／折线' }[state];
      await page.getByRole('button', { name: tool, exact: true }).click();
      await page.mouse.move(160, 190);
      await page.mouse.down();
      if (state !== 'drawing') await page.mouse.up();
      if (state === 'input') {
        const input = page.getByLabel('标注文字');
        await input.fill('输入中');
        await input.dispatchEvent('keydown', { key: 'Escape', isComposing: true });
        assert.equal(await input.inputValue(), '输入中', 'IME Escape keeps the active text box');
      } else {
        await page.waitForFunction(() => document.querySelector('.snip-draft').width > 0);
      }
      await page.keyboard.down('Escape');
      if (state === 'input') await page.getByLabel('标注文字').waitFor({ state: 'detached' });
      else await page.waitForFunction(() => document.querySelector('.snip-draft').width === 0);
      await page.keyboard.down('Escape');
      await page.keyboard.up('Escape');
      assert.equal(await page.evaluate(() => window.calls.some(c => c.command === 'screenshot_cancel')), false, `Esc only cancels ${state}, including key repeats`);
      assert.equal(await page.getByRole('button', { name: '撤销', exact: true }).isEnabled(), true, 'the previous annotation survives');
    }
    if (state === 'loading') { await page.evaluate(async () => { window.imageDelay = 300; await window.nextSession('loading'); }); }
    await page.keyboard.press('Escape');
    assert.ok(await page.evaluate(() => window.calls.some(c => c.command === 'screenshot_cancel')), `Esc closes ${state}`);
    await page.mouse.up();
  }
  await page.goto(url + '?mode=pin'); await page.getByAltText('置顶截图').waitFor();
  for (const dot of await page.locator('.snip-pin').evaluate(el => ['::before', '::after'].map(pseudo => ({ width: parseFloat(getComputedStyle(el, pseudo).width), pointer: getComputedStyle(el, pseudo).pointerEvents })))) { assert.ok(Math.abs(dot.width - 4.8) < .02); assert.equal(dot.pointer, 'none'); }
  await page.getByAltText('置顶截图').click({ button: 'middle' });
  assert.ok(await page.evaluate(() => window.calls.some(c => c.command === 'plugin:window|set_size' && c.args.value.size.width === 1600 && c.args.value.size.height === 1200)), 'middle click restores image dimensions without toolbar padding');
  await page.keyboard.press('Control+c');
  await page.waitForFunction(() => window.calls?.some(c => c.command === 'screenshot_output'));
  assert.equal((await pixels((await output()).data)).width, 1600);
  await page.keyboard.press('Control+s');
  await page.waitForFunction(() => window.calls?.some(c => c.command === 'screenshot_output' && c.args.action === 'save'));
  await page.getByAltText('置顶截图').click({ button: 'right' });
  await page.getByRole('button', { name: '添加到画板', exact: true }).click();
  await page.waitForFunction(() => window.calls?.some(c => c.command === 'screenshot_output' && c.args.action === 'canvas' && c.args.deliveryId));
  await page.getByRole('button', { name: '添加到画板', exact: true }).waitFor({ state: 'detached' });
  await page.keyboard.press('Escape'); assert.ok(await page.evaluate(() => window.calls.some(c => c.command === 'plugin:window|close')));
  await page.goto(url + '?mode=settings'); const capture = page.getByRole('button', { name: '区域截图快捷键' });
  await capture.waitFor(); assert.equal(await capture.textContent(), 'F1');
  await capture.click(); await page.keyboard.press('Control+Shift+S'); await page.waitForFunction(() => window.settings.screenshot_shortcuts.capture === 'Control+Shift+KeyS');
  await page.evaluate(() => { window.conflict = true; }); await capture.click(); await page.keyboard.press('F6');
  await page.waitForFunction(async () => !!(await import('/src/store.ts')).useStore.getState().settingsSaveError);
  await page.getByRole('alert').filter({ hasText: '可能已被其他应用占用' }).waitFor();
  assert.equal(await capture.textContent(), 'Ctrl + Shift + S');
  await page.evaluate(() => { window.conflict = false; });
  await page.getByRole('button', { name: '停用', exact: true }).first().click(); await page.waitForFunction(() => window.settings.screenshot_shortcuts.capture === '');
  await page.getByRole('button', { name: '恢复默认', exact: true }).click(); await page.waitForFunction(() => window.settings.screenshot_shortcuts.capture === 'F1');
  await capture.click(); await page.keyboard.press('Escape'); assert.equal(await capture.textContent(), 'F1');
  await page.getByRole('dialog', { name: '设置', exact: true }).getByRole('button', { name: '关闭', exact: true }).click();
  await page.getByRole('button', { name: '截图工具' }).click();
  await page.getByRole('menuitem', { name: '立即截图', exact: true }).click();
  assert.ok(await page.evaluate(() => window.calls.some(c => c.command === 'screenshot_start')));
  await page.screenshot({ path: '.tmp/screenshot/settings.png' });
  assert.deepEqual(errors, []); console.log('Screenshot UI passed: pixel-exact loupe/colour, edge flipping, Retina/fractional/unequal scales, native cursor IPC, repeated pixel nudges, expand/shrink/bounds/minimum size, text focus, cached base/draft rendering, Retina export, 10 annotation tools, filled shapes, line strips, in-place text, Esc capture, undo/redo, cancellation/retry, warm-window reuse/reset, stale-load rejection, selection-following toolbar, text-height inside/outside flipping, narrow/tiny selection bounds, pin, shortcut persistence/conflict.');
} catch (error) {
  await mkdir('.tmp/screenshot', { recursive: true });
  await page.screenshot({ path: '.tmp/screenshot/failure.png' });
  console.error(await page.evaluate(() => ({ loupe: document.querySelector('.snip-loupe')?.textContent, error: document.querySelector('.snip-error')?.textContent, viewport: [innerWidth, innerHeight], recentCalls: window.calls.slice(-4) })));
  throw error;
} finally { await browser.close(); await server.close(); }
