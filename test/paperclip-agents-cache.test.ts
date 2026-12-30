import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  PAPERCLIP_AGENTS_CACHE_KEY,
  PAPERCLIP_AGENTS_CIRCUIT_FAILURES,
  PAPERCLIP_AGENTS_CIRCUIT_KEY,
  listPaperclipAgents,
} from "../src/alertBridge.ts";
import type { Env } from "../src/types.ts";

function kv(): KVNamespace {
  const store = new Map<string, string>();
  return {
    async get(key: string, type?: string) {
      const v = store.get(key);
      if (v == null) return null;
      return type === "json" ? JSON.parse(v) : v;
    },
    async put(key: string, value: string) { store.set(key, String(value)); },
    async delete(key: string) { store.delete(key); },
  } as unknown as KVNamespace;
}

function env(fetchImpl: (url: string) => Promise<Response>, store = kv()): Env {
  return {
    OAUTH_KV: store,
    PAPERCLIP_PUBLIC_URL: "https://paperclip.example.test",
    PAPERCLIP_COMPANY_ID: "co-1",
    PAPERCLIP_API_KEY: "pc-key",
    PAPERCLIP_SERVICE: { fetch: (url: string) => fetchImpl(url) },
  } as unknown as Env;
}

describe("Paperclip agents last-known-good cache", () => {
  it("returns the cached list after a timeout instead of wiping agent status", async () => {
    const store = kv();
    const now = Date.parse("2026-12-30T01:00:00Z");
    const live = env(async () => Response.json([{ id: "hc", name: "hermes-cloud", status: "idle", lastHeartbeatAt: "2026-12-30T00:50:00Z" }]), store);
    const first = await listPaperclipAgents(live, now);
    assert.equal(first.ok, true);
    if (first.ok) assert.equal(first.agents[0]?.name, "hermes-cloud");

    const down = env(async () => { throw Object.assign(new Error("The operation was aborted"), { name: "AbortError" }); }, store);
    const cached = await listPaperclipAgents(down, now + 1000);
    assert.equal(cached.ok, true);
    if (cached.ok) {
      assert.equal(cached.cached, true);
      assert.equal(cached.agents[0]?.name, "hermes-cloud");
    }
  });

  it("keeps an on-demand heartbeat-disabled flag in the cache", async () => {
    const store = kv();
    const now = Date.parse("2026-12-30T01:00:00Z");
    const live = env(async () => Response.json([{
      id: "cd", name: "claude-duet", status: "idle",
      runtimeConfig: { heartbeat: { enabled: false }, other: "drop-me" },
    }]), store);
    await listPaperclipAgents(live, now);
    const down = env(async () => { throw new Error("timed out"); }, store);
    const cached = await listPaperclipAgents(down, now + 1000);
    assert.equal(cached.ok, true);
    if (cached.ok) {
      assert.deepEqual(cached.agents[0]?.runtimeConfig, { heartbeat: { enabled: false } });
    }
  });

  it("opens the circuit after consecutive failures and serves cache without calling Paperclip", async () => {
    const store = kv();
    const now = Date.parse("2026-12-30T01:00:00Z");
    await store.put(PAPERCLIP_AGENTS_CACHE_KEY, JSON.stringify({
      built_at: now,
      agents: [{ id: "hc", name: "hermes-cloud", status: "running" }],
    }));
    let calls = 0;
    const down = env(async () => { calls++; throw new Error("timed out"); }, store);
    for (let i = 0; i < PAPERCLIP_AGENTS_CIRCUIT_FAILURES; i++) {
      const res = await listPaperclipAgents(down, now + i);
      assert.equal(res.ok, true);
    }
    const before = calls;
    const opened = await listPaperclipAgents(down, now + 10);
    assert.equal(opened.ok, true);
    if (opened.ok) assert.equal(opened.cached, true);
    assert.equal(calls, before, "open circuit must not poll Paperclip again");
    const circuit = await store.get(PAPERCLIP_AGENTS_CIRCUIT_KEY, "json") as { open_until: number };
    assert.ok(circuit.open_until > now);
  });

  it("still reports upstream_timeout when there is no usable cache", async () => {
    const down = env(async () => { throw new Error("timed out"); });
    const res = await listPaperclipAgents(down);
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.error, "upstream_timeout");
  });
});
