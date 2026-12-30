import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFallbackQueuePayload, scrubFallbackText, tryQueuePaperclipFallback } from "../src/fallback.ts";

test("scrubs bearer, basic, API tokens, JWTs, query tokens, and long opaque secrets", () => {
  const sample = [
    "Bearer " + "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9" + ".eyJzdWIiOiIxMjM0NTY3ODkwIn0" + ".abcdefghijk",
    "Basic " + "dXNlcjpwYXNzMTIzNA==",
    "sk-" + "proj-1234567890abcdefghijklmnop",
    "ghp_" + "1234567890abcdefghijklmnopqrstuv",
    "github_pat_" + "1234567890abcdefghijklmnopqrstuv",
    "xoxb-" + "123456789012-" + "1234567890123-" + "abcdefghijklmnop",
    "AIza" + "SyD1234567890abcdefghijklmnopqrstu",
    "pk_live_" + "1234567890abcdef",
    "rk_test_" + "1234567890abcdef",
    "pcp_" + "1234567890abcdef",
    "https://example.test/hook?token=supersecretvalue&ok=1",
    "0123456789abcdef" + "0123456789abcdef",
    "dGhpcyBpcyBhIHNlY3JldCB0" + "b2tlbiBmb3IgdGVzdGluZw==",
    "x-api-key: rawvalue123456",
  ].join(" ");

  const scrubbed = scrubFallbackText(sample);
  assert.doesNotMatch(scrubbed, /eyJhbGci/);
  assert.doesNotMatch(scrubbed, /dXNlcjpwYXNzMTIzNA==/);
  assert.doesNotMatch(scrubbed, /1234567890abcdefghijklmnop/);
  assert.doesNotMatch(scrubbed, /supersecretvalue/);
  assert.doesNotMatch(scrubbed, /0123456789abcdef0123456789abcdef/);
  assert.doesNotMatch(scrubbed, /dGhpcyBpcyBhIHNlY3JldCB0b2tlbiBmb3IgdGVzdGluZw==/);
  assert.doesNotMatch(scrubbed, /rawvalue123456/);
  assert.match(scrubbed, /Bearer \[REDACTED\]/);
  assert.match(scrubbed, /\[REDACTED\]/);
});

test("scrubs UMRN and MRN-adjacent identifiers while preserving plain kebab-case slugs", () => {
  const input =
    "Check UMRN: U1234567 and MRN 9876 5432 and 12345678 (MRN) for deploy-health-check-pipeline-feature-flag";
  const scrubbed = scrubFallbackText(input);
  assert.doesNotMatch(scrubbed, /U1234567/);
  assert.doesNotMatch(scrubbed, /9876 5432/);
  assert.doesNotMatch(scrubbed, /12345678/);
  assert.match(scrubbed, /UMRN: \[REDACTED\]/);
  assert.match(scrubbed, /MRN \[REDACTED\]/);
  assert.match(scrubbed, /\[REDACTED\] \(MRN\)/);
  assert.match(scrubbed, /deploy-health-check-pipeline-feature-flag/);
});

test("buildFallbackQueuePayload extracts scrubbed title, description, and normalized priority", () => {
  const raw = JSON.stringify({
    title: "Deploy check sk-" + "proj-1234567890abcdefghijklmnop",
    description: "Verify tunnel status with Bearer secret_token_value_12345 and UMRN: A7654321",
    priority: "urgent",
  });
  const payload = buildFallbackQueuePayload("/api/companies/c1/issues", raw);
  assert.equal(payload.source, "paperclip-fallback");
  assert.equal(payload.target, "paperclip");
  assert.equal(payload.priority, "critical");
  assert.doesNotMatch(payload.title, /1234567890abcdefghijklmnop/);
  assert.doesNotMatch(payload.body, /secret_token_value_12345/);
  assert.doesNotMatch(payload.body, /A7654321/);
  assert.match(payload.body, /Verify tunnel status/);
});

test("buildFallbackQueuePayload omits raw JSON preview when no clean description exists", () => {
  const raw = JSON.stringify({
    nested: { apiKey: "sk-" + "proj-9999999999abcdefghijklmnop", secretField: "should-never-appear-in-queue" },
  });
  const payload = buildFallbackQueuePayload("/api/companies/c1/issues", raw);
  const expectedBytes = new TextEncoder().encode(raw).byteLength;
  assert.equal(payload.title, "Paperclip queued POST /api/companies/c1/issues");
  assert.equal(payload.body, `Original path: /api/companies/c1/issues (payload: ${expectedBytes} bytes)`);
  assert.doesNotMatch(payload.body, /should-never-appear-in-queue/);
  assert.doesNotMatch(payload.body, /9999999999/);
  assert.equal(payload.priority, "normal");
});

test("buildFallbackQueuePayload omits raw JSON stored inside description field and handles malformed JSON", () => {
  const jsonDescription = JSON.stringify({ inner: "pk_live_" + "1234567890abcdef", hidden: "topsecret" });
  const rawWithJsonDesc = JSON.stringify({ title: "Task", description: jsonDescription, priority: "high" });
  const payload1 = buildFallbackQueuePayload("/api/companies/c1/issues", rawWithJsonDesc);
  assert.equal(
    payload1.body,
    `Original path: /api/companies/c1/issues (payload: ${new TextEncoder().encode(rawWithJsonDesc).byteLength} bytes)`,
  );
  assert.equal(payload1.priority, "high");

  const malformed = "{not valid json ghp_" + "1234567890abcdefghijklmnopqrstuv";
  const payload2 = buildFallbackQueuePayload("/api/custom/op", malformed);
  assert.equal(
    payload2.body,
    `Original path: /api/custom/op (payload: ${new TextEncoder().encode(malformed).byteLength} bytes)`,
  );
  assert.doesNotMatch(payload2.body, /ghp_/);
});

test("buildFallbackQueuePayload truncates overly long title and body and maps priorities", () => {
  const raw = JSON.stringify({
    title: "title word ".repeat(40),
    description: "word ".repeat(200),
    priority: "LOW",
  });
  const payload = buildFallbackQueuePayload("/api/companies/c1/issues", raw);
  assert.equal(payload.title.length, 200);
  assert.equal(payload.body.length, 500);
  assert.equal(payload.priority, "low");
});

test("tryQueuePaperclipFallback returns null when bindings are missing or enqueue fails", async () => {
  assert.equal(await tryQueuePaperclipFallback(undefined, "/api/companies/c1/issues", "{}"), null);
  assert.equal(await tryQueuePaperclipFallback({ EDGE_HUB_TOKEN: "tok" }, "/api/companies/c1/issues", "{}"), null);
  assert.equal(
    await tryQueuePaperclipFallback(
      {
        EDGE_HUB: {
          fetch: async () => new Response("nope", { status: 503 }),
        } as unknown as Fetcher,
        EDGE_HUB_TOKEN: "tok",
      },
      "/api/companies/c1/issues",
      "{}",
    ),
    null,
  );
});

test("tryQueuePaperclipFallback posts scrubbed payload and returns 202 queued response", async () => {
  let capturedUrl = "";
  let capturedAuth = "";
  let capturedBody = "";
  const bindings = {
    EDGE_HUB_TOKEN: "hub-token-value",
    EDGE_HUB: {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        capturedUrl = String(input);
        const h = new Headers(init?.headers);
        capturedAuth = h.get("authorization") || "";
        capturedBody = String(init?.body || "");
        return Response.json({ item: { id: "inbox-42" } }, { status: 200 });
      },
    } as unknown as Fetcher,
  };

  const resp = await tryQueuePaperclipFallback(
    bindings,
    "/api/companies/c1/issues",
    JSON.stringify({ title: "Fix issue", secretNote: "sk-proj-1234567890abcdefghijklmnop" }),
  );
  assert.ok(resp);
  assert.equal(resp.status, 202);
  assert.equal(resp.headers.get("cache-control"), "no-store");
  const json = (await resp.json()) as { ok: boolean; queued: boolean; pcAsleep: boolean; inboxId: string | null };
  assert.equal(json.ok, true);
  assert.equal(json.queued, true);
  assert.equal(json.pcAsleep, true);
  assert.equal(json.inboxId, "inbox-42");
  assert.equal(capturedUrl, "https://josh-edge-hub/api/inbox/enqueue");
  assert.equal(capturedAuth, "Bearer hub-token-value");
  assert.doesNotMatch(capturedBody, /1234567890abcdefghijklmnop/);
  assert.doesNotMatch(capturedBody, /secretNote/);
});
