import type { Env, IntakeMessage } from "./types";
import { LibraryHidesError, LibraryUncheckedError, checkInGateway, readLibraryHides, searchLibrary, showLibraryChunks } from "./libraryHides";
import {
  jsonResponse,
  matchesClinicalPolicy,
  matchesStrictPhiPolicy,
  redactSecrets,
  timingSafeEqualStr,
  validatePcMailCommand,
} from "./security";
import { getHubState } from "./state";
import {
  answerTelegramCallback,
  buildMonitorTargetsAsync,
  deliverItemToPaperclip,
  deliverPcMailCommand,
  editApprovalTelegramMessage,
  getApprovalTelegramChatId,
  getApprovalTelegramToken,
  probeEndpoint,
  sendApprovalTelegramMessage,
} from "./monitor";
import { ensureOpsSchema, logMonitorHistory, logWebhookAudit } from "./opsDb";
import { collectHealth } from "./health";
import { isSwitchboardExpectedRunning, switchboardWatchdogPanel } from "./hubPanels";
import { isRetiredMonitorTarget } from "./monitorStatus";
import { renderStatusCard, type StatusCardInput } from "./statusCard";
import { readSwitchboardWatch } from "./switchboardMonitor";
import { transcribeAndStructureVoice } from "./voice";
import { sendApprovalChatAction } from "./telegram";
import { heldByStop, KV_SAME_KEY_WAIT_MS, readEstopState, readStopGate, releaseGlobalEstop, resumeButtonData, setGlobalEstop, STOP_CHANGED, STOP_NOT_SET, STOP_UNREADABLE } from "./estop";

const MAX_TELEGRAM_AUDIO_BYTES = 8 * 1024 * 1024;
const KILL_SWITCH_KEY = "config:remote_pc_bridge_enabled";
const AUDIT_TTL_SECONDS = 30 * 24 * 3600;
const VOICE_DRAFT_TTL_SECONDS = 3600;
const ALLOWED_PC_TRIGGERS = new Set(["run_catchup", "refresh_brief", "check_shifts", "sync_archive"]);

interface KillSwitchState {
  remote_pc_bridge_enabled: boolean;
  updated_at: string;
  updated_by: string;
}

interface VoiceDraftRecord {
  id: string;
  title: string;
  body: string;
  transcript: string;
  priority: IntakeMessage["priority"];
  createdAt: string;
}

// Lower case. The dedicated hub bot, and the shared bot it replaces.
const HUB_BOT_USERNAMES = new Set(["hubstop_8391_bot", "joshs_antigravity_bot"]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function extractNumericIdString(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(Math.trunc(value));
  }
  if (typeof value === "string") {
    return value.trim();
  }
  return "";
}

async function verifyDmLock(
  env: Env,
  sourceKind: "message" | "callback_query",
  msgObj: Record<string, unknown> | null,
  fromObj: Record<string, unknown> | null,
): Promise<{ ok: true; dmId: string; chatId: string; fromId: string; by: string } | { ok: false; response: Response }> {
  const expectedDmId = getApprovalTelegramChatId(env);
  const chatObj = asRecord(msgObj?.chat);
  const chatId = extractNumericIdString(chatObj?.id);
  const fromId = extractNumericIdString(fromObj?.id);
  const eventId = `wh_telegram_${crypto.randomUUID()}`;

  if (!expectedDmId || expectedDmId.startsWith("-") || !chatId || !timingSafeEqualStr(chatId, expectedDmId)) {
    await getHubState(env).recordWebhook({
      id: eventId,
      received_at: new Date().toISOString(),
      source: "telegram",
      event_type: `${sourceKind}.forbidden_chat`,
      accepted: 0,
      reason: "forbidden_chat",
      summary: `Rejected Telegram ${sourceKind} from unexpected chat_id=${chatId || "missing"}`,
    });
    return {
      ok: false,
      response: jsonResponse({ error: "forbidden_chat", detail: "Chat ID mismatch" }, 403),
    };
  }

  if (!fromId || !timingSafeEqualStr(fromId, expectedDmId)) {
    await getHubState(env).recordWebhook({
      id: eventId,
      received_at: new Date().toISOString(),
      source: "telegram",
      event_type: `${sourceKind}.forbidden_user`,
      accepted: 0,
      reason: "forbidden_user",
      summary: `Rejected Telegram ${sourceKind} from unauthorized from.id=${fromId || "missing"}`,
    });
    return {
      ok: false,
      response: jsonResponse({ error: "forbidden_user", detail: "Approver user ID mismatch" }, 403),
    };
  }

  const by = asString(fromObj?.username) || `tg:${fromId}`;
  return { ok: true, dmId: expectedDmId, chatId, fromId, by };
}

async function readKillSwitchState(env: Env): Promise<KillSwitchState> {
  if (!env.OAUTH_KV) {
    return { remote_pc_bridge_enabled: false, updated_at: "", updated_by: "kv_unavailable" };
  }
  let raw: string | null;
  try {
    raw = await env.OAUTH_KV.get(KILL_SWITCH_KEY);
  } catch {
    return { remote_pc_bridge_enabled: false, updated_at: "", updated_by: "kv_read_error" };
  }
  if (raw === null) {
    return { remote_pc_bridge_enabled: true, updated_at: "", updated_by: "default" };
  }
  if (raw === "false") {
    return { remote_pc_bridge_enabled: false, updated_at: "", updated_by: "legacy" };
  }
  if (raw === "true") {
    return { remote_pc_bridge_enabled: true, updated_at: "", updated_by: "legacy" };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { remote_pc_bridge_enabled: false, updated_at: "", updated_by: "corrupt_fail_closed" };
    }
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.remote_pc_bridge_enabled !== "boolean") {
      return { remote_pc_bridge_enabled: false, updated_at: "", updated_by: "corrupt_fail_closed" };
    }
    return {
      remote_pc_bridge_enabled: obj.remote_pc_bridge_enabled,
      updated_at: typeof obj.updated_at === "string" ? obj.updated_at : "",
      updated_by: typeof obj.updated_by === "string" ? obj.updated_by : "unknown",
    };
  } catch {
    // Fail-closed on corrupt/unparseable KV value
    return {
      remote_pc_bridge_enabled: false,
      updated_at: "",
      updated_by: "corrupt_fail_closed",
    };
  }
}

const NO_STOP_SET = "The emergency stop isn't on, so nothing was changed. If you have only just pressed Stop, wait a few minutes and send /status. To switch a paused PC link back on, send /restore.";
const HELD_BY_STOP = "The emergency stop is on, so nothing was changed. Send /go first if you want to resume.";

async function writeKillSwitchState(
  env: Env,
  enabled: boolean,
  dmId: string,
): Promise<{ ok: true; state: KillSwitchState } | { ok: false; error: string }> {
  if (!env.OAUTH_KV) {
    return { ok: false, error: "OAUTH_KV binding is not configured" };
  }
  const t0 = Date.now();
  const now = new Date().toISOString();
  const state: KillSwitchState = {
    remote_pc_bridge_enabled: enabled,
    updated_at: now,
    updated_by: `telegram:${dmId}`,
  };
  await env.OAUTH_KV.put(KILL_SWITCH_KEY, JSON.stringify(state));

  // Match the 6-field metadata-only audit schema in cloudflare-mcp-gateway/src/admin.ts
  const auditEntry = {
    timestamp: now,
    scope: "admin",
    tool_name: enabled ? "kill_switch_enable" : "kill_switch_disable",
    target: "telegram",
    status: "ok",
    latency_ms: Math.max(0, Date.now() - t0),
  };
  const auditKey = `audit:${Date.now().toString().padStart(15, "0")}:${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  await env.OAUTH_KV.put(auditKey, JSON.stringify(auditEntry), {
    expirationTtl: AUDIT_TTL_SECONDS,
  });

  return { ok: true, state };
}

async function readDayOfChecks(env: Env, nowMs: number): Promise<Pick<StatusCardInput, "failures" | "alerts">> {
  try {
    const db = await ensureOpsSchema(env);
    if (!db) return { failures: null, alerts: null };
    const cutoffIso = new Date(nowMs - 24 * 3600 * 1000).toISOString();
    const [rows, whRow] = await Promise.all([
      db
        .prepare("SELECT target, COUNT(*) AS checks, SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS bad FROM monitor_history WHERE checked_at >= ? GROUP BY target")
        .bind(cutoffIso)
        .all<{ target: string; checks: number; bad: number }>(),
      db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM webhook_audit WHERE (reason LIKE '%error%' OR event_type LIKE '%error%' OR triage_urgency = 'critical') AND received_at >= ?",
        )
        .bind(cutoffIso)
        .first<{ cnt?: number }>(),
    ]);
    const live = (rows.results ?? []).filter((r) => !isRetiredMonitorTarget(r.target));
    return {
      failures: {
        checks: live.reduce((sum, r) => sum + Number(r.checks), 0),
        byTarget: live.map((r) => ({ target: r.target, count: Number(r.bad) })).filter((r) => r.count > 0).sort((a, b) => b.count - a.count),
      },
      alerts: Number(whRow?.cnt ?? 0),
    };
  } catch {
    return { failures: null, alerts: null };
  }
}

async function switchboardState(env: Env, nowMs: number): Promise<StatusCardInput["switchboard"]> {
  if (!isSwitchboardExpectedRunning(env.SWITCHBOARD_EXPECT_RUNNING)) return { off: true, problem: null };
  const watch = await readSwitchboardWatch(env, nowMs);
  if (!watch.heartbeat) return null;
  if (switchboardWatchdogPanel(watch.heartbeat, nowMs)) return { off: false, problem: "Switchboard: no sign of life for five minutes or more" };
  return { off: false, problem: watch.backupOverdue ? "Switchboard: no backup for more than two days" : null };
}

/** The stop and the services must still show when a slow part doesn't answer. */
async function within<T>(ms: number, work: () => Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([work(), new Promise<null>((done) => { timer = setTimeout(() => done(null), ms); })]);
  } catch {
    return null;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

async function buildStatusCard(env: Env, recheck: boolean): Promise<string> {
  const state = getHubState(env);
  if (recheck) {
    const targets = await buildMonitorTargetsAsync(env);
    const results = await Promise.all(targets.map((t) => probeEndpoint(t, env)));
    for (const r of results) {
      await state.updateMonitorResult(r, { lookOnly: true });
    }
    await logMonitorHistory(env, results);
  }

  const nowMs = Date.now();
  const [summary, killSwitch, estop, day, health, switchboard] = await Promise.all([
    state.getSummary(),
    readKillSwitchState(env),
    readStopGate(env),
    readDayOfChecks(env, nowMs),
    within(8_000, () => collectHealth(env, { nowMs, persist: false })),
    within(5_000, () => switchboardState(env, nowMs)),
  ]);

  const estopText = estop.corrupt
    ? `CORRUPT (STOP — fail-closed: ${estop.reason})`
    : estop.stopped
      ? !estop.state?.active || estop.expired
        ? `ACTIVE (${estop.reason || "stop just pressed, or newest stop could not be checked"})`
        : `ACTIVE (${estop.state.mode || "until_cleared"}, ${estop.effective_expiry ? `expires ${estop.effective_expiry}` : "holds until you lift it"})`
      : "CLEAR";

  const card = renderStatusCard({
    nowMs,
    recheck,
    estopText,
    stopped: estop.stopped || estop.corrupt === true,
    pcCommands: { allowed: killSwitch.remote_pc_bridge_enabled, unreadable: killSwitch.updated_by === "corrupt_fail_closed" },
    monitors: summary.monitors,
    health,
    ...day,
    switchboard,
  });
  return redactSecrets(card).slice(0, 3600);
}

const STATUS_KEYBOARD = {
  inline_keyboard: [[{ text: "🔄 Re-check Now", callback_data: "bot:status:recheck" }]],
};

const PC_KEYBOARD = {
  inline_keyboard: [
    [
      { text: "🔄 Run Catch-up", callback_data: "bot:pc:run_catchup" },
      { text: "📋 Refresh Brief", callback_data: "bot:pc:refresh_brief" },
    ],
    [
      { text: "🗓 Check Shifts", callback_data: "bot:pc:check_shifts" },
      { text: "🗄 Sync Archive", callback_data: "bot:pc:sync_archive" },
    ],
    [{ text: "Cancel", callback_data: "bot:cancel" }],
  ],
};

function buildHelpText(): string {
  return [
    "Edge Hub DM Commands:",
    "/status — What needs a look, the emergency stop, your PC, agents and services",
    "/stop [reason] — Engage global emergency stop (holds until you /go, 12h reminder)",
    "/go — Clear global emergency stop and resume agents (with confirmation)",
    "/rag <question> — Ask public clinical guidelines (non-patient only)",
    "/pc — Trigger allowlisted PC Outlook/mail actions (Draft-Only)",
    "/kill — Pause remote PC bridge (with confirmation)",
    "/restore — Resume remote PC bridge (with confirmation)",
    "/help — Show this command menu",
    "",
    "Voice tip: Send a voice note (non-clinical only) to transcribe and file it to Paperclip or Edge Inbox.",
  ].join("\n");
}

function formatRagAnswer(raw: Record<string, unknown>): string {
  const choices = Array.isArray(raw.choices) ? (raw.choices as Array<{ message?: { content?: unknown } }>) : [];
  const choiceContent = typeof choices[0]?.message?.content === "string" ? choices[0].message.content : "";
  const directResponse = typeof raw.response === "string" ? raw.response : "";
  const answerText = redactSecrets((choiceContent || directResponse).trim());

  const chunks = Array.isArray(raw.chunks) ? (raw.chunks as Array<Record<string, unknown>>) : [];
  const sources: string[] = [];
  const seen = new Set<string>();
  for (const chunk of chunks) {
    const item = asRecord(chunk.item);
    const meta = asRecord(item?.metadata);
    const title = asString(meta?.title) || asString(meta?.doc_id) || asString(item?.key) || asString(chunk.filename);
    if (title && !seen.has(title)) {
      seen.add(title);
      sources.push(redactSecrets(title).slice(0, 120));
    }
    if (sources.length >= 5) break;
  }

  // The sources always fit: a long answer is shortened, not the list that lets Josh check it.
  const sourcesBlock = sources.length > 0 ? `Sources:\n${sources.map((s) => `- ${s}`).join("\n")}` : "";
  const budget = 3600 - (sourcesBlock ? sourcesBlock.length + 2 : 0);
  const parts: string[] = [];
  if (answerText) {
    parts.push(answerText.length > budget ? `${answerText.slice(0, budget - 22).trimEnd()}… (answer shortened)` : answerText);
  } else if (chunks.length > 0) {
    const snippets = chunks
      .slice(0, 3)
      .map((c, idx) => `${idx + 1}. ${redactSecrets(asString(c.text)).slice(0, 450)}`)
      .filter(Boolean);
    parts.push(snippets.join("\n\n"));
  } else {
    parts.push("No matching public guidelines found in josh-public-rag.");
  }

  if (sourcesBlock) parts.push(sourcesBlock);

  return redactSecrets(parts.join("\n\n")).slice(0, 3600);
}

async function handleRagCommand(env: Env, question: string): Promise<{ blocked?: boolean }> {
  const trimmed = redactSecrets(question.trim());
  if (!trimmed) {
    await sendApprovalTelegramMessage(
      env,
      "Usage: /rag <non-patient clinical question>\nExample: /rag lithium monitoring intervals",
    );
    return {};
  }

  if (matchesClinicalPolicy(trimmed)) {
    const now = new Date().toISOString();
    const eventId = `wh_telegram_rag_block_${crypto.randomUUID()}`;
    await getHubState(env).recordWebhook({
      id: eventId,
      received_at: now,
      source: "telegram",
      event_type: "command.rag_blocked",
      accepted: 0,
      reason: "blocked_clinical_policy",
      summary: "Blocked /rag query matching clinical privacy policy",
    });
    await logWebhookAudit(env, {
      id: eventId,
      received_at: now,
      source: "telegram",
      event_type: "command.rag_blocked",
      accepted: 0,
      reason: "blocked_clinical_policy",
      triage_urgency: "high",
      triage_summary: "Blocked /rag query matching clinical privacy policy",
    });
    await sendApprovalTelegramMessage(
      env,
      "Blocked: clinical/patient identifiers or internal WA Health material are not permitted on Public RAG.",
    );
    return { blocked: true };
  }

  if (!env.PUBLIC_RAG_SEARCH) {
    await sendApprovalTelegramMessage(env, "Public RAG search binding is not configured.");
    return {};
  }

  await sendApprovalChatAction(env);
  try {
    const hides = await readLibraryHides(env);
    const places = 5;
    const retrieval = { max_num_results: places, return_on_failure: false };
    const answersOn = (env.RAG_WRITTEN_ANSWERS ?? "").trim().toLowerCase() === "on";
    const answersOff = !answersOn;
    const passagesOnly = async (): Promise<Record<string, unknown>> => ({
      chunks: await searchLibrary(hides, places, (max_num_results) =>
        env.PUBLIC_RAG_SEARCH!.search({ query: trimmed, ai_search_options: { retrieval: { ...retrieval, max_num_results } } }), env),
    });
    let res = answersOff
      ? await passagesOnly()
      : ((await env.PUBLIC_RAG_SEARCH.chatCompletions({
          messages: [{ role: "user", content: trimmed }],
          ai_search_options: { retrieval },
        })) as Record<string, unknown>);
    // An answer written with a hidden document in view may repeat its wrong steps or doses. One with no sources, or a source
    // with no name, can't be checked for that. In all these cases only the passages from named sources are shown.
    // The same goes for one written with a wrong passage in view.
    if (!answersOff) {
      const shown = showLibraryChunks(hides, res.chunks);
      const checked = await checkInGateway(env, hides, shown.chunks.filter((chunk) => typeof chunk.text === "string"));
      const same = checked.length === shown.chunks.length && checked.every((chunk, i) => chunk.text === shown.chunks[i].text);
      if (!shown.complete || !same || shown.chunks.length === 0) res = shown.hidden > 0 ? await passagesOnly() : { chunks: checked };
      const choices = Array.isArray(res.choices) ? res.choices : [];
      const chunks = Array.isArray(res.chunks) ? res.chunks : [];
      const hasAnswer =
        Boolean(typeof res.response === "string" && res.response.trim()) ||
        Boolean(typeof (choices[0] as { message?: { content?: unknown } } | undefined)?.message?.content === "string");
      if (!hasAnswer && chunks.length === 0) {
        res = await passagesOnly();
      }
    }
    const formatted = answersOff
      ? `Written answers are off. These are passages only: check the patient group and the dose in the original.\n\n${formatRagAnswer(res)}`
      : formatRagAnswer(res);
    if (matchesStrictPhiPolicy(formatted)) {
      await sendApprovalTelegramMessage(
        env,
        "Blocked: Public RAG output triggered clinical privacy policy guard.",
      );
      return { blocked: true };
    }
    await sendApprovalTelegramMessage(env, formatted);
  } catch (err) {
    if (err instanceof LibraryUncheckedError) {
      await sendApprovalTelegramMessage(env, "The library couldn't be checked just now, so nothing is shown. Try again, or open the original documents.");
      return {};
    }
    if (err instanceof LibraryHidesError) {
      await sendApprovalTelegramMessage(env, "The library is paused: the list of its wrong pages can't be read, so nothing is shown. Open the original documents instead.");
      return {};
    }
    const detail = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 180);
    await sendApprovalTelegramMessage(env, `Public RAG query failed: ${detail}`);
  }
  return {};
}

async function handleVoiceMessage(
  env: Env,
  mediaObj: Record<string, unknown>,
  fromId: string,
): Promise<Response> {
  if (await heldByStop(env)) {
    await sendApprovalTelegramMessage(env, HELD_BY_STOP);
    return jsonResponse({ ok: true, handled: "voice_held" });
  }
  const fileId = asString(mediaObj.file_id);
  const rawSize = typeof mediaObj.file_size === "number" ? mediaObj.file_size : 0;
  if (!fileId) {
    await sendApprovalTelegramMessage(env, "Could not read voice file metadata from Telegram.");
    return jsonResponse({ ok: true, handled: "voice_invalid" });
  }
  if (rawSize > MAX_TELEGRAM_AUDIO_BYTES) {
    await sendApprovalTelegramMessage(env, "Voice note exceeds the 8 MiB limit and was not processed.");
    return jsonResponse({ ok: true, handled: "voice_too_large" });
  }

  const token = await getApprovalTelegramToken(env);
  if (!token) {
    await sendApprovalTelegramMessage(env, "Telegram approval bot token is not configured.");
    return jsonResponse({ ok: true, handled: "voice_unconfigured" });
  }

  let filePath = "";
  try {
    const metaResp = await fetch(
      `https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(fileId)}`,
    );
    const metaJson = (await metaResp.json().catch(() => null)) as {
      ok?: boolean;
      result?: { file_path?: string; file_size?: number };
    } | null;
    if (!metaResp.ok || metaJson?.ok === false || !metaJson?.result?.file_path) {
      await sendApprovalTelegramMessage(env, "Failed to fetch voice note path from Telegram.");
      return jsonResponse({ ok: true, handled: "voice_getfile_failed" });
    }
    if (typeof metaJson.result.file_size === "number" && metaJson.result.file_size > MAX_TELEGRAM_AUDIO_BYTES) {
      await sendApprovalTelegramMessage(env, "Voice note exceeds the 8 MiB limit and was not processed.");
      return jsonResponse({ ok: true, handled: "voice_too_large" });
    }
    filePath = metaJson.result.file_path.trim();
  } catch {
    await sendApprovalTelegramMessage(env, "Error contacting Telegram getFile.");
    return jsonResponse({ ok: true, handled: "voice_getfile_error" });
  }

  if (!filePath || filePath.includes("..") || /^https?:\/\//i.test(filePath)) {
    await sendApprovalTelegramMessage(env, "Rejected unsafe Telegram file path.");
    return jsonResponse({ ok: true, handled: "voice_unsafe_path" });
  }

  let audioBytes: Uint8Array;
  try {
    const cleanPath = filePath.replace(/^\/+/, "");
    const fileResp = await fetch(`https://api.telegram.org/file/bot${token}/${cleanPath}`);
    if (!fileResp.ok) {
      await sendApprovalTelegramMessage(env, `Failed to download voice note (HTTP ${fileResp.status}).`);
      return jsonResponse({ ok: true, handled: "voice_download_failed" });
    }
    const buf = await fileResp.arrayBuffer();
    if (buf.byteLength === 0 || buf.byteLength > MAX_TELEGRAM_AUDIO_BYTES) {
      await sendApprovalTelegramMessage(env, "Downloaded voice note is empty or exceeds 8 MiB.");
      return jsonResponse({ ok: true, handled: "voice_size_invalid" });
    }
    audioBytes = new Uint8Array(buf);
  } catch {
    await sendApprovalTelegramMessage(env, "Error downloading voice note audio.");
    return jsonResponse({ ok: true, handled: "voice_download_error" });
  }

  await sendApprovalChatAction(env);
  const processed = await transcribeAndStructureVoice(env, audioBytes);
  if (!processed.ok) {
    if (processed.error === "blocked_clinical_policy") {
      const now = new Date().toISOString();
      const eventId = `wh_telegram_voice_block_${crypto.randomUUID()}`;
      await getHubState(env).recordWebhook({
        id: eventId,
        received_at: now,
        source: "telegram",
        event_type: "voice.blocked_clinical_policy",
        accepted: 0,
        reason: "blocked_clinical_policy",
        summary: `Blocked Telegram voice note from tg:${fromId} (zero transcript stored)`,
      });
      await logWebhookAudit(env, {
        id: eventId,
        received_at: now,
        source: "telegram",
        event_type: "voice.blocked_clinical_policy",
        accepted: 0,
        reason: "blocked_clinical_policy",
        triage_urgency: "high",
        triage_summary: "Blocked Telegram voice note (clinical policy guard, zero transcript stored)",
      });
      await sendApprovalTelegramMessage(
        env,
        "Blocked: voice note appears to contain clinical/patient or WA Health content and was NOT stored or queued.",
      );
      return jsonResponse({ ok: true, blocked: true, reason: "blocked_clinical_policy" });
    }
    await sendApprovalTelegramMessage(env, `Could not process voice note (${processed.error}): ${processed.detail}`);
    return jsonResponse({ ok: true, handled: "voice_error", error: processed.error });
  }

  const draftId = crypto.randomUUID().replace(/-/g, "").slice(0, 20);
  const draft: VoiceDraftRecord = {
    id: draftId,
    title: processed.structured.title,
    body: `${processed.structured.body}\n\n[Transcript]: ${processed.transcript}`.slice(0, 3500),
    transcript: processed.transcript,
    priority: processed.structured.priority,
    createdAt: new Date().toISOString(),
  };

  const draftKv = env.OAUTH_KV ?? env.BACKUPS_KV;
  if (!draftKv) {
    throw new Error("KV namespace unavailable for voice draft");
  }
  await draftKv.put(`tg_voice_draft:${draftId}`, JSON.stringify(draft), {
    expirationTtl: VOICE_DRAFT_TTL_SECONDS,
  });

  const cardText = redactSecrets(
    [
      "Voice Note Draft",
      `Title: ${draft.title}`,
      `Priority: ${draft.priority}`,
      `Details: ${processed.structured.body}`,
      `Transcript: ${processed.transcript}`,
    ].join("\n"),
  ).slice(0, 3600);

  await sendApprovalTelegramMessage(env, cardText, {
    replyMarkup: {
      inline_keyboard: [
        [
          { text: "📌 Send to Paperclip", callback_data: `bot:voice:paperclip:${draftId}`, style: "primary" },
          { text: "📥 Save to Inbox", callback_data: `bot:voice:inbox:${draftId}` },
        ],
        [{ text: "🗑 Discard", callback_data: `bot:voice:discard:${draftId}` }],
      ],
    },
  });

  return jsonResponse({ ok: true, handled: "voice_draft", draftId });
}

export async function handleBotMessage(env: Env, msgObj: Record<string, unknown>): Promise<Response> {
  const fromObj = asRecord(msgObj.from);
  const lock = await verifyDmLock(env, "message", msgObj, fromObj);
  if (!lock.ok) {
    return lock.response;
  }

  const voiceObj = asRecord(msgObj.voice) || asRecord(msgObj.audio);
  if (voiceObj) {
    return handleVoiceMessage(env, voiceObj, lock.fromId);
  }

  const text = asString(msgObj.text);
  if (!text) {
    return jsonResponse({ ok: true, ignored: true, reason: "no_text_or_voice" });
  }

  const cmdMatch = /^\/([a-z0-9_]+)(?:@([a-z0-9_]+))?(?:\s+([\s\S]*))?$/i.exec(text);
  if (!cmdMatch) {
    await sendApprovalTelegramMessage(
      env,
      "Send /help for commands (/status, /stop, /go, /rag, /pc, /kill, /restore), or send a non-clinical voice note.",
    );
    return jsonResponse({ ok: true, handled: "hint" });
  }

  const cmd = cmdMatch[1].toLowerCase();
  const mention = (cmdMatch[2] || "").toLowerCase();
  if (mention && !HUB_BOT_USERNAMES.has(mention)) {
    return jsonResponse({ ok: true, ignored: true, reason: "other_bot_mention" });
  }
  const arg = cmdMatch[3] || "";

  switch (cmd) {
    case "start":
    case "help": {
      await sendApprovalTelegramMessage(env, buildHelpText());
      return jsonResponse({ ok: true, handled: cmd });
    }
    case "status": {
      const card = await buildStatusCard(env, false);
      await sendApprovalTelegramMessage(env, card, { replyMarkup: STATUS_KEYBOARD });
      return jsonResponse({ ok: true, handled: "status" });
    }
    case "stop": {
      const current = await readStopGate(env);
      const currentLabel = current.corrupt
        ? "CORRUPT (STOP)"
        : current.stopped
          ? !current.state?.active || current.expired
            ? `ACTIVE (${current.reason || "pending/unchecked"})`
            : `ACTIVE (${current.state.stop_id || "estop"})`
          : "CLEAR";
      const customReason = redactSecrets(arg.trim()).slice(0, 300);
      let confirmData = "bot:estop:stop:confirm";
      if (customReason && env.OAUTH_KV) {
        const rid = crypto.randomUUID().replace(/-/g, "").slice(0, 10);
        await env.OAUTH_KV.put(`estop:pending_reason:${rid}`, customReason, { expirationTtl: 600 });
        confirmData = `bot:estop:stop:confirm:${rid}`;
      }
      const reasonLine = customReason ? `\nReason: ${customReason}` : "\nReason: Manual emergency stop";
      const prompt = `Global ESTOP is currently ${currentLabel}.${reasonLine}\nConfirm engaging Global ESTOP (holds until /go, never auto-clears, 12h reminder)?`;
      await sendApprovalTelegramMessage(env, prompt, {
        replyMarkup: {
          inline_keyboard: [
            [
              { text: "🛑 Confirm Global STOP", callback_data: confirmData, style: "danger" },
              { text: "Cancel", callback_data: "bot:cancel" },
            ],
          ],
        },
      });
      return jsonResponse({ ok: true, handled: "stop" });
    }
    case "go": {
      const current = await readEstopState(env);
      if (!current.stopped && !current.expired) {
        await sendApprovalTelegramMessage(env, NO_STOP_SET);
        return jsonResponse({ ok: true, handled: "go", stopped: false });
      }
      const currentLabel = current.corrupt
        ? "CORRUPT (STOP)"
        : current.stopped
          ? `ACTIVE (${current.state?.stop_id || "estop"})`
          : "CLEAR";
      const prompt = `Global ESTOP is currently ${currentLabel}.\nConfirm clearing Global ESTOP and resuming agents?`;
      await sendApprovalTelegramMessage(env, prompt, {
        replyMarkup: {
          inline_keyboard: [
            [
              { text: "✅ Confirm Resume (/go)", callback_data: await resumeButtonData(current), style: "success" },
              { text: "Cancel", callback_data: "bot:cancel" },
            ],
          ],
        },
      });
      return jsonResponse({ ok: true, handled: "go" });
    }
    case "kill":
    case "restore": {
      if (cmd === "restore" && (await heldByStop(env))) {
        await sendApprovalTelegramMessage(env, HELD_BY_STOP);
        return jsonResponse({ ok: true, handled: cmd, held: true });
      }
      const current = await readKillSwitchState(env);
      const currentLabel = current.remote_pc_bridge_enabled ? "ENABLED" : "PAUSED (KILLED)";
      const prompt =
        cmd === "kill"
          ? `Remote PC Bridge is currently ${currentLabel}.\nConfirm pausing all remote PC bridge tool calls?`
          : `Remote PC Bridge is currently ${currentLabel}.\nConfirm restoring remote PC bridge tool calls?`;
      const confirmBtn =
        cmd === "kill"
          ? { text: "⚠️ Confirm Kill Switch", callback_data: "bot:kill:confirm", style: "danger" }
          : { text: "✅ Confirm Restore", callback_data: "bot:restore:confirm", style: "success" };
      await sendApprovalTelegramMessage(env, prompt, {
        replyMarkup: { inline_keyboard: [[confirmBtn, { text: "Cancel", callback_data: "bot:cancel" }]] },
      });
      return jsonResponse({ ok: true, handled: cmd });
    }
    case "rag": {
      const ragRes = await handleRagCommand(env, arg);
      return jsonResponse({ ok: true, handled: "rag", blocked: Boolean(ragRes.blocked) });
    }
    case "pc": {
      if (await heldByStop(env)) {
        await sendApprovalTelegramMessage(env, HELD_BY_STOP);
        return jsonResponse({ ok: true, handled: "pc", held: true });
      }
      await sendApprovalTelegramMessage(
        env,
        "Select an allowlisted non-patient PC Outlook/mail action (Draft-Only):",
        { replyMarkup: PC_KEYBOARD },
      );
      return jsonResponse({ ok: true, handled: "pc" });
    }
    default: {
      await sendApprovalTelegramMessage(env, `Unknown command '/${cmd}'.\n\n${buildHelpText()}`);
      return jsonResponse({ ok: true, handled: "unknown_command", command: cmd });
    }
  }
}

export async function handleBotCallbackQuery(env: Env, cq: Record<string, unknown>): Promise<Response> {
  const msgObj = asRecord(cq.message);
  const fromObj = asRecord(cq.from);
  const lock = await verifyDmLock(env, "callback_query", msgObj, fromObj);
  if (!lock.ok) {
    return lock.response;
  }

  const data = asString(cq.data);
  const callbackQueryId = asString(cq.id);
  const rawMessageId = msgObj?.message_id;
  const messageId = typeof rawMessageId === "number" && Number.isFinite(rawMessageId) ? Math.trunc(rawMessageId) : null;

  const finishCallback = async (
    toast: string,
    newText: string,
    replyMarkup: Record<string, unknown> = { inline_keyboard: [] },
  ) => {
    const callbackAnswered = callbackQueryId ? await answerTelegramCallback(env, callbackQueryId, toast) : false;
    const messageEdited =
      messageId !== null ? await editApprovalTelegramMessage(env, lock.chatId, messageId, newText, replyMarkup) : false;
    return { callbackAnswered, messageEdited };
  };

  if (data === "bot:cancel") {
    const { callbackAnswered, messageEdited } = await finishCallback("Cancelled", "Cancelled. No changes made.");
    return jsonResponse({ ok: true, action: "cancel", callbackAnswered, messageEdited });
  }

  if (data === "bot:status:recheck") {
    const card = await buildStatusCard(env, true);
    const { callbackAnswered, messageEdited } = await finishCallback("Status refreshed", card, STATUS_KEYBOARD);
    return jsonResponse({ ok: true, action: "status_recheck", callbackAnswered, messageEdited });
  }

  const estopStopMatch = /^bot:estop:stop:confirm(?::([A-Za-z0-9_-]{4,24}))?$/.exec(data);
  if (estopStopMatch) {
    let reason = "Manual emergency stop";
    const rid = estopStopMatch[1];
    if (rid && env.OAUTH_KV) {
      const stored = await env.OAUTH_KV.get(`estop:pending_reason:${rid}`);
      if (stored) reason = stored;
      await env.OAUTH_KV.delete(`estop:pending_reason:${rid}`).catch(() => {});
    }
    const res = await setGlobalEstop(env, {
      reason,
      setBy: `josh:telegram:${lock.dmId}`,
      source: "telegram",
    });
    if (!res.ok) {
      const { callbackAnswered, messageEdited } = await finishCallback("Error", `Failed to engage ESTOP: ${res.error}`);
      return jsonResponse({ ok: false, action: "estop_stop", error: res.error, callbackAnswered, messageEdited }, 500);
    }
    const msg = [
      `🛑 Global ESTOP ENGAGED (${res.state.stop_id})`,
      `By: ${lock.by} (${res.state.set_by})`,
      `Reason: ${res.state.reason}`,
      `Mode: ${res.state.mode} (${res.state.expires_at ? `expires ${res.state.expires_at}` : "holds until you lift it"}, reminder every ${res.state.reminder_interval_hours}h)`,
      "Remote PC bridge also paused. Send /go when ready to resume.",
    ].join("\n");
    const { callbackAnswered, messageEdited } = await finishCallback("Global ESTOP engaged", msg);
    return jsonResponse({ ok: true, action: "estop_stop", state: res.state, callbackAnswered, messageEdited });
  }

  const goMatch = /^bot:estop:go:confirm(?::([a-z0-9]{1,24}))?$/.exec(data);
  if (goMatch) {
    // A button with no tag was sent before tags existed, so it cannot say which stop it is for: treat it as old.
    const res = await releaseGlobalEstop(env, {
      releasedBy: `josh:telegram:${lock.dmId}`,
      source: "telegram",
      expectTag: goMatch[1] ?? "",
    });
    if (!res.ok && res.error === STOP_CHANGED) {
      const { callbackAnswered, messageEdited } = await finishCallback(
        "Old button: nothing changed",
        "This Resume button was for an earlier state of the emergency stop, or a newer stop has just been pressed, so nothing was lifted. If you have only just pressed Stop, wait a few minutes. Send /status to check, or /go for a new button.",
      );
      return jsonResponse({ ok: true, action: "estop_go_stale", callbackAnswered, messageEdited });
    }
    if (!res.ok && res.error === STOP_NOT_SET) {
      const { callbackAnswered, messageEdited } = await finishCallback("No stop to lift", NO_STOP_SET);
      return jsonResponse({ ok: true, action: "estop_go_not_set", callbackAnswered, messageEdited });
    }
    if (!res.ok && res.error === STOP_UNREADABLE) {
      // Answered with 200 so that Telegram doesn't deliver this tap again later.
      const { callbackAnswered, messageEdited } = await finishCallback(
        "Can't read the stop: nothing changed",
        "The hub couldn't read the emergency stop, so nothing was changed. Wait a minute, then send /go for a new button.",
      );
      return jsonResponse({ ok: true, action: "estop_go_unreadable", callbackAnswered, messageEdited });
    }
    if (!res.ok) {
      const { callbackAnswered, messageEdited } = await finishCallback("Error", `Failed to clear ESTOP: ${res.error}`);
      return jsonResponse({ ok: false, action: "estop_go", error: res.error, callbackAnswered, messageEdited }, 500);
    }
    const msg = `✅ Global ESTOP CLEARED by ${lock.by} at ${res.state.released_at}. Remote PC bridge restored. Audit entry recorded.`;
    const { callbackAnswered, messageEdited } = await finishCallback("Global ESTOP cleared", msg);
    return jsonResponse({ ok: true, action: "estop_go", state: res.state, callbackAnswered, messageEdited });
  }

  if (data === "bot:kill:confirm" || data === "bot:restore:confirm") {
    const enable = data === "bot:restore:confirm";
    if (enable && (await heldByStop(env))) {
      const { callbackAnswered, messageEdited } = await finishCallback("Emergency stop is on", HELD_BY_STOP);
      return jsonResponse({ ok: true, action: "restore_held", callbackAnswered, messageEdited });
    }
    const res = await writeKillSwitchState(env, enable, lock.dmId);
    if (!res.ok) {
      const { callbackAnswered, messageEdited } = await finishCallback("Error", `Failed: ${res.error}`);
      return jsonResponse({ ok: false, action: data, error: res.error, callbackAnswered, messageEdited }, 500);
    }
    if (enable && (await heldByStop(env))) {
      // A stop was pressed while this was being switched on: switch it off again.
      await new Promise((done) => setTimeout(done, KV_SAME_KEY_WAIT_MS));
      await writeKillSwitchState(env, false, lock.dmId);
      const { callbackAnswered, messageEdited } = await finishCallback("Emergency stop is on", HELD_BY_STOP);
      return jsonResponse({ ok: true, action: "restore_held", callbackAnswered, messageEdited });
    }
    const label = enable ? "RESTORED (ENABLED)" : "PAUSED (KILLED)";
    const msg = `Remote PC Bridge ${label} by ${lock.by} at ${res.state.updated_at}. Audit entry recorded.`;
    const { callbackAnswered, messageEdited } = await finishCallback(enable ? "Restored" : "Kill switch enabled", msg);
    return jsonResponse({ ok: true, action: data, state: res.state, callbackAnswered, messageEdited });
  }

  const pcMatch = /^bot:pc:([a-z0-9_]+)$/.exec(data);
  if (pcMatch) {
    const cmdName = pcMatch[1];
    if (!ALLOWED_PC_TRIGGERS.has(cmdName)) {
      const { callbackAnswered, messageEdited } = await finishCallback("Rejected", `Rejected disallowed PC command: ${cmdName}`);
      return jsonResponse({ ok: true, action: "pc_rejected", cmd: cmdName, callbackAnswered, messageEdited });
    }
    if (await heldByStop(env)) {
      const { callbackAnswered, messageEdited } = await finishCallback("Emergency stop is on", HELD_BY_STOP);
      return jsonResponse({ ok: true, action: "pc_held", cmd: cmdName, callbackAnswered, messageEdited });
    }
    const validCmd = validatePcMailCommand({ cmd: cmdName });
    const state = getHubState(env);
    const item = await state.enqueueItem({
      id: `tg-pc-${crypto.randomUUID()}`,
      source: "telegram-bot",
      title: `pc-cmd: ${validCmd.cmd}`,
      body: JSON.stringify(validCmd),
      priority: "high",
      target: "pc-mail-cmd",
    });
    const delivery = await deliverPcMailCommand(env, item);
    if (delivery.delivered) {
      await state.markDelivered(item.id, delivery.remoteId ?? null);
      const { callbackAnswered, messageEdited } = await finishCallback(
        "Delivered",
        `PC command '${validCmd.cmd}' delivered (ref: ${delivery.remoteId || item.id}).`,
      );
      return jsonResponse({ ok: true, action: "pc", cmd: validCmd.cmd, delivered: true, itemId: item.id, callbackAnswered, messageEdited });
    }

    await state.markAttemptFailed(item.id, delivery.error || "pc_cmd_delivery_failed");
    await env.INTAKE_QUEUE.send({
      id: item.id,
      source: item.source,
      title: item.title,
      body: item.body,
      priority: "high",
      target: "pc-mail-cmd",
    });
    const safeErr = redactSecrets(delivery.error || "offline").slice(0, 120);
    const { callbackAnswered, messageEdited } = await finishCallback(
      "Queued for wake-up",
      `PC offline or unreachable (${safeErr}). Queued '${validCmd.cmd}' (${item.id}) for wake-up delivery.`,
    );
    return jsonResponse({ ok: true, action: "pc", cmd: validCmd.cmd, delivered: false, queued: true, itemId: item.id, callbackAnswered, messageEdited });
  }

  const voiceMatch = /^bot:voice:(paperclip|inbox|discard):([A-Za-z0-9_-]{6,40})$/.exec(data);
  if (voiceMatch) {
    const verb = voiceMatch[1];
    const draftId = voiceMatch[2];
    if ((verb === "paperclip" || verb === "inbox") && (await heldByStop(env))) {
      const { callbackAnswered, messageEdited } = await finishCallback("Emergency stop is on", HELD_BY_STOP);
      return jsonResponse({ ok: true, action: "voice_held", draftId, callbackAnswered, messageEdited });
    }
    const kvKey = `tg_voice_draft:${draftId}`;
    const draftKv = env.OAUTH_KV ?? env.BACKUPS_KV;
    const rawDraft = draftKv ? await draftKv.get(kvKey) : null;
    if (draftKv) await draftKv.delete(kvKey).catch(() => {});

    if (!rawDraft) {
      const { callbackAnswered, messageEdited } = await finishCallback("Draft expired", "Voice draft expired or was already used.");
      return jsonResponse({ ok: true, action: "voice_expired", draftId, callbackAnswered, messageEdited });
    }

    if (verb === "discard") {
      const { callbackAnswered, messageEdited } = await finishCallback("Discarded", "Voice draft discarded.");
      return jsonResponse({ ok: true, action: "voice_discard", draftId, callbackAnswered, messageEdited });
    }

    let draft: VoiceDraftRecord;
    try {
      draft = JSON.parse(rawDraft) as VoiceDraftRecord;
    } catch {
      const { callbackAnswered, messageEdited } = await finishCallback("Corrupt draft", "Voice draft could not be parsed and was cleared.");
      return jsonResponse({ ok: true, action: "voice_invalid", draftId, callbackAnswered, messageEdited });
    }

    if (matchesClinicalPolicy(`${draft.title}\n${draft.body}`)) {
      const { callbackAnswered, messageEdited } = await finishCallback("Blocked", "Voice draft blocked by clinical privacy policy.");
      return jsonResponse({ ok: true, blocked: true, action: "voice_blocked", draftId, callbackAnswered, messageEdited });
    }

    const state = getHubState(env);
    const target = verb === "paperclip" ? "paperclip" : "inbox";
    const item = await state.enqueueItem({
      id: `tgvoice_${draftId}`,
      source: "telegram-voice",
      title: draft.title,
      body: draft.body,
      priority: draft.priority || "normal",
      target,
    });

    if (target === "inbox") {
      const { callbackAnswered, messageEdited } = await finishCallback(
        "Saved to Inbox",
        `Saved to Edge Inbox: ${item.title} (${item.id})`,
      );
      return jsonResponse({ ok: true, action: "voice_inbox", itemId: item.id, callbackAnswered, messageEdited });
    }

    const res = await deliverItemToPaperclip(env, item);
    if (res.delivered) {
      await state.markDelivered(item.id, res.remoteId ?? null);
      const { callbackAnswered, messageEdited } = await finishCallback(
        "Sent to Paperclip",
        `Created Paperclip task: ${item.title} (${res.remoteId || item.id})`,
      );
      return jsonResponse({ ok: true, action: "voice_paperclip", delivered: true, itemId: item.id, remoteId: res.remoteId, callbackAnswered, messageEdited });
    }

    await state.markAttemptFailed(item.id, res.error || "paperclip_delivery_failed");
    await env.INTAKE_QUEUE.send({
      id: item.id,
      source: item.source,
      title: item.title,
      body: item.body,
      priority: draft.priority || "normal",
      target: "paperclip",
    });
    const { callbackAnswered, messageEdited } = await finishCallback(
      "Queued for Paperclip",
      `Paperclip unreachable; queued '${item.title}' (${item.id}) for async delivery.`,
    );
    return jsonResponse({ ok: true, action: "voice_paperclip", delivered: false, queued: true, itemId: item.id, callbackAnswered, messageEdited });
  }

  const { callbackAnswered } = await finishCallback("Ignored", "Unrecognized bot action.");
  return jsonResponse({ ok: true, ignored: true, reason: "unknown_bot_callback", callbackAnswered });
}
