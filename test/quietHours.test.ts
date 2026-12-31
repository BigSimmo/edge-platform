import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  DEFAULT_QUIET_HOURS_CONFIG,
  awstMinutesOfDay,
  parseQuietHours,
  shouldHold,
} from "../src/quietHours.ts";
import { flushAlertDigest } from "../src/alertBudget.ts";
import type { Env } from "../src/types.ts";

// Helper: construct UTC epoch ms for a given AWST (UTC+8) wall clock time.
const awst = (isoDate: string, hhmm: string): number => Date.parse(`${isoDate}T${hhmm}:00+08:00`);

describe("quiet-hours.json canonical schema", () => {
  it("matches canonical 21:00-07:00 AWST schema", () => {
    const raw = readFileSync(new URL("../quiet-hours.json", import.meta.url), "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    assert.deepEqual(parsed, {
      tz: "AWST",
      start: "21:00",
      end: "07:00",
      shifts: [],
    });
    assert.deepEqual(DEFAULT_QUIET_HOURS_CONFIG, parsed);
    assert.deepEqual(parseQuietHours(parsed), {
      tz: "AWST",
      start: "21:00",
      end: "07:00",
      startMin: 21 * 60,
      endMin: 7 * 60,
      shifts: [],
    });
  });
});

describe("shouldHold AWST boundaries (default quiet-hours.json)", () => {
  it("does not hold at 20:59 AWST", () => {
    assert.equal(awstMinutesOfDay(awst("2026-12-22", "20:59")), 20 * 60 + 59);
    assert.equal(shouldHold("routine_notice", awst("2026-12-22", "20:59")), false);
    assert.equal(shouldHold("routine", new Date(awst("2026-12-22", "20:59"))), false);
  });

  it("holds at 21:00 AWST", () => {
    assert.equal(awstMinutesOfDay(awst("2026-12-22", "21:00")), 21 * 60);
    assert.equal(shouldHold("routine_notice", awst("2026-12-22", "21:00")), true);
    assert.equal(shouldHold("digest", awst("2026-12-22", "21:00")), true);
    assert.equal(shouldHold("guideline_update", awst("2026-12-22", "21:00")), true);
    assert.equal(shouldHold("health_audit", awst("2026-12-22", "21:00")), true);
    assert.equal(shouldHold("url_research", awst("2026-12-22", "21:00")), true);
    assert.equal(shouldHold("email_notice", awst("2026-12-22", "21:00")), true);
  });

  it("holds at 06:59 AWST", () => {
    assert.equal(awstMinutesOfDay(awst("2026-12-23", "06:59")), 6 * 60 + 59);
    assert.equal(shouldHold("routine_notice", awst("2026-12-23", "06:59")), true);
    assert.equal(shouldHold("routine", new Date(awst("2026-12-23", "06:59"))), true);
  });

  it("does not hold at 07:00 AWST", () => {
    assert.equal(awstMinutesOfDay(awst("2026-12-23", "07:00")), 7 * 60);
    assert.equal(shouldHold("routine_notice", awst("2026-12-23", "07:00")), false);
    assert.equal(shouldHold("digest", awst("2026-12-23", "07:00")), false);
  });
});

describe("shouldHold never-hold categories at 02:00 AWST", () => {
  const twoAm = awst("2026-12-23", "02:00");

  it("never holds estop, safety, critical, security, owner replies, or instant/empty categories", () => {
    const neverHold = [
      "estop",
      "ESTOP",
      "safety",
      "safety_alert",
      "safety-alert",
      "red",
      "critical",
      "security",
      "reply_to_josh",
      "reply-to-josh",
      "owner_reply",
      "owner-reply",
      "direct_reply",
      "direct-reply",
      "reply",
      "outage",
      "guard_trip",
      "phi_stop",
      "secret_leak",
      "failed_backup",
      "failed_restore",
      "unknown",
      "",
      "   ",
      null,
      undefined,
    ];
    for (const cat of neverHold) {
      assert.equal(shouldHold(cat, twoAm), false, `expected ${String(cat)} never to be held`);
    }
  });
});

describe("shouldHold fail-open on missing, corrupt, or invalid config/timestamp", () => {
  const twoAm = awst("2026-12-23", "02:00");

  it("fails open (false) when config is missing or corrupt", () => {
    const badConfigs: unknown[] = [
      undefined,
      null,
      "",
      "   ",
      "{not json",
      [],
      42,
      {},
      { tz: "UTC", start: "21:00", end: "07:00", shifts: [] },
      { tz: "AWST", start: "25:00", end: "07:00", shifts: [] },
      { tz: "AWST", start: "21:00", end: "7:00", shifts: [] },
      { tz: "AWST", start: "21:00", end: "21:00", shifts: [] },
    ];
    for (const cfg of badConfigs) {
      assert.equal(shouldHold("routine_notice", twoAm, cfg), false, `expected fail-open for ${String(cfg)}`);
    }
  });

  it("accepts valid JSON string and same-day window configs", () => {
    const jsonCfg = JSON.stringify({ tz: "AWST", start: "21:00", end: "07:00", shifts: [] });
    assert.equal(shouldHold("routine_notice", twoAm, jsonCfg), true);

    const sameDay = { tz: "AWST", start: "12:00", end: "14:00", shifts: [] };
    assert.equal(shouldHold("routine_notice", awst("2026-12-22", "11:59"), sameDay), false);
    assert.equal(shouldHold("routine_notice", awst("2026-12-22", "12:00"), sameDay), true);
    assert.equal(shouldHold("routine_notice", awst("2026-12-22", "13:59"), sameDay), true);
    assert.equal(shouldHold("routine_notice", awst("2026-12-22", "14:00"), sameDay), false);
  });

  it("fails open on invalid timestamp", () => {
    assert.equal(shouldHold("routine_notice", "not-a-date"), false);
    assert.equal(shouldHold("routine_notice", Number.NaN), false);
  });
});

describe("flushAlertDigest quiet-hours guard", () => {
  it("defers a late digest attempt during 21:00-23:59 AWST without touching D1", async () => {
    let dbTouched = false;
    const fakeEnv = {
      OPS_DB: {
        prepare(sql: string) {
          // The quiet-hours choice itself is read first; the digest's own tables must stay untouched.
          if (!sql.includes("hub_settings")) dbTouched = true;
          throw new Error("should not query D1 during quiet hours");
        },
        exec() {
          dbTouched = true;
          throw new Error("should not exec D1 during quiet hours");
        },
      },
    } as unknown as Env;

    const held = await flushAlertDigest(fakeEnv, awst("2026-12-22", "21:05"));
    assert.equal(held.due, false);
    assert.equal(held.sent, false);
    assert.equal(dbTouched, false);
  });

  it("defers when scheduled before 21:00 AWST but dispatched during quiet hours", async () => {
    let dbTouched = false;
    const fakeEnv = {
      OPS_DB: {
        prepare(sql: string) {
          // The quiet-hours choice itself is read first; the digest's own tables must stay untouched.
          if (!sql.includes("hub_settings")) dbTouched = true;
          throw new Error("should not query D1 during quiet hours");
        },
        exec() {
          dbTouched = true;
          throw new Error("should not exec D1 during quiet hours");
        },
      },
    } as unknown as Env;

    const held = await flushAlertDigest(
      fakeEnv,
      awst("2026-12-22", "20:55"),
      awst("2026-12-22", "21:01"),
    );
    assert.equal(held.due, false);
    assert.equal(held.sent, false);
    assert.equal(dbTouched, false);
  });
});

describe("shouldHold clinical shift windows", () => {
  it("holds routine categories during ISO shift windows and recurring AWST shifts, including overnight shifts", () => {
    const absCfg = {
      tz: "AWST",
      start: "21:00",
      end: "07:00",
      shifts: [{ start: "2026-12-27T08:00:00+08:00", end: "2026-12-27T18:00:00+08:00" }],
    };
    assert.equal(shouldHold("routine_notice", awst("2026-12-27", "10:00"), absCfg), true);
    assert.equal(shouldHold("routine_notice", awst("2026-12-27", "18:00"), absCfg), false);
    assert.equal(shouldHold("routine_notice", awst("2026-12-28", "10:00"), absCfg), false);

    // 2026-12-28 is Monday (day 1). 13:00-17:00 AWST recurring Mon shift.
    const recCfg = {
      tz: "AWST",
      start: "21:00",
      end: "07:00",
      shifts: [{ days: ["mon"], start: "13:00", end: "17:00" }],
    };
    assert.equal(shouldHold("guideline_update", awst("2026-12-28", "14:00"), recCfg), true);
    assert.equal(shouldHold("guideline_update", awst("2026-12-29", "14:00"), recCfg), false);

    // Overnight shift starting Sunday (0) 20:00 to Monday 08:00 AWST holds at Mon 07:30 AWST (past normal quiet hours).
    const nightCfg = {
      tz: "AWST",
      start: "21:00",
      end: "07:00",
      shifts: [{ days: [0], start: "20:00", end: "08:00" }],
    };
    assert.equal(shouldHold("routine_notice", awst("2026-12-28", "07:30"), nightCfg), true);
    assert.equal(shouldHold("routine_notice", awst("2026-12-29", "07:30"), nightCfg), false);
  });

  it("never holds NEVER_HOLD_CATEGORIES during an active clinical shift and ignores malformed shift entries", () => {
    const cfg = {
      tz: "AWST",
      start: "21:00",
      end: "07:00",
      shifts: [
        { start: "2026-12-27T08:00:00+08:00", end: "2026-12-27T18:00:00+08:00" },
        { start: "bad", end: "also-bad" },
        { days: ["nope"], start: "10:00", end: "12:00" },
      ],
    };
    const duringShift = awst("2026-12-27", "12:00");
    assert.equal(shouldHold("routine_notice", duringShift, cfg), true);
    for (const cat of ["estop", "safety", "critical", "security", "owner_reply", "outage", "phi_stop", "secret_leak", "failed_backup", "failed_restore", "unknown"]) {
      assert.equal(shouldHold(cat, duringShift, cfg), false, `${cat} must stay instant during clinical shift`);
    }
    const onlyBad = {
      tz: "AWST",
      start: "21:00",
      end: "07:00",
      shifts: [
        { start: "10:00", end: "10:00" },
        { start: "2026-02-31T08:00:00+08:00", end: "2026-03-04T18:00:00+08:00" },
        null,
      ],
    };
    assert.equal(shouldHold("routine_notice", duringShift, onlyBad), false);
    assert.equal(shouldHold("routine_notice", awst("2026-03-03", "12:00"), onlyBad), false);
  });
});
