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
  const code = HUB_JS.slice(HUB_JS.indexOf("const personalLines="), HUB_JS.indexOf("const personalCard="));
  const lines = new Function(code + "return personalLines;")();
  const read_at = "2026-12-27T17:00:00Z";
  for (const id of ["cal", "mail", "todoist"]) assert.doesNotMatch(lines(id, {}).join(" "), /[0-9]+ (events|unread)|Today 0/);
  const list = { state: "ok", read_at, items: [{ due: "2026-12-28", recurring: true, project: "Inbox" }, { due: "2026-12-27", project: "Home" }] };
  assert.match(lines("todoist", list).join(" "), /Today 1 · Overdue 1.*Recurring 1.*Inbox 1/);
  assert.match(lines("todoist", { ...list, truncated: true })[0], /Incomplete/);
  assert.match(lines("cal", { events: [], sources: { personal: { state: "ok", read_at, partial: true } } })[1], /Incomplete/);
});
