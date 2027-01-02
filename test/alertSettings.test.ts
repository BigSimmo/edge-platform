import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import worker from "../src/index.ts";
import { dispatchTelegramAlert } from "../src/alertBudget.ts";
import { ALERTS, changeAlertSetting, listAlertSettings, reportEndedSilences, serverAlertSettings } from "../src/alertSettings.ts";
import { listCheckins, recordCheckin, validateCheckin } from "../src/hub.ts";
import { ALERTS_JS } from "../src/hubAlerts.ts";
import { DEADMAN_KV_KEY, evaluateCloudDeadManAlarm, sendTelegramAlert } from "../src/monitor.ts";
import { createDefaultDeps } from "../src/incidents.ts";
import { ESTOP_KV_KEY, setGlobalEstop } from "../src/estop.ts";
import { observePaperclipAuth } from "../src/paperclipAuth.ts";
import type { Env } from "../src/types.ts";

const NOON = Date.parse("2026-12-23T04:00:00Z"); // 12:00 AWST
const NIGHT = Date.parse("2026-12-23T15:00:00Z"); // 23:00 AWST
const DAY = 86_400_000;

function memoryD1(): D1Database {
  const sqlite = new DatabaseSync(":memory:");
  const prepare = (sql: string) => {
    let params: unknown[] = [];
    const stmt = {
      bind(...args: unknown[]) { params = args; return stmt; },
      async run() { return { success: true, meta: { changes: Number(sqlite.prepare(sql).run(...(params as [])).changes) } }; },
      async all() { return { success: true, results: sqlite.prepare(sql).all(...(params as [])), meta: {} }; },
      async first() { return sqlite.prepare(sql).get(...(params as [])) ?? null; },
    };
    return stmt;
  };
  return { prepare, async batch(stmts: Array<{ run(): Promise<unknown> }>) { const out = []; for (const s of stmts) out.push(await s.run()); return out; } } as unknown as D1Database;
}
function memoryKv(): KVNamespace {
  const m = new Map<string, string>();
  return { async get(k: string, type?: unknown) { const v = m.get(k) ?? null; return v && type === "json" ? JSON.parse(v) : v; }, async put(k: string, v: string) { m.set(k, v); }, async delete(k: string) { m.delete(k); } } as unknown as KVNamespace;
}
const makeEnv = (extra: object = {}) => ({ OPS_DB: memoryD1(), OAUTH_KV: memoryKv(), HUB_STATE: { idFromName: () => "p", get: () => ({ recentStop: async () => null }) }, TELEGRAM_BOT_TOKEN: "synthetic", TELEGRAM_CHAT_ID: "1", ...extra }) as unknown as Env;

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
function captureTelegram(): string[] {
  const sent: string[] = [];
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    assert.match(String(url), /^https:\/\/api\.telegram\.org\//);
    sent.push(JSON.parse(String(init?.body)).text);
    return Response.json({ ok: true, result: { message_id: sent.length } });
  }) as typeof fetch;
  return sent;
}
const outage = (env: Env, nowMs = NOON, text = "RED: Connection down: mail-mcp.") => dispatchTelegramAlert(env, text, { category: "outage", nowMs });
const view = async (env: Env, id: string, nowMs = NOON) => ((await listAlertSettings(env, nowMs))!.alerts as any[]).find((a) => a.id === id);

describe("alert settings: what a choice does", () => {
  it("changes nothing until Josh makes a choice", async () => {
    const env = makeEnv(), sent = captureTelegram();
    assert.equal((await outage(env)).action, "sent_instant");
    assert.equal((await dispatchTelegramAlert(env, "x", { category: "routine_notice", nowMs: NOON })).action, "queued_digest");
    assert.equal(sent.length, 1);
    assert.equal((await view(env, "hub:outage")).last_at, NOON);
  });

  it("silences, counts what it held, comes back by itself and says so once in the daytime", async () => {
    const env = makeEnv(), sent = captureTelegram();
    await changeAlertSetting(env, { alert: "hub:outage", action: "silence", days: 1 }, NOON);
    assert.equal((await outage(env, NOON + 1)).action, "silenced");
    assert.equal(await sendTelegramAlert(env, "RED: x", { category: "outage", nowMs: NOON + 2 }), true, "callers must not retry it as a failed send");
    assert.deepEqual(sent, []);
    assert.equal((await view(env, "hub:outage")).held, 2);

    const push = async (t: string) => { sent.push(t); return true; };
    assert.equal(await reportEndedSilences(env, push, NOON + 60_000), 0, "still silenced");
    assert.equal(await reportEndedSilences(env, push, NIGHT + DAY), 0, "not at night");
    assert.equal(await reportEndedSilences(env, async () => false, NOON + DAY), 0, "a failed send is kept");
    assert.equal(await reportEndedSilences(env, push, NOON + DAY), 1);
    assert.match(sent[0], /"Something is down" has ended[\s\S]*2 alerts were held back/);
    assert.equal(await reportEndedSilences(env, push, NOON + DAY + 1), 0, "once only");
    assert.equal((await outage(env, NOON + DAY + 2)).action, "sent_instant");
  });

  it("two overlapping runs send one message between them", async () => {
    const env = makeEnv(), sent: string[] = [];
    captureTelegram();
    await changeAlertSetting(env, { alert: "hub:outage", action: "silence", days: 1 }, NOON);
    await outage(env, NOON + 1);
    const push = async (t: string) => { await new Promise((r) => setTimeout(r, 5)); sent.push(t); return true; };
    await Promise.all([reportEndedSilences(env, push, NOON + DAY), reportEndedSilences(env, push, NOON + DAY)]);
    assert.equal(sent.length, 1);
    await changeAlertSetting(env, { alert: "hub:outage", action: "silence", days: 1 }, NOON + DAY);
    await outage(env, NOON + DAY + 1);
    assert.equal(await reportEndedSilences(env, async () => { throw new Error("network"); }, NOON + 2 * DAY), 0);
    assert.equal(await reportEndedSilences(env, push, NOON + 2 * DAY), 1, "a send that threw is tried again");
  });

  it("keeps what a held alert said, filtered, and sends it if it can't be kept", async () => {
    const env = makeEnv(), sent = captureTelegram();
    await changeAlertSetting(env, { alert: "hub:outage", action: "route", value: "page" }, NOON);
    await outage(env, NOON, "RED: Connection down: mail-mcp. key sk-abcdefghijklmnopqrstuv");
    await outage(env, NOON + 1, "RED: Connection down: calendar-mcp.");
    await outage(env, NOON + 2, "RED: job failed for John Citizen UMRN A1234567");
    const held = (await listAlertSettings(env, NOON + 3))!.held as Array<{ name: string; text: string; at: number }>;
    assert.deepEqual(held.map((h) => h.at), [NOON + 2, NOON + 1, NOON]);
    assert.equal(held[1].text, "RED: Connection down: calendar-mcp.");
    assert.equal(held[0].name, "Something is down");
    assert.match(held[2].text, /mail-mcp/);
    assert.doesNotMatch(JSON.stringify(held), /abcdefghijkl|A1234567/);
    assert.match(held[0].text, /\[patient number hidden\]/);
    assert.deepEqual((await listAlertSettings(env, NOON + 31 * DAY))!.held, [], "gone after 30 days");
    assert.deepEqual(sent, []);
    await env.OPS_DB!.prepare("DROP TABLE alert_held").run();
    assert.equal((await outage(env)).action, "sent_instant");
  });

  it("turning an alert back on early also reports what was held", async () => {
    const env = makeEnv(), sent = captureTelegram();
    await changeAlertSetting(env, { alert: "hub:outage", action: "silence", days: 7 }, NOON);
    await outage(env, NOON + 1);
    await changeAlertSetting(env, { alert: "hub:outage", action: "unsilence" }, NOON + 2);
    assert.equal((await outage(env, NOON + 3)).action, "sent_instant");
    assert.equal(await reportEndedSilences(env, async (t) => { sent.push(t); return true; }, NOON + 4), 1);
  });

  it("moves an alert to the brief, the page only, or daytime only", async () => {
    const env = makeEnv(), sent = captureTelegram();
    await changeAlertSetting(env, { alert: "hub:outage", action: "route", value: "page" }, NOON);
    assert.equal((await outage(env)).action, "page_only");
    await changeAlertSetting(env, { alert: "hub:outage", action: "route", value: "brief" }, NOON);
    assert.equal((await outage(env)).action, "queued_digest");
    const queued = await env.OPS_DB!.prepare("SELECT text FROM alert_digest_queue").all<{ text: string }>();
    assert.deepEqual(queued.results.map((r) => r.text), ["Something is down"], "the alert's own text is not stored");
    await changeAlertSetting(env, { alert: "hub:outage", action: "route", value: "telegram" }, NOON);
    await changeAlertSetting(env, { alert: "hub:outage", action: "hours", value: "day" }, NOON);
    assert.equal((await outage(env, NIGHT)).action, "queued_digest");
    assert.equal(sent.length, 0);
    assert.equal((await outage(env, NOON)).action, "sent_instant");
    await changeAlertSetting(env, { alert: "hub:routine_notice", action: "route", value: "telegram" }, NOON);
    assert.equal((await dispatchTelegramAlert(env, "x", { category: "routine_notice", nowMs: NOON })).action, "sent_instant");
  });
});

describe("alert settings: what can never be held back", () => {
  it("still sends the dead-man, failed-backup and failed-restore alarms while everything else is silenced or page only", async () => {
    for (const change of [{ action: "silence", days: 14 }, { action: "route", value: "page" }]) {
      const env = makeEnv(), sent = captureTelegram();
      for (const a of ALERTS.filter((x) => !x.locked && x.routes.includes("page"))) await changeAlertSetting(env, { alert: a.id, ...change }, NOON);
      await env.OAUTH_KV.put(DEADMAN_KV_KEY, JSON.stringify({ last_seen_at: new Date(NOON - 3_600_000).toISOString(), source: "cron", alerted: false }));
      const result = await evaluateCloudDeadManAlarm(env, { nowMs: NOON });
      assert.deepEqual([result.triggered, result.alerted, sent.length], [true, true, 1]);
      assert.match(sent[0]!, /dead-man alarm/);
      for (const category of ["failed_backup", "failed_restore"]) {
        assert.equal((await dispatchTelegramAlert(env, "RED: backup check", { category, nowMs: NOON })).action, "sent_instant", category);
      }
      assert.notEqual((await outage(env)).action, "sent_instant", "the ordinary outage alert is still held");
    }
  });

  it("refuses every change to a locked alert, and ignores a row written some other way", async () => {
    const env = makeEnv(), sent = captureTelegram();
    const locked = ALERTS.filter((a) => a.locked).map((a) => a.id);
    assert.deepEqual(locked, ["server:stop", "hub:estop", "hub:secret_leak", "hub:phi_stop", "hub:guard_trip", "hub:dead_man", "hub:failed_backup", "hub:failed_restore", "hub:unknown", "server:watcher"]);
    for (const alert of locked) {
      for (const change of [{ action: "silence", days: 1 }, { action: "route", value: "page" }, { action: "hours", value: "day" }]) {
        await assert.rejects(changeAlertSetting(env, { alert, ...change }, NOON), /alert_locked/);
      }
      await env.OPS_DB!.prepare("INSERT INTO alert_prefs (alert, route, silenced_until) VALUES (?, 'page', ?)").bind(alert, NOON + DAY).run().catch(() => undefined);
    }
    await listAlertSettings(env, NOON); // makes the tables
    for (const alert of locked) await env.OPS_DB!.prepare("INSERT OR REPLACE INTO alert_prefs (alert, route, silenced_until) VALUES (?, 'page', ?)").bind(alert, NOON + DAY).run();
    for (const category of ["estop", "secret_leak", "phi_stop", "guard_trip", "unknown", "not-a-category", undefined]) {
      assert.equal((await dispatchTelegramAlert(env, "x", { category, nowMs: NIGHT })).action, "sent_instant", String(category));
    }
    assert.equal(sent.length, 7);
    assert.deepEqual((await serverAlertSettings(env, NOON))!.alerts, {}, "the server is never told to hold a locked alert");
  });

  it("safety or security wording gets through a silenced alert, and so does everything while the stop is on", async () => {
    const env = makeEnv(), sent = captureTelegram();
    await changeAlertSetting(env, { alert: "hub:outage", action: "silence", days: 14 }, NOON);
    for (const text of ["RED: guard-proxy down", "Emergency stop relay is silent", "A leaked key was found", "security check failed"]) {
      assert.equal((await outage(env, NOON, text)).action, "sent_instant", text);
    }
    assert.equal((await outage(env, NOON, "RED: clinical-rag down")).action, "silenced");
    await setGlobalEstop(env, { setBy: "test", source: "api", nowMs: NOON });
    assert.equal((await outage(env, NOON + 1)).action, "sent_instant", "stop on");
    await env.OAUTH_KV.put(ESTOP_KV_KEY, "{corrupt");
    assert.equal((await outage(env, NOON + 2)).action, "sent_instant", "stop unreadable");
    assert.equal(sent.length, 6);
  });

  it("a refused Paperclip key still reaches him when Something is down is silenced", async () => {
    const state = { recordPaperclipAuth: async () => true };
    const env = makeEnv({ HUB_STATE: { idFromName: () => "primary", get: () => state } as unknown as Env["HUB_STATE"] });
    const sent = captureTelegram();
    await changeAlertSetting(env, { alert: "hub:outage", action: "silence", days: 14 }, Date.now());
    await observePaperclipAuth(env, "tasks", true, Date.now());
    assert.equal(sent.length, 1);
  });

  it("needs an end date, within 90 days", async () => {
    const env = makeEnv();
    const silence = (extra: object) => changeAlertSetting(env, { alert: "hub:outage", action: "silence", ...extra }, NOON);
    for (const bad of [{}, { days: 0 }, { days: 365 }, { until: "never" }, { until: "2026-12-22" }, { until: "2027-02-31" }]) await assert.rejects(silence(bad), /end_date_required/);
    await assert.rejects(silence({ until: "2027-06-01" }), /end_date_too_far/);
    await silence({ until: "2027-01-05" });
    assert.equal((await view(env, "hub:outage")).silenced_until, Date.parse("2027-01-04T23:00:00Z"));
  });

  it("sends as before when settings can't be read", async () => {
    const sent = captureTelegram();
    const broken = { prepare() { throw new Error("D1 down"); }, async batch() { throw new Error("D1 down"); } } as unknown as D1Database;
    assert.equal((await outage(makeEnv({ OPS_DB: broken }))).action, "sent_instant");
    assert.equal((await outage(makeEnv({ OPS_DB: undefined }))).action, "sent_instant");
    assert.equal(sent.length, 2);
  });

  it("refuses a route the alert can't use", async () => {
    const env = makeEnv();
    await assert.rejects(changeAlertSetting(env, { alert: "hub:outage", action: "route", value: "pushover" }, NOON), /invalid_change/);
    await assert.rejects(changeAlertSetting(env, { alert: "server:main-disk", action: "route", value: "page" }, NOON), /invalid_change/);
    await assert.rejects(changeAlertSetting(env, { alert: "hub:nope", action: "silence", days: 1 }, NOON), /unknown_alert/);
  });
});

describe("alert settings: who can use it", () => {
  const TOKEN = "synthetic-edge-token";
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const enc = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const signIn = (aud = "owner-aud") => {
    const body = `${enc({ alg: "RS256", kid: "alerts" })}.${enc({ aud, email: "owner@example.test", iss: "https://alerts-fixture.cloudflareaccess.com", exp: Math.floor(Date.now() / 1000) + 60 })}`;
    return { "cf-access-jwt-assertion": `${body}.${sign("sha256", Buffer.from(body), privateKey).toString("base64url")}` };
  };
  const setup = () => {
    globalThis.fetch = (async () => Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "alerts", alg: "RS256" }] })) as typeof fetch;
    return makeEnv({ EDGE_HUB_TOKEN: TOKEN, ACCESS_TEAM_DOMAIN: "alerts-fixture.cloudflareaccess.com", HUB_ACCESS_AUD: "owner-aud", ACCESS_AUD: "dash-aud" });
  };
  const go = (env: Env, url: string, init: RequestInit = {}) => worker.fetch(new Request(url, init), env, {} as ExecutionContext);
  const API = "https://hub.joshsimpson.me/hub-api/alert-settings";
  const JSON_HEADERS = { "content-type": "application/json", "x-hub-action": "1" };
  const body = JSON.stringify({ alert: "hub:outage", action: "silence", days: 1 });

  it("only Josh's own hub sign-in can change anything", async () => {
    const env = setup();
    assert.equal((await go(env, API, { method: "POST", body, headers: JSON_HEADERS })).status, 401);
    assert.equal((await go(env, API, { method: "POST", body, headers: { ...JSON_HEADERS, authorization: `Bearer ${TOKEN}` } })).status, 401);
    assert.equal((await go(env, API, { method: "POST", body, headers: { ...JSON_HEADERS, ...signIn("dash-aud") } })).status, 401);
    assert.equal((await go(env, API, { method: "POST", body, headers: { "content-type": "application/json", ...signIn() } })).status, 403, "no custom header");
    assert.equal((await go(env, API, { method: "POST", body, headers: { ...JSON_HEADERS, origin: "https://evil.example", ...signIn() } })).status, 403);
    const ok = await go(env, API, { method: "POST", body, headers: { ...JSON_HEADERS, ...signIn() } });
    assert.equal(ok.status, 200);
    const saved = (await ok.json()) as any;
    assert.ok(saved.alerts.find((a: any) => a.id === "hub:outage").silenced_until > Date.now());
    assert.match(saved.changes[0].change, /^Silenced until /);
    assert.ok(!JSON.stringify(saved).includes("owner@example.test"));
    const bad = await go(env, API, { method: "POST", body: JSON.stringify({ alert: "hub:estop", action: "silence", days: 1 }), headers: { ...JSON_HEADERS, ...signIn() } });
    assert.deepEqual([bad.status, await bad.json()], [400, { error: "alert_locked" }]);
  });

  it("the page and list need sign-in", async () => {
    const env = setup();
    assert.equal((await go(env, "https://hub.joshsimpson.me/alerts")).status, 401);
    assert.equal((await go(env, API)).status, 401);
    const page = await go(env, "https://hub.joshsimpson.me/alerts", { headers: signIn() });
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy")!, /default-src 'none'/);
    assert.doesNotThrow(() => new Function(ALERTS_JS));
    assert.doesNotMatch(ALERTS_JS, /innerHTML|insertAdjacentHTML/);
  });

  it("the server reads its own choices with the hub token, and the page then says when", async () => {
    const env = setup();
    await changeAlertSetting(env, { alert: "server:main-disk", action: "route", value: "pushover" });
    await changeAlertSetting(env, { alert: "hub:outage", action: "route", value: "page" });
    const url = "https://edge.joshsimpson.me/api/alert-settings";
    assert.equal((await go(env, url)).status, 401);
    assert.equal((await listAlertSettings(env))!.server_read_at, null);
    const res = await go(env, url, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.deepEqual(((await res.json()) as any).alerts, { "main-disk": { route: "pushover", hours: "day", silencedUntil: null } });
    assert.ok((await listAlertSettings(env))!.server_read_at);
  });
});

describe("alert settings: review fixes (23 Dec 2026)", () => {
  it("moving Something is down to the page or the brief ends after a day by default, and shows when", async () => {
    for (const value of ["page", "brief"]) {
      const env = makeEnv(), sent = captureTelegram();
      await changeAlertSetting(env, { alert: "hub:outage", action: "route", value }, NOON);
      const shown = await view(env, "hub:outage");
      assert.equal(shown.route, value);
      assert.equal(shown.route_until, NOON + DAY);
      assert.notEqual((await outage(env, NOON + DAY - 1)).action, "sent_instant", value);
      assert.equal((await outage(env, NOON + DAY + 1)).action, "sent_instant", `${value}: normal delivery resumes`);
      const after = await view(env, "hub:outage", NOON + DAY + 1);
      assert.deepEqual([after.route, after.route_until], ["telegram", null]);
      assert.equal(sent.length, 1);
    }
  });

  it("lets Josh pick up to 7 days, never more, and a row with no end is treated as ended", async () => {
    const env = makeEnv(), sent = captureTelegram();
    const route = (extra: object) => changeAlertSetting(env, { alert: "hub:outage", action: "route", value: "page", ...extra }, NOON);
    await assert.rejects(route({ days: 8 }), /hold_too_long/);
    for (const bad of [0, -1, 1.5, "3"]) await assert.rejects(route({ days: bad }), /invalid_change/);
    await route({ days: 7 });
    assert.equal((await view(env, "hub:outage")).route_until, NOON + 7 * DAY);
    assert.equal((await outage(env, NOON + 7 * DAY - 1)).action, "page_only");
    assert.equal((await outage(env, NOON + 7 * DAY + 1)).action, "sent_instant");
    await env.OPS_DB!.prepare("UPDATE alert_prefs SET route_until = NULL WHERE alert = 'hub:outage'").run();
    assert.equal((await outage(env, NOON)).action, "sent_instant", "no end recorded means no hold");
    await changeAlertSetting(env, { alert: "hub:routine_notice", action: "route", value: "page" }, NOON);
    assert.equal((await view(env, "hub:routine_notice")).route_until, null, "routine alerts never reached the phone, so no end is needed");
    assert.equal(sent.length, 2);
  });

  it("backup, restore and missed check-in wording gets through, whatever category it came under", async () => {
    const env = makeEnv(), sent = captureTelegram();
    await changeAlertSetting(env, { alert: "hub:outage", action: "silence", days: 14 }, NOON);
    for (const text of ["Nightly backup job missed its check-in", "Restore test did not run", "No heartbeat from vm", "dead man switch tripped", "[EMAIL:HIGH] Backups overdue"]) {
      assert.equal((await outage(env, NOON, text)).action, "sent_instant", text);
    }
    await changeAlertSetting(env, { alert: "hub:email_notice", action: "silence", days: 14 }, NOON);
    assert.equal((await dispatchTelegramAlert(env, "[EMAIL:HIGH] Weekly backup report", { category: "email_notice", nowMs: NOON })).action, "queued_digest", "not silenced: it goes the way it did before settings");
    assert.equal((await outage(env, NOON, "OK: mail-mcp service restored")).action, "silenced", "an ordinary recovery can still be held");
    assert.equal(sent.length, 5);
  });

  it("normalises separators, and checks the full text when the sent text was cut short", async () => {
    const env = makeEnv(), sent = captureTelegram();
    await changeAlertSetting(env, { alert: "hub:outage", action: "silence", days: 14 }, NOON);
    for (const text of ["E stop relay quiet", "e-stop relay quiet", "e_stop relay quiet", "RED: x_guard down", "RED: paperclip_guard_proxy down"]) {
      assert.equal((await outage(env, NOON, text)).action, "sent_instant", text);
    }
    const cut = "RED: Connection down after one repair attempt: some-long-service";
    assert.equal((await outage(env, NOON, cut)).action, "silenced");
    assert.equal((await dispatchTelegramAlert(env, cut, { category: "outage", nowMs: NOON, fullText: `${cut}${"-x".repeat(80)}-estop-relay` })).action, "sent_instant");
    assert.equal(sent.length, 6);
  });

  it("an incident whose key names a guard past the cut still pages while outages are silenced", async () => {
    const env = makeEnv(), sent = captureTelegram();
    await changeAlertSetting(env, { alert: "hub:outage", action: "silence", days: 14 }, Date.now());
    const deps = createDefaultDeps(env, []);
    const key = `${"long-service-name-".repeat(20)}e_stop_relay`;
    await deps.alert({ key, opened_at: Date.now(), repair_result: "none" } as never, "down");
    assert.equal(sent.length, 1);
    assert.doesNotMatch(sent[0]!, /e_stop_relay/, "the sent text really was cut");
  });

  it("the outside watcher alarm is locked like the dead-man alarm", async () => {
    const env = makeEnv();
    for (const change of [{ action: "silence", days: 1 }, { action: "route", value: "telegram" }, { action: "hours", value: "day" }]) {
      await assert.rejects(changeAlertSetting(env, { alert: "server:watcher", ...change }, NOON), /alert_locked/);
    }
    await listAlertSettings(env, NOON);
    await env.OPS_DB!.prepare("INSERT INTO alert_prefs (alert, silenced_until) VALUES ('server:watcher', ?)").bind(NOON + DAY).run();
    assert.equal(((await serverAlertSettings(env, NOON))!.alerts as Record<string, unknown>).watcher, undefined);
  });

  it("tells Josh once, in the daytime, when a server silence ends, and not when he ends it himself", async () => {
    const env = makeEnv();
    const told: string[] = [];
    const send = async (t: string) => { told.push(t); return true; };
    await changeAlertSetting(env, { alert: "server:main-disk", action: "silence", days: 1 }, NOON);
    assert.equal(await reportEndedSilences(env, send, NOON + 1), 0, "still on");
    assert.equal(await reportEndedSilences(env, send, NIGHT + DAY), 0, "night: waits for the day");
    assert.equal(await reportEndedSilences(env, send, NOON + DAY + 1), 1);
    assert.match(told[0]!, /Server main disk filling" has ended/);
    assert.equal(await reportEndedSilences(env, send, NOON + DAY + 2), 0, "only once");
    await changeAlertSetting(env, { alert: "server:data-disk", action: "silence", days: 1 }, NOON);
    assert.equal(await reportEndedSilences(env, async () => false, NOON + DAY + 1), 0, "a failed send is given back");
    assert.equal(await reportEndedSilences(env, send, NOON + DAY + 2), 1);
    await changeAlertSetting(env, { alert: "server:telegram", action: "silence", days: 1 }, NOON);
    await changeAlertSetting(env, { alert: "server:telegram", action: "unsilence" }, NOON + 5);
    assert.equal(await reportEndedSilences(env, send, NOON + DAY + 3), 0);
    assert.equal(told.length, 2);
  });
});

describe("minor PC alerts", () => {
  const post = (env: Env, note: string, at = NOON) => recordCheckin(env, validateCheckin({ agent: "pc-minor-alerts", kind: "timer", host: "windows-pc", status: "ok", interval_min: 1440, note }), at);
  it("shows the day's counts, and never as an agent or a late job", async () => {
    const env = makeEnv();
    assert.equal((await listAlertSettings(env, NOON))!.minor, null, "nothing has arrived yet");
    const note = "14 minor alerts: PC disk space is getting low (3); Hermes Cloud had a background job problem (11)";
    await post(env, note);
    assert.deepEqual((await listAlertSettings(env, NOON))!.minor, { at: NOON, text: note });
    await recordCheckin(env, validateCheckin({ agent: "other-job", kind: "timer", status: "ok", interval_min: 60 }), NOON);
    for (const includeRetiredProof of [false, true]) {
      assert.deepEqual((await listCheckins(env, NOON + 30 * DAY, { includeRetiredProof }))!.map((c) => c.agent), ["other-job"], "a PC that is off raises nothing");
    }
    await post(env, "No minor alerts", NOON + DAY);
    assert.deepEqual((await listAlertSettings(env, NOON + DAY))!.minor, { at: NOON + DAY, text: "No minor alerts" });
  });
  it("shows nothing that isn't plain labels and counts", async () => {
    const env = makeEnv();
    for (const note of ["Backup failed at C:\\x", "2 minor alerts: see https://example.com (2)", "2 minor alerts: disk low", "1 minor alert: disk low (1); and then some free text", "3 minor alerts: code 12345 (3)"]) {
      await post(env, note);
      assert.equal((await listAlertSettings(env, NOON))!.minor, null, note);
    }
  });
});
