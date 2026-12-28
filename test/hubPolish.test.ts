import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HUB_CSS, HUB_JS, HUB_LOGIC_JS } from "../src/hubPage.ts";
import { renderHubHtml } from "../src/hub.ts";

type Logic = {
  STALE_MIN: number;
  ageOf: (iso: string, ref: number) => number;
  isStaleAge: (age: number, elapsed: number, status: string) => boolean;
  sevRank: (s: string) => number;
  normalizeSummary: (d: unknown) => { tiles: Record<string, any>; missing: string[]; problems: string[] };
  summarySentence: (o: Record<string, unknown>) => string;
};
const L = new Function(`${HUB_LOGIC_JS}; return {STALE_MIN,ageOf,isStaleAge,sevRank,normalizeSummary,summarySentence};`)() as Logic;

describe("hub polish: staleness", () => {
  it("is stale after 15 minutes, counting time since the last fetch", () => {
    assert.equal(L.isStaleAge(0, 0, "ok"), false);
    assert.equal(L.isStaleAge(10, 5, "ok"), false);
    assert.equal(L.isStaleAge(10, 6, "ok"), true);
    assert.equal(L.isStaleAge(9999, 0, "ok"), true);
  });
  it("never greys out not-connected (off) items, and always greys server-stale ones", () => {
    assert.equal(L.isStaleAge(9999, 0, "off"), false);
    assert.equal(L.isStaleAge(0, 0, "stale"), true);
  });
  it("turns bad timestamps into the no-data age", () => {
    assert.equal(L.ageOf("nonsense", Date.now()), 9999);
    assert.equal(L.ageOf(new Date(Date.now() - 3 * 60000).toISOString(), Date.now()), 3);
  });
  it("orders problems first", () => {
    const order = ["ok", "stale", "bad", "warn", "off"].sort((a, b) => L.sevRank(a) - L.sevRank(b));
    assert.deepEqual(order, ["bad", "warn", "stale", "off", "ok"]);
  });
});

describe("hub polish: summary sentence", () => {
  it("says all good, singular and plural problems", () => {
    assert.match(L.summarySentence({ loaded: true, problems: 0, total: 7 }), /^All good: 7 systems checked\.$/);
    assert.equal(L.summarySentence({ loaded: true, problems: 1, total: 7 }), "1 problem needs a look.");
    assert.equal(L.summarySentence({ loaded: true, problems: 3, total: 7 }), "3 problems need a look.");
  });
  it("shows unavailable when nothing ever loaded, and notes a failed refresh over old data", () => {
    assert.match(L.summarySentence({ loaded: false, error: "HTTP 503" }), /unavailable/i);
    assert.equal(L.summarySentence({ loaded: false }), "Loading status…");
    assert.match(L.summarySentence({ loaded: true, problems: 0, total: 2, error: "x", lastMin: 4 }), /Last refresh failed.*4 min ago/);
  });
});

describe("hub polish: partial and error summaries", () => {
  it("fills missing tiles with an unavailable placeholder instead of throwing", () => {
    const n = L.normalizeSummary({ generated_at: "2026-12-19T00:00:00Z", tiles: { estop: { ok: true, as_of: "x", stopped: false } } });
    assert.ok(n.missing.includes("agents") && n.missing.includes("backups"));
    assert.equal(n.tiles.estop.missing, undefined);
    assert.equal(n.tiles.agents.ok, false);
    assert.deepEqual(n.tiles.agents.items, []);
    assert.deepEqual(n.tiles.paperclip.by_status, {});
  });
  it("copes with garbage and rule items lacking arrays", () => {
    assert.equal(L.normalizeSummary(null).missing.length, 8);
    const n = L.normalizeSummary({ tiles: { rules: { items: [{ agent: "a", state: "drift" }] } } });
    assert.deepEqual(n.tiles.rules.items[0].drift, []);
  });
});

describe("hub polish: page wiring", () => {
  it("parses and pauses auto refresh while hidden, with a timeout and no overlapping fetch", () => {
    assert.doesNotThrow(() => new Function(HUB_JS));
    assert.match(HUB_JS, /document\.hidden/);
    assert.match(HUB_JS, /visibilitychange/);
    assert.match(HUB_JS, /AbortController/);
    assert.match(HUB_JS, /if\(BUSY\)return/);
  });
  it("uses no external fonts, keeps reduced motion and a skip link plus live region", async () => {
    const html = await renderHubHtml("n0nce", { ok: true, via: "access", user: "a@b.c" }).text();
    assert.doesNotMatch(html, /fonts\.(googleapis|gstatic)/);
    assert.doesNotMatch(HUB_CSS, /Geist|@import|url\(/);
    assert.match(html, /class="skip"/);
    assert.match(html, /id="live"[^>]*aria-live="polite"/);
    assert.match(HUB_CSS, /prefers-reduced-motion:reduce/);
  });
  it("keeps the strict CSP and a single nonce'd script", () => {
    const res = renderHubHtml("n0nce", { ok: true, via: "access", user: "a@b.c" });
    const csp = res.headers.get("content-security-policy") ?? "";
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /script-src 'nonce-n0nce'/);
    assert.ok(!/unsafe-/.test(csp));
  });
  it("has no innerHTML for data (only the static icon and ring markup)", () => {
    assert.equal((HUB_JS.match(/innerHTML/g) ?? []).length, 2);
  });
});

describe("refresh countdown", () => {
  it("counts from the last attempt, so a failed refresh retries once a minute, not every second", () => {
    assert.match(HUB_JS, /BUSY=true;Ttry=Date\.now\(\)/);
    assert.match(HUB_JS, /Q\.refresh_s-Math\.floor\(\(Date\.now\(\)-Ttry\)/);
    assert.doesNotMatch(HUB_JS, /Q\.refresh_s-Math\.floor\(\(Date\.now\(\)-Tref\)/);
  });
});

describe("hub host auth (own Access app)", () => {
  it("refuses Bearer and bad or missing assertion when HUB_ACCESS_AUD is set", async () => {
    const { verifyHubAuth } = await import("../src/dashboard.ts");
    const env = { ACCESS_TEAM_DOMAIN: "example.cloudflareaccess.com", HUB_ACCESS_AUD: "hub-aud", EDGE_HUB_TOKEN: "tok" } as any;
    for (const headers of [{ authorization: "Bearer tok" }, {}, { "cf-access-jwt-assertion": "a.b.c" }]) {
      const r = await verifyHubAuth(new Request("https://hub.joshsimpson.me/", { headers }), env);
      assert.ok(r instanceof Response);
      assert.equal((r as Response).status, 401);
    }
  });
  it("fails closed (401) for Bearer and unauthenticated requests when HUB_ACCESS_AUD is unset or blank", async () => {
    const { verifyHubAuth } = await import("../src/dashboard.ts");
    for (const hubAud of [undefined, "   "]) {
      const env = { ACCESS_TEAM_DOMAIN: "example.cloudflareaccess.com", HUB_ACCESS_AUD: hubAud, EDGE_HUB_TOKEN: "tok" } as any;
      for (const headers of [{ authorization: "Bearer tok" }, {}, { "cf-access-jwt-assertion": "a.b.c" }]) {
        const r = await verifyHubAuth(new Request("https://hub.joshsimpson.me/", { headers }), env);
        assert.ok(r instanceof Response);
        assert.equal((r as Response).status, 401);
      }
    }
  });
});

describe("JOSA-978 dashboard rendering", () => {
  class Element {
    nodeType = 1;
    className = "";
    textContent = "";
    children: Array<Element | string> = [];
    attrs: Record<string, string> = {};
    append(...children: Array<Element | string>) { this.children.push(...children); }
    setAttribute(key: string, value: string) { this.attrs[key] = value; }
    hidden = false;
    replaceChildren(...children: Array<Element | string>) { this.children = children; }
    querySelector(selector: string) {
      const attribute = selector.slice(1, -1);
      return elements(this).find(e => Object.hasOwn(e.attrs, attribute));
    }
    removeAttribute(key: string) { delete this.attrs[key]; }
    focus() {}
    addEventListener() {}
    get style() { return {}; }
  }
  const overlay = new Element();
  const drawer = new Element();
  const document = {
    querySelector: () => overlay,
    createElement: () => new Element(),
    createTextNode: (text: string) => text,
  };
  const now = Date.parse("2026-12-19T20:30:00Z");
  class Clock extends Date { static now() { return now + 60 * 60_000; } }
  let elapsed = 0;
  const ui = new Function("document", "Date", "performance", "drawer", "return " + HUB_JS.split("/* ===== events ===== */")[0].replace("dlg=ov.querySelector('.dlg')", "dlg=drawer") +
    "return {load:data=>{D=build(data)},build3,agents,conns,tasks,money,talk,refreshTalk,rules,review,estateInventory,hm,perthStamp,sg,openD,openEmerg,refreshHeartbeatView};})();")(document, Clock, { now: () => elapsed }, drawer);
  const elements = (node: Element | string): Element[] =>
    typeof node === "string" ? [] : [node, ...node.children.flatMap(elements)];
  const contents = (node: Element | string): string =>
    typeof node === "string" ? node : node.textContent + node.children.map(contents).join("");
  const badge = (item: Element) => elements(item).find(e => e.className.startsWith("sg "))!;
  const text = (item: Element) => item.children.filter(c => typeof c === "string").join("");

  it("renders the Paperclip rejection in red even when cached data is old or missing", async (t) => {
    const old = now - 60 * 60_000;
    const reason = "Paperclip key rejected";
    ui.load({
      generated_at: new Date(now).toISOString(),
      tiles: { paperclip: { ok: false, as_of: new Date(old).toISOString(), error: reason, error_code: "paperclip_key_rejected", by_status: { todo: 2 } } },
      money: { built_at: old, spend: { connected: true, as_of: old, last_error: { reason, at: now } }, agents: { connected: false, reason } },
    });
    t.mock.method(globalThis, "fetch", async () => Response.json({ error: "paperclip_key_rejected" }, { status: 503 }));
    await ui.refreshTalk();
    const cards = [...ui.tasks(), ...ui.money(), ...ui.talk()].flatMap(elements).filter(e => e.className.includes("paperclip-rejected"));
    assert.equal(cards.length, 4);
    for (const card of cards) {
      assert.equal(badge(card).className, "sg bad");
      assert.equal(text(badge(card)), reason);
      assert.doesNotMatch(card.className, /\bstale\b/);
    }
  });

  it("parses the rules page and renders an absent check-in as grey Unknown", () => {
    assert.doesNotThrow(() => new Function(HUB_JS));
    const asOf = new Date(now).toISOString();
    ui.load({ generated_at: asOf, tiles: { rules: {
      as_of: asOf,
      families: [{ family: "core/", files: [{ path: "core/main.md", hash: "aaaaaaa" }] }],
      family_agents: [
        { agent: "codex", as_of: asOf, states: ["differ"] },
        { agent: "codex-cloud", as_of: null, states: ["unknown"] },
      ],
    } } });
    const [source, matrix] = ui.rules();
    assert.match(contents(source), /core\/main\.md aaaaaaa/);
    assert.match(contents(source), /As of .* AWST/);
    const cells = elements(matrix).filter(e => e.attrs["data-l"] === "core/");
    assert.deepEqual(cells.map(cell => [contents(cell), badge(cell).className]), [
      ["Differs", "sg warn"], ["Unknown", "sg off"],
    ]);
    assert.match(contents(matrix), /Codex CloudNo check-inUnknown/);
  });

  it("renders stale, missing and newly expired heartbeats in red, while respecting a longer window", () => {
    const lastSeen = new Date(now - 30 * 60_000).toISOString();
    ui.load({ generated_at: new Date(now).toISOString(), tiles: {
      agents: { items: [
        { agent: "hermes-cloud", kind: "agent", observed: "stale", last_seen_at: lastSeen, heartbeat_expires_at: now - 1 },
        { agent: "openclaw-local", kind: "agent", observed: "ok", last_seen_at: lastSeen, heartbeat_expires_at: now },
        { agent: "nightly.sync", kind: "timer", observed: "ok", last_seen_at: lastSeen, heartbeat_expires_at: now + 30_000 },
        { agent: "nightly_sync", kind: "timer", observed: "ok", last_seen_at: lastSeen, heartbeat_expires_at: now - 1 },
      ] },
      connections: { items: [{ name: "paperclip-hub", source: "monitor", via: "edge monitor", status: "stale", as_of: null, heartbeat_expires_at: null }] },
    } });
    const items = [...ui.agents(), ...ui.conns()].flatMap(elements).filter(e => e.attrs["data-d"]);
    for (const [id, name] of [["agent-hermes-cloud", "Hermes Cloud"], ["agent-nightly_sync", "Nightly Sync"], ["cn-monitor-paperclip-hub", "Paperclip task board"]]) {
      const item = items.find(e => e.attrs["data-d"] === id)!;
      assert.match(contents(item), new RegExp(name));
      assert.match(contents(item), /no recent heartbeat/i);
      assert.equal(badge(item).className, "sg bad");
      assert.equal(text(badge(item)), "waiting on an agent");
      assert.doesNotMatch(item.className, /stale/);
    }
    const fresh = items.find(e => e.attrs["data-d"] === "agent-openclaw-local")!;
    assert.equal(badge(fresh).className, "sg ok");
    assert.match(contents(fresh), /OpenClaw Local/);
    assert.doesNotMatch(contents(fresh), /Agent · Agent/);
    const sameLabel = items.find(e => e.attrs["data-d"] === "agent-nightly.sync")!;
    assert.equal(badge(sameLabel).className, "sg ok");
    ui.openD("agent-openclaw-local");
    assert.equal(badge(drawer).className, "sg ok");
    elapsed += 1;
    const expired = ui.agents().flatMap(elements).find((e: Element) => e.attrs["data-d"] === "agent-openclaw-local")!;
    assert.equal(badge(expired).className, "sg bad");
    ui.refreshHeartbeatView();
    assert.equal(badge(drawer).className, "sg bad");
    assert.match(contents(drawer), /Fault: no recent heartbeat/);
    assert.match(contents(drawer), /Check the host and the latest check-in note/);
  });

  it("keeps a connection drawer bound to its source across refreshes", () => {
    const checkin = { name: "paperclip-hub", source: "checkin", via: "edge monitor", status: "ok", as_of: new Date(now).toISOString(), heartbeat_expires_at: now + 1000 };
    const monitor = { ...checkin, source: "monitor", status: "stale" };
    const load = (items: object[]) => ui.load({ generated_at: new Date(now).toISOString(), tiles: { connections: { items } } });
    load([monitor, checkin]);
    ui.openD("cn-checkin-paperclip-hub");
    assert.equal(badge(drawer).className, "sg ok");
    load([{ ...checkin, name: "another-service" }, monitor, { ...checkin, status: "stale" }]);
    ui.refreshHeartbeatView();
    assert.equal(badge(drawer).className, "sg bad");
    load([monitor]);
    ui.refreshHeartbeatView();
    assert.match(contents(drawer), /Fault: no heartbeat data/);
  });

  it("uses the live heartbeat badge and readable names in the estate registry", () => {
    ui.load({ generated_at: new Date(now).toISOString(), registry: {
      agents: [{ id: "openclaw-cloud", name: "openclaw-cloud" }],
      connections: [{ id: "paperclip-hub", name: "paperclip-hub" }],
      servers: [{ id: "openclaw-cloud", name: "OpenClaw Cloud host" }],
    }, tiles: {
      agents: { items: [{ agent: "openclaw-cloud", observed: "stale" }] },
      connections: { items: [{ name: "paperclip-hub", source: "monitor", status: "stale" }] },
    } });
    const rows = ui.estateInventory().flatMap(elements).filter((e: Element) => e.className.startsWith("sg "));
    assert.equal(rows.length, 3);
    assert.ok(rows.every((e: Element) => e.className === "sg bad" && text(e) === "waiting on an agent"));
    assert.match(ui.estateInventory().map(contents).join(" "), /OpenClaw Cloud.*Paperclip task board/);
  });

  it("uses registry sign-ins in Connections and shows the placeholder when they are unavailable", () => {
    const generated_at = new Date(now).toISOString();
    ui.load({ generated_at });
    assert.match(ui.conns().map(contents).join(" "), /Sign-in methods.*Not connected yet/);

    ui.load({ generated_at, registry: {
      connections: [{ id: "example", name: "Example connection", signInMethod: "OAuth" }],
      servers: [{ id: "example-mcp", name: "Example MCP server" }],
      "browser-routes": [{ id: "example-browser", name: "Example browser route", testCadence: "daily", lastTest: "unknown" }],
    } });
    const view = ui.conns().map(contents).join(" ");
    assert.match(view, /Example connection · OAuth sign-in, expiry unknown/);
    assert.match(view, /Example MCP server/);
    assert.match(view, /Example browser route · daily test/);
    assert.doesNotMatch(view, /Not connected yet/);
  });

  it("keeps pending prompts, opens Stoicable Drive, and shows the emergency card in the drawer", () => {
    const as_of = new Date(now).toISOString();
    ui.load({ generated_at: as_of });
    ui.build3({ review: { as_of, headline: "ok", lines: [] }, not_connected: { shift_mode: { will_show: "Shift filtering" } } });
    const review = ui.review().map(contents).join(" ");
    assert.match(review, /Pending prompts/);
    assert.doesNotMatch(review, /shift/i);

    ui.openD("drive");
    const drive = elements(drawer).find(e => e.attrs.href)?.attrs.href;
    assert.equal(drive, "https://drive.google.com/drive/my-drive?authuser=josh%40stoicable.com");

    ui.openEmerg();
    assert.match(contents(drawer), /Stop everything.*\/go in the hub.*Lost or stolen phone.*1Password/);
  });

  it("renders only the five allowed task words, including unknown and legacy source states", () => {
    ui.load({ generated_at: new Date(now).toISOString(), tiles: { paperclip: {
      ok: true, as_of: new Date(now).toISOString(),
      by_status: { todo: 3, blocked: 5, in_progress: 2, in_review: 1, done: 4, cancelled: 6, invented: 7 },
    } }, needs_you: { items: [], total: 0, hidden: 0, waiting: { known: true, count: 2, ids: ["JOSA-1", "JOSA-2"] } } });
    const labels = ui.tasks().flatMap(elements).filter((e: Element) => e.attrs["data-d"]?.startsWith("pc-")).map((e: Element) => {
      assert.equal(elements(e).filter(child => child.className.startsWith("sg ")).length, 1);
      return text(badge(e));
    });
    assert.deepEqual(labels.sort(), ["working", "waiting on you", "waiting on an agent", "done", "dropped"].sort());
    assert.equal(text(ui.sg("ok", "anything")), "waiting on an agent");
    assert.equal(text(ui.sg("ok", "constructor")), "waiting on an agent");
  });

  it("formats a UTC timestamp across midnight in Perth", () => {
    const instant = "2026-12-19T20:30:00Z";
    assert.equal(ui.hm(instant), "04:30 AWST");
    assert.equal(ui.perthStamp(instant), "20 Dec 2026 04:30 AWST");
  });
});
