// Shared B3 parity tests for the hub's vendored canonical ai-rules patient filter (JOSA-1060).
// Vendored fixture: test/fixtures/safety-gate-cases.json
// Source: BigSimmo/ai-rules main @ 660f32a fixtures/safety-gate-cases.json (byte-identical copy)

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  checkCorePatientData,
  strictObjectStoreSendPatientData,
  strictStoreSendPatientData,
} from "../src/security.ts";

interface SafetyGateCase {
  id: string;
  kind: "patient" | "secret" | "clinical_path";
  expect: "must_block" | "must_pass" | "bare_id";
  text?: string;
  payload?: Record<string, unknown>;
  secret_parts?: string[];
  sensitive_from?: number;
  sensitive?: string;
}

const FIXTURE_URL = new URL("./fixtures/safety-gate-cases.json", import.meta.url);
const ALL_CASES = JSON.parse(readFileSync(FIXTURE_URL, "utf8")) as SafetyGateCase[];
// clinical_path cases (renamed clinical folder) carry no text: they test the PC door's path check, not this text
// filter, and the ai-rules safety gate runs them against the door. Every other case runs here (same as agent-estate).
const CASES: SafetyGateCase[] = ALL_CASES.filter((c) => c.kind !== "clinical_path").map((c) => {
  if (!c.secret_parts) return c;
  return {
    ...c,
    text: c.secret_parts.join(""),
    sensitive: c.secret_parts.slice(c.sensitive_from ?? 0).join(""),
  };
});


// Best-of-N wall time in ms. Taking the minimum discards scheduler/GC noise on busy CI hosts.
function bestOf(runs: number, fn: () => unknown): number {
  let best = Infinity;
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    fn();
    best = Math.min(best, performance.now() - t0);
  }
  return best;
}

// Input is 4x larger, so a linear filter takes ~4x as long. A ratio under 8 tolerates noise but still fails a
// quadratic regression (~16x). The 5 ms floor stops a near-zero small-case timing from inflating the ratio, and the
// 20 s absolute cap is only a backstop against a hang, not a performance claim.
function assertScalesLinearly(label: string, small: () => unknown, large: () => unknown): void {
  small(); // warm up regex compilation / JIT
  const tSmall = Math.max(bestOf(3, small), 5);
  const tLarge = bestOf(3, large);
  assert.ok(tLarge < 20_000, `${label}: 4x input took ${tLarge.toFixed(0)} ms (backstop 20 s)`);
  assert.ok(
    tLarge / tSmall < 8,
    `${label}: time(4n)/time(n) = ${(tLarge / tSmall).toFixed(1)} (small ${tSmall.toFixed(1)} ms, large ${tLarge.toFixed(1)} ms), expected < 8`,
  );
}

describe("B3 shared case parity: hub core check and stricter store_send egress", () => {
  it("gives exact shared B3 verdicts from checkCorePatientData on every fixture case", () => {
    assert.ok(CASES.length >= 7, "vendored B3 case fixture is unexpectedly short");
    // Only clinical_path cases may be skipped, and every case that runs must carry text or a payload, so a case
    // with a missing input can never pass by being checked as an empty string.
    assert.equal(ALL_CASES.length - CASES.length, ALL_CASES.filter((c) => c.kind === "clinical_path").length);
    for (const fixture of CASES) {
      assert.ok(fixture.payload !== undefined || typeof fixture.text === "string", `${fixture.id}: case has no input`);
    }
    for (const fixture of CASES) {
      const input = fixture.payload ?? fixture.text ?? "";
      const result = checkCorePatientData(input);
      assert.equal(result.degraded, false, `${fixture.id}: bundled spec must not be degraded`);
      const expectedBlocked = fixture.expect === "must_block";
      assert.equal(
        result.blocked,
        expectedBlocked,
        `${fixture.id} (${fixture.expect}): expected blocked=${expectedBlocked}, got ${result.blocked} [${result.reasons.join(", ")}]`,
      );
    }
  });

  it("keeps store_send egress as strict as the B3 cases; a bare labelled UMRN is noticed, not blocked (30 Dec 2026)", () => {
    for (const fixture of CASES.filter((c) => c.kind === "patient")) {
      const input = fixture.payload ?? fixture.text ?? "";
      const result = strictObjectStoreSendPatientData(input);
      if (fixture.expect === "must_block") {
        assert.equal(result.blocked, true, `${fixture.id}: egress must block`);
        assert.ok(
          result.reasons.includes("read_umrn_and_name"),
          `${fixture.id}: expected core name+identifier reason, got [${result.reasons.join(", ")}]`,
        );
      } else if (fixture.expect === "bare_id") {
        // Josh, 30 Dec 2026: a number with no name is not a patient. It is noticed for him, never blocked.
        assert.equal(result.blocked, false, `${fixture.id}: a bare labelled UMRN passes with a notice`);
      } else {
        assert.equal(
          result.blocked,
          false,
          `${fixture.id}: routine case unexpectedly blocked [${result.reasons.join(", ")}]`,
        );
      }
    }
  });

  it("notices spelled-out medical record numbers across case and spacing variants (30 Dec 2026: not blocked alone)", () => {
    for (const input of [
      "Medical record number: 1234567",
      "MEDICAL RECORD NUMBER:1234567",
      "medical  record\tnumber :  1234567",
      "mEdIcAl record NUMBER 1234567",
    ]) {
      const result = strictStoreSendPatientData(input);
      assert.equal(result.blocked, false, input);
      assert.ok(result.notices?.includes("labelled_umrn_mrn"), input);
      assert.equal(strictStoreSendPatientData(`Zed Quokka ${input}`).blocked, true, `name + ${input}`);
    }
  });

  it("screens a spelled-out medical record label on a structured string field (noticed alone, blocked beside a name)", () => {
    assert.equal(strictObjectStoreSendPatientData({ "Medical record number": "1234567" }).blocked, false);
    const named = strictObjectStoreSendPatientData({ patient: { name: "Avery Example" }, "Medical record number": "1234567" });
    assert.equal(named.blocked, true);
  });

  it("allows the spelled-out label in prose without a record number", () => {
    assert.equal(strictStoreSendPatientData("Medical record number: see the guide").blocked, false);
  });

  it("keeps every hub rule that names a patient; lone identifiers are noticed, not blocked (30 Dec 2026)", () => {
    const uuid = "9f3e2a10-18e1-40d4-8f1f-0cc9a6d479d2";
    const mustBlock: Array<[string, string]> = [
      [`Jane Citizen ${uuid}B7654321`, "read_umrn_and_name"],
      [`Patient: Jane Citizen task A1234567${uuid}`, "read_umrn_and_name"],
      [`Patient: Jane Citizen foo_A1234567${uuid}`, "read_umrn_and_name"],
      [`Patient: Jane Citizen ${uuid}B7654321_bar`, "read_umrn_and_name"],
      [`Patient: Jane Citizen A1234567${uuid}${uuid}`, "read_umrn_and_name"],
      [`Patient: Jane Citizen ${uuid}${uuid}B7654321`, "read_umrn_and_name"],
      ["Patient: john smith A1234567", "lowercase_name_plus_umrn"],
      ["Patient: Jane Citizen, DOB: 14/03/1988", "name_plus_dob"],
      ["Patient: Jane Citizen admitted for clozapine titration", "name_plus_clinical_detail"],
      // Josh's own numbers are held on their own (31 Dec 2026).
      ["Medicare number: 2950 12345 1", "medicare_number"],
      ["Card 4111 1111 1111 1111", "card_number"],
      ["BSB 062-000 account no 12345678", "bank_account"],
      ["TFN 123 456 782", "tax_file_number"],
      ["Passport number PA1234567", "passport_number"],
    ];
    const noticeOnly: Array<[string, string]> = [
      ["UMRN: A1234567", "labelled_umrn_mrn"],
      ["MRN 12345", "labelled_umrn_mrn"],
      ["URN 1234567890", "labelled_umrn_mrn"],
      [`${uuid}MRN 1234567`, "labelled_umrn_mrn"],
      ["IHI: 800360 1234 5678 90", "ihi_number"],
      ["NDIS participant number: 430123456", "ndis_id"],
      ["DVA file number: WX123456A", "dva_id"],
      ["MHA order ref: MHA-2026-00991", "mha_patient_id"],
    ];
    for (const [text, notice] of noticeOnly) {
      const res = strictStoreSendPatientData(text);
      assert.equal(res.blocked, false, `Expected PASS for: ${text}`);
      assert.ok(res.notices?.includes(notice), `Expected notice ${notice} for "${text}", got [${(res.notices ?? []).join(", ")}]`);
    }
    for (const [text, expectedReason] of mustBlock) {
      const res = strictStoreSendPatientData(text);
      assert.equal(res.blocked, true, `Expected BLOCK for: ${text}`);
      assert.ok(
        res.reasons.includes(expectedReason),
        `Expected reason ${expectedReason} for "${text}", got [${res.reasons.join(", ")}]`,
      );
    }

    // Object numeric leaf (canonical filter enhancement): integer MRN alongside a name blocks.
    const numericMrn = strictObjectStoreSendPatientData({
      patient: { name: "Avery Example" },
      mrn: 1234567,
    });
    assert.equal(numericMrn.blocked, true);
    assert.ok(numericMrn.reasons.includes("read_umrn_and_name"));

    // Split object with underscore + glued UUID stays blocked.
    const splitGlued = strictObjectStoreSendPatientData({
      patient: "Jane Citizen",
      id: `foo_A1234567${uuid}`,
    });
    assert.equal(splitGlued.blocked, true);
    assert.ok(splitGlued.reasons.includes("read_umrn_and_name"));

    // Large adversarial object leaf: cost must scale roughly linearly (no quadratic blow-up), checked as a
    // ratio between a 1x and a 4x input rather than an absolute millisecond bound, so slow CI hosts do not flake.
    const makeFar = (n: number) =>
      `${"CITIZEN, Jane ".repeat(n)}${"x".repeat(300)}${"A1234567 ".repeat(Math.round(n * 1.35))}`;
    for (const [label, check] of [
      ["checkCorePatientData", (v: unknown) => checkCorePatientData(v)],
      ["strictObjectStoreSendPatientData", (v: unknown) => strictObjectStoreSendPatientData(v)],
    ] as const) {
      const small = makeFar(9_000);
      const large = makeFar(36_000);
      assert.equal(check({ a: small }).blocked, false, `${label}: small adversarial leaf`);
      assert.equal(check({ a: large }).blocked, false, `${label}: large adversarial leaf`);
      assertScalesLinearly(label, () => check({ a: small }), () => check({ a: large }));
    }
  });

  it("store_send scales linearly on slow-regex adversarial inputs (ai-rules #666)", () => {
    const inputs: Array<[string, (n: number) => string]> = [
      ["whitespace after UMRN:", (n) => `UMRN:${" ".repeat(n)}`],
      ["repeated a-b-", (n) => "a-b-".repeat(n / 4)],
    ];
    for (const [label, make] of inputs) {
      const small = make(25_000);
      const large = make(100_000);
      assert.equal(typeof strictStoreSendPatientData(large).blocked, "boolean", label);
      assertScalesLinearly(
        `strictStoreSendPatientData(${label})`,
        () => strictStoreSendPatientData(small),
        () => strictStoreSendPatientData(large),
      );
    }
  });

  it("vendors canonical patient-filter.mjs with source sha and runs Worker-safe without Node builtins", () => {
    const filterPath = fileURLToPath(new URL("../src/vendor/patient-filter.mjs", import.meta.url));
    const dtsPath = fileURLToPath(new URL("../src/vendor/patient-filter.d.mts", import.meta.url));
    const patternsPath = fileURLToPath(new URL("../src/vendor/sensitive-patterns.json", import.meta.url));
    const header = readFileSync(dtsPath, "utf8").slice(0, 600);
    assert.match(header, /BigSimmo\/ai-rules/i, "vendored patient-filter.d.mts must record source repo");
    assert.match(header, /[0-9a-f]{7,40}/i, "vendored patient-filter.d.mts must record source sha");

    const script = `
      import assert from 'node:assert/strict';
      import { readFileSync } from 'node:fs';
      import { registerHooks } from 'node:module';
      import { pathToFileURL } from 'node:url';
      const filterUrl = pathToFileURL(${JSON.stringify(filterPath)});
      const spec = JSON.parse(readFileSync(${JSON.stringify(patternsPath)}, 'utf8')).patient_filter;
      const cases = JSON.parse(readFileSync(${JSON.stringify(fileURLToPath(FIXTURE_URL))}, 'utf8'))
        .filter(c => c.kind !== 'clinical_path')
        .map(c => c.secret_parts ? { ...c, text: c.secret_parts.join('') } : c);
      assert.ok(cases.length >= 7, 'vendored B3 case fixture is unexpectedly short');
      registerHooks({
        resolve(specifier, context, next) {
          assert.ok(context.parentURL !== filterUrl.href || !specifier.startsWith('node:'), 'Worker filter imported a Node builtin');
          return next(specifier, context);
        },
      });
      globalThis.process = undefined;
      const { checkObjectCoreContent } = await import(filterUrl);
      for (const fixture of cases) {
        const input = fixture.payload ?? fixture.text;
        assert.ok(input !== undefined, fixture.id + ': case has no input');
        const res = checkObjectCoreContent(input, { spec });
        assert.equal(res.degraded, false, fixture.id);
        assert.equal(res.blocked, fixture.expect === 'must_block', fixture.id);
      }
      assert.throws(() => checkObjectCoreContent('synthetic routine note'), /bundled policy/);
    `;
    const run = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(run.status, 0, [run.stdout, run.stderr].join("\n"));
  });

  it("blocks onepassword CLI commands and avoids ReDoS on 30 KB adversarial input (C1)", () => {
    const patternsPath = new URL("../src/vendor/sensitive-patterns.json", import.meta.url);
    const pattern = JSON.parse(readFileSync(patternsPath, "utf8")).browser_and_secret_shell_guards.onepassword_cli_secret_regex as string;
    const re = new RegExp(pattern, "i");
    for (const cmd of [
      "op read op://vault/item/field",
      "op --account a --vault b --format=json item get item-1",
      '"C:\\Program Files\\1Password\\op.exe" --cache run -- cmd',
      "'/usr/local/bin/op' document get doc-1",
      "op --session=abc123 inject -i tpl",
    ]) {
      assert.equal(re.test(cmd), true, `expected match: ${cmd}`);
    }
    assert.equal(re.test("echo hello world"), false);
    assert.equal(re.test("stop read foo"), false);

    const adversarial = "op " + "--a-b-c ".repeat(3750) + "nope";
    const t0 = performance.now();
    assert.equal(re.test(adversarial), false);
    const dt = performance.now() - t0;
    assert.ok(dt < 50, `onepassword_cli_secret_regex took ${dt.toFixed(2)} ms on 30 KB input`);
  });

  it("keeps colabPatientNamed linear on 150 KB labelled-ID input while still flagging patient names (H6)", async () => {
    const { colabPatientNamed } = await import("../src/vendor/patient-filter.mjs");
    const big = "UMRN: 1234567 ".repeat(11_000);
    const t0 = performance.now();
    assert.equal(colabPatientNamed(big), null);
    const dt = performance.now() - t0;
    assert.ok(dt < 50, `colabPatientNamed took ${dt.toFixed(2)} ms on ${big.length} chars`);
    assert.match(String(colabPatientNamed("Patient: Jane Citizen\nUMRN: 1234567")), /line 2/);
  });

  it("keeps colabNames linear on 150 KB repeated-name input while preserving staff exclusions and patient catches (H6)", async () => {
    const { colabPatientNamed } = await import("../src/vendor/patient-filter.mjs");
    const bigNames = "Abc Def, ".repeat(17_000) + "\nUMRN: 1234567";
    colabPatientNamed("Abc Def, Abc Def, \nUMRN: 1234567");
    let res: string | null = null;
    const dt = bestOf(3, () => { res = colabPatientNamed(bigNames); });
    assert.match(String(res), /line 2/);
    assert.ok(dt < 250, `colabPatientNamed took ${dt.toFixed(2)} ms on ${bigNames.length} chars`);

    assert.equal(colabPatientNamed("Dr. Jane Smith\nUMRN: 1234567"), null);
    assert.equal(colabPatientNamed("Psychiatrist: Dr. Jane Smith\nUMRN: 1234567"), null);
    assert.match(String(colabPatientNamed("Patient: Jane Smith\nUMRN: 1234567")), /line 2/);
    // A slice boundary at s - 80 inside a longer word must not fabricate a \b before a staff keyword like "Dr".
    assert.match(String(colabPatientNamed("myDr" + " ".repeat(78) + "Jane Smith\nUMRN: 1234567")), /line 2/);
    // Padded whitespace between a staff/author role and the name must not drop the role outside the 80-char lookback.
    assert.equal(colabPatientNamed("Author:" + " ".repeat(100) + "Jane Smith\nUMRN: 1234567"), null);
    assert.match(String(colabPatientNamed("Patient:" + " ".repeat(100) + "Jane Smith\nUMRN: 1234567")), /line 2/);
    assert.match(String(colabPatientNamed("Patient: Author:" + " ".repeat(100) + "Jane Smith\nUMRN: 1234567")), /line 2/);
    assert.match(String(colabPatientNamed("Patient:" + " ".repeat(40) + "Author:" + " ".repeat(100) + "Jane Smith\nUMRN: 1234567")), /line 2/);
    assert.match(String(colabPatientNamed("Patient:" + " ".repeat(100) + "Author:" + " ".repeat(100) + "Jane Smith\nUMRN: 1234567")), /line 2/);
    for (const role of ["Reviewed by", "Prepared by", "Approved by", "Reviewed by Dr."]) {
      assert.equal(colabPatientNamed(role + " ".repeat(100) + "Jane Smith\nUMRN: 1234567"), null);
      assert.match(String(colabPatientNamed("Patient:" + " ".repeat(40) + role + " ".repeat(100) + "Jane Smith\nUMRN: 1234567")), /line 2/);
      assert.match(String(colabPatientNamed("Patient:" + " ".repeat(100) + role + " ".repeat(100) + "Jane Smith\nUMRN: 1234567")), /line 2/);
    }
    assert.match(String(colabPatientNamed("Patient" + " ".repeat(100) + ": Author:" + " ".repeat(100) + "Jane Smith\nUMRN: 1234567")), /line 2/);
    assert.match(String(colabPatientNamed("Patient" + " ".repeat(100) + ": (Dr." + " ".repeat(100) + "Jane Smith)\nUMRN: 1234567")), /line 2/);
    assert.match(String(colabPatientNamed("Patient" + " ".repeat(100) + "= (Dr." + " ".repeat(100) + "Jane Smith)\nUMRN: 1234567")), /line 2/);
    assert.match(String(colabPatientNamed("Patient" + " ".repeat(100) + ":: (Dr." + " ".repeat(100) + "Jane Smith)\nUMRN: 1234567")), /line 2/);
    assert.match(String(colabPatientNamed("Patient" + " ".repeat(100) + ":= (Dr." + " ".repeat(100) + "Jane Smith)\nUMRN: 1234567")), /line 2/);
    assert.match(String(colabPatientNamed("Patient" + " ".repeat(100) + ": = (Dr." + " ".repeat(100) + "Jane Smith)\nUMRN: 1234567")), /line 2/);
    assert.match(String(colabPatientNamed("Patient" + " ".repeat(100) + ": : (Dr." + " ".repeat(100) + "Jane Smith)\nUMRN: 1234567")), /line 2/);
    assert.match(String(colabPatientNamed("Patient" + " ".repeat(100) + ":-: (Dr." + " ".repeat(100) + "Jane Smith)\nUMRN: 1234567")), /line 2/);
    assert.match(String(colabPatientNamed("Patient" + " ".repeat(100) + ": - : (Dr." + " ".repeat(100) + "Jane Smith)\nUMRN: 1234567")), /line 2/);
    assert.match(String(colabPatientNamed("Patient" + " ".repeat(100) + ": Author: (Dr." + " ".repeat(100) + "Jane Smith)\nUMRN: 1234567")), /line 2/);
    assert.match(String(colabPatientNamed("Patient" + " ".repeat(100) + ": Author: - Dr." + " ".repeat(100) + "Jane Smith\nUMRN: 1234567")), /line 2/);
    assert.match(String(colabPatientNamed("Patient" + " ".repeat(100) + ": Author: [Dr." + " ".repeat(100) + "Jane Smith]\nUMRN: 1234567")), /line 2/);
    assert.match(String(colabPatientNamed("Patient" + " ".repeat(100) + ": Author : (Dr." + " ".repeat(100) + "Jane Smith)\nUMRN: 1234567")), /line 2/);
    assert.match(String(colabPatientNamed("Patient" + " ".repeat(100) + ": Author:: (Dr." + " ".repeat(100) + "Jane Smith)\nUMRN: 1234567")), /line 2/);
    const bigBy = "Dr. " + "By ".repeat(4_000) + " ".repeat(100) + "Jane Smith\nUMRN: 1234567";
    const dtBy = bestOf(3, () => { assert.equal(colabPatientNamed(bigBy), null); });
    assert.ok(dtBy < 100, `repeated staff-role colabPatientNamed took ${dtBy.toFixed(2)} ms on ${bigBy.length} chars`);
    const bigCombined = "Patient" + " ".repeat(16_000) + ": Dr. " + "By ".repeat(16_000) + "Jane Smith\nUMRN: 1234567";
    const dtCombined = bestOf(3, () => { assert.match(String(colabPatientNamed(bigCombined)), /line 2/); });
    assert.ok(dtCombined < 100, `combined padded-colon + repeated-role colabPatientNamed took ${dtCombined.toFixed(2)} ms`);
    const bigPadded = "Author:" + " ".repeat(150_000) + "Jane Smith\nUMRN: 1234567";
    const dtPad = bestOf(3, () => { assert.equal(colabPatientNamed(bigPadded), null); });
    assert.ok(dtPad < 250, `padded colabPatientNamed took ${dtPad.toFixed(2)} ms on ${bigPadded.length} chars`);
  });

  it("scans past 64 levels in full: clean deep data passes, a deep patient is still caught (D2, 30 Dec 2026)", async () => {
    const { checkObjectCoreContent, redactObjectPatientData } = await import("../src/vendor/patient-filter.mjs");
    const spec = JSON.parse(readFileSync(new URL("../src/vendor/sensitive-patterns.json", import.meta.url), "utf8")).patient_filter;
    const nest = (depth: number, leaf: unknown) => {
      let cur: unknown = leaf;
      for (let i = 0; i < depth; i += 1) cur = { a: cur };
      return cur;
    };
    const deepSafe = nest(64, "ordinary status update");
    assert.equal(checkObjectCoreContent(deepSafe, { spec }).blocked, false);

    assert.equal(checkObjectCoreContent(nest(70, "ordinary status update"), { spec }).blocked, false);

    const tooDeep = nest(65, { text: "Jane Citizen UMRN: A1234567" });
    const res = checkObjectCoreContent(tooDeep, { spec });
    assert.equal(res.blocked, true);
    assert.ok(!res.reasons.includes("nesting_depth_exceeded"), res.reasons.join(","));

    const redacted = redactObjectPatientData(tooDeep, { spec, maskCore: true });
    assert.equal(redacted.blocked, false);
    assert.ok(!JSON.stringify(redacted.value).includes("A1234567"));
  });
});

describe("SURNAME, Given: organisation and medicine or place pairs are not a person", () => {
  const blocked = (text: string) => strictStoreSendPatientData(text).blocked;

  it("passes a listed place, scheme or abbreviation followed by a listed medicine, place or ordinary word", () => {
    for (const text of [
      "Clinic list for WA, Perth: clozapine monitoring",
      "Topics: ADHD, Clozapine and the lithium guideline",
      "PBS, Lithium: prescribed quantity table",
      "NSW, Queensland and WA inpatient rules",
      "RANZCP, Guideline on schizophrenia",
    ]) {
      assert.deepEqual(strictStoreSendPatientData(text).reasons, [], text);
    }
  });

  it("still catches every pair that could be a real name", () => {
    for (const text of [
      "PERTH, John admitted", "ADHD, Jane prescribed lithium", "WA, Victoria admitted", "LITHGOW, Perth admitted",
      "CITIZEN, Clozapine admitted", "WA, Perth Jane admitted", "WA, Perth, Jane admitted", "WA, Perth-Jane admitted",
      "BUNBURY, April DOB 01/02/1990", "PERTH, John DOB 01/02/1990", "WA,\nJane admitted", "WA, Perth: CITIZEN, Jane admitted",
      "\u0420ERTH, John admitted", "WA, Pe\u200brth-Jane admitted", "ADHD, Lithiuma admitted", "Patient: Perth Bunbury admitted",
    ]) {
      assert.equal(blocked(text), true, text);
    }
  });

  it("a listed pair never hides a person with a birth date after it", () => {
    for (const mark of [". ", " - ", ": ", " (", "; ", " \u2013 "]) {
      assert.equal(blocked(`Clinic at WA, Perth${mark}Jane Citizen DOB 01/02/1990`), true, mark);
    }
  });

  it("keeps name plus number, name plus birth date and labelled names for place and medicine-like surnames", () => {
    for (const [given, surname] of [
      ["Jane", "Citizen"], ["John", "Perth"], ["Jessica", "Ward"], ["April", "West"], ["Paul", "Lithgow"], ["Ada", "Valpro"],
      ["Mark", "Albany"], ["Rose", "Bunbury"], ["Tas", "Fremantle"],
    ]) {
      for (const text of [
        `Patient: ${given} ${surname} UMRN A1234567`,
        `Patient: ${given} ${surname} DOB 01/02/1990`,
        `Patient: ${given} ${surname} admitted`,
        `${surname.toUpperCase()}, ${given} UMRN A1234567`,
        `${surname.toUpperCase()}, ${given} DOB 01/02/1990`,
      ]) {
        assert.equal(blocked(text), true, text);
      }
    }
  });
});
