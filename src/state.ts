import { DurableObject } from "cloudflare:workers";
import type {
  BackupSnapshotMeta,
  EdgeHubStateRpc,
  EmailEventRow,
  Env,
  GithubWorkflowEffect,
  GithubWorkflowEffectStatus,
  InboxItem,
  InboxStuck,
  IntakeMessage,
  MonitorRow,
  PaperclipReadSource,
  ProbeResult,
  StuckAlertsTold,
  WebhookEventRecord,
  CheckPair,
} from "./types";
import { matchesClinicalPolicy, redactSecrets, validatePcMailCommand } from "./security";
import { isRetiredMonitorTarget, observedMonitorStatus } from "./monitorStatus";
import { failuresBeforeAlert } from "./pcLink";
import { sendDueTunnelNotices, TUNNEL_HOLD_MS } from "./tunnelHold";
import { buildExpiredInboxAlert, buildLegacyGithubAlertEvent, buildMonitorAlertEvent, buildStalledInboxAlert, INBOX_STALLED_MINUTES, isHealthOnly, type AlertEventInput } from "./alertEvents";
import { fetchExpectedRulesManifest, RulesManifestRejectedError } from "./rulesCheckin";
import { readRulesToken } from "./hubRules";

const RULES_MANIFEST_CACHE = "rules-manifest";
const RULES_MANIFEST_TTL_MS = 10 * 60_000;
const RULES_MANIFEST_STALE_MS = 60 * 60_000;
const LAST_STOP = "estop-last-stop";
const VOICE_SLOTS = "voice_slots";
/** Well past the minute or so that KV may keep serving an older emergency stop state in another location. */
const STUCK_TOLD = "stuck-alerts-told";
const TELEGRAM_RETRY = "telegram-retry";
const TELEGRAM_RETRY_MAX = 20;
const TUNNEL_OUTAGE_MS = 6 * 3_600_000;
const TUNNELS_HELD = "tunnels-held";
const TUNNEL_RETRY_MS = 60_000;
type HeldTunnels = Record<string, { status: "down" | "degraded"; text: string; due: number; token: string }>;
const CHECK_FAILURE_TOLD_MS = 24 * 3_600_000;
const CHECK_FAILURE_SENDING_MS = 2 * 60_000;
/** Recent first notices by GitHub run, so a workflow and the job inside it are told once. One short list, pruned on each write. */
const CHECK_SENDS = "check-failure-sends";
const CHECK_SENDS_MAX = 200;
type CheckSend = CheckPair & { at: number; sender: string; told: boolean; also: string[]; job?: string };
const RECENT_STOP_MS = 5 * 60_000;

/** Titles the webhook producer gives queued GitHub failure and security notices (`[github] <event>.<detail> on <repo>`). */
const LEGACY_GITHUB_ALERT_TITLE_SQL = [
  "workflow_run.", "check_run.", "check_suite.", "dependabot_alert", "code_scanning_alert", "secret_scanning_alert",
].map((p) => `substr(i.title, 1, ${"[github] ".length + p.length}) = '[github] ${p}'`).join(" OR ");
const UNCONFIRMED_GITHUB_NOTIFICATION_SQL = `EXISTS (
  SELECT 1 FROM github_workflow_effects e WHERE e.id = inbox_items.id
    AND e.effect = 'telegram' AND e.status IN ('pending', 'sending', 'uncertain')
)`;
const ACCEPTED_GITHUB_WEBHOOK_SQL = `EXISTS (
  SELECT 1 FROM webhook_events w WHERE w.id = inbox_items.id AND w.source = 'github' AND w.accepted = 1
    AND w.reason IN ('queued', 'workflow_completion')
)`;
const RETIRE_MIN_TTL_HOURS = 48;
const RETIRE_MAX_TTL_HOURS = 24 * 365;
const UNATTEMPTED_GITHUB_INBOX_SQL = "status = 'queued' AND target = 'inbox' AND source = 'github' AND attempts = 0";

export interface AlertSourceRow {
  sourceKey: string;
  /** "cleared": the fault is over but its task may still be open; Paperclip's own sweeper closes it. */
  state: "closed" | "creating" | "open" | "cleared";
  issueId: string | null;
  identifier: string | null;
  intentId: string | null;
  count: number;
  openedAt: string | null;
  lastAt: string | null;
}

function toSourceRow(r: Record<string, SqlStorageValue>): AlertSourceRow {
  return {
    sourceKey: String(r.source_key), state: (r.state as AlertSourceRow["state"]) || "closed",
    issueId: (r.issue_id as string | null) ?? null, identifier: (r.identifier as string | null) ?? null,
    intentId: (r.intent_id as string | null) ?? null, count: Number(r.count ?? 0),
    openedAt: (r.opened_at as string | null) ?? null, lastAt: (r.last_at as string | null) ?? null,
  };
}

export class EdgeHubState extends DurableObject<Env> implements EdgeHubStateRpc {
  private rulesManifestRead?: Promise<string | null>;

  /** KV can serve an old stop state for a minute; this object can't. It remembers which stop is the newest, and the latest end
   * (null = no end) of the stops pressed in the last few minutes, which it returns: a shorter stop must not replace a longer one. */
  async noteStop(tag: string, until: number | null = null): Promise<number | null> {
    const last = await this.ctx.storage.get<{ tag: string; at: number; until?: number | null }>(LAST_STOP);
    const standing = last && Date.now() - last.at < RECENT_STOP_MS ? (last.until ?? null) : until;
    const longest = until === null || standing === null ? null : Math.max(until, standing);
    await this.ctx.storage.put(LAST_STOP, { tag, at: Date.now(), until: longest });
    return longest;
  }

  /** The newest stop's tag if it was pressed in the last few minutes and hasn't been lifted, else null. */
  async recentStop(): Promise<string | null> {
    const last = await this.ctx.storage.get<{ tag: string; at: number }>(LAST_STOP);
    return last && Date.now() - last.at < RECENT_STOP_MS ? last.tag : null;
  }

  /** Forgets a stop once it is lifted. A newer stop is kept. */
  async forgetStop(tag: string): Promise<void> {
    const last = await this.ctx.storage.get<{ tag: string }>(LAST_STOP);
    if (last?.tag === tag) await this.ctx.storage.delete(LAST_STOP);
  }

  async paperclipKeyRejected(source: PaperclipReadSource): Promise<boolean> {
    return this.ctx.storage.sql.exec(
      "SELECT 1 FROM paperclip_auth WHERE source = ? AND rejected = 1", source,
    ).toArray().length > 0;
  }

  /** Claim one alert across all readers until the rejected sources confirm recovery. */
  async recordPaperclipAuth(source: PaperclipReadSource, rejected: boolean, startedAt: number): Promise<boolean> {
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const alreadyRejected = sql.exec("SELECT 1 FROM paperclip_auth WHERE rejected = 1 LIMIT 1").toArray().length > 0;
      const updated = sql.exec(
        `INSERT INTO paperclip_auth (source, rejected, started_at) VALUES (?, ?, ?)
         ON CONFLICT(source) DO UPDATE SET rejected = excluded.rejected, started_at = excluded.started_at
         WHERE excluded.started_at > paperclip_auth.started_at
            OR (excluded.started_at = paperclip_auth.started_at AND excluded.rejected > paperclip_auth.rejected)
         RETURNING source`,
        source, Number(rejected), startedAt,
      ).toArray();
      return rejected && !alreadyRejected && updated.length > 0;
    });
  }

  async getExpectedRulesManifest(): Promise<string | null> {
    if (this.rulesManifestRead) return this.rulesManifestRead;
    this.rulesManifestRead = this.refreshExpectedRulesManifest();
    try {
      return await this.rulesManifestRead;
    } finally {
      this.rulesManifestRead = undefined;
    }
  }

  private async refreshExpectedRulesManifest(): Promise<string | null> {
    const cached = await this.ctx.storage.get<{ attemptedAt: number; goodAt?: number; manifest: string | null }>(RULES_MANIFEST_CACHE);
    const now = Date.now();
    const lastGood = (c: typeof cached) => (c?.manifest && c.goodAt !== undefined && now - c.goodAt < RULES_MANIFEST_STALE_MS ? c.manifest : null);
    if (cached && now - cached.attemptedAt < RULES_MANIFEST_TTL_MS) return lastGood(cached);
    // Persist the attempt before fetching so restarts and upstream failures still respect the quota.
    await this.ctx.storage.put(RULES_MANIFEST_CACHE, { ...cached, attemptedAt: now, manifest: cached?.manifest ?? null });
    try {
      const manifest = await fetchExpectedRulesManifest(await readRulesToken(this.env));
      // A definitive non-success clears the last good value; only transient errors fall back to it.
      await this.ctx.storage.put(RULES_MANIFEST_CACHE, { attemptedAt: now, goodAt: now, manifest });
      return manifest;
    } catch (err) {
      // A rejected credential is definitive: drop the last good value so a stale manifest is never served as fresh.
      if (err instanceof RulesManifestRejectedError) {
        await this.ctx.storage.put(RULES_MANIFEST_CACHE, { attemptedAt: now, manifest: null });
        return null;
      }
      return lastGood(cached);
    }
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS paperclip_auth (
          source TEXT PRIMARY KEY,
          rejected INTEGER NOT NULL,
          started_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS inbox_items (
          id TEXT PRIMARY KEY,
          created_at TEXT NOT NULL,
          source TEXT NOT NULL,
          title TEXT NOT NULL,
          body TEXT NOT NULL,
          priority TEXT NOT NULL DEFAULT 'normal',
          target TEXT NOT NULL DEFAULT 'inbox',
          status TEXT NOT NULL DEFAULT 'queued',
          attempts INTEGER NOT NULL DEFAULT 0,
          last_error TEXT,
          delivered_at TEXT,
          remote_id TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_inbox_status ON inbox_items (status, created_at);
        CREATE TABLE IF NOT EXISTS inbox_expiry_drain (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          drained INTEGER NOT NULL,
          at_ms INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS monitor_state (
          target TEXT PRIMARY KEY,
          url TEXT NOT NULL,
          last_ok INTEGER NOT NULL DEFAULT 1,
          last_code INTEGER NOT NULL DEFAULT 0,
          last_latency_ms INTEGER NOT NULL DEFAULT 0,
          consecutive_failures INTEGER NOT NULL DEFAULT 0,
          alerted_down INTEGER NOT NULL DEFAULT 0,
          last_checked_at TEXT NOT NULL,
          last_error TEXT
        );

        CREATE TABLE IF NOT EXISTS webhook_events (
          id TEXT PRIMARY KEY,
          received_at TEXT NOT NULL,
          source TEXT NOT NULL,
          event_type TEXT NOT NULL,
          accepted INTEGER NOT NULL,
          reason TEXT NOT NULL,
          summary TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_webhooks_time ON webhook_events (received_at);

        CREATE TABLE IF NOT EXISTS github_workflow_effects (
          id TEXT NOT NULL,
          effect TEXT NOT NULL,
          status TEXT NOT NULL,
          token TEXT,
          queue_lease_until INTEGER,
          message_json TEXT,
          updated_at_ms INTEGER NOT NULL,
          plan_started INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (id, effect)
        );

        CREATE TABLE IF NOT EXISTS alert_events (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          event_id TEXT NOT NULL UNIQUE,
          source_key TEXT NOT NULL,
          op TEXT NOT NULL,
          kind TEXT NOT NULL,
          title TEXT NOT NULL,
          detail TEXT NOT NULL,
          priority TEXT NOT NULL,
          inbox_item_id TEXT,
          created_at TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          attempts INTEGER NOT NULL DEFAULT 0,
          last_error TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_alert_events_status ON alert_events (status, seq);
        CREATE INDEX IF NOT EXISTS idx_alert_events_source_seq ON alert_events (source_key, seq);

        CREATE TABLE IF NOT EXISTS legacy_cutover (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS legacy_unreconciled (
          inbox_item_id TEXT PRIMARY KEY,
          recorded_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS alert_sources (
          source_key TEXT PRIMARY KEY,
          state TEXT NOT NULL DEFAULT 'closed',
          issue_id TEXT,
          identifier TEXT,
          intent_id TEXT,
          count INTEGER NOT NULL DEFAULT 0,
          opened_at TEXT,
          last_at TEXT,
          lease_token TEXT,
          lease_until INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS backup_snapshots (
          id TEXT PRIMARY KEY,
          label TEXT NOT NULL,
          created_at TEXT NOT NULL,
          size_bytes INTEGER NOT NULL,
          sha256 TEXT NOT NULL,
          storage_backend TEXT NOT NULL,
          key_version TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_backups_time ON backup_snapshots (created_at);

        CREATE TABLE IF NOT EXISTS email_events (
          id TEXT PRIMARY KEY,
          received_at TEXT NOT NULL,
          from_addr TEXT NOT NULL,
          to_addr TEXT NOT NULL,
          subject TEXT NOT NULL,
          accepted INTEGER NOT NULL,
          reason TEXT NOT NULL,
          summary TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_emails_time ON email_events (received_at);
      `);
      this.migrateLegacyAlerts();
    });
  }

  async enqueueItem(
    input: Partial<InboxItem> & { id: string; source: string; title: string; body: string },
  ): Promise<InboxItem> {
    const now = new Date().toISOString();
    const target =
      input.target === "paperclip" || input.target === "pc-mail-cmd" ? input.target : "inbox";
    let safeTitle = redactSecrets(input.title).slice(0, 200);
    let safeBody = redactSecrets(input.body).slice(0, 4000);
    if (target === "pc-mail-cmd") {
      if (matchesClinicalPolicy(`${input.title}\n${input.body}`)) {
        throw new Error("Blocked by WA Health / clinical privacy policy");
      }
      let parsedBody: unknown;
      try {
        parsedBody = JSON.parse(input.body);
      } catch {
        throw new Error("pc-mail-cmd body must be valid JSON");
      }
      const cmd = validatePcMailCommand(parsedBody);
      safeBody = JSON.stringify(cmd);
      safeTitle = `pc-cmd: ${cmd.cmd}${cmd.ref ? ` ${cmd.ref}` : ""}${cmd.when ? ` (${cmd.when})` : ""}`.slice(0, 200);
    }
    const item: InboxItem = {
      id: input.id,
      created_at: now,
      source: input.source.slice(0, 64),
      title: safeTitle,
      body: safeBody,
      priority: input.priority || "normal",
      target,
      status: "queued",
      attempts: 0,
      last_error: null,
      delivered_at: null,
      remote_id: null,
    };
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO inbox_items (id, created_at, source, title, body, priority, target, status, attempts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      item.id,
      item.created_at,
      item.source,
      item.title,
      item.body,
      item.priority,
      item.target,
      item.status,
      item.attempts,
    );
    const rows = this.ctx.storage.sql
      .exec<Record<string, SqlStorageValue>>("SELECT * FROM inbox_items WHERE id = ?", item.id)
      .toArray();
    return (rows[0] as unknown as InboxItem) || item;
  }

  async listItems(status?: string, limit = 25): Promise<InboxItem[]> {
    const capped = Math.max(1, Math.min(100, limit));
    if (status && status !== "all") {
      return this.ctx.storage.sql
        .exec<Record<string, SqlStorageValue>>(
          "SELECT * FROM inbox_items WHERE status = ? ORDER BY created_at DESC LIMIT ?",
          status,
          capped,
        )
        .toArray() as unknown as InboxItem[];
    }
    return this.ctx.storage.sql
      .exec<Record<string, SqlStorageValue>>("SELECT * FROM inbox_items ORDER BY created_at DESC LIMIT ?", capped)
      .toArray() as unknown as InboxItem[];
  }

  /**
   * Queued items for one delivery target, for the cron flush. Fewest failed attempts first, then oldest first, so
   * neither newer items of other targets nor repeatedly failing (poison) items can crowd an older item out of the batch.
   */
  async listQueuedForDelivery(target: string, limit = 25): Promise<InboxItem[]> {
    const capped = Math.max(1, Math.min(100, limit));
    return this.ctx.storage.sql
      .exec<Record<string, SqlStorageValue>>(
        "SELECT * FROM inbox_items WHERE status = 'queued' AND target = ? ORDER BY attempts ASC, created_at ASC LIMIT ?",
        target,
        capped,
      )
      .toArray() as unknown as InboxItem[];
  }

  /** Counts and age only (no contents): deliverable items and alert events still pending after `thresholdMs`. */
  async getInboxStuck(nowMs = Date.now(), thresholdMs = 3600_000): Promise<InboxStuck> {
    const cutoff = new Date(nowMs - thresholdMs).toISOString();
    const sql = this.ctx.storage.sql;
    const items = sql
      .exec<{ target: string; c: number; t: string | null }>(
        "SELECT target, COUNT(*) AS c, MIN(created_at) AS t FROM inbox_items WHERE status = 'queued' AND target IN ('paperclip','pc-mail-cmd') AND created_at < ? GROUP BY target",
        cutoff,
      )
      .toArray();
    const alerts = sql
      .exec<{ k: string | null; c: number; t: string | null; e: string | null }>(
        "SELECT CASE WHEN INSTR(source_key, ':') > 0 THEN SUBSTR(source_key, 1, INSTR(source_key, ':') - 1) ELSE source_key END AS k, COUNT(*) AS c, MIN(created_at) AS t, GROUP_CONCAT(DISTINCT last_error) AS e FROM alert_events WHERE status = 'pending' AND created_at < ? GROUP BY k ORDER BY c DESC, k ASC",
        cutoff,
      )
      .toArray();
    const itemCount = (target: string) => Number(items.find((r) => r.target === target)?.c ?? 0);
    const alertSources = alerts.map((r) => ({
      // Prefix only, restricted to a safe charset so no stray content can leak through a malformed key.
      source: (String(r.k ?? "").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 40)) || "unknown",
      count: Number(r.c ?? 0),
      oldest_created_at: String(r.t ?? ""),
      // The bridge's own fixed codes only; anything else stays out.
      codes: String(r.e ?? "").split(",").flatMap((e) => /^alert_bridge_([a-z0-9_]{1,40})$/.exec(e)?.[1] ?? []).sort(),
    }));
    const alertTotal = alertSources.reduce((n, r) => n + r.count, 0);
    const paperclip = itemCount("paperclip");
    const pcMail = itemCount("pc-mail-cmd");
    const times = [...items.map((r) => r.t), ...alerts.map((r) => r.t)]
      .filter((t): t is string => !!t)
      .map((t) => Date.parse(t))
      .filter((n) => Number.isFinite(n));
    return {
      count: paperclip + pcMail + alertTotal,
      oldestAgeMs: times.length ? Math.max(0, nowMs - Math.min(...times)) : null,
      breakdown: { paperclip, pc_mail_cmd: pcMail, alert_events_pending: alertTotal, alert_sources: alertSources },
    };
  }

  async markDelivered(id: string, remoteId: string | null = null): Promise<boolean> {
    const now = new Date().toISOString();
    this.ctx.storage.sql.exec(
      `UPDATE inbox_items
       SET status = 'delivered', attempts = attempts + 1, delivered_at = ?, remote_id = ?, last_error = NULL
       WHERE id = ?`,
      now,
      remoteId,
      id,
    );
    const changes = this.ctx.storage.sql.exec<{ c: number }>("SELECT changes() AS c").one();
    return Number(changes.c) > 0;
  }

  async markAttemptFailed(id: string, errorText: string): Promise<boolean> {
    const safeErr = redactSecrets(errorText).slice(0, 300);
    this.ctx.storage.sql.exec(
      "UPDATE inbox_items SET attempts = attempts + 1, last_error = ? WHERE id = ?",
      safeErr,
      id,
    );
    const changes = this.ctx.storage.sql.exec<{ c: number }>("SELECT changes() AS c").one();
    return Number(changes.c) > 0;
  }

  async ackItem(id: string): Promise<boolean> {
    this.ctx.storage.sql.exec("UPDATE inbox_items SET status = 'acked' WHERE id = ?", id);
    const changes = this.ctx.storage.sql.exec<{ c: number }>("SELECT changes() AS c").one();
    return Number(changes.c) > 0;
  }

  async drainExpiredInboxItems(options: {
    ttlHours?: number;
    limit?: number;
    nowMs?: number;
    dryRun?: boolean;
  } = {}): Promise<{ checked: number; drained: number; protected: number; dryRun: boolean; cutoffIso: string }> {
    const ttlHours =
      typeof options.ttlHours === "number" && Number.isFinite(options.ttlHours) && options.ttlHours > 0
        ? options.ttlHours
        : 48;
    const limit =
      typeof options.limit === "number" && Number.isFinite(options.limit) && options.limit >= 1
        ? Math.min(1000, Math.floor(options.limit))
        : 1000;
    const nowMs =
      typeof options.nowMs === "number" && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
    const cutoffMs = nowMs - ttlHours * 3600 * 1000;
    const cutoffIso = new Date(cutoffMs).toISOString();

    const result = this.ctx.storage.transactionSync(() => {
      // Rows backing a still-pending alert event stay queued; excluded in SQL so they never consume the scan limit.
      const candidates = this.ctx.storage.sql
        .exec<{ id: string; created_at: string }>(
          `SELECT id, created_at FROM inbox_items
           WHERE status = 'queued' AND target = 'inbox' AND created_at < ?
             AND NOT EXISTS (SELECT 1 FROM alert_events e WHERE e.inbox_item_id = inbox_items.id AND e.status = 'pending')
             AND NOT EXISTS (SELECT 1 FROM legacy_unreconciled u WHERE u.inbox_item_id = inbox_items.id)
             AND NOT ${UNCONFIRMED_GITHUB_NOTIFICATION_SQL}
           ORDER BY created_at ASC
           LIMIT ?`,
          cutoffIso,
          limit,
        )
        .toArray();
      const protectedCount = Number(
        this.ctx.storage.sql
          .exec<{ c: number }>(
            `SELECT COUNT(*) AS c FROM inbox_items
             WHERE status = 'queued' AND target = 'inbox' AND created_at < ?
               AND (EXISTS (SELECT 1 FROM alert_events e WHERE e.inbox_item_id = inbox_items.id AND e.status = 'pending')
                 OR EXISTS (SELECT 1 FROM legacy_unreconciled u WHERE u.inbox_item_id = inbox_items.id)
                 OR ${UNCONFIRMED_GITHUB_NOTIFICATION_SQL})`,
            cutoffIso,
          )
          .one().c,
      );
      const expiredIds: string[] = candidates.map((r) => r.id);

      const dryRun = options.dryRun === true;
      for (const id of dryRun ? [] : expiredIds) {
        this.ctx.storage.sql.exec(
          `UPDATE inbox_items
           SET status = 'expired_ttl', last_error = COALESCE(last_error, 'expired_48h_ttl')
           WHERE id = ? AND status = 'queued' AND target = 'inbox'`,
          id,
        );
      }

      if (!dryRun) {
        this.ctx.storage.sql.exec(
          `INSERT INTO inbox_expiry_drain (id, drained, at_ms) VALUES (1, ?, ?)
           ON CONFLICT(id) DO UPDATE SET drained = excluded.drained, at_ms = excluded.at_ms`,
          expiredIds.length,
          nowMs,
        );
        // Same transaction as the drain count: a later no-op drain cannot be overtaken by an earlier open.
        this.insertAlertEventSync(
          buildExpiredInboxAlert(expiredIds.length, nowMs, isHealthOnly(this.env)),
          { suppressRepeatOpen: true, refreshOpenDetail: true },
        );
      }

      return { checked: candidates.length, drained: expiredIds.length, protected: protectedCount, dryRun, cutoffIso };
    });
    return result;
  }

  /**
   * JOSA-873: retire queued 'inbox' rows that were never attempted and are older than the TTL. Rows in
   * legacy_unreconciled (only a person releases them) and rows with an unconfirmed GitHub Telegram/Paperclip effect
   * are excluded, as in the normal drain. Pending alert events of retired rows become 'unmatched' so nothing
   * replays them. Delivered/acked rows are never touched. TTL is clamped to [48h, 1 year].
   */
  async retireStuckInboxItems(options: { ttlHours?: number; nowMs?: number; dryRun?: boolean } = {}): Promise<{
    retired: number; eventsClosed: number; dryRun: boolean; cutoffIso: string; ids: string[];
  }> {
    const ttl = typeof options.ttlHours === "number" && Number.isFinite(options.ttlHours)
      ? Math.min(RETIRE_MAX_TTL_HOURS, Math.max(RETIRE_MIN_TTL_HOURS, options.ttlHours))
      : RETIRE_MIN_TTL_HOURS;
    const nowMs = typeof options.nowMs === "number" && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
    const cutoffIso = new Date(nowMs - ttl * 3600 * 1000).toISOString();
    const dryRun = options.dryRun === true;
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const ids = sql
        .exec<{ id: string }>(
          `SELECT id FROM inbox_items WHERE status = 'queued' AND target = 'inbox' AND attempts = 0 AND created_at < ?
             AND NOT EXISTS (SELECT 1 FROM legacy_unreconciled u WHERE u.inbox_item_id = inbox_items.id)
             AND NOT ${UNCONFIRMED_GITHUB_NOTIFICATION_SQL}
           ORDER BY created_at ASC LIMIT 1000`,
          cutoffIso,
        )
        .toArray().map((r) => r.id);
      let eventsClosed = 0;
      if (!dryRun) {
        for (const id of ids) {
          sql.exec(
            `UPDATE inbox_items SET status = 'retired', last_error = 'retired_stale_josa873' WHERE id = ? AND status = 'queued'`,
            id,
          );
          sql.exec(`UPDATE alert_events SET status = 'unmatched', last_error = 'retired_stale_josa873' WHERE inbox_item_id = ? AND status = 'pending'`, id);
          eventsClosed += Number(sql.exec<{ c: number }>("SELECT changes() AS c").one().c);
        }
      }
      return { retired: ids.length, eventsClosed, dryRun, cutoffIso, ids: ids.slice(0, 50) };
    });
  }

  private countStalledInboxSync(cutoffIso: string): number {
    return Number(this.ctx.storage.sql.exec<{ c: number }>(
      "SELECT COUNT(*) AS c FROM inbox_items WHERE status = 'queued' AND attempts = 0 AND created_at < ?",
      cutoffIso,
    ).one().c);
  }

  async countStalledInbox(cutoffIso: string): Promise<number> {
    return this.countStalledInboxSync(cutoffIso);
  }

  /** Deliverable rows only: paperclip / pc-mail-cmd with zero attempts. Plain `inbox` notices have no consumer. */
  private countStalledDeliverableInboxSync(cutoffIso: string): number {
    // Mail commands wait while the PC's mail service is down: they are paused, and that service has its own alert.
    // Only a current check counts: an old failure would hide stalled commands for good.
    const mailDown = this.ctx.storage.sql
      .exec<{ last_ok: number; consecutive_failures: number; last_checked_at: string }>(
        "SELECT last_ok, consecutive_failures, last_checked_at FROM monitor_state WHERE target = 'mail-mcp'",
      ).toArray().some((m) => ["down", "degraded"].includes(observedMonitorStatus(m, Date.now())));
    return Number(this.ctx.storage.sql.exec<{ c: number }>(
      `SELECT COUNT(*) AS c FROM inbox_items WHERE status = 'queued' AND attempts = 0 AND target IN ('paperclip'${mailDown ? "" : ",'pc-mail-cmd'"}) AND created_at < ?`,
      cutoffIso,
    ).one().c);
  }

  async countStalledDeliverableInbox(cutoffIso: string): Promise<number> {
    return this.countStalledDeliverableInboxSync(cutoffIso);
  }

  /** Retain inbox and alert records. Watch the queue atomically so a concurrent drain cannot hide a stall. */
  async drainHealthOnlyGithubInbox(): Promise<number | null> {
    let auditedIds: string[] = [];
    let auditAvailable = true;
    if (this.env.OPS_DB) {
      const olderIds = this.ctx.storage.sql.exec<{ id: string }>(
        `SELECT id FROM inbox_items WHERE ${UNATTEMPTED_GITHUB_INBOX_SQL}
         AND NOT ${ACCEPTED_GITHUB_WEBHOOK_SQL} AND NOT ${UNCONFIRMED_GITHUB_NOTIFICATION_SQL}
         ORDER BY created_at ASC LIMIT 1000`,
      ).toArray().map((row) => row.id);
      if (olderIds.length) {
        // The DO keeps 100 webhook records. Check the longer-lived audit log for older inbox rows.
        try {
          const audit = await this.env.OPS_DB.prepare(
            `SELECT id FROM webhook_audit WHERE source = 'github' AND accepted = 1
             AND reason IN ('queued', 'workflow_completion')
             AND id IN (SELECT value FROM json_each(?))`,
          ).bind(JSON.stringify(olderIds)).all<{ id: string }>();
          auditAvailable = audit.success;
          if (auditAvailable) auditedIds = audit.results.map((row) => row.id);
        } catch {
          auditAvailable = false;
        }
      }
    }
    return this.ctx.storage.transactionSync(() => {
      const nowMs = Date.now();
      const cutoffIso = new Date(nowMs - INBOX_STALLED_MINUTES * 60_000).toISOString();
      this.insertAlertEventSync(buildStalledInboxAlert(this.countStalledDeliverableInboxSync(cutoffIso), nowMs, true),
        { suppressRepeatOpen: true });
      this.ctx.storage.sql.exec(
        `UPDATE inbox_items SET status = 'archived'
         WHERE ${UNATTEMPTED_GITHUB_INBOX_SQL}
           AND (${ACCEPTED_GITHUB_WEBHOOK_SQL} OR id IN (SELECT value FROM json_each(?)))
           AND NOT ${UNCONFIRMED_GITHUB_NOTIFICATION_SQL}`,
        JSON.stringify(auditedIds),
      );
      return auditAvailable ? Number(this.ctx.storage.sql.exec<{ c: number }>("SELECT changes() AS c").one().c) : null;
    });
  }

  // ---- structured alert events + per-source serialization (JOSA-653) ----

  /**
   * Durable, idempotent event insert (unique event_id). A resolve is only recorded while the source's latest
   * event is an open; `suppressRepeatOpen` additionally drops an open that repeats an already-open source.
   * `refreshOpenDetail` records that repeat when the detail changed, so a counted incident can catch up.
   */
  async recordAlertEvent(ev: AlertEventInput, opts: { suppressRepeatOpen?: boolean; refreshOpenDetail?: boolean } = {}): Promise<{ inserted: boolean }> {
    return this.ctx.storage.transactionSync(() => this.insertAlertEventSync(ev, opts));
  }

  /** Voice notes from the phone's own key: at most 20 an hour. Counted here because KV counters race. */
  async takeVoiceSlot(nowMs: number): Promise<boolean> {
    const recent = ((await this.ctx.storage.get<number[]>(VOICE_SLOTS)) ?? []).filter((t) => t > nowMs - 3600_000);
    if (recent.length >= 20) return false;
    await this.ctx.storage.put(VOICE_SLOTS, [...recent, nowMs]);
    return true;
  }

  async latestAlertEvent(sourceKey: string): Promise<{ eventId: string; createdAt: string } | null> {
    const r = this.ctx.storage.sql
      .exec<{ event_id: string; created_at: string }>("SELECT event_id, created_at FROM alert_events WHERE source_key = ? ORDER BY seq DESC LIMIT 1", sourceKey)
      .toArray()[0];
    return r ? { eventId: r.event_id, createdAt: r.created_at } : null;
  }

  private insertAlertEventSync(ev: AlertEventInput, opts: { suppressRepeatOpen?: boolean; refreshOpenDetail?: boolean } = {}): { inserted: boolean } {
    const last = this.ctx.storage.sql
      .exec<{ op: string; detail: string }>("SELECT op, detail FROM alert_events WHERE source_key = ? ORDER BY seq DESC LIMIT 1", ev.sourceKey)
      .toArray()[0];
    if (ev.op === "resolve" && last?.op !== "open") return { inserted: false };
    if (ev.op === "open" && opts.suppressRepeatOpen && last?.op === "open") {
      // Expiry drains keep one incident, but a changed count is recorded so the ticket can catch up.
      if (!(opts.refreshOpenDetail && last.detail !== ev.detail)) return { inserted: false };
    }
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO alert_events (event_id, source_key, op, kind, title, detail, priority, inbox_item_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ev.eventId, ev.sourceKey, ev.op, ev.kind, ev.title, ev.detail, ev.priority, ev.inboxItemId ?? null,
      new Date().toISOString(),
    );
    const c = this.ctx.storage.sql.exec<{ c: number }>("SELECT changes() AS c").one();
    return { inserted: Number(c.c) > 0 };
  }

  /**
   * One-time, atomic cutover (runs when the state is constructed): GitHub failure rows queued BEFORE structured alert
   * events existed become durable events in the same transaction that records the cutover. Nothing is imported later,
   * so a transient failure cannot drop a recovery, webhook-log eviction cannot lose provenance, and a new
   * feature-branch failure (which the structured classifier rejects) can never be imported as a legacy alert.
   * A failure rolls the whole cutover back and it is retried on the next construction.
   */
  private migrateLegacyAlerts(): void {
    this.ctx.storage.transactionSync(() => {
      const cutoverAt = new Date().toISOString();
      this.ctx.storage.sql.exec("INSERT OR IGNORE INTO legacy_cutover (id, at) VALUES (1, ?)", cutoverAt);
      const c = this.ctx.storage.sql.exec<{ c: number }>("SELECT changes() AS c").one();
      if (!(Number(c.c) > 0)) return;
      let after: { createdAt: string; id: string } | null = null;
      for (;;) {
        const rows = this.listLegacyGithubInboxItemsSync(200, after);
        for (const row of rows) {
          const ev = buildLegacyGithubAlertEvent(this.env, row);
          if (ev) this.insertAlertEventSync(ev);
        }
        if (rows.length < 200) break;
        const last = rows[rows.length - 1];
        after = { createdAt: last.createdAt, id: last.id };
      }
      // Queued GitHub failure/security rows that could not become events (for example their webhook log row was
      // evicted before the cutover, so no trusted provenance remains) are preserved for manual reconciliation:
      // the TTL drain never expires them, and nothing is guessed from inbox text. The set is fixed at cutover, so
      // later rows can never join it. A human ack (or any other status change) releases a row.
      this.ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO legacy_unreconciled (inbox_item_id, recorded_at)
         SELECT i.id, ? FROM inbox_items i
         WHERE i.status = 'queued' AND i.target = 'inbox' AND i.source = 'github'
           AND (${LEGACY_GITHUB_ALERT_TITLE_SQL})
           AND NOT EXISTS (SELECT 1 FROM alert_events e WHERE e.inbox_item_id = i.id)`,
        cutoverAt,
      );
    });
  }

  async pruneAlertEvents(olderThanIso: string): Promise<void> {
    this.ctx.storage.sql.exec(
      `DELETE FROM alert_events WHERE status IN ('done','unmatched') AND created_at < ?
         AND seq NOT IN (SELECT MAX(seq) FROM alert_events GROUP BY source_key)`,
      olderThanIso,
    );
  }

  /** Oldest-first, stable cursor on seq. */
  async listPendingAlertEvents(afterSeq = 0, limit = 50): Promise<Array<AlertEventInput & { seq: number; attempts: number }>> {
    const rows = this.ctx.storage.sql
      .exec<Record<string, SqlStorageValue>>(
        "SELECT * FROM alert_events WHERE status = 'pending' AND seq > ? ORDER BY seq ASC LIMIT ?",
        afterSeq,
        Math.max(1, Math.min(200, limit)),
      )
      .toArray();
    return rows.map((r) => ({
      seq: Number(r.seq), eventId: String(r.event_id), sourceKey: String(r.source_key), op: r.op as "open" | "resolve",
      kind: r.kind as AlertEventInput["kind"], title: String(r.title), detail: String(r.detail),
      priority: r.priority as "high" | "medium", inboxItemId: (r.inbox_item_id as string | null) ?? null,
      attempts: Number(r.attempts),
    }));
  }

  /**
   * Health-only mode never bridges anything but cloud-health events (same filter as listPendingSourceHeads).
   * Mark every other pending event "skipped" (terminal, row kept, no deletes) so it stops counting as stuck.
   * last_error records the reason and the time. Returns how many rows were skipped.
   */
  async skipNonHealthPendingAlertEvents(nowIso = new Date().toISOString()): Promise<number> {
    const notHealth = "status = 'pending' AND NOT (source_key GLOB 'cloud-health:*' AND kind = 'health' AND inbox_item_id IS NULL)";
    return this.ctx.storage.transactionSync(() => {
      const n = Number(this.ctx.storage.sql.exec<{ c: number }>(`SELECT COUNT(*) AS c FROM alert_events WHERE ${notHealth}`).one().c ?? 0);
      if (n > 0) this.ctx.storage.sql.exec(`UPDATE alert_events SET status = 'skipped', last_error = ? WHERE ${notHealth}`, `health_only_mode at ${nowIso}`);
      return n;
    });
  }

  async finishAlertEvent(eventId: string, status: "done" | "unmatched"): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("UPDATE alert_events SET status = ?, last_error = NULL WHERE event_id = ? AND status = 'pending'", status, eventId);
      // Ack the originating inbox row ONLY after remote success is confirmed. An unmatched event leaves it queued.
      if (status === "done") {
        this.ctx.storage.sql.exec(
          `UPDATE inbox_items SET status = 'acked'
           WHERE status = 'queued' AND id = (SELECT inbox_item_id FROM alert_events WHERE event_id = ? AND status = 'done')`,
          eventId,
        );
      }
    });
  }

  /**
   * The earliest still-pending event for a source, read AFTER the lease is held. Callers act on this row, never on a
   * stale page snapshot, so a concurrent run that already finished an event cannot be replayed.
   */
  async earliestPendingAlertEvent(sourceKey: string): Promise<(AlertEventInput & { seq: number; attempts: number; createdAt: string }) | null> {
    const r = this.ctx.storage.sql
      .exec<Record<string, SqlStorageValue>>("SELECT * FROM alert_events WHERE source_key = ? AND status = 'pending' ORDER BY seq ASC LIMIT 1", sourceKey)
      .toArray()[0];
    return r ? this.toAlertEvent(r) : null;
  }

  /**
   * One head (earliest pending) event per source, least-retried sources first, so a source that keeps failing cannot
   * keep healthy sources out of the scan.
   */
  async listPendingSourceHeads(limit = 50, excludeSources: string[] = [], healthOnly = false): Promise<Array<AlertEventInput & { seq: number; attempts: number }>> {
    const ex = excludeSources.slice(0, 200);
    const where = ex.length ? ` AND e.source_key NOT IN (${ex.map(() => "?").join(",")})` : "";
    const rows = this.ctx.storage.sql
      .exec<Record<string, SqlStorageValue>>(
        `SELECT e.* FROM alert_events e
         WHERE e.status = 'pending'${where}
           ${healthOnly ? "AND e.source_key GLOB 'cloud-health:*' AND e.kind = 'health' AND e.inbox_item_id IS NULL" : ""}
           AND e.seq = (SELECT MIN(seq) FROM alert_events WHERE source_key = e.source_key AND status = 'pending')
         ORDER BY e.attempts ASC, e.seq ASC LIMIT ?`,
        ...ex, Math.max(1, Math.min(200, limit)),
      )
      .toArray();
    return rows.map((r) => this.toAlertEvent(r));
  }

  private toAlertEvent(r: Record<string, SqlStorageValue>): AlertEventInput & { seq: number; attempts: number; createdAt: string } {
    return {
      seq: Number(r.seq), eventId: String(r.event_id), sourceKey: String(r.source_key), op: r.op as "open" | "resolve",
      kind: r.kind as AlertEventInput["kind"], title: String(r.title), detail: String(r.detail),
      priority: r.priority as "high" | "medium", inboxItemId: (r.inbox_item_id as string | null) ?? null,
      attempts: Number(r.attempts), createdAt: String(r.created_at),
    };
  }

  /** Ack inbox rows whose alert event was confirmed done before the row was inserted (ordering race). */
  async ackConfirmedAlertInbox(): Promise<void> {
    this.ctx.storage.sql.exec(
      `UPDATE inbox_items SET status = 'acked'
       WHERE status = 'queued' AND id IN (SELECT inbox_item_id FROM alert_events WHERE status = 'done' AND inbox_item_id IS NOT NULL)`,
    );
  }

  async failAlertEvent(eventId: string, errorText: string): Promise<void> {
    this.ctx.storage.sql.exec(
      "UPDATE alert_events SET attempts = attempts + 1, last_error = ? WHERE event_id = ?",
      redactSecrets(errorText).slice(0, 200), eventId,
    );
  }

  /** Events still waiting for Paperclip that were recorded by this time, and whether Josh has been told about each. */
  async stuckAlerts(toIso: string): Promise<Array<{ seq: number; sourceKey: string; told: boolean; sourceToldAt: number | null }>> {
    const rows = this.ctx.storage.sql
      .exec<{ seq: number; source_key: string }>("SELECT seq, source_key FROM alert_events WHERE status = 'pending' AND created_at <= ? ORDER BY seq", toIso)
      .toArray();
    const told = await this.stuckAlertsTold();
    if (told.seqs.length && !rows.length) await this.ctx.storage.put(STUCK_TOLD, { ...told, seqs: [] });
    return rows.map((r) => ({
      seq: Number(r.seq), sourceKey: String(r.source_key), told: told.seqs.includes(Number(r.seq)),
      sourceToldAt: told.sources[String(r.source_key)] ?? null,
    }));
  }

  private async stuckAlertsTold(): Promise<StuckAlertsTold> {
    return (await this.ctx.storage.get<StuckAlertsTold>(STUCK_TOLD)) ?? { seqs: [], sources: {} };
  }

  /** Replaces the list, so alerts that have cleared are forgotten. Sources are kept for a day. Returns what it replaced. */
  async markStuckAlertsTold(seqs: number[], sources: string[], nowMs: number): Promise<StuckAlertsTold> {
    const before = await this.stuckAlertsTold();
    const kept = Object.entries(before.sources).filter(([, at]) => nowMs - at < 24 * 3_600_000);
    await this.ctx.storage.put(STUCK_TOLD, { seqs, sources: Object.fromEntries([...kept, ...sources.map((key) => [key, nowMs])]) });
    return before;
  }

  /** Takes the claim back when the message could not be sent. */
  async restoreStuckAlertsTold(before: StuckAlertsTold): Promise<void> {
    await this.ctx.storage.put(STUCK_TOLD, before);
  }

  /** True once per intent: the one extra create allowed when nobody knows whether the first one worked. */
  async claimCreateRetry(sourceKey: string, intentId: string): Promise<boolean> {
    const key = `alert-create-retry:${sourceKey}`;
    if ((await this.ctx.storage.get<string>(key)) === intentId) return false;
    await this.ctx.storage.put(key, intentId);
    return true;
  }

  /** False when the list is full and the alert was not kept. */
  async queueTelegramRetry(text: string): Promise<boolean> {
    const kept = (await this.ctx.storage.get<{ texts: string[]; dropped: number }>(TELEGRAM_RETRY)) ?? { texts: [], dropped: 0 };
    if (kept.texts.includes(text)) return true;
    const room = kept.texts.length < TELEGRAM_RETRY_MAX;
    if (room) kept.texts.push(text);
    else kept.dropped++;
    await this.ctx.storage.put(TELEGRAM_RETRY, kept);
    return room;
  }

  /** Puts back alerts that were taken but not tried. */
  async requeueTelegramRetries(texts: string[]): Promise<void> {
    for (const text of texts) await this.queueTelegramRetry(text);
  }

  /** Hands over the refused alerts and forgets them. */
  async takeTelegramRetries(): Promise<{ texts: string[]; dropped: number }> {
    const kept = await this.ctx.storage.get<{ texts: string[]; dropped: number }>(TELEGRAM_RETRY);
    if (kept) await this.ctx.storage.delete(TELEGRAM_RETRY);
    return kept ?? { texts: [], dropped: 0 };
  }

  /** The state already announced for this tunnel's outage. It lapses, so a missed "healthy" notice can't hide a later outage for long. */
  async tunnelOutage(id: string, nowMs = Date.now()): Promise<"down" | "degraded" | null> {
    const seen = await this.ctx.storage.get<{ status: "down" | "degraded"; at: number }>(`tunnel-outage:${id}`);
    return seen && nowMs - seen.at < TUNNEL_OUTAGE_MS ? seen.status : null;
  }

  async noteTunnelOutage(id: string, status: "down" | "degraded" | null, nowMs = Date.now()): Promise<void> {
    if (status) await this.ctx.storage.put(`tunnel-outage:${id}`, { status, at: nowMs });
    else await this.ctx.storage.delete(`tunnel-outage:${id}`);
  }

  /** Starts the wait, or keeps the first one running with the newest wording. Throws if it can't, and the caller then sends at once. */
  async holdTunnelNotice(id: string, status: "down" | "degraded", text: string, nowMs = Date.now()): Promise<void> {
    const held = (await this.ctx.storage.get<HeldTunnels>(TUNNELS_HELD)) ?? {};
    const next = { ...held, [id]: { status, text, due: held[id]?.due ?? nowMs + TUNNEL_HOLD_MS, token: held[id]?.token ?? crypto.randomUUID() } };
    // The timer first: a notice must never be kept with nothing set to send it.
    await this.armTunnelTimer(next);
    await this.ctx.storage.put(TUNNELS_HELD, next);
  }

  /** The connection is back. Returns the notice that was still waiting, which now only belongs in the daily list. */
  async dropTunnelNotice(id: string): Promise<string | null> {
    const held = (await this.ctx.storage.get<HeldTunnels>(TUNNELS_HELD)) ?? {};
    if (!held[id]) return null;
    const { [id]: dropped, ...rest } = held;
    await this.ctx.storage.put(TUNNELS_HELD, rest);
    return dropped.text;
  }

  /** Each notice handed over is put back a minute, so the timer and the 5-minute run can't both send it, and a failed send is tried again. */
  async takeDueTunnelNotices(nowMs = Date.now()): Promise<Array<{ id: string; status: "down" | "degraded"; text: string; token: string }>> {
    const held = (await this.ctx.storage.get<HeldTunnels>(TUNNELS_HELD)) ?? {};
    const due = Object.entries(held).filter(([, h]) => h.due <= nowMs);
    if (!Object.keys(held).length) return [];
    for (const [id, h] of due) held[id] = { ...h, due: nowMs + TUNNEL_RETRY_MS };
    await this.armTunnelTimer(held);
    if (due.length) await this.ctx.storage.put(TUNNELS_HELD, held);
    return due.map(([id, h]) => ({ id, status: h.status, text: h.text, token: h.token }));
  }

  /** Told. If it got worse, or ended and a new drop began, while it was being sent, the newer notice stays and goes out next. */
  async finishTunnelNotice(id: string, status: "down" | "degraded", token: string, nowMs = Date.now()): Promise<void> {
    const held = (await this.ctx.storage.get<HeldTunnels>(TUNNELS_HELD)) ?? {};
    if (held[id]?.token !== token) return; // it came back while this was being sent, so that outage is over
    await this.noteTunnelOutage(id, status, nowMs);
    if (held[id].status === "down" && status !== "down") return;
    delete held[id];
    await this.ctx.storage.put(TUNNELS_HELD, held);
  }

  private async armTunnelTimer(held: HeldTunnels): Promise<void> {
    await this.ctx.storage.setAlarm(Math.min(...Object.values(held).map((h) => h.due)));
  }

  /** This object's only timer. */
  async alarm(): Promise<void> {
    await sendDueTunnelNotices(this.env, this);
  }

  /**
   * True when this failure should be sent: nobody has told Josh about it in the last day, and no other run is sending it now.
   * A sender that dies holds the claim for two minutes at most, and the same run may always try again.
   * "same" means GitHub's other notice of this very failure (a workflow and the job inside it) has gone, or is going, out.
   * A notice that names safety or security is never held back for one that doesn't.
   * A whole-run notice stands for one job only, so a different job that fails later is still sent.
   */
  async claimCheckFailure(sourceKey: string, sender: string, nowMs = Date.now(), pair?: CheckPair): Promise<boolean | "same"> {
    return this.ctx.storage.transaction(async (txn) => {
      const key = `check-failing:${sourceKey}`;
      const last = await txn.get<{ at: number; sender: string; told: boolean }>(key);
      const age = last ? nowMs - last.at : Infinity;
      if (last && (last.told ? age < CHECK_FAILURE_TOLD_MS : last.sender !== sender && age < CHECK_FAILURE_SENDING_MS)) return false;
      if (pair) {
        const sends = ((await txn.get<CheckSend[]>(CHECK_SENDS)) ?? [])
          .filter((s) => nowMs - s.at < (s.told ? CHECK_FAILURE_TOLD_MS : CHECK_FAILURE_SENDING_MS) && s.sender !== sender);
        const other = sends.find((s) => s.run === pair.run && s.event !== pair.event && (s.guarded || !pair.guarded) &&
          (pair.event !== "check_run" || !s.job || s.job === sourceKey));
        if (other && pair.event === "check_run") other.job = sourceKey;
        if (other?.told) await txn.put(key, { at: nowMs, sender, told: true });
        else if (other) other.also = [...new Set([...other.also, sourceKey])];
        else sends.push({ ...pair, at: nowMs, sender, told: false, also: [] });
        await txn.put(CHECK_SENDS, sends.slice(-CHECK_SENDS_MAX));
        if (other) return "same";
      }
      await txn.put(key, { at: nowMs, sender, told: false });
      return true;
    });
  }

  /** Records whether the claimed message went out. Does nothing if a pass or a later run has replaced the claim. */
  async finishCheckFailure(sourceKey: string, sender: string, told: boolean, nowMs = Date.now()): Promise<void> {
    await this.ctx.storage.transaction(async (txn) => {
      const sends = (await txn.get<CheckSend[]>(CHECK_SENDS)) ?? [];
      const mine = sends.find((s) => s.sender === sender);
      if (mine && told) {
        for (const other of mine.also) await txn.put(`check-failing:${other}`, { at: nowMs, sender, told: true });
        await txn.put(CHECK_SENDS, sends.map((s) => (s === mine ? { ...mine, at: nowMs, told: true, also: [] } : s)));
      } else if (mine && !mine.told) await txn.put(CHECK_SENDS, sends.filter((s) => s !== mine));
      const key = `check-failing:${sourceKey}`;
      const last = await txn.get<{ at: number; sender: string; told: boolean }>(key);
      if (!last || last.told || last.sender !== sender) return;
      if (told) await txn.put(key, { at: nowMs, sender, told: true });
      else await txn.delete(key);
    });
  }

  /** A check passed. When the whole run passed, its earlier failure notices no longer stand for a later one. */
  async clearCheckFailure(sourceKey: string, pair?: CheckPair): Promise<void> {
    await this.ctx.storage.transaction(async (txn) => {
      await txn.delete(`check-failing:${sourceKey}`);
      if (!pair) return;
      const sends = (await txn.get<CheckSend[]>(CHECK_SENDS)) ?? [];
      if (!sends.some((s) => s.run === pair.run)) return;
      await txn.put(CHECK_SENDS, pair.event === "check_run"
        ? sends.map((s) => (s.run === pair.run && s.job === sourceKey ? { ...s, job: "passed" } : s)) // spent: if it fails again, that is news
        : sends.filter((s) => s.run !== pair.run));
    });
  }

  async alertEventCounts(): Promise<{ pending: number; unmatched: number; legacyUnreconciled: number }> {
    const rows = this.ctx.storage.sql
      .exec<{ status: string; c: number }>("SELECT status, COUNT(*) AS c FROM alert_events WHERE status IN ('pending','unmatched') GROUP BY status")
      .toArray();
    const get = (k: string) => Number(rows.find((r) => r.status === k)?.c ?? 0);
    const legacy = this.ctx.storage.sql
      .exec<{ c: number }>(
        `SELECT COUNT(*) AS c FROM legacy_unreconciled u
         JOIN inbox_items i ON i.id = u.inbox_item_id AND i.status = 'queued'`,
      )
      .one();
    return { pending: get("pending"), unmatched: get("unmatched"), legacyUnreconciled: Number(legacy.c) };
  }

  /**
   * Queued GitHub failure rows whose webhook record (HMAC-verified, hub-written) is a failed workflow/check
   * completion. Text comes from webhook_events, not the inbox row. Keyset-paged on (created_at, id) so rows that do not
   * qualify can never hide qualifying rows behind them.
   */
  private listLegacyGithubInboxItemsSync(
    limit = 100,
    after: { createdAt: string; id: string } | null = null,
  ): Array<{ id: string; eventType: string; summary: string; createdAt: string }> {
    const rows = this.ctx.storage.sql
      .exec<{ id: string; event_type: string; summary: string; created_at: string }>(
        `SELECT i.id, w.event_type, w.summary, i.created_at FROM inbox_items i
         JOIN webhook_events w ON w.id = i.id AND w.source = 'github' AND w.accepted = 1
         WHERE i.status = 'queued' AND i.target = 'inbox'
           AND (w.event_type LIKE 'workflow_run.%' OR w.event_type LIKE 'check_run.%' OR w.event_type LIKE 'check_suite.%')
           AND NOT EXISTS (SELECT 1 FROM alert_events e WHERE e.inbox_item_id = i.id)
           AND (? IS NULL OR i.created_at > ? OR (i.created_at = ? AND i.id > ?))
         ORDER BY i.created_at ASC, i.id ASC LIMIT ?`,
        after?.createdAt ?? null, after?.createdAt ?? null, after?.createdAt ?? null, after?.id ?? null, limit,
      )
      .toArray();
    return rows.map((r) => ({ id: r.id, eventType: r.event_type, summary: r.summary, createdAt: r.created_at }));
  }

  /** Atomic lease so cron and the manual bridge never run the same source concurrently. */
  async acquireAlertSource(sourceKey: string, token: string, ttlMs: number, nowMs = Date.now()): Promise<AlertSourceRow | null> {
    return this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("INSERT OR IGNORE INTO alert_sources (source_key) VALUES (?)", sourceKey);
      this.ctx.storage.sql.exec(
        "UPDATE alert_sources SET lease_token = ?, lease_until = ? WHERE source_key = ? AND lease_until <= ?",
        token, nowMs + ttlMs, sourceKey, nowMs,
      );
      const row = this.ctx.storage.sql
        .exec<Record<string, SqlStorageValue>>("SELECT * FROM alert_sources WHERE source_key = ?", sourceKey)
        .one();
      if (row.lease_token !== token) return null;
      return toSourceRow(row);
    });
  }

  async saveAlertSource(sourceKey: string, token: string, patch: Partial<Omit<AlertSourceRow, "sourceKey">>): Promise<boolean> {
    const cur = this.ctx.storage.sql
      .exec<Record<string, SqlStorageValue>>("SELECT * FROM alert_sources WHERE source_key = ? AND lease_token = ? AND lease_until > ?", sourceKey, token, Date.now())
      .toArray()[0];
    if (!cur) return false;
    const n = { ...toSourceRow(cur), ...patch };
    this.ctx.storage.sql.exec(
      `UPDATE alert_sources SET state = ?, issue_id = ?, identifier = ?, intent_id = ?, count = ?, opened_at = ?, last_at = ?
       WHERE source_key = ? AND lease_token = ?`,
      n.state, n.issueId, n.identifier, n.intentId, n.count, n.openedAt, n.lastAt, sourceKey, token,
    );
    return true;
  }

  /** Extend a lease this token still holds (and that has not lapsed). False means ownership was lost: stop. */
  async renewAlertSource(sourceKey: string, token: string, ttlMs: number): Promise<boolean> {
    const now = Date.now();
    this.ctx.storage.sql.exec(
      "UPDATE alert_sources SET lease_until = ? WHERE source_key = ? AND lease_token = ? AND lease_until > ?",
      now + ttlMs, sourceKey, token, now,
    );
    return Number(this.ctx.storage.sql.exec<{ c: number }>("SELECT changes() AS c").one().c) > 0;
  }

  async releaseAlertSource(sourceKey: string, token: string): Promise<void> {
    this.ctx.storage.sql.exec("UPDATE alert_sources SET lease_token = NULL, lease_until = 0 WHERE source_key = ? AND lease_token = ?", sourceKey, token);
  }

  async getAlertSource(sourceKey: string): Promise<AlertSourceRow | null> {
    const r = this.ctx.storage.sql.exec<Record<string, SqlStorageValue>>("SELECT * FROM alert_sources WHERE source_key = ?", sourceKey).toArray()[0];
    return r ? toSourceRow(r) : null;
  }

  /**
   * Tasks the hub opened whose fault has been over since `clearedBy` or earlier, oldest first. A fault that is back is left
   * out at once, because its newest event is an "open" even before the bridge has handled it.
   */
  async clearedAlertTasks(clearedBy: string, limit: number): Promise<Array<{ sourceKey: string; issueId: string; intentId: string | null; clearedAt: string }>> {
    return this.ctx.storage.sql
      .exec<Record<string, SqlStorageValue>>(
        `SELECT s.source_key, s.issue_id, s.intent_id, e.created_at FROM alert_sources s
         JOIN alert_events e ON e.seq = (SELECT MAX(seq) FROM alert_events WHERE source_key = s.source_key)
         WHERE s.state = 'cleared' AND s.issue_id IS NOT NULL AND e.op = 'resolve' AND e.created_at <= ?
         ORDER BY e.created_at ASC, s.source_key ASC LIMIT ?`,
        clearedBy, limit,
      )
      .toArray()
      .map((r) => ({
        sourceKey: String(r.source_key), issueId: String(r.issue_id),
        intentId: (r.intent_id as string | null) ?? null, clearedAt: String(r.created_at),
      }));
  }

  /** Cleared sources whose task the bridge hasn't looked at for longest. */
  async listClearedSources(limit: number): Promise<string[]> {
    return this.ctx.storage.sql
      .exec<{ source_key: string }>("SELECT source_key FROM alert_sources WHERE state = 'cleared' ORDER BY last_at ASC LIMIT ?", limit)
      .toArray().map((r) => String(r.source_key));
  }

  /** `lookOnly` saves the reading but leaves any down or recovered change for the scheduled run, which sends the alert. */
  async updateMonitorResult(res: ProbeResult, opts: { quiet?: boolean; lookOnly?: boolean } = {}): Promise<{
    row: MonitorRow;
    transition: "down_alert" | "recovered_alert" | "none";
  }> {
    const now = new Date().toISOString();
    const existing = this.ctx.storage.sql
      .exec<Record<string, SqlStorageValue>>("SELECT * FROM monitor_state WHERE target = ?", res.target)
      .toArray()[0] as unknown as MonitorRow | undefined;

    const unverified = res.unverified === true;
    let consecutiveFailures = res.ok || unverified ? 0 : (existing?.consecutive_failures ?? 0) + (res.timedOut ? 0 : 1);
    let alertedDown = existing?.alerted_down ?? 0;
    let transition: "down_alert" | "recovered_alert" | "none" = "none";

    const retired = isRetiredMonitorTarget(res.target);
    if (opts.lookOnly || retired || res.timedOut) {
      // leave the change unclaimed (and retired targets never emit alert transitions)
      if (retired) alertedDown = 0;
    } else if (!res.ok && !unverified && consecutiveFailures >= failuresBeforeAlert(res.target) && alertedDown === 0) {
      alertedDown = 1;
      transition = "down_alert";
    } else if ((res.ok || unverified) && alertedDown === 1) {
      // An unverified page is reachable, so it ends an outage already told; otherwise the next outage would be silent.
      alertedDown = 0;
      transition = "recovered_alert";
    }

    const row: MonitorRow = {
      target: res.target,
      url: res.url,
      last_ok: res.ok ? 1 : 0,
      last_code: res.code,
      last_latency_ms: res.latencyMs,
      consecutive_failures: consecutiveFailures,
      alerted_down: alertedDown,
      last_checked_at: now,
      last_error: res.error ? redactSecrets(res.error).slice(0, 240) : null,
    };

    return this.ctx.storage.transactionSync(() => this.persistMonitorRow(res, row, transition, opts.quiet === true));
  }

  private persistMonitorRow(
    res: ProbeResult, row: MonitorRow, transition: "down_alert" | "recovered_alert" | "none", quiet = false,
  ): { row: MonitorRow; transition: "down_alert" | "recovered_alert" | "none" } {
    this.ctx.storage.sql.exec(
      `INSERT INTO monitor_state (target, url, last_ok, last_code, last_latency_ms, consecutive_failures, alerted_down, last_checked_at, last_error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(target) DO UPDATE SET
         url = excluded.url,
         last_ok = excluded.last_ok,
         last_code = excluded.last_code,
         last_latency_ms = excluded.last_latency_ms,
         consecutive_failures = excluded.consecutive_failures,
         alerted_down = excluded.alerted_down,
         last_checked_at = excluded.last_checked_at,
         last_error = excluded.last_error`,
      row.target,
      row.url,
      row.last_ok,
      row.last_code,
      row.last_latency_ms,
      row.consecutive_failures,
      row.alerted_down,
      row.last_checked_at,
      row.last_error,
    );
    // quiet (repair-then-alert owns the down alert) suppresses only the down event; the recovered event still resolves
    // any open task for this target, including one opened by the workflow run.
    // The transition and its durable alert event commit together: a failed event write rolls the state back, so the
    // next probe re-detects the transition instead of losing it.
    if (transition !== "none" && !(quiet && transition === "down_alert")) {
      const ev = buildMonitorAlertEvent(res.target, transition, row.consecutive_failures, String(Date.now()));
      if (ev) {
        this.ctx.storage.sql.exec(
          `INSERT OR IGNORE INTO alert_events (event_id, source_key, op, kind, title, detail, priority, inbox_item_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
          ev.eventId, ev.sourceKey, ev.op, ev.kind, ev.title, ev.detail, ev.priority, new Date().toISOString(),
        );
      }
    }
    return { row, transition };
  }

  async getMonitorSnapshot(): Promise<MonitorRow[]> {
    return this.ctx.storage.sql
      .exec<Record<string, SqlStorageValue>>("SELECT * FROM monitor_state ORDER BY target ASC")
      .toArray() as unknown as MonitorRow[];
  }

  async recordWebhook(ev: WebhookEventRecord): Promise<void> {
    this.storeWebhook(ev);
  }

  async hasWebhookEvent(id: string): Promise<boolean> {
    const rows = this.ctx.storage.sql
      .exec<{ id: string }>("SELECT id FROM webhook_events WHERE id = ? LIMIT 1", id)
      .toArray();
    return rows.length > 0;
  }

  async getGithubWorkflowEffectSummary(
    id: string,
  ): Promise<Record<GithubWorkflowEffect, GithubWorkflowEffectStatus | null>> {
    return {
      queue: this.workflowEffect(id, "queue"),
      telegram: this.workflowEffect(id, "telegram"),
      paperclip: this.workflowEffect(id, "paperclip"),
    };
  }

  private storeWebhook(ev: WebhookEventRecord): void {
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO webhook_events (id, received_at, source, event_type, accepted, reason, summary)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ev.id,
      ev.received_at,
      ev.source,
      ev.event_type,
      ev.accepted,
      ev.reason,
      redactSecrets(ev.summary).slice(0, 300),
    );
    this.ctx.storage.sql.exec(
      `DELETE FROM webhook_events
       WHERE id NOT IN (SELECT id FROM webhook_events ORDER BY received_at DESC LIMIT 100)`,
    );
  }

  private workflowEffect(id: string, effect: GithubWorkflowEffect): GithubWorkflowEffectStatus | null {
    return this.ctx.storage.sql.exec<{ status: GithubWorkflowEffectStatus }>(
      "SELECT status FROM github_workflow_effects WHERE id = ? AND effect = ?", id, effect,
    ).toArray()[0]?.status ?? null;
  }

  async getGithubWorkflowEffect(id: string, effect: GithubWorkflowEffect): Promise<GithubWorkflowEffectStatus | null> {
    return this.workflowEffect(id, effect);
  }

  async admitGithubWorkflow(ev: WebhookEventRecord, message: IntakeMessage): Promise<{
    duplicate: boolean; message: IntakeMessage | null;
  }> {
    return this.ctx.storage.transactionSync(() => {
      const previous = this.ctx.storage.sql.exec<{ message_json: string | null }>(
        "SELECT message_json FROM github_workflow_effects WHERE id = ? AND effect = 'queue'", ev.id,
      ).toArray()[0];
      if (previous) return {
        duplicate: true,
        message: previous.message_json === null ? null : JSON.parse(previous.message_json) as IntakeMessage,
      };
      this.storeWebhook({ ...ev, reason: "queue_admission_unconfirmed" });
      const now = Date.now();
      this.ctx.storage.sql.exec(
        `INSERT INTO github_workflow_effects (id, effect, status, message_json, updated_at_ms)
         VALUES (?, 'queue', 'pending', ?, ?), (?, 'telegram', ?, NULL, ?), (?, 'paperclip', ?, NULL, ?)`,
        ev.id, JSON.stringify(message), now, ev.id, message.githubWorkflowAlert ? "pending" : "not_required", now,
        ev.id, message.target === "paperclip" ? "pending" : "not_required", now,
      );
      return { duplicate: false, message };
    });
  }

  async claimGithubWorkflowEffect(id: string, effect: GithubWorkflowEffect): Promise<{
    token: string | null; status: GithubWorkflowEffectStatus; plan: boolean; message: IntakeMessage | null;
  }> {
    return this.ctx.storage.transactionSync(() => {
      const token = crypto.randomUUID();
      const now = Date.now();
      const claimed = this.ctx.storage.sql.exec<{ plan_started: number; message_json: string | null }>(
        `UPDATE github_workflow_effects SET status = 'sending', token = ?, queue_lease_until = ?, updated_at_ms = ?
         WHERE id = ? AND effect = ? AND (status = 'pending'
           OR (effect = 'queue' AND status = 'sending' AND queue_lease_until <= ?))
           AND (effect != 'paperclip' OR EXISTS (
             SELECT 1 FROM inbox_items i WHERE i.id = github_workflow_effects.id AND i.status = 'queued'))
         RETURNING plan_started, message_json`, token, effect === "queue" ? now + 60_000 : null, now, id, effect, now,
      ).toArray();
      const plan = effect === "queue" && claimed[0]?.plan_started === 0;
      if (plan) this.ctx.storage.sql.exec(
        "UPDATE github_workflow_effects SET plan_started = 1 WHERE id = ? AND effect = 'queue'", id,
      );
      const status = this.workflowEffect(id, effect);
      if (!status) throw new Error("GitHub workflow effect is not admitted");
      if (claimed.length && effect === "paperclip") {
        this.ctx.storage.sql.exec(
          // v22 also skips acked items. Keep its rollback flusher from replaying an unconfirmed POST.
          "UPDATE inbox_items SET status = 'acked', last_error = 'paperclip_delivery_unconfirmed' WHERE id = ?", id,
        );
      }
      const saved = effect === "queue" ? claimed[0]?.message_json : null;
      return {
        token: claimed.length ? token : null, status, plan,
        message: saved ? JSON.parse(saved) as IntakeMessage : null,
      };
    });
  }

  async saveGithubWorkflowPlan(id: string, token: string, message: IntakeMessage): Promise<boolean> {
    return this.ctx.storage.transactionSync(() => {
      const rows = this.ctx.storage.sql.exec<{ id: string }>(
        `UPDATE github_workflow_effects SET message_json = ?
         WHERE id = ? AND effect = 'queue' AND status = 'sending' AND token = ? RETURNING id`,
        JSON.stringify(message), id, token,
      ).toArray();
      if (!rows.length) return false;
      this.ctx.storage.sql.exec(
        `UPDATE github_workflow_effects SET status = ?, updated_at_ms = ?
         WHERE id = ? AND effect = 'telegram' AND status IN ('pending', 'not_required')`,
        message.githubWorkflowAlert ? "pending" : "not_required", Date.now(), id,
      );
      return true;
    });
  }

  /** Undoes a Paperclip claim whose request was never sent, because a stop was pressed first. */
  async requeueUnsentGithubWorkflow(id: string, token: string): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      const rows = this.ctx.storage.sql.exec<{ id: string }>(
        `UPDATE github_workflow_effects SET status = 'pending', token = NULL, queue_lease_until = NULL, updated_at_ms = ?
         WHERE id = ? AND effect = 'paperclip' AND token = ? AND status = 'sending' RETURNING id`, Date.now(), id, token,
      ).toArray();
      if (rows.length) this.ctx.storage.sql.exec(
        "UPDATE inbox_items SET status = 'queued', last_error = NULL WHERE id = ? AND status = 'acked' AND last_error = 'paperclip_delivery_unconfirmed'", id,
      );
    });
  }

  async finishGithubWorkflowEffect(
    id: string, effect: GithubWorkflowEffect, token: string, status: "sent" | "uncertain" | "pending",
  ): Promise<void> {
    if (status === "pending" && effect !== "queue") throw new Error("External sends cannot be replayed automatically");
    this.ctx.storage.transactionSync(() => {
      const result = this.ctx.storage.sql.exec<{ status: string }>(
        `UPDATE github_workflow_effects SET status = ?, token = NULL, queue_lease_until = NULL, updated_at_ms = ?,
           message_json = CASE WHEN effect = 'queue' AND ? = 'sent' THEN NULL ELSE message_json END
         WHERE id = ? AND effect = ? AND token = ? AND status = 'sending' RETURNING status`,
        status, Date.now(), status, id, effect, token,
      ).toArray();
      if (!result.length) return;
      if (effect === "queue" && status === "sent") {
        this.ctx.storage.sql.exec(
          "UPDATE webhook_events SET reason = 'queued' WHERE id = ? AND reason = 'queue_admission_unconfirmed'", id,
        );
      } else if (effect === "telegram" && status === "uncertain") {
        this.ctx.storage.sql.exec(
          "UPDATE webhook_events SET reason = 'alert_delivery_uncertain' WHERE id = ?", id,
        );
      }
    });
  }

  async confirmGithubWorkflowQueued(id: string): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `UPDATE github_workflow_effects SET status = 'sent', token = NULL, queue_lease_until = NULL,
           message_json = NULL, updated_at_ms = ?
         WHERE id = ? AND effect = 'queue' AND status != 'sent'`, Date.now(), id,
      );
      this.ctx.storage.sql.exec(
        "UPDATE webhook_events SET reason = 'queued' WHERE id = ? AND reason = 'queue_admission_unconfirmed'", id,
      );
    });
  }

  async getUnresolvedGithubWorkflowEffects(id: string): Promise<{
    effect: GithubWorkflowEffect;
    status: "pending" | "sending" | "uncertain";
    ageMs: number;
  }[]> {
    const now = Date.now();
    return this.ctx.storage.sql.exec<{
      effect: GithubWorkflowEffect;
      status: "pending" | "sending" | "uncertain";
      age_ms: number;
    }>(
      `SELECT effect, status, MAX(0, ? - updated_at_ms) AS age_ms
       FROM github_workflow_effects WHERE id = ? AND status IN ('pending', 'sending', 'uncertain')
       ORDER BY effect LIMIT 3`, now, id,
    ).toArray().map(({ effect, status, age_ms }) => ({ effect, status, ageMs: age_ms }));
  }

  async getRecentWebhooks(limit = 20): Promise<WebhookEventRecord[]> {
    const capped = Math.max(1, Math.min(100, limit));
    return this.ctx.storage.sql
      .exec<Record<string, SqlStorageValue>>("SELECT * FROM webhook_events ORDER BY received_at DESC LIMIT ?", capped)
      .toArray() as unknown as WebhookEventRecord[];
  }

  async recordBackupSnapshot(meta: BackupSnapshotMeta): Promise<BackupSnapshotMeta> {
    const clean: BackupSnapshotMeta = {
      id: meta.id,
      label: redactSecrets(meta.label).slice(0, 120),
      created_at: meta.created_at,
      size_bytes: meta.size_bytes,
      sha256: meta.sha256,
      storage_backend: meta.storage_backend,
      key_version: meta.key_version.slice(0, 32),
    };
    this.ctx.storage.sql.exec(
      `INSERT INTO backup_snapshots (id, label, created_at, size_bytes, sha256, storage_backend, key_version)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         label = excluded.label,
         created_at = excluded.created_at,
         size_bytes = excluded.size_bytes,
         sha256 = excluded.sha256,
         storage_backend = excluded.storage_backend,
         key_version = excluded.key_version`,
      clean.id,
      clean.label,
      clean.created_at,
      clean.size_bytes,
      clean.sha256,
      clean.storage_backend,
      clean.key_version,
    );
    return clean;
  }

  async listBackupSnapshots(limit = 20): Promise<BackupSnapshotMeta[]> {
    const capped = Math.max(1, Math.min(100, limit));
    return this.ctx.storage.sql
      .exec<Record<string, SqlStorageValue>>("SELECT * FROM backup_snapshots ORDER BY created_at DESC LIMIT ?", capped)
      .toArray() as unknown as BackupSnapshotMeta[];
  }

  /** Every stored snapshot, newest first. Health grouping must see each kind before any display limit. */
  async listAllBackupSnapshots(): Promise<BackupSnapshotMeta[]> {
    return this.ctx.storage.sql
      .exec<Record<string, SqlStorageValue>>("SELECT * FROM backup_snapshots ORDER BY created_at DESC")
      .toArray() as unknown as BackupSnapshotMeta[];
  }

  async getBackupSnapshot(id: string): Promise<BackupSnapshotMeta | null> {
    const rows = this.ctx.storage.sql
      .exec<Record<string, SqlStorageValue>>("SELECT * FROM backup_snapshots WHERE id = ?", id)
      .toArray();
    return (rows[0] as unknown as BackupSnapshotMeta) ?? null;
  }

  async deleteBackupSnapshot(id: string): Promise<boolean> {
    this.ctx.storage.sql.exec("DELETE FROM backup_snapshots WHERE id = ?", id);
    const changes = this.ctx.storage.sql.exec<{ c: number }>("SELECT changes() AS c").one();
    return Number(changes.c) > 0;
  }

  async recordEmailEvent(ev: EmailEventRow): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO email_events (id, received_at, from_addr, to_addr, subject, accepted, reason, summary)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ev.id,
      ev.received_at,
      redactSecrets(ev.from_addr).slice(0, 160),
      redactSecrets(ev.to_addr).slice(0, 160),
      redactSecrets(ev.subject).slice(0, 200),
      ev.accepted,
      ev.reason.slice(0, 80),
      redactSecrets(ev.summary).slice(0, 300),
    );
    this.ctx.storage.sql.exec(
      `DELETE FROM email_events
       WHERE id NOT IN (SELECT id FROM email_events ORDER BY received_at DESC LIMIT 100)`,
    );
  }

  async listEmailEvents(limit = 20): Promise<EmailEventRow[]> {
    const capped = Math.max(1, Math.min(100, limit));
    return this.ctx.storage.sql
      .exec<Record<string, SqlStorageValue>>("SELECT * FROM email_events ORDER BY received_at DESC LIMIT ?", capped)
      .toArray() as unknown as EmailEventRow[];
  }

  /** Read-only counts of inbox_items grouped by status and by target (for estate_health_summary). */
  async getInboxCounts(): Promise<{
    byStatus: Record<string, number>;
    byTarget: Record<string, Record<string, number>>;
    queuedWithFailedAttempts: number;
    oldestQueuedAt: string | null;
    total: number;
  }> {
    const rows = this.ctx.storage.sql
      .exec<{ status: string; target: string; c: number }>(
        "SELECT status, target, COUNT(*) AS c FROM inbox_items GROUP BY status, target",
      )
      .toArray();
    const byStatus: Record<string, number> = {};
    const byTarget: Record<string, Record<string, number>> = {};
    let total = 0;
    for (const r of rows) {
      const c = Number(r.c);
      total += c;
      byStatus[r.status] = (byStatus[r.status] ?? 0) + c;
      (byTarget[r.target] ??= {})[r.status] = ((byTarget[r.target] ?? {})[r.status] ?? 0) + c;
    }
    const failed = this.ctx.storage.sql
      .exec<{ c: number }>("SELECT COUNT(*) AS c FROM inbox_items WHERE status = 'queued' AND attempts > 0")
      .one();
    const oldest = this.ctx.storage.sql
      .exec<{ t: string | null }>("SELECT MIN(created_at) AS t FROM inbox_items WHERE status = 'queued'")
      .one();
    return {
      byStatus,
      byTarget,
      queuedWithFailedAttempts: Number(failed?.c ?? 0),
      oldestQueuedAt: oldest?.t ?? null,
      total,
    };
  }

  async getSummary(): Promise<{
    inboxQueued: number;
    inboxDelivered: number;
    inboxAcked: number;
    inboxExpired: number;
    inboxExpiredRecent: number;
    monitors: MonitorRow[];
    recentWebhooks: WebhookEventRecord[];
    recentEmails: EmailEventRow[];
    backupCount: number;
  }> {
    const countStatus = (st: string) =>
      Number(
        this.ctx.storage.sql
          .exec<{ c: number }>("SELECT COUNT(*) AS c FROM inbox_items WHERE status = ?", st)
          .one().c,
      );
    const backupCount = Number(
      this.ctx.storage.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM backup_snapshots").one().c,
    );
    const lastDrain = this.ctx.storage.sql
      .exec<{ drained: number }>("SELECT drained FROM inbox_expiry_drain WHERE id = 1")
      .toArray()[0];
    const inboxExpiredRecent = typeof lastDrain?.drained === "number" && Number.isFinite(lastDrain.drained) && lastDrain.drained >= 0
      ? Math.floor(lastDrain.drained)
      : 0;
    return {
      inboxQueued: countStatus("queued"),
      inboxDelivered: countStatus("delivered"),
      inboxAcked: countStatus("acked"),
      inboxExpired: countStatus("expired_ttl"),
      inboxExpiredRecent,
      monitors: await this.getMonitorSnapshot(),
      recentWebhooks: await this.getRecentWebhooks(10),
      recentEmails: await this.listEmailEvents(10),
      backupCount,
    };
  }
}

export function getHubState(env: Env): DurableObjectStub & EdgeHubStateRpc {
  return env.HUB_STATE.get(env.HUB_STATE.idFromName("primary")) as unknown as DurableObjectStub & EdgeHubStateRpc;
}
