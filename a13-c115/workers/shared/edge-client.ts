import type { GuardEnv } from "./guard.ts";

export const ALLOWED_EDGE_HUB_GET_PATHS: ReadonlySet<string> = new Set([
  "/health",
  "/api/status",
  "/api/estop",
  "/api/monitor/deadman",
  "/api/webhooks/recent",
  "/api/watchers",
  "/api/inbox",
  "/api/webhooks/github-workflow-effects",
  "/api/ai-gateway",
]);

const DEFAULT_EDGE_HUB_TIMEOUT_MS = 8_000;
const MAX_EDGE_HUB_RESPONSE_BYTES = 1_048_576;
const S1A_PROXIMITY_CHARS = 240;

export type EdgeHubClientSuccess<T = Record<string, unknown>> = {
  ok: true;
  status: number;
  path: string;
  data: T;
};

export type EdgeHubClientFailure = {
  ok: false;
  status: 502 | 503;
  error: string;
  detail: string;
  path: string;
  upstreamStatus?: number;
};

export type EdgeHubClientResult<T = Record<string, unknown>> =
  | EdgeHubClientSuccess<T>
  | EdgeHubClientFailure;

const SECRET_KEY_RE =
  /(?:^|[_-])(?:token|secret|password|apikey|api[_-]key|authorization|cookie|jwt|private[_-]key|client[_-]secret|bearer)$/i;

const SECRET_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/pcp_[A-Za-z0-9_-]{10,}/g, "pcp_[REDACTED]"],
  [/sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}/g, "sk-[REDACTED]"],
  [/gh[pousr]_[A-Za-z0-9]{20,}/g, "gh_[REDACTED]"],
  [/github_pat_[A-Za-z0-9_]{20,}/g, "github_pat_[REDACTED]"],
  [/AIza[0-9A-Za-z_-]{30,}/g, "AIza[REDACTED]"],
  [/xox[baprs]-[A-Za-z0-9-]{10,}/g, "xox-[REDACTED]"],
  [/ops?_[A-Za-z0-9_-]{20,}/g, "op_[REDACTED]"],
  [/sb_secret_[A-Za-z0-9_-]{16,}/g, "sb_secret_[REDACTED]"],
  [/glpat-[A-Za-z0-9_-]{20,}/g, "glpat-[REDACTED]"],
  [/hf_[A-Za-z0-9]{20,}/g, "hf_[REDACTED]"],
  [/npm_[A-Za-z0-9]{20,}/g, "npm_[REDACTED]"],
  [/pypi-[A-Za-z0-9_-]{20,}/g, "pypi-[REDACTED]"],
  [/ntn_[A-Za-z0-9]{20,}/g, "ntn_[REDACTED]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "AKIA[REDACTED]"],
  [/eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+/g, "[JWT_REDACTED]"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[PRIVATE_KEY_REDACTED]"],
  [/(Bearer\s+)[A-Za-z0-9._-]{16,}/gi, "$1[REDACTED]"],
  [/([?&](?:api_?key|token|secret|password|key)=)[^&\s]+/gi, "$1[REDACTED]"],
];

const WA_HEALTH_URL_RE =
  /https?:\/\/(?:[a-z0-9-]+\.)*health\.wa\.gov\.au(?:\/[^\s"']*)?/gi;

const SINGLE_LEAF_PHI_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:UMRN|MRN|URN)\s*(?:no\.?|number|#)?\s*[:#-]?\s*[A-Z]?\d{5,10}\b/gi,
  /\bmedicare(?:\s*(?:no\.?|num|number|#|id|card))?\s*[:#-]?\s*[2-6]\d{3}[\s-]?\d{5}[\s-]?\d(?:[\s/-]?\d)?\b/gi,
  /\b(?:IHI\s*(?:no\.?|number|#)?\s*[:#-]?\s*)?800360(?:[\s-]?\d{4}){2}[\s-]?\d{2}\b/gi,
  /\bNDIS\s*(?:participant\s*)?(?:no\.?|number|id|#)?\s*[:#-]?\s*\d{9}\b/gi,
  /\bDVA\s*(?:(?:file|card|no\.?|number|id|#)\s*){0,2}[:#-]?\s*[A-Z]{1,2}\d{5,8}[A-Z]?\b/gi,
  /\bMHA\s*(?:(?:id|no\.?|number|order|ref)\s*){1,2}[:#-]?\s*[A-Z0-9-]{4,14}\b/gi,
];

const WEBPAS_UMRN_RE = /\b[A-Z]\d{7}\b/gi;
const ANY_UMRN_RE =
  /(?:\b(?:UMRN|MRN|URN)\s*(?:no\.?|number|#)?\s*[:#-]?\s*[A-Z]?\d{5,10}\b|\b[A-Z]\d{7}\b)/gi;
const PATIENT_NAME_RE =
  /(?:\b(?:[Pp]atient|PATIENT|[Pp]t|PT|[Nn]ame|NAME|[Cc]lient|CLIENT|[Ss]urname|SURNAME|[Gg]iven\s+[Nn]ame|[Rr][Ee])\s*[:#-]\s*[A-Z][a-z'’-]{1,24}(?:\s+[A-Z][a-z'’-]{1,24}){1,2}\b|\b[A-Z]{2,20},\s*[A-Z][a-z'’-]{1,20}\b)/g;
const DOB_RE =
  /\b(?:DOB|D\.O\.B\.?|date\s+of\s+birth)\s*[:#-]?\s*(?:\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|\d{4}-\d{2}-\d{2})\b/gi;
const CLINICAL_DETAIL_RE =
  /\b(?:diagnos(?:is|ed)|schizophrenia|bipolar|psychosis|suicid(?:al|e)|involuntary|inpatient|admitted|discharged|prescribed|clozapine|lithium|olanzapine|risperidone|depot|MSE|mental\s+state\s+exam|risk\s+assessment|triage\s+note|discharge\s+summary|referral\s+letter)\b/gi;

export function scrubSecretsText(input: string): string {
  let out = input || "";
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

function hasProximityMatch(
  text: string,
  reA: RegExp,
  reB: RegExp,
  maxDistance = S1A_PROXIMITY_CHARS,
): boolean {
  const spansA: Array<[number, number]> = [];
  const spansB: Array<[number, number]> = [];
  const ga = new RegExp(reA.source, reA.flags.includes("g") ? reA.flags : `${reA.flags}g`);
  const gb = new RegExp(reB.source, reB.flags.includes("g") ? reB.flags : `${reB.flags}g`);
  for (const m of text.matchAll(ga)) {
    if (m.index !== undefined) spansA.push([m.index, m.index + m[0].length]);
  }
  if (spansA.length === 0) return false;
  for (const m of text.matchAll(gb)) {
    if (m.index !== undefined) spansB.push([m.index, m.index + m[0].length]);
  }
  if (spansB.length === 0) return false;
  for (const [aStart, aEnd] of spansA) {
    for (const [bStart, bEnd] of spansB) {
      const dist = aEnd <= bStart ? bStart - aEnd : bEnd <= aStart ? aStart - bEnd : 0;
      if (dist <= maxDistance) return true;
    }
  }
  return false;
}

function textHasPhi(text: string): boolean {
  if (!text) return false;
  const variants = text.includes("_") ? [text, text.replace(/_+/g, " ")] : [text];
  for (const candidate of variants) {
    for (const re of SINGLE_LEAF_PHI_PATTERNS) {
      const fresh = new RegExp(re.source, re.flags.replace("g", ""));
      if (fresh.test(candidate)) return true;
    }
    if (
      hasProximityMatch(candidate, ANY_UMRN_RE, PATIENT_NAME_RE) ||
      hasProximityMatch(candidate, WEBPAS_UMRN_RE, PATIENT_NAME_RE) ||
      hasProximityMatch(candidate, PATIENT_NAME_RE, DOB_RE) ||
      hasProximityMatch(candidate, PATIENT_NAME_RE, CLINICAL_DETAIL_RE)
    ) {
      return true;
    }
  }
  return false;
}

function scrubStringValue(input: string): string {
  let out = scrubSecretsText(input);
  out = out.replace(WA_HEALTH_URL_RE, "[WA_HEALTH_HOST_REDACTED]");
  for (const re of SINGLE_LEAF_PHI_PATTERNS) {
    out = out.replace(re, "[PHI_REDACTED]");
  }
  if (textHasPhi(out)) {
    return "[PHI_REDACTED]";
  }
  return out;
}

function scrubNode(node: unknown, depth = 0, keyLabel?: string): unknown {
  if (node === null || node === undefined) {
    return node;
  }
  if (depth > 20) {
    return "[REDACTED_DEPTH]";
  }
  if (typeof node === "string") {
    if (keyLabel && SECRET_KEY_RE.test(keyLabel.trim())) {
      return "[REDACTED]";
    }
    return scrubStringValue(node);
  }
  if (typeof node === "number" || typeof node === "boolean") {
    return node;
  }
  if (Array.isArray(node)) {
    return node.map((item) => scrubNode(item, depth + 1, keyLabel));
  }
  if (typeof node === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (SECRET_KEY_RE.test(k.trim()) && typeof v === "string" && v.length > 0) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = scrubNode(v, depth + 1, k);
      }
    }
    return out;
  }
  return String(node);
}

function containsSplitOrCooccurringPhi(value: unknown): boolean {
  const leaves: string[] = [];
  const siblingGroups: string[][] = [];
  const visited = new Set<unknown>();
  let depthExceeded = false;

  const project = (val: string, keyLabel?: string): string => {
    if (keyLabel) {
      const normKey = keyLabel.replace(/_+/g, " ").trim();
      if (normKey) return `${normKey}: ${val}`;
    }
    return val;
  };

  const walk = (node: unknown, depth: number, keyLabel?: string) => {
    if (node === null || node === undefined) return;
    if (depth > 20) {
      if (node !== "[REDACTED_DEPTH]") depthExceeded = true;
      return;
    }
    if (typeof node === "string") {
      if (node.length > 0) leaves.push(project(node, keyLabel));
      return;
    }
    if (typeof node !== "object" || visited.has(node)) return;
    visited.add(node);

    if (Array.isArray(node)) {
      const sibs: string[] = [];
      for (const item of node) {
        if (typeof item === "string" && item.length > 0) {
          const p = project(item, keyLabel);
          sibs.push(p);
          leaves.push(p);
        } else {
          walk(item, depth + 1, Array.isArray(item) ? keyLabel : undefined);
        }
      }
      if (sibs.length > 1) siblingGroups.push(sibs);
      return;
    }

    const sibs: string[] = [];
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (typeof v === "string" && v.length > 0) {
        const p = project(v, k);
        sibs.push(p);
        leaves.push(p);
      } else {
        walk(v, depth + 1, Array.isArray(v) ? k : undefined);
      }
    }
    if (sibs.length > 1) siblingGroups.push(sibs);
  };

  walk(value, 0);

  if (depthExceeded) return true;

  for (const leaf of leaves) {
    if (textHasPhi(leaf)) return true;
  }
  for (const group of siblingGroups) {
    if (textHasPhi(group.join(" | "))) return true;
  }
  if (leaves.length > 1 && textHasPhi(leaves.join(" | "))) {
    return true;
  }
  return false;
}

export function sanitizeEdgeHubResponse<T = Record<string, unknown>>(
  payload: unknown,
): { ok: true; data: T } | { ok: false; error: string; detail: string } {
  const scrubbed = scrubNode(payload);
  if (containsSplitOrCooccurringPhi(scrubbed)) {
    return {
      ok: false,
      error: "phi_redaction_blocked",
      detail: "Upstream Edge Hub payload failed non-PHI safety check",
    };
  }
  return { ok: true, data: scrubbed as T };
}

function validateEdgeHubBaseUrl(rawUrl: string | undefined): URL | null {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".ts.net") ||
    host === "health.wa.gov.au" ||
    host.endsWith(".health.wa.gov.au") ||
    /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host) ||
    host.includes(":")
  ) {
    return null;
  }
  return parsed;
}

/**
 * Performs a strict read-only HTTP GET against an allowlisted Edge Hub route.
 * Authenticates via Service Binding `env.EDGE_HUB` and/or Worker secret bindings
 * (`EDGE_HUB_CF_CLIENT_ID`, `EDGE_HUB_CF_CLIENT_SECRET`, optional `EDGE_HUB_TOKEN`),
 * scrubs secrets/PHI from responses, and fails closed with structured 502/503 errors.
 */
export async function fetchEdgeHubGet<T = Record<string, unknown>>(
  env: GuardEnv,
  path: string,
  query?: Record<string, string | number | undefined>,
  options?: { timeoutMs?: number; method?: string },
): Promise<EdgeHubClientResult<T>> {
  if (options?.method && options.method.trim().toUpperCase() !== "GET") {
    return {
      ok: false,
      status: 502,
      error: "edge_hub_readonly_get_only",
      detail: "Only HTTP GET is permitted in read-only A13 workers",
      path,
    };
  }

  if (!ALLOWED_EDGE_HUB_GET_PATHS.has(path)) {
    return {
      ok: false,
      status: 502,
      error: "edge_hub_route_not_allowlisted",
      detail: `Route '${path}' is not in the read-only Edge Hub allowlist`,
      path,
    };
  }

  const baseUrl = validateEdgeHubBaseUrl(env.EDGE_HUB_URL);
  if (!baseUrl) {
    return {
      ok: false,
      status: 503,
      error: "edge_hub_url_invalid",
      detail: "EDGE_HUB_URL must be a valid public https URL",
      path,
    };
  }

  const cfClientId = (env.EDGE_HUB_CF_CLIENT_ID ?? "").trim();
  const cfClientSecret = (env.EDGE_HUB_CF_CLIENT_SECRET ?? "").trim();
  const bearerToken = (env.EDGE_HUB_TOKEN ?? "").trim();

  if ((cfClientId && !cfClientSecret) || (!cfClientId && cfClientSecret)) {
    return {
      ok: false,
      status: 503,
      error: "edge_hub_auth_incomplete",
      detail: "Both EDGE_HUB_CF_CLIENT_ID and EDGE_HUB_CF_CLIENT_SECRET must be set together",
      path,
    };
  }

  const hasCfAccessPair = Boolean(cfClientId && cfClientSecret);
  if (!env.EDGE_HUB && !hasCfAccessPair && !bearerToken) {
    return {
      ok: false,
      status: 503,
      error: "edge_hub_auth_not_configured",
      detail:
        "Configure EDGE_HUB service binding or EDGE_HUB_CF_CLIENT_ID/EDGE_HUB_CF_CLIENT_SECRET",
      path,
    };
  }

  const targetUrl = new URL(path, baseUrl);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && String(v).trim() !== "") {
        targetUrl.searchParams.set(k, String(v));
      }
    }
  }

  const headers: Record<string, string> = {
    accept: "application/json",
  };
  if (hasCfAccessPair) {
    headers["CF-Access-Client-Id"] = cfClientId;
    headers["CF-Access-Client-Secret"] = cfClientSecret;
  }
  if (bearerToken) {
    headers["Authorization"] = `Bearer ${bearerToken}`;
  }

  const timeoutMs = options?.timeoutMs ?? DEFAULT_EDGE_HUB_TIMEOUT_MS;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("Edge Hub timeout"));
    }, timeoutMs);
  });
  let resp: Response;
  let parsed: unknown;
  try {
    const reqInit: RequestInit = {
      method: "GET",
      headers,
      redirect: "manual",
      signal: controller.signal,
    };
    resp = await Promise.race([deadline, env.EDGE_HUB
      ? env.EDGE_HUB.fetch(new Request(targetUrl.toString(), reqInit))
      : fetch(targetUrl.toString(), reqInit)]);

    if (resp.status >= 300 && resp.status < 400) {
      void resp.body?.cancel().catch(() => {});
      return {
        ok: false,
        status: 502,
        error: "edge_hub_redirect_blocked",
        detail: `Unexpected redirect (${resp.status}) from Edge Hub`,
        path,
        upstreamStatus: resp.status,
      };
    }

    if (!resp.ok) {
      void resp.body?.cancel().catch(() => {});
      const mappedStatus: 502 | 503 = resp.status === 503 || resp.status === 504 ? 503 : 502;
      const errorCode =
        resp.status === 401 || resp.status === 403
          ? "edge_hub_auth_rejected"
          : "edge_hub_upstream_error";
      return {
        ok: false,
        status: mappedStatus,
        error: errorCode,
        detail: `Edge Hub returned HTTP ${resp.status}`,
        path,
        upstreamStatus: resp.status,
      };
    }

    try {
      const contentLengthHeader = resp.headers.get("content-length");
      const contentLength = contentLengthHeader !== null ? Number(contentLengthHeader) : NaN;
      if (Number.isFinite(contentLength) && contentLength > MAX_EDGE_HUB_RESPONSE_BYTES) {
        void resp.body?.cancel().catch(() => {});
        return {
          ok: false,
          status: 502,
          error: "edge_hub_response_too_large",
          detail: "Edge Hub response exceeded size limit",
          path,
          upstreamStatus: resp.status,
        };
      }
      if (!resp.body) {
        return {
          ok: false,
          status: 502,
          error: "edge_hub_invalid_json",
          detail: "Edge Hub returned empty response",
          path,
          upstreamStatus: resp.status,
        };
      }
      const reader = resp.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await Promise.race([deadline, reader.read()]);
          if (done) break;
          if (value) {
            total += value.byteLength;
            if (total > MAX_EDGE_HUB_RESPONSE_BYTES) {
              await reader.cancel().catch(() => {});
              return {
                ok: false,
                status: 502,
                error: "edge_hub_response_too_large",
                detail: "Edge Hub response exceeded size limit",
                path,
                upstreamStatus: resp.status,
              };
            }
            chunks.push(value);
          }
        }
      } catch (err) {
        if (controller.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
          void reader.cancel().catch(() => {});
        }
        throw err;
      } finally {
        reader.releaseLock();
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(merged));
    } catch (error) {
      if (controller.signal.aborted) throw error;
      return {
        ok: false, status: 502, error: "edge_hub_invalid_json",
        detail: "Edge Hub returned non-JSON response", path, upstreamStatus: resp.status,
      };
    }
  } catch {
    const timedOut = controller.signal.aborted;
    return {
      ok: false, status: 503,
      error: timedOut ? "edge_hub_timeout" : "edge_hub_unreachable",
      detail: timedOut ? "Edge Hub request timed out" : "Edge Hub fetch failed",
      path,
    };
  } finally {
    clearTimeout(timer!);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      status: 502,
      error: "edge_hub_invalid_json",
      detail: "Edge Hub returned non-object JSON payload",
      path,
      upstreamStatus: resp.status,
    };
  }

  const sanitized = sanitizeEdgeHubResponse<T>(parsed);
  if (!sanitized.ok) {
    return {
      ok: false,
      status: 502,
      error: sanitized.error,
      detail: sanitized.detail,
      path,
      upstreamStatus: resp.status,
    };
  }

  return {
    ok: true,
    status: resp.status,
    path,
    data: sanitized.data,
  };
}

export function mcpToolSuccess(payload: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload),
      },
    ],
  };
}

export function mcpToolError(failure: EdgeHubClientFailure) {
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({
          ok: false,
          status: failure.status,
          error: failure.error,
          detail: failure.detail,
          path: failure.path,
          ...(failure.upstreamStatus !== undefined
            ? { upstreamStatus: failure.upstreamStatus }
            : {}),
        }),
      },
    ],
  };
}
