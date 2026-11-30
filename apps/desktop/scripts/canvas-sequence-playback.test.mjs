import assert from "node:assert/strict";
import {createServer} from "node:http";
import {execFileSync,spawn} from "node:child_process";
import {readFile,writeFile,mkdtemp,mkdir,rm} from "node:fs/promises";
import {existsSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";

const root=fileURLToPath(new URL("../../../",import.meta.url));
const git=execFileSync("git",["-C",root,"rev-parse","--path-format=absolute","--git-common-dir"],{encoding:"utf8"}).trim();
const main=path.dirname(git);
const desktop=createRequire(path.join(main,"apps/desktop/package.json"));
const renderer=createRequire(path.join(main,"apps/html-renderer/package.json"));
const script=await readFile(new URL("../src/lib/sequencePlaybackEngine.ts",import.meta.url),"utf8");
const ts=desktop("typescript");
const javascript=ts.transpileModule(script,{compilerOptions:{target:ts.ScriptTarget.ES2021,module:ts.ModuleKind.ES2020}}).outputText;

async function fixture() {
  const {SequencePlaybackEngine}=await import("/engine.js");
  const canvas=document.querySelector("canvas"),players=[],musicElements=[];
  const gains = new WeakMap(), meters = new WeakMap();
  const originalConnect = MediaElementAudioSourceNode.prototype.connect;
  MediaElementAudioSourceNode.prototype.connect = function(node, ...rest) {
    if (this.mediaElement instanceof HTMLAudioElement && node instanceof GainNode) {
      gains.set(this.mediaElement, node);
      const meter=node.context.createAnalyser();meter.fftSize=256;
      node.connect(meter);meters.set(this.mediaElement,meter);
    }
    return originalConnect.call(this, node, ...rest);
  };
  const downstream = new WeakMap();
  const gainConnect = GainNode.prototype.connect;
  GainNode.prototype.connect = function(node,...rest) {
    if (node instanceof GainNode) downstream.set(this,node);
    return gainConnect.call(this,node,...rest);
  };
  function outputLevel(el) {
    const source = gains.get(el), output = downstream.get(source) || source;
    if (!output) return 0;
    let meter = meters.get(output);
    if (!meter) {
      meter = output.context.createAnalyser();
      meter.fftSize = 256;
      output.connect(meter); meters.set(output,meter);
    }
    const samples = new Float32Array(meter.fftSize);
    meter.getFloatTimeDomainData(samples);
    return Math.max(...samples.map(Math.abs));
  }
  const create=document.createElement.bind(document);
  document.createElement=(name,...a)=>{const elem=create(name,...a);if(name==="video")players.push(elem);if(name==="audio")musicElements.push(elem);return elem;};
  const engine=new SequencePlaybackEngine(canvas,(url)=>url);
  const part=(slotId,path,startMs,overlapNextMs)=>({slotId,nodeId:slotId,title:slotId,assetId:slotId,path,version:"v1",posterPath:null,inMs:0,outMs:1500,speed:1,gain:1,fadeInMs:0,fadeOutMs:0,startMs,durationMs:1500,overlapNextMs});
  const plan={projectId:"p",sequenceId:"s",revision:1,durationMs:2600,preset:{width:320,height:180},segments:[part("a","/red.mp4",0,400),part("b","/blue.mp4",1100,0)]};
  const events=[];engine.subscribe(state=>events.push(state));
  const wait=async predicate=>{const deadline=performance.now()+9000;while(!predicate()){if(performance.now()>deadline)throw Error("timeout "+JSON.stringify({last:events.at(-1),v:players.map(v=>[v.src,v.readyState,v.currentTime,v.seeking,v.error?.message]),pixel:pixel()}));await new Promise(r=>setTimeout(r,20));}};
  const pixel=()=>[...canvas.getContext("2d").getImageData(160,90,1,1).data].slice(0,3);
  const expect=(yes,msg)=>{if(!yes)throw Error(msg);};
  try{
    engine.load(plan);engine.seek(500);await wait(()=>pixel()[0]>235);const red=pixel();
    engine.seek(1300);await wait(()=>{const p=pixel();return Math.abs(p[0]-127)<8&&Math.abs(p[2]-128)<8;});const middle=pixel();
    engine.seek(1800);await wait(()=>pixel()[2]>235&&pixel()[0]<15);const blue=pixel();
    engine.seek(950);engine.play();await wait(()=>events.some(x=>x.activeSlotId==="b"&&x.isPlaying&&x.playheadMs>1450));engine.pause();
    engine.seek(2510);engine.play();await wait(()=>!events.at(-1).isPlaying&&events.at(-1).playheadMs===2600);
    expect(!events.at(-1).buffering,"EOF left decoder buffering");
    engine.scrub("a",350);await wait(()=>pixel()[0]>235);
    engine.load({...plan,revision:2,segments:[{...part("pending",null,0,0),title:"待生成"}],durationMs:1500});engine.seek(750);const placeholder=pixel();expect(events.at(-1).activeSlotId==="pending","placeholder missing");
    engine.resize(480, 270, 2);
    expect(canvas.width===960 && canvas.height===540,"DPR backing store");
    const bgm={assetId:"tone",version:"audio-v1",path:"/music.wav",durationMs:1000,offsetMs:300,loop:true,volume:.5,fadeInMs:0,fadeOutMs:0};
    engine.load({...plan, revision:3, bgm});
    engine.seek(300); engine.setPlaybackRate(2); engine.play();
    await wait(()=>events.at(-1).isPlaying && events.at(-1).playheadMs>820 && !events.at(-1).buffering);
    const track=musicElements.at(-1);
    let heard=0;
    await wait(()=>{
      const meter=meters.get(track); if(!meter) return false;
      const samples=new Float32Array(meter.fftSize);meter.getFloatTimeDomainData(samples);
      heard=Math.max(...samples.map(Math.abs));return heard>.015 && heard<.09;
    });
    engine.pause();
    expect(track.playbackRate===2 && players.some(v=>v.playbackRate===2),"rate not shared by music/video");
    expect(track.paused && !track.muted && gains.get(track)?.gain.value===.5,"BGM must connect to preview mix");
    expect(track.currentTime>=.30 && track.currentTime<.7,"source-offset loop wrap");
    engine.setPlaybackRate(.5); engine.seek(1520);
    await wait(()=>!track.seeking && Math.abs(track.currentTime-.42)<.02);
    expect(track.playbackRate===.5,"J rate not applied to BGM");
    engine.seek(1300); await wait(()=>{const p=pixel();return Math.abs(p[0]-127)<8&&Math.abs(p[2]-128)<8;});
    expect(canvas.width===960 && canvas.height===540,"dissolve preserved wrong surface");
    engine.load({...plan,revision:4,bgm:{...bgm,loop:false,fadeInMs:2000,fadeOutMs:2000}});
    const shortTrack=musicElements.at(-1);
    await wait(()=>!!gains.get(shortTrack));
    engine.seek(350);
    await wait(()=>Math.abs(gains.get(shortTrack).gain.value-.125)<.002);
    expect(Math.abs(shortTrack.currentTime-.65)<.02,"paused music seek");
    engine.seek(950); expect(shortTrack.paused && gains.get(shortTrack).gain.value===0,"nonloop tail must be silent");
    const narration = (id, startMs, inMs, outMs, duckBgmDb, path="/voice.wav") =>
      ({id,assetId:id,path,version:"speech-v1",startMs,inMs,outMs,volume:.5,duckBgmDb});
    const voicePlan = {...plan,revision:5,durationMs:2400,
      segments:[{...part("voice-preview",null,0,0),durationMs:2400,outMs:2400}],
      bgm:{...bgm,path:"/bed.wav",offsetMs:0,durationMs:3000,loop:false},
      voiceClips:[narration("a",600,200,1100,-10),narration("b",950,0,400,-20),
        narration("missing",0,0,2300,-30,"/missing.wav")]};
    engine.setPlaybackRate(1);engine.load(voicePlan);engine.seek(0);engine.play();
    const bed=musicElements.find(el=>el.src.endsWith("/bed.wav"));
    async function sample(from,to) {
      let level=0;
      await wait(()=>{
        const ms=events.at(-1).playheadMs;
        if(ms>=to)throw Error("missed audio sample at "+from+"ms");
        if(ms<from || events.at(-1).buffering) return false;
        level=outputLevel(bed);return level>.002;
      });
      return level;
    }
    const dry = await sample(250,400), ducked = await sample(825,925);
    const voice=musicElements.find(el=>el.src.endsWith("/voice.wav") && !el.paused);
    let speech=0; await wait(()=>voice && (speech=outputLevel(voice))>.025);
    const overlap = await sample(1150,1300), restored = await sample(1775,1900);
    const db = level => 20*Math.log10(level/dry);
    expect(Math.abs(db(ducked)+10)<1.3 && Math.abs(db(overlap)+20)<1.3 &&
      Math.abs(db(restored))<.8,"measured BGM levels "+JSON.stringify({dry,ducked,overlap,restored}));
    engine.pause();engine.seek(875);
    await wait(()=>musicElements.some(el=>el.src.endsWith("/voice.wav") && !el.seeking && Math.abs(el.currentTime-.475)<.015));
    engine.setPlaybackRate(2);engine.play();
    await wait(()=>musicElements.some(el=>el.src.endsWith("/voice.wav") && !el.paused && el.playbackRate===2));
    engine.pause();expect(musicElements.every(el=>el.paused),"pause retained narration");
    // Halfway through the 150 ms release, a seek must instantly restore the absolute envelope.
    engine.seek(1575);await wait(()=>Math.abs(downstream.get(gains.get(bed)).gain.value-.6581)<.03);
    engine.seek(415);await wait(()=>Math.abs(downstream.get(gains.get(bed)).gain.value-1)<.01);
    engine.play();await wait(()=>!events.at(-1).isPlaying && events.at(-1).playheadMs===2400);
    expect(!events.at(-1).error && musicElements.every(el=>el.paused),"missing narration interrupted video");
    const voiceLevels = {dry,ducked,overlap,restored,speech,duckDb:db(ducked),overlapDb:db(overlap)};
    engine.load({...plan, revision:5, bgm:{...bgm,path:"/invalid.wav"}});
    engine.play();await wait(()=>!!events.at(-1).error&&!events.at(-1).isPlaying&&!events.at(-1).buffering);
    engine.play();await wait(()=>!!events.at(-1).error&&!events.at(-1).isPlaying&&!events.at(-1).buffering);
    engine.load({...plan,revision:3,segments:[part("broken","/unreadable.mp4",0,0)],durationMs:1500});
    engine.play();await wait(()=>!!events.at(-1).error&&!events.at(-1).isPlaying&&!events.at(-1).buffering);
    engine.dispose();expect(players.length===3,"decoder count");expect(players.every(v=>v.paused&&!v.getAttribute("src")),"decoders retained source");
    expect(musicElements.every(m=>m.paused&&!m.getAttribute("src")),"music retained source after switch/close");
    return {success:true,decoderCount:players.length,musicReleased:musicElements.length,heard,voiceLevels,red,middle,blue,placeholder};
  }finally{engine.dispose();document.createElement=create;delete MediaElementAudioSourceNode.prototype.connect;delete GainNode.prototype.connect;}
}

export async function verify(native=false) {
  const dir=await mkdtemp(path.join(tmpdir(),"sequence-player-"));
  let browser,server;
  try{
    const ff=process.env.BOWERBIRD_FFMPEG_BINARY||"ffmpeg";
    const files={};
    for(const color of ["red","blue"]){
      const dest=path.join(dir,color+".mp4");
      execFileSync(ff,["-nostdin","-loglevel","error","-y","-f","lavfi","-i","color=c="+color+":s=320x180:r=25:d=2","-f","lavfi","-i","sine=frequency=440:duration=2","-c:v","libx264","-pix_fmt","yuv420p","-c:a","aac","-movflags","+faststart",dest]);
      files["/"+color+".mp4"]=await readFile(dest);
    }
    const wav=path.join(dir,"music.wav");
    execFileSync(ff,["-nostdin","-v","error","-y","-f","lavfi","-i","sine=frequency=880:duration=1",wav]);
    files["/music.wav"]=await readFile(wav);
    for (const [name,hz] of [["bed",880],["voice",440]]) {
      const wavPath=path.join(dir,name+".wav");
      execFileSync(ff,["-nostdin","-v","error","-y","-f","lavfi","-i","sine=frequency="+hz+":duration=3",wavPath]);
      files["/"+name+".wav"]=await readFile(wavPath);
    }
    const html='<!doctype html><meta charset="utf-8"><canvas></canvas><script type="module">const fixture='+fixture.toString()+';try{window.result=await fixture()}catch(e){window.result={success:false,error:String(e)}}if(location.search==="?native")location.href="bb-player-result://result?payload="+encodeURIComponent(JSON.stringify(window.result))</script>';
    server=createServer((req,res)=>{
      const p=req.url.split("?")[0];if(p==="/"){res.setHeader("content-type","text/html; charset=utf-8");return res.end(html);}
      if(p==="/engine.js"){res.setHeader("content-type","text/javascript; charset=utf-8");return res.end(javascript);}
      const buf=files[p];if(!buf){res.writeHead(404);return res.end();}
      const match=/^bytes=(\d+)-(\d*)$/.exec(req.headers.range||"");res.setHeader("Content-Type",p.endsWith(".wav")?"audio/wav":"video/mp4");res.setHeader("Accept-Ranges","bytes");
      if(match){const start=+match[1],end=match[2]?Math.min(+match[2],buf.length-1):buf.length-1;res.writeHead(206,{"Content-Range":"bytes "+start+"-"+end+"/"+buf.length,"Content-Length":end-start+1});return res.end(buf.subarray(start,end+1));}
      res.setHeader("Content-Length",buf.length);res.end(buf);
    });await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
    const url="http://127.0.0.1:"+server.address().port+"/";
    // FFmpeg above only creates synthetic inputs. Neither the browser nor WebView sees those tools.
    const playbackEnv = { ...process.env };
    const pathVariable = Object.keys(playbackEnv).find(k => k.toLowerCase()==="path");
    if(pathVariable) playbackEnv[pathVariable] = playbackEnv[pathVariable].split(path.delimiter).filter(entry=>
      !["ffmpeg","ffprobe"].some(tool=>existsSync(path.join(entry,tool+(process.platform==="win32"?".exe":""))))
    ).join(path.delimiter);
    playbackEnv.BOWERBIRD_FFMPEG_BINARY=path.join(dir,"no-external-ffmpeg");
    playbackEnv.BOWERBIRD_FFPROBE_BINARY=path.join(dir,"no-external-ffprobe");
    let result;
    if(native){
      const name=process.platform==="win32"?"video_player_smoke.exe":"video_player_smoke";
      const exe=process.env.BOWERBIRD_SEQUENCE_WEBVIEW_BIN||path.join(main,"apps/desktop/src-tauri/target/debug/examples",name);
      assert.ok(existsSync(exe),"Build existing --example video_player_smoke first");
      await mkdir(path.join(dir,"appdata"));await mkdir(path.join(dir,"localappdata"));
      const child=spawn(exe,[],{windowsHide:true,env:{...playbackEnv,APPDATA:path.join(dir,"appdata"),LOCALAPPDATA:path.join(dir,"localappdata"),BOWERBIRD_PLAYER_TEST_ROOT:dir,BOWERBIRD_PLAYER_TEST_URL:url+"?native"},stdio:"ignore"});
      const timer=setTimeout(()=>child.kill(),80000);
      try{const code=await new Promise((resolve,reject)=>{child.once("error",reject);child.once("exit",resolve);});result=JSON.parse(await readFile(path.join(dir,"result.json"),"utf8"));assert.equal(code,0,JSON.stringify(result));}finally{clearTimeout(timer);if(child.exitCode===null)child.kill();}
    }else{
      browser=await renderer("playwright").chromium.launch({channel:process.platform==="win32"?"msedge":"chrome",headless:true,env:playbackEnv,args:["--autoplay-policy=no-user-gesture-required"]});
      const page=await browser.newPage();await page.goto(url);await page.waitForFunction(()=>!!window.result,{},{timeout:30000});result=await page.evaluate(()=>window.result);
    }
    assert.equal(result.success,true,result.error);console.log(native?"System WebView":"Chromium",JSON.stringify(result));
  }finally{await browser?.close();if(server)await new Promise(resolve=>server.close(resolve));await rm(dir,{force:true,recursive:true,maxRetries:3,retryDelay:125});}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))await verify();
