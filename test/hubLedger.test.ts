import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { LEDGER_CACHE_KEY, LEDGER_FALLBACK_URL, LEDGER_NOT_PUBLISHED_MESSAGE, LEDGER_URL, loadLedger, refToUrl, validateLedger } from "../src/hubLedger.ts";
import { HUB_JS } from "../src/hubPage.ts";
import { hubHostRouteAllowed } from "../src/hub.ts";
import type { Env } from "../src/types.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function kv() {
  const m = new Map<string, string>();
  return { get: async (k: string) => m.get(k) ?? null, put: async (k: string, v: string) => void m.set(k, v), m };
}
const mkEnv = (extra: Record<string, unknown> = {}) => ({ OAUTH_KV: kv(), ...extra }) as unknown as Env & { OAUTH_KV: ReturnType<typeof kv> };

const sample = {
  generatedAt: "2026-12-20T23:00:00Z",
  counts: { total: 12, pr: 5, push: 3, backup: 1, edit: 2, task: 1 },
  agents: [
    { id: "agent-one", status: "active", lastWork: "2026-12-20", n7: 4, n30: 9 },
    { id: "agent-two", status: "active", lastWork: "2026-12-01", n7: 0, n30: 2 },
  ],
  unregistered: ["mystery-agent"],
  recent: [
    { date: "2026-12-20", agent: "agent-one", where: "example-repo", ref: "https://github.com/example/example-repo/pull/7", title: "Synthetic change" },
    { date: "2026-12-19", agent: "agent-two", where: "example/repo", ref: "example/repo#12", title: "Another synthetic change" },
  ],
};

function mockFetch(status: number, body: unknown, seen: Array<{ url: string; headers: Record<string, string> }> = []) {
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    seen.push({ url: String(input), headers: (init?.headers ?? {}) as Record<string, string> });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as typeof fetch;
  return seen;
}

describe("hub ledger", () => {
  it("happy path: validates, flags quiet agents, caches", async () => {
    const seen = mockFetch(200, sample);
    const env = mkEnv();
    const v = await loadLedger(env, 1_000);
    assert.equal(v.state, "ok");
    if (v.state !== "ok") return;
    assert.equal(seen[0].url, LEDGER_URL);
    assert.equal(seen[0].headers.accept, "application/vnd.github.raw");
    assert.equal(seen[0].headers.authorization, undefined);
    assert.equal(v.data.counts.pr, 5);
    assert.deepEqual(v.data.agents.map((a) => a.quiet), [false, true]);
    assert.equal(v.data.recent[0].refUrl, "https://github.com/example/example-repo/pull/7");
    assert.equal(v.data.recent[1].refUrl, "https://github.com/example/repo/pull/12");
    assert.ok(env.OAUTH_KV.m.has(LEDGER_CACHE_KEY));
    // Within 10 minutes: served from cache, no second fetch.
    await loadLedger(env, 1_000 + 5 * 60_000);
    assert.equal(seen.length, 1);
    await loadLedger(env, 1_000 + 11 * 60_000);
    assert.equal(seen.length, 2);
  });

  it("reads the ledger-data branch, and main only while that branch does not exist", async () => {
    assert.match(LEDGER_URL, /ref=ledger-data$/);
    assert.match(LEDGER_FALLBACK_URL, /ref=main$/);
    const urls: string[] = [];
    let dataStatus = 200;
    globalThis.fetch = (async (input: unknown) => {
      urls.push(String(input));
      const status = String(input) === LEDGER_URL ? dataStatus : 200;
      return new Response(JSON.stringify(sample), { status });
    }) as typeof fetch;
    assert.equal((await loadLedger(mkEnv(), 1)).state, "ok");
    assert.deepEqual(urls.splice(0), [LEDGER_URL]);
    dataStatus = 404;
    assert.equal((await loadLedger(mkEnv(), 1)).state, "ok");
    assert.deepEqual(urls.splice(0), [LEDGER_URL, LEDGER_FALLBACK_URL]);
    dataStatus = 500; // any other failure must not quietly fall back to old data
    assert.equal((await loadLedger(mkEnv(), 1)).state, "error");
    assert.deepEqual(urls, [LEDGER_URL]);
  });

  it("404 is a calm not-published state", async () => {
    mockFetch(404, { message: "Not Found" });
    const v = await loadLedger(mkEnv(), 1);
    assert.equal(v.state, "not_published");
    assert.equal((v as { message: string }).message, LEDGER_NOT_PUBLISHED_MESSAGE);
    assert.match(LEDGER_NOT_PUBLISHED_MESSAGE, /system-ledger/);
  });

  it("upstream failure never throws; stale copy is served when one exists", async () => {
    mockFetch(500, "boom");
    const env = mkEnv();
    const bad = await loadLedger(env, 1);
    assert.equal(bad.state, "error");
    mockFetch(200, sample);
    await loadLedger(env, 10);
    mockFetch(502, "bad gateway");
    const stale = await loadLedger(env, 10 + 11 * 60_000);
    assert.equal(stale.state, "ok");
    assert.equal((stale as { stale?: boolean }).stale, true);
    globalThis.fetch = (async () => {
      throw new Error("network down");
    }) as typeof fetch;
    assert.equal((await loadLedger(mkEnv(), 1)).state, "error");
    mockFetch(200, "not json {");
    assert.equal((await loadLedger(mkEnv(), 1)).state, "error");
    mockFetch(200, "[1,2]");
    assert.equal((await loadLedger(mkEnv(), 1)).state, "error");
  });

  it("keeps each item's kind, and says null when the file has none", () => {
    const row = { agent: "a", title: "ok", date: "2026-12-02" };
    const d = validateLedger({ recent: [{ ...row, kind: "pr" }, row, { ...row, kind: 7 }] });
    assert.deepEqual(d?.recent.map((r) => r.kind), ["pr", null, null]);
  });

  it("drops malformed rows, bounds strings and caps arrays", () => {
    const long = "x".repeat(5000);
    const d = validateLedger({
      generatedAt: "not a date",
      counts: { total: "7", pr: -3, push: 2 },
      agents: [null, 5, { status: "active" }, { id: long, status: long, lastWork: "bad", n7: "x", n30: 3 }, ...Array.from({ length: 300 }, (_, i) => ({ id: `a${i}`, n7: 1, n30: 1 }))],
      unregistered: ["ok", 7, null, { id: "obj" }, ...Array.from({ length: 300 }, (_, i) => `u${i}`)],
      recent: [{ title: "no agent", date: "2026-12-01" }, { agent: "a", title: "bad date", date: "nope" }, { agent: "a", title: "t\u0000\u001fx", date: "2026-12-01", ref: "javascript:alert(1)" }, ...Array.from({ length: 100 }, () => ({ agent: "a", title: "ok", date: "2026-12-02" }))],
    });
    assert.ok(d);
    assert.equal(d.generatedAt, null);
    assert.equal(d.counts.total, 0);
    assert.equal(d.counts.pr, 0);
    assert.equal(d.counts.push, 2);
    assert.equal(d.agents.length, 100);
    assert.equal(d.agents[0].id.length, 80);
    assert.equal(d.agents[0].lastWork, null);
    assert.equal(d.agents[0].quiet, true);
    assert.equal(d.unregistered.length, 100);
    assert.deepEqual(d.unregistered.slice(0, 2), ["ok", "obj"]);
    assert.equal(d.recent.length, 40);
    assert.equal(d.recent[0].title, "t  x");
    assert.equal(d.recent[0].refUrl, null);
    assert.equal(validateLedger("nope"), null);
    assert.equal(validateLedger(null), null);
  });

  it("only links https URLs and PR refs", () => {
    assert.equal(refToUrl("javascript:alert(1)", ""), null);
    assert.equal(refToUrl("http://example.com/x", ""), null);
    assert.equal(refToUrl("https://user:pw@example.com/x", ""), null);
    assert.equal(refToUrl("https://example.com/x", ""), "https://example.com/x");
    assert.equal(refToUrl("#5", "agent-estate"), "https://github.com/BigSimmo/agent-estate/pull/5");
    assert.equal(refToUrl("#5", "not a repo!"), null);
    assert.equal(refToUrl("abc123", "x"), null);
  });

  it("sends the ledger token when configured, never the rules token, else none", async () => {
    let seen = mockFetch(200, sample);
    await loadLedger(mkEnv({ GITHUB_LEDGER_READ_TOKEN: "synthetic-ledger-token" }), 1);
    assert.equal(seen[0].headers.authorization, "Bearer synthetic-ledger-token");
    seen = mockFetch(200, sample);
    await loadLedger(mkEnv({ SS_GITHUB_LEDGER_READ_TOKEN: { get: async () => "synthetic-store-token" } }), 1);
    assert.equal(seen[0].headers.authorization, "Bearer synthetic-store-token");
    seen = mockFetch(200, sample);
    await loadLedger(mkEnv({ GITHUB_RULES_READ_TOKEN: "synthetic-rules-token" }), 1);
    assert.equal(seen[0].headers.authorization, undefined);
    seen = mockFetch(200, sample);
    await loadLedger(mkEnv(), 1);
    assert.equal(seen[0].headers.authorization, undefined);
  });

  it("is routed on the hub host and the page renders ledger text without innerHTML", () => {
    assert.equal(hubHostRouteAllowed("GET", "/hub-api/ledger"), true);
    assert.equal(hubHostRouteAllowed("POST", "/hub-api/ledger"), false);
    const start = HUB_JS.indexOf("function ledger()");
    const end = HUB_JS.indexOf("/* ===== hub v3", start);
    assert.ok(start > 0 && end > start);
    const body = HUB_JS.slice(start, end);
    assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML/.test(body));
    assert.match(body, /t:r\.title/);
    assert.match(body, /noopener noreferrer/);
    assert.match(HUB_JS, /\['ledger','Ledger'/);
    assert.match(HUB_JS, /\/hub-api\/ledger/);
  });

  it("applies the change-feed patient-number and secret hiding to ledger text", () => {
    const token = "ghp_" + "A".repeat(36);
    const view = validateLedger({
      agents: [{ id: "codex", status: "active", lastWork: "2026-12-20T00:00:00Z", n7: 1, n30: 2 }],
      recent: [
        { date: "2026-12-20T01:00:00Z", agent: "codex", where: "agent-estate", ref: "", title: "Patient: Avery Example MRN: 1234567 follow-up" },
        { date: "2026-12-20T02:00:00Z", agent: "codex", where: "agent-estate", ref: "", title: `rotate Authorization: Bearer ${token}` },
      ],
    });
    assert.ok(view);
    assert.equal(view.recent.length, 2);
    assert.equal(view.recent[0].title, "Patient: Avery Example MRN: [patient number hidden] follow-up");
    assert.ok(!JSON.stringify(view).includes("1234567"));
    assert.ok(!JSON.stringify(view).includes(token));
  });
});
