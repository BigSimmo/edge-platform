import type { Env, ProbeResult } from "./types";
import { failuresBeforeAlert, NOTHING_BEHIND, PC_LINK_TARGETS, pcLinkDown } from "./pcLink";

/**
 * The PC being off is a pause, not a fault (josh, 31 Dec 2026: "Just make this connection to local. With it paused if
 * local if offline"). While it is off, and for a short while after it returns, PC services that don't answer are neither
 * a failure nor a recovery. One still down after that raises its own alert as usual, and so does a service that answers
 * with an error of its own at any time.
 */
const KEY = "pc-pause:last-off:v1";
/** Time for the PC's services to start after it comes back. */
export const PC_RETURN_GRACE_MS = 20 * 60_000;
/** One KV write every other five-minute cycle is enough. */
const REFRESH_MS = 9 * 60_000;
/** A PC off for this long is told once, in case it wasn't meant. */
export const PC_OFF_TELL_MS = 24 * 3600_000;
const CYCLE_MS = 5 * 60_000;

/** The failing PC services to leave alone this cycle. Unreadable state gives normal alerts, never silence. */
export async function pausedPcTargets(env: Env, probes: ProbeResult[], nowMs = Date.now()): Promise<string[]> {
  const quiet = probes.filter((p) => PC_LINK_TARGETS.has(p.target) && !p.ok && NOTHING_BEHIND.has(p.code ?? -1)).map((p) => p.target);
  if (!quiet.length) return [];
  const off = pcLinkDown(probes.map((p) => ({ target: p.target, ok: p.ok, code: p.code }))).length > 0;
  try {
    const last = Number((await env.OAUTH_KV?.get(KEY)) ?? 0);
    if (off) {
      if (!(nowMs - last < REFRESH_MS)) await env.OAUTH_KV?.put(KEY, String(nowMs), { expirationTtl: 3600 });
      return quiet;
    }
    return last > 0 && nowMs - last < PC_RETURN_GRACE_MS ? quiet : [];
  } catch {
    return off ? quiet : [];
  }
}

/** The PC was off within the last few minutes, so a PC service that is still down may only be starting. */
export async function pcJustReturned(env: Env, nowMs = Date.now()): Promise<boolean> {
  const last = Number((await env.OAUTH_KV?.get(KEY).catch(() => null)) ?? 0);
  return last > 0 && nowMs - last < PC_RETURN_GRACE_MS;
}

/** True once every PC service that is down has failed for a whole day of checks. */
export function pcOffForADay(monitors: Array<{ target: string; consecutive_failures: number }>, down: readonly string[]): boolean {
  const rows = monitors.filter((m) => down.includes(m.target));
  return rows.length > 0 && rows.every((m) => m.consecutive_failures >= Math.max(failuresBeforeAlert(m.target), PC_OFF_TELL_MS / CYCLE_MS));
}
