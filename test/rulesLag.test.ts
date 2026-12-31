import test from "node:test";
import assert from "node:assert/strict";
import { gitBlobId, nextRulesLag, readRulesLag, rulesLagNotes } from "../src/rulesLag";
import type { Env } from "../src/types";

const H = 3_600_000;
const T0 = Date.parse("2027-01-01T00:00:00Z");
const at = (ms: number) => new Date(ms).toISOString();

test("uses git's own id for a file", async () => {
  assert.equal(await gitBlobId("hello\n"), "ce013625030ba8dba906f756967f9e9ca394464a");
});

test("amber only after more than a day behind, and the clock restarts on a move", () => {
  const seen = (held: string, ms: number) => ({ place: "paperclip-server", held, wanted: "bbbbbbbbbb", asOf: at(ms) });
  const first = nextRulesLag(undefined, seen("aaaaaaaaaa", T0), T0);
  assert.equal(first.behind_since, at(T0));
  assert.deepEqual(rulesLagNotes([first], T0 + 2 * H), []);
  const still = nextRulesLag(first, seen("aaaaaaaaaa", T0 + 25 * H), T0 + 25 * H);
  assert.match(rulesLagNotes([still], T0 + 25 * H)[0].note, /Paperclip server has been behind/);
  const moved = nextRulesLag(still, seen("abbbbbbbbb", T0 + 26 * H), T0 + 26 * H);
  assert.deepEqual(rulesLagNotes([moved], T0 + 26 * H), []);
  const current = nextRulesLag(moved, seen("BBBBBBB", T0 + 27 * H), T0 + 27 * H);
  assert.equal(current.behind_since, null);
});

test("amber when a place goes quiet for a day; unknown places and failed reads show nothing", async () => {
  const row = { place: "hermes-cloud", held: "a", behind_since: null, as_of: at(T0) };
  assert.deepEqual(rulesLagNotes([row], T0 + 23 * H), []);
  assert.match(rulesLagNotes([row], T0 + 25 * H)[0].note, /has not said/);
  assert.deepEqual(rulesLagNotes([{ ...row, place: "other" }], T0 + 25 * H), []);
  assert.deepEqual(await readRulesLag({} as Env), []);
  const broken = { OPS_DB: { prepare: () => ({ all: () => Promise.reject(new Error("no such table")) }) } } as unknown as Env;
  assert.deepEqual(await readRulesLag(broken), []);
});
