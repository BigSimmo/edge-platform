# Central hub v1 (status page + agent check-ins)

_Last updated: 2027-01-01 by Claude. Last checked: 2027-01-01 by Claude (partly: the PC jobs and release steps)._

Agreed by josh on 19 Dec 2026 ("Yes to all recommendations" on the central hub design). Read-only by default, with owner-only controls for ESTOP, alert settings (`/alerts`), and F72 acting buttons (off unless `HUB_ACTIONS_ENABLED=true`).

## Pages
- `https://hub.joshsimpson.me/` (and `/hub` on `edge.joshsimpson.me`): the hub page. On `hub.joshsimpson.me`, `verifyHubAuth` delegates to `verifyOwnerHubAuth` (`src/dashboard.ts:254-266`, updated in `#242` / `f139e0e7a5`): it accepts only a valid Access JWT for `HUB_ACCESS_AUD` carrying a non-empty email (the Access app restricts sign-in to josh's email; no service tokens, no Bearer fallback) and fails closed with HTTP `401` (`"Owner Cloudflare Access sign-in required"`) whenever `HUB_ACCESS_AUD` or the Access JWT is missing or invalid. On `edge.joshsimpson.me`, `/hub` uses `verifyDashboardAuth` (separate edge Access app `ACCESS_AUD`, unchanged, or Bearer fallback).
- `GET /hub-api/summary`: the JSON behind the page (refetched every 60 s). Includes status data and rule fingerprints, with no mail text, patient details or secrets.
- `GET /hub-api/digest`: phone-first Command Digest (needs-you counts, JOSA ids, screened titles, Paperclip links). Same owner auth as the hub page.
- PWA assets: `/manifest.webmanifest`, `/icon.svg`, `/apple-touch-icon.png`, `/icon-192.png`, `/icon-512.png`, `/icon-maskable-512.png` (public, no data; iOS fetches them without cookies) and `/sw.js` (same auth as `/hub`). Served on both hosts. The page code lives in `src/hubPage.ts`, PWA assets in `src/hubPwa.ts`.
- Calendar, mail and Todoist are read live when you press Refresh. Views not wired yet (Drive, Notion, suggested/deferred tasks) show "Not connected yet" with what they will show. `library` shows live monitor/daily-test/read-only state, Agent talk links to `#talk`, and Pending prompts and Tokens and cost per agent read live data when Paperclip/meter sources are configured.
- `GET /hub-api/agent-talk` serves a read-only sample of Paperclip discussions. It reads up to five comments each from the recent issue list and the current Agent lounge, skips private issues and conversations, screens complete comments before shortening them, and returns at most 20 previews. It requires a dedicated server-side `PAPERCLIP_FEED_READ_KEY` with GET-only issue and comment access and has no fallback to the general Paperclip key. Bind the scoped secret before activating the feed. Responses are never cached.
- On `hub.joshsimpson.me` nothing else on this Worker is reachable (`GET`/`HEAD`: `/`, `/hub`, `/v2`, `/classic` via `isHubV2Path`, `/hub-api/summary`, `/hub-api/digest`, `/hub-api/v3`, `/hub-api/ledger`, `/alerts`, `/hub-api/alert-settings`, `/hub-api/catalogue`, `/hub-api/agent-talk`, `/hub-api/ask`, `/health`, `/manifest.webmanifest`, `/sw.js`, `/icon.svg`, `/apple-touch-icon.png`, `/icon-192.png`, `/icon-512.png`, `/icon-maskable-512.png`; `POST`-only `/hub-api/mail-action`; `GET` only: `/hub-api/admin-audit`, `/hub-api/library-counts`, `/hub-api/my-week`, `/hub-api/todos`, `/hub-api/mail`, `/hub-api/system-map`; `POST`: `/hub-api/alert-settings`, `/hub-api/search`, `/hub-api/action`, `/dashboard-api/estop/stop`; all other paths 404).

## Estate inventory

Structure shows the generated estate inventory inside the existing authenticated summary.
Agent records join check-ins by ID; entries without a check-in show that explicitly.

The snapshot in `src/estate-registry.generated.json` was built from agent-estate
revision `488731bf583608cadeb193c430f73c398131c8ff` (26 agents, including paused `summarizer`). To refresh it, use a clean
checkout of the reviewed registry revision and run:

```sh
python /path/to/agent-estate/registry/build.py dashboard --output src/estate-registry.generated.json
```

Record the new revision here and include the generated change in the same PR.

## Privacy rules (josh, 19 Dec 2026 14:57 AWST)
- Personal and project mail and calendar detail may be shown live on the dashboard but are NEVER stored.
- Work calendar titles and shift times may be shown.
- The owner-only Mail view has separate personal and WA Health sections. The personal summary requires `workMailExcluded: true` and excludes work mail and forwarded rows. The WA Health section shows screened flagged and unread Inbox headings with its own source status and timestamp. A busy, offline, partial or failed check keeps the last good headings on screen with their "as of" time, in that page's memory only, for at most 24 hours; a complete empty result replaces them; switching work mail off, or the Hub refusing the request (signed out or stopped), clears them.
- **Mail buttons** (`POST /hub-api/mail-action`, `src/hubMailActions.ts`): Done, Archive, Flag and Undo on unread and flagged rows of the three online personal mailboxes (`personal`, `stoicable`, `examined_learning`), never work mail. The gateway (`HubReads.mailAction`) only moves, flags and marks read; nothing is sent, drafted or deleted, and nothing about the message is logged or stored. Done marks read and completes a flag; Undo (valid 24 hours, held in the open page) restores the prior folder, read state and flag. An unconfirmed change shows "Not sure it worked. Check the mailbox." and is not retried. Protection matches the F72 buttons (owner sign-in, same origin, `x-hub-action`, refused under the emergency stop). **Switch:** off unless the private store holds `on` under both `hub:v2:mail` and `hub:v2:mail-actions`. The buttons are on this repository's page only; a private `/v2` page needs its own buttons.
- Hub search (`POST /hub-api/search`) is owner-only: it exists only on the hub hostname, needs `HUB_ACCESS_AUD` plus an Access assertion with an email (no service tokens, no Bearer) and fails closed (401) when `HUB_ACCESS_AUD` is unset. WA Health mail filtering relies on the PC endpoint `/api/mail/search/hub`, which must say `workMailExcluded: true`; without that its rows are withheld and the gateway's online personal mailboxes are searched instead.
- No secrets and no patient details. Owner-only actions are limited to the ESTOP stop button, `/alerts` notification settings, the hub settings (`/hub-api/settings`: quiet hours, morning messages and the two optional hub jobs; listed in `src/hubSettings.ts`, which has no key for the emergency stop, filters, guards, keys, spending, backups or fault checks), F72 acting buttons (which only create a Paperclip task and stay off unless `HUB_ACTIONS_ENABLED=true`), and the Mail page's Done, Archive, Flag and Undo buttons (see below).

## Install on iPhone (PWA)
1. Open `https://hub.joshsimpson.me/` in Safari and sign in once with your Cloudflare Access passkey.
2. Tap Share, then Add to Home Screen, then Add. It opens full-screen as "Hub".
3. If it shows signed out later, open it and sign in again; the page and icon are cached, status data is always fetched live (never cached).

## Check-ins
`POST /api/checkin` (Bearer `EDGE_HUB_TOKEN` or per-agent `HUB_CHECKIN_KEYS`) or MCP tool `edge_checkin` (per-agent `HUB_CHECKIN_KEYS` bearer bound to a heartbeat-allowlisted profile; shared `EDGE_HUB_TOKEN` cannot call `edge_checkin` on `/mcp`). One row per id in D1 `agent_checkins`, overwritten each time (no growth; max 200 ids).

```json
{"agent":"hermes-cloud","kind":"agent","lane":"system","status":"ok","interval_min":15,
 "host":"nous-fly","version":"2026.12.18","rules_version":"787f7fa",
 "rules":{"global-rules.md":"a1b2c3d","SOUL.md":"9f8e7d6"},"note":"short status only"}
```
- `kind`: agent | host | timer (agent tiles), service | connection (Connections tile), source (canonical rules).
- Stale = no check-in for 2 x `interval_min`.
- Rules alignment compares each agent's `rules` hashes with the check-in `agent:"ai-rules", kind:"source"` (posted from ai-rules main). Short git blob/sha256 prefixes, 7-64 hex.
- The note is refused (422) if it looks like a patient number next to a name; secrets are redacted.
- Check-ins are not blocked by ESTOP (they observe, they do not act).

## Rules by file family (B11 F15, JOSA-1072)

The read-only **Rules** tab compares agent check-ins against the `ai-rules` source check-in. Families use the first directory in each source path, with top-level paths under **Root files**. A family shows Match, Differs, Missing, or both Differs and Missing. Agents in the registry without a check-in and agents without fingerprints show grey Unknown. The source and each agent show when they last checked in, in Perth time.

The existing authenticated summary supplies `tiles.rules.families` (source paths and hashes shortened to at most 12 characters) and `tiles.rules.family_agents` (per-agent check-in time and states in family order). Proof command `node scripts/proof-rules-page.mjs`.

## Deploy (live change: backup, undo, verify)
1. Note the current version: `npx wrangler deployments list --name josh-edge-hub` (undo = `npx wrangler rollback <that version id>`).
2. The hub has its OWN owner-only Access application for `hub.joshsimpson.me` (josh's email only, no service-token policy; PWA manifest/icons bypass). Its AUD tag goes in `HUB_ACCESS_AUD`. Never add the hub hostname to the edge Access app (that app allows service tokens). Create/check it BEFORE deploy so the hostname is never open.
3. Don't release from `phaseA-estop`: what is live is newer, so `npm run deploy` is switched off. Start from the live code in the private `system-ledger` repository (`live-code/README.md`), put only your change on top, then run `live-code/release_check.py` there on the finished build. Release only if it says OK.
   - Keep the live settings. If `PATIENT_FILTER` is set on the live hub or `josh-telegram-bots`, the new version must carry it, and the bots must keep their `HUB_STOPS` link to the emergency stop.
4. Verify: `curl -sI https://hub.joshsimpson.me/` redirects to Access sign-in; `curl -s https://hub.joshsimpson.me/mcp` is 404/Access; one test check-in via bearer shows on the page.

## Hub v3 (JOSA-942): Rules check, Docs, extras
Pages (read-only): `Rules check`, `Docs`, `Open threads`, `Weekly review`. JSON: `GET /hub-api/v3` (counts, paths, statuses only).

### Rules check
- Families: Core rules; Decisions & permissions; Guards; Agent files; Skills; Tool settings; Registry; Project rules; Josh's Claude preferences (manual tick). The file list is generated from the GitHub tree of `BigSimmo/ai-rules` (path matchers in `src/hubRules.ts`), plus any extra keys an agent reports (e.g. `instr-<agent>` for per-agent Paperclip instructions). Registry (JOSA-930) files appear under "Registry"; nothing is duplicated.
- Four checks per file per agent: present, current (agent hash is a prefix match of the GitHub blob sha), working (daily guard self-test, guards + tool settings only), consistent (weekly contradiction read).
- Agents post: `POST /api/checkin` with `rules: {"<path>": "<short git blob sha>"}` (now up to 160 files, keys may contain `/`); `POST /api/rules-check {agent, check: "working"|"consistent", results: {"<path>": "pass"|"fail"}, detail?}`; `POST /api/rules-manual {key, label, ticked}`. All Bearer. Results go stale after 36 h (working) / 8 days (consistent).
- Popup per file: source version, who holds it, how long it has differed (`rule_drift`, kept by the 5-minute cron), and "repair under way" when an open Paperclip task is titled `[rules-drift:<agent>]`.
- **Source pull needs josh's yes.** The cron pulls the tree with a read-only GitHub token held on Cloudflare (`GITHUB_RULES_READ_TOKEN` Worker secret, or Secrets Store binding `SS_GITHUB_RULES_READ_TOKEN`). It is NOT a GitHub secret and nothing in this repo creates it. No token = "Waiting for source" and no GitHub call is made. `POST /api/rules-refresh` forces a pull.

### Docs
- Six shelves: GitHub, Notion (manual generated from GitHub), Claude Docs, Paperclip, memory, Drive. `POST /api/docs {id, shelf, title, owner, last_verified?, review_by, link?, source_path?, source_sha?}` (Bearer). Titles are patient-checked; no content is stored.
- Notion docs with `source_path`/`source_sha` show "Behind source" when the GitHub blob has changed.
- Overdue docs open ONE Paperclip task "Docs review overdue: N documents" (hourly check; deduped against an open task with that title and a 24 h KV marker written before the create).

### Extras
Open threads (owners shown only if Paperclip returns them), weekly one-page review, "what breaks if this is down" in connection popups (unknown = "Not connected yet"). Pending prompts and agent costs read live data when Paperclip/meter sources are configured; shift mode still shows "Not connected yet".

Deploy: as v1 (backup, `wrangler rollback` undo, verify `/hub-api/v3` returns 401 without Access/bearer). D1 tables are created on first use (`CREATE TABLE IF NOT EXISTS`); undo needs no schema change.

## Hub upgrade (dashboard v4, read-only)
- New panels on Today (and Plan / Agents / Backups views): Needs you, Plan progress (phases 1-7, `src/hubPlan.ts`), Agents (last seen in Perth time, lane, version, Parked for Grok Bot and Antigravity), Backups by kind, Expiry radar, offline emergency card, and a page filter box. Pending prompts and Agent talk are wired when their Paperclip keys are configured (otherwise showing unavailable / not connected).
- `/hub-api/summary` gains `needs_you`, `plan`, `parked_agents`, `expiry` and `backups.kinds`; `/hub-api/v3` gains `needs_rules`. No new routes.
- A phase gate passes only when a fresh check-in of kind `source` with id `phase-N` reports `ok`. Until then the page shows "gate: not yet passed".
- No external fonts; the CSP allows no outside hosts. The service worker stores only the static icon and manifest (never the page, which contains the signed-in address); offline navigations get a static emergency page.
- The theme toggle also updates the `theme-color` meta tags.

## Agent brief (`edge_brief`, `GET /api/brief`)

One small JSON (under 6 KB) for agents instead of paging the full summary. Read-only, edge host only (404 on the hub host), same bearer auth as `GET /api/status`; also the MCP tool `edge_brief` (same allow-lists as `edge_status`).

Fields: `generated_at`, `ok`, `problems` (from the health report), `agents` (counts ok/warn/stale/fail, plus only stale/failing ones as `{id, observed, age_min, lane}`), `needs_you` (id, title, kind, sev, since, and for waiting tasks the JOSA id and Paperclip link; no detail text; never a Paperclip issue title; a burst of waiting tasks is collapsed into one grouped item), `paperclip` (task counts only), `backups` (newest age per kind), `estop`, `rules` (aligned/drift counts). Every list is cut to 10 items with a `more` count. Built from `buildHubSummary` and `collectHealth` (no persistence); see `src/agentBrief.ts`.

## Change feed

The Today view shows a read-only "What changed (24 h)" panel (also `changes` in the hub summary): merged pull requests and successful deploys, newest first, max 50. Source is the GitHub webhooks the worker already receives (no outbound GitHub calls, no new secret); rows live in the `change_feed` D1 table, are de-duplicated by id and pruned after 7 days. PR titles pass through secret redaction and the patient-data check (a blocked title is stored as `PR #n`).

Setup step: each repo's edge hub webhook must send the `pull_request`, `deployment_status` and `workflow_run` events. Deploys are `deployment_status` success or a successful `workflow_run` whose name contains "deploy". To show whether that step is done, the worker notes the time each of these three event names last arrived (any action; name and time only, in the `change_feed_events` D1 table, after webhook auth). The summary carries `changes.events_seen` and `changes.events_missing` (not received in 7 days or never), and the panel shows "Webhook events not received in 7 days: ..." so an empty feed is not mistaken for "nothing changed".
## Needs-you parity (B11 gate, JOSA-1020)
- A Paperclip task is "waiting on you" exactly when Paperclip assigns it to josh (`assigneeUserId` set) and its status is not `done` or `cancelled`. Tasks assigned to agents (even `in_review`) are not listed.
- Titles are generic ("Paperclip task JOSA-n is waiting on you"); task text never reaches the page or the agent brief. The user id is reduced to a yes/no flag in the cache.
- `/hub-api/summary` `needs_you.waiting` = `{known, count, ids}` with the full id list (the visible list is capped at 24). An old cache or no cache shows "Tasks waiting on you: unknown", never "nothing needs you".
- Gate check: `node scripts/proof-needs-you-parity.mjs` (env in the file header) prints `[PROOF] needs-you-parity <date>: MATCH n tasks`. The gate passes after 3 days in a row. Add `--ledger <file>` to keep a JSON-lines record (Perth day, result, count; no ids or titles) and print `[PROOF] needs-you-parity streak: N consecutive MATCH days`, with `GATE PASS` at 3. Each day counts by its last run; a missing day or a non-MATCH last run breaks the streak.

## Pending prompts (B11 F3, JOSA-1020)
- Source: Paperclip approvals with status `pending`, read with the issue cache (every 10 min). Stored: id, type, requesting agent's name and time only; never the payload, never emails.
- `/hub-api/summary` `prompts = {known, count, items, as_of}`, oldest first. Each prompt is also a Needs-you item ("<agent> is waiting for your approval"); task parity ids are unchanged.
- If approvals cannot be read, the tile and Needs-you say "unknown", never "nothing waiting".
- Proof: `node scripts/proof-pending-prompts.mjs`.

## Open work (B11 F14, JOSA-1074)

- Today groups open root tasks and open tasks whose titles start with `BUILD` or `PHASE` by agent. It counts all eligible tasks and shows the 20 least recently updated across the groups.
- `/hub-api/summary` includes `open_work` with the cache timestamp, availability and groups. Titles pass the existing patient-detail screen. The Withheld group shows board IDs only.
- The tile is grey and reads “Unknown” for missing, incomplete or stale snapshots. Snapshots older than 60 minutes are stale. Run `node scripts/proof-open-work.mjs` to verify.

## Repair then alert (B8 gate)
- A failing monitor target or connection/service check-in opens an incident (KV `incident:v1:<key>`). First failure: one automatic in-worker repair (monitor target: re-probe once; check-in: recorded no-op, the next 5-min cycle is the self-check). Never retried within an incident.
- Still failing after the repair: exactly one alert, delivered twice: one Paperclip task ("Connection down after one repair attempt: <key>") and one Telegram RED ping (the pager route is kept). If the Paperclip alert path is off, the Telegram ping alone carries it and a failed send is retried next cycle. Never repeated while it stays down.
- As configured now (`ALERTS_TO_PAPERCLIP=health-only`) the Paperclip alert path is off for incidents, so incident alerts are Telegram only, including where sections below mention a Paperclip task.
- While the PC is off, its services are paused rather than alerted, until it has been off for a day (`src/pcPause.ts`).
- Fixed by the repair: closes quietly, no alert. Recovered after an alert: the same task is closed with a recovered comment and one Telegram OK ping; no new task. The resolve is attempted on every recovery, so a one-cycle outage also closes its task; it is tried once and not retried if that write fails.
- Retry cap: at most 3 alerting incidents per key per 24 h, then one "flapping" alert per 24 h (its auto-resolve is JOSA-1049).
- The alerted marker is written before the task is created; the event id is stable, so a crash cannot double-alert. ESTOP on (or unreadable): the engine does nothing and the old per-transition monitor alerts stay on, because ESTOP stops actions, never paging. Incident state is written to KV only when it changes.
- `/hub-api/summary` `incidents.open` = `[{key, since, state: repairing|alerted, repair_result}]`.
- Left alone: dead-man alarm and ESTOP alerts; manual `/status` recheck and workflow monitor runs still use the old transition path (same `monitor:<target>` source key, so no second task).
- Proof: `node scripts/proof-repair-then-alert.mjs`.

## B8 gate live proof (JOSA-1141)
- Deploy day, after the deploy, the hub thread runs: `EDGE_HUB_TOKEN=<token> node scripts/proof-b8-gate-live.mjs` (`--dry-run` lists the calls and makes none; `--base-url` defaults to `https://edge.joshsimpson.me`; `--timeout-min` defaults to 20). It takes about 15 to 20 minutes.
- It posts one check-in for `b8-gate-test` (connection, 5-min interval) to `POST /api/checkin`, then polls `GET /hub-api/summary` on the edge host with the same Bearer token (the hub host is owner-only). PASS needs the id to show stale/fail after 10 minutes and exactly one open incident `checkin:b8-gate-test` in state `alerted`. The last line is `[PROOF] b8-gate-live: PASS|FAIL <details>`; the token and response bodies are never printed.
- This is a live test: the alert is real (one Paperclip task and one Telegram RED ping). To clean up after the run, send `POST /api/checkin` with `{"agent":"b8-gate-test","status":"retired","last_seen_at":"<the proof check-in's last_seen_at>"}` (matching `last_seen_at` prevents retiring a newer run); the incident cycle then closes the synthetic incident through its normal recovery path. Close the Paperclip task by hand. Do not run it twice in 24 h.
- Unit tests (mocked fetch, no network): `test/b8GateLive.test.ts`.

## Outside watch
- At the end of each 5-minute cron cycle, the hub pings an external dead-man check (`src/outsideWatch.ts`) via `ctx.waitUntil`: `GET` to `HEALTHCHECKS_HUB_PING_URL` when the cycle succeeds, or `<url>/fail` when it errors. Timeout is 10 s; failures are logged and never throw. Only `https://hc-ping.com/...` URLs are accepted; unset secret = do nothing.
- Deploy-day setup (hub thread):
  1. Create a Healthchecks.io check named `edge-hub` with period **5 min**, grace **15 min**, alerting to josh's existing Telegram integration.
  2. Set the Worker secret with `wrangler secret put HEALTHCHECKS_HUB_PING_URL`.
- Proof: `node scripts/proof-outside-watch.mjs`.
- The Connections page shows a note when the outside watch is not set up, or is set to a link the ping ignores. `/hub-api/summary` carries `outside_watch: { state: "configured" | "not_set" | "invalid" }`; it reads only whether the secret is present and accepted, never its value, and it is not a tile, so it adds no problem, alert or incident.

## What breaks if this is down (B8 F12)
- Every monitor and connection tile (and its popup) shows one plain line: "If this is down: <impact>". `/hub-api/summary` carries it as `impact` on each `tiles.monitors.items` and `tiles.connections.items` entry.
- Text comes from the static map in `src/impacts.ts`, keyed by monitor target name or connection check-in id. Unknown ids show "Impact not recorded yet". Add a line there when a new monitor target or connection id appears. Lines are short, plain English, no user data.
- The same line is appended to the incident alert text (Paperclip task and Telegram ping) from `src/incidents.ts`.
- Proof: `node scripts/proof-what-breaks.mjs`.

## Real-action checks (B8 F21/F79, plan I56)
- A monitor target can carry `realAction` (`src/types.ts`): `method` GET/POST, optional JSON `body`, a `jsonPath` into the response and `expect` (`non-empty-array` or `present`). The probe passes only on HTTP 2xx AND the expected shape, so a service that answers 200 but cannot do work (empty tool list, JSON-RPC error, non-JSON) is down. Event-stream (MCP streamable HTTP) replies are read too.
- Failures go through the normal incident engine (`monitor:<name>`): one repair re-probe, then exactly one alert (Paperclip task + one Telegram ping). That task is the reconnect task.
- Safety: the request must be read-only; auth reuses the target's existing `headers` (Access client plus `MAIL_MCP_TOKEN`, `CLINICAL_RAG_TOKEN` or `ZOTERO_MCP_TOKEN`), nothing new is hard-coded; timeout bounded to 100 ms to 12 s (default 8 s); body capped at 512 KB; the stored reason is a short fixed string and never contains response text.
- Wired today: `mail-mcp-tools` (POST `/mcp` `tools/list`, expects a non-empty `result.tools`; same Access + `MAIL_MCP_TOKEN` headers as `mail-mcp`, no new bindings). `mail-mcp` itself stays on `/health/deep` (Outlook COM `com_ok`, gates the pc-cmd flush). `clinical-rag-tools` and `zotero-mcp-tools` (same POST `/mcp` `tools/list`, Access headers plus their own hub-only bearer) are added only when the optional Worker secret `CLINICAL_RAG_TOKEN` / `ZOTERO_MCP_TOKEN` is non-empty, so nothing goes red before josh sets them (`wrangler secret put`; the server side must accept that bearer). Worker secrets only, no Secrets Store binding. Probes send `Accept: application/json, text/event-stream` and `Content-Type: application/json` (Zotero's FastMCP returns 406 otherwise). The plain `/health` targets `clinical-rag` and `zotero-mcp` are unchanged. OpenClaw: read-only API call once its endpoint and token binding are chosen (waits for the cutover, existing gateway key).
- Proof: `node scripts/proof-real-action-checks.mjs`.

## Backups open tile (B5/B11 F9)
The monthly PC backup gate posts its result to `POST /api/backup-gate` (Bearer `EDGE_HUB_TOKEN`, edge host only, same auth as `/api/checkin`; not reachable on the hub host). Like check-ins it only records an observation, so ESTOP does not block it. Body max 16 KB; anything invalid is a 400 and nothing is stored. Only the validated fields of the latest result are kept in KV `backup-gate:latest` (overwritten, no growth).

```json
{"checkedAt":"2026-12-19T00:00:00Z","ok":true,"passed":3,"failed":0,"skipped":1,"reason":"short note",
 "kinds":[{"kind":"mail-archive","ok":true,"files":12,"msElapsed":340,"skipped":false,"reason":"optional"}]}
```
- `kind` matches `^[a-z0-9][a-z0-9-]{0,39}$`, max 20 kinds. `passed`/`failed`/`skipped`/`files`/`msElapsed` are non-negative integers. `reason` fields are secret-redacted, trimmed and capped at 160 characters.
- `/hub-api/summary` gains `backups_open: {known, ok, state, checked_at, age_days, kinds[]}`. `state` is `green` (ok, no failed kind, checked within 35 days), `red` (ok false, any kind failed, or older than 35 days) or `unknown` (nothing stored yet: "No backup gate result yet").
- The hub shows it as the first row of the Backups card (Today and Backups views); each kind's result is in the row hover and the popup. It is not fed into Needs you.
- Real restore drills (`source: "real-drill"`, the only accepted `source` value, or every kind name starting `real-`) are stored apart in KV `backup-gate:real-latest`, so they never overwrite the synthetic result and vice versa. `/hub-api/summary` gains `real_restore_drill` (same shape; `state` `never` when nothing is stored, shown amber as "Never run", not an alarm; red when failed or older than 35 days) and the Backups card gets a "Real restore drill" row. Any other `source` is a 400.
- Proof: `node scripts/proof-backups-open.mjs`.

## Registry status → Expiry radar (B11)
After `python3 registry/build.py status --as-of <date>` in agent-estate, the PC posts the resulting `registry/views/status.json` unchanged to `POST /api/registry-status` (Bearer `EDGE_HUB_TOKEN`, edge host only, same auth as `/api/checkin`; not reachable on the hub host; ESTOP does not block it). Body max 256 KB (about 600 items is fine). Invalid input is a 400, patient-like free text is a 422, and nothing is stored in either case.

```json
{"generatedAt":"2026-12-19T00:00:00Z","counts":{"total":600,"expiring30":3,"expiring14":1,"expired":0,"retired":2,"stale":4},
 "items":[{"id":"tokens:cf-api","kind":"token","owner":"josh","expectedVersion":"1","expiresOn":"2027-01-05","checkedOn":"2026-12-18","stale":false}]}
```
- `id` matches `^[a-z0-9][a-z0-9._:-]{0,99}$` (case-insensitive); dates are `YYYY-MM-DD` or `null`; counts are non-negative integers.
- Only `generatedAt`, `counts` and the items expiring within 30 days of `generatedAt` or already expired (max 50, soonest first, fields `id`, `kind`, `owner`, `expiresOn`, strings capped at 80 characters, redacted) are kept in KV `registry-status:latest`, overwritten each time. The full item list is never stored.
- `/hub-api/summary` gains `registry_status: {known, generated_at, age_days, counts, expiring[], state, note?}`. `state` is `red` if `counts.expired > 0`, `warn` if `counts.expiring14 > 0`, else `green`; `unknown` if nothing is stored. A view older than 8 days turns green into `warn` with note "registry view is old". (The existing `registry` key, the agent list, is unchanged.)
- The existing `expiry` radar keeps its current sources and now also lists the view's expiring items (ids prefixed `registry:`); the Expiry radar card leads with a "Registry view" row showing the counts and state.
- Proof: `node scripts/proof-registry-status.mjs`.

## Alert budget (B11 F22, JOSA-1070)
- Keeps ALL Telegram routes; changes timing only (`src/alertBudget.ts`, `src/telegram.ts`).
- **INSTANT** (sent immediately, exactly as before): outages (`incidents.ts` down/flapping/recovery, dead-man alarm, monitor down), ESTOP changes (`estop.ts`, DM `/stop`/`/go`), guard trips, patient-detail (PHI) stops, key/secret leak alerts, failed backup (`paperclipBackups.ts`), failed restore, and any unclear/unclassified alert type.
- **ROUTINE** (guideline page watchers, all-healthy health-audit summaries, URL research ready, high-priority inbound email notices, routine GitHub PR/issue notices): stored one row per item in D1 `OPS_DB` table `alert_digest_queue` (created at runtime by `ensureOpsSchema`) as short fixed text with no raw payloads (secrets redacted, patient-like text withheld). Only `high` priority can be ROUTINE; `critical`, and email content that reads as an outage/leak/failed backup or restore, is INSTANT. A health-audit summary is ROUTINE only when every target is healthy. If D1 is unavailable the alert is sent immediately.
- **Daily 07:30 AWST (23:30 UTC) digest:** flushed by the existing `*/5 * * * *` cron (no new trigger added to `cloudflare.config.ts`). Sends one Telegram digest (split into at most 4 messages when long) and, only when `ALERTS_TO_PAPERCLIP=true` (not the current `health-only`), one Paperclip task through the existing alert bridge (`alert-digest:<YYYY-MM-DD>`). The flush first claims the date atomically (`INSERT OR IGNORE` into `alert_digest_sent`), sends, then deletes only the ids it read; a failed Telegram send releases the claim so the next tick retries. Lines that don't fit stay queued and are counted in a `+N more in tomorrow's digest` line. An empty day sends nothing and writes nothing.
- **Under ESTOP** (active or fail-closed corrupt): keeps today's behaviour and sends immediately.
- Proof: `node scripts/proof-alert-budget.mjs`.
## Signed approval records

The approval tables are created at runtime on first use. Configure
`APPROVAL_PUBLIC_KEYS` as a JSON object mapping key IDs to base64-encoded raw 32-byte Ed25519 public
keys. An absent or empty map rejects intake and returns no live records.

- `POST /api/approvals` accepts the original signed JSON with the agent bearer token. A repeat of the same record succeeds. A different record with the same ID returns 409.
- `GET /api/approvals?target=&step=` requires both exact scope values and the same bearer token. The response contains `records` with the full signed payload for agent verification. Treat it as private and keep it out of logs.
- `POST /api/approvals/<id>/refusal` accepts `agent` and a reason code from the issuer verifier, or `guard-refused`. The first report per record and agent wins. Retry a 503 to complete alert recording. Existing alert delivery settings apply.
- Single-use and replay checks belong to the agent verifier; the store is idempotent per id. Approval records and refusals expired for more than 30 days are purged by the scheduled cron.

### Approval notary (Telegram, any agent)

`src/notaryWorker.ts` is a separate Worker, `josh-approval-notary` (`notary/wrangler.jsonc`), and the only holder of
the owner-approval signing key (`NOTARY_SIGNING_KEY`, base64 raw 32-byte Ed25519 seed, set once by piping into
`wrangler secret put`; never written to disk). Agents keep their own Telegram bots and set the Bot API base URL to
`https://tg-notary.joshsimpson.me/bot` (Hermes: `platforms.telegram.extra.base_url`). Every allowed call passes through to
the fixed upstream `api.telegram.org` unchanged. The notary reads the responses:

- An ask is a bot text message to the owner's private chat with one line `Approval ref: target=<target> step=<step>`
  (optional ` hard=<hard-line class>`), sent with `reply_markup: {"force_reply": true}` so his answer is a reply.
  The question is the message minus that line, which must be the last line. Plain text only: formatting that can
  hide text (spoiler, blockquote, text link, custom emoji), buttons, control or format characters (bidi, zero-width,
  line separators), link previews, quotes or replies, long blank runs or more than 40 lines stop it being an ask. An edit through the notary re-reads and re-dates it; an edit that drops the line voids
  it. Owner-only switches (ESTOP, pause, resume) are never asks.
- An update fetched with `getUpdates` counts only if it is from an allowlisted owner id
  (`NOTARY_OWNER_TELEGRAM_IDS`), in his private chat, not forwarded, edited or from a bot, sent after the ask and no
  more than 24 hours before the notary sees it (10 minutes for an emoji, a hard line, or a stop, filter, email or command ask), and
  is a reply to the ask whose attached copy (sender, text, edit
  date) matches what the notary recorded, or a typed yes to the only ask waiting. It is then checked with the `channel_approval` rules (affirmative, no
  negation, hard lines need typed words naming the action) and signed into one record in the `approvals` table,
  valid from when he said it (24 hours for an ordinary yes; 1 hour for the short kinds above, hard line 30 minutes). A typed yes needs no Reply when
  only one ask is waiting and it comes straight after that ask: Telegram's next message number, at least five seconds
  later, with no other message edited since (an edit is recorded before it is sent, and isn't sent if it can't be). Before signing one, the notary answers the ask itself (so he sees
  what his yes was taken for) and compares the copy Telegram returns; if the ask was deleted or changed, or Telegram can't be asked, nothing is signed; hard lines and anything about deletes, spending, keys,
  patients, guards, stops or messages, and two-part steps, still need one. A direct reply to an ordinary ask may use everyday words
  ("yes merge it when green"; `test/fixtures/everyday_yes_cases.json` lists what counts). An answer that names one half of a two-part
  step ("yes restart it" to restart-and-clear-cache) is refused. With more than one
  question waiting, or anything else sent since, a yes without Reply is never signed, even if it is fetched again later.
- Taking it back: editing the yes, or replying "no" to the same ask, deletes the record, marks the ask revoked and
  leaves a tombstone, so the original yes is never signed later even if it is fetched again (as far as the agent lets
  the notary see those updates). This is best effort: an agent that already fetched the record,
  or anyone with D1 write access, can still use or restore it until it expires (1 hour, hard line 30 minutes). Ask rows carry a MAC keyed from the signing seed, so a row changed in the database
  is never used; only a hash of the ask text is stored, and the hub's SQL tool cannot read the notary tables.
- Agents read records with `GET /api/approvals?target=&step=`. Add the notary's public key to `APPROVAL_PUBLIC_KEYS`
  and to each verifier's `OWNER_APPROVAL_PUBKEYS_PATH` file. Bots are listed in `NOTARY_BOTS` (`{bot id: agent}`);
  unlisted bots are refused (403) and never reach Telegram. Watched text calls (`getUpdates`, `sendMessage`, `editMessageText`) over 1 MiB are refused (413); photo, voice and document uploads stream through up to a 52 MiB ceiling (Telegram's 50 MiB upload limit plus multipart framing). Decline codes (no message text) go to `notary_events`.
- Limits: typed replies only (button taps are not signed yet); polling bots only (webhook mode bypasses it); a bot
  that talks to `api.telegram.org` directly is not seen, which only means no record.
- **Switch-on precondition.** Anyone who can edit, deploy or tail this Worker can change what it signs or read bot
  tokens from request paths (`wrangler tail` ignores the logging setting). Before trusting its key, no agent may hold
  Cloudflare credentials that can edit or tail `josh-approval-notary`; deploys stay owner-approved.

## Needs-you action lines (B11 F1, JOSA-1104)
- Every Needs-you item has a fixed `action` line chosen by kind (task waiting: "Reply in Paperclip on JOSA-n: approve, deny or answer the question"; prompt: "Open Paperclip approvals and tap Approve or Reject (<type>)"; unknown-state warnings: "Nothing to do; the hub will retry"; anything else: "Open the item to see what is needed"). Only the JOSA id and approval type appear; no task titles or user data.
- The page shows it under each item ("Do this: ...") with the existing `h()`/`t:` text helper, never `innerHTML`. Items, ids and counts (parity) are unchanged.
- Proof: `node scripts/proof-needs-you-actions.mjs`.

## Inbox stuck (B8 I23, JOSA-1109)
`/hub-api/summary` → `tiles.inbox.stuck` = `{count, oldest_age_min}`: paperclip / pc-mail-cmd inbox items and pending alert events waiting longer than 1 h (counts and ages only). The hub page shows a warn line when `count > 0`. The cron flush now picks queued items per target, fewest failed attempts first then oldest first, so poison items and newer items of other targets cannot starve older ones.

## Daily registry checks (JOSA-951)

Generate the private input with `python -B registry/build.py hub-checks` from
the reviewed estate registry and supply it as `HUB_REGISTRY_CHECKS` at
deployment. The existing 09:00 Perth daily cron runs without any new trigger.
An unset input leaves the check idle. Expiry reminders use stable 30- and
14-day keys for each expiry date. A reconnect or version task has one
stable key per registered identity. Missing expected versions and stale
check-ins do not generate a drift task.

The Paperclip, public clinical library (`clinical-rag`), Outlook, Zotero (`/health`), Edge Hub (self-check),
`josh-gateway` (`https://mcp.joshsimpson.me/health`), and — when their optional URL or secret is
bound — `josh-mcp-broker`, `josh-mcp-comms`, `josh-mcp-control`, `josh-estate-mcp-portal`,
`page-fetch` (defaulting to `https://psychiatry.tools`), `openclaw-cloud`, `hermes-cloud`, `telegram`
(`getMe`), and `notion` (`users/me`) probes (15 total)
make strictly read-only calls with bounded timeouts and `redirect: "manual"`. The Outlook probe
runs the store-list tool and retains only the probe status. Other connection IDs show as
unconfigured until they have a supported read-only probe. Task creation requires the dedicated
Paperclip alerts credential and service binding. The summary shows the Perth check date and
unconfirmed task writes. The daily job observes ESTOP.

## Rules refresh never deletes (B8 F78b, JOSA-1146)
- `refreshRulesSource` upserts `rule_source` (`INSERT ... ON CONFLICT DO UPDATE`) and flags paths missing from the newest GitHub snapshot `stale = 1`; a path that returns is revived. It never deletes. Readers (rules report, drift, docs sha map) only read `stale = 0`.
- `stale` and `snap` are added at runtime by `ensureOpsSchema` (`ALTER TABLE ADD COLUMN`, "duplicate column" tolerated on existing D1 tables).
- The incident collector also watches the `ai-rules` source check-in (not the one-off `phase-N` gate check-ins, which are also kind `source`), so a stale `checkin:ai-rules` gets one no-op repair then exactly one alert. No repair exists for check-in keys.
- Proof: `node scripts/proof-rules-refresh-nodelete.mjs`.

## PAPERCLIP_API_KEY source order (JOSA-1301)

The hub resolves the Paperclip API key in this fixed order (`resolvePaperclipKeySource` in `src/paperclipKey.ts`, same order as `resolveSecret`):

1. Secrets Store binding `SS_PAPERCLIP_API_KEY`, if it reads a non-empty value.
2. Worker secret `PAPERCLIP_API_KEY`, if non-empty.
3. Neither: `none`.

An empty or unreadable store entry falls through to the Worker secret. A stale (non-empty but dead) store key still wins, so check the source first when Paperclip returns 401. The authenticated `GET /api/status` (Bearer) reports `paperclipKeySource`: `"secrets_store" | "worker_secret" | "none"`. It is the source NAME only, never the key.

## Merged vs live (plan gap item 16)

The dashboard card "Merged vs live" (beside "What changed (24 h)") shows, per deploy target, how many merges into the default branch are not live yet, with the newest three titles. It reads the `change_feed` rows the GitHub webhooks already record (kept 7 days) and is returned as `deployGap` next to `changes` in `/hub-api/summary`.

- Targets are the small `DEPLOY_TARGETS` constant in `src/hubDeployGap.ts` (repo names are GitHub `owner/name`, as `change_feed` stores them). Add a line to track another.
- **Rule: "Up to date" is shown only when proven by commit sha.** Everything else is Behind or Unknown (grey, "Not proven live").
- `edge-platform` (renamed from `cloudflare-edge-hub` on 20 Dec 2026; feed rows under the old name still count through the target's `aliases`) is the only sha-proven target. `cloudflare.config.ts` binds `HUB_BUILD_COMMIT` and `HUB_BUILD_COMMIT_AT` as text at deploy time: from the same names in the environment if set, else git run in the config file's own directory. The commit is bound clean only when the checkout is on `phaseA-estop` (or HEAD equals `origin/phaseA-estop`) AND `git status --porcelain` is empty. A feature-branch build is bound as `<sha>-branch`, a dirty tree as `<sha>-dirty`, and git failures bind nothing; the card shows all of these as Unknown. Deploy from a clean, up-to-date `phaseA-estop` checkout (or export the two variables first).

  A clean detached HEAD is also trusted when its commit is on the published branch (equal to, or an ancestor of, `origin/phaseA-estop`, via `git merge-base --is-ancestor`), so make sure `origin/phaseA-estop` is fetched first. For deploys from CI or a folder that is not a git checkout, set both variables in the environment before `cf deploy`; they are taken as given (no git check):
  - `HUB_BUILD_COMMIT`: lowercase hex commit sha, 7 to 40 characters, optionally ending in `-dirty` or `-branch` (those two suffixes show as Unknown). Anything else is ignored.
  - `HUB_BUILD_COMMIT_AT`: the commit's committer time as ISO 8601, for example `2026-12-20T08:00:00+08:00` (normalised to UTC). Unparseable values are ignored.
  - Example: `HUB_BUILD_COMMIT=$(git rev-parse HEAD) HUB_BUILD_COMMIT_AT=$(git log -1 --format=%cI) cf deploy`.
- Merge commit shas are stored in `change_feed` (`sha` column, added by a safe ALTER). Hub status: **Up to date** only when no merge into `phaseA-estop` has `merged_at` after the build commit time (the build's own merge excluded) AND a recorded merge has the build's sha. **Behind** when any merge into `phaseA-estop` has `merged_at` strictly after the build commit time (no grace window). Anything else is Unknown.
- The other targets are time-based and can only be **Behind** or **Unknown**, never Up to date. Only deploy rows for the target's default branch with a production-like environment (not staging/preview) count, measured from the deploy START time (deployment `created_at`, workflow `run_started_at`), not completion. Behind = a merge into the default branch after that start. Otherwise Unknown: "no newer merge seen since last deploy (not proven live)". No such deploy row, or a deploy older than the 7-day feed, is Unknown.
- The panel reads each tracked repo's merges and deploys separately, at most 100 rows per repo and kind. If that bound is hit the feed is truncated and the target shows Unknown (Behind is still shown, since newer merges were seen).

## Repair playbooks (plan F78)

`src/playbooks.ts` maps an incident key (`monitor:<target>` or `checkin:<agent>`) to a playbook: an optional safe in-worker `autoAction` plus short manual `steps`. The incident engine rules in "Repair then alert" are unchanged (one repair, one alert, 3 per 24 h then one flapping alert). The repair now runs the playbook's action, and the alert detail (limit raised from 400 to 700 characters; the "If this is down" impact line is truncated first so the playbook id and steps always survive) ends with `Playbook <id>: tried <repair result>. Next: 1) ... 2) ...` so the Paperclip task carries the evidence and the next steps. Under ESTOP nothing runs.

- Monitor targets: re-probe once (as before). `monitor-github-webhook` adds webhook steps.
- `checkin:ai-rules`: forces the same rules-source pull as `POST /api/rules-refresh` (read-only on GitHub, upserts, never deletes).
- Other check-ins: recorded no-op, steps only. Unknown key shapes get the generic steps.
- Not wired on purpose: `redeliverFailedGithubWebhooks` needs a repo and hook id that an incident key does not carry, so the webhook playbooks stay steps-only.

To add a playbook: append an entry to `PLAYBOOKS` in `src/playbooks.ts` (specific matches first, first match wins) with a stable `id`, 2 to 4 short steps written for the agent (never ask Josh to press Retry), and an `autoAction` only if it is idempotent, uses only bindings the worker already has, touches no credential, never calls ESTOP and deletes nothing. Add a case to `test/playbooks.test.ts`.

## Ask the hub, capability map, acting buttons (F66, F67, F72)

**Ask the hub (F66, read-only).** `GET /api/agent/ask?q=<words>` (or `/hub-api/ask?q=` when signed in through Access) returns up to 20 records from data the hub already holds: registry agents, servers, connections and browser routes, check-ins, rules alignment, the expiry radar, needs-you and the capability map. Every word in `q` must appear in a record. Each record has `source`, `type`, `id`, `name`, `status` and `detail`, redacted. An agent calls it with its own key:

```
curl -H "Authorization: Bearer $MY_ASK_KEY" -H "x-hub-agent: <agent id>" "https://<hub worker host>/api/agent/ask?q=paperclip"
```

Keys live in the Worker secret `HUB_ASK_KEYS`, JSON `{"<agent>":"<lowercase hex sha256 of that agent's key>"}`, the same shape as `HUB_CHECKIN_KEYS` but a separate secret: a check-in key cannot read, and an ask key cannot check in. A key works for this one GET route only. Never share `EDGE_HUB_TOKEN` for this.

**Capability map (F67).** `capabilities` in `/hub-api/summary` and the Capabilities view list what each agent can do (repo write, browser, PC files, mail read, clinical search), whether it is available now, and the first available agent to "route to". The registry carries no capability field, so the mapping is the static table in `src/hubCapabilities.ts`. An agent is available when its check-in is ok or warn; agents marked as running on the PC are unavailable when no PC check-in is fresh (PC asleep or off).

**Acting buttons (F72).** On server-side needs-you rows and capability cards, "Ask an agent to retry" and "Ask an agent to investigate" call `POST /hub-api/action` with `{item_id, verb}`. The only effect is one Paperclip task whose text is the item's redacted title and reason, built on the server. It needs: Worker var `HUB_ACTIONS_ENABLED=true` (default off, so the buttons are hidden and the route answers 403), owner Cloudflare Access sign-in, the `x-hub-action: 1` header, a JSON body, same-origin, ESTOP clear, the existing Paperclip write key and company id, no duplicate task for the same item and verb within one hour, and at most 20 tasks per hour.

## Ledger view (read-only)

`/hub-api/ledger` and the **Ledger** page show `views/ledger.json` from the private `BigSimmo/system-ledger` repo (branch `ledger-data`; refreshed daily 07:00 AWST by a PC task): agents, work counts, unregistered names, 40 recent items. Cached about 10 minutes in `OAUTH_KV`. Needs a read-only token with Contents read on system-ledger only: `GITHUB_LEDGER_READ_TOKEN` (Worker secret) or Secrets Store binding `SS_GITHUB_LEDGER_READ_TOKEN`. Without it, or on 404, the page shows a calm "not reachable yet" state.

## Alerts and lights (24 Dec 2026)

- **Shared PDF and Word files** (`src/shareCheck.ts`): no link is made (422) when the text may hold patient details. No link is made when some of the file couldn't be read (a scan, a password, an old `.doc`, more than 400,000 characters). Pictures and embedded items are never read, so files with detected pictures or embedded items are refused, letterhead logos included. Not noticed: comments added to a PDF, and tiny pictures drawn inside a PDF page's own code. Text files are still refused as before.
- **Finished-task copy** (`src/finishedTaskCopy.ts`): once a day the hub compares Paperclip's finished tasks with `data/tasks.jsonl` in system-ledger. A task finished more than two days ago and still missing raises one Paperclip task (given to openclaw-cloud, with hermes-cloud only as the fallback), whether the cause is a pull request left open, a failed run or no run. A day with nothing new is quiet. Needs the same read-only key as the Ledger page.
- **One message per outage** (`src/outageGroup.ts`, `src/pcLink.ts`): two or more PC services down together, or a service and its own tools check, share one "down" and one "back" Telegram message. The "back" message names anything still down. Unrelated faults keep their own.
- **Tickets close themselves**: with `HUB_ALERT_AUTOCLOSE=on` the hub closes its own outage tickets after 20 clear minutes. Backlog, queue and backup tickets still need a person or agent.
- **Last change and undo** (`src/lastChange.ts`): outage alerts name the last recorded merge or deploy before the fault. It is a lead, not a cause.
- **System map** (`src/hubMap.ts`): the owner-only System map section reads `blueprint/josh-map.json` from the private system-ledger repo with the same read-only key as the Ledger page. The five-minute schedule re-reads it in the first run of each hour, and a page load does so if the copy is over two hours old. Every string is filtered, and the whole map is checked for patient details. A failed read or check keeps the last good copy and records when, so the page can flag it. The map's text is never written in this public repo. To change the map, change that file.
- **Agent lights** (`src/agentAnswers.ts`): a check-in stays green only while Paperclip doesn't show that agent in error or leaving work unanswered. Quiet agents are not proven either way.
- **Voice-only key** (`HUB_VOICE_KEYS`): see `IPHONE_SHORTCUT.md`.
- **Text key** (`HUB_TEXT_KEYS`, `src/textKey.ts`): lets Hermes answer Josh's texts. It opens `GET /api/brief`, `GET /api/incidents` (name, start and state only) and `POST /api/estop/stop`, and nothing else. A stop pressed with it always holds until Josh lifts it with /go, and he gets a Telegram message each time. Same shape as `HUB_CHECKIN_KEYS`: hashes only. Withdraw it by deleting the secret. Off until set.

### Personal summary verification

Home serves a private page only when its digest matches the configured pin and the root switch is on. The classic page is separate. Its Refresh buttons read the existing owner-only task, calendar and mail routes on demand. They display Perth read times, partial coverage and unavailable states. Direct app links remain available. iCloud discovery, Hostinger and AgentMail are outside these live totals.

The shared summary defaults to withholding owner titles. Only a human session on the dedicated Hub audience and host can see them. The owner response is not cached. Personal mail list, summary, and search integrations must exclude work accounts and forwarded work messages at source and explicitly attest this with `workMailExcluded: true` on the response; the separate gated WA Health headings-only section described under Privacy rules above keeps its own source status and timestamp. Without verified upstream screening keep these routes unavailable. Never infer provenance from the address or subject alone.

Before rollout compare every deployed source-map path, the private page digest, service bindings and the active version against the intended release. Verify the pre-release version is available for rollback. Test a signed-in refresh and an unauthenticated refusal on each path. Use synthetic data for failure cases. A release that would change the library or approval baseline needs its separate acceptance checks.
