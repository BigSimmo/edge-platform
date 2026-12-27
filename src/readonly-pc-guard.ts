export type ReadonlyTransportFailure = "timeout" | "transport" | "auth_or_policy" | "rate_limited" | "upstream" | "response_invalid";
export type ReadonlyTransportResponse =
  | { ok: true; status: number; rawText: string }
  | { ok: false; status: number; failure: ReadonlyTransportFailure };

function classifyHttpStatus(status: number): ReadonlyTransportFailure {
  if ((status >= 300 && status < 400) || [401, 403, 407, 451].includes(status)) return "auth_or_policy";
  if (status === 429) return "rate_limited";
  if ([502, 503, 504, 522, 524, 530].includes(status)) return "transport";
  return "upstream";
}

export async function fetchReadonlyPcResponse(
  url: string, init: RequestInit, doFetch: typeof fetch, timeoutMs: number,
): Promise<ReadonlyTransportResponse> {
  const controller = new AbortController();
  let phase: "connect" | "body" = "connect";
  let status = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<ReadonlyTransportResponse>((resolve) => {
    timer = setTimeout(() => {
      resolve({ ok: false, status: 0, failure: "timeout" });
      controller.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([deadline, (async (): Promise<ReadonlyTransportResponse> => {
      try {
        const response = await doFetch(url, { ...init, signal: controller.signal, redirect: "manual" });
        status = response.status;
        if (!response.ok) {
          if (response.body) void response.body.cancel().catch(() => {});
          return { ok: false, status, failure: classifyHttpStatus(status) };
        }
        phase = "body";
        if (!response.body) return { ok: false, status, failure: "response_invalid" };
        // Fetch may ignore an already-aborted signal, so cancel a late response.
        if (controller.signal.aborted) {
          void response.body.cancel().catch(() => {});
          return { ok: false, status: 0, failure: "timeout" };
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let rawText = "";
        let bytes = 0;
        const cancelReader = () => { void reader.cancel().catch(() => {}); };
        controller.signal.addEventListener("abort", cancelReader, { once: true });
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (controller.signal.aborted) return { ok: false, status: 0, failure: "timeout" };
            if (done) break;
            bytes += value.byteLength;
            if (bytes > 64 * 1024) {
              cancelReader();
              return { ok: false, status, failure: "response_invalid" };
            }
            rawText += decoder.decode(value, { stream: true });
          }
          rawText += decoder.decode();
          if (!rawText.trim()) return { ok: false, status, failure: "response_invalid" };
          return { ok: true, status, rawText };
        } finally {
          controller.signal.removeEventListener("abort", cancelReader);
          reader.releaseLock();
        }
      } catch {
        return { ok: false, status, failure: phase === "body" ? "response_invalid" : "transport" };
      }
    })()]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function parseReadonlyPcReceipt(safeText: string, maxLength = 4000): { ok: true; output: Record<string, unknown> } | { ok: false } {
  if (safeText.length > maxLength) return { ok: false };
  try {
    const parsed: unknown = JSON.parse(safeText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
        (parsed as Record<string, unknown>).ok !== true) return { ok: false };
    return { ok: true, output: parsed as Record<string, unknown> };
  } catch { return { ok: false }; }
}

export function protectReadonlyPcReceipt(
  rawText: string,
  filters: {
    checkRaw: (value: string) => { blocked: boolean };
    checkObject: (value: unknown) => { blocked: boolean };
    redact: (value: string) => string;
  },
): { ok: true; output: Record<string, unknown> } |
   { ok: false; failure: "blocked_patient_store_send_filter" | "response_invalid" } {
  try {
    if (filters.checkRaw(rawText).blocked) return { ok: false, failure: "blocked_patient_store_send_filter" };
    const raw = parseReadonlyPcReceipt(rawText, 64 * 1024);
    if (!raw.ok) return { ok: false, failure: "response_invalid" };
    if (filters.checkObject(raw.output).blocked) return { ok: false, failure: "blocked_patient_store_send_filter" };
    // Canonicalize decoded fields before secret redaction. Never return raw response text.
    const safe = parseReadonlyPcReceipt(filters.redact(JSON.stringify(raw.output)));
    return safe.ok ? safe : { ok: false, failure: "response_invalid" };
  } catch {
    return { ok: false, failure: "response_invalid" };
  }
}
