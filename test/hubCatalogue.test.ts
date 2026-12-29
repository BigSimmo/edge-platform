import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { afterEach, it } from "node:test";
import worker from "../src/index.ts";
import { CATALOGUE_URL, loadCatalogue, parseCatalogue } from "../src/hubCatalogue.ts";
import { hubHostRouteAllowed } from "../src/hub.ts";
import { HUB_JS } from "../src/hubPage.ts";
import type { Env } from "../src/types.ts";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const now = Date.parse("2026-12-21T18:00:00Z");
const env = { GITHUB_LEDGER_READ_TOKEN: "fixture-ledger" } as Env;
const sample = {
  edition: "b37c5a0603aa4a14", runAt: "2026-12-21T17:45:00Z", stage: "report", exitCode: 0,
  agents: 26, suggestions: 3, sourceErrors: 0, coverageLoss: false, mode: "report",
};

function respond(value: object, status = 200) {
  globalThis.fetch = async () => new Response(JSON.stringify(value), { status });
}

it("reports missing and stale runs as amber, even with a fresh fetch", async () => {
  respond({}, 404);
  assert.deepEqual(await loadCatalogue(env, now), { status: "amber", reason: "missing", data: null });
  respond({ ...sample, runAt: "2026-12-21T16:00:00Z" });
  assert.equal((await loadCatalogue(env, now)).reason, "stale");
  respond({ ...sample, stage: "scan", exitCode: null });
  assert.deepEqual((await loadCatalogue(env, now)).status, "amber");
});

it("reports failure, coverage loss and source errors then shows verified recovery", async () => {
  for (const [patch, reason] of [
    [{ exitCode: -1073741510 }, "failed"],
    [{ coverageLoss: true }, "coverage_loss"],
    [{ sourceErrors: 1 }, "source_errors"],
  ] as const) {
    respond({ ...sample, ...patch });
    const result = await loadCatalogue(env, now);
    assert.equal(result.status, "red");
    assert.equal(result.reason, reason);
  }
  for (const mode of ["report", "publish"] as const) {
    respond({ ...sample, mode, stage: mode });
    const result = await loadCatalogue(env, now);
    assert.equal(result.status, "green");
    assert.equal(result.data?.mode, mode);
  }
});

it("requires known coverage counts and a successful stage for the reported mode", async () => {
  for (const patch of [
    { agents: 0 }, { agents: null }, { suggestions: null }, { exitCode: null },
    { stage: "exit" }, { stage: "check" }, { stage: "publish" },
  ]) {
    respond({ ...sample, ...patch });
    const result = await loadCatalogue(env, now);
    assert.equal(result.status, "amber");
    assert.equal(result.reason, "incomplete");
  }
  respond({ ...sample, suggestions: 0 });
  assert.equal((await loadCatalogue(env, now)).status, "green");
  respond({ ...sample, agents: 0, suggestions: null, coverageLoss: true });
  assert.equal((await loadCatalogue(env, now)).status, "red");
});

it("accepts only the capped status schema and does not echo invalid fields", async () => {
  for (const patch of [
    { edition: "fixture arbitrary text" }, { exitCode: 1.5 }, { suggestions: -1 }, { agents: 1_000_001 },
    { runAt: "2026-02-30T00:00:00Z" }, { runAt: "2026-12-21T17:45:00+08:00" },
    { mode: "write" }, { stage: "fixture arbitrary text" }, { sourceErrors: "0" },
    { extra: "fixture arbitrary text" },
  ]) {
    assert.equal(parseCatalogue({ ...sample, ...patch }), null);
  }
  const { sourceErrors, ...missingField } = sample;
  assert.equal(parseCatalogue(missingField), null);
  assert.equal(parseCatalogue({ ...sample, runAt: "2026-12-21T17:45:00+00:00" })?.runAt, "2026-12-21T17:45:00.000Z");
  assert.equal(parseCatalogue({ ...sample, runAt: "2026-12-21T17:45:00.1234567Z" })?.runAt, "2026-12-21T17:45:00.123Z");
  globalThis.fetch = async () => new Response(" ".repeat(5000) + JSON.stringify(sample));
  assert.deepEqual(await loadCatalogue(env, now), { status: "amber", reason: "invalid", data: null });
});

it("fetches only the fixed repository path with the dedicated ledger credential", async () => {
  const seen: string[] = [];
  globalThis.fetch = async (url, init) => {
    assert.equal(url, CATALOGUE_URL);
    assert.equal(init?.method, "GET");
    assert.equal(init?.redirect, "error");
    const auth = new Headers(init?.headers).get("authorization");
    if (auth) seen.push(auth);
    return new Response(JSON.stringify(sample));
  };
  const other = { EDGE_HUB_TOKEN: "fixture-edge", GITHUB_RULES_READ_TOKEN: "fixture-rules" };
  assert.equal((await loadCatalogue(other as Env, now)).reason, "unavailable");
  assert.equal(seen.length, 0);
  await loadCatalogue({ ...other, ...env } as Env, now);
  await loadCatalogue({ ...other, SS_GITHUB_LEDGER_READ_TOKEN: { get: async () => "fixture-store" } } as Env, now);
  assert.deepEqual(seen, ["Bearer fixture-ledger", "Bearer fixture-store"]);
});

it("guards Catalogue on both dashboard hosts and makes HEAD a read-free probe", async () => {
  const path = "/hub-api/catalogue";
  assert.equal(hubHostRouteAllowed("GET", path), true);
  assert.equal(hubHostRouteAllowed("POST", path), false);
  assert.doesNotThrow(() => new Function(HUB_JS));
  assert.match(HUB_JS, /\['s',catalogueCard\(\)\]/);
  assert.match(HUB_JS, /getJ\('\/hub-api\/catalogue'/);
  const team = "catalogue-fixture.cloudflareaccess.com";
  const aud = "owner-audience";
  const certsUrl = `https://${team}/cdn-cgi/access/certs`;
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const signed = b64({ alg: "RS256", kid: "cat-fixture" }) + "." + b64({
    aud, email: "fixture-owner@example.test", iss: `https://${team}`, exp: Math.floor(Date.now() / 1000) + 60,
  });
  const ownerJwt = signed + "." + sign("sha256", Buffer.from(signed), privateKey).toString("base64url");
  let reads = 0;
  globalThis.fetch = async (url) => {
    if (String(url) === certsUrl) {
      return Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "cat-fixture", alg: "RS256" }] });
    }
    reads++;
    return new Response(JSON.stringify({ ...sample, runAt: new Date(Date.now() - 60_000).toISOString() }));
  };
  const configured = { ...env, EDGE_HUB_TOKEN: "fixture-dashboard", ACCESS_TEAM_DOMAIN: team, HUB_ACCESS_AUD: aud } as Env;
  const get = (host: string, method: string, auth: "none" | "bearer" | "access" = "none", config = configured) => {
    const headers = auth === "access"
      ? { "cf-access-jwt-assertion": ownerJwt }
      : auth === "bearer"
        ? { authorization: "Bearer fixture-dashboard" }
        : undefined;
    return worker.fetch(new Request("https://" + host + path, { method, headers }), config, {} as ExecutionContext);
  };
  for (const [host, auth] of [["hub.joshsimpson.me", "access"], ["edge.joshsimpson.me", "bearer"]] as const) {
    assert.equal((await get(host, "GET")).status, 401);
    const head = await get(host, "HEAD", auth);
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("cache-control"), "no-store");
    assert.equal(await head.text(), "");
  }
  assert.equal((await get("hub.joshsimpson.me", "GET", "bearer")).status, 401);
  assert.equal((await get("hub.joshsimpson.me", "GET", "bearer", { ...configured, HUB_ACCESS_AUD: undefined })).status, 401);
  assert.equal((await get("hub.joshsimpson.me", "POST", "access")).status, 404);
  assert.equal(reads, 0);
  const response = await get("hub.joshsimpson.me", "GET", "access");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const view = await response.json() as { status: string; data?: { mode?: string } };
  assert.equal(view.status, "green");
  assert.equal(view.data?.mode, "report");
  assert.equal(reads, 1);
});
