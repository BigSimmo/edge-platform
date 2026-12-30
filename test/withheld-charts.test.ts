import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isWithheldChart, isWithheldChunk, namesAFile, stemOf, type HiddenDocuments } from "../src/withheldCharts.ts";

describe("withheldCharts RFC 3629 UTF-8 decoding and linear stripCopySuffix", () => {
  const triRun = (run: string) => run.replace(/%FF/g, "__KEEP_FF__").replace(/%/g, "%2525").replace(/__KEEP_FF__/g, "%FF");

  it("decodes valid 2-, 3-, and 4-byte UTF-8 sequences inside mixed malformed %XX runs", () => {
    // 3x-encoded single run with smart apostrophe (3-byte) + ASCII + invalid %FF hits decodeValidUtf8Run on pass 3.
    assert.equal(isWithheldChart(["Prescriber%2525E2%252580%252599%252573%FF.pdf"]), true);
    assert.equal(isWithheldChunk({ item: { key: "Prescriber%2525E2%252580%252599%252573%FF.pdf" } }), true);
    assert.equal(isWithheldChart([`Prescriber${triRun("%E2%80%99%73%5F%5F%63%5F%31%FF")}.pdf`]), true);
    assert.equal(isWithheldChart(["Prescriber%E2%80%99%73%FF.pdf"]), true);

    // 3x-encoded runs where the final pass encounters invalid %FF, ASCII separators, and multi-byte UTF-8 together.
    for (const key of [
      "%FF%2FStahl%E2%80%99s%20Prescriber%E2%80%99s%20Guide.pdf",
      "%FF%25252F%2525C2%2525A0Maudsley.pdf",
      "%FF%25252F%2525E2%252580%252580Maudsley.pdf",
      "%FF%25255C%2525C2%2525A0cambridge.md",
      "%FF%25252F%2525C2%2525A0Depression_Algorithm.md",
      "%FF%25252F%2525C2%2525A0Stahl%2525E2%252580%252599s%252520Prescriber%2525E2%252580%252599s%252520Guide.pdf",
      "%E2%80%25252F%2525C2%2525A0Maudsley.pdf",
      "%FF%25252F%2525EF%2525BB%2525BFMaudsley.pdf",
      "%FF%F0%9F%98%80%2FMaudsley.pdf",
      "%25E2%2580%2599%FF%2Fmaudsley.pdf",
    ]) {
      assert.equal(isWithheldChart([key]), true, `Expected withheld chart key: ${key}`);
      assert.equal(isWithheldChunk({ item: { key } }), true, `Expected withheld chunk key: ${key}`);
    }

    // Verify 2-, 3-, and 4-byte boundary code points decode inside a single unbroken pass-3 run ending with __c_1%FF
    // (%5F%5F%63%5F%31 encodes "__c_1" with no literal characters that would split the run across passes).
    const validCases: ReadonlyArray<readonly [encoded: string, expectedStem: string]> = [
      ["caf" + triRun("%C3%A9%5F%5F%63%5F%31%FF"), "caf\u00e9"], // 2-byte é
      ["x" + triRun("%C2%80%5F%5F%63%5F%31%FF"), "x\u0080"], // 2-byte minimum
      ["x" + triRun("%DF%BF%5F%5F%63%5F%31%FF"), "x\u07ff"], // 2-byte maximum
      ["x" + triRun("%E0%A0%80%5F%5F%63%5F%31%FF"), "x\u0800"], // 3-byte minimum
      ["x" + triRun("%E2%80%99%5F%5F%63%5F%31%FF"), "x\u2019"], // 3-byte smart apostrophe
      ["x" + triRun("%ED%9F%BF%5F%5F%63%5F%31%FF"), "x\ud7ff"], // 3-byte pre-surrogate max
      ["x" + triRun("%EE%80%80%5F%5F%63%5F%31%FF"), "x\ue000"], // 3-byte post-surrogate min
      ["x" + triRun("%EF%BF%BF%5F%5F%63%5F%31%FF"), "x\uffff"], // 3-byte maximum
      ["x" + triRun("%F0%90%80%80%5F%5F%63%5F%31%FF"), "x\u{10000}"], // 4-byte minimum
      ["x" + triRun("%F0%9F%98%80%5F%5F%63%5F%31%FF"), "x\u{1f600}"], // 4-byte emoji
      ["x" + triRun("%F4%8F%BF%BF%5F%5F%63%5F%31%FF"), "x\u{10ffff}"], // 4-byte maximum
      ["x" + triRun("%FF%E2%80%99%5F%5F%63%5F%31"), "x%ff\u2019"], // valid 3-byte immediately after invalid byte
      ["x" + triRun("%E2%80%E2%80%99%5F%5F%63%5F%31"), "x%e2%80\u2019"], // valid 3-byte immediately after truncated 3-byte
      ["x" + triRun("%C2%C3%A9%5F%5F%63%5F%31"), "x%c2\u00e9"], // valid 2-byte immediately after truncated 2-byte
      ["x" + triRun("%F0%9F%98%F0%9F%98%80%5F%5F%63%5F%31"), "x%f0%9f%98\u{1f600}"], // valid 4-byte immediately after truncated 4-byte
    ];
    for (const [encoded, expectedStem] of validCases) {
      const more: HiddenDocuments = { codes: new Set(), names: new Set([expectedStem]) };
      assert.equal(stemOf(expectedStem), expectedStem, `Expected canonical stem: ${JSON.stringify(expectedStem)}`);
      assert.equal(isWithheldChart([encoded], undefined, more), true, `Expected decoded match for ${encoded}`);
    }
  });

  it("rejects overlongs, surrogates, > U+10FFFF, and truncated sequences, preserving %FF literally", () => {
    // Overlong slashes must never decode to "/" and split path segments.
    for (const key of [
      "%C0%AFmaudsley.pdf",
      "%E0%80%AFmaudsley.pdf",
      "%F0%80%80%AFmaudsley.pdf",
      "dir%2F%ED%A0%80",
      "dir%2F%F4%90%80%80",
      "100% safe%FFnote.md",
      "Stahl%E2%80%99%FFs%20Prescriber%E2%80%99s%20Guide.pdf",
      "Stahl%E2%80%99s%20Prescriber%E2%80%99s%20Guide%FF.pdf",
    ]) {
      assert.equal(isWithheldChart([key]), false, `Expected non-match for malformed key: ${key}`);
    }

    // Confirm invalid sequences stay verbatim inside an unbroken pass-3 run (never stripped or replaced).
    const literalCases: ReadonlyArray<readonly [encoded: string, expectedStem: string]> = [
      ["safe" + triRun("%C0%AF%5F%5F%63%5F%31%FF"), "safe%c0%af"], // overlong 2-byte "/"
      ["safe" + triRun("%C1%BF%5F%5F%63%5F%31%FF"), "safe%c1%bf"], // overlong 2-byte upper bound
      ["safe" + triRun("%E0%80%AF%5F%5F%63%5F%31%FF"), "safe%e0%80%af"], // overlong 3-byte "/"
      ["safe" + triRun("%E0%9F%BF%5F%5F%63%5F%31%FF"), "safe%e0%9f%bf"], // overlong 3-byte upper bound
      ["safe" + triRun("%F0%80%80%AF%5F%5F%63%5F%31%FF"), "safe%f0%80%80%af"], // overlong 4-byte "/"
      ["safe" + triRun("%F0%8F%BF%BF%5F%5F%63%5F%31%FF"), "safe%f0%8f%bf%bf"], // overlong 4-byte upper bound
      ["x" + triRun("%ED%A0%80%5F%5F%63%5F%31%FF"), "x%ed%a0%80"], // high surrogate U+D800
      ["x" + triRun("%ED%BF%BF%5F%5F%63%5F%31%FF"), "x%ed%bf%bf"], // low surrogate U+DFFF
      ["x" + triRun("%F4%90%80%80%5F%5F%63%5F%31%FF"), "x%f4%90%80%80"], // U+110000 (> U+10FFFF)
      ["x" + triRun("%F5%80%80%80%5F%5F%63%5F%31%FF"), "x%f5%80%80%80"], // lead byte >= 0xF5
      ["x" + triRun("%80%5F%5F%63%5F%31%FF"), "x%80"], // lone continuation byte
      ["x" + triRun("%C3%5F%5F%63%5F%31%FF"), "x%c3"], // truncated 2-byte
      ["x" + triRun("%E2%80%5F%5F%63%5F%31%FF"), "x%e2%80"], // truncated 3-byte
      ["x" + triRun("%F0%9F%98%5F%5F%63%5F%31%FF"), "x%f0%9f%98"], // truncated 4-byte
      ["x" + triRun("%FF%5F%5F%63%5F%31"), "x%ff"], // invalid %FF preserved literally
    ];
    for (const [encoded, expectedStem] of literalCases) {
      const more: HiddenDocuments = { codes: new Set(), names: new Set([expectedStem]) };
      assert.equal(stemOf(expectedStem), expectedStem, `Expected canonical stem: ${JSON.stringify(expectedStem)}`);
      assert.equal(isWithheldChart([encoded], undefined, more), true, `Expected literal preservation for ${encoded}`);
    }

    // Because invalid/overlong bytes remain literal, malformed provenance keys stay fail-closed in namesAFile.
    for (const badName of [
      "other_abcd12%FF34.md",
      "other_abcd12%E2%80%99%FF34.md",
      "other_book_abcd1234%FF.md",
      "other_book_abcd1234.md%FF",
      "other_book_abcd1234%2E%FFmd",
      "dir%C0%AF0123456789ab__doc.md",
      "dir%E0%80%AF0123456789ab__doc.md",
      "dir%F0%80%80%AF0123456789ab__doc.md",
      "folder%2Fnotes_abcdef12.md%20%FF",
    ]) {
      assert.equal(namesAFile(badName), false, `Expected namesAFile false: ${badName}`);
    }
    assert.equal(isWithheldChart(["other_book_abcd1234%FF.md"], { title: "Maudsley" }), true);
    // Valid percent-encoded separators still decode and pass namesAFile.
    assert.equal(namesAFile("dir%2F0123456789ab__doc.md"), true);
    assert.equal(namesAFile("folder%2F%FF%2Fnotes_abcdef12.md"), true);
  });

  it("strips copy suffixes linearly and closes embedded line-terminator bypasses", () => {
    assert.equal(stemOf("Depression_Algorithm__c_1234"), "depression_algorithm");
    assert.equal(stemOf("doc__c_1_foo.md"), "doc");
    assert.equal(stemOf("doc__c_abc"), "doc__c_abc");
    assert.equal(stemOf("foo__c_1\nbar"), "foo");
    assert.equal(stemOf("foo__c_1\rbar"), "foo");
    assert.equal(stemOf("foo__c_1\r\nbar"), "foo");
    assert.equal(stemOf("foo__c_1\u2028bar"), "foo");
    assert.equal(stemOf("foo__c_1\u2029bar"), "foo");
    assert.equal(stemOf("foo__c_1\n__c_2"), "foo");
    assert.equal(stemOf("  FOO__C_12\nBAR.md  "), "foo");

    const more: HiddenDocuments = { codes: new Set(), names: new Set(["quokka_s"]) };
    for (const sep of ["\n", "\r", "\r\n", "\u2028", "\u2029"]) {
      assert.equal(isWithheldChart([`Depression_Algorithm__c_1${sep}line2`]), true, `sep=${JSON.stringify(sep)}`);
      assert.equal(isWithheldChart([`quokka_s__c_1${sep}notes`], undefined, more), true, `private sep=${JSON.stringify(sep)}`);
      assert.equal(isWithheldChunk({ item: { key: `quokka_s__c_1${sep}notes` } }, more), true, `chunk sep=${JSON.stringify(sep)}`);
    }
  });

  it("stays linear on adversarial long __c_ and malformed percent-encoded inputs (64 KB–320 KB)", () => {
    // Warm up JIT before measuring timings.
    stemOf("__c_1".repeat(500) + "\n");
    stemOf("__c_".repeat(500) + "a");
    isWithheldChart(["%252520%FF".repeat(500)]);
    isWithheldChart(["%E2%80%99%FF".repeat(500)]);

    const stemCases: ReadonlyArray<readonly [label: string, input: string, expected: string, maxMs: number]> = [
      ["copy_repeat_64k_nl", "__c_1".repeat(12_800) + "\nx", "", 100],
      ["copy_repeat_160k_nl", "__c_1".repeat(32_000) + "\nx", "", 200],
      ["copy_repeat_320k_nl", "__c_1".repeat(64_000) + "\nx", "", 250],
      ["copy_no_digit_160k", "__c_".repeat(40_000) + "a", "__c_".repeat(40_000) + "a", 200],
      ["copy_prefix_160k_nl", "a".repeat(80_000) + "__c_1\n" + "b".repeat(80_000), "a".repeat(80_000), 200],
      ["copy_repeat_digits_160k_ls", "__c_12345".repeat(17_777) + "\u2028tail", "", 200],
    ];
    for (const [label, input, expected, maxMs] of stemCases) {
      const t0 = performance.now();
      const got = stemOf(input);
      const elapsedMs = performance.now() - t0;
      assert.equal(got, expected, `${label} unexpected stem`);
      assert.ok(elapsedMs < maxMs, `${label} took ${elapsedMs.toFixed(2)} ms (expected < ${maxMs} ms)`);
    }

    const decodeCases: ReadonlyArray<readonly [label: string, input: string, expected: boolean, maxMs: number]> = [
      ["invalid_pct_ff_150k", "%FF".repeat(50_000), false, 300],
      ["invalid_pct_ff_300k", "%FF".repeat(100_000), false, 500],
      ["utf8_apostrophe_ff_160k", "%E2%80%99%FF".repeat(13_333), false, 400],
      ["utf8_apostrophe_ff_312k", "%E2%80%99%FF".repeat(26_000), false, 800],
      ["utf8_truncated_160k", "%E2%80%E2%80%99".repeat(10_666), false, 400],
      ["utf8_4byte_ff_160k", "%F0%9F%98%80%FF".repeat(10_666), false, 400],
      ["single_run_valid_then_ff_150k", "%20".repeat(50_000) + "%FF", false, 300],
      ["nested_pct_mix_160k", "%252520%FF".repeat(16_000), false, 800],
    ];
    for (const [label, input, expected, maxMs] of decodeCases) {
      const t0 = performance.now();
      const got = isWithheldChart([input]);
      const elapsedMs = performance.now() - t0;
      assert.equal(got, expected, `${label} unexpected verdict`);
      assert.ok(elapsedMs < maxMs, `${label} took ${elapsedMs.toFixed(2)} ms (expected < ${maxMs} ms)`);
    }
  });
});
