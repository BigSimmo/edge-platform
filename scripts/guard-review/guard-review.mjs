#!/usr/bin/env node
// guard-review: commit status `guard-review` on a PR head sha.
//   success: no guard files changed and no RISK: high/top line (scope "guard", the default; no self-review needed),
//   or an independent `REVIEW: APPROVE <exact head sha>` exists.
//   With config scope "all", every PR needs that approval except authors listed in exemptAuthors (bots), unless guard files changed.
//   failure: guard files changed and no valid independent approval for the current head.
// Mirrors BigSimmo/ai-rules scripts/agent_approved_merge.py (parse_approval, approved_for_head).
// Every agent shares one GitHub login, so independence is honour-based: the PR body declares
// `AUTHOR-AGENT: <name>`, the approval comment declares `REVIEWER: <name>` on its own line, and they must differ.
// AUTHOR-AGENT, REVIEWER, RISK: high and SELF-REVIEW: PASS match case-insensitively and allow trailing text
// on the marker line. REVIEW: APPROVE stays exact (full sha, no trailing text); CHANGES still cancels approvals.
// A comment or review from a DIFFERENT GitHub login is accepted without the declarations.
// Hardened 20 Dec 2026 (Antigravity review of PR 269): the approval line must be exactly
// `REVIEW: APPROVE <full 40-char sha>` (no trailing text, no indentation); a later trusted
// `REVIEW: CHANGES` comment cancels earlier approvals; a PR with no author login and a truncated
// API listing both fail closed.
// Ported from BigSimmo/agent-estate tools/guard-review (PR 405, 22 Dec 2026), which replaces the earlier review cap here
// (JOSA-1658). Keep the two in step. Only the config differs.
// Runs from the default branch only (see .github/workflows/guard-review.yml); PR code is never executed.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export const CONTEXT = 'guard-review';
export const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
// Only the exact BigSimmo Apps count alongside trusted associations; every other bot is refused.
// The reviews-only App (Josh, 24 Dec 2026 19:45 AWST: "yes, add the reviewer"). It has never committed, so GitHub gives it
// no association; its fixed account number proves who it is.
export const REVIEW_APP = Object.freeze({ login: 'bigsimmo-reviewer[bot]', id: 371360510 });
export const TRUSTED_REVIEWER_BOTS = new Set(['bigsimmo-agents[bot]', REVIEW_APP.login]);
const APPROVE_RE = /^REVIEW(?:ER)?: APPROVE ([0-9a-fA-F]{40})[ \t]*$/;
const SELF_REVIEW_RE = /^SELF-REVIEW: PASS ([0-9a-fA-F]{40})(?![0-9a-fA-F])/i;
// Owner override (Josh, 21 Dec 2026 20:39 AWST, card "Keep the review" as the default): when Josh says in chat that
// he overrides the agent review on a named PR, the author agent posts a column-0 `OWNER-OVERRIDE: <full head sha>`
// and `JOSH-WORDS: "<his words>" (<day Mon year hh:mm> AWST)` in the same comment. It replaces only the agent review; the author's
// self-review is still required and a standing REVIEW: CHANGES still blocks. Never write one without Josh's words.
const OWNER_OVERRIDE_RE = /^OWNER-OVERRIDE: ([0-9a-fA-F]{40})$/;
const OWNER_APPROVAL_RE = /^OWNER-APPROVAL: ([0-9a-fA-F]{40})$/;
const JOSH_WORDS_RE = /^JOSH-WORDS: "([^"]{3,})" \((\d{1,2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}),? ([01]\d|2[0-3]):([0-5]\d) AWST\)$/;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// When Josh spoke, from the stated Perth time (UTC+8), or NaN for a date that doesn't exist.
const spokenAt = ([, , day, month, year, hour, minute]) => {
  const at = Date.UTC(Number(year), MONTHS.indexOf(month), Number(day), Number(hour) - 8, Number(minute));
  return new Date(at + 8 * 3_600_000).getUTCDate() === Number(day) ? at : NaN;
};
// His words must be an affirmative grant naming this PR: "Yes, override and merge PR 7",
// "approve PR 7", "yes, merge 7", "merge PRs 5, 6, and 7", or "I give explicit permission to merge PR 7".
// The wording need not say "override". A question, a refusal, a condition, a quote, unnamed wording,
// or permission for a different step such as review or test doesn't count.
const RELAYED_GRANT_RE = /^\s*(?:>|'|\u2018)|\b(?:josh|he|she|they|owner|agent|user)\s+(?:said|wrote|replied|approved|quoted)\b|["\u201c\u201d]/i;
const GRANT_CONDITION_RE = /\b(?:if|once|when|unless|assuming|provided|pending|after|until|but not|not yet|tomorrow|as soon as)\b/i;
const GRANT_EXCLUSION_RE = /\b(?:skip|close|closing|leave|ignore|instead|except|only|apart from|excluding|without)\b/i;
const OWNER_APPROVAL_EXCLUSION_RE = /\b(?:skip|close|closing|leave|ignore|instead|except|apart from|excluding|without|revert|reverted|reverting|block|blocked|blocking|pause|paused|pausing|drop|dropped|dropping|delete|deleted|deleting|defer|deferred|deferring|draft|drafted|drafting)\b|\bbut\s+(?:not|check|wait|hold|first|leave|skip|don'?t)\b/i;
// Permission to review, test, audit, comment on, or read a PR is never permission to override or merge it.
const NON_MERGE_ACTION_RE = /\b(?:reviewing|test|testing|audit|auditing|comment|commenting|read|reading)\b/i;
// `review`/`reviews` is only valid as the direct object of `override` (never "merge review", "review of merge",
// "review the override", "review merge blockers", or "approve review").
const VALID_OVERRIDE_REVIEW_RE = /\boverride\s+(?:(?:the|my|this|that)\s+)?(?:(?:agent|guard|outside|independent)\s+){0,2}reviews?\b/i;
const INVALID_REVIEW_PHRASE_RE = /\b(?:merge|merging)\s+reviews?\b|\breviews?\s+(?:of\s+)?(?:the\s+)?(?:merge|merging|override|blockers?)\b/i;
const hasInvalidReviewUse = (text) =>
  /\breviews?\b/i.test(text) && (!VALID_OVERRIDE_REVIEW_RE.test(text) || INVALID_REVIEW_PHRASE_RE.test(text));
// Typed permission can settle a review blocker or authorise a merge, never a force-push, an admin merge,
// a push to a protected branch, or a guard/CI/verify bypass (in any verb inflection or separator form).
const PROHIBITED_ACTION_RE = new RegExp(
  [
    String.raw`(?:^|[^a-z0-9])forced?[\s._/-]{0,2}push(?:ing|ed|es)?(?:$|[^a-z0-9])`,
    String.raw`(?:^|\s)--force(?:-with-lease)?(?:$|[^a-z0-9-])`,
    String.raw`(?:^|[^a-z0-9])push(?:ing|ed|es)?\s+-f(?:$|[^a-z0-9])`,
    String.raw`(?:^|[^a-z0-9])force[\s._/-]{1,2}with[\s._/-]{1,2}lease(?:$|[^a-z0-9])`,
    String.raw`(?:^|[^a-z0-9])admin[\s._/-]{0,2}merg(?:e|ing|ed|es)(?:$|[^a-z0-9])`,
    String.raw`(?:^|\s)--admin(?:$|[^a-z0-9-])`,
    String.raw`(?:^|[^a-z0-9])direct(?:ly)?[\s._/-]{1,2}push(?:ing|ed|es)?(?:$|[^a-z0-9])`,
    String.raw`(?:^|[^a-z0-9])bypass(?:ing|ed|es)?[\s._/-]{1,2}(?:the[\s._/-]{1,2})?(?:guard|reviews?|checks?|gate|ci)(?:$|[^a-z0-9])`,
    String.raw`(?:^|[^a-z0-9])skip(?:ping|ped|s)?[\s._/-]{1,2}(?:the[\s._/-]{1,2})?(?:ci|checks?|tests?|reviews?|guard)(?:$|[^a-z0-9])`,
    String.raw`(?:^|\s)--no-verify(?:$|[^a-z0-9-])|(?:^|[^a-z0-9])no[\s._/-]{1,2}verify(?:$|[^a-z0-9])`,
  ].join('|'),
  'i',
);
const PUSH_INFLECTION_RE = /(?:^|[^a-z0-9])push(?:ing|ed|es)?(?:$|[^a-z0-9])/i;
const PROTECTED_BRANCH_RE = /(?:^|[^a-z0-9])(?:main|master|phasea[-_]estop|review[-_]base)(?:$|[^a-z0-9])/i;
const hasProhibitedAction = (text) =>
  PROHIBITED_ACTION_RE.test(text) || (PUSH_INFLECTION_RE.test(text) && PROTECTED_BRANCH_RE.test(text));

// Two-tier repo-target validation (zero arbitrary hyphen/slash wildcards):
// - Tier 1 (when repo / pr.base.repo / config.repo is known): accept ONLY that exact repo (plus official rename aliases).
// - Tier 2 (when all repo context is omitted in direct unit calls): accept ONLY the closed canonical estate repo set under BigSimmo.
const VALID_REPO_SPEC_RE = /^[a-z0-9](?:[a-z0-9._-]{0,98}[a-z0-9])?(?:\/[a-z0-9](?:[a-z0-9._-]{0,98}[a-z0-9])?)?$/i;
const ESTATE_OWNER = 'bigsimmo';
const ESTATE_REPOS = new Set([
  'edge-platform',
  'ai-rules',
  'agent-estate',
  'hermes-agent',
  'josh-mcp-gateway',
  'mcp-servers',
  'clinical-rag-mcp',
  'outlook-local-mcp',
  'cloud-docling-mcp',
  'zotero-local-mcp',
  'openclaw-pc-integrations',
  'system-ledger',
  'agent-backups',
  'openclaw-hermes-config-backups',
  'ward-flow-backup',
  'psychsift',
  'ward-flow',
  'communication',
  'medications',
  'caring-contacts',
  'cloudflare-edge-hub',
]);
const REPO_ALIASES = new Map([
  ['bigsimmo/edge-platform', ['bigsimmo/cloudflare-edge-hub', 'cloudflare-edge-hub']],
  ['edge-platform', ['cloudflare-edge-hub', 'bigsimmo/cloudflare-edge-hub']],
]);
const resolveRepoTarget = (pr, repo = '', config = null) => {
  if (typeof repo === 'string' && repo.trim()) return repo.trim();
  const r = pr?.base?.repo;
  if (r && typeof r === 'object') {
    if (typeof r.full_name === 'string' && r.full_name.trim()) return r.full_name.trim();
    if (typeof r.name === 'string' && r.name.trim()) {
      const owner = typeof r.owner?.login === 'string' ? r.owner.login.trim() : '';
      return owner ? `${owner}/${r.name.trim()}` : r.name.trim();
    }
  }
  if (typeof config?.repo === 'string' && config.repo.trim()) return config.repo.trim();
  return '';
};
const allowedTargetRepos = (repoTarget) => {
  const raw = typeof repoTarget === 'string' ? repoTarget.trim().toLowerCase() : '';
  if (!raw || !VALID_REPO_SPEC_RE.test(raw)) return new Set();
  const out = new Set([raw]);
  const slash = raw.indexOf('/');
  if (slash > 0) {
    out.add(raw.slice(slash + 1));
  } else if (ESTATE_REPOS.has(raw)) {
    out.add(`${ESTATE_OWNER}/${raw}`);
  }
  for (const alias of REPO_ALIASES.get(raw) || []) out.add(alias);
  return out;
};
const isEstateRepoToken = (token) => {
  const low = String(token || '').trim().toLowerCase();
  if (!low || !VALID_REPO_SPEC_RE.test(low)) return false;
  const slash = low.indexOf('/');
  if (slash >= 0) return low.slice(0, slash) === ESTATE_OWNER && ESTATE_REPOS.has(low.slice(slash + 1));
  return ESTATE_REPOS.has(low);
};
const isRecognizedRepoToken = (token, repoTarget) => {
  const low = String(token || '').trim().toLowerCase();
  if (!low || !VALID_REPO_SPEC_RE.test(low)) return false;
  const target = typeof repoTarget === 'string' ? repoTarget.trim() : '';
  if (target) {
    const allowed = allowedTargetRepos(target);
    if (allowed.size === 0) return false; // malformed repoTarget fails closed
    return allowed.has(low) || isEstateRepoToken(low);
  }
  return isEstateRepoToken(low);
};
const matchesTargetRepo = (token, repoTarget) => {
  const low = String(token || '').trim().toLowerCase();
  if (!low || !VALID_REPO_SPEC_RE.test(low)) return false;
  const target = typeof repoTarget === 'string' ? repoTarget.trim() : '';
  if (target) return allowedTargetRepos(target).has(low);
  return isEstateRepoToken(low);
};

// Disjoint, strictly ordered action clauses (no unordered filler bags, no duplicate named capture groups).
// `reviews?|checks?|blockers?` are permitted ONLY as the direct object of `override`.
const OVERRIDE_OBJ = String.raw`(?:(?:the|my|this|that) )?(?:(?:agent|guard|outside|independent) ){0,2}(?:reviews?|checks?|blockers?)`;
const ACK_BASE = String.raw`(?:yes|yep|yeah|ok|okay|sure)`;
const LEAD_OVERRIDE = String.raw`(?:${ACK_BASE}[,.!:]? (?:and )?)?(?:go ahead(?:[,.!:] (?:(?:and|to) )?| (?:and|to) ))?(?:please )?`;
const LEAD_OWNER = String.raw`(?:(?:${ACK_BASE}|approved)[,.!:]? (?:and )?)?(?:go ahead(?:[,.!:] (?:(?:and|to) )?| (?:and|to) ))?(?:please )?`;
const PERMISSION_HEAD = String.raw`(?:` +
  String.raw`i (?:hereby )?give(?: you)?(?: my)?(?: explicit| full)? permission|` +
  String.raw`you have my(?: explicit| full)? permission|` +
  String.raw`i grant(?: you)?(?: my)?(?: explicit| full)? permission|` +
  String.raw`permission granted|` +
  String.raw`(?:explicit|full) permission` +
  String.raw`)`;
const makeClause = (prefix, { allowBareNumber = false, allowTrailingMerge = false } = {}) => ({
  re: new RegExp(`^${prefix}(.+)$`, 'i'),
  allowBareNumber,
  allowTrailingMerge,
});
const buildCommonClauses = (lead) => [
  // 1. override <review|check|blocker> on/for/of <explicit PR> [at <sha>] [and merge [it|them|both]]
  makeClause(String.raw`${lead}(?:i )?override ${OVERRIDE_OBJ} (?:on|for|of) `, { allowBareNumber: false, allowTrailingMerge: true }),
  // 2. override [<review|check|blocker>] and merge <PR|num> [at <sha>]
  makeClause(String.raw`${lead}(?:i )?override (?:${OVERRIDE_OBJ} )?and merge `, { allowBareNumber: true, allowTrailingMerge: false }),
  // 3. override <explicit PR> [at <sha>] [and merge [it|them|both]]
  makeClause(String.raw`${lead}(?:i )?override `, { allowBareNumber: false, allowTrailingMerge: true }),
  // 4. merge <PR|num> [at <sha>]
  makeClause(String.raw`${lead}merge `, { allowBareNumber: true, allowTrailingMerge: false }),
  // 5. [i] approve[d|s] (and merge | to merge | merging | [the] merge [of]) <PR|num> [at <sha>]
  makeClause(String.raw`${lead}(?:i )?approve[ds]? (?:and merge|to merge|merging|(?:the )?merge(?: of)?) `, { allowBareNumber: true, allowTrailingMerge: false }),
  // 6. [i] approve[d|s] <explicit PR> [at <sha>] [and merge [it|them|both]]
  makeClause(String.raw`${lead}(?:i )?approve[ds]? `, { allowBareNumber: false, allowTrailingMerge: true }),
  // 7. <permission> to merge <PR|num> [at <sha>]
  makeClause(String.raw`${lead}${PERMISSION_HEAD} to merge `, { allowBareNumber: true, allowTrailingMerge: false }),
  // 8a. <permission> to override <review|check|blocker> on/for/of <explicit PR> [at <sha>] [and merge ...]
  makeClause(String.raw`${lead}${PERMISSION_HEAD} to override ${OVERRIDE_OBJ} (?:on|for|of) `, { allowBareNumber: false, allowTrailingMerge: true }),
  // 8b. <permission> to override [<review|check|blocker>] and merge <PR|num> [at <sha>]
  makeClause(String.raw`${lead}${PERMISSION_HEAD} to override (?:${OVERRIDE_OBJ} )?and merge `, { allowBareNumber: true, allowTrailingMerge: false }),
  // 8c. <permission> to override <explicit PR> [at <sha>] [and merge ...]
  makeClause(String.raw`${lead}${PERMISSION_HEAD} to override `, { allowBareNumber: false, allowTrailingMerge: true }),
  // 9. <permission> for|on <explicit PR> [at <sha>] [and merge ...]
  makeClause(String.raw`${lead}${PERMISSION_HEAD} (?:for|on) `, { allowBareNumber: false, allowTrailingMerge: true }),
];
const OVERRIDE_CLAUSES = buildCommonClauses(LEAD_OVERRIDE);
const OWNER_CLAUSES = [
  ...buildCommonClauses(LEAD_OWNER),
  // 10. go ahead with / proceed with [merging | [the] merge of] <explicit PR> [at <sha>]
  makeClause(String.raw`${LEAD_OWNER}(?:go ahead|proceed) with (?:(?:merging|(?:the )?merge of) )?`, { allowBareNumber: false, allowTrailingMerge: false }),
  // 11. ship / land / apply <explicit PR> [at <sha>]
  makeClause(String.raw`${LEAD_OWNER}(?:ship|land|apply) `, { allowBareNumber: false, allowTrailingMerge: false }),
];

const TRAILING_PUNCT_RE = /[.!]$/;
const TRAILING_MOD_OVERRIDE_RE = /,? (?:please|now)$/i;
const TRAILING_MOD_OWNER_RE = /,? (?:only|please|now)$/i;
const TRAILING_MERGE_RE = / and merge(?: (?:it|them|both))?$/i;
const TRAILING_SHA_RE = / at ([0-9a-f]{7,40})$/i;
const LIST_SEP_RE = /(?: ?, ?(?:and|&) | ?, ?| (?:and|&) )/i;
const PLAIN_PR_RE = /^(?:(prs?|pull requests?)(?: #?|#)|(#))?([1-9]\d*)$/i;
const COMPACT_REPO_PR_RE = /^([a-z0-9._/-]{1,140})#([1-9]\d*)$/i;
const SPACED_REPO_PR_RE = /^([a-z0-9._/-]{1,140}) (?:(prs?|pull requests?)(?: #?|#)|(#))?([1-9]\d*)$/i;

const parseTargetTail = (rawTail, { allowOnly = false, allowTrailingMerge = false } = {}) => {
  let tail = rawTail.trim();
  if (!tail) return null;
  tail = tail.replace(TRAILING_PUNCT_RE, '').trim();
  tail = tail.replace(allowOnly ? TRAILING_MOD_OWNER_RE : TRAILING_MOD_OVERRIDE_RE, '').trim();
  let sha = '';
  const shaAfter = TRAILING_SHA_RE.exec(tail);
  if (shaAfter) {
    sha = shaAfter[1];
    tail = tail.slice(0, shaAfter.index).trim();
  }
  if (allowTrailingMerge) {
    const mergeTrail = TRAILING_MERGE_RE.exec(tail);
    if (mergeTrail) {
      tail = tail.slice(0, mergeTrail.index).trim();
      if (!sha) {
        const shaBefore = TRAILING_SHA_RE.exec(tail);
        if (shaBefore) {
          sha = shaBefore[1];
          tail = tail.slice(0, shaBefore.index).trim();
        }
      }
    }
  }
  tail = tail.replace(/^(?:the|this|that) /i, '').trim();
  return tail ? { listText: tail, sha } : null;
};

const matchPrTargetList = (listText, prNumber, repoTarget, { allowBareNumber = false } = {}) => {
  const items = listText.split(LIST_SEP_RE);
  if (!items.length) return false;
  let inheritedRepo = '';
  let inheritedMarker = false;
  let matched = false;
  for (const rawItem of items) {
    const item = rawItem.trim();
    if (!item) return false;
    let itemRepo = '';
    let hasMarker = false;
    let num = 0;
    let m = PLAIN_PR_RE.exec(item);
    if (m) {
      hasMarker = Boolean(m[1] || m[2]);
      num = Number(m[3]);
    } else if ((m = COMPACT_REPO_PR_RE.exec(item))) {
      itemRepo = m[1];
      hasMarker = true;
      num = Number(m[2]);
    } else if ((m = SPACED_REPO_PR_RE.exec(item))) {
      itemRepo = m[1];
      hasMarker = Boolean(m[2] || m[3]);
      num = Number(m[4]);
    } else {
      return false;
    }
    if (itemRepo) {
      if (!isRecognizedRepoToken(itemRepo, repoTarget)) return false;
      inheritedRepo = itemRepo;
      inheritedMarker = hasMarker;
    } else if (hasMarker) {
      inheritedMarker = true;
    }
    if (!hasMarker && !allowBareNumber && !(inheritedMarker && !itemRepo)) return false;
    if (num === prNumber) {
      const effectiveRepo = itemRepo || inheritedRepo;
      if (!effectiveRepo || matchesTargetRepo(effectiveRepo, repoTarget)) matched = true;
    }
  }
  return matched;
};

const quotedShaMatchesHead = (quotedSha, head) => {
  if (!quotedSha) return true;
  if (typeof quotedSha !== 'string' || !/^[0-9a-f]{7,40}$/i.test(quotedSha)) return false;
  const want = quotedSha.toLowerCase();
  const heads = Array.isArray(head) ? head : [head];
  return heads.some((h) => typeof h === 'string' && /^[0-9a-f]{40}$/i.test(h) && h.toLowerCase().startsWith(want));
};

const hasCommonGrantRejection = (text) =>
  !text
  || text.includes('?')
  || RELAYED_GRANT_RE.test(text)
  || REFUSAL_RE.test(plainQuotes(text))
  || GRANT_CONDITION_RE.test(text)
  || NON_MERGE_ACTION_RE.test(text)
  || hasInvalidReviewUse(text)
  || hasProhibitedAction(text);

const matchGrantClauses = (text, clauses, prNumber, head, repoTarget, { allowOnly = false } = {}) => {
  for (const { re, allowBareNumber, allowTrailingMerge } of clauses) {
    const m = re.exec(text);
    if (!m) continue;
    const parsed = parseTargetTail(m[1], { allowOnly, allowTrailingMerge });
    if (!parsed) continue;
    if (!quotedShaMatchesHead(parsed.sha, head)) return false;
    if (matchPrTargetList(parsed.listText, prNumber, repoTarget, { allowBareNumber })) return true;
  }
  return false;
};

const grantsOverride = (words, number, head = '', repo = '') => {
  const prNumber = Number(number);
  if (!Number.isInteger(prNumber) || prNumber <= 0) return false;
  const text = String(words ?? '').trim().replace(/\s+/g, ' ');
  if (hasCommonGrantRejection(text) || GRANT_EXCLUSION_RE.test(text)) return false;
  return matchGrantClauses(text, OVERRIDE_CLAUSES, prNumber, head, repo, { allowOnly: false });
};

// Whole-sentence grant for owner-words paths: preserves #233's whole-sentence protection against wrong-PR clauses
// ("Merge PR 9, revert PR 7") and conditionals ("merge PR 7 as soon as CI is green") while accepting Josh's plain
// grants ("Yes, merge 7", "merge PRs 5, 6, and 7", "approved, merge PR 7", "Approved to merge PR 226",
// "go ahead with PR 7", "Yes, merge PR 7 only", "Yes, merge PR 7, please", and "Approve <repo> PR #7 at <sha>").
const grantsOwnerWords = (words, number, head = '', repo = '') => {
  const prNumber = Number(number);
  if (!Number.isInteger(prNumber) || prNumber <= 0) return false;
  const text = String(words ?? '').trim().replace(/\s+/g, ' ');
  if (hasCommonGrantRejection(text) || OWNER_APPROVAL_EXCLUSION_RE.test(plainQuotes(text))) return false;
  return matchGrantClauses(text, OWNER_CLAUSES, prNumber, head, repo, { allowOnly: true });
};
// Two rounds at most (Josh, 22 Dec 2026 22:36 AWST). Once two commits have had an independent verdict and the last one
// was CHANGES, the author fixes each must-fix, proves it with a test, and posts these column-0 lines in one comment:
//   MUST-FIX-CLOSED: <full head sha>
//   TEST: <what proves it>
//   REVIEWER: <the AUTHOR-AGENT name>
export const MAX_ROUNDS = 2;
const CLOSED_RE = /^MUST-FIX-CLOSED: ([0-9a-fA-F]{40})$/;
const TEST_RE = /^TEST: \S.{2,}$/;
const CHANGES_SHA_RE = /^REVIEW(?:ER)?: (?:CHANGES|REQUEST[ _-]CHANGES|REJECT)[ \t]+([0-9a-fA-F]{40})(?![0-9a-fA-F])/i;
// `REVIEW: CHANGES` with no sha, or with any sha (a reviewer flagging the head or an older head) cancels approvals posted before it.
const CHANGES_RE = /^REVIEW(?:ER)?: (?:CHANGES|REQUEST[ _-]CHANGES|REJECT)\b/i;
export const PAGE_LIMIT = 30;
// Case-insensitive; trailing commentary on the marker line is ignored. The name is still a single token.
const AUTHOR_AGENT_RE = /^AUTHOR-AGENT:[ \t]*([A-Za-z0-9._-]+)(?![A-Za-z0-9._-])/im;
const REVIEWER_RE = /^REVIEWER:[ \t]*([A-Za-z0-9._-]+)(?![A-Za-z0-9._-])/im;
// Words that read as a verdict or a retraction are never a reviewer's name (mirrors ai-rules agent_approved_merge.py).
const NOT_REVIEWER_NAMES = new Set([
  'approve', 'approved', 'approves', 'approving', 'approval', 'lgtm', 'sgtm', 'change', 'changes',
  'changesrequested', 'changerequested', 'requestchanges', 'requestedchanges', 'requested', 'request', 'ok', 'okay',
  'yes', 'no', 'accept', 'accepted', 'pass', 'passed', 'fine', 'good', 'ship', 'shipit', 'merge', 'merged', 'reject',
  'rejected', 'block', 'blocked', 'blocking', 'hold', 'held', 'done', 'verified', 'none', 'null', 'na', 'retract',
  'retracted', 'withdraw', 'withdrawn', 'ignore', 'ignored', 'superseded', 'void', 'revoked', 'cancelled', 'canceled',
]);

export function loadConfig(path = join(dirname(fileURLToPath(import.meta.url)), 'guard-review.config.json')) {
  return validateConfig(JSON.parse(readFileSync(path, 'utf8')));
}

// A structurally wrong config must fail closed, never read as "no guard files" (an empty object would otherwise
// match nothing and pass every PR). The guard list needs at least one path and one word; every list is strings.
export function validateConfig(config) {
  const strings = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string' && x.trim() !== '');
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('guard-review config is not an object');
  for (const key of ['paths', 'words']) {
    if (!strings(config[key]) || config[key].length === 0) throw new Error(`guard-review config "${key}" must be a non-empty list of strings`);
  }
  for (const key of ['prefixes', 'basenames', 'exemptAuthors', 'topPaths', 'topPrefixes', 'recordPrefixes', 'testWorkflows', 'ownerWordsPaths', 'ownerWordsBasenames', 'ownerWordsWords']) {
    if (config[key] !== undefined && !strings(config[key])) throw new Error(`guard-review config "${key}" must be a list of strings`);
  }
  if (config.phiBasenameWord !== undefined && typeof config.phiBasenameWord !== 'boolean') throw new Error('guard-review config "phiBasenameWord" must be true or false');
  if (config.requireDifferentLogin !== undefined && typeof config.requireDifferentLogin !== 'boolean') throw new Error('guard-review config "requireDifferentLogin" must be true or false');
  if (config.scope !== undefined && config.scope !== 'guard' && config.scope !== 'all') throw new Error(`guard-review config scope "${config.scope}" is not "guard" or "all"`);
  if (config.repo !== undefined && (typeof config.repo !== 'string' || !VALID_REPO_SPEC_RE.test(config.repo.trim()))) {
    throw new Error('guard-review config "repo" must be a valid repository identifier');
  }
  return config;
}

// Whole-segment matching (Josh, 21 Dec 2026, friction item 22): a path is split into tokens on `/`, `.`, `_` and `-`,
// and an entry matches only when its own hyphen-separated tokens appear as a contiguous run of whole tokens
// ("guard-proxy" matches paperclip-guard-proxy.mjs; "key" no longer matches monkey.mjs or keyboard.md).
export const pathTokens = (low) => low.replace(/_/g, '-').split(/[/.-]+/).filter(Boolean);
export function hasPhrase(tokens, phrase) {
  const want = pathTokens(phrase.toLowerCase());
  if (!want.length) return false;
  for (let i = 0; i + want.length <= tokens.length; i++) if (want.every((w, j) => tokens[i + j] === w)) return true;
  return false;
}

// Judge what a change does, not which folder it is in (Josh, 22 Dec 2026 22:36 AWST). Documents and tests never need
// an outside review. A file moved out of a protected path is still seen under its old name.
export const isDocOrTest = (path) => {
  const low = path.toLowerCase();
  const base = low.split('/').pop();
  // Files that set agents' limits or name code to install are not documents, whatever their extension.
  // Nor is anything that GitHub or git runs by itself, such as a workflow named test-something.yml.
  if (/^\.git(hub|hooks)\//.test(low)) return false;
  // Text kept in a clinical folder can feed a clinical answer, so it is content rather than a note about the work.
  if (/(^|\/)clinical\//.test(low)) return false;
  if (/^(agents|claude|gemini)\.md$|^requirements.*\.txt$|^(codeowners|skill\.md)$/.test(base)) return false;
  // A test is known by its own name. A helper or data file in a tests/ or fixtures/ folder could be used by running code,
  // so there the ordinary path rules decide.
  return /\.(md|txt|rst)$/.test(base)
    || /^test[-_].*\.(mjs|cjs|js|ts|py)$/.test(base) || /\.(test|spec|e2e)\.[a-z0-9]+$/.test(base) || /_test\.py$/.test(base);
};
export function neverReviewed(path, config) {
  const low = path.toLowerCase();
  const named = [...(config.paths || []), ...(config.topPaths || [])].some((p) => p.toLowerCase() === low)
    || (config.basenames || []).some((b) => b.toLowerCase() === low.split('/').pop());
  if (named) return false;
  return isDocOrTest(low) || (low.endsWith('.json') && (config.recordPrefixes || []).some((p) => low.startsWith(p.toLowerCase())));
}

// The +/- lines of a unified patch that are not blank or a whole-line comment. A comment-looking line can really be text
// inside a string that opened further up, so comments are only recognised when the patch is one block that starts at the
// first line of the file, in JavaScript or Python, with no multi-line text, block comment or line continuation in it.
// Anywhere else, and for an instruction to a tool, every line counts as a real change.
const COMMENT_LINE = [[/\.(mjs|cjs|js|ts)$/, /^\s*\/\/(?!\/)/], [/\.py$/, /^\s*#(?!!)/]];
const DIRECTIVE = /@ts-|eslint|sourceMappingURL|coding[:=]|#\s*requires|type:\s*ignore|noqa|shellcheck|gitleaks|ggignore/i;
const AMBIGUOUS = /\\\s*$|`|"""|'''|\/\*|\*\//m;
const seenFromTheTop = (patch) => /^@@ -1(,\d+)? \+1(,\d+)? @@/.test(patch) && patch.split(/^@@ /m).length === 2;
const isNoise = (path, text) => !text.trim()
  || (!DIRECTIVE.test(text) && COMMENT_LINE.some(([ext, re]) => ext.test(path.toLowerCase()) && re.test(text)));
const changedLines = (path, patch) => {
  const whole = !seenFromTheTop(patch) || AMBIGUOUS.test(patch);
  return patch.split('\n').filter((l) => /^[+-]/.test(l) && (whole || !isNoise(path, l.slice(1))));
};

// True when the patch shows that a protected file's change cannot do harm: only whole-line comments changed, or a
// read-only test workflow only gained steps that run test files. The step form is a strict allowlist with no shell
// operators. A file with no patch text (binary, very large, or a rename with edits) is never treated as harmless.
const testStep = (line) => {
  if (/^\s*- name: [\w .,:()/-]+$/.test(line)) return true;
  const paths = /^\s*run: (?:node --test|python3?(?: -B| -W error)*) ([\w./* -]+)$/.exec(line)?.[1].trim().split(/\s+/);
  return Boolean(paths?.length) && paths.every((p) => !p.startsWith('-') && !p.includes('..') && isDocOrTest(p) && /\.(mjs|js|py)$/.test(p));
};
export function harmlessPatch(path, patch, config = {}) {
  if (typeof patch !== 'string' || !patch) return false;
  const changed = changedLines(path, patch);
  if (!changed.length) return true;
  return (config.testWorkflows || []).includes(path) && changed.every((l) => l[0] === '+' && testStep(l.slice(1)));
}

export function guardPaths(files, config) {
  const words = (config.words || []).map((w) => w.toLowerCase());
  const prefixes = (config.prefixes || []).map((p) => p.toLowerCase());
  const paths = new Set((config.paths || []).map((p) => p.toLowerCase()));
  const basenames = new Set((config.basenames || []).map((p) => p.toLowerCase()));
  const hit = new Set();
  for (const f of files) {
    if (neverReviewed(f, config)) continue;
    const low = f.toLowerCase();
    const base = low.split('/').pop();
    if (
      paths.has(low) ||
      basenames.has(base) ||
      prefixes.some((p) => low.startsWith(p)) ||
      words.some((w) => hasPhrase(pathTokens(low), w)) ||
      (config.phiBasenameWord && /(^|[^a-z])phi([^a-z]|$)/.test(base))
    ) hit.add(f);
  }
  return [...hit].sort();
}

// Lines are matched from column 0 (trailing spaces allowed): an indented or quoted line is not a verdict.
const trimTrailingSpaceTab = (s) => {
  let i = s.length;
  while (i > 0 && (s.charCodeAt(i - 1) === 32 || s.charCodeAt(i - 1) === 9)) i--;
  return i === s.length ? s : s.slice(0, i);
};
const lines = (body) => String(body || '').replace(/\r/g, '').split('\n').map(trimTrailingSpaceTab);

export function parseApproval(body) {
  for (const line of lines(body)) {
    const m = APPROVE_RE.exec(line);
    if (m) return m[1].toLowerCase();
  }
  return null;
}

export const requestsChanges = (body) => lines(body).some((l) => CHANGES_RE.test(l));

// `head` may be one sha or a list: the current head plus earlier heads whose PR diff is byte-for-byte the same
// (see sameDiffHeads), so a merge from the base that leaves the PR's own change untouched keeps its verdicts.
export function shaMatches(approved, head) {
  if (Array.isArray(head)) return head.some((h) => shaMatches(approved, h));
  return typeof approved === 'string' && approved.length === 40 && typeof head === 'string' && head.toLowerCase() === approved.toLowerCase();
}

// Carry-over (Josh, 21 Dec 2026 21:00 AWST and 22 Dec 2026 22:36 AWST: an approval still counts after a clean update
// from the main branch, or edits only to documents, comments or tests). A verdict for an earlier head S still counts at
// the current head H when the reviewed part of the PR is the same at both: the same files, status and changed lines with
// the same surrounding lines at the same place in the original file (a repeated block looks the same everywhere else, so
// the starting line is what tells two of them apart). Documents, tests, blank lines and whole-line comments are left out. Anything else that differs, a missing patch, or 300+ files means exact-head only.
const reviewedPatch = (path, patch) => {
  const keep = new Set(changedLines(path, patch));
  return patch.split(/^(?=@@ )/m)
    .map((hunk) => hunk.replace(/^@@ -(\d+)[^@]* @@/, '@@ -$1 @@').split('\n').filter((l) => !/^[+-]/.test(l) || keep.has(l)))
    .filter((hunk) => hunk.some((l) => /^[+-]/.test(l)))
    .map((hunk) => hunk.join('\n').trimEnd())
    .join('\n');
};
// `config` decides what is left out, by the same rule as the first review (neverReviewed). Without it nothing is.
// `modes` holds the Git file modes on each side ({ before, after }, path -> mode). A patch does not show a mode change,
// such as a file made executable, so each reviewed file's modes must be readable and are part of the signature.
const MODE_RE = /^(100644|100755|120000|160000)$/;
// Owner-words files (ESTOP, PHI, secret scanner, approval rules; Josh, 23 Dec 2026) are never left out and keep their
// whole patch, tests and comments included: any change to one between two heads ends a carried-over approval.
export const diffSignature = (files, config, modes = null) => {
  if (!Array.isArray(files) || files.length >= 300) return null;
  const owned = (f) => Boolean(config) && ownerWordsPaths([f.filename, f.previous_filename].filter(Boolean), config).length > 0;
  const exempt = (path) => Boolean(config) && neverReviewed(path, config);
  const code = files.filter((f) => owned(f) || !(exempt(f.filename) && (!f.previous_filename || exempt(f.previous_filename))));
  const rows = [];
  for (const f of code) {
    if (typeof f.patch !== 'string' && f.status !== 'removed' && !(f.status === 'renamed' && f.changes === 0)) return null;
    const strict = owned(f);
    const patch = typeof f.patch === 'string' ? (strict ? f.patch.replace(/\r/g, '').trimEnd() : reviewedPatch(f.filename, f.patch)) : '';
    const was = modes?.before.get(f.previous_filename || f.filename) || '';
    const now = modes?.after.get(f.filename) || '';
    if (modes && ((f.status !== 'added' && !MODE_RE.test(was)) || (f.status !== 'removed' && !MODE_RE.test(now)))) return null;
    if (!strict && f.status === 'modified' && f.patch && !patch && was === now) continue; // only comments changed in this file
    rows.push([strict ? 'owner-words' : '', f.filename, f.previous_filename || '', f.status, was, now, patch].join('\u0000'));
  }
  // Never empty: a PR with nothing to review has one fixed signature, so editing its documents changes nothing here.
  return ['reviewed part', ...rows.sort()].join('\u0001');
};

export function trustedCommenter(c, reviewApp = REVIEW_APP) {
  const user = c?.user || {};
  const login = (user.login || '').toLowerCase();
  if (login === reviewApp.login) return user.type === 'Bot' && Number.isInteger(reviewApp.id) && user.id === reviewApp.id;
  if (user.type === 'Bot' || login.endsWith('[bot]')) {
    return user.type === 'Bot' && TRUSTED_REVIEWER_BOTS.has(login) && c?.author_association === 'CONTRIBUTOR';
  }
  return TRUSTED_ASSOCIATIONS.has(c?.author_association);
}

// camelCase-aware tokens, so estopState.test.ts reads as estop + state and notaryWorker.ts as notary + worker. Used
// beside pathTokens (never instead), so a one-token entry such as "notaryrules" still matches notaryRules.ts.
export const camelTokens = (path) => pathTokens(String(path).replace(/([a-z0-9])([A-Z])/g, '$1-$2')
  .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2').toLowerCase());
// The file a test is named after: paperclip-upload-scan.test.mjs, test_phi.py and phi_test.py give their subject's stem.
const TEST_NAME = [/^(.+)\.(?:test|spec|e2e)\.[a-z0-9]+$/, /^test[-_](.+)\.[a-z0-9]+$/, /^(.+)_test\.py$/];
export const testSubject = (path) => {
  const base = String(path).toLowerCase().split('/').pop();
  for (const re of TEST_NAME) { const m = re.exec(base); if (m) return m[1].replace(/_/g, '-'); }
  return null;
};
const stemOf = (path) => String(path).toLowerCase().split('/').pop().replace(/\.[a-z0-9]+$/, '').replace(/_/g, '-');

// Paths touching ESTOP, patient filter, secret scanner, or approval rules require JOSH-WORDS alongside agent approval.
// Owner rule (Josh, 23 Dec 2026): every changed file on these paths counts, tests and comment-only edits included. Words
// match whole tokens of the plain or camelCase-split path, never substrings, and a test named after an explicitly listed
// file (paperclip-upload-scan.test.mjs for paperclip-upload-scan.mjs) counts as that file.
export function ownerWordsPaths(files, config) {
  const explicit = new Set((config.ownerWordsPaths || []).map((p) => p.toLowerCase()));
  const bases = new Set((config.ownerWordsBasenames || []).map((b) => b.toLowerCase()));
  const words = (config.ownerWordsWords || []).map((w) => w.toLowerCase());
  const stems = new Set([...explicit, ...bases].map(stemOf).filter(Boolean));
  return files.filter((f) => {
    const low = f.toLowerCase();
    const base = low.split('/').pop();
    const isDoc = /\.(md|txt|rst)$/.test(low);
    const tokens = pathTokens(low);
    const camel = camelTokens(f);
    const subject = testSubject(f);
    return explicit.has(low) || bases.has(base) || (Boolean(subject) && stems.has(subject))
      || (!isDoc && (words.some((w) => hasPhrase(tokens, w) || hasPhrase(camel, w))
        || (config.phiBasenameWord && /(^|[^a-z])phi([^a-z]|$)/.test(base))));
  }).sort();
}

// Josh's words on an owner-words path must carry a real date, no later than the comment or review that quotes them, and
// must not read as a refusal or a question ("no", "do not merge", "wait?"). The words are still copied in, not proven.
// Curly and look-alike apostrophes are read as a plain one first, so "don’t merge" is a refusal, as is any "n't".
const REFUSAL_RE = /\?|n't\b|\b(?:no|not|nope|dont|wont|cant|cannot|never|stop|wait|hold|holding|held|reject|rejected|refuse|refused|decline|declined|deny|denied|cancel|cancelled|canceled|revoke|revoked|revert|reverted|reverting|block|blocked|blocking|pause|paused|pausing|drop|dropped|dropping|delete|deleted|deleting|defer|deferred|deferring|draft|drafted|drafting|if|unless|except|maybe|later|pending|after|when|once|assuming|provided|before|until|unsure)\b/i;
const plainQuotes = (text) => String(text).replace(/[\u2018\u2019\u201b\u02bc\u2032\uff07`\u00b4]/g, "'");
const JOSH_WORDS_ANY_RE = /^JOSH-WORDS: "([^"]+)"/;
const hasRefusalWordsLine = (ls) => ls.some((l) => {
  const m = JOSH_WORDS_ANY_RE.exec(l);
  return Boolean(m) && REFUSAL_RE.test(plainQuotes(m[1]));
});
const ownerWordsLine = (ls, postedAt, cutoff = '', number = 0, head = '', repo = '') => {
  if (hasRefusalWordsLine(ls)) return false;
  return ls.some((l) => {
    const m = JOSH_WORDS_RE.exec(l);
    if (!m || REFUSAL_RE.test(plainQuotes(m[1]))) return false;
    if (!grantsOwnerWords(m[1], number, head, repo)) return false;
    const posted = Date.parse(postedAt || '');
    if (cutoff) {
      const cut = Date.parse(cutoff);
      if (!Number.isFinite(cut) || !Number.isFinite(posted) || !(posted > cut)) return false;
      const spoken = spokenAt(m);
      if (!Number.isFinite(spoken) || !(spoken > cut) || spoken > posted) return false;
      return true;
    }
    const spoken = spokenAt(m);
    if (Number.isNaN(spoken)) return false;
    return Number.isNaN(posted) || spoken <= posted;
  });
};
export function hasOwnerWords(comments, reviews, head, cutoff = '', number = 0, repo = '') {
  const prNumber = Number(number);
  if (typeof head !== 'string' || !/^[0-9a-f]{40}$/i.test(head) || !Number.isInteger(prNumber) || prNumber <= 0) return false;
  // Owner authorization on hard safety paths must come directly from a human repository OWNER
  // (never bigsimmo-agents[bot] or any other bot, even if OWNER association is set)
  // and match the exact current 40-char head SHA.
  const isHumanOwner = (entry) => {
    const user = entry?.user || {};
    const login = (user.login || '').toLowerCase();
    if (user.type !== 'User' || login.endsWith('[bot]')) return false;
    return entry?.author_association === 'OWNER';
  };
  const commentOk = comments.some((c) => {
    if (!isHumanOwner(c)) return false;
    if (requestsChanges(c.body)) return false;
    if (cutoff && !(Date.parse(c.created_at || '') > Date.parse(cutoff))) return false;
    const ls = lines(c.body);
    if (!ownerWordsLine(ls, c.created_at, cutoff, prNumber, head, repo)) return false;
    return ls.some((l) => {
      const m = OWNER_APPROVAL_RE.exec(l) || APPROVE_RE.exec(l);
      return Boolean(m) && shaMatches(m[1].toLowerCase(), head);
    });
  });
  if (commentOk) return true;
  return (reviews || []).some((r) => {
    if (!isHumanOwner(r)) return false;
    if (r.state === 'PENDING' || r.state === 'DISMISSED' || r.state === 'CHANGES_REQUESTED') return false;
    if (requestsChanges(r.body)) return false;
    if (cutoff && !(Date.parse(r.submitted_at || '') > Date.parse(cutoff))) return false;
    if (r.commit_id && !shaMatches(r.commit_id.toLowerCase(), head)) return false;
    const ls = lines(r.body);
    if (!ownerWordsLine(ls, r.submitted_at, cutoff, prNumber, head, repo)) return false;
    if (r.state === 'APPROVED' && shaMatches((r.commit_id || '').toLowerCase(), head)) return true;
    return ls.some((l) => {
      const m = OWNER_APPROVAL_RE.exec(l) || APPROVE_RE.exec(l);
      return Boolean(m) && shaMatches(m[1].toLowerCase(), head);
    });
  });
}

// Every 40-char sha named by a verdict line (approval, changes, self-review, closing note, owner override or owner
// approval) in a trusted comment, plus the commit of each trusted formal review that approved, commented or asked for changes.
export function citedShas(comments, reviews = []) {
  const out = new Set();
  for (const r of reviews) {
    if (['APPROVED', 'COMMENTED', 'CHANGES_REQUESTED'].includes(r.state) && trustedCommenter(r) && /^[0-9a-f]{40}$/i.test(r.commit_id || '')) out.add(r.commit_id.toLowerCase());
  }
  for (const c of comments) {
    if (!trustedCommenter(c)) continue;
    for (const l of lines(c.body)) {
      const m = APPROVE_RE.exec(l) || SELF_REVIEW_RE.exec(l) || OWNER_OVERRIDE_RE.exec(l) || OWNER_APPROVAL_RE.exec(l) || CLOSED_RE.exec(l) || CHANGES_SHA_RE.exec(l);
      if (m) out.add(m[1].toLowerCase());
    }
  }
  return [...out];
}

export function declared(text, re) {
  const m = re.exec(String(text || '').replace(/\r/g, ''));
  if (!m) return null;
  const val = m[1].toLowerCase();
  if (re === REVIEWER_RE && NOT_REVIEWER_NAMES.has(val.replace(/[._-]/g, ''))) return null;
  return val;
}

export const authorAgentOf = (body) => declared(body, AUTHOR_AGENT_RE);

// Low-risk path (risk-based review, 21 Dec 2026): the declared author agent's own column-0
// `SELF-REVIEW: PASS <full head sha>` plus `REVIEWER: <that agent>`, from the PR author's trusted login.
// Every agent shares one login, so the PR body must declare AUTHOR-AGENT and the names must match.
export function selfReviewed(comments, head, author, authorAgent) {
  if (!head || !author || !authorAgent) return false;
  return comments.some((c) => {
    if (!TRUSTED_ASSOCIATIONS.has(c.author_association)) return false;
    if ((c.user?.login || '').toLowerCase() !== author.toLowerCase()) return false;
    if (declared(c.body, REVIEWER_RE) !== authorAgent) return false;
    return lines(c.body).some((l) => {
      const m = SELF_REVIEW_RE.exec(l);
      return Boolean(m) && shaMatches(m[1].toLowerCase(), head);
    });
  });
}

// Verdicts from someone other than the author, oldest first, as { at, changes, sha }. A changes verdict that names no
// commit still holds the PR (see changesCutoff) but has an empty sha, so it never uses up a round.
// The bigsimmo-agents[bot] App speaks for every agent, so its verdicts count as rounds like a MEMBER's only when they
// declare a REVIEWER other than the AUTHOR-AGENT; without that its REVIEW: CHANGES still holds the PR (changesCutoff).
const agentsBot = (x) => x?.user?.type === 'Bot' && TRUSTED_REVIEWER_BOTS.has((x.user.login || '').toLowerCase()) && trustedCommenter(x);
const distinctAgent = (body, authorAgent) => {
  const reviewer = declared(body, REVIEWER_RE);
  return Boolean(authorAgent && reviewer && reviewer !== authorAgent);
};
export function independentVerdicts(comments, reviews, author, authorAgent) {
  const me = (author || '').toLowerCase();
  const out = [];
  for (const c of comments) {
    const bot = agentsBot(c);
    if (!bot && (!TRUSTED_ASSOCIATIONS.has(c.author_association) || c.user?.login === 'github-actions[bot]')) continue;
    const changes = requestsChanges(c.body);
    const approved = parseApproval(c.body);
    if (!changes && !approved) continue;
    const login = (c.user?.login || '').toLowerCase();
    if (bot) {
      if (!distinctAgent(c.body, authorAgent)) continue;
    } else if ((!me || !login || login === me) && !distinctAgent(c.body, authorAgent)) continue;
    const named = changes ? lines(c.body).map((l) => CHANGES_SHA_RE.exec(l)).find(Boolean)?.[1] : approved;
    out.push({ at: effectiveAt(c), changes, sha: (named || '').toLowerCase() });
  }
  for (const r of reviews) {
    const login = (r.user?.login || '').toLowerCase();
    if (agentsBot(r)) {
      if (r.state === 'PENDING' || r.state === 'DISMISSED' || !distinctAgent(r.body, authorAgent)) continue;
      const changes = r.state === 'CHANGES_REQUESTED' || requestsChanges(r.body);
      if (!changes && r.state !== 'APPROVED' && !parseApproval(r.body)) continue;
      out.push({ at: r.submitted_at || '', changes, sha: (r.commit_id || '').toLowerCase() });
      continue;
    }
    if (!TRUSTED_ASSOCIATIONS.has(r.author_association) || !me || !login || login === me) continue;
    if (r.state !== 'APPROVED' && r.state !== 'CHANGES_REQUESTED') continue;
    out.push({ at: r.submitted_at || '', changes: r.state === 'CHANGES_REQUESTED', sha: (r.commit_id || '').toLowerCase() });
  }
  return out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}
// One round = one of this PR's own commits that got a verdict, however many reviewers spoke about it. A sha that is not
// on the PR (mistyped, invented, or dropped by a rewrite) never uses up a round; without the list, none do.
export const roundsUsed = (verdicts, prCommits = []) => {
  const own = new Set(prCommits.map((s) => s.toLowerCase()));
  return new Set(verdicts.map((v) => v.sha).filter((s) => own.has(s))).size;
};

// The author's own record, written after the last changes request, that every must-fix is fixed and tested.
export function mustFixClosed(comments, head, author, authorAgent, cutoff) {
  if (!author || !authorAgent || !cutoff) return false;
  return comments.some((c) => {
    if (!TRUSTED_ASSOCIATIONS.has(c.author_association) || !(effectiveAt(c) > cutoff)) return false;
    if ((c.user?.login || '').toLowerCase() !== author.toLowerCase() || declared(c.body, REVIEWER_RE) !== authorAgent) return false;
    const ls = lines(c.body);
    return ls.some((l) => TEST_RE.test(l)) && ls.some((l) => shaMatches(CLOSED_RE.exec(l)?.[1].toLowerCase(), head));
  });
}

// Josh's quoted words must be a plain instruction to override this PR by number, at a stated time after the last verdict of any kind. The
// note itself must also have been first posted after that verdict: editing an old note never makes it newer.
export function ownerOverride(comments, head, author, after = '', number = 0, repo = '') {
  const prNumber = Number(number);
  const validHeads = (Array.isArray(head) ? head : [head])
    .filter((h) => typeof h === 'string' && /^[0-9a-f]{40}$/i.test(h));
  if (!validHeads.length || !author || !Number.isInteger(prNumber) || prNumber <= 0) return false;
  const last = after ? Date.parse(after) : -Infinity;
  return comments.some((c) => {
    if (!TRUSTED_ASSOCIATIONS.has(c.author_association)) return false;
    if (requestsChanges(c.body)) return false;
    const posted = Date.parse(c.created_at || '');
    if (after && !(posted > last)) return false;
    if ((c.user?.login || '').toLowerCase() !== author.toLowerCase()) return false;
    const ls = lines(c.body);
    if (hasRefusalWordsLine(ls)) return false;
    const matchedShas = ls
      .map((l) => OWNER_OVERRIDE_RE.exec(l)?.[1]?.toLowerCase())
      .filter((s) => Boolean(s) && shaMatches(s, validHeads));
    if (!matchedShas.length) return false;
    return ls.some((l) => {
      const m = JOSH_WORDS_RE.exec(l);
      if (!m || !grantsOverride(m[1], prNumber, matchedShas, repo)) return false;
      const spoken = spokenAt(m);
      return spoken > last && spoken <= posted;
    });
  });
}

// Two levels (Josh, 21 Dec 2026 18:02 AWST card "Two levels"): top-level files (config topWords/topSegments, or a
// PR marked `RISK: top`) always need an agent approval; other guard files may pass on a clean automatic Codex
// review of the exact head plus the author's self-review.
export function topPaths(files, config) {
  const words = (config.topWords || []).map((w) => w.toLowerCase());
  const segs = new Set((config.topSegments || []).map((w) => w.toLowerCase()));
  const explicit = new Set((config.topPaths || []).map((p) => p.toLowerCase()));
  const prefixes = (config.topPrefixes || []).map((p) => p.toLowerCase());
  return files.filter((f) => {
    if (neverReviewed(f, config)) return false;
    const low = f.toLowerCase();
    const tokens = pathTokens(low); // owner_approval.py and owner-approval.mjs are the same thing
    // Guard code is where ESTOP, the patient filter and hard lines are enforced, often under generic names;
    // any guard/protect code file is top level (docs and tests were dropped above).
    const codeGuard = (config.topCodeWords || []).some((w) => hasPhrase(tokens, w));
    return codeGuard || explicit.has(low) || prefixes.some((p) => low.startsWith(p))
      || words.some((w) => hasPhrase(tokens, w)) || tokens.some((p) => segs.has(p))
      || (config.phiBasenameWord && /(^|[^a-z])phi([^a-z]|$)/.test(low.split('/').pop()));
  }).sort();
}
const RISK_TOP_RE = /^RISK:[ \t]*top$/i;
export function declaredTopRisk(body, comments = []) {
  if (lines(body).some((l) => RISK_TOP_RE.test(l))) return true;
  return comments.some((c) => trustedCommenter(c) && lines(c.body).some((l) => RISK_TOP_RE.test(l)));
}
// Only the real GitHub App account counts: `[bot]` logins cannot be taken by people or other apps.
export const CODEX_BOT = 'chatgpt-codex-connector[bot]';
// Any state marker counts, well-formed or not, so a malformed newest state fails closed instead of being skipped.
const CODEX_STATE_PREFIX_G = /<!--\s*codex-review-state:v1/g;
export function codexClean(comments, head) {
  if (!head) return false;
  let latest = null;
  for (const c of comments) {
    if (c.user?.login !== CODEX_BOT || c.user?.type !== 'Bot') continue;
    // The bot appends its state marker last; take the last match so text the bot quotes can't stand in for it.
    // The newest marker prefix is chosen before its end is checked, so a truncated newest state fails closed.
    const body = String(c.body || '');
    const starts = [...body.matchAll(CODEX_STATE_PREFIX_G)];
    if (!starts.length) continue;
    const last = starts[starts.length - 1];
    const from = last.index + last[0].length;
    const end = body.indexOf('-->', from);
    const when = effectiveAt(c);
    if (!latest || when >= latest.when) latest = { when, raw: end < 0 ? null : body.slice(from, end) };
  }
  if (!latest || latest.raw === null) return false;
  // The newest genuine state is chosen first; if it cannot be read, fail closed (an older clean state never counts).
  try { latest.st = JSON.parse(String(latest.raw).trim()); } catch { return false; }
  if (!latest.st || typeof latest.st !== 'object' || Array.isArray(latest.st)) return false;
  const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  const str = (v) => (typeof v === 'string' ? v.toLowerCase() : '');
  const code = obj(latest.st.code_review);
  const sec = obj(latest.st.security_review);
  if (str(code.commit_sha) !== head.toLowerCase() || code.status !== 'completed') return false;
  if (code.has_unresolved_findings !== false) return false;
  // A security review on this head must have finished clean; one still running or failed holds the PR.
  if (str(sec.commit_sha) === head.toLowerCase() && (sec.status !== 'completed' || sec.has_unresolved_findings !== false)) return false;
  return true;
}

// Risk-based review (21 Dec 2026): a column-0 `RISK: high` line in the PR body or any trusted comment or review
// (author or reviewer) makes the PR need an independent approval even when no guard path matched.
// Path lists miss behaviour risk (deleting branches, live reassignment); nothing lowers a PR's risk.
const RISK_HIGH_RE = /^RISK:[ \t]*high\b/i;
export function declaredHighRisk(body, comments = []) {
  if (lines(body).some((l) => RISK_HIGH_RE.test(l))) return true;
  return comments.some((c) => trustedCommenter(c) && lines(c.body).some((l) => RISK_HIGH_RE.test(l)));
}

// Returns the reviewer label (string) for a valid independent approval comment that no later trusted
// `REVIEW: CHANGES` comment cancels, else null. Comments are ordered by when they were last written.
// With no author login the PR cannot prove independence by login, so every approval needs the declarations.
// A comment's verdict takes effect when it was last written: an edit moves it in the timeline.
const effectiveAt = (c) => c.updated_at || c.created_at || '';
const byEffectiveTime = (comments) => [...comments].sort((a, b) => (effectiveAt(a) < effectiveAt(b) ? -1 : effectiveAt(a) > effectiveAt(b) ? 1 : 0));

// `cutoff` (from changesCutoff) also drops approvals posted at or before the latest changes request.
export function commentApproval(comments, head, author, authorAgent, cutoff = '', { requireDifferentLogin = false, requireDistinctAgent = false } = {}) {
  let approvedBy = null;
  for (const c of byEffectiveTime(comments)) {
    if (!trustedCommenter(c)) continue;
    const user = c.user || {};
    const login = (user.login || '').toLowerCase();
    const isBot = user.type === 'Bot' || login.endsWith('[bot]');
    if (isBot && !(user.type === 'Bot' && TRUSTED_REVIEWER_BOTS.has(login))) continue;
    if (requestsChanges(c.body)) { approvedBy = null; continue; }
    if (cutoff && !(effectiveAt(c) > cutoff)) continue;
    if (!shaMatches(parseApproval(c.body), head)) continue;
    if (TRUSTED_REVIEWER_BOTS.has(login)) {
      const reviewer = declared(c.body, REVIEWER_RE);
      if (requireDifferentLogin && (!author || !login || login === author.toLowerCase())) continue;
      if (!authorAgent || !reviewer || reviewer === authorAgent) continue;
      approvedBy = `${login}:${reviewer}`;
      continue;
    }
    if (!author || !login || login === author.toLowerCase()) {
      if (requireDifferentLogin) continue;
      const reviewer = declared(c.body, REVIEWER_RE);
      if (!authorAgent || !reviewer || reviewer === authorAgent) continue;
      approvedBy = reviewer;
      continue;
    }
    if (requireDistinctAgent) {
      const reviewer = declared(c.body, REVIEWER_RE);
      if (!authorAgent || !reviewer || reviewer === authorAgent) continue;
    }
    approvedBy = user.login;
  }
  return approvedBy;
}

// Latest trusted changes request from either source (a `REVIEW: CHANGES` comment or a formal CHANGES_REQUESTED
// review), as an ISO timestamp; '' when none. Approvals from either source count only if posted after it.
export function changesCutoff(comments, reviews) {
  let cutoff = '';
  for (const c of comments) {
    const user = c?.user || {};
    const login = (user.login || '').toLowerCase();
    if (user.type === 'Bot' && login === 'github-actions[bot]') continue;
    if (!trustedCommenter(c) || !requestsChanges(c.body)) continue;
    if (effectiveAt(c) > cutoff) cutoff = effectiveAt(c);
  }
  for (const r of reviews) {
    if (!trustedCommenter(r)) continue;
    if (r.state === 'DISMISSED' || r.state === 'PENDING') continue;
    if (r.state !== 'CHANGES_REQUESTED' && !requestsChanges(r.body)) continue;
    if ((r.submitted_at || '') > cutoff) cutoff = r.submitted_at;
  }
  return cutoff;
}

// Formal GitHub review: APPROVED reviews or COMMENTED reviews from trusted reviewers carrying REVIEW: APPROVE <head>.
export function reviewApproval(reviews, head, author, authorAgent = null, cutoff = '', { requireDifferentLogin = false, requireDistinctAgent = false } = {}) {
  if (!author && requireDifferentLogin) return null;
  const sorted = [...reviews].sort((a, b) => {
    const ta = a.submitted_at || '', tb = b.submitted_at || '';
    return ta < tb ? -1 : ta > tb ? 1 : 0;
  });
  const latest = new Map();
  for (const r of sorted) {
    if (r.state === 'PENDING') continue;
    if (!['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED', 'COMMENTED'].includes(r.state)) continue;
    const user = r.user || {};
    const login = (user.login || '').toLowerCase();
    const reviewer = declared(r.body, REVIEWER_RE);
    const key = TRUSTED_REVIEWER_BOTS.has(login) ? `${login}:${reviewer || ''}` : login;
    if (r.state === 'COMMENTED' && !requestsChanges(r.body) && !parseApproval(r.body)) continue;
    latest.set(key, r);
  }
  for (const r of latest.values()) {
    const user = r.user || {};
    const login = (user.login || '').toLowerCase();
    const isBot = user.type === 'Bot' || login.endsWith('[bot]');
    if (!trustedCommenter(r)) continue;
    if (isBot && !(user.type === 'Bot' && TRUSTED_REVIEWER_BOTS.has(login))) continue;
    if (r.state === 'DISMISSED' || r.state === 'CHANGES_REQUESTED') continue;
    if (r.state === 'COMMENTED' && !shaMatches(parseApproval(r.body), head)) continue;
    if (r.state === 'APPROVED' && !shaMatches((r.commit_id || '').toLowerCase(), head)) continue;
    if (r.commit_id && !shaMatches((r.commit_id || '').toLowerCase(), head)) continue;
    if (!author || !login || login === author.toLowerCase()) {
      if (requireDifferentLogin || !TRUSTED_REVIEWER_BOTS.has(login) || r.state !== 'COMMENTED') continue;
    }
    if (TRUSTED_REVIEWER_BOTS.has(login)) {
      const reviewer = declared(r.body, REVIEWER_RE);
      if (!authorAgent || !reviewer || reviewer === authorAgent) continue;
      if (cutoff && !((r.submitted_at || '') > cutoff)) continue;
      return `${login}:${reviewer}`;
    }
    if (requireDistinctAgent) {
      const reviewer = declared(r.body, REVIEWER_RE);
      if (!authorAgent || !reviewer || reviewer === authorAgent) continue;
    }
    if (cutoff && !((r.submitted_at || '') > cutoff)) continue;
    return r.user.login;
  }
  return null;
}

const clip = (s) => (s.length > 140 ? s.slice(0, 137) + '...' : s);

// Pure: returns { state, description }.
// `patches` maps a changed path to its patch text. A protected path without one is judged by its path alone.
// `prCommits` lists the PR's own commits; `changedSince` lists earlier heads proven to differ from this one in the
// reviewed part. Left out, no round counts and no must-fix can be closed by its author.
export function evaluate({ pr, files, comments, reviews, config, sameDiff = [], patches = new Map(), prCommits = [], changedSince = [], repo = '' }) {
  const headSha = pr.head?.sha || '';
  if (!headSha) return { state: 'failure', description: 'no head sha' };
  const head = [headSha, ...sameDiff.filter((s) => /^[0-9a-f]{40}$/i.test(s))];
  const targetRepo = resolveRepoTarget(pr, repo, config);
  if (!files.length || files.length >= 3000) return { state: 'failure', description: 'file list empty or truncated; cannot classify' };
  const risky = files.filter((f) => !harmlessPatch(f, patches.get(f), config));
  const guards = guardPaths(risky, config);
  // scope "all": every PR needs an independent approval on its exact head (josh's standing merge rule,
  // 19 Dec 2026: merge once checks pass and an independent reviewer approves). Default scope is guard files only.
  // Unknown scope fails closed: anything but an explicit "guard" (or no scope at all) means every PR.
  if (config.scope !== undefined && config.scope !== 'guard' && config.scope !== 'all') {
    return { state: 'failure', description: clip(`guard-review config scope "${config.scope}" is not "guard" or "all"`) };
  }
  const all = config.scope === 'all';
  const authorLogin = pr.user?.login || '';
  // Exempt only a real GitHub bot account (type Bot) whose login is listed; a user named like a bot is not exempt.
  const exempt = pr.user?.type === 'Bot'
    && (config.exemptAuthors || []).map((a) => a.toLowerCase()).includes(authorLogin.toLowerCase());
  // The top level is worked out first: a top path or `RISK: top` is always high risk, even outside the guard list.
  const top = topPaths(risky, config);
  // Owner-words paths are judged on every changed file (not only `risky`): a comment-only or test-named edit to an
  // ESTOP, PHI, secret-scanner or approval-rule file still needs Josh's words.
  const needsOwnerWords = ownerWordsPaths(files, config);
  // RISK lines also count in submitted review bodies, so the formal-review route cannot skip the escalation.
  const riskSources = [...comments, ...reviews.filter((r) => r.state !== 'PENDING')];
  const topLevel = top.length > 0 || needsOwnerWords.length > 0 || declaredTopRisk(pr.body, riskSources);
  const flagged = !guards.length && (topLevel || declaredHighRisk(pr.body, riskSources));
  const lowRisk = !guards.length && !flagged;
  const author = pr.user?.login || '';
  const authorAgent = authorAgentOf(pr.body);
  const opts = { requireDifferentLogin: config.requireDifferentLogin === true, requireDistinctAgent: needsOwnerWords.length > 0 };
  const cutoff = changesCutoff(comments, reviews);
  const reviewer = commentApproval(comments, head, author, authorAgent, cutoff, opts)
    || reviewApproval(reviews, head, author, authorAgent, cutoff, opts);
  // A must-fix is never dropped. After the second round the author closes it with a tested fix instead of a third
  // review; on a low-risk PR, which needs no outside review at all, the author may do that after the first.
  const verdicts = independentVerdicts(comments, reviews, author, authorAgent);
  const capped = roundsUsed(verdicts, prCommits) >= MAX_ROUNDS;
  const lastWasChanges = Boolean(verdicts.at(-1)?.changes) && verdicts.at(-1).at === cutoff;
  // A fix means different reviewed code: the commit that was sent back can't be closed as it stands.
  const fixed = lastWasChanges && changedSince.includes(verdicts.at(-1).sha);
  // Owner-words paths (ESTOP, PHI, secret scanner, approval rules) never pass on the author's closing note or an
  // agent-posted OWNER-OVERRIDE: they always need an independent approval plus a human OWNER's JOSH-WORDS (below).
  const ownerWordsHold = needsOwnerWords.length > 0;
  if (!ownerWordsHold && !reviewer && fixed && (capped || lowRisk) && mustFixClosed(comments, head, author, authorAgent, cutoff)) {
    return { state: 'success', description: clip(`${capped ? 'two review rounds used' : 'low risk'}; must-fixes closed with a test by ${authorAgent} at ${headSha.slice(0, 12)}`) };
  }
  // Josh decides a disagreement: after two rounds his words, given after the last verdict, settle it, on any PR.
  if (!ownerWordsHold && !reviewer && (cutoff ? capped : !lowRisk)) {
    const lastVerdictAt = [cutoff, verdicts.at(-1)?.at || ''].sort().at(-1);
    if (ownerOverride(comments, head, author, lastVerdictAt, pr.number, targetRepo) && selfReviewed(comments, head, author, authorAgent)) {
      return { state: 'success', description: clip(`OWNER-OVERRIDE (Josh's words) + SELF-REVIEW by ${authorAgent} for ${headSha.slice(0, 12)}`) };
    }
  }
  // A trusted REVIEW: CHANGES holds even a low-risk PR (an exempt bot's included) until it is approved or closed.
  if (lowRisk && cutoff && !reviewer) {
    return { state: 'failure', description: 'REVIEW: CHANGES holds this PR; fix it, then MUST-FIX-CLOSED: <head sha> + TEST: <proof>, or a later approval' };
  }
  if (lowRisk && exempt) {
    return { state: 'success', description: `author ${authorLogin} exempt; no guard files changed` };
  }
  if (lowRisk && !all) {
    // Friction item 23 (Josh, 21 Dec 2026): a low-risk PR (no high-risk path, no RISK: high/top line) needs no
    // SELF-REVIEW comment; green checks and resolved threads are enough. A REVIEW: CHANGES hold is handled above.
    return { state: 'success', description: reviewer ? clip(`low risk; independent approval for ${headSha.slice(0, 12)} by ${reviewer}`) : 'low risk; no high-risk path or RISK line' };
  }
  if (needsOwnerWords.length > 0) {
    if (!reviewer) {
      return { state: 'failure', description: clip(`owner-words path (${needsOwnerWords[0]}); needs independent REVIEW: APPROVE <head sha> + JOSH-WORDS`) };
    }
    if (!hasOwnerWords(comments, reviews, headSha, cutoff, pr.number, targetRepo)) {
      return { state: 'failure', description: clip(`owner-words path (${needsOwnerWords[0]}); needs column-0 JOSH-WORDS bound to ${headSha.slice(0, 12)}`) };
    }
    return { state: 'success', description: clip(`independent approval by ${reviewer} + JOSH-WORDS for ${headSha.slice(0, 12)}`) };
  }
  if (reviewer) return { state: 'success', description: clip(`independent approval for ${headSha.slice(0, 12)} by ${reviewer}`) };
  // A Codex state never carries over (its security review is per head): only the exact head's clean state counts.
  if (!topLevel && !all && !cutoff && codexClean(comments, headSha) && selfReviewed(comments, head, author, authorAgent)) {
    return { state: 'success', description: clip(`clean automatic Codex review of ${headSha.slice(0, 12)} + SELF-REVIEW by ${authorAgent}`) };
  }
  const why = authorAgent
    ? `needs REVIEW: APPROVE <full 40-char head sha> + REVIEWER: <name != ${authorAgent}>`
    : 'PR body needs AUTHOR-AGENT: <name>, then an independent REVIEW: APPROVE <head sha>';
  const what = guards.length ? `${guards.length} guard file(s) changed (${guards[0]})` : flagged ? (topLevel ? 'top level' : 'RISK: high declared') : 'every PR needs review';
  if (capped) {
    return { state: 'failure', description: lastWasChanges
      ? 'two review rounds used; fix each must-fix, then MUST-FIX-CLOSED: <head sha> + TEST: <proof>. Disagree? One card to Josh'
      : 'two review rounds used and the reviewed code has changed since; tell Josh what changed (OWNER-OVERRIDE with JOSH-WORDS)' };
  }
  if (cutoff) return { state: 'failure', description: clip(`${what}; REVIEW: CHANGES holds it; ${why}`) };
  if (!topLevel && !all) return { state: 'failure', description: clip(`${what}; needs any other agent's REVIEW: APPROVE, or a clean Codex review (@codex review) + SELF-REVIEW`) };
  return { state: 'failure', description: clip(`${top.length ? `top level (${top[0]})` : what}; ${why}`) };
}

// ---- GitHub I/O ----
async function call(method, path, token, body) {
  const res = await fetch('https://api.github.com' + path, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'guard-review',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}`);
  const text = await res.text();
  return text ? JSON.parse(text) : {};
}

// Fails closed rather than return a silently truncated list (e.g. a later REVIEW: CHANGES on page 31).
export async function paged(path, token, get = call, limit = PAGE_LIMIT) {
  const out = [];
  for (let page = 1; page <= limit; page++) {
    const items = await get('GET', `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`, token);
    out.push(...items);
    if (items.length < 100) return out;
  }
  throw new Error(`${path}: more than ${limit * 100} items; refusing a truncated list`);
}

// Evaluates one PR and posts the status. Event runs post `pending` first (as soon as the head sha is known) so a
// stale success cannot survive a failed re-evaluation; on any later API error it tries to post `failure` and rethrows.
// Scheduled scans (onlyIfChanged) skip `pending` and post only when the result differs from the current status:
// GitHub caps statuses at 1,000 per sha and context, which two posts every 15 minutes would exhaust in ~5 days.
// `config` may be a loader function: it runs inside the per-head error handling, so an unreadable or malformed
// config replaces any earlier success with `failure` instead of leaving a stale green status.
// Reads the Git file mode of every path at a commit; throws when the listing is missing or cut short.
const modeReader = ({ repo, token, api }) => {
  const trees = new Map();
  return async (sha) => {
    if (!/^[0-9a-f]{40}$/i.test(sha || '')) throw new Error('missing tree commit');
    if (!trees.has(sha)) {
      const { tree, truncated } = await api.call('GET', `/repos/${repo}/git/trees/${sha}?recursive=1`, token);
      if (truncated !== false || !Array.isArray(tree)) throw new Error('incomplete Git tree');
      trees.set(sha, new Map(tree.map(({ path, mode }) => [path, mode])));
    }
    return trees.get(sha);
  };
};

// A protected file whose patch looks harmless keeps that patch only when its mode is readable and unchanged, because a
// patch doesn't show a mode change. Without its patch the file is judged by its path, so it needs its review.
export async function dropChangedModes({ repo, token, api, pr, patches, config }) {
  const doubtful = [...patches].filter(([path, patch]) => harmlessPatch(path, patch, config)
    && (guardPaths([path], config).length || topPaths([path], config).length)).map(([path]) => path);
  if (!doubtful.length) return;
  let before = new Map(), after = new Map();
  try {
    const cmp = await api.call('GET', `/repos/${repo}/compare/${pr.base?.sha}...${pr.head.sha}`, token);
    const modesAt = modeReader({ repo, token, api });
    before = await modesAt(cmp.merge_base_commit?.sha);
    after = await modesAt(pr.head.sha);
  } catch { /* unreadable: every doubtful file needs its review */ }
  for (const path of doubtful) if (!before.get(path) || before.get(path) !== after.get(path)) patches.delete(path);
}

// Clean update from the base (Josh, 21 Dec 2026 21:00 AWST: a merge from the base needs no fresh review). The patch
// comparison above can't always see one: base edits higher up in the same file move the PR's lines. So Git repeats the
// merge itself. An earlier head S counts as the same only when all of this holds:
// - `head` was built on S, and every commit since is a merge or is already on the base branch;
// - `head` and the base branch (`base`: its name or a commit) have one common point, so an update can't quietly undo another;
// - merging S with that common point gives exactly the files of `head`: no conflict, no hand edit;
// - merging S or `head` into the base branch as it is now gives the same files;
// - files in `keepExact` (the owner-words files) are byte-for-byte the same at both.
// Returns { same, unproven }; `unproven` passed everything but the last test. PR objects are only read here, never run.
export function cleanMergeHeads({ repo, token, base, head, shas, keepExact = [], url = `https://github.com/${repo}.git` }) {
  const dir = mkdtempSync(join(tmpdir(), 'guard-review-'));
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    ...(token ? { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}` } : {}) };
  const git = (...args) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 90_000 }).trim();
  const attempt = (...args) => { try { return git(...args); } catch { return null; } };
  const out = { same: [], unproven: [] };
  try {
    git('init', '-q', '--bare');
    git('fetch', '-q', '--no-tags', url, `+${/^[0-9a-f]{40}$/.test(base) ? base : `refs/heads/${base}`}:refs/heads/base`, `+${head}:refs/heads/pr`);
    const taken = git('merge-base', '--all', 'refs/heads/base', head);
    if (!/^[0-9a-f]{40}$/.test(taken)) return { same: [], unproven: [...shas] };
    const want = git('rev-parse', `${head}^{tree}`);
    const entry = (sha, path) => git('ls-tree', sha, '--', `:(literal)${path}`);
    for (const sha of shas) {
      if (attempt('merge-base', '--is-ancestor', sha, head) === null) continue;
      if (git('rev-list', '--no-merges', '--count', head, `^${sha}`, '^refs/heads/base') !== '0') continue;
      if (attempt('merge-tree', '--write-tree', sha, taken) !== want) continue; // a conflict fails here too
      const landed = attempt('merge-tree', '--write-tree', 'refs/heads/base', sha);
      if (!landed || landed !== attempt('merge-tree', '--write-tree', 'refs/heads/base', head)) { out.unproven.push(sha); continue; }
      out[keepExact.every((path) => entry(sha, path) === entry(head, path)) ? 'same' : 'unproven'].push(sha);
    }
    return out;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// Compares earlier heads named by trusted verdicts with the current head, each as a diff against the current base:
// { same, changed }. Any API error, or an unreadable compare or tree, leaves that sha out of both. At most 10 are checked.
export async function compareHeads({ repo, token, api, pr, comments, reviews = [], config }) {
  const head = (pr.head?.sha || '').toLowerCase();
  const base = pr.base?.sha;
  const out = { same: [], changed: [] };
  if (!head || !base) return out;
  const cited = citedShas(comments, reviews).filter((s) => s !== head).slice(-10);
  if (!cited.length) return out;
  const modesAt = modeReader({ repo, token, api });
  const sig = async (sha) => {
    try {
      const cmp = await api.call('GET', `/repos/${repo}/compare/${base}...${sha}`, token);
      return diffSignature(cmp.files, config, { before: await modesAt(cmp.merge_base_commit?.sha), after: await modesAt(sha) });
    } catch { return null; }
  };
  const want = await sig(head);
  if (want) {
    for (const s of cited) {
      const got = await sig(s);
      if (got) out[got === want ? 'same' : 'changed'].push(s);
    }
  }
  const rest = cited.filter((s) => !out.same.includes(s));
  if (!rest.length || !api.cleanMerge || !config) return out;
  // `changed` lets an author close a must-fix, so a commit that can't be told apart from a clean update is left out of it.
  let merged = { same: [], unproven: rest };
  try {
    const files = await api.paged(`/repos/${repo}/pulls/${pr.number}/files`, token);
    const keepExact = ownerWordsPaths(files.flatMap((f) => [f.filename, f.previous_filename].filter(Boolean)), config);
    merged = await api.cleanMerge({ repo, token, base: pr.base.ref || base, head, shas: rest, keepExact });
  } catch { /* not proven: a fresh verdict is needed */ }
  const known = [...merged.same, ...merged.unproven];
  return { same: [...out.same, ...merged.same], changed: out.changed.filter((s) => !known.includes(s)) };
}
export const sameDiffHeads = async (args) => (await compareHeads(args)).same;

export async function processPr({ repo, number, token, config, api, onlyIfChanged = false, tries = 3 }) {
  const post = (sha, state, description) =>
    api.call('POST', `/repos/${repo}/statuses/${sha}`, token, { state, context: CONTEXT, description });
  const pr = await api.call('GET', `/repos/${repo}/pulls/${number}`, token);
  const head = pr.head?.sha;
  if (!head) throw new Error(`PR #${number} has no head sha`);
  try {
    let current = null;
    if (onlyIfChanged) {
      const combined = await api.call('GET', `/repos/${repo}/commits/${head}/status`, token);
      current = (combined.statuses || []).find((st) => st.context === CONTEXT) || null;
    } else {
      await post(head, 'pending', 'evaluating');
    }
    const files = [];
    const patches = new Map();
    for (const f of await api.paged(`/repos/${repo}/pulls/${number}/files`, token)) {
      files.push(f.filename);
      if (f.previous_filename) files.push(f.previous_filename);
      else if (f.status === 'modified') patches.set(f.filename, f.patch);
    }
    const verdicts = async () => [await api.paged(`/repos/${repo}/issues/${number}/comments`, token),
      await api.paged(`/repos/${repo}/pulls/${number}/reviews`, token)];
    const [comments, reviews] = await verdicts();
    const cfg = typeof config === 'function' ? config() : config;
    await dropChangedModes({ repo, token, api, pr, patches, config: cfg });
    const { same: sameDiff, changed: changedSince } = await compareHeads({ repo, token, api, pr, comments, reviews, config: cfg });
    const prCommits = citedShas(comments, reviews).length
      ? (await api.paged(`/repos/${repo}/pulls/${number}/commits`, token)).map((c) => c.sha || '') : [];
    const result = evaluate({ pr, files, comments, reviews, config: cfg, sameDiff, patches, prCommits, changedSince, repo });
    console.log(`PR #${number} head ${head}: ${result.state} (${result.description})`);
    if (current && current.state === result.state && current.description === result.description) return result;
    // Two runs can overlap. A verdict posted since this one read them must not be covered by an older success.
    if (result.state === 'success' && JSON.stringify(await verdicts()) !== JSON.stringify([comments, reviews])) {
      if (tries <= 1) throw new Error('the comments keep changing');
      return processPr({ repo, number, token, config, api, onlyIfChanged, tries: tries - 1 });
    }
    await post(head, result.state, result.description);
    return result;
  } catch (e) {
    try { await post(head, 'failure', 'guard-review evaluation error; re-run or re-comment'); } catch { /* already failing */ }
    throw e;
  }
}

export async function main(env = process.env, argv = process.argv.slice(2), api = { call, paged, cleanMerge: cleanMergeHeads }, load = loadConfig) {
  const token = env.GITHUB_TOKEN, repo = env.GITHUB_REPOSITORY, number = Number(env.PR_NUMBER);
  const scan = argv.includes('--scan');
  if (!token || !repo || !(number || scan)) { console.error('missing GITHUB_TOKEN, GITHUB_REPOSITORY or PR_NUMBER/--scan; refusing'); return 1; }
  const config = () => load();
  if (!scan) {
    await processPr({ repo, number, token, config, api });
    return 0;
  }
  // Scheduled scan: re-evaluate every open PR; one failing PR does not stop the others, but the run fails.
  const open = await api.paged(`/repos/${repo}/pulls?state=open`, token);
  let failed = 0;
  for (const p of open) {
    try { await processPr({ repo, number: p.number, token, config, api, onlyIfChanged: true }); }
    catch (e) { failed++; console.error(`PR #${p.number}: fail closed: ${e.message}`); }
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then((c) => process.exit(c), (e) => { console.error(`fail closed: ${e.message}`); process.exit(1); });
}
