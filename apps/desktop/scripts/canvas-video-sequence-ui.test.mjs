import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "../../html-renderer/node_modules/playwright/index.mjs";
// This fixture keeps the full production workspace, global history and preview dock.
// Only the native transport is replaced. Native tests handle immutable media and SQLite.
function install() {
    const ids = ['qaA', 'qaB', 'qaC', 'qaD'], nodes = ids.map((id, i) => ({ id, assetId: id, projectId: 'p', threadId: 't', role: 'reference', kind: 'asset', hiddenAt: null, positionLocked: false, createdAt: 1, updatedAt: 1, x: 100 + i * 315, y: 60 + (i % 2) * 75, width: 150, height: 125, zIndex: 1, payloadJson: JSON.stringify({ schema_version: 1, snapshot: { name: id, width: 160, height: 90 } }) }));
    sessionStorage.setItem('reference-drafts', JSON.stringify(ids.map(id => ({ id, name: id, ext: 'mp4', source: 'imported', duration: 1, width: 160, height: 90, store_path: '/f/' + id + '.mp4', thumb_path: null }))));
    sessionStorage.setItem('reference-fixture', JSON.stringify({ canvas: { projectId: 'p', draftJson: '{}', createdAt: 1, updatedAt: 1 }, nodes, edges: [], groups: [], groupItems: [], executionLinks: [], threads: [{ id: 't', projectId: 'p', title: 'QA', archivedAt: null }], view: { projectId: 'p', panX: 24, panY: 28, zoom: .95, sourcePanelWidth: 300, viewMode: 'canvas', timelineScope: 'all' } }));
    const model = { order: [], revision: 0, history: [], calls: [] };
    window.qa = model;
    const shot = (id, i) => ({ id: 'slot-' + id, slotKind: 'clip', sourceNodeId: id, primaryNodeId: id, activeTakeId: 'take-' + id, takes: [{ id: 'take-' + id, nodeId: id, assetId: id, sourceVersion: 'v1', outputKey: null }], plannedDurationMs: 1000, transition: { type: 'cut' }, state: 'ready', prompt: null, referenceAssetId: null, mediaError: null, assetId: id, clip: { inMs: 0, outMs: 1000, speed: 1, volume: 1, muted: false, fadeInMs: 0, fadeOutMs: 0 }, startMs: 1000 * i, effectiveMs: 1000 });
    const snap = () => !model.order.length ? null : ({ id: 'qa-sequence', projectId: 'p', title: 'QA', revision: model.revision, sectionNodeId: null, aspectRatio: '16:9', fpsNum: 25, fpsDen: 1, durationMs: 1000 * model.order.length, slots: model.order.map(shot), latestExport: null });
    let transport;
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, get: () => transport, set: value => {
            const fallback = value.invoke.bind(value);
            transport = { ...value, invoke: async (cmd, args) => {
                    if (cmd === 'canvas_sequence_list') {
                        return snap() ? [snap()] : [];
                    }
                    if (cmd === 'canvas_sequence_preview_plan')
                        return { projectId: 'p', sequenceId: 'qa-sequence', revision: model.revision, durationMs: 1000 * model.order.length, preset: { width: 160, height: 90 }, segments: model.order.map((id, i) => ({ slotId: 'slot-' + id, nodeId: id, title: id, assetId: id, path: null, version: 'v1', posterPath: null, inMs: 0, outMs: 1000, speed: 1, gain: 1, fadeInMs: 0, fadeOutMs: 0, startMs: 1000 * i, durationMs: 1000, overlapNextMs: 0 })) };
                    if (cmd === 'canvas_sequence_mutate') {
                        const { op, expectedRevision } = args.request;
                        model.calls.push({ op, expectedRevision });
                        if (model.holdNext) {
                            model.holdNext = false;
                            await new Promise(resolve => { model.release = resolve; });
                            if (model.failNext) {
                                model.failNext = false;
                                throw Error("测试拒绝首次连接");
                            }
                        }
                        if (expectedRevision !== null && expectedRevision !== model.revision)
                            throw Error('unexpected revision');
                        const tok = String(model.history.push([...model.order]) - 1);
                        if (op.type === 'create_sequence')
                            model.order = op.nodeIds;
                        else if (op.type === 'insert_slot')
                            model.order.splice(op.index, 0, op.primaryNodeId);
                        else if (op.type === 'reorder_slots') model.order = op.orderedSlotIds.map(id => id.slice(5));
                        else if (op.type === 'disconnect_slots') {
                            if (op.leftSlotId !== 'slot-qaB' || op.rightSlotId !== 'slot-qaC')
                                throw Error('incorrect endpoints');
                            model.order = model.order.slice(0, 2);
                        }
                        else if (op.type === 'restore')
                            model.order = [...model.history[Number(op.token)]];
                        else
                            throw Error('unexpected ' + op.type);
                        model.revision++;
                        return { sequenceId: 'qa-sequence', revision: model.revision, snapshot: snap(), inverseOp: { type: 'restore', token: tok } };
                    }
                    return fallback(cmd, args);
                } };
        } });
}
const root = fileURLToPath(new URL("../", import.meta.url));
process.chdir(root);
const entry = "scripts/fixtures/canvas-reference/preview.html";
const cacheDir = await mkdtemp(join(tmpdir(), "bowerbird-sequence-workspace-"));
const server = await createServer({ root, configFile: join(root, "vite.config.ts"), cacheDir, logLevel: "error", optimizeDeps: { entries: [entry] }, server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false, watch: null } });
let browser;
try {
    await server.listen();
    browser = await chromium.launch({ channel: process.env.BOWERBIRD_TEST_BROWSER || (process.platform === "win32" ? "msedge" : "chrome"), headless: true });
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    page.setDefaultTimeout(16000);
    const problems = [];
    page.on("pageerror", error => problems.push(error.message));
    await page.addInitScript(install);
    await page.goto(server.resolvedUrls.local[0] + entry);
    const pen = page.getByRole("button", { name: "播放线工具" }), card = id => page.locator(`[data-canvas-node-id="${id}"]`), edge = index => page.locator(".canvas-sequence-hit").nth(index), clips = page.locator(".sequence-dock-clip");
    const pos = () => page.locator('[data-canvas-node-id^="qa"]').evaluateAll(ns => ns.map(n => [n.getAttribute('data-canvas-node-id'), n.style.left, n.style.top, n.style.transform]));
    const point = async (i) => edge(i).evaluate(p => { for (const t of [.36, .65, .73, .29, .22, .81]) {
        const v = p.getPointAtLength(t * p.getTotalLength()), m = new DOMPoint(v.x, v.y).matrixTransform(p.getScreenCTM());
        if (document.elementFromPoint(m.x, m.y) === p)
            return [m.x, m.y];
    } throw Error('The line body has no reachable point'); });
    const ids = () => clips.evaluateAll(ns => ns.map(n => n.dataset.slotId));
    const callTypes = () => page.evaluate(() => qa.calls.map(c => c.op.type));
    await card('qaA').waitFor();
    const start = await pos();
    await pen.click();
    await card('qaB').click({button:'right'});
    assert.equal(await pen.getAttribute('aria-pressed'), 'false');
    assert.deepEqual(await callTypes(), []);
    await pen.click();
    await card('qaA').click();
    await card('qaA').click({button:'right'});
    assert.equal(await pen.getAttribute('aria-pressed'), 'false');
    assert.deepEqual(await callTypes(), []);
    await pen.click();
    await card('qaA').click();
    assert.equal(await clips.count(), 0);
    assert.deepEqual(await callTypes(), []);
    await card('qaB').hover();
    await page.locator('[data-playline-draft]').waitFor({ state: 'attached' });
    await card('qaB').click();
    await clips.nth(1).waitFor();
    await card('qaC').click();
    await clips.nth(2).waitFor();
    assert.deepEqual(await ids(), ['slot-qaA', 'slot-qaB', 'slot-qaC']);
    assert.deepEqual(await callTypes(), ['create_sequence', 'insert_slot']);
    assert.equal(await pen.getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('.canvas-plane').count(), 1);
    assert.deepEqual(await pos(), start);
    await page.mouse.click(...await point(1), { button: 'right' });
    assert.equal(await pen.getAttribute('aria-pressed'), 'false');
    assert.deepEqual(await callTypes(), ['create_sequence', 'insert_slot']);
    assert.equal(await edge(1).count(), 1);
    const visible = () => page.locator('.canvas-sequence-tools').evaluateAll(ns => ns.map(n => getComputedStyle(n).visibility === 'visible'));
    await page.mouse.move(...await point(0));
    await page.waitForFunction(() => document.querySelector('.canvas-sequence-edge[data-touched="true"]'));
    assert.deepEqual(await visible(), [true, false]);
    await page.mouse.move(...await point(1));
    assert.deepEqual(await visible(), [false, true]);
    await page.mouse.move(15, 12);
    assert.deepEqual(await visible(), [false, false]);
    await page.mouse.click(...await point(1), { button: 'right' });
    await page.waitForFunction(() => qa.calls.at(-1)?.op.type === 'disconnect_slots');
    await clips.nth(2).waitFor({ state: 'detached' });
    assert.deepEqual(await ids(), ['slot-qaA', 'slot-qaB']);
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
    await clips.nth(2).waitFor();
    assert.deepEqual(await ids(), ['slot-qaA', 'slot-qaB', 'slot-qaC']);
    assert.deepEqual(await callTypes(), ['create_sequence', 'insert_slot', 'disconnect_slots', 'restore']);
    const board = await page.locator('[data-canvas-stage]').boundingBox(), dock = await page.locator('.sequence-editor-dock').boundingBox();
    assert.ok(Math.abs((board.y + board.height) - (dock.y + dock.height)) < 35, JSON.stringify({ board, dock }));
    assert.deepEqual(await pos(), start);
    assert.equal(await page.locator('.sequence-editor-dock .canvas-sequence-edge').count(), 0);
    await pen.click();
    await page.mouse.move(...await point(1));
    const unlink = page.locator('.canvas-sequence-edge').nth(1).getByRole('button', {name:'断开连线'});
    await unlink.click({button:'right'});
    assert.equal(await pen.getAttribute('aria-pressed'), 'false');
    assert.equal((await callTypes()).length, 4);
    await page.mouse.move(...await point(1));
    await unlink.click();
    await clips.nth(2).waitFor({state:'detached'});
    assert.equal((await callTypes()).at(-1),'disconnect_slots');
    await page.keyboard.press(process.platform==='darwin'?'Meta+z':'Control+z');
    await clips.nth(2).waitFor();
    assert.deepEqual(await pos(), start);
    async function dragIntoEdge(nodeId, index) {
        const target = await point(index);
        const box = await card(nodeId).boundingBox();
        assert.ok(box);
        await page.mouse.move(box.x+box.width*.4,box.y+box.height*.4);
        await page.mouse.down();
        await page.mouse.move(...target,{steps:18});
        await page.mouse.up();
    }
    const changesBeforeDrag=(await callTypes()).length;
    await dragIntoEdge('qaC',0);
    await page.waitForFunction(()=>qa.calls.at(-1)?.op.type==='reorder_slots');
    assert.deepEqual(await ids(),['slot-qaA','slot-qaC','slot-qaB']);
    assert.deepEqual(await pos(),start);
    await dragIntoEdge('qaD',0);
    await clips.nth(3).waitFor();
    assert.deepEqual(await ids(),['slot-qaA','slot-qaD','slot-qaC','slot-qaB']);
    assert.deepEqual((await callTypes()).slice(changesBeforeDrag),['reorder_slots','insert_slot']);
    assert.deepEqual(await pos(),start);
    await page.keyboard.press(process.platform==='darwin'?'Meta+z':'Control+z');
    await clips.nth(3).waitFor({state:'detached'});
    assert.deepEqual(await ids(),['slot-qaA','slot-qaC','slot-qaB']);
    // Exercise the actual host while the first native write is still outstanding.
    for (const fail of [false,true]) {
        await page.reload();
        await card('qaA').waitFor();
        await page.evaluate(fail => { window.qa.holdNext = true; window.qa.failNext = fail; }, fail);
        await pen.click();
        await card('qaA').click();
        await card('qaB').click();
        await page.waitForFunction(() => typeof qa.release === 'function');
        await card('qaC').click();
        assert.deepEqual(await callTypes(), ['create_sequence']);
        await page.evaluate(() => qa.release());
        if (fail) {
            await page.getByText('测试拒绝首次连接',{exact:false}).first().waitFor();
            assert.deepEqual(await callTypes(), ['create_sequence']);
            await card('qaB').click();
            await clips.nth(1).waitFor();
            assert.deepEqual(await ids(),['slot-qaA','slot-qaB']);
        } else {
            await clips.nth(2).waitFor();
            assert.deepEqual(await ids(),['slot-qaA','slot-qaB','slot-qaC']);
            assert.deepEqual(await page.evaluate(()=>qa.calls.map(c=>c.expectedRevision)),[null,1]);
        }
    }
    assert.deepEqual(problems, []);
    console.log('CanvasWorkspace playback line gestures, geometry, dock and undo passed.');
}
finally {
    await browser?.close();
    await server.close();
    await rm(cacheDir, { recursive: true, force: true });
}
