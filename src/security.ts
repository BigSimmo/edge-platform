import sensitivePatterns from "./vendor/sensitive-patterns.json" with { type: "json" };
import {
  checkObjectCoreContent,
  CORE_REASONS,
  type PatientFilterPolicySpec,
} from "./vendor/patient-filter.mjs";
import { lightText } from "./vendor/light/light-filter.mjs";
import type {
  Env,
  JobPayload,
  PcMailCommand,
  PcMailCommandName,
  PcMailSnoozeWhen,
} from "./types";

const SENSITIVE_PATTERNS: Array<[RegExp, string]> = [
  [/pcp_[A-Za-z0-9_-]{10,}/g, "pcp_[REDACTED]"],
  [/sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}/g, "sk-[REDACTED]"],
  [/gh[pousr]_[A-Za-z0-9]{20,}/g, "gh_[REDACTED]"],
  [/github_pat_[A-Za-z0-9_]{20,}/g, "github_pat_[REDACTED]"],
  [/AIza[0-9A-Za-z_-]{30,}/g, "AIza[REDACTED]"],
  [/(Bearer\s+)[A-Za-z0-9._-]{16,}/gi, "$1[REDACTED]"],
  [/([?&](?:api_?key|token|secret|password|key)=)[^&\s]+/gi, "$1[REDACTED]"],
];

/** Keys and tokens only. For comparing a stored value with itself, where hiding more would void a harmless row. */
export function redactKeyPatterns(input: string): string {
  let out = input || "";
  for (const [pattern, replacement] of SENSITIVE_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** The lighter patient filter (Josh, 1 Jan 2027): also hides labelled patient numbers, Medicare numbers and passwords. Everything else passes. */
export function redactSecrets(input: string): string {
  const out = redactKeyPatterns(input);
  return typeof out === "string" ? lightText(out) : out;
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) {
    // Still burn constant work on ab to avoid empty-length early return timing leaks
    let diff = 1;
    for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ ab[i];
    return diff === 0 && false;
  }
  let diff = 0;
  for (let i = 0; i < ab.length; i++) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}

export function jsonResponse(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

export function requireBearerAuth(
  request: Request,
  expectedToken: string | undefined,
  additionalToken?: string,
): Response | null {
  const token = (expectedToken || "").trim();
  // Optional rotation grace token (EDGE_HUB_TOKEN_NEXT). Empty or unset = ignored.
  const next = (additionalToken || "").trim();
  if (!token) {
    return jsonResponse({ error: "server_misconfigured", detail: "EDGE_HUB_TOKEN not set" }, 500);
  }
  const auth = request.headers.get("authorization") || "";
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  const supplied = match ? match[1].trim() : "";
  // Evaluate both comparisons so timing does not reveal which token matched.
  const matchesCurrent = Boolean(match) && timingSafeEqualStr(supplied, token);
  const matchesNext = Boolean(match) && next.length > 0 && timingSafeEqualStr(supplied, next);
  if (!match || !(matchesCurrent || matchesNext)) {
    return jsonResponse(
      { error: "unauthorized", detail: "Valid Bearer token required" },
      401,
      { "www-authenticate": 'Bearer realm="josh-edge-hub"' },
    );
  }
  return null;
}

export async function requireResolvedBearerAuth(
  request: Request,
  directToken: string | undefined,
  storeBinding?: SecretsStoreSecret,
  additionalToken?: string,
): Promise<Response | null> {
  const token = await resolveSecret(directToken, storeBinding);
  return requireBearerAuth(request, token, additionalToken);
}

export async function verifyHmacSha256(
  secret: string | undefined,
  bodyBytes: ArrayBuffer,
  signatureHeader: string | null,
  prefix = "sha256=",
): Promise<boolean> {
  const keyText = (secret || "").trim();
  const sigRaw = (signatureHeader || "").trim();
  if (!keyText || !sigRaw) return false;
  if (prefix && !sigRaw.startsWith(prefix)) return false;
  const suppliedHex = (prefix ? sigRaw.slice(prefix.length) : sigRaw).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(suppliedHex)) return false;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(keyText),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, bodyBytes);
  const expectedHex = Array.from(new Uint8Array(mac))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return timingSafeEqualStr(suppliedHex, expectedHex);
}

export class PayloadTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Request body exceeds ${maxBytes} byte limit`);
    this.name = "PayloadTooLargeError";
  }
}

export function safeDecodeUriSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

export async function readBoundedBytes(request: Request, maxBytes: number): Promise<Uint8Array> {
  const contentLength = Number(request.headers.get("content-length") || "");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new PayloadTooLargeError(maxBytes);
  }
  if (!request.body) {
    return new Uint8Array(0);
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new PayloadTooLargeError(maxBytes);
      }
      chunks.push(value);
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function parseBoundedJsonObject(
  request: Request,
  maxBytes = 131072,
): Promise<Record<string, unknown> | null> {
  const bytes = await readBoundedBytes(request, maxBytes);
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
    const data: unknown = JSON.parse(text);
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    return data as Record<string, unknown>;
  } catch {
    return null;
  }
}

function isBlockedIpv4(ip: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return false;
  const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (octets.some((n) => n < 0 || n > 255)) return true;
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function parseIpv6Hextets(ip: string): number[] | null {
  let addr = ip.toLowerCase();
  const zoneIdx = addr.indexOf("%");
  if (zoneIdx >= 0) addr = addr.slice(0, zoneIdx);

  // Convert trailing dotted-quad IPv4 segment if present (e.g., ::ffff:127.0.0.1)
  const lastColon = addr.lastIndexOf(":");
  if (lastColon >= 0 && addr.slice(lastColon + 1).includes(".")) {
    const ipv4Part = addr.slice(lastColon + 1);
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ipv4Part);
    if (!m) return null;
    const nums = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    if (nums.some((n) => n < 0 || n > 255)) return null;
    const hi = ((nums[0] << 8) | nums[1]).toString(16);
    const lo = ((nums[2] << 8) | nums[3]).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const dblParts = addr.split("::");
  if (dblParts.length > 2) return null;

  const parseGroups = (seg: string): number[] | null => {
    if (!seg) return [];
    const items = seg.split(":");
    const out: number[] = [];
    for (const item of items) {
      if (!/^[0-9a-f]{1,4}$/.test(item)) return null;
      out.push(Number.parseInt(item, 16));
    }
    return out;
  };

  if (dblParts.length === 1) {
    const groups = parseGroups(dblParts[0]);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseGroups(dblParts[0]);
  const right = parseGroups(dblParts[1]);
  if (!left || !right || left.length + right.length >= 8) return null;
  const missing = 8 - (left.length + right.length);
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isBlockedIpv6(host: string): boolean {
  const h = parseIpv6Hextets(host);
  if (!h) return true;
  // Special prefixes: ::/96, ::ffff:0:0/96, 64:ff9b::/96, 64:ff9b:1::/48, 100::/64, fc00::/7, fe80::/10, ff00::/8, 2001:db8::/32, 2001:0000::/32 (Teredo), 2002::/16 (6to4)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && (h[5] === 0 || h[5] === 0xffff)) {
    return true;
  }
  if (h[0] === 0x0064 && h[1] === 0xff9b) return true;
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true;
  if ((h[0] & 0xfe00) === 0xfc00) return true;
  if ((h[0] & 0xffc0) === 0xfe80) return true;
  if ((h[0] & 0xff00) === 0xff00) return true;
  if (h[0] === 0x2001 && (h[1] === 0x0db8 || h[1] === 0x0000)) return true;
  if (h[0] === 0x2002) return true;
  // Require global unicast 2000::/3
  return (h[0] & 0xe000) !== 0x2000;
}

export function assertSafePublicUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("Invalid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http and https URLs are permitted");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Embedded URL credentials are not permitted");
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".ts.net") ||
    host === "health.wa.gov.au" ||
    host.endsWith(".health.wa.gov.au")
  ) {
    throw new Error(`Blocked destination host: ${host}`);
  }
  if (isBlockedIpv4(host)) {
    throw new Error(`Blocked private/CGNAT IPv4 host: ${host}`);
  }
  if (host.includes(":") && isBlockedIpv6(host)) {
    throw new Error(`Blocked private/loopback IPv6 host: ${host}`);
  }
  return parsed;
}

// WA Health's public web pages (josh, 31 Dec 2026). Everything else under health.wa.gov.au stays blocked, its intranet included.
const WA_HEALTH_PUBLIC_HOSTS = new Set(["www.health.wa.gov.au", "ww2.health.wa.gov.au"]);

export function isWaHealthPublicUrl(url: URL): boolean {
  return url.protocol === "https:" && url.port === "" && !url.username && !url.password && WA_HEALTH_PUBLIC_HOSTS.has(url.hostname);
}

/** For callers that only read a page with GET. A caller that sends anything uses assertSafePublicUrl. Check every redirect with it too. */
export function assertSafeReadUrl(rawUrl: string): URL {
  try {
    const url = new URL(rawUrl.trim());
    if (isWaHealthPublicUrl(url)) return url;
  } catch {
    // assertSafePublicUrl gives the reason.
  }
  return assertSafePublicUrl(rawUrl);
}

export interface CorePatientFilterResult {
  blocked: boolean;
  tier: "paperclip_write";
  reasons: string[];
  s1aCalibrated: boolean;
  degraded: boolean;
}

export interface PatientFilterResult {
  blocked: boolean;
  tier: "store_send" | "light";
  reasons: string[];
  s1aCalibrated: true;
  /** A lone identifier (UMRN, IHI, NDIS, DVA, MHA ID) with no name: noticed, never blocked (30 Dec 2026). */
  notices?: string[];
}

// Vendored canonical policy from BigSimmo/ai-rules main @ ab124b78ab74acb910548f13ac4d84b250e361f4 (unchanged from fccb28fe).
// Passed explicitly to checkObjectCoreContent so the filter stays Worker-safe (no Node fs imports).
const BUNDLED_PATIENT_SPEC: PatientFilterPolicySpec = sensitivePatterns.patient_filter;
const CORE_NON_PATIENT_REASONS = new Set<string>(Object.values(CORE_REASONS));

const S1A_PROXIMITY_CHARS = 240;
const S1A_OBJECT_CHUNK_MAX_CHARS = 65536;
const S1A_OBJECT_CHUNK_OVERLAP_CHARS = 512;
const CORE_STRING_CHUNK_CHARS = 8192;
const CORE_STRING_OVERLAP_CHARS = 600;
const LONG_WHITESPACE_TEST_RE = /\s{241}/;
const LONG_WHITESPACE_RUN_RE = /\s{241,}/g;
const LONG_WHITESPACE_BREAK = ` ${"\u001f".repeat(241)} `;

// S1a-calibrated WA Health WebPAS UMRN ([A-Za-z]\d{7}) and labelled UMRN/MRN/URN (5-10 digits).
// A UUID's first group is exempt only when it starts A-F (hex) and the full 8-4-4-4-12 tail follows.
// A number glued straight onto a complete UUID (e.g. a Paperclip task id) with no separator still counts:
// the edge of the number is a word boundary or the UUID itself, before or after it.
const UUID_SRC = "[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}";
const UUID_TAIL_SRC = "-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\\b";
const ID_START_SRC = `(?:\\b|(?<=${UUID_SRC}))`;
const ID_END_SRC = `(?:\\b|(?=${UUID_SRC}))`;
const ID_SEP_SRC = "[ \\t\\u00a0\\u2000-\\u200a\\u202f\\u2010-\\u2013-]";
// `(?=[A-Z])` only skips the UUID lookbehind where no UMRN can start; it does not change what matches.
const WEBPAS_UMRN_SRC =
  `(?=[A-Z])${ID_START_SRC}(?!S-1-\\d{1,2}-)` +
  `(?:[G-Z](?:\\d{7}|${ID_SEP_SRC}{0,3}\\d(?:${ID_SEP_SRC}?\\d){6})${ID_END_SRC}` +
  `|[A-F](?:\\d{7}|${ID_SEP_SRC}{0,3}\\d(?:${ID_SEP_SRC}?\\d){6})${ID_END_SRC}(?!${UUID_TAIL_SRC}))`;
// The label may also sit glued straight after a complete UUID (`<uuid>MRN 1234567`). The `(?=[MU])` guard
// keeps the UUID lookbehind to label starts only. Each whitespace run is followed by a required token, and
// ID_SEP_SRC is disjoint from `\d`, so the match stays linear (no backtracking across optional whitespace).
const LABELLED_UMRN_MRN_SRC =
  `(?=[MU])${ID_START_SRC}(?:(?:UMRN|MRN|URN)\\s*(?:(?:no\\.?|number|#)\\s*)?|medical\\s+record\\s+number\\b\\s*)` +
  `(?:[:#-]\\s*)?(?:[A-Z]${ID_SEP_SRC}{0,3})?\\d(?:${ID_SEP_SRC}{0,3}\\d){4,9}${ID_END_SRC}`;
const LABELLED_UMRN_MRN_GLOBAL_RE = new RegExp(LABELLED_UMRN_MRN_SRC, "gi");
const ANY_UMRN_FOR_PROXIMITY_RE = new RegExp(`(?:${LABELLED_UMRN_MRN_SRC}|${WEBPAS_UMRN_SRC})`, "gi");
// Hub stricter rule: separate a UMRN glued directly onto a complete UUID so the canonical filter sees it too.
// Works even when underscores/zero-width chars were normalised to spaces or two UUIDs sit back to back.
const GLUED_UMRN_BEFORE_UUID_RE = new RegExp(`\\b([A-Za-z]\\d{7})(${UUID_SRC})`, "g");
const GLUED_UMRN_AFTER_UUID_RE = new RegExp(`(${UUID_SRC})([A-Za-z]\\d{7}\\b)`, "g");

function guardLongWhitespace(text: string): string {
  // Runs longer than the 240-char proximity window cannot link a name and identifier across the run,
  // and capping them prevents polynomial backtracking in optional-whitespace regexes on adversarial input.
  return text.length > 240 && LONG_WHITESPACE_TEST_RE.test(text)
    ? text.replace(LONG_WHITESPACE_RUN_RE, LONG_WHITESPACE_BREAK)
    : text;
}

function prepareObjectForCore(
  value: unknown,
  extraReasons: Set<string>,
  seen = new WeakSet<object>(),
  depth = 0,
): unknown {
  if (value === null || value === undefined) return value;
  if (depth > 64) {
    // 30 Dec 2026: past 64 levels the shared filter scans the rest in full, so nothing is refused for depth alone.
    return value;
  }
  if (typeof value === "string") {
    const guarded = guardLongWhitespace(value);
    if (guarded.length <= CORE_STRING_CHUNK_CHARS) return guarded;
    // Scan long string leaves in bounded chunks so nested 1 MB leaves stay linear,
    // and keep only the head/tail boundary slices (separated by >240 chars) for cross-leaf checks.
    const leafRes = runCoreOnString(guarded);
    for (const r of leafRes.reasons) extraReasons.add(r);
    return `${guarded.slice(0, CORE_STRING_OVERLAP_CHARS)}${LONG_WHITESPACE_BREAK}${guarded.slice(-CORE_STRING_OVERLAP_CHARS)}`;
  }
  if (typeof value !== "object") return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const next = prepareObjectForCore(item, extraReasons, seen, depth + 1);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : value;
  }
  const obj = value as Record<string, unknown>;
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    const next = prepareObjectForCore(v, extraReasons, seen, depth + 1);
    if (next !== v) changed = true;
    out[k] = next;
  }
  return changed ? out : value;
}

function runCoreOnString(raw: string): CorePatientFilterResult {
  const text = guardLongWhitespace(raw);
  if (text.length <= CORE_STRING_CHUNK_CHARS) {
    const res = checkObjectCoreContent(text, { spec: BUNDLED_PATIENT_SPEC });
    return {
      blocked: res.blocked,
      tier: "paperclip_write",
      reasons: res.reasons,
      s1aCalibrated: res.s1aCalibrated,
      degraded: res.degraded,
    };
  }
  const reasons = new Set<string>();
  let s1aCalibrated = true;
  let degraded = false;
  const step = CORE_STRING_CHUNK_CHARS - CORE_STRING_OVERLAP_CHARS;
  for (let offset = 0; offset < text.length; offset += step) {
    const chunk = text.slice(offset, offset + CORE_STRING_CHUNK_CHARS);
    const res = checkObjectCoreContent(chunk, { spec: BUNDLED_PATIENT_SPEC });
    s1aCalibrated = s1aCalibrated && res.s1aCalibrated;
    degraded = degraded || res.degraded;
    for (const r of res.reasons) reasons.add(r);
    if (offset + CORE_STRING_CHUNK_CHARS >= text.length) break;
  }
  const list = Array.from(reasons);
  return {
    blocked: list.length > 0,
    tier: "paperclip_write",
    reasons: list,
    s1aCalibrated,
    degraded,
  };
}

/**
 * Hub's core patient/content check routed through the vendored canonical ai-rules
 * patient-filter.mjs with the bundled sensitive-patterns.json policy (Worker-safe).
 */
export function checkCorePatientData(value: unknown): CorePatientFilterResult {
  if (typeof value === "string") {
    return runCoreOnString(value);
  }
  const extraReasons = new Set<string>();
  const prepared = prepareObjectForCore(value, extraReasons);
  const res = checkObjectCoreContent(prepared, { spec: BUNDLED_PATIENT_SPEC });
  for (const r of res.reasons) extraReasons.add(r);
  const reasons = Array.from(extraReasons);
  return {
    blocked: reasons.length > 0,
    tier: "paperclip_write",
    reasons,
    s1aCalibrated: res.s1aCalibrated,
    degraded: res.degraded,
  };
}

/** Josh's own numbers. Held on their own since 31 Dec 2026 ("Keep them held"), but they never hide library text. */
const OWN_NUMBER_REASONS = new Set<string>([
  CORE_REASONS.card, CORE_REASONS.bank, CORE_REASONS.tfn, CORE_REASONS.passport, CORE_REASONS.medicare,
]);

const MEDICARE_KEY_RE = /^medicare(?:[ _-]?(?:card|number|num|no|id))*$/i;

/** True when the only thing found is a lone card, bank, tax file, passport or Medicare number. */
export function onlyOwnNumbers(res: PatientFilterResult): boolean {
  return res.blocked && res.reasons.every((reason) => OWN_NUMBER_REASONS.has(reason));
}

function hasCanonicalCorePatientMatch(res: CorePatientFilterResult): boolean {
  return res.reasons.some((reason) => !CORE_NON_PATIENT_REASONS.has(reason));
}

function unglueUuidAdjacentUmrns(text: string): string {
  if (!text.includes("-")) return text;
  return text
    .replace(GLUED_UMRN_BEFORE_UUID_RE, "$1 $2")
    .replace(GLUED_UMRN_AFTER_UUID_RE, "$1 $2");
}

// "WA, Perth" and "ADHD, Clozapine" look like SURNAME, Given but are not a person. Both halves must be on these short
// lists: a place or scheme can be a surname ("PERTH, John"), and any other given word may be a name ("ADHD, Jane"). Given
// words that are also first names (Victoria, Darwin, May) are left off on purpose.
const NOT_SURNAME_SRC =
  "ACT|ADHD|AHPRA|AUSTRALIA|BUNBURY|CAMHS|CBT|DSM|ECT|EMHS|FREMANTLE|FSH|ICD|JOONDALUP|KEMH|MBS|MHA|NDIS|NHMRC|NMHS|NSW|OCP|PBS|PCH|PERTH|PTSD|QLD|RANZCP|ROCKINGHAM|RPH|SCGH|SMHS|TAS|TGA|VIC|WA|WACHS";
const NOT_GIVEN_NAME_SRC =
  "Aripiprazole|Australia|Brisbane|Bunbury|Canberra|Clozapine|Fremantle|Guideline|Guidelines|Hospital|Inpatient|Inpatients|Involuntary|Joondalup|Lithium|Medication|Melbourne|Olanzapine|Outpatient|Outpatients|Paliperidone|Perth|Policy|Psychosis|Quetiapine|Queensland|Risperidone|Rockingham|Schizophrenia|Tasmania|Valproate";
// Another capitalised word after the pair ("WA, Perth Jane") may be a name, so the pair is not skipped there.
const NOT_A_PERSON_PAIR_SRC = `(?!(?:${NOT_SURNAME_SRC}),\\s*(?:${NOT_GIVEN_NAME_SRC})(?![\\p{L}'’-]|[\\s,]+\\p{Lu}))`;

// Patient name patterns (case-sensitive Title Case after label or SURNAME, Given)
const patientNameRe = (skip: string) => new RegExp(
  /(?:\b(?:[Pp]atient|PATIENT|[Pp]t|PT|[Nn]ame|NAME|[Cc]lient|CLIENT|[Ss]urname|SURNAME|[Gg]iven\s+[Nn]ame|[Rr][Ee])\s*[:#-]\s*[A-Z][a-z'’-]{1,24}(?:\s+[A-Z][a-z'’-]{1,24}){1,2}\b|\bNOT_A_PERSON_PAIR[A-Z]{2,20},\s*[A-Z][a-z'’-]{1,20}\b)/.source.replace(
    "NOT_A_PERSON_PAIR",
    () => skip,
  ),
  "gu",
);
// Only the clinical-word rule skips a listed pair. Beside a birth date every pair counts: "WA, Perth. Jane Citizen DOB ...".
const PATIENT_NAME_RE = patientNameRe("");
const PATIENT_NAME_NOT_PLACE_RE = patientNameRe(NOT_A_PERSON_PAIR_SRC);

// A lower-case name after a patient/name label ("Patient: jane citizen", "name: jane citizen"), the name
// slot of BigSimmo/ai-rules' store_send rule `lowercase_name_plus_umrn` (sensitive-patterns.json), copied as is.
const LOWERCASE_LABELLED_NAME_RE =
  /\b(?:[Pp]atient(?:\s*[Nn]ame)?|PATIENT(?:\s*NAME)?|[Pp]t|PT|name|[Ss]urname|SURNAME|[Gg]iven\s+[Nn]ame|GIVEN\s+NAME)\s*[:#]+\s*[a-z\u00c0-\u024f][a-z\u00c0-\u024f'’-]{1,24}\s+[A-Za-z\u00c0-\u024f][a-z\u00c0-\u024f'’-]{1,24}(?:\s+[A-Za-z\u00c0-\u024f][a-z\u00c0-\u024f'’-]{1,24})?\b/g;

const DOB_RE =
  /\b(?:DOB|D\.O\.B\.?|date\s+of\s+birth)\s*(?:[:#-]\s*)?(?:\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|\d{4}-\d{2}-\d{2})\b/gi;

const CLINICAL_DETAIL_RE =
  /\b(?:diagnos(?:is|ed)|schizophrenia|bipolar|psychosis|suicid(?:al|e)|involuntary|inpatient|admitted|discharged|prescribed|clozapine|lithium|olanzapine|risperidone|depot|MSE|mental\s+state\s+exam|risk\s+assessment|triage\s+note|discharge\s+summary|referral\s+letter)\b/gi;

// GitHub Actions/check-run links carry long numeric run, job and check-run IDs
// (e.g. /actions/runs/48924146661/job/150470384016) that can look like Medicare numbers.
// Only the Medicare rule ignores them, and only the ID digits themselves: the owner, repo,
// query string and fragment stay subject to the normal Medicare rule.
// Shapes: /<owner>/<repo>/actions/runs/<id>[/job/<id>|/attempts/<n>]...,
//         /<owner>/<repo>/runs/<id>, /<owner>/<repo>/commit/<sha>/checks/<id>.
const GITHUB_RUN_LINK_RE =
  /(https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:actions\/runs|runs|commit\/[0-9a-f]{7,40}\/checks)\/)(\d+)((?:\/(?:job|attempts)\/\d+)*)(?![\w-])/gi;

// The Medicare rule matches 10 or 11 contiguous digits, so no length threshold alone can
// separate an 11-digit GitHub ID from a Medicare number plus IRN. An ID is exempt only when it
// is 11+ digits AND, if it is exactly 11 digits starting 2-6, it fails the Medicare check digit
// (weights 1,3,7,9,1,3,7,9 over the first 8 digits, mod 10 = 9th digit). 10-digit IDs are never
// exempt, and neither is any 11-digit ID that is a checksum-valid Medicare number.
const MEDICARE_CHECK_WEIGHTS = [1, 3, 7, 9, 1, 3, 7, 9];

function hasValidMedicareCheckDigit(digits: string): boolean {
  if (!/^[2-6]\d{8}/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < 8; i++) sum += Number(digits[i]) * MEDICARE_CHECK_WEIGHTS[i];
  return sum % 10 === Number(digits[8]);
}

function isExemptGithubId(id: string): boolean {
  if (id.length < 11) return false;
  if (id.length === 11 && hasValidMedicareCheckDigit(id)) return false;
  return true;
}

// Edge Hub's own deterministic workflow item ID (see githubWorkflowCompletionId in webhooks.ts):
// wh_github_workflow_<repoId>_<runId>_<attempt>_completed_<conclusion>. The object filter also
// tests a copy with "_" turned into spaces, so both separators are accepted. Only the two GitHub
// IDs get the same exemption as a run link (isExemptGithubId), nothing wider.
const EDGE_GITHUB_WORKFLOW_ITEM_ID_RE =
  /\b(wh[_ ]github[_ ]workflow[_ ])(\d+)([_ ])(\d+)(?=[_ ]\d+[_ ]completed[_ ])/gi;

function blankGithubRunIds(text: string): string {
  const blankId = (id: string) => (isExemptGithubId(id) ? "ID" : id);
  return text
    .replace(GITHUB_RUN_LINK_RE, (_m, prefix: string, runId: string, rest: string) => {
      const tail = rest.replace(/\d+/g, (n) => blankId(n));
      return `${prefix}${blankId(runId)}${tail}`;
    })
    .replace(
      EDGE_GITHUB_WORKFLOW_ITEM_ID_RE,
      (_m, prefix: string, repoId: string, sep: string, runId: string) =>
        `${prefix}${blankId(repoId)}${sep}${blankId(runId)}`,
    );
}

// As in LABELLED_UMRN_MRN_SRC, every `\s*` after a label is followed by a required token, so a label followed
// by a long run of whitespace is rejected in linear time (back-to-back `\s*` runs backtrack polynomially).
// Single IDs that the canonical check does not pair with a name itself (it pairs UMRN/MRN and Medicare).
const NAME_CHECKED_SINGLE_IDS = new Set(["ndis_id", "dva_id", "mha_patient_id", "ihi_number"]);

// A person's name after a patient label ("Patient: Avery Example", "Name: Avery Example", "Surname: Example"),
// never after a staff, contact, author, file or service label, and never made of service or document words.
const PERSON_NAME_AFTER_LABEL_RE =
  /(?:^|[^A-Za-z])(?<label>[Pp]atient(?:[ \t]+[Nn]ame)?|PATIENT(?:[ \t]+NAME)?|[Pp]t|PT|[Cc]lient|CLIENT|[Ss]urname|SURNAME|[Gg]iven[ \t]+[Nn]ame|GIVEN[ \t]+NAME|[Nn]ame|NAME)[ \t]*[:#-][ \t]*(?<name>[A-Z][a-z'’-]{1,24}(?:[ \t]+[A-Z][a-z'’-]{1,24}){0,2})(?![A-Za-z])/g;
const NOT_PERSON_LABEL_BEFORE_RE = /(?:contact|staff|author|user|file|document|service|team|ward|unit|clinic|hospital|doctor|clinician|nurse|form|template|policy|program|programme|project|site|org|organisation|organization|business|account|display|product|brand|agent|tool|app)[ \t]*$/i;
const NOT_PERSON_NAME_WORDS = new Set([
  "office", "chief", "psychiatrist", "act", "mental", "health", "service", "services", "agreement", "template", "form",
  "policy", "guideline", "guidelines", "procedure", "department", "team", "unit", "ward", "clinic", "hospital",
  "doctor", "nurse", "consultant", "registrar", "manager", "coordinator", "director", "board", "committee", "program",
  "programme", "plan", "scheme", "support", "provider", "agency", "fund", "insurance", "western", "australia", "wa",
  "government", "council", "system", "agent", "example", "sample", "test", "unknown", "redacted", "withheld",
]);

const STICKER_NAME_RE = /(?<![A-Za-z])(?<surname>[A-Z][A-Z'’-]{1,24}),[ \t]*(?<given>[A-Z][a-z'’-]{1,24}(?:[ \t]+[A-Z][a-z'’-]{1,24})?)(?![A-Za-z])/g;
const STICKER_NOT_SURNAME = new Set([
  "warning", "note", "notes", "caution", "alert", "important", "attention", "please", "nb", "draft", "confidential",
  "urgent", "stop", "reminder", "update", "action", "tip", "re", "fyi",
  // services and ID schemes written in capitals
  "wachs", "emhs", "smhs", "nmhs", "cahs", "rph", "scgh", "fsh", "kemh", "pch", "fh", "ndis", "dva", "mha", "ihi",
  "medicare", "ahpra", "tga", "pbs", "mbs", "wa", "who", "nsw", "vic", "qld", "sa", "nt", "act", "tas", "nhs", "gp",
  "ed", "icu", "ccu", "mhu", "camhs", "ocp", "mhrt", "mhlc",
]);
// Stand-ins used in templates and examples ("Patient: Example Person").
const PLACEHOLDER_NAME_WORDS = new Set(["example", "sample", "test", "dummy", "placeholder", "person", "patient", "unknown", "redacted", "withheld", "xxx", "anon", "anonymous"]);

function isPersonName(name: string, opts: { allServiceWordsOnly?: boolean } = {}): boolean {
  const words = name.toLowerCase().split(/[ \t]+/).filter(Boolean);
  if (!words.length) return false;
  if (words.some((w) => PLACEHOLDER_NAME_WORDS.has(w))) return false;
  // A surname can be a service word ("Jessica Ward"), so only a name made of service words is skipped.
  if (words.every((w) => NOT_PERSON_NAME_WORDS.has(w))) return false;
  if (opts.allServiceWordsOnly && words.some((w) => NOT_PERSON_NAME_WORDS.has(w)) && words.length > 1) return false;
  return true;
}

function hasPersonNameNear(text: string, idRe: RegExp, maxDistance = S1A_PROXIMITY_CHARS): boolean {
  const ids: Array<[number, number]> = [];
  const gid = new RegExp(idRe.source, idRe.flags.includes("g") ? idRe.flags : `${idRe.flags}g`);
  for (const m of text.matchAll(gid)) if (m.index !== undefined) ids.push([m.index, m.index + m[0].length]);
  if (!ids.length) return false;
  const names: Array<[number, number]> = [];
  for (const m of text.matchAll(PERSON_NAME_AFTER_LABEL_RE)) {
    const label = m.groups?.label ?? "";
    const name = m.groups?.name ?? "";
    const at = (m.index ?? 0) + m[0].indexOf(label);
    if (/^name$/i.test(label) && NOT_PERSON_LABEL_BEFORE_RE.test(text.slice(Math.max(0, at - 24), at))) continue;
    if (!isPersonName(name)) continue;
    names.push([at, (m.index ?? 0) + m[0].length]);
  }
  // A lower-case name after a patient label ("patient: jane citizen"), with the same label and word checks.
  for (const m of text.matchAll(LOWERCASE_LABELLED_NAME_RE)) {
    if (m.index === undefined) continue;
    const label = /^[^:#]*/.exec(m[0])?.[0].trim() ?? "";
    if (/^name$/i.test(label) && NOT_PERSON_LABEL_BEFORE_RE.test(text.slice(Math.max(0, m.index - 24), m.index))) continue;
    const name = m[0].replace(/^[^:#]*[:#]+\s*/, "");
    if (!isPersonName(name)) continue;
    names.push([m.index, m.index + m[0].length]);
  }
  // A hospital sticker: "CITIZEN, Jane".
  for (const m of text.matchAll(STICKER_NAME_RE)) {
    if (m.index === undefined) continue;
    const surname = (m.groups?.surname ?? "").toLowerCase();
    // A surname can be a service word ("WARD, Jessica"), so only headings and acronyms are skipped here.
    if (STICKER_NOT_SURNAME.has(surname)) continue;
    // A ward or unit may follow the given name ("CITIZEN, Jane Ward 5A"), so only the first given word is checked.
    const firstGiven = (m.groups?.given ?? "").split(/[ \t]+/)[0] ?? "";
    if (!firstGiven || NOT_PERSON_NAME_WORDS.has(firstGiven.toLowerCase()) || PLACEHOLDER_NAME_WORDS.has(firstGiven.toLowerCase())) continue;
    names.push([m.index, m.index + m[0].length]);
  }
  return names.length > 0 && anySpansWithinDistance(ids, names, maxDistance);
}

const STORE_SEND_SINGLE_PATTERNS: ReadonlyArray<{
  id: string;
  regex: RegExp;
  requireContext?: RegExp;
}> = [
  {
    id: "labelled_umrn_mrn",
    regex: new RegExp(LABELLED_UMRN_MRN_SRC, "i"),
  },
  {
    id: "medicare_number",
    regex: /\b(?:medicare\s*(?:(?:no\.?|num|number|#|id|card)\s*)?(?:[:#-]\s*)?)?[2-6]\d{3}[\s-]?\d{5}[\s-]?\d(?:[\s/-]?\d)?\b/i,
    requireContext: /\bmedicare\b/i,
  },
  {
    id: "ihi_number",
    regex: /\b(?:IHI\s*(?:(?:no\.?|number|#)\s*)?(?:[:#-]\s*)?)?800360(?:[\s-]?\d{4}){2}[\s-]?\d{2}\b/i,
  },
  {
    id: "ndis_id",
    regex: /\bNDIS\s*(?:participant\s*)?(?:(?:no\.?|number|id|#)\s*)?(?:[:#-]\s*)?\d{9}\b/i,
  },
  {
    id: "dva_id",
    regex: /\bDVA\s*(?:(?:file|card|no\.?|number|id|#)\s*){0,2}(?:[:#-]\s*)?[A-Z]{1,2}\d{5,8}[A-Z]?\b/i,
  },
  {
    id: "mha_patient_id",
    regex:
      /\b(?:MHA\s*(?:(?:id|no\.?|number|order|ref)\s*){1,2}(?:[:#-]\s*)?[A-Z0-9-]{4,14}|Form\s+(?:1[A-D]|2|3[A-D]|4[A-B]|5[A-B]|6[A-D]|7[A-D]|8[A-B]|9|10[A-B]|11[A-B])\b[^\n]{0,80}\b(?:UMRN|DOB|patient\s*name|surname)\b)/i,
  },
];

// Is any span in `a` within `maxDistance` characters of any span in `b`? The distance between two spans is the gap
// between them (0 when they touch or overlap), so a pair is near exactly when bStart - aEnd <= maxDistance and
// aStart - bEnd <= maxDistance. Checking every pair is A x B (seconds on 1 MB of tool output), so instead: walk `a`
// by end and `b` by start together, keeping the furthest end of the `b` spans that start no later than
// aEnd + maxDistance; the current `a` span is near one of them exactly when aStart - thatEnd <= maxDistance.
// O((A + B) log(A + B)), with the same yes/no as the pairwise check for every input.
function anySpansWithinDistance(
  a: ReadonlyArray<readonly [number, number]>,
  b: ReadonlyArray<readonly [number, number]>,
  maxDistance: number,
): boolean {
  if (a.length === 0 || b.length === 0) return false;
  // The gap is never negative, so nothing is within a negative (or NaN) distance.
  if (!(maxDistance >= 0)) return false;
  const aByEnd = [...a].sort((x, y) => x[1] - y[1]);
  const bByStart = [...b].sort((x, y) => x[0] - y[0]);
  let j = 0;
  let furthestEnd = -Infinity;
  for (const [aStart, aEnd] of aByEnd) {
    while (j < bByStart.length && bByStart[j][0] - aEnd <= maxDistance) {
      if (bByStart[j][1] > furthestEnd) furthestEnd = bByStart[j][1];
      j++;
    }
    if (j > 0 && aStart - furthestEnd <= maxDistance) return true;
  }
  return false;
}

function hasProximityMatch(text: string, reA: RegExp, reB: RegExp, maxDistance = S1A_PROXIMITY_CHARS): boolean {
  const spansA: Array<[number, number]> = [];
  const spansB: Array<[number, number]> = [];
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
  return anySpansWithinDistance(spansA, spansB, maxDistance);
}

/** Test-only: the proximity checks and the hub-specific rule pairs they run with, so tests can compare them with a reference. */
export const __proximityForTests = Object.freeze({
  anySpansWithinDistance,
  hasProximityMatch,
  anyUmrnRe: ANY_UMRN_FOR_PROXIMITY_RE,
  rules: Object.freeze([
    { id: "any_umrn+lowercase_name", reA: ANY_UMRN_FOR_PROXIMITY_RE, reB: LOWERCASE_LABELLED_NAME_RE, maxDistance: S1A_PROXIMITY_CHARS },
    { id: "patient_name+dob", reA: PATIENT_NAME_RE, reB: DOB_RE, maxDistance: S1A_PROXIMITY_CHARS },
    { id: "patient_name+clinical", reA: PATIENT_NAME_NOT_PLACE_RE, reB: CLINICAL_DETAIL_RE, maxDistance: S1A_PROXIMITY_CHARS },
  ]),
});

const FORMAT_OR_CGJ_RE = /[\p{Cf}\u034f]/gu;
const HOMOGLYPH_MAP: Readonly<Record<string, string>> = {
  // Cyrillic lookalikes
  "\u0410": "A", "\u0430": "a",
  "\u0412": "B",
  "\u0415": "E", "\u0435": "e",
  "\u041d": "H",
  "\u0406": "I", "\u0456": "i",
  "\u041a": "K",
  "\u041c": "M",
  "\u041e": "O", "\u043e": "o",
  "\u0420": "P", "\u0440": "p",
  "\u0421": "C", "\u0441": "c",
  "\u0422": "T", "\u0442": "t",
  "\u0425": "X", "\u0445": "x",
  "\u0443": "y",
  // Greek lookalikes
  "\u0391": "A", "\u03b1": "a",
  "\u0392": "B",
  "\u0395": "E", "\u03b5": "e",
  "\u0397": "H",
  "\u0399": "I",
  "\u039a": "K",
  "\u039c": "M",
  "\u039d": "N",
  "\u039f": "O", "\u03bf": "o",
  "\u03a1": "P",
  "\u03a4": "T",
  "\u03a7": "X",
  "\u0396": "Z",
};
const HOMOGLYPH_RE = new RegExp(`[${Object.keys(HOMOGLYPH_MAP).join("")}]`, "g");

function normalizeObfuscatedForScreening(text: string): string {
  return text
    .normalize("NFKC")
    .replace(FORMAT_OR_CGJ_RE, "")
    .replace(HOMOGLYPH_RE, (ch) => HOMOGLYPH_MAP[ch] ?? ch);
}

/**
 * S1a-calibrated store/send patient filter. Since 1 Jan 2027 it decides only what may go in a public share link.
 * Routes the core name+identifier check through the vendored canonical ai-rules patient-filter.mjs,
 * keeping every stricter hub egress rule on top (bare labelled UMRNs, glued-UUID UMRNs, Medicare/IHI/NDIS/DVA/MHA,
 * name+DOB, name+clinical detail, lowercase labelled name + UMRN).
 * Zero blanket "WA Health" or "Mental Health Act" content blocks.
 */
export function strictStoreSendPatientData(text: string): PatientFilterResult {
  const input = typeof text === "string" ? text : "";
  if (!input) {
    return { blocked: false, tier: "store_send", reasons: [], s1aCalibrated: true };
  }

  const variantSet = new Set<string>([input]);
  if (input.includes("_")) variantSet.add(input.replace(/_+/g, " "));
  // Zero-width characters can stand in for a space ("Jane\u200bCitizen"), as in the ai-rules Paperclip views.
  if (/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/.test(input)) {
    variantSet.add(input.replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, " "));
  }
  const hasNonAscii = /[^\x00-\x7f]/.test(input);
  const folded = hasNonAscii ? normalizeObfuscatedForScreening(input) : input;
  if (folded !== input) {
    variantSet.add(folded);
    if (folded.includes("_")) variantSet.add(folded.replace(/_+/g, " "));
  }
  const hasBidiControl = /[\u202a-\u202e\u2066-\u2069]/.test(input);
  const reversed = hasBidiControl ? [...folded].reverse().join("") : null;
  if (reversed !== null) {
    variantSet.add(reversed);
    if (reversed.includes("_")) variantSet.add(reversed.replace(/_+/g, " "));
  }
  const variants = Array.from(variantSet);
  const reasons: string[] = [];
  const notices: string[] = [];
  const addReason = (id: string) => {
    if (!reasons.includes(id)) reasons.push(id);
  };

  // 1. Canonical ai-rules core name+identifier check (handles labelled names, broad unlabelled names,
  //    underscore/hyphen/zero-width near-miss views, and UUID first-group exemption).
  if (hasCanonicalCorePatientMatch(checkCorePatientData(input))) {
    addReason("read_umrn_and_name");
  }
  if (folded !== input && !reasons.includes("read_umrn_and_name")) {
    if (hasCanonicalCorePatientMatch(checkCorePatientData(folded))) {
      addReason("read_umrn_and_name");
    }
  }
  if (reversed !== null && !reasons.includes("read_umrn_and_name")) {
    if (hasCanonicalCorePatientMatch(checkCorePatientData(reversed))) {
      addReason("read_umrn_and_name");
    }
  }

  // 1'. A card, bank, tax file or passport number on its own is held (Josh, 31 Dec 2026). Medicare is rule 2 below, which
  //     knows GitHub run IDs.
  for (const reason of checkCorePatientData(blankGithubRunIds(folded)).reasons) {
    if (OWN_NUMBER_REASONS.has(reason) && reason !== CORE_REASONS.medicare) addReason(reason);
  }

  for (const candidate of variants) {
    // 1a. Hub stricter rule: a UMRN glued straight onto a complete UUID (no separator), including
    //     after underscore/zero-width normalisation or next to adjacent UUIDs, still counts.
    if (!reasons.includes("read_umrn_and_name")) {
      const unglued = unglueUuidAdjacentUmrns(candidate);
      if (unglued !== candidate && hasCanonicalCorePatientMatch(checkCorePatientData(unglued))) {
        addReason("read_umrn_and_name");
      }
    }

    // 1b. A lower-case name after a patient/name label near a UMRN/MRN (ai-rules `lowercase_name_plus_umrn`)
    if (hasProximityMatch(candidate, ANY_UMRN_FOR_PROXIMITY_RE, LOWERCASE_LABELLED_NAME_RE, S1A_PROXIMITY_CHARS)) {
      addReason("lowercase_name_plus_umrn");
    }

    // 2. Single identifiers (UMRN/MRN/URN, Medicare, IHI, NDIS, DVA, MHA patient ID) with no name beside them.
    //    Josh, 30 Dec 2026: only a confirmed patient blocks, so these are noticed, never blocked. Beside a name, the
    //    canonical check above (UMRN or Medicare next to a name) blocks. A lone Medicare number is held (31 Dec 2026).
    for (const rule of STORE_SEND_SINGLE_PATTERNS) {
      if (rule.requireContext && !rule.requireContext.test(candidate)) continue;
      const tested = rule.id === "medicare_number" ? blankGithubRunIds(candidate) : candidate;
      if (rule.regex.test(tested)) {
        if (!notices.includes(rule.id)) notices.push(rule.id);
        if (OWN_NUMBER_REASONS.has(rule.id)) addReason(rule.id);
        // Beside a person's name, an NDIS, DVA, MHA or IHI number identifies a patient, so it blocks (30 Dec 2026
        // review). Only a name after a patient label counts, so a heading such as "Re: Mental Health Act" or
        // "Contact Name: Office Chief Psychiatrist" next to such a number still passes.
        if (
          NAME_CHECKED_SINGLE_IDS.has(rule.id) &&
          !reasons.includes("read_umrn_and_name") &&
          !reasons.includes(`name_plus_${rule.id}`)
        ) {
          if (hasPersonNameNear(tested, rule.regex)) addReason(`name_plus_${rule.id}`);
        }
      }
    }
    // 2a. A name beside a labelled record number of any length (5 to 10 digits): the canonical check knows names but
    //     reads only 7-digit hospital numbers, so each labelled number is shown to it in that shape.
    if (!reasons.includes("read_umrn_and_name") && notices.includes("labelled_umrn_mrn")) {
      const reshaped = candidate.replace(LABELLED_UMRN_MRN_GLOBAL_RE, (m) => {
        const d = m.replace(/\D/g, "");
        return `UMRN B${(d + "3141592").slice(0, 7)}`;
      });
      if (reshaped !== candidate && hasCanonicalCorePatientMatch(checkCorePatientData(reshaped))) {
        addReason("read_umrn_and_name");
      }
    }

    // 3. Co-occurrence rules (patient name + DOB, patient name + clinical detail within 240 chars)
    if (hasProximityMatch(candidate, PATIENT_NAME_RE, DOB_RE, S1A_PROXIMITY_CHARS)) {
      addReason("name_plus_dob");
    }
    if (hasProximityMatch(candidate, PATIENT_NAME_NOT_PLACE_RE, CLINICAL_DETAIL_RE, S1A_PROXIMITY_CHARS)) {
      addReason("name_plus_clinical_detail");
    }
  }

  return {
    blocked: reasons.length > 0,
    tier: "store_send",
    reasons,
    s1aCalibrated: true,
    notices,
  };
}

/**
 * Walks all string leaves (preserving object key labels for single-field and nested split fields)
 * and evaluates bounded sibling-field and cross-leaf projections so neither single-field clinical
 * labels (e.g. `{ umrn: "A1234567" }`, `{ content: { umrn: "A1234567" } }`) nor split fields
 * (e.g. `{ patient: { name: "Jane Citizen" }, meta: { dob: "01/02/1980" } }`) can evade rules.
 */
export function strictObjectStoreSendPatientData(value: unknown): PatientFilterResult {
  if (typeof value === "string") {
    return strictStoreSendPatientData(value);
  }

  const reasons = new Set<string>();
  const leaves: string[] = [];
  const siblingGroups: string[][] = [];
  const visited = new Set<unknown>();

  // Route object-level core name+identifier check through the vendored canonical filter too
  // (also catches integer identifier fields such as `{ patient: { name: "..." }, mrn: 1234567 }`).
  const coreRes = checkCorePatientData(value);
  if (hasCanonicalCorePatientMatch(coreRes)) {
    reasons.add("read_umrn_and_name");
  }
  // A labelled field ({ tfn: "..." }) counts too. Medicare comes from the leaf checks, which know GitHub run IDs.
  for (const r of coreRes.reasons) {
    if (OWN_NUMBER_REASONS.has(r) && r !== CORE_REASONS.medicare) reasons.add(r);
  }

  const addReasons = (res: PatientFilterResult) => {
    for (const r of res.reasons) reasons.add(r);
  };

  const evalChunks = (parts: string[]) => {
    let chunk = "";
    for (const part of parts) {
      const seg = chunk ? ` | ${part}` : part;
      if (chunk.length + seg.length > S1A_OBJECT_CHUNK_MAX_CHARS && chunk) {
        addReasons(strictStoreSendPatientData(chunk));
        const tail = chunk.slice(Math.max(0, chunk.length - S1A_OBJECT_CHUNK_OVERLAP_CHARS));
        chunk = `${tail} | ${part}`;
      } else {
        chunk += seg;
      }
      while (chunk.length > S1A_OBJECT_CHUNK_MAX_CHARS) {
        addReasons(strictStoreSendPatientData(chunk.slice(0, S1A_OBJECT_CHUNK_MAX_CHARS)));
        chunk = chunk.slice(S1A_OBJECT_CHUNK_MAX_CHARS - S1A_OBJECT_CHUNK_OVERLAP_CHARS);
      }
    }
    if (chunk) {
      addReasons(strictStoreSendPatientData(chunk));
    }
  };

  const project = (val: string, keyLabel?: string): string => {
    if (keyLabel) {
      const normKey = keyLabel.replace(/_+/g, " ").trim();
      if (normKey) return `${normKey}: ${val}`;
    }
    return val;
  };

  const walk = (node: unknown, depth: number, keyLabel?: string) => {
    if (node === null || node === undefined) return;
    if (depth > 20) {
      // 30 Dec 2026: past this depth the rest is scanned as one block of text, never refused for depth alone.
      let rest = "";
      try {
        rest = JSON.stringify(node) ?? "";
      } catch {
        rest = String(node);
      }
      // Every character is read, in overlapping 1 MB parts, so nothing past the first part goes unchecked.
      const PART = 1_000_000;
      const OVERLAP = 2_000;
      for (let at = 0; at < rest.length; at += PART - OVERLAP) {
        const projected = project(rest.slice(at, at + PART), keyLabel);
        leaves.push(projected);
        addReasons(strictStoreSendPatientData(projected));
        if (at + PART >= rest.length) break;
      }
      return;
    }
    if (typeof node === "string") {
      if (node.length > 0) {
        const projected = project(node, keyLabel);
        leaves.push(projected);
        addReasons(strictStoreSendPatientData(projected));
      }
      return;
    }
    if (typeof node !== "object") return;
    if (visited.has(node)) return;
    visited.add(node);

    if (Array.isArray(node)) {
      const sibs: string[] = [];
      for (const item of node) {
        if (typeof item === "string" && item.length > 0) {
          const projected = project(item, keyLabel);
          sibs.push(projected);
          leaves.push(projected);
          addReasons(strictStoreSendPatientData(projected));
        } else {
          walk(item, depth + 1, Array.isArray(item) ? keyLabel : undefined);
        }
      }
      if (sibs.length > 1) siblingGroups.push(sibs);
      return;
    }

    const obj = node as Record<string, unknown>;
    const siblingStrings: string[] = [];
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === "string" && v.length > 0) {
        const projected = project(v, k);
        siblingStrings.push(projected);
        leaves.push(projected);
        addReasons(strictStoreSendPatientData(projected));
      } else if ((typeof v === "number" || typeof v === "bigint") && MEDICARE_KEY_RE.test(k)) {
        // { medicareNumber: 2123456701 } reads the same as its text form.
        addReasons(strictStoreSendPatientData(`Medicare: ${v}`));
      } else {
        walk(v, depth + 1, Array.isArray(v) ? k : undefined);
      }
    }
    if (siblingStrings.length > 1) {
      siblingGroups.push(siblingStrings);
    }
  };

  walk(value, 0);

  for (const group of siblingGroups) {
    evalChunks(group);
  }
  if (leaves.length > 1) {
    evalChunks(leaves);
  }

  const reasonList = Array.from(reasons);
  return {
    blocked: reasonList.length > 0,
    tier: "store_send",
    reasons: reasonList,
    s1aCalibrated: true,
  };
}

/**
 * Everywhere but public share links nothing is refused (Josh, 1 Jan 2027): `redactSecrets` and `lightFilter` hide the three
 * kinds and the rest goes through. These two keep the shape their callers read.
 */
export function checkStoreSendPatientData(_text: string): PatientFilterResult {
  return { blocked: false, tier: "light", reasons: [], s1aCalibrated: true, notices: [] };
}

export function checkObjectStoreSendPatientData(_value: unknown): PatientFilterResult {
  return { blocked: false, tier: "light", reasons: [], s1aCalibrated: true, notices: [] };
}

export function matchesStrictPhiPolicy(text: string): boolean {
  return checkStoreSendPatientData(text).blocked;
}

export function matchesClinicalPolicy(text: string): boolean {
  return checkStoreSendPatientData(text).blocked;
}

/** Whether the clinical policy matches. Text that could not be checked is treated as matching. */
export function noticeBlocked(text: string, matches: (text: string) => boolean = matchesClinicalPolicy): boolean {
  try {
    return matches(text);
  } catch {
    return true;
  }
}

export async function resolveSecret(
  directValue: string | undefined,
  storeBinding?: SecretsStoreSecret,
): Promise<string> {
  if (storeBinding && typeof storeBinding.get === "function") {
    try {
      const value = (await storeBinding.get()).trim();
      if (value) return value;
    } catch {
      // Fall back to direct Worker secret if Secrets Store read fails or is unpopulated.
    }
  }
  return (directValue || "").trim();
}

export const PC_MAIL_COMMANDS = new Set<PcMailCommandName>([
  "run_catchup",
  "refresh_brief",
  "check_shifts",
  "sync_archive",
  "snooze",
  "done",
]);

export const PC_MAIL_SNOOZE_WHEN = new Set<PcMailSnoozeWhen>([
  "1h",
  "2h",
  "1700",
  "shift",
  "tmrw08",
  "mon08",
  "overnight",
]);

export const PC_MAIL_REF_RE = /^[A-Z]\d{1,4}$/;

/**
 * Strictly validates an allowlisted non-patient PC mail trigger command and rejects any clinical policy match.
 */
export function validatePcMailCommand(input: unknown): PcMailCommand {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("pc-mail-cmd payload must be a JSON object");
  }
  const obj = input as Record<string, unknown>;
  const allowedKeys = new Set(["cmd", "ref", "when"]);
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      throw new Error(`Unexpected field in pc-mail-cmd: ${key}`);
    }
  }

  let serialized = "";
  try {
    serialized = JSON.stringify(obj);
  } catch {
    throw new Error("Invalid pc-mail-cmd payload");
  }
  if (matchesClinicalPolicy(serialized)) {
    throw new Error("Blocked by WA Health / clinical privacy policy");
  }

  const rawCmd = typeof obj.cmd === "string" ? obj.cmd.trim() : "";
  if (!PC_MAIL_COMMANDS.has(rawCmd as PcMailCommandName)) {
    throw new Error(
      "cmd must be one of: run_catchup, refresh_brief, check_shifts, sync_archive, snooze, done",
    );
  }
  const cmd = rawCmd as PcMailCommandName;

  const hasRef = obj.ref !== undefined && obj.ref !== null && obj.ref !== "";
  const hasWhen = obj.when !== undefined && obj.when !== null && obj.when !== "";

  if (cmd === "done") {
    if (typeof obj.ref !== "string" || !PC_MAIL_REF_RE.test(obj.ref.trim())) {
      throw new Error("done requires ref matching ^[A-Z]\\d{1,4}$");
    }
    if (hasWhen) {
      throw new Error("when is not permitted for done");
    }
    return { cmd, ref: obj.ref.trim() };
  }

  if (cmd === "snooze") {
    if (typeof obj.ref !== "string" || !PC_MAIL_REF_RE.test(obj.ref.trim())) {
      throw new Error("snooze requires ref matching ^[A-Z]\\d{1,4}$");
    }
    const when = typeof obj.when === "string" ? obj.when.trim() : "";
    if (!PC_MAIL_SNOOZE_WHEN.has(when as PcMailSnoozeWhen)) {
      throw new Error("snooze requires when in: 1h, 2h, 1700, shift, tmrw08, mon08, overnight");
    }
    return { cmd, ref: obj.ref.trim(), when: when as PcMailSnoozeWhen };
  }

  if (hasRef || hasWhen) {
    throw new Error(`${cmd} does not accept ref or when`);
  }
  return { cmd };
}

export function validateWorkflowPayload(body: Record<string, unknown>): JobPayload {
  const kind = body.kind;
  if (kind === "health-audit") {
    return typeof body.notify === "boolean" ? { kind: "health-audit", notify: body.notify } : { kind: "health-audit" };
  }
  if (kind === "url-research") {
    if (!Array.isArray(body.urls) || body.urls.length < 1 || body.urls.length > 5) {
      throw new Error("urls must contain between 1 and 5 URLs for url-research");
    }
    const urls = body.urls.map((raw) => {
      if (typeof raw !== "string" || !raw.trim()) {
        throw new Error("Each URL must be a non-empty string");
      }
      return assertSafeReadUrl(raw).toString();
    });
    const payload: JobPayload = { kind: "url-research", urls };
    if (typeof body.title === "string" && body.title.trim()) {
      payload.title = body.title.trim().slice(0, 160);
    }
    if (typeof body.notify === "boolean") {
      payload.notify = body.notify;
    }
    return payload;
  }
  if (kind === "inbox-deliver" || kind === "pc-cmd-deliver") {
    const payload: Extract<JobPayload, { kind: "inbox-deliver" | "pc-cmd-deliver" }> = { kind };
    if (typeof body.maxAttempts === "number" && Number.isFinite(body.maxAttempts) && body.maxAttempts >= 1) {
      payload.maxAttempts = Math.min(5, Math.floor(body.maxAttempts));
    }
    return payload;
  }
  throw new Error(
    "kind must be one of: health-audit, url-research, inbox-deliver, pc-cmd-deliver",
  );
}

/**
 * Reports a sanitized crash metadata event to josh-tail-monitor over Service Binding (never logs bodies/secrets).
 */
export async function reportWorkerCrash(
  env: Pick<Env, "TAIL_MONITOR">,
  scriptName: string,
  err: unknown,
  meta: { path?: string; status?: number; outcome?: string } = {},
): Promise<void> {
  if (!env.TAIL_MONITOR || typeof env.TAIL_MONITOR.fetch !== "function") {
    return;
  }
  const rawError = err instanceof Error ? `${err.name}: ${err.message}` : String(err ?? "unknown error");
  const safeError = redactSecrets(rawError).slice(0, 300);
  const safePath = redactSecrets((meta.path || "/").split("?")[0]).slice(0, 160);
  if (matchesClinicalPolicy(`${safeError}\n${safePath}`)) {
    return;
  }
  try {
    const resp = await env.TAIL_MONITOR.fetch("https://tail-monitor.internal/ingest", {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        "x-tail-monitor-source": scriptName,
      },
      body: JSON.stringify({
        script: scriptName,
        outcome: meta.outcome || "exception",
        error: safeError,
        path: safePath,
        status: meta.status ?? 500,
        timestamp: new Date().toISOString(),
      }),
    });
    await resp.body?.cancel?.().catch(() => {});
  } catch {
    // Best-effort crash reporting must never throw back into the Worker error path.
  }
}
