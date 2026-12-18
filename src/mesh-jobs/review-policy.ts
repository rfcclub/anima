/**
 * The read side of a review turn (#725): which policy it runs under and which directory, if any, it may read.
 *
 * Kept out of the CLI entry point so it can be exercised without a provider, a session store or a server: a
 * reviewer must be able to open the code at the reviewed head and must never be able to change it.
 */
import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { headlessReviewTools } from "../cartridge/headless-profile";
import type { ToolPolicy } from "../config/types";
import { applySessionProfile } from "../tools/github-actions";

/** The read-only checkout of the reviewed head a review turn reads (#725): an absolute, existing directory, else
 *  nothing. The job consumer chooses it; anything else — a relative path, `..`, a backslash, a file — grants no
 *  reads at all.
 *
 *  The value is checked lexically and then canonicalized, and the canonical path is what the policy enforcer
 *  compares against: a symlink cannot widen what is granted, and no value that walks out of the tree is ever opened. */
export function readReviewTree(value: string | boolean | undefined): string | undefined {
  if (typeof value !== "string" || value === "" || /[\n\r\0]/.test(value)) return undefined;
  // A backslash is not a separator on this host: accepting one would resolve a path nothing here opened.
  if (value.includes("\\") || !isAbsolute(value) || value.split(/[\\/]/).includes("..")) return undefined;
  try {
    const real = realpathSync(value);
    return statSync(real).isDirectory() ? real : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The policy of a review turn: the reviewer's configured tools cut down to the review set, plus — only when there
 * is a checkout — read access to it and `block` enforcement, so a write to the tree is refused rather than logged.
 * `bash` stays out of the tree on purpose: it would let the turn write through a shell.
 */
export function reviewTurnPolicy(policy: ToolPolicy, reviewTree: string | undefined): ToolPolicy {
  const tools = headlessReviewTools(policy.allowedTools ?? []);
  return applySessionProfile({
    ...policy,
    // With a checkout, `bash` is withheld outright: a shell can reach the tree through any allowed root that contains
    // it (or a `cd`), and pattern checks are not a sandbox. Reads go through read/grep/glob (rfcclub/anima#729 review).
    allowedTools: reviewTree ? tools.filter((tool) => tool !== "bash") : tools,
    ...(reviewTree ? {
      readOnlyRoots: [...(policy.readOnlyRoots ?? []), reviewTree],
      enforce: "block" as const,
    } : {}),
  }, "review");
}
