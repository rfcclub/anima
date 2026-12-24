// Reasoning blocks of earlier replies are stored with conversation memories. They must not
// come back as context, so they are removed from what a tenant is sent. A block counts only
// where a reply can start (start of text or line, after a role label, start of a JSON
// string), so a tag mentioned in prose stays.
const TAG = String.raw`<think(?:ing)?>`;
const ROLE = String.raw`(?:[Uu][Ss][Ee][Rr]|[Aa][Ss][Ss][Ii][Ss][Tt][Aa][Nn][Tt]|[Hh][Uu][Mm][Aa][Nn]):`;
const LABEL = String.raw`(?:\*\*${ROLE}\*\*|${ROLE})`;
const START = String.raw`(?<=(?:^|\n|\\n|${LABEL}|:[ \t]*")[ \t]*)`;
const OPEN = String.raw`<(think|thinking)>`;
const ENTRY = String.raw`\r?\n- \[[\w-]{2,}\] `; // a memory list entry, not a "- [x]" checklist

// "<think> is a tag" (a space, then words) or a backticked tag is prose, not a block.
const NOT_PROSE = String.raw`(?!\`|[ \t]+(?!\\n)[^ \t\r\n])`;
// Inside a JSON string: the string just started, the line break before is escaped, or the
// one after the tag is. Such a match never passes the closing quote.
const JSON_PLACE = String.raw`(?:(?<=(?::[ \t]*"|\\n(?:${LABEL})?)[ \t]*)|(?=${TAG}[ \t]*\\n))`;
const IN_JSON = new RegExp(START + JSON_PLACE + OPEN + NOT_PROSE + String.raw`(?:\\.|(?!</\1>)[^"\\\n])*(?:</\1>)?`, "g");
const ONE_LINE = new RegExp(START + OPEN + String.raw`[^\n]*?</\1>`, "g");
// Where a block that was cut off ends: the next list entry, heading or speaker.
const BOUNDARY = String.raw`${ENTRY}|\r?\n#{1,6} |\r?\n(?:User|Assistant|Human):`;
const NEXT_OPEN = String.raw`${TAG}\r?\n|\r?\n(?:${LABEL}[ \t]*)?${TAG}`;
// A block opened inside a stored list entry belongs to that entry, so the next entry ends it.
// A block opened elsewhere may hold memory-shaped lines, because raw text alone cannot tell
// those from a later entry.
const OWNED = String.raw`(?<=(?:^|\n)- \[[\w-]{2,}\] (?:${LABEL}[ \t]*)?)`;
// Closing tag alone on its line: the reasoning may contain headings or speaker lines.
const OWN_LINE_CLOSE = String.raw`(?<=\n[ \t]*)</\1>[ \t]*(?=\r?\n|$)`;
const CLOSED_OWN_LINE_OWNED = new RegExp(START + OWNED + OPEN + NOT_PROSE + String.raw`(?:(?!</\1>|${ENTRY}|${NEXT_OPEN})[\s\S])*?` + OWN_LINE_CLOSE, "g");
const CLOSED_OWN_LINE = new RegExp(START + String.raw`(?<!${OWNED.slice(4, -1)})` + OPEN + NOT_PROSE + String.raw`(?:(?!</\1>|${NEXT_OPEN})[\s\S])*?` + OWN_LINE_CLOSE, "g");
// Closing tag inside a line: only if nothing that could end a cut block lies in between.
const CLOSED_IN_LINE = new RegExp(START + OPEN + NOT_PROSE + String.raw`(?:(?!</\1>|${BOUNDARY}|${NEXT_OPEN})[\s\S])*?(?<!\`)</\1>`, "g");
// Cut off before the closing tag.
const UNCLOSED = new RegExp(START + OPEN + NOT_PROSE + String.raw`(?:(?!</\1>|${BOUNDARY})[\s\S])*`, "g");

export function stripReasoning(text: string): string {
  if (!text.includes("<think")) return text;
  return text.replace(IN_JSON, "").replace(ONE_LINE, "").replace(CLOSED_OWN_LINE_OWNED, "").replace(CLOSED_OWN_LINE, "").replace(CLOSED_IN_LINE, "").replace(UNCLOSED, "");
}

/** The same value with every string cleaned; the shape does not change. */
export function stripReasoningDeep<T>(value: T): T {
  if (typeof value === "string") return stripReasoning(value) as T;
  if (Array.isArray(value)) return value.map((item) => stripReasoningDeep(item)) as T;
  if (value === null || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, stripReasoningDeep(item)])) as T;
}
