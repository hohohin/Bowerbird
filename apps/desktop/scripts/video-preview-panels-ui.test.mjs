import assert from 'node:assert/strict';
import { verifyShotPanel, verifyShotBoardDelivery } from './video-shots-ui.fixture.mjs';
import { mkdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from '../../html-renderer/node_modules/playwright/index.mjs';

process.chdir(fileURLToPath(new URL('../', import.meta.url)));
const entry = 'scripts/fixtures/canvas-reference/preview.html';
const directory = '.tmp/video-preview-panels';
await mkdir(directory, { recursive: true });
const ffmpeg = process.env.BOWERBIRD_FFMPEG_BINARY || resolve('../../Windows/.work/.tmp/video-integration/tools/local/ffmpeg.exe');
const encoders = execFileSync(ffmpeg, ['-hide_banner', '-encoders'], { encoding: 'utf8' });
const nativeEncoder = { win32: 'h264_mf', darwin: 'h264_videotoolbox' }[process.platform];
const encoder = [nativeEncoder, 'libopenh264', 'libx264'].find(name => name && encoders.split('\n').some(line => line.trim().split(/\s+/)[1] === name));
assert.ok(encoder, 'Fixture FFmpeg must support H.264');
for (const [name, color, duration = 2, rate = 25] of [['plain', 'lime'], ['generated', 'blue'], ['later', 'red'], ['h3', 'purple'], ['long', 'orange', 250, 1], ['repeat', 'cyan'], ['metered', 'gold']]) {
  execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=${color}:s=320x180:r=${rate}:d=${duration}`, '-c:v', encoder, '-pix_fmt', 'yuv420p', `${directory}/${name}.mp4`]);
}
const server = await createServer({ cacheDir: `${directory}/vite`, optimizeDeps: { entries: [entry] },
  server: { host: '127.0.0.1', port: 1676, strictPort: false, hmr: false, watch: null } });
await server.listen();
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
await page.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort());
const errors = [];
page.on('pageerror', error => errors.push(error.message));
try {
  await page.goto(server.resolvedUrls.local[0] + entry + '?source-library');
  await page.locator('[data-canvas-node-id="old"]').waitFor();
  await page.evaluate(path => {
    const videos = [
      { id: 'plain', name: '普通视频', source: 'imported' },
      { id: 'generated', name: '生成视频', source: 'generated', generation_session_id: 'video-session' },
      { id: 'h3', name: '本地视频', source: 'comfy-h3' },
      { id: 'long', name: '长视频', source: 'imported', duration: 250 },
      { id: 'repeat', name: '同账号第二条视频', source: 'imported' },
      { id: 'metered', name: '实际消耗视频', source: 'imported' },
    ].map(asset => ({ ext: 'mp4', width: 320, height: 180, duration: 2, ...asset, store_path: `/${path}/${asset.id}.mp4` }));
    const snapshot = window.snapshot();
    const base = snapshot.nodes.find(node => node.id === 'old');
    snapshot.nodes = videos.map((asset, index) => ({ ...base, id: `video-${asset.id}`, assetId: asset.id,
      x: 180 + index % 4 * 260, y: 165 + Math.floor(index / 4) * 180, width: 220, height: 128 }));
    snapshot.view = { ...snapshot.view, zoom: 1, panX: 0, panY: 0 };
    sessionStorage.setItem('reference-drafts', JSON.stringify(videos));
    sessionStorage.setItem('reference-fixture', JSON.stringify(snapshot));
  }, directory);
  await page.reload();
  await page.locator('[data-canvas-node-id="video-plain"]').waitFor();
  await page.evaluate(path => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const scrollIntoView = HTMLElement.prototype.scrollIntoView;
    window.previewTurns = [];
    window.store.setState({ cloudAuth: { logged_in: true, user_id: 'test-owner', cloud_available: true } });
    window.transcriptCapabilities = { available: true, credits: 7, maxDurationMs: 7200000 };
    const transcripts = {
      generated: { status: 'no_audio', text: '', utterances: [] },
      h3: { status: 'interrupted', text: '', utterances: [], cloudPending: true },
    };
    window.videoTranscripts = transcripts;
    window.visualAnalysisAvailable = false;
    window.previewTags = { plain: [{ name: '初始标签', source: 'auto', origin: 'local' }], metered: [] };
    let visualStarted = false;
    let meteredVisualStarted = false;
    HTMLElement.prototype.scrollIntoView = function (...args) {
      if (this.dataset.generationTurnKey) window.previewTurns.push(this.dataset.generationTurnKey);
      return scrollIntoView.apply(this, args);
    };
    window.__TAURI_INTERNALS__.invoke = (command, args = {}) => {
      if (command === 'video_shots_peek') {
        if (args.assetId === 'plain' && !window.previewShotPlan) return Promise.reject(new Error('Unexpected IPC: video_shots_peek'));
        return Promise.resolve(args.assetId === window.previewShotAsset ? structuredClone(window.previewShotPlan) : undefined);
      }
      if (args.assetId === window.previewShotAsset && window.previewShotPlan) {
        if (command === 'video_shots_get') return Promise.resolve(structuredClone(window.previewShotPlan));
        if (command === 'video_shots_progress') {
          if (args.sourceHash !== window.previewShotPlan.sourceHash) throw new Error('Wrong shot source hash');
          return Promise.resolve({ status: window.previewShotStatus, remaining: [], stopping: false, error: null });
        }
      }
      if (command === 'list_asset_tags' && Object.hasOwn(window.previewTags, args.assetId)) {
        return Promise.resolve(window.previewTags[args.assetId]);
      }
      if (!['generation_history', 'video_analysis_get', 'video_analysis_capabilities', 'video_analysis_quote', 'video_analysis_progress', 'video_analysis_start', 'video_text_tags_status', 'video_text_tags_start', 'video_transcript_capabilities', 'video_transcript_get', 'video_transcript_quote', 'video_transcript_start'].includes(command)) {
        return invoke(command, args);
      }
      window.calls.push({ command, args });
      if (command === 'video_analysis_get') return Promise.resolve(args.assetId === 'plain' ? { text: '窗边近景，暖色光线。' }
        : args.assetId === 'metered' && meteredVisualStarted ? { text: '长镜头横移。' } : null);
      if (command === 'video_analysis_capabilities') return Promise.resolve({ available: window.visualAnalysisAvailable });
      if (command === 'video_analysis_quote' && window.visualQuoteError) return Promise.reject(new Error(window.visualQuoteError));
      if (command === 'video_analysis_quote') return Promise.resolve({ durationMs: 2000, durationSeconds: 2,
        sourceHash: `version-${args.assetId}`, segmentCount: 1, credits: 5, chargeRequired: args.assetId !== 'plain', cloudPending: false, pricingVersion: 4,
        ...(args.assetId === 'metered' ? { credits: 1, billingMode: 'actual_token_1_6x', pricingVersion: 20261201 } : {}) });
      if (command === 'video_analysis_progress' && args.assetId === 'repeat' && !visualStarted) {
        return Promise.resolve({ status: 'interrupted', cloudPending: false, quoteRequired: true,
          segmentCount: 1, completedSegments: 0, error: '豆包未返回完整画面描述' });
      }
      if (command === 'video_analysis_progress') return Promise.resolve(visualStarted && args.assetId === 'repeat'
        ? { status: 'running', segmentCount: 3, completedSegments: 1 }
        : args.assetId === 'metered' && meteredVisualStarted ? { status: 'completed', segmentCount: 1, completedSegments: 1, actualMilli: 37 } : null);
      if (command === 'video_analysis_start') {
        visualStarted = true;
        if (args.assetId === 'metered') meteredVisualStarted = true;
        return Promise.resolve({ status: 'completed', segmentCount: 1, completedSegments: 1 });
      }
      if (command === 'video_text_tags_status') return Promise.resolve(args.assetId === 'metered'
        ? { available: true, hasTranscript: false, hasDescription: true, credits: 1, billingMode: 'actual_token_1_6x', pricingVersion: 20261201 }
        : { available: false, hasTranscript: false, hasDescription: false, credits: null });
      if (command === 'video_text_tags_start') {
        if (window.simulateTagReplyLost) return Promise.reject({ message: '视频打标签请求状态未确认，请按原请求重试', retrySameRequest: true });
        window.previewTags[args.assetId] = [{ name: '长镜头', source: 'auto', origin: 'local' }];
        return Promise.resolve({ appliedCount: 1, actualMilli: 9 });
      }
      if (command === 'video_transcript_capabilities') return window.transcriptCapabilities === 'offline'
        ? Promise.reject(new Error('connection refused')) : Promise.resolve(window.transcriptCapabilities);
      if (command === 'video_transcript_get') return Promise.resolve(transcripts[args.assetId] ?? null);
      if (command === 'video_transcript_quote') {
        const isLong = args.assetId === 'long';
        const noAudio = args.assetId === window.noAudioAsset;
        const quote = { sourceHash: `hash-${args.assetId}`, durationSeconds: isLong ? 250 : 2,
          chargeRequired: !noAudio, noAudio, cloudPending: false,
          ...(args.assetId === 'metered' ? { billingMode: 'actual_usage_1_6x', reserveCredits: 1, estimatedMilli: 15 } : {}) };
        if (window.holdQuote) return new Promise(resolve => { window.releaseQuote = () => resolve(quote); });
        return Promise.resolve(quote);
      }
      if (command === 'video_transcript_start') {
        if (args.assetId === 'metered') return Promise.resolve(transcripts.metered = {
          status: 'no_speech', text: '', utterances: [], actualMilli: 14,
        });
        if (window.noAudioAsset === args.assetId && args.expectedCredits == null) {
          return Promise.resolve(transcripts[args.assetId] = { status: 'no_audio', text: '', utterances: [] });
        }
        if (args.assetId === 'long') {
          if (args.quote && args.expectedCredits !== window.transcriptCapabilities.credits) {
            if (window.throwStalePrice) return Promise.reject(new Error('视频转录价格已变化，请重新核对报价'));
            transcripts.long = { status: 'interrupted', text: '', utterances: [], priceChanged: true };
            return Promise.resolve(transcripts.long);
          }
          transcripts.long = args.quote ? { status: 'running', text: '', utterances: [] }
            : { status: 'completed', text: '片尾的讲话。', utterances: [{ startMs: 235000, endMs: 236000, text: '片尾的讲话。' }] };
          return Promise.resolve(transcripts.long);
        }
        transcripts[args.assetId] = {
          status: ['plain', 'repeat'].includes(args.assetId) ? 'running' : 'no_speech', text: '', utterances: [],
          ...(args.assetId === 'plain' ? { stage: 'extracting', stageLabel: '正在提取音轨…', progressPercent: 37 } : {}),
        };
        return Promise.resolve(transcripts[args.assetId]);
      }
      const turn = (file, prompt) => ({ turn_key: file, media: 'video', provider: 'jimeng', prompt, images: [`/${path}/${file}.mp4`] });
      const turns = args.assetId === 'generated' ? [turn('generated', '所选视频的原提示词'), turn('later', '后续视频的提示词')]
        : args.assetId === 'h3' && args.includeLocalVideo ? [{ ...turn('h3', '本地 H3 原提交提示词'), provider: 'comfy-h3' }] : [];
      return Promise.resolve({ session_id: args.assetId === 'generated' ? 'video-session' : null, media: 'video', turns, references: [] });
    };
  }, directory);
  assert.deepEqual(await page.evaluate(async () => {
    const { userErrorMessage } = await import('/src/lib/userError.ts');
    return [
      'cloud: 连接未建立，请检查网络 [requestId=abc;elapsedMs=8]',
      'cloud: 读取云端画面分析任务失败 [requestId=abc;elapsedMs=8]（连接未建立）: error sending request [version=1;route=gateway/control;host=example.test]',
      'media: 应用未找到 ffprobe；已检查 PATH 和 BOWERBIRD_FFPROBE_BINARY',
      'media: BOWERBIRD_FFMPEG_BINARY 指定的 ffmpeg 路径不存在：D:/local/tools/ffmpeg.exe',
      '本机未检测到可用的 FFmpeg/ffprobe，暂时无法读取视频信息',
    ].map(message => userErrorMessage(message, '无法读取画面分析报价。'));
  }), [
    '连接未建立，请检查网络', '读取云端画面分析任务失败（连接未建立）',
    '视频处理组件暂未就绪，请检查网络后重试。', '视频处理组件暂未就绪，请检查网络后重试。',
    '视频处理组件暂未就绪，请检查网络后重试。',
  ]);
  const modal = page.getByRole('dialog', { name: '视频与生成记录预览', exact: true });
  const workspace = page.getByRole('dialog', { name: '视频分析工作区', exact: true });
  const detail = modal.getByRole('region', { name: '视频详情', exact: true });
  const cloudTags = detail.getByRole('region', { name: '云端打标签', exact: true });
  const assignedTag = name => detail.getByRole('button', { name: `移除标签 ${name}`, exact: true });
  const assertSingleDetailCards = async stage => {
    assert.equal(await detail.locator('.asset-tags').count(), 1, `${stage}: 标签卡片`);
    assert.equal(await detail.getByRole('button', { name: '添加标签', exact: true }).count(), 1, `${stage}: 添加标签按钮`);
    assert.equal(await cloudTags.count(), 1, `${stage}: 云端打标签区域`);
    assert.equal(await detail.locator('.asset-detail-card').filter({
      has: page.getByText('来源', { exact: true }),
    }).count(), 1, `${stage}: 来源卡片`);
  };
  const refreshDetailTags = async (assetId, name) => {
    await page.evaluate(({ assetId, name }) => {
      window.previewTags[assetId] = [...window.previewTags[assetId], { name, source: 'auto', origin: 'local' }];
      window.emitFixtureEvent('library://assets-changed', { assetTagIds: [assetId] });
    }, { assetId, name });
    await assignedTag(name).first().waitFor();
    await assertSingleDetailCards(`${assetId} after tag refresh`);
  };
  const history = modal.getByRole('region', { name: '生成记录', exact: true });
  const transcript = workspace.getByRole('region', { name: '转录区', exact: true });
  const analysis = workspace.getByRole('region', { name: '分析区', exact: true });
  const player = modal.getByRole('region', { name: '视频播放器' });
  const media = modal.getByRole('region', { name: '播放视频', exact: true });
  const enterAnalysis = async () => {
    await modal.locator('.creation-image-preview-hud').getByRole('button', { name: '打开视频分析', exact: true }).click();
    await workspace.waitFor();
    await transcript.getByRole('heading', { name: '口播转录', exact: true }).waitFor();
    await analysis.getByRole('heading', { name: '画面分析', exact: true }).waitFor();
    assert.equal(await workspace.getByRole('group', { name: '视频分析视图', exact: true }).count(), 0);
  };
  const capabilityCount = () => page.evaluate(() => window.calls.filter(call => call.command === 'video_transcript_capabilities').length);
  const open = async (id, enter = true) => {
    await page.locator(`[data-canvas-node-id="video-${id}"]`).click();
    await modal.waitFor();
    await detail.waitFor();
    assert.equal(await detail.locator('video').count(), 0);
    assert.equal(await player.count(), 1);
    if (enter) await enterAnalysis();
  };
  const close = async () => {
    if (await workspace.isVisible()) {
      await workspace.getByRole('button', { name: '关闭视频分析', exact: true }).click();
      await workspace.waitFor({ state: 'hidden' });
    } else {
      await page.keyboard.press('Escape');
      await modal.waitFor({ state: 'hidden' });
    }
  };
  await open('plain', false);
  await detail.getByText('转录 · 7 Bcoin', { exact: true }).waitFor();
  await cloudTags.getByText('先转录文稿或生成画面描述。', { exact: true }).first().waitFor();
  await assignedTag('初始标签').first().waitFor();
  await assertSingleDetailCards('plain after initial loads');
  await refreshDetailTags('plain', '普通视频刷新标签');
  assert.equal(await history.count(), 0);
  const plainStage = await media.boundingBox();
  assert.ok((await detail.boundingBox()).x > plainStage.x, 'ordinary video keeps details on the right');
  const previewEntry = detail.getByRole('region', { name: '视频分析', exact: true });
  await previewEntry.getByRole('button', { name: '分析', exact: true }).waitFor();
  await previewEntry.getByText('转录 · 7 Bcoin', { exact: true }).waitFor();
  assert.equal(await modal.getByRole('searchbox', { name: '搜索文稿', exact: true }).count(), 0);
  assert.deepEqual(await page.evaluate(() => window.calls.filter(call => call.command.startsWith('video_transcript')).map(call => call.command)),
    ['video_transcript_capabilities', 'video_transcript_get']);
  assert.equal(await page.evaluate(() => window.calls.some(call => call.command === 'video_analysis_get')), false);
  await page.waitForFunction(() => document.querySelector('.creation-image-preview video')?.readyState >= 2);
  assert.equal(await player.evaluate(element => element === document.activeElement), true, 'opening focuses the video controls');
  await page.keyboard.press('Space');
  await page.waitForFunction(() => !document.querySelector('.creation-image-preview video').paused);
  await page.keyboard.press('Space');
  await page.waitForFunction(() => document.querySelector('.creation-image-preview video').paused);
  await player.getByRole('button', { name: '全屏', exact: true }).click();
  await page.waitForFunction(() => document.fullscreenElement?.matches('.video-player'));
  await page.keyboard.press('Escape');
  assert.equal(await modal.isVisible(), true, 'Escape from fullscreen keeps the preview open');
  if (await player.getByRole('button', { name: '退出全屏' }).isVisible()) await player.getByRole('button', { name: '退出全屏' }).click();
  const exportFrame = player.getByRole('button', { name: '导出帧' });
  const exportMenu = modal.getByRole('menu', { name: '导出帧' });
  const assertAnchored = () => page.waitForFunction(() => {
    const trigger = document.querySelector('.creation-image-preview button[aria-expanded="true"][aria-haspopup="menu"]');
    const menu = document.querySelector('.creation-image-preview .video-export-popup');
    if (!trigger || !menu) return false;
    const button = trigger.getBoundingClientRect(), popup = menu.getBoundingClientRect();
    const left = Math.max(8, Math.min(button.left, innerWidth - popup.width - 8));
    return Math.abs(popup.left - left) <= 1 &&
      (Math.abs(popup.top - button.bottom - 4) <= 1 || Math.abs(button.top - popup.bottom - 4) <= 1) &&
      popup.top >= 7 && popup.bottom <= innerHeight - 7;
  }, null, { timeout: 3000 });
  await exportFrame.click();
  await exportMenu.waitFor();
  await assertAnchored();
  await page.setViewportSize({ width: 1100, height: 700 });
  await assertAnchored();
  await page.keyboard.press('Escape');
  await exportMenu.waitFor({ state: 'hidden' });
  assert.equal(await exportFrame.evaluate(element => document.activeElement === element), true);
  await page.setViewportSize({ width: 1400, height: 900 });
  await exportFrame.click();
  await page.getByRole('menuitem', { name: '添加该帧到画板' }).click();
  await page.waitForFunction(() => window.calls.some(call => call.command === 'import_image_bytes'
    && call.args.videoFrame?.sourcePath.endsWith('/plain.mp4')));
  await page.waitForFunction(() => !document.fullscreenElement && !document.querySelector('.video-export-popup'));
  await detail.getByRole('region', { name: '视频分析', exact: true }).getByRole('button', { name: '分析', exact: true }).click();
  await transcript.getByRole('button', { name: '转录 · 7 Bcoin', exact: true }).waitFor();
  const visualDescription = analysis.getByRole('region', { name: '画面描述', exact: true });
  await visualDescription.getByText('窗边近景，暖色光线。', { exact: true }).waitFor();
  assert.ok(await page.evaluate(() => window.calls.some(call => call.command === 'video_analysis_get' && call.args.assetId === 'plain')));
  const quote = transcript.getByRole('button', { name: '转录 · 7 Bcoin', exact: true });
  await quote.waitFor();
  assert.equal(await transcript.getByText('发送至 Bowerbird Cloud', { exact: false }).count(), 0);
  assert.equal(await page.evaluate(() => window.calls.some(call => call.command === 'video_transcript_quote' || call.command === 'video_transcript_start')), false);
  assert.equal(await page.evaluate(() => window.calls.filter(call => call.command === 'video_transcript_capabilities').length), 1);
  await page.evaluate(() => { window.holdQuote = true; });
  await quote.click();
  await page.waitForFunction(() => window.releaseQuote);
  await close();
  await open('plain');
  await transcript.getByText('正在提交转录任务…', { exact: true }).waitFor();
  await page.evaluate(() => { window.holdQuote = false; window.releaseQuote(); window.releaseQuote = null; });
  const extracting = transcript.getByText('正在提取音轨…', { exact: true });
  const progress = transcript.getByRole('progressbar', { name: '转录进度' });
  await extracting.waitFor();
  assert.equal(await progress.getAttribute('aria-valuenow'), '37');
  assert.equal(await progress.locator('.media-progress-bar-fill').count(), 1);
  assert.deepEqual(await page.evaluate(() => window.calls.filter(call => call.command === 'video_transcript_quote')
    .map(call => call.args.assetId)), ['plain']);
  await close();
  await open('plain');
  await extracting.waitFor();
  assert.equal(await progress.getAttribute('aria-valuenow'), '37');
  await transcript.getByText('37%', { exact: true }).waitFor();
  await transcript.getByText('关闭窗口后任务会在后台继续，可随时回来查看。', { exact: true }).waitFor();
  assert.equal(await transcript.getByText('暂无转录文稿', { exact: true }).count(), 0);
  assert.deepEqual(await page.evaluate(() => window.calls.filter(call => call.command === 'video_transcript_start')
    .map(call => call.args)), [{ assetId: 'plain', expectedUserId: 'test-owner', expectedCredits: 7, quote: { sourceHash: 'hash-plain' } }]);
  await page.evaluate(() => {
    window.videoTranscripts.plain = { status: 'completed', text: '第一句。\n第二句。', utterances: [
      { startMs: 100, endMs: 1000, text: '第一句。' },
      { startMs: 1250, endMs: 1800, text: '第二句。' },
    ] };
  });
  await transcript.getByText('第二句。', { exact: true }).waitFor();
  await transcript.getByRole('searchbox', { name: '搜索文稿' }).fill('第二句');
  assert.equal(await transcript.getByText('第一句。', { exact: true }).count(), 0);
  const jump = transcript.getByRole('button', { name: '跳转至 0:01.250' });
  await jump.focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => Math.abs(document.querySelector('.creation-image-preview video').currentTime - 1.25) < 0.025);
  await close();

  const repeatBoundary = await page.evaluate(() => window.calls.length);
  await page.evaluate(() => {
    window.visualAnalysisAvailable = true;
    window.visualQuoteError = 'cloud: 读取画面分析服务失败，请检查网络 [requestId=fixture;elapsedMs=42]';
  });
  await open('repeat', false);
  const repeatEntry = detail.getByRole('region', { name: '视频分析', exact: true });
  await repeatEntry.getByText('转录 · 7 Bcoin', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(start => window.calls.slice(start)
    .filter(call => call.command.startsWith('video_transcript')).map(call => call.command), repeatBoundary), ['video_transcript_capabilities', 'video_transcript_get']);
  assert.equal(await page.evaluate(start => window.calls.slice(start).some(call => call.command === 'video_analysis_quote'), repeatBoundary), false);
  await repeatEntry.getByRole('button', { name: '分析', exact: true }).click();
  await workspace.getByText('读取画面分析服务失败，请检查网络', { exact: true }).waitFor();
  await page.evaluate(() => { window.visualQuoteError = null; });
  await workspace.getByRole('button', { name: '刷新状态', exact: true }).click();
  const retryVisual = workspace.getByRole('button', { name: /开始画面分析/ });
  await retryVisual.waitFor();
  await workspace.getByRole('alert').filter({ hasText: '豆包未返回完整画面描述' }).waitFor();
  await retryVisual.click();
  const confirmVisual = page.getByRole('dialog', { name: '确认画面分析', exact: true });
  await confirmVisual.getByRole('button', { name: '确认', exact: true }).click();
  const visualProgress = workspace.getByRole('progressbar', { name: '画面分析分段进度' });
  await visualProgress.waitFor();
  assert.equal(await visualProgress.getAttribute('aria-valuenow'), '1');
  assert.equal(await visualProgress.getAttribute('aria-valuemax'), '3');
  assert.equal(await visualProgress.locator('.media-progress-bar-fill').count(), 1);
  assert.deepEqual(await page.evaluate(() => window.calls.find(call => call.command === 'video_analysis_start')?.args),
    { assetId: 'repeat', expectedUserId: 'test-owner', expectedCredits: 5, expectedSourceHash: 'version-repeat', expectedPricingVersion: 4 });
  const repeatQuote = transcript.getByRole('button', { name: '转录 · 7 Bcoin', exact: true });
  await repeatQuote.waitFor();
  assert.equal(await page.evaluate(start => window.calls.slice(start).some(call =>
    call.command === 'video_transcript_quote' || call.command === 'video_transcript_start'), repeatBoundary), false);
  await repeatQuote.click();
  await transcript.getByText('正在转录，关闭窗口后可回来查看。', { exact: true }).waitFor();
  await page.evaluate(() => {
    window.videoTranscripts.repeat = { status: 'completed', text: '同账号第二条文稿。', utterances: [
      { startMs: 100, endMs: 1000, text: '同账号第二条文稿。' },
    ] };
  });
  await transcript.getByText('同账号第二条文稿。', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.calls.filter(call => call.command === 'video_transcript_start').map(call => call.args)), [
    { assetId: 'plain', expectedUserId: 'test-owner', expectedCredits: 7, quote: { sourceHash: 'hash-plain' } },
    { assetId: 'repeat', expectedUserId: 'test-owner', expectedCredits: 7, quote: { sourceHash: 'hash-repeat' } },
  ]);
  await close();
  await open('plain');
  await transcript.getByText('第二句。', { exact: true }).waitFor();
  await close();

  await page.evaluate(() => {
    window.transcriptCapabilities = { available: true, credits: 26, maxDurationMs: 7200000,
      billingMode: 'actual_usage_1_6x', milliPerHour: 25600, ceilingCreditsPerHour: 26 };
    window.simulateTagReplyLost = true;
  });
  await open('metered', false);
  await detail.getByText('转录 · 1 Bcoin', { exact: true }).waitFor();
  const tagConfirmation = page.getByRole('dialog', { name: '确认云端打标签' });
  const tagButton = cloudTags.getByRole('button', { name: '云端打标签 · 1 Bcoin' });
  await tagButton.first().waitFor();
  await assertSingleDetailCards('metered after initial loads');
  await tagButton.click();
  await tagConfirmation.getByText('按实际 Token 消耗结算 · 1 Bcoin').waitFor();
  await tagConfirmation.getByRole('button', { name: '确认', exact: true }).click();
  await cloudTags.getByRole('alert').waitFor();
  await assertSingleDetailCards('metered after cloud tag error');
  await page.evaluate(() => { window.simulateTagReplyLost = false; });
  await tagButton.click();
  await tagConfirmation.getByRole('button', { name: '确认', exact: true }).click();
  await cloudTags.getByRole('status').getByText('已应用 1 个标签 · 实际扣除 0.009 Bcoin').waitFor();
  await assignedTag('长镜头').first().waitFor();
  await assertSingleDetailCards('metered after applying cloud tags');
  await refreshDetailTags('metered', '实际消耗视频刷新标签');
  const tagCalls = await page.evaluate(() => window.calls.filter(call => call.command === 'video_text_tags_start').map(call => call.args));
  assert.equal(tagCalls.length, 2);
  assert.equal(tagCalls[0].pricingVersion, 20261201);
  assert.equal(tagCalls[0].expectedCredits, 1);
  assert.equal(tagCalls[0].requestId, tagCalls[1].requestId);
  await detail.getByRole('region', { name: '视频分析', exact: true }).getByRole('button', { name: '分析', exact: true }).click();
  await workspace.getByRole('button', { name: '开始画面分析 · 1 Bcoin', exact: true }).click();
  await confirmVisual.getByText('按实际 Token 消耗结算 · 1 Bcoin').waitFor();
  await confirmVisual.getByRole('button', { name: '确认', exact: true }).click();
  await workspace.getByText('实际扣除 0.037 Bcoin', { exact: true }).waitFor();
  await transcript.getByText('按实际音轨时长结算 · 预计 0.015 Bcoin').waitFor();
  await transcript.getByRole('button', { name: '转录 · 1 Bcoin' }).click();
  await transcript.getByText('实际扣除 0.014 Bcoin', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.calls.find(call => call.command === 'video_transcript_start' && call.args.assetId === 'metered').args.expectedCredits), 1);
  await close();
  await page.evaluate(() => { window.transcriptCapabilities = { available: true, credits: 7, maxDurationMs: 7200000 }; });
  console.log('PASS: video billing quotes, exact debits, label refresh and original request retry');

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.evaluate(() => { window.visualAnalysisAvailable = false; });
  await open('generated', false);
  await history.waitFor();
  await history.locator('[data-generation-turn-key="generated"]').getByText('所选视频的原提示词').waitFor();
  await history.locator('[data-generation-turn-key="later"]').getByText('后续视频的提示词').waitFor();
  await page.waitForFunction(() => window.previewTurns.at(-1) === 'generated');
  const center = await player.boundingBox();
  const generatedStage = await media.boundingBox();
  assert.deepEqual([generatedStage.x, generatedStage.width], [plainStage.x, plainStage.width], 'generation history does not move the middle column');
  assert.ok((await history.boundingBox()).x < center.x, 'generation record is to the left of the video');
  assert.ok((await detail.boundingBox()).x > center.x, 'video details are to the right of the video');
  assert.equal(await history.getByRole('button', { name: /在画布(展开|固定)生成卡/ }).count(), 0);
  assert.deepEqual(await modal.locator('.creation-image-preview-image-foot button[aria-pressed]').evaluateAll(buttons => buttons.map(button => button.ariaLabel)),
    ['收起生成记录', '收起视频详情'], 'left and right HUD toggles follow the panel order');
  await modal.locator('.creation-image-preview-conversation').evaluateAll(panels =>
    Promise.allSettled(panels.flatMap(panel => panel.getAnimations().map(animation => animation.finished))));
  for (const theme of ['dark', 'light']) {
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    await page.screenshot({ path: `${directory}/preview-${theme}.png` });
  }
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  await enterAnalysis();
  await transcript.getByText('此视频没有音轨。', { exact: true }).waitFor();
  await history.waitFor({ state: 'hidden' });
  const replicationEntry = workspace.getByRole('region', { name: '逐镜复刻', exact: true });
  await replicationEntry.getByRole('button', { name: '打开逐镜复刻' }).waitFor();
  const unavailableDescription = workspace.locator('.video-description-status');
  await unavailableDescription.getByText('服务暂未开放', { exact: true }).waitFor();
  assert.ok((await unavailableDescription.boundingBox()).y < (await replicationEntry.boundingBox()).y);
  await page.evaluate(() => {
    window.previewShotAsset = 'generated';
    delete window.videoTranscripts.generated;
    window.previewShotStatus = 'running';
    window.previewShotPlan = {
      sourceHash: 'saved-hash', revision: 1, durationMs: 2000, threshold: 0.35, hardCutsDetected: true,
      cuts: [{ at: 1000, kind: 'scene' }], selected: [], results: {}, canUndo: false, undoCuts: null,
      facts: { '1000-2000': { shot_size: '近景', camera_motion: '推', scene: '站台', subjects: ['旅客'], mood: ['期待'] } },
    };
    window.emitFixtureEvent('library://video-shots-updated', { assetId: 'generated' });
  });
  const summary = analysis.getByRole('region', { name: '逐镜画面分析' });
  await summary.getByText('正在分析镜头…').waitFor();
  await page.evaluate(() => {
    window.previewShotPlan.results['1000-2000'] = ['镜头推向候车的旅客。', '首帧提示', '运镜提示'];
    window.previewShotStatus = 'completed';
  });
  await summary.getByRole('heading', { name: '逐镜画面分析 · 已分析 1 / 2 镜' }).waitFor();
  await summary.getByText('镜头推向候车的旅客。', { exact: true }).waitFor();
  for (const fact of ['近景', '推', '站台', '旅客', '期待']) await summary.locator('.video-shot-facts').getByText(fact, { exact: true }).waitFor();
  assert.equal(await analysis.getByText('服务暂未开放', { exact: true }).count(), 0);
  await summary.getByRole('button', { name: '跳转至 0:01.000' }).click();
  await page.waitForFunction(() => Math.abs(document.querySelector('.is-video-analysis video').currentTime - 1) < 0.025);
  const openReplication = replicationEntry.getByRole('button', { name: '打开逐镜复刻' });
  const replication = workspace.getByRole('region', { name: '复刻', exact: true });
  const workspaceTitle = workspace.getByRole('heading', { name: '视频分析', exact: true });
  for (const back of ['Escape', '返回分析', '转录文稿']) {
    await openReplication.click();
    await replication.getByRole('slider', { name: '复刻播放头' }).waitFor();
    const returnButton = replication.getByRole('button', { name: '返回分析', exact: true });
    await returnButton.focus();
    if (back === 'Escape') await page.keyboard.press(back);
    else await replication.getByRole('button', { name: back, exact: true }).click();
    await summary.waitFor();
    const focus = back === '转录文稿' ? transcript.getByRole('heading') : workspaceTitle;
    assert.ok(await focus.evaluate(el => el === document.activeElement));
    if (back !== '转录文稿') assert.equal(await workspace.locator('.video-analysis-panel').evaluate(el => el.scrollTop), 0);
  }
  assert.equal(await workspace.getByRole('region', { name: '画面描述操作' }).count(), 0);
  assert.equal(await page.evaluate(() => window.calls.some(call =>
    ['video_analysis_quote', 'video_analysis_start'].includes(call.command) && call.args.assetId === 'generated')), false);
  await workspace.getByRole('button', { name: '返回视频预览', exact: true }).click();
  await detail.getByText('已分析 1/2 镜', { exact: true }).waitFor();
  await history.getByText('所选视频的原提示词').waitFor();
  await modal.getByRole('button', { name: '收起生成记录面板' }).click();
  await history.waitFor({ state: 'hidden' });
  assert.deepEqual(await player.boundingBox(), center, 'closing either panel preserves the player geometry');
  await modal.getByRole('button', { name: '显示生成记录' }).click();
  await history.waitFor();
  await close();

  await page.evaluate(() => { window.transcriptCapabilities = { available: false, credits: null, maxDurationMs: 7200000 }; });
  await open('h3', false);
  await history.getByText('本地 H3 原提交提示词').waitFor();
  assert.equal(await page.evaluate(() => window.calls.some(call => call.command === 'generation_history'
    && call.args.assetId === 'h3' && call.args.includeLocalVideo === true)), true);
  await enterAnalysis();
  await transcript.getByRole('button', { name: '恢复原任务', exact: true }).click();
  await transcript.getByText('未识别到语音。', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.calls.find(call => call.command === 'video_transcript_start'
    && call.args.assetId === 'h3')?.args), { assetId: 'h3', expectedUserId: 'test-owner', expectedCredits: undefined, quote: undefined });
  await close();

  await open('long', false);
  const previewAnalysis = detail.getByRole('region', { name: '视频分析', exact: true });
  await previewAnalysis.getByText('转录服务暂不可用', { exact: true }).waitFor();
  const unavailableCount = await capabilityCount();
  await page.evaluate(() => { window.transcriptCapabilities = { available: true, credits: 1, maxDurationMs: 7200000 }; });
  await previewAnalysis.getByRole('button', { name: '分析', exact: true }).click();
  const availablePrice = '转录 · 1 Bcoin';
  await workspace.getByRole('button', { name: '返回视频预览', exact: true }).click();
  await previewAnalysis.getByText(availablePrice, { exact: true }).waitFor();
  await enterAnalysis();
  await transcript.getByRole('button', { name: availablePrice, exact: true }).waitFor();
  assert.equal(await capabilityCount(), unavailableCount + 1);
  assert.equal(await page.evaluate(() => window.calls.some(call => ['video_transcript_quote', 'video_transcript_start'].includes(call.command)
    && call.args.assetId === 'long')), false);
  await close();

  await page.evaluate(() => { window.transcriptCapabilities = { available: false, credits: null, maxDurationMs: 7200000 }; });
  await open('long');
  await transcript.getByText('视频转录服务暂不可用。', { exact: true }).waitFor();
  const beforeManualRefresh = await capabilityCount();
  await transcript.getByRole('button', { name: '刷新服务状态', exact: true }).click();
  await transcript.getByText('视频转录服务暂不可用。', { exact: true }).waitFor();
  assert.equal(await capabilityCount(), beforeManualRefresh + 1);
  await page.evaluate(() => { window.store.setState({ cloudAuth: { logged_in: false, user_id: null, cloud_available: true } }); });
  await transcript.getByText('请先登录 Bowerbird 账号。', { exact: true }).waitFor();
  await page.evaluate(() => {
    window.transcriptCapabilities = 'offline';
    window.store.setState({ cloudAuth: { logged_in: true, user_id: 'test-owner', cloud_available: true } });
  });
  await transcript.getByText('暂时无法连接转录服务。', { exact: true }).waitFor();
  await page.evaluate(() => { window.transcriptCapabilities = { available: true, credits: 7, maxDurationMs: 100000 }; });
  await transcript.getByRole('button', { name: '刷新服务状态', exact: true }).click();
  await transcript.getByText('视频时长超过转录上限，请先裁剪后重试。', { exact: true }).waitFor();
  await close();

  await open('plain');
  await transcript.getByText('第二句。', { exact: true }).waitFor();
  await close();

  await page.evaluate(() => { window.transcriptCapabilities = { available: true, credits: 7, maxDurationMs: 7200000 }; });
  await open('long');
  await quote.waitFor();
  await page.evaluate(() => {
    window.store.setState({ cloudEntitlement: { user_id: 'test-owner', tier: 'free', offline_state: 'fresh',
      balances: { daily: 0, sub: 0, topup: 0 }, policy: {}, recent_transactions: [], generation_services: [] } });
  });
  await transcript.getByText('可用积分不足，请补充积分后继续。', { exact: true }).waitFor();
  assert.equal(await quote.isEnabled(), false);
  await page.evaluate(() => { window.store.setState({ cloudEntitlement: null }); });
  await page.evaluate(() => { window.noAudioAsset = 'long'; });
  await quote.click();
  await transcript.getByText('此视频没有音轨。', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.calls.filter(call => call.command === 'video_transcript_start' && call.args.assetId === 'long').length), 1);
  await page.evaluate(() => { window.noAudioAsset = null; delete window.videoTranscripts.long; });
  await close();

  await open('long');
  await quote.waitFor();
  await page.evaluate(() => { window.holdQuote = true; });
  await quote.click();
  await page.waitForFunction(() => window.releaseQuote);
  await page.evaluate(() => {
    window.store.setState({ cloudAuth: { logged_in: true, user_id: 'other-owner', cloud_available: true } });
    window.holdQuote = false;
    window.releaseQuote();
  });
  await quote.waitFor();
  assert.equal(await page.evaluate(() => window.calls.filter(call => call.command === 'video_transcript_start' && call.args.assetId === 'long').length), 1);
  await page.evaluate(() => {
    window.store.setState({ cloudAuth: { logged_in: true, user_id: 'test-owner', cloud_available: true } });
  });
  await quote.waitFor();
  await page.evaluate(() => { window.transcriptCapabilities = { available: true, credits: 8, maxDurationMs: 7200000 }; });
  await quote.click();
  await transcript.getByText('转录价格已变化，请确认新价格。', { exact: true }).waitFor();
  const revisedPrice = transcript.getByRole('button', { name: '转录 · 8 Bcoin', exact: true });
  await revisedPrice.waitFor();
  assert.equal(await page.evaluate(() => window.calls.filter(call => call.command === 'video_transcript_start'
    && call.args.assetId === 'long').length), 2, 'a refreshed price does not auto-submit');
  await page.evaluate(() => {
    window.transcriptCapabilities = { available: true, credits: 9, maxDurationMs: 7200000 };
    window.throwStalePrice = true;
  });
  await revisedPrice.click();
  const finalPrice = transcript.getByRole('button', { name: '转录 · 9 Bcoin', exact: true });
  await finalPrice.waitFor();
  assert.equal(await page.evaluate(() => window.calls.filter(call => call.command === 'video_transcript_start'
    && call.args.assetId === 'long').length), 3, 'an IPC price error refreshes the visible price without auto-submit');
  await finalPrice.click();
  await transcript.getByText('正在转录，关闭窗口后可回来查看。', { exact: true }).waitFor();
  await page.evaluate(() => {
    window.videoTranscripts.long = { status: 'interrupted', text: '', utterances: [], cloudPending: true };
    window.transcriptCapabilities = { available: false, credits: null, maxDurationMs: 7200000 };
  });
  await transcript.getByRole('button', { name: '恢复原任务', exact: true }).click();
  await transcript.getByText('片尾的讲话。', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.calls.filter(call => call.command === 'video_transcript_start' && call.args.assetId === 'long').map(call => call.args)), [
    { assetId: 'long', expectedUserId: 'test-owner', expectedCredits: undefined, quote: { sourceHash: 'hash-long' } },
    { assetId: 'long', expectedUserId: 'test-owner', expectedCredits: 7, quote: { sourceHash: 'hash-long' } },
    { assetId: 'long', expectedUserId: 'test-owner', expectedCredits: 8, quote: { sourceHash: 'hash-long' } },
    { assetId: 'long', expectedUserId: 'test-owner', expectedCredits: 9, quote: { sourceHash: 'hash-long' } },
    { assetId: 'long', expectedUserId: 'test-owner', expectedCredits: undefined, quote: undefined },
  ]);
  await transcript.getByRole('button', { name: '跳转至 3:55.000' }).click();
  await page.waitForFunction(() => Math.abs(document.querySelector('.creation-image-preview video').currentTime - 235) < 0.025);
  await close();

  await page.evaluate(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const line = { startMs: 350, endMs: 1700, text: '刚刚。' };
    const legacy = { status: 'completed', text: line.text, canRefreshTiming: true, utterances: [line] };
    const enriched = { status: 'completed', text: line.text, utterances: [
      { ...line, words: [
          { startMs: 450, endMs: 600, text: '刚' },
          { startMs: 1250, endMs: 1520, text: '刚' },
      ] },
    ] };
    window.timingCalls = [];
    window.__TAURI_INTERNALS__.invoke = (command, args) => {
      if (command.startsWith('video_transcript')) window.timingCalls.push({ command, args });
      if (command === 'video_transcript_get' && args.assetId === 'plain') return Promise.resolve({
        ...legacy, canRefreshTiming: window.store.getState().cloudAuth?.user_id === 'test-owner',
      });
      if (command === 'video_transcript_capabilities') return Promise.resolve({ available: false, reason: 'pilot_exhausted', credits: null });
      if (command === 'video_transcript_refresh_timing') {
        if (window.rejectTimingRefresh) return Promise.reject(new Error('原任务结果暂时无法读取'));
        return new Promise(resolve => { window.releaseTimingRefresh = () => resolve(enriched); });
      }
      return invoke(command, args);
    };
    window.store.setState({ cloudAuth: { logged_in: true, user_id: 'test-owner', cloud_available: true } });
  });
  await open('plain', false);
  const analysisEntry = detail.getByRole('region', { name: '视频分析', exact: true });
  assert.equal(await analysisEntry.getByRole('button').count(), 1);
  await analysisEntry.getByText('已转录', { exact: true }).waitFor();
  await page.evaluate(() => {
    window.previewShotAsset = 'plain';
    window.emitFixtureEvent('library://assets-changed', { assetIds: ['plain'] });
  });
  await analysisEntry.getByText('已转录 · 已分析 1/2 镜', { exact: true }).waitFor();
  assert.equal(await detail.getByText('反推', { exact: true }).count(), 0);
  assert.equal(await detail.getByRole('searchbox', { name: '搜索文稿', exact: true }).count(), 0);
  assert.deepEqual(await page.evaluate(() => window.timingCalls.map(call => call.command)), ['video_transcript_capabilities', 'video_transcript_get']);
  await analysisEntry.getByRole('button', { name: '分析', exact: true }).click();
  await workspace.getByRole('button', { name: '打开逐镜复刻', exact: true }).waitFor();
  await transcript.getByRole('searchbox', { name: '搜索文稿', exact: true }).waitFor();
  await transcript.getByText('这份文稿只有句级时间，点击句首时间跳转。', { exact: true }).waitFor();
  await transcript.getByText('刚刚。', { exact: true }).waitFor();
  const box = await transcript.boundingBox();
  const videoBox = await workspace.getByRole('region', { name: '视频播放器', exact: true }).boundingBox();
  assert.ok(box.width >= 560 && videoBox.x + videoBox.width <= box.x, 'roomy transcript beside the same workspace video');
  const repair = transcript.getByRole('button', { name: '补齐字级时间', exact: true });
  await repair.waitFor();
  await page.evaluate(() => { window.store.setState({ cloudAuth: { logged_in: true, user_id: 'other-user', cloud_available: true } }); });
  await repair.waitFor({ state: 'hidden' });
  assert.equal(await transcript.getByText('刚刚。', { exact: true }).isVisible(), true);
  await page.evaluate(() => {
    window.rejectTimingRefresh = true;
    window.store.setState({ cloudAuth: { logged_in: true, user_id: 'test-owner', cloud_available: true } });
  });
  await repair.click();
  await transcript.getByRole('alert').waitFor();
  assert.equal(await transcript.getByText('刚刚。', { exact: true }).isVisible(), true);
  await page.evaluate(() => { window.rejectTimingRefresh = false; });
  await repair.click();
  await transcript.getByText('正在补齐字级时间…', { exact: true }).waitFor();
  assert.equal(await transcript.getByText('刚刚。', { exact: true }).count(), 1, 'existing text remains readable during repair');
  assert.deepEqual(await page.evaluate(() => window.timingCalls.filter(({ command }) => command === 'video_transcript_refresh_timing')), [
    { command: 'video_transcript_refresh_timing', args: { assetId: 'plain', expectedUserId: 'test-owner' } },
    { command: 'video_transcript_refresh_timing', args: { assetId: 'plain', expectedUserId: 'test-owner' } },
  ]);
  assert.equal(await page.evaluate(() => window.timingCalls.some(({ command }) => ['video_transcript_quote', 'video_transcript_start'].includes(command))), false);
  await page.evaluate(() => window.releaseTimingRefresh());
  await transcript.getByRole('button', { name: '跳转至 0:00.450 · 刚', exact: true }).click();
  await page.waitForFunction(() => Math.abs(document.querySelector('.is-video-analysis video')?.currentTime - 0.45) < 0.025);
  await transcript.getByRole('button', { name: '跳转至 0:01.250 · 刚', exact: true }).click();
  await page.waitForFunction(() => Math.abs(document.querySelector('.is-video-analysis video')?.currentTime - 1.25) < 0.025);
  await page.screenshot({ path: `${directory}/analysis-workspace.png` });
  await page.setViewportSize({ width: 800, height: 800 });
  await workspace.getByRole('searchbox', { name: '搜索文稿', exact: true }).waitFor();
  const narrowTranscript = await transcript.boundingBox();
  const narrowVideo = await workspace.getByRole('region', { name: '视频播放器', exact: true }).boundingBox();
  assert.ok(narrowTranscript.y > narrowVideo.y && narrowTranscript.width >= 700);
  await workspace.getByRole('button', { name: '返回视频预览', exact: true }).click();
  await modal.waitFor();
  assert.equal(await analysisEntry.getByRole('button', { name: '分析', exact: true }).evaluate(button => document.activeElement === button), true);
  await close();
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.evaluate(() => {
    window.videoReferences = [];
    window.addEventListener('bowerbird://board-asset-picked', event => window.videoReferences.push(event.detail));
    window.store.setState({ boardOpen: true });
  });
  await page.locator('.creation-dock').getByRole('button', { name: '视频', exact: true }).click();
  await page.locator('.creation-dock.is-creating[data-video-references="true"]').waitFor();
  await page.locator('[data-canvas-node-id="video-plain"]').dblclick();
  await page.waitForFunction(() => window.videoReferences.length === 1);
  assert.deepEqual(await page.evaluate(() => window.videoReferences), [{ assetId: 'plain', canvasNodeId: 'video-plain', target: 'creation-board' }]);
  assert.equal(await modal.count(), 0);
  await page.goto(server.resolvedUrls.local[0] + entry + '?detail-route');
  await page.locator('.canvas-workspace[aria-busy="false"]').waitFor();
  await page.evaluate(() => { window.store.getState().openDetail('existing'); });
  await page.locator('.asset-detail:not(.asset-detail-panel-only)').getByText('反推', { exact: true }).first().waitFor();
  assert.equal(await analysisEntry.count(), 0);

  await page.evaluate(()=> {
    window.entitlementReads=0;
    window.store.setState({ cloudAuth:{logged_in:true,user_id:"balance-owner"},syncCloudEntitlement:async()=>{window.entitlementReads++;} });
    window.emitFixtureEvent("cloud://shot-balance-changed","other-account");
    window.emitFixtureEvent("cloud://shot-balance-changed","balance-owner");
  });
  assert.equal(await page.evaluate(()=>window.entitlementReads),1);
  assert.deepEqual(errors, []);
  console.log('PASS: quote errors, account-scoped background transcription, live progress on reopen and video billing copy');
  await verifyShotBoardDelivery(page,server.resolvedUrls.local[0] + entry + '?source-library');
  assert.deepEqual(errors, []);
  console.log('PASS: unified analysis workspace, two videos at the same account quote, account guards, repair, exact seek and responsive layout');
  // This fixture installs its own shot IPC for the lifetime of the page.
  await page.goto(server.resolvedUrls.local[0] + entry + '?source-library');
  await page.locator('[data-canvas-node-id="video-plain"]').waitFor();
  await page.evaluate(() => window.store.setState({ cloudAuth: { logged_in: true, user_id: 'test-owner', cloud_available: true } }));
  await open('plain');
  await verifyShotPanel(page, workspace);
  assert.deepEqual(errors, []);
} catch (error) {
  console.error(error);
  if (errors.length) console.error('Browser errors:', errors);
  throw error;
} finally {
  await browser.close();
  await server.close();
}
