import assert from "node:assert/strict";
import { createServer } from "vite";
import { chromium } from "../../html-renderer/node_modules/playwright/index.mjs";

const fixture = "virtual:canvas-wheel-space-keys";
const server = await createServer({
  cacheDir: ".tmp/canvas-wheel-space-keys/vite",
  server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false, watch: null },
  plugins: [{
    name: "canvas-wheel-space-keys-fixture",
    resolveId(id) { if (id === fixture) return "\0" + fixture; },
    load(id) {
      if (id !== "\0" + fixture) return;
      return `
        import "/scripts/fixtures/project-rename/preview.tsx";
        import "/src/components/IndustrialCanvas.css";
        import { newWorkflowNode } from "/src/lib/canvasWorkflow.ts";
        import { canvasWorkflowController } from "/src/lib/canvasWorkflowRuntime.ts";

        const base = { projectId: "p", threadId: null, role: null, positionLocked: false,
          hiddenAt: null, createdAt: 1, updatedAt: 1, width: 210, height: 160, zIndex: 1 };
        const notes = [
          ["document", 35, 65, "剧本"],
          ["text", 270, 65, "内容"],
          ["section", 35, 255, "分区"],
        ].map(([type, x, y, title]) => ({
          ...base, id: type, kind: "note", assetId: null, x, y,
          payloadJson: JSON.stringify({ schema_version: 1, note_type: type, title, text: title, cells: [], member_ids: [] }),
        }));
        const asset = {
          id: "asset", name: "回归图片", ext: "svg", source: "imported", width: 210, height: 160,
          store_path: "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="210" height="160"><rect width="210" height="160" fill="gray"/></svg>'),
        };
        const image = { ...base, id: "image", kind: "asset", assetId: asset.id, x: 270, y: 255,
          payloadJson: JSON.stringify({ schema_version: 1, snapshot: { name: asset.name, width: asset.width, height: asset.height } }) };
        let workflow = { revision: 0, document: { schema_version: 1, run: null,
          nodes: [
            { ...newWorkflowNode("instruction", 580, 65, "codex"), id: "source", prompt: "连接回归" },
            { ...newWorkflowNode("generation", 1120, 155, "codex"), id: "target" },
          ],
          cardNames: { source: "指令回归", target: "生成回归", document: "剧本", text: "内容", section: "分区", image: "回归图片" } } };
        window.fixtureStore.setState({ assets: [asset] });
        const invoke = window.__TAURI_INTERNALS__.invoke;
        window.__TAURI_INTERNALS__.invoke = async (command, args) => {
          if (command === "project_canvas_get") {
            return { ...await invoke(command, args), nodes: [...notes, image],
              view: { projectId: "p", panX: 0, panY: 0, zoom: 1, sourcePanelWidth: 300, viewMode: "canvas", timelineScope: "all" } };
          }
          if (command === "project_canvas_visible_nodes") return [...notes, image];
          if (command === "folder_connections") return [];
          if (command === "get_assets_by_ids") return args.assetIds.includes(asset.id) ? [asset] : [];
          if (command === "canvas_workflow_get") return structuredClone(workflow);
          if (command === "canvas_workflow_save") {
            if (window.failWorkflowSave) throw new Error("模拟写入失败");
            workflow = { revision: workflow.revision + 1, document: structuredClone(args.document) };
            return workflow.revision;
          }
          return invoke(command, args);
        };
        window.savedWorkflow = () => workflow.document;
        window.workflowController = canvasWorkflowController("p");
      `;
    },
  }],
});

await server.listen();
let browser;
try {
  browser = await chromium.launch({ channel: "chrome", headless: true });
  const page = await browser.newPage({ viewport: { width: 1450, height: 1000 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(10000);
  await page.route("**/canvas-wheel-space-keys.html", route => route.fulfill({
    contentType: "text/html",
    body: `<!doctype html><html lang="zh-CN" data-theme="dark"><meta charset="utf-8">
      <style>.app-shell > div:first-child { display: none !important }
        .app-shell .canvas-workspace { height: 92vh }</style><div id="root"></div>
      <script type="module" src="/@id/${fixture}"></script></html>`,
  }));
  await page.goto(`${server.resolvedUrls.local[0]}canvas-wheel-space-keys.html`);
  const stage = page.locator("[data-canvas-stage]");
  const plane = stage.locator(".canvas-plane");
  const snap = page.getByRole("button", { name: "吸附对齐", exact: true });
  const source = stage.locator('[data-workflow-card="source"]');
  const output = source.getByRole("button", { name: "添加下游", exact: true });
  const draft = stage.locator(".workflow-wires .is-draft");
  const panReady = () => stage.evaluate(element => element.classList.contains("is-pan-ready"));
  await source.waitFor();
  await stage.focus();
  await page.keyboard.press("Shift+Digit1");
  for (const button of [snap, output]) {
    const pressed = await snap.getAttribute("aria-pressed");
    await button.focus();
    await page.keyboard.down("Space");
    assert.equal(await panReady(), false);
    await page.keyboard.up("Space");
    if (button === snap) assert.notEqual(await snap.getAttribute("aria-pressed"), pressed);
    else {
      await page.getByRole("menu").waitFor();
      await page.keyboard.press("Escape");
      await page.getByRole("menu").waitFor({ state: "hidden" });
    }
  }
  await stage.focus();
  await page.keyboard.down("Space");
  assert.equal(await panReady(), true);
  await page.keyboard.up("Space");
  assert.equal(await panReady(), false);
  for (const role of ["menu", "dialog", "alertdialog"]) {
    await page.evaluate(role => {
      const popup = document.createElement("div");
      popup.id = "wheel-space-popup";
      popup.setAttribute("role", role);
      if (role !== "menu") popup.setAttribute("aria-modal", "true");
      document.body.append(popup);
    }, role);
    await page.keyboard.down("Space");
    assert.equal(await panReady(), false, role);
    await page.keyboard.up("Space");
    await page.locator("#wheel-space-popup").evaluate(element => element.remove());
  }

  const wheel = (target, options) => target.evaluate((element, options) =>
    !element.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 70, ...options })), options);
  const transform = () => plane.evaluate(element => element.style.transform);
  let before = await transform();
  assert.equal(await wheel(stage, { deltaX: 25 }), true, "the native stage listener cancels default panning");
  await page.waitForFunction(before => document.querySelector(".canvas-plane").style.transform !== before, before);
  const grid = stage.locator('[data-canvas-node-id="text"] .canvas-text-grid');
  before = await transform();
  assert.equal(await wheel(grid), false, "the content card keeps its native scroll");
  const workflowEditor = stage.locator('[data-workflow-card="target"] .workflow-prompt-editor');
  assert.equal(await wheel(workflowEditor), false, "the workflow editor keeps its native scroll");
  assert.equal(await transform(), before);
  const zoom = page.getByRole("button", { name: "重置缩放到 100%", exact: true });
  for (const options of [{ ctrlKey: true }, { metaKey: true }]) {
    const label = await zoom.textContent();
    assert.equal(await wheel(grid, { ...options, deltaY: -180 }), true, "modified wheel zooms the canvas over a content card");
    await page.waitForFunction(label => document.querySelector('[aria-keyshortcuts="Shift+0"] span').textContent !== label, label);
  }

  const title = page.getByRole("textbox", { name: "项目名称", exact: true });
  await zoom.click();
  const [x, y, left, top] = await stage.evaluate(element => {
    const rect = element.getBoundingClientRect();
    for (const fraction of [0.65, 0.75, 0.55]) {
      for (const distance of [340, 260, 160]) {
        const x = Math.round(rect.left + rect.width * fraction), y = Math.round(rect.top + distance);
        if ([x, x + 65].every(px => document.elementFromPoint(px, y) === element)) return [x, y, rect.left, rect.top];
      }
    }
    throw new Error('No unoccupied stage point');
  });
  const mode = expected => page.waitForFunction(expected => document.querySelector("[data-canvas-stage]")
    .classList.contains("is-wheel-zooming") === expected, expected);
  const camera = () => plane.evaluate(element => {
    const { a, e, f } = new DOMMatrix(element.style.transform);
    return { scale: a, x: e, y: f };
  });
  const wheelAtPointer = async deltaY => {
    const previous = await transform();
    await page.mouse.move(x, y);
    await page.mouse.wheel(0, deltaY);
    await page.waitForFunction(before => document.querySelector(".canvas-plane").style.transform !== before, previous);
    return camera();
  };
  const middle = () => page.mouse.click(x, y, { button: "middle" });
  const activate = async () => { await middle(); await mode(true); };
  const original = await camera();
  await page.mouse.move(x, y);
  await page.mouse.down({ button: "middle" });
  await page.mouse.move(x + 2, y + 1);
  await page.mouse.up({ button: "middle" });
  await mode(true);
  assert.deepEqual(await camera(), original, "sub-threshold movement does not pan");
  assert.equal(await stage.evaluate(el => getComputedStyle(el).cursor), "ns-resize");
  await page.getByRole("status").filter({ hasText: "滚轮缩放中" }).waitFor();
  const zoomed = await wheelAtPointer(-150);
  assert.ok(zoomed.scale > original.scale);
  for (const [cursor, before, after] of [[x - left, original.x, zoomed.x], [y - top, original.y, zoomed.y]]) {
    assert.ok(Math.abs((cursor - before) / original.scale - (cursor - after) / zoomed.scale) < 0.01, "scale is anchored at the mouse: " + JSON.stringify({ cursor, original, zoomed }));
  }
  assert.ok((await wheelAtPointer(150)).scale < zoomed.scale);
  assert.equal(await wheel(grid), false, "active middle zoom preserves card scroll");
  assert.equal(await wheel(workflowEditor), false, "active middle zoom preserves editor scroll");
  await middle();
  await mode(false);
  const ordinaryWheel = await camera();
  assert.deepEqual(await wheelAtPointer(70), { ...ordinaryWheel, y: ordinaryWheel.y - 70 });

  await zoom.click();
  const startPan = await camera();
  await page.mouse.move(x, y);
  await page.mouse.down({ button: "middle" });
  await page.mouse.move(x + 4, y);
  await page.mouse.up({ button: "middle" });
  await mode(false);
  assert.deepEqual(await camera(), { ...startPan, x: startPan.x + 4 }, "4px of movement pans the canvas");
  await page.mouse.move(x, y);
  await page.mouse.down({ button: "middle" });
  await page.mouse.move(x + 65, y);
  await page.mouse.move(x, y);
  await page.mouse.up({ button: "middle" });
  await mode(false);
  assert.deepEqual(await camera(), { ...startPan, x: startPan.x + 4 }, "a drag back to the start is not a click");

  for (const exit of [
    () => title.click(),
    () => page.keyboard.press("Escape"),
    () => page.evaluate(() => window.dispatchEvent(new Event("blur"))),
    () => page.evaluate(() => {
      const dialog = document.createElement("div");
      dialog.id = "middle-wheel-zoom-dialog";
      dialog.role = "dialog";
      dialog.setAttribute("aria-modal", "true");
      document.body.append(dialog);
    }),
    () => page.evaluate(() => window.fixtureStore.setState(state => ({ projectRouteRevision: state.projectRouteRevision + 1 }))),
  ]) {
    await activate();
    await exit();
    await mode(false);
    await page.evaluate(() => document.querySelector("#middle-wheel-zoom-dialog")?.remove());
  }
  await activate();
  await page.mouse.click(x, y, { button: "right" });
  await mode(false);
  const canvasMenu = page.getByRole("menu");
  await canvasMenu.waitFor();
  await page.keyboard.press("Escape");
  await canvasMenu.waitFor({ state: "hidden" });
  await grid.click({ button: "middle" });
  await mode(false);
  await activate();
  await page.waitForFunction(() => !document.querySelector("[data-canvas-stage]").classList.contains("is-wheel-zooming"), null, { timeout: 3000 });
  await stage.focus();
  await page.keyboard.press("Shift+Digit1");

  const savedTitle = await title.inputValue();
  await title.fill("取消这个项目名称");
  await title.press("Escape");
  assert.equal(await title.inputValue(), savedTitle);
  assert.equal(await title.evaluate(element => element === document.activeElement), false);
  assert.equal(await page.evaluate(() => window.calls.filter(call => call.command === "project_canvas_rename").length), 0);
  await title.fill("确认这个项目名称");
  await title.press("Enter");
  await page.waitForFunction(() => window.persistedProject().name === "确认这个项目名称");

  const name = source.getByRole("textbox", { name: "卡片名称", exact: true });
  await page.evaluate(() => {
    const controller = window.workflowController;
    const save = controller.save.bind(controller);
    window.renameAttempts = 0;
    controller.save = (document, options) => {
      if (document.cardNames?.source === "新指令名称" && ++window.renameAttempts === 1) {
        return Promise.reject(new Error("模拟名称提交失败"));
      }
      return save(document, options);
    };
  });
  await name.fill("新指令名称");
  await name.press("Enter");
  await source.getByRole("alert").filter({ hasText: "模拟名称提交失败" }).waitFor();
  assert.equal(await name.inputValue(), "新指令名称");
  await name.press("Enter");
  await page.waitForFunction(() => window.savedWorkflow().cardNames.source === "新指令名称");
  assert.equal(await page.evaluate(() => window.renameAttempts), 2);
  await name.fill("取消这个卡片名称");
  await name.press("Escape");
  assert.equal(await name.inputValue(), "新指令名称");
  assert.equal(await name.evaluate(element => element === document.activeElement), false);
  assert.equal(await page.evaluate(() => window.savedWorkflow().cardNames.source), "新指令名称");

  await stage.focus();
  await page.keyboard.press("Shift+Digit1");
  for (const theme of ["dark", "light"]) {
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    await snap.focus();
    // Plain Tab toggles the canvas library and can restore focus on the next frame.
    await page.keyboard.press("Shift+Tab");
    for (const id of ["document", "text", "section"]) {
      const node = stage.locator(`[data-canvas-node-id="${id}"]`);
      await node.focus();
      assert.deepEqual(await node.evaluate(element => {
        const style = getComputedStyle(element);
        return [element.matches(":focus-visible"), style.outlineWidth, style.outlineStyle, style.outlineOffset];
      }), [true, "1px", "solid", "2px"], `${theme}: ${id} keeps the keyboard outline`);
    }
  }
  const image = stage.locator('[data-canvas-node-id="image"]');
  await image.hover();
  await image.locator(".media-hover-mark").waitFor();
  assert.equal(await page.locator(".canvas-tactical-image-pixels, .canvas-tactical-telemetry").count(), 0);
  assert.equal(await page.getByText(/CANVAS \/ 01|CREATIVE WORKSPACE/).count(), 0);

  await output.hover();
  await page.mouse.down();
  await draft.waitFor({ state: "attached" });
  const hits = await stage.evaluate(async element => {
    const elementFromPoint = document.elementFromPoint;
    const samples = [];
    document.elementFromPoint = (x, y) => {
      if (y === 17) samples.push(x);
      return elementFromPoint.call(document, x, y);
    };
    try {
      for (const clientX of [11, 12, 13, 14]) {
        element.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, buttons: 1, clientX, clientY: 17 }));
      }
      const immediate = [...samples];
      await new Promise(resolve => requestAnimationFrame(resolve));
      return { immediate, samples };
    } finally { document.elementFromPoint = elementFromPoint; }
  });
  assert.deepEqual(hits, { immediate: [], samples: [14] }, "only the newest connection hit test runs per frame");
  await stage.focus();
  const blockedEscape = await stage.evaluate(element => {
    element.addEventListener("keydown", event => event.preventDefault(), { once: true });
    return element.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  assert.equal(blockedEscape, false);
  assert.equal(await draft.count(), 1, "a handled Escape must leave the draft active");
  await page.evaluate(() => {
    window.escapedToWindow = false;
    addEventListener("keydown", () => { window.escapedToWindow = true; }, { once: true });
  });
  await page.keyboard.press("Escape");
  await draft.waitFor({ state: "detached" });
  assert.equal(await page.evaluate(() => window.escapedToWindow), false);
  await page.mouse.up();

  await page.evaluate(async () => {
    window.failWorkflowSave = true;
    const controller = window.workflowController;
    await controller.save(controller.document).catch(() => {});
    // Re-enter the current route observer with the failed cached save.
    window.fixtureStore.setState(state => ({ projectRouteRevision: state.projectRouteRevision + 1 }));
  });
  const workflowAlert = page.getByRole("alert").filter({ hasText: "工作流保存失败" });
  await workflowAlert.getByRole("button", { name: "重试保存工作流", exact: true }).waitFor();
  assert.doesNotMatch(await workflowAlert.innerText(), /工作流加载失败/);
  assert.deepEqual(errors, []);
  console.log("PASS canvas keyboard boundaries, middle-wheel zoom, native scrolling, edit recovery, focus outlines and diagonal hover");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await server.close();
}
