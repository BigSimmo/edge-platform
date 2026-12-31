/**
 * Direct cloud routes for search_everywhere, used only when the PC search door is unavailable (src/searchEverywhere.ts
 * decides that). Read-only. Every result still goes through that file's exclusions, patient filter and secret
 * redaction; the checks here are the ones the PC would otherwise have made. A route whose key is unset is off.
 */
import { isAllowedGithubResult, isRecord, type RawSearchItem, type SearchAdapterArgs } from "./searchEverywhere";
import { SEARCH_EXCLUSIONS } from "./searchExclusions";
import { resolveSecret } from "./security";
import type { Env } from "./types";

/** Each upstream request gets this long. */
const REQUEST_TIMEOUT_MS = 4000;
/** Hard cap for JSON replies (Drive folder listings can reach several hundred KB). */
export const MAX_SEARCH_RESPONSE_BYTES = 2 * 1024 * 1024;

/** Null when it is not JSON: a parser error quotes the text, and upstream text must never reach a reason. */
function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export class ResponseTooLargeError extends Error {
  constructor(label: string) {
    super(`${label} sent an oversized reply`);
    this.name = "ResponseTooLargeError";
  }
}

/** Reads a response body as UTF-8 up to `maxBytes`, cancelling the stream immediately on overflow. */
export async function readBoundedText(resp: Response, maxBytes: number, label: string): Promise<string> {
  if (!resp.body) return "";
  const cl = Number(resp.headers.get("content-length") || "");
  if (Number.isFinite(cl) && cl > maxBytes) {
    await resp.body.cancel().catch(() => {});
    throw new ResponseTooLargeError(label);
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
        throw new ResponseTooLargeError(label);
      }
      out += decoder.decode(value, { stream: true });
    }
    return out + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

function safeHttpsUrl(v: unknown): string | undefined {
  if (typeof v !== "string" || !v.trim()) return undefined;
  try {
    const parsed = new URL(v.trim());
    if (parsed.protocol === "https:" && !parsed.username && !parsed.password) return parsed.href;
  } catch {
    // Drop malformed links rather than forwarding them.
  }
  return undefined;
}

async function requestJson(label: string, url: string, init: RequestInit): Promise<Record<string, unknown>> {
  // Fixed messages only: a network error can name the URL, which carries the query.
  const unreachable = (): never => {
    throw new Error(`${label} unreachable`);
  };
  const resp = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }).catch(unreachable);
  // Status only: an upstream error body can echo the query.
  if (!resp.ok) {
    await resp.body?.cancel().catch(() => {});
    throw new Error(`${label} HTTP ${resp.status}`);
  }
  const raw = await readBoundedText(resp, MAX_SEARCH_RESPONSE_BYTES, label).catch((err) => {
    if (err instanceof ResponseTooLargeError) throw err;
    return unreachable();
  });
  const body = parseJson(raw);
  if (!isRecord(body)) throw new Error(`${label} sent an unexpected reply`);
  return body;
}

const records = (v: unknown): Array<Record<string, unknown>> => (Array.isArray(v) ? v.filter(isRecord) : []);
const text = (v: unknown): string => (typeof v === "string" ? v : "");

// ---------------------------------------------------------------------------------------------------------------------
// Notion: POST /v1/search (matches titles, like the PC door's Notion search). The connection sees only shared pages.

const NOTION_VERSION = "2026-03-11";

function notionTitle(o: Record<string, unknown>): string {
  const parts = Array.isArray(o.title)
    ? o.title
    : Object.values(isRecord(o.properties) ? o.properties : {}).filter(isRecord).find((p) => p.type === "title")?.title;
  return records(parts).map((t) => text(t.plain_text)).join("");
}

export async function searchNotionDirect(env: Env, { query, limit }: SearchAdapterArgs): Promise<RawSearchItem[]> {
  const pageSize = Math.max(1, Math.min(100, Math.trunc(limit) || 20));
  const body = await requestJson("Notion", "https://api.notion.com/v1/search", {
    method: "POST",
    headers: {
      authorization: `Bearer ${(env.NOTION_SEARCH_TOKEN || "").trim()}`,
      "content-type": "application/json",
      "notion-version": NOTION_VERSION,
    },
    body: JSON.stringify({ query, page_size: pageSize }),
  });
  return records(body.results)
    .filter((o) => o.in_trash !== true)
    .map((o) => ({
      title: notionTitle(o) || "(untitled Notion page)",
      snippet: "",
      date: text(o.last_edited_time),
      link: safeHttpsUrl(o.url),
      id: text(o.id) || undefined,
    }));
}

// ---------------------------------------------------------------------------------------------------------------------
// Drive: files.list by file name only, as a service account that sees nothing until a folder is shared with it.

/**
 * The only folders a result may sit under. Narrower than the `drive` scope in searchExclusions.ts, never wider: the
 * library folder is not listed yet, and My Drive's top level cannot be shared with a service account.
 */
const DRIVE_ROOTS: ReadonlyMap<string, string> = new Map([["1zPC7wt0BMqbJRE-SekxEaxUrNMnS_ckq", "AI-Agent-Storage"]]);
const DRIVE_FILES_URL = "https://www.googleapis.com/drive/v3/files";
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.metadata.readonly";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const FOLDER_MIME = "application/vnd.google-apps.folder";
/** A shortcut carries the name of, and opens, a file that may sit outside the allowed folder. */
const SHORTCUT_MIME = "application/vnd.google-apps.shortcut";
const MAX_FOLDER_PAGES = 5;
const MAX_FOLDER_DEPTH = 20;

const base64Url = (bytes: Uint8Array): string =>
  btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join("")).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function driveAccessToken(rawKey: string): Promise<string> {
  let email = "";
  let key: CryptoKey;
  try {
    const parsed = JSON.parse(rawKey) as Record<string, unknown>;
    email = text(parsed.client_email).trim();
    const pem = text(parsed.private_key).trim();
    if (!email || !pem) throw new Error("missing fields");
    const der = atob(pem.replace(/-----[A-Z ]+-----|\s/g, ""));
    key = await crypto.subtle.importKey(
      "pkcs8",
      Uint8Array.from(der, (c) => c.charCodeAt(0)),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
  } catch {
    throw new Error("DRIVE_SEARCH_SA_KEY is not a service account key");
  }
  const now = Math.floor(Date.now() / 1000);
  const encode = (o: object) => base64Url(new TextEncoder().encode(JSON.stringify(o)));
  const signed = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iss: email, scope: DRIVE_SCOPE, aud: GOOGLE_TOKEN_URL, iat: now, exp: now + 600 })}`;
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(signed));
  const reply = await requestJson("Google sign-in", GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${signed}.${base64Url(new Uint8Array(signature))}`,
    }),
  });
  const token = text(reply.access_token);
  if (!token) throw new Error("Google sign-in gave no token");
  return token;
}

/**
 * Folder path from an allowed root down to `file`, or null when any step is unknown or outside the roots. The path lets
 * the excluded-folder patterns see every ancestor, so a file inside an excluded subfolder is still dropped.
 */
function drivePath(file: Record<string, unknown>, folders: ReadonlyMap<string, Record<string, unknown>>): string | null {
  const names = [text(file.name)];
  let node = file;
  for (let depth = 0; depth < MAX_FOLDER_DEPTH; depth += 1) {
    const parents = Array.isArray(node.parents) ? node.parents : [];
    if (parents.length !== 1 || typeof parents[0] !== "string" || !parents[0]) return null;
    const parentId = parents[0];
    const root = DRIVE_ROOTS.get(parentId);
    if (root) return [root, ...names].join("/");
    const parent = folders.get(parentId);
    if (!parent) return null;
    names.unshift(text(parent.name));
    node = parent;
  }
  return null;
}

function toIsoClause(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

export async function searchDriveDirect(env: Env, { query, since, until }: SearchAdapterArgs): Promise<RawSearchItem[]> {
  const headers = { authorization: `Bearer ${await driveAccessToken((env.DRIVE_SEARCH_SA_KEY || "").trim())}` };
  const list = (params: Record<string, string>) =>
    requestJson("Drive", `${DRIVE_FILES_URL}?${new URLSearchParams({ spaces: "drive", corpora: "user", ...params })}`, { headers });

  // Names only: with a content match, a document about a patient under a harmless name would give the filter nothing to see.
  const quote = (s: string) => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
  const clauses = query.split(/\s+/).filter(Boolean).map((word) => `name contains ${quote(word)}`);
  clauses.push("trashed = false", `mimeType != '${FOLDER_MIME}'`, `mimeType != '${SHORTCUT_MIME}'`);
  const sinceIso = toIsoClause(since);
  const untilIso = toIsoClause(until);
  if (since && !sinceIso) throw new Error("Drive search received an invalid since date");
  if (until && !untilIso) throw new Error("Drive search received an invalid until date");
  if (sinceIso) clauses.push(`modifiedTime >= '${sinceIso}'`);
  if (untilIso) clauses.push(`modifiedTime <= '${untilIso}'`);

  const listFolders = async () => {
    const folders = new Map<string, Record<string, unknown>>();
    let pageToken = "";
    for (let page = 0; page < MAX_FOLDER_PAGES; page += 1) {
      const reply = await list({
        q: `mimeType = '${FOLDER_MIME}' and trashed = false`,
        fields: "nextPageToken,files(id,name,parents)",
        pageSize: "1000",
        ...(pageToken ? { pageToken } : {}),
      });
      for (const f of records(reply.files)) {
        const id = text(f.id);
        if (id) folders.set(id, f);
      }
      pageToken = text(reply.nextPageToken);
      if (!pageToken) return folders;
    }
    throw new Error("Drive has too many folders to check");
  };

  // Google may send an empty page with more to come, so an empty page is not yet "no matches".
  const listMatches = async () => {
    let pageToken = "";
    for (let page = 0; page < MAX_FOLDER_PAGES; page += 1) {
      const reply = await list({
        q: clauses.join(" and "),
        fields: "nextPageToken,files(id,name,parents,modifiedTime,webViewLink)",
        orderBy: "modifiedTime desc",
        pageSize: "100",
        ...(pageToken ? { pageToken } : {}),
      });
      const files = records(reply.files);
      pageToken = text(reply.nextPageToken);
      if (files.length || !pageToken) return files;
    }
    throw new Error("Drive search did not finish");
  };

  const [found, folders] = await Promise.all([listMatches(), listFolders()]);
  return found.flatMap((f): RawSearchItem[] => {
    const path = drivePath(f, folders);
    if (!path) return [];
    return [{ title: text(f.name), snippet: "", date: text(f.modifiedTime), link: safeHttpsUrl(f.webViewLink), id: text(f.id), path }];
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// GitHub: GET /search/issues (read-only issues/PRs only; skips /search/code to avoid tighter 10/min limits and config
// snippet exposure). Uses the existing GITHUB_RULES_READ_TOKEN / SS_GITHUB_RULES_READ_TOKEN binding; off when unset.

const GITHUB_ISSUES_SEARCH_URL = "https://api.github.com/search/issues";

export async function resolveGithubSearchToken(env: Env): Promise<string> {
  return resolveSecret(env.GITHUB_RULES_READ_TOKEN, env.SS_GITHUB_RULES_READ_TOKEN);
}

const excludedGithubRepos = new Set(SEARCH_EXCLUSIONS.github_excluded_repos.map((r) => r.toLowerCase()));

/**
 * Strips caller-supplied scope qualifiers so queries cannot widen beyond org:BigSimmo or bypass excluded repos.
 * Preserves standalone positive `repo:BigSimmo/<name>` clauses when `<name>` is not excluded.
 */
export function sanitiseGithubQuery(raw: string): string {
  return raw
    .replace(
      /(?<![A-Za-z0-9_])(-*)(repo|org|user):("[^"]*"|[^\s)]+)/gi,
      (match, dashes: string, kind: string, value: string, offset: number, source: string) => {
        if (dashes || kind.toLowerCase() !== "repo") return " ";
        const before = offset === 0 ? "" : source[offset - 1];
        const after = source[offset + match.length] ?? "";
        if (!(!before || /[\s(]/.test(before)) || !(!after || /[\s)]/.test(after))) return " ";
        const unquoted = value.startsWith('"') && value.endsWith('"') && value.length >= 2 ? value.slice(1, -1) : value;
        const m = /^bigsimmo\/([A-Za-z0-9._-]+)$/i.exec(unquoted);
        if (!m) return " ";
        const repoName = m[1].replace(/(?:\.git)+$/i, "");
        if (!repoName || repoName === "." || repoName === ".." || repoName.includes("..")) return " ";
        if (excludedGithubRepos.has(`bigsimmo/${repoName.toLowerCase()}`)) return " ";
        return `repo:BigSimmo/${repoName}`;
      },
    )
    .replace(/\s+/g, " ")
    .trim();
}

export async function searchGithubDirect(env: Env, { query, limit }: SearchAdapterArgs): Promise<RawSearchItem[]> {
  const token = await resolveGithubSearchToken(env);
  if (!token) throw new Error("GITHUB_RULES_READ_TOKEN not configured");
  const cleaned = sanitiseGithubQuery(query);
  if (!cleaned) return [];
  const excludedClauses = SEARCH_EXCLUSIONS.github_excluded_repos.map((r) => `-repo:${r}`).join(" ");
  const perPage = Math.max(1, Math.min(30, Math.trunc(limit) || 20));
  // GitHub refuses (422) a search that doesn't say which of the two it wants, so each is asked for unless the query says.
  const kinds = /(?:^|[\s(])(?:is|type):(?:issue|pr|pull-request)\b/i.test(cleaned) ? [""] : ["is:issue", "is:pull-request"];
  const found = (await Promise.all(kinds.map(async (kind) => {
    const q = [cleaned, kind, "org:BigSimmo", excludedClauses].filter(Boolean).join(" ");
    const body = await requestJson("GitHub", `${GITHUB_ISSUES_SEARCH_URL}?${new URLSearchParams({ q, per_page: String(perPage), sort: "updated", order: "desc" })}`, {
      method: "GET",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "josh-edge-hub",
      },
    });
    return records(body.items);
  }))).flat().sort((a, b) => text(b.updated_at).localeCompare(text(a.updated_at))).slice(0, perPage);
  const isAllowedApiRepoUrl = (raw: unknown): boolean => {
    if (raw === undefined || raw === null || raw === "") return true;
    if (typeof raw !== "string") return false;
    const forms = [raw.trim()];
    try {
      const dec = decodeURIComponent(forms[0]);
      if (dec !== forms[0]) forms.push(dec);
    } catch {
      // Check raw form only on malformed percent-encoding.
    }
    return forms.every((form) => {
      const m = /^https:\/\/api\.github\.com\/repos\/([^/?#]+)\/([^/?#]+)(?:[/?#]|$)/i.exec(form);
      if (!m) return false;
      if (m[1].toLowerCase() !== "bigsimmo") return false;
      const repo = `${m[1]}/${m[2].replace(/\.git$/i, "")}`.toLowerCase();
      return !SEARCH_EXCLUSIONS.github_excluded_repos.some((r) => r.toLowerCase() === repo);
    });
  };
  return found.flatMap((o): RawSearchItem[] => {
    const link = safeHttpsUrl(o.html_url);
    if (
      !link ||
      !/^https:\/\/github\.com\/bigsimmo\//i.test(link) ||
      !isAllowedGithubResult({ link }) ||
      !isAllowedApiRepoUrl(o.repository_url) ||
      !isAllowedApiRepoUrl(o.url)
    ) {
      return [];
    }
    const repoMatch = /^https:\/\/github\.com\/([^/?#]+)\/([^/?#]+)/i.exec(link);
    const repoName = repoMatch ? `${repoMatch[1]}/${repoMatch[2].replace(/\.git$/i, "")}` : "";
    const num = typeof o.number === "number" && Number.isInteger(o.number) ? `#${o.number}` : "";
    const label = [repoName + num, text(o.title)].filter(Boolean).join(" ");
    return [{
      title: label || "(untitled GitHub item)",
      snippet: text(o.body),
      date: text(o.updated_at) || text(o.created_at) || undefined,
      link,
      id: o.id !== undefined ? String(o.id) : undefined,
    }];
  });
}
