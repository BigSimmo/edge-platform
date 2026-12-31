// Run with node scripts/owner-approval-runtime.mjs. All subrequests terminate in this process.
import assert from "node:assert/strict";
import { createHash, createPrivateKey, createPublicKey, randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import { Miniflare, Response, convertV4MiniflareOptions } from "miniflare";

const origin = "https://owner.invalid", bot = "1111111", chat = 5550001, target = "josa993-check";
const api = origin + "/api/approvals", path = api + "?target=" + target + "&step=verify";
const seed = randomBytes(32);
const key = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420","hex"), seed]), format:"der", type:"pkcs8" });
const pub = createPublicKey(key).export({ format:"der", type:"spki" }).subarray(-32).toString("base64");
const lookup = randomUUID(), issuer = randomUUID(), claim = randomUUID();
const bindings = {
  OWNER_APPROVAL_BOT_ID: bot, OWNER_APPROVAL_CHAT_ID: String(chat), OWNER_APPROVAL_ORIGIN: origin,
  OWNER_APPROVAL_BOT_TOKEN: bot + ":synthetic_for_offline_tests_only", OWNER_APPROVAL_ISSUER_TOKEN: issuer,
  OWNER_APPROVAL_RECIPIENT_TOKEN: lookup, NOTARY_SIGNING_KEY: seed.toString("base64"), NOTARY_KEY_ID:"fixture",
  APPROVAL_PUBLIC_KEYS: JSON.stringify({fixture:pub}),
  APPROVAL_CLAIM_KEYS: JSON.stringify({[target]:createHash("sha256").update(claim).digest("hex")}),
};
const bundle = await build({entryPoints:["src/ownerApprovalBoundary.ts"],format:"esm",bundle:true,write:false,external:["cloudflare:*"]});
let fail = false, stopped = false, uncertain = false, counter = 100, seq = 50;
const sent = [], updates = [], offsets = [];
function reply(ask, text, extra = {}) {
  const message = { message_id:++counter, chat:ask.chat, from:{id:chat,is_bot:false}, date:ask.date+1,
    text, reply_to_message:ask, ...extra };
  updates.push({update_id:++seq, message});
  return message;
}
const options = {
  name:"held", modules:true, script:bundle.outputFiles[0].text, compatibilityDate:"2026-11-28",
  unsafeInspectDurableObjects:true, // Miniflare only, to assert the private synthetic ledger after a claim.
  durableObjects:{OWNER_APPROVAL_STATE:{className:"OwnerApprovalState",useSQLite:true}}, bindings,
  outboundService:async req => {
    assert.equal(req.headers.get("authorization"), null);
    if (req.url === "https://edge.joshsimpson.me/api/estop/state") {
      return Response.json({stopped,corrupt:false,server_time:new Date().toISOString()});
    }
    assert.equal(req.method,"POST");
    const base = "https://api.telegram.org/bot"+bindings.OWNER_APPROVAL_BOT_TOKEN+"/";
    const body = await req.json();
    if (req.url === base+"sendMessage") {
      assert.equal(body.chat_id,String(chat));
      assert.equal(body.text, "Verify the temporary test marker?\nApproval ref: target=josa993-check step=verify");
      assert.equal(body.reply_markup.force_reply,true);
      const msg = {message_id:++counter,date:Math.floor(Date.now()/1000)-4,chat:{id:chat,type:"private"},
        from:{id:Number(bot),is_bot:true},text:body.text};
      sent.push(msg);
      if (uncertain) return new Response(null,{status:503});
      return Response.json({ok:true,result:msg});
    }
    assert.ok(req.url === base+"getUpdates");
    offsets.push(body.offset);
    if (fail) return new Response(null,{status:503});
    return Response.json({ok:true,result:updates.filter(u=>u.update_id>=body.offset)});
  },
};
const mf = new Miniflare(convertV4MiniflareOptions(options));
const send = (url, bearer, body, claimKey) => mf.dispatchFetch(url,{
  method:body ? "POST":"GET", headers: { Authorization:"Bearer "+bearer, "Content-Type":"application/json",
    ...(claimKey ? {"X-Approval-Claim-Key":claimKey} : {}) }, body:body ? JSON.stringify(body):undefined,
});
const ask = (nonce=randomUUID())=>send(api+"/ask",issuer,{nonce});
const lookupResult = async () => {
  const response = await send(path,lookup);
  return response.status === 200 ? response.json() : null;
};
async function waitFor(test, description) {
  const end = Date.now()+25_000;
  do {
    const result = await test();
    if (result) return result;
    await delay(100);
  } while(Date.now()<end);
  throw new Error("Timed out: "+description);
}
const consume = rec => send(api+"/claim",lookup,{id:rec.id,sig:rec.sig,target,step:"verify"},claim);
try {
  assert.equal((await ask()).status,503);
  assert.equal(sent.length,0);
  bindings.OWNER_APPROVAL_ENABLED = "true";
  await mf.setOptions(convertV4MiniflareOptions(options));
  for (const wrong of [lookup,claim]) assert.equal((await send(api+"/ask",wrong,{nonce:randomUUID()})).status,401);
  assert.equal((await send(path,issuer)).status,401);
  assert.equal((await send(api+"/ask",issuer,{nonce:randomUUID(),text:"override"})).status,400);
  stopped=true;
  assert.equal((await ask()).status,503);
  stopped=false;
  assert.equal(sent.length,0);
  fail=true;
  const nonces = [randomUUID(), randomUUID()];
  const race = await Promise.all(nonces.map(n => ask(n)));
  assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);
  const i = race.findIndex(r=>r.status===200);
  const nonce = nonces[i], first = race[i];
  const original = (await first.json()).request_id;
  assert.equal((await (await ask(nonce)).json()).request_id,original);
  assert.equal(sent.length,1);
  assert.equal((await ask()).status,409);
  const a=sent[0];
  reply(a,"yes",{from:{id:chat+1,is_bot:false}});
  reply(a,"yes",{forward_origin:{type:"user"}});
  reply(a,"yes",{reply_to_message:{...a,text:"different question"}});
  reply(a,"yes");
  await waitFor(()=>offsets.length,"initial poll");
  assert.equal(await lookupResult(),null);
  assert.equal((await ask()).status,409);
  fail=false;
  await waitFor(async()=> (await lookupResult())?.records.length === 1, "durable retry");
  assert.deepEqual(offsets.slice(0,2),[0,0]);
  assert.equal((await ask()).status,200);
  const b=sent.at(-1);
  reply(b,"no");
  const decision = await waitFor(async()=>{const d=await lookupResult();return d?.declines.length && d;}, "two signed outcomes");
  assert.equal(decision.records.length,1);
  assert.equal(decision.records[0].request_id,original);
  assert.equal(decision.records[0].msg_ref,"telegram:"+bot+":"+updates[3].message.message_id);
  assert.equal(decision.declines[0].kind,"owner_declined");
  assert.equal((await consume(decision.declines[0])).status,409);
  const winner = decision.records[0];
  // Only the disposable Miniflare ledger is mutated for the three failure cases.
  const store = await mf.unsafeGetDurableObjectStorage("held","OwnerApprovalState",{name:target});
  const saved = (await store.exec("SELECT cursor FROM owner_poll"))[0];
  await store.exec("UPDATE owner_poll SET busy = 1");
  assert.equal((await consume(winner)).status,503);
  await store.exec("UPDATE owner_poll SET busy = 0, last_ok = ?",Date.now()-60_000);
  assert.equal((await consume(winner)).status,503);
  await store.exec("DELETE FROM owner_poll");
  assert.equal((await consume(winner)).status,503);
  await store.exec("INSERT INTO owner_poll VALUES (1, ?, 0, ?)",saved.cursor,Date.now()-1000);
  assert.deepEqual((await Promise.all([consume(winner),consume(winner)])).map(r=>r.status).sort(),[201,409]);
  const expectedOffset=seq+1;
  reply(a,"no");
  assert.equal((await ask()).status,200);
  const c=sent.at(-1);
  reply(c,"yes");
  reply(c,"decline");
  const count=offsets.length;
  await waitFor(()=>offsets.length>count,"withdrawal batch");
  assert.equal(offsets.at(-1),expectedOffset);
  const after = await waitFor(lookupResult,"withdrawal complete");
  assert.equal(after.records.length,0);
  assert.equal(after.declines.length,1);
  // Inspect only the disposable local database. No diagnostic RPC exists on the Worker.
  const state = await store.exec("SELECT claimed, withdrawn, withdrawal_record FROM decisions WHERE request_id = ?", original);
  assert.equal(state[0].claimed,1);
  assert.equal(state[0].withdrawn,1);
  const withdrawal = JSON.parse(state[0].withdrawal_record);
  assert.equal(withdrawal.kind,"owner_declined");
  assert.equal(withdrawal.request_id,original);
  assert.equal((await store.exec("SELECT cursor FROM owner_poll"))[0].cursor,seq+1);
  await mf.unsafeEvictDurableObject("held","OwnerApprovalState",{name:target});
  assert.equal((await consume(winner)).status,409);
  assert.equal((await (await ask(nonce)).json()).request_id,original);
  assert.equal(sent.length,3);
  // Each fresh nonce follows a resolved ask. A stop may itself be an edit
  // of older text, or a reply to an unrelated message in the owner's chat.
  const ledger = await mf.unsafeGetDurableObjectStorage("held","OwnerApprovalState",{name:target});
  async function stopCase(mode, shouldWithdraw) {
    const response = await ask();
    assert.equal(response.status,200);
    const request = (await response.json()).request_id;
    const question = sent.at(-1);
    const yes = reply(question,"yes");
    const stop = {message_id:++counter, chat:question.chat, from:yes.from, text:"stop", date:yes.date+1};
    if (mode === "edited") {
      stop.edit_date = stop.date;
      stop.date -= 900;
    }
    if (mode === "unrelated") stop.reply_to_message = {...question,message_id:90001,text:"Other message"};
    if (mode === "old") stop.date = yes.date+600;
    if (mode === "stranger") stop.from = {...stop.from,id:chat+1};
    if (mode === "wrong-chat") stop.chat = {...stop.chat,id:chat+1};
    updates.push({update_id:++seq, [mode === "edited" ? "edited_message" : "message"]:stop});
    await waitFor(async()=> (await ledger.exec("SELECT cursor FROM owner_poll WHERE busy = 0"))[0]?.cursor===seq+1, mode);
    const [row] = await ledger.exec("SELECT claimed,withdrawn,record FROM decisions WHERE request_id = ?",request);
    assert.equal(row.withdrawn,Number(shouldWithdraw),mode);
    assert.equal(row.claimed,0);
    assert.equal((await consume(JSON.parse(row.record))).status,shouldWithdraw ? 409 : 201,mode);
  }
  await stopCase("edited",true);
  await stopCase("unrelated",true);
  await stopCase("old",false);
  await stopCase("stranger",false);
  await stopCase("wrong-chat",false);
  // An unambiguous, expired ask may yield to a new ask. A send with no
  // confirmed message ID stays blocked across a restart, even for a new nonce.
  const abandoned = randomUUID();
  assert.equal((await ask(abandoned)).status,200);
  assert.equal((await ask()).status,409);
  await ledger.exec("UPDATE owner_sends SET asked_at = ? WHERE nonce = ?",Date.now()-3_601_000,abandoned);
  uncertain=true;
  const unknown = randomUUID();
  assert.equal((await ask(unknown)).status,503);
  const attempts=sent.length;
  await mf.unsafeEvictDurableObject("held","OwnerApprovalState",{name:target});
  assert.equal((await ask(unknown)).status,409);
  assert.equal((await ask()).status,409);
  assert.equal(sent.length,attempts);
  console.log("PASS local Worker: held, callers, ESTOP, single pending ask, retry cursor, provenance, yes/no, poll gates, 201/409, stop window, post-claim evidence, expiry, uncertainty and replay after eviction");
} finally { await mf.dispose(); }
