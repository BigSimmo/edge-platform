import { describe, it, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import worker from "../src/index.ts";
import { AGENT_STOPS_KV_KEY, AGENT_STOP_KEY_PREFIX, isAgentStopped, readAgentStops, resumeAgent, setGlobalEstop, stopAgent } from "../src/estop.ts";
import type { Env } from "../src/types.ts";

// Made-up fixture values only.
const MAIN = "fixture-main-token";
const KEY_A = "fixture-key-agent-a";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

function memKV(): KVNamespace {
  const store = new Map<string, string>();
  return {
    async get(k: string) {
      return store.get(k) ?? null;
    },
    async put(k: string, v: string) {
      store.set(k, String(v));
    },
    async delete(k: string) {
      store.delete(k);
    },
    async list(opts?: { prefix?: string; cursor?: string; limit?: number }) {
      // Small pages so pagination is exercised.
      const all = [...store.keys()].filter((k) => k.startsWith(opts?.prefix ?? "")).sort();
      const start = opts?.cursor ? Number(opts.cursor) : 0;
      const page = all.slice(start, start + 2);
      const done = start + 2 >= all.length;
      return { keys: page.map((name) => ({ name })), list_complete: done, cursor: done ? "" : String(start + 2) };
    },
  } as unknown as KVNamespace;
}
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const AUD = "fixture-dashboard-audience";
const TEAM = "stop-fixture.cloudflareaccess.com";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
function accessJwt(email = "fixture-owner@example.test"): string {
  const signed = b64({ alg: "RS256", kid: "fixture" }) + "." + b64({ aud: AUD, email, iss: `https://${TEAM}`, exp: Math.floor(Date.now() / 1000) + 60 });
  return signed + "." + sign("sha256", Buffer.from(signed), privateKey).toString("base64url");
}
let fetchMock: ReturnType<typeof mock.method> | undefined;
before(() => {
  fetchMock = mock.method(globalThis, "fetch", async () => Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "fixture", alg: "RS256" }] }));
});
after(() => fetchMock?.mock.restore());
function mkEnv(extra: Record<string, unknown> = {}) {
  return { OAUTH_KV: memKV(), EDGE_HUB_TOKEN: MAIN, ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, HUB_ACCESS_AUD: AUD,
    // GET /api/estop reads the newest-stop note too, and counts as stopped when it can't.
    HUB_STATE: { idFromName: () => "primary", get: () => ({ recentStop: async () => null }) }, ...extra } as unknown as Env;
}
function call(e: Env, path: string, opts: { token?: string | null; method?: string; body?: unknown; host?: string; ct?: string; access?: boolean; extra?: Record<string, string> } = {}) {
  const method = opts.method ?? "POST";
  const headers: Record<string, string> = { "content-type": opts.ct ?? "application/json" };
  const token = opts.token === undefined ? MAIN : opts.token;
  if (opts.access) headers["cf-access-jwt-assertion"] = accessJwt();
  else if (token !== null) headers.authorization = "Bearer " + token;
  Object.assign(headers, opts.extra);
  const init: RequestInit = { method, headers };
  if (method !== "GET") init.body = JSON.stringify(opts.body ?? {});
  return worker.fetch(new Request(`https://${opts.host ?? "edge.joshsimpson.me"}${path}`, init), e, ctx);
}
const STOP = "/dashboard-api/estop/agents/stop";
const RESUME = "/dashboard-api/estop/agents/resume";

describe("per-agent stop (F42)", () => {
  it("stops and resumes one agent without touching the global stop", async () => {
    const e = mkEnv();
    const res = await call(e, STOP, { body: { agent: "docs-register", reason: "synthetic test" } });
    assert.equal(res.status, 200);
    const j = (await res.json()) as { ok: boolean; stopped: boolean; changed: boolean };
    assert.deepEqual([j.ok, j.stopped, j.changed], [true, true, true]);
    assert.equal(await isAgentStopped(e, "docs-register"), true);
    assert.equal(await isAgentStopped(e, "other-agent"), false);

    const g = (await (await call(e, "/dashboard-api/estop", { method: "GET" })).json()) as { stopped: boolean; agent_stops: { agents: Array<{ agent: string; set_by: string; created_at: string; reason: string }> } };
    assert.equal(g.stopped, false, "global stop untouched");
    assert.equal(g.agent_stops.agents[0].agent, "docs-register");
    assert.equal(g.agent_stops.agents[0].set_by, "dashboard:token");
    assert.ok(Date.parse(g.agent_stops.agents[0].created_at) > 0);

    const again = (await (await call(e, STOP, { body: { agent: "docs-register" } })).json()) as { changed: boolean };
    assert.equal(again.changed, false, "idempotent");

    const r = await call(e, RESUME, { access: true, body: { agent: "docs-register" } });
    assert.equal(r.status, 200);
    assert.equal(await isAgentStopped(e, "docs-register"), false);
  });

  it("never auto-clears: no expiry field and a far-future read still reports it stopped", async () => {
    const e = mkEnv();
    await call(e, STOP, { body: { agent: "a1" } });
    const list = await readAgentStops(e);
    assert.equal(list.agents.length, 1);
    assert.equal("expires_at" in list.agents[0], false);
    assert.equal(await isAgentStopped(e, "a1", Date.now() + 365 * 24 * 3600 * 1000), true);
  });

  it("global stop wins: stopped for every agent, and resuming an agent does not lift it", async () => {
    const e = mkEnv();
    await call(e, STOP, { body: { agent: "a1" } });
    const g = await setGlobalEstop(e, { setBy: "test", source: "edge-api" });
    assert.equal(g.ok, true);
    assert.equal(await isAgentStopped(e, "never-listed"), true);
    await call(e, RESUME, { access: true, body: { agent: "a1" } });
    assert.equal(await isAgentStopped(e, "a1"), true, "global still stops a resumed agent");
    const state = (await (await call(e, "/api/estop", { method: "GET" })).json()) as { stopped: boolean };
    assert.equal(state.stopped, true);
  });

  it("refuses bad agent ids", async () => {
    const e = mkEnv();
    for (const bad of ["", " ", "../x", "a b", "-lead", "a".repeat(65), "__proto__", "a/b", "<script>", 5, null, ["a"], { a: 1 }]) {
      for (const path of [STOP, RESUME]) {
        const res = await call(e, path, { access: true, body: { agent: bad } });
        assert.equal(res.status, 400, `${path} ${JSON.stringify(bad)}`);
      }
    }
    assert.equal((await call(e, STOP, { body: {} })).status, 400);
    assert.deepEqual((await readAgentStops(e)).agents, []);
  });

  it("refuses unauthenticated and wrong-token requests", async () => {
    const e = mkEnv();
    for (const path of [STOP, RESUME]) {
      assert.equal((await call(e, path, { token: null, body: { agent: "a1" } })).status, 401);
      assert.equal((await call(e, path, { token: "fixture-wrong", body: { agent: "a1" } })).status, 401);
    }
    assert.equal((await call(e, STOP, { body: { agent: "a1" }, ct: "text/plain" })).status, 415);
    assert.equal((await call(e, RESUME, { access: true, body: { agent: "a1" }, ct: "text/plain" })).status, 415);
    assert.deepEqual((await readAgentStops(e)).agents, []);
  });

  it("a per-agent check-in key can neither stop nor lift a stop", async () => {
    const e = mkEnv({ HUB_CHECKIN_KEYS: JSON.stringify({ "agent-a": sha(KEY_A) }) });
    await call(e, STOP, { body: { agent: "agent-a" } });
    for (const path of [STOP, RESUME, "/api/estop/stop", "/api/estop/go", "/dashboard-api/estop/stop"]) {
      const res = await call(e, path, { token: KEY_A, body: { agent: "agent-a" } });
      assert.ok(res.status === 401 || res.status === 403, `${path} -> ${res.status}`);
    }
    // A check-in made with its own key is accepted past auth (not 401/403) but never lifts the stop. (No D1 here, so the write itself may 503.)
    const ci = await call(e, "/api/checkin", { token: KEY_A, body: { agent: "agent-a", status: "ok" } });
    assert.ok(ci.status !== 401 && ci.status !== 403, `check-in -> ${ci.status}`);
    assert.equal(await isAgentStopped(e, "agent-a"), true);
  });

  it("a corrupt single entry fails closed for that agent only, is never overwritten, and resume repairs it", async () => {
    const e = mkEnv();
    await call(e, STOP, { body: { agent: "a1" } });
    await call(e, STOP, { body: { agent: "a3" } });
    const key = AGENT_STOP_KEY_PREFIX + "a1";
    const raw = JSON.parse((await e.OAUTH_KV!.get(key))!);
    raw.entry.reason = "tampered";
    await e.OAUTH_KV!.put(key, JSON.stringify(raw));
    const view = await readAgentStops(e);
    assert.equal(view.corrupt, false, "other agents unaffected");
    assert.equal(view.agents.find((a) => a.agent === "a1")?.reason, "corrupt_entry");
    assert.equal(await isAgentStopped(e, "a1"), true);
    assert.equal(await isAgentStopped(e, "a3"), true);
    assert.equal(await isAgentStopped(e, "a2"), false);
    assert.equal((await call(e, STOP, { body: { agent: "a1" } })).status, 409, "no overwrite of a corrupt entry");
    assert.equal((await call(e, STOP, { body: { agent: "a2" } })).status, 200, "other agents can still be stopped");
    assert.equal((await call(e, RESUME, { access: true, body: { agent: "a1" } })).status, 200, "resume repairs it");
    assert.equal(await isAgentStopped(e, "a1"), false);
    assert.equal(await isAgentStopped(e, "a3"), true);
  });

  it("fails closed for everyone when the listing itself fails or the legacy record is tampered", async () => {
    const e = mkEnv();
    const kv = e.OAUTH_KV as unknown as { list: () => Promise<never> };
    const realList = kv.list;
    kv.list = async () => { throw new Error("kv down"); };
    assert.equal((await readAgentStops(e)).corrupt, true);
    assert.equal(await isAgentStopped(e, "anyone"), true);
    assert.equal((await call(e, STOP, { body: { agent: "a2" } })).status, 409);
    kv.list = realList;
    assert.equal(await isAgentStopped(e, "anyone"), false);
    await e.OAUTH_KV!.put(AGENT_STOPS_KV_KEY, "{not json");
    assert.equal((await readAgentStops(e)).corrupt, true);
    assert.equal(await isAgentStopped(e, "anyone"), true);
    assert.equal((await call(e, RESUME, { access: true, body: { agent: "a1" } })).status, 409);
  });

  it("concurrent stops for two different agents both persist", async () => {
    const e = mkEnv();
    // Slow every KV op a little so both requests interleave read-then-write.
    const kv = e.OAUTH_KV as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    for (const m of ["get", "put", "list"]) {
      const real = kv[m].bind(kv);
      kv[m] = async (...a: unknown[]) => { await new Promise((r) => setTimeout(r, 2)); return real(...a); };
    }
    const [r1, r2, r3] = await Promise.all([
      call(e, STOP, { body: { agent: "a1" } }),
      call(e, STOP, { body: { agent: "a2" } }),
      call(e, STOP, { body: { agent: "a3" } }),
    ]);
    assert.deepEqual([r1.status, r2.status, r3.status], [200, 200, 200]);
    const v = await readAgentStops(e);
    assert.deepEqual(v.agents.map((a) => a.agent).sort(), ["a1", "a2", "a3"]);
  });

  it("concurrent stop of one agent and resume of another does not lose the stop", async () => {
    const e = mkEnv();
    await call(e, STOP, { body: { agent: "a2" } });
    const kv = e.OAUTH_KV as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    for (const m of ["get", "put", "list", "delete"]) {
      const real = kv[m].bind(kv);
      kv[m] = async (...a: unknown[]) => { await new Promise((r) => setTimeout(r, 2)); return real(...a); };
    }
    const [s, r] = await Promise.all([call(e, STOP, { body: { agent: "a1" } }), call(e, RESUME, { access: true, body: { agent: "a2" } })]);
    assert.deepEqual([s.status, r.status], [200, 200]);
    assert.equal(await isAgentStopped(e, "a1"), true);
    assert.equal(await isAgentStopped(e, "a2"), false);
  });

  it("a legacy estop:agents record is still honoured; resume removes the agent from it", async () => {
    const e = mkEnv();
    const agents = [
      { agent: "old1", reason: "legacy", set_by: "dashboard:token", created_at: "2026-01-01T00:00:00.000Z" },
      { agent: "old2", reason: "legacy", set_by: "dashboard:token", created_at: "2026-01-01T00:00:00.000Z" },
    ];
    const tuple = [1, agents.map((a) => [a.agent, a.reason, a.set_by, a.created_at])];
    const value = sha(JSON.stringify(tuple));
    await e.OAUTH_KV!.put(AGENT_STOPS_KV_KEY, JSON.stringify({ schema_version: 1, agents, integrity: { alg: "sha256", value } }));
    assert.equal(await isAgentStopped(e, "old1"), true);
    assert.equal(await isAgentStopped(e, "old2"), true);
    await call(e, STOP, { body: { agent: "new1" } });
    assert.deepEqual((await readAgentStops(e)).agents.map((a) => a.agent).sort(), ["new1", "old1", "old2"]);
    const r = await resumeAgent(e, { agent: "old1", resumedBy: "test" });
    assert.equal(r.ok, true);
    assert.equal(await isAgentStopped(e, "old1"), false);
    assert.equal(await isAgentStopped(e, "old2"), true, "other legacy entries untouched");
    assert.equal(await isAgentStopped(e, "new1"), true);
    assert.ok(await e.OAUTH_KV!.get(AGENT_STOPS_KV_KEY), "legacy record is not deleted");
    // Stopping an agent already in the legacy record is an idempotent no-op.
    const again = await stopAgent(e, { agent: "old2", setBy: "test" });
    assert.equal(again.ok && again.changed, false);
  });

  it("pagination: more entries than one KV list page are all read", async () => {
    const e = mkEnv();
    for (const id of ["p1", "p2", "p3", "p4", "p5"]) await call(e, STOP, { body: { agent: id } });
    assert.equal((await readAgentStops(e)).agents.length, 5);
  });

  it("GET /api/estop keeps every existing field and only adds agent_stops", async () => {
    const e = mkEnv();
    const j = (await (await call(e, "/api/estop", { method: "GET" })).json()) as Record<string, unknown>;
    for (const k of ["ok", "stopped", "corrupt", "expired", "reason", "effective_expiry", "state", "server_time"]) assert.ok(k in j, k);
    assert.equal(j.ok, true);
    assert.equal(j.stopped, false);
    assert.equal(j.corrupt, false);
    assert.equal(j.state, null);
    assert.deepEqual(Object.keys(j).sort(), ["agent_stops", "corrupt", "effective_expiry", "expired", "ok", "reason", "server_time", "state", "stopped"]);
    assert.deepEqual(j.agent_stops, { ok: true, corrupt: false, agents: [] });
  });
});

describe("review fixes (F42 / F131)", () => {
  it("resume refuses the shared Bearer token (a stopped agent cannot resume itself); Access works; stop still takes Bearer", async () => {
    const e = mkEnv();
    assert.equal((await call(e, STOP, { body: { agent: "a1" } })).status, 200);
    const bearer = await call(e, RESUME, { body: { agent: "a1" } });
    assert.equal(bearer.status, 403);
    assert.equal(await isAgentStopped(e, "a1"), true, "still stopped after bearer resume attempt");
    const ok = await call(e, RESUME, { access: true, body: { agent: "a1" } });
    assert.equal(ok.status, 200);
    assert.equal(await isAgentStopped(e, "a1"), false);
  });

  it("content-type must be exactly application/json (parameters allowed)", async () => {
    const e = mkEnv();
    for (const ct of ["text/plain;application/json", "text/plain; application/json", "application/jsonx", "application/json-patch+json", "multipart/form-data; x=application/json"]) {
      assert.equal((await call(e, STOP, { body: { agent: "a1" }, ct })).status, 415, ct);
      assert.equal((await call(e, "/dashboard-api/estop/stop", { host: "hub.joshsimpson.me", access: true, ct })).status, 415, "hub " + ct);
    }
    assert.equal((await call(e, STOP, { body: { agent: "a1" }, ct: "Application/JSON; charset=utf-8" })).status, 200);
    assert.equal((await readAgentStops(e)).agents.length, 1);
  });

  it("rejects cross-site browser requests on the hub write and the new routes; headerless callers still work", async () => {
    const e = mkEnv();
    const HUB = "hub.joshsimpson.me";
    const bad: Array<Record<string, string>> = [
      { "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "same-site" },
      { origin: "https://evil.example" },
      { origin: "null" },
      { "sec-fetch-site": "same-origin", origin: "https://evil.example" },
    ];
    for (const extra of bad) {
      assert.equal((await call(e, "/dashboard-api/estop/stop", { host: HUB, access: true, extra })).status, 403, JSON.stringify(extra));
      assert.equal((await call(e, STOP, { body: { agent: "a1" }, extra })).status, 403, JSON.stringify(extra));
      assert.equal((await call(e, RESUME, { access: true, body: { agent: "a1" }, extra })).status, 403, JSON.stringify(extra));
    }
    assert.equal((await readAgentStops(e)).agents.length, 0);
    assert.equal(((await (await call(e, "/api/estop", { method: "GET" })).json()) as { stopped: boolean }).stopped, false);
    // Same-origin browser, and non-browser (no headers), are accepted.
    assert.equal((await call(e, STOP, { body: { agent: "a1" }, extra: { "sec-fetch-site": "same-origin", origin: "https://edge.joshsimpson.me" } })).status, 200);
    assert.equal((await call(e, "/dashboard-api/estop/stop", { host: HUB, access: true, extra: { "sec-fetch-site": "same-origin", origin: "https://" + HUB } })).status, 200);
  });

  it("a lost write for the same agent is detected, retried once, and otherwise refused with 409", async () => {
    const e = mkEnv();
    const kv = e.OAUTH_KV as unknown as { put: (k: string, v: string) => Promise<void> };
    const realPut = kv.put.bind(kv);
    let puts = 0;
    kv.put = async (k: string, v: string) => {
      if (k.startsWith(AGENT_STOP_KEY_PREFIX)) {
        puts++;
        if (puts === 1) return; // first write lost
      }
      await realPut(k, v);
    };
    const res = await call(e, STOP, { body: { agent: "a1" } });
    assert.equal(res.status, 200, "retry after a lost write succeeds");
    assert.equal(puts, 2);
    assert.equal(await isAgentStopped(e, "a1"), true);

    const e2 = mkEnv();
    const kv2 = e2.OAUTH_KV as unknown as { put: (k: string, v: string) => Promise<void> };
    const real2 = kv2.put.bind(kv2);
    kv2.put = async (k: string, v: string) => { if (!k.startsWith(AGENT_STOP_KEY_PREFIX)) await real2(k, v); };
    const lost = await call(e2, STOP, { body: { agent: "a1" } });
    assert.equal(lost.status, 409);
    assert.equal(((await lost.json()) as { error: string }).error, "agent_stop_write_conflict");
  });

  it("the stop page says a per-agent stop is recorded, not an instant halt", async () => {
    const page = await (await call(mkEnv(), "/dashboard/estop", { method: "GET" })).text();
    assert.match(page, /advisory until each agent/);
    assert.match(page, /stop recorded/i);
    assert.doesNotMatch(page, /\(stopped\)/);
  });
});

describe("F131 Stop everything button", () => {
  it("hub host allows only the stop-only write, and it needs sign-in", async () => {
    const e = mkEnv();
    const HUB = { host: "hub.joshsimpson.me" };
    const anon = await call(e, "/dashboard-api/estop/stop", { ...HUB, token: null });
    assert.equal(anon.status, 401);
    const ok = await call(e, "/dashboard-api/estop/stop", { ...HUB, access: true, body: { reason: "synthetic" } });
    assert.equal(ok.status, 200);
    assert.equal(((await (await call(e, "/api/estop", { method: "GET" })).json()) as { stopped: boolean }).stopped, true);
    for (const p of [STOP, RESUME, "/dashboard-api/estop/go", "/api/estop/stop"]) {
      assert.equal((await call(e, p, { ...HUB, access: true, body: { agent: "a1" } })).status, 404, p);
    }
  });

  it("hub host fails closed (401) when HUB_ACCESS_AUD is unset or blank, even with valid Bearer or Access JWT", async () => {
    for (const hubAud of [undefined, "   "]) {
      const e = mkEnv({ HUB_ACCESS_AUD: hubAud });
      const HUB = { host: "hub.joshsimpson.me" };
      assert.equal((await call(e, "/dashboard-api/estop/stop", { ...HUB, body: { reason: "synthetic" } })).status, 401);
      assert.equal((await call(e, "/dashboard-api/estop/stop", { ...HUB, access: true, extra: { authorization: "Bearer " + MAIN }, body: { reason: "synthetic" } })).status, 401);
      assert.equal((await call(e, "/hub", { ...HUB, method: "GET" })).status, 401);
      assert.equal((await call(e, "/hub", { ...HUB, access: true, extra: { authorization: "Bearer " + MAIN }, method: "GET" })).status, 401);
      assert.equal(((await (await call(e, "/api/estop", { method: "GET" })).json()) as { stopped: boolean }).stopped, false);
    }
  });

  it("the hub page has a confirm-then-stop button and the stop page lists per-agent controls", async () => {
    const e = mkEnv();
    const hub = await call(e, "/hub", { host: "hub.joshsimpson.me", access: true, method: "GET" });
    assert.equal(hub.status, 200);
    const html = await hub.text();
    assert.match(html, /Stop everything/);
    assert.match(html, /Yes, stop everything/);
    assert.match(html, /\/dashboard-api\/estop\/stop/);
    const page = await (await call(e, "/dashboard/estop", { method: "GET" })).text();
    assert.match(page, /estop\/agents/);
    assert.match(page, /Stop this agent/);
    assert.doesNotMatch(page, /estop\/(go|release)/);
  });

  it("normalizes agent IDs to trimmed lowercase across stop, check, and resume (C2)", async () => {
    const e = mkEnv();
    const stopped = await stopAgent(e, { agent: "  Hermes-Cloud  ", reason: "synthetic case test", setBy: "test" });
    assert.equal(stopped.ok && stopped.agent, "hermes-cloud");
    assert.equal(stopped.ok && stopped.changed, true);
    assert.equal(await isAgentStopped(e, "hermes-cloud"), true);
    assert.equal(await isAgentStopped(e, "Hermes-Cloud"), true);
    assert.equal(await isAgentStopped(e, "  HERMES-CLOUD "), true);
    assert.ok(await e.OAUTH_KV!.get(AGENT_STOP_KEY_PREFIX + "hermes-cloud"));
    assert.equal(await e.OAUTH_KV!.get(AGENT_STOP_KEY_PREFIX + "Hermes-Cloud"), null);

    const dup = await stopAgent(e, { agent: "HERMES-CLOUD", setBy: "test" });
    assert.equal(dup.ok && dup.changed, false);

    const resumed = await resumeAgent(e, { agent: "Hermes-Cloud", resumedBy: "test" });
    assert.equal(resumed.ok && resumed.changed, true);
    assert.equal(await isAgentStopped(e, "hermes-cloud"), false);
    assert.equal(await isAgentStopped(e, "Hermes-Cloud"), false);

    // Pre-existing mixed-case legacy entry is still honoured and cleared by lowercase resume.
    const legacyAgents = [{ agent: "Old-Agent", reason: "legacy", set_by: "test", created_at: "2026-01-01T00:00:00.000Z" }];
    const value = sha(JSON.stringify([1, legacyAgents.map((a) => [a.agent, a.reason, a.set_by, a.created_at])]));
    await e.OAUTH_KV!.put(AGENT_STOPS_KV_KEY, JSON.stringify({ schema_version: 1, agents: legacyAgents, integrity: { alg: "sha256", value } }));
    assert.equal(await isAgentStopped(e, "old-agent"), true);
    assert.equal(await isAgentStopped(e, "Old-Agent"), true);
    assert.equal((await stopAgent(e, { agent: "old-agent", setBy: "test" })).ok, true);
    assert.equal(await e.OAUTH_KV!.get(AGENT_STOP_KEY_PREFIX + "old-agent"), null);
    const cleared = await resumeAgent(e, { agent: "old-agent", resumedBy: "test" });
    assert.equal(cleared.ok && cleared.changed, true);
    assert.equal(await isAgentStopped(e, "Old-Agent"), false);
  });
});
