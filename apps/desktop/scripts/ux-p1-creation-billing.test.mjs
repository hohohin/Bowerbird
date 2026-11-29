import assert from "node:assert/strict";
import { createServer } from "vite";
import { chromium } from "../../html-renderer/node_modules/playwright/index.mjs";

// Mount the real generation panel and expose a checkout hook for direct calls.
const harness = "/ux-p1-harness.js";
const server = await createServer({
  plugins: [{
    name: "ux-p1-harness",
    resolveId(id) { if (id === harness) return harness; },
    load(id) {
      if (id !== harness) return;
      return `
        import { createElement } from "react";
        import { createRoot } from "react-dom/client";
        import { GenerationPanel } from "/src/components/GenerationPanel.tsx";
        import { useCheckout } from "/src/components/useCheckout.ts";

        function CheckoutProbe() {
          window.checkoutProbe = useCheckout("user-a");
          return null;
        }

        export function mount(panel) {
          const host = document.createElement("div");
          host.id = "ux-p1-harness";
          host.style.cssText = "position: fixed; inset: 0; z-index: 1000;";
          document.body.append(host);
          createRoot(host).render(createElement(panel === "generation" ? GenerationPanel : CheckoutProbe));
        }
      `;
    },
  }],
  server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false, watch: null },
});
await server.listen();
const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
let browser;
try {
  browser = await chromium.launch({ channel: "chrome", headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", route => new URL(route.request().url()).hostname === "127.0.0.1" ? route.continue() : route.abort());
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addInitScript(() => {
    window.notices = [];
    window.addEventListener("bowerbird://notify", event => window.notices.push(event.detail));
  });

  await page.goto(`${origin}/scripts/fixtures/checkout/preview.html`);
  await page.waitForFunction(() => typeof window.remount === "function");
  await page.evaluate(() => { window.enabled = true; window.remount(); });
  const plan = page.getByRole("region", { name: "Plan", exact: true });
  const topup = page.getByRole("region", { name: "Bcoin 充值", exact: true });
  const dialog = page.getByRole("dialog", { name: "微信支付" });
  const qr = dialog.getByRole("img", { name: "微信付款二维码" });
  const closeOrder = () => dialog.getByRole("button", { name: "关闭", exact: true }).last().click();
  const viewPending = page.getByRole("button", { name: "查看待支付订单", exact: true });
  const createCalls = () => page.evaluate(() => window.calls.filter(call => call.command === "cloud_create_checkout").map(call => call.args.request));

  await plan.getByRole("button", { name: "微信支付 ¥39", exact: true }).click();
  await qr.waitFor();
  await closeOrder();
  assert.equal(await plan.getByRole("button", { name: "继续处理原单" }).isEnabled(), true);
  await plan.getByRole("radio", { name: "Pro 年付 ¥359" }).check();
  assert.equal(await plan.getByRole("button", { name: "微信支付 ¥359" }).isDisabled(), true);
  assert.equal(await topup.getByRole("button", { name: "微信充值 ¥20" }).isDisabled(), true);
  await viewPending.click();
  await qr.waitFor();
  assert.match(await dialog.innerText(), /¥39\.00/);
  assert.equal((await createCalls()).length, 1);
  await page.evaluate(() => { Object.values(window.orders)[0].status = "closed"; });
  await dialog.getByRole("button", { name: "查询支付结果" }).click();
  await dialog.getByText("订单已关闭", { exact: true }).waitFor();
  await closeOrder();
  assert.equal(await plan.getByRole("button", { name: "微信支付 ¥359" }).isEnabled(), true);

  const amount = topup.getByLabel("自定义充值金额（元）", { exact: true });
  await topup.getByRole("radio", { name: "自定义充值金额", exact: true }).check();
  await amount.fill("25");
  await page.evaluate(() => { window.mode = "lost"; });
  await topup.getByRole("button", { name: "微信充值 ¥25", exact: true }).click();
  await dialog.getByRole("button", { name: "重试原请求" }).waitFor();
  await closeOrder();
  const lostRequest = (await createCalls()).at(-1);
  await amount.fill("26");
  assert.equal(await topup.getByRole("button", { name: "微信充值 ¥26", exact: true }).isDisabled(), true);
  await amount.fill("25");
  await page.evaluate(() => { window.mode = "success"; });
  await topup.getByRole("button", { name: "继续处理原单" }).click();
  await qr.waitFor();
  assert.deepEqual((await createCalls()).at(-1), lostRequest, "retry the original amount and idempotency key");
  await closeOrder();

  // Recover a custom order from the server on a device with no saved checkout intent.
  await page.evaluate(() => { localStorage.removeItem("bowerbird.checkout.user-a"); window.remount(); });
  await amount.waitFor({ state: "hidden" });
  await viewPending.waitFor();
  await topup.getByRole("radio", { name: "自定义充值金额", exact: true }).check();
  await amount.fill("25");
  assert.equal(await topup.getByRole("button", { name: "继续处理原单" }).isEnabled(), true);
  await amount.fill("26");
  assert.equal(await topup.getByRole("button", { name: "微信充值 ¥26", exact: true }).isDisabled(), true);
  await page.evaluate(async path => (await import(path)).mount("checkout"), harness);
  await page.waitForFunction(() => window.checkoutProbe?.matchesPending("bcoin_custom", 25) && !window.checkoutProbe.restoring);
  const beforeMismatch = await page.evaluate(() => window.calls.length);
  await page.evaluate(() => window.checkoutProbe.begin("bcoin_custom", 26));
  await page.waitForFunction(() => window.checkoutProbe?.error.includes("已有待支付订单"));
  await page.evaluate(() => window.checkoutProbe.begin("pro_yearly"));
  assert.equal(await page.evaluate(() => window.checkoutProbe.open), false, "the hook must reject a different purchase without reopening the QR");
  assert.equal(await page.evaluate(() => window.calls.length), beforeMismatch, "mismatched begin must neither create nor query a checkout");
  console.log("PASS: pending plan and custom top-up lock, original-order recovery and idempotent retry");

  await page.goto(`${origin}/scripts/fixtures/creation-image-review/preview.html`);
  const detail = page.getByRole("region", { name: "图片详情", exact: true });
  await detail.getByRole("button", { name: "反推", exact: true }).waitFor();
  await page.evaluate(async () => {
    window.store = (await import("/src/store.ts")).useStore;
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.promptCalls = [];
    window.linkCalls = [];
    window.generationCalls = [];
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (command === "list_analyses_by_asset" && args.assetId === "review-two") {
        return [{ id: "caption-id", asset_id: "review-two", kind: "caption",
          payload: JSON.stringify({ text: "测试反推内容" }), created_at: 1 }];
      }
      if (command === "create_prompt") {
        window.promptCalls.push(args);
        if (window.rejectPromptSave) throw new Error("synthetic prompt save failure");
        return new Promise(resolve => { window.finishPrompt = resolve; });
      }
      if (command === "link_prompt") { window.linkCalls.push(args); return; }
      if (command === "begin_generation_diagnostic") return crypto.randomUUID();
      if (command === "codex_create_image") {
        window.generationCalls.push(args);
        return new Promise(resolve => { window.finishGeneration = resolve; });
      }
      return invoke(command, args);
    };
  });
  const closePreview = page.getByRole("button", { name: "关闭预览", exact: true });
  await closePreview.click();
  await page.getByTitle("重播展开动效", { exact: true }).click();
  const save = detail.getByRole("button", { name: "存为提示词", exact: true });
  await save.waitFor();
  await save.evaluate(button => { button.click(); button.click(); });
  const saving = detail.getByRole("button", { name: "保存中…", exact: true });
  await saving.waitFor();
  assert.equal(await saving.isDisabled(), true);
  assert.equal(await page.evaluate(() => window.promptCalls.length), 1);
  await page.evaluate(() => window.finishPrompt("saved-prompt"));
  await save.waitFor();
  assert.deepEqual(await page.evaluate(() => window.linkCalls),
    [{ assetId: "review-two", promptId: "saved-prompt", role: "desc" }]);
  await page.evaluate(() => { window.rejectPromptSave = true; });
  await save.click();
  await page.waitForFunction(() => window.notices.at(-1)?.message === "存为提示词失败");
  assert.equal(await save.isEnabled(), true);
  console.log("PASS: caption saves to the asset ID, guards repeated clicks and reports failure");

  await closePreview.click();
  await page.evaluate(async path => {
    const store = window.store;
    const { startGeneration, sendGenRevise } = store.getState();
    const withChangedEntitlement = action => (...args) => {
      if (!window.rejectGeneration) return action(...args);
      // Simulate rights changing at submission. Exercise the actual store preflight.
      const entitlement = store.getState().cloudEntitlement;
      store.setState({ cloudEntitlement: { ...entitlement, policy: { ...entitlement.policy, can_use_byo: false } } });
      try { return action(...args); }
      finally { store.setState({ cloudEntitlement: entitlement }); }
    };
    store.setState({
      activeJobId: "review-job", genPanelOpen: true, activeSessionKind: "generation", boardOpen: true,
      activeGenProvider: "codex", codexHealth: { ok: true },
      cloudEntitlement: { tier: "pro", policy: { can_use_byo: true, max_parallel_jobs: 3 }, balances: { daily: 0, sub: 0, topup: 0 } },
      startGeneration: withChangedEntitlement(startGeneration),
      sendGenRevise: withChangedEntitlement(sendGenRevise),
    });
    (await import(path)).mount("generation");
  }, harness);

  const panel = page.locator("#ux-p1-harness");
  const composer = panel.locator("[data-generation-composer]");
  const editor = composer.locator(".ProseMirror");
  const send = composer.getByRole("button", { name: "发送", exact: true });
  const preflightMessage = "自有订阅需要 Pro 或 Studio 权益，请检查当前账号方案。";
  const expectPreflightNotice = () => page.waitForFunction(
    message => window.notices.some(notice => notice.tone === "error" && notice.message === message), preflightMessage);
  await page.evaluate(() => { window.rejectGeneration = true; });
  await panel.getByTitle(/^重试：首轮组稿原样重发/).click();
  await expectPreflightNotice();
  await page.evaluate(() => {
    window.notices = [];
    const state = window.store.getState();
    const job = state.genJobs["review-job"];
    window.store.setState({ genJobs: { [job.id]: {
      ...job, turns: [job.turns[0], { ...job.turns[1], images: [], error: "Bcoin 积分不足，请补充积分或切换生成方式。" }],
    } } });
  });
  await panel.getByRole("button", { name: "↻ 重试", exact: true }).click();
  await expectPreflightNotice();

  const failure = panel.getByRole("alert");
  for (const theme of ["light", "dark"]) {
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    await page.waitForFunction(background => {
      const alert = document.querySelector("#ux-p1-harness pre[role=alert]");
      return alert && getComputedStyle(alert.parentElement).backgroundColor === background;
    }, theme === "light" ? "rgb(239, 239, 239)" : "rgb(24, 24, 24)");
    const ratios = await failure.evaluate(element => {
      function luminance(rgb) {
        const linear = rgb.match(/[\d.]+/g).slice(0, 3).map(channel => {
          const srgb = Number(channel) / 255;
          return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
        });
        return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
      }
      function contrast(color, background) {
        const values = [luminance(color), luminance(background)].sort((a, b) => b - a);
        return (values[0] + 0.05) / (values[1] + 0.05);
      }
      const background = getComputedStyle(element.parentElement).backgroundColor;
      const ratios = { generation: contrast(getComputedStyle(element).color, background) };
      for (const token of ["--bb-warning", "--bb-danger-strong", "--bb-muted"]) {
        const probe = document.createElement("span");
        probe.style.color = `var(${token})`;
        probe.style.backgroundColor = "var(--bb-surface)";
        element.parentElement.append(probe);
        const style = getComputedStyle(probe);
        ratios[token] = Math.min(contrast(style.color, background), contrast(style.color, style.backgroundColor));
        probe.remove();
      }
      return ratios;
    });
    for (const [name, ratio] of Object.entries(ratios)) assert.ok(ratio >= 4.5, `${theme} ${name}: ${ratio}`);
    console.log(`PASS: ${theme} status text contrast ≥ ${Math.min(...Object.values(ratios)).toFixed(2)}:1`);
  }

  await page.evaluate(() => window.store.getState().setGenEditing("revise"));
  await editor.click();
  const paste = text => editor.evaluate((element, text) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", text);
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  }, text);
  const chips = editor.locator("[data-asset-id]");
  const chipIds = () => chips.evaluateAll(elements => elements.map(el => el.dataset.assetId));
  await paste("参考 @城市肖像 · 画面一.png 生成");
  assert.deepEqual(await chipIds(), ["review-one"]);
  await editor.fill("");
  await paste("参考 @城市肖像 · 画面一.png\n再参考 @花影 · 画面二 和 @不存在的图");
  assert.deepEqual(await chipIds(), ["review-one", "review-two"]);
  assert.match(await editor.innerText(), /@不存在的图/);

  for (const mode of ["revise", "edit"]) {
    await page.evaluate(mode => {
      window.notices = [];
      window.store.getState().setGenEditing(mode);
    }, mode);
    if (mode === "edit") {
      await editor.getByText("黑色衣装的城市肖像，自然光，安静的街角。", { exact: true }).waitFor();
      await editor.fill("重编辑后保留的草稿");
    }
    const draft = await editor.innerHTML();
    await send.click();
    await expectPreflightNotice();
    assert.equal(await editor.innerHTML(), draft, `${mode} must retain the exact draft`);
    assert.deepEqual(await page.evaluate(() => {
      const state = window.store.getState();
      return [state.genEditing, state.boardOpen, state.genJobOrder.length, state.genJobs["review-job"].turns.length, window.generationCalls.length];
    }), [mode, true, 1, 2, 0]);
  }

  await page.evaluate(() => { window.rejectGeneration = false; });
  await send.click();
  await composer.waitFor({ state: "hidden" });
  await page.waitForFunction(() => window.generationCalls.length === 1);
  assert.deepEqual(await page.evaluate(() => {
    const state = window.store.getState();
    return [state.genEditing, state.boardOpen, state.genJobOrder.length, state.genJobs[state.activeJobId].running, window.generationCalls.length];
  }), [null, false, 2, true, 1], "accepted generation exits while IPC is still pending");
  await page.evaluate(() => window.finishGeneration());
  assert.deepEqual(errors, []);
  console.log("PASS: single and multiline @image paste, retry feedback, retained drafts and immediate exit after generation acceptance");
} finally {
  await browser?.close();
  await server.close();
}
