import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { chromium } from '../../html-renderer/node_modules/playwright/index.mjs';

// The actual settings panel runs with synthetic IPC and localhost-only network access.
const server = await createServer({ server: { host: '127.0.0.1', port: 1816, strictPort: true, hmr: false, watch: null } });
await server.listen();
let browser;
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 1100, height: 940 } });
  const errors = [], externalRequests = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.hostname === '127.0.0.1') return route.continue();
    externalRequests.push(url.origin + url.pathname);
    return route.abort();
  });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const fixture = 'http://127.0.0.1:1816/scripts/fixtures/redemption/preview.html';
  await page.goto(fixture);
  await page.getByRole('button', { name: '账号管理', exact: true }).click();
  const comparison = page.getByRole('region', { name: '会员方案与对比', exact: true });
  const overview = page.getByRole('region', { name: '账号概览', exact: true });
  const trial = page.getByRole('button', { name: '领取一次 7 天 Pro 功能体验', exact: true });
  const sectionUrl = section => 'https://bowerbird.cn/pricing/?from=desktop#' + section;
  const opened = () => page.evaluate(() => window.openedUrls);
  const assertNoCheckout = async () => {
    assert.deepEqual(await page.evaluate(() => window.calls.filter(call => /^cloud_(create_checkout|checkout_)/.test(call.command))), []);
    assert.equal(await page.getByRole('dialog', { name: '微信支付', exact: true }).count(), 0);
    assert.equal(await comparison.getByRole('radio').count(), 0);
    assert.equal(await comparison.getByRole('textbox').count(), 0);
  };
  const assertOpens = async (region, label, section) => {
    const previous = await opened();
    await region.getByRole('button', { name: label, exact: true }).click();
    const status = region.getByRole('status').filter({ hasText: '已在浏览器打开' });
    await status.waitFor();
    assert.equal(await status.innerText(), '已在浏览器打开 Bowerbird 订阅与充值页，完成付款后切回应用将自动同步权益。');
    assert.deepEqual(await opened(), [...previous, sectionUrl(section)]);
  };

  await comparison.getByText('当前方案 · Free', { exact: true }).waitFor();
  await trial.waitFor();
  const free = comparison.getByRole('heading', { name: 'Free', exact: true }).locator('..');
  const pro = comparison.getByRole('heading', { name: 'Pro', exact: true }).locator('..');
  const studio = comparison.getByRole('heading', { name: 'Studio', exact: true }).locator('..');
  for (const [plan, details] of [
    [free, ['永久免费', '素材库与普通画板', 'Cloud 按量计费', '1 并发']],
    [pro, ['¥39/月 · ¥359/年 省 ¥109', '每订阅月赠 800 Bcoin', '画板工作流卡片', '接入自有订阅免扣 Bcoin', '本机 ComfyUI H3 本地生成', '4 并发']],
    [studio, ['规划中', '更高并发与优先队列']],
  ]) {
    for (const detail of details) await plan.getByText(detail, { exact: true }).waitFor();
  }
  await comparison.getByText('¥1 = 20 Bcoin · 充值永久有效 · Free / Pro 同价', { exact: true }).waitFor();
  const startingEntitlement = await page.evaluate(() => window.store.getState().cloudEntitlement);
  await assertOpens(comparison, '前往官网升级 Pro ↗', 'plans');
  await assertOpens(comparison, '前往官网充值 Bcoin ↗', 'recharge');
  await assertOpens(overview, '升级 Pro ↗', 'plans');
  await assertOpens(overview, '充值 Bcoin ↗', 'recharge');
  assert.deepEqual(await page.evaluate(() => window.store.getState().cloudEntitlement), startingEntitlement);
  await assertNoCheckout();

  const beforeFailure = await opened();
  await page.evaluate(() => { window.shellError = 'failed to launch https://private.example/internal'; });
  await comparison.getByRole('button', { name: '前往官网充值 Bcoin ↗', exact: true }).click();
  const alert = comparison.getByRole('alert');
  await alert.waitFor();
  assert.equal(await alert.innerText(), '无法打开系统浏览器，请检查默认浏览器设置后重试。');
  assert.equal(await comparison.getByRole('status').count(), 0);
  assert.deepEqual(await opened(), beforeFailure);
  await page.evaluate(() => { window.shellError = null; });

  for (const [tier, action] of [['pro', '前往官网续费或管理方案 ↗'], ['studio', '前往官网查看方案 ↗']]) {
    await page.evaluate(tier => window.store.setState({ cloudEntitlement: { ...window.pro, tier } }), tier);
    await comparison.getByText('当前方案 · ' + (tier === 'pro' ? 'Pro' : 'Studio'), { exact: true }).waitFor();
    await assertOpens(comparison, action, 'plans');
    await overview.getByRole('button', { name: '管理自有订阅', exact: true }).waitFor();
    assert.equal(await overview.getByRole('button', { name: '续费 Pro ↗', exact: true }).count(), tier === 'pro' ? 1 : 0);
    assert.equal(await trial.count(), 0);
  }
  await studio.getByText('当前 Studio 权益继续保留。', { exact: true }).waitFor();
  for (const offline_state of ['expired', 'invalid']) {
    await page.evaluate(offline_state => window.store.setState({ cloudEntitlement: { ...window.free, offline_state } }), offline_state);
    await comparison.getByText('权益需刷新', { exact: true }).waitFor();
    await overview.getByText('权益待同步', { exact: true }).waitFor();
    assert.equal(await trial.count(), 0);
  }
  await page.evaluate(() => window.store.setState({ cloudEntitlement: null }));
  await comparison.getByText('权益暂不可用', { exact: true }).waitFor();
  await overview.getByText('权益待同步', { exact: true }).waitFor();
  await page.evaluate(() => window.store.setState({ cloudEntitlement: window.free }));
  await comparison.getByText('当前方案 · Free', { exact: true }).waitFor();

  const surfaces = [];
  for (const theme of ['light', 'dark']) {
    surfaces.push(await pro.evaluate((el, theme) => {
      document.documentElement.dataset.theme = theme;
      return getComputedStyle(el).backgroundColor;
    }, theme));
    for (const width of [1100, 600, 390]) {
      await page.setViewportSize({ width, height: 700 });
      for (const region of [comparison, overview, page.locator('.app-modal')]) {
        assert.equal(await region.evaluate(el => el.scrollWidth > el.clientWidth), false, theme + ' at ' + width + 'px');
      }
      const gridCount = await comparison.locator('.account-billing-comparison').evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length);
      assert.equal(gridCount, width === 1100 ? 3 : 1);
    }
  }
  assert.notEqual(surfaces[0], surfaces[1], 'billing uses distinct theme surfaces');

  await page.evaluate(() => window.store.setState({ cloudAuth: { ...window.store.getState().cloudAuth, logged_in: false }, cloudEntitlement: null }));
  await page.getByRole('button', { name: '登录 Bowerbird 账号', exact: true }).waitFor();
  await comparison.getByText('登录后查看方案', { exact: true }).waitFor();
  assert.equal(await page.getByLabel('兑换 Pro', { exact: true }).count(), 0);
  assert.equal(await trial.count(), 0);
  assert.equal(await overview.count(), 0);
  await assertNoCheckout();

  // The topbar and post-login route still use the same overview, credit history and subscription settings.
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(fixture + '?journey');
  await page.waitForFunction(() => window.store && window.free);
  await page.evaluate(() => window.store.setState({ cloudAuth: { logged_in: false, cloud_available: true }, cloudEntitlement: null }));
  await page.getByRole('button', { name: '登录 Bowerbird 账号', exact: true }).click();
  await page.getByRole('button', { name: '使用微信扫码登录' }).waitFor();
  await page.evaluate(() => window.store.setState({ cloudAuth: { logged_in: true, cloud_available: true, user_id: window.free.user_id }, cloudEntitlement: window.free }));
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await settings.getByRole('button', { name: /领取一次/ }).waitFor();
  await settings.getByLabel('兑换 Pro', { exact: true }).waitFor();
  await page.evaluate(() => window.store.setState({ cloudEntitlement: { ...window.free, trial_available: false } }));
  await settings.getByRole('button', { name: /领取一次/ }).waitFor({ state: 'hidden' });
  assert.equal(await overview.locator('time').count(), 0);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: /可用 Bcoin.*查看积分明细/ }).click();
  await settings.getByRole('region', { name: '积分明细' }).waitFor();
  await page.evaluate(() => window.store.setState({ cloudEntitlement: { ...window.free, user_id: 'previous-user' } }));
  await settings.getByText(/积分信息暂不可用/).waitFor();
  assert.equal(await page.getByRole('button', { name: /Bcoin 余额暂不可用，查看积分明细/ }).count(), 1);
  await page.keyboard.press('Escape');
  const endDate = '2027-01-15T05:00:00Z';
  await page.evaluate(value => window.store.setState({ cloudEntitlement: { ...window.pro, membership_ends_at: value } }), endDate);
  await page.locator('.topbar-account-trigger').click();
  assert.equal(await overview.locator('time').getAttribute('datetime'), endDate);
  await assertOpens(overview, '续费 Pro ↗', 'plans');
  await overview.getByRole('button', { name: '管理自有订阅', exact: true }).click();
  await settings.getByText('ChatGPT', { exact: true }).waitFor();
  await settings.getByRole('button', { name: '账号管理', exact: true }).click();
  await comparison.getByText('当前方案 · Pro', { exact: true }).waitFor();
  await assertNoCheckout();

  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
  console.log('PASS: Free/Pro/Studio comparison and pricing, browser URLs and failure feedback, account overview and login routes, light/dark and narrow layouts, and zero desktop checkout IPC.');
} finally {
  await browser?.close();
  await server.close();
}
