import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HUB_CSS, HUB_JS } from "../src/hubPage.ts";
import { HUB_OFFLINE_HTML, HUB_PUBLIC_ASSET_PATHS, HUB_SW_JS, hubManifest, servePwaAsset } from "../src/hubPwa.ts";
import { hubHostRouteAllowed, renderHubHtml } from "../src/hub.ts";

describe("hub PWA polish", () => {
  const m = hubManifest("hub.joshsimpson.me") as any;
  it("has a complete manifest", () => {
    for (const k of ["id", "name", "short_name", "start_url", "scope", "theme_color", "background_color", "description", "lang"]) assert.ok(m[k], k);
    assert.equal(m.display, "standalone");
    assert.equal(m.start_url, "/");
    assert.equal(hubManifest("edge.joshsimpson.me").start_url, "/hub");
    const has = (size: string, purpose: string) => m.icons.some((i: any) => i.sizes === size && i.purpose === purpose && i.type === "image/png");
    assert.ok(has("192x192", "any") && has("512x512", "any") && has("512x512", "maskable"));
  });
  it("serves valid PNG icons publicly with cache headers", async () => {
    for (const p of ["/icon-192.png", "/icon-512.png", "/icon-maskable-512.png"]) {
      assert.ok(HUB_PUBLIC_ASSET_PATHS.has(p));
      assert.ok(hubHostRouteAllowed("GET", p));
      const r = servePwaAsset(p, "hub.joshsimpson.me", "GET")!;
      assert.equal(r.headers.get("content-type"), "image/png");
      assert.match(r.headers.get("cache-control")!, /max-age=\d+/);
      const b = new Uint8Array(await r.arrayBuffer());
      assert.deepEqual([...b.slice(1, 4)], [0x50, 0x4e, 0x47]);
    }
  });
  it("service worker never caches /hub-api, navigations or private data", () => {
    assert.match(HUB_SW_JS, /startsWith\("\/hub-api\/"\)\) return/);
    assert.match(HUB_SW_JS, /req\.method !== "GET"/);
    const fetchHandler = HUB_SW_JS.slice(HUB_SW_JS.indexOf('self.addEventListener("fetch"'));
    assert.ok(fetchHandler.startsWith('self.addEventListener("fetch"'));
    assert.doesNotMatch(fetchHandler, /\.(?:put|add|addAll)\(/);
    const shell = /const SHELL = (\[.*\]);/.exec(HUB_SW_JS)![1];
    assert.ok(!JSON.parse(shell).some((p: string) => p.includes("hub-api") || p === "/hub" || p === "/"));
    assert.equal(servePwaAsset("/sw.js", "hub.joshsimpson.me", "GET")!.headers.get("cache-control"), "no-cache");
  });
  it("offline page is static, themed and has a retry link", () => {
    assert.match(HUB_OFFLINE_HTML, /Try again/);
    assert.match(HUB_OFFLINE_HTML, /viewport-fit=cover/);
    assert.doesNotMatch(HUB_OFFLINE_HTML, /<script/);
  });
  it("page has safe-area, viewport-fit, apple meta, and quick actions", async () => {
    const html = await renderHubHtml("n", { via: "access", user: "a@b.c" } as any).text();
    assert.match(html, /viewport-fit=cover/);
    assert.match(html, /apple-mobile-web-app-capable/);
    assert.match(html, /rel="apple-touch-icon"/);
    assert.match(HUB_CSS, /env\(safe-area-inset-bottom\)/);
    assert.match(HUB_CSS, /prefers-reduced-motion/);
    assert.match(HUB_JS, /Open Paperclip/);
    assert.match(HUB_JS, /dashboard\/estop/);
    assert.match(HUB_JS, /touchend/);
  });
});
