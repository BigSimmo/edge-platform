/** Made-up data only: invented feed address, ids, names and events. */
import { LIBRARY_STATE_KEY, LIBRARY_STATE_PATH } from "../src/hubLibraryState.ts";
import { LIBRARY_CORRECTED_KEY } from "../src/libraryHides.ts";
import { after, afterEach, before, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import {
  handleHubLiveRead, LIBRARY_COUNTS_PATH, LIBRARY_LAST_KEY, LIBRARY_MAX_BYTES, LIBRARY_SWITCH_KEY, MY_WEEK_PATH, ROSTER_KEY,
  ROSTER_MAX_BYTES, WEEK_SWITCH_KEY, MAIL_PATH, MAIL_SWITCH_KEY, TODOS_PATH, TODOS_SWITCH_KEY,
} from "../src/hubLiveReads.ts";
import { hubHostRouteAllowed } from "../src/hub.ts";
import worker from "../src/index.ts";
import type { Env } from "../src/types.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const enc = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
function jwt(aud = "hub-aud", email: string | undefined = "owner@example.test") {
  const body = `${enc({ alg: "RS256", kid: "live-fixture" })}.${enc({ aud, email, iss: "https://live-fixture.cloudflareaccess.com", exp: Math.floor(Date.now() / 1000) + 3600 })}`;
  return `${body}.${sign("sha256", Buffer.from(body), privateKey).toString("base64url")}`;
}

const fakeToken = "ghp_" + "0123456789abcdefghij" + "0123456789abcdef";
const NOW = Date.parse("2030-01-01T02:00:00Z"); // 10:00 on Tue 1 Jan 2030 in Perth
const FEED = "https://roster.example.com/feed.json";
const LIB = "https://library.example.com/mcp";
const COLLEAGUE = "Quillon Vantreight";

type Reply = () => Response | Promise<Response>;
let replies: Record<string, Reply> = {};
let calls: { url: string; init?: RequestInit }[] = [];
let asked: [string, unknown?][] = [];
let gate: { calendars: () => unknown; todos: () => unknown; mail: () => unknown };
const gateway = {
  calendars: async (args: unknown) => { asked.push(["calendars", args]); return gate.calendars(); },
  todos: async () => { asked.push(["todos"]); return gate.todos(); },
  mail: async () => { asked.push(["mail"]); return gate.mail(); },
};
let logged: string[] = [];
const realFetch = globalThis.fetch;

const tool = (data: unknown): Reply => () => Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(data) }] } });
const hang: Reply = () => new Promise<Response>(() => {});

function kv(values: Record<string, string>) {
  const store = new Map(Object.entries(values));
  const puts: [string, string][] = [];
  return { store, puts, get: async (k: string) => store.get(k) ?? null, put: async (k: string, v: string) => { puts.push([k, v]); store.set(k, v); } };
}
const SWITCHES = { [LIBRARY_SWITCH_KEY]: "on", [WEEK_SWITCH_KEY]: "on", [TODOS_SWITCH_KEY]: "on", [MAIL_SWITCH_KEY]: "on", [ROSTER_KEY]: JSON.stringify({ url: FEED, employee: "me" }) };
function setup(values: Record<string, string> = SWITCHES, extra: Record<string, unknown> = {}) {
  const store = kv(values);
  const env = {
    OAUTH_KV: store, ACCESS_TEAM_DOMAIN: "live-fixture.cloudflareaccess.com", HUB_ACCESS_AUD: "hub-aud", ACCESS_AUD: "dash-aud", EDGE_HUB_TOKEN: "bearer-fixture",
    CLINICAL_RAG_URL: "https://library.example.com", CLINICAL_RAG_TOKEN: "lib-key", GATEWAY_READS: gateway, MAIL_MCP_TOKEN: "pc-mail-key",
    CF_ACCESS_CLIENT_ID: "cid", CF_ACCESS_CLIENT_SECRET: "csecret", ...extra,
  } as unknown as Env;
  return { env, store };
}
async function read(env: Env, path: string, opts: { now?: number; limitMs?: number } = {}) {
  const req = new Request(`https://hub.joshsimpson.me${path}`, { headers: { "cf-access-jwt-assertion": jwt() } });
  const res = await handleHubLiveRead(req, env, { limitMs: opts.limitMs ?? 2000, storeLimitMs: 200, now: () => opts.now ?? NOW });
  assert.equal(res.headers.get("cache-control"), "no-store");
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as any };
}

const library = (over: Record<string, unknown> = {}) => ({
  ok: true, total_docs: 120, bucket_counts: { SECRETBUCKET: 120 }, topic_counts: { mood: 30, sleep: 45 }, overdue_count: 7,
  overdue_docs: [{ title: "Hidden Title" }], vectors: { row_count: 5000 }, visual_pages: { available: true, page_count: 640 },
  documents: [{ title: "Hidden Title", path: "C:/hidden" }], recent_rag_gaps: [{ q: "hidden gap" }], ...over,
});
const LAST = { read_at: "2029-12-30T00:00:00.000Z", documents: 100, search_passages: 4000, picture_pages: null, review_overdue: 3, groups: [{ id: "mood", count: 20 }] };

type Item = [day: string, who: string, code: string | null];
/** Published through 31 Jan for someone else, so a week in January counts as published. */
function roster(items: Item[], over: Record<string, unknown> = {}, tail = true) {
  return {
    location: {
      Shifts: [
        { shortId: "d", name: "Day 0800-2000", startTime: "08:00", finishTime: "20:00" },
        { shortId: "n", name: "Night", startTime: "20:00", finishTime: "08:00" },
        { shortId: "x", name: `Late 14:00-22:00 ${COLLEAGUE}`, startTime: "08:00", finishTime: "16:00" },
        { shortId: "bad", name: "Broken" },
      ],
      LeaveTypes: [{ shortId: "al" }],
    },
    employees: [{ id: "me", name: "Owner Person" }, { id: "them", name: COLLEAGUE }],
    dateItems: [...items, ...(tail ? [["2030-01-31", "them", "d"] as Item] : [])].map(([date, employeeID, code]) => ({ date: `${date}T00:00:00.000Z`, employeeID, publishedAllocation: code && { publishedAllocation: code } })),
    ...over,
  };
}
const event = (over: Record<string, unknown> = {}) => ({
  source: "personal", calendar: "Home", id: "E1", start: "2030-01-02T09:00:00+08:00", end: "2030-01-02T10:00:00+08:00", subject: "Piano lesson", location: "Studio 3", all_day: false, ...over,
});
const OK = { personal: { state: "ok" }, work: { state: "ok" }, stoicable: { state: "ok" }, examined_learning: { state: "ok" } };
const calendar = (...events: unknown[]) => () => ({ sources: OK, events });
const sourced = (sources: Record<string, unknown>, ...events: unknown[]) => () => ({ sources: { ...OK, ...sources }, events });
const task = (over: Record<string, unknown> = {}) => ({ id: "7001", title: "Water the ferns", project: "Garden", labels: ["home"], due: "2030-01-02", due_at: null, priority: 4, recurring: false, ...over });
const finished = (over: Record<string, unknown> = {}) => ({ id: "7000", title: "Buy soil", project: "Garden", at: "2029-12-31T04:00:00Z", ...over });
const tasks = (over: Record<string, unknown> = {}) => ({ state: "ok", items: [task()], done: [finished()], ...over });
const message = (over: Record<string, unknown> = {}) => ({ id: "AAMk-_1=", account: "personal", who: "Library Desk", subject: "Book ready", at: "2030-01-01T08:00:00+08:00", link: "https://outlook.live.com/owa/?ItemID=abc", ...over });
const ACC = { personal: { state: "ok" }, stoicable: { state: "ok" }, examined_learning: { state: "ok" } };
const mailbox = (over: Record<string, unknown> = {}) => ({ workMailExcluded: true, accounts: ACC, flagged: [message()], unread: [], waiting: [], drafts: [], ...over });
const shiftsOf = (b: any) => b.events.filter((e: any) => e.source === "shifts").map((e: any) => [e.start, e.end]);
const personalOf = (b: any) => b.events.filter((e: any) => e.source === "personal");

before(() => {
  for (const m of ["log", "info", "warn", "error", "debug"] as const) mock.method(console, m, (...a: unknown[]) => { logged.push(a.map(String).join(" ")); });
});
after(() => { mock.restoreAll(); globalThis.fetch = realFetch; });
beforeEach(() => {
  calls = []; asked = []; logged = [];
  gate = { calendars: calendar(event()), todos: () => tasks(), mail: () => mailbox() };
  replies = { [LIB]: tool(library()), [FEED]: () => Response.json(roster([["2030-01-01", "me", "d"]])) };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/cdn-cgi/access/certs")) return Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "live-fixture", alg: "RS256" }] });
    calls.push({ url, init });
    const reply = replies[url];
    if (!reply) throw new Error("unexpected fetch");
    return reply();
  }) as typeof fetch;
});
afterEach(() => assert.deepEqual(logged, [], "nothing may be logged"));

describe("hub live reads: who may read", () => {
  const ALL_PATHS = [LIBRARY_COUNTS_PATH, LIBRARY_STATE_PATH, MY_WEEK_PATH, TODOS_PATH, MAIL_PATH];
  const ctx = { waitUntil() {}, passThroughOnException() {} } as never;
  const go = (env: Env, path: string, headers: Record<string, string>, method = "GET", host = "hub.joshsimpson.me") =>
    worker.fetch(new Request(`https://${host}${path}`, { method, headers }), env, ctx);

  it("lets only the signed-in owner in, through the real routes", async () => {
    for (const path of ALL_PATHS) {
      const { env } = setup({});
      assert.equal((await go(env, path, { "cf-access-jwt-assertion": jwt() })).status, 200);
      assert.equal((await go(env, path, {})).status, 401, "not signed in");
      const noEmail = jwt("hub-aud", "");
      assert.equal((await go(env, path, { "cf-access-jwt-assertion": noEmail })).status, 401, "service token");
      assert.equal((await go(env, path, { "cf-access-jwt-assertion": jwt("dash-aud") })).status, 401, "other audience");
      assert.equal((await go(env, path, { authorization: "Bearer bearer-fixture" })).status, 401, "bearer");
      // With no hub audience set, the dashboard sign-in and bearer still don't reach these.
      const open = { ...env, HUB_ACCESS_AUD: undefined } as unknown as Env;
      assert.equal((await go(open, path, { authorization: "Bearer bearer-fixture" })).status, 401);
      assert.equal((await go(open, path, { "cf-access-jwt-assertion": jwt("dash-aud") })).status, 401);
      // Not served on the other host at all.
      assert.equal((await go(env, path, { authorization: "Bearer bearer-fixture" }, "GET", "edge.joshsimpson.me")).status, 404);
    }
    assert.equal(calls.length + asked.length, 0);
  });
  it("is read-only", async () => {
    const { env } = setup();
    for (const path of ALL_PATHS) {
      assert.equal(hubHostRouteAllowed("GET", path), true);
      for (const m of ["POST", "HEAD", "PUT", "DELETE"]) assert.equal(hubHostRouteAllowed(m, path), false);
      assert.equal((await handleHubLiveRead(new Request(`https://hub.joshsimpson.me${path}`, { method: "POST" }), env)).status, 405);
    }
  });
});

describe("hub live reads: library build", () => {
  const at = new Date(NOW - 60_000).toISOString();
  const record = (over: Record<string, unknown> = {}) => JSON.stringify({
    v: 1, as_at: at, online: { documents: 12, passages: 340, read_at: at },
    steps: [{ name: "Read the pages", state: "done", detail: "" }], waiting: [{ name: "Approve batch one", detail: "10 pages" }],
    lists: { tests: [["1 Jan", "Made-up test", "It ran.", "Passed", ""]] }, ...over,
  });
  const state = async (values: Record<string, string>, extra = {}) => (await read(setup(values, extra).env, LIBRARY_STATE_PATH)).body;

  it("shows the stored record, and never signed off without the marker", async () => {
    const body = await state({ [LIBRARY_STATE_KEY]: record({ signed_off: true, extra: "left out" }) });
    assert.deepEqual([body.state, body.signed_off, body.online.documents, body.steps[0].state], ["ok", false, 12, "done"]);
    assert.ok(!("extra" in body));
    assert.deepEqual(body.lists, { tests: [["1 Jan", "Made-up test", "It ran.", "Passed", ""]] });
  });
  it("turns to signed off by itself, only for the index version in use", async () => {
    const values = { [LIBRARY_STATE_KEY]: record(), [LIBRARY_CORRECTED_KEY]: JSON.stringify({ covers: "none", version: "v9" }) };
    assert.equal((await state(values, { LIBRARY_INDEX_VERSION: "v9" })).signed_off, true);
    assert.equal((await state(values, { LIBRARY_INDEX_VERSION: "v8" })).signed_off, false);
    assert.equal((await state(values)).signed_off, false);
  });
  it("refuses the whole record when any part is wrong", async () => {
    const bad = ["{", "null", record({ v: 2 }), record({ online: { documents: -1, passages: 1, read_at: at } }), record({ as_at: "2099-01-01T00:00:00Z" }), record({ as_at: "yesterday" }),
      record({ steps: [{ name: "x", state: "finished", detail: "" }] }), record({ waiting: [{ name: "x".repeat(121), detail: "" }] }),
      record({ lists: { tests: [["too", "short"]] } }), "x".repeat(70_000)];
    for (const raw of bad) assert.deepEqual(await state({ [LIBRARY_STATE_KEY]: raw }), { state: "unavailable", signed_off: false }, raw.slice(0, 60));
    assert.deepEqual(await state({}), { state: "unavailable", signed_off: false });
  });
  it("shows a record that names a patient number, with the number hidden", async () => {
    const body = await state({ [LIBRARY_STATE_KEY]: record({ steps: [{ name: "Jane Example UMRN A1234567", state: "now", detail: "" }] }) });
    assert.deepEqual([body.state, body.steps[0].name], ["ok", "Jane Example UMRN [patient number hidden]"]);
    assert.ok(!JSON.stringify(body).includes("A1234567"));
  });
  it("answers when the store hangs", async () => {
    const { env } = setup({});
    (env.OAUTH_KV as any).get = () => new Promise(() => {});
    assert.deepEqual((await read(env, LIBRARY_STATE_PATH)).body, { state: "unavailable", signed_off: false });
  });
});

describe("hub live reads: library totals", () => {
  it("returns totals only, and asks with the library's own key", async () => {
    const { env, store } = setup();
    const { body, text } = await read(env, LIBRARY_COUNTS_PATH);
    assert.deepEqual(body, {
      state: "ok", stale: false, read_at: new Date(NOW).toISOString(), documents: 120, search_passages: 5000, picture_pages: 640, review_overdue: 7,
      groups: [{ id: "sleep", count: 45 }, { id: "mood", count: 30 }],
    });
    assert.doesNotMatch(text + JSON.stringify(store.puts), /hidden|SECRETBUCKET/i);
    assert.equal(calls.length, 1);
    assert.deepEqual(JSON.parse(String(calls[0].init?.body)).params, { name: "list_library_status", arguments: {} });
    assert.equal((calls[0].init?.headers as Record<string, string>).authorization, "Bearer lib-key");
    assert.equal(calls[0].init?.redirect, "manual");
  });
  it("reads the event-stream and structured forms too", async () => {
    replies[LIB] = () => new Response(`event: message\ndata: ${JSON.stringify({ id: 1, result: { structuredContent: { result: library() } } })}\n\n`, { headers: { "content-type": "text/event-stream" } });
    assert.equal((await read(setup().env, LIBRARY_COUNTS_PATH)).body.documents, 120);
  });
  it("never shows 0 for unknown", async () => {
    replies[LIB] = tool({ total_docs: 12, vectors: { row_count: 0 }, visual_pages: { available: false, page_count: 0 } });
    const { body } = await read(setup().env, LIBRARY_COUNTS_PATH);
    assert.deepEqual([body.state, body.documents, body.search_passages, body.picture_pages, body.review_overdue, body.groups], ["ok", 12, null, null, null, []]);
    replies[LIB] = tool({ total_docs: 0, overdue_count: 0, vectors: { row_count: 0 }, topic_counts: {} });
    assert.equal((await read(setup().env, LIBRARY_COUNTS_PATH)).body.documents, 0, "a real empty library");
  });
  it("folds a group name that isn't a plain slug into other", async () => {
    replies[LIB] = tool(library({ topic_counts: { mood: 1, "Hidden Title.pdf": 2, "C:/x": 3 } }));
    assert.deepEqual((await read(setup().env, LIBRARY_COUNTS_PATH)).body.groups, [{ id: "other", count: 5 }, { id: "mood", count: 1 }]);
  });

  const bad: Record<string, Reply> = {
    failing: () => new Response("Hidden Title", { status: 503 }),
    "throwing": () => { throw new Error("Hidden Title"); },
    redirecting: () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example.com" } }),
    hanging: hang,
    "stalled part way": () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("{")); } })),
    oversized: () => new Response("x".repeat(LIBRARY_MAX_BYTES + 1)),
    "tool error": () => Response.json({ id: 1, result: { isError: true, content: [{ type: "text", text: "Hidden Title" }] } }),
    "unknown shape": tool({ hello: "Hidden Title" }),
    "not JSON": () => new Response("Hidden Title"),
  };
  for (const [name, reply] of Object.entries(bad)) {
    it(`${name}: unavailable with nothing saved, the older copy when there is one`, async () => {
      replies[LIB] = reply;
      const none = await read(setup().env, LIBRARY_COUNTS_PATH, { limitMs: 40 });
      assert.deepEqual(none.body, { state: "unavailable", read_at: null, stale: false, documents: null, search_passages: null, picture_pages: null, review_overdue: null, groups: [] });
      const { env, store } = setup({ ...SWITCHES, [LIBRARY_LAST_KEY]: JSON.stringify(LAST) });
      const { body, text } = await read(env, LIBRARY_COUNTS_PATH, { limitMs: 40 });
      assert.deepEqual(body, { state: "ok", stale: true, ...LAST });
      assert.doesNotMatch(text, /Hidden/);
      assert.equal(store.puts.length, 0);
    });
  }
  it("ignores a saved copy it can't read", async () => {
    replies[LIB] = hang;
    for (const raw of ["{", "[]", JSON.stringify({ ...LAST, documents: "100" }), JSON.stringify({ ...LAST, read_at: "x" })]) {
      assert.equal((await read(setup({ ...SWITCHES, [LIBRARY_LAST_KEY]: raw }).env, LIBRARY_COUNTS_PATH, { limitMs: 20 })).body.state, "unavailable");
    }
  });
  it("saves at most once an hour, also for requests at the same moment", async () => {
    const { env, store } = setup();
    await Promise.all([read(env, LIBRARY_COUNTS_PATH), read(env, LIBRARY_COUNTS_PATH), read(env, LIBRARY_COUNTS_PATH)]);
    await read(env, LIBRARY_COUNTS_PATH, { now: NOW + 59 * 60_000 });
    assert.equal(store.puts.length, 1);
    await read(env, LIBRARY_COUNTS_PATH, { now: NOW + 60 * 60_000 });
    assert.deepEqual(store.puts.map(([k]) => k), [LIBRARY_LAST_KEY, LIBRARY_LAST_KEY]);
    assert.deepEqual(Object.keys(JSON.parse(store.puts[1][1])).sort(), ["documents", "groups", "picture_pages", "read_at", "review_overdue", "search_passages"]);
  });
  it("a fresh copy of the Worker also respects a write made within the hour", async () => {
    const { env, store } = setup({ ...SWITCHES, [LIBRARY_LAST_KEY]: JSON.stringify({ ...LAST, read_at: new Date(NOW - 30 * 60_000).toISOString() }) });
    assert.equal((await read(env, LIBRARY_COUNTS_PATH)).body.stale, false);
    assert.equal(store.puts.length, 0);
  });
  it("still answers when the store refuses the write", async () => {
    const { env, store } = setup();
    store.put = async () => { throw new Error("down"); };
    assert.equal((await read(env, LIBRARY_COUNTS_PATH)).body.documents, 120);
  });
  it("is off unless the switch says exactly on, and has no key unless given one", async () => {
    for (const v of [undefined, "", "off", "ON", "true"]) {
      const { env } = setup(v === undefined ? {} : { [LIBRARY_SWITCH_KEY]: v });
      const { body } = await read(env, LIBRARY_COUNTS_PATH);
      assert.deepEqual([body.state, body.documents, body.stale], ["off", null, false]);
    }
    assert.equal((await read(setup(SWITCHES, { CLINICAL_RAG_TOKEN: undefined }).env, LIBRARY_COUNTS_PATH)).body.state, "unavailable");
    assert.equal(calls.length, 0);
  });
});

describe("hub live reads: my week", () => {
  const CALS = ["personal", "work", "stoicable", "examined_learning"];
  it("returns shifts and personal events in order, in the agreed shape", async () => {
    const { env, store } = setup();
    const { body } = await read(env, MY_WEEK_PATH);
    const at = new Date(NOW).toISOString();
    assert.deepEqual({ ...body, events: body.events.map(({ id: _id, ...e }: any) => e) }, {
      from: "2030-01-01", to: "2030-01-07",
      sources: {
        shifts: { state: "ok", read_at: at, published_to: "2030-01-31" }, personal: { state: "ok", read_at: at, withheld: 0 }, work: { state: "ok", read_at: at, withheld: 0 },
        stoicable: { state: "ok", read_at: at, withheld: 0 }, examined_learning: { state: "ok", read_at: at, withheld: 0 },
      },
      events: [
        { source: "shifts", calendar: "Shifts", title: "Shift", start: "2030-01-01T08:00:00+08:00", end: "2030-01-01T20:00:00+08:00", all_day: false, place: null },
        { source: "personal", calendar: "Home", title: "Piano lesson", start: "2030-01-02T09:00:00+08:00", end: "2030-01-02T10:00:00+08:00", all_day: false, place: "Studio 3" },
      ],
    });
    assert.equal(store.puts.length, 0, "nothing is stored");
    assert.deepEqual(asked, [["calendars", { start: "2030-01-01", days: 7 }]]);
    // The roster feed gets no key, and the week needs no other request.
    assert.deepEqual(calls.map((c) => c.url), [FEED]);
    assert.doesNotMatch(JSON.stringify(calls[0].init), /key|csecret|authorization/i);
  });
  it("says ok with an empty list only when both really had nothing", async () => {
    replies[FEED] = () => Response.json(roster([["2030-01-02", "me", "al"], ["2030-01-03", "me", "off"], ["2030-01-04", "me", null]]));
    gate.calendars = calendar();
    const { body } = await read(setup().env, MY_WEEK_PATH);
    assert.deepEqual([body.events, body.sources.shifts.state, body.sources.personal.state], [[], "ok", "ok"]);
  });
  it("checks the number of days", async () => {
    const { env } = setup();
    for (const d of ["0", "15", "-1", "1.5", "x", "", "999"]) assert.equal((await read(env, `${MY_WEEK_PATH}?days=${d}`)).status, 400, d);
    assert.equal(calls.length, 0);
    assert.equal((await read(env, `${MY_WEEK_PATH}?days=1`)).body.to, "2030-01-01");
    assert.equal((await read(env, `${MY_WEEK_PATH}?days=14`)).body.to, "2030-01-14");
  });
  it("starts today in Perth, either side of midnight", async () => {
    const days = async (iso: string) => { const { body } = await read(setup().env, `${MY_WEEK_PATH}?days=1`, { now: Date.parse(iso) }); return body.from; };
    assert.equal(await days("2030-01-01T15:59:59Z"), "2030-01-01");
    assert.equal(await days("2030-01-01T16:00:00Z"), "2030-01-02");
  });
  it("keeps only what falls inside the days asked for", async () => {
    gate.calendars = calendar(
      event({ id: "a", start: "2029-12-31T22:00:00+08:00", end: "2030-01-01T00:00:00+08:00", subject: "Ended at midnight" }),
      event({ id: "b", start: "2029-12-31 23:00", end: "2030-01-01 01:00", subject: "Across midnight" }),
      event({ id: "c", start: "2030-01-01 23:59", end: "2030-01-02 01:00", subject: "Late" }),
      event({ id: "d", start: "2030-01-02 00:00", end: "2030-01-02 01:00", subject: "Tomorrow" }),
      event({ id: "e", start: "2030-01-01T04:00:00Z", end: "2030-01-01T05:00:00Z", subject: "Universal time" }),
      event({ id: "f", start: "2030-01-01 00:00", end: "2030-01-01 00:00", subject: "A moment" }),
    );
    const { body } = await read(setup().env, `${MY_WEEK_PATH}?days=1`);
    assert.deepEqual(personalOf(body).map((e: any) => e.title), ["Across midnight", "A moment", "Universal time", "Late"]);
    assert.equal(personalOf(body)[2].start, "2030-01-01T12:00:00+08:00");
  });

  it("handles night, duplicate, stale-time and still-running shifts", async () => {
    replies[FEED] = () => Response.json(roster([
      ["2029-12-30", "me", "n"], ["2029-12-31", "me", "d"], ["2030-01-02", "me", "n"], ["2030-01-02", "me", "n"], ["2030-01-03", "them", "d"], ["2030-01-04", "me", "x"], ["2030-01-08", "me", "d"],
    ]));
    assert.deepEqual(shiftsOf((await read(setup().env, MY_WEEK_PATH)).body), [
      ["2030-01-02T20:00:00+08:00", "2030-01-03T08:00:00+08:00"],
      ["2030-01-04T14:00:00+08:00", "2030-01-04T22:00:00+08:00"],
    ]);
    // 3 am during a night shift that began yesterday: it is still on.
    const { body } = await read(setup().env, MY_WEEK_PATH, { now: Date.parse("2030-01-02T19:00:00Z") });
    assert.equal(body.from, "2030-01-03");
    assert.equal(shiftsOf(body)[0][0], "2030-01-02T20:00:00+08:00");
  });
  it("says not published rather than nothing on", async () => {
    replies[FEED] = () => Response.json(roster([], {}, false));
    let s = (await read(setup().env, MY_WEEK_PATH)).body.sources.shifts;
    assert.deepEqual([s.state, s.published_to], ["not_published", null]);
    replies[FEED] = () => Response.json(roster([["2030-01-02", "me", "d"], ["2030-01-04", "them", "al"]], {}, false));
    const { body } = await read(setup().env, MY_WEEK_PATH);
    s = body.sources.shifts;
    assert.deepEqual([s.state, s.published_to, shiftsOf(body).length], ["not_published", "2030-01-02", 1]);
    // Leave entered months ahead doesn't show that the roster is out.
    replies[FEED] = () => Response.json(roster([["2030-01-02", "me", "d"], ["2030-06-01", "them", "al"]], {}, false));
    s = (await read(setup().env, MY_WEEK_PATH)).body.sources.shifts;
    assert.deepEqual([s.state, s.published_to], ["not_published", "2030-01-02"]);
  });

  const badRoster: Record<string, Reply> = {
    failing: () => new Response(COLLEAGUE, { status: 500 }),
    throwing: () => { throw new Error(COLLEAGUE); },
    hanging: hang,
    oversized: () => new Response("x".repeat(ROSTER_MAX_BYTES + 1)),
    "not JSON": () => new Response(`${COLLEAGUE} is on`),
    "unknown roster code": () => Response.json(roster([["2030-01-02", "me", "zz"]])),
    "owner missing": () => Response.json(roster([], { employees: [{ id: "them", name: COLLEAGUE }] })),
    "unreadable shift times": () => Response.json(roster([["2030-01-02", "me", "bad"]])),
    "unknown shape": () => Response.json({ people: [COLLEAGUE] }),
    "impossible date": () => Response.json(roster([["2030-02-31", "me", "d"]])),
  };
  for (const [name, reply] of Object.entries(badRoster)) {
    it(`roster ${name}: unavailable, and the calendar still shows`, async () => {
      replies[FEED] = reply;
      const { status, body, text } = await read(setup().env, MY_WEEK_PATH, { limitMs: 60 });
      assert.equal(status, 200);
      assert.deepEqual(body.sources.shifts, { state: "unavailable", read_at: null });
      assert.equal(body.sources.personal.state, "ok");
      assert.deepEqual(body.events.map((e: any) => e.source), ["personal"]);
      assert.doesNotMatch(text, /Quillon|Vantreight|roster\.example/);
    });
  }
  it("reads a roster only from a proper private-store entry", async () => {
    for (const raw of [undefined, "{", "{}", JSON.stringify({ url: FEED }), JSON.stringify({ url: FEED, employee: "" }), JSON.stringify({ url: "http://roster.example.com/", employee: "me" }), JSON.stringify({ url: "https://localhost/", employee: "me" })]) {
      const values: Record<string, string> = { [WEEK_SWITCH_KEY]: "on" };
      if (raw !== undefined) values[ROSTER_KEY] = raw;
      assert.equal((await read(setup(values).env, MY_WEEK_PATH)).body.sources.shifts.state, "unavailable", String(raw));
    }
  });
  it("never lets a colleague's name out", async () => {
    replies[FEED] = () => Response.json(roster([["2030-01-01", "them", "d"], ["2030-01-02", "me", "x"]]));
    const { body, text } = await read(setup().env, MY_WEEK_PATH);
    assert.equal(shiftsOf(body).length, 1);
    assert.doesNotMatch(text, /Quillon|Vantreight|"them"|"me"/);
  });

  const badCalendar: Record<string, () => unknown> = {
    throwing: () => { throw new Error("Hidden Title"); },
    rejecting: () => Promise.reject(new Error("Hidden Title")),
    hanging: () => new Promise(() => {}),
    "not an object": () => "Hidden Title",
    "nothing": () => null,
    "no sources": () => ({ events: [event()] }),
    "no events": () => ({ sources: OK }),
    "made-up states": () => ({ sources: { personal: { state: "fine" }, work: "ok", stoicable: null }, events: [event()] }),
  };
  for (const [name, reply] of Object.entries(badCalendar)) {
    it(`calendar ${name}: unavailable, and the shifts still show`, async () => {
      gate.calendars = reply;
      const { body, text } = await read(setup().env, MY_WEEK_PATH, { limitMs: 60 });
      for (const s of CALS) assert.deepEqual(body.sources[s], { state: "unavailable", read_at: null }, s);
      assert.deepEqual(body.events.map((e: any) => e.source), ["shifts"]);
      assert.doesNotMatch(text, /Hidden/);
    });
  }
  it("has no calendars without the gateway binding", async () => {
    const { body } = await read(setup(SWITCHES, { GATEWAY_READS: undefined }).env, MY_WEEK_PATH);
    assert.deepEqual(CALS.map((s) => body.sources[s].state), ["unavailable", "unavailable", "unavailable", "unavailable"]);
    assert.deepEqual([body.sources.shifts.state, calls.map((c) => c.url)], ["ok", [FEED]]);
  });
  it("keeps each calendar's own state, and shows work events", async () => {
    gate.calendars = sourced(
      { stoicable: { state: "sign_in_needed" }, examined_learning: { state: "unavailable" }, personal: { state: "ok", partial: true } },
      event({ source: "work", calendar: "Work", id: "w", subject: "Team meeting" }),
      event({ source: "stoicable", id: "s", subject: "Must not show" }),
      event({ source: "work", calendar: "Work", id: "w2", subject: "Jane Citizen UMRN A1234567" }),
    );
    const { body, text } = await read(setup().env, MY_WEEK_PATH);
    assert.deepEqual(body.sources.stoicable, { state: "sign_in_needed", read_at: null });
    assert.deepEqual(body.sources.examined_learning, { state: "unavailable", read_at: null });
    assert.equal(body.sources.personal.partial, true);
    assert.deepEqual([body.sources.work.state, body.sources.work.withheld, "partial" in body.sources.work], ["ok", 0, false]);
    assert.deepEqual(body.events.filter((e: any) => e.source === "work").map((e: any) => [e.calendar, e.title]).sort(), [["Work", "Jane Citizen UMRN [patient number hidden]"], ["Work", "Team meeting"]]);
    assert.doesNotMatch(text, /Must not show|A1234567/);
  });
  it("says the work calendar is left out by choice, and lets no other calendar say so", async () => {
    gate.calendars = sourced(
      { work: { state: "off" }, personal: { state: "off" } },
      event({ source: "work", calendar: "Work", id: "w", subject: "Must not show" }),
      event({ source: "stoicable", id: "s", subject: "Shown" }),
    );
    const { body, text } = await read(setup().env, MY_WEEK_PATH);
    assert.deepEqual(body.sources.work, { state: "off", read_at: null });
    assert.equal(body.sources.personal.state, "unavailable");
    assert.match(text, /Shown/);
    assert.doesNotMatch(text, /Must not show/);
  });
  it("drops a row it can't read and marks that calendar partial", async () => {
    for (const bad of [{ start: "next Tuesday" }, { end: "2030-01-02T08:00:00+08:00" }, { id: 7 }, { calendar: null }, { subject: { x: 1 } }, { location: 3 }, { all_day: "no" }, { held: "yes" }, { all_day: true }]) {
      gate.calendars = calendar(event(), event({ id: "E2", ...bad }));
      const { body } = await read(setup().env, MY_WEEK_PATH);
      assert.equal(personalOf(body).length, 1, JSON.stringify(bad));
      assert.deepEqual([body.sources.personal.partial, "partial" in body.sources.work], [true, false], JSON.stringify(bad));
    }
    for (const stray of [null, "x", event({ source: "wa_health" })]) {
      gate.calendars = calendar(stray);
      const { body } = await read(setup().env, MY_WEEK_PATH);
      assert.ok(CALS.every((s) => body.sources[s].partial === true));
      assert.equal(personalOf(body).length, 0);
    }
  });
  it("redacts secrets and hides what the gateway held", async () => {
    gate.calendars = calendar(
      event({ id: "a", subject: "Private", location: "", held: true }),
      event({ id: "b", calendar: fakeToken, subject: "token " + fakeToken }),
    );
    const { body, text } = await read(setup().env, MY_WEEK_PATH);
    assert.equal(personalOf(body).filter((e: any) => e.title === "Private event" && e.place === null).length, 1);
    assert.equal(body.sources.personal.withheld, 1);
    assert.doesNotMatch(text, /ghp_0123/);
  });
  it("shows an event that names a patient number, with the number hidden in its title or its place", async () => {
    gate.calendars = calendar(
      event({ id: "p1", subject: "Jane Citizen UMRN A1234567" }),
      event({ id: "p2", subject: "Visit", location: "Jane%20Citizen%20UMRN%20A1234567" }),
      event({ id: "p3", subject: `${"x ".repeat(150)}Jane Citizen UMRN A1234567` }),
      event({ id: "ok" }),
    );
    const { body, text } = await read(setup().env, MY_WEEK_PATH);
    assert.equal(personalOf(body).filter((e: any) => e.title === "Private event").length, 0);
    assert.equal(personalOf(body).length, 4);
    assert.equal(body.sources.personal.withheld, 0);
    assert.match(text, /Jane Citizen UMRN \[patient number hidden\]/);
    assert.doesNotMatch(text, /A1234567/);
  });
  it("drops meeting links, which can carry a password", async () => {
    gate.calendars = calendar(event({ location: "https://meet.example/j/1?pwd=abc", subject: "Call https://meet.example/x?pwd=abc" }));
    const { body, text } = await read(setup().env, MY_WEEK_PATH);
    assert.equal(personalOf(body)[0].place, "Online");
    assert.doesNotMatch(text, /pwd|meet\.example/);
    gate.calendars = calendar(event({ location: "meet.example/j/1?pwd=abc", subject: "Review 3:4 // notes? yes" }), event({ id: "long", start: "2030-01-03T09:00:00+08:00", end: "2030-01-03T10:00:00+08:00", subject: "a.".repeat(200_000) }));
    const began = performance.now();
    const next = personalOf((await read(setup().env, MY_WEEK_PATH)).body);
    assert.deepEqual([next[0].place, next[0].title], ["Online", "Review 3:4 // notes? yes"]);
    assert.ok(performance.now() - began < 3000, "long text stays quick");
  });
  it("keeps each repeat of a repeating event once, with its own id", async () => {
    const day = (d: number) => event({ start: `2030-01-0${d}T07:00:00+08:00`, end: `2030-01-0${d}T07:30:00+08:00`, subject: "Swim" });
    gate.calendars = calendar(day(2), day(3), day(3), day(4));
    const rows = personalOf((await read(setup().env, MY_WEEK_PATH)).body);
    assert.equal(rows.length, 3);
    assert.equal(new Set(rows.map((e: any) => e.id)).size, 3);
    const again = personalOf((await read(setup().env, MY_WEEK_PATH)).body);
    assert.deepEqual(again.map((e: any) => e.id), rows.map((e: any) => e.id), "ids stay the same between reads");
  });
  it("shows an all-day event as whole Perth days", async () => {
    gate.calendars = calendar(
      event({ id: "one", start: "2030-01-02", end: "2030-01-03", all_day: true, subject: "Birthday", location: "" }),
      event({ id: "two", start: "2029-12-31", end: "2030-01-01", all_day: true, subject: "Yesterday" }),
      event({ id: "three", start: "2030-01-05", end: "2030-01-05", all_day: true, subject: null }),
    );
    const rows = personalOf((await read(setup().env, MY_WEEK_PATH)).body);
    assert.deepEqual(rows.map(({ title, start, end, all_day, place }: any) => [title, start, end, all_day, place]), [
      ["Birthday", "2030-01-02T00:00:00+08:00", "2030-01-03T00:00:00+08:00", true, null],
      ["(no title)", "2030-01-05T00:00:00+08:00", "2030-01-06T00:00:00+08:00", true, "Studio 3"],
    ]);
  });
  it("returns at most 200 events, and a busy calendar can't push out the shifts or the others", async () => {
    const many = (source: string, n: number) => Array.from({ length: n }, (_, i) => event({ source, id: `${source}${i}` }));
    gate.calendars = calendar(...many("personal", 400), ...many("work", 5), ...many("stoicable", 150));
    replies[FEED] = () => Response.json(roster([["2030-01-06", "me", "d"]]));
    const { body } = await read(setup().env, MY_WEEK_PATH);
    const n = (s: string) => body.events.filter((e: any) => e.source === s).length;
    assert.equal(body.events.length, 200);
    assert.deepEqual([n("shifts"), n("work"), n("stoicable"), n("personal")], [1, 5, 97, 97]);
    assert.deepEqual(["shifts", ...CALS].map((s) => body.sources[s].partial === true), [false, true, false, true, false]);
  });
  it("is off unless the switch says exactly on", async () => {
    for (const v of [undefined, "off", "On", " on"]) {
      const { body } = await read(setup({ ...SWITCHES, [WEEK_SWITCH_KEY]: v ?? "" }).env, MY_WEEK_PATH);
      assert.deepEqual([...["shifts", ...CALS].map((s) => body.sources[s].state), body.events], ["off", "off", "off", "off", "off", []]);
    }
    assert.equal(calls.length + asked.length, 0);
  });
});

describe("hub live reads: emergency stop and a slow store", () => {
  it("contacts nothing and writes nothing while stopped, or when the stop can't be read", async () => {
    const { env, store } = setup({ ...SWITCHES, "estop:global": "{broken", [LIBRARY_LAST_KEY]: JSON.stringify(LAST) });
    const lib = (await read(env, LIBRARY_COUNTS_PATH)).body, week = (await read(env, MY_WEEK_PATH)).body;
    assert.deepEqual([lib.state, lib.documents], ["unavailable", null]);
    assert.deepEqual([week.sources.shifts.state, week.sources.personal.state, week.events], ["unavailable", "unavailable", []]);
    const slow = setup();
    slow.store.get = (k: string) => (k === "estop:global" ? new Promise(() => {}) : Promise.resolve(slow.store.store.get(k) ?? null));
    assert.equal((await read(slow.env, LIBRARY_COUNTS_PATH)).body.state, "unavailable");
    for (const e of [env, slow.env]) {
      const tasksRead = (await read(e, TODOS_PATH)).body, mailRead = (await read(e, MAIL_PATH)).body;
      assert.deepEqual([tasksRead.state, tasksRead.done, mailRead.state, mailRead.accounts.personal.state, mailRead.stopped], ["unavailable", null, "unavailable", "unavailable", true]);
    }
    assert.deepEqual([calls.length, asked.length, store.puts.length, slow.store.puts.length], [0, 0, 0, 0]);
  });
  it("reads as off when the store hangs", async () => {
    const { env, store } = setup();
    store.get = () => new Promise(() => {});
    assert.equal((await read(env, LIBRARY_COUNTS_PATH)).body.state, "off");
    assert.equal(calls.length, 0);
  });
});

describe("hub live reads: tasks", () => {
  const AT = new Date(NOW).toISOString();
  it("returns open and finished tasks in the agreed shape, and stores nothing", async () => {
    const { env, store } = setup();
    assert.deepEqual((await read(env, TODOS_PATH)).body, {
      state: "ok", read_at: AT,
      items: [{ id: "7001", title: "Water the ferns", project: "Garden", labels: ["home"], due: "2030-01-02", due_at: null, priority: 4, recurring: false }],
      done: [{ id: "7000", title: "Buy soil", project: "Garden", at: "2029-12-31T12:00:00+08:00" }],
    });
    assert.deepEqual([asked, store.puts.length, calls.length], [[["todos"]], 0, 0]);
  });
  it("passes on a deadline, and whether changes are allowed, only when they are exactly that", async () => {
    gate.todos = () => tasks({ items: [task({ deadline: "2030-01-05" })], can_change: true });
    const { body } = await read(setup().env, TODOS_PATH);
    assert.deepEqual([body.items[0].deadline, body.can_change], ["2030-01-05", true]);
    gate.todos = () => tasks({ items: [task({ deadline: "soon" })], can_change: "yes" });
    const odd = (await read(setup().env, TODOS_PATH)).body;
    assert.deepEqual([odd.items.length, odd.partial, "can_change" in odd], [0, true, false]);
  });
  it("keeps unknown apart from empty", async () => {
    gate.todos = () => tasks({ items: [], done: null, truncated: true });
    const { body } = await read(setup().env, TODOS_PATH);
    assert.deepEqual([body.state, body.items, body.done, body.truncated, "partial" in body], ["ok", [], null, true, false]);
    gate.todos = () => tasks({ done: "Hidden Title" });
    const odd = (await read(setup().env, TODOS_PATH)).body;
    assert.deepEqual([odd.done, odd.partial], [null, true]);
    for (const state of ["sign_in_needed", "unavailable"]) {
      gate.todos = () => tasks({ state });
      assert.deepEqual((await read(setup().env, TODOS_PATH)).body, { state, read_at: null, items: [], done: null });
    }
  });
  it("is unavailable when the gateway fails, hangs, is unbound or sends another shape", async () => {
    const none = { state: "unavailable", read_at: null, items: [], done: null };
    for (const reply of [() => { throw new Error("Hidden"); }, () => new Promise(() => {}), () => null, () => "Hidden", () => ({ state: "ok" }), () => ({ items: [], done: [] })]) {
      gate.todos = reply;
      assert.deepEqual((await read(setup().env, TODOS_PATH, { limitMs: 40 })).body, none);
    }
    assert.deepEqual((await read(setup(SWITCHES, { GATEWAY_READS: undefined }).env, TODOS_PATH)).body, none);
  });
  it("drops a bad row and says partial", async () => {
    for (const bad of [{ id: "two words" }, { id: 4 }, { title: null }, { project: 3 }, { labels: "home" }, { labels: [1] }, { due: "soon" }, { due: undefined }, { due_at: "later" }, { priority: 5 }, { priority: "1" }, { recurring: "no" }, { held: 1 }, { parked: 1 }]) {
      gate.todos = () => tasks({ items: [task(), task(bad)] });
      const { body } = await read(setup().env, TODOS_PATH);
      assert.deepEqual([body.items.length, body.partial], [1, true], JSON.stringify(bad));
    }
    gate.todos = () => tasks({ done: [finished({ at: "yesterday" }), null] });
    const { body } = await read(setup().env, TODOS_PATH);
    assert.deepEqual([body.done, body.partial], [[], true]);
  });
  it("keeps the put-off mark on a hidden task", async () => {
    gate.todos = () => tasks({ items: [task({ id: "1", title: "Private", labels: [], held: true, parked: true }), task({ id: "2" })] });
    const { body } = await read(setup().env, TODOS_PATH);
    assert.deepEqual(body.items.map((t: any) => t.parked), [true, undefined]);
    assert.equal(body.items[0].title, "Private task");
  });
  it("hides patient numbers, held rows and secrets", async () => {
    gate.todos = () => tasks({
      items: [
        task({ id: "1", title: "Call Jane Citizen UMRN A1234567" }), task({ id: "2", project: "Jane%20Citizen%20UMRN%20A1234567" }),
        task({ id: "3", title: "Private", held: true }), task({ id: "4", title: "key " + fakeToken + " https://x.example/a?pwd=abc" }),
      ],
      done: [finished({ title: "Jane Citizen UMRN A1234567" })],
    });
    const { body, text } = await read(setup().env, TODOS_PATH);
    assert.equal(body.items[0].title, "Call Jane Citizen UMRN [patient number hidden]");
    assert.deepEqual([body.items[2].title, body.items[2].project, body.items[2].labels], ["Private task", "", []]);
    assert.deepEqual([body.done[0].title, body.withheld], ["Jane Citizen UMRN [patient number hidden]", 1]);
    assert.doesNotMatch(text, /A1234567|ghp_0123|pwd/);
  });
  it("cuts long lists and says so", async () => {
    gate.todos = () => tasks({ items: Array.from({ length: 510 }, () => task()), done: Array.from({ length: 101 }, () => finished()) });
    const { body } = await read(setup().env, TODOS_PATH);
    assert.deepEqual([body.items.length, body.done.length, body.truncated], [500, 100, true]);
  });
  it("is off unless the switch says exactly on", async () => {
    for (const v of ["", "off", "On"]) assert.deepEqual((await read(setup({ ...SWITCHES, [TODOS_SWITCH_KEY]: v }).env, TODOS_PATH)).body, { state: "off", read_at: null, items: [], done: null });
    assert.equal(asked.length, 0);
  });
});

describe("hub live reads: mail", () => {
  const ALL = ["personal", "stoicable", "examined_learning"];
  const blankWork = (state: string) => ({ state, read_at: null, flagged: [], unread: [] });
  const blankMail = (state: string) => ({ state, read_at: null, accounts: { ...Object.fromEntries(ALL.map((a) => [a, { state }])), wa_health: { state } }, flagged: [], unread: [], waiting: [], drafts: [], work: blankWork(state) });
  it("returns headings only, in the agreed shape, and stores nothing", async () => {
    gate.mail = () => mailbox({ flagged: [message({ body: "Hidden body", preview: "Hidden preview" })] });
    const { env, store } = setup();
    const { body } = await read(env, MAIL_PATH);
    assert.deepEqual(body, {
      state: "ok", read_at: new Date(NOW).toISOString(), accounts: { ...ACC, wa_health: { state: "unavailable" } },
      flagged: [{ id: "AAMk-_1=", account: "personal", who: "Library Desk", subject: "Book ready", at: "2030-01-01T08:00:00+08:00", link: "https://outlook.live.com/owa/?ItemID=abc" }],
      unread: [], waiting: [], drafts: [], work: blankWork("unavailable"),
    });
    assert.deepEqual([asked, store.puts.length, calls.length], [[["mail"]], 0, 0]);
  });
  it("is unavailable only when no account could be read, and each account says why", async () => {
    gate.mail = () => mailbox({ accounts: { personal: { state: "sign_in_needed" }, stoicable: { state: "ok" }, examined_learning: { state: "unavailable" } }, flagged: [message()] });
    let { body } = await read(setup().env, MAIL_PATH);
    assert.deepEqual([body.state, body.flagged, body.accounts.personal, body.accounts.examined_learning], ["ok", [], { state: "sign_in_needed" }, { state: "unavailable" }]);
    gate.mail = () => mailbox({ accounts: { personal: { state: "sign_in_needed" } } });
    body = (await read(setup().env, MAIL_PATH)).body;
    assert.deepEqual([body.state, body.read_at, body.flagged, body.accounts.personal.state, body.accounts.stoicable.state], ["unavailable", null, [], "sign_in_needed", "unavailable"]);
  });
  it("is unavailable when the gateway fails, hangs, is unbound or sends another shape", async () => {
    for (const reply of [() => { throw new Error("Hidden"); }, () => new Promise(() => {}), () => null, () => [], () => ({ flagged: [message()] })]) {
      gate.mail = reply;
      assert.deepEqual((await read(setup().env, MAIL_PATH, { limitMs: 40 })).body, blankMail("unavailable"));
    }
    assert.deepEqual((await read(setup(SWITCHES, { GATEWAY_READS: undefined }).env, MAIL_PATH)).body, blankMail("unavailable"));
  });
  it("marks an account partial for a bad row, a missing list, too many rows or the gateway saying so", async () => {
    const flags = async (over: Record<string, unknown>) => {
      gate.mail = () => mailbox(over);
      const { body } = await read(setup().env, MAIL_PATH);
      return ALL.map((a) => body.accounts[a].partial === true);
    };
    for (const bad of [{ id: null }, { at: "today" }, { who: 2 }, { subject: [] }, { held: "x" }]) assert.deepEqual(await flags({ unread: [message(bad)] }), [true, false, false], JSON.stringify(bad));
    assert.deepEqual(await flags({ unread: undefined }), [true, true, true]);
    assert.deepEqual(await flags({ unread: [message({ account: "someone_else" })] }), [true, true, true]);
    assert.deepEqual(await flags({ accounts: { ...ACC, stoicable: { state: "ok", partial: true } } }), [false, true, false]);
    assert.deepEqual(await flags({ waiting: Array.from({ length: 16 }, () => message()), flagged: Array.from({ length: 25 }, () => message({ account: "stoicable" })) }), [true, false, false]);
  });
  it("keeps screened work visible while unattested personal mail is unavailable", async () => {
    const ordinary = message({ subject: "Meeting notes" });
    const work = message({ account: "wa_health", subject: "Work Inbox heading", link: "https://outlook.office.com/mail/?q=details" });
    const data = { accounts: { ...ACC, wa_health: { state: "ok" } }, flagged: [ordinary, work],
      unread: [ordinary, work], waiting: [ordinary, work], drafts: [ordinary, work] };
    for (const proof of [{}, { workMailExcluded: false }, { workMailExcluded: "true" }]) {
      gate.mail = () => ({ ...data, ...proof });
      const heading = { subject: "Work Inbox heading", at: "2030-01-01T08:00:00+08:00" };
      const row = { id: "AAMk-_1=", account: "wa_health", who: "", ...heading, link: null };
      assert.deepEqual((await read(setup().env, MAIL_PATH)).body, {
        ...blankMail("unavailable"), state: "ok", read_at: new Date(NOW).toISOString(),
        accounts: { ...blankMail("unavailable").accounts, wa_health: { state: "ok" } }, flagged: [row], unread: [row], work: { state: "ok", read_at: new Date(NOW).toISOString(), flagged: [heading], unread: [heading] },
      });
    }
  });
  it("keeps work and forwarded rows out of every attested personal list while screening work headings", async () => {
    const work = message({ account: "wa_health", subject: "Roster" });
    const rows = [
      work, message({ ...work, subject: "Held heading", held: true }), message({ ...work, at: "invalid" }),
      message({ subject: "Fwd: Roster" }), message({ who: "desk@health.wa.gov.au" }), message({ forwarded: true }), message(),
    ];
    gate.mail = () => mailbox({ accounts: { ...ACC, wa_health: { state: "ok" } },
      flagged: rows, unread: rows, waiting: rows, drafts: rows });
    const { body, text } = await read(setup().env, MAIL_PATH);
    assert.deepEqual(body.accounts.wa_health, { state: "ok", partial: true });
    // Work headings show in the two lists read from the work Inbox, without a sender or link, and nowhere else.
    for (const [list, shown] of [[body.flagged, true], [body.unread, true], [body.waiting, false], [body.drafts, false]] as const) {
      assert.deepEqual(list.map((row: { account: string; subject: string }) => [row.account, row.subject]), [["personal", "Book ready"], ...(shown ? [["wa_health", "Roster"]] : [])]);
      if (shown) assert.deepEqual([list[1].who, list[1].link], ["", null]);
    }
    assert.equal(body.accounts.personal.partial, true);
    assert.equal(body.withheld, undefined);
    const heading = { subject: "Roster", at: "2030-01-01T08:00:00+08:00" };
    assert.deepEqual(body.work, {
      state: "ok", read_at: new Date(NOW).toISOString(), partial: true, flagged: [heading], unread: [heading],
    });
    assert.doesNotMatch(text, /Held heading|desk@|Fwd: Roster/);
  });
  it("marks work coverage incomplete if gateway rows cannot be classified", async () => {
    const accounts = { ...ACC, wa_health: { state: "ok" } };
    gate.mail = () => mailbox({ accounts, flagged: [message()], unread: [message()] });
    const clean = (await read(setup().env, MAIL_PATH)).body.work;
    assert.deepEqual(clean, { state: "ok", read_at: new Date(NOW).toISOString(), flagged: [], unread: [] });
    gate.mail = () => mailbox({ accounts, flagged: [null], unread: [{ subject: "Unknown account" }] });
    const incomplete = (await read(setup().env, MAIL_PATH)).body.work;
    assert.deepEqual(incomplete, { ...clean, partial: true });
  });
  it("reports the work PC state independently of personal availability", async () => {
    gate.mail = () => mailbox({ accounts: { personal: { state: "pc_off" }, wa_health: { state: "pc_off" } }, unread: [message({ account: "wa_health" })] });
    assert.deepEqual((await read(setup().env, MAIL_PATH)).body, { ...blankMail("unavailable"), accounts: { ...blankMail("unavailable").accounts, wa_health: { state: "pc_off" } }, work: blankWork("pc_off") });
    gate.mail = () => mailbox({ accounts: { ...ACC, wa_health: { state: "off" } }, unread: [message({ account: "wa_health" })] });
    const { body } = await read(setup().env, MAIL_PATH);
    assert.equal(body.state, "ok");
    assert.deepEqual(body.unread, []);
    assert.deepEqual(body.work, blankWork("off"));
  });
  it("allows links only to the three mail sites", async () => {
    const good = ["https://outlook.live.com/a", "https://outlook.office.com/a", "https://mail.google.com/mail/u/0/#inbox/abc"];
    const bad = ["http://mail.google.com/a", "https://mail.google.com.evil.example/a", "https://evil.example/?u=https://mail.google.com", "https://user@mail.google.com/a", "https://mail.google.com:8443/a", "javascript:alert(1)", "nonsense", null, 4];
    gate.mail = () => mailbox({ flagged: [...good, ...bad].map((link) => message({ link })) });
    const { body } = await read(setup().env, MAIL_PATH);
    assert.deepEqual(body.flagged.map((m: any) => m.link), [...good, ...bad.map(() => null)]);
    assert.equal("partial" in body.accounts.personal, false);
  });
  it("hides patient numbers, held rows and secrets", async () => {
    gate.mail = () => mailbox({
      flagged: [message({ subject: "Jane Citizen UMRN A1234567" }), message({ who: "Jane Citizen", subject: "UMRN A1234567" }), message({ subject: "Words to hide", who: "Name to hide", held: true })],
      drafts: [message({ subject: "key " + fakeToken, who: null })],
    });
    const { body, text } = await read(setup().env, MAIL_PATH);
    assert.deepEqual(body.flagged.map((m: any) => [m.who, m.subject]), [["Library Desk", "Jane Citizen UMRN [patient number hidden]"], ["Jane Citizen", "UMRN [patient number hidden]"], ["", "Private email"]]);
    assert.equal(body.withheld, 1);
    assert.equal("partial" in body.accounts.personal, false);
    assert.equal(body.drafts.length, 1);
    assert.doesNotMatch(text, /A1234567|ghp_0123|to hide/);
  });
  it("is off unless the switch says exactly on", async () => {
    for (const v of ["", "off", "On"]) assert.deepEqual((await read(setup({ ...SWITCHES, [MAIL_SWITCH_KEY]: v }).env, MAIL_PATH)).body, blankMail("off"));
    assert.equal(asked.length, 0);
  });
});
