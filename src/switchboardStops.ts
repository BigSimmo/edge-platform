import { WorkerEntrypoint } from "cloudflare:workers";
import { readAgentStops, readStopGate } from "./estop";
import type { Env } from "./types";

// Every agent Switchboard may carry (Josh, 23 Dec 2026: the trial runs live on all agents).
// Matches the hub's known agent list in approvals.ts, plus the Paperclip task board, which only answers. Each gets its own stop flag.
export const SWITCHBOARD_AGENTS = [
  "antigravity", "claude-cli", "codex", "dot", "grok-bot",
  "hermes-cloud", "hermes-local", "openclaw-cloud", "openclaw-local", "paperclip",
] as const;

// Private service binding only. The public handler does not route to this reader.
export class SwitchboardStops extends WorkerEntrypoint<Env> {
  async fetch(request: Request): Promise<Response> {
    if (request.url !== "https://switchboard.internal/status" || request.method !== "GET") {
      return new Response(null, { status: 404 });
    }
    // Fail closed: until the reads succeed, every agent counts as stopped.
    const agents = Object.fromEntries(SWITCHBOARD_AGENTS.map(id => [id, true])) as Record<string, boolean>;
    const flags = { global: true, openclaw: false, hermes: false, agents };
    try {
      // The gate, not readEstopState: a stop pressed moments ago, before KV catches up, must hold the board too.
      const [state, list] = await Promise.all([readStopGate(this.env), readAgentStops(this.env)]);
      const ids = new Set(list.agents.map(entry => entry.agent.toLowerCase()));
      flags.openclaw = ids.has("openclaw") || ids.has("openclaw-cloud");
      flags.hermes = ids.has("hermes") || ids.has("hermes-local");
      for (const id of SWITCHBOARD_AGENTS) agents[id] = ids.has(id);
      // The older short names still stop their family's agents.
      if (ids.has("openclaw")) agents["openclaw-cloud"] = agents["openclaw-local"] = true;
      if (ids.has("hermes")) agents["hermes-cloud"] = agents["hermes-local"] = true;
      if (ids.has("grok") || ids.has("grokbot")) agents["grok-bot"] = true;
      if (ids.has("claude")) agents["claude-cli"] = true;
      // Names the hub page and client list also use for these agents (hubPlan.ts, clientPolicy.ts).
      if (ids.has("antigravity-local")) agents.antigravity = true;
      if (ids.has("claude-local")) agents["claude-cli"] = true;
      if (ids.has("codex-local")) agents.codex = true;
      // The hub represents a damaged individual record as a stopped placeholder.
      flags.global = state.ok !== true || state.stopped !== false || state.corrupt !== false ||
        list.ok !== true || list.corrupt !== false ||
        list.agents.some(entry => entry.reason === "corrupt_entry" && entry.set_by === "system") ||
        // Codex is one agent like the others: pausing it stops only Codex (Josh, 24 Dec 2026).
        ["pc", "switchboard", "switchboard-pc"].some(id => ids.has(id));
    } catch {
      flags.global = true;
    }
    // A global stop, or a stop list that can't be read, stops every agent.
    if (flags.global) for (const id of SWITCHBOARD_AGENTS) agents[id] = true;
    return Response.json({ ...flags, at: Date.now() }, { headers: { "Cache-Control": "no-store" } });
  }
}
