import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..");
const OWNER_BOUNDARY_FILE = "ownerApprovalBoundary.ts";
const OWNER_WORKER_FILES = new Set([OWNER_BOUNDARY_FILE, "ownerApprovalPoller.ts"]);

const OTHER_WORKER_BINDINGS = new Set<string>([
  // Separate notary worker (src/notaryWorker.ts).
  "NOTARY_BOTS",
  "NOTARY_KEY_ID",
  "NOTARY_OWNER_TELEGRAM_IDS",
  "NOTARY_SIGNING_KEY",
  "NOTARY_YES_WITHOUT_REPLY",
]);

/**
 * Bindings referenced via `env.<NAME>` in src/*.ts that are intentionally NOT declared in
 * josh-edge-hub's cloudflare.config.ts (separate worker bindings, optional opt-in switches/URLs,
 * legacy fallback bindings, or Secrets Store bindings populated outside default config).
 */
const OPTIONAL_OR_OTHER_WORKER_BINDINGS = new Set<string>([
  ...OTHER_WORKER_BINDINGS,
  // Legacy / optional KV backup backend.
  "BACKUPS_KV",
  // Optional opt-in feature switches / Sitting S3 gates (default off when unset).
  "ENABLE_READONLY_PC_CMD",
  "ENABLE_GROK_BOX_ROUTE",
  "GROK_BOX_ROUTE_URL",
  "HUB_ACTIONS_ENABLED",
  "GITHUB_NOTICES_TO_INBOX",
  "HEALTH_AGENT_TIERS",
  "SWITCHBOARD_EXPECT_RUNNING",
  "LIBRARY_INDEX_VERSION",
  "AGENT_USAGE_SINCE",
  // Optional health/probe URLs (inactive until configured).
  "WARD_FLOW_URL",
  "COMMUNICATION_URL",
  "HERMES_AGENT_HEALTH_URL",
  "MCP_BROKER_HEALTH_URL",
  "MCP_COMMS_HEALTH_URL",
  "MCP_CONTROL_HEALTH_URL",
  "MCP_PORTAL_HEALTH_URL",
  "PAGE_FETCH_PROBE_URL",
  // Optional secrets / Secrets Store bindings not yet bound in cloudflare.config.ts.
  "DRIVE_SEARCH_SA_KEY",
  "EDGE_WEBHOOK_SECRET",
  "GITHUB_LEDGER_READ_TOKEN",
  "SS_GITHUB_LEDGER_READ_TOKEN",
  "GITHUB_RULES_READ_TOKEN",
  "SS_GITHUB_RULES_READ_TOKEN",
  "GITHUB_WEBHOOK_TOKEN",
  "SS_GITHUB_WEBHOOK_TOKEN",
  "PAPERCLIP_ALERTS_API_KEY",
  "PAPERCLIP_FEED_READ_KEY",
  "SS_CF_WEBHOOK_AUTH_SECRET",
  "SS_MAIL_MCP_TOKEN",
  "SS_TELEGRAM_WEBHOOK_SECRET",
]);

const REQUIRED_SECRET_REFS = [
  "EDGE_CLIENT_TOKENS",
  "HUB_CHECKIN_KEYS",
  "HUB_ASK_KEYS",
  "HUB_VOICE_KEYS",
  "HUB_TEXT_KEYS",
  "HUB_RECEIPT_KEYS",
  "HUB_READ_KEYS",
  "APPROVAL_PUBLIC_KEYS",
  "APPROVAL_CLAIM_KEYS",
] as const;

function extractConfigEnvBlock(configText: string): string {
  const startMatch = /\benv\s*:\s*\{/.exec(configText);
  assert.ok(startMatch, "cloudflare.config.ts must contain an env: { ... } block");
  const openBrace = startMatch.index + startMatch[0].length - 1;
  let depth = 0;
  for (let i = openBrace; i < configText.length; i += 1) {
    const ch = configText[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return configText.slice(openBrace + 1, i);
    }
  }
  assert.fail("Unclosed env: { ... } block in cloudflare.config.ts");
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

function parseConfigBindings(envBlock: string): Set<string> {
  const keys = new Set<string>();
  const re = /\b([A-Z][A-Z0-9_]*)\s*:\s*(?:bindings\.|\{\s*type:)/g;
  for (const m of envBlock.matchAll(re)) keys.add(m[1]);
  return keys;
}

function parseEnvInterfaceFields(typesText: string, name: string): Set<string> {
  const pattern = new RegExp(`export interface ${name}(?: extends Env)? \\{([\\s\\S]*?)\\n\\}`);
  const match = pattern.exec(typesText);
  assert.ok(match, `Expected exported environment interface ${name}`);
  const fields = new Set<string>();
  for (const m of match[1].matchAll(/^\s*([A-Z][A-Z0-9_]*)\??\s*:/gm)) {
    fields.add(m[1]);
  }
  return fields;
}

function scanSrcEnvRefs(): Map<string, string[]> {
  const srcDir = path.join(ROOT, "src");
  const used = new Map<string, string[]>();
  for (const file of fs.readdirSync(srcDir).filter((f) => f.endsWith(".ts")).sort()) {
    const raw = fs.readFileSync(path.join(srcDir, file), "utf8");
    const code = stripComments(raw);
    for (const m of code.matchAll(/\benv\??\.([A-Z][A-Z0-9_]*)\b/g)) {
      const name = m[1];
      const list = used.get(name) ?? [];
      if (!list.includes(file)) list.push(file);
      used.set(name, list);
    }
  }
  return used;
}

describe("F1 cloudflare.config.ts binding drift checks", () => {
  const configText = fs.readFileSync(path.join(ROOT, "cloudflare.config.ts"), "utf8");
  const typesText = fs.readFileSync(path.join(ROOT, "src/types.ts"), "utf8");
  const envBlock = extractConfigEnvBlock(configText);
  const configBindings = parseConfigBindings(envBlock);
  const envFields = parseEnvInterfaceFields(typesText, "Env");
  const ownerEnvFields = parseEnvInterfaceFields(
    fs.readFileSync(path.join(ROOT, "src", OWNER_BOUNDARY_FILE), "utf8"),
    "OwnerBoundaryEnv",
  );
  const usedRefs = scanSrcEnvRefs();

  it("declares all live secret bindings as empty bindings.secret() references with no hardcoded values", () => {
    for (const name of REQUIRED_SECRET_REFS) {
      assert.ok(configBindings.has(name), `Missing binding in cloudflare.config.ts: ${name}`);
      const re = new RegExp(`\\b${name}\\s*:\\s*bindings\\.secret\\(\\s*\\)`);
      assert.match(envBlock, re, `${name} must use bindings.secret() with no arguments`);
    }
  });

  it("declares PAPERCLIP_RUNTIME_PULSE via env override defaulting to off", () => {
    assert.ok(configBindings.has("PAPERCLIP_RUNTIME_PULSE"));
    assert.match(configText, /const pulseMode\s*=[\s\S]*?PAPERCLIP_RUNTIME_PULSE\?\.trim\(\)\s*\|\|\s*"off"/);
    assert.match(envBlock, /\bPAPERCLIP_RUNTIME_PULSE\s*:\s*bindings\.text\(\s*pulseMode\s*\)/);
  });

  it("updates src/types.ts JSDoc comments to reflect bindings.secret() references only", () => {
    assert.doesNotMatch(typesText, /Never set in cloudflare\.config\.ts/);
    for (const name of ["EDGE_CLIENT_TOKENS", "HUB_CHECKIN_KEYS", "HUB_ASK_KEYS", "HUB_TEXT_KEYS", "HUB_READ_KEYS"]) {
      assert.ok(envFields.has(name), `Missing ${name} in Env interface`);
    }
  });

  it("has no undocumented env.<NAME> drift between src/*.ts, src/types.ts, and cloudflare.config.ts", () => {
    const undeclared: string[] = [];
    const missingFromEnvType: string[] = [];
    for (const [name, files] of [...usedRefs.entries()].sort()) {
      if (ownerEnvFields.has(name) && files.every((file) => OWNER_WORKER_FILES.has(file))) continue;
      if (!envFields.has(name) && !OTHER_WORKER_BINDINGS.has(name)) {
        missingFromEnvType.push(`${name} (${files.join(", ")})`);
      }
      if (!configBindings.has(name) && !OPTIONAL_OR_OTHER_WORKER_BINDINGS.has(name)) {
        undeclared.push(`${name} (${files.join(", ")})`);
      }
    }
    assert.deepEqual(missingFromEnvType, [], `env.<NAME> missing from src/types.ts Env: ${missingFromEnvType.join("; ")}`);
    assert.deepEqual(undeclared, [], `env.<NAME> missing from cloudflare.config.ts and allowlist: ${undeclared.join("; ")}`);
  });

  it("keeps owner approval Worker bindings out of the shared hub", () => {
    for (const name of ownerEnvFields) {
      assert.ok(!envFields.has(name), `${name} must stay out of the shared Env`);
      assert.ok(!configBindings.has(name), `${name} must stay out of cloudflare.config.ts`);
    }
  });

  it("declares every cloudflare.config.ts binding in src/types.ts Env and keeps allowlist free of stale entries", () => {
    const missingInTypes = [...configBindings].filter((k) => !envFields.has(k)).sort();
    assert.deepEqual(missingInTypes, [], `Config bindings missing from Env: ${missingInTypes.join(", ")}`);
    const staleAllowlist = [...OPTIONAL_OR_OTHER_WORKER_BINDINGS].filter((k) => configBindings.has(k)).sort();
    assert.deepEqual(staleAllowlist, [], `Remove bindings now declared in cloudflare.config.ts from allowlist: ${staleAllowlist.join(", ")}`);
  });
});
