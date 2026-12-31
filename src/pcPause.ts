import type { Env, ProbeResult } from "./types";
import { NOTHING_BEHIND, PC_LINK_TARGETS, pcLinkDown, type LinkSample } from "./pcLink";

/**
 * The PC being off is a pause, not a fault (josh, 31 Dec 2026: "Just make this connection to local. With it paused if
 * local if offline"). While it is off, and for a short while after it returns, PC services that don't answer are neither
 * a failure nor a recovery. The PC only counts as off when nothing on it answers, and a link that keeps dropping is a
 * fault, so both of those still alert as usual.
 */
const KEY = "pc-pause:v2";
/** Time for the PC's services to start after it comes back. */
export const PC_RETURN_GRACE_MS = 20 * 60_000;
/** This many returns within the window is a link that keeps dropping, not a PC being turned off and on. */
export const FLAP_RETURNS = 3;
export const FLAP_WINDOW_MS = 2 * 3600_000;
/** A PC off for this long is told once, in case it wasn't meant. */
export const PC_OFF_TELL_MS = 24 * 3600_000;

interface Saved { off: boolean; since: number | null; returns: number[] }

/** Nothing on the PC answers. A service that works, or fails with an error of its own, proves the PC is on. */
export function pcIsOff(samples: LinkSample[]): boolean {
  const pc = samples.filter((s) => PC_LINK_TARGETS.has(s.target));
  return pcLinkDown(pc).length > 0 && !pc.some((s) => s.ok || (s.code != null && !NOTHING_BEHIND.has(s.code)));
}

async function read(env: Env): Promise<Saved> {
  const raw = JSON.parse((await env.OAUTH_KV?.get(KEY)) ?? "null") as Partial<Saved> | null;
  return { off: raw?.off === true, since: Number.isFinite(raw?.since) ? raw!.since! : null, returns: Array.isArray(raw?.returns) ? raw.returns.filter(Number.isFinite) : [] };
}
const recent = (returns: number[], nowMs: number) => returns.filter((t) => nowMs - t < FLAP_WINDOW_MS);
const flapping = (returns: number[], nowMs: number) => recent(returns, nowMs).length >= FLAP_RETURNS;
const inGrace = (returns: number[], nowMs: number) => !flapping(returns, nowMs) && returns.some((t) => nowMs - t < PC_RETURN_GRACE_MS);

/** The failing PC services to leave alone this cycle. Unreadable state gives normal alerts, never silence for a single fault. */
export async function pausedPcTargets(env: Env, probes: ProbeResult[], nowMs = Date.now()): Promise<string[]> {
  const quiet = probes.filter((p) => PC_LINK_TARGETS.has(p.target) && !p.ok && NOTHING_BEHIND.has(p.code ?? -1)).map((p) => p.target);
  const off = pcIsOff(probes.map((p) => ({ target: p.target, ok: p.ok, code: p.code })));
  try {
    const saved = await read(env);
    const returns = recent(saved.returns, nowMs);
    if (saved.off && !off) returns.push(nowMs);
    // Written only when the PC goes off or comes back.
    if (saved.off !== off) await env.OAUTH_KV?.put(KEY, JSON.stringify({ off, since: off ? nowMs : null, returns }));
    if (flapping(returns, nowMs)) return [];
    return off || inGrace(returns, nowMs) ? quiet : [];
  } catch {
    return off ? quiet : [];
  }
}

/** The PC came back within the last few minutes, so a PC service that is still down may only be starting. */
export async function pcJustReturned(env: Env, nowMs = Date.now()): Promise<boolean> {
  try {
    return inGrace((await read(env)).returns, nowMs);
  } catch {
    return false;
  }
}

/** The PC is off now and has been off without a break for a whole day, by the clock. */
export async function pcOffForADay(env: Env, monitors: LinkSample[], nowMs = Date.now()): Promise<boolean> {
  if (!pcIsOff(monitors)) return false;
  try {
    const { off, since } = await read(env);
    return off && since !== null && nowMs - since >= PC_OFF_TELL_MS;
  } catch {
    return false;
  }
}
