import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildCommandDigest } from "../src/commandDigest.ts";
import type { Env } from "../src/types.ts";

describe("command digest", () => {
  it("builds a phone summary with counts and no crash on an empty fixture", async () => {
    const env = {
      OAUTH_KV: { get: async () => null, put: async () => {}, delete: async () => {} },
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
    const digest = await buildCommandDigest(env, Date.parse("2026-12-30T00:00:00Z"));
    assert.match(digest.text, /Edge Hub digest/);
    assert.match(digest.text, /Needs you:/);
    assert.equal(typeof digest.needs_you, "number");
    assert.ok(!digest.text.includes("SECRET-ISSUE-TITLE"));
  });
});
