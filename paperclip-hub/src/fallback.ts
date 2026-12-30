const encoder = new TextEncoder();

const MAX_TITLE_LEN = 200;
const MAX_BODY_LEN = 500;

export type QueuePriority = "critical" | "high" | "normal" | "low";

export interface FallbackQueuePayload {
  source: "paperclip-fallback";
  target: "paperclip";
  title: string;
  body: string;
  priority: QueuePriority;
}

export interface FallbackBindings {
  EDGE_HUB?: Fetcher;
  EDGE_HUB_TOKEN?: string;
}

const SCRUB_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  // Authorization headers and bearer/basic credentials.
  [/(\bBearer\s+)[^\s"',;)\]]+/gi, "$1[REDACTED]"],
  [/(\bBasic\s+)[A-Za-z0-9+/=]{6,}/gi, "$1[REDACTED]"],
  [
    /((?:CF[-_]Access[-_]Client[-_]Secret|CF[-_]Access[-_]Client[-_]Id|cf-aig-authorization|authorization|x-api-key|api[-_]?key|access[-_]?token|client[-_]?secret)\s*[:=]\s*["']?)[^\s"',;]+/gi,
    "$1[REDACTED]",
  ],
  // URL query parameter tokens.
  [/([?&](?:api_?key|token|secret|password|passwd|auth|sig|signature|key)=)[^&\s"'#]+/gi, "$1[REDACTED]"],
  // Well-known API / bot / session token prefixes.
  [/\b\d{8,12}:[A-Za-z0-9_-]{30,}\b/g, "[REDACTED]"],
  [/\bpcp_[A-Za-z0-9_-]{8,}/g, "pcp_[REDACTED]"],
  [/\bsk-(?:proj-|live-|test-|ant-[a-z0-9-]+)?[A-Za-z0-9_-]{12,}/gi, "sk-[REDACTED]"],
  [/\b(pk|rk|sk)_(?:live_|test_)?[A-Za-z0-9_-]{8,}/gi, "$1_[REDACTED]"],
  [/\bgh[pousr]_[A-Za-z0-9_]{12,}/g, "gh_[REDACTED]"],
  [/\bgithub_pat_[A-Za-z0-9_]{16,}/g, "github_pat_[REDACTED]"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/gi, "xox-[REDACTED]"],
  [/\bAIza[0-9A-Za-z_-]{20,}/g, "AIza[REDACTED]"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, "[REDACTED]"],
  // Medical record identifier adjacent patterns (UMRN / MRN / URN / NHI / Medicare).
  [
    /\b((?:UMRN|MRN|URN|NHI|Medicare(?:\s*(?:no\.?|number|#))?)\s*(?:is\s+)?[:=#-]?\s*)(?:\d[\d -]{3,14}\d|[A-Za-z]\d[\dA-Za-z-]{3,14})/gi,
    "$1[REDACTED]",
  ],
  [
    /(?<![A-Za-z0-9])(?:\d[\d -]{3,14}\d|[A-Za-z]\d[\dA-Za-z-]{3,14})(\s*(?:\(|\[)?\s*(?:UMRN|MRN)\b)/gi,
    "[REDACTED]$1",
  ],
];

const LONG_OPAQUE_TOKEN_RE = /(?<![A-Za-z0-9+/=_-])[A-Za-z0-9+/=_-]{32,}(?![A-Za-z0-9+/=_-])/g;
const HEX_TOKEN_RE = /^[0-9a-f]{32,}$/i;

function scrubLongOpaqueTokens(input: string): string {
  return input.replace(LONG_OPAQUE_TOKEN_RE, (token) => {
    if (HEX_TOKEN_RE.test(token)) {
      return "[REDACTED]";
    }
    const hasLower = /[a-z]/.test(token);
    const hasUpper = /[A-Z]/.test(token);
    const hasDigit = /\d/.test(token);
    const hasBase64Punct = /[+/=]/.test(token);
    const hasHyphen = token.includes("-");
    const hasUnderscore = token.includes("_");
    const classCount = Number(hasLower) + Number(hasUpper) + Number(hasDigit) + Number(hasBase64Punct);
    // Avoid redacting plain lowercase kebab-case slugs while scrubbing base64, hex, mixed-case, and opaque tokens.
    if (hasBase64Punct || classCount >= 2 || hasUnderscore || !hasHyphen) {
      return "[REDACTED]";
    }
    return token;
  });
}

export function scrubFallbackText(input: string): string {
  let out = input || "";
  for (const [pattern, replacement] of SCRUB_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return scrubLongOpaqueTokens(out).trim();
}

function normalizeQueuePriority(rawPriority: unknown): QueuePriority {
  const value = typeof rawPriority === "string" ? rawPriority.trim().toLowerCase() : "";
  if (value === "critical" || value === "urgent") return "critical";
  if (value === "high") return "high";
  if (value === "low") return "low";
  return "normal";
}

function pickNonEmptyString(obj: unknown, keys: readonly string[]): string {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return "";
  }
  const record = obj as Record<string, unknown>;
  for (const name of keys) {
    const val = record[name];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return "";
}

function looksLikeJsonDocument(value: string): boolean {
  const trimmed = value.trim();
  if (!((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]")))) {
    return false;
  }
  try {
    const parsed = JSON.parse(trimmed);
    return parsed !== null && typeof parsed === "object";
  } catch {
    return false;
  }
}

export function buildFallbackQueuePayload(
  pathname: string,
  rawBodyText: string | null | undefined,
): FallbackQueuePayload {
  const raw = rawBodyText ?? "";
  const byteLength = encoder.encode(raw).byteLength;
  const trimmedRaw = raw.trim();
  let parsed: unknown = null;
  if (trimmedRaw) {
    try {
      parsed = JSON.parse(trimmedRaw);
    } catch {
      parsed = null;
    }
  }

  const safePath = scrubFallbackText(pathname).slice(0, 160) || "/";
  const extractedTitle = scrubFallbackText(pickNonEmptyString(parsed, ["title", "subject", "name"]));
  const rawDescription = pickNonEmptyString(parsed, ["description", "body", "comment", "message", "prompt"]);
  const scrubbedDescription =
    rawDescription && !looksLikeJsonDocument(rawDescription) ? scrubFallbackText(rawDescription) : "";

  const title = (extractedTitle || `Paperclip queued POST ${safePath}`).slice(0, MAX_TITLE_LEN);
  const fallbackMeta = `Original path: ${safePath} (payload: ${byteLength} bytes)`;
  const body = (scrubbedDescription || fallbackMeta).slice(0, MAX_BODY_LEN);
  const prioritySource =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>).priority
      : undefined;
  const priority = normalizeQueuePriority(prioritySource);

  return {
    source: "paperclip-fallback",
    target: "paperclip",
    title,
    body,
    priority,
  };
}

interface EnqueueResponseBody {
  id?: string | null;
  item?: {
    id?: string | null;
  } | null;
}

export async function tryQueuePaperclipFallback(
  bindings: FallbackBindings | undefined,
  pathname: string,
  rawBodyText: string | null | undefined,
): Promise<Response | null> {
  const edgeHubToken = typeof bindings?.EDGE_HUB_TOKEN === "string" ? bindings.EDGE_HUB_TOKEN.trim() : "";
  if (!bindings?.EDGE_HUB || !edgeHubToken) {
    return null;
  }
  const payload = buildFallbackQueuePayload(pathname, rawBodyText);
  try {
    const resp = await bindings.EDGE_HUB.fetch("https://josh-edge-hub/api/inbox/enqueue", {
      method: "POST",
      headers: {
        authorization: `Bearer ${edgeHubToken}`,
        "content-type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(payload),
    });
    if (!resp.ok) {
      await resp.body?.cancel?.().catch(() => {});
      return null;
    }
    const data = (await resp.json().catch(() => null)) as EnqueueResponseBody | null;
    return new Response(
      JSON.stringify({
        ok: true,
        queued: true,
        pcAsleep: true,
        inboxId: data?.item?.id ?? data?.id ?? null,
        message: "PC asleep; task queued in josh-edge-hub for automatic delivery",
      }),
      {
        status: 202,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        },
      },
    );
  } catch {
    return null;
  }
}
