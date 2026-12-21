import { readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { extractResolvedImports, listSourceFiles } from "./scan-imports";

/** Server-layer directories (under src/) that src/ui/** must not import. */
export const UI_FORBIDDEN_DIRS = ["agents", "tools", "memory", "continuity", "evaluation"] as const;

export interface UiBoundaryViolation {
  file: string;
  line: number;
  specifier: string;
  target: string;
}

function isForbiddenTarget(rel: string): boolean {
  const parts = rel.split(sep);
  return parts[0] === "src" && (UI_FORBIDDEN_DIRS as readonly string[]).includes(parts[1]);
}

/** Resolved-path check for one file's source. `root` is the repo root; output paths are repo-relative. */
export function findUiBoundaryViolationsInSource(source: string, file: string, root: string): UiBoundaryViolation[] {
  const out: UiBoundaryViolation[] = [];
  for (const imp of extractResolvedImports(source, file)) {
    const target = relative(root, imp.resolved);
    if (isForbiddenTarget(target)) {
      out.push({ file: relative(root, file), line: imp.line, specifier: imp.specifier, target });
    }
  }
  return out;
}

export function findUiBoundaryViolations(root: string): UiBoundaryViolation[] {
  return listSourceFiles(join(root, "src", "ui")).flatMap((f) =>
    findUiBoundaryViolationsInSource(readFileSync(f, "utf-8"), f, root),
  );
}

export function formatUiBoundaryViolation(v: UiBoundaryViolation): string {
  return `${v.file}:${v.line} imports forbidden ${v.target} (${v.specifier})`;
}
