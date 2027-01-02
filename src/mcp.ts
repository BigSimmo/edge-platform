import { boardsOp, isBoardsItem } from "./hubBoards";
import { isSystemsItem, systemsOp } from "./hubSystems";
import { isTodayItem, todayAgentOp } from "./hubToday";
import { getAgentBrief } from "./agentBrief";
import { isLibraryReviewItem, libraryReviewOp } from "./hubLibraryReview";
import { buildCommandDigest } from "./commandDigest";
import { recordCheckin, validateCheckin } from "./hub";
import type { Env, JobPayload } from "./types";
import { observedMonitorStatus } from "./monitorStatus";
import { collectHealth } from "./health";
import { buildEstateHealthSummary } from "./estateHealth";
import {
  PayloadTooLargeError,
  assertSafeReadUrl,
  checkObjectStoreSendPatientData,
  checkStoreSendPatientData,
  jsonResponse,
  readBoundedBytes,
  redactKeyPatterns,
  redactSecrets,
  requireResolvedBearerAuth,
  validatePcMailCommand,
  validateWorkflowPayload,
} from "./security";
import { getHubState } from "./state";
import { renderMarkdownText } from "./browser";
import { flushPcMailCommandQueue, runMonitorCycle } from "./monitor";
import { listBackups } from "./backups";
import { checkPaperclipBackupFreshness } from "./paperclipBackups";
import { runReadOnlyOpsQuery } from "./opsDb";
import { checkWatchers, listWatchers } from "./watchers";
import { createShareLink, revokeShareLink } from "./shares";
import { readAgentStops, readStopGate } from "./estop";
import {
  authenticateCheckinMcpToken,
  authenticateReadToken,
  authenticateSearchToken,
  CHECKIN_TOKEN_TOOLS,
  executeReadonlyPcCommand,
  getVerifiedCheckinBinding,
  getVerifiedReadBinding,
  isInboxTargetAllowedForClient,
  isReadonlyPcCmdEnabled,
  isSearchTokenRequest,
  isToolAllowedForClient,
  READ_TOKEN_TOOLS,
  resolveClientProfile,
  SEARCH_TOKEN_TOOLS,
  validateReadonlyPcCommand,
} from "./clientPolicy";
import { resolveAccessAndBridgeAuth } from "./monitor";
import { SEARCH_EVERYWHERE_TOOL, buildCloudSearchAdapters, runSearchEverywhere, withoutLibraryForms } from "./searchEverywhere";
import { readBoundedText } from "./directSearch";

export function getAiGatewayInfo(env: Env) {
  const accountId = (env.CF_ACCOUNT_ID || "").trim() || "unconfigured";
  const gatewayId = (env.AI_GATEWAY_ID || "").trim() || "josh-ai-gateway";
  const baseUrl = `https://gateway.ai.cloudflare.com/v1/${accountId}/${gatewayId}`;
  return {
    accountId,
    gatewayId,
    baseUrl,
    compatEndpoint: `${baseUrl}/compat`,
    chatCompletionsEndpoint: `${baseUrl}/compat/chat/completions`,
    providers: {
      openai: `${baseUrl}/openai`,
      anthropic: `${baseUrl}/anthropic`,
      googleAiStudio: `${baseUrl}/google-ai-studio`,
      workersAi: `${baseUrl}/workers-ai`,
    },
    dynamicRoutes: ["dynamic/non-clinical-default", "dynamic/non-clinical-fallback-probe"],
    scope: "non-clinical only",
    authenticationRequired: true,
    authHeader: "cf-aig-authorization: Bearer <CF_AIG_TOKEN>",
    cacheTtlSeconds: 300,
    rateLimit: "60 req / 60s (sliding)",
    retries: { maxAttempts: 3, delayMs: 500, backoff: "exponential" },
  };
}

interface JsonRpcRequest {
  jsonrpc: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const VALID_PRIORITIES = new Set(["low", "normal", "high", "critical"]);
const VALID_TARGETS = new Set(["inbox", "paperclip", "pc-mail-cmd"]);

const MCP_TOOLS = [
  {
    name: "edge_status",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    description: "Get current edge hub summary including inbox counts, monitor states, recent webhook events, and a health block (Paperclip agent status, PC, newest backup age, inbox backlog).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "edge_brief",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    description: "Compact (<6 KB) brief for agents: ok flag, problems, stale/failing agents, top needs-you items (no detail), Paperclip task counts, newest backup age per kind, ESTOP state, rules alignment. Prefer this over edge_status.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "edge_command_digest",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    description: "Phone-first morning summary: needs-you counts, JOSA ids, and Paperclip links. Shared callers get ids only, never task titles. Read-only.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "edge_checkin",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description:
      "Record this agent's heartbeat on the central hub (one row per agent, overwritten each time). Call every interval_min minutes. Optional rules = {file: short hash} for rules-alignment checks. Status only: never put mail text, patient details or secrets in note.",
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", description: "Lower-case id, e.g. hermes-cloud" },
        kind: { type: "string", enum: ["agent", "service", "timer", "host", "connection", "source"] },
        lane: { type: "string", enum: ["system", "personal", "work", "projects"] },
        status: { type: "string", enum: ["ok", "warn", "fail"] },
        host: { type: "string" },
        version: { type: "string" },
        rules_version: { type: "string" },
        rules: { type: "object", additionalProperties: { type: "string" } },
        note: { type: "string", maxLength: 200 },
        interval_min: { type: "integer", minimum: 1, maximum: 1440 },
      },
      required: ["agent"],
      additionalProperties: false,
    },
  },
  {
    name: "edge_monitor_check",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    description: "Run an immediate health check against active monitored targets (Paperclip Hub, OpenClaw Cloud, Mail MCP, Clinical RAG, Zotero MCP, and configured app endpoints).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "edge_browser_markdown",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    description: "Render a public http/https URL using Cloudflare Browser Rendering and extract Markdown text.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Public http/https URL to render as Markdown" },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },
  {
    name: "edge_inbox_enqueue",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    description: "Enqueue an item into the persistent edge inbox, Paperclip delivery queue, or (local PC clients only) the strictly allowlisted pc-mail-cmd queue.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short item title" },
        body: { type: "string", description: "Item body or payload details (JSON command object for pc-mail-cmd)" },
        target: { type: "string", enum: ["inbox", "paperclip", "pc-mail-cmd"], description: "Delivery target (default: inbox)" },
        priority: {
          type: "string",
          enum: ["low", "normal", "high", "critical"],
          description: "Item priority (default: normal)",
        },
        source: { type: "string", description: "Source label (default: mcp). 'today' puts a question on Josh's Today list or reads his answers: body is JSON with op ask (id, title, why, yes_means, agent, typed, link?, urgent?), list, take, close or filed. 'library-review' is the card list on his Clinical library page: body is JSON with op list, put (items), note (items) or close (id)." },
      },
      required: ["title", "body"],
      additionalProperties: false,
    },
  },
  {
    name: "edge_inbox_list",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: "List persisted items from the edge inbox.",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["queued", "delivered", "acked", "all"],
          description: "Filter by item status",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum number of items to return (1-100)",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "edge_workflow_start",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    description: "Start an asynchronous Cloudflare Workflow job (health-audit, url-research, inbox-deliver, or pc-cmd-deliver).",
    inputSchema: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: ["health-audit", "url-research", "inbox-deliver", "pc-cmd-deliver"],
          description: "Workflow job kind",
        },
        urls: {
          type: "array",
          items: { type: "string" },
          description: "Public URLs to research (required for url-research)",
        },
        title: { type: "string", description: "Optional title for url-research" },
        maxAttempts: {
          type: "integer",
          minimum: 1,
          maximum: 5,
          description: "Optional max attempts for inbox-deliver or pc-cmd-deliver (1-5)",
        },
        notify: { type: "boolean", description: "Send Telegram notifications" },
      },
      required: ["kind"],
      additionalProperties: false,
    },
  },
  {
    name: "edge_pc_cmd_enqueue",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    description: "Queue an allowlisted non-patient PC mail trigger command (run_catchup, refresh_brief, check_shifts, sync_archive, snooze, done) for delivery to mail-mcp.",
    inputSchema: {
      type: "object",
      properties: {
        cmd: {
          type: "string",
          enum: ["run_catchup", "refresh_brief", "check_shifts", "sync_archive", "snooze", "done"],
          description: "Allowlisted non-patient trigger command",
        },
        ref: {
          type: "string",
          pattern: "^[A-Z]\\d{1,4}$",
          description: "Short item reference matching ^[A-Z]\\d{1,4}$ (required for snooze and done)",
        },
        when: {
          type: "string",
          enum: ["1h", "2h", "1700", "shift", "tmrw08", "mon08", "overnight"],
          description: "Snooze duration/target (required for snooze)",
        },
        deliverNow: {
          type: "boolean",
          description: "Attempt immediate flush to mail-mcp (default: true); otherwise remains queued for cron/workflow",
        },
        startWorkflow: {
          type: "boolean",
          description: "Start a pc-cmd-deliver retry workflow if immediate delivery does not succeed (default: false)",
        },
      },
      required: ["cmd"],
      additionalProperties: false,
    },
  },
  {
    name: "edge_workflow_status",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: "Check the execution status and output of a workflow instance.",
    inputSchema: {
      type: "object",
      properties: {
        instanceId: { type: "string", description: "Workflow instance ID" },
      },
      required: ["instanceId"],
      additionalProperties: false,
    },
  },
  {
    name: "edge_ai_gateway_info",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: "Get Cloudflare AI Gateway endpoints, rate limits, caching config, and auth header requirements.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "edge_backups_list",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: "List encrypted backup snapshot metadata stored in EdgeHubState (ciphertext in KV/R2).",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum number of backup snapshots to return (1-100)",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "edge_paperclip_backup_check",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description:
      "Read-only: report the newest nightly Paperclip backup in R2 (name, upload time, size, age) and whether it is missing, late (>26h) or suspiciously small. Sends no alert; the daily schedule does that.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "edge_ops_query",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: "Run a strictly read-only SELECT query (max 50 rows) against josh-edge-ops D1 tables (monitor_history, webhook_audit, watcher_snapshots). Share links are not readable.",
    inputSchema: {
      type: "object",
      properties: {
        sql: { type: "string", description: "Read-only SELECT SQL statement" },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Row limit (1-50, default 50)" },
      },
      required: ["sql"],
      additionalProperties: false,
    },
  },
  {
    name: "edge_watcher_list",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: "List public Australian psychiatry/health guideline change watchers and latest snapshot metadata.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "edge_watcher_check",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    description: "Check watched public guideline pages for content changes, update D1 hashes, and alert Telegram on post-baseline changes.",
    inputSchema: {
      type: "object",
      properties: {
        ids: {
          type: "array",
          items: { type: "string" },
          description: "Optional watcher IDs to check (defaults to all)",
        },
        notify: { type: "boolean", description: "Send Telegram alert on change (default: true)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "edge_share_create",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    description: "Create an expiring non-clinical R2 share link (1-72h TTL, max 5 MiB) returning https://edge.joshsimpson.me/s/<token>. A PDF or Word file is refused if it triggers a patient warning, cannot be fully read or has detected images or embedded items.",
    inputSchema: {
      type: "object",
      properties: {
        filename: { type: "string", description: "Download filename" },
        content: { type: "string", description: "UTF-8 text content (provide content or content_base64)" },
        content_base64: { type: "string", description: "Base64-encoded binary/text content" },
        content_type: { type: "string", description: "MIME content-type" },
        ttlHours: { type: "integer", minimum: 1, maximum: 72, description: "Expiry TTL in hours (1-72, default 24)" },
      },
      required: ["filename"],
      additionalProperties: false,
    },
  },
  {
    name: "edge_share_revoke",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    description: "Revoke an active R2 share link and delete its backing object from R2.",
    inputSchema: {
      type: "object",
      properties: {
        token: { type: "string", description: "Share link token" },
      },
      required: ["token"],
      additionalProperties: false,
    },
  },
  {
    name: "edge_pc_readonly_cmd",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    description: "Run a fixed allowlisted read-only PC diagnostic command (20s timeout; disabled until S3 Cloudflare Access approval).",
    inputSchema: {
      type: "object",
      properties: {
        cmd: {
          type: "string",
          enum: ["health", "disk_free", "service_status", "rag_health", "uptime", "tunnel_status"],
          description: "Fixed read-only PC diagnostic command",
        },
        route: {
          type: "string",
          enum: ["primary", "grok-box"],
          description: "Delivery route (primary PC bridge or staged 2nd non-SSH Grok-box route)",
        },
      },
      required: ["cmd"],
      additionalProperties: false,
    },
  },
  {
    name: "edge_webhook_effect_status",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: "Read idempotent effect status (queue, telegram, paperclip) and unresolved effects for a GitHub workflow webhook ID.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Deterministic GitHub workflow event ID (wh_github_workflow_...)",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "mail_outlook_search",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    description: "Search Outlook mail headers/summaries via mail-mcp (allowlisted clients only; store/send patient filter applied).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query" },
        limit: { type: "integer", minimum: 1, maximum: 25, description: "Max results (1-25)" },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "estate_health_summary",
    description:
      "Read-only snapshot of Edge Hub health from stored state (no probes, no writes): monitor statuses from the last monitor cycle (total/up/degraded/down/unknown, latency, consecutive failures), edge inbox depth by status and target (queued/pending, delivered, acked, expired), alert-event backlog, Cloudflare Queue backlog metrics (josh-edge-intake / josh-edge-intake-failed dead-letter when bindings expose metrics(), otherwise null/unavailable), and a timestamp.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  SEARCH_EVERYWHERE_TOOL,
  {
    name: "patient_lookup",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: "Local PC-operator-only patient lookup hook (strictly denied for anonymous, cloud, and Dot clients).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Lookup query" },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
] as const;

const ESTOP_GATED_MCP_TOOLS = new Set([
  "edge_inbox_enqueue",
  "edge_workflow_start",
  "edge_pc_cmd_enqueue",
  "edge_pc_readonly_cmd",
  "edge_share_create",
  "edge_share_revoke",
  "edge_watcher_check",
  "edge_browser_markdown",
  "mail_outlook_search",
]);

// Matches family/name equivalences in src/switchboardStops.ts without conflating cloud vs local siblings.
const AGENT_STOP_ALIASES: Record<string, readonly string[]> = {
  // CLOUD_MCP_SETUP.md has OpenClaw Cloud send the bare "openclaw" label, so a stop on openclaw-cloud must reach it.
  openclaw: ["openclaw-cloud"],
  // Search-only labels belong to the same agents and also carry gated tools.
  "openclaw-search": ["openclaw", "openclaw-cloud"],
  "hermes-cloud-search": ["hermes-cloud", "hermes"],
  "grok-search": ["grok", "grok-bot", "grokbot"],
  "dot-search": ["dot"],
  "openclaw-cloud": ["openclaw"],
  "openclaw-local": ["openclaw"],
  "hermes-cloud": ["hermes"],
  "hermes-local": ["hermes"],
  "grok-bot": ["grok", "grokbot"],
  grok: ["grok-bot", "grokbot"],
  grokbot: ["grok", "grok-bot"],
  "claude-cli": ["claude", "claude-local"],
  "claude-local": ["claude", "claude-cli"],
  codex: ["codex-local"],
  "codex-local": ["codex"],
  antigravity: ["antigravity-local"],
  "antigravity-local": ["antigravity"],
};

function expandAgentStopIds(rawClientHeader: string, clientProfile: string): string[] {
  const ids = new Set<string>();
  const add = (id: string) => {
    if (!id) return;
    ids.add(id);
    for (const alias of AGENT_STOP_ALIASES[id] ?? []) ids.add(alias);
  };
  // openclaw-local shares the "openclaw" profile with its cloud sibling: use its own label only, which still adds "openclaw".
  if (rawClientHeader !== "openclaw-local") add(clientProfile);
  if (rawClientHeader) add(rawClientHeader);
  return [...ids];
}

function buildWorkflowParams(args: Record<string, unknown>): JobPayload {
  return validateWorkflowPayload(args);
}

async function executeTool(
  env: Env,
  name: string,
  args: Record<string, unknown>,
  client: string = "anonymous",
  agentCandidates: readonly string[] = expandAgentStopIds("", client),
): Promise<unknown> {
  if (ESTOP_GATED_MCP_TOOLS.has(name)) {
    const estop = await readStopGate(env);
    if (estop.stopped || estop.corrupt) {
      const code = estop.corrupt ? "estop_corrupt_stop" : "estop_active";
      const detail = estop.corrupt
        ? "Global ESTOP state is corrupt/unavailable (fail-closed STOP)"
        : `Global ESTOP is active: ${estop.reason || "Manual emergency stop"}`;
      throw new Error(`estop_blocked (${code}): ${detail}`);
    }
    const agentStops = await readAgentStops(env);
    if (agentStops.corrupt) {
      throw new Error("estop_blocked (agent_stop_state_corrupt): Per-agent stop state is corrupt/unavailable (fail-closed STOP)");
    }
    const stoppedSet = new Set(agentStops.agents.map((a) => a.agent.trim().toLowerCase()));
    const matchedAgent = agentCandidates.find((id) => stoppedSet.has(id));
    if (matchedAgent) {
      throw new Error(`estop_blocked (agent_stopped): Per-agent stop is active for '${matchedAgent}'`);
    }
  }
  switch (name) {
    case "edge_status": {
      const summary = await getHubState(env).getSummary();
      const nowMs = Date.now();
      const monitors = summary.monitors.map(row => ({ ...row, observedStatus: observedMonitorStatus(row, nowMs) }));
      return { ...summary, monitors, health: await collectHealth(env, { nowMs }) };
    }

    case "edge_brief":
      return await getAgentBrief(env);

    case "edge_command_digest":
      return await buildCommandDigest(env, Date.now(), false);

    case "edge_checkin": {
      const row = await recordCheckin(env, validateCheckin(args as Record<string, unknown>));
      return { ok: true, agent: row.agent, last_seen_at: row.last_seen_at };
    }

    case "estate_health_summary":
      return await buildEstateHealthSummary(env);

    case "edge_monitor_check":
      return await runMonitorCycle(env, { flushInboxIfHealthy: false, notifyOnTransition: false });

    case "edge_browser_markdown": {
      if (typeof args.url !== "string" || !args.url.trim()) {
        throw new Error("url is required");
      }
      const safeUrl = assertSafeReadUrl(args.url).toString();
      return await renderMarkdownText(env, safeUrl);
    }

    case "edge_inbox_enqueue": {
      const title = typeof args.title === "string" ? args.title.trim() : "";
      const body = typeof args.body === "string" ? args.body.trim() : "";
      if (!title || !body) {
        throw new Error("title and body must be non-empty strings");
      }
      if (args.target !== undefined && args.target !== null && (typeof args.target !== "string" || !VALID_TARGETS.has(args.target))) {
        throw new Error("target must be 'inbox', 'paperclip', or 'pc-mail-cmd'");
      }
      if (args.priority !== undefined && args.priority !== null && (typeof args.priority !== "string" || !VALID_PRIORITIES.has(args.priority))) {
        throw new Error("priority must be one of: low, normal, high, critical");
      }
      const target =
        typeof args.target === "string" ? (args.target as "inbox" | "paperclip" | "pc-mail-cmd") : "inbox";
      const priority = typeof args.priority === "string" ? args.priority : "normal";
      const source = typeof args.source === "string" && args.source.trim() ? args.source.trim() : "mcp";
      if (isLibraryReviewItem(args)) return await libraryReviewOp(env, body);
      if (isTodayItem(args)) return await todayAgentOp(env, body);
      if (isSystemsItem(args)) return await systemsOp(env, body);
      if (isBoardsItem(args)) return await boardsOp(env, body);
      let normalizedTitle = title;
      let normalizedBody = body;
      if (target === "pc-mail-cmd") {
        if (checkStoreSendPatientData(`${title}\n${body}`).blocked) {
          throw new Error("Blocked by WA Health / clinical privacy policy");
        }
        let parsedCmd: unknown;
        try {
          parsedCmd = JSON.parse(body);
        } catch {
          throw new Error("invalid_pc_cmd: body must be a valid JSON object");
        }
        const validated = validatePcMailCommand(parsedCmd);
        normalizedBody = JSON.stringify(validated);
        normalizedTitle = `pc-cmd: ${validated.cmd}${validated.ref ? ` ${validated.ref}` : ""}`;
      }
      return await getHubState(env).enqueueItem({
        id: crypto.randomUUID(),
        source,
        title: normalizedTitle,
        body: normalizedBody,
        target,
        priority,
      });
    }

    case "edge_inbox_list": {
      const status = typeof args.status === "string" && args.status.trim() ? args.status.trim() : undefined;
      const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : undefined;
      return await getHubState(env).listItems(status, limit);
    }

    case "edge_workflow_start": {
      const params = buildWorkflowParams(args);
      const inst = await env.EDGE_WORKFLOW.create({ id: crypto.randomUUID(), params });
      return {
        id: inst.id,
        status: await inst.status(),
      };
    }

    case "edge_workflow_status": {
      if (typeof args.instanceId !== "string" || !args.instanceId.trim()) {
        throw new Error("instanceId is required");
      }
      const instanceId = args.instanceId.trim();
      const inst = await env.EDGE_WORKFLOW.get(instanceId);
      return {
        instanceId,
        ...(await inst.status()),
      };
    }

    case "edge_ai_gateway_info":
      return getAiGatewayInfo(env);

    case "edge_backups_list": {
      const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : undefined;
      return await listBackups(env, limit);
    }

    case "edge_paperclip_backup_check":
      return await checkPaperclipBackupFreshness(env, { notify: false });

    case "edge_pc_cmd_enqueue": {
      const cmdInput: Record<string, unknown> = { cmd: args.cmd };
      if (args.ref !== undefined) cmdInput.ref = args.ref;
      if (args.when !== undefined) cmdInput.when = args.when;
      const command = validatePcMailCommand(cmdInput);
      const item = await getHubState(env).enqueueItem({
        id: crypto.randomUUID(),
        source: "mcp",
        title: `pc-cmd: ${command.cmd}${command.ref ? ` ${command.ref}` : ""}`,
        body: JSON.stringify(command),
        target: "pc-mail-cmd",
        priority: "high",
      });
      const flush = args.deliverNow === false ? null : await flushPcMailCommandQueue(env);
      let workflow: { id: string; status: unknown } | null = null;
      if (args.startWorkflow === true && (!flush || flush.failed > 0)) {
        const inst = await env.EDGE_WORKFLOW.create({
          id: crypto.randomUUID(),
          params: { kind: "pc-cmd-deliver", maxAttempts: 3 },
        });
        workflow = { id: inst.id, status: await inst.status() };
      }
      return { ok: true, item, command, flush, workflow };
    }

    case "edge_ops_query": {
      if (typeof args.sql !== "string" || !args.sql.trim()) {
        throw new Error("sql is required");
      }
      const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : undefined;
      return await runReadOnlyOpsQuery(env, args.sql, limit);
    }

    case "edge_watcher_list":
      return await listWatchers(env);

    case "edge_watcher_check": {
      const ids = Array.isArray(args.ids)
        ? args.ids.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        : undefined;
      const notify = typeof args.notify === "boolean" ? args.notify : true;
      return await checkWatchers(env, { ids, notify });
    }

    case "edge_share_create":
      return await createShareLink(env, {
        filename: typeof args.filename === "string" ? args.filename : "",
        content: typeof args.content === "string" ? args.content : undefined,
        content_base64: typeof args.content_base64 === "string" ? args.content_base64 : undefined,
        content_type: typeof args.content_type === "string" ? args.content_type : undefined,
        ttlHours: typeof args.ttlHours === "number" ? args.ttlHours : undefined,
      });

    case "edge_share_revoke": {
      if (typeof args.token !== "string" || !args.token.trim()) {
        throw new Error("token is required");
      }
      return await revokeShareLink(env, args.token.trim());
    }

    case "edge_pc_readonly_cmd": {
      const validated = validateReadonlyPcCommand(args);
      const route = args.route === "grok-box" ? "grok-box" : "primary";
      return await executeReadonlyPcCommand(env, validated.cmd, { route });
    }

    case "edge_webhook_effect_status": {
      const id = typeof args.id === "string" ? args.id.trim() : "";
      if (!/^wh_github_workflow_(?:[1-9][0-9]{0,15}_){3}completed_(?:failure|timed_out|action_required)$/.test(id)) {
        throw new Error("invalid_github_workflow_id");
      }
      const state = getHubState(env);
      const unresolved = await state.getUnresolvedGithubWorkflowEffects(id);
      const summary =
        typeof state.getGithubWorkflowEffectSummary === "function"
          ? await state.getGithubWorkflowEffectSummary(id)
          : {
              queue: await state.getGithubWorkflowEffect(id, "queue"),
              telegram: await state.getGithubWorkflowEffect(id, "telegram"),
              paperclip: await state.getGithubWorkflowEffect(id, "paperclip"),
            };
      return { ok: true, id, summary, unresolved };
    }

    case "mail_outlook_search": {
      const query = typeof args.query === "string" ? args.query.trim() : "";
      if (!query) throw new Error("query is required");
      if (query.length > 300) throw new Error("query is over 300 characters");
      const rawLimit = Number.parseInt(String(args.limit ?? 25), 10);
      const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(25, rawLimit) : 25;
      const auth = await resolveAccessAndBridgeAuth(env);
      if (!auth.mailMcpToken) {
        throw new Error("MAIL_MCP_TOKEN not configured");
      }
      const baseUrl = (env.MAIL_MCP_URL || "https://mail-mcp.joshsimpson.me").replace(/\/+$/, "");
      const headers: Record<string, string> = {
        "content-type": "application/json; charset=utf-8",
        authorization: `Bearer ${auth.mailMcpToken}`,
      };
      if (auth.accessClientId) headers["CF-Access-Client-Id"] = auth.accessClientId;
      if (auth.accessClientSecret) headers["CF-Access-Client-Secret"] = auth.accessClientSecret;
      // The mail server serves only search to the hub; reading and drafting go through the Josh Mail gateway.
      const resp = await fetch(`${baseUrl}/api/mail/search`, {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(20_000),
        headers,
        body: JSON.stringify({ query, limit }),
      });
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => {});
        throw new Error(`mail-mcp HTTP ${resp.status}`);
      }
      const raw = await readBoundedText(resp, 512 * 1024, "mail-mcp");
      return JSON.parse(raw);
    }

    case "search_everywhere": {
      // Read-only; ESTOP is checked inside (returns no results rather than an error) and audited content-free.
      const { adapters, unavailable } = buildCloudSearchAdapters(env);
      return await runSearchEverywhere(env, args, { client, adapters, unavailable });
    }

    case "patient_lookup":
      return {
        ok: false,
        error: "patient_lookup_local_only",
        detail: "Patient lookup executes only on local PC clinical bridge, never over cloud relay.",
      };

    default:
      return undefined;
  }
}

export async function handleMcp(request: Request, env: Env): Promise<Response> {
  const authError = await requireResolvedBearerAuth(request, env.EDGE_HUB_TOKEN, env.SS_EDGE_HUB_TOKEN, env.EDGE_HUB_TOKEN_NEXT);
  if (authError) {
    const searchAuth = authError.status === 401 && (await authenticateSearchToken(request, env));
    const checkinAuth = !searchAuth && authError.status === 401 && (await authenticateCheckinMcpToken(request, env));
    const readAuth = !searchAuth && !checkinAuth && authError.status === 401 && (await authenticateReadToken(request, env));
    if (!searchAuth && !checkinAuth && !readAuth) return authError;
  }
  const searchOnly = Boolean(authError) && isSearchTokenRequest(request);
  const checkinBinding = Boolean(authError) ? getVerifiedCheckinBinding(request) : null;
  const checkinOnly = Boolean(authError) && checkinBinding !== null;
  const readBinding = Boolean(authError) ? getVerifiedReadBinding(request) : null;
  const readOnly = Boolean(authError) && readBinding !== null;
  const effectiveCheckinBinding = checkinBinding ?? readBinding;
  const isScopedToken = searchOnly || checkinOnly || readOnly;

  if (request.method !== "POST") {
    return jsonResponse({ error: "method_not_allowed" }, 405, { allow: "POST" });
  }

  let body: JsonRpcRequest;
  try {
    // 7.5 MiB matches POST /api/share/create (5 MiB binary encoded as base64 JSON).
    const rawBytes = await readBoundedBytes(request, 7_500_000);
    const rawText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(rawBytes);
    body = JSON.parse(rawText) as JsonRpcRequest;
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return jsonResponse({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request body too large" } }, 413);
    }
    return jsonResponse({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }

  if (!body || typeof body !== "object" || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    return jsonResponse({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }, 400);
  }

  const id = body.id ?? null;

  if (body.method === "notifications/initialized" || (body.id === undefined && body.method.startsWith("notifications/"))) {
    return new Response(null, { status: 202 });
  }

  if (body.method === "initialize") {
    return jsonResponse({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "josh-edge-hub", version: "1.0.0" },
      },
    });
  }

  if (body.method === "ping") {
    return jsonResponse({ jsonrpc: "2.0", id, result: {} });
  }

  const rawClientHeader = (
    request.headers.get("x-edge-client-id") ||
    request.headers.get("x-client-id") ||
    ""
  ).trim().toLowerCase();
  const clientProfile = resolveClientProfile(request);
  const allowedTools = MCP_TOOLS.filter((t) =>
    isToolAllowedForClient(clientProfile, t.name, env) &&
    (!searchOnly || SEARCH_TOKEN_TOOLS.has(t.name)) &&
    (!checkinOnly || CHECKIN_TOKEN_TOOLS.has(t.name)) &&
    (!readOnly || READ_TOKEN_TOOLS.has(t.name)) &&
    (t.name !== "edge_checkin" || effectiveCheckinBinding !== null));

  if (body.method === "tools/list") {
    return jsonResponse({
      jsonrpc: "2.0",
      id,
      result: { tools: allowedTools },
    });
  }

  if (body.method === "tools/call") {
    const params = body.params && typeof body.params === "object" ? body.params : {};
    const toolName = typeof params.name === "string" ? params.name.trim() : "";
    const args =
      params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
        ? (params.arguments as Record<string, unknown>)
        : {};

    if (!toolName) {
      return jsonResponse({
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: "Invalid params: tool name is required" },
      });
    }

    if (!MCP_TOOLS.some((t) => t.name === toolName)) {
      return jsonResponse({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unknown tool: ${toolName}` },
      });
    }

    if (
      !isToolAllowedForClient(clientProfile, toolName, env) ||
      (searchOnly && !SEARCH_TOKEN_TOOLS.has(toolName)) ||
      (checkinOnly && !CHECKIN_TOKEN_TOOLS.has(toolName)) ||
      (readOnly && !READ_TOKEN_TOOLS.has(toolName))
    ) {
      const reason =
        toolName === "edge_pc_readonly_cmd" && !isReadonlyPcCmdEnabled(env)
          ? "readonly_pc_cmd_disabled_pending_s3_access"
          : `client_tool_denied: client '${clientProfile}' is not allowlisted for '${toolName}'`;
      return jsonResponse({
        jsonrpc: "2.0",
        id,
        error: {
          code: -32003,
          message: reason,
          ...(isScopedToken
            ? {
                data: {
                  error: "token_scope_denied",
                  profile: clientProfile,
                  allowed: allowedTools.map((t) => t.name),
                },
              }
            : {}),
        },
      });
    }

    if (toolName === "edge_inbox_enqueue" && !isInboxTargetAllowedForClient(clientProfile, args.target, env)) {
      return jsonResponse({
        jsonrpc: "2.0",
        id,
        error: { code: -32003, message: `client_tool_denied: client '${clientProfile}' is not allowlisted for 'edge_pc_cmd_enqueue'` },
      });
    }

    let effectiveArgs = args;
    if (toolName === "edge_checkin") {
      if (!effectiveCheckinBinding) {
        return jsonResponse({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32003,
            message: "checkin_verified_token_required: edge_checkin requires a per-agent HUB_CHECKIN_KEYS or HUB_READ_KEYS bearer bound to a heartbeat profile",
          },
        });
      }
      if (args.agent !== undefined && args.agent !== null) {
        const requestedAgent = typeof args.agent === "string" ? args.agent.trim().toLowerCase() : "";
        if (!requestedAgent || requestedAgent !== effectiveCheckinBinding.agent) {
          return jsonResponse({
            jsonrpc: "2.0",
            id,
            error: {
              code: -32003,
              message: `checkin_agent_mismatch: bearer is bound to '${effectiveCheckinBinding.agent}' and cannot check in as another agent`,
            },
          });
        }
        effectiveArgs = { ...args, agent: effectiveCheckinBinding.agent };
      } else {
        effectiveArgs = { ...args, agent: effectiveCheckinBinding.agent };
      }
    }

    try {
      const agentCandidates = searchOnly
        ? expandAgentStopIds("", clientProfile)
        : checkinBinding
          ? expandAgentStopIds(checkinBinding.agent, clientProfile)
          : expandAgentStopIds(rawClientHeader, clientProfile);
      const output = await executeTool(env, toolName, effectiveArgs, clientProfile, agentCandidates);
      const rawText = typeof output === "string" ? output : JSON.stringify(output, null, 2);
      const phiCheck =
        typeof output === "string"
          ? checkStoreSendPatientData(rawText)
          : checkObjectStoreSendPatientData(toolName === "search_everywhere" ? withoutLibraryForms(output) : output);
      const text = phiCheck.blocked
        ? JSON.stringify({
            blocked: true,
            reason: "blocked_patient_store_send_filter",
            matched: phiCheck.reasons,
          })
        // The one-time link of a new share must reach the caller whole.
        : toolName === "edge_share_create" ? redactKeyPatterns(rawText) : redactSecrets(rawText);
      return jsonResponse({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text }],
        },
      });
    } catch (err) {
      const rawMsg = redactSecrets(err instanceof Error ? err.message : String(err));
      const errPhiCheck = checkStoreSendPatientData(rawMsg);
      const msg = errPhiCheck.blocked
        ? JSON.stringify({
            blocked: true,
            reason: "blocked_patient_store_send_filter",
            matched: errPhiCheck.reasons,
          })
        : rawMsg;
      return jsonResponse({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: msg }],
          isError: true,
        },
      });
    }
  }

  return jsonResponse({
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${body.method}` },
  });
}
