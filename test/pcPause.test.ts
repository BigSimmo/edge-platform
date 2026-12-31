import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { pausedPcTargets, pcJustReturned, pcOffSince, PC_RETURN_GRACE_MS } from "../src/pcPause.ts";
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
  return { env, m, puts: () => puts };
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

  it("nothing is paused when the start of the outage can't be kept, as nobody would be told after a day", async () => {
    const { env } = setup(true);
    assert.deepEqual(await pausedPcTargets(env, probes(off), T0), []);
    assert.deepEqual(await pausedPcTargets({} as Env, probes(off), T0), []);
    assert.equal(await pcOffSince(env), null);
    assert.deepEqual(await pausedPcTargets(env, probes({ ...off, "mail-mcp": 200, "clinical-rag": 200 }), T0), []);
    assert.equal(await pcJustReturned(env, T0), false);
  });

  it("fills in a missing start time and replaces a damaged record", async () => {
    for (const bad of ['{"off":true,"returns":[]}', "{broken", '{"off":true,"since":1e300,"returns":[1e300]}', `{"off":true,"since":${T0 + 60 * MIN},"returns":[]}`]) {
      const { env, m } = setup();
      m.set("pc-pause:v2", bad);
      assert.equal((await pausedPcTargets(env, probes(off), T0)).length, 3);
      assert.equal(await pcOffSince(env, T0), T0);
      await pausedPcTargets(env, probes(off), T0 + 5 * MIN);
      assert.equal(await pcOffSince(env, T0 + 5 * MIN), T0);
    }
  });

  it("the start is when everything went quiet, not when single services began failing, and a return clears it", async () => {
    const { env } = setup();
    const faulty = probes({ ...off, "zotero-mcp": 200 });
    await pausedPcTargets(env, faulty, T0);
    assert.equal(await pcOffSince(env), null);
    await pausedPcTargets(env, probes(off), T0 + 60 * MIN);
    assert.equal(await pcOffSince(env, T0 + 60 * MIN), T0 + 60 * MIN);
    await pausedPcTargets(env, faulty, T0 + 120 * MIN);
    assert.equal(await pcOffSince(env), null);
    await pausedPcTargets(env, probes(off), T0 + 180 * MIN);
    assert.equal(await pcOffSince(env, T0 + 180 * MIN), T0 + 180 * MIN);
  });
});
