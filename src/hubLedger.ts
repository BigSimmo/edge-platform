/**
 * Hub "Ledger" view: a read-only window on the system work ledger (views/ledger.json in the private BigSimmo/system-ledger repo,
 * branch ledger-data; main until that branch exists).
 * Fetched from the GitHub contents API, validated defensively, cached about 10 minutes in OAUTH_KV.
 * A missing branch/file (404) is a calm "not published yet" state, never an error. Nothing is written back.
 * Token: dedicated read-only GitHub token for BigSimmo/system-ledger held on Cloudflare (GITHUB_LEDGER_READ_TOKEN or
 * Secrets Store SS_GITHUB_LEDGER_READ_TOKEN); no rules-token fallback (rules token cannot read system-ledger). Unset = no Authorization header.
 */
import type { Env } from "./types";
import { checkStoreSendPatientData, redactSecrets, resolveSecret } from "./security";

export const LEDGER_URL = "https://api.github.com/repos/BigSimmo/system-ledger/contents/views/ledger.json?ref=ledger-data";
/** Where the daily job wrote before it moved to ledger-data. Read only while that branch does not exist yet (404). */
export const LEDGER_FALLBACK_URL = "https://api.github.com/repos/BigSimmo/system-ledger/contents/views/ledger.json?ref=main";
export const LEDGER_CACHE_KEY = "hub-ledger:v1";
export const LEDGER_CACHE_TTL_MS = 10 * 60 * 1000;
export const LEDGER_FETCH_TIMEOUT_MS = 8_000;
export const LEDGER_MAX_BODY_BYTES = 512 * 1024;
export const LEDGER_MAX_AGENTS = 100;
export const LEDGER_MAX_UNREGISTERED = 100;
export const LEDGER_MAX_RECENT = 40;
export const LEDGER_NOT_PUBLISHED_MESSAGE = "Ledger not reachable yet: needs a read key for the system-ledger repo (refreshed daily at 07:00 AWST)";

export interface LedgerAgent { id: string; status: string; lastWork: string | null; n7: number; n30: number; quiet: boolean }
export interface LedgerRecent { kind: string | null; date: string; agent: string; where: string; ref: string; refUrl: string | null; title: string }
export interface LedgerData {
  generatedAt: string | null;
  counts: { total: number; pr: number; push: number; backup: number; edit: number; task: number };
  agents: LedgerAgent[];
  unregistered: string[];
  recent: LedgerRecent[];
}
export type LedgerView =
  | { state: "ok"; fetched_at: string; stale?: true; data: LedgerData }
  | { state: "not_published"; message: string; fetched_at: string }
  | { state: "error"; message: string; fetched_at: string };

export async function readLedgerToken(env: Env): Promise<string> {
  const own = await resolveSecret(env.GITHUB_LEDGER_READ_TOKEN, env.SS_GITHUB_LEDGER_READ_TOKEN);
  return own;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown, max: number): string => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) : "");
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(Math.floor(v), 1_000_000) : 0);
const dateOrNull = (v: unknown): string | null => {
  const s = str(v, 40);
  return s && !Number.isNaN(Date.parse(s)) ? s : null;
};

/** https URL (no credentials) as-is, or owner/repo#N as a GitHub pull link. Anything else is shown as text only. */
export function refToUrl(ref: string, where: string): string | null {
  if (!ref) return null;
  if (/^https:\/\//i.test(ref)) {
    try {
      const u = new URL(ref);
      if (u.protocol === "https:" && !u.username && !u.password) return u.toString().slice(0, 300);
    } catch {
      return null;
    }
    return null;
  }
  const full = /^([A-Za-z0-9_.-]{1,60}\/[A-Za-z0-9_.-]{1,100})#(\d{1,7})$/.exec(ref);
  if (full) return `https://github.com/${full[1]}/pull/${full[2]}`;
  const bare = /^(?:PR\s*)?#?(\d{1,7})$/i.exec(ref);
  if (bare && /^[A-Za-z0-9_.-]{1,100}(\/[A-Za-z0-9_.-]{1,100})?$/.test(where)) {
    const repo = where.includes("/") ? where : `BigSimmo/${where}`;
    return `https://github.com/${repo}/pull/${bare[1]}`;
  }
  return null;
}

/** Defensive shape check: bad rows are dropped, strings bounded, arrays capped. Returns null when the document is not an object. */
/** Same guards as the change feed (hubChanges safeText): drop text a patient-data check blocks, redact secrets, re-check. */
export function guardText(text: string, fallback: string): string {
  if (!text) return text;
  if (checkStoreSendPatientData(text).blocked) return fallback;
  const redacted = redactSecrets(text);
  if (checkStoreSendPatientData(redacted).blocked) return fallback;
  return redacted;
}

export function validateLedger(raw: unknown): LedgerData | null {
  if (!isObj(raw)) return null;
  const c = isObj(raw.counts) ? raw.counts : {};
  const agents: LedgerAgent[] = [];
  for (const a of Array.isArray(raw.agents) ? raw.agents : []) {
    if (agents.length >= LEDGER_MAX_AGENTS) break;
    if (!isObj(a)) continue;
    const id = guardText(str(a.id, 80), "");
    if (!id) continue;
    const n7 = num(a.n7);
    agents.push({ id, status: guardText(str(a.status, 40), "") || "unknown", lastWork: dateOrNull(a.lastWork), n7, n30: num(a.n30), quiet: n7 === 0 });
  }
  const unregistered = (Array.isArray(raw.unregistered) ? raw.unregistered : [])
    .map((u) => guardText(str(isObj(u) ? u.id ?? u.name : u, 80), ""))
    .filter(Boolean)
    .slice(0, LEDGER_MAX_UNREGISTERED);
  const recent: LedgerRecent[] = [];
  for (const r of Array.isArray(raw.recent) ? raw.recent : []) {
    if (recent.length >= LEDGER_MAX_RECENT) break;
    if (!isObj(r)) continue;
    const title = guardText(str(r.title, 200), "(text withheld)");
    const agent = guardText(str(r.agent, 80), "");
    const date = dateOrNull(r.date);
    if (!title || !agent || !date) continue;
    const where = guardText(str(r.where, 100), "");
    const ref = guardText(str(r.ref, 300), "");
    recent.push({ kind: guardText(str(r.kind, 40), "") || null, date, agent, where, ref, refUrl: refToUrl(ref, where), title });
  }
  return {
    generatedAt: dateOrNull(raw.generatedAt),
    counts: { total: num(c.total), pr: num(c.pr), push: num(c.push), backup: num(c.backup), edit: num(c.edit), task: num(c.task) },
    agents,
    unregistered,
    recent,
  };
}

async function readCache(env: Env): Promise<{ at: number; view: LedgerView } | null> {
  if (!env.OAUTH_KV) return null;
  try {
    const raw = await env.OAUTH_KV.get(LEDGER_CACHE_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw) as { at?: unknown; view?: LedgerView };
    if (typeof p.at !== "number" || !p.view || (p.view.state !== "ok" && p.view.state !== "not_published")) return null;
    return { at: p.at, view: p.view };
  } catch {
    return null;
  }
}

async function writeCache(env: Env, at: number, view: LedgerView): Promise<void> {
  if (!env.OAUTH_KV) return;
  try {
    await env.OAUTH_KV.put(LEDGER_CACHE_KEY, JSON.stringify({ at, view }), { expirationTtl: 24 * 3600 });
  } catch {
    // Cache is best effort.
  }
}

/** Never throws and never needs a 5xx: every outcome is a LedgerView. */
export async function loadLedger(env: Env, nowMs = Date.now()): Promise<LedgerView> {
  const nowIso = new Date(nowMs).toISOString();
  const cached = await readCache(env);
  if (cached && nowMs - cached.at >= 0 && nowMs - cached.at < LEDGER_CACHE_TTL_MS) return cached.view;
  try {
    const token = await readLedgerToken(env);
    const headers: Record<string, string> = {
      accept: "application/vnd.github.raw",
      "user-agent": "josh-edge-hub",
      "x-github-api-version": "2022-11-28",
    };
    if (token) headers.authorization = `Bearer ${token}`;
    const signal = AbortSignal.timeout(LEDGER_FETCH_TIMEOUT_MS);
    let res = await fetch(LEDGER_URL, { headers, signal });
    if (res.status === 404) res = await fetch(LEDGER_FALLBACK_URL, { headers, signal });
    if (res.status === 404) {
      const view: LedgerView = { state: "not_published", message: LEDGER_NOT_PUBLISHED_MESSAGE, fetched_at: nowIso };
      await writeCache(env, nowMs, view);
      return view;
    }
    if (!res.ok) throw new Error(`upstream_${res.status}`);
    const text = await res.text();
    if (text.length > LEDGER_MAX_BODY_BYTES) throw new Error("too_large");
    const data = validateLedger(JSON.parse(text));
    if (!data) throw new Error("bad_shape");
    const view: LedgerView = { state: "ok", fetched_at: nowIso, data };
    await writeCache(env, nowMs, view);
    return view;
  } catch (e) {
    const code = e instanceof Error && /^(upstream_\d+|too_large|bad_shape)$/.test(e.message) ? e.message : "fetch_failed";
    if (cached && cached.view.state === "ok") return { ...cached.view, stale: true };
    return { state: "error", message: `Ledger could not be read (${code}). Try again in a few minutes.`, fetched_at: nowIso };
  }
}
