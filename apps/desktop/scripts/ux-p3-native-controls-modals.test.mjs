import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { createServer, transformWithEsbuild } from "vite";
import { chromium } from "../../html-renderer/node_modules/playwright/index.mjs";

const fixturePath = "/native-controls-fixture.tsx";
const fixtureId = resolve(fixturePath.slice(1)).replaceAll("\\", "/");
const fixture = `
  import React, { useState } from "react";
  import { createRoot } from "react-dom/client";
  import "/src/styles.css";
  import "/src/components/TacticalMenus.css";
  import "/src/components/IndustrialTheme.css";
  import "/src/components/IndustrialMenus.css";
  import "/src/components/QuickTransferPanel.css";
  import { TextDocumentEditor } from "/src/components/TextDocumentEditor";
  import { QuickTransferNetwork, QuickTransferReceiveDestination } from "/src/components/QuickTransferDestination";
  import { useQuickTransferAddresses, useQuickTransferDestinations } from "/src/lib/quickTransferDestination";
  import { ShotBoardDelivery } from "/src/components/ShotBoardDelivery";
  import { SidebarAccount } from "/src/components/SidebarAccount";
  import { ComfyEnvironmentControl } from "/src/components/ComfyVideoCard";
  import { useStore } from "/src/store";

  const asset = { id: "doc", name: "原文件.txt", store_path: "/synthetic/doc.txt", ext: "txt" };
  const project = { id: "project", name: "测试项目" };
  const location = { kind: "default", directory: "/synthetic/inbox", name: "默认快传" };
  const controls = window.controls = { reads: 0, listReads: 0, pickerCalls: 0, diskText: "初始原文", project, store: useStore };
  window.confirm = () => { throw new Error("unexpected native confirmation"); };
  window.__TAURI_INTERNALS__ = {
    invoke: async (command, args) => {
      switch (command) {
        case "read_text_document":
          return { assetId: asset.id, path: asset.store_path, text: controls.diskText, version: String(++controls.reads), format: "text" };
        case "list_projects":
          if (++controls.listReads === 1) throw new Error("fixture_load_error");
          return [project];
        case "quick_transfer_addresses": return ["192.168.1.20", "192.168.1.21"];
        case "quick_transfer_default_destination":
          return { builtin: location, effective: location, savedFolder: null, warning: null };
        case "folder_connections": return [];
        case "plugin:dialog|open":
          controls.pickerCalls++;
          return await new Promise(resolve => { controls.finishPick = resolve; });
        case "comfy_video_environment":
          if (args.action === "select_existing") controls.comfyReady = true;
          return {
            phase: controls.comfyReady ? "ready" : "missing", endpoint: args.endpoint, mode: args.mode,
            existing: [], canInstall: true, installed: !!controls.comfyReady,
            message: controls.comfyReady ? "本机环境已就绪" : "尚未安装环境", directory: "/synthetic/ComfyUI",
            downloadBytes: 1000, requiredBytes: 1000,
          };
        default: throw new Error("Unexpected IPC " + command);
      }
    },
  };
  useStore.setState({ projects: [], cloudAuth: { logged_in: true, user_id: "fixture-user", display_name: "测试用户" } });

  function QuickTransferFixture() {
    const destinations = useQuickTransferDestinations(true, null);
    const network = useQuickTransferAddresses(true, () => {});
    return <section className="quick-transfer-content">
      <QuickTransferReceiveDestination destinations={destinations} active={null} locked={false} disabled={false} />
      <QuickTransferNetwork network={network} activeAddress="" active={false} disabled={false} />
    </section>;
  }
  function DeliveryFixture() {
    const [open, setOpen] = useState(false);
    return <><button onClick={() => setOpen(true)}>打开分镜交付</button>
      {open && <ShotBoardDelivery mode="note" rows={[]} assetId="asset" sourceHash="fixture" onClose={() => setOpen(false)} />}
    </>;
  }
  const panels = {
    text: <TextDocumentEditor asset={asset} />,
    transfer: <QuickTransferFixture />,
    delivery: <DeliveryFixture />,
    account: <SidebarAccount />,
    comfy: <div className="workflow-card"><header>
      <ComfyEnvironmentControl node={{}} disabled={false} onChange={() => {}} />
    </header></div>,
  };
  const panel = new URLSearchParams(window.location.search).get("panel");
  createRoot(document.getElementById("root")).render(<>{panels[panel]}<button>下一个入口</button></>);
`;

test("desktop native control replacements", async t => {
  const server = await createServer({
    cacheDir: ".tmp/ux-p3-native-controls-vite",
    server: { host: "127.0.0.1", strictPort: false, hmr: false, watch: null },
    plugins: [{
      name: "native-controls-fixture",
      resolveId(id) { if (id === fixturePath) return fixtureId; },
      load(id) { if (id === fixtureId) return transformWithEsbuild(fixture, "fixture.tsx", { jsx: "automatic" }); },
      configureServer(vite) {
        vite.middlewares.use("/native-controls.html", (_request, response) => {
          response.setHeader("Content-Type", "text/html; charset=utf-8");
          response.end(`<!doctype html><html lang="zh-CN" data-theme="light"><div id="root"></div><script type="module" src="${fixturePath}"></script></html>`);
        });
      },
    }],
  });
  t.after(() => server.close());
  await server.listen();
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ reducedMotion: "reduce" });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const { port } = server.httpServer.address();
  const show = panel => page.goto(`http://127.0.0.1:${port}/native-controls.html?panel=${panel}`);
  const button = (scope, name) => scope.getByRole("button", { name, exact: true });
  const dialog = name => page.getByRole("dialog", { name, exact: true });
  const listbox = name => page.getByRole("listbox", { name, exact: true });
  const focused = name => page.waitForFunction(name => document.activeElement?.textContent.trim() === name, name);

  await t.test("dirty text waits for confirmation and clean text reloads directly", async () => {
    await show("text");
    const source = page.getByRole("textbox", { name: "文本内容" });
    const reload = button(page, "重新读取原文件");
    const confirm = dialog("重新读取原文件？");
    await source.waitFor();
    await source.fill("未保存的文字");
    await reload.click();
    await confirm.getByText("重新读取会放弃当前未保存的更改，是否继续？", { exact: true }).waitFor();
    await focused("取消");
    assert.equal(await page.evaluate(() => window.controls.reads), 1);
    await button(confirm, "取消").click();
    await confirm.waitFor({ state: "hidden" });
    assert.equal(await source.inputValue(), "未保存的文字");
    assert.equal(await reload.evaluate(el => el === document.activeElement), true);
    await page.evaluate(() => { window.controls.diskText = "重新读取的原文"; });
    await reload.click();
    await button(confirm, "确认重新读取").and(page.locator(".is-danger")).click();
    await page.waitForFunction(() => document.querySelector("textarea")?.value === "重新读取的原文");
    await reload.click();
    await page.waitForFunction(() => window.controls.reads === 3);
    assert.equal(await confirm.count(), 0);
  });

  await t.test("quick transfer retries the destination and selects a LAN address", async () => {
    await show("transfer");
    const destination = page.getByRole("combobox", { name: "接收到", exact: true });
    const address = page.getByRole("combobox", { name: "局域网地址", exact: true });
    await page.getByRole("alert").getByText("暂时无法读取接收落点，请重新读取。").waitFor();
    assert.equal(await destination.isDisabled(), true);
    const retry = button(page, "重新读取");
    await retry.click();
    await retry.waitFor({ state: "hidden" });
    await destination.click();
    await listbox("接收到").getByRole("option", { name: "测试项目" }).waitFor();
    assert.equal(await page.evaluate(() => window.controls.listReads), 2);
    await destination.press("Escape");
    await address.click();
    await listbox("局域网地址").getByRole("option", { name: "192.168.1.21", exact: true }).click();
    assert.equal(await address.innerText(), "192.168.1.21");
  });

  await t.test("shot delivery shows the empty state and accepts a project selection", async () => {
    await show("delivery");
    await button(page, "打开分镜交付").click();
    const delivery = dialog("生成画板分镜卡");
    const project = delivery.getByRole("combobox", { name: "目标项目", exact: true });
    const submit = button(delivery, "生成到画板");
    await delivery.getByRole("status").getByText("暂无可用项目，请先创建项目后再交付").waitFor();
    assert.equal(await project.count(), 0);
    assert.equal(await submit.isDisabled(), true);
    await page.evaluate(() => { const { project, store } = window.controls; store.setState({ projects: [project] }); });
    await project.press("Enter");
    await listbox("目标项目").getByRole("option", { name: "测试项目", exact: true }).click();
    assert.equal(await project.innerText(), "测试项目");
    assert.equal(await submit.isEnabled(), true);
    await project.press("Enter");
    await project.press("Escape");
    await listbox("目标项目").waitFor({ state: "hidden" });
    assert.equal(await delivery.isVisible(), true);
  });

  await t.test("sidebar menu moves focus, wraps, and dismisses with Escape or Tab", async () => {
    await show("account");
    const account = button(page, "测试用户，账号与设置");
    const menu = page.getByRole("menu", { name: "账号与设置" });
    await account.press("Enter");
    await focused("升级账号");
    for (const [key, name] of [["ArrowUp", "登出"], ["ArrowDown", "升级账号"], ["ArrowDown", "设置"], ["End", "登出"], ["Home", "升级账号"]]) {
      await page.keyboard.press(key);
      await focused(name);
    }
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });
    assert.equal(await account.evaluate(el => el === document.activeElement), true);
    await account.press("Enter");
    await focused("升级账号");
    await page.keyboard.press("Tab");
    await menu.waitFor({ state: "hidden" });
    await focused("下一个入口");
  });

  await t.test("Comfy closes explicitly and shares a single lock across both directory pickers", async () => {
    await show("comfy");
    const dot = page.locator(".comfy-environment-dot");
    const environment = dialog("本地部署工作流环境设置");
    const close = environment.getByRole("link", { name: "关闭环境设置", exact: true });
    await dot.click();
    assert.equal(await environment.evaluate(el => getComputedStyle(el).borderRadius), "0px");
    const existing = button(environment, "选择已有 ComfyUI");
    const installLocation = button(environment, "安装位置");
    await existing.and(page.locator(":enabled")).waitFor();
    await close.focus();
    await environment.locator(".comfy-environment-action").first().hover();
    const hint = environment.getByRole("tooltip");
    await hint.waitFor();
    await page.keyboard.press("Escape");
    await hint.waitFor({ state: "hidden" });
    assert.equal(await environment.isVisible(), true);
    await close.press("Enter");
    await environment.waitFor({ state: "hidden" });
    assert.equal(await dot.evaluate(el => el === document.activeElement), true);
    await dot.click();
    await installLocation.and(page.locator(":enabled")).waitFor();
    await environment.evaluate(el => {
      const [existing, location] = el.querySelectorAll(".comfy-environment-actions button");
      location.click();
      existing.click();
      location.click();
    });
    assert.equal(await page.evaluate(() => window.controls.pickerCalls), 1);
    assert.equal(await existing.isDisabled(), true);
    assert.equal(await installLocation.isDisabled(), true);
    await page.evaluate(() => window.controls.finishPick(null));
    await existing.click();
    await page.evaluate(() => window.controls.finishPick("/synthetic/existing"));
    await environment.waitFor({ state: "hidden" });
    assert.equal(await page.evaluate(() => window.controls.pickerCalls), 2);
    assert.equal(await dot.getAttribute("aria-haspopup"), null);
  });

  assert.deepEqual(errors, []);
});
