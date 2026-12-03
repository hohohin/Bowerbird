import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "../../html-renderer/node_modules/playwright/index.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
process.chdir(root);
const host = "127.0.0.1";
const port = 1778;
const origin = "http://" + host + ":" + port;
const server = await createServer({
  root, cacheDir: ".tmp/colab-environment-ui/vite",
  server: { host, port, strictPort: true, hmr: false, watch: null },
});
await server.listen();
const browser = await chromium.launch({ channel: "chrome", headless: true });

async function fixture(cohort, status = {}, { loggedIn = true, context = browser } = {}) {
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  await page.route("**/*", request => request.request().url().startsWith(origin + "/") ? request.continue() : request.abort());
  await page.goto(origin + "/scripts/fixtures/canvas-reference/preview.html");
  await page.evaluate(async ({ cohort, status, loggedIn }) => {
    const { mountComfyEnvironment } = await import("/scripts/fixtures/canvas-reference/mountComfyEnvironment.tsx");
    const blank = { enabled: cohort, phase: "unauthenticated", eligible_gpus: [], idle_minutes: 15, managed: false, authorization_pending: false };
    window.colabState = { ...blank, ...status };
    window.colabCalls = [];
    window.store.setState({
      cloudAuth: loggedIn ? { user_id: "owner", logged_in: true } : { logged_in: false },
      cloudEntitlement: {
        user_id: "owner", tier: "pro", is_test_account: cohort, offline_state: "fresh",
        balances: { daily: 100, sub: 0, topup: 0 }, policy: { can_use_byo: true },
      },
    });
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (command.startsWith("colab_") || command === "plugin:shell|open") window.colabCalls.push([command, args]);
      switch (command) {
        case "colab_status": return structuredClone(window.colabState);
        case "comfy_video_environment": return { mode: args.mode, phase: "missing", endpoint: args.endpoint,
          message: "环境测试", directory: "D:/test", canInstall: true, installed: false,
          downloadBytes: 1024, requiredBytes: 2048, completedBytes: 0, totalBytes: 1024 };
        case "colab_start_authorization":
          Object.assign(window.colabState, { authorization_pending: true });
          await new Promise(resolve => { window.completeAuthorization = resolve; });
          Object.assign(window.colabState, { authorization_pending: false, phase: "idle", tier: "free" });
          return;
        case "plugin:shell|open": return;
        case "colab_unlink": window.colabState = { ...blank }; return window.colabState;
        case "colab_create_runtime":
          Object.assign(window.colabState, { phase: "provisioning", requested_mode: args.selection });
          await new Promise((resolve, reject) => { window.completeCreate = resolve; window.cancelCreate = reject; });
          return window.colabState;
        case "colab_cancel":
          Object.assign(window.colabState, { phase: "idle", managed: false, bootstrap_progress: null });
          window.cancelCreate("cancelled");
          return;
        case "colab_set_idle_minutes": window.colabState.idle_minutes = args.minutes; return;
        case "colab_release_runtime":
          window.colabState.phase = "stopping";
          await new Promise(resolve => { window.completeRelease = resolve; });
          Object.assign(window.colabState, { phase: "idle", managed: false, resolved_gpu: null, fallback_from: null });
          return window.colabState;
        default: return invoke(command, args);
      }
    };
    for (const entry of ["card", "composer"]) {
      const host = document.createElement("section");
      host.className = "workflow-card";
      host.style.position = "relative";
      host.style.inset = "auto";
      const element = document.createElement("header");
      element.dataset.entry = entry;
      host.append(element);
      document.body.append(host);
      mountComfyEnvironment(element, entry === "composer");
    }
  }, { cohort, status, loggedIn });
  await page.waitForFunction(() => window.colabCalls.some(([action]) => action === "colab_status"));
  return page;
}

async function imageFixture(cohort, autoOptimize = false) {
  const page = await fixture(cohort, { phase: "ready", managed: cohort, resolved_gpu: "L4", tier: "pro" });
  await page.locator('.canvas-workspace[aria-busy="false"]').waitFor();
  await page.evaluate(async autoOptimize => {
    const { colabEnvironment } = await import("/src/lib/comfyEnvironmentState.ts");
    window.store.setState(state => ({
      cloudAuth: { user_id: "owner", logged_in: true, cloud_available: true },
      cloudEntitlement: {
        user_id: "owner", tier: "pro", offline_state: "fresh", is_test_account: true,
        balances: { daily: 100, sub: 0, topup: 0 },
        policy: { can_use_byo: true, can_use_agent_runs: true, max_parallel_agent_runs: 3,
          allowed_agent_skills: ["bowerbird-unified-agent"], agent_budget_options: ["unified-standard"] },
      },
      settings: { ...state.settings, h3_auto_optimize_prompt: autoOptimize },
      openCloudAgentRun: () => {},
    }));
    await colabEnvironment.refresh();
    colabEnvironment.select("colab");
    window.imageIpc = [];
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      switch (command) {
        case "comfy_video_environment":
          window.imageIpc.push([command, args]);
          return { phase: "ready", mode: args.mode, endpoint: args.endpoint, message: "本机环境已就绪" };
        case "begin_generation_diagnostic": return "image-diagnostic";
        case "codex_create_image":
          window.imageIpc.push([command, args]);
          return args.jobId;
        case "cloud_agent_start":
          window.imageIpc.push([command, args]);
          return { runId: "image-optimization" };
        case "cloud_agent_get":
          return new Promise(resolve => {
            window.finishImageOptimization = text => resolve({
              runId: args.runId, status: "succeeded", snapshot: { run: {}, events: [
                { type: "text.result", display_payload: { schemaVersion: 1, text } },
              ] },
            });
          });
        default: return invoke(command, args);
      }
    };
  }, autoOptimize);
  return page;
}

async function submitImage(page, entry) {
  if (entry === "底部创作框") {
    const composer = page.locator(".composer-glass");
    await composer.getByRole("button", { name: "展开创作描述", exact: true }).click();
    await composer.getByRole("button", { name: /选择图像模型/ }).click();
    await page.locator('[data-model-key="minimax-h3-image"]').click();
    await composer.locator(".ProseMirror").fill("画一只纸鹤");
    await composer.locator(".generation-send-button").click();
    return;
  }
  await page.evaluate(async () => {
    const { newWorkflowNode } = await import("/src/lib/canvasWorkflow.ts");
    const { canvasWorkflowController } = await import("/src/lib/canvasWorkflowRuntime.ts");
    const controller = canvasWorkflowController("p");
    await controller.load();
    await controller.edit([{ ...newWorkflowNode("generation", 100, 120, "minimax-h3-image"), id: "colab-image", prompt: "画一只纸鹤" }]);
  });
  await page.locator('[data-workflow-card="colab-image"]').getByRole("button", { name: "运行此卡片", exact: true }).click();
}

async function imageSubmission(page) {
  await page.waitForFunction(() => window.imageIpc.some(([command]) => command === "codex_create_image"));
  const calls = await page.evaluate(() => window.imageIpc.filter(([command]) => command === "codex_create_image"));
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].provider, "minimax-h3-image");
  return calls[0][1];
}

async function localImageDetections(page) {
  return page.evaluate(() => window.imageIpc.filter(([command, args]) => command === "comfy_video_environment"
    && args.action === "detect" && args.computeTarget !== "colab" && ["image", "edit"].includes(args.mode)));
}

async function clickStableColabOption(panel, name, waitForUpdate) {
  const option = panel.getByRole("option", { name, exact: true });
  const watch = await option.evaluateHandle(element => {
    const changes = [];
    const observer = new MutationObserver(records => changes.push(...records));
    observer.observe(element.closest('[role="listbox"]'), { attributes: true, attributeFilter: ["style"] });
    return { element, changes, observer };
  });
  try {
    await waitForUpdate();
    assert.deepEqual(await watch.evaluate(({ element, changes, observer }) => ({
      attached: element.isConnected,
      styleChanged: changes.length + observer.takeRecords().length > 0,
    })), { attached: true, styleChanged: false });
    await option.click();
  } finally {
    await watch.evaluate(({ observer }) => observer.disconnect());
    await watch.dispose();
  }
}

async function assertNoColabPolling(page) {
  const count = () => page.evaluate(() => window.colabCalls.filter(([action]) => action === "colab_status").length);
  const calls = await count();
  await page.waitForTimeout(2200);
  assert.equal(await count(), calls);
}

async function openColabPanel(page, entry = "card") {
  await page.locator(`[data-entry="${entry}"] button`).click();
  const panel = page.getByRole("dialog", { name: "本地部署工作流环境设置" });
  await panel.getByRole("radio", { name: /Google Colab/ }).click();
  return panel;
}

const gpuGroup = panel => panel.getByRole("group", { name: "GPU 优先级" });
const gpuCheckbox = (panel, gpu) => gpuGroup(panel).getByRole("checkbox", { name: `启用 ${gpu}`, exact: true });
const gpuOrder = panel => gpuGroup(panel).getByRole("checkbox").evaluateAll(inputs => inputs.map(input => input.getAttribute("aria-label").slice(3)));
const launchButton = panel => panel.getByRole("button", { name: "启动", exact: true });

async function attemptLaunchWithoutSelection(page) {
  await page.evaluate(async () => {
    const { colabEnvironment } = await import("/src/lib/comfyEnvironmentState.ts");
    await colabEnvironment.run("start", "frames");
  });
  assert.equal(await page.evaluate(() => window.colabCalls.some(([action]) => action === "colab_create_runtime")), false);
}

async function assertLaunchRequest(page, gpus) {
  await page.waitForFunction(() => !!window.cancelCreate);
  assert.deepEqual(await page.evaluate(() => window.colabCalls.findLast(([action]) => action === "colab_create_runtime")[1]),
    { selection: { mode: "priority", gpus }, mode: "frames" });
}

try {
  await test("关闭态保持本机弹窗及键盘焦点，并拦截新提交", async () => {
    const page = await fixture(true, { enabled: false });
    try {
      const entry = page.locator('[data-entry="card"] button');
      await entry.click();
      const panel = page.getByRole("dialog", { name: "本地部署工作流环境设置" });
      await panel.getByRole("button", { name: "安装", exact: true }).waitFor();
      assert.equal(await panel.getByRole("radiogroup").count(), 0);
      await assertNoColabPolling(page);
      await panel.press("Escape");
      assert.equal(await entry.evaluate(button => document.activeElement === button), true);
      const blocked = await page.evaluate(async () => {
        const { comfyVideo } = await import("/src/lib/comfyVideo.ts");
        return comfyVideo("start", "p", "id", { computeTarget: "colab" }).catch(error => error.message);
      });
      assert.match(blocked, /尚未开放/);
      assert.deepEqual(await page.evaluate(() => [...new Set(window.colabCalls.map(([action]) => action))]), ["colab_status"]);
    } finally { await page.close(); }
  });

  await test("登录、在线权益刷新和取消测试资格会自动同步 Colab 选项", async () => {
    const page = await fixture(false, {}, { loggedIn: false });
    try {
      await page.locator('[data-entry="card"] button').click();
      const panel = page.getByRole("dialog", { name: "本地部署工作流环境设置" });
      const remote = panel.getByRole("radio", { name: /Google Colab/ });
      await panel.getByRole("button", { name: "安装", exact: true }).waitFor();
      assert.equal(await remote.count(), 0);

      // Even a stale enabled status cannot expose Colab to the renderer's non-test account.
      await page.evaluate(() => {
        window.colabState.enabled = true;
        window.store.setState(state => ({
          cloudAuth: { user_id: "owner", logged_in: true },
          cloudEntitlement: { ...state.cloudEntitlement, is_test_account: false, offline_state: "fresh" },
        }));
      });
      await assertNoColabPolling(page);
      assert.equal(await remote.count(), 0);
      await page.evaluate(() => {
        window.colabState.enabled = false;
        window.store.setState(state => ({ cloudEntitlement: { ...state.cloudEntitlement, is_test_account: true, offline_state: "grace" } }));
      });
      assert.equal(await remote.count(), 0);

      await page.evaluate(() => {
        window.store.setState(state => ({ cloudEntitlement: { ...state.cloudEntitlement, is_test_account: true, offline_state: "fresh" } }));
      });
      await assertNoColabPolling(page);
      assert.equal(await remote.count(), 0);
      await page.evaluate(() => {
        window.colabState.enabled = true;
        window.store.setState(state => ({ cloudEntitlement: { ...state.cloudEntitlement, issued_at: "2026-12-02T00:00:00Z" } }));
      });
      await remote.click();
      await panel.getByRole("button", { name: "登录 Google" }).waitFor();
      await page.evaluate(() => {
        window.colabState.enabled = false;
        window.store.setState(state => ({ cloudEntitlement: { ...state.cloudEntitlement, is_test_account: false, offline_state: "fresh" } }));
      });
      await remote.waitFor({ state: "hidden" });
      await panel.getByRole("button", { name: "安装", exact: true }).waitFor();
      await assertNoColabPolling(page);
    } finally { await page.close(); }
  });

  await test("键盘切源、Google 登录与解绑、Free 拦截", async () => {
    const page = await fixture(true);
    try {
      await page.locator('[data-entry="card"] button').click();
      const panel = page.getByRole("dialog", { name: "本地部署工作流环境设置" });
      const local = panel.getByRole("radio", { name: "本机显卡" });
      const remote = panel.getByRole("radio", { name: "Google Colab（云端）" });
      await local.press("End");
      assert.equal(await remote.getAttribute("aria-checked"), "true");
      await remote.press("Home");
      assert.equal(await local.getAttribute("aria-checked"), "true");
      await local.press("ArrowRight");
      await panel.getByRole("button", { name: "登录 Google" }).click();
      await panel.getByRole("button", { name: "取消授权" }).waitFor();
      await page.evaluate(() => window.completeAuthorization());
      await panel.getByText("Colab Free", { exact: true }).waitFor();
      await panel.getByText("Colab Free 当前无可用 GPU，请升级至 Colab Pro 或 Pro+。").waitFor();
      assert.equal(await gpuGroup(panel).count(), 0);
      assert.equal(await launchButton(panel).count(), 0);
      await attemptLaunchWithoutSelection(page);
      await panel.getByRole("button", { name: "升级 Colab" }).click();
      assert.equal(await page.evaluate(() => window.colabCalls.some(([action]) => action === "plugin:shell|open")), true);
      await panel.getByRole("button", { name: "解除 Google 绑定" }).click();
      await panel.getByRole("button", { name: "登录 Google" }).waitFor();
    } finally { await page.close(); }
  });

  await test("轮询保留勾选、排序和焦点，运行时可取消、显示降级和释放", async () => {
    const page = await fixture(true, { phase: "idle", tier: "pro_plus", eligible_gpus: ["G4", "A100", "L4", "T4"] });
    try {
      const panel = await openColabPanel(page, "composer");
      await panel.getByText("按顺序尝试：G4 → A100 → L4").waitFor();
      assert.equal(await gpuCheckbox(panel, "T4").isChecked(), false);
      assert.equal(await gpuGroup(panel).getByRole("button", { name: "上移 G4" }).isDisabled(), true);
      assert.equal(await gpuGroup(panel).getByRole("button", { name: "下移 T4" }).isDisabled(), true);
      await gpuCheckbox(panel, "G4").uncheck();
      await gpuGroup(panel).getByRole("button", { name: "上移 L4" }).click();
      await gpuGroup(panel).getByRole("button", { name: "下移 A100" }).click();
      assert.deepEqual(await gpuOrder(panel), ["G4", "L4", "T4", "A100"]);
      const t4 = gpuCheckbox(panel, "T4");
      await t4.press("Space");
      await page.evaluate(() => { window.colabState.idle_minutes = 30; });
      await panel.getByRole("combobox", { name: "空闲自动释放" }).filter({ hasText: "30 分钟" }).waitFor();
      assert.equal(await t4.evaluate(input => document.activeElement === input && input.checked), true);
      await panel.getByText("按顺序尝试：L4 → T4 → A100").waitFor();
      assert.deepEqual(await gpuGroup(panel).locator(".comfy-colab-gpu-rank").allTextContents(), ["--", "1", "2", "3"]);
      await launchButton(panel).click();
      await assertLaunchRequest(page, ["L4", "T4", "A100"]);
      assert.equal(await t4.isDisabled(), true);
      assert.equal(await gpuGroup(panel).getByRole("button", { name: "上移 T4" }).isDisabled(), true);
      await page.evaluate(() => Object.assign(window.colabState, { phase: "bootstrapping", managed: true,
        bootstrap_progress: { phase: "downloading", mode: "frames", completedBytes: 2, totalBytes: 10 } }));
      await panel.getByRole("progressbar", { name: "Colab 环境准备进度" }).waitFor();
      await panel.getByRole("button", { name: "取消启动" }).click();
      await panel.getByText("Colab 操作已取消，可以重新开始。").waitFor();
      await page.evaluate(() => Object.assign(window.colabState, { managed: true, phase: "ready",
        resolved_gpu: "T4", fallback_from: "L4", started_at: new Date(Date.now() - 61000).toISOString() }));
      await panel.getByText("L4 暂无库存，已自动切换至 T4。").waitFor();
      assert.match(await panel.locator("time").innerText(), /^01:\d\d$/);
      await panel.getByLabel("空闲自动释放").press("End");
      await clickStableColabOption(panel, "60 分钟", async () => {
        const first = await panel.locator("time").innerText();
        await page.waitForFunction(previous => document.querySelector("dialog[open] time")?.textContent !== previous, first);
      });
      await page.waitForFunction(() => window.colabState.idle_minutes === 60);
      await panel.press("Escape");
      const badge = page.locator('[data-entry="card"] button');
      assert.match(await badge.innerText(), /Colab · T4/);
      await badge.click();
      await panel.getByRole("button", { name: "释放显卡" }).click();
      await panel.getByRole("button", { name: "正在释放…" }).waitFor();
      await page.evaluate(() => window.completeRelease());
      await panel.getByRole("button", { name: "启动", exact: true }).waitFor();
    } finally { await page.close(); }
  });

  await test("空选择拦截启动，库存错误显示实际请求的单卡或多卡", async () => {
    const page = await fixture(true, { phase: "idle", tier: "pro", eligible_gpus: ["A100", "L4", "T4"] });
    try {
      const panel = await openColabPanel(page);
      await gpuCheckbox(panel, "A100").uncheck();
      await gpuCheckbox(panel, "L4").uncheck();
      await panel.getByText("请至少勾选一张显卡").waitFor();
      assert.equal(await launchButton(panel).isDisabled(), true);
      await attemptLaunchWithoutSelection(page);

      await gpuCheckbox(panel, "L4").check();
      await panel.getByText("仅尝试：L4（无卡不降级）").waitFor();
      for (const gpus of [["L4"], ["A100", "L4"]]) {
        if (gpus.length > 1) await gpuCheckbox(panel, "A100").check();
        await launchButton(panel).click();
        await assertLaunchRequest(page, gpus);
        await page.evaluate(() => {
          Object.assign(window.colabState, { phase: "failed", error: "no_runtimes" });
          const reject = window.cancelCreate;
          window.cancelCreate = undefined;
          reject("no_runtimes");
        });
        await panel.getByText(gpus.length === 1 ? "L4 暂无库存，请选择其它规格或稍后重试。"
          : "所选显卡（A100、L4）暂无库存，请稍后重试或调整优先级。").waitFor();
      }
    } finally { await page.close(); }
  });

  await test("显卡偏好跨重启按账号保存，隐藏规格不挡排序", async () => {
    const context = await browser.newContext();
    const base = { phase: "idle", tier: "pro_plus" };
    try {
      let page = await fixture(true, { ...base, eligible_gpus: ["G4", "L4", "T4"] }, { context });
      let panel = await openColabPanel(page);
      await gpuGroup(panel).getByRole("button", { name: "下移 G4" }).click();
      assert.deepEqual(await gpuOrder(panel), ["L4", "G4", "T4"]);
      await gpuCheckbox(panel, "L4").uncheck();
      await gpuCheckbox(panel, "T4").check();
      await page.close();

      page = await fixture(true, { ...base, eligible_gpus: ["G4", "A100", "L4", "T4"] }, { context });
      await page.setViewportSize({ width: 320, height: 600 });
      await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
      panel = await openColabPanel(page);
      await panel.getByText("按顺序尝试：A100 → G4 → T4").waitFor();
      assert.deepEqual(await gpuOrder(panel), ["L4", "A100", "G4", "T4"]);
      assert.equal(await gpuCheckbox(panel, "L4").isChecked(), false);
      assert.equal(await gpuGroup(panel).evaluate(group => group.scrollWidth <= group.clientWidth), true);
      const switchAccount = userId => page.evaluate(userId => {
        window.store.setState(state => ({
          cloudAuth: { user_id: userId, logged_in: true },
          cloudEntitlement: { ...state.cloudEntitlement, user_id: userId },
        }));
      }, userId);
      await page.evaluate(() => localStorage.setItem("bowerbird.colab.gpuPreferences:other", "invalid-json"));
      await switchAccount("other");
      await panel.getByRole("radio", { name: /Google Colab/ }).click();
      await panel.getByText("按顺序尝试：G4 → A100 → L4").waitFor();
      assert.deepEqual(await gpuOrder(panel), ["G4", "A100", "L4", "T4"]);
      assert.equal(await gpuCheckbox(panel, "T4").isChecked(), false);
      await gpuCheckbox(panel, "G4").uncheck();
      await switchAccount("owner");
      await panel.getByRole("radio", { name: /Google Colab/ }).click();
      await panel.getByText("按顺序尝试：A100 → G4 → T4").waitFor();
      assert.deepEqual(await gpuOrder(panel), ["L4", "A100", "G4", "T4"]);

      await page.evaluate(async () => {
        const { colabEnvironment } = await import("/src/lib/comfyEnvironmentState.ts");
        const invoke = window.__TAURI_INTERNALS__.invoke;
        window.__TAURI_INTERNALS__.invoke = (command, args) => {
          if (command !== "colab_status") return invoke(command, args);
          window.__TAURI_INTERNALS__.invoke = invoke;
          const status = invoke(command, args);
          return new Promise(resolve => { window.finishStartAdmission = () => resolve(status); });
        };
        window.pendingColabLaunch = colabEnvironment.run("start", "frames");
      });
      await page.waitForFunction(() => !!window.finishStartAdmission);
      await switchAccount("other");
      await page.evaluate(async () => {
        window.finishStartAdmission();
        await window.pendingColabLaunch;
      });
      assert.equal(await page.evaluate(() => window.colabCalls.some(([action]) => action === "colab_create_runtime")), false);
      await panel.getByRole("radio", { name: /Google Colab/ }).click();
      await panel.getByText("按顺序尝试：A100 → L4").waitFor();
    } finally { await context.close(); }
  });

  await test("Colab Free 有 T4 时可显式勾选并启动", async () => {
    const page = await fixture(true, { phase: "idle", tier: "free", eligible_gpus: ["T4"] });
    try {
      const panel = await openColabPanel(page);
      await panel.getByRole("combobox", { name: "空闲自动释放" }).waitFor();
      assert.deepEqual(await gpuOrder(panel), ["T4"]);
      assert.equal(await gpuCheckbox(panel, "T4").isChecked(), false);
      assert.equal(await launchButton(panel).isDisabled(), true);
      assert.equal(await panel.getByText(/Colab Free 当前无可用 GPU/).count(), 0);
      await gpuCheckbox(panel, "T4").check();
      await launchButton(panel).click();
      await assertLaunchRequest(page, ["T4"]);
    } finally { await page.close(); }
  });

  for (const [diagnostic, reason] of [
    ["bootstrap:insufficient_guest_disk", "Colab 实例磁盘空间不足（H3 模型需约 52–59 GB 空闲空间），请释放显卡后重试。"],
    ["connect_bridge:ssh_handshake", "已申请显卡，但建立 Colab SSH 桥接失败，请释放显卡后重试。"],
    ["probe_comfy:mode_check", "Colab 内 ComfyUI 探活或模型检查未通过，请释放显卡后重试。"],
  ]) {
    await test(`Colab 准备失败后显示已申请的显卡并保留释放操作（${diagnostic}）`, async () => {
      const page = await fixture(true, {
        managed: true, phase: "failed", resolved_gpu: "L4", error: "invalid_response", diagnostic,
        started_at: new Date().toISOString(),
        bootstrap_progress: { phase: "failed", mode: "frames", completedBytes: 0, verifiedBytes: 0, totalBytes: 0, code: "bootstrap_io_error" },
      });
      try {
        const panel = await openColabPanel(page);
        const colab = panel.getByRole("region", { name: "Google Colab 环境" });
        const notice = `${reason}（${diagnostic}）`;
        await colab.getByText("Colab · L4", { exact: true }).waitFor();
        assert.equal(await colab.getByRole("status").textContent(), notice);
        assert.equal(await colab.locator("time").count(), 0);
        assert.equal(await colab.getByRole("button", { name: "释放显卡", exact: true }).isEnabled(), true);
        assert.equal(await page.locator('[data-entry="card"] button').getAttribute("title"), notice);
      } finally { await page.close(); }
    });
  }

  await test("Colab 诊断兼容旧进度代码，并过滤非白名单和过长文本", async () => {
    const page = await fixture(true);
    try {
      const messages = await page.evaluate(async () => {
        const { colabErrorMessage } = await import("/src/lib/userError.ts");
        return ["guest_port_in_use", "cleanup:cleanup_unconfirmed", "https://proxy.invalid/?token=fixture", "x".repeat(81)]
          .map(diagnostic => colabErrorMessage("invalid_response", undefined, undefined, diagnostic));
      });
      const fallback = "Colab 环境准备未完成，请核对进度，释放原显卡后重试。";
      assert.deepEqual(messages, [
        "Colab 实例 8188 端口被占用，请释放显卡后重试。（guest_port_in_use）",
        `${fallback}（cleanup:cleanup_unconfirmed）`,
        fallback,
        fallback,
      ]);
    } finally { await page.close(); }
  });

  await test("关闭态仅允许原账号释放留存实例，切号清理后恢复本机面板", async () => {
    const page = await fixture(false, { enabled: false, phase: "failed", managed: true, error: "release_unconfirmed" });
    try {
      await page.locator('[data-entry="card"] button').click();
      const panel = page.getByRole("dialog", { name: "本地部署工作流环境设置" });
      await panel.getByRole("radio", { name: /Google Colab/ }).click();
      assert.equal(await panel.getByRole("button", { name: "启动", exact: true }).count(), 0);
      await page.evaluate(() => {
        window.colabState.error = "account_changed";
        window.store.setState({ cloudAuth: { user_id: "other", logged_in: true } });
      });
      await panel.getByRole("radio", { name: /Google Colab/ }).click();
      await panel.getByText(/请登录原 Bowerbird 账号/).waitFor();
      assert.equal(await panel.getByRole("button", { name: "释放显卡" }).count(), 0);
      await page.evaluate(() => {
        window.colabState.error = "release_unconfirmed";
        window.store.setState({ cloudAuth: { user_id: "owner", logged_in: true } });
      });
      await panel.getByRole("radio", { name: /Google Colab/ }).click();
      await panel.getByRole("button", { name: "释放显卡" }).click();
      await page.evaluate(() => window.completeRelease());
      await page.getByRole("dialog", { name: "本地部署工作流环境设置" }).getByRole("button", { name: "安装", exact: true }).waitFor();
      assert.equal(await page.getByRole("radiogroup", { name: "算力来源" }).count(), 0);
    } finally { await page.close(); }
  });

  for (const entry of ["底部创作框", "工作流图片卡"]) {
    for (const cohort of [true, false]) {
      await test(`${entry}的 H3 图片采用${cohort ? "已就绪的 Colab 算力" : "关闭态下的本机算力"}`, async () => {
        const page = await imageFixture(cohort);
        try {
          await submitImage(page, entry);
          const request = await imageSubmission(page);
          if (cohort) {
            assert.equal(request.computeTarget, "colab");
            assert.deepEqual(await localImageDetections(page), []);
          } else {
            assert.equal(Object.hasOwn(request, "computeTarget"), false);
          }
        } finally { await page.close(); }
      });
    }
  }

  await test("H3 图片 AUTO 优化期间切回本机，生图仍沿用冻结的 Colab 算力", async () => {
    const page = await imageFixture(true, true);
    try {
      await submitImage(page, "工作流图片卡");
      await page.waitForFunction(() => !!window.finishImageOptimization);
      assert.deepEqual(await localImageDetections(page), []);
      const optimized = "折痕清晰的白色纸鹤，置于浅灰背景中央。";
      const switched = await page.evaluate(async optimized => {
        const { colabEnvironment, selectedH3ComputeTarget } = await import("/src/lib/comfyEnvironmentState.ts");
        const { canvasWorkflowController } = await import("/src/lib/canvasWorkflowRuntime.ts");
        const frozen = canvasWorkflowController("p").document.run.steps["colab-image"].comfyAutoGeneration.imageInput.computeTarget;
        colabEnvironment.select("local");
        const selected = selectedH3ComputeTarget();
        window.finishImageOptimization(optimized);
        return { frozen, selected };
      }, optimized);
      assert.deepEqual(switched, { frozen: "colab", selected: "local" });
      const request = await imageSubmission(page);
      assert.equal(request.computeTarget, "colab");
      assert.equal(request.prompt, optimized);
    } finally { await page.close(); }
  });
} finally {
  await browser.close();
  await server.close();
}
