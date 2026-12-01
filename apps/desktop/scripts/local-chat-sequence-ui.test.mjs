import assert from "node:assert/strict";
import { createServer } from "vite";
const { chromium } = await import(process.env.BOWERBIRD_PLAYWRIGHT_MODULE || "../../html-renderer/node_modules/playwright/index.mjs");
const server = await createServer({cacheDir:".tmp/sequence-chat-ui/vite",server:{host:"127.0.0.1",port:17975,strictPort:false,hmr:false,watch:null}});
await server.listen();
const browser = await chromium.launch({channel:process.env.BOWERBIRD_BROWSER_CHANNEL || "chrome",headless:true});
const page = await browser.newPage({viewport:{width:1500,height:1020}});
page.setDefaultTimeout(15000);
const panel = page.locator('[data-project-inspector="chat"]');
const card = page.locator(".workflow-card.is-agent").first();
const dialog = page.getByRole("dialog");
const check = async(scope,write) => {
  await dialog.getByLabel("检索范围").selectOption(scope);
  if (scope === "folder") await dialog.getByLabel("文件夹",{exact:true}).selectOption("folder-1");
  await dialog.getByLabel("目标播放线").selectOption("s1");
  await dialog.getByRole("checkbox").setChecked(write);
  await dialog.getByRole("button",{name:"允许本轮使用"}).click();
};
const finish = async () => {
  await page.getByRole("button",{name:"完成回复",exact:true}).click();
  await page.waitForFunction(async () => {
    const {useLocalChatStore}=await import("/src/lib/localChatStore.ts");
    const store=useLocalChatStore.getState();
    return !Object.values(store.sending).some(Boolean) && Object.values(store.summaries).every(s=>s.status!=="running" && s.status!=="stopping");
  });
};
const lastInput = () => page.evaluate(() => window.localChatFixture.inspect().calls.filter(c=>c.command==="local_chat_send").at(-1)?.args.input);
try {
  await page.goto("http://127.0.0.1:"+server.httpServer.address().port+"/scripts/fixtures/local-chat/preview.html?toolbar-pro=1");
  await page.locator('.canvas-workspace[aria-busy="false"]').waitFor();
  await page.evaluate(() => {
    const original=window.__TAURI_INTERNALS__.invoke;
    const slot={id:"third",slotKind:"generation",sourceNodeId:"fixture-placeholder",primaryNodeId:"fixture-placeholder",activeTakeId:null,
      plannedDurationMs:5000,transition:{type:"cut"},takes:[],state:"pending",prompt:"采访占位",referenceAssetId:null,mediaError:null,
      assetId:null,clip:null,effectiveMs:5000,startMs:0};
    const sequence={id:"s1",title:"采访",projectId:"p",revision:1,sectionNodeId:null,aspectRatio:"16:9",fpsNum:30,fpsDen:1,durationMs:5000,slots:[slot],latestExport:null};
    window.__TAURI_INTERNALS__.invoke=async (command,args) => {
      if (command==="local_chat_cards_undo" && args.actionId==="fixture-action") {
        const { useLocalChatStore }=await import("/src/lib/localChatStore.ts");
        const chat=useLocalChatStore.getState().conversations[args.conversationId];
        window.undoneSequenceCall=args;
        return {...chat,revision:chat.revision+1,actions:chat.actions.map(a=>a.id===args.actionId ? {...a,status:"undone"} : a)};
      }
      return command==="folder_connections" ? Promise.resolve([{id:"folder-1",path:"fixture/videos",available:true}])
      : command==="canvas_sequence_list" ? Promise.resolve([sequence]) : command==="canvas_sequence_get" ? Promise.resolve(sequence) : original(command,args);
    };
    window.openedSequences=[];
    window.addEventListener("canvas-video-sequence:open",event=>window.openedSequences.push(event.detail));
  });
  const editor=page.locator(".creation-dock .ProseMirror");
  await editor.waitFor();
  const expand=page.getByRole("button",{name:"展开创作描述",exact:true});
  if(await expand.count())await expand.click();
  await page.getByRole("group",{name:"创作方式"}).getByRole("button",{name:"Agent",exact:true}).click();
  await page.locator(".creation-dock").getByRole("button",{name:"视频检索",exact:true}).click();
  await check("project",true);
  await editor.fill("开始测试");
  await editor.press("Control+Enter");
  await panel.waitFor();
  assert.deepEqual((await lastInput()).sequenceGrant,{library:{scope:"project"},allowWrite:true,sequenceId:"s1"});
  await finish();
  await panel.getByRole("button",{name:"视频检索",exact:true}).click();
  await check("project",false);
  await panel.getByRole("textbox",{name:"继续对话",exact:true}).fill("检索采访");
  await panel.getByRole("button",{name:"发送对话消息",exact:true}).click();
  await page.waitForFunction(()=>window.localChatFixture.inspect().calls.filter(c=>c.command==="local_chat_send").at(-1)?.args.input.text==="检索采访");
  assert.deepEqual((await lastInput()).sequenceGrant,{library:{scope:"project"},allowWrite:false,sequenceId:"s1"});
  await panel.getByRole("button",{name:"视频检索",exact:true}).waitFor();
  await finish();
  await panel.getByRole("button",{name:"关闭对话详情",exact:true}).click();
  await card.getByRole("button",{name:"视频检索",exact:true}).click();
  await check("folder",true);
  await card.getByRole("textbox",{name:"续聊消息"}).fill("只改第三段");
  await card.getByRole("button",{name:"发送续聊消息"}).click();
  await page.waitForFunction(()=>window.localChatFixture.inspect().calls.filter(c=>c.command==="local_chat_send").at(-1)?.args.input.text==="只改第三段");
  assert.deepEqual((await lastInput()).sequenceGrant,{library:{scope:"folder",folderId:"folder-1"},allowWrite:true,sequenceId:"s1"});
  await finish();
  await card.getByRole("button",{name:"视频检索",exact:true}).click();
  await check("all",false);
  await card.getByRole("button",{name:"全部素材 · 只读"}).click();
  await dialog.getByRole("button",{name:"关闭检索"}).click();
  await card.getByRole("textbox",{name:"续聊消息"}).fill("继续普通对话");
  await card.getByRole("button",{name:"发送续聊消息"}).click();
  await page.waitForFunction(()=>window.localChatFixture.inspect().calls.filter(c=>c.command==="local_chat_send").at(-1)?.args.input.text==="继续普通对话");
  assert.equal((await lastInput()).sequenceGrant,undefined);
  await finish();
  await card.getByRole("button",{name:"查看 Agent 详情",exact:true}).click();
  await panel.waitFor();
  await page.evaluate(async () => {
    const { useLocalChatStore }=await import("/src/lib/localChatStore.ts");
    const store=useLocalChatStore.getState(), chat=Object.values(store.conversations)[0];
    store.applyConversation({...chat,revision:chat.revision+1,actions:[{id:"fixture-action",conversationId:chat.id,turnId:chat.messages.at(-1).turnId,
      callId:"edit-3",sequenceId:"s1",slotId:"third",status:"created",cards:[],createdAt:Date.now(),undoneAt:null}]});
  });
  await panel.getByRole("button",{name:"定位播放线"}).click();
  await panel.getByRole("button",{name:"预览成片"}).click();
  assert.deepEqual(await page.evaluate(()=>window.openedSequences),[{projectId:"p",sequenceId:"s1",slotId:"third"},{projectId:"p",sequenceId:"s1",slotId:"third",play:true}]);
  await panel.getByRole("button",{name:"撤销此次修改"}).click();
  await panel.getByText("已撤销此次操作",{exact:true}).waitFor();
  assert.equal((await page.evaluate(()=>window.undoneSequenceCall)).actionId,"fixture-action");
  assert.equal(await panel.getByRole("button",{name:"预览成片"}).count(),0);
  await panel.getByRole("button",{name:"关闭对话详情",exact:true}).click();
  await page.getByRole("button",{name:"收起播放条",exact:true}).click();
  await card.getByRole("button",{name:"新建对话",exact:true}).click();
  const prompt=card.getByRole("textbox",{name:"Agent 要求"});
  await prompt.fill("空白卡首轮检索");
  await card.getByRole("button",{name:"视频检索",exact:true}).click();
  await check("all",false);
  await card.getByRole("button",{name:"运行此卡片",exact:true}).click();
  await page.waitForFunction(()=>window.localChatFixture.inspect().calls.some(c=>c.command==="local_chat_send" && c.args.input.manualCardRun && c.args.input.text.includes("空白卡首轮检索")));
  const manual=await lastInput();
  assert.equal(manual.manualCardRun,true);
  assert.deepEqual(manual.sequenceGrant,{library:{scope:"all"},allowWrite:false,sequenceId:"s1"});
  assert.ok(manual.agentNodeId && manual.sequenceGrantAccount);
  console.log("Sequence UI passed: initial composer grant, normal send, project read, folder write, revocation, exact receipt preview and undo, first explicit Agent card run.");
} finally {
  await browser.close();
  await server.close();
}
