// The owner's hub search with the PC off: the private library and online mail through the gateway. Made-up data only.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { GATEWAY_PASSES, withLibraryHides } from "./libraryHidesFixture.ts";
import { setGlobalEstop } from "../src/estop.ts";
import worker from "../src/index.ts";
import { handleHubSearch } from "../src/hubSearch.ts";
import { buildCloudSearchAdapters, runSearchEverywhere } from "../src/searchEverywhere.ts";
import type { Env } from "../src/types.ts";

type Any = Record<string, any>;
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
const assertion = (aud: string, email?: string) => {
  const signed = encode({ alg: "RS256", kid: "fixture" }) + "." + encode({ aud, email, iss: "https://hub-fixture.cloudflareaccess.com", exp: Math.floor(Date.now() / 1000) + 60 });
  return signed + "." + sign("sha256", Buffer.from(signed), privateKey).toString("base64url");
};
const ok = (items: unknown[], over: Any = {}) => ({ state: "ok", note: "gateway note", items, ...over });
const GUIDE = { bucket: "BUCKET_1", phi_flags: 0, title: "Lithium guide", key: "library/lithium.md", link: "https://drive.google.com/drive/search?q=x" };

function setup(w: { library?: () => unknown; mail?: () => unknown; pc?: () => Response | Promise<Response>; hides?: string | null; env?: Any } = {}) {
  const store = new Map<string, string>();
  const kv = { get: async (k: string) => store.get(k) ?? null, put: async (k: string, v: string) => void store.set(k, v), delete: async (k: string) => void store.delete(k), list: async () => ({ keys: [], list_complete: true, cursor: "" }) };
  const calls: string[] = [];
  const env = {
    OAUTH_KV: "hides" in w ? withLibraryHides(kv, w.hides) : withLibraryHides(kv),
    HUB_STATE: { idFromName: () => "primary", get: () => ({ recentStop: async () => null }) },
    MAIL_MCP_URL: "https://pc.example.test", MAIL_MCP_TOKEN: "pc-test", ACCESS_TEAM_DOMAIN: "hub-fixture.cloudflareaccess.com", HUB_ACCESS_AUD: "hub-aud", ACCESS_AUD: "dash-aud",
    PUBLIC_RAG_SEARCH: { search: async () => { calls.push("public"); return { chunks: [{ text: "x", item: { key: "p.md", metadata: { title: "Public leaflet", privacy_bucket: "BUCKET_1_PUBLIC_LITERATURE_COLAB_OK", phi_flags: 0 } } }] }; } },
    GATEWAY_READS: {
      ...(GATEWAY_PASSES as object),
      searchLibrary: async (a: Any) => { calls.push(`library:${a.query}`); return (w.library ?? (() => ok([GUIDE])))(); },
      searchMail: async (a: Any) => { calls.push(`mail:${a.query}`); return (w.mail ?? (() => ok([{ subject: "Conference booking", date: "2026-12-20" }], { workMailExcluded: true })))(); },
    },
    ...w.env,
  } as unknown as Env;
  const withFetch = async <T>(run: () => Promise<T>): Promise<T> => {
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/cdn-cgi/access/certs")) return Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "fixture", alg: "RS256" }] });
      return (w.pc ?? (() => new Response("down", { status: 530 })))();
    }) as typeof fetch;
    try { return await run(); } finally { globalThis.fetch = real; }
  };
  const request = (query: string, headers: Record<string, string>, host = "hub.example.test") => new Request(`https://${host}/hub-api/search`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ query }) });
  const search = (query = "lithium") => withFetch(async () => await (await handleHubSearch(request(query, { "cf-access-jwt-assertion": assertion("hub-aud", "owner@example.test") }), env)).json() as Any);
  return { env, kv, calls, request, withFetch, search };
}

describe("owner's hub search with the PC off", () => {
  it("shows main library titles and online mail, and says what was covered", async () => {
    const s = setup();
    const { sources } = await s.search();
    assert.deepEqual(sources.clinical_rag, { status: "ok", items: [{ title: "Lithium guide", link: GUIDE.link }], note: "Titles from your main library's online copy." });
    assert.deepEqual(sources.mail_personal.items, [{ subject: "Conference booking", date: "2026-12-20" }]);
    assert.match(sources.mail_personal.note, /PC didn't answer.*WA Health mail wasn't searched/);
    assert.deepEqual([sources.drive.status, sources.notion.status], ["unavailable", "unavailable"]);
    assert.deepEqual(s.calls.sort(), ["library:lithium", "mail:lithium"]);
  });

  it("asks the library alone when the library section searches", async () => {
    const s = setup();
    const ask = (only: unknown) => s.withFetch(async () => handleHubSearch(new Request("https://hub.example.test/hub-api/search", {
      method: "POST", headers: { "content-type": "application/json", "cf-access-jwt-assertion": assertion("hub-aud", "owner@example.test") }, body: JSON.stringify({ query: "lithium", only }),
    }), s.env));
    const { sources } = await (await ask("library")).json() as Any;
    assert.deepEqual(sources, { clinical_rag: { status: "ok", items: [{ title: "Lithium guide", link: GUIDE.link }], note: "Titles from your main library's online copy." } });
    assert.deepEqual(s.calls, ["library:lithium"]);
    for (const only of ["mail", ["library"], null, ""]) assert.equal((await ask(only)).status, 400);
    assert.equal(s.calls.length, 1);
  });

  it("withholds the entire private result if any row lacks clean B1/B2 provenance", async () => {
    for (const bad of [{ bucket: undefined }, { bucket: "BUCKET_3" }, { phi_flags: 1 }, { phi_flags: "0" }, { phi_flags: undefined }]) {
      const s = setup({ library: () => ok([GUIDE, { ...GUIDE, ...bad }]) });
      const result = (await s.search()).sources.clinical_rag;
      assert.deepEqual(result.items, []);
      assert.notEqual(result.status, "ok");
      assert.ok(!s.calls.includes("public"));
    }
  });

  it("uses the PC's own mail when it answers, or refuses, and never the gateway's", async () => {
    const on = setup({ pc: () => Response.json({ workMailExcluded: true, results: [{ subject: "From the PC", date: "2026-12-19" }], sources: {} }) });
    const { sources } = await on.search();
    assert.deepEqual(sources.mail_personal, { status: "ok", items: [{ subject: "From the PC", date: "2026-12-19" }] });
    const refused = setup({ pc: () => new Response(null, { status: 403 }) });
    assert.equal((await refused.search()).sources.mail_personal.status, "error");
    assert.ok(![...on.calls, ...refused.calls].some((c) => c.startsWith("mail:")));
  });

  it("withholds unverified personal search results on either transport", async () => {
    const rows = [{ subject: "Unknown origin", date: "2026-12-20" }];
    const pc = () => Response.json({ results: rows });
    for (const s of [setup({ pc, mail: () => ok(rows) }), setup({ mail: () => ok(rows) })]) {
      assert.deepEqual((await s.search()).sources.mail_personal, { status: "unavailable", items: [] });
    }
  });

  it("searches the online mailboxes when the PC can't say it left WA Health mail out", async () => {
    const { mail_personal } = (await setup({ pc: () => Response.json({ results: [{ subject: "Unknown origin", date: "2026-12-20" }] }) }).search()).sources;
    assert.deepEqual(mail_personal, { status: "ok", items: [{ subject: "Conference booking", date: "2026-12-20" }], note: "This searched your online mailboxes. WA Health mail wasn't searched." });
  });

  it("no agent key, wrong sign-in or missing sign-in reaches either search, on either address", async () => {
    const s = setup({ env: { EDGE_HUB_TOKEN: "edge-key", OPS_CONSOLE_TOKEN: "ops-key" } });
    const tries: Record<string, string>[] = [{}, { authorization: "Bearer edge-key" }, { authorization: "Bearer ops-key" }, { "cf-access-jwt-assertion": assertion("hub-aud") },
      { "cf-access-jwt-assertion": assertion("dash-aud", "owner@example.test") }, { authorization: "Bearer edge-key", "cf-access-jwt-assertion": assertion("dash-aud") }];
    for (const headers of tries) {
      assert.equal((await s.withFetch(() => handleHubSearch(s.request("lithium", headers), s.env))).status, 401);
      const edge = await s.withFetch(async () => worker.fetch(s.request("lithium", headers, "edge.joshsimpson.me"), s.env, { waitUntil() {} } as unknown as ExecutionContext));
      assert.ok([401, 403, 404].includes(edge.status), String(edge.status));
    }
    assert.deepEqual(s.calls, []);
  });

  // Personal mail is a source agents already search through the PC; with it off they get the online mailboxes' headings.
  it("an agent's search_everywhere never uses the gateway's private library search", async () => {
    const s = setup();
    const out = await s.withFetch(() => runSearchEverywhere(s.env, { query: "lithium", sources: ["clinical_rag", "mail_personal"] }, { client: "dot-search", audit: () => {}, ...buildCloudSearchAdapters(s.env) }));
    assert.deepEqual(s.calls.sort(), ["mail:lithium", "public"]);
    assert.deepEqual(out.results.filter((r) => r.source === "clinical_rag").map((r) => r.title), ["Public leaflet"]);
    assert.equal(out.sources.mail_personal.status, "ok");
  });

  it("hidden documents stay hidden here too, and nothing is shown when the lists can't be read", async () => {
    const hidden = { bucket: "BUCKET_2", phi_flags: 0, title: "Made-up guide", key: "library/abad1dea.md", link: "" };
    const byOrigin = { ...GUIDE, title: "Another guide", key: "library/another.md", names: ["another", "G:/Library/another_abad1dea.pdf"] };
    assert.deepEqual((await setup({ library: () => ok([hidden, byOrigin, GUIDE]) }).search()).sources.clinical_rag.items.map((i: Any) => i.title), ["Lithium guide"]);
    for (const library of [() => ok([hidden]), () => ok([], { hidden: true })]) {
      const { clinical_rag } = (await setup({ library }).search()).sources;
      assert.deepEqual(clinical_rag.items, []);
      assert.match(clinical_rag.note, /hidden or restricted/);
    }
    const s = setup({ hides: null });
    assert.deepEqual((await s.search()).sources.clinical_rag, { status: "error", items: [] });
    assert.ok(!s.calls.some((c) => c.startsWith("library")));
  });

  it("a search that failed never reads as nothing found", async () => {
    const bad = [() => ({ state: "unavailable", items: [] }), () => ({ items: [] }), () => ({ state: "ok" }), () => null, () => { throw new Error("secret-detail"); }];
    for (const fail of bad) {
      const { sources } = await setup({ library: fail, mail: fail }).search();
      assert.deepEqual([sources.clinical_rag, sources.mail_personal], [{ status: "unavailable", items: [] }, { status: "unavailable", items: [] }]);
    }
    const none = (await setup({ env: { GATEWAY_READS: undefined } }).search()).sources;
    assert.deepEqual([none.clinical_rag.status, none.mail_personal.status], ["unavailable", "error"]);
  });

  it("filters patient details again, and takes only a subject and a day for mail", async () => {
    const s = setup({
      library: () => ok([{ ...GUIDE, title: "Jane Citizen UMRN A1234567" }, { ...GUIDE, link: "javascript:alert(1)" }]),
      mail: () => ok([{ subject: "Jane Citizen UMRN A1234567", date: "2026-12-20" }, { subject: "Extra", date: "2026-12-20", from: "x" }, { subject: "Fine", date: "2026-12-20" }], { partial: true, workMailExcluded: true }),
    });
    const { sources } = await s.search();
    assert.deepEqual(sources.clinical_rag.items, [{ title: "Lithium guide" }, { title: "Jane Citizen UMRN [patient number hidden]", link: GUIDE.link }]);
    assert.deepEqual(sources.mail_personal.items, [{ subject: "Jane Citizen UMRN [patient number hidden]", date: "2026-12-20" }, { subject: "Fine", date: "2026-12-20" }]);
    assert.ok(!JSON.stringify(sources).includes("A1234567"));
    assert.match(sources.mail_personal.note, /may be missing/);
  });

  it("an emergency stop holds both, also one set while the PC is being waited for", async () => {
    const s = setup();
    await setGlobalEstop(s.env, { setBy: "test", source: "cli" });
    assert.equal((await s.search()).estop, true);
    assert.deepEqual(s.calls, []);
    const late: ReturnType<typeof setup> = setup({ pc: async () => { await setGlobalEstop(late.env, { setBy: "test", source: "cli" }); return new Response(null, { status: 530 }); } });
    assert.equal((await late.search()).sources.mail_personal.status, "unavailable");
    assert.ok(!late.calls.some((c) => c.startsWith("mail:")));
  });
});
