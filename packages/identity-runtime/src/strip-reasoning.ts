// Reasoning blocks of earlier replies are stored with conversation memories. They must not
// come back as context, so they are removed from what a tenant is sent. A block counts only
// where a reply can start (start of text or line, after a role label, start of a JSON
// string), so a tag mentioned in prose stays.
const TAG = String.raw`<think(?:ing)?>`;
const LABEL = String.raw`(?:User|Assistant|Human):`;
const START = String.raw`(?<=(?:^|\n|\\n|${LABEL}|:[ \t]*")[ \t]*)`;
const OPEN = String.raw`<(think|thinking)>`;
const ENTRY = String.raw`\n- \[[\w-]{2,}\] `; // a memory list entry, not a "- [x]" checklist

// Inside a JSON string: the string just started, the line break before is escaped, or the
// one after the tag is. Such a match never passes the closing quote.
const JSON_PLACE = String.raw`(?:(?<=(?::[ \t]*"|\\n(?:${LABEL})?)[ \t]*)|(?=${TAG}\\n))`;
const IN_JSON = new RegExp(START + JSON_PLACE + OPEN + String.raw`(?![ \t\`])(?:\\.|(?!</\1>)[^"\\\n])*(?:</\1>)?`, "g");
// Closed block in plain text: the closing tag starts or ends a line, within the same list entry.
const CLOSED = new RegExp(START + OPEN + String.raw`(?![ \t\`])(?:(?!</\1>|${ENTRY}|${TAG}\n|\n(?:${LABEL}[ \t]*)?${TAG})[\s\S])*?(?:(?<=\n[ \t]*)</\1>|</\1>(?=[ \t]*(?:\n|$)))`, "g");
// Cut off before the closing tag: stop at the next entry, heading or speaker.
const LABELLED = String.raw`(?<=${LABEL}[ \t]*${TAG})(?![ \t\`])`;
const UNCLOSED = new RegExp(START + OPEN + String.raw`(?:\n|${LABELLED})(?:(?!${ENTRY}|\n#{1,6} |\n${LABEL})[\s\S])*`, "g");
const ONE_LINE = new RegExp(START + OPEN + String.raw`[^\n]*?</\1>`, "g");

export function stripReasoning(text: string): string {
  if (!text.includes("<think")) return text;
  return text.replace(IN_JSON, "").replace(CLOSED, "").replace(UNCLOSED, "").replace(ONE_LINE, "");
}

/** The same value with every string cleaned; the shape does not change. */
export function stripReasoningDeep<T>(value: T): T {
  if (typeof value === "string") return stripReasoning(value) as T;
  if (Array.isArray(value)) return value.map((item) => stripReasoningDeep(item)) as T;
  if (value === null || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, stripReasoningDeep(item)])) as T;
}
