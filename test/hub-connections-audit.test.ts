import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { buildHubSummary } from "../src/hub.ts";
import { BACKUP_MAX_AGE_H, WEEKLY_BACKUP_MAX_AGE_H, backupKinds, backupMaxAgeHours, buildNeedsYou } from "../src/hubPanels.ts";
import { HUB_JS } from "../src/hubPage.ts";
import { NOT_CONNECTED } from "../src/hubExtras.ts";
import type { BackupSnapshotMeta, Env } from "../src/types.ts";

class Element {
  nodeType = 1;
  className = "";
  textContent = "";
  children: Array<Element | string> = [];
  attrs: Record<string, string> = {};
  hidden = false;
  append(...children: Array<Element | string>) { this.children.push(...children); }
  setAttribute(key: string, value: string) { this.attrs[key] = value; }
  removeAttribute(key: string) { delete this.attrs[key]; }
  replaceChildren(...children: Array<Element | string>) { this.children = children; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  addEventListener() {}
  focus() {}
  get firstChild() { return this.children[0]; }
  get style() { return {}; }
}

const elements = (node: Element | string): Element[] =>
  typeof node === "string" ? [] : [node, ...node.children.flatMap(elements)];
const textOf = (node: Element | string): string =>
  typeof node === "string" ? node : node.textContent + node.children.map(textOf).join("");

function createMemoryD1(): D1Database {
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

const NOW = Date.parse("2026-12-27T11:00:00Z");
const mkSnap = (label: string, hoursAgo: number): BackupSnapshotMeta => ({
  id: label, label, created_at: new Date(NOW - hoursAgo * 3_600_000).toISOString(), size_bytes: 2048, sha256: "abc", storage_backend: "r2", key_version: "1",
});

function loadUi() {
  const overlay = new Element();
  const drawer = new Element();
  const doc = {
    querySelector: () => overlay,
    createElement: () => new Element(),
    createTextNode: (t: string) => t,
  };
  class Clock extends Date { static now() { return NOW; } }
  return new Function(
    "document", "Date", "performance", "navigator", "window", "drawer",
    "let h;const catalogueCard=()=>h('section',{c:'card'});\nreturn " + HUB_JS.split("/* ===== events ===== */")[0].replace("dlg=ov.querySelector('.dlg')", "dlg=drawer").replace("const h=(", "h=(") +
      "return {load:d=>{D=build(d);return R},build3,today,agents,conns,review,estateInventory,L};})();",
  )(doc, Clock, { now: () => 0 }, { userAgent: "Test", maxTouchPoints: 0 }, {}, drawer);
}

describe("hub connections and UI audit fixes", () => {
  it("points L.pc at the Paperclip web app rather than the machine MCP endpoint", () => {
    const ui = loadUi();
    assert.equal(ui.L.pc[1], "https://paperclip.joshsimpson.me/");
    assert.doesNotMatch(HUB_JS, /L=\{pc:\['Paperclip','https:\/\/paperclip-mcp\.joshsimpson\.me/);
  });

  it("removes library and board from NC and wires honest live cards and review prompts", () => {
    assert.match(NOT_CONNECTED.pending_prompts.will_show, /\/hub-api\/summary/);
    assert.equal(NOT_CONNECTED.pending_prompts.connected, false);
    const ui = loadUi();
    const R = ui.load({
      generated_at: new Date(NOW).toISOString(),
      library: {
        binding_configured: true,
        written_answers_off: true,
        monitor_status: "up",
        tools_status: null,
        daily_test: { status: "fail", last_seen_at: new Date(NOW - 3_600_000).toISOString(), note: "expected document not in top 5" },
      },
      prompts: { known: true, count: 1, items: [{ id: "p1", agent: "Hermes Cloud", kind: "Deploy", since: new Date(NOW - 7_200_000).toISOString(), age_hours: 2 }], as_of: new Date(NOW).toISOString() },
      pc_health: { known: true, hosts: ["josh-pc"], last_seen_at: new Date(NOW - 60_000).toISOString(), observed: "ok", level: "warn", fields: [{ key: "disk", label: "Disk", value: "8% free · 15 GB free", level: "warn" }, { key: "cpu", label: "CPU", value: "25% recent average", level: "ok" }], helpers: [], not_reported: [], metrics_at: null, uptime_hours: null },
      tiles: {
        agents: { items: [] },
        connections: { items: [{ name: "zotero-mcp", source: "monitor", via: "edge monitor", status: "ok", as_of: new Date(NOW).toISOString(), heartbeat_expires_at: NOW + 60_000 }] },
      },
      registry: { connections: [{ id: "zotero", name: "zotero", signInMethod: "service credential", expiresOn: null }] },
      daily_checks: { day: "2026-12-27", expiryThresholds: 0, taskErrors: 0, versions: [], connections: [{ id: "zotero", state: "ok" }, { id: "hermes-cloud", state: "failed" }, { id: "todoist", state: "unconfigured" }] },
    });
    assert.equal(R.library.kind, "Library status");
    assert.equal(R.library.status, "bad");
    assert.ok(R.library.facts.some(([k, v]: [string, string]) => k === "Written answers" && v === "Off (passages only)"));
    assert.equal(R.board.kind, "Paperclip comments");
    assert.notEqual(R.board.kind, "Not connected yet");

    const todayHtml = ui.today().map(textOf).join(" ");
    assert.match(todayHtml, /Open Agent talk/);
    assert.match(todayHtml, /PC health warning/);
    assert.match(todayHtml, /8% free · 15 GB free/);
    assert.match(todayHtml, /Passages only \(written answers off\)/);
    assert.doesNotMatch(todayHtml, /Agent talkNot connected yet/);

    const agentsHtml = ui.agents().map(textOf).join(" ");
    assert.match(agentsHtml, /Open Agent talk/);
    assert.doesNotMatch(agentsHtml, /Agent talkNot connected yet/);

    const connsText = ui.conns().map(textOf).join(" ");
    assert.match(connsText, /1 ok, 1 failed, 1 unconfigured/);
    // zotero registry connection matches live cn-monitor-zotero-mcp badge ("working") instead of grey fallback
    const invBadges = ui.estateInventory(["connections"]).flatMap(elements).filter((e: Element) => e.className.startsWith("sg "));
    assert.equal(invBadges.length, 1);
    assert.equal(invBadges[0].className, "sg ok");

    // Verify expanded CONN_ALIAS mappings in classic Hub estateInventory
    const uiAlias = loadUi();
    uiAlias.load({
      generated_at: new Date(NOW).toISOString(),
      tiles: {
        agents: { items: [] },
        connections: {
          items: [
            { name: "mail-mcp", source: "monitor", via: "edge monitor", status: "ok", as_of: new Date(NOW).toISOString(), heartbeat_expires_at: NOW + 60_000 },
            { name: "paperclip-hub", source: "monitor", via: "edge monitor", status: "ok", as_of: new Date(NOW).toISOString(), heartbeat_expires_at: NOW + 60_000 },
            { name: "josh-mcp-gateway", source: "monitor", via: "edge monitor", status: "ok", as_of: new Date(NOW).toISOString(), heartbeat_expires_at: NOW + 60_000 },
            { name: "pc-health-metrics", source: "checkin", via: "windows-pc", status: "ok", as_of: new Date(NOW).toISOString(), heartbeat_expires_at: NOW + 60_000 },
          ],
        },
      },
      registry: {
        connections: [
          { id: "outlook-local", name: "outlook-local" },
          { id: "josh-gateway", name: "josh-gateway" },
        ],
        servers: [
          { id: "paperclip-cloud", name: "Paperclip Cloud VM" },
          { id: "windows-pc", name: "Windows PC" },
        ],
      },
    });
    const aliasBadges = uiAlias.estateInventory(["connections", "servers"]).flatMap(elements).filter((e: Element) => e.className.startsWith("sg "));
    assert.equal(aliasBadges.length, 4);
    for (const b of aliasBadges) assert.equal(b.className, "sg ok");

    ui.build3({ review: { as_of: new Date(NOW).toISOString(), headline: "ok", lines: [] }, not_connected: NOT_CONNECTED });
    const reviewText = ui.review().map(textOf).join(" ");
    assert.match(reviewText, /Hermes Cloud is waiting for your approval/);
    assert.doesNotMatch(reviewText, /Not connected yet/);
  });

  it("uses 192 h for weekly backups and keeps 36 h for daily backups", async () => {
    assert.equal(backupMaxAgeHours("paperclip-weekly"), WEEKLY_BACKUP_MAX_AGE_H);
    assert.equal(backupMaxAgeHours("weekly-archive"), WEEKLY_BACKUP_MAX_AGE_H);
    assert.equal(backupMaxAgeHours("paperclip-db"), BACKUP_MAX_AGE_H);
    assert.equal(backupMaxAgeHours("snapshot"), WEEKLY_BACKUP_MAX_AGE_H);

    const kinds = backupKinds([mkSnap("paperclip-weekly-2026-12-23", 100), mkSnap("hermes-weekly-2026-12-18", 200), mkSnap("paperclip-db-2026-12-25", 40)], NOW);
    const byKind = new Map(kinds.map((k) => [k.kind, k]));
    assert.equal(byKind.get("paperclip-weekly")?.stale, false);
    assert.equal(byKind.get("paperclip-weekly")?.max_age_hours, WEEKLY_BACKUP_MAX_AGE_H);
    assert.equal(byKind.get("hermes-weekly")?.stale, true);
    assert.equal(byKind.get("paperclip-db")?.stale, true);
    assert.equal(byKind.get("paperclip-db")?.max_age_hours, BACKUP_MAX_AGE_H);

    assert.equal(buildNeedsYou({ checkins: [], issues: [], backupAgeHours: 100, backupMaxAgeHours: WEEKLY_BACKUP_MAX_AGE_H, estopStopped: false }).items.length, 0);
    assert.equal(buildNeedsYou({ checkins: [], issues: [], backupAgeHours: 100, estopStopped: false }).items.some((i) => i.kind === "backup"), true);

    const weeklyOnlyEnv = {
      OPS_DB: createMemoryD1(),
      RAG_WRITTEN_ANSWERS: "off",
      PUBLIC_RAG_SEARCH: {},
      HUB_STATE: { idFromName: () => "p", get: () => ({ getSummary: async () => ({ monitors: [], inboxQueued: 0 }), listBackupSnapshots: async () => [mkSnap("paperclip-weekly-2026-12-23", 100)] }) },
    } as unknown as Env;
    const missing = await buildHubSummary(weeklyOnlyEnv, NOW);
    assert.equal(missing.tiles.backups.ok, false);
    assert.deepEqual(missing.tiles.backups.unread, ["paperclip"]);
    const { PAPERCLIP_BACKUP_STATE_KEY } = await import("../src/paperclipBackups.ts");
    const stamp = new Date(NOW).toISOString();
    const name = stamp.slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
    const summary = await buildHubSummary({ ...weeklyOnlyEnv, OAUTH_KV: {
      get: async (key: string) => key === PAPERCLIP_BACKUP_STATE_KEY ? JSON.stringify({
        last_result_ok: true, last_checked_at: stamp, last_newest_key: "daily/paperclip-cloud-" + name + ".tar.gz.age"
      }) : null
    } as unknown as KVNamespace }, NOW);
    assert.equal(summary.tiles.backups.ok, true);
    assert.equal(summary.tiles.backups.max_age_hours, WEEKLY_BACKUP_MAX_AGE_H);
    assert.equal(summary.library.binding_configured, true);
    assert.equal(summary.library.written_answers_off, true);
    assert.equal(summary.needs_you.items.some((i) => i.kind === "backup"), false);

    // >12 backup kinds: 12 weekly kinds alphabetically before a daily kind must still use 36 h.
    const kvEnv = {
      OAUTH_KV: {
        get: async (key: string) => key === PAPERCLIP_BACKUP_STATE_KEY ? JSON.stringify({
          last_result_ok: true, last_checked_at: stamp, last_newest_key: "daily/paperclip-cloud-" + name + ".tar.gz.age"
        }) : null,
      } as unknown as KVNamespace,
    };
    const twelveWeekly = Array.from({ length: 12 }, (_, i) => mkSnap(`${String.fromCharCode(97 + i)}-weekly-2026-12-25`, 50));
    const mixedEnv = {
      ...weeklyOnlyEnv,
      ...kvEnv,
      HUB_STATE: {
        idFromName: () => "p",
        get: () => ({
          getSummary: async () => ({ monitors: [], inboxQueued: 0 }),
          listBackupSnapshots: async () => [...twelveWeekly, mkSnap("z-daily-2026-12-25", 50)],
        }),
      },
    } as unknown as Env;
    const mixed = await buildHubSummary(mixedEnv, NOW);
    assert.equal(mixed.tiles.backups.max_age_hours, BACKUP_MAX_AGE_H);
    assert.equal(mixed.tiles.backups.ok, false);

    // A 13th one-off copy must not force daily policy when all regular kinds are weekly.
    const withOneOffEnv = {
      ...weeklyOnlyEnv,
      ...kvEnv,
      HUB_STATE: {
        idFromName: () => "p",
        get: () => ({
          getSummary: async () => ({ monitors: [], inboxQueued: 0 }),
          listBackupSnapshots: async () => [...twelveWeekly, mkSnap("z-manual-2026-12-25", 50)],
        }),
      },
    } as unknown as Env;
    const withOneOff = await buildHubSummary(withOneOffEnv, NOW);
    assert.equal(withOneOff.tiles.backups.max_age_hours, WEEKLY_BACKUP_MAX_AGE_H);
    assert.equal(withOneOff.tiles.backups.ok, true);

    // 13 regular weekly kinds stay on the 192 h weekly window.
    const allWeeklyEnv = {
      ...weeklyOnlyEnv,
      ...kvEnv,
      HUB_STATE: {
        idFromName: () => "p",
        get: () => ({
          getSummary: async () => ({ monitors: [], inboxQueued: 0 }),
          listBackupSnapshots: async () => [...twelveWeekly, mkSnap("m-weekly-2026-12-25", 50)],
        }),
      },
    } as unknown as Env;
    const allWeekly = await buildHubSummary(allWeeklyEnv, NOW);
    assert.equal(allWeekly.tiles.backups.max_age_hours, WEEKLY_BACKUP_MAX_AGE_H);
    assert.equal(allWeekly.tiles.backups.ok, true);
  });
});
