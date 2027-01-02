import { dispatchTelegramAlert } from "./alertBudget";
import type { EdgeHubStateRpc, Env } from "./types";

/**
 * Josh, 2 Jan 2027: "Wait two minutes before telling me a connection has dropped. Never delay emergency stop, failed
 * backup, full disk or server-down alerts." Only Cloudflare's own tunnel notices wait here (webhooks.ts). Every other
 * alert, the monitor's server-down ones included, goes out by its own route at once.
 */
export const TUNNEL_HOLD_MS = 2 * 60_000;

/** Sends the dropped-connection notices whose wait is over. One that can't be sent stays held and is tried again a minute later. */
export async function sendDueTunnelNotices(
  env: Env,
  state: Pick<EdgeHubStateRpc, "takeDueTunnelNotices" | "finishTunnelNotice">,
  nowMs = Date.now(),
): Promise<void> {
  for (const held of await state.takeDueTunnelNotices(nowMs)) {
    const res = await dispatchTelegramAlert(env, held.text, { category: "outage", nowMs });
    if (res.sent || res.queued || res.heldBySettings) await state.finishTunnelNotice(held.id, held.status, held.token, nowMs);
    else console.error("[tunnel-hold] a dropped-connection notice was not sent, trying again in a minute");
  }
}
