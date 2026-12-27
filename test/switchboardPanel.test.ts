import assert from "node:assert/strict";
import test from "node:test";
import { handleHubRoute } from "../src/hub.ts";
import { HUB_LOGIC_JS } from "../src/hubPage.ts";
import type { Env } from "../src/types.ts";
import { isSwitchboardExpectedRunning, switchboardPanel, switchboardWatchdogPanel } from "../src/hubPanels.ts";

const START = Date.UTC(2026, 11, 22);
const QUIET = 5 * 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

test("the watchdog panel warns after five minutes even before a scheduled check opens the outage", () => {
  const heartbeat = { lastHeartbeatAt: iso(START), outageOpenedAt: null };
  assert.equal(switchboardWatchdogPanel(heartbeat, START + QUIET - 1), null);
  const warning = {
    title: "Switchboard watchdog", detail: "No heartbeat for at least five minutes", last_heartbeat_at: iso(START),
  };
  assert.deepEqual(switchboardWatchdogPanel(heartbeat, START + QUIET), warning);
  assert.deepEqual(switchboardWatchdogPanel({ ...heartbeat, outageOpenedAt: iso(START + QUIET) }, START + QUIET + 1), warning);
});

test("the watchdog is silent before a heartbeat and immediately after a renewed heartbeat", () => {
  assert.equal(switchboardWatchdogPanel(null, START), null);
  assert.equal(switchboardWatchdogPanel({ lastHeartbeatAt: iso(START + QUIET), outageOpenedAt: null }, START + QUIET), null);
  assert.equal(switchboardWatchdogPanel({ lastHeartbeatAt: iso(START + QUIET) }, START), null);
});

test("the watchdog excludes malformed timestamps and arbitrary stored text", () => {
  for (const lastHeartbeatAt of [undefined, 0, "2026-12-22", "<b>unknown</b>"]) {
    assert.equal(switchboardWatchdogPanel({ lastHeartbeatAt }, START + QUIET), null);
  }
  assert.deepEqual(switchboardWatchdogPanel({
    lastHeartbeatAt: iso(START), title: "arbitrary title", detail: "arbitrary detail",
  }, START + QUIET), {
    title: "Switchboard watchdog", detail: "No heartbeat for at least five minutes", last_heartbeat_at: iso(START),
  });
});

test("the summary counts an active Switchboard outage exactly once", () => {
  const { summaryProblemCount, summarySentence } = new Function(
    `${HUB_LOGIC_JS}; return { summaryProblemCount, summarySentence };`,
  )();
  const outage = switchboardWatchdogPanel({ lastHeartbeatAt: iso(START) }, START + QUIET);
  assert.ok(outage);
  assert.equal(summarySentence({ loaded: true, total: 7, problems: summaryProblemCount(0, outage) }), "1 problem needs a look.");
  assert.equal(summaryProblemCount(2, outage), 3);
  assert.equal(summarySentence({ loaded: true, total: 7, problems: summaryProblemCount(0, null) }), "All good: 7 systems checked.");
});

test("the panel shows unreadable, quiet and backup warnings as fixed text", () => {
  const fresh = { lastHeartbeatAt: iso(START), outageOpenedAt: null };
  assert.equal(switchboardPanel(null, START)?.title, "Switchboard monitor unreadable");
  assert.equal(switchboardPanel({ heartbeat: null, backupOverdue: false }, START), null);
  assert.equal(switchboardPanel({ heartbeat: fresh, backupOverdue: false }, START), null);
  assert.equal(switchboardPanel({ heartbeat: fresh, backupOverdue: true }, START)?.title, "Switchboard backup overdue");
  assert.equal(switchboardPanel({ heartbeat: fresh, backupOverdue: true }, START + QUIET)?.title, "Switchboard watchdog");
});

test("the summary route shows the unreadable warning under an R2 error", async () => {
  const env = { BACKUPS_R2: {
    get: async () => { throw new Error("synthetic R2 failure"); },
    head: async () => { throw new Error("synthetic R2 failure"); },
    list: async () => { throw new Error("synthetic R2 failure"); },
  } } as unknown as Env;
  const url = new URL("https://hub.joshsimpson.me/hub-api/summary");
  const res = await handleHubRoute(new Request(url), env, url, {} as Parameters<typeof handleHubRoute>[3]);
  const { switchboard_watchdog } = await res.json() as { switchboard_watchdog: Record<string, unknown> };
  assert.deepEqual(switchboard_watchdog, {
    title: "Switchboard monitor unreadable", detail: "Its stored state could not be checked",
  });
});

test("SWITCHBOARD_EXPECT_RUNNING=false silences warnings while unset/true keeps monitoring", () => {
  assert.equal(isSwitchboardExpectedRunning(undefined), true);
  assert.equal(isSwitchboardExpectedRunning("true"), true);
  assert.equal(isSwitchboardExpectedRunning("false"), false);
  assert.equal(isSwitchboardExpectedRunning("0"), false);
  assert.equal(isSwitchboardExpectedRunning("off"), false);
  assert.equal(switchboardPanel(null, START, { expectRunning: false }), null);
  assert.equal(
    switchboardPanel({ heartbeat: { lastHeartbeatAt: iso(START) }, backupOverdue: true }, START + QUIET, { expectRunning: false }),
    null,
  );
  assert.equal(switchboardPanel(null, START, { expectRunning: true })?.title, "Switchboard monitor unreadable");
});

test("the summary route suppresses switchboard_watchdog when SWITCHBOARD_EXPECT_RUNNING=false", async () => {
  const env = {
    SWITCHBOARD_EXPECT_RUNNING: "false",
    BACKUPS_R2: {
      get: async () => { throw new Error("synthetic R2 failure"); },
      head: async () => { throw new Error("synthetic R2 failure"); },
      list: async () => { throw new Error("synthetic R2 failure"); },
    },
  } as unknown as Env;
  const url = new URL("https://hub.joshsimpson.me/hub-api/summary");
  const res = await handleHubRoute(new Request(url), env, url, {} as Parameters<typeof handleHubRoute>[3]);
  const { switchboard_watchdog } = await res.json() as { switchboard_watchdog: unknown };
  assert.equal(switchboard_watchdog, null);
});
