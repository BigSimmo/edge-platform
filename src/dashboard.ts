import type { Env, IntakeMessage, JobPayload } from "./types";
import { collectHealth, renderHealthHtml } from "./health";
import {
  assertSafePublicUrl,
  jsonResponse,
  parseBoundedJsonObject,
  redactSecrets,
  resolveSecret,
  safeDecodeUriSegment,
  timingSafeEqualStr,
  validateWorkflowPayload,
} from "./security";
import { getHubState } from "./state";
import { checkEstopHttpGate, readAgentStops, readEstopState, resumeAgent, setGlobalEstop, stopAgent } from "./estop";
import { observedMonitorStatus } from "./monitorStatus";
import { flushPaperclipInbox, runMonitorCycle } from "./monitor";
import { renderMarkdownText } from "./browser";
import { listBackups } from "./backups";
import { ingestStructuredEmail } from "./email";

const CERT_CACHE_TTL_MS = 10 * 60 * 1000;
const CERT_REFRESH_COOLDOWN_MS = 30 * 1000;
const VALID_PRIORITIES = new Set<IntakeMessage["priority"]>(["low", "normal", "high", "critical"]);

interface CachedCertSet {
  certsUrl: string;
  fetchedAt: number;
  expiresAt: number;
  keys: Map<string, CryptoKey>;
}

interface AccessJwk extends JsonWebKey {
  kid?: string;
  alg?: string;
}

interface AccessCertsPayload {
  keys?: AccessJwk[];
  public_cert?: { kid?: string; cert?: string };
}

interface AccessJwtHeader {
  alg?: string;
  kid?: string;
}

interface AccessJwtPayload {
  aud?: string | string[];
  iss?: string;
  exp?: number;
  nbf?: number;
  email?: string;
  sub?: string;
}

export interface DashboardAuthResult {
  ok: true;
  via: "access" | "bearer";
  user: string;
  /** True only for a person's Access sign-in (it carries an email). Service tokens have none. */
  person?: boolean;
}

let certCache: CachedCertSet | null = null;

function normalizeTeamDomain(rawDomain: string | undefined): string {
  return (rawDomain || "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
}

function decodeBase64UrlToBytes(segment: string): Uint8Array {
  if (!segment || !/^[A-Za-z0-9_-]+$/.test(segment)) {
    throw new Error("Invalid base64url segment");
  }
  const padded = segment.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (segment.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function decodeBase64UrlJson<T>(segment: string): T {
  const bytes = decodeBase64UrlToBytes(segment);
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  return JSON.parse(text) as T;
}

async function fetchAccessCertKeys(certsUrl: string, forceRefresh = false): Promise<Map<string, CryptoKey>> {
  const now = Date.now();
  if (!forceRefresh && certCache && certCache.certsUrl === certsUrl && certCache.expiresAt > now) {
    return certCache.keys;
  }

  const resp = await fetch(certsUrl, {
    method: "GET",
    headers: { accept: "application/json" },
  });
  if (!resp.ok) {
    await resp.body?.cancel?.().catch(() => {});
    throw new Error(`Failed to fetch Access certs (${resp.status})`);
  }

  const data = (await resp.json()) as AccessCertsPayload;
  const keys = new Map<string, CryptoKey>();
  for (const jwk of data.keys || []) {
    if (!jwk || typeof jwk.kid !== "string" || !jwk.kid) continue;
    if (jwk.kty !== "RSA") continue;
    try {
      const cryptoKey = await crypto.subtle.importKey(
        "jwk",
        jwk,
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"],
      );
      keys.set(jwk.kid, cryptoKey);
    } catch {
      // Skip non-RS256 or unsupported JWK entries.
    }
  }

  if (keys.size === 0) {
    throw new Error("No valid RS256 JWKs returned from Access certs endpoint");
  }

  certCache = {
    certsUrl,
    fetchedAt: now,
    expiresAt: now + CERT_CACHE_TTL_MS,
    keys,
  };
  return keys;
}

async function verifyAccessJwt(
  token: string,
  env: Env,
  audOverride?: string,
  requireEmail = false,
): Promise<DashboardAuthResult | null> {
  const teamDomain = normalizeTeamDomain(env.ACCESS_TEAM_DOMAIN);
  const expectedAud = (audOverride ?? env.ACCESS_AUD ?? "").trim();
  if (!teamDomain || !expectedAud) return null;

  const parts = token.trim().split(".");
  if (parts.length !== 3) return null;

  try {
    const header = decodeBase64UrlJson<AccessJwtHeader>(parts[0]);
    if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid.trim()) {
      return null;
    }

    const expectedIss = `https://${teamDomain}`;
    const certsUrl = `${expectedIss}/cdn-cgi/access/certs`;

    let keys = await fetchAccessCertKeys(certsUrl, false);
    let verifyKey = keys.get(header.kid);
    if (!verifyKey && certCache && Date.now() - certCache.fetchedAt > CERT_REFRESH_COOLDOWN_MS) {
      keys = await fetchAccessCertKeys(certsUrl, true);
      verifyKey = keys.get(header.kid);
    }
    if (!verifyKey) return null;

    const signedBytes = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    const sigBytes = decodeBase64UrlToBytes(parts[2]);
    const validSig = await crypto.subtle.verify(
      { name: "RSASSA-PKCS1-v1_5" },
      verifyKey,
      sigBytes,
      signedBytes,
    );
    if (!validSig) return null;

    const payload = decodeBase64UrlJson<AccessJwtPayload>(parts[1]);
    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp) || payload.exp <= nowSec) {
      return null;
    }
    if (typeof payload.nbf === "number" && Number.isFinite(payload.nbf) && payload.nbf > nowSec + 60) {
      return null;
    }
    if (typeof payload.iss !== "string" || !timingSafeEqualStr(payload.iss, expectedIss)) {
      return null;
    }

    const audValues = Array.isArray(payload.aud)
      ? payload.aud.filter((a): a is string => typeof a === "string")
      : typeof payload.aud === "string"
        ? [payload.aud]
        : [];
    const audMatches = audValues.some((aud) => timingSafeEqualStr(aud, expectedAud));
    if (!audMatches) return null;

    const email = typeof payload.email === "string" ? payload.email.trim() : "";
    // Service-token sessions carry no email; an owner-only surface refuses them.
    if (requireEmail && !email) return null;
    const user =
      email ||
      (typeof payload.sub === "string" && payload.sub.trim()) ||
      "access-user";
    return { ok: true, via: "access", user, person: Boolean(email) };
  } catch {
    return null;
  }
}

async function verifyBearerFallback(request: Request, env: Env): Promise<DashboardAuthResult | null> {
  const expectedToken = await resolveSecret(env.EDGE_HUB_TOKEN, env.SS_EDGE_HUB_TOKEN);
  if (!expectedToken) return null;
  const authHeader = (request.headers.get("authorization") || "").trim();
  const match = /^Bearer\s+(.+)$/i.exec(authHeader);
  if (!match) return null;
  const supplied = match[1].trim();
  const nextToken = (env.EDGE_HUB_TOKEN_NEXT || "").trim();
  const matchesCurrent = timingSafeEqualStr(supplied, expectedToken);
  const matchesNext = nextToken.length > 0 && timingSafeEqualStr(supplied, nextToken);
  if (!(matchesCurrent || matchesNext)) return null;
  return { ok: true, via: "bearer", user: "bearer-token" };
}

/**
 * Verifies dashboard access via Cloudflare Access JWT (primary) or Bearer EDGE_HUB_TOKEN (fallback).
 */
export async function verifyDashboardAuth(
  request: Request,
  env: Env,
): Promise<DashboardAuthResult | Response> {
  const jwt = (request.headers.get("cf-access-jwt-assertion") || "").trim();
  if (jwt) {
    const accessOk = await verifyAccessJwt(jwt, env);
    if (accessOk) return accessOk;
  }

  const bearerOk = await verifyBearerFallback(request, env);
  if (bearerOk) return bearerOk;

  return jsonResponse(
    { error: "unauthorized", detail: "Valid Cloudflare Access assertion or Bearer token required" },
    401,
    { "www-authenticate": 'Bearer realm="josh-edge-hub"' },
  );
}

/**
 * Auth for the hub hostname. When HUB_ACCESS_AUD is set, the hub has its own owner-only Access app:
 * only a valid Access assertion for that audience that carries a person's email is accepted
 * (no service tokens, no Bearer fallback). When it is unset, the shared dashboard auth applies.
 * (B1 follow-up: fail closed on HUB_HOST without HUB_ACCESS_AUD once test/agentStop.test.ts is updated.)
 */
export async function verifyHubAuth(request: Request, env: Env): Promise<DashboardAuthResult | Response> {
  return env.HUB_ACCESS_AUD?.trim() ? verifyOwnerHubAuth(request, env) : verifyDashboardAuth(request, env);
}

export async function verifyOwnerHubAuth(request: Request, env: Env): Promise<DashboardAuthResult | Response> {
  const hubAud = (env.HUB_ACCESS_AUD || "").trim();
  const jwt = (request.headers.get("cf-access-jwt-assertion") || "").trim();
  if (hubAud && jwt) {
    const ok = await verifyAccessJwt(jwt, env, hubAud, true);
    if (ok) return ok;
  }
  return jsonResponse({ error: "unauthorized", detail: "Owner Cloudflare Access sign-in required" }, 401);
}

function parseJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  return parseBoundedJsonObject(request, 131072);
}

function buildAiGatewayInfo(env: Env) {
  const accountId = (env.CF_ACCOUNT_ID || "").trim() || "unconfigured";
  const gatewayId = (env.AI_GATEWAY_ID || "").trim() || "josh-ai-gateway";
  const baseUrl = `https://gateway.ai.cloudflare.com/v1/${accountId}/${gatewayId}`;
  return {
    accountId,
    gatewayId,
    baseUrl,
    endpoints: {
      compat: `${baseUrl}/compat/chat/completions`,
      openai: `${baseUrl}/openai`,
      anthropic: `${baseUrl}/anthropic`,
      googleAiStudio: `${baseUrl}/google-ai-studio`,
      workersAi: `${baseUrl}/workers-ai`,
    },
  };
}

function validateWorkflowInput(body: Record<string, unknown>): JobPayload {
  return validateWorkflowPayload(body);
}

/**
 * Minimal ESTOP-only backup page (replaces the retired Edge Hub dashboard UI). It exists for when the hub page is
 * broken. It shows the current ESTOP state and offers STOP only. Release stays Telegram DM /go (owner only), exactly
 * as on every other route: this page never clears a stop.
 */
function renderEstopHtml(nonce: string, auth: DashboardAuthResult): Response {
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
  const who = auth.via === "access" ? `Access (${auth.user})` : "Bearer Token";
  const whoJson = JSON.stringify(who).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#b91c1c" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#0b1220" media="(prefers-color-scheme: dark)">
<meta name="color-scheme" content="light dark">
<title>ESTOP backup switch</title>
<style nonce="${nonce}">
body{font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;margin:0;padding:calc(24px + env(safe-area-inset-top)) calc(24px + env(safe-area-inset-right)) calc(24px + env(safe-area-inset-bottom)) calc(24px + env(safe-area-inset-left));background:#f4f6f9;color:#0f172a}
@media (prefers-color-scheme:dark){body{background:#0b1220;color:#e6edf7}main{background:#111a2c!important;border-color:#26354f!important}}
main{max-width:34rem;margin:0 auto;background:#fff;border:1px solid #dbe3ee;border-radius:12px;padding:20px}
h1{font-size:1.25rem;margin:0 0 4px}
#state{font-size:1.4rem;font-weight:700;margin:16px 0 4px}
.ok{color:#166534}.bad{color:#b91c1c}
@media (prefers-color-scheme:dark){.ok{color:#4ade80}.bad{color:#f87171}}
p{margin:6px 0}.meta{opacity:.8;font-size:.9rem}
label{display:block;margin:14px 0 4px;font-weight:600}
input{width:100%;box-sizing:border-box;padding:10px;font:inherit;border:1px solid #94a3b8;border-radius:8px}
button{min-height:44px;padding:10px 18px;font:inherit;font-weight:700;border-radius:8px;border:2px solid #991b1b;background:#b91c1c;color:#fff;cursor:pointer;margin-top:14px}
button:disabled{opacity:.5;cursor:not-allowed}
h2{font-size:1.05rem;margin:22px 0 0}ul{list-style:none;padding:0;margin:10px 0}li{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:6px 0;border-top:1px solid #dbe3ee}li button{margin-top:0;background:transparent;color:inherit;border-color:#64748b}
button:focus-visible,input:focus-visible{outline:3px solid #0f62fe;outline-offset:2px}
a{color:inherit}
</style>
</head>
<body>
<main>
<h1>ESTOP backup switch</h1>
<p class="meta">Use this only if the hub page is broken. Signed in as <span id="who"></span>.</p>
<div id="state" role="status" aria-live="polite">Checking...</div>
<p id="detail" class="meta"></p>
<form id="f">
<label for="reason">Reason (optional)</label>
<input id="reason" maxlength="300" autocomplete="off">
<button type="submit" id="stop">STOP all agents</button>
</form>
<h2>Stop one agent</h2>
<p class="meta">This records a stop for readers to see. It is advisory until each agent's reader honours it; it does not instantly halt the agent.</p>
<form id="af">
<label for="aid">Agent name</label>
<input id="aid" maxlength="64" autocomplete="off" autocapitalize="none" spellcheck="false" pattern="[A-Za-z0-9][A-Za-z0-9_.-]{0,63}" required>
<button type="submit" id="astop">Stop this agent</button>
</form>
<ul id="alist" aria-label="Stopped agents"></ul>
<p id="amsg" class="meta" role="status" aria-live="polite"></p>
<p class="meta">To clear a stop, send /go to the Telegram bot. This page cannot clear a stop.</p>
<p class="meta"><a href="https://hub.joshsimpson.me">Back to the hub</a></p>
</main>
<script nonce="${nonce}">
(function(){
var who=${whoJson};document.getElementById("who").textContent=who;
var st=document.getElementById("state"),dt=document.getElementById("detail"),btn=document.getElementById("stop");
function show(d){
  var stopped=!!(d&&(d.stopped===true||d.corrupt===true));
  var known=!!(d&&d.httpOk===true&&(stopped||(d.ok===true&&d.stopped===false)));
  if(!known){st.textContent="State unavailable";st.className="bad";dt.textContent="Treat as stopped until confirmed.";return}
  st.textContent=d.corrupt?"STOPPED (state corrupt, fail-closed)":stopped?"STOPPED":"Clear: agents may run";
  st.className=stopped?"bad":"ok";
  dt.textContent=stopped?("Reason: "+(d.reason||"none")+(d.effective_expiry?" | expires "+d.effective_expiry:"")):"";
}
function agents(d){
  var ul=document.getElementById("alist");ul.replaceChildren();
  var a=(d&&d.agent_stops&&d.agent_stops.agents)||[];
  if(d&&d.agent_stops&&d.agent_stops.corrupt){document.getElementById("amsg").textContent="Per-agent stop list is unreadable: treat all agents as stopped."}
  a.forEach(function(x){var li=document.createElement("li"),sp=document.createElement("span"),b=document.createElement("button");
    sp.textContent=x.agent+(x.reason==="corrupt_entry"?" (corrupt entry, treated as stopped: Resume to repair)":" (stop recorded)");b.type="button";b.textContent="Resume "+x.agent;
    b.addEventListener("click",function(){agentCall("resume",x.agent)});li.append(sp,b);ul.append(li)});
}
function agentCall(kind,id){
  var m=document.getElementById("amsg");m.textContent="Working...";
  fetch("/dashboard-api/estop/agents/"+kind,{method:"POST",credentials:"same-origin",headers:{"content-type":"application/json"},body:JSON.stringify({agent:id})})
   .then(function(r){return r.json()}).then(function(d){m.textContent=d&&d.ok?(kind==="stop"?"Stop recorded for ":"Stop cleared for ")+id:"Failed: "+((d&&(d.detail||d.error))||"unknown");load()})
   .catch(function(){m.textContent="Failed: network error"});
}
document.getElementById("af").addEventListener("submit",function(e){e.preventDefault();agentCall("stop",document.getElementById("aid").value.trim())});
function load(){fetch("/dashboard-api/estop",{credentials:"same-origin",headers:{accept:"application/json"}}).then(function(r){return r.json().then(function(d){if(d&&typeof d==="object"){d.httpOk=r.ok}return d})}).then(function(d){agents(d);show(d)}).catch(function(){st.textContent="State unavailable";st.className="bad";dt.textContent="Could not reach the hub. Treat as stopped until confirmed."})}
document.getElementById("f").addEventListener("submit",function(e){
  e.preventDefault();btn.disabled=true;
  fetch("/dashboard-api/estop/stop",{method:"POST",credentials:"same-origin",headers:{"content-type":"application/json"},body:JSON.stringify({reason:document.getElementById("reason").value||undefined})})
   .then(function(r){return r.json()}).then(function(d){if(d&&d.ok){load()}else{dt.textContent="Stop failed: "+((d&&(d.detail||d.error))||"unknown")}})
   .catch(function(){dt.textContent="Stop failed: network error"}).then(function(){btn.disabled=false});
});
load();
})();
</script>
</body>
</html>`;
  return new Response(html, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": csp,
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
    },
  });
}

/** True only when the media type is exactly application/json (parameters such as charset allowed). */
export function isJsonContentType(request: Request): boolean {
  return (request.headers.get("content-type") || "").split(";")[0].trim().toLowerCase() === "application/json";
}

/**
 * Refuses browser cross-site requests: Sec-Fetch-Site other than same-origin/none, or an Origin that is not this
 * request's own origin. Requests with neither header (non-browser callers) pass.
 */
export function crossSiteRefusal(request: Request): Response | null {
  const site = (request.headers.get("sec-fetch-site") || "").trim().toLowerCase();
  if (site && site !== "same-origin" && site !== "none") {
    return jsonResponse({ error: "forbidden", detail: "cross-site request refused" }, 403);
  }
  const origin = request.headers.get("origin");
  if (origin !== null && origin.trim() !== new URL(request.url).origin) {
    return jsonResponse({ error: "forbidden", detail: "cross-site request refused" }, 403);
  }
  return null;
}

/** POST global STOP (Access JWT or Bearer, content-type application/json). Also reused by the hub host's stop-only route. */
export async function handleGlobalStopPost(request: Request, env: Env, auth: DashboardAuthResult): Promise<Response> {
  const cross = crossSiteRefusal(request);
  if (cross) return cross;
  if (!isJsonContentType(request)) {
    return jsonResponse({ error: "invalid_request", detail: "content-type application/json required" }, 415);
  }
  const body = (await parseJsonObject(request)) || {};
  const reason = typeof body.reason === "string" ? body.reason : undefined;
  const res = await setGlobalEstop(env, {
    reason,
    setBy: auth.via === "access" ? `dashboard:${auth.user}` : "dashboard:token",
    source: "edge-api",
  });
  if (!res.ok) return jsonResponse({ ok: false, error: "estop_set_failed", detail: res.error }, 500);
  return jsonResponse({ ok: true, stopped: true, state: res.state });
}

/**
 * Handles /dashboard/estop (backup stop switch), /dashboard/health and /dashboard-api/* routes behind Access JWT / Bearer auth.
 */
export async function handleDashboardRoute(request: Request, env: Env, url: URL): Promise<Response> {
  const auth = await verifyDashboardAuth(request, env);
  if (auth instanceof Response) return auth;

  const path = url.pathname;
  const method = request.method;

  if (path === "/dashboard/estop") {
    if (method !== "GET" && method !== "HEAD") {
      return jsonResponse({ error: "method_not_allowed" }, 405, { allow: "GET, HEAD" });
    }
    const nonce = crypto.randomUUID().replace(/-/g, "");
    const resp = renderEstopHtml(nonce, auth);
    return method === "HEAD" ? new Response(null, { status: resp.status, headers: resp.headers }) : resp;
  }

  if (method === "GET" && path === "/dashboard-api/estop") {
    const ev = await readEstopState(env);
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

  // STOP only. Release stays Telegram DM /go; the dashboard never clears a stop.
  if (method === "POST" && path === "/dashboard-api/estop/stop") {
    return await handleGlobalStopPost(request, env, auth);
  }

  // Per-agent stop/resume (F42). Stop: Access or Bearer (only adds protection). Resume: a person's Access sign-in only. These never touch the global stop record.
  if (method === "POST" && (path === "/dashboard-api/estop/agents/stop" || path === "/dashboard-api/estop/agents/resume")) {
    // Resume needs the owner's sign-in: agents share the Bearer token, so a stopped agent must not be able to resume itself.
    // A service token's Access sign-in is a machine too, so it is refused the same way.
    if (path.endsWith("/resume") && !auth.person) {
      return jsonResponse({ error: "forbidden", detail: "resume requires owner sign-in (Access); Bearer and service tokens refused" }, 403);
    }
    const cross = crossSiteRefusal(request);
    if (cross) return cross;
    if (!isJsonContentType(request)) {
      return jsonResponse({ error: "invalid_request", detail: "content-type application/json required" }, 415);
    }
    const body = (await parseJsonObject(request)) || {};
    const who = auth.via === "access" ? `dashboard:${auth.user}` : "dashboard:token";
    const res = path.endsWith("/stop")
      ? await stopAgent(env, { agent: body.agent, reason: typeof body.reason === "string" ? body.reason : undefined, setBy: who })
      : await resumeAgent(env, { agent: body.agent, resumedBy: who });
    if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
    return jsonResponse({ ok: true, agent: res.agent, stopped: res.stopped, changed: res.changed, agent_stops: { ok: true, corrupt: false, agents: res.agents } });
  }

  // Stop routes stay open during a stop. Every other write is refused here, so a new route is covered by default.
  if (method !== "GET" && method !== "HEAD" && !path.startsWith("/dashboard-api/estop/")) {
    const cross = crossSiteRefusal(request);
    if (cross) return cross;
    if (!isJsonContentType(request)) {
      return jsonResponse({ error: "invalid_request", detail: "content-type application/json required" }, 415);
    }
    const blocked = await checkEstopHttpGate(env);
    if (blocked) return blocked;
  }

  if (method === "GET" && (path === "/dashboard/health" || path === "/dashboard-api/health")) {
    const report = await collectHealth(env);
    return path === "/dashboard/health" ? renderHealthHtml(report) : jsonResponse(report);
  }

  if (method === "GET" && path === "/dashboard-api/overview") {
    const state = getHubState(env);
    const [summary, inboxItems, backups, emails] = await Promise.all([
      state.getSummary(),
      state.listItems("all", 30),
      listBackups(env, 20),
      state.listEmailEvents(20),
    ]);
    const nowMs = Date.now();
    return jsonResponse({
      ok: true,
      auth: { via: auth.via, user: auth.user },
      summary: {
        ...summary,
        monitors: summary.monitors.map((row) => ({ ...row, observedStatus: observedMonitorStatus(row, nowMs) })),
      },
      inboxItems,
      backups,
      emails,
      aiGateway: buildAiGatewayInfo(env),
      generatedAt: new Date(nowMs).toISOString(),
    });
  }

  if (method === "POST" && path === "/dashboard-api/monitor/check") {
    const result = await runMonitorCycle(env, { flushInboxIfHealthy: false, notifyOnTransition: false });
    return jsonResponse({ ok: true, ...result });
  }

  if (method === "POST" && path === "/dashboard-api/inbox/enqueue") {
    const body = await parseJsonObject(request);
    if (!body) {
      return jsonResponse({ error: "invalid_request", detail: "Valid JSON object required" }, 400);
    }
    const title = typeof body.title === "string" ? body.title.trim() : "";
    const itemBody = typeof body.body === "string" ? body.body.trim() : "";
    if (!title || !itemBody) {
      return jsonResponse({ error: "invalid_request", detail: "title and body are required" }, 400);
    }
    if (body.target !== undefined && body.target !== null && body.target !== "inbox" && body.target !== "paperclip") {
      return jsonResponse({ error: "invalid_request", detail: "target must be 'inbox' or 'paperclip'" }, 400);
    }
    if (
      body.priority !== undefined &&
      body.priority !== null &&
      (typeof body.priority !== "string" || !VALID_PRIORITIES.has(body.priority as IntakeMessage["priority"]))
    ) {
      return jsonResponse(
        { error: "invalid_request", detail: "priority must be low, normal, high, or critical" },
        400,
      );
    }

    const id = typeof body.id === "string" && body.id.trim() ? body.id.trim().slice(0, 80) : crypto.randomUUID();
    const source = typeof body.source === "string" && body.source.trim() ? body.source.trim().slice(0, 64) : "dashboard";
    const priority = typeof body.priority === "string" ? (body.priority as IntakeMessage["priority"]) : "normal";
    const target: IntakeMessage["target"] = body.target === "paperclip" ? "paperclip" : "inbox";

    const item = await getHubState(env).enqueueItem({
      id,
      source,
      title,
      body: itemBody,
      priority,
      target,
    });

    if (body.deliverAsync === true) {
      await env.INTAKE_QUEUE.send({
        id: item.id,
        source: item.source,
        title: item.title,
        body: item.body,
        priority,
        target,
      });
    }

    return jsonResponse({ ok: true, queued: true, item }, 202);
  }

  if (method === "POST" && path === "/dashboard-api/inbox/flush") {
    const result = await flushPaperclipInbox(env);
    return jsonResponse({ ok: true, ...result });
  }

  const ackMatch = /^\/dashboard-api\/inbox\/([^/]+)\/ack$/.exec(path);
  if (ackMatch && method === "POST") {
    const id = safeDecodeUriSegment(ackMatch[1]);
    if (!id) return jsonResponse({ error: "invalid_id" }, 400);
    const ok = await getHubState(env).ackItem(id);
    return jsonResponse({ ok, id }, ok ? 200 : 404);
  }

  if (method === "POST" && path === "/dashboard-api/browser/markdown") {
    const body = await parseJsonObject(request);
    if (!body || typeof body.url !== "string" || !body.url.trim()) {
      return jsonResponse({ error: "invalid_request", detail: "JSON body with non-empty url is required" }, 400);
    }
    let safeUrl: string;
    try {
      safeUrl = assertSafePublicUrl(body.url).toString();
    } catch (err) {
      return jsonResponse(
        { error: "invalid_url", detail: err instanceof Error ? err.message : "Invalid URL" },
        400,
      );
    }
    try {
      const markdown = await renderMarkdownText(env, safeUrl);
      return jsonResponse({ ok: true, url: safeUrl, markdown });
    } catch (err) {
      const detail = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300);
      return jsonResponse({ error: "browser_render_failed", detail }, 502);
    }
  }

  if (method === "POST" && path === "/dashboard-api/workflow/run") {
    const body = await parseJsonObject(request);
    if (!body) {
      return jsonResponse({ error: "invalid_request", detail: "Valid JSON object required" }, 400);
    }
    let payload: JobPayload;
    try {
      payload = validateWorkflowInput(body);
    } catch (err) {
      return jsonResponse(
        { error: "invalid_workflow_payload", detail: err instanceof Error ? err.message : "Invalid payload" },
        400,
      );
    }
    const inst = await env.EDGE_WORKFLOW.create({ id: crypto.randomUUID(), params: payload });
    return jsonResponse({ ok: true, id: inst.id, status: await inst.status() }, 202);
  }

  const wfMatch = /^\/dashboard-api\/workflow\/([^/]+)$/.exec(path);
  if (wfMatch && method === "GET") {
    const id = safeDecodeUriSegment(wfMatch[1]);
    if (!id) return jsonResponse({ error: "invalid_id" }, 400);
    try {
      const inst = await env.EDGE_WORKFLOW.get(id);
      return jsonResponse({ ok: true, id, ...(await inst.status()) });
    } catch (err) {
      const detail = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 240);
      return jsonResponse({ error: "workflow_not_found", id, detail }, 404);
    }
  }

  if (method === "POST" && path === "/dashboard-api/email/test") {
    const body = await parseJsonObject(request);
    if (!body) {
      return jsonResponse({ error: "invalid_request", detail: "Valid JSON object required" }, 400);
    }
    const from = typeof body.from === "string" ? body.from.trim() : "";
    const subject = typeof body.subject === "string" ? body.subject.trim() : "";
    const text = typeof body.text === "string" ? body.text.trim() : "";
    const html = typeof body.html === "string" ? body.html.trim() : "";
    if (!from || (!subject && !text && !html)) {
      return jsonResponse(
        { error: "invalid_request", detail: "from and subject/text are required" },
        400,
      );
    }
    const dryRun = body.dryRun === undefined ? true : Boolean(body.dryRun);
    const headers: Record<string, string> = {};
    if (body.headers && typeof body.headers === "object" && !Array.isArray(body.headers)) {
      for (const [k, v] of Object.entries(body.headers)) {
        if (typeof v === "string") headers[k] = v;
      }
    }
    const result = await ingestStructuredEmail(env, {
      from,
      to: typeof body.to === "string" ? body.to : undefined,
      subject,
      text: text || undefined,
      html: html || undefined,
      headers,
      dryRun,
      target: body.target === "inbox" ? "inbox" : "paperclip",
    });
    return jsonResponse(result, result.queued ? 202 : 200);
  }

  if (method === "GET" && path === "/dashboard-api/backups") {
    const limitRaw = url.searchParams.get("limit");
    const parsedLimit = limitRaw ? Number(limitRaw) : 20;
    const limit = Number.isFinite(parsedLimit) ? Math.max(1, Math.min(100, Math.floor(parsedLimit))) : 20;
    const backups = await listBackups(env, limit);
    return jsonResponse({ ok: true, backups, aiGateway: buildAiGatewayInfo(env) });
  }

  return jsonResponse({ error: "not_found" }, 404);
}
