import assert from "node:assert/strict";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { chromium } from "../../apps/html-renderer/node_modules/playwright/index.mjs";
import { startServer } from "../server.mjs";

const legalPages = [
  {
    path: "/privacy",
    title: "隐私政策",
    disclosures: [
      "https://www.googleapis.com/auth/colaboratory",
      "com.bowerbird.desktop.colab",
      "Limited Use",
      "https://myaccount.google.com/permissions",
      "English Summary (Google OAuth & API User Data Disclosure)",
    ],
  },
  {
    path: "/terms",
    title: "服务条款",
    disclosures: ["不自动续费", "Bcoin", "第三方算力", "确认任务失败后", "MiniMax H3"],
  },
];

process.env.SUPABASE_URL = "";
const server = startServer({
  root: fileURLToPath(new URL("../dist", import.meta.url)),
  host: "127.0.0.1",
  port: 0,
});
await once(server, "listening");
const origin = `http://127.0.0.1:${server.address().port}`;
let browser;
try {
  for (const { path } of legalPages) {
    for (const route of [path, path + "/"]) {
      for (const method of ["GET", "HEAD"]) {
        const response = await fetch(origin + route, { method, redirect: "manual" });
        assert.equal(response.status, 200, method + " " + route);
        assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
        assert.equal(response.headers.get("location"), null);
        assert.doesNotMatch(response.headers.get("x-robots-tag") ?? "", /noindex/i);
        if (method === "HEAD") assert.equal(await response.text(), "");
        else assert.match(await response.text(), /<main\b/);
      }
      assert.equal((await fetch(origin + route, { method: "POST" })).status, 405, "POST " + route);
    }
  }
  for (const path of ["/admin", "/pricing"]) {
    for (const method of ["GET", "HEAD"]) {
      const redirect = await fetch(origin + path + "?from=legal", { method, redirect: "manual" });
      assert.equal(redirect.status, 308, method + " " + path);
      assert.equal(redirect.headers.get("location"), path + "/?from=legal");
    }
  }

  browser = await chromium.launch({ channel: "chrome", headless: true });
  const entry = await browser.newPage({ javaScriptEnabled: false });
  await entry.route("**/*", route => new URL(route.request().url()).origin === origin
    ? route.continue() : route.abort());
  for (const path of ["/", "/index-v2.html", "/pricing/"]) {
    assert.equal((await entry.goto(origin + path)).status(), 200);
    for (const legal of legalPages) {
      const link = entry.locator(`footer a[href="${legal.path}"]`);
      assert.ok(await link.isVisible(), path + " missing visible footer link to " + legal.path);
      assert.equal(await link.innerText(), legal.title);
    }
  }
  await entry.close();

  for (const [width, height] of [[1440, 900], [320, 640]]) {
    for (const javaScriptEnabled of [true, false]) {
      const context = await browser.newContext({
        viewport: { width, height },
        javaScriptEnabled,
        reducedMotion: "reduce",
      });
      await context.route("**/*", route => new URL(route.request().url()).origin === origin
        ? route.continue() : route.abort());
      const page = await context.newPage();
      const failures = [];
      const assets = new Set();
      page.on("console", message => failures.push(`${message.type()}: ${message.text()}`));
      page.on("pageerror", error => failures.push(error.message));
      page.on("requestfailed", request => failures.push(`${request.url()}: ${request.failure()?.errorText}`));
      page.on("response", response => {
        if (response.status() >= 400) failures.push(`${response.status()} ${response.url()}`);
        if (["stylesheet", "image", "font"].includes(response.request().resourceType())) assets.add(response.url());
      });

      for (const { path, title, disclosures } of legalPages) {
        for (const route of [path, path + "/"]) {
          const scenario = `${route} at ${width}x${height}, JavaScript ${javaScriptEnabled ? "on" : "off"}`;
          assets.clear();
          assert.equal((await page.goto(origin + route)).status(), 200, scenario);
          assert.equal(new URL(page.url()).pathname, route, scenario);
          assert.equal(await page.locator('link[rel="canonical"]').getAttribute("href"), "https://bowerbird.cn" + path);
          assert.equal(await page.locator('meta[content*="noindex" i]').count(), 0, scenario);
          const main = page.getByRole("main");
          const heading = main.getByRole("heading", { level: 1, name: title });
          assert.ok(await heading.isVisible(), scenario);
          assert.ok(await page.getByRole("navigation", { name: "主导航" }).isVisible(), scenario);
          const body = await main.innerText();
          for (const disclosure of ["猫九条科技有限公司", "support@bowerbird.cn", ...disclosures]) {
            assert.ok(body.includes(disclosure), scenario + " missing " + disclosure);
          }
          assert.equal(await main.locator('time[datetime="2026-12-02"]').innerText(), "2026-12-02");
          const contents = main.getByRole("navigation", { name: "目录" });
          const links = await contents.getByRole("link").all();
          assert.ok(links.length > 0, scenario + " missing table of contents");
          for (const link of links) {
            assert.ok(await link.isVisible(), scenario + " has a hidden contents link");
            const anchor = await link.getAttribute("href");
            assert.ok(anchor?.startsWith("#"), scenario + " has an invalid contents link");
            assert.ok(await main.locator(anchor).isVisible(), scenario + " missing destination " + anchor);
          }
          const anchor = await links[0].getAttribute("href");
          await links[0].press("Enter");
          assert.equal(new URL(page.url()).hash, anchor, scenario + " contents link failed");
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), scenario);
          assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).scrollBehavior), "auto");

          // Verify declared icons and images even if Chromium satisfies them from cache.
          const declared = await page.locator('link[rel~="stylesheet"][href], link[rel~="icon"][href], img[src]')
            .evaluateAll(elements => elements.map(el => el.currentSrc || el.src || el.href));
          assert.ok(declared.length > 0, scenario + " has no style or image declarations");
          for (const url of declared) assets.add(url);
          for (const url of assets) {
            assert.equal(new URL(url).origin, origin, scenario + " asset is off-site " + url);
            assert.equal((await fetch(url, { method: "HEAD", redirect: "manual" })).status, 200, scenario + " broken asset " + url);
          }
          assert.deepEqual(failures, [], scenario);
        }
      }
      await context.close();
    }
  }
  console.log("PASS legal GET/HEAD/POST, admin and pricing redirects, three visible footer entries, disclosures, assets, keyboard anchors and 1440px/320px with and without JavaScript");
} finally {
  if (browser) await browser.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
