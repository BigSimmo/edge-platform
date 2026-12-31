// Port of ai-rules channel_approval.check_event / approval_record owner-only rules (JOSA-993, B4).
// Pure functions, no I/O. The notary runs these on updates it fetched from Telegram itself, so no agent can
// supply the owner's words. Keep in step with ai-rules channel_approval.py and approval_record.py.

export const LOW_TTL_MS = 60 * 60_000;
export const HARD_TTL_MS = 30 * 60_000;
/** A typed yes counts for 24 hours from when he sent it (Josh, 31 Dec 2026 20:23 AWST). Verifiers refuse anything longer. */
export const RECORD_TTL_MS = 24 * 60 * 60_000;
// Matched with every space and sign removed, and wide on purpose: a match only means the earlier, shorter life.
const STOP_OR_FILTER_RE = /stop|halt|brake|filter|mask|scrub|phi|patient|mrn|medicare|sensitive|uploadscan|guardproxy|memoryguard|redact|deidentif|anonymi|privacy/;
/** That change excludes the emergency stop and the patient filter: an ask that mentions either keeps the short life, as do
 * emoji, emails and commands. The word check can't recognise every name for those two. */
export function recordTtlMs(risk: "low" | "hard_line", ask: Pick<Ask, "hardLine" | "target" | "step" | "question">, words: string): number {
  return shortLife(ask) || !typedYes(words, ask, risk === "hard_line") ? (risk === "hard_line" ? HARD_TTL_MS : LOW_TTL_MS) : RECORD_TTL_MS;
}
// Josh, 31 Dec 2026 21:41 AWST: "My yes to a PC admin command lasts 24 hours instead of 15 minutes, for the exact command I was
// shown, without disk and boot commands." An allowed list, because no list of bad words catches every disk or boot command: only
// starting, restarting or looking at one plainly named service, shown in the PC's own fixed layout. All else keeps the short life.
const ADMIN_TARGET_RE = /^admin-request:(?:[0-9a-f]{8}:)?[0-9a-f]{64}$/;
const DAY_COMMAND_RE = new RegExp(String.raw`^Run this admin command on the PC\?\n(?:Asked by [A-Za-z0-9 _.-]{1,60}\n)?` +
  String.raw`(?:(?:Start|Restart|Get)-Service(?: -Name)?|(?:sc|net)\.exe start) ([A-Za-z][A-Za-z0-9_-]{0,60}|"[A-Za-z][A-Za-z0-9_ -]{0,60}"|'[A-Za-z][A-Za-z0-9_ -]{0,60}')(?: -ErrorAction Stop)?` +
  String.raw`\nTo approve: swipe left on this message to reply, then type yes\.$`);
const GUARD_NAME_RE = /guard|bitlocker|bde|vss|backup|recover|disk|boot|crypt|tpm|(?<!s)kill|fence|pii|defen|vds|wbengine|firewall|mpssvc|sense|antivirus|detector/;
const isAdminRun = (step: string) => /^admin-run(?::|$)/.test(step);
/** An ask whose yes keeps the short life: all that shortRules names, but for the one exact admin command he was shown. */
function shortLife(ask: Pick<Ask, "hardLine" | "target" | "step" | "question">): boolean {
  if (!isAdminRun(ask.step)) return shortRules(ask);
  const service = DAY_COMMAND_RE.exec(ask.question)?.[1];
  const name = norm(service).replace(/ /g, "");
  return ask.step !== "admin-run" || !ADMIN_TARGET_RE.test(ask.target) || !name || Boolean(ask.hardLine || hardLineOf(ask))
    || STOP_OR_FILTER_RE.test(name) || GUARD_NAME_RE.test(name);
}
/** An ask the 24-hour rule leaves out: the emergency stop, the patient filter, emails and commands. */
function shortRules(ask: Pick<Ask, "hardLine" | "target" | "step" | "question">): boolean {
  const text = norm(`${ask.target} ${ask.step} ${ask.question}`).replace(/ /g, "");
  return ask.step === "send-email" || isAdminRun(ask.step) || /^cmd:[0-9a-f]{64}$/.test(ask.step)
    || STOP_OR_FILTER_RE.test(text) || ["patient-data", "wa-health-send"].includes(hardLineOf(ask) ?? "");
}
/** His typed words are the yes by themselves: with every emoji taken out, "\u{1F44D} thanks" says nothing. */
function typedYes(words: string, ask: Pick<Ask, "hardLine" | "target" | "step" | "question">, hard: boolean): boolean {
  const text = String(words ?? "").replace(POS_EMOJI_RE, " ");
  return affirmative(withoutCourtesy(text, ask, hard), `${ask.target} ${ask.step}`) || everydayYes(text, ask);
}
export const SKEW_MS = 5 * 60_000;
// The notary sees an update only when the agent fetches it. The record's life runs from when Josh sent his answer, so an
// ordinary yes can be fetched for the same 24 hours; the asks that rule leaves out, and an emoji alone, keep the 10 minutes.
export const MAX_ANSWER_AGE_MS = 10 * 60_000;

export const AGENTS = new Set([
  "hermes-local", "hermes-cloud", "openclaw-local", "openclaw-cloud", "codex",
  "claude-cli", "dot", "grok-bot", "antigravity",
]);
export const HARD_LINES = new Set([
  "clinical-signoff", "wa-health-send", "patient-data", "secrets", "new-spend", "unrecoverable-delete",
]);

/** approval_record._norm: NFKC, NFKD, casefold, drop Cf/Mn/Me, collapse every non [0-9a-z] run to one space. */
// Python str.casefold() beyond toLowerCase() for characters that fold to ASCII letters (as owner-record.mjs).
const CASEFOLD_EXTRA: Record<string, string> = { "\u00df": "ss", "\u1e9e": "ss", "\u01f0": "j\u030c", "\u1e96": "h\u0331",
  "\u1e97": "t\u0308", "\u1e98": "w\u030a", "\u1e99": "y\u030a", "\u1e9a": "a\u02be" };

export function norm(text: unknown): string {
  const t = String(text ?? "").normalize("NFKC").normalize("NFKD").toLowerCase()
    .replace(/[\u00df\u1e9e\u01f0\u1e96-\u1e9a]/g, (c) => CASEFOLD_EXTRA[c]).replace(/[\p{Cf}\p{Mn}\p{Me}]/gu, "");
  return t.replace(/[^0-9a-z]+/g, " ").trim();
}

// Python re.I is Unicode-aware and its "." matches U+2028/2029: use /iu and [^\n].
const ESTOP_RE = /\b(release|clear|lift)\b[^\n]{0,20}\bestop\b|\bestop\b[^\n]{0,20}\b(release|clear|lift)\b/iu;

// Mirror of approval_record.py (ai-rules): OWNER_ONLY_RE always refuses. RESUME_RE ("resume", "re-enable", "lift the pause")
// refuses too, unless every use names an ordinary thing such as a download and nothing nearby could mean an agent or a
// stop (josh, 31 Dec 2026, 9:41 pm). An unknown name ("resume alpha") may be an agent, so it stays refused.
const OWNER_ONLY_RE =
  /\be ?stops?\b|\bemergency ?stops?\b|\bkill ?switch|\bstop all agents\b|\bagents? ?paus|\bun ?paus|\bpaused? agents?\b/;
const RESUME_RE = new RegExp(
  String.raw`\bresum(e|es|ed|ing)\b|\bre ?enabl|\bunfreez|\breactivat|\bturn (?:(?:\w+ ){1,12}back on\b|back on \w)|\b(clear` +
  String.raw`|lift|end|remove|release|cancel|drop)\b(?: \w+){0,4} paus`);
const OWNER_ONLY_FUSED = ["estop", "emergencystop", "killswitch", "stopallagents", "agentpause", "agentspause", "unpause", "pausedagent"];
const RESUME_FUSED = ["resume", "reenabl", "unfreez", "reactivat"];
const ORDINARY_WORD =
  String.raw`(?:the|my|this|that|a|our|your|paused|failed|unfinished|dark|light|mode|night|library|file|photo|video|audio` +
  String.raw`|music|data|drive|cloud|web|search|daily|nightly|weekly|large|last|colour|color|keyboard|page)`;
const ORDINARY_NOUN =
  String.raw`(?:downloads?|downloading|uploads?|uploading|syncs?|syncing|backups?|copy|copying|imports?|importing|exports?` +
  String.raw`|exporting|index|indexing|build|playback|toggle|button|theme|animations?|reports?|transcription|autosave` +
  String.raw`|spellcheck|autocomplete|(?:dark|light|night) mode)`;
const ORDINARY_THING = `(?:(?:${ORDINARY_WORD}|${ORDINARY_NOUN}) ){0,5}${ORDINARY_NOUN}(?: (?:job|toggle|button|setting|option))?`;
const ORDINARY_THING_RE = new RegExp(`^${ORDINARY_THING}$`);
const ORDINARY_RESUME = String.raw`(?:(?:resum(?:e|es|ed|ing)|re ?enabl(?:e|es|ed|ing)|unfreez(?:e|es|ing)|reactivat(?:e|es|ed|ing)) ${ORDINARY_THING}` +
  `|turn ${ORDINARY_THING} back on|(?:clear|lift|end|remove|release|cancel|drop) (?:the |that |this )?pause (?:on|for|of) ${ORDINARY_THING})`;
// Only these small words may stand around it. Anything else ("tonight; alpha next", "back on for alpha") could name an agent.
const LEAD_WORD =
  String.raw`(?:yes|yep|yeah|ok|okay|sure|please|just|you|can|could|may|i|we|approve|approved|confirm|confirmed|go|ahead|to` +
  String.raw`|let|us|now|question|merge|install|deploy|rebuild|publish|the|this|that|which|my|change|fix|pull|request)`;
const TAIL_WORD = "(?:now|please|again|tonight|today|tomorrow)";
const SMALL_WORDS_RE = new RegExp(`^(?:(?:${LEAD_WORD}|${TAIL_WORD})(?: |$))*$`);
const ORDINARY_TEXT_RE = new RegExp(
  `^(?:${LEAD_WORD} )*${ORDINARY_RESUME}(?: ${TAIL_WORD})*(?: option (?:yes|yep|ok|okay|approve|approved|confirm|confirmed))?$`);
// As typed, each text is one plain sentence, after at most a leading yes: a mark or line break inside it could start a
// second target, and so could the colon in "cloud:sync".
const PLAIN_RAW_RE = /^[ \t\r\n]*(?:(?:yes|yep|yeah|ok|okay|sure|please)[,.!]? )?(?:[A-Za-z0-9]| (?! )|(?<=[A-Za-z0-9])-(?=[A-Za-z0-9]))*[.!?]?[ \t\r\n]*$/i;
const CARD_RAW_RE = /^\{"question": ?"([^"]*)", ?"option": ?"([^"]*)"\}$/;
const PLAIN_IDENT_RE = /^(?:[A-Za-z0-9 ]|(?<=[A-Za-z0-9])[-_](?=[A-Za-z0-9]))*$/;
const NOT_ORDINARY_RE = new RegExp(
  String.raw`\b(?:and|plus|also|too|then|with|along|or|well|but|agents?|bots?|fleet|workers?|runners?|every\w*|all|them|both` +
  String.raw`|others?|teams?|systems?|estate|services?|guards?|filters?|hooks?|approvals?|permissions?|access|stop\w*` +
  String.raw`|halt\w*|freeze|frozen|heartbeats?|schedul\w*|queues?|dispatch\w*|automations?|autonomy|local|paperclip` +
  String.raw`|switchboard|hermes|openclaw|codex|claude|dot|grok\w*|antigravity|gemini|duet|chatgpt)\b`);
const PLAIN_STEPS = ["merge", "install", "deploy", "rebuild", "publish"];
const PR_REF_RE = /^[A-Za-z0-9._-]+[/][A-Za-z0-9._-]+#[0-9]+$/;
const AGENT_FUSED_RE = /agent|fleet|worker|paperclip|switchboard|hermes|openclaw|codex|claude|grok|antigravity|gemini|duet/;

function ordinaryResume(texts: string[], idents: string[], rawTexts: string[], raw: string[]): boolean {
  if ([...texts, ...idents].some((t) => NOT_ORDINARY_RE.test(t)) || idents.some((i) => AGENT_FUSED_RE.test(i.replace(/ /g, "")))) return false;
  const parts = rawTexts.flatMap((t) => CARD_RAW_RE.exec(t)?.slice(1) ?? [t]);
  if (!parts.every((p) => PLAIN_RAW_RE.test(p)) || !raw.every((r) => PLAIN_IDENT_RE.test(r) || PR_REF_RE.test(r))) return false;
  // Every text must be such a sentence from end to end, or a plain yes in small words.
  if (!texts.every((t) => ORDINARY_TEXT_RE.test(t) || SMALL_WORDS_RE.test(t))) return false;
  // Whatever the words say, every identifier must itself be ordinary: the target is what would really be resumed. A merge,
  // install or build of a named pull request that only mentions such a thing is no resume either, as long as no
  // identifier has resume wording itself.
  const resumes = idents.some((i) => RESUME_RE.test(i) || RESUME_FUSED.some((f) => i.replace(/ /g, "").includes(f)));
  const whole = new RegExp(`^(?:${ORDINARY_RESUME})$`);
  const skip = /^(?:resume|re ?enable|unfreeze|reactivate)$/;
  return (idents.some((i) => i && !skip.test(i)) || !idents.some(Boolean)) && idents.every((i, n) => !i || skip.test(i) ||
    ORDINARY_THING_RE.test(i) || whole.test(i) || (!resumes && (PLAIN_STEPS.includes(i) || PR_REF_RE.test(raw[n]))));
}

export function ownerOnly(texts: unknown[] = [], idents: unknown[] = []): boolean {
  const ts = texts.map((t) => norm(t || "")), ids = idents.map((i) => norm(i || ""));
  const fused = ids.map((i) => i.replace(/ /g, ""));
  if ([...ts, ...ids].some((t) => OWNER_ONLY_RE.test(t)) || fused.some((i) => OWNER_ONLY_FUSED.some((f) => i.includes(f)))) return true;
  if ([...ts, ...ids].some((t) => RESUME_RE.test(t)) || fused.some((i) => RESUME_FUSED.some((f) => i.includes(f)))) return !ordinaryResume(ts, ids, texts.map((t) => String(t || "")), idents.map((i) => String(i || "")));
  return false;
}

const BARE_YES_RE = /^(?:yes|yep|yeah|y|ok|okay|sure)$/;
const YES_RE = /^(?:(?:i )?approve[ds]?|yes|yep|yeah|y|ok|okay|go ahead|go|do it|proceed|confirmed?|sure|please do|please (?:merge|approve|go ahead|proceed))\b/;
// Josh, 27 Dec 2026: his own typed permission counts even when he does not say "approve" or "override".
// Still only a grant he writes himself: quoted or relayed wording stays refused by QUOTE_RE and the event checks.
const EXPLICIT_GRANT_RE = /\b(?:i (?:hereby )?give(?: you)?(?: my)? explicit permission|you have my (?:explicit )?permission|i grant(?: you)?(?: my)? explicit permission|explicit permission(?: to)?|override (?:the |this |that )?blockers?)\b/;
const EXPLICIT_GRANT_STRIP_RE = /\b(?:i (?:hereby )?give(?: you)?(?: my)? explicit permission|you have my (?:explicit )?permission|i grant(?: you)?(?: my)? explicit permission|explicit permission(?: to)?|override(?: the| this| that)? blockers?)\b/giu;
const SAFE_IDIOM_RE = /\bno need to ask(?: me)? again\b|\bdon t need to ask(?: me)? again\b/g;
const NO_RE = /\b(no|nope|nah|not|dont|wont|cant|[0-9a-z_]+n t|do not|never|stop|wait|hold|cancel|decline|reject|later|maybe|unsure|undo)\b/;
// Words that turn a yes into its opposite ("yes, keep the backup bucket" answering "delete it?"). One counts as plain
// wording only when the asked target or step itself uses it (step "keep-logs"), never because the question does.
const CONTRARY_RE = new RegExp(
  String.raw`\b(abort|aborts|aborted|aborting|nothing|none|neither|nor|cannot|refuse|avoid|skip|keep|keeping|kept` +
  String.raw`|leave|retain|preserve|except|without|instead|veto|vetoed|forget|scratch|deny|denies|denied` +
  String.raw`|disregard|nevermind|revoke|retract|halt)\b`, "g");
// Read on the raw text, because norm() drops them: thumbs-down and other "no" emoji, and sarcasm markers.
const NEG_EMOJI_RE = /[\u{1F44E}\u{1F645}\u274C\u274E\u2716\u{1F6D1}\u26D4\u{1F6AB}\u270B\u{1F621}\u{1F620}\u{1F92C}\u{1F644}\u{1F612}\u{1F928}]/u;
const SARCASM_RE = /(?<!\S)\/s(?![\w/])|\byeah,?\s+right\b|\byea,?\s+right\b/iu;
const CONDITIONAL_RE = /\b(if|once|when|unless|assuming|provided|pending|after|until|but not|not yet)\b/;
const QUESTION_LEAD_RE = /^(?:should|shall|could|would|can|may|is|are|do|does|did|will|what|which|when|where|why|how)\b/;
const QUOTE_RE = /^\s*(?:>|"|\u201c|'|\u2018)|\b(?:josh|he|she|they|owner|agent|user)\s+(?:said|wrote|replied|approved|quoted)\b|"[^"]{2,}"|\u201c[^\u201d]{2,}\u201d/iu;
const PR_NUM_RE = /\bpr[\s#-]*(\d+)\b/giu;
export const MAX_RULE_TEXT_LEN = 16 * 1024;
// Fail-closed PR reference parsing (mirrors ai-rules channel_approval.py): anything PR-, repo- or link-shaped
// is either parsed exactly and compared with ask.target, or marks the reply ambiguous (refused).
const LINK_RE = /(?:(?<![\w+.-])[a-z][a-z0-9+.-]*:\/\/|(?<![\w.])www\.|(?<![\w.-])[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\/)[^\s<>()\[\]{}"'`|,]*/giu;
const PR_URL_FULL_RE = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/(?:pull|issues)\/(\d+)(?:[/?#][A-Za-z0-9._/?#=&+-]*)?$/iu;
const REPO_PR_RE = /(?<![A-Za-z0-9._/#-])(?:([A-Za-z0-9._-]+)\/)?([A-Za-z0-9._-]+)#(\d+)(?![A-Za-z0-9_])/giu;
const PR_WORD = "(?:prs?|pull[\\s-]*requests?|pulls?|issues?)";
const PR_WORD_FULL_RE = new RegExp(`^${PR_WORD}$`, "iu");
const KEYWORD_PR_RE = new RegExp(
  `(?:\\b${PR_WORD}(?![A-Za-z])[\\s#:.-]*(?:(?:number|num|no\\.?)[\\s#]*)?|#)\\d+(?![A-Za-z0-9_])` +
  `(?:\\s*(?:,|/|&|\\+|\\band\\b|\\bor\\b)\\s*#?\\d+(?![A-Za-z0-9_]))*`,
  "giu",
);
const SLASH_RE = /(?<![A-Za-z0-9._/-])[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+/gu;
const REPO_NAME_BEFORE_RE = new RegExp(`(?<![A-Za-z0-9._/-])([A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)+)[\\s:]+(?=#\\d|${PR_WORD}(?![A-Za-z]))`, "giu");
const VAGUE_PR_RE = new RegExp(
  `\\b(?:other|another|different|next|previous|second)\\s+${PR_WORD}\\b|\\b${PR_WORD}\\s+(?:number\\s+)?` +
  `(?:zero|one\\b(?!\\s+(?:is|now))|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\\w+teen|` +
  `twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred)\\b`,
  "iu",
);
const AMBIG_TRAILING_PR_RE = new RegExp(`(?:\\b${PR_WORD}(?![A-Za-z])[\\s#:.-]*|#)\\d`, "iu");

function isQuestion(raw: string, n: string): boolean {
  if (raw.includes("?")) return true;
  if (/^do it\b/.test(n)) return false;
  return QUESTION_LEAD_RE.test(n);
}

export function isBareAffirmative(text: string): boolean {
  const t = (text || "").trim();
  if (!t || t.includes("?") || QUOTE_RE.test(t)) return false;
  return BARE_YES_RE.test(norm(t));
}

/** True when any word mixes Latin letters with look-alike letters of another script (a Cyrillic "о" in "dо"). */
export function mixedScript(text: string): boolean {
  for (const word of String(text ?? "").normalize("NFKC").match(/[\p{L}\p{N}_]+/gu) ?? []) {
    let latin = false;
    let other = false;
    for (const ch of word) {
      if (!/\p{L}/u.test(ch)) continue;
      if (/\p{Script=Latin}/u.test(ch)) latin = true;
      else other = true;
    }
    if (latin && other) return true;
  }
  return false;
}

/** True when, after NFKC, any letter is outside ASCII (hard lines accept plain ASCII words only). */
export function nonAsciiLetters(text: string): boolean {
  return /[^\x00-\x7f]/u.test((String(text ?? "").normalize("NFKC").match(/\p{L}/gu) ?? []).join(""));
}

/** `action` is the asked target and step; see CONTRARY_RE. */
export function affirmative(text: string, action = ""): boolean {
  const t = (text || "").trim();
  const n = norm(t);
  if (!n || t.length > 400 || isQuestion(t, n) || QUOTE_RE.test(t)) return false;
  if (mixedScript(t) || NEG_EMOJI_RE.test(t) || SARCASM_RE.test(t)) return false;
  const cleaned = n.replace(SAFE_IDIOM_RE, " ").replace(/\s+/g, " ").trim();
  const asked = new Set(norm(action).split(" "));
  const granted = YES_RE.test(cleaned) || EXPLICIT_GRANT_RE.test(cleaned);
  return cleaned.length > 0 && granted && !NO_RE.test(cleaned) && !CONDITIONAL_RE.test(cleaned) &&
    (n.match(CONTRARY_RE) ?? []).every((w) => asked.has(w));
}

const MEANT_YES_RE = /^(i (do )?(approve|agree|confirm)|absolutely|definitely|yup|agreed|fine|lgtm|looks good|sounds good|ship it)\b/;

/** He meant yes, whether or not it counts: wider than affirmative(), and used only to tell him when it did not count. */
export function meantYes(text: string): boolean {
  const n = norm(text);
  return YES_RE.test(n) || MEANT_YES_RE.test(n) || EXPLICIT_GRANT_RE.test(n) || /^\s*(\u{1F44D}|\u{1F44C}|\u2705|\u2714)/u.test(text || "");
}

const HARD_HINTS: [string, RegExp][] = [
  ["clinical-signoff", /sign[^\n]?off|clinical (note|letter|report)/iu],
  ["wa-health-send", /wa[^\n]?health[^\n]*(send|reply|forward)|(send|reply|forward)[^\n]*wa[^\n]?health/iu],
  ["patient-data", /patient|umrn|\bmrn\b/iu],
  ["secrets", /secret|api[^\n]?key|password|token(?!s? count)/iu],
  ["new-spend", /spend|billing|top[^\n]?up|purchase|subscribe/iu],
  ["unrecoverable-delete", /\bdrop\b|truncate|purge|delete (the )?(service|volume|database|bucket|project|repo|backup)/iu],
];

const FILLER = new Set(`please confirm confirmed this that these those want wants should would could with from your have
will okay sure approve approved approval about into them then than there here what which when ahead proceed just also
make need needs like right today thanks thank yes yeah agree agreed fine good great allow allowed you are
were been being does done doing able going happy request requested action step`.split(/\s+/));

function prNums(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of (text || "").matchAll(PR_NUM_RE)) out.add(`pr${m[1]}`);
  return out;
}

function words(text: string): Set<string> {
  const base = new Set(((text || "").toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => w.length >= 4 && !FILLER.has(w)));
  for (const p of prNums(text)) base.add(p);
  return base;
}

export interface Ask {
  requestId: string;
  chatId: string;
  askedAtMs: number;
  target: string;
  step: string;
  question: string;
  askedBy: string;
  hardLine: string | null;
  expiresAtMs?: number;
  pendingCount?: number;
  actionDigest?: string;
  expectedDigest?: string;
}

export interface OwnerEvent {
  chatId: string;
  chatType: string;
  senderId: string;
  messageId: string;
  text: string;
  sentAtMs: number;
  forwarded: boolean;
  viaBot: boolean;
  edited: boolean;
  inbound?: boolean;
  replyTo?: string;
}

function dangerousGitAsk(ask: Pick<Ask, "target" | "step" | "question">, text: string): boolean {
  const asked = `${ask.step} ${ask.target} ${ask.question}`;
  const blob = `${asked} ${text}`;
  if (/\bforce[\s._-]?push\b/i.test(blob) || /\badmin[\s._-]?merge\b/i.test(blob)) return true;
  return /\bpush\b/i.test(asked) && /\bmain\b/i.test(asked);
}

export function hardLineOf(ask: Pick<Ask, "hardLine" | "target" | "step" | "question">): string | null {
  if (ask.hardLine) return ask.hardLine;
  const text = `${ask.target} ${ask.step} ${ask.question}`;
  // Also on normalised text, so combining marks or zero-width characters cannot split a hint word.
  for (const [name, rx] of HARD_HINTS) if (rx.test(text) || rx.test(norm(text))) return name;
  return null;
}

interface PrRef { owner: string | null; repo: string | null; num: number; }

function cleanRefText(text: string): string {
  return String(text ?? "")
    .normalize("NFKC")
    .replace(/\p{Cf}/gu, "")
    .replace(/\\(?=[#/_*.-])|\*+|~~|`/gu, "");
}

function prRefs(text: string): { refs: PrRef[]; rest: string; ambiguous: boolean } {
  const refs: PrRef[] = [];
  let ambiguous = false;
  let rest = cleanRefText(text).replace(LINK_RE, (raw) => {
    const cleaned = raw.replace(/[.;:!?_]+$/, "");
    const m = PR_URL_FULL_RE.exec(cleaned);
    if (m) refs.push({ owner: m[1].toLowerCase(), repo: m[2].toLowerCase(), num: Number(m[3]) });
    else ambiguous = true;
    return " ";
  });
  rest = rest.replace(REPO_PR_RE, (full, owner: string | undefined, repo: string, num: string) => {
    const lowRepo = repo.toLowerCase();
    if (!owner && PR_WORD_FULL_RE.test(lowRepo)) return full;
    refs.push({ owner: owner ? owner.toLowerCase() : null, repo: lowRepo, num: Number(num) });
    return " ";
  });
  if (VAGUE_PR_RE.test(rest)) ambiguous = true;
  rest = rest.replace(KEYWORD_PR_RE, (chunk) => {
    for (const d of chunk.match(/\d+/g) ?? []) refs.push({ owner: null, repo: null, num: Number(d) });
    return " ";
  });
  if (AMBIG_TRAILING_PR_RE.test(rest)) ambiguous = true;
  return { refs, rest, ambiguous };
}

export function explicitTargetConflict(text: string, ask: Pick<Ask, "target" | "step">): boolean {
  if (
    String(text ?? "").length > MAX_RULE_TEXT_LEN
    || String(ask.target ?? "").length > MAX_RULE_TEXT_LEN
    || String(ask.step ?? "").length > MAX_RULE_TEXT_LEN
  ) {
    return true;
  }
  const { refs: said, rest, ambiguous } = prRefs(text);
  if (ambiguous) return true;
  const known = prRefs(ask.target).refs;
  for (const s of said) {
    const matched = known.some((k) =>
      s.num === k.num
      && (s.repo === null || s.repo === k.repo)
      && (s.owner === null || s.owner === k.owner),
    );
    if (!matched) return true;
  }
  if (!said.length && !known.length) return false;
  const repos = new Set(known.filter((k) => k.owner && k.repo).map((k) => `${k.owner}/${k.repo}`));
  for (const m of rest.matchAll(SLASH_RE)) {
    if (!repos.has(m[0].replace(/\.+$/, "").toLowerCase())) return true;
  }
  const names = new Set(known.filter((k) => k.repo).map((k) => k.repo as string));
  for (const m of cleanRefText(text).matchAll(REPO_NAME_BEFORE_RE)) {
    if (!names.has(m[1].toLowerCase())) return true;
  }
  const allowed = new Set(known.map((k) => k.num));
  for (const d of (ask.step || "").match(/\d+/g) ?? []) allowed.add(Number(d));
  return known.length > 0 && (rest.match(/\d+/g) ?? []).some((d) => !allowed.has(Number(d)));
}

// Placeholders and bare verbs that any request could carry: naming one identifies nothing.
const GENERIC_NAMES = new Set([
  "hermes-exec", "exec-approval", "exec", "approval", "action", "step", "run", "merge", "deploy",
  "send", "delete", "push", "release", "publish",
]);
// Non-operation step placeholders that cannot satisfy a hard-line operation requirement.
// Real verbs like send/delete/merge/deploy/push/release/publish stay in GENERIC_NAMES so alone
// they never identify a target, while paired with an exact target they do identify the operation.
const PLACEHOLDER_STEPS = new Set([
  "hermes-exec", "exec-approval", "exec", "approval", "action", "step", "run",
]);
const PLACEHOLDER_STEP_TOKENS = new Set([
  "hermes", "exec", "approval", "action", "step", "run",
]);

function exactTargetMatch(
  text: string,
  ask: Pick<Ask, "target" | "step">,
): { matched: boolean; rest: string } {
  if (explicitTargetConflict(text, ask)) return { matched: false, rest: "" };
  const known = prRefs(ask.target).refs;
  if (known.length > 0) {
    const said = prRefs(text);
    const saidNums = new Set(said.refs.map((r) => r.num));
    if (known.every((k) => saidNums.has(k.num))) {
      return { matched: true, rest: norm(said.rest) };
    }
    return { matched: false, rest: "" };
  }
  const targetParts = norm(ask.target).split(" ").filter(Boolean);
  if (
    !targetParts.length
    || GENERIC_NAMES.has(String(ask.target).trim().toLowerCase())
    || GENERIC_NAMES.has(targetParts.join("-"))
  ) {
    return { matched: false, rest: "" };
  }
  // The whole target as typed (as Hermes): never a piece of a longer name such as "prod-db-backup".
  const cleaned = cleanRefText(text);
  if (!exactTargetRe(ask.target).test(cleaned)) return { matched: false, rest: "" };
  // Strip ALL occurrences of the target so repeating it cannot lend a verb token to step.
  return { matched: true, rest: norm(cleaned.replace(exactTargetRe(ask.target, "g"), " ")) };
}

/** The whole target as typed: never a piece of a longer name such as `prod-db-backup` (Hermes _exact_target_re). */
export function exactTargetRe(target: string, flags = ""): RegExp {
  const esc = (part: string) => part.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const body = String(target ?? "").trim().split(/\s+/).filter(Boolean).map(esc).join("\\s+");
  // Delimited only by space or ordinary punctuation, so U+2011 and other look-alike joiners never split a name.
  return new RegExp(`(?<![^\\s(\\[<\`'",:;!])${body}(?![./:]\\w)(?![^\\s,.!?:;)\\]>\`'"])`, `iu${flags}`);
}

// A named recipient: a titled name ("Dr Smith") or an email address. One named in the reply must be one the ask named.
const TITLES: Record<string, string> = { dr: "dr", doctor: "dr", prof: "prof", professor: "prof", mr: "mr", mrs: "mrs",
  ms: "ms", mx: "mx", miss: "miss" };
const RECIPIENT_RE = /\b(doctor|professor|dr|prof|mrs|mr|ms|mx|miss)\.?\s+([a-z][a-z'-]*)/gu;
const EMAIL_RE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gu;
const TO_RECIPIENT_RE = /\bto\s+((doctor|professor|dr|prof|mrs|mr|ms|mx|miss)\.?\s+([a-z][a-z'-]*))/gu;

function recipients(text: string): Set<string> {
  const t = cleanRefText(text).toLowerCase();
  const out = new Set<string>();
  for (const m of t.matchAll(RECIPIENT_RE)) out.add(`${TITLES[m[1]]} ${m[2]}`);
  for (const m of t.matchAll(EMAIL_RE)) out.add(m[0].replace(/\.+$/, ""));
  return out;
}

/** True when the reply names a recipient the ask did not ("to Dr Jones" for "to Dr Smith?"). */
export function recipientConflict(text: string, ask: Pick<Ask, "target" | "question">): boolean {
  const asked = recipients(`${ask.question} ${ask.target}`);
  return [...recipients(text)].some((r) => !asked.has(r));
}

const NO_ASK_AGAIN_RE = /\b(?:no need to|don['\u2019]?t need to) ask(?: me)? again\b/giu;
const STRICT_FILLER = new Set(("yes yeah yep yup y ok okay sure i approve approved confirm confirmed go ahead do it please proceed " +
  "the a an this that these those it them for to of now").split(" "));

const WORD_OR_DASH_RE = /[\w-]/;

/** Linear-time equivalent of text.replace(new RegExp(`(?<![\\w-])${tokens.join("\\s+")}(?![\\w-])`, "g"), " "). */
function removeExactTokenSequence(text: string, tokens: string[]): string {
  const k = tokens.length;
  if (k < 2) return text;
  const chunks: { start: number; end: number; value: string }[] = [];
  for (const m of text.matchAll(/\S+/g)) {
    const start = m.index ?? 0;
    chunks.push({ start, end: start + m[0].length, value: m[0] });
  }
  if (chunks.length < k) return text;
  const firstTok = tokens[0];
  const lastTok = tokens[k - 1];
  const out: string[] = [];
  let cursor = 0;
  const emit = (j: number) => {
    const cFirst = chunks[j].value;
    if (!cFirst.endsWith(firstTok)) return;
    const preIdx = cFirst.length - firstTok.length - 1;
    if (preIdx >= 0 && WORD_OR_DASH_RE.test(cFirst[preIdx])) return;
    const cLast = chunks[j + k - 1].value;
    if (!cLast.startsWith(lastTok)) return;
    if (lastTok.length < cLast.length && WORD_OR_DASH_RE.test(cLast[lastTok.length])) return;
    const start = chunks[j].end - firstTok.length;
    if (start < cursor) return;
    out.push(text.slice(cursor, start), " ");
    cursor = chunks[j + k - 1].start + lastTok.length;
  };
  if (k === 2) {
    for (let j = 0; j + 1 < chunks.length; j += 1) emit(j);
  } else {
    const mid = tokens.slice(1, -1);
    const lps = new Array<number>(mid.length).fill(0);
    for (let i = 1, len = 0; i < mid.length; ) {
      if (mid[i] === mid[len]) { lps[i] = ++len; i += 1; }
      else if (len > 0) len = lps[len - 1];
      else i += 1;
    }
    for (let ci = 1, mi = 0; ci + 1 < chunks.length; ) {
      if (chunks[ci].value === mid[mi]) {
        ci += 1;
        mi += 1;
        if (mi === mid.length) {
          emit(ci - mid.length - 1);
          mi = lps[mi - 1];
        }
      } else if (mi > 0) {
        mi = lps[mi - 1];
      } else {
        ci += 1;
      }
    }
  }
  if (cursor === 0) return text;
  out.push(text.slice(cursor));
  return out.join("");
}

/** Affirmation, operation and exact target, with nothing else of substance (ported from Hermes, every step).
 * A named recipient is dropped only when it is the asked one. */
export function isPlainApproval(text: string, ask: Pick<Ask, "target" | "step" | "question">, requireTarget = false): boolean {
  if (
    String(text ?? "").length > MAX_RULE_TEXT_LEN
    || String(ask.target ?? "").length > MAX_RULE_TEXT_LEN
    || String(ask.step ?? "").length > MAX_RULE_TEXT_LEN
    || String(ask.question ?? "").length > MAX_RULE_TEXT_LEN
  ) {
    return false;
  }
  const granted = EXPLICIT_GRANT_RE.test(norm(text));
  let rest = cleanRefText(text).replace(NO_ASK_AGAIN_RE, " ").replace(EXPLICIT_GRANT_STRIP_RE, " ").toLowerCase();
  if (granted) rest = rest.replace(/\band\b/g, " ");
  const target = String(ask.target ?? "").trim();
  const known = new Set(prRefs(target).refs.map((r) => r.num));
  let named = Boolean(target) && exactTargetRe(target).test(rest);
  if (named) rest = rest.replace(exactTargetRe(target, "g"), " ");
  if (known.size > 0) {
    const said = prRefs(rest);
    if ([...known].every((n) => said.refs.some((r) => r.num === n))) {
      named = true;
      rest = said.rest.replace(/<\s*>|\(\s*\)/g, " ");
    }
  }
  if (requireTarget && !named) return false;
  // The question's own words are allowed only when repeated whole and in order.
  const q = String(ask.question ?? "").toLowerCase();
  const asked: string[] = (target ? q.replace(exactTargetRe(target, "g"), " ") : q).match(/[a-z0-9]+/g) ?? [];
  if (asked.length >= 2) rest = removeExactTokenSequence(rest, asked);
  const allowed = recipients(`${ask.question} ${target}`);
  rest = rest.replace(TO_RECIPIENT_RE, (full, _r: string, title: string, name: string) =>
    allowed.has(`${TITLES[title]} ${name}`) ? " " : full);
  const step: string[] = String(ask.step ?? "").toLowerCase().match(/[a-z0-9]+/g) ?? [];
  return rest.split(/\s+/).map((w) => w.replace(/^[,.!:;]+|[,.!:;]+$/g, ""))
    .every((w) => !w || STRICT_FILLER.has(w) || step.includes(w) || (step.length > 1 && w === step.join("-")));
}

/** Hard lines require BOTH an explicit matching operation (ask.step) AND the exact target (ask.target). */
export function namesHardLineAction(
  text: string,
  ask: Pick<Ask, "target" | "step" | "question"> & { hardLine?: string | null },
): boolean {
  const { matched, rest } = exactTargetMatch(text, ask);
  if (!matched) return false;
  const rawStep = String(ask.step || "").trim().toLowerCase();
  const stepParts = norm(ask.step).split(" ").filter(Boolean);
  if (
    !stepParts.length
    || PLACEHOLDER_STEPS.has(rawStep)
    || PLACEHOLDER_STEPS.has(stepParts.join("-"))
    || stepParts.every((t) => PLACEHOLDER_STEP_TOKENS.has(t))
  ) {
    return false;
  }
  const restTokens = new Set(rest.split(" ").filter(Boolean));
  return stepParts.every((t) => restTokens.has(t));
}

export function namesTheAction(
  text: string,
  ask: Pick<Ask, "target" | "step" | "question"> & { hardLine?: string | null },
  allowStepOnly = true,
): boolean {
  if (explicitTargetConflict(text, ask)) return false;
  if (hardLineOf({ hardLine: ask.hardLine ?? null, target: ask.target, step: ask.step, question: ask.question })) {
    return namesHardLineAction(text, ask);
  }
  const known = new Set(prRefs(ask.target).refs.map((r) => r.num));
  if (known.size > 0) {
    const saidNums = new Set(prRefs(text).refs.map((r) => r.num));
    if ([...known].every((n) => saidNums.has(n))) return true;
  }
  const target = String(ask.target ?? "").trim();
  if (target && !GENERIC_NAMES.has(target.toLowerCase()) && exactTargetRe(target).test(cleanRefText(text))) return true;
  const saidTokens = (text || "").toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const said = ` ${saidTokens.join(" ")} `;
  const wholes: string[] = [];
  if (allowStepOnly) {
    wholes.push(ask.step);
  }
  for (const whole of wholes) {
    const parts = (whole || "").toLowerCase().match(/[a-z0-9]+/g) ?? [];
    if (parts.length && !GENERIC_NAMES.has(String(whole).trim().toLowerCase()) && said.includes(` ${parts.join(" ")} `)) {
      return true;
    }
  }
  return false;
}

// Courtesy a direct reply may carry around its yes ("yes, merge it, thanks!", "ok 👍"). Only a direct reply proves
// which question he answered, so only then is it set aside. A reply of only a sign of agreement ("lgtm", "👍") reads
// as "ok", which still needs the target and operation named on a hard line. Negative signs stay and still refuse.
const POS_EMOJI_RE = /[\u{1F44D}\u{1F44C}\u2705\u2714\u{1F64F}\u{1F642}\u{1F60A}\u{1F600}\u{1F603}\u{1F604}\u{1F389}\u{1F4AF}\u263A]/gu;
const EMOJI_MOD_RE = /[\u{1F3FB}-\u{1F3FF}\uFE0F]/gu;
const AGREE_ALONE_RE = /^(?:lgtm|looks good(?: to me)?|sounds good|all good)$/;
const COURTESY_RE = /(?<![\w./#:-])(?:thanks|thank you|thx|ty|cheers|ta|great|perfect|nice|fine|(?<!\bask\s(?:me\s)?)again|still|lgtm|looks good(?: to me)?|sounds good|all good)(?![\w/#:-]|\.\w)/giu;

const SHIP_STEPS = new Set(["merge", "deploy", "release", "publish", "push", "ship"]);

// His yes in everyday words (Josh, 31 Dec 2026 21:41 AWST): "yes merge it when green", "yes to all recommendations". Port of
// ai-rules channel_approval.py EVERYDAY and _everyday_yes; keep the pieces the same. An allow-list: the whole reply must be
// made of these pieces. Both repos test them against the same everyday_yes_cases.json.
const EVERYDAY = {
  assent: "yes|yep|yeah|yup|ok|okay|sure|absolutely|definitely|i approve|approved?|i agree|agreed|i confirm|confirmed?|sounds good|looks good|lgtm|go",
  polite: "please|pls|thanks|thank you|cheers|ta|mate|great|perfect|fine|now|right now|right away|straight away|then",
  all: "(?:all|both)(?: of)?(?: (?:it|this|these|those|them))?|the lot",
  recommended: "(?:(?:all|both)(?: of)? )?(?:(?:the|your|these|those) )?recommend(?:ations?|ed (?:one|option)s?)" +
    "|(?:what|as) you recommend(?:ed)?|as recommended",
  it: "(?:it|this|that|these|those|them)(?: all| both)?",
  // The only condition that counts, and only right after an action on a PR merge, which waits for its checks anyway.
  green: "(?:when|once|after|as soon as) (?:(?:(?:it s|its|it is|they re|they are|everything s|everything is) )?(?:all )?green" +
    "|(?:all )?(?:the )?(?:checks|tests|ci) (?:pass|passes|have passed|has passed|(?:are|is) (?:all )?green))",
};
// The only steps read this way, with the verbs he may use for each. Any other step, or one with more words, is not.
const EVERYDAY_STEPS = new Map(Object.entries({
  "merge": "merge land ship",
  "land": "merge land ship",
  "ship": "ship",
  "deploy": "deploy ship",
  "release": "release ship",
  "publish": "publish ship",
  "install": "install",
  "restart": "restart",
  "update": "update",
  "run": "run",
  "fix": "fix",
  "apply": "apply fix",
  "implement": "implement fix",
  "apply recommendations": "apply fix",
  "fix recommendations": "apply fix",
}));
// An ask that mentions one of these keeps the stricter reader, which still takes a plain yes. Wide on purpose.
const SENSITIVE_RE = new RegExp(String.raw`[$\u00a3\u20ac]|\b(?:buy|bought|pric|fees?\b|paid|pay|bill|charg|cost|spend|invoice|order(?:ing)?\b|plans?\b|dollar|aud\b|usd\b|dos(?:e|ing|age)|drug|treatment|diagnos|sign (?:in|on|up|off)|log (?:in|on)|sso\b|auth|access|role|key|token|cert|check(?:s|ing)? (?:optional|off)|rule|policy|public|shar(?:e|ing)|expos` +
  String.raw`|loose|relax|weak|lower|ignor|skip|exempt|waiv|off\b|shut|kill|terminat|wip(?:e|ing)|eras|drop|purg|trash|reset|force|admin|mail)` +
  String.raw`|purchas|subscri|billing|medic|guideline|prescri|clinic|patient|filter|guard|protect|signin|login|logon|permission|credential|secret|password|approv|bypass|overrid|disabl|deactivat|suspend|delet|remov|permanent|irreversib|destroy|truncat|overwrit|backup|back up|clean ?up`);
const FRIENDLY_YES_RE = /[\u{1F44D}\u{1F44C}\u2705\u{1F64F}\u{1F642}\u{1F60A}\u{1F389}\u{1F3FB}-\u{1F3FF}\uFE0F]/gu;
const MAX_EVERYDAY_WORDS = 20;

/** The whole question is "Merge PR 12?", at most with "I recommend merging it." after it. Only then is it certain what "your
 * recommendation" or "when green" is about. */
function plainQuestion(ask: Pick<Ask, "target" | "question">, verbs: string[], realPr: boolean): boolean {
  const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const target = ask.target.trim();
  const { refs } = prRefs(target);
  const names = realPr || /^[\w./#-]+$/.test(target) ? [esc(target.toLowerCase())] : [];
  if (realPr && refs.length === 1) {
    const { repo, num } = refs[0];
    names.push(`${repo ? `(?:${esc(repo)} )?` : ""}(?:pr )?#?${num}`, "(?:the|this) pr");
    if (repo) names.push(esc(`${repo}#${num}`));
  }
  if (verbs.includes("fix")) names.push("(?:all )?(?:the |these |my )?(?:recommendations|findings|issues|fixes)");
  const thing = [...names, "it", "this"].join("|");
  const doing = verbs.map((v) => `${v.replace(/e$/, "")}[pn]?ing`).join("|");
  const asked = ask.question.toLowerCase().replace(/[ \n]+/g, " ").replace(/^ | $/g, "");
  return new RegExp(`^(?:(?:shall|should|can) i |ok to )?(?:${verbs.join("|")}) (?:${thing})(?: now)?\\?` +
    `(?: (?:i recommend (?:it|yes|(?:${doing}) (?:${thing}))|recommended: yes)\\.?)?$`).test(asked);
}

/** A yes in everyday words to an ordinary ask: every word belongs to an EVERYDAY piece, a verb of its step, or its one PR.
 * The caller has checked that it is a direct reply to this ask. */
export function everydayYes(text: string, ask: Pick<Ask, "hardLine" | "target" | "step" | "question">): boolean {
  const { target, step, question } = ask;
  if (text.length > 400 || text.includes("@") || [target, step, question].some((x) => x.length > MAX_RULE_TEXT_LEN)) return false;
  const verbs = EVERYDAY_STEPS.get(norm(step).split(" ").filter((w) => !["pr", "pull", "request", "number"].includes(w)).join(" "))?.split(" ");
  // Target and step both ways round, so "target=backup-bucket step=delete" is a hard line here as it is in ai-rules.
  const wholeAsk = `${target} ${step} ${target} ${question}`;
  if (!verbs || hardLineOf(ask) || hardLineOf({ ...ask, question: `${target} ${question}` }) || shortRules(ask)
    || SENSITIVE_RE.test(`${wholeAsk} ${norm(wholeAsk)}`.toLowerCase())
    || /[^\x00-\x7f]/.test((wholeAsk.match(/\p{L}/gu) ?? []).join(""))) return false;   // look-alike letters could hide a word
  const e = EVERYDAY;
  const { refs, rest, ambiguous } = prRefs(target);
  const realPr = refs.length > 0 && !ambiguous && norm(rest) === "";
  const thing = `(?:${e.recommended}|${e.all}|${e.it})`;
  // "Merge all of them" says more than an ask about one thing, so beside such a verb "all" stands only in "merge them all".
  const ours = verbs.includes("fix") ? thing : `(?:${e.recommended}|${e.it})`;
  const clauses = [`(?:go ahead|proceed)(?: with ${thing})?`, `go (?:with|for) ${thing}`, `do ${thing}`,
    `(?:${verbs.join("|")})(?: (?:${ours}|@))?`];
  const when = realPr && verbs.includes("land") ? `(?:(?: (?:${e.polite}))*(?: (?:and )?${e.green})+)?` : "";
  const begin = `(?:${e.assent})(?:(?: (?:${e.polite}))* (?:to )?(?:${e.recommended}|${e.all}))?|(?:${clauses.join("|")})${when}`;
  const whole = new RegExp(`^(?:(?:${e.polite}) )*(?:${begin})` +
    `(?: (?:and (?:then )?)?(?:${begin}|(?:carry on|continue)(?: with ${thing})?)| (?:${e.polite}))*$`);
  let said = text.replace(FRIENDLY_YES_RE, " ").replace(/[\u2018\u2019]/g, "'").replace(/[\u2013\u2014]/g, "-");
  if (QUOTE_RE.test(text) || /(?<![A-Za-z])'|'(?![A-Za-z])/.test(said)) return false;   // quoted words aren't his own yes; "that's" is fine
  if (realPr && refs.length === 1) {   // the only thing he may name: "PR 12", "#12" or "the PR"
    const { num } = refs[0];
    said = said.replace(new RegExp(`(?<![\\w/#.-])(?:(?:PR )?#${num}|PR ${num}|(?:the|this) PR)(?![\\w/#-]|\\.\\w)`, "gi"), "@");
  }
  if (!/^[A-Za-z@ \t\n\r\f\v,.!'-]+$/.test(said)) return false;   // a digit, "?", a quote mark or any other sign is not plain wording
  const line = said.toLowerCase().replace(/[^a-z@]+/g, " ").trim();
  if (line.split(" ").length > MAX_EVERYDAY_WORDS || !whole.test(line)) return false;
  if (/\bboth\b/.test(line) && (refs.length || rest.split(/[,;&+|\n]|\band\b/).filter((x) => x.trim()).length) !== 2) return false;
  return !(line.includes("recommend") || new RegExp(e.green).test(line)) || plainQuestion(ask, verbs, realPr);
}

/**
 * True when a later reply to an approved ask takes it back. Only a thank-you or a plain repeat of the yes keeps it
 * ("thanks", "👍", "yes, merge it"); anything else ("ok, I changed my mind", "ok revert it") withdraws it.
 */
export function withdraws(text: string, ask: Pick<Ask, "target" | "step" | "question"> & { hardLine?: string | null }): boolean {
  if (onlyCourtesy(text)) return false;
  // A plain everyday yes repeats the yes; one with a condition, or that opens with an order, takes it back as before.
  const n = norm(text);
  if (new RegExp(`^(?!go\\b)(?:${EVERYDAY.assent})\\b`).test(n) && !new RegExp(EVERYDAY.green).test(n)
    && !explicitTargetConflict(text, ask) && everydayYes(text, { hardLine: null, ...ask })) return false;
  const t = withoutCourtesy(text, ask, true);
  const plainYes = affirmative(t, `${ask.target} ${ask.step}`) && isPlainApproval(t, ask)
    && !explicitTargetConflict(t, ask) && !recipientConflict(t, ask);
  return !plainYes;
}

/** Only courtesy or positive emoji ("thanks", "👍"): neither a yes nor a no, so a follow-up like it withdraws nothing. */
export function onlyCourtesy(text: string): boolean {
  const raw = String(text ?? "").replace(EMOJI_MOD_RE, "");
  if (!raw.trim()) return false;
  const left = raw.replace(POS_EMOJI_RE, " ").replace(COURTESY_RE, " ").replace(/[\s,.!]+/g, "");
  return left === "";
}

export function withoutCourtesy(text: string, ask: Pick<Ask, "target" | "step">, hard: boolean): string {
  const original = String(text ?? "");
  if (
    original.length > MAX_RULE_TEXT_LEN
    || String(ask.target ?? "").length > MAX_RULE_TEXT_LEN
    || String(ask.step ?? "").length > MAX_RULE_TEXT_LEN
  ) {
    return original;
  }
  const raw = original.replace(EMOJI_MOD_RE, "");
  const hadEmoji = POS_EMOJI_RE.test(raw);
  POS_EMOJI_RE.lastIndex = 0;
  let t = raw.replace(POS_EMOJI_RE, " ");
  const plain = t.toLowerCase().replace(/[\s,.!]+/g, " ").trim();
  // "ship it" means go only for a step that ships something, never for close, revert or hold.
  const stepWords = norm(ask.step).split(" ");
  const ships = !hard && stepWords.length > 0 && stepWords.every((w) => SHIP_STEPS.has(w));
  if ((!plain && hadEmoji) || AGREE_ALONE_RE.test(plain) || (ships && plain === "ship it")) return "ok";
  t = t.replace(COURTESY_RE, " ");
  if (ships) t = t.replace(/(?<![\w./#:-])ship it(?![\w/#:-]|\.\w)/giu, " ");
  // "go ahead and merge": "and" joining the asked step.
  const step = norm(ask.step);
  if (step) t = t.replace(new RegExp(`(?<![\\w-])and\\s+(?=${step.split(" ").join("[\\s-]+")}(?![\\w-]))`, "giu"), " ");
  // A bare number that is the asked PR ("yes, merge 12") reads as that PR. Any other number still conflicts.
  const targetNumStrs = new Set(prRefs(ask.target).refs.map((r) => String(r.num)));
  if (targetNumStrs.size > 0) {
    const parts: string[] = [];
    let last = 0;
    for (const m of t.matchAll(/(?<![#/\w-])(\d+)(?![\w/-])/gu)) {
      const digits = m[1];
      if (!targetNumStrs.has(digits)) continue;
      const at = m.index ?? 0;
      let p = at;
      while (p > 0 && (t[p - 1] === "#" || /\s/u.test(t[p - 1]))) p -= 1;
      const before = t.slice(Math.max(0, p - 13), p);
      if (/(?:\bpr|\bpull request|\bpull)$/iu.test(before)) continue;
      parts.push(t.slice(last, at), `PR ${digits}`);
      last = at + digits.length;
    }
    if (last > 0) {
      parts.push(t.slice(last));
      t = parts.join("");
    }
  }
  t = t.replace(/[ \t]+/g, " ").replace(/\s*,(\s*[,.!])+/g, ",").replace(/^[\s,.!]+|[\s,]+$/g, "").trim();
  return t || (hadEmoji ? "ok" : original);
}

// A stop typed without Reply ("no wait", "please don't", "I changed my mind"). Everyday chat that starts the same way
// ("no worries", "no, go ahead", "wait for CI then merge", "cancel my 3pm") is not a stop, nor is a question. When a
// stop and a go-ahead are both there, the later one is what he means ("no, go ahead" goes on, "yes, stop" stops).
// Used only to withdraw, never to approve.
const STOP_FILLER_RE = /^(?:(?:please|pls|plz|oh|ah|actually|hmm+|um+|er+|erm|ok|okay|hey|sorry|so|and|but|on second thoughts?)\s+)+/;
const STOP_LEAD_RE = /^(?:no+|nope|nah+|wait|stop|hold|hold on|hold off|pause|halt|cancel|dont|don t|do not|undo|revert|withdraw|scrap that|scratch that|abort|never ?mind|nvm|hang on|not yet|not now|wrong|back out|roll (?:it |that )?back)\b|^(?:(?:please|just|ok|okay) )*leave (?:it|that|this)(?: (?:for now|alone|for today|for tonight|please|thanks))*$/;
const STOP_WORD_RE = /\b(?:leave (?:it|that|this)|no+|nope|nah+|wait|stop|hold on|hold off|pause|halt|cancel|abort|not yet|not now|changed my mind|take (?:it|that) back|withdraw|undo|roll (?:it |that )?back|(?:don t|dont|do not|never) (?:merge|deploy|delete|send|push|run|restart|release|publish|approve|proceed|ship|go ahead|do (?:it|that|this)))\b/g;
const OTHER_STOP_RE = /\b(?:wait|stop|hold on|hold off|pause|halt|cancel|abort|not yet|not now|withdraw|undo|roll (?:it |that )?back)\b|\b(?:don t|dont|do not)\s*$|^(?:(?:no+|nope|nah+)\s*)+$|\bwrong\b|\bnot (?:that|this|\d+)(?: one)?\b|\bi said no\b|\b(?:the )?other one\b|^leave (?:it|that|this)$/;
const STRONG_STOP_RE = /\b(?:didn t (?:say yes|approve|agree|mean)|never (?:said yes|approved|agreed)|haven t (?:approved|agreed)|(?:isn t|is not|not) (?:fine|right|ok|okay|correct|what i)|changed my mind|take (?:it|that) back|withdraw (?:it|that|my)|cancel (?:it|that)|undo (?:it|that)|stop (?:it|that)|roll (?:it|that) back|wrong (?:pr|one|repo|target)|(?:don t|dont|do not|never) (?:merge|deploy|delete|send|push|run|restart|release|publish|approve|proceed|ship|go ahead|do (?:it|that|this)))\b/;
const NOT_STOP_RE = new RegExp(String.raw`^(?:no+ (?:worries|worry|problem|problems|probs|dramas|drama|rush|need|stress|biggie|issues|issue|objection|objections|questions|idea|thanks|thank you|doubt|complaints|concerns|more|other|changes|comment|further|hurry)` +
  String.raw`|(?:no+|nope|nah)(?: that s| thats)? (?:it|all)\b|nope all good|nah (?:all good|it s fine|fine|that s fine)|no thanks needed|wait (?:for|until|till)\b` +
  String.raw`|(?:don t|dont|do not) (?:worry|forget|bother|ask|wait|stop|cancel|hesitate|hold|need)|stop asking|stop by|undo the revert|not bad|not a problem|nothing else` +
  String.raw`|(?:cancel|pause|stop|hold) (?:my|by)\b|(?:nvm|never ?mind) (?:found|figured|got|sorted|all good|i got)|wrong (?:chat|person|window|thread))`);
// "cancel the meeting" or "pause the music" is an errand; "cancel the merge" is a stop.
const ERRAND_RE = /^(?:cancel|pause|stop|hold|halt) the (?!merge|deploy|deployment|release|push|pr\b|build|rollout|change|upgrade|restart|delete|send|approval|job|run\b)\w+/;
// A go-ahead he negates ("don't merge it", "not fine") is no go-ahead.
const GO_AHEAD_RE = /(?<!\b(?:\w+ t|dont|didnt|isnt|havent|wasnt|not|never)(?: \w+)? )\b(?:yes|yeah|yep|go ahead|proceed|ship it|merge it|fine|all good|approved?|approve|lgtm|looks good|that s ok|i (?:hereby )?give(?: you)?(?: my)? explicit permission|you have my (?:explicit )?permission|i grant(?: you)?(?: my)? explicit permission|override (?:the |this |that )?blockers?)\b/g;
const CONDITIONAL_GO_AHEAD_RE = /\b(?:until|unless|when|if|once|after|will|later)\b/;

function lastIndex(re: RegExp, text: string): number {
  let last = -1;
  for (const m of text.matchAll(re)) last = m.index ?? last;
  return last;
}

/** A later go-ahead only wins when it is a current yes, not a future or conditional mention of permission. */
function lastGoAheadIndex(text: string): number {
  let last = -1;
  for (const m of text.matchAll(GO_AHEAD_RE)) {
    const at = m.index ?? 0;
    const window = text.slice(Math.max(0, at - 48), at + m[0].length + 24);
    if (CONDITIONAL_GO_AHEAD_RE.test(window) && /\b(?:permission|blockers?)\b/.test(m[0])) continue;
    last = at;
  }
  return last;
}

export function meansStop(text: string): boolean {
  const raw = String(text ?? "");
  if (raw.length > 400 || raw.includes("?") || QUOTE_RE.test(raw.trim())) return false;
  const n0 = norm(raw);
  // A thumbs-down or other "no" sign sent on its own is a stop too.
  if (!n0) return NEG_EMOJI_RE.test(raw);
  // "no need to wait", "don't wait for me" and "wait for CI" anywhere are not stops.
  const n = n0.replace(/\byeah nah\b/g, "nah").replace(/\bnever ?mind\b/g, "nvm").replace(STOP_FILLER_RE, "")
    .replace(/\b(?:no need to|don t|dont|do not|needn t) (?:wait|stop|hold|pause)\b|\bwait (?:for|until|till)\b/g, " ")
    .replace(/\b(?:i )?(?:don t|dont|do not) mind\b/g, " nomind ").replace(/\s+/g, " ").trim();
  if (!n || NOT_STOP_RE.test(n) || ERRAND_RE.test(n)) return false;
  // A "no" with more after it is a stop only when the rest says stop too: "no", "no wait" and "no, not yet" are,
  // "no, go for it", "no, that's right" and "no, I don't mind" are not.
  const lead = /^(?:no+|nope|nah+)\b/.exec(n);
  if (lead) {
    const rest = n.slice(lead[0].length).trim();
    if (!rest) return true;
    if (!STRONG_STOP_RE.test(n) && !OTHER_STOP_RE.test(rest)) return false;
  }
  if (!STRONG_STOP_RE.test(n) && !STOP_LEAD_RE.test(n) && !/\b(?:wait|stop)\b/.test(n)) return false;
  // The later of a stop and a go-ahead is what he means.
  return lastIndex(STOP_WORD_RE, n) >= lastGoAheadIndex(n);
}

export class Declined extends Error {
  readonly code: string;
  constructor(code: string) { super(code); this.code = code; }
}

/** Source and freshness checks shared by approvals and explicit refusals. */
export function checkTelegramSource(ev: OwnerEvent, ask: Ask, ownerIds: Set<string>, nowMs: number): void {
  if (ev.inbound === false) throw new Declined("not-inbound");
  if (ev.forwarded) throw new Declined("forwarded");
  if (ev.viaBot) throw new Declined("bot-author");
  if (ev.edited) throw new Declined("edited");
  if (ev.chatType !== "private") throw new Declined("not-private-chat");
  if (!/^\d{3,20}$/.test(ev.senderId) || !ownerIds.has(ev.senderId)) throw new Declined("sender-not-allowlisted");
  if (ev.chatId !== ev.senderId) throw new Declined("not-private-chat");
  if (ev.chatId !== ask.chatId) throw new Declined("wrong-chat");
  if (ev.replyTo && ev.replyTo !== ask.requestId) throw new Declined("reply-to-mismatch");
  if (!Number.isFinite(ev.sentAtMs) || !Number.isFinite(ask.askedAtMs)) throw new Declined("bad-time");
  // Telegram dates are whole seconds; the ask time is the ask message's own Telegram date, so compare like for like.
  if (ev.sentAtMs <= ask.askedAtMs) throw new Declined("before-request");
  if (ev.sentAtMs > nowMs + SKEW_MS) throw new Declined("bad-time");
  if (nowMs - ev.sentAtMs > (shortLife(ask) || !/[a-z]/.test(norm(ev.text)) ? MAX_ANSWER_AGE_MS : RECORD_TTL_MS)) throw new Declined("stale-answer");
  if (ask.expiresAtMs !== undefined && (!Number.isFinite(ask.expiresAtMs) || nowMs > ask.expiresAtMs)) {
    throw new Declined("request-expired");
  }
  if ((ask.actionDigest || ask.expectedDigest) && ask.actionDigest !== ask.expectedDigest) {
    throw new Declined("request-changed");
  }
  if (ESTOP_RE.test(ev.text) || ask.step === "estop-release" ||
      ownerOnly([ev.text, ask.question], [ask.target, ask.step])) throw new Declined("estop-josh-only");
}

// Deletes, spending, keys, clinical and patient matters, guards, stops and messages. Shared with ai-rules channel_approval.py.
const NEEDS_REPLY_RE = /\b(?:delet|purg|drop|wip(?:e|ing)|eras|empt(?:y|ie)|undone|destroy|spend|pay(?:s|ment|ing)?\b|buy|purchas|cost|billing|password|secret|token|keys?\b|credential|clinical|patient|guards?\b|filter|estop|emergency|send|email|mail|publish|public\b)/;
// What he keeps for his own words, when the agent didn't mark it.
const KEPT_RE = /\b(?:prun|discard|format|remov|disabl|halt|trash|overwrit|truncat|clear|reset|expir|rent\b|paid\b|pro\b|tier\b|subscri|dos(?:e|es|ing|age)\b|insulin|lithium|medic|drug|prescri|chart\b|snapshot|bitlocker|tpm\b|crypt|disk|partition|boot)/;
const SEVERAL_PARTS_RE = / (?:and|then|plus) /;
const spoken = (x: string) => norm(x.replace(/[,;&+|]/g, " and "));
/** The words of a step that say what is done: "restart-clear-cache" to the worker is restart, clear and cache. */
function stepWords(ask: Pick<Ask, "target" | "step">): string[] {
  const words = norm(ask.step).split(" ").filter((w) => !["pr", "pull", "request", "number"].includes(w));
  if (EVERYDAY_STEPS.has(words.join(" "))) return words.slice(0, 1);   // "apply recommendations" is one action
  const other = new Set([...norm(ask.target).split(" "), "it", "the", "then", "and", "plus", "or", "to", "on", "in", "of", "for", "now"]);
  return words.filter((w) => !other.has(w));
}
/** The only steps his yes can answer without a Reply. "update", "run", "fix" and "apply" are left out: they can be anything. */
const NO_REPLY_STEPS = new Set(["merge", "land", "ship", "deploy", "release", "install", "restart"]);
const PLAIN_ASK_WORDS = ["shall", "should", "can", "i", "ok", "to", "the", "this", "it", "now", "please", "pr", "pull", "request", "number", "on", "vm", "server", "pc", "cloud"];
/** Whether a yes without Reply may act on this target at all: only one written in full in the service's setting, a comma-separated
 * list where "yarn#" stands for any pull request in that repository. "on", "off" or nothing lists nothing. A list of words to refuse
 * always misses a name, and Josh's rule is "Any approval that names a medicine, my clinical library or a safety system must always
 * need Reply" (1 Jan 2027 01:24 AWST): never list those, the gateway (it serves the library), or a repository with clinical content,
 * guards or shared rules. */
export function plainTarget(list: string | undefined, target: string): boolean {
  const pr = /^(?:bigsimmo\/)?([a-z0-9-]+#)[1-9][0-9]{0,5}$/.exec(target.toLowerCase());
  if (!pr && target.includes("#")) return false;
  return String(list ?? "").split(",").map((x) => x.trim().toLowerCase()).filter((x) => x && x !== "on" && x !== "off")
    .includes(pr ? pr[1] : target.toLowerCase());
}
/** An ask his yes answers only by Reply: all but a few everyday steps, asked in words that only say the step and what it acts
 * on ("Restart the worker?"), so nothing else can be in it. The word lists still apply to what it names, as the agent may not have marked it. */
export function needsReply(ask: Pick<Ask, "target" | "step" | "question"> & { hardLine?: string | null }): boolean {
  const { target, step, question } = ask;
  const whole = `${target} ${step} ${target} ${question}`;
  const marked = { hardLine: null, ...ask };
  if ([target, step, question].some((x) => x.length > MAX_RULE_TEXT_LEN)) return true;
  const plainStep = norm(step).split(" ").filter((w) => !["pr", "pull", "request", "number"].includes(w)).join(" ");
  const plain = new Set([...PLAIN_ASK_WORDS, plainStep, ...norm(target).split(" ")]);
  if (!NO_REPLY_STEPS.has(plainStep) || !norm(question).split(" ").every((w) => plain.has(w))) return true;
  return SEVERAL_PARTS_RE.test(` ${spoken(step)} | ${spoken(target)} `) || stepWords(ask).length > 1
    || NEEDS_REPLY_RE.test(norm(whole)) || KEPT_RE.test(norm(whole)) || SENSITIVE_RE.test(`${whole} ${norm(whole)}`.toLowerCase()) || shortRules(marked)
    || Boolean(hardLineOf(marked) || hardLineOf({ ...marked, question: `${target} ${question}` }))
    || /[^\x00-\x7f]/.test((whole.match(/\p{L}/gu) ?? []).join(""));   // look-alike letters could hide a word
}

const wordForms = (w: string) => [w, `${w}ing`, `${w.replace(/e$/, "")}ing`, `${w}${w.slice(-1)}ing`];

/** "yes, restart it" to an ask to restart and clear the cache names part of the step. Josh, 31 Dec 2026: "a yes to part of a
 * request approves only that part", and a record covers its whole step, so such a yes approves nothing here. */
export function namesOnlyPart(text: string, ask: Pick<Ask, "target" | "step">): boolean {
  // "go ahead" is a yes to the whole of "go-live", not its first word.
  const spokenWords = norm(text).replace(/\bgo (?:ahead|for it)\b/g, " ").split(" ").filter(Boolean);
  const words = stepWords(ask);
  const every = [...words, ...spoken(ask.step).split(" ")];
  // "restarting and clearing cache" names the same steps as "restart and clear cache".
  const said = new Set([...spokenWords, ...every.filter((w) => wordForms(w).some((f) => spokenWords.includes(f)))]);
  if (words.some((w) => said.has(w)) && !words.every((w) => said.has(w))) return true;
  // The step, and what it acts on ("web-and-worker"), alike.
  return [ask.step, ask.target].some((whole) => {
    const left = [...spokenWords];
    // Said in full, each word as often: "web-and-web-worker".
    if (spoken(whole).split(SEVERAL_PARTS_RE).join(" ").split(" ").filter((w) => w && !["it", "the", "then"].includes(w))
      .every((w) => { const i = left.indexOf(w); if (i >= 0) left.splice(i, 1); return i >= 0; })) return false;
    const parts = spoken(whole).split(SEVERAL_PARTS_RE).map((p) => p.split(" ").filter((w) => !["it", "the", "then"].includes(w)));
    // Fails closed: once he names any of it he must name every half, by a word the others don't share.
    const named = parts.filter((p, i) => p.some((w) => said.has(w) && !parts.some((q, j) => j !== i && q.includes(w)))).length;
    return parts.length > 1 && parts.flat().some((w) => said.has(w)) && named < parts.length;
  });
}

/** check_event for Telegram. Returns "low" | "hard_line" or throws Declined. */
export function checkTelegramEvent(ev: OwnerEvent, ask: Ask, ownerIds: Set<string>, nowMs: number): "low" | "hard_line" {
  checkTelegramSource(ev, ask, ownerIds, nowMs);
  // Typed permission is not a skeleton key for force-push, admin merge, or a push straight to main.
  if (EXPLICIT_GRANT_RE.test(norm(ev.text)) && dangerousGitAsk(ask, ev.text)) throw new Declined("not-affirmative");
  const hard = hardLineOf(ask);
  if (hard && !HARD_LINES.has(hard)) throw new Declined("unknown-hard-line");
  const directReply = Boolean(ev.replyTo && ev.replyTo === ask.requestId);
  const pendingCount = ask.pendingCount ?? 1;
  // Josh, 31 Dec 2026: "My yes counts without pressing Reply when only one request is waiting ... Hard lines still need
  // my typed words." An emoji alone says nothing by itself, so it still needs a Reply.
  // An ask that touches what he keeps for his own words also needs one, even when its agent didn't mark it as a hard line.
  const linked = directReply || (!hard && !ev.replyTo && pendingCount === 1 && /[a-z]/.test(norm(ev.text))
    && !needsReply(ask));
  if (namesOnlyPart(ev.text, ask)) throw new Declined("names-only-part");
  if (!directReply && !hard && needsReply(ask)) throw new Declined("not-linked-to-request");
  if (linked && everydayYes(ev.text, ask)) {
    if (explicitTargetConflict(ev.text, ask)) throw new Declined("target-mismatch");
    return "low";
  }
  const text = linked ? withoutCourtesy(ev.text, ask, Boolean(hard)) : ev.text;
  if (!affirmative(text, `${ask.target} ${ask.step}`)) throw new Declined("not-affirmative");
  if (explicitTargetConflict(text, ask) || recipientConflict(text, ask)) throw new Declined("target-mismatch");
  if (hard && nonAsciiLetters(text)) throw new Declined("hard-line-needs-explicit-words");
  // Only a direct reply proves he saw the question, so only then may its words count as plain approval wording.
  const shown = directReply ? ask : { ...ask, question: "" };
  if (!isPlainApproval(text, shown, Boolean(hard))) throw new Declined(hard ? "hard-line-needs-explicit-words" : "not-affirmative");
  const named = hard ? namesHardLineAction(text, ask) : namesTheAction(text, ask, pendingCount === 1);
  if (hard && !named) throw new Declined("hard-line-needs-explicit-words");
  if (pendingCount > 1 && !directReply && !named) throw new Declined("ambiguous-pending");
  if (isBareAffirmative(text) && !linked) throw new Declined("bare-without-reply");
  if (!linked && !named) throw new Declined("not-linked-to-request");
  return hard ? "hard_line" : "low";
}

const REF_RE = /^[ \t]*Approval ref:[ \t]*target=([A-Za-z0-9_.:/#-]{1,120})[ \t]+step=([A-Za-z0-9_.:/-]{1,120})(?:[ \t]+hard=([a-z-]{1,40}))?[ \t]*$/gm;

/** Parse an agent's ask message. The question is the message as the owner saw it, minus the ref line. */
// Characters that can hide or reorder what the owner sees: controls other than newline, format characters (bidi
// overrides, zero-width), and line/paragraph separators that JS and Telegram treat differently.
const HIDING_CHARS = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\p{Cf}\u2028\u2029]/u;

export function parseAsk(text: string): { target: string; step: string; hardLine: string | null; question: string } | null {
  if (typeof text !== "string" || text.length > 4096 || HIDING_CHARS.test(text)) return null;
  const lines = text.split("\n");
  // The ref line is the last line, the ask is short, and no long run of blank lines pushes the scope out of view.
  // Lines that only look blank (spaces of any kind, combining marks alone, Hangul and Khmer fillers, Braille blank)
  // count as blank.
  const blank = (line: string) => line.replace(/[\p{Z}\p{M}\t\u115f\u1160\u3164\uffa0\u2800\u17b4\u17b5]/gu, "") === "";
  let run = 0;
  for (const line of lines) {
    run = blank(line) ? run + 1 : 0;
    if (run > 2) return null;
  }
  if (lines.length > 40) return null;
  if (!/^[ \t]*Approval ref:/.test(lines[lines.length - 1])) return null;
  const refs = [...text.matchAll(REF_RE)];
  if (refs.length !== 1) return null;
  const [line, target, step, hard] = refs[0];
  const at = refs[0].index ?? 0;
  const question = (text.slice(0, at) + text.slice(at + line.length)).trim();
  if (!question || question.length > 2000) return null;
  if (hard && !HARD_LINES.has(hard)) return null;
  if (ESTOP_RE.test(text) || step === "estop-release" || ownerOnly([question], [target, step])) return null;
  return { target, step, hardLine: hard ?? null, question };
}

export function awst(ms: number): string {
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 16).replace("T", " ") + " AWST";
}

/** Python datetime.isoformat() for a UTC instant: microseconds only when non-zero, +00:00 offset. */
export function isoUtc(ms: number): string {
  const base = new Date(ms).toISOString();
  const frac = ms % 1000;
  return base.slice(0, 19) + (frac ? "." + String(frac).padStart(3, "0") + "000" : "") + "+00:00";
}
