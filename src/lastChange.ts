import type { Env } from "./types";
import { DEPLOY_TARGETS, isProductionDeploy, repoMatchesTarget } from "./hubDeployGap";
import { listChangeFeedWindow, type ChangeRow } from "./hubChanges";
import { cleanText } from "./alertEvents";
import { hasProtectedWording } from "./alertSettings";

/**
 * "What changed last, and how do I undo it" for an outage message. Reads only the change feed the hub already keeps
 * (7 days of merges and deploys, titles already checked for patient details). It says what came last, never that the
 * change caused the outage. Checks with no single source of changes get no line.
 */
interface ChangeSource { repo: string; aliases?: string[]; branch: string; undo: string }

const known = (name: string, undo: string): ChangeSource => {
  const t = DEPLOY_TARGETS.find((d) => d.name === name)!;
  return { repo: t.repo, aliases: t.aliases, branch: t.branch, undo };
};
const PC_UNDO = "put back the saved copy named in that change's record on the PC";
const SOURCES: Record<string, ChangeSource> = {
  "paperclip-hub": known("agent-estate", "put back the saved copy named in that change's record on the Paperclip server"),
  "mail-mcp": { repo: "BigSimmo/mcp-servers", branch: "main", undo: PC_UNDO },
  "zotero-mcp": { repo: "BigSimmo/mcp-servers", branch: "main", undo: PC_UNDO },
  "clinical-rag": known("clinical-rag-mcp", PC_UNDO),
  "ward-flow-backend": { repo: "BigSimmo/Ward-Flow", branch: "live", undo: "in Railway, redeploy the previous successful version" },
  "ai-rules": known("ai-rules", "revert that change with a new pull request"),
};

const perth = (iso: string) =>
  new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Perth", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false })
    .format(new Date(iso));

/** A slow database must never hold up an alert. */
const LOOKUP_MS = 2_000;

/** One line for the alert, or "" when there is nothing reliable to say in time. Never throws. */
export async function lastChangeLine(env: Env, key: string, outageAt: number, nowMs = Date.now()): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<string>((done) => { timer = setTimeout(() => done(""), LOOKUP_MS); });
  try {
    return await Promise.race([lookUp(env, key, outageAt, nowMs), late]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function lookUp(env: Env, key: string, outageAt: number, nowMs: number): Promise<string> {
  try {
    const id = key.slice(key.indexOf(":") + 1).replace(/-(?:tools|search)$/, "");
    const src = Object.prototype.hasOwnProperty.call(SOURCES, id) ? SOURCES[id] : undefined;
    if (!src) return "";
    const feed = await listChangeFeedWindow(env, nowMs, [src]);
    if (feed.error) return "";
    const last = feed.items
      .filter((r) => repoMatchesTarget(r.repo, src) && Date.parse(r.at) <= outageAt && (r.kind === "merge" || isProductionDeploy(r)))
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0] as ChangeRow | undefined;
    if (!last) return "Last change: none recorded in the past 7 days.";
    const pr = /#(\d+)$/.exec(last.id)?.[1];
    // A title such as "tidy the guard" would trip the protected-wording check and override Josh's alert settings.
    const title = hasProtectedWording(last.title) ? "a change" : `"${cleanText(last.title, 60)}"`;
    const what = `${last.kind === "merge" ? "merged" : "deployed"} ${title}${pr ? ` (${src.repo.split("/")[1]} ${pr})` : ""}`;
    return `Last change: ${what}, ${perth(last.at)} Perth${last.kind === "merge" ? ", may not be live" : ""}. To undo: ${src.undo}.`;
  } catch {
    return "";
  }
}
