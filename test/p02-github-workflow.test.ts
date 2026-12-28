import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import worker from "../src/index.ts";
import { setGlobalEstop } from "../src/estop.ts";
import { deliverItemToPaperclip, flushPaperclipInbox } from "../src/monitor.ts";
import { flushPaperclipInbox as flushPaperclipInboxV22 } from "./monitor-v22.fixture.ts";
import { EdgeHubState } from "../src/state.ts";
import { handleWebhook } from "../src/webhooks.ts";
import type { Env, IntakeMessage } from "../src/types.ts";

const secret = "fixture-webhook-key";
const fixed = {
  action: "completed", repository: { id: 13, full_name: "fixture/project" },
  workflow_run: { id: 77, run_attempt: 1, status: "completed", conclusion: "failure", name: "CI failed" },
  target: "paperclip",
};

function fixture() {
  const db = new DatabaseSync(":memory:");
  const stored: IntakeMessage[] = [];
  const settings = { queueFailure: "", telegramFailure: false, paperclipFailure: false };
  let sentToQueue = 0;
  let aiCalls = 0;
  let telegram = 0;
  let paperclip = 0;
  const env = {
    EDGE_HUB_TOKEN: "fixture-operator", WEBHOOK_SECRET: secret, TELEGRAM_BOT_TOKEN: "fixture", TELEGRAM_CHAT_ID: "fixture",
    PAPERCLIP_API_KEY: "fixture", PAPERCLIP_COMPANY_ID: "fixture", PAPERCLIP_PUBLIC_URL: "https://fixture.invalid",
    OAUTH_KV: { async get() { return null; } },
    HUB_STATE: { idFromName() { return "fixture"; }, get() { return state; } },
    INTAKE_QUEUE: { async send(message: IntakeMessage) {
      sentToQueue++;
      if (settings.queueFailure === "before") throw new Error("fixture queue rejected");
      stored.push(message);
      if (settings.queueFailure === "after") throw new Error("fixture acknowledgement lost");
    } },
    AI: { async run() { aiCalls++; return { response: '{"urgency":"high","summary":"CI failed"}' }; } },
  } as unknown as Env;
  const kvStorage = new Map<string, unknown>();
  const ctx = {
    blockConcurrencyWhile(fn: () => Promise<void>) { return fn(); },
    storage: {
      async get(key: string) { return kvStorage.get(key); },
      async put(key: string, val: unknown) { kvStorage.set(key, val); },
      async delete(key: string) { kvStorage.delete(key); },
      sql: { exec(query: string, ...args: (string | number | null)[]) {
        if (!args.length && /CREATE TABLE/.test(query)) {
          db.exec(query);
          return;
        }
        const rows = db.prepare(query).all(...args);
        return { toArray: () => rows, one: () => rows[0] };
      } },
      transactionSync(fn: () => unknown) {
        db.exec("BEGIN");
        try {
          const value = fn();
          db.exec("COMMIT");
          return value;
        } catch (err) {
          db.exec("ROLLBACK");
          throw err;
        }
      },
    },
  } as unknown as DurableObjectState;
  let state = new EdgeHubState(ctx, env);
  const fetcher = async (input: string | URL | Request) => {
    const url = String(input);
    if (url.startsWith("https://api.telegram.org/")) {
      telegram++;
      if (settings.telegramFailure) throw new Error("fixture alert acknowledgement lost");
      return Response.json({ ok: true, result: { message_id: 101 } });
    }
    assert.equal(url, "https://fixture.invalid/api/companies/fixture/issues");
    paperclip++;
    if (settings.paperclipFailure) throw new Error("fixture issue acknowledgement lost");
    return Response.json({ id: "fixture-issue" });
  };
  return {
    get state() { return state; },
    restartState() { state = new EdgeHubState(ctx, env); },
    savedMessage(id: string) {
      return db.prepare("SELECT message_json FROM github_workflow_effects WHERE id = ? AND effect = 'queue'")
        .get(id)?.message_json;
    },
    ageEffect(id: string, effect: string, ageMs: number) {
      db.prepare("UPDATE github_workflow_effects SET updated_at_ms = ? WHERE id = ? AND effect = ?")
        .run(Date.now() - ageMs, id, effect);
    },
    env, stored, settings, fetcher, close: () => db.close(),
    triageCalls: () => aiCalls,
    counts: () => ({ queue: sentToQueue, telegram, paperclip }),
  };
}

function request(body: unknown = fixed, options: { noAuth?: boolean; dryRun?: boolean } = {}) {
  const bytes = JSON.stringify(body);
  const headers = new Headers({ "x-github-event": "workflow_run" });
  if (!options.noAuth) headers.set("x-hub-signature-256",
    "sha256=" + createHmac("sha256", secret).update(bytes).digest("hex"));
  if (options.dryRun) headers.set("x-dry-run", "true");
  return new Request("https://fixture.invalid/webhooks/github", { method: "POST", headers, body: bytes });
}

async function consume(env: Env, body: IntakeMessage) {
  let acked = false;
  const batch = {
    messages: [{ id: "fixture-message", body, ack() { acked = true; }, retry() { assert.fail("Unexpected retry"); } }],
  } as unknown as MessageBatch<IntakeMessage>;
  await worker.queue(batch, env, { waitUntil() {} } as unknown as ExecutionContext);
  assert.equal(acked, true);
}

async function withFixture(run: (fixture: ReturnType<typeof fixture>) => Promise<void>) {
  const f = fixture();
  const fetch = globalThis.fetch;
  globalThis.fetch = f.fetcher;
  try { await run(f); }
  finally { globalThis.fetch = fetch; f.close(); }
}

test("concurrent signed redeliveries and duplicate queue consumption retain one side effect", async () => {
  await withFixture(async (f) => {
    const responses = await Promise.all(Array.from({ length: 12 }, () => handleWebhook(request(), f.env, "github")));
    assert.ok(responses.some((r) => r.status === 202));
    const again = await handleWebhook(request(), f.env, "github");
    assert.equal((await again.json()).duplicate, true);
    assert.equal(f.stored.length, 1);
    assert.equal(f.triageCalls(), 1);
    const msg = f.stored[0];
    const stable = "wh_github_workflow_13_77_1_completed_failure";
    assert.equal(msg.id, stable);
    assert.equal(f.savedMessage(stable), null);
    await Promise.all([consume(f.env, msg), consume(f.env, msg), flushPaperclipInbox(f.env)]);
    assert.deepEqual(f.counts(), { queue: 1, telegram: 1, paperclip: 1 });
    assert.deepEqual((await f.state.listItems()).map((item) => [item.id, item.status]), [[stable, "delivered"]]);
    assert.equal((await f.state.getRecentWebhooks()).length, 1);
  });
});

test("queue rejection retries the original route and never silently acknowledges an unsent alert", async () => {
  await withFixture(async (f) => {
    f.settings.queueFailure = "before";
    const failed = await handleWebhook(request(), f.env, "github");
    assert.equal(failed.status, 503);
    const failure = await failed.json();
    assert.equal(failure.reason, "queue_admission_unconfirmed");
    assert.equal(typeof f.savedMessage(failure.eventId), "string");
    assert.deepEqual(f.counts(), { queue: 1, telegram: 0, paperclip: 0 });
    f.settings.queueFailure = "";
    const changed = { ...fixed, target: "inbox" };
    assert.equal((await handleWebhook(request(changed), f.env, "github")).status, 202);
    assert.equal(f.stored[0].target, "paperclip");
    assert.equal(f.savedMessage(failure.eventId), null);
    await consume(f.env, f.stored[0]);
    assert.deepEqual(f.counts(), { queue: 2, telegram: 1, paperclip: 1 });
  });
});

test("lost queue acknowledgement is recoverable through either delivery without duplicate external sends", async () => {
  await withFixture(async (f) => {
    f.settings.queueFailure = "after";
    const failed = await handleWebhook(request(), f.env, "github");
    assert.equal(failed.status, 503);
    assert.equal(f.stored.length, 1);
    f.settings.queueFailure = "";
    await Promise.all([consume(f.env, f.stored[0]), handleWebhook(request(), f.env, "github")]);
    for (const msg of f.stored.slice(1)) await consume(f.env, msg);
    assert.equal(f.counts().telegram, 1);
    assert.equal(f.counts().paperclip, 1);
    assert.equal((await f.state.listItems()).length, 1);
  });
});

test("ambiguous Telegram and Paperclip completion remain visible and cannot be replayed", async () => {
  await withFixture(async (f) => {
    f.settings.telegramFailure = true;
    f.settings.paperclipFailure = true;
    const first = await handleWebhook(request(), f.env, "github");
    assert.equal(first.status, 503);
    const report = await first.json();
    assert.equal(report.queued, true);
    assert.equal(report.alert, "uncertain");
    await consume(f.env, f.stored[0]);
    await Promise.all([handleWebhook(request(), f.env, "github"), consume(f.env, f.stored[0]), flushPaperclipInbox(f.env)]);
    assert.deepEqual(f.counts(), { queue: 1, telegram: 1, paperclip: 1 });
    assert.equal((await f.state.getRecentWebhooks())[0].reason, "alert_delivery_uncertain");
    assert.equal((await f.state.listItems())[0].last_error, "paperclip_delivery_unconfirmed");
    assert.equal((await f.state.listItems())[0].status, "acked");
    assert.equal(await f.state.getGithubWorkflowEffect(report.eventId, "paperclip"), "uncertain");
  });
});

test("distinct attempts and conclusions retain their route, dry run and recovery stay quiet", async () => {
  await withFixture(async (f) => {
    assert.equal((await handleWebhook(request(fixed, { noAuth: true }), f.env, "github")).status, 401);
    const dry = await handleWebhook(request(fixed, { dryRun: true }), f.env, "github");
    assert.equal((await dry.json()).queued, false);
    const recovered = { ...fixed, workflow_run: { ...fixed.workflow_run, conclusion: "success" } };
    assert.equal((await (await handleWebhook(request(recovered), f.env, "github")).json()).accepted, false);
    assert.equal(f.stored.length, 0);
    await handleWebhook(request(), f.env, "github");
    await handleWebhook(request({ ...fixed, workflow_run: { ...fixed.workflow_run, run_attempt: 2 } }), f.env, "github");
    await handleWebhook(request({ ...fixed, workflow_run: { ...fixed.workflow_run, conclusion: "timed_out" } }), f.env, "github");
    assert.equal(new Set(f.stored.map((item) => item.id)).size, 3);
    assert.equal(f.counts().telegram, 3);
  });
});

test("consumer receipt removes a queued payload after an acknowledgement loss and replay stays idempotent", async () => {
  await withFixture(async (f) => {
    f.settings.queueFailure = "after";
    const response = await handleWebhook(request(), f.env, "github");
    const failed = await response.json();
    assert.equal(response.status, 503);
    assert.equal(typeof f.savedMessage(failed.eventId), "string");
    f.settings.queueFailure = "";
    await consume(f.env, f.stored[0]);
    assert.equal(f.savedMessage(failed.eventId), null);
    const retry = await handleWebhook(request(), f.env, "github");
    assert.equal(retry.status, 202);
    assert.equal((await retry.json()).duplicate, true);
    assert.deepEqual(f.counts(), { queue: 1, telegram: 1, paperclip: 1 });
  });
});

test("authenticated diagnostics survive a crash and event-log retention without exposing the saved payload", async () => {
  await withFixture(async (f) => {
    const finish = f.state.finishGithubWorkflowEffect.bind(f.state);
    f.state.finishGithubWorkflowEffect = async (id, effect, token, status) => {
      if (effect === "telegram") throw new Error("fixture crash before persisting provider receipt");
      await finish(id, effect, token, status);
    };
    const response = await handleWebhook(request(), f.env, "github");
    assert.equal(response.status, 503);
    const { eventId } = await response.json();
    assert.equal(f.savedMessage(eventId), null);
    f.restartState();
    f.ageEffect(eventId, "telegram", 120_000);
    for (let i = 0; i < 101; i++) {
      await f.state.recordWebhook({
        id: "rotated-" + i, received_at: new Date(Date.now() + 60_000).toISOString(),
        source: "fixture", event_type: "fixture", accepted: 1, reason: "fixture", summary: "fixture",
      });
    }
    assert.ok(!(await f.state.getRecentWebhooks(100)).some((event) => event.id === eventId));
    const diagnosticUrl = "https://fixture.invalid/api/webhooks/github-workflow-effects?id=" + eventId;
    const ctx = { waitUntil() {} } as unknown as ExecutionContext;
    const auth = { authorization: "Bearer fixture-operator" };
    assert.equal((await worker.fetch(new Request(diagnosticUrl), f.env, ctx)).status, 401);
    assert.equal((await worker.fetch(new Request(diagnosticUrl + "bad", { headers: auth }), f.env, ctx)).status, 400);
    const diagnostic = await worker.fetch(new Request(diagnosticUrl, { headers: auth }), f.env, ctx);
    assert.equal(diagnostic.status, 200);
    assert.equal(diagnostic.headers.get("cache-control"), "no-store");
    const report = await diagnostic.json();
    assert.deepEqual(Object.keys(report).sort(), ["effects", "id", "ok"]);
    assert.equal(report.id, eventId);
    assert.deepEqual(report.effects.map(({ effect, status }) => [effect, status]), [
      ["paperclip", "pending"], ["telegram", "sending"],
    ]);
    assert.deepEqual(Object.keys(report.effects[1]).sort(), ["ageMs", "effect", "status"]);
    assert.ok(report.effects[1].ageMs >= 120_000);

    f.settings.paperclipFailure = true;
    await consume(f.env, f.stored[0]);
    f.settings.paperclipFailure = false;
    const later = { ...fixed, workflow_run: { ...fixed.workflow_run, id: 82 } };
    assert.equal((await handleWebhook(request(later), f.env, "github")).status, 202);
    await f.state.enqueueItem(f.stored[1]);
    const flush = await flushPaperclipInbox(f.env);
    assert.deepEqual(flush, { checked: 1, delivered: 1, failed: 0 });
    assert.deepEqual(f.counts(), { queue: 2, telegram: 2, paperclip: 2 });
    assert.equal((await f.state.listItems()).filter((item) => item.status === "delivered").length, 1);
    assert.deepEqual((await f.state.getUnresolvedGithubWorkflowEffects(eventId)).map(({ effect, status }) => [effect, status]), [
      ["paperclip", "uncertain"], ["telegram", "sending"],
    ]);
  });
});

test("a missing AI plan receipt falls back without a second external triage call", async () => {
  await withFixture(async (f) => {
    const originalSave = f.state.saveGithubWorkflowPlan.bind(f.state);
    f.state.saveGithubWorkflowPlan = async () => { throw new Error("fixture plan interrupted"); };
    const failed = await handleWebhook(request(), f.env, "github");
    assert.equal(failed.status, 503);
    const { eventId } = await failed.json();
    assert.equal(f.triageCalls(), 1);
    assert.deepEqual(f.counts(), { queue: 0, telegram: 0, paperclip: 0 });
    assert.equal(typeof f.savedMessage(eventId), "string");
    f.state.saveGithubWorkflowPlan = originalSave;
    assert.equal((await handleWebhook(request(), f.env, "github")).status, 202);
    assert.equal(f.triageCalls(), 1);
    assert.equal(f.stored[0].priority, "high");
    assert.doesNotMatch(f.stored[0].body, /AI Triage/);
    assert.match(f.stored[0].body, /CI failed/);
    await consume(f.env, f.stored[0]);
    assert.deepEqual(f.counts(), { queue: 1, telegram: 1, paperclip: 1 });
  });
});

test("v22 rollback flusher preserves a claimed Paperclip row after loss of its receipt", async () => {
  await withFixture(async (f) => {
    const response = await handleWebhook(request(), f.env, "github");
    const { eventId } = await response.json();
    const claimed = await f.state.enqueueItem(f.stored[0]);
    f.state.markDelivered = async () => { throw new Error("fixture crash after Paperclip accepted"); };
    await assert.rejects(deliverItemToPaperclip(f.env, claimed), /fixture crash/);
    f.restartState();
    const old = (await f.state.listItems()).find((item) => item.id === eventId);
    assert.equal(old?.status, "acked");
    assert.equal(old?.last_error, "paperclip_delivery_unconfirmed");
    assert.equal(await f.state.getGithubWorkflowEffect(eventId, "paperclip"), "sending");
    assert.equal(f.counts().paperclip, 1);

    await f.state.enqueueItem({
      id: "fixture-unrelated", source: "fixture", title: "unrelated", body: "fixture only", target: "paperclip",
    });
    assert.deepEqual(await flushPaperclipInboxV22(f.env), { checked: 1, delivered: 1, failed: 0 });
    assert.equal(f.counts().paperclip, 2);
    const items = await f.state.listItems();
    assert.equal(items.find((item) => item.id === eventId)?.status, "acked");
    assert.equal(items.find((item) => item.id === "fixture-unrelated")?.status, "delivered");
  });
});

test("later claimant plans only from the first admitted identity snapshot", { timeout: 5000 }, async () => {
  await withFixture(async (f) => {
    const admit = f.state.admitGithubWorkflow.bind(f.state);
    const firstAdmitted = Promise.withResolvers<void>();
    const resumeFirst = Promise.withResolvers<void>();
    f.state.admitGithubWorkflow = async (event, message) => {
      const result = await admit(event, message);
      if (!result.duplicate) {
        firstAdmitted.resolve();
        await resumeFirst.promise;
      }
      return result;
    };
    const first = handleWebhook(request(), f.env, "github");
    await firstAdmitted.promise;
    try {
      const rephrased = {
        ...fixed, target: "inbox", repository: { ...fixed.repository, full_name: "fixture/later-route" },
        workflow_run: { ...fixed.workflow_run, name: "later untrusted display value" },
      };
      const later = await handleWebhook(request(rephrased), f.env, "github");
      assert.equal(later.status, 202);
      assert.equal((await later.json()).duplicate, true);
      assert.equal(f.triageCalls(), 1);
      assert.equal(f.stored.length, 1);
      assert.equal(f.stored[0].target, "paperclip");
      assert.equal(f.stored[0].priority, "high");
      assert.match(f.stored[0].title, /fixture\/project/);
      assert.match(f.stored[0].body, /CI failed/);
      assert.doesNotMatch(f.stored[0].body, /later-route|later untrusted/);
      await consume(f.env, f.stored[0]);
    } finally {
      resumeFirst.resolve();
      await first;
    }
    assert.deepEqual(f.counts(), { queue: 1, telegram: 1, paperclip: 1 });
  });
});

test("a stop pressed after the claim but before sending puts the item back in the queue, to be sent once later", async () => {
  await withFixture(async (f) => {
    const kv = new Map<string, string>();
    Object.assign(f.env, { OAUTH_KV: {
      async get(k: string) { return kv.get(k) ?? null; }, async put(k: string, v: string) { kv.set(k, v); },
    } });
    const { eventId } = await (await handleWebhook(request(), f.env, "github")).json();
    const item = await f.state.enqueueItem(f.stored[0]);
    let stopTag: string | null = null;
    Object.assign(f.env, { PAPERCLIP_API_KEY: undefined, SS_PAPERCLIP_API_KEY: { async get() {
      const stopRes = await setGlobalEstop(f.env, { setBy: "test", source: "telegram" });
      if (stopRes.ok) stopTag = stopRes.state.integrity.value.slice(0, 16);
      return "fixture";
    } } });
    assert.equal((await deliverItemToPaperclip(f.env, item)).delivered, false);
    assert.equal(f.counts().paperclip, 0);
    assert.equal(await f.state.getGithubWorkflowEffect(eventId, "paperclip"), "pending");
    assert.equal((await f.state.listItems()).find((i) => i.id === eventId)?.status, "queued");

    kv.clear();
    if (stopTag) await f.state.forgetStop(stopTag);
    Object.assign(f.env, { PAPERCLIP_API_KEY: "fixture", SS_PAPERCLIP_API_KEY: undefined });
    await flushPaperclipInbox(f.env);
    await flushPaperclipInbox(f.env);
    assert.equal(f.counts().paperclip, 1);
  });
});

test("A-25: sends idempotencyKey edge-inbox:<item.id> in POST /issues JSON body", async () => {
  await withFixture(async (f) => {
    const bodies: Array<Record<string, unknown>> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/issues")) {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json({ id: "fixture-issue" });
      }
      return f.fetcher(input);
    }) as typeof fetch;
    try {
      const { eventId } = await (await handleWebhook(request(), f.env, "github")).json();
      const item = await f.state.enqueueItem(f.stored[0]);
      const res = await deliverItemToPaperclip(f.env, item);
      assert.equal(res.delivered, true);
      assert.equal(bodies.length, 1);
      assert.equal(bodies[0].idempotencyKey, `edge-inbox:${item.id}`);
      assert.equal(item.id, eventId);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
