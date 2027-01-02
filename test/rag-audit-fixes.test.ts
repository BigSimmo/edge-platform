// Focused regression tests for VER-CL-01..04, SYNC-DOC-08/XPAR-07, and SYNC-DOC-15.
// All fixtures and secret-looking values are synthetic and assembled at runtime.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { handleTelegramWebhook } from "../src/webhooks.ts";
import {
  isAllowedPublicRagChunk,
  LIBRARY_CORRECTED_KEY,
  LIBRARY_HIDES_KEY,
  LIBRARY_READINGS_KEY,
  libraryIsCorrected,
  parseLibraryHides,
  parseLibraryReadings,
  searchLibrary,
  showLibraryChunks,
} from "../src/libraryHides.ts";
import { buildCloudSearchAdapters, runSearchEverywhere } from "../src/searchEverywhere.ts";
import { __proximityForTests, checkCorePatientData, strictStoreSendPatientData } from "../src/security.ts";
import type { Env } from "../src/types.ts";
import { isWithheldChart } from "../src/withheldCharts.ts";
import { GATEWAY_PASSES, MADE_UP_LIST, MADE_UP_READINGS, withLibraryHides } from "./libraryHidesFixture.ts";

const join = (...parts: string[]) => parts.join("");
const noEstop = async () => false;
const PUB_META = { privacy_bucket: "BUCKET_1_PUBLIC_LITERATURE_COLAB_OK", phi_flags: 0 };
const hides = {
  ...parseLibraryHides(JSON.stringify(MADE_UP_LIST)),
  readings: parseLibraryReadings(JSON.stringify(MADE_UP_READINGS)),
};

describe("VER-CL-01: pcFirst visible() enforces private library hides on all FILE_SOURCES and fails closed", () => {
  const fileSources = ["notion", "drive", "onedrive_personal", "pc_files", "zotero"] as const;

  for (const source of fileSources) {
    it(`filters hidden books by code and exact stem on ${source}`, async () => {
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async () =>
        Response.json({
          sources: { [source]: { status: "ok" } },
          results: [
            { source, title: "Quokka \u2019 s", snippet: "BOOK DOSE" },
            { source, title: "Harmless guide", path: "library/0f0f0f0f0f0f/guide.pdf", snippet: "BOOK DOSE" },
            { source, title: "Other notes", id: "doc_abad1dea", snippet: "BOOK DOSE" },
            { source, title: "Safe reference", snippet: "Normal content" },
          ],
        })) as typeof fetch;
      try {
        const env = {
          OAUTH_KV: withLibraryHides(undefined),
          MAIL_MCP_URL: "https://pc.example.test",
          MAIL_MCP_TOKEN: "pc-test",
        } as unknown as Env;
        const out = await runSearchEverywhere(
          env,
          { query: "guide", sources: [source] },
          { client: "dot-search", audit: () => {}, isEstopOn: noEstop, ...buildCloudSearchAdapters(env) },
        );
        assert.equal(out.sources[source].status, "ok");
        assert.deepEqual(out.results.map((r) => r.title), ["Safe reference"]);
      } finally {
        globalThis.fetch = origFetch;
      }
    });
  }

  it("fails closed when OAUTH_KV throws, is missing, or lacks/corrupts hide lists", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      Response.json({
        sources: { drive: { status: "ok" } },
        results: [{ source: "drive", title: "Quokka \u2019 s", snippet: "BOOK DOSE" }],
      })) as typeof fetch;
    try {
      const badKvs: unknown[] = [
        undefined,
        { get: async () => { throw new Error("kv down"); } },
        withLibraryHides(undefined, null),
        withLibraryHides(undefined, "{"),
        withLibraryHides(undefined, JSON.stringify(MADE_UP_LIST), null),
      ];
      for (const kv of badKvs) {
        const env = {
          OAUTH_KV: kv,
          MAIL_MCP_URL: "https://pc.example.test",
          MAIL_MCP_TOKEN: "pc-test",
        } as unknown as Env;
        const out = await runSearchEverywhere(
          env,
          { query: "guide", sources: ["drive"] },
          { client: "dot-search", audit: () => {}, isEstopOn: noEstop, ...buildCloudSearchAdapters(env) },
        );
        assert.equal(out.results.length, 0);
        assert.equal(out.sources.drive.status, "error");
        assert.match(out.sources.drive.reason ?? "", /^library paused:/);
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("VER-CL-02: withheldCharts blocks 1a4acec9fc53 alongside existing depression chart IDs", () => {
  it("blocks 1a4acec9fc53, fec425ba4140, and 0e2b1bbaa72f in any identifier field", () => {
    for (const code of ["1a4acec9fc53", "fec425ba4140", "0e2b1bbaa72f"]) {
      assert.equal(isWithheldChart([`library__${code}__chart.md`]), true, code);
      assert.equal(isWithheldChart([`folder%2F${code.toUpperCase()}.pdf`]), true, code);
      assert.equal(isWithheldChart([], { doc_id: `doc_${code}` }), true, code);
    }
    assert.equal(isWithheldChart(["guides/unrelated_1a4acec9fc54.pdf"]), false);
  });
});

describe("VER-CL-03: Decision 2A strict BUCKET_1 + integer phi_flags === 0 and return_on_failure: false", () => {
  it("accepts only valid BUCKET_1 + strict integer 0 or screening === c:B1:0 with no conflicts", () => {
    const allowed: Array<Record<string, unknown>> = [
      { text: "ok", item: { key: "a.md", metadata: { privacy_bucket: "BUCKET_1_PUBLIC_LITERATURE_COLAB_OK", phi_flags: 0 } } },
      { text: "ok", item: { key: "a.md", metadata: { bucket: "B1", phi_flags: 0 } } },
      { text: "ok", item: { key: "a.md", metadata: { screening: "c:B1:0" } } },
      { text: "ok", item: { key: "a.md", metadata: { screening: "c:B1:0", privacy_bucket: "BUCKET_1_PUBLIC_LITERATURE_COLAB_OK", phi_flags: 0 } } },
      { text: "ok", item: { key: "a.md", metadata: { ...PUB_META, quarantined: false, has_phi_hits: false, phi_hits: [], cloud_eligible: true } } },
    ];
    for (const chunk of allowed) {
      assert.equal(isAllowedPublicRagChunk(chunk), true, JSON.stringify(chunk));
    }

    const denied: Array<Record<string, unknown>> = [
      { text: "no meta", item: { key: "a.md" } },
      { text: "bucket only", item: { key: "a.md", metadata: { privacy_bucket: "BUCKET_1_PUBLIC_LITERATURE_COLAB_OK" } } },
      { text: "phi only", item: { key: "a.md", metadata: { phi_flags: 0 } } },
      { text: "b2", item: { key: "a.md", metadata: { privacy_bucket: "BUCKET_2_HEALTH_SERVICE_SOP_REVIEW", phi_flags: 0 } } },
      { text: "b3", item: { key: "a.md", metadata: { privacy_bucket: "BUCKET_3_BLOCKED_OFFLINE_PHI_OR_PRIVATE", phi_flags: 0 } } },
      { text: "phi 1", item: { key: "a.md", metadata: { ...PUB_META, phi_flags: 1 } } },
      { text: "phi -1", item: { key: "a.md", metadata: { ...PUB_META, phi_flags: -1 } } },
      { text: "phi 0.5", item: { key: "a.md", metadata: { ...PUB_META, phi_flags: 0.5 } } },
      { text: "phi string 0", item: { key: "a.md", metadata: { ...PUB_META, phi_flags: "0" } } },
      { text: "phi bool false", item: { key: "a.md", metadata: { ...PUB_META, phi_flags: false } } },
      { text: "phi null", item: { key: "a.md", metadata: { ...PUB_META, phi_flags: null } } },
      { text: "screening b1:1", item: { key: "a.md", metadata: { screening: "c:B1:1" } } },
      { text: "screening b2:0", item: { key: "a.md", metadata: { screening: "c:B2:0" } } },
      { text: "screening b3:0", item: { key: "a.md", metadata: { screening: "c:B3:0" } } },
      { text: "screening owner", item: { key: "a.md", metadata: { screening: "c:B1:0:owner" } } },
      { text: "screening folder", item: { key: "a.md", metadata: { screening: "f:pf" } } },
      { text: "conflict screening+b2", item: { key: "a.md", metadata: { screening: "c:B1:0", privacy_bucket: "BUCKET_2_HEALTH_SERVICE_SOP_REVIEW" } } },
      { text: "conflict screening+phi1", item: { key: "a.md", metadata: { screening: "c:B1:0", phi_flags: 1 } } },
      { text: "conflict chunk.metadata", item: { key: "a.md", metadata: PUB_META }, metadata: { phi_flags: 2 } },
      { text: "quarantined", item: { key: "a.md", metadata: { ...PUB_META, quarantined: true } } },
      { text: "has_phi_hits", item: { key: "a.md", metadata: { ...PUB_META, has_phi_hits: true } } },
      { text: "phi_hits", item: { key: "a.md", metadata: { ...PUB_META, phi_hits: ["umrn"] } } },
      { text: "bad", item: { key: "a.md", metadata: { ...PUB_META, bad: true } } },
      { text: "cloud_eligible false", item: { key: "a.md", metadata: { ...PUB_META, cloud_eligible: false } } },
      { text: "triage quarantined", item: { key: "a.md", metadata: { ...PUB_META, triage_status: "quarantined" } } },
    ];
    for (const chunk of denied) {
      assert.equal(isAllowedPublicRagChunk(chunk), false, JSON.stringify(chunk));
      assert.equal(showLibraryChunks(hides, [chunk]).chunks.length, 0, JSON.stringify(chunk));
      assert.equal(showLibraryChunks(null, [chunk]).chunks.length, 0, `corrected: ${JSON.stringify(chunk)}`);
    }
  });

  it("sets return_on_failure: false and drops unlabelled/B2/phi>0 chunks in clinical_rag and searchLibrary", async () => {
    const seenOptions: Array<unknown> = [];
    const env = {
      OAUTH_KV: withLibraryHides(undefined),
      GATEWAY_READS: GATEWAY_PASSES,
      PUBLIC_RAG_SEARCH: {
        search: async (req: { ai_search_options?: { retrieval?: { return_on_failure?: boolean } } }) => {
          seenOptions.push(req.ai_search_options?.retrieval?.return_on_failure);
          return {
            chunks: [
              { text: "Unlabelled", item: { key: "u.md" } },
              { text: "Private B2", item: { key: "b2.md", metadata: { privacy_bucket: "BUCKET_2_HEALTH_SERVICE_SOP_REVIEW", phi_flags: 0 } } },
              { text: "Flagged B1", item: { key: "f.md", metadata: { privacy_bucket: "BUCKET_1_PUBLIC_LITERATURE_COLAB_OK", phi_flags: 1 } } },
              { text: "Safe B1", item: { key: "s.md", metadata: { title: "Safe B1", ...PUB_META } } },
            ],
          };
        },
      },
    } as unknown as Env;
    const rows = await buildCloudSearchAdapters(env).adapters.clinical_rag!({ query: "lithium", limit: 5, since: null });
    assert.deepEqual(rows.map((r) => r.title), ["Safe B1"]);
    assert.ok(seenOptions.length >= 1);
    assert.ok(seenOptions.every((v) => v === false));

    // Even when hides === null (corrected library), Decision 2A stays enforced in searchLibrary.
    const correctedChunks = await searchLibrary(null, 5, async () => ({
      chunks: [
        { text: "Unlabelled", item: { key: "u.md" } },
        { text: "Safe B1", item: { key: "s.md", metadata: PUB_META } },
      ],
    }), { GATEWAY_READS: GATEWAY_PASSES } as Env);
    assert.equal(correctedChunks.length, 1);
    assert.equal(correctedChunks[0]?.text, "Safe B1");
  });

  it("sets return_on_failure: false in Telegram /rag", async () => {
    const seen: Array<unknown> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => Response.json({ ok: true, result: { message_id: 1 } })) as typeof fetch;
    try {
      const env = {
        OAUTH_KV: withLibraryHides(undefined),
        TELEGRAM_APPROVAL_CHAT_ID: "7094862245",
        TELEGRAM_BOT_TOKEN: "tg-test",
        TELEGRAM_WEBHOOK_SECRET: "tg-wh-test",
        RAG_WRITTEN_ANSWERS: "off",
        HUB_STATE: {
          idFromName: () => "primary",
          get: () => ({ recordWebhook: async () => {}, recentStop: async () => null }),
        },
        GATEWAY_READS: GATEWAY_PASSES,
      PUBLIC_RAG_SEARCH: {
          search: async (req: { ai_search_options?: { retrieval?: { return_on_failure?: boolean } } }) => {
            seen.push(req.ai_search_options?.retrieval?.return_on_failure);
            return { chunks: [{ text: "Safe B1", item: { key: "s.md", metadata: PUB_META } }] };
          },
          chatCompletions: async () => ({ choices: [], chunks: [] }),
        },
      } as unknown as Env;
      await handleTelegramWebhook(
        new Request("https://edge.example.test/webhooks/telegram", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-telegram-bot-api-secret-token": "tg-wh-test",
          },
          body: JSON.stringify({
            message: { message_id: 1, chat: { id: 7094862245 }, from: { id: 7094862245 }, text: "/rag lithium" },
          }),
        }),
        env,
      );
      assert.deepEqual(seen, [false]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("VER-CL-04: libraryIsCorrected requires exact match against env.LIBRARY_INDEX_VERSION", () => {
  it("never lifts hides on an arbitrary or mismatched marker version", async () => {
    const kv = (raw: string) => ({
      get: async (key: string) => (key === LIBRARY_CORRECTED_KEY ? raw : key === LIBRARY_HIDES_KEY ? JSON.stringify(MADE_UP_LIST) : key === LIBRARY_READINGS_KEY ? JSON.stringify(MADE_UP_READINGS) : null),
    });
    const marker = JSON.stringify({ covers: "none", version: "20270101T000000Z" });
    assert.equal(await libraryIsCorrected({ OAUTH_KV: kv(marker) } as unknown as Env), false);
    assert.equal(await libraryIsCorrected({ OAUTH_KV: kv(marker), LIBRARY_INDEX_VERSION: "  " } as unknown as Env), false);
    assert.equal(await libraryIsCorrected({ OAUTH_KV: kv(marker), LIBRARY_INDEX_VERSION: "20261227T000000Z" } as unknown as Env), false);
    assert.equal(await libraryIsCorrected({ OAUTH_KV: kv(JSON.stringify({ covers: "none", version: " 20270101T000000Z " })), LIBRARY_INDEX_VERSION: "20270101T000000Z" } as unknown as Env), false);
    assert.equal(await libraryIsCorrected({ OAUTH_KV: kv(marker), LIBRARY_INDEX_VERSION: "20270101T000000Z" } as unknown as Env), true);
  });
});

describe("SYNC-DOC-08 / XPAR-07: canonical byte-for-byte vendored patient-filter.mjs and sensitive-patterns.json", () => {
  it("matches canonical ai-rules SHA-256 hashes exactly", () => {
    const sha256 = (rel: string) =>
      createHash("sha256").update(readFileSync(new URL(rel, import.meta.url))).digest("hex");
    assert.equal(
      sha256("../src/vendor/patient-filter.mjs"),
      "38a1daca5a7c19bc3b70aa7ae9fc6b4b7416d267ea8fb8c3ee5df9ae3b404919",
    );
    assert.equal(
      sha256("../src/vendor/sensitive-patterns.json"),
      "239560081fa3505e54b12ed05b603ee0d8e4618177e355d00f5fcd8538ecb6aa",
    );
  });

  it("blocks newly synced CORE_VENDOR_KEY_RE and CORE_KEY_HEADER_RE patterns", () => {
    const mustBlock: Array<[string, string]> = [
      ["gsk", join("gsk", "_", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8s9T0")],
      ["xai", join("xai", "-", "a1B2c3D4e5F6g7H8i9J0".repeat(3))],
      ["gocsp", join("GOCSPX", "-", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4")],
      ["cf-api-token", join("eyJhIjoi", "0123456789abcdef".repeat(4))],
      ["telegram-bot", join("123456789", ":", "AA", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7")],
      ["auth-basic", join("Authori", "zation: Ba", "sic ", "dXNlcjpwYXNzMTIzNDU2Nzg=")],
      ["cf-access-secret", join("CF-Access-Client-", "Secret: ", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7")],
    ];
    for (const [id, sample] of mustBlock) {
      const res = checkCorePatientData(sample);
      assert.equal(res.blocked, true, `${id} must be blocked`);
      assert.ok(res.reasons.includes("secret"), `${id}: expected secret reason, got [${res.reasons.join(",")}]`);
    }
  });
});

describe("SYNC-DOC-15: spaced UMRN parity in LABELLED_UMRN_MRN_SRC and WEBPAS_UMRN_SRC", () => {
  it("blocks spaced and hyphenated labelled UMRN/MRN/URN values", () => {
    const mustBlock = [
      "MRN 123 4567",
      "UMRN: A123 4567",
      "URN 12-34-567",
      "Medical record number: 1234 5678",
      "MRN A 1234567",
      "UMRN 1234 - 5678",
      "MRN\u00a0123\u00a04567",
    ];
    // Josh, 30 Dec 2026: alone, each is a notice. Beside a name, each blocks.
    for (const sample of mustBlock) {
      const res = strictStoreSendPatientData(sample);
      assert.equal(res.blocked, false, sample);
      assert.ok((res.notices ?? []).includes("labelled_umrn_mrn"), `${sample}: [${(res.notices ?? []).join(",")}]`);
      assert.equal(strictStoreSendPatientData(`Patient: Jane Citizen ${sample}`).blocked, true, `named: ${sample}`);
    }
  });

  it("matches spaced WebPAS UMRNs in proximity check without false-matching UUIDs or SIDs", () => {
    for (const id of ["A123 4567", "G12 345 67", "A 1234567", "a123-4567"]) {
      const re = new RegExp(__proximityForTests.anyUmrnRe.source, __proximityForTests.anyUmrnRe.flags);
      assert.equal(re.test(id), true, id);
      const res = strictStoreSendPatientData(`Patient: jane citizen ${id}`);
      assert.equal(res.blocked, true, id);
    }
    for (const safe of [
      "9f3e2a10-18e1-40d4-8f1f-0cc9a6d479d2",
      "S-1-5-21-3623811015-3361044348-30300820-1013",
      "MRN: see the guide",
    ]) {
      assert.equal(strictStoreSendPatientData(safe).blocked, false, safe);
    }
  });
});

describe("a name beside any single patient ID blocks; the ID alone is a notice (30 Dec 2026 review)", () => {
  it("blocks NDIS, DVA, MHA and IHI numbers next to a made-up name", () => {
    for (const [text, reason] of [
      ["Patient: Jane Citizen NDIS participant no: 123456789", "name_plus_ndis_id"],
      ["Name: Jane Citizen DVA file no: WX123456", "name_plus_dva_id"],
      ["Patient: Jane Citizen MHA order ref: MHA-2026-01", "name_plus_mha_patient_id"],
      ["Patient: Jane Citizen IHI 800360 1234 5678 90", "name_plus_ihi_number"],
    ] as const) {
      const res = strictStoreSendPatientData(text);
      assert.equal(res.blocked, true, text);
      assert.ok(res.reasons.includes(reason), `${text}: [${res.reasons.join(",")}]`);
      const alone = strictStoreSendPatientData(text.replace(/^(?:Patient|Name): Jane Citizen /, ""));
      assert.equal(alone.blocked, false, `alone: ${text}`);
    }
  });

  it("reads a service-word surname, a lower-case name and a hospital sticker as names", () => {
    for (const text of [
      "Patient: Jessica Ward NDIS participant no: 123456789",
      "CITIZEN, Jane NDIS participant no: 123456789",
      "patient: jane citizen DVA file no: WX123456",
      "QUENNETH, Zorblat IHI 800360 1234 5678 90",
      "CITIZEN, Jane Ward 5A NDIS participant no: 123456789",
      "SMITH, John Mental Health Unit NDIS participant no: 123456789",
      "WARD, Jessica NDIS participant no: 123456789",
    ]) {
      assert.equal(strictStoreSendPatientData(text).blocked, true, text);
    }
  });

  it("does not read a heading or a service contact as a name beside such a number", () => {
    for (const text of [
      "Re: Mental Health Act. Form 1A needs the person's details. MHA order ref: MHA-2026-01",
      "Contact Name: Office Chief Psychiatrist. NDIS participant no: 123456789",
      "Re: Service Agreement Template NDIS participant no: 123456789",
      "WARNING, Do not share NDIS participant no: 123456789",
      "WACHS, Mental Health NDIS participant no: 123456789",
      "Contact name: office chief psychiatrist NDIS participant no: 123456789",
      "file name: discharge template NDIS participant no: 123456789",
      "Patient: Example Person NDIS participant no: 123456789",
      "NDIS, Medicare and DVA numbers: NDIS participant no: 123456789",
      "RPH, Mental Health Unit NDIS participant no: 123456789",
    ]) {
      const res = strictStoreSendPatientData(text);
      assert.equal(res.blocked, false, `${text}: [${res.reasons.join(",")}]`);
    }
  });
});
