import type { Env, ShareLinkRow } from "./types";
import { ensureOpsSchema } from "./opsDb";
import { SHARE_WARNING_FOUND, SHARE_WARNING_SECRET, SHARE_WARNING_UNREAD, documentKind, mayHoldPatientDetails, sharedDocumentWarning, textHoldsSecret } from "./shareCheck";
import { jsonResponse, noticeBlocked } from "./security";

export const MAX_SHARE_BYTES = 5 * 1024 * 1024; // 5 MiB limit
export const SHARE_SECRET_REFUSED = SHARE_WARNING_SECRET;
export const SHARE_DOCUMENT_REFUSED = "Blocked by WA Health / clinical privacy policy: this file may contain patient details";

export class ShareBlockedError extends Error {
  readonly status = 422;
  readonly code = "blocked_clinical_policy";
  constructor(message: string) {
    super(message);
    this.name = "ShareBlockedError";
  }
}
const TOKEN_RE = /^[A-Za-z0-9_-]{12,80}$/;

function generateShareToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function sanitizeFilename(raw: string): string {
  const base = raw.split(/[/\\]/).pop() || "";
  const clean = base.replace(/[^A-Za-z0-9._ -]/g, "_").trim().slice(0, 120);
  if (!clean || clean === "." || clean === "..") {
    throw new Error("filename must be a valid non-empty filename");
  }
  return clean;
}

function decodeBase64Bytes(b64: string): Uint8Array {
  const cleaned = b64.replace(/\s+/g, "");
  if (!cleaned || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned) || cleaned.length % 4 !== 0) {
    throw new Error("content_base64 must be valid base64");
  }
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Every way the bytes may read as text. The marker at the start can be wrong, and Windows tools often write UTF-16
 * or an older one-byte encoding with no marker, so the file is checked in each reading that could be the real one.
 */
function possibleTexts(bytes: Uint8Array): string[] {
  const utf8 = new TextDecoder("utf-8").decode(bytes);
  const texts = [utf8];
  if (utf8.includes("\ufffd")) texts.push(new TextDecoder("windows-1252").decode(bytes));
  const nuls = [0, 0];
  for (let i = 0; i < bytes.length; i++) if (bytes[i] === 0) nuls[i % 2]++;
  // In UTF-16 text about every second byte is NUL: the odd ones in little-endian, the even ones in big-endian.
  const many = bytes.length / 8;
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || nuls[1] > many) texts.push(new TextDecoder("utf-16le").decode(bytes));
  if ((bytes[0] === 0xfe && bytes[1] === 0xff) || nuls[0] > many) texts.push(new TextDecoder("utf-16be").decode(bytes));
  return texts;
}

/** PDF, zip (Word, Excel), old Office and PNG files, told by how they start: the name alone proves nothing. */
function hasBinaryHeader(bytes: Uint8Array): boolean {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 16));
  return /^\s*%PDF-\d\.\d/.test(head) || head.startsWith("PK\x03\x04") || head.startsWith("\xd0\xcf\x11\xe0") || (bytes[0] === 0x89 && head.slice(1, 4) === "PNG");
}

/** Mostly readable characters. A few NULs prove nothing, so they don't count either way. */
function readsAsText(text: string): boolean {
  const chars = text.replaceAll("\0", "");
  const unreadable = chars.match(/[\x01-\x08\x0e-\x1a\x1c-\x1f\x7f-\x9f\ufffd]/g)?.length ?? 0;
  return unreadable <= chars.length * 0.05;
}

function isTextContentType(contentType: string, filename: string): boolean {
  const ct = contentType.toLowerCase();
  if (
    ct.startsWith("text/") ||
    ct.includes("json") ||
    ct.includes("xml") ||
    ct.includes("yaml") ||
    ct.includes("csv") ||
    ct.includes("javascript")
  ) {
    return true;
  }
  return /\.(txt|md|json|csv|ya?ml|html?|xml|log|ts|js|py|ps1)$/i.test(filename);
}

const holdsSecret = textHoldsSecret;

function extractPrintableRuns(bytes: Uint8Array): string {
  const utf8Runs = new TextDecoder("utf-8").decode(bytes).match(/[\x20-\x7e\t\r\n]{8,}/g) ?? [];
  const latin1Runs = new TextDecoder("latin1").decode(bytes).match(/[\x20-\x7e\t\r\n]{8,}/g) ?? [];
  return [...new Set([...utf8Runs, ...latin1Runs])].join("\n");
}

export interface CreateShareInput {
  filename: string;
  content?: string;
  content_base64?: string;
  content_type?: string;
  ttlHours?: number;
}

export async function createShareLink(env: Env, input: CreateShareInput) {
  if (!env.BACKUPS_R2) {
    throw new Error("BACKUPS_R2 binding is not configured");
  }
  const db = await ensureOpsSchema(env);
  if (!db) {
    throw new Error("OPS_DB binding is not configured");
  }

  const rawFilename = typeof input.filename === "string" ? input.filename.trim() : "";
  if (!rawFilename) {
    throw new Error("filename is required");
  }
  const safeFilename = sanitizeFilename(rawFilename);
  if (noticeBlocked(safeFilename, mayHoldPatientDetails)) {
    throw new Error("Blocked by WA Health / clinical privacy policy");
  }
  if (holdsSecret(safeFilename)) throw new Error(SHARE_SECRET_REFUSED);

  const hasText = typeof input.content === "string" && input.content.length > 0;
  const hasB64 = typeof input.content_base64 === "string" && input.content_base64.trim().length > 0;
  if (!hasText && !hasB64) {
    throw new Error("Either content or content_base64 is required");
  }

  const bytes = hasText
    ? new TextEncoder().encode(input.content!)
    : decodeBase64Bytes(input.content_base64!);

  if (bytes.byteLength === 0) {
    throw new Error("Share payload cannot be empty");
  }
  if (bytes.byteLength > MAX_SHARE_BYTES) {
    throw new Error(`Share payload exceeds ${MAX_SHARE_BYTES} byte limit`);
  }

  const rawContentType =
    typeof input.content_type === "string"
      ? input.content_type.replace(/[\r\n]/g, "").trim().slice(0, 120)
      : "";
  const contentType = rawContentType
    ? rawContentType
    : hasText
      ? "text/plain; charset=utf-8"
      : "application/octet-stream";

  const binary = !hasText && hasBinaryHeader(bytes);
  const namedAsText = isTextContentType(contentType, safeFilename);
  const texts = hasText ? [input.content!] : binary && !namedAsText ? [] : possibleTexts(bytes);
  // Text of any stated type or name (a .env file has none) gets both checks. PDF, Word and other binaries don't.
  const isText = hasText || (!binary && (namedAsText || texts.some(readsAsText)));
  // A NUL may split a word (UTF-16) or stand between two, so read it both ways.
  const readings = [...new Set(texts.flatMap((t) => [t.replaceAll("\0", ""), t.replaceAll("\0", " ")]))];
  if (isText || namedAsText) {
    if (readings.some((t) => noticeBlocked(t, mayHoldPatientDetails))) {
      throw new Error("Blocked by WA Health / clinical privacy policy");
    }
  }
  if (isText && readings.some((t) => holdsSecret(t))) {
    throw new Error(SHARE_SECRET_REFUSED);
  }

  // Binary-header spoofs (e.g., PNG header on a .bin file) that are not parsed as PDF/DOCX must still pass printable-run screening.
  if (binary && !documentKind(bytes, safeFilename, contentType)) {
    const printableRuns = extractPrintableRuns(bytes);
    if (printableRuns) {
      if (noticeBlocked(printableRuns, mayHoldPatientDetails)) {
        throw new ShareBlockedError(SHARE_DOCUMENT_REFUSED);
      }
      if (holdsSecret(printableRuns)) {
        throw new ShareBlockedError(SHARE_SECRET_REFUSED);
      }
    }
  }

  const rawTtl =
    typeof input.ttlHours === "number" && Number.isFinite(input.ttlHours) ? input.ttlHours : 24;
  if (rawTtl < 1 || rawTtl > 72) {
    throw new Error("ttlHours must be between 1 and 72");
  }

  let warning: string | null;
  try {
    warning = await sharedDocumentWarning(env, bytes, safeFilename, contentType);
  } catch {
    warning = SHARE_WARNING_UNREAD;
  }
  if (warning) {
    throw new ShareBlockedError(warning === SHARE_WARNING_FOUND ? SHARE_DOCUMENT_REFUSED : warning);
  }

  const token = generateShareToken();
  const r2Key = `shares/${token}/${safeFilename}`;
  const createdAt = new Date();
  const expiresAt = new Date(createdAt.getTime() + rawTtl * 3600 * 1000);

  await env.BACKUPS_R2.put(r2Key, bytes, {
    httpMetadata: { contentType },
  });

  try {
    await db
      .prepare(
        `INSERT INTO share_links (token, r2_key, filename, content_type, size_bytes, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        token,
        r2Key,
        safeFilename,
        contentType,
        bytes.byteLength,
        createdAt.toISOString(),
        expiresAt.toISOString(),
      )
      .run();
  } catch (err) {
    if (typeof env.BACKUPS_R2.delete === "function") {
      await env.BACKUPS_R2.delete(r2Key).catch(() => {});
    }
    throw err;
  }

  return {
    ok: true,
    token,
    url: `https://edge.joshsimpson.me/s/${token}`,
    filename: safeFilename,
    contentType,
    sizeBytes: bytes.byteLength,
    ttlHours: rawTtl,
    createdAt: createdAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
  };
}

const SHARE_EXPIRY_ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2}))$/;

function parseShareExpiryMs(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = SHARE_EXPIRY_ISO_RE.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const ms = match[7] ? Number(match[7].padEnd(3, "0")) : 0;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  const utcWallMs = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  const check = new Date(utcWallMs);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second ||
    check.getUTCMilliseconds() !== ms
  ) {
    return null;
  }
  let offsetMs = 0;
  if (match[8] !== "Z") {
    const offHours = Number(match[10]);
    const offMinutes = Number(match[11]);
    const sign = match[9] === "+" ? 1 : -1;
    const signedOffsetMinutes = sign * (offHours * 60 + offMinutes);
    if (offMinutes > 59 || signedOffsetMinutes < -720 || signedOffsetMinutes > 840) {
      return null;
    }
    offsetMs = signedOffsetMinutes * 60_000;
  }
  const epochMs = utcWallMs - offsetMs;
  return Number.isFinite(epochMs) ? epochMs : null;
}

export async function servePublicShare(env: Env, token: string): Promise<Response> {
  if (!TOKEN_RE.test(token)) {
    return jsonResponse({ error: "not_found" }, 404);
  }
  if (!env.BACKUPS_R2) {
    return jsonResponse({ error: "r2_unavailable" }, 503);
  }
  const db = await ensureOpsSchema(env);
  if (!db) {
    return jsonResponse({ error: "ops_db_unavailable" }, 503);
  }

  const row = await db
    .prepare("SELECT * FROM share_links WHERE token = ?")
    .bind(token)
    .first<ShareLinkRow>();

  if (!row) {
    return jsonResponse({ error: "not_found" }, 404);
  }

  const expiresAtMs = parseShareExpiryMs(row.expires_at);
  const corruptExpiry = expiresAtMs === null;
  const expired = expiresAtMs !== null && Date.now() >= expiresAtMs;
  if (row.revoked_at || corruptExpiry || expired) {
    if (expired && typeof env.BACKUPS_R2.delete === "function") {
      await env.BACKUPS_R2.delete(row.r2_key).catch(() => {});
    }
    const detail = row.revoked_at
      ? "Share link was revoked"
      : corruptExpiry
        ? "Share link metadata is invalid"
        : "Share link expired";
    return jsonResponse({ error: "share_gone", detail }, 410);
  }

  const obj = await env.BACKUPS_R2.get(row.r2_key);
  if (!obj) {
    return jsonResponse({ error: "share_gone", detail: "Share object is no longer available" }, 410);
  }

  await db.prepare("UPDATE share_links SET downloads = downloads + 1 WHERE token = ?").bind(token).run();

  const headerFilename = row.filename.replace(/["\\\r\n]/g, "_");
  const safeContentType =
    (row.content_type || "").replace(/[\r\n]/g, "").trim() || "application/octet-stream";
  return new Response(obj.body, {
    status: 200,
    headers: {
      "content-type": safeContentType,
      "content-disposition": `attachment; filename="${headerFilename}"`,
      "cache-control": "no-store, no-cache, must-revalidate",
      pragma: "no-cache",
      "x-content-type-options": "nosniff",
    },
  });
}

export async function revokeShareLink(
  env: Env,
  token: string,
): Promise<{ ok: boolean; revoked: boolean; token: string }> {
  if (!TOKEN_RE.test(token)) {
    throw new Error("Invalid share token");
  }
  const db = await ensureOpsSchema(env);
  if (!db) {
    throw new Error("OPS_DB binding is not configured");
  }

  const row = await db
    .prepare("SELECT * FROM share_links WHERE token = ?")
    .bind(token)
    .first<ShareLinkRow>();

  if (!row) {
    return { ok: false, revoked: false, token };
  }

  if (env.BACKUPS_R2) {
    await env.BACKUPS_R2.delete(row.r2_key).catch(() => {});
  }
  const now = new Date().toISOString();
  await db
    .prepare("UPDATE share_links SET revoked_at = COALESCE(revoked_at, ?) WHERE token = ?")
    .bind(now, token)
    .run();

  return { ok: true, revoked: true, token };
}
