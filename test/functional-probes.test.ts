import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { observedMonitorStatus, paidCheckDue } from "../src/monitorStatus.ts";
import {
  heldPaidChecks,
  PAPERCLIP_READ_TIMEOUT_MS,
  probePaperclipRead,
  probePrivateLibrarySearch,
  probePublicRagSearch,
  runFunctionalProbes,
} from "../src/functionalProbes.ts";
import type { Env } from "../src/types.ts";

const paperclipEnv = (over: Partial<Env> = {}): Env =>
  ({
    PAPERCLIP_PUBLIC_URL: "https://paperclip.example.test",
    PAPERCLIP_COMPANY_ID: "co-1",
    PAPERCLIP_API_KEY: "pc-key",
    ...over,
  }) as Env;

describe("paid library checks", () => {
  const MIN = 60_000, HOUR = 60 * MIN, now = Date.parse("2027-01-01T00:00:00Z"), target = "clinical-rag-public-search";
  const row = (ageMs: number, failures = 0, name = target) => ({
    target: name, url: "binding:X", last_ok: failures ? 0 : 1, last_code: 200, last_latency_ms: 5, consecutive_failures: failures,
    alerted_down: 0, last_checked_at: new Date(now - ageMs).toISOString(), last_error: failures ? "failed" : null,
  });

  it("run every four hours, once more after a first failure, then hourly until they recover", () => {
    const due = (ageMs: number, failures = 0) => paidCheckDue(row(ageMs, failures), now);
    assert.equal(paidCheckDue(undefined, now), true);
    assert.deepEqual([5 * MIN, 3 * HOUR + 55 * MIN, 4 * HOUR - 20_000, 4 * HOUR].map((a) => due(a)), [false, false, true, true]);
    assert.equal(due(5 * MIN, 1), true);
    assert.deepEqual([5 * MIN, 55 * MIN, HOUR].map((a) => due(a, 2)), [false, false, true]);
    assert.equal(due(-MIN), true, "a time in the future can't be trusted");
  });

  it("keep their last result, with its real time, without reading as stale", () => {
    assert.equal(observedMonitorStatus(row(4 * HOUR + 10 * MIN), now), "up");
    assert.equal(observedMonitorStatus(row(4 * HOUR + 20 * MIN), now), "stale");
    assert.equal(observedMonitorStatus(row(HOUR, 2), now), "down");
    assert.equal(observedMonitorStatus(row(20 * MIN, 0, "paperclip-hub"), now), "stale");
  });

  it("aren't asked again while held, and only they are held", async () => {
    let asked = 0;
    const env = { PUBLIC_RAG_SEARCH: { search: async () => { asked++; return { chunks: [] }; } }, GATEWAY_READS: { searchLibrary: async () => ({ state: "ok", items: [] }) } } as unknown as Env;
    const held = heldPaidChecks([row(5 * MIN, 2), row(5 * MIN, 1, "clinical-rag-private-search"), row(5 * MIN, 0, "paperclip-hub")], now);
    assert.deepEqual(held.map((r) => [r.target, r.ok]), [[target, false]]);
    assert.deepEqual((await runFunctionalProbes(env, held)).map((r) => r.target), ["clinical-rag-private-search"]);
    assert.equal(asked, 0);
  });
});

describe("functional synthetic probes", () => {
  it("fails public RAG when the binding reports library_off or searched:false", async () => {
    const off = await probePublicRagSearch({
      PUBLIC_RAG_SEARCH: { search: async () => ({ ok: false, status: "library_off", searched: false }) },
    } as unknown as Env);
    assert.equal(off.ok, false);
    assert.match(off.error ?? "", /library_off/);

    const searched = await probePublicRagSearch({
      PUBLIC_RAG_SEARCH: { search: async () => ({ chunks: [] }) },
    } as unknown as Env);
    assert.equal(searched.ok, true);
  });

  it("fails private library search unless the gateway says state ok", async () => {
    const missed = await probePrivateLibrarySearch({
      GATEWAY_READS: { searchLibrary: async () => ({ state: "error", items: [] }) },
    } as unknown as Env);
    assert.equal(missed.ok, false);

    const ok = await probePrivateLibrarySearch({
      GATEWAY_READS: { searchLibrary: async () => ({ state: "ok", items: [] }) },
    } as unknown as Env);
    assert.equal(ok.ok, true);
  });

  it("requires a Paperclip agents list under the 3s budget", async () => {
    const orig = globalThis.fetch;
    try {
      globalThis.fetch = async () => Response.json([{ id: "a1", name: "hermes-cloud" }]);
      const ok = await probePaperclipRead(paperclipEnv());
      assert.equal(ok.ok, true);
      assert.ok(ok.latencyMs <= PAPERCLIP_READ_TIMEOUT_MS + 50);

      globalThis.fetch = async () => Response.json({ status: "ok" });
      const notList = await probePaperclipRead(paperclipEnv());
      assert.equal(notList.ok, false);

      globalThis.fetch = async () => {
        await new Promise((r) => setTimeout(r, PAPERCLIP_READ_TIMEOUT_MS + 200));
        return Response.json([{ id: "a1" }]);
      };
      const slow = await probePaperclipRead(paperclipEnv());
      assert.equal(slow.ok, false);
      assert.match(slow.error ?? "", /timed out|slower than/);
    } finally {
      globalThis.fetch = orig;
    }
  });

  it("runs the three functional probes together", async () => {
    const orig = globalThis.fetch;
    try {
      globalThis.fetch = async () => Response.json([{ id: "a1" }]);
      const results = await runFunctionalProbes({
        ...paperclipEnv(),
        PUBLIC_RAG_SEARCH: { search: async () => ({ chunks: [{}] }) },
        GATEWAY_READS: { searchLibrary: async () => ({ state: "ok", items: [] }) },
      } as unknown as Env);
      assert.deepEqual(results.map((r) => r.target).sort(), [
        "clinical-rag-private-search",
        "clinical-rag-public-search",
        "paperclip-hub-read",
      ]);
      assert.ok(results.every((r) => r.ok));
    } finally {
      globalThis.fetch = orig;
    }
  });

  it("names the sign-in that dropped, and calls none broken when the check can't run", async () => {
    let recent: string | null = null;
    const ask = (connections: () => unknown) => runFunctionalProbes({ OAUTH_KV: { get: async () => null }, HUB_STATE: { idFromName: () => "primary", get: () => ({ recentStop: async () => recent }) }, GATEWAY_READS: { searchLibrary: async () => ({ state: "ok", items: [] }), connections } } as unknown as Env)
      .then((rows) => Object.fromEntries(rows.filter((r) => r.target.startsWith("my-")).map((r) => [r.target, r.error])));
    const ok = { state: "ok" };
    assert.deepEqual(await ask(async () => ({
      mail: { personal: ok, stoicable: { state: "sign_in_needed" }, examined_learning: ok },
      calendars: { personal: ok, stoicable: ok, examined_learning: { state: "unavailable" } }, todos: { state: "unavailable" },
    })), {
      "my-sign-ins": null, "my-mail-outlook": null, "my-mail-stoicable": "Needs signing in again", "my-mail-examined-learning": null,
      "my-calendar-outlook": null, "my-calendar-stoicable": null, "my-calendar-examined-learning": "Did not answer", "my-todoist": "Did not answer",
    });
    assert.deepEqual(await ask(async () => { throw new Error("private detail"); }), { "my-sign-ins": "The gateway didn't answer" });
    for (const empty of [null, {}, { state: "unavailable" }, { mail: {}, calendars: {}, todos: { state: "unavailable" } },
      { mail: { personal: ok, stoicable: ok, examined_learning: ok }, calendars: { personal: ok, stoicable: ok, examined_learning: ok }, todos: { state: "" } }]) {
      assert.deepEqual(await ask(async () => empty), { "my-sign-ins": "The gateway's answer could not be read" });
    }
    recent = "just-pressed";
    assert.deepEqual(await ask(async () => assert.fail("asked during an emergency stop")), {});
  });
});
