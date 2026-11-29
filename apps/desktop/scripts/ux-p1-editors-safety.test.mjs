import assert from "node:assert/strict";
import { resolve } from "node:path";
import { createServer } from "vite";
import { chromium } from "../../html-renderer/node_modules/playwright/index.mjs";

const fixturePath = "/editor-safety-fixture.tsx";
const fixtureId = resolve(fixturePath.slice(1)).replaceAll("\\", "/");
const fixture = `
  import React, { useState } from "react";
  import { createRoot } from "react-dom/client";
  import "/src/styles.css";
  import { useStore } from "/src/store";
  import { TextWorkspace } from "/src/components/TextWorkspace";
  import { ReplicationTaskPanel } from "/src/components/ReplicationTaskPanel";
  import { ImageAnnotator } from "/src/components/ImageAnnotator";
  import { AudioDetailPlayer } from "/src/components/AudioDetailPlayer";

  const w = window;
  w.summary = { textWrites: [], textFailures: 0, taskWrites: [], taskFailures: 0, audioWrites: [], updates: [] };
  const put = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function (entry, ...args) {
    if (this.name === "documents") {
      if (w.failTextSave && entry.title === "未保存的标题") {
        w.summary.textFailures++;
        throw new Error("磁盘空间不足，请释放空间后重试。");
      }
      w.summary.textWrites.push(entry.title);
    }
    return put.call(this, entry, ...args);
  };
  const image = { id: "image", name: "原图", store_path: "/image.png", ext: "png", width: 640, height: 480 };
  const audio = { id: "audio", name: "原音频", store_path: "/audio.wav", ext: "wav", duration: 8 };
  const canvas = document.createElement("canvas");
  canvas.width = image.width; canvas.height = image.height;
  const imageUrl = canvas.toDataURL();
  useStore.setState({ assets: [image], activeProjectId: "test" });
  w.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
  w.__TAURI_INTERNALS__ = {
    convertFileSrc: path => path,
    transformCallback: () => 1,
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
    invoke: async (command, { action, data } = {}) => {
      if (command === "material_catalog") return { tags: [], collections: [], prompts: [], tag_asset_ids: {} };
      if (command === "count_assets") return 0;
      if (command === "canvas_frequent_assets") return { threshold: 3, frequent: [], pinned: [] };
      if (command === "plugin:event|listen") return 1;
      if (command === "read_image_data_url") return imageUrl;
      if (command === "audio_waveform") return {
        sourceVersion: "audio-v1", duration: 8, sampleRate: 8000, channels: 1,
        framesPerPeak: 16000, totalFrames: 64000, peaks: Array(4).fill([-.4, .5]),
      };
      if (command === "video_replication") {
        if (action === "case-save") {
          if (w.failTaskSave) { w.summary.taskFailures++; throw new Error("磁盘空间不足，请释放空间后重试。"); }
          w.summary.taskWrites.push(data.shareText);
          return data;
        }
        if (action === "capabilities") return { services: [] };
      }
      return [];
    },
  };
  function App() {
    const [mode, setMode] = useState("");
    const exit = destination => { w.summary.destination = destination; setMode(""); };
    return <>
      <button onClick={() => setMode("text")}>打开文本工作区</button>
      <button onClick={() => setMode("task")}>打开复刻任务</button>
      <button onClick={() => useStore.getState().openAnnotator(image.id)}>打开图片标注</button>
      <button onClick={() => setMode("audio")}>打开音频</button>
      <ImageAnnotator />
      {mode === "text" && <TextWorkspace initialDocument={{ title: "原始标题", markdown: "原始内容" }}
        onClose={document => { w.summary.closedText = document; exit("text"); }} onAddToComposer={async () => {}} />}
      {mode === "task" && <ReplicationTaskPanel initial={{ id: "task", title: "复刻任务", sourceMethod: "douyin", shareText: "" }}
        defaults={{ persona: "", rules: "" }} projectId="test" ensureProject={async () => {}}
        onClose={() => exit("close")} onBack={() => exit("back")} onUpdate={value => w.summary.updates.push(value.shareText)} />}
      {mode === "audio" && <AudioDetailPlayer asset={audio} path={audio.store_path} sourceKey="v1"
        onSaveTrim={async request => {
          w.summary.audioWrites.push(request);
          await new Promise(resolve => { w.releaseAudioTrim = resolve; });
          return audio;
        }} />}
    </>;
  }
  createRoot(document.getElementById("root")).render(<App />);
`;
const server = await createServer({
  cacheDir: ".tmp/ux-p1-editors-safety-vite",
  server: { host: "127.0.0.1", port: 1588, strictPort: true, hmr: false, watch: null },
  plugins: [{
    name: "editor-safety-fixture",
    resolveId(id) { if (id === fixturePath) return fixtureId; },
    load(id) { if (id === fixtureId) return fixture; },
    configureServer(vite) {
      vite.middlewares.use("/editor-safety.html", (_request, response) => {
        response.setHeader("Content-Type", "text/html; charset=utf-8");
        response.end(`<!doctype html><div id="root"></div><script type="module" src="${fixturePath}"></script>`);
      });
    },
  }],
});
await server.listen();
const browser = await chromium.launch({ channel: "chrome", headless: true });
const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
page.setDefaultTimeout(12000);
const errors = [];
page.on("pageerror", error => errors.push(error.stack ?? error.message));
const button = (scope, name) => scope.getByRole("button", { name, exact: true });
const dialog = name => page.getByRole("dialog", { name, exact: true });
const focused = text => page.waitForFunction(text => document.activeElement?.textContent.trim() === text, text);
const summary = () => page.evaluate(() => window.summary);
const recovery = dialog("自动保存失败");

try {
  const { port } = server.httpServer.address();
  await page.goto(`http://127.0.0.1:${port}/editor-safety.html`);

  const workspace = dialog("文本编辑器");
  const title = workspace.getByRole("textbox", { name: "文档名称" });
  await button(page, "打开文本工作区").click();
  await title.fill("已保存的标题");
  await workspace.getByTitle("已自动保存到本机").waitFor();
  await page.evaluate(() => { window.failTextSave = true; });
  await title.fill("未保存的标题");
  await button(workspace, "返回").click();
  await recovery.getByRole("alert").filter({ hasText: "磁盘空间不足" }).waitFor();
  await focused("重试保存");
  const textFailures = (await summary()).textFailures;
  await button(recovery, "重试保存").click();
  await page.waitForFunction(count => window.summary.textFailures > count, textFailures);
  await button(recovery, "放弃未保存更改并关闭").click();
  await workspace.waitFor({ state: "detached" });
  assert.equal((await summary()).closedText.title, "已保存的标题", "discard returns the last saved source document");

  await button(page, "打开文本工作区").click();
  await title.fill("未保存的标题");
  await button(workspace, "返回").click();
  await recovery.waitFor();
  await page.evaluate(() => { window.failTextSave = false; });
  await button(recovery, "重试保存").click();
  await workspace.waitFor({ state: "detached" });
  assert.equal((await summary()).closedText.title, "未保存的标题");
  assert.ok((await summary()).textWrites.includes("未保存的标题"));

  const task = dialog("复刻任务");
  const shareText = task.getByRole("textbox", { name: "抖音分享内容" });
  await button(page, "打开复刻任务").click();
  await page.evaluate(() => { window.failTaskSave = true; });
  await shareText.fill("任务草稿");
  await button(task, "全部任务").click();
  await recovery.getByRole("alert").filter({ hasText: "磁盘空间不足" }).waitFor();
  const taskFailures = (await summary()).taskFailures;
  await button(recovery, "重试保存").click();
  await page.waitForFunction(count => window.summary.taskFailures > count, taskFailures);
  await page.evaluate(() => { window.failTaskSave = false; });
  await button(recovery, "放弃未保存更改并返回").click();
  await task.waitFor({ state: "detached" });
  assert.equal((await summary()).destination, "back");
  assert.deepEqual((await summary()).updates, []);
  assert.deepEqual((await summary()).taskWrites, [], "discard skips the unmount save");

  await button(page, "打开复刻任务").click();
  await page.evaluate(() => { window.failTaskSave = true; });
  await shareText.fill("重试可恢复的任务草稿");
  await page.keyboard.press("Escape");
  await recovery.waitFor();
  await button(recovery, "放弃未保存更改并关闭").waitFor();
  await focused("重试保存");
  await page.keyboard.press("Escape");
  await recovery.waitFor({ state: "detached" });
  assert.equal(await shareText.inputValue(), "重试可恢复的任务草稿");
  await button(task, "关闭").click();
  await recovery.waitFor();
  await page.evaluate(() => { window.failTaskSave = false; });
  await button(recovery, "重试保存").click();
  await task.waitFor({ state: "detached" });
  assert.equal((await summary()).destination, "close");
  assert.deepEqual((await summary()).updates, ["重试可恢复的任务草稿"]);

  await button(page, "打开复刻任务").click();
  await page.evaluate(() => { window.failTaskSave = true; });
  await shareText.fill("舍弃后关闭的任务草稿");
  await button(task, "关闭").click();
  await button(recovery, "放弃未保存更改并关闭").click();
  await task.waitFor({ state: "detached" });
  assert.equal((await summary()).destination, "close");
  assert.deepEqual((await summary()).updates, ["重试可恢复的任务草稿"]);

  const annotation = dialog("图片标注");
  const abandon = dialog("放弃未保存的标注修改？");
  await button(page, "打开图片标注").click();
  await annotation.locator("svg.cursor-crosshair").waitFor();
  await annotation.getByTitle("关闭（Esc）").click();
  await annotation.waitFor({ state: "detached" });
  assert.equal(await abandon.count(), 0);
  await button(page, "打开图片标注").click();
  await annotation.locator("svg.cursor-crosshair").waitFor();
  await annotation.getByTitle("右转 90°", { exact: true }).click();
  await page.keyboard.press("Escape");
  await abandon.waitFor();
  await focused("继续编辑");
  await button(abandon, "放弃并关闭").focus();
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "关闭");
  await page.keyboard.press("Escape");
  await abandon.waitFor({ state: "detached" });
  await annotation.getByText("已裁剪/旋转", { exact: false }).waitFor();
  await annotation.getByTitle("关闭（Esc）").click();
  await button(abandon, "继续编辑").click();
  assert.equal(await button(annotation, "覆盖原文件").isEnabled(), true);
  await annotation.getByTitle("关闭（Esc）").click();
  await button(abandon, "放弃并关闭").click();
  await annotation.waitFor({ state: "detached" });

  await button(page, "打开音频").click();
  const player = page.getByRole("region", { name: "音频播放器", exact: true });
  const overwrite = dialog("覆盖原音频？");
  await button(player, "裁剪音频").click();
  await player.getByRole("spinbutton", { name: "入点秒数" }).fill("1");
  await button(player, "覆盖原音频").click();
  await focused("取消");
  assert.equal(await button(overwrite, "取消").getAttribute("class"), "app-modal-button");
  assert.match(await button(overwrite, "确认覆盖").getAttribute("class"), /\bapp-modal-button is-danger\b/);
  await button(overwrite, "取消").click();
  assert.deepEqual((await summary()).audioWrites, []);
  await button(player, "覆盖原音频").click();
  await button(overwrite, "确认覆盖").click();
  await page.waitForFunction(() => window.releaseAudioTrim);
  assert.equal(await button(player, "正在覆盖…").isDisabled(), true);
  assert.equal((await summary()).audioWrites.length, 1);
  await page.evaluate(() => window.releaseAudioTrim());
  await player.getByText("已覆盖原音频", { exact: true }).waitFor();

  assert.deepEqual(errors, []);
  console.log("PASS editor safety: text and replication failure recovery, annotation discard, audio overwrite styling and submission");
} catch (error) {
  console.error({ pageErrors: errors, visibleText: (await page.locator("body").innerText()).slice(0, 500) });
  throw error;
} finally {
  await browser.close();
  await server.close();
}
