/**
 * Patient-detail check for PDF and Word files shared by hub link. When patient details are found, shares.ts refuses to
 * make the link. A file that cannot be read in full, or that has pictures, is also refused. The warning is fixed wording, never text from the file.
 * Word files are unzipped here, headers, footers and comments included. PDFs are read by Cloudflare's own converter
 * (env.AI.toMarkdown, free for PDFs). Pictures are never read, so a file that has any says so. Two gaps stay silent:
 * tiny pictures drawn inside a PDF page's own code, and comments added to a PDF.
 */
import type { Env } from "./types";
import { checkCorePatientData, strictStoreSendPatientData } from "./security";
import { lightCheckAlways } from "./vendor/light/cloud-entry.mjs";

export const SHARE_WARNING_FOUND =
  "This file may contain patient details, so no link was made. Check the file, take them out, then share it again.";
export const SHARE_WARNING_SECRET =
  "Blocked: this file looks like it holds a password, key or token";
export const SHARE_WARNING_UNREAD =
  "Some or all of this file couldn't be read, so it wasn't fully checked for patient details. No link was made.";
export const SHARE_WARNING_PICTURES =
  "This file has pictures or embedded items, which aren't checked for patient details. No problem was found in its text. No link was made.";

const READ_TIMEOUT_MS = 15_000;
/** Text beyond this is not checked, and the file counts as partly unread. */
const MAX_TEXT = 400_000;
const MAX_XML_BYTES = 4 * 1024 * 1024;
const MAX_PARTS = 200;
const MAX_ZIP_ENTRIES = 2000;
const WORD_PART = /^(word\/(glossary\/)?(document|header|footer|footnotes|endnotes|comments|commentsIds|commentsExtended|people|numbering)\d*|docProps\/(core|app|custom)|customXml\/item\d+)\.xml$/i;
/** Everything else in a Word file that can hold content but isn't read. */
const WORD_UNREAD = /^(word\/)?(glossary\/)?(media|embeddings|charts|diagrams|graphics|activeX)\/.|afchunk/i;

type Kind = "pdf" | "docx" | "doc";
interface ReadText { text: string; complete: boolean; pictures: boolean }

export function documentKind(bytes: Uint8Array, filename: string, contentType: string): Kind | null {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 1024));
  const type = contentType.toLowerCase();
  if (head.includes("%PDF-") || /\.pdf$/i.test(filename) || type.includes("application/pdf")) return "pdf";
  const isZip = head.startsWith("PK\x03\x04");
  if (/\.(docx|docm|dotx|dotm)$/i.test(filename) || type.includes("wordprocessingml") || type.includes("ms-word.")) return "docx";
  if (/\.(doc|dot)$/i.test(filename) || type.includes("application/msword")) return "doc";
  // Old and password-locked Word files share one container; its entry names are UTF-16.
  if (head.startsWith("\xd0\xcf\x11\xe0") && /W\0o\0r\0d\0D\0o\0c\0u\0m\0e\0n\0t|E\0n\0c\0r\0y\0p\0t\0e\0d\0P\0a\0c\0k\0a\0g\0e/.test(new TextDecoder("latin1").decode(bytes))) return "doc";
  // A Word file under another name: its parts are listed by name in the directory at the end.
  if (isZip && /(?<![A-Za-z0-9_-])word[/\\]+(?:\.[/\\]+)*document/i.test(new TextDecoder("latin1").decode(bytes))) return "docx";
  return null;
}

function normalizeZipEntryName(raw: string): string {
  if (raw.includes("\0")) throw new Error("bad_zip");
  const clean: string[] = [];
  for (const part of raw.replace(/\\/g, "/").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") throw new Error("bad_zip");
    clean.push(part);
  }
  return clean.join("/");
}

/** Word files in the shared-zip format: list the entries from the central directory at the end of the file. */
function zipEntries(bytes: Uint8Array): { name: string; locked: boolean; method: number; size: number; fullSize: number; offset: number }[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = bytes.length - 22;
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error("not_a_zip");
  const count = view.getUint16(end + 10, true);
  if (count > MAX_ZIP_ENTRIES) throw new Error("too_many_entries");
  const entries = [];
  let at = view.getUint32(end + 16, true);
  for (let i = count; i > 0; i--) {
    if (at + 46 > end || view.getUint32(at, true) !== 0x02014b50) throw new Error("bad_zip");
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    const next = at + 46 + nameLength + extraLength + commentLength;
    if (at + 46 + nameLength > end || next > end) throw new Error("bad_zip");
    entries.push({
      name: normalizeZipEntryName(new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength))),
      locked: (view.getUint16(at + 8, true) & 1) === 1,
      method: view.getUint16(at + 10, true),
      size: view.getUint32(at + 20, true),
      fullSize: view.getUint32(at + 24, true),
      offset: view.getUint32(at + 42, true),
    });
    at = next;
  }
  return entries;
}

async function inflate(data: Uint8Array, limit: number): Promise<Uint8Array> {
  const reader = new Response(data as BodyInit).body!.pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      throw new Error("too_large");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/** Word splits one word across several tags, so tags vanish and only real breaks become spaces. */
function wordXmlToText(xml: string): string {
  const attrs: string[] = [];
  for (const m of xml.matchAll(/\b(?:w15:author|w:author|w:initials)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    const val = (m[1] ?? m[2] ?? "").trim();
    if (val) attrs.push(val);
  }
  const body = xml
    .replace(/<\/w:p>|<w:(?:br|cr)\b[^<>]*>/g, "\n")
    .replace(/<\/(?!w:)[^<>]*>/g, " ") // document properties: one per tag
    .replace(/<\/w:tc>|<w:p?tab\b[^<>]*>/g, " ")
    .replace(/<[^<>]*>/g, "");
  return (attrs.length ? `${body}\n${attrs.join("\n")}` : body)
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (_, n: string) => {
      const code = /^x/i.test(n) ? parseInt(n.slice(1), 16) : Number(n);
      return code <= 0x10ffff ? String.fromCodePoint(code) : " ";
    })
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}

async function readWord(bytes: Uint8Array): Promise<ReadText> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entries = zipEntries(bytes);
  const parts = entries.filter((e) => WORD_PART.test(e.name));
  if (!parts.some((e) => /^word\/document/i.test(e.name))) throw new Error("no_document");
  if (parts.length > MAX_PARTS || parts.some((e) => e.locked)) throw new Error("unreadable");
  let left = MAX_XML_BYTES;
  const texts: string[] = [];
  let inserted = false; // another document inside this one, under any file name
  for (const { method, size, fullSize, offset } of parts) {
    if (view.getUint32(offset, true) !== 0x04034b50) throw new Error("bad_zip");
    if ((view.getUint16(offset + 6, true) & 1) === 1) throw new Error("unreadable");
    const start = offset + 30 + view.getUint16(offset + 26, true) + view.getUint16(offset + 28, true);
    if (start + size > bytes.byteLength) throw new Error("bad_zip");
    const data = bytes.subarray(start, start + size);
    if (method !== 0 && method !== 8) throw new Error("unsupported_zip");
    const xml = method === 0 ? data : await inflate(data, left);
    if (xml.byteLength !== fullSize) throw new Error("bad_zip");
    left -= xml.byteLength;
    if (left < 0) throw new Error("too_large");
    const decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(xml);
    if (decoded.includes("\0")) throw new Error("unreadable"); // UTF-16
    inserted ||= /<(?:[A-Za-z0-9_-]+:)?altChunk\b/i.test(decoded);
    texts.push(wordXmlToText(decoded));
  }
  return {
    text: texts.join("\n"),
    complete: true,
    pictures: inserted || entries.some((e) => WORD_UNREAD.test(e.name)),
  };
}

function decodePdfHexNames(raw: string): string {
  return raw.replace(/\/[^\s/<>\[\]()%]+/g, (tok) =>
    tok.includes("#")
      ? tok.replace(/#([0-9a-f]{2})/gi, (_m, hex: string) => {
          const code = Number.parseInt(hex, 16);
          return code >= 0x20 && code <= 0x7e ? String.fromCharCode(code) : _m;
        })
      : tok,
  );
}

const PDF_PICTURES_RE = /\/Subtype\s*\/Image\b|\/ImageMask\s+true\b|\/EmbeddedFiles?\b|\/EF(?:\s*<<|\s+\d+\s+\d+\s+R\b)/;

async function readPdf(env: Env, bytes: Uint8Array): Promise<ReadText> {
  if (!env.AI) throw new Error("no_reader");
  // A fixed name: the converter repeats it in its output, and the real one is checked separately.
  const result = await env.AI.toMarkdown(
    { name: "document.pdf", blob: new Blob([bytes as Uint8Array<ArrayBuffer>], { type: "application/pdf" }) },
    { conversionOptions: { pdf: { metadata: true, images: { convert: false } } } },
  );
  if (!result || result.format !== "markdown" || typeof result.data !== "string") throw new Error("unreadable");
  const [front, ...pages] = result.data.split(/^### Page \d+[ \t]*$/m); // front: title, author and so on
  const rawLatin1 = new TextDecoder("latin1").decode(bytes);
  return {
    text: [front, ...pages].join("\n"),
    // Typed-in form answers and portfolio files aren't in the converted text.
    complete: !/^- Is(?:AcroForm|XFA|Collection)Present=true/m.test(front) && pages.length > 0 && pages.every((page) => /[\p{L}\p{N}]/u.test(page)),
    // The labels of pictures and attached files are never compressed, so they can be found in the raw file (including #XX hex-escaped PDF names).
    pictures: PDF_PICTURES_RE.test(rawLatin1) || PDF_PICTURES_RE.test(decodePdfHexNames(rawLatin1)),
  };
}

const NAME_THEN_DOB_RE = /(?<![A-Za-z])[A-Z][A-Za-z'\u2019-]{1,40},?[ ]{1,4}[A-Z][A-Za-z'\u2019-]{1,40}[\s,;:()|-]{0,8}(?:DOB|D\.O\.B\.?|[Dd]ate [Oo]f [Bb]irth|[Bb]orn(?: on)?)[\s:|()-]{0,8}(?:\d{1,2}[\/. -]\d{1,2}[\/. -]\d{2,4}|\d{4}-\d\d-\d\d|\d{1,2}(?:st|nd|rd|th)? [A-Z][a-z]{2,8} \d{4})/;

/** Bold, code, HTML tags and entities can hide a match, so the text is read with and without them. */
const plainReadings = (text: string) => {
  const unmarked = (t: string) => t.replace(/[*_#|`~\\>]+/g, " ").replace(/[ \t]+/g, " ");
  const bare = text.replace(/<\/?[A-Za-z][^<>\n]{0,300}>/g, " ").replace(/&(?:nbsp|#160|#xa0);/gi, " ").replace(/&(?:colon|#58|#x3a);/gi, ":");
  // Names or dates can sit inside angle brackets that aren't HTML, or beside ones that are.
  const opened = text.replace(/<\/?(?:a|b|i|u|p|br|div|span|strong|em|mark|code|pre|t[dhr]|table|li|ul|ol|h[1-6])(?=[\s>\/])[^<>\n]{0,300}>/gi, " ").replace(/</g, " ");
  return [text, unmarked(text), bare, unmarked(bare), bare.replace(/[*_`~\\]+/g, ""), unmarked(opened)];
};

/** Public share links keep the strict check and still refuse (Josh, 1 Jan 2027), whatever the off switch says. */
export const mayHoldPatientDetails = (text: string): boolean =>
  plainReadings(text).some((t) => strictStoreSendPatientData(t).blocked || NAME_THEN_DOB_RE.test(t) || lightCheckAlways(t).blocked);

export const textHoldsSecret = (text: string): boolean => {
  try {
    return checkCorePatientData(text).reasons.includes("secret");
  } catch {
    return true;
  }
};

const mayHoldSecret = (text: string) =>
  textHoldsSecret(text) || textHoldsSecret(text.replace(/[*_#|`\\>]+/g, " ").replace(/[ \t]+/g, " "));

/** Control characters that real text never holds and that pictures, zips and Office files always do. */
const NOT_TEXT_RE = /[\x00-\x08\x0e-\x1a\x1c-\x1f\x7f-\x9f\ufffd]/;

/** True only when every byte reads as text. Told by the bytes: the name and stated type prove nothing. */
export function isPlainText(bytes: Uint8Array): boolean {
  const reads = (encoding: string) => {
    try { return !NOT_TEXT_RE.test(new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(bytes)); } catch { return false; }
  };
  return reads("utf-8") || reads("windows-1252") || reads("utf-16le") && utf16Like(bytes, 1) || reads("utf-16be") && utf16Like(bytes, 0);
}

/** UTF-16 says so at the start, or has a NUL in about every second byte. Without this, other bytes can pass as Chinese. */
function utf16Like(bytes: Uint8Array, nulSide: 0 | 1): boolean {
  if (nulSide ? bytes[0] === 0xff && bytes[1] === 0xfe : bytes[0] === 0xfe && bytes[1] === 0xff) return true;
  let nuls = 0;
  for (let i = nulSide; i < bytes.length; i += 2) if (bytes[i] === 0) nuls++;
  return nuls > bytes.length / 8;
}

/** Pictures and documents can be written out as letters (base64) inside a text file. Small icons fit under the limits. */
const MAX_ENCODED = 8_000;
const MAX_ENCODED_PICTURES = 24_000; // all the small ones in a file together
const ENCODED_RUN_RE = /[A-Za-z0-9+/_-]{60,}/g;
/** What mail, scripts, JSON and indented files put between two lines of one encoded file. */
const SAME_RUN_RE = /^(?:[\s"'`,+=\\]|\\[rnt])*$/;
const MAX_GAP = 200;
const FONT_RE = /data:(?:font\/|application\/(?:x-)?font|application\/vnd\.ms-fontobject)[^,"'()\s]{0,80},[A-Za-z0-9+/=]+/gi;
const PICTURE_RE = /data:image\/[^,"'()\s]{0,80};base64,([A-Za-z0-9+/_-]+)/gi;
/** Real encoded content must follow, because chart libraries and guides only mention these words. */
const ENCODED_DOCUMENT_RE = /data:(?!image\/)[^,"'()\s]{0,120};base64,[A-Za-z0-9+/_-]{40}/i;
const ENCODED_MAIL_RE = /(?:^|\\n)content-transfer-encoding:[ \t]*(?:base64|x-uuencode)[^]{0,500}?[A-Za-z0-9+/]{20}/im;
/** How a zip or Office file, a PDF, an old Office file and a gzip begin in base64, perhaps after a written-out \\n. */
const ENCODED_START_RE = /^n?(?:UEsDB|JVBERi0|0M8R4KGx|H4sI)/;
/** Rich text: formatting codes can split a word or a number, and pictures sit inside as hex. */
const RICH_TEXT_RE = /^\s*\{\\rtf/;

/** True when a text file carries another file that nobody here opens. */
export function holdsEncodedFile(bytes: Uint8Array): boolean {
  const encoding = utf16Like(bytes, 1) ? "utf-16le" : utf16Like(bytes, 0) ? "utf-16be" : "utf-8";
  const text = new TextDecoder(encoding).decode(bytes)
    // JSON, web pages and addresses write + and / in other ways, which would break one run into many.
    .replace(/\\\/|\\u002f|&#47;|&#x2f;|%2f/gi, "/").replace(/\\u002b|&#43;|&#x2b;|%2b/gi, "+")
    .replace(FONT_RE, " ");
  if (RICH_TEXT_RE.test(text) || ENCODED_DOCUMENT_RE.test(text) || ENCODED_MAIL_RE.test(text)) return true;
  let pictures = 0;
  for (const m of text.matchAll(PICTURE_RE)) pictures += m[1].length;
  if (pictures > MAX_ENCODED_PICTURES) return true;
  let length = 0;
  let end = -1;
  for (const { 0: run, index } of text.matchAll(ENCODED_RUN_RE)) {
    if (ENCODED_START_RE.test(run)) return true;
    // Dashed lines, file paths and checksums aren't files.
    if (!/[0-9]/.test(run) || !/[A-Za-z]/.test(run) || /^[0-9a-f]{60,128}$/i.test(run)) continue;
    const joined = end >= 0 && (index - end <= 8 || index - end <= MAX_GAP && SAME_RUN_RE.test(text.slice(end, index)));
    length = joined ? length + run.length : run.length;
    if (length > MAX_ENCODED) return true;
    end = index + run.length;
  }
  return false;
}

/** The reason to refuse a share link, or null. Never throws. */
export async function sharedDocumentWarning(
  env: Env, bytes: Uint8Array, filename: string, contentType: string, timeoutMs = READ_TIMEOUT_MS,
): Promise<string | null> {
  let timer: number | null = null;
  try {
    const kind = documentKind(bytes, filename, contentType);
    // Excel, PowerPoint, pictures, zips and anything else nobody reads here are refused; shares.ts checks plain text itself.
    if (!kind) {
      if (!isPlainText(bytes)) return SHARE_WARNING_UNREAD;
      return holdsEncodedFile(bytes) ? SHARE_WARNING_PICTURES : null;
    }
    if (kind === "doc") return SHARE_WARNING_UNREAD;
    const { text, complete, pictures } = await Promise.race([
      kind === "pdf" ? readPdf(env, bytes) : readWord(bytes),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), timeoutMs) as unknown as number; }),
    ]);
    const checked = text.slice(0, MAX_TEXT);
    if (mayHoldPatientDetails(checked)) return SHARE_WARNING_FOUND;
    if (mayHoldSecret(checked)) return SHARE_WARNING_SECRET;
    if (!complete || text.length > MAX_TEXT || !text.trim()) return SHARE_WARNING_UNREAD;
    return pictures ? SHARE_WARNING_PICTURES : null;
  } catch {
    return SHARE_WARNING_UNREAD;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}
