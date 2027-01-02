import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it, mock } from "node:test";
import worker from "../src/index.ts";
import { backupsOpenFrom, realDrillFrom, validateBackupGate } from "../src/backupGate.ts";
import { isAgentStopped } from "../src/estop.ts";
import { collectHealth } from "../src/health.ts";
import { ACTION_HEADER, handleHubAction, NOT_CONFIRMED } from "../src/hubActions.ts";
import { runReadOnlyOpsQuery, validateReadOnlySelectSql } from "../src/opsDb.ts";
import { buildPaperclipIssueCache } from "../src/paperclipIssueCache.ts";
import { createShareLink, servePublicShare, ShareBlockedError, SHARE_SECRET_REFUSED } from "../src/shares.ts";
import type { Env } from "../src/types.ts";

// Made-up values only. Secret-looking text is joined at run time so no scanner sees a whole one here.
const MAIN = "fixture-main-token";
const AUD = "fixture-audience";
const TEAM = "door-fixture.cloudflareaccess.com";
const KEY = ["gh", "p_", "Zq81mNx72Lkd09PqRt5Zq81mNx72Lkd09PqR"].join("");
const PASSWORD_LINE = ["DB_PASS", "WORD=Zq81mNx72Lkd09"].join("");
// A share holding a key may also be refused as possible patient details; either way no link is made.
const PATIENT_REFUSAL = /^Blocked by WA Health \/ clinical privacy policy/;
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const b64url = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
function accessJwt(claims: Record<string, unknown>): string {
  const signed = `${b64url({ alg: "RS256", kid: "door" })}.${b64url({ aud: AUD, iss: `https://${TEAM}`, exp: Math.floor(Date.now() / 1000) + 60, ...claims })}`;
  return `${signed}.${sign("sha256", Buffer.from(signed), privateKey).toString("base64url")}`;
}

let paperclip: (url: string, init?: RequestInit) => Response = () => new Response("no", { status: 500 });
let fetchMock: ReturnType<typeof mock.method> | undefined;
before(() => {
  fetchMock = mock.method(globalThis, "fetch", async (u: RequestInfo | URL, init?: RequestInit) =>
    String(u).includes("/cdn-cgi/access/certs")
      ? Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "door", alg: "RS256" }] })
      : paperclip(String(u), init));
});
after(() => fetchMock?.mock.restore());

function memoryKV() {
  const store = new Map<string, string>();
  return {
    store,
    async get(k: string) { return store.get(k) ?? null; },
    async put(k: string, v: string) { store.set(k, String(v)); },
    async delete(k: string) { store.delete(k); },
    async list(o?: { prefix?: string }) { return { keys: [...store.keys()].filter((k) => k.startsWith(o?.prefix ?? "")).map((name) => ({ name })), list_complete: true, cursor: "" }; },
  };
}

function memoryD1(): D1Database {
  const db = new DatabaseSync(":memory:");
  const prepare = (sql: string) => {
    let params: unknown[] = [];
    const s = {
      bind(...a: unknown[]) { params = a; return s; },
      async run() { const r = db.prepare(sql).run(...(params as [])); return { success: true, meta: { changes: Number(r.changes) } }; },
      async first() { return (db.prepare(sql).get(...(params as [])) as unknown) ?? null; },
      async all() { return { results: db.prepare(sql).all(...(params as [])), success: true }; },
    };
    return s;
  };
  return { prepare, async batch(stmts: Array<{ run(): Promise<unknown> }>) { return Promise.all(stmts.map((x) => x.run())); } } as unknown as D1Database;
}

function memoryR2() {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    async put(k: string, v: Uint8Array) { objects.set(k, v); },
    async get(k: string) { return objects.has(k) ? { body: objects.get(k) } : null; },
    async delete(k: string) { objects.delete(k); },
  };
}

function setup(extra: Record<string, unknown> = {}) {
  const kv = memoryKV();
  const queued: Array<Record<string, unknown>> = [];
  const r2 = memoryR2();
  const state = {
    async enqueueItem(i: Record<string, unknown>) { queued.push(i); return i; },
    async getSummary() { return { monitors: [], inboxQueued: 0 }; },
    async countStalledInbox() { return 0; },
    async recentStop() { return null; },
  };
  const env = {
    OAUTH_KV: kv, OPS_DB: memoryD1(), BACKUPS_R2: r2, EDGE_HUB_TOKEN: MAIN, ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, HUB_ACCESS_AUD: AUD,
    HUB_STATE: { idFromName: () => "primary", get: () => state },
    PAPERCLIP_PUBLIC_URL: "https://paperclip.test", PAPERCLIP_COMPANY_ID: "comp-1", PAPERCLIP_API_KEY: "fixture", HUB_ACTIONS_ENABLED: "true",
    ...extra,
  } as unknown as Env;
  return { env, kv, queued, r2 };
}

const post = (env: Env, path: string, body: unknown, headers: Record<string, string>) =>
  worker.fetch(new Request(`https://edge.joshsimpson.me${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }), env, ctx);

describe("resuming a stopped agent (A1-SEC-04)", () => {
  const STOP = "/dashboard-api/estop/agents/stop";
  const RESUME = "/dashboard-api/estop/agents/resume";
  const service = () => ({ "cf-access-jwt-assertion": accessJwt({ common_name: "fixture.access", sub: "" }) });

  it("a service token may stop an agent but not resume it; a person may", async () => {
    const { env } = setup();
    assert.equal((await post(env, STOP, { agent: "a1" }, service())).status, 200);
    assert.equal((await post(env, RESUME, { agent: "a1" }, service())).status, 403);
    const named = { "cf-access-jwt-assertion": accessJwt({ sub: "machine-with-a-sub" }) };
    assert.equal((await post(env, RESUME, { agent: "a1" }, named)).status, 403);
    assert.equal(await isAgentStopped(env, "a1"), true);
    const person = { "cf-access-jwt-assertion": accessJwt({ email: "fixture-owner@example.test" }) };
    assert.equal((await post(env, RESUME, { agent: "a1" }, person)).status, 200);
    assert.equal(await isAgentStopped(env, "a1"), false);
  });
});

describe("PC mail commands through the inbox (A1-HPR-06)", () => {
  const item = { title: "x", body: JSON.stringify({ cmd: "run_catchup" }), target: "pc-mail-cmd" };
  const headers = (client?: string) => ({ authorization: `Bearer ${MAIN}`, ...(client ? { "x-edge-client-id": client } : {}) });
  const mcp = async (env: Env, args: object, client?: string) =>
    (await (await post(env, "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "edge_inbox_enqueue", arguments: args } }, headers(client))).json()) as { error?: { code: number; message: string } };

  it("are refused over HTTP and MCP for callers without the PC command tool", async () => {
    const { env, queued } = setup();
    for (const client of [undefined, "hermes-cloud", "grok", "made-up-name"]) {
      const res = await post(env, "/api/inbox/enqueue", item, headers(client));
      assert.equal(res.status, 403, String(client));
      assert.equal(((await res.json()) as { error: string }).error, "client_tool_denied");
      const reply = await mcp(env, item, client);
      assert.equal(reply.error?.code, -32003, String(client));
      assert.match(reply.error!.message, /client_tool_denied/);
    }
    assert.equal(queued.length, 0);
  });

  it("still work for local PC clients, and ordinary items for everyone", async () => {
    const { env, queued } = setup();
    assert.equal((await post(env, "/api/inbox/enqueue", item, headers("codex-local"))).status, 202);
    assert.equal((await mcp(env, item, "codex-local")).error, undefined);
    for (const target of ["inbox", "paperclip", undefined]) {
      assert.equal((await post(env, "/api/inbox/enqueue", { title: "x", body: "y", target }, headers())).status, 202);
      assert.equal((await mcp(env, { title: "x", body: "y", target })).error, undefined);
    }
    assert.equal(queued.length, 8);
  });
});

describe("ops query and share links (EF-job2-06)", () => {
  it("refuses share_links and r2_key however they are written", () => {
    for (const sql of [
      "SELECT * FROM share_links", "SELECT token FROM SHARE_LINKS", 'SELECT * FROM "share_links"', "SELECT * FROM [Share_Links]", "SELECT * FROM `share_links`",
      "SELECT * FROM main.share_links", "SELECT id FROM webhook_audit UNION SELECT token FROM share_links", "SELECT (SELECT token FROM share_links LIMIT 1)",
      "SELECT id FROM watcher_snapshots, share_links", "SELECT id FROM webhook_audit WHERE id IN share_links", 'SELECT "r2_key" FROM webhook_audit', "SELECT R2_KEY AS x FROM webhook_audit",
      "SELECT data FROM sqlite_dbpage",
    ]) assert.throws(() => validateReadOnlySelectSql(sql), /Share links are not readable/, sql);
  });

  it("still reads the other tables, with joins and subqueries", async () => {
    const { env } = setup();
    for (const table of ["monitor_history", "webhook_audit", "watcher_snapshots", "alert_digest_queue", "alert_digest_sent", "rule_source"]) {
      assert.equal((await runReadOnlyOpsQuery(env, `SELECT COUNT(*) AS c FROM ${table}`)).count, 1, table);
    }
    assert.throws(() => validateReadOnlySelectSql("SELECT COUNT(*) AS c FROM approvals"), /not readable/);
    const joined = await runReadOnlyOpsQuery(env, "SELECT w.id FROM watcher_snapshots w LEFT JOIN monitor_history m ON m.target = w.id WHERE w.id IN (SELECT id FROM watcher_snapshots)");
    assert.equal(joined.count, 3);
  });
});

describe("shared files (A1-SEC-03)", () => {
  const b64 = (s: string | Uint8Array) => Buffer.from(s as string).toString("base64");

  it("refuses text that holds a secret, whatever its stated type, without repeating it", async () => {
    const { env, r2 } = setup();
    for (const input of [
      { filename: "notes.txt", content: `the key is ${KEY}` },
      { filename: "notes.md", content_base64: b64(`the key is ${KEY}`) },
      { filename: "settings.env", content_base64: b64(PASSWORD_LINE) },
      { filename: "page.html", content: `<p>${KEY}</p>`, content_type: "text/html" },
      { filename: `${KEY}.txt`, content: "plain words" },
      { filename: "windows.txt", content_base64: b64(Buffer.from(`\uFEFFthe key is ${KEY}`, "utf16le")) },
      { filename: "padded.txt", content_base64: b64(`the key is ${KEY}${String.fromCharCode(0)}`) },
      { filename: "between.txt", content: `token${String.fromCharCode(0)}${KEY}` },
      { filename: "a.env", content_base64: b64(`the key is ${KEY}${String.fromCharCode(0)}`) },
      { filename: "b.env", content_base64: b64(Buffer.from(`the key is ${KEY}`, "utf16le")) },
      { filename: "not-really.pdf", content_base64: b64(`the key is ${KEY}`) },
      { filename: "false-marker.txt", content_base64: b64(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`the key is ${KEY}`)])) },
      { filename: "false-marker.env", content_base64: b64(Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(`the key is ${KEY}`)])) },
      { filename: "about-pdfs.md", content_base64: b64(`Files that start with %PDF-1.7 are PDFs. The key is ${KEY}`) },
      { filename: "settings.env", content_base64: b64(Buffer.from(`# r\xe9gl\xe9 \xe9\xe8\xe0\xe9\xe8\xe0\n${KEY}`, "latin1")) },
      { filename: "c.env", content_base64: b64(Buffer.from(`\u201cr\u00e9gl\u00e9\u201d \u2019\u2019\u00e9\u00e8 ${KEY}`, "utf16le")) },
      { filename: "d.env", content_base64: b64(Buffer.from(`\u201cr\u00e9gl\u00e9\u201d \u2019\u2019\u00e9\u00e8 ${KEY}`, "utf16le").swap16()) },
    ]) {
      await assert.rejects(() => createShareLink(env, input), (e: Error) => (e.message === SHARE_SECRET_REFUSED || PATIENT_REFUSAL.test(e.message)) && !e.message.includes(KEY), input.filename.slice(0, 12));
    }
    assert.equal(r2.objects.size, 0);
  });

  it("refuses made-up patient details split by a NUL or saved as UTF-16", async () => {
    const { env } = setup();
    const line = "Patient: Avery Example UMRN A1234567";
    for (const input of [
      { filename: "a.txt", content: line.replace(" ", String.fromCharCode(0)) },
      { filename: "b.txt", content_base64: b64(Buffer.from(`\uFEFF${line}`, "utf16le")) },
      { filename: "notes", content_base64: b64(line) },
      { filename: "bold.md", content: "**Patient:** Jane Citizen <DOB 01/02/1980>" },
      { filename: "brackets.md", content: "**Patient:** <Jane Citizen> DOB 01/02/1980" },
      { filename: "bold.html", content: "<p><b>Patient:</b> Jane Citizen</p><p>DOB 01/02/1980</p>", content_type: "text/html" },
      { filename: "c.txt", content_base64: b64(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(line)])) },
      { filename: "d.txt", content_base64: b64(Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(line)])) },
      { filename: "e", content_base64: b64(Buffer.from(`\u201c\u00e9\u201d ${line}`, "utf16le")) },
    ]) await assert.rejects(() => createShareLink(env, input), /clinical privacy policy/, input.filename);
  });

  it("refuses files it can't read, pictures and spreadsheets included, but permits ordinary text", async () => {
    const { env, r2 } = setup();
    const nul = String.fromCharCode(0);
    for (const input of [
      { filename: "report.pdf", content_base64: b64(`%PDF-1.7\n${KEY}\n`), content_type: "application/pdf" },
      { filename: "letter.docx", content_base64: b64(`PK\x03\x04${nul}${KEY}`), content_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
      { filename: "sheet.xlsx", content_base64: b64(`PK\x03\x04${nul}${KEY}`), content_type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
      { filename: "photo.png", content_base64: b64(Buffer.from(`\x89PNG${nul}${KEY}`, "latin1")), content_type: "image/png" },
    ]) await assert.rejects(() => createShareLink(env, input), (e: Error) => (e instanceof ShareBlockedError || PATIENT_REFUSAL.test(e.message)) && !e.message.includes(KEY), input.filename);
    assert.equal(r2.objects.size, 0);
    for (const input of [
      { filename: "sheet.xlsx", content_base64: b64(`PK\x03\x04${nul}clean-binary-data`), content_type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
      { filename: "photo.png", content_base64: b64(Buffer.from(`\x89PNG${nul}clean-pixel-data`, "latin1")), content_type: "image/png" },
      { filename: "photo.jpg", content_base64: b64(Uint8Array.from({ length: 4096 }, (_, i) => (i * 167 + (i >> 3) * 59 + 255) % 256)), content_type: "image/jpeg" },
    ]) await assert.rejects(() => createShareLink(env, input), (e: Error) => e instanceof ShareBlockedError, input.filename);
    assert.equal(r2.objects.size, 0);
    for (const input of [
      { filename: "plan.md", content: "The risk-assessment-framework-2026 page: ask for a password reset. See https://example.test/a?key=summary" },
      { filename: "caf\u00e9.txt", content_base64: b64(Buffer.from("\u201cCaf\u00e9\u201d opens at nine", "utf16le")) },
    ]) assert.equal((await createShareLink(env, input)).ok, true, input.filename);
  });

  it("hands out html and svg as a download that never opens as a page", async () => {
    const { env } = setup();
    for (const [filename, content_type] of [["page.html", "text/html"], ["drawing.svg", "image/svg+xml"]]) {
      const made = await createShareLink(env, { filename, content_type, content: "<script>1</script>" });
      const res = await servePublicShare(env, made.token);
      assert.equal(res.status, 200);
      assert.match(res.headers.get("content-disposition") ?? "", /^attachment;/);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    }
  });

  it("strips CR/LF from share contentType on store/return and deletes expired R2 objects on 410", async () => {
    const { env, r2 } = setup();
    const made = await createShareLink(env, {
      filename: "note.txt",
      content_type: "text/plain\r\nX-Injected: bad\n",
      content: "harmless note",
    });
    assert.doesNotMatch(made.contentType, /[\r\n]/);
    const storedRow = await env.OPS_DB!.prepare("SELECT content_type, r2_key FROM share_links WHERE token = ?")
      .bind(made.token)
      .first<{ content_type: string; r2_key: string }>();
    assert.ok(storedRow);
    assert.doesNotMatch(storedRow.content_type, /[\r\n]/);
    const okRes = await servePublicShare(env, made.token);
    assert.equal(okRes.status, 200);
    assert.doesNotMatch(okRes.headers.get("content-type") ?? "", /[\r\n]/);

    // Legacy rows containing CR/LF are also sanitised on return.
    await env.OPS_DB!.prepare("UPDATE share_links SET content_type = ? WHERE token = ?")
      .bind("text/plain\r\nX-Legacy: 1", made.token)
      .run();
    const legacyRes = await servePublicShare(env, made.token);
    assert.equal(legacyRes.status, 200);
    assert.equal(legacyRes.headers.get("content-type"), "text/plainX-Legacy: 1");

    await env.OPS_DB!.prepare("UPDATE share_links SET content_type = ? WHERE token = ?")
      .bind("\r\n", made.token)
      .run();
    const fallbackRes = await servePublicShare(env, made.token);
    assert.equal(fallbackRes.status, 200);
    assert.equal(fallbackRes.headers.get("content-type"), "application/octet-stream");

    // Expired links opportunistically delete their R2 object before returning 410.
    assert.equal(r2.objects.has(storedRow.r2_key), true);
    await env.OPS_DB!.prepare("UPDATE share_links SET expires_at = ? WHERE token = ?")
      .bind("2020-01-01T00:00:00.000Z", made.token)
      .run();
    const expiredRes = await servePublicShare(env, made.token);
    assert.equal(expiredRes.status, 410);
    assert.equal(r2.objects.has(storedRow.r2_key), false);

    // Failed R2 delete does not block the 410 response.
    const failingDeleteEnv = {
      ...env,
      BACKUPS_R2: { ...r2, async delete() { throw new Error("r2_unavailable"); } },
    } as unknown as Env;
    const still410 = await servePublicShare(failingDeleteEnv, made.token);
    assert.equal(still410.status, 410);
  });

  it("fails closed with 410 on corrupt expires_at without deleting the R2 object", async () => {
    const { env, r2 } = setup();
    const made = await createShareLink(env, {
      filename: "corrupt-expiry.txt",
      content_type: "text/plain",
      content: "protected content",
    });
    const storedRow = await env.OPS_DB!.prepare("SELECT r2_key FROM share_links WHERE token = ?")
      .bind(made.token)
      .first<{ r2_key: string }>();
    assert.ok(storedRow);

    let deleteCalls = 0;
    const trackingEnv = {
      ...env,
      BACKUPS_R2: {
        ...r2,
        async get(key: string) {
          return r2.get(key);
        },
        async delete(key: string) {
          deleteCalls++;
          return r2.delete(key);
        },
      },
    } as unknown as Env;

    // Valid future expires_at still serves 200.
    const okRes = await servePublicShare(trackingEnv, made.token);
    assert.equal(okRes.status, 200);
    assert.equal(await okRes.text(), "protected content");
    assert.equal(deleteCalls, 0);

    const wrapShareRowDb = (row: Record<string, unknown>) => ({
      batch: env.OPS_DB!.batch.bind(env.OPS_DB),
      prepare(sql: string) {
        if (sql.startsWith("SELECT * FROM share_links")) {
          return {
            bind() {
              return {
                async first() {
                  return row;
                },
              };
            },
          };
        }
        return env.OPS_DB!.prepare(sql);
      },
    });

    // Corrupt / non-finite / non-ISO / rollover values fail closed with 410 and preserve the R2 object.
    const corruptValues: unknown[] = [
      "",
      "   ",
      "not-a-date",
      "2026-99-99",
      "2026-02-31",
      "2026-02-30T00:00:00Z",
      "2027-02-29T00:00:00Z",
      "2027-02-30T00:00:00Z",
      "2026-12-28",
      "2026-12-28T08:00:00",
      "2026-12-28 08:00:00",
      "9999",
      "99999",
      "foo 9999",
      "0",
      "-1",
      "1",
      "2026",
      "0050-01-01T00:00:00Z",
      "2026-12-28T00:00:00+24:00",
      "2026-12-28T00:00:00+08:60",
      "2026-12-28T00:00:00+14:01",
      "2026-12-28T00:00:00+15:00",
      "2026-12-28T00:00:00+23:59",
      "2026-12-28T00:00:00-12:01",
      "2026-12-28T00:00:00-15:00",
      "2026-12-28T00:00:00-23:59",
      "+275760-09-13T00:00:00.000Z",
      "2026-12-28T00:00:00.1234Z",
      null,
      undefined,
      0,
    ];
    for (const badExpiry of corruptValues) {
      const dbWithBadRow = wrapShareRowDb({
        token: made.token,
        r2_key: storedRow.r2_key,
        filename: "corrupt-expiry.txt",
        content_type: "text/plain",
        size_bytes: 17,
        created_at: new Date().toISOString(),
        expires_at: badExpiry as string,
        revoked_at: null,
        downloads: 0,
      });
      const badEnv = { ...trackingEnv, OPS_DB: dbWithBadRow } as unknown as Env;
      const res = await servePublicShare(badEnv, made.token);
      assert.equal(res.status, 410, `expected 410 for ${String(badExpiry)}`);
      assert.deepEqual(await res.json(), {
        error: "share_gone",
        detail: "Share link metadata is invalid",
      });
      assert.equal(deleteCalls, 0, `must not delete R2 object for ${String(badExpiry)}`);
      assert.equal(r2.objects.has(storedRow.r2_key), true);
    }

    // Revoked row with corrupt expires_at reports revoked and does not call R2 delete.
    const revokedDb = wrapShareRowDb({
      token: made.token,
      r2_key: storedRow.r2_key,
      filename: "corrupt-expiry.txt",
      content_type: "text/plain",
      size_bytes: 17,
      created_at: new Date().toISOString(),
      expires_at: "not-a-date",
      revoked_at: new Date().toISOString(),
      downloads: 0,
    });
    const revokedRes = await servePublicShare({ ...trackingEnv, OPS_DB: revokedDb } as unknown as Env, made.token);
    assert.equal(revokedRes.status, 410);
    assert.deepEqual(await revokedRes.json(), {
      error: "share_gone",
      detail: "Share link was revoked",
    });
    assert.equal(deleteCalls, 0);

    // Valid non-ms Z and explicit ±HH:MM offset timestamps (dynamic relative to Date.now()).
    const formatWithOffset = (epochMs: number, offsetMinutes: number): string => {
      const sign = offsetMinutes >= 0 ? "+" : "-";
      const abs = Math.abs(offsetMinutes);
      const oh = String(Math.floor(abs / 60)).padStart(2, "0");
      const om = String(abs % 60).padStart(2, "0");
      const local = new Date(epochMs + offsetMinutes * 60_000).toISOString().slice(0, 19);
      return `${local}${sign}${oh}:${om}`;
    };
    const nowMs = Date.now();
    const futureNoMsZ = `${new Date(nowMs + 3_600_000).toISOString().slice(0, 19)}Z`;
    const futurePlus8 = formatWithOffset(nowMs + 3_600_000, 480);
    const futureMinus530 = formatWithOffset(nowMs + 3_600_000, -330);
    const futureMinus0 = `${new Date(nowMs + 3_600_000).toISOString().slice(0, 19)}-00:00`;
    const futureMinus12 = formatWithOffset(nowMs + 3_600_000, -720);
    const futurePlus14 = formatWithOffset(nowMs + 3_600_000, 840);
    const futureFrac1 = `${new Date(nowMs + 3_600_000).toISOString().slice(0, 19)}.1Z`;
    const futureFrac2 = `${new Date(nowMs + 3_600_000).toISOString().slice(0, 19)}.12Z`;
    const nextYear = new Date(nowMs).getUTCFullYear() + 1;
    let leapYear = nextYear;
    while (!((leapYear % 4 === 0 && leapYear % 100 !== 0) || leapYear % 400 === 0)) leapYear++;
    const futureLeapDay = `${leapYear}-02-29T00:00:00Z`;
    for (const validFuture of [
      futureNoMsZ,
      futurePlus8,
      futureMinus530,
      futureMinus0,
      futureMinus12,
      futurePlus14,
      futureFrac1,
      futureFrac2,
      futureLeapDay,
    ]) {
      const validDb = wrapShareRowDb({
        token: made.token,
        r2_key: storedRow.r2_key,
        filename: "corrupt-expiry.txt",
        content_type: "text/plain",
        size_bytes: 17,
        created_at: new Date().toISOString(),
        expires_at: validFuture,
        revoked_at: null,
        downloads: 0,
      });
      const res = await servePublicShare({ ...trackingEnv, OPS_DB: validDb } as unknown as Env, made.token);
      assert.equal(res.status, 200, `expected 200 for ${validFuture}`);
      assert.equal(deleteCalls, 0, `must not delete for valid future ${validFuture}`);
    }

    // Past leap day and -00:00 / -12:00 / +14:00 valid past timestamps expire normally (410 expired + R2 delete).
    for (const [label, pastVal] of [
      ["2024-02-29 leap day", "2024-02-29T00:00:00Z"],
      ["fractional .1Z", "2020-01-01T00:00:00.1Z"],
      ["fractional .12Z", "2020-01-01T00:00:00.12Z"],
      ["offset -00:00", "2020-01-01T00:00:00-00:00"],
    ] as const) {
      const tmpKey = `${storedRow.r2_key}.${label.replace(/[^a-z0-9]/gi, "_")}`;
      await r2.put(tmpKey, new TextEncoder().encode("old"));
      const tmpDb = wrapShareRowDb({
        token: made.token,
        r2_key: tmpKey,
        filename: "corrupt-expiry.txt",
        content_type: "text/plain",
        size_bytes: 3,
        created_at: new Date(nowMs - 7_200_000).toISOString(),
        expires_at: pastVal,
        revoked_at: null,
        downloads: 0,
      });
      const res = await servePublicShare({ ...trackingEnv, OPS_DB: tmpDb } as unknown as Env, made.token);
      assert.equal(res.status, 410, label);
      assert.deepEqual(await res.json(), { error: "share_gone", detail: "Share link expired" }, label);
      assert.equal(r2.objects.has(tmpKey), false, label);
    }
    deleteCalls = 0;

    // Valid past explicit +08:00 offset returns 410 expired and calls R2 delete.
    const pastPlus8 = formatWithOffset(nowMs - 3_600_000, 480);
    const pastOffsetKey = `${storedRow.r2_key}.past-offset`;
    await r2.put(pastOffsetKey, new TextEncoder().encode("old"));
    const pastOffsetDb = wrapShareRowDb({
      token: made.token,
      r2_key: pastOffsetKey,
      filename: "corrupt-expiry.txt",
      content_type: "text/plain",
      size_bytes: 3,
      created_at: new Date(nowMs - 7_200_000).toISOString(),
      expires_at: pastPlus8,
      revoked_at: null,
      downloads: 0,
    });
    const pastOffsetRes = await servePublicShare({ ...trackingEnv, OPS_DB: pastOffsetDb } as unknown as Env, made.token);
    assert.equal(pastOffsetRes.status, 410);
    assert.deepEqual(await pastOffsetRes.json(), {
      error: "share_gone",
      detail: "Share link expired",
    });
    assert.equal(deleteCalls, 1);
    assert.equal(r2.objects.has(pastOffsetKey), false);

    // Revoked row with valid past expires_at reports revoked and opportunistically deletes the R2 object.
    const revokedExpiredKey = `${storedRow.r2_key}.revoked-expired`;
    await r2.put(revokedExpiredKey, new TextEncoder().encode("old"));
    const revokedExpiredDb = wrapShareRowDb({
      token: made.token,
      r2_key: revokedExpiredKey,
      filename: "corrupt-expiry.txt",
      content_type: "text/plain",
      size_bytes: 3,
      created_at: new Date(nowMs - 7_200_000).toISOString(),
      expires_at: "2020-01-01T00:00:00.000Z",
      revoked_at: new Date().toISOString(),
      downloads: 0,
    });
    const revokedExpiredRes = await servePublicShare({ ...trackingEnv, OPS_DB: revokedExpiredDb } as unknown as Env, made.token);
    assert.equal(revokedExpiredRes.status, 410);
    assert.deepEqual(await revokedExpiredRes.json(), {
      error: "share_gone",
      detail: "Share link was revoked",
    });
    assert.equal(deleteCalls, 2);
    assert.equal(r2.objects.has(revokedExpiredKey), false);

    // Valid past expires_at returns 410 AND deletes the R2 object.
    await env.OPS_DB!.prepare("UPDATE share_links SET expires_at = ? WHERE token = ?")
      .bind("2020-01-01T00:00:00.000Z", made.token)
      .run();
    const expiredRes = await servePublicShare(trackingEnv, made.token);
    assert.equal(expiredRes.status, 410);
    assert.deepEqual(await expiredRes.json(), {
      error: "share_gone",
      detail: "Share link expired",
    });
    assert.equal(deleteCalls, 3);
    assert.equal(r2.objects.has(storedRow.r2_key), false);
  });
});

describe("cached task text (A16-2)", () => {
  it("hides a patient number that sits past the snippet or across the cut", async () => {
    const { env } = setup();
    const pad = (n: number) => "word ".repeat(Math.ceil(n / 5)).slice(0, n);
    const detail = "Patient: Jane Citizen UMRN A1234567";
    const rows = [
      { id: "1", identifier: "JOSA-1", title: "Past the snippet", description: `${pad(700)} ${detail}` },
      { id: "2", identifier: "JOSA-2", title: "Across the cut", description: `${pad(1475)} ${detail}` },
      { id: "3", identifier: "JOSA-3", title: "Ordinary", description: pad(4000) },
    ];
    paperclip = (url) => Response.json(/offset=0\b/.test(url) ? rows : []);
    const cache = await buildPaperclipIssueCache(env, 0);
    assert.deepEqual(cache.issues.map((i) => i.identifier), ["JOSA-1", "JOSA-2", "JOSA-3"]);
    assert.equal(cache.withheld, 0);
    assert.doesNotMatch(JSON.stringify(cache), /A\d{2}/);
  });
});

describe("agent list health (A16-18)", () => {
  const beat = new Date().toISOString();
  const health = async (agents: unknown) => {
    paperclip = () => Response.json(agents);
    return collectHealth(setup().env);
  };
  const agentProblems = (r: { problems: string[] }) => r.problems.filter((p) => p.startsWith("agent"));

  it("an empty or misshapen list is a problem, not all clear", async () => {
    for (const list of [[], { unexpected: true }]) {
      const r = await health(list);
      assert.equal(r.agents.ok, false);
      assert.equal(r.agents.error, "empty_agent_list");
      assert.deepEqual(agentProblems(r), ["agent status unavailable (empty_agent_list)"]);
    }
  });

  it("an unknown or missing status is a problem; a known one is not", async () => {
    const r = await health([{ name: "odd", status: "sparkling", lastHeartbeatAt: beat }, { name: "blank", lastHeartbeatAt: beat }, { name: "fine", status: "idle", lastHeartbeatAt: beat }]);
    assert.equal(r.agents.ok, true);
    assert.deepEqual(agentProblems(r), ["agent odd status unknown", "agent blank status unknown"]);
  });
});

describe("hub task buttons (A16-24)", () => {
  const press = async (env: Env) => {
    const req = new Request("https://hub.test/hub-api/action", {
      method: "POST",
      headers: { [ACTION_HEADER]: "1", "content-type": "application/json", "cf-access-jwt-assertion": accessJwt({ email: "fixture-owner@example.test" }) },
      body: JSON.stringify({ item_id: "n1", verb: "retry" }),
    });
    const res = await handleHubAction(req, env, async () => ({ needs_you: { items: [{ id: "n1", title: "Made-up item", detail: "Made-up reason" }] } }));
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  it("never says created without a task id, on the first press or a repeat", async () => {
    for (const answer of [{}, null, { id: "", identifier: " " }, { id: 7 }]) {
      const { env } = setup();
      let posts = 0;
      paperclip = () => { posts++; return Response.json(answer); };
      assert.deepEqual(await press(env), { status: 502, body: { ok: false, error: "not confirmed, check Paperclip", reason: "paperclip_no_task_id", may_have_been_created: true } });
      assert.deepEqual(await press(env), { status: 409, body: { ok: false, error: NOT_CONFIRMED, may_have_been_created: true } });
      assert.equal(posts, 1, "a repeat press makes no second task");
    }
  });

  it("names the task when there is one, and again on a repeat", async () => {
    const { env } = setup();
    paperclip = () => Response.json({ id: "abc", identifier: "JOSA-9" });
    assert.deepEqual(await press(env), { status: 200, body: { ok: true, created: true, task: "JOSA-9" } });
    assert.deepEqual(await press(env), { status: 200, body: { ok: true, duplicate: true, created: false, task: "JOSA-9" } });
  });
});

describe("restore tests that were not run (A35-6)", () => {
  it("are named in both results; no result gives null, not an empty list", () => {
    const now = Date.parse("2026-12-19T00:00:00Z");
    const kind = (name: string, skipped: boolean) => ({ kind: name, ok: true, files: 1, msElapsed: 1, skipped });
    const result = validateBackupGate({ checkedAt: "2026-12-18T00:00:00Z", ok: true, passed: 1, failed: 0, skipped: 1, kinds: [kind("notes", false), kind("photos", true)] }, now);
    for (const read of [backupsOpenFrom, realDrillFrom]) {
      assert.deepEqual(read(result, now).not_tested, ["photos"]);
      assert.equal(read(null, now).not_tested, null);
    }
  });
});
