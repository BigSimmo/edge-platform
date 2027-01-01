import assert from "node:assert/strict";
import { test } from "node:test";
import { handleHubRoute, hubHostRouteAllowed } from "../src/hub.ts";
import worker from "../src/index.ts";
import { HUB_JS } from "../src/hubPage.ts";
import type { Env } from "../src/types.ts";

const now = "2026-12-19T07:00:00.000Z";
const publicIssue = {
  id: "10000000-0000-4000-8000-000000000001",
  identifier: "JOSA-1",
  title: "Release check",
  visibility: "open",
};
const lounge = {
  ...publicIssue, id: "10000000-0000-4000-8000-000000000002",
  identifier: "JOSA-2", title: "Agent lounge — week of 2026-12-14", status: "todo",
};
const url = new URL("https://hub.joshsimpson.me/hub-api/agent-talk");
const auth = { email: "test@example.test" } as Parameters<typeof handleHubRoute>[3];
const baseEnv = {
  PAPERCLIP_PUBLIC_URL: "https://paperclip.example.test",
  PAPERCLIP_COMPANY_ID: "fixture",
  PAPERCLIP_API_KEY: "unused-write-key",
};

test("Agent talk shows bounded, screened public snippets and includes the current lounge", async () => {
  const paths: string[] = [];
  const env = {
    ...baseEnv,
    PAPERCLIP_FEED_READ_KEY: "fixture-read-key",
    PAPERCLIP_SERVICE: {
      async fetch(input: string, init: RequestInit) {
        assert.equal(init.method, "GET");
        assert.equal(init.redirect, "manual");
        assert.equal(new Headers(init.headers).get("authorization"), "Bearer fixture-read-key");
        const target = new URL(input);
        paths.push(target.pathname);
        if (target.pathname.endsWith("/companies/fixture/issues")) {
          const loungeSearch = target.searchParams.has("q");
          assert.equal(target.searchParams.get("sortField"), loungeSearch ? "created" : "updated");
          assert.equal(target.searchParams.get("sortDir"), "desc");
          return Response.json(loungeSearch ? [lounge] : [
            publicIssue,
            { ...publicIssue, id: "10000000-0000-4000-8000-000000000003", visibility: "private" },
            { ...publicIssue, id: "10000000-0000-4000-8000-000000000004", conversationAgentId: "agent" },
          ]);
        }
        assert.equal(target.searchParams.get("limit"), "5");
        assert.equal(target.searchParams.get("order"), "desc");
        if (target.pathname.includes(lounge.id)) {
          return Response.json([{ body: "Hello from the lounge", createdAt: "2026-12-19T07:00:01Z" }]);
        }
        assert.ok(target.pathname.includes(publicIssue.id));
        return Response.json([
          { body: "Release ready", createdAt: now },
          { body: "a".repeat(200), createdAt: now },
          { body: "Patient: Jane Citizen\nMRN: 12345678", createdAt: now },
          { body: "WA Health mail excerpt", createdAt: now },
          { body: "<private>Private notes</private>", createdAt: now },
        ]);
      },
    },
  } as unknown as Env;
  const response = await handleHubRoute(new Request(url), env, url, auth);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const feed = await response.json() as { comments: { text: string; issue: string }[]; withheld: number; unavailable: number };
  assert.deepEqual(feed.comments.map(row => row.text), ["Hello from the lounge", "Release ready", "a".repeat(180) + "…", "Patient: Jane Citizen MRN: [patient number hidden]"]);
  assert.doesNotMatch(JSON.stringify(feed), /12345678/);
  assert.deepEqual(feed.comments.map(row => row.issue), ["JOSA-2", "JOSA-1", "JOSA-1", "JOSA-1"]);
  assert.equal(feed.withheld, 2);
  assert.equal(feed.unavailable, 0);
  assert.equal(paths.length, 4);
  assert.doesNotThrow(() => new Function(HUB_JS));
});

test("Agent talk requires its own read key, has no mutation route, and does not fetch on HEAD", async () => {
  const env = {
    ...baseEnv,
    PAPERCLIP_SERVICE: { fetch() { assert.fail("Unexpected Paperclip request"); } },
  } as unknown as Env;
  assert.ok(hubHostRouteAllowed("GET", url.pathname));
  assert.equal(hubHostRouteAllowed("POST", url.pathname), false);
  assert.equal((await handleHubRoute(new Request(url), env, url, auth)).status, 503);
  const head = await handleHubRoute(new Request(url, { method: "HEAD" }), env, url, auth);
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
});


test("both Worker hostnames reject unauthenticated feed reads before talking to Paperclip", async () => {
  const env = {
    ...baseEnv,
    PAPERCLIP_FEED_READ_KEY: "fixture-read-key",
    PAPERCLIP_SERVICE: { fetch() { assert.fail("Unauthorized requests must not reach Paperclip"); } },
  } as unknown as Env;
  for (const hostname of ["hub.joshsimpson.me", "edge.joshsimpson.me"]) {
    const request = new Request(`https://${hostname}/hub-api/agent-talk`);
    const response = await worker.fetch(request, env, {} as ExecutionContext);
    assert.equal(response.status, 401);
  }
});
