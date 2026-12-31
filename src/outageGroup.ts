import type { Env, ProbeResult } from "./types";
import { PC_LINK_TARGETS, pcLinkDown, serviceOf } from "./pcLink";

/**
 * One message per outage. Checks failing for one reason share one "down" and one "back" Telegram message:
 *  - "pc": two or more PC services unreachable together (see pcLink.ts);
 *  - "<service>": a service and its own "-tools" check.
 * Every incident is still recorded on its own; only the message is shared. A failure joins a group only while it fits
 * the group's cause right now, so an unrelated fault keeps its own message. A group ends as soon as its cause ends:
 * the "back" message names anything still down, and that goes on alone from there.
 * State: one KV record, read once a cycle and written once at the end when it changed (twice if a "back" message fails). Unreadable state means separate
 * messages, never silence.
 */
const KEY = "incident-groups:v1";
const TTL_SECONDS = 7 * 24 * 3600;
/** KV accepts about one write a second to the same key. */
const SAME_KEY_GAP_MS = 1_100;
const PC = "pc";

/** Group id to every check its messages speak for. */
type Groups = Record<string, string[]>;
type Send = (text: string) => Promise<boolean>;

const targetOf = (key: string) => (key.startsWith("monitor:") ? key.slice("monitor:".length) : null);

export class OutageGroups {
  private groups: Groups | null = null;
  private stored = "";
  /** A group is never ended in the cycle that began it: a re-check may still be changing the picture. */
  private readonly begun = new Set<string>();

  private readonly env: Env;
  private readonly byTarget: Map<string, ProbeResult>;

  constructor(env: Env, byTarget: Map<string, ProbeResult>) {
    this.env = env;
    this.byTarget = byTarget;
  }

  private async load(): Promise<Groups> {
    if (this.groups) return this.groups;
    let parsed: unknown = null;
    try {
      parsed = JSON.parse((await this.env.OAUTH_KV?.get(KEY)) || "null");
    } catch { /* separate messages */ }
    const entries = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? Object.entries(parsed) : [];
    this.groups = Object.fromEntries(entries.filter(([, v]) => Array.isArray(v))) as Groups;
    this.stored = JSON.stringify(this.groups);
    return this.groups;
  }

  private isDown(name: string): boolean {
    return this.byTarget.get(name)?.ok === false;
  }

  /** The checks that fit a group's cause right now; empty when the cause is gone. */
  private current(id: string): string[] {
    if (id === PC) return pcLinkDown([...this.byTarget.values()].map((p) => ({ target: p.target, ok: p.ok, code: p.code })));
    const failing = [id, `${id}-tools`, `${id}-search`].filter((n) => this.isDown(n));
    return this.isDown(id) && failing.length > 1 ? failing : [];
  }

  /** True when a shared message covers this failure. False means send its own message. */
  async down(key: string, send: Send, detail: string): Promise<boolean> {
    const name = targetOf(key);
    if (!name || !this.env.OAUTH_KV) return false;
    const groups = await this.load();
    for (const id of PC_LINK_TARGETS.has(name) ? [PC, serviceOf(name)] : [serviceOf(name)]) {
      const members = this.current(id);
      if (!members.includes(name)) continue;
      if (!Object.hasOwn(groups, id)) {
        const text = id === PC
          ? `RED: the PC looks off or its link is down. Not answering: ${members.join(", ")}. If you turned it off, no action is needed.`
          : `RED: ${id} is down (${members.length === 2 ? "both" : members.length} checks failing).${detail ? ` ${detail}` : ""}`;
        if (!(await send(text))) return false;
        this.begun.add(id);
        // The PC message now speaks for a service that already had its own group.
        if (id === PC) for (const m of members) delete groups[serviceOf(m)];
      }
      groups[id] = [...new Set([...(Object.hasOwn(groups, id) ? groups[id] : []), ...members])].sort();
      return true;
    }
    // It gets its own message, so it also gets its own "back".
    for (const id of Object.keys(groups)) groups[id] = groups[id].filter((n) => n !== name);
    return false;
  }

  /** True when a group's own "back" message speaks for this recovery. */
  async recovered(key: string): Promise<boolean> {
    const name = targetOf(key);
    if (!name || !this.env.OAUTH_KV) return false;
    return Object.values(await this.load()).some((members) => members.includes(name));
  }

  /**
   * End of cycle: end groups whose cause is gone. The ending is saved before its "back" message goes out, so a failed
   * save can neither repeat the message nor leave a group that hides the next outage. A "back" message that can't be
   * sent reopens its group, and is tried again next cycle.
   */
  async finish(send: Send): Promise<boolean> {
    if (!this.env.OAUTH_KV) return true;
    const groups = await this.load();
    const ended: { id: string; members: string[]; text: string }[] = [];
    for (const [id, members] of Object.entries(groups)) {
      if (this.begun.has(id) || this.current(id).length) continue;
      const left = members.filter((n) => this.isDown(n));
      if (members.length) {
        const what = id === PC ? "the PC link is back" : `${id} is ${left.length ? "partly " : ""}back`;
        ended.push({ id, members, text: `OK: ${what}.${left.length ? ` Still down: ${left.join(", ")}.` : ""}` });
      }
      delete groups[id];
      // A service whose two checks are both still down stays one outage.
      for (const s of new Set(left.map(serviceOf))) if (id !== s && this.current(s).length) groups[s] = this.current(s);
    }
    await this.save();
    const unsent: typeof ended = [];
    for (const e of ended) if (!(await send(e.text).catch(() => false))) unsent.push(e);
    if (!unsent.length) return true;
    for (const { id, members } of unsent) groups[id] = members;
    await new Promise((r) => setTimeout(r, SAME_KEY_GAP_MS));
    await this.save();
    return false;
  }

  private async save(): Promise<void> {
    const next = JSON.stringify(this.groups);
    if (next === this.stored) return;
    await this.env.OAUTH_KV!.put(KEY, next, { expirationTtl: TTL_SECONDS });
    this.stored = next;
  }
}
