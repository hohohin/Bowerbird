import assert from "node:assert/strict";
import test from "node:test";
import { createServer, transformWithEsbuild } from "vite";
import { chromium } from "../../html-renderer/node_modules/playwright/index.mjs";

const fixturePath = "/ux-p2-keyboard-fixture.tsx";
const fixtureId = "\0" + fixturePath;
const fixture = `
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { ModalShell } from "/src/components/ModalShell";
import { OverlayScrollbars } from "/src/components/OverlayScrollbars";
import { RenameDialog } from "/src/components/RenameDialog";
import { SourceBrowserPanel } from "/src/components/SourceBrowserPanel";
import { VideoPlayer } from "/src/components/VideoPlayer";
import { WorkflowAgentDetail } from "/src/components/WorkflowAgentDetail";
import { audioPreviewKey, audioPreviewSnapshot, playAudioPreview } from "/src/lib/audioPreview";
import { canvasWorkflowController } from "/src/lib/canvasWorkflowRuntime";
import "/src/styles.css";

const scenario = new URLSearchParams(location.search).get("scenario");
const media = { assetId: "preview", path: "/keyboard-silence.wav", sourceVersion: "1", duration: 20 };
const state = window.fixture = {
  calls: [], audioPhase: () => audioPreviewSnapshot(audioPreviewKey(media)).phase,
};
window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
window.__TAURI_INTERNALS__ = {
  convertFileSrc: path => path,
  transformCallback: () => 1,
  unregisterCallback() {},
  async invoke(command) {
    state.calls.push(command);
    if (command === "rename_asset") return new Promise((_, reject) => { state.rejectRename = reject; });
    if (command === "plugin:event|listen") return state.calls.length;
    return null;
  },
};
if (scenario === "agent") {
  canvasWorkflowController("fixture").document.runs = ["first", "second"].map(id => ({
    id, startId: "agent", threadId: id, order: ["agent"], status: "done", steps: { agent: { status: "done" } },
  }));
}

function Fixture() {
  const [lower, setLower] = useState(false);
  const [upper, setUpper] = useState(false);
  const [open, setOpen] = useState(true);
  return <>
    <button id="neutral">Focus outside</button>
    {(scenario === "modal" || scenario === "audio") && <>
      <button onClick={() => setLower(true)}>Open dialog</button>
      {lower && <ModalShell title="Lower dialog" onClose={() => setLower(false)}>
        <input aria-label="Lower input" data-modal-autofocus />
        <button onClick={() => setUpper(true)}>Open nested dialog</button>
        {upper && <ModalShell title="Upper dialog" onClose={() => setUpper(false)}>
          <input aria-label="Upper input" data-modal-autofocus />
        </ModalShell>}
      </ModalShell>}
    </>}
    {scenario === "rename" && <RenameDialog open={open} assetId="rename" currentName="原名称" onClose={() => setOpen(false)} />}
    {scenario === "scrollbar" && <>
      <OverlayScrollbars />
      <div id="viewport" tabIndex={0} style={{ overflow: "auto", width: 280, height: 120 }}>
        <div style={{ height: 800 }}>Scrollable content</div>
      </div>
      <button id="after-scroll">Next control</button>
    </>}
    {scenario === "audio" && <button onClick={() => playAudioPreview(media, 0, true, state)}>Play audio</button>}
    {(scenario === "explore" || scenario === "video") && <textarea id="editor" aria-label="Canvas editor" />}
    {scenario === "explore" && open && <div style={{ width: 800, height: 600, display: "flex" }}>
      <SourceBrowserPanel url="https://example.com/" closeOnEscape onClose={() => setOpen(false)} />
    </div>}
    {scenario === "video" && <VideoPlayer path={media.path} />}
    {scenario === "agent" && open &&
      <WorkflowAgentDetail projectId="fixture" nodeId="agent" graphNodes={[]} onOpenGeneration={() => {}} onClose={() => setOpen(false)} />}
  </>;
}
createRoot(document.getElementById("root")).render(<Fixture />);
`;

// A real, silent media source keeps the keyboard checks independent of FFmpeg and user files.
const sampleRate = 8000;
const wav = Buffer.alloc(44 + 20 * sampleRate * 2);
wav.write("RIFF", 0);
wav.writeUInt32LE(wav.length - 8, 4);
wav.write("WAVEfmt ", 8);
wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20);
wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(sampleRate, 24);
wav.writeUInt32LE(sampleRate * 2, 28);
wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34);
wav.write("data", 36);
wav.writeUInt32LE(wav.length - 44, 40);

test("desktop keyboard and focus boundaries", async t => {
  const server = await createServer({
    cacheDir: ".tmp/ux-p2-keyboard-vite",
    server: { host: "127.0.0.1", port: 0, hmr: false, watch: null },
    plugins: [{
      name: "keyboard-regression-fixture",
      resolveId(id) { if (id === fixturePath) return fixtureId; },
      load(id) {
        if (id === fixtureId) return transformWithEsbuild(fixture, "fixture.tsx", { jsx: "automatic" });
      },
      configureServer(vite) {
        vite.middlewares.use("/keyboard-regression.html", async (req, res, next) => {
          try {
            const html = await vite.transformIndexHtml("/keyboard-regression.html",
              `<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module" src="${fixturePath}"></script>`);
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            res.end(html);
          } catch (error) { next(error); }
        });
        vite.middlewares.use("/keyboard-silence.wav", (req, res) => {
          const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
          const start = range ? Number(range[1]) : 0;
          const end = range?.[2] ? Math.min(Number(range[2]), wav.length - 1) : wav.length - 1;
          if (range) {
            res.statusCode = 206;
            res.setHeader("Content-Range", `bytes ${start}-${end}/${wav.length}`);
          }
          res.setHeader("Content-Type", "audio/wav");
          res.setHeader("Accept-Ranges", "bytes");
          res.setHeader("Content-Length", end - start + 1);
          res.end(wav.subarray(start, end + 1));
        });
      },
    }],
  });
  t.after(() => server.close());
  await server.listen();
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ reducedMotion: "reduce" });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const neutral = page.locator("#neutral");
  const editor = page.getByRole("textbox", { name: "Canvas editor" });
  const openDialog = () => page.getByRole("button", { name: "Open dialog", exact: true }).click();
  const lower = page.getByRole("dialog", { name: "Lower dialog" });
  const dispatchKey = (target, key, options = {}) => target.evaluate((element, init) =>
    element.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })),
  { key, ...options });
  const calls = command => page.evaluate(command => window.fixture.calls.filter(call => call === command).length, command);

  async function openScenario(scenario) {
    await page.goto(`${server.resolvedUrls.local[0]}keyboard-regression.html?scenario=${scenario}`);
    await neutral.waitFor();
  }

  await t.test("only the top visible ModalShell handles Tab and Escape", async () => {
    await openScenario("modal");
    await openDialog();
    await lower.getByRole("button", { name: "Open nested dialog" }).click();
    const upper = page.getByRole("dialog", { name: "Upper dialog" });
    const input = upper.getByRole("textbox");
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Upper input");
    await page.evaluate(() => {
      const hidden = document.createElement("div");
      hidden.setAttribute("role", "dialog");
      hidden.setAttribute("aria-modal", "true");
      hidden.style.visibility = "hidden";
      hidden.textContent = "Hidden dialog";
      document.body.append(hidden);
    });
    for (const ime of [{ isComposing: true }, { keyCode: 229 }]) {
      assert.equal(await dispatchKey(input, "Escape", ime), true);
      assert.ok(await upper.isVisible());
    }
    await input.evaluate(element => element.blur());
    assert.equal(await page.evaluate(() => document.activeElement === document.body), true);
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement?.closest('[role="dialog"]')?.querySelector("h2")?.textContent), "Upper dialog");
    await page.evaluate(() => document.activeElement.blur());
    await page.keyboard.press("Escape");
    await upper.waitFor({ state: "detached" });
    assert.ok(await lower.isVisible());
    await page.keyboard.press("Escape");
    await lower.waitFor({ state: "detached" });
  });

  await t.test("RenameDialog leaves IME keys to the editor and stays open while saving", async () => {
    await openScenario("rename");
    const dialog = page.getByRole("dialog", { name: "重命名素材" });
    const input = dialog.getByRole("textbox");
    await input.fill("素材新名称");
    for (const ime of [{ isComposing: true }, { keyCode: 229 }]) {
      assert.equal(await dispatchKey(input, "Enter", ime), true);
      assert.equal(await dispatchKey(input, "Escape", ime), true);
    }
    await input.evaluate(element => element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
    await dispatchKey(input, "Enter");
    await dispatchKey(input, "Escape");
    assert.equal(await calls("rename_asset"), 0);
    assert.ok(await dialog.isVisible());
    await input.evaluate(element => element.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
    await input.press("Enter");
    await dialog.getByRole("button", { name: "重命名中…" }).waitFor();
    assert.ok(await input.isDisabled());
    await page.keyboard.press("Escape");
    assert.ok(await dialog.isVisible());
    assert.equal(await calls("rename_asset"), 1);
    await page.evaluate(() => window.fixture.rejectRename("重命名失败"));
    const error = dialog.getByRole("alert");
    await error.waitFor();
    assert.ok(await error.evaluate(element => element.classList.contains("text-[var(--bb-danger-strong)]")));
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
  });

  await t.test("scrolling keeps rails out of Tab order and programmatic focus visible", async () => {
    await openScenario("scrollbar");
    const viewport = page.locator("#viewport");
    const rail = viewport.locator('[role="scrollbar"][aria-orientation="vertical"]');
    await neutral.focus();
    await page.keyboard.press("Tab");
    assert.equal(await viewport.evaluate(el => el === document.activeElement), true);
    await page.keyboard.press("PageDown");
    await page.waitForFunction(() => document.getElementById("viewport").scrollTop > 0);
    await rail.and(page.locator('[data-visible="true"]')).waitFor();
    assert.deepEqual(await viewport.locator('[role="scrollbar"]').evaluateAll(rails => rails.map(el => el.tabIndex)), [-1, -1]);
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement?.id), "after-scroll");
    await rail.focus();
    await page.waitForFunction(() => {
      const element = document.activeElement;
      return element?.matches(".industrial-scrollbar:focus-visible") && !element.hasAttribute("data-visible");
    });
    assert.deepEqual(await rail.evaluate(element => {
      const style = getComputedStyle(element);
      return [style.opacity, style.pointerEvents];
    }), ["0.5", "auto"]);
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement?.id), "after-scroll");
  });

  await t.test("audio preview yields to a modal, handled keys and IME", async () => {
    await openScenario("audio");
    await page.getByRole("button", { name: "Play audio" }).click();
    await page.waitForFunction(() => window.fixture.audioPhase() === "playing");
    await openDialog();
    await lower.getByRole("textbox").focus();
    await page.keyboard.press("Escape");
    await lower.waitFor({ state: "detached" });
    assert.equal(await page.evaluate(() => window.fixture.audioPhase()), "playing");
    await page.evaluate(() => {
      const alert = document.createElement("div");
      alert.setAttribute("role", "alertdialog");
      alert.setAttribute("aria-modal", "true");
      alert.textContent = "Alert dialog";
      document.body.append(alert);
    });
    await dispatchKey(neutral, "Escape");
    assert.equal(await page.evaluate(() => window.fixture.audioPhase()), "playing");
    await page.getByRole("alertdialog").evaluate(element => { element.hidden = true; });
    await dispatchKey(neutral, "Escape", { keyCode: 229 });
    await neutral.evaluate(element => element.addEventListener("keydown", event => event.preventDefault(), { once: true }));
    await dispatchKey(neutral, "Escape");
    assert.equal(await page.evaluate(() => window.fixture.audioPhase()), "playing");
    await dispatchKey(neutral, "Escape");
    assert.equal(await page.evaluate(() => window.fixture.audioPhase()), "idle");
  });

  await t.test("Explore lets editors keep Escape and Option+Left while Ctrl+L still works", async () => {
    await openScenario("explore");
    const panel = page.getByRole("region", { name: "探索浏览器" });
    await page.waitForFunction(() => window.fixture.calls.includes("open_source_browser"));
    await editor.focus();
    await editor.press("Escape");
    assert.ok(await panel.isVisible());
    assert.equal(await dispatchKey(editor, "ArrowLeft", { altKey: true }), true);
    assert.equal(await dispatchKey(editor, "ArrowRight", { altKey: true }), true);
    assert.equal(await calls("source_browser_back"), 0);
    assert.equal(await calls("source_browser_forward"), 0);
    assert.equal(await dispatchKey(editor, "l", { ctrlKey: true }), false);
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "网页地址");
    await neutral.focus();
    assert.equal(await dispatchKey(neutral, "ArrowLeft", { altKey: true }), false);
    await page.waitForFunction(() => window.fixture.calls.includes("source_browser_back"));
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "detached" });
  });

  await t.test("non-embedded video leaves external editors and higher modals in control", async () => {
    await openScenario("video");
    const player = page.locator(".video-player");
    const video = player.locator("video");
    await page.waitForFunction(() => document.querySelector(".video-player video")?.readyState >= 2);
    await editor.fill("ab");
    await editor.press("End");
    await editor.press("ArrowLeft");
    await editor.press("Space");
    assert.equal(await editor.inputValue(), "a b");
    assert.deepEqual(await video.evaluate(element => [element.paused, element.currentTime]), [true, 0]);
    await player.focus();
    await page.evaluate(() => {
      const dialog = document.createElement("div");
      dialog.setAttribute("role", "dialog");
      dialog.setAttribute("aria-modal", "true");
      dialog.textContent = "Higher dialog";
      document.body.append(dialog);
    });
    assert.equal(await dispatchKey(player, "ArrowRight"), true);
    assert.equal(await dispatchKey(player, " ", { code: "Space" }), true);
    assert.deepEqual(await video.evaluate(element => [element.paused, element.currentTime]), [true, 0]);
    await page.getByRole("dialog").evaluate(element => { element.hidden = true; });
    assert.equal(await dispatchKey(player, "ArrowRight"), false);
    await page.waitForFunction(() => document.querySelector(".video-player video").currentTime > 0);
    await page.keyboard.press("Space");
    await page.waitForFunction(() => !document.querySelector(".video-player video").paused);
  });

  await t.test("Agent detail yields Escape to an open TacticalSelect and handled/IME keys", async () => {
    await openScenario("agent");
    const detail = page.locator("[data-agent-detail]");
    const history = detail.getByRole("combobox", { name: "Agent 执行记录" });
    await detail.waitFor();
    await history.click();
    const list = page.getByRole("listbox");
    await list.waitFor();
    // Dispatch outside the trigger without blurring it, which would itself dismiss the popup.
    await dispatchKey(neutral, "Escape");
    assert.ok(await detail.isVisible());
    await history.focus();
    await page.keyboard.press("Escape");
    await list.waitFor({ state: "detached" });
    assert.ok(await detail.isVisible());
    await dispatchKey(neutral, "Escape", { isComposing: true });
    await neutral.evaluate(element => element.addEventListener("keydown", event => event.preventDefault(), { once: true }));
    await dispatchKey(neutral, "Escape");
    assert.ok(await detail.isVisible());
    await dispatchKey(neutral, "Escape");
    await detail.waitFor({ state: "detached" });
  });

  assert.deepEqual(errors, []);
});
