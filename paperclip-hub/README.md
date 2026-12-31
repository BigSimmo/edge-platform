# paperclip-hub

Cloudflare Worker reverse proxy in front of Paperclip's Cloudflare Named Tunnel (`https://paperclip.joshsimpson.me`), served on `paperclip-mcp.joshsimpson.me`.

- **Worker name:** `paperclip-hub` (MUST stay exact — `josh-edge-hub` `PAPERCLIP_SERVICE` binds to it).
- **Observability:** Workers observability enabled, traces off; `josh-tail-monitor` attached as tail consumer.
- **Local endpoints & caching:**
  - `GET`/`HEAD /health`: unauthenticated minimal `{ "ok": true, "service": "paperclip-hub" }` (`cache-control: no-store`, `server-timing: proxy;dur=<ms>`, zero upstream calls).
  - `GET /api/health`: 5-second in-isolate cache for unauthenticated requests returning `200` JSON `<= 16 KiB` (`x-proxy-cache: HIT|MISS`). Bypassed when an `authorization` header is present or query parameters are set.
  - All non-WebSocket responses append `server-timing: proxy;dur=<ms>, upstream;dur=<ms>` without clobbering any existing upstream `server-timing` header.
- **Queue fallback:** Authenticated JSON `POST /api/...` calls with `x-paperclip-allow-queue: 1`, up to 64 KiB enqueue to `EDGE_HUB` (`/api/inbox/enqueue`) on `502`, `503`, `522`, `524`, `530`, or timeout/fetch error. Queued payloads scrub Bearer/API tokens, long hex/base64 strings (`>= 32` chars), and UMRN/MRN-adjacent values, and omit raw JSON body previews.
- **Issue writes:** creating, changing or commenting on an issue gets 45 seconds and is never queued or repeated, because Paperclip may have saved it before the answer was lost.
- **Paths:** only `/api`, `/mcp`, `/.well-known` and `/oauth` pass through. Browser pages redirect to Paperclip's own address; anything else is 404.
- **Sleep simulation gate:** `x-edge-simulate-sleep: 1` is always stripped before forwarding and only triggers fallback queueing when `PAPERCLIP_SIMULATE_SLEEP` is explicitly set to `"1"` (default `"0"`).

## Owner deploy runbook (manual — requires Josh approval)

Do not deploy from an unapproved agent session. Run these steps from the PC with Cloudflare credentials.

### 1. Back up live Worker settings and PC `wrangler.toml`

- Copy the existing PC `paperclip-hub/wrangler.toml` to a dated backup path before making any changes.
- In the Cloudflare dashboard (or via read-only `wrangler` inspection), record the live Worker's:
  - `compatibility_date`
  - custom domain route (`paperclip-mcp.joshsimpson.me`)
  - service binding (`EDGE_HUB` -> `josh-edge-hub`)
  - tail consumer (`josh-tail-monitor`)
  - vars (`PAPERCLIP_SIMULATE_SLEEP` should be `"0"` in production)
  - active version ID (needed for rollback)
- Reconcile any drift between the live `wrangler.toml` and `paperclip-hub/wrangler.jsonc` before deploying.

### 2. Verify all 4 secrets exist (names only — never print values)

```bash
npx wrangler secret list -c paperclip-hub/wrangler.jsonc
```

Confirm these exact 4 secret names appear:
1. `PAPERCLIP_API_KEY`
2. `EDGE_HUB_TOKEN`
3. `CF_ACCESS_CLIENT_ID`
4. `CF_ACCESS_CLIENT_SECRET`

### 3. Deploy

```bash
npx wrangler deploy -c paperclip-hub/wrangler.jsonc
```

### 4. Verify live endpoints

```bash
curl -i https://paperclip-mcp.joshsimpson.me/health
curl -i https://paperclip-mcp.joshsimpson.me/api/health
curl -i https://paperclip-mcp.joshsimpson.me/api/health
```

Confirm:
- `/health` returns `200`, `cache-control: no-store`, `server-timing: proxy;dur=...`, and `{"ok":true,"service":"paperclip-hub"}`.
- First `/api/health` returns `200`, `x-proxy-cache: MISS`, and `server-timing` containing `proxy;dur=...` and `upstream;dur=...`.
- Immediate second `/api/health` (within 5s) returns `200`, `x-proxy-cache: HIT`, and `server-timing: proxy;dur=...`.
- An authenticated request with `Authorization: Bearer ...` bypasses the cache.

### 5. One-step undo (rollback)

```bash
npx wrangler rollback -c paperclip-hub/wrangler.jsonc
```

Or pass the recorded previous version ID explicitly if multiple deploys occurred.
