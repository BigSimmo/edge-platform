import type { Env } from "./types";
import { redactSecrets } from "./security";
import { getHubState } from "./state";
import { sendTelegramMessage } from "./telegram";

/** Keeps an alert Telegram refused, for one more try on the next 5-minute run. Only for alerts nothing else sends again. False when it was not kept. */
export async function queueTelegramRetry(env: Env, text: string): Promise<boolean> {
  try {
    // The same cleaning as sendTelegramMessage, so only what would have been sent is stored.
    return (await getHubState(env).queueTelegramRetry(redactSecrets(text).slice(0, 3800))) !== false;
  } catch {
    console.error("[telegram-retry] a refused alert could not be kept");
    return false;
  }
}

const SEND_TIMEOUT_MS = 5_000;
const RUN_CAP_MS = 30_000;
const MAX_INLINE_RETRY_WAIT_MS = 5_000;

export interface TelegramRetryLimits {
  sendMs: number;
  runMs: number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * False when an alert is now lost: refused twice, or there was no room to keep it. Each is taken off the list first, so it
 * is tried once. Any not reached within the time limit go back on the list for the next run.
 */
export async function resendRefusedAlerts(
  env: Env,
  limits: TelegramRetryLimits = { sendMs: SEND_TIMEOUT_MS, runMs: RUN_CAP_MS },
): Promise<boolean> {
  const state = getHubState(env);
  const kept = await state.takeTelegramRetries();
  const startedAt = performance.now();
  const sleep = limits.sleep ?? defaultSleep;
  let lost = kept.dropped;
  for (const [i, text] of kept.texts.entries()) {
    if (performance.now() - startedAt >= limits.runMs) {
      const left = kept.texts.slice(i);
      await state.requeueTelegramRetries(left).catch(() => { lost += left.length; });
      break;
    }
    let res = await sendTelegramMessage(env, text, { timeoutMs: limits.sendMs });
    if (res.ok) continue;
    if (res.retryAfterSec !== undefined) {
      const waitMs = res.retryAfterSec * 1000;
      const remainingAfterFirst = limits.runMs - (performance.now() - startedAt);
      const maxInlineWaitMs = Math.min(MAX_INLINE_RETRY_WAIT_MS, remainingAfterFirst);
      let stopAfterRateLimit = true;
      if (waitMs <= maxInlineWaitMs && remainingAfterFirst - waitMs > 0) {
        await sleep(waitMs);
        res = await sendTelegramMessage(env, text, { timeoutMs: limits.sendMs });
        if (res.ok) continue;
        stopAfterRateLimit = res.retryAfterSec !== undefined;
      }
      // Count the current 429'd alert as lost and requeue only slice(i + 1) so a persistent 429
      // across cron runs cannot loop indefinitely without per-message attempt tracking in DO storage.
      lost++;
      if (stopAfterRateLimit) {
        const left = kept.texts.slice(i + 1);
        if (left.length) {
          await state.requeueTelegramRetries(left).catch(() => { lost += left.length; });
        }
        break;
      }
      continue;
    }
    lost++;
  }
  if (lost) console.error(`[telegram-retry] ${lost} alert(s) lost after one retry`);
  return lost === 0;
}
