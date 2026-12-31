// Regression tests for the hub search, Needs-you list and daily library test. Made-up data only.
import { LIBRARY_CORRECTED_KEY } from "../src/libraryHides.ts";
import { withLibraryHides } from "./libraryHidesFixture.ts";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { buildAgentBrief } from "../src/agentBrief.ts";
import { buildHubSummary } from "../src/hub.ts";
import { buildNeedsYou, needsSnapshot, pendingPrompts } from "../src/hubPanels.ts";
import { runLibraryDaily, LIBRARY_DAILY_KEY } from "../src/libraryDaily.ts";
import { PAPERCLIP_CACHE_KEY, refreshPaperclipIssueCacheIfDue } from "../src/paperclipIssueCache.ts";
import { buildCloudSearchAdapters, runSearchEverywhere } from "../src/searchEverywhere.ts";
import type { Env } from "../src/types.ts";

const SA_KEY = JSON.stringify({
  client_email: "search@example.test",
  private_key: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }),
});
const ROOT = "1zPC7wt0BMqbJRE-SekxEaxUrNMnS_ckq";
const SHORTCUT = "application/vnd.google-apps.shortcut";
const kv = (seed: Record<string, string> = {}) => {
  const m = new Map(Object.entries(seed));
  return { get: async (k: string) => m.get(k) ?? null, put: async (k: string, v: string) => void m.set(k, v), delete: async (k: string) => void m.delete(k), list: async () => ({ keys: [], list_complete: true, cursor: "" }) };
};
const env = (seed?: Record<string, string>, indexVersion?: string) => ({ OAUTH_KV: withLibraryHides(kv(seed)), ...(indexVersion ? { LIBRARY_INDEX_VERSION: indexVersion } : {}), HUB_STATE: { idFromName: () => "primary", get: () => ({ recentStop: async () => null }) }, MAIL_MCP_URL: "https://pc.example.test", MAIL_MCP_TOKEN: "pc-test", NOTION_SEARCH_TOKEN: "notion-test", DRIVE_SEARCH_SA_KEY: SA_KEY }) as unknown as Env;
const file = (name: string, extra: object = {}) => ({ id: `id-${name.length}`, name, parents: [ROOT], modifiedTime: "2026-12-20T00:00:00Z", webViewLink: "https://drive.google.com/file/d/x/view", mimeType: "text/plain", ...extra });

type Reply = () => Response | Promise<Response>;
async function search(w: { pc?: Reply; files?: Array<Record<string, any>>; page?: (token: string | null) => object; kv?: Record<string, string>; indexVersion?: string }, sources = ["drive"]) {
  const direct: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("https://pc.example.test/")) return (w.pc ?? (() => new Response(null, { status: 530 })))();
    direct.push(url);
    if (url.startsWith("https://oauth2.")) return Response.json({ access_token: "drive-test" });
    if (url.startsWith("https://api.notion.com/")) return Response.json({ results: [] });
    const p = new URL(url).searchParams, q = p.get("q") ?? "";
    if (q.startsWith("mimeType =")) return Response.json({ files: [] });
    if (w.page) return Response.json(w.page(p.get("pageToken")));
    // As Google does: a mimeType clause removes that type.
    return Response.json({ files: (w.files ?? []).filter((f) => !q.includes(`mimeType != '${f.mimeType}'`)) });
  }) as typeof fetch;
  try {
    const e = env(w.kv, w.indexVersion);
    const out = await runSearchEverywhere(e, { query: "lithium", sources }, { client: "dot-search", audit: () => {}, ...buildCloudSearchAdapters(e) });
    return { out, direct, titles: out.results.map((r) => r.title) };
  } finally { globalThis.fetch = real; }
}

const NOW = Date.parse("2026-01-02T00:00:00Z");
const MIN = 60_000;
const cacheAt = (built_at: number) => ({
  built_at, count: 1, withheld: 0, truncated: false,
  issues: [{ id: "u1", identifier: "JOSA-1", title: "t", snippet: "", text: "", status: "todo", owner_waiting: true }],
  approvals: { known: true, fetched_at: built_at, items: [] },
});
const checkin = (n: number) => ({ agent: `host-${n}`, kind: "agent", observed: "stale", age_min: 90, interval_min: 30, last_seen_at: "2026-01-01T22:30:00Z", note: null }) as any;
const needs = (stale: number) => {
  const snap = needsSnapshot(cacheAt(NOW - 60 * MIN), NOW);
  return buildNeedsYou({ checkins: Array.from({ length: stale }, (_, n) => checkin(n)), backupAgeHours: 1, estopStopped: false, ...snap, prompts: pendingPrompts(snap.approvals, NOW) });
};

const libraryEnv = (searchFn: (p: any) => Promise<unknown>) => {
  const rows: any[] = [];
  const stmt = (sql: string, args: any[] = []): any => ({ bind: (...a: any[]) => stmt(sql, a), run: async () => { if (/INSERT INTO agent_checkins/.test(sql)) rows.push({ status: args[5], note: args[6] }); return { success: true }; }, first: async () => null, all: async () => ({ results: [] }) });
  const store = kv();
  return {
    rows,
    env: { OPS_DB: { prepare: (s: string) => stmt(s), batch: async () => [], exec: async () => {} }, OAUTH_KV: withLibraryHides({ ...store, get: async (k: string) => (k === LIBRARY_DAILY_KEY ? { query: "quokka garden", title: "Quokka Guide" } : null) }), HUB_STATE: { idFromName: () => "primary", get: () => ({ recentStop: async () => null }) }, PUBLIC_RAG_SEARCH: {}, GATEWAY_READS: { searchPublicCanary: searchFn } } as unknown as Env,
  };
};
const hit = { state: "ok", items: [{ key: "k", title: "Quokka Guide", metadata: { title: "Quokka Guide", privacy_bucket: "BUCKET_1_PUBLIC_LITERATURE_COLAB_OK", phi_flags: 0 } }] };

describe("hub search, Needs-you and library: main faults", () => {
  it("a Drive shortcut does not show a file from outside the allowed folder", async () => {
    const { titles } = await search({ files: [file("Lithium.pdf"), file("Lithium private letter.pdf", { mimeType: SHORTCUT, shortcutDetails: { targetId: "outside" } })] });
    assert.deepEqual(titles, ["Lithium.pdf"]);
  });

  it("a hidden flowchart saved with a date in front stays hidden", async () => {
    const { titles } = await search({ files: [file("Lithium.pdf"), file("2026-12-20_depression-algorithm.pdf"), file("2026-12-20_mdd-episode-algorithm.pdf"), file("20261220 Depression Algorithm.pdf")] });
    assert.deepEqual(titles, ["Lithium.pdf"]);
  });

  it("the notice that waiting items are unknown is not cut off by quiet hosts (agent brief, 10 rows)", async () => {
    const n = needs(10);
    const summary = await buildHubSummary({ OAUTH_KV: kv() } as unknown as Env, NOW);
    const brief = buildAgentBrief({ ...summary, needs_you: n } as any, { ok: true, problems: [] } as any);
    assert.ok(brief.needs_you.items.some((i) => i.title === "Tasks waiting on you: unknown"), JSON.stringify(brief.needs_you.items.map((i) => i.title)));
  });
  it("the same on the home page, which shows 12 rows", () => {
    assert.ok(needs(12).items.slice(0, 12).some((i) => i.id === "waiting-unknown"));
  });

  it("the daily library test asks for a live search, not a cached reply", async () => {
    // The Gateway contract test asserts cache.enabled=false on the actual index call.
    let calls = 0, broken = false;
    const t = libraryEnv(async (p) => {
      calls++;
      assert.deepEqual(p, { query: "quokka garden" });
      if (broken) throw new Error("index down");
      return hit;
    });
    await runLibraryDaily(t.env, NOW);
    broken = true;
    await runLibraryDaily(t.env, NOW + 24 * 60 * MIN);
    assert.deepEqual(t.rows.map((r) => r.status), ["ok", "fail"]);
    assert.equal(calls, 3);
  });
});

describe("hub search, Needs-you and library: smaller faults", () => {
  it("a hidden flowchart stays hidden when the PC answers", async () => {
    const pc = () => Response.json({ results: [{ source: "drive", title: "Depression_Algorithm.pdf", snippet: "made-up preview" }], sources: { drive: { status: "ok" } } });
    assert.deepEqual((await search({ pc })).titles, []);
  });
  it("once the library is corrected, its file shows again on both routes, but an old text copy of it does not", async () => {
    const names = ["Depression_Algorithm.pdf", "2026-12-20_mdd-episode-algorithm.md", "Depression_Algorithm.mmd", "Depression_Algorithm tables.xlsx"];
    const made = ["document_reader.pdf", "document_editable.docx"].map((title) => ({ source: "drive", title, path: `library/Depression_Algorithm/${title}`, snippet: "made-up preview" }));
    const pc = () => Response.json({ results: [...made, ...names.map((title) => ({ source: "drive", title, snippet: "made-up preview" }))], sources: { drive: { status: "ok" } } });
    const marked = { [LIBRARY_CORRECTED_KEY]: JSON.stringify({ covers: "none", version: "v" }) };
    const shown = await search({ pc, kv: marked, indexVersion: "v" });
    assert.deepEqual(shown.titles, [names[0]]);
    assert.equal(shown.out.results[0]!.snippet, "");
    assert.deepEqual((await search({ files: names.map((name) => file(name)), kv: marked, indexVersion: "v" })).titles, [names[0]]);
    assert.deepEqual((await search({ pc, kv: marked })).titles, []);
    assert.deepEqual((await search({ pc, kv: { [LIBRARY_CORRECTED_KEY]: "{" }, indexVersion: "v" })).titles, []);
  });
  it("one failed library search is tried again before it pages", async () => {
    let calls = 0;
    const t = libraryEnv(async () => { calls += 1; if (calls === 1) throw new Error("blip"); return hit; });
    await runLibraryDaily(t.env, NOW);
    assert.equal(t.rows.at(-1).status, "ok");
  });
  it("one missed Paperclip rebuild does not blank the waiting list", async () => {
    const store = kv({ [PAPERCLIP_CACHE_KEY]: JSON.stringify(cacheAt(NOW)) });
    const e = { OAUTH_KV: store, PAPERCLIP_PUBLIC_URL: "https://p.example.test", PAPERCLIP_COMPANY_ID: "c", PAPERCLIP_API_KEY: "k", PAPERCLIP_SERVICE: { fetch: async () => new Response(null, { status: 502 }) } } as unknown as Env;
    // The 10-minute run starts a moment early, so it is skipped; the 15-minute run is the one that fails.
    assert.equal(await refreshPaperclipIssueCacheIfDue(e, NOW + 10 * MIN - 200), "fresh");
    await assert.rejects(refreshPaperclipIssueCacheIfDue(e, NOW + 15 * MIN));
    // The next rebuild starts at 20 minutes and takes a little while.
    const held = JSON.parse((await store.get(PAPERCLIP_CACHE_KEY))!);
    assert.equal(needsSnapshot(held, NOW + 20 * MIN + 20_000).issuesKnown, true);
  });
  it("an empty first Drive page with more to come is not reported as no matches", async () => {
    const { out } = await search({ page: (token) => (token ? { files: [file("Lithium.pdf")] } : { files: [], nextPageToken: "n" }) });
    assert.notDeepEqual(out.sources.drive, { status: "ok", count: 0 });
  });
  it("a PC that drops the line after the headers counts as down", async () => {
    const pc = () => new Response(new ReadableStream({ start(c) { c.error(new TypeError("connection lost")); } }), { status: 200 });
    assert.equal((await search({ pc, files: [file("Lithium.pdf")] })).out.sources.drive.status, "ok");
  });
});

describe("hub search: limits that must hold", () => {
  it("Drive drops extra parents, missing parents, outside roots", async () => {
    const { titles } = await search({ files: [file("two", { parents: [ROOT, "other"] }), file("shared drive", { parents: ["0Ashared"] }), file("none", { parents: undefined }), file("ok")] });
    assert.deepEqual(titles, ["ok"]);
  });
  it("no key, query or upstream text in any failure", async () => {
    for (const page of [() => { throw new TypeError("https://www.googleapis.com/?q=lithium SECRET-TEXT"); }, () => ({ error: { message: "SECRET-TEXT lithium" }, files: "x" })]) {
      const { out } = await search({ page: page as any });
      assert.ok(!/SECRET-TEXT|lithium|drive-test|PRIVATE KEY/.test(JSON.stringify(out)));
    }
  });
  it("emergency stop and own failures stay above the unknown notice", () => {
    const n = buildNeedsYou({ checkins: [{ ...checkin(1), observed: "fail" }], backupAgeHours: 1, estopStopped: true, ...needsSnapshot(null, NOW) });
    assert.deepEqual(n.items.slice(0, 2).map((i) => i.kind), ["estop", "fault"]);
  });
});
