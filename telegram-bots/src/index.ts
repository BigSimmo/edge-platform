// Private Telegram relay: one bot per assistant (cloud Grok Bot, Dot, Claude on Josh's second account).
//
// Telegram -> /tg/<bot>            only OWNER_ID, private chat, secret header
// relay    -> assistant            Grok webhook routine / Claude routine / MCP Event for Dot
// assistant -> /reply or MCP tool  one message, one short-lived token
//
// Obeys the hub's overall emergency stop (public /api/estop/state, fail closed), optional per-agent stops (authenticated /api/estop, fail closed when configured), and the shared patient filter.
import { DurableObject } from "cloudflare:workers";
import { checkCorePatientData, readBoundedBytes, redactSecrets } from "../../src/security.ts";
import {
  allowedCallback,
  allowedRedirect,
  balanceFences,
  type BotId,
  BOT_IDS,
  cleanButtons,
  decodeWebhookSecret,
  hmac,
  isBotId,
  LABELS,
  makeReplyToken,
  markdownToTelegramHtml,
  randomToken,
  readReplyToken,
  safeEqual,
  sha256,
  signedHeaders,
  splitText,
} from "./core.ts";

export interface Env {
  RELAY: DurableObjectNamespace<Relay>;
  /** The hub's public, read-only emergency stop page. */
  STOP_URL: string;
  /** Optional authenticated hub /api/estop URL (must match STOP_URL origin) for per-agent stops. Set together with EDGE_HUB_TOKEN. */
  AGENT_STOP_URL?: string;
  /** Optional bearer token for AGENT_STOP_URL. If only one of AGENT_STOP_URL / EDGE_HUB_TOKEN is set, calls fail closed. */
  EDGE_HUB_TOKEN?: string;
  OWNER_ID: string;
  PUBLIC_ORIGIN: string;
  RELAY_SECRET: string;
  GROK_BOT_TOKEN?: string;
  DOT_BOT_TOKEN?: string;
  CLAUDE_BOT_TOKEN?: string;
  GROK_WAKE_URL?: string;
  GROK_WAKE_KEY?: string;
  CLAUDE_FIRE_URL?: string;
  CLAUDE_FIRE_TOKEN?: string;
}

const REPLY_TTL_MS = 2 * 3600_000;
const NO_ANSWER_MS = 10 * 60_000;
/** Claude's routine can be accepted and then die at once, so silence from it is reported sooner. */
const NO_START_MS = 4 * 60_000;
const NOTICE_RETRY_MS = 30 * 60_000;
const ACCESS_TTL_MS = 8 * 3600_000;
const REFRESH_TTL_MS = 180 * 86400_000;
const SUB_KEEP_MS = 90 * 86400_000;
const HISTORY = 12;
const MAX_REPLIES = 8;
const EVENT_NAME = "telegram.message";
/** Bump when the command menu or the update types change, so linked bots pick it up on the next cron. */
const MENU_VERSION = "2";
const UPDATES = ["message", "callback_query"];
const COMMANDS = [
  { command: "status", description: "Check the connection" },
  { command: "waiting", description: "Messages still waiting for an answer" },
  { command: "new", description: "Start a fresh conversation" },
  { command: "help", description: "What this chat can do" },
];
type Keyboard = { inline_keyboard: Array<Array<{ text: string; callback_data: string; style?: string }>> };
type Format = "plain" | "markdown";

const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(data, { status, headers: { "cache-control": "no-store", ...headers } });

const token = (env: Env, bot: BotId) =>
  ({ grok: env.GROK_BOT_TOKEN, dot: env.DOT_BOT_TOKEN, claude: env.CLAUDE_BOT_TOKEN })[bot]?.trim() || "";

const stub = (env: Env, bot: BotId) => env.RELAY.get(env.RELAY.idFromName(bot));

const AGENT_STOP_ALIASES: Record<BotId, ReadonlySet<string>> = {
  grok: new Set(["grok", "grok-bot", "grokbot"]),
  dot: new Set(["dot", "openai-dot", "chatgpt-dot"]),
  claude: new Set(["claude", "claude-cli", "claude-bot"]),
};
const MAX_STOP_RESPONSE_BYTES = 65_536;

type StopCheckResult = {
  stopped: boolean;
  reason: "global" | "agent" | "unreadable" | "misconfigured" | null;
};

async function readBoundedResponseText(resp: Response, maxBytes: number): Promise<string> {
  const lenHeader = resp.headers.get("content-length");
  const declaredLen = lenHeader !== null ? Number(lenHeader) : NaN;
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    await resp.body?.cancel().catch(() => {});
    throw new Error("response_too_large");
  }
  if (!resp.body) return "";
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error("response_too_large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(merged);
}

async function readBoundedJsonObject(resp: Response, maxBytes: number): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = JSON.parse(await readBoundedResponseText(resp, maxBytes));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Checks the hub's public overall emergency stop (STOP_URL / /api/estop/state DO gate),
 * and when AGENT_STOP_URL + EDGE_HUB_TOKEN are configured, checks per-agent stops
 * (authenticated /api/estop). Fails closed on any error, malformed payload, partial
 * configuration, origin mismatch, or corrupt entry placeholder.
 */
async function stopStatus(env: Env, bot: BotId): Promise<StopCheckResult> {
  let stopUrl: URL;
  try {
    stopUrl = new URL(env.STOP_URL);
    const r = await fetch(stopUrl.href, {
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
      headers: { "cache-control": "no-cache" },
    });
    if (!r.ok) {
      await r.body?.cancel().catch(() => {});
      return { stopped: true, reason: "unreadable" };
    }
    const v = await readBoundedJsonObject(r, MAX_STOP_RESPONSE_BYTES);
    if (!v || v.corrupt !== false || typeof v.stopped !== "boolean") {
      return { stopped: true, reason: "unreadable" };
    }
    if (v.stopped === true) return { stopped: true, reason: "global" };
  } catch {
    return { stopped: true, reason: "unreadable" };
  }

  const agentStopRaw = (env.AGENT_STOP_URL ?? "").trim();
  const hubToken = (env.EDGE_HUB_TOKEN ?? "").trim();
  if (!agentStopRaw && !hubToken) return { stopped: false, reason: null };
  if (!agentStopRaw || !hubToken) return { stopped: true, reason: "misconfigured" };

  let agentUrl: URL;
  try {
    agentUrl = new URL(agentStopRaw);
  } catch {
    return { stopped: true, reason: "misconfigured" };
  }
  if (
    agentUrl.protocol !== "https:" ||
    agentUrl.username ||
    agentUrl.password ||
    agentUrl.origin !== stopUrl.origin
  ) {
    return { stopped: true, reason: "misconfigured" };
  }

  try {
    const r = await fetch(agentUrl.href, {
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
      headers: {
        authorization: `Bearer ${hubToken}`,
        "cache-control": "no-cache",
      },
    });
    if (!r.ok) {
      await r.body?.cancel().catch(() => {});
      return { stopped: true, reason: "unreadable" };
    }
    const v = await readBoundedJsonObject(r, MAX_STOP_RESPONSE_BYTES);
    if (!v || v.ok !== true || v.corrupt !== false || typeof v.stopped !== "boolean") {
      return { stopped: true, reason: "unreadable" };
    }
    if (v.stopped === true) return { stopped: true, reason: "global" };

    const agentStops = v.agent_stops;
    if (
      !agentStops ||
      typeof agentStops !== "object" ||
      Array.isArray(agentStops)
    ) {
      return { stopped: true, reason: "unreadable" };
    }
    const asObj = agentStops as Record<string, unknown>;
    if (asObj.ok !== true || asObj.corrupt !== false || !Array.isArray(asObj.agents)) {
      return { stopped: true, reason: "unreadable" };
    }
    const aliases = AGENT_STOP_ALIASES[bot];
    for (const item of asObj.agents) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return { stopped: true, reason: "unreadable" };
      }
      const entry = item as Record<string, unknown>;
      if (typeof entry.agent !== "string" || !entry.agent.trim()) {
        return { stopped: true, reason: "unreadable" };
      }
      if (entry.reason === "corrupt_entry" && entry.set_by === "system") {
        return { stopped: true, reason: "unreadable" };
      }
      if (aliases.has(entry.agent.trim().toLowerCase())) {
        return { stopped: true, reason: "agent" };
      }
    }
    return { stopped: false, reason: null };
  } catch {
    return { stopped: true, reason: "unreadable" };
  }
}

function stopMessage(bot: BotId, reason: StopCheckResult["reason"], context: "send" | "retry" | "reply" | "status" | "waiting"): string {
  if (reason === "agent") {
    if (context === "reply" || context === "waiting") return `${LABELS[bot]} is paused. Stop work.`;
    if (context === "status") return `${LABELS[bot]} is paused right now.`;
    if (context === "retry") return `${LABELS[bot]} is paused right now.`;
    return `${LABELS[bot]} is paused right now, so I haven't passed this on.`;
  }
  if (context === "reply" || context === "waiting") return "The emergency stop is on. Stop work.";
  if (context === "status") return "The emergency stop is on, or I can't check it.";
  if (context === "retry") return "The emergency stop is on, or I couldn't check it.";
  return "The emergency stop is on, or I couldn't check it, so I haven't passed this on.";
}

async function telegram(env: Env, bot: BotId, method: string, body: unknown): Promise<any> {
  const t = token(env, bot);
  if (!t) return { ok: false, description: "no bot code" };
  try {
    const r = await fetch(`https://api.telegram.org/bot${t}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    return await r.json();
  } catch {
    // Never surface the error text: the address holds the bot's code.
    return { ok: false, description: "telegram unreachable" };
  }
}

async function readJson(request: Request, max: number): Promise<any | null> {
  try {
    const v = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(await readBoundedBytes(request, max)));
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

const bearer = (request: Request) => /^Bearer (\S{1,400})$/.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "GET" && path === "/health") return json({ ok: true });

    const tg = /^\/tg\/(\w+)$/.exec(path);
    if (tg && isBotId(tg[1]) && request.method === "POST") {
      const bot = tg[1];
      const given = request.headers.get("x-telegram-bot-api-secret-token") ?? "";
      if (!safeEqual(given, await hmac(env.RELAY_SECRET, "webhook:" + bot))) return json({ ok: false }, 401);
      const update = await readJson(request, 262_144);
      if (update) await stub(env, bot).onUpdate(bot, update);
      return json({ ok: true });
    }

    if (path === "/reply" && request.method === "POST") {
      const who = await readReplyToken(env.RELAY_SECRET, bearer(request));
      if (!who) return json({ ok: false, error: "This reply token is wrong or has expired." }, 401);
      const body = await readJson(request, 262_144);
      if (!body || typeof body.text !== "string") return json({ ok: false, error: "Send JSON with a text field." }, 400);
      const r = await stub(env, who.bot).reply(who.bot, who.messageId, body.text, body.final !== false, {
        format: body.format,
        buttons: body.buttons,
      });
      return json(r, r.ok ? 200 : 409);
    }

    const meta = /^\/\.well-known\/oauth-(protected-resource|authorization-server)\/(\w+)(\/mcp)?$/.exec(path);
    if (meta && isBotId(meta[2]) && request.method === "GET") {
      const base = `${env.PUBLIC_ORIGIN}/${meta[2]}`;
      if (meta[1] === "protected-resource") {
        return json({ resource: `${base}/mcp`, authorization_servers: [base], bearer_methods_supported: ["header"] });
      }
      return json({
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      });
    }

    const m = /^\/(\w+)\/(mcp|register|authorize|token)$/.exec(path);
    if (m && isBotId(m[1])) return handleBot(request, env, m[1], m[2], url);
    return json({ error: "not_found" }, 404);
  },

  /** Links any bot whose code has been added. Never replaces a connection that something else owns. */
  async scheduled(_c: ScheduledController, env: Env): Promise<void> {
    for (const bot of BOT_IDS) if (token(env, bot)) await stub(env, bot).link(bot);
  },
};

async function handleBot(request: Request, env: Env, bot: BotId, action: string, url: URL): Promise<Response> {
  const box = stub(env, bot);
  if (action === "mcp") {
    const challenge = {
      "www-authenticate": `Bearer resource_metadata="${env.PUBLIC_ORIGIN}/.well-known/oauth-protected-resource/${bot}/mcp"`,
    };
    const t = bearer(request);
    if (!t || !(await box.checkAccess(t))) return json({ error: "unauthorized" }, 401, challenge);
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405, { allow: "POST" });
    const rpc = await readJson(request, 262_144);
    if (!rpc || rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string") {
      return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }, 400);
    }
    if (rpc.id === undefined) return new Response(null, { status: 202 });
    return json({ jsonrpc: "2.0", id: rpc.id, ...((await box.rpc(bot, rpc.method, rpc.params ?? {})) as object) });
  }
  if (action === "register" && request.method === "POST") {
    const body = await readJson(request, 16_384);
    const uris = Array.isArray(body?.redirect_uris) ? body.redirect_uris : [];
    if (!uris.length || uris.length > 5 || !uris.every((u: unknown) => allowedRedirect(bot, u))) {
      return json({ error: "invalid_redirect_uri" }, 400);
    }
    const id = await box.register(uris);
    if (!id) return json({ error: "temporarily_unavailable" }, 429);
    return json(
      {
        client_id: id,
        redirect_uris: uris,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      },
      201,
    );
  }
  if (action === "authorize" && request.method === "GET") {
    const q = url.searchParams;
    const redirect = q.get("redirect_uri") ?? "";
    const challenge = q.get("code_challenge") ?? "";
    if (
      q.get("response_type") !== "code" ||
      q.get("code_challenge_method") !== "S256" ||
      !/^[A-Za-z0-9_-]{43}$/.test(challenge) ||
      !(await box.knowsClient(q.get("client_id") ?? "", redirect))
    ) {
      return page("This sign-in request isn't valid. Go back and start the connection again.", 400);
    }
    const r = await box.startSignIn(bot, q.get("client_id")!, redirect, challenge, (q.get("state") ?? "").slice(0, 1024));
    if (!r.ok) return page(r.error!, 429);
    return page(
      `<p>I've sent a code to your <b>${LABELS[bot]}</b> chat in Telegram. Type it here to connect ${LABELS[bot]}.</p>
<form method="post"><input type="hidden" name="r" value="${r.id}">
<input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{8}" maxlength="8" required autofocus>
<button>Connect</button></form>`,
      200,
      new URL(redirect).origin,
    );
  }
  if (action === "authorize" && request.method === "POST") {
    // The page is only ever submitted by itself.
    const origin = request.headers.get("origin");
    if (origin && origin !== env.PUBLIC_ORIGIN) return page("This sign-in request isn't valid.", 400);
    let form: URLSearchParams;
    try {
      form = new URLSearchParams(new TextDecoder().decode(await readBoundedBytes(request, 4096)));
    } catch {
      return page("This sign-in request isn't valid.", 400);
    }
    const to = await box.finishSignIn(form.get("r") ?? "", form.get("code") ?? "");
    if (!to) return page("That code is wrong or has expired. Go back and start the connection again.", 400);
    return new Response(null, { status: 302, headers: { location: to, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
  }
  if (action === "token" && request.method === "POST") {
    let f: URLSearchParams;
    try {
      f = new URLSearchParams(new TextDecoder().decode(await readBoundedBytes(request, 8192)));
    } catch {
      return json({ error: "invalid_request" }, 400);
    }
    const r = await box.exchange(Object.fromEntries(f));
    return r ? json(r) : json({ error: "invalid_grant" }, 400);
  }
  return json({ error: "method_not_allowed" }, 405);
}

function page(inner: string, status = 200, formTarget = ""): Response {
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Connect Telegram bot</title>
<style>body{font:18px system-ui;max-width:26rem;margin:12vh auto;padding:0 1rem}input,button{font:inherit;padding:.6rem;margin:.4rem 0;width:100%;box-sizing:border-box}</style>${inner}`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "same-origin",
        "x-frame-options": "DENY",
        "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${formTarget}; frame-ancestors 'none'; base-uri 'none'`,
      },
    },
  );
}

type Rpc = { result: unknown } | { error: { code: number; message: string; data?: unknown } };

export class Relay extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY AUTOINCREMENT, update_id INTEGER UNIQUE, tg_id INTEGER, role TEXT NOT NULL,
        text TEXT NOT NULL, created INTEGER NOT NULL, state TEXT NOT NULL, replies INTEGER NOT NULL DEFAULT 0, answers TEXT);
      CREATE TABLE IF NOT EXISTS subs(id TEXT PRIMARY KEY, url TEXT NOT NULL, secret TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS clients(id TEXT PRIMARY KEY, uris TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS signins(id TEXT PRIMARY KEY, client TEXT, redirect TEXT, challenge TEXT, state TEXT, code TEXT, tries INTEGER NOT NULL DEFAULT 0, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS grants(hash TEXT PRIMARY KEY, kind TEXT NOT NULL, client TEXT, redirect TEXT, challenge TEXT, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT NOT NULL);`);
    // Added later. progress: the one message a long job's progress notes edit. buttons: quick replies on an answer.
    // tapped: the message came from a button, so its tg_id is the bot's own message.
    for (const col of ["progress INTEGER", "buttons TEXT", "tapped INTEGER"]) {
      try {
        ctx.storage.sql.exec(`ALTER TABLE messages ADD COLUMN ${col}`);
      } catch {
        // already there
      }
    }
  }

  private rows<T = any>(q: string, ...a: any[]): T[] {
    return this.ctx.storage.sql.exec(q, ...a).toArray() as T[];
  }
  private put(k: string, v: string) {
    this.rows("INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", k, v);
  }
  private say(bot: BotId, text: string, replyTo?: number, extra: { html?: boolean; keyboard?: Keyboard } = {}) {
    return telegram(this.env, bot, "sendMessage", {
      chat_id: this.env.OWNER_ID,
      text,
      link_preview_options: { is_disabled: true },
      ...(extra.html ? { parse_mode: "HTML" } : {}),
      ...(extra.keyboard ? { reply_markup: extra.keyboard } : {}),
      ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
    });
  }
  private react(bot: BotId, messageId: number, emoji: string) {
    return telegram(this.env, bot, "setMessageReaction", {
      chat_id: this.env.OWNER_ID, message_id: messageId, reaction: emoji ? [{ type: "emoji", emoji }] : [],
    });
  }
  /** Shows "typing…" for a few seconds, so Josh can see the answer is on its way. */
  private typing(bot: BotId) {
    return telegram(this.env, bot, "sendChatAction", { chat_id: this.env.OWNER_ID, action: "typing" });
  }

  // ---- Linking -------------------------------------------------------------------------------------------------

  async link(bot: BotId): Promise<string> {
    const want = `${this.env.PUBLIC_ORIGIN}/tg/${bot}`;
    const info = await telegram(this.env, bot, "getWebhookInfo", {});
    if (!info.ok) return "unreachable";
    if (info.result.url === want) {
      // Ours already. Add button taps if an older link left them out, and refresh the menu once per version.
      const types = info.result.allowed_updates;
      if (Array.isArray(types) && !UPDATES.every((u) => types.includes(u))) {
        await telegram(this.env, bot, "setWebhook", {
          url: want,
          secret_token: await hmac(this.env.RELAY_SECRET, "webhook:" + bot),
          allowed_updates: UPDATES,
          max_connections: 5,
        });
      }
      await this.menu(bot);
      return "linked";
    }
    if (info.result.url) {
      console.warn(`${bot}: another service already owns this bot; left alone`);
      return "owned_elsewhere";
    }
    const r = await telegram(this.env, bot, "setWebhook", {
      url: want,
      secret_token: await hmac(this.env.RELAY_SECRET, "webhook:" + bot),
      allowed_updates: UPDATES,
      drop_pending_updates: true,
      max_connections: 5,
    });
    if (!r.ok) return "failed";
    await this.menu(bot);
    console.log(`${bot}: linked`);
    return "linked";
  }

  private async menu(bot: BotId): Promise<void> {
    if (this.rows<{ v: string }>("SELECT v FROM kv WHERE k='menu'")[0]?.v === MENU_VERSION) return;
    const r = await telegram(this.env, bot, "setMyCommands", { commands: COMMANDS });
    if (r.ok) this.put("menu", MENU_VERSION);
  }

  // ---- Telegram to assistant -------------------------------------------------------------------------------------

  async onUpdate(bot: BotId, update: any): Promise<void> {
    if (update?.callback_query) return this.onButton(bot, update);
    const m = update?.message;
    // Checked on the sender, not the chat. Anyone else gets silence.
    if (!m || m.chat?.type !== "private" || m.from?.is_bot || String(m.from?.id) !== this.env.OWNER_ID) return;
    if (!Number.isSafeInteger(update.update_id)) return;
    const now = Date.now();
    if (this.rows("SELECT 1 FROM messages WHERE update_id=?", update.update_id).length) return;

    this.put("bot", bot);
    const typed = (typeof m.text === "string" ? m.text : "").trim();
    const caption = (typeof m.caption === "string" ? m.caption : "").trim();
    const note = (state: string, stored = "") =>
      this.rows("INSERT INTO messages(update_id,tg_id,role,text,created,state) VALUES(?,?,'note',?,?,?)", update.update_id, m.message_id, stored, now, state);

    const command = /^\/(\w+)(?:@\w+)?$/.exec(typed)?.[1];
    if (command === "start" || command === "status") {
      note("command");
      await this.say(bot, await this.describe(bot));
      return;
    }
    if (command === "new") {
      this.rows("DELETE FROM messages WHERE role!='note'");
      note("command");
      await this.say(bot, "Fresh start. I've cleared this chat's earlier messages.");
      return;
    }
    if (command === "help") {
      note("command");
      await this.say(bot, this.help(bot));
      return;
    }
    if (command === "waiting") {
      note("command");
      await this.say(bot, this.waitingList(bot));
      return;
    }
    if (!typed && !caption) {
      note("unsupported");
      await this.say(bot, "I can only pass on typed messages and captions for now, not the photo, file or voice note itself.", m.message_id);
      return;
    }
    // A caption goes on with a note, so the assistant knows there was something it can't see.
    const kind = m.photo ? "photo" : m.voice || m.audio ? "voice note" : m.video ? "video" : "file";
    const text = typed || `${caption}\n\n(Josh also attached a ${kind}, which this chat can't pass on.)`;
    await this.accept(bot, update.update_id, m.message_id, text);
  }

  /** Stop check, patient filter, then wake the assistant. Used for typed messages and button taps alike. */
  private async accept(bot: BotId, updateId: number, tgId: number, text: string, viaButton = false): Promise<string | null> {
    const now = Date.now();
    const held = (state: string, why: string) => {
      this.rows("INSERT INTO messages(update_id,tg_id,role,text,created,state) VALUES(?,?,'note','',?,?)", updateId, tgId, now, state);
      return why;
    };
    const stop = await stopStatus(this.env, bot);
    if (stop.stopped) {
      const why = held("stopped", stopMessage(bot, stop.reason, "send"));
      if (!viaButton) await this.say(bot, why, tgId);
      return why;
    }
    if (checkCorePatientData(text).blocked) {
      const why = held("patient_filter", "Not sent: this looks like it has a patient's name with their record number. Take one out and send it again.");
      if (!viaButton) await this.say(bot, why, tgId);
      return why;
    }

    const id = this.rows<{ id: number }>(
      "INSERT INTO messages(update_id,tg_id,role,text,created,state,tapped) VALUES(?,?,'user',?,?,'waiting',?) RETURNING id",
      updateId, tgId, text, now, viaButton ? 1 : 0,
    )[0].id;
    const problem = await this.wake(bot, id, text);
    if (problem) {
      this.rows("UPDATE messages SET state='failed' WHERE id=?", id);
      await this.say(bot, problem, tgId, { keyboard: { inline_keyboard: [[{ text: "🔁 Try again", callback_data: `rt:${id}` }]] } });
      return problem;
    }
    if (!viaButton) await this.react(bot, tgId, "👀");
    await this.typing(bot);
    await this.watch(bot, now);
    return null;
  }

  /** A tap on a quick reply or a Try again button. Only Josh, only in his private chat, each tap used once. */
  private async onButton(bot: BotId, update: any): Promise<void> {
    const q = update.callback_query;
    const msg = q?.message;
    if (String(q?.from?.id) !== this.env.OWNER_ID || q?.from?.is_bot) return;
    if (msg?.chat?.type !== "private" || String(msg?.chat?.id) !== this.env.OWNER_ID) return;
    if (!Number.isSafeInteger(update.update_id) || typeof q.id !== "string") return;
    const toast = (text: string) => telegram(this.env, bot, "answerCallbackQuery", { callback_query_id: q.id, text: text.slice(0, 190) });
    if (this.rows("SELECT 1 FROM messages WHERE update_id=?", update.update_id).length) return void (await toast(""));
    this.put("bot", bot);
    const data = typeof q.data === "string" ? q.data : "";
    const done = (label: string) =>
      telegram(this.env, bot, "editMessageReplyMarkup", {
        chat_id: this.env.OWNER_ID, message_id: msg.message_id,
        reply_markup: { inline_keyboard: label ? [[{ text: label, callback_data: "x" }]] : [] },
      });

    const pick = /^qr:(\d{1,12}):(\d)$/.exec(data);
    if (pick) {
      // Read and claimed with no await between, so a double tap can't send twice.
      const row = this.rows<{ buttons: string | null }>(
        "SELECT buttons FROM messages WHERE id=? AND role='assistant' AND buttons IS NOT NULL", Number(pick[1]),
      )[0];
      if (row) this.rows("UPDATE messages SET buttons=NULL WHERE id=?", Number(pick[1]));
      const label = row?.buttons ? (JSON.parse(row.buttons) as string[])[Number(pick[2])] : undefined;
      if (!label) {
        this.rows("INSERT INTO messages(update_id,role,text,created,state) VALUES(?,'note','',?,'button_used')", update.update_id, Date.now());
        await toast("That choice was already sent or has expired.");
        return;
      }
      const why = await this.accept(bot, update.update_id, msg.message_id, label, true);
      if (why && /^(The emergency stop|Not sent|.+ is paused right now)/.test(why)) {
        // Put the choices back, so Josh can tap again once it's safe.
        this.rows("UPDATE messages SET buttons=? WHERE id=?", row!.buttons, Number(pick[1]));
        await toast(why);
        return;
      }
      await done(`✓ ${label}`);
      await toast(why ? why : `Sent to ${LABELS[bot]}: ${label}`);
      return;
    }

    const retry = /^rt:(\d{1,12})$/.exec(data);
    if (retry) {
      const id = Number(retry[1]);
      // Read and claimed with no await between, so a double tap can't send twice.
      const m = this.rows<{ text: string; tg_id: number; tapped: number | null; state: string; created: number; busy: number }>(
        "SELECT text,tg_id,tapped,state,created,(state='late' AND (replies>0 OR progress IS NOT NULL)) AS busy FROM messages WHERE id=? AND role='user' AND state IN('failed','late')", id,
      )[0];
      const now = Date.now();
      if (m && !m.busy) this.rows("UPDATE messages SET state='waiting', created=? WHERE id=?", now, id);
      // Puts it back as it was, unless an answer arrived meanwhile.
      const release = () => this.rows("UPDATE messages SET state=?, created=? WHERE id=? AND state='waiting'", m!.state, m!.created, id);
      this.rows("INSERT INTO messages(update_id,role,text,created,state) VALUES(?,'note','',?,'retry')", update.update_id, Date.now());
      if (!m) return void (await toast("Already sent or no longer here."));
      if (m.busy) return void (await toast(`${LABELS[bot]} is already working on this.`));
      const stop = await stopStatus(this.env, bot);
      if (stop.stopped) {
        release();
        return void (await toast(stopMessage(bot, stop.reason, "retry")));
      }
      const problem = await this.wake(bot, id, m.text);
      if (problem) {
        release();
        return void (await toast(problem));
      }
      await done("");
      if (!m.tapped) await this.react(bot, m.tg_id, "👀");
      await this.typing(bot);
      await this.watch(bot, now);
      await toast(`Sent to ${LABELS[bot]}.`);
      return;
    }
    await toast("");
  }

  private help(bot: BotId): string {
    return [
      `This chat goes to ${LABELS[bot]}, and only you can use it.`,
      "",
      "Type a message and I'll pass it on. 👀 means it was taken, and 👍 means the final answer is in.",
      "Long jobs show their progress in one message that updates in place.",
      "If an answer offers buttons, a tap sends that choice as your reply. You can always type instead.",
      "A photo, file or voice note goes on as its caption only.",
      "",
      "/waiting  messages still waiting for an answer",
      "/new  start a fresh conversation",
      "/status  check the connection",
    ].join("\n");
  }

  private waitingList(bot: BotId): string {
    const rows = this.rows<{ text: string; created: number }>(
      "SELECT text, created FROM messages WHERE role='user' AND state IN('waiting','late') AND created>? ORDER BY id LIMIT 10",
      Date.now() - 86400_000,
    );
    if (!rows.length) return `Nothing is waiting. ${LABELS[bot]} has answered everything from the last day.`;
    const ago = (t: number) => Math.max(1, Math.round((Date.now() - t) / 60000));
    const line = (r: { text: string; created: number }) => {
      const t = r.text.replace(/\s+/g, " ");
      return `• ${t.length > 60 ? t.slice(0, 59) + "…" : t} (${ago(r.created)} min ago)`;
    };
    return [`${rows.length === 1 ? "1 message is" : rows.length + " messages are"} still waiting for ${LABELS[bot]}:`, ...rows.map(line)].join("\n");
  }

  private async describe(bot: BotId): Promise<string> {
    const lines = [`This chat goes to ${LABELS[bot]}. Only you can use it.`];
    if (!this.connected(bot)) lines.push(`${LABELS[bot]} isn't connected yet.`);
    const stop = await stopStatus(this.env, bot);
    if (stop.stopped) lines.push(stopMessage(bot, stop.reason, "status"));
    const last = this.rows<{ created: number }>("SELECT created FROM messages WHERE role='assistant' ORDER BY id DESC LIMIT 1")[0];
    if (last) lines.push(`Last answer: ${Math.round((Date.now() - last.created) / 60000)} minutes ago.`);
    return lines.join("\n");
  }

  private connected(bot: BotId): boolean {
    if (bot === "grok") return !!(this.env.GROK_WAKE_URL && this.env.GROK_WAKE_KEY);
    if (bot === "claude") return !!(this.env.CLAUDE_FIRE_URL && this.env.CLAUDE_FIRE_TOKEN);
    return this.rows("SELECT 1 FROM subs WHERE expires>?", Date.now()).length > 0;
  }

  private history(before: number) {
    return this.rows<{ role: string; text: string }>(
      "SELECT role,text FROM (SELECT id,role,text FROM messages WHERE id<? AND role IN('user','assistant') AND state!='failed' ORDER BY id DESC LIMIT ?) ORDER BY id",
      before, HISTORY,
    ).map((r) => ({ from: r.role === "user" ? "Josh" : "you", text: r.text.slice(0, 3000) }));
  }

  /** Returns null when the assistant accepted the message, or a plain sentence for Josh. */
  private async wake(bot: BotId, id: number, text: string): Promise<string | null> {
    const who = LABELS[bot];
    if (!this.connected(bot)) return `${who} isn't connected yet, so I haven't passed this on.`;
    const packet = {
      message_id: id,
      message: text,
      earlier_messages: this.history(id),
      reply_url: `${this.env.PUBLIC_ORIGIN}/reply`,
      reply_token: await makeReplyToken(this.env.RELAY_SECRET, bot, id, Date.now() + REPLY_TTL_MS),
    };
    try {
      if (bot === "dot") return (await this.emit(id, packet)) ? null : `${who} didn't accept this. Please send it again in a few minutes.`;
      const grok = bot === "grok";
      const target = new URL(grok ? this.env.GROK_WAKE_URL! : this.env.CLAUDE_FIRE_URL!);
      const hosts = grok ? ["x.ai", "grok.com"] : ["api.anthropic.com"];
      if (target.protocol !== "https:" || !hosts.some((h) => target.hostname === h || target.hostname.endsWith("." + h))) {
        console.warn(`${bot}: wake address is not on the expected site (${target.hostname})`);
        return `${who}'s connection address looks wrong, so I haven't passed this on.`;
      }
      const r = await fetch(target, {
        method: "POST",
        redirect: "manual",
        headers: {
          authorization: `Bearer ${grok ? this.env.GROK_WAKE_KEY : this.env.CLAUDE_FIRE_TOKEN}`,
          "content-type": "application/json",
          ...(grok ? {} : { "anthropic-version": "2026-10-21" }),
        },
        body: JSON.stringify(grok ? packet : { text: JSON.stringify(packet) }),
        signal: AbortSignal.timeout(25000),
      });
      await r.body?.cancel();
      if (r.ok) return null;
      console.warn(`${bot}: wake refused with ${r.status}`);
      if (r.status === 429) return `${who} has reached its limit for now. Please try again later.`;
      if (r.status === 402) return `${who} is out of credit, so it can't answer.`;
      if (r.status === 401 || r.status === 403) return `${who} refused my key, so I couldn't pass this on.`;
      return `${who} couldn't take this message (error ${r.status}).`;
    } catch {
      return `I couldn't reach ${who}. Please send it again in a few minutes.`;
    }
  }

  /** Sets the alarm for a message just sent, unless one is already due sooner. */
  private async watch(bot: BotId, sent: number): Promise<void> {
    const due = sent + (bot === "claude" ? NO_START_MS : NO_ANSWER_MS);
    const set = await this.ctx.storage.getAlarm();
    if (set === null || set > due) await this.ctx.storage.setAlarm(due);
  }

  async alarm(): Promise<void> {
    const bot = this.rows<{ v: string }>("SELECT v FROM kv WHERE k='bot'")[0]?.v;
    // Claude with no reply or progress note yet is due early; everything else after NO_ANSWER_MS.
    const quiet = `(${bot === "claude" ? 1 : 0} AND replies=0 AND progress IS NULL)`;
    const due = `created + CASE WHEN ${quiet} THEN ${NO_START_MS} ELSE ${NO_ANSWER_MS} END`;
    const now = Date.now();
    const late = this.rows<{ id: number }>(`SELECT id FROM messages WHERE role='user' AND state='waiting' AND ${due}<=?`, now);
    for (const { id } of late) {
      // Checked again: an answer may have arrived while the last notice was being sent.
      const m = this.rows<{ tg_id: number; quiet: number }>(
        `UPDATE messages SET state='late' WHERE id=? AND state='waiting' AND ${due}<=? RETURNING tg_id, ${quiet} AS quiet`, id, now,
      )[0];
      if (!m || !isBotId(bot)) continue;
      let told;
      if (m.quiet) {
        told = await this.say(
          bot,
          `Nothing back from ${LABELS[bot]} after 4 minutes. It may have reached its usage limit. Tap Try again later. If an answer comes, I'll still post it.`,
          m.tg_id,
          { keyboard: { inline_keyboard: [[{ text: "🔁 Try again", callback_data: `rt:${id}` }]] } },
        );
      } else {
        told = await this.say(bot, `${LABELS[bot]} took this 10 minutes ago but hasn't answered. If an answer comes, I'll still post it.`, m.tg_id);
      }
      // Telegram didn't take the notice: try again in a minute, for up to half an hour.
      if (!told?.ok) this.rows("UPDATE messages SET state='waiting' WHERE id=? AND state='late' AND created>?", id, now - NOTICE_RETRY_MS);
    }
    const next = this.rows<{ t: number | null }>(`SELECT MIN(${due}) t FROM messages WHERE role='user' AND state='waiting'`)[0]?.t;
    if (next) await this.ctx.storage.setAlarm(Math.max(next, Date.now() + 60_000));
    this.rows("DELETE FROM messages WHERE created<?", Date.now() - 30 * 86400_000);
    for (const t of ["subs", "signins", "grants"]) this.rows(`DELETE FROM ${t} WHERE expires<?`, Date.now());
  }

  // ---- Assistant to Telegram -------------------------------------------------------------------------------------

  async reply(
    bot: BotId,
    id: number,
    raw: string,
    final: boolean,
    opts: { format?: unknown; buttons?: unknown } = {},
  ): Promise<{ ok: boolean; error?: string; note?: string }> {
    const text = redactSecrets(raw).trim();
    if (!text || text.length > 40_000) return { ok: false, error: "The text must be 1 to 40,000 characters." };
    const format: Format = opts.format === "markdown" ? "markdown" : "plain";
    if (opts.format !== undefined && opts.format !== "plain" && opts.format !== "markdown") {
      return { ok: false, error: 'format must be "plain" or "markdown".' };
    }
    const buttons = cleanButtons(opts.buttons);
    if (!buttons) return { ok: false, error: "buttons must be 1 to 6 short labels (40 characters each, one line)." };
    if (buttons.length && !final) return { ok: false, error: "Buttons go on a final answer, not on a progress note." };
    const stop = await stopStatus(this.env, bot);
    if (stop.stopped) return { ok: false, error: stopMessage(bot, stop.reason, "reply") };
    if (checkCorePatientData(text).blocked || buttons.some((b) => checkCorePatientData(b).blocked)) {
      return { ok: false, error: "Not sent: it has a patient's name with their record number. Remove one and send again." };
    }
    const hash = await sha256(JSON.stringify([text, format, buttons]));
    // No await between reading the message and claiming it, so overlapping calls can't both send.
    const msg = this.rows<{ tg_id: number; state: string; replies: number; answers: string | null; progress: number | null; tapped: number | null }>(
      "SELECT tg_id,state,replies,answers,progress,tapped FROM messages WHERE id=? AND role='user'", id,
    )[0];
    if (!msg) return { ok: false, error: "That message no longer exists." };
    const seen: string[] = msg.answers ? JSON.parse(msg.answers) : [];
    if (seen.includes(hash)) return { ok: true, note: "Already sent." };
    if (msg.state === "answered") return { ok: false, error: "This message already has its final answer." };
    if (msg.replies >= MAX_REPLIES) return { ok: false, error: "Too many replies to one message." };
    // Recorded before sending, so a retry can't post it twice.
    this.rows("UPDATE messages SET answers=?, replies=replies+1, state=? WHERE id=?", JSON.stringify([...seen, hash]), final ? "answered" : msg.state, id);
    const undo = () => this.rows("UPDATE messages SET answers=?, replies=replies-1, state=? WHERE id=?", JSON.stringify(seen), msg.state, id);

    if (!final) {
      // Progress notes update one message in place instead of stacking up new ones.
      const note = text.length > 4000 ? text.slice(0, 3999) + "…" : text;
      if (msg.progress) {
        const r = await telegram(this.env, bot, "editMessageText", {
          chat_id: this.env.OWNER_ID, message_id: msg.progress, text: note, link_preview_options: { is_disabled: true },
        });
        if (r.ok || /not modified/i.test(String(r.description ?? ""))) {
          await this.typing(bot);
          return { ok: true };
        }
      }
      const r = await this.say(bot, note, msg.tg_id);
      if (!r.ok) {
        undo();
        return { ok: false, error: "Telegram didn't accept it. Try once more." };
      }
      if (Number.isSafeInteger(r.result?.message_id)) this.rows("UPDATE messages SET progress=? WHERE id=?", r.result.message_id, id);
      await this.typing(bot);
      return { ok: true };
    }

    const parts = format === "markdown" ? balanceFences(splitText(text, 3500)) : splitText(text);
    const answerId = this.rows<{ id: number }>(
      "INSERT INTO messages(role,text,created,state,buttons) VALUES('assistant',?,?,'sending',?) RETURNING id",
      text, Date.now(), buttons.length ? JSON.stringify(buttons) : null,
    )[0].id;
    const keyboard: Keyboard | undefined = buttons.length
      ? { inline_keyboard: buttons.map((b, i) => [{ text: b, callback_data: `qr:${answerId}:${i}` }]) }
      : undefined;
    for (let i = 0; i < parts.length; i++) {
      const first = i === 0;
      const extra = { keyboard: i === parts.length - 1 ? keyboard : undefined };
      let r = format === "markdown"
        ? await this.say(bot, markdownToTelegramHtml(parts[i]), first ? msg.tg_id : undefined, { ...extra, html: true })
        : await this.say(bot, parts[i], first ? msg.tg_id : undefined, extra);
      // Telegram refused the formatting: send that part as the plain text it came from.
      if (!r.ok && format === "markdown" && /entit|parse|tag/i.test(String(r.description ?? ""))) {
        r = await this.say(bot, parts[i], first ? msg.tg_id : undefined, extra);
      }
      if (!r.ok) {
        if (first) {
          undo();
          this.rows("DELETE FROM messages WHERE id=?", answerId);
        }
        return { ok: false, error: first ? "Telegram didn't accept it. Try once more." : "Only part of it was delivered. Don't resend it." };
      }
    }
    this.rows("UPDATE messages SET state='sent' WHERE id=?", answerId);
    // Tidy up: the progress message has done its job, and the 👀 becomes 👍.
    if (msg.progress) await telegram(this.env, bot, "deleteMessage", { chat_id: this.env.OWNER_ID, message_id: msg.progress });
    if (msg.tg_id && !msg.tapped) await this.react(bot, msg.tg_id, "👍");
    return { ok: true };
  }

  // ---- MCP: reply tool for every assistant, plus the wake-up event that Dot subscribes to ------------------------

  async rpc(bot: BotId, method: string, p: any): Promise<Rpc> {
    const tools = [
      {
        name: "telegram_reply",
        description:
          "Send your answer to Josh's Telegram message. Use the message_id from the telegram.message event. " +
          "Plain text by default. Set format to \"markdown\" to use bold, italics, inline code, code blocks, links, headings, bullets and > quotes. " +
          "Set final to false for a short progress note on long work: each note replaces the last one in a single message, so send as many as help. " +
          "On a final answer you may add buttons: up to 6 short quick replies (40 characters each). A tap sends that label back to you as Josh's next message. " +
          "Buttons are optional shortcuts, never a required step: Josh can always type instead.",
        inputSchema: {
          type: "object",
          properties: {
            message_id: { type: "integer" },
            text: { type: "string", maxLength: 40000 },
            final: { type: "boolean" },
            format: { type: "string", enum: ["plain", "markdown"] },
            buttons: { type: "array", items: { type: "string", maxLength: 40 }, maxItems: 6 },
          },
          required: ["message_id", "text"],
          additionalProperties: false,
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      {
        name: "telegram_waiting",
        description: "List Josh's Telegram messages from the last day that still have no final answer.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      },
    ];
    const event = {
      name: EVENT_NAME,
      description: "Josh sent a private Telegram message to this assistant. Answer it with telegram_reply.",
      delivery: ["webhook"],
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      payloadSchema: {
        type: "object",
        properties: { message_id: { type: "integer" }, message: { type: "string" }, earlier_messages: { type: "array", items: { type: "object" } } },
        required: ["message_id", "message"],
      },
    };
    const capabilities = { tools: {}, ...(bot === "dot" ? { events: {} } : {}) };
    switch (method) {
      case "initialize":
        return { result: { protocolVersion: typeof p.protocolVersion === "string" ? p.protocolVersion : "2025-06-18", capabilities, serverInfo: { name: "josh-telegram", version: "1.0.0" } } };
      case "server/discover":
        return { result: { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities } };
      case "ping":
        return { result: {} };
      case "tools/list":
        return { result: { tools } };
      case "tools/call": {
        const done = (r: unknown, isError = false) => ({ result: { content: [{ type: "text", text: JSON.stringify(r) }], isError } });
        const a = p.arguments ?? {};
        if (p.name === "telegram_waiting") {
          const stop = await stopStatus(this.env, bot);
          if (stop.stopped) return done({ error: stopMessage(bot, stop.reason, "waiting") }, true);
          const list = this.rows("SELECT id AS message_id, text AS message FROM messages WHERE role='user' AND state IN('waiting','late') AND created>? ORDER BY id LIMIT 20", Date.now() - 86400_000);
          return done({ waiting: list });
        }
        if (p.name === "telegram_reply") {
          if (!Number.isSafeInteger(a.message_id) || typeof a.text !== "string") return done({ error: "message_id and text are needed." }, true);
          const r = await this.reply(bot, a.message_id, a.text, a.final !== false, { format: a.format, buttons: a.buttons });
          return done(r, !r.ok);
        }
        return { error: { code: -32602, message: "Unknown tool" } };
      }
      case "events/list":
        return { result: { events: bot === "dot" ? [event] : [] } };
      case "events/subscribe":
        return bot === "dot" ? this.subscribe(p) : { error: { code: -32601, message: "Method not found" } };
      case "events/unsubscribe": {
        const url = p?.delivery?.url;
        const id = typeof url === "string" ? "sub_" + (await sha256(url)) : String(p?.id ?? p?.subscriptionId ?? "");
        this.rows("DELETE FROM subs WHERE id=?", id);
        return { result: {} };
      }
      default:
        return { error: { code: -32601, message: "Method not found" } };
    }
  }

  private async subscribe(p: any): Promise<Rpc> {
    if (p?.name !== EVENT_NAME || p?.delivery?.mode !== "webhook" || Object.keys(p.arguments ?? {}).length) {
      return { error: { code: -32602, message: "Invalid subscription" } };
    }
    const ttl = p.ttlMs;
    if (ttl != null && (!Number.isSafeInteger(ttl) || ttl < 10_000)) return { error: { code: -32602, message: "Invalid ttlMs" } };
    const failed: Rpc = { error: { code: -32015, message: "Callback verification did not complete.", data: { reason: "challenge_failed" } } };
    const url = allowedCallback(p.delivery.url);
    if (!url || !decodeWebhookSecret(p.delivery.secret)) {
      try {
        console.warn("dot: callback refused, host " + new URL(String(p.delivery.url)).hostname);
      } catch {
        console.warn("dot: callback refused");
      }
      return failed;
    }
    const id = "sub_" + (await sha256(p.delivery.url));
    const challenge = randomToken(24);
    const answer = await this.post(url.href, p.delivery.secret, id, "msg_verification_" + randomToken(12), { type: "verification", challenge });
    let echoed: unknown;
    try {
      echoed = answer.ok ? JSON.parse(answer.body)?.challenge : null;
    } catch {
      echoed = null;
    }
    if (typeof echoed !== "string" || !safeEqual(echoed, challenge)) return failed;
    const now = Date.now();
    // Kept past the renewal date we state, because missed renewals have silently cut Dot off before.
    this.rows(
      "INSERT INTO subs(id,url,secret,expires) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET secret=excluded.secret, expires=excluded.expires",
      id, url.href, p.delivery.secret, now + SUB_KEEP_MS,
    );
    return { result: { id, refreshBefore: new Date(now + Math.min(ttl ?? SUB_KEEP_MS, SUB_KEEP_MS)).toISOString(), cursor: null, truncated: false } };
  }

  private async post(url: string, secret: string, subId: string, eventId: string, data: unknown): Promise<{ ok: boolean; status: number; body: string }> {
    const body = JSON.stringify(data);
    try {
      const r = await fetch(url, {
        method: "POST", redirect: "manual", body,
        headers: await signedHeaders(secret, subId, eventId, body),
        signal: AbortSignal.timeout(8000),
      });
      const text = r.ok ? await readBoundedResponseText(r, 4096).catch(() => "") : "";
      if (!r.ok) void r.body?.cancel?.().catch(() => {});
      return { ok: r.ok, status: r.status, body: text };
    } catch {
      return { ok: false, status: 0, body: "" };
    }
  }

  private async emit(id: number, packet: { message_id: number; message: string; earlier_messages: unknown }): Promise<boolean> {
    const eventId = `msg_telegram_${id}`;
    const data = {
      eventId, name: EVENT_NAME, timestamp: new Date().toISOString(), cursor: null,
      data: { message_id: packet.message_id, message: packet.message, earlier_messages: packet.earlier_messages },
    };
    // Newest subscription first, and only one delivery, so Dot doesn't answer twice.
    for (const s of this.rows<{ id: string; url: string; secret: string }>("SELECT id,url,secret FROM subs WHERE expires>? ORDER BY expires DESC", Date.now())) {
      for (let attempt = 0; attempt < 3; attempt++) {
        const r = await this.post(s.url, s.secret, s.id, eventId, data);
        if (r.ok) return true;
        if (r.status === 410) this.rows("DELETE FROM subs WHERE id=?", s.id);
        if (r.status >= 400 && r.status < 500 && r.status !== 429) break;
        await new Promise((f) => setTimeout(f, 500 * 2 ** attempt));
      }
    }
    return false;
  }

  // ---- Sign-in for connectors: proven by a code sent to Josh's own Telegram --------------------------------------

  register(uris: string[]): string | null {
    const now = Date.now();
    this.rows("DELETE FROM clients WHERE created<? AND id NOT IN(SELECT client FROM grants)", now - 86400_000);
    if (this.rows<{ n: number }>("SELECT COUNT(*) n FROM clients")[0].n >= 50) return null;
    const id = randomToken(16);
    this.rows("INSERT INTO clients(id,uris,created) VALUES(?,?,?)", id, JSON.stringify(uris), now);
    return id;
  }

  knowsClient(id: string, redirect: string): boolean {
    const c = this.rows<{ uris: string }>("SELECT uris FROM clients WHERE id=?", id)[0];
    return !!c && (JSON.parse(c.uris) as string[]).includes(redirect);
  }

  async startSignIn(bot: BotId, client: string, redirect: string, challenge: string, state: string): Promise<{ ok: boolean; id?: string; error?: string }> {
    const now = Date.now();
    this.rows("DELETE FROM signins WHERE expires<?", now);
    if (this.rows<{ n: number }>("SELECT COUNT(*) n FROM signins")[0].n >= 3) {
      return { ok: false, error: "Too many sign-in attempts. Wait 10 minutes, then try again." };
    }
    const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 100_000_000).padStart(8, "0");
    const id = randomToken(24);
    this.rows(
      "INSERT INTO signins(id,client,redirect,challenge,state,code,expires) VALUES(?,?,?,?,?,?,?)",
      id, client, redirect, challenge, state, await sha256(id + code), now + 600_000,
    );
    const sent = await this.say(bot, `Sign-in code: ${code}\nIt connects ${new URL(redirect).hostname} to this chat. If you didn't just start this, ignore it.`);
    if (!sent.ok) {
      this.rows("DELETE FROM signins WHERE id=?", id);
      return { ok: false, error: "I couldn't send the code. Open the bot in Telegram, press Start, then try again." };
    }
    return { ok: true, id };
  }

  async finishSignIn(id: string, code: string): Promise<string | null> {
    this.rows("UPDATE signins SET tries=tries+1 WHERE id=?", id);
    const s = this.rows("SELECT * FROM signins WHERE id=?", id)[0];
    if (!s || s.expires < Date.now() || s.tries > 5) return null;
    if (!safeEqual(s.code, await sha256(id + code.trim()))) return null;
    // Used once: whoever deletes the row wins.
    if (!this.rows("DELETE FROM signins WHERE id=? RETURNING id", id).length) return null;
    const grant = randomToken();
    this.rows(
      "INSERT INTO grants(hash,kind,client,redirect,challenge,expires) VALUES(?,'code',?,?,?,?)",
      await sha256(grant), s.client, s.redirect, s.challenge, Date.now() + 120_000,
    );
    const to = new URL(s.redirect);
    to.searchParams.set("code", grant);
    if (s.state) to.searchParams.set("state", s.state);
    return to.href;
  }

  async exchange(f: Record<string, string>): Promise<Record<string, unknown> | null> {
    const now = Date.now();
    if (f.grant_type === "authorization_code") {
      const g = this.rows("DELETE FROM grants WHERE hash=? AND kind='code' RETURNING *", await sha256(f.code ?? ""))[0];
      if (!g || g.expires < now || g.client !== f.client_id || g.redirect !== f.redirect_uri) return null;
      if (!safeEqual(g.challenge, await sha256(f.code_verifier ?? ""))) return null;
    } else if (f.grant_type === "refresh_token") {
      // Not rotated, so a lost response can't lock an assistant out. Each use extends it.
      const h = await sha256(f.refresh_token ?? "");
      const g = this.rows("SELECT * FROM grants WHERE hash=? AND kind='refresh'", h)[0];
      if (!g || g.expires < now || g.client !== f.client_id) return null;
      this.rows("UPDATE grants SET expires=? WHERE hash=?", now + REFRESH_TTL_MS, h);
      return { access_token: await this.issue("access", f.client_id, ACCESS_TTL_MS), token_type: "Bearer", expires_in: ACCESS_TTL_MS / 1000, refresh_token: f.refresh_token };
    } else return null;
    return {
      access_token: await this.issue("access", f.client_id, ACCESS_TTL_MS),
      token_type: "Bearer",
      expires_in: ACCESS_TTL_MS / 1000,
      refresh_token: await this.issue("refresh", f.client_id, REFRESH_TTL_MS),
    };
  }

  private async issue(kind: string, client: string, ttl: number): Promise<string> {
    const t = randomToken();
    this.rows("DELETE FROM grants WHERE expires<?", Date.now());
    this.rows("INSERT INTO grants(hash,kind,client,expires) VALUES(?,?,?,?)", await sha256(t), kind, client, Date.now() + ttl);
    return t;
  }

  async checkAccess(t: string): Promise<boolean> {
    return this.rows("SELECT 1 FROM grants WHERE hash=? AND kind='access' AND expires>?", await sha256(t), Date.now()).length > 0;
  }
}
