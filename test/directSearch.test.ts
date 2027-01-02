// search_everywhere direct cloud routes (PC off). All data below is made up; no real mail, clinical or patient data.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { withLibraryHides } from "./libraryHidesFixture.ts";
import { sanitiseGithubQuery, searchGithubDirect } from "../src/directSearch.ts";
import { setGlobalEstop } from "../src/estop.ts";
import { buildCloudSearchAdapters, runSearchEverywhere } from "../src/searchEverywhere.ts";
import type { Env } from "../src/types.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const SA_KEY = JSON.stringify({
  client_email: "search@example.test",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
});
const ROOT = "1zPC7wt0BMqbJRE-SekxEaxUrNMnS_ckq";
const SOURCES = ["drive", "notion"];
const KEYS = { NOTION_SEARCH_TOKEN: "notion-test", DRIVE_SEARCH_SA_KEY: SA_KEY };

function makeEnv(overrides: Record<string, unknown> = {}): Env {
  const store = new Map<string, string>();
  const kv = withLibraryHides({
    get: async (k: string) => store.get(k) ?? null,
    put: async (k: string, v: string) => void store.set(k, v),
    delete: async (k: string) => void store.delete(k),
    list: async () => ({ keys: [], list_complete: true, cursor: "" }),
  });
  return {
    OAUTH_KV: kv,
    HUB_STATE: { idFromName: () => "primary", get: () => ({ recentStop: async () => null }) },
    MAIL_MCP_URL: "https://pc.example.test",
    MAIL_MCP_TOKEN: "pc-test",
    ...KEYS,
    ...overrides,
  } as unknown as Env;
}

const file = (name: string, parent?: string) => ({
  id: `id-${name}`, name, modifiedTime: "2026-12-20T00:00:00Z", webViewLink: `https://drive.google.com/file/d/${encodeURIComponent(name)}/view`,
  ...(parent ? { parents: [parent] } : {}),
});
const page = (title: string, extra: object = {}) => ({
  object: "page", id: "p", url: "https://www.notion.so/p", last_edited_time: "2026-12-20T00:00:00Z",
  properties: { Name: { type: "title", title: [{ plain_text: title }] } }, ...extra,
});
interface World {
  pc?: (url: string) => Response | Promise<Response>;
  files?: object[];
  folders?: object[];
  pages?: object[];
  notion?: () => Response;
}
interface Call { url: string; init?: RequestInit }

async function search(env: Env, world: World = {}, args: Record<string, unknown> = {}, hubOwner = false) {
  const calls: Call[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.startsWith("https://pc.example.test/")) return (world.pc ?? (() => new Response("tunnel down", { status: 530 })))(url);
    if (url === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "drive-test" });
    if (url.startsWith("https://www.googleapis.com/drive/v3/files?")) {
      const q = new URL(url).searchParams.get("q") ?? "";
      return Response.json({ files: q.startsWith("mimeType =") ? world.folders ?? [] : world.files ?? [] });
    }
    if (url === "https://api.notion.com/v1/search") return world.notion?.() ?? Response.json({ results: world.pages ?? [] });
    throw new Error(`unexpected request ${url}`);
  }) as typeof fetch;
  try {
    const out = await runSearchEverywhere(env, { query: "lithium monitoring", sources: SOURCES, ...args },
      { client: "dot-search", audit: () => {}, ...buildCloudSearchAdapters(env, { hubOwner }) });
    return { out, calls, titles: (source: string) => out.results.filter((r) => r.source === source).map((r) => r.title).sort() };
  } finally {
    globalThis.fetch = realFetch;
  }
}
const direct = (calls: Call[]) => calls.filter((c) => !c.url.startsWith("https://pc.example.test/"));

describe("search_everywhere direct routes: PC off", () => {
  it("finds the item in Drive and Notion", async () => {
    const { out, calls, titles } = await search(makeEnv(), {
      files: [file("PC-off test: lithium monitoring", ROOT)],
      pages: [page("PC-off test: lithium monitoring"), page("binned", { in_trash: true })],
    });
    for (const s of SOURCES) {
      assert.equal(out.sources[s].status, "ok", s);
      assert.equal(out.sources[s].count, 1, s);
      assert.deepEqual(titles(s), ["PC-off test: lithium monitoring"], s);
    }
    // Drive asks for names only, with a metadata-only read scope and a correctly signed assertion.
    const token = calls.find((c) => c.url.includes("oauth2"))!;
    const [head, claims, sig] = new URLSearchParams(String(token.init?.body)).get("assertion")!.split(".");
    assert.ok(verify("sha256", Buffer.from(`${head}.${claims}`), publicKey, Buffer.from(sig, "base64url")));
    assert.equal(JSON.parse(Buffer.from(claims, "base64url").toString()).scope, "https://www.googleapis.com/auth/drive.metadata.readonly");
    const listed = calls.filter((c) => c.url.includes("/drive/v3/files"));
    assert.ok(listed.every((c) => (c.init?.method ?? "GET") === "GET" && !c.url.includes("fullText")));
  });

  it("also covers an unreachable PC and one that never answers", async (t) => {
    const world = { pages: [page("Lithium")] };
    const down = await search(makeEnv(), { ...world, pc: () => Promise.reject(new TypeError("fetch failed")) }, { sources: ["notion"] });
    assert.equal(down.out.sources.notion.status, "ok");

    t.mock.timers.enable({ apis: ["setTimeout"] });
    const pending = search(makeEnv(), { ...world, pc: () => new Promise<Response>(() => {}) }, { sources: ["notion"] });
    for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(14_000);
    assert.equal((await pending).out.sources.notion.status, "ok");
  });

  it("waits out the PC's own 12 s deadline before going direct", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let answer!: (r: Response) => void;
    const pending = search(makeEnv(), { pc: () => new Promise<Response>((r) => { answer = r; }) }, { sources: ["notion"] });
    for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(13_000);
    answer(Response.json({ results: [{ source: "notion", title: "From the PC" }], sources: { notion: { status: "ok", count: 1 } } }));
    const { calls, titles } = await pending;
    assert.deepEqual(titles("notion"), ["From the PC"]);
    assert.deepEqual(direct(calls), []);
  });

  it("a network error that names the request never reaches the reason", async () => {
    const realText = "lithium-secret-url-text";
    const { out } = await search(makeEnv(), {
      notion: () => { throw new TypeError(`fetch failed: https://api.notion.com/?q=${realText}`); },
    }, { sources: ["notion"] });
    assert.deepEqual(out.sources.notion, { status: "error", reason: "Notion unreachable" });
  });

  it("reports a source without its key as unavailable and not configured, and contacts nothing for it", async () => {
    const { out, calls } = await search(makeEnv({ NOTION_SEARCH_TOKEN: undefined, DRIVE_SEARCH_SA_KEY: " " }));
    for (const s of SOURCES) {
      assert.equal(out.sources[s].status, "unavailable", s);
      assert.match(out.sources[s].reason ?? "", /not configured/, s);
    }
    assert.deepEqual(direct(calls), []);
  });

  it("one failing route does not affect the others, and no upstream text reaches the reason", async () => {
    const world = { files: [file("Lithium", ROOT)] };
    for (const notion of [() => new Response("secret upstream text", { status: 500 }), () => new Response("secret upstream text")]) {
      const { out } = await search(makeEnv(), { ...world, notion });
      assert.equal(out.sources.notion.status, "error");
      assert.ok(!JSON.stringify(out).includes("secret upstream"));
      assert.equal(out.sources.drive.count, 1);
    }
    const badKey = await search(makeEnv({ DRIVE_SEARCH_SA_KEY: "not-a-key-value" }), world, { sources: ["drive"] });
    assert.equal(badKey.out.sources.drive.status, "error");
    assert.ok(!JSON.stringify(badKey.out).includes("not-a-key-value"));
  });
});

describe("search_everywhere direct routes: PC on", () => {
  it("uses the PC alone when it answers, including when it finds nothing", async () => {
    const pc = (url: string) => Response.json({
      results: [{ source: "drive", title: "From the PC" }],
      sources: { drive: { status: "ok", count: 1 }, notion: { status: "ok", count: 0 } },
    });
    const { out, calls, titles } = await search(makeEnv(), { pc });
    assert.deepEqual(titles("drive"), ["From the PC"]);
    assert.equal(out.sources.notion.count, 0);
    assert.deepEqual(direct(calls), []);
  });

  it("a source that failed on the PC is not reported as searched with nothing found (made-up data)", async () => {
    const pc = () => Response.json({
      results: [{ source: "zotero", title: "Lithium paper" }],
      sources: { drive: { status: "timeout", reason: "timed out" }, notion: { status: "error", reason: "private upstream text" }, zotero: { status: "ok", count: 1 } },
    });
    const sources = [...SOURCES, "zotero"];
    const withKeys = await search(makeEnv(), { pc, files: [file("Lithium plan.pdf", ROOT)], pages: [page("Lithium page")] }, { sources });
    assert.deepEqual(withKeys.titles("drive"), ["Lithium plan.pdf"]);
    assert.deepEqual(withKeys.titles("notion"), ["Lithium page"]);
    assert.deepEqual(withKeys.titles("zotero"), ["Lithium paper"]);

    const noKeys = await search(makeEnv({ DRIVE_SEARCH_SA_KEY: "", NOTION_SEARCH_TOKEN: "" }), { pc }, { sources });
    assert.equal(noKeys.out.sources.drive.status, "unavailable");
    assert.equal(noKeys.out.sources.notion.status, "unavailable");
    assert.equal(noKeys.out.sources.zotero.status, "ok");
    assert.equal(direct(noKeys.calls).length, 0);
    assert.ok(!JSON.stringify(noKeys.out).includes("private upstream text"));
  });

  it("sources with no direct route show the PC's own failure", async () => {
    const pc = () => Response.json({ results: [], sources: { zotero: { status: "timeout" }, onedrive_personal: { status: "error" }, pc_files: { status: "excluded" } } });
    const { out } = await search(makeEnv(), { pc }, { sources: ["zotero", "onedrive_personal", "pc_files"] });
    assert.equal(out.sources.zotero.status, "timeout");
    assert.equal(out.sources.onedrive_personal.status, "error");
    assert.equal(out.sources.pc_files.status, "unavailable");
  });

  it("a stop on the PC is never worked around by a direct route", async () => {
    // The PC's bridge passes on only results, sources and dropped, so a stop there arrives with no source named.
    for (const reply of [{ results: [], sources: {}, dropped: {} }, { results: [], sources: {}, estop: true, note: "ESTOP is on" }]) {
      const { out, calls } = await search(makeEnv(), { pc: () => Response.json(reply), files: [file("Lithium plan.pdf", ROOT)] }, { sources: [...SOURCES, "zotero"] });
      for (const s of [...SOURCES, "zotero"]) {
        assert.equal(out.sources[s].status, "unavailable", s);
        assert.match(out.sources[s].reason ?? "", /ESTOP|stopped/, s);
      }
      assert.equal(direct(calls).length, 0);
    }
  });

  it("Drive never reads as 0 found when the PC failed and only the agents' folder was searched", async () => {
    const pc = () => Response.json({ results: [], sources: { drive: { status: "timeout" } } });
    for (const world of [{ pc }, {}]) {
      const { out } = await search(makeEnv(), world, { sources: ["drive"] });
      assert.equal(out.sources.drive.status, "unavailable");
      assert.equal(out.sources.drive.count, undefined);
    }
    // The owner's hub page keeps what it showed before when the PC is off.
    const owner = await search(makeEnv(), {}, { sources: ["drive"] }, true);
    assert.deepEqual(owner.out.sources.drive, { status: "ok", count: 0 });
  });

  it("a source the PC has no route to reads unavailable, and Drive still tries its direct route", async () => {
    const pc = () => Response.json({ results: [], sources: { drive: { status: "unavailable" }, notes: { status: "unavailable" } } });
    const { out, titles } = await search(makeEnv(), { pc, files: [file("Lithium plan.pdf", ROOT)] }, { sources: ["drive", "notes"] });
    assert.deepEqual(titles("drive"), ["Lithium plan.pdf"]);
    assert.equal(out.sources.notes.status, "unavailable");
  });

  it("a PC that names a source as not searched stays a refusal for it", async () => {
    const pc = () => Response.json({ results: [], sources: { drive: { status: "excluded" }, notion: { status: "ok", count: 0 } } });
    const { out, calls } = await search(makeEnv(), { pc, files: [file("Lithium plan.pdf", ROOT)] });
    assert.equal(out.sources.drive.status, "unavailable");
    assert.equal(out.sources.notion.count, 0);
    assert.equal(direct(calls).length, 0);
  });

  it("a refusal by the PC stays a refusal", async () => {
    for (const status of [302, 400, 401, 403]) {
      const { out, calls } = await search(makeEnv(), { pc: () => new Response(null, { status }) });
      for (const s of SOURCES) assert.equal(out.sources[s].status, "error", `${s} ${status}`);
      assert.deepEqual(direct(calls), []);
    }
  });
});

describe("search_everywhere direct routes: mail stays PC only without the gateway", () => {
  it("has no direct route for personal mail, so a PC that is off is never 0 found", async () => {
    for (const hubOwner of [false, true]) {
      for (const pc of [() => new Response("down", { status: 530 }), () => Promise.reject(new TypeError("fetch failed"))]) {
        const { out, calls } = await search(makeEnv(), { pc }, { sources: ["mail_personal"] }, hubOwner);
        assert.equal(out.sources.mail_personal.status, hubOwner ? "error" : "unavailable");
        assert.match(out.sources.mail_personal.reason ?? "", hubOwner ? /pc bridge/ : /^paused: the PC is off/);
        assert.deepEqual(direct(calls), []);
      }
    }
  });
});

describe("search_everywhere direct routes: safeguards", () => {
  it("ESTOP on: nothing is contacted, also when it is set during the PC wait", async () => {
    const stopped = makeEnv();
    await setGlobalEstop(stopped, { setBy: "test", source: "cli" });
    const first = await search(stopped);
    assert.equal(first.out.estop, true);
    assert.deepEqual(first.calls, []);

    const env = makeEnv();
    const late = await search(env, {
      pc: async () => {
        await setGlobalEstop(env, { setBy: "test", source: "cli" });
        return new Response(null, { status: 530 });
      },
    });
    assert.deepEqual(direct(late.calls), []);
    assert.deepEqual(late.out.results, []);
  });

  it("hides a patient number in a query before any direct route sees it", async () => {
    const { out, calls } = await search(makeEnv(), {}, { query: "Jane Citizen UMRN A1234567" });
    assert.ok(direct(calls).length > 0);
    // The PC is the owner's own machine and gets the query as typed; only the direct routes are checked here.
    const sent = direct(calls).map((c) => `${decodeURIComponent(c.url.replaceAll("+", " "))} ${String(c.init?.body ?? "")}`).join("\n");
    assert.doesNotMatch(sent, /A1234567/);
    assert.match(sent, /\[patient number hidden\]/);
    assert.doesNotMatch(JSON.stringify(out), /A1234567/);
  });

  it("hides patient numbers in results on every route and drops none", async () => {
    const { out } = await search(makeEnv(), {
      files: [file("Jane Citizen UMRN A1234567", ROOT)],
      pages: [page("Jane Citizen UMRN A1234567")],
    });
    assert.deepEqual(out.results.map((r: { title: string }) => r.title), ["Jane Citizen UMRN [patient number hidden]", "Jane Citizen UMRN [patient number hidden]"]);
    assert.equal(out.dropped.patient, 0);
    assert.doesNotMatch(JSON.stringify(out), /A1234567/);
  });

  it("Drive keeps to AI-Agent-Storage and drops excluded subfolders", async () => {
    const folders = [
      { id: "notes", name: "Notes", parents: [ROOT] },
      { id: "ocr", name: "Clinical-OCR-batch1", parents: ["notes"] },
      { id: "deep", name: "pages", parents: ["ocr"] },
      { id: "elsewhere", name: "Emails", parents: ["my-drive"] },
      { id: "loop", name: "Loop", parents: ["loop"] },
    ];
    const { out, titles } = await search(makeEnv(), {
      folders,
      files: [file("ok", "notes"), file("ocr page", "deep"), file("other folder", "elsewhere"), file("unknown parent", "gone"),
        file("shared alone"), file("looped", "loop"), file("server.pem", "notes")],
    }, { sources: ["drive"] });
    assert.deepEqual(titles("drive"), ["ok"]);
    assert.equal(out.dropped.excluded_path, 2);
  });

  it("cannot bring back a hidden flowchart, by name, folder or link", async () => {
    const names = [
      "Depression_Algorithm.md", "MDD Episode Algorithm - 2026.pdf", "Depression Algorithms.pdf",
      "library__b1__Depression_Algorithm.pdf", "Depression Algorithm (RANZCP).docx", "guide fec425ba4140.pdf",
    ];
    const notion = (title: string, url = "https://www.notion.so/p") => page(title, { url });
    const { out, titles } = await search(makeEnv(), {
      folders: [{ id: "chart", name: "Depression Algorithm", parents: [ROOT] }],
      files: [...names.map((n) => file(n, ROOT)), file("page 1.png", "chart"), file("Lithium.pdf", ROOT)],
      pages: [
        ...names.map((n) => notion(n)),
        notion("Untitled", "https://www.notion.so/Depression-Algorithm-0123456789abcdef"),
        notion("Lithium"),
      ],
    });
    assert.deepEqual(titles("drive"), ["Lithium.pdf"]);
    assert.deepEqual(titles("notion"), ["Lithium"]);
    assert.ok(!/algorithm|fec425/i.test(JSON.stringify(out.results)));
  });

  it("escapes the Drive query, so search text cannot add a clause", async () => {
    const { calls } = await search(makeEnv(), {}, { query: "x' or name contains 'y \\", sources: ["drive"] });
    const q = calls.map((c) => new URL(c.url).searchParams.get("q") ?? "").find((v) => v.startsWith("name"))!;
    assert.equal(q.replace(/'(?:[^'\\]|\\.)*'/g, "S"), "name contains S and name contains S and name contains S and name contains S and name contains S and name contains S and trashed = false and mimeType != S and mimeType != S");
  });
});

describe("sanitiseGithubQuery", () => {
  it("preserves allowed positive repo:BigSimmo/<repo> qualifiers", () => {
    assert.equal(sanitiseGithubQuery("repo:BigSimmo/edge-platform cache"), "repo:BigSimmo/edge-platform cache");
    assert.equal(sanitiseGithubQuery('repo:"bigsimmo/Ward-Flow" bug'), "repo:BigSimmo/Ward-Flow bug");
    assert.equal(sanitiseGithubQuery("(repo:BigSimmo/edge-platform OR repo:BigSimmo/ai-rules)"), "(repo:BigSimmo/edge-platform OR repo:BigSimmo/ai-rules)");
  });

  it("strips excluded repos, -repo:, org:, user:, non-BigSimmo repos, and tricky edge cases", () => {
    assert.equal(sanitiseGithubQuery("repo:BigSimmo/PsychSift cache"), "cache");
    assert.equal(sanitiseGithubQuery("repo:bigsimmo/psychsift cache"), "cache");
    assert.equal(sanitiseGithubQuery('repo:"BigSimmo/PsychSift" cache'), "cache");
    assert.equal(sanitiseGithubQuery("repo:BigSimmo/PsychSift.git cache"), "cache");
    assert.equal(sanitiseGithubQuery("repo:BigSimmo/Psych%53ift cache"), "cache");
    assert.equal(sanitiseGithubQuery("-repo:BigSimmo/edge-platform cache"), "cache");
    assert.equal(sanitiseGithubQuery("--repo:BigSimmo/PsychSift cache"), "cache");
    assert.equal(sanitiseGithubQuery("org:OtherOrg user:BigSimmo repo:OtherOrg/edge-platform cache"), "cache");
    assert.equal(sanitiseGithubQuery('repo:"BigSimmo/edge-platform cache'), "cache");
    assert.equal(sanitiseGithubQuery("repo:BigSimmo/edge-platform,BigSimmo/PsychSift cache"), "cache");
    assert.equal(sanitiseGithubQuery("repo:BigSimmo/.. cache"), "cache");
    assert.equal(sanitiseGithubQuery('+repo:BigSimmo/edge-platform cache'), "+ cache");
    assert.equal(sanitiseGithubQuery('repo:"BigSimmo/edge-platform"extra cache'), "extra cache");
    assert.equal(sanitiseGithubQuery("repo:BigSimmo/PsychSift"), "");
  });
});

describe("search_everywhere with the PC off: the gateway stands in", () => {
  const off = () => new Response("down", { status: 530 });
  const PC_ONLY = ["mail_wa_health", "calendar_wa_health", "pc_files", "onedrive_personal", "mail_archive", "zotero", "supermemory"];
  const event = (subject: string, extra: object = {}) => ({ source: "personal", id: subject, start: "2026-12-30T10:00:00+08:00", end: "2026-12-30T11:00:00+08:00", calendar: "Home", location: "", subject, ...extra });
  const gateway = (overrides: Record<string, unknown> = {}) => {
    const asked: string[] = [];
    return { asked, reads: {
      searchMail: async () => { asked.push("mail"); return { state: "ok", workMailExcluded: true, partial: false, items: [{ subject: "Lithium newsletter", date: "2026-12-20" }, { subject: "FW: WA Health lithium", date: "2026-12-20" }] }; },
      calendars: async ({ start }: { start: string }) => { asked.push(`calendar ${start}`); return { mainOnly: true, sources: { personal: { state: "ok" }, work: { state: "off" } }, events: [event("Lithium talk"), event("Dentist"), event("Private", { held: true }), event("Lithium round", { source: "work" }), event("Lithium day", { calendar: "WA Health" })] }; },
      searchDrive: async () => { asked.push("drive"); return { state: "ok", items: [
        { id: "f1", name: "Lithium notes", path: "AI-Agent-Storage/Lithium notes", modifiedTime: "2026-12-20T00:00:00Z", link: "https://docs.google.com/document/d/f1" },
        { id: "f2", name: "Lithium page", path: "Clinical-OCR-batch1/Lithium page", modifiedTime: "2026-12-20T00:00:00Z" },
        { id: "f3", name: "Lithium no path" },
      ] }; },
      ...overrides,
    } };
  };
  const cloud = ["mail_personal", "calendar_personal", "drive"];

  it("answers mail, calendar and Drive online, says what was covered, and pauses what only the PC can reach", async () => {
    const { reads, asked } = gateway();
    const { out, titles } = await search(makeEnv({ DRIVE_SEARCH_SA_KEY: "", GATEWAY_READS: reads }), { pc: off }, { query: "lithium", sources: [...cloud, ...PC_ONLY], limit: 50 });
    assert.deepEqual(titles("mail_personal"), ["Lithium newsletter"]);
    assert.deepEqual(titles("calendar_personal"), ["Lithium talk"]);
    assert.deepEqual(titles("drive"), ["Lithium notes"]);
    assert.equal(asked.filter((a) => a.startsWith("calendar")).length, 2);
    for (const s of cloud) assert.match(out.sources[s].reason ?? "", /The PC did not answer/, s);
    for (const s of PC_ONLY) {
      assert.equal(out.sources[s].status, "unavailable", s);
      assert.match(out.sources[s].reason ?? "", /^paused: the PC is off.*no route.*nothing was searched/, s);
    }
  });

  it("a gateway that can't answer is never 0 found", async () => {
    const { reads } = gateway({
      searchMail: async () => ({ state: "unavailable", workMailExcluded: false, items: [] }),
      calendars: async () => ({ sources: { personal: { state: "sign_in_needed" } }, events: [] }),
      searchDrive: async () => { throw new Error("no such method"); },
    });
    const { out } = await search(makeEnv({ DRIVE_SEARCH_SA_KEY: "", GATEWAY_READS: reads }), { pc: off }, { query: "lithium", sources: cloud });
    for (const s of cloud) assert.equal(out.sources[s].status, "unavailable", s);
    const none = await search(makeEnv({ GATEWAY_READS: gateway().reads }), { pc: off }, { query: "zzz", sources: ["calendar_personal"] });
    assert.equal(none.out.sources.calendar_personal.status, "unavailable");
  });

  it("a refusal or a stop at the PC and the emergency stop never reach the gateway, and a patient number never does", async () => {
    for (const status of [400, 401, 403, 500, 503]) {
      const { reads, asked } = gateway();
      await search(makeEnv({ DRIVE_SEARCH_SA_KEY: "", GATEWAY_READS: reads }), { pc: () => new Response(null, { status }) }, { query: "lithium", sources: ["mail_personal", "calendar_personal"] });
      assert.deepEqual(asked, [], String(status));
    }
    const sent: unknown[] = [];
    const patient = gateway({
      searchMail: async (args: unknown) => { sent.push(args); return { state: "ok", workMailExcluded: true, partial: false, items: [] }; },
      calendars: async (args: unknown) => { sent.push(args); return { mainOnly: true, sources: { personal: { state: "ok" } }, events: [] }; },
      searchDrive: async (args: unknown) => { sent.push(args); return { state: "ok", items: [] }; },
    });
    const masked = await search(makeEnv({ DRIVE_SEARCH_SA_KEY: "", GATEWAY_READS: patient.reads }), { pc: off }, { query: "Jane Citizen UMRN A1234567", sources: cloud });
    assert.ok(sent.length > 0);
    assert.doesNotMatch(JSON.stringify([sent, masked.out]), /A1234567/);
    const { reads, asked } = gateway();
    await search(makeEnv({ DRIVE_SEARCH_SA_KEY: "", GATEWAY_READS: reads }), { pc: () => Response.json({ results: [], sources: {}, estop: true }) }, { query: "lithium", sources: ["calendar_personal", "drive"] });
    const env = makeEnv({ DRIVE_SEARCH_SA_KEY: "", GATEWAY_READS: reads });
    await search(env, { pc: async () => { await setGlobalEstop(env, { setBy: "test", source: "cli" }); return off(); } }, { query: "lithium", sources: cloud });
    assert.deepEqual(asked, []);
  });

  it("the PC's own 502, a gateway that can't limit calendars, and rows lost to the dates are never read as none", async () => {
    const first = gateway();
    await search(makeEnv({ GATEWAY_READS: first.reads }), { pc: () => Response.json({ error: "refused" }, { status: 502 }) }, { query: "lithium", sources: ["mail_personal", "calendar_personal"] });
    assert.deepEqual(first.asked, []);
    const { reads } = gateway({ calendars: async () => ({ sources: { personal: { state: "ok" } }, events: [event("Lithium talk")] }) });
    const { out } = await search(makeEnv({ GATEWAY_READS: reads }), { pc: off }, { query: "lithium", sources: ["mail_personal", "calendar_personal"], until: "2026-06-01" });
    for (const s of ["mail_personal", "calendar_personal"]) assert.equal(out.sources[s].status, "unavailable", s);
    assert.deepEqual(out.results, []);
  });

  it("with the PC on, the gateway is not asked", async () => {
    const { reads, asked } = gateway();
    const pc = (url: string) => Response.json(url.endsWith("/api/mail/search") ? { results: [{ subject: "Lithium", mailbox: "personal" }] }
      : { results: [], sources: { calendar_personal: { status: "ok" }, drive: { status: "ok" } } });
    const { out } = await search(makeEnv({ DRIVE_SEARCH_SA_KEY: "", GATEWAY_READS: reads }), { pc }, { query: "lithium", sources: cloud });
    for (const s of cloud) assert.equal(out.sources[s].status, "ok", s);
    for (const s of cloud) assert.equal(out.sources[s].reason, undefined, s);
    assert.deepEqual(asked, []);
  });
});

describe("searchGithubDirect", () => {
  it("asks for issues and pull requests separately, unless the query says which", async () => {
    const env = { GITHUB_RULES_READ_TOKEN: "gh-test" } as unknown as Env;
    const realFetch = globalThis.fetch;
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const q = new URL(String(input)).searchParams.get("q") ?? "";
      seen.push(q);
      const pr = q.includes("is:pull-request");
      return Response.json({ items: [{ html_url: `https://github.com/BigSimmo/ai-rules/${pr ? "pull/2" : "issues/1"}`, number: pr ? 2 : 1, title: "x", updated_at: pr ? "2026-12-31T00:00:00Z" : "2026-12-01T00:00:00Z" }] });
    }) as typeof fetch;
    try {
      const rows = await searchGithubDirect(env, { query: "cache", limit: 5, since: null });
      assert.deepEqual(rows.map((r) => r.title), ["BigSimmo/ai-rules#2 x", "BigSimmo/ai-rules#1 x"]);
      assert.equal(seen.length, 2);
      assert.ok(seen.every((q) => q.includes("org:BigSimmo") && q.includes("-repo:BigSimmo/PsychSift")));
      seen.length = 0;
      await searchGithubDirect(env, { query: "is:pr cache", limit: 5, since: null });
      assert.equal(seen.length, 1);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
