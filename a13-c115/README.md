# A13 (`L2-23`) & C115 (`L2-24`) — Read-Only Remote MCP Workers & Portal

- **Status (27 Dec 2026):** Canonical source for the 3 read-only side Workers and C115 portal config (`BigSimmo/mcp-servers/servers/portal/` and `servers/workers-a13/` are older pre-PR3 snapshots — do not deploy from there). Live `mcp-portal.joshsimpson.me` sign-in remains blocked/unused (`JOSA-920` / `JOSA-1047`); 24 Dec live Cloudflare Access check confirmed upstream apps still allow both service token and owner email despite the earlier checklist claim.
- **Standard:** Stateless `createMcpHandler` (`agents/mcp` + `@modelcontextprotocol/sdk`), zero deprecated `McpAgent`.
- **Pinned Tooling Baseline:** `cf v0.15.0` / `wrangler 4.164.0+`.

## Hard Lines Enforced

1. **Read-only by default (`D13` / `L1.15`):** Every registered MCP tool across `mcp-control`, `mcp-comms`, and `mcp-broker` is strictly read-only (`readOnlyHint: true`, `destructiveHint: false`). `edge-client.ts` enforces strict HTTP `GET`-only requests against an explicit allowlist of `josh-edge-hub` routes with a 1 MiB response cap.
2. **Cloudflare Access & Client Scoping Fail-Closed:** Every Worker rejects missing/invalid `Cf-Access-Jwt-Assertion` headers (`401`/`403`), resolves client profiles via non-secret `SERVICE_TOKEN_CLIENT_MAP` (`claims.common_name` / `CF-Access-Client-Id`), rejects token/header conflicts (`403`), fails closed on unresolved/unmapped `.access` tokens or interactive email JWTs (`403 unknown_client_profile`), filters `tools/list` per resolved client, and enforces `tools/call` + `ALWAYS_DENIED_TOOLS` (`edge_pc_cmd_enqueue`, `patient_lookup`).
3. **Zero PHI / Zero Secrets / Zero WA Health Mail / Zero B3:** `edge-client.ts` scrubs secrets (including string arrays under secret-named keys) and S1a-calibrated PHI patterns from upstream Edge Hub payloads and fails closed (`502`) on split/co-occurring PHI.
4. **PC-Dependent Tools Stay on PC:** Outlook Draft-Only (`:8742`), local Clinical RAG (`:8748` / `:8746`), and Zotero (`:8744`) remain on the PC.
5. **Retired services:** `comms_crosswalk_status` remains registered for manifest compatibility but explicitly reports `retired: true` (Crosswalk was retired 15–18 Dec 2026).

## Layout

- `workers/shared/guard.ts` — Fail-closed Access JWT validation, `SERVICE_TOKEN_CLIENT_MAP` client resolution, `tools/call` guardrails, and per-client allow-lists. (Note: `aud` validation and cryptographic JWT verification are tracked for a Wave-2 high-risk update because `guard.ts` is a guarded path.)
- `workers/shared/edge-client.ts` — Strict `GET`-only Edge Hub client (Service Binding `EDGE_HUB` and/or `EDGE_HUB_CF_CLIENT_ID` / `EDGE_HUB_CF_CLIENT_SECRET`), 1 MiB bounded read, secret/PHI scrubbing, and structured `502`/`503` fail-closed errors.
- `workers/mcp-control/` — Read-only estate health, ESTOP v2 (including `agent_stops`), monitor receipts (`monitor-summary.ts`), dead-man, and prod-window status (`josh-mcp-control`).
- `workers/mcp-comms/` — Read-only operational webhooks, guideline watchers, retired Crosswalk historical check, and non-PHI comms status (`josh-mcp-comms`).
- `workers/mcp-broker/` — Read-only agent routing, Q75 manifest, queue backlog (including `stuck_count` / `stuck_breakdown`), and workflow effect-status inspection (`josh-mcp-broker`).
- `c115-portal/` — Declarative C115 MCP Server Portal config (`portal-config.json`), policy helpers (`policy.ts`), and deploy checklist (`deploy-checklist.md`).
- `q75-manifest-entry.json` — Q75 manifest registration entries for the 3 A13 servers.
