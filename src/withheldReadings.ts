/**
 * AI readings of whole pages that were compared with the original page and found wrong. The text itself isn't kept: the
 * list holds only fingerprints of wording found in a wrong reading and nowhere else in the same document, so the
 * document's printed text can't match. The list names private documents, so it is read at search time: see libraryHides.ts.
 *
 * An opened document loses these pages by page number (`pageRules`). Search pieces are cut away from their page markers,
 * so they are matched here by wording, one line at a time.
 *
 * Copied from josh-mcp-gateway src/withheldReadings.ts (122ebbae), except that the list is handed in. Keep the two the same.
 */
import type { PassageRule } from "./withheldPassages";

export interface ReadingDocument {
  code: string;
  title: string;
  pages: readonly number[];
  prints: string;
}

/** A checked list, with what matching needs made once. */
export interface WrongReadings {
  documents: readonly ReadingDocument[];
  codes: RegExp;
  /** The same readings by page, for text that says which page each reading is of. */
  pageRules: readonly PassageRule[];
  unpacked: Map<string, ReadonlySet<number>>;
}

export function wrongReadings(documents: readonly ReadingDocument[]): WrongReadings {
  return {
    documents,
    codes: new RegExp(`(?<![0-9a-z])(?:${documents.map((d) => d.code).join("|")})(?![0-9a-z])`, "gi"),
    pageRules: documents.map(({ code, pages }) => ({
      about: `AI readings of whole pages, compared with the original: ${code}`,
      document: new RegExp(`(?<![0-9a-z])${code}(?![0-9a-z])`, "i"),
      mustBeNamed: true,
      wrong: [],
      pages,
      hide: "figure",
    })),
    unpacked: new Map(),
  };
}

const RUN = 5;

/** The words of a line that is already plain: letters, digits and the signs a dose uses. */
const wordsOf = (plainLine: string) =>
  plainLine.split(/[^a-z0-9.<>≤≥%/+-]+/).map((w) => w.replace(/^[.+/-]+(?!\d)|[.+/-]+$/g, "")).filter(Boolean);

const fingerprint = (text: string) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return h >>> 0;
};

/** Every five words in a row, or the whole line when it is shorter. */
export function fingerprints(plainLine: string): number[] {
  const words = wordsOf(plainLine);
  if (words.length === 0) return [];
  if (words.length < RUN) return [fingerprint(`= ${words.join(" ")}`)];
  return Array.from({ length: words.length - RUN + 1 }, (_, i) => fingerprint(words.slice(i, i + RUN).join(" ")));
}

/** A stored file name's own code, of 8 or 12 characters, in plain text: with one, a title that another file shares says nothing. */
export const NAMES_A_FILE = /(?<![0-9a-z])[0-9a-f]{8}(?:[0-9a-f]{4})?(?![0-9a-z])/;
/** Whether names hold a stored title. A short one, such as "Example", turns up inside others, so it must be all there is. */
export const hasTitle = (named: string, title: string) => named === title || (title.length >= 12 && named.includes(title));

/** Unpacked only when a search returns the document, so the whole list is never held twice. */
function printsOf(doc: ReadingDocument, { unpacked }: WrongReadings): ReadonlySet<number> {
  let set = unpacked.get(doc.code);
  if (!set) {
    const bytes = Uint8Array.from(atob(doc.prints), (c) => c.charCodeAt(0));
    set = new Set(new Uint32Array(bytes.buffer));
    unpacked.set(doc.code, set);
  }
  return set;
}

export interface WrongReading {
  prints: ReadonlySet<number>;
  /** Found by title alone, which other documents share, so a line of a few words isn't enough to tell. */
  byTitle: boolean;
}

/** The checked documents that `names` or the text itself names, by file code, or by title on a route that gives no code. */
export function wrongReadingsIn(names: string, whole: string, list: WrongReadings): WrongReading[] {
  const own = (names.match(list.codes) ?? []).map((c) => c.toLowerCase());
  const named = own.length > 0 || NAMES_A_FILE.test(names) ? "" : names.trim();
  const codes = new Set([...own, ...(whole.match(list.codes) ?? []).map((c) => c.toLowerCase())]);
  return list.documents.filter((d) => codes.has(d.code) || hasTitle(named, d.title)).map((d) => ({ prints: printsOf(d, list), byTitle: !codes.has(d.code) }));
}

export function holdsWrongReading(plainLine: string, readings: readonly WrongReading[]): boolean {
  const isShort = wordsOf(plainLine).length < RUN;
  const usable = readings.filter((r) => !(isShort && r.byTitle));
  return usable.length > 0 && fingerprints(plainLine).some((f) => usable.some((r) => r.prints.has(f)));
}
