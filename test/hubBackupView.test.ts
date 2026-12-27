import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PAPERCLIP_BACKUP_STATE_KEY, readPaperclipBackupView } from "../src/paperclipBackups.ts";
import type { Env } from "../src/types.ts";

const now = Date.parse("2026-12-25T11:00:00Z");
const state = { alerted_problem: null, alerted_key: null, alerted_at: null, last_result_ok: true, last_checked_at: "2026-12-25T01:00:00Z", last_newest_key: "daily/paperclip-cloud-20261225-030000.tar.gz.age" };
const view = (v: unknown, at = now) => readPaperclipBackupView({ OAUTH_KV: { get: async (k: string) => (k === PAPERCLIP_BACKUP_STATE_KEY && v ? JSON.stringify(v) : null) } } as unknown as Env, at);

describe("the nightly Paperclip copy on the hub page", () => {
  it("reads the copy's Perth time from its name", async () => {
    const v = (await view(state))!;
    assert.equal(v.newest_at, "2026-12-24T19:00:00.000Z");
    assert.equal(v.age_hours, 16);
    assert.equal(v.stale, false);
  });
  it("is late after a failed check, an old check or an old copy", async () => {
    assert.equal((await view({ ...state, last_result_ok: false }))!.stale, true);
    assert.equal((await view({ ...state, last_checked_at: "2026-12-23T01:00:00Z" }))!.stale, true);
    assert.equal((await view({ ...state, last_checked_at: "garbage" }))!.stale, true);
    assert.equal((await view({ ...state, last_newest_key: "daily/paperclip-cloud-20261222-030000.tar.gz.age" }))!.stale, true);
  });
  it("says nothing rather than guess", async () => {
    assert.equal(await view(null), null);
    assert.equal(await view({ ...state, last_newest_key: "daily/odd-name" }), null);
    assert.equal(await view({ ...state, last_newest_key: "daily/paperclip-cloud-20270101-030000.tar.gz.age" }), null);
  });
});

describe("what can't be read never looks fine", () => {
  it("an agent that is silent or unknown has no quiet label", async () => {
    const { saveAgentAnswers, readAgentAnswers, agentWorkView } = await import("../src/agentAnswers.ts");
    const kv = new Map<string, string>();
    const env = { OAUTH_KV: { get: async (k: string) => kv.get(k) ?? null, put: async (k: string, v: string) => void kv.set(k, v) } } as any;
    const a = (name: string, over: object) => ({ name, parked: false, error: false, silent: false, asleep: false, status: "idle", workWaitingSince: null, confirmedHealthy: false, heartbeatAgeHours: null, silentAfterHours: 6, lastHeartbeatAt: null, ...over });
    await saveAgentAnswers(env, { agents: { ok: true, items: [a("One", { silent: true }), a("Two", { status: "unknown" }), a("Three", {})] } } as any);
    assert.deepEqual(agentWorkView(await readAgentAnswers(env)).items.map((i) => i.state), [null, null, "quiet"]);
  });
});
