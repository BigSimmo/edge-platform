import type { ClientProfileId, Env, ReadonlyPcCommandName } from "./types";
import {
  assertSafePublicUrl,
  checkStoreSendPatientData,
  checkObjectStoreSendPatientData,
  redactSecrets,
  resolveSecret,
  timingSafeEqualStr,
} from "./security";
import { readStopGate } from "./estop";
import { resolveAccessAndBridgeAuth } from "./monitor";
import { parseCheckinKeys, sha256Hex } from "./checkinKeys";
import { fetchReadonlyPcResponse, protectReadonlyPcReceipt } from "./readonly-pc-guard";

export const READONLY_PC_CMD_TIMEOUT_MS = 20_000;

export const READONLY_PC_COMMANDS = new Set<ReadonlyPcCommandName>([
  "health",
  "disk_free",
  "service_status",
  "rag_health",
  "uptime",
  "tunnel_status",
]);

const BASE_READ_TOOLS = [
  "edge_status",
  "edge_brief",
  "edge_command_digest",
  "estate_health_summary",
  "edge_monitor_check",
  "edge_inbox_list",
  "edge_workflow_status",
  "edge_ai_gateway_info",
  "edge_backups_list",
  "edge_paperclip_backup_check",
  "edge_ops_query",
  "edge_watcher_list",
  "edge_webhook_effect_status",
] as const;

const GENERAL_CLOUD_TOOLS = [
  ...BASE_READ_TOOLS,
  "edge_browser_markdown",
  "edge_inbox_enqueue",
  "edge_workflow_start",
  "edge_watcher_check",
  "edge_share_create",
  "edge_share_revoke",
] as const;

const MAIL_SEARCH_TOOLS = ["mail_outlook_search"] as const;

/** Read-only cross-source search (cloud door); allowed for the four cloud agent clients and their search-only labels only. */
const CLOUD_SEARCH_TOOLS = ["search_everywhere"] as const;

/** Heartbeat check-in tool; allowed only for signed-in agent profiles that send heartbeats (never anonymous, dot, or search-only). */
const HEARTBEAT_TOOLS = ["edge_checkin"] as const;

const LOCAL_ONLY_TOOLS = [
  "edge_pc_cmd_enqueue",
  "edge_pc_readonly_cmd",
  "patient_lookup",
] as const;

/**
 * L1.8 / L3-13 per-client tool allow-lists.
 * - `anonymous` and all cloud clients (`hermes-cloud`, `openclaw`, `grok`, `dot`) NEVER get `edge_pc_cmd_enqueue` or `patient_lookup`.
 * - `dot` stays off `edge_pc_cmd_enqueue` (uses L1.10 guarded PC door or L1.11 S25 fallback).
 * - Mail here is search only (no read, draft, send, reply or forward tool exists).
 */
export const CLIENT_TOOL_ALLOWLISTS: Record<ClientProfileId, ReadonlySet<string>> = {
  anonymous: new Set<string>([...GENERAL_CLOUD_TOOLS]),
  dot: new Set<string>([...BASE_READ_TOOLS, ...MAIL_SEARCH_TOOLS, ...CLOUD_SEARCH_TOOLS]),
  "hermes-cloud": new Set<string>([
    ...GENERAL_CLOUD_TOOLS,
    ...HEARTBEAT_TOOLS,
    ...MAIL_SEARCH_TOOLS,
    ...CLOUD_SEARCH_TOOLS,
    "edge_pc_readonly_cmd",
  ]),
  openclaw: new Set<string>([
    ...GENERAL_CLOUD_TOOLS,
    ...HEARTBEAT_TOOLS,
    ...MAIL_SEARCH_TOOLS,
    ...CLOUD_SEARCH_TOOLS,
    "edge_pc_readonly_cmd",
  ]),
  grok: new Set<string>([
    ...GENERAL_CLOUD_TOOLS,
    ...HEARTBEAT_TOOLS,
    ...MAIL_SEARCH_TOOLS,
    ...CLOUD_SEARCH_TOOLS,
    "edge_pc_readonly_cmd",
  ]),
  // Search-only labels (Josh, 13 Dec 2026): a cloud agent can switch on search_everywhere without also gaining
  // the mail search tool or edge_pc_readonly_cmd that its full label carries. Each adds only the search tool
  // to what an unlabelled (anonymous) caller already gets; dot-search keeps dot's narrower base set.
  "hermes-cloud-search": new Set<string>([...GENERAL_CLOUD_TOOLS, ...CLOUD_SEARCH_TOOLS]),
  "openclaw-search": new Set<string>([...GENERAL_CLOUD_TOOLS, ...CLOUD_SEARCH_TOOLS]),
  "grok-search": new Set<string>([...GENERAL_CLOUD_TOOLS, ...CLOUD_SEARCH_TOOLS]),
  "dot-search": new Set<string>([...BASE_READ_TOOLS, ...CLOUD_SEARCH_TOOLS]),
  "pc-operator": new Set<string>([
    ...GENERAL_CLOUD_TOOLS,
    ...HEARTBEAT_TOOLS,
    ...MAIL_SEARCH_TOOLS,
    ...LOCAL_ONLY_TOOLS,
  ]),
  "hermes-local": new Set<string>([
    ...GENERAL_CLOUD_TOOLS,
    ...HEARTBEAT_TOOLS,
    ...MAIL_SEARCH_TOOLS,
    ...LOCAL_ONLY_TOOLS,
  ]),
  "antigravity-local": new Set<string>([
    ...GENERAL_CLOUD_TOOLS,
    ...HEARTBEAT_TOOLS,
    ...MAIL_SEARCH_TOOLS,
    ...LOCAL_ONLY_TOOLS,
  ]),
  "claude-local": new Set<string>([
    ...GENERAL_CLOUD_TOOLS,
    ...HEARTBEAT_TOOLS,
    ...MAIL_SEARCH_TOOLS,
    ...LOCAL_ONLY_TOOLS,
  ]),
  "codex-local": new Set<string>([
    ...GENERAL_CLOUD_TOOLS,
    ...HEARTBEAT_TOOLS,
    ...MAIL_SEARCH_TOOLS,
    ...LOCAL_ONLY_TOOLS,
  ]),
};

const CLIENT_ALIASES: Record<string, ClientProfileId> = {
  anonymous: "anonymous",
  dot: "dot",
  "openai-dot": "dot",
  "chatgpt-dot": "dot",
  "hermes-cloud": "hermes-cloud",
  "cloud-hermes": "hermes-cloud",
  openclaw: "openclaw",
  "openclaw-cloud": "openclaw",
  "openclaw-local": "openclaw",
  grok: "grok",
  "grok-cli": "grok",
  "grok-bot": "grok",
  grokbot: "grok",
  "hermes-cloud-search": "hermes-cloud-search",
  "openclaw-search": "openclaw-search",
  "dot-search": "dot-search",
  "grok-search": "grok-search",
  "pc-operator": "pc-operator",
  "hermes-local": "hermes-local",
  "antigravity-local": "antigravity-local",
  antigravity: "antigravity-local",
  "claude-local": "claude-local",
  "claude-cli": "claude-local",
  "codex-local": "codex-local",
  codex: "codex-local",
};

/** Profiles a per-agent search bearer (EDGE_CLIENT_TOKENS) may hold. Nothing else can be keyed this way. */
const SEARCH_TOKEN_PROFILES = new Set<ClientProfileId>([
  "hermes-cloud-search",
  "openclaw-search",
  "dot-search",
  "grok-search",
]);
/** Tools a search bearer may list or call. The bearer alone decides the profile; headers are ignored. */
export const SEARCH_TOKEN_TOOLS: ReadonlySet<string> = new Set<string>(["search_everywhere"]);
const searchTokenProfiles = new WeakMap<Request, ClientProfileId>();
/** Tools a per-agent HUB_CHECKIN_KEYS bearer may list or call on /mcp. The bearer alone decides the agent and profile. */
export const CHECKIN_TOKEN_TOOLS: ReadonlySet<string> = new Set<string>(HEARTBEAT_TOOLS);
export interface VerifiedCheckinBinding {
  agent: string;
  profile: ClientProfileId;
}
const checkinTokenBindings = new WeakMap<Request, VerifiedCheckinBinding>();

/**
 * F10: authenticate a per-agent search bearer from EDGE_CLIENT_TOKENS. Returns the bound search profile, or null.
 * Fails closed: any malformed entry (unknown profile, non-printable or short value, a value equal to the shared hub
 * token or to another entry) disables every search bearer.
 */
export async function authenticateSearchToken(
  request: Request,
  env: Pick<Env, "EDGE_CLIENT_TOKENS" | "EDGE_HUB_TOKEN" | "SS_EDGE_HUB_TOKEN" | "EDGE_HUB_TOKEN_NEXT">,
): Promise<ClientProfileId | null> {
  const raw = (env.EDGE_CLIENT_TOKENS || "").trim();
  if (!raw) return null;
  const bearer = /^Bearer\s+(.+)$/i.exec((request.headers.get("authorization") || "").trim())?.[1].trim() ?? "";
  if (!bearer) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const shared = await resolveSecret(env.EDGE_HUB_TOKEN, env.SS_EDGE_HUB_TOKEN);
  const next = (env.EDGE_HUB_TOKEN_NEXT || "").trim();
  const seen = new Set<string>([shared, next].filter(Boolean));
  let matched: ClientProfileId | null = null;
  for (const [id, token] of Object.entries(parsed as Record<string, unknown>)) {
    if (!SEARCH_TOKEN_PROFILES.has(id as ClientProfileId) || typeof token !== "string" ||
        !/^[!-~]{32,}$/.test(token) || seen.has(token)) {
      return null;
    }
    seen.add(token);
    if (timingSafeEqualStr(bearer, token)) matched = id as ClientProfileId;
  }
  if (matched) searchTokenProfiles.set(request, matched);
  return matched;
}

/** True when this request was authenticated by a per-agent search bearer (not the shared hub token). */
export function isSearchTokenRequest(request: Request): boolean {
  return searchTokenProfiles.has(request);
}

/**
 * Authenticate a per-agent HUB_CHECKIN_KEYS bearer for MCP `edge_checkin`.
 * Only keys whose agent name maps to a heartbeat-allowlisted profile may bind on /mcp;
 * headers never select the profile or the recorded agent name.
 */
export async function authenticateCheckinMcpToken(
  request: Request,
  env: Pick<Env, "HUB_CHECKIN_KEYS" | "EDGE_HUB_TOKEN" | "SS_EDGE_HUB_TOKEN" | "EDGE_HUB_TOKEN_NEXT">,
): Promise<VerifiedCheckinBinding | null> {
  const keys = parseCheckinKeys(env.HUB_CHECKIN_KEYS);
  if (!keys) return null;
  const bearer = /^Bearer\s+(.+)$/i.exec((request.headers.get("authorization") || "").trim())?.[1].trim() ?? "";
  if (!bearer) return null;
  const shared = await resolveSecret(env.EDGE_HUB_TOKEN, env.SS_EDGE_HUB_TOKEN);
  const next = (env.EDGE_HUB_TOKEN_NEXT || "").trim();
  if ((shared && timingSafeEqualStr(bearer, shared)) || (next && timingSafeEqualStr(bearer, next))) {
    return null;
  }
  const suppliedHash = await sha256Hex(bearer);
  const seenHashes = new Set<string>();
  const matchedAgents: string[] = [];
  for (const [agent, expectedHash] of keys.entries()) {
    // Fail closed if two configured agents share the same check-in key hash (ambiguous identity).
    if (seenHashes.has(expectedHash)) return null;
    seenHashes.add(expectedHash);
    if (timingSafeEqualStr(suppliedHash, expectedHash)) matchedAgents.push(agent);
  }
  if (matchedAgents.length !== 1) return null;
  const matchedAgent = matchedAgents[0];
  const normalized = matchedAgent.trim().toLowerCase();
  const profile = CLIENT_ALIASES[normalized];
  if (!profile || !CLIENT_TOOL_ALLOWLISTS[profile].has("edge_checkin")) return null;
  const binding: VerifiedCheckinBinding = { agent: normalized, profile };
  checkinTokenBindings.set(request, binding);
  return binding;
}

/** Returns the verified per-agent check-in binding for this request, or null for shared hub / search / unauthenticated requests. */
export function getVerifiedCheckinBinding(request: Request): VerifiedCheckinBinding | null {
  return checkinTokenBindings.get(request) ?? null;
}

export function resolveClientProfile(request: Request): ClientProfileId {
  const bound = searchTokenProfiles.get(request);
  if (bound) return bound;
  const checkinBound = checkinTokenBindings.get(request);
  if (checkinBound) return checkinBound.profile;
  const raw = (
    request.headers.get("x-edge-client-id") ||
    request.headers.get("x-client-id") ||
    ""
  )
    .trim()
    .toLowerCase();
  if (!raw) return "anonymous";
  return CLIENT_ALIASES[raw] ?? "anonymous";
}

export function isLocalClientProfile(client: ClientProfileId): boolean {
  return (
    client === "pc-operator" ||
    client === "hermes-local" ||
    client === "antigravity-local" ||
    client === "claude-local" ||
    client === "codex-local"
  );
}

export function isReadonlyPcCmdEnabled(env?: Pick<Env, "ENABLE_READONLY_PC_CMD">): boolean {
  return (env?.ENABLE_READONLY_PC_CMD || "").trim().toLowerCase() === "true";
}

export function isGrokBoxRouteEnabled(env?: Pick<Env, "ENABLE_GROK_BOX_ROUTE" | "GROK_BOX_ROUTE_URL">): boolean {
  return (
    (env?.ENABLE_GROK_BOX_ROUTE || "").trim().toLowerCase() === "true" &&
    Boolean((env?.GROK_BOX_ROUTE_URL || "").trim())
  );
}

export function isToolAllowedForClient(
  client: ClientProfileId,
  toolName: string,
  env?: Pick<Env, "ENABLE_READONLY_PC_CMD">,
): boolean {
  if (toolName === "edge_pc_readonly_cmd" && !isReadonlyPcCmdEnabled(env)) {
    return false;
  }
  const allowlist = CLIENT_TOOL_ALLOWLISTS[client] ?? CLIENT_TOOL_ALLOWLISTS.anonymous;
  return allowlist.has(toolName);
}

/** The general inbox may queue PC mail commands only for callers that hold the PC command tool itself. */
export function isInboxTargetAllowedForClient(client: ClientProfileId, target: unknown, env?: Pick<Env, "ENABLE_READONLY_PC_CMD">): boolean {
  return target !== "pc-mail-cmd" || isToolAllowedForClient(client, "edge_pc_cmd_enqueue", env);
}

export function validateReadonlyPcCommand(input: unknown): { cmd: ReadonlyPcCommandName } {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("readonly pc-cmd payload must be a JSON object");
  }
  const obj = input as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (key !== "cmd" && key !== "route") {
      throw new Error(`Unexpected field in readonly pc-cmd: ${key}`);
    }
  }
  const cmd = typeof obj.cmd === "string" ? obj.cmd.trim() : "";
  if (!READONLY_PC_COMMANDS.has(cmd as ReadonlyPcCommandName)) {
    throw new Error(
      "cmd must be one of: health, disk_free, service_status, rag_health, uptime, tunnel_status",
    );
  }
  return { cmd: cmd as ReadonlyPcCommandName };
}

export interface ReadonlyPcCommandResult {
  ok: boolean;
  route: "primary" | "grok-box";
  cmd: ReadonlyPcCommandName;
  timeoutMs: number;
  status: number;
  output?: unknown;
  error?: string;
}

/**
 * L1.8 / L3-13 fixed read-only PC command runner with hard 20s timeout and 2nd non-SSH Grok-box route hook (Q200).
 * Remains disabled until S3 Cloudflare Access approval sets ENABLE_READONLY_PC_CMD="true".
 */
export async function executeReadonlyPcCommand(
  env: Env,
  cmd: ReadonlyPcCommandName,
  options: { route?: "primary" | "grok-box"; fetcher?: typeof fetch } = {},
): Promise<ReadonlyPcCommandResult> {
  const estop = await readStopGate(env);
  if (estop.stopped || estop.corrupt) {
    throw new Error(
      estop.corrupt
        ? "estop_blocked (estop_corrupt_stop): Global ESTOP state is corrupt/unavailable"
        : `estop_blocked (estop_active): ${estop.reason || "Manual emergency stop"}`,
    );
  }

  const route = options.route === "grok-box" ? "grok-box" : "primary";
  if (route === "grok-box") {
    if (!isGrokBoxRouteEnabled(env)) {
      throw new Error("grok_box_route_disabled_pending_s3_access");
    }
  } else if (!isReadonlyPcCmdEnabled(env)) {
    throw new Error("readonly_pc_cmd_disabled_pending_s3_access");
  }

  const targetBase =
    route === "grok-box"
      ? assertSafePublicUrl(env.GROK_BOX_ROUTE_URL || "").toString().replace(/\/+$/, "")
      : (env.MAIL_MCP_URL || "https://mail-mcp.joshsimpson.me").replace(/\/+$/, "");

  const auth = await resolveAccessAndBridgeAuth(env);
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  };
  if (auth.accessClientId) headers["CF-Access-Client-Id"] = auth.accessClientId;
  if (auth.accessClientSecret) headers["CF-Access-Client-Secret"] = auth.accessClientSecret;
  if (auth.mailMcpToken) headers["Authorization"] = `Bearer ${auth.mailMcpToken}`;

  const result = await fetchReadonlyPcResponse(
    `${targetBase}/api/pc-cmd/readonly`,
    { method: "POST", headers, body: JSON.stringify({ cmd, timeout_ms: READONLY_PC_CMD_TIMEOUT_MS }) },
    options.fetcher ?? fetch,
    READONLY_PC_CMD_TIMEOUT_MS,
  );
  const common = { route, cmd, timeoutMs: READONLY_PC_CMD_TIMEOUT_MS, status: result.status } as const;
  if (!result.ok) return { ...common, ok: false, error: result.failure };
  const receipt = protectReadonlyPcReceipt(result.rawText, {
    checkRaw: checkStoreSendPatientData,
    checkObject: checkObjectStoreSendPatientData,
    redact: redactSecrets,
  });
  return receipt.ok
    ? { ...common, ok: true, output: receipt.output }
    : { ...common, ok: false, status: receipt.failure === "blocked_patient_store_send_filter" ? 403 : result.status, error: receipt.failure };
}
