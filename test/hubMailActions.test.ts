/** Made-up data only. */
import { after, before, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { handleHubMailAction, MAIL_ACTION_PATH } from "../src/hubMailActions.ts";
import { handleHubLiveRead, MAIL_ACTIONS_SWITCH_KEY, MAIL_PATH, MAIL_SWITCH_KEY } from "../src/hubLiveReads.ts";
import { HUB_MAIL_ACTIONS_JS } from "../src/hubMailActionsPage.ts";
import { HUB_JS } from "../src/hubPage.ts";
import { hubHostRouteAllowed } from "../src/hub.ts";
import type { Env } from "../src/types.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const enc = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
function jwt() {
  const body = `${enc({ alg: "RS256", kid: "mail-fixture" })}.${enc({ aud: "hub-aud", email: "owner@example.test", iss: "https://mail-fixture.cloudflareaccess.com", exp: Math.floor(Date.now() / 1000) + 3600 })}`;
  return `${body}.${sign("sha256", Buffer.from(body), privateKey).toString("base64url")}`;
}

const realFetch = globalThis.fetch;
before(() => {
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "mail-fixture", alg: "RS256", use: "sig" };
  globalThis.fetch = (async () => Response.json({ keys: [jwk] })) as typeof fetch;
});
after(() => { globalThis.fetch = realFetch; });

const ON = { [MAIL_SWITCH_KEY]: "on", [MAIL_ACTIONS_SWITCH_KEY]: "on" };
function setup(values: Record<string, string> = ON, reply: () => unknown = () => ({ ok: true, id: "graph:m2", undo: "v1:aa:bb" })) {
  const asked: unknown[] = [];
  const store = new Map(Object.entries(values));
  const env = {
    OAUTH_KV: { get: async (k: string) => store.get(k) ?? null, put: async () => {} },
    HUB_STATE: { idFromName: () => "x", get: () => ({ recentStop: async () => null }) },
    ACCESS_TEAM_DOMAIN: "mail-fixture.cloudflareaccess.com", HUB_ACCESS_AUD: "hub-aud", ACCESS_AUD: "dash-aud",
    GATEWAY_READS: {
      mailAction: async (args: unknown) => { asked.push(args); return reply(); },
      mail: async () => ({ accounts: { personal: { state: "ok" } }, workMailExcluded: true, flagged: [], unread: [], waiting: [], drafts: [] }),
    },
  } as unknown as Env;
  return { env, asked };
}

const OK = { action: "done", account: "personal", id: "graph:m1" };
async function post(env: Env, body: unknown = OK, headers: Record<string, string> = {}, limitMs?: number) {
  const res = await handleHubMailAction(new Request("https://hub.joshsimpson.me" + MAIL_ACTION_PATH, {
    method: "POST", body: JSON.stringify(body),
    headers: { "cf-access-jwt-assertion": jwt(), "content-type": "application/json", "x-hub-action": "1", origin: "https://hub.joshsimpson.me", ...headers },
  }), env, limitMs);
  return { status: res.status, body: await res.json() as any };
}

describe("hub mail actions", () => {
  it("is a POST-only hub route", () => {
    assert.equal(hubHostRouteAllowed("POST", MAIL_ACTION_PATH), true);
    assert.equal(hubHostRouteAllowed("GET", MAIL_ACTION_PATH), false);
  });

  it("passes each action, and undo with its token, to the gateway", async () => {
    for (const [account, id] of [["personal", "graph:m1"], ["stoicable", "gmail:m1"], ["examined_learning", "gmail:m1"]]) {
      const next = id.replace("1", "2");
      const { env, asked } = setup(ON, () => ({ ok: true, id: next, undo: "v1:aa:bb", subject: "never passed on" }));
      for (const action of ["done", "archive", "flag"]) {
        const res = await post(env, { action, account, id, undo: "ignored" });
        assert.deepEqual([res.status, res.body], [200, { ok: true, id: next, undo: "v1:aa:bb" }]);
        assert.deepEqual(asked.at(-1), { action, account, id });
      }
      await post(env, { action: "undo", account, id: next, undo: "v1:aa:bb" });
      assert.deepEqual(asked.at(-1), { action: "undo", account, id: next, undo: "v1:aa:bb" });
    }
  });

  it("refuses work mail, closed mailboxes and bad ids before the gateway", async () => {
    const { env, asked } = setup();
    for (const bad of [
      { account: "wa_health" }, { account: "psychexplained" }, { account: "__proto__" }, { id: "00000000AB12" }, { id: "gmail:m1" },
      { id: "graph:a b" }, { action: "delete" }, { action: "undo" }, { action: "undo", undo: "not-sealed" },
    ]) assert.equal((await post(env, { ...OK, ...bad })).status, 400);
    assert.equal(asked.length, 0);
  });

  it("refuses signed-out, cross-origin, header-less and switched-off requests", async () => {
    const { env, asked } = setup();
    assert.equal((await post(env, OK, { "cf-access-jwt-assertion": "" })).status, 401);
    assert.equal((await post(env, OK, { origin: "https://elsewhere.example" })).status, 403);
    assert.equal((await post(env, OK, { "sec-fetch-site": "cross-site" })).status, 403);
    assert.equal((await post(env, OK, { "x-hub-action": "" })).status, 403);
    assert.equal((await post(env, OK, { "content-type": "text/plain" })).status, 415);
    assert.equal(asked.length, 0);
    for (const values of [{}, { [MAIL_SWITCH_KEY]: "on" }, { [MAIL_ACTIONS_SWITCH_KEY]: "on" }, { ...ON, [MAIL_ACTIONS_SWITCH_KEY]: "true" }]) {
      const off = setup(values);
      assert.deepEqual((await post(off.env)).body, { ok: false, error: "mail_actions_disabled" });
      assert.equal(off.asked.length, 0);
    }
  });

  it("refuses under the emergency stop", async () => {
    const { env, asked } = setup({ ...ON, "estop:global": JSON.stringify({ stopped: true, reason: "test", actor: "test", timestamp: new Date().toISOString() }) });
    const res = await post(env);
    assert.deepEqual([res.status, res.body], [423, { ok: false, error: "stopped" }]);
    assert.equal(asked.length, 0);
  });

  it("calls a lost, late or unreadable answer unknown, once, with no undo", async () => {
    for (const reply of [() => { throw new Error("lost"); }, () => new Promise(() => {}), () => "nonsense", () => ({ ok: false, error: "outcome_unknown", id: "graph:m2", undo: "v1:aa:bb" })]) {
      const { env, asked } = setup(ON, reply);
      const res = await post(env, OK, {}, 50);
      assert.equal(res.status, 502);
      assert.equal(res.body.error, "outcome_unknown");
      assert.equal(res.body.undo, undefined);
      assert.equal(asked.length, 1);
    }
  });

  it("tells the page to show buttons only while the switch is on", async () => {
    for (const [values, shown] of [[ON, true], [{ [MAIL_SWITCH_KEY]: "on" }, undefined]] as const) {
      const res = await handleHubLiveRead(new Request("https://hub.joshsimpson.me" + MAIL_PATH, { headers: { "cf-access-jwt-assertion": jwt() } }), setup(values).env);
      assert.equal(((await res.json()) as any).actions, shown);
    }
  });
});

describe("hub mail action buttons", () => {
  class El {
    kids: any[] = []; textContent = ""; disabled = false; listeners: Record<string, () => unknown> = {};
    tag: string; props: any;
    constructor(tag: string, props: any, kids: any[]) { this.tag = tag; this.props = props; this.textContent = props.t ?? ""; this.kids = kids.flat().filter(Boolean); }
    addEventListener(name: string, fn: () => unknown) { this.listeners[name] = fn; }
    replaceChildren(...kids: any[]) { this.kids = kids; }
    all(): El[] { return [this, ...this.kids.flatMap((k) => (k instanceof El ? k.all() : []))]; }
    querySelectorAll() { return this.all().filter((e) => e.tag === "button"); }
  }
  const h = (tag: string, props: any, ...kids: any[]) => new El(tag, props, kids);
  function page(replies: any[]) {
    const sent: any[] = [];
    const fake = async (_: string, init: any) => { sent.push(JSON.parse(init.body)); const r = replies.shift(); if (!r) throw new Error("lost"); return { status: 200, json: async () => r }; };
    const box = new Function("h", "listOf", "personalStamp", "fetch", HUB_MAIL_ACTIONS_JS + "return mailActionBox()")(h, (a: El[]) => h("div", {}, a), () => "then", fake);
    const row = (account: string, id: string) => ({ account, id, subject: "Fixture", who: "Someone", at: "x" });
    box.show({ actions: true, state: "ok", unread: [row("personal", "graph:m1"), row("wa_health", "unread-0")], flagged: [row("personal", "graph:m1")] });
    const buttons = () => (box.el as El).querySelectorAll();
    const press = async (label: string) => { await buttons().find((b) => b.textContent === label)!.listeners.click(); };
    const words = () => (box.el as El).all().map((e) => e.textContent).join("|");
    return { box, sent, buttons, press, words };
  }

  it("is part of the page script, which parses", () => {
    assert.ok(HUB_JS.includes("function mailActionBox()"));
    new Function(HUB_JS);
  });

  it("acts once, offers Undo, and undoes by the new id on personal rows only", async () => {
    const p = page([{ ok: true, id: "graph:m2", undo: "v1:aa:bb" }, { ok: true, id: "graph:m3" }]);
    assert.deepEqual(p.buttons().map((b) => b.textContent), ["Done", "Archive", "Flag"]);
    assert.ok(p.buttons().every((b) => b.props.style.includes("min-height:48px")));
    await p.press("Done");
    assert.match(p.words(), /Done · /);
    assert.deepEqual(p.buttons().map((b) => b.textContent), ["Undo"]);
    await p.press("Undo");
    assert.deepEqual(p.sent, [{ action: "done", account: "personal", id: "graph:m1" }, { action: "undo", account: "personal", id: "graph:m2", undo: "v1:aa:bb" }]);
    assert.match(p.words(), /Undone\./);
  });

  it("says it is not sure and offers no retry", async () => {
    for (const reply of [null, { ok: false, error: "outcome_unknown" }]) {
      const p = page([reply]);
      await p.press("Archive");
      assert.match(p.words(), /Not sure it worked\. Check the mailbox\./);
      assert.equal(p.buttons().length, 0);
    }
  });

  it("keeps a changed or uncertain row, and its Undo, through a refresh", async () => {
    const row = (id: string) => ({ account: "personal", id, subject: "Fixture", who: "Someone", at: "x" });
    const p = page([{ ok: true, id: "graph:m2", undo: "v1:aa:bb" }, { ok: true, id: "graph:m3" }, null]);
    await p.press("Done");
    p.box.show({ actions: true, state: "ok", unread: [], flagged: [] });
    assert.deepEqual(p.buttons().map((b) => b.textContent), ["Undo"]);
    p.box.show({ actions: true, state: "ok", unread: [row("graph:m2")], flagged: [] });
    assert.deepEqual(p.buttons().map((b) => b.textContent), ["Undo"]);
    await p.press("Undo");
    p.box.show({ actions: true, state: "ok", unread: [row("graph:m3")], flagged: [] });
    assert.deepEqual(p.buttons().map((b) => b.textContent), ["Done", "Archive", "Flag"]);
    await p.press("Archive");
    p.box.show({ actions: true, state: "ok", unread: [row("graph:m3")], flagged: [] });
    assert.equal(p.buttons().length, 0);
    p.box.show(null);
    assert.equal(p.words().includes("Fixture"), false);
  });

  it("shows nothing while switched off", () => {
    const p = page([]);
    p.box.show({ state: "ok", unread: [], flagged: [] });
    assert.equal(p.buttons().length, 0);
  });
});
