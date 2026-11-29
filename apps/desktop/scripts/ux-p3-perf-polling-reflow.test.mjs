import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from '../../html-renderer/node_modules/playwright/index.mjs';

const cache = '.tmp/ux-p3-perf-polling-reflow/vite';
const components = [
  'ContextMenu', 'creation/ModelSelect', 'MaterialGraph', 'useImagePreviewHud', 'WorkflowGenerationHistory',
  'VideoCollectionDialog', 'DouyinReferencePicker', 'EnhancedReplication',
].map(name => `src/components/${name}${name === 'useImagePreviewHud' ? '.ts' : '.tsx'}`);
const server = await createServer({
  configFile: false, cacheDir: cache,
  resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) }, dedupe: ['react', 'react-dom'] },
  optimizeDeps: { entries: components, include: ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime', 'react/jsx-dev-runtime'] },
  server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
});
await server.listen();
let browser;
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 1060, height: 860 } });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/perf-test', route => route.fulfill({ contentType: 'text/html', body: `<!doctype html>
    <style>
      body { margin: 0; --bb-blue: #1875ac; --bb-muted: #646b73; }
      .app-context-menu, .model-select-menu, .workflow-generation-history-popover { position: fixed; }
      #scroller { height: 400px; overflow: auto; }
      #graph-box > .material-graph { height: 100%; }
    </style><div id="root"></div>` }));
  await page.goto(new URL('/perf-test', server.resolvedUrls.local[0]).href);
  await page.evaluate(async ({ cache, components }) => {
    const [{ default: React }, { default: { createRoot } }, { default: { flushSync } }, { ContextMenu }, { ModelSelect },
      { MaterialGraph }, { useImagePreviewHud }, { WorkflowGenerationHistory }, { VideoCollectionDialog },
      { DouyinReferencePicker }, { EnhancedReplication }] = await Promise.all([
      import(`/${cache}/deps/react.js`), import(`/${cache}/deps/react-dom_client.js`), import(`/${cache}/deps/react-dom.js`),
      ...components.map(path => import(`/${path}`)),
    ]);
    const h = React.createElement;
    const noop = () => {};
    const stats = window.stats = { anchor: 0, model: 0, modelCommits: 0, hud: 0, history: 0, graphStyles: 0, canvasSize: 0, keys: [] };
    const rect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function () {
      for (const [key, selector] of Object.entries({ anchor: '#menu-anchor', model: '.model-select-trigger', hud: '#preview-image', history: '.workflow-generation-history' })) {
        if (this.matches(selector)) stats[key]++;
      }
      return rect.call(this);
    };
    const computedStyle = window.getComputedStyle;
    window.getComputedStyle = (element, pseudo) => {
      if (element.matches('.material-graph-canvas')) stats.graphStyles++;
      return computedStyle(element, pseudo);
    };
    new MutationObserver(records => {
      stats.canvasSize += records.filter(record => record.target.matches('.material-graph-canvas')).length;
    }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['width', 'height'] });
    window.addEventListener('keydown', event => stats.keys.push(event.key));

    const assets = Array.from({ length: 400 }, (_, i) => ({ id: String(i), name: `测试素材 ${i}`, tag_ids: ['tag'] }));
    const filter = { kind: 'all' };
    const sections = [{ id: 'tag', name: '测试分类', count: assets.length }];
    const native = window.native = { calls: [], video: [], douyin: [], used: [], shareText: '抖音分享内容 '.repeat(780), enhanced: { id: 'enhanced', state: 'idle', slices: [] } };
    window.__TAURI_INTERNALS__ = { invoke: async (command, args) => {
      const action = args?.action ?? command;
      native.calls.push(action);
      if (action === 'catalog_graph_page') {
        if (native.failGraph) throw new Error('ERR_NETWORK');
        return { assets, after: null };
      }
      if (action === 'get_assets_by_ids') return [];
      if (command === 'video_collection') {
        if (action === 'list') return structuredClone(native.video);
        if (action === 'create') {
          native.video = [{ id: 'video', kind: 'direct', state: 'downloading', sourceUrl: args.data.text, message: '正在下载视频' }];
          return structuredClone(native.video[0]);
        }
      }
      if (action === 'douyin-list') {
        if (native.failDouyin) { native.failDouyin = false; throw new Error('ERR_NETWORK'); }
        return structuredClone(native.douyin);
      }
      if (action === 'douyin-create') {
        native.douyin = [{ id: 'douyin', state: 'downloading', message: '正在获取抖音视频', shareText: native.shareText }];
        return structuredClone(native.douyin[0]);
      }
      if (action === 'capabilities') return { services: ['video-analysis', 'text-rewrite', 'speech-transcription'].map(operation => ({ operation, available: true, credits: 1 })) };
      if (action === 'enhanced-get') return structuredClone(native.enhanced);
      if (action === 'enhanced-analyze') {
        Object.assign(native.enhanced, { state: 'running', message: '正在分析原片' });
        return structuredClone(native.enhanced);
      }
      throw new Error(`Unexpected request: ${command}/${action}`);
    } };

    function AnchorFixture() {
      const [anchor, setAnchor] = React.useState(null);
      return h('div', { id: 'scroller' }, h('div', { style: { height: 1000, padding: '180px 120px' } },
        h('button', { id: 'menu-anchor', ref: setAnchor }, '锚点'),
        anchor && h(ContextMenu, { anchor, label: '锚定菜单', onClose: noop }, h('button', { role: 'menuitem' }, '选项'))));
    }
    function HudFixture() {
      const [text, setText] = React.useState('');
      const surface = React.useRef(null), image = React.useRef(null), layout = React.useRef(null), hud = React.useRef(null);
      useImagePreviewHud(surface, image, layout, hud);
      const box = { position: 'absolute', width: 200, height: 80, left: 300, top: 240 };
      const row = () => h('div', { style: { position: 'absolute', display: 'flex' } }, h('span', null, '图'), h('button', null, '操作'));
      return h('div', { ref: surface, style: { position: 'relative', height: 680 } },
        h('div', { ref: layout, style: { position: 'absolute', inset: 0 } },
          h('div', { ref: image, id: 'preview-image', style: box }),
          h('div', { className: 'creation-image-preview-conversation', style: { ...box, left: 120, top: 175, height: 100, width: 610 } },
            h('input', { 'aria-label': '续轮输入', value: text, onChange: event => setText(event.target.value) }))),
        h('div', { ref: hud, id: 'preview-hud', style: { position: 'absolute', inset: 0, pointerEvents: 'none' } }, row(), row()));
    }
    const options = Array.from({ length: 40 }, (_, i) => ({ key: String(i), label: `模型 ${i}`, source: 'personal' }));
    const fixtures = {
      anchor: () => h(AnchorFixture),
      model: () => h(React.Profiler, { id: 'model', onRender: () => stats.modelCommits++ },
        h(ModelSelect, { value: '0', label: '模型 0', options, onChange: noop })),
      hud: () => h(HudFixture),
      history: () => h('div', { className: 'canvas-plane', style: { padding: '100px 340px' } },
        h(WorkflowGenerationHistory, { node: { id: 'card', kind: 'generation' }, graphNodes: [], onOpen: noop })),
      graph: revision => h('div', { id: 'graph-box', style: { height: 760 } },
        h(MaterialGraph, { sections, total: assets.length, active: null, filter, revision, focusRequest: 0, onNavigate: noop, onPreview: noop, onDetail: noop })),
      video: () => h(VideoCollectionDialog, { projectId: 'test', onClose: noop, onCollected: noop }),
      douyin: () => h(DouyinReferencePicker, { projectId: 'test', ensureProject: async () => {}, onUse: reference => native.used.push(reference.id) }),
      enhanced: () => h(EnhancedReplication, { projectId: 'test', caseId: 'case', initialId: 'enhanced', beforePrepare: noop, onPrepared: noop }),
    };
    const root = createRoot(document.querySelector('#root'));
    window.show = (name, revision = 0) => flushSync(() => root.render(fixtures[name](revision)));
  }, { cache, components });

  const show = (name, revision) => page.evaluate(([name, revision]) => window.show(name, revision), [name, revision]);
  const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const stat = key => page.evaluate(key => window.stats[key], key);
  await show('anchor');
  const menu = page.getByRole('menu', { name: '锚定菜单' });
  await menu.getByRole('menuitem').waitFor();
  await settle();
  const idleReadCount = await stat('anchor');
  await page.waitForTimeout(150);
  assert.equal(await stat('anchor'), idleReadCount, 'open anchored menu is idle');
  await page.locator('#scroller').evaluate(element => { element.scrollTop = 50; });
  await page.waitForFunction(() => {
    const anchor = document.querySelector('#menu-anchor');
    return Number.parseFloat(document.querySelector('[role="menu"]').style.top) === anchor.getBoundingClientRect().bottom + 4;
  });
  await settle();
  const beforeResize = await stat('anchor');
  await page.evaluate(() => { for (let i = 0; i < 20; i++) window.dispatchEvent(new Event('resize')); });
  await settle();
  assert.equal(await stat('anchor'), beforeResize + 1, 'resize events share one placement frame');
  await page.setViewportSize({ width: 1060, height: 160 });
  await page.waitForFunction(() => {
    const anchor = document.querySelector('#menu-anchor').getBoundingClientRect();
    const menu = document.querySelector('[role="menu"]').getBoundingClientRect();
    return menu.bottom === anchor.top - 4;
  });
  await page.setViewportSize({ width: 1060, height: 860 });

  await show('model');
  await page.locator('.model-select-trigger').click();
  const modelMenu = page.getByRole('dialog', { name: '图像模型' });
  await modelMenu.waitFor();
  await settle();
  const beforeScroll = [await stat('model'), await stat('modelCommits')];
  await modelMenu.evaluate(element => {
    const viewport = element.querySelector('.collection-scroll-viewport');
    for (let i = 0; i < 20; i++) viewport.dispatchEvent(new Event('scroll'));
  });
  await settle();
  assert.deepEqual([await stat('model'), await stat('modelCommits')], beforeScroll, 'scrolling the model list performs no placement or commit');
  await page.evaluate(() => window.dispatchEvent(new Event('resize')));
  await settle();
  const beforeRepeatedResize = [await stat('model'), await stat('modelCommits')];
  await page.evaluate(() => window.dispatchEvent(new Event('resize')));
  await settle();
  assert.deepEqual([await stat('model'), await stat('modelCommits')], [beforeRepeatedResize[0] + 1, beforeRepeatedResize[1]], 'unchanged model menu geometry does not keep committing');

  await show('hud');
  await page.waitForTimeout(360);
  const input = page.getByRole('textbox', { name: '续轮输入' });
  const beforeTyping = await stat('hud');
  await input.pressSequentially('abc');
  await settle();
  assert.equal(await stat('hud'), beforeTyping, 'typing does not measure the image');
  const hud = page.locator('#preview-hud > :first-child');
  await page.locator('#preview-image').evaluate(element => { element.style.transform = 'translate(36px, 20px) scale(1.2)'; });
  await settle();
  assert.equal(await hud.evaluate(element => element.style.left), '316px', 'HUD follows image pan and zoom');
  const attachedTop = await hud.evaluate(element => element.style.top);
  await page.locator('.creation-image-preview-conversation').evaluate(element => element.classList.add('is-ready'));
  await settle();
  assert.notEqual(await hud.evaluate(element => element.style.top), attachedTop, 'HUD avoids an opened panel');
  await page.locator('.creation-image-preview-conversation').evaluate(element => element.classList.add('is-leaving'));
  await settle();
  assert.equal(await hud.evaluate(element => element.style.top), attachedTop, 'HUD returns when the panel closes');

  await show('history');
  await page.getByRole('button', { name: '生成历史' }).click();
  const history = page.getByRole('dialog', { name: '生成历史' });
  await history.waitFor();
  await settle();
  const historyReads = await stat('history');
  await page.waitForTimeout(250);
  assert.equal(await stat('history'), historyReads, 'workflow history is idle');
  await history.evaluate(element => element.dispatchEvent(new Event('scroll')));
  await settle();
  assert.equal(await stat('history'), historyReads, 'history ignores its internal scroll');
  const beforePan = await history.evaluate(element => Number.parseFloat(element.style.top));
  await page.locator('.canvas-plane').evaluate(element => { element.style.transform = 'translateY(35px)'; });
  await settle();
  assert.equal(await history.evaluate(element => Number.parseFloat(element.style.top)), beforePan + 35);
  await page.keyboard.press('Delete');
  assert.equal((await stat('keys')).includes('Delete'), false, 'history isolates Delete from the board');
  await page.keyboard.press('Escape');
  await history.waitFor({ state: 'detached' });

  await show('graph');
  await page.waitForFunction(() => document.querySelectorAll('[data-graph-node]').length === 401);
  await settle();
  const dimensions = await stat('canvasSize'), styleReads = await stat('graphStyles');
  const camera = page.locator('[data-graph-camera]');
  const beforeDrag = await camera.getAttribute('transform');
  await page.mouse.move(20, 420);
  await page.mouse.down();
  await page.mouse.move(90, 460, { steps: 10 });
  await page.mouse.up();
  await settle();
  assert.notEqual(await camera.getAttribute('transform'), beforeDrag, 'dragging pans the graph');
  assert.equal(await stat('canvasSize'), dimensions, 'panning never resets the canvas backing dimensions');
  assert.equal(await stat('graphStyles'), styleReads, 'panning reuses the theme colors');
  const stop = page.locator('[data-graph-node][tabindex="0"]');
  assert.equal(await stop.count(), 1);
  const firstNode = await stop.getAttribute('data-graph-node');
  await page.keyboard.press('Tab');
  assert.equal(await page.locator(':focus').getAttribute('data-graph-node'), firstNode, 'Tab enters the graph at its active node');
  await page.keyboard.press('ArrowLeft');
  assert.notEqual(await stop.getAttribute('data-graph-node'), firstNode, 'arrow keys move the roving tab stop');
  assert.equal(await page.locator(':focus').getAttribute('data-graph-node'), await stop.getAttribute('data-graph-node'));
  await page.keyboard.press('Tab');
  assert.equal(await page.locator(':focus').getAttribute('aria-label'), '缩小图谱', 'a single Tab leaves the graph for its toolbar');
  const graphCanvas = page.locator('.material-graph-canvas');
  const width = await graphCanvas.evaluate(element => element.width);
  await page.evaluate(() => {
    Object.defineProperty(window, 'devicePixelRatio', { value: 2, configurable: true });
    window.dispatchEvent(new Event('resize'));
  });
  await settle();
  assert.equal(await graphCanvas.evaluate(element => element.width), width * 2, 'a DPR change resizes the backing canvas');
  const themeReads = await stat('graphStyles');
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  await settle();
  assert.equal(await stat('graphStyles'), themeReads + 1, 'a theme change refreshes cached colors');
  await page.evaluate(() => { window.native.failGraph = true; });
  await show('graph', 1);
  const status = page.locator('.material-graph-status[role="alert"]');
  await status.getByRole('button', { name: '重试' }).waitFor();
  assert.match(await status.innerText(), /请检查网络/, 'the error explanation is visible next to retry');

  const start = new Date();
  await page.clock.install({ time: start });
  await page.clock.pauseAt(new Date(start.getTime() + 1000));
  const advance = ms => page.clock.runFor(ms);
  const calls = action => page.evaluate(action => window.native.calls.filter(call => call === action).length, action);
  await show('video');
  await advance(3100);
  assert.equal(await calls('list'), 1, 'opening video collection reads idle history once');
  const link = page.getByRole('textbox', { name: '视频链接' });
  await link.fill('https://example.test/video.mp4');
  await page.getByRole('button', { name: '获取视频', exact: true }).click();
  await advance(1100);
  assert.equal(await link.inputValue(), '', 'successful creation clears the submitted link');
  assert.ok(await calls('list') > 1, 'video collection polls while downloading');
  await page.evaluate(() => { window.native.video[0].state = 'ready'; });
  await advance(1100);
  await page.getByRole('button', { name: '保存到素材库' }).waitFor();
  const finishedVideo = await calls('list');
  await advance(3100);
  assert.equal(await calls('list'), finishedVideo, 'video collection stops polling on completion');

  await show('douyin');
  await advance(4600);
  assert.equal(await calls('douyin-list'), 1, 'opening the Douyin picker reads idle history once');
  await page.getByRole('textbox', { name: '抖音分享内容' }).fill('https://v.douyin.com/test/');
  await page.getByRole('button', { name: '获取抖音视频' }).click();
  await page.evaluate(() => { window.native.failDouyin = true; });
  await advance(1600);
  assert.match(await page.getByRole('alert').innerText(), /请检查网络/);
  await page.evaluate(() => {
    Object.assign(window.native.douyin[0], { state: 'ready', reference: { id: 'ref', name: '测试视频' } });
  });
  await advance(1600);
  assert.equal(await page.getByRole('alert').count(), 0, 'a successful poll clears the previous error');
  await page.getByRole('button', { name: '使用 测试视频' }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.native.used), ['ref']);
  const share = page.locator('.vr-douyin-record p[title]');
  assert.equal(await share.evaluate(element => element.title === window.native.shareText && element.scrollHeight > element.clientHeight), true, 'the full share text is available in a tooltip and the row is clamped');
  const finishedDouyin = await calls('douyin-list');
  await advance(4600);
  assert.equal(await calls('douyin-list'), finishedDouyin, 'the Douyin picker stops polling on completion');

  await show('enhanced');
  await advance(7600);
  assert.equal(await calls('enhanced-get'), 1, 'enhanced replication loads the idle record once');
  await page.getByRole('button', { name: '逐段分析并识别语音' }).click();
  await advance(2600);
  assert.ok(await calls('enhanced-get') > 1, 'enhanced replication polls while processing');
  await page.evaluate(() => { window.native.enhanced.state = 'interrupted'; });
  await advance(2600);
  await page.getByRole('button', { name: '恢复原任务' }).waitFor();
  const finishedEnhanced = await calls('enhanced-get');
  await advance(7600);
  assert.equal(await calls('enhanced-get'), finishedEnhanced, 'enhanced replication stops polling on interruption');
  assert.deepEqual(errors, []);
  console.log('PASS anchored menus, preview HUD, workflow history, graph painting and keyboard navigation, active-only media polling');
} finally {
  await browser?.close();
  await server.close();
}
