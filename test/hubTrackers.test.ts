/** Made-up lists only. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { hubHostRouteAllowed } from "../src/hub.ts";
import { HUB_TRACKERS_KEY, HUB_TRACKERS_PATH, handleHubTrackers, validateHubTrackers } from "../src/hubTrackers.ts";
import worker from "../src/index.ts";
import type { Env } from "../src/types.ts";

const good = () => ({
  v: 1,
  subs: { checked: "2030-01-01", rows: [["Lamp club", 2, 4.5, "m", "2030-01-09", "Card", "A note.", ""]] },
  webs: { checked: "2029-12-01", rows: [["lamp.example", "Shop", null, "2031-01-01"]] },
  dates: { checked: "2030-01-01", rows: [["2030-02-01", "Service the lamp", "Every year", "Home", "https://lamp.example/service"]] },
  waits: { checked: "2030-01-01", rows: [["New bulb", "Ordered"]] },
});

describe("tracking lists", () => {
  it("passes good lists through unchanged", () => assert.deepEqual(validateHubTrackers(good()), good()));
  it("leaves out a list without a real check date, so nothing looks current by accident", () => {
    for (const checked of [undefined, "", "today", "2030-02-31"]) assert.deepEqual(validateHubTrackers({ v: 1, subs: { ...good().subs, checked } }), { v: 1 });
  });
  it("drops bad rows and blanks bad cells", () => {
    const got = validateHubTrackers({ v: 1, subs: { checked: "2030-01-01", rows: [["A", 9], "x", ["B", 0, -3, "z", "soon", 5, null, "k"]] }, dates: { checked: "2030-01-01", rows: [["soon", "x"], ["2030-02-01", "y", "", "", "javascript:alert(1)"]] } });
    assert.deepEqual(got.subs!.rows, [["B", 0, null, "u", "", "", "", ""]]);
    assert.deepEqual(got.dates!.rows, [["2030-02-01", "y", "", "", ""]]);
  });
  it("answers nothing rather than guessing for anything else", () => {
    for (const bad of [null, [], "x", {}, { v: 2, subs: good().subs }]) assert.deepEqual(validateHubTrackers(bad), { v: 1 });
  });
  it("withholds text that looks like a key", () => {
    const got = validateHubTrackers({ v: 1, waits: { checked: "2030-01-01", rows: [["Lamp", "ghp_" + "0123456789abcdefghij" + "0123456789abcdef"]] } });
    assert.ok(!JSON.stringify(got).includes("ghp_"));
  });
  it("leaves out a link that carries a key or a sign-in", () => {
    const key = "ghp_" + "0123456789abcdefghij" + "0123456789abcdef";
    for (const bad of [`https://example.org/?t=${key}`, `https://example.org/${key}`, "https://user:pw@example.org/", "https://user@example.org/", "http://example.org/"]) {
      const got = validateHubTrackers({ v: 1, dates: { checked: "2030-01-01", rows: [["2030-02-01", "Lamp", "", "Money", bad]] } });
      assert.equal(got.dates?.rows[0][4], "", bad);
    }
    const ok = "https://example.org/a/b.aspx?x=1";
    assert.equal(validateHubTrackers({ v: 1, dates: { checked: "2030-01-01", rows: [["2030-02-01", "Lamp", "", "Money", ok]] } }).dates?.rows[0][4], ok);
  });
  it("is GET only on the hub address and refuses a visitor who isn't signed in", async () => {
    for (const m of ["POST", "PUT", "DELETE", "HEAD"]) assert.equal(hubHostRouteAllowed(m, HUB_TRACKERS_PATH), false);
    assert.equal(hubHostRouteAllowed("GET", HUB_TRACKERS_PATH), true);
    const env = { OAUTH_KV: { get: async (k: string) => (k === HUB_TRACKERS_KEY ? JSON.stringify(good()) : null) } } as unknown as Env;
    const ctx = { waitUntil() {}, passThroughOnException() {} } as never;
    for (const headers of [{}, { authorization: "Bearer bearer-fixture" }] as Record<string, string>[]) {
      const req = () => new Request(`https://hub.joshsimpson.me${HUB_TRACKERS_PATH}`, { headers });
      for (const res of [await handleHubTrackers(req(), env), await worker.fetch!(req() as never, env as never, ctx)]) {
        assert.ok(res.status === 401 || res.status === 403, String(res.status));
        assert.ok(!(await res.text()).includes("Lamp"));
      }
    }
  });
});
