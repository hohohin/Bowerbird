import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { existsSync } from "node:fs";
const directory=path.dirname(fileURLToPath(import.meta.url));
const root=path.resolve(directory,"../../..");
const common=spawnSync("git",["-C",root,"rev-parse","--path-format=absolute","--git-common-dir"],{encoding:"utf8"});
const primary=common.status===0?path.dirname(common.stdout.trim()):root;
let playwright;
for(const repo of [root,primary]){
 try{playwright=createRequire(path.join(repo,"apps/html-renderer/package.json"))("playwright");break;}catch{}
}
if(!playwright)throw Error("请先在仓库内安装现有 html-renderer 的 Playwright 依赖");
const channels=process.platform==="win32"?["msedge","chrome"]:["chrome",undefined];
let browser;
for(const channel of channels){try{browser=await playwright.chromium.launch({headless:true,channel});break;}catch(e){if(channel===channels.at(-1))throw e;}}
try{
 const page=await browser.newPage({viewport:{width:1440,height:900},deviceScaleFactor:1});
 const errors=[];page.on("pageerror",e=>errors.push(String(e)));
 await page.goto(pathToFileURL(path.join(directory,"index.html")).href);
 page.setDefaultTimeout(9000);
 const card=id=>page.locator('#graph .card[data-id="'+id+'"]'),film=page.locator("#film .strip"),guide=page.locator("#draftWire"),pen=page.locator("#pen");
 const ids=()=>film.evaluateAll(nodes=>nodes.map(n=>n.dataset.id));const wire=(from,to)=>page.locator('.saved-line[data-from="'+from+'"][data-to="'+to+'"]');
 const pos=()=>page.locator("#graph .card").evaluateAll(ns=>Object.fromEntries(ns.map(n=>[n.dataset.id,[n.offsetLeft,n.offsetTop,n.style.transform]])));
 const edgePoint=async(a,b,ratio=.3)=>page.locator('.wire-hit[data-from="'+a+'"][data-to="'+b+'"]').evaluate((p,r)=>{const spot=p.getPointAtLength(p.getTotalLength()*r),m=p.getScreenCTM();return {x:m.a*spot.x+m.c*spot.y+m.e,y:m.b*spot.x+m.d*spot.y+m.f};},ratio);
 const hoverEdge=async(a,b)=>{const p=await edgePoint(a,b);await page.mouse.move(p.x,p.y);};
 const rightOn=async(a,b)=>{const p=await edgePoint(a,b);await page.mouse.click(p.x,p.y,{button:"right"});};
 const initialPositions=await pos();assert.equal(await page.locator("#graph .card").count(),5);assert.equal(await film.count(),0);assert.ok(await page.locator("#story").isVisible());assert.ok(!await page.locator("#play").isEnabled());
 assert.ok(!await page.locator("#dock svg,#dock .line-action,#dock .link").count());assert.ok(await page.locator("#surface #wireLayer").count());
 await card("s1").click();assert.equal(await film.count(),0);await page.keyboard.press("p");await card("s1").click();assert.deepEqual(await ids(),[]);assert.ok(!await page.locator("#undo").isEnabled());await page.waitForFunction(()=>document.querySelector("#draftWire").getAttribute("visibility")==="visible");
 const d0=await guide.getAttribute("d");await card("s3").hover();assert.notEqual(await guide.getAttribute("d"),d0);
 await page.locator("#story").hover();assert.equal(await guide.getAttribute("visibility"),"hidden");assert.match(await page.locator("#wireHint").textContent(),/林间拾光/);
 await page.keyboard.press("Escape");assert.deepEqual(await ids(),[]);await page.click("#pen");await card("s1").click();await page.click("#select");assert.deepEqual(await ids(),[]);
 await page.click("#pen");await card("s1").click();await card("s3").click();assert.deepEqual(await ids(),["s1","s3"]);await wire("s1","s3").waitFor({state:"attached"});assert.deepEqual(await pos(),initialPositions,"first connection moved a canvas material");
 await card("s3").click();assert.deepEqual(await ids(),["s1","s3"]);assert.equal(await pen.getAttribute("aria-pressed"),"true");
 await film.first().click();assert.equal(await guide.getAttribute("visibility"),"hidden");assert.deepEqual(await ids(),["s1","s3"]);assert.match(await page.locator("#wireHint").textContent(),/暮色羽影/);
 await card("s2").click();assert.deepEqual(await ids(),["s1","s3","s2"]);await wire("s3","s2").waitFor({state:"attached"});assert.deepEqual(await pos(),initialPositions,"third mirror shifted the board");
 await page.click("#undo");assert.deepEqual(await ids(),["s1","s3"]);assert.match(await page.locator("#wireHint").textContent(),/暮色羽影/);await page.click("#undo");assert.deepEqual(await ids(),[]);await page.click("#redo");assert.match(await page.locator("#wireHint").textContent(),/暮色羽影/);await card("s2").click();
 await page.keyboard.press("Escape");assert.deepEqual(await ids(),["s1","s3","s2"]);const legacy=await wire("s3","s2").getAttribute("d");
 const b=await card("s2").boundingBox();await page.mouse.move(b.x+30,b.y+35);await page.mouse.down();await page.mouse.move(b.x-18,b.y+50,{steps:8});await page.mouse.up();await page.waitForTimeout(260);
 assert.deepEqual(await ids(),["s1","s3","s2"]);assert.notEqual(await wire("s3","s2").getAttribute("d"),legacy);
 const moved=await pos();await film.nth(2).dragTo(film.first(),{targetPosition:{x:10,y:18}});assert.deepEqual(await ids(),["s2","s1","s3"]);assert.deepEqual(await pos(),moved);await page.click("#undo");assert.deepEqual(await ids(),["s1","s3","s2"]);
 await page.waitForFunction(()=>document.querySelector("video").readyState>=2);
 const jump=async v=>{await page.locator("#seek").fill(String(v));await page.locator("#seek").dispatchEvent("input");};
 await jump(2.89);await page.click("#play");await page.waitForFunction(()=>document.querySelector("#now").textContent==="暮色羽影" && document.querySelector("video").currentTime>14);await page.click("#play");
 await jump(6.1);await page.click("#play");await page.waitForFunction(()=>document.querySelector("#now").textContent==="展台换色" && document.querySelector("video").currentTime>8 && document.querySelector("video").currentTime<13);await page.click("#play");
 await card("s3").click();await page.mouse.move(22,22);await page.waitForTimeout(2550);await page.screenshot({path:path.join(directory,"preview.png")});assert.ok(existsSync(path.join(directory,"preview.png")));
 await jump(1);await page.click("#split");assert.equal(await film.count(),4);await page.click("#undo");assert.equal(await film.count(),3);await page.click("#redo");assert.equal(await film.count(),4);await page.click("#undo");
 await card("s1").click();const old=await page.locator("#rangeInfo").textContent(),knob=await page.locator("#film .strip .handle.end").first().boundingBox();const x=knob.x+knob.width/2,y=knob.y+knob.height/2;await page.mouse.move(x,y);await page.mouse.down();await page.mouse.move(x-40,y,{steps:6});await page.mouse.up();assert.notEqual(await page.locator("#rangeInfo").textContent(),old);await page.click("#undo");assert.equal(await page.locator("#rangeInfo").textContent(),old);
 await page.click("#alt");assert.match(await page.locator("#now").textContent(),/备选/);await page.click("#undo");
 await page.keyboard.press("p");await card("s1").click();await card("wing0").click();assert.deepEqual(await ids(),["s1","wing0","s3","s2"]);await page.click("#undo");await page.keyboard.press("v");
 await hoverEdge("s1","s3");await page.locator("#surface .line-action.insert").first().click();await page.getByRole("button",{name:"插入 AI 桥接"}).click();assert.equal(await film.count(),4);assert.ok(await page.locator("#generate").isVisible());
 await page.click("#generate");assert.ok(await page.locator("#confirmDialog").isVisible());await page.click("#confirm");assert.ok(!await page.locator("#generate").isVisible());await page.click("#undo");assert.ok(await page.locator("#generate").isVisible());await page.click("#undo");assert.equal(await film.count(),3);
 await page.setViewportSize({width:540,height:760});await page.click("#expand");assert.ok(!await page.locator("#story").isVisible());await page.click("#expand");assert.ok(await page.locator("#story").isVisible());for(const id of ["#play","#seek","#expand","#draft"]){const box=await page.locator(id).boundingBox();assert.ok(box&&box.x>=0&&box.x+box.width<=541,id);}
 await page.setViewportSize({width:1440,height:900});await page.reload();
 const disconnectButton=(a,b)=>page.locator('.unlink[data-from="'+a+'"][data-to="'+b+'"]');
 const wireHit=(a,b)=>page.locator('.wire-hit[data-from="'+a+'"][data-to="'+b+'"]');
 const draw=async names=>{await page.click("#pen");for(const name of names)await card(name).click();await page.keyboard.press("Escape");};
 await draw(["s1","s2","s3","wing0"]);assert.deepEqual(await ids(),["s1","s2","s3","wing0"]);
 const fourPositions=await pos();await hoverEdge("s3","wing0");await disconnectButton("s3","wing0").click();assert.deepEqual(await ids(),["s1","s2","s3"]);assert.deepEqual(await pos(),fourPositions);assert.equal(await page.locator(".saved-line").count(),2);
 await page.click("#undo");assert.deepEqual(await ids(),["s1","s2","s3","wing0"]);await page.click("#redo");assert.deepEqual(await ids(),["s1","s2","s3"]);await draw(["s3","wing0"]);assert.deepEqual(await ids(),["s1","s2","s3","wing0"]);
 await page.mouse.move(25,30);assert.ok(!await disconnectButton("s2","s3").isVisible());
 await hoverEdge("s2","s3");assert.ok(await disconnectButton("s2","s3").isVisible());assert.ok(!await disconnectButton("s1","s2").isVisible());
 await disconnectButton("s2","s3").hover();assert.ok(await disconnectButton("s2","s3").isVisible());await page.screenshot({path:path.join(directory,"disconnect.png")});
 await page.mouse.move(25,30);assert.ok(!await disconnectButton("s2","s3").isVisible());await rightOn("s2","s3");assert.equal(await page.locator("dialog[open]").count(),0);
 await card("s1").click();assert.deepEqual(await ids(),["s1","s2"]);await wire("s3","wing0").waitFor({state:"attached"});assert.equal(await wire("s2","s3").count(),0);
 await jump(6.89);await page.click("#play");await page.waitForFunction(()=>document.querySelector("#play").getAttribute("aria-label")==="播放");assert.equal(await page.locator("#now").textContent(),"展台换色");
 await card("s3").click();assert.deepEqual(await ids(),["s3","wing0"]);await page.click("#undo");assert.deepEqual(await ids(),["s1","s2","s3","wing0"]);await page.click("#redo");assert.deepEqual(await ids(),["s3","wing0"]);
 await draw(["s2","s3"]);assert.deepEqual(await ids(),["s1","s2","s3","wing0"]);assert.deepEqual(await pos(),fourPositions);
 await wireHit("s2","s3").focus();await disconnectButton("s2","s3").focus();await page.screenshot({path:path.join(directory,"preview.png")});
 await page.reload();await draw(["s1","s2"]);await card("s1").click();await page.click("#alt");
 const kh=await page.locator("#film .strip .handle.end").first().boundingBox();
 await page.mouse.move(kh.x+3,kh.y+10);await page.mouse.down();await page.mouse.move(kh.x-32,kh.y+10,{steps:4});await page.mouse.up();
 const cutRange=await page.locator("#rangeInfo").textContent(),duoPositions=await pos();
 await wireHit("s1","s2").focus();await disconnectButton("s1","s2").focus();await page.keyboard.press("Enter");assert.deepEqual(await ids(),[]);assert.equal(await page.locator("#graph .card").count(),5);assert.equal(await card("s1").locator(".tag").textContent(),"备选");assert.deepEqual(await pos(),duoPositions);
 await page.click("#undo");assert.deepEqual(await ids(),["s1","s2"]);await page.click("#redo");assert.deepEqual(await ids(),[]);await draw(["s1","s2"]);assert.deepEqual(await ids(),["s1","s2"]);await card("s1").click();assert.equal(await page.locator("#rangeInfo").textContent(),cutRange);assert.equal(await card("s1").locator(".tag").textContent(),"备选");
 // Every right-click while the drawing tool is active is the same operation as Escape.
 await page.reload();await page.click("#pen");await page.locator("#surface").click({position:{x:12,y:12},button:"right"});assert.equal(await pen.getAttribute("aria-pressed"),"false");assert.deepEqual(await ids(),[]);assert.ok(!await page.locator("#undo").isEnabled());
 await page.click("#pen");await card("s1").click();await card("s1").click({button:"right"});assert.equal(await pen.getAttribute("aria-pressed"),"false");assert.deepEqual(await ids(),[]);assert.ok(!await page.locator("#undo").isEnabled());
 await page.click("#pen");await card("s1").click();await card("s2").click();await rightOn("s1","s2");assert.deepEqual(await ids(),["s1","s2"]);assert.equal(await pen.getAttribute("aria-pressed"),"false");await page.click("#undo");assert.deepEqual(await ids(),[]);await page.click("#redo");
 await page.click("#pen");await card("s2").click();await card("s3").click();await hoverEdge("s1","s2");await disconnectButton("s1","s2").click({button:"right"});assert.equal(await pen.getAttribute("aria-pressed"),"false");assert.deepEqual(await ids(),["s1","s2","s3"]);await page.click("#undo");assert.deepEqual(await ids(),["s1","s2"]);await page.click("#redo");
 await page.click("#pen");await page.locator("#surface").click({button:"right",position:{x:10,y:10}});assert.deepEqual(await ids(),["s1","s2","s3"]);assert.equal(await pen.getAttribute("aria-pressed"),"false");await rightOn("s2","s3");assert.deepEqual(await ids(),["s1","s2"]);await page.click("#undo");assert.deepEqual(await ids(),["s1","s2","s3"]);
 const touch=await browser.newPage({viewport:{width:1000,height:800},hasTouch:true,isMobile:true});await touch.goto(pathToFileURL(path.join(directory,"index.html")).href);await touch.locator("#pen").tap();await touch.locator('.card[data-id="s1"]').tap();await touch.locator('.card[data-id="s3"]').tap();await touch.locator("#select").tap();
 const touchHit=touch.locator(".wire-hit").first(),point=await touchHit.evaluate(p=>{const m=p.getScreenCTM(),v=p.getPointAtLength(p.getTotalLength()*.35);return {x:m.a*v.x+m.e,y:m.d*v.y+m.f};});await touch.touchscreen.tap(point.x,point.y);assert.ok(await touch.locator(".unlink").isVisible());await touch.locator(".unlink").tap();assert.equal(await touch.locator("#film .strip").count(),0);await touch.close();
 assert.deepEqual(errors,[]);console.log("PASS V5 Edge: P/Esc/right-click priority incl active line/control/empty; direct right-click unlink and undo; exclusive hover/focus/touch; all V3/V4 film and sequence assertions.");
}finally{await browser.close();}
