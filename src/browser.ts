import type { Env } from "./types";
import { assertSafeReadUrl, isWaHealthPublicUrl, jsonResponse, redactSecrets } from "./security";

export type BrowserQuickAction = "markdown" | "content" | "screenshot" | "pdf" | "links";

const BROWSER_TIMEOUT_MS = 25_000;
const MAX_BROWSER_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_BROWSER_ERROR_BYTES = 4096;

async function readBoundedResponseText(resp: Response, maxBytes: number): Promise<string> {
  if (!resp.body) return "";
  const cl = Number(resp.headers.get("content-length") || "");
  if (Number.isFinite(cl) && cl > maxBytes) {
    await resp.body.cancel().catch(() => {});
    throw new Error("Browser response exceeded size limit");
  }
  const reader = resp.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false });
  let total = 0;
  let out = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error("Browser response exceeded size limit");
      }
      out += decoder.decode(value, { stream: true });
    }
    return out + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

// The browser follows redirects by itself, so for WA Health its own requests to any other health.wa.gov.au address are refused.
const WA_HEALTH_NOT_PUBLIC =
  "^(?!https://(?:www|ww2)\\.health\\.wa\\.gov\\.au(?:[/?#]|$))[a-z][a-z0-9+.-]*://(?:[^/?#]*[.@])?health\\.wa\\.gov\\.au\\.?(?::\\d*)?(?:[/?#]|$)";
const MAX_REDIRECTS = 3;

/** Follow a WA Health page's redirects by hand, checking each address, and return the last one. */
async function resolveWaHealthRedirects(start: URL): Promise<URL> {
  const signal = AbortSignal.timeout(BROWSER_TIMEOUT_MS);
  let url = start;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const resp = await fetch(url.toString(), { method: "GET", redirect: "manual", signal });
    await resp.body?.cancel().catch(() => {});
    const location = resp.status >= 300 && resp.status < 400 ? resp.headers.get("location") : null;
    if (!location) return url;
    url = assertSafeReadUrl(new URL(location, url).toString());
  }
  throw new Error("Too many redirects");
}

export async function runBrowserAction(
  env: Env,
  action: BrowserQuickAction,
  rawUrl: string,
  options: Record<string, unknown> = {},
): Promise<Response> {
  const safeUrl = assertSafeReadUrl(rawUrl);
  if (!env.BROWSER || typeof env.BROWSER.quickAction !== "function") {
    return jsonResponse({ error: "browser_binding_unavailable" }, 503);
  }

  const payload: Record<string, unknown> = { url: safeUrl.toString() };
  if (isWaHealthPublicUrl(safeUrl)) {
    try {
      payload.url = (await resolveWaHealthRedirects(safeUrl)).toString();
    } catch (err) {
      const detail = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300);
      return jsonResponse({ error: "browser_action_failed", action, detail }, 502);
    }
    // With scripts off, a page's own code can't send the browser somewhere else.
    payload.setJavaScriptEnabled = false;
    payload.rejectRequestPattern = [WA_HEALTH_NOT_PUBLIC];
  }
  if (action === "screenshot" && options.fullPage !== undefined) {
    payload.screenshotOptions = { fullPage: Boolean(options.fullPage) };
  }
  if (action === "pdf") {
    payload.pdfOptions = {
      format: typeof options.format === "string" ? options.format : "A4",
      printBackground: options.printBackground !== false,
    };
  }
  if (action === "links") {
    payload.visibleLinksOnly = options.visibleLinksOnly !== false;
    if (options.excludeExternalLinks !== undefined) {
      payload.excludeExternalLinks = Boolean(options.excludeExternalLinks);
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let upstream: Response;
  try {
    const browserPromise = env.BROWSER.quickAction(action, payload);
    browserPromise.catch(() => {});
    upstream = await Promise.race([
      browserPromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("browser_timeout")), BROWSER_TIMEOUT_MS);
      }),
    ]);
  } catch (err) {
    const isTimeout = err instanceof Error && err.message === "browser_timeout";
    const detail = isTimeout ? "Browser rendering timed out" : redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300);
    return jsonResponse({ error: isTimeout ? "browser_timeout" : "browser_action_failed", action, detail }, isTimeout ? 504 : 502);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }

  if (!upstream.ok) {
    const errBody = await readBoundedResponseText(upstream, MAX_BROWSER_ERROR_BYTES).catch(() => "");
    return jsonResponse(
      {
        error: "browser_action_failed",
        action,
        status: upstream.status,
        detail: redactSecrets(errBody).slice(0, 500),
      },
      upstream.status >= 400 ? upstream.status : 502,
    );
  }

  const ct = upstream.headers.get("content-type") || "application/octet-stream";
  if (action === "screenshot" || action === "pdf") {
    return new Response(upstream.body, {
      status: 200,
      headers: {
        "content-type": ct,
        "cache-control": "no-store",
      },
    });
  }

  let text: string;
  try {
    text = await readBoundedResponseText(upstream, MAX_BROWSER_TEXT_BYTES);
  } catch (err) {
    return jsonResponse(
      {
        error: "browser_response_too_large",
        action,
        detail: redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 200),
      },
      502,
    );
  }
  return jsonResponse({
    ok: true,
    action,
    url: safeUrl.toString(),
    contentType: ct,
    result: ct.includes("application/json") ? safeJsonParse(text) : text,
  });
}

export async function renderMarkdownText(env: Env, rawUrl: string): Promise<string> {
  const safeUrl = assertSafeReadUrl(rawUrl).toString();
  const resp = await runBrowserAction(env, "markdown", safeUrl);
  if (!resp.ok) {
    const errText = redactSecrets(await resp.text().catch(() => `HTTP ${resp.status}`)).slice(0, 300);
    throw new Error(`Browser markdown failed for ${safeUrl}: ${errText}`);
  }
  const data = (await resp.json()) as { result?: unknown };
  if (typeof data.result === "string") return data.result;
  if (data.result && typeof data.result === "object" && "result" in data.result) {
    return String((data.result as { result: unknown }).result || "");
  }
  return JSON.stringify(data.result ?? "");
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
