export interface EstopIntegrity {
  alg: "sha256";
  value: string;
}

export interface EstopRecordV2 {
  schema_version: 2;
  active: boolean;
  mode: "until_cleared" | "timed";
  stop_id: string;
  reason: string;
  source: "telegram" | "cli" | "powershell" | "edge-api";
  set_by: string;
  created_at: string;
  expires_at: string | null;
  hard_max_at: string;
  reminder_interval_hours: number;
  last_reminded_at: string | null;
  released_at: string | null;
  released_by: string | null;
  integrity: EstopIntegrity;
}

export interface EstopEvaluation {
  ok: boolean;
  stopped: boolean;
  corrupt: boolean;
  expired: boolean;
  reason: string | null;
  effective_expiry: string | null;
  state: EstopRecordV2 | null;
  corrupt_raw?: string;
}

export interface BrowserRunBinding {
  quickAction?(action: string, payload: Record<string, unknown>): Promise<Response>;
  fetch?(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

/** How a failed-check notice is sent. Empty means straight away. */
export type CheckSendRule = { githubWorkflowAlertKey?: string; githubWorkflowAlertRoutine?: boolean; githubWorkflowAlertPair?: CheckPair };

/** GitHub reports one failure twice, for the workflow and for the job inside it. Both carry the same run number. `guarded`: its wording names safety or security. */
export type CheckPair = { run: string; event: string; guarded: boolean };

export interface IntakeMessage {
  githubWorkflowAlert?: string;
  /** Names one check on a main branch. While it keeps failing, Josh is told once and repeats go in the morning list. */
  githubWorkflowAlertKey?: string;
  /** An ordinary check failed on a working branch: its author sees it there, so it goes in the morning list. */
  githubWorkflowAlertRoutine?: boolean;
  githubWorkflowAlertPair?: CheckPair;
  githubWorkflowCompletion?: boolean;
  id: string;
  source: string;
  title: string;
  body: string;
  priority: "low" | "normal" | "high" | "critical";
  target: "inbox" | "paperclip" | "pc-mail-cmd";
  dryRun?: boolean;
}

export type PcMailCommandName =
  | "run_catchup"
  | "refresh_brief"
  | "check_shifts"
  | "sync_archive"
  | "snooze"
  | "done";

export type PcMailSnoozeWhen = "1h" | "2h" | "1700" | "shift" | "tmrw08" | "mon08" | "overnight";

export interface PcMailCommand {
  cmd: PcMailCommandName;
  ref?: string;
  when?: PcMailSnoozeWhen;
}

export interface InboxItem {
  id: string;
  created_at: string;
  source: string;
  title: string;
  body: string;
  priority: string;
  target: string;
  status: string;
  attempts: number;
  last_error: string | null;
  delivered_at: string | null;
  remote_id: string | null;
}

export type ProbeStatus = "up" | "down" | "unknown";

export type ReadonlyPcCommandName =
  | "health"
  | "disk_free"
  | "service_status"
  | "rag_health"
  | "uptime"
  | "tunnel_status";

export type ClientProfileId =
  | "anonymous"
  | "dot"
  | "hermes-cloud"
  | "openclaw"
  | "grok"
  | "hermes-cloud-search"
  | "openclaw-search"
  | "dot-search"
  | "grok-search"
  | "antigravity-cloud"
  | "antigravity-cloud-search"
  | "pc-operator"
  | "hermes-local"
  | "antigravity-local"
  | "claude-local"
  | "codex-local";

export interface ProbeTarget {
  name: string;
  url: string;
  expectedStatuses: number[];
  expectJsonStatusOk?: boolean;
  expectJsonOk?: boolean;
  /** When true (with expectJsonOk/expectJsonStatusOk), an HTTP 200 HTML response (e.g. login proxy) is reported as unverified "unknown" instead of "up" or "down". With expectBodyIncludes, a page without that marker is still "down". */
  unverifiedOnHtml?: boolean;
  expectDeepHealth?: boolean;
  expectBodyIncludes?: string;
  tunneled?: boolean;
  headers?: Record<string, string>;
  /** Real-action check (B8 F21): do real read-only work and check the JSON shape, not just that the endpoint answers. */
  realAction?: RealActionCheck;
}

export interface RealActionCheck {
  method: "GET" | "POST";
  /** JSON request body (POST only), e.g. an MCP `tools/list` JSON-RPC call. Must be read-only. */
  body?: unknown;
  /** Dot path into the JSON response, numeric segments index arrays, e.g. `result.tools`. */
  jsonPath: string;
  /** `non-empty-array` (default for tool lists), `present` (any non-null value), or `search-results` (an MCP search whose text answer is ok and found something). */
  expect: "non-empty-array" | "present" | "search-results";
  /** Bounded to 100..20000 ms (default 8000). */
  timeoutMs?: number;
}

export interface ProbeResult {
  evidence?: "pc-gateway-health";
  target: string;
  url: string;
  ok: boolean;
  status?: ProbeStatus;
  /** True when the endpoint answered HTTP 200 with an unverified shell (e.g. login HTML) rather than a real health verdict; must not page as down. */
  unverified?: boolean;
  /** True when a check only ran out of time and that proves nothing: neither a failure nor a recovery. */
  timedOut?: boolean;
  code: number;
  latencyMs: number;
  error: string | null;
}

export interface MonitorRow {
  target: string;
  url: string;
  last_ok: number;
  last_code: number;
  last_latency_ms: number;
  consecutive_failures: number;
  alerted_down: number;
  last_checked_at: string;
  last_error: string | null;
}

export interface WebhookEventRecord {
  id: string;
  received_at: string;
  source: string;
  event_type: string;
  accepted: number;
  reason: string;
  summary: string;
}

export interface BackupSnapshotMeta {
  id: string;
  label: string;
  created_at: string;
  size_bytes: number;
  sha256: string;
  storage_backend: "kv" | "r2";
  key_version: string;
}

export interface BackupUploadRequest {
  id?: string;
  label: string;
  ciphertextB64: string;
  ivB64: string;
  sha256: string;
  keyVersion?: string;
}

export interface EmailEventRow {
  id: string;
  received_at: string;
  from_addr: string;
  to_addr: string;
  subject: string;
  accepted: number;
  reason: string;
  summary: string;
}

export interface EmailIngestInput {
  from: string;
  to?: string;
  subject: string;
  text?: string;
  html?: string;
  headers?: Record<string, string>;
  dryRun?: boolean;
  target?: "inbox" | "paperclip";
}

export interface EmailIngestResult {
  ok: boolean;
  id: string;
  accepted: boolean;
  reason: string;
  queued: boolean;
  dryRun: boolean;
  alertSent: boolean;
  event: EmailEventRow;
}

export type JobPayload =
  | { kind: "health-audit"; notify?: boolean }
  | { kind: "url-research"; urls: string[]; title?: string; notify?: boolean }
  | { kind: "inbox-deliver"; maxAttempts?: number }
  | { kind: "pc-cmd-deliver"; maxAttempts?: number };

export type GithubWorkflowEffect = "queue" | "telegram" | "paperclip";
export type GithubWorkflowEffectStatus = "pending" | "sending" | "sent" | "uncertain" | "not_required";

export type PaperclipReadSource = "spend" | "costs" | "tasks" | "feed";

/** The stuck alerts Josh has been told about, and when he was last told about each source. */
export interface StuckAlertsTold { seqs: number[]; sources: Record<string, number> }

export interface EdgeHubStateRpc {
  noteStop(tag: string, until?: number | null): Promise<number | null>;
  recentStop(): Promise<string | null>;
  forgetStop(tag: string): Promise<void>;
  paperclipKeyRejected(source: PaperclipReadSource): Promise<boolean>;
  recordPaperclipAuth(source: PaperclipReadSource, rejected: boolean, startedAt: number): Promise<boolean>;
  getExpectedRulesManifest(): Promise<string | null>;
  getGithubWorkflowEffect(id: string, effect: GithubWorkflowEffect): Promise<GithubWorkflowEffectStatus | null>;
  admitGithubWorkflow(ev: WebhookEventRecord, message: IntakeMessage): Promise<{ duplicate: boolean; message: IntakeMessage | null }>;
  getUnresolvedGithubWorkflowEffects(id: string): Promise<{
    effect: GithubWorkflowEffect;
    status: "pending" | "sending" | "uncertain";
    ageMs: number;
  }[]>;
  claimGithubWorkflowEffect(id: string, effect: GithubWorkflowEffect): Promise<{
    token: string | null;
    status: GithubWorkflowEffectStatus;
    plan: boolean;
    message: IntakeMessage | null;
  }>;
  saveGithubWorkflowPlan(id: string, token: string, message: IntakeMessage): Promise<boolean>;
  requeueUnsentGithubWorkflow(id: string, token: string): Promise<void>;
  finishGithubWorkflowEffect(id: string, effect: GithubWorkflowEffect, token: string, status: "sent" | "uncertain" | "pending"): Promise<void>;
  confirmGithubWorkflowQueued(id: string): Promise<void>;
  enqueueItem(input: Partial<InboxItem> & { id: string; source: string; title: string; body: string }): Promise<InboxItem>;
  listItems(status?: string, limit?: number): Promise<InboxItem[]>;
  listQueuedForDelivery(target: string, limit?: number): Promise<InboxItem[]>;
  getInboxStuck(nowMs?: number, thresholdMs?: number): Promise<InboxStuck>;
  markDelivered(id: string, remoteId?: string | null): Promise<boolean>;
  markAttemptFailed(id: string, errorText: string): Promise<boolean>;
  ackItem(id: string): Promise<boolean>;
  retireStuckInboxItems(options?: { ttlHours?: number; nowMs?: number; dryRun?: boolean }): Promise<{ retired: number; eventsClosed: number; dryRun: boolean; cutoffIso: string; ids: string[] }>;
  countStalledInbox(cutoffIso: string): Promise<number>;
  countStalledDeliverableInbox(cutoffIso: string): Promise<number>;
  drainHealthOnlyGithubInbox(): Promise<number | null>;
  skipNonHealthPendingAlertEvents(nowIso?: string): Promise<number>;
  takeVoiceSlot(nowMs: number): Promise<boolean>;
  latestAlertEvent(sourceKey: string): Promise<{ eventId: string; createdAt: string } | null>;
  recordAlertEvent(ev: import("./alertEvents").AlertEventInput, opts?: { suppressRepeatOpen?: boolean; refreshOpenDetail?: boolean }): Promise<{ inserted: boolean }>;
  pruneAlertEvents(olderThanIso: string): Promise<void>;
  listPendingAlertEvents(afterSeq?: number, limit?: number): Promise<Array<import("./alertEvents").AlertEventInput & { seq: number; attempts: number }>>;
  finishAlertEvent(eventId: string, status: "done" | "unmatched"): Promise<void>;
  failAlertEvent(eventId: string, errorText: string): Promise<void>;
  stuckAlerts(toIso: string): Promise<Array<{ seq: number; sourceKey: string; told: boolean; sourceToldAt: number | null }>>;
  markStuckAlertsTold(seqs: number[], sources: string[], nowMs: number): Promise<StuckAlertsTold>;
  restoreStuckAlertsTold(before: StuckAlertsTold): Promise<void>;
  claimCreateRetry(sourceKey: string, intentId: string): Promise<boolean>;
  queueTelegramRetry(text: string): Promise<boolean>;
  requeueTelegramRetries(texts: string[]): Promise<void>;
  takeTelegramRetries(): Promise<{ texts: string[]; dropped: number }>;
  tunnelOutage(id: string, nowMs?: number): Promise<"down" | "degraded" | null>;
  noteTunnelOutage(id: string, status: "down" | "degraded" | null, nowMs?: number): Promise<void>;
  holdTunnelNotice(id: string, status: "down" | "degraded", text: string, nowMs?: number): Promise<void>;
  dropTunnelNotice(id: string): Promise<string | null>;
  takeDueTunnelNotices(nowMs?: number): Promise<Array<{ id: string; status: "down" | "degraded"; text: string; token: string }>>;
  finishTunnelNotice(id: string, status: "down" | "degraded", token: string, nowMs?: number): Promise<void>;
  claimCheckFailure(sourceKey: string, sender: string, nowMs?: number, pair?: CheckPair): Promise<boolean | "same">;
  finishCheckFailure(sourceKey: string, sender: string, told: boolean, nowMs?: number): Promise<void>;
  clearCheckFailure(sourceKey: string, pair?: CheckPair): Promise<void>;
  alertEventCounts(): Promise<{ pending: number; unmatched: number; legacyUnreconciled: number }>;
  earliestPendingAlertEvent(sourceKey: string): Promise<(import("./alertEvents").AlertEventInput & { seq: number; attempts: number; createdAt: string }) | null>;
  listPendingSourceHeads(limit?: number, excludeSources?: string[], healthOnly?: boolean): Promise<Array<import("./alertEvents").AlertEventInput & { seq: number; attempts: number }>>;
  ackConfirmedAlertInbox(): Promise<void>;
  renewAlertSource(sourceKey: string, token: string, ttlMs: number): Promise<boolean>;
  acquireAlertSource(sourceKey: string, token: string, ttlMs: number, nowMs?: number): Promise<import("./state").AlertSourceRow | null>;
  saveAlertSource(sourceKey: string, token: string, patch: Partial<Omit<import("./state").AlertSourceRow, "sourceKey">>): Promise<boolean>;
  releaseAlertSource(sourceKey: string, token: string): Promise<void>;
  getAlertSource(sourceKey: string): Promise<import("./state").AlertSourceRow | null>;
  clearedAlertTasks(clearedBy: string, limit: number): Promise<Array<{ sourceKey: string; issueId: string; intentId: string | null; clearedAt: string }>>;
  listClearedSources(limit: number): Promise<string[]>;
  drainExpiredInboxItems?(options?: {
    ttlHours?: number;
    limit?: number;
    nowMs?: number;
    dryRun?: boolean;
  }): Promise<{
    checked: number;
    drained: number;
    protected: number;
    dryRun: boolean;
    cutoffIso: string;
  }>;
  updateMonitorResult(res: ProbeResult, opts?: { quiet?: boolean; lookOnly?: boolean }): Promise<{
    row: MonitorRow;
    transition: "down_alert" | "recovered_alert" | "none";
  }>;
  getMonitorSnapshot(): Promise<MonitorRow[]>;
  recordWebhook(ev: WebhookEventRecord): Promise<void>;
  hasWebhookEvent?(id: string): Promise<boolean>;
  getGithubWorkflowEffectSummary?(id: string): Promise<Record<GithubWorkflowEffect, GithubWorkflowEffectStatus | null>>;
  getRecentWebhooks(limit?: number): Promise<WebhookEventRecord[]>;
  recordBackupSnapshot(meta: BackupSnapshotMeta): Promise<BackupSnapshotMeta>;
  listBackupSnapshots(limit?: number): Promise<BackupSnapshotMeta[]>;
  listAllBackupSnapshots?(): Promise<BackupSnapshotMeta[]>;
  getBackupSnapshot(id: string): Promise<BackupSnapshotMeta | null>;
  deleteBackupSnapshot(id: string): Promise<boolean>;
  recordEmailEvent(ev: EmailEventRow): Promise<void>;
  listEmailEvents(limit?: number): Promise<EmailEventRow[]>;
  getInboxCounts?(): Promise<{
    byStatus: Record<string, number>;
    byTarget: Record<string, Record<string, number>>;
    queuedWithFailedAttempts: number;
    oldestQueuedAt: string | null;
    total: number;
  }>;
  getSummary(): Promise<{
    inboxQueued: number;
    inboxDelivered: number;
    inboxAcked: number;
    inboxExpired?: number;
    inboxExpiredRecent?: number;
    monitors: MonitorRow[];
    recentWebhooks: WebhookEventRecord[];
    recentEmails: EmailEventRow[];
    backupCount: number;
  }>;
}

export interface WatcherSnapshotRow {
  id: string;
  name: string;
  url: string;
  last_checked_at: string | null;
  last_changed_at: string | null;
  content_sha256: string | null;
  last_status: number | null;
  last_error: string | null;
  snippet: string | null;
}

export interface ShareLinkRow {
  token: string;
  r2_key: string;
  filename: string;
  content_type: string;
  size_bytes: number;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
  downloads: number;
}

export interface TriageResult {
  urgency: "low" | "normal" | "high" | "critical";
  summary: string;
  model: string;
}

export interface PublicRagSearchBinding {
  search(params: {
    query: string;
    ai_search_options?: {
      cache?: { enabled?: boolean };
      retrieval?: {
        max_num_results?: number;
        match_threshold?: number;
        return_on_failure?: boolean;
      };
    };
  }): Promise<Record<string, unknown>>;
  chatCompletions(params: {
    messages: Array<{ role: string; content: string }>;
    ai_search_options?: {
      retrieval?: {
        max_num_results?: number;
        match_threshold?: number;
        return_on_failure?: boolean;
      };
    };
  }): Promise<Record<string, unknown>>;
  info(): Promise<{ paused?: boolean } & Record<string, unknown>>;
  stats(): Promise<{ completed?: number; running?: number } & Record<string, unknown>>;
}

/** josh-mcp-gateway's HubReads entrypoint. Replies are untrusted shapes: hubLiveReads.ts checks every field. */
export interface GatewayReads {
  /** Screened public titles for the scheduled library check. No private search or excerpts. */
  searchPublicCanary?(args: { query: string }): Promise<unknown>;
  /** Public library passages found here, with everything the gateway hides taken out. Each comes back by its place in the list. */
  checkPublicPassages?(args: { passages: unknown[] }): Promise<unknown>;
  /** `mainOnly`: each account's own main calendar alone. A gateway that honours it says so in its reply. */
  calendars(args: { start: string; days: number; mainOnly?: boolean }): Promise<unknown>;
  todos(): Promise<unknown>;
  /** Adds one to-do and can do nothing else. Absent until Josh has given that sign-in. `sent: false` means it certainly was not added. */
  addTodo?(args: { text: string; plain?: boolean }): Promise<unknown>;
  /** Ticks off, un-ticks or moves one to-do, with that same sign-in. It can't delete. `due` and `due_at` are what the page was showing. */
  changeTodo?(args: { op: "done" | "reopen" | "move"; id: string; due?: string | null; due_at?: string | null; date?: string | null; time?: string }): Promise<unknown>;
  mail(): Promise<unknown>;
  /** Done, Archive, Flag or Undo on one personal message (src/hubMailActions.ts). Never sends or deletes. */
  mailAction?(args: { action: string; account: string; id: string; undo?: string }): Promise<unknown>;
  /** Which of the owner's sign-ins work right now: states only. Absent until the gateway that has it is live. */
  connections?(): Promise<unknown>;
  /** The private library, by title. For the signed-in owner page alone: an agent's key must never reach it. */
  searchLibrary(args: { query: string }): Promise<unknown>;
  searchMail(args: { query: string }): Promise<unknown>;
  /** Drive by file name, in the agents' folder and the top of My Drive. Absent until the gateway that has it is live. */
  searchDrive?(args: { query: string }): Promise<unknown>;
}

export interface Env {
  CLOUD_RULES_CANARY_HOST?: string;
  /** Git commit and commit time of the checkout this worker was deployed from (set at deploy time; optional). */
  HUB_BUILD_COMMIT?: string;
  HUB_BUILD_COMMIT_AT?: string;
  HUB_STATE: DurableObjectNamespace & {
    idFromName(name: string): DurableObjectId;
    get(id: DurableObjectId): DurableObjectStub & EdgeHubStateRpc;
  };
  EDGE_WORKFLOW: Workflow<JobPayload>;
  INTAKE_QUEUE: Queue<IntakeMessage>;
  BROWSER: BrowserRunBinding;
  BACKUPS_KV?: KVNamespace;
  OAUTH_KV?: KVNamespace;
  BACKUPS_R2?: R2Bucket;
  /** Read-only use: list nightly Paperclip VM dumps for the missed-backup alarm. */
  PAPERCLIP_BACKUPS_R2?: R2Bucket;
  PAPERCLIP_RUNTIME_PULSE?: string;
  /** "false" | "0" | "off" silences Switchboard watchdog panel warnings when intentionally stopped. Unset = expected running. */
  SWITCHBOARD_EXPECT_RUNNING?: string;
  /** "off" restores the single 6 h silent rule for every agent (Q44 off-switch). */
  HEALTH_AGENT_TIERS?: string;
  OPS_DB?: D1Database;
  AI?: Ai;
  PUBLIC_RAG_SEARCH?: PublicRagSearchBinding;
  /** Active library index version. `library:corrected:v1` lifts hides only when its `version` matches this exact value. */
  LIBRARY_INDEX_VERSION?: string;
  /** "off" makes /rag show library passages only, with no written answer. Unset = on. */
  RAG_WRITTEN_ANSWERS?: string;
  PAPERCLIP_SERVICE?: Fetcher;
  TAIL_MONITOR?: Fetcher;
  EDGE_HUB_TOKEN: string;
  APPROVAL_PUBLIC_KEYS?: string;
  /** Optional secret JSON mapping exact target -> SHA-256 hex of a dedicated recipient key. */
  APPROVAL_CLAIM_KEYS?: string;
  /** Optional second accepted bearer during a token rotation grace window. Unset = current behaviour. */
  EDGE_HUB_TOKEN_NEXT?: string;
  /** Optional secret: JSON {"<search profile>":"<bearer>"}. Only hermes-cloud-search, openclaw-search, dot-search, grok-search, and antigravity-cloud-search; each bearer works only for search_everywhere on /mcp. Never hardcode values in cloudflare.config.ts (declared as bindings.secret() reference only). */
  EDGE_CLIENT_TOKENS?: string;
  // Optional secrets for search_everywhere's direct routes while the PC is off. Unset = that source is "not configured".
  /** Notion internal connection, "Read content" only; it sees only the pages shared with it. */
  NOTION_SEARCH_TOKEN?: string;
  /** Google service account key (JSON) with Viewer on the AI-Agent-Storage folder only; used with drive.metadata.readonly. */
  DRIVE_SEARCH_SA_KEY?: string;
  /** Optional secret: JSON {"<agent>":"<lowercase hex sha256 of that consumer's key>"}. Keys work only for POST /api/checkin for their own agent. Never hardcode values in cloudflare.config.ts (declared as bindings.secret() reference only). */
  HUB_CHECKIN_KEYS?: string;
  /** Same shape as HUB_CHECKIN_KEYS, honoured only for live reports (src/liveTracker.ts). */
  HUB_RECEIPT_KEYS?: string;
  /** Optional secret, same shape as HUB_CHECKIN_KEYS. Keys work only for GET /api/agent/ask (read-only "ask the hub"). Never hardcode values in cloudflare.config.ts (declared as bindings.secret() reference only). */
  HUB_ASK_KEYS?: string;
  /** Voice-only keys for POST /api/voice-note (src/checkinKeys.ts), same shape as HUB_CHECKIN_KEYS. */
  HUB_VOICE_KEYS?: string;
  /** Optional secret, same shape. Keys read the brief and open incidents and press the emergency stop, nothing else. Never hardcode values in cloudflare.config.ts (declared as bindings.secret() reference only). */
  HUB_TEXT_KEYS?: string;
  /** Optional secret, same shape as HUB_CHECKIN_KEYS. Read-only keys bound to antigravity-cloud / antigravity-cloud-search / dot-search for GET /api/{status,brief,incidents,estop,capabilities} and POST /mcp (read-only hub tools, own-agent edge_checkin, search_everywhere). Never hardcode values in cloudflare.config.ts (declared as bindings.secret() reference only). */
  HUB_READ_KEYS?: string;
  /** "on" = the hub closes its own outage tickets once the fault stays clear (src/alertBridge.ts). */
  HUB_ALERT_AUTOCLOSE?: string;
  /** Switch: exactly "true" enables the dashboard buttons that create a Paperclip task (POST /hub-api/action). Default off. */
  HUB_ACTIONS_ENABLED?: string;
  WEBHOOK_SECRET: string;
  CF_WEBHOOK_AUTH_SECRET?: string;
  EDGE_WEBHOOK_SECRET?: string;
  SS_CF_WEBHOOK_AUTH_SECRET?: SecretsStoreSecret;
  TELEGRAM_BOT_TOKEN: string;
  PAPERCLIP_API_KEY: string;
  PAPERCLIP_COMPANY_ID: string;
  /** Non-secret id of the Paperclip issue (JOSA-770) that holds the daily spend-meter documents. */
  PAPERCLIP_SPEND_HUB_ISSUE_ID?: string;
  /** Non-secret JSON of weekly warning budgets per agent, e.g. {"default":{"tokens":10000000,"usd":5}}. */
  AGENT_WEEKLY_WARN?: string;
  /** Optional ISO time: per-agent cost reports before it are left out of the hub's 7-day tile (bad-data floor). */
  AGENT_USAGE_SINCE?: string;
  PAPERCLIP_FEED_READ_KEY?: string;
  CF_ACCESS_CLIENT_ID?: string;
  CF_ACCESS_CLIENT_SECRET?: string;
  MAIL_MCP_TOKEN?: string;
  /** Optional hub-only bearer for the clinical-rag `/mcp` tools/list real-action check. Unset = target not added. */
  CLINICAL_RAG_TOKEN?: string;
  /** Private binding to the gateway's read-only calendars, tasks and mail headings. Unset = those read unavailable. */
  GATEWAY_READS?: GatewayReads;
  /** Optional hub-only bearer for the zotero-mcp `/mcp` tools/list real-action check. Unset = target not added. */
  ZOTERO_MCP_TOKEN?: string;
  /** Optional Healthchecks.io ping URL (https://hc-ping.com/...) for the outside watch. Unset = do nothing. */
  HEALTHCHECKS_HUB_PING_URL?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  SS_EDGE_HUB_TOKEN?: SecretsStoreSecret;
  SS_WEBHOOK_SECRET?: SecretsStoreSecret;
  SS_TELEGRAM_BOT_TOKEN?: SecretsStoreSecret;
  SS_TELEGRAM_APPROVAL_BOT_TOKEN?: SecretsStoreSecret;
  SS_PAPERCLIP_API_KEY?: SecretsStoreSecret;
  SS_CF_ACCESS_CLIENT_ID?: SecretsStoreSecret;
  SS_CF_ACCESS_CLIENT_SECRET?: SecretsStoreSecret;
  SS_MAIL_MCP_TOKEN?: SecretsStoreSecret;
  SS_TELEGRAM_WEBHOOK_SECRET?: SecretsStoreSecret;
  TELEGRAM_CHAT_ID: string;
  TELEGRAM_APPROVAL_CHAT_ID?: string;
  /** "true" queues non-failure GitHub notices in the inbox again. Unset/anything else = webhook log only. */
  GITHUB_NOTICES_TO_INBOX?: string;
  RECOVERY_QUEUE?: Pick<Queue, "metrics">;
  /** "health-only" creates cloud incidents, "true" runs the full bridge. Unset = dry-run. */
  ALERTS_TO_PAPERCLIP?: string;
  /** Optional dedicated Paperclip key for the alert bridge (falls back to PAPERCLIP_API_KEY). Not set by this PR. */
  PAPERCLIP_ALERTS_API_KEY?: string;
  PAPERCLIP_PUBLIC_URL: string;
  /**
   * Read-only GitHub token for the hub rules fingerprint pull (JOSA-942). Held on Cloudflare only, NOT a GitHub secret.
   * Needs josh's yes to create. Unset = the rules check shows "Waiting for source".
   */
  GITHUB_RULES_READ_TOKEN?: string;
  SS_GITHUB_RULES_READ_TOKEN?: SecretsStoreSecret;
  /** Optional read-only GitHub token for the hub Ledger view (agent-estate `ledger` branch). Falls back to the rules read token; none = unauthenticated. */
  GITHUB_LEDGER_READ_TOKEN?: string;
  SS_GITHUB_LEDGER_READ_TOKEN?: SecretsStoreSecret;
  OPENCLAW_PUBLIC_URL: string;
  MAIL_MCP_URL?: string;
  HUB_REGISTRY_CHECKS?: string;
  CLINICAL_RAG_URL?: string;
  ZOTERO_MCP_URL?: string;
  WARD_FLOW_URL?: string;
  COMMUNICATION_URL?: string;
  HERMES_AGENT_HEALTH_URL?: string;
  /** Optional health URLs for core Cloudflare Workers (inactive until configured). */
  MCP_GATEWAY_HEALTH_URL?: string;
  TELEGRAM_BOTS_HEALTH_URL?: string;
  APPROVAL_NOTARY_HEALTH_URL?: string;
  MCP_BROKER_HEALTH_URL?: string;
  MCP_COMMS_HEALTH_URL?: string;
  MCP_CONTROL_HEALTH_URL?: string;
  MCP_PORTAL_HEALTH_URL?: string;
  /** Optional public HTTPS URL for the daily zero-cost page-fetch probe (defaults to https://psychiatry.tools). */
  PAGE_FETCH_PROBE_URL?: string;
  GROK_BOX_ROUTE_URL?: string;
  ENABLE_READONLY_PC_CMD?: string;
  ENABLE_GROK_BOX_ROUTE?: string;
  GITHUB_WEBHOOK_TOKEN?: string;
  SS_GITHUB_WEBHOOK_TOKEN?: SecretsStoreSecret;
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD?: string;
  /** Audience of the hub hostname's own owner-only Access app. Unset = hub uses ACCESS_AUD + Bearer fallback. */
  HUB_ACCESS_AUD?: string;
  AI_GATEWAY_ID: string;
  CF_ACCOUNT_ID: string;
}

/** Counts and timestamps only (never bodies, titles or ids) describing stuck inbox work. */
export interface InboxStuckBreakdown {
  paperclip: number;
  pc_mail_cmd: number;
  alert_events_pending: number;
  alert_sources: Array<{ source: string; count: number; oldest_created_at: string; codes: string[] }>;
}
export interface InboxStuck {
  count: number;
  oldestAgeMs: number | null;
  breakdown: InboxStuckBreakdown;
}
