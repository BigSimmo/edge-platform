/** Made-up map text only. */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { hubHostRouteAllowed } from "../src/hub.ts";
import { HUB_MAP_KEY, HUB_MAP_MAX_BYTES, HUB_MAP_PATH, HUB_MAP_URL, handleHubMap, refreshHubMap, validateHubMap } from "../src/hubMap.ts";
import type { HubMapStore } from "../src/hubMap.ts";
import worker from "../src/index.ts";
import type { Env } from "../src/types.ts";

const NOW = Date.parse("2030-01-01T02:00:00Z");
const TOKEN = "ghp_" + "0123456789abcdefghij" + "0123456789abcdef";
const part = (over: object = {}) => ({
  name: "Lamp", group: "Lights", does: "Shines.", where: "Shed", state: "ok", now: "On.", checked: "2029-12-31T18:30+08:00", basis: "live", pcOff: "on", pcNote: "",
  stops: "Dark.", fix: "New bulb.", watch: ["m:lamp"], auto: true, inside: [{ head: "Parts", name: "Bulb", does: "Glows.", state: "ok", src: "live", items: ["Glass"], steps: ["Switch on"] }],
  links: [{ to: "Shelf", why: "sits on" }], ...over,
});
const map = (over: object = {}) => ({
  checked: "2029-12-31T18:30+08:00", next: "2030-01-07T09:43+08:00", changes: [{ at: "2029-12-31T18:30+08:00", what: "Added a lamp." }],
  journeys: [{ name: "Light up", steps: [{ part: "Lamp", what: "Switch it on." }] }], zones: [{ side: "Home", zone: "Shed", about: "Outside", parts: [part()] }], ...over,
});

let calls: { url: string; init?: RequestInit }[] = [];
let reply: () => Response | Promise<Response>;
const realFetch = globalThis.fetch;
beforeEach(() => {
  calls = [];
  reply = () => Response.json(map());
  globalThis.fetch = (async (url: string, init?: RequestInit) => { calls.push({ url: String(url), init }); return reply(); }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; });

function setup(kept?: Partial<HubMapStore>, extra: object = {}) {
  const store = new Map<string, string>(kept ? [[HUB_MAP_KEY, JSON.stringify({ tried_at: new Date(NOW).toISOString(), read_at: null, error: null, data: null, ...kept })]] : []);
  const env = { OAUTH_KV: { get: async (k: string) => store.get(k) ?? null, put: async (k: string, v: string) => { store.set(k, v); } }, GITHUB_LEDGER_READ_TOKEN: TOKEN, ...extra } as unknown as Env;
  return { env, saved: () => JSON.parse(store.get(HUB_MAP_KEY) ?? "null") as HubMapStore | null };
}

describe("system map", () => {
  it("keeps the parts, headings, dates and live-light names", () => {
    const got = validateHubMap(map())!;
    assert.equal(got.withheld, 0);
    assert.equal(got.checked, "2029-12-31T10:30:00.000Z");
    assert.deepEqual(got.zones[0]!.parts[0]!.watch, ["m:lamp"]);
    assert.equal(got.zones[0]!.parts[0]!.inside[0]!.head, "Parts");
    assert.deepEqual(got.journeys[0]!.steps, [{ part: "Lamp", what: "Switch it on." }]);
  });
  it("reads anything unexpected as unknown, never as fine", () => {
    const p = validateHubMap(map({ zones: [{ side: "Home", zone: "Shed", parts: [part({ state: "great", basis: "guess", checked: "soon", watch: ["x:y", 4, "stop"], auto: "yes" })] }] }))!.zones[0]!.parts[0]!;
    assert.deepEqual([p.state, p.basis, p.checked, p.watch, p.auto], ["q", "unknown", null, ["stop"], false]);
    for (const bad of [null, [], "x", {}, map({ checked: "today" }), map({ zones: [] })]) assert.equal(validateHubMap(bad), null);
  });
  it("strips anything that looks like a key, and counts it", () => {
    const got = validateHubMap(map({ zones: [{ side: "Home", zone: "Shed", parts: [part({ now: `key ${TOKEN}` })] }] }))!;
    assert.equal(got.withheld, 1);
    assert.ok(!JSON.stringify(got).includes(TOKEN));
  });
  it("checks the whole text before cutting it to length", () => {
    const got = validateHubMap(map({ zones: [{ side: "Home", zone: "Shed", parts: [part({ name: "x".repeat(70) + " " + TOKEN })] }] }))!;
    assert.equal(got.withheld, 1);
    assert.ok(!got.zones[0]!.parts[0]!.name.includes(TOKEN.slice(0, 8)));
    assert.ok(got.zones[0]!.parts[0]!.name.length <= 80);
  });
  it("reads one fixed address with the read-only key and saves the result", async () => {
    const { env, saved } = setup();
    await refreshHubMap(env, NOW);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, HUB_MAP_URL);
    assert.equal(calls[0]!.init?.redirect, "manual");
    assert.equal(saved()!.read_at, new Date(NOW).toISOString());
    assert.equal(saved()!.error, null);
    assert.ok(!JSON.stringify(saved()).includes(TOKEN));
  });
  it("keeps the last good map, its time and a fixed code when a read fails", async () => {
    const good = validateHubMap(map())!, read_at = new Date(NOW - 7_200_000).toISOString();
    const cases: [string, () => Response | Promise<Response>][] = [
      ["upstream_404", () => new Response("secret words", { status: 404 })], ["upstream_302", () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example" } })],
      ["bad_shape", () => Response.json({ no: 1 })], ["read_failed", () => new Response("{")], ["read_failed", () => Promise.reject(new Error("secret words"))],
      ["too_large", () => new Response("x".repeat(HUB_MAP_MAX_BYTES + 1))],
    ];
    for (const [code, r] of cases) {
      const { env, saved } = setup({ read_at, data: good });
      reply = r;
      await refreshHubMap(env, NOW);
      assert.deepEqual(saved(), { tried_at: new Date(NOW).toISOString(), read_at, error: code, data: good });
    }
    const { env, saved } = setup({}, { GITHUB_LEDGER_READ_TOKEN: undefined });
    await refreshHubMap(env, NOW);
    assert.equal(saved()!.error, "no_key");
  });
  it("accepts a map that mentions a patient, with the patient number hidden", async () => {
    const { env, saved } = setup();
    reply = () => Response.json(map({ zones: [{ side: "Home", zone: "Shed", parts: [part({ name: "Patient: Jane Example", now: "UMRN A1234567, DOB 01/02/1980, admitted with psychosis" })] }] }));
    await refreshHubMap(env, NOW);
    assert.equal(saved()!.error, null);
    const shown = saved()!.data!.zones[0]!.parts[0]!;
    assert.deepEqual([shown.name, shown.now], ["Patient: Jane Example", "UMRN [patient number hidden], DOB 01/02/1980, admitted with psychosis"]);
    assert.ok(!JSON.stringify(saved()).includes("A1234567"));
  });
  it("is GET only on the hub address and refuses a visitor who isn't signed in", async () => {
    for (const m of ["POST", "PUT", "DELETE", "HEAD"]) assert.equal(hubHostRouteAllowed(m, HUB_MAP_PATH), false, m);
    assert.equal(hubHostRouteAllowed("GET", HUB_MAP_PATH), true);
    const { env } = setup({ data: validateHubMap(map()) }, { HUB_ACCESS_AUD: "aud", ACCESS_TEAM_DOMAIN: "team.example.com", EDGE_HUB_TOKEN: "bearer-fixture" });
    const ctx = { waitUntil() {}, passThroughOnException() {} } as never;
    for (const headers of [{}, { authorization: "Bearer bearer-fixture" }, { "cf-access-jwt-assertion": "a.b.c" }] as Record<string, string>[]) {
      const direct = await handleHubMap(new Request(`https://hub.joshsimpson.me${HUB_MAP_PATH}`, { headers }), env, NOW);
      const routed = await worker.fetch!(new Request(`https://hub.joshsimpson.me${HUB_MAP_PATH}`, { headers }) as never, env as never, ctx);
      for (const res of [direct, routed]) {
        assert.ok(res.status === 401 || res.status === 403, String(res.status));
        assert.ok(!(await res.text()).includes("Lamp"));
      }
    }
    assert.equal(calls.filter((c) => c.url === HUB_MAP_URL).length, 0);
  });
});
