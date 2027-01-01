import { verifyOwnerHubAuth } from "./dashboard";
import { readStopGate } from "./estop";
import { fetchTarget } from "./monitor";
import { ensureOpsSchema } from "./opsDb";
import { jsonResponse, parseBoundedJsonObject, redactSecrets, resolveSecret } from "./security";
import type { Env } from "./types";

/**
 * F72: dashboard acting buttons. The ONLY effect is creating one Paperclip task. No system is mutated directly.
 *
 * - Off unless HUB_ACTIONS_ENABLED is exactly "true" (default off).
 * - Owner Cloudflare Access only (verifyOwnerHubAuth), POST, JSON, plus CSRF guards: a custom header that a
 *   cross-site form cannot send, and a same-origin check on Origin / Sec-Fetch-Site.
 * - The client sends only an item id and a verb. The task text is built here from the hub's own redacted
 *   title and reason, never from client text.
 * - Dedupe: the same item + verb creates at most one task per hour. Enforced atomically in D1 when OPS_DB is present
 *   (with a KV fallback when OPS_DB is absent). Global cap per hour as a rate limit.
 */
export const ACTION_HEADER = "x-hub-action";
export const DEDUPE_TTL_S = 3600;
export const RATE_MAX_PER_HOUR = 20;
/** Shown on the page as is: a task may exist, but no task id came back to prove it. */
export const NOT_CONFIRMED = "not confirmed, check Paperclip";

export const ACTION_VERBS = {
  retry: { label: "Ask an agent to retry", prefix: "Retry" },
  investigate: { label: "Ask an agent to investigate", prefix: "Investigate" },
} as const;
export type ActionVerb = keyof typeof ACTION_VERBS;

export interface ActionItem { id: string; title: string; reason: string }

export function actionsEnabled(env: Env): boolean {
  return (env.HUB_ACTIONS_ENABLED || "").trim() === "true";
}

const clean = (v: unknown, n: number): string => redactSecrets(String(v ?? "")).replace(/\s+/g, " ").trim().slice(0, n);

/** Pure: the task text from the item's redacted title and reason only. */
export function buildActionTask(verb: ActionVerb, item: ActionItem): { title: string; description: string } {
  const title = clean(`${ACTION_VERBS[verb].prefix}: ${item.title}`, 140);
  const reason = clean(item.reason, 300);
  return { title, description: `${reason || "No further detail."}\n\n_Created from a hub button (${verb}). For reversible live changes, take a backup, note a one-step undo, and verify after. Guards, permanent deletes, spending, billing, credentials, secrets, and PHI/clinical hard lines still require the owner's explicit approval._` };
}

/** Pure: CSRF checks that need no secrets. Returns an error code or null. */
export function csrfProblem(request: Request): string | null {
  if (request.headers.get(ACTION_HEADER) !== "1") return "missing_action_header";
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return "json_required";
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin") return "cross_site";
  const origin = request.headers.get("origin");
  if (origin && origin !== new URL(request.url).origin) return "cross_site";
  return null;
}

async function sha256Hex(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(d)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Finds the item on the hub's own data: server-side needs-you rows, then capabilities. Unknown id -> null. */
export function findActionItem(summary: Record<string, any>, id: string): ActionItem | null {
  for (const n of Array.isArray(summary.needs_you?.items) ? summary.needs_you.items : []) {
    if (n?.id === id) return { id, title: clean(n.title, 120), reason: clean(n.detail, 300) };
  }
  for (const c of Array.isArray(summary.capabilities?.items) ? summary.capabilities.items : []) {
    if (`cap-${c?.id}` === id) {
      const why = (Array.isArray(c.agents) ? c.agents : []).filter((a: any) => !a.available).map((a: any) => `${clean(a.agent, 40)}: ${clean(a.reason, 40)}`).slice(0, 5).join("; ");
      return { id, title: clean(c.label, 120), reason: c.available ? `Currently routed to ${clean(c.route_to, 40)}.` : `No agent is available now. ${why}` };
    }
  }
  return null;
}

export interface CreateResult { ok: boolean; ref?: string; error?: string; /** The create may have happened (response lost, 5xx or unparseable): the claim must be kept. */ ambiguous?: boolean }

/** Stable Paperclip idempotency key: item id + verb + hour bucket, so a retry replays the original issue. */
export async function actionIdempotencyKey(id: string, verb: string, nowMs: number): Promise<string> {
  return `hub-action-${(await sha256Hex(`${id}|${verb}|${Math.floor(nowMs / 3600000)}`)).slice(0, 40)}`;
}

export async function createPaperclipTask(env: Env, task: { title: string; description: string }, idempotencyKey: string): Promise<CreateResult> {
  const apiKey = await resolveSecret(env.PAPERCLIP_API_KEY, env.SS_PAPERCLIP_API_KEY);
  const companyId = (env.PAPERCLIP_COMPANY_ID || "").trim();
  if (!apiKey || !companyId) return { ok: false, error: "paperclip_not_configured" };
  const base = env.PAPERCLIP_PUBLIC_URL.replace(/\/+$/, "");
  try {
    const resp = await fetchTarget("paperclip-hub", `${base}/api/companies/${encodeURIComponent(companyId)}/issues`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ ...task, priority: "medium", status: "todo", idempotencyKey }),
    }, env);
    if (!resp.ok) return { ok: false, error: `paperclip_http_${resp.status}`, ambiguous: resp.status >= 500 };
    try {
      const created = (await resp.json()) as { id?: unknown; identifier?: unknown } | null;
      const ref = [created?.identifier, created?.id].find((v) => typeof v === "string" && v.trim() !== "");
      return ref ? { ok: true, ref: clean(ref, 40) } : { ok: false, error: "paperclip_no_task_id", ambiguous: true };
    } catch {
      return { ok: false, error: "paperclip_response_unreadable", ambiguous: true };
    }
  } catch {
    return { ok: false, error: "paperclip_unreachable", ambiguous: true };
  }
}

export async function handleHubAction(request: Request, env: Env, summaryFn: (env: Env) => Promise<Record<string, any>>): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  if (request.method !== "POST") return jsonResponse({ error: "method_not_allowed" }, 405, { ...headers, allow: "POST" });
  if (!actionsEnabled(env)) return jsonResponse({ ok: false, error: "actions_disabled" }, 403, headers);
  const owner = await verifyOwnerHubAuth(request, env);
  if (owner instanceof Response) return owner;
  const bad = csrfProblem(request);
  if (bad) return jsonResponse({ ok: false, error: bad }, bad === "json_required" ? 415 : 403, headers);

  let id = "";
  let verb: string = "";
  try {
    const body = await parseBoundedJsonObject(request, 1024);
    id = typeof body?.item_id === "string" ? body.item_id.slice(0, 80) : "";
    verb = typeof body?.verb === "string" ? body.verb : "";
  } catch {
    return jsonResponse({ ok: false, error: "invalid_body" }, 400, headers);
  }
  if (!id || !Object.hasOwn(ACTION_VERBS, verb)) return jsonResponse({ ok: false, error: "invalid_body" }, 400, headers);

  const nowMs = Date.now();
  const estop = await readStopGate(env, nowMs).catch(() => null);
  if (!estop || estop.stopped || estop.corrupt) return jsonResponse({ ok: false, error: "estop_active" }, 423, headers);

  const dedupeKey = `hub-action:${await sha256Hex(`${id}|${verb}`)}`;
  const hourBucket = Math.floor(nowMs / 3600000);

  if (env.OPS_DB) {
    let db: D1Database | null;
    try {
      db = await ensureOpsSchema(env);
    } catch {
      return jsonResponse({ ok: false, error: "dedupe_store_unavailable" }, 503, headers);
    }
    if (!db) return jsonResponse({ ok: false, error: "dedupe_store_unavailable" }, 503, headers);

    const item = findActionItem(await summaryFn(env), id);
    if (!item) return jsonResponse({ ok: false, error: "unknown_item" }, 404, headers);

    // Atomic dedupe claim first (reclaiming any expired row for this key).
    const claim = await db
      .prepare(
        `INSERT INTO hub_action_dedupe (dedupe_key, task_ref, expires_at) VALUES (?, NULL, ?)
         ON CONFLICT(dedupe_key) DO UPDATE SET task_ref = NULL, expires_at = excluded.expires_at
         WHERE hub_action_dedupe.expires_at <= ?`,
      )
      .bind(dedupeKey, nowMs + DEDUPE_TTL_S * 1000, nowMs)
      .run();
    if (Number(claim.meta?.changes ?? 0) !== 1) {
      const existing = await db.prepare("SELECT task_ref FROM hub_action_dedupe WHERE dedupe_key = ?").bind(dedupeKey).first<{ task_ref: string | null }>();
      const task = existing?.task_ref || null;
      return task
        ? jsonResponse({ ok: true, duplicate: true, created: false, task }, 200, headers)
        : jsonResponse({ ok: false, error: NOT_CONFIRMED, may_have_been_created: true }, 409, headers);
    }

    // Atomic 20/hr rate limit increment.
    const rate = await db
      .prepare(
        `INSERT INTO hub_action_rate (bucket, count, expires_at) VALUES (?, 1, ?)
         ON CONFLICT(bucket) DO UPDATE SET count = count + 1
         WHERE hub_action_rate.count < ?`,
      )
      .bind(hourBucket, (hourBucket + 2) * 3600000, RATE_MAX_PER_HOUR)
      .run();
    if (Number(rate.meta?.changes ?? 0) !== 1) {
      await db.prepare("DELETE FROM hub_action_dedupe WHERE dedupe_key = ? AND task_ref IS NULL").bind(dedupeKey).run().catch(() => undefined);
      return jsonResponse({ ok: false, error: "rate_limited" }, 429, { ...headers, "retry-after": "3600" });
    }

    const made = await createPaperclipTask(env, buildActionTask(verb as ActionVerb, item), await actionIdempotencyKey(id, verb, nowMs));
    if (!made.ok) {
      if (!made.ambiguous) {
        await db.prepare("DELETE FROM hub_action_dedupe WHERE dedupe_key = ? AND task_ref IS NULL").bind(dedupeKey).run().catch(() => undefined);
      }
      return jsonResponse({ ok: false, error: made.ambiguous ? NOT_CONFIRMED : made.error ?? "create_failed", ...(made.ambiguous ? { reason: made.error, may_have_been_created: true } : {}) }, 502, headers);
    }
    await db.prepare("UPDATE hub_action_dedupe SET task_ref = ? WHERE dedupe_key = ?").bind(made.ref ?? "", dedupeKey).run().catch(() => undefined);
    return jsonResponse({ ok: true, created: true, task: made.ref }, 200, headers);
  }

  const kv = env.OAUTH_KV;
  if (!kv) return jsonResponse({ ok: false, error: "dedupe_store_unavailable" }, 503, headers);

  const item = findActionItem(await summaryFn(env), id);
  if (!item) return jsonResponse({ ok: false, error: "unknown_item" }, 404, headers);

  // Its own key: KV refuses a second write to the claim within a second.
  const madeKey = `${dedupeKey}:made`;
  if (await kv.get(dedupeKey)) {
    // "Already created" only when the first press got a task id back.
    const task = await kv.get(madeKey);
    return task
      ? jsonResponse({ ok: true, duplicate: true, created: false, task }, 200, headers)
      : jsonResponse({ ok: false, error: NOT_CONFIRMED, may_have_been_created: true }, 409, headers);
  }
  const rateKey = `hub-action-rate:${hourBucket}`;
  const used = Number((await kv.get(rateKey)) || 0);
  if (used >= RATE_MAX_PER_HOUR) return jsonResponse({ ok: false, error: "rate_limited" }, 429, { ...headers, "retry-after": "3600" });

  // Claim first so a double click cannot create two tasks. Every attempt (including failures) counts toward the hourly cap.
  // A definite failure releases the claim so a retry works; an ambiguous one (response lost or unreadable) keeps it until it
  // expires, and the stable idempotencyKey makes Paperclip replay the original issue if the create had in fact happened.
  // KV is not atomic when OPS_DB is absent, so this fallback narrows the race window rather than eliminating it.
  await kv.put(dedupeKey, "1", { expirationTtl: DEDUPE_TTL_S });
  await kv.put(rateKey, String(used + 1), { expirationTtl: 7200 });
  const made = await createPaperclipTask(env, buildActionTask(verb as ActionVerb, item), await actionIdempotencyKey(id, verb, nowMs));
  if (!made.ok) {
    if (!made.ambiguous) await kv.delete(dedupeKey).catch(() => undefined);
    return jsonResponse({ ok: false, error: made.ambiguous ? NOT_CONFIRMED : made.error ?? "create_failed", ...(made.ambiguous ? { reason: made.error, may_have_been_created: true } : {}) }, 502, headers);
  }
  await kv.put(madeKey, made.ref ?? "", { expirationTtl: DEDUPE_TTL_S }).catch(() => undefined);
  return jsonResponse({ ok: true, created: true, task: made.ref }, 200, headers);
}
