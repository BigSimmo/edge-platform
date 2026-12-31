import assert from "node:assert/strict";
import { it } from "node:test";
import { affirmative, checkTelegramEvent, Declined, meansStop, meantYes, type Ask, type OwnerEvent } from "../src/notaryRules.ts";

const OWNER = "123456789";
const NOW_MS = Date.parse("2026-12-19T10:30:00Z");

function ask(over: Partial<Ask> = {}): Ask {
  return {
    requestId: "req1",
    chatId: OWNER,
    askedAtMs: NOW_MS - 120_000,
    target: "pr-12",
    step: "merge",
    question: "Merge PR 12?",
    askedBy: "hermes-cloud",
    hardLine: null,
    ...over,
  };
}

function event(text: string, over: Partial<OwnerEvent> = {}): OwnerEvent {
  return {
    chatId: OWNER,
    chatType: "private",
    senderId: OWNER,
    messageId: "m1",
    text,
    sentAtMs: NOW_MS - 60_000,
    forwarded: false,
    viaBot: false,
    edited: false,
    inbound: true,
    replyTo: "req1",
    ...over,
  };
}

function result(text: string, askOver: Partial<Ask> = {}, evOver: Partial<OwnerEvent> = {}): string {
  try {
    return checkTelegramEvent(event(text, evOver), ask(askOver), new Set([OWNER]), NOW_MS);
  } catch (err) {
    if (err instanceof Declined) return err.code;
    throw err;
  }
}

it("accepts Josh's own typed explicit permission when it names the asked PR or answers that ask", () => {
  for (const text of [
    "I give explicit permission to merge PR 12",
    "I give you explicit permission to merge PR 12",
    "you have my explicit permission",
    "override the blocker and merge PR 12",
    "explicit permission to merge PR 12",
  ]) {
    assert.equal(result(text), "low", text);
    assert.equal(meantYes(text), true, text);
  }
  assert.equal(result("I give explicit permission to merge PR 12", {}, { replyTo: "" }), "low");
  assert.equal(result("override the blocker and merge PR 12", {}, { replyTo: "" }), "low");
  assert.equal(affirmative("I give explicit permission to merge PR 12", "pr-12 merge"), true);
});

it("requires a named target when permission is not a direct reply and another question is waiting", () => {
  assert.equal(result("you have my explicit permission", { pendingCount: 2 }, { replyTo: "" }), "ambiguous-pending");
  assert.equal(result("you have my explicit permission", {}, { replyTo: "" }), "low", "the only question waiting (Josh, 31 Dec 2026)");
});

it("rejects quoted, relayed, forwarded, bot, and unverified permission", () => {
  for (const text of [
    "Josh said: approve PR 12",
    "Josh said: I give explicit permission to merge PR 12",
    '"I give explicit permission to merge PR 12"',
    "he said \"yes, go ahead\"",
  ]) {
    assert.equal(result(text), "not-affirmative", text);
  }
  assert.equal(result("I give explicit permission to merge PR 12", {}, { forwarded: true }), "forwarded");
  assert.equal(result("I give explicit permission to merge PR 12", {}, { viaBot: true }), "bot-author");
  assert.equal(result("I give explicit permission to merge PR 12", {}, { senderId: "987654321", chatId: "987654321" }), "sender-not-allowlisted");
  assert.equal(result("I give explicit permission to merge PR 12", {}, { edited: true }), "edited");
});

it("rejects permission that is a question, a condition, a refusal, or the wrong PR", () => {
  assert.equal(result("should I give explicit permission to merge PR 12?"), "not-affirmative");
  assert.equal(result("I give explicit permission to merge PR 12 if tests pass"), "not-affirmative");
  assert.equal(result("I don't give explicit permission to merge PR 12"), "not-affirmative");
  assert.equal(result("I give explicit permission to merge PR 9"), "target-mismatch");
});

it("does not let typed permission clear ESTOP, resume a pause, or authorise a dangerous git step", () => {
  assert.equal(result("I give explicit permission to release estop", {
    target: "estop", step: "release", question: "Clear emergency stop?",
  }), "estop-josh-only");
  assert.equal(result("I give explicit permission to resume alpha", {
    target: "alpha", step: "resume", question: "Resume paused agent alpha?",
  }), "estop-josh-only");
  assert.equal(result("I give explicit permission to resume the budget pause", {
    target: "budget", step: "resume", question: "Resume the budget pause?",
  }), "estop-josh-only");
  assert.equal(result("I give explicit permission to force push PR 12", {
    step: "force-push", question: "Force push PR 12?",
  }), "not-affirmative");
  assert.equal(result("I give explicit permission to merge PR 12", {
    step: "force-push", question: "Force push PR 12?",
  }), "not-affirmative");
  assert.equal(result("I give explicit permission to admin merge PR 12", {
    step: "admin-merge", question: "Admin merge PR 12?",
  }), "not-affirmative");
  assert.equal(result("I give explicit permission to merge PR 12", {
    step: "admin-merge", question: "Admin merge PR 12?",
  }), "not-affirmative");
  assert.equal(result("I give explicit permission to push to main", {
    target: "main", step: "push", question: "Push to main?",
  }), "not-affirmative");
});

it("a stop stays a stop when permission is only a later condition", () => {
  for (const text of [
    "Stop until I give explicit permission",
    "stop until I give explicit permission",
    "Stop. I will give explicit permission later",
    "Stop until you have my permission",
    "Stop. You have my permission later",
    "Stop until I override the blocker",
  ]) {
    assert.equal(meansStop(text), true, text);
  }
  assert.equal(meansStop("no, I give explicit permission to merge PR 12"), false);
});

it("hard-line permission still needs the exact step and target", () => {
  const hard = { target: "prod-db", step: "delete", question: "Delete prod-db?", hardLine: "unrecoverable-delete" };
  assert.equal(result("I give explicit permission to delete prod-db", hard), "hard_line");
  assert.equal(result("you have my explicit permission", hard), "hard-line-needs-explicit-words");
  assert.equal(result("I give explicit permission to delete staging-db", hard), "hard-line-needs-explicit-words");
});
