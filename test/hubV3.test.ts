import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { observeCheckin, validateCheckin, buildHubV3, handleDocPost, handleRuleResultsPost, hubHostRouteAllowed, renderHubHtml } from "../src/hub.ts";
import {
  buildRulesReport, entriesFromTree, familyForPath, familyForReportedKey, isRulesTrackedAgent, loadRulesReport, reconcileRuleDrift, recordRuleResults,
  refreshRulesSource, repairsFromIssues, sameFingerprint, setManualTick, validateRuleResults, readSourceMeta, rulesDb,
} from "../src/hubRules.ts";
import { buildDocsReport, checkDocsOverdue, hasOpenOverdueTask, upsertDoc, validateDoc, DOCS_TASK_KV_KEY } from "../src/hubDocs.ts";
import * as hubExtras from "../src/hubExtras.ts";
import { openThreads } from "../src/hubExtras.ts";
import { IMPACTS, impactFor } from "../src/impacts.ts";
import { HUB_JS } from "../src/hubPage.ts";
import type { Env } from "../src/types.ts";

function createMemoryD1(): D1Database {
  const db = new DatabaseSync(":memory:");
  const makePrepared = (sql: string) => {
    let params: unknown[] = [];
    const stmtObj = {
      bind(...args: unknown[]) {
        params = args;
        return stmtObj;
      },
      async run() {
        const res = db.prepare(sql).run(...(params as []));
        return { success: true, meta: { changes: Number(res.changes) } };
      },
      async all<T = Record<string, unknown>>() {
        const rows = db.prepare(sql).all(...(params as [])) as T[];
        return { success: true, results: rows, meta: {} };
      },
      async first<T = Record<string, unknown>>() {
        const row = db.prepare(sql).get(...(params as [])) as T | undefined;
        return row ?? null;
      },
      async raw() {
        return [];
      },
    };
    return stmtObj;
  };
  return {
    prepare(sql: string) {
      return makePrepared(sql);
    },
    async batch(stmts: Array<{ run(): Promise<unknown> }>) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
    async exec(sql: string) {
      db.exec(sql);
      return { count: 1, duration: 1 };
    },
  } as unknown as D1Database;
}



function kv() {
  const m = new Map<string, string>();
  return { get: async (k: string) => m.get(k) ?? null, put: async (k: string, v: string) => void m.set(k, v), delete: async (k: string) => void m.delete(k), m } as unknown as KVNamespace & { m: Map<string, string> };
}
const mkEnv = (extra: Record<string, unknown> = {}) => ({ OPS_DB: createMemoryD1(), OAUTH_KV: kv(), ...extra }) as unknown as Env;
const NOW = Date.parse("2026-12-19T08:00:00Z");
const view = (body: Record<string, unknown>) => observeCheckin({ ...validateCheckin(body), first_seen_at: "2026-12-19T00:00:00Z", last_seen_at: "2026-12-19T07:59:00Z" }, NOW);
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

describe("rules families", () => {
  it("sorts files into the agreed families", () => {
    assert.equal(familyForPath("core.md")?.id, "core");
    assert.equal(familyForPath("permissions-matrix.json")?.id, "decisions");
    assert.equal(familyForPath("hardstops.mjs")?.id, "guards");
    assert.equal(familyForPath("pc-shell-gate.mjs")?.id, "guards");
    assert.equal(familyForPath("cloud-origin-shell-guard.mjs")?.id, "guards");
    assert.equal(familyForPath("hooks-src/x.mjs")?.id, "guards");
    assert.equal(familyForPath("hermes-profile.md")?.id, "agent_files");
    assert.equal(familyForPath("skills/foo/SKILL.md")?.id, "skills");
    assert.equal(familyForPath("adapter-manifest.json")?.id, "tool_settings");
    assert.equal(familyForPath("registry/rules.json")?.id, "registry");
    assert.equal(familyForPath("registry/projects/psychsift.json")?.id, "project_rules");
    assert.equal(familyForPath("random-notes.txt"), null);
    assert.equal(familyForReportedKey("instr-claude-code")?.id, "agent_files");
  });
  it("keeps only blobs in a known family and skips archives and tests", () => {
    const e = entriesFromTree([
      { path: "core.md", type: "blob", sha: SHA_A },
      { path: "archive/old/core.md", type: "blob", sha: SHA_A },
      { path: "test-hardstops.mjs", type: "blob", sha: SHA_A },
      { path: "skills", type: "tree", sha: SHA_A },
      { path: "hardstops.py", type: "blob", sha: "zz" },
      { path: "hardstops.mjs", type: "blob", sha: SHA_B },
    ]);
    assert.deepEqual(e.map((x) => x.path), ["core.md", "hardstops.mjs"]);
  });
  it("matches short and full fingerprints by prefix only", () => {
    assert.equal(sameFingerprint("aaaaaaa", SHA_A), true);
    assert.equal(sameFingerprint("aaaaaab", SHA_A), false);
    assert.equal(sameFingerprint("aaa", SHA_A), false);
  });
});

describe("rules report: four checks", () => {
  const source = { state: "ok" as const, version: "abc1234", fetched_at: "2026-12-19T07:50:00Z", error: null, truncated: false };
  const entries = [
    { path: "core.md", sha: SHA_A, family: "core" as const },
    { path: "hardstops.mjs", sha: SHA_B, family: "guards" as const },
  ];
  const checkins = [
    view({ agent: "claude-code", rules: { "core.md": "aaaaaaa", "hardstops.mjs": "bbbbbbb", "instr-claude-code": "ccccccc" } }),
    view({ agent: "codex", rules: { "core.md": "1111111" } }),
    view({ agent: "ward-hermes" }),
  ];
  const results = [
    { agent: "claude-code", file: "hardstops.mjs", chk: "working", result: "pass", at: "2026-12-19T06:00:00Z" },
    { agent: "claude-code", file: "core.md", chk: "consistent", result: "fail", at: "2026-12-19T06:00:00Z" },
  ];
  const r = buildRulesReport({ checkins, source, entries, results, drift: [{ agent: "codex", file: "core.md", since: "2026-12-18T08:00:00Z" }], manual: [{ key: "claude-prefs", label: "Claude preferences", ticked_at: null }], repairs: new Map([["codex", "JOSA-1"]]) }, NOW);
  const fam = (id: string) => r.families.find((f) => f.id === id)!;

  it("scores present, current, working, consistent per agent", () => {
    const core = fam("core").files[0];
    const cc = core.agents.find((a) => a.agent === "claude-code")!;
    assert.deepEqual([cc.present, cc.current, cc.working, cc.consistent], [true, "pass", "na", "fail"]);
    const codex = core.agents.find((a) => a.agent === "codex")!;
    assert.equal(codex.current, "fail");
    assert.equal(codex.differs_since, "2026-12-18T08:00:00Z");
    assert.equal(codex.repair, "JOSA-1");
    const guard = fam("guards").files[0];
    assert.equal(guard.agents.find((a) => a.agent === "claude-code")!.working, "pass");
    const missing = guard.agents.find((a) => a.agent === "codex")!;
    assert.equal(missing.present, false);
  });
  it("lists agent-reported files that are not in GitHub and skips agents with no hashes", () => {
    const instr = fam("agent_files").files.find((f) => f.path === "instr-claude-code")!;
    assert.equal(instr.sha, null);
    assert.equal(instr.agents.length, 1);
    assert.ok(!fam("core").files[0].agents.some((a) => a.agent === "ward-hermes"));
  });
  it("is not ok while something differs, and counts the open manual tick", () => {
    assert.equal(r.ok, false);
    assert.ok(r.totals.problems >= 3);
    assert.equal(fam("josh_prefs").problems, 1);
  });
  it("marks old results stale", () => {
    const old = buildRulesReport({ checkins, source, entries, results: [{ agent: "claude-code", file: "hardstops.mjs", chk: "working", result: "pass", at: "2026-12-10T00:00:00Z" }], drift: [], manual: [], repairs: new Map() }, NOW);
    assert.equal(old.families.find((f) => f.id === "guards")!.files[0].agents.find((a) => a.agent === "claude-code")!.working, "stale");
  });
  it("finds repairs from open Paperclip titles only", () => {
    const m = repairsFromIssues([{ identifier: "JOSA-5", title: "[rules-drift:Codex] re-sync", status: "in_progress" }, { identifier: "JOSA-6", title: "[rules-drift:hermes] x", status: "done" }]);
    assert.equal(m.get("codex"), "JOSA-5");
    assert.equal(m.has("hermes"), false);
  });
  it("excludes timers, hosts, parked agents, and joshmail in buildRulesReport while enforcing active coding agents", () => {
    assert.equal(isRulesTrackedAgent(view({ agent: "codex", kind: "agent" })), true);
    assert.equal(isRulesTrackedAgent(view({ agent: "dot", kind: "agent" })), true);
    assert.equal(isRulesTrackedAgent(view({ agent: "antigravity", kind: "agent" })), false);
    assert.equal(isRulesTrackedAgent(view({ agent: "grokbot", kind: "agent" })), false);
    assert.equal(isRulesTrackedAgent(view({ agent: "joshmail", kind: "agent" })), false);
    assert.equal(isRulesTrackedAgent(view({ agent: "b2-gate", kind: "timer" })), false);
    assert.equal(isRulesTrackedAgent(view({ agent: "pc-health-metrics", kind: "host" })), false);

    const alignedRules = { "core.md": "aaaaaaa" };
    const clean = buildRulesReport({
      checkins: [
        view({ agent: "codex", kind: "agent", rules: alignedRules }),
        view({ agent: "claude-cli", kind: "agent", rules: alignedRules }),
        view({ agent: "dot", kind: "agent", rules: alignedRules }),
        view({ agent: "antigravity", kind: "agent" }),
        view({ agent: "grokbot", kind: "agent" }),
        view({ agent: "joshmail", kind: "agent" }),
        view({ agent: "b2-gate", kind: "timer" }),
        view({ agent: "library-cloud-sync", kind: "timer" }),
        view({ agent: "pc-health-metrics", kind: "host" }),
        view({ agent: "windows-pc", kind: "host" }),
      ],
      source,
      entries: [{ path: "core.md", sha: SHA_A, family: "core" as const }],
      results: [],
      drift: [],
      manual: [],
      repairs: new Map(),
    }, NOW);
    assert.equal(clean.ok, true);
    assert.equal(clean.totals.agents, 3);
    assert.deepEqual(clean.families.find((f) => f.id === "core")!.files[0].agents.map((a) => a.agent), ["codex", "claude-cli", "dot"]);

    const broken = buildRulesReport({
      checkins: [
        view({ agent: "codex", kind: "agent", rules: { "core.md": "1111111" } }),
        view({ agent: "antigravity", kind: "agent" }),
      ],
      source,
      entries: [{ path: "core.md", sha: SHA_A, family: "core" as const }],
      results: [],
      drift: [],
      manual: [],
      repairs: new Map(),
    }, NOW);
    assert.equal(broken.ok, false);
    assert.equal(broken.totals.problems, 1);
  });
});

describe("GitHub source pull", () => {
  it("says waiting and calls nothing when no token is bound", async () => {
    let called = false;
    globalThis.fetch = (async () => { called = true; return new Response("x"); }) as typeof fetch;
    const e = mkEnv();
    const m = await refreshRulesSource(e, { force: true });
    assert.equal(m.state, "waiting");
    assert.equal(called, false);
    assert.equal((await readSourceMeta(e)).state, "waiting");
  });
  it("pulls the tree with the token, stores blob shas, and keeps the old copy on failure", async () => {
    const e = mkEnv({ GITHUB_RULES_READ_TOKEN: "tok" });
    const auth: string[] = [];
    const ok = (async (url: string, init: RequestInit) => {
      auth.push(String((init.headers as Record<string, string>).authorization));
      if (String(url).includes("/commits/")) return new Response("1234567890abcdef1234567890abcdef12345678");
      return Response.json({ tree: [{ path: "core.md", type: "blob", sha: SHA_A }, { path: "hardstops.mjs", type: "blob", sha: SHA_B }] });
    }) as unknown as typeof fetch;
    const m = await refreshRulesSource(e, { force: true, fetchImpl: ok, nowMs: NOW });
    assert.equal(m.state, "ok");
    assert.equal(m.version, "1234567");
    assert.ok(auth.every((a) => a === "Bearer tok"));
    const bad = (async () => new Response("no", { status: 403 })) as unknown as typeof fetch;
    const m2 = await refreshRulesSource(e, { force: true, fetchImpl: bad, nowMs: NOW + 1000 });
    assert.equal(m2.state, "error");
    const rows = await (await rulesDb(e))!.prepare("SELECT path FROM rule_source").all();
    assert.equal(rows.results.length, 2);
  });
  it("throttles the pull", async () => {
    const e = mkEnv({ GITHUB_RULES_READ_TOKEN: "tok" });
    let n = 0;
    const f = (async (url: string) => { n++; return String(url).includes("/commits/") ? new Response("1234567890abcdef1234567890abcdef12345678") : Response.json({ tree: [{ path: "core.md", type: "blob", sha: SHA_A }] }); }) as unknown as typeof fetch;
    await refreshRulesSource(e, { fetchImpl: f, nowMs: NOW });
    await refreshRulesSource(e, { fetchImpl: f, nowMs: NOW + 60000 });
    assert.equal(n, 2);
  });
});

describe("rule results, drift and report loading", () => {
  it("validates results, refuses bad input and hides a patient number in the detail", () => {
    assert.throws(() => validateRuleResults({ agent: "a", check: "present", results: { "x.md": "pass" } }), /invalid_check/);
    assert.throws(() => validateRuleResults({ agent: "a", check: "working", results: { "x.md": "maybe" } }), /invalid_results/);
    const hidden = validateRuleResults({ agent: "a", check: "working", results: { "x.md": "pass" }, detail: "Jane Citizen UMRN A1234567" });
    assert.equal(hidden.detail, "Jane Citizen UMRN [patient number hidden]");
    assert.ok(!JSON.stringify(hidden).includes("A1234567"));
  });
  it("records results, tracks drift start across cycles and clears it when aligned", async () => {
    const e = mkEnv({ GITHUB_RULES_READ_TOKEN: "tok" });
    const f = (async (url: string) => String(url).includes("/commits/") ? new Response("1234567890abcdef1234567890abcdef12345678") : Response.json({ tree: [{ path: "core.md", type: "blob", sha: SHA_A }] })) as unknown as typeof fetch;
    await refreshRulesSource(e, { fetchImpl: f, nowMs: NOW });
    await recordRuleResults(e, validateRuleResults({ agent: "codex", check: "consistent", results: { "core.md": "pass" } }), NOW);
    const differing = [view({ agent: "codex", rules: { "core.md": "1111111" } })];
    await reconcileRuleDrift(e, differing, NOW);
    await reconcileRuleDrift(e, differing, NOW + 3600000);
    const rep = await loadRulesReport(e, differing, new Map(), NOW + 3600000);
    const row = rep.families.find((x) => x.id === "core")!.files[0].agents[0];
    assert.equal(row.current, "fail");
    assert.equal(row.differs_since, new Date(NOW).toISOString());
    assert.equal(row.consistent, "pass");
    await reconcileRuleDrift(e, [view({ agent: "codex", rules: { "core.md": "aaaaaaa" } })], NOW + 7200000);
    const rep2 = await loadRulesReport(e, [view({ agent: "codex", rules: { "core.md": "aaaaaaa" } })], new Map(), NOW + 7200000);
    assert.equal(rep2.families.find((x) => x.id === "core")!.files[0].agents[0].differs_since, null);

    // Non-agent kinds, parked agents, and joshmail never enter rule_drift even with empty/differing rules_json
    const ignored = await reconcileRuleDrift(e, [
      view({ agent: "codex", rules: { "core.md": "aaaaaaa" } }),
      view({ agent: "antigravity", rules: { "core.md": "1111111" } }),
      view({ agent: "grokbot", rules: { "core.md": "1111111" } }),
      view({ agent: "joshmail", rules: { "core.md": "1111111" } }),
      view({ agent: "b2-gate", kind: "timer", rules: { "core.md": "1111111" } }),
      view({ agent: "pc-health-metrics", kind: "host", rules: { "core.md": "1111111" } }),
    ], NOW + 7200000);
    assert.equal(ignored.differing, 0);
  });
  it("skips reconcileRuleDrift without deleting rule_drift on null checkins, missing DB, or empty source, and fails closed when buildRulesReport has no entries", async () => {
    const e = mkEnv({ GITHUB_RULES_READ_TOKEN: "tok" });
    const f = (async (url: string) => String(url).includes("/commits/") ? new Response("1234567890abcdef1234567890abcdef12345678") : Response.json({ tree: [{ path: "core.md", type: "blob", sha: SHA_A }] })) as unknown as typeof fetch;
    await refreshRulesSource(e, { fetchImpl: f, nowMs: NOW });
    const differing = [view({ agent: "codex", rules: { "core.md": "1111111" } })];
    const seeded = await reconcileRuleDrift(e, differing, NOW);
    assert.deepEqual(seeded, { differing: 1 });

    const skippedNull = await reconcileRuleDrift(e, null, NOW + 1000);
    assert.deepEqual(skippedNull, { differing: 0, skipped: "checkins_unavailable" });
    const rowsAfterNull = await (await rulesDb(e))!.prepare("SELECT agent, file FROM rule_drift").all();
    assert.equal(rowsAfterNull.results.length, 1);

    const noDb = { OAUTH_KV: kv() } as unknown as Env;
    assert.deepEqual(await reconcileRuleDrift(noDb, [], NOW), { differing: 0, skipped: "db_unavailable" });

    const emptySourceEnv = mkEnv();
    assert.deepEqual(await reconcileRuleDrift(emptySourceEnv, differing, NOW), { differing: 0, skipped: "missing_source" });

    const emptyReport = buildRulesReport({
      checkins: [view({ agent: "codex", kind: "agent", rules: { "core.md": "aaaaaaa" } })],
      source: { state: "ok", version: "abc1234", fetched_at: "2026-12-19T07:50:00Z", error: null, truncated: false },
      entries: [],
      results: [],
      drift: [],
      manual: [],
      repairs: new Map(),
    }, NOW);
    assert.equal(emptyReport.ok, false);
  });
  it("stores a manual tick", async () => {
    const e = mkEnv();
    await setManualTick(e, "claude-prefs", "Claude preferences", true, NOW);
    const rep = await loadRulesReport(e, [], new Map(), NOW);
    assert.equal(rep.families.find((f) => f.id === "josh_prefs")!.items![0].ticked_at, new Date(NOW).toISOString());
  });
  it("route handler records results", async () => {
    const e = mkEnv();
    const res = await handleRuleResultsPost(new Request("https://x/api/rules-check", { method: "POST", body: JSON.stringify({ agent: "codex", check: "working", results: { "hardstops.mjs": "pass" } }) }), e);
    assert.equal(res.status, 200);
  });
});

describe("docs shelves", () => {
  const doc = { id: "rules-readme", shelf: "github", title: "ai-rules README", owner: "claude-code", review_by: "2026-12-01", last_verified: "2026-11-01" };
  it("validates documents and hides a patient number in a title", () => {
    assert.equal(validateDoc(doc).shelf, "github");
    assert.throws(() => validateDoc({ ...doc, shelf: "dropbox" }), /invalid_shelf/);
    assert.throws(() => validateDoc({ ...doc, review_by: "soon" }), /invalid_review_by/);
    assert.throws(() => validateDoc({ ...doc, link: "http://x.test/a" }), /invalid_link/);
    assert.throws(() => validateDoc({ ...doc, link: "https://x.test/a?token=1" }), /invalid_link/);
    const hidden = validateDoc({ ...doc, title: "Jane Citizen UMRN A1234567" });
    assert.equal(hidden.title, "Jane Citizen UMRN [patient number hidden]");
    assert.ok(!JSON.stringify(hidden).includes("A1234567"));
  });
  it("classifies overdue, due soon and behind-source across six shelves", () => {
    const rep = buildDocsReport(
      [validateDoc(doc), validateDoc({ ...doc, id: "n1", shelf: "notion", review_by: "2026-12-25", source_path: "core.md", source_sha: "bbbbbbb" }), validateDoc({ ...doc, id: "d1", shelf: "drive", review_by: "2027-06-01" })],
      NOW,
      new Map([["core.md", SHA_A]]),
    );
    assert.equal(rep.shelves.length, 6);
    assert.equal(rep.overdue, 1);
    assert.equal(rep.due_soon, 1);
    assert.equal(rep.shelves.find((s) => s.id === "notion")!.docs[0].behind_source, true);
    assert.equal(rep.ok, false);
  });
  it("opens exactly one Paperclip task for overdue docs, then dedupes", async () => {
    const e = mkEnv({ PAPERCLIP_API_KEY: "k", PAPERCLIP_ALERTS_API_KEY: "alerts-k", PAPERCLIP_COMPANY_ID: "c1", PAPERCLIP_PUBLIC_URL: "https://pc.test", HUB_STATE: { idFromName: () => "primary", get: () => ({ recentStop: async () => null }) } });
    await upsertDoc(e, validateDoc(doc), NOW);
    await upsertDoc(e, validateDoc({ ...doc, id: "two" }), NOW);
    const posts: Array<{ url: string; body: string }> = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => { posts.push({ url: String(url), body: String(init.body) }); return Response.json({ identifier: "JOSA-9" }); }) as unknown as typeof fetch;
    assert.equal((await checkDocsOverdue(e, [], NOW)).outcome, "created");
    assert.equal((await checkDocsOverdue(e, [], NOW + 600000)).outcome, "recently_opened");
    assert.equal(posts.length, 1);
    assert.match(posts[0].body, /2 documents/);
    (e.OAUTH_KV as unknown as { m: Map<string, string> }).m.delete(DOCS_TASK_KV_KEY);
    assert.equal((await checkDocsOverdue(e, [{ id: "1", title: "Docs review overdue: 2 documents", snippet: "", text: "", status: "todo" }], NOW + 900000)).outcome, "task_already_open");
    assert.equal(posts.length, 1);
    assert.equal(hasOpenOverdueTask([{ id: "1", title: "Docs review overdue: 1 document", snippet: "", text: "", status: "done" }]), false);
  });
  it("does not open a task when nothing is overdue, and leaves no marker on an HTTP failure", async () => {
    const e = mkEnv({ PAPERCLIP_API_KEY: "k", PAPERCLIP_ALERTS_API_KEY: "alerts-k", PAPERCLIP_COMPANY_ID: "c1", PAPERCLIP_PUBLIC_URL: "https://pc.test", HUB_STATE: { idFromName: () => "primary", get: () => ({ recentStop: async () => null }) } });
    assert.equal((await checkDocsOverdue(e, [], NOW)).outcome, "none_overdue");
    await upsertDoc(e, validateDoc(doc), NOW);
    globalThis.fetch = (async () => new Response("no", { status: 500 })) as unknown as typeof fetch;
    assert.equal((await checkDocsOverdue(e, [], NOW)).outcome, "failed");
    assert.equal(await e.OAUTH_KV!.get(DOCS_TASK_KV_KEY), null);
  });
  it("route handler stores a doc", async () => {
    const e = mkEnv();
    const res = await handleDocPost(new Request("https://x/api/docs", { method: "POST", body: JSON.stringify(doc) }), e);
    assert.equal(res.status, 200);
  });
});

describe("extras and the v3 summary", () => {
  it("populates v3 breaks_if_down from impactFor and removes the old hubExtras map", async () => {
    const v3 = await buildHubV3(mkEnv(), NOW);
    const byMatch = new Map(v3.breaks_if_down.map((b) => [b.match, b.breaks]));
    assert.equal(byMatch.get("paperclip-hub"), impactFor("paperclip-hub"));
    assert.equal(byMatch.get("paperclip-hub"), "Agents can't pick up or report tasks");
    assert.equal(v3.breaks_if_down.length, Object.keys(IMPACTS).length);
    for (const id of Object.keys(IMPACTS)) {
      assert.equal(byMatch.get(id), impactFor(id));
    }
    assert.equal("BREAKS_IF_DOWN" in hubExtras, false);
    assert.equal("breaksIfDown" in hubExtras, false);
  });
  it("returns Impact not recorded yet for an unknown id", () => {
    assert.equal(impactFor("something-new"), "Impact not recorded yet");
  });
  it("lists open threads, blocked first, with owner only when known", () => {
    const t = openThreads([
      { id: "1", identifier: "JOSA-1", title: "a", snippet: "", text: "", status: "in_progress" },
      { id: "2", identifier: "JOSA-2", title: "b", snippet: "", text: "", status: "blocked", assignee: "claude-code" },
      { id: "3", identifier: "JOSA-3", title: "c", snippet: "", text: "", status: "done" },
    ]);
    assert.equal(t.total, 2);
    assert.equal(t.items[0].id, "JOSA-2");
    assert.equal(t.owners_connected, true);
  });
  it("builds v3 with waiting source, empty docs and Not-connected tiles", async () => {
    const v3 = await buildHubV3(mkEnv(), NOW);
    assert.equal(v3.rules?.source.state, "waiting");
    assert.equal(v3.docs?.total, 0);
    assert.equal(v3.not_connected.pending_prompts.connected, false);
    assert.ok(v3.review);
  });
  it("says open threads are not known when there is no Paperclip list, and never 'none open'", async () => {
    const v3 = await buildHubV3(mkEnv(), NOW);
    assert.equal(v3.threads.known, false);
    const line = v3.review?.lines.find((l) => l.area === "Open threads");
    assert.equal(line?.status, "off");
    assert.match(line?.text ?? "", /^Not known/);
    assert.equal(openThreads([]).known, true);
    assert.ok(HUB_JS.includes("Open threads: not known."));
  });
  it("serves /hub-api/v3 on the hub host and ships a parseable page", () => {
    assert.equal(hubHostRouteAllowed("GET", "/hub-api/v3"), true);
    assert.equal(hubHostRouteAllowed("POST", "/hub-api/v3"), false);
    assert.doesNotThrow(() => new Function(HUB_JS));
    assert.ok(HUB_JS.includes("/hub-api/v3"));
    assert.equal(HUB_JS.includes("if(!R[i].impact)"), false);
    assert.equal(HUB_JS.includes("x.breaks_if_down"), false);
    assert.equal(renderHubHtml("n", { via: "token" } as never).status, 200);
  });
});
