import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../src/index.ts";
import { buildCommandDigest, sendCommandDigest } from "../src/commandDigest.ts";
import { compactIssue, PAPERCLIP_CACHE_KEY } from "../src/paperclipIssueCache.ts";
import type { Env } from "../src/types.ts";

const TITLE = "Owner-only fixture";

function envWithOwnerTask(): Env {
  const now = Date.now();
  const issue = compactIssue({
    id: "internal-8",
    identifier: "JOSA-8",
    title: TITLE,
    status: "todo",
    assigneeUserId: "owner",
    updatedAt: new Date(now - 60_000).toISOString(),
  });
  const snapshot = { built_at: now, count: 1, withheld: 0, issues: issue ? [issue] : [], open_work_withheld: [] };
  return {
    EDGE_HUB_TOKEN: "test-edge-hub-token",
    OAUTH_KV: {
      get: async (key: string) => (key === PAPERCLIP_CACHE_KEY ? JSON.stringify(snapshot) : null),
      put: async () => {},
      delete: async () => {},
    },
    HUB_STATE: {
      idFromName: () => "primary",
      get: () => ({
        getSummary: async () => ({ monitors: [], inboxQueued: 0 }),
        getInboxStuck: async () => ({ count: 0, oldestAgeMs: null, breakdown: { paperclip: 0, pc_mail_cmd: 0, alert_events_pending: 0, alert_sources: [] } }),
        listBackupSnapshots: async () => [],
      }),
    },
    PAPERCLIP_PUBLIC_URL: "https://paperclip.example.test",
  } as unknown as Env;
}

describe("command digest", () => {
  it("keeps an owner-only title off the shared digest and the shared send response", async () => {
    const env = envWithOwnerTask();
    const now = Date.now();
    const owner = await buildCommandDigest(env, now, true);
    const shared = await buildCommandDigest(env, now, false);
    assert.match(owner.text, /Owner-only fixture/);
    assert.match(owner.text, /JOSA-8/);
    assert.doesNotMatch(shared.text, /Owner-only fixture/);
    assert.match(shared.text, /JOSA-8/);
    assert.deepEqual(shared.waiting_ids, ["JOSA-8"]);

    const sent = await sendCommandDigest(env, now);
    assert.equal(sent.sent, false);
    assert.doesNotMatch(JSON.stringify(sent), /Owner-only fixture/);
    assert.match(sent.digest.text, /JOSA-8/);

    const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
    const res = await worker.fetch(
      new Request("https://edge.joshsimpson.me/api/digest/send", {
        method: "POST",
        headers: { authorization: "Bearer test-edge-hub-token" },
      }),
      env,
      ctx,
    );
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.doesNotMatch(body, /Owner-only fixture/);
    assert.match(body, /JOSA-8/);
  });
});
