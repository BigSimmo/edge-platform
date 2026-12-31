import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { pausedPcTargets, pcJustReturned, pcOffForADay, PC_RETURN_GRACE_MS } from "../src/pcPause.ts";
import type { Env, ProbeResult } from "../src/types.ts";

const MIN = 60_000;
const T0 = Date.parse("2027-01-01T00:00:00Z");
function setup(broken = false) {
  const m = new Map<string, string>();
  let puts = 0;
  const env = { OAUTH_KV: {
    get: async (k: string) => { if (broken) throw new Error("kv"); return m.get(k) ?? null; },
    put: async (k: string, v: string) => { puts++; m.set(k, v); },
  } } as unknown as Env;
  return { env, puts: () => puts };
}
const probes = (codes: Record<string, number>): ProbeResult[] =>
  Object.entries(codes).map(([target, code]) => ({ target, url: "", ok: code === 200, code, latencyMs: 1, error: null }));
const off = { "mail-mcp": 530, "clinical-rag": 530, "zotero-mcp": 530, "paperclip-hub": 200 };

describe("the PC being off is a pause", () => {
  it("holds every PC service while the PC is off, and nothing else", async () => {
    const { env, puts } = setup();
    for (let i = 0; i < 24; i++) {
      assert.deepEqual(await pausedPcTargets(env, probes({ ...off, "paperclip-hub": 530 }), T0 + i * 5 * MIN), ["mail-mcp", "clinical-rag", "zotero-mcp"]);
    }
    assert.equal(puts(), 1);
  });

  it("gives services time to start, then lets one that stays down alert", async () => {
    const { env } = setup();
    await pausedPcTargets(env, probes(off), T0);
    const one = probes({ ...off, "mail-mcp": 200, "clinical-rag": 200 });
    const back = T0 + 10 * MIN;
    assert.deepEqual(await pausedPcTargets(env, one, back), ["zotero-mcp"]);
    assert.equal(await pcJustReturned(env, back), true);
    assert.deepEqual(await pausedPcTargets(env, one, back + PC_RETURN_GRACE_MS), []);
    assert.equal(await pcJustReturned(env, back + PC_RETURN_GRACE_MS), false);
  });

  it("anything on the PC answering, even with its own error, proves it is on, so faults alert", async () => {
    const { env } = setup();
    for (const code of [200, 500]) {
      assert.deepEqual(await pausedPcTargets(env, probes({ ...off, "zotero-mcp": code }), T0), []);
    }
  });

  it("a link that keeps dropping stops being a pause", async () => {
    const { env } = setup();
    let hidden = 0;
    for (let i = 0; i < 288; i++) {
      const down = i % 2 === 0;
      const p = probes({ "mail-mcp": down ? 530 : 200, "clinical-rag": down ? 530 : 200, "zotero-mcp": 530 });
      if ((await pausedPcTargets(env, p, T0 + i * 5 * MIN)).includes("zotero-mcp")) hidden++;
    }
    assert.ok(hidden <= 6, `hidden for ${hidden} checks`);
  });

  it("unreadable state still pauses for an off PC but never hides a single fault", async () => {
    const { env } = setup(true);
    assert.equal((await pausedPcTargets(env, probes(off), T0)).length, 3);
    assert.deepEqual(await pausedPcTargets(env, probes({ ...off, "mail-mcp": 200, "clinical-rag": 200 }), T0), []);
    assert.equal(await pcJustReturned(env, T0), false);
  });

  it("is told only after a whole day off without a break, however long single services had failed before", async () => {
    const { env } = setup();
    const HOUR = 60 * MIN;
    const rows = probes(off);
    const faulty = probes({ ...off, "zotero-mcp": 200 }); // two services down for days while the PC is on
    for (let h = 0; h < 48; h++) await pausedPcTargets(env, faulty, T0 + h * HOUR);
    const start = T0 + 48 * HOUR;
    await pausedPcTargets(env, rows, start);
    assert.equal(await pcOffForADay(env, rows, start), false);
    assert.equal(await pcOffForADay(env, rows, start + 24 * HOUR - 1), false);
    assert.equal(await pcOffForADay(env, rows, start + 24 * HOUR), true);
    assert.equal(await pcOffForADay(env, faulty, start + 24 * HOUR), false);
    await pausedPcTargets(env, faulty, start + 25 * HOUR);
    await pausedPcTargets(env, rows, start + 26 * HOUR);
    assert.equal(await pcOffForADay(env, rows, start + 27 * HOUR), false);
    assert.equal(await pcOffForADay(setup(true).env, rows, start + 99 * HOUR), false);
  });
});
