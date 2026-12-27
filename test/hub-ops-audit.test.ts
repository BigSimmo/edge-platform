import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { putEncryptedBackup } from "../src/backups.ts";
import { ESTOP_KV_KEY } from "../src/estop.ts";
import { DOCS_TASK_KV_KEY, checkDocsOverdue, upsertDoc, validateDoc } from "../src/hubDocs.ts";
import { collectHealth } from "../src/health.ts";
import type { Env } from "../src/types.ts";

function memoryD1(): D1Database {
  const db = new DatabaseSync(":memory:");
  const prep = (sql: string) => {
    let params: unknown[] = [];
    const s = {
      bind(...a: unknown[]) { params = a; return s; },
      async run() { const r = db.prepare(sql).run(...(params as [])); return { success: true, meta: { changes: Number(r.changes) } }; },
      async first() { return (db.prepare(sql).get(...(params as [])) as unknown) ?? null; },
      async all() { return { results: db.prepare(sql).all(...(params as [])) as unknown[], success: true }; },
    };
    return s;
  };
  return {
    prepare: prep,
    async exec(sql: string) { db.exec(sql); return { count: 1, duration: 0 }; },
    async batch(stmts: Array<{ run: () => Promise<unknown> }>) { return Promise.all(stmts.map((x) => x.run())); },
  } as unknown as D1Database;
}

function memoryKV() {
  const map = new Map<string, string>();
  return {
    map,
    kv: {
      async get(k: string) { return map.get(k) ?? null; },
      async put(k: string, v: string) { map.set(k, String(v)); },
      async delete(k: string) { map.delete(k); },
      async list() { return { keys: [...map.keys()].map((name) => ({ name })), list_complete: true }; },
    } as unknown as KVNamespace,
  };
}

describe("hub-ops disjoint audit regressions", () => {
  it("backups.putEncryptedBackup deletes orphaned R2 object when D1 definitively lacks the row", async () => {
    const stored = new Set<string>();
    const env = {
      BACKUPS_R2: {
        async put(k: string) { stored.add(k); },
        async delete(k: string) { stored.delete(k); },
      },
      HUB_STATE: {
        idFromName: () => "primary",
        get: () => ({
          recordBackupSnapshot: async () => { throw new Error("d1 write failed"); },
          getBackupSnapshot: async () => null,
        }),
      },
    } as unknown as Env;
    await assert.rejects(
      () => putEncryptedBackup(env, {
        id: "bkp_orphan_test",
        label: "weekly-test",
        ciphertextB64: btoa("secret-cipher"),
        ivB64: btoa("123456789012"),
        sha256: "a".repeat(64),
      }),
      /d1 write failed/,
    );
    assert.equal(stored.size, 0);
  });

  it("backups.putEncryptedBackup rejects when failed D1 write reads back stale metadata for a reused id", async () => {
    const stored = new Set<string>();
    const env = {
      BACKUPS_R2: {
        async put(k: string) { stored.add(k); },
        async delete(k: string) { stored.delete(k); },
      },
      HUB_STATE: {
        idFromName: () => "primary",
        get: () => ({
          recordBackupSnapshot: async () => { throw new Error("d1 update failed"); },
          getBackupSnapshot: async () => ({
            id: "bkp_reused_test",
            label: "weekly-test",
            created_at: "2026-12-20T00:00:00.000Z",
            size_bytes: 10,
            sha256: "b".repeat(64),
            key_version: "v1",
          }),
        }),
      },
    } as unknown as Env;
    await assert.rejects(
      () => putEncryptedBackup(env, {
        id: "bkp_reused_test",
        label: "weekly-test",
        ciphertextB64: btoa("new-secret-cipher"),
        ivB64: btoa("123456789012"),
        sha256: "a".repeat(64),
      }),
      /d1 update failed/,
    );
    // Existing R2 key is preserved (not deleted) because D1 still has a row for that id, while the failed write throws.
    assert.equal(stored.size, 1);
  });

  it("backups.putEncryptedBackup preserves R2 object on ambiguous D1 lookup failure", async () => {
    const stored = new Set<string>();
    const env = {
      BACKUPS_R2: {
        async put(k: string) { stored.add(k); },
        async delete(k: string) { stored.delete(k); },
      },
      HUB_STATE: {
        idFromName: () => "primary",
        get: () => ({
          recordBackupSnapshot: async () => { throw new Error("d1 timeout"); },
          getBackupSnapshot: async () => { throw new Error("d1 read timeout"); },
        }),
      },
    } as unknown as Env;
    await assert.rejects(
      () => putEncryptedBackup(env, {
        id: "bkp_ambiguous_test",
        label: "weekly-test",
        ciphertextB64: btoa("secret-cipher"),
        ivB64: btoa("123456789012"),
        sha256: "b".repeat(64),
      }),
      /d1 timeout/,
    );
    assert.deepEqual([...stored], ["backups/bkp_ambiguous_test.json"]);
  });

  it("checkDocsOverdue gates on readStopGate, requires dedicated PAPERCLIP_ALERTS_API_KEY, and sends idempotencyKey", async () => {
    const now = Date.parse("2026-12-27T12:00:00Z");
    const doc = validateDoc({
      id: "rules-readme",
      shelf: "github",
      title: "ai-rules README",
      owner: "claude-code",
      review_by: "2026-12-01",
      last_verified: "2026-11-01",
    });

    const mk = (extra: Record<string, unknown>, withHubState = true) => {
      const { kv, map } = memoryKV();
      const env = {
        OPS_DB: memoryD1(),
        OAUTH_KV: kv,
        PAPERCLIP_COMPANY_ID: "c1",
        PAPERCLIP_PUBLIC_URL: "https://pc.test",
        ...(withHubState ? { HUB_STATE: { idFromName: () => "primary", get: () => ({ recentStop: async () => null }) } } : {}),
        ...extra,
      } as unknown as Env;
      return { env, map };
    };

    // Missing HUB_STATE fails closed via readStopGate -> held_by_stop.
    const noHubState = mk({ PAPERCLIP_ALERTS_API_KEY: "alerts-k" }, false);
    await upsertDoc(noHubState.env, doc, now);
    assert.equal((await checkDocsOverdue(noHubState.env, [], now)).outcome, "held_by_stop");
    assert.equal(noHubState.map.has(DOCS_TASK_KV_KEY), false);

    // Shared key alone is refused (not_configured).
    const sharedOnly = mk({ PAPERCLIP_API_KEY: "shared-k" });
    await upsertDoc(sharedOnly.env, doc, now);
    assert.equal((await checkDocsOverdue(sharedOnly.env, [], now)).outcome, "not_configured");
    assert.equal(sharedOnly.map.has(DOCS_TASK_KV_KEY), false);

    // Alerts key equal to shared key is refused (not_configured).
    const sameKey = mk({ PAPERCLIP_API_KEY: "same-k", PAPERCLIP_ALERTS_API_KEY: "same-k" });
    await upsertDoc(sameKey.env, doc, now);
    assert.equal((await checkDocsOverdue(sameKey.env, [], now)).outcome, "not_configured");

    // Corrupt ESTOP fails closed via readStopGate -> held_by_stop.
    const stopped = mk({ PAPERCLIP_ALERTS_API_KEY: "alerts-k" });
    await upsertDoc(stopped.env, doc, now);
    stopped.map.set(ESTOP_KV_KEY, "{corrupt");
    assert.equal((await checkDocsOverdue(stopped.env, [], now)).outcome, "held_by_stop");
    assert.equal(stopped.map.has(DOCS_TASK_KV_KEY), false);

    // Distinct dedicated key + clear ESTOP creates once with deterministic idempotencyKey.
    const ok = mk({ PAPERCLIP_API_KEY: "shared-k", PAPERCLIP_ALERTS_API_KEY: "alerts-k" });
    await upsertDoc(ok.env, doc, now);
    const posts: Array<{ auth: string; body: Record<string, unknown> }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_u: RequestInfo | URL, init?: RequestInit) => {
      posts.push({
        auth: String((init?.headers as Record<string, string>)?.authorization ?? ""),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return Response.json({ identifier: "JOSA-9" });
    }) as typeof fetch;
    try {
      assert.equal((await checkDocsOverdue(ok.env, [], now)).outcome, "created");
      assert.equal((await checkDocsOverdue(ok.env, [], now + 600_000)).outcome, "recently_opened");
      assert.equal(posts.length, 1);
      assert.equal(posts[0].auth, "Bearer alerts-k");
      assert.match(String(posts[0].body.idempotencyKey ?? ""), /^docs-overdue:2026-12-27:[0-9a-f]{16}$/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("collectHealth derives PC awake/down status from PC_LINK_TARGETS", async () => {
    const now = Date.parse("2026-12-27T12:00:00Z");
    const fresh = new Date(now - 60_000).toISOString();
    const makeEnv = (monitors: Array<Record<string, unknown>>) => ({
      OAUTH_KV: memoryKV().kv,
      PAPERCLIP_SERVICE: {
        fetch: async () => Response.json([{ id: "1", name: "hermes-local", status: "idle", lastHeartbeatAt: new Date(now - 10 * 3_600_000).toISOString() }]),
      },
      HUB_STATE: {
        idFromName: () => "primary",
        get: () => ({
          getSummary: async () => ({ monitors, inboxQueued: 0 }),
          countStalledInbox: async () => 0,
        }),
      },
    }) as unknown as Env;

    const awake = await collectHealth(makeEnv([
      { target: "mail-mcp", last_ok: 1, consecutive_failures: 0, last_code: 200, last_checked_at: fresh },
      { target: "clinical-rag", last_ok: 0, consecutive_failures: 3, last_code: 502, last_checked_at: fresh },
    ]), { nowMs: now });
    assert.equal(awake.pc.status, "ok");

    const down = await collectHealth(makeEnv([
      { target: "mail-mcp", last_ok: 0, consecutive_failures: 3, last_code: 502, last_checked_at: fresh },
      { target: "clinical-rag", last_ok: 0, consecutive_failures: 3, last_code: 502, last_checked_at: fresh },
    ]), { nowMs: now });
    assert.equal(down.pc.status, "down");

    const stale = new Date(now - 30 * 60_000).toISOString();
    const staleRows = await collectHealth(makeEnv([
      { target: "mail-mcp", last_ok: 0, consecutive_failures: 3, last_code: 502, last_checked_at: stale },
      { target: "clinical-rag", last_ok: 0, consecutive_failures: 3, last_code: 502, last_checked_at: stale },
    ]), { nowMs: now });
    assert.equal(staleRows.pc.status, "stale");

    // Service-level HTTP 500s are not PC link failures: preserve hermes-local heartbeat and silent-agent warning.
    const serviceErrors = await collectHealth({
      OAUTH_KV: memoryKV().kv,
      PAPERCLIP_COMPANY_ID: "c1",
      PAPERCLIP_API_KEY: "k1",
      PAPERCLIP_PUBLIC_URL: "https://paperclip.test",
      PAPERCLIP_SERVICE: {
        fetch: async () => Response.json([
          { id: "1", name: "hermes-local", status: "idle", lastHeartbeatAt: new Date(now - 2 * 60_000).toISOString() },
          { id: "2", name: "openclaw-local", status: "idle", lastHeartbeatAt: new Date(now - 10 * 3_600_000).toISOString() },
        ]),
      },
      HUB_STATE: {
        idFromName: () => "primary",
        get: () => ({
          getSummary: async () => ({
            monitors: [
              { target: "mail-mcp", last_ok: 0, consecutive_failures: 3, last_code: 500, last_checked_at: fresh },
              { target: "clinical-rag", last_ok: 0, consecutive_failures: 3, last_code: 500, last_checked_at: fresh },
            ],
            inboxQueued: 0,
          }),
          countStalledInbox: async () => 0,
        }),
      },
    } as unknown as Env, { nowMs: now });
    assert.equal(serviceErrors.pc.status, "ok");
    assert.equal(serviceErrors.agents.silent.includes("openclaw-local"), true);
    assert.equal(serviceErrors.agents.asleep.includes("openclaw-local"), false);
  });
});
