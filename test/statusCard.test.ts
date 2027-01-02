import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { HealthReport } from "../src/health.ts";
import { perthClock, renderStatusCard, type StatusCardInput } from "../src/statusCard.ts";

const NOW = Date.parse("2027-01-01T15:05:00Z");
const ago = (min: number): string => new Date(NOW - min * 60_000).toISOString();
const mon = (target: string, over: Record<string, unknown> = {}) => ({ target, last_ok: 1, consecutive_failures: 0, last_checked_at: ago(2), ...over });
const agent = (name: string, over: Record<string, unknown> = {}) => ({ name, status: "idle", error: false, silent: false, asleep: false, outOfCredits: null, confirmedHealthy: true, lastHeartbeatAt: ago(30), ...over });
const health = (over: Record<string, unknown> = {}): HealthReport => ({
  ok: true, problems: [], pcOn: true, pcOff: false, pcOffSince: null, pcLinkDown: [], monitors: [],
  agents: { ok: true, items: [agent("hermes-local"), agent("hermes-cloud")], silent: [], outOfCredits: [] },
  backup: { ok: true, newestUploadedAt: ago(1), problem: null }, inbox: { queued: 8, stalledDeliverable: 0, overLimit: false, deadLetterBacklog: 0 }, ...over,
}) as unknown as HealthReport;
const card = (over: Partial<StatusCardInput> = {}): string => renderStatusCard({
  nowMs: NOW, recheck: false, estopText: "CLEAR", stopped: false, pcCommands: { allowed: true, unreadable: false },
  monitors: [mon("paperclip-hub"), mon("mail-mcp")], health: health(), failures: { checks: 600, byTarget: [] }, alerts: 0, switchboard: { off: false, problem: null }, ...over,
});

describe("status reply", () => {
  it("says all is well in one line, with the Perth time", () => {
    const t = card();
    assert.match(t, /^🟢 Everything is working\nAs of 11:05 pm, Fri 1 Jan\n\nGlobal ESTOP: CLEAR\n/);
    assert.match(t, /Your PC: on\nUse your PC from your phone: https:\/\/desktop\.joshsimpson\.me \(your PC must be on\)\nPC commands: allowed\nHermes on your PC: ready, last active 10:35 pm\nHermes Cloud: ready/);
    assert.match(t, /Switchboard: running\nPaperclip backup: 11:04 pm/);
    assert.match(t, /✅ 2 of 2 services answering: Paperclip and mail/);
    assert.doesNotMatch(t, /queue|\bHTTP\b/i);
  });
  it("never shows a retired check as down", () => {
    const t = card({ monitors: [mon("paperclip-hub"), mon("clinical-rag-search", { last_ok: 0, last_checked_at: ago(1500) }), mon("crosswalk-relay")] });
    assert.match(t, /^🟢/);
    assert.match(t, /1 of 1 services/);
  });
  it("puts faults first and names them", () => {
    const t = card({
      monitors: [mon("paperclip-hub", { last_ok: 0, consecutive_failures: 2 }), mon("mail-mcp", { last_ok: 0, consecutive_failures: 1 }), mon("bedchart", { last_checked_at: ago(90) })],
      health: health({ ok: false, agents: { ok: true, items: [agent("codex", { error: true })], silent: ["hermes-cloud"], outOfCredits: ["grokbot", "antigravity"] }, backup: { ok: false, newestUploadedAt: ago(3000), problem: "stale" } }),
      failures: { checks: 600, byTarget: [{ target: "mail-mcp", count: 6 }] }, switchboard: { off: false, problem: "Switchboard: no backup for more than two days" },
    });
    assert.match(t, /^🟡 6 things need a look/);
    assert.match(t, /• Paperclip: not answering\n• Mail on your PC: missed its last check/);
    assert.match(t, /Couldn't be checked\n• BedChart/);
    assert.match(t, /Good to know\n• Grok and Antigravity: out of allowance/);
    assert.match(t, /6 of 600 checks \(Mail on your PC 6\)/);
    assert.doesNotMatch(t, /all working again|Paperclip backup:/);
  });
  it("leads with the stop, whatever else is wrong", () => {
    const t = card({ stopped: true, estopText: "ACTIVE (until_cleared, holds until you lift it)", health: null });
    assert.match(t, /^🛑 Emergency stop is ON\n/);
    assert.match(t, /Global ESTOP: ACTIVE \(until_cleared, holds until you lift it\)/);
  });
  it("never calls missing readings healthy", () => {
    const t = card({ health: null, switchboard: null, failures: null, monitors: [] });
    assert.match(t, /^🟡 No faults found, but some checks are missing/);
    assert.match(t, /the services, the agents, your PC, the backup and Switchboard/);
    assert.match(t, /last 24 hours of checks couldn't be read/);
    assert.doesNotMatch(t, /Your PC: on|✅/);
  });
  it("treats a PC that is off as a pause, and still flags what it can't name", () => {
    const off = card({ monitors: [mon("paperclip-hub"), mon("mail-mcp", { last_ok: 0, consecutive_failures: 5 })], health: health({ ok: false, problems: ["x"], pcOn: false, pcOff: true, pcOffSince: ago(60), pcLinkDown: ["mail-mcp"] }) });
    assert.match(off, /Your PC is off \(since 10:05 pm\)/);
    assert.doesNotMatch(off, /Mail on your PC: not answering|Your PC: |Something else/);
    assert.match(card({ health: health({ ok: false, problems: ["odd"] }) }), /Something else was flagged/);
  });
  it("reads Perth days", () => assert.equal(perthClock(Date.parse("2026-12-31T16:05:00Z"), NOW), "12:05 am"));
});
