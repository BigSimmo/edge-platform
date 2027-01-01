import type { Env, IntakeMessage } from "./types";
import {
  PayloadTooLargeError,
  jsonResponse,
  matchesClinicalPolicy,
  parseBoundedJsonObject,
  readBoundedBytes,
  redactSecrets,
} from "./security";
import { getHubState } from "./state";
import { checkEstopHttpGate } from "./estop";
import { extractAiText } from "./triage";

const WHISPER_MODEL = "@cf/openai/whisper-large-v3-turbo";
const STRUCTURE_MODEL = "@cf/ibm-granite/granite-4.0-h-micro";
const MAX_AUDIO_BYTES = 8 * 1024 * 1024; // 8 MiB raw audio / ~10.7 MiB base64 JSON
const STRUCTURE_TIMEOUT_MS = 5000;
const MAX_NOTE_TEXT_CHARS = 3500;
const VALID_PRIORITIES = new Set<IntakeMessage["priority"]>(["low", "normal", "high", "critical"]);

function uint8ArrayToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    chunks.push(String.fromCharCode(...slice));
  }
  return btoa(chunks.join(""));
}

function deterministicStructure(
  transcript: string,
  priorityHint?: IntakeMessage["priority"],
): { title: string; body: string; priority: IntakeMessage["priority"] } {
  const clean = redactSecrets(transcript).replace(/\s+/g, " ").trim();
  const title = clean.length > 72 ? `${clean.slice(0, 69)}...` : clean;
  const priority: IntakeMessage["priority"] =
    priorityHint ||
    (/\b(urgent|asap|critical|immediately)\b/i.test(clean)
      ? "high"
      : "normal");
  return {
    title: title || "Voice note task",
    body: clean.slice(0, 3500),
    priority,
  };
}

async function structureVoiceTask(
  env: Env,
  transcript: string,
  priorityHint?: IntakeMessage["priority"],
): Promise<{ title: string; body: string; priority: IntakeMessage["priority"] }> {
  const fallback = deterministicStructure(transcript, priorityHint);
  if (!env.AI || typeof env.AI.run !== "function") {
    return fallback;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const aiPromise = env.AI.run(STRUCTURE_MODEL, {
      messages: [
        {
          role: "system",
          content:
            "Convert this non-clinical personal/engineering voice transcript into a concise task JSON: {\"title\":\"short action title <= 90 chars\",\"body\":\"clean action details\",\"priority\":\"low|normal|high|critical\"}. Output JSON only.",
        },
        { role: "user", content: redactSecrets(transcript).slice(0, 2000) },
      ],
      max_tokens: 220,
      temperature: 0.1,
    });
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Workers AI structure timeout")), STRUCTURE_TIMEOUT_MS);
    });

    const raw = await Promise.race([aiPromise, timeoutPromise]);
    const text = extractAiText(raw);
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start < 0 || end <= start) return fallback;

    const parsed = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
    const title =
      typeof parsed.title === "string" && parsed.title.trim()
        ? redactSecrets(parsed.title.trim()).slice(0, 160)
        : fallback.title;
    const body =
      typeof parsed.body === "string" && parsed.body.trim()
        ? redactSecrets(parsed.body.trim()).slice(0, 3500)
        : fallback.body;
    const rawPri = typeof parsed.priority === "string" ? parsed.priority.trim().toLowerCase() : "";
    const priority =
      priorityHint ||
      (VALID_PRIORITIES.has(rawPri as IntakeMessage["priority"])
        ? (rawPri as IntakeMessage["priority"])
        : fallback.priority);

    if (matchesClinicalPolicy(`${title}\n${body}`)) {
      return fallback;
    }
    return { title, body, priority };
  } catch {
    return fallback;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export type VoiceTranscribeResult =
  | {
      ok: true;
      transcript: string;
      structured: { title: string; body: string; priority: IntakeMessage["priority"] };
    }
  | {
      ok: false;
      status: number;
      error:
        | "ai_binding_unavailable"
        | "invalid_request"
        | "transcription_failed"
        | "empty_transcript"
        | "blocked_clinical_policy";
      detail: string;
    };

/**
 * Shared Whisper transcription + Granite task structuring + clinical policy guard for audio payloads.
 */
export async function transcribeAndStructureVoice(
  env: Env,
  audio: Uint8Array | string,
  priorityHint?: IntakeMessage["priority"],
): Promise<VoiceTranscribeResult> {
  if (!env.AI || typeof env.AI.run !== "function") {
    return {
      ok: false,
      status: 503,
      error: "ai_binding_unavailable",
      detail: "Workers AI binding is not configured",
    };
  }

  let audioBase64 = "";
  if (typeof audio === "string") {
    audioBase64 = audio.trim();
  } else {
    if (audio.byteLength === 0) {
      return {
        ok: false,
        status: 400,
        error: "invalid_request",
        detail: "Audio body cannot be empty",
      };
    }
    audioBase64 = uint8ArrayToBase64(audio);
  }

  let transcript = "";
  let whisperTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const whisperPromise = env.AI.run(WHISPER_MODEL, {
      audio: audioBase64,
      language: "en",
      vad_filter: true,
    });
    whisperPromise.catch(() => {});
    const timeoutPromise = new Promise<never>((_, reject) => {
      whisperTimer = setTimeout(() => reject(new Error("Transcription timed out")), 25_000);
    });
    const whisperOut = await Promise.race([whisperPromise, timeoutPromise]);
    transcript = typeof whisperOut?.text === "string" ? whisperOut.text.trim() : "";
  } catch (err) {
    const rawDetail = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 200);
    const detail = matchesClinicalPolicy(rawDetail) ? "Transcription service error" : rawDetail;
    return {
      ok: false,
      status: 502,
      error: "transcription_failed",
      detail,
    };
  } finally {
    if (whisperTimer !== undefined) clearTimeout(whisperTimer);
  }

  if (!transcript) {
    return {
      ok: false,
      status: 400,
      error: "empty_transcript",
      detail: "No speech detected in audio",
    };
  }

  if (matchesClinicalPolicy(transcript)) {
    return {
      ok: false,
      status: 400,
      error: "blocked_clinical_policy",
      detail: "Blocked by WA Health / clinical privacy policy",
    };
  }

  const structured = await structureVoiceTask(env, transcript, priorityHint);
  if (matchesClinicalPolicy(`${structured.title}\n${structured.body}`)) {
    return {
      ok: false,
      status: 400,
      error: "blocked_clinical_policy",
      detail: "Blocked by WA Health / clinical privacy policy",
    };
  }

  return {
    ok: true,
    transcript: redactSecrets(transcript),
    structured,
  };
}

/** A note the phone has already typed up. Same policy check as a transcript; no AI model sees it. */
function checkTypedNote(text: string, priorityHint?: IntakeMessage["priority"]): VoiceTranscribeResult {
  if (matchesClinicalPolicy(text)) {
    return {
      ok: false,
      status: 400,
      error: "blocked_clinical_policy",
      detail: "Blocked by WA Health / clinical privacy policy",
    };
  }
  return { ok: true, transcript: redactSecrets(text), structured: deterministicStructure(text, priorityHint) };
}

/**
 * Auth-gated 1-tap iPhone voice-to-task endpoint using Workers AI Whisper + clinical policy block.
 */
export async function handleVoiceNote(request: Request, env: Env, url: URL, options: { phoneOnly?: boolean } = {}): Promise<Response> {
  const blocked = await checkEstopHttpGate(env); // before any paid AI call
  if (blocked) return blocked;

  const ct = (request.headers.get("content-type") || "").toLowerCase();
  let audioInput: Uint8Array | string = "";
  let typedNote: string | null = null;
  // The phone types its own notes (Shortcuts "Dictate Text"), so its key accepts text only.
  const textOnly = () =>
    jsonResponse({ error: "text_only", detail: "Send the note as text. Recordings are not accepted from the phone." }, 415);
  let target: "inbox" | "paperclip" = url.searchParams.get("target") === "paperclip" ? "paperclip" : "inbox";
  const queryPri = (url.searchParams.get("priority") || "").trim().toLowerCase();
  let priorityHint: IntakeMessage["priority"] | undefined = VALID_PRIORITIES.has(queryPri as IntakeMessage["priority"])
    ? (queryPri as IntakeMessage["priority"])
    : undefined;
  let deliverAsync = url.searchParams.get("deliverAsync") === "true";

  try {
    if (ct.includes("application/json")) {
      const body = await parseBoundedJsonObject(request, Math.ceil((MAX_AUDIO_BYTES * 4) / 3) + 65536);
      if (!body) {
        return jsonResponse({ error: "invalid_request", detail: "Valid JSON object required" }, 400);
      }
      if (body.text !== undefined) {
        if (typeof body.text !== "string" || !body.text.trim() || body.audio_base64 !== undefined) {
          return jsonResponse({ error: "invalid_request", detail: "Send text on its own, and not empty" }, 400);
        }
        typedNote = body.text.trim();
        if (typedNote.length > MAX_NOTE_TEXT_CHARS) {
          return jsonResponse({ error: "payload_too_large", detail: `Notes are limited to ${MAX_NOTE_TEXT_CHARS} characters` }, 413);
        }
      } else if (options.phoneOnly) {
        return textOnly();
      }
      const rawB64 = typeof body.audio_base64 === "string" ? body.audio_base64.trim() : "";
      if (typedNote === null && !rawB64) {
        return jsonResponse({ error: "invalid_request", detail: "audio_base64 is required" }, 400);
      }
      const stripped = rawB64.replace(/^data:audio\/[a-z0-9.+-]+;base64,/i, "").replace(/\s+/g, "");
      if (typedNote === null && (!/^[A-Za-z0-9+/]+={0,2}$/.test(stripped) || stripped.length % 4 !== 0)) {
        return jsonResponse({ error: "invalid_request", detail: "audio_base64 must be valid base64" }, 400);
      }
      audioInput = stripped;
      if (body.target === "paperclip" || body.target === "inbox") {
        target = body.target;
      }
      if (typeof body.priority === "string" && VALID_PRIORITIES.has(body.priority as IntakeMessage["priority"])) {
        priorityHint = body.priority as IntakeMessage["priority"];
      }
      if (body.deliverAsync === true) {
        deliverAsync = true;
      }
    } else if (ct.startsWith("audio/") || ct.includes("octet-stream") || !ct) {
      if (options.phoneOnly) return textOnly();
      const bytes = await readBoundedBytes(request, MAX_AUDIO_BYTES);
      if (bytes.byteLength === 0) {
        return jsonResponse({ error: "invalid_request", detail: "Audio body cannot be empty" }, 400);
      }
      audioInput = bytes;
    } else {
      return jsonResponse(
        { error: "unsupported_media_type", detail: "Send audio/* binary or JSON with audio_base64" },
        415,
      );
    }
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return jsonResponse({ error: "payload_too_large", detail: err.message }, 413);
    }
    return jsonResponse({ error: "invalid_request" }, 400);
  }

  if (options.phoneOnly) {
    // The phone's own key only leaves a note in the inbox: no task for an agent, no urgency of its own, and a cap on AI use.
    target = "inbox";
    deliverAsync = false;
    priorityHint = "normal";
    if (!(await getHubState(env).takeVoiceSlot(Date.now()))) {
      return jsonResponse({ error: "rate_limited", detail: "Too many voice notes this hour. Try again later." }, 429);
    }
  }

  const processed =
    typedNote !== null
      ? checkTypedNote(typedNote, priorityHint)
      : await transcribeAndStructureVoice(env, audioInput, priorityHint);
  if (!processed.ok) {
    return jsonResponse({ error: processed.error, detail: processed.detail }, processed.status);
  }

  const { transcript, structured } = processed;
  const id = `voice_${crypto.randomUUID()}`;
  const item = await getHubState(env).enqueueItem({
    id,
    source: "iphone-voice",
    title: structured.title,
    body: `${structured.body}\n\n[Transcript]: ${transcript}`.slice(0, 4000),
    priority: structured.priority,
    target,
  });

  if (target === "paperclip" || deliverAsync) {
    await env.INTAKE_QUEUE.send({
      id: item.id,
      source: item.source,
      title: item.title,
      body: item.body,
      priority: structured.priority,
      target,
    });
  }

  return jsonResponse(
    {
      ok: true,
      id: item.id,
      queued: true,
      target,
      transcript,
      structured,
      item,
    },
    202,
  );
}
