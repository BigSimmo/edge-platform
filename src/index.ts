import { getAgentBrief } from "./agentBrief";
import { buildCommandDigest, flushCommandDigest, sendCommandDigest } from "./commandDigest";
import { authorizeAskKey, authorizeCheckinKey, authorizeTextKey, authorizeVoiceKey } from "./checkinKeys";
import { askResponse, cachedAskSummary } from "./hubAsk";
import { handleAdminAuditGet } from "./adminAudit";
import { approvalKeyStatus, handleApprovals, purgeExpiredApprovals } from "./approvals";
import { HUB_HOST, buildHubSummary, handleCheckinGet, handleCheckinPost, handleDocPost, handleHubRoute, handleRuleManualPost, handleRuleResultsPost, handleRulesRefreshPost, hubHostRouteAllowed, hubV3Cycle, listCheckins, recordEdgeSelfCheckins } from "./hub";
import { buildCapabilityMap } from "./hubCapabilities";
import { runHubDailyChecks } from "./hubDaily";
import { HUB_PUBLIC_ASSET_PATHS, servePwaAsset } from "./hubPwa";
import type { BackupUploadRequest, EmailIngestInput, Env, IntakeMessage, JobPayload } from "./types";
import { bridgeInboxAlerts, clearedAlerts } from "./alertBridge";
import { flushAlertDigest } from "./alertBudget";
import { reportEndedSilences, serverAlertSettings } from "./alertSettings";
import { sendTelegramMessage } from "./telegram";
import { collectHealth } from "./health";
import { resolvePaperclipKeySource } from "./paperclipKey";
import {
  PayloadTooLargeError,
  assertSafeReadUrl,
  checkCorePatientData,
  jsonResponse,
  matchesClinicalPolicy,
  noticeBlocked,
  parseBoundedJsonObject,
  redactSecrets,
  reportWorkerCrash,
  requireResolvedBearerAuth,
  safeDecodeUriSegment,
  validatePcMailCommand,
  validateWorkflowPayload,
} from "./security";
import { EdgeHubState, getHubState } from "./state";
import { runBrowserAction, type BrowserQuickAction } from "./browser";
import {
  INBOX_DRAIN_PULSE_KEY,
  INBOX_TTL_HOURS,
  deliverItemToPaperclip,
  deliverPcMailCommand,
  drainExpiredInboxItems,
  evaluateCloudDeadManAlarm,
  flushPaperclipInbox,
  notifyGithubWorkflow,
  flushPcMailCommandQueue,
  runMonitorCycle,
  recordCloudHeartbeat,
} from "./monitor";
import {
  authenticateCheckinMcpToken,
  authenticateReadToken,
  executeReadonlyPcCommand,
  isGrokBoxRouteEnabled,
  isReadonlyPcCmdEnabled,
  isInboxTargetAllowedForClient,
  isToolAllowedForClient,
  READ_TOKEN_REST_ROUTES,
  resolveClientProfile,
  authenticateSearchToken,
  validateReadonlyPcCommand,
  type VerifiedReadBinding,
} from "./clientPolicy";
import { handleWebhook } from "./webhooks";
import { getAiGatewayInfo, handleMcp } from "./mcp";
import { EdgeJobWorkflow } from "./workflow";
import { handleDashboardRoute, handleGlobalStopPost, verifyDashboardAuth, verifyHubAuth, verifyOwnerHubAuth } from "./dashboard";
import { getEncryptedBackup, listBackups, putEncryptedBackup } from "./backups";
import { handleIncomingEmail, ingestStructuredEmail } from "./email";
import { handleHubLiveRead, isLiveReadPath } from "./hubLiveReads";
import { LIBRARY_REVIEW_PATH, handleLibraryReview } from "./hubLibraryReview";
import { HUB_MAP_PATH, handleHubMap, refreshHubMap } from "./hubMap";
import { HUB_BOARDS_PATH, handleHubBoards } from "./hubBoards";
import { HUB_SYSTEMS_PATH, handleHubSystems } from "./hubSystems";
import { HUB_TODAY_PATH, flushDecisionRound, handleHubToday } from "./hubToday";
import { HUB_TRACKERS_PATH, handleHubTrackers } from "./hubTrackers";
import { handleVoiceNote } from "./voice";
import { checkWatchers, listWatchers } from "./watchers";
import { pruneOpsDb } from "./opsDb";
import { checkReportedBackups } from "./backupReports";
import { checkHermesBackupFreshness, checkHubSnapshotFreshness, checkPaperclipBackupFreshness } from "./paperclipBackups";
import { refreshPaperclipIssueCacheIfDue } from "./paperclipIssueCache";
import { refreshMoneyIfDue } from "./hubMoney";
import { refreshJobsIfDue } from "./hubJobs";
import { runDependencyWatchIfDue } from "./dependencyWatch";
import { settingOn } from "./hubSettings";
import { mayHoldPatientDetails } from "./shareCheck";
import { ShareBlockedError, createShareLink, revokeShareLink, servePublicShare } from "./shares";
import { handleBackupGatePost } from "./backupGate";
import { handleRegistryStatusPost } from "./registryStatus";
import { handleTextKey, incidentsResponse } from "./textKey";
import { checkEstopHttpGate, checkEstopReminderAndExpiry, readAgentStops, readStopGate, setGlobalEstop } from "./estop";
import { reportRunToOutsideWatch } from "./outsideWatch";
import { resendRefusedAlerts } from "./telegramRetry";
import { sendDueTunnelNotices } from "./tunnelHold";
import { useSwitch } from "./vendor/light/cloud-entry.mjs";
import { env as workerEnv } from "cloudflare:workers";

// Josh's off switch for the patient filter (2 Jan 2027). Only the exact text "off" counts; missing or anything else means on.
useSwitch(() => (workerEnv as { PATIENT_FILTER?: string }).PATIENT_FILTER === "off");

export { EdgeHubState, EdgeJobWorkflow };

const VALID_PRIORITIES = new Set(["low", "normal", "high", "critical"]);

function parseJsonObject(request: Request, maxBytes = 131072): Promise<Record<string, unknown> | null> {
  return parseBoundedJsonObject(request, maxBytes);
}

/** The hub replaced the old Edge Hub dashboard page; /dashboard and / on the edge host redirect here. */
const HUB_URL = "https://hub.joshsimpson.me";

const MASTER_CAPABILITY_ENDPOINTS = [
  "GET /health",
  "GET /api/estop/state",
  "GET /api/capabilities",
  "GET /api/status",
  "GET /api/brief",
  "GET /api/incidents",
  "GET /api/estop",
  "GET /api/health",
  "GET /api/inbox",
  "GET /api/backups",
  "GET /api/backups/:id",
  "PUT /api/backups",
  "GET /api/watchers",
  "POST /api/watchers/check",
  "GET /api/webhooks/recent",
  "GET /api/webhooks/github-workflow-effects",
  "GET /api/emails/recent",
  "POST /api/email/ingest",
  "GET /api/ai-gateway",
  "GET /api/alert-settings",
  "GET /api/alerts/cleared",
  "GET /api/checkin",
  "POST /api/checkin",
  "POST /api/estop/stop",
  "POST /api/inbox/enqueue",
  "POST /api/inbox/flush",
  "POST /api/inbox/drain",
  "POST /api/inbox/retire",
  "POST /api/inbox/bridge",
  "POST /api/inbox/:id/ack",
  "POST /api/workflows/run",
  "GET /api/workflows/:id",
  "POST /api/monitor/check",
  "GET /api/monitor/deadman",
  "POST /api/browser/:action",
  "POST /api/pc-cmd/enqueue",
  "POST /api/pc-cmd/readonly",
  "POST /api/pc-cmd/flush",
  "POST /api/grok-box/route",
  "GET /api/approvals",
  "POST /api/approvals",
  "POST /api/approvals/claim",
  "POST /api/approvals/:id/refusal",
  "POST /api/backup-gate",
  "POST /api/registry-status",
  "POST /api/rules-check",
  "POST /api/rules-manual",
  "POST /api/docs",
  "POST /api/rules-refresh",
  "POST /api/voice-note",
  "POST /api/share/create",
  "DELETE /api/share/:token",
  "POST /mcp",
] as const;

async function statusResponse(env: Env): Promise<Response> {
  return jsonResponse({
    ok: true,
    ...(await getHubState(env).getSummary()),
    paperclipKeySource: await resolvePaperclipKeySource(env),
    approval_keys: approvalKeyStatus(env),
  });
}

async function estopResponse(env: Env): Promise<Response> {
  // readStopGate, not readEstopState: the gateway polls GET /api/estop, so a fresh or uncheckable stop must read as stopped.
  const ev = await readStopGate(env);
  return jsonResponse({
    ok: ev.ok,
    stopped: ev.stopped,
    corrupt: ev.corrupt,
    expired: ev.expired,
    reason: ev.reason,
    effective_expiry: ev.effective_expiry,
    state: ev.state,
    server_time: new Date().toISOString(),
    agent_stops: await readAgentStops(env),
  });
}

async function capabilitiesResponse(request: Request, env: Env, readAuth: VerifiedReadBinding | null): Promise<Response> {
  const nowMs = Date.now();
  const checkins = await listCheckins(env, nowMs).catch(() => null);
  const capabilities = buildCapabilityMap(checkins ?? [], new Date(nowMs).toISOString());
  const auth_scope = readAuth ? "hub_read" : "master";
  const profile = readAuth ? readAuth.profile : resolveClientProfile(request);
  const endpoints = readAuth ? [...READ_TOKEN_REST_ROUTES, "POST /mcp"] : [...MASTER_CAPABILITY_ENDPOINTS];
  return jsonResponse(
    {
      ok: true,
      service: "josh-edge-hub",
      auth_scope,
      profile,
      endpoints,
      capabilities,
    },
    200,
    { "cache-control": "no-store" },
  );
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const host = url.hostname.toLowerCase().replace(/\.+$/, "");
    const path = url.pathname;
    const method = request.method;
    try {

    if (host === HUB_HOST) {
      // The hub hostname serves only the read-only hub. Nothing else on this Worker is reachable through it.
      if (method === "GET" && path === "/hub-api/admin-audit") {
        const auth = await verifyOwnerHubAuth(request, env);
        if (auth instanceof Response) return auth;
        return await handleAdminAuditGet(url, env);
      }
      // One stop-only write, for the "Stop everything" button: owner sign-in required, can only add protection.
      if (method === "POST" && path === "/dashboard-api/estop/stop") {
        const auth = await verifyHubAuth(request, env);
        if (auth instanceof Response) return auth;
        return await handleGlobalStopPost(request, env, auth);
      }
      if (!hubHostRouteAllowed(method, path)) return jsonResponse({ error: "not_found" }, 404);
      // Owner sign-in is checked inside, always for the hub's own audience.
      if (isLiveReadPath(path)) return await handleHubLiveRead(request, env);
      if (path === HUB_MAP_PATH) return await handleHubMap(request, env);
      if (path === HUB_BOARDS_PATH) return await handleHubBoards(request, env);
      if (path === HUB_SYSTEMS_PATH) return await handleHubSystems(request, env);
      if (path === LIBRARY_REVIEW_PATH) return await handleLibraryReview(request, env);
      if (path === HUB_TODAY_PATH) return await handleHubToday(request, env);
      if (path === HUB_TRACKERS_PATH) return await handleHubTrackers(request, env);
      if ((method === "GET" || method === "HEAD") && path === "/hub-api/digest") {
        const auth = await verifyHubAuth(request, env);
        if (auth instanceof Response) return auth;
        return jsonResponse(await buildCommandDigest(env, Date.now(), true));
      }
      // Manifest and icons hold no data and are fetched by iOS without cookies, so they skip auth.
      if (HUB_PUBLIC_ASSET_PATHS.has(path)) return servePwaAsset(path, host, method) ?? jsonResponse({ error: "not_found" }, 404);
      if (path !== "/health") {
        const auth = await verifyHubAuth(request, env);
        if (auth instanceof Response) return auth;
        const hubUrl = new URL(url.href);
        if (path === "/") hubUrl.pathname = "/hub";
        return await handleHubRoute(request, env, hubUrl, auth);
      }
    }

    if ((method === "GET" || method === "HEAD") && path === "/health") {
      if (method === "HEAD") return new Response(null, { status: 200, headers: { "cache-control": "no-store" } });
      const inboxDrainCompletedAt = await env.OAUTH_KV?.get(INBOX_DRAIN_PULSE_KEY).catch(() => null);
      return jsonResponse({ ok: true, service: "josh-edge-hub", inboxDrainCompletedAt: inboxDrainCompletedAt ?? null });
    }

    // Public, read-only ESTOP state for the Paperclip VM relay. Edge host only (the hub host never reaches here except /health).
    // Exposes only the four fields below: no reason, state record or actor. Fails closed (stopped + corrupt) if the read throws.
    // readStopGate, not readEstopState: a stop pressed moments ago (KV not caught up) or an uncheckable newest stop reads as stopped.
    if (path === "/api/estop/state" && host !== HUB_HOST) {
      if (method !== "GET") return jsonResponse({ error: "method_not_allowed" }, 405, { allow: "GET" });
      try {
        const ev = await readStopGate(env);
        return jsonResponse({ stopped: ev.stopped, corrupt: ev.corrupt, effective_expiry: ev.effective_expiry ?? null, server_time: new Date().toISOString() });
      } catch {
        return jsonResponse({ stopped: true, corrupt: true, effective_expiry: null, server_time: new Date().toISOString() });
      }
    }

    const sharePublicMatch = /^\/s\/([^/]+)$/.exec(path);
    if (sharePublicMatch && method === "GET") {
      const token = safeDecodeUriSegment(sharePublicMatch[1]);
      if (!token) return jsonResponse({ error: "not_found" }, 404);
      return await servePublicShare(env, token);
    }

    const webhookMatch = /^\/webhooks\/([^/]+)$/.exec(path);
    if (webhookMatch && method === "POST") {
      const source = safeDecodeUriSegment(webhookMatch[1]);
      if (!source) return jsonResponse({ error: "invalid_source" }, 400);
      return await handleWebhook(request, env, source);
    }

    if (method === "GET" && path === "/" && (request.headers.get("accept") || "").includes("text/html")) {
      return Response.redirect(HUB_URL, 302);
    }

    if ((method === "GET" || method === "HEAD") && HUB_PUBLIC_ASSET_PATHS.has(path)) {
      return servePwaAsset(path, url.hostname, method) ?? jsonResponse({ error: "not_found" }, 404);
    }

    if (path === "/hub" || path === "/hub-api/summary" || path === "/hub-api/agent-talk" || path === "/hub-api/v3" || path === "/hub-api/ledger" || path === "/hub-api/catalogue" || path === "/hub-api/ask" || path === "/sw.js") {
      const auth = await verifyDashboardAuth(request, env);
      if (auth instanceof Response) return auth;
      return await handleHubRoute(request, env, url, auth);
    }

    if ((method === "GET" || method === "HEAD") && (path === "/dashboard" || path === "/dashboard/")) {
      return Response.redirect(HUB_URL, 302);
    }

    if (path === "/dashboard/estop" || path === "/dashboard/health" || path.startsWith("/dashboard-api/")) {
      return await handleDashboardRoute(request, env, url);
    }

    const authError = await requireResolvedBearerAuth(request, env.EDGE_HUB_TOKEN, env.SS_EDGE_HUB_TOKEN, env.EDGE_HUB_TOKEN_NEXT);
    if (authError) {
      // F10: a per-agent search bearer reaches only /mcp, where handleMcp re-checks it and allows only search_everywhere.
      if (authError.status === 401 && path === "/mcp" && (await authenticateSearchToken(request, env))) {
        return await handleMcp(request, env);
      }
      // Item 17a: a per-agent HUB_CHECKIN_KEYS bearer for a heartbeat profile reaches /mcp strictly for its own edge_checkin.
      if (authError.status === 401 && path === "/mcp" && (await authenticateCheckinMcpToken(request, env))) {
        return await handleMcp(request, env);
      }
      // A per-consumer check-in key is honoured only for POST /api/checkin; every other outcome is the original failure.
      const asker = authError.status === 401 ? await authorizeAskKey(request, env, path) : null;
      if (asker) {
        console.log(JSON.stringify({ event: "ask_key_used", agent: asker.agent }));
        return askResponse(await cachedAskSummary(asker.agent, async () => (await buildHubSummary(env)) as Record<string, any>), url.searchParams.get("q"));
      }
      const voice = authError.status === 401 ? await authorizeVoiceKey(request, env, path) : null;
      if (voice) {
        console.log(JSON.stringify({ event: "voice_key_used", device: voice.device }));
        return await handleVoiceNote(request, env, url, { phoneOnly: true });
      }
      const texter = authError.status === 401 ? await authorizeTextKey(request, env, path) : null;
      if (texter) {
        console.log(JSON.stringify({ event: "text_key_used", agent: texter.agent, path }));
        return await handleTextKey(env, path, texter.agent, ctx);
      }
      const keyed = authError.status === 401 ? await authorizeCheckinKey(request, env, path) : null;
      if (keyed) {
        console.log(JSON.stringify({ event: "checkin_key_used", agent: keyed.agent }));
        return await handleCheckinPost(keyed.request, env, true);
      }
      // F2/F3: only verified HUB_READ_KEYS bearers receive scoped 403 token_scope_denied; all other invalid or
      // out-of-scope keys keep the exact 401 authError above (oracle resistance).
      const readAuth = authError.status === 401 ? await authenticateReadToken(request, env) : null;
      if (!readAuth) return authError;
      if (method === "POST" && path === "/mcp") {
        console.log(JSON.stringify({ event: "read_key_used", agent: readAuth.agent, profile: readAuth.profile, method, path }));
        return await handleMcp(request, env);
      }
      if (method === "GET" && path === "/api/status") {
        console.log(JSON.stringify({ event: "read_key_used", agent: readAuth.agent, profile: readAuth.profile, method, path }));
        return await statusResponse(env);
      }
      if (method === "GET" && path === "/api/brief") {
        console.log(JSON.stringify({ event: "read_key_used", agent: readAuth.agent, profile: readAuth.profile, method, path }));
        return jsonResponse(await getAgentBrief(env));
      }
      if (method === "GET" && path === "/api/incidents") {
        console.log(JSON.stringify({ event: "read_key_used", agent: readAuth.agent, profile: readAuth.profile, method, path }));
        return await incidentsResponse(env);
      }
      if (method === "GET" && path === "/api/estop") {
        console.log(JSON.stringify({ event: "read_key_used", agent: readAuth.agent, profile: readAuth.profile, method, path }));
        return await estopResponse(env);
      }
      if (method === "GET" && path === "/api/capabilities") {
        console.log(JSON.stringify({ event: "read_key_used", agent: readAuth.agent, profile: readAuth.profile, method, path }));
        return await capabilitiesResponse(request, env, readAuth);
      }
      console.log(JSON.stringify({ event: "read_key_denied", agent: readAuth.agent, profile: readAuth.profile, method, path }));
      return jsonResponse(
        {
          error: "token_scope_denied",
          scope: "hub_read",
          profile: readAuth.profile,
          allowed: [...READ_TOKEN_REST_ROUTES, "POST /mcp"],
        },
        403,
      );
    }

    if (path === "/mcp") {
      return await handleMcp(request, env);
    }

    if (method === "POST" && path === "/api/test-tail-error") {
      throw new Error("Synthetic tail-monitor verification error (POST /api/test-tail-error)");
    }

    // The Paperclip server's copy of Josh's alert choices, so they still apply when the hub is unreachable.
    if (method === "GET" && path === "/api/alert-settings") {
      const settings = await serverAlertSettings(env).catch(() => null);
      return jsonResponse(settings ?? { error: "settings_unavailable" }, settings ? 200 : 503, { "cache-control": "no-store" });
    }
    // The Paperclip server's sweeper reads this and closes the tasks, because Paperclip lets the hub open a task but not close it.
    if (method === "GET" && path === "/api/alerts/cleared") {
      const list = await clearedAlerts(env).catch(() => null);
      return jsonResponse(list ?? { error: "cleared_alerts_unavailable" }, list ? 200 : 503, { "cache-control": "no-store" });
    }
    if (method === "POST" && path === "/api/checkin") {
      return await handleCheckinPost(request, env);
    }
    if (method === "GET" && path === "/api/checkin") {
      return await handleCheckinGet(url, env);
    }

    if ((method === "GET" || method === "POST") && path === "/api/approvals") {
      return await handleApprovals(request, env, url);
    }
    if (method === "POST" && path === "/api/approvals/claim") {
      return await handleApprovals(request, env, url);
    }
    const refusal = /^\/api\/approvals\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})\/refusal$/.exec(path);
    if (method === "POST" && refusal) return await handleApprovals(request, env, url, refusal[1]);

    if (method === "POST" && path === "/api/backup-gate") return await handleBackupGatePost(request, env);
    if (method === "POST" && path === "/api/registry-status") return await handleRegistryStatusPost(request, env);
    if (method === "POST" && path === "/api/rules-check") return await handleRuleResultsPost(request, env);
    if (method === "POST" && path === "/api/rules-manual") return await handleRuleManualPost(request, env);
    if (method === "POST" && path === "/api/docs") return await handleDocPost(request, env);
    if (method === "POST" && path === "/api/rules-refresh") return await handleRulesRefreshPost(env);

    if (method === "GET" && path === "/api/capabilities") {
      return await capabilitiesResponse(request, env, null);
    }

    if (method === "GET" && path === "/api/status") {
      return await statusResponse(env);
    }

    if (method === "GET" && path === "/api/brief") {
      return jsonResponse(await getAgentBrief(env));
    }

    if (method === "GET" && path === "/api/digest") {
      return jsonResponse(await buildCommandDigest(env, Date.now(), false));
    }

    if (method === "POST" && path === "/api/digest/send") {
      const estopBlocked = await checkEstopHttpGate(env);
      if (estopBlocked) return estopBlocked;
      return jsonResponse(await sendCommandDigest(env));
    }

    if (method === "GET" && path === "/api/incidents") return await incidentsResponse(env);

    if (method === "GET" && path === "/api/estop") {
      return await estopResponse(env);
    }

    if (method === "POST" && path === "/api/estop/stop") {
      const body = (await parseJsonObject(request)) || {};
      const reason = typeof body.reason === "string" ? body.reason : undefined;
      const durationMs = typeof body.durationMs === "number" ? body.durationMs : undefined;
      const res = await setGlobalEstop(env, {
        reason,
        setBy: "edge-api:token",
        source: "edge-api",
        durationMs,
      });
      if (!res.ok) {
        const status = /durationMs/i.test(res.error) ? 400 : 500;
        return jsonResponse({ ok: false, error: "estop_set_failed", detail: res.error }, status);
      }
      return jsonResponse({ ok: true, stopped: true, state: res.state });
    }

    if (method === "POST" && (path === "/api/estop/go" || path === "/api/estop/release")) {
      return jsonResponse(
        {
          error: "agent_release_denied",
          detail: "Only Josh may release ESTOP via Telegram DM /go",
        },
        403,
      );
    }

    if (method === "POST" && path === "/api/monitor/check") {
      const result = await runMonitorCycle(env, { flushInboxIfHealthy: false, notifyOnTransition: false });
      return jsonResponse({ ok: true, ...result });
    }

    if (method === "GET" && path === "/api/monitor/deadman") {
      const deadman = await evaluateCloudDeadManAlarm(env, { notify: false });
      return jsonResponse({ ok: deadman.ok, deadman });
    }

    const browserMatch = /^\/api\/browser\/(markdown|content|screenshot|pdf|links)$/.exec(path);
    if (browserMatch && method === "POST") {
      const estopBlocked = await checkEstopHttpGate(env);
      if (estopBlocked) return estopBlocked;
      const body = await parseJsonObject(request);
      if (!body || typeof body.url !== "string" || !body.url.trim()) {
        return jsonResponse({ error: "invalid_request", detail: "JSON body with non-empty url is required" }, 400);
      }
      const { url: rawUrl, ...options } = body;
      try {
        assertSafeReadUrl(rawUrl as string);
      } catch (err) {
        return jsonResponse(
          { error: "invalid_url", detail: err instanceof Error ? err.message : "Invalid URL" },
          400,
        );
      }
      return await runBrowserAction(env, browserMatch[1] as BrowserQuickAction, rawUrl as string, options);
    }

    if (method === "GET" && path === "/api/inbox") {
      const status = url.searchParams.get("status") || undefined;
      const limitRaw = url.searchParams.get("limit");
      const parsedLimit = limitRaw ? Number(limitRaw) : undefined;
      const limit = parsedLimit !== undefined && Number.isFinite(parsedLimit) ? parsedLimit : undefined;
      const state = getHubState(env);
      const items = await state.listItems(status, limit);
      // Counts and timestamps only; the listing above is capped at 100 rows, so this shows the whole stuck picture.
      const stuck = await state.getInboxStuck().catch(() => null);
      return jsonResponse({ ok: true, items, ...(stuck ? { stuck_count: stuck.count, stuck_breakdown: stuck.breakdown } : {}) });
    }

    if (method === "POST" && path === "/api/inbox/enqueue") {
      const estopBlocked = await checkEstopHttpGate(env);
      if (estopBlocked) return estopBlocked;
      const body = await parseJsonObject(request);
      if (!body) {
        return jsonResponse({ error: "invalid_request", detail: "Valid JSON object required" }, 400);
      }
      const title = typeof body.title === "string" ? body.title.trim() : "";
      const itemBody = typeof body.body === "string" ? body.body.trim() : "";
      if (!title || !itemBody) {
        return jsonResponse({ error: "invalid_request", detail: "title and body are required" }, 400);
      }

      if (
        body.target !== undefined &&
        body.target !== null &&
        body.target !== "inbox" &&
        body.target !== "paperclip" &&
        body.target !== "pc-mail-cmd"
      ) {
        return jsonResponse({ error: "invalid_request", detail: "target must be 'inbox', 'paperclip', or 'pc-mail-cmd'" }, 400);
      }
      const clientProfile = resolveClientProfile(request);
      if (!isInboxTargetAllowedForClient(clientProfile, body.target, env)) {
        return jsonResponse(
          { error: "client_tool_denied", detail: `Client '${clientProfile}' is not allowlisted for pc-cmd enqueue` },
          403,
        );
      }
      if (
        body.priority !== undefined &&
        body.priority !== null &&
        (typeof body.priority !== "string" || !VALID_PRIORITIES.has(body.priority))
      ) {
        return jsonResponse(
          { error: "invalid_request", detail: "priority must be one of: low, normal, high, critical" },
          400,
        );
      }

      const id = typeof body.id === "string" && body.id.trim() ? body.id.trim() : crypto.randomUUID();
      const source = typeof body.source === "string" && body.source.trim() ? body.source.trim() : "api";
      const priority =
        typeof body.priority === "string" ? (body.priority as IntakeMessage["priority"]) : "normal";
      const target: IntakeMessage["target"] =
        body.target === "paperclip" || body.target === "pc-mail-cmd" ? body.target : "inbox";

      let normalizedTitle = title;
      let normalizedBody = itemBody;
      if (target === "pc-mail-cmd") {
        if (matchesClinicalPolicy(`${title}\n${itemBody}`)) {
          return jsonResponse({ error: "blocked_clinical_policy", detail: "Blocked by WA Health / clinical privacy policy" }, 400);
        }
        try {
          const parsedCmd = JSON.parse(itemBody);
          const validated = validatePcMailCommand(parsedCmd);
          normalizedBody = JSON.stringify(validated);
          normalizedTitle = `pc-cmd: ${validated.cmd}${validated.ref ? ` ${validated.ref}` : ""}`;
        } catch (err) {
          return jsonResponse(
            { error: "invalid_pc_cmd", detail: err instanceof Error ? err.message : "Invalid pc-mail-cmd" },
            400,
          );
        }
      }

      const item = await getHubState(env).enqueueItem({
        id,
        source,
        title: normalizedTitle,
        body: normalizedBody,
        priority,
        target,
      });

      if (body.deliverAsync === true) {
        const message: IntakeMessage = {
          id: item.id,
          source: item.source,
          title: item.title,
          body: item.body,
          priority,
          target,
        };
        await env.INTAKE_QUEUE.send(message);
      }

      return jsonResponse({ ok: true, queued: true, item }, 202);
    }

    if (method === "POST" && path === "/api/pc-cmd/enqueue") {
      const clientProfile = resolveClientProfile(request);
      if (!isToolAllowedForClient(clientProfile, "edge_pc_cmd_enqueue", env)) {
        return jsonResponse(
          {
            error: "client_tool_denied",
            detail: `Client '${clientProfile}' is not allowlisted for pc-cmd enqueue`,
          },
          403,
        );
      }
      const estop = await readStopGate(env);
      if (estop.stopped || estop.corrupt) {
        return jsonResponse(
          {
            error: estop.corrupt ? "estop_corrupt_stop" : "estop_active",
            detail: estop.corrupt
              ? "Global ESTOP state is corrupt/unavailable (fail-closed STOP)"
              : `Global ESTOP is active: ${estop.reason || "Manual emergency stop"}`,
            estop: { stopped: estop.stopped, corrupt: estop.corrupt, effective_expiry: estop.effective_expiry },
          },
          423,
        );
      }
      const body = await parseJsonObject(request);
      if (!body) {
        return jsonResponse({ error: "invalid_request", detail: "Valid JSON object required" }, 400);
      }
      const cmdInput: Record<string, unknown> = { cmd: body.cmd };
      if (body.ref !== undefined) cmdInput.ref = body.ref;
      if (body.when !== undefined) cmdInput.when = body.when;
      let command;
      try {
        command = validatePcMailCommand(cmdInput);
      } catch (err) {
        return jsonResponse(
          { error: "invalid_pc_cmd", detail: err instanceof Error ? err.message : "Invalid pc-mail-cmd" },
          400,
        );
      }
      const item = await getHubState(env).enqueueItem({
        id: typeof body.id === "string" && body.id.trim() ? body.id.trim() : crypto.randomUUID(),
        source: typeof body.source === "string" && body.source.trim() ? body.source.trim() : "api",
        title: `pc-cmd: ${command.cmd}${command.ref ? ` ${command.ref}` : ""}`,
        body: JSON.stringify(command),
        priority: "high",
        target: "pc-mail-cmd",
      });
      const flush = body.deliverNow === false ? null : await flushPcMailCommandQueue(env);
      let workflow: { id: string; status: unknown } | null = null;
      if (body.startWorkflow === true && (!flush || flush.failed > 0)) {
        const inst = await env.EDGE_WORKFLOW.create({ params: { kind: "pc-cmd-deliver", maxAttempts: 3 } });
        workflow = { id: inst.id, status: await inst.status() };
      }
      return jsonResponse({ ok: true, queued: true, item, command, flush, workflow }, 202);
    }

    if (method === "POST" && path === "/api/pc-cmd/readonly") {
      const estopBlocked = await checkEstopHttpGate(env);
      if (estopBlocked) return estopBlocked;
      if (!isReadonlyPcCmdEnabled(env)) {
        return jsonResponse(
          {
            error: "readonly_pc_cmd_disabled_pending_s3_access",
            detail: "Read-only PC command endpoint remains disabled until Sitting S3 Cloudflare Access approval.",
          },
          403,
        );
      }
      const clientProfile = resolveClientProfile(request);
      if (!isToolAllowedForClient(clientProfile, "edge_pc_readonly_cmd", env)) {
        return jsonResponse(
          {
            error: "client_tool_denied",
            detail: `Client '${clientProfile}' is not allowlisted for read-only PC commands`,
          },
          403,
        );
      }
      const body = await parseJsonObject(request);
      if (!body) {
        return jsonResponse({ error: "invalid_request", detail: "Valid JSON object required" }, 400);
      }
      let validated;
      try {
        validated = validateReadonlyPcCommand(body);
      } catch (err) {
        return jsonResponse(
          { error: "invalid_readonly_pc_cmd", detail: err instanceof Error ? err.message : "Invalid command" },
          400,
        );
      }
      const result = await executeReadonlyPcCommand(env, validated.cmd, { route: "primary" });
      return jsonResponse(result, result.ok ? 200 : 502);
    }

    if (method === "POST" && path === "/api/grok-box/route") {
      const estopBlocked = await checkEstopHttpGate(env);
      if (estopBlocked) return estopBlocked;
      if (!isGrokBoxRouteEnabled(env)) {
        return jsonResponse(
          {
            error: "grok_box_route_disabled_pending_s3_access",
            detail: "2nd non-SSH Grok-box route hook is staged and disabled until Sitting S3 approval.",
          },
          403,
        );
      }
      const clientProfile = resolveClientProfile(request);
      if (!isToolAllowedForClient(clientProfile, "edge_pc_readonly_cmd", { ENABLE_READONLY_PC_CMD: "true" })) {
        return jsonResponse(
          {
            error: "client_tool_denied",
            detail: `Client '${clientProfile}' is not allowlisted for grok-box route`,
          },
          403,
        );
      }
      const body = await parseJsonObject(request);
      if (!body) {
        return jsonResponse({ error: "invalid_request", detail: "Valid JSON object required" }, 400);
      }
      let validated;
      try {
        validated = validateReadonlyPcCommand(body);
      } catch (err) {
        return jsonResponse(
          { error: "invalid_readonly_pc_cmd", detail: err instanceof Error ? err.message : "Invalid command" },
          400,
        );
      }
      const result = await executeReadonlyPcCommand(env, validated.cmd, { route: "grok-box" });
      return jsonResponse(result, result.ok ? 200 : 502);
    }

    if (method === "POST" && path === "/api/pc-cmd/flush") {
      const estop = await readStopGate(env);
      if (estop.stopped || estop.corrupt) {
        return jsonResponse(
          {
            error: estop.corrupt ? "estop_corrupt_stop" : "estop_active",
            detail: estop.corrupt
              ? "Global ESTOP state is corrupt/unavailable (fail-closed STOP)"
              : `Global ESTOP is active: ${estop.reason || "Manual emergency stop"}`,
            estop: { stopped: estop.stopped, corrupt: estop.corrupt, effective_expiry: estop.effective_expiry },
          },
          423,
        );
      }
      const result = await flushPcMailCommandQueue(env);
      return jsonResponse({ ok: true, ...result });
    }

    if (method === "POST" && path === "/api/inbox/flush") {
      const estopBlocked = await checkEstopHttpGate(env);
      if (estopBlocked) return estopBlocked;
      const result = await flushPaperclipInbox(env);
      return jsonResponse({ ok: true, ...result });
    }

    if (method === "POST" && path === "/api/inbox/drain") {
      const estopBlocked = await checkEstopHttpGate(env);
      if (estopBlocked) return estopBlocked;
      const body = (await parseJsonObject(request)) || {};
      const ttlHours =
        typeof body.ttlHours === "number" && Number.isFinite(body.ttlHours) && body.ttlHours > 0
          ? body.ttlHours
          : INBOX_TTL_HOURS;
      const limit =
        typeof body.limit === "number" && Number.isFinite(body.limit) && body.limit >= 1
          ? Math.min(1000, Math.floor(body.limit))
          : undefined;
      const dryRun = body.dryRun === true;
      const result = await drainExpiredInboxItems(env, ttlHours, { limit, dryRun });
      return jsonResponse({ ok: true, ttlHours, ...result });
    }

    if (method === "POST" && path === "/api/inbox/retire") {
      const estopBlocked = await checkEstopHttpGate(env);
      if (estopBlocked) return estopBlocked;
      const body = (await parseJsonObject(request)) || {};
      const requested = typeof body.ttlHours === "number" && Number.isFinite(body.ttlHours) ? body.ttlHours : INBOX_TTL_HOURS;
      const ttlHours = Math.min(24 * 365, Math.max(48, requested));
      const result = await getHubState(env).retireStuckInboxItems({ ttlHours, dryRun: body.dryRun === true });
      return jsonResponse({ ok: true, ttlHours, ...result });
    }

    if (method === "POST" && path === "/api/inbox/bridge") {
      const estopBlocked = await checkEstopHttpGate(env);
      if (estopBlocked) return estopBlocked;
      const body = (await parseJsonObject(request)) || {};
      const result = await bridgeInboxAlerts(env, { dryRun: body.dryRun === true });
      return jsonResponse({ ok: true, ...result });
    }

    if (method === "GET" && path === "/api/health") {
      return jsonResponse(await collectHealth(env));
    }

    const ackMatch = /^\/api\/inbox\/([^/]+)\/ack$/.exec(path);
    if (ackMatch && method === "POST") {
      const id = safeDecodeUriSegment(ackMatch[1]);
      if (!id) return jsonResponse({ error: "invalid_id" }, 400);
      return jsonResponse({ ok: await getHubState(env).ackItem(id), id });
    }

    if (method === "POST" && path === "/api/workflows/run") {
      const estop = await readStopGate(env);
      if (estop.stopped || estop.corrupt) {
        return jsonResponse(
          {
            error: estop.corrupt ? "estop_corrupt_stop" : "estop_active",
            detail: estop.corrupt
              ? "Global ESTOP state is corrupt/unavailable (fail-closed STOP)"
              : `Global ESTOP is active: ${estop.reason || "Manual emergency stop"}`,
            estop: { stopped: estop.stopped, corrupt: estop.corrupt, effective_expiry: estop.effective_expiry },
          },
          423,
        );
      }
      const body = await parseJsonObject(request);
      if (!body) {
        return jsonResponse({ error: "invalid_request", detail: "Valid JSON object required" }, 400);
      }
      let payload: JobPayload;
      try {
        payload = validateWorkflowPayload(body);
      } catch (err) {
        return jsonResponse(
          { error: "invalid_workflow_payload", detail: err instanceof Error ? err.message : "Invalid payload" },
          400,
        );
      }
      const inst = await env.EDGE_WORKFLOW.create({ id: crypto.randomUUID(), params: payload });
      return jsonResponse({ ok: true, id: inst.id, status: await inst.status() }, 202);
    }

    const workflowMatch = /^\/api\/workflows\/([^/]+)$/.exec(path);
    if (workflowMatch && method === "GET") {
      const id = safeDecodeUriSegment(workflowMatch[1]);
      if (!id) return jsonResponse({ error: "invalid_id" }, 400);
      try {
        const inst = await env.EDGE_WORKFLOW.get(id);
        return jsonResponse({ ok: true, id, ...(await inst.status()) });
      } catch (err) {
        const detail = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 240);
        return jsonResponse({ error: "workflow_not_found", id, detail }, 404);
      }
    }

    if (method === "GET" && path === "/api/webhooks/github-workflow-effects") {
      const id = url.searchParams.get("id") || "";
      if (!/^wh_github_workflow_(?:[1-9][0-9]{0,15}_){3}completed_(?:failure|timed_out|action_required)$/.test(id)) {
        return jsonResponse({ error: "invalid_github_workflow_id" }, 400);
      }
      const effects = await getHubState(env).getUnresolvedGithubWorkflowEffects(id);
      return jsonResponse({ ok: true, id, effects }, 200, { "cache-control": "no-store" });
    }

    if (method === "GET" && path === "/api/webhooks/recent") {
      const events = await getHubState(env).getRecentWebhooks(25);
      return jsonResponse({ ok: true, events });
    }

    if (method === "GET" && path === "/api/ai-gateway") {
      return jsonResponse({ ok: true, ...getAiGatewayInfo(env) });
    }

    if (method === "GET" && path === "/api/backups") {
      const limitRaw = url.searchParams.get("limit");
      const parsedLimit = limitRaw ? Number(limitRaw) : undefined;
      const limit = parsedLimit !== undefined && Number.isFinite(parsedLimit) ? parsedLimit : undefined;
      const backups = await listBackups(env, limit);
      return jsonResponse({ ok: true, backups });
    }

    if (method === "PUT" && path === "/api/backups") {
      const body = await parseJsonObject(request, 2_850_000);
      if (!body) {
        return jsonResponse({ error: "invalid_request", detail: "Valid JSON object required" }, 400);
      }
      try {
        const meta = await putEncryptedBackup(env, body as unknown as BackupUploadRequest);
        return jsonResponse({ ok: true, backup: meta }, 201);
      } catch (err) {
        const detail = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 240);
        const status = /exceeds/i.test(detail) ? 413 : 400;
        return jsonResponse({ error: status === 413 ? "payload_too_large" : "invalid_backup", detail }, status);
      }
    }

    const backupMatch = /^\/api\/backups\/([^/]+)$/.exec(path);
    if (backupMatch && method === "GET") {
      const id = safeDecodeUriSegment(backupMatch[1]);
      if (!id) return jsonResponse({ error: "invalid_id" }, 400);
      const stored = await getEncryptedBackup(env, id);
      if (!stored) {
        return jsonResponse({ error: "backup_not_found", id }, 404);
      }
      return jsonResponse({
        ok: true,
        id: stored.meta.id,
        meta: stored.meta,
        ciphertextB64: stored.ciphertextB64,
        ivB64: stored.ivB64,
        sha256: stored.sha256,
        keyVersion: stored.keyVersion,
      });
    }

    if (method === "GET" && path === "/api/emails/recent") {
      const limitRaw = url.searchParams.get("limit");
      const parsedLimit = limitRaw ? Number(limitRaw) : undefined;
      const limit = parsedLimit !== undefined && Number.isFinite(parsedLimit) ? parsedLimit : undefined;
      const events = await getHubState(env).listEmailEvents(limit);
      return jsonResponse({ ok: true, events });
    }

    if (method === "POST" && path === "/api/email/ingest") {
      const estop = await readStopGate(env);
      if (estop.stopped || estop.corrupt) {
        return jsonResponse(
          {
            error: estop.corrupt ? "estop_corrupt_stop" : "estop_active",
            detail: estop.corrupt
              ? "Global ESTOP state is corrupt/unavailable (fail-closed STOP)"
              : `Global ESTOP is active: ${estop.reason || "Manual emergency stop"}`,
            estop: { stopped: estop.stopped, corrupt: estop.corrupt, effective_expiry: estop.effective_expiry },
          },
          503,
        );
      }
      const body = await parseJsonObject(request);
      const hasSubjectOrText =
        body !== null &&
        ((typeof body.subject === "string" && body.subject.trim().length > 0) ||
          (typeof body.text === "string" && body.text.trim().length > 0) ||
          (typeof body.html === "string" && body.html.trim().length > 0));
      if (!body || typeof body.from !== "string" || !body.from.trim() || !hasSubjectOrText) {
        return jsonResponse({ error: "invalid_request", detail: "from and subject or text are required" }, 400);
      }
      const dryRunHeader = (request.headers.get("x-dry-run") || "").trim().toLowerCase() === "true";
      const dryRun = dryRunHeader || body.dryRun === true || body.dry_run === true;
      const headers =
        body.headers && typeof body.headers === "object" && !Array.isArray(body.headers)
          ? (body.headers as Record<string, string>)
          : undefined;
      const target = body.target === "inbox" ? "inbox" : "paperclip";
      const input: EmailIngestInput = {
        from: body.from,
        to: typeof body.to === "string" ? body.to : undefined,
        subject: typeof body.subject === "string" ? body.subject : "",
        text: typeof body.text === "string" ? body.text : undefined,
        html: typeof body.html === "string" ? body.html : undefined,
        headers,
        dryRun,
        target,
      };
      const result = await ingestStructuredEmail(env, input);
      return jsonResponse(result, result.accepted ? 202 : 200);
    }

    if (method === "POST" && path === "/api/voice-note") {
      return await handleVoiceNote(request, env, url);
    }

    if (method === "GET" && path === "/api/watchers") {
      return jsonResponse({ ok: true, watchers: await listWatchers(env) });
    }

    if (method === "POST" && path === "/api/watchers/check") {
      const estop = await readStopGate(env);
      if (estop.stopped || estop.corrupt) {
        return jsonResponse(
          {
            error: estop.corrupt ? "estop_corrupt_stop" : "estop_active",
            detail: estop.corrupt
              ? "Global ESTOP state is corrupt/unavailable (fail-closed STOP)"
              : `Global ESTOP is active: ${estop.reason || "Manual emergency stop"}`,
            estop: { stopped: estop.stopped, corrupt: estop.corrupt, effective_expiry: estop.effective_expiry },
          },
          503,
        );
      }
      const body = (await parseJsonObject(request)) || {};
      const ids = Array.isArray(body.ids)
        ? body.ids.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        : undefined;
      const notify = typeof body.notify === "boolean" ? body.notify : true;
      const result = await checkWatchers(env, { ids, notify });
      return jsonResponse(result);
    }

    if (method === "POST" && path === "/api/share/create") {
      const estopBlocked = await checkEstopHttpGate(env);
      if (estopBlocked) return estopBlocked;
      const body = await parseJsonObject(request, 7_500_000);
      if (!body) {
        return jsonResponse({ error: "invalid_request", detail: "Valid JSON object required" }, 400);
      }
      try {
        const created = await createShareLink(env, {
          filename: typeof body.filename === "string" ? body.filename : "",
          content: typeof body.content === "string" ? body.content : undefined,
          content_base64: typeof body.content_base64 === "string" ? body.content_base64 : undefined,
          content_type: typeof body.content_type === "string" ? body.content_type : undefined,
          ttlHours: typeof body.ttlHours === "number" ? body.ttlHours : undefined,
        });
        return jsonResponse(created, 201);
      } catch (err) {
        if (err instanceof ShareBlockedError) {
          return jsonResponse({ error: err.code, detail: err.message }, err.status);
        }
        const fullMsg = err instanceof Error ? err.message : String(err);
        const redactedFull = redactSecrets(fullMsg);
        const rawDetail = redactedFull.slice(0, 240);
        const status = /exceeds/i.test(rawDetail) ? 413 : 400;
        const code = /clinical privacy policy/i.test(rawDetail)
          ? "blocked_clinical_policy"
          : status === 413
            ? "payload_too_large"
            : "invalid_share";
        let detail = rawDetail;
        try {
          if (
            noticeBlocked(fullMsg, mayHoldPatientDetails)
            || noticeBlocked(redactedFull, mayHoldPatientDetails)
            || noticeBlocked(rawDetail, mayHoldPatientDetails)
            || checkCorePatientData(fullMsg).reasons.includes("secret")
            || checkCorePatientData(redactedFull).reasons.includes("secret")
            || checkCorePatientData(rawDetail).reasons.includes("secret")
          ) {
            detail = "Share request rejected";
          }
        } catch {
          detail = "Share request rejected";
        }
        return jsonResponse({ error: code, detail }, status);
      }
    }

    const shareDeleteMatch = /^\/api\/share\/([^/]+)$/.exec(path);
    if (shareDeleteMatch && method === "DELETE") {
      const token = safeDecodeUriSegment(shareDeleteMatch[1]);
      if (!token) return jsonResponse({ error: "invalid_token" }, 400);
      try {
        const revoked = await revokeShareLink(env, token);
        return jsonResponse(revoked, revoked.ok ? 200 : 404);
      } catch (err) {
        return jsonResponse(
          { error: "invalid_token", detail: err instanceof Error ? err.message : "Invalid token" },
          400,
        );
      }
    }

    return jsonResponse({ error: "not_found" }, 404);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        return jsonResponse({ error: "payload_too_large", detail: err.message }, 413);
      }
      const reportPromise = reportWorkerCrash(env, "josh-edge-hub", err, {
        path,
        status: 500,
        outcome: "exception",
      });
      if (typeof ctx?.waitUntil === "function") {
        ctx.waitUntil(reportPromise);
      } else {
        await reportPromise;
      }
      return jsonResponse(
        {
          error: "internal_error",
          detail: redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 200),
        },
        500,
      );
    }
  },

  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    if (controller.cron === "0 1 * * *") {
      ctx.waitUntil(
        Promise.allSettled([
          runHubDailyChecks(env, () => listCheckins(env, controller.scheduledTime), controller.scheduledTime).catch(async (err) => {
            await reportWorkerCrash(env, "josh-edge-hub", err, { path: "scheduled:hub_daily", status: 500, outcome: "exception" });
          }),
          settingOn(env, "job_guidelines").then((on) => (on ? checkWatchers(env, { notify: true }) : null)).catch(async (err) => {
            await reportWorkerCrash(env, "josh-edge-hub", err, {
              path: "scheduled:watchers",
              status: 500,
              outcome: "exception",
            });
            throw err;
          }),
          pruneOpsDb(env, { monitorRetentionDays: 30, noiseRetentionDays: 7 }).catch(async (err) => {
            await reportWorkerCrash(env, "josh-edge-hub", err, {
              path: "scheduled:ops_db_prune",
              status: 500,
              outcome: "exception",
            });
            throw err;
          }),
          purgeExpiredApprovals(env),
          checkPaperclipBackupFreshness(env, { notify: true }).catch(async (err) => {
            await reportWorkerCrash(env, "josh-edge-hub", err, {
              path: "scheduled:paperclip_backup_check",
              status: 500,
              outcome: "exception",
            });
            throw err;
          }),
          checkHubSnapshotFreshness(env).catch(async (err) => {
            await reportWorkerCrash(env, "josh-edge-hub", err, {
              path: "scheduled:hub_snapshot_check",
              status: 500,
              outcome: "exception",
            });
            throw err;
          }),
          checkHermesBackupFreshness(env, { notify: true }).catch(async (err) => {
            await reportWorkerCrash(env, "josh-edge-hub", err, {
              path: "scheduled:hermes_backup_check",
              status: 500,
              outcome: "exception",
            });
            throw err;
          }),
          checkReportedBackups(env, controller.scheduledTime).catch(async (err) => {
            await reportWorkerCrash(env, "josh-edge-hub", err, { path: "scheduled:reported_backup_check", status: 500, outcome: "exception" });
            throw err;
          }),
        ]),
      );
      return;
    }
    // Jobs whose errors are caught below so the others can go on. The outside watch must still hear about them.
    const failedJobs: string[] = [];
    // For a failure the next run can't show again: a lost alert, or a step that runs only once an hour.
    let failNow = false;
    // Optional morning digest. Separate from the run the outside watch waits on, so a slow send cannot delay that ping.
    ctx.waitUntil(
      flushDecisionRound(env, controller.scheduledTime).catch((err) => {
        console.log(`[decision-round] failed: ${err instanceof Error ? err.message : String(err)}`);
      }),
    );
    ctx.waitUntil(
      flushCommandDigest(env, controller.scheduledTime, Date.now()).catch((err) => {
        console.log(`[command-digest] failed: ${err instanceof Error ? err.message : String(err)}`);
      }),
    );
    ctx.waitUntil(
      Promise.allSettled([
        // Beside the monitor cycle, so a slow Telegram never delays it, and ahead of it, so the list is read before this run adds to it.
        // If the list can't be read, the state object is down and the monitor cycle below reports that.
        resendRefusedAlerts(env).catch(() => true).then((ok) => {
          if (ok) return;
          failNow = true;
          failedJobs.push("telegram-retry");
        }),
        // The state object's own timer sends these on time. This catches any it missed.
        sendDueTunnelNotices(env, getHubState(env)).catch(() => { failedJobs.push("tunnel-hold"); }),
        hubV3Cycle(env, {
          hourly: new Date(controller.scheduledTime).getUTCMinutes() < 5,
          onHourlyFailure: () => { failNow = true; },
        }).catch(async (err) => {
          failedJobs.push("hub-v3");
          await reportWorkerCrash(env, "josh-edge-hub", err, {
            path: "scheduled:hub_v3",
            status: 500,
            outcome: "exception",
          });
        }),
        // Never throws. A failed pull is kept with its time and shown on the map itself.
        new Date(controller.scheduledTime).getUTCMinutes() < 5 ? refreshHubMap(env) : Promise.resolve(null),
        recordEdgeSelfCheckins(env, controller.scheduledTime).catch((err) => {
          console.log(`[edge-self-checkin] failed: ${err instanceof Error ? err.message : String(err)}`);
        }),
        checkEstopReminderAndExpiry(env).catch(async (err) => {
          await reportWorkerCrash(env, "josh-edge-hub", err, {
            path: "scheduled:estop",
            status: 500,
            outcome: "exception",
          });
          throw err;
        }),
        (async () => {
          const estop = await readStopGate(env);
          const flushInboxIfHealthy = !(estop.stopped || estop.corrupt);
          if (!flushInboxIfHealthy) {
            console.log(
              `[estop] Scheduled monitor cycle running with flush disabled (${estop.corrupt ? "corrupt_fail_closed" : estop.reason || "active"})`,
            );
          }
          const digest = await flushAlertDigest(env, controller.scheduledTime, Date.now()).catch(async (err) => {
            failedJobs.push("alert-digest");
            await reportWorkerCrash(env, "josh-edge-hub", err, {
              path: "scheduled:alert_digest",
              status: 500,
              outcome: "exception",
            });
          });
          if (digest?.error) failedJobs.push("alert-digest");
          await reportEndedSilences(env, async (text) => (await sendTelegramMessage(env, text)).ok, Date.now());
          const cycle = await runMonitorCycle(env, {
            flushInboxIfHealthy, notifyOnTransition: true, repairThenAlert: true, onLostAlert: () => { failNow = true; },
          });
          failedJobs.push(...cycle.failedJobs);
          if (cycle.inboxDrain && cycle.githubArchived !== null) {
            await env.OAUTH_KV?.put(INBOX_DRAIN_PULSE_KEY, new Date().toISOString());
          }
          // Only the scheduler advances its heartbeat, after checking the preceding run. KV allows one write a second per
          // key, so just after an alarm this write can be refused: the next run records it, and this run didn't fail.
          await evaluateCloudDeadManAlarm(env, { notify: true });
          await recordCloudHeartbeat(env, "monitor-cycle").catch(() => {});
        })().catch(async (err) => {
          await reportWorkerCrash(env, "josh-edge-hub", err, {
            path: "scheduled",
            status: 500,
            outcome: "exception",
          });
          throw err;
        }),
        // Paperclip issue cache for search_everywhere (rebuilds at most every 10 min). A failure leaves the old copy;
        // search falls back to the live Paperclip search once the copy is over an hour old.
        refreshPaperclipIssueCacheIfDue(env).catch((err) => {
          console.log(`[paperclip-cache] refresh failed: ${err instanceof Error ? err.message : String(err)}`);
        }),
        // Money tiles (spend meter and per-agent cost), at most every 30 min. A failed read keeps the last good tile per tile, marked with the failure reason and its own as_of.
        refreshMoneyIfDue(env).catch((err) => {
          console.log(`[hub-money] refresh failed: ${err instanceof Error ? err.message : String(err)}`);
        }),
        // Every scheduled job with its last run and result, at most every 30 min. A failed read keeps the last good list.
        refreshJobsIfDue(env).catch((err) => {
          console.log(`[hub-jobs] refresh failed: ${err instanceof Error ? err.message : String(err)}`);
        }),
        // Dependency watch (F96): outside service status and tool versions, at most hourly. Never throws.
        runDependencyWatchIfDue(env, controller.scheduledTime).catch((err) => {
          console.log(`[dependency-watch] failed: ${err instanceof Error ? err.message : String(err)}`);
        }),
      ]).then((results) => {
        if (failedJobs.length) console.error(`[scheduled] failed jobs: ${failedJobs.join(", ")}`);
        return reportRunToOutsideWatch(env, !failedJobs.length && results.every((r) => r.status === "fulfilled"), failNow);
      }),
    );
  },

  async queue(batch: MessageBatch<IntakeMessage>, env: Env, ctx: ExecutionContext): Promise<void> {
    if (batch.queue && batch.queue !== "josh-edge-intake") {
      console.error(`[queue] Refusing to replay unexpected/DLQ queue '${batch.queue}' (${batch.messages.length} messages)`);
      const alertPromise = reportWorkerCrash(
        env,
        "josh-edge-hub",
        new Error(`Unexpected queue batch delivered to consumer: ${batch.queue} (${batch.messages.length} messages)`),
        { path: `queue:${batch.queue}`, status: 500, outcome: "dlq_refused" },
      );
      if (typeof ctx?.waitUntil === "function") ctx.waitUntil(alertPromise);
      else await alertPromise;
      for (const msg of batch.messages) msg.ack();
      return;
    }
    const state = getHubState(env);
    const estop = await readStopGate(env);
    for (const msg of batch.messages) {
      try {
        if ((estop.stopped || estop.corrupt) && !msg.body.dryRun) {
          // On final retry attempt before Cloudflare routes to the DLQ, park the item safely in DO inbox_items instead of draining into DLQ.
          // Preserve deferred GitHub workflow queue confirmation and owner alert (Paperclip/PC delivery stays held until ESTOP lifts).
          if (typeof msg.attempts === "number" && msg.attempts >= 3) {
            const item = await state.enqueueItem(msg.body);
            if (msg.body.githubWorkflowCompletion) await state.confirmGithubWorkflowQueued(item.id);
            if (msg.body.githubWorkflowCompletion && msg.body.githubWorkflowAlert) {
              await notifyGithubWorkflow(env, item.id, msg.body.githubWorkflowAlert, msg.body);
            }
            msg.ack();
          } else {
            msg.retry();
          }
          continue;
        }
        const item = await state.enqueueItem(msg.body);
        if (msg.body.githubWorkflowCompletion) await state.confirmGithubWorkflowQueued(item.id);
        if (item.target === "paperclip" && item.status === "queued" && !msg.body.dryRun) {
          const res = await deliverItemToPaperclip(env, item);
          if (!res.effectRecorded) {
            if (res.delivered) await state.markDelivered(item.id, res.remoteId ?? null);
            else await state.markAttemptFailed(item.id, res.error || "delivery_failed");
          }
        } else if (item.target === "pc-mail-cmd" && item.status === "queued" && !msg.body.dryRun) {
          const res = await deliverPcMailCommand(env, item);
          if (res.delivered) {
            await state.markDelivered(item.id, res.remoteId ?? null);
          } else {
            await state.markAttemptFailed(item.id, res.error || "pc_cmd_delivery_failed");
          }
        }
        if (msg.body.githubWorkflowCompletion && msg.body.githubWorkflowAlert) {
          await notifyGithubWorkflow(env, item.id, msg.body.githubWorkflowAlert, msg.body);
        }
        msg.ack();
      } catch (err) {
        const safeErr = redactSecrets(err instanceof Error ? err.message : String(err));
        console.error("Queue message processing failed", msg.id, safeErr);
        const crashPromise = reportWorkerCrash(env, "josh-edge-hub", err, {
          path: `queue:${batch.queue || "josh-edge-intake"}`,
          status: 500,
          outcome: "exception",
        });
        if (typeof ctx?.waitUntil === "function") {
          ctx.waitUntil(crashPromise);
        } else {
          await crashPromise;
        }
        if (/clinical privacy policy|pc-mail-cmd|cmd must be one of|requires ref|does not accept/i.test(safeErr)) {
          msg.ack();
        } else {
          msg.retry();
        }
      }
    }
  },

  async email(message: ForwardableEmailMessage, env: Env, _ctx: ExecutionContext): Promise<void> {
    await handleIncomingEmail(message, env);
  },
};
