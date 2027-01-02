import assert from "node:assert/strict";
import { it } from "node:test";
import { Script, runInNewContext } from "node:vm";
import { buildHubSummary } from "../src/hub.ts";
import { HUB_JS } from "../src/hubPage.ts";
import { buildOpenWork } from "../src/hubPanels.ts";
import { buildPaperclipIssueCache, compactIssue, PAPERCLIP_CACHE_KEY, PAPERCLIP_CACHE_MAX_AGE_MS } from "../src/paperclipIssueCache.ts";

const now = Date.parse("2026-12-19T12:00:00Z");
const raw = (n, extra = {}) => ({
  id: "internal-" + n, identifier: "JOSA-" + n, title: "Work " + n, status: "todo",
  assigneeAgentName: "Codex", updatedAt: new Date(now - (100 - n) * 1000).toISOString(), ...extra,
});
const cache = (rows = [], extra = {}) => ({
  built_at: now, count: rows.length, withheld: 0, issues: rows.map(compactIssue), open_work_withheld: [], ...extra,
});

it("withholds owner titles from both shared projections", async () => {
  const snapshot = cache([raw(8, { assigneeUserId: "owner", assigneeAgentName: null, title: "Owner-only fixture" })]);
  const env = { OAUTH_KV: { get: async (key) => key === PAPERCLIP_CACHE_KEY ? JSON.stringify(snapshot) : null } };
  const shared = await buildHubSummary(env, now);
  assert.equal(shared.owner_tasks.known, false);
  assert.doesNotMatch(JSON.stringify(shared), /Owner-only fixture/);
  const personal = await buildHubSummary(env, now, true);
  assert.equal(personal.owner_tasks.items[0]?.title, "Owner-only fixture");
  assert.match(JSON.stringify(personal.open_work), /Owner-only fixture/);
});

it("groups open parent-level work by agent and sorts each group oldest first", async () => {
  const snapshot = cache([
    raw(4), raw(1), raw(2, { assigneeAgentName: "Hermes", parentId: "parent", title: "BUILD sample" }),
    raw(3, { parentId: "parent", title: "PHASE 2" }), raw(5, { parentId: "parent" }),
    raw(6, { status: "done" }), raw(7, { status: "cancelled" }),
  ]);
  const env = { OAUTH_KV: { get: async (key) => key === PAPERCLIP_CACHE_KEY ? JSON.stringify(snapshot) : null } };
  const { open_work: result } = await buildHubSummary(env, now);
  assert.equal(result.known, true);
  assert.equal(result.as_of, new Date(now).toISOString());
  assert.deepEqual(result.groups, [
    { agent: "Codex", count: 3, items: [
      { id: "JOSA-1", status: "todo", title: "Work 1" },
      { id: "JOSA-3", status: "todo", title: "PHASE 2" },
      { id: "JOSA-4", status: "todo", title: "Work 4" },
    ] },
    { agent: "Hermes", count: 1, items: [{ id: "JOSA-2", status: "todo", title: "BUILD sample" }] },
  ]);
  assert.equal(snapshot.issues[1].has_parent, false);
  assert.equal(snapshot.issues[2].has_parent, true);
  assert.ok(!JSON.stringify(snapshot.issues).includes("parentId"));
});

it("selects the oldest 20 across all agents and keeps full agent counts", () => {
  const rows = Array.from({ length: 23 }, (_, i) => raw(23 - i, i < 2 ? { assigneeAgentName: "Hermes" } : {}));
  const result = buildOpenWork(cache(rows), now);
  assert.deepEqual(result.groups.map(({ agent, count, items }) => [agent, count, items.length]), [
    ["Codex", 21, 20], ["Hermes", 2, 0],
  ]);
  assert.deepEqual(result.groups[0].items.map((x) => x.id), Array.from({ length: 20 }, (_, i) => "JOSA-" + (i + 1)));
});

it("resolves agent names from the roster and keeps items that mention a patient, with the number hidden", async (t) => {
  let rosterReads = 0;
  const blocked = "Fixture for patient John Smith DOB 01/02/1980 MRN 1234567";
  const rows = [
    raw(1, { title: blocked, assigneeAgentId: "ag1" }),
    raw(2, { title: "BUILD " + blocked, parentId: "parent", assigneeUserId: "person-id" }),
    raw(3, { title: blocked, parentId: "parent" }),
    raw(4, { title: blocked, status: "done" }),
    raw(5, { assigneeAgentName: undefined, assigneeAgentId: "ag1" }),
  ];
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.pathname.endsWith("/agents")) {
      rosterReads++;
      return Response.json([{ id: "ag1", name: "Codex" }]);
    }
    if (url.pathname.endsWith("/approvals")) return Response.json([{ id: "a1", requestedByAgentId: "ag1" }]);
    assert.ok(url.pathname.endsWith("/issues"));
    return Response.json(url.searchParams.get("offset") === "0" ? rows : []);
  });
  const snapshot = await buildPaperclipIssueCache({
    PAPERCLIP_PUBLIC_URL: "https://pc.example", PAPERCLIP_COMPANY_ID: "co", PAPERCLIP_API_KEY: "test",
  }, now);
  assert.equal(rosterReads, 1);
  assert.equal(snapshot.approvals.items[0].agent, "Codex");
  assert.deepEqual([snapshot.withheld, snapshot.owner_withheld, snapshot.open_work_withheld], [0, [], []]);
  assert.doesNotMatch(JSON.stringify(snapshot), /1234567|person-id|ag1/);
  assert.match(snapshot.issues[0].title, /John Smith .*MRN \[patient number hidden\]/);
  assert.deepEqual(buildOpenWork(snapshot, now).groups, [
    { agent: "Codex", count: 2, items: [
      { id: "JOSA-1", status: "todo", title: "Fixture for patient John Smith DOB 01/02/1980 MRN [patient number hidden]" },
      { id: "JOSA-5", status: "todo", title: "Work 5" },
    ] },
    { agent: "Owner assigned", count: 1, items: [
      { id: "JOSA-2", status: "todo" },
    ] },
  ]);
});

it("reports unknown for missing, legacy, truncated and stale caches", () => {
  for (const snapshot of [null, cache([], { open_work_withheld: undefined }), cache([raw(1)], { truncated: true }),
    cache([raw(1)], { built_at: now - PAPERCLIP_CACHE_MAX_AGE_MS - 1 })]) {
    const result = buildOpenWork(snapshot, now);
    assert.equal(result.known, false);
    assert.deepEqual(result.groups, []);
    assert.equal(result.as_of, snapshot ? new Date(snapshot.built_at).toISOString() : null);
  }
});

it("parses the page script and renders grey unknown state and ID-only withheld rows", () => {
  assert.doesNotThrow(() => new Script(HUB_JS));
  const source = HUB_JS.slice(HUB_JS.indexOf("const openWorkCard="), HUB_JS.indexOf("const changesCard="));
  const h = (tag, attrs, ...children) => ({ tag, attrs, children });
  const draw = (open_work, currentTime = now) => runInNewContext(source + "\nopenWorkCard()", {
    D: { open_work }, h, heartbeatNow: () => currentTime, perthStamp: (s) => s,
    listOf: (items, empty) => items.length ? items : empty,
  });
  assert.match(HUB_JS, /openWorkCard\(\)/);
  const unknown = draw(buildOpenWork(null, now));
  assert.match(unknown.attrs.c, /\bstale\b/);
  assert.match(JSON.stringify(unknown), /Unknown/);
  const known = buildOpenWork(cache([], { open_work_withheld: [{ id: "JOSA-1" }] }), now);
  const fresh = draw(known);
  assert.doesNotMatch(fresh.attrs.c, /\bstale\b/);
  assert.match(JSON.stringify(fresh), /"t":"JOSA-1"/);
  assert.match(draw(known, now + PAPERCLIP_CACHE_MAX_AGE_MS + 1).attrs.c, /\bstale\b/);
});
