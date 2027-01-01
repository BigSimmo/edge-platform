import assert from "node:assert/strict";
import test from "node:test";
import { SwitchboardObserver } from "../src/switchboardObserver.ts";
import { readSwitchboardAgents, SWITCHBOARD_AGENTS_KEY } from "../src/switchboardAgents.ts";
import { SWITCHBOARD_AGENTS } from "../src/switchboardStops.ts";
import type { Env } from "../src/types.ts";

const MIN = 60_000;
const ids = [...SWITCHBOARD_AGENTS].sort();
const agent = (id: string, more = {}) => ({ id, canAsk: false, askedAtMs: null, answeredAtMs: null, triedAtMs: null, lastResult: null, reason: null, ...more });
const report = (asOfMs: number, more: Record<string, object> = {}, lineUp: unknown = true) => ({ version: 1, asOfMs, lineUp, agents: ids.map((id) => agent(id, more[id])) });

function fixture() {
  const objects = new Map<string, { body: string; etag: string }>();
  let puts = 0;
  const env = { BACKUPS_R2: {
    async get(key: string) { const o = objects.get(key); return o ? { etag: o.etag, text: async () => o.body } : null; },
    async put(key: string, body: string, options: { onlyIf: { etagMatches?: string } }) {
      const now = objects.get(key);
      if (now ? options.onlyIf.etagMatches !== now.etag : options.onlyIf.etagMatches !== undefined) return null;
      objects.set(key, { body, etag: String(++puts) });
      return {};
    },
  } } as unknown as Env;
  const send = async (body: string) => (await new SwitchboardObserver({} as ExecutionContext, env).fetch(new Request("https://switchboard.internal/agents", { method: "POST", body }))).status;
  return { env, objects, send, puts: () => puts };
}

test("a report is stored, then read back with its times", async () => {
  const f = fixture(), now = Date.now();
  assert.equal(await f.send(JSON.stringify(report(now, { codex: { answeredAtMs: now - MIN, triedAtMs: now - MIN, lastResult: "answered" } }))), 204);
  const view = await readSwitchboardAgents(f.env, now);
  assert.equal(view?.stale, false);
  assert.equal(view?.line_up, true);
  assert.equal(view?.agents.length, ids.length);
  assert.equal(view?.agents.find((a) => a.id === "codex")?.answered_at, new Date(now - MIN).toISOString());
  assert.equal((await readSwitchboardAgents(f.env, now + 26 * MIN))?.stale, true);
});

test("an unchanged report is not stored again for 15 minutes, and an older one never replaces a newer", async () => {
  const f = fixture(), now = Date.now();
  assert.equal(await f.send(JSON.stringify(report(now - 4 * MIN))), 204);
  assert.equal(await f.send(JSON.stringify(report(now - 3 * MIN))), 204);
  assert.equal(f.puts(), 1);
  assert.equal(await f.send(JSON.stringify(report(now - 2 * MIN, {}, false))), 204);
  assert.equal(f.puts(), 2);
  assert.equal(await f.send(JSON.stringify(report(now - 3 * MIN))), 204);
  assert.equal(f.puts(), 2);
});

test("anything but the exact report is refused and stores nothing", async () => {
  const f = fixture(), now = Date.now(), good = report(now);
  const bad: unknown[] = [
    { ...good, version: 2 }, { ...good, extra: "text" }, { ...good, lineUp: "yes" }, { ...good, agents: good.agents.slice(1) },
    { ...good, agents: [...good.agents].reverse() }, report(now - 6 * MIN), report(now + 6 * MIN),
    report(now, { codex: { answeredAtMs: "now" } }), report(now, { codex: { lastResult: "unresolved", reason: "free text" } }),
    report(now, { codex: { lastResult: "answered", reason: "limited" } }), report(now, { codex: { note: "x" } }),
  ];
  for (const body of bad) assert.equal(await f.send(JSON.stringify(body)), 400, JSON.stringify(body).slice(0, 200));
  assert.equal(await f.send("{"), 400);
  assert.equal(await f.send("x".repeat(9000)), 400);
  assert.equal(f.puts(), 0);
});

test("the server's line keeps the cloud agents reachable when the PC's line is down", async () => {
  const f = fixture(), now = Date.now(), body = report(now, {}, false);
  const withCloud = (cloudLineUp: unknown) => JSON.stringify({ version: 1, asOfMs: now, lineUp: false, cloudLineUp, agents: body.agents });
  assert.equal(await f.send(withCloud("yes")), 400);
  assert.equal(await f.send(withCloud(null)), 400);
  assert.equal(await f.send(withCloud(true)), 204);
  const view = await readSwitchboardAgents(f.env, now);
  assert.equal(view?.cloud_line_up, true);
  assert.deepEqual(view?.agents.filter((a) => a.reachable).map((a) => a.id), ["antigravity", "claude-cli", "codex", "grok-bot", "hermes-cloud", "hermes-local", "openclaw-cloud", "openclaw-local", "paperclip"]);
  // Without the field, only the PC's line counts.
  const old = fixture();
  assert.equal(await old.send(JSON.stringify(body)), 204);
  const before = await readSwitchboardAgents(old.env, now);
  assert.equal(before?.cloud_line_up, null);
  assert.equal(before?.agents.some((a) => a.reachable), false);
});

test("a damaged stored report reads as unreadable, and the next good one replaces it", async () => {
  const f = fixture(), now = Date.now();
  assert.equal(await readSwitchboardAgents(f.env, now), null);
  f.objects.set(SWITCHBOARD_AGENTS_KEY, { body: "{", etag: "a" });
  await assert.rejects(readSwitchboardAgents(f.env, now));
  assert.equal(await f.send(JSON.stringify(report(now))), 204);
  assert.ok(await readSwitchboardAgents(f.env, now));
});

test("the list is accepted with and without the Paperclip task board, and only the server's line reaches it", async () => {
  const now = Date.now(), all = report(now), without = { ...all, agents: all.agents.filter((a) => a.id !== "paperclip") };
  const old = fixture();
  assert.equal(await old.send(JSON.stringify(without)), 204);
  assert.equal((await readSwitchboardAgents(old.env, now))?.agents.length, 9);
  // The longer report then replaces the shorter one, and the other way round.
  assert.equal(await old.send(JSON.stringify({ ...all, asOfMs: now + MIN })), 204);
  assert.equal((await readSwitchboardAgents(old.env, now + MIN))?.agents.find((a) => a.id === "paperclip")?.reachable, false);
  assert.equal(await old.send(JSON.stringify({ ...without, asOfMs: now + 2 * MIN })), 204);
  assert.equal((await readSwitchboardAgents(old.env, now + 2 * MIN))?.agents.length, 9);
  // Nine rows that leave out anyone else are still refused.
  assert.equal(await old.send(JSON.stringify({ ...all, agents: all.agents.filter((a) => a.id !== "codex") })), 400);
});
