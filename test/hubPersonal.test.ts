import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { NEEDS_YOU_MAX_AGE_MS } from "../src/hubPanels.ts";
import { HUB_JS, HUB_LOGIC_JS } from "../src/hubPage.ts";

const { dayFocus, nightlyBackupState, todoistQuickAddUri } = new Function(
  HUB_LOGIC_JS + "\nreturn { dayFocus, nightlyBackupState, todoistQuickAddUri };",
)();

describe("personal Hub Today", () => {
  it("suggests a Paperclip decision only when task and approval snapshots are current", () => {
    const now = Date.parse("2026-12-27T15:23:00Z");
    const item = { id: "task-josa-123", title: "Paperclip task JOSA-123 is waiting on you" };
    const model = {
      tiles: { paperclip: { as_of: new Date(now).toISOString() } },
      needs_you: { waiting: { known: true } },
      prompts: { known: true },
      decisions: { items: [item], expires_at: now + NEEDS_YOU_MAX_AGE_MS },
    };
    assert.deepEqual(dayFocus(model, now, null), { kind: "decision", item });
    assert.deepEqual(dayFocus(model, now + NEEDS_YOU_MAX_AGE_MS + 1, null), { kind: "unavailable" });
    assert.deepEqual(dayFocus(model, now - 1, null), { kind: "unavailable" });
    assert.deepEqual(dayFocus(model, now, "offline"), { kind: "unavailable" });
    assert.deepEqual(dayFocus({ ...model, prompts: { known: false } }, now, null), { kind: "unavailable" });
    assert.deepEqual(dayFocus({ ...model, decisions: { items: [] } }, now, null), { kind: "unavailable" });
    assert.deepEqual(dayFocus({ ...model, decisions: { ...model.decisions, items: [] } }, now, null), { kind: "personal" });
  });

  it("displays monitor expiry independently from the upload deadline", () => {
    const upload = Date.parse("2026-12-27T13:00:00Z");
    const due = upload + 26 * 3_600_000;
    const receipt = {
      state: "observed",
      check_expires_at: due + 3_600_000,
      last_uploaded_at: new Date(upload).toISOString(),
      expected_max_age_hours: 26,
    };
    assert.equal(nightlyBackupState(receipt, due), "observed");
    assert.equal(nightlyBackupState(receipt, due + 1), "awaiting");
    assert.equal(nightlyBackupState({ ...receipt, state: "missed" }, due + 1), "missed");
    assert.equal(nightlyBackupState({ ...receipt, state: "missed" }, receipt.check_expires_at + 1), "unknown");
  });

  it("opens the native Todoist composer with no text or clipboard access", () => {
    assert.equal(todoistQuickAddUri("Windows Desktop", 0), "todoist://openquickadd");
    assert.equal(todoistQuickAddUri("Android", 1), "todoist://addtask");
    assert.equal(todoistQuickAddUri("iPhone", 1), "todoist://addtask");
    assert.equal(todoistQuickAddUri("Macintosh", 5), "todoist://addtask");
    assert.doesNotMatch(HUB_JS, /navigator\.clipboard|todoist:\/\/[^'"]*\?content/);
    assert.doesNotThrow(() => new Function(HUB_JS));
  });
});
