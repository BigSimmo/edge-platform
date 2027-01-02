import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { authorizeAskKey, authorizeCheckinKey } from "../src/checkinKeys.ts";
import { askHub, askRecords, askResponse, cachedAskSummary, resetAskCache, safeNote, ASK_MAX } from "../src/hubAsk.ts";
import { buildCapabilityMap } from "../src/hubCapabilities.ts";
import { ACTION_HEADER, actionIdempotencyKey, buildActionTask, csrfProblem, findActionItem, handleHubAction } from "../src/hubActions.ts";
import { HUB_JS } from "../src/hubPage.ts";
import type { Env } from "../src/types.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const NOW = "2026-12-20T00:00:00.000Z";
const ck = (agent: string, observed: string, host: string | null = null, kind = "agent") => ({ agent, observed, host, kind, last_seen_at: NOW, status: observed }) as any;

describe("F67 capability map", () => {
  it("routes to the first available agent when the PC is awake", () => {
    const m = buildCapabilityMap([ck("claude-cli", "ok", "Cloud VM"), ck("codex", "ok", "Josh PC"), ck("cursor", "stale", "Josh PC")], NOW);
    const repo = m.items.find((c) => c.id === "repo-write")!;
    assert.equal(repo.route_to, "claude-cli");
    assert.equal(m.pc_asleep, false);
  });
  it("PC asleep: PC-only capability has no route", () => {
    const m = buildCapabilityMap([ck("codex", "stale", "Josh PC"), ck("claude-desktop", "stale", "Josh PC")], NOW);
    const files = m.items.find((c) => c.id === "pc-files")!;
    assert.equal(m.pc_asleep, true);
    assert.equal(files.available, false);
    assert.equal(files.route_to, null);
  });
  it("a fresh-looking PC agent is still blocked when no PC check-in is fresh", () => {
    // claude-desktop has no host (not detectable as PC) but is flagged pc in the table.
    const m = buildCapabilityMap([ck("claude-desktop", "ok", null), ck("hermes-local", "stale", "Josh PC")], NOW);
    const files = m.items.find((c) => c.id === "pc-files")!;
    assert.equal(files.agents.find((a) => a.agent === "claude-desktop")!.reason, "PC is asleep or off");
    assert.equal(files.route_to, null);
    assert.equal(files.pc_asleep_blocks, true);
  });
  it("agents with no check-in are unavailable", () => {
    const m = buildCapabilityMap([], NOW);
    assert.ok(m.items.every((c) => !c.available && c.route_to === null));
  });
});

const summary = {
  generated_at: NOW,
  registry: { agents: [{ id: "claude-cli", name: "claude-cli" }], servers: [{ id: "paperclip-cloud", name: "Paperclip cloud" }], connections: [{ id: "agentvault", name: "agentvault", expiresOn: "2027-01-01" }], "browser-routes": [{ id: "cloud-browser", name: "Cloud browser" }] },
  tiles: { agents: { items: [{ agent: "claude-cli", observed: "ok", host: "Cloud", note: "key sk-abcdefghijklmnopqrstuvwxyz123456 leaked" }] }, connections: { items: [] }, rules: { ok: false, source_version: "v1", source_files: 3, items: [{ agent: "codex", state: "drift", drift: ["a"], missing: [] }] } },
  expiry: { items: [{ id: "agentvault", name: "agentvault", expires_on: "2027-01-01", days_left: 12 }] },
  needs_you: { total: 2, items: [{ id: "agent-codex", kind: "stale", sev: "warn", title: "Codex has gone quiet", detail: "No check-in for 40 min." }, { id: "backups", kind: "backup", sev: "bad", title: "No backup on record", detail: "none" }] },
  capabilities: buildCapabilityMap([ck("claude-cli", "ok", "Cloud")], NOW),
};

describe("F66 ask the hub", () => {
  it("matches across registry, check-ins, rules, expiry, needs-you", () => {
    for (const [q, source] of [["paperclip", "registry"], ["codex drift", "rules"], ["agentvault expires", "expiry"], ["quiet", "needs-you"], ["repo", "capabilities"]]) {
      assert.ok(askHub(summary, q).matches.some((r) => r.source === source), q);
    }
  });
  it("redacts secrets and caps results", () => {
    const hit = askHub(summary, "claude-cli").matches.find((r) => r.source === "check-ins")!;
    assert.doesNotMatch(JSON.stringify(hit), /sk-abcdefghijklmnop/);
    const big = { registry: { agents: Array.from({ length: 60 }, (_, i) => ({ id: `agent-${i}`, name: `agent ${i}` })) } };
    assert.equal(askHub(big, "agent").matches.length, ASK_MAX);
  });
  it("empty query is a 400", async () => {
    assert.equal(askResponse(summary, "  ").status, 400);
    assert.equal(askResponse(summary, "claude").status, 200);
  });
});

describe("F66 per-agent ask keys", () => {
  const env = { HUB_ASK_KEYS: JSON.stringify({ codex: sha("fixture-ask-key") }) } as unknown as Env;
  const req = (key: string, agent: string, method = "GET") => new Request("https://x.test/api/agent/ask?q=a", { method, headers: { authorization: `Bearer ${key}`, "x-hub-agent": agent } });
  it("accepts the right key for its own agent on GET /api/agent/ask only", async () => {
    assert.deepEqual(await authorizeAskKey(req("fixture-ask-key", "codex"), env, "/api/agent/ask"), { agent: "codex" });
    assert.equal(await authorizeAskKey(req("fixture-ask-key", "other"), env, "/api/agent/ask"), null);
    assert.equal(await authorizeAskKey(req("wrong", "codex"), env, "/api/agent/ask"), null);
    assert.equal(await authorizeAskKey(req("fixture-ask-key", "codex"), env, "/api/status"), null);
    assert.equal(await authorizeAskKey(req("fixture-ask-key", "codex", "POST"), env, "/api/agent/ask"), null);
    assert.equal(await authorizeAskKey(req("fixture-ask-key", "codex"), {} as Env, "/api/agent/ask"), null);
  });
  it("a check-in key does not unlock ask, and an ask key does not unlock check-in", async () => {
    const checkinEnv = { HUB_CHECKIN_KEYS: JSON.stringify({ codex: sha("fixture-ask-key") }) } as unknown as Env;
    assert.equal(await authorizeAskKey(req("fixture-ask-key", "codex"), checkinEnv, "/api/agent/ask"), null);
    const post = new Request("https://x.test/api/checkin", { method: "POST", headers: { authorization: "Bearer fixture-ask-key" }, body: JSON.stringify({ agent: "codex" }) });
    assert.equal(await authorizeCheckinKey(post, env, "/api/checkin"), null);
  });
});

describe("F72 acting buttons", () => {
  const post = (headers: Record<string, string>) => new Request("https://hub.test/hub-api/action", { method: "POST", headers });
  it("csrf: needs the action header, json, and same origin", () => {
    const ok = { [ACTION_HEADER]: "1", "content-type": "application/json" };
    assert.equal(csrfProblem(post(ok)), null);
    assert.equal(csrfProblem(post({ "content-type": "application/json" })), "missing_action_header");
    assert.equal(csrfProblem(post({ ...ok, "content-type": "text/plain" })), "json_required");
    assert.equal(csrfProblem(post({ ...ok, "sec-fetch-site": "cross-site" })), "cross_site");
    assert.equal(csrfProblem(post({ ...ok, origin: "https://evil.test" })), "cross_site");
    assert.equal(csrfProblem(post({ ...ok, origin: "https://hub.test" })), null);
  });
  it("task text comes from the redacted title and reason only", () => {
    const t = buildActionTask("retry", { id: "x", title: "Backup failed sk-abcdefghijklmnopqrstuvwxyz123456", reason: "Reason here" });
    assert.match(t.title, /^Retry: Backup failed/);
    assert.doesNotMatch(t.title + t.description, /sk-abcdefghijklmnop/);
    assert.match(t.description, /Reason here/);
    assert.doesNotMatch(t.description, /Do not change any system/i);
    assert.match(t.description, /backup/i);
    assert.match(t.description, /one-step undo/i);
    assert.match(t.description, /owner's explicit approval/i);
  });
  it("findActionItem only resolves ids the hub itself holds", () => {
    assert.equal(findActionItem(summary, "backups")!.title, "No backup on record");
    assert.ok(findActionItem(summary, "cap-repo-write"));
    assert.equal(findActionItem(summary, "made-up"), null);
  });
  it("is off by default: 403 before any auth or work", async () => {
    const r = await handleHubAction(post({ [ACTION_HEADER]: "1", "content-type": "application/json" }), {} as Env, async () => summary);
    assert.equal(r.status, 403);
    assert.equal(((await r.json()) as any).error, "actions_disabled");
  });
  it("enabled but not signed in via Access: 401", async () => {
    const r = await handleHubAction(post({ [ACTION_HEADER]: "1", "content-type": "application/json" }), { HUB_ACTIONS_ENABLED: "true" } as unknown as Env, async () => summary);
    assert.equal(r.status, 401);
  });
  it("page script parses and holds no innerHTML for the new views", () => {
    assert.doesNotThrow(() => new Function(HUB_JS));
    const start = HUB_JS.indexOf("const ACTED=");
    const block = HUB_JS.slice(start, HUB_JS.indexOf("function hostmap(", start));
    assert.doesNotMatch(block, /innerHTML|insertAdjacentHTML/);
  });
});

describe("batch2 review fixes", () => {
  it("action idempotency key is stable within an hour and differs by item, verb and hour", async () => {
    const t = 1_800_000_000_000;
    const a = await actionIdempotencyKey("backups", "retry", t);
    assert.equal(a, await actionIdempotencyKey("backups", "retry", t + 1000));
    assert.notEqual(a, await actionIdempotencyKey("backups", "investigate", t));
    assert.notEqual(a, await actionIdempotencyKey("other", "retry", t));
    assert.notEqual(a, await actionIdempotencyKey("backups", "retry", t + 3600000));
  });
  it("ask summary is reused for 30 s per agent, then rebuilt", async () => {
    resetAskCache();
    let n = 0;
    const build = async () => ({ n: ++n });
    assert.equal((await cachedAskSummary("codex", build, 1000)).n, 1);
    assert.equal((await cachedAskSummary("codex", build, 20000)).n, 1);
    assert.equal((await cachedAskSummary("other", build, 20000)).n, 2);
    assert.equal((await cachedAskSummary("codex", build, 31001)).n, 3);
  });
  it("check-in notes keep names and hide patient numbers", () => {
    assert.equal(safeNote("Patient: Jane Citizen admitted", 120), "Patient: Jane Citizen admitted");
    assert.match(safeNote("Patient: Jane Citizen UMRN A1234567", 120), /\[patient number hidden/);
    assert.doesNotMatch(safeNote("Patient: Jane Citizen UMRN A1234567", 120), /A1234567/);
    assert.equal(safeNote("rebooting nightly", 120), "rebooting nightly");
    const recs = askRecords({ tiles: { agents: { items: [{ agent: "codex", observed: "ok", host: "h", note: "Patient: Jane Citizen UMRN A1234567" }] } } });
    assert.doesNotMatch(JSON.stringify(recs), /A1234567/);
    assert.match(JSON.stringify(recs), /\[patient number hidden/);
  });
  it("check-in host has patient numbers hidden while normal and empty hosts keep expected output", () => {
    const normal = askRecords({ tiles: { agents: { items: [{ agent: "codex", observed: "ok", host: "josh-pc" }] } } });
    assert.equal(normal[0].detail, "josh-pc");
    const empty = askRecords({ tiles: { agents: { items: [{ agent: "codex", observed: "ok", host: "" }] } } });
    assert.equal(empty[0].detail, "host not reported");
    const missing = askRecords({ tiles: { agents: { items: [{ agent: "codex", observed: "ok" }] } } });
    assert.equal(missing[0].detail, "host not reported");
    const summary = { tiles: { agents: { items: [{ agent: "codex", observed: "ok", host: "Jane Citizen UMRN A1234567" }] } } };
    const phiRecs = askRecords(summary);
    assert.match(phiRecs[0].detail, /^Jane Citizen UMRN \[patient number hidden/);
    assert.doesNotMatch(JSON.stringify(phiRecs), /A1234567/);
    const askRes = askHub(summary, "codex");
    assert.match(askRes.matches[0].detail, /\[patient number hidden/);
    assert.doesNotMatch(JSON.stringify(askRes), /A1234567/);
  });
});
