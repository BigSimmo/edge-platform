import assert from "node:assert/strict";
import test from "node:test";
import * as hub from "../src/index.ts";
import * as entry from "../src/entry.ts";
import { SWITCHBOARD_AGENTS } from "../src/switchboardStops.ts";
import { AGENT_STOP_KEY_PREFIX, ESTOP_KV_KEY, setGlobalEstop, stopAgent } from "../src/estop.ts";
import type { Env } from "../src/types.ts";

const url = "https://switchboard.internal/status";

function fixture() {
  const values = new Map<string, string>();
  const recent: { stop: string | null; fails: boolean } = { stop: null, fails: false };
  const env = {
    HUB_STATE: {
      idFromName: () => ({}),
      get: () => ({
        noteStop: async (tag: string, until: number | null) => { recent.stop = tag; return until; },
        recentStop: async () => { if (recent.fails) throw Error("synthetic"); return recent.stop; },
      }),
    },
    OAUTH_KV: {
      get: async (k: string) => values.get(k) ?? null,
      put: async (k: string, v: string) => values.set(k, v),
      list: async ({prefix}: {prefix: string}) => ({
        keys: [...values.keys()].filter(k => k.startsWith(prefix)).map(name => ({ name })),
        list_complete: true,
      }),
    },
  } as unknown as Env;
  return { env, values, recent };
}

async function status(env: Env) {
  const before = Date.now();
  const res = await new entry.SwitchboardStops({} as ExecutionContext, env).fetch(new Request(url));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const { at, ...flags } = await res.json() as Record<string, unknown>;
  assert.ok(typeof at === "number" && at >= before && at <= Date.now());
  assert.deepEqual(Object.keys(flags).sort(), ["agents", "global", "hermes", "openclaw"]);
  const { agents, ...pair } = flags as { agents: Record<string, boolean> } & Record<string, unknown>;
  assert.deepEqual(Object.keys(agents).sort(), [...SWITCHBOARD_AGENTS].sort());
  return { pair, agents };
}

test("entry keeps public handlers and classes, adding only private stops, observer and scheduled check", async () => {
  const { SwitchboardStops, SwitchboardObserver, ...exports } = entry;
  assert.equal(typeof SwitchboardObserver, "function");
  assert.deepEqual(exports, { ...hub, default: { ...hub.default, scheduled: entry.default.scheduled } });
  const reader = new SwitchboardStops({} as ExecutionContext, {} as Env);
  for (const req of [new Request(url + "?extra"), new Request("https://other.invalid/status"),
    new Request(url + "/"), new Request(url, { method: "POST" })]) {
    assert.ok((await reader.fetch(req)).status >= 400);
  }
});

test("only the five-minute tick adds a watchdog check and all ticks reach the hub", async t => {
  const original = t.mock.method(hub.default, "scheduled", async () => {});
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (work: Promise<unknown>) => pending.push(work) } as unknown as ExecutionContext;
  for (const cron of ["0 1 * * *", "*/5 * * * *"]) {
    const tick = { cron, scheduledTime: Date.now() } as ScheduledController;
    const env = {} as Env;
    await entry.default.scheduled(tick, env, ctx);
    assert.deepEqual(original.mock.calls.at(-1)?.arguments, [tick, env, ctx]);
    assert.equal(pending.length, cron.startsWith("*/5") ? 1 : 0);
  }
  assert.equal(original.mock.callCount(), 2);
  await Promise.all(pending);
});

test("private stop response is read-only, scoped and free of agent metadata", async () => {
  for (const agent of ["pc", "codex", "switchboard", "switchboard-pc", "OpenClaw", "openclaw-cloud",
    "Hermes", "hermes-local", "hermes-cloud", "openclaw-local", "unrelated"]) {
    const { env, values } = fixture();
    assert.ok((await stopAgent(env, { agent, reason: "internal fixture", setBy: "test" })).ok, agent);
    const original = new Map(values);
    const { pair, agents } = await status(env);
    assert.deepEqual(pair, {
      global: ["pc", "switchboard", "switchboard-pc"].includes(agent),
      openclaw: ["OpenClaw", "openclaw-cloud"].includes(agent),
      hermes: ["Hermes", "hermes-local"].includes(agent),
    }, agent);
    const id = agent.toLowerCase();
    for (const known of SWITCHBOARD_AGENTS) {
      if (pair.global) { assert.equal(agents[known], true, `${agent} -> ${known}`); continue; }
      const family = (id === "openclaw" && known.startsWith("openclaw-")) || (id === "hermes" && known.startsWith("hermes-"));
      assert.equal(agents[known], known === id || family, `${agent} -> ${known}`);
    }
    assert.deepEqual(values, original);
  }
});

test("global stop, corrupt record, broken listing or unavailable storage all stop the pair", async () => {
  const { env, values } = fixture();
  const clear = await status(env);
  assert.deepEqual(clear.pair, { global: false, openclaw: false, hermes: false });
  assert.ok(Object.values(clear.agents).every(v => v === false));
  // Each failure must stop the whole board, not only the pair flag.
  const allStopped = async (e: Env) => {
    const { pair, agents } = await status(e);
    assert.equal(pair.global, true);
    assert.deepEqual(Object.keys(agents).sort(), [...SWITCHBOARD_AGENTS].sort());
    assert.ok(Object.values(agents).every(v => v === true));
  };
  await setGlobalEstop(env, { reason: "internal fixture", setBy: "test", source: "edge-api" });
  await allStopped(env);
  values.set(ESTOP_KV_KEY, "{");
  await allStopped(env);
  const other = fixture();
  other.values.set(AGENT_STOP_KEY_PREFIX + "hermes-local", "{");
  await allStopped(other.env);
  await allStopped({} as Env);
  const broken = { OAUTH_KV: { get: async () => null, list: async () => { throw Error(); } } };
  await allStopped(broken as unknown as Env);
});

test("a stop pressed moments ago, or an uncheckable newest stop, stops every agent before KV catches up", async () => {
  const { env, values, recent } = fixture();
  await setGlobalEstop(env, { reason: "internal fixture", setBy: "test", source: "edge-api" });
  assert.notEqual(recent.stop, null);
  values.delete(ESTOP_KV_KEY); // KV still serves the state from before the stop.
  const held = async () => {
    const { pair, agents } = await status(env);
    assert.equal(pair.global, true);
    assert.ok(Object.values(agents).every(v => v === true));
  };
  await held();
  recent.stop = null;
  assert.equal((await status(env)).pair.global, false);
  recent.fails = true;
  await held();
});

test("a failed watchdog check stays off the external crash reporter", async t => {
  t.mock.method(hub.default, "scheduled", async () => {});
  const reports: string[] = [];
  const env = {
    BACKUPS_R2: { get: async () => { throw new Error("synthetic R2 failure"); } },
    TAIL_MONITOR: { fetch: async (_url: string, init: { body: string }) => { reports.push(init.body); return new Response(); } },
  } as unknown as Env;
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (work: Promise<unknown>) => pending.push(work) } as unknown as ExecutionContext;
  await entry.default.scheduled({ cron: "*/5 * * * *", scheduledTime: Date.now() } as ScheduledController, env, ctx);
  await Promise.all(pending);
  assert.equal(pending.length, 1);
  assert.equal(reports.length, 0);
});

test("each agent gets its own stop and unreadable storage stops every agent", async () => {
  for (const agent of SWITCHBOARD_AGENTS) {
    const { env } = fixture();
    assert.ok((await stopAgent(env, { agent, reason: "internal fixture", setBy: "test" })).ok, agent);
    const { agents } = await status(env);
    // Each agent's own stop, Codex included, stops only that agent.
    for (const other of SWITCHBOARD_AGENTS) {
      assert.equal(agents[other], other === agent, `${agent} -> ${other}`);
    }
  }
  const { pair, agents } = await status({} as Env);
  assert.equal(pair.global, true);
  assert.ok(Object.values(agents).every(v => v === true));
});

test("short and local hub names stop their mapped Switchboard agents", async () => {
  for (const [name, id] of [
    ["grok", "grok-bot"],
    ["claude", "claude-cli"],
    ["grokbot", "grok-bot"],
    ["antigravity-local", "antigravity"],
    ["claude-local", "claude-cli"],
    ["codex-local", "codex"],
    ["Claude-Local", "claude-cli"],
    ["CODEX-LOCAL", "codex"],
  ]) {
    const { env } = fixture();
    assert.ok((await stopAgent(env, { agent: name, reason: "internal fixture", setBy: "test" })).ok, name);
    const { pair, agents } = await status(env);
    assert.deepEqual(pair, { global: false, openclaw: false, hermes: false }, name);
    for (const known of SWITCHBOARD_AGENTS) assert.equal(agents[known], known === id, `${name} -> ${known}`);
  }
});

test("pausing Codex stops only Codex, and the main emergency stop still stops all ten", async () => {
  const { env } = fixture();
  assert.ok((await stopAgent(env, { agent: "codex", reason: "internal fixture", setBy: "test" })).ok);
  const paused = await status(env);
  assert.deepEqual(paused.pair, { global: false, openclaw: false, hermes: false });
  for (const known of SWITCHBOARD_AGENTS) assert.equal(paused.agents[known], known === "codex", known);
  // The main stop, pressed while Codex is paused, stops every agent.
  await setGlobalEstop(env, { reason: "internal fixture", setBy: "test", source: "edge-api" });
  const stopped = await status(env);
  assert.equal(stopped.pair.global, true);
  assert.equal(SWITCHBOARD_AGENTS.length, 10);
  assert.ok(SWITCHBOARD_AGENTS.every(id => stopped.agents[id] === true));
  // So does the main stop on its own.
  const fresh = fixture();
  await setGlobalEstop(fresh.env, { reason: "internal fixture", setBy: "test", source: "edge-api" });
  const alone = await status(fresh.env);
  assert.ok(alone.pair.global === true && SWITCHBOARD_AGENTS.every(id => alone.agents[id] === true));
});

test("paperclip is listed, clears when unstopped, stops alone, and stops on global or unreadable state", async () => {
  assert.ok(SWITCHBOARD_AGENTS.includes("paperclip"));
  assert.equal(SWITCHBOARD_AGENTS.length, 10);

  const { env } = fixture();
  const clear = await status(env);
  assert.equal(clear.pair.global, false);
  assert.equal(clear.agents.paperclip, false);

  assert.ok((await stopAgent(env, { agent: "paperclip", reason: "internal fixture", setBy: "test" })).ok);
  const paused = await status(env);
  assert.equal(paused.pair.global, false);
  for (const known of SWITCHBOARD_AGENTS) assert.equal(paused.agents[known], known === "paperclip", known);

  await setGlobalEstop(env, { reason: "internal fixture", setBy: "test", source: "edge-api" });
  const stopped = await status(env);
  assert.equal(stopped.pair.global, true);
  assert.equal(stopped.agents.paperclip, true);

  const corrupt = fixture();
  corrupt.values.set(AGENT_STOP_KEY_PREFIX + "paperclip", "{");
  const unreadableEntry = await status(corrupt.env);
  assert.equal(unreadableEntry.pair.global, true);
  assert.equal(unreadableEntry.agents.paperclip, true);

  const missingStorage = await status({} as Env);
  assert.equal(missingStorage.pair.global, true);
  assert.equal(missingStorage.agents.paperclip, true);
});
