import { verifyOwnerHubAuth } from "./dashboard";
import { csrfProblem } from "./hubActions";
import { DEFAULT_QUIET_HOURS_CONFIG, type QuietHoursRawConfig } from "./quietHours";
import { jsonResponse, parseBoundedJsonObject } from "./security";
import type { Env } from "./types";

/**
 * Josh's own hub settings (asked for 31 Dec 2026): quiet hours, morning messages, and the hub's two optional jobs.
 *
 * Rules that live here, not on the page:
 * - Only the choices listed below can be stored. Nothing here can reach the emergency stop, the patient filter, guards,
 *   sign-in, spending, backups or fault checks: they have no key.
 * - Any doubt means the default: no row, a bad value or D1 being unavailable all give the behaviour from before settings.
 * - Quiet hours only move when a non-urgent hub message is sent. NEVER_HOLD categories in quietHours.ts still win.
 */
export const HUB_SETTINGS_PATH = "/hub-api/settings";

const halfHours = (from: number, to: number) =>
  Array.from({ length: (to - from) * 2 + 1 }, (_, i) => `${String(from + Math.floor(i / 2)).padStart(2, "0")}:${i % 2 ? "30" : "00"}`);
const ON_OFF = ["on", "off"] as const;

interface SettingDef { name: string; values: readonly string[]; fallback: string }
export const HUB_SETTINGS = {
  quiet_start: { name: "Quiet hours start", values: halfHours(18, 23), fallback: DEFAULT_QUIET_HOURS_CONFIG.start as string },
  quiet_end: { name: "Quiet hours end", values: halfHours(5, 11), fallback: DEFAULT_QUIET_HOURS_CONFIG.end as string },
  decision_1: { name: "First question time", values: halfHours(5, 11), fallback: "07:30" },
  decision_2: { name: "Second question time", values: halfHours(12, 21), fallback: "17:30" },
  morning_message: { name: "Morning Telegram summary", values: ON_OFF, fallback: "on" },
  morning_brief: { name: "Morning brief", values: ON_OFF, fallback: "on" },
  brief_mail: { name: "Personal mail in the brief", values: ON_OFF, fallback: "on" },
  job_guidelines: { name: "Guideline page check", values: ON_OFF, fallback: "on" },
  job_docs: { name: "Overdue documents task", values: ON_OFF, fallback: "on" },
} as const satisfies Record<string, SettingDef>;
export type HubSettingKey = keyof typeof HUB_SETTINGS;
export type HubSettings = Record<HubSettingKey, string>;
const KEYS = Object.keys(HUB_SETTINGS) as HubSettingKey[];
const allows = (key: HubSettingKey, value: unknown): value is string => typeof value === "string" && (HUB_SETTINGS[key].values as readonly string[]).includes(value);

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS hub_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS hub_settings_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL)",
];
let readyDb: D1Database | null = null;
async function settingsDb(env: Env): Promise<D1Database | null> {
  const db = env.OPS_DB;
  if (!db) return null;
  if (readyDb !== db) {
    await db.batch(SCHEMA.map((sql) => db.prepare(sql)));
    readyDb = db;
  }
  return db;
}

const defaults = (): HubSettings => Object.fromEntries(KEYS.map((k) => [k, HUB_SETTINGS[k].fallback])) as HubSettings;

async function readStored(db: D1Database): Promise<HubSettings> {
  const out = defaults();
  const rows = (await db.prepare("SELECT key, value FROM hub_settings").all<{ key: string; value: string }>()).results ?? [];
  for (const { key, value } of rows) if (Object.hasOwn(HUB_SETTINGS, key) && allows(key as HubSettingKey, value)) out[key as HubSettingKey] = value;
  return out;
}

const READ_LIMIT_MS = 2_000;

/** The settings in force. Never throws or hangs: anything unreadable, or slower than the limit, means the defaults. */
export async function hubSettings(env: Env, limitMs = READ_LIMIT_MS): Promise<HubSettings> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), limitMs); });
  const stored = settingsDb(env).then((db) => (db ? readStored(db) : null)).catch(() => null);
  const got = await Promise.race([stored, late]);
  clearTimeout(timer);
  return got ?? defaults();
}

/** False only when Josh has switched it off and that choice can be read. */
export async function settingOn(env: Env, key: HubSettingKey): Promise<boolean> {
  return (await hubSettings(env))[key] !== "off";
}

/** Always a valid config, because shouldHold() stops holding anything when it is given a bad one. */
export async function quietConfig(env: Env): Promise<QuietHoursRawConfig & { end: string }> {
  const s = await hubSettings(env);
  return { ...DEFAULT_QUIET_HOURS_CONFIG, start: s.quiet_start, end: s.quiet_end };
}

export async function changeHubSetting(env: Env, body: Record<string, unknown>, nowMs = Date.now()): Promise<void> {
  const key = body.key;
  if (typeof key !== "string" || !Object.hasOwn(HUB_SETTINGS, key)) throw new Error("unknown_setting");
  if (!allows(key as HubSettingKey, body.value)) throw new Error("invalid_value");
  const db = await settingsDb(env);
  if (!db) throw new Error("settings_unavailable");
  await db.batch([
    db.prepare("INSERT INTO hub_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").bind(key, body.value, nowMs),
    db.prepare("INSERT INTO hub_settings_log (at, key, value) VALUES (?, ?, ?)").bind(nowMs, key, body.value),
    db.prepare("DELETE FROM hub_settings_log WHERE id <= (SELECT MAX(id) FROM hub_settings_log) - 200"),
  ]);
}

/** For the page. Unlike hubSettings(), this fails when the store can't be read, so the page never shows a guess. */
export async function listHubSettings(env: Env, nowMs = Date.now()): Promise<Record<string, unknown> | null> {
  const db = await settingsDb(env);
  if (!db) return null;
  const log = (await db.prepare("SELECT at, key, value FROM hub_settings_log ORDER BY id DESC LIMIT 10").all<{ at: number; key: string; value: string }>()).results ?? [];
  return {
    now: nowMs,
    settings: await readStored(db),
    defaults: defaults(),
    choices: { quiet_start: HUB_SETTINGS.quiet_start.values, quiet_end: HUB_SETTINGS.quiet_end.values, decision_1: HUB_SETTINGS.decision_1.values, decision_2: HUB_SETTINGS.decision_2.values },
    changes: log.map((l) => ({ at: l.at, name: HUB_SETTINGS[l.key as HubSettingKey]?.name ?? "Removed setting", value: l.value })),
  };
}

/** Reading uses the hub's normal sign-in, checked before this runs; changing anything needs Josh's own. */
export async function handleHubSettingsRoute(request: Request, env: Env): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  if (request.method === "POST") {
    const owner = await verifyOwnerHubAuth(request, env);
    if (owner instanceof Response) return owner;
    const bad = csrfProblem(request);
    if (bad) return jsonResponse({ error: bad }, bad === "json_required" ? 415 : 403, headers);
    try {
      const body = await parseBoundedJsonObject(request, 512);
      if (!body) throw new Error("invalid_value");
      await changeHubSetting(env, body);
    } catch (err) {
      const code = err instanceof Error && /^(unknown_setting|invalid_value)$/.test(err.message) ? err.message : null;
      return jsonResponse({ error: code ?? "settings_unavailable" }, code ? 400 : 503, headers);
    }
  }
  const list = await listHubSettings(env).catch(() => null);
  return jsonResponse(list ?? { error: "settings_unavailable" }, list ? 200 : 503, headers);
}
