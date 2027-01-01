// search_everywhere cloud door tests. All data below is made up; no real mail, clinical or patient data.
import { GATEWAY_PASSES, withLibraryHides } from "./libraryHidesFixture.ts";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { handleHubSearch } from "../src/hubSearch.ts";
import { HUB_JS } from "../src/hubPage.ts";
import worker from "../src/index.ts";
import { hubHostRouteAllowed } from "../src/hub.ts";
import { handleMcp } from "../src/mcp.ts";
import { setGlobalEstop } from "../src/estop.ts";
import { isToolAllowedForClient, CLIENT_TOOL_ALLOWLISTS } from "../src/clientPolicy.ts";
import { SEARCH_EXCLUSIONS } from "../src/searchExclusions.ts";
import {
  isAllowedGithubResult,
  buildCloudSearchAdapters,
  isExcludedSearchPath,
  runSearchEverywhere,
  type SearchAdapter,
  withoutLibraryForms,
  type SearchAuditLine,
} from "../src/searchEverywhere.ts";
import { checkObjectStoreSendPatientData } from "../src/security.ts";
import { lightFilter } from "../src/vendor/light/light-filter.mjs";
import type { ClientProfileId, Env } from "../src/types.ts";

function createMemoryKV() {
  const store = new Map<string, string>();
  return {
    async get(key: string) {
      return store.get(key) ?? null;
    },
    async put(key: string, value: string) {
      store.set(key, String(value));
    },
    async delete(key: string) {
      store.delete(key);
    },
    async list(opts?: { prefix?: string }) {
      const prefix = opts?.prefix || "";
      return { keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true, cursor: "" };
    },
    store,
  };
}

function createEnv(overrides: Record<string, unknown> = {}) {
  const kv = withLibraryHides(createMemoryKV());
  const env = {
    OAUTH_KV: kv,
    HUB_STATE: { idFromName: () => "primary", get: () => ({ recentStop: async () => null }) },
    EDGE_HUB_TOKEN: "search-test-token",
    WEBHOOK_SECRET: "x",
    TELEGRAM_BOT_TOKEN: "123456:TEST_BOT_TOKEN",
    PAPERCLIP_API_KEY: "pcp_test_key_search",
    PAPERCLIP_COMPANY_ID: "comp-1",
    PAPERCLIP_PUBLIC_URL: "https://paperclip.example.test",
    MAIL_MCP_TOKEN: "mail-test-bearer",
    MAIL_MCP_URL: "https://mail.example.test",
    TELEGRAM_CHAT_ID: "-1",
    ...overrides,
  } as unknown as Env;
  return { env, kv };
}

const noEstop = async () => false;

// Canonical values from ai-rules mcp/search-everywhere/exclusions.json (the single source of truth). If this test
// fails, update src/searchExclusions.ts AND this copy only after the ai-rules file has changed by PR.
const CANONICAL_EXCLUSIONS = {
  schema_version: 1,
  sources: [
    "notion",
    "drive",
    "onedrive_personal",
    "onedrive_doh",
    "zotero",
    "notes",
    "crosswalk",
    "paperclip",
    "clinical_rag",
    "mail_personal",
    "mail_wa_health",
    "mail_archive",
    "supermemory",
    "github",
    "pc_files",
    "calendar_personal",
    "calendar_wa_health",
  ],
  cloud_excluded_sources: ["onedrive_doh"],
  github_excluded_repos: ["BigSimmo/PsychSift"],
  excluded_path_patterns: [
    "health wa[\\\\/]+patient documents",
    "clinical-ocr-",
    "healthwa-attachments",
    "[\\\\/]therapy(\\.|[\\\\/]|$)",
    "^d:[\\\\/]+secrets",
    "[\\\\/]\\.(ssh|aws|azure|gnupg|kube|docker)[\\\\/]",
    "[\\\\/]\\.env(\\.|$)",
    "\\.(pem|key|pfx|p12|kdbx|ovpn)$",
    "id_(rsa|ed25519|ecdsa)",
    "^d:[\\\\/]+repos[\\\\/]+[^\\\\/]*psychsift",
    "^d:[\\\\/]+repos[\\\\/]+(_backups|database)([\\\\/]|$)",
  ],
  titles_only_sources: ["onedrive_doh"],
  snippet_max_chars: 300,
  title_max_chars: 200,
  per_source_timeout_ms: 8000,
  default_limit: 20,
  max_limit: 50,
  max_query_chars: 300,
};

describe("search_everywhere: exclusions mirror", () => {
  it("matches the canonical ai-rules exclusions.json values", () => {
    assert.equal(SEARCH_EXCLUSIONS.schema_version, CANONICAL_EXCLUSIONS.schema_version);
    assert.deepEqual(Object.keys(SEARCH_EXCLUSIONS.sources), CANONICAL_EXCLUSIONS.sources);
    assert.deepEqual([...SEARCH_EXCLUSIONS.cloud_excluded_sources], CANONICAL_EXCLUSIONS.cloud_excluded_sources);
    assert.deepEqual([...SEARCH_EXCLUSIONS.github_excluded_repos], CANONICAL_EXCLUSIONS.github_excluded_repos);
    assert.deepEqual([...SEARCH_EXCLUSIONS.excluded_path_patterns], CANONICAL_EXCLUSIONS.excluded_path_patterns);
    assert.deepEqual([...SEARCH_EXCLUSIONS.titles_only_sources], CANONICAL_EXCLUSIONS.titles_only_sources);
    for (const k of [
      "snippet_max_chars",
      "title_max_chars",
      "per_source_timeout_ms",
      "default_limit",
      "max_limit",
      "max_query_chars",
    ] as const) {
      assert.equal(SEARCH_EXCLUSIONS[k], CANONICAL_EXCLUSIONS[k], k);
    }
    // The JSON pattern string must compile to a regex matching both slash styles.
    const re = new RegExp(SEARCH_EXCLUSIONS.excluded_path_patterns[0], "i");
    assert.ok(re.test("G:/My Drive/Health WA/Patient documents/x.pdf"));
    assert.ok(re.test("G:\\My Drive\\Health WA\\Patient documents\\x.pdf"));
  });

  it("catches URL-encoded excluded paths and links (made-up paths)", () => {
    assert.ok(isExcludedSearchPath("https://x.example/%ZZbad/Clinical%2DOCR%2D7/a.pdf"), "malformed escape elsewhere");
    assert.ok(isExcludedSearchPath("https://x.example/Health%20WA%5CPatient%20documents/a.pdf"));
    assert.ok(isExcludedSearchPath("Health+WA%2FPatient+documents%2Fa.pdf"));
    assert.ok(isExcludedSearchPath("Health%2520WA%252FPatient%2520documents"));
    assert.ok(isExcludedSearchPath("scans/Clinical%2DOCR%2D7.pdf"));
    assert.ok(isExcludedSearchPath("bad %E0%A4%A health wa/patient documents"));
    assert.ok(isExcludedSearchPath(undefined, null, "Health%20WA%5CPatient%20documents"));
    assert.equal(isExcludedSearchPath("Health%20WA%20rosters/week.pdf"), false);
    assert.equal(isExcludedSearchPath("bad %E0%A4%A rosters"), false);
  });
});

describe("search_everywhere: filtering", () => {
  it("masks the number in a fake UMRN + name record and keeps the record", async () => {
    const { env } = createEnv();
    const adapters = {
      notion: async () => [
        { title: "Ward round list", snippet: "UMRN A1234567 Patient: Jane Citizen reviewed" },
        { title: "Rostering notes", snippet: "Team meeting moved to Thursday" },
      ],
      mail_wa_health: async () => [{ title: "Referral", snippet: "MRN 1234567 Name: John Example, DOB: 01/02/1980" }],
    } satisfies Record<string, SearchAdapter>;
    const out = await runSearchEverywhere(env, { query: "notes" }, { client: "openclaw", adapters, isEstopOn: noEstop, audit: () => {} });
    assert.equal(out.dropped.patient, 0);
    assert.deepEqual(out.results.map((r) => r.title).sort(), ["Referral", "Rostering notes", "Ward round list"]);
    const text = JSON.stringify(out);
    assert.ok(!text.includes("A1234567"));
    assert.ok(!text.includes("1234567"));
    assert.equal(text.match(/\[patient number hidden\]/g)?.length, 2);
    assert.equal(out.sources.notion.status, "ok");
    assert.equal(out.sources.notion.count, 2);
    assert.equal(out.sources.mail_wa_health.count, 1);
  });

  it("keeps a result but leaves out a link carrying a patient number URL-encoded (made-up data)", async () => {
    const { env } = createEnv();
    const adapters = {
      notion: async () => [
        { title: "Clinic letter", snippet: "Follow-up booked", link: "https://example.test/doc?q=Patient%3A%20Jane%20Testperson%0AUMRN%20A1234567" },
        { title: "Rostering notes", snippet: "Team meeting moved to Thursday", link: "https://example.test/roster" },
      ],
    } satisfies Record<string, SearchAdapter>;
    const out = await runSearchEverywhere(env, { query: "notes" }, { client: "openclaw", adapters, isEstopOn: noEstop, audit: () => {} });
    assert.equal(out.dropped.patient, 0);
    assert.deepEqual(out.results.map((r) => [r.title, r.link]).sort(), [["Clinic letter", undefined], ["Rostering notes", "https://example.test/roster"]]);
    assert.ok(!JSON.stringify(out).includes("A1234567"));
  });

  it("keeps a record with a late patient number, and never shows the number (made-up data)", async () => {
    const { env } = createEnv();
    const filler = "Routine roster discussion about weekend cover and leave. ".repeat(10);
    const adapters = {
      notion: async () => [{ title: "Patient: Jane Testperson", snippet: `${filler} Patient: Jane Testperson UMRN A1234567` }],
    } satisfies Record<string, SearchAdapter>;
    const out = await runSearchEverywhere(env, { query: "roster" }, { client: "openclaw", adapters, isEstopOn: noEstop, audit: () => {} });
    assert.equal(out.dropped.patient, 0);
    assert.equal(out.results.length, 1);
    assert.ok(!JSON.stringify(out).includes("1234567"));
  });

  it("hides the patient number in a query before it goes to Public RAG (made-up data)", async () => {
    const { env } = createEnv();
    const queries: string[] = [];
    const fakeEnv = {
      ...env,
      OAUTH_KV: withLibraryHides(env.OAUTH_KV),
      GATEWAY_READS: GATEWAY_PASSES, PUBLIC_RAG_SEARCH: {
        search: async (req: { query: string }) => {
          queries.push(req.query);
          return { chunks: [{ text: "Lithium levels every 3 months", item: { key: "guides/lithium.pdf", metadata: { privacy_bucket: "BUCKET_1_PUBLIC_LITERATURE_COLAB_OK", phi_flags: 0 } } }] };
        },
      },
    } as unknown as Env;
    const { adapters } = buildCloudSearchAdapters(fakeEnv);
    const masked = await runSearchEverywhere(
      fakeEnv,
      { query: "UMRN A1234567 Jane Testperson", sources: ["clinical_rag"] },
      { client: "openclaw", adapters, isEstopOn: noEstop, audit: () => {} },
    );
    assert.equal(masked.sources.clinical_rag.status, "ok");
    assert.deepEqual(queries, ["UMRN [patient number hidden] Jane Testperson"]);
    assert.ok(!JSON.stringify(masked).includes("A1234567"));
    const ok = await runSearchEverywhere(
      fakeEnv,
      { query: "lithium monitoring", sources: ["clinical_rag"] },
      { client: "openclaw", adapters, isEstopOn: noEstop, audit: () => {} },
    );
    assert.equal(ok.sources.clinical_rag.status, "ok");
    assert.deepEqual(queries.slice(1), ["lithium monitoring"]);
  });

  it("shows a library passage with a lone Medicare or bank number, with the Medicare number hidden, also beside a name", async () => {
    const { env } = createEnv();
    const search = async (text: string) => {
      const fakeEnv = { ...env, OAUTH_KV: withLibraryHides(env.OAUTH_KV), GATEWAY_READS: GATEWAY_PASSES, PUBLIC_RAG_SEARCH: { search: async () => ({ chunks: [{ text, item: { key: "guides/lithium.pdf", metadata: { privacy_bucket: "BUCKET_1_PUBLIC_LITERATURE_COLAB_OK", phi_flags: 0 } } }] }) } } as unknown as Env;
      const { adapters } = buildCloudSearchAdapters(fakeEnv);
      return JSON.stringify(await runSearchEverywhere(
        fakeEnv,
        { query: "lithium", sources: ["clinical_rag"] },
        { client: "openclaw", adapters, isEstopOn: noEstop, audit: () => {} },
      ));
    };
    for (const own of ["Medicare 2950 12345 1", "BSB 062-000 account no 12345678"]) {
      const shown = await search(`Lithium levels every 3 months. Form example: ${own}`);
      assert.match(shown, /every 3 months/, own);
      assert.ok(!shown.includes("2950 12345"), own);
      if (own.startsWith("Medicare")) assert.ok(shown.includes("[Medicare number hidden]"), shown);
    }
    const named = await search("Lithium levels for Jane Citizen Medicare 2950 12345 1");
    assert.ok(!named.includes("2950 12345"), named);
    assert.match(named, /Jane Citizen Medicare \[Medicare number hidden\]/);
  });

  it("replaces a wrong library passage with a pointer to the original, and keeps the text around it", async () => {
    const { env } = createEnv();
    const text = "Lithium intro.\nFor atrial fibrillation: ≥50 mL/min - 150mg twice daily, <75 years & ≤49 mL/min - 110mg twice daily.\nLithium end.";
    const fakeEnv = { ...env, OAUTH_KV: withLibraryHides(env.OAUTH_KV), GATEWAY_READS: GATEWAY_PASSES, PUBLIC_RAG_SEARCH: { search: async () => ({ chunks: [{ text, item: { key: "DOAC_Algorithm.md", metadata: { privacy_bucket: "BUCKET_1_PUBLIC_LITERATURE_COLAB_OK", phi_flags: 0 } } }] }) } } as unknown as Env;
    const { adapters } = buildCloudSearchAdapters(fakeEnv);
    const out = JSON.stringify(await runSearchEverywhere(
      fakeEnv,
      { query: "lithium", sources: ["clinical_rag"] },
      { client: "openclaw", adapters, isEstopOn: noEstop, audit: () => {} },
    ));
    assert.ok(!out.includes("75 years"));
    assert.match(out, /Lithium intro\..*Withheld: the library's copy.*Lithium end\./);
  });

  it("keeps every result with a form, card or tax number, and hides the Medicare number", async () => {
    const { env } = createEnv();
    const form = "Form example: Medicare 2950 12345 1";
    const out = await runSearchEverywhere(
      env,
      { query: "lithium", sources: ["clinical_rag"] },
      {
        client: "openclaw",
        adapters: { clinical_rag: async () => [
          { title: "Lithium form", snippet: form },
          { title: "Lithium link", snippet: "Clean text", link: "https://example.test/?card=4111%201111%201111%201111" },
          { title: "Lithium path", snippet: form, path: "TFN 123 456 782.pdf" },
          { title: "Lithium clean", snippet: "Levels every 3 months" },
        ] },
        isEstopOn: noEstop,
        audit: () => {},
      } as never,
    );
    assert.deepEqual(out.results.map((r) => r.title).sort(), ["Lithium clean", "Lithium form", "Lithium link", "Lithium path"]);
    assert.equal(out.dropped.patient, 0);
    assert.ok(!JSON.stringify(out).includes("2950 12345"));
    assert.equal(JSON.stringify(out).match(/\[Medicare number hidden\]/g)?.length, 2);
    assert.equal(checkObjectStoreSendPatientData(withoutLibraryForms(out)).blocked, false);
  });

  it("never returns the hidden depression flowcharts from Public RAG, by any identifier", async () => {
    const { env } = createEnv();
    const text = "No: address the illness.";
    const pub = { privacy_bucket: "BUCKET_1_PUBLIC_LITERATURE_COLAB_OK", phi_flags: 0 };
    const fakeEnv = {
      ...env,
      OAUTH_KV: withLibraryHides(env.OAUTH_KV),
      GATEWAY_READS: GATEWAY_PASSES, PUBLIC_RAG_SEARCH: {
        search: async () => ({
          chunks: [
            { text, item: { key: "library__b1__Depression_Algorithm.md", metadata: pub } },
            { text, filename: "MDD_Episode_Algorithm.md", item: { key: "opaque.md", metadata: pub } },
            { text, item: { key: "opaque2.md", metadata: { ...pub, title: "Depression Algorithms" } } },
            { text, item: { key: "Depression Algorithm v2.pdf", metadata: pub } },
            { text, item: { key: "guides/Depression Algorithm_final.pdf", metadata: pub } },
            { text, item: { key: "opaque3.md", metadata: { ...pub, title: "Depression Algorithm (RANZCP)" } } },
            { text, item: { key: "opaque4.md", metadata: { ...pub, title: "MDD Episode Algorithm - 2026" } } },
            { text: "Lithium levels every 3 months. See Depression_Algorithm.md", item: { key: "guides/lithium.pdf", metadata: pub } },
          ],
        }),
      },
    } as unknown as Env;
    const { adapters } = buildCloudSearchAdapters(fakeEnv);
    const out = await runSearchEverywhere(
      fakeEnv,
      { query: "lithium depression", sources: ["clinical_rag"] },
      { client: "openclaw", adapters, isEstopOn: noEstop, audit: () => {} },
    );
    assert.deepEqual(out.results.map((r) => r.title), ["guides/lithium.pdf"]);
    assert.ok(!JSON.stringify(out).includes("address the illness"));
  });

  it("never calls cloud-excluded sources, even when named and even if an adapter exists", async () => {
    const { env } = createEnv();
    let called = 0;
    const spy: SearchAdapter = async () => {
      called += 1;
      return [{ title: "should never appear" }];
    };
    const out = await runSearchEverywhere(
      env,
      { query: "anything", sources: ["onedrive_doh", "notion", "made_up"] },
      { client: "dot", adapters: { onedrive_doh: spy }, isEstopOn: noEstop, audit: () => {} },
    );
    assert.equal(called, 0);
    assert.equal(out.sources.onedrive_doh.status, "excluded");
    assert.equal(out.sources.notion.status, "unavailable");
    assert.equal(out.sources.made_up.status, "unknown_source");
    assert.equal(out.results.length, 0);
  });

  it("drops excluded paths (Health WA patient documents, Clinical-OCR-*) and caps title/snippet", async () => {
    const { env } = createEnv();
    const adapters: Record<string, SearchAdapter> = {
      drive: async () => [
        { title: "plan.docx", path: "G:\\My Drive\\Health WA\\Patient documents\\plan.docx" },
        { title: "scan", link: "https://drive.example.test/Health%20WA/Patient%20documents/scan.pdf" },
        { title: "Clinical-OCR-batch7 output.txt" },
        { title: "x".repeat(500), snippet: "y ".repeat(400), path: "G:\\My Drive\\library\\ok.pdf" },
      ],
    };
    const out = await runSearchEverywhere(env, { query: "plan" }, { client: "grok", adapters, isEstopOn: noEstop, audit: () => {} });
    assert.equal(out.dropped.excluded_path, 3);
    assert.equal(out.results.length, 1);
    assert.ok(out.results[0].title.length <= SEARCH_EXCLUSIONS.title_max_chars);
    assert.ok(out.results[0].snippet.length <= SEARCH_EXCLUSIONS.snippet_max_chars);
    assert.ok(!("path" in out.results[0]));
  });

  it("redacts secrets, applies since, and enforces query/limit bounds", async () => {
    const { env } = createEnv();
    const adapters: Record<string, SearchAdapter> = {
      paperclip: async () =>
        Array.from({ length: 60 }, (_, i) => ({
          title: `Task ${i}`,
          snippet: i === 0 ? "key ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345 leaked" : "fine",
          date: i === 1 ? "2020-01-01" : "2026-12-10",
        })),
    };
    const out = await runSearchEverywhere(env, { query: "task", since: "2026-12-01", limit: 999 }, { client: "openclaw", adapters, isEstopOn: noEstop, audit: () => {} });
    assert.equal(out.results.length, SEARCH_EXCLUSIONS.max_limit);
    assert.equal(out.dropped.before_since, 1);
    assert.ok(!JSON.stringify(out).includes("ghp_ABCDEFGHIJ"));
    const def = await runSearchEverywhere(env, { query: "task" }, { client: "openclaw", adapters, isEstopOn: noEstop, audit: () => {} });
    assert.equal(def.results.length, SEARCH_EXCLUSIONS.default_limit);
    await assert.rejects(() => runSearchEverywhere(env, { query: "q".repeat(301) }, { client: "openclaw", adapters, isEstopOn: noEstop, audit: () => {} }));
    await assert.rejects(() => runSearchEverywhere(env, { query: "  " }, { client: "openclaw", adapters, isEstopOn: noEstop, audit: () => {} }));
  });

  it("takes turns between sources so one busy source cannot fill the list", async () => {
    const { env } = createEnv();
    const many = (n: number, label: string) => async () => Array.from({ length: n }, (_, i) => ({ title: `${label} ${i}` }));
    const out = await runSearchEverywhere(
      env,
      { query: "zz", limit: 6 },
      { client: "openclaw", adapters: { notion: many(30, "notion"), paperclip: many(2, "paperclip") }, isEstopOn: noEstop, audit: () => {} },
    );
    assert.equal(out.results.filter((r) => r.source === "paperclip").length, 2);
  });
});

describe("search_everywhere: isolation, ESTOP and audit", () => {
  it("one slow source times out without blocking the others; a failing source reports error", async () => {
    const { env } = createEnv();
    const adapters: Record<string, SearchAdapter> = {
      notion: () => new Promise((resolve) => setTimeout(() => resolve([{ title: "late" }]), 2_000)),
      paperclip: async () => [{ title: "Quick result" }],
      zotero: async () => {
        throw new Error("upstream 503");
      },
    };
    const t0 = Date.now();
    const out = await runSearchEverywhere(env, { query: "quick" }, { client: "hermes-cloud", adapters, timeoutMs: 100, isEstopOn: noEstop, audit: () => {} });
    assert.ok(Date.now() - t0 < 1_500, "slow source must not hold up the response");
    assert.equal(out.sources.notion.status, "timeout");
    assert.equal(out.sources.zotero.status, "error");
    assert.equal(out.sources.paperclip.status, "ok");
    assert.deepEqual(out.results.map((r) => r.title), ["Quick result"]);
  });

  it("returns nothing and calls no source when the gateway ESTOP is on", async () => {
    const { env } = createEnv();
    const set = await setGlobalEstop(env, { reason: "search test", setBy: "josh:cli", source: "cli" });
    assert.equal(set.ok, true);
    let called = 0;
    const audits: SearchAuditLine[] = [];
    const out = await runSearchEverywhere(
      env,
      { query: "anything" },
      {
        client: "openclaw",
        adapters: { notion: async () => { called += 1; return [{ title: "x" }]; } },
        audit: (l) => { audits.push(l); },
      },
    );
    assert.equal(called, 0);
    assert.equal(out.results.length, 0);
    assert.equal(out.estop, true);
    assert.equal(audits.length, 1);
    assert.equal(audits[0].estop, true);
  });

  it("writes exactly one content-free audit line (no query text, no result text) to the audit KV", async () => {
    const { env, kv } = createEnv();
    const query = "zebracorn unique phrase";
    const adapters: Record<string, SearchAdapter> = {
      notion: async () => [{ title: "Secret garden plan", snippet: "zebracorn appears here" }],
    };
    const out = await runSearchEverywhere(env, { query, sources: ["notion", "onedrive_doh", "zebracorn_source"] }, { client: "grok", adapters, isEstopOn: noEstop });
    assert.equal(out.results.length, 1);
    const auditKeys = [...kv.store.keys()].filter((k) => k.startsWith("audit:"));
    assert.equal(auditKeys.length, 1);
    const raw = kv.store.get(auditKeys[0])!;
    assert.ok(!raw.toLowerCase().includes("zebracorn"));
    assert.ok(!raw.includes("Secret garden"));
    const line = JSON.parse(raw);
    assert.equal(line.tool_name, "search_everywhere");
    assert.equal(line.target, "grok");
    assert.deepEqual(line.sources_asked, ["notion", "onedrive_doh"]);
    assert.deepEqual(line.counts, { notion: 1, onedrive_doh: "excluded" });
    assert.equal(line.returned, 1);
    assert.equal(line.unknown_sources, 1);
    assert.equal(typeof line.latency_ms, "number");
  });
});

describe("search_everywhere: MCP wiring and client allow-list", () => {
  const searchOnlyClients: ClientProfileId[] = ["hermes-cloud-search", "openclaw-search", "dot-search", "grok-search", "antigravity-cloud-search"];
  const cloudClients: ClientProfileId[] = ["hermes-cloud", "openclaw", "dot", "grok", "antigravity-cloud", ...searchOnlyClients];

  it("search-only labels add only search_everywhere to what an unlabelled caller gets (no mail, no PC command)", () => {
    for (const c of searchOnlyClients) {
      const extra = [...CLIENT_TOOL_ALLOWLISTS[c]].filter((t) => !CLIENT_TOOL_ALLOWLISTS.anonymous.has(t));
      assert.deepEqual(extra, ["search_everywhere"], c);
      for (const t of ["mail_outlook_read", "mail_outlook_search", "mail_outlook_draft", "edge_pc_readonly_cmd", "edge_pc_cmd_enqueue", "patient_lookup"]) {
        assert.equal(CLIENT_TOOL_ALLOWLISTS[c].has(t), false, `${c} ${t}`);
      }
    }
  });

  it("allows only the cloud agent clients and their search-only labels", () => {
    for (const c of Object.keys(CLIENT_TOOL_ALLOWLISTS) as ClientProfileId[]) {
      assert.equal(isToolAllowedForClient(c, "search_everywhere"), cloudClients.includes(c), c);
    }
  });

  async function call(env: Env, client: string | undefined, method: string, params?: unknown) {
    const headers: Record<string, string> = { "content-type": "application/json", authorization: "Bearer search-test-token" };
    if (client) headers["x-edge-client-id"] = client;
    const resp = await handleMcp(
      new Request("https://edge.example.test/mcp", {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
      env,
    );
    return (await resp.json()) as any;
  }

  it("lists the tool as read-only for cloud clients and denies anonymous", async () => {
    const { env } = createEnv();
    for (const c of cloudClients) {
      const list = await call(env, c, "tools/list");
      const tool = list.result.tools.find((t: { name: string }) => t.name === "search_everywhere");
      assert.ok(tool, c);
      assert.equal(tool.annotations.readOnlyHint, true);
    }
    const anon = await call(env, undefined, "tools/list");
    assert.equal(anon.result.tools.some((t: { name: string }) => t.name === "search_everywhere"), false);
    const denied = await call(env, "pc-operator", "tools/call", { name: "search_everywhere", arguments: { query: "x" } });
    assert.equal(denied.error.code, -32003);
  });

  it("the last patient check never blocks a reply, and the light filter hides a Medicare number wherever it sits", () => {
    const form = { source: "clinical_rag", title: "Lithium guideline", snippet: "Form example: Medicare 2950 12345 1" };
    const check = (results: unknown[], extra = {}) => {
      const output = withoutLibraryForms({ query: "lithium", results, ...extra });
      assert.equal(checkObjectStoreSendPatientData(output).blocked, false);
      const shown = JSON.stringify(lightFilter(output).value);
      assert.ok(!shown.includes("2950 12345"), shown);
      return shown;
    };
    assert.match(check([form]), /\[Medicare number hidden\]/);
    assert.match(check([form, { source: "calendar_personal", title: "Jane Citizen", snippet: "" }]), /Jane Citizen/);
    const card = "4111 1111 1111 1111";
    check([form, { source: "supermemory", title: "Note", snippet: "", space: card }]);
    check([{ ...form, link: `https://example.test/?c=${card}` }]);
    check([form], { note: card });
    check([{ ...form, snippet: "Jane Citizen Medicare 2950 12345 1" }]);
    check([{ ...form, source: "notion" }]);
    assert.ok(!JSON.stringify(lightFilter({ medicareNumber: 2950123451 }).value).includes("2950123451"));
    assert.deepEqual(lightFilter({ run_id: 2950123451 }).value, { run_id: 2950123451 });
  });

  it("end to end: mail split by mailbox, patient numbers hidden, excluded sources never fetched", async () => {
    const { env } = createEnv();
    env.OAUTH_KV = withLibraryHides(env.OAUTH_KV);
    const fetched: string[] = [];
    const realFetch = globalThis.fetch;
    const pcBodies: Array<{ sources: string[] }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      fetched.push(url);
      if (url.endsWith("/api/search-everywhere")) {
        pcBodies.push(JSON.parse(String(init?.body)));
        return new Response(
          JSON.stringify({
            results: [
              { source: "zotero", title: "Roster fatigue study", snippet: "shift work" },
              { source: "notion", title: "Ward list", snippet: "UMRN A7654322 Patient: John Sample" },
              { source: "supermemory", title: "[wardflow_design] Roster note (made-up)", snippet: "x", space: "wardflow_design" },
              { source: "github", title: "BigSimmo/demo#1 Roster script (made-up)", snippet: "y", url: "https://github.com/BigSimmo/demo/issues/1" },
            ],
            sources: Object.fromEntries(["zotero", "notion", "supermemory", "github"].map((s) => [s, { status: "ok", count: 1 }])),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/api/mail/search")) {
        return new Response(
          JSON.stringify({
            results: [
              { subject: "Roster swap", preview: "Can you cover Friday?", store: "personal", received: "2026-12-10T01:00:00Z" },
              { subject: "Bed meeting", preview: "Moved to 9am", store: "wa_health", received: "2026-12-11T01:00:00Z" },
              { subject: "Handover", preview: "UMRN A7654321 Patient: Mary Sample", store: "wa_health" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/issues?q=")) {
        return new Response(JSON.stringify([{ identifier: "JOS-1", title: "Roster tooling", description: "fix" }]), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    try {
      const res = await call(env, "openclaw", "tools/call", {
        name: "search_everywhere",
        arguments: { query: "roster", sources: ["mail_personal", "mail_wa_health", "paperclip", "onedrive_doh", "supermemory", "github", "zotero", "notion"] },
      });
      const out = JSON.parse(res.result.content[0].text);
      assert.equal(out.sources.mail_personal.count, 1);
      assert.equal(out.sources.mail_wa_health.count, 2);
      assert.equal(out.sources.paperclip.count, 1);
      assert.equal(out.sources.onedrive_doh.status, "excluded");
      // Supermemory and GitHub (14 Dec 2026) come through the PC door; each Supermemory hit names its space.
      assert.equal(out.sources.supermemory.count, 1);
      assert.equal(out.sources.github.count, 1);
      assert.ok(out.results.some((r: { space?: string }) => r.space === "wardflow_design"));
      // Zotero and Notion have no cloud route of their own: they are asked through the PC door, once per call.
      assert.equal(out.sources.zotero.count, 1);
      assert.equal(out.sources.notion.status, "ok");
      assert.equal(pcBodies.length, 1, "PC door is asked once per call");
      assert.ok(pcBodies[0].sources.every((s) => s !== "onedrive_doh"));
      // Only the PC-door sources this call asked for, with room for each (14 Dec 2026).
      assert.deepEqual([...pcBodies[0].sources].sort(), ["github", "notion", "supermemory", "zotero"]);
      assert.equal((pcBodies[0] as unknown as { limit: number }).limit, 50);
      assert.equal(out.dropped.patient, 0);
      assert.ok(!res.result.content[0].text.includes("A7654321"));
      assert.ok(!res.result.content[0].text.includes("A7654322"));
      assert.equal(res.result.content[0].text.match(/\[patient number hidden\]/g)?.length, 2);
      assert.equal(fetched.filter((u) => u.endsWith("/api/mail/search")).length, 1, "mail is fetched once per call");
      assert.ok(fetched.every((u) => !/onedrive/i.test(u)));
      assert.ok(out.results.find((r: { id?: string }) => r.id === "JOS-1"));
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("search_everywhere: 14 Dec 2026 filters", () => {
  it("until drops newer results; since and until make a date range", async () => {
    const out = await runSearchEverywhere(
      {} as never,
      { query: "plan", since: "2026-12-01", until: "2026-12-10" },
      {
        client: "dot-search",
        adapters: { notion: async () => [
          { title: "plan old", date: "2026-11-20T00:00:00Z" },
          { title: "plan in range", date: "2026-12-10T18:00:00Z" },
          { title: "plan new", date: "2026-12-11T00:00:00Z" },
        ] },
        isEstopOn: noEstop,
        audit: () => {},
      },
    );
    assert.deepEqual(out.results.map((r) => r.title), ["plan in range"]);
    assert.equal(out.dropped.before_since, 1);
    assert.equal(out.dropped.after_until, 1);
  });


});

describe("search_everywhere: GitHub excludes PsychSift (Josh, 14 Dec 2026)", () => {
  it("drops PsychSift results and results with no GitHub repo link", () => {
    assert.equal(isAllowedGithubResult({ link: "https://github.com/BigSimmo/demo/issues/1" }), true);
    assert.equal(isAllowedGithubResult({ link: "https://github.com/BigSimmo/PsychSift/pull/2" }), false);
    assert.equal(isAllowedGithubResult({ url: "https://github.com/bigsimmo/psychsift/blob/x/a.ts" }), false);
    assert.equal(isAllowedGithubResult({ link: "https://example.com/BigSimmo/demo" }), false);
    assert.equal(isAllowedGithubResult({ title: "no link" }), false);
    assert.equal(isAllowedGithubResult({
      link: "https://github.com/BigSimmo/demo", url: "https://github.com/BigSimmo/PsychSift",
    }), false);
  });
});

describe("search_everywhere: Paperclip asks only for what it returns (14 Dec 2026)", () => {
  it("sends limit, and retries without it when an older server rejects it", async () => {
    const { env } = createEnv();
    const seen: string[] = [];
    const orig = globalThis.fetch;
    let reject = false;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      seen.push(url);
      if (reject && url.includes("&limit=")) return new Response("bad limit", { status: 400 });
      return new Response(JSON.stringify([{ identifier: "JOS-1", title: "Made-up issue" }]), { status: 200 });
    }) as typeof fetch;
    try {
      const { adapters } = buildCloudSearchAdapters(env);
      const out = await adapters.paperclip!({ query: "zzq", limit: 5 });
      assert.equal(out.length, 1);
      assert.ok(seen[0]?.includes("/issues?q=zzq&limit=5"), seen[0]);
      seen.length = 0;
      reject = true;
      const again = await adapters.paperclip!({ query: "zzq", limit: 5 });
      assert.equal(again.length, 1);
      assert.equal(seen.length, 2);
      assert.ok(!seen[1]?.includes("limit="));
    } finally {
      globalThis.fetch = orig;
    }
  });
});

describe("search_everywhere: PC files and calendars on the cloud door (Josh, 14 Dec 2026)", () => {
  it("asks PC files and both calendars through the PC door and keeps the full exclusion list", async () => {
    const { PC_DOOR_SOURCES, isExcludedSearchPath } = await import("../src/searchEverywhere.ts");
    for (const s of ["pc_files", "calendar_personal", "calendar_wa_health"]) assert.ok((PC_DOOR_SOURCES as readonly string[]).includes(s), s);
    assert.ok(!(PC_DOOR_SOURCES as readonly string[]).includes("onedrive_doh"));
    for (const p of ["D:\\secrets\\k.txt", "C:\\u\\.ssh\\id_ed25519", "C:\\u\\proj\\.env", "D:\\Repos\\PsychSift\\a.md", "C:\\u\\Documents\\Therapy\\n.docx"]) {
      assert.ok(isExcludedSearchPath("a title first", p), p);
    }
    assert.ok(!isExcludedSearchPath("plan.md", "C:\\u\\Documents\\plan.md"));
  });
});

describe("search_everywhere: cached Paperclip issue search (Josh, 14 Dec 2026, rec 7)", () => {
  it("builds the cache by pages, hides patient numbers in issues, and searches it without calling Paperclip", async () => {
    const { refreshPaperclipIssueCacheIfDue, readPaperclipIssueCache, PAPERCLIP_CACHE_KEY } = await import("../src/paperclipIssueCache.ts");
    const { env, kv } = createEnv();
    const page1 = Array.from({ length: 500 }, (_, i) => ({ id: `u${i}`, identifier: `JOSA-${i}`, title: `Made-up task ${i}`, description: "routine work", updatedAt: `2026-12-${String((i % 28) + 1).padStart(2, "0")}` }));
    const page2 = [
      { id: "u900", identifier: "JOSA-900", title: "Speed up search cache", description: "budget for zzq widget", updatedAt: "2026-12-14" },
      { id: "u901", identifier: "JOSA-901", title: "Review Jane Citizen", description: "UMRN A1234567 Jane Citizen", updatedAt: "2026-12-14" },
    ];
    const seen: string[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (/\/(approvals|agents)\b/.test(url)) return new Response("[]", { status: 200 }); // B11 approvals fetch, not counted
      seen.push(url);
      return new Response(JSON.stringify(url.includes("offset=0") ? page1 : url.includes("offset=500") ? page2 : []), { status: 200 });
    }) as typeof fetch;
    try {
      assert.equal(await refreshPaperclipIssueCacheIfDue(env, 1_000_000), "refreshed");
      assert.equal(seen.length, 3);
      assert.ok(seen[0]!.includes("limit=500&offset=0"));
      const cache = await readPaperclipIssueCache(env);
      assert.equal(cache?.count, 502);
      assert.equal(cache?.withheld, 0);
      assert.ok(!/1234567/.test(kv.store.get(PAPERCLIP_CACHE_KEY)!));
      assert.ok(kv.store.get(PAPERCLIP_CACHE_KEY)!.includes("[patient number hidden]"));
      // Fresh copy: no refetch within 10 minutes.
      assert.equal(await refreshPaperclipIssueCacheIfDue(env, 1_000_000 + 60_000), "fresh");
      assert.equal(seen.length, 3);
      // Search reads the cache (built "now" for the adapter) and never calls Paperclip.
      const fresh = JSON.parse(kv.store.get(PAPERCLIP_CACHE_KEY)!);
      fresh.built_at = Date.now();
      kv.store.set(PAPERCLIP_CACHE_KEY, JSON.stringify(fresh));
      seen.length = 0;
      const { adapters } = buildCloudSearchAdapters(env);
      const hits = await adapters.paperclip!({ query: "zzq widget", limit: 5 });
      assert.equal(seen.length, 0);
      assert.equal(hits.length, 1);
      assert.equal(hits[0]!.title, "Speed up search cache");
      assert.equal(hits[0]!.id, "JOSA-900");
      const byId = await adapters.paperclip!({ query: "JOSA-12", limit: 3 });
      assert.equal(byId[0]!.id, "JOSA-12");
    } finally {
      globalThis.fetch = orig;
    }
  });

  it("stops paging when the server ignores offset, and a stale cache falls back to live search", async () => {
    const { buildPaperclipIssueCache, PAPERCLIP_CACHE_KEY } = await import("../src/paperclipIssueCache.ts");
    const { env, kv } = createEnv();
    const page = Array.from({ length: 500 }, (_, i) => ({ id: `s${i}`, title: `Same ${i}` }));
    const orig = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (/\/(approvals|agents)\b/.test(url)) return new Response("[]", { status: 200 }); // B11 approvals fetch, not counted
      calls++;
      if (url.includes("q=")) return new Response(JSON.stringify([{ identifier: "JOSA-LIVE", title: "Live result" }]), { status: 200 });
      return new Response(JSON.stringify(page), { status: 200 });
    }) as typeof fetch;
    try {
      const cache = await buildPaperclipIssueCache(env, 0);
      assert.equal(cache.count, 500);
      assert.equal(calls, 2);
      globalThis.fetch = (async () => new Response(JSON.stringify({ unexpected: true }), { status: 200 })) as typeof fetch;
      await assert.rejects(buildPaperclipIssueCache(env, 0), /no issues/);
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        calls++;
        const url = String(input instanceof Request ? input.url : input);
        if (url.includes("q=")) return new Response(JSON.stringify([{ identifier: "JOSA-LIVE", title: "Live result" }]), { status: 200 });
        return new Response("[]", { status: 200 });
      }) as typeof fetch;
      kv.store.set(PAPERCLIP_CACHE_KEY, JSON.stringify({ ...cache, built_at: Date.now() - 2 * 60 * 60 * 1000 }));
      calls = 0;
      const { adapters } = buildCloudSearchAdapters(env);
      const out = await adapters.paperclip!({ query: "anything", limit: 5 });
      assert.equal(calls, 1);
      assert.equal(out[0]!.title, "Live result");
    } finally {
      globalThis.fetch = orig;
    }
  });
});

describe("Hub search", () => {
  it("requires owner Access, screens result data, and calls only selected PC sources", async () => {
    const { env } = createEnv();
    env.OAUTH_KV = withLibraryHides(env.OAUTH_KV);
    const request = (query: string) => new Request("https://hub.example.test/hub-api/search", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query, sources: ["mail_wa_health"] }),
    });
    assert.doesNotThrow(() => new Function(HUB_JS));
    const { generateKeyPairSync, sign } = await import("node:crypto");
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const assertion = (aud: string, email?: string) => {
      const signed = encode({ alg: "RS256", kid: "fixture" }) + "." + encode({
        aud, email, iss: "https://hub-fixture.cloudflareaccess.com", exp: Math.floor(Date.now() / 1000) + 60,
      });
      return signed + "." + sign("sha256", Buffer.from(signed), privateKey).toString("base64url");
    };
    const withJwt = (query: string, jwt?: string) => new Request("https://hub.example.test/hub-api/search", {
      method: "POST",
      headers: { "content-type": "application/json", ...(jwt ? { "cf-access-jwt-assertion": jwt } : {}) },
      body: JSON.stringify({ query }),
    });
    const hubEnv = { ...env, ACCESS_TEAM_DOMAIN: "hub-fixture.cloudflareaccess.com", HUB_ACCESS_AUD: "hub-aud", ACCESS_AUD: "dash-aud" } as Env;
    const owner = assertion("hub-aud", "owner@example.test");
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input) => {
      assert.equal(String(input), "https://hub-fixture.cloudflareaccess.com/cdn-cgi/access/certs");
      return Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "fixture", alg: "RS256" }] });
    }) as typeof fetch;
    try {
      // Service token (no email) on the hub audience, dashboard-audience token, Bearer and anonymous are all refused.
      assert.equal((await handleHubSearch(withJwt("roster", assertion("hub-aud")), hubEnv)).status, 401);
      assert.equal((await handleHubSearch(withJwt("roster", assertion("dash-aud", "owner@example.test")), hubEnv)).status, 401);
      assert.equal((await handleHubSearch(withJwt("roster"), hubEnv)).status, 401);
      // Missing HUB_ACCESS_AUD fails closed even with an otherwise valid assertion.
      assert.equal((await handleHubSearch(withJwt("roster", owner), { ...hubEnv, HUB_ACCESS_AUD: undefined } as Env)).status, 401);
      assert.equal((await handleHubSearch(withJwt("roster", owner), { ...hubEnv, HUB_ACCESS_AUD: "  " } as Env)).status, 401);
      // The edge host (service tokens accepted by dashboard auth) must not serve it; the hub host still routes the POST.
      const edgeReq = new Request("https://edge.joshsimpson.me/hub-api/search", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-access-jwt-assertion": assertion("dash-aud") },
        body: JSON.stringify({ query: "roster" }),
      });
      const edgeStatus = (await worker.fetch(edgeReq, hubEnv, {} as ExecutionContext)).status;
      assert.ok(edgeStatus === 404 || edgeStatus === 401, "edge host refused, got " + edgeStatus);
      assert.equal(hubHostRouteAllowed("POST", "/hub-api/search"), true);
      assert.equal(hubHostRouteAllowed("GET", "/hub-api/search"), false);
    } finally {
      globalThis.fetch = originalFetch;
    }

    const asked: unknown[] = [];
    const sent: string[] = [];
    globalThis.fetch = (async (input, init) => {
      if (String(input).endsWith("/cdn-cgi/access/certs")) return Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "fixture", alg: "RS256" }] });
      sent.push(String(init?.body));
      if (String(input).endsWith("/api/mail/search/hub")) {
        assert.deepEqual(Object.keys(JSON.parse(String(init?.body))).sort(), ["limit", "query"]);
        return Response.json({ workMailExcluded: true, results: [
          { subject: "Synthetic roster", date: "2026-12-19" },
          { subject: "Jane Citizen UMRN A1234567", date: "2026-12-19" },
          { subject: "Unexpected work mail", date: "2026-12-19", mailbox: "wa_health" },
          { subject: "Unexpected date", date: "other message content" },
        ] });
      }
      assert.ok(String(input).endsWith("/api/search-everywhere"));
      asked.push(JSON.parse(String(init?.body)).sources);
      return Response.json({
        sources: { drive: { status: "ok" }, notion: { status: "unavailable" } },
        results: [
          { source: "drive", title: "Synthetic roster", link: "javascript:alert(1)" },
          { source: "drive", title: "Protected roster", snippet: "Jane Citizen UMRN A1234567" },
          { source: "mail_wa_health", title: "Unexpected work mail" },
        ],
      });
    }) as typeof fetch;
    try {
      const response = await handleHubSearch(withJwt("roster", owner), hubEnv);
      assert.equal(response.headers.get("cache-control"), "no-store");
      const { sources } = await response.json() as any;
      assert.deepEqual(asked, [["drive", "notion", "zotero"]]);
      assert.deepEqual(sources.drive.items, [{ title: "Synthetic roster" }, { title: "Protected roster" }]);
      assert.deepEqual(sources.notion, { status: "error", items: [] });
      assert.deepEqual(sources.mail_personal, {
        status: "ok",
        items: [
          { subject: "Synthetic roster", date: "2026-12-19" },
          { subject: "Jane Citizen UMRN [patient number hidden]", date: "2026-12-19" },
        ],
      });
      // A patient number typed into the search is hidden before it goes anywhere, and from the reply.
      sent.length = 0;
      const typed = await handleHubSearch(withJwt("Jane Citizen UMRN A1234567", owner), hubEnv);
      assert.equal(typed.status, 200);
      assert.ok(!(await typed.text()).includes("A1234567"));
      assert.ok(sent.some((body) => body.includes("[patient number hidden]")));
      assert.ok(sent.every((body) => !body.includes("A1234567")));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
