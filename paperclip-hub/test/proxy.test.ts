import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { timingSafeEqualText } from "../src/compare.ts";
import worker from "../src/index.ts";
import {
  handleProxyRequest,
  HEALTH_CACHE_TTL_MS,
  MAX_FALLBACK_BODY_BYTES,
  resetHealthCache,
  type ProxyBindings,
} from "../src/proxy.ts";

const API_TOKEN = "paperclip-test-token-value";
const HUB_TOKEN = "edge-hub-test-token-value";

const realFetch = globalThis.fetch;

type CapturedCall = { url: string; init: RequestInit | undefined };
let upstreamCalls: CapturedCall[];
let enqueueCalls: Array<{ url: string; headers: Headers; body: string }>;
let bindings: ProxyBindings;

function makeBindings(overrides: Partial<ProxyBindings> = {}): ProxyBindings {
  return {
    PAPERCLIP_API_KEY: API_TOKEN,
    EDGE_HUB_TOKEN: HUB_TOKEN,
    CF_ACCESS_CLIENT_ID: "cf-id-test",
    CF_ACCESS_CLIENT_SECRET: "cf-value-test",
    PAPERCLIP_SIMULATE_SLEEP: "0",
    EDGE_HUB: {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        enqueueCalls.push({
          url: String(input),
          headers: new Headers(init?.headers),
          body: String(init?.body || ""),
        });
        return Response.json({ id: "q-123" }, { status: 200 });
      },
    } as unknown as Fetcher,
    ...overrides,
  };
}

beforeEach(() => {
  upstreamCalls = [];
  enqueueCalls = [];
  bindings = makeBindings();
  resetHealthCache();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  resetHealthCache();
});

function mockUpstream(handler: (url: string, init?: RequestInit, index?: number) => Response | Promise<Response>) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const idx = upstreamCalls.length;
    const url = String(input);
    upstreamCalls.push({ url, init });
    return handler(url, init, idx);
  }) as typeof fetch;
}

test("timingSafeEqualText handles equality, mismatch, length mismatch, empty, and non-strings", async () => {
  assert.equal(await timingSafeEqualText("alpha-beta", "alpha-beta"), true);
  assert.equal(await timingSafeEqualText("üñîçødé", "üñîçødé"), true);
  assert.equal(await timingSafeEqualText("alpha-beta", "alpha-betb"), false);
  assert.equal(await timingSafeEqualText("short", "much-longer-string"), false);
  assert.equal(await timingSafeEqualText("", ""), false);
  assert.equal(await timingSafeEqualText("", "non-empty"), false);
  assert.equal(await timingSafeEqualText(null, "a"), false);
  assert.equal(await timingSafeEqualText("a", undefined), false);
  assert.equal(await timingSafeEqualText(123, 123), false);
  assert.equal(await timingSafeEqualText({}, {}), false);
});

test("GET and HEAD /health return minimal unauthenticated JSON with no upstream call", async () => {
  mockUpstream(() => {
    throw new Error("should not call upstream");
  });

  const getResp = await worker.fetch(new Request("https://paperclip-mcp.joshsimpson.me/health"), bindings);
  assert.equal(getResp.status, 200);
  assert.equal(getResp.headers.get("cache-control"), "no-store");
  assert.match(getResp.headers.get("server-timing") || "", /^proxy;dur=\d+(?:\.\d+)?$/);
  assert.deepEqual(await getResp.json(), { ok: true, service: "paperclip-hub" });

  const headResp = await worker.fetch(
    new Request("https://paperclip-mcp.joshsimpson.me/health", { method: "HEAD" }),
    bindings,
  );
  assert.equal(headResp.status, 200);
  assert.equal(headResp.headers.get("cache-control"), "no-store");
  assert.match(headResp.headers.get("server-timing") || "", /^proxy;dur=\d+(?:\.\d+)?$/);
  assert.equal(await headResp.text(), "");
  assert.equal(upstreamCalls.length, 0);
});

test("rejects // and \\ paths with 400", async () => {
  mockUpstream(() => {
    throw new Error("should not call upstream");
  });

  const r1 = await worker.fetch(new Request("https://paperclip-mcp.joshsimpson.me//evil"), bindings);
  assert.equal(r1.status, 400);
  assert.deepEqual(await r1.json(), { error: "invalid_path" });

  // Node's Request constructor normalizes `\` to `/`, so pass a raw Request-like object matching Workers input.
  const backslashReq = {
    url: "https://paperclip-mcp.joshsimpson.me/api/\\bad",
    method: "GET",
    headers: new Headers(),
  } as unknown as Request;
  const r2 = await worker.fetch(backslashReq, bindings);
  assert.equal(r2.status, 400);
  assert.deepEqual(await r2.json(), { error: "invalid_path" });
  assert.equal(upstreamCalls.length, 0);
});

test("forwards routing, strips unsafe headers, injects CF Access headers, and preserves server-timing", async () => {
  mockUpstream(() =>
    new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: {
        "content-type": "application/json",
        "server-timing": "app;dur=12.5",
      },
    }),
  );

  const req = new Request("https://paperclip-mcp.joshsimpson.me/api/companies/c1/board?limit=5", {
    headers: {
      host: "spoof.example",
      "cf-connecting-ip": "1.2.3.4",
      "cf-access-client-id": "attacker-id",
      "cf-access-client-secret": "attacker-val",
      "x-forwarded-for": "5.6.7.8",
      "x-forwarded-proto": "http",
      forwarded: "for=1.2.3.4",
      "true-client-ip": "9.9.9.9",
      "x-real-ip": "10.0.0.1",
      "x-edge-simulate-sleep": "1",
      "x-paperclip-allow-queue": "1",
      authorization: `Bearer ${API_TOKEN}`,
      "x-custom": "keep-me",
    },
  });

  const resp = await worker.fetch(req, bindings);
  assert.equal(resp.status, 200);
  assert.equal(upstreamCalls.length, 1);
  assert.equal(upstreamCalls[0].url, "https://paperclip.joshsimpson.me/api/companies/c1/board?limit=5");
  assert.equal(upstreamCalls[0].init?.redirect, "manual");

  const sent = new Headers(upstreamCalls[0].init?.headers);
  assert.equal(sent.get("host"), null);
  assert.equal(sent.get("cf-connecting-ip"), null);
  assert.equal(sent.get("x-forwarded-for"), null);
  assert.equal(sent.get("forwarded"), null);
  assert.equal(sent.get("true-client-ip"), null);
  assert.equal(sent.get("x-real-ip"), null);
  assert.equal(sent.get("x-edge-simulate-sleep"), null);
  assert.equal(sent.get("x-paperclip-allow-queue"), null);
  assert.equal(sent.get("x-forwarded-host"), "paperclip-mcp.joshsimpson.me");
  assert.equal(sent.get("x-forwarded-proto"), "https");
  assert.equal(sent.get("cf-access-client-id"), "cf-id-test");
  assert.equal(sent.get("cf-access-client-secret"), "cf-value-test");
  assert.equal(sent.get("authorization"), `Bearer ${API_TOKEN}`);
  assert.equal(sent.get("x-custom"), "keep-me");

  const serverTiming = resp.headers.get("server-timing") || "";
  assert.match(serverTiming, /^app;dur=12\.5, proxy;dur=\d+(?:\.\d+)?, upstream;dur=\d+(?:\.\d+)?$/);
});

test("omits CF Access headers when either binding is missing", async () => {
  mockUpstream(() => new Response("ok", { status: 200 }));
  await worker.fetch(
    new Request("https://paperclip-mcp.joshsimpson.me/api/ping"),
    makeBindings({ CF_ACCESS_CLIENT_SECRET: "" }),
  );
  const sent = new Headers(upstreamCalls[0].init?.headers);
  assert.equal(sent.get("cf-access-client-id"), null);
  assert.equal(sent.get("cf-access-client-secret"), null);
});

test("passes WebSocket upgrades through untouched without timeout or server-timing mutation", async () => {
  const wsResponse = new Response("switching", {
    status: 200,
    headers: { "x-ws-origin": "upstream" },
  });
  mockUpstream(() => wsResponse);

  const resp = await worker.fetch(
    new Request("https://paperclip-mcp.joshsimpson.me/api/events/ws", {
      headers: {
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      },
    }),
    bindings,
  );
  assert.equal(resp, wsResponse);
  assert.equal(resp.headers.get("server-timing"), null);
  assert.equal(upstreamCalls[0].init?.method, "GET");
  assert.equal(upstreamCalls[0].init?.signal, undefined);
  const sent = new Headers(upstreamCalls[0].init?.headers);
  assert.equal(sent.get("upgrade"), "websocket");
  assert.equal(sent.get("connection"), "Upgrade");

  mockUpstream(() => {
    throw new Error("ws down");
  });
  const failResp = await worker.fetch(
    new Request("https://paperclip-mcp.joshsimpson.me/api/events/ws", {
      headers: { upgrade: "websocket", connection: "Upgrade" },
    }),
    bindings,
  );
  assert.equal(failResp.status, 502);
  assert.deepEqual(await failResp.json(), { error: "upstream_unavailable" });
});

test("retries once on GET/HEAD 502 and 503, and does not retry POST or SSE", async () => {
  mockUpstream((_url, _init, idx) =>
    idx === 0 ? new Response("bad gw", { status: 502 }) : Response.json({ recovered: true }, { status: 200 }),
  );
  const get502 = await handleProxyRequest(
    new Request("https://paperclip-mcp.joshsimpson.me/api/status"),
    bindings,
    { sleep: async () => {} },
  );
  assert.equal(get502.status, 200);
  assert.equal(upstreamCalls.length, 2);

  upstreamCalls = [];
  mockUpstream((_url, _init, idx) =>
    idx === 0 ? new Response("", { status: 503 }) : new Response("", { status: 200 }),
  );
  const head503 = await handleProxyRequest(
    new Request("https://paperclip-mcp.joshsimpson.me/api/status", { method: "HEAD" }),
    bindings,
    { sleep: async () => {} },
  );
  assert.equal(head503.status, 200);
  assert.equal(upstreamCalls.length, 2);

  upstreamCalls = [];
  mockUpstream(() => new Response("bad gw", { status: 502 }));
  const post502 = await handleProxyRequest(
    new Request("https://paperclip-mcp.joshsimpson.me/api/other", { method: "POST", body: "x" }),
    bindings,
    { sleep: async () => {} },
  );
  assert.equal(post502.status, 502);
  assert.equal(upstreamCalls.length, 1);

  upstreamCalls = [];
  mockUpstream(() => new Response("bad gw", { status: 502 }));
  const sse502 = await handleProxyRequest(
    new Request("https://paperclip-mcp.joshsimpson.me/mcp/stream"),
    bindings,
    { sleep: async () => {} },
  );
  assert.equal(sse502.status, 502);
  assert.equal(upstreamCalls.length, 1);
});

test("enqueues scrubbed fallback on 502/503/522/524/530 and timeout for authorized JSON POST", async () => {
  for (const status of [502, 503, 522, 524, 530]) {
    enqueueCalls = [];
    upstreamCalls = [];
    mockUpstream(() => new Response("offline", { status }));
    const resp = await handleProxyRequest(
      new Request("https://paperclip-mcp.joshsimpson.me/api/custom/action", {
        method: "POST",
        headers: {
          authorization: `Bearer ${API_TOKEN}`,
          "content-type": "application/json",
          "x-paperclip-allow-queue": "1",
        },
        body: JSON.stringify({ title: `Status ${status}`, description: "Safe note" }),
      }),
      bindings,
      { sleep: async () => {} },
    );
    assert.equal(resp.status, 202, `expected 202 for upstream ${status}`);
    assert.equal(enqueueCalls.length, 1);
    assert.match(resp.headers.get("server-timing") || "", /proxy;dur=.*upstream;dur=/);
  }

  enqueueCalls = [];
  mockUpstream(() => {
    const err = new Error("aborted");
    err.name = "AbortError";
    throw err;
  });
  const timeoutResp = await handleProxyRequest(
    new Request("https://paperclip-mcp.joshsimpson.me/api/custom/action", {
      method: "POST",
      headers: {
        authorization: `Bearer ${API_TOKEN}`,
        "content-type": "application/json",
        "x-paperclip-allow-queue": "1",
      },
      body: JSON.stringify({ title: "Timed out" }),
    }),
    bindings,
    { sleep: async () => {} },
  );
  assert.equal(timeoutResp.status, 202);
  assert.equal(enqueueCalls.length, 1);

  enqueueCalls = [];
  const unauthResp = await handleProxyRequest(
    new Request("https://paperclip-mcp.joshsimpson.me/api/companies/c1/issues", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "No token" }),
    }),
    bindings,
    { sleep: async () => {} },
  );
  assert.equal(unauthResp.status, 504);
  assert.equal(enqueueCalls.length, 0);
});

test("streams payloads over 64 KiB without buffering or fallback enqueue", async () => {
  const chunk = "a".repeat(20 * 1024);
  const totalBytes = chunk.length * 4;
  assert.ok(totalBytes > MAX_FALLBACK_BODY_BYTES);

  let receivedLength = 0;
  mockUpstream(async (_url, init) => {
    const stream = init?.body as ReadableStream<Uint8Array>;
    assert.ok(stream && typeof stream.getReader === "function");
    const reader = stream.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      receivedLength += value?.byteLength || 0;
    }
    return new Response("offline", { status: 503 });
  });

  const bodyStream = new ReadableStream<Uint8Array>({
    start(controller) {
      const enc = new TextEncoder();
      for (let i = 0; i < 4; i += 1) {
        controller.enqueue(enc.encode(chunk));
      }
      controller.close();
    },
  });

  const resp = await handleProxyRequest(
    new Request("https://paperclip-mcp.joshsimpson.me/api/companies/c1/issues", {
      method: "POST",
      headers: {
        authorization: `Bearer ${API_TOKEN}`,
        "content-type": "application/json",
      },
      body: bodyStream,
      duplex: "half",
    } as RequestInit),
    bindings,
  );
  assert.equal(resp.status, 503);
  assert.equal(receivedLength, totalBytes);
  assert.equal(enqueueCalls.length, 0);
});

test("x-edge-simulate-sleep is off by default and active only when PAPERCLIP_SIMULATE_SLEEP is 1", async () => {
  mockUpstream(() => Response.json({ live: true }, { status: 200 }));

  const offResp = await handleProxyRequest(
    new Request("https://paperclip-mcp.joshsimpson.me/api/companies/c1/issues", {
      method: "POST",
      headers: {
        authorization: `Bearer ${API_TOKEN}`,
        "content-type": "application/json",
        "x-edge-simulate-sleep": "1",
      },
      body: JSON.stringify({ title: "Should go upstream" }),
    }),
    bindings,
  );
  assert.equal(offResp.status, 200);
  assert.equal(upstreamCalls.length, 1);
  assert.equal(enqueueCalls.length, 0);
  assert.equal(new Headers(upstreamCalls[0].init?.headers).get("x-edge-simulate-sleep"), null);

  upstreamCalls = [];
  const onResp = await handleProxyRequest(
    new Request("https://paperclip-mcp.joshsimpson.me/api/companies/c1/issues", {
      method: "POST",
      headers: {
        authorization: `Bearer ${API_TOKEN}`,
        "content-type": "application/json",
        "x-edge-simulate-sleep": "1",
      },
      body: JSON.stringify({ title: "Simulate asleep" }),
    }),
    makeBindings({ PAPERCLIP_SIMULATE_SLEEP: "1" }),
  );
  assert.equal(onResp.status, 202);
  assert.equal(upstreamCalls.length, 0);
  assert.equal(enqueueCalls.length, 1);
  assert.match(onResp.headers.get("server-timing") || "", /^proxy;dur=\d+(?:\.\d+)?$/);
});

test("GET /api/health caches 200 JSON <= 16 KiB for 5s and bypasses when authorization header is present", async () => {
  let fakeNow = 1000;
  mockUpstream(() =>
    new Response(JSON.stringify({ status: "ok", call: upstreamCalls.length }), {
      status: 200,
      headers: {
        "content-type": "application/json",
        "set-cookie": "session=do-not-cache",
        "server-timing": "origin;dur=7",
      },
    }),
  );

  const first = await handleProxyRequest(
    new Request("https://paperclip-mcp.joshsimpson.me/api/health"),
    bindings,
    { now: () => fakeNow },
  );
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("x-proxy-cache"), "MISS");
  assert.deepEqual(await first.json(), { status: "ok", call: 1 });
  assert.equal(upstreamCalls.length, 1);
  assert.match(first.headers.get("server-timing") || "", /origin;dur=7, proxy;dur=.*upstream;dur=/);

  fakeNow += HEALTH_CACHE_TTL_MS - 1;
  const hit = await handleProxyRequest(
    new Request("https://paperclip-mcp.joshsimpson.me/api/health"),
    bindings,
    { now: () => fakeNow },
  );
  assert.equal(hit.status, 200);
  assert.equal(hit.headers.get("x-proxy-cache"), "HIT");
  assert.equal(hit.headers.get("set-cookie"), null);
  assert.deepEqual(await hit.json(), { status: "ok", call: 1 });
  assert.equal(upstreamCalls.length, 1);
  assert.match(hit.headers.get("server-timing") || "", /proxy;dur=/);

  const authed = await handleProxyRequest(
    new Request("https://paperclip-mcp.joshsimpson.me/api/health", {
      headers: { authorization: `Bearer ${API_TOKEN}` },
    }),
    bindings,
    { now: () => fakeNow },
  );
  assert.equal(authed.status, 200);
  assert.equal(authed.headers.get("x-proxy-cache"), null);
  assert.deepEqual(await authed.json(), { status: "ok", call: 2 });
  assert.equal(upstreamCalls.length, 2);

  fakeNow += 1;
  const expired = await handleProxyRequest(
    new Request("https://paperclip-mcp.joshsimpson.me/api/health"),
    bindings,
    { now: () => fakeNow },
  );
  assert.equal(expired.status, 200);
  assert.equal(expired.headers.get("x-proxy-cache"), "MISS");
  assert.deepEqual(await expired.json(), { status: "ok", call: 3 });
  assert.equal(upstreamCalls.length, 3);
});

test("GET /api/health does not cache non-200, non-JSON, malformed JSON, or bodies > 16 KiB", async () => {
  const bigJson = JSON.stringify({ pad: "x".repeat(17 * 1024) });
  const cases = [
    () => new Response("error", { status: 500, headers: { "content-type": "application/json" } }),
    () => new Response("plain text", { status: 200, headers: { "content-type": "text/plain" } }),
    () => new Response("{bad", { status: 200, headers: { "content-type": "application/json" } }),
    () => new Response(bigJson, { status: 200, headers: { "content-type": "application/json" } }),
  ];

  for (const makeResp of cases) {
    resetHealthCache();
    upstreamCalls = [];
    mockUpstream(makeResp);
    const r1 = await handleProxyRequest(
      new Request("https://paperclip-mcp.joshsimpson.me/api/health"),
      bindings,
      { now: () => 1000, sleep: async () => {} },
    );
    const r2 = await handleProxyRequest(
      new Request("https://paperclip-mcp.joshsimpson.me/api/health"),
      bindings,
      { now: () => 1001, sleep: async () => {} },
    );
    assert.equal(r1.headers.get("x-proxy-cache"), "MISS");
    assert.equal(r2.headers.get("x-proxy-cache"), "MISS");
    assert.equal(upstreamCalls.length, 2);
  }
});

test("GET /api/health times out with 504 upstream_timeout and cancels stalled 200 JSON body stream", async () => {
  const cases: Array<{ name: string; initialChunk?: Uint8Array }> = [
    { name: "stalls before first byte" },
    { name: "stalls after partial JSON < 16 KiB", initialChunk: new TextEncoder().encode('{"ok":') },
  ];

  for (const tc of cases) {
    resetHealthCache();
    upstreamCalls = [];
    let cancelled = false;
    let cancelReason: unknown;

    mockUpstream(() => {
      const stalledStream = new ReadableStream<Uint8Array>({
        start(controller) {
          if (tc.initialChunk) {
            controller.enqueue(tc.initialChunk);
          }
          // Intentionally never enqueue more bytes or close.
        },
        cancel(reason) {
          cancelled = true;
          cancelReason = reason;
        },
      });
      return new Response(stalledStream, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const resp = await handleProxyRequest(
      new Request("https://paperclip-mcp.joshsimpson.me/api/health"),
      bindings,
      { now: () => 1000, sleep: async () => {}, timeoutMs: 40 },
    );

    assert.equal(resp.status, 504, tc.name);
    assert.deepEqual(await resp.json(), { error: "upstream_timeout" }, tc.name);
    assert.equal(resp.headers.get("cache-control"), "no-store", tc.name);
    assert.match(resp.headers.get("server-timing") || "", /proxy;dur=.*upstream;dur=/, tc.name);
    assert.equal(upstreamCalls.length, 1, tc.name);
    assert.equal(cancelled, true, `${tc.name}: expected upstream stream to be cancelled`);
    assert.equal((cancelReason as { name?: string })?.name, "AbortError", tc.name);

    // Ensure the timed-out response did not populate the health cache.
    mockUpstream(() =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const followUp = await handleProxyRequest(
      new Request("https://paperclip-mcp.joshsimpson.me/api/health"),
      bindings,
      { now: () => 1001, sleep: async () => {}, timeoutMs: 40 },
    );
    assert.equal(followUp.status, 200, tc.name);
    assert.equal(followUp.headers.get("x-proxy-cache"), "MISS", tc.name);
    assert.deepEqual(await followUp.json(), { ok: true }, tc.name);
    assert.equal(upstreamCalls.length, 2, tc.name);
  }
});

test("an issue write is never queued or repeated, because Paperclip may already have saved it", async () => {
  const writes: Array<[string, string]> = [
    ["POST", "/api/companies/c1/issues"],
    ["POST", "/api/companies/c1/ISSUES"],
    ["POST", "/api/issues/i1/comments"],
    ["PATCH", "/api/issues/i1"],
  ];
  for (const [method, path] of writes) {
    for (const failure of ["status", "timeout"]) {
      upstreamCalls = [];
      mockUpstream(() => {
        if (failure === "status") return new Response("offline", { status: 502 });
        throw Object.assign(new Error("aborted"), { name: "AbortError" });
      });
      const resp = await handleProxyRequest(
        new Request(`https://paperclip-mcp.joshsimpson.me${path}`, {
          method,
          headers: {
            authorization: `Bearer ${API_TOKEN}`,
            "content-type": "application/json",
            "x-paperclip-allow-queue": "1",
          },
          body: JSON.stringify({ title: "Once only" }),
        }),
        bindings,
        { sleep: async () => {} },
      );
      assert.equal(resp.status, failure === "status" ? 502 : 504, `${method} ${path} ${failure}`);
      assert.equal(upstreamCalls.length, 1);
    }
  }
  assert.equal(enqueueCalls.length, 0);
});

test("issue writes get 45 seconds and other calls 20", async () => {
  const realSetTimeout = globalThis.setTimeout;
  const waits: number[] = [];
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    waits.push(ms ?? 0);
    return realSetTimeout(fn, ms);
  }) as typeof setTimeout;
  try {
    mockUpstream(() => Response.json({}));
    for (const [method, path] of [["PATCH", "/api/issues/i1"], ["PATCH", "/api/agents/a1"]]) {
      await worker.fetch(new Request(`https://paperclip-mcp.joshsimpson.me${path}`, { method, body: "{}" }), bindings);
    }
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  assert.deepEqual(waits, [45000, 20000]);
});

test("only Paperclip's tool paths pass through; pages open on its own address", async () => {
  mockUpstream(() => {
    throw new Error("should not call upstream");
  });
  const get = (path: string, method = "GET") =>
    worker.fetch(new Request(`https://paperclip-mcp.joshsimpson.me${path}`, { method }), bindings);
  for (const path of ["/admin", "/apiary", "/ws/events", "/index.html"]) {
    assert.equal((await get(path)).status, 404, path);
  }
  assert.equal((await get("/JOSA/issues/1", "POST")).status, 404);
  for (const path of ["/", "/JOSA/issues/JOSA-1?tab=x", "/apps", "/auth/login", "/api/tools/oauth/callback?code=a"]) {
    const resp = await get(path);
    assert.equal(resp.status, 302, path);
    assert.equal(resp.headers.get("location"), `https://paperclip.joshsimpson.me${path}`);
  }
  assert.equal(upstreamCalls.length, 0);
});

test("sends page redirects to Paperclip's own address and leaves the rest alone", async () => {
  const cases = [
    ["/auth/login?next=1", "https://paperclip.joshsimpson.me/auth/login?next=1"],
    ["https://paperclip-mcp.joshsimpson.me/JOSA/x", "https://paperclip.joshsimpson.me/JOSA/x"],
    ["/api/next", "/api/next"],
    ["//evil.example/x", "//evil.example/x"],
    ["https://other.example/auth", "https://other.example/auth"],
  ];
  for (const [from, to] of cases) {
    mockUpstream(() => new Response(null, { status: 302, headers: { location: from } }));
    const resp = await worker.fetch(new Request("https://paperclip-mcp.joshsimpson.me/api/go"), bindings);
    assert.equal(resp.headers.get("location"), to);
  }
});
