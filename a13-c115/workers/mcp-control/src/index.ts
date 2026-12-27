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

import { summarizeMonitorRows } from "./monitor-summary.ts";

export type Env = GuardEnv;

export const REGISTERED_TOOLS = [
  "control_health",
  "control_estop_status",
  "control_monitor_summary",
  "control_deadman_status",
  "control_prod_window_status",
  "control_version_info",
] as const;

interface EdgeStatusResponse {
  ok?: boolean;
  inboxQueued?: number;
  inboxDelivered?: number;
  inboxAcked?: number;
  backupCount?: number;
  monitors?: Array<{
    target?: string;
    url?: string;
    last_ok?: number;
    last_code?: number;
    last_latency_ms?: number;
    consecutive_failures?: number;
    alerted_down?: number;
    last_checked_at?: string;
    last_error?: string | null;
  }>;
}

export function buildServer(env: Env, allowedTools?: readonly string[]): McpServer {
  const server = new McpServer({
    name: "josh-mcp-control",
    version: "0.2.0",
  });
  const canExpose = (name: string): boolean =>
    !allowedTools || allowedTools.includes(name);

  if (canExpose("control_health")) {
    server.tool(
      "control_health",
      "Read-only health check for the A13 control MCP Worker.",
      {},
      READ_ONLY_ANNOTATIONS,
      async () =>
        mcpToolSuccess({
          ok: true,
          service: "josh-mcp-control",
          readOnly: env.READ_ONLY_MODE !== "false",
          standard: "createMcpHandler",
        }),
    );
  }

  if (canExpose("control_estop_status")) {
    server.tool(
      "control_estop_status",
      "Read-only live summary of global ESTOP v2 status (never mutates ESTOP).",
      {},
      READ_ONLY_ANNOTATIONS,
      async () => {
        const res = await fetchEdgeHubGet<Record<string, unknown>>(env, "/api/estop");
        if (!res.ok) {
          return mcpToolError(res);
        }
        return mcpToolSuccess({
          ok: true,
          source: "/api/estop",
          estopOk: res.data.ok ?? null,
          stopped: res.data.stopped ?? null,
          corrupt: res.data.corrupt ?? null,
          expired: res.data.expired ?? null,
          reason: res.data.reason ?? null,
          effective_expiry: res.data.effective_expiry ?? null,
          server_time: res.data.server_time ?? null,
          state: res.data.state ?? null,
          agent_stops: res.data.agent_stops ?? null,
        });
      },
    );
  }

  if (canExpose("control_monitor_summary")) {
    server.tool(
      "control_monitor_summary",
      "Read-only stored monitor receipts from Edge Hub. observedStatus/currentOk are authoritative; last_ok is historical; last_error is a fixed category; configured target coverage is not verified; unrecognised routes are withheld and never current-green.",
      { includeHistory: z.boolean().optional().default(false) },
      READ_ONLY_ANNOTATIONS,
      async (args) => {
        const includeHistory = Boolean(args?.includeHistory);
        const res = await fetchEdgeHubGet<EdgeStatusResponse>(env, "/api/status");
        if (!res.ok) {
          return mcpToolError(res);
        }
        const monitors = Array.isArray(res.data.monitors) ? res.data.monitors : [];
        const observed = summarizeMonitorRows(monitors, Date.now());
        return mcpToolSuccess({
          ok: true,
          source: "/api/status",
          includeHistory,
          deferredTargetsExcluded: true,
          inboxQueued: res.data.inboxQueued ?? 0,
          inboxDelivered: res.data.inboxDelivered ?? 0,
          inboxAcked: res.data.inboxAcked ?? 0,
          backupCount: res.data.backupCount ?? 0,
          ...observed,
        });
      },
    );
  }

  if (canExpose("control_deadman_status")) {
    server.tool(
      "control_deadman_status",
      "Read-only live status of the PC-independent cloud dead-man heartbeat.",
      {},
      READ_ONLY_ANNOTATIONS,
      async () => {
        const res = await fetchEdgeHubGet<Record<string, unknown>>(
          env,
          "/api/monitor/deadman",
        );
        if (!res.ok) {
          return mcpToolError(res);
        }
        return mcpToolSuccess({
          ok: true,
          source: "/api/monitor/deadman",
          deadmanOk: res.data.ok ?? null,
          deadman: res.data.deadman ?? null,
        });
      },
    );
  }

  if (canExpose("control_prod_window_status")) {
    server.tool(
      "control_prod_window_status",
      "Read-only check of whether a D13 / L1.15 prod-open window is active.",
      {},
      READ_ONLY_ANNOTATIONS,
      async () =>
        mcpToolSuccess({
          ok: true,
          prodWindowOpen: env.READ_ONLY_MODE === "false",
          readOnlyMode: env.READ_ONLY_MODE !== "false",
          defaultPolicy: "read_only",
        }),
    );
  }

  if (canExpose("control_version_info")) {
    server.tool(
      "control_version_info",
      "Read-only metadata for the A13 control server.",
      {},
      READ_ONLY_ANNOTATIONS,
      async () =>
        mcpToolSuccess({
          ok: true,
          name: "josh-mcp-control",
          version: "0.2.0",
          hostStandard: "L2-25/C116/createMcpHandler",
        }),
    );
  }

  return server;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const auth = await authorizeMcpRequest(request, env, {
      serviceName: "josh-mcp-control",
      registeredTools: REGISTERED_TOOLS,
    });
    if (!auth.ok) {
      return auth.response;
    }
    return createMcpHandler(buildServer(env, auth.allowedTools))(request, env, ctx);
  },
};
