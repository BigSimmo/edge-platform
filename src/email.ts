import type { EmailEventRow, EmailIngestInput, EmailIngestResult, Env, IntakeMessage } from "./types";
import { matchesClinicalPolicy, redactSecrets } from "./security";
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

function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function maskBlockedAddress(addr: string): string {
  const at = addr.indexOf("@");
  if (at <= 0) return "[REDACTED]";
  return `[REDACTED]@${addr.slice(at + 1).slice(0, 80)}`;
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
  const safeBody = redactSecrets(rawBody || safeSubject).slice(0, 3500);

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
  const assessed = triage.urgency || determinePriority(subject, rawBody);
  // The AI may not rank a plain fault low enough to go unseen.
  const priority = reportsFault(subject) ? raiseToFloor(assessed, "high") : assessed;
  const reason = dryRun ? "dry_run" : "queued";
  const summaryText = `[${priority}] from=${safeFrom} | ${safeSubject} | ${triage.summary}`.slice(0, 300);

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
    body: `From: ${safeFrom}\nTo: ${safeTo}\nSubject: ${safeSubject}\nAI Triage (${priority}, ${triage.model}): ${triage.summary}\n\n${safeBody}`.slice(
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
    const contentCategory = classifyWebhookAlertCategory("email", "email", `${safeSubject} ${triage.summary}`);
    const category = applyPriorityFloor(
      contentCategory === "unknown" ? "email_notice" : contentCategory,
      priority === "high" ? "high" : null,
    );
    alertSent = await sendTelegramAlert(
      env,
      `[EMAIL:${priority.toUpperCase()}] ${safeSubject}\nFrom: ${safeFrom}\n${triage.summary}`,
      {
        category,
        digestText: `${priority === "critical" ? "Critical" : "High-priority"} inbound email queued in inbox`,
        // The subject above is cut at 200 characters; protected wording anywhere in it still counts.
        fullText: `${subject ?? ""} ${triage.summary}`,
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

const MAX_BOUNDARY_SPLITS = 8;
const MAX_TOTAL_SPLITS_BUDGET = 32;

interface MimeSplitResult {
  preamble: string;
  parts: string[];
  epilogue: string;
}

interface MultipartHeaderInfo {
  hasMultipart: boolean;
  boundaries: string[];
}

function decodeRfc2231Value(raw: string, stripCharsetLang: boolean): string {
  let payload = raw;
  if (stripCharsetLang) {
    const q1 = raw.indexOf("'");
    const q2 = q1 >= 0 ? raw.indexOf("'", q1 + 1) : -1;
    if (q2 >= 0) payload = raw.slice(q2 + 1);
  }
  const bytes: number[] = [];
  const enc = new TextEncoder();
  for (let i = 0; i < payload.length; i++) {
    if (payload[i] === "%" && i + 2 < payload.length) {
      const hex = payload.slice(i + 1, i + 3);
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
        bytes.push(Number.parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    const ch = payload.charCodeAt(i);
    if (ch < 128) bytes.push(ch);
    else for (const b of enc.encode(payload[i])) bytes.push(b);
  }
  return new TextDecoder("utf-8", { fatal: false, ignoreBOM: false }).decode(new Uint8Array(bytes));
}

function addBoundaryCandidate(out: string[], seen: Set<string>, raw: string): void {
  const cleaned = raw.trim();
  if (!cleaned || cleaned.includes("\r") || cleaned.includes("\n")) return;
  if (!seen.has(cleaned)) {
    seen.add(cleaned);
    out.push(cleaned);
  }
}

function readQuotedParamValue(s: string, start: number): { value: string; closed: boolean; nextIndex: number } {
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
  while (i < s.length && s.charCodeAt(i) !== 59) i++;
  return { value, closed, nextIndex: i };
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
    if (i < len && paramStr[i] === '"') {
      wasQuoted = true;
      const q = readQuotedParamValue(paramStr, i);
      value = q.value;
      closedQuote = q.closed;
      i = q.nextIndex;
    } else {
      const valStart = i;
      while (i < len && paramStr[i] !== ";") i++;
      value = paramStr.slice(valStart, i);
    }
    if (i < len && paramStr[i] === ";") i++;

    if (name === "boundary") {
      addBoundaryCandidate(out, seen, value);
      if (wasQuoted && !closedQuote) {
        const semiIdx = value.indexOf(";");
        if (semiIdx > 0) addBoundaryCandidate(out, seen, value.slice(0, semiIdx));
      } else if (!wasQuoted) {
        const trimmed = value.trim();
        const parenIdx = trimmed.indexOf("(");
        if (parenIdx > 0) addBoundaryCandidate(out, seen, trimmed.slice(0, parenIdx));
      }
    } else if (name === "boundary*") {
      addBoundaryCandidate(out, seen, decodeRfc2231Value(value.trim(), true));
    } else if (name.startsWith("boundary*")) {
      const suffix = name.slice(9);
      const isEncoded = suffix.endsWith("*");
      const digits = isEncoded ? suffix.slice(0, -1) : suffix;
      if (digits.length > 0 && /^\d+$/.test(digits)) {
        const idx = Number.parseInt(digits, 10);
        if (Number.isSafeInteger(idx) && !continuations.has(idx)) {
          continuations.set(idx, { value: wasQuoted ? value : value.trim(), encoded: isEncoded });
        }
      }
    }
  }
  if (continuations.size > 0) {
    const indices = Array.from(continuations.keys()).sort((a, b) => a - b);
    let combined = "";
    for (let k = 0; k < indices.length; k++) {
      const seg = continuations.get(indices[k])!;
      combined += seg.encoded ? decodeRfc2231Value(seg.value, k === 0 && indices[k] === 0) : seg.value;
    }
    addBoundaryCandidate(out, seen, combined);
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
    if (colonIdx > 0 && line.slice(0, colonIdx).toLowerCase() === "content-type") {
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
  return parts.length > 0 ? { preamble, parts, epilogue } : null;
}

function findMatchingBoundaries(body: string, boundaries: string[]): string[] {
  const boundarySet = new Set(boundaries);
  const matched: string[] = [];
  const matchedSet = new Set<string>();
  let lineStart = 0;
  while (lineStart < body.length) {
    const nlIdx = body.indexOf("\n", lineStart);
    const rawLineEnd = nlIdx === -1 ? body.length : nlIdx;
    let lineEnd = rawLineEnd > lineStart && body.charCodeAt(rawLineEnd - 1) === 13 ? rawLineEnd - 1 : rawLineEnd;
    if (lineEnd - lineStart >= 3 && body.charCodeAt(lineStart) === 45 && body.charCodeAt(lineStart + 1) === 45) {
      while (lineEnd > lineStart + 2 && (body.charCodeAt(lineEnd - 1) === 32 || body.charCodeAt(lineEnd - 1) === 9)) {
        lineEnd--;
      }
      const rawCandidate = body.slice(lineStart + 2, lineEnd);
      if (boundarySet.has(rawCandidate) && !matchedSet.has(rawCandidate)) {
        matchedSet.add(rawCandidate);
        matched.push(rawCandidate);
      }
      if (rawCandidate.length > 2 && rawCandidate.endsWith("--")) {
        const base = rawCandidate.slice(0, -2);
        if (boundarySet.has(base) && !matchedSet.has(base)) {
          matchedSet.add(base);
          matched.push(base);
        }
      }
    }
    if (nlIdx === -1) break;
    lineStart = nlIdx + 1;
  }
  return matched;
}

function splitOnAnyBoundary(body: string, boundarySet: Set<string>): MimeSplitResult | null {
  const parts: string[] = [];
  let preamble = "";
  let lastEnd = -1;
  let lineStart = 0;
  while (lineStart < body.length) {
    const nlIdx = body.indexOf("\n", lineStart);
    const rawLineEnd = nlIdx === -1 ? body.length : nlIdx;
    let trimmedEnd = rawLineEnd > lineStart && body.charCodeAt(rawLineEnd - 1) === 13 ? rawLineEnd - 1 : rawLineEnd;
    if (trimmedEnd - lineStart >= 3 && body.charCodeAt(lineStart) === 45 && body.charCodeAt(lineStart + 1) === 45) {
      while (trimmedEnd > lineStart + 2 && (body.charCodeAt(trimmedEnd - 1) === 32 || body.charCodeAt(trimmedEnd - 1) === 9)) {
        trimmedEnd--;
      }
      const rawCandidate = body.slice(lineStart + 2, trimmedEnd);
      const isHit =
        boundarySet.has(rawCandidate) ||
        (rawCandidate.length > 2 && rawCandidate.endsWith("--") && boundarySet.has(rawCandidate.slice(0, -2)));
      if (isHit) {
        const partEnd =
          lineStart === 0 ? 0 : lineStart >= 2 && body.charCodeAt(lineStart - 2) === 13 ? lineStart - 2 : lineStart - 1;
        if (lastEnd < 0) preamble = partEnd > 0 ? body.slice(0, partEnd) : "";
        else if (partEnd > lastEnd) parts.push(body.slice(lastEnd, partEnd));
        lastEnd = nlIdx === -1 ? body.length : nlIdx + 1;
      }
    }
    if (nlIdx === -1) break;
    lineStart = nlIdx + 1;
  }
  if (lastEnd < 0) return null;
  if (lastEnd < body.length) parts.push(body.slice(lastEnd));
  return parts.length > 0 ? { preamble, parts, epilogue: "" } : null;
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

function decodePartContent(
  partHeaders: string,
  partBody: string,
  depth: number,
  budget: { splits: number },
  allowMultipart = true,
): string {
  const unfolded = unfoldHeaders(partHeaders);
  const cteMatch = /^content-transfer-encoding:\s*([^\r\n;]+)/im.exec(unfolded);
  const cte = cteMatch ? cteMatch[1].trim().toLowerCase() : "";
  const ctMatch = /^content-type:\s*([^\r\n;]+)/im.exec(unfolded);
  const ct = ctMatch ? ctMatch[1].trim().toLowerCase() : "text/plain";
  const mp = extractMultipartInfo(unfolded);
  if (mp.hasMultipart || ct.startsWith("multipart/")) {
    if (allowMultipart && depth < 3 && mp.boundaries.length > 0 && budget.splits > 0) {
      const matched = findMatchingBoundaries(partBody, mp.boundaries);
      if (matched.length > 0) {
        return extractPlainTextInternal(`${partHeaders}\r\n\r\n${partBody}`, depth + 1, budget);
      }
    }
    return partBody;
  }
  if (ct && !ct.startsWith("text/")) {
    return "";
  }
  let decoded = partBody;
  if (cte === "base64") {
    decoded = decodeBase64Utf8(partBody);
  } else if (cte === "quoted-printable") {
    decoded = decodeQuotedPrintableUtf8(partBody);
  }
  return ct === "text/html" ? stripHtml(decoded) : decoded;
}

function extractPlainTextInternal(rawEmail: string, depth: number, budget: { splits: number }): string {
  const splitIdx = rawEmail.search(/\r?\n\r?\n/);
  const topHeaders = splitIdx >= 0 ? rawEmail.slice(0, splitIdx) : "";
  const unfoldedTopHeaders = unfoldHeaders(topHeaders);
  const body = splitIdx >= 0 ? rawEmail.slice(splitIdx).replace(/^\r?\n\r?\n/, "") : rawEmail;

  const { boundaries } = extractMultipartInfo(unfoldedTopHeaders);
  if (boundaries.length > 0 && depth < 3) {
    const matched = boundaries.length === 1 ? boundaries : findMatchingBoundaries(body, boundaries);
    const splits: MimeSplitResult[] = [];
    if (matched.length === 1 && budget.splits > 0) {
      budget.splits--;
      const s = splitMimeParts(body, matched[0]);
      if (s) splits.push(s);
    } else if (matched.length > 1 && matched.length <= MAX_BOUNDARY_SPLITS && budget.splits >= matched.length) {
      for (const b of matched) {
        budget.splits--;
        const s = splitMimeParts(body, b);
        if (s) splits.push(s);
      }
    } else if (matched.length > 1) {
      if (budget.splits > 0) budget.splits--;
      const s = splitOnAnyBoundary(body, new Set(matched));
      if (s) splits.push(s);
    }
    if (splits.length > 0) {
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
      for (const s of splits) {
        if (s.preamble) pushUnique(outerChunks, s.preamble);
        for (const rawPart of s.parts) {
          if (!rawPart) continue;
          const { pHeaders, pBody } = parseMimePart(rawPart);
          pushUnique(partChunks, decodePartContent(pHeaders, pBody, depth, budget, true));
        }
        if (s.epilogue) pushUnique(outerChunks, s.epilogue);
      }
      let combined: string[];
      if (splits.length === 1) {
        const partSet = new Set(partChunks);
        const pre = splits[0].preamble.trim();
        const epi = splits[0].epilogue.trim();
        combined = [];
        if (pre && !partSet.has(pre)) combined.push(pre);
        combined.push(...partChunks);
        if (epi && epi !== pre && !partSet.has(epi)) combined.push(epi);
      } else {
        combined = [...partChunks, ...outerChunks];
      }
      if (combined.length > 0) {
        return combined.join("\n").replace(/\s+/g, " ").trim().slice(0, 16000);
      }
    }
  }

  return decodePartContent(topHeaders, body, depth, budget, false)
    .replace(/Content-[A-Za-z-]+:[^\r\n]+\r?\n/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 16000);
}

export function extractPlainTextFromRawEmail(rawEmail: string, depth = 0): string {
  return extractPlainTextInternal(rawEmail, depth, { splits: MAX_TOTAL_SPLITS_BUDGET });
}

const MAX_RAW_EMAIL_BYTES = 65536;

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
