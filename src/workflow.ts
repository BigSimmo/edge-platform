import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import type { Env, JobPayload, ProbeResult } from "./types";
import {
  assertSafePublicUrl,
  checkStoreSendPatientData,
  redactSecrets,
} from "./security";
import { readStopGate } from "./estop";
import { getHubState } from "./state";
import { renderMarkdownText } from "./browser";
import {
  buildMonitorTargetsAsync,
  flushPaperclipInbox,
  flushPcMailCommandQueue,
  probeEndpoint,
  sendTelegramAlert,
  recoveredWords,
} from "./monitor";

/**
 * Durable multi-step edge workflow entrypoint for health audits, URL research, and inbox/pc-cmd delivery.
 */
export class EdgeJobWorkflow extends WorkflowEntrypoint<Env, JobPayload> {
  async run(event: WorkflowEvent<JobPayload>, step: WorkflowStep) {
    const payload = event.payload;

    switch (payload.kind) {
      case "health-audit":
        return this.runHealthAudit(payload, step);
      case "url-research":
        return this.runUrlResearch(event.instanceId, payload, step);
      case "inbox-deliver":
        return this.runInboxDeliver(payload, step);
      case "pc-cmd-deliver":
        return this.runPcCmdDeliver(payload, step);
      default:
        throw new Error(`Unknown workflow kind: ${String((payload as { kind?: unknown })?.kind ?? "")}`);
    }
  }

  private async runHealthAudit(
    payload: Extract<JobPayload, { kind: "health-audit" }>,
    step: WorkflowStep,
  ) {
    const results: ProbeResult[] = await step.do("probe-endpoints", async () => {
      const targets = await buildMonitorTargetsAsync(this.env);
      return Promise.all(targets.map((t) => probeEndpoint(t, this.env)));
    });

    const alertsSent = await step.do("persist-monitor", async () => {
      const state = getHubState(this.env);
      const sent: string[] = [];

      for (const r of results) {
        const { row, transition } = await state.updateMonitorResult(r);
        if (payload.notify === true) {
          if (transition === "down_alert") {
            const msg = `RED: ${r.target} unreachable from Cloudflare Edge. Where: ${r.url} (code=${r.code}, err=${r.error || "timeout"}, failures=${row.consecutive_failures}).`;
            if (await sendTelegramAlert(this.env, msg, { category: "outage", retryRefused: true })) sent.push(msg);
          } else if (transition === "recovered_alert") {
            const msg = `OK: ${r.target} ${recoveredWords(r)}. Where: ${r.url} (HTTP ${r.code}, ${r.latencyMs}ms).`;
            if (await sendTelegramAlert(this.env, msg, { category: "outage", retryRefused: true })) sent.push(msg);
          }
        }
      }

      if (payload.notify === true && sent.length === 0) {
        const okCount = results.filter((r) => r.ok).length;
        const downCount = results.filter((r) => !r.ok && !r.unverified && !r.timedOut).length;
        const summary = results
          .map((r) => `${r.target}:${r.ok ? "OK" : r.unverified || r.timedOut ? "UNKNOWN" : "DOWN"}(${r.code},${r.latencyMs}ms)`)
          .join(", ");
        const msg = `Health audit: ${okCount}/${results.length} healthy [${summary}]`;
        if (
          await sendTelegramAlert(this.env, msg, {
            // Confirmed failures page immediately; unverified targets stay in the routine digest.
            category: downCount === 0 ? "health_audit" : "outage",
            digestText: `Health audit: ${okCount}/${results.length} healthy`,
            retryRefused: true,
          })
        ) {
          sent.push(msg);
        }
      }

      return sent;
    });

    return { kind: "health-audit" as const, results, alertsSent };
  }

  private async runUrlResearch(
    instanceId: string,
    payload: Extract<JobPayload, { kind: "url-research" }>,
    step: WorkflowStep,
  ) {
    const rawUrls = Array.isArray(payload.urls) ? payload.urls : [];
    if (rawUrls.length < 1 || rawUrls.length > 5) {
      throw new Error("url-research requires between 1 and 5 URLs");
    }
    const urls = rawUrls.map((raw) => {
      if (typeof raw !== "string") {
        throw new Error("Each URL must be a string");
      }
      return assertSafePublicUrl(raw).toString();
    });

    const pages: Array<{ url: string; content: string }> = [];
    for (let idx = 0; idx < urls.length; idx++) {
      const safeUrl = urls[idx];
      const content = await step.do(
        `fetch-url-${idx}`,
        { retries: { limit: 2, delay: "5 seconds" } },
        async () => {
          const text = (await renderMarkdownText(this.env, safeUrl)).slice(0, 1200);
          return checkStoreSendPatientData(text).blocked
            ? "[withheld: matched patient filter]"
            : text;
        },
      );
      pages.push({ url: safeUrl, content });
    }

    const rawTitle = (payload.title || `URL Research (${urls.length})`).trim();
    const title = checkStoreSendPatientData(rawTitle).blocked
      ? `URL Research (${urls.length})`
      : redactSecrets(rawTitle).slice(0, 200);
    const body = redactSecrets(
      pages.map((p, i) => `## ${i + 1}. ${p.url}\n${p.content}`).join("\n\n"),
    ).slice(0, 4000);

    await step.do("store-digest", async () => {
      await getHubState(this.env).enqueueItem({
        id: `wf-${instanceId}`,
        source: "workflow",
        title,
        body,
        priority: "normal",
        target: "inbox",
      });

      if (payload.notify === true) {
        const preview = redactSecrets(`URL research digest ready: ${title}\n${urls.join("\n")}`).slice(
          0,
          1000,
        );
        await sendTelegramAlert(this.env, preview, {
          category: "url_research",
          digestText: `URL research ready (${urls.length} ${urls.length === 1 ? "page" : "pages"})`,
          retryRefused: true,
        });
      }
    });

    return { kind: "url-research" as const, count: urls.length, urls };
  }

  private async runInboxDeliver(
    payload: Extract<JobPayload, { kind: "inbox-deliver" }>,
    step: WorkflowStep,
  ) {
    const rawAttempts =
      typeof payload.maxAttempts === "number" && Number.isFinite(payload.maxAttempts)
        ? Math.trunc(payload.maxAttempts)
        : 3;
    const maxAttempts = Math.max(1, Math.min(5, rawAttempts));

    let lastOutcome: { healthy: boolean; checked: number; delivered: number; failed: number; stopped?: boolean } = {
      healthy: false,
      checked: 0,
      delivered: 0,
      failed: 0,
    };

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      lastOutcome = await step.do(`deliver-attempt-${attempt}`, async () => {
        const estop = await readStopGate(this.env);
        if (estop.stopped || estop.corrupt) {
          return { healthy: false, checked: 0, delivered: 0, failed: 0, stopped: true };
        }
        const paperclipTarget = (await buildMonitorTargetsAsync(this.env)).find(
          (t) => t.name === "paperclip-hub",
        );
        if (!paperclipTarget) {
          return { healthy: false, checked: 0, delivered: 0, failed: 1 };
        }
        const probe = await probeEndpoint(paperclipTarget, this.env);
        if (!probe.ok) {
          return { healthy: false, checked: 0, delivered: 0, failed: 1 };
        }
        const flush = await flushPaperclipInbox(this.env);
        return { healthy: true, ...flush };
      });

      if (lastOutcome.stopped) {
        return { kind: "inbox-deliver" as const, attempts: attempt, ...lastOutcome };
      }

      if (lastOutcome.healthy && (lastOutcome.checked === 0 || lastOutcome.failed === 0)) {
        return { kind: "inbox-deliver" as const, attempts: attempt, ...lastOutcome };
      }

      if (attempt < maxAttempts) {
        await step.sleep(`wait-pc-${attempt}`, "2 minutes");
      }
    }

    return { kind: "inbox-deliver" as const, attempts: maxAttempts, ...lastOutcome };
  }

  private async runPcCmdDeliver(
    payload: Extract<JobPayload, { kind: "pc-cmd-deliver" }>,
    step: WorkflowStep,
  ) {
    const rawAttempts =
      typeof payload.maxAttempts === "number" && Number.isFinite(payload.maxAttempts)
        ? Math.trunc(payload.maxAttempts)
        : 3;
    const maxAttempts = Math.max(1, Math.min(5, rawAttempts));

    let lastOutcome: { healthy: boolean; checked: number; delivered: number; failed: number; stopped?: boolean } = {
      healthy: false,
      checked: 0,
      delivered: 0,
      failed: 0,
    };

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      lastOutcome = await step.do(`pc-cmd-attempt-${attempt}`, async () => {
        const estop = await readStopGate(this.env);
        if (estop.stopped || estop.corrupt) {
          return { healthy: false, checked: 0, delivered: 0, failed: 0, stopped: true };
        }
        const mailTarget = (await buildMonitorTargetsAsync(this.env)).find((t) => t.name === "mail-mcp");
        if (!mailTarget) {
          return { healthy: false, checked: 0, delivered: 0, failed: 1 };
        }
        const probe = await probeEndpoint(mailTarget, this.env);
        if (!probe.ok) {
          return { healthy: false, checked: 0, delivered: 0, failed: 1 };
        }
        const flush = await flushPcMailCommandQueue(this.env);
        return { healthy: true, ...flush };
      });

      if (lastOutcome.stopped) {
        return { kind: "pc-cmd-deliver" as const, attempts: attempt, ...lastOutcome };
      }

      if (lastOutcome.healthy && (lastOutcome.checked === 0 || lastOutcome.failed === 0)) {
        return { kind: "pc-cmd-deliver" as const, attempts: attempt, ...lastOutcome };
      }

      if (attempt < maxAttempts) {
        await step.sleep(`wait-pc-cmd-${attempt}`, "2 minutes");
      }
    }

    return { kind: "pc-cmd-deliver" as const, attempts: maxAttempts, ...lastOutcome };
  }
}
