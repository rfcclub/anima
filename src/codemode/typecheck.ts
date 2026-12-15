/**
 * The TypeScript kernel of the `exec` tool (rfcclub/anima#273): a model-written script is type-checked before the
 * guest runs, so a type error is reported while nothing has happened yet.
 *
 * The script is checked as the body of one async function, because that is exactly how the guest runs it: top-level
 * await and a final `return` are legal, and the value they return is the script's result. The declared surface is
 * generated from the tools the host grants for this session, so a call to a tool that was not granted (or a wrong
 * argument type) is a type error, not a runtime failure after a side effect.
 *
 * The guest itself parses plain JavaScript, so the declarations exist only in the checked text and are erased before
 * the run. Both wrappers put the same body at a known line, which is what maps a diagnostic back to the script.
 */

import type ts from "typescript";

/**
 * The compiler is loaded on first use, not at import: it is a peer dependency of the host, and a default-off tool must
 * not pull an 8 MB compiler into every server bundle or fail to load when it is absent. The module is cached after the
 * first successful load; a missing compiler is reported to the model as a tool result, never thrown here.
 */
let compiler: typeof ts | null = null;
let compilerProblem: string | null = null;

async function loadCompiler(): Promise<typeof ts | null> {
  if (compiler) return compiler;
  if (compilerProblem) return null;
  try {
    compiler = (await import("typescript")) as unknown as typeof ts;
    return compiler;
  } catch (error) {
    compilerProblem = `the TypeScript compiler is not installed (${error instanceof Error ? error.message.split("\n")[0] : String(error)})`;
    return null;
  }
}

/** True when the compiler can be resolved from this build, checked without loading it. */
export function compilerResolvable(): boolean {
  if (compiler) return true;
  try {
    Bun.resolveSync("typescript", import.meta.dir);
    return true;
  } catch {
    return false;
  }
}

/** What one inner tool call gives the script: a structured value, not only text. */
export const TOOL_RESULT_DECLARATION = "type ToolResult = { ok: boolean; text: string };\n";

/**
 * The one ambient name the script may use. The guest interpreter provides `console` and the host returns its output
 * with the result, so it is how a script leaves a note for the model that survives a timeout or a thrown error. It is
 * declared here because the checked text has no DOM or Node libs: an undeclared name would be a type error.
 */
export const CONSOLE_DECLARATION =
  "declare const console: { log(...args: unknown[]): void; info(...args: unknown[]): void; warn(...args: unknown[]): void; error(...args: unknown[]): void };\n";

/** A granted tool: its name and the TypeScript signature the script sees. */
export interface GrantedToolSignature {
  name: string;
  /** One line the model reads when it asks which tools exist. */
  description: string;
  /** The parameter list as TypeScript source, for example `{ path: string; offset?: number }`. */
  parameters: string;
  /** The value the call resolves to, as TypeScript source. Defaults to `ToolResult`. */
  returns?: string;
}

/** The `tools` declaration for the granted signatures: one callable property per granted tool. */
export function buildDeclarations(tools: readonly GrantedToolSignature[]): string {
  const members = tools
    .map((tool) => `  /** ${tool.description.replace(/\*\//g, "*\\/").replace(/\s+/g, " ")} */\n  ${tool.name}(args: ${tool.parameters}): Promise<${tool.returns ?? "ToolResult"}>;`)
    .join("\n");
  return `${TOOL_RESULT_DECLARATION}${CONSOLE_DECLARATION}declare const tools: {\n${members}\n};`;
}

/** The function header the script body is wrapped in, shared by the checked text and the run text. */
const FUNCTION_HEADER = "async function __anima_exec__() {";

/** The program the guest runs before the erasure: the wrapper, the script's own text, and the top-level `return`. */
function wrappedProgram(script: string): string {
  return `${FUNCTION_HEADER}\n${script}\n}\nreturn await __anima_exec__();\n`;
}

/**
 * The program the guest runs: the same wrapper, with the script's TypeScript erased. The guest parses plain
 * JavaScript, so the annotations, interfaces and enums the checker accepted are emitted away here; transpiling the
 * whole wrapped program keeps the body where the check found it. Without the compiler the text goes through as it is,
 * which cannot happen in a run: the check has already reported the tool unavailable.
 */
export async function guestSource(script: string): Promise<string> {
  const program = wrappedProgram(script);
  const tsm = await loadCompiler();
  if (!tsm) return program;
  // `isolatedModules` is the transpile-only contract: no type information, no errors to report (the check owns
  // those), just the script's JavaScript, so a syntactically valid script always reaches the guest as code.
  const out = tsm.transpileModule(program, {
    compilerOptions: {
      target: tsm.ScriptTarget.ES2023,
      module: tsm.ModuleKind.ESNext,
      isolatedModules: true,
    },
    reportDiagnostics: false,
  });
  return out.outputText;
}

/** The line the script's first line occupies in the guest program. */
export const GUEST_BODY_START_LINE = 2;

const CHECKED_FILE = "/__anima_exec__.ts";

/**
 * The text the checker reads: a module (so `export {}` makes the file a module and no top-level `return` is
 * involved), the granted declarations, then the same function wrapper. The body's first line is reported by
 * `checkedBodyStartLine`.
 */
export function checkedSource(script: string, tools: readonly GrantedToolSignature[]): string {
  return `export {};\n${buildDeclarations(tools)}\n${FUNCTION_HEADER}\n${script}\n}\n`;
}

/** The line the script's first line occupies in the checked text, which depends on how many tools are granted. */
export function checkedBodyStartLine(tools: readonly GrantedToolSignature[]): number {
  const declarations = buildDeclarations(tools);
  // `export {};` is line 1, the declarations take one line each from line 2, the function header follows them.
  return declarations.split("\n").length + 3;
}

export interface TypeCheckError {
  /** 1-based line in the script the model wrote (not in the wrapped body). */
  line: number;
  column: number;
  message: string;
  code: number;
}

export interface TypeCheckResult {
  ok: boolean;
  errors: TypeCheckError[];
  /** Set when the checker itself could not run (the compiler is absent), not when the script has an error. */
  unavailable?: true;
}

/** A compiler host over the one in-memory file; the TypeScript libs come from the installed package. */
function createHost(tsm: typeof ts, files: Map<string, string>, options: ts.CompilerOptions): ts.CompilerHost {
  const base = tsm.createCompilerHost(options, true);
  const readFile = (fileName: string): string | undefined => files.get(fileName) ?? tsm.sys.readFile(fileName);
  return {
    ...base,
    fileExists: (fileName) => files.has(fileName) || tsm.sys.fileExists(fileName),
    readFile,
    getSourceFile: (fileName, languageVersion) => {
      const text = readFile(fileName);
      return text === undefined ? undefined : tsm.createSourceFile(fileName, text, languageVersion, true);
    },
    getDefaultLibFileName: () => "lib.es2023.d.ts",
    writeFile: () => {},
    getCurrentDirectory: () => "/",
  };
}

/**
 * Check the script against the granted tools and report only diagnostics that belong to the script. No tool is
 * called and nothing is spawned here: a type error is reported before any side effect.
 */
export async function typeCheckScript(script: string, tools: readonly GrantedToolSignature[]): Promise<TypeCheckResult> {
  const tsm = await loadCompiler();
  if (!tsm) {
    return { ok: false, unavailable: true, errors: [{ line: 1, column: 1, message: compilerProblem ?? "the TypeScript compiler is not available", code: 0 }] };
  }
  const options: ts.CompilerOptions = {
    target: tsm.ScriptTarget.ES2023,
    module: tsm.ModuleKind.ESNext,
    moduleResolution: tsm.ModuleResolutionKind.Bundler,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    // The script has no imports and reaches nothing but `tools`; ambient `@types` packages would only add noise.
    types: [],
    lib: ["lib.es2023.d.ts"],
  };
  const files = new Map<string, string>([[CHECKED_FILE, checkedSource(script, tools)]]);
  const program = tsm.createProgram({ rootNames: [CHECKED_FILE], options, host: createHost(tsm, files, options) });
  const source = program.getSourceFile(CHECKED_FILE);
  if (!source) return { ok: false, errors: [{ line: 1, column: 1, message: "the checker could not read the script", code: 0 }] };
  const bodyStart = checkedBodyStartLine(tools);
  const diagnostics = [...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source)]
    .filter((diagnostic) => diagnostic.file?.fileName === CHECKED_FILE);
  const errors = diagnostics.map((diagnostic) => {
    const position = diagnostic.start !== undefined
      ? source.getLineAndCharacterOfPosition(diagnostic.start)
      : { line: 0, character: 0 };
    return {
      // A diagnostic inside the wrapper (never the case for a script-owned error) is reported at line 1.
      line: Math.max(1, position.line + 1 - (bodyStart - 1)),
      column: position.character + 1,
      message: tsm.flattenDiagnosticMessageText(diagnostic.messageText, " "),
      code: diagnostic.code,
    };
  });
  return { ok: errors.length === 0, errors };
}

/** The model-facing text for a failed check, short enough for one tool result. */
export function formatTypeErrors(errors: readonly TypeCheckError[]): string {
  return errors
    .slice(0, 20)
    .map((error) => `line ${error.line}:${error.column}: ${error.message} (TS${error.code})`)
    .join("\n");
}
