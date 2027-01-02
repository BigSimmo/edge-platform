export interface SecretsStoreLike {
  get(): Promise<string>;
}

export interface Env {
  THROTTLE_KV: KVNamespace;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_BOT_TOKEN_STORE?: SecretsStoreLike;
  TELEGRAM_CHAT_ID: string;
  THROTTLE_WINDOW_SECONDS?: string;
  /** The hub's existing intake queue. Agents get each error there first; without it, or if it refuses, Josh does. */
  INTAKE_QUEUE?: Queue<AgentTask>;
  /** The hub's public stop state. While the stop is on, the hub drops queued tasks after a few tries. */
  STOP_URL?: string;
}

/** The fields of the hub's IntakeMessage (src/types.ts) that this Worker fills in. */
export interface AgentTask {
  id: string;
  source: string;
  title: string;
  body: string;
  priority: "normal";
  target: "paperclip";
}

// One report per program in this time, however many errors it has, so a program stuck in a loop can't start hundreds of
// agent tasks. The task sends the agent to that program's logs, which hold every error.
const DEFAULT_THROTTLE_SECONDS = 6 * 60 * 60;
// Agents' tasks pass through these two, so neither can be trusted to deliver news of its own errors.
const HUB = "josh-edge-hub";
const TASK_ROUTE = [HUB, "paperclip-hub"];
const PERTH_OFFSET_HOURS = 8;

const PLAIN_NAMES: Record<string, string> = {
  [HUB]: "the hub",
  "josh-mcp-gateway": "the tool gateway",
  "paperclip-hub": "the Paperclip web address",
  "josh-telegram-bots": "the Telegram bots",
  "josh-approval-notary": "the approval checker",
};
const INTERNAL_INGEST_HOST = "tail-monitor.internal";
const INTERNAL_SOURCE_HEADER = "x-tail-monitor-source";

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/\b\d{8,12}:[A-Za-z0-9_-]{30,}\b/g, "[TG_BOT_TOKEN_REDACTED]"],
  [/pcp_[A-Za-z0-9_-]{10,}/g, "pcp_[REDACTED]"],
  [/sk-(?:proj-|live-|test-|ant-[a-z0-9-]+)?[A-Za-z0-9_-]{16,}/gi, "sk-[REDACTED]"],
  [/gh[pousr]_[A-Za-z0-9]{20,}/g, "gh_[REDACTED]"],
  [/github_pat_[A-Za-z0-9_]{20,}/g, "github_pat_[REDACTED]"],
  [/AIza[0-9A-Za-z_-]{30,}/g, "AIza[REDACTED]"],
  [/xox[baprs]-[A-Za-z0-9-]{16,}/gi, "xox-[REDACTED]"],
  [/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, "[JWT_REDACTED]"],
  [/(\bBearer\s+)[A-Za-z0-9._~+/-]{12,}=*/gi, "$1[REDACTED]"],
  [/(\bBasic\s+)[A-Za-z0-9+/=]{8,}/gi, "$1[REDACTED]"],
  [/([?&](?:api_?key|token|secret|password|passwd|auth|sig|signature|key)=)[^&\s]+/gi, "$1[REDACTED]"],
  [/((?:CF[-_]Access[-_]Client[-_]Secret|cf-aig-authorization|authorization|x-api-key)\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]"],
];

// Isolate-local burst cache so duplicate errors inside one batch or warm isolate
// never emit repeat alerts even before KV eventual consistency settles.
const localThrottleUntil = new Map<string, number>();

export function redactSecrets(input: string): string {
  let out = input || "";
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

function sanitizeUrlPath(rawUrl: string | undefined): string {
  if (!rawUrl) return "";
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith("/")) {
    return redactSecrets(trimmed.split("?")[0] || "/").slice(0, 160);
  }
  try {
    const parsed = new URL(trimmed);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return redactSecrets(trimmed.split("?")[0] || "").slice(0, 160);
  }
}

function isFetchEvent(event: TraceItem["event"]): event is TraceItemFetchEventInfo {
  return Boolean(event && typeof event === "object" && "request" in event);
}

function isScheduledEvent(event: TraceItem["event"]): event is TraceItemScheduledEventInfo {
  return Boolean(event && typeof event === "object" && "cron" in event);
}

function isQueueEvent(event: TraceItem["event"]): event is TraceItemQueueEventInfo {
  return Boolean(event && typeof event === "object" && "queue" in event);
}

function describeTrigger(event: TraceItem["event"]): string {
  if (isFetchEvent(event)) {
    const method = (event.request?.method || "FETCH").toUpperCase();
    const safeUrl = sanitizeUrlPath(event.request?.url);
    const status = event.response?.status;
    return `${method} ${safeUrl}${typeof status === "number" ? ` -> ${status}` : ""}`;
  }
  if (isScheduledEvent(event)) {
    return `cron(${event.cron})`;
  }
  if (isQueueEvent(event)) {
    return `queue(${event.queue}, batch=${event.batchSize})`;
  }
  return "worker-event";
}

export interface DetectedFailure {
  scriptName: string;
  kind: string;
  signature: string;
  summary: string;
  trigger: string;
  cpuMs: number;
  wallMs: number;
}

function firstLine(text: string | undefined, maxLen = 200): string {
  if (!text) return "";
  const line = text.replace(/\r?\n[\s\S]*/m, "").trim();
  return redactSecrets(line).slice(0, maxLen);
}

export function classifyTraceItem(item: TraceItem): DetectedFailure | null {
  const scriptName = (item.scriptName || "unknown-worker").trim();
  const outcome = (item.outcome || "unknown").trim();
  const exceptions = Array.isArray(item.exceptions) ? item.exceptions : [];

  // A 5xx answer alone is not a crash. The hub, the tool gateway and the Paperclip address send hundreds on purpose
  // (PC asleep, stop on, slow upstream), and the hub's own checks already watch those services.
  const isCpuOrMem = outcome === "exceededCpu" || outcome === "exceededMemory";
  const hasException = exceptions.length > 0 || outcome === "exception";
  const isOtherFatal = outcome === "scriptNotFound" || outcome === "internalError";

  if (!isCpuOrMem && !hasException && !isOtherFatal) {
    return null;
  }

  let kind = outcome;
  let signature = outcome;
  let detail = "";

  if (isCpuOrMem) {
    kind = outcome;
    signature = outcome;
    detail = `Worker resource limit reached (${outcome})`;
  } else if (hasException) {
    const firstEx = exceptions[0];
    const exName = firstLine(firstEx?.name || "UncaughtException", 64) || "UncaughtException";
    const exMsg = firstLine(firstEx?.message || outcome, 200);
    kind = `exception:${exName}`;
    signature = `${exName}:${exMsg.slice(0, 100)}`;
    detail = exMsg ? `${exName}: ${exMsg}` : exName;
  } else {
    kind = outcome;
    signature = outcome;
    detail = `Worker invocation failed with outcome=${outcome}`;
  }

  return {
    scriptName,
    kind,
    signature,
    summary: redactSecrets(detail).slice(0, 240),
    trigger: describeTrigger(item.event),
    cpuMs: Math.round((item.cpuTime || 0) * 10) / 10,
    wallMs: Math.round((item.wallTime || 0) * 10) / 10,
  };
}

export interface IngestPayload {
  script?: unknown;
  outcome?: unknown;
  error?: unknown;
  path?: unknown;
  status?: unknown;
  timestamp?: unknown;
}

export function classifyIngestPayload(payload: IngestPayload): DetectedFailure | null {
  const scriptName =
    typeof payload.script === "string" && /^[a-z0-9-]{1,63}$/.test(payload.script) ? payload.script : "unknown-worker";
  const outcome =
    typeof payload.outcome === "string" && payload.outcome.trim()
      ? firstLine(payload.outcome, 64)
      : "exception";
  const safePath =
    typeof payload.path === "string" && payload.path.trim()
      ? sanitizeUrlPath(payload.path)
      : "/";
  const status =
    typeof payload.status === "number" && Number.isFinite(payload.status)
      ? Math.trunc(payload.status)
      : undefined;
  const errorText =
    typeof payload.error === "string" && payload.error.trim()
      ? firstLine(payload.error, 200)
      : "";

  const isCpuOrMem = outcome === "exceededCpu" || outcome === "exceededMemory";
  const is5xx = typeof status === "number" && status >= 500;
  const isFailureOutcome =
    outcome === "exception" || outcome === "internalError" || outcome === "scriptNotFound" || Boolean(errorText);

  if (!isCpuOrMem && !is5xx && !isFailureOutcome) {
    return null;
  }

  const kind = isCpuOrMem
    ? outcome
    : is5xx && !errorText
      ? `http_${status}`
      : `ingest:${outcome}`;
  const summary = errorText || (is5xx ? `Unhandled HTTP ${status}` : `Worker failure (${outcome})`);
  const signature = `${kind}:${safePath}:${summary.slice(0, 100)}`;

  return {
    scriptName,
    kind,
    signature,
    summary: redactSecrets(summary).slice(0, 240),
    trigger: Number.isInteger(status) && Number(status) >= 100 && Number(status) <= 599 ? `HTTP ${status}` : "not given", // the path is the caller's free text
    cpuMs: 0,
    wallMs: 0,
  };
}

async function throttleKey(scriptName: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(scriptName),
  );
  const hex = Array.from(new Uint8Array(digest))
    .slice(0, 16)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `tail:throttle:${hex}`;
}

async function shouldAlert(
  env: Env,
  failure: DetectedFailure,
  windowSeconds: number,
): Promise<boolean> {
  const key = await throttleKey(failure.scriptName);
  const now = Date.now();
  const cachedUntil = localThrottleUntil.get(key) || 0;
  if (now < cachedUntil) {
    return false;
  }

  // Reserve locally before awaiting KV so concurrent items in the same batch deduplicate.
  localThrottleUntil.set(key, now + windowSeconds * 1000);
  if (localThrottleUntil.size > 512) {
    const firstKey = localThrottleUntil.keys().next().value;
    if (firstKey) localThrottleUntil.delete(firstKey);
  }

  try {
    const existing = Number(await env.THROTTLE_KV.get(key));
    if (existing) {
      localThrottleUntil.set(key, Math.min(existing, now) + windowSeconds * 1000); // the rest of that window, not a new one
      return false;
    }
  } catch {
    // Fall back to isolate-local throttle if KV is momentarily unavailable.
  }

  return true;
}

/** A program stuck in a loop must not fill the task list: after its first error, at most this many different ones a window. */
const MAX_OTHER_FAULTS = 2;

/** This copy's own list, because KV refuses quick repeat writes and a lost one must not lift the limit. */
const localFaults = new Map<string, { until: number; faults: Set<string> }>();

function ownFaults(key: string, until: number): Set<string> {
  let own = localFaults.get(key);
  if (!own || own.until <= Date.now()) {
    own = { until, faults: new Set() };
    localFaults.set(key, own);
  }
  return own.faults;
}

/** The same fault keeps its name when only a number, an id or a link in its message changes. */
async function faultName(failure: DetectedFailure): Promise<string> {
  const words = failure.summary.toLowerCase().replace(/https?:\/\/\S+/g, "").split(/[^a-z0-9_-]+/).filter((w) => w && !/\d/.test(w));
  return (await throttleKey(`${failure.scriptName}|${failure.kind}|${words.join(" ")}`)).slice(-32);
}

/** Different faults already passed on for this program in the current window, or null if there is no record. */
async function knownFaults(env: Env, key: string): Promise<string[] | null> {
  const list: unknown = JSON.parse((await env.THROTTLE_KV.get(`${key}:faults`)) || "null");
  return Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : null;
}

/**
 * A second, different error in a program already reported gets its own quiet task for the agents. It never messages
 * Josh, and if it can't be queued the next one tries again: the first report already tells agents to look for more.
 */
async function reportOtherFault(env: Env, failure: DetectedFailure, windowSeconds: number): Promise<boolean> {
  if (!env.INTAKE_QUEUE || TASK_ROUTE.includes(failure.scriptName)) return false;
  const key = await throttleKey(failure.scriptName);
  const now = Date.now();
  const until = localThrottleUntil.get(key) || now + windowSeconds * 1000;
  const fault = await faultName(failure);
  const seen = `${key}:${fault}`, full = `${key}:full`;
  if (now < (localThrottleUntil.get(seen) || 0) || now < (localThrottleUntil.get(full) || 0)) return false;
  localThrottleUntil.set(seen, until); // reserved before waiting, as in shouldAlert
  const own = ownFaults(key, until);
  try {
    const saved = await knownFaults(env, key);
    const known = [...new Set([...(saved ?? []), ...own])];
    if (!known.length) {
      // Without a record this may well be the error already passed on, so note it and stay quiet.
      own.add(fault);
      await rememberFaults(env, key, [fault], (until - now) / 1000);
      return false;
    }
    if (known.includes(fault)) return false;
    if (known.length > MAX_OTHER_FAULTS) {
      localThrottleUntil.set(full, until);
      return false;
    }
    own.add(fault); // counted before waiting, so errors arriving together can't pass the limit
    if (!(await agentsCanBeTold(env))) throw new Error("not now");
    await env.INTAKE_QUEUE.send(agentTask(failure, fault, now, windowSeconds));
    await rememberFaults(env, key, [...new Set([...known, ...own])], (until - now) / 1000);
    return true;
  } catch {
    own.delete(fault);
    localThrottleUntil.delete(seen);
    return false;
  }
}

const rememberFaults = (env: Env, key: string, faults: string[], seconds: number): Promise<void> =>
  env.THROTTLE_KV.put(`${key}:faults`, JSON.stringify(faults), { expirationTtl: Math.max(60, Math.ceil(seconds)) }).catch(() => {});

async function resolveTelegramToken(env: Env): Promise<string> {
  if (env.TELEGRAM_BOT_TOKEN_STORE) {
    try {
      const storeVal = (await env.TELEGRAM_BOT_TOKEN_STORE.get()).trim();
      if (storeVal) return storeVal;
    } catch {
      // Fall back to Worker secret if Secrets Store binding fails or is absent.
    }
  }
  return (env.TELEGRAM_BOT_TOKEN || "").trim();
}

const plainName = (scriptName: string) => PLAIN_NAMES[scriptName] || `a Cloudflare program (${scriptName})`;

/** What went wrong in everyday words. The error's own text is never used: it can hold private details. */
export function plainReason(kind: string): string {
  if (kind === "exceededCpu") return "It ran out of processing time.";
  if (kind === "exceededMemory") return "It ran out of memory.";
  if (kind.startsWith("http_")) return "It could not answer a request.";
  return "It hit an error it could not handle.";
}

/** The kind of page only. The rest of an address can be a private link. */
const pageGroup = (trigger: string) => trigger.replace(/(https?:\/\/[^/\s]+)?(\/[^/\s]+)\/\S+/, "$1$2/...");

export function agentTask(failure: DetectedFailure, key: string, nowMs: number, windowSeconds: number): AgentTask {
  const name = plainName(failure.scriptName);
  return {
    // The hub ignores an id it already has, so a repeat in the same window adds nothing.
    id: `err_${key.slice(-32)}_${Math.floor(nowMs / 1000 / windowSeconds)}`,
    source: "error-watch",
    title: `Check a hidden error in ${name}`,
    body: [
      `${name[0].toUpperCase()}${name.slice(1)} had an error at ${new Date(nowMs).toISOString()}. ${plainReason(failure.kind)}`,
      `Program: ${failure.scriptName}. Set off by: ${pageGroup(failure.trigger)}.`,
      `Read that program's logs in Cloudflare for the last ${Math.max(1, Math.round(windowSeconds / 3600))} hours; there may be more than one error. Look only.`,
      "If it is harmless or already fixed, close this. If it needs a change, use the normal review. Tell Josh, in plain English, only if something in use is broken.",
    ].join("\n"),
    priority: "normal",
    target: "paperclip",
  };
}

export function telegramText(failure: DetectedFailure): string {
  return [
    `AMBER: Something went wrong in ${plainName(failure.scriptName)}.`,
    `What it means: ${plainReason(failure.kind)} It may have been a one-off.`,
    "You need to: nothing yet. If something isn't working, ask Claude in the main chat to check it.",
  ].join("\n");
}

/** Only a readable, clear stop state says a queued task will be delivered. */
async function agentsCanBeTold(env: Env): Promise<boolean> {
  if (!env.STOP_URL) return false;
  try {
    const r = await fetch(env.STOP_URL, { redirect: "manual", signal: AbortSignal.timeout(5000), headers: { "user-agent": "josh-tail-monitor" } });
    if (!r.ok) return false;
    const state = (await r.json()) as { stopped?: unknown; corrupt?: unknown };
    return state.stopped === false && state.corrupt === false;
  } catch {
    return false;
  }
}

/** Agents first. Josh hears by Telegram only if agents can't be told, or if the error is on the way to them. */
async function report(env: Env, failure: DetectedFailure, windowSeconds: number): Promise<boolean> {
  const key = await throttleKey(failure.scriptName);
  // Recorded only once someone has been told. KV refuses two writes to a key within a second, so a record made first
  // could not be taken back.
  const remember = async () => {
    await env.THROTTLE_KV.put(key, String(Date.now()), { expirationTtl: Math.max(60, windowSeconds) }).catch(() => {});
    const fault = await faultName(failure);
    ownFaults(key, Date.now() + windowSeconds * 1000).add(fault);
    await rememberFaults(env, key, [fault], windowSeconds);
  };
  if (env.INTAKE_QUEUE && !TASK_ROUTE.includes(failure.scriptName) && (await agentsCanBeTold(env))) {
    try {
      await env.INTAKE_QUEUE.send(agentTask(failure, key, Date.now(), windowSeconds));
      await remember();
      return true;
    } catch {
      // Fall through to Telegram: an error nobody hears about is what this Worker exists to prevent.
    }
  }
  if (await sendTelegramAlert(env, failure).catch(() => false)) {
    await remember();
    return true;
  }
  console.error(`could not report an error in ${failure.scriptName}`);
  localThrottleUntil.delete(key); // nobody was told, so the next error is free to try again
  return false;
}

async function sendTelegramAlert(env: Env, failure: DetectedFailure): Promise<boolean> {
  const token = await resolveTelegramToken(env);
  const chatId = (env.TELEGRAM_CHAT_ID || "").trim();
  if (!token || !chatId) return false;

  const hour = (new Date().getUTCHours() + PERTH_OFFSET_HOURS) % 24;
  const resp = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      chat_id: chatId,
      text: telegramText(failure),
      disable_web_page_preview: true,
      disable_notification: hour >= 21 || hour < 7, // arrives without a sound overnight
    }),
  });
  await resp.body?.cancel?.().catch(() => {});
  return resp.ok;
}

function getWindowSeconds(env: Env): number {
  const parsedWindow = Number.parseInt(env.THROTTLE_WINDOW_SECONDS || "", 10);
  return Number.isFinite(parsedWindow) && parsedWindow >= 60 ? parsedWindow : DEFAULT_THROTTLE_SECONDS;
}

function jsonReply(data: unknown, status: number): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

export function isAuthorizedInternalIngest(request: Request, url: URL): boolean {
  if (url.hostname.toLowerCase() !== INTERNAL_INGEST_HOST) {
    return false;
  }
  const sourceHeader = (request.headers.get(INTERNAL_SOURCE_HEADER) || "").trim();
  return sourceHeader.length > 0;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return jsonReply(
        {
          ok: true,
          service: "josh-tail-monitor",
          ingestPath: "/ingest",
          throttleWindowSec: getWindowSeconds(env),
        },
        200,
      );
    }

    if (request.method === "POST" && url.pathname === "/ingest") {
      if (!isAuthorizedInternalIngest(request, url)) {
        return jsonReply({ error: "forbidden", detail: "Internal service binding required" }, 403);
      }

      let rawBody: string;
      try {
        rawBody = await request.text();
      } catch {
        return jsonReply({ error: "invalid_body" }, 400);
      }
      if (rawBody.length > 8192) {
        return jsonReply({ error: "payload_too_large" }, 413);
      }

      let parsed: IngestPayload;
      try {
        const obj = JSON.parse(rawBody);
        if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
          return jsonReply({ error: "invalid_json_object" }, 400);
        }
        parsed = obj as IngestPayload;
      } catch {
        return jsonReply({ error: "invalid_json" }, 400);
      }

      const failure = classifyIngestPayload(parsed);
      if (!failure) {
        return jsonReply({ ok: true, alerted: false, throttled: false, ignored: true }, 200);
      }

      const windowSeconds = getWindowSeconds(env);
      const shouldSend = await shouldAlert(env, failure, windowSeconds);
      if (!shouldSend) {
        const alerted = await reportOtherFault(env, failure, windowSeconds);
        return jsonReply({ ok: true, alerted, throttled: !alerted, script: failure.scriptName }, 200);
      }

      const sent = await report(env, failure, windowSeconds);
      return jsonReply({ ok: true, alerted: sent, throttled: false, script: failure.scriptName }, 202);
    }

    return jsonReply({ error: "not_found" }, 404);
  },

  async tail(events: TraceItem[], env: Env, ctx: ExecutionContext): Promise<void> {
    if (!Array.isArray(events) || events.length === 0) return;

    const windowSeconds = getWindowSeconds(env);

    const work = async () => {
      for (const item of events) {
        // Never process tail events emitted by josh-tail-monitor itself to prevent feedback loops.
        if (item.scriptName === "josh-tail-monitor") continue;
        const failure = classifyTraceItem(item);
        if (!failure) continue;
        const shouldSend = await shouldAlert(env, failure, windowSeconds);
        if (!shouldSend) {
          await reportOtherFault(env, failure, windowSeconds);
          continue;
        }
        await report(env, failure, windowSeconds);
      }
    };

    ctx.waitUntil(work());
  },
};
