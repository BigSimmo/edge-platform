/**
 * Phone-first Command Digest for Josh. One morning (and on-demand) Telegram/JSON summary
 * with JOSA ids, titles already screened for the owner page, and clickable Paperclip links.
 */
import { AWST_OFFSET_MS, DIGEST_HOUR_AWST, DIGEST_MINUTE_AWST } from "./alertBudget";
import { collectHealth } from "./health";
import { buildHubSummary } from "./hub";
import { redactSecrets, resolveSecret } from "./security";
import { sendTelegramMessage } from "./telegram";
import { readStopGate } from "./estop";
import { shouldHold } from "./quietHours";
import { quietConfig, settingOn } from "./hubSettings";
import type { Env } from "./types";

export const COMMAND_DIGEST_SENT_PREFIX = "command-digest:sent:";
const ISSUE_BASE = "https://paperclip.joshsimpson.me/JOSA/issues/";
const MAX_LINES = 12;

const clean = (v: unknown, n = 80): string => redactSecrets(String(v ?? "")).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, n);

export interface CommandDigest {
  generated_at: string;
  ok: boolean;
  text: string;
  needs_you: number;
  waiting_ids: string[];
}

export async function buildCommandDigest(env: Env, nowMs = Date.now(), ownerTitles = false): Promise<CommandDigest> {
  const [summary, health] = await Promise.all([
    // Load owner tasks only to drop parked rows and, for Josh, to include screened titles.
    buildHubSummary(env, nowMs, true),
    collectHealth(env, { nowMs, persist: false }),
  ]);
  const waiting = summary.needs_you.waiting;
  // Parked owner tasks stay off both lists. Shared callers never receive titles.
  const tasks = (summary.owner_tasks?.items ?? []).filter((t) => !t.parked);
  const lines: string[] = [];
  lines.push(`Edge Hub digest ${new Date(nowMs + AWST_OFFSET_MS).toISOString().slice(0, 16).replace("T", " ")} AWST`);
  lines.push(health.ok && summary.ok ? "Status: ok" : "Status: needs attention");
  if (summary.tiles.estop.stopped) lines.push("ESTOP is on.");
  lines.push(`Needs you: ${summary.needs_you.total}`);
  if (!waiting.known) lines.push("Waiting tasks: unknown — check Paperclip.");
  else if (tasks.length === 0) lines.push("Waiting tasks: none");
  else {
    lines.push(`Waiting tasks: ${tasks.length}`);
    const rows = tasks.map((t) => ({
      id: clean(t.id, 24),
      title: ownerTitles ? (t.title ? clean(t.title, 70) : "title withheld") : "",
    }));
    for (const task of rows.slice(0, MAX_LINES)) {
      lines.push(task.title ? `- ${task.id} ${task.title}` : `- ${task.id}`);
      lines.push(`  ${ISSUE_BASE}${task.id}`);
    }
    if (rows.length > MAX_LINES) lines.push(`- +${rows.length - MAX_LINES} more`);
  }
  const stale = summary.tiles.agents.items.filter((a) => a.observed === "stale" || a.observed === "fail").slice(0, 6);
  if (stale.length) lines.push(`Agents: ${stale.map((a) => `${clean(a.agent, 24)} ${a.observed}`).join(", ")}`);
  if (health.problems.length) lines.push(`Problems: ${health.problems.slice(0, 5).map((p) => clean(p, 80)).join("; ")}`);
  if (summary.tiles.backups.age_hours != null) lines.push(`Newest backup: ${summary.tiles.backups.age_hours} h`);
  return {
    generated_at: summary.generated_at,
    ok: Boolean(summary.ok && health.ok),
    text: lines.join("\n").slice(0, 3500),
    needs_you: summary.needs_you.total,
    waiting_ids: tasks.map((t) => clean(t.id, 24)),
  };
}

function awstDate(nowMs: number): string {
  return new Date(nowMs + AWST_OFFSET_MS).toISOString().slice(0, 10);
}

function morningDue(nowMs: number): boolean {
  const awst = new Date(nowMs + AWST_OFFSET_MS);
  const mins = awst.getUTCHours() * 60 + awst.getUTCMinutes();
  return mins >= DIGEST_HOUR_AWST * 60 + DIGEST_MINUTE_AWST;
}

async function digestHeldByStop(env: Env, nowMs: number): Promise<boolean> {
  const gate = await readStopGate(env, nowMs);
  return gate.stopped || gate.corrupt;
}

export async function sendCommandDigest(env: Env, nowMs = Date.now()): Promise<{ sent: boolean; digest: CommandDigest }> {
  // A digest is not emergency paging. Active or unreadable ESTOP must not send Telegram.
  if (await digestHeldByStop(env, nowMs)) {
    return { sent: false, digest: await buildCommandDigest(env, nowMs, false) };
  }
  // Telegram is Josh's own channel, so it keeps screened titles. The HTTP result is the shared ID-only digest.
  const ownerDigest = await buildCommandDigest(env, nowMs, true);
  // Recheck after digest building, then resolve the Telegram token before the last stop check.
  if (await digestHeldByStop(env, nowMs)) {
    return { sent: false, digest: await buildCommandDigest(env, nowMs, false) };
  }
  const token = await resolveSecret(env.TELEGRAM_BOT_TOKEN, env.SS_TELEGRAM_BOT_TOKEN);
  const chatId = (env.TELEGRAM_CHAT_ID ?? "").trim();
  // A stop pressed during the Secrets Store lookup must still block dispatch.
  if (await digestHeldByStop(env, nowMs)) {
    return { sent: false, digest: await buildCommandDigest(env, nowMs, false) };
  }
  const sent = await sendTelegramMessage(env, ownerDigest.text, { botToken: token, chatId });
  const digest = await buildCommandDigest(env, nowMs, false);
  return { sent: sent.ok, digest };
}

/** Once per AWST morning after 07:30, reuse the existing 5-minute cron. */
export async function flushCommandDigest(env: Env, scheduledMs: number, nowMs = Date.now()): Promise<{ due: boolean; sent: boolean }> {
  if (!morningDue(scheduledMs)) return { due: false, sent: false };
  const quiet = await quietConfig(env);
  if (shouldHold("digest", scheduledMs, quiet) || shouldHold("digest", nowMs, quiet)) return { due: false, sent: false };
  const key = `${COMMAND_DIGEST_SENT_PREFIX}${awstDate(scheduledMs)}`;
  if (!env.OAUTH_KV) return { due: true, sent: false };
  if (await env.OAUTH_KV.get(key)) return { due: true, sent: false };
  if (!(await settingOn(env, "morning_message"))) {
    // Today counts as done, so switching it back on in the afternoon doesn't send the morning message then.
    await env.OAUTH_KV.put(key, "switched off");
    return { due: false, sent: false };
  }
  const result = await sendCommandDigest(env, nowMs);
  if (result.sent) await env.OAUTH_KV.put(key, new Date(nowMs).toISOString());
  return { due: true, sent: result.sent };
}
