/**
 * Three stored copies of one depression flowchart give wrong clinical steps (josh, 22 Dec 2026: hide them online until
 * corrected). "Depression Algorithms" and "MDD Episode Algorithm" swap Yes and No at the suicide-risk step, and
 * "Depression Algorithm" gives the wrong work-up for an abnormal neurological exam. All were checked against the PDFs.
 *
 * The whole document is hidden, by what identifies it (key, file name, title, path, id) and never by its wording, so both
 * halves of a page the library cut in two are covered and other documents that cite these files are unaffected.
 *
 * Copied from josh-mcp-gateway src/withheldCharts.ts. Keep the two the same, except that here any ending on
 * these names is hidden, and so is a passage with no named source.
 */
const DOCUMENT_CODES = /(?<![0-9a-z])(?:fec425ba4140|0e2b1bbaa72f|1a4acec9fc53|d2dfc4b3|843248a0|4be81a79)(?![0-9a-z])/i;
const STEMS = ["depression_algorithm", "mdd_episode_algorithm"];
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

/** True when any identifier, or any identifying metadata field, belongs to one of the three hidden flowcharts, or to `more`. */
export function isWithheldChart(identifiers: readonly unknown[], metadata?: Record<string, unknown>, more?: HiddenDocuments): boolean {
  const fields = metadata && typeof metadata === "object"
    ? Object.entries(metadata).filter(([name]) => IDENTITY_FIELDS.has(name.toLowerCase())).map(([, value]) => value)
    : [];
  return [...identifiers, ...fields].some((value) => typeof value === "string" && namesHidden(value, more));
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
