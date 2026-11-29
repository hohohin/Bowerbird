import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { createServer } from "vite";
import { chromium } from "../../html-renderer/node_modules/playwright/index.mjs";

const server = await createServer({ server: { host: "127.0.0.1", port: 16004, strictPort: true, hmr: false, watch: null } });
await server.listen();
const browser = await chromium.launch({ channel: "chrome", headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, reducedMotion: "reduce" });
const errors = []; page.on("pageerror", error => errors.push(error.message));
const dialog = page.getByRole("dialog", { name: "草稿编辑器", exact: true });
const button = name => dialog.getByRole("button", { name, exact: true });
const field = name => dialog.getByLabel(name, { exact: true });
const canvas = dialog.locator("[data-draft-canvas]"), preview = dialog.locator(".draft-preview");
const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
const png = async () => { await settle(); return canvas.evaluate(c => c.toDataURL()); };
const pixelHash = async () => {
  await settle();
  return canvas.evaluate(async c => {
    const pixels = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
    return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", pixels))).join(",");
  });
};
const pixel = async (x, y) => { await settle(); return canvas.evaluate((c, [x, y]) => [...c.getContext("2d").getImageData(x, y, 1, 1).data], [x, y]); };
async function point(x, y) {
  const box = await canvas.boundingBox(), [width, height] = await canvas.evaluate(c => [c.width, c.height]);
  return { x: box.x + x * box.width / width, y: box.y + y * box.height / height };
}
async function gesture(tool, points) {
  await button(tool).click();
  const first = await point(...points[0]); await page.mouse.move(first.x, first.y); await page.mouse.down();
  for (const xy of points.slice(1)) { const next = await point(...xy); await page.mouse.move(next.x, next.y, { steps: 8 }); }
  await page.mouse.up(); await settle();
}
const rect = (left, top, right, bottom) => gesture("选区", [[left, top], [right, bottom]]);
async function mode(name) {
  await button(name).click();
  for (const value of ["新选区", "增选", "减选"]) assert.equal(await button(value).getAttribute("aria-pressed"), String(value === name));
}
async function erase(key = "Delete") { await preview.focus(); await page.keyboard.press(key); await settle(); }
const red = [230, 51, 34, 255], blue = [34, 102, 204, 255];
try {
  await page.goto("http://127.0.0.1:16004/scripts/fixtures/draft-editor/preview.html");
  await page.evaluate(() => window.openDraft()); await canvas.waitFor();
  await button("裁剪").click(); await field("裁剪宽度").fill("320"); await field("裁剪高度").fill("320"); await button("应用裁剪").click();
  await button("隐藏 背景").click(); await button("新建绘画层").click();
  assert.equal(await button("清除选区").count(), 0, "pixel clearing is a keyboard action, not a duplicate button");
  assert.equal(await button("填充选区").isDisabled(), true, "fill requires a selection");

  await button("选区").click(); assert.equal(await button("新选区").getAttribute("aria-pressed"), "true");
  await rect(20, 20, 120, 120); await mode("增选"); await rect(80, 80, 180, 180); await rect(230, 20, 290, 80);
  await field("前景颜色").fill("#e63322"); await button("填充选区").click();
  assert.deepEqual(await pixel(40, 40), red); assert.deepEqual(await pixel(100, 100), red, "overlap is union, not even-odd cancellation");
  assert.deepEqual(await pixel(160, 160), red); assert.deepEqual(await pixel(260, 50), red, "disconnected additions stay selected");
  assert.equal((await pixel(210, 50))[3], 0); assert.equal((await pixel(40, 160))[3], 0);

  await mode("减选"); await rect(50, 50, 110, 110);
  await field("前景颜色").fill("#2266cc"); await button("填充选区").click();
  assert.deepEqual(await pixel(40, 40), blue); assert.deepEqual(await pixel(90, 90), red, "subtraction leaves a hole without erasing its existing pixels");
  const filled = await png(), layers = await dialog.locator("[data-draft-layer]").count();
  await erase(); assert.equal((await pixel(40, 40))[3], 0); assert.equal((await pixel(160, 160))[3], 0); assert.equal((await pixel(260, 50))[3], 0);
  assert.deepEqual(await pixel(90, 90), red); assert.equal(await dialog.locator("[data-draft-layer]").count(), layers, "Delete with a selection keeps the layer");
  const cleared = await png(); await button("撤销").click(); assert.equal(await png(), filled); await button("重做").click(); assert.equal(await png(), cleared);
  await button("撤销").click();

  // Rectangles and freehand outlines share the same selection mode and result.
  await button("选区").click(); await mode("新选区"); await rect(20, 20, 180, 180);
  await mode("减选"); await gesture("自由选区", [[50, 50], [140, 50], [95, 145]]);
  assert.equal(await button("减选").getAttribute("aria-pressed"), "true", "switching selection tools preserves the combination mode");
  await mode("增选"); await gesture("自由选区", [[220, 210], [290, 210], [260, 290]]);
  await field("前景颜色").fill("#22aa44"); await button("填充选区").click();
  assert.deepEqual(await pixel(30, 30), [34, 170, 68, 255]); assert.deepEqual(await pixel(95, 90), red, "freehand hole preserves its prior color");
  assert.deepEqual(await pixel(260, 230), [34, 170, 68, 255]); assert.equal((await pixel(225, 280))[3], 0, "freehand addition uses its contour rather than the bounding box");
  const path = await dialog.locator("[data-draft-selection]").getAttribute("d");
  await mode("减选");
  const a = await point(10, 200), b = await point(160, 280); await page.mouse.move(a.x, a.y); await page.mouse.down(); await page.mouse.move(b.x, b.y, { steps: 8 });
  await page.keyboard.press("Escape"); await page.mouse.up(); await settle();
  assert.equal(await dialog.locator("[data-draft-selection]").getAttribute("d"), path, "canceling an incremental gesture preserves the combined selection");

  const fillBox = await button("填充选区").boundingBox(), paletteBox = await dialog.locator(".draft-color-panel").boundingBox();
  assert.ok(fillBox.x + fillBox.width <= paletteBox.x + 1, "fill sits to the left of the color panel");
  assert.equal(await dialog.locator(".draft-color-tools").getByRole("button", { name: "填充选区", exact: true }).count(), 1);
  const beforeInput = await png(); await field("图层名称").fill("键盘编辑"); await field("图层名称").press("Backspace");
  assert.equal(await field("图层名称").inputValue(), "键盘编"); assert.equal(await png(), beforeInput); assert.equal(await dialog.locator("[data-draft-layer]").count(), layers);
  await field("HEX 颜色").focus(); await field("HEX 颜色").press("ControlOrMeta+a"); await field("HEX 颜色").press("Delete");
  assert.equal(await field("HEX 颜色").inputValue(), ""); assert.equal(await png(), beforeInput, "Delete in color input does not clear the selection");
  await field("HEX 颜色").press("Escape");
  await mkdir(".tmp/draft-editor", { recursive: true });
  await page.screenshot({ path: ".tmp/draft-editor/selection-actions-light.png", animations: "disabled" });
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; }); await settle();
  await page.screenshot({ path: ".tmp/draft-editor/selection-actions-dark.png", animations: "disabled" });
  await page.setViewportSize({ width: 900, height: 700 }); await settle();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  const compactFill = await button("填充选区").boundingBox(), compactPalette = await dialog.locator(".draft-color-panel").boundingBox();
  assert.ok(compactFill.x + compactFill.width <= compactPalette.x + 1);
  await page.screenshot({ path: ".tmp/draft-editor/selection-actions-compact.png", animations: "disabled" });

  // Empty selection is distinct from deselection: neither fill nor Delete may affect the layer.
  await button("选区").click(); await mode("新选区"); await rect(30, 30, 70, 70); await mode("减选"); await rect(10, 10, 90, 90);
  const beforeEmpty = await png(); await erase(); await erase("Backspace");
  if (await button("填充选区").isEnabled()) await button("填充选区").click();
  assert.equal(await png(), beforeEmpty); assert.equal(await dialog.locator("[data-draft-layer]").count(), layers, "fully subtracted selection cannot turn Delete into layer deletion");
  await gesture("画笔", [[230, 300], [290, 300]]); assert.equal(await png(), beforeEmpty, "empty selection also clips brush strokes");
  await button("选区").click(); await mode("增选"); await rect(230, 280, 290, 310);
  await field("前景颜色").fill("#2266cc"); await button("填充选区").click(); assert.deepEqual(await pixel(260, 300), blue, "an empty selection can be extended again");
  const beforeBackspace = await png(); await erase("Backspace"); assert.equal((await pixel(260, 300))[3], 0); await button("撤销").click(); assert.equal(await png(), beforeBackspace);
  await button("选区").click(); await mode("新选区"); await rect(20, 20, 40, 40); await button("取消选区").click();
  assert.equal(await button("填充选区").isDisabled(), true); await erase();
  assert.equal(await dialog.locator("[data-draft-layer]").count(), layers - 1, "deselection retains the existing Delete-layer behavior");

  await page.setViewportSize({ width: 1440, height: 960 });
  await page.evaluate(() => {
    const prepared = (id, name, draw) => {
      const canvas = document.createElement("canvas"); canvas.width = canvas.height = 320;
      draw(canvas.getContext("2d"));
      return { id, name, x: 0, y: 0, width: 320, height: 320, kind: "raster", visible: true, locked: false, opacity: 1, dataUrl: canvas.toDataURL() };
    };
    const back = prepared("wand-base", "背景", ctx => {
      ctx.fillStyle = "#2266cc"; ctx.fillRect(0, 0, 160, 320);
      ctx.fillStyle = "#22aa44"; ctx.fillRect(160, 0, 160, 320);
    });
    const front = prepared("wand-top", "魔棒测试层", ctx => {
      ctx.fillStyle = "#e63322"; ctx.fillRect(28, 30, 44, 44); ctx.fillRect(200, 30, 44, 44);
    });
    window.store.getState().closeDraftEditor();
    sessionStorage.setItem("draft-fixture", JSON.stringify({ schemaVersion: 1, documentId: "wand", width: 320, height: 320,
      backgroundLayerId: back.id, layers: [back, front] }));
    window.openDraft("wand");
  });
  await button("隐藏 魔棒测试层").waitFor();
  await button("魔棒").click();
  assert.equal(await field("容差").inputValue(), "32"); assert.equal(await field("羽化").inputValue(), "0");
  assert.equal(await field("连续").isChecked(), true); assert.equal(await field("对所有图层取样").isChecked(), false);
  await field("容差").fill("0");
  async function clickCanvas(x, y) { const p = await point(x, y); await page.mouse.click(p.x, p.y); await settle(); }
  const outline = () => dialog.locator("[data-draft-selection]").getAttribute("d");
  await clickCanvas(52.5, 52.5);
  assert.equal((await outline()).match(/M/g)?.length, 1, "continuity selects only the clicked island");
  await field("连续").uncheck(); await clickCanvas(52.5, 52.5);
  assert.equal((await outline()).match(/M/g)?.length, 2, "noncontinuous wand selects both color matches");
  await rect(20.5, 20.5, 80.5, 80.5);
  await button("添加蒙版").click();
  await button("取消选区").click();
  await button("魔棒").click();
  await clickCanvas(52.5, 52.5);
  assert.equal((await outline()).match(/M/g)?.length, 1, "single-layer wand respects the enabled mask and selects only the visible color island");
  await button("蒙版操作 魔棒测试层").click();
  await page.getByRole("menuitem", { name: "停用蒙版", exact: true }).click();
  await clickCanvas(52.5, 52.5);
  assert.equal((await outline()).match(/M/g)?.length, 2, "disabling the mask makes both same-color islands available for sampling");
  await button("撤销").click();
  await button("撤销").click();
  await field("连续").check(); await field("对所有图层取样").check(); await clickCanvas(48.5, 100.5);
  await field("前景颜色").fill("#e63322"); await button("填充选区").click();
  assert.deepEqual(await pixel(60, 100), red);
  assert.deepEqual(await pixel(220, 100), [34, 170, 68, 255], "background colors participate in the all-layer sample");
  await button("撤销").click();
  await button("隐藏 背景").click();

  const selectSoftRect = async () => {
    await button("选区").click(); await field("羽化").fill("12");
    await rect(128.2, 110.2, 200.2, 208.2);
  };
  await selectSoftRect();
  const softenedOutline = await outline(), beforeSoft = await png();
  await field("羽化").fill("0"); assert.equal(await outline(), softenedOutline);
  await field("羽化").fill("12"); await button("填充选区").click();
  const softFilled = await pixelHash(), soft = (await pixel(123, 154))[3];
  assert.equal((await pixel(151, 154))[3], 255); assert.ok(soft > 0 && soft < 128);
  assert.equal((await pixel(105, 154))[3], 0);
  await erase(); assert.equal((await pixel(151, 154))[3], 0);
  assert.ok((await pixel(123, 154))[3] > 0 && (await pixel(123, 154))[3] < soft, "feathered clear attenuates existing alpha");
  await button("撤销").click(); assert.equal(await pixelHash(), softFilled, "one undo restores every pixel after feathered clear");
  await button("撤销").click(); assert.equal(await png(), beforeSoft);
  await selectSoftRect();
  await field("画笔大小").fill("6");
  await gesture("矩形", [[105, 147], [173, 175]]);
  assert.ok((await pixel(123, 147))[3] > 0 && (await pixel(123, 147))[3] < 128);
  assert.ok((await pixel(150, 147))[3] > (await pixel(123, 147))[3]);
  assert.equal((await pixel(109, 147))[3], 0);
  await button("撤销").click(); assert.equal(await png(), beforeSoft, "feathered shape is one history entry");
  await selectSoftRect(); await gesture("画笔", [[105, 163], [160, 163]]);
  const [far, left, right, inside] = await Promise.all([105, 127, 128, 151].map(async x => (await pixel(x, 163))[3]));
  assert.equal(far, 0); assert.ok(left > 0 && right > left && inside >= 250, `feathered alpha: ${[far, left, right, inside]}`);
  assert.ok(right - left < 35, "feathered strokes have a continuous falloff across the 128px tile boundary");
  await button("撤销").click(); assert.equal(await png(), beforeSoft);
  assert.deepEqual(errors, []);
  console.log("PASS selection actions: rectangle/freehand union and difference, magic wand modes and composited samples, feathered fill/clear/shape and seam-free brush, history, input focus, cancellation and compact layout.");
} finally { await browser.close(); await server.close(); }
