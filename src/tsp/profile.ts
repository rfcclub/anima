/**
 * Pinned TSP v1 profile (the subset one agent turn may emit). Pinned means: a change to
 * any field below changes PROFILE_DIGEST, and the profile test fails until the pin is
 * updated on purpose. Transport and rendering live elsewhere.
 */
export const TSP_PROFILE_ID = "tsp/v1" as const;

export type NodeKind = "card" | "row" | "list" | "text" | "button";

export interface WireNode {
  id: string;
  kind: NodeKind;
  props: Record<string, string | number | boolean>;
  children?: WireNode[];
}

export const KIND_PROPS: Readonly<Record<NodeKind, readonly string[]>> = {
  card: ["title", "tone"],
  row: ["justify"],
  list: ["max"],
  text: ["text", "tone"],
  button: ["label", "variant", "action", "target"],
};

/** The only action an agent-supplied button may name. The host resolves the target. */
export const ALLOWED_ACTIONS = ["open_session"] as const;

export const LIMITS = {
  maxBytes: 8192,
  maxNodes: 64,
  maxDepth: 6,
  maxString: 400,
  maxId: 64,
} as const;

const ID_RE = /^[A-Za-z0-9._:-]+$/;
export const isValidId = (id: unknown): id is string =>
  typeof id === "string" && id.length > 0 && id.length <= LIMITS.maxId && ID_RE.test(id);

export function profileDigest(): string {
  const canonical = JSON.stringify({ id: TSP_PROFILE_ID, kinds: KIND_PROPS, actions: ALLOWED_ACTIONS, limits: LIMITS });
  return new Bun.CryptoHasher("sha256").update(canonical).digest("hex");
}

/** Pinned digest of the profile above. */
export const PROFILE_DIGEST = "ab9dffa681c248db348361777b3116e1ce4a7403fde7d9ac6f3f1ddf88ec609c";
