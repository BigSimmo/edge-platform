import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import worker from "../src/index.ts";
import { hubHostRouteAllowed } from "../src/hub.ts";
import { chooseForCard, isLibraryReviewItem, LIBRARY_REVIEW_PATH, libraryReviewOp, listLibraryReview } from "../src/hubLibraryReview.ts";
import type { Env } from "../src/types.ts";

const T = Date.parse("2027-01-02T08:00:00+08:00"), H = 3_600_000, DAY = 24 * H;
function memoryD1(): D1Database {
  const sqlite = new DatabaseSync(":memory:");
  const prepare = (sql: string) => {
    let params: unknown[] = [];
    const stmt = {
      bind(...args: unknown[]) { params = args; return stmt; },
      async run() { return { success: true, meta: { changes: Number(sqlite.prepare(sql).run(...(params as [])).changes) } }; },
      async all() { return { success: true, results: sqlite.prepare(sql).all(...(params as [])), meta: {} }; },
      async first() { return sqlite.prepare(sql).get(...(params as [])) ?? null; },
    };
    return stmt;
  };
  return { prepare, async batch(stmts: Array<{ run(): Promise<unknown> }>) { const out = []; for (const s of stmts) out.push(await s.run()); return out; } } as unknown as D1Database;
}
const makeEnv = () => ({ OPS_DB: memoryD1() }) as unknown as Env;
const card = { id: "test-change", kind: "change", title: "One new form", importance: "Important", from: "2027-01-01", what: "A made-up form replaces another.", docs: "1. Made-up policy.", link: "https://example.test/a" };
const clash = { id: "test-clash", kind: "clash", title: "End date", said: [{ name: "A", says: "It ends in July.", date: "2027-01-01", link: "https://example.test/a" }, { name: "B", says: "It ended in December.", date: "2026-10-01" }], likely: "A, the newer one." };
const put = (env: Env, items: object[], at = T) => libraryReviewOp(env, JSON.stringify({ op: "put", items }), at);
const op = async (env: Env, at = T) => ((await libraryReviewOp(env, '{"op":"list"}', at)) as any).cards as any[];
const view = async (env: Env, at = T) => ((await listLibraryReview(env, at)) as any).cards as any[];
const choose = async (env: Env, id: string, choice: string, at = T) => chooseForCard(env, { id, choice, version: (await view(env, at)).find((c) => c.id === id).version }, at);

describe("library review", () => {
  it("shows a card, takes his choice, and tells the agent what to write back until it has", async () => {
    const env = makeEnv();
    await put(env, [card]);
    assert.equal((await view(env))[0].decision, null);
    await choose(env, card.id, "Needs updating", T + H);
    assert.equal((await op(env, T + H))[0].write_back, "Needs updating");
    const note = (at: number, id = card.id) => libraryReviewOp(env, JSON.stringify({ op: "note", items: [{ id, noted: "Needs updating" }] }), at);
    await note(T + 2 * H);
    await assert.rejects(note(T, "not-there"), /no open card/);
    const [done] = await op(env, T + 2 * H);
    assert.deepEqual([done.decision, "write_back" in done], ["Needs updating", false]);
    await choose(env, card.id, "open", T + 3 * H);
    const [back] = await op(env, T + 3 * H);
    assert.deepEqual([back.decision, back.write_back], [null, null], "taking it back blanks the source row");
  });

  it("brings a card back when its facts change, not when a reason is reworded, and a stale tap is refused", async () => {
    const env = makeEnv();
    await put(env, [card]);
    const { version } = (await view(env))[0];
    await choose(env, card.id, "Fine as is");
    await put(env, [{ ...card, why: "New reason." }], T + H);
    assert.equal((await view(env))[0].decision, "Fine as is");
    await put(env, [{ ...card, from: "2027-02-01", noted: "Fine as is" }], T + 2 * H);
    await put(env, [{ ...card, from: "2027-03-01", noted: "Fine as is" }], T + 3 * H);
    const [now] = await view(env, T + 3 * H);
    assert.deepEqual([now.decision, now.before], [null, "Fine as is"]);
    await assert.rejects(chooseForCard(env, { id: card.id, version, choice: "Fine as is" }), /changed/);
  });

  it("never lets a mark an agent reports replace, erase or carry over his own choice", async () => {
    const env = makeEnv();
    await put(env, [card]);
    await choose(env, card.id, "Fine as is", T + H);
    await put(env, [{ ...card, what: "New facts.", noted: "Fine as is" }], T + 2 * H);
    assert.deepEqual([(await view(env, T + 2 * H))[0].decision, (await view(env, T + 2 * H))[0].before], [null, "Fine as is"], "an echo does not settle new facts");
    await choose(env, card.id, "Needs updating", T + 3 * H);
    await put(env, [{ ...card, what: "New facts." }], T + 4 * H);
    const [kept] = await op(env, T + 4 * H);
    assert.deepEqual([kept.decision, kept.decision_from, kept.write_back], ["Needs updating", "hub", "Needs updating"], "leaving noted out changes nothing");
    await put(env, [{ ...card, what: "New facts.", noted: "Needs updating" }], T + 5 * H);
    await put(env, [{ ...card, what: "New facts.", noted: "Later" }], T + 6 * H);
    const [asks] = await view(env, T + 6 * H), [told] = await op(env, T + 6 * H);
    assert.deepEqual([asks.decision, asks.before, asks.marked_elsewhere, told.conflict, "write_back" in told], [null, "Needs updating", "Later", true, false], "two different marks: ask him");
    await choose(env, card.id, "Fine as is", T + 7 * H);
    assert.equal((await op(env, T + 7 * H))[0].write_back, "Fine as is");
  });

  it("asks him when two different marks turn up between runs, whichever is newer, and labels a source mark as one", async () => {
    const env = makeEnv();
    await put(env, [card, { ...clash, noted: "Check again" }]);
    await choose(env, card.id, "Needs updating", T + H);
    await put(env, [{ ...card, noted: "Fine as is" }, { ...clash, likely: "B.", noted: "Use the likely one" }], T + 2 * H);
    const cards = await op(env, T + 2 * H), c = cards.find((x) => x.id === card.id), s = cards.find((x) => x.id === clash.id);
    assert.deepEqual([c.decision, c.conflict, "write_back" in c], [null, true, false], "never overwrites a mark that may be the newer one");
    assert.equal(s.decision, null, "a mark that arrives with new facts was made on the old ones");
    await libraryReviewOp(env, JSON.stringify({ op: "note", items: [{ id: clash.id, noted: "Check again" }] }), T + 3 * H);
    const marked = (await view(env, T + 3 * H)).find((x) => x.id === clash.id);
    assert.deepEqual([marked.decision, marked.decision_from], ["Check again", "source list"]);
    await assert.rejects(libraryReviewOp(env, JSON.stringify({ op: "note", items: [{ id: clash.id }] })), /needed/);
  });

  it("brings Later back after a week, wherever he marked it", async () => {
    const env = makeEnv();
    await put(env, [{ ...card, noted: "Later" }, clash]);
    await choose(env, clash.id, "Later");
    await put(env, [{ ...card, noted: "Later" }, clash], T + 6 * DAY);
    assert.deepEqual((await view(env, T + 6 * DAY)).map((c) => c.decision), ["Later", "Later"]);
    assert.deepEqual((await view(env, T + 7 * DAY)).map((c) => c.decision), [null, null]);
  });

  it("refuses private details, bad links and half-filled cards, and saves none of that batch", async () => {
    const env = makeEnv();
    for (const bad of [{ why: "Patient: Jane Citizen UMRN Z1234567" }, { link: "http://example.test" }, { link: "https://a:b@example.test" }, { from: "2027-02-31" }, { title: "" }, { what: "x".repeat(1501) }, { noted: "open" }, { noted: "Looks right" }, { kind: "other" }]) {
      await assert.rejects(put(env, [clash, { ...card, ...bad }]), JSON.stringify(bad));
    }
    await assert.rejects(put(env, [{ ...clash, said: clash.said.slice(1) }]), /two sources/);
    await assert.rejects(put(env, [card, card]), /twice/);
    assert.equal((await view(env)).length, 0);
  });

  it("gives agents no way to choose, keeps each kind's own choices, and closes without erasing", async () => {
    const env = makeEnv();
    await put(env, [{ ...card, choice: "Fine as is", decision: "Fine as is" }, clash]);
    assert.ok((await view(env)).every((c) => c.decision === null));
    await assert.rejects(libraryReviewOp(env, JSON.stringify({ op: "choose", id: card.id, choice: "Fine as is" })), /op must be/);
    await assert.rejects(choose(env, clash.id, "Needs updating"), /invalid_body/);
    await choose(env, card.id, "Needs updating");
    await libraryReviewOp(env, JSON.stringify({ op: "close", id: card.id }));
    assert.deepEqual((await view(env)).map((c) => c.id), [clash.id]);
    await put(env, [card], T + H);
    assert.equal((await view(env, T + H)).find((c) => c.id === card.id).decision, "Needs updating");
  });

  it("is served on the hub host, only to the signed-in owner", async () => {
    assert.ok(hubHostRouteAllowed("GET", LIBRARY_REVIEW_PATH) && hubHostRouteAllowed("POST", LIBRARY_REVIEW_PATH) && !hubHostRouteAllowed("DELETE", LIBRARY_REVIEW_PATH));
    assert.ok(isLibraryReviewItem({ source: "library-review" }) && !isLibraryReviewItem({ source: "library-review", target: "paperclip" }) && !isLibraryReviewItem({ source: "mcp" }));
    const env = { ...makeEnv(), EDGE_HUB_TOKEN: "fixture-token-long-enough", ACCESS_TEAM_DOMAIN: "x.cloudflareaccess.com", HUB_ACCESS_AUD: "o" } as unknown as Env;
    for (const headers of [{}, { authorization: "Bearer fixture-token-long-enough" }] as Array<Record<string, string>>) {
      const r = await worker.fetch(new Request(`https://hub.joshsimpson.me${LIBRARY_REVIEW_PATH}`, { headers }), env, { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext);
      assert.ok(r.status === 401 || r.status === 403, String(r.status));
    }
  });
});
