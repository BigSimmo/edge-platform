import type { Env } from "./types";
import { readStopGate } from "./estop";
import { getHubState } from "./state";
import { redactSecrets, resolveSecret } from "./security";

export const GITHUB_REDELIVERY_DAILY_CAP = 10;

export interface GithubHookDelivery {
  id: number;
  guid: string;
  delivered_at: string;
  redelivery: boolean;
  status_code: number;
  event: string;
  action?: string | null;
}

export interface GithubRedeliveryReport {
  ok: boolean;
  dryRun: boolean;
  skippedReason?: string;
  retryAfterSeconds?: number;
  checked: number;
  failedFound: number;
  skippedAlreadyProcessed: number;
  redelivered: number[];
  errors: string[];
}

function parseRetryAfterSeconds(header: string | null): number | undefined {
  if (!header) return undefined;
  const num = Number(header.trim());
  if (Number.isFinite(num) && num >= 0) return Math.ceil(num);
  const ts = Date.parse(header);
  if (Number.isFinite(ts)) return Math.max(0, Math.ceil((ts - Date.now()) / 1000));
  return undefined;
}

/**
 * L3-13 helper: inspects failed GitHub webhook deliveries and safely auto-redelivers
 * up to GITHUB_REDELIVERY_DAILY_CAP (10) unconfirmed failures while honoring ESTOP,
 * Retry-After, and EdgeHubState idempotency records.
 */
export async function redeliverFailedGithubWebhooks(
  env: Env,
  options: {
    owner: string;
    repo: string;
    hookId: number;
    dryRun?: boolean;
    limit?: number;
    fetcher?: typeof fetch;
  },
): Promise<GithubRedeliveryReport> {
  const dryRun = options.dryRun !== false;
  const estop = await readStopGate(env);
  if (estop.stopped || estop.corrupt) {
    return {
      ok: false,
      dryRun,
      skippedReason: estop.corrupt ? "estop_corrupt_stop" : "estop_active",
      checked: 0,
      failedFound: 0,
      skippedAlreadyProcessed: 0,
      redelivered: [],
      errors: [],
    };
  }

  const token = await resolveSecret(env.GITHUB_WEBHOOK_TOKEN, env.SS_GITHUB_WEBHOOK_TOKEN);
  if (!token) {
    return {
      ok: false,
      dryRun,
      skippedReason: "github_webhook_token_missing",
      checked: 0,
      failedFound: 0,
      skippedAlreadyProcessed: 0,
      redelivered: [],
      errors: [],
    };
  }

  const owner = encodeURIComponent(options.owner.trim());
  const repo = encodeURIComponent(options.repo.trim());
  const hookId = Math.trunc(options.hookId);
  if (!owner || !repo || !Number.isSafeInteger(hookId) || hookId <= 0) {
    throw new Error("owner, repo, and positive integer hookId are required");
  }

  const cap = Math.max(1, Math.min(GITHUB_REDELIVERY_DAILY_CAP, options.limit ?? GITHUB_REDELIVERY_DAILY_CAP));
  const doFetch = options.fetcher ?? fetch;
  const headers = {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "josh-edge-hub-redelivery/1.0",
  };

  const listUrl = `https://api.github.com/repos/${owner}/${repo}/hooks/${hookId}/deliveries?per_page=30`;
  const listResp = await doFetch(listUrl, { method: "GET", redirect: "manual", headers, signal: AbortSignal.timeout(10_000) });
  if (listResp.status === 429 || listResp.status === 403) {
    const retryAfterSeconds = parseRetryAfterSeconds(listResp.headers.get("retry-after"));
    await listResp.body?.cancel?.().catch(() => {});
    return {
      ok: false,
      dryRun,
      skippedReason: `github_rate_limited_${listResp.status}`,
      retryAfterSeconds,
      checked: 0,
      failedFound: 0,
      skippedAlreadyProcessed: 0,
      redelivered: [],
      errors: [],
    };
  }
  if (!listResp.ok) {
    await listResp.body?.cancel?.().catch(() => {});
    return {
      ok: false,
      dryRun,
      skippedReason: `github_list_http_${listResp.status}`,
      checked: 0,
      failedFound: 0,
      skippedAlreadyProcessed: 0,
      redelivered: [],
      errors: [],
    };
  }

  const deliveries = (await listResp.json()) as GithubHookDelivery[];
  const state = getHubState(env);
  const failed = deliveries.filter(
    (d) => typeof d.status_code === "number" && (d.status_code === 0 || d.status_code >= 400),
  );

  let skippedAlreadyProcessed = 0;
  const redelivered: number[] = [];
  const errors: string[] = [];

  for (const delivery of failed) {
    if (redelivered.length >= cap) break;
    const guid = (delivery.guid || "").trim();
    if (guid && typeof state.hasWebhookEvent === "function") {
      const normalized = guid.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
      if (normalized && (await state.hasWebhookEvent(`wh_github_del_${normalized}`))) {
        skippedAlreadyProcessed++;
        continue;
      }
    }
    if (dryRun) {
      redelivered.push(delivery.id);
      continue;
    }
    const redeliverUrl = `https://api.github.com/repos/${owner}/${repo}/hooks/${hookId}/deliveries/${delivery.id}/attempts`;
    const attemptResp = await doFetch(redeliverUrl, { method: "POST", redirect: "manual", headers, signal: AbortSignal.timeout(10_000) });
    if (attemptResp.status === 429) {
      const retryAfterSeconds = parseRetryAfterSeconds(attemptResp.headers.get("retry-after"));
      await attemptResp.body?.cancel?.().catch(() => {});
      return {
        ok: false,
        dryRun,
        skippedReason: "github_rate_limited_429",
        retryAfterSeconds,
        checked: deliveries.length,
        failedFound: failed.length,
        skippedAlreadyProcessed,
        redelivered,
        errors,
      };
    }
    if (attemptResp.ok || attemptResp.status === 202) {
      await attemptResp.body?.cancel?.().catch(() => {});
      redelivered.push(delivery.id);
    } else {
      const errText = await attemptResp.text().catch(() => "");
      errors.push(`delivery ${delivery.id}: HTTP ${attemptResp.status} ${redactSecrets(errText).slice(0, 100)}`);
    }
  }

  return {
    ok: errors.length === 0,
    dryRun,
    checked: deliveries.length,
    failedFound: failed.length,
    skippedAlreadyProcessed,
    redelivered,
    errors,
  };
}
