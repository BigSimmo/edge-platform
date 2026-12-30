# Recovered Cloudflare Worker sources (disaster-recovery copy)

Copied on 12 Dec 2026 from the live Cloudflare account (read-only "get worker code"), because these Workers were deployed from folders on the PC that are in no git repository. If the PC or the Cloudflare account is lost, this is the copy to rebuild from.

| Worker | What it does | What is here |
|---|---|---|
| paperclip-hub | **Superseded by `paperclip-hub/`** (not yet deployed from this repo). Proxy in front of the Paperclip board (paperclip-mcp host); queues new-task POSTs to the edge hub when the board is unreachable | bundle + original `src/index.js` from the source map |
| josh-mcp-gateway | Cloud MCP gateway (mail, RAG, Zotero, PC door) for cloud agents | bundle + original `src/*.ts` from the source map |
| openclaw-crosswalk-relay | **RETIRED (15–18 Dec 2026)** OpenClaw to Crosswalk wake relay; do not migrate — decommission in Cloudflare | formatted JS source (1,068 lines; no source map deployed) |
| josh-tail-monitor | Tail consumer for Worker crash reports | original `src/index.ts` from the source map |
| josh-mcp-broker / -comms / -control | Split MCP servers | own `src/` and `shared/` from the source maps (third-party `node_modules` left out) |

Notes
- Not byte-exact for paperclip-hub, openclaw-crosswalk-relay and josh-tail-monitor: their code came back inline and was transcribed. Treat them as a reference to rebuild from, and diff against the next deploy.
- No wrangler config, bindings or secrets are included. Secret scan found no credential literals (secrets are read from Worker bindings). The only patient-data-like strings are the redaction regexes in `shared/edge-client.ts`.
- `ward-flow-private-phone-review` is deliberately not copied here (app assets, belongs with Ward Flow).
- Nothing here is built or deployed by CI. The source of truth stays the deployed Worker until each one gets its own proper project folder.
- Refresh: re-run "get worker code" for each Worker after any deploy, or better, move each Worker's real project folder into this repo.

## Read-only audit notes (27 Dec 2026)

- **`paperclip-hub` (`src-from-sourcemap/src/index.js`, 12 Dec snapshot):**
  - *Snapshot drift:* `BigSimmo/agent-estate/docs/tool-servers-inventory.md` records a newer live deploy (`2026-12-18T02:39:42Z`, binding update `02:58:02Z`) than this 12 Dec recovery copy.
  - *Routing & health:* Proxies all paths to `https://paperclip.joshsimpson.me`, blocks `//` and `\` (400), strips `cf-*`/`x-forwarded-*`/hop-by-hop/`x-edge-simulate-sleep`/`x-paperclip-allow-queue`, injects `CF-Access-Client-Id`/`CF-Access-Client-Secret`, forwards `Authorization: Bearer`, and proxies WebSocket upgrades (no timeout). It has **no local `/health` route** — `/health` proxies upstream and returns 404; `/api/health` is the real Paperclip health endpoint.
  - *Queue fallback:* Buffers up to 64 KiB for `POST /api/companies/:id/issues` or `x-paperclip-allow-queue: 1` JSON requests (non-SSE), requires timing-safe `PAPERCLIP_API_KEY` bearer auth, and enqueues to `env.EDGE_HUB.fetch("https://josh-edge-hub/api/inbox/enqueue")` on `{502, 503, 522, 524, 530}` or fetch error/20s timeout (returns 202). Note: raw request body preview (up to 3,500 chars) is forwarded without local secret/PHI scrubbing (relies on `josh-edge-hub`).
  - *Minor defects:* `timingSafeEqualText` length-mismatch loop computes `ab[i] ^ ab[i]` (always 0; still returns `false` because `diff = 1`). `x-edge-simulate-sleep: 1` triggers offline queueing for authenticated callers (test hook still present in proxy code).
- **`josh-tail-monitor` (`src-from-sourcemap/src/index.ts`, 12 Dec snapshot):**
  - *Routing:* `GET /health` returns 200 JSON; `POST /ingest` requires internal hostname `tail-monitor.internal` and non-empty `x-tail-monitor-source` header (403 otherwise). `tail()` skips its own `scriptName` to avoid feedback loops.
  - *Queue fallback & stop gate:* Routes crashes to `INTAKE_QUEUE` first unless `scriptName` is in `TASK_ROUTE` (`josh-edge-hub`, `paperclip-hub`) or `agentsCanBeTold(env)` returns `false` (`STOP_URL` checked fail-closed: `r.ok && stopped === false && corrupt === false`, 5s timeout, `redirect: "manual"`). Falls back to Telegram (silent 21:00–07:00 Perth) when queue/stop gate blocks delivery.
  - *Crash reporting & redaction:* Ignores bare 5xx in `tail()`; alerts on `exceededCpu`, `exceededMemory`, exceptions, `scriptNotFound`, and `internalError`. `SECRET_PATTERNS` covers Telegram tokens, `pcp_`, `sk-`, `gh*_`, `github_pat_`, `AIza`, `xox*`, JWTs, Bearer/Basic, query secrets, and Access/auth headers. Outbound Telegram/task messages use fixed `plainReason(kind)` text (no raw error text leaked).
  - *Minor gaps:* `POST /ingest` calls `await request.text()` before checking `rawBody.length > 8192` (unbounded read prior to cap). `agentsCanBeTold` calls `r.json()` without a byte cap. `sendTelegramAlert` has no `AbortSignal.timeout`. `PLAIN_NAMES` omits `josh-mcp-control`, `josh-mcp-comms`, `josh-mcp-broker`, and `switchboard-test`.
- **`openclaw-crosswalk-relay` (`index.js`, 12 Dec snapshot):**
  - *Retired:* Crosswalk was retired 15–18 Dec 2026 (`tool-servers-inventory.md` notes live Worker last modified `2026-12-17T21:07:16Z`). Do not migrate; decommission in Cloudflare.
  - *Historical defects (if ever inspected):* Unbounded reads on `request.arrayBuffer()`, `res.text()`, `res.arrayBuffer()` (truncates *after* buffering), and SSE stream parsing in `readSseResponse`. Catch blocks log raw `err.message` without secret scrubbing. `checkBoardState` targets retired `mcp.crosswalk.to` / `crosswalk.to` endpoints.
- **Drift vs active repos:**
  - `josh-mcp-control/src/index.ts` and `shared/edge-client.ts` here are behind `edge-platform/a13-c115/` (which is canonical for all three A13 Workers and adds `monitor-summary.ts`, bounded reads, and `agent_stops`/retired-Crosswalk/stuck-queue fields).
  - `josh-mcp-gateway/` here is a 12 Dec recovery snapshot behind `BigSimmo/josh-mcp-gateway` `main`.
