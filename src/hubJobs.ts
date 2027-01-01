/**
 * "All jobs" on the hub: one row per scheduled job, saying what it does, when it last ran and how that went.
 * Read-only. The evidence is joined from Paperclip issue JOSA-770 and cached in KV:
 *  1. The schedule directory documents a daily job writes (agents, projects, windows-m-z).
 *  2. `hub-jobs`, a private catalogue: plain names, purposes, and a dated reading for jobs the directory can't see.
 *     It is kept in Paperclip, never here, because this repository is public.
 *  3. `hub-jobs-readings` (the PC's) and `hub-jobs-claude`, optional and short: newer dated readings for catalogue
 *     jobs, so an update needn't rewrite the whole catalogue.
 *  4. The PC's daily reading of its own scheduled tasks, posted with the registry status and kept in KV.
 * Nothing is invented: a run that only started, or that no source has read, never shows as working.
 */
import type { Env } from "./types";
import { redactSecrets, resolveSecret } from "./security";
import { fetchTarget, readCappedText } from "./monitor";

export const JOBS_CACHE_KEY = "cache:hub-jobs:v1";
export const PC_JOBS_KEY = "hub:pc-jobs:v1";
const REFRESH_MS = 30 * 60 * 1000;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_JOBS = 600;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** The directory is written once a day, so two missed days means its readings are old. */
export const DIRECTORY_OLD_MS = 50 * HOUR;
export const CATALOGUE_KEY = "hub-jobs";
/** One document per writer, so the PC's daily reading and the weekly Claude one can't overwrite each other. */
export const READINGS_KEYS: readonly string[] = ["hub-jobs-readings", "hub-jobs-claude"];
const GUESS_NOTE = "What it does is read from its name, not confirmed";
const DIRECTORY_KEYS = ["agents", "projects", "windows-m-z"] as const;

/** ok: finished well. nothing: ran but did no work. unknown: no source recorded how it went. never: no run yet. */
export type JobResult = "ok" | "failed" | "nothing" | "running" | "unknown" | "never";
const RESULTS: readonly string[] = ["ok", "failed", "nothing", "running", "unknown", "never"];

export interface HubJob {
  id: string;
  name: string;
  what: string | null;
  where: string;
  when: string | null;
  /** ISO time of the last run, null when no source gives one. */
  last_run: string | null;
  result: JobResult;
  /** When this row's evidence was read. */
  checked: string | null;
  late: boolean;
  off: boolean;
  note: string | null;
}
export interface JobsCache { built_at: number; directory_at: number | null; catalogue_at: number | null; items: HubJob[]; errors: string[] }

interface DirectoryRow { id: string; name: string; where: string; schedule: string; result: JobResult; off: boolean; last: number | null; note: string | null }
interface CatalogueJob {
  id: string; name?: string; what?: string; where?: string; when?: string; task?: string;
  hide?: boolean; off?: boolean; last?: string; result?: JobResult; checked?: string; note?: string;
}

const isObj = (x: unknown): x is Record<string, unknown> => Boolean(x) && typeof x === "object" && !Array.isArray(x);
const clean = (v: unknown, max: number): string | null => {
  if (typeof v !== "string") return null;
  const t = redactSecrets(v.replace(/\\([_*|[\]])/g, "$1").replace(/\s+/g, " ").trim()).slice(0, max);
  return t || null;
};
const time = (v: unknown): number | null => {
  const n = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(n) ? n : null;
};
/** Directory times are Perth wall-clock times, "2026-12-31 09:40". */
const perthTime = (v: string): number | null => {
  const m = v.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})/);
  return m ? time(`${m[1]}T${m[2]}:00+08:00`) : null;
};

/** Reads one state cell. Only words that mean a finished good run count as ok. */
export function readState(state: string): { present: boolean; off: boolean; result: JobResult } {
  const parts = state.toLowerCase().split("·").map((p) => p.trim());
  if (parts.some((p) => p === "missing" || p.startsWith("missing "))) return { present: false, off: true, result: "unknown" };
  const off = parts.some((p) => p === "paused" || p === "disabled");
  const code = state.match(/Scheduler code (\w+)/i);
  let result: JobResult = "unknown";
  if (parts.some((p) => /^(failure|failed|error|timed_out|startup_failure)\b/.test(p)) || (code && code[1] !== "0")) result = "failed";
  else if (parts.some((p) => p === "skipped")) result = "nothing";
  else if (parts.some((p) => p === "in progress" || p === "running")) result = "running";
  else if (parts.some((p) => p === "not yet run" || p === "no last trigger recorded")) result = "never";
  else if (code || parts.some((p) => /^(success|succeeded|ok)\b/.test(p))) result = "ok";
  return { present: true, off, result };
}

/** Rows of a directory document: "| Source hash | Job | ..." tables. Unknown shapes give no rows. */
export function parseDirectory(body: string): { at: number | null; rows: DirectoryRow[] } {
  const at = perthTime(body.match(/\*\*(\d{4}-\d{2}-\d{2} \d{2}:\d{2}) Perth\*\*/)?.[1] ?? "");
  const rows: DirectoryRow[] = [];
  for (const line of body.split(/\r?\n/)) {
    if (!line.startsWith("| ")) continue;
    const cells = line.replace(/^\|/, "").replace(/\|\s*$/, "").split(/(?<!\\)\|/).map((c) => c.trim());
    const key = cells[0].match(/^(.+?) ([0-9a-f]{16})$/);
    if (!key || cells.length < 4) continue;
    const windows = key[1] === "Windows";
    const stateCell = windows ? `${cells[2]} · ${cells[3]}` : cells[3];
    const state = readState(stateCell);
    const name = clean(cells[1], 100);
    // Windows makes and removes its own SoftLanding promotion tasks; they aren't Josh's jobs.
    const windowsPromo = windows && /^SoftLanding/.test(name ?? "");
    if (!state.present || !name || windowsPromo || /^\[private detail withheld\]$/.test(name)) continue;
    const failed = stateCell.match(/(\d+) failed in last (\d+)/);
    const note = failed && Number(failed[1]) > 0 && state.result !== "failed" ? `Failed ${failed[1]} of its last ${failed[2]} runs` : null;
    rows.push({ id: key[2], name, where: windows ? "Your PC" : key[1], schedule: windows ? "" : cells[2].replace(/\\\*/g, "*"), result: state.result, off: state.off, last: windows ? null : perthTime(cells[4] ?? ""), note });
  }
  return { at, rows };
}

const DAYS = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"];
const every = (n: number, unit: string) => (n === 1 ? `Every ${unit}` : `Every ${n} ${unit}s`);
const clock = (mins: number) => {
  const h = Math.floor(mins / 60), m = mins % 60;
  return `${h % 12 || 12}${m ? ":" + String(m).padStart(2, "0") : ""} ${h < 12 ? "am" : "pm"}`;
};

/** A cron line in plain Perth words, or null when it is too unusual to say safely. */
export function cronWords(cron: string, offsetMins: number): string | null {
  const f = cron.trim().split(/\s+/);
  if (f.length !== 5) return null;
  const [mi, ho, dom, mon, dow] = f;
  if (dom === "*" && mon === "*" && dow === "*") {
    if (mi === "*" && ho === "*") return "Every minute";
    const step = mi.match(/^(?:\*|\d+-59)\/(\d+)$/);
    if (step && ho === "*") return every(Number(step[1]), "minute");
    if (/^\d+$/.test(mi) && ho === "*") return "Every hour";
    if (/^\d+,\d+$/.test(mi) && ho === "*") return "Twice an hour";
    const hours = ho.match(/^\*\/(\d+)$/);
    if (/^\d+$/.test(mi) && hours) return every(Number(hours[1]), "hour");
    if (/^\d+$/.test(mi) && /^\d+,\d+$/.test(ho)) return "Twice a day";
  }
  if (!/^\d+$/.test(mi) || !/^\d+$/.test(ho) || Number(mi) > 59 || Number(ho) > 23) return null;
  const local = Number(ho) * 60 + Number(mi) + offsetMins;
  const shift = Math.floor(local / 1440), at = clock(((local % 1440) + 1440) % 1440);
  if (dom === "*" && mon === "*" && dow === "*") return `Every day, ${at}`;
  if (dom === "*" && mon === "*" && /^[0-7]$/.test(dow)) return `${DAYS[(Number(dow) + shift + 7) % 7]}, ${at}`;
  if (dom === "*" && mon === "*" && dow === "1-5" && shift === 0) return `Weekdays, ${at}`;
  if (dow === "*" && mon === "*" && dom === "1" && shift === 0) return `The 1st of each month, ${at}`;
  return null;
}

export function scheduleWords(schedule: string): string | null {
  const s = schedule.trim();
  const zone = s.match(/^([\d*]\S* \S+ \S+ \S+ \S+)(?:\s+(UTC|Australia\/Perth|Etc\/GMT-8))?$/);
  if (zone) return cronWords(zone[1], zone[2] === "UTC" ? 480 : 0);
  const rule = s.match(/FREQ=(MINUTELY|HOURLY|DAILY|WEEKLY|MONTHLY)(?:;INTERVAL=(\d+))?/);
  if (rule) return /COUNT=1\b/.test(s) ? "Once" : every(Number(rule[2] ?? 1), { MINUTELY: "minute", HOURLY: "hour", DAILY: "day", WEEKLY: "week", MONTHLY: "month" }[rule[1]]!);
  if (/X-UNSCHEDULED|^BEGIN:VEVENT|^once\b/i.test(s)) return "Once";
  const plain = s.match(/^Map estimate · (.+?)(?: Australia\/Perth)?\.?$/)?.[1] ?? (/^(every|daily|weekly) /i.test(s) ? s : "");
  return plain && !/[;=]/.test(plain) ? clean(sameWords(plain[0].toUpperCase() + plain.slice(1)), 60) : null;
}

/** Schedulers word the same time differently ("Daily 07:30", "Every 10m"). One wording lets the page read and sort them. */
function sameWords(s: string): string {
  const step = s.match(/^Every (\d+)\s?(?:m|min|mins|minutes?)$/);
  if (step) return Number(step[1]) === 60 ? "Every hour" : every(Number(step[1]), "minute");
  const at = s.match(/^(Daily|Weekdays|First of month|(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)days?) (\d{1,2}):(\d{2})$/);
  if (!at || Number(at[2]) > 23 || Number(at[3]) > 59) return s;
  const day = at[1] === "Daily" ? "Every day" : at[1] === "First of month" ? "The 1st of each month" : at[1].replace(/day$/, "days");
  return `${day}, ${clock(Number(at[2]) * 60 + Number(at[3]))}`;
}

/** Longest usual gap between runs, from the plain words. Null when it can't be told, and then nothing is called late. */
export function usualGapMs(when: string | null): number | null {
  if (!when) return null;
  const w = when.toLowerCase();
  if (/^once/.test(w)) return null;
  const n = w.match(/every (\d+) (minute|hour|day|week|month)/);
  const unit = { minute: 60_000, hour: HOUR, day: DAY, week: 7 * DAY, month: 31 * DAY } as const;
  if (n) return Number(n[1]) * unit[n[2] as keyof typeof unit];
  if (/year|quarter/.test(w)) return null;
  if (/month|1st/.test(w)) return 31 * DAY;
  if (/week(?!day)|sunday|monday|tuesday|wednesday|thursday|friday|saturday/.test(w)) return 7 * DAY;
  if (/weekday/.test(w)) return 3 * DAY;
  if (/every minute|every hour|an hour/.test(w)) return HOUR;
  return /day|daily/.test(w) ? DAY : null;
}

const taskId = (task: string) => `pc-${task.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`.slice(0, 80);

/** The PC's posted task list as a readings document. Names become catalogue IDs, so no task name is stored. Bad rows are left out. */
export function pcReadings(raw: unknown, now: number): { version: 1; checked: string; jobs: { id: string; last?: string; result: JobResult; off: boolean }[] } | null {
  if (!Array.isArray(raw) || raw.length > MAX_JOBS) return null;
  const jobs = raw.flatMap((r) => {
    if (!isObj(r) || typeof r.task !== "string" || r.task.length > 200 || typeof r.off !== "boolean") return [];
    if (typeof r.result !== "string" || !["ok", "failed", "running", "never"].includes(r.result)) return [];
    const last = time(r.last);
    if (last !== null && last > now + HOUR) return [];
    return [{ id: taskId(r.task), ...(last === null ? {} : { last: new Date(last).toISOString() }), result: r.result as JobResult, off: r.off }];
  });
  return jobs.length ? { version: 1, checked: new Date(now).toISOString(), jobs } : null;
}

export function parseCatalogue(body: string): { at: number | null; jobs: CatalogueJob[] } | null {
  const block = body.match(/```json\s*([\s\S]*?)```/)?.[1] ?? body;
  let v: unknown;
  try { v = JSON.parse(block); } catch { return null; }
  if (!isObj(v) || v.version !== 1 || !Array.isArray(v.jobs)) return null;
  const seen = new Set<string>();
  const jobs = v.jobs.flatMap((j): CatalogueJob[] => {
    if (!isObj(j)) return [];
    // A Windows task may give only its task name; a purpose guessed from a name says so.
    const task = typeof j.task === "string" ? j.task : null;
    const id = typeof j.id === "string" ? j.id : task ? taskId(task) : "";
    if (!/^[a-z0-9][a-z0-9_-]{2,79}$/.test(id) || seen.has(id)) return [];
    seen.add(id);
    return [{ ...(task ? { where: "Your PC" } : {}), ...(j.guess === true ? { note: GUESS_NOTE } : {}), ...j, id } as CatalogueJob];
  });
  return { at: time(v.checked), jobs };
}

/**
 * Lays the short readings document over the catalogue. An older reading changes nothing. An ID the catalogue lacks is
 * ignored, unless its row says what the job is (name and what): then it is listed as a job of its own.
 */
export function withReadings(catalogue: ReturnType<typeof parseCatalogue>, readings: ReturnType<typeof parseCatalogue>): ReturnType<typeof parseCatalogue> {
  if (!catalogue || !readings) return catalogue;
  const byId = new Map(readings.jobs.map((j) => [j.id, j]));
  const known = new Set(catalogue.jobs.flatMap((j) => (typeof j.task === "string" ? [j.id, taskId(j.task)] : [j.id])));
  const added = readings.jobs.filter((j) => !known.has(j.id) && clean(j.name, 100) !== null && clean(j.what, 160) !== null)
    .map((j) => ({ ...j, checked: j.checked ?? (readings.at === null ? undefined : new Date(readings.at).toISOString()) }));
  return {
    at: catalogue.at,
    jobs: [...catalogue.jobs.map((j) => {
      const r = byId.get(j.id) ?? (typeof j.task === "string" ? byId.get(taskId(j.task)) : undefined);
      const at = time(r?.checked) ?? readings.at;
      if (!r || at === null || at <= (time(j.checked) ?? catalogue.at ?? 0)) return j;
      // Proof of an earlier good run says nothing about a later bad one.
      const note = r.result !== "ok" && typeof j.note === "string" && j.note.startsWith("Proof: ") ? undefined : j.note;
      return { ...j, when: r.when ?? j.when, last: r.last ?? j.last, result: r.result, off: r.off ?? j.off, note: r.note ?? note, checked: new Date(at).toISOString() };
    }), ...added],
  };
}

/** One list: every directory row, described by the catalogue, plus catalogue jobs the directory doesn't carry. */
export function joinJobs(directories: { at: number | null; rows: DirectoryRow[] }[], catalogue: ReturnType<typeof parseCatalogue>): HubJob[] {
  const jobs = catalogue?.jobs ?? [];
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const byTask = new Map(jobs.flatMap((j) => (typeof j.task === "string" ? [[j.task.toLowerCase(), j] as const] : [])));
  const used = new Set<string>();
  const out: HubJob[] = [];
  const add = (c: CatalogueJob | undefined, row: DirectoryRow | undefined, at: number | null) => {
    if (c) used.add(c.id);
    if (c?.hide === true) return;
    const ownAt = time(c?.checked) ?? catalogue?.at ?? null;
    const own = c && typeof c.result === "string" && RESULTS.includes(c.result) ? c.result : null;
    // The newer reading wins, so a dated catalogue reading fills in until the directory catches up.
    const ownLast = time(c?.last);
    // A reading about a later run beats a newer directory that only knows an older run.
    const laterRun = ownLast !== null && row !== undefined && row.last !== null && ownLast > row.last;
    const useOwn = !row || (own !== null && ownAt !== null && (at === null || ownAt > at || laterRun));
    const checked = useOwn ? ownAt : at;
    const last = useOwn ? time(c?.last) ?? row?.last ?? null : row!.last;
    const when = clean(c?.when, 60) ?? (row ? scheduleWords(row.schedule) : null);
    // Switching a job off or on is a dated reading too, even when the catalogue gives no result with it.
    const ownNewer = !row || (ownAt !== null && (at === null || ownAt > at));
    const off = ownNewer && typeof c?.off === "boolean" ? c.off : row?.off ?? c?.off === true;
    const gap = usualGapMs(when);
    out.push({
      id: c?.id ?? row!.id,
      name: clean(c?.name, 100) ?? row?.name ?? c!.id,
      what: clean(c?.what, 160),
      where: clean(c?.where, 40) ?? row?.where ?? "Not recorded",
      when,
      last_run: last === null ? null : new Date(last).toISOString(),
      result: useOwn ? own ?? "unknown" : row!.result,
      checked: checked === null ? null : new Date(checked).toISOString(),
      late: !off && gap !== null && last !== null && checked !== null && checked - last > gap * 2 + HOUR,
      off,
      note: clean(c?.note, 160) ?? row?.note ?? null,
    });
  };
  for (const d of directories) for (const row of d.rows) add(byId.get(row.id) ?? byTask.get(row.name.toLowerCase()), row, d.at);
  for (const j of jobs) if (!used.has(j.id)) add(j, undefined, null);
  return out.slice(0, MAX_JOBS);
}

export async function buildJobs(env: Env, now = Date.now()): Promise<JobsCache> {
  const base = env.PAPERCLIP_PUBLIC_URL?.replace(/\/+$/, "");
  const issue = env.PAPERCLIP_SPEND_HUB_ISSUE_ID?.trim();
  const key = base && issue ? await resolveSecret(env.PAPERCLIP_API_KEY, env.SS_PAPERCLIP_API_KEY) : null;
  if (!base || !issue || !key) return { built_at: now, directory_at: null, catalogue_at: null, items: [], errors: ["not configured"] };
  const errors: string[] = [];
  const read = async (doc: string): Promise<string | null> => {
    try {
      const r = await fetchTarget("paperclip-hub", `${base}/api/issues/${encodeURIComponent(issue)}/documents/${doc}`, {
        method: "GET", redirect: "manual", headers: { authorization: `Bearer ${key}`, accept: "application/json" }, signal: AbortSignal.timeout(20_000),
      }, env);
      if (r.status === 404 && READINGS_KEYS.includes(doc)) { await r.body?.cancel?.().catch(() => {}); return null; }
      if (!r.ok) { await r.body?.cancel?.().catch(() => {}); errors.push(`${doc}: HTTP ${r.status}`); return null; }
      const text = await readCappedText(r, MAX_BODY_BYTES);
      const v: unknown = text === null ? null : JSON.parse(text);
      if (!isObj(v) || v.key !== doc || typeof v.body !== "string") { errors.push(`${doc}: unreadable`); return null; }
      return v.body;
    } catch { errors.push(`${doc}: read failed`); return null; }
  };
  const [catalogueBody, readingBodies, bodies] = await Promise.all([
    read(CATALOGUE_KEY), Promise.all(READINGS_KEYS.map(read)), Promise.all(DIRECTORY_KEYS.map(read)),
  ]);
  const directories = bodies.flatMap((b, i) => {
    if (b === null) return [];
    const d = parseDirectory(b);
    if (!d.rows.length || d.at === null) { errors.push(`${DIRECTORY_KEYS[i]}: no rows`); return []; }
    return [d];
  });
  const described = catalogueBody === null ? null : parseCatalogue(catalogueBody);
  if (catalogueBody !== null && !described) errors.push(`${CATALOGUE_KEY}: unreadable`);
  let catalogue = described;
  readingBodies.forEach((b, i) => {
    const readings = b === null ? null : parseCatalogue(b);
    if (b !== null && !readings) errors.push(`${READINGS_KEYS[i]}: unreadable`);
    catalogue = withReadings(catalogue, readings);
  });
  const pc = await env.OAUTH_KV?.get(PC_JOBS_KEY).catch(() => { errors.push("pc jobs: read failed"); return null; });
  if (pc) catalogue = withReadings(catalogue, parseCatalogue(pc));
  return {
    built_at: now,
    directory_at: directories.length ? Math.min(...directories.map((d) => d.at!)) : null,
    catalogue_at: catalogue?.at ?? null,
    items: joinJobs(directories, catalogue),
    errors,
  };
}

async function readCache(env: Env): Promise<JobsCache | null> {
  try {
    const c = await env.OAUTH_KV?.get<JobsCache>(JOBS_CACHE_KEY, "json");
    return c && typeof c.built_at === "number" && Array.isArray(c.items) && Array.isArray(c.errors) ? c : null;
  } catch { return null; }
}

/** Cron hook, at most every 30 minutes. A partly failed read never replaces a fuller copy; it only records the fault. */
export async function refreshJobsIfDue(env: Env, now = Date.now()): Promise<"skipped" | "fresh" | "refreshed" | "kept"> {
  if (!env.OAUTH_KV || !env.PAPERCLIP_PUBLIC_URL || !env.PAPERCLIP_SPEND_HUB_ISSUE_ID) return "skipped";
  const current = await readCache(env);
  if (current && now - current.built_at < REFRESH_MS) return "fresh";
  const next = await buildJobs(env, now);
  const keep = next.errors.length > 0 && current !== null && current.items.length > 0;
  await env.OAUTH_KV.put(JOBS_CACHE_KEY, JSON.stringify(keep ? { ...current, built_at: now, errors: next.errors } : next));
  return keep ? "kept" : "refreshed";
}

export interface JobsView {
  known: boolean;
  as_of: string | null;
  /** True when the daily directory hasn't been rewritten for two days: its results are then old, not current. */
  old: boolean;
  items: HubJob[];
  counts: { working: number; attention: number; unknown: number; off: number };
  error?: string;
}

/** A good reading stops being proof once the job should have run twice since and nobody has looked again. */
function aged(j: HubJob, now: number): HubJob {
  if (j.off || (j.result !== "ok" && j.result !== "running")) return j;
  const checked = time(j.checked) ?? 0, gap = usualGapMs(j.when) ?? 0;
  if (now - checked <= DIRECTORY_OLD_MS || now - (time(j.last_run) ?? checked) <= gap * 2 + HOUR) return j;
  return { ...j, result: "unknown", note: j.note ? `${j.note}. Nothing has read it since` : "Nothing has read it since" };
}

export async function jobsForHub(env: Env, now = Date.now()): Promise<JobsView> {
  const c = await readCache(env);
  const counts = { working: 0, attention: 0, unknown: 0, off: 0 };
  if (!c || !c.items.length) return { known: false, as_of: null, old: false, items: [], counts, error: c?.errors[0] ?? "no list read yet" };
  const items = c.items.map((j) => aged(j, now));
  for (const j of items) {
    if (j.off) counts.off++;
    else if (j.result === "failed" || j.result === "nothing" || j.late) counts.attention++;
    else if (j.result === "ok" || (j.result === "running" && j.when === "Always on")) counts.working++; // a timed run still going isn't a good run yet
    else counts.unknown++;
  }
  return {
    known: true,
    as_of: c.directory_at === null ? null : new Date(c.directory_at).toISOString(),
    old: c.directory_at === null || now - c.directory_at > DIRECTORY_OLD_MS,
    items,
    counts,
    ...(c.errors.length ? { error: c.errors[0] } : {}),
  };
}
