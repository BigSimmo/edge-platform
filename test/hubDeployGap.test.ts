import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { computeDeployGap, isProductionDeploy } from "../src/hubDeployGap.ts";
import { resolveBuildInfo } from "../src/buildInfo.ts";
import { HUB_JS } from "../src/hubPage.ts";
import type { ChangeRow } from "../src/hubChanges.ts";

const SHA_OLD = "1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SHA_BUILD = "abcdef1234567890abcdef1234567890abcdef12";
const SHA_NEW = "2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const merge = (repo: string, ref: string, at: string, title = "fix", n = at, sha?: string): ChangeRow => ({ id: `merge:${repo}#${n}`, kind: "merge", repo, ref, title, at, ...(sha ? { sha } : {}) });
const deploy = (repo: string, started_at: string, over: Partial<ChangeRow> = {}): ChangeRow => ({ id: `deploy:${repo}:${started_at}`, kind: "deploy", repo, ref: "main", title: "production", env: "production", at: started_at, started_at, ...over });
const EDGE = "BigSimmo/edge-platform";
const EDGE_OLD = "BigSimmo/cloudflare-edge-hub";
const EB = "phaseA-estop";
const build = { commit: SHA_BUILD, at: "2026-12-20T00:00:00.000Z" };
const buildMerge = merge(EDGE, EB, "2026-12-20T00:00:00.000Z", "build", "b", SHA_BUILD);
const edge = (rows: ChangeRow[], b = build, since?: string, truncated: string[] = []) =>
  computeDeployGap(rows, b, since, undefined, truncated).find((r) => r.target === "edge-platform")!;
const AE = "BigSimmo/agent-estate";
const ae = (rows: ChangeRow[], since?: string, truncated: string[] = []) =>
  computeDeployGap(rows, build, since, undefined, truncated).find((r) => r.target === "agent-estate")!;

describe("computeDeployGap: hub (sha-proven)", () => {
  it("rows recorded under the repo's former name (cloudflare-edge-hub) still count", () => {
    const oldBuild = merge(EDGE_OLD, EB, "2026-12-20T00:00:00.000Z", "build", "b", SHA_BUILD);
    assert.equal(edge([oldBuild]).status, "up_to_date");
    const r = edge([oldBuild, merge(EDGE, EB, "2026-12-20T01:00:00.000Z", "after rename", "n", SHA_NEW)]);
    assert.equal(r.status, "behind");
    assert.equal(r.count, 1);
    assert.equal(r.repo, EDGE);
  });
  it("behind: merges strictly after the build commit time, newest first, capped list", () => {
    const rows = [1, 2, 3, 4, 5, 6].map((i) => merge(EDGE, EB, `2026-12-20T0${i}:00:00.000Z`, `PR ${i}`, String(i), SHA_NEW));
    const r = edge([buildMerge, ...rows]);
    assert.equal(r.status, "behind");
    assert.equal(r.count, 6);
    assert.equal(r.merges.length, 5);
    assert.equal(r.merges[0].title, "PR 6");
    assert.equal(r.live_commit, "abcdef1");
    assert.equal(r.live_at, "2026-12-20T00:00:00.000Z");
  });
  it("up to date only when the build commit sha is the newest merge", () => {
    const r = edge([merge(EDGE, EB, "2026-12-19T23:00:00.000Z", "old", "o", SHA_OLD), buildMerge]);
    assert.equal(r.status, "up_to_date");
    assert.equal(r.count, 0);
  });
  it("the build's own merge is not 'behind' even when merged_at is a second after the commit time", () => {
    const r = edge([merge(EDGE, EB, "2026-12-20T00:00:01.000Z", "build", "b", SHA_BUILD)]);
    assert.equal(r.status, "up_to_date");
  });
  it("unknown (not up to date) when nothing proves the build commit: no merge row carries its sha", () => {
    assert.equal(edge([merge(EDGE, EB, "2026-12-19T23:00:00.000Z", "old", "o", SHA_OLD)]).status, "unknown");
    assert.equal(edge([merge(EDGE, EB, "2026-12-19T23:00:00.000Z")]).status, "unknown"); // legacy row without sha
    assert.equal(edge([]).status, "unknown");
  });
  it("a second merge 1 minute after the build is behind (no grace window)", () => {
    const r = edge([buildMerge, merge(EDGE, EB, "2026-12-20T00:01:00.000Z", "second", "s", SHA_NEW)]);
    assert.equal(r.status, "behind");
    assert.equal(r.count, 1);
  });
  it("ignores merges to other branches and other repos", () => {
    const r = edge([buildMerge, merge(EDGE, "feature/x", "2026-12-20T05:00:00.000Z", "x", "x", SHA_NEW), merge("BigSimmo/ai-rules", EB, "2026-12-20T05:00:00.000Z", "y", "y", SHA_NEW)]);
    assert.equal(r.status, "up_to_date");
  });
  it("feature-branch build and dirty-tree build are unknown, never up to date", () => {
    for (const [marker, word] of [["-branch", "branch"], ["-dirty", "uncommitted"]] as const) {
      const r = edge([buildMerge], { commit: SHA_BUILD + marker, at: build.at });
      assert.equal(r.status, "unknown");
      assert.match(r.live_source, new RegExp(word));
    }
  });
  it("unknown when the build is not reported, never up to date", () => {
    assert.equal(edge([buildMerge], {}).status, "unknown");
    assert.equal(edge([buildMerge], { commit: SHA_BUILD }).status, "unknown");
    assert.equal(edge([buildMerge], { commit: "junk", at: build.at }).status, "unknown");
    assert.equal(computeDeployGap([], {}).every((x) => x.status === "unknown"), true);
  });
  it("truncated feed: unknown, but behind is still shown", () => {
    assert.equal(edge([buildMerge], build, undefined, [EDGE.toLowerCase()]).status, "unknown");
    const r = edge([buildMerge, merge(EDGE, EB, "2026-12-20T03:00:00.000Z", "n", "n", SHA_NEW)], build, undefined, [EDGE]);
    assert.equal(r.status, "behind");
  });
});

describe("computeDeployGap: deploy-event targets (time-based, never up to date)", () => {
  const m = (at: string) => merge(AE, "review-base", at, "vm fix", at, SHA_NEW);
  const dep = (at: string, over: Partial<ChangeRow> = {}) => deploy(AE, at, { ref: "review-base", ...over });
  it("unknown without a production deploy row; repo match is case-insensitive", () => {
    assert.equal(ae([m("2026-12-18T00:00:00.000Z")]).status, "unknown");
    assert.equal(ae([m("2026-12-18T00:00:00.000Z"), dep("2026-12-17T00:00:00.000Z", { repo: "bigsimmo/AGENT-ESTATE" })]).status, "behind");
  });
  it("never up to date: a merge before the deploy start is only 'no newer merge seen'", () => {
    const r = ae([m("2026-12-18T00:00:00.000Z"), dep("2026-12-19T00:00:00.000Z")]);
    assert.equal(r.status, "unknown");
    assert.match(r.live_source, /no newer merge seen since last deploy \(not proven live\)/);
  });
  it("a merge that lands during the deploy run is behind (uses start time, not completion)", () => {
    const r = ae([m("2026-12-19T00:03:00.000Z"), dep("2026-12-19T00:00:00.000Z", { at: "2026-12-19T00:10:00.000Z" })]);
    assert.equal(r.status, "behind");
    assert.equal(r.live_at, "2026-12-19T00:00:00.000Z");
  });
  it("staging, preview and feature-branch deploys are ignored", () => {
    const rows = [
      m("2026-12-18T00:00:00.000Z"),
      dep("2026-12-17T00:00:00.000Z"),
      dep("2026-12-19T00:00:00.000Z", { env: "staging", id: "d2" }),
      dep("2026-12-19T01:00:00.000Z", { env: "Preview", id: "d3" }),
      dep("2026-12-19T02:00:00.000Z", { ref: "feature/x", id: "d4" }),
    ];
    const r = ae(rows);
    assert.equal(r.status, "behind"); // live point is the 17th production deploy
    assert.equal(r.live_at, "2026-12-17T00:00:00.000Z");
    assert.equal(ae([m("2026-12-18T00:00:00.000Z"), dep("2026-12-19T00:00:00.000Z", { env: "staging" })]).status, "unknown");
  });
  it("a deploy row without a start time is ignored", () => {
    assert.equal(ae([m("2026-12-18T00:00:00.000Z"), dep("2026-12-19T00:00:00.000Z", { started_at: null })]).live_at, null);
  });
  it("truncated feed or live point older than the feed: unknown", () => {
    const rows = [dep("2026-12-19T00:00:00.000Z")];
    assert.match(ae(rows, undefined, [AE.toLowerCase()]).live_source, /truncated/);
    assert.match(ae(rows, "2026-12-21T00:00:00.000Z").live_source, /older than the change feed/);
    assert.equal(ae(rows, "2026-12-21T00:00:00.000Z").status, "unknown");
  });
  it("no deploy-event target is ever up to date", () => {
    const out = computeDeployGap([], build).filter((r) => r.target !== "edge-platform");
    assert.ok(out.length === 9 && out.every((r) => r.status !== "up_to_date"));
  });
});

describe("computeDeployGap: targets", () => {
  it("covers every target in the constant", () => {
    assert.deepEqual(computeDeployGap([], build).map((r) => r.target), [
      "edge-platform",
      "agent-estate",
      "clinical-rag-mcp",
      "josh-mcp-gateway",
      "ai-rules",
      "hermes-agent",
      "mcp-servers",
      "cloud-docling-mcp",
      "outlook-local-mcp",
      "zotero-local-mcp",
    ]);
  });
});

describe("isProductionDeploy", () => {
  it("accepts production and unnamed-environment deploy workflows, rejects staging/preview", () => {
    assert.equal(isProductionDeploy({ env: "production", title: "x" }), true);
    assert.equal(isProductionDeploy({ env: "", title: "Deploy to prod" }), true);
    assert.equal(isProductionDeploy({ env: "staging", title: "x" }), false);
    assert.equal(isProductionDeploy({ env: "pr-12-preview", title: "x" }), false);
    assert.equal(isProductionDeploy({ env: "", title: "Deploy staging" }), false);
  });
});

describe("resolveBuildInfo (deploy-time trust rules)", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const fakeGit = (o: { branch?: string; status?: string; origin?: string; fail?: string; ancestor?: boolean }) => (a: string) => {
    if (a.startsWith("merge-base --is-ancestor")) {
      if (o.ancestor) return "";
      throw new Error("not an ancestor");
    }
    if (o.fail && a.startsWith(o.fail)) throw new Error("git failed");
    if (a === "rev-parse HEAD") return sha + "\n";
    if (a.startsWith("log")) return "2026-12-20T08:00:00+08:00\n";
    if (a === "status --porcelain") return o.status ?? "";
    if (a === "rev-parse --abbrev-ref HEAD") return o.branch ?? "phaseA-estop";
    if (a.startsWith("rev-parse origin/")) return o.origin ?? sha;
    return "";
  };
  it("prefers the environment", () => {
    const r = resolveBuildInfo({ HUB_BUILD_COMMIT: sha, HUB_BUILD_COMMIT_AT: "2026-12-20T08:00:00+08:00" }, () => { throw new Error("no git"); });
    assert.deepEqual(r, { commit: sha, at: "2026-12-20T00:00:00.000Z" });
  });
  it("clean checkout of phaseA-estop: plain commit", () => {
    assert.deepEqual(resolveBuildInfo({}, fakeGit({})), { commit: sha, at: "2026-12-20T00:00:00.000Z" });
  });
  it("detached HEAD equal to origin/phaseA-estop and clean is trusted", () => {
    assert.equal(resolveBuildInfo({}, fakeGit({ branch: "HEAD" })).commit, sha);
  });
  it("detached HEAD that is an ancestor of origin/phaseA-estop and clean is trusted", () => {
    assert.equal(resolveBuildInfo({}, fakeGit({ branch: "HEAD", origin: "f".repeat(40), ancestor: true })).commit, sha);
  });
  it("detached HEAD not on origin/phaseA-estop gets -branch", () => {
    assert.equal(resolveBuildInfo({}, fakeGit({ branch: "HEAD", origin: "f".repeat(40) })).commit, sha + "-branch");
  });
  it("dirty detached HEAD on origin history still gets -dirty", () => {
    assert.equal(resolveBuildInfo({}, fakeGit({ branch: "HEAD", status: "?? x", ancestor: true })).commit, sha + "-dirty");
  });
  it("feature branch (HEAD not origin/phaseA-estop) gets -branch", () => {
    assert.equal(resolveBuildInfo({}, fakeGit({ branch: "feature/x", origin: "f".repeat(40) })).commit, sha + "-branch");
  });
  it("dirty tree gets -dirty, even on phaseA-estop", () => {
    assert.equal(resolveBuildInfo({}, fakeGit({ status: " M src/hub.ts" })).commit, sha + "-dirty");
  });
  it("binds nothing when git status fails, git is unavailable or returns junk, and never throws", () => {
    assert.deepEqual(resolveBuildInfo({}, fakeGit({ fail: "status" })), {});
    assert.deepEqual(resolveBuildInfo({}, () => { throw new Error("git: not found"); }), {});
    assert.deepEqual(resolveBuildInfo({}, () => "fatal: not a git repository"), {});
  });
});

describe("hub page card", () => {
  it("renders Merged vs live through the safe text paths only", () => {
    assert.match(HUB_JS, /Merged vs live/);
    const start = HUB_JS.indexOf("const deployGapCard");
    const end = HUB_JS.indexOf("const backupsOpenRow", start);
    assert.ok(start > 0 && end > start);
    assert.doesNotMatch(HUB_JS.slice(start, end), /innerHTML/);
  });
});
