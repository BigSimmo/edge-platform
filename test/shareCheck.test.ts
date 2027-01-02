import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { deflateRawSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { SHARE_WARNING_FOUND, SHARE_WARNING_PICTURES, SHARE_WARNING_UNREAD, documentKind, sharedDocumentWarning } from "../src/shareCheck.ts";
import { SHARE_DOCUMENT_REFUSED, ShareBlockedError, createShareLink } from "../src/shares.ts";
import worker from "../src/index.ts";
import type { Env } from "../src/types.ts";

// Made-up people only.
const PATIENT = "Patient: Jane Citizen, UMRN A1234567";
const para = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;

/** A small real zip, as Word writes it. */
function docx(parts: Record<string, string | Buffer>, method = 8, locked = false): Uint8Array {
  const files: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, xml] of Object.entries(parts)) {
    const data = method === 8 ? deflateRawSync(Buffer.from(xml)) : Buffer.from(xml);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(locked ? 1 : 0, 8);
    central.writeUInt16LE(method, 10);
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

const PDF = new TextEncoder().encode("%PDF-1.4 made up");
/** The converter's real output shape, checked against Cloudflare on 24 Dec 2026 with made-up files. */
const pdfEnv = (...pages: string[]) => ({
  AI: { toMarkdown: async () => ({ format: "markdown", data: `# document.pdf\n## Contents\n${pages.map((p, i) => `### Page ${i + 1}\n${p}\n\n`).join("")}` }) },
}) as unknown as Env;
const none = {} as Env;
const word = (parts: Record<string, string | Buffer>, method?: number) => sharedDocumentWarning(none, docx(parts, method), "a.docx", "");
const pdf = (env: Env, timeoutMs?: number) => sharedDocumentWarning(env, PDF, "a.pdf", "application/pdf", timeoutMs);

describe("shared PDF and Word files (item 35)", () => {
  it("warns about patient details anywhere in a Word file", async () => {
    const clean = para("Garden club agenda");
    assert.equal(await word({ "word/document.xml": clean }), null);
    assert.equal(await word({ "word/document.xml": para(PATIENT) }), SHARE_WARNING_FOUND);
    assert.equal(await word({ "word/document.xml": para(PATIENT) }, 0), SHARE_WARNING_FOUND, "stored without compression");
    for (const part of ["header1", "footer2", "footnotes", "footnotes2", "endnotes", "comments", "comments2", "glossary/document", "glossary/header1", "glossary/footnotes"]) {
      assert.equal(await word({ "word/document.xml": clean, [`word/${part}.xml`]: para(PATIENT) }), SHARE_WARNING_FOUND, part);
    }
    assert.equal(await word({ "word/document.xml": clean, "customXml/item1.xml": `<form><name>Patient: Jane Citizen</name><id>UMRN A1234567</id></form>` }), SHARE_WARNING_FOUND, "form data");
    assert.equal(await word({ "word/document.xml": clean, "customXml/item1.xml": "<b:Sources/>", "customXml/itemProps1.xml": "<x/>" }), null, "ordinary form data");
    // Word splits words across tags.
    assert.equal(await word({ "word/document.xml": "<w:p><w:r><w:t>Patient: Jane Cit</w:t></w:r><w:r><w:t>izen, UMRN A12</w:t></w:r><w:r><w:t>34567</w:t></w:r></w:p>" }), SHARE_WARNING_FOUND);
  });

  it("warns about patient details in a PDF, bold and table marks included", async () => {
    assert.equal(await pdf(pdfEnv("Garden club agenda")), null);
    assert.equal(await pdf(pdfEnv("Agenda", PATIENT)), SHARE_WARNING_FOUND);
    // Real converter output for a clean file saved by Word, 24 Dec 2026.
    const front = (form: boolean) => `# document.pdf\n## Metadata\n- PDFFormatVersion=1.4\n- IsLinearized=false\n- IsAcroFormPresent=${form}\n- IsXFAPresent=false\n- IsCollectionPresent=false\n- IsSignaturesPresent=false\n- Title=Garden plan\n- Author=Mary Smith\n- Producer=Microsoft Word for Microsoft 365\n- Creator=Microsoft Word\n- CreationDate=D:20261224201530+08'00'\n- ModDate=D:20261224201530+08'00'\n\n\n\n## Contents\n### Page 1\nGarden club agenda\n\n`;
    const real = (form: boolean) => ({ AI: { toMarkdown: async () => ({ format: "markdown", data: front(form) }) } }) as unknown as Env;
    assert.equal(await pdf(real(false)), null);
    assert.equal(await pdf(real(true)), SHARE_WARNING_UNREAD, "form answers aren't in the text");
    const titled = `# document.pdf\n## Metadata\n- Title=${PATIENT}\n\n## Contents\n### Page 1\nAgenda\n`;
    assert.equal(await pdf({ AI: { toMarkdown: async () => ({ format: "markdown", data: titled }) } } as unknown as Env), SHARE_WARNING_FOUND, "in the title");
    assert.equal(await pdf(pdfEnv("**Patient:** Jane Citizen | **UMRN** | A1234567")), SHARE_WARNING_FOUND);
  });

  it("knows a PDF by its content, whatever it is called", async () => {
    assert.equal(await sharedDocumentWarning(pdfEnv(PATIENT), PDF, "notes.bin", "application/octet-stream"), SHARE_WARNING_FOUND);
  });

  it("warns when any of the file can't be read", async () => {
    assert.equal(await pdf(pdfEnv("Agenda", "")), SHARE_WARNING_UNREAD, "one scanned page");
    assert.equal(await pdf(pdfEnv("")), SHARE_WARNING_UNREAD);
    assert.equal(await pdf(none), SHARE_WARNING_UNREAD, "no converter");
    assert.equal(await pdf({ AI: { toMarkdown: async () => ({ format: "error", error: "x" }) } } as unknown as Env), SHARE_WARNING_UNREAD);
    assert.equal(await pdf({ AI: { toMarkdown: () => new Promise(() => {}) } } as unknown as Env, 10), SHARE_WARNING_UNREAD, "too slow");
    assert.equal(await sharedDocumentWarning(none, new Uint8Array([1, 2, 3]), "a.docx", ""), SHARE_WARNING_UNREAD, "locked or damaged");
    assert.equal(await sharedDocumentWarning(none, new Uint8Array([1, 2, 3]), "old.doc", ""), SHARE_WARNING_UNREAD);
    assert.equal(await word({ "word/document.xml": para("bulbs ".repeat(70_000)) }), SHARE_WARNING_UNREAD, "longer than is checked");
    assert.equal(await word({ "word/document.xml": "a".repeat(5 * 1024 * 1024) }), SHARE_WARNING_UNREAD, "unpacks too large");
    assert.equal(await word({ "other.xml": "x" }), SHARE_WARNING_UNREAD);
  });

  it("says when there are pictures it can't check, unless something worse was found", async () => {
    const clean = { "word/document.xml": para("Garden club agenda") };
    for (const part of ["word/media/image1.png", "word/embeddings/sheet.xlsx", "word/diagrams/data1.xml", "word/afchunk.docx", "media/image1.png", "word/glossary/media/image1.png", "word/glossary/embeddings/a.xlsx"]) {
      assert.equal(await word({ ...clean, [part]: "x" }), SHARE_WARNING_PICTURES, part);
    }
    assert.equal(await word({ "word/document.xml": `${para("Agenda")}<w:altChunk r:id="r1"/>`, "word/htmlDoc1.html": "x" }), SHARE_WARNING_PICTURES, "an inserted document");
    assert.equal(await word({ "word/document.xml": para(PATIENT), "word/media/image1.png": "x" }), SHARE_WARNING_FOUND);
    const linkedPdf = new TextEncoder().encode("%PDF-1.4 <</Type /Filespec /EF <</F 5 0 R>>>>");
    assert.equal(await sharedDocumentWarning(pdfEnv("Agenda"), linkedPdf, "a.pdf", ""), SHARE_WARNING_PICTURES, "an attachment without its usual label");
    const picturePdf = new TextEncoder().encode("%PDF-1.4 <</Type /XObject /Subtype /Image>>");
    const attachedPdf = new TextEncoder().encode("%PDF-1.4 <</Type /EmbeddedFile>>");
    assert.equal(await sharedDocumentWarning(pdfEnv("Agenda"), attachedPdf, "a.pdf", ""), SHARE_WARNING_PICTURES);
    assert.equal(await sharedDocumentWarning(pdfEnv("Agenda"), picturePdf, "a.pdf", ""), SHARE_WARNING_PICTURES);
  });

  it("isn't fooled by unusual Word files", async () => {
    const tabbed = "<w:p><w:r><w:t>Patient: Jane Citizen</w:t><w:tab /><w:t>UMRN</w:t><w:tab /><w:t>A1234567</w:t></w:r></w:p>";
    assert.equal(await word({ "word/document.xml": tabbed }), SHARE_WARNING_FOUND);
    const aligned = `<w:p><w:r><w:t>Patient: Jane Citizen</w:t><w:ptab w:relativeTo="margin" w:alignment="right"/><w:t>MRN 1234567</w:t></w:r></w:p>`;
    assert.equal(await word({ "word/document.xml": para("Agenda"), "word/header1.xml": aligned }), SHARE_WARNING_FOUND, "a three-column header");
    assert.equal(await word({ "word/document.xml": para("Agenda"), "word/Header1.xml": para(PATIENT) }), SHARE_WARNING_FOUND, "capitals in a part's name");
    assert.equal(await word({ "word/document.xml": para("Agenda"), "docProps/core.xml": `<dc:title>Patient: Jane Citizen</dc:title><dc:subject>UMRN A1234567</dc:subject>` }), SHARE_WARNING_FOUND);
    assert.equal(await sharedDocumentWarning(none, docx({ "word/document.xml": para(PATIENT) }), "notes", "application/octet-stream"), SHARE_WARNING_FOUND);
    assert.equal(documentKind(docx({ "password/documentation.md": "x" }), "notes.zip", "application/zip"), null, "an ordinary zip with a similar name inside");
    assert.equal(documentKind(docx({ "word/document.xml": para("Agenda") }), "notes.zip", "application/zip"), "docx");
    assert.equal(await sharedDocumentWarning(none, docx({ "word/document.xml": para("Agenda") }, 0, true), "a.docx", ""), SHARE_WARNING_UNREAD, "password");
    assert.equal(await word({ "word/document.xml": Buffer.from(para(PATIENT), "utf16le") }), SHARE_WARNING_UNREAD, "other text encoding");
    for (const name of ["WordDocument", "EncryptedPackage"]) {
      const old = new Uint8Array(Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0]), Buffer.alloc(600), Buffer.from(name, "utf16le")]));
      assert.equal(await sharedDocumentWarning(none, old, "notes", ""), SHARE_WARNING_UNREAD, name);
    }
    const many = Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`word/header${i}.xml`, ""]));
    assert.equal(await word({ "word/document.xml": para("Agenda"), ...many }), SHARE_WARNING_UNREAD);
    const atEntryLimit = Object.fromEntries(Array.from({ length: 1999 }, (_, i) => [`dummy${i}.txt`, ""]));
    assert.equal(await word({ "word/document.xml": para("Agenda"), ...atEntryLimit }, 0), null, "2000 entries allowed");
    const overEntryLimit = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`dummy${i}.txt`, ""]));
    assert.equal(await word({ "word/document.xml": para("Agenda"), ...overEntryLimit }, 0), SHARE_WARNING_UNREAD, "2001 entries rejected");
  });

  it("refuses every kind it can't read, whatever the name says, and still passes ordinary text", async () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    const check = (bytes: Uint8Array, name: string, type = "") => sharedDocumentWarning(none, bytes, name, type);
    const xlsx = docx({ "[Content_Types].xml": "<Types/>", "xl/sharedStrings.xml": `<t>${PATIENT}</t>` });
    const pptx = docx({ "[Content_Types].xml": "<Types/>", "ppt/slides/slide1.xml": `<a:t>${PATIENT}</a:t>` });
    const noise = Array.from({ length: 400 }, (_, i) => (i * 73 + 41) % 256);
    const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, ...noise]);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 13, ...noise]);
    const bmp = (fill: number) => new Uint8Array([0x42, 0x4d, 0x36, 3, 0, 0, 0, 0, 0, 0, 54, 0, 0, 0, ...Array(600).fill(fill)]);
    const files: [Uint8Array, string, string][] = [
      [xlsx, "a.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"], [pptx, "a.pptx", ""],
      [jpg, "a.jpg", "image/jpeg"], [png, "a.png", "image/png"], [bmp(255), "white.bmp", "image/bmp"], [bmp(0), "black.bmp", ""],
      [docx({ "notes.txt": PATIENT }), "a.zip", "application/zip"], [new Uint8Array([1, 2, 3]), "a.zip", "application/zip"],
      [xlsx, "a.txt", "text/plain"], [jpg, "a.csv", "text/csv"], [png, "a.html", "text/html"],
      [new Uint8Array([...enc("An ordinary note.\n".repeat(200)), ...docx({ "xl/sharedStrings.xml": PATIENT })]), "note.txt", "text/plain"],
    ];
    for (const [bytes, name, type] of files) assert.equal(await check(bytes, name, type), SHARE_WARNING_UNREAD, name);

    const utf16 = new Uint8Array(Buffer.from("Meeting agenda", "utf16le"));
    const texts: [Uint8Array, string, string][] = [
      [enc("hello"), "a.txt", "text/plain"], [enc("a,b\r\n1,2\r\n"), "a.csv", ""], [enc("# Caf\u00e9 \u2014 \u4f60\u597d \ud83d\ude00"), "a.md", ""],
      [enc("<p>Agenda</p>"), "a.html", "text/html"], [enc("KEY=1"), ".env", "application/octet-stream"], [utf16, "a.txt", ""],
      [new Uint8Array([0xff, 0xfe, ...utf16]), "a.txt", ""], [new Uint8Array([0x43, 0x61, 0x66, 0xe9, 0x20, 0x93, 0x78, 0x94]), "old.txt", ""],
      [enc("\u001b[32mok\u001b[0m\n"), "run.log", ""],
    ];
    for (const [bytes, name, type] of texts) assert.equal(await check(bytes, name, type), null, name);
  });

  it("refuses a picture or document written out inside a text file, but allows small icons and fonts", async () => {
    const check = (text: string, name: string, encoding: BufferEncoding = "utf8") => sharedDocumentWarning(none, new Uint8Array(Buffer.from(text, encoding)), name, "");
    const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
    const lines = (text: string, gap = "\r\n") => text.match(/.{1,76}/g)!.join(gap);
    const sheet = b64(docx({ "xl/sharedStrings.xml": `<t>${PATIENT}</t>` }));
    const photo = (size: number) => b64(new Uint8Array(Array.from({ length: size }, (_, i) => (i * i * 31 + i * 7) % 256)));
    const refused: [string, string][] = [
      [`<a href="data:application/vnd.ms-excel;base64,${sheet}">Table</a>`, "sheet.html"],
      [`<script>const file = "${sheet}";</script>`, "script.html"],
      [`<img src="data:image/png;base64,${photo(9000)}">`, "photo.html"],
      [`<style>p{background:url(data:image/jpeg;base64,${photo(9000)})}</style>`, "style.html"],
      [`{"image": "${lines(photo(9000), "\\n")}"}`, "photo.json"],
      [`Subject: Agenda\r\nContent-Type: application/octet-stream\r\nContent-Transfer-Encoding: base64\r\n\r\n${lines(sheet)}`, "mail.eml"],
      [`![photo](data:image/png;base64,${photo(9000)})`, "photo.md"],
      [JSON.stringify({ image: photo(60_000) }).replaceAll("/", "\\/"), "php.json"],
      [JSON.stringify({ image: photo(60_000) }).replaceAll("+", "\\u002B"), "dotnet.json"],
      [`<input value="${photo(60_000).replaceAll("+", "&#x2B;").replaceAll("/", "&#47;")}">`, "aspnet.html"],
      [JSON.stringify({ data: Buffer.from(photo(60_000), "base64").toString("base64url") }), "gmail.json"],
      [`photo: |\n${" ".repeat(12)}${lines(photo(60_000), "\n" + " ".repeat(12))}`, "photo.yaml"],
      [`<image>${lines(photo(60_000), "&#13;\n")}</image>`, "java.xml"], [lines(photo(60_000), "\n> "), "quoted.md"],
      [`const photo = "${lines(photo(60_000), '" +\n    "')}";`, "photo.js"],
      [JSON.stringify({ raw: `Subject: Agenda\r\nContent-Transfer-Encoding: base64\r\n\r\n${lines(sheet)}` }), "mail.json"],
      [`<img src="data:image/png;base64,${photo(4400)}">`.repeat(10), "ten.html"],
      ["{\\rtf1\\ansi Pat\\b0 ient: Jane Citizen, UMRN A123\\b0 4567}", "note.rtf"],
    ];
    for (const [text, name] of refused) {
      assert.equal(await check(text, name), SHARE_WARNING_PICTURES, name);
      assert.equal(await check("\ufeff" + text, name, "utf16le"), SHARE_WARNING_PICTURES, name + " in UTF-16");
    }
    const allowed: [string, string][] = [
      [`<img src="data:image/png;base64,${photo(3000)}"><p>Agenda</p>`, "icon.html"],
      [`<style>@font-face{src:url(data:font/woff2;base64,${photo(40_000)})}</style><p>Agenda</p>`, "font.html"],
      [`<svg viewBox="0 0 9 9"><path d="${"M1 2L3 4".repeat(3000)}"/></svg>`, "chart.html"],
      ["1234 5678 9012 3456\n".repeat(3000), "numbers.txt"], [`${"-".repeat(80)}\nAgenda\n`.repeat(500), "rules.txt"],
      [`${"a1b2c3d4".repeat(8)}  file.txt\n`.repeat(2000), "checksums.txt"], [String.raw`const re = /^data:image\/\w+;base64,/; const pdf = "data:application/pdf;base64,";`, "plot.html"],
      ["Mail may say Content-Transfer-Encoding: base64 in a header.\nContent-Transfer-Encoding: base64\nThat is all.", "help.md"],
      [`${"a1b2c3d4".repeat(8)}\n`.repeat(2000), "hashes.txt"],
    ];
    for (const [text, name] of allowed) assert.equal(await check(text, name), null, name);
  });

  it("makes no link, and stores nothing, for a file it can't read, but still shares ordinary text", async () => {
    const db = new DatabaseSync(":memory:");
    const stmt = (sql: string, args: any[] = []) => ({
      bind: (...next: any[]) => stmt(sql, next),
      run: async () => { db.prepare(sql).run(...args); return { success: true }; },
      first: async () => db.prepare(sql).get(...args) ?? null,
      all: async () => ({ results: db.prepare(sql).all(...args) }),
    });
    const stored: string[] = [];
    const env = {
      BACKUPS_R2: { put: async (key: string) => { stored.push(key); } },
      OPS_DB: { prepare: (sql: string) => stmt(sql), batch: async (list: any[]) => Promise.all(list.map((s) => s.run())), exec: async (sql: string) => db.exec(sql) },
    } as unknown as Env;
    const xlsx = Buffer.from(docx({ "xl/sharedStrings.xml": PATIENT })).toString("base64");
    for (const filename of ["a.xlsx", "a.txt"]) {
      await assert.rejects(() => createShareLink(env, { filename, content_base64: xlsx }), (e: unknown) => e instanceof ShareBlockedError && e.message === SHARE_WARNING_UNREAD, filename);
    }
    assert.equal(stored.length, 0);
    assert.equal((await createShareLink(env, { filename: "a.txt", content: "Agenda for Monday" })).ok, true);
    await assert.rejects(() => createShareLink(env, { filename: "b.txt", content: PATIENT }), /privacy policy/);
    assert.equal(stored.length, 1);
  });

  it("fails closed with 422 before writing to R2 or D1 when patient details are found", async () => {
    const db = new DatabaseSync(":memory:");
    const stmt = (sql: string, args: any[] = []) => ({
      bind: (...next: any[]) => stmt(sql, next),
      run: async () => { db.prepare(sql).run(...args); return { success: true }; },
      first: async () => db.prepare(sql).get(...args) ?? null,
      all: async () => ({ results: db.prepare(sql).all(...args) }),
    });
    const stored: string[] = [];
    const env = {
      ...pdfEnv(PATIENT),
      EDGE_HUB_TOKEN: "fixture-share-token",
      OAUTH_KV: { get: async () => null, put: async () => {}, delete: async () => {} },
      HUB_STATE: { idFromName: () => "primary", get: () => ({ recentStop: async () => null }) },
      BACKUPS_R2: { put: async (key: string) => { stored.push(key); } },
      OPS_DB: { prepare: (sql: string) => stmt(sql), batch: async (list: any[]) => Promise.all(list.map((s) => s.run())), exec: async (sql: string) => db.exec(sql) },
    } as unknown as Env;
    await assert.rejects(
      () => createShareLink(env, { filename: "a.pdf", content_base64: Buffer.from(PDF).toString("base64"), content_type: "application/pdf" }),
      (err: unknown) => err instanceof ShareBlockedError && err.status === 422 && err.message === SHARE_DOCUMENT_REFUSED && !err.message.includes("Citizen"),
    );
    assert.equal(stored.length, 0);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM share_links").get() as { n: number }).n, 0);

    const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
    const blockedRes = await worker.fetch(
      new Request("https://edge.joshsimpson.me/api/share/create", {
        method: "POST",
        headers: { authorization: "Bearer fixture-share-token", "content-type": "application/json" },
        body: JSON.stringify({ filename: "a.pdf", content_base64: Buffer.from(PDF).toString("base64"), content_type: "application/pdf" }),
      }),
      env,
      ctx,
    );
    assert.equal(blockedRes.status, 422);
    const blockedBody = await blockedRes.json() as { error: string; detail: string };
    assert.equal(blockedBody.error, "blocked_clinical_policy");
    assert.equal(JSON.stringify(blockedBody).includes("Citizen"), false);
    assert.equal(stored.length, 0);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM share_links").get() as { n: number }).n, 0);

    for (const [text, bytes] of [["", PDF], ["Agenda", new TextEncoder().encode("%PDF-1.4 <</Subtype /Image>>")]] as const) {
      await assert.rejects(
        () => createShareLink({ ...env, ...pdfEnv(text) }, { filename: "a.pdf", content_base64: Buffer.from(bytes).toString("base64") }),
        (err: unknown) => err instanceof ShareBlockedError && err.status === 422,
      );
    }
    assert.equal(stored.length, 0);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM share_links").get() as { n: number }).n, 0);

    const clean = await createShareLink({ ...env, ...pdfEnv("Agenda") }, { filename: "a.pdf", content_base64: Buffer.from(PDF).toString("base64") });
    assert.equal(clean.ok, true);
    assert.equal("warning" in clean, false);
    assert.equal(stored.length, 1);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM share_links").get() as { n: number }).n, 1);
    await assert.rejects(() => createShareLink(env, { filename: "a.txt", content: PATIENT }), /privacy policy/);
  });

  it("fails closed on scanner exceptions, malformed inputs, and ZIP/PDF image evasions without partial writes or PHI/secret leaks", async () => {
    const clean = { "word/document.xml": para("Garden club agenda") };
    // Backslash, leading slash/backslash, repeated //, /./, and .. ZIP entries cannot bypass media or PHI checks.
    for (const mediaPath of [
      "word\\media\\image1.png",
      "./word/media/image1.png",
      "/word/media/image1.png",
      "\\word\\media\\image1.png",
      "word//media/image1.png",
      "word/./media/image1.png",
    ]) {
      assert.equal(await word({ ...clean, [mediaPath]: "x" }), SHARE_WARNING_PICTURES, mediaPath);
    }
    for (const headerPath of [
      "/word/header1.xml",
      "\\word\\header1.xml",
      "word//header1.xml",
      "word/./header1.xml",
    ]) {
      assert.equal(await word({ ...clean, [headerPath]: para(PATIENT) }), SHARE_WARNING_FOUND, headerPath);
    }
    for (const traversalPath of [
      "word/foo/../header1.xml",
      "word/foo/../media/image1.png",
      "../word/header1.xml",
    ]) {
      assert.equal(await word({ ...clean, [traversalPath]: para(PATIENT) }), SHARE_WARNING_UNREAD, traversalPath);
    }
    assert.equal(await word({ "word/document.xml": `${para("Agenda")}<x:altChunk r:id="r1"/>` }), SHARE_WARNING_PICTURES);
    // Corrupt local file header magic and truncated central-directory entry fail closed to unread.
    const corrupt = Buffer.from(docx(clean));
    corrupt.writeUInt32LE(0xdeadbeef, 0);
    assert.equal(await sharedDocumentWarning(none, new Uint8Array(corrupt), "a.docx", ""), SHARE_WARNING_UNREAD);
    const truncCd = Buffer.from(docx(clean));
    const cdOffset = truncCd.readUInt32LE(truncCd.length - 6);
    truncCd.writeUInt16LE(500, cdOffset + 28); // nameLength extends past EOCD
    assert.equal(await sharedDocumentWarning(none, new Uint8Array(truncCd), "a.docx", ""), SHARE_WARNING_UNREAD);
    // Indirect /EF object ref, /EmbeddedFiles name tree, and /ImageMask true are detected.
    for (const raw of [
      "%PDF-1.4 <</Type /Filespec /EF 12 0 R>>",
      "%PDF-1.4 <</Names <</EmbeddedFiles 10 0 R>>>>",
      "%PDF-1.4 <</Type /XObject /ImageMask true>>",
    ]) {
      assert.equal(await sharedDocumentWarning(pdfEnv("Agenda"), new TextEncoder().encode(raw), "a.pdf", ""), SHARE_WARNING_PICTURES, raw);
    }
    // Non-markdown converter response or malformed input never throws and fails closed to unread.
    assert.equal(await pdf({ AI: { toMarkdown: async () => ({ format: "unsupported", data: "### Page 1\nAgenda" }) } } as unknown as Env), SHARE_WARNING_UNREAD);
    assert.equal(await pdf({ AI: { toMarkdown: async () => null } } as unknown as Env), SHARE_WARNING_UNREAD);
    assert.equal(await sharedDocumentWarning(none, null as unknown as Uint8Array, "a.pdf", "application/pdf"), SHARE_WARNING_UNREAD);

    const db = new DatabaseSync(":memory:");
    const stmt = (sql: string, args: any[] = []) => ({
      bind: (...next: any[]) => stmt(sql, next),
      run: async () => { db.prepare(sql).run(...args); return { success: true }; },
      first: async () => db.prepare(sql).get(...args) ?? null,
      all: async () => ({ results: db.prepare(sql).all(...args) }),
    });
    const stored = new Set<string>();
    const secret = ["sk", "proj", "syntheticSecretToken1234567890"].join("-");
    const throwingEnv = {
      AI: { toMarkdown: async () => { throw new Error(`converter failed on ${PATIENT} ${secret}`); } },
      EDGE_HUB_TOKEN: "fixture-share-token",
      OAUTH_KV: { get: async () => null, put: async () => {}, delete: async () => {} },
      HUB_STATE: { idFromName: () => "primary", get: () => ({ recentStop: async () => null }) },
      BACKUPS_R2: {
        put: async (key: string) => { stored.add(key); },
        delete: async (key: string) => { stored.delete(key); },
      },
      OPS_DB: { prepare: (sql: string) => stmt(sql), batch: async (list: any[]) => Promise.all(list.map((s) => s.run())), exec: async (sql: string) => db.exec(sql) },
    } as unknown as Env;
    const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
    const errRes = await worker.fetch(
      new Request("https://edge.joshsimpson.me/api/share/create", {
        method: "POST",
        headers: { authorization: "Bearer fixture-share-token", "content-type": "application/json" },
        body: JSON.stringify({ filename: "a.pdf", content_base64: Buffer.from(PDF).toString("base64"), content_type: "application/pdf" }),
      }),
      throwingEnv,
      ctx,
    );
    assert.equal(errRes.status, 422);
    const errBody = await errRes.json() as { error: string; detail: string };
    assert.equal(errBody.error, "blocked_clinical_policy");
    assert.equal(errBody.detail, SHARE_WARNING_UNREAD);
    assert.equal(JSON.stringify(errBody).includes("Citizen"), false);
    assert.equal(JSON.stringify(errBody).includes(secret), false);
    assert.equal(stored.size, 0);

    // If D1 insert throws with PHI or a secret (including straddling the 240-char slice boundary),
    // R2 is rolled back and /api/share/create hides the full error detail.
    for (const [label, errMessage, forbidden] of [
      ["direct PHI", `D1 insert failed: ${PATIENT}`, "Citizen"],
      ["240-char straddling PHI", `${"x".repeat(218)} ${PATIENT}, DOB 14/03/1988`, "Jane"],
      ["240-char straddling secret", `${"x".repeat(226)} ${secret}`, "syntheticSecret"],
    ] as const) {
      const d1FailEnv = {
        ...throwingEnv,
        ...pdfEnv("Agenda"),
        OPS_DB: {
          prepare: (sql: string) => {
            if (sql.includes("INSERT INTO share_links")) {
              return { bind: () => ({ run: async () => { throw new Error(errMessage); } }) };
            }
            return stmt(sql);
          },
          batch: async (list: any[]) => Promise.all(list.map((s) => s.run())),
          exec: async (sql: string) => db.exec(sql),
        },
      } as unknown as Env;
      const d1FailRes = await worker.fetch(
        new Request("https://edge.joshsimpson.me/api/share/create", {
          method: "POST",
          headers: { authorization: "Bearer fixture-share-token", "content-type": "application/json" },
          body: JSON.stringify({ filename: "a.pdf", content_base64: Buffer.from(PDF).toString("base64"), content_type: "application/pdf" }),
        }),
        d1FailEnv,
        ctx,
      );
      assert.equal(d1FailRes.status, 400, label);
      const d1FailBody = await d1FailRes.json() as { error: string; detail: string };
      assert.equal(d1FailBody.detail, "Share request rejected", label);
      assert.equal(JSON.stringify(d1FailBody).includes(forbidden), false, label);
      assert.equal(stored.size, 0, label);
    }
  });
});
