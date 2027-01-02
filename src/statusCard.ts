import type { HealthReport } from "./health";
import { observedMonitorStatus } from "./monitorStatus.ts";

/** The words of the /status reply. Problems come first; healthy services take one line. Pure: reads and changes nothing. */

interface MonitorLine { target: string; last_ok: number; consecutive_failures: number; last_checked_at: string }
export interface StatusCardInput {
  nowMs: number;
  recheck: boolean;
  /** Exactly what the stop check returned, in the words the stop tests pin. */
  estopText: string;
  stopped: boolean;
  pcCommands: { allowed: boolean; unreadable: boolean };
  monitors: MonitorLine[];
  /** Null when it couldn't be read in time. */
  health: HealthReport | null;
  /** Failed checks in the last 24 hours, by target. Null when the history couldn't be read. */
  failures: { checks: number; byTarget: { target: string; count: number }[] } | null;
  alerts: number | null;
  /** problem: null when it is running. Null as a whole when it couldn't be read; off when it isn't meant to run. */
  switchboard: { off: boolean; problem: string | null } | null;
}

const NAMES: Record<string, [name: string, group: string]> = {
  "paperclip-hub": ["Paperclip", "Paperclip"],
  "paperclip-hub-read": ["Paperclip's task list", "Paperclip"],
  "mail-mcp": ["Mail on your PC", "mail"],
  "mail-mcp-tools": ["Mail tools on your PC", "mail"],
  "my-mail-outlook": ["Outlook mail", "mail"],
  "my-mail-stoicable": ["Stoicable mail", "mail"],
  "my-mail-examined-learning": ["Examined Learning mail", "mail"],
  "my-calendar-outlook": ["Outlook calendar", "calendars"],
  "my-calendar-stoicable": ["Stoicable calendar", "calendars"],
  "my-calendar-examined-learning": ["Examined Learning calendar", "calendars"],
  "my-sign-ins": ["Saved sign-ins", "sign-ins"],
  "my-todoist": ["Todoist", "Todoist"],
  "clinical-rag": ["Library on your PC", "library"],
  "clinical-rag-tools": ["Library tools on your PC", "library"],
  "clinical-rag-public-search": ["Library search", "library"],
  "clinical-rag-private-search": ["Private library search", "library"],
  "zotero-mcp": ["Zotero", "Zotero"],
  "zotero-mcp-tools": ["Zotero tools", "Zotero"],
  "josh-mcp-gateway": ["Tool gateway", "tool gateway"],
  "josh-approval-notary": ["Approvals", "approvals"],
  "josh-telegram-bots": ["Telegram bots", "Telegram bots"],
  "openclaw-cloud": ["joshsimpson.me", "joshsimpson.me"],
  "psychiatry-tools": ["psychiatry.tools", "psychiatry.tools"],
  bedchart: ["BedChart", "BedChart"],
  "ward-flow-backend": ["Ward Flow", "Ward Flow"],
};
const AGENTS: Record<string, string> = {
  "hermes-local": "Hermes on your PC", "hermes-cloud": "Hermes Cloud", "openclaw-local": "OpenClaw on your PC", "openclaw-cloud": "OpenClaw Cloud",
  "claude-cli": "Claude on your PC", "claude-desktop": "Claude desktop", "claude-duet": "Claude Duet", codex: "Codex", grokbot: "Grok", antigravity: "Antigravity",
};
const serviceName = (t: string): string => NAMES[t]?.[0] ?? t;
const agentName = (a: string): string => AGENTS[a] ?? a;
const list = (xs: string[]): string => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

/** Perth is UTC+8 all year. Says the day only when it isn't today. */
export function perthClock(ms: number, nowMs: number, withDay = false): string {
  if (!Number.isFinite(ms)) return "unknown";
  const d = new Date(ms + 8 * 3_600_000);
  const h = d.getUTCHours();
  const clock = `${h % 12 || 12}:${String(d.getUTCMinutes()).padStart(2, "0")} ${h < 12 ? "am" : "pm"}`;
  const sameDay = d.toISOString().slice(0, 10) === new Date(nowMs + 8 * 3_600_000).toISOString().slice(0, 10);
  if (sameDay && !withDay) return clock;
  return `${clock}, ${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getUTCDay()]} ${d.getUTCDate()} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()]}`;
}

export function renderStatusCard(s: StatusCardInput): string {
  const h = s.health;
  const at = (iso: string | null | undefined): string => perthClock(Date.parse(iso ?? ""), s.nowMs);
  const problems: string[] = [], unread: string[] = [], notes: string[] = [], working: string[] = [];

  // Retired checks keep their last result for the record. They say nothing about now, so they never show here.
  const seen = s.monitors.map((m) => ({ m, status: observedMonitorStatus(m, s.nowMs) })).filter((x) => x.status !== "retired");
  const pcQuiet = new Set(h?.pcOff || (h?.pcLinkDown.length ?? 0) ? h!.pcLinkDown : []);
  for (const { m, status } of seen) {
    if (pcQuiet.has(m.target) && status !== "up") continue;
    const name = serviceName(m.target);
    if (status === "up") working.push(m.target);
    else if (status === "down") problems.push(`${name}: not answering`);
    else if (status === "degraded") problems.push(`${name}: missed its last check, trying again`);
    else unread.push(name);
  }
  if (!seen.length) unread.push("the services");

  if (h) {
    if (h.pcOff) notes.push(`Your PC is off${h.pcOffSince ? ` (since ${at(h.pcOffSince)})` : ""}, so mail and the PC library wait for it`);
    else if (h.pcLinkDown.length) problems.push("Your PC's link to the cloud is down");
    if (!h.agents.ok) unread.push("the agents");
    const faulty = h.agents.items.filter((a) => a.error).map((a) => agentName(a.name));
    if (faulty.length) problems.push(`${list(faulty)}: in error`);
    if (h.agents.silent.length) problems.push(`${list(h.agents.silent.map(agentName))}: quiet with work waiting`);
    if (!h.backup.ok) problems.push(h.backup.newestUploadedAt ? `Paperclip's backup is a problem. The newest is from ${at(h.backup.newestUploadedAt)}` : "Paperclip's last backup couldn't be found");
    if (h.inbox.stalledDeliverable) problems.push(`${h.inbox.stalledDeliverable} message${h.inbox.stalledDeliverable === 1 ? " is" : "s are"} stuck on the way to Paperclip or your PC`);
    if (h.inbox.overLimit) problems.push(`The notice queue is too long (${h.inbox.queued})`);
    if (h.inbox.deadLetterBacklog) problems.push(`${h.inbox.deadLetterBacklog} message${h.inbox.deadLetterBacklog === 1 ? "" : "s"} could not be delivered`);
    // A PC that is off shows up as failed checks, which the note above already explains.
    const unexplained = h.problems.some((p) => !p.startsWith("monitor "));
    if (!problems.length && unexplained && !h.pcOff && !unread.length) problems.push("Something else was flagged. Open the Hub to see it");
    if (h.agents.outOfCredits.length) notes.push(`${list(h.agents.outOfCredits.map(agentName))}: out of allowance`);
  } else unread.push("the agents", "your PC", "the backup");
  if (s.switchboard === null) unread.push("Switchboard");
  else if (!s.switchboard.off && s.switchboard.problem) problems.push(s.switchboard.problem);
  if (s.alerts) problems.push(`${s.alerts} critical alert${s.alerts === 1 ? "" : "s"} in the last 24 hours`);
  if (s.pcCommands.unreadable) problems.push("PC commands are paused, because their setting can't be read");

  const n = problems.length;
  const head = s.stopped ? "🛑 Emergency stop is ON"
    : n ? `🟡 ${n} thing${n === 1 ? " needs" : "s need"} a look`
      : unread.length ? "🟡 No faults found, but some checks are missing" : "🟢 Everything is working";
  const lines = [head, `${s.recheck ? "Checked just now" : "As of"} ${perthClock(s.nowMs, s.nowMs, true)}`, "", `Global ESTOP: ${s.estopText}`];
  const block = (title: string, rows: string[]): void => { if (rows.length) lines.push("", title, ...rows.map((r) => `• ${r}`)); };
  block("Needs a look", problems);
  block("Couldn't be checked", unread.length ? [list(unread)] : []);
  block("Good to know", notes);

  lines.push("");
  if (h && !h.pcOff) lines.push(h.pcOn ? "Your PC: on" : "Your PC: can't tell if it's on");
  lines.push("Use your PC from your phone: https://desktop.joshsimpson.me (your PC must be on)");
  if (!s.pcCommands.unreadable) lines.push(`PC commands: ${s.pcCommands.allowed ? "allowed" : "paused"}`);
  for (const key of ["hermes-local", "hermes-cloud"]) {
    const a = h?.agents.items.find((x) => x.name === key);
    if (!a || a.error || a.silent || a.outOfCredits) continue;
    const state = a.status === "paused" ? "paused" : a.status === "running" ? "working on something" : a.asleep ? "asleep" : a.confirmedHealthy ? "ready" : "not confirmed";
    lines.push(`${agentName(key)}: ${state}${a.lastHeartbeatAt ? `, last active ${at(a.lastHeartbeatAt)}` : ""}`);
  }
  if (s.switchboard && !s.switchboard.problem) lines.push(`Switchboard: ${s.switchboard.off ? "switched off" : "running"}`);
  if (h?.backup.ok) lines.push(`Paperclip backup: ${at(h.backup.newestUploadedAt)}`);

  const bad = new Set(seen.filter((x) => x.status !== "up").map((x) => x.m.target));
  const groups = [...new Set(working.map((t) => NAMES[t]?.[1] ?? t))].filter((g) => ![...bad].some((t) => (NAMES[t]?.[1] ?? t) === g));
  if (working.length) lines.push("", `✅ ${working.length} of ${seen.length} services answering${groups.length ? `: ${list(groups)}` : ""}`);

  if (s.failures) {
    const rows = s.failures.byTarget.filter((f) => f.count > 0);
    const total = rows.reduce((sum, f) => sum + f.count, 0);
    if (!total) lines.push("No failed checks in the last 24 hours");
    else {
      const top = rows.slice(0, 4).map((f) => `${serviceName(f.target)} ${f.count}`);
      const recovered = rows.every((f) => !bad.has(f.target));
      lines.push(`Short blips in the last 24 hours: ${total} of ${s.failures.checks} checks${recovered ? ", all working again" : ""} (${top.join(", ")}${rows.length > 4 ? ", others" : ""})`);
    }
  } else lines.push("The last 24 hours of checks couldn't be read");
  return lines.join("\n");
}
