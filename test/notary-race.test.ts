// Reproduction from the independent review of PR 99: two copies of one "yes" in flight, the owner says "no" between them.
import { TEST_PLAIN_TARGETS } from "./plain-targets.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import { notarise, type NotaryEnv } from "../src/notaryWorker.ts";

const OWNER = 5550001, BOT = "1111111";
const seed = createHash("sha256").update("synthetic notary key").digest();
function d1(db: DatabaseSync, gate: { n: number; hold?: Promise<void>; reached?: () => void }) {
  return {
    prepare(sql: string) {
      const bound = (args: any[]) => ({
        sql, args,
        async run() { return { meta: { changes: Number(db.prepare(sql).run(...args).changes) } }; },
        async first(c?: string) { const r = db.prepare(sql).get(...args) as any; return (c ? r?.[c] : r) ?? null; },
      });
      return { ...bound([]), bind(...a: any[]) { return bound(a); } };
    },
    async batch(st: any[]) {
      if (st.length === 2) {
        // Hold the first copy until the second has also passed its checks, then hold the second until released.
        gate.n++;
        if (gate.n === 1) await gate.second;
        if (gate.n >= 2 && gate.hold && !gate.done) { gate.done = true; gate.reached?.(); await gate.hold; }
      }
      db.exec("BEGIN"); const out = []; for (const s of st) out.push(await s.run()); db.exec("COMMIT"); return out;
    },
  } as any;
}
it("a duplicate in-flight yes cannot bring back a record the owner withdrew", async () => {
  const db = new DatabaseSync(":memory:");
  let release!: () => void; let reached!: Promise<void>;
  const gate: any = { n: 0, hold: new Promise<void>((r) => (release = r)) };
  reached = new Promise<void>((r) => (gate.reached = r));
  gate.second = reached;
  const env: NotaryEnv = { OPS_DB: d1(db, gate), NOTARY_SIGNING_KEY: seed.toString("base64"), NOTARY_BOTS: JSON.stringify({ [BOT]: "hermes-cloud" }), NOTARY_OWNER_TELEGRAM_IDS: String(OWNER), NOTARY_YES_WITHOUT_REPLY: TEST_PLAIN_TARGETS };
  const T = 1_900_000_000;
  const ask = { message_id: 10, date: T, chat: { id: OWNER, type: "private" }, from: { id: Number(BOT), is_bot: true }, text: "Restart worker?\nApproval ref: target=w step=restart" };
  await notarise(env, BOT, "sendMessage", JSON.stringify({ ok: true, result: ask }), T * 1000);
  const yes = { update_id: 1, message: { message_id: 11, date: T + 5, chat: { id: OWNER, type: "private" }, from: { id: OWNER }, text: "yes", reply_to_message: ask } };
  const no = { update_id: 2, message: { message_id: 12, date: T + 20, chat: { id: OWNER, type: "private" }, from: { id: OWNER }, text: "no", reply_to_message: ask } };
  const now = (T + 30) * 1000;
  const body = JSON.stringify({ ok: true, result: [yes] });
  const r1 = notarise(env, BOT, "getUpdates", body, now);
  const r2 = notarise(env, BOT, "getUpdates", body, now);   // agent re-fetches same offset concurrently
  // let the second copy reach its held batch
  await reached; await Promise.race([r1, r2]);   // whichever copy was let through first
  assert.equal((db.prepare("SELECT count(*) c FROM approvals").get() as any).c, 1, "first copy signed");
  await notarise(env, BOT, "getUpdates", JSON.stringify({ ok: true, result: [no] }), now);
  release(); await Promise.all([r1, r2]);
  const c = (db.prepare("SELECT count(*) c FROM approvals").get() as any).c;
  assert.equal(c, 0, "record resurrected after owner said no");
});
