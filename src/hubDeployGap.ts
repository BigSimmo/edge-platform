/**
 * "Merged vs live" (plan gap item 16): fixes get merged but not deployed, and nobody could see that.
 * Pure: takes change_feed rows (GitHub merge and deploy events the worker already records) plus this worker's own
 * build info, and says per deploy target how many merges into the default branch are not live yet.
 *
 * Core rule: "up to date" is shown ONLY when proven by commit sha. Only this hub knows its own build commit, so only
 * the hub target can be up to date. Every other target is "behind" (a merge landed after the last production deploy
 * started) or "unknown" ("no newer merge seen since last deploy (not proven live)"), never up to date.
 */
import type { ChangeRow } from "./hubChanges";
import { BUILD_COMMIT_RE } from "./buildInfo";

export interface DeployTarget {
  name: string;
  /** As change_feed stores it: GitHub full_name (owner/name). */
  repo: string;
  /** Former full_names (repo renames). Feed rows under these still count for this target. */
  aliases?: string[];
  branch: string;
  /** "build" = this worker's own build commit (sha-proven); "deploy_event" = time-based, can only be behind or unknown. */
  live: "build" | "deploy_event";
  note?: string;
}

/** Small constant on purpose: add a line here to track another deploy target. */
export const DEPLOY_TARGETS: DeployTarget[] = [
  // Repo renamed cloudflare-edge-hub -> edge-platform (20 Dec 2026); rows recorded under the old name still count.
  { name: "edge-platform", repo: "BigSimmo/edge-platform", aliases: ["BigSimmo/cloudflare-edge-hub"], branch: "phaseA-estop", live: "build" },
  { name: "agent-estate", repo: "BigSimmo/agent-estate", branch: "review-base", live: "deploy_event", note: "Paperclip VM + PC" },
  { name: "clinical-rag-mcp", repo: "BigSimmo/clinical-rag-mcp", branch: "main", live: "deploy_event" },
  { name: "josh-mcp-gateway", repo: "BigSimmo/josh-mcp-gateway", branch: "main", live: "deploy_event" },
  { name: "ai-rules", repo: "BigSimmo/ai-rules", branch: "main", live: "deploy_event" },
  { name: "hermes-agent", repo: "BigSimmo/hermes-agent", branch: "main", live: "deploy_event" },
  { name: "mcp-servers", repo: "BigSimmo/mcp-servers", branch: "main", live: "deploy_event" },
  { name: "cloud-docling-mcp", repo: "BigSimmo/cloud-docling-mcp", branch: "main", live: "deploy_event" },
  { name: "outlook-local-mcp", repo: "BigSimmo/outlook-local-mcp", branch: "main", live: "deploy_event" },
  { name: "zotero-local-mcp", repo: "BigSimmo/zotero-local-mcp", branch: "main", live: "deploy_event" },
];

const MAX_LISTED = 5;

export interface LiveBuild {
  commit?: string;
  at?: string;
}

export interface DeployGapMerge {
  title: string;
  at: string;
}

export interface DeployGapRow {
  target: string;
  repo: string;
  branch: string;
  note?: string;
  status: "up_to_date" | "behind" | "unknown";
  live_commit: string | null;
  live_at: string | null;
  /** Plain-words reason when status is unknown, or how the live point was found. */
  live_source: string;
  count: number;
  merges: DeployGapMerge[];
}

const ts = (v: string | undefined | null): number | null => {
  if (!v) return null;
  const n = Date.parse(v);
  return Number.isFinite(n) ? n : null;
};
const sameRepo = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
/** True when a feed row's repo is the target's current name or one of its former names. */
export const repoMatchesTarget = (rowRepo: string, t: Pick<DeployTarget, "repo" | "aliases">) =>
  sameRepo(rowRepo, t.repo) || (t.aliases ?? []).some((a) => sameRepo(rowRepo, a));
const shaOf = (v: string | null | undefined): string => ((v ?? "").trim().toLowerCase().match(/^[0-9a-f]{7,40}/)?.[0]) ?? "";
/** Two shas match when one is a prefix of the other (at least 7 hex chars each). */
const sameSha = (a: string, b: string) => a.length >= 7 && b.length >= 7 && (a.startsWith(b) || b.startsWith(a));

/** Production-like deploy: an explicit environment must look like production; with none (a workflow run) the name must not look like staging. */
export function isProductionDeploy(row: Pick<ChangeRow, "env" | "title">): boolean {
  const env = (row.env ?? "").trim();
  if (env) return /^(production|prod|live)\b/i.test(env) && !/stag|preview|review|dev|test|canary|sandbox/i.test(env);
  return !/stag|preview|review|\bdev\b|test|canary|sandbox|\bpr[- #]?\d*\b/i.test(row.title ?? "");
}

/**
 * @param rows change_feed rows (any order)
 * @param build this worker's own build info (HUB_BUILD_COMMIT / HUB_BUILD_COMMIT_AT)
 * @param feedSince oldest time the feed can still hold (retention start); merges before it may be missing
 * @param truncatedRepos repos whose feed query hit its row bound (lowercase full_name): never reported up to date
 */
export function computeDeployGap(
  rows: ChangeRow[],
  build: LiveBuild,
  feedSince?: string,
  targets: DeployTarget[] = DEPLOY_TARGETS,
  truncatedRepos: ReadonlyArray<string> = [],
): DeployGapRow[] {
  const feedFrom = ts(feedSince);
  const truncatedSet = new Set(truncatedRepos.map((r) => r.toLowerCase()));
  return targets.map((t) => {
    const merges = rows
      .filter((r) => r.kind === "merge" && repoMatchesTarget(r.repo, t) && r.ref === t.branch)
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    const truncated = truncatedSet.has(t.repo.toLowerCase());
    const mk = (
      status: DeployGapRow["status"],
      liveCommit: string | null,
      liveAtMs: number | null,
      liveSource: string,
      behind: ChangeRow[] = [],
    ): DeployGapRow => ({
      target: t.name,
      repo: t.repo,
      branch: t.branch,
      ...(t.note ? { note: t.note } : {}),
      status,
      live_commit: liveCommit,
      live_at: liveAtMs === null ? null : new Date(liveAtMs).toISOString(),
      live_source: liveSource,
      count: behind.length,
      merges: behind.slice(0, MAX_LISTED).map((r) => ({ title: r.title, at: r.at })),
    });
    const after = (liveAtMs: number, skipSha = "") =>
      merges.filter((r) => {
        const at = ts(r.at);
        return at !== null && at > liveAtMs && !(skipSha && sameSha(shaOf(r.sha), skipSha));
      });

    if (t.live === "build") {
      const raw = (build.commit ?? "").trim().toLowerCase();
      const liveAtMs = ts(build.at);
      if (!raw) return mk("unknown", null, liveAtMs, "build commit not reported (deploy from a git checkout of " + t.branch + ")");
      if (!BUILD_COMMIT_RE.test(raw)) return mk("unknown", null, liveAtMs, "build commit not recognised");
      const commit = shaOf(raw);
      const short = commit.slice(0, 7);
      if (raw.endsWith("-dirty")) return mk("unknown", short, liveAtMs, "built with uncommitted changes (not proven to match " + t.branch + ")");
      if (raw.endsWith("-branch")) return mk("unknown", short, liveAtMs, "built from a branch other than " + t.branch);
      if (liveAtMs === null) return mk("unknown", short, null, "build time not reported");
      // Any merge strictly after the build commit time (excluding the build's own merge commit) is not live. No grace window.
      const behind = after(liveAtMs, commit);
      if (behind.length) return mk("behind", short, liveAtMs, "this hub's build", behind);
      if (truncated) return mk("unknown", short, liveAtMs, "change feed truncated (too many events to prove it)");
      const proven = merges.some((r) => sameSha(shaOf(r.sha), commit));
      if (proven) return mk("up_to_date", short, liveAtMs, "this hub's build matches a merge into " + t.branch);
      if (feedFrom !== null && liveAtMs < feedFrom) return mk("unknown", short, liveAtMs, "build is older than the change feed history");
      return mk("unknown", short, liveAtMs, "build commit not found among recent merges into " + t.branch + " (not proven live)");
    }

    // Time-based: last production deploy of the default branch, by deploy START time. Can be behind or unknown only.
    // An install recorded by hand names the exact commit as its ref (agent-estate docs/record-deploy.md), not the branch.
    const byCommit = (r: ChangeRow) => shaOf(r.sha).length === 40 && r.ref.trim().toLowerCase() === shaOf(r.sha);
    const last = rows
      .filter((r) => r.kind === "deploy" && repoMatchesTarget(r.repo, t) && (r.ref === t.branch || byCommit(r)) && isProductionDeploy(r) && ts(r.started_at) !== null)
      .sort((a, b) => (ts(b.started_at) ?? 0) - (ts(a.started_at) ?? 0))[0];
    if (!last) return mk("unknown", null, null, `no production deploy of ${t.branch} recorded`);
    const liveAtMs = ts(last.started_at) as number;
    const liveSha = byCommit(last) ? shaOf(last.sha) : "";
    // Installing an older commit leaves out every merge after that commit, even ones merged before the install began.
    const ownMerge = liveSha ? merges.find((r) => sameSha(shaOf(r.sha), liveSha)) : undefined;
    if (liveSha && !ownMerge) return mk("unknown", liveSha.slice(0, 7), liveAtMs, "the installed version isn't among recent merges into " + t.branch);
    const behind = after(Math.min(liveAtMs, ts(ownMerge?.at) ?? liveAtMs), liveSha);
    if (behind.length) return mk("behind", liveSha ? liveSha.slice(0, 7) : null, liveAtMs, "last production deploy started", behind);
    return mk(
      "unknown",
      liveSha ? liveSha.slice(0, 7) : null,
      liveAtMs,
      truncated
        ? "change feed truncated; not proven live"
        : feedFrom !== null && liveAtMs < feedFrom
          ? "last deploy older than the change feed history; not proven live"
          : "no newer merge seen since last deploy (not proven live)",
    );
  });
}
