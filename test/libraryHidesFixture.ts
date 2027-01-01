import { LIBRARY_HIDES_KEY, LIBRARY_READINGS_KEY } from "../src/libraryHides.ts";
import { plain } from "../src/withheldPassages.ts";
import { fingerprints } from "../src/withheldReadings.ts";

/** A made-up private list. The real one is never in this repository. */
export const MADE_UP_LIST = {
  v: 1,
  documents: { codes: ["0f0f0f0f0f0f", "abad1dea"], names: ["quokka_’_s"] },
  count: { codes: 2, names: 1, passages: 2 },
  passages: [
    { about: "Made-up dose", document: "wombat guide", mustBeNamed: true, wrong: ["\\b900 ?mg of eucalyptus\\b", "\\bgum rest for > ?24 hours\\b"], hide: "line" },
    { about: "Made-up code", document: "c0ffee99", mustBeNamed: true, wrong: ["\\bgum ?leaf twice\\b"], hide: "line" },
  ],
};

const printsOf = (lines: string[]) => Buffer.from(Uint32Array.from(lines.flatMap((line) => fingerprints(plain(line)))).buffer).toString("base64");

/** A made-up line the AI is supposed to have misread. */
export const MISREAD = "Offer three spoons of wattle syrup before the evening swim.";
const READING_DOCUMENTS = [
  { code: "decade12", title: "bandicoot bathing guide", pages: [6], prints: printsOf([MISREAD, "Wattle twice"]) },
  { code: "07 numbat napping guideline", title: "numbat napping guideline", pages: [2, 3], prints: printsOf([MISREAD]) },
];
/** The list as it is stored, with the totals it is checked against. */
export const readingsList = (documents: typeof READING_DOCUMENTS) => ({
  v: 1,
  count: {
    documents: documents.length,
    pages: documents.reduce((n, d) => n + (d.pages?.length ?? 0), 0),
    prints: documents.reduce((n, d) => n + (d.prints?.length ?? 0), 0),
  },
  documents,
});
export const MADE_UP_READINGS = readingsList(READING_DOCUMENTS);

/** The same store, which also holds the made-up lists. */
export function withLibraryHides<T extends object>(kv: T | undefined, raw: string | null = JSON.stringify(MADE_UP_LIST), readings: string | null = JSON.stringify(MADE_UP_READINGS)): T {
  const base = (kv ?? {}) as { get?: (key: string, options?: unknown) => Promise<unknown> };
  return {
    ...base,
    get: async (key: string, options?: unknown) => (key === LIBRARY_HIDES_KEY ? raw : key === LIBRARY_READINGS_KEY ? readings : ((await base.get?.(key, options)) ?? null)),
  } as unknown as T;
}

/** A stand-in for the tool gateway whose check hides nothing more. */
export const GATEWAY_PASSES = {
  checkPublicPassages: async ({ passages }: { passages: unknown[] }) => ({ state: "ok", passages: passages.map((p, at) => ({ at, text: (p as { text: string }).text })) }),
} as never;
