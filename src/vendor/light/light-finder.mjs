// Finds passwords, keys and Medicare numbers for light-filter.mjs, and nothing else. It is the part of patient-filter.mjs that
// light-filter.mjs uses, copied unchanged (everything unused was taken out on 2 Jan 2027).

// Append without spreading into arguments: a spread of a very long list overflows the call stack (B3 ReDoS fix).
function pushAll(target, items) {
  for (const item of items) target.push(item);
  return target;
}

// --- Core content filter (Josh, 19 Dec 2026 13:51 AWST, "Keep mask and mail rule") ---------------------------
// One content filter, the same on every route that screens content (shell, MCP tools, Paperclip, Colab, notifications,
// Drive, Supermemory, extracted text, Hermes, cloud workers). It flags only:
//   (a) secrets: passwords, private keys, bearer and provider tokens, JWTs, passwords inside URLs;
//   (b) bank account and card numbers;
//   (c) government ID numbers: tax file number (TFN), Medicare number, passport number;
//   (d) a UMRN/MRN number next to a likely patient name (the paperclip_write name rule below; a bare number passes).
// Clinical wording, WA Health mentions and name+DOB heuristics are no longer screened. The 'store_send' tier is this same
// filter unless HARDSTOPS_STRICT=1, which brings back the older store_send patterns (the one-step undo).
// Mirrors _core_* in ./patient_filter.py; tests/regression/core-filter-parity.mjs checks both.
const CORE_REASONS = Object.freeze({
  secret: 'secret',
  card: 'card_number',
  bank: 'bank_account',
  tfn: 'tax_file_number',
  medicare: 'medicare_number',
  passport: 'passport_number',
});

const CORE_PLACEHOLDER_RE = /^(?:\[REDACTED(?::[^\]]+)?\]|\[[^\]]*removed\]|<[^>]+>|\$\{[^}]+\}|\{\{[^}]+\}\}|\$[A-Za-z_][A-Za-z0-9_]*|%[A-Za-z_][A-Za-z0-9_]*%|(?:your|example|placeholder|replace|insert|changeme|redacted|dummy|sample|fake|test)(?:[-_ ].*)?|password|passphrase|passwd|passcode|pin|token|api[-_]?key|secret|xxx+|\*+|\.+|•+)$/i;
// A value that names where the secret comes from (process.env.X, secrets.X, os.environ["X"], getSecret(...)) is not a secret.
const CORE_REFERENCE_VALUE_RE = /^(?:(?:process\.env|import\.meta\.env|os\.environ|os\.getenv|env|secrets|vars|config|settings|self|this|ctx|context|req|request|args|options|opts|params)\b[.[(]|[A-Za-z_$][\w$.]*\()|^(?:loaded|stored|read|fetched|managed|configured|resolved|sourced|injected|retrieved|pulled|kept|held|saved|defined|set|provided)_(?:from|in|by|via|at|into|on)_/i;
// Private key blocks: PEM, PGP and PuTTY, each with its own first and last line. pemSpans below gives, for each kind, the
// same matches as the one-piece pattern, here the PEM one:
// /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----(?:[\s\S]*?-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----)?/g, but finds the
// next END line once instead of searching to the end of the text again after every BEGIN line (B3 ReDoS fix).
const CORE_KEY_BLOCKS = [
  [/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/g, /-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----/g],
  [/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY BLOCK-----/g, /-----END (?:[A-Z0-9]+ )*PRIVATE KEY BLOCK-----/g],
  [/PuTTY-User-Key-File-[0-9]/g, /Private-MAC:[ \t]*[0-9A-Fa-f]+/g],
];
const CORE_PROVIDER_TOKEN_RE = /(?<![A-Za-z0-9_])(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}|sm_[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9_-]{10,}|xapp-[A-Za-z0-9_-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[0-9A-Za-z_-]{35}|ops_[A-Za-z0-9_+/=-]{40,}|sb_secret_[A-Za-z0-9_-]{16,}|(?:pk|sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|glpat-[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{30,}|pypi-[A-Za-z0-9_-]{30,}|ntn_[A-Za-z0-9_-]{20,}|pcp_[A-Za-z0-9_-]{20,})(?![A-Za-z0-9_-])/g;
// Other services' keys, told apart by their own fixed prefix or shape, and key headers written another way. Only forms that
// ordinary writing cannot contain are listed.
// Every form in the list below holds an unbroken run at least this long; text without one is skipped, which keeps big tables fast.
const CORE_LONG_RUN_RE = /[A-Za-z0-9+/=_-]{16}/;
const CORE_VENDOR_KEY_RE = new RegExp(
  [
    String.raw`(?<![A-Za-z0-9_])(?:GOCSPX-[A-Za-z0-9_-]{20,}|ya29\.[A-Za-z0-9_-]{30,}|1//0[A-Za-z0-9_-]{40,}|sbp_[a-f0-9]{40}|secret_[A-Za-z0-9]{43}|xoxe-[A-Za-z0-9_-]{20,}|whsec_[A-Za-z0-9+/=_-]{24,})(?![A-Za-z0-9_-])`,
    String.raw`(?<![A-Za-z0-9_])(?:gsk_[A-Za-z0-9]{40,}|xai-[A-Za-z0-9]{60,}|pplx-[A-Za-z0-9]{40,}|r8_[A-Za-z0-9]{37}|re_[A-Za-z0-9]{8}_[A-Za-z0-9]{24}|SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}|dop_v1_[a-f0-9]{64}|fm2_[A-Za-z0-9+/=_-]{60,}|sntrys_[A-Za-z0-9_=-]{40,}|tskey-[a-z]{3,10}-[A-Za-z0-9_-]{20,}|lin_api_[A-Za-z0-9]{32,}|dp\.(?:st|pt|ct|sa)\.(?:[a-z0-9_-]{2,35}\.)?[A-Za-z0-9]{40,}|AGE-SECRET-KEY-1[A-Z0-9]{58}|fc-[a-f0-9]{32}|ctx7sk-[0-9a-f-]{36})(?![A-Za-z0-9_-])`,
    String.raw`(?<![A-Za-z0-9_])(?:bot)?\d{8,10}:AA[A-Za-z0-9_-]{32,35}(?![A-Za-z0-9_-])`,
    String.raw`(?<![A-Za-z0-9_-])eyJhIjoi[A-Za-z0-9_-]{60,}`,
    String.raw`(?<![A-Za-z0-9])A3-[A-Z0-9]{6}-[A-Z0-9]{6}(?:-[A-Z0-9]{5}){4}(?![A-Za-z0-9])`,
    String.raw`hooks\.slack\.com/services/T[A-Z0-9]{6,}/B[A-Z0-9]{6,}/[A-Za-z0-9]{18,}`,
    String.raw`(?<![A-Za-z0-9_-])[MNO](?=[A-Za-z0-9_.-]{0,79}\d)[A-Za-z0-9_-]{22,25}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,40}(?![A-Za-z0-9_-])|discord(?:app)?\.com/api/(?:v\d{1,2}/)?webhooks/\d{16,20}/[A-Za-z0-9_-]{60,}`,
  ].join('|'),
  'g',
);
const CORE_KEY_HEADER_RE = new RegExp(
  [
    String.raw`\bAuthorization[\"']?[ \t]*[:=][ \t]*[\"']?(?:Basic|token)[ \t]+[\"']?([A-Za-z0-9._~+/=-]{16,})`,
    String.raw`\b(?:X-Auth-Key|CF-Access-Client-Secret)[\"']?[ \t]*[:=][ \t]*[\"']?([A-Za-z0-9_-]{32,})`,
    String.raw`\bAccountKey=[A-Za-z0-9+/]{40,}={0,2}`,
  ].join('|'),
  'gi',
);
const CORE_JWT_RE = /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/g;
const CORE_BEARER_RE = /\bBearer\s+([A-Za-z0-9._~+/=-]{16,})(?![A-Za-z0-9._~+/=-])/gi;
const CORE_AUTH_BEARER_RE = /\bAuthorization["']?[ \t]*[:=][ \t]*["']?Bearer[ \t]+["']?([A-Za-z0-9._~+/=-]{8,})(?![A-Za-z0-9._~+/=-])["']?/gi;
// A password inside a URL ("scheme://user:password@host"). The scheme is found by looking back from "://" (B3 ReDoS fix:
// the old single pattern re-read a long run of scheme characters from every start, which took seconds on 100 KB).
// urlPasswordMatches below gives the same matches as /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:<>"'`]*:([^\s/@<>"'`]+)@/gi.
const CORE_URL_PASSWORD_TAIL_RE = /:\/\/[^\s/@:<>"'`]*:([^\s/@<>"'`]+)@/g;
// "name = value" where the name ends in a secret word (api_key, password, token...). The name is read as one run of
// name characters and checked once (B3 ReDoS fix: the old single pattern re-read long "a-b-c-..." runs from every
// start). assignMatches below gives the same matches as the old pattern:
// /\b((?:[A-Za-z][A-Za-z0-9]*[_-])*(?:<secret word>))["']?\s*[:=]\s*(<value>)/gi
const CORE_ASSIGN_WORD_RE = /^(?:api[_-]?key|access[_-]?key[_-]?id|secret[_-]?access[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|token|password|pass[_-]?phrase|passwd|pwd|secret|client[_-]?secret|private[_-]?key)$/i;
// How every one of those words ends: one quick look that rules out ordinary words.
const CORE_ASSIGN_WORD_END_RE = /(?:key|id|token|word|phrase|wd|secret)$/i;
const CORE_ASSIGN_WORD_MAX = 17; // the longest secret word ("secret_access_key")
const CORE_ASSIGN_NAME_RUN_RE = /[A-Za-z0-9_-]+/g;
const CORE_ASSIGN_TAIL_RE = /(?:\\?["'])?\s*[:=]\s*(\\"[^"\\\n]*\\"|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\[[^\]\r\n]{1,64}\](?=[.,;:?)\]]*(?:[\s"'`<>]|$))|[^\s\u00a0\u2000-\u200a\u202f\u3000,;"'`<>]+)/y;
const CORE_PROSE_PASSWORD_RE = /\b(?:password|pass[ _-]?phrase|passwd|pwd)[ \t]+is\b(?:[ \t]*([:=])[ \t]*|[ \t]+)("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\[[^\]\r\n]{1,64}\](?=[.,;:?)\]]*(?:[\s"'`<>]|$))|(?!password\b|pass[ _-]?phrase\b|passwd\b|pwd\b)[^\s\u00a0\u2000-\u200a\u202f\u3000,;"'`<>]+)/gi;
const CORE_PASSCODE_PIN_RE = /(?<![A-Za-z0-9])(passcode|pin(?:[ \t]+(?:code|number|no\.?))?)(?:[ \t]+is\b(?:[ \t]*([:=])[ \t]*|[ \t]+)|(?:\\?["'])?[ \t]*([:=])[ \t]*|[ \t]*#[ \t]*(?:([:=])[ \t]*)?)(\\"[^"\\\n]*\\"|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\[[^\]\r\n]{1,64}\](?=[.,;:?)\]]*(?:[\s"'`<>]|$))|(?!passcode\b|pin\b)(?:\d+(?=[ \t]*\}(?:[\s,;}\]"'`<>]|$))|[^\s\u00a0\u2000-\u200a\u202f\u3000,;"'`<>]+))/gi;
const CORE_PASSCODE_PIN_PREFIX_RE = /\b(?:[A-Za-z][A-Za-z0-9]{0,31}[_-]){1,4}$/;
const CORE_CLI_SECRET_RE = /--(?:password|pass[-_]?phrase|passwd|token|api[-_]?key|access[-_]?token|auth[-_]?token|secret|client[-_]?secret|private[-_]?key)(?:\s*=\s*|\s+)("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\[[^\]\r\n]{1,64}\](?=[.,;:?)\]]*(?:[\s"'`<>]|$))|[^\s\u00a0\u2000-\u200a\u202f\u3000,;"'`<>]+)/gi;
// Common English predicate words that follow "password is ..." in ordinary prose without disclosing a secret.
const CORE_PROSE_NOT_SECRET_RE = /^(?:required|optional|mandatory|incorrect|correct|invalid|valid|expired|expiring|missing|empty|blank|hidden|masked|redacted|encrypted|decrypted|hashed|salted|stored|saved|cached|loaded|changed|unchanged|updated|rotated|reset|deleted|removed|cleared|created|checked|verified|validated|accepted|rejected|blocked|allowed|disabled|enabled|locked|unlocked|active|inactive|forgotten|compromised|deprecated|supported|unsupported|configured|unconfigured|generated|protected|unprotected|provided|supplied|specified|expected|received|returned|selected|attached|included|excluded|replaced|restored|remembered|recognized|recognised|documented|restricted|recommended|established|maintained|accessible|acceptable|available|unavailable|different|identical|forbidden|permitted|submitted|confirmed|completed|cancelled|canceled|processed|displayed|preserved|overridden|inherited|associated|registered|provisioned|authorized|authorised|authenticated|automatically|currently|previously|temporary|permanent|sensitive|confidential|plaintext|cleartext|something|everything|anything|nothing|neither|another|already|default|present|visible|readable|writable|undefined|unknown|hardcoded|working|failing|running|waiting|loading|pending|passing|testing|checking|matching|blocking|masking|sending|storing|reading|writing|leaking|sharing|keeping|holding|setting|getting|broken|failed|leaked|copied|pasted|public|private|static|manual|normal|simple|unique|custom|global|remote|secure|unsafe|strong|medium|always|before|behind|within|inside|without|through|between|against|because|instead|needed|wanted|shared|synced|logged|passed|1password|case-sensitive|read-only|one-time|non-empty|auto-generated|user-defined|pre-shared|hard-coded|two-factor|multi-factor|client-side|server-side|short-lived|long-lived|single-use|self-service|well-formed|\d+-(?:bit|char|character|digit|word|byte|day|hour|min|minute|month|year)s?)$/i;
// Hyphenated descriptions ("user-supplied", "bcrypt-hashed", "operator-only"): a known describing word on each side.
// Read only in an unquoted "password is ..." sentence, never after ":" or "=". Any other hyphenated value is a secret.
const CORE_PROSE_COMPOUND_RE = /^(?:user|client|server|system|admin|operator|owner|developer|vendor|customer|tenant|staff|team|host|app|application|service|platform|machine|browser|device|account|environment|session|project|site|vault|keychain|auto|automatically|randomly|pre|well|self|securely|externally|internally|centrally|manually|previously|properly|poorly|non|bcrypt|scrypt|argon2(?:id|i|d)?|pbkdf2|sha-?\d{1,3}|md5)-(?:hashed|salted|encrypted|protected|generated|supplied|provided|defined|specified|configured|managed|controlled|stored|rotated|issued|assigned|chosen|created|derived|dependent|specific|only)$/;
// Cursor and page tokens are not secrets.
const CORE_NOT_SECRET_NAME_RE = /(?:^|[_-])(?:page|next|prev|previous|cursor|continuation|sync|resume|csrf|xsrf|max|min|num|count)[_-]?token$/i;
const CORE_CARD_RE = /(?<![\w.-])(?:(?:4\d{3}|5[1-5]\d{2}|2[2-7]\d{2}|6011)(?:[ -]?\d{4}){3}|3[47]\d{2}[ -]?\d{6}[ -]?\d{5})(?![\w-]|\.\d)/g;
const CORE_BSB_RE = /\bBSB\s*(?:(?:no\.?|number|#)\s*)?(?:[:#-]\s*)?\d{3}[- ]?\d{3}\b/gi;
const CORE_ACCOUNT_RE = /\b(?:bank\s+)?(?:account|acct|a\/c)\s*(?:no\.?|num(?:ber)?|#)\s*(?:[:#-]\s*)?\d(?:[ -]?\d){5,11}\b/gi;
const CORE_IBAN_RE = /\bIBAN\s*(?:[:#-]\s*)?[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){2,7}(?:\s?[A-Z0-9]{1,4})?\b/gi;
const CORE_TFN_RE = /\b(?:TFN|tax\s+file\s+(?:no\.?|num(?:ber)?|#))\s*(?:is\s+)?(?:[:#-]\s*)?\d{3}[ -]?\d{3}[ -]?\d{2,3}\b/gi;
const CORE_MEDICARE_RE = /\bmedicare(?:\s*(?:card|no\.?|num(?:ber)?|#|id))*\s*(?:is\s+)?(?:[:#-]\s*)?[2-6]\d{3}[ -]?\d{5}[ -]?\d(?:[ /-]?\d)?\b/gi;
// The same two numbers as a JSON key and value (`"tfn":"..."`, `"medicareNumber": 2...`), plain or escaped. Whole keys
// only, so ids, counts and item codes under other names (`medicare_item`, `tfn_valid`) pass. The key's two quotes must
// be the same kind, and both plain or both escaped: in `"note \"tfn":` the first belongs to another key's text. A list is taken whole
// when any item is such a number, so masking it leaves nothing behind.
const CORE_TFN_JSON_RE = /(?:(?<=")(?<!\\")(?:tfn|tax[ _-]?file[ _-]?(?:number|num|no))"|(?<=')(?<!\\')(?:tfn|tax[ _-]?file[ _-]?(?:number|num|no))'|(?<=\\")(?:tfn|tax[ _-]?file[ _-]?(?:number|num|no))\\"|(?<=\\')(?:tfn|tax[ _-]?file[ _-]?(?:number|num|no))\\')\s*:\s*(?:\\?["'][\s\u00a0]*)?\d{3}[ -]?\d{3}[ -]?\d{2,3}(?![\dA-Za-z.-])/gi;
const CORE_MEDICARE_JSON_RE = /(?:(?<=")(?<!\\")medicare(?:[ _-]?card)?(?:[ _-]?(?:number|num|no|id))?"|(?<=')(?<!\\')medicare(?:[ _-]?card)?(?:[ _-]?(?:number|num|no|id))?'|(?<=\\")medicare(?:[ _-]?card)?(?:[ _-]?(?:number|num|no|id))?\\"|(?<=\\')medicare(?:[ _-]?card)?(?:[ _-]?(?:number|num|no|id))?\\')\s*:\s*(?:\\?["'][\s\u00a0]*)?[2-6]\d{3}[ -]?\d{5}[ -]?\d(?:[ /-]?\d)?(?![\dA-Za-z.-])/gi;
const CORE_TFN_JSON_LIST_RE = /(?:(?<=")(?<!\\")(?:tfn|tax[ _-]?file[ _-]?(?:number|num|no))"|(?<=')(?<!\\')(?:tfn|tax[ _-]?file[ _-]?(?:number|num|no))'|(?<=\\")(?:tfn|tax[ _-]?file[ _-]?(?:number|num|no))\\"|(?<=\\')(?:tfn|tax[ _-]?file[ _-]?(?:number|num|no))\\')\s*:\s*\[/gi;
const CORE_MEDICARE_JSON_LIST_RE = /(?:(?<=")(?<!\\")medicare(?:[ _-]?card)?(?:[ _-]?(?:number|num|no|id))?"|(?<=')(?<!\\')medicare(?:[ _-]?card)?(?:[ _-]?(?:number|num|no|id))?'|(?<=\\")medicare(?:[ _-]?card)?(?:[ _-]?(?:number|num|no|id))?\\"|(?<=\\')medicare(?:[ _-]?card)?(?:[ _-]?(?:number|num|no|id))?\\')\s*:\s*\[/gi;
const CORE_TFN_ITEM_RE = /[\[,]\s*(?:\\?["'][\s\u00a0]*)?\d{3}[ -]?\d{3}[ -]?\d{2,3}(?![\dA-Za-z.-])/i;
const CORE_MEDICARE_ITEM_RE = /[\[,]\s*(?:\\?["'][\s\u00a0]*)?[2-6]\d{3}[ -]?\d{5}[ -]?\d(?:[ /-]?\d)?(?![\dA-Za-z.-])/i;
const CORE_PASSPORT_RE = /\bpassport(?:\s*(?:no\.?|num(?:ber)?|#|id))*\s*(?:is\s+)?(?:[:#-]\s*)?[A-Z]{1,2}\d{6,8}\b/gi;

function unquote(raw) {
  return (raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")) ? raw.slice(1, -1) : raw;
}

// A secret-store reference ("op://Vault/Item/field", "HermesSecrets/EDGE_HUB_KEY": a path ending in an UPPER_SNAKE
// name) says where a secret lives; it is not the secret.
const CORE_STORE_REF_RE = /^(?:op:\/\/.+|[A-Za-z][\w.-]*(?:\/[A-Za-z][\w.-]*)*\/[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)$/;
function isSecretValue(val, minLen) {
  return val.length >= minLen && !CORE_PLACEHOLDER_RE.test(val) && !CORE_REFERENCE_VALUE_RE.test(val) && !CORE_STORE_REF_RE.test(val);
}

// A value inside escaped JSON text (\"Value\") is read as the plain quoted value ("Value").
function unescapeJsonQuoted(raw) {
  return raw.startsWith('\\"') ? `"${raw.slice(2, -2)}"` : raw;
}

// "Authorization: basic responsibilities are" is a sentence: a real value there has a digit or mixed capitals.
function isKeyHeaderValue(m) {
  if (m[1]) return isSecretValue(m[1], 16) && (/[0-9]/.test(m[1]) || (/[a-z]/.test(m[1]) && /[A-Z]/.test(m[1])));
  return !m[2] || isSecretValue(m[2], 32);
}

function stripTrailingProsePunct(val, quoted) {
  if (quoted || CORE_PLACEHOLDER_RE.exec(val)) return val;
  let clean = val.replace(/[.,;:?]+$/, '');
  if (clean.startsWith('(') && clean.endsWith(')')) clean = clean.slice(1, -1);
  else if (!clean.includes('(')) clean = clean.replace(/\)+$/, '');
  return clean;
}

function isProsePasswordValue(hasDelim, rawVal) {
  const quoted = (rawVal.startsWith('"') && rawVal.endsWith('"')) || (rawVal.startsWith("'") && rawVal.endsWith("'"));
  const clean = stripTrailingProsePunct(unquote(rawVal), quoted);
  if (!isSecretValue(clean, 6) || CORE_PROSE_NOT_SECRET_RE.exec(clean)) return false;
  if (hasDelim || quoted) return true;
  if (CORE_PROSE_COMPOUND_RE.test(clean)) return false;
  return /[^A-Za-z]/.test(clean) || /[a-z][A-Z]/.test(clean);
}

function isPasscodePinValue(label, hasDelim, rawVal) {
  const quoted = (rawVal.startsWith('"') && rawVal.endsWith('"')) || (rawVal.startsWith("'") && rawVal.endsWith("'"));
  const clean = stripTrailingProsePunct(unquote(rawVal), quoted);
  if (!isSecretValue(clean, 4)) return false;
  if (/^(?:\d{4,}|\d{3,4}-\d{3,4})$/.test(clean)) return true;
  if (label.toLowerCase() === 'passcode') return isProsePasswordValue(hasDelim, rawVal);
  return false;
}

function luhnOk(digits) {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    dbl = !dbl;
  }
  return digits.length >= 13 && sum % 10 === 0;
}

function matchAllSpans(re, text, keep = () => true) {
  const out = [];
  re.lastIndex = 0;
  for (const m of text.matchAll(re)) if (keep(m)) out.push([m.index, m.index + m[0].length]);
  return out;
}

// Where a JSON list ends: at its own closing bracket, past any nested list or object, reading only outside a quoted string. A string closes at the same kind of
// quote at the same level of escaping. One with no end (a stray apostrophe in prose), or a very long one, is not
// treated as a string, so the list then ends at the first bracket or brace of any kind.
const CORE_LIST_TOKEN_RE = /(\\*)(["'])|[\[\]{}]/g;
const CORE_LIST_STRING_MAX = 10000;
function jsonListEnd(text, from) {
  const re = new RegExp(CORE_LIST_TOKEN_RE);
  let quote = '';
  let level = 0;
  let opened = 0;
  let firstBracket = -1;
  let depth = 0;
  re.lastIndex = from;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    if (quote && m.index - opened > CORE_LIST_STRING_MAX) break;
    if (!m[2]) {
      if (quote) {
        if (firstBracket < 0) firstBracket = m.index;
      } else if (m[0] === '[' || m[0] === '{') {
        depth += 1;
      } else if (depth) {
        depth -= 1;
      } else {
        return m.index;
      }
    } else if (!quote) {
      quote = m[2];
      level = m[1].length;
      opened = m.index;
      firstBracket = -1;
    } else if (m[2] === quote && m[1].length % (2 * (level + 1)) === level) {
      quote = '';
    }
  }
  return quote && firstBracket >= 0 ? firstBracket : text.length;
}

function jsonListSpans(keyRe, itemRe, text) {
  const out = [];
  const re = new RegExp(keyRe);
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    const end = jsonListEnd(text, re.lastIndex);
    if (itemRe.test(text.slice(re.lastIndex - 1, end))) out.push([m.index, end]);
    re.lastIndex = end;
  }
  return out;
}

// Every pattern below needs one of these words, so text without them is not searched.
const CORE_TFN_WORD_RE = /tfn|tax/i;
const CORE_MEDICARE_WORD_RE = /medicare/i;

const isAsciiLetter = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isAsciiDigit = (c) => c >= 48 && c <= 57;
// A regex word character (\w without the u flag), for the \b checks the old patterns made.
const isWordCode = (c) => isAsciiLetter(c) || isAsciiDigit(c) || c === 95;
const isWordBoundaryBefore = (text, i) => i === 0 || !isWordCode(text.charCodeAt(i - 1));

// Same matches as the old URL-password pattern: for each "://user:password@" tail, the scheme starts at the first
// letter of the scheme-character run before "://" that has a word boundary before it.
function urlPasswordMatches(text) {
  const out = [];
  let floor = 0;
  const re = CORE_URL_PASSWORD_TAIL_RE;
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    const k = m.index;
    let r = k;
    while (r > floor) {
      const c = text.charCodeAt(r - 1);
      if (isAsciiLetter(c) || isAsciiDigit(c) || c === 43 || c === 46 || c === 45) r -= 1; // letters, digits, + . -
      else break;
    }
    let p = -1;
    for (let i = r; i < k; i += 1) {
      if (isAsciiLetter(text.charCodeAt(i)) && isWordBoundaryBefore(text, i)) { p = i; break; }
    }
    if (p < 0) { re.lastIndex = k + 1; continue; }
    const end = k + m[0].length;
    out.push({ index: p, 0: text.slice(p, end), 1: m[1] });
    floor = end;
  }
  return out;
}

// Same matches as the old "name = value" pattern. The name must end at the end of its run of name characters (only a
// quote, space, ":" or "=" may follow it), so each run is checked once: the secret word must end the run, and the name
// starts at the first letter with a word boundary before it from which "letter, letters-or-digits, _ or -" segments
// lead up to the secret word.
function assignMatches(text) {
  const out = [];
  const runRe = CORE_ASSIGN_NAME_RUN_RE;
  runRe.lastIndex = 0;
  let run;
  while ((run = runRe.exec(text)) !== null) {
    const r = run.index;
    const e = r + run[0].length;
    if (!CORE_ASSIGN_WORD_END_RE.test(text.slice(Math.max(r, e - CORE_ASSIGN_WORD_MAX), e))) continue;
    // Where the secret word could start (it must end the run).
    const wordStarts = [];
    for (let q = Math.max(r, e - CORE_ASSIGN_WORD_MAX); q < e; q += 1) {
      if (CORE_ASSIGN_WORD_RE.test(text.slice(q, e))) wordStarts.push(q);
    }
    if (!wordStarts.length) continue;
    const tailRe = CORE_ASSIGN_TAIL_RE;
    tailRe.lastIndex = e;
    const tail = tailRe.exec(text);
    if (!tail) continue;
    // For each word start q, segments can run back to just after the last "_" or "-" (before q - 1) that is not
    // followed by a letter.
    const reach = wordStarts.map((q) => {
      const sepBefore = q > r && (text[q - 1] === '_' || text[q - 1] === '-');
      let lastBad = r - 1;
      if (sepBefore) {
        for (let i = q - 2; i >= r; i -= 1) {
          const c = text[i];
          if ((c === '_' || c === '-') && !isAsciiLetter(text.charCodeAt(i + 1))) { lastBad = i; break; }
        }
      }
      return { q, sepBefore, lastBad };
    });
    let p = -1;
    for (let i = r; i < e && p < 0; i += 1) {
      if (!isAsciiLetter(text.charCodeAt(i)) || !isWordBoundaryBefore(text, i)) continue;
      if (reach.some(({ q, sepBefore, lastBad }) => i === q || (i < q && sepBefore && i > lastBad))) p = i;
    }
    if (p < 0) continue;
    const end = e + tail[0].length;
    out.push({ index: p, 0: text.slice(p, end), 1: text.slice(p, e), 2: tail[1] });
    runRe.lastIndex = end;
  }
  return out;
}

function pemSpans(text, [begin, endRe]) {
  const out = [];
  let searchedFrom = -1;
  let nextEnd = null; // the first END line at or after searchedFrom, or null when there is none
  begin.lastIndex = 0;
  let m;
  while ((m = begin.exec(text)) !== null) {
    const bodyStart = m.index + m[0].length;
    if (searchedFrom < 0 || bodyStart < searchedFrom || (nextEnd && nextEnd.index < bodyStart)) {
      endRe.lastIndex = bodyStart;
      const e = endRe.exec(text);
      nextEnd = e ? { index: e.index, length: e[0].length } : null;
      searchedFrom = bodyStart;
    }
    const end = nextEnd ? nextEnd.index + nextEnd.length : bodyStart;
    out.push([m.index, end]);
    begin.lastIndex = end;
  }
  return out;
}

function matchSpans(matches, keep) {
  const out = [];
  for (const m of matches) if (keep(m)) out.push([m.index, m.index + m[0].length]);
  return out;
}

function passcodePinSpans(text) {
  const out = [];
  CORE_PASSCODE_PIN_RE.lastIndex = 0;
  for (const m of text.matchAll(CORE_PASSCODE_PIN_RE)) {
    // A value inside escaped JSON text (\"4821\") is read as the plain quoted value ("4821").
    const rawVal = m[5].startsWith('\\"') ? `"${m[5].slice(2, -2)}"` : m[5];
    if (!isPasscodePinValue(m[1], Boolean(m[2] || m[3] || m[4]), rawVal)) continue;
    let start = m.index;
    if (start > 0 && (text[start - 1] === '_' || text[start - 1] === '-')) {
      const windowStart = Math.max(0, start - 132);
      const pm = CORE_PASSCODE_PIN_PREFIX_RE.exec(text.slice(windowStart, start));
      if (pm) start = windowStart + pm.index;
    }
    out.push([start, m.index + m[0].length]);
  }
  return out;
}

/** Spans of core (non-patient) content: { reason: [[start, end], ...] }. Patient names and numbers are handled by the tiers. */
// Formatting hides a label or value from the patterns: "**password:** x", "`api_key`: `x`", "F12**345**67". These read the
// text as it looks once shown: paired *, _, ~~ and || marks, backticks, inline web tags and [text](url) links are taken out.
// A mark counts only where it would format (snake_case, *.py and 2 * 3 stay). One pass, so long runs stay quick.
// Mirrors _unformatted() in patient_filter.py.
const FMT_GATE_RE = /[*`~<]|(?<![A-Za-z0-9])_|\]\(|\|\|/;
const FMT_LINK_RE = /\[([^\[\]\n]{1,300})\]\([^() \t\r\n]{0,500}(?:[ \t]"[^"\n]{0,200}")?\)/g;
const FMT_TOKEN_RE = new RegExp(
  '\\n[ \\t\\r]*\\n' + // a mark is not paired across a blank line
    '|(?<==)`[a-z][a-z0-9_.-]{0,60} [^`\\n]{0,200}`' + // a shell command (X=`tool args`) is not a value
    '|```+[a-z]{1,12}(?=[ \\t]*\\r?\\n)|`+|\\*+|_+|~+|\\|\\|+' +
    '|</?(?:a|abbr|b|big|code|del|em|font|i|ins|kbd|mark|pre|s|small|span|strike|strong|sub|sup|tg-spoiler|tt|u)(?![A-Za-z0-9])[^<>]{0,300}>',
  'gi',
);
const isFmtSpace = (ch) => ch === undefined || ' \t\r\n\f\v\u00a0'.includes(ch);
const isFmtWord = (ch) => ch !== undefined && /[A-Za-z0-9]/.test(ch);

/** { text without its formatting marks, map: index of each kept character }, or null when there is nothing to take out. */
function unformatted(text) {
  if (!FMT_GATE_RE.test(text)) return null;
  const gone = new Uint8Array(text.length);
  let any = false;
  const drop = (from, to) => { gone.fill(1, from, to); any = true; };
  for (const m of text.matchAll(FMT_LINK_RE)) {
    drop(m.index, m.index + 1);
    drop(m.index + 1 + m[1].length, m.index + m[0].length);
  }
  const opened = { '*': [], _: [], '~': [], '|': [] };
  // Text cut off or still arriving: a mark that opens a word is formatting before its partner is there.
  const dropUnclosed = () => {
    for (const [mark, waiting] of Object.entries(opened)) {
      for (const [start, end] of waiting) if (!isFmtWord(text[start - 1]) && !(mark === '_' && isFmtWord(text[end]))) drop(start, end);
      waiting.length = 0;
    }
  };
  for (const m of text.matchAll(FMT_TOKEN_RE)) {
    let start = m.index;
    const end = start + m[0].length;
    const mark = text[start];
    if (gone[start]) continue;
    if (mark === '\n') {
      dropUnclosed();
      continue;
    }
    if (mark === '<' || (mark === '`' && /^`+$/.test(m[0]))) {
      drop(start, end);
      continue;
    }
    if (mark === '`' && text[end - 1] !== '`') { // the word after an opening fence names its language
      const opensLine = /^[ \t>-]*$/.test(text.slice(start ? text.lastIndexOf('\n', start - 1) + 1 : 0, start));
      if (opensLine) drop(start, end);
      else drop(start, start + /^`+/.exec(m[0])[0].length);
      continue;
    }
    if (mark === '`' || end - start > 3 || (mark === '~' && end - start > 2) || (mark === '|' && end - start !== 2)) continue;
    const before = text[start - 1];
    const after = text[end];
    let opens = !isFmtSpace(after);
    let closes = !isFmtSpace(before);
    if (mark === '_') {
      opens = opens && !isFmtWord(before);
      closes = closes && !isFmtWord(after);
    }
    const waiting = opened[mark];
    while (closes && waiting.length && start < end) {
      const last = waiting[waiting.length - 1];
      const size = Math.min(end - start, last[1] - last[0]);
      drop(last[1] - size, last[1]);
      drop(start, start + size);
      start += size;
      last[1] -= size;
      if (last[0] === last[1]) waiting.pop();
    }
    if (opens && start < end) waiting.push([start, end]);
  }
  dropUnclosed();
  if (!any) return null;
  const map = new Uint32Array(text.length);
  const parts = [];
  let kept = 0;
  let from = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (!gone[i]) { map[kept++] = i; continue; }
    if (from < i) parts.push(text.slice(from, i));
    from = i + 1;
  }
  parts.push(text.slice(from));
  return { text: parts.join(''), map: map.subarray(0, kept) };
}

// `token=${name}` inside code marks is a template, not a value.
const FMT_TEMPLATE_RE = /[:=][ \t]*(`?)[^ \t\r\n`]*\$\{[A-Za-z_][A-Za-z0-9_.]*\}[^ \t\r\n`]*`/g;
const isTemplate = (text, [start, end]) => [...text.slice(start, end + 40).matchAll(FMT_TEMPLATE_RE)].some((m) => m[1] || m[0].startsWith('${', 1));

const FIXED_FORM_REASONS = new Set([CORE_REASONS.card, CORE_REASONS.tfn, CORE_REASONS.medicare]);

/** Spans of core (non-patient) content by reason, in the text as typed and as it looks without its formatting. */
function typedCoreSpans(text, knownOnly = false) {
  const out = {};
  if (typeof text !== 'string' || !text) return out;
  const add = (reason, spans) => { if (spans.length) pushAll((out[reason] ??= []), spans); };
  add(CORE_REASONS.secret, [
    ...(knownOnly ? CORE_KEY_BLOCKS.slice(0, 1) : CORE_KEY_BLOCKS).flatMap((kind) => pemSpans(text, kind)),
    ...matchAllSpans(CORE_PROVIDER_TOKEN_RE, text),
    ...(knownOnly || !CORE_LONG_RUN_RE.test(text) ? [] : matchAllSpans(CORE_VENDOR_KEY_RE, text)),
    ...(knownOnly ? [] : matchAllSpans(CORE_KEY_HEADER_RE, text, isKeyHeaderValue)),
    ...matchAllSpans(CORE_JWT_RE, text),
    ...matchAllSpans(CORE_BEARER_RE, text, m => isSecretValue(m[1], 16)),
    ...matchAllSpans(CORE_AUTH_BEARER_RE, text, m => isSecretValue(m[1], 8)),
    ...matchSpans(urlPasswordMatches(text), m => isSecretValue(m[1], 3)),
    ...matchSpans(assignMatches(text), m => !CORE_NOT_SECRET_NAME_RE.test(m[1]) && isSecretValue(unquote(unescapeJsonQuoted(m[2])), 8)),
    ...matchAllSpans(CORE_PROSE_PASSWORD_RE, text, m => isProsePasswordValue(Boolean(m[1]), m[2])),
    ...passcodePinSpans(text),
    ...matchAllSpans(CORE_CLI_SECRET_RE, text, m => { const v = unquote(m[1]); return !v.startsWith('-') && isSecretValue(v, 6); }),
  ]);
  add(CORE_REASONS.card, matchAllSpans(CORE_CARD_RE, text, m => luhnOk(m[0].replace(/\D/g, ''))));
  add(CORE_REASONS.bank, [...matchAllSpans(CORE_BSB_RE, text), ...matchAllSpans(CORE_ACCOUNT_RE, text), ...matchAllSpans(CORE_IBAN_RE, text)]);
  if (CORE_TFN_WORD_RE.test(text)) {
    add(CORE_REASONS.tfn, [...matchAllSpans(CORE_TFN_RE, text), ...matchAllSpans(CORE_TFN_JSON_RE, text),
      ...jsonListSpans(CORE_TFN_JSON_LIST_RE, CORE_TFN_ITEM_RE, text)]);
  }
  if (CORE_MEDICARE_WORD_RE.test(text)) {
    add(CORE_REASONS.medicare, [...matchAllSpans(CORE_MEDICARE_RE, text), ...matchAllSpans(CORE_MEDICARE_JSON_RE, text),
      ...jsonListSpans(CORE_MEDICARE_JSON_LIST_RE, CORE_MEDICARE_ITEM_RE, text)]);
  }
  add(CORE_REASONS.passport, matchAllSpans(CORE_PASSPORT_RE, text));
  return out;
}

// A number straight after an identifier that is really a dose ("MRN 1234567 5 mg") is cut from the masked part, as
// long as at least five digits of the identifier stay masked. It changes only what is masked, never whether text is blocked.
const DOSE_AFTER_RE = /^(?:[ ,]000)?(?:[.,]\d+)?[ \t\u00a0]*(?:mg|mcg|micrograms?|[\u00b5\u03bc]g|ug|nanograms?|ng|k?g|grams?|ml|mmol|mega[ ]?units?|million|units?|iu|x[ ]?\d+(?:\.\d+)?[ ]?m?c?g)(?![A-Za-z])/i;
const DOSE_TAIL_RE = /[ \t\u00a0]+(?:[-\u2013][ \t\u00a0]+)?\d{1,4}(?:[ ,]000)?$/;
// "123456 7 500 units" could be 7 500 units or the end of the number and 500 units. Mask it all, so that
// part of a figure never stands as if it were the dose.
const UNITS_REST_RE = /^[ ,\u00a0]\d{3}[ \t\u00a0]*(?:units?|iu)(?![A-Za-z])/i;
const UNCLEAR_TAIL_RE = /(?:^|\D)\d{1,3}[ \t\u00a0]+(?!000)\d{3}$/;
// What the filter could still leave was part of a dose: "MRN 1234567 5-10 mg" lost only the "5", and "-10 mg" stood as if it
// were the dose. The last figure of a masked part may belong to a dose once five digits stand before it. If the text then
// carries that figure on (2.5, 1/2, 5-10 mg, 5 to 10 mg), nobody can say where the number ends, so the whole dose is masked.
const CUT_WS = '(?:[ \\t\\r\\n\\u00a0\\u2000-\\u200d\\u202f\\u2060\\u3000\\ufeff]|&nbsp;){0,4}';
const CUT_UNIT = '(?:(?:m?c?gs?|kgs?|[\\u00b5\\u03bc\\u039c]gs?|ug|ng|(?:micro|milli|nano)?grams?|m?ls?|m?mol|mega ?units?|million|units?|iu|tab(?:let)?s?|cap(?:sule)?s?|puffs?|drops?|sprays?|patch(?:es)?|amp(?:oule)?s?|vials?|sachets?|doses?)(?![A-Za-z])|%)';
const CUT_ONE_WORD = '(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|half|quarter)(?![A-Za-z])';
// A figure in words is taken to its end: "twenty five", "one hundred and twenty".
const CUT_MORE_WORDS = `(?:(?:[ \\t\\u00a0-]{1,3}(?:and[ \\t\\u00a0]{1,3})?)${CUT_ONE_WORD})*`;
const CUT_WORD = `(?:${CUT_ONE_WORD}${CUT_MORE_WORDS})`;
const CUT_BRACKET = `[([{]${CUT_WS}(?:(?:max(?:imum)?\\.?|up|to|or)(?![A-Za-z])${CUT_WS}){0,2}(?:\\d+(?:[.,/]\\d+)?|${CUT_WORD})(?:${CUT_WS}(?:[-\\u2013]|to)${CUT_WS}\\d+(?:[.,/]\\d+)?)?(?:${CUT_WS}${CUT_UNIT})?${CUT_WS}[)\\]}]`;
const CUT_RATIO = `(?:${CUT_WS}(?::|in)${CUT_WS}\\d{1,3}[ ,]?000(?!\\d)(?:${CUT_WS}\\d+(?:[.,]\\d+)?(?=${CUT_WS}(?:[-\\u2013]|to|or|${CUT_UNIT})))?)`;
const CUT_REST = `(?:${CUT_RATIO}|[ ,'\\u2019\\u00a0]\\d{3}(?!\\d)|[|^]\\d+|[\\u00b2\\u00b3\\u00b9\\u2070-\\u2079]+|${CUT_WS}(?:hundred|thousand|million)(?![A-Za-z])${CUT_MORE_WORDS}|${CUT_WS}${CUT_BRACKET}|[ \\u00a0]?[.,/:\\u00b7\\u2044]\\d+|${CUT_WS}(?:[\\u00bc-\\u00be\\u2150-\\u215e]|\\d+[/\\u2044]\\d+|&frac(?:12|14|34);))*`;
const CUT_FIGURE = '(?:\\d+|[.,\\u00b7]\\d+|[\\u00bc-\\u00be\\u2150-\\u215e]|' + CUT_WORD + ')';
const CUT_JOIN = `(?:(?:[-/+&~>x*._\\u00b1\\u00d7\\u2010-\\u2015\\u2026\\u2192\\u2212\\u2044]{1,3}|&(?:[nm]dash|rarr|amp|#821[12]|#x201[34]);|(?:,${CUT_WS})?(?:(?:to|or|and|vs|versus|then|up|down|by|of|plus|until|till|through|going|point|dot|decimal|possibly|maybe|perhaps|even|about|around|approx(?:imately)?|a(?=${CUT_WS}(?:max|half|quarter))|max(?:imum)?|increas(?:e|ed|ing)|reduc(?:e|ed|ing)|decreas(?:e|ed|ing)|titrat(?:e|ed|ing))(?![A-Za-z])${CUT_WS}){1,5}|[,;](?=${CUT_WS}${CUT_FIGURE}${CUT_REST}${CUT_WS}(?:[-,;/x+\\u00d7\\u2013]|to|or|and|then|${CUT_UNIT})))${CUT_WS}){1,3}`;
const CUT_DOSE_RE = new RegExp(`^\\d*${CUT_REST}(?:(?:${CUT_WS}${CUT_UNIT})?${CUT_WS}${CUT_JOIN}${CUT_FIGURE}${CUT_REST})*`, 'i');
const CUT_GROUP_RE = /^[ ,\u00a0](?!000)\d{3}(?!\d)/;
const CUT_UNIT_RE = new RegExp(`^${CUT_WS}${CUT_UNIT}(?: ?/ ?(?:\\d{1,3} ?)?(?:kgs?|m2|m\\u00b2|ml|l|h|hr|hour|day|d|min|dose|tab)(?![A-Za-z0-9])){0,2}`, 'i');
// "MRN 123 456 7, 10 mg" and "| 123 456 7|10 mg": here the last figure is the end of the number, and the dose stands apart.
const APART_RE = new RegExp(`^(?:${CUT_WS};|\\||${CUT_WS},(?=[ \\t\\r\\n\\u00a0])${CUT_WS}\\d+(?:[.,]\\d+)?${CUT_WS}${CUT_UNIT})`, 'i');
const LAST_FIGURE_RE = /(?:^|\D)(\d+)$/;
function pastCutDose(text, start, end, taken = 0, size = 120) {
  const value = text.slice(start, end);
  const last = LAST_FIGURE_RE.exec(value);
  if (!last) return end;
  const from = end + taken; // taken: a part of the dose that is masked already
  const after = text.slice(from, from + size);
  const before = value.slice(0, value.length - last[1].length).replace(/\D/g, '').length;
  const whole = before < 5;
  // "123456 78 500 mg": more likely two groups of the number and then the dose.
  if (!taken && CUT_GROUP_RE.test(after) && last[1].length > 1 && (before < 7 || last[1].length > 3)) return end;
  if (before < 7 && APART_RE.test(after) && !/\d{5}\D*$/.test(value.slice(0, value.length - last[1].length))) return from;
  // The figure is needed for the number itself, so it is no dose. Only "1234567.5 mg" is still unclear.
  const cut = whole ? (/^[.\u00b7]\d+/.exec(after)?.[0] ?? '') : CUT_DOSE_RE.exec(after)[0];
  if (!cut) return from;
  const unit = CUT_UNIT_RE.exec(after.slice(cut.length));
  // Near the end of the part looked at, read on: a figure must not be cut in half there.
  if (cut.length + (unit?.[0].length ?? 0) > size - 60 && from + size < text.length) return pastCutDose(text, start, end, taken, size * 4);
  return whole && !unit ? from : from + cut.length + (unit ? unit[0].length : 0);
}
// cutDoses leaves part of a dose as before 23 Dec 2026, so that what was refused then is still refused.
// Without its formatting a number runs straight into the dose after it ("F12345_67, **5 mg**", "**MRN:** 1234 5-10 mg",
// "**MRN:** 123456 3 times daily"). A span found only there stops before the first figure after a gap that can start a dose,
// range, fraction, rate, frequency or duration. When that is unclear the figure stays readable, never half of it.
const SHOWN_AT = '(?<![0-9A-Za-z])(?<![0-9][.,/:\\u00b7])(?=[0-9.\\u00b7\\u00bc-\\u00be\\u2150-\\u215e])';
// A unit stands on the same line as its figure, and a word with a colon is the next label: "**MRN:** 765 4321", then "**Dose:** 5 mg".
const SHOWN_NO_LABEL = '(?![*_`~| \\t\\u00a0]*(?:(?:dose|total)[*_`~| \\t\\u00a0]*)?:)';
const SHOWN_WS = CUT_WS.replace('\\r\\n', '');
// The unit may wrap to the next line ("7654321 2.5", then "mg") only once the number before the figure is whole.
const SHOWN_WRAP = `${CUT_WS}(?:>[ \\t]*)?`;
const SHOWN_UNIT = `${CUT_UNIT}${SHOWN_NO_LABEL}`;
const SHOWN_FIGURES = `${CUT_FIGURE}${CUT_REST}(?:(?:${CUT_WS}${CUT_UNIT})?${CUT_WS}${CUT_JOIN}${CUT_FIGURE}${CUT_REST}){0,4}`.replaceAll('\\r\\n', '');
const SHOWN_DOSE_RE = new RegExp(`${SHOWN_AT}${SHOWN_FIGURES}${SHOWN_WS}${SHOWN_UNIT}`, 'iy');
const SHOWN_TIMES_RE = new RegExp(
  `${SHOWN_AT}(?:[0-9]{1,3}[ \\u00a0]?[/\\u2044][ \\u00a0]?[0-9]{1,3}(?![0-9A-Za-z/])|(?:1[ \\u00a0]?in[ \\u00a0]?|[0-9]{1,3}:)[1-9][0-9]{0,2}(?:[ ,]?000)*(?![0-9A-Za-z])|[1-9][ \\u00a0](?:before|after|with)[ \\u00a0](?:food|meals?|breakfast|lunch|dinner|water|bed)(?![A-Za-z])|1[ \\u00a0](?:film|strip|syringe|injection|course|cycle|session|repeat)(?![A-Za-z])|[1-9][ \\u00a0]?(?:po|im|iv|sc|sl|pr|pv)[ \\u00a0](?:od|bd|tds|qid|daily|nocte|mane|prn|stat|[0-9]{1,2}[ -]?hourly)(?![A-Za-z])|[0-9]{4}[ \\u00a0]?h(?:rs?|ours?)?(?![A-Za-z])${SHOWN_NO_LABEL}|(?![0-9]{4})${SHOWN_FIGURES}${SHOWN_WS}` +
    '(?:[-\\u2010-\\u2015/][ \\u00a0]?)?(?:times?|x(?![ -]?rays?)|fold|[ap]m|\\u00b0 ?[cf]?|(?:st|nd|rd|th)|h|hrs?|hours?|hourly|hrly|d|days|daily|nights|nightly|(?:day|night|week|month)(?! ?(?:[0-9]|ward|unit|case|leave|shift|team|program))|w|wks?|weeks|weekly|fortnight(?:s|ly)?|mths?|months|monthly|yrs?|years?|yearly|min(?:ute)?s?|sec(?:ond)?s?|od|bd|bid|tds|tid|qid|qds|qhs|mane|midi|nocte|prn|stat|neb(?:ule)?s|inhalations?|pills?|lozenges?|wafers?|films|strips|suppositor(?:y|ies)|pessar(?:y|ies)|syringes|injections|courses|cycles|sessions|repeats|tsps?|tbsps?|teaspoons?|tablespoons?|lit(?:re|er)s?|l|u|cc|meq|mosm|mmhg|k?pa|bpm|k?cals?|k?j|mm|cm|per ?cent|per(?= ?(?:day|hour|hr|min|week|month|dose|kg))|an?(?= ?(?:day|night|week|month|hour))|every(?= ?(?:[0-9]|day|night|morning|evening|other|second|hour|week|month))|each(?= ?(?:day|night|morning|evening))|(?:once|twice)(?= ?(?:a|per|daily|weekly|monthly|nightly)(?![A-Za-z]))|at(?= ?(?:night|bed|bedtime)(?![A-Za-z]))|in the(?= ?(?:morning|evening|afternoon))|as(?= (?:needed|required|directed))|(?:when|if)(?= (?:needed|required))|(?:for|over)(?= [0-9]+ ?(?:h|hrs?|hours?|min(?:ute)?s?|days?|weeks?|months?)(?![A-Za-z])))(?![A-Za-z])' + `${SHOWN_NO_LABEL})`,
  'iy',
);
const SHOWN_WRAPPED_RES = [SHOWN_DOSE_RE, SHOWN_TIMES_RE].map((re) => new RegExp(re.source.replaceAll(SHOWN_WS, SHOWN_WRAP), 'iy'));
// "456 500 mg" and "4567 500 mg": groups of the number and then the dose, not one figure.
const SHOWN_GROUPS_RE = new RegExp(
  `(?:[0-9]{4,}[ ,'\\u2019\\u00a0][0-9]{3}(?![0-9])|(?![1-4][ ,'\\u2019\\u00a0][0-9](?:00|25|50|75)${SHOWN_WS}m?g)[0-9]{1,3}[ ,'\\u2019\\u00a0](?!000)[0-9]{3}(?![0-9])` +
    `${SHOWN_WS}(?:m?c?gs?|[\\u00b5\\u03bc]g|ug|ng|m?ls?|tab(?:let)?s?|cap(?:sule)?s?|%)(?![A-Za-z])${SHOWN_NO_LABEL})`,
  'iy',
);
// What stands between the figure and the next one. "456, 5 mg", "456. 5 mg" and "67 - 5 mg" are the end of the number and
// then the dose; "5-10 mg", "5, 10 or 15 mg", "5 to 10 mg" and "2 x 500 mg" are doses.
const SHOWN_NEXT_RE = /([0-9]+(?:[ ,][0-9]{3}(?![0-9]))*(?:\.[0-9]+)?)([ \t\r\n\u00a0]*(?:[,;]|[-/+&~>x*._:=|\u00b1\u00b7\u00d7\u2010-\u2015\u2026\u2192\u2212\u2044]{1,3}|&[a-z0-9#]{2,8};|(?:[a-z]{1,12}[ \t\r\n\u00a0]+){1,4})[ \t\r\n\u00a0]*)(?:[a-z]{2,8}[ \t\u00a0]+)?([.\u00b7]?[0-9]+(?:[ ,][0-9]{3}(?![0-9]))*(?:\.[0-9]+)?)/iy;
const SHOWN_LIST_RE = /(?:[ \t\u00a0]?m?c?g)?[ \t\u00a0]*(?:,|or(?![a-z])|and(?![a-z]))[ \t\u00a0]*(?:(?:or|and)[ \t\u00a0]+)?[0-9]/iy;
const SHOWN_DOWN_RE = /^[^a-z0-9]*(?:to|down|x|reduc|decreas|titrat|[/>*\u00d7\u2192\u2044])/i;
// "456 1/2 tablet": only a single figure is the whole part of a mixed number.
const SHOWN_ZERO_RE = new RegExp(`0[0-9]{1,2}(?![0-9.,:/\\u00b7])(?!${SHOWN_WS}${SHOWN_UNIT})`, 'iy');
const SHOWN_MIXED_RE = /(?:[5-9]|[0-9]{2,})[ \t\r\n\u00a0]+(?:[0-9]+[/\u2044][0-9]|[\u00bc-\u00be\u2150-\u215e]|&frac)/y;
// A range or a daily pattern with no unit ("5-10", "1-0-1").
const SHOWN_RANGE_RE = new RegExp(`${SHOWN_AT}[0-9]{1,2}(?:(?:[-+\\u2010-\\u2015\\u2212]|[ \\u00a0]to[ \\u00a0])[0-9]{1,2}){1,3}(?![0-9A-Za-z]|[-./][0-9])`, 'iy');
// The figure after the label is itself the dose ("MRN: 1500 mg", "MRN: 10 000 units").
const SHOWN_ONLY_DOSE_RE = new RegExp(`(?:[0-9]{1,4}(?:[.,][0-9]+)?|[0-9]{1,3}(?:[ ,\\u00a0]000){1,2})${SHOWN_WS}${SHOWN_UNIT}`, 'iy');
function matchAt(re, text, at) {
  re.lastIndex = at;
  return re.exec(text);
}

const SHOWN_MORE_RE = /(?:[ ,\u00a0][0-9]{1,4})+(?![0-9A-Za-z])/y;
const shownFigure = (text) => Number(text.replace('\u00b7', '.').replace(/[ ,]/g, ''));

// Whether the figure is a group of the number, and the one after it starts the dose.
// apart: formatting already stands between a whole number and this figure, so "5 500 units" and "5 1/2 tablets" are doses.
function endsNumber(text, at, apart = false) {
  if (matchAt(SHOWN_ZERO_RE, text, at) || (!apart && (matchAt(SHOWN_GROUPS_RE, text, at) || matchAt(SHOWN_MIXED_RE, text, at)))) return true;
  const m = matchAt(SHOWN_NEXT_RE, text.slice(at, at + 160), 0);
  if (!m) return false;
  const [whole, first, gap, next] = m;
  const own = whole.slice(0, whole.length - next.length);
  if (matchAt(SHOWN_TIMES_RE, own, 0) || matchAt(SHOWN_DOSE_RE, own, 0)) return false;
  const sign = gap.replace(/^[ \t\r\n\u00a0]+|[ \t\r\n\u00a0]+$/g, '');
  if ((gap === sign && gap !== ';') || (first === '1' && sign.toLowerCase() === 'in')) return false;
  const up = shownFigure(first) < shownFigure(next);
  if ([',', ';', '.', '_', ':', '|', '='].includes(sign)) return !(sign === ',' && up && matchAt(SHOWN_LIST_RE, text, at + whole.length));
  return !up && !(first.length <= (apart && /^[a-z]/i.test(sign) ? 4 : 2) && SHOWN_DOWN_RE.test(gap));
}

// A number of five digits or more typed in one piece is whole, and "2.5" or "1,000" is never the next group of one. Then a
// unit on the next line makes the figure a dose.
const WHOLE_BEFORE_RE = /[0-9]{5}[^0-9A-Za-z]{1,8}$/;
const WHOLE_FIGURE_RE = /^[0-9]+(?:[.\u00b7][0-9]|,[0-9]{3}(?![0-9]))/;
// "825 667 10", then "mg" in small letters: wrapped text. A heading would start with a capital ("Units given").
const WRAPPED_UNIT_RE = /^[0-9](?:[0-9 .,\/\u2010-\u2015-]|to|x){0,14}[ \t]*\r?\n[ \t>]*(?:m?c?g|kg|ng|\u00b5g|\u03bcg|micrograms?|milligrams?|grams?|mL|ml|mmol|units?|IU|tablets?|tabs?|capsules?|caps?|puffs?|drops?|sprays?|patch(?:es)?|ampoules?|vials?|sachets?|doses?|%)(?![A-Za-z:])/;
function isNumberWhole(text, at, digits, full) {
  return digits >= full || (digits >= 5 && full === 7
    && (WHOLE_BEFORE_RE.test(text.slice(Math.max(0, at - 13), at)) || WHOLE_FIGURE_RE.test(text.slice(at, at + 16).replaceAll('\x01', ''))
      || (digits >= 6 && WRAPPED_UNIT_RE.test(text.slice(at, at + 40).replaceAll('\x01', '')))));
}
function isShownDoseAt(text, at, digits, apart = false, wraps = false) {
  if (endsNumber(text, at, apart)) return false;
  if (digits >= 4 && matchAt(SHOWN_RANGE_RE, text, at)) return true;
  const from = Math.max(0, at - 2);
  const near = text.slice(from, at + 160);
  return (wraps ? SHOWN_WRAPPED_RES : [SHOWN_DOSE_RE, SHOWN_TIMES_RE]).some((re) => matchAt(re, near, at - from));
}

// The last figure of a Medicare number: "2123 45670 1 - 5 mg".
const SHOWN_LAST_RE = /[2-6][0-9]{3}[ -]?[0-9]{5} [0-9] +[-\u2013\u2014] +[0-9]/y;

// Where formatting was taken out, figures that stood apart can run together: "**MRN 7654321**2.5 mg" reads "76543212.5 mg".
// So a number ends at such an edge when what follows reads as a dose there, and a dose is also read up to the next edge
// ("5 mg**nocte**"). Mirrors patient_filter.py.
const EDGE = '\x01'; // stands at an edge in the second reading of shownTexts
const SHOWN_GAP_RE = /[ \t\r\n\f\v\u00a0\u2000-\u200a\u202f\u3000]/;
const EDGE_START_RE = /^[0-9.,/\u2044\u00b7\u00bc-\u00be\u2150-\u215e+~<>(\u2010-\u2015\u2212\u00b1\u2248\u2264\u2265-]/;
const EDGE_SIGN_RE = /^[-+~<>(,/\u2044\u2010-\u2015\u2212\u00b1\u2248\u2264\u2265][ \u00a0]?/;
// Whole figures even when what follows is no unit we know: "1\u00bd", "5-10 each".
const EDGE_WHOLE_RE = new RegExp(`^(?:[0-9]{0,4}[\\u00bc-\\u00be\\u2150-\\u215e]|[0-9]{1,4}(?:\\.[0-9]+)?[-\\u2010-\\u2015][0-9]{1,4}(?:\\.[0-9]+)?[ \\u00a0]?[a-z]+(?![a-z])${SHOWN_NO_LABEL})`, 'i');
const EDGE_LAST_RE = /^[0-9]{3}[ ,\u00a0](?!000)[0-9]{3}(?![0-9])/; // "**123456**782 100 mcg": the last three of nine
const EDGE_TYPED_RE = /[*_`~]+|\|\|/g; // marks that were left as typed: "1 000mic_rogra_ms"
const EDGE_LONG_RE = /^(?![0-9]+000(?![0-9]))[0-9]{6}/; // longer than a dose: the rest of a number

/** How many characters were taken out before this one. */
function takenOut(kept, at) {
  let low = 0;
  let high = kept.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (kept[mid] < at) low = mid + 1;
    else high = mid;
  }
  return at - low;
}

/** Whether formatting was taken out just before this character. */
function isEdge(text, at, map, kept) {
  if (at <= 0 || at >= map.length) return false;
  if (text[at - 1] === EDGE || '_*`~|'.includes(text[at - 1])) return true; // or beside marks that were left as typed
  return map[at] - map[at - 1] > 1 && takenOut(kept, map[at]) !== takenOut(kept, map[at - 1]);
}

/** What follows, whole and up to each of the next edges. */
function edgeReadings(text, at, map, kept, stop = at + 160) {
  const part = text.slice(at, Math.min(stop, at + 80));
  const out = [part.replaceAll(EDGE, '')];
  const typed = out[0].replace(EDGE_TYPED_RE, '');
  if (typed !== out[0]) out.push(typed);
  for (let i = 1; i < Math.min(part.length, 60) && out.length <= 6; i += 1) {
    if (part[i] === EDGE || !isEdge(text, at + i, map, kept) || /^[ \t\u00a0]*:/.test(part.slice(i))) continue;
    const before = part.slice(0, i).replaceAll(EDGE, '');
    if (!(/[0-9]$/.test(before) && /[0-9.,/\u00b7-]/.test(part[i]))) out.push(before);
  }
  return out;
}

function isDoseAfterEdge(text, at, digits, map, kept, full = 7) {
  if (!EDGE_START_RE.test(text[at]) || SHOWN_GAP_RE.test(text[at - 1]) || !isEdge(text, at, map, kept)) return false;
  return readsAsDose(text, at, digits, map, kept, full);
}

function readsAsDose(text, at, digits, map, kept, full, apart = true) {
  const wraps = isNumberWhole(text, at, digits, full) || (digits >= 6 && full === 7 && isEdge(text, at, map, kept));
  const dose = (reading) => {
    const figure = reading.replace(EDGE_SIGN_RE, '');
    return !EDGE_LONG_RE.test(figure)
      && (isShownDoseAt(figure, 0, digits, apart && digits >= (EDGE_LAST_RE.test(figure) ? 7 : 6), wraps) || (digits >= 6 && EDGE_WHOLE_RE.test(figure)));
  };
  let stop = at + 160;
  if (digits < full) {
    // "112796*3**0.5 mL*": a later part is a dose by itself, so this figure still belongs to the number. Not for the
    // parts of one figure or range ("2**.5 mg**", "5**-10 mg**").
    const small = /^[0-9]{1,2}(?![0-9])/.test(text.slice(at, at + 3).replaceAll(EDGE, ''));
    for (let i = at + 1; i < Math.min(text.length, at + 24); i += 1) {
      if (!/^[0-9\x01]+[\s,;:/\u2010-\u2015\x01-]*$/.test(text.slice(at, i))) break;
      const joint = text[i - 1] === EDGE ? text.slice(i - 2, i + 1) : text.slice(i - 1, i + 1);
      if (!isEdge(text, i, map, kept) || text[i] === EDGE || /[.\u00b7]/.test(joint) || (small && /[-/\u2010-\u2015]/.test(joint))) continue;
      const later = i + /^[\s,;:/\u2010-\u2015\x01-]*/.exec(text.slice(i, i + 160))[0].length;
      if (edgeReadings(text, later, map, kept).some(dose)) {
        stop = i;
        break;
      }
    }
  }
  return edgeReadings(text, at, map, kept, stop).some(dose);
}

/** The text without its formatting, and once more with the parts held apart where a dose, label or name meets an edge. */
function shownTexts({ text, map: kept }) {
  const parts = [];
  const map = [];
  let cursor = 0;
  for (let at = 1; at < text.length; at += 1) {
    if (kept[at] - kept[at - 1] < 2 || SHOWN_GAP_RE.test(text[at]) || SHOWN_GAP_RE.test(text[at - 1])) continue;
    if (!isDoseAfterEdge(text, at, 9, kept, kept) && !/[\p{L}\p{N}]\p{L}/u.test(text.slice(at - 1, at + 1))) continue;
    parts.push(text.slice(cursor, at), EDGE);
    for (let i = cursor; i < at; i += 1) map.push(kept[i]);
    map.push(kept[at - 1] + 1);
    cursor = at;
  }
  if (!parts.length) return [{ text, map: kept }];
  for (let i = cursor; i < text.length; i += 1) map.push(kept[i]);
  return [{ text, map: kept }, { text: parts.join('') + text.slice(cursor), map }];
}

// least: digits that must stand before the dose. A card, tax file or Medicare number has a fixed, longer form.
function beforeShownDoses(text, spans, least = 1, map = null, kept = null) {
  // least 0 is for a secret, which ends only at an edge. map and kept tell where the formatting was.
  const edges = Boolean(map && kept);
  const out = [];
  for (const [start, spanEnd] of spans) {
    let end = spanEnd;
    let digits = 0;
    // As in plain text, a last group that the pattern had no room for is hidden with the rest.
    const more = least === 1 ? matchAt(SHOWN_MORE_RE, text.slice(0, Math.max(end, withoutDoses(text, [[start, end]])[0][1])), end) : null;
    if (more) end += more[0].length;
    let cut = false;
    let apart = false; // formatting stands between the number so far and this figure, with only a gap beside it
    for (let at = start; at < end; at += 1) {
      const digit = text[at] >= '0' && text[at] <= '9';
      const gap = at > start && SHOWN_GAP_RE.test(text[at - 1]);
      if (edges) {
        apart = isEdge(text, at, map, kept) || (apart && gap);
        if (at > start && isDoseAfterEdge(text, at, digits, map, kept, least === 1 ? 7 : 10)) {
          end = at;
          cut = true;
          break;
        }
      }
      if (!least) continue;
      if (digits >= (gap ? least : 5) && (isShownDoseAt(text, at, digits, false, isNumberWhole(text, at, digits, least === 1 ? 7 : 10)) || (edges && (gap || (digits >= 6 && /[-\u2013\u2014]/.test(text[at - 1]))) && EDGE_START_RE.test(text[at])
        && readsAsDose(text, at, digits, map, kept, least === 1 ? 7 : 10, apart || digits >= (least === 1 ? 6 : 10))))
        && !(least === 5 && digits === 9 && matchAt(SHOWN_LAST_RE, text, Math.max(start, at - 11)))) {
        end = at;
        cut = true;
        break;
      }
      if (digit && !digits && least === 1) {
        const only = matchAt(SHOWN_ONLY_DOSE_RE, text, at);
        if ((only && at + only[0].length >= end) || (edges && edgeReadings(text, at, map, kept).some((r) => {
          const found = matchAt(SHOWN_ONLY_DOSE_RE, r, 0);
          return found && at + found[0].length >= end - (text.slice(at, end).split(EDGE).length - 1);
        }))) {
          end = start;
          break;
        }
      }
      if (digit) digits += 1;
    }
    while (cut && end > start && ' \t\r\n\u00a0-\u2013\u2014,;.\x01'.includes(text[end - 1])) end -= 1;
    if (end > start) out.push([start, end]);
  }
  return out;
}

function withoutDoses(text, spans, cutDoses = false) {
  const pastDose = cutDoses ? (_text, _start, end, taken = 0) => end + taken : pastCutDose;
  return spans.map(([start, end, done]) => {
    if (done) return [start, end];
    const after = text.slice(end, end + 40);
    const value = text.slice(start, end);
    const tail = DOSE_AFTER_RE.test(after) && !UNCLEAR_TAIL_RE.test(value) ? DOSE_TAIL_RE.exec(value) : null;
    if (tail && value.slice(0, tail.index).replace(/\D/g, '').length >= 5) return [start, pastDose(text, start, start + tail.index)];
    const rest = /(?:^|\D)\d{1,3}$/.test(value) ? UNITS_REST_RE.exec(after) : null;
    return [start, pastDose(text, start, end, rest ? rest[0].length : 0)];
  });
}
const ID_NUMBER_RE = /((?<![A-Za-z0-9])(?<![0-9\u00bc-\u00be][ \u00a0])[A-Za-z]{1,2})?[0-9](?:[ \t\r\n\u00a0\u2000-\u200d\u202f\u2010-\u2015\u2212\x01._/\\-]{0,3}[0-9])*/g;
const ID_IBAN_RE = /(?<![A-Za-z0-9])[A-Z]{2}[0-9]{2}(?:\s?[A-Z0-9]{4}){2,7}(?:\s?[A-Z0-9]{1,4})?(?<=[0-9])/i;
const ID_SLASH_RE = /[^0-9]*[./\\][^0-9]*[0-9]+$/;
const ID_SLASH_AFTER_RE = new RegExp(`[.,\\u00b7]?[0-9]|[\\u00bc-\\u00be\\u2150-\\u215e]|${SHOWN_WS}${SHOWN_UNIT}`, 'iy');
const MASKED_RE = /^\[[a-z][a-z _]{2,40}\]?$/i; // already hidden: "password: [hidden]"
const SECRET_LABEL_RE = /^[a-z][a-z0-9+.-]*:\/\/[^\s/@:]*:|^(?:\\*["']?[a-z_][\w .-]{0,80}?\\*["']?[ \t]*(?:=>|:=|[:=])\s*|[a-z_][\w .-]{0,40}?\sis\s+)?\\*["']?(?:bearer[ \t]+\\*["']?)?(?:(?:the\s+)?(?:pass(?:word|phrase|code)?|pwd|pin)(?:\s+(?:code|number|no\.?))?(?:\s+is)?[ \t]*[:=]?[ \t]+["']?)?(?:--?(?!-)[\w-]+[ =]+["']?)?/i;

// What may be hidden of these spans of a reading, as spans of the text as typed.
function addedSpans({ text, map, kept, typed }, spans, reason) {
  const secret = reason === CORE_REASONS.secret;
  const parts = [];
  for (const [start, end] of spans) {
    const value = text.slice(start, end);
    if (secret) {
      if (isTemplate(typed, [map[start], map[end - 1] + 1])) continue;
      const found = SECRET_LABEL_RE.exec(value)[0].length;
      const label = /[A-Za-z0-9]/.test(value.slice(found)) ? found : 0;
      const shown = value.replace(/[@.,;]+$/, '');
      if (!MASKED_RE.test(shown.slice(label))) parts.push([start + label, start + shown.length]);
      continue;
    }
    const iban = reason === CORE_REASONS.bank ? ID_IBAN_RE.exec(value) : null;
    // Read with the text before the span in view, so that the unit of a dose before it is not taken for the number's letter.
    const from = Math.max(0, start - 2);
    for (const m of iban ? [iban] : text.slice(from, end).matchAll(ID_NUMBER_RE)) {
      let number = m[0];
      let at = m.index + (iban ? start : from);
      if (at < start) {
        number = number.slice(start - at);
        at = start;
      }
      const letters = iban ? 0 : /^[A-Za-z]*/.exec(number)[0].length;
      if (map[at + letters] - map[at] !== letters) { // "BD**1234567**": not one word
        at += letters;
        number = number.slice(letters);
      }
      const line = new RegExp(`^(?:[^0-9]*[0-9]){${FIXED_FORM_REASONS.has(reason) ? 10 : 6},}?[^0-9]*[\\r\\n]`).exec(number);
      if (line) number = line[0].trimEnd(); // then a list number
      const tail = ID_SLASH_RE.exec(number);
      if (tail && matchAt(ID_SLASH_AFTER_RE, text, at + number.length)) number = number.slice(0, tail.index); // "2123456701/2.5 g"
      parts.push([at, at + number.length]);
      if (!reason && number.replace(/[^0-9]/g, '').length >= 4) break; // what follows a hospital number is a dose: "12345 1 in 1 000"
    }
  }
  return beforeShownDoses(text, parts, secret ? 0 : FIXED_FORM_REASONS.has(reason) ? 5 : 1, map, kept)
    .filter(([start, end]) => secret || text.slice(start, end).replace(/[^0-9]/g, '').length >= 4)
    .map(([start, end]) => [map[start], map[end - 1] + 1]);
}

function shownReadings(text) {
  const shown = typeof text === 'string' ? unformatted(text) : null;
  return shown ? shownTexts(shown).map((reading) => ({ ...reading, kept: shown.map, typed: text })) : [];
}

export function findCoreSpans(text, knownOnly = false) {
  const out = typedCoreSpans(text, knownOnly);
  for (const reading of knownOnly ? [] : shownReadings(text)) {
    for (const [reason, found] of Object.entries(typedCoreSpans(reading.text))) {
      const added = addedSpans(reading, found, reason);
      if (added.length) pushAll((out[reason] ??= []), added);
    }
  }
  return out;
}
