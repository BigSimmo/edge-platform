import assert from "node:assert/strict";
import test from "node:test";
import worker, { type AgentTask, type Env } from "../recovered-workers/josh-tail-monitor/src-from-sourcemap/src/index.ts";

const PRIVATE = "synthetic private detail";
let made = 0;
const name = () => `test-worker-${++made}`; // the Worker remembers what it has reported, so each test uses its own program

const CLEAR = { stopped: false, corrupt: false };
function rig({ queue = "ok", telegramOk = true, stop = CLEAR }: { queue?: "ok" | "fails" | "none"; telegramOk?: boolean; stop?: unknown } = {}) {
  const tasks: AgentTask[] = [], telegram: Array<{ text: string; disable_notification: boolean }> = [];
  const kv = new Map<string, string>();
  const env = {
    THROTTLE_KV: { get: async (k: string) => kv.get(k) ?? null, put: async (k: string, v: string) => void kv.set(k, v) },
    TELEGRAM_BOT_TOKEN: "synthetic", TELEGRAM_CHAT_ID: "1", STOP_URL: "https://stop.example/state",
    ...(queue === "none" ? {} : { INTAKE_QUEUE: { send: async (t: AgentTask) => { if (queue === "fails") throw new Error("down"); tasks.push(t); } } }),
  } as unknown as Env;
  const tail = async (scriptName: string, over: Record<string, unknown> = {}) => {
    const real = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      if (url === "https://stop.example/state") {
        if (stop === "down") throw new Error("down");
        return Response.json(stop);
      }
      telegram.push(JSON.parse(String(init.body)));
      return new Response("{}", { status: telegramOk ? 200 : 500 });
    }) as typeof fetch;
    try {
      let work: Promise<unknown> = Promise.resolve();
      const item = { scriptName, outcome: "exception", exceptions: [{ name: "Error", message: PRIVATE }],
        event: { request: { method: "GET", url: "https://example.com/s/private-link?x=1" } }, ...over };
      await worker.tail([item] as never, env, { waitUntil: (p: Promise<unknown>) => { work = p; } } as never);
      await work;
    } finally { globalThis.fetch = real; }
  };
  return { tasks, telegram, tail, kv, env };
}

test("an error goes to the agents, not Josh, without private text or links", async () => {
  const r = rig();
  await r.tail("josh-mcp-gateway");
  assert.equal(r.telegram.length, 0);
  assert.equal(r.tasks.length, 1);
  assert.equal(r.tasks[0].target, "paperclip");
  assert.match(r.tasks[0].title, /the tool gateway/);
  assert.match(r.tasks[0].body, /GET https:\/\/example\.com\/s\/\.\.\./);
  assert.ok(!/private/.test(JSON.stringify(r.tasks)));
});

test("a program stuck in a loop makes one task, even with different errors", async () => {
  const r = rig(), script = name();
  for (let i = 0; i < 20; i++) await r.tail(script, { exceptions: [{ name: "Error", message: `failure ${i}` }] });
  assert.equal(r.tasks.length, 1);
  await r.tail(name());
  assert.equal(r.tasks.length, 2, "another program is still heard");
});

const error = (message: string) => ({ exceptions: [{ name: "Error", message }] });

test("a second, different error gets its own quiet task, and repeats of either add nothing", async () => {
  const r = rig(), script = name();
  for (const m of ["database is locked 12", "cannot read mail", "database is locked 99", "cannot read mail"]) await r.tail(script, error(m));
  assert.equal(r.tasks.length, 2);
  assert.notEqual(r.tasks[0].id, r.tasks[1].id, "the hub drops an id it already has");
  assert.equal(r.telegram.length, 0);
  assert.ok(!/locked|mail/.test(JSON.stringify(r.tasks)));
});

test("a loop whose words keep changing stops at three tasks in six hours", async () => {
  const r = rig(), script = name();
  for (const w of ["red", "blue", "green", "pink", "grey", "gold"]) await r.tail(script, error(w));
  assert.equal(r.tasks.length, 3);
});

test("the limit of three still holds when the record can't be rewritten, one by one or all at once", async () => {
  for (const together of [false, true]) {
    const r = rig(), script = name();
    const put = r.env.THROTTLE_KV.put.bind(r.env.THROTTLE_KV);
    let wrote = false;
    r.env.THROTTLE_KV.put = (async (k: string, ...rest: [never, never]) => {
      if (k.endsWith(":faults") && wrote) throw new Error("429");
      if (k.endsWith(":faults")) wrote = true;
      return put(k, ...rest);
    }) as never;
    await r.tail(script, error("red"));
    const more = ["blue", "green", "pink", "grey", "gold"];
    if (together) await Promise.all(more.map((w) => r.tail(script, error(w))));
    else for (const w of more) await r.tail(script, error(w));
    assert.equal(r.tasks.length, 3);
  }
});

test("another copy of this Worker knows which errors were passed on", async (t) => {
  onlyStopPage(t);
  const r = rig(), script = name();
  await r.tail(script, error("red"));
  await r.tail(script, error("blue"));
  const fresh = (await import(`../recovered-workers/josh-tail-monitor/src-from-sourcemap/src/index.ts?copy=3`)).default as typeof worker;
  let work: Promise<unknown> = Promise.resolve();
  await fresh.tail(["red", "blue"].map((m) => ({ scriptName: script, outcome: "exception", event: null, ...error(m) })) as never, r.env, { waitUntil: (p: Promise<unknown>) => { work = p; } } as never);
  await work;
  assert.equal(r.tasks.length, 2);
});

test("a second error never messages Josh, even while the queue or the stop is in the way", async () => {
  const script = name();
  for (const r of [rig({ queue: "none" }), rig({ queue: "fails" }), rig({ stop: "down" })]) {
    const s = `${script}-${++made}`;
    await r.tail(s, error("red"));
    await r.tail(s, error("blue"));
    assert.deepEqual([r.tasks.length, r.telegram.length], [0, 1]);
  }
});

test("Josh hears in plain English when the queue is missing or refuses", async () => {
  for (const queue of ["none", "fails"] as const) {
    const r = rig({ queue });
    await r.tail(name(), { outcome: "exceededCpu" });
    assert.equal(r.telegram.length, 1, queue);
    assert.match(r.telegram[0].text, /^AMBER: Something went wrong in .*\nWhat it means: It ran out of processing time\..*\nYou need to: nothing yet\./);
    assert.ok(!/private|cpu=|exception/i.test(r.telegram[0].text));
  }
});

test("an error in the hub or the Paperclip address never relies on the route that failed", async () => {
  const r = rig();
  await r.tail("josh-edge-hub");
  await r.tail("paperclip-hub");
  assert.equal(r.tasks.length, 0);
  assert.match(r.telegram[0].text, /in the hub\./);
  assert.match(r.telegram[1].text, /in the Paperclip web address\./);
});

test("a healthy run and this Worker's own errors are ignored", async () => {
  const r = rig();
  await r.tail(name(), { outcome: "ok", exceptions: [] });
  await r.tail("josh-tail-monitor");
  assert.deepEqual([r.tasks.length, r.telegram.length], [0, 0]);
});

test("if nobody could be told, the next error tries again", async () => {
  const r = rig({ queue: "fails", telegramOk: false }), script = name();
  await r.tail(script);
  await r.tail(script);
  assert.equal(r.telegram.length, 2);
  assert.equal(r.kv.size, 0, "other copies of this Worker are free to try too");
});

/** For tests that call the Worker directly: only the stop page can be reached, and it is clear. */
const onlyStopPage = (t: { mock: { method: typeof import("node:test").mock.method } }) => t.mock.method(globalThis, "fetch", async () => Response.json(CLEAR));

test("free text sent to /ingest never reaches a task", async (t) => {
  onlyStopPage(t);
  const r = rig();
  for (const script of ["josh-telegram-bots", "what is the dose for Jane"]) {
    const res = await worker.fetch(new Request("https://tail-monitor.internal/ingest", { method: "POST", headers: { "x-tail-monitor-source": "x" },
      body: JSON.stringify({ script, outcome: "exception", error: "dose for Jane", path: "/s/abc dose for Jane", status: 500 }) }), r.env);
    assert.equal(res.status, 202);
  }
  await worker.fetch(new Request("https://tail-monitor.internal/ingest", { method: "POST", headers: { "x-tail-monitor-source": "x" },
    body: JSON.stringify({ script: "josh-other-program", outcome: "exception", status: 412345678 }) }), r.env);
  assert.equal(r.tasks.length, 3);
  assert.ok(!/412345678|Jane|dose|abc/.test(JSON.stringify(r.tasks)));
});

test("a second copy of this Worker keeps to the first one's six hours", async (t) => {
  onlyStopPage(t);
  const r = rig(), script = name(), real = Date.now, start = real();
  const fresh = (await import(`../recovered-workers/josh-tail-monitor/src-from-sourcemap/src/index.ts?copy=2`)).default as typeof worker;
  const viaCopy = async () => {
    let work: Promise<unknown> = Promise.resolve();
    await fresh.tail([{ scriptName: script, outcome: "exception", exceptions: [{ name: "Error", message: PRIVATE }], event: null }] as never, r.env, { waitUntil: (p: Promise<unknown>) => { work = p; } } as never);
    await work;
  };
  try {
    await r.tail(script);
    Date.now = () => start + 5.9 * 3600e3;
    await viaCopy();
    assert.equal(r.tasks.length, 1);
    r.kv.clear(); // KV drops the record when its six hours end
    Date.now = () => start + 6.1 * 3600e3;
    await viaCopy();
    assert.equal(r.tasks.length, 2);
  } finally { Date.now = real; }
});

test("a stored time from a wrong clock can't silence a program for more than six hours", async (t) => {
  onlyStopPage(t);
  const r = rig(), script = name(), real = Date.now, start = real();
  try {
    r.env.THROTTLE_KV.get = (async () => String(start + 1e12)) as never;
    await r.tail(script);
    r.env.THROTTLE_KV.get = (async () => null) as never; // KV drops the bad record
    Date.now = () => start + 6.1 * 3600e3;
    await r.tail(script);
    assert.equal(r.tasks.length, 1);
  } finally { Date.now = real; }
});

test("a 5xx answer sent on purpose is not a crash, but a crash that answers 5xx is", async () => {
  const r = rig(), script = name();
  const event = (status: number) => ({ event: { request: { method: "GET", url: "https://example.com/health" }, response: { status } } });
  for (const status of [500, 502, 503, 504, 524]) await r.tail(script, { outcome: "ok", exceptions: [], ...event(status) });
  await r.tail(script, { outcome: "canceled", exceptions: [], ...event(503) });
  assert.deepEqual([r.tasks.length, r.telegram.length], [0, 0]);
  await r.tail(script, event(500));
  assert.equal(r.tasks.length, 1);
});

test("while the stop is on or can't be read, Josh hears instead of a queue that would drop the task", async () => {
  for (const stop of [{ stopped: true, corrupt: false }, { stopped: false, corrupt: true }, {}, "down"]) {
    const r = rig({ stop });
    await r.tail(name());
    assert.deepEqual([r.tasks.length, r.telegram.length], [0, 1], JSON.stringify(stop));
  }
});
