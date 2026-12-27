/**
 * Cloud-door copy of the search_everywhere exclusion rules.
 *
 * CANONICAL SOURCE: ai-rules `mcp/search-everywhere/exclusions.json` (both doors read the same rules; changing them is a
 * PR, never a setting). This file mirrors its values so the Worker carries no runtime dependency on the PC repo.
 * `test/search-everywhere.test.ts` embeds the canonical values and fails if this copy drifts.
 *
 * Cloud rules (Josh, 12 Dec 2026; Supermemory and GitHub added 14 Dec 2026; PC files and both Outlook calendars added
 * 14 Dec 2026, general rules only, no WA Health-specific filter): DoH OneDrive is skipped before any request. WA Health mail and the
 * mail archive index are allowed on the cloud door, snippets only, with every result passed through the patient filter
 * and dropped (not masked) when blocked.
 */
export const SEARCH_EXCLUSIONS = {
  schema_version: 1,
  updated: "2026-12-14",
  sources: {
    notion: "Notion pages and data sources",
    drive: "Google Drive (josh@stoicable.com: AI-Agent-Storage, library and top level) via drive-store scan",
    onedrive_personal: "Personal OneDrive (synced folder, names-only index refreshed every 10 minutes)",
    onedrive_doh: "Department of Health OneDrive (synced folder, file names only)",
    zotero: "Zotero library",
    notes: "Retired (Crosswalk notes); use supermemory",
    crosswalk: "Retired (Crosswalk); tasks are in Paperclip",
    paperclip: "Paperclip tasks",
    clinical_rag: "Clinical RAG library (guidelines, SOPs)",
    mail_personal: "Personal mailboxes (not WA Health)",
    mail_wa_health: "WA Health mailbox",
    mail_archive: "Outlook archive index (all mailboxes)",
    supermemory: "Supermemory memories, each hit labelled with its space (spaces are never merged)",
    github: "GitHub (BigSimmo repositories except PsychSift, private included): issues, pull requests and code, read-only",
    pc_files: "Files on this PC (names-only index refreshed every 10 minutes: Documents, Desktop, Downloads, D:\\Repos). Read-only; file names and paths only; secrets and clinical folders excluded",
    calendar_personal: "Personal Outlook calendars (subject, time and place only)",
    calendar_wa_health: "WA Health Outlook calendar (subject, time and place only)",
  },
  cloud_excluded_sources: ["onedrive_doh"],
  /** Josh, 14 Dec 2026: every BigSimmo repository except these. */
  github_excluded_repos: ["BigSimmo/PsychSift"],
  excluded_path_patterns: [
    "health wa[\\\\/]+patient documents",
    "clinical-ocr-",
    "healthwa-attachments",
    "[\\\\/]therapy(\\.|[\\\\/]|$)",
    "^d:[\\\\/]+secrets",
    "[\\\\/]\\.(ssh|aws|azure|gnupg|kube|docker)[\\\\/]",
    "[\\\\/]\\.env(\\.|$)",
    "\\.(pem|key|pfx|p12|kdbx|ovpn)$",
    "id_(rsa|ed25519|ecdsa)",
    "^d:[\\\\/]+repos[\\\\/]+[^\\\\/]*psychsift",
    "^d:[\\\\/]+repos[\\\\/]+(_backups|database)([\\\\/]|$)",
  ],
  titles_only_sources: ["onedrive_doh"],
  snippet_max_chars: 300,
  title_max_chars: 200,
  per_source_timeout_ms: 8000,
  default_limit: 20,
  max_limit: 50,
  max_query_chars: 300,
} as const;

export type SearchSourceName = keyof typeof SEARCH_EXCLUSIONS.sources;

export const ALL_SEARCH_SOURCES = Object.freeze(Object.keys(SEARCH_EXCLUSIONS.sources)) as readonly SearchSourceName[];

export const EXCLUDED_PATH_RES: readonly RegExp[] = SEARCH_EXCLUSIONS.excluded_path_patterns.map(
  (p) => new RegExp(p, "i"),
);
