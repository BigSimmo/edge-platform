import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HUB_JS } from "../src/hubPage.ts";
import { collectNeedsYou, truncateNeedsYou } from "../src/hubPanels.ts";
import { decisionBatch, hostGroup, pcHealth, reasonFor, systemMap, withReasons } from "../src/hubInsights.ts";

const need = (o: Record<string, unknown>) => ({ id: "x", kind: "stale", sev: "warn", title: "t", detail: "d", since: null, ...o }) as never;
const ci = (o: Record<string, unknown>) => ({ agent: "a", kind: "agent", host: null, version: null, observed: "ok", last_seen_at: "2026-12-20T01:00:00Z", ...o }) as never;

describe("F206 reasons", () => {
  it("names the rule and date, never task text", () => {
    assert.match(reasonFor(need({ kind: "waiting_you", id: "task-josa-1", since: "2026-12-18T02:00:00Z" })), /Paperclip task assigned to you.*18 Dec 2026/);
    assert.match(reasonFor(need({ kind: "fault", id: "agent-hermes" })), /hermes reported a failure/);
    assert.match(reasonFor(need({ kind: "backup" })), /past its scheduled age limit/);
  });
  it("falls back to source: <origin>", () => {
    assert.equal(reasonFor(need({ kind: "mystery" })), "source: mystery");
    assert.ok(withReasons([need({ kind: "estop", title: "ESTOP is on" })])[0].reason.startsWith("ESTOP rule"));
  });
});

describe("F204 decision batch", () => {
  it("keeps only questions, oldest first, undated last", () => {
    const b = decisionBatch([
      need({ id: "b", kind: "waiting_you", sev: "need", since: "2026-12-19T00:00:00Z" }),
      need({ id: "a", kind: "prompt", sev: "need", since: "2026-12-10T00:00:00Z" }),
      need({ id: "u", kind: "waiting_you", sev: "need", since: null }),
      need({ id: "f", kind: "fault" }),
      need({ id: "waiting-unknown", kind: "waiting_you", sev: "warn" }),
      need({ id: "prompts-unknown", kind: "prompt", sev: "warn" }),
    ]);
    assert.equal(b.count, 3);
    assert.deepEqual(b.items.map((i) => i.id), ["a", "b", "u"]);
    assert.ok(b.items.every((i) => i.reason));
  });
});

describe("F204 decisions survive the Needs-you display limit", () => {
  it("builds 30 decisions from 30 open tasks while the display list is truncated", () => {
    const issues = Array.from({ length: 30 }, (_, n) => ({ id: `i${n}`, identifier: `JOSA-${n}`, status: "todo", owner_waiting: true, updatedAt: `2026-12-${String(1 + (n % 28)).padStart(2, "0")}T00:00:00Z` }));
    const full = collectNeedsYou({ checkins: [], issues, issuesKnown: true, prompts: null, backupAgeHours: 1, estopStopped: false } as never);
    const shown = truncateNeedsYou(full);
    assert.ok(shown.items.length < 30);
    assert.equal(shown.total, 30);
    assert.equal(decisionBatch(full.items).count, 30);
  });
});

describe("F175 PC health", () => {
  it("reports unknown fields as null and lists helpers", () => {
    const p = pcHealth([ci({ agent: "pc-agent", host: "paperclip-pc", version: "1.2" }), ci({ agent: "cloud-a", host: "nous-fly" })]);
    assert.equal(p.known, true);
    assert.deepEqual(p.helpers.map((h) => h.agent), ["pc-agent"]);
    assert.deepEqual(p.not_reported, ["disk", "cpu", "sleep"]);
    assert.equal(pcHealth([]).known, false);
  });
});

describe("F58 system map", () => {
  it("places by host and colours by existing health", () => {
    assert.equal(hostGroup("nous-fly"), "Cloud");
    assert.equal(hostGroup("paperclip-pc"), "PC");
    assert.equal(hostGroup("hostinger-vm"), "VM");
    assert.equal(hostGroup(null), "Unplaced");
    const m = systemMap({ agents: [{ id: "a", name: "a" }, { id: "z", name: "Zed" }], servers: [{ id: "s", name: "S" }] },
      [ci({ agent: "a", host: "paperclip-pc", observed: "fail" })], [{ target: "s", status: "up" }]);
    assert.equal(m.PC[0].status, "bad");
    assert.equal(m.Cloud[0].status, "ok");
    assert.equal(m.Unplaced[0].name, "Zed");
    assert.equal(m.Unplaced[0].status, "off");
  });
});

describe("hub page wiring", () => {
  it("parses and registers the new views without innerHTML of data", () => {
    assert.doesNotThrow(() => new Function(HUB_JS));
    for (const v of ["decide", "pctile:pcTile", "hostmap"]) assert.ok(HUB_JS.includes(v), v);
    const block = HUB_JS.slice(HUB_JS.indexOf("/* ===== F206"), HUB_JS.indexOf("/* ===== hub v3"));
    assert.doesNotMatch(block, /innerHTML/);
  });
});
