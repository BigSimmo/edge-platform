import assert from "node:assert/strict";
import { afterEach, it } from "node:test";
import { runBrowserAction } from "../src/browser.ts";
import { assertSafePublicUrl, assertSafeReadUrl, validateWorkflowPayload } from "../src/security.ts";
import type { Env } from "../src/types.ts";

const PUBLIC = [
  "https://www.health.wa.gov.au/", "https://ww2.health.wa.gov.au/Articles/A_E/Example", "  https://WWW.Health.WA.gov.au/a?b=c#d ",
  "https://ww2.health.wa.gov.au:443/x",
];
const BLOCKED = [
  "http://www.health.wa.gov.au/", "http://ww2.health.wa.gov.au/", "https://health.wa.gov.au/", "https://www.health.wa.gov.au./",
  "https://healthpoint.hdwa.health.wa.gov.au/", "https://intranet.health.wa.gov.au/", "https://www2.health.wa.gov.au/",
  "https://ww3.health.wa.gov.au/", "https://x.www.health.wa.gov.au/", "https://www.health.wa.gov.au:8443/",
  "https://user:pw@www.health.wa.gov.au/", "https://www.health.wa.gov.au@intranet.health.wa.gov.au/",
  "https://www.health.wa.gov.au%2eintranet.health.wa.gov.au/", "https://intranet.health.wa.gov.au\\@www.health.wa.gov.au/",
  "ftp://www.health.wa.gov.au/", "file:///etc/passwd", "https://10.0.0.5/", "https://localhost/", "https://[::1]/", "https://169.254.169.254/",
  "https://pc.example.ts.net/", "javascript:alert(1)", "",
];

it("allows only the two public WA Health sites over https, and only for reading", () => {
  for (const url of PUBLIC) {
    assert.doesNotThrow(() => assertSafeReadUrl(url), url);
    assert.throws(() => assertSafePublicUrl(url), /Blocked destination host/, url);
  }
  for (const url of BLOCKED) assert.throws(() => assertSafeReadUrl(url), undefined, url);
  assert.doesNotThrow(() => assertSafeReadUrl("https://example.com/"));
  // A look-alike name is some other public site, never one of these two.
  assert.notEqual(assertSafeReadUrl("https://www.he\u0430lth.wa.gov.au/").hostname, "www.health.wa.gov.au");
  assert.doesNotThrow(() => validateWorkflowPayload({ kind: "url-research", urls: [PUBLIC[1]] }));
  assert.throws(() => validateWorkflowPayload({ kind: "url-research", urls: ["https://intranet.health.wa.gov.au/"] }));
});

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

async function render(url: string, redirects: Record<string, string>) {
  const fetched: string[] = [];
  const rendered: Record<string, unknown>[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(init?.method, "GET");
    assert.equal(init?.redirect, "manual");
    fetched.push(String(input));
    const to = redirects[String(input)];
    return to === undefined ? new Response("page") : new Response(null, { status: 302, headers: { location: to } });
  }) as typeof fetch;
  const env = { BROWSER: { quickAction: async (_a: string, payload: Record<string, unknown>) => { rendered.push(payload); return Response.json({ result: "text" }); } } } as unknown as Env;
  const res = await runBrowserAction(env, "markdown", url);
  return { status: res.status, body: await res.text(), fetched, rendered };
}

it("follows and re-checks WA Health redirects before the browser opens the page", async () => {
  const ok = await render("https://www.health.wa.gov.au/a", { "https://www.health.wa.gov.au/a": "https://ww2.health.wa.gov.au/b", "https://ww2.health.wa.gov.au/b": "/c" });
  assert.equal(ok.status, 200);
  assert.equal(ok.rendered[0].url, "https://ww2.health.wa.gov.au/c");
  assert.equal(ok.rendered[0].setJavaScriptEnabled, false);
  for (const to of ["https://intranet.health.wa.gov.au/", "http://ww2.health.wa.gov.au/", "//healthpoint.hdwa.health.wa.gov.au/x", "http://10.1.2.3/", "http://169.254.169.254/latest/"]) {
    const bad = await render("https://www.health.wa.gov.au/a", { "https://www.health.wa.gov.au/a": to });
    assert.equal(bad.status, 502, to);
    assert.equal(bad.rendered.length, 0, to);
    assert.equal(bad.fetched.length, 1, to);
  }
  const loop = await render("https://www.health.wa.gov.au/a", { "https://www.health.wa.gov.au/a": "/a" });
  assert.equal(loop.status, 502);
  assert.match(loop.body, /Too many redirects/);
});

it("tells the browser to refuse every other health.wa.gov.au address", async () => {
  const { rendered } = await render("https://ww2.health.wa.gov.au/x", {});
  const refuse = new RegExp((rendered[0].rejectRequestPattern as string[])[0]);
  for (const url of BLOCKED.filter((u) => u.includes("health.wa.gov.au") && !/[%\\]|:8443|user:pw/.test(u))) assert.match(url, refuse, url);
  for (const url of ["https://ww2.health.wa.gov.au/x.css", "https://www.health.wa.gov.au/", "https://fonts.example.com/health.wa.gov.au/x", "https://health.wa.gov.au.example.com/"]) {
    assert.doesNotMatch(url, refuse, url);
  }
});

it("leaves every other site's handling as it was", async () => {
  const { rendered, fetched } = await render("https://example.com/", {});
  assert.deepEqual(rendered, [{ url: "https://example.com/" }]);
  assert.deepEqual(fetched, []);
});
