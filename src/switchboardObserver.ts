import { WorkerEntrypoint } from "cloudflare:workers";
import { checkStoreSendPatientData } from "./security";
import {
  recordSwitchboardHeartbeat, switchboardBackupKey, switchboardBackupVerified, switchboardBackupVerifiedKey,
} from "./switchboardMonitor";
import { SWITCHBOARD_AGENTS } from "./switchboardStops";
import type { Env } from "./types";

const base = "https://switchboard.internal";
const dayMs = 86_400_000;
const maxBytes = 1024 * 1024;
const maxAgentsBytes = 64 * 1024;
const maxReceipts = 4096;
const maxFutureSkewMs = 60_000;
export const SWITCHBOARD_AGENTS_KEY = "switchboard/monitor/agents.json";
const roles = new Set<string>(SWITCHBOARD_AGENTS);
const statuses = new Set(["answered", "unresolved", "cancelled"]);
const agentLastResults = new Set(["answered", "unresolved"]);
const agentReasonRe = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
const receiptId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export interface SwitchboardAgentStatus {
  id: string;
  canAsk: boolean;
  askedAtMs: number | null;
  answeredAtMs: number | null;
  triedAtMs: number | null;
  lastResult: "answered" | "unresolved" | null;
  reason: string | null;
}

export interface SwitchboardAgentsSnapshot {
  version: 1;
  asOfMs: number;
  lineUp: boolean;
  agents: SwitchboardAgentStatus[];
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function epoch(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function nullableEpoch(value: unknown, maxMs: number): value is number | null {
  return value === null || (epoch(value) && value <= maxMs);
}

async function readBounded(body: ReadableStream<Uint8Array> | null, limit: number): Promise<string> {
  if (!body) return "";
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > limit) throw new Error("Too large");
      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function snapshot(text: string, nowMs: number): { asOfMs: number; count: number } | null {
  const value: unknown = JSON.parse(text);
  const asOfMs = nowMs - nowMs % dayMs;
  const cutoffMs = asOfMs - 90 * dayMs;
  if (!record(value) || value.version !== 1 || value.asOfMs !== asOfMs || value.cutoffMs !== cutoffMs ||
      !Array.isArray(value.receipts) || value.count !== value.receipts.length || value.receipts.length > maxReceipts) return null;

  const receipts = [];
  let previous = "";
  for (const item of value.receipts as unknown[]) {
    if (!record(item)) return null;
    const { id, from, to, by, at, startAt, ended, status } = item;
    if (typeof id !== "string" || id.length !== 36 || !receiptId.test(id) || id <= previous ||
        typeof from !== "string" || !roles.has(from) || typeof to !== "string" || !roles.has(to) || from === to ||
        (by !== undefined && (typeof by !== "string" || !roles.has(by))) ||
        typeof status !== "string" || !statuses.has(status) || !epoch(ended) || ended < cutoffMs || ended >= asOfMs ||
        !epoch(at) || at > ended || (startAt !== undefined && (!epoch(startAt) || startAt < at || startAt > ended))) return null;
    previous = id;
    receipts.push({ id, from, to, ...(by === undefined ? {} : { by }), at,
      ...(startAt === undefined ? {} : { startAt }), ended, status });
  }

  const count = receipts.length;
  // Reconstruct exactly what the exporter emits. A second field of the same name,
  // extra content, and unknown fields cannot survive the original-byte comparison.
  return text === JSON.stringify({ version: 1, asOfMs, cutoffMs, count, receipts }) ? { asOfMs, count } : null;
}

/** Validate and canonically verify a Switchboard POST /agents snapshot (matches mcp-servers agent-status.mjs). */
export function parseSwitchboardAgents(text: string, nowMs: number): SwitchboardAgentsSnapshot | null {
  const value: unknown = JSON.parse(text);
  if (!record(value) || value.version !== 1 || !epoch(value.asOfMs) || value.asOfMs > nowMs + maxFutureSkewMs ||
      typeof value.lineUp !== "boolean" || !Array.isArray(value.agents) || value.agents.length > roles.size) {
    return null;
  }
  const asOfMs = value.asOfMs;
  const lineUp = value.lineUp;
  const agents: SwitchboardAgentStatus[] = [];
  let previous = "";
  for (const item of value.agents as unknown[]) {
    if (!record(item)) return null;
    const { id, canAsk, askedAtMs, answeredAtMs, triedAtMs, lastResult, reason } = item;
    if (typeof id !== "string" || !roles.has(id) || id <= previous ||
        typeof canAsk !== "boolean" ||
        !nullableEpoch(askedAtMs, asOfMs) ||
        !nullableEpoch(answeredAtMs, asOfMs) ||
        !nullableEpoch(triedAtMs, asOfMs) ||
        (lastResult !== null && (typeof lastResult !== "string" || !agentLastResults.has(lastResult))) ||
        (reason !== null && (
          lastResult !== "unresolved" ||
          typeof reason !== "string" ||
          !agentReasonRe.test(reason) ||
          checkStoreSendPatientData(reason).blocked
        ))) {
      return null;
    }
    previous = id;
    agents.push({
      id,
      canAsk,
      askedAtMs,
      answeredAtMs,
      triedAtMs,
      lastResult: lastResult as "answered" | "unresolved" | null,
      reason: reason as string | null,
    });
  }
  const canonical: SwitchboardAgentsSnapshot = { version: 1, asOfMs, lineUp, agents };
  // Exact byte reconstruction rejects duplicate keys and unexpected fields.
  return text === JSON.stringify(canonical) ? canonical : null;
}

/** Read the last validated Switchboard agents snapshot from R2, or null if absent/unreadable. */
export async function readSwitchboardAgents(bucket: Pick<R2Bucket, "get">, nowMs = Date.now()): Promise<SwitchboardAgentsSnapshot | null> {
  const object = await bucket.get(SWITCHBOARD_AGENTS_KEY);
  if (!object) return null;
  if (object.size > maxAgentsBytes) {
    void object.body.cancel().catch(() => {});
    return null;
  }
  try {
    const text = await readBounded(object.body, maxAgentsBytes);
    return parseSwitchboardAgents(text, nowMs);
  } catch {
    return null;
  }
}

// Null: nothing stored. False: stored content differs from the accepted snapshot.
async function restoredMatches(bucket: R2Bucket, key: string, input: string): Promise<boolean | null> {
  const restored = await bucket.get(key);
  if (!restored) return null;
  if (restored.size > maxBytes) {
    void restored.body.cancel().catch(() => {});
    return false;
  }
  return await readBounded(restored.body, maxBytes) === input;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

// Export the WorkerEntrypoint only through the hub's private service binding.
export class SwitchboardObserver extends WorkerEntrypoint<Env> {
  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST" || (request.url !== base + "/heartbeat" && request.url !== base + "/backup" && request.url !== base + "/agents"))
      return new Response(null, { status: 404 });

    const nowMs = Date.now();
    if (request.url === base + "/heartbeat") {
      try { await readBounded(request.body, 0); }
      catch { return new Response(null, { status: 400 }); }
      const bucket = this.env.BACKUPS_R2;
      if (!bucket) return new Response(null, { status: 503 });
      try {
        await recordSwitchboardHeartbeat(this.env, nowMs);
        // Only a backup that passed readback counts. An unverified object is requested again.
        return new Response(null, { status: await switchboardBackupVerified(bucket, nowMs) === null ? 202 : 204 });
      } catch {
        return new Response(null, { status: 503 });
      }
    }

    if (request.url === base + "/agents") {
      let input: string;
      let accepted: SwitchboardAgentsSnapshot | null;
      try {
        input = await readBounded(request.body, maxAgentsBytes);
        accepted = parseSwitchboardAgents(input, nowMs);
      } catch {
        return new Response(null, { status: 400 });
      }
      if (!accepted) return new Response(null, { status: 400 });
      const bucket = this.env.BACKUPS_R2;
      if (!bucket) return new Response(null, { status: 503 });
      try {
        const existing = await bucket.get(SWITCHBOARD_AGENTS_KEY);
        if (existing) {
          let existingAsOf = -1;
          try {
            const parsed = parseSwitchboardAgents(await readBounded(existing.body, maxAgentsBytes), nowMs);
            if (parsed) existingAsOf = parsed.asOfMs;
          } catch {
            // Corrupt prior snapshot may be replaced by the validated incoming report.
          }
          if (existingAsOf > accepted.asOfMs) return new Response(null, { status: 204 });
        }
        await bucket.put(SWITCHBOARD_AGENTS_KEY, input);
        return new Response(null, { status: 204 });
      } catch {
        return new Response(null, { status: 503 });
      }
    }

    let input: string;
    let accepted: ReturnType<typeof snapshot>;
    try {
      input = await readBounded(request.body, maxBytes);
      accepted = snapshot(input, nowMs);
    } catch {
      return new Response(null, { status: 400 });
    }
    if (!accepted) return new Response(null, { status: 400 });
    const bucket = this.env.BACKUPS_R2;
    if (!bucket) return new Response(null, { status: 503 });

    const { asOfMs, count } = accepted;
    try {
      // The key is the snapshot's own hash, so every write to it carries these exact bytes. Two
      // requests for one day with different snapshots write different objects and cannot replace
      // each other; the create-only marker below is the single point where one of them wins.
      const key = switchboardBackupKey(asOfMs, await sha256Hex(input));
      const verifiedKey = switchboardBackupVerifiedKey(asOfMs);
      const committed = await switchboardBackupVerified(bucket, asOfMs);
      // A verified backup is never replaced: another snapshot for that day is refused untouched.
      if (committed !== null && committed !== key) return new Response(null, { status: 409 });

      const created = await bucket.put(key, input, { onlyIf: { etagDoesNotMatch: "*" } });
      let restored = await restoredMatches(bucket, key, input);
      if (restored === false && !created) {
        // An earlier write under this hash did not store these bytes. Writing them again can only
        // repair it, whoever else is writing, because nothing else is ever stored under this key.
        await bucket.put(key, input);
        restored = await restoredMatches(bucket, key, input);
      }
      if (!restored) return new Response(null, { status: 503 });

      if (committed === null && !(await bucket.put(verifiedKey, "", { onlyIf: { etagDoesNotMatch: "*" }, customMetadata: { key } }))) {
        // An overlapping request committed first. Only its snapshot is the day's backup.
        if (await switchboardBackupVerified(bucket, asOfMs) !== key) return new Response(null, { status: 409 });
      }
      return Response.json({ ok: true, count, asOfMs });
    } catch {
      return new Response(null, { status: 503 });
    }
  }
}
