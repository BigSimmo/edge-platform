import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { buildMonitorTargets, probeEndpoint } from "../src/monitor.ts";
import { pcLinkDown } from "../src/pcLink.ts";
import type { Env, ProbeTarget } from "../src/types.ts";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const env = { PAPERCLIP_PUBLIC_URL: "https://paperclip.example.test", OPENCLAW_PUBLIC_URL: "https://openclaw.example.test" } as unknown as Env;
const find = (auth: Parameters<typeof buildMonitorTargets>[1]) =>
  buildMonitorTargets(env, auth).find((t) => t.name === "clinical-rag-search");

describe("PC library search check", () => {
  it("is only there once the library's own token is set, and waits as long as the gateway does", () => {
    assert.equal(find({}), undefined);
    assert.equal(find({ clinicalRagToken: "rag" })?.realAction?.timeoutMs, 20000);
  });

  it("does a real search and goes down when it errors or finds nothing; running out of time is only not confirmed", async () => {
    const target = find({ clinicalRagToken: "rag" }) as ProbeTarget;
    let payload: unknown = { ok: true, results: [{ doc_id: "x" }] };
    let sent: { params?: { name?: string } } = {};
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body));
      return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } });
    }) as typeof fetch;
    assert.equal((await probeEndpoint(target)).status, "up");
    assert.equal(sent.params?.name, "search_clinical_library");
    for (payload of [{ ok: false, error: "busy" }, { ok: true, results: [] }, null]) {
      assert.equal((await probeEndpoint(target)).status, "down");
    }
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))))) as typeof fetch;
    const slow = await probeEndpoint({ ...target, realAction: { ...target.realAction!, timeoutMs: 100 } });
    assert.equal(slow.status, "unknown");
    assert.equal(slow.timedOut, true);
    // The same when the answer starts and then stalls.
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => new Response(new ReadableStream({
      start(c) { init?.signal?.addEventListener("abort", () => c.error(new Error("aborted"))); },
    }))) as typeof fetch;
    const stalled = await probeEndpoint({ ...target, realAction: { ...target.realAction!, timeoutMs: 100 } });
    assert.deepEqual([stalled.status, stalled.timedOut, stalled.error], ["unknown", true, slow.error]);
    globalThis.fetch = (async () => { throw new Error("refused"); }) as typeof fetch;
    assert.notEqual((await probeEndpoint(target)).timedOut, true);
    globalThis.fetch = (async () => new Response("", { status: 530 })) as typeof fetch;
    assert.notEqual((await probeEndpoint(target)).timedOut, true);
    assert.match(slow.error ?? "", /timed out/);
  });

  it("a slow PC search alone is not the PC being off", () => {
    const sample = (target: string) => ({ target, ok: false, code: 0 });
    assert.deepEqual(pcLinkDown([sample("clinical-rag-search"), sample("clinical-rag-tools")]), []);
    assert.deepEqual(pcLinkDown([sample("clinical-rag-search"), sample("mail-mcp")]), []);
    assert.deepEqual(
      pcLinkDown([sample("clinical-rag"), sample("clinical-rag-search"), sample("mail-mcp")]),
      ["clinical-rag", "clinical-rag-search", "mail-mcp"],
    );
  });
});
