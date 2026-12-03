import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServer, transformWithEsbuild } from "vite";
import { chromium } from "../../html-renderer/node_modules/playwright/index.mjs";

process.chdir(fileURLToPath(new URL("../", import.meta.url)));
const fixturePath = "/media-tools-fixture.tsx";
const fixtureId = "\0" + fixturePath;
const fixture = `
  import { createRoot } from "react-dom/client";
  import "/src/styles.css";
  import "/src/components/TacticalDialogs.css";
  import "/src/components/IndustrialTheme.css";
  import { MediaToolsSetupDialog } from "/src/components/MediaToolsSetupDialog";
  import { ensureMediaTools } from "/src/lib/mediaTools";
  import { quoteVideoAnalysis, startVideoAnalysis } from "/src/lib/videoAnalysis";
  import { shotFrameLoader } from "/src/components/videoShots/ShotFrame";
  import { api } from "/src/lib/api";

  const callbacks = new Map();
  const listeners = new Map();
  const progressEvent = "media-tools://progress";
  const state = window.fixture = {
    ready: false, calls: [], results: [], nextCallback: 0, progressListeners: () => listeners.size,
    statusError: undefined,
    directEnsure: () => ensureMediaTools(),
    frames: shotFrameLoader("asset", "v1"),
    progress(phase, bytes, message) {
      for (const [handler, event] of listeners) {
        if (event === progressEvent) callbacks.get(handler)?.({
          event, id: handler, payload: { phase, downloadedBytes: bytes, totalBytes: 80_000_000, message },
        });
      }
    },
    complete() {
      state.ready = true;
      state.resolveSetup({ ready: true });
    },
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: (_, id) => listeners.delete(id) };
  window.__TAURI_INTERNALS__ = {
    transformCallback(callback) {
      const id = ++state.nextCallback;
      callbacks.set(id, callback);
      return id;
    },
    async invoke(command, args) {
      state.calls.push(command);
      if (command === "media_tools_status") {
        if (state.statusError !== undefined) throw state.statusError;
        return state.ready === undefined ? undefined : { ready: state.ready };
      }
      if (command === "media_tools_ensure") return new Promise((resolve, reject) => {
        state.resolveSetup = resolve;
        state.rejectSetup = reject;
      });
      if (command === "media_tools_cancel") state.rejectSetup(new Error("已取消准备视频处理组件"));
      if (command === "plugin:event|listen") {
        listeners.set(args.handler, args.event);
        return args.handler;
      }
      if (command === "plugin:event|unlisten") listeners.delete(args.eventId);
      if (["video_analysis_quote", "video_analysis_start", "extract_video_audio"].includes(command)) return command;
    },
  };
  const track = operation => operation.then(
    result => state.results.push(result),
    error => state.results.push(error.message),
  );
  const start = () => startVideoAnalysis("asset", "owner", {
    durationSeconds: 2, durationMs: 2000, sourceHash: "v1", segmentCount: 1,
    credits: 5, pricingVersion: 4, chargeRequired: true, cloudPending: false,
  });
  createRoot(document.getElementById("root")).render(<>
    <button onClick={() => track(quoteVideoAnalysis("asset"))}>视频报价</button>
    <button onClick={() => track(start())}>视频分析</button>
    <button onClick={() => {
      void track(start());
      void track(api.extractVideoAudio("asset.mp4", "operation"));
    }}>并行处理</button>
    <MediaToolsSetupDialog />
  </>);
`;

test("media component setup", async t => {
  const server = await createServer({
    cacheDir: ".tmp/media-tools-setup-vite",
    server: { host: "127.0.0.1", port: 1684, strictPort: false, hmr: false, watch: null },
    plugins: [{
      name: "media-tools-test-fixture",
      resolveId(id) { if (id === fixturePath) return fixtureId; },
      load(id) {
        if (id === fixtureId) return transformWithEsbuild(fixture, "media-tools-fixture.tsx", { jsx: "automatic" });
      },
      configureServer(vite) {
        vite.middlewares.use("/media-tools-fixture.html", (_request, response) => {
          response.setHeader("Content-Type", "text/html; charset=utf-8");
          response.end(`<!doctype html><html lang="zh-CN" data-theme="dark"><meta charset="utf-8"><div id="root"></div><script type="module" src="${fixturePath}"></script></html>`);
        });
      },
    }],
  });
  t.after(() => server.close());
  await server.listen();
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());

  async function open(subtest, options = {}) {
    const page = await browser.newPage(options);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    subtest.after(async () => {
      await page.close();
      assert.deepEqual(errors, []);
    });
    await page.goto(server.resolvedUrls.local[0] + "media-tools-fixture.html");
    await page.getByRole("button", { name: "视频分析" }).waitFor();
    return { page, dialog: page.getByRole("dialog", { name: "准备视频处理组件" }) };
  }

  const calls = page => page.evaluate(() => window.fixture.calls);
  const waitForAttempts = (page, count) => page.waitForFunction(
    count => window.fixture.calls.filter(command => command === "media_tools_ensure").length === count, count,
  );
  const waitForResults = (page, count) => page.waitForFunction(count => window.fixture.results.length === count, count);

  await t.test("preview quotes directly even before media tools are ready", async subtest => {
    const { page, dialog } = await open(subtest);
    await page.getByRole("button", { name: "视频报价" }).click();
    await waitForResults(page, 1);
    assert.deepEqual(await calls(page), ["video_analysis_quote"]);
    assert.equal(await dialog.count(), 0);
  });

  await t.test("cancelling a frame loader settles queued and subsequent thumbnails", async subtest => {
    const { page, dialog } = await open(subtest);
    await page.evaluate(() => {
      const { frames, results } = window.fixture;
      for (let i = 0; i < 15; i++) frames(i, value => results.push(value));
    });
    await waitForAttempts(page, 1);
    await dialog.getByRole("button", { name: "取消" }).click();
    await waitForResults(page, 15);
    await page.evaluate(() => window.fixture.frames(15, value => window.fixture.results.push(value)));
    assert.deepEqual(await page.evaluate(() => window.fixture.results), Array(16).fill(null));
    assert.equal((await calls(page)).filter(command => command === "media_tools_ensure").length, 1);
    assert.ok(!(await calls(page)).includes("video_shots_frame"));
  });

  await t.test("shows real progress and resumes two operations after one download", async subtest => {
    const { page, dialog } = await open(subtest);
    await page.getByRole("button", { name: "并行处理" }).click();
    await dialog.getByText("首次使用视频分析", { exact: false }).waitFor();
    await waitForAttempts(page, 1);
    assert.deepEqual(await calls(page), ["media_tools_status", "plugin:event|listen", "media_tools_ensure"]);
    await page.evaluate(() => window.fixture.progress("downloading", 32_000_000, "正在下载视频处理组件"));
    await dialog.getByText("32.0 / 80.0 MB").waitFor();
    assert.equal(await dialog.getByRole("progressbar").getAttribute("aria-valuenow"), "40");
    await page.evaluate(() => window.fixture.progress("verifying", 80_000_000, "正在校验下载文件"));
    await dialog.getByRole("status").getByText("正在校验下载文件").waitFor();
    assert.equal(await dialog.getByRole("progressbar").getAttribute("aria-valuenow"), "100");
    await page.evaluate(() => window.fixture.complete());
    await dialog.waitFor({ state: "hidden" });
    await waitForResults(page, 2);
    assert.deepEqual(await page.evaluate(() => window.fixture.results.sort()), ["extract_video_audio", "video_analysis_start"]);
    assert.equal(await page.evaluate(() => window.fixture.progressListeners()), 0);
  });

  await t.test("cancels without invoking the operation and allows a fresh attempt", async subtest => {
    const { page, dialog } = await open(subtest);
    const trigger = page.getByRole("button", { name: "视频分析" });
    await trigger.click();
    await waitForAttempts(page, 1);
    await dialog.getByRole("button", { name: "取消" }).click();
    await dialog.waitFor({ state: "hidden" });
    await waitForResults(page, 1);
    assert.match(await page.evaluate(() => window.fixture.results[0]), /已取消准备视频处理组件/);
    assert.equal((await calls(page)).includes("video_analysis_start"), false);
    assert.equal(await trigger.evaluate(element => element === document.activeElement), true);
    await trigger.click();
    await waitForAttempts(page, 2);
    await page.evaluate(() => window.fixture.complete());
    await waitForResults(page, 2);
    assert.equal((await calls(page)).filter(command => command === "video_analysis_start").length, 1);
  });

  await t.test("offers a one-click retry after a network error and resumes the original action", async subtest => {
    const { page, dialog } = await open(subtest, { reducedMotion: "reduce" });
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await page.getByRole("button", { name: "视频分析" }).click();
    await waitForAttempts(page, 1);
    const transitionSeconds = await dialog.locator(".media-tools-setup-fill")
      .evaluate(element => Number.parseFloat(getComputedStyle(element).transitionDuration));
    assert.ok(transitionSeconds < 0.001, "reduced motion should make progress updates immediate");
    await page.evaluate(() => window.fixture.rejectSetup(new Error("connection refused")));
    await dialog.getByRole("alert").getByText(/请检查网络后重试/).waitFor();
    assert.equal(await page.evaluate(() => window.fixture.directEnsure()), false);
    assert.equal((await calls(page)).includes("video_analysis_start"), false);
    await dialog.getByRole("button", { name: "重试" }).click();
    await waitForAttempts(page, 2);
    await page.evaluate(() => window.fixture.complete());
    await waitForResults(page, 1);
    assert.deepEqual(await page.evaluate(() => window.fixture.results), ["video_analysis_start"]);
  });

  await t.test("ready or legacy IPC responses bypass the dialog", async subtest => {
    const { page, dialog } = await open(subtest);
    for (const [index, response] of ["ready", "undefined", "error", "string"].entries()) {
      await page.evaluate(value => {
        const fixture = window.fixture;
        const message = "Unexpected IPC: media_tools_status";
        fixture.ready = value === "ready" ? true : undefined;
        if (value === "error") fixture.statusError = new Error(message);
        if (value === "string") fixture.statusError = message;
      }, response);
      await page.getByRole("button", { name: "视频分析" }).click();
      await waitForResults(page, index + 1);
      assert.equal(await dialog.count(), 0);
    }
    assert.deepEqual(await calls(page), [
      "media_tools_status", "video_analysis_start",
      "media_tools_status", "video_analysis_start",
      "media_tools_status", "video_analysis_start",
      "media_tools_status", "video_analysis_start",
    ]);
  });
});
