/**
 * "If this is down" lines (B8 F12). Static, plain English, no user data. Keyed by monitor target name or
 * connection / service check-in id. Unknown ids get IMPACT_FALLBACK, never a guess.
 */
export const IMPACT_FALLBACK = "Impact not recorded yet";

export const IMPACTS: Readonly<Record<string, string>> = Object.freeze({
  // Edge monitor targets (src/monitor.ts)
  "paperclip-hub": "Agents can't pick up or report tasks",
  "openclaw-cloud": "OpenClaw cloud agent runs stop",
  "mail-mcp": "Agents can't read or draft mail",
  "mail-mcp-tools": "Agents can't list or use mail tools",
  "clinical-rag": "PC-only library tools stop; agents still search the online copy",
  "clinical-rag-tools": "Clinical library tools can't be listed or used by cloud agents",
  "clinical-rag-search": "The library copy on your PC is slow or failing. Agents use the online copy",
  "zotero-mcp":"Citation and PDF search stops",
  "zotero-mcp-tools": "Citation and PDF search tools can't be listed or used",
  "psychiatry-tools": "Psychiatry calculators and helper tools are unreachable",
  bedchart: "The bed chart site is unreachable",
  "ward-flow-backend": "Ward Flow's shared board can't load or save",
  "ward-flow": "The Ward Flow site is unreachable",
  communication: "The Communication site is unreachable",
  "hermes-agent": "Hermes cloud coordination and phone messaging stop",
  "josh-mcp-gateway": "Cloud agents lose access to gateway tools, mail and clinical search",
  "josh-telegram-bots": "Private Telegram bots for Grok, Dot and Claude stop relaying",
  "josh-approval-notary": "Signed Telegram approval records stop being issued or verified",
  // Check-in connections and services
  paperclip: "Agents can't pick up or report tasks",
  telegram: "Alerts and approvals in Telegram stop",
  hermes: "Hermes cloud coordination and phone messaging stop",
  "hermes-cloud": "Hermes cloud coordination and phone messaging stop",
  "edge-hub": "This hub, check-ins and ESTOP stop being recorded",
  "cloudflare-edge": "This hub, check-ins and ESTOP stop being recorded",
  "page-fetch": "Daily read-only public page fetching stops",
  cloudflare: "Edge hub changes and deploy checks can't be seen",
  "outlook-local": "Agents can't read or draft Outlook mail",
  notion: "Notion pages and docs can't be read or updated by agents",
  "github-mcp-server": "Agents can't read or open pull requests on GitHub",
  "pc-monitor": "PC health and connector restarts can't be seen",
  "search-everywhere": "Cross-source search stops",
  supabase: "Agents can't reach Supabase projects",
  railway: "Agents can't check or restart Railway services",
  sentry: "Error reports can't be read by agents",
  onepassword: "Agents can't fetch stored credentials",
  "openclaw-tray": "OpenClaw's PC link stops",
  "backup-mail": "The mail backup isn't being refreshed",
  "backup-paperclip-drive": "The Paperclip copy in Google Drive isn't being refreshed",
  "backup-openclaw": "The OpenClaw backup isn't being refreshed",
  "backup-hermes-fixes": "The backup of the Hermes safety fixes isn't being refreshed",
  "library-daily-test": "Daily check of the public clinical library search stops",
  // Additional registry connections (agent-estate/registry/connections)
  agentvault: "Agents can't look up or manage stored vault references",
  "browser-use": "Cloud browser tasks stop",
  "chrome-devtools-mcp": "Agents can't inspect or debug pages in Chrome",
  "colab-headless": "Headless Colab GPU jobs can't run",
  "colab-mcp": "Cloud agents can't run or check Colab notebooks",
  composio: "Agents lose Composio third-party app connectors",
  context7: "Agents can't fetch up-to-date library docs",
  deepwiki: "Agents can't query public repo docs via DeepWiki",
  "estate-heal": "Automated connector health checks and repairs on the PC stop",
  "external-agents": "Cloud handoffs to external agent connectors stop",
  figma: "Agents can't read Figma designs or specs",
  "gh-cli": "GitHub CLI commands for PRs, issues and checks stop",
  gmail: "Agents can't read or search Gmail",
  "google-drive": "Agents can't list or read Google Drive files",
  hugging_face: "Agents can't search or fetch Hugging Face models and datasets",
  "josh-estate-mcp-portal": "Estate portal MCP tools become unreachable",
  "josh-gateway": "Claude and cloud agents lose the main MCP tool gateway",
  "josh-mcp-broker": "Cloud MCP broker routing stops",
  "josh-mcp-comms": "Cloud MCP comms tools become unreachable",
  "josh-mcp-control": "Cloud MCP control tools become unreachable",
  "local-chats": "Agents can't read local chat history on the PC",
  "microsoft-365": "Agents can't access Microsoft 365 apps through Claude",
  node_repl: "Agents lose the local Node REPL helper",
  "parallel-search": "Parallel web search stops for agents",
  playwright: "Automated browser checks and tests on the PC stop",
  semgrep: "Semgrep security scans can't run through MCP",
  supermemory: "Shared long-term agent memory reads and saves stop",
  "supermemory-docs": "Agents can't search Supermemory documentation",
  todoist: "Agents can't read or add Todoist tasks",
  vercel: "Agents can't check or manage Vercel deployments",
  "wispr-flow": "Wispr Flow voice transcript integration stops",
  zotero: "Citation and PDF search stops",
  // The owner's own sign-ins (src/functionalProbes.ts)
  "my-sign-ins": "The hub can't tell whether your mail, calendars and Todoist are connected",
  "my-mail-outlook": "Your Outlook mail doesn't show on the hub",
  "my-mail-stoicable": "Your Stoicable mail doesn't show on the hub",
  "my-mail-examined-learning": "Your Examined Learning mail doesn't show on the hub",
  "my-calendar-outlook": "Your Outlook calendar doesn't show on the hub",
  "my-calendar-stoicable": "Your Stoicable calendar doesn't show on the hub",
  "my-calendar-examined-learning": "Your Examined Learning calendar doesn't show on the hub",
  "my-todoist": "Your Todoist tasks don't show on the hub",
  // PC faults (src/pcAlerts.ts)
  "drive-d": "Agent work folders on D: can't be used, and jobs that need them fail",
  "health-reports": "A full disk, a missing drive or an overloaded PC won't be noticed",
});

export function impactFor(id: string): string {
  return Object.prototype.hasOwnProperty.call(IMPACTS, id) ? IMPACTS[id] : IMPACT_FALLBACK;
}

/** Impact for an incident key such as `monitor:<target>` or `checkin:<id>`. */
export function incidentKeyImpact(key: string): string {
  const i = key.indexOf(":");
  return i < 0 ? IMPACT_FALLBACK : impactFor(key.slice(i + 1));
}
