import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { createServer } from 'vite';
import { chromium } from '../../html-renderer/node_modules/playwright/index.mjs';

const directory = '.tmp/video-fine-strip';
await mkdir(directory, { recursive: true });
execFileSync(process.env.BOWERBIRD_FFMPEG_BINARY || resolve('../../.tmp/video-integration/tools/local/ffmpeg.exe'),
  ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=red:s=160x90:r=10:d=20',
    '-f', 'lavfi', '-i', 'color=lime:s=160x90:r=10:d=20', '-f', 'lavfi', '-i', 'color=blue:s=160x90:r=10:d=20',
    '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0', '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart', `${directory}/long.mp4`]);
const server = await createServer({ configFile: false, root: process.cwd(), cacheDir: `${directory}/vite`,
  esbuild: { jsx: 'automatic' }, optimizeDeps: { entries: [], include: ['react', 'react-dom/client', 'react/jsx-runtime'] },
  server: { host: '127.0.0.1', port: 1765, strictPort: true, hmr: false, watch: null } });
await server.listen();
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
const errors = [];
page.on('pageerror', error => errors.push(error.message));
const video = page.locator('.video-player-screen video');
const progress = page.getByRole('slider', { name: '视频时间轴', exact: true });
const track = page.locator('.trim-film-track');
const trim = page.getByRole('button', { name: '裁剪视频', exact: true });
const requestCount = count => page.waitForFunction(count => window.decode.requests.length === count, count);
const release = dropEvent => page.evaluate(dropEvent => window.decode.release(dropEvent), !!dropEvent);
const closeTo = (value, target) => assert.ok(Math.abs(value - target) < 0.001, `expected ${target}, got ${value}`);
const pointsAt = async locator => {
  const { x, y, width, height } = await locator.boundingBox();
  return { x: time => x + width * time / 60, y: y + height / 2, width };
};
async function burst(locator, times) {
  await locator.evaluate((element, times) => {
    const { left, width, top, height } = element.getBoundingClientRect();
    for (const time of times) element.dispatchEvent(new PointerEvent('pointermove', {
      bubbles: true, pointerId: window.pointerId, pointerType: 'mouse', buttons: 1,
      clientX: left + width * time / 60, clientY: top + height / 2,
    }));
  }, times);
}
const currentUI = () => page.locator('.video-player-time').textContent().then(text => {
  const [minutes, seconds] = text.split(' / ')[0].split(':').map(Number);
  return minutes * 60 + seconds;
});
const waitForUI = time => page.waitForFunction(time => {
  const [minutes, seconds] = document.querySelector('.video-player-time').textContent.split(' / ')[0].split(':').map(Number);
  return Math.abs(minutes * 60 + seconds - time) < 0.001;
}, time);
const color = (pixel, channel) => assert.ok(pixel.every((value, i) => i === channel ? value > 220 : value < 30), pixel);

async function dragAcrossScenes(locator, { dropFirstEvent = false, afterDown } = {}) {
  await page.evaluate(() => window.decode.reset());
  const points = await pointsAt(locator);
  await page.mouse.move(points.x(5.2), points.y);
  await page.mouse.down();
  assert.ok(await locator.evaluate(el => el.hasPointerCapture(window.pointerId)));
  await afterDown?.();
  await burst(locator, [8.2, 22.3, 31.4]);
  assert.equal(await page.evaluate(() => window.decode.requests.length), 1, 'pointer moves leave the first seek in flight');
  await waitForUI(31.4);

  color(await release(dropFirstEvent), 0);
  await requestCount(2);
  const requests = () => page.evaluate(() => window.decode.requests);
  assert.equal((await requests())[1].kind, 'fast');
  closeTo((await requests())[1].time, 31.4);
  await burst(locator, [39.1, 47.4, 51.3]);
  await waitForUI(51.3);
  color(await release(), 1);
  await requestCount(3);
  closeTo(await currentUI(), 51.3);
  closeTo((await requests())[2].time, 51.3);

  await page.mouse.move(points.x(53.73), points.y);
  await page.mouse.up();
  assert.equal((await requests()).length, 3, 'pointerup queues the exact target behind the busy decoder');
  const target = await currentUI();
  color(await release(), 2);
  await requestCount(4);
  assert.equal((await requests())[3].kind, 'exact');
  closeTo((await requests())[3].time, target);
  color(await release(), 2);
  closeTo(await video.evaluate(v => v.currentTime), target);
  assert.equal(await page.evaluate(() => window.decode.interruptions), 0);
}

try {
  await page.route('**/fine-strip-test', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }));
  await page.goto('http://127.0.0.1:1765/fine-strip-test');
  await page.evaluate(async () => {
    window.__TAURI_INTERNALS__ = { convertFileSrc: path => path, invoke: async () => null };
    const load = HTMLMediaElement.prototype.load;
    window.decoders = [];
    HTMLMediaElement.prototype.load = function () {
      if (this instanceof HTMLVideoElement && !this.isConnected && this.hasAttribute('src')) window.decoders.push(this);
      load.call(this);
    };
    const time = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
    Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', { ...time, set(value) {
      if (!this.isConnected && window.holdStrip) { window.heldSampler = this; return; }
      time.set.call(this, value);
    } });
    window.addEventListener('pointerdown', event => { window.pointerId = event.pointerId; }, true);
    const [{ default: React }, { default: { createRoot } }, { VideoPlayer }] = await Promise.all([
      import('/.tmp/video-fine-strip/vite/deps/react.js'), import('/.tmp/video-fine-strip/vite/deps/react-dom_client.js'), import('/src/components/VideoPlayer.tsx')]);
    const root = createRoot(document.getElementById('root'));
    Object.assign(document.getElementById('root').style, { width: '900px', height: '800px' });
    window.closePlayer = () => root.unmount();
    root.render(React.createElement(React.StrictMode, null,
      React.createElement(VideoPlayer, { path: '/.tmp/video-fine-strip/long.mp4', fitContainer: true })));
  });
  await page.waitForFunction(() => document.querySelector('[aria-label="视频时间轴"]')?.getAttribute('aria-disabled') === 'false');
  await video.evaluate(element => {
    const time = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
    const nativeSeeking = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'seeking').get;
    let active = null;
    const decode = window.decode = {
      requests: [],
      interruptions: 0,
      reset() { this.requests.length = this.interruptions = 0; },
      release(dropEvent) {
        return new Promise(resolve => {
          const { kind, time: target } = active;
          element.addEventListener('seeked', event => {
            // Delay the native completion until the test releases it, then report real decoded pixels.
            event.stopImmediatePropagation();
            active = null;
            const canvas = document.createElement('canvas');
            canvas.width = canvas.height = 1;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(element, 0, 0, 1, 1);
            const pixel = [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3);
            if (!dropEvent) element.dispatchEvent(new Event('seeked'));
            resolve(pixel);
          }, { capture: true, once: true });
          time.set.call(element, kind === 'fast' ? Math.floor(target * 2) / 2 : target);
        });
      },
    };
    function request(kind, target) {
      if (active) decode.interruptions++;
      active = { kind, time: target };
      decode.requests.push(active);
    }
    Object.defineProperties(element, {
      currentTime: { ...time, set(target) { request('exact', target); } },
      fastSeek: { configurable: true, value(target) { request('fast', target); } },
      seeking: { configurable: true, get() { return !!active || nativeSeeking.call(element); } },
    });
  });

  assert.equal(await page.evaluate(() => window.decoders.length), 0);
  await dragAcrossScenes(progress, { dropFirstEvent: true });
  assert.equal(await page.evaluate(() => window.decoders.length), 0, 'normal scrubbing creates no offline decoder');

  await page.evaluate(() => { window.holdStrip = true; });
  await trim.click();
  await page.waitForFunction(() => !!window.heldSampler);
  await dragAcrossScenes(track, { afterDown: async () => {
    await page.waitForFunction(() => !window.heldSampler.hasAttribute('src'));
    assert.equal(await page.evaluate(() => window.decoders.length), 1, 'trimming drag releases a busy sampler and starts no replacement');
    await page.evaluate(() => { window.holdStrip = false; });
  } });
  const images = page.locator('.trim-film-images img');
  await page.waitForFunction(() => document.querySelectorAll('.trim-film-images img').length === 12);
  const frames = await images.evaluateAll(images => Promise.all(images.map(async image => {
    await image.decode();
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
    const ctx = canvas.getContext('2d'); ctx.drawImage(image, 0, 0, 1, 1);
    return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3);
  })));
  for (const [index, channel] of [[0, 0], [5, 1], [11, 2]]) color(frames[index], channel);
  const decoderCount = await page.evaluate(() => window.decoders.length);

  const points = await pointsAt(track);
  for (const [edge, time] of [['裁剪起点', 0], ['裁剪终点', 60]]) {
    await page.evaluate(() => window.decode.reset());
    const handle = page.getByRole('slider', { name: edge, exact: true });
    const dx = time === 0 ? 8 : -8;
    await page.mouse.move(points.x(time), points.y);
    await page.mouse.down();
    assert.ok(await handle.evaluate(el => el.hasPointerCapture(window.pointerId)));
    await page.waitForTimeout(420);
    await page.mouse.move(points.x(time) + dx, points.y);
    const target = Number(await handle.getAttribute('aria-valuenow'));
    closeTo(target, time + dx * 60 / points.width / 4);
    assert.equal(await page.locator('.trim-film-editor.is-fine').count(), 1);
    await page.mouse.up();
    assert.equal(await page.evaluate(() => window.decode.requests.length), 1);
    await release();
    await requestCount(2);
    const last = await page.evaluate(() => window.decode.requests.at(-1));
    assert.equal(last.kind, 'exact');
    closeTo(last.time, target);
    await release();
    closeTo(await video.evaluate(v => v.currentTime), target);
    assert.equal(await page.evaluate(() => window.decode.interruptions), 0);
  }

  await trim.click();
  assert.equal(await images.count(), 0);
  await trim.click();
  await page.waitForFunction(() => document.querySelectorAll('.trim-film-images img').length === 12);
  assert.equal(await page.evaluate(() => window.decoders.length), decoderCount, 'reopening trim reuses its completed samples');
  await page.evaluate(() => window.closePlayer());
  assert.ok(await page.evaluate(() => window.decoders.every(video => video.paused && !video.hasAttribute('src'))));
  assert.deepEqual(errors, []);
  console.log('PASS progress and trim latest-wins seeks, decoded pixels during drag, lost seeked recovery, exact release, 4× trim handles and lazy strip cleanup');
} finally { await browser.close(); await server.close(); }
