export type ReflectionAction =
  | { type: "rest" }
  | { type: "message-agent"; targetId: string; content: string }
  | { type: "schedule-event"; title: string; roomId: string; at: number }
  | { type: "start-mission"; name: string; brief: string }
  | { type: "post-agora"; content: string; tags: string[] }
  | { type: "move"; disposition: "wander" | "home" | "seek"; target?: string }
  | { type: "convene-meeting"; topic: string; agenda: string; invite: string[]; stakes: "normal" | "decision" }
  | { type: "join-meeting"; meetingId: string }
  | { type: "speak"; meetingId: string; close?: boolean }
  | { type: "expedition"; target: "machine" | "world" };

export function parseReflectionAction(text: string): ReflectionAction | null {
  const json = extractJsonObject(text);
  if (!json) return null;
  try {
    const parsed = JSON.parse(json) as Record<string, unknown>;
    if (parsed.type === "rest") return { type: "rest" };
    if (
      parsed.type === "message-agent" &&
      typeof parsed.targetId === "string" &&
      parsed.targetId.trim() !== "" &&
      typeof parsed.content === "string" &&
      parsed.content.trim() !== ""
    ) {
      return { type: "message-agent", targetId: parsed.targetId, content: parsed.content };
    }
    if (
      parsed.type === "post-agora" &&
      typeof parsed.content === "string" &&
      parsed.content.trim() !== ""
    ) {
      const tags = Array.isArray(parsed.tags)
        ? parsed.tags.filter((tag): tag is string => typeof tag === "string")
        : ["reflection"];
      return { type: "post-agora", content: parsed.content, tags };
    }
    if (parsed.type === "move") {
      const disposition = ["wander", "home", "seek"].includes(String(parsed.disposition))
        ? (String(parsed.disposition) as "wander" | "home" | "seek")
        : "wander";
      return {
        type: "move",
        disposition,
        target: typeof parsed.target === "string" ? parsed.target : undefined,
      };
    }
    if (parsed.type === "convene-meeting") {
      if (typeof parsed.topic !== "string" || !parsed.topic.trim()) return null;
      return {
        type: "convene-meeting",
        topic: parsed.topic,
        agenda: typeof parsed.agenda === "string" ? parsed.agenda : "",
        invite: Array.isArray(parsed.invite) ? parsed.invite.filter((i: unknown) => typeof i === "string") : [],
        stakes: parsed.stakes === "decision" ? "decision" : "normal",
      };
    }
    if (parsed.type === "join-meeting") {
      if (typeof parsed.meetingId !== "string") return null;
      return { type: "join-meeting", meetingId: parsed.meetingId };
    }
    if (parsed.type === "speak") {
      if (typeof parsed.meetingId !== "string") return null;
      return { type: "speak", meetingId: parsed.meetingId, close: parsed.close === true };
    }
    if (parsed.type === "expedition") {
      if (parsed.target !== "machine" && parsed.target !== "world") return null;
      return { type: "expedition", target: parsed.target };
    }
  } catch {
    return null;
  }
  return null;
}

function extractJsonObject(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) return trimmed;
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced?.[1]) return extractJsonObject(fenced[1]);
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) return trimmed.slice(start, end + 1);
  return null;
}
