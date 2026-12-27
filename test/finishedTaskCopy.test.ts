import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { ESTOP_KV_KEY } from "../src/estop.ts";
import { runFinishedTaskCopyCheck, TASK_COPY_FALLBACK_URL, TASK_COPY_URL } from "../src/finishedTaskCopy.ts";
import type { AlertEventInput } from "../src/alertEvents.ts";
import type { Env } from "../src/types.ts";

// Made-up tasks only.
const DAY = 86_400_000;
const NOW = Date.parse("2026-12-30T01:00:00Z");
const BEHIND = "cloud-health:finished-task-copy";
const UNCHECKED = "cloud-health:finished-task-copy-unchecked";
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const done = (n: number, daysAgo: number) => ({ identifier: `JOSA-${n}`, title: "SECRET-TITLE", status: "done", completedAt: new Date(NOW - daysAgo * DAY).toISOString() });

function setup(tasks: ReturnType<typeof done>[], copied: number[]) {
  const kv = new Map<string, string>();
  const events: AlertEventInput[] = [];
  const f = { kv, events, copyStatus: 200, paperclipFails: false, tasks, copied, requests: [] as string[], env: {} as Env };
  f.env = {
    ALERTS_TO_PAPERCLIP: "health-only", PAPERCLIP_ALERTS_API_KEY: "alerts-fixture", PAPERCLIP_API_KEY: "shared-fixture",
    PAPERCLIP_COMPANY_ID: "comp-1", PAPERCLIP_PUBLIC_URL: "https://paperclip.example", GITHUB_LEDGER_READ_TOKEN: "ledger-fixture",
    OAUTH_KV: { get: async (k: string) => kv.get(k) ?? null, put: async (k: string, v: string) => { kv.set(k, v); } },
    HUB_STATE: { idFromName: () => "primary", get: () => ({
      recentStop: async () => null,
      recordAlertEvent: async (e: AlertEventInput) => { events.push(e); return { inserted: true }; },
    }) },
    PAPERCLIP_SERVICE: { fetch: async (url: string) => {
      const u = new URL(url);
      assert.equal(u.searchParams.get("status"), "done");
      if (f.paperclipFails && Number(u.searchParams.get("offset")) > 0) return new Response("no", { status: 500 });
      const from = Number(u.searchParams.get("offset"));
      return Response.json(f.tasks.slice(from, from + Number(u.searchParams.get("limit"))));
    } },
  } as unknown as Env;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    f.requests.push(url);
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer ledger-fixture");
    return new Response(f.copied.map((n) => JSON.stringify({ id: `task:JOSA-${n}`, title: "SECRET-TITLE" })).join("\n") + "\n", { status: f.copyStatus });
  }) as typeof fetch;
  return f;
}
const opens = (events: AlertEventInput[]) => events.filter((e) => e.op === "open").map((e) => e.sourceKey);

describe("finished-task copy check (item 58)", () => {
  it("stays quiet when everything is copied, or nothing new has finished", async () => {
    const f = setup([done(1, 9), done(2, 5)], [1, 2]);
    await runFinishedTaskCopyCheck(f.env, NOW);
    assert.deepEqual(opens(f.events), []);
    assert.deepEqual(f.requests, [TASK_COPY_URL]);
  });

  it("skips a finished task with no finish time and still finds the others", async () => {
    const undated = { ...done(1, 9), completedAt: null } as unknown as ReturnType<typeof done>;
    const f = setup([undated, done(2, 5), done(3, 5)], [2]);
    await runFinishedTaskCopyCheck(f.env, NOW);
    assert.equal(opens(f.events).length, 1);
    assert.match(f.events.find((e) => e.op === "open")?.detail ?? "", /^1 tasks .*JOSA-3/);
  });

  it("allows two days for the copy to be merged", async () => {
    const f = setup([done(1, 9), done(2, 1.9)], [1]);
    await runFinishedTaskCopyCheck(f.env, NOW);
    assert.deepEqual(opens(f.events), []);
  });

  it("raises one agent task, with task numbers only, once a finished task is missing for longer", async () => {
    const f = setup([done(1, 9), done(2, 2.1), ...Array.from({ length: 400 }, (_, i) => done(100 + i, 20))], [1, ...Array.from({ length: 400 }, (_, i) => 100 + i)]);
    await runFinishedTaskCopyCheck(f.env, NOW);
    assert.deepEqual(opens(f.events), [BEHIND]);
    const event = f.events.find((e) => e.op === "open")!;
    assert.equal(event.kind, "health");
    assert.match(event.detail, /^1 tasks .*\(JOSA-2\)/);
    assert.equal(JSON.stringify(f.events).includes("SECRET-TITLE"), false);
    f.copied.push(2);
    f.events.length = 0;
    await runFinishedTaskCopyCheck(f.env, NOW + DAY);
    assert.deepEqual(f.events.map((e) => `${e.sourceKey}:${e.op}`), [`${UNCHECKED}:resolve`, `${BEHIND}:resolve`]);
  });

  it("never calls an unreadable list all clear, and says so after two days", async () => {
    for (const fault of ["copy", "copy-empty", "paperclip-part"]) {
      const f = setup([done(1, 9)], [1]);
      await runFinishedTaskCopyCheck(f.env, NOW);
      f.events.length = 0;
      if (fault === "copy") f.copyStatus = 404;
      if (fault === "copy-empty") f.copied = [];
      if (fault === "paperclip-part") f.paperclipFails = true;
      await runFinishedTaskCopyCheck(f.env, NOW + DAY);
      assert.deepEqual(f.events, [], `${fault}: one bad day is quiet`);
      await runFinishedTaskCopyCheck(f.env, NOW + 2 * DAY - 60_000);
      assert.deepEqual(f.events.map((e) => `${e.sourceKey}:${e.op}`), [`${UNCHECKED}:open`], fault);
    }
  });

  it("starts the two days at the first failed try when it has never worked", async () => {
    const f = setup([done(1, 9)], [1]);
    f.copyStatus = 404;
    await runFinishedTaskCopyCheck(f.env, NOW);
    assert.deepEqual(f.events, []);
    await runFinishedTaskCopyCheck(f.env, NOW + 2 * DAY);
    assert.deepEqual(opens(f.events), [UNCHECKED]);
  });

  it("falls back to main when ledger-data returns 404", async () => {
    const f = setup([done(1, 9)], [1]);
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      f.requests.push(url);
      assert.equal(init.redirect, "manual");
      if (url === TASK_COPY_URL) return new Response("missing", { status: 404 });
      assert.equal(url, TASK_COPY_FALLBACK_URL);
      return new Response(JSON.stringify({ id: "task:JOSA-1" }) + "\n", { status: 200 });
    }) as typeof fetch;
    await runFinishedTaskCopyCheck(f.env, NOW);
    assert.deepEqual(f.requests, [TASK_COPY_URL, TASK_COPY_FALLBACK_URL]);
    assert.deepEqual(opens(f.events), []);
  });

  it("does nothing during an emergency stop, or with agent alerts off", async () => {
    const f = setup([done(1, 9)], []);
    f.kv.set(ESTOP_KV_KEY, JSON.stringify({ stopped: true, until: null, reason: "test" }));
    await runFinishedTaskCopyCheck(f.env, NOW);
    f.kv.clear();
    await runFinishedTaskCopyCheck({ ...f.env, ALERTS_TO_PAPERCLIP: "" }, NOW);
    assert.deepEqual(f.requests, []);
    assert.deepEqual(f.events, []);
  });
});
