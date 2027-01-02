/**
 * A push that GitHub refuses because the App lacks a permission (for example `workflows` for a commit that edits
 * `.github/workflows/`). A retry cannot fix it, so the host blocks the order instead of counting it as "no change" (#1521).
 */

/** Leads the message the GitHub tool returns for such a refusal; the order runner looks for it in the session's note. */
export const PUSH_REFUSED_MARKER = "push refused (missing permission)";

/** Returns the text to show a person when git's push output names a missing permission, or null for any other failure. */
export function pushRefusalFromGit(output: string): string | null {
  const text = output.replace(/\s+/g, " ").trim();
  if (/refusing to allow .{0,60}to (?:create or )?update workflow .{0,200}without [`'"]?workflows[`'"]? permission/i.test(text)) {
    return `${PUSH_REFUSED_MARKER}: the GitHub App lacks the \`workflows\` permission, which a commit that changes a workflow file needs. Publish this change by hand or grant the permission.`;
  }
  const named = /without [`'"]?([a-z_:-]+)[`'"]? permission/i.exec(text);
  if (named) {
    return `${PUSH_REFUSED_MARKER}: the GitHub App lacks the \`${named[1]}\` permission. Publish this change by hand or grant the permission.`;
  }
  if (/resource not accessible by integration|permission to \S+ denied|insufficient permission/i.test(text)) {
    return `${PUSH_REFUSED_MARKER}: GitHub denied the push for the App's permissions. Publish this change by hand or grant the permission.`;
  }
  return null;
}

/** True when a session note or reason carries the refusal marker. */
export function hasPushRefusal(text: string | null | undefined): boolean {
  return Boolean(text && text.includes(PUSH_REFUSED_MARKER));
}

/** The refusal sentence (from the marker to the end of its line), or null when the text carries none. */
export function pushRefusalText(text: string | null | undefined): string | null {
  if (!text) return null;
  const at = text.indexOf(PUSH_REFUSED_MARKER);
  if (at < 0) return null;
  return text.slice(at).split("\n")[0]!.slice(0, 300);
}
