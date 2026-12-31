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

/** A service on the PC works, or fails with an error of its own: either proves the PC is on. */
export const pcAnswers = (samples: LinkSample[]) =>
  samples.some((s) => PC_LINK_TARGETS.has(s.target) && (s.ok || (s.code != null && !NOTHING_BEHIND.has(s.code))));

/** Nothing on the PC answers. Pass current samples only: an old failure says nothing about now. */
export const pcIsOff = (samples: LinkSample[]) => pcLinkDown(samples).length > 0 && !pcAnswers(samples);

/** Throws when the store can't be read. A damaged record or an impossible time reads as empty, so the next check writes a good one. */
async function read(env: Env, nowMs: number): Promise<Saved> {
  if (!env.OAUTH_KV) throw new Error("no pause store");
  const text = await env.OAUTH_KV.get(KEY);
  let raw: Partial<Saved> | null = null;
  try { raw = JSON.parse(text ?? "null") as Partial<Saved> | null; } catch { /* damaged */ }
  const past = (t: unknown): t is number => Number.isFinite(t) && (t as number) > 0 && (t as number) <= nowMs + 60_000;
  return { off: raw?.off === true, since: past(raw?.since) ? raw!.since! : null, returns: Array.isArray(raw?.returns) ? raw.returns.filter(past) : [] };
}
const recent = (returns: number[], nowMs: number) => returns.filter((t) => nowMs - t < FLAP_WINDOW_MS);
const flapping = (returns: number[], nowMs: number) => recent(returns, nowMs).length >= FLAP_RETURNS;
const inGrace = (returns: number[], nowMs: number) => !flapping(returns, nowMs) && returns.some((t) => nowMs - t < PC_RETURN_GRACE_MS);

/** The failing PC services to leave alone this cycle. Without a saved start time nobody would be told after a day, so then nothing is paused. */
export async function pausedPcTargets(env: Env, probes: ProbeResult[], nowMs = Date.now()): Promise<string[]> {
  const quiet = probes.filter((p) => PC_LINK_TARGETS.has(p.target) && !p.ok && NOTHING_BEHIND.has(p.code ?? -1)).map((p) => p.target);
  const off = pcIsOff(probes.map((p) => ({ target: p.target, ok: p.ok, code: p.code })));
  try {
    const saved = await read(env, nowMs);
    const returns = recent(saved.returns, nowMs);
    if (saved.off && !off) returns.push(nowMs);
    // Written only when the PC goes off or comes back, or to fill in a missing start time.
    if (saved.off !== off || (off && saved.since === null)) await env.OAUTH_KV?.put(KEY, JSON.stringify({ off, since: off ? nowMs : null, returns }));
    if (flapping(returns, nowMs)) return [];
    return off || inGrace(returns, nowMs) ? quiet : [];
  } catch {
    return [];
  }
}

/** The PC came back within the last few minutes, so a PC service that is still down may only be starting. */
export async function pcJustReturned(env: Env, nowMs = Date.now()): Promise<boolean> {
  try {
    return inGrace((await read(env, nowMs)).returns, nowMs);
  } catch {
    return false;
  }
}

/** When the PC went off, or null when it isn't recorded as off or the record can't be read. */
export async function pcOffSince(env: Env, nowMs = Date.now()): Promise<number | null> {
  try {
    const { off, since } = await read(env, nowMs);
    return off ? since : null;
  } catch {
    return null;
  }
}
