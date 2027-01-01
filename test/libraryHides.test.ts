import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LIBRARY_CORRECTED_KEY, LIBRARY_HIDES_KEY, LIBRARY_READINGS_KEY, parseLibraryHides, parseLibraryReadings, readLibraryHides, searchLibrary, showLibraryChunks } from "../src/libraryHides.ts";
import { buildCloudSearchAdapters } from "../src/searchEverywhere.ts";
import type { Env } from "../src/types.ts";
import { PASSAGE_NOTICE } from "../src/withheldPassages.ts";
import { GATEWAY_PASSES, MADE_UP_LIST, MADE_UP_READINGS, MISREAD, readingsList, withLibraryHides } from "./libraryHidesFixture.ts";

const RAW = JSON.stringify(MADE_UP_LIST);
const READINGS = JSON.stringify(MADE_UP_READINGS);
const hides = { ...parseLibraryHides(RAW), readings: parseLibraryReadings(READINGS) };
const PUB = { privacy_bucket: "BUCKET_1_PUBLIC_LITERATURE_COLAB_OK", phi_flags: 0 };
const pubItem = (item: { key: string; metadata?: Record<string, unknown> }) => ({
  ...item,
  metadata: { ...PUB, ...(item.metadata ?? {}) },
});
const book = (n: number) => ({ id: `b${n}`, text: "BOOK DOSE", item: pubItem({ key: "library__0f0f0f0f0f0f__Quokka_s.md", metadata: { title: "Quokka \u2019 s" } }) });
const guide = (n: number) => ({ id: `g${n}`, text: `Guide text ${n}.`, item: pubItem({ key: `Guide_${n}.md` }) });

describe("the library's private list of wrong pages", () => {
  it("hides every table, however it was stored, and keeps ordinary text", () => {
    const item = pubItem({ key: "Kookaburra.md" });
    const text = (t: string) => showLibraryChunks(hides, [{ text: t, item }]).chunks[0].text;
    const shown = (rows: string) => `Before the table.\n\n${rows}\n\nAfter the table.`;
    for (const rows of [
      "| Level | Dose |\n|---|---|\n| 4 | 2 units |", "Level | Dose\n4 | 2 units", "<table><tr><td>4</td></tr></table>",
      "Level\n4 to 8\n2 units\n8 to 12\n4 units", "Gum leaf 5 mg 10 mg 20 mg",
    ]) assert.equal((text(shown(rows)) as string).replace(/\n+/g, "\n"), `Before the table.\n${PASSAGE_NOTICE}\nAfter the table.`, rows);
    for (const plainText of ["Give 5 mg of gum leaf at night, then review.", "Call 08 1234 5678.", "- Gum leaf 5 mg 10 mg 20 mg"]) assert.equal(text(plainText), plainText);
    const beside = "Level\n4 to 8\nDo not exceed 9\n2 units\n\nThen give a further 5 mg of gum leaf slowly through the longer of the two lines.";
    assert.equal(text(beside), `${PASSAGE_NOTICE}\n`, "a dose goes when the warning beside it is hidden");
    assert.doesNotMatch(text("# Made-up\n\nGive 5 mg at night.\n\n| Do not use | in pregnancy |\n\nCall the ward.") ?? "", /5 mg/, "a dose goes when the warning row beside it is hidden");
    const cell = text("# Made-up\n\n<table><tr><td>\none sentence here\ntwo sentence here\nthree sentence here\nfour sentence here\nfive sentence here\n</td></tr></table>\n\nAfter the table.") ?? "";
    assert.doesNotMatch(cell, /sentence here/, "text inside an open cell goes, however long");
    assert.match(cell, /After the table\./);
    const rowOnOneLine = text("| Gum leaf | Koala Co | Clear |\n|---|---|---|\n| Wattle tip | Emu Co | Cloudy |\n\nGum leaf Koala Co Clear\n\nOrdinary words.");
    assert.equal(rowOnOneLine, `${PASSAGE_NOTICE}\n\nOrdinary words.`.replace("\n\n", "\n\n\n"));
    for (const line of ["[Source: Koala | 5 mg | 10 mg]", "[Source: Koala | Zoo | p3] Gum | 5 mg bd [3]"]) assert.equal(text(line), PASSAGE_NOTICE, line);
    assert.equal(text("[Source: Koala | Zoo | 1.0 | p.3]\n\nto 20 mg twice daily\nGum | Wattle\nWords here."), `[Source: Koala | Zoo | 1.0 | p.3]\n\n${PASSAGE_NOTICE}\nWords here.`);
    const typed = showLibraryChunks(hides, [{ text: "Gum leaf then two", item: pubItem({ key: "Kookaburra.md", metadata: { chunk_type: "table_row" } }) }]);
    assert.deepEqual([typed.chunks[0].text, typed.complete], [PASSAGE_NOTICE, false]);
  });

  it("hides a listed document whole, by code or by its exact name, and nothing with a similar name", () => {
    const gone = [
      { text: "x", item: pubItem({ key: "library__0f0f0f0f0f0f__Anything.md" }) },
      { text: "x", item: pubItem({ key: "Quokkas_abad1dea.md" }) },
      { text: "x", item: pubItem({ key: "Quokkas_ABAD1DEA__c_0003" }) },
      { text: "x", id: "Quokkas_abad1dea__c_0003", item: pubItem({ key: "opaque.md" }) },
      { text: "x", item: pubItem({ key: "opaque.md", metadata: { title: "Quokka \u2019 s" } }) },
      { text: "x", item: pubItem({ key: "opaque.md", metadata: { origin: "Quokkas_abad1dea" } }) },
      { text: "x", item: pubItem({ key: "folder%2FQuokkas_abad1dea.md" }) },
    ];
    for (const chunk of gone) assert.deepEqual(showLibraryChunks(hides, [chunk]), { chunks: [], complete: false, hidden: 1 }, JSON.stringify(chunk));
    const kept = [
      { text: "See Quokkas_abad1dea.md", item: pubItem({ key: "Quokka_care.md" }) },
      { text: "x", item: pubItem({ key: "abad1deaf.md" }) },
      { text: "x", item: pubItem({ key: "opaque.md", metadata: { title: "Quokka \u2019 s neighbours" } }) },
    ];
    assert.deepEqual(showLibraryChunks(hides, kept), { chunks: kept, complete: true, hidden: 0 });
  });

  it("replaces a listed wrong line in the document it names, also when only the origin holds the code", () => {
    const text = "Before.\nGive 900 mg of eucalyptus.\nAfter.";
    const shown = showLibraryChunks(hides, [{ text, item: pubItem({ key: "Wombat_Guide.md" }) }, { text, item: pubItem({ key: "Other.md" }) }]);
    assert.deepEqual(shown.chunks.map((c) => c.text), [`Before.\n${PASSAGE_NOTICE}\nAfter.`, text]);
    assert.equal(shown.complete, false);
    for (const field of ["origin", "r2_key", "document_title", "chunk_id"]) {
      const [copy] = showLibraryChunks(hides, [{ text: "Gum leaf twice.", item: pubItem({ key: "a.md", metadata: { [field]: "Copy_c0ffee99" } }) }]).chunks;
      assert.equal(copy.text, PASSAGE_NOTICE, field);
    }
  });

  it("finds wrong wording cut in two between passages of one document, in either order", () => {
    const item = pubItem({ key: "Wombat_Guide.md" });
    const [a, b, c] = [{ text: "Give 900 mg of", item }, { text: "eucalyptus daily.", item }, { text: "Rest well.", item }];
    for (const order of [[a, b, c], [b, c, a]]) {
      const shown = showLibraryChunks(hides, order);
      assert.deepEqual(shown.chunks.filter((x) => x.text !== PASSAGE_NOTICE), [c]);
      assert.equal(shown.complete, false);
    }
    for (const [end, start] of [["Give 900 mg of euca", "lyptus daily."], ["Give 900 mg of\n", "\neucalyptus"], ["Give 900 mg of ", "**eucalyptus**"], ["Gum rest for", ">24 hours."], ["Gum rest for >", "24 hours."], ["Give 900 mg of <b", "r>eucalyptus"], [`Give 900 mg of${" ".repeat(900)}`, "eucalyptus"], ["Give 90", `0 mg of${" &nbsp;".repeat(200)}eucalyptus`],
      ["Give 900 mg of\n", "<!-- pdf_page: 4 -->\neucalyptus"]]) {
      assert.deepEqual(showLibraryChunks(hides, [{ text: end, item }, { text: start, item }]).chunks.map((x) => x.text), [PASSAGE_NOTICE, PASSAGE_NOTICE], start);
    }
    assert.equal(showLibraryChunks(hides, [a, { ...b, item: pubItem({ key: "Other.md" }) }]).complete, true);
  });

  it("treats a passage with no text as one that can't be checked", () => {
    assert.equal(showLibraryChunks(hides, [{ item: pubItem({ key: "Guide.md" }) }]).complete, false);
  });

  it("replaces an unchecked AI-read flowchart, and leaves printed text alone", () => {
    const [chart, plain] = showLibraryChunks(hides, [
      { text: "Intro.\n```mermaid\nflowchart TD\nA[Safe?] -->|Yes| B[Home]\n```\nEnd.", item: pubItem({ key: "Chart.md" }) },
      { text: "If unsure, ask. ALT > 50 needs review.", item: pubItem({ key: "Plain.md" }) },
    ]).chunks;
    assert.match(String(chart.text), /^Intro\.\n\[AI-read flowchart withheld.*\nEnd\.$/);
    assert.equal(plain.text, "If unsure, ask. ALT > 50 needs review.");
  });

  it("lets other documents take the places a hidden one filled", async () => {
    const run = async (all: unknown[], limit: number, fail = false) => {
      const asked: number[] = [];
      const chunks = await searchLibrary(hides, limit, async (places) => {
        asked.push(places);
        if (fail && asked.length > 1) throw new Error("made-up fault");
        return { chunks: all.slice(0, places) };
      }, { GATEWAY_READS: GATEWAY_PASSES } as Env);
      return { asked, ids: chunks.map((c) => c.id) };
    };
    const mixed = [book(1), guide(1), book(2), guide(2), guide(3), guide(4)];
    assert.deepEqual(await run(mixed, 3), { asked: [3, 9], ids: ["g1", "g2", "g3"] });
    assert.deepEqual(await run(mixed, 3, true), { asked: [3, 9], ids: ["g1"] });
    assert.deepEqual(await run([guide(1), guide(2), book(1)], 2), { asked: [2], ids: ["g1", "g2"] });
    assert.deepEqual(await run([book(1), book(2)], 2), { asked: [2, 6], ids: [] });
    assert.deepEqual((await run(mixed, 25)).asked, [25, 50]);
  });

  it("shows nothing from the library, and does not ask it, when the list is missing, unreadable or damaged", async () => {
    let asked = 0;
    const PUBLIC_RAG_SEARCH = { search: async () => { asked += 1; return { chunks: [guide(1)] }; } };
    const search = (OAUTH_KV: unknown) =>
      buildCloudSearchAdapters({ OAUTH_KV, GATEWAY_READS: GATEWAY_PASSES, PUBLIC_RAG_SEARCH } as unknown as Env).adapters.clinical_rag!({ query: "wombat care", limit: 5, since: null });
    const bad = (change: object) => JSON.stringify({ ...MADE_UP_LIST, ...change });
    const { count, documents: { codes, names }, passages: [rule] } = MADE_UP_LIST;
    const damaged = [
      RAW.slice(0, -20), "[]", "null", bad({ v: 2 }), bad({ count: 2 }), bad({ note: "x" }), bad({ documents: {} }),
      bad({ count: { ...count, passages: 1 } }), bad({ count: { ...count, codes: 3 } }), bad({ count: { ...count, names: 0 } }),
      bad({ passages: [], count: { ...count, passages: 0 } }),
      ...[{ codes: [], names: [] }, { codes: [], names }, { codes, names: [] }, { codes: ["abad1dea "], names }, { codes: ["ABAD1DEA"], names }, { codes, names: ["Quokkas.md"] }, { codes, names: ["books/quokkas"] }]
        .map((d) => bad({ documents: d, count: { codes: d.codes.length, names: d.names.length, passages: 2 } })),
      ...[{ wrong: ["("] }, { wrong: [""] }, { wrong: [] }, { hide: "some" }, { document: "" }, { pages: ["7"] }, { onlyWhen: "x" }, { mustBeNamed: "yes" }, { wrong: [], pages: [] }, { wrong: ["Eucalyptus"] },
        { document: "Wombat" }, { wrong: [], pages: [3] }, { document: undefined, hide: "page", pages: [3] }, { tables: ["Table_06"] }]
        .map((change) => bad({ passages: [{ ...rule, ...change }], count: { ...count, passages: 1 } })),
    ];
    for (const raw of damaged) await assert.rejects(search(withLibraryHides(undefined, raw)), /library paused: .* is damaged/, raw);
    await assert.rejects(search(withLibraryHides(undefined, null)), /is missing/);
    await assert.rejects(search(undefined), /can't be read/);
    await assert.rejects(search({ get: async () => { throw new Error("made-up fault"); } }), /can't be read/);
    assert.equal(asked, 0);
    assert.equal((await search(withLibraryHides(undefined))).length, 1);
  });

  it("uses a changed list at once, and goes back to showing nothing when the list is taken away", async () => {
    let raw: string | null = RAW;
    const env = { OAUTH_KV: withLibraryHides(undefined) } as unknown as Env;
    assert.equal((await readLibraryHides(env))?.passages.length, 2);
    const dynamicEnv = { OAUTH_KV: { get: async (key: string) => (key === LIBRARY_HIDES_KEY ? raw : key === LIBRARY_READINGS_KEY ? READINGS : null) } } as unknown as Env;
    assert.equal((await readLibraryHides(dynamicEnv))?.passages.length, 2);
    raw = JSON.stringify({ ...MADE_UP_LIST, passages: MADE_UP_LIST.passages.slice(0, 1), count: { ...MADE_UP_LIST.count, passages: 1 } });
    assert.equal((await readLibraryHides(dynamicEnv))?.passages.length, 1);
    raw = null;
    await assert.rejects(readLibraryHides(dynamicEnv), /is missing/);
  });

  const shownIn = (text: string, item: { key: string; metadata?: Record<string, unknown> }, more: object = {}) =>
    showLibraryChunks(hides, [{ text, item: pubItem(item), ...more }]);

  it("replaces wording of a wrong AI page reading in its own document only, and leaves printed text", () => {
    const text = `Wash the bandicoot gently in lukewarm water.\r\n\r\n${MISREAD}\r\nDry it well with a towel after every bath.`;
    const shown = shownIn(text, { key: "library__0123456789ab__Bandicoot.md", metadata: { origin: "Bandicoot_DECADE12" } });
    assert.equal(shown.chunks[0].text, `Wash the bandicoot gently in lukewarm water.\r\n\r\n${PASSAGE_NOTICE}\nDry it well with a towel after every bath.`);
    assert.equal(shown.complete, false);
    assert.equal(shownIn(MISREAD, { key: "library__07_Numbat_Napping_Guideline.md" }).chunks[0].text, PASSAGE_NOTICE);
    // With no file code, the title finds it, also beside the store's own random id. Another document's code rules that out.
    const id = "1234abcd-0000-4000-8000-0123456789ab";
    assert.equal(shownIn(MISREAD, { key: "opaque.md", metadata: { title: "Bandicoot bathing guide" } }, { id }).chunks[0].text, PASSAGE_NOTICE);
    for (const item of [{ key: "Other_1234abcd.md", metadata: { title: "Bandicoot bathing guide" } }, { key: "Other.md" }]) {
      assert.equal(shownIn(MISREAD, item).complete, true);
    }
    // A line of a few words is enough with the code, not with a title that other documents can share.
    assert.equal(shownIn("Wattle twice", { key: "Bandicoot_decade12.md" }).chunks[0].text, PASSAGE_NOTICE);
    assert.equal(shownIn("Wattle twice", { key: "opaque.md", metadata: { title: "Bandicoot bathing guide" } }).complete, true);
  });

  it("replaces a listed page's AI reading by its page marker, and keeps the next page and its heading", () => {
    const head = (page: number) => `## Bandicoot bathing > Visual OCR Rescue p.${page}\n\n[Source: Bandicoot bathing | Zoo | 1.0 | Visual OCR Rescue p.${page}]\n\n`;
    const out = String(shownIn(`${head(6)}Anything the AI read on page six\n\n${head(7)}Words on page seven`, { key: "Bandicoot_decade12.md" }).chunks[0].text);
    assert.ok(!out.includes("page six"));
    assert.ok(out.includes(PASSAGE_NOTICE));
    assert.ok(out.includes(`${head(7)}Words on page seven`), out);
  });

  it("looks for wrong readings after the chart rule, which needs to see a chart whole", () => {
    const chart = `\`\`\`mermaid\nflowchart TD\n${MISREAD}\nA[Safe?] -->|Yes| B[Home]\n\`\`\``;
    const { chunks: [chunk] } = shownIn(`${chart}\n${MISREAD}`, { key: "Bandicoot_decade12.md" });
    assert.match(String(chunk.text), /^\[AI-read flowchart withheld[^\n]*\n\[Withheld: [^\n]*$/);
  });

  it("shows nothing from the library when the list of wrong readings is missing, unreadable or damaged", async () => {
    let asked = 0;
    const PUBLIC_RAG_SEARCH = { search: async () => { asked += 1; return { chunks: [guide(1)] }; } };
    const search = (OAUTH_KV: unknown) =>
      buildCloudSearchAdapters({ OAUTH_KV, GATEWAY_READS: GATEWAY_PASSES, PUBLIC_RAG_SEARCH } as unknown as Env).adapters.clinical_rag!({ query: "wombat care", limit: 5, since: null });
    const bad = (change: object) => JSON.stringify({ ...MADE_UP_READINGS, ...change });
    const [first, second] = MADE_UP_READINGS.documents;
    const damaged = [
      READINGS.slice(0, -20), "[]", "null", bad({ v: 2 }), bad({ note: "x" }), bad({ count: 2 }), JSON.stringify(readingsList([])), JSON.stringify(readingsList([first, first])),
      ...[{ documents: 3 }, { pages: 2 }, { prints: 8 }, { prints: undefined }, { note: 1 }].map((change) => bad({ count: { ...MADE_UP_READINGS.count, ...change } })),
      ...[{ code: "DECADE12" }, { code: "decade1" }, { code: "decade12|" }, { code: "numbat" }, { code: undefined }, { title: "" }, { title: "Bandicoot" }, { title: "bandicoot_bathing" },
        { title: 5 }, { pages: [0] }, { pages: undefined }, { pages: ["6"] }, { pages: [1.5] }, { pages: 6 }, { prints: "" }, { prints: "AAAA" }, { prints: "AAAAAA=" }, { prints: "AA*AAA==" }, { prints: "AAA=AAA=" }, { note: "x" }]
        .map((change) => JSON.stringify(readingsList([{ ...first, ...change } as typeof first, second]))),
    ];
    for (const raw of damaged) await assert.rejects(search(withLibraryHides(undefined, RAW, raw)), /library paused: its list of wrong page readings is damaged/, raw);
    await assert.rejects(search(withLibraryHides(undefined, RAW, null)), /wrong page readings is missing/);
    const broken = { get: async (key: string) => { if (key === LIBRARY_READINGS_KEY) throw new Error("made-up fault"); return RAW; } };
    await assert.rejects(search(broken), /wrong page readings can't be read/);
    assert.equal(asked, 0);
  });

  it("accepts a document whose readings are known by their wording alone, with no pages", () => {
    const [first] = MADE_UP_READINGS.documents;
    const list = parseLibraryReadings(JSON.stringify(readingsList([{ ...first, pages: [] }])));
    const { chunks: [chunk] } = showLibraryChunks({ ...hides, readings: list }, [{ text: MISREAD, item: pubItem({ key: "Bandicoot_decade12.md" }) }]);
    assert.equal(chunk.text, PASSAGE_NOTICE);
  });

  it("parses the readings once for as long as the stored list stays the same", async () => {
    const env = { OAUTH_KV: withLibraryHides(undefined) } as unknown as Env;
    assert.equal((await readLibraryHides(env)).readings, (await readLibraryHides(env)).readings);
  });

  it("hides nothing once the library is marked as corrected for the active index version, and everything again when the marker goes, is wrong or mismatches", async () => {
    const ACTIVE = "20270101T000000Z";
    const wrong = { id: "w1", text: "Give 900 mg of eucalyptus.\n- **No**: go home", item: pubItem({ key: "Wombat_Guide.md" }) };
    const search = async (marker: string | null | Error, lists = withLibraryHides<{ get: (key: string) => Promise<unknown> }>(undefined), indexVersion: string | null = ACTIVE) => {
      const asked: number[] = [];
      const OAUTH_KV = { get: async (key: string) => {
        if (key !== LIBRARY_CORRECTED_KEY) return lists.get(key);
        if (marker instanceof Error) throw marker;
        return marker;
      } };
      const PUBLIC_RAG_SEARCH = { search: async (o: { ai_search_options: { retrieval: { max_num_results: number } } }) => {
        asked.push(o.ai_search_options.retrieval.max_num_results);
        return { chunks: [book(1), wrong] };
      } };
      const rows = await buildCloudSearchAdapters({ OAUTH_KV, GATEWAY_READS: GATEWAY_PASSES, PUBLIC_RAG_SEARCH, ...(indexVersion === null ? {} : { LIBRARY_INDEX_VERSION: indexVersion }) } as unknown as Env).adapters.clinical_rag!({ query: "wombat care", limit: 5, since: null });
      return { asked, text: rows.map((r) => r.snippet) };
    };
    const good = JSON.stringify({ covers: "none", version: ACTIVE });
    assert.deepEqual(await search(good), { asked: [5], text: ["BOOK DOSE", wrong.text] });
    // The lists are no longer needed when the marker matches the active index version.
    assert.equal((await search(good, withLibraryHides(undefined, null, null))).text.length, 2);
    // An arbitrary or mismatched version, or unset LIBRARY_INDEX_VERSION, must NEVER lift hides.
    for (const badVersion of [null, "", "20261201T000000Z"]) {
      const { text } = await search(good, undefined, badVersion);
      assert.equal(text.length, 1, String(badVersion));
      assert.doesNotMatch(text[0]!, /900 mg|go home/, String(badVersion));
    }
    for (const marker of [null, "", "{", "true", '{"covers":"none"}', '{"covers":"none","version":" "}', '{"covers":"some","version":"x"}', '{"covers":"none","version":"x","more":1}', JSON.stringify({ covers: "none", version: "arbitrary-version" }), new Error("made-up fault")]) {
      const { text } = await search(marker);
      assert.equal(text.length, 1, String(marker));
      assert.doesNotMatch(text[0]!, /900 mg|go home/, String(marker));
    }
    assert.deepEqual(showLibraryChunks(null, [book(1), wrong]), { chunks: [book(1), wrong], complete: true, hidden: 0 });
    // A written answer still needs sources that can be read and named.
    for (const unclear of [{ id: "x", item: pubItem({ key: "a.md" }) }, { text: "No name.", item: pubItem({ key: "" }) }]) assert.equal(showLibraryChunks(null, [unclear]).complete, false);
  });

  it("shows a library passage only as the gateway returns it, and nothing when the gateway can't check it", async () => {
    const asked: unknown[] = [];
    const ask = async (checkPublicPassages: unknown) => {
      const env = { OAUTH_KV: withLibraryHides(undefined), PUBLIC_RAG_SEARCH: { search: async () => ({ chunks: [guide(1), book(1), guide(2), guide(3)] }) }, GATEWAY_READS: checkPublicPassages ? { checkPublicPassages } : undefined } as unknown as Env;
      return (await buildCloudSearchAdapters(env).adapters.clinical_rag!({ query: "wombat care", limit: 5, since: null })).map((r) => r.snippet);
    };
    const reply = (passages: unknown, state = "ok") => async (sent: { passages: unknown[] }) => { asked.push(sent.passages.length); return { state, passages }; };
    // The hidden book is never sent; the second passage is hidden in part and the third is left out.
    assert.deepEqual(await ask(reply([{ at: 1, text: "[Withheld: made up]" }, { at: 0, text: "First." }])), ["First.", "[Withheld: made up]"]);
    assert.deepEqual(asked, [3]);
    for (const bad of [
      undefined, async () => null, async () => { throw new Error("down"); }, reply([], "unavailable"), reply("x"), reply([{ at: 9, text: "x" }]),
      reply([{ at: 0 }]), reply([{ at: 0, text: "a" }, { at: 0, text: "b" }]), reply([{ at: "0", text: "a" }]),
    ]) await assert.rejects(ask(bad), /couldn't be checked against their full documents/);
  });

  it("still sees wrong wording split over two passages when the gateway has already cut one of them", async () => {
    const item = pubItem({ key: "Wombat_Guide.md" });
    const pair = [{ text: "Give 900 mg of", item }, { text: "eucalyptus daily.\nThen give 40 mg of gum oil.", item }];
    const cut = { checkPublicPassages: async () => ({ state: "ok", passages: [{ at: 0, text: "Give 900 mg of" }, { at: 1, text: "[Withheld: made up]\nThen give 40 mg of gum oil." }] }) };
    const shown = await searchLibrary(hides, 5, async () => ({ chunks: pair }), { GATEWAY_READS: cut } as unknown as Env);
    assert.doesNotMatch(shown.map((c) => c.text).join("\n"), /900 mg|eucalyptus|40 mg/);
    assert.match(String(shown[1].text), /^\[Withheld: /);
  });

  it("keeps its own hide when the gateway has only shortened the hidden line", async () => {
    const item = pubItem({ key: "Wombat_Guide.md" });
    const pair = [{ text: "Intro. Give 900 mg of", item }, { text: "eucalyptus daily.\nAfter.", item }];
    const cut = { checkPublicPassages: async () => ({ state: "ok", passages: [{ at: 0, text: "Give 900 mg of" }, { at: 1, text: "[Withheld: made up]\nAfter." }] }) };
    const shown = await searchLibrary(hides, 5, async () => ({ chunks: pair }), { GATEWAY_READS: cut } as unknown as Env);
    assert.doesNotMatch(shown.map((c) => c.text).join("\n"), /900 mg|eucalyptus/);
  });
});
