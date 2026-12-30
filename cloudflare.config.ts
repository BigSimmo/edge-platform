import { defineConfig, bindings, exports, triggers } from "cf/config";
import * as entrypoint from "./src/entry.ts" with { type: "cf-worker" };
import { resolveBuildInfo } from "./src/buildInfo.ts";

/**
 * Runs one git command at deploy time, in this config file's own directory (not whatever directory `cf` was started
 * from). THROWS on any failure (git missing, not a repo, timeout) so resolveBuildInfo can tell "failed" from "empty".
 */
function gitRun(args: string): string {
  const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
  const cp = proc?.getBuiltinModule?.("node:child_process") as
    | { execSync(cmd: string, opts: Record<string, unknown>): unknown }
    | undefined;
  const url = proc?.getBuiltinModule?.("node:url") as { fileURLToPath(u: string | URL): string } | undefined;
  const path = proc?.getBuiltinModule?.("node:path") as { dirname(p: string): string } | undefined;
  if (!cp || !url || !path) throw new Error("node builtins unavailable");
  const cwd = path.dirname(url.fileURLToPath((import.meta as unknown as { url: string }).url));
  return String(cp.execSync("git " + args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 })).trim();
}

// The host whose rules check-in releases a new rules version to the other machines. It has a default here so
// a deploy from a shell without the variable can't drop it: that made view=canary return 503 and stopped the
// VM rules pull on 21 Dec 2026. Set CLOUD_RULES_CANARY_HOST at deploy time only to use another host.
const canaryHost = (globalThis as { process?: { env: Record<string, string | undefined> } })
  .process?.env.CLOUD_RULES_CANARY_HOST?.trim() || "hermes-cloud";

// Enables the private R2 Paperclip runtime pulse in collectHealth ("enabled"). Defaults to "off" so deploys
// without the variable fail safe; set PAPERCLIP_RUNTIME_PULSE=enabled at deploy time to opt in.
const pulseMode = (globalThis as { process?: { env: Record<string, string | undefined> } })
  .process?.env.PAPERCLIP_RUNTIME_PULSE?.trim() || "off";

const buildInfo = resolveBuildInfo(
  (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {},
  gitRun,
);

export default defineConfig({
  accountId: "3595a7fd319d3f70688957006273406a",
  worker: {
    name: "josh-edge-hub",
    compatibilityDate: "2026-11-28",
    entrypoint,
    domains: ["edge.joshsimpson.me", "hub.joshsimpson.me"],
    workersDev: false,
    observability: { enabled: true, redactQueryString: true, logs: { enabled: true } },
    // The error reporter. A deploy without this line detaches it (26 Dec 2026).
    tailConsumers: [{ worker: "josh-tail-monitor" }],
    env: {
      // Live build of this worker, so the hub can show "merged vs live". Bound only when known; never fails a deploy.
      ...(buildInfo.commit ? { HUB_BUILD_COMMIT: bindings.text(buildInfo.commit) } : {}),
      ...(buildInfo.at ? { HUB_BUILD_COMMIT_AT: bindings.text(buildInfo.at) } : {}),
      CLOUD_RULES_CANARY_HOST: bindings.text(canaryHost),
      HUB_STATE: bindings.durableObject({ worker: "josh-edge-hub", exportName: "EdgeHubState" }),
      EDGE_WORKFLOW: {
        type: "unsafe:workflow",
        workflow_name: "josh-edge-jobs",
        class_name: "EdgeJobWorkflow",
        script_name: "josh-edge-hub",
      },
      RECOVERY_QUEUE: bindings.queue({ name: "josh-edge-intake-failed" }),
      INTAKE_QUEUE: bindings.queue({ name: "josh-edge-intake" }),
      BROWSER: bindings.browser(),
      OAUTH_KV: bindings.kv({ id: "5c0e5353165a47fcb3e84cc77a621e00" }),
      BACKUPS_R2: bindings.r2({ name: "josh-edge-backups" }),
      PAPERCLIP_BACKUPS_R2: bindings.r2({ name: "paperclip-backups" }),
      OPS_DB: bindings.d1({ id: "fc69c9a3-d747-49cc-a134-f20b766b6829" }),
      AI: bindings.ai(),
      PUBLIC_RAG_SEARCH: bindings.aiSearch({ name: "josh-public-rag" }),
      // josh, 22 Dec 2026, 20:54 AWST: /rag writes no answers until the wrong-patient-group dose fault is fixed.
      // Turning this back on needs his own typed approval.
      RAG_WRITTEN_ANSWERS: bindings.text("off"),
      PAPERCLIP_SERVICE: bindings.worker({ worker: "paperclip-hub" }),
      TAIL_MONITOR: bindings.worker({ worker: "josh-tail-monitor" }),
      // Read-only calendars, tasks and mail headings for the owner's hub page. No key: only a bound Worker can call it.
      GATEWAY_READS: bindings.worker({ worker: "josh-mcp-gateway", exportName: "HubReads" }),
      EDGE_HUB_TOKEN: bindings.secret(),
      // Optional second accepted bearer during token rotation (PR #40). Unset = current behaviour.
      EDGE_HUB_TOKEN_NEXT: bindings.secret(),
      WEBHOOK_SECRET: bindings.secret(),
      CF_WEBHOOK_AUTH_SECRET: bindings.secret(),
      TELEGRAM_BOT_TOKEN: bindings.secret(),
      // Secret token Telegram sends with each update to the hub stop bot. Bound live; webhooks.ts has no fallback.
      TELEGRAM_WEBHOOK_SECRET: bindings.secret(),
      PAPERCLIP_API_KEY: bindings.secret(),
      PAPERCLIP_COMPANY_ID: bindings.secret(),
      CF_ACCESS_CLIENT_ID: bindings.secret(),
      CF_ACCESS_CLIENT_SECRET: bindings.secret(),
      MAIL_MCP_TOKEN: bindings.secret(),
      CLINICAL_RAG_TOKEN: bindings.secret(),
      ZOTERO_MCP_TOKEN: bindings.secret(),
      HEALTHCHECKS_HUB_PING_URL: bindings.secret(),
      NOTION_SEARCH_TOKEN: bindings.secret(),
      HUB_REGISTRY_CHECKS: bindings.secret(),
      // Live scoped-key and approval-key secret references only (never commit values here).
      EDGE_CLIENT_TOKENS: bindings.secret(),
      HUB_CHECKIN_KEYS: bindings.secret(),
      HUB_ASK_KEYS: bindings.secret(),
      HUB_VOICE_KEYS: bindings.secret(),
      HUB_TEXT_KEYS: bindings.secret(),
      HUB_RECEIPT_KEYS: bindings.secret(),
      HUB_READ_KEYS: bindings.secret(),
      APPROVAL_PUBLIC_KEYS: bindings.secret(),
      APPROVAL_CLAIM_KEYS: bindings.secret(),
      PAPERCLIP_RUNTIME_PULSE: bindings.text(pulseMode),
      SS_EDGE_HUB_TOKEN: bindings.secretsStoreSecret({
        storeId: "9b61e2a4c79046099a180290bca6dfcb",
        secretName: "EDGE_HUB_TOKEN",
      }),
      SS_WEBHOOK_SECRET: bindings.secretsStoreSecret({
        storeId: "9b61e2a4c79046099a180290bca6dfcb",
        secretName: "WEBHOOK_SECRET",
      }),
      SS_TELEGRAM_BOT_TOKEN: bindings.secretsStoreSecret({
        storeId: "9b61e2a4c79046099a180290bca6dfcb",
        secretName: "TELEGRAM_BOT_TOKEN",
      }),
      SS_TELEGRAM_APPROVAL_BOT_TOKEN: bindings.secretsStoreSecret({
        storeId: "9b61e2a4c79046099a180290bca6dfcb",
        secretName: "TELEGRAM_BOT_EDGE_APPROVALS",
      }),
      SS_PAPERCLIP_API_KEY: bindings.secretsStoreSecret({
        storeId: "9b61e2a4c79046099a180290bca6dfcb",
        secretName: "PAPERCLIP_API_KEY",
      }),
      SS_CF_ACCESS_CLIENT_ID: bindings.secretsStoreSecret({
        storeId: "9b61e2a4c79046099a180290bca6dfcb",
        secretName: "CF_ACCESS_EDGE_HUB_MONITOR_CLIENT_ID",
      }),
      SS_CF_ACCESS_CLIENT_SECRET: bindings.secretsStoreSecret({
        storeId: "9b61e2a4c79046099a180290bca6dfcb",
        secretName: "CF_ACCESS_EDGE_HUB_MONITOR_CLIENT_SECRET",
      }),
      TELEGRAM_CHAT_ID: bindings.text("-1003978991425"),
      TELEGRAM_APPROVAL_CHAT_ID: bindings.text("7094862245"),
      ALERTS_TO_PAPERCLIP: bindings.text("health-only"),
      // The hub closes its own outage tickets after 20 clear minutes. Remove this line to close them by hand again.
      HUB_ALERT_AUTOCLOSE: bindings.text("on"),
      PAPERCLIP_SPEND_HUB_ISSUE_ID: bindings.text("1d8d34cd-3510-40ca-a6b7-622bcd6be3cf"),
      AGENT_WEEKLY_WARN: bindings.text(JSON.stringify({ default: { tokens: 10000000, usd: 5 } })),
      PAPERCLIP_PUBLIC_URL: bindings.text("https://paperclip-mcp.joshsimpson.me"),
      OPENCLAW_PUBLIC_URL: bindings.text("https://joshsimpson.me"),
      MAIL_MCP_URL: bindings.text("https://mail-mcp.joshsimpson.me"),
      CLINICAL_RAG_URL: bindings.text("https://clinical-rag.joshsimpson.me"),
      ZOTERO_MCP_URL: bindings.text("https://zotero-mcp.joshsimpson.me"),
      MCP_GATEWAY_HEALTH_URL: bindings.text("https://mcp.joshsimpson.me/health"),
      TELEGRAM_BOTS_HEALTH_URL: bindings.text("https://bots.joshsimpson.me/health"),
      APPROVAL_NOTARY_HEALTH_URL: bindings.text("https://tg-notary.joshsimpson.me/health"),
      ACCESS_TEAM_DOMAIN: bindings.text("young-star-3948.cloudflareaccess.com"),
      ACCESS_AUD: bindings.text("233da966180a3cab3fd16249cc5e9be9e02a86d842303828979e9def6c9a16e8"),
      HUB_ACCESS_AUD: bindings.text("ff8f5baac20700c8f2821ab0c31322114e9fe400c9a46ad75ff555c3f0862272"),
      AI_GATEWAY_ID: bindings.text("josh-ai-gateway"),
      CF_ACCOUNT_ID: bindings.text("3595a7fd319d3f70688957006273406a"),
    },
    exports: {
      EdgeHubState: exports.durableObject({ storage: "sqlite" }),
      EdgeJobWorkflow: exports.workflow({ name: "josh-edge-jobs", limits: { steps: 50 } }),
    },
    triggers: [
      triggers.scheduled({ schedule: "*/5 * * * *" }),
      triggers.scheduled({ schedule: "0 1 * * *" }),
      triggers.queue({ name: "josh-edge-intake", maxBatchSize: 10, maxBatchTimeout: 5, maxRetries: 3, deadLetterQueue: "josh-edge-intake-failed" }),
    ],
  },
});
