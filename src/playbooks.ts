import type { Env, ProbeResult } from "./types";
import { buildMonitorTargetsAsync, probeEndpoint } from "./monitor";
import { refreshRulesSource } from "./hubRules";
import { RULES_SOURCE_ID } from "./rulesCheckin";

/**
 * Repair playbooks (plan F78). One incident key (`monitor:<target>` or `checkin:<agent>`) maps to one playbook: an optional
 * SAFE in-worker auto action (run once per incident by the incident engine) and short plain-English manual steps that go
 * into the alert so the agent who gets the task has the evidence and the next move.
 *
 * Rules for an autoAction: idempotent; only bindings and secrets the worker already has; never touches a credential;
 * never calls ESTOP; never deletes data; never throws past the engine (the engine records a throw as the repair result).
 * Steps are for the agent. Never write a step that asks Josh to press Retry.
 *
 * To add a playbook: append an entry to PLAYBOOKS (more specific entries first; the first match wins), give it a stable
 * `id`, an optional `autoAction`, and 2 to 4 short `steps`. Add a test in test/playbooks.test.ts.
 */

export interface PlaybookContext {
  env: Env;
  key: string;
  /** Probe results from this cycle; a re-probe writes its fresh result back so the engine's second pass sees it. */
  byTarget: Map<string, ProbeResult>;
}

export interface PlaybookActionResult {
  result: string;
  /** Set only when the action re-checked the target itself, so the engine can feed it back as the next observation. */
  ok?: boolean;
}

export interface Playbook {
  id: string;
  title: string;
  autoAction?: (ctx: PlaybookContext) => Promise<PlaybookActionResult>;
  steps: string[];
}

/** Monitor repair: probe the target once more from the worker (read-only GET through the existing probe). */
export const reprobeAction: NonNullable<Playbook["autoAction"]> = async ({ env, key, byTarget }) => {
  const name = key.slice("monitor:".length);
  const target = (await buildMonitorTargetsAsync(env)).find((t) => t.name === name);
  if (!target) return { result: "no in-worker repair: target not configured" };
  const r = await probeEndpoint(target, env);
  byTarget.set(name, r);
  if (r.timedOut) return { result: "re-probe ran out of time" };
  if (r.unverified) return { result: "re-probe answered, health unverified", ok: true };
  return { result: r.ok ? "re-probe ok" : `re-probe failed (code=${r.code})`, ok: r.ok };
};

/**
 * ai-rules source repair: the same pull the hub's own rules-refresh handler runs. It reads one public-repo tree with the
 * token the worker already holds and upserts rule_source rows (never deletes). Safe to repeat.
 */
export const rulesRefreshAction: NonNullable<Playbook["autoAction"]> = async ({ env }) => {
  const meta = await refreshRulesSource(env, { force: true });
  if (meta.state === "ok") return { result: `rules source refreshed (version ${meta.version ?? "unknown"})` };
  if (meta.state === "waiting") return { result: "rules refresh skipped: no GitHub read token bound" };
  return { result: `rules refresh failed: ${meta.error ?? "unknown error"}` };
};

const PLAYBOOKS: Array<{ match: (key: string) => boolean; playbook: Playbook }> = [
  {
    match: (k) => k === `checkin:${RULES_SOURCE_ID}`,
    playbook: {
      id: "checkin-ai-rules",
      title: "ai-rules source heartbeat missing",
      autoAction: rulesRefreshAction,
      steps: [
        "Check the latest cloud-rules/manifest status on BigSimmo/ai-rules main passed.",
        "Check the rules-source check-in on the hub shows a recent heartbeat; if not, rerun the ai-rules sync workflow.",
        "If the GitHub read token was rejected, report it to the owner agent; do not paste or rotate it yourself.",
      ],
    },
  },
  {
    match: (k) => k.startsWith("monitor:") && /github|webhook/i.test(k),
    playbook: {
      id: "monitor-github-webhook",
      title: "GitHub webhook path down",
      autoAction: reprobeAction,
      steps: [
        "Open the webhook's recent deliveries on GitHub and look for failed ones.",
        "Redeliver the failed deliveries from GitHub; the worker already ignores repeats.",
        "Confirm the hub change feed shows the next merge or deploy event.",
      ],
    },
  },
  {
    match: (k) => k.startsWith("checkin:") && /github|webhook/i.test(k),
    playbook: {
      id: "checkin-github-webhook",
      title: "GitHub webhook check-in missing",
      steps: [
        "Open the webhook's recent deliveries on GitHub and look for failed ones.",
        "Redeliver the failed deliveries from GitHub; the worker already ignores repeats.",
        "Confirm the next check-in arrives within one cycle.",
      ],
    },
  },
  {
    match: (k) => k === "monitor:josh-mcp-gateway",
    playbook: {
      id: "monitor-josh-mcp-gateway",
      title: "Cloud MCP gateway down",
      autoAction: reprobeAction,
      steps: [
        "Check https://mcp.joshsimpson.me/health and Cloudflare Worker logs for josh-mcp-gateway.",
        "Confirm the latest deploy kept bindings and domain route; never roll back past clinical hides.",
        "Reply on this task with the status code and fix; fix forward if a clinical hide would be lost.",
      ],
    },
  },
  {
    match: (k) => k === "monitor:josh-telegram-bots",
    playbook: {
      id: "monitor-josh-telegram-bots",
      title: "Telegram bots relay down",
      autoAction: reprobeAction,
      steps: [
        "Check https://bots.joshsimpson.me/health and Worker logs for josh-telegram-bots.",
        "Verify the worker route, bindings and ESTOP read path against edge.joshsimpson.me.",
        "Reply on this task with what you found and what you changed.",
      ],
    },
  },
  {
    match: (k) => k === "monitor:josh-approval-notary",
    playbook: {
      id: "monitor-josh-approval-notary",
      title: "Approval notary down",
      autoAction: reprobeAction,
      steps: [
        "Check https://tg-notary.joshsimpson.me/health and confirm the custom domain route is active.",
        "Do not inspect or rotate signing material; report any deploy or outage to the owner agent.",
        "Reply on this task with the status code and what you changed.",
      ],
    },
  },
  {
    match: (k) => k.startsWith("monitor:"),
    playbook: {
      id: "monitor-default",
      title: "Monitored connection down",
      autoAction: reprobeAction,
      steps: [
        "Open the target's own health URL and note the status code and error.",
        "Check the service host is up and its last deploy or restart did not fail.",
        "If it is reachable from the host but not from the edge, check the tunnel, DNS and access policy.",
        "Reply on this task with what you found and what you changed.",
      ],
    },
  },
  {
    match: (k) => k.startsWith("checkin:"),
    playbook: {
      id: "checkin-default",
      title: "Agent or service check-in missing",
      steps: [
        "Check the named agent or service is running on its host and its last run did not error.",
        "Check its check-in URL and key are still configured; do not paste the key anywhere.",
        "Trigger one manual check-in and confirm the hub shows it.",
        "Reply on this task with what you found and what you changed.",
      ],
    },
  },
];

const PC_DRIVE_STEPS: Playbook = {
  id: "pc-drive-missing",
  title: "PC drive missing",
  steps: [
    "In Windows Disk Management, check whether D: is offline, locked or has lost its letter. Don't format or initialise it.",
    "If the disk isn't listed at all, ask Josh to shut the PC down and check the disk's connection.",
    "Hold jobs that use D: until it is back.",
  ],
};

const PC_REPORTS_STEPS: Playbook = {
  id: "pc-health-reports-stopped",
  title: "PC health reports stopped",
  steps: [
    "In Windows Task Scheduler, check the PcHealthMetrics task is enabled, and read its last run time and result.",
    "Run the task once and confirm the hub shows a new report.",
    "Check its check-in address and key are still set; do not paste the key anywhere.",
  ],
};

const GENERIC: Playbook = {
  id: "generic",
  title: "Unclassified incident",
  steps: [
    "Find the owner of the named key in the registry.",
    "Check its latest logs and last change.",
    "Reply on this task with what you found and what you changed.",
  ],
};

/** Maps an incident key to its playbook; unknown key shapes get the generic steps-only playbook. */
export function findPlaybook(key: string): Playbook {
  if (key === "pc:drive-d") return PC_DRIVE_STEPS;
  if (key === "pc:health-reports") return PC_REPORTS_STEPS;
  for (const p of PLAYBOOKS) if (p.match(key)) return p.playbook;
  return GENERIC;
}

/** "Playbook <id>: tried <repair_result>. Next: 1) ... 2) ..." for the alert detail. */
export function playbookDetail(key: string, repairResult: string | null, resolve: (key: string) => Playbook = findPlaybook): string {
  const pb = resolve(key);
  return `Playbook ${pb.id}: tried ${repairResult ?? "nothing"}. Next: ${pb.steps.map((s, i) => `${i + 1}) ${s}`).join(" ")}`;
}
