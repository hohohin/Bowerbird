import assert from 'node:assert/strict';
import { loadSourceScript } from './fixtures/explorer/source-script.mjs';
import { readFile } from 'node:fs/promises';
import { chromium } from '../../html-renderer/node_modules/playwright/index.mjs';
import { startBrowserDrag, finishBrowserDrag } from './fixtures/explorer/native-drag.mjs';
import { parseExplorerImage, EXPLORER_MIME } from '../src/lib/explorer.ts';

const clip=await readFile('src-tauri/tests/fixtures/media/fragmented.mp4');
const injection=(await loadSourceScript('src-tauri/src/commands/source_browser_drag.js')).replace('__BOWERBIRD_DRAG_BRIDGE__','bowerbird-explorer://fixture');
const sourceVideo=await loadSourceScript('src-tauri/src/commands/source_browser_video.js');
const visual=await readFile('src/lib/explorerDragVisual.js','utf8');
const xhsOrigin='https://www.xiaohongshu.com';
const svg='<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="blue"/></svg>';

async function xhsPlayerPage(browser, kind, origin=xhsOrigin) {
  const page=await browser.newPage({viewport:{width:900,height:650}});
  await page.addInitScript(()=>{
    window.notices=[];
    window.open=url=>{window.notices.push(url);return null;};
    const setDragImage=DataTransfer.prototype.setDragImage;
    DataTransfer.prototype.setDragImage=function(image,x,y){
      window.dragImageSize=[image.width,image.height];
      return setDragImage.call(this,image,x,y);
    };
  });
  await page.addInitScript(sourceVideo);
  await page.addInitScript(visual);
  await page.addInitScript(injection);
  const deepMask='<div class="layer">'.repeat(5)+'<div id="mask" class="layer gradient"></div>'+'</div>'.repeat(5);
  const overlays={
    gradient:'<div id="mask" class="layer gradient"></div>',
    translucent:'<div id="mask" class="layer translucent"></div>',
    'deep-mask':deepMask,
    'cover-image':'<img id="cover" class="layer" src="/poster.png" draggable="false">',
    'foreground-image':'<img id="foreground" class="layer" src="/foreground.png" draggable="false">',
    controls:'<xg-controls class="layer translucent"><button>Play</button><xg-progress><span></span></xg-progress></xg-controls>',
    slider:'<div class="layer translucent" role="slider"></div>',
    'player-text':'<div class="layer translucent"><span id="subtitle">Selectable text over the player</span></div>',
    'svg-overlay':'<div id="svg-handle" class="layer" draggable="false" style="-webkit-user-drag:none !important"><svg width="320" height="180"><rect width="320" height="180" fill="transparent"/></svg></div>',
    'multiple-videos':'<div class="layer"></div>',
  };
  const poster=kind==='cover-image'?'':kind==='class-poster'
    ? '<div class="xgplayer-poster layer" style="background-image:url(/poster.png)"></div>'
    : '<xg-poster class="layer" style="background-image:url(/poster.png)"></xg-poster>';
  const video=kind==='empty-src' ? '<video muted src=""><source src=""></video>' : '<video muted></video>';
  await page.route(`${origin}/**`,route=>{
    const path=new URL(route.request().url()).pathname;
    if(path.endsWith('.png'))return route.fulfill({contentType:'image/svg+xml',body:svg});
    return route.fulfill({contentType:'text/html',body:`<style>
      #note{position:relative;z-index:1;display:flex;width:700px;height:220px;background:white}
      #player{position:relative;width:320px;height:180px}video,.layer{position:absolute;inset:0;width:320px;height:180px}
      .gradient{background-image:linear-gradient(transparent,rgba(0,0,0,.5))}.translucent{background:rgba(0,0,0,.35)}
      #cover{object-fit:cover}#foreground{width:150px;height:140px}
      button,xg-progress,#subtitle{position:absolute;left:85px;top:75px}xg-progress{left:200px;width:80px;height:30px}xg-progress span{display:block;height:100%}
      #backdrop{position:fixed;inset:0;background:rgba(0,0,0,.4);z-index:2}
      #drop{position:absolute;left:450px;top:300px;width:300px;height:300px}
    </style><section id="note" role="dialog" aria-modal="true"><div id="player" class="xgplayer player-container">
      <xg-video-container>${video}${kind==='multiple-videos'?'<video></video>':''}</xg-video-container>
      ${poster}${overlays[kind]||''}</div><p id="body-text">Selectable note text alongside the player</p></section>
      ${kind==='backdrop'?'<div id="backdrop"></div>':''}<div id="drop"></div>`});
  });
  await page.goto(`${origin}/explore/note-a`);
  assert.equal(new URL(page.url()).origin,origin);
  await page.evaluate(kind=>{
    if(['initial-state','empty-src','lost-source'].includes(kind)) {
      window.__INITIAL_STATE__={note:{noteDetailMap:{'note-a':{note:{noteId:'note-a',video:{media:{stream:{EF4:[{masterUrl:location.origin+'/clip.mp4'}]}}}}}}}};
    } else if(kind!=='missing-source') {
      for(const video of document.querySelectorAll('video'))video.src=URL.createObjectURL(new MediaSource());
    }
    if(kind==='throwing-hooks') {
      const fail=()=>{throw new Error('Malformed site DOM');};
      window.__bbSourceVideo={pageUrl:fail,remember:fail};
    }
    const drop=document.querySelector('#drop');
    drop.addEventListener('dragover',event=>event.preventDefault());
    drop.addEventListener('drop',event=>{
      event.preventDefault();
      const dt=event.dataTransfer;
      window.dropped={payload:dt.getData('application/x-bowerbird-explorer'),text:dt.getData('text/plain'),effectAllowed:dt.effectAllowed};
    });
  },kind);
  return page;
}

const browser=await chromium.launch({channel:'chrome',headless:true});
try {
  for(const kind of ['video','source','overlay','poster-overlay','independent-image','css-disabled','blob','blob-with-source','hls','protected']) {
    const page=await browser.newPage({viewport:{width:900,height:650}});
    await page.addInitScript(()=>{window.notices=[];window.open=url=>{window.notices.push(url);return null;};});
    await page.addInitScript(await readFile('../extension/candidate-utils.js','utf8'));
    await page.addInitScript(visual);
    await page.addInitScript(injection);
    await page.route('https://video.fixture/**',route=>{
      const path=new URL(route.request().url()).pathname;
      if(path.endsWith('.mp4'))return route.fulfill({contentType:'video/mp4',body:clip});
      if(path.endsWith('.png'))return route.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="blue"/></svg>'});
      if(path.endsWith('.m3u8'))return route.fulfill({contentType:'application/vnd.apple.mpegurl',body:'#EXTM3U'});
      return route.fulfill({contentType:'text/html',body:`<style>#card{position:relative;width:320px;height:180px}video,#mask{width:320px;height:180px}#mask{position:absolute;inset:0}#drop{position:absolute;left:450px;top:0;width:300px;height:300px}${kind==='css-disabled'?'video{-webkit-user-drag:none}':''}</style><div id="card"><video muted preload="metadata" poster="/poster.png" ${kind==='source'?'':`src="/${kind==='hls'?'stream.m3u8':'clip.mp4'}"`}>${['source','blob-with-source'].includes(kind)?'<source src="/clip.mp4" type="video/mp4">':''}</video>${kind==='overlay'?'<a id="mask" href="/watch/1"></a>':kind==='poster-overlay'?'<img id="mask" src="/poster.png">':''}</div>${kind==='independent-image'?'<div id="independent"><img src="/independent.png" style="position:absolute;left:0;top:0;width:160px;height:160px;z-index:2"></div>':''}<div id="drop"></div>`});
    });
    await page.goto('https://video.fixture/page');
    if(kind.startsWith('blob')) await page.evaluate(()=>{document.querySelector('video').src=URL.createObjectURL(new MediaSource());});
    if(!kind.startsWith('blob') && kind!=='hls') await page.waitForFunction(()=>document.querySelector('video').readyState>=1);
    if(kind==='protected') await page.evaluate(async()=>{
      const access=await navigator.requestMediaKeySystemAccess('org.w3.clearkey',[{initDataTypes:['cenc'],videoCapabilities:[{contentType:'video/mp4; codecs="avc1.42E01E"'}]}]);
      await document.querySelector('video').setMediaKeys(await access.createMediaKeys());
    });
    await page.evaluate(()=>{
      const drop=document.getElementById('drop');
      drop.addEventListener('dragover',event=>event.preventDefault());
      drop.addEventListener('drop',event=>{event.preventDefault();window.dropped={payload:event.dataTransfer.getData('application/x-bowerbird-explorer'),text:event.dataTransfer.getData('text/plain')};});
    });
    const {session,data}=await startBrowserDrag(page,100,90);
    await finishBrowserDrag(session,data,550,90);
    const result=await page.evaluate(()=>({dropped:window.dropped,notices:window.notices}));
    assert.ok(result.dropped?.payload,`${kind}: native video drag must carry the capture protocol`);
    const payload=JSON.parse(result.dropped.payload);
    if(kind==='independent-image') {
      assert.equal(payload.mediaKind,undefined,'an independent foreground image must not become the background video');
      assert.equal(payload.imageUrl,'https://video.fixture/independent.png');
      console.log(`${kind}: foreground image remains an image`);await page.close();continue;
    }
    assert.equal(payload.mediaKind,'video',`${kind}: poster never becomes the captured image`);
    assert.equal(payload.posterUrl,'https://video.fixture/poster.png');
    assert.equal(payload.blocked,kind==='protected'?'protected_video':undefined);
    assert.equal(payload.pageUrl,kind==='overlay'?'https://video.fixture/watch/1':'https://video.fixture/page');
    assert.match(payload.imageUrl,kind==='blob'?/^blob:https:\/\/video\.fixture\//:kind==='hls'?/\/stream\.m3u8$/:/\/clip\.mp4$/);
    assert.deepEqual(parseExplorerImage({getData:type=>type===EXPLORER_MIME?result.dropped.payload:''}),payload);
    assert.equal(result.dropped.text,'bowerbird-explorer:'+result.dropped.payload);
    const start=result.notices.find(url=>url.includes('/start?'));assert.ok(start);
    assert.equal(JSON.parse(new URL(start).searchParams.get('data')).mediaKind,'video');
    console.log(`${kind}: real VIDEO drag, media URL, poster-only visual, source page and notice passed`);
    await page.close();
  }

  for(const kind of ['tag-poster','class-poster','gradient','translucent','cover-image','deep-mask','svg-overlay','initial-state','empty-src','throwing-hooks','foreground-image']) {
    const page=await xhsPlayerPage(browser,kind);
    try {
      const {session,data}=await startBrowserDrag(page,100,90);
      await finishBrowserDrag(session,data,550,350);
      const result=await page.evaluate(()=>({dropped:window.dropped,dragImageSize:window.dragImageSize}));
      assert.ok(result.dropped?.payload,`${kind}: native Xiaohongshu drag carries the capture protocol`);
      const payload=JSON.parse(result.dropped.payload);
      assert.equal(result.dropped.text,'bowerbird-explorer:'+result.dropped.payload);
      assert.equal(result.dropped.effectAllowed,'copy');
      assert.deepEqual(result.dragImageSize,[1,1]);
      if(kind==='foreground-image') {
        assert.equal(payload.mediaKind,undefined);
        assert.equal(payload.imageUrl,`${xhsOrigin}/foreground.png`);
      } else {
        assert.equal(payload.mediaKind,'video');
        assert.equal(payload.pageUrl,`${xhsOrigin}/explore/note-a`);
        assert.equal(payload.posterUrl,`${xhsOrigin}/poster.png`);
        if(['initial-state','empty-src'].includes(kind))assert.equal(payload.imageUrl,`${xhsOrigin}/clip.mp4`);
        else assert.ok(payload.imageUrl.startsWith(`blob:${xhsOrigin}/`));
      }
      if(kind==='svg-overlay')assert.deepEqual(await page.locator('#svg-handle').evaluate(handle=>[
        handle.getAttribute('draggable'),handle.style.getPropertyValue('-webkit-user-drag'),handle.style.getPropertyPriority('-webkit-user-drag'),
      ]),['false','none','important']);
      console.log(`Xiaohongshu ${kind}: native drag passed`);
    } finally { await page.close(); }
  }

  for(const [kind,x,y,origin] of [
    ['controls',100,90],['controls',220,90],['slider',100,90],['player-text',100,95],['missing-source',100,90],
    ['tag-poster',360,32],['backdrop',100,90],['multiple-videos',100,90],
    ['gradient',100,90,'https://www.xiaohongshu.com.example'],['gradient',100,90,'http://fixture.xiaohongshu.com:8080'],
  ]) {
    const page=await xhsPlayerPage(browser,kind,origin);
    try {
      const gesture=await page.evaluate(({x,y})=>{
        const point={bubbles:true,composed:true,clientX:x,clientY:y};
        const target=document.elementFromPoint(x,y);
        target.dispatchEvent(new PointerEvent('pointerdown',point));
        const dt=new DataTransfer();
        target.dispatchEvent(new DragEvent('dragstart',{...point,cancelable:true,dataTransfer:dt}));
        return {draggable:target.getAttribute('draggable'),data:dt.getData('application/x-bowerbird-explorer')};
      },{x,y});
      assert.deepEqual(gesture,{draggable:null,data:''},`${origin||xhsOrigin} ${kind} must not expose a video`);
    } finally { await page.close(); }
  }

  const page=await xhsPlayerPage(browser,'lost-source');
  try {
    const result=await page.evaluate(()=>{
      const point={bubbles:true,composed:true,clientX:100,clientY:90};
      const poster=document.elementFromPoint(100,90);
      poster.dispatchEvent(new PointerEvent('pointerdown',point));
      const armed=poster.draggable;
      delete window.__INITIAL_STATE__;
      const dt=new DataTransfer();
      const event=new DragEvent('dragstart',{...point,cancelable:true,dataTransfer:dt});
      poster.dispatchEvent(event);
      return {armed,cancelled:event.defaultPrevented,restored:!poster.hasAttribute('draggable'),types:[...dt.types]};
    });
    assert.deepEqual(result,{armed:true,cancelled:true,restored:true,types:[]});
    console.log('Xiaohongshu controls, boundaries and cancellation passed');
  } finally { await page.close(); }
}finally{await browser.close();}
