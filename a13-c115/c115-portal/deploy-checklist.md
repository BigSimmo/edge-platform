# C115 Portal & A13 Workers — Deploy & Hardening Checklist (Zero Live Mutations in PR)

- **Scope:** `L2-23` (A13 3 read-only Workers with live Edge Hub `GET` bindings) + `L2-24` (C115 MCP Server Portal strict per-client scoping)
- **Tooling baseline:** `cf v0.15.0`, `wrangler 4.164.0+` (each Worker uses `cloudflare.config.ts`, so use `cf`, not `wrangler`)
- **Hard lines:**
  - Zero live deploy or Cloudflare Access mutation in PR branches; execute only after Josh's approval
  - **$0 Free Tier only:** Workers Free (`100,000 req/day`) + Zero Trust Free (`<=50` seats)
  - Zero PHI / WA Health mail / B3 docs; zero secrets committed or printed to stdout/logs
  - Store Service Token secrets and Edge Hub tokens directly into 1Password vault `Agent API Keys` and Worker secret bindings

---

## Pre-Flight Checks (Local + Read-Only)

> **Canonical source:** `BigSimmo/edge-platform/a13-c115/` is authoritative. `BigSimmo/mcp-servers/servers/portal/` and `servers/workers-a13/` are older pre-PR3 snapshots (scaffold workers without `edge-client.ts`, `SERVICE_TOKEN_CLIENT_MAP`, or `monitor-summary.ts`); do not deploy from `mcp-servers`.
>
> **Auth note:** Do **not** run interactive `cf auth login` / `wrangler login` or ask Josh to paste secrets. Authorised PC/runner deploys inject credentials via `agentvault` (`Cloudflare deploy - agents`, vault `Agent API Keys`).

```powershell
# 0a. Run A13/C115 unit tests & root Edge Hub suite (must exit 0)
Push-Location "a13-c115"; npm test; Pop-Location
npm test

# 0b. Verify $0 account tier via agentvault-injected credentials
cf accounts get
```

---

## Step 1 — Remove `Paperclip Owner Email Allow` from Upstream A13 Access Apps (`L2-24`) — PENDING LIVE VERIFICATION (24 Dec 2026 discrepancy)

> **Status:** **NOT confirmed complete.** Although an earlier note marked this completed, the live Cloudflare Access check on **24 Dec 2026** (`system-ledger/blueprint/systems/tool-gateway.md`) showed the three `Portal Upstream Auth: a13-*` Access applications (`type: "mcp"`) still allow **both** a service token **and** an email sign-in.
>
> **Why `mcp-portal.joshsimpson.me` sign-in was blocked (20 Dec, `JOSA-920` / `JOSA-1047`):**
> 1. Interactive email JWTs have `claims.email` and no `common_name`, so `resolveClientIdentity()` in `workers/shared/guard.ts` fails closed with HTTP `403 unknown_client_profile`.
> 2. Any `.access` service token missing from `SERVICE_TOKEN_CLIENT_MAP` fails closed with HTTP `403 unknown_client_profile`.
> 3. If the portal forwards a single shared upstream service token alongside a different agent `X-Portal-Client` / `X-Edge-Client-Id` header, `resolveClientIdentity()` rejects it with HTTP `403 client_identity_conflict`.
> 4. Changing live Cloudflare Access policies requires Josh's explicit owner approval.
>
> Before removing the email rule, inspect the live policy list on each app and confirm `A13/C115 Service Token Allow` (`c09a71d8-50c1-4649-972f-22619bb8a907`, `non_identity`) matches the exact tokens configured in `SERVICE_TOKEN_CLIENT_MAP`.

```powershell
$upstreamApps = @(
  @{ id = "61dbd1e2-2c09-4251-ae15-7f44442a894c"; name = "Portal Upstream Auth: a13-control" },
  @{ id = "5239f4f1-1582-45b9-87bd-30515818a6ca"; name = "Portal Upstream Auth: a13-comms" },
  @{ id = "d89f6e35-cb22-488c-8cec-f0f9c6b230cb"; name = "Portal Upstream Auth: a13-broker" }
)

$serviceTokenPolicyId = "c09a71d8-50c1-4649-972f-22619bb8a907"

foreach ($app in $upstreamApps) {
  # Inspect current app config first
  cf zero-trust access applications get --app-id $app.id
  # Update policies to retain ONLY A13/C115 Service Token Allow (removing Paperclip Owner Email Allow e54f040e-ce6e-44d9-8a5a-e51c24b8bdac)
  $body = @{
    policies = @(@{ id = $serviceTokenPolicyId; precedence = 1 })
  } | ConvertTo-Json -Compress
  cf zero-trust access applications update --app-id $app.id --body $body --dry-run
  # Remove --dry-run only after Josh's explicit Access policy approval
}
```

---

## Step 2 — Verify `SERVICE_TOKEN_CLIENT_MAP` & Upstream Worker Secrets (`L2-23` / `L2-24`)

1. `SERVICE_TOKEN_CLIENT_MAP` is declared as `bindings.secret()` in each Worker's `cloudflare.config.ts` so `npx cf deploy` preserves the live Worker secret (never declare it as `bindings.text("{}")` or it would overwrite the live secret with an empty plain-text binding).
2. Verify all 4 Worker secrets (`SERVICE_TOKEN_CLIENT_MAP`, `EDGE_HUB_CF_CLIENT_ID`, `EDGE_HUB_CF_CLIENT_SECRET`, `EDGE_HUB_TOKEN`) exist on `josh-mcp-control`, `josh-mcp-comms`, and `josh-mcp-broker` via `cf` CLI (never mix `wrangler secret put` into `cf` config projects; if rotating secrets, pass an ephemeral `--secrets-file` to `npx cf deploy` or use `cf workers secrets`):

```powershell
$workers = @("josh-mcp-control", "josh-mcp-comms", "josh-mcp-broker")
foreach ($w in $workers) {
  cf workers secrets list --worker $w
}
```

---

## Step 3 — 1-Shot `$0` Deploy of the 3 Read-Only A13 Workers (`L2-23`)

```powershell
$base = "a13-c115\workers"
foreach ($svc in @("mcp-control", "mcp-comms", "mcp-broker")) {
  Push-Location "$base\$svc"
  npm install --no-audit --no-fund; if ($LASTEXITCODE -ne 0) { Pop-Location; break }
  npx tsc --noEmit; if ($LASTEXITCODE -ne 0) { Pop-Location; break }
  cf deploy --dry-run --tag "pr3-prep" --message "A13 read-only $svc"; if ($LASTEXITCODE -ne 0) { Pop-Location; break }
  # On approved deploy, run without --dry-run:
  # cf deploy --tag "l2-23-l2-24" --message "L2-23/L2-24 live Edge Hub + per-client scoping"
  Pop-Location
}
```

---

## Step 4 — Post-Deploy Fail-Closed Verification

```powershell
# 4a. Unauthenticated requests MUST fail closed (401/403)
foreach ($u in @(
  "https://mcp-control.joshsimpson.me/mcp",
  "https://mcp-comms.joshsimpson.me/mcp",
  "https://mcp-broker.joshsimpson.me/mcp",
  "https://mcp-portal.joshsimpson.me/mcp"
)) {
  $code = curl.exe -s -o NUL -w "%{http_code}" -X POST $u -H "Content-Type: application/json" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
  Write-Output "$u -> HTTP $code (expected 401 or 403)"
}

# 4b. Verify unmapped service tokens and header conflicts fail closed with HTTP 403
# 4c. Verify per-client tools/list filtering and tools/call enforcement for dot, hermes-cloud, openclaw, grok, pc-operator
# 4d. Verify edge_pc_cmd_enqueue & patient_lookup return HTTP 403 across all profiles
# 4e. Verify control_estop_status, comms_recent_webhooks, and broker_queue_backlog_summary return live Edge Hub data
```

---

## Step 5 — Instant Rollback (Worker Version Rollback — Do NOT Delete Portal)

Roll back any A13 Worker to its previous known-good version ID without deleting `josh-estate-mcp-portal` or wiping live Worker secrets:

```powershell
foreach ($w in @("josh-mcp-control", "josh-mcp-comms", "josh-mcp-broker")) {
  # 1. Inspect recent versions & deployments to find the prior known-good version ID:
  cf workers versions list --worker-id $w --per-page 5
  # 2. Redeploy the previous version ID at 100% traffic:
  # cf workers deployments create --worker $w --strategy percentage --versions '[{"version_id":"<PREV_VERSION_ID>","percentage":100}]'
}
```
