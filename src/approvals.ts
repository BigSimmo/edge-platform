import { ensureOpsSchema } from "./opsDb";
import { norm, ownerOnly } from "./notaryRules";
import { jsonResponse, parseBoundedJsonObject, PayloadTooLargeError, readBoundedBytes, timingSafeEqualStr } from "./security";
import { sha256Hex } from "./checkinKeys";
import { getHubState } from "./state";
import type { Env } from "./types";

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const DAY_US = 86_400_000_000;
const SKEW_US = 300_000_000;
const OWNER_ONLY = /\be[\s._-]?stop\b|emergency[\s._-]*stop|kill[\s._-]*switch|stop[\s._-]*all[\s._-]*agents|agent[\s._-]*pause|\bun[\s._-]?pause\b|\bresume\b.{0,30}\bagent|\bagent\b.{0,30}\bresume\b/i;
const AGENTS = new Set([
  "hermes-local", "hermes-cloud", "openclaw-local", "openclaw-cloud", "codex",
  "claude-cli", "dot", "grok-bot", "antigravity",
]);
const AGENT_SWITCH = new RegExp(`\\b(?:pause|resume)[\\s._-]+(?:the[\\s._-]+)?(?:${[...AGENTS].join("|")})\\b`, "i");
const REASONS = new Set([
  "guard-refused", "unknown-agent", "bad-version", "missing-field", "bad-scope",
  "bad-card", "bad-extra", "bad-kind", "bad-risk", "unknown-key", "bad-signature", "bad-time",
  "expired", "ttl-too-long", "estop-josh-only", "unknown-hard-line",
  "hard-line-needs-typed-words", "hard-line-needs-hard-line-record", "scope-mismatch",
  "card-not-affirmative", "card-question-mismatch", "already-used",
]);

const CARD_YES_RE = /^(?:(?:i )?approve[ds]?|i confirm|yes|yep|yeah|y|ok|okay|go|go ahead|do it|proceed|confirm|confirmed|sure|please do|please (?:merge|approve|go ahead|proceed))\b/;
const CARD_SAFE_IDIOM_RE = /\bno need to ask(?: me)? again\b|\bdon t need to ask(?: me)? again\b/g;
const CARD_NO_RE = /\b(no|nope|nah|not|dont|don t|wont|cant|[0-9a-z_]+n t|do not|never|stop|wait|hold|cancel|decline|reject|later|maybe|unsure|undo)\b/;
const CARD_COND_RE = /\b(if|once|when|unless|assuming|provided|pending|after|until|abort|nothing|none|neither|nor|cannot|refuse|avoid|skip|keep|leave|retain|preserve|except|without|instead|forget|ignore|disregard|scrap)\b/g;

export function cardSaysYes(option: unknown, step: unknown = ""): boolean {
  const raw = typeof option === "string" ? option : "";
  const label = norm(raw).replace(CARD_SAFE_IDIOM_RE, " ").replace(/\s+/g, " ").trim();
  const stepWords = new Set(norm(step).split(" ").filter(Boolean));
  const conds = label.match(CARD_COND_RE) ?? [];
  return !raw.includes("?") && CARD_YES_RE.test(label) && !CARD_NO_RE.test(label)
    && conds.every((w) => stepWords.has(w));
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function scopeList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every(text);
}

function compareUnicode(a: string, b: string): number {
  const left = Array.from(a);
  const right = Array.from(b);
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const delta = left[i].codePointAt(0)! - right[i].codePointAt(0)!;
    if (delta) return delta;
  }
  return left.length - right.length;
}

// Python's sort_keys orders Unicode code points. Serialize keys directly so JS cannot reorder integer-like keys.
// The issuer uses strings for metadata and integers for the version. Reject numbers outside the safe integer subset.
export function canonicalJson(value: unknown, depth = 0): string {
  if (depth > 16) throw new Error("invalid_record");
  if (typeof value === "string" && !/\p{Surrogate}/u.test(value)) return JSON.stringify(value);
  if (value === null || typeof value === "boolean" || (Number.isSafeInteger(value) && !Object.is(value, -0))) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return "[" + value.map((item) => canonicalJson(item, depth + 1)).join(",") + "]";
  const fields = object(value);
  if (!fields) throw new Error("invalid_record");
  return "{" + Object.keys(fields).sort(compareUnicode).map((key) =>
    canonicalJson(key, depth + 1) + ":" + canonicalJson(fields[key], depth + 1),
  ).join(",") + "}";
}

function timestampUs(value: unknown): number {
  if (typeof value !== "string") return NaN;
  const parts = /^(\d{4}-\d\d-\d\d)T(\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!parts) return NaN;
  const wall = Date.parse(parts[1] + "T" + parts[2] + "Z");
  if (!Number.isFinite(wall) || new Date(wall).toISOString().slice(0, 19) !== parts[1] + "T" + parts[2]) return NaN;
  const us = Date.parse(parts[1] + "T" + parts[2] + parts[4]) * 1000 + Number((parts[3] || "").padEnd(6, "0"));
  return Number.isSafeInteger(us) ? us : NaN;
}

function decodeBase64(value: unknown, size: number): Uint8Array<ArrayBuffer> {
  if (typeof value !== "string" || value.length !== 4 * Math.ceil(size / 3)) throw new Error("invalid_record");
  const decoded = atob(value);
  if (decoded.length !== size || btoa(decoded) !== value) throw new Error("invalid_record");
  return Uint8Array.from(decoded, (char) => char.charCodeAt(0));
}

function publicKeys(env: Env): Record<string, unknown> {
  try {
    return object(JSON.parse(env.APPROVAL_PUBLIC_KEYS || "{}")) ?? {};
  } catch {
    return {};
  }
}

/** Read-only diagnostic: which approval key ids loaded. Never returns key values. */
export function approvalKeyStatus(env: Env): { key_ids: string[]; count: number; parse_ok: boolean } {
  const raw = env.APPROVAL_PUBLIC_KEYS;
  if (!raw) return { key_ids: [], count: 0, parse_ok: true };
  let parsed: Record<string, unknown> | null;
  try {
    parsed = object(JSON.parse(raw));
  } catch {
    parsed = null;
  }
  if (!parsed) return { key_ids: [], count: 0, parse_ok: false };
  const key_ids: string[] = [];
  let parse_ok = true;
  for (const [id, value] of Object.entries(parsed)) {
    try {
      decodeBase64(value, 32);
      key_ids.push(id);
    } catch {
      parse_ok = false;
    }
  }
  return { key_ids, count: key_ids.length, parse_ok };
}

async function parseRecord(request: Request): Promise<Record<string, unknown> | null> {
  const bytes = await readBoundedBytes(request, 32 * 1024);
  try {
    const json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
    return object(JSON.parse(json, (_name, value, context?: { source?: string }) => {
      // Python preserves the distinction between integer and float literals, even when JS rounds to an integer.
      if (typeof value === "number" &&
          (!Number.isSafeInteger(value) || !/^(?:0|-?[1-9]\d*)$/.test(context?.source ?? ""))) {
        throw new Error("invalid_record");
      }
      return value;
    }));
  } catch {
    return null;
  }
}

export async function verify(record: Record<string, unknown>, keys: Record<string, unknown>) {
  return verifySignedRecord(record, keys, false);
}

// A separate signed kind can never pass the existing approval verifier.
export async function verifyOwnerDecline(record: Record<string, unknown>, keys: Record<string, unknown>) {
  return verifySignedRecord(record, keys, true);
}

async function verifySignedRecord(record: Record<string, unknown>, keys: Record<string, unknown>, decline: boolean) {
  const { sig, ...unsigned } = record;
  const { v, id, kind, words, risk, key_id, scope, msg_ref, claude_msg_id } = unsigned;
  const limits = object(scope);
  const card = object(unsigned.card);
  if (v !== 1 || !text(id) || !ID.test(id) || !text(key_id) || !Object.hasOwn(keys, key_id) ||
      !(text(msg_ref) || text(claude_msg_id)) || !limits || !scopeList(limits.targets) || !scopeList(limits.steps) ||
      (risk !== "low" && risk !== "hard_line")) return null;
  if (decline) {
    if (kind !== "owner_declined" || unsigned.card !== undefined || !text(words) ||
        !/^(?:no|decline)$/i.test(words.trim())) return null;
  } else if (kind === "typed" ? !text(words) || unsigned.card !== undefined :
      kind !== "card" || words !== undefined || risk !== "low" ||
      !card || !text(card.id) || !ID.test(card.id) || !text(card.question) || !text(card.option) ||
      !limits.steps.every((step) => cardSaysYes(card.option, step))) return null;

  const said = timestampUs(unsigned.said_at);
  const issued = timestampUs(unsigned.issued_at);
  const expires = timestampUs(unsigned.expires_at);
  if (![said, issued, expires].every(Number.isFinite) || expires <= Math.max(said, issued) ||
      expires - Math.min(said, issued) > DAY_US) return null;

  const action = [words, card?.question, card?.option, unsigned.question, ...limits.targets, ...limits.steps]
    .filter(text).join(" ").normalize("NFKC").replace(/\p{Cf}/gu, "").replace(/\p{Pd}/gu, "-").replace(/\s+/g, " ");
  // A tapped card is read whole, id included, as approval_record.py reads it, so both give the same answer.
  // Its texts are read as written too: JSON turns a line break into "\n", which would hide the word after it.
  const agentScope = limits.targets.some((target) => AGENTS.has(target.trim().toLowerCase()));
  if (OWNER_ONLY.test(action) || AGENT_SWITCH.test(action) ||
      ownerOnly([words, card && JSON.stringify(card), card?.question, card?.option, unsigned.question], [...limits.targets, ...limits.steps]) ||
      (agentScope && limits.steps.some((step) => /\b(?:pause|resume)\b/i.test(step)))) return null;

  try {
    const key = await crypto.subtle.importKey("raw", decodeBase64(keys[key_id], 32), "Ed25519", false, ["verify"]);
    const valid = await crypto.subtle.verify("Ed25519", key, decodeBase64(sig, 64),
      new TextEncoder().encode(canonicalJson(unsigned)));
    const now = Date.now() * 1000;
    if (valid && expires > now && Math.max(said, issued) <= now + SKEW_US) return { id, expires };
  } catch {
    // Verification failures contain only a fixed response code.
  }
  return null;
}

/** True when a refused body is shaped like an owner approval (what a forger would send). */
function claimsToBeApproval(body: Record<string, unknown>): boolean {
  return body.v === 1 && text(body.key_id) && text(body.sig) && (body.kind === "typed" || body.kind === "card");
}

/**
 * Health-only, deduplicated (one per UTC day) alert for a refused record that claims to be the owner's approval.
 * The detail is fixed text: no token, signature, key id or record content is ever logged. Never throws, so the
 * caller still returns the plain 403.
 */
async function alertForgedApproval(env: Env): Promise<void> {
  try {
    const day = new Date().toISOString().slice(0, 10);
    // cloud-health: prefix so the health-only bridge (ALERTS_TO_PAPERCLIP=health-only) delivers it instead of skipping it.
    const sourceKey = `cloud-health:approval-forgery:${day}`;
    await getHubState(env).recordAlertEvent({
      eventId: `${sourceKey}:open`, sourceKey, op: "open", kind: "health", priority: "high",
      title: "Refused a forged owner approval",
      detail: "A record posted to /api/approvals claimed to be an owner approval and failed verification (HTTP 403). No signature or token values are recorded.",
    }, { suppressRepeatOpen: true });
  } catch {
    // Alerting is best-effort and must not change the 403 response.
  }
}

async function submit(db: D1Database, env: Env, request: Request, keys: Record<string, unknown>): Promise<Response> {
  const body = await parseRecord(request);
  if (!body) return jsonResponse({ error: "invalid_record" }, 400);
  const verified = await verify(body, keys);
  if (!verified) {
    if (claimsToBeApproval(body)) await alertForgedApproval(env);
    return jsonResponse({ error: "approval_refused" }, 403);
  }

  const { id, expires } = verified;
  const record = canonicalJson(body);
  const result = await db.prepare(`
    INSERT INTO approvals (id, expires_at_us, record_json)
    SELECT ?, ?, ? WHERE ? > ? AND NOT EXISTS (SELECT 1 FROM notary_withdrawn WHERE rec_id = ?) ON CONFLICT(id) DO NOTHING
  `).bind(id, expires, record, expires, Date.now() * 1000, id).run();
  if (result.meta.changes) return jsonResponse({ ok: true, id }, 201);
  // A withdrawn approval keeps its valid signature, so posting it again must not bring it back.
  const existing = await db.prepare(`SELECT record_json FROM approvals WHERE id = ?
    AND NOT EXISTS (SELECT 1 FROM notary_withdrawn WHERE rec_id = approvals.id)`).bind(id).first<string>("record_json");
  if (!existing) return jsonResponse({ error: "approval_refused" }, 403);
  return existing === record ? jsonResponse({ ok: true, id }) : jsonResponse({ error: "approval_id_conflict" }, 409);
}

async function lookup(db: D1Database, url: URL, keys: Record<string, unknown>): Promise<Response> {
  const target = url.searchParams.get("target");
  const step = url.searchParams.get("step");
  if (!text(target) || !text(step)) return jsonResponse({ error: "target_and_step_required" }, 400);
  const { results } = await db.prepare(`
    SELECT record_json FROM approvals
    WHERE expires_at_us > ?
      AND NOT EXISTS (SELECT 1 FROM approval_claims WHERE approval_id = approvals.id)
      AND NOT EXISTS (SELECT 1 FROM notary_withdrawn WHERE rec_id = approvals.id)
      AND EXISTS (SELECT 1 FROM json_each(record_json, '$.scope.targets') WHERE value = ?)
      AND EXISTS (SELECT 1 FROM json_each(record_json, '$.scope.steps') WHERE value = ?)
    ORDER BY expires_at_us, id
  `).bind(Date.now() * 1000, target, step).all<{ record_json: string }>();
  const records = [];
  for (const { record_json } of results) {
    const record = JSON.parse(record_json);
    if (await verify(record, keys)) records.push(record);
  }
  return jsonResponse({ records }, 200, { "cache-control": "no-store" });
}

// A claim only prevents replay. Executors must verify the signed record and their
// own policy first. Telegram notary records bind exactly one target and step.
async function claim(db: D1Database, request: Request, keys: Record<string, unknown>, env: Env): Promise<Response> {
  const body = await parseRecord(request);
  if (!body || !text(body.id) || !ID.test(body.id) || !text(body.target) || !text(body.step) || !text(body.sig)) {
    return jsonResponse({ error: "invalid_claim" }, 400);
  }
  const { id, target, step, sig } = body;
  // The common lookup credential must never suffice to consume a decision.
  const recipients = object(JSON.parse(env.APPROVAL_CLAIM_KEYS || "{}"));
  const expected = recipients && Object.hasOwn(recipients, target) ? recipients[target] : null;
  const supplied = request.headers.get("X-Approval-Claim-Key");
  if (!text(expected) || !/^[0-9a-f]{64}$/.test(expected) || !supplied || supplied.length < 32 ||
      !timingSafeEqualStr(await sha256Hex(supplied), expected)) {
    return jsonResponse({ error: "claim_not_authorized" }, 403);
  }
  const denied = () => jsonResponse({ error: "approval_unavailable" }, 409);
  const raw = await db.prepare("SELECT record_json FROM approvals WHERE id = ?").bind(id).first<string>("record_json");
  if (!raw) return denied();
  const record = JSON.parse(raw);
  const verified = await verify(record, keys);
  if (!verified || verified.id !== id || record.sig !== sig || record.channel !== "telegram" ||
      record.kind !== "typed" || record.chat !== "telegram:private" ||
      record.scope.targets.length !== 1 || record.scope.targets[0] !== target ||
      record.scope.steps.length !== 1 || record.scope.steps[0] !== step) return denied();

  // Recheck the original bytes, withdrawal and lifetime in the winning write.
  // A timeout or a second caller must never get a second success.
  const result = await db.prepare(`
    INSERT INTO approval_claims (approval_id, expires_at_us)
    SELECT id, expires_at_us FROM approvals
    WHERE id = ? AND record_json = ? AND expires_at_us = ? AND expires_at_us > ?
      AND expires_at_us > unixepoch('now', 'subsec') * 1000000
      AND EXISTS (SELECT 1 FROM notary_asks WHERE record_id = approvals.id
                  AND status = 'used' AND target = ? AND step = ?)
      AND NOT EXISTS (SELECT 1 FROM notary_withdrawn WHERE rec_id = approvals.id)
    ON CONFLICT(approval_id) DO NOTHING
  `).bind(id, raw, verified.expires, Date.now() * 1000, target, step).run();
  return result.meta.changes === 1 && verified.expires > Date.now() * 1000
    ? jsonResponse({ claimed: true, id }, 201, { "cache-control": "no-store" }) : denied();
}

async function refuse(db: D1Database, env: Env, request: Request, id: string, keys: Record<string, unknown>): Promise<Response> {
  const body = await parseBoundedJsonObject(request, 1024);
  const agent = body?.agent;
  const reason = body?.reason;
  if (!text(agent) || !AGENTS.has(agent) || !text(reason) || !REASONS.has(reason)) {
    return jsonResponse({ error: "invalid_refusal" }, 400);
  }
  const existingRefusal = () => db.prepare("SELECT reason, alerted FROM approval_refusals WHERE approval_id = ? AND agent = ?")
    .bind(id, agent).first<{ reason: string; alerted: number }>();
  let stored = await existingRefusal();
  if (!stored) {
    const record = await db.prepare("SELECT record_json FROM approvals WHERE id = ? AND expires_at_us > ?")
      .bind(id, Date.now() * 1000).first<string>("record_json");
    if (!record || !await verify(JSON.parse(record), keys)) return jsonResponse({ error: "approval_not_found" }, 404);
    const now = Date.now() * 1000;
    await db.prepare(`
      INSERT INTO approval_refusals (approval_id, agent, reason, refused_at_us)
      SELECT id, ?, ?, ? FROM approvals WHERE id = ? AND expires_at_us > ?
      ON CONFLICT(approval_id, agent) DO NOTHING
    `).bind(agent, reason, now, id, now).run();
    stored = await existingRefusal();
    if (!stored) return jsonResponse({ error: "approval_not_found" }, 404);
  }
  // The first report wins. Write the deterministic DO event first (UNIQUE event_id + INSERT OR IGNORE dedupes retries
  // and concurrent calls) and ack D1 only after commit, so partial failures retry cleanly without losing the alert.
  if (stored.alerted) return jsonResponse({ ok: true, id });
  // cloud-health: prefix so the health-only bridge (ALERTS_TO_PAPERCLIP=health-only) delivers it instead of skipping it.
  const eventId = `cloud-health:approval-refusal:${id}:${agent}`;
  await getHubState(env).recordAlertEvent({
    eventId, sourceKey: eventId, op: "open", kind: "health", priority: "high",
    title: "Agent refused a valid approval",
    detail: `Record ${id}, agent ${agent}, reason ${stored.reason}`,
  });
  await db.prepare("UPDATE approval_refusals SET alerted = 1 WHERE approval_id = ? AND agent = ? AND alerted = 0")
    .bind(id, agent).run();
  return jsonResponse({ ok: true, id });
}

export async function handleApprovals(request: Request, env: Env, url: URL, refusalId?: string): Promise<Response> {
  if (!env.OPS_DB) return jsonResponse({ error: "approval_store_unavailable" }, 503);
  try {
    const db = await ensureOpsSchema(env);
    if (!db) return jsonResponse({ error: "approval_store_unavailable" }, 503);
    const keys = publicKeys(env);
    if (refusalId) return await refuse(db, env, request, refusalId, keys);
    if (request.method === "POST" && url.pathname === "/api/approvals/claim") return await claim(db, request, keys, env);
    if (request.method === "GET") return await lookup(db, url, keys);
    return await submit(db, env, request, keys);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) return jsonResponse({ error: "payload_too_large" }, 413);
    // Bound SQL/RPC errors to a fixed code because upstream diagnostics can contain record data.
    return jsonResponse({ error: "approval_service_unavailable" }, 503);
  }
}

const PURGE_AFTER_DAYS = 30;

/** Deletes refusals, then approvals, that expired more than 30 days ago. Errors are swallowed. */
export async function purgeExpiredApprovals(env: Env, nowMs = Date.now()): Promise<void> {
  try {
    const db = await ensureOpsSchema(env);
    if (!db) return;
    const cutoff = (nowMs - PURGE_AFTER_DAYS * DAY_US / 1000) * 1000;
    await db.prepare(
      "DELETE FROM approval_refusals WHERE approval_id IN (SELECT id FROM approvals WHERE expires_at_us < ?)",
    ).bind(cutoff).run();
    await db.prepare("DELETE FROM approvals WHERE expires_at_us < ?").bind(cutoff).run();
    await db.prepare("DELETE FROM approval_claims WHERE expires_at_us < ?").bind(cutoff).run();
  } catch {
    // Best-effort cleanup; the next daily run retries.
  }
}
