#!/usr/bin/env node
// B11 gate (JOSA-1020): the hub's Needs-you list must match Paperclip's open tasks assigned to josh, exactly.
// Run daily; the gate passes after 3 consecutive days of [PROOF] ... MATCH.
// Env: HUB_URL (default https://edge.joshsimpson.me), EDGE_HUB_TOKEN, PAPERCLIP_URL, PAPERCLIP_API_KEY, PAPERCLIP_COMPANY_ID.
// Prints identifiers only (never titles). Exit 0 = match, 1 = mismatch, 2 = could not read a side.
//
// Optional: --ledger <file> appends today's result (Perth day, result, count; no ids or titles) to a JSON-lines
// file and prints the streak of consecutive MATCH days. A day counts by its LAST run (the hub cache refreshes
// every 10 min, so a re-run after a one-off MISMATCH is allowed). A missing day, or a day whose last run was
// not MATCH, breaks the streak. The exit code is still today's own result; the streak line is extra.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const GATE_DAYS = 3;
const RESULTS = new Set(["MATCH", "MISMATCH", "UNKNOWN", "ERROR", "SKIPPED"]);
const CLOSED = new Set(["done", "cancelled"]);
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** True only for a real calendar date written as a YYYY-MM-DD string (fail closed on any other type or impossible date). */
function validDay(day) {
  if (typeof day !== "string" || !DAY_RE.test(day)) return false;
  const d = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === day;
}

/** YYYY-MM-DD in Australia/Perth for the given time. */
export function perthDay(ms) {
  return new Date(ms).toLocaleDateString("en-CA", { timeZone: "Australia/Perth" });
}

/**
 * Parse a JSON-lines ledger. A malformed record is kept as a `{ malformed: true }` marker in file order: its day is
 * unknown, so parityStreak treats it as a break in the usable history (earlier entries stop counting).
 */
export function readLedger(text) {
  const out = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      // typeof check first: DAY_RE.test() coerces, so an array like ["2026-12-19"] would otherwise pass as a day string.
      if (e && validDay(e.day) && typeof e.result === "string" && RESULTS.has(e.result)) out.push({ day: e.day, result: e.result });
      else out.push({ malformed: true });
    } catch {
      out.push({ malformed: true });
    }
  }
  return out;
}

function prevDay(day) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

/**
 * Pure: consecutive MATCH days ending on `today` (entries in file order; each day's last entry decides it).
 * A `{ malformed: true }` entry discards everything before it.
 * Returns 0 when today has no entry or today's last entry is not MATCH.
 */
export function parityStreak(entries, today) {
  const last = new Map();
  for (const e of entries) {
    if (e.malformed) last.clear(); // unreadable record: earlier history can no longer be trusted
    else last.set(e.day, e.result);
  }
  let n = 0;
  for (let day = today; last.get(day) === "MATCH"; day = prevDay(day)) n++;
  return n;
}

export function streakLine(streak) {
  const days = `${streak} consecutive MATCH day${streak === 1 ? "" : "s"}`;
  return streak >= GATE_DAYS
    ? `[PROOF] needs-you-parity streak: ${days}: GATE PASS`
    : `[PROOF] needs-you-parity streak: ${days} (gate needs ${GATE_DAYS})`;
}

export function parseArgs(argv) {
  const out = { ledger: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--ledger") {
      const v = argv[++i];
      if (!v || v.startsWith("--")) throw new Error("--ledger needs a file path");
      out.ledger = v;
    } else throw new Error(`unknown argument ${argv[i]}`);
  }
  return out;
}

/** Append today's result to the ledger and print the streak line. */
export function recordAndReport(ledger, result, count, nowMs = Date.now(), log = console.log) {
  const day = perthDay(nowMs);
  const prior = existsSync(ledger) ? readLedger(readFileSync(ledger, "utf8")) : [];
  appendFileSync(ledger, `${JSON.stringify({ day, result, count: Number.isFinite(count) ? count : null, at: new Date(nowMs).toISOString() })}\n`);
  const streak = parityStreak([...prior, { day, result }], day);
  log(streakLine(streak));
  return streak;
}

async function json(url, token) {
  const r = await fetch(url, { headers: { authorization: `Bearer ${token}`, accept: "application/json" }, redirect: "manual" });
  if (!r.ok) throw new Error(`${new URL(url).host} HTTP ${r.status}`);
  return r.json();
}
const rows = (v) => (Array.isArray(v) ? v : v?.issues ?? v?.items ?? v?.data ?? []);

async function check(env) {
  const need = ["EDGE_HUB_TOKEN", "PAPERCLIP_URL", "PAPERCLIP_API_KEY", "PAPERCLIP_COMPANY_ID"].filter((k) => !env[k]);
  if (need.length) return { code: 2, result: "SKIPPED", line: `[PROOF] needs-you-parity: SKIPPED (missing ${need.join(", ")})` };
  const hub = (env.HUB_URL || "https://edge.joshsimpson.me").replace(/\/+$/, "");
  const pc = env.PAPERCLIP_URL.replace(/\/+$/, "");
  try {
    const want = new Set();
    let ended = false;
    for (let page = 0; page < 40; page++) {
      const list = rows(await json(`${pc}/api/companies/${encodeURIComponent(env.PAPERCLIP_COMPANY_ID)}/issues?limit=500&offset=${page * 500}`, env.PAPERCLIP_API_KEY));
      let fresh = 0;
      for (const i of list) {
        const ref = i.identifier || i.id;
        if (want.has(ref)) continue;
        fresh++;
        if (i.assigneeUserId && !CLOSED.has(i.status)) want.add(ref);
      }
      if (!list.length || !fresh) { ended = true; break; }
    }
    if (!ended) throw new Error("Paperclip list longer than 20000 issues; not checked");
    const s = await json(`${hub}/hub-api/summary`, env.EDGE_HUB_TOKEN);
    const w = s?.needs_you?.waiting;
    if (!w || w.known !== true) return { code: 2, result: "UNKNOWN", line: "[PROOF] needs-you-parity: UNKNOWN (hub cannot read Paperclip assignments)" };
    const got = new Set(w.ids);
    const missing = [...want].filter((x) => !got.has(x)).sort();
    const extra = [...got].filter((x) => !want.has(x)).sort();
    const day = new Date().toLocaleDateString("en-AU", { timeZone: "Australia/Perth" });
    if (!missing.length && !extra.length && w.count === want.size) {
      return { code: 0, result: "MATCH", count: want.size, line: `[PROOF] needs-you-parity ${day}: MATCH ${want.size} tasks (${[...want].sort().join(" ")})` };
    }
    // The hub cache refreshes every 10 min, so a task changed in that window can differ once: re-run before calling it a fail.
    return { code: 1, result: "MISMATCH", count: want.size, line: `[PROOF] needs-you-parity ${day}: MISMATCH paperclip=${want.size} hub=${w.count} missing=[${missing.join(" ")}] extra=[${extra.join(" ")}]` };
  } catch (e) {
    return { code: 2, result: "ERROR", line: `[PROOF] needs-you-parity: ERROR ${String(e?.message || e).slice(0, 120)}` };
  }
}

async function main() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); } catch (e) {
    console.log(`[PROOF] needs-you-parity: ERROR ${String(e?.message || e)}`);
    process.exit(2);
  }
  const r = await check(process.env);
  console.log(r.line);
  if (args.ledger) {
    try { recordAndReport(args.ledger, r.result, r.count); } catch (e) {
      console.log(`[PROOF] needs-you-parity streak: ERROR ledger ${String(e?.message || e).slice(0, 120)}`);
    }
  }
  process.exit(r.code);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
