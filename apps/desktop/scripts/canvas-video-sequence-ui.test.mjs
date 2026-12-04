import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "../../html-renderer/node_modules/playwright/index.mjs";
// This fixture keeps the full production workspace, global history and preview dock.
// Only the native transport is replaced. Native tests handle immutable media and SQLite.
function install() {
    const ids = ['qaA', 'qaB', 'qaC', 'qaD'], nodes = ids.map((id, i) => ({ id, assetId: id, projectId: 'p', threadId: 't', role: 'reference', kind: 'asset', hiddenAt: null, positionLocked: false, createdAt: 1, updatedAt: 1, x: 100 + i * 315, y: 60 + (i % 2) * (sessionStorage.getItem("qa-separated-rows") ? 260 : 75), width: 150, height: 125, zIndex: 1, payloadJson: JSON.stringify({ schema_version: 1, snapshot: { name: id, width: 160, height: 90 } }) }));
    const groupScene = sessionStorage.getItem("qa-group-scene");
    const draft = (id, ext = 'mp4') => {
      const resolution = groupScene && { qaA:[1920,1080], "workflow-video:g5":[832,480], "workflow-video:g6":[720,1280] }[id];
      const [width, height] = resolution || [160,90];
      return { id, name: id, ext, source: 'imported', duration: 1, width, height, store_path: '/f/' + id + '.' + ext,
        thumb_path: groupScene && id.endsWith("g5") ? "/qa-media/monitor.jpg" : null };
    };
    const drafts = ids.map(id => draft(id));
    if (groupScene) {
      for (let createdAt = 1; createdAt <= 6; createdAt++) {
        const id = 'workflow-video:g' + createdAt;
        const ext = groupScene === "mixed" && [2,4].includes(createdAt) ? "jpg" : "mp4";
        nodes.push({ ...nodes[1], id, assetId: id, role: 'output', createdAt,
          payloadJson: JSON.stringify({ schema_version: 1, snapshot: { name: id, width: 160, height: 90 },
            workflow_generation_group: 'workflow:qa', execution: { job_id: 'job-qa', turn_key: 't1' } }) });
        drafts.push(draft(id, ext));
      }
      nodes.push({ ...nodes[2], id: 'qa-image', assetId: 'qa-image', x: 730, y: 330 });
      drafts.push(draft('qa-image', 'jpg'));
    }
    sessionStorage.setItem('reference-drafts', JSON.stringify(drafts));
    const voiceScene = sessionStorage.getItem("qa-voice-scene") === "yes";
    const audio = id => ({id, name:id === "narr-audio" ? "画板原音频" : "角色对白", ext:"wav", store_path:"/qa-media/tone.wav", duration:id==="narr-audio" ? .8 : 1.2, source:"imported", created_at:1});
    if (voiceScene) {
      nodes.push({...nodes[0],id:"narr-node",assetId:"narr-audio",x:130,y:260,width:180,height:100});
      const drafts = JSON.parse(sessionStorage.getItem("reference-drafts"));
      sessionStorage.setItem("reference-drafts", JSON.stringify([...drafts,audio("narr-audio")]));
    }
    sessionStorage.setItem('reference-fixture', JSON.stringify({ canvas: { projectId: 'p', draftJson: '{}', createdAt: 1, updatedAt: 1 }, nodes, edges: [], groups: [], groupItems: [], executionLinks: [], threads: [{ id: 't', projectId: 'p', title: 'QA', archivedAt: null }], view: { projectId: 'p', panX: 24, panY: 28, zoom: .95, sourcePanelWidth: 300, viewMode: 'canvas', timelineScope: 'all' } }));
    const model = { order: [], sources: {}, revision: 0, history: [], calls: [], exports: [], bgm: null, ranges: {}, released: [], voiceClips: [], lastGood: {}, jobs: [], waveRequests: [], version:1 };
    const load = HTMLMediaElement.prototype.load;
    HTMLMediaElement.prototype.load = function () {
        if (!this.getAttribute("src")) model.released.push(this.tagName);
        return load.call(this);
    };
    window.qa = model;
    const source = id => model.sources[id] ?? id;
    const shot = (id, i) => voiceScene && id === "qaB" ? {
      id:"slot-qaB",slotKind:"generation",sourceNodeId:id,primaryNodeId:id,activeTakeId:null,takes:[],plannedDurationMs:model.planned ?? 1000,
      transition:{type:"cut"},state:"pending",prompt:"待生成镜头",referenceAssetId:null,mediaError:null,assetId:null,clip:null,startMs:i*1000-(model.dissolve?200:0),effectiveMs:model.planned ?? 1000
    } : ({ id: 'slot-' + id, slotKind: 'clip', sourceNodeId: source(id), primaryNodeId: source(id), activeTakeId: 'take-' + source(id), takes: [{ id: 'take-' + source(id), nodeId: source(id), assetId: source(id), sourceVersion: 'v1', outputKey: null }], plannedDurationMs: 1000, transition: model.dissolve && i===0 ? {type:'dissolve',durationMs:200} : { type: 'cut' }, state: 'ready', prompt: null, referenceAssetId: null, mediaError: null, assetId: source(id), clip: { inMs: 200, outMs: 2200, speed: 2, ...model.ranges[source(id)], volume: 1, muted: false, fadeInMs: 0, fadeOutMs: 0 }, startMs: 1000 * i, effectiveMs: 1000 });
    const voiceSnapshot = () => model.voiceClips.map(clip => {
      const doc=JSON.parse(sessionStorage.getItem("workflow-p") || '{"document":{"nodes":[]}}').document;
      const card=doc.nodes.find(n=>n.id===clip.voiceNodeId);
      const published=card?.outputs.image?.assetIds?.[0];
      if(published) model.lastGood[card.id]=published;
      const assetId=clip.assetId ?? (card ? model.lastGood[card.id] ?? null : null);
      const duration=assetId ? (assetId==="narr-audio" ? model.version === 1 ? 800 : 1500 : assetId==="speech-2-out" ? 1900 : 1200) : null;
      return {...clip,assetId,sourceVersion:assetId ? "v"+model.version : null, sourceDurationMs:duration, outMs:clip.outMs ?? duration ?? 0,
        state:clip.voiceNodeId && !card || model.unavailable === assetId && assetId ? "unavailable" : assetId ? "ready" : "pending"};
    });
    const snap = () => !model.order.length ? null : ({ id: 'qa-sequence', projectId: 'p', title: 'QA', revision: model.revision, sectionNodeId: null, aspectRatio: '16:9', fpsNum: 25, fpsDen: 1, durationMs: 1000 * model.order.length, slots: model.order.map(shot), bgm: model.bgm, voiceClips:voiceSnapshot(), latestExport: null });
    let transport;
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, get: () => transport, set: value => {
            const fallback = value.invoke.bind(value);
            transport = { ...value, invoke: async (cmd, args) => {
                    if (voiceScene && cmd === "voice_environment") return {phase:"ready",message:"就绪",can_install:false};
                    if (voiceScene && cmd === "voice_snapshot") return {voices:[{id:"speaker",name:"配音员",asset_id:"reference",reference:"/qa-media/tone.wav"}],config:{},jobs:model.jobs,assets:model.jobs.filter(j=>j.asset_id).map(j=>audio(j.asset_id))};
                    if (voiceScene && cmd === "voice_start") {
                      const job={id:"speech-"+(model.jobs.length+1),project:args.project,request_key:args.requestKey,text:args.text,
                        provider:args.provider,asset_id:null,purpose:"speech",status:"running",message:"合成中",voice_id:args.voiceId};
                      model.jobs.push(job); return job.id;
                    }
                    if (voiceScene && cmd === "voice_job") {
                      const job=model.jobs.find(j=>j.id===args.id || j.request_key===args.requestKey);
                      return job?{job,asset:job.asset_id && !model.holdReceipt ? audio(job.asset_id):null}:null;
                    }
                    if (voiceScene && cmd === "get_assets_by_ids") {
                      const assets=await fallback(cmd,args);
                      return [...(assets??[]),...args.assetIds.filter(id=>(id==="narr-audio" || id.startsWith("speech-"))&&!assets?.some(a=>a.id===id)).map(audio)];
                    }
                    if (voiceScene && cmd === "audio_waveform" && !args.sequenceVersion) {
                      const version=model.version;
                      model.waveRequests.push({assetId:args.assetId,version});
                      if (args.assetId === "narr-audio" && model.holdWave) { model.holdWave=false; await new Promise(resolve=>{model.finishWave=resolve;}); }
                      return {sourceVersion:"sha-"+version,duration:version===1?.8:1.5, sampleRate:100,channels:1,framesPerPeak:10,
                        totalFrames:version===1?80:150,peaks:Array.from({length:version===1?8:15},(_,i)=>i<(version===1?8:3)?[-1,1]:[0,0])};
                    }
                    if (cmd === 'canvas_sequence_list') {
                        return snap() ? [snap()] : [];
                    }
                    if (cmd === "material_catalog_assets" && args.projectId === "p") return [{ id:"qaMusic", name:"试用配乐", ext:"wav", store_path:"/qa-media/tone.wav", duration:4 }];
                    if (cmd === "audio_waveform" && args.sequenceVersion === "v1") return { sourceVersion:"v1",duration:.8,
                        sampleRate:100,channels:1,framesPerPeak:10,totalFrames:80,peaks:Array.from({length:8},()=>[-.8,.8]) };
                    if (cmd === 'canvas_sequence_preview_plan') {
                        const { width, height } = drafts.find(asset => asset.id === source(model.order[0])) ?? { width: 160, height: 90 };
                        return { projectId: 'p', sequenceId: 'qa-sequence', revision: model.revision, durationMs: 1000 * model.order.length, preset: { width, height },
                            bgm: model.bgm && {...model.bgm, path:"/qa-media/tone.wav", version:"qa", durationMs:4000}, segments: model.order.map((id, i) => ({ slotId: 'slot-' + id, nodeId: source(id), title: source(id), assetId: source(id), path: null, version: 'v1', posterPath: "/qa-media/monitor.jpg", inMs: 200, outMs: 2200, speed: 2, gain: 1, fadeInMs: 0, fadeOutMs: 0, startMs: 1000 * i, durationMs: 1000, overlapNextMs: 0 })) };
                    }
                    if (cmd === "media_tools_status") return { ready: true };
                    if (cmd === "canvas_sequence_export_start" || cmd === "canvas_sequence_export_retry") {
                        model.exports.push({ cmd, ...args });
                        return "qa-export-" + model.exports.length;
                    }
                    if (cmd === "canvas_sequence_export_status") return {
                        jobId: args.jobId, projectId: "p", sequenceId: "qa-sequence", status: model.failExport ? "failed" : "succeeded",
                        progress: model.failExport ? 0 : 1, assetId: null, nodeId: null, errorCode: null, errorMessage: null,
                    };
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
                        const tok = String(model.history.push(structuredClone({ order:model.order, sources:model.sources, ranges:model.ranges, bgm:model.bgm, voiceClips:model.voiceClips, planned:model.planned })) - 1);
                        if (op.type === 'create_sequence')
                            model.order = op.nodeIds;
                        else if (op.type === 'insert_slot')
                            model.order.splice(op.index, 0, op.primaryNodeId);
                        else if (op.type === 'reorder_slots') model.order = op.orderedSlotIds.map(id => id.slice(5));
                        else if (op.type === 'replace_slot_node') {
                            const id = op.slotId.slice(5);
                            if (!model.order.includes(id) || model.order.some(other => other !== id && source(other) === op.nodeId)
                              || !drafts.some(asset => asset.id === op.nodeId && asset.ext === "mp4")) throw Error("不可切换来源");
                            model.sources[id] = op.nodeId;
                        }
                        else if (op.type === 'disconnect_slots') {
                            if (op.leftSlotId !== 'slot-qaB' || op.rightSlotId !== 'slot-qaC')
                                throw Error('incorrect endpoints');
                            model.order = model.order.slice(0, 2);
                        }
                        else if (op.type === 'restore') Object.assign(model, structuredClone(model.history[Number(op.token)]));
                        else if (op.type === 'split_slot') model.order.splice(model.order.indexOf(op.slotId.slice(5)) + 1, 0, 'qaSplit');
                        else if (op.type === 'remove_slot') model.order = model.order.filter(id => id !== op.slotId.slice(5));
                        else if (op.type === 'update_clip_range') model.ranges[op.nodeId] = {inMs:op.inMs,outMs:op.outMs};
                        else if (op.type === "attach_voice_clip") model.voiceClips.push({id:"voice-"+model.revision,voiceNodeId:op.voiceNodeId??null,assetId:op.assetId??null,
                          linkedSlotId:op.linkedSlotId??null,startMs:op.startMs,inMs:0,outMs:null,volume:1,muted:false,duckBgmDb:-10});
                        else if (op.type === "update_voice_clip") Object.assign(model.voiceClips.find(c=>c.id===op.voiceClipId),op.patch);
                        else if (op.type === "remove_voice_clip") model.voiceClips=model.voiceClips.filter(c=>c.id!==op.voiceClipId);
                        else if (op.type === "align_slot_to_voice") {
                          const v=voiceSnapshot().find(c=>c.id===op.voiceClipId);
                          if (v.linkedSlotId === "slot-qaB") model.planned=2000;
                          else model.ranges[v.linkedSlotId.slice(5)]={inMs:200,outMs:200+2*(v.outMs-v.inMs)};
                        }
                        else if (op.type === 'set_bgm') model.bgm = op.bgm;
                        else if (op.type === 'clear_bgm') model.bgm = null;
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
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 });
    page.setDefaultTimeout(16000);
    const problems = [];
    page.on("pageerror", error => problems.push(error.message));
    await page.route("**/qa-media/monitor.jpg*", route => route.fulfill({ path:join(root,"../../dev-doc/ui-studies/canvas-video-sequence/studio.jpg"), contentType:"image/jpeg" }));
    const wav = Buffer.alloc(44 + 32000 * 2);
    wav.write("RIFF"); wav.writeUInt32LE(wav.length - 8, 4); wav.write("WAVEfmt ",8);
    wav.writeUInt32LE(16,16); wav.writeUInt16LE(1,20); wav.writeUInt16LE(1,22);
    wav.writeUInt32LE(8000,24); wav.writeUInt32LE(16000,28); wav.writeUInt16LE(2,32); wav.writeUInt16LE(16,34);
    wav.write("data",36); wav.writeUInt32LE(wav.length - 44,40);
    await page.route("**/qa-media/tone.wav*", route => route.fulfill({ body:wav,contentType:"audio/wav" }));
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
    assert.equal(await page.getByRole('button', { name: '插入 AI 桥接', includeHidden: true }).count(), 0);
    const endpointGaps = await page.locator('.canvas-sequence-edge').evaluateAll(edges => edges.map(group => {
        const path = group.querySelector('.canvas-sequence-wire'), matrix = path.getScreenCTM();
        return [[group.dataset.leftSlot, 0], [group.dataset.rightSlot, path.getTotalLength()]].map(([slotId, length]) => {
            const card = document.querySelector('[data-canvas-node-id="' + slotId.slice(5) + '"]');
            const endpoint = path.getPointAtLength(length);
            return new DOMPoint(endpoint.x, endpoint.y).matrixTransform(matrix).y - card.getBoundingClientRect().bottom;
        });
    }));
    assert.equal(endpointGaps.length, 2);
    assert.ok(endpointGaps.flat().every(gap => gap > 0), JSON.stringify(endpointGaps));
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
    const composer = await page.locator(".canvas-composer-host").boundingBox();
    const availableBottom = Math.min(board.y + board.height, composer.y);
    assert.ok(availableBottom >= dock.y + dock.height && availableBottom - (dock.y + dock.height) < 35, JSON.stringify({board, composer, dock}));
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
    const mod = process.platform === "darwin" ? "Meta" : "Control";
    await page.evaluate(() => sessionStorage.setItem("qa-group-scene", "video"));
    await page.reload();
    const stack = card('workflow-video:g1');
    await stack.waitFor();
    assert.equal(await card('workflow-video:g2').count(), 0);
    assert.match(await stack.getAttribute('aria-label'), /workflow-video:g6/);
    const previousBoard = stack.getByRole("button", {name:"上一张生成素材"});
    await stack.hover();
    await previousBoard.click();
    await previousBoard.click();
    assert.match(await stack.getAttribute("aria-label"), /workflow-video:g4/);
    await pen.click();
    await card('qa-image').click();
    await page.getByText('播放线只连接视频卡或视频组图', { exact: true }).waitFor();
    assert.deepEqual(await callTypes(), []);
    await card('qaA').click();
    await stack.click();
    await clips.nth(1).waitFor();
    const groupOp = await page.evaluate(() => qa.calls.at(-1).op);
    assert.equal(groupOp.type === 'create_sequence' ? groupOp.nodeIds.at(-1) : groupOp.primaryNodeId, 'workflow-video:g4');
    await page.locator('[data-playline-badge="workflow-video:g1"]').waitFor({ state: 'attached' });
    await page.keyboard.press("Escape");
    await page.evaluate(async () => {
      const transport = window.__TAURI_INTERNALS__;
      await transport.invoke("canvas_sequence_mutate", {request:{projectId:"p", sequenceId:"qa-sequence", expectedRevision:qa.revision,
        op:{type:"insert_slot", index:2, slotKind:"clip", primaryNodeId:"workflow-video:g3"}}});
      await transport.invoke("plugin:event|emit", {event:"canvas-sequence://updated",payload:{projectId:"p"}});
    });
    await clips.nth(2).waitFor();

    const groupClip = page.locator(".sequence-dock-clip[data-slot-id='slot-workflow-video:g4']");
    const stackBadge = groupClip.locator(".sequence-stack-badge");
    const picker = page.getByRole("group", {name:"切换组图素材",exact:true});
    const tile = index => picker.getByRole("button", {name:new RegExp(`^第 ${index} 项`)});
    const stackCount = count => page.waitForFunction(text => document.querySelector(
      "[data-slot-id='slot-workflow-video:g4'] .sequence-stack-badge")?.textContent === text, count);
    await stackCount("4/6");
    await stackBadge.click();
    await picker.getByText("组图成员 · 第 4/6 项").waitFor();
    assert.equal(await picker.locator("video").count(), 0);
    assert.equal(await tile(5).locator("img").count(), 1);
    assert.equal(await tile(4).getAttribute("aria-pressed"), "true");
    assert.equal(await tile(3).isDisabled(), true);
    assert.match(await tile(3).getAttribute("aria-label"), /已用/);
    await tile(5).click();
    await picker.getByText("组图成员 · 第 5/6 项").waitFor();
    await tile(6).click();
    await picker.getByText("组图成员 · 第 6/6 项").waitFor();
    assert.equal(await tile(6).getAttribute("aria-pressed"), "true");
    assert.deepEqual(await page.evaluate(() => qa.calls.slice(-2).map(c => c.op.nodeId)), ["workflow-video:g5","workflow-video:g6"]);
    assert.match(await stack.getAttribute("aria-label"), /workflow-video:g4/);
    await page.keyboard.press("Escape");
    await picker.waitFor({state:"detached"});
    assert.equal(await stackBadge.evaluate(b => b === document.activeElement), true);

    const stackInspector = page.getByRole("group", {name:"组图",exact:true});
    assert.equal(await stackInspector.getByRole("button", {name:"组图第 3 项 · 已用"}).isDisabled(), true);
    await stackInspector.getByRole("button", {name:"组图第 5 项",exact:true}).click();
    await stackCount("5/6");
    await page.keyboard.press(mod + "+z");
    await stackCount("6/6");
    await groupClip.focus();
    await page.keyboard.press("ArrowUp");
    await stackCount("5/6");
    await page.keyboard.press("ArrowDown");
    await stackCount("6/6");
    await stackInspector.getByRole("button", {name:"展开组图缩略图"}).click();
    await picker.waitFor();
    await page.getByRole("button", {name:"添加配乐"}).click();
    await picker.waitFor({state:"detached"});
    await page.getByRole("searchbox", {name:"搜索项目音频"}).press("Escape");
    await stackBadge.click();
    await picker.waitFor();
    const narrowDock = page.locator(".sequence-editor-dock");
    const ratio = narrowDock.getByRole("combobox", {name:"导出比例"});
    const resolution = narrowDock.getByRole("combobox", {name:"导出分辨率"});
    const defaultSize = size => page.waitForFunction(size => document.querySelector(".sequence-export-resolution")
      ?.querySelector('option[value="source"]').textContent === "默认 · " + size, size);
    const monitorAspect = aspect => page.waitForFunction(aspect => {
      const canvas = document.querySelector(".sequence-dock-monitor");
      return Math.abs(canvas.width - canvas.height * aspect) <= 2 &&
        canvas.getContext("2d").getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data[3] === 255;
    }, aspect);
    await defaultSize("1920×1080");
    assert.equal(await ratio.inputValue(), "source");
    assert.equal(await ratio.locator('option[value="source"]').textContent(), "原比例");
    assert.equal(await resolution.inputValue(), "source");
    await monitorAspect(16 / 9);
    await ratio.selectOption("9:16");
    await defaultSize("1080×1920");
    await monitorAspect(9 / 16);

    await page.setViewportSize({width:630,height:900});
    await picker.waitFor();
    for (const theme of ["light", "dark"]) {
      await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
      await page.waitForFunction(() => {
        const rect = sel => document.querySelector(sel).getBoundingClientRect();
        const panel = rect(".sequence-stack-picker"), view = rect(".sequence-track-scroll");
        const shot = rect("[data-slot-id='slot-workflow-video:g4']");
        const transport = document.querySelector(".sequence-dock-transport");
        return panel.left >= view.left && panel.right <= view.right && panel.bottom <= shot.top &&
          transport.scrollWidth <= transport.clientWidth + 1;
      });
    }
    await narrowDock.getByRole("button", {name:"收起播放条"}).click();
    await picker.waitFor({state:"detached"});
    await narrowDock.getByRole("button", {name:"展开播放条"}).click();
    assert.equal(await picker.count(), 0);
    await monitorAspect(9 / 16);
    await page.setViewportSize({width:1600,height:1000});

    await resolution.selectOption("720");
    await page.evaluate(() => { qa.failExport = true; });
    await narrowDock.getByRole("button", {name:"导出 MP4"}).click();
    await page.waitForFunction(() => qa.exports.length === 1);
    assert.equal(await page.evaluate(() => qa.exports[0].cmd), "canvas_sequence_export_start");
    assert.deepEqual(await page.evaluate(() => qa.exports[0].preset), {width:720,height:1280,fps:25,crf:22,includePlaceholderFallback:false});
    await ratio.selectOption("1:1");
    assert.equal(await resolution.inputValue(), "720");
    assert.equal(await resolution.locator("option:checked").textContent(), "720p · 720×720");
    await monitorAspect(1);
    await page.evaluate(() => { qa.failExport = false; });
    await narrowDock.getByRole("button", {name:"重试原版本"}).click();
    await page.waitForFunction(() => qa.exports.length === 2);
    const retry = await page.evaluate(() => qa.exports[1]);
    assert.equal(retry.cmd, "canvas_sequence_export_retry");
    assert.equal(retry.jobId, "qa-export-1");
    assert.equal(retry.preset, undefined);
    await ratio.selectOption("source");
    await resolution.selectOption("source");
    await defaultSize("1920×1080");
    await monitorAspect(16 / 9);

    await ratio.selectOption("3:2");
    await resolution.selectOption("480");
    await monitorAspect(3 / 2);
    const firstClip = await clips.first().boundingBox(), moving = await groupClip.boundingBox();
    assert.ok(firstClip && moving);
    await page.mouse.move(moving.x + moving.width * .3, moving.y + moving.height * .6);
    await page.mouse.down();
    await page.mouse.move(firstClip.x + firstClip.width * .25, firstClip.y + firstClip.height * .6, {steps:12});
    await page.mouse.up();
    await defaultSize("1080×720");
    await monitorAspect(3 / 2);
    assert.equal(await resolution.inputValue(), "480");
    await ratio.selectOption("source");
    await resolution.selectOption("source");
    await defaultSize("720×1280");
    await monitorAspect(9 / 16);
    assert.equal(await resolution.inputValue(), "source");
    assert.equal((await ids())[0], "slot-workflow-video:g4");

    await page.evaluate(() => sessionStorage.setItem("qa-group-scene", "mixed"));
    await page.reload();
    await pen.click();
    await card("qaA").click();
    await stack.click();
    await clips.nth(1).waitFor();
    await page.keyboard.press("Escape");
    await clips.nth(1).locator(".sequence-stack-badge").click();
    assert.equal(await picker.locator(".sequence-stack-member").count(), 6);
    assert.equal(await tile(4).isDisabled(), true);
    assert.match(await tile(4).getAttribute("aria-label"), /非视频/);
    await tile(5).click();
    await picker.getByRole("button", {name:"上一个组图素材"}).click();
    await picker.getByText("组图成员 · 第 3/6 项").waitFor();
    await page.getByRole("button", {name:"关闭播放器"}).click();
    await picker.waitFor({state:"detached"});
    await page.locator(".sequence-dock-launcher").waitFor();
    console.log("Stack switching, mixed members, narrow themes, export ratio and resolution, monitor redraw and frozen retry passed.");

    await page.evaluate(() => {
        sessionStorage.removeItem("qa-group-scene");
        sessionStorage.setItem("qa-separated-rows", "1");
    });
    await page.reload();
    await card("qaC").click({ modifiers:[mod] });
    await card("qaB").click({ modifiers:[mod] });
    await card("qaA").click({ modifiers:[mod] });
    await card("qaC").click({ button:"right" });
    await page.getByRole("menuitem", {name:"按位置串成播放线"}).click();
    await clips.nth(2).waitFor();
    assert.deepEqual(await ids(), ["slot-qaA","slot-qaC","slot-qaB"]);
    assert.deepEqual(await callTypes(), ["create_sequence"]);
    assert.deepEqual(await page.locator("[data-playline-badge]").allTextContents(),["#01 · 1.0s","#02 · 1.0s","#03 · 1.0s"]);

    const review = page.locator(".sequence-dock-monitor"), dockRoot = page.locator(".sequence-editor-dock");
    const waitCanvas = async minWidth => page.waitForFunction(width => {
      const el = document.querySelector(".sequence-dock-monitor"), rect = el.getBoundingClientRect();
      const scale = Math.min(el.clientWidth / 160, el.clientHeight / 90) * devicePixelRatio;
      return rect.width >= width && Math.abs(rect.width / rect.height - 16 / 9) < .03
        && Math.abs(el.width - Math.round(160 * scale)) <= 2 && Math.abs(el.height - Math.round(90 * scale)) <= 2;
    }, minWidth).catch(async error => {
      const size=await review.evaluate(el=>({visible:[el.clientWidth,el.clientHeight],bitmap:[el.width,el.height],modal:el.parentElement.matches(":modal")}));
      throw new Error("Unexpected monitor dimensions: "+JSON.stringify(size),{cause:error});
    });
    await waitCanvas(250);
    // The clip covers source 0.2..2.2s while its audio stops at 0.8s. Only the first ~30% carries ink.
    await page.waitForFunction(() => {
      const el = document.querySelector(".sequence-clip-waveform");
      if (!el?.width || !el.height) return false;
      const ctx=el.getContext("2d"), alpha=x=>ctx.getImageData(Math.round(el.width*x),0,6,el.height).data.some((v,i)=>i%4===3&&v);
      return alpha(.1) && !alpha(.65);
    });
    const evidence = process.env.BOWERBIRD_SEQUENCE_UI_EVIDENCE;
    if (evidence) { await mkdir(evidence,{recursive:true}); await dockRoot.screenshot({path:join(evidence,"sequence-expanded.png")}); }
    await page.getByRole("button",{name:"影院放大预览"}).click();
    await waitCanvas(800);
    assert.equal(await page.locator("dialog:modal").count(),1);
    assert.equal(await review.count(),1);
    if (evidence) await page.screenshot({path:join(evidence,"sequence-cinema.png")});
    await page.keyboard.press("Escape");
    await waitCanvas(250);
    await page.waitForFunction(()=>!document.querySelector("dialog:modal"));
    assert.equal(await page.getByRole("button",{name:"影院放大预览"}).evaluate(b=>b===document.activeElement),true);

    const seek=page.getByRole("slider",{name:"序列播放头"});
    const head=async()=>Number(await seek.getAttribute("aria-valuenow"));
    const trackScroll=dockRoot.locator(".sequence-track-scroll");
    const timelineWidth=()=>dockRoot.locator(".sequence-timeline-grid").evaluate(el=>el.clientWidth);
    const fit=page.getByRole("button",{name:"适应",exact:true});
    const fitted=await timelineWidth();
    await seek.hover();
    await page.keyboard.down(mod);
    await page.mouse.wheel(0,-360);
    await page.keyboard.up(mod);
    await page.waitForFunction(w=>document.querySelector(".sequence-timeline-grid").clientWidth>w,fitted);
    await fit.click();
    assert.equal(await fit.getAttribute("aria-pressed"),"true");
    await page.waitForFunction(() => {
      const viewport = document.querySelector(".sequence-track-scroll").getBoundingClientRect();
      const last = document.querySelector(".sequence-dock-clip:last-of-type").getBoundingClientRect();
      return last.right <= viewport.right + 1 && last.left >= viewport.left;
    });
    assert.equal(await page.getByText("适应",{exact:true}).filter({visible:true}).count(),1);

    // Extend only this dock scenario with a second version and its native edit receipt.
    await page.evaluate(() => {
      const transport=window.__TAURI_INTERNALS__, invoke=transport.invoke.bind(transport);
      const alternate={id:"take-qaA-alt",nodeId:"qaD",assetId:"qaD",sourceVersion:"v1",outputKey:null};
      let active="take-qaA";
      const twoTakes=snapshot=>{
        const slot=snapshot?.slots.find(s=>s.id==="slot-qaA");
        if (slot) { slot.takes.push(alternate); slot.activeTakeId=active; }
        return snapshot;
      };
      transport.invoke=async(cmd,args)=>{
        const op=args?.request?.op;
        if(cmd==="canvas_sequence_mutate" && op?.type==="switch_active_take"){
          const previous=active;
          active=op.takeId;
          qa.calls.push({op,expectedRevision:args.request.expectedRevision});
          qa.revision++;
          const [snapshot]=await invoke("canvas_sequence_list",args);
          return {sequenceId:snapshot.id,revision:qa.revision,snapshot:twoTakes(snapshot),inverseOp:{...op,takeId:previous}};
        }
        const result=await invoke(cmd,args);
        if(cmd==="canvas_sequence_list") return result.map(twoTakes);
        if(cmd==="canvas_sequence_mutate") twoTakes(result.snapshot);
        return result;
      };
      return transport.invoke("plugin:event|emit",{event:"canvas-sequence://updated",payload:{projectId:"p"}});
    });
    const versions=dockRoot.getByRole("region",{name:"镜头 #01检查器"});
    const v1=versions.getByRole("button",{name:"v1"}), v2=versions.getByRole("button",{name:"v2"});
    assert.equal(await v1.getAttribute("aria-pressed"),"true");
    assert.equal(await v2.getAttribute("title"),"qaD");
    await v2.click();
    await page.waitForFunction(()=>qa.calls.at(-1)?.op.type==="switch_active_take");
    assert.deepEqual(await page.evaluate(()=>qa.calls.at(-1).op),{type:"switch_active_take",slotId:"slot-qaA",takeId:"take-qaA-alt"});
    await dockRoot.getByText("✓ 已保存",{exact:true}).waitFor();
    assert.equal(await v2.getAttribute("aria-pressed"),"true");
    await v1.click();
    await page.waitForFunction(()=>qa.calls.at(-1)?.op.takeId==="take-qaA");
    await page.waitForFunction(()=>!document.querySelector(".sequence-dock-play").disabled);
    async function headAt(ticks) {
      await seek.focus(); await seek.press("Home"); await review.focus();
      for(let i=0;i<ticks;i++) await page.keyboard.press("Shift+ArrowRight");
      assert.equal(await head(),ticks*200);
    }
    const lastOp=()=>page.evaluate(()=>qa.calls.at(-1)?.op);
    async function setNumber(form,name,value) {
      const input=form.getByRole("spinbutton",{name,exact:true});
      await input.fill(value); await input.press("Enter");
    }
    async function undoTo(type) {
      await page.waitForFunction(t=>qa.calls.at(-1)?.op.type===t,type);
      await page.keyboard.press(mod+"+z");
      await page.waitForFunction(()=>qa.calls.at(-1)?.op.type==="restore");
      await page.waitForFunction(()=>!document.querySelector(".sequence-dock-play").disabled);
    }
    await headAt(2);
    await page.keyboard.press("ArrowLeft"); assert.equal(await head(),360);
    await page.keyboard.press("ArrowRight"); assert.equal(await head(),400);
    await page.keyboard.press("[");
    assert.deepEqual(await lastOp(),{type:"update_clip_range",nodeId:"qaA",inMs:1000,outMs:2200});
    await undoTo("update_clip_range");
    await headAt(2); await page.keyboard.press("]");
    assert.deepEqual(await lastOp(),{type:"update_clip_range",nodeId:"qaA",inMs:200,outMs:1000});
    await undoTo("update_clip_range");
    await headAt(7);
    await page.keyboard.press("s");
    assert.deepEqual(await lastOp(),{type:"split_slot",slotId:"slot-qaC",atTimelineOffsetMs:400});
    await undoTo("split_slot");
    await clips.first().focus(); await page.keyboard.press("Backspace");
    await page.waitForFunction(()=>qa.calls.at(-1)?.op.type==="remove_slot");
    assert.deepEqual(await lastOp(),{type:"remove_slot",slotId:"slot-qaA"});
    assert.equal(await card("qaA").count(),1);
    await undoTo("remove_slot");
    const callsBefore = (await callTypes()).length;
    await page.locator("[data-canvas-stage]").focus(); await page.keyboard.press("Backspace");
    assert.equal((await callTypes()).length,callsBefore);
    await headAt(0);
    await page.keyboard.press("l");
    await page.getByRole("button",{name:"暂停序列"}).waitFor();
    const transport=dockRoot.locator(".sequence-dock-transport");
    await transport.getByText("2×",{exact:true}).waitFor();
    await page.keyboard.press("k"); await page.getByRole("button",{name:"播放序列"}).waitFor();
    await page.keyboard.press("j"); await transport.getByText("0.5×",{exact:true}).waitFor();
    await page.keyboard.press("k");

    await page.getByRole("button",{name:"添加配乐"}).click();
    const query=page.getByRole("searchbox",{name:"搜索项目音频"});
    await query.fill("节奏"); await query.press("Backspace"); await query.press("s");
    assert.equal((await callTypes()).length,callsBefore);
    await page.getByText("没有匹配的项目音频").waitFor();
    await query.fill("试用");
    await page.getByRole("button",{name:"试用配乐"}).click();
    await page.waitForFunction(()=>qa.calls.at(-1)?.op.type==="set_bgm");
    assert.equal((await lastOp()).bgm.assetId,"qaMusic");
    const musicForm=dockRoot.getByRole("region",{name:"配乐检查器"});
    await setNumber(musicForm,"音乐起点 s","2.00");
    await musicForm.getByRole("checkbox",{name:"循环"}).check();
    await page.waitForFunction(()=>qa.bgm?.offsetMs===2000 && qa.bgm.loop);
    const releases=await page.evaluate(()=>qa.released.length);
    await page.getByRole("button",{name:"收起播放条"}).click();
    await page.waitForFunction(n=>qa.released.slice(n).filter(t=>t==="VIDEO").length===3 && qa.released.slice(n).includes("AUDIO"),releases);
    await review.waitFor({state:"hidden"});
    await seek.waitFor({state:"detached"});
    await dockRoot.locator(".sequence-collapsed-progress").waitFor();
    await page.getByRole("button",{name:"展开播放条"}).click();
    await waitCanvas(250);
    await musicForm.getByRole("button",{name:"移除",exact:true}).click();
    await page.waitForFunction(()=>qa.bgm===null);
    await review.focus(); await undoTo("clear_bgm");
    assert.equal(await page.evaluate(()=>qa.bgm.offsetMs),2000);
    const initialHeight=(await dockRoot.boundingBox()).height;
    const grip=await dockRoot.locator(".sequence-dock-resize").boundingBox();
    await page.mouse.move(grip.x+grip.width/2,grip.y+grip.height/2);
    await page.mouse.down();
    await page.mouse.move(grip.x+grip.width/2,grip.y+grip.height/2-34,{steps:4});
    assert.ok(Math.abs((await dockRoot.boundingBox()).height-initialHeight-34)<=1);
    await page.mouse.up();
    assert.ok(Math.abs(Number(await page.evaluate(()=>localStorage.getItem("bowerbird.sequenceDock.height")))-initialHeight-34)<=1);
    const beforeClose=await page.evaluate(()=>qa.released.length);
    await page.getByRole("button",{name:"关闭播放器"}).click();
    await dockRoot.waitFor({state:"detached"});
    await page.waitForFunction(n=>qa.released.slice(n).filter(t=>t==="VIDEO").length===3 && qa.released.slice(n).includes("AUDIO"),beforeClose);
    const launcher=page.getByRole("button",{name:"播放线 · QA",exact:true});
    await launcher.click();
    await dockRoot.waitFor();
    assert.equal(await clips.first().getAttribute("aria-pressed"),"true");
    await page.waitForFunction(height=>Math.abs(document.querySelector(".sequence-editor-dock").getBoundingClientRect().height-height)<=1,initialHeight+34);
    await page.evaluate(()=>{
      localStorage.removeItem("bowerbird.sequenceDock.height");
      sessionStorage.setItem("qa-voice-scene","yes");
      sessionStorage.removeItem("qa-separated-rows");
    });
    await page.reload();
    await pen.click(); await card("qaA").click(); await card("qaB").click();
    await clips.nth(1).waitFor(); await page.keyboard.press("Escape");
    await ratio.selectOption("1:1");
    await resolution.selectOption("480");
    await narrowDock.getByRole("button", {name:"导出 MP4"}).click();
    await page.getByRole("button", {name:"按占位画面导出样片"}).click();
    await page.waitForFunction(() => qa.exports.length === 1);
    assert.deepEqual(await page.evaluate(() => qa.exports[0].preset),
      {width:480,height:480,fps:25,crf:22,includePlaceholderFallback:true});
    await page.evaluate(async()=>{
      const {canvasWorkflowController}=await import("/src/lib/canvasWorkflowRuntime.ts");
      const {newWorkflowNode}=await import("/src/lib/canvasWorkflow.ts");
      const transport=window.__TAURI_INTERNALS__, invoke=transport.invoke.bind(transport);
      transport.invoke=async(cmd,args)=>{
        const rows=await invoke(cmd,args);
        if(cmd!=="get_assets_by_ids" || !args.assetIds.includes("qaMusic")) return rows;
        const audio=await invoke("material_catalog_assets",{projectId:"p"});
        return [...rows,...audio.filter(asset=>asset.id==="qaMusic" && !rows.some(row=>row.id===asset.id))];
      };
      window.store.setState({cloudAuth:{logged_in:true,user_id:"qa"},cloudEntitlement:{user_id:"qa",tier:"pro",offline_state:"fresh",is_test_account:true,
        balances:{daily:0,sub:0,topup:0},generation_services:[],policy:{can_use_byo:true,can_use_cloud:true}}});
      const ctrl=canvasWorkflowController("p");
      await ctrl.edit([...ctrl.document.nodes,{...newWorkflowNode("voice",560,55,"codex"),id:"narr-card",voice:{id:"speaker"},prompt:"第一句对白"}]);
      await ctrl.flush();
    });
    const voiceCard=page.locator('[data-workflow-card="narr-card"]').first();
    const lane=page.locator("[data-sequence-voice-drop]"), musicLane=page.locator("[data-sequence-music-drop]"), blocks=page.locator("[data-voice-clip]");
    async function dropAt(from,fraction,target=lane) {
      const b=await from.boundingBox(), dst=await target.boundingBox();
      assert.ok(b && dst);
      const scale=Number(await target.getAttribute("data-px-per-ms"));
      const total=Number(await seek.getAttribute("aria-valuemax"));
      const x=dst.x+Math.min(dst.width,scale*total)*fraction;
      await page.mouse.move(b.x+Math.min(25,b.width*.25),b.y+Math.min(10,b.height*.5));
      await page.mouse.down(); await page.mouse.move(x,dst.y+dst.height/2,{steps:20}); await page.mouse.up();
      return (x-dst.x)/scale;
    }
    await dropAt(voiceCard.locator("header").first(),.35,musicLane);
    await page.getByText("配乐需要音频素材，角色声音请拖到旁白轨",{exact:true}).waitFor();
    assert.equal(await page.evaluate(()=>qa.bgm),null);
    await dropAt(voiceCard.locator("header").first(),.23);
    await blocks.first().waitFor();
    assert.equal(await blocks.first().getAttribute("data-state"),"pending");
    assert.ok(Math.abs((await lastOp()).startMs-460)<10);
    await blocks.first().click();
    const text=voiceCard.getByRole("textbox",{name:"配音台词"});
    await page.waitForFunction(()=>document.activeElement?.getAttribute("aria-label")==="配音台词");
    await text.fill("这是正式的新台词");
    assert.equal(await page.evaluate(()=>qa.jobs.length),0);
    await voiceCard.getByRole("button",{name:"生成配音"}).click();
    await page.waitForFunction(()=>qa.jobs.length===1);
    async function notifyJob(id,status,project="p") {
      await page.evaluate(async ({id,status,project})=>{
        const job=qa.jobs.find(j=>j.id===id);
        await window.__TAURI_INTERNALS__.invoke("plugin:event|emit",{event:"voice://job-updated",
          payload:{project,id,purpose:"speech",request_key:job?.request_key,status}});
      }, {id,status,project});
    }
    await notifyJob("speech-1","succeeded","other-project");
    await notifyJob("speech-1","succeeded");
    assert.equal(await blocks.first().getAttribute("data-state"),"pending");
    await page.evaluate(()=>Object.assign(qa.jobs[0],{status:"succeeded",asset_id:"speech-1-out",message:"完成"}));
    await page.evaluate(()=>{qa.holdReceipt=true;});
    await notifyJob("speech-1","succeeded");
    assert.equal(await blocks.first().getAttribute("data-state"),"pending");
    await page.evaluate(()=>{qa.holdReceipt=false;});
    await notifyJob("speech-1","succeeded");
    await page.waitForFunction(()=>document.querySelector("[data-voice-clip]")?.dataset.state==="ready");
    assert.equal(await page.evaluate(()=>qa.jobs[0].provider),"voxcpm2");
    const form=dockRoot.getByRole("region",{name:"旁白检查器"});
    await text.fill("改词后由用户再次生成");
    assert.equal(await page.evaluate(()=>qa.jobs.length),1);
    await voiceCard.getByRole("button",{name:"生成配音"}).click();
    await page.waitForFunction(()=>qa.jobs.length===2);
    assert.equal(await form.getByRole("spinbutton",{name:"出点 s"}).inputValue(),"1.20");
    await page.evaluate(()=>Object.assign(qa.jobs[1],{status:"succeeded",asset_id:"speech-2-out",message:"完成"}));
    await notifyJob("speech-2","succeeded");
    await page.waitForFunction(()=>document.querySelector(".sequence-voice-parameters [name=outMs]")?.value==="1.90");
    await notifyJob("speech-1","succeeded");
    assert.equal(await form.getByRole("spinbutton",{name:"出点 s"}).inputValue(),"1.90");
    await setNumber(form,"开始 s","0.30");
    await setNumber(form,"出点 s","0.70");
    await form.getByLabel("绑定镜头").selectOption("slot-qaA");
    await page.waitForFunction(()=>qa.voiceClips[0].linkedSlotId==="slot-qaA" && qa.voiceClips[0].startMs===300 && qa.voiceClips[0].outMs===700);
    await form.getByRole("button",{name:"按旁白时长对齐镜头"}).click();
    await undoTo("align_slot_to_voice");
    await form.getByLabel("绑定镜头").selectOption("slot-qaB");
    await page.waitForFunction(()=>qa.voiceClips[0].linkedSlotId==="slot-qaB");
    await form.getByRole("button",{name:"按旁白时长对齐镜头"}).click();
    await dockRoot.getByText("镜头已对齐至 2.00 秒").waitFor();
    await undoTo("align_slot_to_voice");
    await page.evaluate(()=>{qa.holdWave=true;});
    const timeAtDrop=await dropAt(card("narr-node"),.62);
    await blocks.nth(1).waitFor();
    const voiceDrop=await lastOp();
    assert.equal(voiceDrop.type,"attach_voice_clip");
    assert.equal(voiceDrop.assetId,"narr-audio");
    assert.ok(Math.abs(voiceDrop.startMs-timeAtDrop)<=40);
    await page.waitForFunction(()=>typeof qa.finishWave==="function");
    await dropAt(card("narr-node"),.35,musicLane);
    await page.waitForFunction(()=>qa.bgm?.assetId==="narr-audio");
    assert.equal((await lastOp()).type,"set_bgm");
    const refresh=()=>page.evaluate(()=>window.__TAURI_INTERNALS__.invoke("plugin:event|emit",{event:"canvas-sequence://updated",payload:{projectId:"p"}}));
    await page.evaluate(()=>{qa.version=2;});
    await refresh();
    await page.waitForFunction(()=>qa.waveRequests.some(r=>r.assetId==="narr-audio" && r.version===2));
    await page.evaluate(()=>qa.finishWave());
    await page.waitForFunction(()=>{
      const el=document.querySelectorAll("[data-voice-clip]")[1]?.querySelector("canvas");
      if (!el?.width) return false;
      const ink=x=>{
        const w=4, bitmap=el.getContext("2d").getImageData(Math.floor(el.width*x),0,w,el.height).data;
        let rows=0; for(let y=0;y<el.height;y++) if(Array.from({length:w},(_,col)=>bitmap[4*(y*w+col)+3]).some(Boolean)) rows++;
        return rows;
      };
      return ink(.15)>ink(.8)+1;
    });
    await blocks.nth(1).click();
    await form.getByRole("spinbutton",{name:"出点 s"}).waitFor({state:"attached"});
    assert.equal(await form.getByRole("spinbutton",{name:"出点 s"}).inputValue(),"1.50");
    await form.getByRole("button",{name:"打开原音频"}).click();
    await page.getByRole("button",{name:"关闭预览",exact:true}).click();
    await notifyJob("speech-older","succeeded"); await notifyJob("speech-1","failed");
    assert.equal(await blocks.first().getAttribute("data-state"),"ready");
    await page.evaluate(()=>{qa.unavailable="narr-audio";}); await refresh();
    await page.waitForFunction(()=>document.querySelectorAll("[data-voice-clip]")[1]?.dataset.state==="unavailable");
    assert.equal(await blocks.nth(1).locator("canvas").count(),0);
    await page.evaluate(()=>{qa.unavailable=null;}); await refresh();
    await page.waitForFunction(()=>document.querySelectorAll("[data-voice-clip]")[1]?.dataset.state==="ready");
    const libraryDrop = target => target.evaluate(async el => {
      const {setDragAssets}=await import("/src/lib/dragPayload.ts");
      const rect=el.getBoundingClientRect(), view=el.closest(".sequence-track-scroll").getBoundingClientRect();
      const scale=Number(el.dataset.pxPerMs);
      const duration=Number(document.querySelector("[aria-label='序列播放头']").getAttribute("aria-valuemax"));
      const x=Math.min(rect.left+duration*scale,view.right)-40, y=rect.top+rect.height/2;
      const hit=document.elementFromPoint(x,y), dataTransfer=new DataTransfer();
      const at=(x-rect.left)/scale;
      setDragAssets(["narr-audio"]);
      try {
        hit.dispatchEvent(new DragEvent("dragover",{bubbles:true,cancelable:true,clientX:x,clientY:y,dataTransfer}));
        if (!el.hasAttribute("data-drop-hover")) throw Error("Missing lane drop feedback");
        hit.dispatchEvent(new DragEvent("drop",{bubbles:true,cancelable:true,clientX:x,clientY:y,dataTransfer}));
        if (el.hasAttribute("data-drop-hover")) throw Error("Lane drop feedback remained after drop");
        return at;
      } finally { setDragAssets(null); }
    });
    await fit.click();
    const libraryAt=await libraryDrop(lane);
    await page.waitForFunction(()=>qa.voiceClips.length===3);
    assert.equal((await lastOp()).type,"attach_voice_clip");
    assert.ok(Math.abs((await lastOp()).startMs-libraryAt)<=40);
    await undoTo("attach_voice_clip");
    await libraryDrop(musicLane);
    await page.waitForFunction(()=>qa.calls.at(-1)?.op.type==="set_bgm");
    assert.equal((await lastOp()).bgm.assetId,"narr-audio");
    await dockRoot.locator("[data-bgm-end-ms]").click();
    const bgm=dockRoot.getByRole("region",{name:"配乐检查器"});
    await setNumber(bgm,"淡入 s","0.20");
    await bgm.getByRole("button",{name:"更换",exact:true}).click();
    await page.getByRole("button",{name:"试用配乐"}).click();
    await page.waitForFunction(()=>qa.bgm?.assetId==="qaMusic" && qa.bgm?.fadeInMs===200);
    await setNumber(bgm,"音乐起点 s","3.00");
    await dockRoot.locator('[data-bgm-end-ms="1000"]').waitFor();
    const cut=await dockRoot.locator('.sequence-dock-clip[data-slot-id="slot-qaB"]').boundingBox(), music=await dockRoot.locator("[data-bgm-end-ms]").boundingBox();
    assert.ok(Math.abs(cut.x-music.x-music.width)<2,"music ends at the second shot cut");
    await bgm.getByRole("checkbox",{name:"循环"}).check();
    await dockRoot.locator('[data-bgm-end-ms="2000"][data-loop=true]').waitFor();
    await page.evaluate(()=>{qa.dissolve=true;qa.revision++;}); await refresh();
    const blend=dockRoot.getByRole("img",{name:"叠化"});
    await blend.waitFor();
    const rulerCut=dockRoot.locator('.sequence-dock-clip[data-slot-id="slot-qaB"]');
    await rulerCut.press("Enter"); assert.equal(await head(),800);
    const trackPositions=()=>page.evaluate(()=>[".sequence-dock-clip[data-slot-id='slot-qaB']",'.sequence-dissolve','.sequence-playhead',".sequence-music-lane",".sequence-voice-lanes"].map(s=>document.querySelector(s).getBoundingClientRect().left));
    const aligned=await trackPositions();
    assert.ok(Math.abs(aligned[0]-aligned[1])<2 && Math.abs(aligned[0]-aligned[2])<2);
    if(evidence) await dockRoot.screenshot({path:join(evidence,"sequence-voice-tracks.png")});
    await page.keyboard.press("=");
    assert.equal(await fit.getAttribute("aria-pressed"),"false");
    await trackScroll.evaluate(el=>{el.style.width="240px";el.scrollLeft=48;});
    const scrolled=await trackPositions();
    assert.ok((await trackScroll.evaluate(el=>el.scrollLeft))>0);
    assert.ok(Math.abs(scrolled[0]-scrolled[1])<2 && Math.abs(scrolled[0]-scrolled[2])<2 && Math.abs(scrolled[3]-scrolled[4])<2);
    await page.waitForFunction(() => {
      const view = document.querySelector(".sequence-track-scroll"), first = document.querySelector(".sequence-dock-clip canvas");
      return first?.width > 0 && first.width <= view.clientWidth * devicePixelRatio;
    });
    await trackScroll.evaluate(el=>{el.style.width="";el.scrollLeft=0;});
    await fit.click();
    const screenshot = process.env.BOWERBIRD_SEQUENCE_DOCK_SCREENSHOT;
    if (screenshot) {
      await blocks.nth(1).click();
      await form.waitFor();
      await musicLane.getByText("试用配乐",{exact:true}).waitFor();
      const notice=page.getByRole("button",{name:"关闭通知",exact:true});
      while (await notice.count()) await notice.first().click();
      await page.waitForFunction(()=>!document.querySelector(".sequence-dock-play").disabled);
      await seek.press("Home");
      await seek.press("Shift+ArrowRight");
      await page.getByText("缓冲中",{exact:true}).waitFor({state:"hidden"});
      assert.equal(await page.locator("html").getAttribute("data-theme"),"dark");
      await page.screenshot({path:screenshot,scale:"css",animations:"disabled"});
    }
    await page.evaluate(async()=>{
      const {canvasWorkflowController}=await import("/src/lib/canvasWorkflowRuntime.ts"), ctrl=canvasWorkflowController("p");
      await ctrl.edit(ctrl.document.nodes.filter(n=>n.id!=="narr-card")); await ctrl.flush();
    });
    await page.waitForFunction(()=>document.querySelector("[data-voice-clip]")?.dataset.state==="unavailable");
    assert.equal(await blocks.nth(1).getAttribute("data-state"),"ready");
    await blocks.first().click();
    await blocks.first().focus();
    await page.keyboard.press("Delete");
    await undoTo("remove_voice_clip");
    assert.equal(await blocks.count(),2);
    assert.equal(await page.getByText(/BGM/).filter({visible:true}).count(),0);
    const durations=await page.evaluate(async()=>{
      const {compileAgentPrompt,newWorkflowNode}=await import("/src/lib/canvasWorkflow.ts");
      const {executeAgentCard}=await import("/src/lib/canvasWorkflowCardExecutors.ts");
      const manual="景别由远到近", node={...newWorkflowNode("agent",10,10,"codex"),skill:"hyperframes",targetDurationMs:1250,prompt:manual};
      const step={}, submitted=[];
      const host={step:async(_,__,patch)=>Object.assign(step,patch),chatResult:async()=>{submitted.push(step.agentInput.prompt);return null;}};
      const submit=()=>executeAgentCard(host,{runId:"isolated",step,node,halted:()=>false,orderedAssets:[],outputTargets:[],agentVisualProfile:null,agentInput:compileAgentPrompt(node,{})});
      await submit();node.targetDurationMs=3600;await submit();
      return {submitted,manual:node.prompt,ordinary:compileAgentPrompt({...node,skill:null},{}).prompt,legacy:compileAgentPrompt({...node,targetDurationMs:undefined},{}).prompt};
    });
    assert.match(durations.submitted[0],/1250 毫秒/);assert.equal(durations.submitted[1],durations.submitted[0]);
    assert.equal(durations.ordinary,durations.manual);assert.equal(durations.legacy,durations.manual);
    const providerCheck=await page.evaluate(async()=>{
      const {voiceApi}=await import("/src/lib/voice.ts");
      const {canvasWorkflowController}=await import("/src/lib/canvasWorkflowRuntime.ts");
      const {newWorkflowNode}=await import("/src/lib/canvasWorkflow.ts");
      const ctrl=canvasWorkflowController("p"), before=qa.jobs.length;
      const fetcher=window.fetch; let external=0, message="";
      window.fetch=(input,init)=>{const url=new URL(input instanceof Request?input.url:String(input),location.href); if(url.origin!==location.origin) external++; return fetcher(input,init);};
      try{
        try{await voiceApi.start("p","关闭的提供商","speaker",undefined,"off",undefined,undefined,"doubao_tts");}catch(e){message=String(e);}
        await ctrl.edit([...ctrl.document.nodes,{...newWorkflowNode("voice",520,80,"codex"),id:"gated-voice",voice:{id:"speaker",provider:"doubao_tts"},prompt:"不应提交"}]);await ctrl.flush();
        try{await ctrl.start("gated-voice",true);}catch{}
      }finally{window.fetch=fetcher;}
      return {before,after:qa.jobs.length,external,message};
    });
    assert.equal(providerCheck.before,providerCheck.after);assert.equal(providerCheck.external,0);assert.match(providerCheck.message,/尚未开放/);
    const gated=page.locator('[data-workflow-card="gated-voice"]').first();
    await gated.getByText("当前语音引擎尚未开放",{exact:true}).waitFor();
    assert.equal(await gated.getByRole("button",{name:"生成配音"}).count(),0);
    assert.deepEqual(problems, []);
    console.log('CanvasWorkspace playline, cinema, timeline zoom, music, voice card generation, waveform revisions, track alignment, provider gating and undo passed.');
}
catch (error) {
    console.error(error);
    process.exitCode = 1;
}
finally {
    await browser?.close();
    server.httpServer?.closeAllConnections();
    await server.close();
    await rm(cacheDir, { recursive: true, force: true });
}
