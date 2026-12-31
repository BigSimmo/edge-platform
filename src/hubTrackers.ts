/**
 * Hub "Tracking" lists: subscriptions, web addresses, dates and things waited on. This repository is public, so the lists
 * are never written here: they sit in the private store and one read-only, owner-only route serves them. Each list carries
 * the date someone last checked it, so an old list can never look current. The page keeps its own saved copy when this is empty.
 */
import { verifyOwnerHubAuth } from "./dashboard";
import { guardText } from "./hubLedger";
import { jsonResponse } from "./security";
import type { Env } from "./types";

export const HUB_TRACKERS_PATH = "/hub-api/trackers";
export const HUB_TRACKERS_KEY = "hub:trackers:v1";
export const HUB_TRACKERS_WITHHELD = "(text withheld)";
const MAX_ROWS = 200;

type Cell = string | number | null;
export interface TrackerList { checked: string; rows: Cell[][] }
export interface HubTrackers { v: 1; subs?: TrackerList; webs?: TrackerList; dates?: TrackerList; waits?: TrackerList }

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isDay = (v: unknown): v is string => {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const t = Date.parse(v + "T00:00:00Z");
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === v;
};
const text = (v: unknown, max: number): string => (typeof v === "string" ? guardText(v.replace(/[\u0000-\u001f\u007f]/g, " ").trim(), HUB_TRACKERS_WITHHELD).slice(0, max) : "");
const price = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 1e6 ? v : null);
const day = (v: unknown): string => (isDay(v) ? v : "");
/** A plain https link with no sign-in part. A link the key check would alter in any way is left out whole. */
const link = (v: unknown): string => (typeof v === "string" && /^https:\/\/[^\s"'<>@\\]{1,300}$/.test(v) && guardText(v, HUB_TRACKERS_WITHHELD) === v ? v : "");

const READ: Record<"subs" | "webs" | "dates" | "waits", (r: unknown[]) => Cell[] | null> = {
  // name, group, price, cycle, next date, paid through, note, flag
  subs: (r) => (text(r[0], 80) && Number.isInteger(r[1]) && (r[1] as number) >= 0 && (r[1] as number) <= 7
    ? [text(r[0], 80), r[1] as number, price(r[2]), /^[mywtu]$/.test(String(r[3])) ? String(r[3]) : "u", day(r[4]), text(r[5], 60), text(r[6], 200), /^[etq]$/.test(String(r[7])) ? String(r[7]) : ""] : null),
  // address, registrar, price, renewal date
  webs: (r) => (text(r[0], 80) ? [text(r[0], 80), text(r[1], 60), price(r[2]), day(r[3])] : null),
  // date, what, detail, kind, link
  dates: (r) => (isDay(r[0]) && text(r[1], 100) ? [r[0], text(r[1], 100), text(r[2], 200), text(r[3], 40), link(r[4])] : null),
  // what, detail
  waits: (r) => (text(r[0], 80) ? [text(r[0], 80), text(r[1], 200)] : null),
};

/** Always a usable answer. A list with no check date, or no good rows, is left out and the page keeps its own copy. */
export function validateHubTrackers(raw: unknown): HubTrackers {
  const out: HubTrackers = { v: 1 };
  if (!isObj(raw) || raw.v !== 1) return out;
  for (const key of Object.keys(READ) as Array<keyof typeof READ>) {
    const list = raw[key];
    if (!isObj(list) || !isDay(list.checked) || !Array.isArray(list.rows)) continue;
    const rows = list.rows.slice(0, MAX_ROWS).flatMap((r) => { const row = Array.isArray(r) ? READ[key](r) : null; return row ? [row] : []; });
    if (rows.length) out[key] = { checked: list.checked, rows };
  }
  return out;
}

/** GET /hub-api/trackers, hub host only, owner sign-in only. Reads one key and writes nothing. */
export async function handleHubTrackers(request: Request, env: Env): Promise<Response> {
  const auth = await verifyOwnerHubAuth(request, env);
  if (auth instanceof Response) return auth;
  let raw: unknown = null;
  try {
    raw = JSON.parse((await env.OAUTH_KV?.get(HUB_TRACKERS_KEY)) ?? "null");
  } catch {
    return jsonResponse({ error: "read_failed" }, 503, { "cache-control": "no-store" });
  }
  return jsonResponse(validateHubTrackers(raw), 200, { "cache-control": "no-store" });
}
