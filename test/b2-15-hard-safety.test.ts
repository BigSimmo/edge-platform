import { TEST_PLAIN_TARGETS } from "./plain-targets.ts";
import assert from "node:assert/strict";
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, it, mock } from "node:test";
import { cardSaysYes } from "../src/approvals.ts";
import {
  ESTOP_KV_KEY,
  computeEstopDigest,
  readAgentStops,
  readEstopState,
  stopAgent,
} from "../src/estop.ts";
import worker from "../src/index.ts";
import { handleMcp } from "../src/mcp.ts";
import notaryWorker, { notarise, type NotaryEnv } from "../src/notaryWorker.ts";
import { EdgeHubState } from "../src/state.ts";
import type { Env } from "../src/types.ts";

// Synthetic fixture values only.
const TOKEN = "fixture-b2-15-hub-token";
const CHECKIN_KEY_OC = "fixture-b2-15-checkin-openclaw-cloud";
const sha256Hex = (s: string) => createHash("sha256").update(s).digest("hex");

function memKV(overrides: Partial<KVNamespace> = {}) {
  const store = new Map<string, string>();
  const kv = {
    async get(k: string) { return store.get(k) ?? null; },
    async put(k: string, v: string) { store.set(k, String(v)); },
    async delete(k: string) { store.delete(k); },
    async list(opts?: { prefix?: string; cursor?: string }) {
      const keys = [...store.keys()]
        .filter((k) => k.startsWith(opts?.prefix ?? ""))
        .sort()
        .map((name) => ({ name }));
      return { keys, list_complete: true, cursor: "" };
    },
    ...overrides,
  } as unknown as KVNamespace;
  return { store, kv };
}

function makeD1(db: DatabaseSync): D1Database {
  return {
    prepare(sql: string) {
      const bound = (args: (string | number | null)[]) => ({
        async run() { return { success: true, meta: { changes: Number(db.prepare(sql).run(...args).changes) } }; },
        async first<T>(column?: string) {
          const row = db.prepare(sql).get(...args) as Record<string, unknown> | undefined;
          return ((column ? row?.[column] : row) ?? null) as T;
        },
        async all<T>() { return { success: true, results: db.prepare(sql).all(...args) as T[], meta: {} }; },
      });
      return { ...bound([]), bind(...args: (string | number | null)[]) { return bound(args); } };
    },
    async batch(statements: { run(): Promise<unknown> }[]) {
      db.exec("BEGIN");
      try {
        const out = [];
        for (const s of statements) out.push(await s.run());
        db.exec("COMMIT");
        return out;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
    async exec(sql: string) {
      db.exec(sql);
      return { count: 1, duration: 1 };
    },
  } as unknown as D1Database;
}

const approvalFixture = JSON.parse(readFileSync(new URL("./approval-record.fixture.json", import.meta.url), "utf8"));
const approvalSeed = createHash("sha256").update("synthetic b2-15 approval key").digest();
const approvalSigner = createPrivateKey({
  key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), approvalSeed]),
  format: "der",
  type: "pkcs8",
});
const approvalPubB64 = createPublicKey(approvalSigner).export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
const APPROVAL_NOW = Date.parse("2030-01-01T00:10:00Z");

function signApproval(overrides: Record<string, unknown>) {
  const { extension, sig, ...source } = approvalFixture;
  const body = { ...source, ...overrides };
  const sorted = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sorted);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, v]) => [k, sorted(v)]),
      );
    }
    return value;
  };
  return {
    ...body,
    sig: sign(null, Buffer.from(JSON.stringify(sorted(body))), approvalSigner).toString("base64"),
  };
}

function makeApprovalEnv(t: { mock: typeof mock }) {
  t.mock.method(Date, "now", () => APPROVAL_NOW);
  const db = new DatabaseSync(":memory:");
  const state = new EdgeHubState({
    blockConcurrencyWhile<T>(fn: () => T) { return fn(); },
    storage: {
      sql: {
        exec(sql: string, ...params: (string | number | null)[]) {
          if (/CREATE TABLE/.test(sql)) {
            db.exec(sql);
            return { toArray: () => [], one: () => undefined };
          }
          const rows = db.prepare(sql).all(...params);
          return { toArray: () => rows, one: () => rows[0] };
        },
      },
      transactionSync<T>(fn: () => T) {
        db.exec("BEGIN");
        try {
          const result = fn();
          db.exec("COMMIT");
          return result;
        } catch (err) {
          db.exec("ROLLBACK");
          throw err;
        }
      },
    },
  } as unknown as DurableObjectState, {} as Env);
  const { kv } = memKV();
  const env = {
    EDGE_HUB_TOKEN: TOKEN,
    OAUTH_KV: kv,
    OPS_DB: makeD1(db),
    APPROVAL_PUBLIC_KEYS: JSON.stringify({ [approvalFixture.key_id]: approvalPubB64 }),
    HUB_STATE: { idFromName: () => "primary", get: () => state },
  } as unknown as Env;
  return { env, db, state };
}

async function mcpCall(env: Env, name: string, args: Record<string, unknown>, headers: Record<string, string> = {}) {
  const req = new Request("https://edge.joshsimpson.me/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const res = await handleMcp(req, env);
  return await res.json() as { result?: { isError?: boolean; content?: Array<{ text: string }> }; error?: { code: number; message: string } };
}

describe("B2-15 hard-safety suite", () => {
  const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

  it("SAFE-EST-04: GET /api/estop uses readStopGate(env) and fails closed on KV-lagged or thrown recentStop", async () => {
    const req = () => new Request("https://edge.joshsimpson.me/api/estop", {
      method: "GET",
      headers: { authorization: `Bearer ${TOKEN}` },
    });

    const { kv } = memKV();
    const cleanEnv = {
      OAUTH_KV: kv,
      EDGE_HUB_TOKEN: TOKEN,
      HUB_STATE: { idFromName: () => "primary", get: () => ({ recentStop: async () => null }) },
    } as unknown as Env;
    const okRes = await worker.fetch(req(), cleanEnv, ctx);
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json() as Record<string, unknown>;
    assert.equal(okJson.stopped, false);
    assert.equal(okJson.corrupt, false);
    assert.deepEqual(Object.keys(okJson).sort(), [
      "agent_stops", "corrupt", "effective_expiry", "expired", "ok", "reason", "server_time", "state", "stopped",
    ]);

    const laggedEnv = {
      OAUTH_KV: kv,
      EDGE_HUB_TOKEN: TOKEN,
      HUB_STATE: { idFromName: () => "primary", get: () => ({ recentStop: async () => "fresh-stop-tag" }) },
    } as unknown as Env;
    const laggedJson = await (await worker.fetch(req(), laggedEnv, ctx)).json() as Record<string, unknown>;
    assert.equal(laggedJson.stopped, true);

    const errEnv = {
      OAUTH_KV: kv,
      EDGE_HUB_TOKEN: TOKEN,
      HUB_STATE: { idFromName: () => "primary", get: () => ({ recentStop: async () => { throw new Error("DO down"); } }) },
    } as unknown as Env;
    const errJson = await (await worker.fetch(req(), errEnv, ctx)).json() as Record<string, unknown>;
    assert.equal(errJson.stopped, true);
  });

  it("SAFE-EST-05: enforces per-agent stops with alias parity, sibling isolation, corrupt fail-closed, and keeps readStopGate + monitor/checkin ungated", async () => {
    const db = new DatabaseSync(":memory:");
    const { kv } = memKV();
    let recentStopTag: string | null = null;
    const env = {
      OAUTH_KV: kv,
      OPS_DB: makeD1(db),
      EDGE_HUB_TOKEN: TOKEN,
      PAPERCLIP_PUBLIC_URL: "https://paperclip.test",
      OPENCLAW_PUBLIC_URL: "https://openclaw.test",
      MAIL_MCP_URL: "https://mail.test",
      ZOTERO_MCP_URL: "https://zotero.test",
      CLINICAL_RAG_URL: "https://rag.test",
      SWITCHBOARD_URL: "https://switchboard.test",
      HUB_CHECKIN_KEYS: JSON.stringify({ "openclaw-cloud": sha256Hex(CHECKIN_KEY_OC) }),
      HUB_STATE: {
        idFromName: () => "primary",
        get: () => ({
          recentStop: async () => recentStopTag,
          getSummary: async () => ({ monitors: [] }),
          updateMonitorResult: async (r: { target: string; url: string; ok: boolean; code: number; latencyMs: number; error: string | null }) => ({
            row: {
              target: r.target, url: r.url, last_ok: r.ok ? 1 : 0, last_code: r.code,
              last_latency_ms: r.latencyMs, consecutive_failures: 0, alerted_down: 0,
              last_checked_at: new Date().toISOString(), last_error: r.error,
            },
            transition: "none" as const,
          }),
        }),
      },
    } as unknown as Env;

    try {
      assert.equal((await stopAgent(env, { agent: "openclaw-cloud", setBy: "test", reason: "pause cloud only" })).ok, true);

      for (const [tool, args] of [
        ["edge_browser_markdown", { url: "https://example.com" }],
        ["edge_watcher_check", {}],
        ["edge_inbox_enqueue", { title: "t", body: "b" }],
      ] as const) {
        const res = await mcpCall(env, tool, args, { "x-edge-client-id": "openclaw-cloud" });
        assert.equal(res.result?.isError, true, tool);
        assert.match(res.result?.content?.[0]?.text ?? "", /estop_blocked \(agent_stopped\)/);
      }

      // Sibling isolation: openclaw-local is NOT stopped when only openclaw-cloud is stopped.
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async () => Response.json({ ok: true, status: "ok", com_ok: true })) as typeof fetch;
      try {
        const localRes = await mcpCall(env, "edge_watcher_check", {}, { "x-edge-client-id": "openclaw-local" });
        assert.doesNotMatch(localRes.result?.content?.[0]?.text ?? "", /agent_stopped/);

        // Stopping legacy family 'openclaw' blocks openclaw-local too.
        assert.equal((await stopAgent(env, { agent: "openclaw", setBy: "test", reason: "pause family" })).ok, true);
        const localBlocked = await mcpCall(env, "edge_watcher_check", {}, { "x-edge-client-id": "openclaw-local" });
        assert.equal(localBlocked.result?.isError, true);
        assert.match(localBlocked.result?.content?.[0]?.text ?? "", /estop_blocked \(agent_stopped\)/);

        // Alias coverage: stopping codex blocks codex-local; stopping grok-bot blocks grok.
        assert.equal((await stopAgent(env, { agent: "codex", setBy: "test" })).ok, true);
        const codexBlocked = await mcpCall(env, "edge_watcher_check", {}, { "x-edge-client-id": "codex-local" });
        assert.equal(codexBlocked.result?.isError, true);
        assert.match(codexBlocked.result?.content?.[0]?.text ?? "", /estop_blocked \(agent_stopped\)/);

        assert.equal((await stopAgent(env, { agent: "grok-bot", setBy: "test" })).ok, true);
        const grokBlocked = await mcpCall(env, "edge_watcher_check", {}, { "x-edge-client-id": "grok" });
        assert.equal(grokBlocked.result?.isError, true);
        assert.match(grokBlocked.result?.content?.[0]?.text ?? "", /estop_blocked \(agent_stopped\)/);

        // Confirmed ungated: edge_checkin (with bound HUB_CHECKIN_KEYS) and edge_monitor_check still succeed during per-agent stop.
        const checkinRes = await mcpCall(
          env,
          "edge_checkin",
          { agent: "openclaw-cloud", host: "test-host", status: "ok" },
          { authorization: `Bearer ${CHECKIN_KEY_OC}` },
        );
        assert.equal(checkinRes.result?.isError, undefined);
        assert.match(checkinRes.result?.content?.[0]?.text ?? "", /"ok": true/);

        const monitorRes = await mcpCall(env, "edge_monitor_check", {}, { "x-edge-client-id": "openclaw-cloud" });
        assert.equal(monitorRes.result?.isError, undefined);

        // Global KV-lagged stop blocks gated tools even when global KV is empty and caller has no per-agent stop.
        recentStopTag = "fresh-global-tag";
        const globalBlocked = await mcpCall(env, "edge_watcher_check", {}, { "x-edge-client-id": "hermes-cloud" });
        assert.equal(globalBlocked.result?.isError, true);
        assert.match(globalBlocked.result?.content?.[0]?.text ?? "", /estop_blocked \(estop_active\)/);

        // Monitor stays ungated even during global stop.
        const monitorGlobal = await mcpCall(env, "edge_monitor_check", {}, { "x-edge-client-id": "hermes-cloud" });
        assert.equal(monitorGlobal.result?.isError, undefined);
      } finally {
        globalThis.fetch = origFetch;
      }

      // Corrupt per-agent stop listing fails closed.
      recentStopTag = null;
      const { kv: corruptKv } = memKV({
        async list() { throw new Error("kv list failure"); },
      });
      const corruptEnv = { ...env, OAUTH_KV: corruptKv } as unknown as Env;
      const corruptRes = await mcpCall(corruptEnv, "edge_watcher_check", {}, { "x-edge-client-id": "hermes-cloud" });
      assert.equal(corruptRes.result?.isError, true);
      assert.match(corruptRes.result?.content?.[0]?.text ?? "", /estop_blocked \(agent_stop_state_corrupt\)/);
    } finally {
      db.close();
    }
  });

  it("SAFE-EST-05: a stop reaches the labels CLOUD_MCP_SETUP.md tells each cloud agent to send, and not its local sibling", async () => {
    const cases: [stop: string, label: string, blocked: boolean][] = [
      ["openclaw-cloud", "openclaw", true],
      ["openclaw-cloud", "openclaw-search", true],
      ["openclaw-cloud", "openclaw-local", false],
      ["openclaw-local", "openclaw-local", true],
      ["openclaw-local", "openclaw", false],
      ["openclaw", "openclaw-local", true],
      ["hermes-cloud", "hermes-cloud-search", true],
      ["hermes-cloud", "hermes-local", false],
      ["grok-bot", "grok-search", true],
      ["codex", "openclaw", false],
    ];
    for (const [stop, label, blocked] of cases) {
      const { kv } = memKV();
      const env = {
        OAUTH_KV: kv,
        EDGE_HUB_TOKEN: TOKEN,
        HUB_STATE: { idFromName: () => "primary", get: () => ({ recentStop: async () => null }) },
      } as unknown as Env;
      assert.equal((await stopAgent(env, { agent: stop, setBy: "test" })).ok, true);
      const res = await mcpCall(env, "edge_inbox_enqueue", { title: "t", body: "b" }, { "x-edge-client-id": label });
      assert.equal(/estop_blocked \(agent_stopped\)/.test(res.result?.content?.[0]?.text ?? ""), blocked, `stop ${stop}, label ${label}`);
    }
  });

  it("SAFE-EST-07: rejects impossible calendar dates in estop records while accepting valid leap/offset timestamps", async () => {
    const makeRec = async (overrides: Record<string, unknown>) => {
      const base = {
        schema_version: 2 as const,
        active: false,
        mode: "timed" as const,
        stop_id: "stop-iso-test",
        reason: "fixture",
        source: "edge-api" as const,
        set_by: "test",
        created_at: "2026-01-01T00:00:00.000Z",
        expires_at: "2030-01-01T00:00:00.000Z",
        hard_max_at: "2030-01-02T00:00:00.000Z",
        reminder_interval_hours: 12,
        last_reminded_at: null,
        released_at: null,
        released_by: null,
        ...overrides,
      };
      return { ...base, integrity: { alg: "sha256" as const, value: await computeEstopDigest(base) } };
    };

    for (const badTs of ["2030-02-30T00:00:00Z", "2026-02-29T00:00:00Z", "2026-04-31T00:00:00Z", "2026-12-28T24:00:00Z"]) {
      const { kv } = memKV();
      await kv.put(ESTOP_KV_KEY, JSON.stringify(await makeRec({ expires_at: badTs })));
      const state = await readEstopState({ OAUTH_KV: kv } as unknown as Env);
      assert.equal(state.stopped, true, badTs);
      assert.equal(state.corrupt, true, badTs);
    }

    for (const goodTs of ["2028-02-29T23:59:59.123Z", "2026-12-28T16:00:00.123456+08:00"]) {
      const { kv } = memKV();
      await kv.put(ESTOP_KV_KEY, JSON.stringify(await makeRec({ created_at: goodTs })));
      const state = await readEstopState({ OAUTH_KV: kv } as unknown as Env);
      assert.equal(state.corrupt, false, goodTs);
    }

    const { kv: agentKv } = memKV();
    const badAgent = await makeRec({ created_at: "2026-04-31T00:00:00Z", active: true });
    await agentKv.put("estop:agent:a1", JSON.stringify(badAgent));
    const list = await readAgentStops({ OAUTH_KV: agentKv } as unknown as Env);
    assert.equal(list.agents.length, 1);
    assert.equal(list.agents[0].reason, "corrupt_entry");
  });

  it("AUT-GOV-06: enforces cardSaysYes, ownerOnly normalization, and synced refusal reasons in src/approvals.ts", async (t) => {
    // Direct cardSaysYes checks.
    for (const ok of ["Yes", "Proceed", "Okay, go ahead", "Yes, no need to ask again"]) {
      assert.equal(cardSaysYes(ok), true, ok);
    }
    assert.equal(cardSaysYes("Yes, keep logs", "keep-logs"), true);
    for (const bad of ["No", "Cancel", "Yes?", "Yes, if tests pass", "Yes, don't wait"]) {
      assert.equal(cardSaysYes(bad), false, bad);
    }
    assert.equal(cardSaysYes("Yes, keep logs", "delete"), false);

    const { env, db } = makeApprovalEnv(t);
    try {
      const post = (path: string, body: unknown) => worker.fetch(new Request(`https://edge.joshsimpson.me${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      }), env, ctx);

      const okCard = signApproval({
        id: "card-ok-1",
        kind: "card",
        risk: "low",
        words: undefined,
        card: { id: "c1", question: "Proceed with routine check?", option: "Yes" },
      });
      delete (okCard as Record<string, unknown>).words;
      assert.equal((await post("/api/approvals", okCard)).status, 201);

      for (const badOpt of ["No", "Yes, if tests pass", "Yes?"]) {
        const badCard = signApproval({
          id: `card-bad-${badOpt.length}`,
          kind: "card",
          risk: "low",
          card: { id: "c2", question: "Proceed with routine check?", option: badOpt },
        });
        delete (badCard as Record<string, unknown>).words;
        assert.equal((await post("/api/approvals", badCard)).status, 403, badOpt);
      }

      // Re-sign clean okCard without words property in canonical payload.
      const ownerBypassCases = [
        { words: "Unpauße the agent" },
        { words: "Reactivate worker" },
        { words: "turn codex back on" },
        { scope: { targets: ["demo"], steps: ["agentPause"] } },
        { scope: { targets: ["kill_switch"], steps: ["check"] } },
      ];
      for (const [i, ov] of ownerBypassCases.entries()) {
        assert.equal((await post("/api/approvals", signApproval({ id: `owner-bypass-${i}`, ...ov }))).status, 403);
      }

      // Synced refusal reasons accepted; unknown still 400.
      assert.equal((await post("/api/approvals/card-ok-1/refusal", { agent: "codex", reason: "card-not-affirmative" })).status, 200);
      assert.equal((await post("/api/approvals/card-ok-1/refusal", { agent: "claude-cli", reason: "hard-line-needs-hard-line-record" })).status, 200);
      assert.equal((await post("/api/approvals/card-ok-1/refusal", { agent: "dot", reason: "not-a-real-reason" })).status, 400);
    } finally {
      db.close();
    }
  });

  it("AUT-GOV-08 & AUT-GOV-08(b): logs token-free body-too-large on 413/MAX_PARSE_BYTES drops and preserves URL-preview guard", async () => {
    const BOT = "1111111";
    const SECRET_TOKEN = `${BOT}:AAsyntheticNotaryToken_987654321`;
    const db = new DatabaseSync(":memory:");
    const pending: Promise<unknown>[] = [];
    const notaryCtx = {
      waitUntil(p: Promise<unknown>) { pending.push(p); },
      passThroughOnException() {},
    } as unknown as ExecutionContext;
    const notaryEnv: NotaryEnv = {
      OPS_DB: makeD1(db),
      NOTARY_SIGNING_KEY: approvalSeed.toString("base64"),
      NOTARY_KEY_ID: "notary-b2-15",
      NOTARY_BOTS: JSON.stringify({ [BOT]: "hermes-cloud" }),
      NOTARY_OWNER_TELEGRAM_IDS: "5550001",
      NOTARY_YES_WITHOUT_REPLY: TEST_PLAIN_TARGETS,
    };
    const origFetch = globalThis.fetch;
    try {
      // 1) Declared Content-Length > 1 MiB -> 413 + body-too-large event.
      const resCl = await notaryWorker.fetch(
        new Request(`https://notary.example/bot${SECRET_TOKEN}/sendMessage`, {
          method: "POST",
          headers: { "content-type": "application/json", "content-length": String(2 * 1024 * 1024) },
          body: "{}",
        }),
        notaryEnv,
        notaryCtx,
      );
      assert.equal(resCl.status, 413);
      await Promise.all(pending.splice(0));

      // 2) Chunked stream > 1 MiB -> 413 + body-too-large event.
      const chunk = new Uint8Array(600 * 1024);
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(chunk);
          c.enqueue(chunk);
          c.close();
        },
      });
      const resStream = await notaryWorker.fetch(
        new Request(`https://notary.example/bot${SECRET_TOKEN}/sendMessage`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: stream,
          duplex: "half",
        } as RequestInit),
        notaryEnv,
        notaryCtx,
      );
      assert.equal(resStream.status, 413);
      await Promise.all(pending.splice(0));

      // 3) Unlisted bot > 1 MiB -> 403 and NO event logged.
      const resUnlisted = await notaryWorker.fetch(
        new Request("https://notary.example/bot9999999:AAsyntheticUnlistedToken_01/sendMessage", {
          method: "POST",
          headers: { "content-type": "application/json", "content-length": String(2 * 1024 * 1024) },
          body: "{}",
        }),
        notaryEnv,
        notaryCtx,
      );
      assert.equal(resUnlisted.status, 403);
      await Promise.all(pending.splice(0));

      // 4) Oversized notarise() Telegram response (> 4 MiB) -> returns cleanly and logs body-too-large.
      const huge = "x".repeat(4 * 1024 * 1024 + 10);
      await notarise(notaryEnv, BOT, "sendMessage", huge, Date.now());

      const events = db.prepare("SELECT bot_id, code FROM notary_events ORDER BY rowid").all() as Array<{ bot_id: string; code: string }>;
      assert.equal(events.length, 3);
      assert.deepEqual(events.map((e) => e.bot_id), [BOT, BOT, BOT]);
      assert.deepEqual(events.map((e) => e.code), ["body-too-large", "body-too-large", "body-too-large"]);
      assert.doesNotMatch(JSON.stringify(events), /AAsyntheticNotaryToken/);

      // 5) AUT-GOV-08(b) regression: URL-preview ask without is_disabled:true is STILL not registered.
      const askText = "Approve check? https://example.com\nApproval ref: demo:step";
      await notarise(
        notaryEnv,
        BOT,
        "sendMessage",
        JSON.stringify({
          ok: true,
          result: {
            message_id: 201,
            date: Math.floor(Date.now() / 1000),
            chat: { id: 5550001, type: "private" },
            from: { id: Number(BOT), is_bot: true },
            text: askText,
            link_preview_options: { url: "https://example.com" },
          },
        }),
        Date.now(),
      );
      const asks = db.prepare("SELECT * FROM notary_asks").all();
      assert.equal(asks.length, 0);

      await notarise(
        notaryEnv,
        BOT,
        "sendMessage",
        JSON.stringify({
          ok: true,
          result: {
            message_id: 202,
            date: Math.floor(Date.now() / 1000),
            chat: { id: 5550001, type: "private" },
            from: { id: Number(BOT), is_bot: true },
            text: askText,
            entities: [{ type: "url", offset: 15, length: 19 }],
          },
        }),
        Date.now(),
      );
      assert.equal(db.prepare("SELECT * FROM notary_asks").all().length, 0);
    } finally {
      globalThis.fetch = origFetch;
      db.close();
    }
  });
});
