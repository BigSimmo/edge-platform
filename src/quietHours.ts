import defaultQuietHours from "../quiet-hours.json" with { type: "json" };

/**
 * Shared quiet-hours check (Package 11, aligned with ai-rules/quiet-hours.json and
 * agent-estate vm/services/quiet-hours.mjs).
 *
 * - Default window: 21:00-07:00 AWST (UTC+8, no DST).
 * - Fails open (returns false = do not hold) when config or timestamp is missing, unreadable, or corrupt.
 * - Never holds ESTOP, safety/critical/security alerts, owner/direct replies, or unclassified alerts.
 */

export const AWST_OFFSET_MS = 8 * 60 * 60 * 1000;
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const DEFAULT_QUIET_HOURS_CONFIG: QuietHoursRawConfig = defaultQuietHours;

export const NEVER_HOLD_CATEGORIES: ReadonlySet<string> = new Set([
  // Canonical vm/services/quiet-hours.mjs categories
  "estop",
  "safety",
  "safety_alert",
  "safety-alert",
  "red",
  "critical",
  "direct_reply",
  "direct-reply",
  "reply",
  // Package 11 owner-reply / security aliases
  "security",
  "reply_to_josh",
  "reply-to-josh",
  "owner_reply",
  "owner-reply",
  // edge-platform alertBudget.ts INSTANT categories (fail-safe: never hold)
  "outage",
  "dead_man",
  "guard_trip",
  "phi_stop",
  "secret_leak",
  "failed_backup",
  "failed_restore",
  "unknown",
]);

export interface QuietHoursRawConfig {
  tz?: unknown;
  start?: unknown;
  end?: unknown;
  shifts?: unknown;
}

export type ParsedShift =
  | { kind: "absolute"; startMs: number; endMs: number }
  | { kind: "recurring"; startMin: number; endMin: number; days: Set<number> | null };

export interface ParsedQuietHours {
  tz: "AWST";
  start: string;
  end: string;
  startMin: number;
  endMin: number;
  shifts: ParsedShift[];
}

const DAY_NAMES: Readonly<Record<string, number>> = {
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
};

function parseMinutes(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const m = HHMM_RE.exec(value.trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

function parseShiftDays(raw: unknown): Set<number> | null | "invalid" {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw) || raw.length === 0) return "invalid";
  const days = new Set<number>();
  for (const item of raw) {
    if (typeof item === "number" && Number.isInteger(item) && item >= 0 && item <= 6) {
      days.add(item);
    } else if (typeof item === "string") {
      const mapped = DAY_NAMES[item.trim().toLowerCase()];
      if (mapped === undefined) return "invalid";
      days.add(mapped);
    } else {
      return "invalid";
    }
  }
  return days.size > 0 ? days : "invalid";
}

function parseStrictIsoShiftMs(raw: string): number | null {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.exec(raw.trim());
  if (!m) return null;
  const datePart = m[1];
  const hour = Number(m[2]);
  const minute = Number(m[3]);
  const second = m[4] === undefined ? 0 : Number(m[4]);
  if (hour > 23 || minute > 59 || second > 59) return null;
  const dateCheck = new Date(`${datePart}T00:00:00Z`);
  if (!Number.isFinite(dateCheck.getTime()) || dateCheck.toISOString().slice(0, 10) !== datePart) return null;
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) ? ms : null;
}

function parseShiftEntry(entry: unknown): ParsedShift | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const rec = entry as Record<string, unknown>;
  const startMin = parseMinutes(rec.start);
  const endMin = parseMinutes(rec.end);
  if (startMin !== null && endMin !== null) {
    if (startMin === endMin) return null;
    if (typeof rec.tz === "string" && rec.tz.trim().toUpperCase() !== "AWST") return null;
    const days = parseShiftDays(rec.days);
    if (days === "invalid") return null;
    return { kind: "recurring", startMin, endMin, days };
  }
  if (typeof rec.start !== "string" || typeof rec.end !== "string") return null;
  const startMs = parseStrictIsoShiftMs(rec.start);
  const endMs = parseStrictIsoShiftMs(rec.end);
  if (startMs === null || endMs === null || startMs >= endMs) return null;
  return { kind: "absolute", startMs, endMs };
}

function inMinuteWindow(minute: number, startMin: number, endMin: number): boolean {
  if (startMin > endMin) return minute >= startMin || minute < endMin;
  return minute >= startMin && minute < endMin;
}

function inShiftWindow(shift: ParsedShift, ms: number, minute: number): boolean {
  if (shift.kind === "absolute") return ms >= shift.startMs && ms < shift.endMs;
  const awstDate = new Date(ms + AWST_OFFSET_MS);
  const day = awstDate.getUTCDay();
  if (!shift.days) return inMinuteWindow(minute, shift.startMin, shift.endMin);
  if (shift.startMin < shift.endMin) {
    return shift.days.has(day) && minute >= shift.startMin && minute < shift.endMin;
  }
  // Overnight recurring shift: evening portion matches today; post-midnight portion matches yesterday's start day.
  if (minute >= shift.startMin) return shift.days.has(day);
  if (minute < shift.endMin) return shift.days.has((day + 6) % 7);
  return false;
}

/** Validate and normalize a quiet-hours config object or JSON string. Returns null if missing/corrupt. */
export function parseQuietHours(config: unknown): ParsedQuietHours | null {
  try {
    let raw: unknown = config;
    if (typeof raw === "string") {
      if (!raw.trim()) return null;
      raw = JSON.parse(raw);
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const obj = raw as QuietHoursRawConfig;
    if (typeof obj.tz !== "string" || obj.tz.trim().toUpperCase() !== "AWST") return null;
    const startMin = parseMinutes(obj.start);
    const endMin = parseMinutes(obj.end);
    if (startMin === null || endMin === null) return null;
    if (startMin === endMin) return null;
    const shifts = Array.isArray(obj.shifts)
      ? obj.shifts.map(parseShiftEntry).filter((s): s is ParsedShift => s !== null)
      : [];
    return {
      tz: "AWST",
      start: (obj.start as string).trim(),
      end: (obj.end as string).trim(),
      startMin,
      endMin,
      shifts,
    };
  } catch {
    return null;
  }
}

function toTimestampMs(now: Date | number | string): number | null {
  const ms =
    now instanceof Date
      ? now.getTime()
      : typeof now === "number"
        ? now
        : Date.parse(String(now));
  return Number.isFinite(ms) ? ms : null;
}

/** Return minutes since midnight in Perth AWST (UTC+8), or null for an invalid timestamp. */
export function awstMinutesOfDay(now: Date | number | string): number | null {
  const ms = toTimestampMs(now);
  if (ms === null) return null;
  const d = new Date(ms + AWST_OFFSET_MS);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

/**
 * Determine whether a notification of `category` should be held during quiet hours or a configured clinical shift.
 *
 * - Passing 2 arguments uses the bundled canonical `quiet-hours.json`.
 * - Passing an explicit 3rd argument (including `undefined`, `null`, or corrupt JSON) validates that
 *   value and fails open (`false`) if missing or invalid.
 * - Empty/whitespace/unclassified and all `NEVER_HOLD_CATEGORIES` always return `false`.
 */
export function shouldHold(
  category: string | null | undefined,
  now: Date | number | string = Date.now(),
  ...configArg: [config?: unknown]
): boolean {
  const normCat = String(category ?? "").trim().toLowerCase();
  if (!normCat || NEVER_HOLD_CATEGORIES.has(normCat)) return false;

  const rawConfig = configArg.length > 0 ? configArg[0] : defaultQuietHours;
  const cfg = parseQuietHours(rawConfig);
  if (!cfg) return false; // fail-open when missing or corrupt

  const ms = toTimestampMs(now);
  if (ms === null) return false;
  const minute = awstMinutesOfDay(ms);
  if (minute === null) return false;

  if (inMinuteWindow(minute, cfg.startMin, cfg.endMin)) return true;
  return cfg.shifts.some((shift) => inShiftWindow(shift, ms, minute));
}
