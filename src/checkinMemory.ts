import type { Env } from "./types";
import { reportedBackupLimitMs } from "./backupList";

/** OAUTH_KV: when the PC last confirmed OpenClaw Cloud healthy (monitor.ts). */
export const OPENCLAW_LAST_GOOD_KEY = "openclaw-cloud:last-good";
/** OAUTH_KV: backups already told about as missed, so each miss is told once (backupReports.ts). */
export const BACKUP_REPORTS_KEY = "backup-reports:v1";

/**
 * Only the newest check-in is stored, so what a later one would hide is settled as it arrives: an OpenClaw failure ends
 * the remembered good result, and a good backup ends its miss.
 */
export async function settleCheckinMemory(env: Env, agent: string, status: string): Promise<void> {
  try {
    if (agent === "openclaw-gateway" && status === "fail") await env.OAUTH_KV?.delete(OPENCLAW_LAST_GOOD_KEY);
    if (status !== "ok" || reportedBackupLimitMs(agent) === null) return;
    const told = JSON.parse((await env.OAUTH_KV?.get(BACKUP_REPORTS_KEY)) ?? "[]") as string[];
    if (told.includes(agent)) await env.OAUTH_KV?.put(BACKUP_REPORTS_KEY, JSON.stringify(told.filter((id) => id !== agent)));
  } catch {
    // The check-in itself is stored; the monitor and the daily check settle the same facts when they next run.
  }
}
