# Cloud MCP Setup — `josh-edge-hub`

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
| Local Antigravity | `antigravity-local` |
| Local Codex | `codex-local` |
| Local Hermes | `hermes-local` |
| Local Claude | `claude-local` |
| Local PC operator | `pc-operator` |

Accepted aliases (same profile as the canonical id): `cloud-hermes` → `hermes-cloud`; `openclaw-cloud` and `openclaw-local` → `openclaw`; `grok-cli`, `grok-bot`, and `grokbot` → `grok`; `openai-dot` and `chatgpt-dot` → `dot`; `antigravity` → `antigravity-local`; `claude-cli` → `claude-local`; `codex` → `codex-local`.

Cloud profiles (`hermes-cloud`, `openclaw`, `grok`, `dot`, the four `*-search` labels, and `anonymous`) never receive `patient_lookup` or `edge_pc_cmd_enqueue`. Do not set a local profile id (`pc-operator`, `hermes-local`, `antigravity-local`, `claude-local`, `codex-local`) on a cloud host. Those local ids are the only profiles that can see those two tools.

A missing or unknown header still authenticates with the bearer token and silently scopes the caller as `anonymous`. After wiring a client, confirm `tools/list` includes the tools that profile is meant to have (for Hermes Cloud and OpenClaw Cloud: `search_everywhere`, `mail_outlook_search`, and `edge_pc_readonly_cmd` when that command is enabled). The hub has no mail read or draft tool: cloud agents read and draft mail through the Josh Mail MCP (`https://mcp.joshsimpson.me/mail/mcp`).

### Scoped per-agent bearers (preferred over the shared token)

- **Search-only (`EDGE_CLIENT_TOKENS`):** JSON map of `{"<search-profile>":"<bearer>"}` limited to `hermes-cloud-search`, `openclaw-search`, `dot-search`, and `grok-search`. Exposes `search_everywhere` only; headers cannot override the bound profile.
- **Heartbeat-only (`HUB_CHECKIN_KEYS`):** JSON map of `{"<agent>":"<lowercase hex sha256>"}`. When the agent maps to a heartbeat-allowlisted profile (`hermes-cloud`, `openclaw`, `grok`, or local profiles), the bearer works on `/mcp` strictly for `edge_checkin` bound to that exact agent id.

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
