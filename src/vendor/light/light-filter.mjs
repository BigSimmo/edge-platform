// Light patient filter (Josh typed this rule, 1 Jan 2027, 10:55 pm Perth): hide ONLY labelled patient numbers, Medicare
// numbers and passwords or keys, and let everything else through. It never refuses. Names, dates of birth, diagnoses,
// doses and unlabelled codes pass unchanged. Kept in step with light_filter.py (light-cases.json tests both).
// Not used for: public shared links, the clinical library's holds, email masking.
import { findCoreSpans } from './light-finder.mjs';

// The off switch (Josh, 2 Jan 2027, 3:28 pm Perth: "can be switched off anywhere I want"). Off means patient and Medicare
// numbers pass in full; passwords and keys stay hidden. Two things are both needed: the caller says mayBeOff (Supermemory
// and Colab never do), and this machine's switch file, read live, has "light_filter": false. Anything else means on.
const runtime = globalThis.process;
const fs = runtime?.getBuiltinModule?.('node:fs');
let readAt = -Infinity;
let fileOff = false;
function offInFile() {
  const now = Date.now();
  if (now >= readAt && now - readAt < 2000) return fileOff;
  readAt = now;
  fileOff = false;
  const env = runtime?.env ?? {};
  const own = String(env.JOSH_FILTER_SWITCHES_PATH ?? '').trim();
  for (const file of own ? [own] : ['/etc/paperclip/filter-switches.json', '/opt/data/filter-switches.json', `${env.USERPROFILE || env.HOME}/.config/josh-filters/switches.json`]) {
    try { fileOff = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')).light_filter === false; break; } catch (e) { if (e?.code !== 'ENOENT') break; }
  }
  return fileOff;
}
let switchedOff = offInFile;
/** A program with no files of its own gives its own test: useSwitch(() => env.PATIENT_FILTER === 'off'). */
export function useSwitch(isOff) { switchedOff = () => { try { return isOff() === true; } catch { return false; } }; }

export const NUMBER_HIDDEN = '[patient number hidden]';
export const MEDICARE_HIDDEN = '[Medicare number hidden]';
export const SECRET_HIDDEN = '[password hidden]';
const MASK = { number: NUMBER_HIDDEN, medicare: MEDICARE_HIDDEN, secret: SECRET_HIDDEN };
const OWN_MASK_RE = /\[(?:patient number|Medicare number|password) hidden\]/g;

// What follows a dose or a frequency, so that it is never taken for more of the number before it.
const UNIT = String.raw`(?:mg|mcg|ug|microg(?:rams?)?|micrograms?|milligrams?|grams?|g|kg|ml|l|mmol|iu|u|units?|tabs?|tablets?|caps?|capsules?|puffs?|drops?|sprays?|patch(?:es)?|amps?|ampoules?|wafers?|vials?|lozenges?|sachets?|suppositor(?:y|ies)|pills?|doses?|times|x|hourly|hours?|hrs?|h|days?|daily|weeks?|weekly|months?|mane|nocte|bd|tds|qid|od|prn|%)(?![A-Za-z])`;
const LABEL = String.raw`(?:U\.?M\.?R\.?N|M\.?R\.?N|U\.?R\.?N|U\.?R\.?(?=[ .]*(?:no|num|number|id|#|:))|hosp(?:ital)?[ .]*(?:no|num|number|id)\b|medical[ ]+record(?:[ ]+(?:no|num|number|id))?|(?:patient|pt|chart)[ ]*(?:no|num|number|id)\b)`;
// Words allowed between a label and its number ("UMRN is", "MRN no.", "hospital number: #", "UMRN for Jane is").
const LINK = String.raw`(?:[ ]+(?:for|of)[ ]+[^\n\d:|]{1,40}?(?=[ ]+is\b|:))?(?:[\s:=#.,;"'()\[\]{}\\/>-]|\b(?:is|was|no|num|number|id|code|of)\b){0,14}`;
// What ends a dose or a measurement, in full. Used only to leave an amount alone, never to hide more.
const ANY_UNIT = String.raw`(?:mg|mcg|ug|ng|[\u00b5\u03bc]g|microg(?:rams?)?|micrograms?|nanog(?:rams?)?|milligrams?|grams?|kg|m?ls?|(?:milli|micro)?lit(?:re|er)s?|(?:milli|micro|nano|pico|[mnpu\u00b5\u03bc])?mol(?:es?)?|meq|i\.?u|ku|mu|u|g|(?:million|mega|international|int\.?)[ -]?(?:international[ ]?)?units?|mega|million|units?|tabs?|tablets?|caps?|capsules?|puffs?|drops?|sprays?|patch(?:es)?|amps?|ampoules?|wafers?|vials?|lozenges?|sachets?|suppositor(?:y|ies)|pills?|doses?|cells?|copies|x[ ]?10|bpm|mm[ ]?hg|cm|%)(?![A-Za-z])`;
const GAP = String.raw`(?:[ ]{0,3}[(-]?|\t)(?!l(?![A-Za-z]))`;
const AMT = String.raw`(?:\d{1,3}(?:(?:,|[ ]{1,3})\d{3})+|\d+)(?:\.\d+)?(?!\d)`;
const BIG = String.raw`(?=\d(?:[ ,]{0,3}\d){4})${AMT}`;
const JOIN = String.raw`(?:[ ]{0,3}(?:-|\/|&|\bto\b|\bup to\b|\bor\b|\band\/or\b|\band\b|\bx\b)[ ]{0,3}|[ ]{0,3},?[ ]{0,3}\bthen\b[ ]{0,3})`;
// A patient number split in an unusual place ("UMRN 12 34567"), one digit at a time, or in thousands ("UMRN 1 234 567").
// Accepted only straight after a label or as the whole of a table cell, and never when it reads as an amount.
const SPLIT = String.raw`(?:-|[ ]{1,3})`;
const ODD = String.raw`(?:\d${SPLIT}\d{6,7}|\d{2}${SPLIT}\d{5,6}|\d{3}${SPLIT}\d{5}|\d{3}[ ]{2,3}\d{4}|\d{4}[ ]{2,3}\d{3,4}|\d(?:${SPLIT}\d){6}(?![ ,;-]{0,3}\d))(?<!000)(?!\d)`;
const THOUSANDS = String.raw`\d{1,2}[ ]{1,3}\d{3}[ ]{1,3}(?!\d00)\d{3}(?!\d)`;
const NOT_DOSE = String.raw`(?![.:]\d|[ ]?\/[ ]?\d|(?:[ ]{1,3}(?:to|or)[ ]{1,3}\d[\d ,.]*)?[ -]{0,3}(?![lgu](?![A-Za-z]))(?:${ANY_UNIT}|${UNIT}))`;
const SPLITS = String.raw`(?:[A-Za-z][ -]{0,3}(?:\d{7}|${ODD})(?!\d)${NOT_DOSE}|${ODD}${NOT_DOSE}|${THOUSANDS}(?![ ,;]{0,3}\d|[ ]{0,3}u(?![A-Za-z]))${NOT_DOSE})(?![A-Za-z0-9]|-[0-9A-Fa-f]{4}-)`;
// A large round amount and its unit, singly or in a range: "1200000 to 2400000 units", "600 000 and/or 1 200 000 units".
const ROUND_AHEAD_RE = new RegExp(String.raw`^(?:\d{1,3}(?:[ ]{1,3}\d{3})?[ ]{1,3}000|\d{3,}000|\d{3}00|\d{1,4}${JOIN}\d{1,3}[ ]{1,3}000)(?!\d)(?:${JOIN}${BIG})*${GAP}${ANY_UNIT}`, 'i');
// After a comma or "and", a round amount is a dose even when the next amount is small ("1200000 then 600 units").
const NEXT_DOSE_RE = new RegExp(String.raw`^(?:\d{3,}000|\d{3}00)(?!\d)(?:${JOIN}${AMT}|[ ]{0,3}[,;][ ]{0,3}${BIG})+${GAP}${ANY_UNIT}`, 'i');
// A dose, a range or a list of doses: "75 micrograms/h", "50, 100, 150 mg".
const FIGURES_RE = new RegExp(String.raw`^${AMT}(?:(?:${JOIN}|[ ]{0,3}[,;][ ]{0,3}(?:(?:and|or|then)[ ]{1,3})?)${AMT})*[ ]{0,3}[-(]?${ANY_UNIT}`, 'i');
// "MRN 738 334 505 100 mg": nobody is given 505,100 mg, so the nine digits are the number and the dose is 100 mg. Never for
// units or micrograms, where such an amount is real. Joined by hyphens ("147-258-369 400 units") the nine are always one number.
const SMALL_UNIT = String.raw`(?:mg|milligrams?|grams?|g|mls?|mmol|tabs?|tablets?|caps?|capsules?|puffs?|drops?|sprays?|patch(?:es)?|wafers?|lozenges?|sachets?)(?![A-Za-z]|[ ]?\/)`;
const NINE = String.raw`(?:\d{3}[ ]\d{3}[ ]\d{3}(?=[ ]{1,3}[1-9]\d\d[ ]?${SMALL_UNIT})|\d{3}-\d{3}-\d{3}(?=[ ]{1,3}[1-9]\d\d(?!\d)))`;
const NUMBER = String.raw`(?!\d{4}-\d\d-\d\d(?!\d))(?!0\d{3}[ -]\d{3}[ -]\d{3}(?!\d))(?!0\d[ -]\d{4}[ -]\d{4}(?!\d))(?:[A-Za-z][ -]?\d(?:[ -]?\d){6}|\d{5,10}|${NINE}|\d{2,4}[ -]\d{2,4}[ -]\d{2,4}(?!(?:[ ,]\d{3})*(?:\.\d+)?(?:[ ]?(?:-|to)[ ]?\d[\d.]*)?[ -]?${UNIT})(?!\.\d|[ ]?\/[ ]?\d)|\d{3,4}[ -]\d{3,4}(?!(?:\.\d+)?[ -]?${UNIT}))(?![A-Za-z0-9]|-[0-9A-Fa-f]{4}-)`;
// The amount and unit of a dose, tested where a number starts. One-letter units count only after a short number, so
// "MRN 1234567 L knee" stays hidden while "25000 U heparin" stays readable.
const AMOUNT = String.raw`(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?`;
const DOSE_UNIT = String.raw`(?:mg|mcg|ug|[\u00b5\u03bc]g|microg(?:rams?)?|micrograms?|milligrams?|grams?|kg|mls?|mmol|iu|international units?|units?|tabs?|tablets?|caps?|capsules?|puffs?|drops?|sprays?|patch(?:es)?|amps?|ampoules?|wafers?|%)(?![A-Za-z])`;
// Seven digits in a row are a dose only in units or micrograms ("1200000 units"). In a range after a label both amounts
// must be long ("25000-50000 units"), because "MRN 445566 - 10 mg" is a patient number and then a dose.
const LONG_UNIT = String.raw`(?:mcg|ug|[\u00b5\u03bc]g|microg(?:rams?)?|micrograms?|iu|international units?|units?)(?![A-Za-z])`;
const DOSE_AT_RE = new RegExp(String.raw`^(?:${AMOUNT}[ -]?${LONG_UNIT}|(?!\d{7})${AMOUNT}[ -]?${DOSE_UNIT}|(?!\d{7})(?:(?!\d(?:[ ,]?\d){4})${AMOUNT}[ ]?(?:-|\/|to)[ ]?|${AMOUNT}[ ]?(?:-|\/|to)[ ]?(?=\d(?:[ ,]?\d){4}))${AMOUNT}[ -]?${DOSE_UNIT}|(?!\d{7})${AMOUNT}[ ]?[glu](?![A-Za-z])(?!\/(?!(?:h|hr|hour|min|day|kg|ml|l)(?![A-Za-z]))))`, 'i');
// A date with a four-digit year, or with a time after it, where the patient number was left blank.
const DATE_RE = /^(?:0?[1-9]|[12]\d|3[01])[ -](?:0?[1-9]|1[0-2])[ -](?:(?:19|20)\d\d(?!\d)|\d\d[ ,]{1,3}(?:[01]?\d|2[0-3]):[0-5]\d)/;
const isDose = (text, at) => { const t = text.slice(at, at + 80); return DOSE_AT_RE.test(t.slice(0, 60)) || ROUND_AHEAD_RE.test(t) || DATE_RE.test(t); };
// "MRN 738 334 50, 100, 150 mg": the third group is the first dose, so the number ends before it.
const TWO_GROUPS_RE = /^(\d{2,4}[ -]\d{2,4})[ ]+(?=\d{2,4}$)/;
// Nine digits in threes before a dose. The last three belong to the number when they can't be part of the dose: they start
// with 0, the dose is up to 12 tablets or puffs, or it is less than a thirtieth of them ("MRN 738 334 500, 10 mg"). Otherwise the
// dose is kept whole ("MRN 738 334 500, 150 mg" may be six digits and then two doses).
const NINE_RE = /^\d{3}[ -]\d{3}[ ]+(\d{3})$/;
const COUNTED = String.raw`(?:tabs?|tablets?|caps?|capsules?|puffs?|drops?|sprays?|patch(?:es)?|wafers?|lozenges?|sachets?)(?![A-Za-z])`;
const NEXT_RE = new RegExp(String.raw`^[ ]{0,3}(?:,(?!\d{3}(?!\d))|;)[ ]{0,3}(?!0\d)(${AMT})[ ]{0,3}[-(]?(?:(${COUNTED})|${ANY_UNIT})`, 'i');
const SMALL_NEXT_RE = new RegExp(String.raw`^[ ]{1,3}[1-9]\d\d[ ]?${SMALL_UNIT}`, 'i');
function isNine(number, rest) {
  const m = NINE_RE.exec(number);
  if (!m) return false;
  if (m[1][0] === '0' || SMALL_NEXT_RE.test(rest)) return true;
  const n = NEXT_RE.exec(rest);
  const next = n ? Number(n[1].replace(/[ ,]/g, '')) : 0;
  return Boolean(n) && ((Boolean(n[2]) && next <= 12) || Number(m[1]) > 30 * next);
}
function numberEnd(number, ahead) {
  if (isNine(number, ahead.slice(number.length))) return number.length;
  const m = TWO_GROUPS_RE.exec(number);
  return m && m[1].length > 6 && !(/[^05]$/.test(number) && /^\d{3,4}[ ]{0,3}(?:[,;&]|-[ ]|and\b|or\b|then\b)/i.test(ahead.slice(m[0].length))) && FIGURES_RE.test(ahead.slice(m[0].length)) ? m[1].length : number.length;
}
const LABELLED_RE = new RegExp(String.raw`(?<![A-Za-z0-9])(?:patient|client|pt)?${LABEL}s?(?![A-Za-z])${LINK}(?<![A-Za-z]|[A-Za-z]\d+)(${NUMBER})`, 'gid');
const SPLIT_LABELLED_RE = new RegExp(String.raw`(?<![A-Za-z0-9])(?:patient|client|pt)?${LABEL}s?(?![A-Za-z])${LINK}(?<![A-Za-z]|[A-Za-z]\d+)(${SPLITS})`, 'gid');
const GLUED_RE = /(?<![A-Za-z0-9])(?:U?MRN|URN)([A-Za-z]?\d{6,8})(?![A-Za-z0-9])/gid;
// More numbers in the same list ("MRNs: 1234567, 2345678 and 3456789").
const MORE_RE = new RegExp(String.raw`[ ]*(?:,|;|/|&|\band\b|\bor\b)[ ]*(?:and[ ]+)?(?=[A-Za-z]?\d{6})(${NUMBER})`, 'iyd');
const LABEL_AFTER_RE = /(?<![A-Za-z0-9])([A-Za-z]?\d{6,8})(?=[ ]{0,2}[(\[]?[ ]?(?:U?MRN|URN)\b(?![ ]*[:=#]))/gid;
const LABEL_LINE_RE = new RegExp(String.raw`(?<![A-Za-z0-9])${LABEL}s?(?![A-Za-z0-9])[^\n|]{0,60}$`, 'i');
// A letter and seven digits with a patient word shortly before it on the line ("Patient Jane Citizen B1234567").
const CODE_RE = /(?<![A-Za-z0-9])[A-Za-z]\d{7}(?![A-Za-z0-9]|-[0-9A-Fa-f]{4}-)/g;
const COMMIT_WORD_RE = /\b(?:commits?|sha|hash|build|branch|revision|rev|run|head)[ :#=]*$/i;
const PATIENT_WORD_RE = /(?<![A-Za-z0-9])(?:patients?|pts?|clients?)(?![A-Za-z0-9])[^\n]{0,60}$/i;
const CLIENT_ONLY_RE = /(?<![A-Za-z0-9])(?:patients?|pts?)(?![A-Za-z0-9])[^\n]{0,60}$/i;
// Column headings and side-by-side cells in tables, and what counts as their value.
const SECRET_LABEL = String.raw`(?:password|passcode|passphrase|passwd|pwd|pin|secret|api[ _-]?key|secret[ _-]?key|access[ _-]?token|auth[ _-]?token|private[ _-]?key)`;
const COLUMNS = [
  ['number', new RegExp(String.raw`^\W*${LABEL}s?\W*$|^\W*UR\W*$`, 'i'), new RegExp(String.raw`(?<![A-Za-z0-9])[A-Za-z]?\d{5,10}(?![A-Za-z0-9]|-[0-9A-Fa-f]{4}-)|(?<=^[^A-Za-z0-9]*)(?:${SPLITS}|\d{3}[ -]\d{3}[ -]\d{3})(?=\W*$)`, 'g')],
  ['medicare', /^\W*medicare(?:[ ]+(?:card|no|num|number))*\W*$/i, /(?<!\d)[2-6]\d{3}[ .-]?\d{5}[ .-]?\d(?:[/-]?\d(?![\d.,]*\d|[ ]?[/-][ ]?\d|(?:[ ]\d{3})*[ -]?(?:mg|mcg|ug|microg(?:rams?)?|micrograms?|milligrams?|grams?|g|kg|ml|l|mmol|iu|u|units?|tabs?|tablets?|caps?|capsules?|puffs?|drops?|sprays?|patch(?:es)?|amps?|ampoules?|wafers?|vials?|lozenges?|sachets?|suppositor(?:y|ies)|pills?|doses?|times|x|hourly|hours?|hrs?|h|days?|daily|weeks?|weekly|months?|mane|nocte|bd|tds|qid|od|prn|%)(?![A-Za-z])))?(?!\d)/gi],
  ['secret', new RegExp(String.raw`^\W*${SECRET_LABEL}s?\W*$`, 'i'), /(?<!\S)(?=\S{0,200}\d)(?!\[)\S{4,200}(?!\S)/g],
];
// "API key: 9f8a7b6c", "Password: hunter2": a labelled value with a digit in it.
const SECRET_LINE_RE = new RegExp(String.raw`(?<![A-Za-z0-9])${SECRET_LABEL}(?:(?:[ ]+is)?[ ]*[:=]|[ ]+(?:for|to|of)[ ]+[^\n\d:=]{1,40}?[ ]is(?=[ ]+(?!\d+-?[A-Za-z]+\b)))[ ]*["']?((?=[^\s"']{0,200}\d)(?!https?:|op:|\$|%|\[|<|\{)[^\s"',;|]{6,200})`, 'gid');
// A password shaped like an amount ("Password: 12.50", "Password: $1,250.50") or a date. An amount needs at least four
// characters and must end the line or phrase, so "Password: 1000 mg paracetamol" and "password is 100% safe" stay.
const PASSWORD_LABEL = String.raw`(?:password|passcode|passphrase|passwd|pwd)`;
const PRICE = String.raw`(?=\S{4})[$\u20ac\u00a3]?\d[\d,]*(?:\.\d+)*(?:${ANY_UNIT}|${UNIT})?(?![A-Za-z0-9]|[.,-][A-Za-z0-9])`;
const IS = String.raw`(?:(?:[ ]+is)?[ ]*[:=][ ]*|[ ]+is[ ]+)["']?`;
const AMOUNT_LINE_RE = new RegExp(String.raw`(?<![A-Za-z0-9])${PASSWORD_LABEL}${IS}(${PRICE})(?=["']?[ \t]*(?:$|[\n.,;:!?()\[\]{}|]))`, 'gid');
const SHAPED_DATE = String.raw`(?:\d{4}[-/.]\d\d?[-/.]\d\d?|\d\d?[-/.]\d\d?[-/.](?:\d{4}|\d\d))`;
const DATE_LINE_RE = new RegExp(String.raw`(?<![A-Za-z0-9])(?!pin\b)${SECRET_LABEL}${IS}(${SHAPED_DATE})(?![A-Za-z0-9]|[-/.]\d)`, 'gid');
// A field that holds a password or key, by the end of its name ("client_secret", "dbPassword"), and the shapes that are
// otherwise let through: a date, an amount (passwords only) or a plain computer ID.
const SECRET_FIELD_RE = new RegExp(String.raw`(?:^|[^A-Za-z0-9])(?!pin$)${SECRET_LABEL}$`, 'i');
const PASSWORD_FIELD_RE = new RegExp(String.raw`(?:^|[^A-Za-z0-9])${PASSWORD_LABEL}$`, 'i');
const SHAPED_DATE_RE = new RegExp(`^${SHAPED_DATE}$`);
const PRICE_ONLY_RE = new RegExp(`^${PRICE}$`, 'i');
// What the "state" words below let through: a date or a number with a point.
const POINT_RE = /^\d+(?:\.\d+)+$/;
const fieldName = (key) => String(key).slice(-200).replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[\s:=#.*_"'-]+$/, '');
const shapedSecret = (key, s) => { const k = fieldName(key); return (SECRET_FIELD_RE.test(k) && (UUID_RE.test(s) || SHAPED_DATE_RE.test(s))) || (PASSWORD_FIELD_RE.test(k) && PRICE_ONLY_RE.test(s)); };

const KEY_NUMBER_RE = /^(?:patient|client|pt|hospital)?[ _-]?(?:u?mrn|urn)s?(?:[ _-]?(?:no|num|number|id|value)s?)?$|^(?:hospital|medical[ _-]?record|patient|pt)[ _-]?(?:no|num|number|id)s?$/i;
const KEY_MEDICARE_RE = /^medicare(?:[ _-]?(?:no|num|number|card|card[ _-]?number))?$/i;
// A field named Medicare may also hold dots, or the card's last digit after a dot, slash or space.
const MEDICARE_FIELD_RE = /^\W*[2-6]\d{3}[ .-]?\d{5}[ .-]?\d(?:[ .\/-]?\d)?\W*$/;
const ID_VALUE_RE = /^(?!\s*\d{4}-\d\d-\d\d\s*$)\W*[A-Za-z]?(?:[ -]?\d){5,11}\W*$/;
// Fields that carry their parent's label: { umrn: { value: "..." } }.
const VALUE_KEY_RE = /^(?:value|val|number|num|no|text|id)$/i;
const LABEL_KEY_RE = /^(?:label|name|key|field|type|heading|question)$/i;
const PAIR_VALUE_RE = /^(?:value|val|answer|text|content)$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SECRET_KEY_HINT_RE = /pass|pwd|pin|secret|token|key|auth|bearer|cred/i;
// Lists of plain words, where one entry doesn't label the next.
const WORD_LIST_RE = /^(?:labels|tags|keywords|topics|categories)$/i;
const PAGE_TOKEN_RE = /^(?:progress|next|page|next_?page|continuation|cursor|sync)[_-]?token$/i;
// Text with no digit and none of these words holds none of the three kinds.
const WORTH_RE = /[\uFF10-\uFF19]|\d|pass|pwd|secret|token|key|bearer|\bpin\b|-----/i;
const END_LABEL_RE = new RegExp(String.raw`(?:(?<![A-Za-z0-9])${LABEL}s?|(?<![A-Za-z0-9])(?:medicare|${SECRET_LABEL}))(?:[ ]+(?:no|num|number|card|is))*[\s:=#.*_"'-]*$`, 'i');

const NAMED = { nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ', colon: ':', num: '#', shy: '', zwnj: '', zwj: '' };
const WORD = /[A-Za-z0-9]/;
const SKIP_RE = /<\/?[A-Za-z][^<>\n]{0,200}>|&(?:#\d{1,6}|#[xX][0-9A-Fa-f]{1,5}|[A-Za-z]{2,6});|[*`~\u200b-\u200f\u2060\ufeff\u00ad]+|_+|[\uff01-\uff5e]|[\u00a0\u2000-\u200a\u202f]|[\u2010-\u2015]/g;

const DOSE_NEXT_RE = new RegExp(String.raw`^(?:\d{1,3}(?:[ ,]\d{3})*)?(?:\.\d+)?(?:[ ]?-[ ]?\d+(?:\.\d+)?)?[ -]?${UNIT}`, 'i');
const LONG_NUMBER_RE = /\d(?:[ -]?\d){5,}$/;
const LABEL_NEXT_RE = /^(?:U?MRN|URN|medicare|password)(?![a-z])/i;

// The text as a person sees it, with the marks for bold, code and web formatting taken out, and where each character was.
function plainView(text) {
  let out = '';
  const map = [];
  const put = (chars, at) => { for (const ch of chars) { out += ch; map.push(at); } };
  let from = 0;
  const copy = (to) => { for (let i = from; i < to; i += 1) { out += text[i]; map.push(i); } };
  for (const m of text.matchAll(SKIP_RE)) {
    const t = m[0];
    const at = m.index;
    copy(at);
    from = at + t.length;
    const code = t.charCodeAt(0);
    // "**MRN 7654321**2.5 mg": the mark ends the number, and the dose after it stays.
    if (/[*`~_<]/.test(t[0]) && /[\d.]/.test(text[from] ?? '') && LONG_NUMBER_RE.test(out.slice(-14)) && DOSE_NEXT_RE.test(text.slice(from, from + 30))) { put(' ', at); continue; }
    if (t[0] === '<') put(/^<t[dh]\b/i.test(t) ? '|' : /^<\/t[dh]\b/i.test(t) ? '' : /^<\/tr\b/i.test(t) ? '\n' : /^<\/?(?:tr|p|div|li|br|table)\b/i.test(t) ? ' ' : '', at);
    else if (t[0] === '&') {
      const body = t.slice(1, -1);
      if (body[0] === '#') {
        const n = /^#x/i.test(body) ? parseInt(body.slice(2), 16) : Number(body.slice(1));
        put(n > 31 && n < 0xffff ? String.fromCharCode(n) : ' ', at);
      } else put(Object.hasOwn(NAMED, body.toLowerCase()) ? NAMED[body.toLowerCase()] : '&', at);
    } else if (t[0] === '_') put(WORD.test(text[at - 1] ?? '') && WORD.test(text[from] ?? '') ? ' ' : '', at);
    else if (/[*`~]/.test(t[0]) && WORD.test(text[at - 1] ?? '') && LABEL_NEXT_RE.test(text.slice(from, from + 12))) put(' ', at);
    else if (code >= 0xff01) put(String.fromCharCode(code - 0xfee0), at);
    else if (code === 0xa0 || (code >= 0x2000 && code <= 0x200a) || code === 0x202f) put(' ', at);
    else if (code >= 0x2010 && code <= 0x2015) put('-', at);
  }
  copy(text.length);
  return { text: out, map };
}

// Tables: a column under a label, or a label with its value in the next cell. Bars, tabs and commas all count.
const MEDICARE_VALUE_RE = /(?<!\d)[2-6]\d{3}[ .-]?\d{5}[ .-]?\d(?:[/-]?\d(?![\d.,]*\d|[ ]?[/-][ ]?\d|(?:[ ]\d{3})*[ -]?(?:mg|mcg|ug|microg(?:rams?)?|micrograms?|milligrams?|grams?|g|kg|ml|l|mmol|iu|u|units?|tabs?|tablets?|caps?|capsules?|puffs?|drops?|sprays?|patch(?:es)?|amps?|ampoules?|wafers?|vials?|lozenges?|sachets?|suppositor(?:y|ies)|pills?|doses?|times|x|hourly|hours?|hrs?|h|days?|daily|weeks?|weekly|months?|mane|nocte|bd|tds|qid|od|prn|%)(?![A-Za-z])))?(?!\d)/i;
const MEDICARE_RE = /\bmedicare\b[^\n]{0,60}?(?<!\d)([2-6]\d{3}[ .-]?\d{5}[ .-]?\d(?:[/-]?\d(?![\d.,]*\d|[ ]?[/-][ ]?\d|(?:[ ]\d{3})*[ -]?(?:mg|mcg|ug|microg(?:rams?)?|micrograms?|milligrams?|grams?|g|kg|ml|l|mmol|iu|u|units?|tabs?|tablets?|caps?|capsules?|puffs?|drops?|sprays?|patch(?:es)?|amps?|ampoules?|wafers?|vials?|lozenges?|sachets?|suppositor(?:y|ies)|pills?|doses?|times|x|hourly|hours?|hrs?|h|days?|daily|weeks?|weekly|months?|mane|nocte|bd|tds|qid|od|prn|%)(?![A-Za-z])))?)(?!\d)/gid;
// A heading that says the column holds something other than the password itself.
const OTHER_COLUMN_RE = /\b(?:dates?|due|expir(?:y|es|ed|ation)|renew(?:al|ed|s)?|changed|updated|created|when|until|valid|deadline|next|status|amount|cost|price|dose)\b/i;
// A year-first date, a number with a point or a dose in a table, which stay unless the cell is clearly the password: the whole cell, in
// a column or beside a label of the right kind. With commas, which ordinary sentences have too, doses and results always stay and a
// date's row must have as many cells as its heading row. Returns 'shaped' (hide), 'no' (leave) or false (not one of these).
function shapedCell(mark, cells, i, m, name, beside, head, line) {
  const cell = cells[i][0];
  const date = SHAPED_DATE_RE.test(m[0]);
  const dose = isDose(cell, m.index);
  if (!dose && !POINT_RE.test(m[0]) && !/^\d{4}-\d\d-\d\d$/.test(m[0])) return false;
  if (cell.trim() !== m[0] || !(date ? SECRET_FIELD_RE : PASSWORD_FIELD_RE).test(fieldName(name))) return 'no';
  if (beside && OTHER_COLUMN_RE.test(head[i]?.[0] ?? '')) return 'no';
  if (mark === ',' && (!date || beside || cells.length !== head.length || /:/.test(line) || head.some(([c]) => c.includes(':')))) return 'no';
  return 'shaped';
}
function tableSpans(text) {
  const spans = [];
  for (const mark of ['|', '\t', ',']) {
    if (!text.includes(mark)) continue;
    let columns = null;
    let head = null;
    let at = 0;
    for (const line of text.split('\n')) {
      const start = at;
      at += line.length + 1;
      if (!line.includes(mark) || line.length > 20_000) { columns = null; head = null; continue; }
      const cells = [];
      let pos = 0;
      for (const cell of line.split(mark)) { cells.push([cell, pos]); pos += cell.length + 1; }
      head ??= cells;
      const take = (i, kind, value, name, beside = false) => {
        if (!cells[i]) return;
        for (const m of cells[i][0].matchAll(value)) {
          if (kind === 'number' && isDose(cells[i][0], m.index)) continue;
          const shaped = kind === 'secret' && shapedCell(mark, cells, i, m, name, beside, head, line);
          if (shaped === 'no') continue;
          spans.push([start + cells[i][1] + m.index, start + cells[i][1] + m.index + m[0].length, shaped || kind]);
        }
      };
      const labelled = [];
      cells.forEach(([cell], i) => {
        if (cell.length > 40) return;
        for (const [kind, label, value] of COLUMNS) if (label.test(cell)) labelled.push([i, kind, value, cell]);
      });
      if (columns) for (const [i, kind, value, name] of columns) take(i, kind, value, name);
      for (const [i, kind, value, name] of labelled) take(i + 1, kind, value, name, true);
      columns ??= labelled.length ? labelled : null;
    }
  }
  return spans;
}

// "Password: required" states something about a password; it isn't one.
const STATE_WORD_RE = /^(?:required|optional|changed|unchanged|reset|expired|expires|missing|invalid|incorrect|correct|needed|unknown|none|null|undefined|true|false|hidden|set|unset|updated|rotated|stored|saved|pending|yes|no|v?\d+(?:\.\d+)+|\d{4}-\d\d-\d\d(?:T[\d:.]+Z?)?|[A-Z]{2,8}-\d{1,6})$/i;
// A found secret is narrowed to its value, so the label, quotes and punctuation stay ("Password: [password hidden]").
const SECRET_LEAD_RE = /^(?:[A-Za-z0-9]+[ _-])*[A-Za-z]+\\?["']?[ \t*_`]*(?:[:=]|\bis\b)[ \t*_`]*\\?["']?(?=\S)/i;
function valueOnly(text, [start, end]) {
  const piece = text.slice(start, end);
  if (piece.startsWith('-----')) return [start, end];
  const lead = SECRET_LEAD_RE.exec(piece)?.[0].length ?? 0;
  const tail = /(?:\\?["'])?[.,;]?$/.exec(piece)[0].length;
  return end - tail > start + lead ? [start + lead, end - tail] : [start, end];
}

function plainSpans(original) {
  const { text: seen, map } = plainView(original);
  const text = /[\uFF01-\uFF5E]/.test(seen) ? seen.replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)) : seen;
  const found = tableSpans(/<t[dhr]\b/i.test(original) ? text.replace(/\n/g, (c, i) => (original[map[i]] === '\n' ? ' ' : c)) : text);
  for (const m of text.matchAll(MEDICARE_RE)) found.push([...m.indices[1], 'medicare']);
  const more = (from) => {
    MORE_RE.lastIndex = from;
    for (let n = MORE_RE.exec(text); n && !NEXT_DOSE_RE.test(text.slice(n.indices[1][0], n.indices[1][0] + 80)); n = MORE_RE.exec(text)) { found.push([...n.indices[1], 'number']); MORE_RE.lastIndex = n.indices[1][1]; }
  };
  for (const m of text.matchAll(LABELLED_RE)) {
    const [s, e] = m.indices[1];
    const end = s + numberEnd(m[1], text.slice(s, s + 120));
    found.push([s, end, 'number']);
    more(e);
  }
  for (const m of text.matchAll(SPLIT_LABELLED_RE)) { found.push([...m.indices[1], 'number']); if (!/^\W*(?:and|or)?\W*0/i.test(text.slice(m.indices[1][1], m.indices[1][1] + 12))) more(m.indices[1][1]); }
  for (const re of [GLUED_RE, LABEL_AFTER_RE]) for (const m of text.matchAll(re)) found.push([...m.indices[1], 'number']);
  for (const m of text.matchAll(SECRET_LINE_RE)) found.push([...m.indices[1], 'secret']);
  for (const m of text.matchAll(DATE_LINE_RE)) found.push([...m.indices[1], 'shaped']);
  // "Password: 1000, 2000 mg": the start of a dose list isn't the password.
  for (const m of text.matchAll(AMOUNT_LINE_RE)) if (/[A-Za-z%\u00b5\u03bc]/.test(m[1]) || !FIGURES_RE.test(text.slice(m.indices[1][0], m.indices[1][0] + 80))) found.push([...m.indices[1], 'shaped']);
  for (const m of text.matchAll(CODE_RE)) {
    const before = text.slice(Math.max(0, m.index - 90), m.index);
    if (COMMIT_WORD_RE.test(before)) continue;
    // A short commit id ("client build d6628497") starts with a lower-case a to f: that needs a patient word, not "client".
    const word = /^[a-f]/.test(m[0]) ? CLIENT_ONLY_RE : PATIENT_WORD_RE;
    if (word.test(before) || LABEL_LINE_RE.test(before)) found.push([m.index, m.index + m[0].length, 'number']);
  }
  return found.filter(([s, , kind]) => kind !== 'number' || !isDose(text, s)).map(([s, e, kind]) => [map[s], map[e - 1] + 1, kind]);
}

/** Where the three kinds sit in one piece of text: [start, end, kind], in order, never overlapping. */
export function lightSpans(text, extraSecrets = null, secretsOnly = false) {
  if (!WORTH_RE.test(text)) return [];
  const core = findCoreSpans(text);
  const mine = plainSpans(text).filter(([s, e, kind]) => kind !== 'secret' || !STATE_WORD_RE.test(text.slice(s, e))).map(([s, e, kind]) => [s, e, kind === 'shaped' ? 'secret' : kind]);
  // The shared finder can take the first digit of a dose that follows a Medicare number, so its hits are cut to the number.
  for (const [s, e] of core.medicare_number ?? []) {
    if (mine.some(([a, b, kind]) => kind === 'medicare' && a < e && s < b)) continue;
    const m = MEDICARE_VALUE_RE.exec(text.slice(s, e + 24));
    mine.push(m && m.index < e - s ? [s + m.index, Math.min(e, s + m.index + m[0].length), 'medicare'] : [s, e, 'medicare']);
  }
  const all = [
    ...(core.secret ?? []).map((sp) => [...valueOnly(text, sp), 'secret']).filter(([s, e]) => !STATE_WORD_RE.test(text.slice(s, e))),
    ...(extraSecrets ? extraSecrets(text) : []).map((sp) => [...valueOnly(text, sp), 'secret']),
    ...mine,
  ];
  // A private key whose end is missing: everything from its first line on.
  const key = text.lastIndexOf('-----BEGIN ');
  if (key >= 0 && /^-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/.test(text.slice(key, key + 80)) && !text.includes('-----END ', key)) all.push([key, text.length, 'secret']);
  const own = [...text.matchAll(OWN_MASK_RE)].map((m) => [m.index, m.index + m[0].length]);
  const kept = all.filter(([s, e, kind]) => e > s && !(secretsOnly && kind !== 'secret') && !own.some(([a, b]) => s < b && a < e)).sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const out = [];
  for (const sp of kept) {
    const last = out[out.length - 1];
    if (last && sp[0] < last[1]) last[1] = Math.max(last[1], sp[1]);
    else out.push([...sp]);
  }
  return out;
}

function cut(text, spans) {
  let out = '';
  let from = 0;
  for (const [s, e, kind] of spans) { out += text.slice(from, s) + MASK[kind]; from = e; }
  return out + text.slice(from);
}

// JSON.parse rounds whole numbers over 16 digits (chat and message ids); these keep their exact digits.
const exactNumbers = (_key, v, at) => (typeof v === 'number' && Number.isInteger(v) && !Number.isSafeInteger(v) && /^-?\d+$/.test(at?.source ?? '') && JSON.rawJSON ? JSON.rawJSON(at.source) : v);

function keyKind(key) {
  if (KEY_NUMBER_RE.test(key)) return 'number';
  if (KEY_MEDICARE_RE.test(key)) return 'medicare';
  return null;
}

/**
 * Returns the same value with the three kinds hidden. `hits` lists where: { kind, path, kept }. It never refuses.
 * options.extraSecrets(text): more secret spans a caller wants hidden.
 * options.keep(path, kind, text): true leaves that field as it is and marks the hit `kept` (settings that hiding would break).
 * options.mayBeOff: true in a place Josh can switch off. Left out, the filter is always on there.
 * options.openJson: false reads JSON held as text as plain text, so that only the hidden characters change.
 */
export function lightFilter(value, { extraSecrets = null, keep = null, openJson = true, mayBeOff = false } = {}) {
  const hits = [];
  const seen = new Map();
  // Notes each hit; returns the ones to hide.
  const off = mayBeOff && switchedOff();
  const spansOf = (s) => lightSpans(s, extraSecrets, off);
  const note = (spans, path, s = '') => spans.filter(([from, to, kind]) => {
    if (off && kind !== 'secret') return false;
    const kept = Boolean(keep?.(path, kind, s.slice(from, to)));
    hits.push({ kind, path: [...path], kept });
    return !kept;
  });
  const hide = (s, spans, path) => { const go = note(spans, path, s); return go.length ? cut(s, go) : s; };
  const text = (s, path, key) => {
    if (!s) return s;
    if (shapedSecret(key, s)) return hide(s, [[0, s.length, 'secret']], path);
    if (UUID_RE.test(s)) return s;
    // JSON held as text is opened, so that hiding a number can't break it.
    if (openJson && /^\s*[{[]/.test(s) && s.length < 2_000_000 && WORTH_RE.test(s)) {
      const count = hits.length;
      try {
        const inner = JSON.parse(s, exactNumbers);
        const next = walk(inner, path, key, 1);
        return hits.slice(count).some((h) => !h.kept) ? JSON.stringify(next, null, /^\s*[{[]\s*\n/.test(s) ? 2 : undefined) : s;
      } catch { hits.length = count; }
    }
    const kind = keyKind(key);
    if (kind && (ID_VALUE_RE.test(s) || (kind === 'medicare' && MEDICARE_FIELD_RE.test(s)))) return hide(s, [[0, s.length, kind]], path);
    const spans = spansOf(s);
    if (spans.length) return hide(s, spans, path);
    // A password held under its own name ({ "password": "..." }) has no label inside the text itself.
    if (SECRET_KEY_HINT_RE.test(key) && !PAGE_TOKEN_RE.test(key) && s.length < 4096 && spansOf(`${key}=${JSON.stringify(s)}`).some((sp) => sp[2] === 'secret' && sp[1] > key.length + 1)) {
      return hide(s, [[0, s.length, 'secret']], path);
    }
    return s;
  };
  const asText = (v) => (typeof v === 'string' ? v : (typeof v === 'number' && Number.isInteger(v)) || typeof v === 'bigint' ? String(v) : null);
  const leaf = (v, path, key) => {
    const s = asText(v) ?? (typeof v === 'number' && PASSWORD_FIELD_RE.test(fieldName(key)) ? String(v) : null);
    if (s === null) return v;
    const next = text(s, path, key);
    return next === s ? v : next;
  };
  // A label in one place and its number in the next ({ label: "UMRN", value: "B1234567" }, ["Password", "..."]).
  const pair = (before, now) => {
    const s = asText(now);
    if (typeof before !== 'string' || before.length > 60 || !s || s.length > 200 || !END_LABEL_RE.test(before)) return null;
    if (shapedSecret(before, s)) return [[0, s.length, 'secret']];
    if (UUID_RE.test(s)) return null;
    const lead = `${before.replace(/[\s:=#.*_"'-]+$/, '')}: `;
    const spans = spansOf(lead + s).filter((sp) => sp[1] > lead.length);
    return spans.length ? spans.map(([a, b, kind]) => [Math.max(0, a - lead.length), b - lead.length, kind]) : null;
  };
  // One number split over two neighbours (["UMRN A12", "34567"]): both halves go.
  const split = (a, b) => {
    const s = asText(b);
    if (typeof a !== 'string' || a.length > 200 || !/(?:[A-Za-z]|\d[ -]?)\d$/.test(a) || !s || !/^\d[\d -]{0,11}$/.test(s)) return null;
    for (const gap of ['', ' ']) {
      const at = a.length;
      const sp = spansOf(a + gap + s).find(([from, to, kind]) => kind !== 'secret' && from < at && to > at + gap.length);
      if (sp && !spansOf(a).length) return [[sp[0], at, sp[2]], [0, Math.min(s.length, sp[1] - at - gap.length), sp[2]]];
    }
    return null;
  };
  function walk(v, path = [], key = '', depth = 0) {
    if (v === null || typeof v !== 'object') return leaf(v, path, key);
    if (depth > 200 || JSON.isRawJSON?.(v)) return v;
    if (seen.has(v)) return seen.get(v);
    const list = Array.isArray(v);
    if (!list && typeof v.toJSON === 'function') return v;
    if (ArrayBuffer.isView(v)) return v;
    const out = list ? [] : {};
    seen.set(v, out);
    const entries = Object.entries(v);
    const label = list ? null : entries.find(([k, x]) => LABEL_KEY_RE.test(k) && typeof x === 'string' && END_LABEL_RE.test(x))?.[1];
    const ready = new Map();
    entries.forEach(([k, item], i) => {
      const next = entries[i + 1];
      if (!next) return;
      const parts = split(item, next[1]);
      if (parts) { ready.set(k, hide(item, [parts[0]], [...path, k])); ready.set(next[0], hide(asText(next[1]), [parts[1]], [...path, next[0]])); }
    });
    entries.forEach(([k, item], i) => {
      const here = [...path, k];
      let next;
      if (ready.has(k)) next = ready.get(k);
      else {
        const spans = list ? !WORD_LIST_RE.test(key) && pair(i ? entries[i - 1][1] : null, item) : PAIR_VALUE_RE.test(k) ? pair(label, item) : null;
        next = spans ? hide(asText(item), spans, here) : walk(item, here, list || (keyKind(key) && VALUE_KEY_RE.test(k)) ? key : k, depth + 1);
      }
      if (list) { out.push(next); return; }
      const shown = k.length > 7 ? spansOf(k) : [];
      const name = shown.length ? hide(k, shown, path) : k;
      if (name === '__proto__') Object.defineProperty(out, name, { value: next, enumerable: true, configurable: true, writable: true });
      else out[name] = next;
    });
    return out;
  }
  const next = walk(value);
  const changed = hits.some((h) => !h.kept);
  return { value: changed ? next : value, changed, hits };
}

/** The same for one piece of text. */
export function lightText(text, options) {
  return lightFilter(typeof text === 'string' ? text : String(text ?? ''), options).value;
}

const REASON = { number: 'labelled_patient_number', medicare: 'medicare_number', secret: 'secret' };
/** For places that can only allow or refuse a call: true only for the three kinds. Same shape as checkObjectPatientData. */
export function lightCheck(value, options) {
  const { changed, hits } = lightFilter(value, options);
  return { blocked: changed, tier: 'light', reasons: [...new Set(hits.map((h) => REASON[h.kind]))], s1aCalibrated: true, degraded: false };
}
