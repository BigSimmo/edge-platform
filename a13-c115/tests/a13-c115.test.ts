import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import controlWorker, {
  REGISTERED_TOOLS as CONTROL_TOOLS,
} from "../workers/mcp-control/src/index.ts";
import commsWorker, {
  REGISTERED_TOOLS as COMMS_TOOLS,
} from "../workers/mcp-comms/src/index.ts";
import brokerWorker, {
  REGISTERED_TOOLS as BROKER_TOOLS,
} from "../workers/mcp-broker/src/index.ts";
import {
  ALWAYS_DENIED_TOOLS,
  CLIENT_ALLOWLISTS,
  KNOWN_CLIENT_PROFILES,
  validateCfAccessJwtAssertion,
  type EdgeHubServiceBinding,
  type GuardEnv,
} from "../workers/shared/guard.ts";
import { fetchEdgeHubGet } from "../workers/shared/edge-client.ts";
import {
  collectRegisteredReadOnlyTools,
  evaluatePortalToolAccess,
  filterToolsForPortalClient,
  isHostBlocked,
  type PortalConfig,
  type Q75Manifest,
} from "../c115-portal/policy.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

const portalConfig = JSON.parse(
  readFileSync(path.join(ROOT_DIR, "c115-portal", "portal-config.json"), "utf8"),
) as PortalConfig;

const q75Manifest = JSON.parse(
  readFileSync(path.join(ROOT_DIR, "q75-manifest-entry.json"), "utf8"),
) as Q75Manifest;

function makeMockEdgeHub(
  routes: Record<
    string,
    { status?: number; body: unknown; assertRequest?: (req: Request) => void }
  >,
): { binding: EdgeHubServiceBinding; requests: Request[] } {
  const requests: Request[] = [];
  const binding: EdgeHubServiceBinding = {
    async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const req = input instanceof Request ? input : new Request(input, init);
      requests.push(req);
      assert.equal(req.method, "GET", `Expected GET, got ${req.method}`);
      const url = new URL(req.url);
      const entry = routes[url.pathname];
      if (!entry) {
        return Response.json({ error: "not_found" }, { status: 404 });
      }
      entry.assertRequest?.(req);
      return Response.json(entry.body, { status: entry.status ?? 200 });
    },
  };
  return { binding, requests };
}

const DEFAULT_MOCK_EDGE_HUB = makeMockEdgeHub({
  "/api/estop": {
    body: { ok: true, stopped: false, corrupt: false, expired: false, reason: null },
  },
  "/api/status": {
    body: {
      ok: true,
      inboxQueued: 2,
      inboxDelivered: 5,
      inboxAcked: 10,
      backupCount: 3,
      monitors: [
        {
          target: "crosswalk-relay",
          url: "https://openclaw-crosswalk-relay.joshsimpson.workers.dev",
          last_ok: 1,
          last_code: 200,
        },
      ],
      recentWebhooks: [
        { id: "wh_1", source: "crosswalk", event_type: "task", accepted: 1, reason: "ok" },
      ],
    },
  },
  "/api/monitor/deadman": { body: { ok: true, deadman: { ok: true, stale: false } } },
  "/api/webhooks/recent": {
    body: {
      ok: true,
      events: [{ id: "wh_1", source: "github", event_type: "workflow_run", accepted: 1 }],
    },
  },
  "/api/watchers": { body: { ok: true, watchers: [{ id: "tga", status: "unchanged" }] } },
  "/api/inbox": {
    body: {
      ok: true,
      items: [
        {
          id: "in_1",
          source: "api",
          title: "Test",
          target: "inbox",
          status: "queued",
          priority: "normal",
          attempts: 0,
        },
      ],
    },
  },
  "/api/webhooks/github-workflow-effects": {
    body: {
      ok: true,
      id: "wh_github_workflow_1_2_3_completed_failure",
      effects: [{ effect: "queue", status: "sent" }],
    },
  },
});

const BASE_ENV: GuardEnv = {
  EDGE_HUB_URL: "https://edge.joshsimpson.me",
  ACCESS_TEAM_DOMAIN: "young-star-3948.cloudflareaccess.com",
  READ_ONLY_MODE: "true",
  SERVICE_TOKEN_CLIENT_MAP: JSON.stringify({
    "dot.access": "dot",
    "hermes-cloud.access": "hermes-cloud",
    "openclaw.access": "openclaw",
    "grok.access": "grok",
    "pc-operator.access": "pc-operator",
  }),
  EDGE_HUB: DEFAULT_MOCK_EDGE_HUB.binding,
};

const WORKERS = [
  { name: "josh-mcp-control", worker: controlWorker, tools: CONTROL_TOOLS },
  { name: "josh-mcp-comms", worker: commsWorker, tools: COMMS_TOOLS },
  { name: "josh-mcp-broker", worker: brokerWorker, tools: BROKER_TOOLS },
] as const;

function toBase64Url(input: unknown): string {
  return Buffer.from(JSON.stringify(input), "utf8").toString("base64url");
}

function makeAccessJwt(
  payloadOverrides: Record<string, unknown> = {},
  headerOverrides: Record<string, unknown> = {},
): string {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT", kid: "test-kid", ...headerOverrides };
  const payload = {
    iss: "https://young-star-3948.cloudflareaccess.com",
    sub: "svc-token-subject-1",
    aud: ["test-aud-tag"],
    exp: now + 3600,
    iat: now - 10,
    ...payloadOverrides,
  };
  return `${toBase64Url(header)}.${toBase64Url(payload)}.c2lnbmF0dXJlLXN0dWI`;
}

function makeMcpCallRequest(
  toolName: string,
  opts: { token?: string | null; client?: string | null; accessClientId?: string | null } = {},
): Request {
  const headers = new Headers({ "content-type": "application/json" });
  if (opts.token !== null) {
    headers.set("Cf-Access-Jwt-Assertion", opts.token ?? makeAccessJwt());
  }
  if (opts.client !== undefined && opts.client !== null) {
    headers.set("X-Portal-Client", opts.client);
  }
  if (opts.accessClientId !== undefined && opts.accessClientId !== null) {
    headers.set("CF-Access-Client-Id", opts.accessClientId);
  }
  return new Request("https://mcp-control.joshsimpson.me/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: toolName, arguments: {} },
    }),
  });
}

function walkFiles(dir: string, exts: Set<string>): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (
      entry === "node_modules" ||
      entry === ".wrangler" ||
      entry === ".cloudflare" ||
      entry === ".git" ||
      entry === "package-lock.json"
    ) {
      continue;
    }
    const full = path.join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      results.push(...walkFiles(full, exts));
    } else if (exts.has(path.extname(entry).toLowerCase())) {
      results.push(full);
    }
  }
  return results;
}

describe("1. Fail-closed Cf-Access-Jwt-Assertion enforcement (401/403)", () => {
  it("allows GET /health without Access JWT and marks readOnly", async () => {
    for (const entry of WORKERS) {
      const res = await entry.worker.fetch(
        new Request("https://example.joshsimpson.me/health", { method: "GET" }),
        BASE_ENV,
        {} as ExecutionContext,
      );
      assert.equal(res.status, 200);
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.ok, true);
      assert.equal(body.service, entry.name);
      assert.equal(body.readOnly, true);
    }
  });

  it("rejects missing, empty, malformed, alg=none, HS256, expired, and untrusted-issuer JWTs across all 3 Workers", async () => {
    const now = Math.floor(Date.now() / 1000);
    const badTokens: Array<{ label: string; token: string | null; statuses: number[] }> = [
      { label: "missing header", token: null, statuses: [403] },
      { label: "whitespace header", token: "   ", statuses: [403] },
      { label: "non-JWT string", token: "invalid-token", statuses: [401] },
      { label: "two segments", token: "abc.def", statuses: [401] },
      { label: "invalid base64 JSON", token: "not_json.not_json.sig", statuses: [401] },
      { label: "alg=none", token: makeAccessJwt({}, { alg: "none" }), statuses: [401] },
      { label: "alg=HS256", token: makeAccessJwt({}, { alg: "HS256" }), statuses: [401] },
      { label: "expired exp", token: makeAccessJwt({ exp: now - 30 }), statuses: [401] },
      { label: "missing exp", token: makeAccessJwt({ exp: undefined }), statuses: [401] },
      { label: "future nbf", token: makeAccessJwt({ nbf: now + 600 }), statuses: [401] },
      {
        label: "missing subject/email/common_name",
        token: makeAccessJwt({ sub: undefined, email: undefined, common_name: undefined }),
        statuses: [401],
      },
      {
        label: "wrong issuer",
        token: makeAccessJwt({ iss: "https://attacker.example.com" }),
        statuses: [403],
      },
    ];

    for (const entry of WORKERS) {
      for (const tc of badTokens) {
        const headers = new Headers({ "content-type": "application/json" });
        if (tc.token !== null) {
          headers.set("Cf-Access-Jwt-Assertion", tc.token);
        }
        const req = new Request("https://example.joshsimpson.me/mcp", {
          method: "POST",
          headers,
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        });
        const res = await entry.worker.fetch(req, BASE_ENV, {} as ExecutionContext);
        assert.ok(
          tc.statuses.includes(res.status),
          `${entry.name} [${tc.label}] returned ${res.status}, expected ${tc.statuses.join("/")}`,
        );
      }
    }
  });

  it("accepts a valid structural RS256 Access JWT for tools/list", async () => {
    const valid = validateCfAccessJwtAssertion(
      makeAccessJwt({ common_name: "dot" }),
      BASE_ENV.ACCESS_TEAM_DOMAIN,
    );
    assert.equal(valid.ok, true);

    for (const entry of WORKERS) {
      const req = new Request("https://example.joshsimpson.me/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Cf-Access-Jwt-Assertion": makeAccessJwt({ common_name: "pc-operator.access" }),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      const res = await entry.worker.fetch(req, BASE_ENV, {} as ExecutionContext);
      assert.equal(res.status, 200);
      const data = (await res.json()) as {
        result: { tools: Array<{ name: string; annotations: Record<string, boolean> }> };
      };
      assert.equal(data.result.tools.length, 6);
      for (const tool of data.result.tools) {
        assert.equal(tool.annotations.readOnlyHint, true);
        assert.equal(tool.annotations.destructiveHint, false);
      }
    }
  });
});

describe("2. Per-client allow-list enforcement (dot, hermes-cloud, openclaw, grok, pc-operator)", () => {
  const allRegisteredTools = collectRegisteredReadOnlyTools(q75Manifest);

  it("keeps portal-config.json clientAllowlists synced 1:1 with workers/shared/guard.ts", () => {
    assert.deepEqual(
      Object.keys(portalConfig.clientAllowlists).sort(),
      [...KNOWN_CLIENT_PROFILES].sort(),
    );
    assert.deepEqual(portalConfig.clientAllowlists, CLIENT_ALLOWLISTS);
  });

  it("enforces exact per-client allow-lists across all 18 tools and fails closed on unknown clients", () => {
    const expectedCounts: Record<string, number> = {
      dot: 5,
      "hermes-cloud": 13,
      openclaw: 8,
      grok: 4,
      "pc-operator": 18,
    };

    for (const client of KNOWN_CLIENT_PROFILES) {
      const permitted = filterToolsForPortalClient(
        client,
        allRegisteredTools,
        portalConfig,
        q75Manifest,
      );
      assert.equal(
        permitted.length,
        expectedCounts[client],
        `Unexpected permitted tool count for ${client}`,
      );

      for (const tool of allRegisteredTools) {
        const res = evaluatePortalToolAccess(client, tool, portalConfig, q75Manifest);
        const allowList = portalConfig.clientAllowlists[client];
        const expectedAllow = allowList.includes("*") || allowList.includes(tool);
        assert.equal(res.allowed, expectedAllow, `${client} -> ${tool}`);
      }
    }

    assert.deepEqual(
      filterToolsForPortalClient("unknown-client", allRegisteredTools, portalConfig, q75Manifest),
      [],
    );
    assert.deepEqual(
      filterToolsForPortalClient("", allRegisteredTools, portalConfig, q75Manifest),
      [],
    );
  });

  it("enforces per-client allow-lists inside live Worker fetch() and fails closed on unmapped .access or null identity", async () => {
    // dot can call control_health (200) but not control_deadman_status (403)
    const dotAllowed = await controlWorker.fetch(
      makeMcpCallRequest("control_health", { token: makeAccessJwt({ common_name: "dot.access" }) }),
      BASE_ENV,
      {} as ExecutionContext,
    );
    assert.equal(dotAllowed.status, 200);

    const dotDenied = await controlWorker.fetch(
      makeMcpCallRequest("control_deadman_status", { token: makeAccessJwt({ common_name: "dot.access" }) }),
      BASE_ENV,
      {} as ExecutionContext,
    );
    assert.equal(dotDenied.status, 403);

    // grok can call comms_watcher_snapshots (200) and broker_q75_manifest_summary (200), but not comms_health (403)
    const grokCommsAllowed = await commsWorker.fetch(
      makeMcpCallRequest("comms_watcher_snapshots", { token: makeAccessJwt({ common_name: "grok.access" }) }),
      BASE_ENV,
      {} as ExecutionContext,
    );
    assert.equal(grokCommsAllowed.status, 200);

    const grokBrokerAllowed = await brokerWorker.fetch(
      makeMcpCallRequest("broker_q75_manifest_summary", { token: makeAccessJwt({ common_name: "grok.access" }) }),
      BASE_ENV,
      {} as ExecutionContext,
    );
    assert.equal(grokBrokerAllowed.status, 200);

    const grokDenied = await commsWorker.fetch(
      makeMcpCallRequest("comms_health", {
        token: makeAccessJwt({ common_name: "grok.access" }),
      }),
      BASE_ENV,
      {} as ExecutionContext,
    );
    assert.equal(grokDenied.status, 403);

    // hermes-cloud and openclaw enforcement
    const hermesAllowed = await brokerWorker.fetch(
      makeMcpCallRequest("broker_workflow_effect_status", {
        token: makeAccessJwt({ common_name: "hermes-cloud.access" }),
      }),
      BASE_ENV,
      {} as ExecutionContext,
    );
    assert.equal(hermesAllowed.status, 200);

    const openclawDenied = await brokerWorker.fetch(
      makeMcpCallRequest("broker_workflow_effect_status", {
        token: makeAccessJwt({ common_name: "openclaw.access" }),
      }),
      BASE_ENV,
      {} as ExecutionContext,
    );
    assert.equal(openclawDenied.status, 403);

    // pc-operator can call registered read-only tools across workers
    const pcAllowed = await commsWorker.fetch(
      makeMcpCallRequest("comms_draft_policy_status", {
        token: makeAccessJwt({ common_name: "pc-operator.access" }),
      }),
      BASE_ENV,
      {} as ExecutionContext,
    );
    assert.equal(pcAllowed.status, 200);

    // unknown client fails closed
    const unknownDenied = await controlWorker.fetch(
      makeMcpCallRequest("control_health", { token: makeAccessJwt({ common_name: "rogue-client.access" }) }),
      BASE_ENV,
      {} as ExecutionContext,
    );
    assert.equal(unknownDenied.status, 403);

    // Unresolved service token common_name ("<hex>.access") MUST fail closed (403 unknown_client_profile)
    const unmappedServiceTokenDenied = await controlWorker.fetch(
      makeMcpCallRequest("control_health", {
        token: makeAccessJwt({ common_name: "a1b2c3d4e5f6.access" }),
      }),
      BASE_ENV,
      {} as ExecutionContext,
    );
    assert.equal(unmappedServiceTokenDenied.status, 403);
    const unmappedBody = (await unmappedServiceTokenDenied.json()) as { error: string };
    assert.equal(unmappedBody.error, "unknown_client_profile");

    // Unresolved .access token cannot be spoofed via X-Portal-Client
    const unmappedSpoofDenied = await controlWorker.fetch(
      makeMcpCallRequest("control_health", {
        token: makeAccessJwt({ common_name: "a1b2c3d4e5f6.access" }),
        client: "pc-operator",
      }),
      BASE_ENV,
      {} as ExecutionContext,
    );
    assert.equal(unmappedSpoofDenied.status, 403);
    const unmappedSpoofBody = (await unmappedSpoofDenied.json()) as { error: string };
    assert.equal(unmappedSpoofBody.error, "unknown_client_profile");

    // Email JWT / null tokenProfile cannot be granted a profile via X-Portal-Client
    const emailJwtHeaderSpoof = await controlWorker.fetch(
      makeMcpCallRequest("control_health", {
        token: makeAccessJwt({ email: "user@example.com", sub: "user-1" }),
        client: "hermes-cloud",
      }),
      BASE_ENV,
      {} as ExecutionContext,
    );
    assert.equal(emailJwtHeaderSpoof.status, 403);
    const emailSpoofBody = (await emailJwtHeaderSpoof.json()) as { error: string };
    assert.equal(emailSpoofBody.error, "unknown_client_profile");

    // Missing resolved client identity (null) MUST fail closed (403 unknown_client_profile)
    const nullIdentityDenied = await controlWorker.fetch(
      makeMcpCallRequest("control_health", {
        token: makeAccessJwt({ sub: "svc-only-no-cn" }),
      }),
      BASE_ENV,
      {} as ExecutionContext,
    );
    assert.equal(nullIdentityDenied.status, 403);
    const nullBody = (await nullIdentityDenied.json()) as { error: string };
    assert.equal(nullBody.error, "unknown_client_profile");
  });
});

describe("3. Explicit denial of edge_pc_cmd_enqueue and patient_lookup across all profiles", () => {
  const deniedTools = ["edge_pc_cmd_enqueue", "patient_lookup"];
  const profilesToTest = [...KNOWN_CLIENT_PROFILES, "anonymous", ""];

  it("denies edge_pc_cmd_enqueue and patient_lookup in portal policy for every profile including pc-operator", () => {
    assert.ok(ALWAYS_DENIED_TOOLS.has("edge_pc_cmd_enqueue"));
    assert.ok(ALWAYS_DENIED_TOOLS.has("patient_lookup"));
    assert.deepEqual(
      (portalConfig.guardrails.deniedTools ?? []).slice().sort(),
      ["edge_pc_cmd_enqueue", "patient_lookup"],
    );

    for (const profile of profilesToTest) {
      for (const tool of deniedTools) {
        const decision = evaluatePortalToolAccess(profile, tool, portalConfig, q75Manifest);
        assert.equal(
          decision.allowed,
          false,
          `Expected denial for ${profile || "<empty>"} -> ${tool}`,
        );
        if (!decision.allowed) {
          assert.equal(decision.status, 403);
          assert.equal(decision.reason, "tool_explicitly_denied");
        }
      }
      const filtered = filterToolsForPortalClient(
        profile,
        ["control_health", ...deniedTools],
        portalConfig,
        q75Manifest,
      );
      assert.ok(!filtered.includes("edge_pc_cmd_enqueue"));
      assert.ok(!filtered.includes("patient_lookup"));
    }
  });

  it("denies edge_pc_cmd_enqueue and patient_lookup with HTTP 403 across all 3 Workers and all profiles", async () => {
    for (const entry of WORKERS) {
      for (const tool of deniedTools) {
        for (const profile of [...KNOWN_CLIENT_PROFILES, null]) {
          const res = await entry.worker.fetch(
            makeMcpCallRequest(tool, {
              token: profile ? makeAccessJwt({ common_name: `${profile}.access` }) : makeAccessJwt({ sub: "svc-only-no-cn" }),
            }),
            BASE_ENV,
            {} as ExecutionContext,
          );
          assert.equal(
            res.status,
            403,
            `${entry.name} allowed or non-403 for ${profile ?? "<none>"} -> ${tool}`,
          );
          const body = (await res.json()) as { error: string };
          assert.equal(
            body.error,
            profile === null ? "unknown_client_profile" : "tool_explicitly_denied",
          );
        }

        // Batch JSON-RPC array containing denied tool must also fail closed with 403
        const batchReq = new Request("https://mcp-control.joshsimpson.me/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "Cf-Access-Jwt-Assertion": makeAccessJwt({ common_name: "pc-operator.access" }),
          },
          body: JSON.stringify([
            { jsonrpc: "2.0", id: 1, method: "tools/list" },
            { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool } },
          ]),
        });
        const batchRes = await entry.worker.fetch(batchReq, BASE_ENV, {} as ExecutionContext);
        assert.equal(batchRes.status, 403);
        const batchBody = (await batchRes.json()) as { error: string };
        assert.equal(batchBody.error, "tool_explicitly_denied");
      }
    }
  });
});

describe("4. Zero deprecated McpAgent hits (C443)", () => {
  it("contains zero McpAgent usages in worker sources/configs and uses createMcpHandler", () => {
    const workerFiles = walkFiles(
      path.join(ROOT_DIR, "workers"),
      new Set([".ts", ".json", ".jsonc"]),
    );
    assert.ok(workerFiles.length >= 12);

    for (const file of workerFiles) {
      const content = readFileSync(file, "utf8");
      assert.equal(
        /\bMcpAgent\b/.test(content),
        false,
        `Deprecated McpAgent reference found in ${file}`,
      );
      assert.equal(
        /\bDurableObject\b/.test(content),
        false,
        `DurableObject reference found in ${file}`,
      );
    }

    for (const dir of ["mcp-control", "mcp-comms", "mcp-broker"]) {
      const src = readFileSync(
        path.join(ROOT_DIR, "workers", dir, "src", "index.ts"),
        "utf8",
      );
      assert.match(src, /import\s+\{\s*createMcpHandler\s*\}\s+from\s+"agents\/mcp"/);
    }

    assert.equal(q75Manifest.deprecatedMcpAgentUsed, false);
  });
});

describe("5. Zero Q79 / prescribing.tools / second-Supabase references", () => {
  it("contains zero Q79, prescribing.tools, or Supabase references in workers and active configs", () => {
    const forbiddenPattern = /Q79|prescribing\.tools|supabase/i;
    const workerFiles = walkFiles(
      path.join(ROOT_DIR, "workers"),
      new Set([".ts", ".json", ".jsonc"]),
    );
    for (const file of workerFiles) {
      const content = readFileSync(file, "utf8");
      assert.equal(
        forbiddenPattern.test(content),
        false,
        `Forbidden Q79/prescribing.tools/Supabase reference in ${file}`,
      );
    }

    const portalActiveSurface = JSON.stringify({
      portalId: portalConfig.portalId,
      plannedPortalUrl: portalConfig.plannedPortalUrl,
      authPolicy: portalConfig.authPolicy,
      upstreams: portalConfig.upstreams,
      clientAllowlists: portalConfig.clientAllowlists,
    });
    assert.equal(forbiddenPattern.test(portalActiveSurface), false);

    const manifestActiveSurface = JSON.stringify({
      servers: q75Manifest.servers,
      excludedPcOnlyServers: q75Manifest.excludedPcOnlyServers,
    });
    assert.equal(forbiddenPattern.test(manifestActiveSurface), false);
  });

  it("blocks prescribing.tools hosts via portal guardrails without probing", () => {
    assert.equal(isHostBlocked("prescribing.tools", portalConfig), true);
    assert.equal(isHostBlocked("www.prescribing.tools", portalConfig), true);
    assert.equal(isHostBlocked("https://api.prescribing.tools/health", portalConfig), true);
    assert.equal(isHostBlocked("https://mcp-control.joshsimpson.me/mcp", portalConfig), false);
  });
});

describe("6. Config JSON, Q75 manifest consistency, and TypeScript syntax/type validation", () => {
  it("parses all JSON configs cleanly and enforces $0 fail-closed read-only invariants", () => {
    const jsonFiles = walkFiles(ROOT_DIR, new Set([".json"]));
    assert.ok(jsonFiles.length >= 9);
    for (const file of jsonFiles) {
      assert.doesNotThrow(() => JSON.parse(readFileSync(file, "utf8")), `Invalid JSON: ${file}`);
    }

    // Confirm cf v0.15.0 project convention: cloudflare.config.ts present, zero wrangler.jsonc
    const wranglerFiles = walkFiles(ROOT_DIR, new Set([".jsonc"]));
    assert.equal(wranglerFiles.length, 0);

    assert.equal(portalConfig.authPolicy.requireCloudflareAccess, true);
    assert.equal(portalConfig.authPolicy.allowUnauthenticated, false);
    assert.equal(portalConfig.authPolicy.unauthenticatedStatus, 403);
    assert.equal(portalConfig.guardrails.readOnlyByDefault, true);
    assert.equal(portalConfig.guardrails.phiAllowed, false);
    assert.equal(portalConfig.guardrails.waHealthMailAllowed, false);
    assert.equal(portalConfig.guardrails.b3DocsAllowed, false);

    const manifestTools = collectRegisteredReadOnlyTools(q75Manifest);
    const workerTools = [...CONTROL_TOOLS, ...COMMS_TOOLS, ...BROKER_TOOLS];
    assert.deepEqual(workerTools, manifestTools);
    assert.equal(manifestTools.length, 18);

    for (const dir of ["mcp-control", "mcp-comms", "mcp-broker"]) {
      const cfConfig = readFileSync(
        path.join(ROOT_DIR, "workers", dir, "cloudflare.config.ts"),
        "utf8",
      );
      assert.match(cfConfig, /workersDev:\s*false/);
      assert.match(cfConfig, /READ_ONLY_MODE:\s*bindings\.text\("true"\)/);
    }
  });

  it("validates TypeScript syntax and strict typechecking across all .ts files", () => {
    const tsFiles = walkFiles(ROOT_DIR, new Set([".ts"]));
    assert.ok(tsFiles.length >= 9);

    const ambientDecls = `
      declare module "agents/mcp" {
        export function createMcpHandler(server: unknown): (req: Request, env: unknown, ctx: ExecutionContext) => Promise<Response>;
      }
      declare module "zod" {
        export interface ZodType<T = unknown> {
          _output: T;
          optional(): ZodType<T | undefined>;
          default(v: T): ZodType<T>;
          int(): ZodType<T>;
          min(n: number): ZodType<T>;
          max(n: number): ZodType<T>;
          regex(r: RegExp): ZodType<T>;
        }
        export const z: {
          boolean(): ZodType<boolean>;
          number(): ZodType<number>;
          string(): ZodType<string>;
        };
      }
      declare module "@modelcontextprotocol/sdk/server/mcp.js" {
        import type { ZodType } from "zod";
        type ShapeOutput<S extends Record<string, ZodType<any>>> = {
          [K in keyof S]: S[K]["_output"];
        };
        export class McpServer {
          constructor(info: { name: string; version: string });
          tool(
            name: string,
            description: string,
            annotations: Record<string, unknown>,
            handler: () => Promise<unknown>,
          ): void;
          tool<S extends Record<string, ZodType<any>>>(
            name: string,
            description: string,
            schema: S,
            annotations: Record<string, unknown>,
            handler: (args: ShapeOutput<S>) => Promise<unknown>,
          ): void;
        }
      }
      declare module "cf/config" {
        export const bindings: {
          text(value: string): unknown;
          secret(): unknown;
          worker(opts: { worker: string }): unknown;
        };
        export function defineConfig(config: unknown): unknown;
      }
      interface ExecutionContext {
        waitUntil(promise: Promise<unknown>): void;
        passThroughOnException(): void;
      }
    `;

    const ambientFile = path.join(ROOT_DIR, "__ambient_test_types__.d.ts");
    const compilerOptions: ts.CompilerOptions = {
      types: ["node", "@cloudflare/workers-types"],
      lib: ["lib.es2023.d.ts"],
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      strict: true,
      noEmit: true,
      allowImportingTsExtensions: true,
      skipLibCheck: true,
    };
    const host = ts.createCompilerHost(compilerOptions);
    const origGetSourceFile = host.getSourceFile.bind(host);
    const origFileExists = host.fileExists.bind(host);
    host.fileExists = (fileName: string) =>
      path.resolve(fileName) === ambientFile || origFileExists(fileName);
    host.getSourceFile = (fileName: string, languageVersion: ts.ScriptTarget) => {
      if (path.resolve(fileName) === ambientFile) {
        return ts.createSourceFile(fileName, ambientDecls, languageVersion);
      }
      return origGetSourceFile(fileName, languageVersion);
    };

    const program = ts.createProgram([ambientFile, ...tsFiles], compilerOptions, host);

    const syntaxDiagnostics = tsFiles.flatMap((file) => {
      const sf = program.getSourceFile(file);
      return sf ? program.getSyntacticDiagnostics(sf) : [];
    });
    assert.equal(
      syntaxDiagnostics.length,
      0,
      syntaxDiagnostics
        .map((d: ts.Diagnostic) => ts.flattenDiagnosticMessageText(d.messageText, "\n"))
        .join("\n"),
    );

    const diagnostics = ts
      .getPreEmitDiagnostics(program)
      .filter((d: ts.Diagnostic) => !d.file || !d.file.fileName.includes("node_modules"))
      .filter((d: ts.Diagnostic) => {
        const msg = ts.flattenDiagnosticMessageText(d.messageText, "\n");
        return (
          !msg.includes("Cannot find module 'node:") &&
          !msg.includes("Cannot find name 'node:") &&
          !msg.includes("Cannot find module 'typescript'") &&
          !msg.includes("Cannot find name 'Buffer'")
        );
      });

    if (diagnostics.length > 0) {
      const formatted = diagnostics
        .map((d: ts.Diagnostic) => {
          const msg = ts.flattenDiagnosticMessageText(d.messageText, "\n");
          return d.file ? `${path.relative(ROOT_DIR, d.file.fileName)}: ${msg}` : msg;
        })
        .join("\n");
      assert.fail(`TypeScript diagnostics found:\n${formatted}`);
    }
  });
});

describe("7. L2-24 SERVICE_TOKEN_CLIENT_MAP, conflict fail-closed, and tools/list filtering", () => {
  const tokenMapEnv: GuardEnv = {
    ...BASE_ENV,
    SERVICE_TOKEN_CLIENT_MAP: JSON.stringify({
      "tok-dot-111.access": "dot",
      "tok-grok-222.access": "grok",
      "tok-hermes-333.access": "hermes-cloud",
      "tok-openclaw-444.access": "openclaw",
      "tok-pc-555.access": "pc-operator",
    }),
  };

  it("maps claims.common_name and CF-Access-Client-Id via SERVICE_TOKEN_CLIENT_MAP and filters tools/list per client", async () => {
    const dotListControl = await controlWorker.fetch(
      new Request("https://mcp-control.joshsimpson.me/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Cf-Access-Jwt-Assertion": makeAccessJwt({ common_name: "tok-dot-111.access" }),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      tokenMapEnv,
      {} as ExecutionContext,
    );
    assert.equal(dotListControl.status, 200);
    const dotListData = (await dotListControl.json()) as {
      result: { tools: Array<{ name: string }> };
    };
    assert.deepEqual(
      dotListData.result.tools.map((t) => t.name),
      ["control_health", "control_estop_status", "control_monitor_summary"],
    );

    const dotDeniedDeadman = await controlWorker.fetch(
      makeMcpCallRequest("control_deadman_status", {
        token: makeAccessJwt({ common_name: "tok-dot-111.access" }),
      }),
      tokenMapEnv,
      {} as ExecutionContext,
    );
    assert.equal(dotDeniedDeadman.status, 403);

    const grokListComms = await commsWorker.fetch(
      new Request("https://mcp-comms.joshsimpson.me/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Cf-Access-Jwt-Assertion": makeAccessJwt({ sub: "svc-grok" }),
          "CF-Access-Client-Id": "tok-grok-222.access",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      }),
      tokenMapEnv,
      {} as ExecutionContext,
    );
    assert.equal(grokListComms.status, 200);
    const grokCommsData = (await grokListComms.json()) as {
      result: { tools: Array<{ name: string }> };
    };
    assert.deepEqual(
      grokCommsData.result.tools.map((t) => t.name),
      ["comms_watcher_snapshots"],
    );

    const grokListBroker = await brokerWorker.fetch(
      new Request("https://mcp-broker.joshsimpson.me/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Cf-Access-Jwt-Assertion": makeAccessJwt({ common_name: "tok-grok-222.access" }),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
      }),
      tokenMapEnv,
      {} as ExecutionContext,
    );
    assert.equal(grokListBroker.status, 200);
    const grokBrokerData = (await grokListBroker.json()) as {
      result: { tools: Array<{ name: string }> };
    };
    assert.deepEqual(
      grokBrokerData.result.tools.map((t) => t.name),
      ["broker_q75_manifest_summary"],
    );
  });

  it("fails closed 403 when token identity and X-Portal-Client or CF-Access-Client-Id conflict, or map is invalid", async () => {
    const headerConflict = await controlWorker.fetch(
      makeMcpCallRequest("control_health", {
        token: makeAccessJwt({ common_name: "tok-dot-111.access" }),
        client: "pc-operator",
      }),
      tokenMapEnv,
      {} as ExecutionContext,
    );
    assert.equal(headerConflict.status, 403);
    const conflictBody = (await headerConflict.json()) as { error: string };
    assert.equal(conflictBody.error, "client_identity_conflict");

    const matchingHeader = await controlWorker.fetch(
      makeMcpCallRequest("control_health", {
        token: makeAccessJwt({ common_name: "tok-dot-111.access" }),
        client: "dot",
      }),
      tokenMapEnv,
      {} as ExecutionContext,
    );
    assert.equal(matchingHeader.status, 200);

    const tokenMismatch = await controlWorker.fetch(
      new Request("https://mcp-control.joshsimpson.me/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Cf-Access-Jwt-Assertion": makeAccessJwt({ common_name: "tok-dot-111.access" }),
          "CF-Access-Client-Id": "tok-grok-222.access",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      tokenMapEnv,
      {} as ExecutionContext,
    );
    assert.equal(tokenMismatch.status, 403);

    const badMapRes = await controlWorker.fetch(
      makeMcpCallRequest("control_health", {
        token: makeAccessJwt({ common_name: "tok-dot-111.access" }),
      }),
      { ...BASE_ENV, SERVICE_TOKEN_CLIENT_MAP: "{not-json" },
      {} as ExecutionContext,
    );
    assert.equal(badMapRes.status, 403);
  });

  it("never falls back to X-Portal-Client / X-Edge-Client-Id when tokenProfile is null, and enforces strict token/header match", async () => {
    // (a1) Email JWT + X-Portal-Client: hermes-cloud -> 403 unknown_client_profile
    const emailWithPortalHeader = await controlWorker.fetch(
      makeMcpCallRequest("control_health", {
        token: makeAccessJwt({ email: "josh@example.com", sub: "user-email-1" }),
        client: "hermes-cloud",
      }),
      tokenMapEnv,
      {} as ExecutionContext,
    );
    assert.equal(emailWithPortalHeader.status, 403);
    assert.equal(
      ((await emailWithPortalHeader.json()) as { error: string }).error,
      "unknown_client_profile",
    );

    // (a2) Email JWT + X-Edge-Client-Id: hermes-cloud -> 403 unknown_client_profile
    const emailWithEdgeHeader = await controlWorker.fetch(
      new Request("https://mcp-control.joshsimpson.me/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Cf-Access-Jwt-Assertion": makeAccessJwt({ email: "josh@example.com", sub: "user-email-2" }),
          "X-Edge-Client-Id": "hermes-cloud",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "control_health", arguments: {} },
        }),
      }),
      tokenMapEnv,
      {} as ExecutionContext,
    );
    assert.equal(emailWithEdgeHeader.status, 403);
    assert.equal(
      ((await emailWithEdgeHeader.json()) as { error: string }).error,
      "unknown_client_profile",
    );

    // (a3) Unmapped .access service token + X-Portal-Client: hermes-cloud -> 403 unknown_client_profile
    const unmappedTokenWithHeader = await controlWorker.fetch(
      makeMcpCallRequest("control_health", {
        token: makeAccessJwt({ common_name: "unmapped-token-999.access" }),
        client: "hermes-cloud",
      }),
      tokenMapEnv,
      {} as ExecutionContext,
    );
    assert.equal(unmappedTokenWithHeader.status, 403);
    assert.equal(
      ((await unmappedTokenWithHeader.json()) as { error: string }).error,
      "unknown_client_profile",
    );

    // (b) Mapped service token + matching X-Portal-Client -> 200
    const mappedMatch = await controlWorker.fetch(
      makeMcpCallRequest("control_health", {
        token: makeAccessJwt({ common_name: "tok-hermes-333.access" }),
        client: "hermes-cloud",
      }),
      tokenMapEnv,
      {} as ExecutionContext,
    );
    assert.equal(mappedMatch.status, 200);

    // (c) Mapped service token + mismatched X-Portal-Client -> 403 client_identity_conflict
    const mappedMismatch = await controlWorker.fetch(
      makeMcpCallRequest("control_health", {
        token: makeAccessJwt({ common_name: "tok-hermes-333.access" }),
        client: "pc-operator",
      }),
      tokenMapEnv,
      {} as ExecutionContext,
    );
    assert.equal(mappedMismatch.status, 403);
    assert.equal(
      ((await mappedMismatch.json()) as { error: string }).error,
      "client_identity_conflict",
    );
  });
});

describe("8. L2-23 Real read-only Edge Hub bindings, scrubbing, and fail-closed errors", () => {
  it("contains zero read_only_scaffold hits and zero committed secrets across a13-c115/", () => {
    const allFiles = walkFiles(ROOT_DIR, new Set([".ts", ".json", ".md", ".mjs"]));
    const secretPattern =
      /(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}|pcp_[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{30,}|ops?_[A-Za-z0-9_-]{20,})/;
    for (const file of allFiles) {
      const content = readFileSync(file, "utf8");
      if (!file.endsWith("a13-c115.test.ts")) {
        assert.equal(
          /read_only_scaffold/.test(content),
          false,
          `Found read_only_scaffold in ${file}`,
        );
      }
      assert.equal(
        secretPattern.test(content),
        false,
        `Potential secret pattern found in ${file}`,
      );
    }
  });

  it("calls live Edge Hub GET routes across control, comms, and broker with Access headers and scrubs responses", async () => {
    const seenHeaders: Array<{ url: string; id: string | null; secret: string | null }> = [];
    const syntheticPat = ["ghp", "1234567890abcdefghij123456"].join("_");
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const req = input instanceof Request ? input : new Request(input, init);
      assert.equal(req.method, "GET");
      seenHeaders.push({
        url: req.url,
        id: req.headers.get("CF-Access-Client-Id"),
        secret: req.headers.get("CF-Access-Client-Secret"),
      });
      const u = new URL(req.url);
      if (u.pathname === "/api/estop") {
        return Response.json({
          ok: true,
          stopped: true,
          corrupt: false,
          reason: `test_stop ${syntheticPat}`,
          api_token: "should_redact",
        });
      }
      if (u.pathname === "/api/webhooks/recent") {
        return Response.json({
          ok: true,
          events: [
            {
              id: "wh_99",
              source: "github",
              event_type: "workflow",
              accepted: 1,
              summary: "UMRN A1234567 note",
            },
          ],
        });
      }
      if (u.pathname === "/api/inbox") {
        return Response.json({
          ok: true,
          items: [
            {
              id: "item_1",
              created_at: "2026-12-08T00:00:00Z",
              source: "api",
              title: "Ping",
              target: "inbox",
              status: "queued",
              priority: "normal",
              attempts: 0,
            },
          ],
        });
      }
      return Response.json({ ok: true });
    }) as typeof fetch;

    try {
      const httpsEnv: GuardEnv = {
        EDGE_HUB_URL: "https://edge.joshsimpson.me",
        ACCESS_TEAM_DOMAIN: "young-star-3948.cloudflareaccess.com",
        READ_ONLY_MODE: "true",
        SERVICE_TOKEN_CLIENT_MAP: BASE_ENV.SERVICE_TOKEN_CLIENT_MAP,
        EDGE_HUB_CF_CLIENT_ID: "edge-client-id.access",
        EDGE_HUB_CF_CLIENT_SECRET: "edge-client-secret-value",
      };

      const estopRes = await controlWorker.fetch(
        makeMcpCallRequest("control_estop_status", {
          token: makeAccessJwt({ common_name: "pc-operator.access" }),
        }),
        httpsEnv,
        {} as ExecutionContext,
      );
      assert.equal(estopRes.status, 200);
      const estopRpc = (await estopRes.json()) as {
        result: { isError?: boolean; content: Array<{ text: string }> };
      };
      assert.notEqual(estopRpc.result.isError, true);
      const estopText = estopRpc.result.content[0].text;
      assert.ok(!estopText.includes(syntheticPat), "Secret pattern must be scrubbed");
      const estopPayload = JSON.parse(estopText) as Record<string, unknown>;
      assert.equal(estopPayload.stopped, true);
      assert.equal(estopPayload.source, "/api/estop");

      const webhooksRes = await commsWorker.fetch(
        makeMcpCallRequest("comms_recent_webhooks", {
          token: makeAccessJwt({ common_name: "pc-operator.access" }),
        }),
        httpsEnv,
        {} as ExecutionContext,
      );
      assert.equal(webhooksRes.status, 200);
      const webhooksRpc = (await webhooksRes.json()) as {
        result: { content: Array<{ text: string }> };
      };
      const webhooksText = webhooksRpc.result.content[0].text;
      assert.ok(!webhooksText.includes("A1234567"), "UMRN must be scrubbed");

      const inboxRes = await brokerWorker.fetch(
        makeMcpCallRequest("broker_queue_backlog_summary", {
          token: makeAccessJwt({ common_name: "pc-operator.access" }),
        }),
        httpsEnv,
        {} as ExecutionContext,
      );
      assert.equal(inboxRes.status, 200);
      const inboxRpc = (await inboxRes.json()) as {
        result: { content: Array<{ text: string }> };
      };
      const inboxPayload = JSON.parse(inboxRpc.result.content[0].text) as { totalItems: number };
      assert.equal(inboxPayload.totalItems, 1);

      assert.equal(seenHeaders.length, 3);
      for (const h of seenHeaders) {
        assert.equal(h.id, "edge-client-id.access");
        assert.equal(h.secret, "edge-client-secret-value");
      }

      // Exercise remaining Edge Hub GET tools via Service Binding
      const deadmanRes = await controlWorker.fetch(
        makeMcpCallRequest("control_deadman_status", {
          token: makeAccessJwt({ common_name: "pc-operator.access" }),
        }),
        BASE_ENV,
        {} as ExecutionContext,
      );
      const deadmanRpc = (await deadmanRes.json()) as {
        result: { isError?: boolean; content: Array<{ text: string }> };
      };
      assert.notEqual(deadmanRpc.result.isError, true);
      assert.equal(JSON.parse(deadmanRpc.result.content[0].text).source, "/api/monitor/deadman");

      const watchersRes = await commsWorker.fetch(
        makeMcpCallRequest("comms_watcher_snapshots", {
          token: makeAccessJwt({ common_name: "grok.access" }),
        }),
        BASE_ENV,
        {} as ExecutionContext,
      );
      const watchersRpc = (await watchersRes.json()) as {
        result: { isError?: boolean; content: Array<{ text: string }> };
      };
      assert.notEqual(watchersRpc.result.isError, true);
      assert.equal(JSON.parse(watchersRpc.result.content[0].text).count, 1);

      const crosswalkRes = await commsWorker.fetch(
        makeMcpCallRequest("comms_crosswalk_status", {
          token: makeAccessJwt({ common_name: "openclaw.access" }),
        }),
        BASE_ENV,
        {} as ExecutionContext,
      );
      const crosswalkRpc = (await crosswalkRes.json()) as {
        result: { isError?: boolean; content: Array<{ text: string }> };
      };
      assert.notEqual(crosswalkRpc.result.isError, true);
      assert.equal(
        JSON.parse(crosswalkRpc.result.content[0].text).monitor.target,
        "crosswalk-relay",
      );

      const workflowRes = await brokerWorker.fetch(
        new Request("https://mcp-broker.joshsimpson.me/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "Cf-Access-Jwt-Assertion": makeAccessJwt({ common_name: "hermes-cloud.access" }),
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 9,
            method: "tools/call",
            params: {
              name: "broker_workflow_effect_status",
              arguments: { workflowId: "wh_github_workflow_1_2_3_completed_failure" },
            },
          }),
        }),
        BASE_ENV,
        {} as ExecutionContext,
      );
      const workflowRpc = (await workflowRes.json()) as {
        result: { isError?: boolean; content: Array<{ text: string }> };
      };
      assert.notEqual(workflowRpc.result.isError, true);
      assert.equal(JSON.parse(workflowRpc.result.content[0].text).effects.length, 1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("fails closed with structured 502/503 on upstream 500, missing auth, non-GET, unallowlisted paths, and split PHI", async () => {
    const failingHub = makeMockEdgeHub({
      "/api/estop": { status: 500, body: { error: "internal_failure" } },
      "/api/status": {
        status: 200,
        body: {
          ok: true,
          monitors: [],
          patient_name: "Jane Citizen",
          meta: { dob: "01/02/1980" },
        },
      },
    });

    const failEnv: GuardEnv = {
      ...BASE_ENV,
      EDGE_HUB: failingHub.binding,
    };

    const err500Res = await controlWorker.fetch(
      makeMcpCallRequest("control_estop_status", {
        token: makeAccessJwt({ common_name: "pc-operator.access" }),
      }),
      failEnv,
      {} as ExecutionContext,
    );
    assert.equal(err500Res.status, 200);
    const err500Rpc = (await err500Res.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    assert.equal(err500Rpc.result.isError, true);
    const err500Payload = JSON.parse(err500Rpc.result.content[0].text) as {
      ok: boolean;
      status: number;
      upstreamStatus: number;
    };
    assert.equal(err500Payload.ok, false);
    assert.equal(err500Payload.status, 502);
    assert.equal(err500Payload.upstreamStatus, 500);

    const phiRes = await controlWorker.fetch(
      makeMcpCallRequest("control_monitor_summary", {
        token: makeAccessJwt({ common_name: "pc-operator.access" }),
      }),
      failEnv,
      {} as ExecutionContext,
    );
    const phiRpc = (await phiRes.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    assert.equal(phiRpc.result.isError, true);
    const phiPayload = JSON.parse(phiRpc.result.content[0].text) as {
      error: string;
      status: number;
    };
    assert.equal(phiPayload.status, 502);
    assert.equal(phiPayload.error, "phi_redaction_blocked");

    const nonGet = await fetchEdgeHubGet(failEnv, "/api/estop", undefined, { method: "POST" });
    assert.equal(nonGet.ok, false);
    if (!nonGet.ok) assert.equal(nonGet.status, 502);

    const badRoute = await fetchEdgeHubGet(failEnv, "/api/estop/stop");
    assert.equal(badRoute.ok, false);
    if (!badRoute.ok) assert.equal(badRoute.status, 502);

    const noAuth = await fetchEdgeHubGet(
      {
        EDGE_HUB_URL: "https://edge.joshsimpson.me",
        ACCESS_TEAM_DOMAIN: "young-star-3948.cloudflareaccess.com",
        READ_ONLY_MODE: "true",
      },
      "/api/estop",
    );
    assert.equal(noAuth.ok, false);
    if (!noAuth.ok) {
      assert.equal(noAuth.status, 503);
      assert.equal(noAuth.error, "edge_hub_auth_not_configured");
    }
  });
});

it("bounds body consumption after headers and withholds upstream error text", async () => {
  const responseEnv = (response: Response) => ({
    ...BASE_ENV, EDGE_HUB: { fetch: async () => response },
  });
  const stalled = await fetchEdgeHubGet(responseEnv(new Response(new ReadableStream())), "/api/estop", undefined, { timeoutMs: 25 });
  assert.equal(stalled.ok, false);
  if (!stalled.ok) assert.equal(stalled.error, "edge_hub_timeout");
  const refused = await fetchEdgeHubGet(responseEnv(new Response("private example", { status: 500 })), "/api/estop");
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.detail, "Edge Hub returned HTTP 500");

  // Declared Content-Length over 1 MiB fails closed with edge_hub_response_too_large
  const tooLargeHeader = await fetchEdgeHubGet(
    responseEnv(new Response("{}", { status: 200, headers: { "content-length": String(1_048_577) } })),
    "/api/estop",
  );
  assert.equal(tooLargeHeader.ok, false);
  if (!tooLargeHeader.ok) {
    assert.equal(tooLargeHeader.status, 502);
    assert.equal(tooLargeHeader.error, "edge_hub_response_too_large");
  }

  // Streamed body over 1 MiB without Content-Length also fails closed
  const oversized = JSON.stringify({ ok: true, pad: "x".repeat(1_048_600) });
  const tooLargeStream = await fetchEdgeHubGet(responseEnv(new Response(oversized, { status: 200 })), "/api/estop");
  assert.equal(tooLargeStream.ok, false);
  if (!tooLargeStream.ok) {
    assert.equal(tooLargeStream.status, 502);
    assert.equal(tooLargeStream.error, "edge_hub_response_too_large");
  }

  // Timeout cancels the stream reader and absorbs a rejecting cancel() without leaking.
  let cancelledOnTimeout = false;
  const cancellingStream = new ReadableStream({
    cancel() {
      cancelledOnTimeout = true;
      return Promise.reject(new Error("cancel_failed"));
    },
  });
  const timeoutCancelRes = await fetchEdgeHubGet(responseEnv(new Response(cancellingStream)), "/api/estop", undefined, { timeoutMs: 25 });
  assert.equal(timeoutCancelRes.ok, false);
  if (!timeoutCancelRes.ok) assert.equal(timeoutCancelRes.error, "edge_hub_timeout");
  assert.equal(cancelledOnTimeout, true);

  // AbortError from reader.read() cancels the reader before releasing its lock.
  const events: string[] = [];
  const abortBody = {
    getReader() {
      return {
        read: async () => { throw new DOMException("aborted", "AbortError"); },
        cancel: async () => { events.push("cancel"); throw new Error("cancel_failed"); },
        releaseLock: () => { events.push("release"); },
      };
    },
  };
  const abortRes = await fetchEdgeHubGet(
    responseEnv({ ok: true, status: 200, headers: new Headers(), body: abortBody } as unknown as Response),
    "/api/estop",
  );
  assert.equal(abortRes.ok, false);
  if (!abortRes.ok) assert.equal(abortRes.error, "edge_hub_invalid_json");
  assert.deepEqual(events, ["cancel", "release"]);
  await new Promise((resolve) => setTimeout(resolve, 10));
});

it("redacts string arrays under secret keys and exposes agent_stops, retired Crosswalk flag, and stuck queue counts", async () => {
  const hub = makeMockEdgeHub({
    "/api/estop": {
      body: {
        ok: true,
        stopped: false,
        corrupt: false,
        api_token: ["redact-array-item"],
        agent_stops: { ok: true, corrupt: false, agents: [{ agent: "grok-bot", reason: "paused", set_by: "josh", created_at: "2026-12-27T00:00:00Z" }] },
      },
    },
    "/api/status": {
      body: {
        ok: true,
        monitors: [{ target: "crosswalk-relay", last_ok: 0, last_code: 503 }],
        recentWebhooks: [],
      },
    },
    "/api/inbox": {
      body: {
        ok: true,
        stuck_count: 3,
        stuck_breakdown: { paperclip: 2, inbox: 1 },
        items: [],
      },
    },
  });
  const env: GuardEnv = { ...BASE_ENV, EDGE_HUB: hub.binding };

  const estopRes = await fetchEdgeHubGet<Record<string, unknown>>(env, "/api/estop");
  assert.equal(estopRes.ok, true);
  if (estopRes.ok) {
    assert.deepEqual(estopRes.data.api_token, ["[REDACTED]"]);
  }

  const controlRes = await controlWorker.fetch(
    makeMcpCallRequest("control_estop_status", { token: makeAccessJwt({ common_name: "pc-operator.access" }) }),
    env,
    {} as ExecutionContext,
  );
  const controlPayload = JSON.parse(
    ((await controlRes.json()) as { result: { content: Array<{ text: string }> } }).result.content[0].text,
  ) as { agent_stops: { agents: Array<{ agent: string }> } };
  assert.equal(controlPayload.agent_stops.agents[0].agent, "grok-bot");

  const commsRes = await commsWorker.fetch(
    makeMcpCallRequest("comms_crosswalk_status", { token: makeAccessJwt({ common_name: "openclaw.access" }) }),
    env,
    {} as ExecutionContext,
  );
  const commsPayload = JSON.parse(
    ((await commsRes.json()) as { result: { content: Array<{ text: string }> } }).result.content[0].text,
  ) as { retired: boolean; retiredNote: string };
  assert.equal(commsPayload.retired, true);
  assert.match(commsPayload.retiredNote, /retired/i);

  const brokerRes = await brokerWorker.fetch(
    makeMcpCallRequest("broker_queue_backlog_summary", { token: makeAccessJwt({ common_name: "hermes-cloud.access" }) }),
    env,
    {} as ExecutionContext,
  );
  const brokerPayload = JSON.parse(
    ((await brokerRes.json()) as { result: { content: Array<{ text: string }> } }).result.content[0].text,
  ) as { stuck_count: number; stuck_breakdown: Record<string, number> };
  assert.equal(brokerPayload.stuck_count, 3);
  assert.deepEqual(brokerPayload.stuck_breakdown, { paperclip: 2, inbox: 1 });
});

describe("9. PR2 guard and edge-client hardening regressions", () => {
  it("fails closed on empty ACCESS_TEAM_DOMAIN, bare common_name, and mismatched ACCESS_AUD", async () => {
    const emptyDomain = validateCfAccessJwtAssertion(makeAccessJwt(), "");
    assert.equal(emptyDomain.ok, false);
    if (!emptyDomain.ok) assert.equal(emptyDomain.error, "untrusted_access_issuer");

    const badAud = validateCfAccessJwtAssertion(
      makeAccessJwt({ aud: ["other-aud"] }),
      BASE_ENV.ACCESS_TEAM_DOMAIN,
      Math.floor(Date.now() / 1000),
      "expected-aud",
    );
    assert.equal(badAud.ok, false);
    if (!badAud.ok) assert.equal(badAud.error, "untrusted_access_audience");

    const goodAud = validateCfAccessJwtAssertion(
      makeAccessJwt({ aud: ["expected-aud"] }),
      BASE_ENV.ACCESS_TEAM_DOMAIN,
      Math.floor(Date.now() / 1000),
      "expected-aud",
    );
    assert.equal(goodAud.ok, true);

    // Bare non-.access common_name must never map to pc-operator or any profile.
    for (const bare of ["pc-operator", "dot", "mcp-portal-pc-operator"]) {
      const res = await controlWorker.fetch(
        makeMcpCallRequest("control_health", { token: makeAccessJwt({ common_name: bare }) }),
        BASE_ENV,
        {} as ExecutionContext,
      );
      assert.equal(res.status, 403, `Expected 403 for bare common_name=${bare}`);
      const body = (await res.json()) as { error: string };
      assert.equal(body.error, "unknown_client_profile");
    }
  });

  it("verifies RS256 Access JWT signatures against configured CF_ACCESS_JWKS and rejects forged signatures", async () => {
    const keyPair = (await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const pubJwk = (await crypto.subtle.exportKey("jwk", keyPair.publicKey)) as JsonWebKey & { kid?: string };
    pubJwk.kid = "kid-pr2";
    const now = Math.floor(Date.now() / 1000);
    const header = toBase64Url({ alg: "RS256", typ: "JWT", kid: "kid-pr2" });
    const payload = toBase64Url({
      iss: `https://${BASE_ENV.ACCESS_TEAM_DOMAIN}`,
      sub: "svc-1",
      common_name: "dot.access",
      aud: ["aud-pr2"],
      exp: now + 600,
    });
    const sigBuf = await crypto.subtle.sign(
      { name: "RSASSA-PKCS1-v1_5" },
      keyPair.privateKey,
      new TextEncoder().encode(`${header}.${payload}`),
    );
    const sig = Buffer.from(sigBuf).toString("base64url");
    const signedJwt = `${header}.${payload}.${sig}`;
    const jwksEnv: GuardEnv = {
      ...BASE_ENV,
      ACCESS_AUD: "aud-pr2",
      CF_ACCESS_JWKS: JSON.stringify({ keys: [pubJwk] }),
    };

    const okRes = await controlWorker.fetch(
      makeMcpCallRequest("control_health", { token: signedJwt }),
      jwksEnv,
      {} as ExecutionContext,
    );
    assert.equal(okRes.status, 200);

    const forgedJwt = `${header}.${toBase64Url({
      iss: `https://${BASE_ENV.ACCESS_TEAM_DOMAIN}`,
      sub: "svc-1",
      common_name: "pc-operator.access",
      aud: ["aud-pr2"],
      exp: now + 600,
    })}.${sig}`;
    const forgedRes = await controlWorker.fetch(
      makeMcpCallRequest("control_health", { token: forgedJwt }),
      jwksEnv,
      {} as ExecutionContext,
    );
    assert.equal(forgedRes.status, 401);
  });

  it("redacts depth > 20 subtrees, hyphenated secret keys, and additional token prefixes in edge-client", async () => {
    const tokens = [
      ["sb", "secret", "1234567890abcdefghij"].join("_"),
      ["glpat", "1234567890abcdefghij"].join("-"),
      ["hf", "1234567890abcdefghij12345"].join("_"),
      ["npm", "1234567890abcdefghij12345"].join("_"),
      ["pypi", "1234567890abcdefghij12345"].join("-"),
      ["ntn", "1234567890abcdefghij12345"].join("_"),
      ["AKIA", "IOSFODNN7EXAMPLE"].join(""),
    ];
    let deep: Record<string, unknown> = { leak: "Patient: Jane Citizen UMRN A1234567", key: tokens[0] };
    for (let i = 0; i < 23; i++) deep = { n: deep };

    const hub = makeMockEdgeHub({
      "/api/status": {
        body: {
          ok: true,
          "x-api-key": "top-secret-hyphen-val",
          "client-secret": "another-secret-val",
          notes: tokens.join(" "),
          deep,
        },
      },
    });
    const res = await fetchEdgeHubGet<Record<string, unknown>>({ ...BASE_ENV, EDGE_HUB: hub.binding }, "/api/status");
    assert.equal(res.ok, true);
    if (res.ok) {
      const text = JSON.stringify(res.data);
      assert.equal(res.data["x-api-key"], "[REDACTED]");
      assert.equal(res.data["client-secret"], "[REDACTED]");
      assert.ok(text.includes("[REDACTED_DEPTH]"));
      assert.ok(!text.includes("A1234567"));
      assert.ok(!text.includes("top-secret-hyphen-val"));
      for (const tok of tokens) {
        assert.ok(!text.includes(tok), `Token prefix not redacted: ${tok.slice(0, 6)}`);
      }
    }
  });
});
