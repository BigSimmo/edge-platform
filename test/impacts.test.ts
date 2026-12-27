import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { IMPACTS, IMPACT_FALLBACK, impactFor, incidentKeyImpact } from "../src/impacts.ts";
import { buildHubSummary, recordCheckin, validateCheckin } from "../src/hub.ts";
import { buildMonitorTargets } from "../src/monitor.ts";
import { HUB_JS } from "../src/hubPage.ts";
import { createDefaultDeps } from "../src/incidents.ts";
import type { Env } from "../src/types.ts";

function memoryD1(): D1Database {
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
  return { prepare: prep, async batch(s: Array<{ run(): Promise<unknown> }>) { const out = []; for (const x of s) out.push(await x.run()); return out; }, async exec(sql: string) { db.exec(sql); return { count: 1, duration: 1 }; } } as unknown as D1Database;
}
function memoryKV(): KVNamespace {
  const m = new Map<string, string>();
  return { async get(k: string) { return m.get(k) ?? null; }, async put(k: string, v: string) { m.set(k, v); }, async delete(k: string) { m.delete(k); }, async list() { return { keys: [], list_complete: true }; } } as unknown as KVNamespace;
}
const NOW = Date.parse("2026-12-19T10:00:00Z");
const monitors = [
  { target: "paperclip-hub", status: "up", last_checked_at: new Date(NOW - 60_000).toISOString() },
  { target: "brand-new-thing", status: "up", last_checked_at: new Date(NOW - 60_000).toISOString() },
];
const stateStub = { getSummary: async () => ({ monitors, inboxQueued: 0 }), listBackupSnapshots: async () => [] };
const makeEnv = (): Env =>
  ({ OPS_DB: memoryD1(), OAUTH_KV: memoryKV(), EDGE_HUB_TOKEN: "t", PAPERCLIP_PUBLIC_URL: "https://paperclip-mcp.joshsimpson.me", HUB_STATE: { idFromName: () => "p", get: () => stateStub } }) as unknown as Env;

describe("what breaks if this is down: static map", () => {
  it("returns the line for a known id and the fallback for unknown ids", () => {
    assert.equal(impactFor("paperclip"), "Agents can't pick up or report tasks");
    assert.equal(impactFor("telegram"), "Alerts and approvals in Telegram stop");
    assert.equal(impactFor("no-such-thing"), IMPACT_FALLBACK);
    assert.equal(impactFor(""), IMPACT_FALLBACK);
    assert.equal(IMPACT_FALLBACK, "Impact not recorded yet");
    assert.equal(impactFor("constructor"), IMPACT_FALLBACK);
    assert.equal(impactFor("__proto__"), IMPACT_FALLBACK);
  });
  it("covers every configured monitor target", () => {
    const names = buildMonitorTargets({ PAPERCLIP_PUBLIC_URL: "https://p.example", OPENCLAW_PUBLIC_URL: "https://o.example", WARD_FLOW_URL: "https://w.example", COMMUNICATION_URL: "https://c.example", HERMES_AGENT_HEALTH_URL: "https://h.example" } as unknown as Env).map((t) => t.name);
    assert.ok(names.length >= 7);
    for (const n of names) assert.notEqual(impactFor(n), IMPACT_FALLBACK, `${n} has no impact entry`);
  });
  it("covers every registry connection in estate-registry.generated.json plus library-daily-test and sibling workers", async () => {
    const { default: reg } = await import("../src/estate-registry.generated.json", { with: { type: "json" } });
    assert.ok(reg.connections.length >= 49);
    for (const c of reg.connections) {
      assert.notEqual(impactFor(c.id), IMPACT_FALLBACK, `connection ${c.id} has no impact entry`);
    }
    for (const id of ["library-daily-test", "josh-mcp-gateway", "josh-telegram-bots", "josh-approval-notary"]) {
      assert.notEqual(impactFor(id), IMPACT_FALLBACK, `${id} has no impact entry`);
    }
  });
  it("entries are short, single-line, plain text", () => {
    for (const [id, line] of Object.entries(IMPACTS)) {
      assert.ok(line.length > 0 && line.length <= 90, `${id}: ${line.length}`);
      assert.ok(!/[\n\r<>]/.test(line) && !/\d{6,}/.test(line), id);
    }
  });
  it("maps an incident key to the impact of its target", () => {
    assert.equal(incidentKeyImpact("monitor:paperclip-hub"), impactFor("paperclip-hub"));
    assert.equal(incidentKeyImpact("checkin:telegram"), impactFor("telegram"));
    assert.equal(incidentKeyImpact("weird"), IMPACT_FALLBACK);
  });
});

describe("what breaks if this is down: summary and page", () => {
  it("adds impact to every monitor and connection item", async () => {
    const e = makeEnv();
    await recordCheckin(e, validateCheckin({ agent: "telegram", kind: "connection", interval_min: 60 }), NOW - 60_000);
    await recordCheckin(e, validateCheckin({ agent: "mystery-link", kind: "service", interval_min: 60 }), NOW - 60_000);
    const s = await buildHubSummary(e, NOW);
    const mon = s.tiles.monitors.items, conn = s.tiles.connections.items;
    assert.ok(mon.length >= 2 && conn.length >= 4);
    for (const i of [...mon, ...conn]) assert.equal(typeof (i as any).impact, "string");
    assert.equal(mon.find((m) => m.target === "paperclip-hub")!.impact, impactFor("paperclip-hub"));
    assert.equal(mon.find((m) => m.target === "brand-new-thing")!.impact, IMPACT_FALLBACK);
    assert.equal(conn.find((c) => c.name === "telegram")!.impact, "Alerts and approvals in Telegram stop");
    assert.equal(conn.find((c) => c.name === "mystery-link")!.impact, IMPACT_FALLBACK);
    assert.equal(conn.find((c) => c.name === "paperclip-hub")!.impact, impactFor("paperclip-hub"));
  });
  it("the page renders the line on the tile and in the popup, and its script still parses", () => {
    assert.doesNotThrow(() => new Function(HUB_JS));
    assert.match(HUB_JS, /If this is down: /);
    assert.match(HUB_JS, /Impact not recorded yet/);
    assert.match(HUB_JS, /c\.impact/);
  });
});

describe("what breaks if this is down: incident alert", () => {
  it("adds the impact line to the Telegram alert text", async () => {
    const real = globalThis.fetch;
    const sent: string[] = [];
    globalThis.fetch = (async (_u: unknown, init?: { body?: string }) => { sent.push(String(JSON.parse(String(init?.body)).text)); return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }); }) as typeof fetch;
    try {
      const env = { ...makeEnv(), TELEGRAM_BOT_TOKEN: "tok", TELEGRAM_CHAT_ID: "1" } as unknown as Env;
      const deps = createDefaultDeps(env, []);
      const inc = { key: "monitor:paperclip-hub", opened_at: NOW, state: "alerted", repair_result: "re-probe failed" } as any;
      await deps.alert(inc, "down");
      assert.equal(sent.length, 1);
      assert.match(sent[0], /^RED: Connection down after one repair attempt: monitor:paperclip-hub\./);
      assert.match(sent[0], /If this is down: Agents can't pick up or report tasks\./);
      await deps.alert({ ...inc, key: "monitor:unknown-x" }, "down");
      assert.match(sent[1], /If this is down: Impact not recorded yet\./);
    } finally { globalThis.fetch = real; }
  });
});
