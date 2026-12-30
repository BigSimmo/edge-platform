import type { Env } from "./types";
import { dispatchTelegramAlert } from "./alertBudget";
import { sendTelegramAlert } from "./monitor";
import { listBackups } from "./backups";
import { queueTelegramRetry } from "./telegramRetry";

/**
 * Missed-backup alarm for the Paperclip board (JOSA-307 change 1 / JOSA-316).
 *
 * The Paperclip VM uploads one encrypted dump per night to the R2 bucket
 * `paperclip-backups` under `daily/`. This check reads object metadata only
 * (names, upload times, sizes; never the contents) and raises one Telegram
 * alert per problem episode, plus one "recovered" message when a good backup
 * lands again. It needs no PC and no new credential: only an R2 binding.
 */

export const PAPERCLIP_BACKUP_PREFIX = "daily/";
export const PAPERCLIP_BACKUP_MAX_AGE_HOURS = 26;
// The monitor runs daily at 01:00 UTC. Allow two hours for a delayed check.
const PAPERCLIP_BACKUP_CHECK_MAX_AGE_MS = 26 * 3_600_000;
/** A dump smaller than this fraction of the recent largest is treated as suspect (e.g. an empty database). */
export const PAPERCLIP_BACKUP_MIN_SIZE_RATIO = 0.5;
/** An empty or near-empty file always fails, whatever came before it. Real dumps are many megabytes. */
export const PAPERCLIP_BACKUP_MIN_BYTES = 100_000;
export const PAPERCLIP_BACKUP_STATE_KEY = "paperclip_backup_freshness_v1";
const RECENT_WINDOW = 7;
const STEADY_WEEK_RATIO = 0.9;
const HUB_SNAPSHOT_ALERT_KEY = "hub_snapshot_alert_active";
// The PC still uploads weekly. Keep the weekly window until Estate_Edge_Hub_Backup is actually daily.
export const HUB_SNAPSHOT_MAX_AGE_HOURS = 7 * 24 + 2;

export async function checkHubSnapshotFreshness(env: Env, nowMs = Date.now()): Promise<void> {
  const kv = env.OAUTH_KV;
  if (!kv) throw new Error("Hub snapshot alarm state is unavailable");

  const [newest] = await listBackups(env, 1);
  const createdMs = newest ? Date.parse(newest.created_at) : NaN;
  const ageHours = (nowMs - createdMs) / 3_600_000;
  let objectPresent = Boolean(newest);
  if (newest && newest.storage_backend === "r2") {
    if (!env.BACKUPS_R2 || typeof env.BACKUPS_R2.head !== "function") {
      objectPresent = false;
    } else {
      objectPresent = (await env.BACKUPS_R2.head(`backups/${newest.id}.json`)) !== null;
    }
  }
  const stale = !objectPresent || !Number.isFinite(ageHours) || ageHours < 0 || ageHours > HUB_SNAPSHOT_MAX_AGE_HOURS;
  const alertActive = (await kv.get(HUB_SNAPSHOT_ALERT_KEY)) === "1";
  if (stale === alertActive) return;

  const message = stale
    ? "RED: Edge Hub has no fresh encrypted snapshot. Check the weekly Estate_Edge_Hub_Backup task and the Hub snapshot listing."
    : "OK: A fresh encrypted Edge Hub snapshot is available.";
  if (await sendTelegramAlert(env, message, { category: "failed_backup", nowMs })) {
    await kv.put(HUB_SNAPSHOT_ALERT_KEY, stale ? "1" : "0");
  }
}

export type PaperclipBackupProblem = "binding_missing" | "no_backups" | "stale" | "too_small" | null;

const KV_SAME_KEY_WRITE_GAP_MS = 1_100;

export interface PaperclipBackupCheckResult {
  ok: boolean;
  problem: PaperclipBackupProblem;
  checkedAt: string;
  newestKey: string | null;
  newestUploadedAt: string | null;
  newestSizeBytes: number | null;
  ageHours: number | null;
  objectCount: number;
  recentMaxSizeBytes: number | null;
  alertSent: boolean;
  recoverySent: boolean;
  dryRun: boolean;
}

interface StoredState {
  alerted_problem: PaperclipBackupProblem;
  alerted_key: string | null;
  alerted_at: string | null;
  last_result_ok: boolean;
  last_checked_at: string;
  last_newest_key: string | null;
  last_problem?: PaperclipBackupProblem;
  last_uploaded_at?: string | null;
  /** The usual size that new backups are compared with. It falls only after a drop has been told and then lasted a week. */
  good_size_bytes?: number | null;
  /** Upload time of the newest bad file; only a later upload counts as a recovery. */
  alerted_uploaded_ms?: number | null;
  /** Size of the newest bad file already told about, so a further collapse is told too. */
  alerted_size_bytes?: number | null;
  /** True once a recovery retry was persisted ahead of queueTelegramRetry(), preventing duplicate sends. */
  recovery_queued?: boolean;
}

/** The nightly Paperclip copy as the hub page shows it: the last saved result of the check above, never a new one. */
export interface PaperclipBackupView { kind: "paperclip"; label: string; newest_at: string; age_hours: number; max_age_hours: number; stale: boolean; size_bytes: number }

/** Null when no check is on record or the newest copy's time can't be read from its name (written in Perth time). */
export async function readPaperclipBackupView(env: Env, nowMs = Date.now()): Promise<PaperclipBackupView | null> {
  const s = JSON.parse((await env.OAUTH_KV?.get(PAPERCLIP_BACKUP_STATE_KEY)) || "null") as StoredState | null;
  const m = /(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/.exec(s?.last_newest_key ?? "");
  if (!s || !m) return null;
  const at = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}+08:00`);
  const checkedAgeH = (nowMs - Date.parse(s.last_checked_at)) / 3_600_000;
  const age = Math.round(((nowMs - at) / 3_600_000) * 10) / 10;
  if (!Number.isFinite(age) || age < 0) return null;
  const limit = PAPERCLIP_BACKUP_MAX_AGE_HOURS;
  return {
    kind: "paperclip", label: "paperclip", newest_at: new Date(at).toISOString(), age_hours: age, max_age_hours: limit,
    // The daily check runs once a day, so its copy may be up to a day behind a newer backup.
    stale: s.last_result_ok !== true || !(checkedAgeH <= limit) || age > limit + 24, size_bytes: 0,
  };
}

interface ListedObject {
  key: string;
  uploadedMs: number;
  size: number;
}

async function listAllDaily(bucket: R2Bucket): Promise<ListedObject[]> {
  const out: ListedObject[] = [];
  let cursor: string | undefined;
  // Hard stop so a misbehaving listing can never loop forever (1000 keys/page).
  for (let page = 0; page < 50; page++) {
    const res = await bucket.list({ prefix: PAPERCLIP_BACKUP_PREFIX, cursor, limit: 1000 });
    for (const obj of res.objects) {
      const uploadedMs = obj.uploaded instanceof Date ? obj.uploaded.getTime() : Date.parse(String(obj.uploaded));
      if (!Number.isFinite(uploadedMs)) continue;
      out.push({ key: obj.key, uploadedMs, size: Number(obj.size) || 0 });
    }
    if (!res.truncated) break;
    cursor = (res as { cursor?: string }).cursor;
    if (!cursor) break;
  }
  return out;
}

async function readState(env: Env): Promise<StoredState | null> {
  if (!env.OAUTH_KV) return null;
  const raw = await env.OAUTH_KV.get(PAPERCLIP_BACKUP_STATE_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as StoredState;
  } catch {
    return null;
  }
}

/** Read the scheduled monitor's observation. No R2 scan or notification from the Hub page. */
export async function readPaperclipBackupObservation(env: Env, nowMs: number) {
  const stored = await readState(env).catch(() => null);
  const checked = Date.parse(stored?.last_checked_at ?? "");
  const uploaded = Date.parse(stored?.last_uploaded_at ?? "");
  const checkedAt = Number.isFinite(checked) && checked <= nowMs ? new Date(checked).toISOString() : null;
  const uploadedAt = Number.isFinite(uploaded) && uploaded <= checked && checkedAt ? new Date(uploaded).toISOString() : null;
  const checkExpiresAt = checkedAt ? checked + PAPERCLIP_BACKUP_CHECK_MAX_AGE_MS : null;
  let state: "unknown" | "observed" | "missed" | "suspect" = "unknown";
  if (checkExpiresAt !== null && nowMs <= checkExpiresAt) {
    if (stored?.last_problem === "no_backups" && stored.last_uploaded_at === null) state = "missed";
    if (stored?.last_problem === "stale" && uploadedAt) state = "missed";
    if (stored?.last_problem === "too_small" && uploadedAt) state = "suspect";
    if (stored?.last_result_ok && stored.last_problem === null && uploadedAt) state = "observed";
  }
  return {
    state,
    checked_at: checkedAt,
    check_expires_at: checkExpiresAt,
    last_uploaded_at: uploadedAt,
    expected_max_age_hours: PAPERCLIP_BACKUP_MAX_AGE_HOURS,
  };
}

function describe(problem: PaperclipBackupProblem, r: PaperclipBackupCheckResult): string {
  switch (problem) {
    case "binding_missing":
      return "RED: Paperclip backup check cannot run: the edge hub has no binding to the paperclip-backups bucket.";
    case "no_backups":
      return "RED: No Paperclip backups found in the paperclip-backups bucket (daily/). The nightly backup may not be running.";
    case "stale":
      return `RED: Paperclip backup missed. Newest backup is ${r.ageHours}h old (${r.newestKey}, uploaded ${r.newestUploadedAt}); expected one every night. Check the Paperclip VM backup job.`;
    case "too_small":
      return `RED: Newest Paperclip backup looks too small (${r.newestSizeBytes} bytes vs ${r.recentMaxSizeBytes} bytes recently; ${r.newestKey}). It may be empty or partial.`;
    default:
      return "";
  }
}

export async function checkPaperclipBackupFreshness(
  env: Env,
  options: { nowMs?: number; maxAgeHours?: number; notify?: boolean } = {},
): Promise<PaperclipBackupCheckResult> {
  const nowMs = options.nowMs ?? Date.now();
  const maxAgeHours = options.maxAgeHours ?? PAPERCLIP_BACKUP_MAX_AGE_HOURS;
  const notify = options.notify !== false;
  const result: PaperclipBackupCheckResult = {
    ok: false,
    problem: null,
    checkedAt: new Date(nowMs).toISOString(),
    newestKey: null,
    newestUploadedAt: null,
    newestSizeBytes: null,
    ageHours: null,
    objectCount: 0,
    recentMaxSizeBytes: null,
    alertSent: false,
    recoverySent: false,
    dryRun: !notify,
  };

  const prior = await readState(env);
  let newestMs: number | null = null;
  let unsteady = false;
  const bucket = env.PAPERCLIP_BACKUPS_R2;
  if (!bucket || typeof bucket.list !== "function") {
    result.problem = "binding_missing";
  } else {
    const objects = await listAllDaily(bucket);
    result.objectCount = objects.length;
    if (objects.length === 0) {
      result.problem = "no_backups";
    } else {
      objects.sort((a, b) => b.uploadedMs - a.uploadedMs);
      const newest = objects[0];
      result.newestKey = newest.key;
      result.newestUploadedAt = new Date(newest.uploadedMs).toISOString();
      result.newestSizeBytes = newest.size;
      result.ageHours = Math.round(((nowMs - newest.uploadedMs) / 3_600_000) * 10) / 10;
      const previous = objects.slice(1, 1 + RECENT_WINDOW);
      newestMs = newest.uploadedMs;
      // Compare with a fixed earlier size, not last night's, so a slow slide is seen too. A steady week at a smaller
      // size becomes the new usual size (say after a clear-out), but only once its drop has been told.
      const week = objects.slice(0, RECENT_WINDOW).map((o) => o.size);
      const settled =
        prior?.alerted_problem === "too_small" &&
        week.length === RECENT_WINDOW &&
        Math.min(...week) >= Math.max(PAPERCLIP_BACKUP_MIN_BYTES, Math.max(...week) * STEADY_WEEK_RATIO);
      result.recentMaxSizeBytes = settled ? Math.max(...week) : Math.max(prior?.good_size_bytes ?? 0, ...previous.map((o) => o.size)) || null;
      const smallest = Math.max(PAPERCLIP_BACKUP_MIN_BYTES, (result.recentMaxSizeBytes ?? 0) * PAPERCLIP_BACKUP_MIN_SIZE_RATIO);
      // Good and bad files taking turns: one sound night is then not a recovery.
      unsteady = prior?.alerted_problem === "too_small" && week.filter((size, n) => size < smallest && n > 0 && week[n - 1] >= smallest).length > 1;
      if (nowMs - newest.uploadedMs > maxAgeHours * 3_600_000) {
        result.problem = "stale";
      } else if (newest.size < smallest) {
        result.problem = "too_small";
      } else {
        result.ok = true;
      }
    }
  }

  if (!notify) return result;

  // A sound file that is no newer than the bad one (say the bad one was removed) is not a recovery.
  const recovered = result.ok && !unsteady && (newestMs ?? 0) > (prior?.alerted_uploaded_ms ?? 0);
  const episodeKey = result.newestKey;
  // One message per lasting problem: a new bad file each night is the same problem.
  // A missed night after a newer upload is a new miss, even if the "recovered" message in between could not be sent.
  const newMiss = result.problem === "stale" && (newestMs ?? 0) > (prior?.alerted_uploaded_ms ?? Infinity);
  const alreadyAlerted = !prior?.recovery_queued && prior?.alerted_problem === result.problem && !newMiss;
  // Unless a file already known to be small collapses further: that is a new failure.
  const toldSize = prior?.alerted_size_bytes ?? 0;
  const collapsed =
    alreadyAlerted &&
    result.problem === "too_small" &&
    toldSize >= PAPERCLIP_BACKUP_MIN_BYTES &&
    (result.newestSizeBytes ?? 0) < Math.max(PAPERCLIP_BACKUP_MIN_BYTES, toldSize * PAPERCLIP_BACKUP_MIN_SIZE_RATIO);
  let recoveryQueued = false;
  let preWriteAt: number | null = null;
  const priorRecoveryQueued = prior?.recovery_queued === true;
  if (!result.ok) {
    if (!alreadyAlerted || collapsed) {
      result.alertSent = await sendTelegramAlert(env, describe(result.problem, result), { category: "failed_backup", nowMs });
    }
  } else if (recovered && prior?.alerted_problem && !priorRecoveryQueued) {
    const recoveryMsg = `OK: Paperclip backups recovered. Newest backup ${result.newestKey} (${result.newestSizeBytes} bytes, ${result.ageHours}h old).`;
    const dispatch = await dispatchTelegramAlert(env, recoveryMsg, { category: "failed_backup", nowMs });
    result.recoverySent = dispatch.sent || dispatch.heldBySettings === true;
    if (dispatch.action === "failed" && env.OAUTH_KV) {
      let flagged = false;
      try {
        // Write-ahead KV flag FIRST: if this put throws, we never enqueue a retry (prevents duplicates).
        await env.OAUTH_KV.put(PAPERCLIP_BACKUP_STATE_KEY, JSON.stringify({ ...prior, recovery_queued: true }));
        preWriteAt = performance.now();
        flagged = true;
      } catch {
        console.error("[paperclip-backups] failed to persist recovery_queued flag; skipping retry queue");
      }
      if (flagged) {
        if (await queueTelegramRetry(env, recoveryMsg)) {
          recoveryQueued = true;
        } else {
          // Queue write failed (e.g. HUB_STATE missing/unavailable): final KV write below resets recovery_queued=false
          // and retains alerted_problem so the next daily run retries cleanly.
          recoveryQueued = false;
        }
      }
    }
  }

  if (env.OAUTH_KV) {
    const keepAlert = !result.ok && (result.alertSent || alreadyAlerted);
    const next: StoredState = {
      alerted_problem: keepAlert ? result.problem : result.ok ? null : (prior?.alerted_problem ?? null),
      alerted_key: keepAlert ? episodeKey : result.ok ? null : (prior?.alerted_key ?? null),
      alerted_at: result.alertSent ? result.checkedAt : keepAlert ? (prior?.alerted_at ?? null) : result.ok ? null : (prior?.alerted_at ?? null),
      last_result_ok: result.ok,
      last_checked_at: result.checkedAt,
      last_newest_key: result.newestKey,
      last_problem: result.problem,
      last_uploaded_at: result.newestUploadedAt,
      good_size_bytes: result.ok ? Math.max(result.recentMaxSizeBytes ?? 0, result.newestSizeBytes ?? 0) : (result.recentMaxSizeBytes ?? prior?.good_size_bytes ?? null),
      alerted_uploaded_ms: keepAlert ? newestMs : result.ok ? null : (prior?.alerted_uploaded_ms ?? null),
      // Lowered only by a message that was sent, so a slow slide or a failed send can't hide the next collapse.
      alerted_size_bytes: result.ok
        ? null
        : result.alertSent
          ? result.newestSizeBytes
          : keepAlert
            ? Math.max(toldSize, result.newestSizeBytes ?? 0)
            : (prior?.alerted_size_bytes ?? null),
      recovery_queued: false,
    };
    // Not recovered yet, or the recovery message failed to send AND was not queued: keep the alert for the next run.
    if (result.ok && prior?.alerted_problem && !result.recoverySent && !recoveryQueued && !priorRecoveryQueued) {
      next.alerted_problem = prior.alerted_problem;
      next.alerted_key = prior.alerted_key;
      next.alerted_at = prior.alerted_at;
      next.alerted_uploaded_ms = prior.alerted_uploaded_ms ?? null;
      next.alerted_size_bytes = prior.alerted_size_bytes ?? null;
    }
    if (preWriteAt !== null) {
      // KV refuses a second write to the same key within a second.
      const waitMs = KV_SAME_KEY_WRITE_GAP_MS - (performance.now() - preWriteAt);
      if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
    await env.OAUTH_KV.put(PAPERCLIP_BACKUP_STATE_KEY, JSON.stringify(next));
  }
  return result;
}

export const HERMES_BACKUP_PREFIX = "hermes/";
export const HERMES_BACKUP_MAX_AGE_HOURS = 26;
export const HERMES_WEEKLY_BACKUP_MAX_AGE_HOURS = 7 * 24 + 2;
export const HERMES_BACKUP_MIN_BYTES = 1024;
export const HERMES_BACKUP_STATE_KEY = "hermes_backup_freshness_v1";
const WEEKLY_KEY_RE = /^hermes\/(?:hermes[-_])?(?:weekly|monthly|full)[_.-]/;
// Only direct encrypted archive files under hermes/ count as backups; ignore sidecars, notes, temp uploads, and nested paths.
const HERMES_ARCHIVE_RE = /^hermes\/[a-z0-9][a-z0-9._-]*(?:T\d{6}Z)?\.(?:enc|tar\.gz\.age)$/;

export type HermesBackupProblem =
  | "binding_missing"
  | "no_backups"
  | "no_daily_backups"
  | "daily_stale"
  | "daily_too_small"
  | "no_weekly_backups"
  | "weekly_stale"
  | "weekly_too_small"
  | null;

export interface HermesBackupCheckResult {
  ok: boolean;
  problem: HermesBackupProblem;
  checkedAt: string;
  objectCount: number;
  dailyNewestKey: string | null;
  dailyNewestUploadedAt: string | null;
  dailyAgeHours: number | null;
  dailySizeBytes: number | null;
  weeklyNewestKey: string | null;
  weeklyNewestUploadedAt: string | null;
  weeklyAgeHours: number | null;
  weeklySizeBytes: number | null;
  alertSent: boolean;
  recoverySent: boolean;
  dryRun: boolean;
}

interface HermesStoredState {
  alerted_problem: HermesBackupProblem;
  alerted_at: string | null;
  last_checked_at: string;
  last_result_ok: boolean;
}

async function listAllPrefix(bucket: R2Bucket, prefix: string): Promise<ListedObject[]> {
  const out: ListedObject[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    const res = await bucket.list({ prefix, cursor, limit: 1000 });
    for (const obj of res.objects) {
      const uploadedMs = obj.uploaded instanceof Date ? obj.uploaded.getTime() : Date.parse(String(obj.uploaded));
      if (!Number.isFinite(uploadedMs)) continue;
      out.push({ key: obj.key, uploadedMs, size: Number(obj.size) || 0 });
    }
    if (!res.truncated) break;
    cursor = (res as { cursor?: string }).cursor;
    if (!cursor) break;
  }
  return out;
}

function describeHermesProblem(r: HermesBackupCheckResult): string {
  switch (r.problem) {
    case "binding_missing":
      return "RED: Hermes backup check cannot run: the edge hub has no binding to the paperclip-backups bucket.";
    case "no_backups":
      return "RED: No Hermes backups found in paperclip-backups (hermes/).";
    case "no_daily_backups":
      return "RED: No Hermes daily backup found in paperclip-backups (hermes/).";
    case "daily_stale":
      return `RED: Hermes daily backup missed. Newest is ${r.dailyAgeHours}h old (${r.dailyNewestKey}, uploaded ${r.dailyNewestUploadedAt}).`;
    case "daily_too_small":
      return `RED: Hermes daily backup looks too small (${r.dailySizeBytes} bytes; ${r.dailyNewestKey}).`;
    case "no_weekly_backups":
      return "RED: No Hermes weekly backup found in paperclip-backups (hermes/).";
    case "weekly_stale":
      return `RED: Hermes weekly backup missed. Newest is ${r.weeklyAgeHours}h old (${r.weeklyNewestKey}, uploaded ${r.weeklyNewestUploadedAt}).`;
    case "weekly_too_small":
      return `RED: Hermes weekly backup looks too small (${r.weeklySizeBytes} bytes; ${r.weeklyNewestKey}).`;
    default:
      return "";
  }
}

/** Metadata-only freshness check for hermes/ daily and weekly backups. No blind retryRefused: failed sends stay unalerted for the next run. */
export async function checkHermesBackupFreshness(
  env: Env,
  options: { nowMs?: number; dailyMaxAgeHours?: number; weeklyMaxAgeHours?: number; notify?: boolean } = {},
): Promise<HermesBackupCheckResult> {
  const nowMs = options.nowMs ?? Date.now();
  const dailyMaxAgeHours = options.dailyMaxAgeHours ?? HERMES_BACKUP_MAX_AGE_HOURS;
  const weeklyMaxAgeHours = options.weeklyMaxAgeHours ?? HERMES_WEEKLY_BACKUP_MAX_AGE_HOURS;
  const notify = options.notify !== false;
  const result: HermesBackupCheckResult = {
    ok: false,
    problem: null,
    checkedAt: new Date(nowMs).toISOString(),
    objectCount: 0,
    dailyNewestKey: null,
    dailyNewestUploadedAt: null,
    dailyAgeHours: null,
    dailySizeBytes: null,
    weeklyNewestKey: null,
    weeklyNewestUploadedAt: null,
    weeklyAgeHours: null,
    weeklySizeBytes: null,
    alertSent: false,
    recoverySent: false,
    dryRun: !notify,
  };

  let prior: HermesStoredState | null = null;
  if (env.OAUTH_KV) {
    try {
      const raw = await env.OAUTH_KV.get(HERMES_BACKUP_STATE_KEY);
      prior = raw ? (JSON.parse(raw) as HermesStoredState) : null;
    } catch {
      prior = null;
    }
  }

  const bucket = env.PAPERCLIP_BACKUPS_R2;
  if (!bucket || typeof bucket.list !== "function") {
    result.problem = "binding_missing";
  } else {
    const objects = (await listAllPrefix(bucket, HERMES_BACKUP_PREFIX)).filter((o) => HERMES_ARCHIVE_RE.test(o.key));
    result.objectCount = objects.length;
    if (objects.length === 0) {
      result.problem = "no_backups";
    } else {
      objects.sort((a, b) => b.uploadedMs - a.uploadedMs);
      const daily = objects.find((o) => !WEEKLY_KEY_RE.test(o.key)) ?? null;
      if (daily) {
        result.dailyNewestKey = daily.key;
        result.dailyNewestUploadedAt = new Date(daily.uploadedMs).toISOString();
        result.dailyAgeHours = Math.round(((nowMs - daily.uploadedMs) / 3_600_000) * 10) / 10;
        result.dailySizeBytes = daily.size;
      }

      const weekly = objects.find((o) => WEEKLY_KEY_RE.test(o.key)) ?? null;
      if (weekly) {
        result.weeklyNewestKey = weekly.key;
        result.weeklyNewestUploadedAt = new Date(weekly.uploadedMs).toISOString();
        result.weeklyAgeHours = Math.round(((nowMs - weekly.uploadedMs) / 3_600_000) * 10) / 10;
        result.weeklySizeBytes = weekly.size;
      }

      if (!daily) {
        result.problem = "no_daily_backups";
      } else if (nowMs - daily.uploadedMs > dailyMaxAgeHours * 3_600_000) {
        result.problem = "daily_stale";
      } else if (daily.size < HERMES_BACKUP_MIN_BYTES) {
        result.problem = "daily_too_small";
      } else if (!weekly) {
        result.problem = "no_weekly_backups";
      } else if (nowMs - weekly.uploadedMs > weeklyMaxAgeHours * 3_600_000) {
        result.problem = "weekly_stale";
      } else if (weekly.size < HERMES_BACKUP_MIN_BYTES) {
        result.problem = "weekly_too_small";
      } else {
        result.ok = true;
      }
    }
  }

  if (!notify) return result;

  const alreadyAlerted = !result.ok && prior?.alerted_problem === result.problem;
  if (!result.ok) {
    if (!alreadyAlerted) {
      result.alertSent = await sendTelegramAlert(env, describeHermesProblem(result), { category: "failed_backup", nowMs });
    }
  } else if (prior?.alerted_problem) {
    result.recoverySent = await sendTelegramAlert(
      env,
      `OK: Hermes backups recovered. Daily ${result.dailyNewestKey} (${result.dailyAgeHours}h old), weekly ${result.weeklyNewestKey} (${result.weeklyAgeHours}h old).`,
      { category: "failed_backup", nowMs },
    );
  }

  if (env.OAUTH_KV) {
    const keepAlert = !result.ok && (result.alertSent || alreadyAlerted);
    const next: HermesStoredState = {
      alerted_problem: keepAlert ? result.problem : result.ok ? (prior?.alerted_problem && !result.recoverySent ? prior.alerted_problem : null) : (prior?.alerted_problem ?? null),
      alerted_at: result.alertSent ? result.checkedAt : (result.ok && result.recoverySent ? null : (prior?.alerted_at ?? null)),
      last_checked_at: result.checkedAt,
      last_result_ok: result.ok,
    };
    await env.OAUTH_KV.put(HERMES_BACKUP_STATE_KEY, JSON.stringify(next));
  }
  return result;
}
