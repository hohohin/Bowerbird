import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "../../apps/html-renderer/node_modules/playwright/index.mjs";
import { startServer } from "../server.mjs";

const root = resolve(process.argv[2] || fileURLToPath(new URL("../dist", import.meta.url)));
const screenshots = fileURLToPath(new URL("../.tmp/pricing-checkout/", import.meta.url));
await mkdir(screenshots, { recursive: true });
const server = startServer({ root, host: "127.0.0.1", port: 0 });
await once(server, "listening");
const origin = "http://127.0.0.1:" + server.address().port;
const prefix = "/api/account/functions/v1/";
const key = "bowerbird.web.checkout.fixture-free";
const users = {
  free: { id: "fixture-free", email: "free@example.invalid" },
  pro: { id: "fixture-pro", email: "pro@example.invalid", user_metadata: { nickname: "Pro 创作者" } },
  studio: { id: "fixture-studio", email: "studio@example.invalid" },
};
const token = user => "Bearer test.jwt." + user.id;

const accountSdk = `
window.supabase = { createClient(url, key, options) {
  let onChange;
  const makeSession = user => user ? { user, access_token: "test.jwt." + user.id } : null;
  window.__authConfig = { url, key, options };
  window.__authChange = user => {
    localStorage.setItem("fixture-user", JSON.stringify(user));
    onChange(user ? "SIGNED_IN" : "SIGNED_OUT", makeSession(user));
  };
  return { auth: {
    getSession: async () => ({ data: { session: makeSession(JSON.parse(localStorage.getItem("fixture-user"))) } }),
    onAuthStateChange: callback => { onChange = callback; },
    signOut: async () => { window.__authChange(null); return {}; },
    signInWithOtp: async value => { window.__emailLogin = value; return {}; },
  } };
} };`;

function responseOrder(request, index = 1) {
  const product = request.product;
  const months = product === "pro_yearly" ? 12 : product === "pro_monthly" ? 1 : 0;
  const yuan = months === 12 ? 359 : months === 1 ? 39
    : request.custom_amount_yuan ?? Number(product.slice("bcoin_".length)) / 20;
  return {
    order_id: "fixture-order-" + index, provider: "wechatpay", product, months,
    amount_minor: yuan * 100, currency: "CNY", status: "pending",
    credits: months ? 0 : yuan * 20, expires_at: new Date(Date.now() + 120_000).toISOString(),
    code_url: "weixin://wxpay/bizpayurl?pr=isolated-qr-" + index,
  };
}

let browser;
async function fixture({ initial = null, enabled = true, maxYuan = 21_474_836, recoveryFailures = 0, lostResponse = false, pending } = {}) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  const broken = [];
  const calls = [];
  const wallet = new Map([
    [users.free.id, { tier: "free", sub: 200, topup: 25, trial: true }],
    [users.pro.id, { tier: "pro", sub: 800, topup: 125, trial: false }],
    [users.studio.id, { tier: "studio", sub: 1000, topup: 200, trial: false }],
  ]);
  const orders = new Map();
  const idempotency = new Map();
  if (pending) orders.set(initial.id, pending);
  let hold;
  function observe(tab) {
    tab.setDefaultTimeout(6500);
    tab.on("pageerror", error => errors.push(error.message));
    tab.on("response", response => { if (response.status() === 404) broken.push(response.url()); });
    return tab;
  }
  observe(page);
  await page.addInitScript(user => {
    if (localStorage.getItem("fixture-user") === null) localStorage.setItem("fixture-user", JSON.stringify(user));
  }, initial);
  await context.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) {
      broken.push("External request " + url.href);
      return route.abort();
    }
    if (url.pathname === "/account-sdk.js") return route.fulfill({ contentType: "application/javascript", body: accountSdk });
    if (url.pathname === "/api/image-config") {
      return route.fulfill({ json: { supabaseUrl: "https://fixture.invalid", supabasePublishableKey: "fixture-key" } });
    }
    if (url.pathname === "/wechat-fixture") return route.fulfill({ contentType: "text/plain", body: "Isolated WeChat login" });
    if (!url.pathname.startsWith(prefix)) return route.continue();
    const endpoint = url.pathname.slice(prefix.length);
    const method = request.method();
    const auth = request.headers().authorization;
    const user = Object.values(users).find(candidate => token(candidate) === auth);
    const body = request.postDataJSON();
    calls.push({ endpoint, method, auth, body, query: url.searchParams });
    if (endpoint === "wechat-login") return route.fulfill({ json: { qrconnect_url: origin + "/wechat-fixture" } });
    if (!user) return route.fulfill({ status: 401, json: { error: "Missing user bearer" } });
    const userWallet = wallet.get(user.id);
    if (endpoint === "entitlement") {
      if (method === "POST") {
        if (body.action !== "start_trial" || !userWallet.trial) return route.fulfill({ status: 400, json: {} });
        Object.assign(userWallet, { tier: "pro", trial: false });
        return route.fulfill({ json: { status: "trial_started", expires_at: "2026-12-08T00:00:00Z" } });
      }
      return route.fulfill({ json: {
        user_id: user.id, tier: userWallet.tier, trial_available: userWallet.trial,
        membership_ends_at: userWallet.tier === "free" ? null : "2027-01-02T00:00:00Z",
        balances: { daily: 0, sub: userWallet.sub, topup: userWallet.topup },
        balances_milli: { daily: 0, sub: userWallet.sub * 1000, topup: userWallet.topup * 1000 + 125 },
      } });
    }
    if (endpoint === "create-checkout" && method === "GET") {
      return route.fulfill({ json: { enabled, custom_max_yuan: maxYuan } });
    }
    if (endpoint === "checkout-status" && recoveryFailures > 0) {
      recoveryFailures--;
      return route.fulfill({ status: 503, json: {} });
    }
    if (hold?.endpoint === endpoint) {
      const gate = hold;
      hold = undefined;
      gate.received();
      await gate.wait;
    }
    if (endpoint === "checkout-status") {
      const order = orders.get(user.id);
      if (body.order_id && order?.order_id !== body.order_id) return route.fulfill({ status: 404, json: {} });
      return route.fulfill({ json: { order: !body.order_id && order?.status !== "pending" ? null : order ?? null } });
    }
    if (endpoint === "create-checkout" && enabled && method === "POST") {
      const identity = user.id + "/" + body.idempotency_key;
      const order = idempotency.get(identity) ?? responseOrder(body, idempotency.size + 1);
      idempotency.set(identity, order);
      orders.set(user.id, order);
      if (lostResponse) {
        lostResponse = false;
        return route.abort("failed");
      }
      return route.fulfill({ status: 201, json: { order } });
    }
    return route.fulfill({ status: 405, json: {} });
  });
  return {
    page, wallet, orders,
    newTab: async () => observe(await context.newPage()),
    calls: (endpoint, method) => calls.filter(call => call.endpoint === endpoint && (!method || call.method === method)),
    holdNext(endpoint) {
      let release, received;
      const started = new Promise(done => { received = done; });
      hold = { endpoint, received, wait: new Promise(done => { release = done; }) };
      return { started, release };
    },
    async close() {
      assert.deepEqual(errors, []);
      assert.deepEqual(broken, []);
      await context.close();
    },
  };
}

const sameText = async (locator, expected) => {
  await locator.filter({ hasText: expected }).waitFor();
  assert.equal((await locator.textContent()).trim(), expected);
};
const ready = (page, tier) => sameText(page.locator("#account-tier"), tier);
const open = (page, path = "") => page.goto(origin + "/pricing/" + path);
const shot = (page, name) => page.screenshot({ path: resolve(screenshots, name + ".png"), animations: "disabled" });
const fits = async page => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

try {
  browser = await chromium.launch({ channel: "chrome", headless: true });

  const guest = await fixture();
  {
    const { page } = guest;
    await open(page, "?from=desktop#plans");
    assert.equal(await page.locator(".plan-card").count(), 3);
    await sameText(page.locator("#pro-month-price"), "29.92");
    assert.match(await page.locator("#desktop-note").innerText(), /同一账号/);
    await page.getByRole("radio", { name: "按月付" }).check();
    await sameText(page.locator("#pro-month-price"), "39");
    await page.locator("#pro-cta").click();
    const login = page.getByRole("dialog", { name: "登录或注册" });
    await login.waitFor();
    await page.keyboard.press("Escape");
    await page.locator("#recharge-cta").click();
    await login.waitFor();
    await page.keyboard.press("Escape");
    await page.locator("#free-cta").click();
    await login.getByRole("textbox", { name: "邮箱地址" }).fill("new@example.invalid");
    await login.getByRole("button", { name: "发送注册链接" }).click();
    await page.waitForFunction(() => window.__emailLogin);
    assert.deepEqual(await page.evaluate(() => window.__emailLogin), {
      email: "new@example.invalid", options: { shouldCreateUser: true, emailRedirectTo: origin + "/pricing/" },
    });
    assert.equal(await page.evaluate(() => window.__authConfig.options.auth.flowType), "pkce");
    await login.getByRole("button", { name: "用微信注册或登录" }).click();
    await page.waitForURL(origin + "/wechat-fixture");
    const loginState = await page.evaluate(() => ({
      state: sessionStorage.getItem("bowerbird.wechatLoginState"),
      path: sessionStorage.getItem("bowerbird.wechatLoginReturnTo"),
    }));
    assert.match(loginState.state, /^web_[a-z0-9]+$/);
    assert.equal(loginState.path, "/pricing/?from=desktop#plans");
    assert.equal(guest.calls("wechat-login")[0].query.get("state"), loginState.state);
    assert.equal(guest.calls("create-checkout").length, 0);
    await guest.close();
    console.log("PASS guest plans, billing cycle, login CTAs, email redirect and WeChat return-path capture");
  }

  const gated = await fixture({ initial: users.free, enabled: false, maxYuan: 200 });
  {
    const { page } = gated;
    await open(page);
    await ready(page, "免费版");
    await sameText(page.locator("#account-balance"), "225.125");
    await sameText(page.locator("#account-breakdown"), "赠送 200 · 充值 25.125");
    await sameText(page.locator("#free-cta"), "当前方案");
    await sameText(page.locator("#pro-cta"), "在线购买暂未开放");
    assert.equal(await page.locator("#pro-cta").isDisabled(), true);
    assert.equal(await page.locator("#recharge-cta").isDisabled(), true);
    await page.locator("#custom-yuan").fill("201");
    await sameText(page.locator("#coin-total"), "—");
    assert.match(await page.locator("#amount-hint").innerText(), /1 至 200/);
    await page.locator("#start-trial").click();
    await ready(page, "Pro");
    await sameText(page.locator("#account-balance"), "225.125");
    assert.equal(await page.locator("#start-trial").isVisible(), false);
    assert.match(await page.locator("#membership-end").innerText(), /会员有效期至/);
    assert.deepEqual(gated.calls("entitlement", "POST").map(call => [call.auth, call.body]),
      [[token(users.free), { action: "start_trial" }]]);
    assert.equal(gated.calls("entitlement", "GET").length, 2);
    gated.wallet.get(users.free.id).topup = 30;
    await page.locator("#refresh-entitlement").click();
    await sameText(page.locator("#account-balance"), "230.125");
    assert.equal(gated.calls("create-checkout", "POST").length, 0);
    await gated.close();
    console.log("PASS closed purchase capability, server custom limit, balance breakdown and single 7-day trial");
  }

  const tiers = await fixture({ initial: users.pro, pending: responseOrder({ product: "bcoin_400" }) });
  {
    const { page } = tiers;
    await open(page);
    await ready(page, "Pro");
    await sameText(page.locator("#account-name"), "Pro 创作者");
    await sameText(page.locator("#recharge-cta"), "继续处理原单");
    assert.deepEqual(tiers.calls("checkout-status")[0].body, {});
    assert.equal(await page.locator("#pro-cta").isDisabled(), true);
    await page.evaluate(user => window.__authChange(user), users.studio);
    await ready(page, "Studio");
    await sameText(page.locator("#studio-badge"), "当前方案");
    await sameText(page.locator("#pro-cta"), "当前 Studio 权益继续保留");
    await sameText(page.locator("#free-cta"), "已包含于当前方案");
    assert.equal(await page.locator("#studio-cta").isDisabled(), true);
    assert.equal(await page.locator("#pro-cta").isDisabled(), true);
    await page.locator(".nav-account").click();
    await page.getByRole("button", { name: "退出登录" }).click();
    await sameText(page.locator(".nav-account"), "登录 / 注册");
    assert.equal(tiers.calls("create-checkout", "POST").length, 0);
    await tiers.close();
    console.log("PASS Pro and historical Studio, server pending-order discovery without order ID and account sign-out");
  }

  const payment = await fixture({ initial: users.free, recoveryFailures: 1 });
  {
    const { page } = payment;
    await page.clock.install();
    await open(page);
    await ready(page, "免费版");
    await sameText(page.locator("#recover-order"), "重试查询订单");
    assert.equal(await page.locator("#pro-cta").isDisabled(), true);
    assert.equal(await page.locator("#recharge-cta").isDisabled(), true);
    assert.equal(payment.calls("create-checkout", "POST").length, 0);
    await page.locator("#recover-order").click();
    await sameText(page.locator("#pro-cta"), "微信支付 ¥359（年付）");
    await fits(page);
    await shot(page, "desktop-plans");
    await page.locator("#pro-cta").evaluate(button => {
      button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const qr = page.locator("#checkout-code");
    await qr.waitFor();
    assert.match(await qr.getAttribute("src"), /^data:image\/png;base64,/);
    assert.equal(await qr.evaluate(async img => { await img.decode(); return img.naturalWidth; }), 240);
    const requests = payment.calls("create-checkout", "POST");
    assert.equal(requests.length, 1);
    assert.equal(requests[0].body.product, "pro_yearly");
    assert.equal(requests[0].auth, token(users.free));
    const persisted = await page.evaluate(id => JSON.parse(localStorage.getItem(id)), key);
    assert.deepEqual(persisted, { ...requests[0].body, order_id: "fixture-order-1" });
    await shot(page, "desktop-payment");
    const statusCount = payment.calls("checkout-status").length;
    await page.clock.fastForward(3100);
    await page.waitForFunction(() => document.querySelector("#checkout-query").disabled === false);
    assert.equal(payment.calls("checkout-status").length, statusCount + 1);
    await page.locator("#checkout-close").click();
    await page.reload();
    await sameText(page.locator("#pro-cta"), "继续处理原单");
    assert.deepEqual(payment.calls("checkout-status").at(-1).body, { order_id: persisted.order_id });
    await page.getByRole("radio", { name: "按月付" }).check();
    await sameText(page.locator("#pro-cta"), "微信支付 ¥39（月付）");
    assert.equal(await page.locator("#pro-cta").isDisabled(), true);
    assert.equal(await page.locator("#recharge-cta").isDisabled(), true);
    assert.match(await page.locator("#order-guidance").innerText(), /更换套餐或充值金额前/);
    await page.getByRole("radio", { name: /按年付/ }).check();
    await sameText(page.locator("#pro-cta"), "继续处理原单");
    await page.locator("#recover-order").click();
    await qr.waitFor();
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 740 });
      await fits(page);
      const bounds = await page.locator("#checkout-dialog").boundingBox();
      assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width);
      await shot(page, width + "-payment");
    }
    await page.clock.fastForward(123_000);
    await sameText(page.locator("#checkout-status"), "支付时间已到，正在核对结果");
    assert.equal(await qr.getAttribute("src"), null);
    assert.equal(await page.locator("#checkout-query").isVisible(), true);
    assert.deepEqual(await page.evaluate(id => JSON.parse(localStorage.getItem(id)), key), persisted);

    const beforePaid = payment.calls("entitlement", "GET").length;
    Object.assign(payment.orders.get(users.free.id), { status: "paid", code_url: null });
    Object.assign(payment.wallet.get(users.free.id), { tier: "pro", sub: 1000, trial: false });
    await page.locator("#checkout-query").click();
    await sameText(page.locator("#checkout-status"), "支付成功 · 已同步权益，切回桌面应用即可生效");
    await ready(page, "Pro");
    await sameText(page.locator("#account-balance"), "1,025.125");
    assert.equal(payment.calls("entitlement", "GET").length, beforePaid + 1);
    assert.equal(await page.evaluate(id => localStorage.getItem(id), key), null);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await shot(page, "desktop-payment-success");
    await page.locator("#checkout-close").click();
    await sameText(page.locator("#pro-cta"), "续费 Pro · 微信支付 ¥359（年付）");
    await page.clock.fastForward(4000);
    assert.equal(payment.calls("entitlement", "GET").length, beforePaid + 1);
    await payment.close();
    console.log("PASS recovery lock and retry, duplicate click guard, local PNG QR, 3-second poll, reload recovery, mismatch blocking, expiry and paid entitlement refresh");
  }

  const lost = await fixture({ initial: users.free, lostResponse: true });
  {
    const { page } = lost;
    await open(page, "?cycle=monthly#recharge");
    await ready(page, "免费版");
    await sameText(page.locator("#pro-month-price"), "39");
    await page.locator("#custom-yuan").fill("0");
    assert.equal(await page.locator("#recharge-cta").isDisabled(), true);
    await page.locator("#custom-yuan").fill("27");
    await sameText(page.locator("#coin-total"), "540 Bcoin");
    await sameText(page.locator("#recharge-cta"), "微信充值 ¥27");
    await page.locator("#recharge-cta").click();
    await sameText(page.locator("#checkout-query"), "重试原请求");
    const initial = lost.calls("create-checkout", "POST")[0].body;
    assert.equal(initial.product, "bcoin_custom");
    assert.equal(initial.custom_amount_yuan, 27);
    assert.deepEqual(await page.evaluate(id => JSON.parse(localStorage.getItem(id)), key), initial);
    await page.locator("#checkout-query").click();
    await page.locator("#checkout-code").waitFor();
    assert.deepEqual(lost.calls("create-checkout", "POST").map(call => call.body), [initial, initial]);
    await page.locator("#checkout-close").click();
    await page.locator("#custom-yuan").fill("28");
    assert.equal(await page.locator("#recharge-cta").isDisabled(), true);
    await page.locator("#custom-yuan").fill("27");
    await sameText(page.locator("#recharge-cta"), "继续处理原单");
    await page.locator("#custom-yuan").blur();
    await page.setViewportSize({ width: 320, height: 740 });
    await page.locator("#recharge").evaluate(section => section.scrollIntoView());
    await page.waitForFunction(() => Math.abs(document.getElementById("recharge").getBoundingClientRect().top - 90) < 2);
    await fits(page);
    await shot(page, "320-recharge");

    await page.locator("#recharge-cta").click();
    await page.locator("#checkout-code").waitFor();
    await page.waitForFunction(() => document.querySelector("#checkout-query").disabled === false);
    const late = lost.holdNext("checkout-status");
    await page.locator("#checkout-query").click();
    await late.started;
    const oldEntitlementCount = lost.calls("entitlement", "GET").filter(call => call.auth === token(users.free)).length;
    Object.assign(lost.orders.get(users.free.id), { status: "paid", code_url: null });
    await page.evaluate(user => window.__authChange(user), users.pro);
    assert.equal(await page.locator("#checkout-dialog").isVisible(), false);
    assert.equal(await page.locator("#checkout-code").getAttribute("src"), null);
    assert.equal(await page.locator("#checkout-status").textContent(), "");
    await ready(page, "Pro");
    await sameText(page.locator("#account-balance"), "925.125");
    const lateResponse = page.waitForResponse(res => res.url().endsWith("/checkout-status")
      && res.request().headers().authorization === token(users.free));
    late.release();
    await (await lateResponse).finished();
    await page.evaluate(() => new Promise(requestAnimationFrame));
    assert.equal(lost.calls("entitlement", "GET").filter(call => call.auth === token(users.free)).length, oldEntitlementCount);
    assert.equal(await page.locator("#payment-recovery").isVisible(), false);
    assert.equal(await page.locator("#checkout-code").getAttribute("src"), null);
    assert.equal(await page.evaluate(() => localStorage.getItem("bowerbird.web.checkout.fixture-pro")), null);
    await lost.close();
    console.log("PASS unknown create replay with the exact key, amount matching and stale paid response discarded after account switch");
  }

  const logout = await fixture({ initial: users.free });
  {
    const { page } = logout;
    await open(page);
    await sameText(page.locator("#pro-cta"), "微信支付 ¥359（年付）");
    const late = logout.holdNext("create-checkout");
    await page.locator("#pro-cta").click();
    await late.started;
    const original = logout.calls("create-checkout", "POST")[0].body;
    await page.evaluate(() => window.__authChange(null));
    assert.equal(await page.locator("#checkout-dialog").isVisible(), false);
    assert.equal(await page.locator("#checkout-code").getAttribute("src"), null);
    const lateResponse = page.waitForResponse(res => res.url().endsWith("/create-checkout") && res.request().method() === "POST");
    late.release();
    await (await lateResponse).finished();
    await page.evaluate(() => new Promise(requestAnimationFrame));
    await sameText(page.locator("#pro-cta"), "登录后升级 Pro");
    assert.deepEqual(await page.evaluate(id => JSON.parse(localStorage.getItem(id)), key), original);
    assert.equal(await page.locator("#payment-recovery").isVisible(), false);
    await logout.close();
    console.log("PASS logout closes the dialog immediately, clears QR and discards the stale create response");
  }

  const tabs = await fixture({ initial: users.free });
  {
    const { page } = tabs;
    await open(page);
    await sameText(page.locator("#pro-cta"), "微信支付 ¥359（年付）");
    const other = await tabs.newTab();
    await open(other, "?cycle=monthly");
    await sameText(other.locator("#pro-cta"), "微信支付 ¥39（月付）");
    const create = tabs.holdNext("create-checkout");
    await page.locator("#pro-cta").click();
    await create.started;
    await other.locator("#pro-cta").evaluate(button => button.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    create.release();
    await page.locator("#checkout-code").waitFor();
    await sameText(other.locator("#recover-order"), "查看待支付订单");
    assert.equal(await other.locator("#pro-cta").isDisabled(), true);
    await other.getByRole("radio", { name: /按年付/ }).check();
    await sameText(other.locator("#pro-cta"), "继续处理原单");
    await other.locator("#pro-cta").click();
    await other.locator("#checkout-code").waitFor();
    assert.equal(tabs.calls("create-checkout", "POST").length, 1);
    await tabs.close();
    console.log("PASS two tabs on the same account share the pending order and create only one checkout");
  }
  console.log("PASS Chromium checkout at 1440px, 390px and 320px with screenshots in website/.tmp/pricing-checkout/");
} finally {
  if (browser) await browser.close();
  server.closeAllConnections();
  await new Promise(done => server.close(done));
}
