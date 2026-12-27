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
  "broker_health",
  "broker_route_table",
  "broker_agent_capabilities",
  "broker_queue_backlog_summary",
  "broker_workflow_effect_status",
  "broker_q75_manifest_summary",
] as const;

const VALID_INBOX_STATUSES = new Set(["queued", "delivered", "acked", "failed"]);

interface InboxResponse {
  ok?: boolean;
  stuck_count?: number;
  stuck_breakdown?: Record<string, unknown>;
  items?: Array<{
    id?: string;
    created_at?: string;
    source?: string;
    title?: string;
    priority?: string;
    target?: string;
    status?: string;
    attempts?: number;
    delivered_at?: string | null;
    last_error?: string | null;
  }>;
}

interface WorkflowEffectsResponse {
  ok?: boolean;
  id?: string;
  effects?: Array<Record<string, unknown>>;
}

export function buildServer(env: Env, allowedTools?: readonly string[]): McpServer {
  const server = new McpServer({
    name: "josh-mcp-broker",
    version: "0.2.0",
  });
  const canExpose = (name: string): boolean =>
    !allowedTools || allowedTools.includes(name);

  if (canExpose("broker_health")) {
    server.tool(
      "broker_health",
      "Read-only health check for the A13 broker MCP Worker.",
      {},
      READ_ONLY_ANNOTATIONS,
      async () =>
        mcpToolSuccess({
          ok: true,
          service: "josh-mcp-broker",
          readOnly: env.READ_ONLY_MODE !== "false",
          standard: "createMcpHandler",
        }),
    );
  }

  if (canExpose("broker_route_table")) {
    server.tool(
      "broker_route_table",
      "Read-only summary of remote Workers vs PC-only MCP routes (Q75 / L2-25).",
      {},
      READ_ONLY_ANNOTATIONS,
      async () =>
        mcpToolSuccess({
          ok: true,
          remoteWorkers: ["josh-mcp-control", "josh-mcp-comms", "josh-mcp-broker"],
          pcOnly: [
            "outlook-draft-only:8742",
            "clinical-rag-shared:8748",
            "clinical-rag-codex:8746",
            "zotero:8744",
          ],
        }),
    );
  }

  if (canExpose("broker_agent_capabilities")) {
    server.tool(
      "broker_agent_capabilities",
      "Read-only summary of estate agent roles (Hermes Cloud, Hermes Local, OpenClaw, Codex).",
      {},
      READ_ONLY_ANNOTATIONS,
      async () =>
        mcpToolSuccess({
          ok: true,
          coordinators: ["hermes-cloud"],
          backups: ["hermes-local"],
          workers: ["openclaw", "codex"],
        }),
    );
  }

  if (canExpose("broker_queue_backlog_summary")) {
    server.tool(
      "broker_queue_backlog_summary",
      "Read-only live count summary of Edge Hub intake queue backlog (never auto-applies approvals).",
      {
        status: z.string().optional(),
        limit: z.number().int().min(1).max(50).optional().default(25),
      },
      READ_ONLY_ANNOTATIONS,
      async (args) => {
        const rawStatus =
          typeof args?.status === "string" ? args.status.trim().toLowerCase() : "";
        const statusFilter = VALID_INBOX_STATUSES.has(rawStatus)
          ? rawStatus
          : undefined;
        const rawLimit =
          typeof args?.limit === "number" ? Math.trunc(args.limit) : 25;
        const limit = Math.max(
          1,
          Math.min(50, Number.isFinite(rawLimit) ? rawLimit : 25),
        );

        const res = await fetchEdgeHubGet<InboxResponse>(env, "/api/inbox", {
          status: statusFilter,
          limit,
        });
        if (!res.ok) {
          return mcpToolError(res);
        }

        const items = Array.isArray(res.data.items) ? res.data.items : [];
        const statusCounts: Record<string, number> = {};
        const targetCounts: Record<string, number> = {};
        const sanitizedItems = items.map((item) => {
          const st = typeof item.status === "string" ? item.status : "unknown";
          const tgt = typeof item.target === "string" ? item.target : "unknown";
          statusCounts[st] = (statusCounts[st] ?? 0) + 1;
          targetCounts[tgt] = (targetCounts[tgt] ?? 0) + 1;
          return {
            id: item.id ?? null,
            created_at: item.created_at ?? null,
            source: item.source ?? null,
            title: item.title ?? null,
            priority: item.priority ?? null,
            target: tgt,
            status: st,
            attempts: item.attempts ?? 0,
            delivered_at: item.delivered_at ?? null,
            last_error: item.last_error ?? null,
          };
        });

        return mcpToolSuccess({
          ok: true,
          source: "/api/inbox",
          autoApplyApprovals: false,
          totalItems: sanitizedItems.length,
          stuck_count: res.data.stuck_count ?? null,
          stuck_breakdown: res.data.stuck_breakdown ?? null,
          statusCounts,
          targetCounts,
          items: sanitizedItems,
        });
      },
    );
  }

  if (canExpose("broker_workflow_effect_status")) {
    server.tool(
      "broker_workflow_effect_status",
      "Read-only live P-02 idempotent workflow effect status lookup by delivery/workflow ID.",
      {
        workflowId: z
          .string()
          .regex(
            /^wh_github_workflow_(?:[1-9][0-9]{0,15}_){3}completed_(?:failure|timed_out|action_required)$/,
          ),
      },
      READ_ONLY_ANNOTATIONS,
      async (args) => {
        const workflowId = typeof args?.workflowId === "string" ? args.workflowId.trim() : "";
        const res = await fetchEdgeHubGet<WorkflowEffectsResponse>(
          env,
          "/api/webhooks/github-workflow-effects",
          { id: workflowId },
        );
        if (!res.ok) {
          return mcpToolError(res);
        }
        return mcpToolSuccess({
          ok: true,
          source: "/api/webhooks/github-workflow-effects",
          workflowId: res.data.id ?? workflowId,
          effects: Array.isArray(res.data.effects) ? res.data.effects : [],
        });
      },
    );
  }

  if (canExpose("broker_q75_manifest_summary")) {
    server.tool(
      "broker_q75_manifest_summary",
      "Read-only Q75 tool manifest summary for the A13 servers.",
      {},
      READ_ONLY_ANNOTATIONS,
      async () =>
        mcpToolSuccess({
          ok: true,
          manifestVersion: "q75-v1",
          serverCount: 3,
          totalTools: 18,
          allReadOnly: true,
        }),
    );
  }

  return server;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const auth = await authorizeMcpRequest(request, env, {
      serviceName: "josh-mcp-broker",
      registeredTools: REGISTERED_TOOLS,
    });
    if (!auth.ok) {
      return auth.response;
    }
    return createMcpHandler(buildServer(env, auth.allowedTools))(request, env, ctx);
  },
};
