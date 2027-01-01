import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deflateRawSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { HIDDEN_BOOK_ORIGINS, isWithheldChart, isWithheldChunk, namesAFile, stemOf } from "../src/withheldCharts.ts";
import { cleanChunks, isWithheldRow, PASSAGE_NOTICE, plain, type PassageRule } from "../src/withheldPassages.ts";
import { parseLibraryHides, parseLibraryReadings, showLibraryChunks, type LibraryHides } from "../src/libraryHides.ts";
import { wrongReadings, wrongReadingsIn } from "../src/withheldReadings.ts";
import { buildCloudSearchAdapters } from "../src/searchEverywhere.ts";
import { SHARE_WARNING_FOUND, SHARE_WARNING_PICTURES, SHARE_WARNING_SECRET, sharedDocumentWarning } from "../src/shareCheck.ts";
import { createShareLink, ShareBlockedError } from "../src/shares.ts";
import { handleTelegramWebhook } from "../src/webhooks.ts";
import { GATEWAY_PASSES, MADE_UP_LIST, MADE_UP_READINGS, withLibraryHides } from "./libraryHidesFixture.ts";
import type { Env } from "../src/types.ts";

function makeMemoryD1(): D1Database {
  const db = new DatabaseSync(":memory:");
  const stmt = (sql: string, args: unknown[] = []) => ({
    bind: (...next: unknown[]) => stmt(sql, next),
    run: async () => {
      db.prepare(sql).run(...(args as []));
      return { success: true };
    },
    first: async () => db.prepare(sql).get(...(args as [])) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...(args as [])) }),
  });
  return {
    prepare: (sql: string) => stmt(sql),
    batch: async (list: Array<{ run(): Promise<unknown> }>) => Promise.all(list.map((s) => s.run())),
    exec: async (sql: string) => db.exec(sql),
  } as unknown as D1Database;
}

function makeZip(parts: Record<string, string>): Uint8Array {
  const files: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, xml] of Object.entries(parts)) {
    const data = deflateRawSync(Buffer.from(xml));
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(Buffer.byteLength(xml), 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    files.push(local, Buffer.from(name), data);
    directory.push(central, Buffer.from(name));
    offset += 30 + name.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(parts).length, 10);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...files, ...directory, end]));
}

describe("PR2 clinical safety hides, passages, readings, and RAG fail-closed", () => {
  it("withholds all MIXED_BOOKS, Stahl's Prescriber's Guide, and Cambridge prescribing book", () => {
    for (const id of [
      "393cd7bd3ef6", "3825450d", "maudsley.pdf",
      "0a221e121473", "e8d5a816", "medication fact book",
      "606b07a89bf3", "8408913d", "dsm-5.pdf",
      "dd07c8e3a1bb", "a7285955", "uworld handbook",
      "a5d290e3cadc", "814ebb0e", "medicine",
      "1fe5a6b30b9e", "837db8be", "objectives by subject",
      "32c8414c65e2", "8dba4e55", "bo . ards & bex2nq ~",
      "55fcaa4ddc94", "3ba09b9c", "objectives by system",
      "e8ecb04429d0", "ae7d4c81", "over 250 , 000 in print",
      "4edda54ee5b8", "2b95ce70", "psychiatry",
      "9000ff6555f3", "f43f2b67", "psychiatry handbook",
      "35baea72fded", "b21a8b10", "dsm-5 guidebook from epub 91fffc7e",
      "3459672f92d7", "8220b5cc", "dsm-5 differentials",
      "6a1223b7a79d", "37509fb4", "medical approaches",
      "1a4acec9fc53", "f87d72d7201e", "59573548", "4169cf3fa2e1", "82e689bf",
      "Stahls_Prescribers.md", "Prescriber ’ s.md", "Cambridge.md",
    ]) {
      assert.equal(isWithheldChart([id]), true, `Expected withheld: ${id}`);
    }
    // Unrelated doc with its own file code is not falsely blocked by a plain title like "Psychiatry".
    assert.equal(isWithheldChart(["Psychiatry", "notes_abcdef12.md"]), false);
    assert.equal(isWithheldChart(["Ordinary_Guideline_abcdef12.md"]), false);
  });

  it("ignores chunk UUIDs and opaque chunk ids when clearing plain book titles (Codex P1 #5066277527)", () => {
    const hides: LibraryHides = {
      ...parseLibraryHides(JSON.stringify(MADE_UP_LIST)),
      readings: parseLibraryReadings(JSON.stringify(MADE_UP_READINGS)),
    };
    const uuidChunk = {
      id: "1234abcd-0000-4000-8000-0123456789ab",
      text: "Synthetic withheld dose text",
      item: { key: "opaque.md", metadata: { title: "Medicine" } },
    };
    assert.equal(isWithheldChunk(uuidChunk, hides.documents), true);
    const shownUuid = showLibraryChunks(hides, [uuidChunk]);
    assert.equal(shownUuid.chunks.length, 0);
    assert.equal(shownUuid.hidden, 1);
    assert.equal(shownUuid.complete, false);

    // Non-UUID opaque chunk/passage IDs must also never clear a plain book title.
    assert.equal(
      isWithheldChunk({
        id: "abcd1234",
        text: "Synthetic withheld dose text",
        item: { key: "opaque.md", id: "ef567890", metadata: { title: "Medicine", chunk_id: "cafe1234", passage_id: "beef5678" } },
      }, hides.documents),
      true,
    );

    // Leading 8-hex prefix or bare hex never clears a plain book title; only a real filename/storage-path code clears it.
    assert.equal(namesAFile("abcd1234_other_book.md"), false);
    assert.equal(namesAFile("deadbeef_maudsley.md"), false);
    assert.equal(namesAFile("0123456789ab__c_0001"), false);
    assert.equal(namesAFile("doc_91fffc7e.md"), false);
    assert.equal(namesAFile("doc_deadbeef1234abcd-0000-4000-8000-0123456789ab.md"), false);
    assert.equal(namesAFile("deadbeef"), false);
    assert.equal(isWithheldChart(["deadbeef_maudsley.md"], { title: "Maudsley" }), true);
    assert.equal(isWithheldChart(["abcd1234_other_book.md"], { title: "Medicine" }), true);
    assert.equal(isWithheldChart(["0123456789ab__c_0001"], { title: "Maudsley" }), true);

    // Canonical full titles and smart apostrophes stay withheld.
    for (const fullTitle of [
      "Stahl\u2019s Essential Psychopharmacology Prescriber\u2019s Guide",
      "Stahl\u2018s Prescriber\u2019s Guide.pdf",
      "Prescriber\u2019s Guide",
      "The Maudsley Prescribing Guidelines in Psychiatry",
      "Maudsley Prescribing Guidelines in Psychiatry.md",
      "Maudsley Prescribing Guidelines",
    ]) {
      assert.equal(isWithheldChart(["doc.md"], { title: fullTitle }), true, `Expected withheld title: ${fullTitle}`);
    }
    assert.equal(isWithheldChart(["a1b2c3d4-e5f6-7890-abcd-ef1234567890"], { title: "Prescriber\u2019s Guide" }), true);

    // HIDDEN_BOOK_ORIGINS carries the 9 named origins plus all 14 MIXED_BOOKS upload/file code pairs.
    assert.equal(HIDDEN_BOOK_ORIGINS.length, 9 + 28);
    assert.ok(HIDDEN_BOOK_ORIGINS.includes("Depression_Algorithms_d2dfc4b3"));
    assert.ok(HIDDEN_BOOK_ORIGINS.includes("Stahls_59573548"));
    assert.ok(HIDDEN_BOOK_ORIGINS.includes("393cd7bd3ef6"));
    assert.ok(HIDDEN_BOOK_ORIGINS.includes("37509fb4"));

    // A different stored file with a real non-UUID code in its canonical key still clears.
    assert.equal(namesAFile("clinical_library__0123456789ab__Psychiatry.md"), true);
    assert.equal(namesAFile("folder%2Fnotes_abcdef12.md"), true);
    assert.equal(namesAFile("Psychiatry_UWorld_Systems_cb6fdaa4"), true);
    const otherBookChunk = {
      id: "1234abcd-0000-4000-8000-0123456789ab",
      text: "Synthetic unrelated text",
      item: { key: "other_book_abcd1234.md", metadata: { title: "Medicine", privacy_bucket: "BUCKET_1_PUBLIC_LITERATURE_COLAB_OK", phi_flags: 0 } },
    };
    assert.equal(isWithheldChunk(otherBookChunk, hides.documents), false);
    const shownOther = showLibraryChunks(hides, [otherBookChunk]);
    assert.equal(shownOther.chunks.length, 1);
    assert.equal(shownOther.hidden, 0);
    assert.equal(shownOther.complete, true);
  });

  it("blocks encoded, path-prefixed, accented, and edition-suffixed book titles and tightens NAMES_A_FILE (M1c)", () => {
    // Percent-encoded and path-prefixed withheld book keys/titles.
    for (const key of [
      "Stahl%E2%80%99s%20Prescriber%E2%80%99s%20Guide.pdf",
      "maudsley%20prescribing%20guidelines.pdf",
      "the%20maudsley%20prescribing%20guidelines%20in%20psychiatry.pdf",
      "library/Stahl's Prescriber's Guide.pdf",
      "ok\\../Maudsley.pdf",
      "maudsley%255F3825450d.md",
      "depression%255Falgorithms.md",
      "dir%252Fdepression_algorithm.md",
      "100%%20depression%5Falgorithms.md",
      "100%%2Fdepression%5Falgorithm.md",
      "depression%5Falgorithm%20100%.md",
      "100%%20maudsley%5F3825450d.md",
      "%FF%2Fmaudsley.pdf",
      "%FF%20maudsley_3825450d.md",
      "Stahl\u02bcs Prescriber\u02bcs Guide.pdf",
      "the maudsley pre\u0301scribing guidelines.pdf",
      "Maudsley Prescribing Guidelines (14th ed)",
      "Stahl's Essential Psychopharmacology Prescriber's Guide, 7th Edition.pdf",
      "Maudsley Prescribing Guidelines.",
      "maudsley.pdf.md",
      "maudsley .pdf",
    ]) {
      assert.equal(isWithheldChunk({ item: { key } }), true, `Expected withheld chunk key: ${key}`);
    }
    assert.equal(isWithheldChart(["medication%20fact%20book.pdf"]), true);
    assert.equal(isWithheldChart(["dir/maudsley.pdf"]), true);
    assert.equal(isWithheldChart(["dir/medication fact book.pdf"]), true);
    assert.equal(isWithheldChart(["Psychiatry/Psychiatry.pdf"]), true);
    assert.equal(isWithheldChart(["Psychiatry/maudsley.pdf"]), true);
    // Parent topic folders like "Psychiatry" or "Medicine" must not hide unrelated documents stored inside them.
    for (const allowedPath of [
      "Psychiatry/ordinary_guideline.pdf",
      "library/Psychiatry/depression_primary_care_guide.md",
      "Medicine/asthma_protocol.md",
      "Medicine\\Subfolder\\hypertension_guideline.pdf",
      "Psychiatry%2Fordinary_guideline.pdf",
    ]) {
      assert.equal(isWithheldChart([allowedPath]), false, `Expected allowed path under topic folder: ${allowedPath}`);
      assert.equal(
        isWithheldChunk({ item: { key: allowedPath, metadata: { title: "Ordinary Guideline" } } }),
        false,
        `Expected allowed chunk under topic folder: ${allowedPath}`,
      );
    }
    // Exact hidden document codes still withhold regardless of path segment.
    for (const codedPath of [
      "Psychiatry/4edda54ee5b8/excerpt.md",
      "Psychiatry/guide_2b95ce70.pdf",
      "Medicine/a5d290e3cadc/section.md",
      "Medicine/chunk_814ebb0e.md",
    ]) {
      assert.equal(isWithheldChart([codedPath]), true, `Expected withheld hidden-code path: ${codedPath}`);
      assert.equal(isWithheldChunk({ item: { key: codedPath } }), true, `Expected withheld hidden-code chunk: ${codedPath}`);
    }
    // Keep stem.startsWith anchored so unrelated docs mentioning a withheld chart are not falsely hidden.
    assert.equal(isWithheldChunk({ item: { key: "audit_of_depression_algorithm.md" } }), false);
    // Malformed percent bytes must not throw or falsely match.
    assert.equal(isWithheldChunk({ item: { key: "safe_doc_%25FF_abcd1234.md" } }), false);

    // NAMES_A_FILE rejects plausible YYYYMMDD date suffixes, trailing whitespace/newlines, and extra extensions.
    for (const nonCode of [
      "maudsley_20250101.pdf",
      "psychiatry_20250101.pdf",
      "maudsley_20250101__c_0001",
      "other_book_abcd1234.md ",
      "other_book_abcd1234.md\n",
      "other_book_abcd1234.md%20",
      "other_book_abcd1234.md%0A",
      "other_book_abcd1234.pdf.bak",
    ]) {
      assert.equal(namesAFile(nonCode), false, `Expected namesAFile false: ${JSON.stringify(nonCode)}`);
    }
    assert.equal(isWithheldChunk({ item: { key: "ok/maudsley_20250101.pdf", metadata: { title: "Maudsley" } } }), true);
    assert.equal(isWithheldChunk({ item: { key: "psychiatry_20250101.pdf", metadata: { title: "Psychiatry" } } }), true);
    assert.equal(isWithheldChunk({ item: { key: "other_book_abcd1234.md ", metadata: { title: "Maudsley" } } }), true);
    assert.equal(namesAFile("0123456789ab__c_12abc"), true);
    assert.equal(namesAFile("other_book_20251301.md"), true);
    assert.equal(namesAFile("other_book_20250101_abcd1234.md"), true);
  });

  it("strips book suffixes and stem extensions linearly with trailing mismatch sentinels (M1d)", () => {
    for (const key of [
      "Maudsley Prescribing Guidelines (14th ed)",
      "Maudsley Prescribing Guidelines (14th ed.)",
      "Maudsley Prescribing Guidelines ( 14th ed. )",
      "Maudsley Prescribing Guidelines, 14th ed. .md",
      "Stahl's Essential Psychopharmacology Prescriber's Guide, 7th Edition.pdf",
      "Maudsley Prescribing Guidelines, 14th ed., 15th ed.",
      "Maudsley Prescribing Guidelines (14th ed) (15th ed)",
      "Maudsley Prescribing Guidelines.",
      "maudsley .pdf",
      "maudsley\t.pdf",
      "maudsley.pdf\r\n",
      "maudsley\u00a0.pdf",
      "maudsley .md .pdf",
      "maudsley (14th ed) .pdf",
    ]) {
      assert.equal(isWithheldChunk({ item: { key } }), true, `Expected withheld chunk key: ${JSON.stringify(key)}`);
      assert.equal(isWithheldChart([key]), true, `Expected withheld chart key: ${JSON.stringify(key)}`);
    }

    for (const key of [
      "Maudsley Prescribing Guidelines (14th ed) draft",
      "maudsley .md (14th ed)",
      "Maudsley Prescribing Guidelines.pdf (14th ed)",
      "maudsley (14th ed). (15th ed)",
      "maudsley.pdf..md",
      "maudsley.pdf. .md",
    ]) {
      assert.equal(isWithheldChunk({ item: { key } }), false, `Expected unchanged non-match: ${JSON.stringify(key)}`);
    }

    assert.equal(stemOf("m.pdf.md"), "m");
    assert.equal(stemOf("m.jpeg.png"), "m");
    assert.equal(stemOf("m.html.docx.txt"), "m");
    assert.equal(stemOf("m.pdf .md"), "m.pdf_");

    // Warm up JIT before checking trailing mismatch sentinel timings.
    isWithheldChunk({ item: { key: "maudsley .md (14th ed)!" } });
    isWithheldChunk({ item: { key: "maudsley" + ". ".repeat(1_000) + "!" } });
    stemOf("m.pdf!");
    for (const [label, key, expected, maxMs] of [
      ["dots_spaces_80k_fail", "maudsley" + ". ".repeat(40_000) + "!", false, 50],
      ["ext_spaces_80k_fail", "maudsley" + " .md".repeat(20_000) + "!", false, 50],
      ["dots_spaces_160k_fail", "maudsley" + ". ".repeat(80_000) + "!", false, 250],
      ["dots_160k_fail", "maudsley" + ".".repeat(160_000) + "!", false, 250],
      ["spaces_160k_fail", "maudsley" + " ".repeat(160_000) + "!", false, 250],
      ["ext_spaces_160k_fail", "maudsley" + " .md".repeat(40_000) + "!", false, 250],
      ["ext_dots_160k_fail", "maudsley" + ".pdf".repeat(40_000) + "!", false, 250],
      ["ed_repeat_160k_fail", "maudsley " + "(14th ed)".repeat(17_777) + "!", false, 250],
      ["ed_comma_160k_fail", "maudsley " + ", 14th ed.".repeat(16_000) + "!", false, 250],
      ["stem_ext_160k_fail", "m" + ".pdf".repeat(40_000) + "!", false, 250],
      ["ext_bak_80k", "maudsley" + ".pdf".repeat(20_000) + ".bak", false, 50],
      ["ed_draft_80k", "Maudsley Prescribing Guidelines" + " (14th ed)".repeat(8_000) + " draft", false, 50],
      ["open_parens_80k_ed", "maudsley" + "(".repeat(80_000) + "14th ed)", false, 50],
      ["spaces_80k_md", "maudsley" + " ".repeat(80_000) + ".md", true, 50],
    ] as const) {
      const t0 = performance.now();
      const got = isWithheldChunk({ item: { key } });
      const elapsedMs = performance.now() - t0;
      assert.equal(got, expected, `${label} unexpected verdict`);
      assert.ok(elapsedMs < maxMs, `${label} took ${elapsedMs.toFixed(2)} ms (expected < ${maxMs} ms)`);
    }
    const tStem = performance.now();
    const stemOut = stemOf("m" + ".pdf".repeat(40_000) + "!");
    const stemMs = performance.now() - tStem;
    assert.equal(stemOut, "m" + ".pdf".repeat(40_000) + "!");
    assert.ok(stemMs < 50, `stemOf_direct_160k_fail took ${stemMs.toFixed(2)} ms (expected < 50 ms)`);
  });

  it("matches numeric page ranges via safe-integer intervals without looping and fails closed on malformed bounds (Codex P2 #5066277530)", () => {
    const rule: PassageRule = {
      about: "synthetic range test",
      document: /range doc/,
      wrong: [],
      pages: [12],
      hide: "page",
    };
    const deepRule: PassageRule = {
      about: "synthetic wide range test",
      document: /range doc/,
      wrong: [],
      pages: [250],
      hide: "page",
    };
    assert.equal(isWithheldRow({ page_numbers: "11-13" }, "range_doc", [rule]), true);
    assert.equal(isWithheldRow({ page_numbers: "11\u201313" }, "range_doc", [rule]), true);
    assert.equal(isWithheldRow({ page_numbers: [11, 12] }, "range_doc", [rule]), true);
    assert.equal(isWithheldRow({ page: 12 }, "range_doc", [rule]), true);
    assert.equal(isWithheldRow({ page_numbers: "1-5" }, "range_doc", [rule]), false);
    assert.equal(isWithheldRow({ page_numbers: "[]" }, "range_doc", [rule]), false);
    // Wide intervals match interior withheld pages directly without enumeration.
    assert.equal(isWithheldRow({ page_numbers: "1-500" }, "range_doc", [rule]), true);
    assert.equal(isWithheldRow({ page_numbers: "1-500" }, "range_doc", [deepRule]), true);
    assert.equal(isWithheldRow({ page_numbers: "12-500" }, "range_doc", [rule]), true);

    // Unsafe integers and malformed/reversed bounds fail closed immediately (< 5 ms).
    const t0 = performance.now();
    const unsafe = isWithheldRow({ page_numbers: "9007199254740992-9007199254740992" }, "range_doc", [rule]);
    const elapsedMs = performance.now() - t0;
    assert.equal(unsafe, true);
    assert.ok(elapsedMs < 5, `unsafe page range took ${elapsedMs.toFixed(2)} ms (expected < 5 ms)`);
    assert.equal(isWithheldRow({ page_numbers: "13-11" }, "range_doc", [rule]), true);
    assert.equal(isWithheldRow({ page_numbers: "0-5" }, "range_doc", [rule]), true);
    assert.equal(isWithheldRow({ page_numbers: "1.5" }, "range_doc", [rule]), true);
    assert.equal(isWithheldRow({ page_numbers: "unknown" }, "range_doc", [rule]), true);
    assert.equal(isWithheldRow({ page_numbers: "1-2-3" }, "range_doc", [rule]), true);
  });

  it("preserves non-HTML inequalities like <y and x> while still stripping real HTML tags", () => {
    assert.match(plain("check <y and x> values"), /<y and x>/);
    assert.equal(plain("risk <p and age >65"), "risk <p and age >65");
    assert.equal(plain("dose <a and b> mg"), "dose <a and b> mg");
    assert.equal(plain("score <b and c> ok"), "score <b and c> ok");
    assert.match(plain("age <i and j>"), /<i and j/);
    assert.doesNotMatch(plain("check <span class=\"a\">word</span>"), /<span/);
    assert.doesNotMatch(plain("check <b>word</b>"), /<b>/);
    assert.match(plain("check <b>word</b>"), /word/);
    assert.equal(plain("check <a href=\"https://example.test\">link</a>"), "check link ");
    assert.equal(plain("check <p class=\"x\">para</p>"), "check para ");
    assert.equal(plain("check <i>ital</i>"), "check ital ");
    assert.equal(plain("check <br/>break"), "check break");
    assert.equal(plain("check <br />break"), "check break");
    assert.equal(plain("check <p hidden>hidden</p>"), "check hidden ");
    assert.equal(plain("check <a download>file</a>"), "check file ");
    assert.equal(plain("check <b />bold"), "check bold");
    assert.equal(plain("check </p >end"), "check end");
    assert.equal(plain("check <b >bold</b>"), "check bold ");
    assert.equal(plain("check <p\t>para</p>"), "check para ");
    assert.equal(plain("check <i  >ital</i>"), "check ital ");
    assert.equal(plain("check <a\n>link</a>"), "check link ");
    assert.equal(plain("check <b \n/>bold"), "check bold");
    assert.equal(plain("check <p < q> ok"), "check <p < q> ok");
    const tagRule: PassageRule = {
      about: "synthetic whitespace tag test",
      document: /handbook/,
      wrong: [/alpha beta gamma/],
      hide: "line",
    };
    const cleanedTag = cleanChunks(
      [{ id: "tag-1", filename: "handbook_alpha.md", text: "alpha <b >beta</b> gamma" }],
      [tagRule],
    );
    assert.equal(cleanedTag.changed, true);
    assert.equal(cleanedTag.chunks[0].text.includes("beta"), false);
  });

  it("handles branch-3 attribute tags in linear time and strips data-*/popover/tabindex single-letter tags (M1c)", () => {
    assert.equal(plain("alpha <b data-x>beta</b> gamma"), "alpha beta gamma");
    assert.equal(plain("alpha <b popover>beta</b> gamma"), "alpha beta gamma");
    assert.equal(plain("alpha <b tabindex>beta</b> gamma"), "alpha beta gamma");
    assert.equal(plain("alpha <b hidden popover>beta</b> gamma"), "alpha beta gamma");
    assert.equal(plain("check <p hidden and q > 5"), "check <p hidden and q > 5");
    assert.equal(plain("check <p data and q > 5"), "check <p data and q > 5");
    assert.equal(plain('check <b a="x=y">ok</b>'), "check ok ");
    assert.equal(plain("check <b id=1>ok</b>"), "check ok ");
    assert.equal(plain("check <b =1>ok</b>"), "check ok ");
    assert.equal(plain('check <B CLASS="x" />ok'), "check ok");
    assert.equal(plain("check <a   />ok"), "check ok");

    // Warm up JIT, then verify hostile inputs stay strictly fast (< 100 ms each).
    plain("<p  a=b");
    for (const [label, input] of [
      ["spaces_50k", "<p" + " ".repeat(50_000)],
      ["eq_no_close_50k", "<p a=" + " ".repeat(50_000)],
      ["a_eq_repeat_30k", "<p " + "a=".repeat(15_000)],
      ["many_spaces_eq_50k", "<p" + " ".repeat(25_000) + "a=" + " ".repeat(25_000)],
    ] as const) {
      const t0 = performance.now();
      plain(input);
      const elapsedMs = performance.now() - t0;
      assert.ok(elapsedMs < 100, `${label} took ${elapsedMs.toFixed(2)} ms (expected < 100 ms)`);
    }
  });

  it("matches uppercase file codes in wrongReadingsIn", () => {
    const list = wrongReadings([
      {
        code: "deadbeef",
        title: "synthetic guide",
        pages: [1],
        prints: Buffer.from(new Uint32Array([12345]).buffer).toString("base64"),
      },
    ]);
    assert.equal(wrongReadingsIn("other.md", "See DEADBEEF for table", list).length, 1);
    assert.equal(wrongReadingsIn("other.md", "See 00000000 for table", list).length, 0);
  });

  it("runs splitWording across 50 chunks quickly (< 250 ms) with exact split detection", () => {
    const rule: PassageRule = {
      about: "synthetic split rule",
      document: /handbook/,
      wrong: [/give 900 mg of eucalyptus/],
      hide: "line",
    };
    const safeChunks = Array.from({ length: 50 }, (_, i) => ({
      id: `c-${i}`,
      filename: "handbook_alpha.md",
      text: `Section ${i}: Safe clinical reference paragraph number ${i} discussing routine monitoring intervals and follow-up documentation.`,
    }));
    cleanChunks(safeChunks, [rule]); // warm up JIT
    const t0 = performance.now();
    const res = cleanChunks(safeChunks, [rule]);
    const elapsedMs = performance.now() - t0;
    assert.equal(res.changed, false);
    assert.ok(elapsedMs < 250, `50-chunk splitWording took ${elapsedMs.toFixed(2)} ms (expected < 250 ms)`);

    const split = cleanChunks(
      [
        { id: "s1", filename: "handbook_alpha.md", text: "Always give 900 mg of" },
        { id: "s2", filename: "handbook_alpha.md", text: "eucalyptus daily." },
        { id: "s3", filename: "handbook_alpha.md", text: "Routine safe guidance." },
      ],
      [rule],
    );
    assert.equal(split.changed, true);
    assert.equal(split.chunks[0].text, PASSAGE_NOTICE);
    assert.equal(split.chunks[1].text, PASSAGE_NOTICE);
    assert.equal(split.chunks[2].text, "Routine safe guidance.");
  });

  it("applies library hides and fail-closed readLibraryHides on FILE_SOURCES in searchEverywhere", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      Response.json({
        sources: { drive: { status: "ok" } },
        results: [
          { source: "drive", title: "Maudsley", id: "393cd7bd3ef6" },
          { source: "drive", title: "Stahl", id: "Prescriber ’ s.md" },
          { source: "drive", title: "PrivateHidden", id: "library__0f0f0f0f0f0f__Quokka_s.md" },
          { source: "drive", title: "Clean Guide", id: "clean_guide_12345678.md" },
        ],
      })) as typeof fetch;
    try {
      const okEnv = {
        OAUTH_KV: withLibraryHides(undefined),
        MAIL_MCP_URL: "https://mail.example.test",
        MAIL_MCP_TOKEN: "tok",
      } as unknown as Env;
      const rows = await buildCloudSearchAdapters(okEnv).adapters.drive!({ query: "guide", limit: 10, since: null });
      assert.deepEqual(rows.map((r) => r.title), ["Clean Guide"]);

      const missingHidesEnv = {
        OAUTH_KV: { get: async () => null },
        MAIL_MCP_URL: "https://mail.example.test",
        MAIL_MCP_TOKEN: "tok",
      } as unknown as Env;
      await assert.rejects(
        () => buildCloudSearchAdapters(missingHidesEnv).adapters.drive!({ query: "guide", limit: 10, since: null }),
        /library paused/,
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("defaults RAG_WRITTEN_ANSWERS to passages-only (fail-closed) and skips duplicate search calls", async () => {
    let chatCalls = 0;
    let searchCalls = 0;
    const origFetch = globalThis.fetch;
    const sent: string[] = [];
    globalThis.fetch = (async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
      if (body.text) sent.push(body.text);
      return Response.json({ ok: true, result: { message_id: 1 } });
    }) as typeof fetch;
    try {
      const env = {
        TELEGRAM_WEBHOOK_SECRET: "tg-secret",
        SS_TELEGRAM_APPROVAL_BOT_TOKEN: { get: async () => "123:BOT" },
        TELEGRAM_APPROVAL_CHAT_ID: "7094862245",
        OAUTH_KV: withLibraryHides(undefined),
        HUB_STATE: { idFromName: () => "p", get: () => ({ recentStop: async () => null, recordWebhook: async () => {} }) },
        GATEWAY_READS: GATEWAY_PASSES,
        PUBLIC_RAG_SEARCH: {
          async chatCompletions() {
            chatCalls += 1;
            return { choices: [{ message: { content: "WRITTEN" } }], chunks: [] };
          },
          async search() {
            searchCalls += 1;
            return { chunks: [{ text: "Safe passage.", item: { key: "Safe.md", metadata: { privacy_bucket: "BUCKET_1_PUBLIC_LITERATURE_COLAB_OK", phi_flags: 0 } } }] };
          },
        },
      } as unknown as Env;
      await handleTelegramWebhook(
        new Request("https://edge.joshsimpson.me/webhooks/telegram", {
          method: "POST",
          headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "tg-secret" },
          body: JSON.stringify({
            message: { message_id: 1, chat: { id: 7094862245 }, from: { id: 7094862245 }, text: "/rag lithium" },
          }),
        }),
        env,
      );
      assert.equal(chatCalls, 0);
      assert.equal(searchCalls, 1);
      assert.match(sent.join("\n"), /Written answers are off/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("PR2 share scanning hardening (H1, Word parts, PDF hex names, binary spoofs)", () => {
  // A file holding a key may be refused as a secret or as possible patient details; either way it is refused.
  const refusedKey = (warning: string | null) => assert.ok(warning === SHARE_WARNING_SECRET || warning === SHARE_WARNING_FOUND, String(warning));

  it("refuses secrets in extracted PDF/DOCX text and checks extra Word parts and PDF #XX hex-escaped names", async () => {
    const fakeSecret = ["ghp", "1234567890abcdefghij123456"].join("_");
    const pdfEnv = (text: string) => ({
      AI: { toMarkdown: async () => ({ format: "markdown", data: `# document.pdf\n## Contents\n### Page 1\n${text}\n` }) },
    }) as unknown as Env;

    const secretPdf = new TextEncoder().encode("%PDF-1.4 clean");
    refusedKey(await sharedDocumentWarning(pdfEnv(`Token: ${fakeSecret}`), secretPdf, "a.pdf", "application/pdf"));

    // Hex-escaped PDF name tokens: /Subtype /I#6dage, /#45#46
    for (const raw of ["%PDF-1.4 <</Subtype /I#6dage>>", "%PDF-1.4 <</Type /Filespec /#45#46 5 0 R>>"]) {
      assert.equal(await sharedDocumentWarning(pdfEnv("Agenda"), new TextEncoder().encode(raw), "a.pdf", "application/pdf"), SHARE_WARNING_PICTURES, raw);
    }

    // Extra Word XML parts: people, commentsIds, commentsExtended, numbering
    const cleanDoc = "<w:p><w:r><w:t>Agenda</w:t></w:r></w:p>";
    const secretXml = `<w:p><w:r><w:t>${fakeSecret}</w:t></w:r></w:p>`;
    for (const part of ["word/people.xml", "word/commentsIds.xml", "word/commentsExtended.xml", "word/numbering.xml"]) {
      refusedKey(await sharedDocumentWarning({} as Env, makeZip({ "word/document.xml": cleanDoc, [part]: secretXml }), "a.docx", ""));
    }

    // XML attributes on word/people.xml and word/comments.xml (D5 residual), including entity-encoded values.
    const peopleAttrXml = '<w15:people><w15:person w15:author="Patient: Jane Citizen &#x55;MRN A1234567"/></w15:people>';
    assert.equal(
      await sharedDocumentWarning({} as Env, makeZip({ "word/document.xml": cleanDoc, "word/people.xml": peopleAttrXml }), "a.docx", ""),
      SHARE_WARNING_FOUND,
      "word/people.xml w15:author",
    );
    const commentAuthorXml = `<w:comments><w:comment w:author="Patient: Jane Citizen UMRN A1234567" w:initials="${fakeSecret}"><w:p><w:r><w:t>ok</w:t></w:r></w:p></w:comment></w:comments>`;
    assert.equal(
      await sharedDocumentWarning({} as Env, makeZip({ "word/document.xml": cleanDoc, "word/comments.xml": commentAuthorXml }), "a.docx", ""),
      SHARE_WARNING_FOUND,
      "word/comments.xml w:author",
    );
    const commentInitialsSecretXml = `<w:comments><w:comment w:author="Author" w:initials="${fakeSecret}"><w:p><w:r><w:t>ok</w:t></w:r></w:p></w:comment></w:comments>`;
    refusedKey(await sharedDocumentWarning({} as Env, makeZip({ "word/document.xml": cleanDoc, "word/comments.xml": commentInitialsSecretXml }), "a.docx", ""));
  });

  it("blocks plaintext secrets and PHI smuggled inside binary-header spoof files (e.g. PNG header .bin)", async () => {
    const stored: string[] = [];
    const env = {
      EDGE_HUB_TOKEN: "tok",
      BACKUPS_R2: { put: async (k: string) => { stored.push(k); } },
      OPS_DB: makeMemoryD1(),
    } as unknown as Env;
    const pngHeader = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const fakeSecret = ["sk", "proj", "spoofedBinarySecret1234567890"].join("-");

    const phiSpoof = Buffer.concat([Buffer.from(pngHeader), Buffer.from("Patient: Jane Citizen UMRN A1234567")]);
    await assert.rejects(
      () => createShareLink(env, { filename: "image.bin", content_base64: phiSpoof.toString("base64") }),
      (err: unknown) => err instanceof ShareBlockedError && err.status === 422,
    );

    const secretSpoof = Buffer.concat([Buffer.from(pngHeader), Buffer.from(`key=${fakeSecret}`)]);
    await assert.rejects(
      () => createShareLink(env, { filename: "image.bin", content_base64: secretSpoof.toString("base64") }),
      (err: unknown) => err instanceof ShareBlockedError && err.status === 422 && !err.message.includes(fakeSecret)
        && (err.message === SHARE_WARNING_SECRET || /may contain patient details/.test(err.message)),
    );
    assert.equal(stored.length, 0);
  });
});
