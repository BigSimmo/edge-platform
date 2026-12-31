/**
 * Dependency watch (B8 F96): outside services, versions and APIs checked for changes and outages.
 * Hourly, from the existing cron cycle. Read-only public sources, no secrets, one KV record.
 *  1. Outages: public Atlassian Statuspage v2 status for each provider. major/critical raises ONE alert per
 *     incident (kept in state, cleared when the provider is back to none/minor). minor is shown, never alerted.
 *  2. Versions: npm registry "latest" per package. Changes are kept (last 20). A MAJOR bump raises one routine
 *     (digest) notice; minor and patch changes are informational only.
 * Fail-soft: each source is fetched on its own with a timeout; a failed source keeps its last known state.
 */
import { settingOn } from "./hubSettings";
import type { Env } from "./types";
import { sendTelegramAlert } from "./monitor";
import { dispatchTelegramAlert } from "./alertBudget";
import { redactSecrets } from "./security";

export const DEPENDENCY_WATCH_KEY = "dependency-watch:v1";
export const DEPENDENCY_WATCH_INTERVAL_MS = 60 * 60 * 1000;
export const DEPENDENCY_FETCH_TIMEOUT_MS = 8_000;
export const DEPENDENCY_MAX_BODY_BYTES = 256 * 1024;
export const DEPENDENCY_MAX_CHANGES = 20;

export type Indicator = "none" | "minor" | "major" | "critical" | "unknown";

/** One list of watched status pages. dedupe key is dependency:<id>. */
export const DEPENDENCY_PROVIDERS: ReadonlyArray<{ id: string; name: string; host: string }> = [
  { id: "anthropic", name: "Anthropic", host: "status.anthropic.com" },
  { id: "openai", name: "OpenAI", host: "status.openai.com" },
  { id: "cloudflare", name: "Cloudflare", host: "www.cloudflarestatus.com" },
  { id: "github", name: "GitHub", host: "www.githubstatus.com" },
  { id: "supabase", name: "Supabase", host: "status.supabase.com" },
  { id: "1password", name: "1Password", host: "status.1password.com" },
];

export const DEPENDENCY_PACKAGES: ReadonlyArray<string> = [
  "wrangler",
  "@anthropic-ai/claude-code",
  "@openai/codex",
  "@modelcontextprotocol/sdk",
];

export interface ProviderState {
  id: string;
  name: string;
  indicator: Indicator;
  checked_at: string | null;
  /** Set when the latest read failed; indicator and alerted keep their last known values. */
  error?: string;
  alerted: boolean;
}
export interface VersionState {
  package: string;
  current: string | null;
  previous: string | null;
  changed_at: string | null;
  checked_at: string | null;
  error?: string;
  /** Major-version notice not yet delivered or queued; retried every run until dispatch confirms. */
  pending_notice?: { from: string; to: string };
}
export interface DependencyChange { at: string; package: string; from: string; to: string; major: boolean }
export interface DependencyWatchState {
  checked_at: string | null;
  providers: ProviderState[];
  versions: VersionState[];
  changes: DependencyChange[];
}

export function emptyState(): DependencyWatchState {
  return {
    checked_at: null,
    providers: DEPENDENCY_PROVIDERS.map((p) => ({ id: p.id, name: p.name, indicator: "unknown", checked_at: null, alerted: false })),
    versions: DEPENDENCY_PACKAGES.map((p) => ({ package: p, current: null, previous: null, changed_at: null, checked_at: null })),
    changes: [],
  };
}

export function mapIndicator(raw: unknown): Indicator {
  return raw === "none" || raw === "minor" || raw === "major" || raw === "critical" ? raw : "unknown";
}

const isOutage = (i: Indicator) => i === "major" || i === "critical";

export function parseMajor(version: string): number | null {
  const m = /^v?(\d+)\./.exec(version) ?? /^v?(\d+)$/.exec(version);
  return m ? Number(m[1]) : null;
}

export function isMajorBump(from: string, to: string): boolean {
  const a = parseMajor(from);
  const b = parseMajor(to);
  return a !== null && b !== null && b > a;
}

async function readBoundedBody(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return "";
  const cl = Number(res.headers.get("content-length") || "");
  if (Number.isFinite(cl) && cl > maxBytes) {
    await res.body.cancel().catch(() => {});
    throw new Error("response too large");
  }
  const reader = res.body.getReader();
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

async function getJson(url: string, timeoutMs: number): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: "GET", redirect: "follow", signal: controller.signal, headers: { accept: "application/json" } });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`HTTP ${res.status}`);
    }
    const text = await readBoundedBody(res, DEPENDENCY_MAX_BODY_BYTES);
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}

const errText = (err: unknown) => redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 80);

async function readState(env: Env): Promise<DependencyWatchState> {
  const base = emptyState();
  if (!env.OAUTH_KV) return base;
  try {
    const raw = await env.OAUTH_KV.get(DEPENDENCY_WATCH_KEY);
    if (!raw) return base;
    const s = JSON.parse(raw) as Partial<DependencyWatchState>;
    // Keep the constant lists authoritative; carry stored values for names still watched.
    return {
      checked_at: typeof s.checked_at === "string" ? s.checked_at : null,
      providers: base.providers.map((p) => ({ ...p, ...(s.providers?.find((x) => x?.id === p.id) ?? {}), id: p.id, name: p.name })),
      versions: base.versions.map((v) => ({ ...v, ...(s.versions?.find((x) => x?.package === v.package) ?? {}), package: v.package })),
      changes: Array.isArray(s.changes) ? s.changes.slice(0, DEPENDENCY_MAX_CHANGES) : [],
    };
  } catch {
    return base;
  }
}

/** Cron hook. At most once per hour (stored last-run time). Never throws. */
export async function runDependencyWatchIfDue(
  env: Env,
  nowMs = Date.now(),
  opts: { timeoutMs?: number } = {},
): Promise<"skipped" | "fresh" | "checked"> {
  if (!env.OAUTH_KV || !(await settingOn(env, "job_services"))) return "skipped";
  try {
    const state = await readState(env);
    const last = state.checked_at ? Date.parse(state.checked_at) : NaN;
    if (Number.isFinite(last) && nowMs - last < DEPENDENCY_WATCH_INTERVAL_MS && nowMs >= last) return "fresh";
    const timeoutMs = opts.timeoutMs ?? DEPENDENCY_FETCH_TIMEOUT_MS;
    const nowIso = new Date(nowMs).toISOString();

    await Promise.all([
      ...DEPENDENCY_PROVIDERS.map(async (p, i) => {
        const cur = state.providers[i];
        try {
          const body = (await getJson(`https://${p.host}/api/v2/status.json`, timeoutMs)) as { status?: { indicator?: unknown } };
          const indicator = mapIndicator(body?.status?.indicator);
          if (indicator === "unknown") throw new Error("unexpected status shape");
          cur.indicator = indicator;
          cur.checked_at = nowIso;
          delete cur.error;
          if (isOutage(indicator) && !cur.alerted) {
            const sent = await sendTelegramAlert(
              env,
              `Outside service problem: ${p.name} reports a ${indicator} incident (dependency:${p.id}). Check https://${p.host} - this can affect the hub or agents.`,
              { category: "outage", nowMs },
            ).catch(() => false);
            cur.alerted = sent; // retried next hour if the send failed
          } else if (!isOutage(indicator)) {
            cur.alerted = false;
          }
        } catch (err) {
          cur.error = errText(err);
        }
      }),
      ...DEPENDENCY_PACKAGES.map(async (pkg, i) => {
        const cur = state.versions[i];
        try {
          const body = (await getJson(`https://registry.npmjs.org/${pkg.replace("/", "%2F")}/latest`, timeoutMs)) as { version?: unknown };
          const version = typeof body?.version === "string" && /^[0-9A-Za-z.+-]{1,64}$/.test(body.version) ? body.version : null;
          if (!version) throw new Error("unexpected version shape");
          cur.checked_at = nowIso;
          delete cur.error;
          if (cur.current === null) {
            cur.current = version; // first sight: baseline, not a change
          } else if (cur.current !== version) {
            const major = isMajorBump(cur.current, version);
            state.changes.unshift({ at: nowIso, package: pkg, from: cur.current, to: version, major });
            cur.previous = cur.current;
            cur.current = version;
            cur.changed_at = nowIso;
            if (major) cur.pending_notice = { from: cur.previous, to: version };
          }
        } catch (err) {
          cur.error = errText(err);
        }
        // Retry an undelivered major-version notice each run, even when this hour's registry read failed.
        if (cur.pending_notice) {
          const { from, to } = cur.pending_notice;
          const res = await dispatchTelegramAlert(env, `Dependency major version: ${pkg} moved from ${from} to ${to}. Look before upgrading.`, {
            category: "routine_notice",
            digestText: `Major version: ${pkg} ${from} -> ${to}`.slice(0, 120),
            nowMs,
          }).catch(() => null);
          if (res && (res.sent || res.queued || res.heldBySettings)) delete cur.pending_notice; // else kept; retried next hour
        }
      }),
    ]);

    state.changes = state.changes.sort((a, b) => b.at.localeCompare(a.at)).slice(0, DEPENDENCY_MAX_CHANGES);
    state.checked_at = nowIso;
    await env.OAUTH_KV.put(DEPENDENCY_WATCH_KEY, JSON.stringify(state));
    return "checked";
  } catch (err) {
    console.log(`[dependency-watch] run failed: ${errText(err)}`);
    return "skipped";
  }
}

/** Hub summary block: read-only copy of the stored state. */
export async function dependencyWatchForHub(env: Env): Promise<DependencyWatchState> {
  return readState(env);
}
