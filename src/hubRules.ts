/**
 * Hub v3 rules check (JOSA-942; josh 19 Dec 2026 15:16 AWST: "all the main rule or organisation documents ...
 * all guards and all agent files").
 *
 * Every tracked file is shown by family. Four checks per file per agent:
 *  - present:    the agent reports the file at all (check-in `rules`).
 *  - current:    its fingerprint matches the GitHub source (prefix match on the git blob sha).
 *  - working:    result of the daily guard self-test (POST /api/rules-check, check "working"). Guards and tool settings only.
 *  - consistent: result of the weekly light-model contradiction read (POST /api/rules-check, check "consistent").
 *
 * The source file list and fingerprints are pulled from GitHub on the cron with a READ-ONLY token held on
 * Cloudflare (GITHUB_RULES_READ_TOKEN, a Worker secret or Secrets Store binding; never a GitHub secret).
 * No token = "Waiting for source". This module never creates or stores that token.
 * Content never leaves GitHub: only paths and blob shas are stored here.
 */
import type { Env } from "./types";
import { resolveSecret, redactSecrets, checkStoreSendPatientData } from "./security";
import { ensureOpsSchema } from "./opsDb";
import type { CheckinView } from "./hub";
import { PARKED_AGENTS } from "./hubPlan";

export const RULES_REPO = "BigSimmo/ai-rules";
export const RULES_BRANCH = "main";
export const RULES_REFRESH_MS = 15 * 60 * 1000;
export const WORKING_MAX_AGE_MS = 36 * 3600 * 1000;
export const CONSISTENT_MAX_AGE_MS = 8 * 24 * 3600 * 1000;
export const MAX_SOURCE_FILES = 600;
const SHA_RE = /^[a-f0-9]{7,64}$/i;

export type FamilyId = "core" | "decisions" | "guards" | "agent_files" | "skills" | "tool_settings" | "registry" | "project_rules" | "josh_prefs";

export interface Family {
  id: FamilyId;
  label: string;
  /** Matches a path in the ai-rules GitHub tree. */
  match: (path: string) => boolean;
  /** Matches a rules key an agent reports that is not in the tree (e.g. per-agent Paperclip instructions). */
  reportedKey?: (key: string) => boolean;
  /** Whether the daily guard self-test applies. */
  selfTest: boolean;
  manual?: boolean;
}

const exact = (...names: string[]) => (p: string) => names.includes(p);
const re = (r: RegExp) => (p: string) => r.test(p);

/** Order matters: first match wins, so specific families sit above broad ones. */
export const FAMILIES: Family[] = [
  { id: "core", label: "Core rules", selfTest: false, match: exact("core.md", "global-rules.md", "hard-lines.md", "working-rules.md", "lookup-guide.md", "chat-preferences.md", "claude-core-import.md", "claude-operating-reference.md", "codex-subagent-rule.md", "codex-subagent-allocation.md", "README.md") },
  { id: "decisions", label: "Decisions & permissions", selfTest: false, match: (p) => p === "permissions-matrix.json" || p === "rules.json" || p === "sensitive-patterns.json" || p === "stale-wording.txt" || /^rules\//.test(p) || /^docs\/decisions\//.test(p) },
  {
    id: "guards",
    label: "Guards",
    selfTest: true,
    // hard stops, ESTOP, shell gate, shared adapter, cloud-origin, browser secret, project protection, gateway, Paperclip proxy + patient check, hooks
    match: (p) =>
      /^(hardstops\.(mjs|py)|emergency_stop_holds\.py|pc-shell-gate\.(mjs|cmd)|pc-shell-gate\.config\.default\.json|shared-guard-adapter\.mjs|cloud-origin-shell-guard\.mjs|browser-secret-guard\.mjs|protect-ward-flow\.mjs|gateway-guard\.mjs|patient-filter\.mjs|patient_filter\.py|mail-guard\.mjs|memory-guard\.mjs|drive-write-guard\.mjs|onepassword-redact-hook\.mjs|precompact-capsule\.mjs|hermes-mail-guard-adapter\.mjs|guard-tripwire\.ps1|HOOKS\.md)$/.test(p) ||
      /^hooks-src\//.test(p) ||
      /^hooks-samples\//.test(p) ||
      /paperclip.*(proxy|router)/i.test(p),
  },
  { id: "agent_files", label: "Agent files", selfTest: false, match: (p) => /(^|\/)(SOUL|AGENTS|CLAUDE|GEMINI)\.md$/.test(p) || p === "hermes-profile.md" || /^dot-(pc-door|selfheal)\/.*\.md$/.test(p) || /^templates\/.*(instructions|agent).*\.md$/i.test(p), reportedKey: (k) => /^(instr-|agent-instr-|paperclip-instr-|dot-instr)/.test(k) },
  { id: "skills", label: "Skills", selfTest: false, match: (p) => /^skills\/.*SKILL\.md$/.test(p) || p === "skills-contract.json" || p === "SKILL-INSTALLATION.md" },
  { id: "tool_settings", label: "Tool settings", selfTest: true, match: (p) => /^mcp\//.test(p) || p === "adapter-manifest.json" || /context7/i.test(p), reportedKey: (k) => /^(mcp-|tool-)/.test(k) },
  { id: "registry", label: "Registry", selfTest: false, match: re(/^registry\/[^/]+\.(json|md|py)$/) },
  { id: "project_rules", label: "Project rules", selfTest: false, match: re(/^registry\/projects\//), reportedKey: (k) => /^(proj-|project-)/.test(k) },
  { id: "josh_prefs", label: "Josh's Claude preferences", selfTest: false, manual: true, match: () => false },
];

const FAMILY_BY_ID = new Map(FAMILIES.map((f) => [f.id, f] as const));
/** Registry/projects must win over the generic registry family. */
export function familyForPath(path: string): Family | null {
  if (/^registry\/projects\//.test(path)) return FAMILY_BY_ID.get("project_rules") ?? null;
  for (const f of FAMILIES) if (!f.manual && f.match(path)) return f;
  return null;
}
export function familyForReportedKey(key: string): Family | null {
  for (const f of FAMILIES) if (f.reportedKey?.(key)) return f;
  return familyForPath(key);
}

export const RULES_SCHEMA = [
  // rule_source (with its stale/snap columns) is created in opsDb SCHEMA_STATEMENTS.
  `CREATE TABLE IF NOT EXISTS rule_source_meta (k TEXT PRIMARY KEY, v TEXT)`,
  `CREATE TABLE IF NOT EXISTS rule_results (agent TEXT NOT NULL, file TEXT NOT NULL, chk TEXT NOT NULL, result TEXT NOT NULL, detail TEXT, at TEXT NOT NULL, PRIMARY KEY (agent, file, chk))`,
  `CREATE TABLE IF NOT EXISTS rule_drift (agent TEXT NOT NULL, file TEXT NOT NULL, since TEXT NOT NULL, PRIMARY KEY (agent, file))`,
  `CREATE TABLE IF NOT EXISTS rule_manual (key TEXT PRIMARY KEY, label TEXT NOT NULL, ticked_at TEXT)`,
];

let rulesReadyDb: D1Database | null = null;
export async function rulesDb(env: Env): Promise<D1Database | null> {
  const db = await ensureOpsSchema(env);
  if (!db) return null;
  if (rulesReadyDb !== db) {
    for (const s of RULES_SCHEMA) await db.prepare(s).run();
    rulesReadyDb = db;
  }
  return db;
}

// ---------- GitHub source pull (read-only token on Cloudflare) ----------

export interface SourceMeta {
  /** ok = pulled; waiting = no token bound; error = pull failed (previous copy kept). */
  state: "ok" | "waiting" | "error";
  version: string | null;
  fetched_at: string | null;
  error: string | null;
  truncated: boolean;
}

export async function readRulesToken(env: Env): Promise<string> {
  return resolveSecret(env.GITHUB_RULES_READ_TOKEN, env.SS_GITHUB_RULES_READ_TOKEN);
}

async function setMeta(db: D1Database, k: string, v: string | null): Promise<void> {
  await db.prepare("INSERT INTO rule_source_meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(k, v).run();
}

export async function readSourceMeta(env: Env): Promise<SourceMeta> {
  const db = await rulesDb(env);
  const token = await readRulesToken(env);
  const base: SourceMeta = { state: token ? "ok" : "waiting", version: null, fetched_at: null, error: null, truncated: false };
  if (!db) return { ...base, state: "error", error: "ops_db_unavailable" };
  const rows = (await db.prepare("SELECT k, v FROM rule_source_meta").all<{ k: string; v: string | null }>()).results ?? [];
  const m = new Map(rows.map((r) => [r.k, r.v] as const));
  return {
    state: !token ? "waiting" : m.get("error") ? "error" : m.get("fetched_at") ? "ok" : "waiting",
    version: m.get("version") ?? null,
    fetched_at: m.get("fetched_at") ?? null,
    error: m.get("error") ?? null,
    truncated: m.get("truncated") === "1",
  };
}

export interface SourceEntry { path: string; sha: string; family: FamilyId }

/** Pure: turns a GitHub git-tree listing into tracked source entries (blobs in a known family only). */
export function entriesFromTree(tree: Array<{ path?: string; type?: string; sha?: string }>): SourceEntry[] {
  const out: SourceEntry[] = [];
  for (const t of tree) {
    if (t.type !== "blob" || typeof t.path !== "string" || typeof t.sha !== "string" || !SHA_RE.test(t.sha)) continue;
    if (/^(archive|drafts|ledger|fixtures|tests|third-party|public)\//.test(t.path) || /(^|\/)test[-_]/.test(t.path)) continue;
    const fam = familyForPath(t.path);
    if (fam) out.push({ path: t.path, sha: t.sha.toLowerCase(), family: fam.id });
  }
  return out.sort((a, b) => a.path.localeCompare(b.path)).slice(0, MAX_SOURCE_FILES);
}

/**
 * Pulls the tree and head sha from GitHub. Missing token = records nothing and returns "waiting".
 * Throttled to RULES_REFRESH_MS unless force. A failed pull keeps the previous copy and records the error.
 */
export async function refreshRulesSource(env: Env, opts: { force?: boolean; nowMs?: number; fetchImpl?: typeof fetch } = {}): Promise<SourceMeta> {
  const nowMs = opts.nowMs ?? Date.now();
  const token = await readRulesToken(env);
  if (!token) return { state: "waiting", version: null, fetched_at: null, error: null, truncated: false };
  const db = await rulesDb(env);
  if (!db) return { state: "error", version: null, fetched_at: null, error: "ops_db_unavailable", truncated: false };
  const prev = await readSourceMeta(env);
  if (!opts.force && prev.fetched_at && !prev.error && nowMs - Date.parse(prev.fetched_at) < RULES_REFRESH_MS) return prev;
  const doFetch = opts.fetchImpl ?? fetch;
  const headers = { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "josh-edge-hub", "x-github-api-version": "2022-11-28" };
  try {
    const head = await doFetch(`https://api.github.com/repos/${RULES_REPO}/commits/${RULES_BRANCH}`, { headers: { ...headers, accept: "application/vnd.github.sha" }, signal: AbortSignal.timeout(15000) });
    if (!head.ok) throw new Error(`github commits HTTP ${head.status}`);
    const version = (await head.text()).trim().slice(0, 40);
    if (!SHA_RE.test(version)) throw new Error("github commit sha unreadable");
    const treeResp = await doFetch(`https://api.github.com/repos/${RULES_REPO}/git/trees/${version}?recursive=1`, { headers, signal: AbortSignal.timeout(20000) });
    if (!treeResp.ok) throw new Error(`github tree HTTP ${treeResp.status}`);
    const body = (await treeResp.json()) as { tree?: Array<{ path?: string; type?: string; sha?: string }>; truncated?: boolean };
    const entries = entriesFromTree(Array.isArray(body.tree) ? body.tree : []);
    if (entries.length === 0) throw new Error("github tree had no tracked files; copy kept");
    const at = new Date(nowMs).toISOString();
    // Upsert, never delete: rows absent from this snapshot are flagged stale (readers ignore them); a returning path is revived.
    await db.batch([
      ...entries.map((e) =>
        db
          .prepare("INSERT INTO rule_source (path, sha, family, stale, snap) VALUES (?, ?, ?, 0, ?) ON CONFLICT(path) DO UPDATE SET sha = excluded.sha, family = excluded.family, stale = 0, snap = excluded.snap")
          .bind(e.path, e.sha, e.family, at),
      ),
      db.prepare("UPDATE rule_source SET stale = 1 WHERE snap IS NOT ? AND stale = 0").bind(at),
    ] as never);
    await setMeta(db, "version", version.slice(0, 7));
    await setMeta(db, "fetched_at", at);
    await setMeta(db, "error", null);
    await setMeta(db, "truncated", body.truncated ? "1" : "0");
    return { state: "ok", version: version.slice(0, 7), fetched_at: at, error: null, truncated: Boolean(body.truncated) };
  } catch (err) {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 120);
    await setMeta(db, "error", msg);
    return { ...prev, state: "error", error: msg };
  }
}

// ---------- results posted by self-test and consistency read ----------

const RESULT_CHECKS = new Set(["working", "consistent"]);
const RESULT_VALUES = new Set(["pass", "fail"]);
const FILE_KEY_RE = /^[A-Za-z0-9._/-]{1,96}$/;
export const RESULTS_MAX_FILES = 200;

export interface RuleResultsInput { agent: string; chk: "working" | "consistent"; results: Record<string, "pass" | "fail">; detail: string | null }

export function validateRuleResults(body: Record<string, unknown>): RuleResultsInput {
  const agent = typeof body.agent === "string" ? body.agent.trim().toLowerCase() : "";
  if (!/^[a-z0-9][a-z0-9._-]{0,47}$/.test(agent)) throw new Error("invalid_agent");
  const chk = typeof body.check === "string" ? body.check : "";
  if (!RESULT_CHECKS.has(chk)) throw new Error("invalid_check");
  const r = body.results;
  if (!r || typeof r !== "object" || Array.isArray(r)) throw new Error("invalid_results");
  const entries = Object.entries(r as Record<string, unknown>);
  if (entries.length === 0 || entries.length > RESULTS_MAX_FILES) throw new Error("invalid_results");
  const results: Record<string, "pass" | "fail"> = {};
  for (const [k, v] of entries) {
    if (!FILE_KEY_RE.test(k) || typeof v !== "string" || !RESULT_VALUES.has(v)) throw new Error("invalid_results");
    results[k] = v as "pass" | "fail";
  }
  let detail: string | null = null;
  if (typeof body.detail === "string" && body.detail) {
    const t = body.detail.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 160);
    if (checkStoreSendPatientData(t).blocked) throw new Error("patient_data_refused");
    detail = redactSecrets(t);
  }
  return { agent, chk: chk as "working" | "consistent", results, detail };
}

export async function recordRuleResults(env: Env, input: RuleResultsInput, nowMs = Date.now()): Promise<number> {
  const db = await rulesDb(env);
  if (!db) throw new Error("ops_db_unavailable");
  const at = new Date(nowMs).toISOString();
  const stmts = Object.entries(input.results).map(([file, result]) =>
    db
      .prepare("INSERT INTO rule_results (agent, file, chk, result, detail, at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(agent, file, chk) DO UPDATE SET result = excluded.result, detail = excluded.detail, at = excluded.at")
      .bind(input.agent, file, input.chk, result, input.detail, at),
  );
  await db.batch(stmts as never);
  return stmts.length;
}

export async function setManualTick(env: Env, key: string, label: string, ticked: boolean, nowMs = Date.now()): Promise<void> {
  if (!/^[a-z0-9][a-z0-9._-]{0,47}$/.test(key)) throw new Error("invalid_key");
  const safe = redactSecrets(label.replace(/[\u0000-\u001f\u007f]/g, " ").trim()).slice(0, 80);
  if (!safe || checkStoreSendPatientData(safe).blocked) throw new Error("invalid_label");
  const db = await rulesDb(env);
  if (!db) throw new Error("ops_db_unavailable");
  await db.prepare("INSERT INTO rule_manual (key, label, ticked_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET label = excluded.label, ticked_at = excluded.ticked_at").bind(key, safe, ticked ? new Date(nowMs).toISOString() : null).run();
}

// ---------- the matrix ----------

export type CheckState = "pass" | "fail" | "stale" | "na" | "none";

export interface FileAgentRow {
  agent: string;
  present: boolean;
  current: CheckState;
  working: CheckState;
  consistent: CheckState;
  /** ISO time the file started to differ from source, when it does. */
  differs_since: string | null;
  /** Paperclip issue identifier when a repair task is open for this agent. */
  repair: string | null;
}

export interface RuleFileView { path: string; sha: string | null; family: FamilyId; holders: number; agents: FileAgentRow[] }

export interface RulesReport {
  ok: boolean;
  as_of: string;
  source: SourceMeta;
  totals: { files: number; agents: number; problems: number };
  families: Array<{ id: FamilyId; label: string; manual: boolean; files: RuleFileView[]; problems: number; ticked_at?: string | null; items?: Array<{ key: string; label: string; ticked_at: string | null }> }>;
}

const parseJson = (j: string | null): Record<string, string> | null => {
  if (!j) return null;
  try {
    const v = JSON.parse(j);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, string>) : null;
  } catch {
    return null;
  }
};

/** Short check-in hash vs full blob sha: equal when one is a prefix of the other (both >= 7 hex). */
export const sameFingerprint = (a: string, b: string): boolean => {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x.length >= 7 && y.length >= 7 && (x.startsWith(y) || y.startsWith(x));
};

interface ResultRow { agent: string; file: string; chk: string; result: string; at: string }
interface DriftRow { agent: string; file: string; since: string }

export interface ReportInputs {
  checkins: CheckinView[];
  source: SourceMeta;
  entries: SourceEntry[];
  results: ResultRow[];
  drift: DriftRow[];
  manual: Array<{ key: string; label: string; ticked_at: string | null }>;
  /** agent -> open repair issue identifier */
  repairs: Map<string, string>;
}

export const RULES_UNTRACKED_AGENTS: ReadonlySet<string> = new Set(["joshmail"]);

/** Agents included in rules compliance/drift checks (excludes non-agent check-ins, parked agents, and isolated gateway metadata). */
export function isRulesTrackedAgent(
  row: Pick<CheckinView, "agent" | "kind">,
  parkedAgents: readonly string[] = PARKED_AGENTS,
): boolean {
  if (row.kind !== "agent") return false;
  const id = row.agent.toLowerCase();
  if (RULES_UNTRACKED_AGENTS.has(id)) return false;
  return !parkedAgents.some((p) => p.toLowerCase() === id);
}

/** Pure: builds the report from already-loaded data (unit tested). */
export function buildRulesReport(input: ReportInputs, nowMs: number): RulesReport {
  const agents = input.checkins.filter((c) => isRulesTrackedAgent(c));
  const reported = new Map<string, Record<string, string>>();
  for (const a of agents) {
    const m = parseJson(a.rules_json);
    if (m) reported.set(a.agent, m);
  }
  const resultMap = new Map<string, ResultRow>();
  for (const r of input.results) resultMap.set(`${r.agent}\u0000${r.file}\u0000${r.chk}`, r);
  const driftMap = new Map(input.drift.map((d) => [`${d.agent}\u0000${d.file}`, d.since] as const));

  // tracked files = source tree + keys agents report that belong to a family but are not in the tree
  const files = new Map<string, { sha: string | null; family: FamilyId }>();
  for (const e of input.entries) files.set(e.path, { sha: e.sha, family: e.family });
  for (const m of reported.values()) {
    for (const k of Object.keys(m)) {
      if (files.has(k)) continue;
      const fam = familyForReportedKey(k);
      if (fam) files.set(k, { sha: null, family: fam.id });
    }
  }

  const waiting = input.source.state === "waiting" && input.entries.length === 0;
  let problems = 0;
  const byFamily = new Map<FamilyId, RuleFileView[]>();
  for (const [path, info] of [...files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const fam = FAMILY_BY_ID.get(info.family)!;
    const rows: FileAgentRow[] = [];
    let holders = 0;
    for (const a of agents) {
      const mine = reported.get(a.agent);
      if (!mine) continue; // agent reports no hashes at all: shown once as "unreported" at the top, not per file
      const hash = mine[path];
      const present = hash !== undefined;
      if (present) holders++;
      const current: CheckState = !present ? "none" : info.sha === null ? "none" : sameFingerprint(hash, info.sha) ? "pass" : "fail";
      const stateOf = (chk: "working" | "consistent", maxAge: number): CheckState => {
        if (chk === "working" && !fam.selfTest) return "na";
        const r = resultMap.get(`${a.agent}\u0000${path}\u0000${chk}`);
        if (!r) return "none";
        if (nowMs - Date.parse(r.at) > maxAge) return "stale";
        return r.result === "pass" ? "pass" : "fail";
      };
      const row: FileAgentRow = {
        agent: a.agent,
        present,
        current,
        working: present ? stateOf("working", WORKING_MAX_AGE_MS) : "none",
        consistent: present ? stateOf("consistent", CONSISTENT_MAX_AGE_MS) : "none",
        differs_since: current === "fail" || (!present && info.sha !== null) ? driftMap.get(`${a.agent}\u0000${path}`) ?? null : null,
        repair: input.repairs.get(a.agent) ?? null,
      };
      if (!present && info.sha === null) continue; // reported-only file the agent lacks: not a defect
      rows.push(row);
      if (!row.present || row.current === "fail" || row.working === "fail" || row.consistent === "fail") problems++;
    }
    const list = byFamily.get(info.family) ?? [];
    list.push({ path, sha: info.sha ? info.sha.slice(0, 7) : null, family: info.family, holders, agents: rows });
    byFamily.set(info.family, list);
  }

  const families = FAMILIES.map((f) => {
    const fl = byFamily.get(f.id) ?? [];
    const fp = fl.reduce((n, file) => n + file.agents.filter((r) => !r.present || r.current === "fail" || r.working === "fail" || r.consistent === "fail").length, 0);
    if (f.manual) {
      const items = input.manual;
      return { id: f.id, label: f.label, manual: true, files: [], problems: items.filter((i) => !i.ticked_at).length, items };
    }
    return { id: f.id, label: f.label, manual: false, files: fl, problems: fp };
  });
  const manualOpen = input.manual.filter((i) => !i.ticked_at).length;
  return {
    ok: !waiting && input.entries.length > 0 && input.source.state !== "error" && problems === 0 && manualOpen === 0 && agents.length > 0,
    as_of: new Date(nowMs).toISOString(),
    source: input.source,
    totals: { files: files.size, agents: reported.size, problems: problems + manualOpen },
    families,
  };
}

/** Loads everything and builds the report. `repairs` comes from the cached Paperclip issue list. */
export async function loadRulesReport(env: Env, checkins: CheckinView[], repairs: Map<string, string>, nowMs = Date.now()): Promise<RulesReport> {
  const source = await readSourceMeta(env);
  const db = await rulesDb(env);
  if (!db) return buildRulesReport({ checkins, source: { ...source, state: "error", error: "ops_db_unavailable" }, entries: [], results: [], drift: [], manual: [], repairs }, nowMs);
  const [entries, results, drift, manual] = await Promise.all([
    db.prepare("SELECT path, sha, family FROM rule_source WHERE stale = 0 ORDER BY path LIMIT ?").bind(MAX_SOURCE_FILES).all<SourceEntry>(),
    db.prepare("SELECT agent, file, chk, result, at FROM rule_results LIMIT 5000").all<ResultRow>(),
    db.prepare("SELECT agent, file, since FROM rule_drift LIMIT 5000").all<DriftRow>(),
    db.prepare("SELECT key, label, ticked_at FROM rule_manual ORDER BY key LIMIT 50").all<{ key: string; label: string; ticked_at: string | null }>(),
  ]);
  return buildRulesReport({ checkins, source, entries: entries.results ?? [], results: results.results ?? [], drift: drift.results ?? [], manual: manual.results ?? [], repairs }, nowMs);
}

/**
 * Keeps rule_drift in step with reality so "how long it has differed" survives between page loads.
 * Called from the cron (and after a source pull). Rows appear when a file starts to differ and vanish when it aligns.
 */
export type ReconcileRuleDriftResult = { differing: number; skipped?: "db_unavailable" | "checkins_unavailable" | "missing_source" };

export async function reconcileRuleDrift(env: Env, checkins: CheckinView[] | null, nowMs = Date.now()): Promise<ReconcileRuleDriftResult> {
  if (checkins === null) return { differing: 0, skipped: "checkins_unavailable" };
  const db = await rulesDb(env);
  if (!db) return { differing: 0, skipped: "db_unavailable" };
  const entries = (await db.prepare("SELECT path, sha FROM rule_source WHERE stale = 0 LIMIT ?").bind(MAX_SOURCE_FILES).all<{ path: string; sha: string }>()).results ?? [];
  if (entries.length === 0) return { differing: 0, skipped: "missing_source" };
  const existing = new Map<string, string>(((await db.prepare("SELECT agent, file, since FROM rule_drift LIMIT 5000").all<DriftRow>()).results ?? []).map((d) => [`${d.agent}\u0000${d.file}`, d.since] as const));
  const nowIso = new Date(nowMs).toISOString();
  const keep = new Set<string>();
  const stmts: unknown[] = [];
  for (const a of checkins) {
    if (!isRulesTrackedAgent(a)) continue;
    const mine = parseJson(a.rules_json);
    if (!mine) continue;
    for (const e of entries) {
      const h = mine[e.path];
      if (h !== undefined && sameFingerprint(h, e.sha)) continue;
      const k = `${a.agent}\u0000${e.path}`;
      keep.add(k);
      if (!existing.has(k)) stmts.push(db.prepare("INSERT INTO rule_drift (agent, file, since) VALUES (?, ?, ?)").bind(a.agent, e.path, nowIso));
    }
  }
  for (const k of existing.keys()) {
    if (!keep.has(k)) {
      const [agent, file] = k.split("\u0000");
      stmts.push(db.prepare("DELETE FROM rule_drift WHERE agent = ? AND file = ?").bind(agent, file));
    }
  }
  for (let i = 0; i < stmts.length; i += 100) {
    await db.batch(stmts.slice(i, i + 100) as never);
  }
  return { differing: keep.size };
}

/** Open Paperclip issues titled with "[rules-drift:<agent>]" mean a repair is under way for that agent. */
export function repairsFromIssues(issues: Array<{ identifier?: string; title: string; status?: string }>): Map<string, string> {
  const out = new Map<string, string>();
  for (const i of issues) {
    if (i.status === "done" || i.status === "cancelled") continue;
    const m = /\[rules-drift:([a-z0-9._-]{1,48})\]/i.exec(i.title);
    if (m) out.set(m[1].toLowerCase(), i.identifier ?? "open");
  }
  return out;
}
