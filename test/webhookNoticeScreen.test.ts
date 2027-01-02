// Incoming service notices are screened before they are stored, queued, assessed or sent. All details are made up.
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { buildGithubAlertEvent } from "../src/alertEvents.ts";
import { changeFromGithubEvent } from "../src/hubChanges.ts";
import { DEPLOY_TARGETS } from "../src/hubDeployGap.ts";
import { EdgeHubState } from "../src/state.ts";
import { sendDueTunnelNotices, TUNNEL_HOLD_MS } from "../src/tunnelHold.ts";
import type { Env } from "../src/types.ts";
import { noticeBlocked } from "../src/security.ts";
import { handleWebhook, screenWebhookNotice } from "../src/webhooks.ts";

const NAME = "Jane Citizen";
const NUMBER = "Z7654321";
const DETAILS = `Patient name: ${NAME} UMRN ${NUMBER}`;
// Only the number is hidden now; the name passes. BOTH is for the path that still withholds the whole text.
const LEAK = /7654321|765 4321/;
const BOTH = /Citizen|7654321/i;
const HIDDEN = /\[patient number hidden/;
const REPO = "BigSimmo/edge-platform";

function sqliteD1(db: DatabaseSync): D1Database {
  const prepare = (sql: string) => {
    let params: unknown[] = [];
    const stmt = {
      bind(...args: unknown[]) { params = args; return stmt; },
      async run() { return { success: true, meta: { changes: Number(db.prepare(sql).run(...(params as [])).changes) } }; },
      async all() { return { success: true, results: db.prepare(sql).all(...(params as [])), meta: {} }; },
      async first() { return db.prepare(sql).get(...(params as [])) ?? null; },
      async raw() { return []; },
    };
    return stmt;
  };
  return {
    prepare,
    async batch(stmts: Array<{ run(): Promise<unknown> }>) { return Promise.all(stmts.map((s) => s.run())); },
    async exec(sql: string) { db.exec(sql); return { count: 1, duration: 1 }; },
  } as unknown as D1Database;
}

function memoryKV(store: Map<string, string>): KVNamespace {
  return {
    async get(key: string) { return store.get(key) ?? null; },
    async put(key: string, value: string) { store.set(key, String(value)); },
    async delete(key: string) { store.delete(key); },
    async list(opts?: { prefix?: string }) {
      return { keys: [...store.keys()].filter((k) => k.startsWith(opts?.prefix || "")).map((name) => ({ name })), list_complete: true, cursor: "" };
    },
  } as unknown as KVNamespace;
}

const dump = (db: DatabaseSync): Record<string, unknown[]> => Object.fromEntries(
  (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>)
    .map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]));

/** Real hub state and audit database; everything that leaves the handler is kept so the tests can look through it. */
function fixture(overrides: Record<string, unknown> = {}) {
  const hubDb = new DatabaseSync(":memory:");
  const opsDb = new DatabaseSync(":memory:");
  const kv = new Map<string, string>();
  const queued: any[] = [];
  const sent: string[] = [];
  const prompts: string[] = [];
  const logs: string[] = [];
  const storage = new Map<string, unknown>();
  const timer: { at: number | null } = { at: null };
  let turn: Promise<unknown> = Promise.resolve();
  let state!: EdgeHubState;
  const env = {
    HUB_STATE: { idFromName: () => "primary", get: () => state },
    OAUTH_KV: memoryKV(kv), BACKUPS_KV: memoryKV(kv), OPS_DB: sqliteD1(opsDb),
    INTAKE_QUEUE: { async send(message: unknown) { queued.push(message); } },
    AI: { async run(_model: string, input: unknown) { prompts.push(JSON.stringify(input)); return { response: '{"urgency":"high","summary":"made-up triage"}' }; } },
    WEBHOOK_SECRET: "test-webhook-secret", CF_WEBHOOK_AUTH_SECRET: "test-webhook-secret",
    TELEGRAM_BOT_TOKEN: "123456:TEST_BOT_TOKEN", TELEGRAM_CHAT_ID: "-100",
    ...overrides,
  } as unknown as Env;
  state = new EdgeHubState({
    blockConcurrencyWhile: (fn: () => Promise<void>) => fn(),
    storage: {
      get: async (key: string) => storage.get(key),
      put: async (key: string, value: unknown) => void storage.set(key, value),
      delete: async (key: string) => storage.delete(key),
      setAlarm: async (at: number) => void (timer.at = at),
      transaction(work: (txn: unknown) => Promise<unknown>) { // one at a time, as the real store does
        const done = turn.then(() => work(this));
        turn = done.catch(() => {});
        return done;
      },
      sql: {
        exec(query: string, ...args: (string | number | null)[]) {
          if (!args.length && /CREATE TABLE/.test(query)) return void hubDb.exec(query);
          const rows = hubDb.prepare(query).all(...args);
          return { toArray: () => rows, one: () => rows[0] };
        },
      },
      transactionSync(fn: () => unknown) {
        hubDb.exec("BEGIN");
        try { const value = fn(); hubDb.exec("COMMIT"); return value; } catch (err) { hubDb.exec("ROLLBACK"); throw err; }
      },
    },
  } as unknown as DurableObjectState, env);

  let inFlight = 0;
  let real = { fetch: globalThis.fetch, log: console.log };
  async function post(source: string, body: unknown, headers: Record<string, string> = {}) {
    const payload = JSON.stringify(body);
    if (!inFlight++) { // notices can overlap, so the stand-ins stay until the last one finishes
      real = { fetch: globalThis.fetch, log: console.log };
      globalThis.fetch = async (_url, init) => {
        sent.push(String(JSON.parse(String(init?.body || "{}")).text));
        return Response.json({ ok: true, result: { message_id: 1 } });
      };
      console.log = (...args: unknown[]) => { logs.push(args.join(" ")); };
    }
    try {
      const response = await handleWebhook(new Request(`https://edge.example/webhooks/${source}`, {
        method: "POST",
        headers: {
          "content-type": "application/json", "x-edge-secret": "test-webhook-secret", "cf-webhook-auth": "test-webhook-secret",
          "x-hub-signature-256": "sha256=" + createHmac("sha256", "test-webhook-secret").update(payload).digest("hex"),
          ...headers,
        },
        body: payload,
      }), env, source);
      return { status: response.status, json: (await response.json()) as any };
    } finally {
      if (!--inFlight) { globalThis.fetch = real.fetch; console.log = real.log; }
    }
  }
  const everything = (json?: unknown) => JSON.stringify({ hub: dump(hubDb), ops: dump(opsDb), kv: [...kv], queued, sent, prompts, logs, json });
  return { env, state, hubDb, opsDb, queued, sent, prompts, logs, post, everything, storage, timer };
}

const pr = (title: string, extra: Record<string, unknown> = {}) => ({
  action: "opened", repository: { full_name: REPO }, pull_request: { title, html_url: "https://github.example/pr/1", ...extra },
});
const run = (name: string, extra: Record<string, unknown> = {}) => ({
  action: "completed", repository: { id: 7, full_name: REPO },
  workflow_run: { id: 11, run_attempt: 1, workflow_id: 5, name, status: "completed", conclusion: "failure", head_branch: "main",
    updated_at: "2026-12-20T00:00:00Z", ...extra },
});

describe("incoming notice screening", () => {
  const cases: Array<[string, string, unknown, Record<string, string>?]> = [
    ["generic", "generic", { title: "Job failed", message: DETAILS }],
    ["generic, split across title and message", "generic", { title: `Patient name: ${NAME}`, message: `UMRN ${NUMBER}`, level: "error" }],
    ["generic, number past the stored length", "generic", { title: "Job failed", message: `${"plain words ".repeat(200)} ${DETAILS}`, level: "error" }],
    ["generic, in the event name", "generic", { event: DETAILS, title: "Job failed" }],
    ["generic, sent on to Paperclip", "generic", { title: "Job failed", message: DETAILS, target: "paperclip" }],
    ["generic, filtered as noise", "generic", { title: "ok", level: "info", event: DETAILS }],
    ["generic, dry run", "generic", { title: "Job failed", message: DETAILS, dry_run: true }],
    ["railway", "railway", { status: "FAILED", service: { name: DETAILS } }],
    ["sentry", "sentry", { action: "created", data: { issue: { title: `Error: ${DETAILS}`, level: "error" } } }, { "sentry-hook-resource": "issue" }],
    ["github pull request", "github", pr(DETAILS), { "x-github-event": "pull_request" }],
    ["github workflow failure", "github", run(DETAILS), { "x-github-event": "workflow_run" }],
    ["github branch in the change feed", "github",
      { ...pr("Tidy up", { merged: true, number: 3, merged_at: "2026-12-20T00:00:00Z", base: { ref: `patient-${NAME.replace(" ", "-")}-UMRN-${NUMBER}` } }), action: "closed" },
      { "x-github-event": "pull_request" }],
    ["cloudflare", "cloudflare", { name: "Tunnel alert", text: DETAILS, alert_type: "tunnel_health_event" }],
    ["cloudflare, in the alert type", "cloudflare", { name: "Tunnel alert", text: "down", alert_type: DETAILS }],
    ["cloudflare, split across name and text", "cloudflare", { name: `Patient name: ${NAME}`, text: `UMRN ${NUMBER}`, alert_type: "x" }],
  ];
  for (const [label, source, body, headers] of cases) {
    it(`keeps the patient number out of every store, queue, prompt, alert, log and reply: ${label}`, async () => {
      const f = fixture();
      const { status, json } = await f.post(source, body, headers);
      assert.ok(status < 300, `status ${status}`);
      assert.doesNotMatch(f.everything(json), LEAK);
    });
  }

  it("delivers an alert that carries a patient number, with the number hidden", async () => {
    const f = fixture();
    const { status, json } = await f.post("generic", { title: "Job failed", message: DETAILS });
    assert.equal(status, 202);
    assert.equal(json.queued, true);
    assert.equal(f.prompts.length, 1);
    assert.equal(f.queued.length, 1);
    assert.equal(f.queued[0].priority, "high");
    assert.equal(f.queued[0].title, "[generic] Job failed");
    assert.match(f.queued[0].body, HIDDEN);
    assert.equal(f.sent.length, 1);
    assert.doesNotMatch(f.everything(json), LEAK);
  });

  it("still pages for an outage or emergency stop that carries a patient number, with the number hidden", async () => {
    const bodies = [
      { title: "Paperclip Server is down", message: `Incident ref ${DETAILS}` },
      { title: "ESTOP on", message: DETAILS },
      { title: "Emergency stop pressed", message: DETAILS },
      { event: "service_down", message: DETAILS },
      { title: "Connection drop", message: `Down since 09:10. ${DETAILS}` },
      ...["estop_engaged", "E STOP pressed", "system_emergency_stop", "API outages", "Site offline", "Host unreachable", "Hub unhealthy", "serviceDown", "APIDown", "DBOutage", "APIUnavailable", "db2Down", "Agents ESTOPped", "API OUTAGEs", "agents_ESTOPped", "API_OUTAGEs", "hubESTOPped", "Healthy host count down to 0", "Backend mark down", "Mail unavailable", "Downtime started"]
        .map((title) => ({ title, message: DETAILS })),
    ] as Array<{ title?: string; event?: string; message: string }>;
    for (const body of bodies) {
      const f = fixture();
      await f.post("generic", body);
      assert.ok(["high", "critical"].includes(f.queued[0].priority), JSON.stringify(body));
      assert.equal(f.sent.length, 1, JSON.stringify(body));
      assert.match(f.queued[0].body, HIDDEN);
      assert.doesNotMatch(f.sent[0] + JSON.stringify(f.queued), LEAK);
    }
    // The urgent-word rule still guards the one path that withholds text: a filter that fails.
    const withheld = (title: string, message: string) => screenWebhookNotice("generic",
      { eventType: "webhook", title: `[generic] ${title}`, summary: message }, () => { throw new Error("broken"); });
    for (const body of bodies) {
      const screened = withheld(body.title ?? body.event!, body.message);
      assert.match(screened.summary, /urgent word[\s\S]*outage, down or emergency stop/, JSON.stringify(body));
      assert.doesNotMatch(JSON.stringify(screened), BOTH);
    }
    for (const title of ["Weekly summary", "Estoppel notes"]) assert.doesNotMatch(withheld(title, DETAILS).summary, /urgent word/, title);
  });

  it("keeps GitHub's event name and title on a notice whose workflow name holds a patient number", async () => {
    const f = fixture();
    const { status, json } = await f.post("github", run(DETAILS), { "x-github-event": "workflow_run" });
    assert.equal(status, 202);
    assert.equal(f.queued[0].title, `[github] workflow_run.failure on ${REPO}`);
    assert.equal(f.sent.length, 1);
    assert.doesNotMatch(f.everything(json), LEAK);
    const withheld = screenWebhookNotice("github", { eventType: "workflow_run.failure", title: DETAILS, summary: DETAILS }, () => { throw new Error("broken"); });
    assert.equal(withheld.title, "[github] workflow_run.failure (details withheld)");
  });

  it("withholds the text when the filter itself fails", () => {
    const screened = screenWebhookNotice("sentry", { eventType: NAME, title: DETAILS, summary: DETAILS }, () => { throw new Error("broken"); });
    assert.equal(screened.withheld, true);
    assert.equal(screened.eventType, "notice");
    assert.doesNotMatch(JSON.stringify(screened), BOTH);
  });

  it("treats text that could not be checked as matching", () => {
    assert.equal(noticeBlocked("x", () => { throw new Error("broken"); }), true);
    assert.equal(noticeBlocked("Backup failed"), false);
  });

  it("delivers every notice holding a patient number that has no delivery id", async () => {
    const f = fixture();
    const headers = { "sentry-hook-resource": "issue" };
    const issue = (title: string, level: string) => ({ action: "created", data: { issue: { title, level } } });
    await f.post("sentry", issue(`Quiet: ${DETAILS}`, "info"), headers);
    const first = await f.post("sentry", issue(`First: ${DETAILS}`, "fatal"), headers);
    const second = await f.post("sentry", issue(`Second: ${DETAILS}`, "fatal"), headers);
    assert.equal(first.json.duplicate, undefined);
    assert.equal(second.json.duplicate, undefined);
    assert.notEqual(first.json.eventId, second.json.eventId);
    assert.equal(f.queued.length, 2);
    assert.equal(f.sent.length, 2);
  });

  it("keeps the number hidden when the title is cut", async () => {
    const f = fixture();
    const { json } = await f.post("generic", { title: `Job failed UMRN ${NUMBER} ${"x ".repeat(140)}`, message: `Patient name: ${NAME}` });
    assert.doesNotMatch(f.everything(json), LEAK);
    assert.match(f.queued[0].title, HIDDEN);
    assert.equal(f.queued.length, 1);
  });

  it("keeps the number hidden when a secret is removed beside it", async () => {
    const f = fixture();
    const { json } = await f.post("cloudflare", { name: "Tunnel alert", text: `Patient name: ${NAME} Bearer ${"a1B2".repeat(82)} UMRN ${NUMBER}`, alert_type: "x" });
    assert.doesNotMatch(f.everything(json), LEAK);
    assert.doesNotMatch(f.everything(json), /a1B2a1B2/);
    assert.match(f.sent[0], HIDDEN);
    assert.equal(f.sent.length, 1);
  });

  it("hides the number in the stored record, its event name and delivery id", async () => {
    const body = { title: `Job failed ${"plain words ".repeat(24)}`, message: `Patient name: ${NAME}`, level: "error" };
    for (const [extra, headers] of [[{ event: `UMRN ${NUMBER}` }, {}], [{}, { "x-idempotency-key": `UMRN-${NUMBER}` }]] as const) {
      const f = fixture();
      const { json } = await f.post("generic", { ...body, ...extra }, headers as Record<string, string>);
      const rows = JSON.stringify([f.hubDb.prepare("SELECT * FROM webhook_events").all(), f.opsDb.prepare("SELECT * FROM webhook_audit").all(), f.queued]);
      assert.doesNotMatch(rows, LEAK);
      assert.doesNotMatch(f.everything(json), LEAK);
      assert.equal(f.queued.length, 1);
    }
  });

  it("hides a patient number an assessment repeats, beside a number in the event name or delivery id", async () => {
    for (const [extra, headers] of [[{ event: `UMRN ${NUMBER}` }, {}], [{}, { "x-idempotency-key": `UMRN-${NUMBER}` }]] as const) {
      const f = fixture({ AI: { async run() { return { response: `{"urgency":"high","summary":"Patient name: ${NAME} UMRN ${NUMBER}"}` }; } } });
      const { json } = await f.post("generic", { title: "Job failed", message: `${"plain words ".repeat(40)} Patient name: ${NAME}`, ...extra }, headers as Record<string, string>);
      assert.equal(f.queued.length, 1);
      assert.match(f.queued[0].body, HIDDEN);
      assert.doesNotMatch(f.everything(json), LEAK);
    }
  });

  it("hides a patient number an assessment brings back", async () => {
    const prompts: string[] = [];
    const f = fixture({ AI: { async run(_m: string, input: unknown) { prompts.push(JSON.stringify(input)); return { response: `{"urgency":"high","summary":"UMRN ${NUMBER} failed"}` }; } } });
    const { json } = await f.post("generic", { title: "Job failed", message: `Patient name: ${NAME} ${"plain words ".repeat(60)} UMRN ${NUMBER}` });
    assert.equal(prompts.length, 1);
    assert.doesNotMatch(prompts[0], LEAK);
    assert.equal(f.queued.length, 1);
    assert.match(f.queued[0].body, HIDDEN);
    assert.doesNotMatch(f.everything(json), LEAK);
  });

  it("leaves ordinary technical notices unchanged", async () => {
    const f = fixture();
    await f.post("generic", { title: "Backup failed", message: "Disk 91% full on worker-2", service: "backup", level: "error", event: "backup.failed" });
    assert.equal(f.queued[0].title, "[generic] Backup failed");
    assert.match(f.queued[0].body, /Disk 91% full on worker-2 \| level=error \| service=backup/);
    assert.equal(f.prompts.length, 1);
    const row = f.opsDb.prepare("SELECT event_type, reason FROM webhook_audit").get() as any;
    assert.equal(row.event_type, "backup.failed");
    assert.equal(row.reason, "queued");
    await f.post("cloudflare", { name: "Tunnel down", text: "pc-tunnel is down", alert_type: "tunnel_health_event" });
    assert.match(f.sent.at(-1)!, /\[CLOUDFLARE\] Tunnel down\npc-tunnel is down/);
    assert.ok(f.opsDb.prepare("SELECT id FROM webhook_audit WHERE event_type = 'tunnel_health_event'").get());
  });

  it("hides a delivery id that completes a match, and still recognises the repeat", async () => {
    for (const id of [`UMRN-${NUMBER}`, "UMRN Z765 4321"]) {
      const f = fixture();
      const body = { title: `Failed for patient name: ${NAME}`, level: "error" };
      const first = await f.post("generic", body, { "x-idempotency-key": id });
      // The policy allows a name alone, so what must never be kept is the number that completes the match.
      assert.doesNotMatch(f.everything(first.json), /7654321|765 4321/, id);
      assert.match(first.json.eventId, /^wh_generic_del_[0-9a-f]{64}$/);
      const second = await f.post("generic", body, { "x-idempotency-key": id });
      assert.equal(second.json.duplicate, true);
      assert.equal(f.queued.length, 1);
    }
  });

  it("keeps ordinary and GitHub delivery ids readable", async () => {
    const f = fixture();
    assert.equal((await f.post("generic", { title: "Job failed" }, { "x-idempotency-key": "job-42" })).json.eventId, "wh_generic_del_job-42");
    const uuid = "0f1e2d3c-1111-2222-3333-444455556666";
    assert.equal((await f.post("github", pr(DETAILS), { "x-github-event": "pull_request", "x-github-delivery": uuid })).json.eventId, `wh_github_del_${uuid}`);
  });

  it("hides the number in workflow names, and gives a failure and its recovery one key", () => {
    const env = {} as Env;
    const failed = buildGithubAlertEvent(env, "workflow_run", run(DETAILS), "e1");
    const recovered = buildGithubAlertEvent(env, "workflow_run", run(DETAILS, { conclusion: "success" }), "e2");
    assert.ok(failed && recovered);
    assert.doesNotMatch(JSON.stringify([failed, recovered]), LEAK);
    assert.equal(failed.sourceKey, recovered.sourceKey);
    assert.match(JSON.stringify(buildGithubAlertEvent(env, "workflow_run", run("CI"), "e3")), /CI/);
  });

  it("hides the number in change-feed text, and keeps main and ordinary rows", () => {
    const merged = (title: string, ref: string) => changeFromGithubEvent("pull_request", {
      ...pr(title, { merged: true, number: 3, merged_at: "2026-12-20T00:00:00Z", base: { ref } }), action: "closed",
    });
    const split = merged(`Patient name: ${NAME}`, `umrn-${NUMBER}`);
    assert.equal(split?.title, `Patient name: ${NAME}`);
    assert.match(split?.ref ?? "", /^umrn-/);
    assert.doesNotMatch(JSON.stringify([split, merged(DETAILS, "release/2")]), LEAK);
    for (const branch of ["main", ...DEPLOY_TARGETS.map((t) => t.branch)]) assert.equal(merged(DETAILS, branch)?.ref, branch);
    assert.equal(merged("Fix login", "release/2")?.title, "Fix login");
    assert.equal(merged("Fix login", "release/2")?.ref, "release/2");
    const deploy = (environment: string) => changeFromGithubEvent("deployment_status", {
      repository: { full_name: REPO }, deployment: { id: 9, ref: "main", environment },
      deployment_status: { state: "success", created_at: "2026-12-20T00:00:00Z" },
    });
    assert.equal(deploy("production")?.env, "production");
    assert.doesNotMatch(JSON.stringify(deploy(DETAILS)), LEAK);
  });
});

describe("Cloudflare notices that need nothing", () => {
  const digest = (f: ReturnType<typeof fixture>) => (f.opsDb.prepare("SELECT text FROM alert_digest_queue ORDER BY id").all() as Array<{ text: string }>).map((r) => r.text);

  it("puts a finished certificate in the digest, and anything doubtful on the phone", async () => {
    const f = fixture();
    await f.post("cloudflare", { name: "Universal SSL", text: "", alert_type: "real_test" });
    const cert = (text: string, alert_type = "universal_ssl_event_type") => f.post("cloudflare", { name: "Universal SSL", text, alert_type });
    for (const text of ["Certificate for example.test has been issued", "Certificate for example.test was renewed", "Certificate pack updated for example.test"]) {
      const { status, json } = await cert(text);
      assert.deepEqual([status, json.accepted, json.alertSent], [200, true, false], text);
    }
    assert.equal(f.sent.length, 0);
    assert.equal(digest(f).length, 3);
    assert.match(digest(f)[0], /Certificate for example\.test has been issued/);
    const loud = ["Certificate for example.test could not be renewed", "Certificate for example.test failed to be issued", "Certificate was issued and expires in 3 days",
      "Validation needed before the certificate is issued", "Certificate has not been renewed", "Certificate renewed; action required", "Certificate deleted", "Certificate status changed"];
    for (const text of loud) await cert(text);
    await cert("Certificate updated", "access_custom_certificate_expiration_type");
    const other: Array<[string, string]> = [["SSL mode updated to Off", "universal_ssl_event_type"], ["Client certificate updated: mTLS disabled", "universal_ssl_event_type"],
      ["A certificate was issued for example.test by Unknown CA", "universal_ssl_event_type"], ["A certificate was issued for example.test by Made Up CA", "made_up_transparency_type"],
      ["Certificate for example.test has been issued", ""]];
    for (const [text, type] of other) await cert(text, type);
    assert.equal(f.sent.length, loud.length + 1 + other.length);
    assert.equal(digest(f).length, 3);
  });

  const ID = "11111111-2222-4333-8444-555555555555";
  const tunnel = (f: ReturnType<typeof fixture>, new_status: string, tunnel_id: string = ID) =>
    f.post("cloudflare", { name: "Tunnel health", text: `Made-up tunnel is now ${new_status}`, alert_type: "tunnel_health_event", data: { tunnel_id, tunnel_name: "made-up", new_status } });

  const D = "TUNNEL_STATUS_TYPE_DOWN", G = "TUNNEL_STATUS_TYPE_DEGRADED", OK = "TUNNEL_STATUS_TYPE_HEALTHY";
  /** What the timer does `ms` from now, with Telegram answering `ok`. */
  async function later(f: ReturnType<typeof fixture>, ms: number, ok = true) {
    const real = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
      if (ok) f.sent.push(String(JSON.parse(String(init?.body || "{}")).text));
      return Response.json({ ok, result: { message_id: 1 } }, { status: ok ? 200 : 500 });
    };
    try { await sendDueTunnelNotices(f.env, f.state, Date.now() + ms); } finally { globalThis.fetch = real; }
    return f.sent.length;
  }

  it("waits two minutes, then announces each tunnel outage once; repeats and recoveries go in the digest", async () => {
    const f = fixture();
    const step = async (...args: [string, string?]) => { await tunnel(f, ...args); return later(f, TUNNEL_HOLD_MS + 50); };
    assert.equal((await tunnel(f, G)).json.waiting, true);
    assert.ok(Math.abs(f.timer.at! - Date.now() - 120_000) < 2_000, "the timer is set for two minutes");
    assert.equal(await later(f, 110_000), 0, "not before");
    assert.equal(await later(f, TUNNEL_HOLD_MS + 50), 1);
    assert.equal(await step(G), 1);
    assert.equal(await step(D), 2, "getting worse is news");
    assert.equal(await step(D), 2);
    assert.equal(await step(G), 2);
    assert.equal(await step(D, ID.replace("1", "9")), 3, "another tunnel is its own outage");
    assert.equal(await step(OK), 3);
    assert.equal(await step(D), 4, "a new outage after a recovery");
    assert.equal(digest(f).length, 4);
    assert.equal(await f.state.tunnelOutage(ID, Date.now() + 7 * 3_600_000), null, "a missed recovery can't hide an outage for long");
  });

  it("keeps a brief drop out of Telegram but in the daily list, and repeats never restart the wait", async () => {
    const f = fixture();
    await tunnel(f, D);
    await tunnel(f, OK);
    assert.equal(await later(f, 600_000), 0);
    assert.equal(digest(f).length, 2, "the drop and the recovery");
    await tunnel(f, G);
    const first = f.timer.at;
    await tunnel(f, D);
    assert.equal(f.timer.at, first);
    assert.equal(await later(f, TUNNEL_HOLD_MS + 50), 1);
    assert.match(f.sent[0], /DOWN/, "with the newest state");
  });

  it("tries again a minute later when Telegram refuses, and two runs at once send it once", async () => {
    const f = fixture();
    await tunnel(f, D);
    assert.equal(await later(f, TUNNEL_HOLD_MS + 50, false), 0);
    assert.equal(await later(f, TUNNEL_HOLD_MS + 30_000), 0);
    const due = Date.now() + TUNNEL_HOLD_MS + 61_000;
    assert.deepEqual([(await f.state.takeDueTunnelNotices(due)).length, (await f.state.takeDueTunnelNotices(due)).length], [1, 0]);
    assert.equal(await later(f, TUNNEL_HOLD_MS + 125_000), 1);
    assert.equal(await later(f, 3_600_000), 1);
  });

  it("lists a worse state that went back to the one he knows about", async () => {
    const f = fixture();
    await tunnel(f, G);
    assert.equal(await later(f, TUNNEL_HOLD_MS + 50), 1);
    await tunnel(f, D);
    await tunnel(f, G);
    assert.equal(await later(f, 600_000), 1);
    assert.equal(digest(f).length, 2);
    await tunnel(f, D);
    assert.equal(await later(f, TUNNEL_HOLD_MS + 50), 2, "a later drop is still told");
  });

  it("still tells him about a new drop that began while the last one was being sent", async () => {
    const f = fixture();
    await tunnel(f, D);
    const [old] = await f.state.takeDueTunnelNotices(Date.now() + TUNNEL_HOLD_MS + 50);
    await tunnel(f, OK);
    await tunnel(f, D);
    await f.state.finishTunnelNotice(old.id, old.status, old.token);
    assert.equal(await later(f, TUNNEL_HOLD_MS + 50), 1);
  });

  it("holds nothing but Cloudflare's tunnel notices", async () => {
    const f = fixture();
    for (const [name, text, type] of [
      ["Emergency stop", "Emergency stop is on", "made_up_type"], ["Backup failed", "Last night's backup failed", "made_up_type"],
      ["Disk full", "Made-up disk is full", "made_up_type"], ["Server down", "Made-up server is down", "health_check_status_notification"],
    ]) await f.post("cloudflare", { name, text, alert_type: type, data: { tunnel_id: ID, new_status: D } });
    assert.equal(f.sent.length, 4);
    assert.equal(f.timer.at, null);
  });

  it("sends at once when the wait can't be set", async () => {
    const f = fixture();
    (f.state as any).ctx.storage.setAlarm = async () => { throw new Error("made up failure"); };
    await tunnel(f, D);
    assert.equal(f.sent.length, 1);
  });

  it("stays instant when the notice can't be read for certain", async () => {
    const f = fixture();
    for (const [status, id] of [["TUNNEL_STATUS_TYPE_HEALTHY", "made-up"], ["TUNNEL_STATUS_TYPE_INACTIVE", ID], ["", ID], ["TUNNEL_STATUS_TYPE_DOWN", ""]]) await tunnel(f, status, id);
    assert.equal(f.sent.length, 4);
    (f.state as any).tunnelOutage = async () => { throw new Error("made up failure"); };
    await tunnel(f, D);
    assert.equal(await later(f, TUNNEL_HOLD_MS + 50), 5, "still told when the record of earlier outages can't be read");
  });
});

describe("routine GitHub notices", () => {
  it("leave no stored row, so they can't push real deliveries out; one that closes an alert is still stored", async () => {
    const f = fixture();
    const rows = () => (f.hubDb.prepare("SELECT COUNT(*) AS n FROM webhook_events").get() as { n: number }).n;
    for (let i = 0; i < 5; i++) {
      const out = await f.post("github", { action: "created", repository: { full_name: REPO }, check_run: { status: "queued" } },
        { "x-github-event": "check_run", "x-github-delivery": `00000000-0000-4000-8000-00000000000${i}` });
      assert.deepEqual([out.status, out.json.reason], [200, "filtered_noise"]);
    }
    assert.equal(rows(), 0);
    assert.ok(f.logs.some((line) => line.includes("webhook_filtered_noise")), "still in the log");
    const send = (n: string, conclusion: string, id: number) => f.post("github", run("CI", { conclusion, id, updated_at: `2026-12-20T00:0${id}:00Z` }),
      { "x-github-event": "workflow_run", "x-github-delivery": `00000000-0000-4000-8000-0000000000a${n}` });
    const ops = () => f.hubDb.prepare("SELECT op FROM alert_events ORDER BY seq").all().map((row) => (row as { op: string }).op);
    assert.equal((await send("1", "success", 1)).json.accepted, false);
    assert.deepEqual([rows(), ops()], [0, []], "a pass with nothing open is routine");
    await send("2", "failure", 2);
    const before = rows();
    assert.equal((await send("3", "success", 3)).json.accepted, false);
    assert.deepEqual([rows() - before, ops()], [1, ["open", "resolve"]], "the pass that closed the alert is kept");
  });
});

describe("repeated GitHub check failures", () => {
  const digest = (f: ReturnType<typeof fixture>) => (f.opsDb.prepare("SELECT text FROM alert_digest_queue ORDER BY id").all() as Array<{ text: string }>).map((r) => r.text);
  let n = 0;
  const workflow = (f: ReturnType<typeof fixture>, name: string, extra: Record<string, unknown> = {}) => {
    const body = run(name, { id: 100 + ++n, ...extra });
    return f.post("github", { ...body, repository: { ...body.repository, default_branch: "main" } },
      { "x-github-event": "workflow_run", "x-github-delivery": `00000000-0000-4000-8000-${String(n).padStart(12, "0")}` });
  };
  const checkRun = (f: ReturnType<typeof fixture>, name: string, head_branch: string) =>
    f.post("github", { action: "completed", repository: { id: 7, full_name: REPO, default_branch: "main" },
      check_run: { id: ++n, name, status: "completed", conclusion: "failure", app: { id: 9 }, check_suite: { head_branch } } },
    { "x-github-event": "check_run", "x-github-delivery": `00000000-0000-4000-8000-${String(n).padStart(12, "0")}` });

  it("tells him once about a main-branch failure, lists the repeats, and tells him again after a pass or a day", async () => {
    const f = fixture();
    for (let i = 0; i < 4; i++) assert.equal((await workflow(f, "Secret scan")).status, 202);
    assert.equal(f.sent.length, 1);
    assert.deepEqual(digest(f), Array(3).fill(`GitHub check still failing in ${REPO}`));
    await workflow(f, "CI", { workflow_id: 6 });
    assert.equal(f.sent.length, 2, "another check is its own news");
    for (let i = 0; i < 2; i++) await workflow(f, "Secret scan", { workflow_id: undefined });
    assert.equal(f.sent.length, 4, "sent each time when GitHub's number is missing");
    await workflow(f, "Secret scan", { conclusion: "success" });
    await workflow(f, "Secret scan");
    assert.equal(f.sent.length, 5, "a new failure after a pass");
    const key = createHash("sha256").update("7:workflow_run:5:main").digest("hex");
    assert.equal(await f.state.claimCheckFailure(key, "made-up run"), false);
    assert.equal(await f.state.claimCheckFailure(key, "made-up run", Date.now() + 25 * 3_600_000), true);
  });

  it("sends one message when several runs of a check fail at the same moment", async () => {
    const f = fixture();
    await Promise.all([1, 2, 3].map(() => workflow(f, "Secret scan")));
    assert.equal(f.sent.length, 1);
    assert.equal(digest(f).length, 2);
  });

  it("never lets an unfinished or failed send hide the next failure", async () => {
    const { state } = fixture();
    const now = Date.now();
    assert.equal(await state.claimCheckFailure("k", "a", now), true);
    assert.equal(await state.claimCheckFailure("k", "b", now + 1000), false, "another run is sending it");
    assert.equal(await state.claimCheckFailure("k", "a", now + 1000), true, "the same run may try again");
    assert.equal(await state.claimCheckFailure("k", "b", now + 125_000), true, "a sender that died lets go after two minutes");
    await state.finishCheckFailure("k", "a", true, now + 126_000);
    await state.finishCheckFailure("k", "b", false, now + 126_000);
    assert.equal(await state.claimCheckFailure("k", "c", now + 127_000), true, "a failed send lets go at once");
    await state.clearCheckFailure("k");
    await state.finishCheckFailure("k", "c", true, now + 128_000);
    assert.equal(await state.claimCheckFailure("k", "d", now + 129_000), true, "a pass during the send is remembered");
  });

  describe("one failure that GitHub reports as a workflow and as the job inside it", () => {
    const job = (f: ReturnType<typeof fixture>, name: string, suite: number | undefined, conclusion = "failure") =>
      f.post("github", { action: "completed", repository: { id: 7, full_name: REPO, default_branch: "main" },
        check_run: { id: ++n, name, status: "completed", conclusion, app: { id: 9 }, check_suite: { id: suite, head_branch: "main" } } },
      { "x-github-event": "check_run", "x-github-delivery": `00000000-0000-4000-8000-${String(n).padStart(12, "0")}` });
    const twice = `GitHub reported the same failure twice in ${REPO}`, again = `GitHub check still failing in ${REPO}`;

    it("sends the first at once, whichever it is, and lists the other", async () => {
      for (const order of ["job first", "workflow first", "together"]) {
        const f = fixture();
        const both = [() => job(f, "build", 50), () => workflow(f, "CI", { check_suite_id: 50 })];
        if (order === "workflow first") both.reverse();
        if (order === "together") await Promise.all(both.map((go) => go())); else for (const go of both) await go();
        assert.equal(f.sent.length, 1, order);
        assert.deepEqual(digest(f), [twice], order);
        await job(f, "build", 51); await workflow(f, "CI", { check_suite_id: 51 });
        assert.equal(f.sent.length, 1, `${order}: the next run is a repeat of both`);
        assert.deepEqual(digest(f), [twice, again, again]);
      }
    });

    it("still sends another job's failure, another run's new failure, and both when GitHub's number is missing", async () => {
      const f = fixture();
      await job(f, "build", 50); await job(f, "lint", 50); await workflow(f, "CI", { check_suite_id: 50 });
      assert.equal(f.sent.length, 2);
      await workflow(f, "Nightly", { workflow_id: 6, check_suite_id: 51 });
      assert.equal(f.sent.length, 3);
      await job(f, "docs", undefined); await workflow(f, "Docs", { workflow_id: 8 });
      assert.equal(f.sent.length, 5);
    });

    it("lets a workflow notice stand for one job only, so a different job is still sent", async () => {
      for (const together of [false, true]) {
        const f = fixture();
        const steps = [() => workflow(f, "CI", { check_suite_id: 50 }), () => job(f, "build", 50), () => job(f, "lint", 50)];
        if (together) await Promise.all(steps.map((go) => go())); else for (const go of steps) await go();
        assert.equal(f.sent.length, 2);
        assert.deepEqual(digest(f), [twice]);
      }
      const f = fixture();
      await workflow(f, "CI", { check_suite_id: 50 }); await job(f, "build", 50);
      await job(f, "build", 50, "success"); await job(f, "build", 50);
      assert.equal(f.sent.length, 2, "a job that passed and failed again is news");
    });

    it("sends a job that names safety or security after an ordinary workflow notice", async () => {
      const f = fixture();
      await workflow(f, "CI", { check_suite_id: 50 }); await job(f, "secret scan", 50);
      assert.equal(f.sent.length, 2);
      const g = fixture();
      await workflow(g, "Secret scan", { check_suite_id: 50 }); await job(g, "secret scan", 50);
      assert.equal(g.sent.length, 1);
    });

    it("sends again after the run is tried again and passes, and after a send that failed", async () => {
      const f = fixture();
      const fail = async () => { await job(f, "build", 50); await workflow(f, "CI", { check_suite_id: 50 }); };
      await fail();
      await job(f, "build", 50, "success"); await workflow(f, "CI", { check_suite_id: 50, conclusion: "success" });
      await fail();
      assert.equal(f.sent.length, 2);
      const { state } = fixture(), now = Date.now(), pair = (event: string) => ({ run: "7:1", event, guarded: false });
      assert.equal(await state.claimCheckFailure("job", "a", now, pair("check_run")), true);
      assert.equal(await state.claimCheckFailure("flow", "b", now + 1, pair("workflow_run")), "same");
      await state.finishCheckFailure("job", "a", false, now + 2);
      assert.equal(await state.claimCheckFailure("flow", "c", now + 3, pair("workflow_run")), true);
    });

    it("keeps a short list of numbers only", async () => {
      const f = fixture();
      for (let i = 0; i < 205; i++) await f.state.claimCheckFailure(`k${i}`, `s${i}`, Date.now(), { run: `7:${i}`, event: "check_run", guarded: false });
      assert.equal((f.storage.get("check-failure-sends") as unknown[]).length, 200);
    });
  });

  it("keeps no wording from a check's name in what it stores", async () => {
    const f = fixture();
    for (let i = 0; i < 2; i++) await checkRun(f, DETAILS, "main");
    assert.equal([...f.storage.keys()].filter((k) => /^check-failing:[0-9a-f]{64}$/.test(k)).length, 1);
    assert.doesNotMatch(f.everything() + JSON.stringify([...f.storage]), LEAK);
  });

  it("tells apart two checks whose long names differ only at the end", async () => {
    const f = fixture();
    for (const end of ["one", "two", "one"]) await checkRun(f, `${"made-up matrix job ".repeat(8)}${end}`, "main");
    assert.equal(f.sent.length, 2);
  });

  it("knows a default branch that isn't called main", async () => {
    const f = fixture();
    const post = (conclusion: string) => f.post("github", { ...run("Windows estate checks", { id: 500 + ++n, head_branch: "review-base", conclusion }), repository: { id: 7, full_name: REPO, default_branch: "review-base" } },
      { "x-github-event": "workflow_run", "x-github-delivery": `00000000-0000-4000-8000-${String(n).padStart(12, "0")}` });
    for (const c of ["failure", "failure", "success", "failure"]) await post(c);
    assert.equal(f.sent.length, 2);
    assert.equal(digest(f).length, 1);
  });

  it("lists an ordinary failure on a working branch, and sends one about safety, security, backups or a release", async () => {
    const f = fixture();
    await workflow(f, "Windows checks", { head_branch: "made-up-branch" });
    await checkRun(f, "windows-latest", "made-up-branch");
    assert.equal(f.sent.length, 0);
    assert.deepEqual(digest(f), Array(2).fill(`GitHub check failed on a working branch in ${REPO}`));
    for (const name of ["Secret scan", "Security review", "Guard checks", "Nightly backup", "Deploy", "Emergency stop checks", "E_stop checks", "Safety checks", "PHI_filter checks"]) await workflow(f, name, { head_branch: "made-up-branch" });
    await checkRun(f, "GitGuardian Security Checks", "made-up-branch");
    await workflow(f, "Windows checks", { head_branch: "" });
    assert.equal(f.sent.length, 11, "an unknown branch is sent too");
  });

  it("sends a critical failure every time, and sends when the record or the list can't be used", async () => {
    const critical = fixture({ AI: { async run() { return { response: '{"urgency":"critical","summary":"made-up triage"}' }; } } });
    for (let i = 0; i < 2; i++) await workflow(critical, "CI");
    await workflow(critical, "CI", { head_branch: "made-up-branch" });
    assert.equal(critical.sent.length, 3);
    const broken = fixture();
    (broken.state as any).claimCheckFailure = async () => { throw new Error("made up failure"); };
    for (let i = 0; i < 2; i++) await workflow(broken, "CI");
    assert.equal(broken.sent.length, 2);
    const noList = fixture({ OPS_DB: undefined });
    for (let i = 0; i < 2; i++) await workflow(noList, "CI");
    assert.equal(noList.sent.length, 2);
  });
});
