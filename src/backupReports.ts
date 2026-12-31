// One alert when a backup is missed (Josh, 31 Dec 2026). The Paperclip, Hermes Cloud and hub copies are checked directly
// in paperclipBackups.ts; this covers the ones in backupList.ts. All of them run in the 9 am job, so none come at night.
import { REPORTED_BACKUPS } from "./backupList";
import { backupToldKey } from "./checkinMemory";
import { listCheckins } from "./hub";
import { sendTelegramAlert } from "./monitor";
import type { Env } from "./types";

const days = (ageMin: number | null) => {
  if (ageMin === null) return "at an unknown time";
  const d = Math.floor(ageMin / 1440);
  return d < 1 ? "in the last day" : d === 1 ? "a day ago" : `${d} days ago`;
};

export async function checkReportedBackups(env: Env, nowMs = Date.now()): Promise<string[]> {
  if (!env.OAUTH_KV) throw new Error("backup alert state is unavailable");
  const rows = await listCheckins(env, nowMs);
  if (rows === null) throw new Error("backup check-ins are unavailable");
  const kv = env.OAUTH_KV;
  const ids = Object.keys(REPORTED_BACKUPS);
  const marks = await Promise.all(ids.map((id) => kv.get(backupToldKey(id))));
  const told = new Set(ids.filter((_, i) => marks[i] !== null));
  const missed = rows.filter((r) => Object.hasOwn(REPORTED_BACKUPS, r.agent) && (r.observed === "fail" || r.observed === "stale"));
  const fresh = missed.filter((r) => !told.has(r.agent));
  let sent = fresh.length === 0;
  if (!sent) {
    const lines = fresh.map((r) => `${REPORTED_BACKUPS[r.agent].name}: ${r.observed === "fail" ? "the last run failed" : "no new copy"}, last heard from ${days(r.age_min)}.`);
    sent = await sendTelegramAlert(env, `RED: Backup missed. ${lines.join(" ")}`, { category: "failed_backup", nowMs });
  }
  // A miss that couldn't be sent stays unmarked, so the next run tries again. A good copy clears its mark for next time.
  if (sent) await Promise.all(fresh.map((r) => kv.put(backupToldKey(r.agent), new Date(nowMs).toISOString())));
  await Promise.all([...told].filter((id) => !missed.some((r) => r.agent === id)).map((id) => kv.delete(backupToldKey(id))));
  return sent ? fresh.map((r) => r.agent) : [];
}
