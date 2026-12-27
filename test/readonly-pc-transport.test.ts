import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchReadonlyPcResponse, parseReadonlyPcReceipt, protectReadonlyPcReceipt } from "../src/readonlyPcTransport.ts";
const url = "https://synthetic.invalid/api/pc-cmd/readonly";
const init: RequestInit = { method: "POST", body: "{}" };
const fake = (response: Response): typeof fetch => (async () => response) as typeof fetch;
test("valid bounded receipt", async () => {
  const res = await fetchReadonlyPcResponse(url, init, fake(Response.json({ok:true, uptime:10})), 100);
  assert.equal(res.ok, true);
  if (res.ok) assert.deepEqual(parseReadonlyPcReceipt(res.rawText), {ok:true,output:{ok:true,uptime:10}});
});
test("one timeout bounds fetch even ignoring abort; never retries", async () => {
  let calls=0;
  const result=await fetchReadonlyPcResponse(url, init, (async()=>{calls++; return new Promise(()=>{});}) as typeof fetch, 10);
  assert.deepEqual(result,{ok:false,status:0,failure:"timeout"}); assert.equal(calls,1);
});
test("body deadline remains active even after headers", async () => {
  let cancelled=false; const body=new ReadableStream({cancel(){cancelled=true;}});
  const result=await fetchReadonlyPcResponse(url,init,fake(new Response(body)),10);
  assert.deepEqual(result,{ok:false,status:0,failure:"timeout"}); assert.equal(cancelled,true);
});
test("body read rejection cannot report success", async () => {
  const body=new ReadableStream({start(c){c.error(new Error("synthetic body fault"));}});
  assert.deepEqual(await fetchReadonlyPcResponse(url,init,fake(new Response(body)),100),{ok:false,status:200,failure:"response_invalid"});
});
test("oversized raw stream rejected", async () => {
  assert.deepEqual(await fetchReadonlyPcResponse(url,init,fake(new Response("a".repeat(65*1024))),100),{ok:false,status:200,failure:"response_invalid"});
});
test("bad and empty JSON receipts fail closed", async () => {
  for (const x of ["","not json","null","[]","{}",'{"ok":false}','{"ok":true,"data":"'+ "x".repeat(4000)+'"}']) assert.equal(parseReadonlyPcReceipt(x).ok,false);
});
test("redirect, scope, rate and outage return classification without upstream body or retry", async () => {
  for (const [status, failure] of [[302,"auth_or_policy"],[401,"auth_or_policy"],[403,"auth_or_policy"],[429,"rate_limited"],[502,"transport"],[503,"transport"],[504,"transport"],[500,"upstream"],[400,"upstream"]] as const) {
    let count=0;
    const fetcher=(async (_url, options) => {count++; assert.equal(options?.redirect,"manual"); assert.equal(String(_url),url); return new Response("synthetic omitted error", {status});}) as typeof fetch;
    const result=await fetchReadonlyPcResponse(url,init,fetcher,100);
    assert.deepEqual(result,{ok:false,status,failure}); assert.equal(count,1);
  }
});
test("network rejection returns one attempt, transport unknown", async () => {
  let count=0;
  assert.deepEqual(await fetchReadonlyPcResponse(url,init,(async()=>{count++;throw new Error("offline");}) as typeof fetch,100),{ok:false,status:0,failure:"transport"}); assert.equal(count,1);
});
test("late response body after timeout is cancelled without replay", async () => {
  let cancelled=false, calls=0;
  const fetcher=(async()=>{calls++; await new Promise(resolve=>setTimeout(resolve,30)); return new Response(new ReadableStream({cancel(){cancelled=true;}}));}) as typeof fetch;
  assert.deepEqual(await fetchReadonlyPcResponse(url,init,fetcher,5),{ok:false,status:0,failure:"timeout"});
  await new Promise(resolve=>setTimeout(resolve,50)); assert.equal(cancelled,true); assert.equal(calls,1);
});

test("escaped decoded synthetic label is screened before redaction", () => {
  const raw = '{"ok":true,"\\u006d\\u0072\\u006e":"SYNTHETIC-NOT-A-RECORD"}';
  const steps: string[] = [];
  const result = protectReadonlyPcReceipt(raw, {
    checkRaw(value) { steps.push("raw"); assert.equal(value.includes("mrn"), false); return { blocked: false }; },
    checkObject(value) { steps.push("object"); assert.equal((value as Record<string,unknown>).mrn, "SYNTHETIC-NOT-A-RECORD"); return { blocked: true }; },
    redact() { throw new Error("must not redact or return blocked data"); },
  });
  assert.deepEqual(steps, ["raw","object"]);
  assert.deepEqual(result, {ok:false,failure:"blocked_patient_store_send_filter"});
});
test("safe decoded JSON is redacted only after both checks", () => {
  const raw = '{"ok":true,"\\u0078":"synthetic-marker"}';
  const steps: string[] = [];
  const result = protectReadonlyPcReceipt(raw, {
    checkRaw() { steps.push("raw"); return {blocked:false}; },
    checkObject() { steps.push("object"); return {blocked:false}; },
    redact(value) { steps.push("redact"); assert.equal(value.includes('"x"'), true); return value.replace("synthetic-marker","[redacted]"); },
  });
  assert.deepEqual(steps, ["raw","object","redact"]);
  assert.deepEqual(result,{ok:true,output:{ok:true,x:"[redacted]"}});
});
test("filter exception or redaction invalidating JSON fails closed", () => {
  const raw='{"ok":true}';
  assert.deepEqual(protectReadonlyPcReceipt(raw,{checkRaw(){throw new Error("synthetic");},checkObject(){return {blocked:false};},redact(s){return s;}}),{ok:false,failure:"response_invalid"});
  assert.deepEqual(protectReadonlyPcReceipt(raw,{checkRaw(){return {blocked:false};},checkObject(){return {blocked:false};},redact(){return "[";}}),{ok:false,failure:"response_invalid"});
});
