import type { Env, WatcherSnapshotRow } from "./types";
import { ensureOpsSchema } from "./opsDb";
import { renderMarkdownText } from "./browser";
import { dispatchTelegramAlert } from "./alertBudget";
import { sendTelegramAlert } from "./monitor";
import { assertSafePublicUrl, redactSecrets } from "./security";

const WATCHER_TIMEOUT_MS = 10000;
const MAX_WATCHER_BYTES = 2 * 1024 * 1024;

async function readBoundedHtml(resp: Response, maxBytes: number): Promise<string> {
  if (!resp.body) return "";
  const cl = Number(resp.headers.get("content-length") || "");
  if (Number.isFinite(cl) && cl > maxBytes) {
    await resp.body.cancel().catch(() => {});
    throw new Error("response too large");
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
        throw new Error("response too large");
      }
      out += decoder.decode(value, { stream: true });
    }
    return out + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

/**
 * Hash-format version. Bump when the normalisation below changes so stored hashes from the
 * old format are silently re-baselined instead of firing a false "guideline update" alert.
 */
export const WATCHER_HASH_VERSION = "v2";

/**
 * Keep only the page's main content. Site chrome (menus, header and footer, site-wide notice
 * banners, share widgets, per-session portal links) changes far more often than the guidance
 * itself and was making the watchers report a "change" almost daily.
 */
export function extractMainContent(raw: string): string {
  const html = raw
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<template[\s\S]*?<\/template>/gi, " ");
  const open = html.search(/<main[\s>]/i);
  const close = html.toLowerCase().lastIndexOf("</main>");
  if (open >= 0 && close > open) {
    // Inside <main>, <header> and <form> are content, not chrome: HTML5/Drupal listings put each
    // item's title in <article><header><h2>, and filtered listings sit inside a <form>. Only
    // menus and asides (share widgets, related links) are dropped here.
    return html
      .slice(open, close)
      .replace(/<(nav|aside)[\s>][\s\S]*?<\/\1>/gi, " ")
      .replace(/<[^>]+>/g, " ");
  }
  // No <main>: strip the site chrome from the whole page.
  return html
    .replace(/<(header|nav|footer|aside|form)[\s>][\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ");
}

export function normalizePageText(raw: string): string {
  return extractMainContent(raw)
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200000);
}

/** A real guideline page is long; a "prove you are human" or "access denied" page is not. */
const BLOCKED_PAGE_MAX_CHARS = 3000;
const BLOCKED_PAGE_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:verify|confirm|prove|checking|make sure|ensure)(?: that)? (?:if )?you(?:'|’|&#39;|&rsquo;)?(?: a)?re (?:a )?(?:human|not a (?:robot|bot))/i,
  /\bare you a (?:human|robot)\b/i,
  /\bchecking your browser\b/i,
  /\bneeds to review the security of your connection\b/i,
  /\bperforming (?:a )?security verification\b/i,
  /\benable javascript and cookies to continue\b/i,
  /\b(?:complete|solve|enter) (?:the|this) (?:captcha|security check)\b/i,
  /\b(?:access|request) (?:to this page )?(?:has been |was |is )?(?:denied|blocked)\b/i,
  /\byou have been blocked\b/i,
  /\bunusual (?:traffic|activity) from your\b/i,
  /\bincapsula incident id\b/i,
  /\bpardon our interruption\b/i,
];

function isBlockedPage(text: string): boolean {
  return text.length <= BLOCKED_PAGE_MAX_CHARS && BLOCKED_PAGE_PATTERNS.some((re) => re.test(text));
}

const FAILED_DAYS_BEFORE_ALERT = 3;

/** The start of a run of failures is kept in last_error, so the table stays as it is. */
function readFailure(lastError: string | null): { since: string; told: boolean } | null {
  const match = /^\[failing since (\d{4}-\d{2}-\d{2})(; told)?\] /.exec(lastError ?? "");
  return match ? { since: match[1], told: Boolean(match[2]) } : null;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function fetchWatcherContent(
  env: Env,
  rawUrl: string,
): Promise<{ status: number; text: string; via: "fetch" | "browser" }> {
  const url = assertSafePublicUrl(rawUrl).toString();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => controller.abort(), WATCHER_TIMEOUT_MS);
  let status = 0;
  let normalized = "";
  let blocked = false;
  let currentUrl = url;
  try {
    let resp: Response | null = null;
    for (let hop = 0; hop <= 3; hop += 1) {
      resp = await fetch(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "user-agent": "Mozilla/5.0 (compatible; josh-edge-hub-watcher/1.0)",
          accept: "text/html,application/xhtml+xml,text/plain",
        },
      });
      if (resp.status >= 300 && resp.status < 400) {
        const location = resp.headers.get("location");
        await resp.body?.cancel().catch(() => {});
        if (!location || hop === 3) {
          throw new Error(location ? "Too many redirects" : `HTTP ${resp.status} missing Location`);
        }
        currentUrl = assertSafePublicUrl(new URL(location, currentUrl).toString()).toString();
        continue;
      }
      break;
    }
    if (!resp) throw new Error("Watcher fetch failed");
    status = resp.status;
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
    } else {
      const html = await readBoundedHtml(resp, MAX_WATCHER_BYTES);
      normalized = normalizePageText(html);
      blocked = isBlockedPage(normalized);
      if (normalized.length >= 200 && !blocked) {
        return { status, text: normalized, via: "fetch" };
      }
    }
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  }
  if (env.BROWSER && typeof env.BROWSER.quickAction === "function") {
    try {
      const rendered = await renderMarkdownText(env, currentUrl);
      const cleanRendered = rendered.replace(/\s+/g, " ").trim().slice(0, 200000);
      if (cleanRendered.length >= 100 && !isBlockedPage(cleanRendered)) {
        return { status: 200, text: cleanRendered, via: "browser" };
      }
    } catch {
      // Fall back to direct fetch result if browser rendering fails.
    }
  }
  if (status < 200 || status >= 300) {
    throw new Error(`HTTP ${status}`);
  }
  if (blocked) throw new Error("The site showed a blocked or human-check page");
  return { status, text: normalized, via: "fetch" };
}

export async function listWatchers(env: Env): Promise<WatcherSnapshotRow[]> {
  const db = await ensureOpsSchema(env);
  if (!db) {
    throw new Error("OPS_DB binding is not configured");
  }
  const res = await db
    .prepare("SELECT * FROM watcher_snapshots ORDER BY id ASC")
    .all<WatcherSnapshotRow>();
  return Array.isArray(res.results) ? res.results : [];
}

export interface WatcherCheckResult {
  id: string;
  name: string;
  url: string;
  ok: boolean;
  changed: boolean;
  baseline: boolean;
  status: number;
  via?: "fetch" | "browser";
  sha256?: string;
  error?: string;
}

/**
 * Checks public Australian psychiatry/health guideline pages stored in D1 and alerts Telegram on post-baseline changes,
 * and once when a page has not been readable for FAILED_DAYS_BEFORE_ALERT days.
 */
export async function checkWatchers(
  env: Env,
  options: { ids?: string[]; notify?: boolean; nowMs?: number } = {},
): Promise<{ ok: boolean; checked: number; changed: number; results: WatcherCheckResult[] }> {
  const db = await ensureOpsSchema(env);
  if (!db) {
    throw new Error("OPS_DB binding is not configured");
  }

  let watchers = await listWatchers(env);
  if (Array.isArray(options.ids) && options.ids.length > 0) {
    const idSet = new Set(options.ids.map((s) => s.trim()).filter(Boolean));
    watchers = watchers.filter((w) => idSet.has(w.id));
  }

  const results: WatcherCheckResult[] = [];
  let changedCount = 0;

  for (const w of watchers) {
    const now = new Date(options.nowMs ?? Date.now()).toISOString();
    try {
      const fetched = await fetchWatcherContent(env, w.url);
      const hash = `${WATCHER_HASH_VERSION}:${await sha256Hex(fetched.text)}`;
      const snippet = redactSecrets(fetched.text.slice(0, 200));
      // A missing hash, or one stored in an older format, is a (re)baseline: record it, no alert.
      const isBaseline = !w.content_sha256 || !w.content_sha256.startsWith(`${WATCHER_HASH_VERSION}:`);
      const changed = !isBaseline && w.content_sha256 !== hash;
      const lastChangedAt = isBaseline || changed ? now : w.last_changed_at;

      await db
        .prepare(
          `UPDATE watcher_snapshots
           SET last_checked_at = ?, last_changed_at = ?, content_sha256 = ?, last_status = ?, last_error = NULL, snippet = ?
           WHERE id = ?`,
        )
        .bind(now, lastChangedAt, hash, fetched.status, snippet, w.id)
        .run();

      if (changed) {
        changedCount++;
        if (options.notify !== false) {
          await sendTelegramAlert(
            env,
            `Guideline update detected: ${w.name}\nURL: ${w.url}\nSHA-256: ${hash.slice(WATCHER_HASH_VERSION.length + 1, WATCHER_HASH_VERSION.length + 13)}...`,
            {
              category: "guideline_update",
              digestText: `Guideline update: ${w.name}`,
              retryRefused: true,
            },
          );
        }
      }

      results.push({
        id: w.id,
        name: w.name,
        url: w.url,
        ok: true,
        changed,
        baseline: isBaseline,
        status: fetched.status,
        via: fetched.via,
        sha256: hash,
      });
    } catch (err) {
      const errMsg = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 200);
      const today = now.slice(0, 10);
      const failure = readFailure(w.last_error);
      const since = failure?.since ?? today;
      const days = Math.round((Date.parse(today) - Date.parse(since)) / 86_400_000) + 1;
      let told = failure?.told ?? false;
      if (!told && options.notify !== false && days >= FAILED_DAYS_BEFORE_ALERT) {
        const alert = await dispatchTelegramAlert(
          env,
          `Guideline watcher not working: ${w.name}\nThe page has not been readable since ${since}, so changes can't be seen. Please open it by hand.\nURL: ${w.url}`,
          { category: "guideline_update", digestText: `Guideline page not readable since ${since}: ${w.name}` },
        );
        told = alert.sent || alert.queued || alert.heldBySettings === true;
      }
      await db
        .prepare("UPDATE watcher_snapshots SET last_checked_at = ?, last_status = 0, last_error = ? WHERE id = ?")
        .bind(now, `[failing since ${since}${told ? "; told" : ""}] ${errMsg}`, w.id)
        .run();
      results.push({
        id: w.id,
        name: w.name,
        url: w.url,
        ok: false,
        changed: false,
        baseline: false,
        status: 0,
        error: errMsg,
      });
    }
  }

  return {
    ok: results.every((r) => r.ok),
    checked: results.length,
    changed: changedCount,
    results,
  };
}
