import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { chromium } from '../../html-renderer/node_modules/playwright/index.mjs';

const server = await createServer({
  cacheDir: '.tmp/video-transcript-batch/vite',
  server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false, watch: null },
});
await server.listen();
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 1300, height: 900 }, reducedMotion: 'reduce' });
await page.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort());
const base = server.resolvedUrls.local[0];
const dialog = () => page.getByRole('dialog', { name: '批量转录视频', exact: true });
const actions = [
  { name: '批量转录视频', label: '批量转录', quote: 'video_transcript_quote', start: '开始转录' },
  { name: '批量画面分析', label: '批量分析', quote: 'video_analysis_quote', start: '开始分析' },
];
const selectionBar = () => page.getByRole('group', { name: '分类素材所选操作', exact: true });

async function installMock({ available = false, loggedIn = true } = {}) {
  await page.evaluate(({ available, loggedIn }) => {
    window.store.setState({ cloudAuth: { logged_in: loggedIn, user_id: loggedIn ? 'test-owner' : null, cloud_available: true } });
    window.transcriptCalls = [];
    window.visualCalls = [];
    window.videoMediaReads = [];
    window.notices = [];
    window.addEventListener('bowerbird://notify', event => window.notices.push(event.detail));
    window.transcriptCapabilities = { available, credits: available ? 5 : null, maxDurationMs: 7200000 };
    window.visualCapabilities = { available: true };
    const prior = window.__TAURI_INTERNALS__.invoke;
    const record = (status, extra) => ({ status, text: '', utterances: [], ...extra });
    const menuAsset = scope => ({
      id: `menu-video-${scope}`, name: `转录视频 ${scope}`, ext: 'mp4', source: 'imported',
      width: 320, height: 180, store_path: `/menu-video-${scope}.mp4`, generation_session_id: scope === 'p' ? 'video-session' : null,
    });
    const libraryAssets = scope => [menuAsset(scope), menuAsset(`${scope}-second`), menuAsset(`${scope}-unselected`),
      { ...menuAsset(`${scope}-image`), name: '测试图片', ext: 'png', store_path: '/test.png' }];
    window.__TAURI_INTERNALS__.invoke = async (command, args = {}) => {
      if (['all', 'videos'].includes(args.filter?.media)) {
        const scope = args.filter.projectId || 'global';
        const assets = libraryAssets(scope).filter(asset => args.filter.media === 'all' || asset.ext === 'mp4');
        if (command === 'catalog_overview') return { ...await prior(command, args), total: assets.length };
        if (command === 'catalog_page') return assets.slice(args.offset, args.offset + args.limit);
      }
      if (command === 'get_assets_by_ids' && args.assetIds.every(id => id.startsWith('menu-video-'))) {
        return [...libraryAssets('global'), ...libraryAssets('p')].filter(asset => args.assetIds.includes(asset.id));
      }
      if (['list_analyses_by_asset', 'list_asset_tags', 'list_asset_collections'].includes(command)) return [];
      if (command === 'external_files_media' && args.path.endsWith('.mp4')) {
        window.videoMediaReads.push(args.path);
        return args.path;
      }
      if (command === 'generation_history' && args.assetId === 'menu-video-p') return {
        session_id: 'video-session', media: 'video', references: [],
        turns: [{ turn_key: 'generated', media: 'video', provider: 'jimeng', prompt: '会话测试', images: ['/menu-video-p.mp4'] }],
      };
      if (command === 'generation_history' && ['menu-video-global', 'video-0'].includes(args.assetId)) return { turns: [], references: [] };
      if (command === 'catalog_graph_page') {
        window.transcriptCalls.push({ command, args });
        if (window.visualScopeGate) await window.visualScopeGate;
        const prefix = args.filter.projectId || 'global';
        return { assets: [`${prefix}-saved`, `${prefix}-unavailable`, `${prefix}-noaudio`, `${prefix}-pending`, `${prefix}-long`, `${prefix}-silent`, `${prefix}-held`, `${prefix}-remaining`].map(id => ({ id })), after: null };
      }
      if (command === 'video_transcript_capabilities') {
        window.transcriptCalls.push({ command, args });
        return window.transcriptCapabilities;
      }
      if (command === 'video_analysis_capabilities') {
        window.visualCalls.push({ command, args });
        return window.visualCapabilities;
      }
      if (command === 'video_analysis_progress') {
        if (!window.visualRunGate || args.assetId !== 'p-long') return null;
        if (++window.visualProgressReads === 1) return { status: 'running', segmentCount: 2, completedSegments: 1 };
        await window.visualRunGate;
        return { status: 'completed', segmentCount: 2, completedSegments: 2 };
      }
      if (command === 'video_text_tags_status') return { available: false, hasTranscript: true, hasDescription: false, credits: null };
      if (command === 'video_analysis_quote') {
        window.visualCalls.push({ command, args });
        const gate = window.visualQuoteGates?.[args.assetId];
        if (gate) await gate;
        if (args.assetId.endsWith('unavailable')) throw new Error('无法确认视频时长 [requestId=test;elapsedMs=12]');
        const durationSeconds = args.assetId.endsWith('long') ? 7205 : 2;
        return { sourceHash: `visual-${args.assetId}`, durationSeconds, durationMs: durationSeconds * 1000,
          credits: 3, pricingVersion: 2, segmentCount: durationSeconds > 7200 ? 2 : 1,
          chargeRequired: !args.assetId.endsWith('saved'), cloudPending: args.assetId.endsWith('pending') };
      }
      if (command === 'video_analysis_start') {
        window.visualCalls.push({ command, args });
        if (window.visualRunGate) return args.assetId === 'p-long'
          ? { status: 'running', segmentCount: 2, completedSegments: 0 }
          : { status: 'completed', segmentCount: 1, completedSegments: 1 };
        return { status: 'interrupted', segmentCount: 2, completedSegments: 1, cloudPending: true };
      }
      if (command === 'video_transcript_get') {
        window.transcriptCalls.push({ command, args });
        if (args.assetId === 'menu-video-p') return record('interrupted', { quoteRequired: true });
        if (args.assetId === 'video-0' && window.savedFolderTranscript) return record('completed', { text: '文件夹视频现有文稿' });
        return args.assetId.endsWith('saved') ? record('completed') : null;
      }
      if (command === 'video_transcript_quote') {
        window.transcriptCalls.push({ command, args });
        if (args.assetId.endsWith('unavailable')) throw new Error('无法确认视频时长，请检查原件');
        const noAudio = args.assetId.endsWith('noaudio');
        const isLong = args.assetId.endsWith('long');
        const cloudPending = args.assetId.endsWith('pending');
        return { sourceHash: `hash-${args.assetId}`, durationSeconds: isLong ? 250 : 2,
          chargeRequired: !noAudio && !cloudPending, noAudio, cloudPending };
      }
      if (command === 'video_transcript_start') {
        window.transcriptCalls.push({ command, args });
        if (window.transcriptStartGate) await window.transcriptStartGate;
        if (args.assetId === window.transcriptPriceChangedOn) return record('interrupted', { cloudPending: false, priceChanged: true });
        if (args.assetId.endsWith('silent')) return record('no_speech');
        if (args.assetId.endsWith('held')) return record('interrupted', { cloudPending: true });
        return record('completed');
      }
      return prior(command, args);
    };
    window.mode.getState().setMedia('images');
  }, { available, loggedIn });
}

async function selectMedia(name) {
  const media = page.getByRole('group', { name: '素材类型', exact: true }).getByRole('button', { name, exact: true });
  if (await media.getAttribute('aria-pressed') !== 'true') await media.click();
}

async function checkToolbarLabels() {
  for (const { name, label } of actions) {
    const button = page.getByRole('button', { name, exact: true });
    await button.getByText(label, { exact: true }).waitFor();
    assert.equal(await button.getAttribute('title'), name);
  }
}

async function openBatch(name = '批量转录视频') {
  const entry = page.getByRole('button', { name, exact: true });
  if (!await entry.isVisible()) {
    const more = page.getByRole('button', { name: '更多素材库控件', exact: true });
    if (await more.isVisible()) await more.click();
  }
  await entry.click();
  const modal = page.getByRole('dialog', { name, exact: true });
  await modal.waitFor();
  return modal;
}

async function checkSelectedBatches(cards, expectedIds) {
  await page.getByRole('button', { name: '多选', exact: true }).click();
  for (const card of cards) await card.click();
  await selectionBar().getByText(`${cards.length} 项`, { exact: true }).waitFor();
  for (const { name, label, quote, start } of actions) {
    const visualStart = await page.evaluate(() => window.visualCalls.length);
    for (const fromMenu of [false, true]) {
      const before = await page.evaluate(() => [window.transcriptCalls.length, window.visualCalls.length, window.requests?.length ?? 0]);
      if (fromMenu) {
        // Open the mixed selection menu from its image, so the hit alone cannot determine visibility.
        await cards.at(-1).click({ button: 'right' });
        await page.getByRole('menuitem', { name, exact: true }).click();
      } else {
        await selectionBar().getByRole('button', { name, exact: true }).getByText(label, { exact: true }).click();
      }
      const modal = page.getByRole('dialog', { name, exact: true });
      await modal.getByText(`已选视频（${expectedIds.length} 个）`, { exact: true }).waitFor();
      await modal.getByRole('button', { name: start, exact: true }).and(page.locator(':enabled')).waitFor();
      assert.equal(await modal.getByRole('checkbox', { name: '包含子文件夹' }).count(), 0);
      assert.equal(await page.locator('[role="dialog"][aria-modal="true"]').count(), 1);
      const result = await page.evaluate(([transcripts, visuals, folders, command, visualStart]) => {
        const calls = [...window.transcriptCalls.slice(transcripts), ...window.visualCalls.slice(visuals), ...window.requests?.slice(folders) ?? []];
        const quoteCalls = command === 'video_analysis_quote' ? window.visualCalls.slice(visualStart) : calls;
        return { quotes: quoteCalls.filter(call => call.command === command).map(call => call.args.assetId).sort(),
          scans: calls.filter(call => ['catalog_graph_page', 'connection_entry_ids'].includes(call.command)) };
      }, [...before, quote, visualStart]);
      assert.deepEqual(result, { quotes: expectedIds.toSorted(), scans: [] });
      await modal.getByRole('button', { name: '关闭', exact: true }).click();
    }
  }
}

const preview = () => page.getByRole('dialog', { name: '视频与生成记录预览', exact: true });
const workspace = () => page.getByRole('dialog', { name: '视频分析工作区', exact: true });
const transcript = () => workspace().getByRole('region', { name: '转录文稿', exact: true });

async function checkTranscriptMenu(card, assetId, label) {
  const before = await page.evaluate(() => window.transcriptCalls.length);
  await card.click({ button: 'right' });
  assert.equal(await page.getByRole('menuitem', { name: '打开视频详情', exact: true }).count(), 0);
  await page.getByRole('menuitem', { name: '转录文稿', exact: true }).click();
  await transcript().getByText(label, { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(start => window.transcriptCalls.slice(start)
    .filter(call => call.command === 'video_transcript_get')
    .map(call => call.args.assetId), before), [assetId]);
  assert.equal(await page.evaluate(start => window.transcriptCalls.slice(start)
    .some(call => ['video_transcript_quote', 'video_transcript_start'].includes(call.command)), before), false);
  await page.keyboard.press('Escape');
  await workspace().waitFor({ state: 'hidden' });
}

async function openSharedPreview(action, path) {
  const before = await page.evaluate(() => window.videoMediaReads.length);
  await action();
  await preview().getByRole('region', { name: '视频详情', exact: true }).waitFor();
  await preview().getByRole('region', { name: '视频播放器', exact: true }).waitFor();
  assert.equal(await preview().count(), 1);
  assert.equal(await page.evaluate(() => window.store.getState().detailAssetId), null);
  assert.deepEqual(await page.evaluate(start => window.videoMediaReads.slice(start), before), [path]);
}

try {
  await page.goto(`${base}scripts/fixtures/catalog-paging/preview.html?navigation&home`);
  await page.waitForFunction(() => window.store && window.__TAURI_INTERNALS__?.invoke);
  const navigation = page.getByRole('complementary', { name: '素材库导航', exact: true });
  await navigation.getByRole('button', { name: '全部素材', exact: true }).click();
  await installMock({ loggedIn: false });
  await selectMedia('全部类型');
  await checkToolbarLabels();
  for (const { name, start } of actions) {
    const modal = await openBatch(name);
    await modal.getByText('请先登录 Bowerbird 账号。', { exact: true }).waitFor();
    assert.equal(await modal.getByRole('button', { name: start, exact: true }).isEnabled(), false);
    await page.keyboard.press('Escape');
    await modal.waitFor({ state: 'hidden' });
  }
  assert.deepEqual(await page.evaluate(() => [window.transcriptCalls, window.visualCalls]), [[], []]);
  await selectMedia('视频');
  await checkToolbarLabels();
  await page.evaluate(() => {
    window.store.setState({ cloudAuth: { logged_in: true, user_id: 'test-owner', cloud_available: true } });
    window.visualCapabilities = { available: false };
  });
  const closedVisual = await openBatch('批量画面分析');
  await closedVisual.getByText('画面分析服务暂未开放。', { exact: true }).waitFor();
  assert.equal(await closedVisual.getByRole('button', { name: '开始分析', exact: true }).isEnabled(), false);
  await closedVisual.getByRole('button', { name: '关闭', exact: true }).click();
  await openBatch();
  await dialog().getByText('视频转录服务暂不可用。', { exact: true }).waitFor();
  await dialog().getByRole('button', { name: '刷新服务状态', exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.transcriptCalls.map(call => call.command)), ['video_transcript_capabilities']);
  assert.deepEqual(await page.evaluate(() => window.visualCalls.map(call => call.command)), ['video_analysis_capabilities']);
  await dialog().getByRole('button', { name: '关闭', exact: true }).click();
  await page.evaluate(() => { window.visualCapabilities = { available: true }; });
  const globalVideo = page.locator('[data-asset-id="menu-video-global"]');
  await globalVideo.click();
  await preview().waitFor();
  assert.equal(await workspace().count(), 0);
  await preview().getByRole('button', { name: '打开转录文稿', exact: true }).click();
  await transcript().getByText('视频转录服务暂不可用。', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await workspace().waitFor({ state: 'hidden' });
  await preview().waitFor();
  await page.keyboard.press('Escape');
  await preview().waitFor({ state: 'hidden' });
  await checkTranscriptMenu(globalVideo, 'menu-video-global', '视频转录服务暂不可用。');
  await page.evaluate(() => { window.transcriptCapabilities = { available: false, credits: null, reason: 'pilot_exhausted', maxDurationMs: 7200000 }; });
  await openSharedPreview(() => globalVideo.dblclick(), '/menu-video-global.mp4');
  const detail = preview().getByRole('region', { name: '视频详情', exact: true });
  const analysisEntry = detail.getByRole('region', { name: '视频分析', exact: true });
  await analysisEntry.getByRole('button', { name: '分析', exact: true }).click();
  await workspace().getByRole('button', { name: '打开逐镜复刻', exact: true }).waitFor();
  assert.equal(await workspace().getByRole('searchbox', { name: '搜索文稿', exact: true }).count(), 0);
  await page.keyboard.press('Escape');
  await workspace().waitFor({ state: 'hidden' });
  await analysisEntry.getByRole('button', { name: '转录文稿', exact: true }).click();
  await transcript().getByText('本次试转录名额已使用。', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await workspace().waitFor({ state: 'hidden' });
  assert.equal(await detail.getByText('反推', { exact: true }).count(), 0);
  assert.equal(await page.evaluate(() => window.transcriptCalls.some(call =>
    ['video_transcript_quote', 'video_transcript_start'].includes(call.command))), false);
  await page.keyboard.press('Escape');
  await preview().waitFor({ state: 'hidden' });
  await page.evaluate(() => {
    window.transcriptCapabilities = { available: true, credits: 5, maxDurationMs: 7200000 };
  });
  await selectMedia('图片');
  for (const { name } of actions) assert.equal(await page.getByRole('button', { name, exact: true }).count(), 0);
  await selectMedia('全部类型');
  const globalImage = page.locator('[data-asset-id="menu-video-global-image"]');
  await page.getByRole('button', { name: '多选', exact: true }).click();
  await globalImage.click();
  await selectionBar().getByRole('button', { name: '批量转录视频', exact: true }).click();
  await page.waitForFunction(() => window.notices.some(notice => notice.tone === 'info' && notice.message === '所选素材中没有视频。'));
  assert.equal(await dialog().count(), 0);
  await selectionBar().getByRole('button', { name: '取消选择', exact: true }).click();
  await checkSelectedBatches([globalVideo, page.locator('[data-asset-id="menu-video-global-second"]'), globalImage],
    ['menu-video-global', 'menu-video-global-second']);
  await selectionBar().getByRole('button', { name: '取消选择', exact: true }).click();
  await selectMedia('视频');
  await page.evaluate(() => { window.transcriptCapabilities = { available: false, credits: null, maxDurationMs: 7200000 }; });
  await openBatch();
  await dialog().getByText('视频转录服务暂不可用。', { exact: true }).waitFor();
  assert.equal(await dialog().getByRole('button', { name: '开始转录', exact: true }).isEnabled(), false);
  await page.evaluate(() => { window.transcriptCapabilities = { available: true, credits: 5, maxDurationMs: 7200000 }; });
  await dialog().getByRole('button', { name: '刷新服务状态', exact: true }).click();
  await dialog().getByText('单条 5 Bcoin，本次 4 条音轨，合计 20 Bcoin。', { exact: true }).waitFor();
  await dialog().getByText('本次可处理 4 个视频，跳过 4 个。', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.transcriptCalls.some(call => call.command === 'video_transcript_start')), false);
  await dialog().getByRole('button', { name: '开始转录', exact: true }).click();
  await dialog().getByText(/完成 2.*未完成 1.*未提交 1/).waitFor();
  await dialog().getByText('已完成的视频中，1 个未识别到语音。', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.transcriptCalls.filter(call => call.command === 'video_transcript_start').map(call => call.args)), [
    { assetId: 'global-long', expectedUserId: 'test-owner', expectedCredits: 5, quote: { sourceHash: 'hash-global-long' } },
    { assetId: 'global-silent', expectedUserId: 'test-owner', expectedCredits: 5, quote: { sourceHash: 'hash-global-silent' } },
    { assetId: 'global-held', expectedUserId: 'test-owner', expectedCredits: 5, quote: { sourceHash: 'hash-global-held' } },
  ]);
  await page.evaluate(() => { window.transcriptPriceChangedOn = 'global-long'; window.transcriptCalls = []; });
  await dialog().getByRole('button', { name: '选择新的范围', exact: true }).click();
  await dialog().getByText(/20 Bcoin/).first().waitFor();
  await dialog().getByRole('button', { name: '开始转录', exact: true }).click();
  await dialog().getByText('需要重新核对音轨和费用，剩余视频未提交。', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.transcriptCalls.filter(call => call.command === 'video_transcript_start').map(call => call.args.assetId)), ['global-long']);
  await dialog().getByRole('button', { name: '关闭', exact: true }).click();
  const visualCallsBefore = await page.evaluate(() => {
    window.visualScopeGate = new Promise(resolve => { window.releaseVisualScope = resolve; });
    window.visualQuoteGates = {
      'global-saved': new Promise(resolve => { window.releaseFirstVisualQuote = resolve; }),
      'global-unavailable': new Promise(resolve => { window.releaseSecondVisualQuote = resolve; }),
    };
    return window.visualCalls.length;
  });
  const visual = await openBatch('批量画面分析');
  await visual.getByText('正在读取视频列表…', { exact: true }).waitFor();
  await page.evaluate(() => { window.releaseVisualScope(); delete window.visualScopeGate; });
  await visual.getByText('正在核对时长和费用（0 / 8）…', { exact: true }).waitFor();
  await visual.getByText('核对期间可关闭此窗口，再次打开查看进度。', { exact: true }).waitFor();
  const quoteProgress = visual.getByRole('progressbar', { name: '核对时长和费用进度', exact: true });
  assert.equal(await quoteProgress.getAttribute('max'), '8');
  assert.equal(await quoteProgress.getAttribute('value'), '0');
  assert.equal(await visual.getByRole('button', { name: '开始分析', exact: true }).isEnabled(), false);
  await visual.getByRole('button', { name: '后台核对', exact: true }).click();
  await visual.waitFor({ state: 'hidden' });
  const visualToolbar = page.getByRole('button', { name: '批量画面分析', exact: true });
  const visualBadge = visualToolbar.locator('.library-video-batch-progress');
  await visualBadge.getByText('0/8', { exact: true }).waitFor();
  await page.evaluate(() => window.releaseFirstVisualQuote());
  await visualBadge.getByText('1/8', { exact: true }).waitFor();
  await openBatch('批量画面分析');
  await visual.getByText('正在核对时长和费用（1 / 8）…', { exact: true }).waitFor();
  assert.equal(await quoteProgress.getAttribute('value'), '1');
  await visual.getByRole('button', { name: '关闭', exact: true }).click();
  await page.evaluate(() => window.releaseSecondVisualQuote());
  await visualBadge.waitFor({ state: 'hidden' });
  await openBatch('批量画面分析');
  await visual.getByText(/总时长 02:00:13 · 共 6 段/).waitFor();
  await visual.getByText(/预估上限 15 Bcoin/).waitFor();
  await visual.getByText(/已有当前版本的画面描述/).waitFor();
  await visual.getByText('无法确认视频时长（1 个视频）', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(start => window.visualCalls.slice(start), visualCallsBefore), [
    { command: 'video_analysis_capabilities', args: {} },
    ...['saved', 'unavailable', 'noaudio', 'pending', 'long', 'silent', 'held', 'remaining'].map(suffix => (
      { command: 'video_analysis_quote', args: { assetId: `global-${suffix}`, reuseCachedCapabilities: true } }
    )),
  ]);
  await visual.getByRole('button', { name: '开始分析', exact: true }).click();
  await visual.getByText(/剩余视频未提交/).waitFor();
  assert.equal(await page.evaluate(() => window.visualCalls.filter(call => call.command === 'video_analysis_start').length), 1);
  await page.waitForFunction(() => window.notices.some(notice => notice.tone === 'error' && notice.message.includes('批量画面分析已中止')));
  await visual.getByRole('button', { name: '关闭', exact: true }).click();
  const projects = navigation.getByRole('button', { name: '项目', exact: true });
  if (await projects.getAttribute('aria-expanded') !== 'true') await projects.click();
  await navigation.getByRole('button', { name: '项目A', exact: true }).click();
  const projectVisual = await openBatch('批量画面分析');
  await projectVisual.getByRole('button', { name: '选择新的范围', exact: true }).click();
  await projectVisual.getByText('项目内视频 · 项目A', { exact: true }).waitFor();
  await page.waitForFunction(() => window.visualCalls.some(call => call.command === 'video_analysis_quote' && call.args.assetId.startsWith('p-')));
  await page.evaluate(() => {
    window.visualProgressReads = 0;
    window.visualRunGate = new Promise(resolve => { window.releaseVisualRun = resolve; });
  });
  await projectVisual.getByRole('button', { name: '开始分析', exact: true }).click();
  await projectVisual.getByText('关闭此窗口后，分析将在后台继续进行。', { exact: true }).waitFor();
  await projectVisual.getByText('当前视频分段进度（0 / 2）', { exact: true }).waitFor();
  await projectVisual.getByText('当前视频分段进度（1 / 2）', { exact: true }).waitFor();
  await projectVisual.getByRole('button', { name: '后台运行', exact: true }).click();
  await projectVisual.waitFor({ state: 'hidden' });
  await visualBadge.getByText('1/5', { exact: true }).waitFor();
  assert.match(await visualToolbar.getAttribute('class'), /\bis-running\b/);
  await page.evaluate(() => window.releaseVisualRun());
  await page.waitForFunction(() => window.notices.some(notice => notice.tone === 'success' && notice.message === '批量画面分析全部完成（5 / 5 个视频）。'));
  await visualBadge.waitFor({ state: 'hidden' });
  assert.deepEqual(await page.evaluate(() => window.visualCalls.filter(call => call.command === 'video_analysis_start'
    && call.args.assetId.startsWith('p-')).map(call => call.args.assetId)), ['p-noaudio', 'p-long', 'p-silent', 'p-held', 'p-remaining']);
  await openBatch();
  await dialog().getByRole('button', { name: '选择新的范围', exact: true }).click();
  await dialog().getByText('项目内视频 · 项目A', { exact: true }).waitFor();
  await page.waitForFunction(() => window.transcriptCalls.some(call => call.command === 'catalog_graph_page' && call.args.filter.projectId === 'p'));
  await dialog().getByRole('button', { name: '关闭', exact: true }).click();
  const cancelledVisualStart = await page.evaluate(() => {
    window.visualQuoteGates['p-saved'] = new Promise(resolve => { window.releaseCancelledVisualQuote = resolve; });
    return window.visualCalls.length;
  });
  await openBatch('批量画面分析');
  await projectVisual.getByRole('button', { name: '选择新的范围', exact: true }).click();
  await projectVisual.getByText('正在核对时长和费用（0 / 8）…', { exact: true }).waitFor();
  await projectVisual.getByRole('button', { name: '关闭', exact: true }).click();
  await navigation.getByRole('button', { name: '全部素材', exact: true }).click();
  await openBatch('批量画面分析');
  await visual.getByText('正在读取视频列表…', { exact: true }).waitFor();
  await page.evaluate(() => window.releaseCancelledVisualQuote());
  await visual.getByText(/预估上限 15 Bcoin/).waitFor();
  assert.deepEqual(await page.evaluate(start => window.visualCalls.slice(start)
    .filter(call => call.command === 'video_analysis_quote' && call.args.assetId.startsWith('p-'))
    .map(call => call.args.assetId), cancelledVisualStart), ['p-saved']);
  await visual.getByRole('button', { name: '关闭', exact: true }).click();
  await navigation.getByRole('button', { name: '项目A', exact: true }).click();
  const projectVideo = page.locator('[data-asset-id="menu-video-p"]');
  await checkTranscriptMenu(projectVideo, 'menu-video-p', '转录 · 5 Bcoin');
  await openSharedPreview(() => projectVideo.press('Enter'), '/menu-video-p.mp4');
  await preview().getByRole('region', { name: '生成记录', exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await preview().waitFor({ state: 'hidden' });
  await navigation.getByRole('button', { name: '标签模式', exact: true }).click();
  await navigation.getByRole('button', { name: '标签管理', exact: true }).click();
  const tags = page.getByRole('dialog', { name: '标签管理', exact: true });
  await tags.waitFor();
  assert.equal(await tags.getByRole('combobox', { name: '选择视频素材', exact: true }).count(), 0);
  assert.equal(await tags.getByRole('region', { name: '视频文本打标签', exact: true }).count(), 0);
  await tags.getByRole('button', { name: '关闭', exact: true }).click();

  await page.goto(`${base}scripts/fixtures/connected-collections/preview.html`);
  await page.waitForFunction(() => window.store && window.__TAURI_INTERNALS__?.invoke);
  await installMock({ available: true });
  const allFolders = page.getByRole('button', { name: '全部文件夹素材', exact: true });
  await allFolders.click();
  await selectMedia('全部类型');
  await checkToolbarLabels();
  const activeFolder = await openBatch('批量画面分析');
  await activeFolder.getByText('文件夹内视频 · 素材目录', { exact: true }).waitFor();
  await activeFolder.getByRole('button', { name: '关闭', exact: true }).click();
  await selectMedia('视频');
  const nonEmpty = await openBatch('批量画面分析');
  await nonEmpty.getByText('文件夹内视频 · 另一目录', { exact: true }).waitFor();
  await nonEmpty.getByText('本次可处理 1 个视频', { exact: true }).waitFor();
  assert.equal(await nonEmpty.getByRole('checkbox').isChecked(), false);
  await nonEmpty.getByRole('button', { name: '关闭', exact: true }).click();

  await page.locator('[data-collection-id="root"]').click();
  for (const { name } of actions) {
    const empty = await openBatch(name);
    await empty.getByText('当前文件夹及子文件夹中没有视频。', { exact: true }).waitFor();
    await empty.getByRole('button', { name: '关闭', exact: true }).click();
  }
  await page.evaluate(() => {
    const video = window.entries.find(entry => entry.id === 'video-0');
    window.entries.push({ ...video, id: 'child-video-ref', folder_id: 'child', is_reference: true });
    window.changed();
  });
  for (const { name, start } of actions) {
    const nested = await openBatch(name);
    await nested.getByText(/本次可处理 1 个视频/).waitFor();
    const children = nested.getByRole('checkbox', { name: '包含子文件夹' });
    assert.equal(await children.isChecked(), true);
    await children.uncheck();
    await nested.getByText('当前文件夹没有直属视频，可勾选「包含子文件夹」读取下级目录中的视频。', { exact: true }).waitFor();
    assert.equal(await children.isChecked(), false);
    assert.equal(await nested.getByRole('button', { name: start, exact: true }).isEnabled(), false);
    await children.check();
    await nested.getByText(/本次可处理 1 个视频/).waitFor();
    await nested.getByRole('button', { name: '关闭', exact: true }).click();
  }
  await page.locator('[data-collection-id="second"]').click();
  await checkToolbarLabels();
  await selectMedia('视频');
  await checkToolbarLabels();
  const folderVisual = await openBatch('批量画面分析');
  await folderVisual.getByText(/本次可处理 1 个视频/).waitFor();
  assert.equal(await folderVisual.getByRole('checkbox', { name: '包含子文件夹' }).isChecked(), false);
  await folderVisual.getByRole('checkbox', { name: '包含子文件夹' }).check();
  await folderVisual.getByText(/本次可处理 1 个视频/).waitFor();
  await folderVisual.getByRole('button', { name: '关闭', exact: true }).click();
  const folderQuoteCount = await page.evaluate(() => window.visualCalls.length);
  await openBatch('批量画面分析');
  await folderVisual.getByText(/本次可处理 1 个视频/).waitFor();
  assert.equal(await folderVisual.getByRole('checkbox', { name: '包含子文件夹' }).isChecked(), true);
  assert.equal(await page.evaluate(() => window.visualCalls.length), folderQuoteCount);
  await folderVisual.getByRole('button', { name: '关闭', exact: true }).click();
  await openBatch();
  await dialog().getByText('本次可处理 1 个视频，跳过 0 个。', { exact: true }).waitFor();
  assert.equal(await dialog().getByRole('checkbox', { name: '包含子文件夹' }).isChecked(), false);
  assert.ok(await page.evaluate(() => window.requests.some(call => call.command === 'connection_entry_ids' && call.args.folderId === 'second' && call.args.media === 'videos')));
  await dialog().getByRole('button', { name: '关闭', exact: true }).click();
  await page.evaluate(() => {
    window.savedFolderTranscript = true;
    window.transcriptCapabilities = { available: false, credits: null, maxDurationMs: 7200000 };
  });
  const connectedVideo = page.locator('[data-connection-entry="video-0"] .folder-media-card');
  await checkTranscriptMenu(connectedVideo, 'video-0', '文件夹视频现有文稿');
  await openSharedPreview(() => connectedVideo.press('Enter'), '/fixture/video-0.mp4');
  await page.keyboard.press('Escape');
  await preview().waitFor({ state: 'hidden' });
  await page.evaluate(() => {
    const source = window.entries.find(entry => entry.id === 'video-0');
    window.entries.push({ ...source, id: 'video-ref', name: 'video-ref.bowerbird', is_reference: true });
    for (const id of ['video-1', 'video-unselected']) {
      window.entries.push({ ...source, id: `entry-${id}`, asset_id: id, name: `${id}.mp4`, path: `/fixture/second/${id}.mp4`,
        asset: { ...source.asset, id, name: `${id}.mp4`, store_path: `/fixture/${id}.mp4` } });
    }
    window.savedFolderTranscript = false;
    window.transcriptCapabilities = { available: true, credits: 5, maxDurationMs: 7200000 };
    window.changed();
  });
  await selectMedia('全部类型');
  const folderCard = id => page.locator(`[data-connection-entry="${id}"] .folder-media-card`);
  const folderImage = folderCard('second-0');
  await checkSelectedBatches([connectedVideo, folderCard('video-ref'), folderCard('entry-video-1'), folderImage], ['video-0', 'video-1']);

  await page.evaluate(() => { window.transcriptStartGate = new Promise(resolve => { window.releaseTranscriptStart = resolve; }); });
  await folderImage.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '批量转录视频', exact: true }).click();
  await dialog().getByRole('button', { name: '开始转录', exact: true }).click();
  await dialog().getByText('已选视频（2 个） · 0 / 2', { exact: true }).waitFor();
  await dialog().getByRole('button', { name: '关闭', exact: true }).click();
  await selectionBar().getByRole('button', { name: '批量转录视频', exact: true }).click();
  await dialog().getByText('已选视频（2 个） · 0 / 2', { exact: true }).waitFor();
  await dialog().getByRole('button', { name: '关闭', exact: true }).click();
  await selectionBar().getByRole('button', { name: '取消选择', exact: true }).click();
  await openBatch();
  await dialog().getByText('已选视频（2 个） · 0 / 2', { exact: true }).waitFor();
  await dialog().getByRole('button', { name: '停止剩余视频', exact: true }).click();
  await page.evaluate(() => window.releaseTranscriptStart());
  await dialog().getByText(/完成 1.*未提交 1/).waitFor();
  assert.deepEqual(await page.evaluate(() => window.transcriptCalls.filter(call => call.command === 'video_transcript_start').map(call => call.args.assetId)), ['video-0']);
  console.log('PASS: video menus open exact transcripts and browse double-click/Enter use one shared preview across global, project and connected views');
  console.log('PASS: labeled batch actions in all/video filters, signed-out and unavailable dialogs, refresh without gated scans, full-track quote and uncertain stop');
  console.log('PASS: mixed selections quote only selected video asset IDs from both entry points, deduplicate connected references and share batch progress across all three paths');
  console.log('PASS: batch visual analysis totals, existing-result skip, uncertain stop, project/folder scope and hidden video tagging');
  console.log('PASS: background visual quotes resume with live progress and no duplicate calls, and confirmed analysis finishes with a toolbar badge and notification');
} finally {
  await browser.close();
  await server.close();
}
