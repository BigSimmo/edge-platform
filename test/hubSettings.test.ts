import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import worker from "../src/index.ts";
import { dispatchTelegramAlert, flushAlertDigest } from "../src/alertBudget.ts";
import { changeAlertSetting, decideHubAlert } from "../src/alertSettings.ts";
import { COMMAND_DIGEST_SENT_PREFIX, flushCommandDigest } from "../src/commandDigest.ts";
import { hubHostRouteAllowed } from "../src/hub.ts";
import { changeHubSetting, HUB_SETTINGS, HUB_SETTINGS_PATH, hubSettings, listHubSettings, quietConfig, settingOn } from "../src/hubSettings.ts";
import { NEVER_HOLD_CATEGORIES, parseQuietHours, shouldHold } from "../src/quietHours.ts";
import type { Env } from "../src/types.ts";

const at = (awst: string) => Date.parse(`2026-12-23T${awst}:00+08:00`);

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
function memoryKv() {
  const m = new Map<string, string>();
  return { m, async get(k: string, type?: unknown) { const v = m.get(k) ?? null; return v && type === "json" ? JSON.parse(v) : v; }, async put(k: string, v: string) { m.set(k, v); }, async delete(k: string) { m.delete(k); } };
}
const makeEnv = (extra: object = {}) => ({ OPS_DB: memoryD1(), OAUTH_KV: memoryKv(), HUB_STATE: { idFromName: () => "p", get: () => ({ recentStop: async () => null }) }, TELEGRAM_BOT_TOKEN: "synthetic", TELEGRAM_CHAT_ID: "1", ...extra }) as unknown as Env;
const brokenDb = { prepare() { throw new Error("down"); }, async batch() { throw new Error("down"); } } as unknown as D1Database;
const set = (env: Env, key: string, value: unknown) => changeHubSetting(env, { key, value });

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
function spyFetch(): string[] {
  const urls: string[] = [];
  globalThis.fetch = (async (url: unknown) => { urls.push(String(url)); return Response.json({ ok: true, result: { message_id: 1 } }); }) as typeof fetch;
  return urls;
}

describe("hub settings: the store", () => {
  it("starts as today, keeps a change and records it", async () => {
    const env = makeEnv();
    assert.deepEqual(await hubSettings(env), { quiet_start: "21:00", quiet_end: "07:00", decision_1: "07:30", decision_2: "17:30", morning_message: "on", morning_brief: "on", brief_mail: "on", job_guidelines: "on", job_docs: "on" });
    await set(env, "quiet_end", "09:00");
    const list = (await listHubSettings(env)) as any;
    assert.equal(list.settings.quiet_end, "09:00");
    assert.equal(list.changes[0].name, "Quiet hours end");
  });

  it("refuses anything that isn't on the list", async () => {
    const env = makeEnv();
    for (const [key, value] of [["quiet_start", "03:00"], ["quiet_end", "23:00"], ["quiet_end", "07:15"], ["morning_brief", true], ["morning_brief", "maybe"]] as const) await assert.rejects(set(env, key, value), /invalid_value/);
    for (const key of ["estop", "guard", "__proto__", "toString", ""]) await assert.rejects(set(env, key, "off"), /unknown_setting/);
    assert.ok(!Object.keys(HUB_SETTINGS).some((k) => /stop|guard|patient|secret|spend|backup|key/.test(k)));
  });

  it("falls back to the defaults on a bad row or a store that is down, and never shows a guess", async () => {
    const env = makeEnv();
    await set(env, "quiet_end", "09:00");
    await env.OPS_DB!.prepare("UPDATE hub_settings SET value = 'nonsense'").run();
    assert.equal((await hubSettings(env)).quiet_end, "07:00");
    const down = makeEnv({ OPS_DB: brokenDb });
    assert.equal(await settingOn(down, "job_docs"), true);
    assert.deepEqual(parseQuietHours(await quietConfig(down)), parseQuietHours(await quietConfig(makeEnv())));
    await assert.rejects(listHubSettings(down));
  });
});

describe("hub settings: what they change", () => {
  it("every quiet window that can be chosen is valid and never holds an urgent alert", async () => {
    for (const start of HUB_SETTINGS.quiet_start.values) for (const end of HUB_SETTINGS.quiet_end.values) {
      const cfg = { tz: "AWST", start, end, shifts: [] };
      assert.ok(parseQuietHours(cfg));
      for (const c of NEVER_HOLD_CATEGORIES) assert.equal(shouldHold(c, at("23:45"), cfg), false);
      assert.equal(shouldHold("digest", at("12:00"), cfg), false);
    }
  });

  it("the morning list waits for the end of quiet hours", async () => {
    const env = makeEnv();
    spyFetch();
    await dispatchTelegramAlert(env, "Synthetic notice", { category: "routine_notice", nowMs: at("06:00") });
    await set(env, "quiet_end", "09:00");
    assert.equal((await flushAlertDigest(env, at("08:55"))).due, false);
    assert.equal((await flushAlertDigest(env, at("09:00"))).telegramSent, true);
  });

  it("alerts held after 7:30 go out the same morning, when quiet hours end", async () => {
    const env = makeEnv();
    spyFetch();
    await set(env, "quiet_end", "11:00");
    await dispatchTelegramAlert(env, "Synthetic notice", { category: "routine_notice", nowMs: at("08:00") });
    assert.equal((await flushAlertDigest(env, at("10:55"))).due, false);
    assert.equal((await flushAlertDigest(env, at("11:00"))).itemCount, 1);
  });

  it("a store that never answers can't hold up the five-minute run", async () => {
    const hung = { prepare: () => ({}), batch: () => new Promise(() => {}) } as unknown as D1Database;
    assert.equal((await hubSettings(makeEnv({ OPS_DB: hung }), 20)).quiet_end, "07:00");
  });

  it("a daytime-only alert follows the new hours", async () => {
    const env = makeEnv();
    await changeAlertSetting(env, { alert: "hub:outage", action: "hours", value: "day" }, at("12:00"));
    const ask = async (t: string) => (await decideHubAlert(env, "outage", "Synthetic fault", at(t), async () => false)).decision;
    assert.equal(await ask("20:00"), "send");
    await set(env, "quiet_start", "19:00");
    assert.equal(await ask("20:00"), "brief");
    assert.equal(await ask("12:00"), "send");
  });

  it("the morning message can be off, and turning it on later doesn't send that day's", async () => {
    const env = makeEnv(), sent = spyFetch();
    await set(env, "morning_message", "off");
    assert.deepEqual(await flushCommandDigest(env, at("07:30"), at("07:30")), { due: false, sent: false });
    await set(env, "morning_message", "on");
    assert.equal((await flushCommandDigest(env, at("15:00"), at("15:00"))).sent, false);
    assert.deepEqual(sent, []);
    assert.ok((env.OAUTH_KV as any).m.has(`${COMMAND_DIGEST_SENT_PREFIX}2026-12-23`));
  });

  it("the guideline check is skipped by the daily run only while it is off", async () => {
    for (const value of ["off", "on"]) {
      const env = makeEnv(), urls = spyFetch(), jobs: Promise<unknown>[] = [];
      await set(env, "job_guidelines", value);
      await worker.scheduled({ cron: "0 1 * * *", scheduledTime: at("09:00") } as ScheduledController, env, { waitUntil: (p: Promise<unknown>) => jobs.push(p) } as unknown as ExecutionContext);
      await Promise.all(jobs);
      const rows = (await env.OPS_DB!.prepare("SELECT url FROM watcher_snapshots").all<{ url: string }>()).results;
      assert.equal(rows.some((r) => urls.includes(r.url)), value === "on");
    }
  });
});

describe("hub settings: the page's route", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const API = `https://hub.joshsimpson.me${HUB_SETTINGS_PATH}`;
  const JSON_HEADERS = { "content-type": "application/json", "x-hub-action": "1" };
  const body = JSON.stringify({ key: "job_docs", value: "off" });
  const signIn = (aud = "owner-aud") => {
    const enc = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const data = `${enc({ alg: "RS256", kid: "k1", typ: "JWT" })}.${enc({ aud: [aud], iss: "https://settings-fixture.cloudflareaccess.com", email: "owner@example.test", sub: "owner", type: "app", iat: now - 5, nbf: now - 5, exp: now + 600 })}`;
    return { "cf-access-jwt-assertion": `${data}.${sign("sha256", Buffer.from(data), privateKey).toString("base64url")}` };
  };
  const setup = () => {
    globalThis.fetch = (async () => Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" }] })) as typeof fetch;
    return makeEnv({ EDGE_HUB_TOKEN: "fixture-token", ACCESS_TEAM_DOMAIN: "settings-fixture.cloudflareaccess.com", HUB_ACCESS_AUD: "owner-aud", ACCESS_AUD: "dash-aud" });
  };
  const go = (env: Env, init: RequestInit = {}) => worker.fetch(new Request(API, init), env, {} as ExecutionContext);

  it("only Josh's own hub sign-in can read or change anything", async () => {
    const env = setup();
    assert.equal((await go(env)).status, 401);
    assert.equal((await go(env, { method: "POST", body, headers: JSON_HEADERS })).status, 401);
    assert.equal((await go(env, { method: "POST", body, headers: { ...JSON_HEADERS, authorization: "Bearer fixture-token" } })).status, 401);
    assert.equal((await go(env, { method: "POST", body, headers: { ...JSON_HEADERS, ...signIn("dash-aud") } })).status, 401);
    assert.equal((await go(env, { method: "POST", body, headers: { "content-type": "application/json", ...signIn() } })).status, 403);
    assert.equal((await go(env, { method: "POST", body, headers: { ...JSON_HEADERS, origin: "https://evil.example", ...signIn() } })).status, 403);
    assert.equal(await settingOn(env, "job_docs"), true);
    const ok = await go(env, { method: "POST", body, headers: { ...JSON_HEADERS, ...signIn() } });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("cache-control"), "no-store");
    assert.equal(((await ok.json()) as any).settings.job_docs, "off");
    assert.equal((await go(env, { method: "POST", body: JSON.stringify({ key: "estop", value: "off" }), headers: { ...JSON_HEADERS, ...signIn() } })).status, 400);
  });

  it("allows reading and changing, and nothing else", () => {
    for (const [m, ok] of [["GET", true], ["HEAD", true], ["POST", true], ["PUT", false], ["DELETE", false]] as const) assert.equal(hubHostRouteAllowed(m, HUB_SETTINGS_PATH), ok);
  });
});
