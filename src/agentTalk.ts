import type { Env } from "./types";
import { fetchTarget } from "./monitor";
import { checkStoreSendPatientData, redactSecrets } from "./security";
import { isPaperclipRejection, observePaperclipAuth, PaperclipKeyRejected } from "./paperclipAuth";

const ISSUE_LIMIT = 12;
const LOUNGE_LIMIT = 4;
const LOUNGE_TITLE = /^Agent lounge — week of \d{4}-\d{2}-\d{2}$/;
const COMMENTS_PER_ISSUE = 5;
const FEED_LIMIT = 20;
const PREVIEW_LENGTH = 180;
const ISSUE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const ISSUE_KEY = /^JOSA-[1-9]\d{0,8}$/;
const WITHHELD_CONTENT = /<\/?private\b|\b(?:wa health|health\.wa\.gov\.au)\b/i;

interface CommentPreview {
  issue: string;
  createdAt: string;
  text: string;
}

function field(row: unknown, key: string): unknown {
  return row && typeof row === "object" && key in row ? (row as Record<string, unknown>)[key] : undefined;
}

const stripFormatChars = (text: string): string => text.replace(/\p{Cf}+/gu, "");

function preview(body: string, title: string): string | null {
  const normalized = body.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  const context = title + " " + normalized;
  // Check both the complete comment and its collapsed display form before clipping or returning any text.
  if (WITHHELD_CONTENT.test(stripFormatChars(context)) || checkStoreSendPatientData(context).blocked ||
      body.split(/\r\n?|\n/).some(line => checkStoreSendPatientData(line).blocked)) return null;
  const safe = redactSecrets(normalized);
  return safe.length > PREVIEW_LENGTH ? safe.slice(0, PREVIEW_LENGTH).trimEnd() + "…" : safe;
}

export async function readAgentTalk(env: Env): Promise<{
  comments: CommentPreview[];
  withheld: number;
  unavailable: number;
} | null> {
  const key = env.PAPERCLIP_FEED_READ_KEY;
  if (!key || !env.PAPERCLIP_PUBLIC_URL || !env.PAPERCLIP_COMPANY_ID) return null;
  const startedAt = Date.now();

  async function list(path: string, limit: number, signal: AbortSignal): Promise<unknown[]> {
    const url = new URL(path, env.PAPERCLIP_PUBLIC_URL);
    const response = await fetchTarget("paperclip-hub", url.toString(), {
      method: "GET",
      redirect: "manual",
      headers: { authorization: `Bearer ${key}`, accept: "application/json" },
      signal,
    }, env);
    if (isPaperclipRejection(response.status)) throw new PaperclipKeyRejected();
    if (!response.ok) throw new Error("Paperclip read failed");
    const rows: unknown = await response.json();
    if (!Array.isArray(rows) || rows.length > limit) throw new Error("Unexpected Paperclip response");
    return rows;
  }

  try {
    const signal = AbortSignal.timeout(5000);
    const company = encodeURIComponent(env.PAPERCLIP_COMPANY_ID);
    const path = `/api/companies/${company}/issues`;
    const [issueResult, loungeResult] = await Promise.allSettled([
      list(`${path}?sortField=updated&sortDir=desc&limit=${ISSUE_LIMIT}`, ISSUE_LIMIT, signal),
      list(`${path}?sortField=created&sortDir=desc&limit=${LOUNGE_LIMIT}&q=Agent%20lounge`, LOUNGE_LIMIT, signal),
    ]);
    if (loungeResult.status === "rejected" && loungeResult.reason instanceof PaperclipKeyRejected) throw loungeResult.reason;
    if (issueResult.status === "rejected") throw issueResult.reason;
    const issues = issueResult.value;
    const lounges = loungeResult.status === "fulfilled" ? loungeResult.value : [];
    const currentLounge = lounges
      .filter(row => typeof field(row, "title") === "string" && LOUNGE_TITLE.test(String(field(row, "title"))) &&
        ["todo", "in_progress"].includes(String(field(row, "status"))))
      .sort((a, b) => String(field(b, "title")).localeCompare(String(field(a, "title"))))[0];
    if (currentLounge && !issues.some(row => field(row, "id") === field(currentLounge, "id"))) {
      issues.unshift(currentLounge);
    }
    const sources = issues.flatMap(row => {
      const id = field(row, "id");
      const issue = field(row, "identifier");
      const title = field(row, "title");
      if (typeof id !== "string" || !ISSUE_ID.test(id) || typeof issue !== "string" || !ISSUE_KEY.test(issue) ||
          typeof title !== "string" || field(row, "visibility") !== "open" ||
          field(row, "conversationAgentId") || field(row, "conversationUserId") ||
          field(row, "externalConversationState") || field(row, "privacyRootIssueId") || field(row, "privacyParentIssueId") ||
          WITHHELD_CONTENT.test(stripFormatChars(title)) || checkStoreSendPatientData(title).blocked) return [];
      return [{ id, issue, title: redactSecrets(title) }];
    });

    let withheld = 0;
    let unavailable = 0;
    const batches = await Promise.all(sources.map(async ({ id, issue, title }) => {
      try {
        const rows = await list(`/api/issues/${id}/comments?order=desc&limit=${COMMENTS_PER_ISSUE}`, COMMENTS_PER_ISSUE, signal);
        return rows.flatMap(row => {
          const body = field(row, "body");
          const createdAt = field(row, "createdAt");
          if (typeof body !== "string" || typeof createdAt !== "string" || !Number.isFinite(Date.parse(createdAt))) return [];
          const text = preview(body, title);
          if (text === null) withheld++;
          return text ? [{ issue, createdAt: new Date(createdAt).toISOString(), text }] : [];
        });
      } catch (error) {
        if (error instanceof PaperclipKeyRejected) throw error;
        unavailable++;
        return [];
      }
    }));
    if (sources.length && unavailable === sources.length) return null;
    const comments = batches.flat().sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, FEED_LIMIT);
    if (!unavailable && loungeResult.status === "fulfilled") {
      await observePaperclipAuth(env, "feed", false, startedAt);
    }
    return { comments, withheld, unavailable };
  } catch (error) {
    if (error instanceof PaperclipKeyRejected) {
      await observePaperclipAuth(env, "feed", true, startedAt);
      throw error;
    }
    return null;
  }
}
