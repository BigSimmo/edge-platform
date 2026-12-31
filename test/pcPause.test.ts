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
    assert.ok(puts() <= 12);
  });

  it("gives services time to start, then lets one that stays down alert", async () => {
    const { env } = setup();
    await pausedPcTargets(env, probes(off), T0);
    const one = probes({ ...off, "mail-mcp": 200, "clinical-rag": 200 });
    assert.deepEqual(await pausedPcTargets(env, one, T0 + 10 * MIN), ["zotero-mcp"]);
    assert.equal(await pcJustReturned(env, T0 + 10 * MIN), true);
    assert.deepEqual(await pausedPcTargets(env, one, T0 + PC_RETURN_GRACE_MS), []);
    assert.equal(await pcJustReturned(env, T0 + PC_RETURN_GRACE_MS), false);
  });

  it("one service down on a working PC, or a service answering with its own error, still alerts", async () => {
    const { env } = setup();
    assert.deepEqual(await pausedPcTargets(env, probes({ ...off, "mail-mcp": 200, "clinical-rag": 200 }), T0), []);
    assert.deepEqual(await pausedPcTargets(env, probes({ ...off, "clinical-rag": 500 }), T0), ["mail-mcp", "zotero-mcp"]);
  });

  it("unreadable state still pauses for an off PC but never hides a single fault", async () => {
    const { env } = setup(true);
    assert.equal((await pausedPcTargets(env, probes(off), T0)).length, 3);
    assert.deepEqual(await pausedPcTargets(env, probes({ ...off, "mail-mcp": 200, "clinical-rag": 200 }), T0), []);
    assert.equal(await pcJustReturned(env, T0), false);
  });

  it("is told once only after a whole day", () => {
    const rows = (n: number) => ["mail-mcp", "clinical-rag"].map((target) => ({ target, consecutive_failures: n }));
    assert.equal(pcOffForADay(rows(287), ["mail-mcp", "clinical-rag"]), false);
    assert.equal(pcOffForADay(rows(288), ["mail-mcp", "clinical-rag"]), true);
    assert.equal(pcOffForADay(rows(999), []), false);
  });
});
