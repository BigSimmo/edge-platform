import type { Env } from "./types";
import { redactSecrets, resolveSecret } from "./security";

export async function getApprovalTelegramToken(env: Env): Promise<string> {
  const approvalToken = await resolveSecret(undefined, env.SS_TELEGRAM_APPROVAL_BOT_TOKEN);
  if (approvalToken) return approvalToken;
  return await resolveSecret(env.TELEGRAM_BOT_TOKEN, env.SS_TELEGRAM_BOT_TOKEN);
}

export function getApprovalTelegramChatId(env: Env): string {
  return (env.TELEGRAM_APPROVAL_CHAT_ID || "").trim() || (env.TELEGRAM_CHAT_ID || "").trim();
}

const DEFAULT_TELEGRAM_TIMEOUT_MS = 10_000;
const MAX_RETRY_AFTER_SEC = 300;

function sanitizeTelegramError(raw: string, token: string): string {
  const withoutToken = token ? raw.split(token).join("[REDACTED]") : raw;
  return redactSecrets(withoutToken).slice(0, 160);
}

function clampRetryAfterSec(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return undefined;
  return Math.min(Math.ceil(raw), MAX_RETRY_AFTER_SEC);
}

function parseRetryAfterSec(resp: Response, errText: string): number | undefined {
  try {
    const body = JSON.parse(errText) as { parameters?: { retry_after?: unknown } } | null;
    const fromBody = clampRetryAfterSec(body?.parameters?.retry_after);
    if (fromBody !== undefined) return fromBody;
  } catch {
    // Non-JSON error body; fall through to Retry-After header.
  }
  const header = resp.headers.get("retry-after")?.trim() ?? "";
  if (/^\d+(?:\.\d+)?$/.test(header)) {
    return clampRetryAfterSec(Number(header));
  }
  return undefined;
}

export async function sendTelegramMessage(
  env: Env,
  text: string,
  options: { replyMarkup?: Record<string, unknown>; botToken?: string; chatId?: string; timeoutMs?: number } = {},
): Promise<{ ok: boolean; messageId?: number; error?: string; retryAfterSec?: number }> {
  const token = options.botToken ?? (await resolveSecret(env.TELEGRAM_BOT_TOKEN, env.SS_TELEGRAM_BOT_TOKEN));
  const chatId = (options.chatId ?? env.TELEGRAM_CHAT_ID ?? "").trim();
  if (!token || !chatId) {
    return { ok: false, error: "TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID not configured" };
  }
  const safeText = redactSecrets(text).slice(0, 3800);
  const timeoutMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TELEGRAM_TIMEOUT_MS;
  try {
    const payload: Record<string, unknown> = { chat_id: chatId, text: safeText };
    if (options.replyMarkup) {
      payload.reply_markup = options.replyMarkup;
    }
    const resp = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify(payload),
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => "");
      const retryAfterSec = resp.status === 429 ? parseRetryAfterSec(resp, errText) : undefined;
      return {
        ok: false,
        error: `Telegram HTTP ${resp.status}: ${sanitizeTelegramError(errText, token)}`,
        ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
      };
    }
    const data = (await resp.json().catch(() => null)) as { ok?: boolean; result?: { message_id?: number } } | null;
    return { ok: data?.ok !== false, messageId: data?.result?.message_id };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: sanitizeTelegramError(msg, token) };
  }
}

export async function sendApprovalTelegramMessage(
  env: Env,
  text: string,
  options: { replyMarkup?: Record<string, unknown> } = {},
): Promise<{ ok: boolean; messageId?: number; error?: string }> {
  const botToken = await getApprovalTelegramToken(env);
  const chatId = getApprovalTelegramChatId(env);
  return await sendTelegramMessage(env, text, { ...options, botToken, chatId });
}

export async function answerTelegramCallback(
  env: Env,
  callbackQueryId: string,
  text?: string,
): Promise<boolean> {
  const token = await getApprovalTelegramToken(env);
  if (!token || !callbackQueryId) return false;
  try {
    const resp = await fetch(`https://api.telegram.org/bot${token}/answerCallbackQuery`, {
      method: "POST",
      signal: AbortSignal.timeout(DEFAULT_TELEGRAM_TIMEOUT_MS),
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        callback_query_id: callbackQueryId,
        ...(text ? { text: redactSecrets(text).slice(0, 180) } : {}),
      }),
    });
    await resp.body?.cancel?.().catch(() => {});
    return resp.ok;
  } catch {
    return false;
  }
}

export async function editApprovalTelegramMessage(
  env: Env,
  chatId: string,
  messageId: number,
  text: string,
  replyMarkup: Record<string, unknown> = { inline_keyboard: [] },
): Promise<boolean> {
  const token = await getApprovalTelegramToken(env);
  if (!token || !chatId || !Number.isFinite(messageId)) return false;
  try {
    const resp = await fetch(`https://api.telegram.org/bot${token}/editMessageText`, {
      method: "POST",
      signal: AbortSignal.timeout(DEFAULT_TELEGRAM_TIMEOUT_MS),
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        chat_id: chatId,
        message_id: Math.trunc(messageId),
        text: redactSecrets(text).slice(0, 3800),
        reply_markup: replyMarkup,
      }),
    });
    await resp.body?.cancel?.().catch(() => {});
    return resp.ok;
  } catch {
    return false;
  }
}

/** Shows "typing…" in the approval chat while slow work runs. Best effort: a failure changes nothing. */
export async function sendApprovalChatAction(env: Env, action: "typing" | "upload_document" = "typing"): Promise<boolean> {
  const token = await getApprovalTelegramToken(env);
  const chatId = getApprovalTelegramChatId(env);
  if (!token || !chatId) return false;
  try {
    const resp = await fetch(`https://api.telegram.org/bot${token}/sendChatAction`, {
      method: "POST",
      signal: AbortSignal.timeout(DEFAULT_TELEGRAM_TIMEOUT_MS),
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ chat_id: chatId, action }),
    });
    await resp.body?.cancel?.().catch(() => {});
    return resp.ok;
  } catch {
    return false;
  }
}
