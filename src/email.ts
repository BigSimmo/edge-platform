import type { EmailEventRow, EmailIngestInput, EmailIngestResult, Env, IntakeMessage } from "./types";
import { matchesClinicalPolicy, noticeBlocked, redactSecrets } from "./security";
import { NUMBER_HIDDEN, lightCheck, lightText } from "./vendor/light/light-filter.mjs";
import { getHubState } from "./state";
import { sendTelegramAlert } from "./monitor";
import { applyPriorityFloor, classifyWebhookAlertCategory } from "./alertBudget";
import { raiseToFloor, summarizeNonClinicalTriage } from "./triage";

const MARKETING_NOISE_PATTERNS: RegExp[] = [
  /\bunsubscribe\b/i,
  /\bmanage\s+(?:your\s+)?(?:email\s+)?preferences\b/i,
  /\bopt[\s-]*out\b/i,
  /\bview\s+(?:this\s+email\s+)?in\s+(?:your\s+)?browser\b/i,
  /\bpromotional\b/i,
  /\bnewsletter\b/i,
  /\bspecial\s+offer\b/i,
  /\bdiscount\s+code\b/i,
];

/** Plain reports of a fault. Narrower than the alert words below, which sales mail also uses ("Urgent", "prices down"). */
const BROKEN_SUBJECT_PATTERN =
  /\b(?:fail(?:ed|ure|ures|ing)?|errors?|outage|(?:is|are|was|went|site|server|service|host|monitor) down|offline|unreachable|crash(?:ed)?|timed out|breach(?:ed)?|vulnerabilit(?:y|ies)|cve-\d+|suspended|did not (?:complete|finish|run|start)|not responding|backup (?:was )?missed|missed backup|(?:certificate|domain|key|token|password)\b.{0,40}\bexpir(?:ed|es|ing))\b/i;

/**
 * Counts of nothing: "no errors", "12 ok, 0 failed", "errors: 0", "0 of 12 jobs failed". A 0 can also be a name or a
 * bad result ("Node-0 failed", "Disk: 0 failed", "Backup error: 0 files copied"), so when in doubt it stays a fault.
 */
const NOTHING_WRONG_PATTERNS: RegExp[] = [
  /\b(?:no|zero|without)(?: (?:new|known|critical|reported|security))? (?:failed|failures?|errors?|outages?|vulnerabilit(?:y|ies)|breach(?:es)?)\b/gi,
  /(?:^\s*|[,;(]\s*|\b(?:with|and)\s+|\b(?:ok|passed|succeeded|completed?|finished|done)\s*[:/-]?\s*)0 (?:failed|failures?|errors?|vulnerabilities)\b/gi,
  /(?::|\s-)\s+0 (?:failures|errors|vulnerabilities)\b/gi,
  /\b(?:failed|failures|errors)\s*[:=]\s*0(?=\s*(?:\.?\s*$|[,;|)\]]|\w+\s*[:=]))/gi,
  /\b0 (?:out )?of \d+ (?:\w+ ){0,3}(?:failed|failures?|errors?)\b/gi,
  /(?:^\s*|[,;:(]\s*|\s-\s+)0\/\d+ (?:\w+ ){0,3}(?:failed|failures?|errors?)\b/gi,
  /\b(?:error|failure)-free\b/gi,
  /\b(?:incident|outage|issue|problem|alert|downtime)\s+(?:(?:is|was|has|been|now)\s+)*(?:resolved|recovered|restored|fixed|cleared|over(?=\s*(?:$|[.,;:!)])))\b/gi,
];
const RESOLVED_SUBJECT_PATTERN =
  /^[^a-z0-9[]*(?:(?:re|fwd?)\s*:\s*|\[[^\]]*\]\s*)*(?:\[(?:resolved|recovered|restored|fixed)\]|(?:(?:incident|outage|issue|problem|alert|downtime)\s+)?(?:resolved|recovered|restored|fixed)(?:\s*[:|]|\s+-\s))/i;
const NOT_OVER_PATTERN = /\b(?:still|again|remains|new:)(?!\w)/i;
const BACK_UP_PATTERN = /\bis (?:now )?(?:back )?(?:up|online)\b/i;

/** The subject itself reports something broken now. */
function reportsFault(subject: string): boolean {
  if (RESOLVED_SUBJECT_PATTERN.test(subject) && !NOT_OVER_PATTERN.test(subject)) return false;
  let text = NOTHING_WRONG_PATTERNS.reduce((t, re) => t.replace(re, " "), subject);
  if (BACK_UP_PATTERN.test(text)) text = text.replace(/\((?:it )?was (?:down|offline|unreachable)\b/gi, " ");
  return BROKEN_SUBJECT_PATTERN.test(text);
}

const ACTIONABLE_ALERT_PATTERNS: RegExp[] = [
  /\b(error|fail|failed|failure|down|outage|alert|critical|urgent|warning|exception|crash|timeout)\b/i,
  /\b(500|502|503|504|429)\b/,
  /\b(security|vulnerability|cve-|dependabot|expired|expiring|quota|rate[\s-]*limit|incident|suspended)\b/i,
  /\b(deploy|deployment|workflow|build|sentry|railway|cloudflare|github|paperclip|openclaw|hermes|cron|backup|ssl|tls|dns)\b/i,
  /\b(action\s+required|billing|invoice)\b/i,
];

function normalizeHeaders(headers?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  for (const [k, v] of Object.entries(headers)) {
    if (typeof v === "string") {
      out[k.toLowerCase().trim()] = v.trim();
    }
  }
  return out;
}

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decodeHtmlEntities(input: string): string {
  return input.replace(/&(?:#0*([1-9]\d{0,6}|0)|#x0*([1-9a-f][0-9a-f]{0,5}|0)|([a-z]+));/gi, (match, dec?: string, hex?: string, named?: string) => {
    if (dec !== undefined) {
      const code = Number.parseInt(dec, 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (hex !== undefined) {
      const code = Number.parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (named !== undefined) {
      return NAMED_HTML_ENTITIES[named.toLowerCase()] ?? match;
    }
    return match;
  });
}

function stripHtml(html: string): string {
  const stripped = html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ");
  return decodeHtmlEntities(decodeHtmlEntities(stripped))
    .replace(/\s+/g, " ")
    .trim();
}

function maskBlockedAddress(addr: string): string {
  const at = addr.indexOf("@");
  if (at <= 0) return "[REDACTED]";
  return `[REDACTED]@${addr.slice(at + 1).slice(0, 80)}`;
}

/** Mail source that arrives undecoded: reads inside HTML tags and =XX codes too, and changes only what holds a number or password. */
function hideInMarkup(text: string): string {
  return text
    .replace(/<[^<>\n]{1,2000}>/g, (tag) => (lightCheck(tag.slice(1, -1)).blocked ? NUMBER_HIDDEN : tag))
    .split("\n").map((line) => {
      if (!/=[0-9A-F]{2}/i.test(line)) return line;
      const read = line.replace(/=([0-9A-F]{2})/gi, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
      return lightCheck(read).blocked ? lightText(read) : line;
    }).join("\n");
}

function hasClinicalPolicyViolation(
  from: string,
  to: string,
  subject: string,
  bodyText: string,
  headers: Record<string, string>,
): boolean {
  const combined = [from, to, subject, bodyText, ...Object.values(headers)].join("\n");
  return matchesClinicalPolicy(combined);
}

function isMarketingNoise(subject: string, bodyText: string, headers: Record<string, string>): boolean {
  if (MARKETING_NOISE_PATTERNS.some((re) => re.test(subject))) return true;
  // Backup and uptime services send through bulk mailers, so neither that nor an unsubscribe line drops a plain fault.
  if (BROKEN_SUBJECT_PATTERN.test(subject)) return false;
  if (headers["list-unsubscribe"] || headers["list-unsubscribe-post"]) {
    return true;
  }
  const precedence = (headers["precedence"] || "").toLowerCase();
  if (precedence === "bulk" || precedence === "list" || precedence === "junk") {
    return true;
  }
  return MARKETING_NOISE_PATTERNS.some((re) => re.test(bodyText));
}

function determinePriority(subject: string, bodyText: string): IntakeMessage["priority"] {
  const text = `${subject}\n${bodyText}`;
  if (/\b(critical|fatal|outage|down|breach|502|503|504)\b/i.test(text)) {
    return "critical";
  }
  if (/\b(error|fail|failed|failure|crash|urgent|alert|exception|timeout|security|cve-)\b/i.test(text)) {
    return "high";
  }
  return "normal";
}

const REFUSED_NOTICE_KEY = "email:refused-notice";
const REFUSED_NOTICE_GAP_SECONDS = 6 * 3600;

/** Says that a clinical email was refused, with nothing from it. At most once in 6 hours, so a run of them can't flood. */
async function alertRefusedEmail(env: Env): Promise<boolean> {
  if (await env.OAUTH_KV?.get(REFUSED_NOTICE_KEY).catch(() => null)) return false;
  const sent = await sendTelegramAlert(
    env,
    "AMBER: The hub refused an email because it may hold patient details.\nDetails withheld: nothing from it was kept or sent on.\nIf you were expecting a notice, check with the service that sends it. More refused emails in the next 6 hours won't be announced.",
    { category: "phi_stop", retryRefused: true },
  ).catch(() => false);
  if (sent) await env.OAUTH_KV?.put(REFUSED_NOTICE_KEY, "1", { expirationTtl: REFUSED_NOTICE_GAP_SECONDS }).catch(() => {});
  return sent;
}

export async function ingestStructuredEmail(env: Env, input: EmailIngestInput): Promise<EmailIngestResult> {
  const from = typeof input.from === "string" ? input.from.trim() : "";
  const to = typeof input.to === "string" && input.to.trim() ? input.to.trim() : "edge@joshsimpson.me";
  const subject = typeof input.subject === "string" ? input.subject.trim() : "";
  const textBody = typeof input.text === "string" ? input.text.trim() : "";
  const htmlBodyText = typeof input.html === "string" ? stripHtml(input.html) : "";
  const rawBody = textBody || htmlBodyText || "";
  const policyBody = [textBody, htmlBodyText].filter(Boolean).join("\n");
  const headers = normalizeHeaders(input.headers);
  const dryRun = input.dryRun === true;
  const target: IntakeMessage["target"] = input.target === "inbox" ? "inbox" : "paperclip";
  const id = `em_${crypto.randomUUID()}`;
  const receivedAt = new Date().toISOString();
  const state = getHubState(env);

  if (hasClinicalPolicyViolation(from, to, subject, policyBody, headers)) {
    const event: EmailEventRow = {
      id,
      received_at: receivedAt,
      from_addr: maskBlockedAddress(from),
      to_addr: maskBlockedAddress(to),
      subject: "[BLOCKED_CLINICAL_POLICY]",
      accepted: 0,
      reason: "blocked_clinical_policy",
      summary: "Blocked by WA Health / clinical privacy policy",
    };
    await state.recordEmailEvent(event);
    return {
      ok: true,
      id,
      accepted: false,
      reason: "blocked_clinical_policy",
      queued: false,
      dryRun,
      alertSent: dryRun ? false : await alertRefusedEmail(env),
      event,
    };
  }

  const safeFrom = redactSecrets(from || "unknown@sender").slice(0, 160);
  const safeTo = redactSecrets(to).slice(0, 160);
  const safeSubject = redactSecrets(subject || "(no subject)").slice(0, 200);
  const safeBody = redactSecrets(hideInMarkup(rawBody) || safeSubject).slice(0, 3500);

  if (isMarketingNoise(subject, rawBody, headers)) {
    const event: EmailEventRow = {
      id,
      received_at: receivedAt,
      from_addr: safeFrom,
      to_addr: safeTo,
      subject: safeSubject,
      accepted: 0,
      reason: "filtered_marketing_noise",
      summary: `Dropped marketing/list email from ${safeFrom}`.slice(0, 300),
    };
    await state.recordEmailEvent(event);
    return {
      ok: true,
      id,
      accepted: false,
      reason: "filtered_marketing_noise",
      queued: false,
      dryRun,
      alertSent: false,
      event,
    };
  }

  const isActionable = reportsFault(subject) || ACTIONABLE_ALERT_PATTERNS.some((re) => re.test(`${subject}\n${rawBody}`));
  if (!isActionable) {
    const event: EmailEventRow = {
      id,
      received_at: receivedAt,
      from_addr: safeFrom,
      to_addr: safeTo,
      subject: safeSubject,
      accepted: 0,
      reason: "filtered_non_actionable",
      summary: `Dropped non-actionable email from ${safeFrom}: ${safeSubject}`.slice(0, 300),
    };
    await state.recordEmailEvent(event);
    return {
      ok: true,
      id,
      accepted: false,
      reason: "filtered_non_actionable",
      queued: false,
      dryRun,
      alertSent: false,
      event,
    };
  }

  const triage = await summarizeNonClinicalTriage(env, {
    source: "email",
    title: safeSubject,
    text: safeBody,
  });
  const safeTriageSummary = noticeBlocked(triage.summary)
    ? "[REDACTED_CLINICAL_POLICY]"
    : triage.summary;
  const assessed = triage.urgency || determinePriority(subject, rawBody);
  // The AI may not rank a plain fault low enough to go unseen.
  const priority = reportsFault(subject) ? raiseToFloor(assessed, "high") : assessed;
  const reason = dryRun ? "dry_run" : "queued";
  const summaryText = `[${priority}] from=${safeFrom} | ${safeSubject} | ${safeTriageSummary}`.slice(0, 300);

  const event: EmailEventRow = {
    id,
    received_at: receivedAt,
    from_addr: safeFrom,
    to_addr: safeTo,
    subject: safeSubject,
    accepted: 1,
    reason,
    summary: summaryText,
  };
  await state.recordEmailEvent(event);

  if (dryRun) {
    return {
      ok: true,
      id,
      accepted: true,
      reason: "dry_run",
      queued: false,
      dryRun: true,
      alertSent: false,
      event,
    };
  }

  await env.INTAKE_QUEUE.send({
    id,
    source: "email",
    title: `[email] ${safeSubject}`.slice(0, 200),
    body: `From: ${safeFrom}\nTo: ${safeTo}\nSubject: ${safeSubject}\nAI Triage (${priority}, ${triage.model}): ${safeTriageSummary}\n\n${safeBody}`.slice(
      0,
      4000,
    ),
    priority,
    target,
  });

  let alertSent = false;
  if (priority === "high" || priority === "critical") {
    // Only `high` may be ROUTINE; critical, or content that reads as an outage / leak /
    // failed backup or restore, is INSTANT. Unclear content stays routine only at `high`.
    const contentCategory = classifyWebhookAlertCategory("email", "email", `${safeSubject} ${safeTriageSummary}`);
    const category = applyPriorityFloor(
      contentCategory === "unknown" ? "email_notice" : contentCategory,
      priority === "high" ? "high" : null,
    );
    alertSent = await sendTelegramAlert(
      env,
      `[EMAIL:${priority.toUpperCase()}] ${safeSubject}\nFrom: ${safeFrom}\n${safeTriageSummary}`,
      {
        category,
        digestText: `${priority === "critical" ? "Critical" : "High-priority"} inbound email queued in inbox`,
        // The subject above is cut at 200 characters; protected wording anywhere in it still counts.
        fullText: `${subject ?? ""} ${safeTriageSummary}`,
        retryRefused: true,
      },
    );
  }

  return {
    ok: true,
    id,
    accepted: true,
    reason: "queued",
    queued: true,
    dryRun: false,
    alertSent,
    event,
  };
}

function decodeBase64Utf8(encoded: string): string {
  const clean = encoded.replace(/\s+/g, "");
  if (!clean) return "";
  try {
    const bin = atob(clean.slice(0, 65536));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder("utf-8", { fatal: false, ignoreBOM: false }).decode(bytes);
  } catch {
    return encoded;
  }
}

function decodeQuotedPrintableUtf8(encoded: string): string {
  const unfolded = encoded.replace(/=\r?\n/g, "");
  const bytes: number[] = [];
  for (let i = 0; i < unfolded.length; i++) {
    if (unfolded[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(unfolded.slice(i + 1, i + 3))) {
      bytes.push(Number.parseInt(unfolded.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      const ch = unfolded.charCodeAt(i);
      if (ch < 128) {
        bytes.push(ch);
      } else {
        for (const b of new TextEncoder().encode(unfolded[i])) bytes.push(b);
      }
    }
  }
  return new TextDecoder("utf-8", { fatal: false, ignoreBOM: false }).decode(new Uint8Array(bytes));
}

function unfoldHeaders(headers: string): string {
  return headers.replace(/\r?\n[ \t]+/g, " ");
}

const MAX_RAW_EMAIL_BYTES = 65536;
const MAX_BOUNDARY_SPLITS = 8;
const MAX_TOTAL_SPLIT_BYTES_BUDGET = 10 * MAX_RAW_EMAIL_BYTES;
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false });

interface TextSpan {
  start: number;
  end: number;
}

interface PrimarySegment {
  kind: "part" | "outer" | "ambiguous";
  start: number;
  end: number;
  text: string;
}

interface BoundaryOccurrence {
  partEnd: number;
  delimEnd: number;
  close: boolean;
}

interface DecodePartResult {
  text: string;
  transformed: boolean;
  b64Decoded: boolean;
  qpDecoded: boolean;
  htmlStripped: boolean;
  mpDecoded: boolean;
  nonTextSkipped: boolean;
  budgetSkipped: boolean;
  mayEraseEnclosed: boolean;
  mpActiveEndOffset?: number;
}

interface ExtractMetaResult {
  text: string;
  mayEraseEnclosed: boolean;
  activeEndOffset: number;
}

interface SplitContext {
  bytesRemaining: number;
  decodeCache: Map<string, DecodePartResult>;
}

interface MimeSplitResult {
  preamble: string;
  parts: string[];
  epilogue: string;
  closedEnd?: number;
  outerSegments?: string[];
  interruptedBoundaries?: string[];
  primarySegments?: PrimarySegment[];
  boundaryOccs?: Map<string, BoundaryOccurrence[]>;
}

interface MultipartHeaderInfo {
  hasMultipart: boolean;
  boundaries: string[];
}

function hexVal(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

function stripRfc2231Prefix(raw: string): string {
  const q1 = raw.indexOf("'");
  const q2 = q1 >= 0 ? raw.indexOf("'", q1 + 1) : -1;
  return q2 >= 0 ? raw.slice(q2 + 1) : raw;
}

function pushNonAsciiUtf8(bytes: number[], text: string, i: number, code: number): number {
  if (code < 0x800) {
    bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    return i;
  }
  if (code >= 0xd800 && code <= 0xdbff) {
    if (i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        bytes.push(
          0xf0 | (cp >> 18),
          0x80 | ((cp >> 12) & 0x3f),
          0x80 | ((cp >> 6) & 0x3f),
          0x80 | (cp & 0x3f),
        );
        return i + 1;
      }
    }
    bytes.push(0xef, 0xbf, 0xbd);
    return i;
  }
  if (code >= 0xdc00 && code <= 0xdfff) {
    bytes.push(0xef, 0xbf, 0xbd);
    return i;
  }
  bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
  return i;
}

function appendUtf8Bytes(bytes: number[], text: string): void {
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes.push(code);
    else i = pushNonAsciiUtf8(bytes, text, i, code);
  }
}

function appendRfc2231Bytes(bytes: number[], raw: string, stripCharsetLang: boolean): void {
  const payload = stripCharsetLang ? stripRfc2231Prefix(raw) : raw;
  if (!payload) return;
  if (!payload.includes("%")) {
    appendUtf8Bytes(bytes, payload);
    return;
  }
  const len = payload.length;
  for (let i = 0; i < len; i++) {
    const code = payload.charCodeAt(i);
    if (code === 37 && i + 2 < len) {
      const v1 = hexVal(payload.charCodeAt(i + 1));
      const v2 = hexVal(payload.charCodeAt(i + 2));
      if (v1 >= 0 && v2 >= 0) {
        bytes.push((v1 << 4) | v2);
        i += 2;
        continue;
      }
    }
    if (code < 0x80) bytes.push(code);
    else i = pushNonAsciiUtf8(bytes, payload, i, code);
  }
}

function decodeRfc2231Value(raw: string, stripCharsetLang: boolean): string {
  const payload = stripCharsetLang ? stripRfc2231Prefix(raw) : raw;
  if (!payload) return "";
  if (!payload.includes("%")) return UTF8_DECODER.decode(UTF8_ENCODER.encode(payload));
  const bytes: number[] = [];
  appendRfc2231Bytes(bytes, payload, false);
  return UTF8_DECODER.decode(new Uint8Array(bytes));
}

function addBoundaryCandidate(out: string[], seen: Set<string>, raw: string, preserveWhitespace = false): void {
  if (!raw || raw.includes("\r") || raw.includes("\n")) return;
  const trimmed = raw.trim();
  if (!trimmed) return;
  if (preserveWhitespace && raw !== trimmed && !seen.has(raw)) {
    seen.add(raw);
    out.push(raw);
  }
  if (!seen.has(trimmed)) {
    seen.add(trimmed);
    out.push(trimmed);
  }
}

function readQuotedParamValue(
  s: string,
  start: number,
): { value: string; closed: boolean; hasTrailingGarbage: boolean; nextIndex: number } {
  let i = start + 1;
  let segStart = i;
  let value = "";
  let closed = false;
  while (i < s.length) {
    const ch = s.charCodeAt(i);
    if (ch === 92 && i + 1 < s.length) {
      value += s.slice(segStart, i) + s[i + 1];
      i += 2;
      segStart = i;
    } else if (ch === 34) {
      value += s.slice(segStart, i);
      closed = true;
      i++;
      break;
    } else {
      i++;
    }
  }
  if (!closed) value += s.slice(segStart, i);
  let hasTrailingGarbage = false;
  while (i < s.length && s.charCodeAt(i) !== 59) {
    const ch = s.charCodeAt(i);
    if (ch !== 32 && ch !== 9) hasTrailingGarbage = true;
    i++;
  }
  return { value, closed, hasTrailingGarbage, nextIndex: i };
}

function parseBoundaryParams(paramStr: string, out: string[], seen: Set<string>): void {
  const len = paramStr.length;
  let i = 0;
  const continuations = new Map<number, { value: string; encoded: boolean }>();
  while (i < len) {
    while (i < len && (paramStr[i] === " " || paramStr[i] === "\t" || paramStr[i] === ";")) i++;
    if (i >= len) break;
    const nameStart = i;
    while (i < len && paramStr[i] !== "=" && paramStr[i] !== ";") i++;
    const name = paramStr.slice(nameStart, i).trim().toLowerCase();
    if (i >= len || paramStr[i] !== "=") {
      if (i < len && paramStr[i] === ";") i++;
      continue;
    }
    i++;
    while (i < len && (paramStr[i] === " " || paramStr[i] === "\t")) i++;
    let value = "";
    let wasQuoted = false;
    let closedQuote = true;
    let hasTrailingGarbage = false;
    let valQuoteStart = -1;
    let rawSpanEnd = i;
    if (i < len && paramStr[i] === '"') {
      wasQuoted = true;
      valQuoteStart = i;
      const q = readQuotedParamValue(paramStr, i);
      value = q.value;
      closedQuote = q.closed;
      hasTrailingGarbage = q.hasTrailingGarbage;
      rawSpanEnd = q.nextIndex;
      i = q.nextIndex;
    } else {
      const valStart = i;
      while (i < len && paramStr[i] !== ";") i++;
      value = paramStr.slice(valStart, i);
      rawSpanEnd = i;
    }
    if (i < len && paramStr[i] === ";") i++;

    const malformedQuote = wasQuoted && (!closedQuote || hasTrailingGarbage);
    if (name === "boundary") {
      addBoundaryCandidate(out, seen, value, wasQuoted);
      if (malformedQuote) {
        const semiIdx = value.indexOf(";");
        if (semiIdx > 0) addBoundaryCandidate(out, seen, value.slice(0, semiIdx), wasQuoted);
      } else if (!wasQuoted) {
        const trimmed = value.trim();
        const parenIdx = trimmed.indexOf("(");
        if (parenIdx > 0) addBoundaryCandidate(out, seen, trimmed.slice(0, parenIdx));
      }
    } else if (name === "boundary*") {
      const rawVal = malformedQuote && value.includes(";") ? value.slice(0, value.indexOf(";")) : value;
      addBoundaryCandidate(out, seen, decodeRfc2231Value(wasQuoted ? rawVal : rawVal.trim(), true), true);
    } else if (name.startsWith("boundary*")) {
      const suffix = name.slice(9);
      const isEncoded = suffix.endsWith("*");
      const digits = isEncoded ? suffix.slice(0, -1) : suffix;
      if (digits.length > 0 && /^\d+$/.test(digits)) {
        const idx = Number.parseInt(digits, 10);
        if (Number.isSafeInteger(idx) && !continuations.has(idx)) {
          const segVal = malformedQuote && value.includes(";") ? value.slice(0, value.indexOf(";")) : value;
          continuations.set(idx, { value: wasQuoted ? segVal : segVal.trim(), encoded: isEncoded });
        }
      }
    }

    if (malformedQuote && valQuoteStart >= 0) {
      const semiInSpan = paramStr.indexOf(";", valQuoteStart + 1);
      if (semiInSpan >= 0 && semiInSpan < rawSpanEnd) {
        i = semiInSpan + 1;
      }
    }
  }
  if (continuations.size > 0) {
    const indices = Array.from(continuations.keys()).sort((a, b) => a - b);
    const bytes: number[] = [];
    for (let k = 0; k < indices.length; k++) {
      const seg = continuations.get(indices[k])!;
      if (seg.encoded) {
        appendRfc2231Bytes(bytes, seg.value, k === 0 && indices[k] === 0);
      } else {
        appendUtf8Bytes(bytes, seg.value);
      }
    }
    addBoundaryCandidate(out, seen, UTF8_DECODER.decode(new Uint8Array(bytes)), true);
  }
}

function extractMultipartInfo(unfoldedHeaders: string): MultipartHeaderInfo {
  const boundaries: string[] = [];
  const seen = new Set<string>();
  let hasMultipart = false;
  let lineStart = 0;
  while (lineStart <= unfoldedHeaders.length) {
    const nlIdx = unfoldedHeaders.indexOf("\n", lineStart);
    const rawLineEnd = nlIdx === -1 ? unfoldedHeaders.length : nlIdx;
    const lineEnd = rawLineEnd > lineStart && unfoldedHeaders.charCodeAt(rawLineEnd - 1) === 13 ? rawLineEnd - 1 : rawLineEnd;
    const line = unfoldedHeaders.slice(lineStart, lineEnd);
    const colonIdx = line.indexOf(":");
    if (colonIdx > 0 && line.slice(0, colonIdx).replace(/[ \t]+$/, "").toLowerCase() === "content-type") {
      const ctVal = line.slice(colonIdx + 1);
      const semiIdx = ctVal.indexOf(";");
      const mediaType = (semiIdx >= 0 ? ctVal.slice(0, semiIdx) : ctVal).trim().toLowerCase();
      if (mediaType.startsWith("multipart/")) {
        hasMultipart = true;
        if (semiIdx >= 0) parseBoundaryParams(ctVal.slice(semiIdx + 1), boundaries, seen);
      }
    }
    if (nlIdx === -1) break;
    lineStart = nlIdx + 1;
  }
  return { hasMultipart, boundaries };
}

function splitMimeParts(body: string, boundary: string): MimeSplitResult | null {
  if (!boundary || boundary.includes("\r") || boundary.includes("\n")) return null;
  const needle = `--${boundary}`;
  const needleLen = needle.length;
  if (needleLen > body.length) return null;
  const parts: string[] = [];
  let preamble = "";
  let epilogue = "";
  let lastEnd = -1;
  let closed = false;
  let closedEnd = body.length;
  let lineStart = 0;
  const maxStart = body.length - needleLen;
  while (lineStart <= maxStart) {
    const nlIdx = body.indexOf("\n", lineStart);
    const rawLineEnd = nlIdx === -1 ? body.length : nlIdx;
    const lineEnd = rawLineEnd > lineStart && body.charCodeAt(rawLineEnd - 1) === 13 ? rawLineEnd - 1 : rawLineEnd;
    if (
      lineEnd - lineStart >= needleLen &&
      body.charCodeAt(lineStart) === 45 &&
      body.charCodeAt(lineStart + 1) === 45 &&
      body.startsWith(needle, lineStart)
    ) {
      let p = lineStart + needleLen;
      let isClosing = false;
      if (p + 1 < lineEnd && body.charCodeAt(p) === 45 && body.charCodeAt(p + 1) === 45) {
        isClosing = true;
        p += 2;
      }
      while (p < lineEnd && (body.charCodeAt(p) === 32 || body.charCodeAt(p) === 9)) p++;
      if (p === lineEnd) {
        const partEnd =
          lineStart === 0 ? 0 : lineStart >= 2 && body.charCodeAt(lineStart - 2) === 13 ? lineStart - 2 : lineStart - 1;
        if (lastEnd < 0) preamble = partEnd > 0 ? body.slice(0, partEnd) : "";
        else parts.push(partEnd > lastEnd ? body.slice(lastEnd, partEnd) : "");
        const delimEnd = nlIdx === -1 ? body.length : nlIdx + 1;
        if (isClosing) {
          closed = true;
          closedEnd = delimEnd;
          epilogue = delimEnd < body.length ? body.slice(delimEnd) : "";
          break;
        }
        lastEnd = delimEnd;
      }
    }
    if (nlIdx === -1) break;
    lineStart = nlIdx + 1;
  }
  if (lastEnd < 0) return null;
  if (!closed && lastEnd < body.length) parts.push(body.slice(lastEnd));
  return parts.length > 0 ? { preamble, parts, epilogue, closedEnd } : null;
}

interface BoundaryLineHit {
  opening: boolean;
  closing: boolean;
  opened?: string[];
  closed?: string[];
}

function scanBoundaryLine(
  body: string,
  lineStart: number,
  lineEnd: number,
  boundarySet: Set<string>,
  outMatched?: string[],
  outSeen?: Set<string>,
  trackNames = false,
): BoundaryLineHit | null {
  if (lineEnd - lineStart < 3 || body.charCodeAt(lineStart) !== 45 || body.charCodeAt(lineStart + 1) !== 45) {
    return null;
  }
  let trimmedEnd = lineEnd;
  while (trimmedEnd > lineStart + 2 && (body.charCodeAt(trimmedEnd - 1) === 32 || body.charCodeAt(trimmedEnd - 1) === 9)) {
    trimmedEnd--;
  }
  const rawFull = body.slice(lineStart + 2, lineEnd);
  const rawTrimmed = trimmedEnd === lineEnd ? rawFull : body.slice(lineStart + 2, trimmedEnd);
  let opening = false;
  let closing = false;
  let opened: string[] | undefined;
  let closed: string[] | undefined;
  if (boundarySet.has(rawFull)) {
    opening = true;
    if (trackNames) (opened ??= []).push(rawFull);
    if (outMatched && outSeen && !outSeen.has(rawFull)) {
      outSeen.add(rawFull);
      outMatched.push(rawFull);
    }
  }
  if (rawTrimmed !== rawFull && boundarySet.has(rawTrimmed)) {
    opening = true;
    if (trackNames) (opened ??= []).push(rawTrimmed);
    if (outMatched && outSeen && !outSeen.has(rawTrimmed)) {
      outSeen.add(rawTrimmed);
      outMatched.push(rawTrimmed);
    }
  }
  if (rawTrimmed.length > 2 && rawTrimmed.endsWith("--")) {
    const base = rawTrimmed.slice(0, -2);
    if (boundarySet.has(base)) {
      closing = true;
      if (trackNames) (closed ??= []).push(base);
      if (outMatched && outSeen && !outSeen.has(base)) {
        outSeen.add(base);
        outMatched.push(base);
      }
    }
  }
  return opening || closing ? (trackNames ? { opening, closing, opened, closed } : { opening, closing }) : null;
}

function findMatchingBoundaries(body: string, boundaries: string[]): string[] {
  const boundarySet = new Set(boundaries);
  const matched: string[] = [];
  const matchedSet = new Set<string>();
  let lineStart = 0;
  while (lineStart < body.length) {
    const nlIdx = body.indexOf("\n", lineStart);
    const rawLineEnd = nlIdx === -1 ? body.length : nlIdx;
    const lineEnd = rawLineEnd > lineStart && body.charCodeAt(rawLineEnd - 1) === 13 ? rawLineEnd - 1 : rawLineEnd;
    scanBoundaryLine(body, lineStart, lineEnd, boundarySet, matched, matchedSet);
    if (nlIdx === -1) break;
    lineStart = nlIdx + 1;
  }
  return matched;
}

function hasQpSequenceAfterBoundary(body: string, boundarySet: Set<string>): boolean {
  let lineStart = 0;
  let afterBoundary = false;
  while (lineStart < body.length) {
    const nlIdx = body.indexOf("\n", lineStart);
    const rawLineEnd = nlIdx === -1 ? body.length : nlIdx;
    const lineEnd = rawLineEnd > lineStart && body.charCodeAt(rawLineEnd - 1) === 13 ? rawLineEnd - 1 : rawLineEnd;
    if (scanBoundaryLine(body, lineStart, lineEnd, boundarySet)) {
      if (nlIdx === -1) break;
      const nextStart = nlIdx + 1;
      const nextNl = body.indexOf("\n", nextStart);
      const nextRawEnd = nextNl === -1 ? body.length : nextNl;
      const nextEnd = nextRawEnd > nextStart && body.charCodeAt(nextRawEnd - 1) === 13 ? nextRawEnd - 1 : nextRawEnd;
      const firstLine = body.slice(nextStart, nextEnd);
      afterBoundary = !/^(?:content-(?:type|transfer-encoding|disposition)|mime-version)[ \t]*:/i.test(firstLine);
      lineStart = nextStart;
      continue;
    }
    if (afterBoundary && /=(?:[0-9A-Fa-f]{2}|$)/.test(body.slice(lineStart, lineEnd))) {
      return true;
    }
    if (nlIdx === -1) break;
    lineStart = nlIdx + 1;
  }
  return false;
}

function extractCte(unfolded: string): string {
  const cteMatch = /^content-transfer-encoding[ \t]*:\s*([^\r\n;]+)/im.exec(unfolded);
  return cteMatch ? cteMatch[1].trim().toLowerCase() : "";
}

function extractCt(unfolded: string): string {
  const ctMatch = /^content-type[ \t]*:\s*([^\r\n;]+)/im.exec(unfolded);
  return ctMatch ? ctMatch[1].trim().toLowerCase() : "text/plain";
}

function addCoveredSpan(spans: TextSpan[], start: number, end: number): void {
  if (end <= start) return;
  let i = 0;
  while (i < spans.length && spans[i].end < start) i++;
  let mergedStart = start;
  let mergedEnd = end;
  let j = i;
  while (j < spans.length && spans[j].start <= mergedEnd) {
    if (spans[j].start < mergedStart) mergedStart = spans[j].start;
    if (spans[j].end > mergedEnd) mergedEnd = spans[j].end;
    j++;
  }
  spans.splice(i, j - i, { start: mergedStart, end: mergedEnd });
}

function getUncoveredSubspans(spans: TextSpan[], start: number, end: number): TextSpan[] {
  if (end <= start) return [];
  const out: TextSpan[] = [];
  let cursor = start;
  for (const s of spans) {
    if (s.end <= cursor) continue;
    if (s.start >= end) break;
    if (s.start > cursor) out.push({ start: cursor, end: s.start });
    if (s.end > cursor) cursor = s.end;
    if (cursor >= end) return out;
  }
  if (cursor < end) out.push({ start: cursor, end });
  return out;
}

function isSpanCovered(spans: TextSpan[], start: number, end: number): boolean {
  if (end <= start) return true;
  for (const s of spans) {
    if (s.end <= start) continue;
    return s.start <= start && s.end >= end;
  }
  return false;
}

function splitOnAnyBoundary(body: string, boundarySet: Set<string>): MimeSplitResult | null {
  const parts: string[] = [];
  const outerSegments: string[] = [];
  const primarySegments: PrimarySegment[] = [];
  const trackInterrupted = boundarySet.size <= MAX_BOUNDARY_SPLITS;
  const interruptedSet = trackInterrupted ? new Set<string>() : null;
  const boundaryOccs = trackInterrupted ? new Map<string, BoundaryOccurrence[]>() : null;
  const closedBoundaries = trackInterrupted ? new Set<string>() : null;
  let openBoundaries: string[] = [];
  let preamble = "";
  let lastEnd = -1;
  let state: "none" | "part" | "outer" | "ambiguous" = "none";
  let lineStart = 0;
  while (lineStart < body.length) {
    const nlIdx = body.indexOf("\n", lineStart);
    const rawLineEnd = nlIdx === -1 ? body.length : nlIdx;
    const lineEnd = rawLineEnd > lineStart && body.charCodeAt(rawLineEnd - 1) === 13 ? rawLineEnd - 1 : rawLineEnd;
    const hit = scanBoundaryLine(body, lineStart, lineEnd, boundarySet, undefined, undefined, trackInterrupted);
    if (hit) {
      const partEnd =
        lineStart === 0 ? 0 : lineStart >= 2 && body.charCodeAt(lineStart - 2) === 13 ? lineStart - 2 : lineStart - 1;
      const delimEnd = nlIdx === -1 ? body.length : nlIdx + 1;
      if (trackInterrupted && boundaryOccs && closedBoundaries) {
        if (hit.opened) {
          for (const b of hit.opened) {
            if (closedBoundaries.has(b)) continue;
            let list = boundaryOccs.get(b);
            if (!list) {
              list = [];
              boundaryOccs.set(b, list);
            }
            list.push({ partEnd, delimEnd, close: false });
          }
        }
        if (hit.closed) {
          for (const b of hit.closed) {
            if (closedBoundaries.has(b)) continue;
            let list = boundaryOccs.get(b);
            if (!list) {
              list = [];
              boundaryOccs.set(b, list);
            }
            list.push({ partEnd, delimEnd, close: true });
            closedBoundaries.add(b);
          }
        }
      }
      const seg = state !== "none" && partEnd > lastEnd ? body.slice(lastEnd, partEnd) : "";
      if (state === "none") {
        preamble = partEnd > 0 ? body.slice(0, partEnd) : "";
      } else {
        if (trackInterrupted && interruptedSet && (state === "part" || state === "ambiguous") && openBoundaries.length > 0) {
          const hasBlank = seg.length > 0 && (/^[ \t]*\r?\n/.test(seg) || seg.search(/\r?\n\r?\n/) >= 0);
          let needsBodyRecovery = false;
          if (hasBlank) {
            const { pHeaders } = parseMimePart(seg);
            if (pHeaders) {
              const unfolded = unfoldHeaders(pHeaders);
              needsBodyRecovery = extractMultipartInfo(unfolded).hasMultipart || extractCte(unfolded) === "quoted-printable";
            }
          }
          if (!hasBlank || needsBodyRecovery) {
            const closed = hit.closed;
            for (const b of openBoundaries) {
              if (!closed || !closed.includes(b)) {
                interruptedSet.add(b);
              }
            }
          }
        }
        if (seg) {
          primarySegments.push({ kind: state, start: lastEnd, end: partEnd, text: seg });
          if (state === "part") parts.push(seg);
          else if (state === "outer") outerSegments.push(seg);
          else {
            parts.push(seg);
            outerSegments.push(seg);
          }
        }
      }
      lastEnd = delimEnd;
      state = hit.opening && hit.closing ? "ambiguous" : hit.opening ? "part" : "outer";
      if (trackInterrupted) openBoundaries = hit.opened ?? [];
    }
    if (nlIdx === -1) break;
    lineStart = nlIdx + 1;
  }
  if (lastEnd < 0) return null;
  if (lastEnd < body.length) {
    const tail = body.slice(lastEnd);
    if (state !== "none") {
      primarySegments.push({ kind: state, start: lastEnd, end: body.length, text: tail });
    }
    if (state === "part") parts.push(tail);
    else if (state === "outer") outerSegments.push(tail);
    else if (state === "ambiguous") {
      parts.push(tail);
      outerSegments.push(tail);
    }
  }
  let closedEnd = body.length;
  if (boundaryOccs && closedBoundaries && closedBoundaries.size === boundarySet.size) {
    let maxCloseEnd = 0;
    for (const b of closedBoundaries) {
      const occs = boundaryOccs.get(b);
      if (occs && occs.length > 0) {
        const last = occs[occs.length - 1];
        if (last.close && last.delimEnd > maxCloseEnd) maxCloseEnd = last.delimEnd;
      }
    }
    if (maxCloseEnd > 0) closedEnd = maxCloseEnd;
  }
  const interruptedBoundaries =
    interruptedSet && interruptedSet.size > 0 ? Array.from(interruptedSet) : undefined;
  return parts.length > 0 || outerSegments.length > 0
    ? {
        preamble,
        parts,
        epilogue: outerSegments.join("\n"),
        closedEnd,
        outerSegments,
        interruptedBoundaries,
        primarySegments,
        boundaryOccs: boundaryOccs ?? undefined,
      }
    : null;
}

function parseMimePart(rawPart: string): { pHeaders: string; pBody: string } {
  if (/^[ \t]*\r?\n/.test(rawPart)) {
    return { pHeaders: "", pBody: rawPart.replace(/^[ \t]*\r?\n/, "") };
  }
  const pSplit = rawPart.search(/\r?\n\r?\n/);
  if (pSplit >= 0) {
    return {
      pHeaders: rawPart.slice(0, pSplit),
      pBody: rawPart.slice(pSplit).replace(/^\r?\n\r?\n/, ""),
    };
  }
  return { pHeaders: "", pBody: rawPart };
}

function decodePartContentDetailed(
  partHeaders: string,
  partBody: string,
  depth: number,
  ctx: SplitContext,
  allowMultipart = true,
  precomputedMp?: MultipartHeaderInfo,
  precomputedHasMultipart?: boolean,
): DecodePartResult {
  const unfolded = unfoldHeaders(partHeaders);
  const cte = extractCte(unfolded);
  const ct = extractCt(unfolded);
  const mp = allowMultipart
    ? (precomputedMp ?? extractMultipartInfo(unfolded))
    : undefined;
  const hasMultipart = mp ? mp.hasMultipart : (precomputedHasMultipart ?? false);
  const isMp = hasMultipart || ct.startsWith("multipart/");
  const shouldCache =
    partBody.length > 0 &&
    (isMp || (ct.startsWith("text/") && (cte === "base64" || cte === "quoted-printable" || ct === "text/html")));
  const cacheKey = shouldCache
    ? `${depth}\0${allowMultipart ? 1 : 0}\0${ct}\0${cte}\0${hasMultipart && mp ? `M${JSON.stringify(mp.boundaries)}` : "N"}\0${partBody}`
    : "";
  if (cacheKey) {
    const cached = ctx.decodeCache.get(cacheKey);
    if (cached) return cached;
  }
  if (isMp) {
    if (allowMultipart && depth < 5 && mp && mp.boundaries.length > 0) {
      if (ctx.bytesRemaining >= partBody.length) {
        const matched = findMatchingBoundaries(partBody, mp.boundaries);
        if (matched.length > 0) {
          const meta = extractPlainTextWithMeta(`${partHeaders}\r\n\r\n${partBody}`, depth + 1, ctx);
          const result: DecodePartResult = {
            text: meta.text,
            transformed: true,
            b64Decoded: false,
            qpDecoded: false,
            htmlStripped: false,
            mpDecoded: true,
            nonTextSkipped: false,
            budgetSkipped: false,
            mayEraseEnclosed: meta.mayEraseEnclosed,
            mpActiveEndOffset: meta.activeEndOffset,
          };
          if (cacheKey) ctx.decodeCache.set(cacheKey, result);
          return result;
        }
      } else {
        return {
          text: partBody,
          transformed: false,
          b64Decoded: false,
          qpDecoded: false,
          htmlStripped: false,
          mpDecoded: false,
          nonTextSkipped: false,
          budgetSkipped: true,
          mayEraseEnclosed: false,
        };
      }
    }
    const result: DecodePartResult = {
      text: partBody,
      transformed: false,
      b64Decoded: false,
      qpDecoded: false,
      htmlStripped: false,
      mpDecoded: false,
      nonTextSkipped: false,
      budgetSkipped: false,
      mayEraseEnclosed: false,
    };
    if (cacheKey) ctx.decodeCache.set(cacheKey, result);
    return result;
  }
  if (ct && !ct.startsWith("text/")) {
    return {
      text: "",
      transformed: false,
      b64Decoded: false,
      qpDecoded: false,
      htmlStripped: false,
      mpDecoded: false,
      nonTextSkipped: true,
      budgetSkipped: false,
      mayEraseEnclosed: true,
    };
  }
  let decoded = partBody;
  let b64Decoded = false;
  let qpDecoded = false;
  if (cte === "base64") {
    decoded = decodeBase64Utf8(partBody);
    b64Decoded = decoded !== partBody;
  } else if (cte === "quoted-printable") {
    decoded = decodeQuotedPrintableUtf8(partBody);
    qpDecoded = true;
  }
  const htmlStripped = ct === "text/html";
  const transformed = b64Decoded || qpDecoded || htmlStripped;
  const mayEraseEnclosed =
    (htmlStripped && /<(?:style|script)\b|<!--|<[^>\r\n]*[\r\n]/i.test(decoded)) ||
    (b64Decoded && (/\S[ \t]+\S/.test(partBody) || partBody.length > 65536));
  const result: DecodePartResult = {
    text: htmlStripped ? stripHtml(decoded) : decoded,
    transformed,
    b64Decoded,
    qpDecoded,
    htmlStripped,
    mpDecoded: false,
    nonTextSkipped: false,
    budgetSkipped: false,
    mayEraseEnclosed,
  };
  if (cacheKey) ctx.decodeCache.set(cacheKey, result);
  return result;
}

function extractPlainTextWithMeta(rawEmail: string, depth: number, ctx: SplitContext): ExtractMetaResult {
  const splitIdx = rawEmail.search(/\r?\n\r?\n/);
  const topHeaders = splitIdx >= 0 ? rawEmail.slice(0, splitIdx) : "";
  const unfoldedTopHeaders = unfoldHeaders(topHeaders);
  const body = splitIdx >= 0 ? rawEmail.slice(splitIdx).replace(/^\r?\n\r?\n/, "") : rawEmail;

  const { hasMultipart, boundaries } = extractMultipartInfo(unfoldedTopHeaders);
  if (boundaries.length > 0 && depth < 5 && ctx.bytesRemaining >= body.length) {
    const matched = boundaries.length === 1 ? boundaries : findMatchingBoundaries(body, boundaries);
    let split: MimeSplitResult | null = null;
    let usedMultiSplit = false;
    let matchedSet: Set<string> | null = null;
    if (matched.length === 1) {
      ctx.bytesRemaining -= body.length;
      split = splitMimeParts(body, matched[0]);
    } else if (matched.length > 1) {
      usedMultiSplit = true;
      matchedSet = new Set(matched);
      ctx.bytesRemaining -= body.length;
      split = splitOnAnyBoundary(body, matchedSet);
    }
    if (split) {
      const seen = new Set<string>();
      const pushUnique = (arr: string[], txt: string) => {
        const t = txt.trim();
        if (t && !seen.has(t)) {
          seen.add(t);
          arr.push(t);
        }
      };
      const partChunks: string[] = [];
      const outerChunks: string[] = [];
      const activeEndOffset = split.closedEnd ?? body.length;
      let anyBudgetSkipped = false;
      let hadParsedPart = false;
      let hadErasingPart = false;
      const trackPartMeta = (res: DecodePartResult, hasPartHeaders: boolean) => {
        if (res.budgetSkipped) anyBudgetSkipped = true;
        if (res.nonTextSkipped || res.mayEraseEnclosed) hadErasingPart = true;
        if (res.nonTextSkipped || res.transformed || hasPartHeaders) hadParsedPart = true;
      };
      if (!usedMultiSplit) {
        for (const rawPart of split.parts) {
          if (!rawPart) continue;
          const { pHeaders, pBody } = parseMimePart(rawPart);
          const res = decodePartContentDetailed(pHeaders, pBody, depth, ctx, true);
          trackPartMeta(res, Boolean(pHeaders));
          pushUnique(partChunks, res.text);
        }
        if (split.preamble) pushUnique(outerChunks, split.preamble);
        if (split.epilogue) pushUnique(outerChunks, split.epilogue);
        const partSet = new Set(partChunks);
        const pre = split.preamble.trim();
        const epi = split.epilogue.trim();
        const combined: string[] = [];
        if (pre && !partSet.has(pre)) combined.push(pre);
        combined.push(...partChunks);
        if (epi && epi !== pre && !partSet.has(epi)) combined.push(epi);
        if (combined.length > 0) {
          return {
            text: combined.join("\n").replace(/\s+/g, " ").trim().slice(0, 16000),
            mayEraseEnclosed: hadErasingPart,
            activeEndOffset,
          };
        }
        if (!anyBudgetSkipped && hadParsedPart) {
          return { text: "", mayEraseEnclosed: hadErasingPart, activeEndOffset };
        }
      } else {
        const partEntries: Array<{ start: number; text: string }> = [];
        const rawOuterSegments: string[] = [];
        const htmlCovered: TextSpan[] = [];
        const qpCovered: TextSpan[] = [];
        const b64Covered: TextSpan[] = [];
        const b64HtmlCovered: TextSpan[] = [];
        const qpHtmlCovered: TextSpan[] = [];
        const plainCopyCovered: TextSpan[] = [];
        const recoveredHeaderBodyEnd = new Map<number, number>();
        const mpCovered: Array<{ start: number; end: number; boundaries: Set<string> }> = [];
        const isMpCovered = (start: number, end: number, mpBoundaries: string[]): boolean => {
          if (mpBoundaries.length === 0) return false;
          for (const entry of mpCovered) {
            if (entry.start <= start && entry.end >= end) {
              let allCovered = true;
              for (const b of mpBoundaries) {
                if (!entry.boundaries.has(b)) {
                  allCovered = false;
                  break;
                }
              }
              if (allCovered) return true;
            }
          }
          return false;
        };
        const matchingMpSpans = (mpBoundaries: string[]): TextSpan[] => {
          if (mpBoundaries.length === 0) return [];
          const spans: TextSpan[] = [];
          for (const entry of mpCovered) {
            let allCovered = true;
            for (const mb of mpBoundaries) {
              if (!entry.boundaries.has(mb)) {
                allCovered = false;
                break;
              }
            }
            if (allCovered) addCoveredSpan(spans, entry.start, entry.end);
          }
          return spans;
        };
        const recordCoverage = (
          isMp: boolean,
          candStart: number,
          candBodyStart: number,
          spanStart: number,
          spanEnd: number,
          res: DecodePartResult,
          mpBoundaries: string[],
          pBodyLen: number,
        ) => {
          if (!res.transformed) return;
          if (candBodyStart > candStart) {
            const prev = recoveredHeaderBodyEnd.get(candStart);
            if (prev === undefined || candBodyStart > prev) {
              recoveredHeaderBodyEnd.set(candStart, candBodyStart);
            }
          }
          const coverStart = Math.max(spanStart, candBodyStart);
          const coverEnd = isMp
            ? Math.min(spanEnd, candBodyStart + (res.mpActiveEndOffset ?? pBodyLen))
            : spanEnd;
          if (coverEnd <= coverStart) return;
          if (res.b64Decoded) addCoveredSpan(b64Covered, coverStart, coverEnd);
          if (res.qpDecoded) addCoveredSpan(qpCovered, coverStart, coverEnd);
          if (res.htmlStripped) addCoveredSpan(htmlCovered, coverStart, coverEnd);
          if (res.b64Decoded && res.htmlStripped) addCoveredSpan(b64HtmlCovered, coverStart, coverEnd);
          if (res.qpDecoded && res.htmlStripped) addCoveredSpan(qpHtmlCovered, coverStart, coverEnd);
          if (res.mpDecoded && !res.mayEraseEnclosed) {
            mpCovered.push({ start: coverStart, end: coverEnd, boundaries: new Set(mpBoundaries) });
          }
          if (!res.mayEraseEnclosed && (res.b64Decoded || res.qpDecoded || res.htmlStripped || res.mpDecoded)) {
            addCoveredSpan(plainCopyCovered, coverStart, coverEnd);
          }
        };
        if (
          matchedSet &&
          split.interruptedBoundaries &&
          split.interruptedBoundaries.length > 0 &&
          split.boundaryOccs &&
          matched.length <= MAX_BOUNDARY_SPLITS
        ) {
          interface RecoveredCandidate {
            start: number;
            end: number;
            bodyStart: number;
            pHeaders: string;
            pBody: string;
            cte: string;
            ct: string;
            mp: MultipartHeaderInfo;
          }
          const candidates: RecoveredCandidate[] = [];
          const seenSpanKeys = new Set<string>();
          const pushCandidate = (start: number, end: number) => {
            const spanKey = `${start}:${end}`;
            if (seenSpanKeys.has(spanKey)) return;
            seenSpanKeys.add(spanKey);
            const rawPart = body.slice(start, end);
            if (/^[ \t]*\r?\n/.test(rawPart)) return;
            const pSplit = rawPart.search(/\r?\n\r?\n/);
            if (pSplit < 0) return;
            const pHeaders = rawPart.slice(0, pSplit);
            if (!pHeaders) return;
            const sepMatch = /^\r?\n\r?\n/.exec(rawPart.slice(pSplit));
            if (!sepMatch) return;
            const bodyOffset = pSplit + sepMatch[0].length;
            const bodyStart = start + bodyOffset;
            const pBody = rawPart.slice(bodyOffset);
            const unfolded = unfoldHeaders(pHeaders);
            const cte = extractCte(unfolded);
            const mp = extractMultipartInfo(unfolded);
            const hasBoundaryInHeaders = findMatchingBoundaries(pHeaders, matched).length > 0;
            if (!hasBoundaryInHeaders && !mp.hasMultipart) {
              if (cte !== "quoted-printable" || !hasQpSequenceAfterBoundary(pBody, matchedSet)) {
                return;
              }
            }
            const ct = extractCt(unfolded);
            candidates.push({ start, end, bodyStart, pHeaders, pBody, cte, ct, mp });
          };
          for (const b of split.interruptedBoundaries) {
            const occs = split.boundaryOccs.get(b);
            if (!occs || occs.length === 0) continue;
            let lastEnd = -1;
            let closed = false;
            for (const occ of occs) {
              if (lastEnd >= 0 && occ.partEnd > lastEnd) {
                pushCandidate(lastEnd, occ.partEnd);
              }
              if (occ.close) {
                closed = true;
                break;
              }
              lastEnd = occ.delimEnd;
            }
            if (!closed && lastEnd >= 0 && lastEnd < body.length) {
              pushCandidate(lastEnd, body.length);
            }
          }
          candidates.sort((a, b) => a.start - b.start || b.end - a.end);
          for (const cand of candidates) {
            const isMp = cand.mp.hasMultipart || cand.ct.startsWith("multipart/");
            const isB64 = cand.cte === "base64" && cand.ct.startsWith("text/") && !isMp;
            const isQp = cand.cte === "quoted-printable" && cand.ct.startsWith("text/") && !isMp;
            const isHtml = cand.ct === "text/html" && !isMp;
            const coverSpans = isMp
              ? matchingMpSpans(cand.mp.boundaries)
              : isB64 && isHtml
                ? b64HtmlCovered
                : isB64
                  ? b64Covered
                  : isQp && isHtml
                    ? qpHtmlCovered
                    : isQp
                      ? qpCovered
                      : isHtml
                        ? htmlCovered
                        : plainCopyCovered;
            const uncovered = getUncoveredSubspans(coverSpans, cand.start, cand.end);
            if (uncovered.length === 0) continue;
            if (uncovered.length === 1 && uncovered[0].start === cand.start && uncovered[0].end === cand.end) {
              const res = decodePartContentDetailed(cand.pHeaders, cand.pBody, depth, ctx, true, cand.mp);
              trackPartMeta(res, true);
              if (res.transformed) {
                recordCoverage(
                  isMp,
                  cand.start,
                  cand.bodyStart,
                  cand.start,
                  cand.end,
                  res,
                  cand.mp.boundaries,
                  cand.pBody.length,
                );
                if (res.text.trim()) partEntries.push({ start: cand.start, text: res.text });
              }
            } else {
              for (const sub of uncovered) {
                if (sub.end <= cand.bodyStart) continue;
                const sliceStart = Math.max(sub.start, cand.bodyStart);
                const subBody = body.slice(sliceStart, sub.end);
                const res = decodePartContentDetailed(cand.pHeaders, subBody, depth, ctx, true, cand.mp);
                trackPartMeta(res, true);
                if (res.transformed) {
                  recordCoverage(
                    isMp,
                    cand.start,
                    sliceStart,
                    sliceStart,
                    sub.end,
                    res,
                    cand.mp.boundaries,
                    subBody.length,
                  );
                  if (res.text.trim()) partEntries.push({ start: sliceStart, text: res.text });
                }
              }
            }
          }
        }
        const primarySegments = split.primarySegments ?? [];
        for (const seg of primarySegments) {
          let keptAsPart = false;
          if (seg.kind === "part" || seg.kind === "ambiguous") {
            const { pHeaders, pBody } = parseMimePart(seg.text);
            const bodySegStart = seg.start + (seg.text.length - pBody.length);
            if (!pHeaders) {
              const hdrBodyEnd = recoveredHeaderBodyEnd.get(seg.start);
              const isRecoveredHeaderPrefix = hdrBodyEnd !== undefined && seg.end <= hdrBodyEnd;
              if (isRecoveredHeaderPrefix || isSpanCovered(plainCopyCovered, bodySegStart, seg.end)) {
                continue;
              }
              if (pBody.trim()) partEntries.push({ start: seg.start, text: pBody });
              keptAsPart = true;
            } else {
              const unfolded = unfoldHeaders(pHeaders);
              const pCte = extractCte(unfolded);
              const pCt = extractCt(unfolded);
              const pMp = extractMultipartInfo(unfolded);
              const pIsMp = pMp.hasMultipart || pCt.startsWith("multipart/");
              const pIsB64 = pCte === "base64" && pCt.startsWith("text/") && !pIsMp;
              const pIsQp = pCte === "quoted-printable" && pCt.startsWith("text/") && !pIsMp;
              const pIsHtml = pCt === "text/html" && !pIsMp;
              const coveredByRecovery =
                bodySegStart < seg.end &&
                (pIsMp
                  ? isMpCovered(bodySegStart, seg.end, pMp.boundaries)
                  : pIsB64 && pIsHtml
                    ? isSpanCovered(b64HtmlCovered, bodySegStart, seg.end)
                    : pIsB64
                      ? isSpanCovered(b64Covered, bodySegStart, seg.end)
                      : pIsQp && pIsHtml
                        ? isSpanCovered(qpHtmlCovered, bodySegStart, seg.end)
                        : pIsQp
                          ? isSpanCovered(qpCovered, bodySegStart, seg.end)
                          : pIsHtml
                            ? isSpanCovered(htmlCovered, bodySegStart, seg.end)
                            : isSpanCovered(plainCopyCovered, bodySegStart, seg.end));
              if (coveredByRecovery) {
                continue;
              }
              const res = decodePartContentDetailed(pHeaders, pBody, depth, ctx, true, pMp);
              trackPartMeta(res, true);
              if (res.text.trim()) partEntries.push({ start: seg.start, text: res.text });
              keptAsPart = true;
            }
          }
          if (seg.kind === "outer" || (seg.kind === "ambiguous" && keptAsPart)) {
            if (seg.kind === "outer" && isSpanCovered(plainCopyCovered, seg.start, seg.end)) {
              continue;
            }
            if (seg.text.trim()) rawOuterSegments.push(seg.text);
          }
        }
        partEntries.sort((a, b) => a.start - b.start);
        for (const entry of partEntries) {
          pushUnique(partChunks, entry.text);
        }
        if (split.preamble) pushUnique(outerChunks, split.preamble);
        for (const seg of rawOuterSegments) {
          pushUnique(outerChunks, seg);
        }
        const combined = [...partChunks, ...outerChunks];
        if (combined.length > 0) {
          return {
            text: combined.join("\n").replace(/\s+/g, " ").trim().slice(0, 16000),
            mayEraseEnclosed: hadErasingPart,
            activeEndOffset,
          };
        }
        if (!anyBudgetSkipped && hadParsedPart) {
          return { text: "", mayEraseEnclosed: hadErasingPart, activeEndOffset };
        }
      }
    }
  }

  const fallback = decodePartContentDetailed(topHeaders, body, depth, ctx, false, undefined, hasMultipart);
  return {
    text: fallback.text
      .replace(/Content-[A-Za-z-]+:[^\r\n]+\r?\n/gi, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 16000),
    mayEraseEnclosed: fallback.mayEraseEnclosed || fallback.nonTextSkipped,
    activeEndOffset: body.length,
  };
}

export function extractPlainTextFromRawEmail(rawEmail: string, depth = 0): string {
  return extractPlainTextWithMeta(rawEmail, depth, {
    bytesRemaining: MAX_TOTAL_SPLIT_BYTES_BUDGET,
    decodeCache: new Map(),
  }).text;
}

async function readPrefixBytes(stream: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<Uint8Array> {
  if (!stream) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || !value.byteLength) continue;
      const take = Math.min(value.byteLength, maxBytes - total);
      chunks.push(take === value.byteLength ? value : value.subarray(0, take));
      total += take;
      if (total >= maxBytes) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function handleIncomingEmail(message: ForwardableEmailMessage, env: Env): Promise<EmailIngestResult> {
  const headersObj: Record<string, string> = {};
  message.headers.forEach((value, key) => {
    headersObj[key.toLowerCase()] = value;
  });

  const subject = message.headers.get("subject") || "(no subject)";
  const rawSlice = await readPrefixBytes(message.raw, MAX_RAW_EMAIL_BYTES);
  const rawText = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false }).decode(rawSlice);
  const text = extractPlainTextFromRawEmail(rawText);

  const result = await ingestStructuredEmail(env, {
    from: message.from,
    to: message.to,
    subject,
    text,
    headers: headersObj,
    target: "paperclip",
  });

  if (result.reason === "blocked_clinical_policy") {
    message.setReject("Blocked by clinical/WA Health privacy policy");
  }

  return result;
}
