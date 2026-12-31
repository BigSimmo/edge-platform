import type { Env } from "./types";
import type { RunReader } from "./agentCredits";
import { matchesClinicalPolicy, resolveSecret } from "./security";
import { fetchTarget } from "./monitor";
import { getHubState, type AlertSourceRow } from "./state";
import { heldByStop } from "./estop";
import { dispatchTelegramAlert } from "./alertBudget";
import { hasProtectedWording } from "./alertSettings";
import { shouldHold } from "./quietHours";
import { quietConfig } from "./hubSettings";
import {
  ASSIGNEE_AGENT_NAMES, isHealthOnly, cleanText, isAlertsToPaperclipEnabled, upstreamErrorCode,
} from "./alertEvents";
import type { AlertEventInput } from "./alertEvents";

export { isAlertsToPaperclipEnabled } from "./alertEvents";
export type { AlertKind } from "./alertEvents";

const BRIDGE_BATCH = 20;
const LEASE_TTL_MS = 60_000;
const PAGE = 50;
const MAX_PAGES = 10;
const PC_TIMEOUT_MS = 10_000;
const DONE_PAGE = 250;
const DONE_MAX_PAGES = 80;
/** Refusals that may still have made a task. Any other 4xx means none was made. */
const UNCLEAR_4XX = new Set([408, 409, 425]);
const CLEARED_LIST_MAX = 50;
/** Cleared tasks looked at in each run, to see whether they have been closed. */
const CLEARED_CHECKS = 10;
/** An alert waiting this long is stuck. */
const STUCK_AFTER_MS = 60 * 60_000;
const FIND_LIMIT = 20;
const PRUNE_AFTER_MS = 30 * 24 * 3600 * 1000;

// ---------------------------------------------------------------------------------------------
// Paperclip client
// ---------------------------------------------------------------------------------------------

interface PaperclipCtx {
  baseUrl: string;
  companyId: string;
  apiKey: string;
  assigneeAgentId?: string;
  env: Env;
}

async function resolveApiKey(env: Env): Promise<string> {
  const dedicated = (env.PAPERCLIP_ALERTS_API_KEY || "").trim();
  if (isHealthOnly(env)) {
    // The hub proxy can enqueue a second, independent create for the shared bearer.
    if (!dedicated) return "";
    const shared = await resolveSecret(env.PAPERCLIP_API_KEY, env.SS_PAPERCLIP_API_KEY);
    return shared && dedicated !== shared.trim() ? dedicated : "";
  }
  if (dedicated) return dedicated;
  return await resolveSecret(env.PAPERCLIP_API_KEY, env.SS_PAPERCLIP_API_KEY);
}

async function pcFetch(ctx: PaperclipCtx, path: string, init: RequestInit = {}, timeoutMs = PC_TIMEOUT_MS): Promise<Response> {
  return fetchTarget(
    "paperclip-hub",
    `${ctx.baseUrl}${path}`,
    {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        authorization: `Bearer ${ctx.apiKey}`,
        "content-type": "application/json; charset=utf-8",
        ...(init.headers || {}),
      },
    },
    ctx.env,
  );
}

async function drop(resp: Response): Promise<void> {
  await resp.body?.cancel?.().catch(() => {});
}

export const PAPERCLIP_AGENTS_CACHE_KEY = "cache:paperclip-agents:v1";
export const PAPERCLIP_AGENTS_CIRCUIT_KEY = "health:paperclip-agents-circuit";
export const PAPERCLIP_AGENTS_TIMEOUT_MS = 5_000;
export const PAPERCLIP_AGENTS_CACHE_MAX_AGE_MS = 15 * 60_000;
export const PAPERCLIP_AGENTS_CIRCUIT_FAILURES = 3;
export const PAPERCLIP_AGENTS_CIRCUIT_OPEN_MS = 2 * 60_000;

type AgentListOk = { ok: true; agents: Array<Record<string, unknown>>; cached?: boolean; cachedAt?: string };
type AgentListErr = { ok: false; error: string };

function slimAgent(a: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of ["id", "name", "status", "lastHeartbeatAt", "role"] as const) {
    if (a[key] !== undefined) out[key] = a[key];
  }
  const runtime = a.runtimeConfig;
  if (runtime && typeof runtime === "object" && !Array.isArray(runtime)) {
    const heartbeat = (runtime as { heartbeat?: unknown }).heartbeat;
    if (heartbeat && typeof heartbeat === "object" && !Array.isArray(heartbeat) && "enabled" in heartbeat) {
      out.runtimeConfig = { heartbeat: { enabled: (heartbeat as { enabled?: unknown }).enabled === true } };
    }
  }
  return out;
}

async function readAgentCache(env: Env, nowMs: number): Promise<{ agents: Array<Record<string, unknown>>; builtAt: number } | null> {
  try {
    const raw = await env.OAUTH_KV?.get(PAPERCLIP_AGENTS_CACHE_KEY, "json") as { built_at?: unknown; agents?: unknown } | null;
    if (!raw || typeof raw.built_at !== "number" || !Array.isArray(raw.agents)) return null;
    if (nowMs - raw.built_at > PAPERCLIP_AGENTS_CACHE_MAX_AGE_MS || raw.built_at - nowMs > 60_000) return null;
    const agents = raw.agents.filter((a): a is Record<string, unknown> => !!a && typeof a === "object");
    return agents.length ? { agents, builtAt: raw.built_at } : null;
  } catch {
    return null;
  }
}

async function writeAgentCache(env: Env, agents: Array<Record<string, unknown>>, nowMs: number): Promise<void> {
  try {
    await env.OAUTH_KV?.put(PAPERCLIP_AGENTS_CACHE_KEY, JSON.stringify({ built_at: nowMs, agents: agents.map(slimAgent) }));
  } catch {
    // Cache is best-effort: a KV write failure must not hide a live Paperclip read.
  }
}

async function readCircuit(env: Env): Promise<{ failures: number; openUntil: number }> {
  try {
    const raw = await env.OAUTH_KV?.get(PAPERCLIP_AGENTS_CIRCUIT_KEY, "json") as { failures?: unknown; open_until?: unknown } | null;
    return {
      failures: typeof raw?.failures === "number" ? raw.failures : 0,
      openUntil: typeof raw?.open_until === "number" ? raw.open_until : 0,
    };
  } catch {
    return { failures: 0, openUntil: 0 };
  }
}

async function writeCircuit(env: Env, failures: number, openUntil: number): Promise<void> {
  try {
    await env.OAUTH_KV?.put(PAPERCLIP_AGENTS_CIRCUIT_KEY, JSON.stringify({ failures, open_until: openUntil }));
  } catch {
    // Circuit state is best-effort.
  }
}

async function cachedOrError(env: Env, error: string, nowMs: number): Promise<AgentListOk | AgentListErr> {
  const cached = await readAgentCache(env, nowMs);
  if (!cached) return { ok: false, error };
  return { ok: true, agents: cached.agents, cached: true, cachedAt: new Date(cached.builtAt).toISOString() };
}

export async function listPaperclipAgents(env: Env, nowMs = Date.now()): Promise<AgentListOk | AgentListErr> {
  if (isHealthOnly(env) && !env.PAPERCLIP_SERVICE) return { ok: false, error: "cloud_route_unavailable" };
  const apiKey = await resolveApiKey(env);
  const companyId = (env.PAPERCLIP_COMPANY_ID || "").trim();
  if (!apiKey || !companyId) return { ok: false, error: "paperclip_credentials_missing" };
  const circuit = await readCircuit(env);
  if (circuit.openUntil > nowMs) return cachedOrError(env, "circuit_open", nowMs);
  const ctx: PaperclipCtx = { baseUrl: env.PAPERCLIP_PUBLIC_URL.replace(/\/+$/, ""), companyId, apiKey, env };
  try {
    const resp = await pcFetch(ctx, `/api/companies/${encodeURIComponent(companyId)}/agents`, {}, PAPERCLIP_AGENTS_TIMEOUT_MS);
    if (!resp.ok) {
      await drop(resp);
      const failures = circuit.failures + 1;
      await writeCircuit(env, failures, failures >= PAPERCLIP_AGENTS_CIRCUIT_FAILURES ? nowMs + PAPERCLIP_AGENTS_CIRCUIT_OPEN_MS : 0);
      return cachedOrError(env, `upstream_http_${resp.status}`, nowMs);
    }
    const data = (await resp.json()) as unknown;
    const list = Array.isArray(data) ? data : Array.isArray((data as { agents?: unknown })?.agents) ? (data as { agents: unknown[] }).agents : [];
    const agents = list.filter((a): a is Record<string, unknown> => !!a && typeof a === "object");
    await writeAgentCache(env, agents, nowMs);
    await writeCircuit(env, 0, 0);
    return { ok: true, agents };
  } catch (err) {
    const error = upstreamErrorCode(err);
    const failures = circuit.failures + 1;
    await writeCircuit(env, failures, failures >= PAPERCLIP_AGENTS_CIRCUIT_FAILURES ? nowMs + PAPERCLIP_AGENTS_CIRCUIT_OPEN_MS : 0);
    return cachedOrError(env, error, nowMs);
  }
}

/** Reads an agent's recent runs, and one run in full (the list leaves out what the run printed). */
/** The Paperclip task "Paperclip agent allowance status", where Paperclip posts which agents are out of usage. */
const ALLOWANCE_TASK = "284fe980-b219-4110-8b96-1b3e38fd27ce";

export async function paperclipRunReader(env: Env): Promise<RunReader> {
  const companyId = (env.PAPERCLIP_COMPANY_ID || "").trim();
  const apiKey = isHealthOnly(env) && !env.PAPERCLIP_SERVICE ? "" : await resolveApiKey(env);
  const ctx: PaperclipCtx = { baseUrl: env.PAPERCLIP_PUBLIC_URL.replace(/\/+$/, ""), companyId, apiKey, env };
  const read = async (path: string): Promise<unknown> => {
    if (!apiKey || !companyId) return null;
    const resp = await pcFetch(ctx, path);
    if (resp.ok) return await resp.json();
    await drop(resp);
    return null;
  };
  return {
    async list(agentId) {
      const v = await read(`/api/companies/${encodeURIComponent(companyId)}/heartbeat-runs?agentId=${encodeURIComponent(agentId)}&limit=10`);
      return Array.isArray(v) ? v.filter((r) => !!r && typeof r === "object") : null;
    },
    async get(runId) {
      const v = await read(`/api/heartbeat-runs/${encodeURIComponent(runId)}`) as Record<string, unknown> | null;
      return v && v.id === runId ? v : null;
    },
    async allowance() {
      const v = await read(`/api/issues/${ALLOWANCE_TASK}/comments?order=desc&limit=10`);
      return Array.isArray(v) ? v.filter((c) => !!c && typeof c === "object") : null;
    },
    async activeAt(agentId) {
      const v = await read(`/api/companies/${encodeURIComponent(companyId)}/activity?agentId=${encodeURIComponent(agentId)}&limit=50`);
      const at = (Array.isArray(v) ? v : []).filter((r) => r && r.actorType === "agent" && r.actorId === agentId)
        .map((r) => Date.parse(r.createdAt)).filter(Number.isFinite);
      return at.length ? new Date(Math.max(...at)).toISOString() : null;
    },
  };
}

/** Every finished task's number and finish time. Throws if any page can't be read, so a partial list never looks whole. */
export async function listDoneTasks(env: Env): Promise<{ identifier: string; completedAt: number }[]> {
  const apiKey = await resolveApiKey(env);
  const companyId = (env.PAPERCLIP_COMPANY_ID || "").trim();
  if (!apiKey || !companyId || (isHealthOnly(env) && !env.PAPERCLIP_SERVICE)) throw new Error("paperclip_unavailable");
  const ctx: PaperclipCtx = { baseUrl: env.PAPERCLIP_PUBLIC_URL.replace(/\/+$/, ""), companyId, apiKey, env };
  const tasks: { identifier: string; completedAt: number }[] = [];
  let offset = 0;
  for (let page = 0; page < DONE_MAX_PAGES; page++) {
    const query = `status=done&includeRoutineExecutions=true&limit=${DONE_PAGE}&offset=${offset}`;
    const resp = await pcFetch(ctx, `/api/companies/${encodeURIComponent(companyId)}/issues?${query}`);
    if (!resp.ok) {
      await drop(resp);
      throw new Error(`upstream_http_${resp.status}`);
    }
    const rows = (await resp.json()) as unknown;
    if (!Array.isArray(rows)) throw new Error("not_a_page");
    offset += rows.length;
    for (const row of rows as { identifier?: unknown; completedAt?: unknown }[]) {
      // A finished task with no finish time can't be called late, and mustn't stop the rest being checked.
      if (row?.completedAt === null || row?.completedAt === undefined) continue;
      const completedAt = Date.parse(String(row?.completedAt));
      if (typeof row?.identifier !== "string" || !/^[A-Z]+-\d+$/.test(row.identifier) || !Number.isFinite(completedAt)) throw new Error("bad_row");
      tasks.push({ identifier: row.identifier, completedAt });
    }
    if (rows.length === 0) return tasks;
  }
  throw new Error("too_many_pages");
}

async function buildCtx(env: Env): Promise<PaperclipCtx | { error: string }> {
  if (isHealthOnly(env) && !env.PAPERCLIP_SERVICE) return { error: "cloud_route_unavailable" };
  const apiKey = await resolveApiKey(env);
  const companyId = (env.PAPERCLIP_COMPANY_ID || "").trim();
  if (!apiKey || !companyId) return { error: "paperclip_credentials_missing" };
  const ctx: PaperclipCtx = { baseUrl: env.PAPERCLIP_PUBLIC_URL.replace(/\/+$/, ""), companyId, apiKey, env };
  const agents = await listPaperclipAgents(env);
  if (agents.ok) {
    for (const name of ASSIGNEE_AGENT_NAMES) {
      const target = agents.agents.find((a) => String(a.name || "").toLowerCase() === name);
      if (target && typeof target.id === "string") { ctx.assigneeAgentId = target.id; break; }
    }
  }
  if (isHealthOnly(env) && !ctx.assigneeAgentId) return { error: "cloud_route_unavailable" };
  return ctx;
}

const MARKER_PREFIX = "alertbridge-intent:";
const TERMINAL_STATUSES = new Set(["done", "cancelled", "canceled"]);

/** Format a recovery comment whose single-line [PROOF] trailer is never truncated by the 500-char cap. */
function buildResolveComment(sourceKey: string, detail: string, verifiedAt: string): string {
  const cleanedSource = cleanText(sourceKey, 120);
  const safeSource = matchesClinicalPolicy(cleanedSource)
    ? "redacted"
    : cleanedSource.replace(/[^A-Za-z0-9._:/-]/g, "_") || "unknown";
  const proofLine = `[PROOF] command=josh-edge-hub-alert-bridge source=${safeSource} verified_at=${verifiedAt}`;
  const summaryBudget = Math.max(0, 500 - proofLine.length - 1);
  const summary = cleanText(`Recovered: ${detail}`, summaryBudget);
  return summary ? `${summary}\n${proofLine}` : proofLine;
}

/** Agent error/silent alerts carry their own proof (status + heartbeat held 30 min), so the bridge may close them. */
const AGENT_ALERT_RE = /^(cloud-health:)?health:(agent|silent):/;

/**
 * Outage tickets: recovery is a fresh good observation, so with HUB_ALERT_AUTOCLOSE=on the hub closes the ticket it
 * opened. Backlog, queue and backup alerts are never closed this way: a cleared signal is not proof for them.
 */
const OUTAGE_KEY_RE = /^cloud-health:monitor:/;
/** How long a fault must stay clear before its ticket is closed. */
export const AUTOCLOSE_HOLD_MS = 20 * 60_000;
const SAFE_TO_CLOSE = new Set(["backlog", "todo", "in_progress"]);
const autoCloses = (env: Env, sourceKey: string) =>
  env.HUB_ALERT_AUTOCLOSE?.trim().toLowerCase() === "on" && OUTAGE_KEY_RE.test(sourceKey);

/**
 * Find an issue created by an earlier attempt with this intent id (lost response / failed local write).
 * `certain`: a full page without a match may have more behind it, so it answers "unknown", not "none".
 */
async function findIssueByIntent(ctx: PaperclipCtx, intentId: string, certain = false): Promise<{ id: string; identifier: string } | null | "unknown"> {
  try {
    const resp = await pcFetch(ctx, `/api/companies/${encodeURIComponent(ctx.companyId)}/issues?q=${encodeURIComponent(intentId)}&limit=${FIND_LIMIT}`);
    if (!resp.ok) {
      await drop(resp);
      return "unknown";
    }
    const data = (await resp.json().catch(() => null)) as unknown;
    const list = Array.isArray(data) ? data : Array.isArray((data as { issues?: unknown })?.issues) ? (data as { issues: unknown[] }).issues : null;
    if (!list) return "unknown";
    for (const raw of list) {
      const i = raw as { id?: unknown; identifier?: unknown; description?: unknown };
      if (typeof i?.id === "string" && typeof i.description === "string" && i.description.includes(`${MARKER_PREFIX} ${intentId}`)) {
        return { id: i.id, identifier: typeof i.identifier === "string" ? i.identifier : i.id };
      }
    }
    return certain && list.length >= FIND_LIMIT ? "unknown" : null;
  } catch {
    return "unknown";
  }
}

// ---------------------------------------------------------------------------------------------
// Event processing
// ---------------------------------------------------------------------------------------------

type EventOutcome = "created" | "repeat" | "closed" | "already_closed" | "cleared" | "superseded" | "unmatched" | "held" | "error";

/**
 * A create whose answer was lost, and whose task still can't be found an hour later, may be sent once more. The hub sends
 * the same idempotencyKey, but that Paperclip honours it is not confirmed, so a second search right before it must also find nothing.
 */
async function mayRetryCreate(ctx: PaperclipCtx, ev: AlertEventInput & { createdAt?: string }, src: AlertSourceRow, intentId: string): Promise<boolean> {
  const anHourOld = (iso: string) => Date.now() - Date.parse(iso) >= STUCK_AFTER_MS;
  if (!ev.createdAt || !anHourOld(ev.createdAt) || (src.lastAt && !anHourOld(src.lastAt))) return false;
  if ((await findIssueByIntent(ctx, intentId, true)) !== null) return false;
  if (await heldByStop(ctx.env)) return false;
  return getHubState(ctx.env).claimCreateRetry(ev.sourceKey, intentId);
}

/** Only the inbox expiry incident carries a running count that a later open should rewrite on its open ticket. */
const REFRESH_DETAIL_SOURCE = /^(cloud-health:)?inbox-expired-ttl$/;

/**
 * Keep one open ticket, and rewrite its count when a later open carries a new detail. Best effort: a failed or
 * missing read or write leaves the ticket as it is and the repeat is still counted, so a Paperclip blip can never
 * stop the bridge run or wedge the source. Only the detail paragraph is replaced; the bridge footer, any text
 * after it and the intent marker are kept.
 */
async function refreshOpenAlertDetail(ctx: PaperclipCtx, issueId: string, detail: string): Promise<void> {
  try {
    const cur = await pcFetch(ctx, `/api/issues/${encodeURIComponent(issueId)}`);
    if (!cur.ok) {
      await drop(cur);
      console.log(`[alert-bridge] expiry count refresh skipped: read_http_${cur.status}`);
      return;
    }
    const row = (await cur.json().catch(() => null)) as { description?: unknown } | null;
    if (typeof row?.description !== "string") return;
    const description = row.description;
    const footerAt = description.search(/\n\n_Raised by josh-edge-hub /);
    const markerAt = description.indexOf(MARKER_PREFIX);
    const keepFrom = footerAt >= 0 ? footerAt : markerAt >= 0 ? markerAt - (description.slice(0, markerAt).endsWith("\n\n") ? 2 : 0) : -1;
    // Compare the whole detail paragraph: "15 plain inbox notices" contains "5 plain inbox notices".
    if ((keepFrom >= 0 ? description.slice(0, keepFrom) : description).trim() === detail.trim()) return;
    const next = keepFrom >= 0 ? `${detail}${description.slice(keepFrom).startsWith("\n\n") ? "" : "\n\n"}${description.slice(keepFrom)}` : `${detail}\n\n${description}`.trim();
    const resp = await pcFetch(ctx, `/api/issues/${encodeURIComponent(issueId)}`, {
      method: "PATCH",
      body: JSON.stringify({ description: next }),
    });
    if (!resp.ok) console.log(`[alert-bridge] expiry count refresh skipped: update_http_${resp.status}`);
    await drop(resp);
  } catch (err) {
    console.log(`[alert-bridge] expiry count refresh skipped: ${err instanceof Error ? err.name : "error"}`);
  }
}

async function processEvent(ctx: PaperclipCtx, ev: AlertEventInput & { createdAt?: string }, token: string): Promise<{ outcome: EventOutcome; error?: string }> {
  const state = getHubState(ctx.env);
  const src = (await state.getAlertSource(ev.sourceKey))!;
  const now = new Date().toISOString();

  // An agent alert says how things are now. When older ones have piled up, only the newest counts, so a fault that has
  // already cleared never raises a new task (which would wake an agent), and one that is back is not closed.
  const agentAlert = isHealthOnly(ctx.env) && AGENT_ALERT_RE.test(ev.sourceKey);
  if (agentAlert && src.state !== "creating") {
    const latest = await state.latestAlertEvent(ev.sourceKey);
    if (latest && latest.eventId !== ev.eventId) return { outcome: "superseded" };
    // Cleared before it ever became a task: nothing to close.
    if (ev.op === "resolve" && !src.issueId) return { outcome: "superseded" };
  }

  if (ev.op === "open") {
    // For an agent alert the task may have been closed by hand while a close was waiting, so the check below reads it first.
    if (src.state === "open" && !(agentAlert && src.issueId)) {
      if (src.issueId && REFRESH_DETAIL_SOURCE.test(ev.sourceKey)) await refreshOpenAlertDetail(ctx, src.issueId, ev.detail);
      await state.saveAlertSource(ev.sourceKey, token, { count: src.count + 1, lastAt: now });
      return { outcome: "repeat" };
    }
    // Persist the intent BEFORE the remote create so a lost response / failed write can be reconciled.
    let retrying = false;
    const intentId = src.state === "creating" && src.intentId ? src.intentId : `ab_${crypto.randomUUID()}`;
    if (!isHealthOnly(ctx.env) && !(await state.saveAlertSource(ev.sourceKey, token, { state: "creating", intentId }))) return { outcome: "error", error: "lease_lost" };
    try {
      if (!(await state.renewAlertSource(ev.sourceKey, token, LEASE_TTL_MS))) return { outcome: "error", error: "lease_lost" };
      const found = await findIssueByIntent(ctx, intentId);
      if (found === "unknown" && (src.state === "creating" || isHealthOnly(ctx.env))) return { outcome: "error", error: "reconcile_unavailable" };
      let issue = found && found !== "unknown" ? found : null;
      if (!issue && isHealthOnly(ctx.env)) {
        // On an ambiguous response reconcile by marker, and re-POST at most once.
        if (src.state === "creating") {
          retrying = await mayRetryCreate(ctx, ev, src, intentId);
          if (!retrying) return { outcome: "error", error: "unconfirmed_create" };
          console.log(`[alert-bridge] sending one repeat create for ${alertLabel(ev.sourceKey)}`);
        } else if (src.issueId) {
          const prior = await pcFetch(ctx, "/api/issues/" + encodeURIComponent(src.issueId));
          // A task that no longer exists is finished.
          const row = prior.ok ? await prior.json() as { id?: string; status?: string }
            : prior.status === 404 ? { id: src.issueId, status: "done" } : null;
          if (!prior.ok) await drop(prior);
          if (!row || row.id !== src.issueId || !row.status) return { outcome: "error", error: "prior_issue_unknown" };
          if (!["done", "cancelled", "canceled"].includes(row.status)) {
            const saved = await state.saveAlertSource(ev.sourceKey, token, { state: "open", lastAt: now });
            return saved ? { outcome: "repeat" } : { outcome: "error", error: "lease_lost" };
          }
        }
        if (!(await state.saveAlertSource(ev.sourceKey, token, { state: "creating", intentId, lastAt: now }))) return { outcome: "error", error: "lease_lost" };
      }
      if (!issue) {
        if (!(await state.renewAlertSource(ev.sourceKey, token, LEASE_TTL_MS))) return { outcome: "error", error: "lease_lost" };
        const resp = await pcFetch(ctx, `/api/companies/${encodeURIComponent(ctx.companyId)}/issues`, {
          method: "POST",
          body: JSON.stringify({
            title: ev.title,
            description: `${ev.detail}\n\n_${ev.kind === "digest" ? "Raised by josh-edge-hub alert budget (daily 07:30 AWST digest)." : `Raised by josh-edge-hub alert bridge (JOSA-653). ${isHealthOnly(ctx.env) && !autoCloses(ctx.env, ev.sourceKey) ? "Verify recovery and record proof before closing." : "One issue per problem; closed automatically on recovery."}`}_\n\n${MARKER_PREFIX} ${intentId}`,
            priority: ev.priority,
            status: "todo",
            // Enforced atomically by Paperclip: a retry after a timed-out create replays the original issue.
            idempotencyKey: intentId,
            ...(ctx.assigneeAgentId ? { assigneeAgentId: ctx.assigneeAgentId } : {}),
          }),
        });
        if (!resp.ok) {
          await drop(resp);
          if (isHealthOnly(ctx.env) && !retrying && resp.status >= 400 && resp.status < 500 && !UNCLEAR_4XX.has(resp.status)) {
            // Clearly refused, so there is no task to look for: the next run may try again.
            await state.saveAlertSource(ev.sourceKey, token, { state: "closed", intentId: null });
          }
          return { outcome: "error", error: `create_http_${resp.status}` };
        }
        if (isHealthOnly(ctx.env) && resp.status === 202) {
          await drop(resp);
          return { outcome: "error", error: "unconfirmed_create" };
        }
        const created = (await resp.json().catch(() => ({}))) as { id?: string; identifier?: string };
        if (!created.id) return { outcome: "error", error: "create_no_id" };
        issue = { id: created.id, identifier: created.identifier || created.id };
      }
      const saved = await state.saveAlertSource(ev.sourceKey, token, {
        state: "open", issueId: issue.id, identifier: issue.identifier, count: 1, openedAt: now, lastAt: now,
      });
      return saved ? { outcome: "created" } : { outcome: "error", error: "lease_lost" };
    } catch (err) {
      return { outcome: "error", error: upstreamErrorCode(err) };
    }
  }

  // A cleared signal (especially expiry of queued jobs) is not proof the assignee finished.
  const autoClose = isHealthOnly(ctx.env) && src.state === "open" && !!src.issueId && autoCloses(ctx.env, ev.sourceKey);
  if (autoClose) {
    const latest = await state.latestAlertEvent(ev.sourceKey);
    // The fault came back before the ticket was closed: keep the one ticket open.
    if (latest && latest.eventId !== ev.eventId) return { outcome: "repeat" };
    if (!latest || Date.now() - Date.parse(latest.createdAt) < AUTOCLOSE_HOLD_MS) return { outcome: "held" };
  }
  if (isHealthOnly(ctx.env) && src.state === "open" && src.issueId && !autoClose && !AGENT_ALERT_RE.test(ev.sourceKey)) {
    const saved = await state.saveAlertSource(ev.sourceKey, token, { state: "closed", lastAt: now });
    return saved ? { outcome: "already_closed" } : { outcome: "error", error: "lease_lost" };
  }
  // resolve
  if (src.state === "open" && src.issueId) {
    try {
      if (!(await state.renewAlertSource(ev.sourceKey, token, LEASE_TTL_MS))) return { outcome: "error", error: "lease_lost" };
      const cur = await pcFetch(ctx, `/api/issues/${encodeURIComponent(src.issueId)}`);
      let alreadyDone = false;
      if (cur.ok) {
        const j = (await cur.json().catch(() => null)) as { status?: unknown; description?: unknown } | null;
        const status = String(j?.status ?? "").trim().toLowerCase();
        alreadyDone = TERMINAL_STATUSES.has(status);
        // Only a ticket the hub itself opened, and only one nobody has parked for review, is closed.
        if (autoClose && !alreadyDone && !(SAFE_TO_CLOSE.has(status) && typeof j?.description === "string" && j.description.includes(MARKER_PREFIX))) {
          const left = await state.saveAlertSource(ev.sourceKey, token, { state: "closed", lastAt: now });
          return left ? { outcome: "already_closed" } : { outcome: "error", error: "lease_lost" };
        }
      } else {
        await drop(cur);
        alreadyDone = isHealthOnly(ctx.env) && cur.status === 404;
      }
      if (!alreadyDone && isHealthOnly(ctx.env)) {
        // Paperclip refuses a change to a task from a key with no agent run behind it, so the hub never asks. It lists
        // the task as cleared and Paperclip's own sweeper closes it. An unreadable task is tried again.
        if (!cur.ok) return { outcome: "error", error: `read_http_${cur.status}` };
        const saved = await state.saveAlertSource(ev.sourceKey, token, { state: "cleared", lastAt: now });
        return saved ? { outcome: "cleared" } : { outcome: "error", error: "lease_lost" };
      }
      if (!alreadyDone) {
        if (!(await state.renewAlertSource(ev.sourceKey, token, LEASE_TTL_MS))) return { outcome: "error", error: "lease_lost" };
        const resp = await pcFetch(ctx, `/api/issues/${encodeURIComponent(src.issueId)}`, {
          method: "PATCH",
          body: JSON.stringify({ status: "done", comment: buildResolveComment(ev.sourceKey, ev.detail, now) }),
        });
        if (!resp.ok) {
          await drop(resp);
          return { outcome: "error", error: `close_http_${resp.status}` };
        }
        await drop(resp);
      }
      const saved = await state.saveAlertSource(ev.sourceKey, token, { state: "closed", lastAt: now });
      return saved ? { outcome: "closed" } : { outcome: "error", error: "lease_lost" };
    } catch (err) {
      return { outcome: "error", error: upstreamErrorCode(err) };
    }
  }
  if ((src.state === "closed" || src.state === "cleared") && src.issueId) return { outcome: "already_closed" }; // durable record of an earlier confirmed close
  if (src.state === "creating") return { outcome: "error", error: "create_unreconciled" };
  return { outcome: "unmatched" }; // never opened remotely: stays visible, never acked as a success
}

/** For the Paperclip server's sweeper: tasks the hub opened whose fault has been over for 20 minutes. No titles or alert text. */
export async function clearedAlerts(env: Env, nowMs = Date.now()) {
  const rows = await getHubState(env).clearedAlertTasks(new Date(nowMs - AUTOCLOSE_HOLD_MS).toISOString(), CLEARED_LIST_MAX);
  return {
    version: 1,
    generatedAt: new Date(nowMs).toISOString(),
    alerts: rows.map((r) => ({
      issueId: r.issueId, intentId: r.intentId, sourceKey: r.sourceKey.replace(/^cloud-health:/, ""), clearedAt: r.clearedAt,
    })),
  };
}

/** Takes a cleared task off the list once Paperclip shows it is finished (or no longer has it). */
async function forgetClosedTasks(env: Env, token: string, known: PaperclipCtx | { error: string } | null): Promise<void> {
  const state = getHubState(env);
  const keys = await state.listClearedSources(CLEARED_CHECKS);
  if (!keys.length) return;
  const ctx = known ?? (await buildCtx(env));
  if ("error" in ctx) return;
  for (const key of keys) {
    const src = await state.acquireAlertSource(key, token, LEASE_TTL_MS);
    if (!src) continue;
    try {
      if (src.state !== "cleared" || !src.issueId) continue;
      const resp = await pcFetch(ctx, `/api/issues/${encodeURIComponent(src.issueId)}`);
      const row = resp.ok ? ((await resp.json()) as { status?: unknown } | null) : null;
      if (!resp.ok) await drop(resp);
      const over = resp.status === 404 || TERMINAL_STATUSES.has(String(row?.status ?? "").trim().toLowerCase());
      await state.saveAlertSource(key, token, { state: over ? "closed" : "cleared", lastAt: new Date().toISOString() });
    } catch {
      // Paperclip can't be read now: the next run looks again.
    } finally {
      await state.releaseAlertSource(key, token);
    }
  }
}

/** Which kind of alert this is, never an agent's name or any text from the alert. */
function alertLabel(sourceKey: string): string {
  return sourceKey.replace(/^cloud-health:/, "").split(":").slice(0, 2).join(" ").replace(/[^A-Za-z0-9 _.-]/g, "_").slice(0, 60);
}

const listStuck = (env: Env, nowMs = Date.now()) => getHubState(env).stuckAlerts(new Date(nowMs - STUCK_AFTER_MS).toISOString());

/** Alerts that may wait for the morning digest. A kind that isn't listed here is told at once. */
const ROUTINE_SOURCE = /^(cloud-health:)?(ci|ci-legacy|ci-legacy-manual|monitor|incident|incident-flap|health|inbox-stalled|inbox-expired-ttl|finished-task-copy|finished-task-copy-unchecked|queue|queue-metrics|alert-digest)(:|$)/;
const TOTAL_OUTAGE_SOURCE = /^(cloud-health:)?monitor:(pc-link|paperclip-hub)$/;
/** Guard, security and emergency stop alerts. */
const isProtectedSource = (key: string) => hasProtectedWording(key) || /^(cloud-health:)?(sec|approval-forgery|approval-refusal):/.test(key);
const SAME_SOURCE_MS = 24 * 3_600_000;

/**
 * One message for each alert that has waited an hour to become a task, and at most one a day for each source unless it is
 * a guard or security alert. In quiet hours routine ones go in the morning digest.
 * False means nobody has been told, so the outside watch must hear instead. `onLost` is called when the next run won't try
 * again either, because the alerts are still marked as told.
 */
export async function tellStuckAlerts(env: Env, nowMs = Date.now(), onLost: () => void = () => {}): Promise<boolean> {
  try {
    const stuck = await listStuck(env, nowMs);
    const fresh = stuck.filter((s) => !s.told &&
      (isProtectedSource(s.sourceKey) || s.sourceToldAt === null || nowMs - s.sourceToldAt >= SAME_SOURCE_MS));
    if (!fresh.length) return true;
    const mustReachPhone = (key: string) => isProtectedSource(key) || !ROUTINE_SOURCE.test(key);
    fresh.sort((a, b) => Number(mustReachPhone(b.sourceKey)) - Number(mustReachPhone(a.sourceKey))); // named first
    const category = fresh.some((s) => mustReachPhone(s.sourceKey)) ? "unknown" // the settings can't hold this one back
      : !fresh.some((s) => TOTAL_OUTAGE_SOURCE.test(s.sourceKey)) && shouldHold("routine_notice", nowMs, await quietConfig(env)) ? "routine_notice" : "outage";
    const labels = [...new Set(fresh.map((s) => alertLabel(s.sourceKey)))];
    const text = `${fresh.length === 1 ? "One hub alert couldn't be filed as a task" : `${fresh.length} hub alerts couldn't be filed as tasks`}: ` +
      `${labels.slice(0, 3).join(", ")}${labels.length > 3 ? ` and ${labels.length - 3} more` : ""}.`;
    // Saved before sending, so a store that can't save never means the same message every five minutes.
    const state = getHubState(env);
    const before = await state.markStuckAlertsTold(
      stuck.filter((s) => s.told || fresh.includes(s)).map((s) => s.seq), fresh.map((s) => s.sourceKey), nowMs,
    );
    const res = await dispatchTelegramAlert(env, `AMBER: ${text} The hub itself is running. The Edge inbox card on the hub shows the cause.`, {
      category, digestText: text, nowMs,
    }).catch(() => null);
    if (res?.sent || res?.queued || res?.heldBySettings) return true;
    await state.restoreStuckAlertsTold(before).catch(onLost);
    return false;
  } catch {
    return false;
  }
}

export interface BridgeRunResult {
  enabled: boolean;
  dryRun: boolean;
    pending: number;
  created: number;
  repeats: number;
  closed: number;
  acked: number;
  failed: number;
  deferred: number;
  unmatched: number;
  /** Pending non-health events marked "skipped" this cycle (health-only mode only). */
  skipped: number;
  /** Queued pre-cutover GitHub alert rows with no trusted provenance, kept for manual reconciliation (never drained). */
  legacyUnreconciled: number;
  /** Events still waiting after this run that are over an hour old. */
  stuck: number;
  sources: string[];
}

/**
 * Process durable alert events oldest-first. Per source: serialized by a lease; later events are deferred while an
 * earlier one is unresolved. Inbox rows are acked only after the remote effect is confirmed.
 */
export async function bridgeInboxAlerts(env: Env, options: { dryRun?: boolean; limit?: number } = {}): Promise<BridgeRunResult> {
  const enabled = isAlertsToPaperclipEnabled(env);
  const dryRun = options.dryRun === true || !enabled;
  const limit = Math.max(1, Math.min(100, options.limit ?? BRIDGE_BATCH));
  const state = getHubState(env);
  const out: BridgeRunResult = {
    enabled, dryRun, pending: 0, created: 0, repeats: 0, closed: 0,
    acked: 0, failed: 0, deferred: 0, unmatched: 0, skipped: 0, legacyUnreconciled: 0, stuck: 0, sources: [],
  };
  const healthOnly = isHealthOnly(env);
  if (!healthOnly) await state.ackConfirmedAlertInbox().catch(() => {});
  if (healthOnly && !dryRun) out.skipped = await state.skipNonHealthPendingAlertEvents().catch(() => 0);
  const counts = await state.alertEventCounts();
  out.pending = counts.pending;
  out.unmatched = counts.unmatched;
  out.legacyUnreconciled = counts.legacyUnreconciled ?? 0;
  if (dryRun) {
    out.sources = (await state.listPendingSourceHeads(50, [], healthOnly)).map((e) => e.sourceKey);
    return out;
  }

  let ctx: PaperclipCtx | { error: string } | null = null;
  const blocked = new Set<string>();
  const touched = new Set<string>();
  let processed = 0;
  const token = `tok_${crypto.randomUUID()}`;

  scan: for (let round = 0; round < MAX_PAGES; round++) {
    const heads = await state.listPendingSourceHeads(PAGE, Array.from(blocked), healthOnly);
    if (!heads.length) break;
    let progressed = false;
    for (const head of heads) {
      // Also fence older Durable Object versions that do not yet apply the SQL filter.
      if (healthOnly && !head.sourceKey.startsWith("cloud-health:")) continue;
      if (blocked.has(head.sourceKey)) continue;
      if (processed >= limit) break scan;
      if (!ctx) ctx = await buildCtx(env);
      if ("error" in ctx) {
        out.failed++;
        await state.failAlertEvent(head.eventId, `alert_bridge_${ctx.error}`);
        blocked.add(head.sourceKey);
        continue;
      }
      const lease = await state.acquireAlertSource(head.sourceKey, token, LEASE_TTL_MS);
      if (!lease) {
        out.deferred++;
        blocked.add(head.sourceKey);
        continue;
      }
      try {
        // Re-read under the lease: act on the source's earliest event that is STILL pending, never the page snapshot.
        const ev = await state.earliestPendingAlertEvent(head.sourceKey);
        if (!ev || (healthOnly && (ev.kind !== "health" || ev.inboxItemId))) continue;
        processed++;
        progressed = true;
        const res = await processEvent(ctx, ev, token);
        if (res.outcome === "error") {
          out.failed++;
          blocked.add(ev.sourceKey);
          await state.failAlertEvent(ev.eventId, `alert_bridge_${res.error || "failed"}`);
          continue;
        }
        if (res.outcome === "held") {
          out.deferred++;
          blocked.add(ev.sourceKey);
          continue;
        }
        touched.add(ev.sourceKey);
        if (res.outcome === "unmatched") {
          out.unmatched++;
          await state.finishAlertEvent(ev.eventId, "unmatched");
          continue;
        }
        if (res.outcome === "created") out.created++;
        else if (res.outcome === "repeat") out.repeats++;
        else if (res.outcome === "closed" || res.outcome === "already_closed") out.closed++;
        await state.finishAlertEvent(ev.eventId, "done");
        if (ev.inboxItemId) out.acked++;
      } finally {
        await state.releaseAlertSource(head.sourceKey, token);
      }
    }
    if (!progressed) break;
  }
  if (healthOnly) await forgetClosedTasks(env, token, ctx).catch(() => {});
  out.sources = Array.from(touched).slice(0, 50);
  out.stuck = await listStuck(env).then((s) => s.length, () => 0);
  if (!healthOnly) await state.pruneAlertEvents(new Date(Date.now() - PRUNE_AFTER_MS).toISOString()).catch(() => {});
  return out;
}
