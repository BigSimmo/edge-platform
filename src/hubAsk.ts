import { redactSecrets, jsonResponse, checkStoreSendPatientData } from "./security";

/**
 * F66: "Ask the hub". Read-only keyword search over records the hub already holds (the same summary the page
 * renders). Returns at most ASK_MAX records, each with its source, redacted. No writes, no provider calls.
 */
export const ASK_MAX = 20;
const Q_MAX = 120;

export interface AskRecord { source: string; type: string; id: string; name: string; status: string | null; detail: string }

const clean = (v: unknown, n: number): string => redactSecrets(String(v ?? "")).replace(/\s+/g, " ").trim().slice(0, n);
const list = (v: unknown): Array<Record<string, unknown>> => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object") as Array<Record<string, unknown>> : []);

/** Free-text check-in field: secret-redacted, and withheld entirely if the patient filter flags possible patient detail. */
function safeField(v: unknown, n: number, withheld: string): string {
  const text = clean(v, n);
  if (!text) return "";
  return checkStoreSendPatientData(text).blocked ? withheld : text;
}

/** Free-text check-in notes: secret-redacted, and withheld entirely if the patient filter flags possible patient detail. */
export function safeNote(v: unknown, n: number): string {
  return safeField(v, n, "[note withheld: possible patient detail]");
}

export const ASK_CACHE_TTL_MS = 30_000;
const askCache = new Map<string, { at: number; summary: Record<string, any> }>();
/** Per-agent short cache so a polling asker cannot rebuild the whole hub summary on every request. */
export async function cachedAskSummary(agent: string, build: () => Promise<Record<string, any>>, now = Date.now()): Promise<Record<string, any>> {
  const hit = askCache.get(agent);
  if (hit && now - hit.at < ASK_CACHE_TTL_MS && now >= hit.at) return hit.summary;
  const summary = await build();
  if (askCache.size >= 50) askCache.clear();
  askCache.set(agent, { at: now, summary });
  return summary;
}
export function resetAskCache(): void { askCache.clear(); }

export function normaliseAskQuery(raw: unknown): string {
  return clean(raw, Q_MAX).toLowerCase();
}

/** Flatten the parts of a hub summary that answer "what exists" into searchable records. */
export function askRecords(summary: Record<string, any>): AskRecord[] {
  const out: AskRecord[] = [];
  const registry = (summary.registry ?? {}) as Record<string, unknown>;
  for (const kind of ["agents", "servers", "connections", "browser-routes"]) {
    for (const r of list(registry[kind])) {
      out.push({ source: "registry", type: kind, id: clean(r.id, 60), name: clean(r.name, 80), status: null, detail: kind === "connections" && r.expiresOn ? `expires ${clean(r.expiresOn, 10)}` : "" });
    }
  }
  for (const c of list(summary.tiles?.agents?.items)) {
    out.push({ source: "check-ins", type: "agent", id: clean(c.agent, 60), name: clean(c.agent, 60), status: clean(c.observed, 12), detail: `${safeField(c.host, 40, "[host withheld: possible patient detail]") || "host not reported"}${c.note ? ` · ${safeNote(c.note, 120)}` : ""}` });
  }
  for (const c of list(summary.tiles?.connections?.items)) {
    out.push({ source: "check-ins", type: "connection", id: clean(c.name, 60), name: clean(c.name, 60), status: clean(c.status, 12), detail: clean(c.via, 60) });
  }
  const rules = summary.tiles?.rules;
  if (rules && typeof rules === "object") {
    out.push({ source: "rules", type: "fingerprint", id: "rules", name: "Rules alignment", status: rules.ok ? "ok" : "drift", detail: `source version ${clean(rules.source_version ?? "unknown", 40)} · ${Number(rules.source_files ?? 0)} files` });
    for (const r of list(rules.items)) {
      out.push({ source: "rules", type: "fingerprint", id: clean(r.agent, 60), name: `${clean(r.agent, 60)} rules`, status: clean(r.state, 12), detail: `${Array.isArray(r.drift) ? r.drift.length : 0} differ · ${Array.isArray(r.missing) ? r.missing.length : 0} missing` });
    }
  }
  for (const e of list(summary.expiry?.items)) {
    out.push({ source: "expiry", type: "expiry", id: clean(e.id, 60), name: clean(e.name, 80), status: null, detail: `expires ${clean(e.expires_on, 10)} (${Number(e.days_left)} days)` });
  }
  const n = summary.needs_you;
  if (n && typeof n === "object") {
    const items = list(n.items);
    const bySev: Record<string, number> = {};
    for (const i of items) bySev[clean(i.sev, 8)] = (bySev[clean(i.sev, 8)] ?? 0) + 1;
    out.push({ source: "needs-you", type: "counts", id: "needs-you", name: "Needs you", status: null, detail: `${Number(n.total ?? items.length)} total · ${Object.entries(bySev).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}` });
    for (const i of items) out.push({ source: "needs-you", type: clean(i.kind, 20), id: clean(i.id, 60), name: clean(i.title, 100), status: clean(i.sev, 8), detail: clean(i.detail, 160) });
  }
  for (const c of list(summary.capabilities?.items)) {
    out.push({ source: "capabilities", type: "capability", id: clean(c.id, 40), name: clean(c.label, 80), status: c.available ? "available" : "unavailable", detail: c.route_to ? `route to ${clean(c.route_to, 60)}` : "no agent available now" });
  }
  return out;
}

/** Keyword match: every query word must appear (case-insensitive) in name, id, type or detail. Name/id hits rank first. */
export function askHub(summary: Record<string, any>, rawQuery: unknown, max = ASK_MAX) {
  const q = normaliseAskQuery(rawQuery);
  const words = q.split(/[^a-z0-9._-]+/).filter(Boolean).slice(0, 8);
  if (!words.length) return { query: q, count: 0, matches: [] as AskRecord[], error: "empty_query" };
  const scored: Array<{ r: AskRecord; s: number }> = [];
  for (const r of askRecords(summary)) {
    const head = `${r.name} ${r.id}`.toLowerCase();
    const all = `${head} ${r.type} ${r.source} ${r.status ?? ""} ${r.detail}`.toLowerCase();
    if (!words.every((w) => all.includes(w))) continue;
    scored.push({ r, s: words.filter((w) => head.includes(w)).length });
  }
  scored.sort((a, b) => b.s - a.s);
  const matches = scored.slice(0, Math.min(max, ASK_MAX)).map((x) => x.r);
  return { query: q, count: matches.length, truncated: scored.length > matches.length, matches };
}

export function askResponse(summary: Record<string, any>, rawQuery: unknown): Response {
  const out = askHub(summary, rawQuery);
  if ("error" in out && out.error) return jsonResponse({ ok: false, error: out.error }, 400, { "cache-control": "no-store" });
  return jsonResponse({ ok: true, as_of: summary.generated_at ?? null, ...out }, 200, { "cache-control": "no-store" });
}
