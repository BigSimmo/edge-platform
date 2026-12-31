import { approvalKeyStatus, verify, verifyOwnerDecline } from "./approvals";
import { DurableObject } from "cloudflare:workers";
import { LOW_TTL_MS } from "./notaryRules";
import { sha256Hex } from "./checkinKeys";
import {
  PayloadTooLargeError,
  jsonResponse,
  parseBoundedJsonObject,
  requireBearerAuth,
  timingSafeEqualStr,
} from "./security";
import type { Env } from "./types";
import { initOwnerPoll, pollHeld, pollOwner, sendFixedAsk, TARGET, STEP, QUESTION } from "./ownerApprovalPoller";

const LOOKUP_PATH = "/api/approvals";
const CLAIM_PATH = "/api/approvals/claim";
const EXISTING_HUB_HOSTS = new Set(["edge.joshsimpson.me", "hub.joshsimpson.me"]);

export interface OwnerBoundaryEnv extends Env {
  OWNER_APPROVAL_ISSUER_TOKEN?: string;
  OWNER_APPROVAL_BOT_TOKEN?: string;
  NOTARY_SIGNING_KEY?: string;
  NOTARY_KEY_ID?: string;
  OWNER_APPROVAL_STATE?: DurableObjectNamespace;
  OWNER_APPROVAL_BOT_ID?: string;
  OWNER_APPROVAL_CHAT_ID?: string;
  OWNER_APPROVAL_ORIGIN?: string;
  OWNER_APPROVAL_RECIPIENT_TOKEN?: string;
  OWNER_APPROVAL_ENABLED?: string;
}

function error(code: string, status: number): Response {
  return jsonResponse({ error: code }, status, { "cache-control": "no-store" });
}

function dedicatedClaimDigest(raw: string | undefined): string | null {
  try {
    const keys: unknown = JSON.parse(raw || "{}");
    if (keys === null || typeof keys !== "object" || Array.isArray(keys)) return null;
    const entries = Object.entries(keys);
    if (entries.length !== 1) return null;
    const [target, digest] = entries[0];
    return target === TARGET && typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest) ? digest : null;
  } catch {
    return null;
  }
}

type Decision = Record<string, unknown>;

async function authenticated(record: Decision, env: OwnerBoundaryEnv) {
  const status = approvalKeyStatus(env);
  const { request_id, msg_ref, scope, words } = record;
  const ask = typeof request_id === "string" && /^telegram:([1-9]\d{2,19}):([1-9]\d{2,19}):([1-9]\d{0,19})$/.exec(request_id);
  const reply = typeof msg_ref === "string" && /^telegram:([1-9]\d{2,19}):([1-9]\d{0,19})$/.exec(msg_ref);
  const limits = scope as { targets?: unknown; steps?: unknown } | undefined;
  if (!status.parse_ok || status.count !== 1 || !ask || !reply ||
      ask[1] !== env.OWNER_APPROVAL_BOT_ID || ask[2] !== env.OWNER_APPROVAL_CHAT_ID ||
      reply[1] !== ask[1] || reply[2] === ask[3] ||
      record.channel !== "telegram" || record.chat !== "telegram:private" || record.risk !== "low" ||
      record.taken_by !== "hermes-cloud" || record.asked_by !== "hermes-cloud" || record.question !== QUESTION ||
      !Array.isArray(limits?.targets) || limits.targets.length !== 1 || limits.targets[0] !== TARGET ||
      !Array.isArray(limits.steps) || limits.steps.length !== 1 || limits.steps[0] !== STEP) return null;
  const keys = JSON.parse(env.APPROVAL_PUBLIC_KEYS!);
  const declined = record.kind === "owner_declined";
  if (!declined && (record.kind !== "typed" || typeof words !== "string" ||
      !/^(?:yes|i approve|approve)$/i.test(words.trim()))) return null;
  const verified = await (declined ? verifyOwnerDecline : verify)(record, keys);
  const said = Date.parse(String(record.said_at));
  if (!verified || !Number.isFinite(said) || verified.expires > (said + LOW_TTL_MS) * 1000) return null;
  return { ...verified, declined };
}

// Internal storage helpers only, never export them as Worker/DO RPC methods.
// The paired owner poller must supply the original bound request. No public
// write route, D1 import or ingestion of forwarded Telegram text.
export async function storeOwnerDecision(sql: SqlStorage, env: OwnerBoundaryEnv, requestId: string, record: Decision) {
  const raw = JSON.stringify(record);
  const snapshot = JSON.parse(raw);
  if (env.OWNER_APPROVAL_ENABLED !== "true" || requestId !== snapshot.request_id) return false;
  const verified = await authenticated(snapshot, env);
  if (!verified || verified.expires <= Date.now() * 1000) return false;
  // Keep the earlier approval and signed withdrawal. claimed=1 remains durable
  // evidence that a refusal after a claim needs reconciliation, never a rollback receipt.
  return sql.exec(`INSERT INTO decisions (request_id, id, reply, record, expires, declined)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(request_id) DO UPDATE SET withdrawn = 1, withdrawal_record = excluded.record
    WHERE excluded.declined = 1 AND decisions.declined = 0 AND decisions.withdrawn = 0
      AND NOT EXISTS (SELECT 1 FROM decisions WHERE reply = excluded.reply)
    ON CONFLICT DO NOTHING RETURNING id`,
    requestId, verified.id, snapshot.msg_ref, raw, verified.expires, Number(verified.declined)).toArray().length === 1;
}

export function withdrawOwnerDecision(sql: SqlStorage, requestId: string) {
  // Keep the tombstone even if withdrawal arrives before the signed outcome.
  sql.exec(`INSERT INTO decisions (request_id, withdrawn) VALUES (?, 1)
    ON CONFLICT(request_id) DO UPDATE SET withdrawn = 1 WHERE declined = 0`, requestId);
}

// Direct bindings must also pass origin, named object and caller checks.
export class OwnerApprovalState extends DurableObject<OwnerBoundaryEnv> {
  constructor(ctx: DurableObjectState, env: OwnerBoundaryEnv) {
    super(ctx, env);
    initOwnerPoll(ctx.storage.sql);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS decisions (
      request_id TEXT PRIMARY KEY NOT NULL, id TEXT UNIQUE, reply TEXT UNIQUE, record TEXT,
      expires INTEGER, declined INTEGER, withdrawn INTEGER NOT NULL DEFAULT 0, withdrawal_record TEXT,
      claimed INTEGER NOT NULL DEFAULT 0
    )`);
  }

  async alarm() {
    const env = this.env;
    if (!env.OWNER_APPROVAL_STATE || !this.ctx.id.equals(env.OWNER_APPROVAL_STATE.idFromName(TARGET))) return;
    const sql = this.ctx.storage.sql;
    await pollOwner(this.ctx, env, async (requestId, record) => {
      if (!record) return withdrawOwnerDecision(sql, requestId);
      if (await storeOwnerDecision(sql, env, requestId, record)) return;
      // A replay of an already stored event, an earlier decline or an edit
      // tombstone must not reopen the ask. All other failures stop the cursor.
      if (!await authenticated(record, env) ||
          !sql.exec("SELECT 1 FROM decisions WHERE request_id = ?", requestId).toArray().length) {
        throw new Error("Decision not stored");
      }
    });
  }

  async fetch(request: Request): Promise<Response> {
    const env = this.env;
    const sql = this.ctx.storage.sql;
    if (!env.OWNER_APPROVAL_STATE || !this.ctx.id.equals(env.OWNER_APPROVAL_STATE.idFromName(TARGET))) {
      return error("approval_disabled", 503);
    }
    const url = new URL(request.url);
    const lookup = request.method === "GET" && url.pathname === LOOKUP_PATH;
    const claim = request.method === "POST" && url.pathname === CLAIM_PATH;
    const send = request.method === "POST" && url.pathname === "/api/approvals/ask" && !url.search;
    if ((!lookup && !claim && !send) || url.protocol !== "https:" || EXISTING_HUB_HOSTS.has(url.hostname.replace(/\.+$/, "")) ||
        url.origin !== env.OWNER_APPROVAL_ORIGIN) return error("not_found", 404);

    const keyStatus = approvalKeyStatus(env);
    const recipientToken = env.OWNER_APPROVAL_RECIPIENT_TOKEN?.trim();
    const claimDigest = dedicatedClaimDigest(env.APPROVAL_CLAIM_KEYS);
    if (env.OWNER_APPROVAL_ENABLED !== "true" || !env.OWNER_APPROVAL_BOT_ID || !env.OWNER_APPROVAL_CHAT_ID || !keyStatus.parse_ok ||
        keyStatus.count !== 1 || !claimDigest ||
        !recipientToken || recipientToken.length < 32 || claimDigest === await sha256Hex(recipientToken)) return error("approval_disabled", 503);
    if (send) return sendFixedAsk(this.ctx, env, request, claimDigest);
    const auth = requireBearerAuth(request, recipientToken);
    if (auth) return auth;
    if (pollHeld(sql)) return error("owner_poll_unavailable", 503);

    if (lookup) {
      const params = url.searchParams;
      if (params.size !== 2 || params.get("target") !== TARGET || params.get("step") !== STEP) {
        return error("scope_not_allowed", 403);
      }
      const records: Decision[] = [], declines: Decision[] = [];
      const rows = sql.exec<{ record: string }>(`SELECT record FROM decisions
        WHERE withdrawn = 0 AND claimed = 0 AND expires > ? ORDER BY expires, id`, Date.now() * 1000).toArray();
      for (const row of rows) {
        const record = JSON.parse(row.record);
        const valid = await authenticated(record, env);
        if (valid) (valid.declined ? declines : records).push(record);
      }
      return jsonResponse({ records, declines }, 200, { "cache-control": "no-store" });
    }
    if (url.search) return error("scope_not_allowed", 403);

    let body: Record<string, unknown> | null;
    try {
      body = await parseBoundedJsonObject(request, 8192);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) return error("payload_too_large", 413);
      return error("invalid_claim", 400);
    }
    if (!body || Object.keys(body).length !== 4 ||
        typeof body.id !== "string" || typeof body.sig !== "string") return error("invalid_claim", 400);
    if (body.target !== TARGET || body.step !== STEP) return error("scope_not_allowed", 403);
    const key = request.headers.get("X-Approval-Claim-Key");
    if (!key || key.length < 32 || !timingSafeEqualStr(await sha256Hex(key), claimDigest)) {
      return error("claim_not_authorized", 403);
    }
    const unavailable = () => error("approval_unavailable", 409);
    const row = sql.exec<{ record: string }>("SELECT record FROM decisions WHERE id = ? AND declined = 0", body.id).toArray()[0];
    if (!row) return unavailable();
    const record = JSON.parse(row.record);
    const valid = await authenticated(record, env);
    if (!valid || valid.declined || valid.id !== body.id || record.sig !== body.sig || pollHeld(sql)) return unavailable();
    // Recheck the immutable record, withdrawal and lifetime in the winning write.
    const changed = sql.exec(`UPDATE decisions SET claimed = 1 WHERE id = ? AND record = ?
      AND declined = 0 AND withdrawn = 0 AND claimed = 0 AND expires = ? AND expires > ? RETURNING id`,
      body.id, row.record, valid.expires, Date.now() * 1000).toArray();
    return changed.length === 1 && valid.expires > Date.now() * 1000
      ? jsonResponse({ claimed: true, id: body.id }, 201, { "cache-control": "no-store" }) : unavailable();
  }
}

// Separate held entry point. The deployed hub and notary do not import it.
export default {
  async fetch(request: Request, env: OwnerBoundaryEnv): Promise<Response> {
    const state = env.OWNER_APPROVAL_STATE;
    if (!state || env.OWNER_APPROVAL_ENABLED !== "true") return error("approval_disabled", 503);
    return state.get(state.idFromName(TARGET)).fetch(request);
  },
};
