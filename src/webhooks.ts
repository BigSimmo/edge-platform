import { SECURITY_OPEN, buildGithubAlertEvents } from "./alertEvents";
import type { CheckSendRule, Env, IntakeMessage, WebhookEventRecord } from "./types";
import {
  PayloadTooLargeError,
  jsonResponse,
  matchesClinicalPolicy,
  noticeBlocked,
  readBoundedBytes,
  redactSecrets,
  resolveSecret,
  timingSafeEqualStr,
  verifyHmacSha256,
} from "./security";
import { getHubState } from "./state";
import { dispatchCheckFailure, notifyGithubWorkflow, sendTelegramAlert } from "./monitor";
import { applyPriorityFloor, classifyWebhookAlertCategory, dispatchTelegramAlert } from "./alertBudget";
import { hasProtectedWording } from "./alertSettings";
import { logWebhookAudit } from "./opsDb";
import { raiseToFloor, summarizeNonClinicalTriage, urgencyByWords } from "./triage";
import { handleBotCallbackQuery, handleBotMessage } from "./botCommands";
import { recordGithubChange } from "./hubChanges";

type WebhookSource = "github" | "sentry" | "railway" | "generic";

const ALLOWED_SOURCES = new Set<string>(["github", "sentry", "railway", "generic"]);

interface ClassifiedWebhook {
  accepted: boolean;
  eventType: string;
  priority: IntakeMessage["priority"];
  title: string;
  summary: string;
  /** The AI can rank it higher than this, never lower. Unset = the AI decides. */
  floor?: IntakeMessage["priority"];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function hasEdgeSecret(request: Request, secret: string): boolean {
  if (!secret) return false;
  const header = (request.headers.get("x-edge-secret") || "").trim();
  return header.length > 0 && timingSafeEqualStr(header, secret);
}

function hasBearerSecret(request: Request, secret: string): boolean {
  if (!secret) return false;
  const auth = (request.headers.get("authorization") || "").trim();
  const match = /^Bearer\s+(.+)$/i.exec(auth);
  return Boolean(match && timingSafeEqualStr(match[1].trim(), secret));
}

async function isAuthorized(
  request: Request,
  env: Env,
  source: WebhookSource,
  rawBytes: ArrayBuffer,
): Promise<boolean> {
  const secret = await resolveSecret(env.WEBHOOK_SECRET, env.SS_WEBHOOK_SECRET);
  switch (source) {
    case "github":
      return verifyHmacSha256(secret, rawBytes, request.headers.get("x-hub-signature-256"), "sha256=");
    case "sentry":
      return (
        (await verifyHmacSha256(secret, rawBytes, request.headers.get("sentry-hook-signature"), "")) ||
        hasEdgeSecret(request, secret)
      );
    case "railway":
    case "generic":
      return hasEdgeSecret(request, secret) || hasBearerSecret(request, secret);
  }
}

function classifyGithub(request: Request, body: Record<string, unknown>): ClassifiedWebhook {
  const ghEvent = (request.headers.get("x-github-event") || "").trim().toLowerCase() || "unknown";
  const action = asString(body.action).toLowerCase();
  const repoObj = asRecord(body.repository);
  const repo = asString(repoObj?.full_name) || asString(repoObj?.name);
  const sender = asString(asRecord(body.sender)?.login);

  let accepted = false;
  let priority: IntakeMessage["priority"] = "normal";
  let floor: IntakeMessage["priority"] | undefined;
  let detail = action;

  if (ghEvent === "ping" || ghEvent === "star" || ghEvent === "fork" || ghEvent === "watch") {
    accepted = false;
  } else if (ghEvent === "workflow_run" || ghEvent === "check_run" || ghEvent === "check_suite") {
    const nested = asRecord(body[ghEvent]);
    const conclusion = (asString(nested?.conclusion) || asString(body.conclusion)).toLowerCase();
    detail = conclusion || action;
    accepted = conclusion === "failure" || conclusion === "timed_out" || conclusion === "action_required";
    priority = "high";
    // Only the run itself: its check events report the same failure, and feature branches stay with the AI.
    const branch = asString(nested?.head_branch);
    if (ghEvent === "workflow_run" && branch && branch === (asString(repoObj?.default_branch) || "main")) floor = "high";
  } else if (ghEvent === "pull_request") {
    accepted =
      action === "opened" ||
      action === "reopened" ||
      action === "review_requested" ||
      action === "changes_requested";
  } else if (ghEvent === "issues") {
    accepted = action === "opened";
  } else if (
    ghEvent === "dependabot_alert" ||
    ghEvent === "code_scanning_alert" ||
    ghEvent === "secret_scanning_alert"
  ) {
    accepted = true;
    priority = "high";
    if (SECURITY_OPEN.has(action)) floor = "high";
  }

  const pr = asRecord(body.pull_request);
  const issue = asRecord(body.issue);
  const workflowRun = asRecord(body.workflow_run);
  const checkRun = asRecord(body.check_run);
  const alert = asRecord(body.alert);
  const advisory = asRecord(alert?.security_advisory);
  const subject =
    asString(pr?.title) ||
    asString(issue?.title) ||
    asString(workflowRun?.name) ||
    asString(checkRun?.name) ||
    asString(advisory?.summary) ||
    asString(asRecord(alert?.rule)?.description);
  const url =
    asString(pr?.html_url) ||
    asString(issue?.html_url) ||
    asString(workflowRun?.html_url) ||
    asString(checkRun?.html_url) ||
    asString(alert?.html_url) ||
    asString(repoObj?.html_url);

  const eventType = detail ? `${ghEvent}.${detail}` : ghEvent;
  const title = `[github] ${eventType}${repo ? ` on ${repo}` : ""}`;
  const summaryParts = [
    subject || `GitHub ${eventType}`,
    repo ? `repo=${repo}` : "",
    sender ? `by=${sender}` : "",
    url,
  ].filter(Boolean);

  return {
    accepted,
    eventType,
    priority,
    floor,
    title,
    summary: summaryParts.join(" | "),
  };
}

function githubWorkflowCompletionId(request: Request, body: Record<string, unknown>): string | null {
  if (request.headers.get("x-github-event")?.trim().toLowerCase() !== "workflow_run" ||
      asString(body.action).toLowerCase() !== "completed") return null;
  const workflow = asRecord(body.workflow_run);
  const status = asString(workflow?.status).toLowerCase();
  const conclusion = asString(workflow?.conclusion).toLowerCase();
  const identity = [asRecord(body.repository)?.id, workflow?.id, workflow?.run_attempt];
  if (status !== "completed" || !["failure", "timed_out", "action_required"].includes(conclusion) ||
      !identity.every((value) => typeof value === "number" && Number.isSafeInteger(value) && value > 0)) {
    return null;
  }
  return `wh_github_workflow_${identity.join("_")}_${status}_${conclusion}`;
}

function classifySentry(request: Request, body: Record<string, unknown>): ClassifiedWebhook {
  const resource = (request.headers.get("sentry-hook-resource") || "").trim().toLowerCase();
  const action = asString(body.action).toLowerCase();
  const data = asRecord(body.data);
  const issue = asRecord(data?.issue);
  const eventObj = asRecord(data?.event) || asRecord(body.event);

  const level = (
    asString(body.level) ||
    asString(body.severity) ||
    asString(eventObj?.level) ||
    asString(issue?.level)
  ).toLowerCase();

  let accepted = false;
  if (level !== "debug" && level !== "info") {
    accepted =
      level === "error" ||
      level === "fatal" ||
      level === "critical" ||
      action === "created" ||
      action === "triggered";
  }

  let priority: IntakeMessage["priority"] = "normal";
  if (level === "fatal" || level === "critical") {
    priority = "critical";
  } else if (level === "error" || action === "created" || action === "triggered") {
    priority = "high";
  }

  const project = asString(body.project_slug) || asString(asRecord(issue?.project)?.slug);
  const rawTitle =
    asString(issue?.title) ||
    asString(eventObj?.title) ||
    asString(body.title) ||
    asString(body.message) ||
    `Sentry ${resource || action || level || "event"}`;
  const url = asString(body.url) || asString(issue?.permalink) || asString(eventObj?.web_url);

  const eventType = [resource || "sentry", action || level || "event"].filter(Boolean).join(".");
  const title = `[sentry] ${rawTitle}`;
  const summaryParts = [
    rawTitle,
    level ? `level=${level}` : "",
    action ? `action=${action}` : "",
    project ? `project=${project}` : "",
    url,
  ].filter(Boolean);

  return {
    accepted,
    eventType,
    priority,
    title,
    summary: summaryParts.join(" | "),
  };
}

function classifyGenericOrRailway(
  source: "railway" | "generic",
  body: Record<string, unknown>,
): ClassifiedWebhook {
  const level = (asString(body.level) || asString(body.severity)).toLowerCase();
  const status = asString(body.status).toUpperCase();
  const evName = asString(body.event) || asString(body.type);

  const isNoise = level === "debug" || level === "info" || status === "SUCCESS" || status === "HEALTHY";
  const accepted = !isNoise;

  const signalText = `${level} ${status} ${evName} ${asString(body.title)}`;
  const priority: IntakeMessage["priority"] = /(error|critical|fail|crash)/i.test(signalText)
    ? "high"
    : "normal";

  const rawTitle =
    asString(body.title) ||
    asString(body.name) ||
    evName ||
    (status ? `${source} ${status}` : `${source} event`);
  const message =
    asString(body.message) ||
    asString(body.summary) ||
    asString(body.description) ||
    asString(body.body);
  const service =
    asString(asRecord(body.service)?.name) ||
    asString(body.service_name) ||
    asString(body.service);
  const url = asString(body.url);

  const eventType = evName || (status ? status.toLowerCase() : "") || level || "webhook";
  const title = `[${source}] ${rawTitle}`;
  const summaryParts = [
    message || rawTitle,
    status ? `status=${status}` : "",
    level ? `level=${level}` : "",
    service ? `service=${service}` : "",
    url,
  ].filter(Boolean);

  return {
    accepted,
    eventType,
    priority,
    title,
    summary: summaryParts.join(" | "),
  };
}

function classifyWebhook(
  source: WebhookSource,
  request: Request,
  body: Record<string, unknown>,
): ClassifiedWebhook {
  switch (source) {
    case "github":
      return classifyGithub(request, body);
    case "sentry":
      return classifySentry(request, body);
    case "railway":
    case "generic":
      return classifyGenericOrRailway(source, body);
  }
}

const DELIVERY_UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A notice whose text is withheld must still page when it reports an outage or an emergency stop. */
function withheldPriority(notice: Pick<ClassifiedWebhook, "eventType" | "title" | "summary"> & { priority?: IntakeMessage["priority"] }): IntakeMessage["priority"] {
  const stored = `${notice.eventType}\n${notice.title}\n${notice.summary}`;
  // Machine names join words, as in "service_down", "serviceDown", "APIDown" and "db2Down". Each way of
  // splitting them is read as well as the stored text, so splitting can only add a word.
  const joined = stored.replace(/_/g, " ").replace(/([a-z\d])([A-Z])/g, "$1 $2");
  const split = joined.replace(/([A-Z])([A-Z][a-z])/g, "$1 $2");
  const text = `${stored}\n${joined}\n${split}`;
  if (/\be[\s-]?stop(?!pel)|\bemergency[\s-]*stop|\b(?:outages|offline|unreachable|unhealthy|unavailable|downtime)\b/i.test(text)) return "critical";
  return raiseToFloor(urgencyByWords(text), notice.priority ?? "normal");
}

/**
 * Text of a notice as it may be stored, queued or sent. Screened before any of those, on the full text and again
 * as cut to its stored length, because a cut can bring a name and a number together. The stored record leaves out the
 * title, so it is screened in that shape too, with the caller's delivery id. When the clinical policy matches, or the
 * check itself fails, a neutral stub goes out in its place so the alert is still delivered.
 */
export function screenWebhookNotice(
  source: WebhookSource,
  notice: Pick<ClassifiedWebhook, "eventType" | "title" | "summary">,
  isBlocked: (text: string) => boolean = matchesClinicalPolicy,
  deliveryId = "",
): { eventType: string; title: string; summary: string; withheld: boolean } {
  const blocked = (n: typeof notice) => noticeBlocked(`${n.eventType}\n${n.title}\n${n.summary}`, isBlocked);
  if (!blocked(notice)) {
    const cut = {
      eventType: redactSecrets(notice.eventType).slice(0, 80),
      title: redactSecrets(notice.title).slice(0, 200),
      summary: redactSecrets(notice.summary).slice(0, 2000),
    };
    if (!blocked(cut) && !noticeBlocked(`${deliveryId}\n${cut.eventType}\n${cut.summary}`, isBlocked)) return { ...cut, withheld: false };
  }
  // GitHub event types come from its fixed event, action and conclusion names. The others can be free text.
  const eventType = source === "github" && /^[a-z_.]{1,80}$/.test(notice.eventType) ? notice.eventType : "notice";
  return {
    eventType,
    title: `[${source}] ${eventType} (details withheld)`,
    summary: `${withheldPriority(notice) === "critical" ? "It has an urgent word, such as outage, down or emergency stop. " : ""}Details withheld by the privacy filter. Open ${source} to see this notice.`,
    withheld: true,
  };
}

export async function handleTelegramWebhook(request: Request, env: Env): Promise<Response> {
  // Telegram has its own secret. There is no fallback to the shared WEBHOOK_SECRET: these buttons can stop and resume agents.
  const expectedSecret = await resolveSecret(env.TELEGRAM_WEBHOOK_SECRET, env.SS_TELEGRAM_WEBHOOK_SECRET);
  if (!expectedSecret) {
    return jsonResponse({ error: "server_misconfigured", detail: "Telegram webhook secret not configured" }, 500);
  }

  const suppliedSecret = (request.headers.get("x-telegram-bot-api-secret-token") || "").trim();
  if (!suppliedSecret || !timingSafeEqualStr(suppliedSecret, expectedSecret)) {
    return jsonResponse({ error: "unauthorized", detail: "Invalid X-Telegram-Bot-Api-Secret-Token" }, 401);
  }

  let body: Record<string, unknown>;
  try {
    const bounded = await readBoundedBytes(request, 131072);
    const rawText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bounded);
    const parsed: unknown = JSON.parse(rawText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return jsonResponse({ error: "invalid_json", detail: "Expected JSON object" }, 400);
    }
    body = parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return jsonResponse({ error: "payload_too_large", detail: err.message }, 413);
    }
    return jsonResponse({ error: "invalid_json" }, 400);
  }

  const cq = asRecord(body.callback_query);
  if (cq) {
    if (asString(cq.data).startsWith("bot:")) {
      return await handleBotCallbackQuery(env, cq);
    }
    // The Telegram Approve/Reject workflow is retired (josh, 19 Dec 2026): Telegram is a pager, never an approval route.
    return jsonResponse({ ok: true, ignored: true, reason: "unsupported_callback" });
  }
  const incomingMsg = asRecord(body.message);
  if (incomingMsg) {
    return await handleBotMessage(env, incomingMsg);
  }
  return jsonResponse({ ok: true, ignored: true, reason: "no_callback_query" });
}

async function resolveCloudflareWebhookSecret(env: Env): Promise<string> {
  const dedicated = await resolveSecret(env.CF_WEBHOOK_AUTH_SECRET, env.SS_CF_WEBHOOK_AUTH_SECRET);
  if (dedicated) return dedicated;
  return (env.EDGE_WEBHOOK_SECRET || "").trim();
}

/** Besides the wording his own alert settings protect, these can sit inside a longer word. */
const PROTECTED_CHECK = /secret|security|safety|leak|credential|guard|codeql|backup|restore|patient|phi|stop|deploy|release/i;

/** One finished check in a signed delivery: a stable name for it when it ran on the default branch, and whether it passed. */
async function finishedCheck(request: Request, body: Record<string, unknown>): Promise<{ onDefault: boolean; key: string | null; passed: boolean; run: string | null; event: string } | null> {
  const event = (request.headers.get("x-github-event") || "").trim().toLowerCase();
  if (event !== "workflow_run" && event !== "check_run" && event !== "check_suite") return null;
  const nested = asRecord(body[event]);
  const suite = event === "check_run" ? asRecord(nested?.check_suite) : nested;
  const repo = asRecord(body.repository);
  const branch = asString(suite?.head_branch).toLowerCase();
  const main = asString(repo?.default_branch).toLowerCase();
  if (!branch || !main) return null;
  const onDefault = branch === main || branch === "main" || branch === "master";
  // GitHub's own numbers, so a renamed check or a shared name can't be taken for another.
  const id = event === "workflow_run" ? nested?.workflow_id : asRecord(nested?.app)?.id;
  const known = onDefault && Number.isSafeInteger(repo?.id) && Number.isSafeInteger(id);
  const name = event === "check_run" ? `:${asString(nested?.name)}` : "";
  // Hashed, because the branch and the check's name are anyone's wording and the key is stored.
  const key = known ? await sha256Hex(`${repo?.id}:${event}:${id}:${branch}${name}`) : null;
  // The suite number is the one thing a workflow and its jobs share.
  const suiteId = event === "workflow_run" ? nested?.check_suite_id : suite?.id;
  const run = known && Number.isSafeInteger(suiteId) ? `${repo?.id}:${suiteId}` : null;
  return { onDefault, key, passed: asString(nested?.conclusion).toLowerCase() === "success", run, event };
}

/** Cloudflare's own fields (data.tunnel_id, data.new_status), never its wording. Null for anything else, which stays instant. */
function tunnelNotice(alertType: string, data: unknown): { id: string; status: "healthy" | "degraded" | "down" } | null {
  const d = asRecord(data);
  const id = asString(d?.tunnel_id).toLowerCase();
  const status = asString(d?.new_status).toLowerCase().replace(/^tunnel_status_type_/, "");
  if (alertType !== "tunnel_health_event" || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) return null;
  return status === "healthy" || status === "degraded" || status === "down" ? { id, status } : null;
}

/**
 * Handles Cloudflare Alerting v3 webhook notifications (`POST /webhooks/cloudflare`).
 * Authenticates `cf-webhook-auth` header (timing-safe) against CF_WEBHOOK_AUTH_SECRET (or EDGE_WEBHOOK_SECRET).
 * Fails closed (500) when neither dedicated secret is configured; never falls back to shared WEBHOOK_SECRET.
 */
export async function handleCloudflareWebhook(request: Request, env: Env): Promise<Response> {
  const expectedSecret = await resolveCloudflareWebhookSecret(env);
  if (!expectedSecret) {
    return jsonResponse(
      { error: "server_misconfigured", detail: "CF_WEBHOOK_AUTH_SECRET or EDGE_WEBHOOK_SECRET not set" },
      500,
    );
  }
  const supplied = (request.headers.get("cf-webhook-auth") || "").trim();
  if (!supplied || !timingSafeEqualStr(supplied, expectedSecret)) {
    return jsonResponse({ error: "unauthorized" }, 401);
  }

  let rawBuffer: ArrayBuffer;
  try {
    const bounded = await readBoundedBytes(request, 131072);
    rawBuffer = bounded.buffer.slice(bounded.byteOffset, bounded.byteOffset + bounded.byteLength) as ArrayBuffer;
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return jsonResponse({ error: "payload_too_large", detail: err.message }, 413);
    }
    return jsonResponse({ error: "invalid_request" }, 400);
  }

  let body: Record<string, unknown>;
  try {
    const rawText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(rawBuffer);
    const parsed: unknown = JSON.parse(rawText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return jsonResponse({ error: "invalid_json", detail: "Expected JSON object" }, 400);
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return jsonResponse({ error: "invalid_json" }, 400);
  }

  const name = asString(body.name);
  const text = asString(body.text);
  const alertType = asString(body.alert_type);
  const ts = body.ts !== undefined && body.ts !== null ? String(body.ts).trim() : "";
  const isVerification =
    alertType === "real_test" ||
    (!name && !alertType && /hello world|test message/i.test(text));

  const eventId = `wh_cloudflare_${crypto.randomUUID()}`;
  const receivedAt = new Date().toISOString();

  const rawSummary = [
    name ? `name=${name}` : "",
    alertType ? `type=${alertType}` : "",
    text || "Cloudflare notification",
    ts ? `ts=${ts}` : "",
  ]
    .filter(Boolean)
    .join(" | ");
  const headerTitle = name || alertType || "Cloudflare Alert";
  // One answer for the record, the audit row and the alert. When it matches, none of the sender's text is used, the
  // alert type included. Redaction shortens text, which can bring a name and a number together, so both forms are checked.
  const clinicalBlocked = [`${headerTitle}\n${text}`, rawSummary].some((t) => noticeBlocked(t) || noticeBlocked(redactSecrets(t)));
  const eventType = redactSecrets((!clinicalBlocked && alertType) || (isVerification ? "verification_test" : "alert")).slice(0, 80);
  const safeSummary = clinicalBlocked
    ? "[REDACTED_CLINICAL_POLICY]"
    : redactSecrets(rawSummary).slice(0, 2000);

  const state = getHubState(env);
  const record = async (reason: string, accepted: number) => {
    await state.recordWebhook({
      id: eventId,
      received_at: receivedAt,
      source: "cloudflare",
      event_type: eventType,
      accepted,
      reason,
      summary: safeSummary.slice(0, 300),
    });
    await logWebhookAudit(env, {
      id: eventId,
      received_at: receivedAt,
      source: "cloudflare",
      event_type: eventType,
      accepted,
      reason,
      triage_urgency: isVerification ? "low" : "high",
      triage_summary: safeSummary.slice(0, 200),
    });
  };

  if (isVerification) {
    await record("verification_test", 1);
    return jsonResponse({ ok: true, accepted: true, verification: true, eventId }, 200);
  }

  const safeMsg = clinicalBlocked
    ? "[CLOUDFLARE] [REDACTED_CLINICAL_POLICY]"
    : redactSecrets(`[CLOUDFLARE] ${headerTitle}\n${text || safeSummary}`).slice(0, 3500);
  let cfCategory = clinicalBlocked
    ? "phi_stop"
    : classifyWebhookAlertCategory("cloudflare", eventType, `${headerTitle} ${text}`);
  // Nothing in the hub says which tunnel serves which monitored service, so a tunnel going down always alerts, once per
  // outage. Going from degraded to down alerts again. Repeats and recoveries go in the morning digest. A new outage waits
  // two minutes first (tunnelHold.ts), so a brief drop only reaches the digest. If the wait can't be set, it goes at once.
  const tunnel = cfCategory === "outage" ? tunnelNotice(alertType, body.data) : null;
  let newOutage = false;
  const digestHeldNotice = async (id: string) => {
    const brief = await state.dropTunnelNotice(id).catch(() => null);
    if (brief) await dispatchTelegramAlert(env, brief, { category: "routine_notice", digestText: brief });
  };
  if (tunnel?.status === "healthy") {
    await state.noteTunnelOutage(tunnel.id, null).catch(() => {});
    await digestHeldNotice(tunnel.id);
    cfCategory = "routine_notice";
  } else if (tunnel) {
    const told = await state.tunnelOutage(tunnel.id).catch(() => null);
    newOutage = told !== "down" && told !== tunnel.status;
    if (!newOutage) {
      // Back to what he already knows about, so a worse state still waiting is over too.
      await digestHeldNotice(tunnel.id);
      cfCategory = "routine_notice";
    } else if (await state.holdTunnelNotice(tunnel.id, tunnel.status, safeMsg).then(() => true, () => false)) {
      await record("alert_waiting", 1);
      return jsonResponse({ ok: true, accepted: true, verification: false, alertSent: false, waiting: true, eventId }, 200);
    }
  }
  const res = await dispatchTelegramAlert(env, safeMsg, {
    category: cfCategory, ...(cfCategory === "routine_notice" ? { digestText: safeMsg } : {}),
  });
  if (!res.sent && !res.queued && !res.heldBySettings) {
    await record("alert_forward_failed", 0);
    return jsonResponse({ ok: false, accepted: false, verification: false, alertSent: false, eventId, error: "telegram_forward_failed" }, 502);
  }
  if (tunnel && tunnel.status !== "healthy" && newOutage) await state.noteTunnelOutage(tunnel.id, tunnel.status).catch(() => {});
  await record(res.queued ? "alert_in_digest" : "alert_forwarded", 1);
  return jsonResponse({ ok: true, accepted: true, verification: false, alertSent: !res.queued, eventId }, 200);
}

/**
 * Authenticates, filters, logs, and optionally queues incoming webhooks from supported sources.
 */
export async function handleWebhook(request: Request, env: Env, source: string): Promise<Response> {
  if (source === "telegram") {
    return await handleTelegramWebhook(request, env);
  }
  if (source === "cloudflare") {
    return await handleCloudflareWebhook(request, env);
  }
  if (!ALLOWED_SOURCES.has(source)) {
    return jsonResponse({ error: "unsupported_source", source }, 400);
  }
  const typedSource = source as WebhookSource;

  let rawBuffer: ArrayBuffer;
  try {
    const bounded = await readBoundedBytes(request, 131072);
    rawBuffer = bounded.buffer.slice(bounded.byteOffset, bounded.byteOffset + bounded.byteLength) as ArrayBuffer;
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return jsonResponse({ error: "payload_too_large", detail: err.message }, 413);
    }
    return jsonResponse({ error: "invalid_request" }, 400);
  }

  if (!(await isAuthorized(request, env, typedSource, rawBuffer))) {
    return jsonResponse({ error: "unauthorized" }, 401);
  }

  let body: Record<string, unknown>;
  try {
    const rawText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(rawBuffer);
    const parsed: unknown = JSON.parse(rawText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return jsonResponse({ error: "invalid_json", detail: "Expected JSON object" }, 400);
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return jsonResponse({ error: "invalid_json" }, 400);
  }

  const dryRun =
    (request.headers.get("x-dry-run") || "").trim().toLowerCase() === "true" || body.dry_run === true;
  const classified = classifyWebhook(typedSource, request, body);
  // Change feed (F55): record merges and successful deploys. Swallows its own errors; never alters the response.
  if (typedSource === "github" && !dryRun) {
    await recordGithubChange(env, request.headers.get("x-github-event") || "", body);
  }
  // GitHub notices (PR opened, issue opened, ...) are logged only unless GITHUB_NOTICES_TO_INBOX=true.
  // Failures and security alerts (classified priority "high") keep the queue + Telegram path.
  const githubLogOnly = typedSource === "github" && classified.accepted && !dryRun &&
    classified.priority !== "high" && (env.GITHUB_NOTICES_TO_INBOX || "").trim().toLowerCase() !== "true";
  const githubId = typedSource === "github" && classified.accepted && !dryRun
    ? githubWorkflowCompletionId(request, body) : null;
  const rawDeliveryId =
    (request.headers.get("x-github-delivery") || request.headers.get("x-idempotency-key") || "").trim();
  const cleanDeliveryId = rawDeliveryId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
  // The caller chooses this header. A value that matches with the notice, as sent or as cleaned for storage (cleaning
  // can join up a number that was split), is hashed, so repeats are still recognised without storing it. With no id
  // there is nothing to hash, and each notice keeps its own random id. GitHub's own ids are UUIDs, which hold nothing
  // to hide and must stay readable.
  const hideDeliveryId = cleanDeliveryId !== "" &&
    !DELIVERY_UUID_RE.test(rawDeliveryId) &&
    [rawDeliveryId, cleanDeliveryId].some((id) =>
      redactSecrets(id) !== id || noticeBlocked(`${id}\n${classified.eventType}\n${classified.title}\n${classified.summary}`));
  const safeDeliveryId = hideDeliveryId
    ? await sha256Hex(rawDeliveryId)
    : cleanDeliveryId;
  const screenedId = hideDeliveryId || DELIVERY_UUID_RE.test(rawDeliveryId) ? "" : cleanDeliveryId;
  const deliveryEventId = !githubId && safeDeliveryId ? `wh_${typedSource}_del_${safeDeliveryId}` : null;
  const eventId = githubId ?? deliveryEventId ?? `wh_${typedSource}_${crypto.randomUUID()}`;

  const state = getHubState(env);
  let movedAnAlert = false;
  const check: CheckSendRule = {};

  // Structured alert event from the HMAC-verified delivery (JOSA-653): failures AND recoveries, with stable
  // repo/workflow/branch or alert-number keys. Built from validated fields only; never from free text.
  if (typedSource === "github" && !dryRun) {
    const ghName = (request.headers.get("x-github-event") || "").trim();
    const alertEvs = buildGithubAlertEvents(env, ghName, body, `gh:${eventId}`);
    for (const alertEv of alertEvs) {
      if (alertEv.op === "open" && classified.accepted) alertEv.inboxItemId = eventId;
      try {
        if ((await state.recordAlertEvent(alertEv))?.inserted !== false) movedAnAlert = true;
      } catch (err) {
        // Fail the delivery before anything is logged or queued, so GitHub (or the redelivery helper, which skips
        // only deliveries with a webhook_events row, which routine notices no longer have) sends it again. Event IDs derive from the delivery ID, so the
        // retry re-records idempotently. Swallowing this would lose a recovery for good.
        console.log(`[alert-event] record failed: ${err instanceof Error ? err.message : String(err)}`);
        return jsonResponse({ ok: false, accepted: classified.accepted, queued: false, eventId, reason: "alert_event_unrecorded" }, 503);
      }
    }
  }

  const finished = typedSource === "github" && !dryRun ? await finishedCheck(request, body) : null;
  if (finished?.key) {
    const wording = `${classified.title} ${classified.summary}`;
    const pair = finished.run ? { run: finished.run, event: finished.event, guarded: PROTECTED_CHECK.test(wording) || hasProtectedWording(wording) } : undefined;
    if (finished.passed) await state.clearCheckFailure(finished.key, pair).catch(() => {});
    else Object.assign(check, { githubWorkflowAlertKey: finished.key, githubWorkflowAlertPair: pair });
  } else if (finished && !finished.onDefault) {
    // Ordinary only when its wording names nothing about safety, security, backups or a release.
    const text = `${classified.title} ${classified.summary}`;
    check.githubWorkflowAlertRoutine = !PROTECTED_CHECK.test(text) && !hasProtectedWording(text) &&
      ["unknown", "routine_notice"].includes(classifyWebhookAlertCategory("github", classified.eventType, text));
  }

  if (deliveryEventId && classified.accepted && !dryRun && typeof state.hasWebhookEvent === "function") {
    if (await state.hasWebhookEvent(deliveryEventId)) {
      return jsonResponse({ ok: true, accepted: true, duplicate: true, queued: false, eventId: deliveryEventId }, 200);
    }
  }

  const { eventType: safeEventType, title: safeTitle, summary: safeSummary, withheld } =
    screenWebhookNotice(typedSource, classified, matchesClinicalPolicy, screenedId);
  const reason = !classified.accepted ? "filtered_noise" : dryRun ? "dry_run" : githubLogOnly ? "logged_only" : "queued";
  const receivedAt = new Date().toISOString();

  let triage: { urgency: IntakeMessage["priority"]; summary: string; model: string } | null = null;
  async function tryTriage(input: { source: string; title: string; text: string }) {
    // A stub has nothing to assess; its priority is set below from the full notice.
    if (withheld) return null;
    try {
      const result = await summarizeNonClinicalTriage(env, input);
      // The assessment can put a name and a number side by side that were far apart in the notice.
      return [input.title, `${screenedId}\n${safeEventType}`]
        .some((lead) => noticeBlocked(`${lead}\n${result.summary}\n${input.text}`)) ? null
        : classified.floor ? { ...result, urgency: raiseToFloor(result.urgency, classified.floor) } : result;
    } catch {
      return null;
    }
  }
  if (classified.accepted && !githubId && !githubLogOnly) {
    triage = await tryTriage({ source: typedSource, title: safeTitle, text: safeSummary });
  }

  const webhookRecord: WebhookEventRecord = {
    id: eventId,
    received_at: receivedAt,
    source: typedSource,
    event_type: safeEventType,
    accepted: classified.accepted ? 1 : 0,
    reason,
    summary: (triage ? `[${triage.urgency}] ${triage.summary} | ${safeSummary}` : safeSummary).slice(0, 300),
  };
  // Recording a delivery marks it as seen, so one bound for the queue is recorded only once it is there (below).
  const willQueue = reason === "queued";
  // GitHub sends thousands of routine notices an hour (a check was created, queued, passed on a branch). The store keeps only
  // the newest 100 deliveries, so recording those pushed real ones out within a minute, repeats were no longer recognised,
  // and every write queued behind the hub's other work. A routine notice that opened or closed no alert is only logged.
  const routine = typedSource === "github" && !classified.accepted && !movedAnAlert;
  if (!githubId && !willQueue && !routine) await state.recordWebhook(webhookRecord);

  const writeAudit = (fallbackSummary = safeSummary) => logWebhookAudit(env, {
    id: eventId,
    received_at: receivedAt,
    source: typedSource,
    event_type: safeEventType,
    accepted: classified.accepted ? 1 : 0,
    reason: githubId ? "workflow_completion" : reason,
    triage_urgency: triage?.urgency ?? classified.priority,
    triage_summary: triage?.summary ?? fallbackSummary.slice(0, 200),
  });
  // Skip persisting filtered_noise rows to D1 webhook_audit (emit Workers Log instead to bound D1 growth).
  if (!githubId && classified.accepted) {
    if (!willQueue) await writeAudit();
  } else if (!classified.accepted) {
    console.log(JSON.stringify({ event: "webhook_filtered_noise", source: typedSource, eventType: safeEventType, eventId }));
  }

  if (!classified.accepted) {
    return jsonResponse({ ok: true, accepted: false, reason: "filtered_noise", eventId });
  }

  if (dryRun) {
    return jsonResponse({ ok: true, accepted: true, dryRun: true, queued: false, eventId, triage }, 202);
  }

  if (githubLogOnly) {
    return jsonResponse({ ok: true, accepted: true, queued: false, logOnly: true, eventId });
  }

  const initialItem: IntakeMessage = {
    id: eventId, source: typedSource, title: safeTitle, body: safeSummary,
    priority: withheld ? withheldPriority(classified) : classified.priority,
    target: body.target === "paperclip" ? "paperclip" : "inbox",
  };
  function buildDispatch(assessment: typeof triage, base: IntakeMessage) {
    const priority = assessment?.urgency || base.priority;
    const enrichedBody = assessment
      ? `AI Triage (${assessment.urgency}, ${assessment.model}): ${assessment.summary}\n\n${base.body}`.slice(0, 3500)
      : base.body;
    const item: IntakeMessage = { ...base, body: enrichedBody, priority };
    const notify = priority === "high" || priority === "critical";
    const alertText = `[${base.source.toUpperCase()}] ${base.title}\n${assessment?.summary || base.body}`;
    // A critical notice always goes straight out.
    return { item, notify, alertText, check: {
      githubWorkflowAlertKey: priority === "critical" ? undefined : check.githubWorkflowAlertKey,
      githubWorkflowAlertRoutine: priority === "critical" ? undefined : check.githubWorkflowAlertRoutine,
      githubWorkflowAlertPair: priority === "critical" ? undefined : check.githubWorkflowAlertPair,
    } };
  }

  const { item, notify, alertText, check: sendRule } = buildDispatch(triage, initialItem);
  if (githubId) {
    let admission: { duplicate: boolean; message: IntakeMessage | null };
    let ownsQueueAttempt = false;
    let auditSummary = safeSummary;
    try {
      admission = await state.admitGithubWorkflow(webhookRecord, {
        ...item, githubWorkflowCompletion: true, githubWorkflowAlert: notify ? alertText : undefined, ...sendRule,
      });
      const claim = await state.claimGithubWorkflowEffect(eventId, "queue");
      if (claim.token) {
        ownsQueueAttempt = true;
        try {
          if (!claim.message) throw new Error("Queue retry message is unavailable");
          admission.message = claim.message;
          auditSummary = claim.message.body;
          if (claim.plan) {
            const original = claim.message;
            triage = await tryTriage({ source: original.source, title: original.title, text: original.body });
            const plan = buildDispatch(triage, original);
            const message: IntakeMessage = {
              ...plan.item, githubWorkflowCompletion: true,
              githubWorkflowAlert: plan.notify ? plan.alertText : undefined, ...plan.check,
            };
            if (!await state.saveGithubWorkflowPlan(eventId, claim.token, message)) {
              throw new Error("Queue planning claim expired");
            }
            admission.message = message;
          }
          await env.INTAKE_QUEUE.send(admission.message);
        } catch {
          // A queue submission can be accepted before the response is lost. The stable ID and
          // downstream effect claims make a later queue submission safe.
          await state.finishGithubWorkflowEffect(eventId, "queue", claim.token, "pending");
          throw new Error("Queue admission unconfirmed");
        }
        await state.finishGithubWorkflowEffect(eventId, "queue", claim.token, "sent");
      } else if (claim.status !== "sent") {
        throw new Error("Queue admission unconfirmed");
      }
    } catch {
      if (ownsQueueAttempt) await writeAudit(auditSummary);
      return jsonResponse({ ok: false, accepted: true, queued: false, eventId, reason: "queue_admission_unconfirmed" }, 503);
    }
    if (ownsQueueAttempt) await writeAudit(auditSummary);
    let alert: string;
    try {
      if (admission.message?.githubWorkflowAlert) {
        alert = await notifyGithubWorkflow(env, eventId, admission.message.githubWorkflowAlert, admission.message);
      } else {
        // The queue now owns the retained message. A duplicate without its body only reads the effect.
        alert = (await state.getGithubWorkflowEffect(eventId, "telegram")) ?? "uncertain";
      }
    } catch {
      alert = "uncertain";
    }
    const confirmed = alert === "sent" || alert === "not_required";
    return jsonResponse({ ok: confirmed, accepted: true, queued: true, eventId, triage,
      duplicate: admission.duplicate, alert }, confirmed ? 202 : 503);
  }

  try {
    await env.INTAKE_QUEUE.send(item);
  } catch {
    return jsonResponse({ ok: false, accepted: true, queued: false, eventId, reason: "queue_admission_failed" }, 503);
  }
  try {
    await state.recordWebhook(webhookRecord);
  } catch (err) {
    // It is queued, so the alert below must still go out.
    console.error(`[webhook] ${eventId} queued but not recorded: ${redactSecrets(err instanceof Error ? err.message : String(err))}`);
  }
  await writeAudit();
  if (notify) {
    // A notice triaged `critical` is never deferred to the digest.
    const webhookCategory = applyPriorityFloor(
      classifyWebhookAlertCategory(typedSource, classified.eventType, `${classified.title} ${classified.summary}`),
      item.priority === "critical" ? null : "high",
    );
    await dispatchCheckFailure(env, alertText, sendRule, () => sendTelegramAlert(env, alertText, {
      category: webhookCategory,
      digestText: `${typedSource} notice: ${safeEventType.slice(0, 60)}`,
      retryRefused: true,
    }));
  }

  return jsonResponse({ ok: true, accepted: true, queued: true, eventId, triage }, 202);
}
