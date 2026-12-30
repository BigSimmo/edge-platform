import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { HUB_JS, HUB_LOGIC_JS } from "../src/hubPage.ts";
import { HUB_SW_JS, HUB_SW_SHELL, HUB_OFFLINE_HTML } from "../src/hubPwa.ts";
import { buildHubV3, renderHubHtml, hubHostRouteAllowed } from "../src/hub.ts";
import { PLAN_PHASES, phaseStatus, isPhaseCheckin } from "../src/hubPlan.ts";
import { backupKinds, newestRegular, buildNeedsYou, expiryRadar, rulesNeeds } from "../src/hubPanels.ts";
import { weeklyReview } from "../src/hubExtras.ts";
import { listBackups, listNewestBackupsPerKind } from "../src/backups.ts";
import { EdgeHubState } from "../src/state.ts";
import type { BackupSnapshotMeta, Env } from "../src/types.ts";

const L = new Function(`${HUB_LOGIC_JS}; return {themeColor,applyThemeMeta,freshness,matchesQuery,mergeNeeds,subLabel};`)() as any;
const now = Date.parse("2026-12-19T12:00:00Z");
const ci = (agent: string, kind: string, status: string, observed = status, extra: object = {}) =>
  ({ agent, kind, status, observed, last_seen_at: "2026-12-19T11:50:00Z", interval_min: 15, age_min: 10, lane: "system", note: null, ...extra }) as any;

describe("plan progress", () => {
  it("has seven phases; only phase 1 is in progress and no gate has passed by default", () => {
    const v = phaseStatus([]);
    assert.equal(v.length, 7);
    assert.deepEqual(v.map((p) => p.status), ["in_progress", ...Array(6).fill("not_started")]);
    assert.ok(v.every((p) => p.gate_label === "gate: not yet passed" && p.gate));
    assert.deepEqual(PLAN_PHASES[0].builds, ["B1", "B2", "B3", "B4", "B5"]);
  });
  it("passes a gate only on a fresh ok source check-in phase-N", () => {
    const v = phaseStatus([ci("phase-2", "source", "ok"), ci("phase-3", "agent", "ok"), ci("phase-4", "source", "ok", "stale"), ci("phase-5", "source", "fail")]);
    assert.equal(v[1].status, "done");
    assert.equal(v[1].gate_label, "gate: passed");
    assert.equal(v[2].gate_state, "not_passed");
    assert.equal(v[3].gate_state, "stale");
    assert.equal(v[3].status, "not_started");
    assert.equal(v[4].gate_state, "failing");
    assert.ok(isPhaseCheckin({ agent: "phase-1", kind: "source" }) && !isPhaseCheckin({ agent: "phase-1", kind: "agent" }));
  });
});

describe("needs you", () => {
  const base = { issues: [], backupAgeHours: 3, estopStopped: false as boolean | null };
  it("is empty when everything is fine", () => {
    assert.deepEqual(buildNeedsYou({ ...base, checkins: [ci("a", "agent", "ok")] }).items, []);
  });
  it("lists faults, stale, tasks waiting on josh, old backups and ESTOP, worst first", () => {
    const n = buildNeedsYou({
      checkins: [ci("codex-cloud", "agent", "fail"), ci("dot", "agent", "ok", "stale", { age_min: 50 }), ci("mail-mcp", "connection", "fail"), ci("phase-1", "source", "fail")],
      issues: [{ id: "1", identifier: "JOSA-9", title: "Approve retention", status: "in_review", owner_waiting: true }, { id: "2", title: "x", status: "blocked", owner_waiting: false }] as any,
      backupAgeHours: 171, estopStopped: true,
    });
    const kinds = n.items.map((i) => i.kind);
    assert.deepEqual(kinds.slice(0, 3).sort(), ["estop", "fault", "fault"]);
    assert.ok(kinds.indexOf("waiting_you") < kinds.indexOf("stale"));
    assert.ok(n.items.some((i) => i.id === "agent-codex-cloud") && n.items.some((i) => i.id === "cn-checkin-mail-mcp"));
    assert.ok(n.items.some((i) => i.kind === "backup") && !n.items.some((i) => /phase/.test(i.id)));
    assert.equal(n.items.filter((i) => i.kind === "waiting_you").length, 1);
  });
  it("fails closed on unknown ESTOP and no backups", () => {
    const n = buildNeedsYou({ checkins: [], issues: [], backupAgeHours: null, estopStopped: null });
    assert.deepEqual(n.items.map((i) => i.sev), ["bad", "bad"]);
  });
  it("turns failing rules checks into items and redacts secrets in titles", () => {
    const rep: any = { as_of: "x", families: [{ files: [{ path: "guards/a.md", agents: [{ agent: "hermes-cloud", working: "fail", consistent: "pass" }, { agent: "b", working: "pass", consistent: "pass" }] }, { path: "ok.md", agents: [{ agent: "b", working: "pass", consistent: "pass" }] }] }] };
    const r = rulesNeeds(rep);
    assert.equal(r.length, 1);
    assert.equal(r[0].id, "rf-guards-a-md");
    assert.match(r[0].detail, /Hermes Cloud/);
    const t = buildNeedsYou({ checkins: [], issues: [{ id: "1", title: "token sk-abcdefghijklmnopqrstuvwxyz123456 leaked", status: "in_review", owner_waiting: true }] as any, backupAgeHours: 1, estopStopped: false });
    assert.ok(!/sk-abcdefghijkl/.test(JSON.stringify(t)));
  });
  it("client merge lets live items replace server ones and sorts by severity", () => {
    const m = L.mergeNeeds([{ id: "a", sev: "warn" }, { id: "b", sev: "need" }], [{ id: "a", sev: "bad" }]);
    assert.deepEqual(m.map((i: any) => i.id + i.sev), ["abad", "bneed"]);
  });
});

describe("stale greying and panels", () => {
  it("greys after 15 minutes and marks no-data as unknown", () => {
    assert.equal(L.freshness(2, 0, "ok"), "fresh");
    assert.equal(L.freshness(14, 2, "ok"), "stale");
    assert.equal(L.freshness(9999, 0, "ok"), "unknown");
    assert.equal(L.freshness(9999, 0, "off"), "unknown");
  });
  it("keeps the newest backup per kind and marks old ones stale", () => {
    const mk = (label: string, h: number) => ({ id: label, label, created_at: new Date(now - h * 3600000).toISOString(), size_bytes: 1, sha256: "", storage_backend: "r2", key_version: "1" }) as any;
    const k = backupKinds([mk("paperclip-db-2026-12-19", 5), mk("paperclip-db-2026-12-18", 29), mk("hermes-vault-2026-12-15", 171), mk("before-5901fb6d", 1), mk("weekly-edge-backup-test", 1)], now);
    // A stale daily copy stays stale. A copy taken before a change, or a test, is not a regular one.
    assert.deepEqual(k.map((x) => [x.kind, x.stale]), [["hermes-vault", true], ["paperclip-db", false]]);
    const snap = backupKinds([mk("snapshot-20261228-135849", 46)], now);
    assert.equal(snap[0]?.kind, "snapshot");
    assert.equal(snap[0]?.max_age_hours, 192);
    assert.equal(snap[0]?.stale, false);
    const review = weeklyReview({
      nowIso: new Date(now).toISOString(),
      rules: { source: { state: "ok" }, totals: { files: 1, agents: 1, problems: 0 } } as any,
      docs: { total: 1, overdue: 0, due_soon: 0 } as any,
      threads: { known: true, total: 0, items: [], owners_connected: false },
      agentsStale: 0, agentsFailing: 0, backupAgeHours: 46, backupMaxAgeHours: 192, estopStopped: false,
    });
    assert.equal(review.lines.find((l) => l.area === "Backups")?.status, "ok");
    const mixed = [mk("snapshot-20261228-135849", 46), mk("paperclip-db-2026-12-28", 50)];
    const mixedKinds = backupKinds(mixed, now);
    assert.equal(mixedKinds.find((x) => x.kind === "snapshot")?.stale, false);
    assert.equal(mixedKinds.find((x) => x.kind === "paperclip-db")?.stale, true);
    const mixedReview = weeklyReview({
      nowIso: new Date(now).toISOString(),
      rules: { source: { state: "ok" }, totals: { files: 1, agents: 1, problems: 0 } } as any,
      docs: { total: 1, overdue: 0, due_soon: 0 } as any,
      threads: { known: true, total: 0, items: [], owners_connected: false },
      agentsStale: 0, agentsFailing: 0, backupAgeHours: 46, backupMaxAgeHours: 192, backupKinds: mixedKinds, estopStopped: false,
    });
    assert.equal(mixedReview.lines.find((l) => l.area === "Backups")?.status, "bad");
    assert.match(mixedReview.lines.find((l) => l.area === "Backups")?.text ?? "", /paperclip-db/);
    const crowded = [
      mk("snapshot-20261228-135849", 46),
      mk("switchboard-db-2026-12-22", 200),
      ...Array.from({ length: 11 }, (_, i) => mk(`kind-${String.fromCharCode(97 + i)}-2026-12-30`, 2)),
    ];
    const crowdedKinds = backupKinds(crowded, now);
    assert.equal(crowdedKinds.length, 13);
    assert.equal(crowdedKinds.find((x) => x.kind === "switchboard-db")?.stale, true);
    const crowdedReview = weeklyReview({
      nowIso: new Date(now).toISOString(),
      rules: { source: { state: "ok" }, totals: { files: 1, agents: 1, problems: 0 } } as any,
      docs: { total: 1, overdue: 0, due_soon: 0 } as any,
      threads: { known: true, total: 0, items: [], owners_connected: false },
      agentsStale: 0, agentsFailing: 0, backupAgeHours: 2, backupMaxAgeHours: 36, backupKinds: crowdedKinds, estopStopped: false,
    });
    assert.equal(crowdedReview.lines.find((l) => l.area === "Backups")?.status, "bad");
    assert.match(crowdedReview.lines.find((l) => l.area === "Backups")?.text ?? "", /switchboard-db/);
    assert.equal(newestRegular([mk("before-5901fb6d", 1), mk("snapshot-20261219-193021", 135)])!.label, "snapshot-20261219-193021");
    assert.equal(newestRegular([mk("before-5901fb6d", 1)]), null);
    assert.equal(k[1].age_hours, 5);
  });
  it("keeps a stale kind when 30 newer snapshots of another kind fill the recent list", async () => {
    const db = new DatabaseSync(":memory:");
    const kvStorage = new Map<string, unknown>();
    const ctx = {
      blockConcurrencyWhile(fn: () => Promise<void>) { return fn(); },
      storage: {
        async get(key: string) { return kvStorage.get(key); },
        async put(key: string, val: unknown) { kvStorage.set(key, val); },
        async delete(key: string) { kvStorage.delete(key); },
        sql: {
          exec(query: string, ...args: (string | number | null)[]) {
            if (!args.length && /CREATE TABLE/.test(query)) {
              db.exec(query);
              return;
            }
            const rows = db.prepare(query).all(...args);
            return { toArray: () => rows, one: () => rows[0] };
          },
        },
        transactionSync(fn: () => unknown) {
          db.exec("BEGIN");
          try {
            const val = fn();
            db.exec("COMMIT");
            return val;
          } catch (err) {
            db.exec("ROLLBACK");
            throw err;
          }
        },
      },
    } as unknown as DurableObjectState;
    const d1 = new DatabaseSync(":memory:");
    const env = {
      OPS_DB: {
        prepare(sql: string) {
          let params: unknown[] = [];
          const stmt = {
            bind(...args: unknown[]) { params = args; return stmt; },
            async run() { const res = d1.prepare(sql).run(...(params as [])); return { success: true, meta: { changes: Number(res.changes) } }; },
            async all<T = Record<string, unknown>>() { return { success: true, results: d1.prepare(sql).all(...(params as [])) as T[], meta: {} }; },
            async first<T = Record<string, unknown>>() { return (d1.prepare(sql).get(...(params as [])) as T | undefined) ?? null; },
            async raw() { return []; },
          };
          return stmt;
        },
        async batch(stmts: Array<{ run(): Promise<unknown> }>) { return Promise.all(stmts.map((s) => s.run())); },
        async exec(sql: string) { d1.exec(sql); return { count: 1, duration: 1 }; },
      },
      OAUTH_KV: { get: async () => null, put: async () => {}, delete: async () => {} },
    } as unknown as Env;
    const state = new EdgeHubState(ctx, env);
    (env as { HUB_STATE: unknown }).HUB_STATE = {
      idFromName: () => "primary",
      get: () => state,
    };
    const snap = (id: string, label: string, hours: number): BackupSnapshotMeta => ({
      id, label, created_at: new Date(now - hours * 3600000).toISOString(), size_bytes: 1, sha256: "a", storage_backend: "r2", key_version: "1",
    });
    try {
      await state.recordBackupSnapshot(snap("stale-switchboard", "switchboard-db-2026-12-11", 200));
      for (let i = 0; i < 30; i++) {
        await state.recordBackupSnapshot(snap(`fresh-snapshot-${i}`, `snapshot-20261219-${String(i).padStart(2, "0")}0000`, 1 + i / 100));
      }
      const recent = await listBackups(env, 30);
      assert.equal(recent.length, 30);
      assert.equal(recent.some((row) => row.label.startsWith("switchboard-db")), false);
      const newestPerKind = await listNewestBackupsPerKind(env);
      assert.equal(newestPerKind.some((row) => row.label.startsWith("switchboard-db")), true);
      const kinds = backupKinds(newestPerKind, now);
      assert.equal(kinds.find((row) => row.kind === "switchboard-db")?.stale, true);
      const v3 = await buildHubV3(env, now);
      assert.equal(v3.review?.lines.find((line) => line.area === "Backups")?.status, "bad");
      assert.match(v3.review?.lines.find((line) => line.area === "Backups")?.text ?? "", /switchboard-db/);
    } finally {
      db.close();
      d1.close();
    }
  });
  it("expiry radar is not connected until the registry carries a date", () => {
    assert.deepEqual(expiryRadar({ connections: [{ id: "a", name: "A", expiresOn: null }] }, now), { connected: false, items: [] });
    const r = expiryRadar({ connections: [{ id: "b", name: "B", expiresOn: "2026-12-29" }, { id: "a", name: "A", expiresOn: "2026-12-10" }] }, now);
    assert.deepEqual(r.items.map((i) => [i.id, i.days_left]), [["a", -10], ["b", 9]]);
  });
  it("filters by every word and dedupes the Agent label", () => {
    assert.ok(L.matchesQuery("Hermes Cloud · system", "hermes sys") && !L.matchesQuery("Hermes", "dot"));
    assert.equal(L.subLabel("Agent", "agent"), "Agent");
    assert.equal(L.subLabel("Agent", "not reported"), "Agent");
  });
});

describe("theme-color follows the toggle", () => {
  const meta = (media: string | null) => { const a: Record<string, string> = media ? { media } : {}; return { a, setAttribute: (k: string, v: string) => { a[k] = v; }, removeAttribute: (k: string) => { delete a[k]; } }; };
  it("sets every theme-color meta and drops the media query", () => {
    const ms = [meta("(prefers-color-scheme: light)"), meta("(prefers-color-scheme: dark)")];
    assert.equal(L.applyThemeMeta("dark", ms), "#0e1217");
    assert.ok(ms.every((m) => m.a.content === "#0e1217" && !("media" in m.a)));
    L.applyThemeMeta("light", ms);
    assert.ok(ms.every((m) => m.a.content === "#eceff3"));
  });
  it("is wired to the toggle and the initial theme, and the page ships both metas", async () => {
    assert.match(HUB_JS, /function setTheme\(t\)\{applyTheme\(t\)/);
    assert.match(HUB_JS, /applyTheme\(th\|\|/);
    const html = await renderHubHtml("n", { ok: true, via: "access", user: "a@b.c" }).text();
    assert.equal((html.match(/name="theme-color"/g) ?? []).length, 2);
  });
});

describe("service worker caches no signed-in content", () => {
  const html = "<html>josh@example.com</html>";
  function run(url: string, mode: string, fetchFn = async () => new Response(html)) {
    const puts: unknown[] = [];
    const listeners: Record<string, Function> = {};
    const caches = { open: async () => ({ addAll: async () => {}, put: (...a: unknown[]) => puts.push(a) }), match: async () => undefined, keys: async () => [], delete: async () => true };
    const self = { addEventListener: (n: string, f: Function) => { listeners[n] = f; }, location: { origin: "https://hub.joshsimpson.me" }, skipWaiting() {}, clients: { claim() {} } };
    new Function("self", "caches", "fetch", HUB_SW_JS)(self, caches, fetchFn);
    let responded: Promise<Response> | null = null;
    listeners.fetch({ request: { method: "GET", url, mode }, respondWith: (p: Promise<Response>) => { responded = p; } });
    return { puts, responded: responded as Promise<Response> | null };
  }
  it("never stores navigations or API calls", async () => {
    for (const path of ["/", "/hub", "/hub-api/summary"]) {
      const r = run("https://hub.joshsimpson.me" + path, path === "/hub-api/summary" ? "cors" : "navigate");
      assert.equal(r.puts.length, 0);
    }
  });
  it("only lists static public assets and its offline page has no data", () => {
    assert.deepEqual([...HUB_SW_SHELL].sort(), ["/apple-touch-icon.png", "/icon-192.png", "/icon-512.png", "/icon-maskable-512.png", "/icon.svg", "/manifest.webmanifest"]);
    const [install, afterInstall] = HUB_SW_JS.split('self.addEventListener("activate"');
    assert.equal(install.match(/\.put\(/g)?.length, 1);
    assert.ok(install.includes("SHELL.map(async (u) =>") && install.includes("await c.put(u, res)"));
    assert.doesNotMatch(afterInstall, /\.(?:put|add|addAll)\(/);
    assert.ok(!/@/.test(HUB_OFFLINE_HTML) && /1Password/.test(HUB_OFFLINE_HTML));
  });
  it("serves the emergency card on an offline navigation", async () => {
    const { responded } = run("https://hub.joshsimpson.me/", "navigate", async () => { throw new Error("Offline"); });
    assert.ok(responded);
    const response = await responded;
    assert.equal(response.status, 503);
    const body = await response.text();
    assert.match(body, /Stop everything.*\/go in the hub.*Lost or stolen phone.*1Password/);
    assert.doesNotMatch(body, /@/);
  });
});

describe("hub host and page safety", () => {
  it("adds no routes and no inline handlers or external hosts", async () => {
    assert.equal(hubHostRouteAllowed("GET", "/hub-api/plan"), false);
    assert.equal(hubHostRouteAllowed("POST", "/hub-api/v3"), false);
    const html = await renderHubHtml("n", { ok: true, via: "access", user: "a@b.c" }).text();
    assert.ok(!/\son[a-z]+=/.test(html.replace(/<script[\s\S]*<\/script>/, "")));
    assert.ok(!/https?:\/\/(?!hub\.joshsimpson\.me)/.test(html.replace(/<script[\s\S]*<\/script>/, "").replace(/<style[\s\S]*<\/style>/, "")));
    assert.ok(!/<button[^>]*(?:method|POST)/i.test(html));
  });
  it("renders the emergency card from static text with no secrets", () => {
    assert.match(HUB_JS, /function openEmerg/);
    // The emergency card itself must make no request; the search palette (JOSA-951) legitimately POSTs to /hub-api/search.
    const emerg = HUB_JS.slice(HUB_JS.indexOf("function openEmerg"), HUB_JS.indexOf("function openPal"));
    assert.ok(emerg.length > 0);
    assert.doesNotMatch(emerg, /fetch\(/);
  });
});
