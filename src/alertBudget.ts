import type { Env } from "./types";
import { checkStoreSendPatientData, matchesClinicalPolicy, redactSecrets } from "./security";
import { sendTelegramMessage } from "./telegram";
import { readStopGate } from "./estop";
import {
  cleanText,
  isAlertsToPaperclipEnabled,
  isHealthOnly,
  type AlertEventInput,
} from "./alertEvents";
import { getHubState } from "./state";
import { ensureOpsSchema } from "./opsDb";
import { shouldHold } from "./quietHours";
import { quietConfig } from "./hubSettings";
import { decideHubAlert, keepHeldAlert, noteHubAlert } from "./alertSettings";

/**
 * Alert budget (B11 F22, JOSA-1070). The digest queue and the sent-date marker live in D1 OPS_DB
 * (tables alert_digest_queue / alert_digest_sent) so queueing and flushing are atomic statements.
 * If D1 is unavailable a routine alert is sent immediately (fail-safe).
 * Keeps ALL Telegram routes; changes timing only.
 *
 * - INSTANT (sent immediately, exactly as today):
 *   outage, dead_man, estop, guard_trip, phi_stop, secret_leak, failed_backup, failed_restore,
 *   plus any unclear/unrecognised type (fail-safe to INSTANT).
 * - ROUTINE (stored in D1 alert_digest_queue as short fixed text with no payloads):
 *   guideline_update, health_audit, url_research, email_notice, routine_notice.
 *   Flushed once per day at 07:30 AWST (23:30 UTC) via the existing 5-minute cron:
 *   one Telegram message + one Paperclip task through the existing alert bridge, then cleared.
 * - Under ESTOP (active or fail-closed corrupt), keeps today's behaviour (send immediately).
 */

export const AWST_OFFSET_MS = 8 * 3600 * 1000;
export const DIGEST_HOUR_AWST = 7;
export const DIGEST_MINUTE_AWST = 30;
const MAX_DIGEST_CHARS = 3500;
/** Most digest messages in one morning. Lines that don't fit stay queued for the next day. */
const MAX_DIGEST_PARTS = 4;
/** Just under one 5-minute tick, so a run that is still sending is never taken over. */
const DIGEST_CLAIM_STALE_MS = 4 * 60_000;
const MAX_ITEM_TEXT_LEN = 120;

export type AlertUrgency = "INSTANT" | "ROUTINE";

export type InstantAlertType =
  | "outage"
  | "dead_man"
  | "estop"
  | "guard_trip"
  | "phi_stop"
  | "secret_leak"
  | "failed_backup"
  | "failed_restore"
  | "unknown";

export type RoutineAlertType =
  | "guideline_update"
  | "health_audit"
  | "url_research"
  | "email_notice"
  | "routine_notice";

export type AlertCategory = InstantAlertType | RoutineAlertType;

const INSTANT_CATEGORIES = new Set<string>([
  "outage",
  "dead_man",
  "estop",
  "guard_trip",
  "phi_stop",
  "secret_leak",
  "failed_backup",
  "failed_restore",
  "unknown",
]);

const ROUTINE_CATEGORIES = new Set<string>([
  "guideline_update",
  "health_audit",
  "url_research",
  "email_notice",
  "routine_notice",
]);

export interface AlertBudgetOptions {
  /** Alert classification. Unset or unrecognised values default to INSTANT. */
  category?: AlertCategory | string;
  /** Short fixed text (no payloads) stored for ROUTINE alerts in the daily digest. */
  digestText?: string;
  /** Optional clock override for deterministic tests. */
  nowMs?: number;
  /** The untruncated source when `text` was shortened. Only checked for protected wording; never sent or stored. */
  fullText?: string;
}

export interface AlertDispatchResult {
  urgency: AlertUrgency;
  category: AlertCategory;
  action: "sent_instant" | "sent_estop" | "queued_digest" | "silenced" | "page_only" | "failed";
  sent: boolean;
  queued: boolean;
  /** Josh's own settings kept this off his phone. It is recorded, and must not be retried as a failed send. */
  heldBySettings?: boolean;
  error?: string;
}

export interface DigestItem {
  category: RoutineAlertType;
  text: string;
  at: number;
  count: number;
}

export interface AlertDigestState {
  last_sent_date: string | null;
  items: DigestItem[];
}

export interface DigestFlushResult {
  awstDate: string;
  due: boolean;
  sent: boolean;
  itemCount: number;
  telegramSent: boolean;
  paperclipRecorded: boolean;
  error?: string;
}

function normalizeCategory(category?: string | null): AlertCategory {
  const raw = typeof category === "string" ? category.trim().toLowerCase() : "";
  if (ROUTINE_CATEGORIES.has(raw)) return raw as RoutineAlertType;
  if (INSTANT_CATEGORIES.has(raw)) return raw as InstantAlertType;
  return "unknown";
}

/** Classify an alert category. Any unclear, empty, or unknown type defaults to INSTANT. */
export function classifyAlert(category?: string | null): AlertUrgency {
  const norm = normalizeCategory(category);
  return ROUTINE_CATEGORIES.has(norm) ? "ROUTINE" : "INSTANT";
}

/** Cloudflare's own alert_type for Universal SSL and certificate packs. Certificate transparency and expiry alerts have others. */
const CERTIFICATE_EVENTS = new Set(["universal_ssl_event_type", "dedicated_ssl_certificate_event_type"]);
const CERTIFICATE_DONE = /\b(re-?issued|issued|renewed|updated)\b/;
const CERTIFICATE_NEEDS_LOOK =
  /fail|error|expir|invalid|unable|cannot|n['\u2019]t\b|\bnot\b|validate\b|validation|verif|pending|await|waiting|requir|action|must|revok|delet|remov|problem|warning|manual|tim(ed?|ing)[ _-]?out|disabl|unknown|\boff\b|client|mtls/;

/** On one of those events, a certificate that was issued, renewed or updated needs nothing. Any hint of trouble keeps the notice instant. */
function isRoutineCertificateNotice(alertType: string, text: string): boolean {
  return CERTIFICATE_EVENTS.has(alertType) && /certificate/.test(text) && CERTIFICATE_DONE.test(text) && !CERTIFICATE_NEEDS_LOOK.test(text);
}

/** Classify webhook alert types into alert budget categories; unclear defaults to unknown (INSTANT). */
export function classifyWebhookAlertCategory(
  source: string,
  eventType: string,
  summaryText = "",
): AlertCategory {
  const ev = eventType.trim().toLowerCase();
  const src = source.trim().toLowerCase();
  const combined = `${ev} ${summaryText}`.toLowerCase();

  if (ev.startsWith("secret_scanning_alert") || /\b(secret[\s_-]*leak|key[\s_-]*leak|leaked[\s_-]*(key|token|secret|credentials?)|breach(es|ed)?|credentials?)\b/.test(combined)) {
    return "secret_leak";
  }
  if (
    ev.startsWith("code_scanning_alert") ||
    ev.startsWith("dependabot_alert") ||
    /\b(guard[\s_-]*(trip|tripped|block|blocked|fail)|policy[\s_-]*guard)\b/.test(combined)
  ) {
    return "guard_trip";
  }
  if (/\b(phi|patient[\s_-]*detail|clinical[\s_-]*policy|redacted_clinical_policy)\b/.test(combined)) {
    return "phi_stop";
  }
  if (/\bestop\b/.test(combined)) {
    return "estop";
  }
  if (/\brestore\b/.test(combined) && /\b(fail|failed|failure|error|corrupt)\b/.test(combined)) {
    return "failed_restore";
  }
  if (/\b(backup|snapshot)\b/.test(combined) && /\b(fail|failed|failure|missed|stale|error|too[\s_-]*small)\b/.test(combined)) {
    return "failed_backup";
  }
  if (/\b(tunnel|outage|down|unhealthy|offline|crash|fatal|502|503|504)\b/.test(combined)) {
    return "outage";
  }
  if (src === "github" && (ev.startsWith("pull_request.") || ev.startsWith("issues."))) {
    return "routine_notice";
  }
  if (src === "cloudflare" && isRoutineCertificateNotice(ev, combined)) return "routine_notice";
  return "unknown";
}

/**
 * Only `high` priority may be ROUTINE. A `critical` item (or anything unrecognised) is never deferred.
 */
export function applyPriorityFloor(category: AlertCategory, priority?: string | null): AlertCategory {
  if (classifyAlert(category) === "INSTANT") return category;
  return priority === "high" || priority === "medium" || priority === "low" ? category : "unknown";
}

const FALLBACK_ROUTINE_TEXT: Record<RoutineAlertType, string> = {
  guideline_update: "Guideline update detected",
  health_audit: "Health audit completed",
  url_research: "URL research completed",
  email_notice: "Inbound email queued in inbox",
  routine_notice: "Routine hub notice",
};

/** Build a short, single-line fixed text safe for D1 digest storage with zero secrets, PHI, or raw payloads. */
export function formatRoutineDigestText(category: RoutineAlertType, text: string): string {
  const singleLine = text.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  if (!singleLine) return FALLBACK_ROUTINE_TEXT[category];
  if (checkStoreSendPatientData(singleLine).blocked || matchesClinicalPolicy(singleLine)) {
    return `${FALLBACK_ROUTINE_TEXT[category]} (details withheld)`;
  }
  const redacted = redactSecrets(singleLine)
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!redacted) return FALLBACK_ROUTINE_TEXT[category];
  return redacted.slice(0, MAX_ITEM_TEXT_LEN);
}

/** Compute Perth AWST calendar date (YYYY-MM-DD) and the UTC epoch ms for that day's 07:30 AWST cutoff. */
export function awstDigestWindow(nowMs: number): { awstDate: string; cutoffMs: number } {
  const awst = new Date(nowMs + AWST_OFFSET_MS);
  const y = awst.getUTCFullYear();
  const m = awst.getUTCMonth();
  const d = awst.getUTCDate();
  const awstDate = `${y}-${String(m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  const cutoffMs = Date.UTC(y, m, d, DIGEST_HOUR_AWST, DIGEST_MINUTE_AWST, 0, 0) - AWST_OFFSET_MS;
  return { awstDate, cutoffMs };
}

function isRoutineCategory(v: unknown): v is RoutineAlertType {
  return typeof v === "string" && ROUTINE_CATEGORIES.has(v);
}

/** Reads the queued items (one row per queued alert, identical lines collapsed with a count). */
export async function readAlertDigestState(env: Env): Promise<AlertDigestState | null> {
  let db: D1Database | null;
  try {
    db = await ensureOpsSchema(env);
  } catch {
    return null;
  }
  if (!db) return null;
  try {
    const rows = await db
      .prepare(
        `SELECT category, text, MIN(at) AS at, COUNT(*) AS count FROM alert_digest_queue
         GROUP BY category, text ORDER BY MIN(id) LIMIT 500`,
      )
      .all<{ category: string; text: string; at: number; count: number }>();
    const items = (rows.results ?? [])
      .filter((r) => isRoutineCategory(r.category))
      .map((r) => ({ category: r.category as RoutineAlertType, text: r.text, at: Number(r.at), count: Number(r.count) }));
    const last = await db
      .prepare("SELECT awst_date FROM alert_digest_sent ORDER BY awst_date DESC LIMIT 1")
      .first<{ awst_date: string }>();
    return { last_sent_date: last?.awst_date ?? null, items };
  } catch {
    return null;
  }
}

async function queueRoutineDigestItem(
  env: Env,
  category: RoutineAlertType,
  text: string,
  nowMs: number,
): Promise<boolean> {
  try {
    const db = await ensureOpsSchema(env);
    if (!db) return false;
    const safeText = formatRoutineDigestText(category, text);
    await db
      .prepare("INSERT INTO alert_digest_queue (category, text, at) VALUES (?, ?, ?)")
      .bind(category, safeText, nowMs)
      .run();
    return true;
  } catch {
    return false;
  }
}

/**
 * Route a Telegram alert through the alert budget:
 * - INSTANT (or unclear) sends immediately as today.
 * - ROUTINE under active/corrupt ESTOP sends immediately as today.
 * - ROUTINE otherwise inserts short fixed text into D1 for the 07:30 AWST daily digest.
 * - ROUTINE with D1 unavailable sends immediately (fail-safe).
 * - Josh's own settings (alertSettings.ts) come first, except while the emergency stop is on. They can never hold a
 *   safety, emergency stop or security alert.
 */
export async function dispatchTelegramAlert(
  env: Env,
  text: string,
  options: AlertBudgetOptions = {},
): Promise<AlertDispatchResult> {
  const nowMs = options.nowMs ?? Date.now();
  const category = normalizeCategory(options.category);
  const res = (await applyAlertSettings(env, text, category, options.digestText, nowMs, options.fullText)) ?? (await dispatchByBudget(env, text, options));
  await noteHubAlert(env, category, res.action, nowMs);
  return res;
}

/** Returns null when the settings leave this alert as it was. */
async function applyAlertSettings(
  env: Env,
  text: string,
  category: AlertCategory,
  digestText: string | undefined,
  nowMs: number,
  fullText?: string,
): Promise<AlertDispatchResult | null> {
  if (!env.OPS_DB) return null;
  const { decision, name } = await decideHubAlert(env, category, text, nowMs, async () => {
    const stop = await readStopGate(env, nowMs).catch(() => null);
    return !stop || stop.stopped || Boolean(stop.corrupt);
  }, fullText);
  if (decision === "default") return null;
  const urgency = classifyAlert(category);
  // Same patient and secret filter as the brief. What it withholds stays withheld; the alert's name still shows.
  const kept = decision !== "send" && (await keepHeldAlert(env, category, formatRoutineDigestText("routine_notice", text), nowMs));
  if (decision === "page" && !kept) return null; // nowhere to show it, so it goes out as it did before
  if (decision === "silenced" || decision === "page") {
    return { urgency, category, action: decision === "page" ? "page_only" : "silenced", sent: false, queued: false, heldBySettings: true };
  }
  if (decision === "brief") {
    // Urgent text can quote an upstream system, so the brief gives the alert's fixed name unless the caller gave fixed text. The page has the detail.
    const queued = await queueRoutineDigestItem(env, urgency === "ROUTINE" ? (category as RoutineAlertType) : "routine_notice", digestText ?? name, nowMs);
    if (queued) return { urgency, category, action: "queued_digest", sent: false, queued: true, heldBySettings: true };
  }
  const res = await sendTelegramMessage(env, text);
  return { urgency, category, action: res.ok ? "sent_instant" : "failed", sent: res.ok, queued: false, ...(res.error ? { error: res.error } : {}) };
}

async function dispatchByBudget(env: Env, text: string, options: AlertBudgetOptions): Promise<AlertDispatchResult> {
  const category = normalizeCategory(options.category);
  const urgency = classifyAlert(category);
  const nowMs = options.nowMs ?? Date.now();

  if (urgency === "INSTANT") {
    const res = await sendTelegramMessage(env, text);
    return {
      urgency,
      category,
      action: res.ok ? "sent_instant" : "failed",
      sent: res.ok,
      queued: false,
      ...(res.error ? { error: res.error } : {}),
    };
  }

  const estop = await readStopGate(env, nowMs).catch(() => ({
    stopped: true,
    corrupt: true,
  }));
  if (estop.stopped || estop.corrupt) {
    const res = await sendTelegramMessage(env, text);
    return {
      urgency,
      category,
      action: res.ok ? "sent_estop" : "failed",
      sent: res.ok,
      queued: false,
      ...(res.error ? { error: res.error } : {}),
    };
  }

  const digestSource = options.digestText ?? FALLBACK_ROUTINE_TEXT[category as RoutineAlertType];
  const queued = await queueRoutineDigestItem(env, category as RoutineAlertType, digestSource, nowMs);
  if (queued) {
    return { urgency, category, action: "queued_digest", sent: false, queued: true };
  }

  // D1 unavailable or write failed: fail safe by sending immediately rather than dropping an alert.
  const fallback = await sendTelegramMessage(env, text);
  return {
    urgency,
    category,
    action: fallback.ok ? "sent_instant" : "failed",
    sent: fallback.ok,
    queued: false,
    ...(fallback.error ? { error: fallback.error } : {}),
  };
}

/**
 * Daily 07:30 AWST (23:30 UTC) digest flush, called from the existing 5-minute cron.
 * 1. Atomically claims the date in alert_digest_sent BEFORE sending. A claim left unfinished by a crash is taken over
 *    by the next tick.
 * 2. Reads items with id <= max id, sends one Telegram message (more when it is too long) + ONE Paperclip alert event.
 * 3. Deletes only the ids in messages Telegram confirmed. If one fails, deletes the date marker so the next tick sends
 *    the rest.
 * Empty days send nothing and perform zero writes.
 */
export async function flushAlertDigest(
  env: Env,
  nowMs = Date.now(),
  dispatchNowMs = nowMs,
): Promise<DigestFlushResult> {
  const { awstDate, cutoffMs: morningMs } = awstDigestWindow(nowMs);
  const none = (due: boolean, error?: string): DigestFlushResult => ({
    awstDate, due, sent: false, itemCount: 0, telegramSent: false, paperclipRecorded: false,
    ...(error ? { error } : {}),
  });
  if (nowMs < morningMs) return none(false);
  const quiet = await quietConfig(env);
  if (shouldHold("digest", nowMs, quiet) || shouldHold("digest", dispatchNowMs, quiet)) return none(false);
  // Later quiet hours hold alerts past 07:30, so the list takes everything up to when they end, not a day later.
  const cutoffMs = Math.max(morningMs, Date.parse(`${awstDate}T${quiet.end}:00+08:00`));

  let db: D1Database | null;
  try {
    db = await ensureOpsSchema(env);
  } catch {
    return none(true, "digest_store_unavailable");
  }
  if (!db) return none(true);

  let claimed = false;
  let anySent = false;
  const wallStart = Date.now();
  // claimed_at 0 = finished. Anything else is a run still going, or one that crashed part-way.
  const finishClaim = () =>
    db!.prepare("UPDATE alert_digest_sent SET claimed_at = 0 WHERE awst_date = ?").bind(awstDate).run().catch(() => undefined);
  const releaseClaim = async () => {
    try {
      await db!.prepare("DELETE FROM alert_digest_sent WHERE awst_date = ?").bind(awstDate).run();
    } catch {
      // best effort; the marker is pruned after 14 days at worst
    }
  };
  try {
    const pending = await db
      .prepare("SELECT COUNT(*) AS n FROM alert_digest_queue WHERE at <= ?")
      .bind(cutoffMs)
      .first<{ n: number }>();
    if (!pending || Number(pending.n) === 0) return none(true);

    const claim = await db
      .prepare(
        `INSERT INTO alert_digest_sent (awst_date, claimed_at) VALUES (?, ?)
         ON CONFLICT(awst_date) DO UPDATE SET claimed_at = excluded.claimed_at
         WHERE alert_digest_sent.claimed_at > 0 AND alert_digest_sent.claimed_at <= ?`,
      )
      .bind(awstDate, dispatchNowMs, dispatchNowMs - DIGEST_CLAIM_STALE_MS)
      .run();
    if (Number(claim.meta?.changes ?? 0) !== 1) return none(true); // already claimed/sent today
    claimed = true;

    const maxRow = await db
      .prepare("SELECT MAX(id) AS m FROM alert_digest_queue WHERE at <= ?")
      .bind(cutoffMs)
      .first<{ m: number | null }>();
    const maxId = maxRow?.m ?? null;
    const rowsRes = maxId === null ? null : await db
      .prepare("SELECT id, category, text, at FROM alert_digest_queue WHERE id <= ? AND at <= ? ORDER BY id")
      .bind(maxId, cutoffMs)
      .all<{ id: number; category: string; text: string; at: number }>();
    const rows = rowsRes?.results ?? [];
    if (rows.length === 0) {
      await releaseClaim();
      return none(true);
    }

    // Collapse identical lines, keep first-seen order.
    const grouped = new Map<string, { text: string; ids: number[] }>();
    for (const r of rows) {
      const key = `${r.category}\u0000${r.text}`;
      const g = grouped.get(key);
      if (g) g.ids.push(r.id);
      else grouped.set(key, { text: r.text, ids: [r.id] });
    }
    const totalCount = rows.length;
    const header = `Daily Edge Hub digest (${awstDate} 07:30 AWST, ${totalCount} ${totalCount === 1 ? "item" : "items"})`;
    const all: Array<{ lines: string[]; size: number; ids: number[] }> = [];
    for (const g of grouped.values()) {
      const line = g.ids.length > 1 ? `- ${g.text} (x${g.ids.length})` : `- ${g.text}`;
      let part = all[all.length - 1];
      if (!part || part.size + line.length + 1 > MAX_DIGEST_CHARS) {
        part = { lines: [], size: header.length + 60, ids: [] }; // room for the part number and the "tomorrow" line
        all.push(part);
      }
      part.lines.push(line);
      part.size += line.length + 1;
      part.ids.push(...g.ids);
    }
    const parts = all.slice(0, MAX_DIGEST_PARTS);
    const later = all.slice(MAX_DIGEST_PARTS).reduce((n, p) => n + p.ids.length, 0);
    if (later > 0) parts[parts.length - 1].lines.push(`- +${later} more in tomorrow's digest`);
    const texts = parts.map((p, i) => [`${header}${parts.length > 1 ? `, part ${i + 1} of ${parts.length}` : ""}:`, ...p.lines].join("\n"));

    let paperclipRecorded = false;
    try {
      const estop = await readStopGate(env, nowMs).catch(() => ({ stopped: true, corrupt: true }));
      const viaPaperclip = isAlertsToPaperclipEnabled(env) && !isHealthOnly(env);
      if (viaPaperclip && !estop.stopped && !estop.corrupt && env.HUB_STATE) {
        const hubState = getHubState(env);
        if (typeof hubState?.recordAlertEvent === "function") {
          const ev: AlertEventInput = {
            eventId: `alert-digest:${awstDate}`,
            sourceKey: `alert-digest:${awstDate}`,
            op: "open",
            kind: "digest",
            priority: "medium",
            title: cleanText(`Daily Edge Hub alert digest (${awstDate})`, 140),
            detail: cleanText(texts[0], 3500),
          };
          await hubState.recordAlertEvent(ev, { suppressRepeatOpen: true });
          paperclipRecorded = true;
        }
      }
    } catch {
      // A Paperclip failure must not block the Telegram digest.
    }

    for (const [i, { ids }] of parts.entries()) {
      if (i > 0) {
        await db
          .prepare("UPDATE alert_digest_sent SET claimed_at = ? WHERE awst_date = ? AND claimed_at > 0")
          .bind(dispatchNowMs + Math.max(0, Date.now() - wallStart), awstDate)
          .run()
          .catch(() => undefined);
      }
      let tgRes: { ok: boolean; error?: string };
      try {
        tgRes = await sendTelegramMessage(env, texts[i]);
      } catch (err) {
        tgRes = { ok: false, error: err instanceof Error ? err.message : "telegram_error" };
      }
      if (!tgRes.ok) {
        await releaseClaim(); // unsent items stay queued; next tick retries them
        claimed = false;
        return { awstDate, due: true, sent: false, itemCount: rows.length, telegramSent: anySent, paperclipRecorded, error: tgRes.error || "telegram_error" };
      }
      claimed = false; // sent: the marker must stay even if cleanup below fails
      anySent = true;
      // Delete only the ids that were sent; anything queued meanwhile has a higher id and stays.
      for (let j = 0; j < ids.length; j += 50) {
        const chunk = ids.slice(j, j + 50);
        await db
          .prepare(`DELETE FROM alert_digest_queue WHERE id IN (${chunk.map(() => "?").join(",")})`)
          .bind(...chunk)
          .run();
      }
    }
    await finishClaim();
    try {
      await db
        .prepare("DELETE FROM alert_digest_sent WHERE awst_date < ?")
        .bind(new Date(nowMs + AWST_OFFSET_MS - 14 * 86400_000).toISOString().slice(0, 10))
        .run();
    } catch {
      // pruning is best effort
    }
    return { awstDate, due: true, sent: true, itemCount: rows.length, telegramSent: true, paperclipRecorded };
  } catch (err) {
    if (claimed) await releaseClaim();
    else if (anySent) await finishClaim(); // sent but not tidied up: don't send the same lines every tick
    return none(true, err instanceof Error ? err.message : "digest_error");
  }
}
