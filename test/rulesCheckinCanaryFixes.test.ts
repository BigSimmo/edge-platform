import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { validateRulesFingerprint, fetchExpectedRulesManifest, RulesManifestRejectedError } from "../src/rulesCheckin.ts";
import { handleCheckinGet } from "../src/hub.ts";
import type { Env } from "../src/types.ts";

const NOW = Date.parse("2026-12-20T08:00:00Z");
const base = {
  agent: "ai-rules", kind: "source", host: "synthetic-host", source: "session",
  manifest_sha256: "a".repeat(64), commit: "b".repeat(40), reported_utc: "2026-12-20T07:59:00Z", status: "installed", hold: false,
};

describe("session_started_utc report field (JOSA-1171 b)", () => {
  it("accepts a report carrying session_started_utc and passes it through", () => {
    const out = validateRulesFingerprint({ ...base, session_started_utc: "2026-12-20T07:00:00Z" }, NOW);
    assert.ok(out);
    assert.equal(out.report.session_started_utc, "2026-12-20T07:00:00Z");
  });
  it("accepts waiting-canary-overdue, config-error, and rollback-failed statuses", () => {
    for (const status of ["waiting-canary-overdue", "config-error", "rollback-failed"]) {
      const out = validateRulesFingerprint({ ...base, status }, NOW);
      assert.ok(out, status);
      assert.equal(out.report.status, status);
    }
  });
  it("still accepts reports without it", () => {
    const out = validateRulesFingerprint({ ...base }, NOW);
    assert.ok(out);
    assert.equal(out.report.session_started_utc, undefined);
  });
  it("rejects malformed, non-UTC, far-future or oversized values; other unknown fields stay refused", () => {
    for (const bad of ["yesterday", "2026-12-20T07:00:00+08:00", "2026-02-31T07:00:00Z", "2026-12-21T07:00:00Z", "2026-12-20T07:00:00Z" + "0".repeat(50), 123, null]) {
      assert.equal(validateRulesFingerprint({ ...base, session_started_utc: bad }, NOW), null, String(bad));
    }
    assert.equal(validateRulesFingerprint({ ...base, surprise: "x" }, NOW), null);
  });
});

describe("view=manifest (JOSA-1171 d)", () => {
  it("returns a clear 404 not-configured state (not 503) when the rules token is absent", async () => {
    const res = await handleCheckinGet(new URL("https://hub.test/api/checkin?id=ai-rules&view=manifest"), {} as unknown as Env);
    assert.equal(res.status, 404);
    assert.equal(((await res.json()) as { error: string }).error, "rules_manifest_not_configured");
  });
  it("sends the read token when fetching ai-rules statuses", async () => {
    let auth = "";
    const fetchImpl = (async (_u: string, init: RequestInit) => {
      auth = String((init.headers as Record<string, string>).Authorization);
      return Response.json([{ context: "cloud-rules/manifest", state: "success", creator: { login: "github-actions[bot]" }, description: "manifest " + "c".repeat(64) }]);
    }) as unknown as typeof fetch;
    assert.equal(await fetchExpectedRulesManifest("tok", fetchImpl), "c".repeat(64));
    assert.equal(auth, "Bearer tok");
  });
  it("treats HTTP 404 as upstream error (not credential rejection) on public ai-rules while 401/403 remain rejected", async () => {
    const statusFetch = (status: number) => (async () => new Response("nope", { status })) as unknown as typeof fetch;
    await assert.rejects(
      () => fetchExpectedRulesManifest("tok", statusFetch(404)),
      (err: unknown) => err instanceof Error && !(err instanceof RulesManifestRejectedError) && err.message === "rules_manifest_upstream_404",
    );
    await assert.rejects(
      () => fetchExpectedRulesManifest("tok", statusFetch(401)),
      (err: unknown) => err instanceof RulesManifestRejectedError && err.status === 401,
    );
  });
  it("paginates commit statuses beyond per_page=100", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (u: string) => {
      urls.push(String(u));
      if (!String(u).includes("page=2")) {
        return new Response(
          JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ context: `other-${i}`, state: "success" }))),
          { status: 200, headers: { link: '<https://api.github.com/repos/BigSimmo/ai-rules/commits/main/statuses?per_page=100&page=2>; rel="next"' } },
        );
      }
      return Response.json([{ context: "cloud-rules/manifest", state: "success", creator: { login: "github-actions[bot]" }, description: "manifest " + "d".repeat(64) }]);
    }) as unknown as typeof fetch;
    assert.equal(await fetchExpectedRulesManifest("", fetchImpl), "d".repeat(64));
    assert.equal(urls.length, 2);
    assert.match(urls[0], /statuses\?per_page=100$/);
    assert.match(urls[1], /statuses\?per_page=100&page=2$/);
  });
});
