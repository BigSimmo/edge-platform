import { test } from "node:test";
import assert from "node:assert/strict";
import { buildServer } from "../workers/mcp-control/src/index.ts";
import { observationOf, summarizeMonitorRows, normalizeReceiptTime, projectKnownUrl } from "../workers/mcp-control/src/monitor-summary.ts";
import type { GuardEnv } from "../workers/shared/guard.ts";

// Exercise the URL userinfo rejection without embedding credential-shaped URLs.
function withTestUserInfo(value: string) {
  const url = new URL(value);
  url.username = "USER_MARK";
  url.password = "PASS_MARK";
  return url.href;
}

const now = Date.parse("2026-12-27T08:00:00Z");
const base = {
  target: "paperclip-hub", url: "https://paperclip-mcp.joshsimpson.me/api/health", last_ok: 1, last_code: 200, last_latency_ms: 35, alerted_down: 0,
  consecutive_failures: 0, last_checked_at: new Date(now - 10).toISOString(),
};
const failed = (code: number) => ({ ...base, last_ok: 0, last_code: code, consecutive_failures: 1 });
test("C115 only calls a current, internally consistent receipt up", () => {
  assert.equal(observationOf(base, now).currentOk, true);
  assert.equal(observationOf(base, now).lastReceiptLatencyMs, 35);
  assert.equal(observationOf(base, now).observationAgeMs, 10);
  assert.equal(observationOf({ ...base, last_checked_at: new Date(now - 900_000).toISOString() }, now).observedStatus, "up");
  assert.equal(observationOf({ ...base, last_checked_at: new Date(now - 900_001).toISOString() }, now).currentOk, null);
  assert.equal(observationOf({ ...base, last_checked_at: undefined }, now).observedStatus, "unknown");
  assert.equal(observationOf({ ...base, last_checked_at: new Date(now + 1).toISOString() }, now).observedStatus, "unknown");
  assert.equal(observationOf({ ...base, last_code: 401 }, now).currentOk, null);
  assert.equal(observationOf({ ...base, target: undefined }, now).currentOk, null);
  assert.equal(observationOf({ ...base, target: "crosswalk-relay" }, now).observedStatus, "retired");
});
test("C115 error receipts classify without inferring upstream details", () => {
  for (const [http, category] of [
    [401, "authentication"], [403, "permission_or_policy"], [429, "rate_limit"],
    [0, "transport_or_unverified"], [503, "upstream_failure"], [200, "response_contract"],
  ] as const) {
    const observation = observationOf(failed(http), now);
    assert.equal(observation.lastFailureCategory, category);
    assert.equal(observation.currentOk, false);
  }
});
test("C115 stored observations never imply complete configured-target inventory", () => {
  assert.equal(summarizeMonitorRows([], now).monitorCoverage.allObservedActiveHealthy, false);
  assert.equal(summarizeMonitorRows([null as unknown as typeof base], now).monitorCoverage.unknown, 1);
  const malformed = summarizeMonitorRows([{ ...base, last_code: { body: 'DO_NOT_ECHO' } as unknown as number }], now);
  assert.equal(malformed.monitorCoverage.unknown, 1);
  assert.ok(!JSON.stringify(malformed).includes('DO_NOT_ECHO'));
  assert.equal(summarizeMonitorRows([base], now).monitorCoverage.configuredTargetsVerified, false);
  assert.equal(summarizeMonitorRows([base, { ...base, target: "crosswalk-relay" }], now).monitorCoverage.active, 1);
  assert.equal(summarizeMonitorRows([base, { ...base, target: "openclaw-cloud", url: "https://joshsimpson.me", last_checked_at: new Date(now - 900_001).toISOString() }], now).monitorCoverage.allObservedActiveHealthy, false);
});
test("C115 actual summary tool reads once through the existing mocked Edge client and withholds error text", async () => {
  const checked = new Date(Date.now() - 60_000).toISOString();
  const stale = new Date(Date.now() - 960_000).toISOString();
  const receipts = [
    { ...base, last_checked_at: checked },
    { ...base, target: "openclaw-cloud", url: "https://joshsimpson.me", last_checked_at: stale },
    { ...base, target: "crosswalk-relay", last_checked_at: stale },
    { ...failed(401), target: "mail-mcp", url: "https://mail-mcp.joshsimpson.me/health/deep", last_checked_at: checked, last_error: "DO_NOT_ECHO_SYNTHETIC_ERROR", extra: "DO_NOT_ECHO_EXTRA" },
  ];
  const requests: Request[] = [];
  const env = {
    EDGE_HUB_URL: "https://synthetic.invalid",
    EDGE_HUB: { fetch: async (request: Request) => { requests.push(request); return Response.json({ ok: true, inboxQueued: 2, monitors: receipts }); } },
  } as unknown as GuardEnv;
  // The committed a13-c115 mock loader exposes this registered-tool collection on its stub.
  const server = buildServer(env, ["control_monitor_summary"]) as unknown as {
    tools: Array<{ name: string; handler: (args: object) => Promise<{ content: Array<{ text: string }> }> }>
  };
  const tool = server.tools.find(item => item.name === "control_monitor_summary");
  assert.ok(tool);
  const payload = JSON.parse((await tool.handler({ includeHistory: true })).content[0].text);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, "GET");
  assert.equal(new URL(requests[0].url).pathname, "/api/status");
  assert.equal(payload.ok, true); // read succeeded: not a claim of fleet health.
  assert.equal(payload.includeHistory, true);
  assert.equal(payload.inboxQueued, 2);
  assert.equal(payload.monitorCoverage.up, 1);
  assert.equal(payload.monitorCoverage.stale, 1);
  assert.equal(payload.monitorCoverage.retired, 1);
  assert.equal(payload.monitorCoverage.active, 3);
  assert.equal(payload.monitorCoverage.allObservedActiveHealthy, false);
  assert.deepEqual(payload.monitors.map((m: { currentOk: unknown }) => m.currentOk), [true, null, null, false]);
  assert.equal(payload.monitors[1].last_ok, 1);
  assert.equal(payload.legacyLastOkIsHistorical, true);
  assert.equal(payload.monitors[3].last_error, "authentication");
  assert.equal(payload.legacyLastErrorIsCategoryOnly, true);
  assert.ok(!JSON.stringify(payload).includes("DO_NOT_ECHO"));
});

test("C115 strict calendar validation rejects rollover, future, invalid precision and malformed offset", () => {
  const march = Date.parse("2027-03-01T08:00:00Z");
  const march2 = Date.parse("2028-03-02T08:00:00Z");
  assert.equal(normalizeReceiptTime("2027-02-29T08:00:00Z", march), null);
  assert.equal(normalizeReceiptTime("2028-02-30T08:00:00Z", march2), null);
  assert.equal(normalizeReceiptTime("2027-03-01T24:00:00Z", march2), null);
  assert.equal(normalizeReceiptTime("2027-03-01T08:00:00.0001Z", march), null);
  assert.equal(normalizeReceiptTime("2027-03-01T08:00:00+24:00", march), null);
  assert.equal(normalizeReceiptTime("2027-03-01T08:00:00+08:77", march), null);
  assert.equal(normalizeReceiptTime("2028-02-29T08:00:00Z", march2), "2028-02-29T08:00:00.000Z");
  assert.equal(normalizeReceiptTime("2027-03-01T16:00:00+08:00", march), "2027-03-01T08:00:00.000Z");
  assert.equal(normalizeReceiptTime("2027-03-01T08:00:00.001Z", march), null);
  assert.equal(observationOf({...base,last_checked_at:"2027-02-29T08:00:00Z"}, march).currentOk, null);
  assert.equal(observationOf({...base,last_checked_at:"2027-03-01T15:45:00+08:00"}, march).currentOk, true);
  assert.equal(observationOf({...base,last_checked_at:"2027-03-01T15:44:59.999+08:00"}, march).observedStatus, "stale");
});
test("C115 only returns an exact known public URL for that configured target", () => {
  const valid = base.url;
  assert.equal(projectKnownUrl(base.target,valid),valid);
  assert.equal(projectKnownUrl("openclaw-cloud","https://joshsimpson.me/"),"https://joshsimpson.me");
  for (const unexpected of [
    withTestUserInfo("https://paperclip-mcp.joshsimpson.me/api/health"),
    valid+"?s=QUERY_MARK", valid+"#FRAGMENT_MARK", valid+"?", valid+"#",
    valid+"/PATH_MARK", "https://paperclip-mcp.joshsimpson.me/PATH_MARK/../api/health",
    "http://paperclip-mcp.joshsimpson.me/api/health", "file:///tmp/PATH_MARK",
    valid+"/"+"x".repeat(300), "https://unknown.example.invalid/api/health",
  ]) assert.equal(projectKnownUrl(base.target, unexpected), null, unexpected);
  assert.equal(projectKnownUrl("unknown",valid),null);
  assert.equal(projectKnownUrl("ward-flow",valid),null);
  assert.equal(observationOf({...base,url:valid+"?s=QUERY_MARK"},now).currentOk,null);
});
test("C115 mocked tool withholds invalid time and route markers and never labels them current", async (t) => {
  const nowMs=Date.parse("2027-03-01T08:00:00Z");
  t.mock.method(Date, "now", () => nowMs);
  const valid = "2027-03-01T08:00:00Z";
  const rows = [
    {...base,last_checked_at:"2027-02-29T08:00:00Z"},
    {...base,last_checked_at:"TIME_PAYLOAD_MARK"},
    {...base,last_checked_at:"2027-03-01T08:00:00.001Z"},
    {...base,last_checked_at:valid,url:withTestUserInfo("https://paperclip-mcp.joshsimpson.me/api/health")},
    {...base,last_checked_at:valid,url:base.url+"?QUERY_PAYLOAD_MARK"},
    {...base,last_checked_at:valid,url:base.url+"#FRAGMENT_PAYLOAD_MARK"},
    {...base,last_checked_at:valid,url:base.url+"/PATH_PAYLOAD_MARK"},
    {...base,last_checked_at:valid,target:"UNKNOWN_TARGET_MARK",url:"https://UNKNOWN_URL_MARK.invalid/UNKNOWN_PATH_MARK"},
    {...base,last_checked_at:"2027-03-01T16:00:00+08:00"},
    {...base,last_checked_at:"2027-03-01T15:44:59.999+08:00"},
  ];
  const env = {
    EDGE_HUB_URL:"https://synthetic.invalid",
    EDGE_HUB:{fetch:async () => Response.json({ok:true,monitors:rows})},
  } as unknown as GuardEnv;
  const server=buildServer(env,["control_monitor_summary"]) as unknown as {
    tools: Array<{name: string;handler:(args:object)=>Promise<{content:Array<{text:string}>}>}>
  };
  const tool=server.tools.find(item=>item.name==="control_monitor_summary");
  assert.ok(tool);
  const payload=JSON.parse((await tool.handler({})).content[0].text);
  assert.equal(payload.ok,true);
  assert.equal(payload.monitorCoverage.up,1);
  assert.equal(payload.monitorCoverage.stale,1);
  assert.equal(payload.monitorCoverage.unknown,8);
  assert.ok(payload.monitors.slice(0,8).every((r:{currentOk:unknown})=>r.currentOk===null));
  assert.ok(payload.monitors.slice(0,3).every((r:{last_checked_at:unknown})=>r.last_checked_at===null));
  assert.ok(payload.monitors.slice(3,8).every((r:{url:unknown})=>r.url===null));
  assert.equal(payload.monitors[8].last_checked_at,"2027-03-01T08:00:00.000Z");
  assert.equal(payload.monitors[8].url,base.url);
  assert.equal(payload.monitors[8].currentOk,true);
  assert.ok(!JSON.stringify(payload).includes("_MARK"));
});

test("C115 normal probes require 200; only named real-action probes may report contract-validated 2xx", () => {
  for (const code of [201, 204, 206]) {
    const receipt = observationOf({...base,last_code:code},now);
    assert.equal(receipt.observedStatus,"unknown");
    assert.equal(receipt.currentOk,null);
  }
  const tools = {...base,target:"mail-mcp-tools",url:"https://mail-mcp.joshsimpson.me/mcp"};
  assert.equal(observationOf({...tools,last_code:201},now).currentOk,true);
  assert.equal(observationOf({...tools,last_code:204},now).currentOk,null);
  assert.equal(observationOf({...tools,last_code:205},now).currentOk,null);
  assert.equal(observationOf({...tools,last_code:201,last_ok:0,consecutive_failures:1},now).currentOk,false);
  const spoof={...tools,target:"unknown-tools"};
  assert.equal(observationOf({...spoof,last_code:201},now).currentOk,null);
});
test("C115 malformed or out-of-range numeric fields never create a current receipt or echo invalid historical fields", () => {
  const cases = [
    ["last_ok",2],["last_ok",-1],["last_ok","1"],["last_ok",true],
    ["last_code",99],["last_code",600],["last_code",200.5],["last_code",NaN],
    ["last_latency_ms",-1],["last_latency_ms",Infinity],["last_latency_ms",86_400_001],["last_latency_ms",1.5],
    ["consecutive_failures",-1],["consecutive_failures",2_147_483_648],["consecutive_failures",0.5],
    ["alerted_down",2],["alerted_down",-1],["alerted_down",true],
  ] as const;
  for (const [field,value] of cases) {
    const row={...base,[field]:value};
    const summary=summarizeMonitorRows([row],now);
    assert.equal(summary.monitors[0].currentOk,null,field);
    assert.equal(summary.monitors[0].observedStatus,"unknown",field);
    assert.equal((summary.monitors[0] as Record<string,unknown>)[field],undefined,field);
  }
});
test("C115 invalid identity or route remains unknown even when the stored timestamp is old", () => {
  const old = new Date(now-900_001).toISOString();
  const cases=[
    {...base,target:"unknown",last_checked_at:old},
    {...base,url:base.url+"?synthetic",last_checked_at:old},
    {...base,last_code:201,last_checked_at:old},
    {...base,alerted_down:5,last_checked_at:old},
  ];
  for(const row of cases) {
    const observed=observationOf(row,now);
    assert.equal(observed.observedStatus,"unknown");
    assert.equal(observed.observationAgeMs,null);
  }
  assert.equal(observationOf({...base,last_checked_at:old},now).observedStatus,"stale");
  assert.equal(observationOf({...base,target:"crosswalk-relay",last_checked_at:old},now).observedStatus,"retired");
});
