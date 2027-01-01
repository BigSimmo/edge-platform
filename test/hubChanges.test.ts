import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { changeFromGithubEvent, recordChange, listChanges, listChangeFeedWindow, GAP_ROW_LIMIT, noteFeedEvent, FEED_NOTE_EVERY_MS, missingFeedEvents, recordGithubChange, FEED_EVENTS } from "../src/hubChanges.ts";
import { buildHubSummary } from "../src/hub.ts";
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




const NOW = Date.parse("2026-12-19T12:00:00Z");
const mkEnv = () => ({ OPS_DB: createMemoryD1() }) as unknown as Env;
const repository = { full_name: "BigSimmo/agent-estate" };
const mergedPr = (over: Record<string, unknown> = {}) => ({
  action: "closed", repository,
  pull_request: { number: 7, title: "Add change feed", merged: true, merged_at: "2026-12-19T11:00:00Z", base: { ref: "review-base" }, ...over },
});

describe("changeFromGithubEvent", () => {
  it("records a merged PR", () => {
    const r = changeFromGithubEvent("pull_request", mergedPr())!;
    assert.deepEqual(r, { id: "merge:BigSimmo/agent-estate#7", kind: "merge", repo: "BigSimmo/agent-estate", ref: "review-base", title: "Add change feed", at: "2026-12-19T11:00:00.000Z" });
  });
  it("stores the merge commit sha, lowercased, only when valid", () => {
    assert.equal(changeFromGithubEvent("pull_request", mergedPr({ merge_commit_sha: "ABCDEF1234567890abcdef1234567890ABCDEF12" }))!.sha, "abcdef1234567890abcdef1234567890abcdef12");
    assert.equal("sha" in changeFromGithubEvent("pull_request", mergedPr({ merge_commit_sha: "not-a-sha" }))!, false);
  });
  it("records deploy environment, start time and sha", () => {
    const ds = { repository, deployment_status: { state: "success", created_at: "2026-12-19T09:05:00Z" }, deployment: { id: 5, environment: "staging", ref: "main", created_at: "2026-12-19T09:00:00Z", sha: "a".repeat(40) } };
    const r = changeFromGithubEvent("deployment_status", ds)!;
    assert.equal(r.env, "staging");
    assert.equal(r.started_at, "2026-12-19T09:00:00.000Z");
    assert.equal(r.at, "2026-12-19T09:05:00.000Z");
    assert.equal(r.sha, "a".repeat(40));
    const wf = changeFromGithubEvent("workflow_run", { repository, workflow_run: { id: 9, name: "Deploy", conclusion: "success", updated_at: "2026-12-19T10:10:00Z", run_started_at: "2026-12-19T10:00:00Z", head_sha: "b".repeat(40), head_branch: "main" } })!;
    assert.equal(wf.started_at, "2026-12-19T10:00:00.000Z");
    assert.equal(wf.sha, "b".repeat(40));
  });
  it("ignores closed-not-merged and other actions", () => {
    assert.equal(changeFromGithubEvent("pull_request", mergedPr({ merged: false })), null);
    assert.equal(changeFromGithubEvent("pull_request", { ...mergedPr(), action: "opened" }), null);
  });
  it("records a successful deploy workflow, ignores non-deploy and failed", () => {
    const wf = (name: string, conclusion: string) => ({ action: "completed", repository, workflow_run: { id: 99, name, conclusion, updated_at: "2026-12-19T10:00:00Z" } });
    const ok = changeFromGithubEvent("workflow_run", wf("Deploy to prod", "success"))!;
    assert.equal(ok.kind, "deploy");
    assert.equal(ok.id, "deploy:BigSimmo/agent-estate:99");
    assert.equal(ok.title, "Deploy to prod");
    assert.equal(changeFromGithubEvent("workflow_run", wf("CI tests", "success")), null);
    assert.equal(changeFromGithubEvent("workflow_run", wf("Deploy to prod", "failure")), null);
  });
  it("records a successful deployment_status only", () => {
    const ds = (state: string) => ({ repository, deployment_status: { state, created_at: "2026-12-19T09:00:00Z" }, deployment: { id: 5, environment: "production" } });
    const r = changeFromGithubEvent("deployment_status", ds("success"))!;
    assert.equal(r.id, "deploy:BigSimmo/agent-estate:5");
    assert.equal(r.title, "production");
    assert.equal(changeFromGithubEvent("deployment_status", ds("failure")), null);
  });
  it("redacts secrets in the title", () => {
    const r = changeFromGithubEvent("pull_request", mergedPr({ title: "rotate key ghp_abcdefghijklmnopqrstuvwxyz0123456789 now" }))!;
    assert.ok(!r.title.includes("ghp_abcdefghijkl"), r.title);
  });
  it("hides a patient number in a title", () => {
    const r = changeFromGithubEvent("pull_request", mergedPr({ title: "Fix for patient John Smith DOB 01/02/1980 MRN 1234567" }))!;
    assert.equal(r.title, "Fix for patient John Smith DOB 01/02/1980 MRN [patient number hidden]");
    assert.ok(!JSON.stringify(r).includes("1234567"));
  });
  it("truncates to 100 chars", () => {
    assert.equal(changeFromGithubEvent("pull_request", mergedPr({ title: "x".repeat(300) }))!.title.length, 100);
  });
});

describe("change feed storage", () => {
  it("does not duplicate a redelivered webhook", async () => {
    const env = mkEnv();
    const row = changeFromGithubEvent("pull_request", mergedPr())!;
    await recordChange(env, row, NOW);
    await recordChange(env, row, NOW);
    assert.equal((await listChanges(env, NOW)).items.length, 1);
  });
  it("excludes items older than 24 h and lists newest first", async () => {
    const env = mkEnv();
    const mk = (n: number, at: string) => ({ id: `merge:r#${n}`, kind: "merge" as const, repo: "r", ref: "main", title: `t${n}`, at });
    await recordChange(env, mk(1, "2026-12-18T11:00:00Z"), NOW); // 25 h old
    await recordChange(env, mk(2, "2026-12-19T01:00:00Z"), NOW);
    await recordChange(env, mk(3, "2026-12-19T09:00:00Z"), NOW);
    const out = await listChanges(env, NOW);
    assert.deepEqual(out.items.map((i) => i.title), ["t3", "t2"]);
    assert.equal(out.as_of, new Date(NOW).toISOString());
  });
  it("prunes rows older than 7 days on insert", async () => {
    const env = mkEnv();
    await recordChange(env, { id: "merge:r#1", kind: "merge", repo: "r", ref: "m", title: "old", at: "2026-12-01T00:00:00Z" }, NOW);
    await recordChange(env, { id: "merge:r#2", kind: "merge", repo: "r", ref: "m", title: "new", at: "2026-12-19T10:00:00Z" }, NOW);
    const n = await env.OPS_DB!.prepare("SELECT COUNT(*) AS n FROM change_feed").first<{ n: number }>();
    assert.equal(n!.n, 1);
  });
});

describe("deploy-gap feed window", () => {
  it("round-trips sha/env/started_at and migrates an old table by ALTER", async () => {
    const env = mkEnv();
    await env.OPS_DB!.prepare("CREATE TABLE change_feed (id TEXT PRIMARY KEY, kind TEXT, repo TEXT, ref TEXT, title TEXT, at TEXT)").run();
    await recordChange(env, { id: "merge:R/r#1", kind: "merge", repo: "R/r", ref: "main", title: "t", at: "2026-12-19T10:00:00.000Z", sha: "c".repeat(40) }, NOW);
    const w = await listChangeFeedWindow(env, NOW, [{ repo: "r/R", branch: "main" }]);
    assert.equal(w.items.length, 1);
    assert.equal(w.items[0].sha, "c".repeat(40));
    assert.deepEqual(w.truncated, []);
  });
  it("includes rows recorded under a former repo name (alias), truncation keyed by the current name", async () => {
    const env = mkEnv();
    await recordChange(env, { id: "merge:Old/o#1", kind: "merge", repo: "Old/o", ref: "main", title: "before", at: new Date(NOW - 120000).toISOString() }, NOW);
    await recordChange(env, { id: "merge:New/n#2", kind: "merge", repo: "New/n", ref: "main", title: "after", at: new Date(NOW - 60000).toISOString() }, NOW);
    await recordChange(env, { id: "merge:Other/x#3", kind: "merge", repo: "Other/x", ref: "main", title: "other", at: new Date(NOW - 60000).toISOString() }, NOW);
    const w = await listChangeFeedWindow(env, NOW, [{ repo: "New/n", aliases: ["Old/o"], branch: "main" }]);
    assert.deepEqual(w.items.map((r) => r.title), ["after", "before"]);
    assert.deepEqual(w.truncated, []);
  });
  it("flags a repo as truncated when it exceeds the per-repo bound", async () => {
    const env = mkEnv();
    for (let i = 0; i < GAP_ROW_LIMIT + 1; i++) {
      await recordChange(env, { id: `merge:R/r#${i}`, kind: "merge", repo: "R/r", ref: "main", title: "t", at: new Date(NOW - 60000 - i * 1000).toISOString() }, NOW);
    }
    const w = await listChangeFeedWindow(env, NOW, [{ repo: "R/r", branch: "main" }]);
    assert.equal(w.items.length, GAP_ROW_LIMIT);
    assert.deepEqual(w.truncated, ["r/r"]);
  });
});

describe("summary integration", () => {
  it("includes changes and still builds when D1 throws", async () => {
    const env = mkEnv();
    await recordChange(env, changeFromGithubEvent("pull_request", mergedPr())!, NOW);
    const s = await buildHubSummary(env, NOW);
    assert.equal((s as any).changes.items.length, 1);
    const bad = { OPS_DB: { prepare() { throw new Error("d1 down"); }, async exec() { throw new Error("d1 down"); } } } as unknown as Env;
    const s2 = await buildHubSummary(bad, NOW);
    assert.deepEqual((s2 as any).changes.items, []);
    assert.ok((s2 as any).changes.error);
  });
  it("page script has the change panel", () => {
    assert.ok(HUB_JS.includes("What changed (24 h)") && HUB_JS.includes("No merges or deploys in the last 24 h"));
  });
});

describe("change feed: webhook events seen (F55 setup check, JOSA-1285)", () => {
  it("a fresh hub reports every feed event as missing", async () => {
    const out = await listChanges(mkEnv(), NOW);
    assert.deepEqual(out.events_seen, { pull_request: null, deployment_status: null, workflow_run: null });
    assert.deepEqual(out.events_missing, [...FEED_EVENTS]);
  });
  it("any pull_request delivery (even one that is not a merge) marks pull_request as seen", async () => {
    const env = mkEnv();
    await noteFeedEvent(env, "pull_request", NOW - 3600_000);
    const out = await listChanges(env, NOW);
    assert.equal(out.items.length, 0);
    assert.equal(out.events_seen!.pull_request, new Date(NOW - 3600_000).toISOString());
    assert.deepEqual(out.events_missing, ["deployment_status", "workflow_run"]);
  });
  it("only the three feed event names are stored; others (push, issues, junk) are ignored", async () => {
    const env = mkEnv();
    for (const ev of ["push", "issues", "", "pull_request; DROP TABLE x", "check_run"]) await noteFeedEvent(env, ev, NOW);
    await noteFeedEvent(env, " Workflow_Run ", NOW);
    const n = await env.OPS_DB!.prepare("SELECT COUNT(*) AS n FROM change_feed_events").first<{ n: number }>();
    assert.equal(n!.n, 1);
    assert.deepEqual((await listChanges(env, NOW)).events_missing, ["pull_request", "deployment_status"]);
  });
  it("a redelivery updates the time instead of adding a row", async () => {
    const env = mkEnv();
    await noteFeedEvent(env, "deployment_status", NOW - 10 * 86400_000);
    await noteFeedEvent(env, "deployment_status", NOW - 60_000);
    const n = await env.OPS_DB!.prepare("SELECT COUNT(*) AS n FROM change_feed_events").first<{ n: number }>();
    assert.equal(n!.n, 1);
    assert.equal((await listChanges(env, NOW)).events_seen!.deployment_status, new Date(NOW - 60_000).toISOString());
  });
  it("a burst writes once, then again after ten minutes", async () => {
    const env = mkEnv();
    const seen = async () => (await listChanges(env, NOW + 3600_000)).events_seen!.pull_request;
    await noteFeedEvent(env, "pull_request", NOW);
    await noteFeedEvent(env, "pull_request", NOW + 1000);
    assert.equal(await seen(), new Date(NOW).toISOString());
    await noteFeedEvent(env, "pull_request", NOW + FEED_NOTE_EVERY_MS);
    assert.equal(await seen(), new Date(NOW + FEED_NOTE_EVERY_MS).toISOString());
  });
  it("missingFeedEvents: older than 7 days, unparsable or absent counts as missing", () => {
    const fresh = new Date(NOW - 6 * 86400_000).toISOString();
    const old = new Date(NOW - 8 * 86400_000).toISOString();
    assert.deepEqual(missingFeedEvents({ pull_request: fresh, deployment_status: old, workflow_run: "nope" }, NOW), ["deployment_status", "workflow_run"]);
    assert.deepEqual(missingFeedEvents({ pull_request: fresh, deployment_status: fresh, workflow_run: fresh }, NOW), []);
    assert.deepEqual(missingFeedEvents({}, NOW), [...FEED_EVENTS]);
  });
  it("recordGithubChange notes the event and still records a merge", async () => {
    const env = mkEnv();
    await recordGithubChange(env, "pull_request", mergedPr());
    await recordGithubChange(env, "pull_request", { ...mergedPr(), action: "opened" });
    const out = await listChanges(env, Date.now());
    assert.ok(out.events_seen!.pull_request);
    assert.ok(!out.events_missing!.includes("pull_request"));
  });
  it("recordGithubChange never throws when D1 is down", async () => {
    const bad = { OPS_DB: { prepare() { throw new Error("d1 down"); }, async exec() { throw new Error("d1 down"); } } } as unknown as Env;
    await recordGithubChange(bad, "pull_request", mergedPr());
  });
  // Wrap prepare() on the same D1 object (schema setup is cached per object), after the schema exists.
  function failOn(env: Env, pattern: RegExp, message: string): void {
    const db = env.OPS_DB as unknown as { prepare: (sql: string) => unknown };
    const real = db.prepare.bind(db);
    db.prepare = (sql: string) => {
      if (pattern.test(sql)) throw new Error(message);
      return real(sql);
    };
  }
  it("recordGithubChange still writes the merge record when event telemetry throws", async () => {
    const env = mkEnv();
    await listChanges(env, Date.now()); // create the schema first
    failOn(env, /INSERT INTO change_feed_events/, "telemetry down");
    // Merged now: rows older than seven days by the real clock are removed as the record is written.
    await recordGithubChange(env, "pull_request", mergedPr({ merged_at: new Date().toISOString() }));
    const out = await listChanges(env, Date.now());
    assert.equal(out.items.length, 1);
    assert.equal(out.events_seen!.pull_request, null);
  });
  it("recordGithubChange still notes the event when the record write fails", async () => {
    const env = mkEnv();
    await listChanges(env, Date.now());
    failOn(env, /INSERT OR IGNORE INTO change_feed /, "record down");
    await recordGithubChange(env, "pull_request", mergedPr());
    const out = await listChanges(env, Date.parse("2026-12-19T12:00:00Z"));
    assert.equal(out.items.length, 0);
    assert.ok(out.events_seen!.pull_request);
  });
  it("summary carries events_missing and the page shows the setup line", async () => {
    const env = mkEnv();
    await noteFeedEvent(env, "pull_request", NOW);
    const s = await buildHubSummary(env, NOW);
    assert.deepEqual((s as any).changes.events_missing, ["deployment_status", "workflow_run"]);
    assert.ok(HUB_JS.includes("Webhook events not received in 7 days: "));
    assert.ok(HUB_JS.includes("c.events_missing"));
  });
});
