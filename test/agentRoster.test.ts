import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentWork } from "../src/agentAnswers.ts";
import { agentRoster, type RosterInput } from "../src/agentRoster.ts";

const NOW = Date.parse("2026-12-31T16:00:00Z");
const ago = (h: number) => new Date(NOW - h * 3_600_000).toISOString();
const work = (name: string, state: AgentWork["state"], ran: string | null = ago(1)): AgentWork => ({ name, answer: "unproven", state, last_run_at: ran });
const talk = (id: string, reason: string | null, tried: string, answered: string | null = null) => ({
  id, reachable: true, can_ask: true, asked_at: null, answered_at: answered, tried_at: tried, last_result: reason ? "unresolved" as const : "answered" as const, reason,
});
const roster = (rows: AgentWork[], x: Partial<RosterInput> & { pc?: { on: boolean; off: boolean; since: string | null }; talks?: ReturnType<typeof talk>[] } = {}) => {
  const r = agentRoster({
    agents: [{ id: "codex", place: "PC" }, { id: "hermes-cloud", place: "VM" }, { id: "openclaw-cloud", place: "VM" }, { id: "grokbot", place: "Cloud" }, { id: "claude-duet", place: "Cloud" }, { id: "chatgpt-work", name: "ChatGPT Work", place: "Cloud" }, { id: "cursor", place: "PC" }],
    answers: { at: NOW, agents: {}, rows, pc: x.pc ?? { on: true, off: false, since: null } }, out: [], checkins: [], monitors: [], stopped: [], nowMs: NOW,
    talk: { as_of: ago(0), stale: false, line_up: true, cloud_line_up: true, agents: x.talks ?? [] }, ...x,
  });
  return (id: string) => r.items.find((i) => i.id === id);
};

describe("every agent has one measured state", () => {
  it("shows working, idle, paused, in error and waiting from Paperclip", () => {
    const s = roster([work("codex", "running"), work("claude-duet", "quiet"), work("hermes-cloud", "paused"), work("grokbot", "error"), work("openclaw-cloud", "waiting")]);
    assert.deepEqual(["codex", "claude-duet", "hermes-cloud", "grokbot", "openclaw-cloud"].map((id) => s(id)!.state), ["working", "idle", "paused", "error", "waiting"]);
  });
  it("never calls an agent idle just because nothing was heard", () => {
    const s = roster([work("codex", "quiet", ago(27)), work("claude-duet", "quiet", null)]);
    assert.equal(s("codex")!.state, "unknown");
    assert.equal(s("codex")!.seen, ago(27));
    assert.equal(s("claude-duet")!.state, "unknown");
    assert.deepEqual([s("chatgpt-work")!.state, s("chatgpt-work")!.tracked], ["unknown", false]);
    assert.equal(roster([{ ...work("claude-duet", "quiet", null), active_at: ago(2) }])("claude-duet")!.state, "idle");
  });
  it("shows PC agents offline while the PC is off, and only them", () => {
    const s = roster([work("codex", "asleep"), work("claude-duet", "quiet")], { pc: { on: false, off: true, since: ago(3) } });
    assert.deepEqual([s("codex")!.state, s("codex")!.since, s("cursor")!.state, s("claude-duet")!.state], ["offline", ago(3), "offline", "idle"]);
    assert.equal(roster([work("openclaw-cloud", "quiet")], { monitors: [{ target: "openclaw-cloud", status: "down" }] })("openclaw-cloud")!.state, "offline");
  });
  it("shows out of usage with the return time, from Paperclip or a refused message", () => {
    const s = roster([work("grokbot", "parked"), work("codex", "quiet", ago(5))], { out: [{ agent: "grokbot", since: ago(4), until: ago(-9) }], talks: [talk("codex", "limited", ago(1))] });
    assert.deepEqual([s("grokbot")!.state, s("grokbot")!.until], ["out", ago(-9)]);
    assert.equal(s("codex")!.state, "out");
  });
  it("shows signed out only until the agent works again", () => {
    assert.equal(roster([work("codex", "quiet", ago(5))], { talks: [talk("codex", "signed out", ago(1))] })("codex")!.state, "signed_out");
    assert.equal(roster([work("codex", "quiet", ago(0.5))], { talks: [talk("codex", "signed out", ago(1))] })("codex")!.state, "idle");
    assert.equal(roster([work("codex", "quiet", ago(5))], { talks: [talk("codex", "host full", ago(1))] })("codex")!.state, "idle");
  });
  it("puts a stop first, leaves out the Switchboard key holder, and knows nothing without data", () => {
    assert.equal(roster([work("codex", "running")], { stopped: ["codex"] })("codex")!.state, "stopped");
    assert.equal(roster([work("codex", "running")], { stopped: "all" })("codex")!.state, "stopped");
    assert.equal(roster([work("codex", "running")], { stopped: null })("codex")!.state, "unknown");
    assert.equal(roster([work("grokbot", "parked")])("grokbot")!.state, "paused");
    assert.equal(roster([work("switchboard", "paused")])("switchboard"), undefined);
    const s = roster([], { answers: null, talk: null });
    assert.ok(["codex", "hermes-cloud", "grokbot"].every((id) => s(id)!.state === "unknown"));
  });
});
