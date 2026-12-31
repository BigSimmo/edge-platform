import { libraryIsCorrected } from "./libraryHides";
import { checkStoreSendPatientData } from "./security";
import type { Env } from "./types";

/**
 * Where the library build is up to, for the owner's own page. The record holds dated counts and plain status lines, never
 * a passage. It is written by hand to the private store, so nothing here is trusted: one bad field refuses the whole
 * record. "Signed off" never comes from the record: only the corrected library's own marker for the index in use says so.
 */
export const LIBRARY_STATE_PATH = "/hub-api/library-state";
export const LIBRARY_STATE_KEY = "hub:library:state:v1";
export const LIBRARY_STATE_MAX_CHARS = 64_000;

const STEP_STATES = ["done", "now", "next"];
/** Rows of plain text for the section's other tabs, with how many cells each row has. */
const LISTS = { journey: 5, improvements: 5, health: 7, tests: 5 } as const;

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

function stateWords(v: unknown, max: number, canBeEmpty = false): string {
  if (typeof v !== "string" || v.length > max || (!canBeEmpty && !v.trim())) throw new Error("bad_text");
  return v;
}

function stateTime(v: unknown, nowMs: number): string {
  const ms = typeof v === "string" && /^\d{4}-\d\d-\d\dT.*(Z|[+-]\d\d:\d\d)$/.test(v) ? Date.parse(v) : NaN;
  // A few minutes ahead is clock drift. More is a mistake, and would look fresh for ever.
  if (!Number.isFinite(ms) || ms > nowMs + 5 * 60_000) throw new Error("bad_time");
  return new Date(ms).toISOString();
}

function stateRows(v: unknown, max: number): Json[] {
  if (!Array.isArray(v) || v.length > max || !v.every(isRecord)) throw new Error("bad_rows");
  return v;
}

export function readLibraryState(raw: string, nowMs: number) {
  if (raw.length > LIBRARY_STATE_MAX_CHARS) throw new Error("too_large");
  const v: unknown = JSON.parse(raw);
  if (!isRecord(v) || v.v !== 1 || !isRecord(v.online) || !isCount(v.online.documents) || !isCount(v.online.passages)) throw new Error("bad_record");
  const lists = v.lists === undefined ? {} : v.lists;
  if (!isRecord(lists)) throw new Error("bad_lists");
  const out = {
    as_at: stateTime(v.as_at, nowMs),
    online: { documents: v.online.documents, passages: v.online.passages, read_at: stateTime(v.online.read_at, nowMs) },
    steps: stateRows(v.steps, 20).map((s) => {
      if (!STEP_STATES.includes(s.state as string)) throw new Error("bad_step");
      return { name: stateWords(s.name, 80), state: s.state as string, detail: stateWords(s.detail, 300, true) };
    }),
    waiting: stateRows(v.waiting, 20).map((w) => ({ name: stateWords(w.name, 120), detail: stateWords(w.detail, 300, true) })),
    lists: Object.fromEntries(Object.entries(LISTS).flatMap(([name, cells]) => {
      const list = lists[name];
      if (list === undefined) return [];
      if (!Array.isArray(list) || list.length > 60) throw new Error("bad_list");
      return [[name, list.map((row) => {
        if (!Array.isArray(row) || row.length !== cells) throw new Error("bad_list_row");
        return row.map((cell) => stateWords(cell, 400, true));
      })]];
    })),
  };
  if (checkStoreSendPatientData(JSON.stringify(out)).blocked) throw new Error("patient_data");
  return out;
}

export async function libraryState(env: Env, nowMs: number, limitMs: number) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), limitMs); });
  try {
    const [signed, raw] = await Promise.all([
      Promise.race([libraryIsCorrected(env), late]),
      Promise.race([Promise.resolve(env.OAUTH_KV?.get(LIBRARY_STATE_KEY)).catch(() => null), late]),
    ]);
    const signed_off = signed === true;
    if (!raw) return { state: "unavailable", signed_off };
    try {
      return { state: "ok", signed_off, ...readLibraryState(raw, nowMs) };
    } catch {
      return { state: "unavailable", signed_off };
    }
  } finally {
    clearTimeout(timer);
  }
}
