import { createMcpHandler } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  authorizeMcpRequest,
  READ_ONLY_ANNOTATIONS,
  type GuardEnv,
} from "../../shared/guard.ts";
import {
  fetchEdgeHubGet,
  mcpToolError,
  mcpToolSuccess,
} from "../../shared/edge-client.ts";

export type Env = GuardEnv;

export const REGISTERED_TOOLS = [
  "comms_health",
  "comms_recent_webhooks",
  "comms_watcher_snapshots",
  "comms_crosswalk_status",
  "comms_alert_channels_summary",
  "comms_draft_policy_status",
] as const;

interface WebhooksRecentResponse {
  ok?: boolean;
  events?: Array<Record<string, unknown>>;
}

interface WatchersResponse {
  ok?: boolean;
  watchers?: Array<Record<string, unknown>>;
}

interface EdgeStatusResponse {
  ok?: boolean;
  monitors?: Array<{
    target?: string;
    url?: string;
    last_ok?: number;
    last_code?: number;
    last_latency_ms?: number;
    consecutive_failures?: number;
    last_checked_at?: string;
    last_error?: string | null;
  }>;
  recentWebhooks?: Array<{
    id?: string;
    received_at?: string;
    source?: string;
    event_type?: string;
    accepted?: number;
    reason?: string;
  }>;
}

export function buildServer(env: Env, allowedTools?: readonly string[]): McpServer {
  const server = new McpServer({
    name: "josh-mcp-comms",
    version: "0.2.0",
  });
  const canExpose = (name: string): boolean =>
    !allowedTools || allowedTools.includes(name);

  if (canExpose("comms_health")) {
    server.tool(
      "comms_health",
      "Read-only health check for the A13 comms MCP Worker (non-PHI only).",
      {},
      READ_ONLY_ANNOTATIONS,
      async () =>
        mcpToolSuccess({
          ok: true,
          service: "josh-mcp-comms",
          readOnly: env.READ_ONLY_MODE !== "false",
          phiAllowed: false,
          standard: "createMcpHandler",
        }),
    );
  }

  if (canExpose("comms_recent_webhooks")) {
    server.tool(
      "comms_recent_webhooks",
      "Read-only live summary of recent non-PHI operational webhook deliveries.",
      { limit: z.number().int().min(1).max(25).optional().default(10) },
      READ_ONLY_ANNOTATIONS,
      async (args) => {
        const rawLimit = typeof args?.limit === "number" ? Math.trunc(args.limit) : 10;
        const limit = Math.max(1, Math.min(25, Number.isFinite(rawLimit) ? rawLimit : 10));
        const res = await fetchEdgeHubGet<WebhooksRecentResponse>(
          env,
          "/api/webhooks/recent",
        );
        if (!res.ok) {
          return mcpToolError(res);
        }
        const events = (Array.isArray(res.data.events) ? res.data.events : []).slice(
          0,
          limit,
        );
        return mcpToolSuccess({
          ok: true,
          source: "/api/webhooks/recent",
          limit,
          count: events.length,
          events,
        });
      },
    );
  }

  if (canExpose("comms_watcher_snapshots")) {
    server.tool(
      "comms_watcher_snapshots",
      "Read-only live status of public guideline watchers (TGA, RANZCP, WA MHA 2014).",
      {},
      READ_ONLY_ANNOTATIONS,
      async () => {
        const res = await fetchEdgeHubGet<WatchersResponse>(env, "/api/watchers");
        if (!res.ok) {
          return mcpToolError(res);
        }
        const watchers = Array.isArray(res.data.watchers) ? res.data.watchers : [];
        return mcpToolSuccess({
          ok: true,
          source: "/api/watchers",
          count: watchers.length,
          watchers,
        });
      },
    );
  }

  if (canExpose("comms_crosswalk_status")) {
    server.tool(
      "comms_crosswalk_status",
      "Read-only historical status of retired Crosswalk relay monitor (Crosswalk retired 15-18 Dec 2026).",
      {},
      READ_ONLY_ANNOTATIONS,
      async () => {
        const res = await fetchEdgeHubGet<EdgeStatusResponse>(env, "/api/status");
        if (!res.ok) {
          return mcpToolError(res);
        }
        const monitors = Array.isArray(res.data.monitors) ? res.data.monitors : [];
        const crosswalkMonitor =
          monitors.find((m) => m.target === "crosswalk-relay") ?? null;
        const recentCrosswalkWebhooks = (
          Array.isArray(res.data.recentWebhooks) ? res.data.recentWebhooks : []
        ).filter(
          (w) =>
            typeof w.source === "string" &&
            w.source.toLowerCase().includes("crosswalk"),
        );
        return mcpToolSuccess({
          ok: true,
          source: "/api/status",
          retired: true,
          retiredNote: "Crosswalk was retired 15-18 Dec 2026; output reflects historical monitor data only.",
          sendingEnabled: false,
          monitor: crosswalkMonitor,
          recentCrosswalkWebhooks,
        });
      },
    );
  }

  if (canExpose("comms_alert_channels_summary")) {
    server.tool(
      "comms_alert_channels_summary",
      "Read-only list of configured operational alert channel IDs (no secrets).",
      {},
      READ_ONLY_ANNOTATIONS,
      async () =>
        mcpToolSuccess({
          ok: true,
          channels: ["telegram_ops_alerts", "telegram_dm_approvals"],
          sendingEnabled: false,
        }),
    );
  }

  if (canExpose("comms_draft_policy_status")) {
    server.tool(
      "comms_draft_policy_status",
      "Read-only confirmation that WA Health mail remains PC-only and strictly Draft-Only.",
      {},
      READ_ONLY_ANNOTATIONS,
      async () =>
        mcpToolSuccess({
          ok: true,
          waHealthMailOnWorkers: false,
          policy: "PC-only Outlook Draft-Only (:8742); never migrated to Workers.",
        }),
    );
  }

  return server;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const auth = await authorizeMcpRequest(request, env, {
      serviceName: "josh-mcp-comms",
      registeredTools: REGISTERED_TOOLS,
    });
    if (!auth.ok) {
      return auth.response;
    }
    return createMcpHandler(buildServer(env, auth.allowedTools))(request, env, ctx);
  },
};
