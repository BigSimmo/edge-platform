# Cloud MCP Setup — `josh-edge-hub`

_Last updated: 2026-12-30 by an agent. Last checked: 2027-01-01 by Claude (partly: settings on each agent)._

This guide wires `https://edge.joshsimpson.me/mcp` into **Hermes Cloud** and **OpenClaw Cloud** using `${EDGE_HUB_TOKEN}` without storing any plaintext secrets in config files.

Every caller must also send the `x-edge-client-id` header. The hub uses that header to pick a client profile (`resolveClientProfile` in `src/clientPolicy.ts`). If the header is missing, blank, or not a known profile id, the caller is treated as `anonymous`. That fallback is silent: the request still authenticates with the bearer token, but `tools/list` and `tools/call` use the anonymous allow-list, so tools such as `search_everywhere`, `mail_outlook_search`, and `edge_pc_readonly_cmd` disappear.

`x-edge-client-id` is a profile label. Keep `EDGE_HUB_TOKEN` in the environment; never commit tokens.

## Client profile header

Send this header on every MCP request, together with `Authorization: Bearer ${EDGE_HUB_TOKEN}`:

```
x-edge-client-id: <profile-id>
```

The hub reads `x-edge-client-id` first. Use that exact header name. Values are trimmed and lower-cased. Unknown values fall back to `anonymous`.

| Caller | `x-edge-client-id` |
| --- | --- |
| Hermes Cloud | `hermes-cloud` |
| OpenClaw Cloud | `openclaw` |
| Grok | `grok` |
| Dot | `dot` |
| Search-only Hermes Cloud | `hermes-cloud-search` |
| Search-only OpenClaw | `openclaw-search` |
| Search-only Grok | `grok-search` |
| Search-only Dot | `dot-search` |
| Read-only Antigravity Cloud | `antigravity-cloud` |
| Search-only Antigravity Cloud | `antigravity-cloud-search` |
| Local Antigravity | `antigravity-local` |
| Local Codex | `codex-local` |
| Local Hermes | `hermes-local` |
| Local Claude | `claude-local` |
| Local PC operator | `pc-operator` |

Accepted aliases (same profile as the canonical id): `cloud-hermes` → `hermes-cloud`; `openclaw-cloud` and `openclaw-local` → `openclaw`; `grok-cli`, `grok-bot`, and `grokbot` → `grok`; `openai-dot` and `chatgpt-dot` → `dot`; `antigravity-remote` → `antigravity-cloud`; `antigravity` → `antigravity-local`; `claude-cli` → `claude-local`; `codex` → `codex-local`.

Cloud profiles (`hermes-cloud`, `openclaw`, `grok`, `dot`, `antigravity-cloud`, the five `*-search` labels, and `anonymous`) never receive `patient_lookup` or `edge_pc_cmd_enqueue`. Do not set a local profile id (`pc-operator`, `hermes-local`, `antigravity-local`, `claude-local`, `codex-local`) on a cloud host. Those local ids are the only profiles that can see those two tools.

A missing or unknown header still authenticates with the bearer token and silently scopes the caller as `anonymous`. After wiring a client, confirm `tools/list` includes the tools that profile is meant to have (for Hermes Cloud and OpenClaw Cloud: `search_everywhere`, `mail_outlook_search`, and `edge_pc_readonly_cmd` when that command is enabled). The hub has no mail read or draft tool: cloud agents read and draft mail through the Josh Mail MCP (`https://mcp.joshsimpson.me/mail/mcp`).

### Scoped per-agent bearers (preferred over the shared token)

- **Search-only (`EDGE_CLIENT_TOKENS`):** JSON map of `{"<search-profile>":"<bearer>"}` limited to `hermes-cloud-search`, `openclaw-search`, `dot-search`, `grok-search`, and `antigravity-cloud-search`. Exposes `search_everywhere` only; headers cannot override the bound profile. Out-of-scope REST routes return `401` (identical to unknown tokens).
- **Heartbeat-only (`HUB_CHECKIN_KEYS`):** JSON map of `{"<agent>":"<lowercase hex sha256>"}`. When the agent maps to a heartbeat-allowlisted profile (`hermes-cloud`, `openclaw`, `grok`, or local profiles), the bearer works on `/mcp` strictly for `edge_checkin` bound to that exact agent id. Out-of-scope REST routes return `401` (identical to unknown tokens).
- **Read-only hub (`HUB_READ_KEYS`):** JSON map of `{"<agent>":"<lowercase hex sha256>"}` bound strictly to read-only profiles (`antigravity-cloud`, alias `antigravity-remote`, `antigravity-cloud-search`, or `dot-search`). Rejects malformed entries, duplicate agent keys, duplicate hashes, and collisions with `EDGE_HUB_TOKEN` / `EDGE_HUB_TOKEN_NEXT` / other scoped-key secrets. Grants `GET /api/status`, `GET /api/brief`, `GET /api/incidents`, `GET /api/estop`, `GET /api/capabilities`, and `POST /mcp` (restricted to `READ_TOKEN_TOOLS` intersected with the bound profile; `edge_checkin` is locked to the token's own agent id for `antigravity-cloud`). All other protected REST routes return `403` with `{"error":"token_scope_denied","scope":"hub_read","profile":"...","allowed":[...]}`; out-of-scope MCP tool calls keep JSON-RPC `-32003` and add `data: {"error":"token_scope_denied","profile":"...","allowed":[...]}`.

### Consolidated endpoint & auth-scope map

| Host / Endpoint | Service | Auth Mechanism | Scope & Notes |
| --- | --- | --- | --- |
| `https://edge.joshsimpson.me/health` | `josh-edge-hub` | Unauthenticated (`GET`/`HEAD`) | Minimal liveness check only (`ok`, `service`, `inboxDrainCompletedAt`) |
| `https://edge.joshsimpson.me/api/estop/state` | `josh-edge-hub` | Unauthenticated (`GET`) | Fail-closed ESTOP relay status only (`stopped`, `corrupt`, `effective_expiry`, `server_time`) |
| `https://edge.joshsimpson.me/api/capabilities` | `josh-edge-hub` | `EDGE_HUB_TOKEN` or `HUB_READ_KEYS` (`GET`) | Returns `auth_scope`, `profile`, allowed `endpoints`, and live `buildCapabilityMap` availability |
| `https://edge.joshsimpson.me/api/{status,brief,incidents,estop}` | `josh-edge-hub` | `EDGE_HUB_TOKEN` or `HUB_READ_KEYS` (`GET`); `HUB_TEXT_KEYS` allows `brief` & `incidents` only | Read-only hub status/brief/incidents/ESTOP snapshots (`HUB_READ_KEYS` gets `403 token_scope_denied` on other routes) |
| `https://edge.joshsimpson.me/api/*` (writes, approvals, checkin, voice, backups, shares) | `josh-edge-hub` | `EDGE_HUB_TOKEN` (or route-specific `HUB_CHECKIN_KEYS`, `HUB_RECEIPT_KEYS`, `HUB_ASK_KEYS`, `HUB_VOICE_KEYS`, `HUB_TEXT_KEYS`) | Non-read scoped keys return `401` off their exact route; `HUB_READ_KEYS` returns `403 token_scope_denied` |
| `https://edge.joshsimpson.me/mcp` | `josh-edge-hub` | `EDGE_HUB_TOKEN`, `EDGE_CLIENT_TOKENS`, `HUB_CHECKIN_KEYS`, or `HUB_READ_KEYS` (`POST`) | Profile-scoped MCP tool allowlist; scoped tokens receive `-32003` + `data.error = "token_scope_denied"` on disallowed calls |
| `https://hub.joshsimpson.me/*` | `josh-edge-hub` | Owner Cloudflare Access JWT (`HUB_ACCESS_AUD`, email required; `/health` & PWA icons public) | Read-only owner hub UI & `/hub-api/*` plus stop-only `POST /dashboard-api/estop/stop`; no bearer fallback, no `/mcp`, no `/api/*` |
| `https://paperclip-mcp.joshsimpson.me` | `paperclip-hub` | `PAPERCLIP_API_KEY` + CF Access service token (`CF_ACCESS_CLIENT_ID`/`SECRET`) | Paperclip API / MCP relay (`PAPERCLIP_PUBLIC_URL` in `cloudflare.config.ts`) |
| `https://paperclip.joshsimpson.me` | Paperclip UI | Owner Cloudflare Access / Paperclip sign-in | Human web UI for Paperclip tasks, issues, and approvals |
| `https://mcp.joshsimpson.me` | `josh-mcp-gateway` | Gateway auth / Access (`/health` probed by monitor; `/mail/mcp` for mail read/draft) | Central MCP gateway for mail read/draft and connected services |

### Runtime config & `PAPERCLIP_RUNTIME_PULSE`

Secret bindings (`EDGE_CLIENT_TOKENS`, `HUB_CHECKIN_KEYS`, `HUB_ASK_KEYS`, `HUB_VOICE_KEYS`, `HUB_TEXT_KEYS`, `HUB_RECEIPT_KEYS`, `HUB_READ_KEYS`, `APPROVAL_PUBLIC_KEYS`, `APPROVAL_CLAIM_KEYS`) are declared in `cloudflare.config.ts` as value-free `bindings.secret()` references so deploys never silently detach live secrets.

`PAPERCLIP_RUNTIME_PULSE` is declared via `bindings.text(pulseMode)` and defaults to `"off"` so a deploy from a shell without the variable fails safe. To enable the private R2 Paperclip runtime pulse in `collectHealth` (requires `ALERTS_TO_PAPERCLIP="health-only"` and `PAPERCLIP_BACKUPS_R2` containing `health/paperclip-runtime-v1`), set `PAPERCLIP_RUNTIME_PULSE=enabled` in the environment for the release. Follow the release steps in `HUB.md` ("Deploy"): `npm run deploy` is switched off, because what is live is newer than this repository.

Note: keep `BASE_READ_TOOLS` / `READ_TOKEN_TOOLS` aligned when reviewing tool exposure; `edge_monitor_check` is part of `BASE_READ_TOOLS` and refreshes stored monitor rows with `flushInboxIfHealthy: false, notifyOnTransition: false`.

### `search_everywhere` cloud fallbacks and retired sources

- `notes` and `crosswalk` are retired (use `supermemory` and `paperclip`) and are no longer forwarded to the PC door.
- `onedrive_doh` is always excluded on the cloud door.
- When the PC door is unreachable, timed out, or reports a source unavailable (never on an ESTOP or refusal), opt-in read-only direct fallbacks run when their existing secret is bound:
  - `notion` via `NOTION_SEARCH_TOKEN` (shared pages only)
  - `drive` via `DRIVE_SEARCH_SA_KEY` (`AI-Agent-Storage` folder, metadata-only names search)
  - `github` via `GITHUB_RULES_READ_TOKEN` / `SS_GITHUB_RULES_READ_TOKEN` (issues/PRs only under `org:BigSimmo`, excluding `BigSimmo/PsychSift`)

## Pre-flight Status (Historical Read-Only Snapshot)

Last recorded on Hermes Cloud via Windows `dispatch-cloud.ps1 -Session cloud-ops` (read-only; re-verify live before changing host configs):
- `EDGE_HUB_TOKEN` was not present in the Hermes Cloud shell, gateway environment, or `/opt/data/.env`.
- `/opt/data/config.yaml` already uses `mcp_servers.<name>` entries with `url`, `headers`, `enabled`, `timeout`, `connect_timeout`, and `tools`.
- OpenClaw Cloud runs on a separate host (not present on the Hermes Cloud host).

---

## 1. Hermes Cloud (`/opt/data/.env` + `/opt/data/config.yaml`)

1. Set `EDGE_HUB_TOKEN` in `/opt/data/.env` on Hermes Cloud (value from Windows Credential Manager `HermesSecrets/CLOUDFLARE_EDGE_HUB_TOKEN` or 1Password; never paste tokens into prompts or git).
2. Add the following entry under `mcp_servers:` in `/opt/data/config.yaml` via Hermes Cloud's `self-heal-begin` guard. Include `x-edge-client-id: hermes-cloud`. Omitting that header makes Hermes Cloud `anonymous`.

```yaml
mcp_servers:
  edge_hub:
    url: "https://edge.joshsimpson.me/mcp"
    enabled: true
    lazy: true
    timeout: 30
    connect_timeout: 15
    headers:
      Authorization: "Bearer ${EDGE_HUB_TOKEN}"
      x-edge-client-id: "hermes-cloud"
```

> **No `workers.dev` fallback:** `cloudflare.config.ts` sets `workersDev: false`, so the old `josh-edge-hub.joshsimpson.workers.dev` URL no longer serves the hub. Always use `https://edge.joshsimpson.me/mcp` (the config also binds `hub.joshsimpson.me`).

---

## 2. OpenClaw Cloud (`openclaw.json`)

1. Ensure `EDGE_HUB_TOKEN` is exported in the OpenClaw gateway environment / `.env`.
2. Add the `edge_hub` MCP server entry in `openclaw.json`. Include `"x-edge-client-id": "openclaw"`. Omitting that header makes OpenClaw Cloud `anonymous`.

```json
{
  "mcp": {
    "servers": {
      "edge_hub": {
        "transport": "streamable-http",
        "url": "https://edge.joshsimpson.me/mcp",
        "headers": {
          "Authorization": "Bearer ${EDGE_HUB_TOKEN}",
          "x-edge-client-id": "openclaw"
        }
      }
    }
  }
}
```

---

## 3. Local Windows Clients (Already Wired)

These launchers must send the matching local `x-edge-client-id` as well as the bearer token. A local launcher that omits the header is also treated as `anonymous`.

- **Antigravity:** `C:\Users\joshs\.gemini\config\mcp_config.json` -> `edge-hub` via `C:\Users\joshs\.gemini\config\launch-edge-hub-mcp.mjs` (reads `HermesSecrets/CLOUDFLARE_EDGE_HUB_TOKEN` from Windows Credential Manager at runtime). Header: `x-edge-client-id: antigravity-local`.
- **Codex:** `C:\Users\joshs\.codex\config.toml` -> `[mcp_servers.edge_hub]` via the same zero-secret launcher. Header: `x-edge-client-id: codex-local`.
- **Override endpoint for testing:** pass `--url <mcp-url>` or set `EDGE_HUB_MCP_URL` (the default is `https://edge.joshsimpson.me/mcp`; `workers.dev` is disabled).
