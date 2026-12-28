import { isLiveReport } from "./liveTracker";
import { isRulesFingerprint } from "./rulesCheckin";
import { parseBoundedJsonObject, resolveSecret, timingSafeEqualStr } from "./security";
import type { Env } from "./types";

/**
 * Per-consumer check-in keys (HUB_CHECKIN_KEYS).
 *
 * HUB_CHECKIN_KEYS is a JSON object mapping agent name -> lowercase hex SHA-256 of that consumer's key.
 * A key is honoured ONLY for POST /api/checkin, and only when sha256(key) equals the stored hash for body.agent.
 * Anything else (other routes, other agents, malformed config) falls through to the normal auth failure,
 * so a check-in key can never reach ESTOP, admin, inbox or any other route.
 */

const MAX_BODY = 16384;
const HEX64 = /^[0-9a-f]{64}$/;

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Parse the secret. Any problem returns null: the feature is off. Invalid entries are dropped. */
export function parseCheckinKeys(raw: string | undefined): Map<string, string> | null {
  const text = (raw || "").trim();
  if (!text) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const out = new Map<string, string>();
  for (const [agent, hash] of Object.entries(parsed as Record<string, unknown>)) {
    const key = agent.trim().toLowerCase();
    if (key && typeof hash === "string" && HEX64.test(hash.trim().toLowerCase())) out.set(key, hash.trim().toLowerCase());
  }
  return out.size ? out : null;
}

/**
 * If `request` is POST /api/checkin carrying a valid per-consumer key for its body.agent, returns a replayable
 * request (body re-supplied) plus the consumer name. Otherwise null (caller keeps its original auth failure).
 */
export async function authorizeCheckinKey(request: Request, env: Env, path: string): Promise<{ request: Request; agent: string } | null> {
  if (request.method !== "POST" || path !== "/api/checkin") return null;
  if (!parseCheckinKeys(env.HUB_CHECKIN_KEYS) && !parseCheckinKeys(env.HUB_RECEIPT_KEYS)) return null;
  const match = /^Bearer\s+(.+)$/i.exec((request.headers.get("authorization") || "").trim());
  if (!match) return null;
  const supplied = match[1].trim();
  if (!supplied) return null;

  let text: string;
  let body: Record<string, unknown>;
  try {
    const clone = request.clone();
    const parsed = await parseBoundedJsonObject(clone, MAX_BODY);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    body = parsed as Record<string, unknown>;
    text = JSON.stringify(body);
  } catch {
    return null;
  }
  const agent = typeof body.agent === "string" ? body.agent.trim().toLowerCase() : "";
  // Live reports have their own key list, so a heartbeat key gains nothing and a receipt key can't send heartbeats.
  const keys = parseCheckinKeys(isLiveReport(body) ? env.HUB_RECEIPT_KEYS : env.HUB_CHECKIN_KEYS);
  if (!keys) return null;
  const expected = agent ? keys.get(agent) : undefined;
  // Always hash and compare, so timing does not reveal whether the agent has a key.
  const suppliedHash = await sha256Hex(supplied);
  const ok = timingSafeEqualStr(suppliedHash, expected ?? "0".repeat(64)) && expected !== undefined;
  if (!ok) return null;
  // Plain heartbeats only: no admin audit, rules fingerprints or proof retirement through a consumer key.
  if (body.kind === "admin-audit" || isRulesFingerprint(body) || body.status === "retired") return null;

  const headers = new Headers(request.headers);
  headers.set("content-type", "application/json");
  headers.delete("content-length");
  return { request: new Request(request.url, { method: "POST", headers, body: text }), agent };
}

/**
 * F66: per-agent read key for GET /api/agent/ask. The agent names itself in the x-hub-agent header and presents its
 * key as a Bearer token; sha256(key) must equal that agent's hash in HUB_ASK_KEYS (same shape as HUB_CHECKIN_KEYS,
 * a separate secret so a check-in key never gains read access). Honoured for that one GET route and nothing else.
 */
export async function authorizeAskKey(request: Request, env: Env, path: string): Promise<{ agent: string } | null> {
  if (request.method !== "GET" || path !== "/api/agent/ask") return null;
  const keys = parseCheckinKeys(env.HUB_ASK_KEYS);
  if (!keys) return null;
  const match = /^Bearer\s+(.+)$/i.exec((request.headers.get("authorization") || "").trim());
  const supplied = match ? match[1].trim() : "";
  if (!supplied) return null;
  const agent = (request.headers.get("x-hub-agent") || "").trim().toLowerCase().slice(0, 64);
  const expected = agent ? keys.get(agent) : undefined;
  const suppliedHash = await sha256Hex(supplied);
  const ok = timingSafeEqualStr(suppliedHash, expected ?? "0".repeat(64)) && expected !== undefined;
  return ok ? { agent } : null;
}

/**
 * Voice-only key for the iPhone shortcut. HUB_VOICE_KEYS has the shape of HUB_CHECKIN_KEYS; the name is a device label.
 * Honoured for POST /api/voice-note and nothing else, so a lost phone never exposes the hub's main key. A key that is
 * the main key, or listed under two names, is refused.
 */
export async function authorizeVoiceKey(request: Request, env: Env, path: string): Promise<{ device: string } | null> {
  if (request.method !== "POST" || path !== "/api/voice-note") return null;
  const device = await soleKeyHolder(request, env, env.HUB_VOICE_KEYS);
  return device ? { device } : null;
}

/** Everything the Hermes text key opens. Anything not listed is refused, lifting the stop included. */
const TEXT_KEY_ROUTES: ReadonlySet<string> = new Set(["GET /api/brief", "GET /api/incidents", "POST /api/estop/stop"]);

/**
 * Narrow key for controlling Hermes by text: read the brief and open incidents, and press the emergency stop.
 * HUB_TEXT_KEYS has the shape of HUB_CHECKIN_KEYS.
 */
export async function authorizeTextKey(request: Request, env: Env, path: string): Promise<{ agent: string } | null> {
  if (!TEXT_KEY_ROUTES.has(`${request.method} ${path}`)) return null;
  const agent = await soleKeyHolder(request, env, env.HUB_TEXT_KEYS);
  return agent ? { agent } : null;
}

/** The one name whose hash matches the Bearer key. The hub's main key, or a key listed under two names, matches nobody. */
async function soleKeyHolder(request: Request, env: Env, list: string | undefined): Promise<string | null> {
  const keys = parseCheckinKeys(list);
  if (!keys) return null;
  const supplied = /^Bearer\s+(.+)$/i.exec((request.headers.get("authorization") || "").trim())?.[1].trim() ?? "";
  if (!supplied) return null;
  const main = [await resolveSecret(env.EDGE_HUB_TOKEN, env.SS_EDGE_HUB_TOKEN), (env.EDGE_HUB_TOKEN_NEXT || "").trim()];
  if (main.some((t) => t && timingSafeEqualStr(supplied, t))) return null;
  const suppliedHash = await sha256Hex(supplied);
  const matches = [...keys].filter(([, hash]) => timingSafeEqualStr(suppliedHash, hash));
  return matches.length === 1 ? matches[0][0] : null;
}
