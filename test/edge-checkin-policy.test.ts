import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import {
  CLIENT_TOOL_ALLOWLISTS,
  isToolAllowedForClient,
  resolveClientProfile,
} from "../src/clientPolicy.ts";
import { handleMcp } from "../src/mcp.ts";
import type { ClientProfileId, Env } from "../src/types.ts";

const HERMES_CHECKIN_BEARER = "c".repeat(36);
const DOT_CHECKIN_BEARER = "d".repeat(36);
const SEARCH_CHECKIN_BEARER = "k".repeat(36);
const DUP_CHECKIN_BEARER = "x".repeat(36);
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

const HEARTBEAT_PROFILES: ClientProfileId[] = [
  "hermes-cloud",
  "openclaw",
  "grok",
  "pc-operator",
  "hermes-local",
  "antigravity-local",
  "claude-local",
  "codex-local",
];

const DENIED_PROFILES: ClientProfileId[] = [
  "anonymous",
  "dot",
  "hermes-cloud-search",
  "openclaw-search",
  "grok-search",
  "dot-search",
];

function createCheckinEnv(): Env {
  const sqlite = new DatabaseSync(":memory:");
  const db = {
    prepare(sql: string) {
      const make = (bound: unknown[]) => ({
        async first() {
          return sqlite.prepare(sql).get(...bound) ?? null;
        },
        async all() {
          return { results: sqlite.prepare(sql).all(...bound) };
        },
        async run() {
          const res = sqlite.prepare(sql).run(...bound);
          return { meta: { changes: Number(res.changes ?? 0) } };
        },
      });
      return {
        bind(...args: unknown[]) {
          return make(args);
        },
        async first() {
          return make([]).first();
        },
        async all() {
          return make([]).all();
        },
        async run() {
          return make([]).run();
        },
      };
    },
    async batch(stmts: Array<{ run: () => Promise<unknown> }>) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
    async exec(sql: string) {
      sqlite.exec(sql);
      return { count: 0, duration: 0 };
    },
  };
  return {
    EDGE_HUB_TOKEN: "test-hub-token",
    EDGE_CLIENT_TOKENS: JSON.stringify({
      "hermes-cloud-search": "s".repeat(36),
    }),
    HUB_CHECKIN_KEYS: JSON.stringify({
      "hermes-cloud": sha256(HERMES_CHECKIN_BEARER),
      dot: sha256(DOT_CHECKIN_BEARER),
      "hermes-cloud-search": sha256(SEARCH_CHECKIN_BEARER),
    }),
    OPS_DB: db,
  } as unknown as Env;
}

async function callMcp(
  env: Env,
  token: string,
  clientHeader: string | undefined,
  method: string,
  params?: Record<string, unknown>,
) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    authorization: `Bearer ${token}`,
  };
  if (clientHeader !== undefined) headers["x-edge-client-id"] = clientHeader;
  const resp = await handleMcp(
    new Request("https://edge.example.test/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    env,
  );
  return {
    status: resp.status,
    json: (await resp.json()) as {
      result?: {
        tools?: Array<{ name: string }>;
        content?: Array<{ text: string }>;
        isError?: boolean;
      };
      error?: { code: number; message: string };
    },
  };
}

describe("edge_checkin client allowlist", () => {
  it("allows edge_checkin only for signed-in heartbeat agent profiles", () => {
    for (const profile of HEARTBEAT_PROFILES) {
      assert.equal(
        isToolAllowedForClient(profile, "edge_checkin"),
        true,
        `${profile} should be allowed edge_checkin`,
      );
      assert.equal(CLIENT_TOOL_ALLOWLISTS[profile].has("edge_checkin"), true, profile);
    }
    for (const profile of DENIED_PROFILES) {
      assert.equal(
        isToolAllowedForClient(profile, "edge_checkin"),
        false,
        `${profile} must be denied edge_checkin`,
      );
      assert.equal(CLIENT_TOOL_ALLOWLISTS[profile].has("edge_checkin"), false, profile);
    }
  });

  it("binds edge_checkin strictly to verified per-agent HUB_CHECKIN_KEYS bearers and refuses shared hub header spoofing", async () => {
    const env = createCheckinEnv();
    const args = { name: "edge_checkin", arguments: { agent: "hermes-cloud", status: "ok", interval_min: 15 } };

    // Shared hub token cannot list or invoke edge_checkin even with a heartbeat x-edge-client-id header.
    for (const hdr of [undefined, "hermes-cloud", "anonymous", "public-unlisted", "hermes-cloud-search"]) {
      const list = await callMcp(env, "test-hub-token", hdr, "tools/list");
      assert.equal(list.json.result?.tools?.some((t) => t.name === "edge_checkin"), false, String(hdr));
      const call = await callMcp(env, "test-hub-token", hdr, "tools/call", args);
      assert.equal(call.json.error?.code, -32003, String(hdr));
      assert.match(call.json.error?.message ?? "", /checkin_verified_token_required|client_tool_denied/, String(hdr));
    }

    // Search-only bearer spoofing heartbeat header is refused.
    const spoofedSearch = await callMcp(env, "s".repeat(36), "hermes-cloud", "tools/call", args);
    assert.equal(spoofedSearch.json.error?.code, -32003);
    assert.match(spoofedSearch.json.error?.message ?? "", /client_tool_denied/);

    // Non-heartbeat HUB_CHECKIN_KEYS entries (dot, search-only) cannot authenticate on /mcp.
    for (const badToken of [DOT_CHECKIN_BEARER, SEARCH_CHECKIN_BEARER]) {
      const res = await callMcp(env, badToken, "hermes-cloud", "tools/list");
      assert.equal(res.status, 401);
    }

    // Verified per-agent HUB_CHECKIN_KEYS bearer sees ONLY edge_checkin regardless of spoofed header.
    const okList = await callMcp(env, HERMES_CHECKIN_BEARER, "dot", "tools/list");
    assert.deepEqual(okList.json.result?.tools?.map((t) => t.name), ["edge_checkin"]);

    // Matching agent succeeds; omitted agent defaults to the verified bound agent.
    const okCall = await callMcp(env, HERMES_CHECKIN_BEARER, undefined, "tools/call", args);
    assert.equal(okCall.json.error, undefined);
    assert.notEqual(okCall.json.result?.isError, true);
    const parsed = JSON.parse(okCall.json.result!.content![0].text) as { ok: boolean; agent: string };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.agent, "hermes-cloud");

    const omittedCall = await callMcp(env, HERMES_CHECKIN_BEARER, "openclaw", "tools/call", {
      name: "edge_checkin",
      arguments: { status: "ok", interval_min: 15 },
    });
    assert.equal(omittedCall.json.error, undefined);
    const omittedParsed = JSON.parse(omittedCall.json.result!.content![0].text) as { ok: boolean; agent: string };
    assert.equal(omittedParsed.agent, "hermes-cloud");

    // Attempting to record a different agent name fails closed.
    const mismatchCall = await callMcp(env, HERMES_CHECKIN_BEARER, "hermes-cloud", "tools/call", {
      name: "edge_checkin",
      arguments: { agent: "openclaw", status: "ok", interval_min: 15 },
    });
    assert.equal(mismatchCall.json.error?.code, -32003);
    assert.match(mismatchCall.json.error?.message ?? "", /checkin_agent_mismatch/);

    // Check-in bearer cannot call any other MCP tool.
    const otherTool = await callMcp(env, HERMES_CHECKIN_BEARER, "hermes-cloud", "tools/call", {
      name: "edge_status",
      arguments: {},
    });
    assert.equal(otherTool.json.error?.code, -32003);
    assert.match(otherTool.json.error?.message ?? "", /client_tool_denied/);

    // Duplicate HUB_CHECKIN_KEYS hashes across two agents must fail closed on both tools/list and tools/call.
    const dupEnv = {
      ...env,
      HUB_CHECKIN_KEYS: JSON.stringify({
        "hermes-cloud": sha256(DUP_CHECKIN_BEARER),
        openclaw: sha256(DUP_CHECKIN_BEARER),
      }),
    } as unknown as Env;
    const dupList = await callMcp(dupEnv, DUP_CHECKIN_BEARER, "hermes-cloud", "tools/list");
    assert.equal(dupList.status, 401);
    const dupCall = await callMcp(dupEnv, DUP_CHECKIN_BEARER, "hermes-cloud", "tools/call", args);
    assert.equal(dupCall.status, 401);
  });

  it("accepts canonical registry agent aliases on /mcp edge_checkin and preserves profile tool bounds", async () => {
    const cases: Array<{
      alias: string;
      expectedProfile: ClientProfileId;
      token: string;
      localToolsAllowed: boolean;
    }> = [
      { alias: "codex", expectedProfile: "codex-local", token: "a".repeat(36), localToolsAllowed: true },
      { alias: "claude-cli", expectedProfile: "claude-local", token: "b".repeat(36), localToolsAllowed: true },
      { alias: "antigravity", expectedProfile: "antigravity-local", token: "e".repeat(36), localToolsAllowed: true },
      { alias: "grokbot", expectedProfile: "grok", token: "f".repeat(36), localToolsAllowed: false },
      { alias: "openclaw-local", expectedProfile: "openclaw", token: "g".repeat(36), localToolsAllowed: false },
    ];

    const baseEnv = createCheckinEnv();
    const env = {
      ...baseEnv,
      HUB_CHECKIN_KEYS: JSON.stringify(
        Object.fromEntries(cases.map((c) => [c.alias, sha256(c.token)])),
      ),
    } as unknown as Env;

    for (const c of cases) {
      const req = new Request("https://edge.example.test/mcp", {
        headers: { "x-edge-client-id": `  ${c.alias.toUpperCase()}  ` },
      });
      const resolved = resolveClientProfile(req);
      assert.equal(resolved, c.expectedProfile, `${c.alias} should resolve to ${c.expectedProfile}`);
      assert.equal(isToolAllowedForClient(resolved, "edge_checkin"), true, c.alias);
      assert.equal(isToolAllowedForClient(resolved, "edge_pc_cmd_enqueue"), c.localToolsAllowed, c.alias);
      assert.equal(isToolAllowedForClient(resolved, "patient_lookup"), c.localToolsAllowed, c.alias);

      // Per-agent HUB_CHECKIN_KEYS bearer sees only edge_checkin and records its exact canonical agent id.
      const list = await callMcp(env, c.token, "dot", "tools/list");
      assert.equal(list.status, 200, c.alias);
      assert.deepEqual(list.json.result?.tools?.map((t) => t.name), ["edge_checkin"], c.alias);

      const okCall = await callMcp(env, c.token, undefined, "tools/call", {
        name: "edge_checkin",
        arguments: { agent: c.alias, status: "ok", interval_min: 15 },
      });
      assert.equal(okCall.status, 200, c.alias);
      assert.equal(okCall.json.error, undefined, c.alias);
      assert.notEqual(okCall.json.result?.isError, true, c.alias);
      const parsed = JSON.parse(okCall.json.result!.content![0].text) as { ok: boolean; agent: string };
      assert.equal(parsed.ok, true, c.alias);
      assert.equal(parsed.agent, c.alias, c.alias);

      // Mismatched agent id and non-heartbeat tools remain denied.
      const mismatch = await callMcp(env, c.token, c.alias, "tools/call", {
        name: "edge_checkin",
        arguments: { agent: "hermes-cloud", status: "ok", interval_min: 15 },
      });
      assert.equal(mismatch.json.error?.code, -32003, c.alias);
      assert.match(mismatch.json.error?.message ?? "", /checkin_agent_mismatch/, c.alias);

      const otherTool = await callMcp(env, c.token, c.alias, "tools/call", {
        name: "edge_status",
        arguments: {},
      });
      assert.equal(otherTool.json.error?.code, -32003, c.alias);
      assert.match(otherTool.json.error?.message ?? "", /client_tool_denied/, c.alias);
    }

    // Shared hub token with openclaw-local or grokbot header still never gains local-only tools.
    for (const cloudAlias of ["openclaw-local", "grokbot"]) {
      const list = await callMcp(env, "test-hub-token", cloudAlias, "tools/list");
      const names = new Set(list.json.result?.tools?.map((t) => t.name) ?? []);
      assert.equal(names.has("edge_pc_cmd_enqueue"), false, cloudAlias);
      assert.equal(names.has("patient_lookup"), false, cloudAlias);
      assert.equal(names.has("search_everywhere"), true, cloudAlias);
      assert.equal(names.has("mail_outlook_search"), true, cloudAlias);
      assert.equal(names.has("edge_checkin"), false, cloudAlias);
    }
  });
});
