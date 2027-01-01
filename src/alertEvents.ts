import type { Env } from "./types";
import { noticeBlocked, redactSecrets } from "./security";

/**
 * Structured alert events for the Paperclip bridge (JOSA-653, review round 1).
 *
 * Events are built only by trusted producers (HMAC-verified GitHub webhooks, the monitor transition handler,
 * and a provenance-checked import of already-queued webhook items). Every Paperclip payload is rendered from a
 * fixed template over validated identifiers: inbox/body text is never copied through.
 */

/** Who gets new alert tasks, in order. josh, 31 Dec 2026: keep jobs off Hermes Cloud; it is only the fallback. */
export const ASSIGNEE_AGENT_NAMES: readonly string[] = ["openclaw-cloud", "hermes-cloud"];
export const INBOX_STALLED_MINUTES = 30;
const DEFAULT_GITHUB_OWNERS = ["bigsimmo"];
const MAIN_BRANCHES = new Set(["main", "master"]);
const FAILURE_CONCLUSIONS = new Set(["failure", "timed_out", "action_required"]);
const SECURITY_EVENTS = new Set(["dependabot_alert", "code_scanning_alert", "secret_scanning_alert"]);
export const SECURITY_OPEN = new Set(["created", "reopened", "reintroduced", "auto_reopened", "appeared_in_branch", "reopened_by_user", "publicly_leaked", "validated"]);
const SECURITY_RESOLVE = new Set(["fixed", "resolved", "dismissed", "auto_dismissed", "closed_by_user", "revoked", "resolved_by_push"]);

export type AlertKind = "ci_failure" | "security" | "monitor_down" | "health" | "digest";

export interface AlertEventInput {
  eventId: string;
  sourceKey: string;
  op: "open" | "resolve";
  kind: AlertKind;
  title: string;
  detail: string;
  priority: "high" | "medium";
  /** Inbox row this event was imported from (acked once the event is confirmed). */
  inboxItemId?: string | null;
}

export function buildStalledInboxAlert(count: number, nowMs: number, healthOnly: boolean): AlertEventInput {
  const sourceKey = healthOnly ? "cloud-health:inbox-stalled" : "inbox-stalled";
  const op = count > 0 ? "open" : "resolve";
  return {
    eventId: `${sourceKey}:${op}:${nowMs}`, sourceKey, op, kind: "health", priority: "high",
    title: "Edge Hub inbox stalled",
    detail: count > 0
      ? `${count} deliverable item${count === 1 ? "" : "s"} (Paperclip or PC mail) ${count === 1 ? "has" : "have"} been queued for more than ${INBOX_STALLED_MINUTES} minutes with zero delivery attempts. Check the inbox drain and delivery routes. Plain inbox notices have no consumer and are not counted here.`
      : "No deliverable queued items older than 30 minutes remain without a delivery attempt.",
  };
}

export function buildExpiredInboxAlert(count: number, nowMs: number, healthOnly = false): AlertEventInput {
  const sourceKey = healthOnly ? "cloud-health:inbox-expired-ttl" : "inbox-expired-ttl";
  const op = count > 0 ? "open" : "resolve";
  return {
    eventId: `${sourceKey}:${op}:${nowMs}:${crypto.randomUUID()}`, sourceKey, op, kind: "health", priority: "medium",
    title: "Edge Hub inbox items expired",
    detail: count > 0
      ? `${count} plain inbox notice(s) expired after 48 hours without being acknowledged. Deliverable Paperclip and PC-mail items are not expired by this drain.`
      : "No inbox notices expired in the latest drain.",
  };
}

export function isAlertsToPaperclipEnabled(env: Env): boolean {
  return isHealthOnly(env) || (env.ALERTS_TO_PAPERCLIP || "").trim().toLowerCase() === "true";
}

export function isHealthOnly(env: Env): boolean {
  return env.ALERTS_TO_PAPERCLIP?.trim().toLowerCase() === "health-only";
}

export function cleanText(input: string, max: number): string {
  return redactSecrets(input)
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/** Stable, non-leaky error codes for anything that came from an upstream system. */
export function upstreamErrorCode(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  const http = /\bhttp_(\d{3})\b/i.exec(msg);
  if (http) return `upstream_http_${http[1]}`;
  if (/timeout|timed out|abort/i.test(msg)) return "upstream_timeout";
  return "upstream_error";
}

function ownersAllowed(env: Env | undefined): Set<string> {
  const extra = ((env as unknown as { ALERT_GITHUB_OWNERS?: string } | undefined)?.ALERT_GITHUB_OWNERS || "")
    .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  return new Set([...DEFAULT_GITHUB_OWNERS, ...extra]);
}

const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

export function validRepo(repo: unknown, env?: Env): string | null {
  if (typeof repo !== "string" || !REPO_RE.test(repo)) return null;
  if (!ownersAllowed(env).has(repo.split("/")[0].toLowerCase())) return null;
  return repo;
}

/**
 * The raw label is screened as well as the cleaned one, because cleaning can break up an identifier the filter
 * would have caught. Only the repo and the label decide, so a failure and its recovery keep the same source key.
 */
function safeLabel(raw: unknown, fallback: string, repo = ""): string {
  if (typeof raw !== "string") return fallback;
  if (noticeBlocked(`${repo}\n${raw}`)) return fallback;
  const s = redactSecrets(raw).replace(/[^A-Za-z0-9 ._()\-/:+]/g, "").replace(/\s+/g, " ").trim().slice(0, 80);
  if (!s || noticeBlocked(s)) return fallback;
  return s;
}

function posInt(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null;
}

function rec(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/** Source key shared by imported pre-structured CI notices (branch unconfirmed, display name only). */
export function legacyCiSourceKey(repo: string, workflow: string): string {
  return `ci-legacy:${repo}:${workflow}`.toLowerCase();
}

/**
 * Events for a verified delivery. A main/master CI success also resolves a matching imported legacy notice
 * (a no-op unless one is open).
 */
export function buildGithubAlertEvents(env: Env, ghEvent: string, body: Record<string, unknown>, eventId: string): AlertEventInput[] {
  const ev = buildGithubAlertEvent(env, ghEvent, body, eventId);
  if (!ev) return [];
  if (ev.kind === "ci_failure" && ev.op === "resolve") {
    const repo = validRepo(str(rec(body.repository)?.full_name), env);
    const label = /^CI recovered on \S+: \S+ \/ (.+)$/.exec(ev.title)?.[1];
    if (repo && label) return [ev, { ...ev, eventId: `${eventId}:legacy`, sourceKey: legacyCiSourceKey(repo, label) }];
  }
  return [ev];
}

/** Build a structured event from a signature-verified GitHub delivery. Returns null when it is not alert-relevant. */
export function buildGithubAlertEvent(
  env: Env,
  ghEvent: string,
  body: Record<string, unknown>,
  eventId: string,
): AlertEventInput | null {
  const event = ghEvent.toLowerCase();
  const action = str(body.action).toLowerCase();
  const repo = validRepo(str(rec(body.repository)?.full_name), env);
  if (!repo) return null;

  if (event === "workflow_run" || event === "check_run" || event === "check_suite") {
    const nested = rec(body[event]);
    if (!nested) return null;
    const suite = event === "check_run" ? rec(nested.check_suite) : nested;
    const branch = str(event === "workflow_run" ? nested.head_branch : suite?.head_branch).toLowerCase();
    if (!MAIN_BRANCHES.has(branch)) return null;
    if (str(nested.status).toLowerCase() !== "completed") return null;
    const conclusion = str(nested.conclusion).toLowerCase();
    const workflow = safeLabel(event === "workflow_run" ? nested.name : event === "check_run" ? nested.name : rec(nested.app)?.name, "workflow", repo);
    // Stable identity: workflow_id for workflow runs; app id (+ check name) otherwise. Display names alone can collide.
    const appId = posInt(rec(nested.app)?.id) ?? posInt(rec(suite?.app)?.id);
    const stableId = event === "workflow_run"
      ? (posInt(nested.workflow_id) ? `wf${posInt(nested.workflow_id)}` : null)
      : appId ? `app${appId}${event === "check_run" ? `-${workflow}` : ""}` : null;
    if (!stableId) return null;
    const runId = posInt(nested.id);
    const link = event === "workflow_run" && runId ? `https://github.com/${repo}/actions/runs/${runId}` : `https://github.com/${repo}/actions`;
    const sourceKey = `ci:${repo}:${event}:${stableId}:${branch}`.toLowerCase();
    if (FAILURE_CONCLUSIONS.has(conclusion)) {
      return {
        eventId, sourceKey, op: "open", kind: "ci_failure", priority: "high",
        title: `CI failing on ${branch}: ${repo} / ${workflow}`,
        detail: [`Repo: ${repo}`, `Workflow: ${workflow}`, `Branch: ${branch}`, `Conclusion: ${conclusion}`, `Link: ${link}`].join("\n"),
      };
    }
    if (conclusion === "success") {
      return {
        eventId, sourceKey, op: "resolve", kind: "ci_failure", priority: "high",
        title: `CI recovered on ${branch}: ${repo} / ${workflow}`,
        detail: `${workflow} on ${branch} in ${repo} now passes. ${link}`,
      };
    }
    return null;
  }

  if (SECURITY_EVENTS.has(event)) {
    const num = posInt(rec(body.alert)?.number);
    if (!num) return null;
    const sourceKey = `sec:${repo}:${event}:${num}`.toLowerCase();
    const link = `https://github.com/${repo}/security`;
    if (SECURITY_OPEN.has(action)) {
      return {
        eventId, sourceKey, op: "open", kind: "security", priority: "high",
        title: `Security alert: ${event.replace(/_/g, " ")} #${num} on ${repo}`,
        detail: [`Repo: ${repo}`, `Event: ${event}.${action}`, `Alert: #${num}`, `Link: ${link}`].join("\n"),
      };
    }
    if (SECURITY_RESOLVE.has(action)) {
      return {
        eventId, sourceKey, op: "resolve", kind: "security", priority: "high",
        title: `Security alert resolved: ${event.replace(/_/g, " ")} #${num} on ${repo}`,
        detail: `GitHub reports ${event} #${num} ${action} on ${repo}. ${link}`,
      };
    }
  }
  return null;
}

/** Monitor transition -> structured event. Same source key for down and recovered. */
export function buildMonitorAlertEvent(
  target: string,
  transition: "down_alert" | "recovered_alert",
  failures: number,
  seq: string,
): AlertEventInput | null {
  if (!/^[A-Za-z0-9_.-]{1,60}$/.test(target)) return null;
  const sourceKey = `monitor:${target}`.toLowerCase();
  if (transition === "down_alert") {
    return {
      eventId: `mon:${target}:down:${seq}`, sourceKey, op: "open", kind: "monitor_down", priority: "high",
      title: `Monitor down: ${target}`,
      detail: `Edge monitor reports ${target} unreachable from Cloudflare Edge (${Math.max(0, Math.floor(failures))} consecutive failures).`,
    };
  }
  return {
    eventId: `mon:${target}:up:${seq}`, sourceKey, op: "resolve", kind: "monitor_down", priority: "high",
    title: `Monitor recovered: ${target}`,
    detail: `Edge monitor reports ${target} reachable again.`,
  };
}

/**
 * One-time import of GitHub failures queued before structured events existed. Input is the webhook-OWNED record
 * (webhook_events.event_type/summary, written only after HMAC verification), never the inbox row's title/body, so an
 * API caller who can write inbox text cannot influence it. Branch is not recorded in those rows, so the event says
 * so and uses a legacy source key that a main/master success for the same repo+workflow resolves.
 */
export function buildLegacyGithubAlertEvent(
  env: Env,
  item: { id: string; eventType: string; summary: string },
): AlertEventInput | null {
  const m = /^(workflow_run|check_run|check_suite)\.(failure|timed_out|action_required)$/i.exec(item.eventType.trim());
  if (!m) return null;
  const repo = validRepo(/\brepo=([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/.exec(item.summary)?.[1], env);
  if (!repo) return null;
  const conclusion = m[2].toLowerCase();
  const workflow = safeLabel((item.summary.split(" | ")[0] || "").replace(/^GitHub .*$/, ""), "workflow");
  const manual = m[1].toLowerCase() === "check_suite";
  const runUrl = new RegExp(`https://github\\.com/${repo.replace(/[.]/g, "\\.")}/actions/runs/(\\d{1,15})`, "i").exec(item.summary);
  const link = runUrl ? `https://github.com/${repo}/actions/runs/${runUrl[1]}` : `https://github.com/${repo}/actions`;
  return {
    eventId: `legacy:${item.id}`.slice(0, 200),
    // A legacy check_suite row records no app or workflow identity, so no later success can be matched to it safely:
    // it gets its own key and is closed by hand rather than guessed at.
    sourceKey: manual ? `ci-legacy-manual:${repo}:check_suite`.toLowerCase() : legacyCiSourceKey(repo, workflow),
    op: "open", kind: "ci_failure", priority: "high",
    title: manual ? `CI check suite failing (branch and workflow unconfirmed): ${repo}` : `CI failing (branch unconfirmed): ${repo} / ${workflow}`,
    detail: [
      `Repo: ${repo}`, manual ? "Workflow: not recorded in the older notice" : `Workflow: ${workflow}`, "Branch: not recorded in the older notice",
      `Conclusion: ${conclusion}`, `Link: ${link}`, ...(manual ? ["This older notice cannot be matched to a later success automatically; close it by hand once confirmed."] : []),
    ].join("\n"),
    inboxItemId: item.id,
  };
}
