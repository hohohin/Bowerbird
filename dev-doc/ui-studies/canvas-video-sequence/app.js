"use strict";
const $ = id => document.getElementById(id);
const clipSource = "../../../website/public/assets/web/launch-720.mp4";
const assets = {
  woods: {title:"林间拾光", start:.35, end:3.40, poster:"woods.jpg"},
  studio: {title:"展台换色", start:8.05, end:12.05, poster:"studio.jpg"},
  violet: {title:"暮色羽影", start:14.20, end:17.40, poster:"violet.jpg"},
  wing: {title:"飞向纸页", start:3.55, end:5.95, poster:"wing.jpg"},
  alt: {title:"暖黄备选", start:9.80, end:14.80, poster:"alt.jpg"},
  pending: {title:"片尾生成镜头", start:0, end:3, poster:""},
  bridge: {title:"AI 桥接", start:0, end:2.5, poster:""}
};
const clone = value => JSON.parse(JSON.stringify(value));
function makeClip(id,key){const a=assets[key];return {id,key,title:a.title,start:a.start,end:a.end,alt:false};}
const boardSources = [makeClip("s1","woods"),makeClip("s2","studio"),makeClip("s3","violet"),makeClip("wing0","wing"),makeClip("pending0","pending")];
const layout=new Map([["s1",[.055,.095]],["s2",[.465,.79]],["s3",[.77,.072]],["wing0",[.09,.85]],["pending0",[.91,.82]]]);
function locate(card,p){card.style.setProperty("--x",p[0]*100+"%");card.style.setProperty("--y",p[1]*100+"%");card.style.transform="translate("+(-p[0]*100)+"%,"+(-p[1]*100)+"%)";}
let clips = [], otherChains=[], loose=[], tail=null, pointer=null, wireFrame=0, touchEdge=null;
const chains=()=>[clips,...otherChains].filter(chain=>chain.length>=2);
const chainFor=id=>chains().find(list=>list.some(c=>c.id===id));
const sourceItems=()=>Array.from(new Map([...boardSources,...loose,...otherChains.flat(),...clips].map(c=>[c.id,c])).values());
const sourceClip=id=>sourceItems().find(c=>c.id===id);
function switchChain(chain){if(chain===clips)return;otherChains=chains().filter(group=>group!==chain);clips=chain;}
function rememberLoose(c){loose=loose.filter(item=>item.id!==c.id);loose.push(clone(c));}
function routeTo(id){const group=chainFor(id);if(!group)return;pause();switchChain(group);jump(id);}
let selected=null,head=0,playing=false,expanded=true,pen=false,serial=4,insertAt=0,dragId=null,lastTick=0,frame=0,noticeTimer,monitorKey="";
const past=[],future=[]; const length=c=>c.end-c.start; const duration=()=>clips.reduce((n,c)=>n+length(c),0);
const time=v=>String(Math.floor(Math.max(0,v)/60)).padStart(2,"0")+":"+Math.max(0,v%60).toFixed(2).padStart(5,"0");
const sec=v=>v.toFixed(2)+" s"; const media=c=>assets[c.alt?"alt":c.key]; const waiting=c=>!media(c).poster;
function active(){return clips.find(c=>c.id===selected);}
function before(index){return clips.slice(0,index).reduce((n,c)=>n+length(c),0);}
function where(t){let base=0;for(let i=0;i<clips.length;i++){if(t<base+length(clips[i])-.00001||i===clips.length-1)return {c:clips[i],base,index:i};base+=length(clips[i]);}}
function snapshot(){return {clips:clone(clips),otherChains:clone(otherChains),loose:clone(loose),selected,head};}
function push(state){past.push(state);future.length=0;}
function change(work){const old=snapshot();pause();work();if(JSON.stringify([old.clips,old.otherChains,old.loose])!==JSON.stringify([clips,otherChains,loose]))push(old);render();}
function restore(from,to){if(!from.length)return;pause();to.push(snapshot());const state=from.pop();clips=state.clips;otherChains=state.otherChains;loose=state.loose;selected=state.selected;head=state.head;tail=pen?(clips.at(-1)?.id??null):null;pointer=null;render();}
function notify(message){$("notice").textContent=message;clearTimeout(noticeTimer);noticeTimer=setTimeout(()=>$("notice").textContent="",2400);}
function jump(id){const i=clips.findIndex(c=>c.id===id);if(i<0)return;selected=id;head=before(i);render();}
function seek(value){head=Math.max(0,Math.min(duration(),value));const found=where(head);if(!found)return;const switched=selected!==found.c.id;selected=found.c.id;if(switched)render();else refreshClock(true);}
function selectTool(value){
 touchEdge=null;pen=value;tail=null;pointer=null;$("pen").classList.toggle("on",pen);$("select").classList.toggle("on",!pen);$("pen").setAttribute("aria-pressed",String(pen));$("select").setAttribute("aria-pressed",String(!pen));
 document.querySelector(".workspace").classList.toggle("pen-mode",pen);render();
}
function connect(id){
 const node=sourceClip(id);if(!node)return;
 if(!tail){tail=id;render();return;}if(tail===id)return;
 const origin=sourceClip(tail),left=chainFor(tail),right=chainFor(id);
 if(left&&left===right){notify("这两个镜头已在同一条播放线上");return;}
 if(right && right[0].id!==id){notify("请连接到另一段播放线的起点");return;}
 if(left&&right&&left.at(-1).id!==tail){notify("请从前一段播放线的末端连接");return;}
 change(()=>{
   const remaining=chains().filter(c=>c!==left&&c!==right);
   if(left&&!right){
     const at=left.findIndex(c=>c.id===tail);clips=[...left.slice(0,at+1),clone(node),...left.slice(at+1)];
   }else clips=[...(left??[clone(origin)]),...(right??[clone(node)])];
   otherChains=remaining;loose=loose.filter(c=>!clips.some(link=>link.id===c.id));tail=id;selected=id;head=before(clips.findIndex(c=>c.id===id));
 });
}
function disconnect(from,to){
 const group=chainFor(from),cut=group?.findIndex((c,i)=>c.id===from&&group[i+1]?.id===to);
 if(!group||cut===undefined||cut<0)return;
 change(()=>{
   const rest=chains().filter(g=>g!==group),parts=[group.slice(0,cut+1),group.slice(cut+1)];
   const linked=parts.filter(part=>part.length>=2);for(const part of parts)if(part.length===1)rememberLoose(part[0]);
   const groups=rest.concat(linked),previousSelection=selected;
   const next=groups.find(part=>part.some(c=>c.id===previousSelection))??linked[0]??groups[0]??[];
   clips=next;otherChains=groups.filter(part=>part!==next);tail=null;pointer=null;
   selected=clips.some(c=>c.id===previousSelection)?previousSelection:clips[0]?.id??null;
   head=selected?before(clips.findIndex(c=>c.id===selected)):0;
 });notify("已断开画板连线");
}
function insertForEdge(from,to){
 const chain=chainFor(from);if(!chain)return;const i=chain.findIndex((c,n)=>c.id===from&&chain[n+1]?.id===to);if(i<0)return;
 routeTo(from);target(i+1);
}
const svgNS="http://www.w3.org/2000/svg";const el=(type,attrs)=>{const item=document.createElementNS(svgNS,type);for(const [k,v] of Object.entries(attrs))item.setAttribute(k,String(v));return item;};
function anchor(id,side){
 const n=$("graph").querySelector('[data-id="'+id+'"]');if(!n)return null;
 const r=n.getBoundingClientRect(),area=$("surface").getBoundingClientRect();
 return {x:(side==="right"?r.right:side==="left"?r.left:r.left+r.width/2)-area.left,y:r.top+r.height*.5-area.top};
}
function revealEdge(group){
 for(const other of $("savedLines").querySelectorAll(".wire-edge.revealed"))if(other!==group)other.classList.remove("revealed");
 group?.classList.add("revealed");
}
document.addEventListener("contextmenu",e=>{
 if(!pen)return;e.preventDefault();e.stopImmediatePropagation();touchEdge=null;selectTool(false);
},true);
document.addEventListener("pointerdown",e=>{if(!e.target.closest?.(".wire-edge")){touchEdge=null;revealEdge(null);}},true);
function drawWires(){
 wireFrame=0;const saved=$("savedLines");saved.replaceChildren();
 for(const chain of chains())for(let i=1;i<chain.length;i++){
   const from=chain[i-1].id,to=chain[i].id;
   const left=anchor(from),right=anchor(to);if(!left||!right)continue;
   const forward=left.x<=right.x,a=anchor(from,forward?"right":"left"),b=anchor(to,forward?"left":"right");
   const tangent=(forward?1:-1)*Math.max(12,Math.min(85,Math.abs(b.x-a.x)*.42));
   const d="M"+a.x+","+a.y+" C"+(a.x+tangent)+","+a.y+" "+(b.x-tangent)+","+b.y+" "+b.x+","+b.y;
   const group=el("g",{class:"wire-edge","data-key":from+"/"+to});saved.append(group);
   group.onpointerenter=e=>{if(e.pointerType==="mouse"){touchEdge=null;revealEdge(group);}};
   group.onpointerleave=e=>{if(e.pointerType==="mouse"&&!group.querySelector(":focus-visible")&&touchEdge!==group.dataset.key)group.classList.remove("revealed");};
   group.addEventListener("focusin",()=>revealEdge(group));
   group.addEventListener("focusout",e=>{if(!group.contains(e.relatedTarget)&&!group.matches(":hover")&&touchEdge!==group.dataset.key)group.classList.remove("revealed");});
   const path=el("path",{"class":"saved-line"+(chain===clips?"":" inactive"),d,"data-from":from,"data-to":to});group.append(path);
   const hit=el("path",{"class":"wire-hit",d,"data-from":from,"data-to":to,"aria-label":"连线操作 "+sourceClip(from).title+" 到 "+sourceClip(to).title,role:"button",tabindex:0});
   hit.onclick=e=>{if(e.pointerType==="touch"||!matchMedia("(hover: hover)").matches)touchEdge=group.dataset.key;revealEdge(group);};
   const sever=e=>{e.preventDefault();e.stopPropagation();disconnect(from,to);};
   hit.oncontextmenu=sever;hit.onkeydown=e=>{if(e.key==="Enter"||e.key===" "){e.preventDefault();revealEdge(group);group.querySelector(".unlink")?.focus();}else if(e.key==="Delete"||e.key==="Backspace"||e.key==="ContextMenu"){e.preventDefault();disconnect(from,to);}};group.append(hit);
   const mid=path.getPointAtLength(path.getTotalLength()/2);
   const actions=el("g",{class:"line-actions",transform:"translate("+mid.x+" "+mid.y+")"});group.append(actions);
   function edgeButton(label,symbol,x,w,type,action){
      const button=el("g",{class:"line-action "+type,role:"button",tabindex:0,"aria-label":label,"data-from":from,"data-to":to});
      button.append(el("rect",{x:x-w/2,y:-10,width:w,height:20}));const text=el("text",{x,y:0});text.textContent=symbol;button.append(text);
      button.onclick=action;button.oncontextmenu=sever;
      button.onkeydown=e=>{if(e.key==="Enter"||e.key===" "){e.preventDefault();action();}else if(e.key==="ContextMenu"){e.preventDefault();disconnect(from,to);}};actions.append(button);
   }
   edgeButton("在第 "+i+" 处插入","+ ",-15,18,"insert",()=>insertForEdge(from,to));
   edgeButton("断开连线 "+sourceClip(from).title+" 到 "+sourceClip(to).title,"断开",10,32,"unlink",()=>disconnect(from,to));
 }
 updateDraftWire();
}
function updateDraftWire(){
 const draft=$("draftWire"),center=tail&&pen?anchor(tail):null;if(!center||!pointer){draft.setAttribute("visibility","hidden");return;}
 const sign=pointer.x>=center.x?1:-1, a=anchor(tail,sign>0?"right":"left");
 draft.setAttribute("visibility","visible");draft.setAttribute("d","M"+a.x+","+a.y+" Q"+(a.x+sign*Math.max(12,Math.min(65,Math.abs(pointer.x-a.x)/2)))+","+a.y+" "+pointer.x+","+pointer.y);
}
function requestWires(){if(!wireFrame)wireFrame=requestAnimationFrame(drawWires);}
function pointOnBoard(e){const r=$("surface").getBoundingClientRect();return {x:e.clientX-r.left,y:e.clientY-r.top};}
$("surface").addEventListener("pointermove",e=>{if(!pen||!tail)return;pointer=pointOnBoard(e);updateDraftWire();});
$("surface").addEventListener("pointerleave",()=>{pointer=null;updateDraftWire();});
window.addEventListener("resize",requestWires);window.addEventListener("scroll",requestWires,true);
function bindBoardMove(card,id,initial) {
 card.onpointerdown=e=>{
   delete card.dataset.skipClick;if(pen||e.button!==0)return;
   const r=$("surface").getBoundingClientRect(),box=card.getBoundingClientRect(),start={x:e.clientX,y:e.clientY};let moved=false;const p=[...initial];
   const move=event=>{const dx=event.clientX-start.x,dy=event.clientY-start.y;if(!moved&&Math.hypot(dx,dy)<4)return;
     if(!moved){moved=true;card.setPointerCapture(event.pointerId);card.classList.add("moving");}
     p[0]=Math.max(0,Math.min(1,initial[0]+dx/Math.max(1,r.width-box.width)));p[1]=Math.max(0,Math.min(1,initial[1]+dy/Math.max(1,r.height-box.height)));
     locate(card,p);drawWires();
   };
   const finish=event=>{window.removeEventListener("pointermove",move);window.removeEventListener("pointerup",finish);window.removeEventListener("pointercancel",finish);
     card.classList.remove("moving");if(!moved)return;if(event.type==="pointercancel"){locate(card,initial);}else{layout.set(id,[...p]);card.dataset.skipClick="1";}drawWires();};
   window.addEventListener("pointermove",move);window.addEventListener("pointerup",finish);window.addEventListener("pointercancel",finish);
 };
}
function setExpanded(value){expanded=value;$("story").hidden=!value;$("expand").setAttribute("aria-expanded",String(value));$("expand").textContent=value?"收起播放条 ▾":"展开播放条 ▴";render();}
function target(at){insertAt=at;const choices=$("options");choices.replaceChildren();for(const [key,label] of [["wing","插入素材 · 飞向纸页"],["pending","插入待生成镜头"],["bridge","插入 AI 桥接"]]){const btn=document.createElement("button");btn.textContent=label;btn.onclick=()=>{$("insertDialog").close();insert(key,insertAt);};choices.append(btn);} $("insertDialog").showModal();}
function insert(key,index){change(()=>{const c=makeClip("s"+serial++,key);clips.splice(index,0,c);selected=c.id;head=before(index);});notify(key==="bridge"||key==="pending"?"已加入待生成镜头":"已插入镜头");}
function reorder(id,index){const from=clips.findIndex(c=>c.id===id);if(from<0)return;let target=Math.min(clips.length,Math.max(0,index));if(target>from)target--;if(from===target)return;
change(()=>{const [c]=clips.splice(from,1);clips.splice(target,0,c);selected=id;head=before(target);});}
function dropAt(e,at){e.preventDefault();if(!clips.length)return;const id=e.dataTransfer.getData("text/plain")||dragId;if(id?.startsWith("shelf:"))insert(id.slice(6),at);else reorder(id,at);dragId=null;}
function bindDrag(el,id){el.draggable=true;el.ondragstart=e=>{dragId=id;e.dataTransfer.effectAllowed="copyMove";e.dataTransfer.setData("text/plain",id);};el.ondragend=()=>{dragId=null;};}
function bindDrop(el,index){el.ondragover=e=>e.preventDefault();el.ondrop=e=>{const r=el.getBoundingClientRect();dropAt(e,index+(e.clientX>r.left+r.width/2?1:0));};}
function bkg(c){return waiting(c)?"":"url("+media(c).poster+")";}
function render(){
 const graph=$("graph"),film=$("film");graph.replaceChildren();film.replaceChildren();
 sourceItems().forEach((source,i)=>{
  const c=sourceClip(source.id), group=chainFor(c.id),index=group?.findIndex(item=>item.id===c.id)??-1,armed=tail===c.id;
  const card=document.createElement("button");card.className="card"+(selected===c.id?" current":"")+(armed?" armed":"")+(group&&group!==clips?" other-chain":"");card.dataset.id=c.id;card.title=c.title;card.setAttribute("aria-label","画板素材 "+c.title);
  const pic=document.createElement("div");pic.className="pic"+(waiting(c)?" wait":"");pic.style.backgroundImage=bkg(c);
  const counter=document.createElement("small");counter.className="counter"+(index<0?" idle":"");counter.textContent=armed?"线头":index<0?String.fromCharCode(65+i):"▶ "+String(index+1).padStart(2,"0");pic.append(counter);
  if(c.alt){const tag=document.createElement("small");tag.className="tag";tag.textContent="备选";pic.append(tag);}
  const cap=document.createElement("div");cap.className="caption";const title=document.createElement("strong");title.textContent=c.title;const dur=document.createElement("time");dur.textContent=sec(length(c));cap.append(title,dur);card.append(pic,cap);
  const p=layout.get(c.id)??[.27+(i%3)*.16,.18+(i%2)*.25];if(!layout.has(c.id))layout.set(c.id,p);locate(card,p);bindBoardMove(card,c.id,p);
  card.onclick=e=>{if(card.dataset.skipClick){delete card.dataset.skipClick;return;}if(pen){pointer=pointOnBoard(e);connect(c.id);}else if(index>=0)routeTo(c.id);else notify("按 P 连接两个镜头，开始一条播放线");};graph.append(card);
 });
 clips.forEach((c,i)=>{
  const strip=document.createElement("div");strip.className="strip"+(selected===c.id?" sel":"")+(waiting(c)?" wait":"");strip.dataset.id=c.id;strip.title=c.title;strip.style.width=Math.max(110,length(c)*69)+"px";strip.style.backgroundImage=bkg(c);strip.tabIndex=0;strip.setAttribute("role","button");strip.setAttribute("aria-label","定位 "+c.title);
  const name=document.createElement("span");name.textContent=c.title;strip.append(name);const indicator=document.createElement("i");indicator.className="cursor";strip.append(indicator);strip.onclick=e=>{if(e.target.classList.contains("handle")||performance.now()<blockClick)return;const r=strip.getBoundingClientRect();seek(before(i)+Math.max(0,Math.min(.999,(e.clientX-r.left)/r.width))*length(c));};strip.onkeydown=e=>{if(e.key==="Enter")jump(c.id);};bindDrag(strip,c.id);bindDrop(strip,i);
  if(!waiting(c)){for(const side of ["start","end"]){const h=document.createElement("button");h.className="handle "+side;h.title=side==="start"?"拖动入点":"拖动出点";h.setAttribute("aria-label",h.title);h.onpointerdown=e=>trim(e,c,side,strip);strip.append(h);}} film.append(strip);
 });
 const c=active();$("wireHint").textContent=pen?(tail?"线头 · "+sourceClip(tail).title+"　点击下一个镜头继续连线":"点击镜头，选择线头"):"V　挪动素材　/　P　连接镜头";cancelAnimationFrame(wireFrame);wireFrame=0;drawWires();$("story").classList.toggle("empty",!clips.length);$("monitor").classList.toggle("empty",!clips.length);$("play").disabled=$("seek").disabled=$("split").disabled=!clips.length;$("stats").textContent=(otherChains.length?chains().length+" 条播放线  /  ":"")+clips.length+" 个镜头  /  16∶9";$("boardtime").textContent=time(duration());$("selection").textContent=c?"选中 · "+c.title:"";$("generate").hidden=!c||!waiting(c);$("alt").disabled=!c||waiting(c);$("undo").disabled=!past.length;$("redo").disabled=!future.length;if(!c){$("rangeInfo").textContent="";$("now").textContent="空播放线";$("at").textContent=$("total").textContent=time(0);$("seek").value="0";$("video").pause();$("video").removeAttribute("src");$("video").load();$("video").style.opacity="0";$("still").style.display="none";$("play").textContent="▶";$("play").setAttribute("aria-label","播放");return;} $("rangeInfo").textContent=waiting(c)?"规划时长  "+sec(length(c)):"素材入点  "+time(c.start)+"   /   出点  "+time(c.end);refreshClock(true);
}
let blockClick=0;
function trim(e,c,side,strip){if(e.button!==0)return;e.stopPropagation();e.preventDefault();pause();const old=snapshot(),first=e.clientX,start=c.start,end=c.end,r=strip.getBoundingClientRect();const i=clips.indexOf(c),scale=length(c)/r.width;selected=c.id;let dirty=false;const handle=e.currentTarget;handle.setPointerCapture(e.pointerId);strip.draggable=false;
 const move=ev=>{const delta=(ev.clientX-first)*scale;dirty||=Math.abs(ev.clientX-first)>1;if(side==="start")c.start=Math.max(0,Math.min(end-.2,start+delta));else c.end=Math.max(start+.2,Math.min(22.06,end+delta));head=before(i)+(side==="end"?Math.max(0,length(c)-.02):0);$("rangeInfo").textContent="素材入点  "+time(c.start)+"   /   出点  "+time(c.end);strip.style.width=Math.max(105,r.width*length(c)/(end-start))+"px";refreshClock(true);};
 const finish=ev=>{handle.removeEventListener("pointermove",move);handle.removeEventListener("pointerup",finish);handle.removeEventListener("pointercancel",finish);if(ev.type==="pointercancel"){c.start=start;c.end=end;head=old.head;selected=old.selected;}else if(dirty)push(old);blockClick=performance.now()+250;render();};
 handle.addEventListener("pointermove",move);handle.addEventListener("pointerup",finish);handle.addEventListener("pointercancel",finish);}
function split(){const found=where(head);if(!found)return;const offset=head-found.base;if(waiting(found.c)||offset<.2||length(found.c)-offset<.2){notify("将播放头移到素材镜头内部，两侧至少各留 0.2 秒");return;}change(()=>{const c=found.c,next={...c,id:"s"+serial++,start:c.start+offset};c.end=next.start;clips.splice(found.index+1,0,next);selected=next.id;head=before(found.index+1);});}
function alternate(){const c=active();if(!c||waiting(c))return;change(()=>{const len=length(c);if(!c.alt){c.savedRange=[c.start,c.end];c.start=assets.alt.start;c.end=c.start+Math.min(len,22.06-c.start);c.alt=true;}else{[c.start,c.end]=c.savedRange;c.alt=false;}head=before(clips.indexOf(c));});}
function refreshClock(force){const found=where(head);if(!found)return;const {c,base}=found,elapsed=Math.max(0,Math.min(length(c),head-base));$("at").textContent=time(head);$("total").textContent=time(duration());$("seek").max=String(duration());$("seek").value=String(head);$("now").textContent=c.title+(c.alt?" · 备选":"");$("play").textContent=playing?"Ⅱ":"▶";$("play").setAttribute("aria-label",playing?"暂停":"播放");const pct=100*elapsed/length(c);for(const card of $("graph").querySelectorAll(".card"))card.style.setProperty("--progress",card.dataset.id===c.id?pct+"%":"0%");for(const strip of $("film").querySelectorAll(".strip")){const cursor=strip.querySelector(".cursor");cursor.hidden=strip.dataset.id!==c.id;cursor.style.left=Math.min(99,pct)+"%";}
 const v=$("video"),still=$("still"),key=c.id+":"+c.alt+":"+waiting(c);const changed=key!==monitorKey;monitorKey=key;if(waiting(c)){v.pause();v.style.opacity="0";still.style.display="block";still.className="wait";still.style.backgroundImage="";return;}
 v.style.opacity="1";still.className="";still.style.backgroundImage=bkg(c);if(!v.getAttribute("src"))v.src=clipSource;
 const source=c.start+elapsed; if(changed||force||Math.abs(v.currentTime-source)>.28){try {if(v.readyState>=1)v.currentTime=source;}catch{}}
 still.style.display=v.readyState>=2&&!v.seeking?"none":"block";
 if(playing&&v.paused)v.play().catch(()=>{});else if(!playing&&!v.paused)v.pause();}
function pause(){playing=false;cancelAnimationFrame(frame);$("video").pause();}
function togglePlay(){if(!clips.length)return;if(playing){pause();refreshClock(false);return;}if(head>=duration()-.01)seek(0);playing=true;lastTick=performance.now();refreshClock(true);function tick(now){if(!playing)return;head=Math.min(duration(),head+(now-lastTick)/1000);lastTick=now;const f=where(head);if(f.c.id!==selected){selected=f.c.id;render();}if(head>=duration()){pause();refreshClock(false);return;}refreshClock(false);frame=requestAnimationFrame(tick);}frame=requestAnimationFrame(tick);}
$("video").addEventListener("loadedmetadata",()=>refreshClock(true));$("video").addEventListener("seeked",()=>{if(where(head)&&!waiting(where(head).c))$("still").style.display="none";});$("video").addEventListener("error",()=>{notify("媒体未能加载，当前显示镜头封面");});
$("expand").onclick=()=>setExpanded(!expanded);$("play").onclick=togglePlay;$("seek").oninput=e=>seek(Number(e.target.value));$("pen").onclick=()=>selectTool(!pen);$("select").onclick=()=>selectTool(false);$("undo").onclick=()=>restore(past,future);$("redo").onclick=()=>restore(future,past);$("split").onclick=split;$("alt").onclick=alternate;
$("generate").onclick=()=>$("confirmDialog").showModal();$("confirm").onclick=()=>{const c=active();$("confirmDialog").close();if(!waiting(c))return;change(()=>{const len=length(c);c.key="wing";c.start=3.55;c.end=c.start+len;head=before(clips.indexOf(c));});notify("模拟产物已回填");};
$("draft").oninput=e=>{$("draftState").textContent=e.target.value?"草稿 · "+e.target.value.length:"草稿";};
document.addEventListener("keydown",e=>{if(e.target.matches("input,textarea")||document.querySelector("dialog[open]"))return;const key=e.key.toLowerCase();if((e.ctrlKey||e.metaKey)&&key==="z"){e.preventDefault();e.shiftKey?restore(future,past):restore(past,future);}else if(key==="p")selectTool(!pen);else if(key==="v"||key==="escape")selectTool(false);else if(key===" "){e.preventDefault();togglePlay();}else if(expanded&&(key==="arrowup"||key==="arrowdown")){e.preventDefault();alternate();}});
selectTool(false);
