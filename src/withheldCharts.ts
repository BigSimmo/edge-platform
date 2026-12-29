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
const CANONICAL_FULL_TITLES: readonly string[] = [
  "stahl's essential psychopharmacology prescriber's guide",
  "stahl's prescriber's guide",
  "prescriber's guide",
  "the maudsley prescribing guidelines in psychiatry",
  "maudsley prescribing guidelines in psychiatry",
  "the maudsley prescribing guidelines",
  "maudsley prescribing guidelines",
];
const BOOK_TITLES: ReadonlySet<string> = new Set([
  ...MIXED_BOOKS.map(([, , title]) => title),
  ...CANONICAL_FULL_TITLES,
]);
/** A random id (UUID), which starts with eight hex characters like a stored file code. */
const RANDOM_ID = /(?<![0-9a-z])[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![0-9a-z])/gi;
/**
 * A stored file's code in a filename or storage path shape (never a UUID prefix or bare/unknown chunk ID),
 * excluding the code inside a book's own title ("91fffc7e").
 */
const NAMES_A_FILE =
  /(?:^|[/\\])(?:[a-z_]*library_+)?(?:b[123]_+)?(?!91fffc7e)[0-9a-f]{12}__(?!c_\d+(?:$|[^0-9a-z]))|_(?!91fffc7e)(?!20[0-3]\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])(?:__c_\d+|\.|[/\\]|$))[0-9a-f]{8}(?=(?:__c_\d+|\.(?:md|pdf|html?|json|txt|docx?|csv|png|jpe?g)(?:$|[/\\])|[/\\]|$))/i;
export const namesAFile = (name: unknown): boolean =>
  typeof name === "string" && NAMES_A_FILE.test(decoded(name).replace(RANDOM_ID, " "));
/** The codes of every hidden document, for matching inside a longer name. */
export const HIDDEN_CODES = [
  "fec425ba4140", "0e2b1bbaa72f", "1a4acec9fc53", "d2dfc4b3", "843248a0", "4be81a79", "f87d72d7201e", "59573548", "4169cf3fa2e1", "82e689bf",
  ...MIXED_BOOKS.flatMap(([upload, file]) => [upload, file]),
].join("|");
/** Full list of hidden book & depression-chart origin identifiers for search exclusion filters. */
export const HIDDEN_BOOK_ORIGINS: readonly string[] = [
  "Depression_Algorithms_d2dfc4b3",
  "Depression_Algorithm_843248a0",
  "MDD_Episode_Algorithm_4be81a79",
  "Stahls_59573548",
  "Cambridge_82e689bf",
  "Maudsley_3825450d",
  "Medication_Factbook_e8d5a816",
  "DSM-5_8408913d",
  "Psychiatry_2b95ce70",
  ...MIXED_BOOKS.flatMap(([upload, file]) => [upload, file]),
];
const DOCUMENT_CODES = new RegExp(`(?<![0-9a-z])(?:${HIDDEN_CODES})(?![0-9a-z])`, "i");
const STEMS = ["depression_algorithm", "mdd_episode_algorithm", "stahls", "prescriber_s", "prescriber_’_s", "prescriber's", "prescriber’s", "cambridge"];
const STORAGE_PREFIX = /^(?:\d{4}_?\d{2}_?\d{2}_+)?(?:(?:[a-z_]*library_+)?(?:b[123]_+|[0-9a-f]{12}_+)?)/;
/** Metadata that names the document itself. Links, citations and descriptions name other documents. */
const IDENTITY_FIELDS: ReadonlySet<string> = new Set([
  "key", "r2_key", "source_key", "id", "item_id", "doc_id", "document_id", "slug", "name", "title", "document_title",
  "file", "filename", "file_name", "source", "source_file", "source_path", "origin", "path", "file_path", "original_path", "drive_path",
]);
/** Canonical stored-file location fields whose non-UUID file code can distinguish a different stored document from a plain book title. */
const FILE_PROVENANCE_FIELDS: ReadonlySet<string> = new Set([
  "key", "r2_key", "source_key", "file", "filename", "file_name", "source_file", "source_path", "path", "file_path", "original_path", "drive_path",
]);

function hexByte(value: string, offset: number): number {
  return parseInt(value.slice(offset + 1, offset + 3), 16);
}

/**
 * Decodes valid RFC 3629 UTF-8 sequences inside a contiguous `%XX` run while keeping malformed,
 * overlong, surrogate, out-of-range, or truncated bytes literal (never stripping them, so
 * malformed provenance keys cannot collapse into a `namesAFile` match).
 */
function decodeValidUtf8Run(run: string): string {
  const len = run.length;
  let out = "";
  let i = 0;
  while (i < len) {
    const b0 = hexByte(run, i);
    if (b0 <= 0x7f) {
      out += String.fromCharCode(b0);
      i += 3;
      continue;
    }
    if (b0 >= 0xc2 && b0 <= 0xdf && i + 6 <= len) {
      const b1 = hexByte(run, i + 3);
      if ((b1 & 0xc0) === 0x80) {
        out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
        i += 6;
        continue;
      }
    } else if (b0 >= 0xe0 && b0 <= 0xef && i + 9 <= len) {
      const b1 = hexByte(run, i + 3);
      const b2 = hexByte(run, i + 6);
      if ((b1 & 0xc0) === 0x80 && (b2 & 0xc0) === 0x80 && (b0 !== 0xe0 || b1 >= 0xa0) && (b0 !== 0xed || b1 <= 0x9f)) {
        out += String.fromCharCode(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
        i += 9;
        continue;
      }
    } else if (b0 >= 0xf0 && b0 <= 0xf4 && i + 12 <= len) {
      const b1 = hexByte(run, i + 3);
      const b2 = hexByte(run, i + 6);
      const b3 = hexByte(run, i + 9);
      if (
        (b1 & 0xc0) === 0x80 &&
        (b2 & 0xc0) === 0x80 &&
        (b3 & 0xc0) === 0x80 &&
        (b0 !== 0xf0 || b1 >= 0x90) &&
        (b0 !== 0xf4 || b1 <= 0x8f)
      ) {
        out += String.fromCodePoint(((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f));
        i += 12;
        continue;
      }
    }
    out += run.slice(i, i + 3);
    i += 3;
  }
  return out;
}

function decodeOnce(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    // Decode valid percent-encoded runs even when a stray literal "%" or invalid byte appears elsewhere.
    return value.replace(/(?:%[0-9a-fA-F]{2})+/g, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return decodeValidUtf8Run(run);
      }
    });
  }
}

function decoded(value: string): string {
  let current = value;
  for (let pass = 0; pass < 3 && current.includes("%"); pass += 1) {
    const next = decodeOnce(current);
    if (next === current) break;
    current = next;
  }
  return current;
}

const WS_CHAR = /\s/;
const STEM_EXT_END = /\.(?:md|pdf|html?|json|txt|docx?|png|jpe?g)$/;
const BOOK_EXT_END = /\.(?:md|pdf|html?|json|txt|docx?)$/;
const PAREN_ED_END = /^\(\s*\d+(?:st|nd|rd|th)?\s+ed(?:ition|\.)?\s*\)$/;
const COMMA_ED_END = /^,\s*\d+(?:st|nd|rd|th)?\s+ed(?:ition|\.)?$/;

function trimDotsSpacesEnd(value: string, end = value.length): number {
  while (end > 0) {
    const ch = value.charCodeAt(end - 1);
    if (ch === 46 || ch === 32 || WS_CHAR.test(value[end - 1])) {
      end -= 1;
    } else {
      break;
    }
  }
  return end;
}

function trimSpacesEnd(value: string, end: number): number {
  while (end > 0) {
    const ch = value.charCodeAt(end - 1);
    if (ch === 32 || WS_CHAR.test(value[end - 1])) {
      end -= 1;
    } else {
      break;
    }
  }
  return end;
}

function stripExtensionsEnd(value: string, end: number, extRe: RegExp, trimSpacesBetween: boolean): number {
  while (end > 0) {
    const tail = value.slice(Math.max(0, end - 8), end);
    const match = extRe.exec(tail);
    if (!match) break;
    end -= match[0].length;
    if (trimSpacesBetween) end = trimSpacesEnd(value, end);
  }
  return end;
}

function stripBookEditionsEnd(value: string, end: number): number {
  while (end > 0) {
    const ch = value.charCodeAt(end - 1);
    const winStart = Math.max(0, end - 64);
    const tail = value.slice(winStart, end);
    let idx = -1;
    let matched = false;
    if (ch === 41 /* ")" */) {
      idx = tail.lastIndexOf("(");
      matched = idx >= 0 && PAREN_ED_END.test(tail.slice(idx));
    } else if (ch === 100 /* "d" */ || ch === 110 /* "n" */ || ch === 46 /* "." */) {
      idx = tail.lastIndexOf(",");
      matched = idx >= 0 && COMMA_ED_END.test(tail.slice(idx));
    }
    if (!matched) break;
    end = trimSpacesEnd(value, winStart + idx);
  }
  return end;
}

function stripBookSuffixes(value: string): string {
  let end = trimDotsSpacesEnd(value);
  end = stripExtensionsEnd(value, end, BOOK_EXT_END, true);
  end = trimDotsSpacesEnd(value, end);
  end = stripBookEditionsEnd(value, end);
  end = trimDotsSpacesEnd(value, end);
  return end === value.length ? value : value.slice(0, end);
}

function stripStemExtensions(value: string): string {
  const end = stripExtensionsEnd(value, value.length, STEM_EXT_END, false);
  return end === value.length ? value : value.slice(0, end);
}

/** Linear copy-suffix strip; also closes embedded line-terminator bypasses left by `/__c_\d+.*$/`. */
function stripCopySuffix(value: string): string {
  const match = /__c_\d+/.exec(value);
  return match ? value.slice(0, match.index) : value;
}

/** One part of a path or name, without its folder labels, file ending, copy number or code. */
export const stemOf = (segment: string) =>
  stripStemExtensions(stripCopySuffix(segment.trim().toLowerCase()))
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

const isBookTitlePart = (part: string) =>
  BOOK_TITLES.has(
    stripBookSuffixes(
      part
        .normalize("NFD")
        .replace(/\p{M}+/gu, "")
        .trim()
        .toLowerCase()
        .replace(/[’‘ʼ]/g, "'")
        .replace(/\s+/g, " "),
    ),
  );

const isBookTitle = (name: string) => {
  const full = decoded(name);
  if (isBookTitlePart(full)) return true;
  const parts = full.split(/[/\\]/).filter((part) => part.trim() !== "");
  if (parts.length <= 1) return false;
  return isBookTitlePart(parts[parts.length - 1]);
};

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

function checkWithheldChart(
  denyIdentifiers: readonly unknown[],
  provenanceIdentifiers: readonly unknown[],
  metadata?: Record<string, unknown>,
  more?: HiddenDocuments,
): boolean {
  const entries = metadata && typeof metadata === "object" ? Object.entries(metadata) : [];
  const identityFields = entries.filter(([name]) => IDENTITY_FIELDS.has(name.toLowerCase())).map(([, value]) => value);
  const provenanceFields = entries.filter(([name]) => FILE_PROVENANCE_FIELDS.has(name.toLowerCase())).map(([, value]) => value);
  const names = [...denyIdentifiers, ...identityFields].filter((value): value is string => typeof value === "string");
  if (names.some((value) => namesHidden(value, more))) return true;
  // Titles as plain as "Psychiatry" count only as the whole name, and only when a canonical stored-file identifier carries another non-UUID file code.
  const provenance = [...provenanceIdentifiers, ...provenanceFields].filter((value): value is string => typeof value === "string");
  return names.some(isBookTitle) && !provenance.some(namesAFile);
}

/** True when any identifier, or any identifying metadata field, belongs to one of the hidden documents, or to `more`. */
export function isWithheldChart(identifiers: readonly unknown[], metadata?: Record<string, unknown>, more?: HiddenDocuments): boolean {
  return checkWithheldChart(identifiers, identifiers, metadata, more);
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
  return (
    !isNamedChunk(chunk) ||
    checkWithheldChart(
      [item.key, chunk.filename, chunk.id, item.id, metadata?.chunk_id, metadata?.passage_id],
      [item.key, chunk.filename],
      metadata,
      more,
    )
  );
}
