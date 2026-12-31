import type { CheckinInput } from "./hub";
import type { Env } from "./types";
import { reportedBackupLimitMs } from "./backupList";

/** OAUTH_KV: when the PC last confirmed OpenClaw Cloud healthy (monitor.ts). */
export const OPENCLAW_LAST_GOOD_KEY = "openclaw-cloud:last-good";
/** The PC collector's fixed note for a real, signed health answer. */
export const OPENCLAW_GOOD_NOTE = "Signed hosted OpenClaw Gateway health RPC passed.";
/** OAUTH_KV: marks a backup already told about as missed. One key each, so two backups finishing together can't undo each other. */
export const backupToldKey = (agent: string) => `backup-missed:${agent}`;

/**
 * Only the newest check-in is stored, so what a later one would hide is settled as it arrives: a signed good
 * OpenClaw check is remembered and a failure ends it, and a good backup ends its miss.
 */
export async function settleCheckinMemory(env: Env, input: CheckinInput, at: string): Promise<void> {
  const { agent, status } = input;
  try {
    if (agent === "openclaw-gateway" && status === "ok" && input.host === "windows-pc" && input.kind === "connection" &&
      input.lane === "system" && input.interval_min === 15 && input.note === OPENCLAW_GOOD_NOTE) {
      await env.OAUTH_KV?.put(OPENCLAW_LAST_GOOD_KEY, at);
    }
    if (agent === "openclaw-gateway" && status === "fail") await env.OAUTH_KV?.delete(OPENCLAW_LAST_GOOD_KEY);
    if (status === "ok" && reportedBackupLimitMs(agent) !== null) await env.OAUTH_KV?.delete(backupToldKey(agent));
  } catch {
    // The check-in itself is stored; the monitor and the daily check settle the same facts when they next run.
  }
}
