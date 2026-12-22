import { describe, test, expect } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { extractBareImports, extractResolvedImports, listSourceFiles } from "./scan-imports";

const ROOT = join(import.meta.dir, "..", "..");

// Direction:
//   packages/identity-runtime  ->  src/identity-runtime/contract, src/identity-runtime/agent-identity-store.ts,
//                                  src/identity-runtime/substrate-load.ts, src/memory, src/providers, src/shared-knowledge
//   src/identity-runtime       ->  never packages/identity-runtime
// Shared src/identity-runtime modules are traced transitively so they cannot reach unallowlisted src/ modules.
// Legacy src/ directories (src/memory, src/providers, src/shared-knowledge) stop transitive tracing.
const LEGACY_ALLOWED_SRC_DIRS = [
  join("src", "memory"),
  join("src", "providers"),
  // The identity-runtime process is where a tenant's direct-recall policy runs,
  // including bruno's `rag` source: that source reads the colony's shared-knowledge
  // index, which lives on this machine (rfcclub/anima#822).
  join("src", "shared-knowledge"),
];
const SHARED_IDENTITY_RUNTIME_ALLOWLIST = [
  join("src", "identity-runtime", "contract"),
  join("src", "identity-runtime", "agent-identity-store.ts"),
  // Shared path-rewrite and substrate-load helpers used by the tenant runtime;
  // imports ./contract/types, node built-ins, glob, and js-yaml.
  join("src", "identity-runtime", "substrate-load.ts"),
];
const ALLOWED_SRC_FROM_PACKAGE = [
  ...LEGACY_ALLOWED_SRC_DIRS,
  ...SHARED_IDENTITY_RUNTIME_ALLOWLIST,
];
const PACKAGE_DIR = join("packages", "identity-runtime");
const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts"];

function within(rel: string, dir: string): boolean {
  return rel === dir || rel.startsWith(dir + sep);
}

function defaultResolveFile(resolved: string): string | undefined {
  const candidates = [
    resolved,
    ...SOURCE_EXTENSIONS.map((ext) => resolved + ext),
    ...SOURCE_EXTENSIONS.map((ext) => join(resolved, "index" + ext)),
  ];
  if (resolved.endsWith(".js") || resolved.endsWith(".mjs") || resolved.endsWith(".cjs")) {
    const stem = resolved.slice(0, resolved.lastIndexOf("."));
    candidates.push(...SOURCE_EXTENSIONS.map((ext) => stem + ext));
  }
  return candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
}

/** Imports in a src/identity-runtime file that resolve into the service package. */
export function upwardViolations(source: string, file: string) {
  return extractResolvedImports(source, file).filter((i) => within(relative(ROOT, i.resolved), PACKAGE_DIR));
}

/** Imports in a package file that resolve into src/ outside the allowed modules. */
export function downwardViolations(source: string, file: string) {
  return extractResolvedImports(source, file).filter((i) => {
    const rel = relative(ROOT, i.resolved);
    return within(rel, "src") && !ALLOWED_SRC_FROM_PACKAGE.some((d) => within(rel, d));
  });
}

export interface TransitiveViolation {
  file: string;
  line: number;
  target: string;
  chain: string[];
}

/**
 * Trace relative imports transitively from `entryFiles` through shared
 * `src/identity-runtime` allowlist entries, stopping at legacy directory
 * entries (`src/memory`, `src/providers`, `src/shared-knowledge`).
 */
export function transitiveDownwardViolations(
  entryFiles: string[],
  options: {
    readFile?: (file: string) => string;
    resolveFile?: (resolved: string) => string | undefined;
    root?: string;
  } = {},
): TransitiveViolation[] {
  const root = options.root ?? ROOT;
  const readFile = options.readFile ?? ((file: string) => readFileSync(file, "utf-8"));
  const resolveFile = options.resolveFile ?? defaultResolveFile;
  const visited = new Set<string>();
  const violations: TransitiveViolation[] = [];
  const queue: Array<{ file: string; chain: string[] }> = entryFiles.map((file) => ({
    file,
    chain: [relative(root, file)],
  }));

  while (queue.length > 0) {
    const { file, chain } = queue.shift()!;
    if (visited.has(file)) continue;
    visited.add(file);
    const source = readFile(file);
    for (const imp of extractResolvedImports(source, file)) {
      const targetFile = resolveFile(imp.resolved);
      const rel = relative(root, targetFile ?? imp.resolved);
      if (within(rel, "src")) {
        if (LEGACY_ALLOWED_SRC_DIRS.some((d) => within(rel, d))) {
          continue;
        }
        if (SHARED_IDENTITY_RUNTIME_ALLOWLIST.some((d) => within(rel, d))) {
          if (targetFile && !visited.has(targetFile)) {
            queue.push({ file: targetFile, chain: [...chain, `${relative(root, file)}:${imp.line} -> ${rel}`] });
          }
          continue;
        }
        violations.push({
          file: relative(root, file),
          line: imp.line,
          target: rel,
          chain: [...chain, `${relative(root, file)}:${imp.line} -> ${rel}`],
        });
      } else if (within(rel, PACKAGE_DIR) && targetFile && !visited.has(targetFile)) {
        queue.push({ file: targetFile, chain: [...chain, `${relative(root, file)}:${imp.line} -> ${rel}`] });
      }
    }
  }

  return violations;
}

export interface UndeclaredBareImport {
  file: string;
  line: number;
  specifier: string;
  packageName: string;
}

export function undeclaredBareImports(
  source: string,
  file: string,
  declaredDeps: ReadonlySet<string>,
  root: string = ROOT,
): UndeclaredBareImport[] {
  return extractBareImports(source, file)
    .filter((i) => !declaredDeps.has(i.packageName))
    .map((i) => ({ file: relative(root, file), ...i }));
}

function readPackageDependencies(pkgJsonPath: string): Set<string> {
  const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf-8")) as {
    dependencies?: Record<string, string>;
  };
  return new Set(Object.keys(pkg.dependencies ?? {}));
}

function identityRuntimeSharedFiles(): string[] {
  return [
    join(ROOT, "src", "identity-runtime", "substrate-load.ts"),
    join(ROOT, "src", "identity-runtime", "agent-identity-store.ts"),
    ...listSourceFiles(join(ROOT, "src", "identity-runtime", "contract")),
  ];
}

const inSrc = join(ROOT, "src", "identity-runtime", "x.ts");
const inPkg = join(ROOT, "packages", "identity-runtime", "src", "x.ts");
const label = (v: { line: number }[]) => v.map((x) => x.line);

describe("identity-runtime dependency direction", () => {
  test("src/identity-runtime never imports packages/identity-runtime", () => {
    const offending = listSourceFiles(join(ROOT, "src", "identity-runtime")).flatMap((file) =>
      upwardViolations(readFileSync(file, "utf-8"), file).map((v) => `${relative(ROOT, file)}:${v.line}`),
    );
    expect(offending).toEqual([]);
  });

  test("packages/identity-runtime reaches into src/ only through allowed modules (direct and transitive)", () => {
    const pkgFiles = listSourceFiles(join(ROOT, "packages", "identity-runtime", "src"));
    const offending = transitiveDownwardViolations(pkgFiles).map(
      (v) => `${v.file}:${v.line} -> ${v.target} (${v.chain.join(" | ")})`,
    );
    expect(offending).toEqual([]);
  });

  test("packages/identity-runtime and shared src/identity-runtime modules only import declared bare packages", () => {
    const declaredDeps = readPackageDependencies(join(ROOT, PACKAGE_DIR, "package.json"));
    const files = [
      ...listSourceFiles(join(ROOT, "packages", "identity-runtime", "src")),
      ...identityRuntimeSharedFiles(),
    ];
    const offending = files.flatMap((file) =>
      undeclaredBareImports(readFileSync(file, "utf-8"), file, declaredDeps).map(
        (v) => `${v.file}:${v.line} imports undeclared package "${v.packageName}" (from "${v.specifier}")`,
      ),
    );
    expect(offending).toEqual([]);
  });

  describe("every dependency form is detected with its line", () => {
    const target = "../../packages/identity-runtime/src/runtime.ts";
    const forms: Record<string, string> = {
      "named import": `import { A } from "${target}";`,
      "type import": `import type { A } from "${target}";`,
      "side-effect import": `import "${target}";`,
      "re-export": `export { A } from "${target}";`,
      "star re-export": `export * from "${target}";`,
      "multi-line import": `import {\n  A,\n  B,\n} from "${target}";`,
      "literal dynamic import": `const m = await import("${target}");`,
      "require": `const m = require("${target}");`,
      "dynamic import with a space": `const m = await import ("${target}");`,
      "dynamic import split across lines": `const m = await import(\n  "${target}"\n);`,
      "comment with an apostrophe inside the braces": `import { A /* don't inline the service */ } from "${target}";`,
      "line comment with an apostrophe": `import {\n  A, // it's the service\n} from "${target}";`,
      "import type node": `type T = import("${target}").A;`,
      "import-equals require": `import m = require("${target}");`,
    };
    for (const [name, code] of Object.entries(forms)) {
      test(name, () => {
        const found = upwardViolations(`// header\n${code}\n`, inSrc);
        expect(label(found)).toEqual([2]);
      });
    }
  });

  describe("text that only looks like an import is ignored", () => {
    test("a specifier inside a comment or string", () => {
      const code = [
        `// import { A } from "../../packages/identity-runtime/src/runtime.ts";`,
        `/* export * from "../../packages/identity-runtime/src/runtime.ts"; */`,
        'const s = \'import x from "../../packages/identity-runtime/src/runtime.ts"\';',
      ].join("\n");
      expect(upwardViolations(code, inSrc)).toEqual([]);
    });
  });

  describe("allowlist applies to the resolved target", () => {
    test("a traversal out of an allowed directory is rejected", () => {
      const code = `import { L } from "../../../src/identity-runtime/contract/../../agents/loader.ts";`;
      expect(label(downwardViolations(code, inPkg))).toEqual([1]);
    });
    test("allowed targets pass", () => {
      const code = [
        `import type { M } from "../../../src/memory/contract.ts";`,
        `import { P } from "../../../src/providers/router.ts";`,
        `import type { S } from "../../../src/identity-runtime/contract/scope-mapper.ts";`,
        `import { C } from "../../continuity-core/src/index.js";`,
      ].join("\n");
      expect(downwardViolations(code, inPkg)).toEqual([]);
    });
    test("an unrelated src/ target is rejected", () => {
      expect(label(downwardViolations(`import { x } from "../../../src/agents/loader.ts";`, inPkg))).toEqual([1]);
    });
  });

  describe("transitive escape detection", () => {
    test("a shared module importing an unallowlisted src/ module fails transitively", () => {
      const pkgEntry = join(ROOT, "packages", "identity-runtime", "src", "entry.ts");
      const sharedFile = join(ROOT, "src", "identity-runtime", "substrate-load.ts");
      const contractFile = join(ROOT, "src", "identity-runtime", "contract", "types.ts");
      const files = new Map<string, string>([
        [pkgEntry, `import { x } from "../../../src/identity-runtime/substrate-load";`],
        [sharedFile, `import type { T } from "./contract/types";`],
        [contractFile, `import type { Bad } from "../../substrate/substrate-adapter";`],
      ]);
      const resolveFile = (resolved: string) =>
        [resolved, `${resolved}.ts`].find((candidate) => files.has(candidate));
      const found = transitiveDownwardViolations([pkgEntry], {
        readFile: (file) => files.get(file) ?? "",
        resolveFile,
      });
      expect(found.map((v) => `${v.file}:${v.line} -> ${v.target}`)).toEqual([
        `${join("src", "identity-runtime", "contract", "types.ts")}:1 -> ${join("src", "substrate", "substrate-adapter")}`,
      ]);
    });

    test("legacy directory entries stop transitive tracing", () => {
      const pkgEntry = join(ROOT, "packages", "identity-runtime", "src", "entry.ts");
      const legacyFile = join(ROOT, "src", "memory", "contract.ts");
      const files = new Map<string, string>([
        [pkgEntry, `import type { M } from "../../../src/memory/contract.ts";`],
        [legacyFile, `import { C } from "../config/index.ts";`],
      ]);
      const resolveFile = (resolved: string) => (files.has(resolved) ? resolved : undefined);
      const found = transitiveDownwardViolations([pkgEntry], {
        readFile: (file) => files.get(file) ?? "",
        resolveFile,
      });
      expect(found).toEqual([]);
    });
  });

  describe("bare package dependency checks", () => {
    test("flags undeclared bare imports, subpaths, and scoped packages while ignoring built-ins and relative paths", () => {
      const code = [
        `import { readFileSync } from "node:fs";`,
        `import { Database } from "bun:sqlite";`,
        `import bun from "bun";`,
        `import { local } from "./local.ts";`,
        `import { ok } from "glob";`,
        `import { bad } from "js-yaml/dist/js-yaml.js";`,
        `import { scoped } from "@scope/pkg/subpath";`,
        `import { allowedScoped } from "@anima/continuity-core/sub";`,
        `const dyn = await import("undici");`,
        `// import { fake } from "commented-out-pkg";`,
      ].join("\n");
      const declared = new Set(["glob", "@anima/continuity-core"]);
      const found = undeclaredBareImports(code, inPkg, declared);
      expect(found.map((v) => `${v.line}:${v.packageName}`)).toEqual([
        "6:js-yaml",
        "7:@scope/pkg",
        "9:undici",
      ]);
    });
  });
});
