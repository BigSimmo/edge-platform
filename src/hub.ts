/**
 * Central hub v1 (josh, 19 Dec 2026 "Yes to all recommendations" on the central hub design).
 *
 * Two pieces, both read-only for people:
 *  1. Agent check-ins: each agent, timer or service POSTs a small heartbeat to /api/checkin
 *     (Bearer EDGE_HUB_TOKEN). One row per agent in D1 (upsert), so the table never grows.
 *     Observed state lives here, never in the GitHub registry files.
 *  2. The hub page at hub.joshsimpson.me (and /hub on the edge host), behind Cloudflare Access.
 *     Read-only (no action buttons). Every tile carries an "as of" time and greys out when stale.
 *     Installable as an iPhone web app (PWA: manifest, service worker, icons in hubPwa.ts).
 *
 * Privacy rules (josh decided 19 Dec 2026 14:57 AWST):
 *  - Personal and project mail and calendar detail may be shown live, but is NEVER stored.
 *  - Work calendar titles and shift times may be shown.
 *  - WA Health mail NEVER appears on the dashboard.
 *  - No secrets and no patient details, ever.
 */
import { HUB_BOARDS_PATH } from "./hubBoards";
import { HUB_SYSTEMS_PATH } from "./hubSystems";
import { HUB_TODAY_PATH } from "./hubToday";
import { reportedBackupLimitMs } from "./backupList";
import { LIBRARY_REVIEW_PATH } from "./hubLibraryReview";
import { settleCheckinMemory } from "./checkinMemory";
import { isHubV2Path, loadHubV2 } from "./hubV2.ts";
import { HUB_MAP_PATH } from "./hubMap.ts";
import { HUB_TRACKERS_PATH } from "./hubTrackers.ts";
import { buildCapabilityMap } from "./hubCapabilities";
import { actionsEnabled, handleHubAction } from "./hubActions";
import { handleHubMailAction, MAIL_ACTION_PATH } from "./hubMailActions";
import { askResponse } from "./hubAsk";
import type { Env, InboxStuckBreakdown } from "./types";
import { handleAdminAuditCheckin } from "./adminAudit";
import { checkStoreSendPatientData, jsonResponse, parseBoundedJsonObject, redactSecrets } from "./security";
import { ensureOpsSchema } from "./opsDb";
import { getHubState } from "./state";
import { readRulesLag, updateRulesLag } from "./rulesLag";
import { listOpenIncidents } from "./incidents";
import { monitorMaxAgeMs, observedMonitorStatus } from "./monitorStatus";
import { agentRoster } from "./agentRoster";
import { agentWorkView, readAgentAnswers, withAnswer } from "./agentAnswers";
import { AgentCredits } from "./agentCredits";
import { oldestWaitingWork, readQueueBacklog } from "./health";
import { buildMonitorTargets } from "./monitor";
import { readAgentStops, readStopGate } from "./estop";
import { listNewestBackupsPerKind } from "./backups";
import { readPaperclipBackupObservation } from "./paperclipBackups";
import { readPaperclipIssueCache } from "./paperclipIssueCache";
import type { DashboardAuthResult } from "./dashboard";
import { handleHubSearch } from "./hubSearch";
import { ALERTS_API_PATH, ALERTS_PAGE_PATH, handleAlertSettingsRoute } from "./hubAlerts";
import { readHubDailyReport } from "./hubDaily";
import { isLiveReadPath } from "./hubLiveReads";
import { HUB_CSS, HUB_JS } from "./hubPage";
import { readAgentTalk } from "./agentTalk";
import { PAPERCLIP_AUTH_ERROR, PAPERCLIP_KEY_REJECTED, PaperclipKeyRejected } from "./paperclipAuth";
import registry from "./estate-registry.generated.json" with { type: "json" };
import { servePwaAsset } from "./hubPwa";
import { isRulesTrackedAgent, readRulesToken, loadRulesReport, recordRuleResults, reconcileRuleDrift, refreshRulesSource, repairsFromIssues, rulesDb, sameFingerprint, setManualTick, validateRuleResults } from "./hubRules";
import { HUB_SETTINGS_PATH, handleHubSettingsRoute, settingOn } from "./hubSettings";
import { checkDocsOverdue, loadDocsReport, upsertDoc, validateDoc } from "./hubDocs";
import { IMPACTS, impactFor } from "./impacts";
import { moneyForHub } from "./hubMoney";
import { jobsForHub } from "./hubJobs";
import { dependencyWatchForHub } from "./dependencyWatch";
import { NOT_CONNECTED, openThreads, weeklyReview } from "./hubExtras";
import { loadLedger } from "./hubLedger";
import { loadCatalogue } from "./hubCatalogue";
import { listChanges, listChangeFeedWindow } from "./hubChanges";
import { computeDeployGap, DEPLOY_TARGETS } from "./hubDeployGap";
import { computeTracker, handleLiveReport, isLiveReport, listLiveReceipts, saveTracker, updateBehindSince } from "./liveTracker";
import { PARKED_AGENTS, isPhaseCheckin, phaseStatus } from "./hubPlan";
import { buildDocsRegisterView, isDocsRegisterCheckin } from "./docsRegister";
import { readBackupsOpen, readRealDrill } from "./backupGate";
import { readPaperclipBackupView } from "./paperclipBackups";
import { readRegistryStatus } from "./registryStatus";
import { decisionBatch, pcHealth, systemMap, withReasons, type DailyChecksLite } from "./hubInsights";
import { BACKUP_MAX_AGE_H, backupKindOf, backupKinds, backupMaxAgeHours, buildOpenWork, collectNeedsYou, isSwitchboardExpectedRunning, NEEDS_YOU_MAX_AGE_MS, needsSnapshot, newestRegular, truncateNeedsYou, expiryRadar, mergeRegistryExpiry, pendingPrompts, rulesNeeds, switchboardPanel, WEEKLY_BACKUP_MAX_AGE_H } from "./hubPanels";
import { readSwitchboardAgents } from "./switchboardAgents";
import { readSwitchboardWatch } from "./switchboardMonitor";
import { parseMetrics, storeMetrics, validateMetrics, type PcMetrics } from "./pcMetrics";
import { isRulesFingerprint, listRulesFingerprints, readCanaryReceipt, RULES_SOURCE_ID, storeRulesFingerprint, validateRulesFingerprint } from "./rulesCheckin";
import { outsideWatchState } from "./outsideWatch";
import { MINOR_ALERTS_ID } from "./alertSettings";

export { RULES_SOURCE_ID } from "./rulesCheckin";

export const HUB_HOST = "hub.joshsimpson.me";
export const CHECKIN_MAX_AGENTS = 200;
export const CHECKIN_NOTE_MAX = 200;
const CHECKIN_STATUSES = new Set(["ok", "warn", "fail"]);
const B8_PROOF_ID = "b8-gate-test";
const CHECKIN_KINDS = new Set(["agent", "service", "timer", "host", "connection", "source"]);
const CHECKIN_LANES = new Set(["system", "personal", "work", "projects"]);
export const RULES_MAX_FILES = 160;
const RULE_KEY_RE = /^[A-Za-z0-9._/-]{1,96}$/;
const RULE_HASH_RE = /^[a-f0-9]{7,64}$/i;
const PULLED_SOURCE_MAX_AGE_MS = 60 * 60_000;
const ID_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;
const SHORT_RE = /^[A-Za-z0-9][A-Za-z0-9 ._:+@/-]{0,63}$/;

export const CHECKIN_SCHEMA = `CREATE TABLE IF NOT EXISTS agent_checkins (
    agent TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    host TEXT,
    version TEXT,
    rules_version TEXT,
    status TEXT NOT NULL,
    note TEXT,
    interval_min INTEGER NOT NULL,
    lane TEXT NOT NULL DEFAULT 'system',
    rules_json TEXT,
    metrics_json TEXT,
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
  )`;

export interface CheckinInput {
  agent: string;
  kind: string;
  host: string | null;
  version: string | null;
  rules_version: string | null;
  status: "ok" | "warn" | "fail";
  note: string | null;
  interval_min: number;
  lane: string;
  /** File name -> short content hash, e.g. {"global-rules.md":"a1b2c3d","SOUL.md":"..."}. JSON text in D1. */
  rules_json: string | null;
  /** F175: validated PC metrics as JSON (no receive time yet; recordCheckin adds it). Optional so older callers are unaffected. */
  metrics_json?: string | null;
}

export interface CheckinRow extends CheckinInput {
  first_seen_at: string;
  last_seen_at: string;
}

type StoredCheckin = Omit<CheckinRow, "status"> & { status: CheckinRow["status"] | "retired" };

export interface CheckinView extends CheckinRow {
  observed: "ok" | "warn" | "fail" | "stale";
  age_min: number | null;
  heartbeat_expires_at: number | null;
  /** F175: newest metrics this check-in carried, or null. */
  metrics: PcMetrics | null;
}

function optShort(body: Record<string, unknown>, key: string): string | null {
  const v = body[key];
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string" || !SHORT_RE.test(v.trim())) throw new Error(`invalid_${key}`);
  const trimmed = v.trim();
  if (checkStoreSendPatientData(trimmed).blocked) throw new Error("patient_data_refused");
  return redactSecrets(trimmed);
}

/** Validates a check-in body. Throws Error("invalid_<field>") or Error("patient_data_refused"). */
export function validateCheckin(body: Record<string, unknown>): CheckinInput {
  const agent = typeof body.agent === "string" ? body.agent.trim().toLowerCase() : "";
  if (!ID_RE.test(agent)) throw new Error("invalid_agent");
  const kind = typeof body.kind === "string" && body.kind ? body.kind : "agent";
  if (!CHECKIN_KINDS.has(kind)) throw new Error("invalid_kind");
  const status = typeof body.status === "string" ? body.status : "ok";
  if (!CHECKIN_STATUSES.has(status)) throw new Error("invalid_status");
  const intervalRaw = body.interval_min ?? 30;
  const interval_min = typeof intervalRaw === "number" && Number.isInteger(intervalRaw) ? intervalRaw : NaN;
  if (!(interval_min >= 1 && interval_min <= 1440)) throw new Error("invalid_interval_min");
  let note: string | null = null;
  if (body.note !== undefined && body.note !== null && body.note !== "") {
    if (typeof body.note !== "string") throw new Error("invalid_note");
    const trimmed = body.note.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, CHECKIN_NOTE_MAX);
    if (checkStoreSendPatientData(trimmed).blocked) throw new Error("patient_data_refused");
    note = redactSecrets(trimmed);
  }
  const lane = typeof body.lane === "string" && body.lane ? body.lane : "system";
  if (!CHECKIN_LANES.has(lane)) throw new Error("invalid_lane");
  let rules_json: string | null = null;
  if (body.rules !== undefined && body.rules !== null) {
    const r = body.rules;
    if (typeof r !== "object" || Array.isArray(r)) throw new Error("invalid_rules");
    const entries = Object.entries(r as Record<string, unknown>);
    if (entries.length > RULES_MAX_FILES) throw new Error("invalid_rules");
    const clean: Record<string, string> = {};
    for (const [k, v] of entries.sort(([a], [b]) => a.localeCompare(b))) {
      if (!RULE_KEY_RE.test(k) || typeof v !== "string" || !RULE_HASH_RE.test(v)) throw new Error("invalid_rules");
      clean[k] = v.toLowerCase();
    }
    rules_json = JSON.stringify(clean);
  }
  // Bad metrics never cost the heartbeat: drop them and still record the check-in.
  let metrics: ReturnType<typeof validateMetrics> = null;
  try { metrics = validateMetrics(body.metrics); } catch { metrics = null; }
  return {
    metrics_json: metrics ? JSON.stringify(metrics) : null,
    agent,
    kind,
    lane,
    rules_json,
    host: optShort(body, "host"),
    version: optShort(body, "version"),
    rules_version: optShort(body, "rules_version"),
    status: status as CheckinInput["status"],
    note,
    interval_min,
  };
}

let checkinReadyDb: D1Database | null = null;

async function checkinDb(env: Env): Promise<D1Database | null> {
  const db = await ensureOpsSchema(env);
  if (!db) return null;
  if (checkinReadyDb !== db) {
    await db.prepare(CHECKIN_SCHEMA).run();
    // Tables created before F175 lack metrics_json. D1 has no ADD COLUMN IF NOT EXISTS, so tolerate "duplicate column".
    try {
      await db.prepare("ALTER TABLE agent_checkins ADD COLUMN metrics_json TEXT").run();
    } catch (err) {
      if (!/duplicate column/i.test(err instanceof Error ? err.message : String(err))) throw err;
    }
    checkinReadyDb = db;
  }
  return db;
}

export async function recordCheckin(env: Env, input: CheckinInput, nowMs = Date.now()): Promise<CheckinRow> {
  const db = await checkinDb(env);
  if (!db) throw new Error("ops_db_unavailable");
  const now = new Date(nowMs).toISOString();
  const metrics_json = storeMetrics(parseMetrics(input.metrics_json), nowMs);
  const isSlash = input.agent.includes("/") ? 1 : 0;
  const res = await db
    .prepare(
      `INSERT INTO agent_checkins (agent, kind, host, version, rules_version, status, note, interval_min, lane, rules_json, metrics_json, first_seen_at, last_seen_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE ? = 1
          OR EXISTS (SELECT 1 FROM agent_checkins WHERE agent = ?)
          OR (SELECT COUNT(*) FROM agent_checkins WHERE instr(agent, '/') = 0) < ?
       ON CONFLICT(agent) DO UPDATE SET kind = excluded.kind, host = excluded.host, version = excluded.version,
         rules_version = excluded.rules_version, status = excluded.status, note = excluded.note,
         interval_min = excluded.interval_min, lane = excluded.lane, rules_json = excluded.rules_json,
         metrics_json = COALESCE(excluded.metrics_json, agent_checkins.metrics_json),
         last_seen_at = excluded.last_seen_at`,
    )
    .bind(
      input.agent, input.kind, input.host, input.version, input.rules_version, input.status, input.note,
      input.interval_min, input.lane, input.rules_json, metrics_json, now, now,
      isSlash, input.agent, CHECKIN_MAX_AGENTS,
    )
    .run();
  const stored = await db.prepare("SELECT first_seen_at FROM agent_checkins WHERE agent = ?").bind(input.agent).first<{ first_seen_at: string }>();
  if (res.meta?.changes === 0 && !stored) throw new Error("too_many_agents");
  await settleCheckinMemory(env, input, now);
  return { ...input, metrics_json, first_seen_at: stored?.first_seen_at ?? now, last_seen_at: now };
}

/** A check-in is stale once twice its expected interval has passed with no new heartbeat. Backups have their own limits. */
export function observeCheckin(row: CheckinRow, nowMs: number): CheckinView {
  const seen = Date.parse(row.last_seen_at);
  const ageMs = Number.isFinite(seen) ? nowMs - seen : NaN;
  const age_min = Number.isFinite(ageMs) ? Math.max(0, Math.round(ageMs / 60000)) : null;
  const expiresAt = seen + (reportedBackupLimitMs(row.agent) ?? row.interval_min * 2 * 60_000);
  const valid = Number.isFinite(expiresAt) && ageMs >= 0;
  const stale = !valid || nowMs > expiresAt;
  return { ...row, observed: stale ? "stale" : row.status, age_min, heartbeat_expires_at: valid ? expiresAt : null, metrics: parseMetrics(row.metrics_json) };
}

export async function listCheckins(env: Env, nowMs = Date.now(), { includeRetiredProof = false } = {}): Promise<CheckinView[] | null> {
  const db = await checkinDb(env);
  if (!db) return null;
  const res = await db.prepare("SELECT * FROM agent_checkins WHERE instr(agent, '/') = 0 AND agent <> ? AND (? OR status <> 'retired') ORDER BY agent LIMIT ?")
    .bind(MINOR_ALERTS_ID, Number(includeRetiredProof), CHECKIN_MAX_AGENTS).all<StoredCheckin>();
  return (res.results || []).map(({ status, ...row }) => status === "retired"
    // Let the incident cycle close the synthetic incident through its normal recovery path.
    ? { ...row, status: "ok", observed: "ok", age_min: null, heartbeat_expires_at: null, metrics: null }
    : observeCheckin({ ...row, status }, nowMs));
}

/** `placeKey` is true only when the caller proved itself with its own per-place key. */
export async function handleCheckinPost(request: Request, env: Env, placeKey = false): Promise<Response> {
  let body: Record<string, unknown> | null;
  try {
    body = await parseBoundedJsonObject(request, 16384);
  } catch {
    return jsonResponse({ error: "invalid_json" }, 400);
  }
  if (!body || typeof body !== "object") return jsonResponse({ error: "invalid_json" }, 400);
  if (body.agent === B8_PROOF_ID && body.status === "retired") {
    if (typeof body.last_seen_at !== "string" || !Number.isFinite(Date.parse(body.last_seen_at))) {
      return jsonResponse({ error: "invalid_last_seen_at" }, 400);
    }
    try {
      const db = await checkinDb(env);
      if (!db) return jsonResponse({ error: "ops_db_unavailable" }, 503);
      // An older run's cleanup must leave a newer run's heartbeat intact.
      const result = await db.prepare("UPDATE agent_checkins SET status = 'retired' WHERE agent = ? AND kind = 'connection' AND last_seen_at = ?")
        .bind(B8_PROOF_ID, body.last_seen_at).run();
      return result.meta.changes ? jsonResponse({ ok: true }) : jsonResponse({ error: "proof_checkin_changed" }, 409);
    } catch {
      return jsonResponse({ error: "ops_db_unavailable" }, 503);
    }
  }
  if (body?.kind === "admin-audit") return handleAdminAuditCheckin(body, env);
  if (isRulesFingerprint(body)) {
    const fingerprint = validateRulesFingerprint(body);
    if (!fingerprint) return jsonResponse({ error: "invalid_rules_fingerprint" }, 400);
    try {
      const db = await checkinDb(env);
      if (!db) return jsonResponse({ error: "ops_db_unavailable" }, 503);
      if (!await storeRulesFingerprint(db, fingerprint.report)) {
        return jsonResponse({ error: "too_many_rules_hosts" }, 429);
      }
      return jsonResponse({ ok: true, agent: RULES_SOURCE_ID });
    } catch {
      return jsonResponse({ error: "ops_db_unavailable" }, 503);
    }
  }
  if (isLiveReport(body)) {
    // The shared token could speak for any place, so it can't report what a place is running.
    if (!placeKey) return jsonResponse({ error: "place_key_required" }, 403);
    const result = await handleLiveReport(env, body);
    return jsonResponse(result.body, result.status);
  }
  let input: CheckinInput;
  try {
    input = validateCheckin(body);
  } catch (err) {
    const code = err instanceof Error ? err.message : "invalid";
    return jsonResponse({ error: code }, code === "patient_data_refused" ? 422 : 400);
  }
  try {
    const row = await recordCheckin(env, input);
    return jsonResponse({ ok: true, agent: row.agent, last_seen_at: row.last_seen_at });
  } catch (err) {
    const code = err instanceof Error ? err.message : "error";
    return jsonResponse({ error: code }, code === "too_many_agents" ? 429 : 503);
  }
}

export async function handleCheckinGet(url: URL, env: Env): Promise<Response> {
  const view = url.searchParams.get("view");
  if (url.searchParams.get("id") !== RULES_SOURCE_ID || (view !== "reports" && view !== "canary" && view !== "manifest")) {
    return jsonResponse({ error: "not_found" }, 404);
  }
  if (view === "manifest") {
    // Without the read-only rules token the private ai-rules repo cannot be read: report that plainly (not 503).
    if (!(await readRulesToken(env))) return jsonResponse({ error: "rules_manifest_not_configured", hint: "GITHUB_RULES_READ_TOKEN is not set" }, 404);
    const manifest = await getHubState(env).getExpectedRulesManifest().catch(() => null);
    return manifest
      ? jsonResponse({ manifest_sha256: manifest })
      : jsonResponse({ error: "rules_manifest_unavailable" }, 503);
  }
  try {
    const db = await checkinDb(env);
    if (!db) return jsonResponse({ error: "ops_db_unavailable" }, 503);
    if (view === "reports") return jsonResponse(await listRulesFingerprints(db));
    if (!env.CLOUD_RULES_CANARY_HOST) return jsonResponse({ error: "canary_host_unconfigured" }, 503);
    const receipt = await readCanaryReceipt(db, env.CLOUD_RULES_CANARY_HOST.toLowerCase());
    return receipt ? jsonResponse(receipt) : jsonResponse({ error: "canary_report_not_found" }, 404);
  } catch {
    return jsonResponse({ error: "ops_db_unavailable" }, 503);
  }
}

type Tile = { ok: boolean; as_of: string | null; error?: string };

async function safe<T>(fn: () => Promise<T>): Promise<{ value: T | null; error?: string }> {
  try {
    return { value: await fn() };
  } catch (err) {
    return { value: null, error: redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 120) };
  }
}

/** What each place holds against what is approved. Null when the receipts can't be read. */
async function readTracker(env: Env, checkins: readonly CheckinView[], changes: Awaited<ReturnType<typeof listChangeFeedWindow>> | null, nowMs: number) {
  const receipts = await listLiveReceipts(env);
  if (!receipts) return null;
  const source = checkins.find((c) => c.agent === RULES_SOURCE_ID && c.kind === "source" && c.observed === "ok");
  let rulesHash: string | null = null;
  try {
    const hash = (JSON.parse(source?.rules_json ?? "{}") as Record<string, unknown>)["core.md"];
    if (typeof hash === "string") rulesHash = hash;
  } catch {
    // An unreadable source stays null, which the tracker shows as "can't be read" rather than current.
  }
  return computeTracker({ receipts, rulesHash, merges: changes?.items ?? [], truncated: changes?.truncated ?? [] }, nowMs);
}

/** A job that ran but wrote "RESULT: FAIL" in its note must not show as fine. Display only: alerts keep their own rules. */
function failedByItsNote(row: CheckinView): CheckinView {
  if (row.observed !== "ok") return row;
  if (/^\s*RESULT:\s*FAIL/i.test(row.note ?? "")) return { ...row, observed: "fail" };
  return didNothing(row) ? { ...row, observed: "warn" } : row;
}

/**
 * A timed job whose note counts its own work and every count is zero ("uploaded 0") ran but did nothing, so it must
 * not look healthy. "0 failing" and "0 errors" are good news, one real count anywhere clears it, and so does a note
 * saying everything was already done.
 */
export function didNothing(row: Pick<CheckinView, "kind" | "note">): boolean {
  if (row.kind !== "timer" && row.kind !== "service") return false;
  if (/\balready\b|\bup to date\b|\bnothing new\b/i.test(row.note ?? "")) return false;
  const done = "uploaded|copied|saved|synced|sent|processed|backed up|written|delivered|indexed|exported";
  const counts = [...(row.note ?? "").matchAll(new RegExp(`\\b(?:${done})[:=]?\\s+(\\d+)\\b|\\b(\\d+)\\s+(?:\\w+\\s+)?(?:${done})\\b`, "gi"))].map((m) => Number(m[1] ?? m[2]));
  return counts.length > 0 && counts.every((n) => n === 0);
}

/**
 * Most connections have no daily test of their own, but many already report another way. Adds that newer evidence as
 * `seen`, so the page needn't call them "not set up". The daily test's own state is left as it is.
 */
export function withOtherEvidence(daily: unknown, checkins: readonly CheckinView[], monitors: readonly { target: string; status: string; last_checked_at: string | null }[]) {
  const report = daily as { connections?: { id: string; state: string }[] } | null;
  if (!report || !Array.isArray(report.connections)) return daily;
  return { ...report, connections: report.connections.map((c) => {
    if (c.state !== "unconfigured") return c;
    const row = checkins.find((r) => r.agent === c.id && r.last_seen_at);
    if (row) return { ...c, seen: { state: row.observed, at: row.last_seen_at } };
    const wanted = c.id === "gmail" ? "my-mail-personal" : `my-${c.id}`;
    const mon = monitors.find((m) => (m.target === c.id || m.target === wanted) && m.last_checked_at);
    return mon ? { ...c, seen: { state: mon.status, at: mon.last_checked_at } } : c;
  }) };
}

/** Read-only summary for the hub page. */
export async function buildHubSummary(env: Env, nowMs = Date.now(), owner = false) {
  const nowIso = new Date(nowMs).toISOString();
  const [stuckRes, checkins, summary, estop, backups, cache, changes, changeWindow, incidentList, backupsOpen, realDrill, registryStatus, daily, money, taskAuth, dependencyWatch, answers, paperclipCopy, credits, nightlyBackup, rulesLag, jobs] = await Promise.all([
    safe(() => getHubState(env).getInboxStuck(nowMs)),
    safe(() => listCheckins(env, nowMs)),
    safe(() => getHubState(env).getSummary()),
    safe(() => readStopGate(env, nowMs)),
    safe(() => listNewestBackupsPerKind(env)),
    safe(() => readPaperclipIssueCache(env)),
    safe(() => listChanges(env, nowMs)),
    safe(() => listChangeFeedWindow(env, nowMs, DEPLOY_TARGETS)),
    safe(() => listOpenIncidents(env)),
    readBackupsOpen(env, nowMs),
    readRealDrill(env, nowMs),
    readRegistryStatus(env, nowMs),
    safe(() => readHubDailyReport(env)),
    safe(() => moneyForHub(env, nowMs)),
    safe(() => getHubState(env).paperclipKeyRejected("tasks")),
    safe(() => dependencyWatchForHub(env)),
    readAgentAnswers(env, nowMs),
    safe(() => readPaperclipBackupView(env, nowMs)),
    AgentCredits.load(env),
    readPaperclipBackupObservation(env, nowMs),
    readRulesLag(env, nowMs),
    owner ? safe(() => jobsForHub(env, nowMs)) : Promise.resolve(null),
  ]);

  const allCheckins = (checkins.value ?? []).map((c) => failedByItsNote(withAnswer(c, answers)));
  const agentItems = allCheckins.filter((a) => a.kind !== "connection" && a.kind !== "service" && !isPhaseCheckin(a) && !isDocsRegisterCheckin(a));
  if (!agentItems.some((a) => a.agent === RULES_SOURCE_ID && a.kind === "source")) {
    agentItems.push(observeCheckin({
      ...validateCheckin({ agent: RULES_SOURCE_ID, kind: "source" }),
      first_seen_at: "",
      last_seen_at: "",
    }, nowMs));
  }
  // Shown amber beside the check-ins only while a place is behind; nothing is stored or sent.
  for (const lag of rulesLag) {
    agentItems.push(observeCheckin({
      ...validateCheckin({ agent: `rules-${lag.place}`, kind: "timer", status: "warn", note: lag.note, interval_min: 1440 }),
      first_seen_at: lag.as_of,
      last_seen_at: nowIso,
    }, nowMs));
  }
  const agents: Tile & { items: CheckinView[]; stale: number; failing: number } = {
    ok: agentItems.length > 0 && agentItems.every((a) => a.observed === "ok"),
    as_of: nowIso,
    items: agentItems,
    stale: agentItems.filter((a) => a.observed === "stale").length,
    failing: agentItems.filter((a) => a.observed === "fail").length,
    ...(checkins.error || checkins.value === null ? { error: checkins.error ?? "ops_db_unavailable" } : {}),
  };
  const docsRow = allCheckins.find(isDocsRegisterCheckin);
  const docs_register = buildDocsRegisterView(docsRow, nowMs);
  const rules = compareRules(allCheckins.filter((c) => !isDocsRegisterCheckin(c)), nowIso);
  const connectionCheckins = allCheckins.filter((a) => a.kind === "connection" || a.kind === "service");

  const monitorRows = new Map((summary.value?.monitors ?? []).map((m) => [m.target, m]));
  const configuredTargets = env.PAPERCLIP_PUBLIC_URL ? buildMonitorTargets(env) : [];
  const targets = new Set([...configuredTargets.map((t) => t.name), ...monitorRows.keys()]);
  const monitorItems = [...targets].flatMap((target) => {
    const row = monitorRows.get(target);
    const status = row ? observedMonitorStatus(row, nowMs) : "unknown";
    return status === "retired" ? [] : [{ target, status, last_checked_at: row?.last_checked_at ?? null, impact: impactFor(target) }];
  });
  const newestCheck = monitorItems.map((m) => m.last_checked_at).filter(Boolean).sort().pop() ?? null;
  const monitors: Tile & { items: typeof monitorItems; up: number } = {
    ok: summary.value !== null && monitorItems.every((m) => m.status === "up"),
    as_of: newestCheck,
    items: monitorItems,
    up: monitorItems.filter((m) => m.status === "up").length,
    ...(summary.error ? { error: summary.error } : {}),
  };

  const connItems = [
    ...monitorItems.map((m) => ({ name: m.target, source: "monitor", impact: m.impact, via: "edge monitor", lane: "system", status: m.status === "up" ? "ok" : m.status === "stale" || m.status === "unknown" ? "stale" : m.status === "degraded" ? "warn" : "fail", as_of: m.last_checked_at, heartbeat_expires_at: m.last_checked_at ? Date.parse(m.last_checked_at) + monitorMaxAgeMs(m.target) : null })),
    ...connectionCheckins.map((c) => ({ name: c.agent, source: "checkin", impact: impactFor(c.agent), via: c.host ?? "check-in", lane: c.lane, status: c.observed, as_of: c.last_seen_at, heartbeat_expires_at: c.heartbeat_expires_at })),
  ];
  const connections: Tile & { items: typeof connItems; ok_count: number } = {
    ok: summary.value !== null && checkins.value !== null && connItems.every((c) => c.status === "ok"),
    as_of: nowIso,
    items: connItems,
    ok_count: connItems.filter((c) => c.status === "ok").length,
  };

  const stuckV = stuckRes.value;
  const deadLetterBacklog = await readQueueBacklog(env.RECOVERY_QUEUE);
  const queueUnreadable = Boolean(env.RECOVERY_QUEUE) && deadLetterBacklog === null;
  const inbox: Tile & { queued: number | null; expired_ttl: number | null; dead_letter: number | null; stuck: { count: number | null; oldest_age_min: number | null }; stuck_breakdown: InboxStuckBreakdown | null } = {
    ok: summary.value !== null && (summary.value.inboxQueued ?? 0) <= 50 && stuckV?.count === 0 && (!env.RECOVERY_QUEUE || deadLetterBacklog === 0),
    ...(queueUnreadable ? { error: "queue_metrics_unavailable" } : {}),
    as_of: nowIso,
    queued: summary.value?.inboxQueued ?? null,
    expired_ttl: summary.value && "inboxExpired" in summary.value ? (summary.value.inboxExpired ?? null) : null,
    dead_letter: deadLetterBacklog,
    // null = the check failed; never report that as 0 stuck.
    stuck: { count: stuckV?.count ?? null, oldest_age_min: stuckV?.oldestAgeMs == null ? null : Math.round(stuckV.oldestAgeMs / 60000) },
    stuck_breakdown: stuckV?.breakdown ?? null,
  };

  const estopTile: Tile & { stopped: boolean; reason: string | null } = {
    ok: estop.value !== null && !estop.value.stopped && !estop.value.corrupt,
    as_of: nowIso,
    stopped: estop.value ? Boolean(estop.value.stopped || estop.value.corrupt) : true,
    reason: estop.value?.stopped ? redactSecrets(String(estop.value.reason || "")).slice(0, 120) : null,
  };

  // Only regular copies count: a one-off copy taken before a change must not turn a late schedule green.
  const allBackups = backups.value ?? [];
  const newest = newestRegular(allBackups);
  const backupAgeH = newest ? (nowMs - Date.parse(newest.created_at)) / 3600000 : null;
  const backupKindRows = backupKinds(allBackups, nowMs);
  const regularKinds = new Set(
    allBackups
      .filter((s) => newestRegular([s]) !== null)
      .map((s) => backupKindOf(s.label)),
  );
  const backupMaxAgeH =
    newest && regularKinds.size > 0 && [...regularKinds].every((k) => backupMaxAgeHours(k) === WEEKLY_BACKUP_MAX_AGE_H)
      ? WEEKLY_BACKUP_MAX_AGE_H
      : BACKUP_MAX_AGE_H;
  const copies: ReturnType<typeof backupKinds> = [...backupKindRows, ...(paperclipCopy.value ? [paperclipCopy.value] : [])];
  // "unread" names a copy whose state could not be read, so a missing row never looks like "all on time".
  const unread = paperclipCopy.value ? [] : ["paperclip"];
  const backupTile: Tile & { unread: string[]; max_age_hours: number; newest_at: string | null; age_hours: number | null; kinds: ReturnType<typeof backupKinds> } = {
    ok: backupAgeH !== null && backupAgeH <= backupMaxAgeH && unread.length === 0 && copies.every((k) => !k.stale),
    unread,
    as_of: nowIso,
    kinds: copies,
    newest_at: newest?.created_at ?? null,
    age_hours: backupAgeH === null ? null : Math.round(backupAgeH * 10) / 10,
    max_age_hours: backupMaxAgeH,
    ...(backups.error ? { error: backups.error } : {}),
  };

  const libraryDailyRow = allCheckins.find((c) => c.agent === "library-daily-test") ?? null;
  const libraryMonitor = monitorItems.find((m) => m.target === "clinical-rag") ?? null;
  const libraryTools = monitorItems.find((m) => m.target === "clinical-rag-tools") ?? null;
  const libraryPcSearch = monitorItems.find((m) => m.target === "clinical-rag-search") ?? null;
  const libraryPublicSearch =monitorItems.find((m) => m.target === "clinical-rag-public-search") ?? null;
  const libraryPrivateSearch = monitorItems.find((m) => m.target === "clinical-rag-private-search") ?? null;
  const library = {
    binding_configured: Boolean(env.PUBLIC_RAG_SEARCH),
    written_answers_off: env.RAG_WRITTEN_ANSWERS === "off",
    monitor_status: libraryMonitor?.status ?? null,
    tools_status: libraryTools?.status ?? null,
    pc_search_status: libraryPcSearch?.status ?? null,
    public_search_status:libraryPublicSearch?.status ?? null,
    private_search_status: libraryPrivateSearch?.status ?? null,
    daily_test: libraryDailyRow
      ? { status: libraryDailyRow.observed, last_seen_at: libraryDailyRow.last_seen_at, note: libraryDailyRow.note }
      : null,
  };

  const byStatus: Record<string, number> = {};
  for (const issue of cache.value?.issues ?? []) {
    const s = issue.status || "unknown";
    byStatus[s] = (byStatus[s] ?? 0) + 1;
  }
  const paperclip: Tile & { by_status: Record<string, number>; total: number | null; error_code?: string } = {
    ok: !taskAuth.value && cache.value !== null && (byStatus.blocked ?? 0) === 0,
    as_of: cache.value ? new Date(cache.value.built_at).toISOString() : null,
    by_status: byStatus,
    total: cache.value?.count ?? null,
    ...(taskAuth.value ? { error: PAPERCLIP_KEY_REJECTED, error_code: PAPERCLIP_AUTH_ERROR }
      : cache.value === null ? { error: cache.error ?? "cache_empty" } : {}),
  };

  const tiles = { agents, connections, rules, monitors, inbox, estop: estopTile, backups: backupTile, paperclip };
  const problems = Object.entries(tiles)
    .filter(([, t]) => !t.ok)
    .map(([k]) => k);
  const snapshot = needsSnapshot(cache.value ?? null, nowMs);
  const prompts = pendingPrompts(snapshot.approvals, nowMs);
  const agent_work = agentWorkView(answers);
  const needs_full = collectNeedsYou({
    agentWork: agent_work.items,
    checkins: allCheckins,
    issues: snapshot.issues,
    issuesKnown: snapshot.issuesKnown,
    prompts,
    backupAgeHours: backupAgeH === null ? null : Math.round(backupAgeH * 10) / 10,
    backupMaxAgeHours: backupMaxAgeH,
    estopStopped: estop.value ? Boolean(estop.value.stopped || estop.value.corrupt) : null,
  });
  const needs_you = truncateNeedsYou(needs_full);
  return {
    // Full actionable needs for the agent brief. Hub JSON strips this so the page still shows the display slice.
    needs_you_all: needs_full.items,
    ok: problems.length === 0,
    generated_at: nowIso,
    problems,
    tiles,
    library,
    docs_register,
    backups_open: backupsOpen,
    nightly_backup: nightlyBackup,
    real_restore_drill: realDrill,
    registry_status: registryStatus,
    registry,
    needs_you: { ...needs_you, items: withReasons(needs_you.items) },
    decisions: {
      ...decisionBatch(needs_full.items),
      expires_at: cache.value ? cache.value.built_at + NEEDS_YOU_MAX_AGE_MS : null,
    },
    owner_tasks: owner ? needs_full.owner_tasks : { known: false, items: [] },
    agent_work,
    pc_health: pcHealth(allCheckins, nowMs),
    system_map: systemMap(registry as unknown as Record<string, unknown>, allCheckins, monitorItems, {
      dailyChecks: daily.value as DailyChecksLite | null,
      agentWork: agent_work,
      nowMs,
    }),
    open_work: buildOpenWork(cache.value, nowMs, owner),
    prompts,
    incidents: incidentList.value ?? { open: [], ...(incidentList.error ? { error: incidentList.error } : {}) },
    plan: phaseStatus(allCheckins),
    parked_agents: PARKED_AGENTS,
    credits: { out: credits.current(nowMs, (name, lastRunMs) => oldestWaitingWork(cache.value ?? null, name, lastRunMs, nowMs)), log: credits.recentLog(10) },
    expiry: mergeRegistryExpiry(expiryRadar(registry as unknown as Record<string, unknown>, nowMs), registryStatus),
    changes: changes.value
      ? { ...changes.value, ...(changes.error ? { error: changes.error } : {}) }
      : { as_of: nowIso, items: [], error: changes.error ?? "unavailable" },
    deployGap: changeWindow.value
      ? { as_of: nowIso, items: computeDeployGap(changeWindow.value.items, { commit: env.HUB_BUILD_COMMIT, at: env.HUB_BUILD_COMMIT_AT }, changeWindow.value.since, DEPLOY_TARGETS, changeWindow.value.truncated), ...(changeWindow.value.error ? { error: changeWindow.value.error } : {}) }
      : { as_of: nowIso, items: [], error: changeWindow.error ?? "unavailable" },
    daily_checks: withOtherEvidence(daily.value, allCheckins, monitorItems),
    // Private job names and purposes: josh's own signed-in page only.
    ...(jobs ? { jobs: jobs.value } : {}),
    money: money.value,
    // Display only: whether the outside watch (Healthchecks.io dead-man ping) secret is set. Never its value.
    outside_watch: { state: outsideWatchState(env) },
    dependency_watch: dependencyWatch.value,
    capabilities: buildCapabilityMap(allCheckins, nowIso),
    actions_enabled: actionsEnabled(env),
  };
}

/**
 * Rules alignment: every agent that reports rule-file hashes is compared with the canonical source
 * (check-in id "ai-rules", kind "source"). A file is "drift" when the hash differs, "missing" when the
 * source has it but the agent did not report it. Agents that report no hashes are "unreported".
 */
export function compareRules(rows: CheckinView[], nowIso: string) {
  const parse = (j: string | null): Record<string, string> | null => {
    if (!j) return null;
    try {
      const v = JSON.parse(j);
      if (!v || typeof v !== "object" || Array.isArray(v)) return null;
      if (!Object.entries(v).every(([path, hash]) => RULE_KEY_RE.test(path) && typeof hash === "string" && RULE_HASH_RE.test(hash))) return null;
      return v as Record<string, string>;
    } catch {
      return null;
    }
  };
  const source = rows.find((r) => r.agent === RULES_SOURCE_ID && r.kind === "source") ?? null;
  const canonical = source ? parse(source.rules_json) : null;
  const reports = rows.filter((r) => isRulesTrackedAgent(r));
  const items = reports.map((r) => {
    const mine = parse(r.rules_json);
    if (!mine) return { agent: r.agent, state: "unreported" as const, drift: [] as string[], missing: [] as string[], rules_version: r.rules_version };
    if (!canonical) return { agent: r.agent, state: "no_source" as const, drift: [], missing: [], rules_version: r.rules_version };
    const drift = Object.keys(mine).filter((k) => Object.hasOwn(canonical, k) && !sameFingerprint(canonical[k], mine[k]));
    const missing = Object.keys(canonical).filter((k) => !Object.hasOwn(mine, k));
    return { agent: r.agent, state: drift.length ? ("drift" as const) : missing.length ? ("missing" as const) : ("aligned" as const), drift, missing, rules_version: r.rules_version };
  });
  const byFamily = new Map<string, { path: string; hash: string }[]>();
  for (const [path, hash] of Object.entries(canonical ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    const slash = path.indexOf("/");
    const family = slash > 0 ? path.slice(0, slash + 1) : "";
    const file = { path, hash: hash.slice(0, 12) };
    const files = byFamily.get(family);
    if (files) files.push(file);
    else byFamily.set(family, [file]);
  }
  const families = [...byFamily].sort(([a], [b]) => a.localeCompare(b))
    .map(([family, files]) => ({ family: family || "Root files", files }));
  const byAgent = new Map(items.map((item, i) => [item.agent, { item, as_of: reports[i].last_seen_at }]));
  const agentIds = new Set([...registry.agents.map((a) => a.id), ...byAgent.keys()]);
  const family_agents = [...agentIds].sort().map((agent) => {
    const report = byAgent.get(agent);
    const drift = new Set(report?.item.drift);
    const missing = new Set(report?.item.missing);
    const states = families.map(({ files }) => {
      if (!report || report.item.state === "unreported" || report.item.state === "no_source") return "unknown";
      const differs = files.some(({ path }) => drift.has(path));
      const absent = files.some(({ path }) => missing.has(path));
      if (differs && absent) return "differ_and_missing";
      if (differs) return "differ";
      return absent ? "missing" : "match";
    });
    return { agent, as_of: report?.as_of ?? null, states };
  });
  return {
    ok: canonical !== null && items.length > 0 && items.every((i) => i.state === "aligned"),
    as_of: source ? source.last_seen_at : nowIso,
    source_version: source?.rules_version ?? null,
    source_files: canonical ? Object.keys(canonical).length : 0,
    items,
    families,
    family_agents,
    ...(canonical ? {} : { error: "no canonical ai-rules check-in yet" }),
  };
}

/** Hub v3 (JOSA-942): rules check, docs index and extras. Counts, paths and statuses only. */
export async function buildHubV3(env: Env, nowMs = Date.now()) {
  const nowIso = new Date(nowMs).toISOString();
  const [checkins, cache, backups, estop] = await Promise.all([
    safe(() => listCheckins(env, nowMs)),
    safe(() => readPaperclipIssueCache(env)),
    safe(() => listNewestBackupsPerKind(env)),
    safe(() => readStopGate(env, nowMs)),
  ]);
  const rows = checkins.value ?? [];
  const issues = cache.value?.issues ?? [];
  const repairs = repairsFromIssues(issues);
  const rules = await safe(() => loadRulesReport(env, rows, repairs, nowMs));
  const db = await rulesDb(env).catch(() => null);
  const shaRows = db ? ((await db.prepare("SELECT path, sha FROM rule_source WHERE stale = 0 LIMIT 600").all<{ path: string; sha: string }>()).results ?? []) : [];
  const docs = await safe(() => loadDocsReport(env, new Map(shaRows.map((r) => [r.path, r.sha] as const)), nowMs));
  const threads = openThreads(issues, 40, cache.value != null);
  const newest = newestRegular(backups.value ?? []);
  const agentItems = rows.filter((a) => a.kind === "agent" || a.kind === "host" || a.kind === "timer");
  const review =
    rules.value && docs.value
      ? weeklyReview({
          nowIso,
          rules: rules.value,
          docs: docs.value,
          threads,
          agentsStale: agentItems.filter((a) => a.observed === "stale").length,
          agentsFailing: agentItems.filter((a) => a.observed === "fail").length,
          backupAgeHours: newest ? Math.round(((nowMs - Date.parse(newest.created_at)) / 3600000) * 10) / 10 : null,
          backupMaxAgeHours: newest ? backupMaxAgeHours(backupKindOf(newest.label)) : BACKUP_MAX_AGE_H,
          backupKinds: backupKinds(backups.value ?? [], nowMs),
          estopStopped: estop.value ? Boolean(estop.value.stopped || estop.value.corrupt) : true,
        })
      : null;
  return {
    generated_at: nowIso,
    rules: rules.value,
    rules_error: rules.error ?? null,
    docs: docs.value,
    docs_error: docs.error ?? null,
    threads,
    review,
    needs_rules: rulesNeeds(rules.value),
    breaks_if_down: Object.keys(IMPACTS).map((id) => ({ match: id, breaks: impactFor(id) })),
    not_connected: NOT_CONNECTED,
  };
}

/** Cron step: pull fingerprints (no token = waiting), keep drift timers current, open at most one overdue-docs task. */
/**
 * Pull, not push: when the hub's own GitHub pull of BigSimmo/ai-rules is fresh, it stands in as the canonical
 * "ai-rules" source check-in (kind "source"). last_seen_at is the PULL time, so a pull that stops working lets the
 * heartbeat go stale and the existing incident alerts as before. A newer pushed check-in is never overwritten.
 */
export async function publishPulledSourceCheckin(env: Env, source: { state: string; version: string | null; fetched_at: string | null }, nowMs = Date.now()): Promise<boolean> {
  if (source.state !== "ok" || !source.fetched_at || !source.version) return false;
  const fetchedMs = Date.parse(source.fetched_at);
  if (!Number.isFinite(fetchedMs) || nowMs - fetchedMs > PULLED_SOURCE_MAX_AGE_MS) return false;
  const rdb = await rulesDb(env);
  const db = await checkinDb(env);
  if (!rdb || !db) return false;
  const rows = (await rdb.prepare("SELECT path, sha FROM rule_source WHERE stale = 0 ORDER BY path LIMIT 600").all<{ path: string; sha: string }>()).results ?? [];
  const files: Record<string, string> = {};
  for (const r of rows) if (RULE_KEY_RE.test(r.path) && RULE_HASH_RE.test(r.sha)) files[r.path] = r.sha.toLowerCase();
  if (Object.keys(files).length === 0) return false;
  const note = "Pulled from GitHub by the hub (no push needed).";
  await db.prepare(
    `INSERT INTO agent_checkins (agent, kind, host, version, rules_version, status, note, interval_min, lane, rules_json, first_seen_at, last_seen_at)
     VALUES (?, 'source', 'edge-hub-pull', NULL, ?, 'ok', ?, 30, 'system', ?, ?, ?)
     ON CONFLICT(agent) DO UPDATE SET kind = 'source', host = excluded.host, rules_version = excluded.rules_version,
       status = 'ok', note = excluded.note, interval_min = excluded.interval_min, rules_json = excluded.rules_json,
       last_seen_at = excluded.last_seen_at
     WHERE excluded.last_seen_at > agent_checkins.last_seen_at`,
  ).bind(RULES_SOURCE_ID, source.version, note, JSON.stringify(files), source.fetched_at, source.fetched_at).run();
  return true;
}

/** Zero-cost D1 self-check-in for the Edge Hub worker itself, called from the 5-min cron. Respects the 200-ID cap. */
export async function recordEdgeSelfCheckins(env: Env, nowMs = Date.now()): Promise<{ recorded: string[]; skipped: string[] }> {
  const entries = [
    { agent: "edge-hub", kind: "connection", host: "cloudflare-edge", status: "ok", interval_min: 10, lane: "system", note: "Edge Hub 5-min cron active" },
    { agent: "cloudflare-edge", kind: "service", host: "cloudflare-edge", status: "ok", interval_min: 10, lane: "system", note: "Cloudflare Edge Hub worker active" },
  ] as const;
  const recorded: string[] = [];
  const skipped: string[] = [];
  for (const entry of entries) {
    try {
      await recordCheckin(env, validateCheckin(entry as unknown as Record<string, unknown>), nowMs);
      recorded.push(entry.agent);
    } catch (err) {
      const code = err instanceof Error ? err.message : String(err);
      if (code === "too_many_agents" || code === "ops_db_unavailable") {
        skipped.push(entry.agent);
        continue;
      }
      throw err;
    }
  }
  return { recorded, skipped };
}

export async function hubV3Cycle(env: Env, opts: { hourly: boolean; onHourlyFailure?: () => void }, nowMs = Date.now()) {
  const source = await refreshRulesSource(env, { nowMs });
  await publishPulledSourceCheckin(env, source, nowMs).catch(() => false);
  const checkins = await listCheckins(env, nowMs);
  const drift = checkins === null ? { differing: 0 } : await reconcileRuleDrift(env, checkins, nowMs);
  // Tracking only: a fault here must not stop the rules or docs checks.
  await listChangeFeedWindow(env, nowMs, DEPLOY_TARGETS)
    .then((changes) => readTracker(env, checkins ?? [], changes, nowMs))
    .then(async (rows) => {
      if (!rows) return;
      await updateBehindSince(env, rows, nowMs);
      await saveTracker(env, rows, nowMs);
    })
    .catch(() => undefined);
  let docs: Awaited<ReturnType<typeof checkDocsOverdue>> | null = null;
  if (opts.hourly) {
    await updateRulesLag(env, checkins ?? [], nowMs).catch(() => 0);
  }
  if (opts.hourly && (await settingOn(env, "job_docs"))) {
    const cache = await readPaperclipIssueCache(env).catch(() => null);
    docs = await checkDocsOverdue(env, cache ? cache.issues : null, nowMs).catch((err) => {
      opts.onHourlyFailure?.();
      throw err;
    });
  }
  return { source: source.state, drift: drift.differing, docs: docs?.outcome ?? "skipped" };
}

async function postJson(request: Request, max: number): Promise<Record<string, unknown> | Response> {
  try {
    const body = await parseBoundedJsonObject(request, max);
    if (!body || typeof body !== "object") return jsonResponse({ error: "invalid_json" }, 400);
    return body;
  } catch {
    return jsonResponse({ error: "invalid_json" }, 400);
  }
}

const errStatus = (code: string) => (code === "patient_data_refused" ? 422 : code === "too_many_docs" ? 429 : code === "ops_db_unavailable" ? 503 : 400);

/** POST /api/rules-check {agent, check: "working"|"consistent", results: {file: "pass"|"fail"}, detail?} (Bearer). */
export async function handleRuleResultsPost(request: Request, env: Env): Promise<Response> {
  const body = await postJson(request, 16384);
  if (body instanceof Response) return body;
  try {
    const n = await recordRuleResults(env, validateRuleResults(body));
    return jsonResponse({ ok: true, recorded: n });
  } catch (err) {
    const code = err instanceof Error ? err.message : "error";
    return jsonResponse({ error: code }, errStatus(code));
  }
}

/** POST /api/rules-manual {key, label, ticked} (Bearer). The manual tick for josh's Claude preferences. */
export async function handleRuleManualPost(request: Request, env: Env): Promise<Response> {
  const body = await postJson(request, 1024);
  if (body instanceof Response) return body;
  try {
    await setManualTick(env, String(body.key ?? ""), String(body.label ?? ""), body.ticked === true);
    return jsonResponse({ ok: true });
  } catch (err) {
    const code = err instanceof Error ? err.message : "error";
    return jsonResponse({ error: code }, errStatus(code));
  }
}

/** POST /api/docs {id, shelf, title, owner, last_verified?, review_by, link?, source_path?, source_sha?} (Bearer). */
export async function handleDocPost(request: Request, env: Env): Promise<Response> {
  const body = await postJson(request, 2048);
  if (body instanceof Response) return body;
  try {
    const doc = validateDoc(body);
    await upsertDoc(env, doc);
    return jsonResponse({ ok: true, id: doc.id });
  } catch (err) {
    const code = err instanceof Error ? err.message : "error";
    return jsonResponse({ error: code }, errStatus(code));
  }
}

/** POST /api/rules-refresh (Bearer): force the GitHub pull now. Waiting = no token bound. */
export async function handleRulesRefreshPost(env: Env): Promise<Response> {
  const meta = await refreshRulesSource(env, { force: true });
  return jsonResponse({ ok: meta.state === "ok", state: meta.state, version: meta.version, error: meta.error });
}

/** On the hub hostname only the hub page, its read-only JSON routes, the PWA assets and /health are served. */
export function hubHostRouteAllowed(method: string, path: string): boolean {
  if ((path === ALERTS_API_PATH || path === HUB_SETTINGS_PATH) && method === "POST") return true;
  if (path === HUB_BOARDS_PATH) return method === "GET" || method === "POST";
  if (path === HUB_SYSTEMS_PATH) return method === "GET" || method === "POST";
  if (path === LIBRARY_REVIEW_PATH) return method === "GET" || method === "POST";
  if (path === HUB_TODAY_PATH) return method === "GET" || method === "POST";
  if (path === "/hub-api/search" || path === "/hub-api/action" || path === MAIL_ACTION_PATH) return method === "POST";
  if (isLiveReadPath(path) || path === HUB_MAP_PATH || path === HUB_TRACKERS_PATH) return method === "GET";
  if (method !== "GET" && method !== "HEAD") return false;
  return (
    path === "/" ||
    path === "/hub" ||
    isHubV2Path(path) ||
    path === "/hub-api/summary" ||
    path === "/hub-api/digest" ||
    path === "/hub-api/v3" ||
    path === "/hub-api/ledger" ||
    path === ALERTS_PAGE_PATH ||
    path === ALERTS_API_PATH ||
    path === HUB_SETTINGS_PATH ||
    path === "/hub-api/catalogue" ||
    path === "/hub-api/agent-talk" ||
    path === "/hub-api/ask" ||
    path === "/health" ||
    path === "/manifest.webmanifest" ||
    path === "/sw.js" ||
    path === "/icon.svg" ||
    path === "/apple-touch-icon.png" ||
    path === "/icon-192.png" ||
    path === "/icon-512.png" ||
    path === "/icon-maskable-512.png"
  );
}

export async function handleHubRoute(request: Request, env: Env, url: URL, auth: DashboardAuthResult): Promise<Response> {
  if (url.pathname === "/hub-api/search") return handleHubSearch(request, env);
  if (url.pathname === ALERTS_PAGE_PATH || url.pathname === ALERTS_API_PATH) return handleAlertSettingsRoute(request, env, url.pathname);
  if (url.pathname === HUB_SETTINGS_PATH) return handleHubSettingsRoute(request, env);
  if (url.pathname === MAIL_ACTION_PATH) return handleHubMailAction(request, env);
  if (url.pathname === "/hub-api/action") return handleHubAction(request, env, (e) => buildHubSummary(e) as Promise<Record<string, any>>);
  if (url.pathname === "/hub-api/ask" && (request.method === "GET" || request.method === "HEAD")) {
    return request.method === "HEAD" ? new Response(null, { headers: { "cache-control": "no-store" } }) : askResponse((await buildHubSummary(env)) as Record<string, any>, url.searchParams.get("q"));
  }
  const method = request.method;
  if (method !== "GET" && method !== "HEAD") return jsonResponse({ error: "method_not_allowed" }, 405, { allow: "GET, HEAD" });
  if (url.pathname === "/hub-api/agent-talk") {
    const headers = { "cache-control": "no-store" };
    if (method === "HEAD") return new Response(null, { headers });
    try {
      const feed = await readAgentTalk(env);
      return jsonResponse(feed ?? { error: "agent_talk_unavailable" }, feed ? 200 : 503, headers);
    } catch (error) {
      if (!(error instanceof PaperclipKeyRejected)) throw error;
      return jsonResponse({ error: PAPERCLIP_AUTH_ERROR }, 503, headers);
    }
  }
  if (url.pathname === "/hub-api/summary") {
    const nowMs = Date.now();
    const owner = url.hostname === HUB_HOST && auth.via === "access" && auth.person === true && Boolean(env.HUB_ACCESS_AUD?.trim());
    const [summary, watch, talkers, answers, stops] = await Promise.all([
      buildHubSummary(env, nowMs, owner), safe(() => readSwitchboardWatch(env, nowMs)), safe(() => readSwitchboardAgents(env, nowMs)),
      readAgentAnswers(env, nowMs), safe(() => readAgentStops(env)),
    ]);
    const { needs_you_all: _needsYouAll, ...publicSummary } = summary;
    return jsonResponse({
      ...publicSummary,
      switchboard_watchdog: switchboardPanel(watch.value, nowMs, {
        expectRunning: isSwitchboardExpectedRunning(env.SWITCHBOARD_EXPECT_RUNNING),
      }),
      switchboard_agents: { known: talkers.error === undefined, report: talkers.value },
      agent_roster: agentRoster({
        agents: registry.agents, answers, out: summary.credits.out, talk: talkers.value,
        checkins: summary.tiles.agents.items, monitors: summary.tiles.monitors.items,
        stopped: summary.tiles.estop.stopped ? "all" : stops.value?.ok && !stops.value.corrupt ? stops.value.agents.map((a) => a.agent) : null, nowMs,
      }),
    }, 200, { "cache-control": "no-store" });
  }
  if (url.pathname === "/hub-api/v3") return jsonResponse(await buildHubV3(env));
  if (url.pathname === "/hub-api/ledger") return jsonResponse(await loadLedger(env), 200, { "cache-control": "no-store" });
  if (url.pathname === "/hub-api/catalogue") {
    const headers = { "cache-control": "no-store" };
    return method === "HEAD" ? new Response(null, { headers }) : jsonResponse(await loadCatalogue(env), 200, headers);
  }
  if (url.pathname === "/sw.js") return servePwaAsset("/sw.js", url.hostname, method) ?? jsonResponse({ error: "not_found" }, 404);
  const nonce = crypto.randomUUID().replace(/-/g, "");
  // index.ts rewrites "/" to "/hub" before it gets here. The edge host's own /hub keeps the old page.
  const page = url.hostname === HUB_HOST ? await loadHubV2(env, url.pathname, nonce) : null;
  const resp = page ? hubHtmlResponse(page, nonce) : renderHubHtml(nonce, auth);
  return method === "HEAD" ? new Response(null, { status: resp.status, headers: resp.headers }) : resp;
}

function escapeHtmlAttr(v: string): string {
  return v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** One set of headers for the old and the new page, so the security policy can't drift between them. */
export function hubHtmlResponse(html: string, nonce: string): Response {
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    "connect-src 'self'",
    "img-src 'self' data:",
    "manifest-src 'self'",
    "worker-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": csp,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "x-robots-tag": "noindex, nofollow",
    },
  });
}

export function renderHubHtml(nonce: string, auth: DashboardAuthResult): Response {
  const who = escapeHtmlAttr(auth.via === "access" ? String(auth.user) : "bearer token");
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#eceff3" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#0e1217" media="(prefers-color-scheme: dark)">
<meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent"><meta name="apple-mobile-web-app-title" content="Hub">
<meta name="format-detection" content="telephone=no"><meta name="application-name" content="Hub">
<meta name="robots" content="noindex, nofollow"><title>Josh's hub</title>
<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials"><link rel="icon" href="/icon.svg" type="image/svg+xml"><link rel="icon" href="/icon-192.png" type="image/png" sizes="192x192"><link rel="apple-touch-icon" href="/apple-touch-icon.png">
<style nonce="${nonce}">${HUB_CSS}</style></head>
<body data-who="${who}">
<a class="skip" href="#view">Skip to content</a><div id="live" class="sr" role="status" aria-live="polite"></div>
<noscript><p>This page needs JavaScript. Status is unavailable without it.</p></noscript>
<div class="app" id="app"><aside class="side" id="side"></aside><div class="main"><header class="top" id="top"><div class="tr" id="topbar"></div><p class="sum" id="sum">Loading status…</p><div class="qs"><label class="sr" for="qf">Filter tiles and rows on this page</label><input id="qf" type="search" placeholder="Filter this page…" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="search"><span id="qn" class="sm" role="status" aria-live="polite"></span></div></header><div class="meta" id="meta"></div><main id="view" tabindex="-1"></main></div></div>
<nav class="tabs" id="tabs" aria-label="Primary"></nav>
<div id="ov" hidden><div class="bd"></div><div class="dlg" role="dialog" aria-modal="true" tabindex="-1"></div></div>
<script nonce="${nonce}">${HUB_JS}</script>
</body></html>`;
  return hubHtmlResponse(html, nonce);
}
