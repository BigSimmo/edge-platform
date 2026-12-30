import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../src/index.ts";
import { buildCommandDigest, sendCommandDigest } from "../src/commandDigest.ts";
import { compactIssue, PAPERCLIP_CACHE_KEY } from "../src/paperclipIssueCache.ts";
import { ESTOP_KV_KEY, setGlobalEstop } from "../src/estop.ts";
import { DEADMAN_KV_KEY } from "../src/monitor.ts";
import type { Env } from "../src/types.ts";

const TITLE = "Owner-only fixture";

function memoryKv(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    kv: {
      get: async (key: string) => store.get(key) ?? null,
      put: async (key: string, value: string) => {
        store.set(key, value);
      },
      delete: async (key: string) => {
        store.delete(key);
      },
    },
  };
}

function envWithOwnerTask(extra: Record<string, string> = {}): Env {
  const now = Date.now();
  const issue = compactIssue({
    id: "internal-8",
    identifier: "JOSA-8",
    title: TITLE,
    status: "todo",
    assigneeUserId: "owner",
    updatedAt: new Date(now - 60_000).toISOString(),
  });
  const snapshot = { built_at: now, count: 1, withheld: 0, issues: issue ? [issue] : [], open_work_withheld: [] };
  const { kv } = memoryKv({ [PAPERCLIP_CACHE_KEY]: JSON.stringify(snapshot), ...extra });
  const state = {
    getSummary: async () => ({ monitors: [], inboxQueued: 0 }),
    getInboxStuck: async () => ({ count: 0, oldestAgeMs: null, breakdown: { paperclip: 0, pc_mail_cmd: 0, alert_events_pending: 0, alert_sources: [] } }),
    listBackupSnapshots: async () => [],
    recentStop: async () => null,
    noteStop: async () => null,
  };
  return {
    EDGE_HUB_TOKEN: "test-edge-hub-token",
    TELEGRAM_BOT_TOKEN: "digest-test-token",
    TELEGRAM_CHAT_ID: "12345",
    OAUTH_KV: kv,
    HUB_STATE: {
      idFromName: () => "primary",
      get: () => state,
    },
    PAPERCLIP_PUBLIC_URL: "https://paperclip.example.test",
  } as unknown as Env;
}

async function withTelegramSpy<T>(fn: (calls: string[]) => Promise<T>): Promise<T> {
  const calls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("api.telegram.org")) {
      calls.push(typeof init?.body === "string" ? init.body : "");
      return Response.json({ ok: true, result: { message_id: 1 } });
    }
    return original(input, init);
  }) as typeof fetch;
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = original;
  }
}

describe("command digest", () => {
  it("keeps an owner-only title off the shared digest and the shared send response", async () => {
    const env = envWithOwnerTask();
    const now = Date.now();
    const owner = await buildCommandDigest(env, now, true);
    const shared = await buildCommandDigest(env, now, false);
    assert.match(owner.text, /Owner-only fixture/);
    assert.match(owner.text, /JOSA-8/);
    assert.doesNotMatch(shared.text, /Owner-only fixture/);
    assert.match(shared.text, /JOSA-8/);
    assert.deepEqual(shared.waiting_ids, ["JOSA-8"]);

    await withTelegramSpy(async (calls) => {
      const sent = await sendCommandDigest(env, now);
      assert.equal(sent.sent, true);
      assert.equal(calls.length, 1);
      assert.match(calls[0], /Owner-only fixture/);
      assert.doesNotMatch(JSON.stringify(sent), /Owner-only fixture/);
      assert.match(sent.digest.text, /JOSA-8/);

      const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
      const res = await worker.fetch(
        new Request("https://edge.joshsimpson.me/api/digest/send", {
          method: "POST",
          headers: { authorization: "Bearer test-edge-hub-token" },
        }),
        env,
        ctx,
      );
      assert.equal(res.status, 200);
      const body = await res.text();
      assert.doesNotMatch(body, /Owner-only fixture/);
      assert.match(body, /JOSA-8/);
      assert.equal(calls.length, 2);
    });
  });

  it("does not Telegram the digest while ESTOP is active or unreadable, and still serves the read-only digest", async () => {
    const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
    const stopped = envWithOwnerTask();
    await setGlobalEstop(stopped, { reason: "test-stop", setBy: "josh", source: "telegram" });
    const corrupt = envWithOwnerTask({ [ESTOP_KV_KEY]: "{corrupt" });

    for (const [label, env, error] of [
      ["active", stopped, "estop_active"],
      ["corrupt", corrupt, "estop_corrupt_stop"],
    ] as const) {
      await withTelegramSpy(async (calls) => {
        const sent = await sendCommandDigest(env);
        assert.equal(sent.sent, false, label);
        assert.equal(calls.length, 0, label);
        assert.doesNotMatch(JSON.stringify(sent), /Owner-only fixture/);

        const send = await worker.fetch(
          new Request("https://edge.joshsimpson.me/api/digest/send", {
            method: "POST",
            headers: { authorization: "Bearer test-edge-hub-token" },
          }),
          env,
          ctx,
        );
        assert.equal(send.status, 423, label);
        const blocked = (await send.json()) as { error: string };
        assert.equal(blocked.error, error, label);
        assert.equal(calls.length, 0, label);

        const read = await worker.fetch(
          new Request("https://edge.joshsimpson.me/api/digest", {
            headers: { authorization: "Bearer test-edge-hub-token" },
          }),
          env,
          ctx,
        );
        assert.equal(read.status, 200, label);
        const body = await read.text();
        assert.doesNotMatch(body, /Owner-only fixture/);
        assert.match(body, /JOSA-8/);
        assert.equal(calls.length, 0, label);
      });
    }
  });

  it("does not Telegram when ESTOP becomes active or unreadable while the digest is being built", async () => {
    for (const mode of ["active", "corrupt"] as const) {
      const env = envWithOwnerTask();
      const hub = env.HUB_STATE.get(env.HUB_STATE.idFromName("primary")) as {
        getSummary: () => Promise<{ monitors: unknown[]; inboxQueued: number }>;
      };
      const original = hub.getSummary;
      hub.getSummary = async () => {
        if (mode === "active") await setGlobalEstop(env, { reason: "pressed-during-digest", setBy: "josh", source: "telegram" });
        else await env.OAUTH_KV!.put(ESTOP_KV_KEY, "{corrupt");
        return original();
      };
      await withTelegramSpy(async (calls) => {
        const sent = await sendCommandDigest(env);
        assert.equal(sent.sent, false, mode);
        assert.equal(calls.length, 0, mode);
        assert.doesNotMatch(JSON.stringify(sent), /Owner-only fixture/);
      });
    }
  });

  it("does not Telegram when ESTOP becomes active or unreadable during the Secrets Store lookup", async () => {
    for (const mode of ["active", "corrupt"] as const) {
      const env = envWithOwnerTask();
      env.SS_TELEGRAM_BOT_TOKEN = {
        get: async () => {
          if (mode === "active") await setGlobalEstop(env, { reason: "pressed-during-secret-lookup", setBy: "josh", source: "telegram" });
          else await env.OAUTH_KV!.put(ESTOP_KV_KEY, "{corrupt");
          return "digest-test-token";
        },
      } as Env["SS_TELEGRAM_BOT_TOKEN"];
      await withTelegramSpy(async (calls) => {
        const sent = await sendCommandDigest(env);
        assert.equal(sent.sent, false, mode);
        assert.equal(calls.length, 0, mode);
      });
    }
  });

  it("lets the monitor heartbeat and outside watch finish while a slow morning digest is still sending", async () => {
    const store = new Map<string, string>();
    let releaseDigest!: () => void;
    const digestGate = new Promise<void>((resolve) => {
      releaseDigest = resolve;
    });
    let digestStarted = false;
    const env = {
      EDGE_HUB_TOKEN: "test-edge-hub-token",
      TELEGRAM_BOT_TOKEN: "digest-test-token",
      TELEGRAM_CHAT_ID: "12345",
      OAUTH_KV: {
        get: async (key: string) => store.get(key) ?? null,
        put: async (key: string, value: string) => {
          store.set(key, value);
        },
        delete: async (key: string) => {
          store.delete(key);
        },
      },
      HUB_STATE: {
        idFromName: () => "primary",
        get: () => ({
          getSummary: async () => ({ monitors: [], inboxQueued: 0 }),
          getInboxStuck: async () => ({ count: 0, oldestAgeMs: null, breakdown: { paperclip: 0, pc_mail_cmd: 0, alert_events_pending: 0, alert_sources: [] } }),
          listBackupSnapshots: async () => [],
          recentStop: async () => null,
          noteStop: async () => null,
          updateMonitorResult: async (res: { target: string }) => ({ row: { target: res.target }, transition: "none" }),
          getMonitorSnapshot: async () => [],
          drainHealthOnlyGithubInbox: async () => 0,
          drainExpiredInboxItems: async () => ({ checked: 0, drained: 0, protected: 0, dryRun: false, cutoffIso: "" }),
          listItems: async () => [],
          listQueuedForDelivery: async () => [],
        }),
      },
      PAPERCLIP_PUBLIC_URL: "https://paperclip.example.test",
      OPENCLAW_PUBLIC_URL: "https://joshsimpson.me",
      HEALTHCHECKS_HUB_PING_URL: "https://hc-ping.com/11111111-2222-3333-4444-555555555555",
    } as unknown as Env;

    let outsideWatchPinged = false;
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = typeof init?.body === "string" ? init.body : "";
      if (url.startsWith("https://hc-ping.com/")) {
        outsideWatchPinged = true;
        return new Response("OK", { status: 200 });
      }
      if (url.includes("api.telegram.org") && body.includes("Edge Hub digest")) {
        digestStarted = true;
        await digestGate;
        return Response.json({ ok: true, result: { message_id: 1 } });
      }
      if (url.includes("api.telegram.org")) return Response.json({ ok: true, result: { message_id: 2 } });
      return new Response(JSON.stringify({ ok: true, status: "ok", result: { tools: [{ name: "stub" }] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const waited: Promise<unknown>[] = [];
    const scheduledTime = Date.parse("2026-12-19T23:30:00Z");
    const origNow = Date.now;
    Date.now = () => scheduledTime;
    try {
      await worker.scheduled(
        { cron: "*/5 * * * *", scheduledTime } as ScheduledController,
        env,
        { waitUntil(p: Promise<unknown>) { waited.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext,
      );
      for (let i = 0; i < 200 && (!store.has(DEADMAN_KV_KEY) || (!outsideWatchPinged && !store.has("outside-watch:failed-run:v1"))); i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(digestStarted, true);
      assert.equal(store.has(DEADMAN_KV_KEY), true);
      assert.equal(outsideWatchPinged || store.has("outside-watch:failed-run:v1"), true);
      releaseDigest();
      await Promise.all(waited);
    } finally {
      Date.now = origNow;
      globalThis.fetch = original;
      releaseDigest();
    }
  });
});
