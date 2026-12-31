/**
 * Hub "System map" section: a read-only copy of blueprint/josh-map.json from the private BigSimmo/system-ledger repo.
 * This repository is public, so the map's text is never written here. The five-minute schedule pulls it once an hour with the
 * same read-only key as the Ledger page, checks every field, filters every string and keeps the result in the private store.
 * A failed pull keeps the last good map and says so, with the time, so an old map can never look current.
 */
import { verifyOwnerHubAuth } from "./dashboard";
import { LEDGER_FETCH_TIMEOUT_MS, guardText, readLedgerToken } from "./hubLedger";
import { checkObjectStoreSendPatientData, jsonResponse } from "./security";
import type { Env } from "./types";

export const HUB_MAP_PATH = "/hub-api/system-map";
export const HUB_MAP_URL = "https://api.github.com/repos/BigSimmo/system-ledger/contents/blueprint/josh-map.json?ref=main";
export const HUB_MAP_KEY = "hub:map:v1";
export const HUB_MAP_MAX_BYTES = 512 * 1024;
/** Older than this on a page load means the schedule missed a run, so the page load pulls instead. */
export const HUB_MAP_LATE_MS = 2 * 60 * 60 * 1000;
const RETRY_MS = 5 * 60 * 1000;
export const HUB_MAP_WITHHELD = "(text withheld)";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const arr = (v: unknown, max: number): unknown[] => (Array.isArray(v) ? v.slice(0, max) : []);
const STATES = new Set(["ok", "warn", "bad", "off", "q"]);
const BASES = new Set(["live", "records", "unknown"]);
const PC = new Set(["on", "part", "stops"]);
const WATCH = /^(?:[ma]:[a-z0-9-]{1,60}|[mb]:\*|pc|hub|stop)$/;

export interface MapPiece { head: string; name: string; does: string; state: string; src: string; items: string[]; steps: string[] }
export interface MapPart {
  name: string; group: string; does: string; where: string; state: string; now: string; checked: string | null; basis: string;
  pcOff: string; pcNote: string; stops: string; fix: string; watch: string[]; auto: boolean; inside: MapPiece[]; links: Array<{ to: string; why: string }>;
}
export interface MapZone { side: string; zone: string; about: string; parts: MapPart[] }
export interface MapData { checked: string; next: string | null; changes: Array<{ at: string; what: string }>; journeys: Array<{ name: string; steps: Array<{ part: string; what: string }> }>; zones: MapZone[]; withheld: number }
export interface HubMapStore { tried_at: string; read_at: string | null; error: string | null; data: MapData | null }

const time = (v: unknown): string | null => {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(v)) return null;
  return Number.isNaN(Date.parse(v)) ? null : new Date(v).toISOString();
};

/** Null when the file isn't a usable map. Otherwise bounded, filtered text only. */
export function validateHubMap(raw: unknown): MapData | null {
  if (!isObj(raw)) return null;
  const checked = time(raw.checked);
  if (!checked) return null;
  let withheld = 0;
  const text = (v: unknown, max: number): string => {
    if (typeof v !== "string") return "";
    const clean = v.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
    // Screened whole, then cut: a cut first could hide the end of a key, or the words that mark patient details.
    const safe = guardText(clean, HUB_MAP_WITHHELD);
    if (safe !== clean) withheld += 1;
    return safe.slice(0, max);
  };
  const texts = (v: unknown, max: number, len: number) => arr(v, max).map((x) => text(x, len)).filter(Boolean);
  const pick = (v: unknown, set: Set<string>, other: string) => (typeof v === "string" && set.has(v) ? v : other);
  const zones: MapZone[] = [];
  for (const z of arr(raw.zones, 40)) {
    if (!isObj(z)) continue;
    const parts: MapPart[] = [];
    for (const p of arr(z.parts, 60)) {
      if (!isObj(p)) continue;
      const name = text(p.name, 80);
      if (!name) continue;
      parts.push({
        name, group: text(p.group, 60), does: text(p.does, 600), where: text(p.where, 160), state: pick(p.state, STATES, "q"), now: text(p.now, 600),
        checked: time(p.checked), basis: pick(p.basis, BASES, "unknown"), pcOff: pick(p.pcOff, PC, ""), pcNote: text(p.pcNote, 300),
        stops: text(p.stops, 300), fix: text(p.fix, 300), watch: arr(p.watch, 12).filter((w): w is string => typeof w === "string" && WATCH.test(w)), auto: p.auto === true,
        inside: arr(p.inside, 60).filter(isObj).map((i) => ({
          head: text(i.head, 60), name: text(i.name, 120), does: text(i.does, 600), state: pick(i.state, STATES, "q"), src: pick(i.src, BASES, "unknown"),
          items: texts(i.items, 80, 120), steps: texts(i.steps, 20, 200),
        })).filter((i) => i.name),
        links: arr(p.links, 40).filter(isObj).map((l) => ({ to: text(l.to, 80), why: text(l.why, 200) })).filter((l) => l.to),
      });
    }
    if (parts.length) zones.push({ side: text(z.side, 40) || "Other", zone: text(z.zone, 60) || "Other", about: text(z.about, 160), parts });
  }
  if (!zones.length) return null;
  const changes = arr(raw.changes, 30).filter(isObj).flatMap((c) => {
    const at = time(c.at), what = text(c.what, 300);
    return at && what ? [{ at, what }] : [];
  });
  const journeys = arr(raw.journeys, 20).filter(isObj).map((j) => ({
    name: text(j.name, 80), steps: arr(j.steps, 20).filter(isObj).map((s) => ({ part: text(s.part, 80), what: text(s.what, 300) })).filter((s) => s.part),
  })).filter((j) => j.name && j.steps.length);
  return { checked, next: time(raw.next), changes, journeys, zones, withheld };
}

export async function readHubMap(env: Env): Promise<HubMapStore | null> {
  if (!env.OAUTH_KV) return null;
  try {
    const kept = JSON.parse((await env.OAUTH_KV.get(HUB_MAP_KEY)) ?? "null") as HubMapStore | null;
    return kept && typeof kept.tried_at === "string" && !Number.isNaN(Date.parse(kept.tried_at)) ? kept : null;
  } catch {
    return null;
  }
}

/** Pulls the map once. Never throws: a failure keeps the last good map and records a fixed code. */
export async function refreshHubMap(env: Env, nowMs = Date.now()): Promise<HubMapStore> {
  const at = new Date(nowMs).toISOString();
  const kept = await readHubMap(env);
  let next: HubMapStore;
  try {
    const token = await readLedgerToken(env);
    if (!token) throw new Error("no_key");
    const res = await fetch(HUB_MAP_URL, {
      redirect: "manual",
      headers: { accept: "application/vnd.github.raw", authorization: `Bearer ${token}`, "user-agent": "josh-edge-hub", "x-github-api-version": "2022-11-28" },
      signal: AbortSignal.timeout(LEDGER_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`upstream_${res.status}`);
    const body = await res.text();
    if (body.length > HUB_MAP_MAX_BYTES) throw new Error("too_large");
    const data = validateHubMap(JSON.parse(body));
    if (!data) throw new Error("bad_shape");
    // Also read as a whole: a name in one field and a birth date in another each look harmless alone. Then none of it is kept.
    if (checkObjectStoreSendPatientData(data).blocked) throw new Error("patient_check");
    next = { tried_at: at, read_at: at, error: null, data };
  } catch (e) {
    const code = e instanceof Error && /^(no_key|upstream_\d{3}|too_large|bad_shape|patient_check)$/.test(e.message) ? e.message : "read_failed";
    next = { tried_at: at, read_at: kept?.read_at ?? null, error: code, data: kept?.data ?? null };
  }
  try {
    await env.OAUTH_KV?.put(HUB_MAP_KEY, JSON.stringify(next));
  } catch {
    // The next hourly run tries again. The page shows when the map was last read.
  }
  return next;
}

/** GET /hub-api/system-map, hub host only, owner sign-in only. */
export async function handleHubMap(request: Request, env: Env, nowMs = Date.now()): Promise<Response> {
  const auth = await verifyOwnerHubAuth(request, env);
  if (auth instanceof Response) return auth;
  let kept = await readHubMap(env);
  const since = (v: string | null | undefined) => (v ? nowMs - Date.parse(v) : Infinity);
  if (since(kept?.read_at) > HUB_MAP_LATE_MS && since(kept?.tried_at) > RETRY_MS) kept = await refreshHubMap(env, nowMs);
  return jsonResponse(kept ?? { tried_at: null, read_at: null, error: "read_failed", data: null }, 200, { "cache-control": "no-store" });
}
