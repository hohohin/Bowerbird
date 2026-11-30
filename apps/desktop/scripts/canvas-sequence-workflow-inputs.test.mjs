import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {execFileSync} from "node:child_process";
import {createRequire} from "node:module";
import vm from "node:vm";

const root=fileURLToPath(new URL("../../../",import.meta.url));
const main=path.dirname(execFileSync("git",["-C",root,"rev-parse","--path-format=absolute","--git-common-dir"],{encoding:"utf8"}).trim());
const ts=createRequire(path.join(main,"apps/desktop/package.json"))("typescript");
const calls=[], sent=[], modules=new Map();
let revision=4;
const range={a:[430,1070],b:[290,670]};
const plan=()=>({projectId:"p",sequenceId:"s",revision,segments:Object.entries(range).map(([slotId,[inMs,outMs]])=>({slotId,path:"/"+slotId+".mp4",inMs,outMs,version:"v"}))});
const ports={image:"r2v-image",video:"r2v-video",audio:"r2v-audio"};
const noop=()=>{}, pass=x=>x;
const workflow={H3_R2V_INPUT_PORTS:ports,newWorkflowNode:(kind,x,y,provider)=>({kind,x,y,provider,id:crypto.randomUUID(),inputs:{},outputs:{}}),
  generationInputNode:pass,workflowInputValues:()=>({}),generationReferencePreviewOrder:()=>[],filterDisconnectedReferences:(_,v)=>v,h3RunReferences:()=>[],
  compileGenerationPrompt:(node,v)=>({prompt:node.prompt,assetIds:(v.image??[]).flatMap(x=>x.assetIds)})};
const comfy={DEFAULT_COMFY_VIDEO:{},comfyVideoOptionsForMode:(v,mode)=>({...v,mode}),comfyVideoMode:v=>v.mode};
const load=name=>{
  if(modules.has(name))return modules.get(name);
  const file=path.join(root,"apps/desktop/src/lib",name+".ts"),exports={};modules.set(name,exports);
  const js=ts.transpileModule(readFileSync(file,"utf8"),{compilerOptions:{target:ts.ScriptTarget.ES2021,module:ts.ModuleKind.CommonJS}}).outputText;
  const resolve=spec=>{
    if(spec==="@tauri-apps/api/core")return {convertFileSrc:pass,invoke:async (cmd,v)=>{
      calls.push([cmd,structuredClone(v)]);
      if(cmd==="canvas_sequence_preview_plan")return plan();
      if(cmd==="canvas_sequence_prepare_reference")return {id:"private-"+v.slotId+"-"+v.runId};
      if(cmd==="canvas_sequence_boundary_frame")return {id:v.slotId+"-"+v.position+"-r"+v.revision};
      assert.fail(cmd);
    }};
    switch(path.basename(spec)){
      case "sequenceWorkflowInputs":case "sequenceSlotMedia":return load(path.basename(spec));
      case "videoFrame":return {readVideoBoundaryFrame:async()=>{throw Error("exercise native IPC decode");}};
      case "canvasWorkflow":return workflow;
      case "comfyVideo":return comfy;
      case "workflowAgentOutputs":return {agentWriterValue:()=>undefined};
      case "canvasWorkflowMediaInputs":return {prepareWorkflowMediaInputs:async()=>{}};
      case "workflowVideoFrames":return {resolveVideoCardOutputs:async()=>{}};
      case "api":return {api:{getAssetsByIds:async ids=>ids.map(id=>({id,store_path:"/"+id+".png"}))}};
      case "audioMedia":return {isAudioPath:()=>false};
      case "videoGeneration":return {isVideoPath:()=>false};
      case "canvasWorkflowCardExecutors":return {executeComfyVideoCard:(_,data)=>sent.push(data),executeGenerationCard:(_,data)=>sent.push(data)};
      default:return {};
    }
  };
  vm.runInThisContext("(function(exports,require){"+js+"\n})",{filename:file})(exports,resolve);
  return exports;
};
const lib=load("sequenceWorkflowInputs"),{createWorkflowStepExecutor}=load("executors/workflowStep");
const bridge=lib.sequenceBridgeOp("p","s","a","b",40,80), derivative=lib.sequenceDerivativeOp("p","s","a",80,80);
assert.equal(calls.length,0,"creating draft must not inspect or materialize media");
async function execute(node,step={status:"pending"},automatic=false){
  const run={automatic,steps:{[node.id]:step},order:[node.id]};
  const host={projectId:"p",document:{nodes:[node]},desktop:{getState:()=>({})},progress:noop,run:()=>run,
    step:async(_,id,change)=>Object.assign(run.steps[id],change),runComfyVideo:async()=>sent.push("recovered-local"),recoverVideoResult:async()=>sent.push("recovered-cloud")};
  await createWorkflowStepExecutor(host,{runId:"run",halted:()=>false,executionStopped:()=>false,signal:new AbortController().signal})(node.id);return step;
}
const step=await execute(bridge.card);
assert.deepEqual(calls.map(x=>x[0]),["canvas_sequence_preview_plan","canvas_sequence_boundary_frame","canvas_sequence_boundary_frame"]);
assert.deepEqual(calls.slice(1).map(x=>[x[1].slotId,x[1].position,x[1].revision]),[["a","last",4],["b","first",4]]);
assert.equal(sent.at(-1).values["first-frame"][0].assetIds[0],"a-last-r4");
assert.equal(sent.at(-1).values["last-frame"][0].assetIds[0],"b-first-r4");
revision=5;calls.length=0;
await execute(bridge.card,step);assert.equal(calls.length,0,"resuming a frozen run should retain its original crop");
assert.equal(sent.at(-1).values["first-frame"][0].assetIds[0],"a-last-r4");
await execute(derivative.card);
assert.equal(calls.at(-1)[0],"canvas_sequence_prepare_reference");
assert.equal(sent.at(-1).values[ports.video][0].assetIds[0],"private-a-run");
const cloud={id:"c",kind:"generation",inputs:{},outputs:{},prompt:"gen",generation:{media:"video"},sequenceReference:bridge.card.sequenceInputs.firstFrame};
await execute(cloud);assert.deepEqual(sent.at(-1).assetIds,["a-last-r5"]);
calls.length=0;
await execute(bridge.card,{jobId:"existing",status:"waiting"});
await execute(cloud,{jobId:"existing-cloud",status:"waiting"});
assert.deepEqual(sent.slice(-2),["recovered-local","recovered-cloud"]);assert.equal(calls.length,0);
await assert.rejects(()=>execute(derivative.card,{status:"pending"},true),/手动运行/);
await assert.rejects(()=>execute({...cloud,sequenceReference:{...cloud.sequenceReference,projectId:"other"}}),/其他项目/);
assert.equal(calls.length,0);
console.log("PASS workflow step + mock IPC: no draft media calls; two exact bridge boundaries; R2V private range; Agent previous range; frozen revision; read-only recovery; automatic/cross-project rejection");
