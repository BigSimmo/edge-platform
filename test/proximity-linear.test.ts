import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { __proximityForTests as P, strictStoreSendPatientData } from "../src/security.ts";

// All names, numbers and IDs in this file are made up.

type Span = [number, number];

// Reference: the pairwise (A x B) checks exactly as they were before the linear sweep. Test-only.
function referenceSpansNear(a: ReadonlyArray<Span>, b: ReadonlyArray<Span>, maxDistance: number): boolean {
  for (const [aStart, aEnd] of a) {
    for (const [bStart, bEnd] of b) {
      const dist = aEnd <= bStart ? bStart - aEnd : bEnd <= aStart ? aStart - bEnd : 0;
      if (dist <= maxDistance) return true;
    }
  }
  return false;
}

function referenceHasProximityMatch(text: string, reA: RegExp, reB: RegExp, maxDistance: number): boolean {
  const spansA: Span[] = [];
  const spansB: Span[] = [];
  const ga = new RegExp(reA.source, reA.flags.includes("g") ? reA.flags : `${reA.flags}g`);
  const gb = new RegExp(reB.source, reB.flags.includes("g") ? reB.flags : `${reB.flags}g`);
  for (const m of text.matchAll(ga)) {
    if (m.index !== undefined) spansA.push([m.index, m.index + m[0].length]);
  }
  if (spansA.length === 0) return false;
  for (const m of text.matchAll(gb)) {
    if (m.index !== undefined) spansB.push([m.index, m.index + m[0].length]);
  }
  if (spansB.length === 0) return false;
  return referenceSpansNear(spansA, spansB, maxDistance);
}

// Seeded PRNG (mulberry32) so a failure reproduces.
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("proximity checks: linear sweep matches the pairwise reference", () => {
  it("gives the same yes/no as the pairwise check on random span lists (overlaps, zero-length, window edges)", () => {
    const rand = rng(0x5eed1);
    const int = (n: number) => Math.floor(rand() * n);
    const distances = [0, 1, 2, 199, 200, 201, 239, 240, 241, Infinity, -1, Number.NaN, -0];
    let cases = 0;
    let yes = 0;
    for (let i = 0; i < 200_000; i++) {
      const maxDistance = rand() < 0.75 ? distances[int(distances.length)] : int(300);
      const make = (): Span[] => {
        const count = int(8);
        const spans: Span[] = [];
        for (let k = 0; k < count; k++) {
          const start = int(rand() < 0.5 ? 40 : 1200);
          const len = rand() < 0.2 ? 0 : int(30);
          spans.push([start, start + len]);
        }
        return spans;
      };
      const a = make();
      const b = make();
      // Nudge some pairs to sit exactly on, just inside or just outside the window.
      if (a.length && b.length && Number.isFinite(maxDistance) && maxDistance >= 0 && rand() < 0.5) {
        const [, aEnd] = a[int(a.length)];
        const shift = maxDistance + int(3) - 1;
        const len = int(10);
        b[int(b.length)] = rand() < 0.5 ? [aEnd + shift, aEnd + shift + len] : [Math.max(0, a[0][0] - shift - len), Math.max(0, a[0][0] - shift)];
      }
      const expected = referenceSpansNear(a, b, maxDistance);
      assert.equal(P.anySpansWithinDistance(a, b, maxDistance), expected, JSON.stringify({ a, b, maxDistance }));
      cases++;
      if (expected) yes++;
    }
    assert.ok(yes > cases * 0.2 && yes < cases * 0.8, `balanced yes/no: ${yes}/${cases}`);
  });

  it("gives the same yes/no for every proximity rule on generated text", () => {
    const rand = rng(0xc0ffee);
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
    const digits = (n: number) => Array.from({ length: n }, () => String(Math.floor(rand() * 10))).join("");
    const hex = (n: number) => Array.from({ length: n }, () => "0123456789abcdefABCDEF"[Math.floor(rand() * 22)]).join("");
    const surnames = ["Citizen", "Doe", "Smith", "Nguyen", "O'Brien", "Taylor-Ray", "Bloggs"];
    const given = ["Jane", "John", "Alex", "Sam", "Priya", "Lee"];
    const tokens: Array<() => string> = [
      () => `${pick(["Patient", "PATIENT", "Pt", "Name", "name", "Client", "Surname", "Given name", "Re"])}${pick([":", " :", " # ", "-", ": "])} ${pick(given)} ${pick(surnames)}`,
      () => `${pick(surnames).toUpperCase().replace(/[^A-Z]/g, "")}, ${pick(given)}`,
      () => `${pick(given)} ${pick(surnames)}`,
      () => `${pick(["Mr", "Mrs", "Ms", "Patient", "Consumer"])} ${pick(surnames)}`,
      () => `${pick(["patient", "Patient name", "pt", "name", "surname", "GIVEN NAME"])}: ${pick(given).toLowerCase()} ${pick(surnames).toLowerCase()}`,
      () => `${pick("ABCDEFGHJKZabcdgz")}${digits(7)}`,
      () => `${pick(["UMRN", "MRN", "URN", "umrn", "mrn"])}${pick(["", " ", ": ", " no. ", " # ", "-"])}${pick(["", "A"])}${digits(5 + Math.floor(rand() * 6))}`,
      () => `${hex(8)}-${hex(4)}-${hex(4)}-${hex(4)}-${hex(12)}`,
      () => `${pick("ABCDEFZ")}${digits(7)}-${hex(4)}-${hex(4)}-${hex(4)}-${hex(12)}`,
      () => `${hex(8)}-${hex(4)}-${hex(4)}-${hex(4)}-${hex(12)}${pick("ABZ")}${digits(7)}`,
      () => `${pick(["DOB", "D.O.B.", "date of birth", "dob"])}${pick([" ", ": ", "#"])}${digits(2)}/${digits(2)}/${pick(["19", ""])}${digits(2)}`,
      () => pick(["admitted", "discharged", "diagnosis", "clozapine", "risk assessment", "MSE", "inpatient"]),
      () => pick(["task", "review", "see below", "the", "build", "deploy", "ok", "ID", "Ward 4B"]),
    ];
    const fillers = ["x", " ", "_", "-", "\n", "a b ", "​", ". "];
    const windowEdges = [0, 1, 5, 30, 150, 195, 199, 200, 201, 205, 230, 238, 239, 240, 241, 242, 250, 400];
    const counts = new Map<string, { yes: number; total: number }>();
    const record = (id: string, v: boolean) => {
      const c = counts.get(id) ?? { yes: 0, total: 0 };
      c.total++;
      if (v) c.yes++;
      counts.set(id, c);
    };
    let texts = 0;
    for (let i = 0; i < 20_000; i++) {
      const parts: string[] = [];
      const n = 2 + Math.floor(rand() * 5);
      for (let k = 0; k < n; k++) {
        parts.push(pick(tokens)());
        if (k < n - 1) {
          const gap = pick(windowEdges) + (rand() < 0.3 ? Math.floor(rand() * 3) : 0);
          const unit = pick(fillers);
          parts.push(unit.repeat(Math.ceil(gap / unit.length)).slice(0, gap));
        }
      }
      let text = parts.join("");
      if (rand() < 0.2) text = text.replace(/_+/g, " ");
      texts++;
      for (const rule of P.rules) {
        const expected = referenceHasProximityMatch(text, rule.reA, rule.reB, rule.maxDistance);
        assert.equal(P.hasProximityMatch(text, rule.reA, rule.reB, rule.maxDistance), expected, `${rule.id}: ${JSON.stringify(text)}`);
        record(rule.id, expected);
      }
    }
    assert.equal(texts, 20_000);
    // Every rule saw both outcomes, so the comparison exercised the near and the far side of its window.
    for (const [id, c] of counts) assert.ok(c.yes > 50 && c.total - c.yes > 50, `${id}: ${c.yes}/${c.total}`);
  });
});

describe("proximity checks stay fast on large adversarial input", () => {
  const MB = 1 << 20;
  const fill = (unit: string, n: number) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
  // Two dense halves 300 characters apart: thousands of spans on each side and no pair within the window, the worst
  // case for a pairwise check. The same input with one near pair appended at the very end must still block.
  const adversarial: Array<{ id: string; left: string; right: string; nearTail: string; reason: string }> = [
    { id: "WebPAS UMRN + SURNAME, Given", left: "CITIZEN, Jane ", right: "A1234567 ", nearTail: "DOE, Sam Z7654321", reason: "read_umrn_and_name" },
    { id: "labelled MRN + labelled name", left: "Patient: Jane Citizen ", right: "MRN 1234567 ", nearTail: "Name: Sam Doe MRN 7654321", reason: "read_umrn_and_name" },
    { id: "UMRN + wide name", left: "Jane Citizen ", right: "B1234567 ", nearTail: "Sam Doe G7654321", reason: "read_umrn_and_name" },
    { id: "UMRN + lower-case labelled name", left: "Patient: jane doe ", right: "A1234567 ", nearTail: "Patient: sam doe Z7654321", reason: "lowercase_name_plus_umrn" },
    { id: "name + DOB", left: "CITIZEN, Jane ", right: "DOB 01/02/1980 ", nearTail: "DOE, Sam DOB 03/04/1990", reason: "name_plus_dob" },
    { id: "name + clinical detail", left: "CITIZEN, Jane ", right: "admitted ", nearTail: "DOE, Sam discharged", reason: "name_plus_clinical_detail" },
  ];
  const cpuMs = () => {
    const u = process.threadCpuUsage();
    return (u.user + u.system) / 1000;
  };
  for (const c of adversarial) {
    it(`${c.id}: 1 MB finishes well under 1 s CPU and still blocks a near pair`, () => {
      const far = `${fill(c.left, MB / 2)}\n${"x".repeat(300)}\n${fill(c.right, MB / 2 - 302)}`;
      assert.ok(far.length >= MB - 2);
      const t0 = cpuMs();
      const farResult = strictStoreSendPatientData(far);
      const farMs = cpuMs() - t0;
      assert.equal(farResult.reasons.includes(c.reason), false, `${c.id}: far apart must not match: [${farResult.reasons.join(", ")}]`);

      const near = `${far}\n${"x".repeat(300)}\n${c.nearTail}`;
      const t1 = cpuMs();
      const nearResult = strictStoreSendPatientData(near);
      const nearMs = cpuMs() - t1;
      assert.ok(nearResult.reasons.includes(c.reason), `${c.id}: near pair must block: [${nearResult.reasons.join(", ")}]`);

      assert.ok(farMs < 1000 && nearMs < 1000, `${c.id}: took ${farMs.toFixed(0)} ms / ${nearMs.toFixed(0)} ms CPU`);
    });
  }
});
