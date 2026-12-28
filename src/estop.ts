import type { Env, EstopEvaluation, EstopRecordV2 } from "./types";
import { jsonResponse, redactSecrets, timingSafeEqualStr } from "./security";
import { sendApprovalTelegramMessage } from "./monitor";
import { getHubState } from "./state";

export const ESTOP_KV_KEY = "estop:global";
export const ESTOP_CORRUPT_ALERT_KEY = "estop:corrupt_alert_last";
export const KILL_SWITCH_KEY = "config:remote_pc_bridge_enabled";
export const ESTOP_MAX_HOLD_MS = 7 * 24 * 3600 * 1000;
/** Remembers the last 12-hour reminder: `{tag, at}`. */
const ESTOP_REMINDED_KEY = "estop:last-reminder";
export const ESTOP_REMINDER_INTERVAL_HOURS = 12;
export const ESTOP_REMINDER_MS = ESTOP_REMINDER_INTERVAL_HOURS * 3600 * 1000;
const CORRUPT_ALERT_COOLDOWN_MS = 3600 * 1000;
/** KV refuses a second write to the same key within a second. */
export const KV_SAME_KEY_WAIT_MS = 1100;
const AUDIT_TTL_SECONDS = 30 * 24 * 3600;

export async function computeEstopDigest(
  rec: Pick<
    EstopRecordV2,
    | "schema_version"
    | "active"
    | "mode"
    | "stop_id"
    | "reason"
    | "source"
    | "set_by"
    | "created_at"
    | "expires_at"
    | "hard_max_at"
    | "reminder_interval_hours"
  >,
): Promise<string> {
  const tuple = [
    rec.schema_version,
    rec.active,
    rec.mode,
    rec.stop_id,
    rec.reason,
    rec.source,
    rec.set_by,
    rec.created_at,
    rec.expires_at,
    rec.hard_max_at,
    rec.reminder_interval_hours,
  ];
  const encoded = new TextEncoder().encode(JSON.stringify(tuple));
  const hashBuf = await crypto.subtle.digest("SHA-256", encoded);
  return Array.from(new Uint8Array(hashBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

const ISO_TIMESTAMP_RE = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.(\d{1,9}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

function isValidIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  const m = ISO_TIMESTAMP_RE.exec(trimmed);
  if (!m) return false;
  const [, year, month, day, hour, minute, second] = m;
  const wallIso = `${year}-${month}-${day}T${hour}:${minute}:${second}`;
  const wall = Date.parse(`${wallIso}Z`);
  if (!Number.isFinite(wall) || new Date(wall).toISOString().slice(0, 19) !== wallIso) return false;
  return Number.isFinite(Date.parse(trimmed));
}

function validateEstopSchema(raw: unknown): EstopRecordV2 | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.schema_version !== 2) return null;
  if (typeof obj.active !== "boolean") return null;
  if (obj.mode !== "until_cleared" && obj.mode !== "timed") return null;
  if (typeof obj.stop_id !== "string" || !obj.stop_id.trim()) return null;
  if (typeof obj.reason !== "string") return null;
  if (
    obj.source !== "telegram" &&
    obj.source !== "cli" &&
    obj.source !== "powershell" &&
    obj.source !== "edge-api"
  ) {
    return null;
  }
  if (typeof obj.set_by !== "string" || !obj.set_by.trim()) return null;
  if (!isValidIsoTimestamp(obj.created_at)) return null;
  if (!isValidIsoTimestamp(obj.hard_max_at)) return null;
  if (obj.expires_at !== null && !isValidIsoTimestamp(obj.expires_at)) return null;
  if (
    typeof obj.reminder_interval_hours !== "number" ||
    !Number.isFinite(obj.reminder_interval_hours) ||
    obj.reminder_interval_hours <= 0
  ) {
    return null;
  }
  if (obj.last_reminded_at !== null && !isValidIsoTimestamp(obj.last_reminded_at)) return null;
  if (obj.released_at !== null && !isValidIsoTimestamp(obj.released_at)) return null;
  if (obj.released_by !== null && typeof obj.released_by !== "string") return null;

  const integrity = obj.integrity;
  if (!integrity || typeof integrity !== "object" || Array.isArray(integrity)) return null;
  const intObj = integrity as Record<string, unknown>;
  if (intObj.alg !== "sha256" || typeof intObj.value !== "string" || !/^[0-9a-f]{64}$/.test(intObj.value)) {
    return null;
  }

  return obj as unknown as EstopRecordV2;
}

/**
 * "The emergency stop holds until josh lifts it." A stop with no explicit timer (`until_cleared`) NEVER expires:
 * it returns null and only the owner's /go releases it. Only a timed stop the owner explicitly asked for may expire,
 * and never later than the (<= 7 day) cap that was validated when it was set.
 */
export function computeEffectiveExpiryMs(rec: EstopRecordV2): number | null {
  if (rec.mode !== "timed" || rec.expires_at === null) return null;
  const createdMs = Date.parse(rec.created_at);
  const hardMaxCapMs = Math.min(Date.parse(rec.hard_max_at), createdMs + ESTOP_MAX_HOLD_MS);
  return Math.min(Date.parse(rec.expires_at), hardMaxCapMs);
}

/**
 * Reads and verifies `estop:global` from `OAUTH_KV`.
 * Fail-closed: unavailable KV, malformed JSON, invalid schema, or tampered SHA-256 digest all return stopped=true, corrupt=true.
 */
export async function readEstopState(env: Env, nowMs = Date.now()): Promise<EstopEvaluation> {
  if (!env.OAUTH_KV) {
    return {
      ok: false,
      stopped: true,
      corrupt: true,
      expired: false,
      reason: "OAUTH_KV_UNAVAILABLE",
      effective_expiry: null,
      state: null,
    };
  }

  let raw: string | null;
  try {
    raw = await env.OAUTH_KV.get(ESTOP_KV_KEY);
  } catch {
    return {
      ok: false,
      stopped: true,
      corrupt: true,
      expired: false,
      reason: "OAUTH_KV_READ_ERROR",
      effective_expiry: null,
      state: null,
    };
  }

  if (raw === null) {
    return {
      ok: true,
      stopped: false,
      corrupt: false,
      expired: false,
      reason: null,
      effective_expiry: null,
      state: null,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      ok: false,
      stopped: true,
      corrupt: true,
      expired: false,
      reason: "corrupt_or_tampered_estop",
      effective_expiry: null,
      state: null,
      corrupt_raw: raw,
    };
  }

  const rec = validateEstopSchema(parsed);
  if (!rec) {
    return {
      ok: false,
      stopped: true,
      corrupt: true,
      expired: false,
      reason: "corrupt_or_tampered_estop",
      effective_expiry: null,
      state: null,
      corrupt_raw: raw,
    };
  }

  const expectedDigest = await computeEstopDigest(rec);
  if (!timingSafeEqualStr(rec.integrity.value, expectedDigest)) {
    return {
      ok: false,
      stopped: true,
      corrupt: true,
      expired: false,
      reason: "corrupt_or_tampered_estop",
      effective_expiry: null,
      state: null,
      corrupt_raw: raw,
    };
  }

  const effectiveExpiryMs = computeEffectiveExpiryMs(rec);
  const effectiveExpiryIso = effectiveExpiryMs === null ? null : new Date(effectiveExpiryMs).toISOString();

  if (!rec.active) {
    return {
      ok: true,
      stopped: false,
      corrupt: false,
      expired: false,
      reason: null,
      effective_expiry: effectiveExpiryIso,
      state: rec,
    };
  }

  if (effectiveExpiryMs !== null && nowMs >= effectiveExpiryMs) {
    return {
      ok: true,
      stopped: false,
      corrupt: false,
      expired: true,
      reason: "timed_expiry_reached",
      effective_expiry: effectiveExpiryIso,
      state: rec,
    };
  }

  return {
    ok: true,
    stopped: true,
    corrupt: false,
    expired: false,
    reason: rec.reason || "Manual emergency stop",
    effective_expiry: effectiveExpiryIso,
    state: rec,
  };
}

/** Shown when a Resume button belongs to an earlier stop. Nothing is changed. */
export const STOP_CHANGED = "stop_changed";
/** The stop state could not be read, so nobody can tell which stop would be lifted. Nothing is changed. */
export const STOP_UNREADABLE = "stop_unreadable";
/** There is no stop to lift. Nothing is changed, so a PC link paused with /kill stays paused. */
export const STOP_NOT_SET = "stop_not_set";

/**
 * Short fingerprint of the exact global stop state, carried by every Resume button so an old button can never lift a
 * newer stop. A reminder does not change it; a new stop, a release or a different corrupt value does.
 */
export async function estopResumeTag(ev: EstopEvaluation): Promise<string> {
  if (ev.state) return ev.state.integrity.value.slice(0, 16);
  if (ev.ok) return "clear";
  if (ev.corrupt_raw === undefined) return "unreadable";
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ev.corrupt_raw));
  return `c${Array.from(new Uint8Array(hash)).map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16)}`;
}

/**
 * The stop state for anything that starts work: also stopped when a stop was pressed in the last few minutes and KV
 * hasn't caught up, or when that can't be checked. Use readEstopState to show the state or to lift a stop.
 */
export async function readStopGate(env: Env, nowMs = Date.now()): Promise<EstopEvaluation> {
  const ev = await readEstopState(env, nowMs);
  if (ev.stopped || ev.corrupt || !(await newerStopThan(env, await estopResumeTag(ev)))) return ev;
  return { ...ev, stopped: true, reason: "A stop was just pressed, or the newest stop could not be checked" };
}

/** True while no work may start. Check it right before acting. */
export async function heldByStop(env: Env): Promise<boolean> {
  const gate = await readStopGate(env);
  return gate.stopped || gate.corrupt;
}

/** Delivery error for an item held back by the stop. It stays queued and is sent after the stop is lifted. */
export const HELD_BY_STOP_ERROR = "held_by_stop";

/** Noting a stop must never hold the stop itself up for long. */
const NOTE_STOP_TIMEOUT_MS = 1500;

/** Returns when the longest of the stops pressed in the last few minutes ends. Null = no end, or that couldn't be checked. */
async function noteStop(env: Env, tag: string, until: number | null): Promise<number | null> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const longest = await Promise.race([
      getHubState(env).noteStop(tag, until),
      new Promise<null>((done) => { timer = setTimeout(() => done(null), NOTE_STOP_TIMEOUT_MS); }),
    ]);
    return typeof longest === "number" ? longest : null; // the state object can still be on the version that answers nothing
  } catch {
    // The stop goes ahead without it.
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * True when a stop newer than `tag` was pressed in the last few minutes, even if KV still serves the older state here.
 * Also true when that can't be checked, so callers leave everything as it is.
 */
export async function newerStopThan(env: Env, tag: string): Promise<boolean> {
  try {
    const recent = await getHubState(env).recentStop();
    return recent !== null && recent !== tag;
  } catch {
    return true;
  }
}

/** Callback data for a Resume button tied to the stop it was sent for. */
export async function resumeButtonData(ev: EstopEvaluation): Promise<string> {
  return `bot:estop:go:confirm:${await estopResumeTag(ev)}`;
}

async function writeAdminAudit(
  kv: KVNamespace,
  toolName: string,
  target: string,
  startedAtMs: number,
  nowIso: string,
): Promise<void> {
  const auditEntry = {
    timestamp: nowIso,
    scope: "admin",
    tool_name: toolName,
    target,
    status: "ok",
    latency_ms: Math.max(0, Date.now() - startedAtMs),
  };
  const auditKey = `audit:${Date.now().toString().padStart(15, "0")}:${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  await kv.put(auditKey, JSON.stringify(auditEntry), {
    expirationTtl: AUDIT_TTL_SECONDS,
  });
}

function makeStopId(nowMs: number): string {
  const d = new Date(nowMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  const rand = crypto.randomUUID().replace(/-/g, "").slice(0, 6);
  return `estop-${stamp}-${rand}`;
}

export async function setGlobalEstop(
  env: Env,
  opts: {
    reason?: string;
    setBy: string;
    source: EstopRecordV2["source"];
    durationMs?: number;
    nowMs?: number;
  },
): Promise<{ ok: true; state: EstopRecordV2 } | { ok: false; error: string }> {
  if (!env.OAUTH_KV) {
    return { ok: false, error: "OAUTH_KV binding is not configured" };
  }
  const t0 = Date.now();
  const nowMs = opts.nowMs ?? t0;
  if (opts.durationMs !== undefined) {
    if (!Number.isFinite(opts.durationMs) || opts.durationMs <= 0 || opts.durationMs > ESTOP_MAX_HOLD_MS) {
      return { ok: false, error: "durationMs must be > 0 and <= 7 days (604800000 ms)" };
    }
  }

  const createdAt = new Date(nowMs).toISOString();
  const cleanReason = redactSecrets((opts.reason || "").trim() || "Manual emergency stop").slice(0, 300);
  const stopId = makeStopId(nowMs);
  const build = async (until: number | null): Promise<EstopRecordV2> => {
    const unsigned: Omit<EstopRecordV2, "integrity"> = {
      schema_version: 2,
      active: true,
      mode: until === null ? "until_cleared" : "timed",
      stop_id: stopId,
      reason: cleanReason,
      source: opts.source,
      set_by: opts.setBy,
      created_at: createdAt,
      expires_at: until === null ? null : new Date(until).toISOString(),
      hard_max_at: new Date(nowMs + ESTOP_MAX_HOLD_MS).toISOString(),
      reminder_interval_hours: ESTOP_REMINDER_INTERVAL_HOURS,
      last_reminded_at: null,
      released_at: null,
      released_by: null,
    };
    return { ...unsigned, integrity: { alg: "sha256", value: await computeEstopDigest(unsigned) } };
  };

  // A new stop can only make the standing one longer. With no end on it, or no way to tell, the new one gets no end either.
  let until = opts.durationMs === undefined ? null : nowMs + opts.durationMs;
  if (until !== null) {
    const standing = await readEstopState(env, nowMs);
    if (standing.stopped) {
      const ends = standing.effective_expiry === null ? null : Date.parse(standing.effective_expiry);
      until = ends === null ? null : Math.max(until, ends);
    }
  }
  let record = await build(until);
  const longest = await noteStop(env, record.integrity.value.slice(0, 16), until);
  if (until !== null && longest !== until) {
    until = longest;
    record = await build(until);
    await noteStop(env, record.integrity.value.slice(0, 16), until);
  }

  await env.OAUTH_KV.put(ESTOP_KV_KEY, JSON.stringify(record));
  await env.OAUTH_KV.put(
    KILL_SWITCH_KEY,
    JSON.stringify({
      remote_pc_bridge_enabled: false,
      updated_at: createdAt,
      updated_by: opts.setBy,
    }),
  );
  await writeAdminAudit(env.OAUTH_KV, "estop_activate", opts.source, t0, createdAt);
  if (until !== null && (await newerStopThan(env, record.integrity.value.slice(0, 16)))) {
    // Another stop was pressed meanwhile, and this one may have overwritten it: put one with no end in place.
    return restoreStop(env, { reason: cleanReason, setBy: opts.setBy, source: opts.source });
  }

  return { ok: true, state: record };
}

/** Sets a stop again after a write that may have replaced a newer one. KV takes one write a second for each key. */
async function restoreStop(env: Env, opts: { reason: string; setBy: string; source: EstopRecordV2["source"] }): ReturnType<typeof setGlobalEstop> {
  for (let attempt = 1; ; attempt++) {
    await new Promise((done) => setTimeout(done, KV_SAME_KEY_WAIT_MS));
    try {
      return await setGlobalEstop(env, opts);
    } catch (err) {
      if (attempt >= 3) throw err;
    }
  }
}

/**
 * Releases `estop:global`.
 * Human-only gate: must ONLY be invoked from Josh's DM-locked Telegram `/go` handler or the expiry cron for an explicitly timed stop — never from `EDGE_HUB_TOKEN` APIs, and never for an `until_cleared` stop.
 */
export async function releaseGlobalEstop(
  env: Env,
  opts: {
    releasedBy: string;
    source: EstopRecordV2["source"];
    /** From estopResumeTag: the stop this release is for. Any other current state is left alone. */
    expectTag: string;
    nowMs?: number;
  },
): Promise<{ ok: true; state: EstopRecordV2 } | { ok: false; error: string }> {
  if (!env.OAUTH_KV) {
    return { ok: false, error: "OAUTH_KV binding is not configured" };
  }
  const t0 = Date.now();
  const nowMs = opts.nowMs ?? t0;
  const nowIso = new Date(nowMs).toISOString();

  const existing = await readEstopState(env, nowMs);
  const tag = await estopResumeTag(existing);
  if (tag === "unreadable") return { ok: false, error: STOP_UNREADABLE };
  if (opts.expectTag !== tag || (await newerStopThan(env, tag))) return { ok: false, error: STOP_CHANGED };
  if (!existing.stopped && !existing.expired) return { ok: false, error: STOP_NOT_SET };
  const prev = existing.state;

  const unsigned: Omit<EstopRecordV2, "integrity"> = prev
    ? {
        schema_version: 2,
        active: false,
        mode: prev.mode,
        stop_id: prev.stop_id,
        reason: prev.reason,
        source: prev.source,
        set_by: prev.set_by,
        created_at: prev.created_at,
        expires_at: prev.expires_at,
        hard_max_at: prev.hard_max_at,
        reminder_interval_hours: prev.reminder_interval_hours,
        last_reminded_at: prev.last_reminded_at,
        released_at: nowIso,
        released_by: opts.releasedBy,
      }
    : {
        schema_version: 2,
        active: false,
        mode: "until_cleared",
        stop_id: makeStopId(nowMs),
        reason: existing.corrupt ? "Cleared corrupt ESTOP state" : "Manual resume",
        source: opts.source,
        set_by: opts.releasedBy,
        created_at: nowIso,
        expires_at: null,
        hard_max_at: new Date(nowMs + ESTOP_MAX_HOLD_MS).toISOString(),
        reminder_interval_hours: ESTOP_REMINDER_INTERVAL_HOURS,
        last_reminded_at: null,
        released_at: nowIso,
        released_by: opts.releasedBy,
      };

  const digest = await computeEstopDigest(unsigned);
  const record: EstopRecordV2 = {
    ...unsigned,
    integrity: { alg: "sha256", value: digest },
  };

  let cleared = false;
  let writeError: unknown = null;
  try {
    await env.OAUTH_KV.put(ESTOP_KV_KEY, JSON.stringify(record));
    cleared = true;
    await env.OAUTH_KV.put(
      KILL_SWITCH_KEY,
      JSON.stringify({
        remote_pc_bridge_enabled: true,
        updated_at: nowIso,
        updated_by: opts.releasedBy,
      }),
    );
  } catch (err) {
    writeError = err ?? new Error("release write failed");
  }
  // Checked even when a write failed: the newer stop may already have been overwritten by then.
  if (await newerStopThan(env, tag)) {
    // A stop was pressed while this was being lifted and may have been overwritten: put a stop back.
    await restoreStop(env, { reason: "Stop pressed while resuming", setBy: opts.releasedBy, source: opts.source });
    return { ok: false, error: STOP_CHANGED };
  }
  if (cleared) await getHubState(env).forgetStop(tag).catch(() => {});
  if (writeError) throw writeError;
  await writeAdminAudit(env.OAUTH_KV, "estop_release", opts.source, t0, nowIso);

  return { ok: true, state: record };
}

export interface EstopCronResult {
  action: "clear" | "active_no_reminder" | "reminder_sent" | "expired_released" | "corrupt_alert";
  notified: boolean;
  detail?: string;
}

/** When Josh was last reminded about this exact stop, or 0. */
async function lastRemindedMs(env: Env, tag: string): Promise<number> {
  try {
    const seen = JSON.parse((await env.OAUTH_KV?.get(ESTOP_REMINDED_KEY)) ?? "null") as { tag?: unknown; at?: unknown } | null;
    return seen?.tag === tag ? Date.parse(String(seen.at)) || 0 : 0;
  } catch {
    return 0;
  }
}

/**
 * Runs on every 5-minute cron tick:
 * - Alerts Josh (max 1/hr) if `estop:global` KV is corrupt/tampered.
 * - Auto-releases ONLY an explicitly timed stop whose expiry has been reached, and notifies Josh. A stop with no timer holds until Josh lifts it.
 * - Sends a 12-hour Telegram DM reminder with a `[Resume (/go)]` button while active.
 */
export async function checkEstopReminderAndExpiry(
  env: Env,
  nowMs = Date.now(),
): Promise<EstopCronResult> {
  const ev = await readEstopState(env, nowMs);

  if (ev.corrupt) {
    let shouldAlert = true;
    if (env.OAUTH_KV) {
      const lastAlertRaw = await env.OAUTH_KV.get(ESTOP_CORRUPT_ALERT_KEY).catch(() => null);
      const lastAlertMs = lastAlertRaw ? Date.parse(lastAlertRaw) : Number.NaN;
      if (Number.isFinite(lastAlertMs) && nowMs - lastAlertMs < CORRUPT_ALERT_COOLDOWN_MS) {
        shouldAlert = false;
      }
    }
    if (shouldAlert) {
      await sendApprovalTelegramMessage(
        env,
        `🚨 URGENT: Global ESTOP KV state is CORRUPT or unavailable (${ev.reason}). System is in fail-closed STOP.\nTap below or send /go after inspecting to restore normal operation.`,
        {
          replyMarkup: {
            inline_keyboard: [[{ text: "✅ Resume (/go)", callback_data: await resumeButtonData(ev) }]],
          },
        },
      );
      if (env.OAUTH_KV) {
        await env.OAUTH_KV.put(ESTOP_CORRUPT_ALERT_KEY, new Date(nowMs).toISOString()).catch(() => {});
      }
      return { action: "corrupt_alert", notified: true, detail: ev.reason ?? undefined };
    }
    return { action: "corrupt_alert", notified: false, detail: "rate_limited" };
  }

  if (ev.expired && ev.state?.active) {
    const releasedBy = "system:timed_expiry";
    const released = await releaseGlobalEstop(env, {
      releasedBy,
      source: "edge-api",
      expectTag: await estopResumeTag(ev),
      nowMs,
    });
    // A newer stop arrived in between: leave it alone and say nothing. The next tick reads it afresh.
    if (!released.ok) return { action: "active_no_reminder", notified: false, detail: released.error };
    const label = "timed expiry";
    await sendApprovalTelegramMessage(
      env,
      `ℹ️ Global ESTOP (${ev.state.stop_id}) reached its ${label} (${ev.effective_expiry}) and has been automatically cleared. Send /stop if you want to re-engage.`,
    );
    return { action: "expired_released", notified: true, detail: releasedBy };
  }

  if (ev.stopped && ev.state) {
    const intervalMs = (ev.state.reminder_interval_hours || ESTOP_REMINDER_INTERVAL_HOURS) * 3600 * 1000;
    const tag = await estopResumeTag(ev);
    const lastRefMs = Math.max(
      Date.parse(ev.state.last_reminded_at ?? ev.state.created_at),
      await lastRemindedMs(env, tag),
    );
    if (Number.isFinite(lastRefMs) && nowMs - lastRefMs >= intervalMs) {
      if (await newerStopThan(env, tag)) return { action: "active_no_reminder", notified: false, detail: STOP_CHANGED };
      const remindedIso = new Date(nowMs).toISOString();
      // Kept apart from the stop itself: writing an out-of-date copy of the stop back could bring a lifted stop back on.
      await env.OAUTH_KV?.put(ESTOP_REMINDED_KEY, JSON.stringify({ tag, at: remindedIso }));
      await sendApprovalTelegramMessage(
        env,
        `⏰ Global ESTOP Reminder (${ev.state.stop_id})\nReason: ${ev.state.reason}\nActive since: ${ev.state.created_at}\n${ev.effective_expiry ? `Timed expiry: ${ev.effective_expiry}` : "Holds until you lift it"}\nTap below or send /go when ready to resume.`,
        {
          replyMarkup: {
            inline_keyboard: [[{ text: "✅ Resume (/go)", callback_data: await resumeButtonData(ev) }]],
          },
        },
      );
      return { action: "reminder_sent", notified: true, detail: remindedIso };
    }
    return { action: "active_no_reminder", notified: false };
  }

  return { action: "clear", notified: false };
}

// ---------------------------------------------------------------------------------------------------------------
// Per-agent stop list (F42). Stops/resumes ONE named agent without touching the global stop.
// - One KV key per agent (`estop:agent:<id>`), each with its own SHA-256 digest. Writes for different agents never
//   touch the same key, so concurrent stop/resume of different agents cannot overwrite each other (the earlier single
//   `estop:agents` record could silently drop a stop).
// - Legacy: the old single `estop:agents` record is still READ and every entry in it still counts as stopped. Resume
//   removes the agent from both places. The legacy record is never deleted wholesale and never gains new entries.
// - Fail-closed rules:
//     * a tampered/corrupt SINGLE entry => that agent is treated as stopped and is reported in `agents` with reason
//       "corrupt_entry" (other agents are unaffected); a stop write never overwrites it, a resume repairs it by deleting it.
//     * the listing itself failing (KV error, missing binding, unreadable legacy record, unexpected key name) => `corrupt`
//       is true and callers treat EVERYONE as stopped.
// - Manual repair of a corrupt entry: it shows on the stop page as that agent with "corrupt entry" - press Resume (Access
//   sign-in) to delete it, then Stop again if the agent should stay stopped. Or delete the key `estop:agent:<id>` in KV.
// - Never auto-clears: there is no expiry and no cron touches it. Only an authenticated resume removes an entry.
// - The global stop always wins: `isAgentStopped` is true whenever the global stop is active or corrupt.
// - Read-only exposure: GET /api/estop adds an `agent_stops` field. Existing fields are unchanged.
// ---------------------------------------------------------------------------------------------------------------

/** Legacy single-record key (read-only now; see above). */
export const AGENT_STOPS_KV_KEY = "estop:agents";
export const AGENT_STOP_KEY_PREFIX = "estop:agent:";
export const AGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export const MAX_STOPPED_AGENTS = 100;
const CORRUPT_ENTRY_REASON = "corrupt_entry";
const MAX_LIST_PAGES = 20;

export interface AgentStopEntry {
  agent: string;
  reason: string;
  set_by: string;
  created_at: string;
}

interface AgentStopsRecord {
  schema_version: 1;
  agents: AgentStopEntry[];
  integrity: { alg: "sha256"; value: string };
}

interface AgentStopEntryRecord {
  schema_version: 1;
  entry: AgentStopEntry;
  integrity: { alg: "sha256"; value: string };
}

export interface AgentStopsView {
  ok: boolean;
  corrupt: boolean;
  agents: AgentStopEntry[];
}

export function isValidAgentId(value: unknown): value is string {
  return typeof value === "string" && AGENT_ID_PATTERN.test(value);
}

const agentKey = (agent: string) => AGENT_STOP_KEY_PREFIX + agent;

async function sha256Hex(text: string): Promise<string> {
  const hashBuf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(hashBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function agentStopsDigest(agents: AgentStopEntry[]): Promise<string> {
  return sha256Hex(JSON.stringify([1, agents.map((a) => [a.agent, a.reason, a.set_by, a.created_at])]));
}

async function entryDigest(e: AgentStopEntry): Promise<string> {
  return sha256Hex(JSON.stringify(["entry", 1, e.agent, e.reason, e.set_by, e.created_at]));
}

function parseOneEntry(item: unknown): AgentStopEntry | null {
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const o = item as Record<string, unknown>;
  if (!isValidAgentId(o.agent)) return null;
  if (typeof o.reason !== "string" || typeof o.set_by !== "string" || !isValidIsoTimestamp(o.created_at)) return null;
  return { agent: o.agent, reason: o.reason, set_by: o.set_by, created_at: o.created_at };
}

function parseAgentEntries(raw: unknown): AgentStopEntry[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_STOPPED_AGENTS) return null;
  const seen = new Set<string>();
  const out: AgentStopEntry[] = [];
  for (const item of raw) {
    const e = parseOneEntry(item);
    if (!e || seen.has(e.agent)) return null;
    seen.add(e.agent);
    out.push(e);
  }
  return out;
}

/** Parses and verifies one per-agent record. Null = corrupt/tampered. */
async function parseEntryRecord(raw: string, agent: string): Promise<AgentStopEntry | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.schema_version !== 1) return null;
  const entry = parseOneEntry(obj.entry);
  const integrity = obj.integrity as Record<string, unknown> | null;
  if (!entry || entry.agent !== agent || !integrity || typeof integrity !== "object" || integrity.alg !== "sha256" || typeof integrity.value !== "string") {
    return null;
  }
  if (!timingSafeEqualStr(integrity.value, await entryDigest(entry))) return null;
  return entry;
}

function corruptEntryPlaceholder(agent: string): AgentStopEntry {
  return { agent, reason: CORRUPT_ENTRY_REASON, set_by: "system", created_at: new Date(0).toISOString() };
}

/** Reads the legacy single record. Missing = []. Unreadable/tampered = null (callers fail closed for everyone). */
async function readLegacyAgentStops(env: Env): Promise<AgentStopEntry[] | null> {
  let raw: string | null;
  try {
    raw = await env.OAUTH_KV!.get(AGENT_STOPS_KV_KEY);
  } catch {
    return null;
  }
  if (raw === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.schema_version !== 1) return null;
  const agents = parseAgentEntries(obj.agents);
  const integrity = obj.integrity as Record<string, unknown> | null;
  if (!agents || !integrity || typeof integrity !== "object" || integrity.alg !== "sha256" || typeof integrity.value !== "string") return null;
  if (!timingSafeEqualStr(integrity.value, await agentStopsDigest(agents))) return null;
  return agents;
}

/**
 * Reads the per-agent stop set: every `estop:agent:*` key (all KV list pages) plus the legacy record.
 * `corrupt` is true only when the listing as a whole cannot be trusted (callers then treat everyone as stopped).
 */
export async function readAgentStops(env: Env): Promise<AgentStopsView> {
  const bad: AgentStopsView = { ok: false, corrupt: true, agents: [] };
  const kv = env.OAUTH_KV;
  if (!kv) return bad;
  const names: string[] = [];
  try {
    let cursor: string | undefined;
    for (let page = 0; ; page++) {
      if (page >= MAX_LIST_PAGES) return bad;
      const res = await kv.list({ prefix: AGENT_STOP_KEY_PREFIX, cursor });
      for (const k of res.keys) names.push(k.name);
      if (res.list_complete) break;
      cursor = (res as { cursor?: string }).cursor;
      if (!cursor) return bad;
    }
  } catch {
    return bad;
  }
  const byAgent = new Map<string, AgentStopEntry>();
  for (const name of names) {
    const agent = name.slice(AGENT_STOP_KEY_PREFIX.length);
    if (!isValidAgentId(agent)) return bad; // an unexpected key under our prefix: do not guess
    let raw: string | null;
    try {
      raw = await kv.get(name);
    } catch {
      return bad;
    }
    if (raw === null) continue; // deleted between list and get
    byAgent.set(agent, (await parseEntryRecord(raw, agent)) ?? corruptEntryPlaceholder(agent));
  }
  const legacy = await readLegacyAgentStops(env);
  if (legacy === null) return bad;
  for (const e of legacy) if (!byAgent.has(e.agent)) byAgent.set(e.agent, e);
  return { ok: true, corrupt: false, agents: [...byAgent.values()] };
}

function normalizeAgentId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return isValidAgentId(normalized) ? normalized : null;
}

/**
 * True when `agent` must not act: the global stop is active or corrupt (global wins), the per-agent listing is
 * unreadable (fail-closed), or the agent is on the list (a corrupt entry for it counts as stopped).
 */
export async function isAgentStopped(env: Env, agent: string, nowMs = Date.now()): Promise<boolean> {
  const global = await readEstopState(env, nowMs);
  if (global.stopped || global.corrupt) return true;
  const list = await readAgentStops(env);
  if (list.corrupt) return true;
  const normalized = typeof agent === "string" ? agent.trim().toLowerCase() : "";
  return list.agents.some((a) => a.agent.trim().toLowerCase() === normalized);
}

export type AgentStopResult =
  | { ok: true; agent: string; stopped: boolean; changed: boolean; agents: AgentStopEntry[] }
  | { ok: false; status: 400 | 409 | 500; error: string };

/** Verify-after-write for the same agent: re-read its own key and confirm it holds exactly what we wrote. */
async function entryLanded(env: Env, agent: string, digestWanted: string): Promise<boolean> {
  try {
    const raw = await env.OAUTH_KV!.get(agentKey(agent));
    if (raw === null) return false;
    const e = await parseEntryRecord(raw, agent);
    return !!e && (await entryDigest(e)) === digestWanted;
  } catch {
    return false;
  }
}

/** Adds `agent` to the stop list. Idempotent. Refuses bad ids; never overwrites a corrupt entry or a corrupt listing. */
export async function stopAgent(
  env: Env,
  opts: { agent: unknown; reason?: string; setBy: string; nowMs?: number },
): Promise<AgentStopResult> {
  if (!env.OAUTH_KV) return { ok: false, status: 500, error: "OAUTH_KV binding is not configured" };
  const agent = normalizeAgentId(opts.agent);
  if (!agent) return { ok: false, status: 400, error: "invalid_agent_id" };
  const t0 = Date.now();
  const nowIso = new Date(opts.nowMs ?? t0).toISOString();
  const reason = redactSecrets((opts.reason || "").trim() || "Manual agent stop").slice(0, 300);
  const list = await readAgentStops(env);
  if (list.corrupt) return { ok: false, status: 409, error: "agent_stop_state_corrupt" };
  const existing = list.agents.find((a) => a.agent.trim().toLowerCase() === agent);
  if (existing) {
    if (existing.reason === CORRUPT_ENTRY_REASON && existing.set_by === "system") {
      return { ok: false, status: 409, error: "agent_stop_entry_corrupt" }; // already stopped (fail-closed); repair via resume
    }
    return { ok: true, agent, stopped: true, changed: false, agents: list.agents };
  }
  if (list.agents.length >= MAX_STOPPED_AGENTS) return { ok: false, status: 409, error: "too_many_stopped_agents" };
  const entry: AgentStopEntry = { agent, reason, set_by: opts.setBy, created_at: nowIso };
  const record: AgentStopEntryRecord = { schema_version: 1, entry, integrity: { alg: "sha256", value: await entryDigest(entry) } };
  const wanted = record.integrity.value;
  let landed = false;
  for (let attempt = 0; attempt < 2 && !landed; attempt++) {
    await env.OAUTH_KV.put(agentKey(agent), JSON.stringify(record));
    landed = await entryLanded(env, agent, wanted);
  }
  if (!landed) return { ok: false, status: 409, error: "agent_stop_write_conflict" };
  await writeAdminAudit(env.OAUTH_KV, "estop_agent_stop", agent, t0, nowIso);
  const after = await readAgentStops(env);
  return { ok: true, agent, stopped: true, changed: true, agents: after.corrupt ? [...list.agents, entry] : after.agents };
}

/**
 * Removes `agent` from the stop list (its own key, and its entry in the legacy record if any). Does NOT lift the
 * global stop (global still wins). Refuses when the whole listing is unreadable. Also the repair path for a corrupt entry.
 */
export async function resumeAgent(
  env: Env,
  opts: { agent: unknown; resumedBy: string; nowMs?: number },
): Promise<AgentStopResult> {
  if (!env.OAUTH_KV) return { ok: false, status: 500, error: "OAUTH_KV binding is not configured" };
  const agent = normalizeAgentId(opts.agent);
  if (!agent) return { ok: false, status: 400, error: "invalid_agent_id" };
  const t0 = Date.now();
  const nowIso = new Date(opts.nowMs ?? t0).toISOString();
  const kv = env.OAUTH_KV;
  const list = await readAgentStops(env);
  if (list.corrupt) return { ok: false, status: 409, error: "agent_stop_state_corrupt" };
  const matches = list.agents.filter((a) => a.agent.trim().toLowerCase() === agent);
  if (!matches.length) return { ok: true, agent, stopped: false, changed: false, agents: list.agents };
  for (const m of matches) await kv.delete(agentKey(m.agent));
  const legacy = await readLegacyAgentStops(env);
  if (legacy === null) return { ok: false, status: 409, error: "agent_stop_state_corrupt" };
  if (legacy.some((a) => a.agent.trim().toLowerCase() === agent)) {
    const rest = legacy.filter((a) => a.agent.trim().toLowerCase() !== agent);
    const record: AgentStopsRecord = { schema_version: 1, agents: rest, integrity: { alg: "sha256", value: await agentStopsDigest(rest) } };
    await kv.put(AGENT_STOPS_KV_KEY, JSON.stringify(record));
  }
  const after = await readAgentStops(env);
  if (after.corrupt || after.agents.some((a) => a.agent.trim().toLowerCase() === agent)) return { ok: false, status: 409, error: "agent_stop_write_conflict" };
  await writeAdminAudit(kv, "estop_agent_resume", `${agent} by ${opts.resumedBy}`.slice(0, 120), t0, nowIso);
  return { ok: true, agent, stopped: false, changed: true, agents: after.agents };
}

/** 423 response while the global stop is set, corrupt or unreadable; null when work may go ahead. */
export async function checkEstopHttpGate(env: Env): Promise<Response | null> {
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
  return null;
}
