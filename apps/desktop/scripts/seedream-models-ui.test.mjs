import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'vite';
import { placeWorkflowCard } from './fixtures/canvas-reference/place-card.mjs';
const { chromium } = await import(process.env.BOWERBIRD_PLAYWRIGHT_MODULE || '../../html-renderer/node_modules/playwright/index.mjs');
const server = await createServer({ server: { host: '127.0.0.1', port: 1724, strictPort: false, hmr: false, watch: null } });
await server.listen();
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
page.setDefaultTimeout(15000);
const errors = [];
page.on('pageerror', error => errors.push(error.message));
await mkdir('.tmp/seedream-models', { recursive: true });
await page.addInitScript(() => {
  if (!localStorage.getItem('bowerbird.defaultProvider')) localStorage.setItem('bowerbird.defaultProvider', 'dreamina');
});
async function ready(expandComposer = true) {
  await page.locator('.canvas-workspace[aria-busy="false"]').waitFor();
  await page.evaluate(() => {
    const original = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (command === 'update_settings' && window.failModelSave) throw new Error('private C:\\secret\\model.json');
      if (command === 'begin_generation_diagnostic') return new Promise(resolve => { window.releaseDiagnostic = () => resolve('model-test'); });
      if (command === 'codex_create_image') { window.submittedModel = args; throw '模拟生成已取消'; }
      if (command === 'finish_generation_diagnostic') return null;
      if (command === 'cloud_sync_entitlement') return window.syncedEntitlement ?? window.store.getState().cloudEntitlement;
      return original(command, args);
    };
    window.store.setState({ activeGenProvider: 'jimeng', codexHealth: { ok: true }, dreaminaHealth: { ok: true },
      cloudAuth: { logged_in: true, cloud_available: true },
      cloudEntitlement: { plan: 'pro', policy: { can_use_byo: true }, balances: { daily: 0, sub: 0, topup: 100 },
        generation_services: [
          { service: 'image_seedream55', label: 'Seedream 5.5', credits: 20 },
          { service: 'image_seedream55_1k', label: 'Seedream 5.5 1K', credits: 10 },
          { service: 'image_seedream55_15k', label: 'Seedream 5.5 1.5K', credits: 10 },
          { service: 'image_hd', label: 'Seedream 5.0 Pro', credits: 20 },
          { service: 'image_lite', label: 'Seedream 5.0 Lite', credits: 8 },
        ],
      } });
    window.notices = [];
    window.addEventListener('bowerbird://notify', event => window.notices.push(event.detail.message));
  });
  if (expandComposer) await expandComposerDock.click();
}
const expandComposerDock = page.locator('.composer-glass').getByRole('button', { name: '展开创作描述' });
const trigger = page.locator('.composer-glass .provider-choice');
const menu = page.getByRole('dialog', { name: '图像模型', exact: true });
const option = key => menu.locator(`[data-model-key="${key}"]`);
const favorites = menu.getByRole('region', { name: '收藏的模型' });
const star = (source, name) => menu.locator(`[data-source="${source}"]`).getByRole('button', { name, exact: true });
const group = menu.locator('[data-model-group="即梦"]');
const cloudGroup = menu.locator('[data-model-group="Seedream"]');
const cloudSeedream55 = 'bowerbird-cloud-image_seedream55';
const versions = ['dreamina-web55', 'dreamina-web50pro', 'dreamina-web47', 'dreamina-web40'];
async function openJimeng(modelTrigger = trigger) {
  await modelTrigger.click();
  assert.equal(await option('dreamina-web55').count(), 0);
  await group.click();
}
async function closeSubmenuAndMenu() {
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
}
async function createGenerationCard(provider) {
  await placeWorkflowCard(page, '生成卡片');
  const card = page.locator('.workflow-card.is-generation').last();
  const id = await card.getAttribute('data-workflow-card');
  await page.waitForFunction(id => {
    const { activeProjectId } = window.store.getState();
    return JSON.parse(sessionStorage.getItem(`workflow-${activeProjectId}`))?.document.nodes.some(node => node.id === id);
  }, id);
  if (provider) {
    const savedProvider = await page.evaluate(id => {
      const { activeProjectId } = window.store.getState();
      return JSON.parse(sessionStorage.getItem(`workflow-${activeProjectId}`)).document.nodes.find(node => node.id === id).provider;
    }, id);
    assert.equal(savedProvider, provider, 'new card uses its saved default provider');
    assert.equal(await card.locator('.model-select-name').innerText(), 'Seedream 5.5');
  }
  return card.locator('.model-select-trigger');
}
try {
  await page.goto(server.resolvedUrls.local[0] + 'scripts/fixtures/canvas-reference/preview.html?source-library');
  await ready();
  await openJimeng();
  assert.equal(await option('dreamina-web50pro').getAttribute('aria-pressed'), 'true', 'legacy jimeng selection');
  assert.equal(await star('personal', '已设为默认：Seedream 5.0 Pro').getAttribute('aria-pressed'), 'true', 'legacy dreamina default');
  await closeSubmenuAndMenu();
  for (const key of versions) {
    await openJimeng();
    assert.equal(await menu.locator('[data-source="personal"] [data-model-key]').count(), versions.length);
    await option(key).click();
    assert.equal(await page.evaluate(() => window.store.getState().activeGenProvider), key);
    assert.doesNotMatch(await trigger.innerText(), /网页|CLI/);
  }
  await openJimeng();
  assert.equal(await favorites.count(), 0);
  const unsetStar = star('personal', '设为默认：Seedream 4.7');
  assert.equal(await unsetStar.getAttribute('title'), '设为默认：Seedream 4.7');
  assert.equal(await unsetStar.getAttribute('aria-pressed'), 'false');
  assert.equal(await unsetStar.locator('svg').getAttribute('fill'), 'none');
  await unsetStar.click();
  assert.equal(await page.evaluate(() => localStorage.getItem('bowerbird.defaultProvider')), 'dreamina-web47');
  const activeStar = star('personal', '已设为默认：Seedream 4.7');
  assert.equal(await activeStar.getAttribute('title'), '已设为默认：Seedream 4.7');
  assert.equal(await activeStar.getAttribute('aria-pressed'), 'true');
  assert.equal(await activeStar.locator('svg').getAttribute('fill'), 'currentColor');
  await page.keyboard.press('Escape');
  await group.waitFor();
  assert.equal(await option('dreamina-web55').count(), 0);
  await page.keyboard.press('Escape');
  await page.reload(); await ready();
  assert.equal(await page.evaluate(() => window.store.getState().defaultProvider), 'dreamina-web47');
  await openJimeng();
  assert.equal(await activeStar.getAttribute('aria-pressed'), 'true', 'default star survives reload');
  await page.evaluate(() => window.store.setState({cloudEntitlement:{...window.store.getState().cloudEntitlement,policy:{can_use_byo:false}}}));
  for (const key of versions) assert.equal(await option(key).isDisabled(), true);
  assert.equal(await activeStar.isDisabled(), true);
  await page.evaluate(() => window.store.setState({cloudEntitlement:{...window.store.getState().cloudEntitlement,policy:{can_use_byo:true,max_parallel_jobs:2}}}));
  await option('dreamina-web55').click();
  await page.evaluate(() => { window.generationTest = window.store.getState().startGeneration('模型快照测试', [], '1:1', 'dreamina-web55'); });
  await page.waitForFunction(() => !!window.releaseDiagnostic);
  await page.evaluate(() => {
    window.store.setState({ settings: { ...window.store.getState().settings, dreamina_model_version: '5.0' } });
    window.releaseDiagnostic();
  });
  await page.evaluate(() => window.generationTest);
  const submitted = await page.evaluate(() => window.submittedModel);
  assert.equal(submitted.provider, 'dreamina-web55'); assert.equal(submitted.dreaminaModelVersion, null);
  await page.evaluate(() => {
    const state = window.store.getState(); const id = state.activeJobId;
    window.store.setState({ genJobs: { ...state.genJobs, [id]: { ...state.genJobs[id], sessionId: 'fake-session' } } });
    window.releaseDiagnostic = null;
    window.generationTest = window.store.getState().sendGenRevise(id, '续轮模型测试', 'dreamina-web50pro');
  });
  await page.waitForFunction(() => !!window.releaseDiagnostic);
  await page.evaluate(() => window.releaseDiagnostic()); await page.evaluate(() => window.generationTest);
  const revised = await page.evaluate(() => window.submittedModel);
  assert.deepEqual([revised.provider, revised.dreaminaModelVersion], ['jimeng', '5.0Pro'], 'follow-up freezes the CLI route and model');
  for (const [key, version] of [['dreamina-web50pro', '5.0Pro'], ['dreamina-web47', '4.7'], ['dreamina-web40', '4.0']]) {
    await page.evaluate(key => {
      window.releaseDiagnostic = null;
      window.submittedModel = null;
      window.generationTest = window.store.getState().startGeneration('离线路由验证', [], '1:1', key);
    }, key);
    await page.waitForFunction(() => !!window.releaseDiagnostic);
    await page.evaluate(() => window.releaseDiagnostic());
    await page.evaluate(() => window.generationTest);
    const request = await page.evaluate(() => window.submittedModel);
    assert.deepEqual([request.provider, request.dreaminaModelVersion], ['jimeng', version], key);
  }
  await page.evaluate(async () => {
    const { api } = await import('/src/lib/api.ts');
    const recent = api.recentGenSessions, running = api.listGenJobs;
    api.recentGenSessions = async () => [{ id:'restart-cli', media:'image', provider:'jimeng', dreamina_model_version:'4.7',
      turn_key:'old-turn', turns:[], status:'done', prompt:'续轮', references:[], session_id:'saved', created_at:1 }];
    api.listGenJobs = async () => [];
    try { await window.store.getState().loadGenJobs('restart-cli'); }
    finally { api.recentGenSessions = recent; api.listGenJobs = running; }
    window.releaseDiagnostic = null;
    window.generationTest = window.store.getState().sendGenRevise('restart-cli', '恢复后续轮');
  });
  await page.waitForFunction(() => !!window.releaseDiagnostic);
  await page.evaluate(() => window.releaseDiagnostic());
  await page.evaluate(() => window.generationTest);
  const restored = await page.evaluate(() => window.submittedModel);
  assert.deepEqual([restored.provider, restored.dreaminaModelVersion], ['jimeng', '4.7']);
  await page.evaluate(() => window.store.setState({ activeGenProvider: 'bowerbird-cloud', defaultProvider: 'bowerbird-cloud' }));
  await trigger.click();
  assert.equal(await option(cloudSeedream55).count(), 0, 'Cloud versions begin inside their family');
  assert.doesNotMatch(await menu.innerText(), /\d+\s*Bcoin\s*起/i);
  await cloudGroup.click();
  assert.equal(await option('bowerbird-cloud-image_hd').getAttribute('aria-pressed'), 'true');
  assert.equal(await star('cloud', '已设为默认：Seedream 5.0 Pro').getAttribute('aria-pressed'), 'true');
  await page.evaluate(() => window.store.getState().setDefaultProvider('bowerbird-cloud'));
  assert.deepEqual(await page.evaluate(() => {
    const { defaultProvider, activeGenProvider } = window.store.getState();
    return [localStorage.getItem('bowerbird.defaultProvider'), defaultProvider, activeGenProvider];
  }), Array(3).fill('bowerbird-cloud-image_hd'), 'saving a legacy Cloud key writes the canonical key');
  assert.doesNotMatch(await menu.innerText(), /\d+\s*Bcoin\s*起/i);
  for (const key of ['image_seedream55', 'image_seedream55_1k', 'image_seedream55_15k', 'image_hd', 'image_lite']) {
    assert.equal(await option(`bowerbird-cloud-${key}`).isDisabled(), false);
  }
  await option(cloudSeedream55).click();
  assert.equal(await page.evaluate(() => window.store.getState().activeGenProvider), cloudSeedream55);
  await page.evaluate(async () => {
    window.store.setState({ defaultProvider: 'jimeng' });
    await window.store.getState().syncCloudEntitlement();
  });
  assert.equal(await page.evaluate(() => window.store.getState().activeGenProvider), 'jimeng', 'saved available default is preserved');

  await page.setViewportSize({ width: 1900, height: 1200 });
  await page.evaluate(() => window.store.getState().setBoardActive(false));
  const firstCard = await createGenerationCard();
  await openJimeng(firstCard);
  assert.equal(await favorites.count(), 0);
  await star('personal', '设为默认：Seedream 5.5').click();
  assert.equal(await star('personal', '已设为默认：Seedream 5.5').getAttribute('aria-pressed'), 'true');
  await closeSubmenuAndMenu();
  await createGenerationCard('dreamina-web55');
  await page.evaluate(() => window.store.getState().setActiveGenProvider('dreamina-web50pro'));
  assert.equal(await page.evaluate(() => window.store.getState().activeGenProvider), 'dreamina-web50pro');
  await createGenerationCard('dreamina-web55');

  await page.reload(); await ready(false);
  assert.equal(await page.evaluate(() => window.store.getState().defaultProvider), 'dreamina-web55');
  const reloadedCard = await createGenerationCard('dreamina-web55');
  await reloadedCard.click();
  await cloudGroup.click();
  await star('cloud', '设为默认：Seedream 5.5').click();
  await closeSubmenuAndMenu();
  const cloudCard = await createGenerationCard(cloudSeedream55);

  await openJimeng(cloudCard);
  await star('personal', '设为默认：Seedream 5.5').click();
  await closeSubmenuAndMenu();
  await page.evaluate(async () => {
    const state = window.store.getState();
    window.syncedEntitlement = { ...state.cloudEntitlement, plan: 'free', policy: { can_use_cloud: true, can_use_byo: false } };
    await state.syncCloudEntitlement();
  });
  assert.deepEqual(await page.evaluate(() => {
    const { defaultProvider, activeGenProvider } = window.store.getState();
    return [defaultProvider, activeGenProvider];
  }), ['dreamina-web55', cloudSeedream55], 'BYO remains saved while active provider falls back to Cloud');
  await createGenerationCard(cloudSeedream55);

  await page.setViewportSize({ width: 1280, height: 900 });
  await expandComposerDock.click();
  for (const theme of ['light', 'dark']) {
    await page.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
    await trigger.click(); await menu.screenshot({ path: `.tmp/seedream-models/${theme}.png` }); await page.keyboard.press('Escape');
  }
  await page.setViewportSize({ width: 900, height: 600 }); await trigger.click();
  const bounds = await menu.boundingBox(); assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 900 && bounds.y >= 0);
  assert.deepEqual(errors, []);
  console.log('PASS: Seedream versions, default stars and legacy keys, new-card defaults and Cloud fallback, request/follow-up snapshots, themes and narrow layout');
} finally { await browser.close(); await server.close(); }
