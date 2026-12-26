import { BUBBLE_MAX_CHARS } from "./constants";

type Measure = (text: string) => number;
const segmenter = typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : undefined;

function letters(text: string): string[] {
  if (segmenter) return Array.from(segmenter.segment(text), p => p.segment);
  // On older browsers keep a possible combining sequence intact, even
  // if a whole non-ASCII run must fall back to the compact marker.
  return /^[ -~]*$/.test(text) ? Array.from(text) : [text];
}

/** Only used once the full name fails to fit. Keep the self suffix intact. */
export function shortenName(name: string, suffix: string, measure: Measure, width: number): string {
  const units = letters(name);
  while (units.length > 1) {
    units.pop();
    const candidate = units.join("") + "…" + suffix;
    if (measure(candidate) <= width) return candidate;
  }
  return suffix ? "You" : "";
}

/** Without native grapheme segmentation, spaces still separate words.
 * Only break within simple runs, as for room signs. An unfamiliar cluster
 * makes its word atomic, never the entire message. Count code points
 * conservatively so one long complex word cannot bypass the preview limit. */
function legacySpeech(text: string): string[] {
  const truncated = Array.from(text).length > BUBBLE_MAX_CHARS;
  let remaining = BUBBLE_MAX_CHARS - (truncated ? 1 : 0);
  const units: string[] = [];
  for (const word of text.split(/( )/)) {
    const simple = /^[ -~…\p{Unified_Ideograph}\p{Symbol}]+$/u.test(word) &&
      !/[\p{Regional_Indicator}\p{Emoji_Modifier}\p{Grapheme_Extend}]/u.test(word);
    const points = Array.from(word);
    if (simple) units.push(...points.slice(0, remaining));
    else if (points.length <= remaining) units.push(word);
    remaining -= points.length;
    if (remaining <= 0) break;
  }
  if (truncated) {
    if (units.at(-1) === " ") units.pop();
    units.push("…");
  }
  return units;
}

/** Prefer a word boundary, but also handle a long single word, CJK and emoji.
 * Every returned row includes room for its ellipsis when clipped. */
export function speechLines(text: string, measure: Measure, width = 196): string[] {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return [];
  const units = segmenter ? letters(clean) : legacySpeech(clean);
  if (units.length > BUBBLE_MAX_CHARS) units.splice(BUBBLE_MAX_CHARS - 1, Infinity, "…");
  const lines: string[] = [];
  while (units.length && lines.length < 4) {
    let count = 0, space = 0, line = "";
    while (count < units.length && measure(line + units[count]) <= width) {
      if (units[count] === " ") space = count;
      line += units[count++];
    }
    // A legacy unit may be an entire word. Replace only that unit and
    // keep wrapping the rest, even when the first token is too wide.
    if (!count && !segmenter && units[0] !== "…" && measure("…") <= width) {
      units[0] = "…";
      continue;
    }
    if (!count || (lines.length === 3 && count < units.length)) {
      while (count && measure(units.slice(0, count).join("") + "…") > width) count--;
      if (count || measure("…") <= width) lines.push(units.slice(0, count).join("").trimEnd() + "…");
      break;
    }
    if (count < units.length && space && units[count] !== " ") count = space;
    lines.push(units.splice(0, count).join("").trimEnd());
    if (units[0] === " ") units.shift();
  }
  return lines;
}
