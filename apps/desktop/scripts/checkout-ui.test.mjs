import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { chromium } from '../../html-renderer/node_modules/playwright/index.mjs';

const server = await createServer({ server: { host: '127.0.0.1', port: 1817, strictPort: true, hmr: false, watch: null } });
await server.listen();
let browser;
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage();
  const errors = [], external = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    if (new URL(route.request().url()).hostname === '127.0.0.1') return route.continue();
    external.push(route.request().url());
    return route.abort();
  });
  await page.addInitScript(() => {
    window.billingTime = Date.now();
    Date.now = () => window.billingTime;
    window.billingVisibility = 'visible';
    Object.defineProperty(document, 'visibilityState', { get: () => window.billingVisibility });
  });
  await page.goto('http://127.0.0.1:1817/scripts/fixtures/checkout/preview.html');
  const plan = page.getByRole('region', { name: '会员方案与对比', exact: true });
  const plansButton = plan.getByRole('button', { name: /前往官网(?:升级 Pro|续费或管理方案)/ });
  const rechargeButton = plan.getByRole('button', { name: '前往官网充值 Bcoin ↗', exact: true });
  const opened = plan.getByRole('status').filter({ hasText: '已在浏览器打开' });
  const openBilling = async (button = plansButton) => {
    await button.click();
    await opened.waitFor();
  };
  const syncCount = () => page.evaluate(() => window.calls.filter(call => call.command === 'cloud_sync_entitlement').length);
  const advance = ms => page.evaluate(ms => { window.billingTime += ms; }, ms);
  const focus = () => page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const visibility = state => page.evaluate(state => {
    window.billingVisibility = state;
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);

  await plan.getByText('当前方案 · Free', { exact: true }).waitFor();
  await focus();
  await visibility('visible');
  assert.equal(await syncCount(), 0, 'ordinary window switching does not fetch entitlements');

  await page.evaluate(() => { window.shellError = 'unavailable: https://private.example/app'; });
  await plansButton.click();
  await plan.getByRole('alert').filter({ hasText: '无法打开系统浏览器' }).waitFor();
  await focus();
  assert.equal(await syncCount(), 0, 'a failed browser launch does not arm a return');
  await page.evaluate(() => { window.shellError = null; });

  await openBilling();
  assert.equal(await syncCount(), 0, 'opening the browser alone does not sync');
  await visibility('hidden');
  assert.equal(await syncCount(), 0);
  await focus();
  await plan.getByText('当前方案 · Pro', { exact: true }).waitFor();
  assert.equal(await syncCount(), 1);
  assert.equal(await page.evaluate(() => window.store.getState().cloudEntitlement.balances.sub), 1000);
  await visibility('visible');
  await advance(4999);
  await focus();
  assert.equal(await syncCount(), 1, 'focus and visibility changes share a five-second cooldown');

  await advance(1);
  await page.evaluate(() => window.store.setState({ cloudBusy: true }));
  await visibility('visible');
  assert.equal(await syncCount(), 1, 'an existing account operation takes precedence');
  await page.evaluate(() => window.store.setState({ cloudBusy: false }));
  await visibility('visible');
  assert.equal(await syncCount(), 2, 'a visible document can sync once the previous operation ends');
  await focus();
  assert.equal(await syncCount(), 2);

  await openBilling(rechargeButton);
  await advance(15 * 60 * 1000 - 1);
  await focus();
  assert.equal(await syncCount(), 3, 'return is allowed right up to the window boundary');
  await advance(1);
  await visibility('visible');
  assert.equal(await syncCount(), 3, 'the return window expires after 15 minutes');
  await advance(-10_000);
  await focus();
  assert.equal(await syncCount(), 3, 'an expired marker has been cleared');

  await openBilling(rechargeButton);
  await page.evaluate(() => { window.switchAccount('user-b'); window.switchAccount('user-a'); });
  await focus();
  assert.equal(await syncCount(), 3, 'switching away and back clears the original marker');
  await openBilling();
  await page.evaluate(() => { window.switchAccount(null); window.switchAccount('user-a'); });
  await visibility('visible');
  assert.equal(await syncCount(), 3, 'logging out clears the marker even if the same account signs back in');

  await page.evaluate(() => window.switchAccount(null));
  await plan.getByText('登录后查看方案').waitFor();
  await openBilling(rechargeButton);
  await page.evaluate(() => window.switchAccount('user-a'));
  await focus();
  assert.equal(await syncCount(), 3, 'opening as a guest does not arm a later login');

  const { defaultUrl, openedUrls, checkoutCalls, persisted } = await page.evaluate(async () => {
    const { pricingUrl } = await import('/src/lib/constants.ts');
    return {
      defaultUrl: pricingUrl(),
      openedUrls: window.openedUrls,
      checkoutCalls: window.calls.filter(call => /^cloud_(create_checkout|checkout_)/.test(call.command)),
      persisted: [...Object.keys(localStorage), ...Object.keys(sessionStorage)].filter(key => /billing|checkout/i.test(key)),
    };
  });
  const pricing = 'https://bowerbird.cn/pricing/?from=desktop';
  assert.equal(defaultUrl, pricing);
  assert.deepEqual(openedUrls, ['plans', 'recharge', 'recharge', 'plans', 'recharge'].map(section => pricing + '#' + section));
  assert.deepEqual(checkoutCalls, []);
  assert.deepEqual(persisted, []);
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.deepEqual(errors, []);
  assert.deepEqual(external, []);
  console.log('PASS: browser handoff, focus and visibility refresh, 5s cooldown, busy skip, 15min expiry, account isolation, and no desktop checkout IPC.');
} finally {
  await browser?.close();
  await server.close();
}
