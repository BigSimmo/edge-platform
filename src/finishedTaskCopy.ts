/**
 * Finished-task copy check. Hermes Cloud copies finished Paperclip tasks into system-ledger (data/tasks.jsonl) each
 * day through a pull request. This compares the two once a day, so a pull request left open, a failed run and a run
 * that never started all show up the same way: a task finished more than two days ago that is still not in the copy.
 * A day with nothing new to copy has nothing missing, so it stays quiet. The alert is a Paperclip task for
 * hermes-cloud through the alert bridge; nothing goes to Telegram. Only task numbers are read, never titles.
 */
import { listDoneTasks } from "./alertBridge";
import { isAlertsToPaperclipEnabled, type AlertEventInput } from "./alertEvents";
import { readStopGate } from "./estop";
import { readLedgerToken } from "./hubLedger";
import { readCappedText } from "./monitor";
import { getHubState } from "./state";
import type { Env } from "./types";

export const TASK_COPY_URL = "https://api.github.com/repos/BigSimmo/system-ledger/contents/data/tasks.jsonl?ref=ledger-data";
/** Where finished tasks lived before data moved to ledger-data. Read only when that branch returns 404. */
export const TASK_COPY_FALLBACK_URL = "https://api.github.com/repos/BigSimmo/system-ledger/contents/data/tasks.jsonl?ref=main";
export const TASK_COPY_LAST_READ_KEY = "finished-task-copy:last-read";
const BEHIND = "cloud-health:finished-task-copy";
const UNCHECKED = "cloud-health:finished-task-copy-unchecked";
const LATE_MS = 2 * 86_400_000;
/** The check runs once a day, so "two days" allows for a run that starts a little early. */
const UNCHECKED_MS = LATE_MS - 3_600_000;
const MAX_COPY_BYTES = 10 * 1024 * 1024;

async function readCopiedTasks(env: Env): Promise<Set<string>> {
  const token = await readLedgerToken(env);
  const headers: Record<string, string> = {
    accept: "application/vnd.github.raw", "user-agent": "josh-edge-hub", "x-github-api-version": "2022-11-28",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
  const signal = AbortSignal.timeout(20_000);
  let response = await fetch(TASK_COPY_URL, { headers, redirect: "manual", signal });
  if (response.status === 404) {
    await response.body?.cancel();
    response = await fetch(TASK_COPY_FALLBACK_URL, { headers, redirect: "manual", signal });
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("copy_unreadable");
  }
  const text = await readCappedText(response, MAX_COPY_BYTES);
  if (text === null) throw new Error("copy_too_large");
  const keys = new Set<string>();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const id = (JSON.parse(line) as { id?: unknown }).id;
    if (typeof id === "string" && id.startsWith("task:")) keys.add(id.slice(5));
  }
  if (!keys.size) throw new Error("copy_empty");
  return keys;
}

export async function runFinishedTaskCopyCheck(env: Env, nowMs: number): Promise<void> {
  if (!env.OAUTH_KV || !isAlertsToPaperclipEnabled(env)) return;
  const stop = await readStopGate(env, nowMs);
  if (stop.stopped || stop.corrupt) return;

  const record = (sourceKey: string, title: string, problem: string | null, recovered: string) => {
    const op = problem ? "open" : "resolve";
    const event: AlertEventInput = {
      eventId: `${sourceKey}:${op}:${nowMs}`, sourceKey, op, kind: "health", priority: "medium", title, detail: problem ?? recovered,
    };
    return getHubState(env).recordAlertEvent(event, { suppressRepeatOpen: true });
  };
  const unchecked = (problem: string | null) =>
    record(UNCHECKED, "Finished-task copy can't be checked", problem, "Paperclip and the copy can both be read again.");

  let missing: string[];
  try {
    const [done, copied] = await Promise.all([listDoneTasks(env), readCopiedTasks(env)]);
    missing = done.filter((t) => nowMs - t.completedAt > LATE_MS && !copied.has(t.identifier)).map((t) => t.identifier);
  } catch {
    // One bad day stays quiet. Not being able to check for two days is itself worth a task.
    const last = Number(await env.OAUTH_KV.get(TASK_COPY_LAST_READ_KEY));
    if (!last) await env.OAUTH_KV.put(TASK_COPY_LAST_READ_KEY, String(nowMs));
    else if (nowMs - last >= UNCHECKED_MS) {
      await unchecked("For two days the hub couldn't read either Paperclip's finished tasks or their copy in system-ledger. Check the hub's read-only key for system-ledger and its Paperclip key.");
    }
    return;
  }
  await env.OAUTH_KV.put(TASK_COPY_LAST_READ_KEY, String(nowMs));
  await unchecked(null);
  await record(BEHIND, "Finished-task copy has stopped", missing.length
    ? `${missing.length} tasks finished more than two days ago are not in system-ledger yet (${missing.slice(0, 5).join(", ")}). Look for an open "Refresh finished JOSA tasks" pull request to review and merge. If there is none, check the last run of cloud_tasks.py on Hermes Cloud.`
    : null, "The copy has caught up.");
}
