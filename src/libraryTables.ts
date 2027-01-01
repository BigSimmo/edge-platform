import { CHART_NOTICE } from "./libraryCharts";
import { PASSAGE_NOTICE } from "./withheldPassages";

/**
 * Hides every table row in library text, whether the library stored it as a table or as loose lines. No table has been
 * proven to match its original yet, so all of them are hidden. The tool gateway uses the same rule.
 * A line can't always be told from a table cell. Where it can't, and it carries numbers, it is hidden.
 */
const TABLE_HEAD = /^#{1,6}\s*(?:\[Section:\s*)?(?:Stitched\b.*\b)?Table\b/i;
const TABLE_NUMBER = /\d/;
const TABLE_UNIT = /^(?:\d[\d.,:/x%+-]*|[<>=~±≤≥-]+\d?[\d.,/-]*|mg|mcg|microg(?:rams?)?|micrograms?|g|kg|ml|l|mmol|units?|iu|hours?|hrs?|h|mins?|minutes?|days?|weeks?|months?|years?|bd|tds|qid|od|nocte|mane|prn|daily|po|im|iv|sc|sl|pr|stat|tablets?|tabs?|caps?|max|min|to|or|nil|na|n\/a|yes|no|x)$/i;
const TABLE_PROSE = /\b(?:the|and|of|for|with|is|are|be|if|should|must|then|by|from|that|this|when|who|has|have|was|were|been|not|may|can|will|at|in|on|as|an?)\b/i;
const TABLE_BULLET = /^(?:[-*•·■§▪●○o\uf0b7]\s|\d{1,2}[.)]\s)/;
const TABLE_DOSE = /\d\s*(?:mg|mcg|microg\w*|g|kg|ml|l|units?|iu|m?mol|meq|%|hours?|hrs?|h|min(?:ute)?s?|days?|weeks?|months?|sprays?|puffs?|tablets?)\b/i;
const TABLE_WARNING = /\b(?:do not|don't|never|not|avoid|max(?:imum)?|exceed|caution|warning|contra-?indicat\w*|monitor\w*|unless|only|stop|cease|withhold|danger|no more than|beware|reduce|risk|review|check)\b/i;
const tableKey = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
const isPipeRow = (t: string): boolean => /\S\s*(?<!\|)\|(?!\|)\s*\S|^\||\|$/.test(t) || /<\/?(?:table|tr|td|th)\b/i.test(t) || /\bCol(?:umn)?\s?\d{1,2}:/.test(t) || /\S\t+\S/.test(t.replace(/^[^\p{L}\p{N}]*\t/u, "")) || /\S {3,}\S.* {3,}\S/.test(t);
const PHONE_LINE = /\b(?:phone|ph|tel|telephone|fax|ext|mobile|call|pager)\b|^\D*(?:1[38]00|13 ?\d\d|\(?0\d\)?)[\d ]{5,}\D*$/i;
const isSourceLine = (s: string): boolean => /^\[Source: [^|\]]+(?: \| [^|\]]*){1,5}\]$/.test(s) && !TABLE_DOSE.test(s);
function isNumberRow(t: string): boolean {
  if (/^[-*•\uf0b7o]\s/.test(t) && /[a-z]{3}/i.test(t) || PHONE_LINE.test(t)) return false;
  const words = t.replace(/^[-*•\s]+/, "").split(/\s+/);
  const nums = words.filter((w) => TABLE_NUMBER.test(w)).length;
  return nums >= 3 && !TABLE_PROSE.test(t) && words.filter((w) => TABLE_UNIT.test(w.replace(/[(),;]/g, ""))).length * 5 >= words.length * 2;
}
export function withholdTables(text: string): { text: string; withheld: number } {
  const lines = text.split("\n"), n = lines.length, hide = new Uint8Array(n);
  const t = lines.map((l) => l.trim());
  const own = (s: string): boolean => s === "" || s.includes(PASSAGE_NOTICE) || s.includes(CHART_NOTICE);
  const frame = (s: string): boolean => /^(?:#{1,6}\s|Library: |```|---+$|!\[)/.test(s) || isSourceLine(s);
  const cells = new Set<string>(), rows = new Set<string>();
  let table = false;
  for (let i = 0; i < n; i++) {
    const s = t[i];
    if (own(s)) continue;
    if (/^#{1,6}\s/.test(s)) { table = TABLE_HEAD.test(s); if (!isPipeRow(s)) continue; }
    if (/^Library: /.test(s) || isSourceLine(s)) continue;
    if (isPipeRow(s)) {
      hide[i] = 1;
      const cs = s.split(/\||<br ?\/?>|\t/).map(tableKey).filter((c) => c.length > 1);
      for (const c of cs) cells.add(c);
      if (cs.length > 1) rows.add(cs.join(""));
    } else if (table || (n > 1 || /[a-z]{3}/i.test(s)) && isNumberRow(s)) hide[i] = 2;
  }
  // An open HTML cell or row hides everything up to its closing tag; a closing tag with no opening one hides what came before it.
  for (const step of [1, -1]) {
    let open = false;
    for (let i = step > 0 ? 0 : n - 1; i >= 0 && i < n; i += step) {
      const tags = t[i].match(/<\/?(?:table|tr|td|th)\b/gi);
      if (tags) { const end = tags[step > 0 ? tags.length - 1 : 0].toLowerCase(); open = step > 0 ? end !== "</table" : end !== "<table"; }
      else if (/^(?:#{1,6}\s|Library: )/.test(t[i])) open = false;
      else if (open && !hide[i] && !own(t[i])) hide[i] = 3;
    }
  }
  // Lines wrapped inside a row.
  let last = -9, gap: number[] = [];
  for (let i = 0; i < n; i++) {
    if (hide[i] === 1) { if (gap.length <= 3 && last >= 0) for (const g of gap) hide[g] = 3; last = i; gap = []; }
    else if (!own(t[i])) { if (frame(t[i])) last = -9; gap.push(i); if (gap.length > 3) last = -9; }
  }
  // Cut ends: a search piece can start or stop inside a cell, so its first or last line, touching a row, may be the rest of it.
  const filled: number[] = [];
  for (let i = 0; i < n; i++) if (t[i] !== "" && !isSourceLine(t[i])) filled.push(i);
  const ends: [number, number][] = filled.length > 1 ? [[filled[0], filled[1]], [filled[filled.length - 1], filled[filled.length - 2]]] : [];
  for (const [end, beside] of ends) if (hide[beside] === 1 && !hide[end] && !own(t[end]) && !frame(t[end]) && !/^[A-Z].*[a-z)][.:]$/.test(t[end])) hide[end] = 3;
  // Cells stored as one short line each, and lines repeating a cell of a table in the same text.
  const runs = (most: number, least: number, mark: RegExp, listed: boolean) => {
    let run: number[] = [];
    const close = () => {
      if (run.length >= least && run.filter((i) => mark.test(t[i])).length >= 2) for (const i of run) hide[i] ||= 4;
      run = [];
    };
    for (let i = 0; i < n; i++) {
      if (t[i] === "") continue;
      if (!own(t[i]) && !frame(t[i]) && t[i].length <= most && !/[a-z][.!?]$/i.test(t[i]) && (listed || !TABLE_BULLET.test(t[i]))) run.push(i); else close();
    }
    close();
  };
  runs(32, 4, TABLE_NUMBER, true);
  runs(48, 3, TABLE_DOSE, false);
  let prev = -1;
  for (let i = 0; i < n; i++) {
    if (own(t[i]) || frame(t[i]) || hide[i]) continue;
    const k = tableKey(t[i]);
    if (rows.has(k)) { hide[i] = 5; if (prev >= 0) hide[prev] ||= 5; prev = i; } else if (k.length > 1 && cells.has(k)) { if (TABLE_NUMBER.test(k) || prev >= 0) { hide[i] = 5; if (prev >= 0) hide[prev] ||= 5; } prev = i; } else prev = -1;
  }
  // A row's cells run together on one ordinary line.
  if (cells.size > 3) for (let i = 0; i < n; i++) {
    if (hide[i] || own(t[i]) || frame(t[i]) || t[i].length > 3000) continue;
    const words = t[i].split(/\s+/).map(tableKey).filter(Boolean);
    let found = 0, covered = 0;
    for (let w = 0; w < words.length; ) {
      let size = 0;
      for (let to = Math.min(words.length, w + 12); to > w && !size; to--) { const k = words.slice(w, to).join(""); if (k.length > 1 && cells.has(k)) size = to - w; }
      if (size) { found++; covered += size; }
      w += size || 1;
    }
    if (found >= 3 && covered * 10 >= words.length * 7) hide[i] = 6;
  }
  // A dose must not stay when a warning beside it was hidden.
  const loose = hide.slice();
  for (const step of [-1, 1]) {
    let near = 0;
    for (let i = step > 0 ? 0 : n - 1; i >= 0 && i < n; i += step) {
      if (t[i] === "") continue;
      if (loose[i] && TABLE_WARNING.test(t[i])) near = 2;
      else if (frame(t[i])) near = 0;
      else if (!loose[i] && !own(t[i]) && near > 0) {
        near--;
        if (TABLE_DOSE.test(t[i]) && !/^\W*(?:do not|don't|never|avoid|stop|cease|caution|warning)\b/i.test(t[i])) hide[i] = 7;
      }
    }
  }
  const out: string[] = []; let withheld = 0, lastOut = "";
  for (let i = 0; i < n; i++) {
    if (!hide[i]) { out.push(lines[i]); if (t[i]) lastOut = t[i]; continue; }
    withheld += 1;
    if (lastOut !== PASSAGE_NOTICE) { out.push(PASSAGE_NOTICE); lastOut = PASSAGE_NOTICE; }
  }
  return withheld ? { text: out.join("\n"), withheld } : { text, withheld: 0 };
}

const TABLE_TYPE = /^(?:html_?|md_?|markdown_?|stitched_?)?tables?(?:_?(?:rows?|cells?|chunks?|summary|markdown|csv))?$/i;
/** Whether the library itself calls this passage a table. */
export const isTablePassage = (...scopes: unknown[]): boolean =>
  scopes.some((scope) => !!scope && typeof scope === "object" && Object.entries(scope).some(([key, value]) =>
    /^(?:chunk_?type|type|kind|content_?type|block_?type)$/i.test(key) && typeof value === "string" && TABLE_TYPE.test(value.trim())));
