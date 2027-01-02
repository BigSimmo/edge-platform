import { verifyOwnerHubAuth } from "./dashboard";
import { buildCloudSearchAdapters, normaliseSearchArgs, runSearchEverywhere } from "./searchEverywhere";
import { checkStoreSendPatientData, jsonResponse, parseBoundedJsonObject, redactSecrets } from "./security";
import type { Env } from "./types";

const SOURCES = ["clinical_rag", "drive", "notion", "mail_personal", "zotero", "paperclip"] as const;

function safeLink(value: string | undefined): string | undefined {
  if (!value) return;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password) return url.href;
  } catch {
    // Keep the text when a source returns a malformed link.
  }
}

export async function handleHubSearch(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return jsonResponse({ error: "method_not_allowed" }, 405, { allow: "POST" });
  // Owner-only: needs HUB_ACCESS_AUD and an Access assertion carrying an email (no service tokens, no Bearer).
  // verifyOwnerHubAuth fails closed with 401 when HUB_ACCESS_AUD is unset.
  const owner = await verifyOwnerHubAuth(request, env);
  if (owner instanceof Response) return owner;
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return jsonResponse({ error: "json_required" }, 415);
  }
  let query: string;
  let sourcesAsked: readonly (typeof SOURCES)[number][] = SOURCES;
  try {
    const body = await parseBoundedJsonObject(request, 4096);
    query = normaliseSearchArgs({ query: body?.query }).query;
    // The library section asks the library alone, so it never waits for mail, Drive or Notion.
    if (body?.only !== undefined) {
      if (body.only !== "library") throw new Error("unknown_only");
      sourcesAsked = ["clinical_rag"];
    }
  } catch {
    return jsonResponse({ error: "invalid_query" }, 400);
  }
  if (checkStoreSendPatientData(query).blocked) return jsonResponse({ error: "patient_data_refused" }, 422);
  query = redactSecrets(query);

  // Owner checked above. hubOwner opens the private library, so no other route may pass it.
  const { adapters, unavailable, notes } = buildCloudSearchAdapters(env, { hubOwner: true });
  const out = await runSearchEverywhere(env, { query, sources: sourcesAsked, limit: 20 }, { client: "hub-owner", adapters, unavailable });
  const sources = Object.fromEntries(sourcesAsked.map((name) => [name, {
    status: out.sources[name]?.status ?? "unavailable",
    items: out.results.filter(({ source }) => source === name).flatMap((result) => {
      const item = name === "mail_personal"
        ? { subject: result.title, date: result.date?.slice(0, 10) }
        : { title: result.title, link: safeLink(result.link), date: result.date?.slice(0, 10) };
      return checkStoreSendPatientData(Object.values(item).filter(Boolean).join("\n")).blocked ? [] : [item];
    }),
    ...(out.sources[name]?.status === "ok" && notes[name] ? { note: notes[name] } : {}),
  }]));
  return jsonResponse({
    sources,
    estop: out.estop ?? false,
  }, 200, { "cache-control": "no-store" });
}
