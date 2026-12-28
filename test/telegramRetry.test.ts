import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sendTelegramMessage } from "../src/telegram.ts";
import { resendRefusedAlerts } from "../src/telegramRetry.ts";
import type { Env } from "../src/types.ts";

function makeFakeEnv(initialTexts: string[] = [], dropped = 0) {
  let queue = [...initialTexts];
  let currentDropped = dropped;
  const requeueCalls: string[][] = [];
  const state = {
    async takeTelegramRetries() {
      const result = { texts: queue, dropped: currentDropped };
      queue = [];
      currentDropped = 0;
      return result;
    },
    async requeueTelegramRetries(texts: string[]) {
      requeueCalls.push([...texts]);
      queue.push(...texts);
    },
  };
  const env = {
    TELEGRAM_BOT_TOKEN: "syn-token-000",
    TELEGRAM_CHAT_ID: "123456",
    HUB_STATE: {
      idFromName: () => "singleton",
      get: () => state,
    },
  } as unknown as Env;
  return { env, requeueCalls, getQueue: () => [...queue] };
}

describe("Telegram HTTP 429 retry_after parsing", () => {
  it("parses parameters.retry_after from JSON body and prefers it over Retry-After header", async () => {
    const origFetch = globalThis.fetch;
    try {
      const { env } = makeFakeEnv();
      globalThis.fetch = async () =>
        new Response(
          JSON.stringify({ ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 4 } }),
          { status: 429, headers: { "content-type": "application/json", "retry-after": "20" } },
        );
      const res = await sendTelegramMessage(env, "synthetic alert");
      assert.equal(res.ok, false);
      assert.equal(res.retryAfterSec, 4);
      assert.match(res.error ?? "", /^Telegram HTTP 429: /);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("falls back to numeric Retry-After header when body is non-JSON or lacks retry_after", async () => {
    const origFetch = globalThis.fetch;
    try {
      const { env } = makeFakeEnv();
      globalThis.fetch = async () =>
        new Response("rate limited", { status: 429, headers: { "retry-after": "7" } });
      const res1 = await sendTelegramMessage(env, "synthetic alert 1");
      assert.equal(res1.ok, false);
      assert.equal(res1.retryAfterSec, 7);

      globalThis.fetch = async () =>
        new Response(JSON.stringify({ ok: false, parameters: {} }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "2.1" },
        });
      const res2 = await sendTelegramMessage(env, "synthetic alert 2");
      assert.equal(res2.ok, false);
      assert.equal(res2.retryAfterSec, 3);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("clamps valid values to 1..300 seconds and ignores invalid or non-429 values", async () => {
    const origFetch = globalThis.fetch;
    try {
      const { env } = makeFakeEnv();
      const cases: Array<{ status: number; body: string; header?: string; expected: number | undefined }> = [
        { status: 429, body: JSON.stringify({ parameters: { retry_after: 0.2 } }), expected: 1 },
        { status: 429, body: JSON.stringify({ parameters: { retry_after: 999 } }), expected: 300 },
        { status: 429, body: JSON.stringify({ parameters: { retry_after: 0 } }), expected: undefined },
        { status: 429, body: JSON.stringify({ parameters: { retry_after: -5 } }), expected: undefined },
        { status: 429, body: JSON.stringify({ parameters: { retry_after: "5" } }), expected: undefined },
        { status: 429, body: "limited", header: "Wed, 21 Oct 2026 07:28:00 GMT", expected: undefined },
        { status: 429, body: "limited", header: "12abc", expected: undefined },
        { status: 429, body: "limited", header: "-3", expected: undefined },
        { status: 500, body: JSON.stringify({ parameters: { retry_after: 5 } }), header: "5", expected: undefined },
      ];
      for (const c of cases) {
        const headers: Record<string, string> = {};
        if (c.header !== undefined) headers["retry-after"] = c.header;
        globalThis.fetch = async () => new Response(c.body, { status: c.status, headers });
        const res = await sendTelegramMessage(env, "synthetic");
        assert.equal(res.ok, false);
        assert.equal(res.retryAfterSec, c.expected, `case status=${c.status} body=${c.body} header=${c.header}`);
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("resendRefusedAlerts HTTP 429 handling", () => {
  it("waits once via injected sleep and retries once inline when retry_after fits the budget", async () => {
    const origFetch = globalThis.fetch;
    try {
      const { env, requeueCalls, getQueue } = makeFakeEnv(["alert-1", "alert-2"]);
      const sleeps: number[] = [];
      let calls = 0;
      globalThis.fetch = async () => {
        calls++;
        if (calls === 1) {
          return new Response(JSON.stringify({ ok: false, parameters: { retry_after: 2 } }), { status: 429 });
        }
        return new Response(JSON.stringify({ ok: true, result: { message_id: calls } }), { status: 200 });
      };
      const ok = await resendRefusedAlerts(env, {
        sendMs: 5_000,
        runMs: 30_000,
        sleep: async (ms) => { sleeps.push(ms); },
      });
      assert.equal(ok, true);
      assert.deepEqual(sleeps, [2_000]);
      assert.equal(calls, 3);
      assert.deepEqual(requeueCalls, []);
      assert.deepEqual(getQueue(), []);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("stops immediately without sleeping and requeues slice(i + 1) when retry_after exceeds 5s inline cap", async () => {
    const origFetch = globalThis.fetch;
    try {
      const { env, requeueCalls, getQueue } = makeFakeEnv(["alert-1", "alert-2", "alert-3"]);
      const sleeps: number[] = [];
      let calls = 0;
      globalThis.fetch = async () => {
        calls++;
        return new Response(JSON.stringify({ ok: false, parameters: { retry_after: 6 } }), { status: 429 });
      };
      const ok = await resendRefusedAlerts(env, {
        sendMs: 5_000,
        runMs: 30_000,
        sleep: async (ms) => { sleeps.push(ms); },
      });
      assert.equal(ok, false);
      assert.deepEqual(sleeps, []);
      assert.equal(calls, 1);
      assert.deepEqual(requeueCalls, [["alert-2", "alert-3"]]);
      assert.deepEqual(getQueue(), ["alert-2", "alert-3"]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("stops without sleeping when retry_after leaves no room in runMs budget", async () => {
    const origFetch = globalThis.fetch;
    try {
      const { env, requeueCalls } = makeFakeEnv(["alert-1", "alert-2"]);
      const sleeps: number[] = [];
      let calls = 0;
      globalThis.fetch = async () => {
        calls++;
        return new Response(JSON.stringify({ ok: false, parameters: { retry_after: 1 } }), { status: 429 });
      };
      const ok = await resendRefusedAlerts(env, {
        sendMs: 5_000,
        runMs: 1_000,
        sleep: async (ms) => { sleeps.push(ms); },
      });
      assert.equal(ok, false);
      assert.deepEqual(sleeps, []);
      assert.equal(calls, 1);
      assert.deepEqual(requeueCalls, [["alert-2"]]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("does not spin indefinitely on persistent 429: retries once, drops current alert, requeues slice(i + 1)", async () => {
    const origFetch = globalThis.fetch;
    try {
      const { env, requeueCalls, getQueue } = makeFakeEnv(["alert-1", "alert-2", "alert-3"]);
      const sleeps: number[] = [];
      let calls = 0;
      globalThis.fetch = async () => {
        calls++;
        return new Response(JSON.stringify({ ok: false, parameters: { retry_after: 1 } }), { status: 429 });
      };
      const ok = await resendRefusedAlerts(env, {
        sendMs: 5_000,
        runMs: 30_000,
        sleep: async (ms) => { sleeps.push(ms); },
      });
      assert.equal(ok, false);
      assert.deepEqual(sleeps, [1_000]);
      assert.equal(calls, 2);
      assert.deepEqual(requeueCalls, [["alert-2", "alert-3"]]);
      assert.deepEqual(getQueue(), ["alert-2", "alert-3"]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("continues to later alerts if the inline retry fails with a non-429 error", async () => {
    const origFetch = globalThis.fetch;
    try {
      const { env, requeueCalls, getQueue } = makeFakeEnv(["alert-1", "alert-2"]);
      const sleeps: number[] = [];
      let calls = 0;
      globalThis.fetch = async () => {
        calls++;
        if (calls === 1) {
          return new Response(JSON.stringify({ ok: false, parameters: { retry_after: 1 } }), { status: 429 });
        }
        if (calls === 2) {
          return new Response("server error", { status: 500 });
        }
        return new Response(JSON.stringify({ ok: true, result: { message_id: 99 } }), { status: 200 });
      };
      const ok = await resendRefusedAlerts(env, {
        sendMs: 5_000,
        runMs: 30_000,
        sleep: async (ms) => { sleeps.push(ms); },
      });
      assert.equal(ok, false);
      assert.deepEqual(sleeps, [1_000]);
      assert.equal(calls, 3);
      assert.deepEqual(requeueCalls, []);
      assert.deepEqual(getQueue(), []);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("does not call requeueTelegramRetries when 429 stops the last queued alert", async () => {
    const origFetch = globalThis.fetch;
    try {
      const { env, requeueCalls } = makeFakeEnv(["only-alert"]);
      let calls = 0;
      globalThis.fetch = async () => {
        calls++;
        return new Response(JSON.stringify({ ok: false, parameters: { retry_after: 30 } }), { status: 429 });
      };
      const ok = await resendRefusedAlerts(env, {
        sendMs: 5_000,
        runMs: 30_000,
        sleep: async () => {},
      });
      assert.equal(ok, false);
      assert.equal(calls, 1);
      assert.deepEqual(requeueCalls, []);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
