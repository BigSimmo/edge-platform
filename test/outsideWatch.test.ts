import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { OUTSIDE_WATCH_TIMEOUT_MS, pingOutsideWatch } from "../src/outsideWatch.ts";
import worker from "../src/index.ts";

const VALID_URL = "https://hc-ping.com/11111111-2222-3333-4444-555555555555";

function withMockFetch<T>(
  impl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  fn: () => Promise<T>,
): Promise<T> {
  const orig = globalThis.fetch;
  globalThis.fetch = impl as typeof fetch;
  return fn().finally(() => {
    globalThis.fetch = orig;
  });
}

function captureLogs<T>(fn: () => Promise<T>): Promise<{ result: T; logs: string[] }> {
  const logs: string[] = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origErr = console.error;
  const push = (...args: unknown[]) => logs.push(args.map(String).join(" "));
  console.log = push;
  console.warn = push;
  console.error = push;
  return fn()
    .then((result) => ({ result, logs }))
    .finally(() => {
      console.log = origLog;
      console.warn = origWarn;
      console.error = origErr;
    });
}

describe("outside watch ping (Healthchecks.io)", () => {
  it("makes no fetch when HEALTHCHECKS_HUB_PING_URL is unset or blank", async () => {
    const calls: string[] = [];
    await withMockFetch(
      async (u) => {
        calls.push(String(u));
        return new Response("OK", { status: 200 });
      },
      async () => {
        await pingOutsideWatch({} as any, true);
        await pingOutsideWatch({ HEALTHCHECKS_HUB_PING_URL: "" } as any, true);
        await pingOutsideWatch({ HEALTHCHECKS_HUB_PING_URL: "   " } as any, false);
      },
    );
    assert.equal(calls.length, 0);
  });

  it("sends one GET to the ping URL when ok is true", async () => {
    const calls: Array<{ url: string; method?: string; hasSignal: boolean }> = [];
    await withMockFetch(
      async (u, init) => {
        calls.push({ url: String(u), method: init?.method, hasSignal: Boolean(init?.signal) });
        return new Response("OK", { status: 200 });
      },
      async () => {
        await pingOutsideWatch({ HEALTHCHECKS_HUB_PING_URL: VALID_URL } as any, true);
        await pingOutsideWatch({ HEALTHCHECKS_HUB_PING_URL: `${VALID_URL}/` } as any, true);
      },
    );
    assert.equal(calls.length, 2);
    assert.deepEqual(
      calls.map((c) => [c.method, c.url, c.hasSignal]),
      [
        ["GET", VALID_URL, true],
        ["GET", VALID_URL, true],
      ],
    );
  });

  it("sends one GET to <url>/fail when ok is false", async () => {
    const calls: Array<{ url: string; method?: string }> = [];
    await withMockFetch(
      async (u, init) => {
        calls.push({ url: String(u), method: init?.method });
        return new Response("OK", { status: 200 });
      },
      async () => {
        await pingOutsideWatch({ HEALTHCHECKS_HUB_PING_URL: VALID_URL } as any, false);
        await pingOutsideWatch({ HEALTHCHECKS_HUB_PING_URL: `${VALID_URL}/` } as any, false);
      },
    );
    assert.equal(calls.length, 2);
    assert.deepEqual(
      calls.map((c) => [c.method, c.url]),
      [
        ["GET", `${VALID_URL}/fail`],
        ["GET", `${VALID_URL}/fail`],
      ],
    );
  });

  it("ignores non-hc-ping.com, http, and malformed URLs with a log line and no fetch", async () => {
    const calls: string[] = [];
    const badUrls = [
      "http://hc-ping.com/secret-token-1",
      "https://example.com/secret-token-2",
      "https://sub.hc-ping.com/secret-token-3",
      "https://hc-ping.com.evil.com/secret-token-4",
      "https://hc-ping.com:8443/secret-token-5",
      "https://user:pass@hc-ping.com/secret-token-6",
      "https://hc-ping.com/",
      "not-a-valid-url",
    ];
    const { logs } = await captureLogs(() =>
      withMockFetch(
        async (u) => {
          calls.push(String(u));
          return new Response("OK", { status: 200 });
        },
        async () => {
          for (const u of badUrls) {
            await pingOutsideWatch({ HEALTHCHECKS_HUB_PING_URL: u } as any, true);
          }
        },
      ),
    );
    assert.equal(calls.length, 0);
    assert.equal(logs.length, badUrls.length);
    for (const line of logs) {
      assert.doesNotMatch(line, /secret-token-/);
      assert.doesNotMatch(line, /user:pass/);
    }
  });

  it("never throws when fetch throws or returns an error status, and never logs the secret URL", async () => {
    const secretUrl = "https://hc-ping.com/99999999-aaaa-bbbb-cccc-dddddddddddd";
    const { logs } = await captureLogs(() =>
      withMockFetch(
        async () => {
          throw new Error(`network down for ${secretUrl}`);
        },
        async () => {
          await assert.doesNotReject(() => pingOutsideWatch({ HEALTHCHECKS_HUB_PING_URL: secretUrl } as any, true));
        },
      ),
    );
    assert.ok(logs.length >= 1);
    assert.ok(logs.every((l) => !l.includes("99999999-aaaa-bbbb-cccc-dddddddddddd")));

    const { logs: statusLogs } = await captureLogs(() =>
      withMockFetch(
        async () => new Response("rate limited", { status: 503 }),
        async () => {
          await assert.doesNotReject(() => pingOutsideWatch({ HEALTHCHECKS_HUB_PING_URL: secretUrl } as any, false));
        },
      ),
    );
    assert.ok(statusLogs.some((l) => /503/.test(l)));
    assert.ok(statusLogs.every((l) => !l.includes("99999999-aaaa-bbbb-cccc-dddddddddddd")));
  });

  it("enforces a 10 s default timeout and aborts hung fetches without throwing", async () => {
    assert.equal(OUTSIDE_WATCH_TIMEOUT_MS, 10_000);
    let aborted = false;
    const { logs } = await captureLogs(() =>
      withMockFetch(
        (_u, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              aborted = true;
              reject(new DOMException("aborted", "AbortError"));
            });
          }),
        async () => {
          await assert.doesNotReject(() =>
            pingOutsideWatch({ HEALTHCHECKS_HUB_PING_URL: VALID_URL } as any, true, { timeoutMs: 25 }),
          );
        },
      ),
    );
    assert.equal(aborted, true);
    assert.ok(logs.length >= 1);
  });

  it("wires the 5-minute scheduled() cron to ping ok on success and /fail on cycle error, not on the daily cron", async () => {
    const kvStore = new Map<string, string>();
    const kv = {
      get: async (k: string) => kvStore.get(k) ?? null,
      put: async (k: string, v: string) => {
        kvStore.set(k, v);
      },
      delete: async (k: string) => {
        kvStore.delete(k);
      },
    };
    const makeEnv = (failHubState: boolean) =>
      ({
        HEALTHCHECKS_HUB_PING_URL: VALID_URL,
        OAUTH_KV: kv,
        PAPERCLIP_PUBLIC_URL: "https://paperclip-mcp.joshsimpson.me",
        OPENCLAW_PUBLIC_URL: "https://joshsimpson.me",
        HUB_STATE: {
          idFromName: () => ({} as any),
          get: () => ({
            updateMonitorResult: async (res: any) => {
              if (failHubState) throw new Error("do_unavailable");
              return { row: { target: res.target }, transition: "none" };
            },
            getMonitorSnapshot: async () => [],
            takeDueTunnelNotices: async () => [],
            drainHealthOnlyGithubInbox: async () => 0,
            drainExpiredInboxItems: async () => ({ checked: 0, drained: 0, protected: 0, dryRun: false, cutoffIso: "" }),
            listItems: async () => [],
            listQueuedForDelivery: async () => [],
          }),
        },
      }) as any;

    const runScheduled = async (cron: string, env: any) => {
      const pings: Array<{ url: string; method?: string }> = [];
      const waited: Promise<unknown>[] = [];
      await captureLogs(() =>
        withMockFetch(
          async (u, init) => {
            const url = String(u);
            if (url.startsWith("https://hc-ping.com/")) {
              pings.push({ url, method: init?.method });
              return new Response("OK", { status: 200 });
            }
            return new Response(JSON.stringify({ ok: true, status: "ok", com_ok: true, result: { tools: [{ name: "stub" }] } }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          },
          async () => {
            await worker.scheduled(
              { cron, scheduledTime: Date.parse("2026-12-19T12:10:00Z") } as ScheduledController,
              env,
              { waitUntil: (p: Promise<unknown>) => waited.push(p) } as unknown as ExecutionContext,
            );
            await Promise.all(waited);
          },
        ),
      );
      return pings;
    };

    const dailyPings = await runScheduled("0 1 * * *", makeEnv(false));
    assert.deepEqual(dailyPings, []);

    const okPings = await runScheduled("*/5 * * * *", makeEnv(false));
    assert.deepEqual(okPings, [{ url: VALID_URL, method: "GET" }]);

    assert.deepEqual(await runScheduled("*/5 * * * *", makeEnv(true)), [], "a first failed run sends nothing");
    const failPings = await runScheduled("*/5 * * * *", makeEnv(true));
    assert.deepEqual(failPings, [{ url: `${VALID_URL}/fail`, method: "GET" }]);
  });
});
