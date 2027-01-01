import { OPENCLAW_GOOD_NOTE, OPENCLAW_LAST_GOOD_KEY } from "./checkinMemory";
import type { CheckSendRule, Env, InboxItem, PcMailCommand, ProbeResult, ProbeStatus, ProbeTarget, RealActionCheck } from "./types";
import { matchesClinicalPolicy, redactSecrets, resolveSecret, validatePcMailCommand } from "./security";
import { getHubState } from "./state";
import { ensureOpsSchema, logMonitorHistory } from "./opsDb";
import { HELD_BY_STOP_ERROR, heldByStop, readStopGate } from "./estop";
import { bridgeInboxAlerts, tellStuckAlerts, type BridgeRunResult } from "./alertBridge";
import { collectHealth, evaluateHealthAlerts, type HealthAlertRun } from "./health";
import { isHealthOnly } from "./alertEvents";
import { heldPaidChecks, runFunctionalProbes } from "./functionalProbes";
import { runRepairThenAlert } from "./incidents";
import { isRetiredMonitorTarget } from "./monitorStatus";
import { PC_LINK_TARGETS, failuresBeforeAlert } from "./pcLink";
import { pausedPcTargets } from "./pcPause";
import { saveAgentAnswers } from "./agentAnswers";
import { dispatchTelegramAlert, type AlertBudgetOptions } from "./alertBudget";
import { queueTelegramRetry } from "./telegramRetry";
import {
  answerTelegramCallback,
  editApprovalTelegramMessage,
  getApprovalTelegramChatId,
  getApprovalTelegramToken,
  sendApprovalTelegramMessage,
  sendTelegramMessage,
} from "./telegram";

export {
  answerTelegramCallback,
  editApprovalTelegramMessage,
  getApprovalTelegramChatId,
  getApprovalTelegramToken,
  sendApprovalTelegramMessage,
  sendTelegramMessage,
};

const PROBE_TIMEOUT_MS = 12000;
export const DEADMAN_KV_KEY = "monitor:deadman:v1";
export const DEADMAN_DEFAULT_MAX_STALE_MS = 15 * 60 * 1000;
export const INBOX_TTL_HOURS = 48;
export const INBOX_DRAIN_PULSE_KEY = "monitor:inbox-drain:last-completed";

/** Q79 / L8-13 hard deferral: prescribing.tools must NEVER be probed or monitored until explicitly lifted. */
const BLOCKED_MONITOR_HOSTS = new Set(["prescribing.tools", "www.prescribing.tools"]);

const TUNNEL_UPSTREAM_UNKNOWN_CODES = new Set([0, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 530]);

export function isBlockedMonitorUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/\.+$/, "");
    return BLOCKED_MONITOR_HOSTS.has(host) || host.endsWith(".prescribing.tools");
  } catch {
    return false;
  }
}

export interface MonitorAuthHeaders {
  accessClientId?: string;
  accessClientSecret?: string;
  mailMcpToken?: string;
  /** Hub-only bearer for clinical-rag /mcp tools/list (optional; target is skipped when empty). */
  clinicalRagToken?: string;
  /** Hub-only bearer for zotero-mcp /mcp tools/list (optional; target is skipped when empty). */
  zoteroMcpToken?: string;
}

function buildAccessHeaders(auth?: MonitorAuthHeaders): Record<string, string> {
  const headers: Record<string, string> = {};
  if (auth?.accessClientId) headers["CF-Access-Client-Id"] = auth.accessClientId;
  if (auth?.accessClientSecret) headers["CF-Access-Client-Secret"] = auth.accessClientSecret;
  return headers;
}

export function openClawTarget(url: string): ProbeTarget {
  return {
    name: "openclaw-cloud", url, expectedStatuses: [200],
    expectJsonOk: true, unverifiedOnHtml: true, expectBodyIncludes: "OpenClaw",
  };
}

/** A busy PC can miss several of its 15-minute checks in a row. */
const OPENCLAW_GOOD_FOR_MS = 2 * 3600_000;

// The hosted dashboard serves HTML, including on its health paths. Only supplement that
// ambiguous response with a recent native health RPC observation from the PC collector.
// Never override a failed HTTP or JSON check. Server receipt times are UTC.
// The PC keeps only its newest result, and "could not be verified" (warn) says nothing about OpenClaw, so the last good
// one is remembered as it arrives (checkinMemory.ts) and forgotten when OpenClaw fails.
async function recentOpenClawHealth(env: Env): Promise<boolean> {
  try {
    const row = await env.OPS_DB?.prepare(
      "SELECT status, last_seen_at, note FROM agent_checkins WHERE agent = ? AND host = ? AND kind = ? AND lane = ? AND interval_min = ?",
    ).bind("openclaw-gateway", "windows-pc", "connection", "system", 15)
      .first<{ status: string; last_seen_at: string; note: string | null }>();
    if (!row) return false;
    const recent = (at: string | null) => {
      const age = Date.now() - Date.parse(at ?? "");
      return age >= 0 && age < OPENCLAW_GOOD_FOR_MS;
    };
    if (row.status === "ok" && row.note === OPENCLAW_GOOD_NOTE) {
      return recent(row.last_seen_at);
    }
    return row.status === "warn" && recent(await env.OAUTH_KV?.get(OPENCLAW_LAST_GOOD_KEY) ?? null);
  } catch {
    return false;
  }
}

export function buildMonitorTargets(env: Env, auth?: MonitorAuthHeaders): ProbeTarget[] {
  const accessClientId = auth?.accessClientId ?? (env.CF_ACCESS_CLIENT_ID || "").trim();
  const accessClientSecret = auth?.accessClientSecret ?? (env.CF_ACCESS_CLIENT_SECRET || "").trim();
  const mailMcpToken = auth?.mailMcpToken ?? (env.MAIL_MCP_TOKEN || "").trim();
  const clinicalRagToken = auth?.clinicalRagToken ?? (env.CLINICAL_RAG_TOKEN || "").trim();
  const zoteroMcpToken = auth?.zoteroMcpToken ?? (env.ZOTERO_MCP_TOKEN || "").trim();
  const resolvedAuth: MonitorAuthHeaders = { accessClientId, accessClientSecret, mailMcpToken };

  const accessHeaders = buildAccessHeaders(resolvedAuth);
  const mailHeaders: Record<string, string> = { ...accessHeaders };
  if (mailMcpToken) {
    mailHeaders["Authorization"] = `Bearer ${mailMcpToken}`;
  }

  const mailMcpBase = (env.MAIL_MCP_URL || "https://mail-mcp.joshsimpson.me").replace(/\/+$/, "");
  const clinicalRagBase = (env.CLINICAL_RAG_URL || "https://clinical-rag.joshsimpson.me").replace(/\/+$/, "");
  const zoteroMcpBase = (env.ZOTERO_MCP_URL || "https://zotero-mcp.joshsimpson.me").replace(/\/+$/, "");

  const toolsListAction: RealActionCheck = {
    method: "POST",
    body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    jsonPath: "result.tools",
    expect: "non-empty-array",
  };

  const targets: ProbeTarget[] = [
    {
      name: "paperclip-hub",
      url: `${env.PAPERCLIP_PUBLIC_URL.replace(/\/+$/, "")}/api/health`,
      expectedStatuses: [200],
      expectJsonStatusOk: true,
    },
    openClawTarget(env.OPENCLAW_PUBLIC_URL),
    {
      name: "mail-mcp",
      url: `${mailMcpBase}/health/deep`,
      expectedStatuses: [200],
      expectDeepHealth: true,
      tunneled: true,
      headers: mailHeaders,
    },
    {
      // Real-action check (JOSA-1068): the deep check above only proves the bridge is alive; this proves the MCP
      // endpoint can list tools. Same Access + MAIL_MCP_TOKEN headers as mail-mcp, no new bindings. Kept as its own
      // target so mail-mcp keeps its Outlook COM check and the pc-cmd flush gate.
      name: "mail-mcp-tools",
      url: `${mailMcpBase}/mcp`,
      expectedStatuses: [200],
      tunneled: true,
      headers: mailHeaders,
      realAction: {
        method: "POST",
        body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
        jsonPath: "result.tools",
        expect: "non-empty-array",
      },
    },
    {
      name: "clinical-rag",
      url: `${clinicalRagBase}/health`,
      expectedStatuses: [200],
      expectJsonOk: true,
      tunneled: true,
      headers: accessHeaders,
    },
    {
      name: "zotero-mcp",
      url: `${zoteroMcpBase}/health`,
      expectedStatuses: [200],
      expectJsonOk: true,
      tunneled: true,
      headers: accessHeaders,
    },
    {
      name: "psychiatry-tools",
      url: "https://psychiatry.tools",
      expectedStatuses: [200],
    },
    {
      name: "bedchart",
      url: "https://bedchart.com/sign-in",
      expectedStatuses: [200],
    },
    {
      // Public health answer: says the backend is up, not whether its database is (Ward Flow's own check covers that).
      name: "ward-flow-backend",
      url: "https://ward-flow-backend-production.up.railway.app/healthz",
      expectedStatuses: [200],
      expectJsonStatusOk: true,
    },
  ];

  // Real-action checks (JOSA-1068) for clinical-rag and zotero-mcp: only added once their hub-only bearer is set,
  // so nothing goes red before the secret exists. The plain /health targets above stay unchanged.
  if (clinicalRagToken) {
    targets.push({
      name: "clinical-rag-tools",
      url: `${clinicalRagBase}/mcp`,
      expectedStatuses: [200],
      tunneled: true,
      headers: { ...accessHeaders, Authorization: `Bearer ${clinicalRagToken}` },
      realAction: { ...toolsListAction },
    });
    // No real search here: agents search the online copy, so searching the busy PC every 5 minutes only slowed it.
  }
  if (zoteroMcpToken) {
    targets.push({
      name: "zotero-mcp-tools",
      url: `${zoteroMcpBase}/mcp`,
      expectedStatuses: [200],
      tunneled: true,
      headers: { ...accessHeaders, Authorization: `Bearer ${zoteroMcpToken}` },
      realAction: { ...toolsListAction },
    });
  }

  const optionalTargets: Array<{ name: string; url?: string; expectJsonOk?: boolean; headers?: Record<string, string> }> = [
    { name: "ward-flow", url: env.WARD_FLOW_URL },
    { name: "communication", url: env.COMMUNICATION_URL },
    { name: "hermes-agent", url: env.HERMES_AGENT_HEALTH_URL, expectJsonOk: true },
    { name: "josh-mcp-gateway", url: env.MCP_GATEWAY_HEALTH_URL, expectJsonOk: true },
    { name: "josh-telegram-bots", url: env.TELEGRAM_BOTS_HEALTH_URL, expectJsonOk: true },
    { name: "josh-approval-notary", url: env.APPROVAL_NOTARY_HEALTH_URL, expectJsonOk: true },
    { name: "josh-mcp-broker", url: env.MCP_BROKER_HEALTH_URL, expectJsonOk: true, headers: accessHeaders },
    { name: "josh-mcp-comms", url: env.MCP_COMMS_HEALTH_URL, expectJsonOk: true, headers: accessHeaders },
    { name: "josh-mcp-control", url: env.MCP_CONTROL_HEALTH_URL, expectJsonOk: true, headers: accessHeaders },
    { name: "josh-estate-mcp-portal", url: env.MCP_PORTAL_HEALTH_URL, expectJsonOk: true, headers: accessHeaders },
  ];
  for (const opt of optionalTargets) {
    const trimmed = (opt.url || "").trim();
    if (trimmed && !isBlockedMonitorUrl(trimmed)) {
      targets.push({
        name: opt.name,
        url: trimmed,
        expectedStatuses: [200],
        ...(opt.expectJsonOk ? { expectJsonOk: true } : {}),
        ...(opt.headers && Object.keys(opt.headers).length ? { headers: opt.headers } : {}),
      });
    }
  }

  return targets.filter((t) => !isBlockedMonitorUrl(t.url) && !isRetiredMonitorTarget(t.name));
}

export async function resolveAccessAndBridgeAuth(env: Env): Promise<MonitorAuthHeaders> {
  const [accessClientId, accessClientSecret, mailMcpToken, clinicalRagToken, zoteroMcpToken] = await Promise.all([
    resolveSecret(env.CF_ACCESS_CLIENT_ID, env.SS_CF_ACCESS_CLIENT_ID),
    resolveSecret(env.CF_ACCESS_CLIENT_SECRET, env.SS_CF_ACCESS_CLIENT_SECRET),
    resolveSecret(env.MAIL_MCP_TOKEN, env.SS_MAIL_MCP_TOKEN),
    // Worker secrets only: no Secrets Store binding exists for these yet.
    resolveSecret(env.CLINICAL_RAG_TOKEN, undefined),
    resolveSecret(env.ZOTERO_MCP_TOKEN, undefined),
  ]);
  return { accessClientId, accessClientSecret, mailMcpToken, clinicalRagToken, zoteroMcpToken };
}

export async function buildMonitorTargetsAsync(env: Env): Promise<ProbeTarget[]> {
  const auth = await resolveAccessAndBridgeAuth(env);
  return buildMonitorTargets(env, auth);
}

function getServiceFetcher(targetName: string, env?: Env): Fetcher | undefined {
  if (targetName === "paperclip-hub") return env?.PAPERCLIP_SERVICE;
  return undefined;
}

/** Route sibling Worker calls via Service Binding when available so same-account *.workers.dev fetches do not 404. */
export function fetchTarget(targetName: string, url: string, init: RequestInit, env?: Env): Promise<Response> {
  const fetcher = getServiceFetcher(targetName, env);
  return fetcher ? fetcher.fetch(url, init) : fetch(url, init);
}

const REAL_ACTION_MAX_BODY_BYTES = 512 * 1024;
const REAL_ACTION_DEFAULT_TIMEOUT_MS = 8000;

/** Read at most `max` bytes of a response body as text; returns null when it is larger. */
export async function readCappedText(resp: Response, max: number): Promise<string | null> {
  const cl = resp.headers?.get?.("content-length")?.trim();
  if (cl && /^\d+$/.test(cl) && Number(cl) > max) {
    await resp.body?.cancel?.().catch(() => {});
    return null;
  }
  if (!resp.body) {
    const text = await resp.text();
    if (text.length > max || new TextEncoder().encode(text).byteLength > max) return null;
    return text;
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

/** JSON body, or the last `data:` JSON event when the server answers as text/event-stream (MCP streamable HTTP). */
export function parseActionBody(text: string, contentType: string): unknown {
  if (!/text\/event-stream/i.test(contentType)) return JSON.parse(text);
  const data = text.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter(Boolean);
  return JSON.parse(data[data.length - 1] ?? "");
}

/** Exported for tests. Returns a short fixed reason on failure, never any part of the response body. */
export function checkRealActionShape(json: unknown, check: Pick<RealActionCheck, "jsonPath" | "expect">): string | null {
  let cur: unknown = json;
  for (const seg of check.jsonPath.split(".").filter(Boolean)) {
    if (cur === null || typeof cur !== "object") return `Real action: '${seg}' missing in response`;
    cur = (cur as Record<string, unknown>)[seg];
  }
  if (cur === undefined || cur === null) return `Real action: ${check.jsonPath} missing`;
  if (check.expect === "non-empty-array") {
    if (!Array.isArray(cur)) return `Real action: ${check.jsonPath} is not an array`;
    if (cur.length === 0) return `Real action: ${check.jsonPath} is empty`;
  }
  if (check.expect === "search-results") {
    let answer: unknown;
    try {
      answer = JSON.parse(String(cur));
    } catch {
      return "Real action: search answer is not valid JSON";
    }
    const { ok, results } = (answer ?? {}) as { ok?: unknown; results?: unknown };
    if (ok !== true || !Array.isArray(results)) return "Real action: search failed";
    if (results.length === 0) return "Real action: search found nothing";
  }
  return null;
}

/** Real read-only action: 2xx AND the expected JSON shape. A service that answers 200 but cannot do work fails. */
async function probeRealAction(target: ProbeTarget, check: RealActionCheck, env?: Env): Promise<ProbeResult> {
  const started = Date.now();
  const timeoutMs = Math.min(20000, Math.max(100, check.timeoutMs ?? REAL_ACTION_DEFAULT_TIMEOUT_MS));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const timedOutError = `Real action: timed out after ${timeoutMs}ms`;
  const result = (ok: boolean, code: number, error: string | null): ProbeResult => {
    const unknownCode = target.tunneled && TUNNEL_UPSTREAM_UNKNOWN_CODES.has(code);
    // The PC copy of the library is an extra: agents search the online one. A search that only runs out of time means a
    // busy PC, so it shows as not confirmed and counts as neither a failure nor a recovery. An error, or an empty answer, is still a fault.
    const tooSlow = !ok && check.expect === "search-results" && controller.signal.aborted;
    const status: ProbeStatus = ok ? "up" : unknownCode || tooSlow ? "unknown" : "down";
    return { target: target.name, url: target.url, ok, status, ...(tooSlow ? { timedOut: true } : {}), code, latencyMs: Date.now() - started, error: tooSlow ? timedOutError : error };
  };
  try {
    const post = check.method === "POST";
    const resp = await fetchTarget(
      target.name,
      target.url,
      {
        method: check.method,
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "user-agent": "josh-edge-hub-monitor/1.0",
          "cache-control": "no-cache, no-store",
          pragma: "no-cache",
          accept: "application/json, text/event-stream",
          ...(post ? { "content-type": "application/json" } : {}),
          ...(target.headers || {}),
        },
        ...(post && check.body !== undefined ? { body: JSON.stringify(check.body) } : {}),
      },
      env,
    );
    if (resp.status < 200 || resp.status > 299) {
      await resp.body?.cancel?.().catch(() => {});
      return result(false, resp.status, `Real action: unexpected HTTP ${resp.status}`);
    }
    let text: string | null;
    try {
      text = await readCappedText(resp, REAL_ACTION_MAX_BODY_BYTES);
    } catch {
      return result(false, resp.status, "Real action: failed to read response body");
    }
    if (text === null) return result(false, resp.status, "Real action: response too large");
    let json: unknown;
    try {
      json = parseActionBody(text, resp.headers.get("content-type") || "");
    } catch {
      return result(false, resp.status, "Real action: response is not valid JSON");
    }
    // A JSON-RPC error object means the call was refused even if HTTP says 200.
    if (json && typeof json === "object" && "error" in (json as object) && (json as { error?: unknown }).error) {
      return result(false, resp.status, "Real action: JSON-RPC error returned");
    }
    const reason = checkRealActionShape(json, check);
    return result(reason === null, resp.status, reason);
  } catch (err) {
    // Fixed reasons only: an error message could echo request or response text.
    const aborted = controller.signal.aborted || (err instanceof Error && err.name === "AbortError");
    return result(false, 0, aborted ? timedOutError : "Real action: request failed");
  } finally {
    clearTimeout(timer);
  }
}

export async function probeEndpoint(target: ProbeTarget, env?: Env): Promise<ProbeResult> {
  if (isBlockedMonitorUrl(target.url)) {
    return {
      target: target.name,
      url: target.url,
      ok: false,
      status: "unknown",
      code: 0,
      latencyMs: 0,
      error: "Blocked deferred monitor host (Q79)",
    };
  }
  if (target.realAction) return probeRealAction(target, target.realAction, env);
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const resp = await fetchTarget(
      target.name,
      target.url,
      {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "user-agent": "josh-edge-hub-monitor/1.0",
          "cache-control": "no-cache, no-store",
          pragma: "no-cache",
          ...(target.headers || {}),
        },
      },
      env,
    );
    const latencyMs = Date.now() - started;
    // L3-12: strictly HTTP 200 only as UP (405 and non-200 are never UP).
    let ok = resp.status === 200 && target.expectedStatuses.includes(200);
    let error: string | null = ok ? null : `Unexpected HTTP ${resp.status}`;
    let unverified = false;

    const needsJson = Boolean(target.expectJsonStatusOk || target.expectJsonOk || target.expectDeepHealth);
    if (ok && needsJson) {
      const htmlType = target.unverifiedOnHtml === true &&
        /text\/html|application\/xhtml\+xml/i.test(resp.headers.get("content-type") || "");
      try {
        const rawText = await readCappedText(resp, htmlType ? REAL_ACTION_MAX_BODY_BYTES : 64 * 1024);
        if (rawText === null) {
          ok = false;
          error = "Health JSON response too large";
        } else if (htmlType || (target.unverifiedOnHtml && /^\s*(?:<!doctype\s+html|<html[\s>])/i.test(rawText))) {
          ok = false;
          // Only the service's own page is "unknown"; any other page (say a parked domain) is a failure.
          unverified = !target.expectBodyIncludes || rawText.includes(target.expectBodyIncludes);
          if (unverified && target.name === "openclaw-cloud" && env && target.expectBodyIncludes === "OpenClaw" &&
              /<title>\s*OpenClaw\s*<\/title>/i.test(rawText) &&
              rawText.includes('<form method="POST" action="/login">') &&
              rawText.includes('placeholder="Enter your OpenClaw gateway token"') &&
              !/cloudflare access|sign in\s*[·.•-]\s*cloudflare|<title>\s*Sign in/i.test(rawText) &&
              await recentOpenClawHealth(env)) {
            return { target: target.name, url: target.url, ok: true, status: "up", code: resp.status,
              latencyMs, error: null, evidence: "pc-gateway-health" };
          }
          error = unverified
            ? "Unverified HTML login response (JSON health endpoint not configured)"
            : `Missing expected marker '${target.expectBodyIncludes}'`;
        } else {
          const body = JSON.parse(rawText) as { status?: string; ok?: boolean; com_ok?: boolean };
          if (target.expectJsonStatusOk && body?.status !== "ok") {
            ok = false;
            error = `Health JSON status=${String(body?.status ?? "missing")}`;
          } else if (target.expectDeepHealth && (body?.ok !== true || body?.com_ok !== true)) {
            ok = false;
            error = `Deep health ok=${String(body?.ok ?? "missing")} com_ok=${String(body?.com_ok ?? "missing")}`;
          } else if (target.expectJsonOk && body?.ok !== true) {
            ok = false;
            error = `Health JSON ok=${String(body?.ok ?? "missing")}`;
          }
        }
      } catch {
        ok = false;
        error = "Invalid JSON health body";
      }
    } else if (ok && target.expectBodyIncludes) {
      try {
        const bodyText = await readCappedText(resp, REAL_ACTION_MAX_BODY_BYTES);
        if (bodyText === null) {
          ok = false;
          error = "Response body too large";
        } else if (!bodyText.includes(target.expectBodyIncludes)) {
          ok = false;
          error = `Missing expected marker '${target.expectBodyIncludes}'`;
        }
      } catch {
        ok = false;
        error = "Failed to read response body";
      }
    } else {
      await resp.body?.cancel?.().catch(() => {});
    }

    const status: ProbeStatus = ok
      ? "up"
      : unverified || (target.tunneled && TUNNEL_UPSTREAM_UNKNOWN_CODES.has(resp.status))
        ? "unknown"
        : "down";
    return { target: target.name, url: target.url, ok, status, ...(unverified ? { unverified: true } : {}), code: resp.status, latencyMs, error };
  } catch (err) {
    const latencyMs = Date.now() - started;
    const msg = err instanceof Error ? err.message : String(err);
    const status: ProbeStatus = target.tunneled ? "unknown" : "down";
    return { target: target.name, url: target.url, ok: false, status, code: 0, latencyMs, error: msg };
  } finally {
    clearTimeout(timer);
  }
}

export interface DeadManState {
  last_seen_ms: number;
  last_seen_at: string;
  source: string;
  alerted: boolean;
  last_alerted_at?: string | null;
}

export async function recordCloudHeartbeat(
  env: Env,
  source = "scheduled-monitor",
  nowMs = Date.now(),
): Promise<DeadManState | null> {
  if (!env.OAUTH_KV || typeof env.OAUTH_KV.put !== "function") return null;
  const state: DeadManState = {
    last_seen_ms: nowMs,
    last_seen_at: new Date(nowMs).toISOString(),
    source,
    alerted: false,
    last_alerted_at: null,
  };
  await env.OAUTH_KV.put(DEADMAN_KV_KEY, JSON.stringify(state));
  return state;
}

export async function evaluateCloudDeadManAlarm(
  env: Env,
  options: { nowMs?: number; maxStaleMs?: number; notify?: boolean } = {},
): Promise<{
  ok: boolean;
  triggered: boolean;
  staleMs: number | null;
  alerted: boolean;
  lastSeenAt: string | null;
  reason?: string;
}> {
  const nowMs = options.nowMs ?? Date.now();
  const maxStaleMs = options.maxStaleMs ?? DEADMAN_DEFAULT_MAX_STALE_MS;
  if (!env.OAUTH_KV || typeof env.OAUTH_KV.get !== "function") {
    return { ok: false, triggered: true, staleMs: null, alerted: false, lastSeenAt: null, reason: "kv_unavailable" };
  }
  const raw = await env.OAUTH_KV.get(DEADMAN_KV_KEY);
  if (!raw) {
    return { ok: true, triggered: false, staleMs: null, alerted: false, lastSeenAt: null, reason: "no_baseline_yet" };
  }
  let parsed: DeadManState;
  try {
    parsed = JSON.parse(raw) as DeadManState;
  } catch {
    return { ok: false, triggered: true, staleMs: null, alerted: false, lastSeenAt: null, reason: "corrupt_deadman_state" };
  }
  const staleMs = Math.max(0, nowMs - Number(parsed.last_seen_ms || 0));
  if (staleMs <= maxStaleMs) {
    return { ok: true, triggered: false, staleMs, alerted: false, lastSeenAt: parsed.last_seen_at };
  }
  let alerted = false;
  if (options.notify !== false && !parsed.alerted) {
    const mins = Math.round(staleMs / 60000);
    const msg = `RED: Cloud dead-man alarm triggered. No heartbeat recorded for ${mins}m (last_seen=${parsed.last_seen_at}, source=${parsed.source}).`;
    alerted = await sendTelegramAlert(env, msg, { category: "dead_man", nowMs, retryRefused: true });
    if (alerted && typeof env.OAUTH_KV.put === "function") {
      await env.OAUTH_KV.put(
        DEADMAN_KV_KEY,
        JSON.stringify({ ...parsed, alerted: true, last_alerted_at: new Date(nowMs).toISOString() }),
      );
    }
  }
  return {
    ok: false,
    triggered: true,
    staleMs,
    alerted,
    lastSeenAt: parsed.last_seen_at,
    reason: "stale_heartbeat",
  };
}

export async function sendTelegramAlert(
  env: Env,
  text: string,
  /** `retryRefused`: for callers that don't send it again themselves. */
  options?: AlertBudgetOptions & { retryRefused?: boolean },
): Promise<boolean> {
  const res = await dispatchTelegramAlert(env, text, options);
  if (options?.retryRefused && res.action === "failed") await queueTelegramRetry(env, text);
  return res.sent || res.heldBySettings === true; // held by Josh's settings counts as handled, so callers don't retry
}

/**
 * Sends a failed-check notice straight away, or puts it in the morning list when it is a repeat of a main-branch failure
 * he has been told about, GitHub's second notice of one failure, or an ordinary failure on a working branch. If that can't be looked up, it is sent.
 */
export async function dispatchCheckFailure(
  env: Env, text: string, check: CheckSendRule, send: () => Promise<boolean>, sender: string = crypto.randomUUID(),
): Promise<boolean> {
  const state = getHubState(env);
  const key = check.githubWorkflowAlertKey;
  const claim = key ? await state.claimCheckFailure(key, sender, undefined, check.githubWorkflowAlertPair).catch(() => true as const) : true;
  const repeat = claim !== true;
  if (repeat || check.githubWorkflowAlertRoutine) {
    const repo = / on (\S+)$/.exec(text.split("\n")[0])?.[1] ?? "GitHub";
    const digestText = claim === "same" ? `GitHub reported the same failure twice in ${repo}` : repeat ? `GitHub check still failing in ${repo}` : `GitHub check failed on a working branch in ${repo}`;
    const res = await dispatchTelegramAlert(env, text, { category: "routine_notice", digestText });
    if (res.sent || res.queued || res.heldBySettings) return true;
  }
  let sent = false;
  try {
    sent = await send();
  } finally {
    if (key) await state.finishCheckFailure(key, sender, sent).catch(() => {});
  }
  return sent;
}

export async function notifyGithubWorkflow(
  env: Env, id: string, alertText: string, check: CheckSendRule = {},
): Promise<string> {
  const state = getHubState(env);
  const { token, status } = await state.claimGithubWorkflowEffect(id, "telegram");
  if (!token) return status;
  const handled = await dispatchCheckFailure(env, alertText, check, async () => {
    const receipt = await sendTelegramMessage(env, alertText);
    // Only a plain refusal: after a lost answer the message may have arrived.
    if (receipt.error?.startsWith("Telegram HTTP")) await queueTelegramRetry(env, alertText);
    return receipt.ok && Number.isSafeInteger(receipt.messageId);
  }, id);
  const outcome = handled ? "sent" : "uncertain";
  await state.finishGithubWorkflowEffect(id, "telegram", token, outcome);
  return outcome;
}

export async function deliverItemToPaperclip(
  env: Env,
  item: InboxItem,
): Promise<{ delivered: boolean; remoteId?: string; error?: string; effectRecorded?: boolean }> {
  if (!item.id.startsWith("wh_github_workflow_")) return createPaperclipIssue(env, item);
  const state = getHubState(env);
  if (!(await state.getGithubWorkflowEffect(item.id, "paperclip"))) return createPaperclipIssue(env, item);
  const { token } = await state.claimGithubWorkflowEffect(item.id, "paperclip");
  if (!token) return { delivered: false, effectRecorded: true };
  const result = await createPaperclipIssue(env, item);
  if (result.error === HELD_BY_STOP_ERROR) {
    // Nothing was sent, so this item can safely go back in the queue.
    await state.requeueUnsentGithubWorkflow(item.id, token);
    return { ...result, effectRecorded: true };
  }
  const confirmed = result.delivered && result.remoteId !== "created";
  if (confirmed) {
    await state.markDelivered(item.id, result.remoteId ?? null);
  } else {
    await state.markAttemptFailed(item.id, "paperclip_delivery_unconfirmed");
  }
  await state.finishGithubWorkflowEffect(item.id, "paperclip", token, confirmed ? "sent" : "uncertain");
  return { ...result, delivered: confirmed, effectRecorded: true,
    error: confirmed ? undefined : result.error || "paperclip_delivery_unconfirmed" };
}

/**
 * Shared Paperclip delivery boundary (JOSA-653): email content never leaves the hub. Applies to anything already
 * queued, whatever its age: the body is withheld and the subject only passes when it clears the clinical policy.
 */
function isEmailItem(item: InboxItem): boolean {
  return item.source === "email" || item.id.startsWith("em_");
}

function paperclipTitle(item: InboxItem): string {
  if (!isEmailItem(item)) return item.title;
  const subject = redactSecrets(item.title || "").replace(/\s+/g, " ").trim().slice(0, 120);
  return subject && !matchesClinicalPolicy(subject) ? `Email received: ${subject}` : "Email received (details withheld)";
}

function paperclipDescription(item: InboxItem): string {
  if (isEmailItem(item)) {
    return `An email was received by the Edge Hub inbox. The body is not forwarded to Paperclip; read it in the inbox.\n\n_Queued via josh-edge-hub (email, id=${item.id})_`;
  }
  return `${item.body}\n\n_Queued via josh-edge-hub (${item.source}, id=${item.id})_`;
}

async function createPaperclipIssue(
  env: Env,
  item: InboxItem,
): Promise<{ delivered: boolean; remoteId?: string; error?: string }> {
  const apiKey = await resolveSecret(env.PAPERCLIP_API_KEY, env.SS_PAPERCLIP_API_KEY);
  const companyId = (env.PAPERCLIP_COMPANY_ID || "").trim();
  const baseUrl = env.PAPERCLIP_PUBLIC_URL.replace(/\/+$/, "");
  if (!apiKey || !companyId) {
    return { delivered: false, error: "Paperclip credentials not configured in Worker secrets" };
  }

  // Last wait before sending: a stop pressed during the steps above still holds this item back.
  if (await heldByStop(env)) return { delivered: false, error: HELD_BY_STOP_ERROR };
  try {
    const resp = await fetchTarget(
      "paperclip-hub",
      `${baseUrl}/api/companies/${encodeURIComponent(companyId)}/issues`,
      {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(20_000),
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json; charset=utf-8",
        },
        body: JSON.stringify({
          title: paperclipTitle(item),
          description: paperclipDescription(item),
          priority: item.priority === "critical" || item.priority === "high" ? "high" : "medium",
          status: "todo",
          idempotencyKey: `edge-inbox:${item.id}`,
        }),
      },
      env,
    );
    if (!resp.ok) {
      const errText = (await readCappedText(resp, 4096).catch(() => "")) ?? "";
      return { delivered: false, error: `HTTP ${resp.status}: ${errText.slice(0, 180)}` };
    }
    const created = (await resp.json()) as { id?: string; identifier?: string };
    return { delivered: true, remoteId: created.identifier || created.id || "created" };
  } catch (err) {
    return { delivered: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function flushPaperclipInbox(env: Env): Promise<{
  checked: number;
  delivered: number;
  failed: number;
}> {
  const state = getHubState(env);
  const queued = await state.listQueuedForDelivery("paperclip", 25);
  let delivered = 0;
  let failed = 0;

  for (const item of queued) {
    // A job that started before a stop can still get here: leave the rest queued.
    if (await heldByStop(env)) break;
    const res = await deliverItemToPaperclip(env, item);
    if (res.error === HELD_BY_STOP_ERROR) break;
    if (!res.effectRecorded) {
      if (res.delivered) await state.markDelivered(item.id, res.remoteId ?? null);
      else await state.markAttemptFailed(item.id, res.error || "delivery_failed");
    }
    if (res.delivered) delivered++;
    else if (!res.effectRecorded || res.error) failed++;
  }
  return { checked: queued.length, delivered, failed };
}

export async function deliverPcMailCommand(
  env: Env,
  item: InboxItem,
): Promise<{ delivered: boolean; remoteId?: string; error?: string }> {
  let cmd: PcMailCommand;
  try {
    const parsed = JSON.parse(item.body);
    cmd = validatePcMailCommand(parsed);
  } catch (err) {
    return { delivered: false, error: err instanceof Error ? err.message : "Invalid pc-mail-cmd payload" };
  }

  const auth = await resolveAccessAndBridgeAuth(env);
  if (!auth.mailMcpToken) {
    return { delivered: false, error: "MAIL_MCP_TOKEN not configured" };
  }

  const baseUrl = (env.MAIL_MCP_URL || "https://mail-mcp.joshsimpson.me").replace(/\/+$/, "");
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    authorization: `Bearer ${auth.mailMcpToken}`,
    ...buildAccessHeaders(auth),
  };

  // Last wait before sending: a stop pressed during the steps above still holds this item back.
  if (await heldByStop(env)) return { delivered: false, error: HELD_BY_STOP_ERROR };
  try {
    const resp = await fetch(`${baseUrl}/api/pc-cmd`, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      headers,
      body: JSON.stringify(cmd),
    });
    if (!resp.ok) {
      const errText = (await readCappedText(resp, 4096).catch(() => "")) ?? "";
      return { delivered: false, error: `HTTP ${resp.status}: ${errText.slice(0, 180)}` };
    }
    const body = (await resp.json().catch(() => null)) as { ok?: boolean; id?: string; cmd?: string; error?: string } | null;
    if (body && body.ok === false) {
      return { delivered: false, error: body.error || "pc-cmd rejected by mail-mcp" };
    }
    return { delivered: true, remoteId: body?.id || body?.cmd || cmd.cmd };
  } catch (err) {
    return { delivered: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function flushPcMailCommandQueue(env: Env): Promise<{
  checked: number;
  delivered: number;
  failed: number;
}> {
  const state = getHubState(env);
  const queued = await state.listQueuedForDelivery("pc-mail-cmd", 25);
  let delivered = 0;
  let failed = 0;

  for (const item of queued) {
    // A job that started before a stop can still get here: leave the rest queued.
    if (await heldByStop(env)) break;
    const res = await deliverPcMailCommand(env, item);
    if (res.error === HELD_BY_STOP_ERROR) break;
    if (res.delivered) {
      await state.markDelivered(item.id, res.remoteId ?? null);
      delivered++;
    } else {
      await state.markAttemptFailed(item.id, res.error || "pc_cmd_delivery_failed");
      failed++;
    }
  }
  return { checked: queued.length, delivered, failed };
}

export async function drainExpiredInboxItems(
  env: Env,
  ttlHours = INBOX_TTL_HOURS,
  options: { limit?: number; nowMs?: number; dryRun?: boolean } = {},
): Promise<{ checked: number; drained: number; protected: number; dryRun: boolean; cutoffIso: string }> {
  const state = getHubState(env);
  if (typeof state.drainExpiredInboxItems === "function") {
    const res = await state.drainExpiredInboxItems({
      ttlHours,
      limit: options.limit,
      nowMs: options.nowMs,
      dryRun: options.dryRun,
    });
    if (!res.dryRun && res.drained > 0) {
      console.log(
        `[inbox-ttl] Drained ${res.drained} expired inbox item(s) older than ${ttlHours}h (cutoff=${res.cutoffIso})`,
      );
    }
    return res;
  }
  const nowMs = options.nowMs ?? Date.now();
  return {
    checked: 0,
    drained: 0,
    protected: 0,
    dryRun: options.dryRun === true,
    cutoffIso: new Date(nowMs - ttlHours * 3600 * 1000).toISOString(),
  };
}

const MOSTLY_FAILING_WINDOW_MS = 2 * 3_600_000;

/** Of these targets, all failing now, those that failed at least 6 of their last 12 checks, this one included. Library searches that only ran out of time don't count. */
async function mostlyFailing(env: Env, targets: ReadonlySet<string>): Promise<string[]> {
  try {
    const db = targets.size ? await ensureOpsSchema(env) : null;
    if (!db) return [];
    const names = [...targets];
    const { results } = await db
      .prepare(`SELECT target, ok FROM monitor_history WHERE checked_at >= ? AND target IN (${names.map(() => "?").join(",")})
        AND NOT (target = 'clinical-rag-search' AND COALESCE(error, '') LIKE 'Real action: timed out%') ORDER BY checked_at DESC, id DESC`)
      .bind(new Date(Date.now() - MOSTLY_FAILING_WINDOW_MS).toISOString(), ...names)
      .all<{ target: string; ok: number }>();
    return names.filter((t) => (results ?? []).filter((r) => r.target === t).slice(0, 11).filter((r) => !r.ok).length >= 5);
  } catch {
    return []; // the third failure in a row still alerts
  }
}

/** A login page shows the service is reachable again, not that it is healthy. */
export function recoveredWords(r: ProbeResult | undefined): string {
  return r?.unverified ? "is answering again, but its health can't be confirmed" : "recovered";
}

export async function runMonitorCycle(
  env: Env,
  options: { flushInboxIfHealthy?: boolean; notifyOnTransition?: boolean; repairThenAlert?: boolean; onLostAlert?: () => void } = {},
): Promise<{
  results: ProbeResult[];
  alertsSent: string[];
  inboxFlush: { checked: number; delivered: number; failed: number } | null;
  pcCmdFlush: { checked: number; delivered: number; failed: number } | null;
  inboxDrain: { checked: number; drained: number; protected: number; dryRun: boolean; cutoffIso: string } | null;
  alertBridge: BridgeRunResult | null;
  healthAlerts: HealthAlertRun | null;
  githubArchived: number | null;
  /** Alert jobs that failed in this cycle, or stuck alerts Josh could not be told about. Fixed names only. */
  failedJobs: string[];
}> {
  const state = getHubState(env);
  const targets = await buildMonitorTargetsAsync(env);
  // Unreadable means nothing is held back: a check that runs too often is better than one that never runs.
  const held = heldPaidChecks(await Promise.resolve(state.getMonitorSnapshot?.()).catch(() => undefined) ?? [], Date.now());
  const results = [
    ...(await Promise.all(targets.map((t) => probeEndpoint(t, env)))),
    ...(await runFunctionalProbes(env, held)),
  ];
  const alertsSent: string[] = [];
  // Under ESTOP (or an unreadable ESTOP state) the engine does not act, so the old transition alerts stay on:
  // ESTOP stops actions, never observation or paging.
  const engine = options.repairThenAlert === true &&
    (await readStopGate(env).then((e) => !e.stopped && !e.corrupt).catch(() => false));

  const tooSoon = new Set<string>();
  for (const r of results) {
    // Repair-then-alert owns down/recovered alerts: no Telegram and no direct alert event from the monitor.
    const { row, transition } = await state.updateMonitorResult(r, { quiet: engine });
    if (!r.ok && PC_LINK_TARGETS.has(r.target) && row.consecutive_failures < failuresBeforeAlert(r.target)) tooSoon.add(r.target);
    if (options.notifyOnTransition !== false && !engine) {
      if (transition === "down_alert") {
        const msg = `RED: ${r.target} unreachable from Cloudflare Edge. Where: ${r.url} (code=${r.code}, err=${r.error || "timeout"}, failures=${row.consecutive_failures}).`;
        if (await sendTelegramAlert(env, msg, { category: "outage", retryRefused: true })) alertsSent.push(msg);
      } else if (transition === "recovered_alert") {
        const msg = `OK: ${r.target} ${recoveredWords(r)}. Where: ${r.url} (HTTP ${r.code}, ${r.latencyMs}ms).`;
        if (await sendTelegramAlert(env, msg, { category: "outage", retryRefused: true })) alertsSent.push(msg);
      }
    }
  }

  // A link that keeps dropping and coming back never fails three times in a row, so half of the last hour counts too.
  if (engine) for (const target of await mostlyFailing(env, tooSoon)) tooSoon.delete(target);
  // The PC being off pauses its services; it is not an outage.
  if (engine) for (const target of await pausedPcTargets(env, results)) tooSoon.add(target);
  await logMonitorHistory(env, results);
  const failedJobs: string[] = [];
  if (engine) {
    const incidents = await runRepairThenAlert(env, [...results, ...held], Date.now(), tooSoon); // never throws; skips itself under ESTOP
    if (!incidents || incidents.errors > 0) failedJobs.push("outage-alerts");
  }

  let inboxFlush: { checked: number; delivered: number; failed: number } | null = null;
  let pcCmdFlush: { checked: number; delivered: number; failed: number } | null = null;
  let inboxDrain: { checked: number; drained: number; protected: number; dryRun: boolean; cutoffIso: string } | null = null;
  let alertBridge: BridgeRunResult | null = null;
  let healthAlerts: HealthAlertRun | null = null;
  let githubArchived: number | null = null;
  const paperclipOk = results.find((r) => r.target === "paperclip-hub")?.ok === true;
  const mailMcpOk = results.find((r) => r.target === "mail-mcp")?.ok === true;
  if (options.flushInboxIfHealthy !== false) {
    const estop = await readStopGate(env);
    if (estop.stopped || estop.corrupt) {
      console.log(
        `[estop] Skipping monitor inbox/pc-cmd flush (${estop.corrupt ? "corrupt_fail_closed" : estop.reason || "active"})`,
      );
    } else {
      // Before anything counts stuck items, so commands that waited for the PC go out instead of being counted as stuck.
      if (mailMcpOk) {
        pcCmdFlush = await flushPcMailCommandQueue(env).catch((err) => {
          console.log(`[pc-mail-cmd] failed: ${err instanceof Error ? err.message : String(err)}`);
          failedJobs.push("pc-mail-commands");
          return null;
        });
      }
      if (isHealthOnly(env)) githubArchived = await state.drainHealthOnlyGithubInbox();
      // Record health transitions before the bridge processes pending events.
      healthAlerts = await collectHealth(env, { persist: true })
        .then(async (report) => {
          await saveAgentAnswers(env, report).catch(() => {}); // display only: must never stop an alert
          return evaluateHealthAlerts(env, report);
        })
        .catch((err) => {
          console.log(`[health-alerts] failed: ${err instanceof Error ? err.message : String(err)}`);
          return null;
        });
      alertBridge = await bridgeInboxAlerts(env).catch((err) => {
        console.log(`[alert-bridge] failed: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      });
      if (!healthAlerts || healthAlerts.errors.length > 0) failedJobs.push("health-alerts");
      if (!alertBridge) failedJobs.push("alert-bridge");
      // A stuck alert is not a dead hub: Josh is told once. Only when that fails does the outside watch hear.
      if (!(await tellStuckAlerts(env, Date.now(), options.onLostAlert))) failedJobs.push("alerts-stuck");
      inboxDrain = await drainExpiredInboxItems(env, INBOX_TTL_HOURS);
      if (paperclipOk) {
        inboxFlush = await flushPaperclipInbox(env);
      }
    }
  }

  return { results, alertsSent, inboxFlush, pcCmdFlush, inboxDrain, alertBridge, healthAlerts, githubArchived, failedJobs };
}
