/**
 * One alarm when the PC goes off. These monitor targets are all served through the PC's tunnel, so two different
 * services unreachable at once is one fault: the PC is off, asleep or its link is down. One service still alerts by name.
 */
export const PC_LINK_TARGETS = new Set([
  "mail-mcp", "mail-mcp-tools", "clinical-rag", "clinical-rag-tools", "clinical-rag-search", "zotero-mcp", "zotero-mcp-tools",
]);
/** The PC's tunnel drops for a few minutes now and then, so its targets need a third failed check in a row before an alert. */
export const failuresBeforeAlert = (target: string) => (PC_LINK_TARGETS.has(target) ? 3 : 2);
/** Gateway codes meaning nothing answered behind the tunnel (0 = no response at all). A 500 is the service itself. */
export const NOTHING_BEHIND = new Set([0, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 530]);

/** A service and its "-tools" and "-search" checks are one service. */
export const serviceOf = (target: string) => target.replace(/-(?:tools|search)$/, "");

export interface LinkSample { target: string; ok: boolean; code: number | null | undefined }

/** The targets to treat as one PC fault, or none when fewer than two services are unreachable. */
export function pcLinkDown(samples: LinkSample[]): string[] {
  const down = samples
    .filter((s) => PC_LINK_TARGETS.has(s.target) && !s.ok && NOTHING_BEHIND.has(s.code ?? -1))
    .map((s) => s.target)
    // A search that runs out of time also has no code. It only means the PC is off when its own service is unreachable too.
    .filter((target, _i, all) => !target.endsWith("-search") || all.includes(serviceOf(target)));
  return new Set(down.map(serviceOf)).size >= 2 ? down.sort() : [];
}
