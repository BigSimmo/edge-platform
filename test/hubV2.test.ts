import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { handleHubRoute, hubHostRouteAllowed, hubHtmlResponse, renderHubHtml } from "../src/hub.ts";
import { HUB_V2_NONCE_MARK, HUB_V2_PAGE_KEY, HUB_V2_PAGE_SHA256, HUB_V2_SWITCH_KEY, loadHubV2 } from "../src/hubV2.ts";
import worker from "../src/index.ts";
import type { Env } from "../src/types.ts";

const PAGE = `<!doctype html><style nonce="${HUB_V2_NONCE_MARK}"></style><script nonce="${HUB_V2_NONCE_MARK}">1</script>`;
const SHA = createHash("sha256").update(PAGE).digest("hex");
const auth = { ok: true, via: "access", user: "owner@example.com" } as never;
function env(values: Record<string, string>, broken = false): Env {
  return { OAUTH_KV: { get: async (k: string) => { if (broken) throw new Error("down"); return values[k] ?? null; } } } as unknown as Env;
}

describe("new dashboard page", () => {
  it("loads the protected manifest on verified Home and v2 pages only after checking the original pin", async () => {
    const link = '<link rel="manifest" href="/manifest.webmanifest">';
    const page = link + PAGE;
    const pin = createHash("sha256").update(page).digest("hex");
    const store = env({ [HUB_V2_PAGE_KEY]: page, [HUB_V2_SWITCH_KEY]: "on" });
    const rendered = '<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials">' + PAGE.replaceAll(HUB_V2_NONCE_MARK, "n");
    for (const path of ["/hub", "/v2"]) {
      assert.equal(await loadHubV2(store, path, "n", pin), rendered);
      assert.equal(await loadHubV2(store, path, "n", SHA), null);
    }
  });
  it("serves the approved page at /v2 with this request's nonce in every place", async () => {
    const html = await loadHubV2(env({ [HUB_V2_PAGE_KEY]: PAGE }), "/v2", "abc", SHA);
    assert.equal(html, PAGE.replaceAll(HUB_V2_NONCE_MARK, "abc"));
  });
  it("refuses a changed page, a missing page, a failed read and an empty approval", async () => {
    assert.equal(await loadHubV2(env({ [HUB_V2_PAGE_KEY]: PAGE + " " }), "/v2", "n", SHA), null);
    assert.equal(await loadHubV2(env({}), "/v2", "n", SHA), null);
    assert.equal(await loadHubV2(env({}, true), "/v2", "n", SHA), null);
    assert.equal(await loadHubV2(env({ [HUB_V2_PAGE_KEY]: PAGE }), "/v2", "n", ""), null);
    assert.equal(await loadHubV2({} as Env, "/v2", "n", SHA), null);
  });
  it("gives up on a store that never answers", async () => {
    const hung = { OAUTH_KV: { get: () => new Promise(() => {}) } } as unknown as Env;
    const t0 = Date.now();
    assert.equal(await loadHubV2(hung, "/v2", "n", SHA), null);
    assert.equal(await loadHubV2(hung, "/hub", "n", SHA), null);
    assert.ok(Date.now() - t0 < 4000);
  });
  it("keeps the old page at / until the switch says exactly on", async () => {
    for (const v of [undefined, "", "off", "true", "ON"]) {
      const values: Record<string, string> = { [HUB_V2_PAGE_KEY]: PAGE };
      if (v !== undefined) values[HUB_V2_SWITCH_KEY] = v;
      assert.equal(await loadHubV2(env(values), "/", "n", SHA), null, String(v));
    }
    assert.ok(await loadHubV2(env({ [HUB_V2_PAGE_KEY]: PAGE, [HUB_V2_SWITCH_KEY]: "on" }), "/", "n", SHA));
  });
  it("treats /hub as the root, which is what index.ts sends for /", async () => {
    const values = { [HUB_V2_PAGE_KEY]: PAGE };
    assert.equal(await loadHubV2(env(values), "/hub", "n", SHA), null);
    assert.ok(await loadHubV2(env({ ...values, [HUB_V2_SWITCH_KEY]: "on" }), "/hub", "n", SHA));
  });
  it("asks for the switch on the hub's root as index.ts rewrites it, and never on the edge host", async () => {
    for (const [host, path, expected] of [["hub.joshsimpson.me", "/hub", [HUB_V2_SWITCH_KEY]], ["edge.joshsimpson.me", "/hub", []], ["hub.joshsimpson.me", "/v2", [HUB_V2_PAGE_KEY]], ["hub.joshsimpson.me", "/classic", []]] as const) {
      const asked: string[] = [];
      const e = { OAUTH_KV: { get: async (k: string) => { asked.push(k); return null; } } } as unknown as Env;
      const u = `https://${host}${path}`;
      const res = await handleHubRoute(new Request(u), e, new URL(u), auth);
      assert.equal(res.status, 200);
      assert.deepEqual(asked, HUB_V2_PAGE_SHA256 ? expected : [], host + path);
    }
  });
  it("always serves the old page at /classic, even switched on", async () => {
    assert.equal(await loadHubV2(env({ [HUB_V2_PAGE_KEY]: PAGE, [HUB_V2_SWITCH_KEY]: "on" }), "/classic", "n", SHA), null);
  });
  it("falls back to the old page through the real route", async () => {
    for (const path of ["/", "/v2", "/classic"]) {
      const res = await handleHubRoute(new Request("https://hub.joshsimpson.me" + path), env({}, true), new URL("https://hub.joshsimpson.me" + path), auth);
      assert.equal(res.status, 200);
      assert.match(await res.text(), /id="tabs"/);
    }
  });
  it("uses the same security headers for both pages", () => {
    const a = renderHubHtml("n1", auth), b = hubHtmlResponse("x", "n1");
    assert.deepEqual([...a.headers], [...b.headers]);
    assert.doesNotMatch(b.headers.get("content-security-policy") ?? "", /unsafe|https?:/);
  });
  it("is on the hub's allow-list for reading only", () => {
    for (const p of ["/v2", "/classic"]) {
      assert.equal(hubHostRouteAllowed("GET", p), true);
      assert.equal(hubHostRouteAllowed("POST", p), false);
    }
    assert.equal(hubHostRouteAllowed("GET", "/v2/x"), false);
  });
  it("needs sign-in", async () => {
    const e = { ...env({ [HUB_V2_PAGE_KEY]: PAGE }), HUB_ACCESS_AUD: "aud", ACCESS_TEAM_DOMAIN: "team.example.com" } as unknown as Env;
    for (const p of ["/v2", "/classic"]) {
      const res = await worker.fetch(new Request("https://hub.joshsimpson.me" + p), e, { waitUntil() {}, passThroughOnException() {} } as never);
      assert.ok(res.status === 401 || res.status === 403 || res.status === 503, p + " " + res.status);
      assert.doesNotMatch(await res.text(), /HUB_NONCE|id="tabs"/);
    }
  });
  it("has a well-formed approval, or none", () => assert.match(HUB_V2_PAGE_SHA256, /^([0-9a-f]{64})?$/));
});
