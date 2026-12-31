import { timingSafeEqualText } from "./compare.ts";
import { tryQueuePaperclipFallback, type FallbackBindings } from "./fallback.ts";

export const UPSTREAM_ORIGIN = "https://paperclip.joshsimpson.me";
export const RETRY_DELAY_MS = 250;
export const NON_SSE_TIMEOUT_MS = 20000;
// Paperclip can save an issue write before it answers. Give it longer, and never queue or repeat it.
export const ISSUE_WRITE_TIMEOUT_MS = 45000;
export const MAX_FALLBACK_BODY_BYTES = 64 * 1024;
export const HEALTH_CACHE_TTL_MS = 5000;
export const MAX_HEALTH_CACHE_BYTES = 16 * 1024;

const OFFLINE_STATUS_CODES = new Set([502, 503, 522, 524, 530]);
const ISSUE_CREATE_PATH_RE = /^\/api\/companies\/[^/]+\/issues\/?$/;

const ISSUE_COMMENT_PATH_RE = /^\/api\/issues\/[^/]+\/comments\/?$/i;
const ISSUE_PATH_RE = /^\/api\/issues\/[^/]+\/?$/i;

// Only these paths reach Paperclip through this address.
const ALLOWED_PATH_PREFIXES = ["/api/", "/mcp/", "/.well-known/", "/oauth/"];
const ALLOWED_EXACT_PATHS = new Set(["/api", "/mcp", "/oauth"]);
// Pages a browser opens belong to Paperclip's own address.
const UI_REDIRECT_PATH_RE = /^\/(?:JOSA(?:\/|$)|apps(?:\/|$)|auth(?:\/|$))/;
const OAUTH_BROWSER_CALLBACK_PATH_RE = /^\/api\/tools\/oauth\/callback\/?$/;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

function isAllowedPaperclipPath(pathname: string): boolean {
  return ALLOWED_EXACT_PATHS.has(pathname) || ALLOWED_PATH_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

function buildUiRedirectUrl(pathname: string, search = "", hash = ""): string | null {
  if (!pathname.startsWith("/") || pathname.startsWith("//") || pathname.includes("\\")) {
    return null;
  }
  const target = new URL(UPSTREAM_ORIGIN);
  target.pathname = pathname;
  target.search = search;
  target.hash = hash;
  return target.origin === UPSTREAM_ORIGIN ? target.toString() : null;
}

function rewriteUpstreamUiRedirectLocation(location: string | null, incomingOrigin: string): string | null {
  const trimmed = location?.trim() ?? "";
  if (!trimmed || trimmed.startsWith("//") || trimmed.includes("\\")) {
    return null;
  }
  let parsed: URL;
  try {
    const relative = trimmed.startsWith("/");
    parsed = relative ? new URL(trimmed, UPSTREAM_ORIGIN) : new URL(trimmed);
    if (parsed.origin !== (relative ? UPSTREAM_ORIGIN : incomingOrigin)) {
      return null;
    }
  } catch {
    return null;
  }
  if (isAllowedPaperclipPath(parsed.pathname)) {
    return null;
  }
  return buildUiRedirectUrl(parsed.pathname, parsed.search, parsed.hash);
}

const STRIPPED_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "forwarded",
  "true-client-ip",
  "x-real-ip",
  "x-edge-simulate-sleep",
  "x-paperclip-allow-queue",
]);

const textDecoder = new TextDecoder();

export interface ProxyBindings extends FallbackBindings {
  PAPERCLIP_API_KEY?: string;
  CF_ACCESS_CLIENT_ID?: string;
  CF_ACCESS_CLIENT_SECRET?: string;
  PAPERCLIP_SIMULATE_SLEEP?: string;
}

export interface ProxyOptions {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}

interface CachedHealthEntry {
  body: Uint8Array<ArrayBuffer>;
  statusText: string;
  headers: Array<[string, string]>;
  expiresAtMs: number;
}

let cachedHealth: CachedHealthEntry | null = null;

export function resetHealthCache(): void {
  cachedHealth = null;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatDurationMs(ms: number): string {
  const clamped = Number.isFinite(ms) && ms > 0 ? ms : 0;
  return Number.isInteger(clamped) ? String(clamped) : clamped.toFixed(1);
}

function appendServerTiming(headers: Headers, proxyMs: number, upstreamMs?: number): void {
  const metrics = [`proxy;dur=${formatDurationMs(proxyMs)}`];
  if (upstreamMs !== undefined) {
    metrics.push(`upstream;dur=${formatDurationMs(upstreamMs)}`);
  }
  const value = metrics.join(", ");
  const existing = headers.get("server-timing");
  headers.set("server-timing", existing && existing.trim() ? `${existing.trim()}, ${value}` : value);
}

function jsonResponse(
  body: string | null,
  status: number,
  proxyMs: number,
  upstreamMs?: number,
): Response {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  appendServerTiming(headers, proxyMs, upstreamMs);
  return new Response(body, { status, headers });
}

function withTimingHeaders(
  response: Response,
  requestStartMs: number,
  nowPerf: () => number,
  upstreamMs?: number,
  cacheStatus?: "HIT" | "MISS",
): Response {
  const headers = new Headers(response.headers);
  if (cacheStatus) {
    headers.set("x-proxy-cache", cacheStatus);
  }
  const totalMs = Math.max(0, nowPerf() - requestStartMs);
  const proxyMs = upstreamMs === undefined ? totalMs : Math.max(0, totalMs - upstreamMs);
  appendServerTiming(headers, proxyMs, upstreamMs);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function isAuthorizedPaperclipRequest(request: Request, bindings: ProxyBindings): Promise<boolean> {
  const expected = typeof bindings?.PAPERCLIP_API_KEY === "string" ? bindings.PAPERCLIP_API_KEY.trim() : "";
  if (!expected) {
    return false;
  }
  const authorization = request.headers.get("authorization") || "";
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  if (!match) {
    return false;
  }
  const supplied = match[1].trim();
  if (!supplied) {
    return false;
  }
  return timingSafeEqualText(supplied, expected);
}

interface BoundedReadResult {
  bufferedBytes: Uint8Array<ArrayBuffer> | null;
  streamBody: ReadableStream<Uint8Array> | undefined;
}

function createAbortError(message = "Upstream request timed out"): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function getAbortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error && isTimeoutError(reason)) {
    return reason;
  }
  return createAbortError();
}

interface TimeoutScope {
  signal: AbortSignal | undefined;
  cleanup: () => void;
}

function createTimeoutScope(timeoutMs: number): TimeoutScope {
  if (!(timeoutMs > 0)) {
    return { signal: undefined, cleanup: () => {} };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(createAbortError()), timeoutMs);
  return {
    signal: controller.signal,
    cleanup: () => clearTimeout(timer),
  };
}

function readWithAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal?: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (!signal) {
    return reader.read();
  }
  if (signal.aborted) {
    return Promise.reject(getAbortError(signal));
  }
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      reject(getAbortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    reader.read().then(
      (result) => {
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

async function readSmallBodyOrStream(
  body: ReadableStream<Uint8Array> | null,
  contentLengthRaw: string | null,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<BoundedReadResult> {
  if (signal?.aborted) {
    const abortErr = getAbortError(signal);
    await body?.cancel?.(abortErr).catch(() => {});
    throw abortErr;
  }
  if (contentLengthRaw !== null) {
    const parsedLen = Number(contentLengthRaw);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      return { bufferedBytes: null, streamBody: body ?? undefined };
    }
  }
  if (!body) {
    return { bufferedBytes: new Uint8Array(new ArrayBuffer(0)), streamBody: undefined };
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let exceeded = false;
  let released = false;
  const releaseOnce = (): void => {
    if (!released) {
      released = true;
      reader.releaseLock();
    }
  };

  try {
    while (true) {
      const { done, value } = await readWithAbort(reader, signal);
      if (done) {
        break;
      }
      if (value) {
        chunks.push(value);
        total += value.byteLength;
        if (total > maxBytes) {
          exceeded = true;
          break;
        }
      }
    }
  } catch (err) {
    if (signal?.aborted) {
      await reader.cancel(err).catch(() => {});
    }
    releaseOnce();
    throw err;
  }

  if (!exceeded) {
    releaseOnce();
    const combined = new Uint8Array(new ArrayBuffer(total));
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { bufferedBytes: combined, streamBody: undefined };
  }

  const streamBody = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          releaseOnce();
          controller.close();
          return;
        }
        if (value) {
          controller.enqueue(value);
        }
      } catch (err) {
        releaseOnce();
        controller.error(err);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => {});
      releaseOnce();
    },
  });
  return { bufferedBytes: null, streamBody };
}

function isJsonContentType(contentTypeHeader: string): boolean {
  const lower = contentTypeHeader.toLowerCase();
  return lower.includes("application/json") || lower.includes("+json");
}

function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const name = (err as { name?: unknown }).name;
  return name === "AbortError" || name === "TimeoutError";
}

function snapshotCacheHeaders(source: Headers): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [name, value] of source.entries()) {
    const lower = name.toLowerCase();
    if (lower === "set-cookie" || lower === "x-proxy-cache" || lower === "content-encoding") {
      continue;
    }
    out.push([name, value]);
  }
  return out;
}

function buildCachedHealthResponse(
  entry: CachedHealthEntry,
  requestStartMs: number,
  nowPerf: () => number,
): Response {
  const headers = new Headers(entry.headers);
  if (headers.has("content-length")) {
    headers.set("content-length", String(entry.body.byteLength));
  }
  headers.set("x-proxy-cache", "HIT");
  appendServerTiming(headers, Math.max(0, nowPerf() - requestStartMs));
  return new Response(entry.body.slice(0), {
    status: 200,
    statusText: entry.statusText,
    headers,
  });
}

function isValidJsonBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength === 0) {
    return false;
  }
  try {
    JSON.parse(textDecoder.decode(bytes));
    return true;
  } catch {
    return false;
  }
}

function rawUrlHasBackslashInPath(rawUrl: string): boolean {
  const schemeEnd = rawUrl.indexOf("://");
  const afterScheme = schemeEnd >= 0 ? schemeEnd + 3 : 0;
  const pathStart = rawUrl.indexOf("/", afterScheme);
  if (pathStart < 0) {
    return false;
  }
  const queryIdx = rawUrl.indexOf("?", pathStart);
  const hashIdx = rawUrl.indexOf("#", pathStart);
  let pathEnd = rawUrl.length;
  if (queryIdx >= 0 && queryIdx < pathEnd) pathEnd = queryIdx;
  if (hashIdx >= 0 && hashIdx < pathEnd) pathEnd = hashIdx;
  return rawUrl.slice(pathStart, pathEnd).includes("\\");
}

/**
 * Stateless port-443 HTTPS reverse proxy from Cloudflare Workers to Paperclip's
 * Cloudflare Named Tunnel (https://paperclip.joshsimpson.me).
 */
export async function handleProxyRequest(
  request: Request,
  bindings: ProxyBindings,
  options?: ProxyOptions,
): Promise<Response> {
  const nowPerf = (): number => performance.now();
  const nowWall = options?.now ?? Date.now;
  const sleep = options?.sleep ?? defaultSleep;
  const requestStartMs = nowPerf();

  const incomingUrl = new URL(request.url);
  if (
    rawUrlHasBackslashInPath(request.url) ||
    incomingUrl.pathname.startsWith("//") ||
    incomingUrl.pathname.includes("\\")
  ) {
    return jsonResponse(JSON.stringify({ error: "invalid_path" }), 400, Math.max(0, nowPerf() - requestStartMs));
  }

  const method = request.method.toUpperCase();
  if ((method === "GET" || method === "HEAD") && incomingUrl.pathname === "/health") {
    const payload = method === "HEAD" ? null : JSON.stringify({ ok: true, service: "paperclip-hub" });
    return jsonResponse(payload, 200, Math.max(0, nowPerf() - requestStartMs));
  }

  if (incomingUrl.pathname === "/") {
    return Response.redirect(`${UPSTREAM_ORIGIN}/`, 302);
  }
  if (
    (method === "GET" || method === "HEAD") &&
    (UI_REDIRECT_PATH_RE.test(incomingUrl.pathname) || OAUTH_BROWSER_CALLBACK_PATH_RE.test(incomingUrl.pathname))
  ) {
    const uiRedirectUrl = buildUiRedirectUrl(incomingUrl.pathname, incomingUrl.search);
    if (uiRedirectUrl) {
      return Response.redirect(uiRedirectUrl, 302);
    }
  }
  if (!isAllowedPaperclipPath(incomingUrl.pathname)) {
    return jsonResponse(JSON.stringify({ error: "not_found" }), 404, Math.max(0, nowPerf() - requestStartMs));
  }

  const upstreamUrl = new URL(UPSTREAM_ORIGIN);
  upstreamUrl.pathname = incomingUrl.pathname;
  upstreamUrl.search = incomingUrl.search;
  if (upstreamUrl.origin !== UPSTREAM_ORIGIN) {
    return jsonResponse(JSON.stringify({ error: "invalid_origin" }), 400, Math.max(0, nowPerf() - requestStartMs));
  }

  const isWebSocket = (request.headers.get("upgrade") || "").toLowerCase() === "websocket";
  const headers = new Headers();
  for (const [name, value] of request.headers.entries()) {
    const lower = name.toLowerCase();
    if (lower.startsWith("cf-") || lower.startsWith("x-forwarded-")) {
      continue;
    }
    if (STRIPPED_REQUEST_HEADERS.has(lower) && !(isWebSocket && (lower === "upgrade" || lower === "connection"))) {
      continue;
    }
    headers.append(name, value);
  }
  if (isWebSocket) {
    headers.set("Upgrade", "websocket");
    headers.set("Connection", "Upgrade");
  }
  headers.set("X-Forwarded-Host", incomingUrl.host);
  headers.set("X-Forwarded-Proto", "https");

  const cfAccessClientId = bindings?.CF_ACCESS_CLIENT_ID?.trim();
  const cfAccessClientSecret = bindings?.CF_ACCESS_CLIENT_SECRET?.trim();
  if (cfAccessClientId && cfAccessClientSecret) {
    headers.set("CF-Access-Client-Id", cfAccessClientId);
    headers.set("CF-Access-Client-Secret", cfAccessClientSecret);
  }

  if (isWebSocket) {
    try {
      return await fetch(upstreamUrl.toString(), { method: "GET", headers });
    } catch {
      return new Response(JSON.stringify({ error: "upstream_unavailable" }), {
        status: 502,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    }
  }

  const isHealthCacheEligible =
    method === "GET" &&
    incomingUrl.pathname === "/api/health" &&
    incomingUrl.search === "" &&
    !request.headers.has("authorization");
  if (isHealthCacheEligible && cachedHealth && nowWall() < cachedHealth.expiresAtMs) {
    return buildCachedHealthResponse(cachedHealth, requestStartMs, nowPerf);
  }

  const hasBody = method !== "GET" && method !== "HEAD";
  const acceptHeader = (request.headers.get("accept") || "").toLowerCase();
  const contentTypeHeader = request.headers.get("content-type") || "";
  const isSse = incomingUrl.pathname.startsWith("/mcp") || acceptHeader.includes("text/event-stream");
  const isJsonContent = isJsonContentType(contentTypeHeader);
  const allowQueueHeader = (request.headers.get("x-paperclip-allow-queue") || "").trim() === "1";
  const isQueueablePath = ISSUE_CREATE_PATH_RE.test(incomingUrl.pathname);
  const isComment = method === "POST" && ISSUE_COMMENT_PATH_RE.test(incomingUrl.pathname);
  const isIssueWrite =
    isComment ||
    (method === "POST" && ISSUE_CREATE_PATH_RE.test(incomingUrl.pathname.toLowerCase())) ||
    (method === "PATCH" && ISSUE_PATH_RE.test(incomingUrl.pathname));
  const isFallbackCandidate =
    method === "POST" &&
    !isSse &&
    isJsonContent &&
    incomingUrl.pathname.startsWith("/api/") &&
    !isComment &&
    (isQueueablePath || allowQueueHeader);

  let bufferedBodyText: string | null = null;
  let upstreamBody: BodyInit | undefined = hasBody ? (request.body ?? undefined) : undefined;
  if (isFallbackCandidate) {
    const readResult = await readSmallBodyOrStream(
      request.body,
      request.headers.get("content-length"),
      MAX_FALLBACK_BODY_BYTES,
    );
    if (readResult.bufferedBytes !== null) {
      bufferedBodyText = textDecoder.decode(readResult.bufferedBytes);
      upstreamBody = bufferedBodyText;
    } else {
      upstreamBody = readResult.streamBody;
    }
  }

  const canQueueFallback = bufferedBodyText !== null && (await isAuthorizedPaperclipRequest(request, bindings));
  const simulateSleepEnabled = bindings?.PAPERCLIP_SIMULATE_SLEEP === "1";
  const simulateSleep = simulateSleepEnabled && (request.headers.get("x-edge-simulate-sleep") || "").trim() === "1";

  if (canQueueFallback && simulateSleep) {
    const queuedResponse = await tryQueuePaperclipFallback(bindings, incomingUrl.pathname, bufferedBodyText);
    if (queuedResponse) {
      return withTimingHeaders(queuedResponse, requestStartMs, nowPerf);
    }
  }

  const canRetry = (method === "GET" || method === "HEAD") && !isSse;
  const timeoutMs = isSse ? 0 : (options?.timeoutMs ?? (isIssueWrite ? ISSUE_WRITE_TIMEOUT_MS : NON_SSE_TIMEOUT_MS));
  const init: RequestInit = {
    method,
    headers,
    body: upstreamBody,
    redirect: "manual",
  };

  const upstreamStartMs = nowPerf();
  let upstreamMs = 0;
  let activeTimeout: TimeoutScope | undefined;
  const clearActiveTimeout = (): void => {
    activeTimeout?.cleanup();
    activeTimeout = undefined;
  };
  const fetchAttempt = async (): Promise<Response> => {
    clearActiveTimeout();
    activeTimeout = createTimeoutScope(timeoutMs);
    return fetch(upstreamUrl.toString(), {
      ...init,
      ...(activeTimeout.signal ? { signal: activeTimeout.signal } : {}),
    });
  };

  try {
    let upstreamResponse: Response;
    let retried = false;
    try {
      upstreamResponse = await fetchAttempt();
    } catch (err) {
      clearActiveTimeout();
      if (!canRetry) throw err;
      retried = true;
      await sleep(RETRY_DELAY_MS);
      upstreamResponse = await fetchAttempt();
    }

    if (canRetry && !retried && (upstreamResponse.status === 502 || upstreamResponse.status === 503)) {
      clearActiveTimeout();
      await upstreamResponse.body?.cancel?.().catch(() => {});
      await sleep(RETRY_DELAY_MS);
      upstreamResponse = await fetchAttempt();
    }

    upstreamMs = Math.max(0, nowPerf() - upstreamStartMs);

    // A gateway error after sending cannot prove that Paperclip did not save the write.
    if (canQueueFallback && !isIssueWrite && OFFLINE_STATUS_CODES.has(upstreamResponse.status)) {
      clearActiveTimeout();
      const queuedResponse = await tryQueuePaperclipFallback(bindings, incomingUrl.pathname, bufferedBodyText);
      if (queuedResponse) {
        await upstreamResponse.body?.cancel?.().catch(() => {});
        return withTimingHeaders(queuedResponse, requestStartMs, nowPerf, upstreamMs);
      }
    }

    if (isHealthCacheEligible) {
      const respContentType = upstreamResponse.headers.get("content-type") || "";
      if (upstreamResponse.status === 200 && isJsonContentType(respContentType)) {
        const readResult = await readSmallBodyOrStream(
          upstreamResponse.body,
          upstreamResponse.headers.get("content-length"),
          MAX_HEALTH_CACHE_BYTES,
          activeTimeout?.signal,
        );
        clearActiveTimeout();
        const responseHeaders = new Headers(upstreamResponse.headers);
        responseHeaders.set("x-proxy-cache", "MISS");
        const totalMs = Math.max(0, nowPerf() - requestStartMs);
        appendServerTiming(responseHeaders, Math.max(0, totalMs - upstreamMs), upstreamMs);

        if (readResult.bufferedBytes !== null) {
          responseHeaders.delete("content-encoding");
          if (responseHeaders.has("content-length")) {
            responseHeaders.set("content-length", String(readResult.bufferedBytes.byteLength));
          }
          if (isValidJsonBytes(readResult.bufferedBytes)) {
            cachedHealth = {
              body: readResult.bufferedBytes,
              statusText: upstreamResponse.statusText,
              headers: snapshotCacheHeaders(upstreamResponse.headers),
              expiresAtMs: nowWall() + HEALTH_CACHE_TTL_MS,
            };
          }
          return new Response(readResult.bufferedBytes.slice(0), {
            status: 200,
            statusText: upstreamResponse.statusText,
            headers: responseHeaders,
          });
        }

        return new Response(readResult.streamBody, {
          status: 200,
          statusText: upstreamResponse.statusText,
          headers: responseHeaders,
        });
      }

      return withTimingHeaders(upstreamResponse, requestStartMs, nowPerf, upstreamMs, "MISS");
    }

    const response = withTimingHeaders(upstreamResponse, requestStartMs, nowPerf, upstreamMs);
    if (REDIRECT_STATUS_CODES.has(upstreamResponse.status)) {
      const location = rewriteUpstreamUiRedirectLocation(response.headers.get("location"), incomingUrl.origin);
      if (location) {
        response.headers.set("location", location);
      }
    }
    return response;
  } catch (err) {
    clearActiveTimeout();
    upstreamMs = Math.max(0, nowPerf() - upstreamStartMs);
    // A lost answer is an unknown outcome. The caller must check before writing again.
    if (canQueueFallback && !isIssueWrite) {
      const queuedResponse = await tryQueuePaperclipFallback(bindings, incomingUrl.pathname, bufferedBodyText);
      if (queuedResponse) {
        return withTimingHeaders(queuedResponse, requestStartMs, nowPerf, upstreamMs);
      }
    }
    const isTimeout = isTimeoutError(err);
    const totalMs = Math.max(0, nowPerf() - requestStartMs);
    return jsonResponse(
      JSON.stringify({ error: isTimeout ? "upstream_timeout" : "upstream_unavailable" }),
      isTimeout ? 504 : 502,
      Math.max(0, totalMs - upstreamMs),
      upstreamMs,
    );
  } finally {
    clearActiveTimeout();
  }
}
