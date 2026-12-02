// Source-document observations only. Native code owns capture authorization and saving.
(() => {
  if (window.__bbSourceVideo) return;
  const rules = __BOWERBIRD_SITE_RULES__;
  const fetchResource = window.fetch.bind(window);
  const objectUrls = new Map(), gestures = new Map(), manifests = new Map(), reads = new Map();
  const buffers = new WeakMap(), sourceBuffers = new WeakMap(), appended = new WeakMap();
  const metadata = new Map(), pending = new Set();
  const MAX_TEXT = 1024 * 1024, CHUNK = 64 * 1024;
  const fail = message => { throw new Error(message); };
  const http = raw => {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    try { const url = new URL(raw, location.href); return /^https?:$/.test(url.protocol) && !url.username && !url.password && url.href.length <= 8192 ? url.href : null; } catch { return null; }
  };
  const identity = raw => {
    try {
      const url = new URL(raw);
      if (/(^|\.)xiaohongshu\.com$/.test(url.hostname)) return ['xhs', url.pathname.match(/\/(?:explore|search_result|discovery\/item)\/([^/]+)/)?.[1]];
      if (/(^|\.)pinterest\.[a-z.]+$/.test(url.hostname)) return ['pin', url.pathname.match(/\/pin\/(?:[\w-]+--)?(\d+)(?:\/|$)/)?.[1]];
    } catch { /* not a supported detail page */ }
    return [];
  };
  function bounded(map, key, value, maximum = 64) {
    map.delete(key);
    map.set(key, value);
    if (map.size > maximum) map.delete(map.keys().next().value);
  }
  async function text(response) {
    if (Number(response.headers.get('content-length')) > MAX_TEXT || !response.body) return '';
    const reader = response.body.getReader(); const chunks = []; let size = 0;
    try {
      for (;;) {
        const item = await reader.read(); if (item.done) break;
        size += item.value.byteLength; if (size > MAX_TEXT) return '';
        chunks.push(item.value);
      }
      const bytes = new Uint8Array(size); let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
      return new TextDecoder().decode(bytes);
    } finally { await reader.cancel().catch(() => {}); }
  }
  function observe(url, body) {
    if (!body) return;
    if (/^\s*#EXTM3U/.test(body) || /^\s*(?:<\?xml[^>]*>\s*)?<MPD[\s>]/i.test(body)) {
      const links = [];
      if (/^\s*#EXTM3U/.test(body)) {
        for (const line of body.split(/\r?\n/)) {
          if (line.trim() && !line.startsWith('#')) links.push(line.trim());
          for (const match of line.matchAll(/\bURI="([^"]+)"/g)) links.push(match[1]);
        }
      } else {
        const xml = new DOMParser().parseFromString(body, 'application/xml');
        for (const element of xml.querySelectorAll('SegmentTemplate,SegmentURL,Initialization')) {
          let base = url;
          const parents = []; for (let node = element; node; node = node.parentElement) parents.unshift(node);
          for (const parent of parents) {
            const bases = [...parent.children].filter(child => child.localName === 'BaseURL');
            if (bases.length === 1) { try { base = new URL(bases[0].textContent.trim(), base).href; } catch {} }
          }
          for (const key of ['media', 'initialization', 'sourceURL']) {
            const value = element.getAttribute(key); if (value) { try { links.push(new URL(value, base).href); } catch {} }
          }
        }
      }
      const patterns = links.slice(0, 2000).map(link => {
        try {
          const absolute = new URL(link, url).href;
          const escaped = absolute.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          return new RegExp('^' + escaped.replace(/\\\$[^$]+\\\$/g, '[^/?]+') + '$');
        } catch { return null; }
      }).filter(Boolean);
      bounded(manifests, url, { patterns }, 24);
    } else if (/^\s*[\[{]/.test(body)) {
      try { cacheMetadata(JSON.parse(body)); } catch {}
    }
  }
  function watch(response) {
    if (pending.size >= 8) return;
    const mime = response.headers.get('content-type') || '';
    if (!/json|mpegurl|dash\+xml/i.test(mime) && !/\.(?:m3u8|mpd)(?:[?#]|$)/i.test(response.url)) return;
    const work = text(response.clone()).then(body => observe(response.url, body)).catch(() => {});
    pending.add(work); void work.finally(() => pending.delete(work));
  }
  const responseBytes = Response.prototype.arrayBuffer;
  Response.prototype.arrayBuffer = async function(...args) {
    const value = await responseBytes.apply(this, args); buffers.set(value, {url:this.url}); return value;
  };
  window.fetch = function(...args) {
    return fetchResource(...args).then(response => { try { watch(response); } catch {} return response; });
  };
  const xhrOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(...args) {
    this.addEventListener('load', () => {
      try {
        if (this.responseType === 'arraybuffer' && this.response) buffers.set(this.response, {url:this.responseURL});
        if ((!this.responseType || this.responseType === 'text') && this.responseText.length <= MAX_TEXT) observe(this.responseURL, this.responseText);
        if (this.responseType === 'json') {
          // XHR has already decoded gzip/br. Wire length is neither required
          // nor a bound on the JSON object returned to the site.
          const body = JSON.stringify(this.response);
          if (body && body.length <= MAX_TEXT) cacheMetadata(this.response);
        }
      } catch {}
    }, {once:true});
    return xhrOpen.apply(this, args);
  };
  const createUrl = URL.createObjectURL;
  URL.createObjectURL = function(object) {
    const url = createUrl.call(this, object);
    bounded(objectUrls, url, {object, documentUrl:location.href}); return url;
  };
  const revokeUrl = URL.revokeObjectURL;
  URL.revokeObjectURL = function(url) { objectUrls.delete(url); return revokeUrl.call(this, url); };
  if (window.MediaSource && window.SourceBuffer) {
    const add = MediaSource.prototype.addSourceBuffer, append = SourceBuffer.prototype.appendBuffer;
    MediaSource.prototype.addSourceBuffer = function(...args) { const buffer = add.apply(this, args); sourceBuffers.set(buffer, this); return buffer; };
    SourceBuffer.prototype.appendBuffer = function(value) {
      const result = append.call(this, value);
      const observed = buffers.get(value) || buffers.get(value?.buffer), source = sourceBuffers.get(this);
      if (observed && source) { const values = appended.get(source) || []; if (values.length < 200) values.push(observed); appended.set(source, values); }
      return result;
    };
  }
  function sources(video) {
    return [video.currentSrc, video.getAttribute('src')?.trim() && video.src,
      ...Array.from(video.querySelectorAll('source[src]'), node => node.getAttribute('src').trim() && node.src)];
  }
  function pageUrl(video, fallback) {
    const [kind] = identity(location.href);
    const card = video.closest(kind === 'pin' ? `[data-test-id="${rules.pinterest.pinWrapper}"]` : kind === 'xhs' ? `.${CSS.escape(rules.xiaohongshu.noteCardClass)}` : 'a[href]');
    if (!card) return fallback;
    const links = new Map();
    for (const link of card.querySelectorAll('a[href]')) {
      try {
        const href = link.href;
        if (typeof href !== 'string') continue;
        const url = new URL(href);
        const [site, id] = identity(url.href);
        if (url.origin === location.origin && site === kind && id && !links.has(id)) links.set(id, url.href);
      } catch { /* ignore a malformed link */ }
    }
    return links.size === 1 ? links.values().next().value : fallback;
  }
  function remember(video, source, sourcePage) {
    if (!(video instanceof HTMLVideoElement) || video.ownerDocument !== document || !video.isConnected) return;
    if (!sources(video).includes(source)) {
      const url = http(source);
      if (!url || url !== resolveImmediate(video, sourcePage)) return;
    }
    bounded(gestures, source, {video, pageUrl:sourcePage, documentUrl:location.href}, 8);
  }
  function current(source, pageUrl) {
    const gesture = gestures.get(source);
    if (!gesture || gesture.documentUrl !== location.href || gesture.pageUrl !== pageUrl || !gesture.video.isConnected || !sources(gesture.video).includes(source)) fail('来源页面或视频已切换，请重新拖入。');
    if (gesture.video.mediaKeys) fail('此视频受播放保护，无法采集。');
    return gesture;
  }
  function unref(value) {
    for (let depth = 0; depth < 4 && value?.__v_isRef === true; depth++) value = value.value;
    return value;
  }
  function field(root, path) {
    return path.split('.').reduce((value, key) => unref(value)?.[key], root);
  }
  function acceptIdentified(kind, id, record, accept) {
    if (id) accept(kind, String(id), record);
  }
  function acceptNote(node, keyId, accept) {
    const note = unref(node.note || node.note_card || node.noteCard || node);
    if (!note?.video) return;
    const id = note.noteId || note.note_id || node.id || keyId;
    acceptIdentified('xhs', id, note, accept);
  }
  function acceptPin(node, keyId, accept) {
    if (!node.videos && !node.story_pin_data && !node.storyPinData) return;
    // GraphQL id is an opaque Relay ID; entityId is the numeric Pin permalink.
    const id = node.entityId || node.id || keyId;
    acceptIdentified('pin', id, node, accept);
  }
  function visitRecords(value, accept) {
    const seen = new WeakSet(); let remaining = 3000;
    function visit(node, depth, keyId) {
      node = unref(node);
      if (!node || typeof node !== 'object' || seen.has(node) || depth > 12 || remaining-- <= 0) return;
      seen.add(node);
      acceptNote(node, keyId, accept);
      acceptPin(node, keyId, accept);
      for (const [key, child] of Object.entries(node).slice(0, 300)) visit(child, depth + 1, key);
    }
    visit(value, 0);
  }
  function records(value, kind, id) {
    const result = new Set();
    visitRecords(value, (site, key, record) => { if (site === kind && key === id) result.add(record); });
    return [...result];
  }
  function stateRecords(value, kind, id) {
    const state = unref(value);
    if (!state) return [];
    // Live app state includes reactive dependency graphs and the entire feed.
    // Read the known ID index before the bounded generic response traversal.
    const paths = kind === 'xhs' ? [rules.xiaohongshu.videoIndex] : rules.pinterest.videoIndexes;
    const maps = paths.map(path => field(state, path));
    const indexed = maps.flatMap(map => records({[id]:unref(map)?.[id]},kind,id));
    return indexed.length ? indexed : records(state,kind,id);
  }
  function cacheMetadata(value) {
    // SPA routes can change before a response finishes. Index by explicit note /
    // Pin identity, not the URL at request time; analytics cannot evict videos.
    visitRecords(value, (kind, id, record) => bounded(metadata, kind + ':' + id, record, 128));
  }
  function noteVideoUrls(video) {
    const note = rules.xiaohongshu;
    const stream = field(video, note.streamPath) || {};
    // The API also uses opaque codec keys (EF4/EF5). The URLs belong to the
    // already identified note; group names are not a media format contract.
    const variants = Object.values(stream).flatMap(group => Array.isArray(group) ? group : []);
    const urls = variants.flatMap(item => note.variantUrlKeys.map(key => item?.[key]));
    return [...urls, ...note.videoUrlKeys.map(key => video[key])].map(http).filter(Boolean).slice(0, 1);
  }
  function pinVariants(group) {
    if (!group) return [];
    // REST has video_list; GraphQL splits the same variants into videoList* fields.
    const lists = group.video_list ? [group.video_list] : Object.entries(group).filter(([key]) => /^videoList(?:[A-Z0-9]|$)/.test(key)).map(([,list]) => list);
    return lists.flatMap(list => Object.values(list || {})).filter(item => item && http(item.url));
  }
  function pinGroups(record) {
    const groups = [record.videos];
    const story = record.story_pin_data || record.storyPinData;
    for (const page of story?.pages || []) for (const block of page.blocks || []) groups.push(block.video || block.videoDataV2);
    return groups.map(pinVariants).filter(group => group.length);
  }
  function pinVideoUrls(record, video) {
    const groups = pinGroups(record);
    const matching = groups.filter(group => group.some(item => item.thumbnail === video.poster || sources(video).includes(item.url)));
    const chosen = matching.length === 1 ? matching : groups;
    if (chosen.length > 1) fail('此笔记包含多个视频，暂时无法确认本次拖动的视频。');
    const variants = chosen[0] || [];
    variants.sort(preferPinVariant);
    return variants.slice(0,1).map(item => http(item.url));
  }
  function preferPinVariant(a, b) {
    return Number(isMp4(b.url)) - Number(isMp4(a.url)) || (b.width || 0)*(b.height || 0) - (a.width || 0)*(a.height || 0);
  }
  function isMp4(url) { return /\.mp4(?:[?#]|$)/i.test(url); }
  function preferredPinUrls(urls) {
    const files = urls.filter(isMp4);
    return [...new Set(files.length ? files : urls)];
  }
  function pinInitialUrls(id, video) {
    // Pinterest keeps first-load GraphQL responses outside the legacy Redux
    // bootstrap. Read only the known Pin result, not the surrounding account data.
    const requests = Object.values(window.__PWS_RELAY_SSR_REQUESTS__ || {}).slice(0, 128);
    return requests.flatMap(request => records(field(request, rules.pinterest.relayVideoPath), 'pin', id)).flatMap(record => videoUrls(record, 'pin', video));
  }
  function videoUrls(record, kind, video) {
    if (record.is_drm || record.drm || record.video?.is_drm || record.video?.drm_type) fail('此视频受播放保护，无法采集。');
    return kind === 'xhs' ? noteVideoUrls(record.video) : pinVideoUrls(record, video);
  }
  function siteVideoUrl(video, kind, id) {
    const latest = metadata.get(kind + ':' + id);
    const recent = latest ? videoUrls(latest,kind,video) : [];
    let urls = kind === 'pin' ? preferredPinUrls([...recent, ...pinInitialUrls(id,video)]) : recent;
    if (!urls.length) {
      const states = [window.__INITIAL_STATE__, window.__PWS_DATA__, window.__PWS_INITIAL_PROPS__];
      for (const node of document.querySelectorAll('script#__PWS_DATA__,script#__PWS_INITIAL_PROPS__,script#__NEXT_DATA__')) {
        if (node.textContent.length <= MAX_TEXT) { try { states.push(JSON.parse(node.textContent)); } catch {} }
      }
      const matches = states.flatMap(state => stateRecords(state,kind,id));
      urls = [...new Set(matches.flatMap(record => videoUrls(record,kind,video)))];
    }
    if (urls.length > 1) fail('网页提供了多个视频来源，暂时无法确认本次拖动的视频。');
    return urls[0] || null;
  }
  function resolveImmediate(video, sourcePage) {
    try {
      if (!(video instanceof HTMLVideoElement) || video.ownerDocument !== document || !video.isConnected || video.mediaKeys) return null;
      const url = new URL(sourcePage);
      const [kind, id] = identity(url.href);
      const [currentKind, currentId] = identity(pageUrl(video, location.href));
      if (url.origin !== location.origin || !id || kind !== currentKind || id !== currentId) return null;
      return siteVideoUrl(video, kind, id);
    } catch { return null; }
  }
  async function resolve(source, pageUrl) {
    if (http(source)) return source;
    const gesture = current(source, pageUrl);
    if (!source.startsWith('blob:')) fail('当前视频来源暂不支持采集。');
    const object = objectUrls.get(source)?.object;
    if (object instanceof Blob) return source;
    await Promise.race([Promise.allSettled([...pending]), new Promise(resolve => setTimeout(resolve, 1000))]);
    current(source, pageUrl);
    const [kind,id] = identity(pageUrl);
    if (id) {
      const url = siteVideoUrl(gesture.video, kind, id);
      if (url) return url;
    }
    const segments = appended.get(object) || [];
    const matches = [...manifests].filter(([,entry]) => segments.some(segment => entry.patterns.some(pattern => pattern.test(segment.url))));
    if (matches.length === 1) return matches[0][0];
    if (matches.length > 1) fail('检测到多个分段清单，暂时无法确认本次拖动的视频。');
    if (object && !(object instanceof Blob)) fail(id ? 'site-video-rules-miss' : '尚未找到当前视频的分段清单，请播放视频后重新拖入。');
    return source; // A pre-existing ordinary Blob can still be read in its creating document.
  }
  async function close(id) {
    const state = reads.get(id); if (!state) return;
    reads.delete(id); clearTimeout(state.timer); state.abort.abort(); await state.reader?.cancel().catch(() => {});
  }
  async function manifestBase(url, requestId, includeCredentials = true) {
    if (!http(url) || reads.size >= 4) return {type:'unknown'};
    const abort = new AbortController();
    reads.set(requestId, {abort, reader:null, timer:setTimeout(() => { void close(requestId); },15000)});
    try {
      // no-cors + manual is forbidden by Fetch. A CORS/CSP failure cannot
      // establish the manifest base, so native code must reject that result.
      const response = await fetchResource(url, {mode:'cors',redirect:'manual',credentials:includeCredentials ? 'include' : 'omit',signal:abort.signal});
      return {type:response.type,ok:response.ok};
    } catch { return {type:'unknown'}; }
    finally { await close(requestId); }
  }
  async function open(url, maximum, requestId = crypto.randomUUID(), includeCredentials = true) {
    if (reads.size >= 4 || !Number.isSafeInteger(maximum) || maximum <= 0 || maximum > 200*1024*1024) fail('resource-limit-invalid');
    if (!url.startsWith('blob:') && !http(url)) fail('resource-url-invalid');
    const state = {reader:null, abort:new AbortController(), maximum, received:0, rest:null, total:null, timedOut:false, timer:null};
    state.timer = setTimeout(() => { state.timedOut = true; void close(requestId); }, 120000);
    reads.set(requestId,state);
    try {
      const response = await fetchResource(url, {credentials:includeCredentials ? 'include' : 'omit', signal:state.abort.signal}).catch(error => {
        if (error?.name === 'TypeError') fail('resource-network-unavailable');
        throw error;
      });
      if (response.status === 401 || response.status === 403) fail('resource-access-denied');
      if (!response.ok || response.status === 206) fail('resource-response-incomplete');
      const rawLength = response.headers.get('content-length');
      const encoding = response.headers.get('content-encoding');
      const total = rawLength === null || encoding && encoding.toLowerCase() !== 'identity' ? null : Number(rawLength);
      if (total !== null && (!Number.isSafeInteger(total) || total < 0 || total > maximum)) fail('resource-too-large');
      if (!response.body) fail('resource-empty');
      if (!reads.has(requestId)) fail('resource-read-ended');
      state.reader = response.body.getReader(); state.total = total;
      return {id:requestId, url:response.url || url, contentType:response.headers.get('content-type') || '', totalBytes:total};
    } catch (error) {
      await close(requestId);
      if (state.timedOut) fail('resource-timeout');
      throw error;
    }
  }
  async function read(id) {
    const state = reads.get(id); if (!state) fail('resource-read-ended');
    try {
      const item = state.rest ? {value:state.rest,done:false} : await state.reader.read();
      if (state.timedOut) fail('resource-timeout');
      if (item.done) {
        if (state.total !== null && state.received !== state.total) fail('resource-read-incomplete');
        await close(id); return {data:'',eof:true};
      }
      const bytes = item.value.subarray(0,CHUNK); state.rest = item.value.length > CHUNK ? item.value.subarray(CHUNK) : null;
      state.received += bytes.length;
      if (state.received > state.maximum) fail('resource-too-large');
      return {data:btoa(String.fromCharCode(...bytes)),eof:false};
    } catch (error) {
      await close(id);
      if (state.timedOut) fail('resource-timeout');
      throw error;
    }
  }
  window.__bbSourceVideo = Object.freeze({pageUrl, remember, resolve, resolveImmediate, open, read, close, manifestBase});
  window.addEventListener('pagehide', () => { for (const id of reads.keys()) void close(id); });
})();
