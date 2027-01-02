// B11 gate (JOSA-1020): the Needs-you tile lists exactly the Paperclip tasks assigned to josh, with generic titles.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildNeedsYou, collectNeedsYou, NEEDS_YOU_MAX_AGE_MS, needsSnapshot, pendingPrompts } from "../src/hubPanels.ts";
import { compactIssue } from "../src/paperclipIssueCache.ts";

const base = { checkins: [], backupAgeHours: 1, estopStopped: false } as const;
const iss = (n: number, status: string, owner: boolean, title = `Secret plan ${n}`) =>
  ({ id: `u${n}`, identifier: `JOSA-${n}`, title, status, owner_waiting: owner }) as any;

describe("Needs-you parity with Paperclip", () => {
  it("compactIssue marks owner-assigned issues without keeping the user id", () => {
    const a = compactIssue({ id: "1", identifier: "JOSA-1", title: "t", status: "todo", assigneeUserId: "Bz13-user" })!;
    const b = compactIssue({ id: "2", identifier: "JOSA-2", title: "t", status: "in_review", assigneeUserId: null, assigneeAgentId: "x" })!;
    assert.equal(a.owner_waiting, true);
    assert.equal(b.owner_waiting, false);
    assert.ok(!JSON.stringify(a).includes("Bz13-user"));
  });
  it("lists every open owner-assigned task, whatever its status, and nothing else", () => {
    const issues = [iss(1, "todo", true), iss(2, "in_review", true), iss(3, "blocked", true), iss(4, "in_progress", true),
      iss(5, "in_review", false), iss(6, "done", true), iss(7, "cancelled", true), iss(8, "backlog", true)];
    const n = buildNeedsYou({ ...base, issues });
    assert.deepEqual(n.waiting.ids, ["JOSA-1", "JOSA-2", "JOSA-3", "JOSA-4", "JOSA-8"]);
    assert.equal(n.waiting.count, 5);
    // The backlog one is parked: still counted as his, but not asked of him now.
    assert.deepEqual(n.items.filter((i) => i.kind === "waiting_you").map((i) => i.id), ["task-josa-1", "task-josa-2", "task-josa-3", "task-josa-4"]);
  });
  it("lists parked tasks and automatic health tickets apart, with titles only there", () => {
    const n = collectNeedsYou({ ...base, issues: [iss(1, "todo", true, "Pick a date"), iss(2, "backlog", true, "Someday"), iss(3, "todo", true, "[health] agent silent"), iss(4, "todo", true, "")] });
    assert.deepEqual(n.items.map((i) => i.id), ["task-josa-1", "task-josa-4"]);
    assert.deepEqual(n.owner_tasks.items.map((t) => [t.id, t.title, t.parked]), [["JOSA-1", "Pick a date", false], ["JOSA-2", "Someday", true], ["JOSA-3", "[health] agent silent", true], ["JOSA-4", null, false]]);
    assert.ok(!JSON.stringify(n.items).includes("Pick a date"));
    assert.equal(collectNeedsYou({ ...base, issues: [], issuesKnown: false }).owner_tasks.known, false);
  });
  it("uses generic titles only: never the task's own title", () => {
    const n = buildNeedsYou({ ...base, issues: [iss(9, "todo", true, "Patient Jane Doe review")] });
    const json = JSON.stringify(n);
    assert.ok(!json.includes("Jane") && !json.includes("Patient"));
    assert.equal(n.items[0].title, "Paperclip task JOSA-9 is waiting on you");
  });
  it("lists an agent that leaves work waiting once, and never a quiet or parked one", () => {
    const w = (name: string, answer: "failing" | "unproven", state: "waiting" | "error" | "parked") => ({ name, answer, state, last_run_at: null });
    const n = buildNeedsYou({ ...base, issues: [], agentWork: [w("OpenClaw Cloud", "failing", "waiting"), w("codex", "failing", "error"), w("grokbot", "unproven", "parked")] });
    assert.deepEqual(n.items.map((i) => [i.id, i.kind, i.sev]), [["agent-openclaw-cloud", "fault", "bad"], ["agent-codex", "fault", "bad"]]);
    const both = buildNeedsYou({ ...base, issues: [], checkins: [{ agent: "codex", kind: "agent", observed: "fail", note: null, last_seen_at: null }] as any, agentWork: [w("codex", "failing", "error")] });
    assert.equal(both.items.length, 1);
  });
  it("keeps the exact count and full id list when the visible list is capped", () => {
    const issues = Array.from({ length: 30 }, (_, k) => iss(100 + k, "todo", true));
    const n = buildNeedsYou({ ...base, issues });
    assert.equal(n.waiting.count, 30);
    assert.equal(n.waiting.ids.length, 30);
    assert.ok(n.items.length <= 24);
    assert.equal(n.total, 30);
    assert.equal(n.hidden, 30 - n.items.length);
  });
  it("fails visible when the cache predates the owner field (unknown, not 'nothing needs you')", () => {
    const old = [{ id: "u1", identifier: "JOSA-1", title: "x", status: "todo" }] as any;
    const n = buildNeedsYou({ ...base, issues: old });
    assert.equal(n.waiting.known, false);
    assert.ok(n.items.some((i) => i.id === "waiting-unknown" && i.sev === "warn"));
  });
  it("fails visible when there is no Paperclip cache at all", () => {
    const n = buildNeedsYou({ ...base, issues: [], issuesKnown: false });
    assert.equal(n.waiting.known, false);
    assert.ok(n.items.some((i) => i.id === "waiting-unknown"));
  });
});

describe("Paperclip cache keeps Needs-you exact", () => {
  const env = { PAPERCLIP_PUBLIC_URL: "https://pc.example", PAPERCLIP_COMPANY_ID: "co", PAPERCLIP_API_KEY: "k" } as any;
  const withFetch = async (pages: unknown[][], fn: () => Promise<void>) => {
    const orig = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const off = Number(new URL(String(input instanceof Request ? input.url : input)).searchParams.get("offset") ?? 0);
      return new Response(JSON.stringify(pages[off / 500] ?? []), { status: 200 });
    }) as typeof fetch;
    try { await fn(); } finally { globalThis.fetch = orig; }
  };
  it("keeps an owner task that mentions a patient, with the number hidden", async () => {
    const { buildPaperclipIssueCache } = await import("../src/paperclipIssueCache.ts");
    await withFetch([[
      { id: "a", identifier: "JOSA-1", title: "Fix for patient John Smith DOB 01/02/1980 MRN 1234567", status: "todo", assigneeUserId: "u" },
      { id: "b", identifier: "JOSA-2", title: "plain", status: "todo", assigneeUserId: "u" },
    ]], async () => {
      const c = await buildPaperclipIssueCache(env, 0);
      assert.equal(c.withheld, 0);
      assert.deepEqual(c.owner_withheld, []);
      assert.deepEqual(c.issues.filter((i) => i.owner_waiting).map((i) => i.identifier), ["JOSA-1", "JOSA-2"]);
      assert.equal(c.issues[0]!.title, "Fix for patient John Smith DOB 01/02/1980 MRN [patient number hidden]");
      assert.ok(!JSON.stringify(c).includes("1234567"));
      assert.equal(c.truncated, false);
    });
  });
  it("flags a copy cut off at the page limit as truncated", async () => {
    const { buildPaperclipIssueCache } = await import("../src/paperclipIssueCache.ts");
    const pages = Array.from({ length: 9 }, (_, p) => Array.from({ length: 500 }, (_, i) => ({ id: `p${p}-${i}`, title: "t" })));
    await withFetch(pages, async () => {
      const c = await buildPaperclipIssueCache(env, 0);
      assert.equal(c.truncated, true);
    });
  });
});

describe("Needs-you never shows an old Paperclip copy as current", () => {
  const now = Date.parse("2026-01-02T00:00:00Z");
  const cache = (age: number, truncated = false) => ({
    built_at: now - age, count: 1, withheld: 1, truncated,
    issues: [iss(1, "todo", true)],
    owner_withheld: [{ id: "u2", identifier: "JOSA-2", status: "todo", owner_waiting: true }],
    approvals: { known: true, fetched_at: now - age, items: [{ id: "a1", type: "approval", agent: null, created_at: null }] },
  });
  it("uses a copy up to the age limit, including withheld owner tasks", () => {
    const snap = needsSnapshot(cache(NEEDS_YOU_MAX_AGE_MS), now);
    assert.deepEqual(buildNeedsYou({ ...base, ...snap }).waiting, { known: true, count: 2, ids: ["JOSA-1", "JOSA-2"] });
    assert.equal(snap.approvals?.items.length, 1);
  });
  it("reports tasks and prompts as unknown once the copy is past the limit", () => {
    const snap = needsSnapshot(cache(NEEDS_YOU_MAX_AGE_MS + 1), now);
    const n = buildNeedsYou({ ...base, ...snap, prompts: pendingPrompts(snap.approvals, now) });
    assert.deepEqual(n.waiting, { known: false, count: 0, ids: [] });
    assert.ok(!n.items.some((i) => i.id.startsWith("task-") || i.id === "prompt-a1"));
    assert.ok(n.items.some((i) => i.id === "waiting-unknown"));
    assert.ok(n.items.some((i) => i.id === "prompts-unknown"));
    for (const i of n.items.filter((x) => x.id.endsWith("-unknown"))) assert.match(`${i.detail} ${i.action}`, /may be waiting\. Check Paperclip directly\. Check Paperclip directly/);
  });
  it("is unknown with no copy or a truncated one", () => {
    assert.equal(needsSnapshot(null, now).issuesKnown, false);
    assert.equal(needsSnapshot(cache(0, true), now).issuesKnown, false);
  });
});
