/**
 * Three stored copies of one depression flowchart give wrong clinical steps (josh, 22 Dec 2026: hide them online until
 * corrected). "Depression Algorithms" and "MDD Episode Algorithm" swap Yes and No at the suicide-risk step, and
 * "Depression Algorithm" gives the wrong work-up for an abnormal neurological exam. All were checked against the PDFs.
 *
 * Stahl's Prescriber's Guide is hidden too (josh, 24 Dec 2026: "hiding Stahl's Prescriber's Guide from library search,
 * online and on my PC, until it is re-indexed and checked"): some stored dose lines sit under the wrong medicine. Its
 * stored title is "Prescriber ’ s". The Cambridge prescribing book has the same fault: its medicine headings are missing, so
 * one medicine's doses run on under another. Its stored title is just "Cambridge". So do 14 other long books (MIXED_BOOKS),
 * whose sections were uploaded out of order (josh, 24 Dec 2026). To bring one back once it is uploaded again and checked,
 * take its line out of MIXED_BOOKS.
 *
 * The whole document is hidden, by what identifies it (key, file name, title, path, id) and never by its wording, so both
 * halves of a page the library cut in two are covered and other documents that cite these files are unaffected.
 *
 * Synced from josh-mcp-gateway src/withheldCharts.ts. Keep the two the same, except that here any ending on
 * these names is hidden, `more` supports the private KV list, and a passage with no named source is hidden.
 */
/** Each book's two codes and stored title. */
const MIXED_BOOKS: ReadonlyArray<readonly [upload: string, file: string, title: string]> = [
  ["393cd7bd3ef6", "3825450d", "maudsley"],
  ["0a221e121473", "e8d5a816", "medication fact book"],
  ["606b07a89bf3", "8408913d", "dsm-5"],
  ["dd07c8e3a1bb", "a7285955", "uworld handbook"],
  ["a5d290e3cadc", "814ebb0e", "medicine"],
  ["1fe5a6b30b9e", "837db8be", "objectives by subject"],
  ["32c8414c65e2", "8dba4e55", "bo . ards & bex2nq ~"],
  ["55fcaa4ddc94", "3ba09b9c", "objectives by system"],
  ["e8ecb04429d0", "ae7d4c81", "over 250 , 000 in print"],
  ["4edda54ee5b8", "2b95ce70", "psychiatry"],
  ["9000ff6555f3", "f43f2b67", "psychiatry handbook"],
  ["35baea72fded", "b21a8b10", "dsm-5 guidebook from epub 91fffc7e"],
  ["3459672f92d7", "8220b5cc", "dsm-5 differentials"],
  ["6a1223b7a79d", "37509fb4", "medical approaches"],
];
const BOOK_TITLES: ReadonlySet<string> = new Set(MIXED_BOOKS.map(([, , title]) => title));
/** A stored file's code, but not the one inside a book's own title. */
const NAMES_A_FILE = /(?<![0-9a-z])(?!91fffc7e)[0-9a-f]{8}(?:[0-9a-f]{4})?(?![0-9a-z])/i;
export const namesAFile = (name: unknown): boolean => typeof name === "string" && NAMES_A_FILE.test(name.replace(/_/g, " "));
/** The codes of every hidden document, for matching inside a longer name. */
export const HIDDEN_CODES = [
  "fec425ba4140", "0e2b1bbaa72f", "1a4acec9fc53", "d2dfc4b3", "843248a0", "4be81a79", "f87d72d7201e", "59573548", "4169cf3fa2e1", "82e689bf",
  ...MIXED_BOOKS.flatMap(([upload, file]) => [upload, file]),
].join("|");
const DOCUMENT_CODES = new RegExp(`(?<![0-9a-z])(?:${HIDDEN_CODES})(?![0-9a-z])`, "i");
const STEMS = ["depression_algorithm", "mdd_episode_algorithm", "stahls", "prescriber_s", "prescriber_’_s", "prescriber's", "prescriber’s", "cambridge"];
const STORAGE_PREFIX = /^(?:\d{4}_?\d{2}_?\d{2}_+)?(?:(?:[a-z_]*library_+)?(?:b[123]_+|[0-9a-f]{12}_+)?)/;
/** Metadata that names the document itself. Links, citations and descriptions name other documents. */
const IDENTITY_FIELDS: ReadonlySet<string> = new Set([
  "key", "r2_key", "source_key", "id", "item_id", "doc_id", "document_id", "slug", "name", "title", "document_title",
  "file", "filename", "file_name", "source", "source_file", "source_path", "origin", "path", "file_path", "original_path", "drive_path",
]);

function decoded(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** One part of a path or name, without its folder labels, file ending, copy number or code. */
export const stemOf = (segment: string) =>
  segment
    .trim()
    .toLowerCase()
    .replace(/__c_\d+.*$/, "")
    .replace(/(?:\.(?:md|pdf|html?|json|txt|docx?|png|jpe?g))+$/, "")
    .replace(/[\s-]+/g, "_")
    .replace(STORAGE_PREFIX, "")
    .replace(/^copy_of_/, "")
    .replace(/_?\(\d+\)$/, "")
    .replace(/_[0-9a-f]{8}$/, "");

/** Whole documents hidden by the private list (libraryHides.ts): lower-case codes, and names as `stemOf` gives them, matched exactly. */
export interface HiddenDocuments {
  codes: ReadonlySet<string>;
  names: ReadonlySet<string>;
}

const isBookTitle = (name: string) =>
  BOOK_TITLES.has(name.trim().toLowerCase().replace(/\.(?:md|pdf|html?|txt|docx?)$/, "").replace(/\s+/g, " "));

function namesHidden(value: string, more?: HiddenDocuments): boolean {
  return decoded(value).split(/[/\\]/).some((segment) => {
    // These codes belong to one document each. They join names with underscores, so an underscore is a break.
    if (DOCUMENT_CODES.test(segment.replace(/_/g, " "))) return true;
    if (/depression_algorithms/i.test(segment)) return true; // as broad as the first hold on this document
    if (more && segment.toLowerCase().split(/[^0-9a-z]+/).some((part) => more.codes.has(part))) return true;
    const stem = stemOf(segment);
    // Any ending counts, so "Depression Algorithm v2", "_final" or "(RANZCP)" stays hidden without its code.
    return STEMS.some((name) => stem.startsWith(name)) || more?.names.has(stem) === true;
  });
}

/** True when any identifier, or any identifying metadata field, belongs to one of the hidden documents, or to `more`. */
export function isWithheldChart(identifiers: readonly unknown[], metadata?: Record<string, unknown>, more?: HiddenDocuments): boolean {
  const fields = metadata && typeof metadata === "object"
    ? Object.entries(metadata).filter(([name]) => IDENTITY_FIELDS.has(name.toLowerCase())).map(([, value]) => value)
    : [];
  const names = [...identifiers, ...fields].filter((value): value is string => typeof value === "string");
  if (names.some((value) => namesHidden(value, more))) return true;
  // Titles as plain as "Psychiatry" count only as the whole name, and only when nothing names another stored file.
  return names.some(isBookTitle) && !names.some(namesAFile);
}

/** Every name a passage's own metadata gives its document, for rules that go by a document's code. */
export function identityOf(metadata: Record<string, unknown>): string[] {
  return Object.entries(metadata).flatMap(([name, value]) => (IDENTITY_FIELDS.has(name.toLowerCase()) && typeof value === "string" ? [value] : []));
}

/** Whether an AI Search result says which document it is from. */
export function isNamedChunk(chunk: Record<string, unknown>): boolean {
  const item = (chunk.item && typeof chunk.item === "object" ? chunk.item : {}) as Record<string, unknown>;
  const metadata = item.metadata && typeof item.metadata === "object" ? (item.metadata as Record<string, unknown>) : undefined;
  return [item.key, chunk.filename, metadata?.title, metadata?.doc_id].some((name) => typeof name === "string" && name.trim() !== "");
}

/** The same check for one AI Search result. A passage with no named source can't be checked, so it is hidden too. */
export function isWithheldChunk(chunk: Record<string, unknown>, more?: HiddenDocuments): boolean {
  const item = (chunk.item && typeof chunk.item === "object" ? chunk.item : {}) as Record<string, unknown>;
  const metadata = item.metadata && typeof item.metadata === "object" ? (item.metadata as Record<string, unknown>) : undefined;
  return !isNamedChunk(chunk) || isWithheldChart([item.key, chunk.filename, chunk.id, item.id, metadata?.chunk_id, metadata?.passage_id], metadata, more);
}
