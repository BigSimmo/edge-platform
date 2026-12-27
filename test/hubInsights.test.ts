import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HUB_JS } from "../src/hubPage.ts";
import { collectNeedsYou, truncateNeedsYou } from "../src/hubPanels.ts";
import { DAILY_CHECKS_MAX_AGE_MS, SYSTEM_MAP_ALIASES, decisionBatch, hostGroup, pcHealth, reasonFor, systemMap, withReasons } from "../src/hubInsights.ts";
import { recordCheckin, recordEdgeSelfCheckins, validateCheckin } from "../src/hub.ts";
import { collectCheckinObservations } from "../src/incidents.ts";
import realRegistry from "../src/estate-registry.generated.json" with { type: "json" };
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../src/types.ts";

const need = (o: Record<string, unknown>) => ({ id: "x", kind: "stale", sev: "warn", title: "t", detail: "d", since: null, ...o }) as never;
const ci = (o: Record<string, unknown>) => ({ agent: "a", kind: "agent", host: null, version: null, observed: "ok", last_seen_at: "2026-12-20T01:00:00Z", ...o }) as never;

describe("F206 reasons", () => {
  it("names the rule and date, never task text", () => {
    assert.match(reasonFor(need({ kind: "waiting_you", id: "task-josa-1", since: "2026-12-18T02:00:00Z" })), /Paperclip task assigned to you.*18 Dec 2026/);
    assert.match(reasonFor(need({ kind: "fault", id: "agent-hermes" })), /hermes reported a failure/);
    assert.match(reasonFor(need({ kind: "backup" })), /past its scheduled age limit/);
  });
  it("falls back to source: <origin>", () => {
    assert.equal(reasonFor(need({ kind: "mystery" })), "source: mystery");
    assert.ok(withReasons([need({ kind: "estop", title: "ESTOP is on" })])[0].reason.startsWith("ESTOP rule"));
  });
});

describe("F204 decision batch", () => {
  it("keeps only questions, oldest first, undated last", () => {
    const b = decisionBatch([
      need({ id: "b", kind: "waiting_you", sev: "need", since: "2026-12-19T00:00:00Z" }),
      need({ id: "a", kind: "prompt", sev: "need", since: "2026-12-10T00:00:00Z" }),
      need({ id: "u", kind: "waiting_you", sev: "need", since: null }),
      need({ id: "f", kind: "fault" }),
      need({ id: "waiting-unknown", kind: "waiting_you", sev: "warn" }),
      need({ id: "prompts-unknown", kind: "prompt", sev: "warn" }),
    ]);
    assert.equal(b.count, 3);
    assert.deepEqual(b.items.map((i) => i.id), ["a", "b", "u"]);
    assert.ok(b.items.every((i) => i.reason));
  });
});

describe("F204 decisions survive the Needs-you display limit", () => {
  it("builds 30 decisions from 30 open tasks while the display list is truncated", () => {
    const issues = Array.from({ length: 30 }, (_, n) => ({ id: `i${n}`, identifier: `JOSA-${n}`, status: "todo", owner_waiting: true, updatedAt: `2026-12-${String(1 + (n % 28)).padStart(2, "0")}T00:00:00Z` }));
    const full = collectNeedsYou({ checkins: [], issues, issuesKnown: true, prompts: null, backupAgeHours: 1, estopStopped: false } as never);
    const shown = truncateNeedsYou(full);
    assert.ok(shown.items.length < 30);
    assert.equal(shown.total, 30);
    assert.equal(decisionBatch(full.items).count, 30);
  });
});

describe("F175 PC health", () => {
  it("reports unknown fields as null and lists helpers", () => {
    const p = pcHealth([ci({ agent: "pc-agent", host: "paperclip-pc", version: "1.2" }), ci({ agent: "cloud-a", host: "nous-fly" })]);
    assert.equal(p.known, true);
    assert.deepEqual(p.helpers.map((h) => h.agent), ["pc-agent"]);
    assert.deepEqual(p.not_reported, ["disk", "cpu", "sleep"]);
    assert.equal(pcHealth([]).known, false);
  });
});

describe("F58 system map", () => {
  it("places by host and colours by existing health", () => {
    assert.equal(hostGroup("nous-fly"), "Cloud");
    assert.equal(hostGroup("paperclip-pc"), "PC");
    assert.equal(hostGroup("hostinger-vm"), "VM");
    assert.equal(hostGroup(null), "Unplaced");
    const m = systemMap({ agents: [{ id: "a", name: "a" }, { id: "z", name: "Zed" }], servers: [{ id: "s", name: "S" }] },
      [ci({ agent: "a", host: "paperclip-pc", observed: "fail" })], [{ target: "s", status: "up" }]);
    assert.equal(m.PC[0].status, "bad");
    assert.equal(m.Cloud[0].status, "ok");
    assert.equal(m.Unplaced[0].name, "Zed");
    assert.equal(m.Unplaced[0].status, "off");
  });

  it("places by registry place, deduplicates collisions, respects paused status, and resolves all canonical aliases", () => {
    const nowMs = Date.parse("2026-12-27T14:00:00Z");
    const reg = {
      agents: [
        { id: "grokbot", name: "grokbot", place: "Cloud", status: "paused" },
        { id: "grok-cli", name: "Grok CLI", place: "PC", monitoring: "paused" },
        { id: "hermes-cloud", name: "hermes-cloud", place: "VM" },
        { id: "openclaw-cloud", name: "openclaw-cloud", place: "VM" },
        { id: "dot", name: "Dot", place: "Cloud" },
        { id: "chatgpt-work", name: "ChatGPT Work", place: "Cloud", monitoring: "passive" },
      ],
      servers: [
        { id: "hermes-cloud", name: "Hermes Cloud host", place: "VM" },
        { id: "openclaw-cloud", name: "OpenClaw Cloud host", place: "VM" },
        { id: "outlook-local-mcp", name: "Outlook local MCP", place: "PC" },
        { id: "paperclip-cloud", name: "Paperclip Cloud VM", place: "VM" },
        { id: "windows-pc", name: "Windows PC", place: "PC" },
        { id: "cloudflare-edge", name: "Cloudflare Edge Hub (server)", place: "Cloud" },
      ],
      connections: [
        { id: "hermes-cloud", name: "hermes-cloud (connection)", place: "VM" },
        { id: "outlook-local", name: "outlook-local", place: "PC" },
        { id: "zotero", name: "zotero", place: "PC" },
        { id: "paperclip", name: "paperclip", place: "VM" },
        { id: "josh-gateway", name: "josh-gateway", place: "Cloud" },
        { id: "telegram", name: "telegram", place: "Cloud" },
        { id: "edge-hub", name: "edge-hub", place: "Cloud" },
        { id: "notion", name: "notion", place: "Cloud" },
        { id: "onepassword", name: "onepassword", place: "Cloud" },
        { id: "supabase", name: "supabase", place: "Cloud" },
      ],
      "browser-routes": [
        { id: "screen-control", name: "Screen control", place: "PC" },
      ],
    };
    const checkins = [
      ci({ agent: "hermes-cloud", host: "nous-fly", observed: "ok" }),
      ci({ agent: "grokbot", host: "nous-fly", observed: "stale" }),
      ci({ agent: "pc-health-metrics", host: "windows-pc", observed: "ok" }),
      ci({ agent: "paperclip-cloud-worker", host: "paperclip-vm", observed: "ok" }),
      ci({ agent: "edge-hub", host: "cloudflare-edge", observed: "ok" }),
    ];
    const monitors = [
      { target: "openclaw-cloud", status: "up" },
      { target: "mail-mcp", status: "up" },
      { target: "zotero-mcp", status: "degraded" },
      { target: "paperclip-hub", status: "up" },
      { target: "josh-mcp-gateway", status: "up" },
      { target: "josh-telegram-bots", status: "up" },
    ];
    const m = systemMap(reg, checkins, monitors, {
      nowMs,
      dailyChecks: {
        day: "2026-12-27",
        checked_at: new Date(nowMs - 2 * 3_600_000).toISOString(),
        connections: [
          { id: "notion", state: "ok" },
          { id: "zotero", state: "failed" }, // must NOT override live monitor (degraded -> warn)
          { id: "onepassword", state: "unconfigured" },
        ],
      },
      agentWork: {
        known: true,
        as_of: new Date(nowMs - 5 * 60_000).toISOString(),
        items: [
          { name: "Dot", answer: "answering", state: "quiet", last_run_at: new Date(nowMs).toISOString() },
          { name: "ChatGPT Work", answer: "unproven", state: "quiet", last_run_at: null },
        ],
      },
    });

    assert.equal(m.Unplaced.length, 0);
    const all = [...m.PC, ...m.VM, ...m.Cloud];
    // Strict status enum for Hub v2 compatibility
    for (const entry of all) {
      assert.ok(["ok", "warn", "bad", "off"].includes(entry.status), `${entry.id}: invalid status ${entry.status}`);
    }
    // Deduplication: hermes-cloud and openclaw-cloud appear once each
    assert.equal(all.filter((e) => e.id === "hermes-cloud").length, 1);
    assert.equal(all.filter((e) => e.id === "openclaw-cloud").length, 1);
    assert.equal(all.find((e) => e.id === "hermes-cloud")?.kind, "agents");

    const byId = new Map(all.map((e) => [e.id, e]));
    // Paused stays honest off, never warn/bad or fake ok
    assert.equal(byId.get("grokbot")?.status, "off");
    assert.match(byId.get("grokbot")?.detail ?? "", /paused/);
    assert.equal(byId.get("grok-cli")?.status, "off");
    assert.match(byId.get("grok-cli")?.detail ?? "", /paused/);
    // Canonical aliases resolved
    assert.equal(byId.get("outlook-local")?.status, "ok");
    assert.equal(byId.get("outlook-local-mcp")?.status, "ok");
    assert.equal(byId.get("zotero")?.status, "warn"); // live monitor beats daily_checks
    assert.equal(byId.get("paperclip")?.status, "ok");
    assert.equal(byId.get("paperclip-cloud")?.status, "ok");
    assert.match(byId.get("paperclip-cloud")?.detail ?? "", /paperclip-cloud-worker/);
    assert.equal(byId.get("windows-pc")?.status, "ok");
    assert.equal(byId.get("josh-gateway")?.status, "ok");
    assert.equal(byId.get("telegram")?.status, "ok");
    assert.equal(byId.get("edge-hub")?.status, "ok");
    assert.equal(byId.get("cloudflare-edge")?.status, "ok");
    // Fresh daily_checks fallback works for notion
    assert.equal(byId.get("notion")?.status, "ok");
    assert.match(byId.get("notion")?.detail ?? "", /daily check/);
    // agent_work fallback works for dot, never fakes unproven passive SaaS
    assert.equal(byId.get("dot")?.status, "ok");
    assert.equal(byId.get("chatgpt-work")?.status, "off");
    // Category D stays honest off
    assert.equal(byId.get("onepassword")?.status, "off");
    assert.equal(byId.get("supabase")?.status, "off");
    assert.equal(byId.get("screen-control")?.status, "off");
    // Verify required alias keys exported
    for (const k of ["outlook-local", "outlook-local-mcp", "zotero", "paperclip", "paperclip-cloud", "windows-pc", "josh-gateway", "telegram"]) {
      assert.ok(Object.hasOwn(SYSTEM_MAP_ALIASES, k), `missing alias ${k}`);
    }
  });

  it("enforces the 36h freshness cutoff for daily_checks and keeps stale/unconfigured honest off", () => {
    const nowMs = Date.parse("2026-12-27T14:00:00Z");
    const reg = { connections: [{ id: "notion", name: "notion", place: "Cloud" }, { id: "todoist", name: "todoist", place: "Cloud" }] };
    const fresh = systemMap(reg, [], [], {
      nowMs,
      dailyChecks: {
        day: "2026-12-26",
        checked_at: new Date(nowMs - (DAILY_CHECKS_MAX_AGE_MS - 60_000)).toISOString(),
        connections: [{ id: "notion", state: "ok" }, { id: "todoist", state: "unconfigured" }],
      },
    });
    assert.equal(fresh.Cloud.find((e) => e.id === "notion")?.status, "ok");
    assert.equal(fresh.Cloud.find((e) => e.id === "todoist")?.status, "off");

    const stale = systemMap(reg, [], [], {
      nowMs,
      dailyChecks: {
        day: "2026-12-25",
        checked_at: new Date(nowMs - (DAILY_CHECKS_MAX_AGE_MS + 60_000)).toISOString(),
        connections: [{ id: "notion", state: "ok" }],
      },
    });
    assert.equal(stale.Cloud.find((e) => e.id === "notion")?.status, "off");
    assert.equal(stale.Cloud.find((e) => e.id === "notion")?.detail, "no health data");
  });

  it("consults fresh fallback evidence before settling on stale check-in or stale monitor data", () => {
    const nowMs = Date.parse("2026-12-27T14:00:00Z");
    const reg = {
      agents: [
        { id: "codex", name: "codex", place: "PC" },
        { id: "quiet-agent", name: "Quiet Agent", place: "PC" },
      ],
      connections: [
        { id: "conn-fail", name: "conn-fail", place: "Cloud" },
        { id: "conn-older-daily", name: "conn-older-daily", place: "Cloud" },
        { id: "conn-newer-daily", name: "conn-newer-daily", place: "Cloud" },
        { id: "mon-stale-fail", name: "mon-stale-fail", place: "Cloud" },
      ],
    };
    const m = systemMap(
      reg,
      [
        ci({ agent: "codex", host: "windows-pc", observed: "stale", last_seen_at: new Date(nowMs - 3 * 3_600_000).toISOString() }),
        ci({ agent: "quiet-agent", host: "windows-pc", observed: "stale", last_seen_at: new Date(nowMs - 3 * 3_600_000).toISOString() }),
        ci({ agent: "conn-fail", host: "cloud", observed: "stale", last_seen_at: new Date(nowMs - 2 * 3_600_000).toISOString() }),
        ci({ agent: "conn-older-daily", host: "cloud", observed: "stale", last_seen_at: new Date(nowMs - 2 * 3_600_000).toISOString() }),
        ci({ agent: "conn-newer-daily", host: "cloud", observed: "stale", last_seen_at: new Date(nowMs - 10 * 3_600_000).toISOString() }),
      ],
      [{ target: "mon-stale-fail", status: "stale" }],
      {
        nowMs,
        agentWork: {
          known: true,
          as_of: new Date(nowMs - 5 * 60_000).toISOString(),
          items: [
            { name: "codex", answer: "failing", state: "error" },
            { name: "quiet-agent", answer: "unproven", state: "quiet" },
          ],
        },
        dailyChecks: {
          day: "2026-12-27",
          checked_at: new Date(nowMs - 5 * 3_600_000).toISOString(),
          connections: [
            { id: "conn-fail", state: "failed" },
            { id: "conn-older-daily", state: "ok" }, // older than conn-older-daily's stale check-in -> must NOT mask stale
            { id: "conn-newer-daily", state: "ok" }, // newer than conn-newer-daily's stale check-in -> ok
            { id: "mon-stale-fail", state: "failed" },
          ],
        },
      },
    );
    const byId = new Map([...m.PC, ...m.VM, ...m.Cloud].map((e) => [e.id, e]));
    assert.equal(byId.get("codex")?.status, "bad");
    assert.equal(byId.get("quiet-agent")?.status, "warn");
    assert.equal(byId.get("conn-fail")?.status, "bad");
    assert.equal(byId.get("conn-older-daily")?.status, "warn");
    assert.equal(byId.get("conn-newer-daily")?.status, "ok");
    assert.equal(byId.get("mon-stale-fail")?.status, "bad");
  });

  it("records zero-cost edge self-check-ins for edge-hub and cloudflare-edge", async () => {
    const db = new DatabaseSync(":memory:");
    const prep = (sql: string) => {
      let params: unknown[] = [];
      const o = {
        bind(...a: unknown[]) { params = a; return o; },
        async run() { const r = db.prepare(sql).run(...(params as [])); return { success: true, meta: { changes: Number(r.changes) } }; },
        async all<T>() { return { success: true, results: db.prepare(sql).all(...(params as [])) as T[], meta: {} }; },
        async first<T>() { return ((db.prepare(sql).get(...(params as [])) as T | undefined) ?? null); },
        async raw() { return []; },
      };
      return o;
    };
    const env = {
      OPS_DB: { prepare: prep, async batch(s: Array<{ run(): Promise<unknown> }>) { const out = []; for (const x of s) out.push(await x.run()); return out; }, async exec(sql: string) { db.exec(sql); return { count: 1, duration: 1 }; } },
    } as unknown as Env;
    const nowMs = Date.parse("2026-12-27T14:00:00Z");
    const res = await recordEdgeSelfCheckins(env, nowMs);
    assert.deepEqual(res.recorded, ["edge-hub", "cloudflare-edge"]);
    assert.deepEqual(res.skipped, []);
    const rows = db.prepare("SELECT agent, kind, host, status FROM agent_checkins ORDER BY agent").all() as Array<{ agent: string; kind: string; host: string; status: string }>;
    assert.deepEqual(rows.map((r) => ({ ...r })), [
      { agent: "cloudflare-edge", kind: "service", host: "cloudflare-edge", status: "ok" },
      { agent: "edge-hub", kind: "connection", host: "cloudflare-edge", status: "ok" },
    ]);
  });

  it("suppresses stale incident observations for PC-hosted check-ins when no PC_LINK_TARGETS probe is ok", async () => {
    const db = new DatabaseSync(":memory:");
    const prep = (sql: string) => {
      let params: unknown[] = [];
      const o = {
        bind(...a: unknown[]) { params = a; return o; },
        async run() { const r = db.prepare(sql).run(...(params as [])); return { success: true, meta: { changes: Number(r.changes) } }; },
        async all<T>() { return { success: true, results: db.prepare(sql).all(...(params as [])) as T[], meta: {} }; },
        async first<T>() { return ((db.prepare(sql).get(...(params as [])) as T | undefined) ?? null); },
        async raw() { return []; },
      };
      return o;
    };
    const env = {
      OPS_DB: { prepare: prep, async batch(s: Array<{ run(): Promise<unknown> }>) { const out = []; for (const x of s) out.push(await x.run()); return out; }, async exec(sql: string) { db.exec(sql); return { count: 1, duration: 1 }; } },
    } as unknown as Env;
    const t0 = Date.parse("2026-12-27T14:00:00Z");
    await recordCheckin(env, validateCheckin({ agent: "stale-pc-conn", kind: "connection", host: "windows-pc", status: "ok", interval_min: 5 }), t0);
    await recordCheckin(env, validateCheckin({ agent: "failing-pc-conn", kind: "connection", host: "windows-pc", status: "fail", interval_min: 60 }), t0);
    const later = t0 + 15 * 60_000;

    // PC asleep: mail-mcp down -> stale PC check-in suppressed, active fail still emitted
    const asleep = await collectCheckinObservations(env, later, [{ target: "mail-mcp", url: "https://m", ok: false, code: 502, latencyMs: 10, error: "bad" }]);
    assert.equal(asleep.some((o) => o.key === "checkin:stale-pc-conn"), false);
    assert.equal(asleep.some((o) => o.key === "checkin:failing-pc-conn" && o.ok === false), true);

    // PC awake: mail-mcp ok -> stale PC check-in emitted normally
    const awake = await collectCheckinObservations(env, later, [{ target: "mail-mcp", url: "https://m", ok: true, code: 200, latencyMs: 10, error: null }]);
    assert.equal(awake.some((o) => o.key === "checkin:stale-pc-conn" && o.ok === false), true);
  });

  it("places every item in the real generated estate registry with 0 Unplaced, 0 duplicates, and honest off statuses", () => {
    const m = systemMap(realRegistry as unknown as Record<string, unknown>, [], []);
    assert.equal(m.Unplaced.length, 0);
    const all = [...m.PC, ...m.VM, ...m.Cloud];
    assert.equal(all.length, new Set(all.map((e) => e.id)).size, "duplicate IDs remain in system_map");
    for (const e of all) {
      assert.ok(["ok", "warn", "bad", "off"].includes(e.status), `${e.id}: invalid status ${e.status}`);
    }
    assert.ok(m.PC.some((e) => e.id === "clinical-rag"), "clinical-rag should be placed in PC per WS1 6e8e850");
    assert.equal(all.find((e) => e.id === "grokbot")?.status, "off");
    assert.match(all.find((e) => e.id === "grokbot")?.detail ?? "", /paused/);
    assert.equal(all.find((e) => e.id === "grok-cli")?.status, "off");
    assert.match(all.find((e) => e.id === "grok-cli")?.detail ?? "", /paused/);
    for (const id of ["onepassword", "composio", "parallel-search", "cloud-browser", "supabase", "chatgpt-work", "screen-control"]) {
      assert.equal(all.find((e) => e.id === id)?.status, "off", `${id} should stay honest off`);
    }
  });
});

describe("hub page wiring", () => {
  it("parses and registers the new views without innerHTML of data", () => {
    assert.doesNotThrow(() => new Function(HUB_JS));
    for (const v of ["decide", "pctile:pcTile", "hostmap"]) assert.ok(HUB_JS.includes(v), v);
    const block = HUB_JS.slice(HUB_JS.indexOf("/* ===== F206"), HUB_JS.indexOf("/* ===== hub v3"));
    assert.doesNotMatch(block, /innerHTML/);
  });
});
