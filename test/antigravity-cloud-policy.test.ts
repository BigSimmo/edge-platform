import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import {
  CLIENT_TOOL_ALLOWLISTS,
  READ_TOKEN_REST_ROUTES,
  READ_TOKEN_TOOLS,
  authenticateReadToken,
  authenticateSearchToken,
  getVerifiedReadBinding,
  isLocalClientProfile,
  isToolAllowedForClient,
  resolveClientProfile,
} from "../src/clientPolicy.ts";
import { listCheckins } from "../src/hub.ts";
import worker from "../src/index.ts";
import { EdgeHubState } from "../src/state.ts";
import type { ClientProfileId, Env } from "../src/types.ts";

// Synthetic fixture values only.
const MASTER = "fixture-master-hub-token-00000000000001";
const NEXT_MASTER = "fixture-next-hub-token-0000000000000002";
const READ_KEY = "fixture-antigravity-read-key-0000000001";
const REMOTE_KEY = "fixture-antigravity-remote-key-00000002";
const READ_SEARCH_KEY = "fixture-antigravity-search-read-0000003";
const SEARCH_KEY = "fixture-search-only-bearer-000000000004";
const CHECKIN_KEY = "fixture-checkin-only-bearer-00000000005";
const TEXT_KEY = "fixture-text-only-bearer-00000000000006";
const VOICE_KEY = "fixture-voice-only-bearer-0000000000007";
const ASK_KEY = "fixture-ask-only-bearer-000000000000008";
const RECEIPT_KEY = "fixture-receipt-only-bearer-00000000009";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

const FORBIDDEN_TOOLS = [
  "edge_inbox_enqueue",
  "edge_workflow_start",
  "edge_watcher_check",
  "edge_share_create",
  "edge_share_revoke",
  "edge_browser_markdown",
  "edge_pc_cmd_enqueue",
  "edge_pc_readonly_cmd",
  "mail_outlook_search",
  "patient_lookup",
];

function createMemoryD1(): D1Database {
  const db = new DatabaseSync(":memory:");
  const makePrepared = (sql: string, params: unknown[] = []) => ({
    bind: (...args: unknown[]) => makePrepared(sql, args),
    async run() {
      const res = db.prepare(sql).run(...(params as []));
      return { success: true, meta: { changes: Number(res.changes ?? 0) } };
    },
    async all<T = Record<string, unknown>>() {
      return { success: true, results: db.prepare(sql).all(...(params as [])) as T[], meta: {} };
    },
    async first<T = Record<string, unknown>>() {
      return (db.prepare(sql).get(...(params as [])) as T | undefined) ?? null;
    },
    async raw() {
      return [];
    },
  });
  return {
    prepare: (sql: string) => makePrepared(sql),
    async batch(stmts: Array<{ run(): Promise<unknown> }>) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
    async exec(sql: string) {
      db.exec(sql);
      return { count: 1, duration: 1 };
    },
  } as unknown as D1Database;
}

function setup(extra: Record<string, unknown> = {}) {
  const kv = new Map<string, string>();
  const store = new Map<string, unknown>();
  const sqlite = new DatabaseSync(":memory:");
  let state!: EdgeHubState;
  const env = {
    HUB_STATE: { idFromName: () => "primary", get: () => state },
    OAUTH_KV: {
      get: async (k: string) => kv.get(k) ?? null,
      put: async (k: string, v: string) => void kv.set(k, v),
      delete: async (k: string) => void kv.delete(k),
      list: async ({ prefix = "" } = {}) => ({
        keys: [...kv.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })),
        list_complete: true,
      }),
    },
    OPS_DB: createMemoryD1(),
    EDGE_HUB_TOKEN: MASTER,
    EDGE_HUB_TOKEN_NEXT: NEXT_MASTER,
    EDGE_CLIENT_TOKENS: JSON.stringify({ "antigravity-cloud-search": SEARCH_KEY }),
    HUB_CHECKIN_KEYS: JSON.stringify({ "hermes-cloud": sha(CHECKIN_KEY) }),
    HUB_TEXT_KEYS: JSON.stringify({ "hermes-cloud": sha(TEXT_KEY) }),
    HUB_VOICE_KEYS: JSON.stringify({ phone: sha(VOICE_KEY) }),
    HUB_ASK_KEYS: JSON.stringify({ "hermes-cloud": sha(ASK_KEY) }),
    HUB_RECEIPT_KEYS: JSON.stringify({ "josh-pc": sha(RECEIPT_KEY) }),
    HUB_READ_KEYS: JSON.stringify({
      "antigravity-cloud": sha(READ_KEY),
      "antigravity-remote": sha(REMOTE_KEY),
      "antigravity-cloud-search": sha(READ_SEARCH_KEY),
    }),
    TELEGRAM_BOT_TOKEN: "fixture",
    TELEGRAM_CHAT_ID: "1",
    TELEGRAM_APPROVAL_CHAT_ID: "2",
    ENABLE_READONLY_PC_CMD: "true",
    ...extra,
  } as unknown as Env;
  state = new EdgeHubState({
    blockConcurrencyWhile: (fn: () => Promise<void>) => fn(),
    storage: {
      get: async (k: string) => store.get(k),
      put: async (k: string, v: unknown) => void store.set(k, v),
      sql: {
        exec(q: string, ...a: unknown[]) {
          if (!a.length && /CREATE TABLE/.test(q)) {
            sqlite.exec(q);
            return;
          }
          const rows = sqlite.prepare(q).all(...(a as []));
          return { toArray: () => rows, one: () => rows[0] };
        },
      },
      transactionSync: (fn: () => unknown) => fn(),
    },
  } as unknown as DurableObjectState, env);
  return { env, kv };
}

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

async function http(
  env: Env,
  method: string,
  path: string,
  token: string | null,
  body?: unknown,
  headers: Record<string, string> = {},
  host = "edge.joshsimpson.me",
) {
  const h: Record<string, string> = { "content-type": "application/json", ...headers };
  if (token !== null) h.authorization = `Bearer ${token}`;
  const res = await worker.fetch(
    new Request(`https://${host}${path}`, {
      method,
      headers: h,
      ...(body === undefined || method === "GET" || method === "HEAD" ? {} : { body: JSON.stringify(body) }),
    }),
    env,
    ctx,
  );
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, text, json };
}

async function mcpCall(
  env: Env,
  token: string | null,
  method: string,
  params?: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  return http(env, "POST", "/mcp", token, { jsonrpc: "2.0", id: 1, method, params }, headers);
}

describe("F3 antigravity-cloud and antigravity-cloud-search profiles", () => {
  it("exposes zero write, ESTOP, approval, mail, or PC command tools", () => {
    for (const profile of ["antigravity-cloud", "antigravity-cloud-search"] as ClientProfileId[]) {
      assert.equal(isLocalClientProfile(profile), false, profile);
      for (const tool of FORBIDDEN_TOOLS) {
        assert.equal(CLIENT_TOOL_ALLOWLISTS[profile].has(tool), false, `${profile} must not have ${tool}`);
        assert.equal(isToolAllowedForClient(profile, tool, { ENABLE_READONLY_PC_CMD: "true" }), false, `${profile} ${tool}`);
      }
    }
    for (const tool of FORBIDDEN_TOOLS) {
      assert.equal(READ_TOKEN_TOOLS.has(tool), false, `READ_TOKEN_TOOLS must not have ${tool}`);
    }
    assert.equal(isToolAllowedForClient("antigravity-cloud", "edge_checkin"), true);
    assert.equal(isToolAllowedForClient("antigravity-cloud", "search_everywhere"), true);
    assert.equal(isToolAllowedForClient("antigravity-cloud-search", "edge_checkin"), false);
    assert.equal(isToolAllowedForClient("antigravity-cloud-search", "search_everywhere"), true);
  });

  it("resolves aliases and prevents header spoofing on verified read tokens", async () => {
    const { env } = setup();
    for (const [hdr, expected] of [
      ["antigravity-cloud", "antigravity-cloud"],
      ["ANTIGRAVITY-REMOTE", "antigravity-cloud"],
      ["  antigravity-cloud-search  ", "antigravity-cloud-search"],
    ] as const) {
      assert.equal(resolveClientProfile(new Request("https://edge.joshsimpson.me/mcp", { headers: { "x-edge-client-id": hdr } })), expected);
    }
    const req = new Request("https://edge.joshsimpson.me/mcp", {
      headers: {
        authorization: `Bearer ${READ_KEY}`,
        "x-edge-client-id": "pc-operator",
        "x-client-id": "antigravity-local",
      },
    });
    const binding = await authenticateReadToken(req, env);
    assert.deepEqual(binding, { agent: "antigravity-cloud", profile: "antigravity-cloud" });
    assert.deepEqual(getVerifiedReadBinding(req), binding);
    assert.equal(resolveClientProfile(req), "antigravity-cloud");
  });

  it("supports antigravity-cloud-search in EDGE_CLIENT_TOKENS", async () => {
    const { env } = setup();
    const req = new Request("https://edge.joshsimpson.me/mcp", {
      headers: { authorization: `Bearer ${SEARCH_KEY}`, "x-edge-client-id": "pc-operator" },
    });
    assert.equal(await authenticateSearchToken(req, env), "antigravity-cloud-search");
    const list = await mcpCall(env, SEARCH_KEY, "tools/list", undefined, { "x-edge-client-id": "pc-operator" });
    assert.equal(list.status, 200);
    assert.deepEqual(list.json.result.tools.map((t: { name: string }) => t.name), ["search_everywhere"]);
  });

  it("fails closed on malformed keys, duplicate hashes, non-read profiles, and cross-secret collisions", async () => {
    const req = (tok: string) => new Request("https://edge.joshsimpson.me/api/status", { headers: { authorization: `Bearer ${tok}` } });
    const badConfigs: Array<Record<string, unknown>> = [
      { HUB_READ_KEYS: undefined },
      { HUB_READ_KEYS: "" },
      { HUB_READ_KEYS: "not json" },
      { HUB_READ_KEYS: "[]" },
      { HUB_READ_KEYS: "null" },
      { HUB_READ_KEYS: "{}" },
      // Malformed entry alongside valid entry must disable the entire config.
      { HUB_READ_KEYS: JSON.stringify({ "antigravity-cloud": sha(READ_KEY), extra: "not-a-sha" }) },
      { HUB_READ_KEYS: JSON.stringify({ "antigravity-cloud": sha(READ_KEY), "": sha(REMOTE_KEY) }) },
      // Case-insensitive duplicate agent key.
      { HUB_READ_KEYS: JSON.stringify({ "antigravity-cloud": sha(READ_KEY), "ANTIGRAVITY-CLOUD": sha(REMOTE_KEY) }) },
      // Duplicate hash across two agents.
      { HUB_READ_KEYS: JSON.stringify({ "antigravity-cloud": sha(READ_KEY), "antigravity-remote": sha(READ_KEY) }) },
      // Non-read profiles must never authenticate via HUB_READ_KEYS.
      { HUB_READ_KEYS: JSON.stringify({ "pc-operator": sha(READ_KEY) }) },
      { HUB_READ_KEYS: JSON.stringify({ "hermes-cloud": sha(READ_KEY) }) },
      { HUB_READ_KEYS: JSON.stringify({ dot: sha(READ_KEY) }) },
      { HUB_READ_KEYS: JSON.stringify({ "antigravity-local": sha(READ_KEY) }) },
      { HUB_READ_KEYS: JSON.stringify({ "hermes-cloud-search": sha(READ_KEY) }) },
      // Collisions with master / next / other scoped secrets.
      { HUB_READ_KEYS: JSON.stringify({ "antigravity-cloud": sha(MASTER) }) },
      { HUB_READ_KEYS: JSON.stringify({ "antigravity-cloud": sha(NEXT_MASTER) }) },
      { HUB_READ_KEYS: JSON.stringify({ "antigravity-cloud": sha(SEARCH_KEY) }) },
      { HUB_READ_KEYS: JSON.stringify({ "antigravity-cloud": sha(CHECKIN_KEY) }) },
      { HUB_READ_KEYS: JSON.stringify({ "antigravity-cloud": sha(TEXT_KEY) }) },
      { HUB_READ_KEYS: JSON.stringify({ "antigravity-cloud": sha(VOICE_KEY) }) },
      { HUB_READ_KEYS: JSON.stringify({ "antigravity-cloud": sha(ASK_KEY) }) },
      { HUB_READ_KEYS: JSON.stringify({ "antigravity-cloud": sha(RECEIPT_KEY) }) },
    ];
    for (const override of badConfigs) {
      const { env } = setup(override);
      const tok = override.HUB_READ_KEYS && String(override.HUB_READ_KEYS).includes(sha(MASTER))
        ? MASTER
        : override.HUB_READ_KEYS && String(override.HUB_READ_KEYS).includes(sha(NEXT_MASTER))
          ? NEXT_MASTER
          : override.HUB_READ_KEYS && String(override.HUB_READ_KEYS).includes(sha(SEARCH_KEY))
            ? SEARCH_KEY
            : override.HUB_READ_KEYS && String(override.HUB_READ_KEYS).includes(sha(CHECKIN_KEY))
              ? CHECKIN_KEY
              : override.HUB_READ_KEYS && String(override.HUB_READ_KEYS).includes(sha(TEXT_KEY))
                ? TEXT_KEY
                : override.HUB_READ_KEYS && String(override.HUB_READ_KEYS).includes(sha(VOICE_KEY))
                  ? VOICE_KEY
                  : override.HUB_READ_KEYS && String(override.HUB_READ_KEYS).includes(sha(ASK_KEY))
                    ? ASK_KEY
                    : override.HUB_READ_KEYS && String(override.HUB_READ_KEYS).includes(sha(RECEIPT_KEY))
                      ? RECEIPT_KEY
                      : READ_KEY;
      assert.equal(await authenticateReadToken(req(tok), env), null, JSON.stringify(override));
    }
  });
});

describe("F2 scoped-token 403 clarity and MCP agent binding", () => {
  it("allows HUB_READ_KEYS on GET read routes and returns 403 token_scope_denied on all other routes", async () => {
    const { env } = setup();
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
    try {
      for (const route of ["/api/status", "/api/brief", "/api/incidents", "/api/estop", "/api/capabilities"]) {
        const res = await http(env, "GET", route, READ_KEY, undefined, { "x-edge-client-id": "pc-operator" });
        assert.equal(res.status, 200, `GET ${route}`);
      }
      for (const [method, route] of [
        ["POST", "/api/estop/stop"],
        ["POST", "/api/estop/go"],
        ["POST", "/api/inbox/enqueue"],
        ["GET", "/api/inbox"],
        ["POST", "/api/checkin"],
        ["GET", "/api/approvals"],
        ["POST", "/api/share/create"],
        ["GET", "/api/backups"],
        ["POST", "/api/pc-cmd/enqueue"],
        ["GET", "/mcp"],
      ] as const) {
        const res = await http(env, method, route, READ_KEY, method === "POST" ? {} : undefined, { "x-edge-client-id": "pc-operator" });
        assert.equal(res.status, 403, `${method} ${route}`);
        assert.deepEqual(res.json, {
          error: "token_scope_denied",
          scope: "hub_read",
          profile: "antigravity-cloud",
          allowed: [...READ_TOKEN_REST_ROUTES, "POST /mcp"],
        });
      }
    } finally {
      console.log = origLog;
    }
    const combinedLogs = logs.join("\n");
    assert.ok(!combinedLogs.includes(READ_KEY), "must never log raw read key");
    assert.ok(!combinedLogs.includes(sha(READ_KEY)), "must never log read key hash");
  });

  it("keeps unknown tokens and non-read scoped tokens at exact 401 on out-of-scope REST routes", async () => {
    const { env } = setup();
    const unknown = await http(env, "GET", "/api/capabilities", "fixture-unknown-token");
    assert.equal(unknown.status, 401);
    for (const tok of [SEARCH_KEY, CHECKIN_KEY, TEXT_KEY, VOICE_KEY, ASK_KEY]) {
      const res = await http(env, "GET", "/api/capabilities", tok);
      assert.equal(res.status, 401);
      assert.equal(res.text, unknown.text);
    }
    const writeCheck = await http(env, "POST", "/api/inbox/enqueue", CHECKIN_KEY, {});
    const writeUnknown = await http(env, "POST", "/api/inbox/enqueue", "fixture-unknown-token", {});
    assert.equal(writeCheck.status, 401);
    assert.equal(writeCheck.text, writeUnknown.text);
  });

  it("returns -32003 with structured token_scope_denied data for all scoped MCP tokens and enforces edge_checkin binding", async () => {
    const { env } = setup();

    // antigravity-cloud lists READ_TOKEN_TOOLS only, ignores spoofed header.
    const list = await mcpCall(env, READ_KEY, "tools/list", undefined, { "x-edge-client-id": "pc-operator" });
    assert.equal(list.status, 200);
    const readToolNames: string[] = list.json.result.tools.map((t: { name: string }) => t.name);
    assert.deepEqual(new Set(readToolNames), READ_TOKEN_TOOLS);
    for (const forbidden of FORBIDDEN_TOOLS) assert.ok(!readToolNames.includes(forbidden), forbidden);

    // Calling disallowed tools returns -32003 + structured token_scope_denied data.
    for (const tool of ["edge_inbox_enqueue", "edge_pc_cmd_enqueue", "edge_pc_readonly_cmd", "mail_outlook_search", "patient_lookup"]) {
      const denied = await mcpCall(env, READ_KEY, "tools/call", { name: tool, arguments: {} }, { "x-edge-client-id": "pc-operator" });
      assert.equal(denied.status, 200);
      assert.equal(denied.json.error.code, -32003, tool);
      assert.deepEqual(denied.json.error.data, {
        error: "token_scope_denied",
        profile: "antigravity-cloud",
        allowed: readToolNames,
      });
    }

    // searchOnly and checkinOnly tokens also emit structured token_scope_denied data.
    const searchDenied = await mcpCall(env, SEARCH_KEY, "tools/call", { name: "edge_status", arguments: {} });
    assert.equal(searchDenied.json.error.code, -32003);
    assert.deepEqual(searchDenied.json.error.data, {
      error: "token_scope_denied",
      profile: "antigravity-cloud-search",
      allowed: ["search_everywhere"],
    });

    const checkinDenied = await mcpCall(env, CHECKIN_KEY, "tools/call", { name: "edge_status", arguments: {} });
    assert.equal(checkinDenied.json.error.code, -32003);
    assert.deepEqual(checkinDenied.json.error.data, {
      error: "token_scope_denied",
      profile: "hermes-cloud",
      allowed: ["edge_checkin"],
    });

    // antigravity-cloud-search via HUB_READ_KEYS has no edge_checkin.
    const readSearchList = await mcpCall(env, READ_SEARCH_KEY, "tools/list");
    const readSearchNames: string[] = readSearchList.json.result.tools.map((t: { name: string }) => t.name);
    assert.ok(!readSearchNames.includes("edge_checkin"));
    assert.ok(readSearchNames.includes("search_everywhere"));
    const readSearchCheckin = await mcpCall(env, READ_SEARCH_KEY, "tools/call", { name: "edge_checkin", arguments: { status: "ok" } });
    assert.equal(readSearchCheckin.json.error.code, -32003);
    assert.deepEqual(readSearchCheckin.json.error.data, {
      error: "token_scope_denied",
      profile: "antigravity-cloud-search",
      allowed: readSearchNames,
    });

    // edge_checkin succeeds only for bound agent (or omitted agent), never spoofed.
    const okOmitted = await mcpCall(env, READ_KEY, "tools/call", { name: "edge_checkin", arguments: { status: "ok", interval_min: 15 } });
    assert.equal(okOmitted.json.error, undefined);
    assert.equal(JSON.parse(okOmitted.json.result.content[0].text).agent, "antigravity-cloud");

    const okRemote = await mcpCall(env, REMOTE_KEY, "tools/call", { name: "edge_checkin", arguments: { agent: "antigravity-remote", status: "ok" } });
    assert.equal(okRemote.json.error, undefined);
    assert.equal(JSON.parse(okRemote.json.result.content[0].text).agent, "antigravity-remote");

    const spoof = await mcpCall(env, READ_KEY, "tools/call", { name: "edge_checkin", arguments: { agent: "hermes-cloud", status: "ok" } });
    assert.equal(spoof.json.error.code, -32003);
    assert.match(spoof.json.error.message, /checkin_agent_mismatch/);

    const checkins = (await listCheckins(env, Date.now())) ?? [];
    assert.ok(checkins.some((c) => c.agent === "antigravity-cloud"));
    assert.ok(checkins.some((c) => c.agent === "antigravity-remote"));
    assert.ok(!checkins.some((c) => c.agent === "hermes-cloud"));
  });
});

describe("F4 /health minimal and authenticated GET /api/capabilities", () => {
  it("keeps GET/HEAD /health unauthenticated and minimal", async () => {
    const { env } = setup();
    const head = await http(env, "HEAD", "/health", null);
    assert.equal(head.status, 200);
    const get = await http(env, "GET", "/health", null);
    assert.equal(get.status, 200);
    assert.deepEqual(Object.keys(get.json).sort(), ["inboxDrainCompletedAt", "ok", "service"]);
    assert.equal(get.json.ok, true);
    assert.equal(get.json.service, "josh-edge-hub");
  });

  it("serves GET /api/capabilities to master and HUB_READ_KEYS bearers with live capability map", async () => {
    const { env } = setup();
    assert.equal((await http(env, "GET", "/api/capabilities", null)).status, 401);
    assert.equal((await http(env, "GET", "/api/capabilities", MASTER, undefined, {}, "hub.joshsimpson.me")).status, 404);

    // Seed a check-in via MCP to confirm live capability map reflects it.
    await mcpCall(env, CHECKIN_KEY, "tools/call", { name: "edge_checkin", arguments: { agent: "hermes-cloud", status: "ok", host: "hermes-cloud", interval_min: 15 } });

    const masterRes = await http(env, "GET", "/api/capabilities", MASTER, undefined, { "x-edge-client-id": "hermes-cloud" });
    assert.equal(masterRes.status, 200);
    assert.equal(masterRes.json.ok, true);
    assert.equal(masterRes.json.service, "josh-edge-hub");
    assert.equal(masterRes.json.auth_scope, "master");
    assert.equal(masterRes.json.profile, "hermes-cloud");
    assert.ok(masterRes.json.endpoints.includes("POST /api/inbox/enqueue"));
    assert.ok(Array.isArray(masterRes.json.capabilities.items));
    const mailCap = masterRes.json.capabilities.items.find((i: { id: string }) => i.id === "mail-read");
    assert.equal(mailCap.available, true);
    assert.equal(mailCap.route_to, "hermes-cloud");

    const readRes = await http(env, "GET", "/api/capabilities", READ_KEY, undefined, { "x-edge-client-id": "pc-operator" });
    assert.equal(readRes.status, 200);
    assert.equal(readRes.json.ok, true);
    assert.equal(readRes.json.service, "josh-edge-hub");
    assert.equal(readRes.json.auth_scope, "hub_read");
    assert.equal(readRes.json.profile, "antigravity-cloud");
    assert.deepEqual(readRes.json.endpoints, [...READ_TOKEN_REST_ROUTES, "POST /mcp"]);
    assert.equal(typeof readRes.json.capabilities.pc_asleep, "boolean");
    assert.equal(typeof readRes.json.capabilities.pc_known, "boolean");
  });
});
