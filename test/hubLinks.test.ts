import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HUB_JS } from "../src/hubPage.ts";
import { QUICK_LINKS } from "../src/hubLinks.ts";

describe("hub quick links", () => {
  it("only lists plain https links on josh's own Access-protected domains", () => {
    assert.ok(QUICK_LINKS.length >= 4);
    for (const [label, note, url] of QUICK_LINKS) {
      assert.ok(label && note);
      const u = new URL(url);
      assert.equal(u.protocol, "https:");
      assert.equal(u.search, "");
      assert.equal(u.username + u.password, "");
      assert.ok(u.hostname.endsWith(".joshsimpson.me") || u.hostname === "young-star-3948.cloudflareaccess.com", url);
      assert.ok(!/mcp/i.test(u.hostname), "no machine MCP endpoints: " + url);
    }
  });
  it("renders a Quick links card on Today that opens links safely in a new tab", () => {
    assert.match(HUB_JS, /const LINKS=\{"items":/);
    assert.match(HUB_JS, /\['s',linksCard\(\)\]/);
    assert.match(HUB_JS, /rel:'noopener noreferrer'\},h\('span',\{c:'rm'\},h\('b',\{t\}\)/);
  });
});

it("keeps personal app links alongside owner-only refresh controls", () => {
  const source = HUB_JS.split("const personalSources=")[1].split("const ncCard=")[0];
  for (const route of ["L.todo", "L.cal", "L.gmail", "outlook.live.com/calendar/", "icloud.com/calendar/", "outlook.live.com/mail/", "mail.hostinger.com/"]) {
    assert.ok(source.includes(route), route);
  }
  assert.match(HUB_JS, /'mail','Mail','Mail',L.gmail/);
  assert.match(HUB_JS, /Private summary/);
  assert.ok(HUB_JS.includes("href:url,target:'_blank',rel:'noopener noreferrer'"));
  new Function(HUB_JS);
});

it("does not present missing, partial or truncated personal feeds as zero", () => {
  const code = HUB_JS.slice(HUB_JS.indexOf("const personalStamp="), HUB_JS.indexOf("const personalControls="));
  const lines = new Function(code + "return personalLines;")();
  const read_at = "2026-12-27T17:00:00Z";
  for (const id of ["cal", "mail", "todoist"]) assert.doesNotMatch(lines(id, {}).join(" "), /[0-9]+ (events|unread)|Today 0/);
  const mail = (state: string, at: string | null) => lines("mail", {
    state, read_at: at, accounts: { personal: { state: "ok" }, wa_health: { state: "ok" } },
    unread: [{ account: "wa_health" }, { account: "personal" }],
  }).join(" ");
  assert.match(mail("ok", read_at), /Outlook · 1 unread listed/);
  assert.doesNotMatch(mail("ok", read_at), /WA Health|2 unread/);
  assert.match(mail("unavailable", null), /Outlook · Unavailable/);
  assert.doesNotMatch(mail("unavailable", null), /WA Health|\d+ unread/);
  const workLines = new Function(code + "return workMailLines;")();
  assert.deepEqual(workLines({ state: "pc_off" }), ["PC offline"]);
  assert.match(workLines({ state: "ok", read_at, flagged: [], unread: [{ subject: "Roster", at: read_at }] }).join(" "), /Unread · 1 listed.*Roster/);
  assert.match(workLines({ state: "ok", read_at, flagged: [], unread: [] })[0], /^Checked /);
  assert.doesNotMatch(workLines({ state: "ok", read_at, flagged: [], unread: [] }).join(" "), /Waiting|Drafts/);
  assert.doesNotMatch(workLines({ state: "ok", read_at, partial: true, flagged: [], unread: [] }).join(" "), /None listed/);
  const list = { state: "ok", read_at, items: [{ due: "2026-12-28", recurring: true, project: "Inbox" }, { due: "2026-12-27", project: "Home" }] };
  assert.match(lines("todoist", list).join(" "), /Today 1 · Overdue 1.*Recurring 1.*Inbox 1/);
  assert.match(lines("todoist", { ...list, truncated: true })[0], /Incomplete/);
  assert.match(lines("cal", { events: [], sources: { personal: { state: "ok", read_at, partial: true } } })[1], /Incomplete/);
});

it("keeps a single in-flight read and its result through heartbeat redraws", async () => {
  const code = HUB_JS.slice(HUB_JS.indexOf("const personalControls="), HUB_JS.indexOf("const ncCard="));
  const h = (tag: string, props: object, ...children: unknown[]) => ({
    tag, ...props, children,
    addEventListener(event: string, fn: Function) { Object.assign(this, { [event]: fn }); },
    replaceChildren(...next: unknown[]) { this.children = next; },
  });
  let calls = 0;
  const pending = Promise.withResolvers<{ personal: string[]; work: string[] }>();
  const { personalCard, personalControls } = new Function("h", "getJ", "personalLines", "workMailLines",
    code + "return { personalCard, personalControls };")(
    h, () => { calls++; return pending.promise; }, (_id: string, data: { personal: string[] }) => data.personal,
    (work: string[]) => work);
  const draw = () => {
    const card = personalCard("mail", "Personal mail", []);
    return { button: card.children[0].children[1], status: card.children[1], work: personalControls.get("mail").workStatus };
  };
  const first = draw();
  const request = first.button.click();
  const next = draw();
  assert.equal(next.button, first.button);
  assert.equal(next.button.disabled, true);
  assert.equal(calls, 1);
  pending.resolve({ personal: ["Personal unavailable"], work: ["Work heading"] });
  await request;
  assert.equal(next.button.disabled, false);
  assert.equal(next.status.children[0].t, "Personal unavailable");
  assert.equal(draw().status.children[0].t, "Personal unavailable");
  assert.equal(next.work, first.work);
  assert.equal(draw().work.children[0].t, "Work heading");
});

it("keeps the last good work headings through busy, partial and failed reads, for at most a day", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-12-27T17:00:00Z") });
  const code = HUB_JS.slice(HUB_JS.indexOf("const personalStamp="), HUB_JS.indexOf("const ncCard="));
  const h = (tag: string, props: object, ...children: unknown[]) => ({
    tag, ...props, children,
    addEventListener(event: string, fn: Function) { Object.assign(this, { [event]: fn }); },
    replaceChildren(...next: unknown[]) { this.children = next; },
  });
  let reply: any, stopped = false;
  const { personalCard, personalControls } = new Function("h", "getJ", code + "return { personalCard, personalControls };")(
    h, async () => { if (reply instanceof Error) throw reply; return { work: reply, ...(stopped && { stopped }) }; });
  const button = personalCard("mail", "Personal mail", []).children[0].children[1];
  const read = async (work: any) => {
    reply = work;
    await button.click();
    return personalControls.get("mail").workStatus.children.map((p: any) => p.t).join(" | ") as string;
  };
  const ok = (subjects: string[], over: object = {}) => ({
    state: "ok", read_at: new Date().toISOString(), flagged: [],
    unread: subjects.map((subject) => ({ subject, at: new Date().toISOString() })), ...over,
  });

  assert.match(await read(ok(["Roster"])), /Roster/);
  for (const bad of [{ state: "pc_off" }, { state: "unavailable" }, new Error("busy"), undefined, ok([], { partial: true }), ok(["Other"], { partial: true })]) {
    const shown = await read(bad);
    assert.match(shown, /showing headings as of 28\/12\/26.*Perth.*Roster/);
    assert.doesNotMatch(shown, /Other|Unread · None listed/);
  }
  const empty = await read(ok([]));
  assert.match(empty, /Unread · None listed/);
  assert.doesNotMatch(empty, /Roster/);
  assert.match(await read({ state: "pc_off" }), /PC offline · showing headings as of .*None listed/);

  await read(ok(["Audit"]));
  await read({ state: "pc_off" });
  t.mock.timers.tick(86_400_000 - 1);
  assert.match(personalControls.get("mail").workStatus.children.map((p: any) => p.t).join(" "), /Audit/);
  t.mock.timers.tick(1);
  assert.deepEqual(personalControls.get("mail").workStatus.children.map((p: any) => p.t), ["PC offline"]);

  await read(ok(["Rota"]));
  t.mock.timers.tick(86_400_000);
  assert.deepEqual(personalControls.get("mail").workStatus.children.map((p: any) => p.t), ["Headings expired · select Refresh above."]);

  // Signed out or stopped: the Hub's own refusal clears them, and they don't come back.
  await read(ok(["Ward list"]));
  assert.equal(await read(new Error("HTTP 401")), "Unavailable");
  await read(ok(["Ward list"]));
  stopped = true;
  assert.equal(await read({ state: "unavailable" }), "Unavailable");
  stopped = false;
  assert.equal(await read({ state: "pc_off" }), "PC offline");

  // A mailbox that is always partial still keeps its rows; switching work mail off clears them.
  await read(ok(["Handover"], { partial: true }));
  assert.match(await read({ state: "pc_off" }), /Handover/);
  assert.deepEqual(await read({ state: "off" }), "Switched off");
  assert.deepEqual(await read({ state: "pc_off" }), "PC offline");
});
