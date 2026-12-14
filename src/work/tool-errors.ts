/**
 * Shared validation-error constants and formatters for work tools (rfcclub/anima#277).
 *
 * Kept dependency-free so tool implementations (`tools.ts`, `publish.ts`) never depend on
 * the argument-repair learner (`arg-repairs.ts`). Both sides import the same exact shapes.
 */

export const WORK_KEY_ERRORS = {
  bash: "Error: bash needs a command (string)",
  read: "Error: read needs a path (string)",
  writePath: "Error: write needs a path (string)",
  writeContent: "Error: write needs content (string)",
  edit: "Error: edit needs path, old_string and new_string (strings)",
} as const;

export function formatUnknownPublishAction(action: unknown): string {
  return `Error: unknown publish action ${JSON.stringify(String(action ?? ""))}; use push or open_pr`;
}

export function formatInvalidPathForm(tool: string, path: string): string {
  return `Error: ${tool} path must be a work-tree file path, not a URI (${path})`;
}

export function formatShapeRejection(opts: {
  tool: string;
  kind: "key" | "enum" | "path-form";
  field: string;
  rejected: string;
}): string {
  return `Error: invalid ${opts.kind} for ${opts.tool}.${opts.field}: ${JSON.stringify(opts.rejected)}`;
}
