// No Tauri IPC or library access is exposed to the remote page. The local drop
// target is the only place that can request a capture. Trusted drag events can
// send a private, non-navigating preview notice; they cannot write library data.
(() => {
  if (window.__bowerbirdExplorerInstalled) return;
  window.__bowerbirdExplorerInstalled = true;
  const rules = __BOWERBIRD_SITE_RULES__;
  const pin = rules.pinterest;
  const testId = value => `[data-test-id="${value}"]`;
  const pinWrapper = testId(pin.pinWrapper);
  const pinOverlay = testId(pin.hoverOverlay);
  const pinDecorations = pin.hoverDecorations.map(testId).join(", ");
  const xhs = location.protocol === "https:" && /(^|\.)xiaohongshu\.com$/.test(location.hostname) ? rules.xiaohongshu : null;
  const tagOrClass = values => values.map(value => CSS.escape(value)).map(value => `${value}, .${value}`).join(", ");
  const playerContainers = xhs && tagOrClass(xhs.playerContainers);
  const playerControls = xhs && tagOrClass(xhs.playerControls);
  const playerPosters = xhs && tagOrClass(xhs.playerPosters);
  const interactive = 'button,input,textarea,select,[contenteditable]:not([contenteditable=false]),[role="button"],[role="slider"]';
  const mediaBlockers = `${interactive},dialog,[role="dialog"],[aria-modal="true"]`;
  const isHttp = url => typeof url === "string" && /^https?:\/\//i.test(url);
  let pressed = null;
  let pointerStarted = false;
  const bridge = "__BOWERBIRD_DRAG_BRIDGE__";
  const openNotice = window.open.bind(window);
  const notifyDrag = (kind, data) => {
    if (!bridge.startsWith("bowerbird-explorer://")) return;
    // Native on_new_window handles and denies this request. The source document
    // never enters a pending navigation (including in WebView2's drag loop).
    try { openNotice(bridge + "/" + kind + "?data=" + encodeURIComponent(JSON.stringify(data)), "_blank"); } catch { /* capture still works */ }
  };
  let dragId = null;
  let visual = null;
  window.addEventListener("dragover", event => visual?.move(event.clientX, event.clientY), true);
  window.addEventListener("dragleave", event => { if (!event.relatedTarget) visual?.hide(); }, true);
  window.addEventListener("pagehide", () => visual?.clear());
  function clearPressed() {
    if (pressed) {
      const { handle, draggable, userDrag, priority } = pressed;
      if (draggable === null) handle.removeAttribute("draggable"); else handle.setAttribute("draggable", draggable);
      if (userDrag) handle.style.setProperty("-webkit-user-drag", userDrag, priority); else handle.style.removeProperty("-webkit-user-drag");
    }
    pressed = null;
    pointerStarted = false;
  }
  function visibleMedia(element) {
    if (!(element instanceof HTMLImageElement || element instanceof HTMLVideoElement)) return false;
    const style = window.getComputedStyle(element);
    if (style.visibility === "hidden" || parseFloat(style.opacity) <= 0) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }
  function isPosterFor(image, video) {
    if (!(image instanceof HTMLImageElement) || (image.currentSrc || image.src) !== video.poster) return false;
    for (let card = image.parentElement, depth = 0; card && card !== document.body && depth < 4; card = card.parentElement, depth++) {
      if (card.contains(video)) return true;
    }
    return false;
  }
  function containsPoint(rect, point) {
    return point.clientX >= rect.left && point.clientX < rect.right && point.clientY >= rect.top && point.clientY < rect.bottom;
  }
  function textAtPoint(element, point) {
    if (element.matches("img,video")) return false;
    return [...element.childNodes].some(node => {
      if (node.nodeType !== Node.TEXT_NODE || !node.textContent.trim()) return false;
      const range = document.createRange();
      range.selectNodeContents(node);
      return [...range.getClientRects()].some(rect => containsPoint(rect, point));
    });
  }
  function pinterestHoverCard(target) {
    if (location.origin !== "https://www.pinterest.com" && location.origin !== "https://pinterest.com") return null;
    return target.closest(pinOverlay)?.closest(pinWrapper) || null;
  }
  function pinHoverDecoration(element, pinCard) {
    // These are Pinterest's image washes, not a general translucent-panel bypass.
    return !!pinCard && element.closest(pinWrapper) === pinCard && element.matches(pinDecorations);
  }
  function transparentColor(color) {
    return color === "transparent" || ((color.startsWith("rgba(") || color.includes("/")) && /[,/]\s*0(?:\.0*)?%?\)$/.test(color));
  }
  function playerFor(element) {
    if (!xhs) return null;
    let match = null;
    for (let container = element, depth = 0; container && depth < 8; container = container.parentElement, depth++) {
      if (!container.matches(playerContainers)) continue;
      const videos = [...container.querySelectorAll("video")].filter(video => {
        if (!visibleMedia(video)) return false;
        for (let node = video.parentElement; node; node = node.parentElement) {
          if (Number(getComputedStyle(node).opacity) === 0) return false;
        }
        return true;
      });
      if (videos.length > 1) break;
      if (videos.length === 1) match = { container, video: videos[0] };
    }
    return match;
  }
  function coversVideo(cover, video) {
    const box = cover.getBoundingClientRect(), frame = video.getBoundingClientRect();
    // A bare poster image fills the video frame. Smaller foreground images keep their own capture target.
    return ["left", "right", "top", "bottom"].every(edge => Math.abs(box[edge] - frame[edge]) <= 1);
  }
  function blocksMedia(element, point) {
    return textAtPoint(element, point) || element.matches(mediaBlockers) || (xhs && element.closest(playerControls));
  }
  function passThrough(element, point, pinCard, player) {
    if (blocksMedia(element, point) || (player && !player.container.contains(element))) return false;
    const style = getComputedStyle(element);
    if (style.position === "fixed") return false;
    if (player) {
      if (element instanceof HTMLImageElement) return coversVideo(element, player.video);
      if (element.matches(playerPosters)
        || (/^(?:repeating-)?(?:linear|radial|conic)-gradient\(/.test(style.backgroundImage) && !style.backgroundImage.includes("url("))
        || (style.backgroundImage === "none" && (Number(style.opacity) < 1 || /^rgba\(/.test(style.backgroundColor)))) return true;
    }
    return Number(style.opacity) === 0 || (style.backgroundImage === "none" && transparentColor(style.backgroundColor))
      || pinHoverDecoration(element, pinCard);
  }
  function layersExposeMedia(media, stack, point, pinCard, player) {
    // Keep foreground layers: opaque panels and text cannot expose the feed behind them.
    for (const layer of stack) {
      if (layer === media) break;
      if (!layer.contains(media) && !passThrough(layer, point, pinCard, player)) return false;
    }
    return true;
  }
  function reachableMedia(target, media, stack, point, pinCard, player) {
    if (pinCard && media.closest(pinWrapper) !== pinCard) return false;
    if (!layersExposeMedia(media, stack, point, pinCard, player)) return false;
    // Only empty overlays in the same local card may stand in for its media.
    for (let card = target, depth = 0; card && card !== document.body && depth < (player ? 8 : 4); card = card.parentElement, depth++) {
      if (card.contains(media)) return !player || !blocksMedia(card, point);
      if (!passThrough(card, point, pinCard, player)) return false;
    }
    return false;
  }
  function fallbackStack(media, point, stack) {
    if (stack.includes(media) || getComputedStyle(media).pointerEvents !== "none") return stack;
    // Ask the browser for paint order even when a site disables image hit testing.
    // Restore synchronously, before any pointer event can target the image.
    const style = media.getAttribute("style");
    try {
      media.style.setProperty("pointer-events", "auto", "important");
      return document.elementsFromPoint(point.clientX, point.clientY);
    } finally {
      if (style === null) media.removeAttribute("style"); else media.setAttribute("style", style);
    }
  }
  function mediaAtPointer(event) {
    const target = event.target;
    if (!(target instanceof Element) || textAtPoint(target, event) || target.closest(interactive) || (xhs && target.closest(playerControls))) return null;
    const direct = event.composedPath().find(node => node instanceof HTMLVideoElement && visibleMedia(node));
    if (direct) return direct;
    const pinCard = pinterestHoverCard(target);
    // Note pages with stacked carousels (e.g. Xiaohongshu) keep every slide
    // under the pointer; pick the topmost visible image instead of giving up.
    const stack = document.elementsFromPoint(event.clientX, event.clientY);
    const player = playerFor(target);
    if (player && containsPoint(player.video.getBoundingClientRect(), event)) {
      const videoStack = fallbackStack(player.video, event, stack);
      if (videoStack.includes(player.video) && reachableMedia(target, player.video, videoStack, event, null, player)) return player.video;
    }
    const inPlayer = xhs && target.closest(playerContainers);
    const eligible = element => visibleMedia(element) && (!inPlayer || element instanceof HTMLImageElement);
    const media = stack.filter(eligible);
    const top = media[0];
    if (top && reachableMedia(target, top, stack, event, pinCard)) {
      return media.find(element => element.tagName === "VIDEO" && isPosterFor(top, element)) || top;
    }
    // Cards often put a link or transparent div above the image. Resolve only
    // an image under the pointer in that card, never the first image on the page.
    for (let card = target, depth = 0; card && card !== document.body && depth < 4; card = card.parentElement, depth++) {
      const images = [...card.querySelectorAll("video,img")].filter(image => {
        const rect = image.getBoundingClientRect();
        return eligible(image) && containsPoint(rect, event) && reachableMedia(target, image, fallbackStack(image, event, stack), event, pinCard);
      });
      const videos = images.filter(image => image.tagName === "VIDEO" && visibleMedia(image));
      if (videos.length === 1) return videos[0];
      if (videos.length > 1) return null;
      if (images.length === 1) return images[0];
      if (images.length > 1) return images.filter(visibleMedia).pop() || null;
      if (!passThrough(card, event, pinCard)) break;
    }
    return null;
  }
  function videoPoster(video, point) {
    if (isHttp(video.poster)) return video.poster;
    const player = playerFor(video);
    if (player?.video !== video) return undefined;
    for (const poster of player.container.querySelectorAll(playerPosters)) {
      const match = getComputedStyle(poster).backgroundImage.match(/^url\((?:"([^"]*)"|'([^']*)'|([^)]*))\)$/);
      const url = match?.[1] || match?.[2] || match?.[3];
      if (isHttp(url)) return url;
    }
    const stack = fallbackStack(video, point, document.elementsFromPoint(point.clientX, point.clientY));
    for (const cover of player.container.querySelectorAll("img")) {
      const url = cover.currentSrc || cover.src;
      if (!isHttp(url) || !visibleMedia(cover) || !coversVideo(cover, video) || cover.closest(playerControls)) continue;
      const layers = fallbackStack(cover, point, stack);
      const index = layers.indexOf(cover);
      if (index >= 0 && index < layers.indexOf(video)) return url;
    }
  }
  function dragSource(image, target) {
    if (!image.isConnected) return null;
    const video = image instanceof HTMLVideoElement;
    let pageUrl = location.href;
    const link = target.closest?.("a[href]") || image.closest("a[href]");
    try {
      if (typeof link?.href === "string") {
        const url = new URL(link.href);
        if (url.origin === location.origin) pageUrl = url.href;
      }
    } catch { /* use current page */ }
    if (video) {
      try { pageUrl = window.__bbSourceVideo?.pageUrl?.(image, pageUrl) || pageUrl; } catch { /* use current page or link */ }
      // Reflected URL properties can turn an empty src attribute into the document URL.
      const sources = [image.currentSrc, image.getAttribute("src")?.trim() && image.src,
        ...Array.from(image.querySelectorAll("source[src]"), source => source.getAttribute("src").trim() && source.src)];
      let imageUrl = sources.find(isHttp) || sources.find(url => /^blob:/i.test(url));
      if (!imageUrl) {
        try { imageUrl = window.__bbSourceVideo?.resolveImmediate?.(image, pageUrl); } catch { /* no immediate source */ }
        if (!isHttp(imageUrl)) return null;
      }
      return { imageUrl, pageUrl };
    }
    const candidates = window.BowerbirdCandidates;
    // Match the extension's explicit high-resolution / lazy-source preference.
    const srcset = image.getAttribute("srcset") || image.getAttribute("data-srcset") || image.getAttribute("data-lazy-srcset");
    const selected = candidates?.parseSrcset(srcset, document.baseURI);
    const lazy = image.getAttribute("data-src") || image.getAttribute("data-original") || image.getAttribute("data-lazy-src");
    const imageUrl = selected?.url || candidates?.normalizeCandidateUrl(lazy, document.baseURI)?.url || image.currentSrc || image.src;
    return isHttp(imageUrl) ? { imageUrl, pageUrl } : null;
  }
  window.addEventListener("pointerdown", event => {
    clearPressed();
    pointerStarted = true;
    if (event.button !== 0) return;
    const image = mediaAtPointer(event);
    if (!image || !dragSource(image, event.target)) return;
    const target = event.target;
    let handle = target;
    while (handle && !(handle instanceof HTMLElement)) handle = handle.parentElement;
    if (!handle || handle === document.body || handle === document.documentElement || handle.closest(interactive)
      || (xhs && handle.closest(playerControls))) return;
    pressed = { image, target, handle, draggable: handle.getAttribute("draggable"),
      userDrag: handle.style.getPropertyValue("-webkit-user-drag"), priority: handle.style.getPropertyPriority("-webkit-user-drag") };
    // draggable alone cannot override a site's -webkit-user-drag:none.
    handle.draggable = true;
    handle.style.setProperty("-webkit-user-drag", "element", "important");
  }, true);
  window.addEventListener("pointerup", clearPressed, true);
  window.addEventListener("dragend", clearPressed, true);
  window.addEventListener("dragend", event => {
    visual?.clear();
    if (event.isTrusted && dragId) notifyDrag("end", { id: dragId });
    dragId = null;
  }, true);
  // Install on window before site scripts: a site's window capture handler runs
  // before any document handler and can otherwise cancel the drag first.
  window.addEventListener("dragstart", (event) => {
    const target = event.target;
    const image = pointerStarted
      ? pressed && (pressed.handle === target || target.contains?.(pressed.handle)
        || (target instanceof Node && pressed.handle.contains(target)) || event.composedPath?.().includes(pressed.handle)) && pressed.image
      : mediaAtPointer(event);
    const source = image && dragSource(image, pressed?.target || target);
    if (!source || !event.dataTransfer) {
      if (pressed) { event.preventDefault(); clearPressed(); }
      return;
    }
    const video = image instanceof HTMLVideoElement;
    const posterUrl = video ? videoPoster(image, event) : undefined;
    if (video) {
      try { window.__bbSourceVideo?.remember?.(image, source.imageUrl, source.pageUrl); } catch { /* capture still works */ }
    }
    dragId = event.isTrusted && bridge.startsWith("bowerbird-explorer://")
      ? [...crypto.getRandomValues(new Uint8Array(16))].map(n => n.toString(16).padStart(2, "0")).join("") : null;
    const media = { ...source, ...(video ? { mediaKind: "video", ...(posterUrl ? { posterUrl } : {}) } : {}) };
    const payload = JSON.stringify({ version: 1, ...media, ...(dragId ? { dragId } : {}), ...(video && image.mediaKeys ? { blocked: "protected_video" } : {}) });
    try {
      event.dataTransfer.setData("application/x-bowerbird-explorer", payload);
      // Native WebView drag bridges may retain only standard text formats.
      event.dataTransfer.setData("text/plain", "bowerbird-explorer:" + payload);
      event.dataTransfer.effectAllowed = "copy";
    } catch {
      if (pressed) { event.preventDefault(); clearPressed(); }
      return;
    }
    if (event.isTrusted && window.createBowerbirdDragVisual) {
      visual ??= window.createBowerbirdDragVisual();
      visual.pick({ id: dragId, imageUrl: video ? posterUrl : image.currentSrc || image.src, mediaKind: video ? "video" : "image" }, event.clientX, event.clientY, image.getBoundingClientRect());
      // A live DOM card can animate and carry tags; the OS drag bitmap cannot.
      const transparent = document.createElement("canvas");
      transparent.width = transparent.height = 1;
      event.dataTransfer.setDragImage(transparent, 0, 0);
    }
    // Keep site drag handlers from replacing the capture payload or cancelling it.
    event.stopImmediatePropagation();
    if (dragId) notifyDrag("start", { id: dragId, ...media });
  }, true);
})();
