import { ALLOWED_ACTIONS, KIND_PROPS, LIMITS, TSP_PROFILE_ID, isValidId, type NodeKind } from "./profile";
import type { PanelEnvelope } from "./panel";

type Reason = "malformed" | "oversized" | "stale" | "unsupported";
export type Verdict = { ok: true; panel: PanelEnvelope } | { ok: false; reason: Reason; detail: string };

const bad = (reason: Reason, detail: string): Verdict => ({ ok: false, reason, detail });
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export interface ValidateContext {
  /** Latest revision the host knows for this session. A lower one is stale. */
  currentRevision: number;
}

export function validatePanel(input: unknown, ctx: ValidateContext): Verdict {
  if (!isObj(input)) return bad("malformed", "not an object");
  let size: number;
  try { size = new TextEncoder().encode(JSON.stringify(input)).length; } catch { return bad("malformed", "not serializable"); }
  if (size > LIMITS.maxBytes) return bad("oversized", `${size} bytes`);
  if (input.profile !== TSP_PROFILE_ID) return bad("unsupported", "profile");
  if (typeof input.agent !== "string" || !isValidId(input.sessionId) || typeof input.fallbackText !== "string" || !input.fallbackText) {
    return bad("malformed", "envelope fields");
  }
  if (!Number.isInteger(input.revision) || (input.revision as number) < 0) return bad("malformed", "revision");
  if ((input.revision as number) < ctx.currentRevision) return bad("stale", `revision ${input.revision} < ${ctx.currentRevision}`);

  const seen = new Set<string>();
  let nodes = 0;
  const walk = (n: unknown, depth: number): Verdict | null => {
    if (depth > LIMITS.maxDepth) return bad("oversized", "depth");
    if (++nodes > LIMITS.maxNodes) return bad("oversized", "nodes");
    if (!isObj(n) || !isValidId(n.id) || !isObj(n.props)) return bad("malformed", "node");
    if (seen.has(n.id)) return bad("malformed", `duplicate id ${n.id}`);
    seen.add(n.id);
    if (typeof n.kind !== "string" || !Object.hasOwn(KIND_PROPS, n.kind)) return bad("unsupported", `kind ${String(n.kind)}`);
    const allowed = KIND_PROPS[n.kind as NodeKind];
    for (const [k, v] of Object.entries(n.props)) {
      if (!allowed.includes(k)) return bad("unsupported", `prop ${k}`);
      if (typeof v === "string") {
        if (v.length > LIMITS.maxString) return bad("oversized", `prop ${k}`);
      } else if (typeof v !== "number" && typeof v !== "boolean") return bad("malformed", `prop ${k}`);
    }
    if (n.kind === "button") {
      if (!(ALLOWED_ACTIONS as readonly unknown[]).includes(n.props.action)) return bad("unsupported", "action");
      if (!isValidId(n.props.target)) return bad("malformed", "target");
    }
    if (n.children !== undefined) {
      if (!Array.isArray(n.children)) return bad("malformed", "children");
      for (const c of n.children) {
        const r = walk(c, depth + 1);
        if (r) return r;
      }
    }
    return null;
  };
  const failure = walk(input.root, 1);
  return failure ?? { ok: true, panel: input as unknown as PanelEnvelope };
}
