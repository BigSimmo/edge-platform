import { verifyOwnerHubAuth } from "./dashboard";
import { readStopGate } from "./estop";
import { csrfProblem } from "./hubActions";
import { MAIL_ACTIONS_SWITCH_KEY, MAIL_SWITCH_KEY } from "./hubLiveReads";
import { jsonResponse, parseBoundedJsonObject } from "./security";
import type { Env } from "./types";

/**
 * Done, Archive, Flag and Undo on the Mail page, for Josh's three online personal mailboxes. The gateway does the change
 * (and checks the stop and every field again). Nothing here sends or deletes, and no mail text passes through or is logged.
 *
 * - Off unless the private store holds "on" under both the mail switch and the mail actions switch.
 * - Same protection as the other acting buttons: owner sign-in only, POST, JSON, same origin, x-hub-action, refused under the stop.
 * - A change that may have happened is outcome_unknown and is never repeated.
 */
export const MAIL_ACTION_PATH = "/hub-api/mail-action";
const ACTIONS = ["done", "archive", "flag", "undo"];
const ID = { graph: /^graph:[A-Za-z0-9_=+\/-]{1,500}$/, gmail: /^gmail:[A-Za-z0-9_-]{1,100}$/ };
const PROVIDER: Record<string, keyof typeof ID> = { personal: "graph", stoicable: "gmail", examined_learning: "gmail" };
const SEALED = /^v1:[A-Za-z0-9_+=\/:-]{1,8000}$/;
const ERRORS: Record<string, number> = { invalid_request: 400, stopped: 423, sign_in_needed: 502, failed: 502, partly_done: 502, outcome_unknown: 502 };
const GATEWAY_LIMIT_MS = 30_000;

export async function handleHubMailAction(request: Request, env: Env, limitMs = GATEWAY_LIMIT_MS): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  const refuse = (error: string, status: number) => jsonResponse({ ok: false, error }, status, headers);
  if (request.method !== "POST") return jsonResponse({ error: "method_not_allowed" }, 405, { ...headers, allow: "POST" });
  const owner = await verifyOwnerHubAuth(request, env);
  if (owner instanceof Response) return owner;
  const bad = csrfProblem(request);
  if (bad) return refuse(bad, bad === "json_required" ? 415 : 403);
  const switches = await Promise.all([MAIL_SWITCH_KEY, MAIL_ACTIONS_SWITCH_KEY].map((key) => env.OAUTH_KV?.get(key))).catch(() => []);
  if (switches.length !== 2 || switches.some((value) => value !== "on")) return refuse("mail_actions_disabled", 403);

  let body: Record<string, unknown> | null;
  try {
    body = await parseBoundedJsonObject(request, 10_000) as Record<string, unknown> | null;
  } catch {
    return refuse("invalid_request", 400);
  }
  const { action, account, id, undo } = body ?? {};
  const provider = typeof account === "string" && Object.hasOwn(PROVIDER, account) ? PROVIDER[account] : null;
  if (!provider || typeof action !== "string" || !ACTIONS.includes(action) || typeof id !== "string" || !ID[provider].test(id) ||
      (action === "undo" && !(typeof undo === "string" && SEALED.test(undo)))) return refuse("invalid_request", 400);

  const estop = await readStopGate(env, Date.now()).catch(() => null);
  if (!estop || estop.stopped || estop.corrupt) return refuse("stopped", 423);
  const gateway = env.GATEWAY_READS;
  if (!gateway?.mailAction) return refuse("failed", 502);

  let reply: Record<string, unknown> = {};
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const call = gateway.mailAction({ action, account: account as string, id, ...(action === "undo" ? { undo: undo as string } : {}) });
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("deadline")), limitMs); });
    const answer = await Promise.race([call, late]);
    if (answer && typeof answer === "object") reply = answer as Record<string, unknown>;
  } catch {
    // The change may have been made before the answer was lost.
  } finally {
    if (timer) clearTimeout(timer);
  }
  const ok = reply.ok === true;
  const error = ok ? "" : typeof reply.error === "string" && Object.hasOwn(ERRORS, reply.error) ? reply.error : "outcome_unknown";
  const next = typeof reply.id === "string" && ID[provider].test(reply.id) ? reply.id : null;
  const sealed = typeof reply.undo === "string" && SEALED.test(reply.undo) ? reply.undo : null;
  return jsonResponse({
    ok, ...(error ? { error } : {}), ...(next ? { id: next } : {}), ...(sealed && next && error !== "outcome_unknown" ? { undo: sealed } : {}),
  }, ok ? 200 : ERRORS[error], headers);
}
