/**
 * Functional synthetic probes. HTTP 200 /health is not enough: each check does a real read
 * and fails closed on library_off, searched:false, HTML login pages, or a slow Paperclip list.
 * Notes stay content-free: never query text, titles, or result snippets.
 */
import { resolveSecret } from "./security";
import type { Env, ProbeResult } from "./types";

export const PAPERCLIP_READ_TIMEOUT_MS = 3000;
export const RAG_SEARCH_TIMEOUT_MS = 8000;
const PUBLIC_RAG_QUERY = "public clinical guidelines";
const PRIVATE_RAG_QUERY = "clinical guidelines";
const JSON_MAX_BYTES = 512 * 1024;

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);

function result(target: string, url: string, ok: boolean, started: number, error: string | null, code = ok ? 200 : 0): ProbeResult {
  return { target, url, ok, status: ok ? "up" : "down", code, latencyMs: Date.now() - started, error };
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out")), timeoutMs);
    work.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

async function readCapped(resp: Response, max: number): Promise<string | null> {
  const declared = resp.headers.get("content-length")?.trim();
  if (declared && /^\d+$/.test(declared) && Number(declared) > max) {
    await resp.body?.cancel?.().catch(() => {});
    return null;
  }
  if (!resp.body) {
    const text = await resp.text();
    return new TextEncoder().encode(text).byteLength > max ? null : text;
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let off = 0;
  for (const chunk of chunks) {
    all.set(chunk, off);
    off += chunk.byteLength;
  }
  return new TextDecoder().decode(all);
}

function ragFailedClosed(body: unknown): string | null {
  if (!isObj(body)) return null;
  const status = typeof body.status === "string" ? body.status : "";
  if (status === "library_off" || body.ok === false || body.searched === false) {
    return `Library search not usable (status=${status || "missing"} searched=${String(body.searched ?? "missing")})`;
  }
  return null;
}

export async function paperclipReadConfigured(env: Env): Promise<boolean> {
  return (await paperclipAuth(env)) !== null && Boolean((env.PAPERCLIP_PUBLIC_URL || "").trim());
}

async function paperclipAuth(env: Env): Promise<{ apiKey: string; companyId: string } | null> {
  const companyId = (env.PAPERCLIP_COMPANY_ID || "").trim();
  const dedicated = (env.PAPERCLIP_ALERTS_API_KEY || "").trim();
  const healthOnly = (env.ALERTS_TO_PAPERCLIP || "").trim().toLowerCase() === "health-only";
  let apiKey = "";
  if (healthOnly) {
    const shared = await resolveSecret(env.PAPERCLIP_API_KEY, env.SS_PAPERCLIP_API_KEY);
    apiKey = dedicated && dedicated !== shared ? dedicated : "";
  } else {
    apiKey = dedicated || (await resolveSecret(env.PAPERCLIP_API_KEY, env.SS_PAPERCLIP_API_KEY));
  }
  if (!apiKey || !companyId) return null;
  return { apiKey, companyId };
}

/** Authenticated Paperclip agents list. Must answer under ~3s; /api/health alone is not enough. */
export async function probePaperclipRead(env: Env): Promise<ProbeResult> {
  const started = Date.now();
  const base = (env.PAPERCLIP_PUBLIC_URL || "").replace(/\/+$/, "");
  const url = `${base}/api/companies/{id}/agents`;
  const auth = await paperclipAuth(env);
  if (!base || !auth) return result("paperclip-hub-read", url, false, started, "Paperclip read credentials missing");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PAPERCLIP_READ_TIMEOUT_MS);
  try {
    const targetUrl = `${base}/api/companies/${encodeURIComponent(auth.companyId)}/agents`;
    const init: RequestInit = {
      method: "GET",
      redirect: "manual",
      signal: controller.signal,
      headers: {
        authorization: `Bearer ${auth.apiKey}`,
        accept: "application/json",
        "cache-control": "no-cache, no-store",
        "user-agent": "josh-edge-hub-monitor/1.0",
      },
    };
    const resp = env.PAPERCLIP_SERVICE ? await env.PAPERCLIP_SERVICE.fetch(targetUrl, init) : await fetch(targetUrl, init);
    if (resp.status !== 200) {
      await resp.body?.cancel?.().catch(() => {});
      return result("paperclip-hub-read", url, false, started, `Paperclip read HTTP ${resp.status}`, resp.status);
    }
    const text = await readCapped(resp, JSON_MAX_BYTES);
    if (text === null) return result("paperclip-hub-read", url, false, started, "Paperclip read response too large", 200);
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      return result("paperclip-hub-read", url, false, started, "Paperclip read is not JSON", 200);
    }
    const list = Array.isArray(data) ? data : isObj(data) && Array.isArray(data.agents) ? data.agents : null;
    if (!list) return result("paperclip-hub-read", url, false, started, "Paperclip read did not return an agents list", 200);
    if (Date.now() - started > PAPERCLIP_READ_TIMEOUT_MS) {
      return result("paperclip-hub-read", url, false, started, `Paperclip read slower than ${PAPERCLIP_READ_TIMEOUT_MS}ms`, 200);
    }
    return result("paperclip-hub-read", url, true, started, null, 200);
  } catch (err) {
    const aborted = controller.signal.aborted || (err instanceof Error && (err.name === "AbortError" || /timed out/i.test(err.message)));
    return result("paperclip-hub-read", url, false, started, aborted ? `Paperclip read timed out after ${PAPERCLIP_READ_TIMEOUT_MS}ms` : "Paperclip read failed");
  } finally {
    clearTimeout(timer);
  }
}

/** Public RAG binding search. A successful call counts as searched:true; library_off / searched:false fail. */
export async function probePublicRagSearch(env: Env): Promise<ProbeResult> {
  const started = Date.now();
  const url = "binding:PUBLIC_RAG_SEARCH";
  if (!env.PUBLIC_RAG_SEARCH || typeof env.PUBLIC_RAG_SEARCH.search !== "function") {
    return result("clinical-rag-public-search", url, false, started, "Public RAG binding missing");
  }
  try {
    const body = await withTimeout(
      env.PUBLIC_RAG_SEARCH.search({
        query: PUBLIC_RAG_QUERY,
        ai_search_options: { retrieval: { max_num_results: 1, return_on_failure: false }, cache: { enabled: false } },
      }),
      RAG_SEARCH_TIMEOUT_MS,
    );
    const closed = ragFailedClosed(body);
    if (closed) return result("clinical-rag-public-search", url, false, started, closed, 200);
    return result("clinical-rag-public-search", url, true, started, null, 200);
  } catch (err) {
    const timedOut = err instanceof Error && /timed out/i.test(err.message);
    return result("clinical-rag-public-search", url, false, started, timedOut ? `Public RAG search timed out after ${RAG_SEARCH_TIMEOUT_MS}ms` : "Public RAG search failed");
  }
}

/** Private library search through the gateway HubReads binding. state must be ok (searched). */
export async function probePrivateLibrarySearch(env: Env): Promise<ProbeResult> {
  const started = Date.now();
  const url = "binding:GATEWAY_READS.searchLibrary";
  if (!env.GATEWAY_READS || typeof env.GATEWAY_READS.searchLibrary !== "function") {
    return result("clinical-rag-private-search", url, false, started, "Private library gateway binding missing");
  }
  try {
    const body = await withTimeout(env.GATEWAY_READS.searchLibrary({ query: PRIVATE_RAG_QUERY }), RAG_SEARCH_TIMEOUT_MS);
    const closed = ragFailedClosed(body);
    if (closed) return result("clinical-rag-private-search", url, false, started, closed, 200);
    if (!isObj(body) || body.state !== "ok" || !Array.isArray(body.items)) {
      return result("clinical-rag-private-search", url, false, started, "Private library search was not searched", 200);
    }
    return result("clinical-rag-private-search", url, true, started, null, 200);
  } catch (err) {
    const timedOut = err instanceof Error && /timed out/i.test(err.message);
    return result("clinical-rag-private-search", url, false, started, timedOut ? `Private library search timed out after ${RAG_SEARCH_TIMEOUT_MS}ms` : "Private library search failed");
  }
}

export async function runFunctionalProbes(env: Env): Promise<ProbeResult[]> {
  const jobs: Array<Promise<ProbeResult>> = [];
  // Only probe a capability that is actually configured, so a missing test fixture cannot look like an outage.
  if (await paperclipReadConfigured(env)) jobs.push(probePaperclipRead(env));
  if (env.PUBLIC_RAG_SEARCH) jobs.push(probePublicRagSearch(env));
  if (env.GATEWAY_READS) jobs.push(probePrivateLibrarySearch(env));
  return Promise.all(jobs);
}
