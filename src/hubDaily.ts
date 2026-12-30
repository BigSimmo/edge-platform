import type { CheckinView } from "./hub";
import { readStopGate } from "./estop";
import { runFinishedTaskCopyCheck } from "./finishedTaskCopy";
import { runLibraryDaily } from "./libraryDaily";
import { isBlockedMonitorUrl, readCappedText, resolveAccessAndBridgeAuth, type MonitorAuthHeaders } from "./monitor";
import { buildCloudSearchAdapters } from "./searchEverywhere";
import { redactSecrets, resolveSecret } from "./security";
import { getHubState } from "./state";
import type { Env } from "./types";

const REPORT_KEY = "hub-daily:report";
const DAY = 86_400_000;
const DAILY_PROBE_TIMEOUT_MS = 10_000;
const DAILY_JSON_MAX_BYTES = 64 * 1024;
const DAILY_HTML_MAX_BYTES = 512 * 1024;
const JOSH_GATEWAY_HEALTH_URL = "https://mcp.joshsimpson.me/health";
const DEFAULT_PAGE_FETCH_PROBE_URL = "https://psychiatry.tools";
const NOTION_VERSION = "2026-03-11";
/** Most Paperclip tasks one daily run may create, so switching the checks on can never flood the board. */
export const MAX_NEW_TASKS_PER_RUN = 5;
const ID = /^[a-z][a-z0-9_-]{0,47}$/;
const EXPIRY_ID = /^(credentials|connections|renewals):[a-z][a-z0-9_-]{0,95}$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+:/-]{0,63}$/;

interface RegistryChecks {
  agents: { id: string; expectedVersion: string }[];
  connections: string[];
  expiries: { id: string; expiresOn: string }[];
}

interface Task { key: string; title: string; description: string }

function registryChecks(raw: string): RegistryChecks {
  const value = JSON.parse(raw) as RegistryChecks;
  if (!value || !Array.isArray(value.agents) || !Array.isArray(value.connections) || !Array.isArray(value.expiries) ||
      value.agents.length > 200 || value.connections.length > 200 || value.expiries.length > 500 ||
      value.agents.some((row) => !row || typeof row.id !== "string" || !ID.test(row.id) ||
        typeof row.expectedVersion !== "string" || !VERSION.test(row.expectedVersion) || redactSecrets(row.expectedVersion) !== row.expectedVersion) ||
      value.connections.some((id) => typeof id !== "string" || !ID.test(id)) ||
      value.expiries.some((row) => !row || typeof row.id !== "string" || !EXPIRY_ID.test(row.id) ||
        typeof row.expiresOn !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(row.expiresOn) ||
        !Number.isFinite(Date.parse(row.expiresOn)) || new Date(row.expiresOn).toISOString().slice(0, 10) !== row.expiresOn)) {
    throw new Error("invalid_hub_registry_checks");
  }
  return value;
}

export function perthDay(nowMs: number): string {
  return new Date(nowMs + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** Personal/billing renewals belong in Todoist Renewals & bills + Google Calendar Subscriptions, never Paperclip (29 Dec 2026). */
const isInfraExpiry = (id: string) => !id.startsWith("renewals:");

export function expiryTasks(rows: RegistryChecks["expiries"], day: string): Task[] {
  // Soonest first, so the daily cap always takes the most urgent ones.
  return [...rows].filter(({ id }) => isInfraExpiry(id)).sort((a, b) => a.expiresOn.localeCompare(b.expiresOn)).flatMap(({ id, expiresOn }) => {
    const days = (Date.parse(expiresOn) - Date.parse(day)) / DAY;
    if (days > 30) return [];
    const threshold = days <= 14 ? 14 : 30;
    return [{
      key: `expiry:${id}:${expiresOn}:${threshold}`,
      // Paperclip returns an open task that has the same title, so each item and stage needs its own.
      title: `${days < 0 ? "Expired" : "Expires"} ${expiresOn}: ${id} (${threshold}-day reminder)`,
      description: `Registry item ${id}. Expiry ${expiresOn}. Verify the renewal in the originating service.`,
    }];
  });
}

/** A passed date left unchanged would never warn again, so say once a month that the list needs new dates. */
export function outOfDateTask(rows: RegistryChecks["expiries"], day: string): Task[] {
  const old = rows.filter(({ id, expiresOn }) => isInfraExpiry(id) && (Date.parse(expiresOn) - Date.parse(day)) / DAY < -7).map(({ id }) => id);
  if (!old.length) return [];
  const month = day.slice(0, 7);
  return [{
    key: `expiry-dates-old:${month}`,
    title: `Update passed renewal dates (${month})`,
    description: `These dates passed more than a week ago, so they no longer give warnings: ${old.join(", ")}. Check each renewal, then update the list.`,
  }];
}

export function versionReport(agents: RegistryChecks["agents"], rows: CheckinView[]) {
  const byId = new Map(rows.filter((row) => row.kind === "agent").map((row) => [row.agent, row]));
  return agents.map(({ id, expectedVersion }) => {
    const row = byId.get(id);
    const reported = row?.observed !== "stale" && row?.version && VERSION.test(row.version) && redactSecrets(row.version) === row.version ? row.version : null;
    const state = reported === null ? "unreported" : reported === expectedVersion ? "current" : "drift";
    return { id, expectedVersion, reported, state };
  });
}

async function paperclip(env: Env) {
  const binding = env.PAPERCLIP_SERVICE;
  const token = env.PAPERCLIP_ALERTS_API_KEY?.trim();
  const shared = await resolveSecret(env.PAPERCLIP_API_KEY, env.SS_PAPERCLIP_API_KEY);
  if (!binding || !token || token === shared?.trim() || !env.PAPERCLIP_COMPANY_ID || !env.PAPERCLIP_PUBLIC_URL) return null;
  const route = `${env.PAPERCLIP_PUBLIC_URL.replace(/\/+$/, "")}/api/companies/${encodeURIComponent(env.PAPERCLIP_COMPANY_ID)}`;
  return (path: string, init?: RequestInit) => binding.fetch(route + path, {
    ...init, redirect: "manual", signal: AbortSignal.timeout(10_000),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  });
}

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);

function httpsUrl(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

async function readJsonProbe(
  url: string,
  headers: Record<string, string>,
  check: (data: unknown) => boolean,
  errorCode: string,
): Promise<void> {
  const safeUrl = httpsUrl(url);
  if (!safeUrl) throw new Error(errorCode);
  let response: Response;
  try {
    response = await fetch(safeUrl, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(DAILY_PROBE_TIMEOUT_MS),
      headers,
    });
  } catch {
    throw new Error(errorCode);
  }
  if (response.status !== 200) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error(errorCode);
  }
  let text: string | null;
  try {
    text = await readCappedText(response, DAILY_JSON_MAX_BYTES);
  } catch {
    throw new Error(errorCode);
  }
  if (text === null) throw new Error(errorCode);
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(errorCode);
  }
  if (!check(data)) throw new Error(errorCode);
}

async function readMarkerProbe(url: string, marker: string, errorCode: string): Promise<void> {
  const safeUrl = httpsUrl(url);
  if (!safeUrl) throw new Error(errorCode);
  let response: Response;
  try {
    response = await fetch(safeUrl, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(DAILY_PROBE_TIMEOUT_MS),
      headers: { "cache-control": "no-cache, no-store" },
    });
  } catch {
    throw new Error(errorCode);
  }
  if (response.status !== 200) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error(errorCode);
  }
  let text: string | null;
  try {
    text = await readCappedText(response, DAILY_HTML_MAX_BYTES);
  } catch {
    throw new Error(errorCode);
  }
  if (text === null || !text.includes(marker)) throw new Error(errorCode);
  // An Access login page is HTTP 200 HTML. It must never count as the service being healthy.
  if (/cloudflare access|sign in\s*[·.•-]\s*cloudflare/i.test(text) || /<title>\s*Sign in/i.test(text)) {
    throw new Error(errorCode);
  }
}

async function outlookProbe(env: Env, auth?: MonitorAuthHeaders) {
  const base = env.MAIL_MCP_URL?.trim().replace(/\/+$/, "");
  if (!base) return undefined;
  const { mailMcpToken, accessClientId, accessClientSecret } = auth ?? await resolveAccessAndBridgeAuth(env);
  if (!mailMcpToken || !accessClientId || !accessClientSecret) return undefined;
  return async () => {
    const response = await fetch(`${base}/mcp`, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(DAILY_PROBE_TIMEOUT_MS),
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        authorization: `Bearer ${mailMcpToken}`,
        "CF-Access-Client-Id": accessClientId,
        "CF-Access-Client-Secret": accessClientSecret,
      },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "outlook_stores", arguments: {} },
      }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("outlook_read_failed");
    }
    const raw = await readCappedText(response, DAILY_JSON_MAX_BYTES);
    if (raw === null) throw new Error("outlook_read_failed");
    const { id, error, result } = JSON.parse(raw) as {
      id?: unknown;
      error?: unknown;
      result?: { isError?: boolean; content?: { type?: string; text?: string }[] };
    };
    const stores = result?.content;
    if (id !== 1 || error || result?.isError || !Array.isArray(stores) ||
        !stores.length || !stores.every((store) =>
          store?.type === "text" && typeof store.text === "string" && store.text.trim())) {
      throw new Error("outlook_read_unverified");
    }
  };
}

export async function readHubDailyReport(env: Env) {
  return env.HUB_REGISTRY_CHECKS ? env.OAUTH_KV?.get(REPORT_KEY, "json") ?? null : null;
}

// Daily schedule, generic traffic only. A missing real read stays unconfigured.
export async function runHubDailyChecks(env: Env, loadCheckins: () => Promise<CheckinView[] | null>, nowMs: number) {
  // These two run first: they need no registry checks. If the library test cannot record, its check-in goes stale.
  await runLibraryDaily(env, nowMs).catch(() => console.error("library_daily_not_recorded"));
  await runFinishedTaskCopyCheck(env, nowMs).catch(() => console.error("finished_task_copy_not_checked"));
  if (!env.HUB_REGISTRY_CHECKS || !env.OAUTH_KV) return;
  const estop = await readStopGate(env, nowMs);
  if (estop.stopped || estop.corrupt) return;
  const registry = registryChecks(env.HUB_REGISTRY_CHECKS);
  const day = perthDay(nowMs);
  const existing = await env.OAUTH_KV.get<{ day: string; taskErrors: number }>(REPORT_KEY, "json");
  if (existing?.day === day && existing.taskErrors === 0) return;

  const wanted = new Set(registry.connections);
  const workerProbeUrls = {
    "josh-mcp-broker": wanted.has("josh-mcp-broker") ? httpsUrl(env.MCP_BROKER_HEALTH_URL) : null,
    "josh-mcp-comms": wanted.has("josh-mcp-comms") ? httpsUrl(env.MCP_COMMS_HEALTH_URL) : null,
    "josh-mcp-control": wanted.has("josh-mcp-control") ? httpsUrl(env.MCP_CONTROL_HEALTH_URL) : null,
    "josh-estate-mcp-portal": wanted.has("josh-estate-mcp-portal") ? httpsUrl(env.MCP_PORTAL_HEALTH_URL) : null,
  };
  const needsAccessAuth = wanted.has("outlook-local") || wanted.has("zotero") || Object.values(workerProbeUrls).some(Boolean);
  const accessAuth = needsAccessAuth ? await resolveAccessAndBridgeAuth(env) : undefined;
  const workerAccessHeaders: Record<string, string> = {};
  if (accessAuth?.accessClientId && accessAuth?.accessClientSecret) {
    workerAccessHeaders["CF-Access-Client-Id"] = accessAuth.accessClientId;
    workerAccessHeaders["CF-Access-Client-Secret"] = accessAuth.accessClientSecret;
  }
  const pageFetchUrl = wanted.has("page-fetch")
    ? httpsUrl(env.PAGE_FETCH_PROBE_URL?.trim() || DEFAULT_PAGE_FETCH_PROBE_URL)
    : null;
  const safePageFetchUrl = pageFetchUrl && !isBlockedMonitorUrl(pageFetchUrl) ? pageFetchUrl : null;
  const pc = await paperclip(env);
  const outlook = wanted.has("outlook-local") ? await outlookProbe(env, accessAuth) : undefined;
  const zoteroBase = env.ZOTERO_MCP_URL?.trim().replace(/\/+$/, "");
  const zoteroProbe = zoteroBase && accessAuth?.accessClientId && accessAuth?.accessClientSecret
    ? () => readJsonProbe(
      `${zoteroBase}/health`,
      { "CF-Access-Client-Id": accessAuth.accessClientId!, "CF-Access-Client-Secret": accessAuth.accessClientSecret! },
      (d) => isObj(d) && d.ok === true,
      "zotero_read_failed",
    )
    : undefined;
  const hubStateStub = wanted.has("edge-hub") && typeof env.HUB_STATE?.idFromName === "function" && typeof env.HUB_STATE?.get === "function"
    ? getHubState(env)
    : null;
  const edgeHubProbe = hubStateStub && typeof hubStateStub.getSummary === "function"
    ? async () => {
      const summary = await hubStateStub.getSummary();
      if (!summary || !Array.isArray(summary.monitors)) throw new Error("edge_hub_self_check_failed");
    }
    : undefined;
  const openclawUrl = wanted.has("openclaw-cloud") ? httpsUrl(env.OPENCLAW_PUBLIC_URL) : null;
  const hermesUrl = wanted.has("hermes-cloud") ? httpsUrl(env.HERMES_AGENT_HEALTH_URL) : null;
  const telegramToken = wanted.has("telegram")
    ? (await resolveSecret(env.TELEGRAM_BOT_TOKEN, env.SS_TELEGRAM_BOT_TOKEN))?.trim()
    : undefined;
  const notionToken = wanted.has("notion") ? env.NOTION_SEARCH_TOKEN?.trim() : undefined;
  const { adapters } = buildCloudSearchAdapters(env);
  const probes: Partial<Record<string, () => Promise<void>>> = {
    "outlook-local": outlook,
    zotero: zoteroProbe,
    "edge-hub": edgeHubProbe,
    ...(wanted.has("josh-gateway") ? {
      "josh-gateway": () => readJsonProbe(env.MCP_GATEWAY_HEALTH_URL?.trim() || JOSH_GATEWAY_HEALTH_URL, {}, (d) => isObj(d) && d.ok === true, "josh_gateway_read_failed"),
    } : {}),
    ...(workerProbeUrls["josh-mcp-broker"] && !isBlockedMonitorUrl(workerProbeUrls["josh-mcp-broker"]) ? {
      "josh-mcp-broker": () => readJsonProbe(workerProbeUrls["josh-mcp-broker"]!, workerAccessHeaders, (d) => isObj(d) && d.ok === true, "josh_mcp_broker_read_failed"),
    } : {}),
    ...(workerProbeUrls["josh-mcp-comms"] && !isBlockedMonitorUrl(workerProbeUrls["josh-mcp-comms"]) ? {
      "josh-mcp-comms": () => readJsonProbe(workerProbeUrls["josh-mcp-comms"]!, workerAccessHeaders, (d) => isObj(d) && d.ok === true, "josh_mcp_comms_read_failed"),
    } : {}),
    ...(workerProbeUrls["josh-mcp-control"] && !isBlockedMonitorUrl(workerProbeUrls["josh-mcp-control"]) ? {
      "josh-mcp-control": () => readJsonProbe(workerProbeUrls["josh-mcp-control"]!, workerAccessHeaders, (d) => isObj(d) && d.ok === true, "josh_mcp_control_read_failed"),
    } : {}),
    ...(workerProbeUrls["josh-estate-mcp-portal"] && !isBlockedMonitorUrl(workerProbeUrls["josh-estate-mcp-portal"]) ? {
      "josh-estate-mcp-portal": () => readJsonProbe(workerProbeUrls["josh-estate-mcp-portal"]!, workerAccessHeaders, (d) => isObj(d) && d.ok === true, "josh_estate_mcp_portal_read_failed"),
    } : {}),
    ...(safePageFetchUrl ? {
      "page-fetch": async () => {
        const response = await fetch(safePageFetchUrl, {
          method: "GET",
          redirect: "manual",
          signal: AbortSignal.timeout(DAILY_PROBE_TIMEOUT_MS),
          headers: { "cache-control": "no-cache, no-store" },
        });
        if (response.status !== 200) {
          await response.body?.cancel?.().catch(() => {});
          throw new Error("page_fetch_read_failed");
        }
        const text = await readCappedText(response, DAILY_HTML_MAX_BYTES);
        if (text === null || !text.trim()) throw new Error("page_fetch_read_failed");
      },
    } : {}),
    ...(openclawUrl ? {
      "openclaw-cloud": () => readMarkerProbe(openclawUrl, "OpenClaw", "openclaw_read_failed"),
    } : {}),
    ...(hermesUrl ? {
      "hermes-cloud": () => readJsonProbe(hermesUrl, {}, (d) => isObj(d) && d.ok === true, "hermes_cloud_read_failed"),
    } : {}),
    ...(telegramToken ? {
      telegram: () => readJsonProbe(
        `https://api.telegram.org/bot${telegramToken}/getMe`,
        {},
        (d) => isObj(d) && d.ok === true && isObj(d.result) && d.result.is_bot === true,
        "telegram_read_failed",
      ),
    } : {}),
    ...(notionToken ? {
      notion: () => readJsonProbe(
        "https://api.notion.com/v1/users/me",
        { authorization: `Bearer ${notionToken}`, "notion-version": NOTION_VERSION },
        (d) => isObj(d) && (d.object === "user" || typeof d.id === "string"),
        "notion_read_failed",
      ),
    } : {}),
    ...(pc ? { paperclip: async () => {
      const response = await pc("/agents");
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error("paperclip_read_failed");
      }
      const raw = await readCappedText(response, DAILY_JSON_MAX_BYTES);
      if (raw === null) throw new Error("paperclip_read_failed");
      const data: unknown = JSON.parse(raw);
      if (!Array.isArray(data)) throw new Error("paperclip_read_unverified");
    } } : {}),
    ...(adapters.clinical_rag ? { "clinical-rag": async () => {
      await adapters.clinical_rag!({ query: "public clinical guidelines", limit: 1, since: null });
    } } : {}),
  };
  const connections = await Promise.all([...new Set(registry.connections)].map(async (id) => {
    const probe = Object.hasOwn(probes, id) ? probes[id] : undefined;
    if (!probe) return { id, state: "unconfigured" };
    try {
      await probe();
      return { id, state: "ok" };
    } catch {
      return { id, state: "failed" };
    }
  }));
  const versions = versionReport(registry.agents, await loadCheckins() ?? []);
  const reminders = expiryTasks(registry.expiries, day);
  // Broken connections first: the daily limit must not leave one waiting behind a backlog of date reminders.
  const tasks = connections.filter((c) => c.state === "failed").map(({ id }) => ({
    key: `reconnect:${id}`, title: `Reconnect Hub connection: ${id}`, description: "The daily read-only tool call failed. Verify the connection before closing this task.",
  }));
  tasks.push(...reminders, ...outOfDateTask(registry.expiries, day));
  for (const { id, state } of versions) {
    if (state === "drift") tasks.push({
      key: `version:${id}`, title: `Hub version drift: ${id}`, description: "Compare the agent check-in with the expected version in the registry.",
    });
  }

  // A connection that works again forgets its task, so the next failure raises a new one.
  for (const { id, state } of connections) {
    if (state !== "ok" || !await env.OAUTH_KV.get(`hub-daily:task:reconnect:${id}`)) continue;
    const episode = `hub-daily:episode:reconnect:${id}`;
    await env.OAUTH_KV.put(episode, String(Number(await env.OAUTH_KV.get(episode) || 0) + 1));
    await env.OAUTH_KV.delete(`hub-daily:task:reconnect:${id}`);
  }

  let taskErrors = 0;
  let created = 0;
  let deferred = 0;
  for (const task of new Map(tasks.map((item) => [item.key, item])).values()) {
    if (created + taskErrors >= MAX_NEW_TASKS_PER_RUN) {
      deferred++; // left for tomorrow's run
      continue;
    }
    const receipt = `hub-daily:task:${task.key}`;
    if (await env.OAUTH_KV.get(receipt)) continue;
    const episode = task.key.startsWith("reconnect:") ? Number(await env.OAUTH_KV.get(`hub-daily:episode:${task.key}`) || 0) : 0;
    const state = await readStopGate(env);
    if (state.stopped || state.corrupt) return;
    try {
      if (!pc) throw new Error("paperclip_write_unavailable");
      const response = await pc("/issues", {
        method: "POST",
        body: JSON.stringify({ title: task.title, description: task.description, status: "todo", priority: "medium", idempotencyKey: `josa-951:${task.key}${episode ? `:${episode}` : ""}` }),
      });
      if (!response.ok || response.status === 202) {
        await response.body?.cancel();
        throw new Error("paperclip_write_unconfirmed");
      }
      const result = await response.json() as { id?: string };
      if (!result.id) throw new Error("paperclip_write_unconfirmed");
      await env.OAUTH_KV.put(receipt, result.id);
      created++;
    } catch {
      taskErrors++;
    }
  }
  await env.OAUTH_KV.put(REPORT_KEY, JSON.stringify({ day, checked_at: new Date(nowMs).toISOString(), connections, versions, expiryThresholds: reminders.length, taskErrors, tasksDeferred: deferred }));
}
