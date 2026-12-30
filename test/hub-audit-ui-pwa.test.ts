import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { HUB_CSS, HUB_JS } from "../src/hubPage.ts";
import { HUB_OFFLINE_HTML, HUB_SW_JS, HUB_SW_SHELL, HUB_SW_VERSION, servePwaAsset, OFFLINE_CSP, OFFLINE_STYLE_SHA256 } from "../src/hubPwa.ts";
import { renderAlertsPage } from "../src/hubAlerts.ts";

describe("hub audit UI, PWA, alerts, docs, and PowerShell fixes", () => {
  it("HUB_JS parses cleanly and defines P.alert and NC.agent_cost", () => {
    assert.doesNotThrow(() => new Function(HUB_JS));
    assert.match(HUB_JS, /const P=\{alert:'<path d=/);
    assert.match(HUB_JS, /L=\{pc:\['Paperclip','https:\/\/paperclip\.joshsimpson\.me\/'\]/);
    assert.match(HUB_JS, /\['agent_cost','Tokens and cost per agent'/);
    assert.match(HUB_JS, /return ncWhy\('agent_cost','Tokens and cost per agent'/);
    assert.doesNotMatch(HUB_JS, /ncWhy\('subs','Tokens and cost per agent'/);
  });

  it("registers decision items beyond the 24-item cap and falls back safely in decide()", () => {
    assert.match(HUB_JS, /arr\(d\.decisions&&d\.decisions\.items\)\.forEach/);
    assert.match(HUB_JS, /const canOpen=!!\(i&&i\.id&&R\[i\.id\]\)/);
    assert.match(HUB_JS, /h\('div',\{c:'row nr'\},\.\.\.kids\)/);
  });

  it("aligns chrome() badge count with sumInfo() via backupWarn()", () => {
    assert.match(HUB_JS, /function backupWarn\(\)/);
    const matches = HUB_JS.match(/summaryProblemCount\(needsList\(\)\.length,D\.switchboard_watchdog\)\+Number\(!!backupWarn(ing)?\(\)\)/g) ?? [];
    assert.equal(matches.length, 1);
    assert.match(HUB_JS, /const n=D\?summaryProblemCount\(needsList\(\)\.length,D\.switchboard_watchdog\)\+Number\(!!backupWarn\(\)\):0/);
    assert.match(HUB_JS, /const backupWarning=backupWarn\(\);\s*const n=D\?summaryProblemCount\(needsList\(\)\.length,D\.switchboard_watchdog\)\+Number\(!!backupWarning\):0/);
  });

  it("hardens talk() links, timestamps, mobile ergonomics, modal Tab trap, focus, and deferred refreshes", () => {
    assert.match(HUB_JS, /href:'https:\/\/paperclip\.joshsimpson\.me\/JOSA\/issues\/'\+c\.issue,target:'_blank',rel:'noopener noreferrer',style:'display:inline-flex;align-items:center;min-height:44px'/);
    assert.match(HUB_JS, /perthStamp\(c\.createdAt\)/);
    assert.doesNotMatch(HUB_JS, /new Date\(c\.createdAt\)\.toLocaleString\(\)/);
    assert.match(HUB_CSS, /#view\{padding:12px 12px calc\(96px \+ env\(safe-area-inset-bottom\)\)/);
    assert.match(HUB_CSS, /details>summary\{[^}]*min-height:44px/);
    assert.match(HUB_JS, /a\[href\],button:not\(\[disabled\]\),input:not\(\[disabled\]\),select:not\(\[disabled\]\),textarea:not\(\[disabled\]\),\[tabindex="0"\]/);
    assert.match(HUB_JS, /function stopAll\(\)[\s\S]*?n\.focus\(\)[\s\S]*?idle\(true\)[\s\S]*?msg\.focus\(\)/);
    assert.match(HUB_JS, /function closeOv\(pop\)\{if\(ov\.hidden\)return;searchCtrl\?\.abort\(\);searchCtrl=null;/);
    assert.match(HUB_JS, /refreshLedger\(\)[\s\S]*?if\(ov\.hidden\)render\(\);else refreshUnderOverlay=true/);
    assert.match(HUB_JS, /refreshTalk\(\)[\s\S]*?if\(ov\.hidden\)render\(\);else refreshUnderOverlay=true/);
    assert.match(HUB_JS, /async function refreshCatalogue\(force\)\{\s*if\(!force&&Date\.now\(\)-catalogueFetched<6e4\)return;[\s\S]*?if\(ov\.hidden\)render\(\);else refreshUnderOverlay=true/);
    assert.match(HUB_JS, /if\(D\.rf!=null\)return refresh\(true\)/);
    assert.match(HUB_JS, /if\(py!=null&&pd>70&&!BUSY\)refresh\(true\)/);
  });

  it("HUB_SW_JS uses Promise.allSettled on install and serves strict CSP matching OFFLINE_CSS hash", async () => {
    const styleMatch = HUB_OFFLINE_HTML.match(/<style>([\s\S]*?)<\/style>/);
    assert.ok(styleMatch, "offline HTML contains inline style");
    const actualHash = createHash("sha256").update(styleMatch[1]).digest("base64");
    assert.equal(actualHash, OFFLINE_STYLE_SHA256);
    assert.ok(!/unsafe-inline/i.test(OFFLINE_CSP));
    assert.ok(OFFLINE_CSP.includes(`'sha256-${actualHash}'`));

    const added: string[] = [];
    const saved = new Map<string, Response>();
    const removed: string[] = [];
    const listeners: Record<string, Function> = {};
    const caches = {
      open: async () => ({
        put: async (u: string, res: Response) => {
          added.push(u);
          saved.set(u, res);
        },
        addAll: async () => { throw new Error("must not call addAll"); },
      }),
      match: async (req: Request, opts: { cacheName: string }) => opts.cacheName === HUB_SW_VERSION
        ? saved.get(new URL(req.url).pathname) : new Response("stale login"),
      keys: async () => ["hub-shell-v3", HUB_SW_VERSION, "unrelated"],
      delete: async (key: string) => removed.push(key),
    };
    const self = {
      addEventListener: (name: string, fn: Function) => { listeners[name] = fn; },
      location: { origin: "https://hub.joshsimpson.me" },
      skipWaiting() {},
      clients: { claim() {} },
    };
    const manifest = "/manifest.webmanifest";
    let signedIn = false;
    const fetchAsset = async (input: string | Request, opts?: RequestInit) => {
      if (typeof input !== "string" && input.mode === "navigate") throw new Error("offline");
      const path = typeof input === "string" ? input : new URL(input.url).pathname;
      if (typeof input === "string" && opts?.redirect !== "error") throw new Error("unexpected redirect policy");
      if (!signedIn && path === manifest) return new Response("login", { headers: { "content-type": "text/html" } });
      if (path === "/icon-512.png") throw new Error("blocked");
      if (path === "/icon-192.png") return new Response("login", { status: 403, headers: { "content-type": "image/png" } });
      return servePwaAsset(path, "hub.joshsimpson.me", "GET")!;
    };
    new Function("self", "caches", "fetch", HUB_SW_JS)(self, caches, fetchAsset);

    let waited: Promise<unknown> | null = null;
    listeners.install({ waitUntil: (p: Promise<unknown>) => { waited = p; } });
    assert.ok(waited);
    await waited;
    assert.deepEqual(added.sort(), HUB_SW_SHELL.filter((u) => ![manifest, "/icon-512.png", "/icon-192.png"].includes(u)).sort());
    listeners.activate({ waitUntil: (p: Promise<unknown>) => { waited = p; } });
    await waited;
    assert.deepEqual(removed, ["hub-shell-v3"]);
    signedIn = true;
    const recovered = await new Promise<Response>((respondWith) => {
      listeners.fetch({ request: new Request(self.location.origin + manifest), respondWith });
    });
    assert.equal((await recovered.json() as { start_url: string }).start_url, "/");
    assert.equal(saved.has(manifest), false);

    let offlineResp: Promise<Response> | null = null;
    listeners.fetch({
      request: { method: "GET", url: "https://hub.joshsimpson.me/", mode: "navigate" },
      respondWith: (p: Promise<Response>) => { offlineResp = p; },
    });
    assert.ok(offlineResp);
    const resp = await offlineResp;
    assert.equal(resp.status, 503);
    assert.equal(resp.headers.get("content-security-policy"), OFFLINE_CSP);
    assert.equal(resp.headers.get("x-content-type-options"), "nosniff");
    assert.equal(resp.headers.get("referrer-policy"), "no-referrer");
  });

  it("renderAlertsPage includes viewport-fit=cover, theme-color, color-scheme, manifest, safe-area padding, and 44px Back link", async () => {
    const resp = renderAlertsPage("testnonce");
    const html = await resp.text();
    assert.match(html, /viewport-fit=cover/);
    assert.match(html, /<meta name="color-scheme" content="light dark">/);
    assert.equal((html.match(/name="theme-color"/g) ?? []).length, 2);
    assert.ok(html.includes('<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials">'));
    assert.match(html, /overflow-x:hidden/);
    assert.match(html, /env\(safe-area-inset-top\)/);
    assert.match(html, /env\(safe-area-inset-bottom\)/);
    assert.match(html, /main>a\{display:inline-flex;align-items:center;min-height:44px\}/);
    assert.match(resp.headers.get("content-security-policy") ?? "", /manifest-src 'self'/);
  });

  it("updates proof-needs-you-parity default URL, HUB.md, and PowerShell scripts", () => {
    const parity = readFileSync("scripts/proof-needs-you-parity.mjs", "utf8");
    assert.match(parity, /env\.HUB_URL \|\| "https:\/\/edge\.joshsimpson\.me"/);
    assert.doesNotMatch(parity, /https:\/\/hub\.joshsimpson\.me/);

    const hubMd = readFileSync("HUB.md", "utf8");
    assert.match(hubMd, /"agent":"b8-gate-test","status":"retired","last_seen_at"/);
    assert.doesNotMatch(hubMd, /No cleanup route exists/);
    assert.match(hubMd, /\/icon-192\.png/);
    assert.match(hubMd, /\/icon-512\.png/);
    assert.match(hubMd, /\/icon-maskable-512\.png/);
    assert.match(hubMd, /\/hub-api\/action/);
    assert.match(hubMd, /\/alerts/);
    assert.doesNotMatch(hubMd, /no action buttons/);

    const edgeHubPs1 = readFileSync("edge-hub.ps1", "utf8");
    assert.match(edgeHubPs1, /TimeoutSec = 30/);
    assert.match(edgeHubPs1, /Scheme -ne 'https'/);

    const edgeBackupPs1 = readFileSync("edge-backup.ps1", "utf8");
    assert.match(edgeBackupPs1, /Scheme -ne 'https'/);
    assert.equal((edgeBackupPs1.match(/-TimeoutSec 30/g) ?? []).length, 3);
    assert.match(edgeBackupPs1, /if \(\$fileCount -lt 4\)/);

    const wirePs1 = readFileSync("wire-local-mcp.ps1", "utf8");
    assert.match(wirePs1, /\$block\.Replace\('\$', '\$\$'\)/);
    assert.match(wirePs1, /default_tools_approval_mode = "approve"/);
  });
});
