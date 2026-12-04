import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from '../../html-renderer/node_modules/playwright/index.mjs';

process.chdir(fileURLToPath(new URL('../', import.meta.url)));
const server = await createServer({
  cacheDir: '.tmp/video-transcript-batch/vite',
  plugins: [{
    name: 'batch-media-tools-dialog', enforce: 'pre',
    transform(code, id) {
      if (id.endsWith('/fixtures/catalog-paging/preview.tsx')) return code + `
        import { MediaToolsSetupDialog } from "/src/components/MediaToolsSetupDialog";
        createRoot(document.body.appendChild(document.createElement("div"))).render(<MediaToolsSetupDialog/>);
      `;
    },
  }],
  server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false, watch: null },
});
await server.listen();
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 1300, height: 900 }, reducedMotion: 'reduce' });
await page.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort());
const base = server.resolvedUrls.local[0];
const dialog = page.getByRole('dialog', { name: '批量分析', exact: true });
const selectionBar = () => page.getByRole('group', { name: '分类素材所选操作', exact: true });

async function installMock({ available = false, loggedIn = true } = {}) {
  await page.evaluate(({ available, loggedIn }) => {
    window.store.setState({ cloudAuth: { logged_in: loggedIn, user_id: loggedIn ? 'test-owner' : null, cloud_available: true } });
    window.transcriptCalls = [];
    window.visualCalls = [];
    window.fastCalls = [];
    window.fastAvailable = true;
    window.fastStarted = new Set();
    window.submissions = [];
    window.videoMediaReads = [];
    window.notices = [];
    window.addEventListener('bowerbird://notify', event => window.notices.push(event.detail));
    window.transcriptCapabilities = { available, credits: available ? 5 : null, maxDurationMs: 7200000 };
    window.visualAvailable = true;
    window.mediaReady = true;
    window.mediaCalls = [];
    window.visualPlans = new Map();
    window.visualQuotes = [];
    const prior = window.__TAURI_INTERNALS__.invoke;
    const record = (status, extra) => ({ status, text: '', utterances: [], ...extra });
    const progress = (status, remaining = [], error = null) => ({ status, remaining, stopping: false, error });
    const cuts = (...points) => points.map(at => ({ at, kind: 'scene' }));
    const getPlan = assetId => {
      if (!window.visualPlans.has(assetId)) {
        const suffix = assetId.split('-').at(-1);
        const result = ['画面描述', '提示词一', '提示词二'];
        const plan = {
          sourceHash: `visual-${assetId}`, revision: 1, durationMs: 2000, threshold: 0.35,
          hardCutsDetected: true, cuts: [], selected: [], results: {}, canUndo: false, undoCuts: null,
        };
        if (suffix === 'saved') Object.assign(plan, { hardCutsDetected: false, results: { '0-2000': result } });
        if (suffix === 'noaudio') Object.assign(plan, { hardCutsDetected: false, durationMs: 12_000 });
        if (suffix === 'long') Object.assign(plan, {
          hardCutsDetected: false, durationMs: 15_000, cuts: cuts(5000, 10_000), results: { '0-5000': result },
        });
        if (suffix === 'silent') plan.durationMs = 60_001;
        window.visualPlans.set(assetId, plan);
      }
      return window.visualPlans.get(assetId);
    };
    const menuAsset = scope => ({
      id: `menu-video-${scope}`, name: `转录视频 ${scope}`, ext: 'mp4', source: 'imported',
      width: 320, height: 180, store_path: `/menu-video-${scope}.mp4`, generation_session_id: scope === 'p' ? 'video-session' : null,
    });
    const libraryAssets = scope => [menuAsset(scope), menuAsset(`${scope}-second`), menuAsset(`${scope}-unselected`),
      { ...menuAsset(`${scope}-image`), name: '测试图片', ext: 'png', store_path: '/test.png' }];
    window.__TAURI_INTERNALS__.invoke = async (command, args = {}) => {
      if (command.startsWith('media_tools_')) {
        window.mediaCalls.push(command);
        if (command === 'media_tools_status') return { ready: window.mediaReady };
        if (command === 'media_tools_ensure') return new Promise((_, reject) => { window.cancelSetup = reject; });
        if (command === 'media_tools_cancel') { window.cancelSetup(new Error('已取消')); return; }
      }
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
        if (window.batchAssets) return { assets: window.batchAssets, after: null };
        const prefix = args.filter.projectId || 'global';
        return { assets: [`${prefix}-saved`, `${prefix}-unavailable`, `${prefix}-noaudio`, `${prefix}-pending`, `${prefix}-long`, `${prefix}-silent`, `${prefix}-held`, `${prefix}-remaining`].map(id => ({ id })), after: null };
      }
      if (command === 'video_transcript_capabilities') {
        window.transcriptCalls.push({ command, args });
        await window.transcriptCapabilitiesGate;
        if (window.capabilityConnectionError) throw new Error('connection refused');
        return window.transcriptCapabilities;
      }
      if (command.startsWith('video_analysis_')) {
        window.fastCalls.push({ command, args });
        const { assetId } = args;
        if (command === 'video_analysis_capabilities') return { available: window.fastAvailable,
          creditsPerHour: window.fastAvailable ? 1 : null, pricingVersion: window.fastAvailable ? 2 : null,
          billingMode: window.fastAvailable ? 'actual_token_1_6x' : null, maxSegmentDurationMs: 7_200_000 };
        if (command === 'video_analysis_get') return null;
        if (command === 'video_analysis_progress') {
          if (!window.fastStarted.has(assetId)) return window.initialFastProgress?.[assetId] ?? null;
          if (window.liveFastProgress?.[assetId]) return window.liveFastProgress[assetId];
          if (assetId === 'next-video') await window.nextFastRunGate;
          await window.fastRunGate;
          return { status: window.fastInterrupted ? 'interrupted' : 'completed', completedSegments: 2, segmentCount: 2,
            error: window.fastRunError };
        }
        if (command === 'video_analysis_quote') {
          await window.holdPreflightQuote?.(command, assetId);
          await window.fastQuoteGate;
          if (window.fastNeedsProbe) {
            window.fastNeedsProbe = false;
            throw '视频处理组件尚未准备就绪，请重试下载';
          }
          return {
            sourceHash: `description-${assetId}`, durationSeconds: 7201, durationMs: 7_201_000,
            credits: 3, pricingVersion: 2, segmentCount: 2, chargeRequired: true, cloudPending: false,
            billingMode: 'actual_token_1_6x', ...window.fastQuoteChange,
          };
        }
        if (command === 'video_analysis_start') {
          window.submissions.push([command, assetId]);
          await window.holdPaidStart?.(command, assetId);
          window.fastStarted.add(assetId);
          if (window.liveFastStart?.[assetId]) return window.liveFastStart[assetId];
          return { status: 'running', completedSegments: 1, segmentCount: 2 };
        }
      }
      if (command === 'video_text_tags_status') return { available: false, hasTranscript: true, hasDescription: false, credits: null };
      if (command.startsWith('video_shots_')) {
        window.visualCalls.push({ command, args });
        if (command === 'video_shots_detect_cancel') {
          window.cancelDetect?.(new Error('已取消镜头检测'));
          return;
        }
        const { assetId } = args;
        const plan = getPlan(assetId);
        if (command === 'video_shots_get') return plan;
        if (command === 'video_shots_detect') {
          if (window.holdDetect) return new Promise((_, reject) => { window.cancelDetect = reject; });
          return cuts(4000, 8000);
        }
        if (command === 'video_shots_update') {
          const updated = { ...plan, cuts: args.change.cuts, revision: plan.revision + 1, hardCutsDetected: true };
          window.visualPlans.set(assetId, updated);
          return updated;
        }
        if (command === 'video_shots_quote') {
          await window.waitForRecheck?.(command, assetId);
          const gate = window.visualQuoteGates?.[assetId];
          if (gate) await gate;
          if (assetId.endsWith('unavailable')) throw new Error('无法确认视频时长 [requestId=test;elapsedMs=12]');
          const shotIds = args.shotIds.filter(id => !plan.results[id]);
          if (!shotIds.length) throw '所选镜头均已分析';
          if (!window.visualAvailable) throw '逐镜分析尚未开放，已保存的结果仍可查看';
          const quote = {
            sourceHash: plan.sourceHash, planRevision: plan.revision, owner: 'test-owner', shotIds, rerun: args.rerun,
            pricingVersion: 2, totalMilli: shotIds.length * 54, expiresAt: Date.now() + 600_000 + window.visualQuotes.length,
          };
          if (window.visualRequoteChange?.assetId === assetId) {
            const { changes, error } = window.visualRequoteChange;
            if (error) throw error;
            Object.assign(quote, changes);
          }
          window.visualQuotes.push({ assetId, quote });
          return quote;
        }
        if (command === 'video_shots_start') {
          window.submissions.push([command, assetId]);
          if (window.visualRun?.assetId === assetId) {
            window.visualRun.remaining = args.quote.shotIds;
            return progress('running', args.quote.shotIds);
          }
          return progress('completed');
        }
        if (command === 'video_shots_progress') {
          if (assetId.endsWith('pending')) return progress('interrupted', ['0-2000']);
          const run = window.visualRun;
          if (run?.assetId !== assetId || !run.remaining) return progress('idle');
          if (run.showPartial && ++run.reads === 1) return progress('running', run.remaining.slice(1));
          await run.gate;
          return progress(run.status, run.status === 'interrupted' ? run.remaining : [], run.error);
        }
      }
      if (command === 'video_transcript_get') {
        window.transcriptCalls.push({ command, args });
        await window.waitForRecheck?.(command, args.assetId);
        if (window.liveTranscriptProgress?.[args.assetId]) return window.liveTranscriptProgress[args.assetId];
        if (args.assetId === window.pendingOnRecheck) return record('interrupted', { cloudPending: true });
        if (args.assetId === 'menu-video-p') return record('interrupted', { quoteRequired: true });
        if (args.assetId === 'video-0' && window.savedFolderTranscript) return record('completed', { text: '文件夹视频现有文稿' });
        return args.assetId.endsWith('saved') ? record('completed') : null;
      }
      if (command === 'video_transcript_quote') {
        window.transcriptCalls.push({ command, args });
        await window.holdPreflightQuote?.(command, args.assetId);
        if (args.assetId.endsWith('unavailable')) throw new Error('无法确认视频时长，请检查原件');
        const noAudio = args.assetId.endsWith('noaudio');
        const isLong = args.assetId.endsWith('long');
        const cloudPending = args.assetId.endsWith('pending');
        return { sourceHash: `hash-${args.assetId}`, durationSeconds: isLong ? 250 : 2,
          chargeRequired: !noAudio && !cloudPending, noAudio, cloudPending, ...window.transcriptBilling };
      }
      if (command === 'video_transcript_start') {
        window.submissions.push([command, args.assetId]);
        window.transcriptCalls.push({ command, args });
        await window.holdPaidStart?.(command, args.assetId);
        if (window.liveTranscriptStart?.[args.assetId]) return window.liveTranscriptStart[args.assetId]();
        if (args.assetId !== window.ungatedTranscript) await window.transcriptStartGate;
        if (args.assetId === window.transcriptInterruptedOn) return record('interrupted', { error: '转录未完成。' });
        if (args.assetId === window.transcriptPollingOn) return record('running');
        if (args.assetId === window.transcriptPriceChangedOn) return record('interrupted', { cloudPending: false, priceChanged: true });
        if (args.assetId.endsWith('silent')) return record('no_speech');
        if (args.assetId.endsWith('held') && !window.completeHeld) return record('interrupted', { cloudPending: true });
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

const toolbar = () => page.getByRole('button', { name: '分析', exact: true });
const button = name => dialog.getByRole('button', { name, exact: true });
const options = dialog.getByRole('group', { name: '选择分析内容', exact: true });
const visual = options.getByRole('checkbox', { name: '分析画面', exact: true });
const speech = options.getByRole('checkbox', { name: '转录口播', exact: true });
const modes = options.getByRole('radiogroup', { name: '画面分析方式', exact: true });
const fast = modes.getByRole('radio', { name: '快速分析', exact: true });
const shots = modes.getByRole('radio', { name: '逐镜分析', exact: true });
const includeChildren = dialog.getByRole('checkbox', { name: '包含子文件夹' });
const visualQuote = dialog.getByRole('region', { name: '画面分析报价', exact: true });
const speechQuote = dialog.getByRole('region', { name: '口播转录报价', exact: true });
const preview = () => page.getByRole('dialog', { name: '视频与生成记录预览', exact: true });
const workspace = () => page.getByRole('dialog', { name: '视频分析工作区', exact: true });
const transcript = () => workspace().getByRole('region', { name: '转录区', exact: true });

async function openBatch() {
  if (!await toolbar().isVisible()) {
    const more = page.getByRole('button', { name: '更多素材库控件', exact: true });
    if (await more.isVisible()) await more.click();
  }
  await toolbar().click();
  await dialog.waitFor();
}

async function checkQuote(mode) {
  if (mode === 'transcript') await visual.uncheck();
  if (mode === 'shots') await shots.check();
  await button('核对视频与费用').click();
}

async function closeBatch() {
  await button('关闭').click();
  await dialog.waitFor({ state: 'hidden' });
}

async function closeByBackdrop() {
  await dialog.click({ position: { x: 8, y: 8 } });
  await dialog.waitFor({ state: 'hidden' });
}

async function checkSelectedBatches(cards, expectedIds) {
  await page.getByRole('button', { name: '多选', exact: true }).click();
  for (const card of cards) await card.click();
  await selectionBar().getByText(`${cards.length} 项`, { exact: true }).waitFor();
  for (const fromMenu of [false, true]) {
    const before = await page.evaluate(() => [window.transcriptCalls.length, window.visualCalls.length, window.requests?.length ?? 0]);
    if (fromMenu) {
      // Use the selected image as the context menu target.
      await cards.at(-1).click({ button: 'right' });
      assert.equal(await page.getByRole('menuitem', { name: /批量.*(?:分析|转录)/ }).count(), 1);
      await page.getByRole('menuitem', { name: '批量分析', exact: true }).click();
    } else {
      await selectionBar().getByRole('button', { name: '分析', exact: true }).click();
    }
    await dialog.getByText(`已选视频（${expectedIds.length} 个）`, { exact: true }).waitFor();
    assert.equal(await includeChildren.count(), 0);
    assert.equal(await page.locator('[role="dialog"][aria-modal="true"]').count(), 1);
    await checkQuote(fromMenu ? 'transcript' : 'shots');
    await button(fromMenu ? '开始转录' : '开始分析').and(page.locator(':enabled')).waitFor();
    const result = await page.evaluate(([transcripts, visuals, folders]) => {
      const calls = [...window.transcriptCalls.slice(transcripts), ...window.visualCalls.slice(visuals), ...window.requests?.slice(folders) ?? []];
      const ids = command => calls.filter(call => call.command === command).map(call => call.args.assetId).sort();
      return {
        speech: ids('video_transcript_quote'), visual: ids('video_shots_quote'),
        scans: calls.filter(call => ['catalog_graph_page', 'connection_entry_ids'].includes(call.command)),
      };
    }, before);
    assert.deepEqual(result, { speech: expectedIds.toSorted(), visual: fromMenu ? [] : expectedIds.toSorted(), scans: [] });
    await button('返回选择方式').click();
    await closeBatch();
  }
}

async function checkAnalysisMenu(card, assetId, label) {
  const before = await page.evaluate(() => window.transcriptCalls.length);
  await card.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '视频分析', exact: true }).click();
  await transcript().getByText(label, { exact: true }).waitFor();
  await workspace().getByRole('region', { name: '分析区', exact: true }).waitFor();
  const calls = await page.evaluate(start => window.transcriptCalls.slice(start), before);
  assert.deepEqual(calls.filter(call => call.command === 'video_transcript_get').map(call => call.args.assetId), [assetId]);
  assert.equal(calls.some(call => ['video_transcript_quote', 'video_transcript_start'].includes(call.command)), false);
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

// Hold peer slots at recheck to exercise one specific failure or stop before submission.
async function holdRechecks(visualIds, transcriptIds) {
  await dialog.getByRole('button', { name: /^开始/ }).and(page.locator(':enabled')).waitFor();
  await page.evaluate(([visualIds, transcriptIds]) => {
    const gate = new Promise(resolve => { window.releaseRechecks = resolve; });
    window.waitForRecheck = (command, id) => (command === 'video_shots_quote' ? visualIds : transcriptIds).includes(id)
      ? undefined : gate;
  }, [visualIds, transcriptIds]);
}

async function releaseRechecks() {
  await page.evaluate(() => { window.releaseRechecks(); delete window.waitForRecheck; });
  await dialog.getByRole('heading', { name: '批量处理结果' }).waitFor();
}

function assertStartArgs(actual, expected) {
  const byAssetId = (left, right) => left.assetId.localeCompare(right.assetId);
  assert.deepEqual(actual.toSorted(byAssetId), expected.toSorted(byAssetId));
}

async function assertSubmissions(expected) {
  const actual = await page.evaluate(() => window.submissions);
  assert.deepEqual(actual.toSorted(), expected.toSorted());
}

async function checkConcurrentPool(stop) {
  const ids = ['alpha', 'bravo', 'charlie', 'delta'];
  const names = ids.map((id, i) => (i === 1 ? id.repeat(80) : id) + '.mp4');
  await page.evaluate(({ ids, names }) => {
    window.fastStarted.clear();
    window.fastInterrupted = false;
    window.submissions = [];
    window.batchAssets = ids.map((id, index) => ({ id, name: names[index] }));
    window.inFlight = new Map();
    window.peak = 0;
    window.holdPaidStart = (command, id) => new Promise(resolve => {
      const parts = window.inFlight.get(id) ?? new Map();
      parts.set(command, () => {
        parts.delete(command);
        if (!parts.size) window.inFlight.delete(id);
        resolve();
      });
      window.inFlight.set(id, parts);
      window.peak = Math.max(window.peak, window.inFlight.size);
    });
  }, { ids, names });
  await openBatch();
  await checkQuote();
  await button('开始分析').click();
  const list = dialog.getByRole('list');
  await dialog.getByText('正在并行处理 3 个素材：', { exact: true }).waitFor();
  await page.waitForFunction(() => window.inFlight.size === 3 && [...window.inFlight.values()].every(parts =>
    parts.has('video_analysis_start') && parts.has('video_transcript_start')));
  assert.deepEqual(await list.locator('[title]').evaluateAll(nodes => nodes.map(node => node.title)), names.slice(0, 3));
  assert.equal(await list.getByText(/转录口播/).count(), 3);
  await page.setViewportSize({ width: 375, height: 700 });
  const longName = list.getByTitle(names[1], { exact: true });
  assert.ok(await longName.evaluate(el => el.scrollWidth > el.clientWidth && getComputedStyle(el).textOverflow === 'ellipsis'));
  for (const forcedColors of ['active', 'none']) {
    await page.emulateMedia({ forcedColors });
    assert.ok(await list.evaluate(el => el.scrollWidth <= el.clientWidth));
    assert.ok(await longName.isVisible());
  }
  if (stop) await button('停止剩余视频').click();
  // A slot remains occupied until both paid branches have settled.
  await page.evaluate(() => window.inFlight.get('bravo').get('video_transcript_start')());
  await list.locator('li').filter({ hasText: names[1] }).getByText('正在准备快速画面分析…', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.submissions.length), 6);
  await page.evaluate(() => window.inFlight.get('bravo').get('video_analysis_start')());
  if (!stop) {
    await page.waitForFunction(() => window.inFlight.get('delta')?.size === 2);
    assert.deepEqual(await list.locator('[title]').evaluateAll(nodes => nodes.map(node => node.title)), [names[0], names[2], names[3]]);
  }
  await page.evaluate(() => { for (const parts of window.inFlight.values()) for (const release of parts.values()) release(); });
  await dialog.getByText(stop ? '完成 3，跳过 0，未完成 0，未提交 1' : '完成 4，跳过 0，未完成 0', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.peak), 3);
  await assertSubmissions(ids.slice(0, stop ? 3 : 4).flatMap(id => [['video_analysis_start', id], ['video_transcript_start', id]]));
  await page.evaluate(() => { delete window.holdPaidStart; });
  await page.setViewportSize({ width: 1300, height: 900 });
  await closeBatch();
}

async function checkConcurrentPreflight() {
  const ids = ['p0', 'p1', 'p2', 'p3', 'p4', 'p5'];
  const names = ids.map((id, i) => (i === 1 ? id.repeat(60) : id) + '.mp4');
  await page.evaluate(({ ids, names }) => {
    window.fastStarted.clear();
    window.fastInterrupted = false;
    window.submissions = [];
    window.batchAssets = ids.map((id, index) => ({ id, name: names[index] }));
    window.preflightInFlight = new Map();
    window.preflightPeak = 0;
    window.holdPreflightQuote = (command, id) => new Promise(resolve => {
      const parts = window.preflightInFlight.get(id) ?? new Map();
      parts.set(command, () => {
        parts.delete(command);
        if (!parts.size) window.preflightInFlight.delete(id);
        resolve();
      });
      window.preflightInFlight.set(id, parts);
      window.preflightPeak = Math.max(window.preflightPeak, window.preflightInFlight.size);
    });
  }, { ids, names });
  await openBatch();
  await checkQuote();
  const list = dialog.getByRole('list');
  await dialog.getByText('正在并行预检 4 个素材：', { exact: true }).waitFor();
  await page.waitForFunction(() => window.preflightInFlight.size === 4
    && [...window.preflightInFlight.values()].every(parts => parts.has('video_analysis_quote') && parts.has('video_transcript_quote')));
  assert.deepEqual(await list.locator('[title]').evaluateAll(nodes => nodes.map(node => node.title)), names.slice(0, 4));
  await page.setViewportSize({ width: 375, height: 700 });
  const longName = list.getByTitle(names[1], { exact: true });
  assert.ok(await longName.evaluate(el => el.scrollWidth > el.clientWidth && getComputedStyle(el).textOverflow === 'ellipsis'));
  assert.ok(await list.evaluate(el => el.scrollWidth <= el.clientWidth));
  await page.setViewportSize({ width: 1300, height: 900 });

  // Finish slot 1..3 cleanly, leave slot 0 last to verify deterministic ordering on plan.videos.
  await page.evaluate(() => {
    for (const id of ['p1', 'p2', 'p3']) {
      for (const release of window.preflightInFlight.get(id).values()) release();
    }
  });
  await page.waitForFunction(() => window.preflightInFlight.has('p4') && window.preflightInFlight.has('p5'));
  await page.evaluate(() => {
    for (const id of ['p4', 'p5', 'p0']) {
      for (const release of window.preflightInFlight.get(id)?.values() ?? []) release();
    }
  });
  await visualQuote.getByText('6 个视频 · 12 段 · 18 Bcoin', { exact: true }).waitFor();
  await speechQuote.getByText('6 条音轨 · 30 Bcoin', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.preflightPeak), 4);
  await page.evaluate(() => {
    delete window.holdPreflightQuote;
    window.inFlight = new Map();
    window.holdPaidStart = (command, id) => new Promise(resolve => {
      const parts = window.inFlight.get(id) ?? new Map();
      parts.set(command, () => {
        parts.delete(command);
        if (!parts.size) window.inFlight.delete(id);
        resolve();
      });
      window.inFlight.set(id, parts);
    });
  });
  await button('开始分析').click();
  await dialog.getByText('正在并行处理 3 个素材：', { exact: true }).waitFor();
  await page.waitForFunction(() => window.inFlight.size === 3 && [...window.inFlight.values()].every(parts =>
    parts.has('video_analysis_start') && parts.has('video_transcript_start')));
  assert.deepEqual(await dialog.getByRole('list').locator('[title]').evaluateAll(nodes => nodes.map(node => node.title)), names.slice(0, 3));
  await page.evaluate(() => {
    for (const parts of window.inFlight.values()) for (const release of parts.values()) release();
  });
  await page.waitForFunction(() => window.inFlight.size === 3 && window.inFlight.has('p3') && window.inFlight.has('p4') && window.inFlight.has('p5')
    && [...window.inFlight.values()].every(parts => parts.has('video_analysis_start') && parts.has('video_transcript_start')));
  await page.evaluate(() => {
    for (const parts of window.inFlight.values()) for (const release of parts.values()) release();
    delete window.holdPaidStart;
  });
  await dialog.getByText('完成 6，跳过 0，未完成 0', { exact: true }).waitFor();
  await closeBatch();

  // Single video preflight still shows single-item message, and deterministic order stays intact on submit.
  await page.evaluate(() => {
    window.batchAssets = [{ id: 'single-preflight', name: 'single-preflight.mp4' }];
    window.holdPreflightQuote = (command, id) => new Promise(resolve => {
      const parts = window.preflightInFlight.get(id) ?? new Map();
      parts.set(command, resolve);
      window.preflightInFlight.set(id, parts);
    });
    window.preflightInFlight.clear();
  });
  await openBatch();
  await checkQuote();
  await dialog.getByText('正在处理：single-preflight.mp4', { exact: true }).waitFor();
  await page.evaluate(() => {
    for (const parts of window.preflightInFlight.values()) for (const release of parts.values()) release();
    delete window.holdPreflightQuote;
  });
  await visualQuote.getByText('1 个视频 · 2 段 · 3 Bcoin', { exact: true }).waitFor();
  await button('返回选择方式').click();
  await closeBatch();
}

async function checkFastBatches() {
  await page.goto(`${base}scripts/fixtures/catalog-paging/preview.html?navigation&home`);
  await page.waitForFunction(() => window.store && window.__TAURI_INTERNALS__?.invoke);
  await page.getByRole('button', { name: '全部素材', exact: true }).click();
  await installMock({ available: true });
  await selectMedia('视频');
  const name = '测试视频.mp4';
  const nextName = '很长的文件名'.repeat(54) + '.mp4';
  await page.evaluate(([name, nextName]) => {
    window.batchAssets = [{ id: 'first-video', name }, { id: 'next-video', name: nextName }];
    window.nextFastRunGate = new Promise(resolve => { window.releaseNextFast = resolve; });
    window.fastQuoteGate = new Promise(resolve => { window.releaseFastQuote = resolve; });
    window.fastRunGate = new Promise(resolve => { window.releaseFastRun = resolve; });
  }, [name, nextName]);
  await openBatch();
  const compatibility = await page.evaluate(async () => {
    const { videoBatchScopeItems, videoBatchScopeIds } = await import('/src/lib/videoBatchScope.ts');
    const { beginOriginalDeletion, rejectOriginalDeletion } = await import('/src/lib/pendingOriginalDeletion.ts');
    const scope = { label: '旧版所选范围', projectId: null, assetIds: ['known', 'unknown', 'known', 'pending'] };
    const previous = window.store.getState().assets;
    window.store.setState({ assets: [{ id: 'known', name: '旧范围.mp4' }] });
    beginOriginalDeletion('scope-test', [{ assetId: 'pending', path: '/pending.mp4' }]);
    try {
      const items = await videoBatchScopeItems(scope, false, () => true);
      const explicit = { ...scope, assets: [
        { id: 'selected', name: '所选.mp4' }, { id: 'selected', name: '重复项' }, { id: 'pending', name: '等待删除' },
      ] };
      return [items, await videoBatchScopeItems(explicit, false, () => true), await videoBatchScopeIds(explicit, false, () => true)];
    } finally {
      rejectOriginalDeletion('scope-test');
      window.store.setState({ assets: previous });
    }
  });
  assert.deepEqual(compatibility, [[{ id: 'known', name: '旧范围.mp4' }, { id: 'unknown', name: 'unknown' }],
    [{ id: 'selected', name: '所选.mp4' }], ['selected']]);
  assert.ok(await visual.isChecked() && await speech.isChecked() && await fast.isChecked());
  await checkQuote();
  const current = dialog.locator('.video-batch-current');
  await dialog.getByText('正在并行预检 2 个素材：', { exact: true }).waitFor();
  assert.deepEqual(await current.evaluateAll(nodes => nodes.map(node => node.getAttribute('title'))), [name, nextName]);
  assert.equal(await dialog.getByText(/镜头切点/).count(), 0);
  await page.evaluate(() => window.releaseFastQuote());
  await visualQuote.getByText('2 个视频 · 4 段 · 6 Bcoin', { exact: true }).waitFor();
  await visualQuote.getByText('按实际 Token 消耗结算。').waitFor();
  await speechQuote.getByText('2 条音轨 · 10 Bcoin', { exact: true }).waitFor();
  assertStartArgs(await page.evaluate(() => window.fastCalls.filter(c => c.command === 'video_analysis_quote').map(c => c.args)),
    ['first-video', 'next-video'].map(assetId => ({ assetId, reuseCachedCapabilities: true })));
  assert.equal(await page.evaluate(() => window.fastCalls.filter(c => c.command === 'video_analysis_capabilities').length), 1);
  await page.evaluate(() => window.store.setState({ cloudEntitlement: {
    user_id: 'test-owner', offline_state: 'fresh', balances: { daily: 15, sub: 0, topup: 0 },
  } }));
  await dialog.getByText('可用积分不足，请补充积分后继续。').waitFor();
  assert.equal(await button('开始分析').isEnabled(), false);
  await page.evaluate(() => window.store.setState({ cloudEntitlement: null }));
  await button('开始分析').click();
  await dialog.getByText('正在并行处理 2 个素材：', { exact: true }).waitFor();
  await dialog.getByText('快速分析画面（1 / 2 段）', { exact: true }).first().waitFor();
  await page.waitForFunction(() => document.querySelector('[aria-label="批量分析进度"]').getAttribute('aria-valuenow') === '1.5');
  await page.evaluate(() => window.releaseFastRun());
  await dialog.getByText(`当前素材：${nextName}`, { exact: true }).waitFor();
  assert.equal(await current.getAttribute('title'), nextName);
  assert.ok(await current.evaluate(el => el.scrollWidth > el.clientWidth && getComputedStyle(el).textOverflow === 'ellipsis'));
  await dialog.getByText('正在快速分析画面（已完成 1 / 2 段）', { exact: true }).waitFor();
  await page.evaluate(() => window.releaseNextFast());
  await dialog.getByText('完成 2，跳过 0，未完成 0', { exact: true }).waitFor();
  await assertSubmissions([
    ['video_analysis_start', 'first-video'], ['video_transcript_start', 'first-video'],
    ['video_analysis_start', 'next-video'], ['video_transcript_start', 'next-video'],
  ]);
  assert.deepEqual(await page.evaluate(() => window.transcriptCalls.filter(c => c.command === 'video_transcript_quote').map(c => c.args.assetId).sort()),
    ['first-video', 'next-video']);
  assertStartArgs(await page.evaluate(() => window.fastCalls.filter(c => c.command === 'video_analysis_start').map(c => c.args)),
    ['first-video', 'next-video'].map(assetId => ({ assetId, expectedUserId: 'test-owner', expectedCredits: 3,
      expectedPricingVersion: 2, expectedSourceHash: `description-${assetId}` })));
  await closeBatch();

  // Fast-only preflight works while the transcription service check is pending.
  await page.evaluate(() => {
    window.transcriptCapabilitiesGate = new Promise(resolve => { window.releaseCapabilities = resolve; });
    window.mediaReady = false;
    window.mediaCalls = [];
    window.submissions = [];
    window.fastStarted.clear();
  });
  await openBatch();
  await dialog.getByText('正在读取转录服务状态…').waitFor();
  assert.equal(await button('核对视频与费用').isEnabled(), false);
  await speech.uncheck();
  await checkQuote();
  await visualQuote.getByText('2 个视频 · 4 段 · 6 Bcoin', { exact: true }).waitFor();
  assert.equal(await speechQuote.count(), 0);
  assert.deepEqual(await page.evaluate(() => window.mediaCalls), []);
  await button('开始分析画面').click();
  const setup = page.getByRole('dialog', { name: '准备视频处理组件' });
  await setup.getByRole('button', { name: '取消' }).click();
  await dialog.getByText(/已取消准备视频处理组件/).waitFor();
  assert.deepEqual(await page.evaluate(() => window.submissions), []);
  assert.equal(await page.evaluate(() => window.notices.at(-1).tone), 'error');
  await page.evaluate(() => { window.fastNeedsProbe = true; window.fastCalls = []; });
  await button('选择新的范围').click();
  await checkQuote();
  await setup.getByRole('button', { name: '取消' }).click();
  await dialog.getByRole('alert').getByText(/已取消准备视频处理组件/).waitFor();
  assert.ok(await page.evaluate(() => window.fastCalls.some(c => c.command === 'video_analysis_quote' && c.args.assetId === 'first-video')));
  await page.evaluate(() => {
    window.mediaReady = true;
    window.releaseCapabilities();
    window.fastNeedsProbe = true;
    window.mediaCalls = [];
    window.fastCalls = [];
    window.transcriptCalls = [];
  });
  await button('返回选择方式').click();
  await checkQuote();
  await visualQuote.getByText('2 个视频 · 4 段 · 6 Bcoin', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.mediaCalls), ['media_tools_status']);
  assert.equal(await page.evaluate(() => window.fastCalls.filter(c => c.command === 'video_analysis_quote').length), 3);
  await page.evaluate(() => { window.fastQuoteChange = { pricingVersion: 3 }; });
  await button('开始分析画面').click();
  await dialog.getByText('镜头或报价已变化，请重新核对。').waitFor();
  assert.deepEqual(await page.evaluate(() => window.submissions), []);
  await page.evaluate(() => { delete window.fastQuoteChange; window.fastInterrupted = true; });
  await button('选择新的范围').click();
  await checkQuote();
  await button('开始分析画面').click();
  await dialog.getByText('当前视频画面分析已中断，剩余视频未提交。请在视频预览的「分析」区恢复原任务。').waitFor();
  await assertSubmissions([['video_analysis_start', 'first-video'], ['video_analysis_start', 'next-video']]);
  assert.equal(await page.evaluate(() => window.transcriptCalls.some(c => c.command.startsWith('video_transcript_'))), false);
  await closeBatch();

  await page.evaluate(() => {
    window.initialFastProgress = {
      ended: { status: 'interrupted', cloudPending: false, quoteRequired: true, error: '上次画面分析未能完成，可重新开始分析。' },
      pending: { status: 'interrupted', cloudPending: true, quoteRequired: false },
    };
    window.batchAssets = Object.keys(window.initialFastProgress).map(id => ({ id, name: id + '.mp4' }));
    window.fastRunError = '豆包未返回完整画面描述';
    window.fastInterrupted = true;
    window.fastCalls = [];
    window.submissions = [];
  });
  await openBatch();
  await speech.uncheck();
  await checkQuote();
  await visualQuote.getByText('1 个视频 · 2 段 · 3 Bcoin', { exact: true }).waitFor();
  await visualQuote.getByText('已有未完成任务（1 个视频）', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.fastCalls.filter(c => c.command === 'video_analysis_quote').map(c => c.args.assetId)), ['ended']);
  await button('开始分析画面').click();
  await dialog.getByText('豆包未返回完整画面描述 剩余视频未提交。', { exact: true }).waitFor();
  await assertSubmissions([['video_analysis_start', 'ended']]);
  await closeBatch();
  await page.evaluate(() => { delete window.initialFastProgress; delete window.fastRunError; });

  for (const stop of [false, true]) await checkConcurrentPool(stop);
  await checkConcurrentPreflight();
  for (const bothFail of [false, true]) {
    await page.evaluate(bothFail => {
      window.batchAssets = [{ id: 'partial', name: 'partial.mp4' }];
      window.fastStarted.clear();
      window.fastInterrupted = bothFail;
      window.transcriptInterruptedOn = 'partial';
      window.submissions = [];
    }, bothFail);
    await openBatch();
    await checkQuote();
    await button('开始分析').click();
    await dialog.getByRole('heading', { name: '批量处理结果' }).waitFor();
    await dialog.getByText('完成 0，跳过 0，未完成 1', { exact: true }).waitFor();
    if (!bothFail) await dialog.getByText('有视频画面分析已完成，转录未完成。', { exact: true }).waitFor();
    await assertSubmissions([['video_analysis_start', 'partial'], ['video_transcript_start', 'partial']]);
    await closeBatch();
  }
  await page.evaluate(() => {
    window.batchAssets = [{ id: 'live-stage', name: 'live-stage.mp4' }];
    window.fastStarted.clear();
    window.fastInterrupted = false;
    window.submissions = [];
    window.liveFastStart = {
      'live-stage': { status: 'running', completedSegments: 0, segmentCount: 2, stage: 'checking', stageLabel: '正在校验视频原件…', progressPercent: 42 },
    };
    window.liveFastProgress = {
      'live-stage': { status: 'running', completedSegments: 0, segmentCount: 2, stage: 'encoding', stageLabel: '正在压缩画面代理…', progressPercent: 65 },
    };
    window.liveTranscriptProgress = {};
    window.liveTranscriptStart = {
      'live-stage': () => {
        const running = { status: 'running', text: '', utterances: [], stage: 'extracting', stageLabel: '正在提取音轨…', progressPercent: 50 };
        window.liveTranscriptProgress['live-stage'] = running;
        return running;
      },
    };
  });
  await openBatch();
  await checkQuote();
  await button('开始分析').click();
  await dialog.getByText('校验原件 42%（0 / 2 段） · 提取音轨 50%', { exact: true }).waitFor();
  const smoothValue = Number(await dialog.getByRole('progressbar', { name: '批量分析进度' }).getAttribute('aria-valuenow'));
  assert.ok(smoothValue > 0 && smoothValue < 0.5, `expected smooth sub-segment progress, got ${smoothValue}`);
  await dialog.getByText('压制画面 65%（0 / 2 段） · 提取音轨 50%', { exact: true }).waitFor();
  await page.evaluate(() => {
    window.liveFastProgress['live-stage'] = { status: 'completed', completedSegments: 2, segmentCount: 2 };
    window.liveTranscriptProgress['live-stage'] = { status: 'completed', text: '现场口播', utterances: [] };
  });
  await dialog.getByText('完成 1，跳过 0，未完成 0', { exact: true }).waitFor();
  await page.evaluate(([name, nextName]) => {
    delete window.liveFastStart;
    delete window.liveFastProgress;
    delete window.liveTranscriptStart;
    delete window.liveTranscriptProgress;
    window.batchAssets = [{ id: 'first-video', name }, { id: 'next-video', name: nextName }];
  }, [name, nextName]);
  await closeBatch();

  await page.evaluate(() => { window.fastAvailable = false; window.fastCalls = []; });
  await openBatch();
  await checkQuote();
  await visualQuote.getByText('画面分析服务暂未开放。（2 个视频）').waitFor();
  await speechQuote.getByText('2 条音轨 · 10 Bcoin').waitFor();
  assert.deepEqual(await page.evaluate(() => window.fastCalls.map(c => c.command)), ['video_analysis_capabilities']);
  assert.deepEqual(await page.evaluate(() => window.visualCalls), []);
  await closeBatch();
}

async function checkAnalyzedCardBadges() {
  await page.goto(`${base}scripts/fixtures/catalog-paging/preview.html?navigation&home`);
  await page.waitForFunction(() => window.store && window.__TAURI_INTERNALS__?.invoke);
  await page.getByRole('button', { name: '全部素材', exact: true }).click();
  await page.evaluate(() => {
    const thumb = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="240" height="160"><rect width="240" height="160" fill="#8ca0b3"/></svg>');
    const items = [
      { id: 'img-analyzed', name: '已分析图片.png', ext: 'png', width: 240, height: 160, store_path: '/img-analyzed.png', thumb_path: thumb, has_analysis: true },
      { id: 'img-plain', name: '未分析图片.png', ext: 'png', width: 240, height: 160, store_path: '/img-plain.png', thumb_path: thumb, has_analysis: false },
      { id: 'vid-gen-analyzed', name: '生成分析视频.mp4', ext: 'mp4', width: 240, height: 160, store_path: '/vid-gen.mp4', thumb_path: thumb, generation_session_id: 's1', duration: 12, has_analysis: true },
      { id: 'aud-analyzed', name: '已分析音频.mp3', ext: 'mp3', width: 240, height: 160, store_path: '/aud-analyzed.mp3', duration: 8, has_analysis: true },
      { id: 'aud-plain', name: '未分析音频.wav', ext: 'wav', width: 240, height: 160, store_path: '/aud-plain.wav', duration: 6, has_analysis: false },
    ];
    const prior = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (command, args = {}) => {
      if (command === 'catalog_overview') return { ...await prior(command, args), total: items.length };
      if (command === 'catalog_page') return items.slice(args.offset, args.offset + args.limit);
      return prior(command, args);
    };
  });
  await selectMedia('全部类型');
  const analyzedImg = page.locator('[data-asset-id="img-analyzed"] .folder-media-analyzed');
  await analyzedImg.waitFor();
  assert.equal(await analyzedImg.textContent(), '已分析');
  assert.deepEqual(await analyzedImg.evaluate(el => {
    const a = el.getBoundingClientRect(), b = el.closest('.folder-media-preview').getBoundingClientRect();
    return { x: Math.round(a.left - b.left), y: Math.round(a.top - b.top), pointer: getComputedStyle(el).pointerEvents };
  }), { x: 4, y: 4, pointer: 'none' });
  assert.equal(await page.locator('[data-asset-id="img-plain"] .folder-media-analyzed').count(), 0);
  const vidBadges = await page.locator('[data-asset-id="vid-gen-analyzed"]').evaluate(card => {
    const previewBox = card.querySelector('.folder-media-preview').getBoundingClientRect();
    const genBox = card.querySelector('.folder-media-generated').getBoundingClientRect();
    const anBox = card.querySelector('.folder-media-analyzed').getBoundingClientRect();
    return {
      genX: Math.round(genBox.left - previewBox.left), genY: Math.round(genBox.top - previewBox.top),
      anY: Math.round(anBox.top - previewBox.top), nonOverlapping: anBox.left >= genBox.right,
    };
  });
  assert.deepEqual(vidBadges, { genX: 4, genY: 4, anY: 4, nonOverlapping: true });
  const analyzedAudio = page.locator('[data-asset-id="aud-analyzed"] .folder-media-analyzed');
  await analyzedAudio.waitFor();
  assert.deepEqual(await analyzedAudio.evaluate(el => {
    const a = el.getBoundingClientRect(), b = el.closest('.audio-file-card').getBoundingClientRect();
    return { x: Math.round(a.left - b.left), y: Math.round(a.top - b.top) };
  }), { x: 4, y: 4 });
  assert.equal(await page.locator('[data-asset-id="aud-plain"] .folder-media-analyzed').count(), 0);
}

try {
  await page.goto(`${base}scripts/fixtures/catalog-paging/preview.html?navigation&home`);
  await page.waitForFunction(() => window.store && window.__TAURI_INTERNALS__?.invoke);
  const navigation = page.getByRole('complementary', { name: '素材库导航', exact: true });
  const all = navigation.getByRole('button', { name: '全部素材', exact: true });
  await all.click();
  await installMock({ loggedIn: false });
  await selectMedia('全部类型');
  await openBatch();
  await dialog.getByText('全部视频', { exact: true }).waitFor();
  assert.equal(await visual.isChecked(), true);
  assert.equal(await fast.isChecked(), true);
  await fast.press('ArrowRight');
  assert.equal(await shots.isChecked(), true);
  assert.equal(await speech.isChecked(), true);
  await dialog.getByText('请先登录 Bowerbird 账号。', { exact: true }).waitFor();
  assert.equal(await button('核对视频与费用').isEnabled(), false);
  assert.deepEqual(await page.evaluate(() => [window.transcriptCalls, window.visualCalls]), [[], []]);
  await closeBatch();
  await selectMedia('视频');
  await page.evaluate(() => {
    window.store.setState({ cloudAuth: { logged_in: true, user_id: 'test-owner', cloud_available: true } });
    window.visualAvailable = false;
  });
  await openBatch();
  assert.equal(await toolbar().getAttribute('title'), '分析');
  assert.equal(await visual.isChecked(), true);
  assert.equal(await fast.isChecked(), true);
  assert.equal(await dialog.getByRole('progressbar').count(), 0);
  await visual.uncheck();
  assert.equal(await modes.count(), 0);
  await speech.uncheck();
  const check = button('核对视频与费用');
  await dialog.getByRole('status').getByText('请至少选择一项分析内容。', { exact: true }).waitFor();
  assert.equal(await check.isEnabled(), false);
  await speech.check();
  await dialog.getByRole('status').getByText('视频转录服务暂不可用。', { exact: true }).waitFor();
  assert.equal(await check.isEnabled(), false);
  await page.evaluate(() => { window.transcriptCapabilities.reason = 'pilot_exhausted'; });
  await button('刷新服务状态').click();
  await dialog.getByText('本次试转录名额已使用。', { exact: true }).waitFor();
  assert.equal(await check.isEnabled(), false);
  await page.evaluate(() => { window.capabilityConnectionError = true; });
  await button('刷新服务状态').click();
  await dialog.getByText('暂时无法连接转录服务。', { exact: true }).waitFor();
  assert.equal(await check.isEnabled(), false);
  await page.evaluate(() => {
    window.capabilityConnectionError = false;
    window.transcriptCapabilities = { available: true, credits: 5, maxDurationMs: 7200000 };
  });
  await button('刷新服务状态').click();
  await check.and(page.locator(':enabled')).waitFor();
  await page.evaluate(() => { window.transcriptCapabilities = { available: false, credits: null, maxDurationMs: 7200000 }; });
  await closeBatch();
  await openBatch();
  assert.equal(await visual.isChecked(), true);
  assert.deepEqual(await page.evaluate(() => [
    window.visualCalls, window.transcriptCalls.filter(call => call.command !== 'video_transcript_capabilities'),
  ]), [[], []]);
  await page.evaluate(() => { window.mediaReady = false; });
  await checkQuote('shots');
  const setup = page.getByRole('dialog', { name: '准备视频处理组件' });
  await setup.getByRole('button', { name: '取消' }).click();
  await dialog.getByRole('alert').getByText(/已取消准备视频处理组件/).waitFor();
  assert.deepEqual(await page.evaluate(() => window.mediaCalls), ['media_tools_status', 'media_tools_ensure', 'media_tools_cancel']);
  assert.deepEqual(await page.evaluate(() => [window.visualCalls, window.transcriptCalls.filter(c => /^video_transcript_(get|quote)$/.test(c.command))]), [[], []]);
  await button('返回选择方式').click();
  await page.evaluate(() => { window.mediaReady = true; });
  await checkQuote('shots');
  await visualQuote.getByText(/^逐镜分析尚未开放。（[56] 个视频）$/).waitFor();
  const unavailableGets = await page.evaluate(() => window.visualCalls.filter(c => c.command === 'video_shots_get').map(c => c.args.assetId));
  assert.ok(unavailableGets.includes('global-noaudio'));
  assert.ok(unavailableGets.length < 8);
  assert.deepEqual(await page.evaluate(() => window.visualCalls.filter(c => c.args.assetId === 'global-noaudio' && c.command === 'video_shots_quote').map(c => c.args.shotIds)), [['0-12000']]);
  assert.equal(await page.evaluate(() => window.visualCalls.some(c => c.command === 'video_shots_detect')), false);
  await speechQuote.getByText('视频转录服务暂不可用。（7 个视频）', { exact: true }).waitFor();
  assert.equal(await button('开始分析').isEnabled(), false);
  await closeBatch();

  await page.evaluate(() => { window.visualAvailable = true; window.visualPlans.clear(); });
  const globalVideo = page.locator('[data-asset-id="menu-video-global"]');
  await openSharedPreview(() => globalVideo.dblclick(), '/menu-video-global.mp4');
  const detail = preview().getByRole('region', { name: '视频详情', exact: true });
  const analysisEntry = detail.getByRole('region', { name: '视频分析', exact: true });
  assert.equal(await analysisEntry.getByRole('button').count(), 1);
  await preview().locator('.creation-image-preview-hud').getByRole('button', { name: '打开视频分析', exact: true }).click();
  await transcript().getByText('视频转录服务暂不可用。', { exact: true }).waitFor();
  await workspace().getByRole('button', { name: '打开逐镜复刻', exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await workspace().waitFor({ state: 'hidden' });
  await analysisEntry.getByRole('button', { name: '分析', exact: true }).click();
  await transcript().getByText('视频转录服务暂不可用。', { exact: true }).waitFor();
  await workspace().getByRole('button', { name: '关闭视频分析', exact: true }).click();
  await preview().waitFor({ state: 'hidden' });
  await checkAnalysisMenu(globalVideo, 'menu-video-global', '视频转录服务暂不可用。');

  // Transcription availability does not prevent quoting or running visual work.
  await openBatch();
  await checkQuote('shots');
  await visualQuote.getByText('4 个视频 · 7 个镜头 · 0.378 Bcoin', { exact: true }).waitFor();
  await speechQuote.getByText('0 条音轨 · 0 Bcoin', { exact: true }).waitFor();
  assert.equal(await button('开始分析').isEnabled(), true);
  await button('返回选择方式').click();
  await closeBatch();

  await page.evaluate(() => {
    window.transcriptCapabilities = { available: true, credits: 5, maxDurationMs: 7200000 };
  });
  await selectMedia('图片');
  assert.equal(await toolbar().count(), 0);
  await selectMedia('全部类型');
  const globalImage = page.locator('[data-asset-id="menu-video-global-image"]');
  await page.getByRole('button', { name: '多选', exact: true }).click();
  await globalImage.click();
  await selectionBar().getByRole('button', { name: '分析', exact: true }).click();
  await page.waitForFunction(() => window.notices.some(notice => notice.message === '所选素材中没有视频。'));
  assert.equal(await dialog.count(), 0);
  await selectionBar().getByRole('button', { name: '取消选择', exact: true }).click();
  await checkSelectedBatches([globalVideo, page.locator('[data-asset-id="menu-video-global-second"]'), globalImage],
    ['menu-video-global', 'menu-video-global-second']);
  await selectionBar().getByRole('button', { name: '取消选择', exact: true }).click();

  await selectMedia('视频');
  await openBatch();
  const beforeTranscript = await page.evaluate(() => [window.visualCalls.length, window.fastCalls.length]);
  await page.evaluate(() => {
    window.visualScopeGate = new Promise(resolve => { window.releaseTranscriptScope = resolve; });
  });
  await checkQuote('transcript');
  await dialog.getByText('正在检查音轨与转录报价（0 / 0）', { exact: true }).waitFor();
  await page.setViewportSize({ width: 375, height: 700 });
  for (const theme of ['light', 'dark']) {
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    const buttons = await dialog.locator('.app-modal-footer button').evaluateAll(elements =>
      elements.map(element => ({ left: element.getBoundingClientRect().left, right: element.getBoundingClientRect().right })));
    assert.ok(buttons.every(({ left, right }) => left >= 0 && right <= 375));
  }
  await page.setViewportSize({ width: 1300, height: 900 });
  await page.evaluate(() => { window.releaseTranscriptScope(); delete window.visualScopeGate; });
  await dialog.getByText('本次可处理 4 个视频，跳过 4 个。', { exact: true }).waitFor();
  await speechQuote.getByText('4 条音轨 · 20 Bcoin', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => [window.visualCalls.length, window.fastCalls.length]), beforeTranscript);
  assert.deepEqual(await page.evaluate(() => window.submissions), []);
  await page.evaluate(() => {
    window.ungatedTranscript = 'global-held';
    window.transcriptStartGate = new Promise(resolve => { window.releaseTranscriptStart = resolve; });
  });
  await button('开始转录').click();
  await dialog.getByText(/当前视频的云端任务尚未确认/).waitFor();
  await page.evaluate(() => { window.releaseTranscriptStart(); delete window.ungatedTranscript; });
  await dialog.getByText(/完成 2.*未完成 1.*未提交 1/).waitFor();
  assert.deepEqual(await page.evaluate(() => [window.visualCalls.length, window.fastCalls.length]), beforeTranscript);
  await dialog.getByText('已完成的视频中，1 个未识别到语音。', { exact: true }).waitFor();
  assertStartArgs(await page.evaluate(() => window.transcriptCalls.filter(call => call.command === 'video_transcript_start').map(call => call.args)),
    ['global-long', 'global-silent', 'global-held'].map(assetId => ({
      assetId, expectedUserId: 'test-owner', expectedCredits: 5, quote: { sourceHash: `hash-${assetId}` },
    })));
  await page.evaluate(() => { window.transcriptPriceChangedOn = 'global-long'; window.submissions = []; });
  await button('选择新的范围').click();
  await checkQuote('transcript');
  await button('开始转录').and(page.locator(':enabled')).waitFor();
  await holdRechecks([], ['global-long']);
  await button('开始转录').click();
  await dialog.getByText('需要重新核对音轨和费用，剩余视频未提交。', { exact: true }).waitFor();
  await releaseRechecks();
  assert.deepEqual(await page.evaluate(() => window.submissions), [['video_transcript_start', 'global-long']]);
  await dialog.getByText('完成 0，跳过 4，未完成 1，未提交 3', { exact: true }).waitFor();

  // The same uncertain cloud state discovered before start must leave this video unsubmitted.
  await button('选择新的范围').click();
  await checkQuote('transcript');
  await holdRechecks([], ['global-long']);
  await page.evaluate(() => { window.pendingOnRecheck = 'global-long'; window.submissions = []; });
  await button('开始转录').click();
  await dialog.getByText(/当前视频的云端任务尚未确认/).waitFor();
  await releaseRechecks();
  await dialog.getByText('完成 0，跳过 4，未完成 0，未提交 4', { exact: true }).waitFor();
  await assertSubmissions([]);
  await page.evaluate(() => { delete window.pendingOnRecheck; });
  await closeBatch();

  const visualCallsBefore = await page.evaluate(() => {
    delete window.transcriptPriceChangedOn;
    window.visualPlans.clear();
    window.visualScopeGate = new Promise(resolve => { window.releaseVisualScope = resolve; });
    const restGate = new Promise(resolve => { window.releaseSecondVisualQuote = resolve; });
    window.visualQuoteGates = {
      'global-saved': new Promise(resolve => { window.releaseFirstVisualQuote = resolve; }),
      'global-unavailable': restGate,
      'global-noaudio': restGate,
    };
    return window.visualCalls.length;
  });
  await openBatch();
  await checkQuote('shots');
  await dialog.getByRole('heading', { name: '正在本机预检视频以核算费用', exact: true }).waitFor();
  await dialog.getByText('仅在本机读取视频结构与音轨，不会扣费', { exact: true }).waitFor();
  await page.evaluate(() => { window.releaseVisualScope(); delete window.visualScopeGate; });
  const detectionStatus = dialog.getByText('正在扫描镜头切点与音轨（0 / 8）', { exact: true });
  await detectionStatus.waitFor();
  assert.equal(await detectionStatus.evaluate(el => getComputedStyle(el).fontVariantNumeric), 'tabular-nums');
  const quoteProgress = dialog.getByRole('progressbar', { name: '视频预检进度', exact: true });
  assert.equal(await quoteProgress.getAttribute('aria-valuemax'), '8');
  assert.equal(await quoteProgress.getAttribute('aria-valuenow'), '0');
  assert.equal(await quoteProgress.evaluate(element => element.tagName), 'DIV');
  assert.equal(await quoteProgress.locator('.video-batch-progress-fill').evaluate(element => getComputedStyle(element).transitionProperty), 'none');
  assert.equal(await button('开始分析').isEnabled(), false);
  assert.equal(await button('后台核对').count(), 0);
  assert.equal(await button('后台运行').count(), 0);
  await closeByBackdrop();
  const badge = toolbar().locator('.library-video-batch-progress');
  await badge.getByText('0/8', { exact: true }).waitFor();
  await page.evaluate(() => window.releaseFirstVisualQuote());
  await badge.getByText('1/8', { exact: true }).waitFor();
  await openBatch();
  assert.equal(await quoteProgress.getAttribute('aria-valuenow'), '1');
  await closeByBackdrop();
  await page.evaluate(() => window.releaseSecondVisualQuote());
  await badge.getByText('待确认', { exact: true }).waitFor();
  assert.equal(await toolbar().getAttribute('aria-description'), '预检完成，待确认报价');
  assert.ok(await page.evaluate(() => window.notices.some(n => n.tone === 'success' && n.message === '视频预检已完成，点击「分析」确认费用并开始。')));
  await openBatch();
  await visualQuote.getByText('4 个视频 · 7 个镜头 · 0.378 Bcoin', { exact: true }).waitFor();
  await speechQuote.getByText('4 条音轨 · 20 Bcoin', { exact: true }).waitFor();
  await dialog.getByText('预计合计 20.378 Bcoin', { exact: true }).waitFor();
  await closeByBackdrop();
  await badge.getByText('待确认', { exact: true }).waitFor();
  await openBatch();
  await dialog.getByRole('heading', { name: '确认分析费用', exact: true }).waitFor();
  await page.evaluate(() => window.store.setState({ cloudEntitlement: {
    user_id: 'test-owner', offline_state: 'fresh', balances: { daily: 1, sub: 9, topup: 10 },
  } }));
  await dialog.getByRole('status').getByText('可用积分不足，请补充积分后继续。').waitFor();
  assert.equal(await button('开始分析').isEnabled(), false);
  await page.evaluate(() => window.store.setState({ cloudEntitlement: {
    user_id: 'test-owner', offline_state: 'fresh', balances: { daily: 1, sub: 9, topup: 10.378 },
  } }));
  await button('开始分析').and(page.locator(':enabled')).waitFor();
  await page.evaluate(() => window.store.setState({ cloudEntitlement: null }));
  await speechQuote.getByText('已有转录结果。（1 个视频）', { exact: true }).waitFor();
  await speechQuote.getByText('视频没有音轨。（1 个视频）', { exact: true }).waitFor();
  for (const reason of ['已有镜头分析', '单镜超过 60 秒', '已有未完成任务', '无法确认视频时长']) {
    await visualQuote.getByText(`${reason}（1 个视频）`, { exact: true }).waitFor();
  }
  const visualPreparation = await page.evaluate(start => window.visualCalls.slice(start), visualCallsBefore);
  assert.deepEqual(visualPreparation.filter(call => call.command === 'video_shots_get').map(call => call.args.assetId).sort(),
    ['saved', 'unavailable', 'noaudio', 'pending', 'long', 'silent', 'held', 'remaining'].map(suffix => `global-${suffix}`).sort());
  const detectedAsset = { assetId: 'global-noaudio', sourceHash: 'visual-global-noaudio', revision: 1 };
  assert.deepEqual(visualPreparation.filter(call => ['video_shots_detect', 'video_shots_update'].includes(call.command)), [
    { command: 'video_shots_detect', args: { ...detectedAsset, threshold: 0.35, background: true } },
    { command: 'video_shots_update', args: { ...detectedAsset, change: {
      type: 'cuts', cuts: [{ at: 4000, kind: 'scene' }, { at: 8000, kind: 'scene' }], threshold: 0.35, confirmed: [],
    } } },
  ]);
  for (const change of [
    { changes: { totalMilli: 163 } }, { changes: { sourceHash: 'changed-original' } },
    { changes: { planRevision: 3 } }, { changes: { pricingVersion: 3 } },
    { changes: { shotIds: ['4000-8000', '0-4000', '8000-12000'] } },
    { changes: { shotIds: ['0-4000', '4000-8000'] } }, { error: '逐镜分析尚未开放' },
  ]) {
    await button('开始分析').and(page.locator(':enabled')).waitFor();
    await page.evaluate(change => {
      window.visualRequoteChange = { assetId: 'global-noaudio', ...change };
      window.submissions = [];
    }, change);
    await holdRechecks(['global-noaudio'], []);
    await button('开始分析').click();
    await dialog.getByText('镜头或报价已变化，请重新核对。', { exact: true }).waitFor();
    await releaseRechecks();
    await dialog.getByText('完成 0，跳过 3，未完成 0，未提交 5', { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.submissions), []);
    await page.evaluate(() => { delete window.visualRequoteChange; });
    await button('选择新的范围').click();
    await checkQuote('shots');
  }

  for (const [status, error, summary] of [
    ['failed', '无法读取镜头画面。', '无法读取镜头画面。 剩余视频未提交。'],
    ['stopped', null, '当前视频的镜头分析已停止。 剩余视频未提交。'],
    ['interrupted', null, '当前视频分析已中断，剩余视频未提交。请打开视频的「逐镜复刻」恢复原任务。'],
  ]) {
    await page.evaluate(({ status, error }) => {
      window.visualRun = { assetId: 'global-noaudio', status, error };
      window.submissions = [];
    }, { status, error });
    await holdRechecks(['global-noaudio'], []);
    await button('开始分析').click();
    await dialog.getByText(summary, { exact: true }).waitFor();
    await releaseRechecks();
    assert.deepEqual(await page.evaluate(() => window.submissions), [['video_shots_start', 'global-noaudio']]);
    await page.evaluate(() => { delete window.visualRun; });
    if (status !== 'interrupted') {
      await button('选择新的范围').click();
      await checkQuote('shots');
    }
  }
  await closeBatch();

  const projects = navigation.getByRole('button', { name: '项目', exact: true });
  if (await projects.getAttribute('aria-expanded') !== 'true') await projects.click();
  await navigation.getByRole('button', { name: '项目A', exact: true }).click();
  const projectVideo = page.locator('[data-asset-id="menu-video-p"]');
  await checkAnalysisMenu(projectVideo, 'menu-video-p', '转录 · 5 Bcoin');
  await openSharedPreview(() => projectVideo.press('Enter'), '/menu-video-p.mp4');
  await preview().getByRole('region', { name: '生成记录', exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await preview().waitFor({ state: 'hidden' });
  await openBatch();
  await dialog.getByText('项目内视频 · 项目A', { exact: true }).waitFor();
  await checkQuote('shots');
  await page.evaluate(() => {
    window.visualRun = { assetId: 'p-long', status: 'completed', showPartial: true, reads: 0,
      gate: new Promise(resolve => { window.releaseVisualRun = resolve; }) };
    window.transcriptStartGate = new Promise(resolve => { window.releaseTranscriptStart = resolve; });
    window.completeHeld = true;
    window.submissions = [];
  });
  await button('开始分析').click();
  await dialog.getByText('逐镜分析（1 / 2 镜） · 转录口播', { exact: true }).waitFor();
  assert.equal(await button('后台运行').count(), 0);
  await closeByBackdrop();
  await badge.getByText('4/8', { exact: true }).waitFor();
  await openBatch();
  await page.evaluate(() => window.releaseVisualRun());
  await dialog.locator('li').filter({ hasText: 'p-long' }).getByText('转录口播', { exact: true }).waitFor();
  await page.evaluate(() => window.releaseTranscriptStart());
  await dialog.getByText('完成 5，跳过 3，未完成 0', { exact: true }).waitFor();
  await assertSubmissions([
    ['video_shots_start', 'p-noaudio'], ['video_shots_start', 'p-long'], ['video_transcript_start', 'p-long'],
    ['video_transcript_start', 'p-silent'], ['video_shots_start', 'p-held'], ['video_transcript_start', 'p-held'],
    ['video_shots_start', 'p-remaining'], ['video_transcript_start', 'p-remaining'],
  ]);
  assertStartArgs(await page.evaluate(() => window.visualCalls.filter(call => call.command === 'video_shots_start'
    && call.args.assetId.startsWith('p-')).map(({ args }) => args)), await page.evaluate(() =>
    ['p-noaudio', 'p-long', 'p-held', 'p-remaining'].map(assetId => window.visualQuotes.findLast(item => item.assetId === assetId))));
  await closeBatch();

  // Returning cancels the remaining preflight reads and does not rescan while selecting.
  const beforeCancel = await page.evaluate(() => {
    const cancelGate = new Promise(resolve => { window.releaseCancelledQuote = resolve; });
    window.visualQuoteGates['p-saved'] = cancelGate;
    window.visualQuoteGates['p-unavailable'] = cancelGate;
    return window.visualCalls.length;
  });
  await openBatch();
  await checkQuote('shots');
  await page.waitForFunction(start => window.visualCalls.slice(start).filter(call => call.command === 'video_shots_quote').length >= 2, beforeCancel);
  await button('返回选择方式').click();
  assert.equal(await page.evaluate(start => window.visualCalls.slice(start).filter(c => c.command === 'video_shots_detect_cancel').length, beforeCancel), 1);
  await speech.check();
  await page.evaluate(() => window.releaseCancelledQuote());
  await closeBatch();
  await all.click();
  await openBatch();
  await checkQuote('shots');
  await visualQuote.getByText('4 个视频 · 7 个镜头 · 0.378 Bcoin', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(start => window.visualCalls.slice(start)
    .filter(call => call.command === 'video_shots_get' && call.args.assetId.startsWith('p-')).map(call => call.args.assetId).sort(), beforeCancel), ['p-saved', 'p-unavailable']);
  await page.evaluate(() => {
    window.visualRun = { assetId: 'global-noaudio', status: 'completed',
      gate: new Promise(resolve => { window.releaseVisualRun = resolve; }) };
    window.submissions = [];
  });
  await holdRechecks(['global-noaudio'], []);
  await button('开始分析').click();
  await dialog.getByText('逐镜分析（0 / 3 镜）', { exact: true }).waitFor();
  await page.waitForFunction(() => window.submissions.length === 1);
  await button('停止剩余视频').click();
  await page.evaluate(() => window.releaseVisualRun());
  await releaseRechecks();
  await dialog.getByText('完成 1，跳过 3，未完成 0，未提交 4', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.submissions), [['video_shots_start', 'global-noaudio']]);
  await closeBatch();

  await openBatch();
  await checkQuote('shots');
  await button('开始分析').and(page.locator(':enabled')).waitFor();
  await page.evaluate(() => {
    window.visualRun = { assetId: 'global-long', status: 'completed',
      gate: new Promise(resolve => { window.releaseVisualRun = resolve; }) };
    window.submissions = [];
  });
  await holdRechecks(['global-noaudio', 'global-long'], []);
  await button('开始分析').click();
  await dialog.getByText('逐镜分析（0 / 2 镜） · 转录口播', { exact: true }).waitFor();
  await page.waitForFunction(() => window.submissions.some(([command, id]) => command === 'video_shots_start' && id === 'global-long'));
  await button('停止剩余视频').click();
  await page.evaluate(() => window.releaseVisualRun());
  await releaseRechecks();
  await dialog.getByText('有视频画面分析已完成，后续转录与剩余视频未提交。', { exact: true }).waitFor();
  await dialog.getByText('完成 2，跳过 3，未完成 0，未提交 3', { exact: true }).waitFor();
  await assertSubmissions([['video_shots_start', 'global-noaudio'], ['video_shots_start', 'global-long']]);
  await closeBatch();

  // Backdrop close during an active native detect keeps it running in background; returning cancels it and releases the queue.
  const cancelIndex = await page.evaluate(() => {
    window.holdDetect = true;
    window.visualPlans.clear();
    return window.visualCalls.length;
  });
  await openBatch();
  await checkQuote('shots');
  await page.waitForFunction(() => !!window.cancelDetect);
  await closeByBackdrop();
  await badge.getByText(/^[0-7]\/8$/).waitFor();
  assert.equal(await page.evaluate(index => window.visualCalls.slice(index).some(c => c.command === 'video_shots_detect_cancel'), cancelIndex), false);
  await openBatch();
  await button('返回选择方式').click();
  await page.waitForFunction(index => window.visualCalls.slice(index).some(c => c.command === 'video_shots_detect_cancel'), cancelIndex);
  await closeBatch();
  await page.evaluate(() => { window.holdDetect = false; });
  await openBatch();
  await page.evaluate(() => {
    window.transcriptBilling = { reserveCredits: 5, estimatedMilli: 100 };
    window.store.setState({ cloudEntitlement: {
      user_id: 'test-owner', offline_state: 'fresh', balances: { daily: 1, sub: 0, topup: 0 },
    } });
  });
  await checkQuote('transcript');
  await speechQuote.getByText('4 条音轨 · 0.4 Bcoin', { exact: true }).waitFor();
  await speechQuote.getByText('按实际音轨时长结算 · 预授权 20 Bcoin', { exact: true }).waitFor();
  await dialog.getByText('可用积分不足，请补充积分后继续。').waitFor();
  assert.equal(await button('开始转录').isEnabled(), false);
  await page.evaluate(() => {
    window.store.setState({ cloudEntitlement: null });
    window.transcriptInterruptedOn = 'global-long';
  });
  await button('开始转录').and(page.locator(':enabled')).waitFor();
  assert.equal(await page.evaluate(index => window.visualCalls.slice(index).some(c => c.command === 'video_shots_update'), cancelIndex), false);
  await button('开始转录').click();
  await dialog.getByText('完成 3，跳过 4，未完成 1', { exact: true }).waitFor();
  assert.ok(await page.evaluate(() => window.notices.at(-1).tone === 'error'));
  await closeBatch();

  await page.evaluate(() => {
    delete window.transcriptBilling;
    delete window.transcriptInterruptedOn;
    window.transcriptPollingOn = 'global-long';
    window.submissions = [];
  });
  await openBatch();
  await checkQuote('shots');
  await button('开始分析').and(page.locator(':enabled')).waitFor();
  await holdRechecks(['global-noaudio', 'global-long'], ['global-long']);
  await button('开始分析').click();
  await page.waitForFunction(() => window.submissions.length === 3);
  await page.evaluate(() => window.store.setState({ cloudAuth: { logged_in: true, user_id: 'other-owner', cloud_available: true } }));
  await page.evaluate(() => { window.releaseRechecks(); delete window.waitForRecheck; });
  await page.waitForFunction(() => window.notices.at(-1)?.message.includes('转录已提交，请用原账号查看结果。'));
  await page.evaluate(() => window.store.setState({ cloudAuth: { logged_in: true, user_id: 'test-owner', cloud_available: true } }));
  await dialog.getByText('完成 1，跳过 3，未完成 1，未提交 3', { exact: true }).waitFor();
  await assertSubmissions([
    ['video_shots_start', 'global-noaudio'], ['video_shots_start', 'global-long'], ['video_transcript_start', 'global-long'],
  ]);
  await closeBatch();

  await page.goto(`${base}scripts/fixtures/connected-collections/preview.html`);
  await page.waitForFunction(() => window.store && window.__TAURI_INTERNALS__?.invoke);
  await installMock({ available: true });
  await page.getByRole('button', { name: '全部文件夹素材', exact: true }).click();
  await selectMedia('全部类型');
  await openBatch();
  await dialog.getByText('文件夹内视频 · 素材目录', { exact: true }).waitFor();
  await closeBatch();
  await selectMedia('视频');
  await openBatch();
  await dialog.getByText('文件夹内视频 · 另一目录', { exact: true }).waitFor();
  assert.equal(await includeChildren.isChecked(), true);
  await checkQuote('shots');
  await dialog.getByText('本次可处理 1 个视频，跳过 0 个。', { exact: true }).waitFor();
  await closeByBackdrop();
  await page.locator('[data-collection-id="root"]').click();
  await openBatch();
  await dialog.getByText('文件夹内视频 · 另一目录 · 包含子文件夹 · 逐镜分析 · 转录口播', { exact: true }).waitFor();
  await button('返回选择方式').click();
  await includeChildren.uncheck();
  await checkQuote('shots');
  await dialog.getByRole('alert').getByText(/当前文件夹没有直属视频/).waitFor();
  await button('返回选择方式').click();
  await includeChildren.check();
  await checkQuote('shots');
  await dialog.getByRole('alert').getByText('当前文件夹及子文件夹中没有视频。', { exact: true }).waitFor();
  await closeBatch();
  await page.evaluate(() => {
    const video = window.entries.find(entry => entry.id === 'video-0');
    window.entries.push({ ...video, id: 'child-video-ref', folder_id: 'child', is_reference: true });
    window.changed();
  });
  await openBatch();
  await includeChildren.check();
  await checkQuote('transcript');
  await dialog.getByText('本次可处理 1 个视频，跳过 0 个。', { exact: true }).waitFor();
  await button('返回选择方式').click();
  assert.equal(await includeChildren.isChecked(), true);
  assert.equal(await speech.isChecked(), true);
  await closeBatch();
  await page.locator('[data-collection-id="second"]').click();
  await page.evaluate(() => {
    window.savedFolderTranscript = true;
    window.transcriptCapabilities = { available: false, credits: null, maxDurationMs: 7200000 };
  });
  const folderCard = id => page.locator(`[data-connection-entry="${id}"] .folder-media-card`);
  const connectedVideo = folderCard('video-0');
  await checkAnalysisMenu(connectedVideo, 'video-0', '文件夹视频现有文稿');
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
  const folderImage = folderCard('second-0');
  await checkSelectedBatches([connectedVideo, folderCard('video-ref'), folderCard('entry-video-1'), folderImage], ['video-0', 'video-1']);
  await page.evaluate(() => { window.transcriptStartGate = new Promise(resolve => { window.releaseTranscriptStart = resolve; }); });
  await folderImage.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '批量分析', exact: true }).click();
  await checkQuote('transcript');
  await button('开始转录').click();
  await dialog.getByText('正在并行处理 2 个素材：', { exact: true }).waitFor();
  await page.waitForFunction(() => window.submissions.length === 2);
  assert.equal(await button('后台运行').count(), 0);
  await closeByBackdrop();
  const selectionEntry = selectionBar().getByRole('button', { name: '分析', exact: true });
  await selectionEntry.getByText('0/2', { exact: true }).waitFor();
  await selectionEntry.click();
  await dialog.getByText('已选视频（2 个） · 0 / 2', { exact: true }).waitFor();
  await closeByBackdrop();
  await selectionBar().getByRole('button', { name: '取消选择', exact: true }).click();
  await openBatch();
  await dialog.getByText('已选视频（2 个） · 0 / 2', { exact: true }).waitFor();
  await button('停止剩余视频').click();
  await page.evaluate(() => window.releaseTranscriptStart());
  await dialog.getByText('完成 2，跳过 0，未完成 0', { exact: true }).waitFor();
  await assertSubmissions([['video_transcript_start', 'video-0'], ['video_transcript_start', 'video-1']]);
  await closeBatch();
  await page.evaluate(() => {
    window.entries = window.entries.map(entry => entry.id === 'video-ref' || entry.id === 'second-0'
      ? { ...entry, has_analysis: true, asset: { ...entry.asset, has_analysis: true } } : entry);
    window.changed();
  });
  await page.locator('[data-connection-entry="video-ref"] .folder-media-analyzed').waitFor();
  const refBadgeLayout = await page.locator('[data-connection-entry="video-ref"]').evaluate(container => {
    const an = container.querySelector('.folder-media-analyzed').getBoundingClientRect();
    const ref = container.querySelector('.library-reference-badge').getBoundingClientRect();
    return { anText: container.querySelector('.folder-media-analyzed').textContent, nonOverlapping: ref.left >= an.right };
  });
  assert.deepEqual(refBadgeLayout, { anText: '已分析', nonOverlapping: true });
  await page.locator('[data-connection-entry="second-0"] .folder-media-analyzed').waitFor();
  assert.equal(await page.locator('[data-connection-entry="video-0"] .folder-media-analyzed').count(), 0);
  await checkFastBatches();
  await checkAnalyzedCardBadges();
  console.log('PASS: fast and transcript selections, named preflight and segment progress, media setup, re-quote and stop guards');
  console.log('PASS: one analysis entry, explicit preflight, combined and transcript-only quotes, skipped videos, and background progress');
  console.log('PASS: concurrent paid submissions, three-video limit and immediate refill, re-quote guards, stopped and interrupted tasks, and scope cancellation');
  console.log('PASS: unified video detail in global, project and folder views, mixed selections, deduplicated references, top-left analyzed badges, and backdrop backgrounding');
} catch (error) {
  console.error(error);
  throw error;
} finally {
  await browser.close();
  await server.close();
}
