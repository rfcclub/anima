import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { ToolPolicy } from "../config/types";
import { credentialPaths } from "../work/sandbox";

export type PolicyDecision =
  | { allowed: true }
  | { allowed: false; rule: PolicyRule; reason: string; target: string };

export type PolicyRule = "outside-roots" | "read-only-root" | "denied-pattern" | "cwd-outside-roots" | "secrets-path" | "broad-scan" | "kill-by-name" | "full-suite";

export interface PolicyCheckInput {
  tool: string;
  args: Record<string, unknown>;
  policy: ToolPolicy;
  cwd?: string;
}

/** True when `target` is `root` or lives under it. Lexical; canonicalize first for symlinks. */
export function isPathInside(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Expand `~/`, resolve against cwd, then realpath the nearest existing ancestor so
 *  symlinks cannot escape a root and not-yet-existing files still resolve. */
export function canonicalize(path: string, cwd?: string): string {
  const expanded = path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
  const abs = isAbsolute(expanded) ? resolve(expanded) : resolve(cwd ?? process.cwd(), expanded);
  let existing = abs;
  const tail: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(existing), ...tail.reverse());
    } catch {
      const parent = dirname(existing);
      if (parent === existing) return abs;
      tail.push(existing.slice(parent.length).replace(/^[\\/]/, ""));
      existing = parent;
    }
  }
}

function canonicalRoots(roots: string[] | undefined): string[] {
  return (roots ?? []).map((r) => canonicalize(r));
}

function matchesPattern(pattern: string, text: string): boolean {
  try {
    return new RegExp(pattern).test(text);
  } catch {
    return text.includes(pattern);
  }
}

const READ_TOOLS = new Set(["read", "grep", "glob"]);
const WRITE_TOOLS = new Set(["write", "edit"]);

function targetPath(tool: string, args: Record<string, unknown>, cwd?: string): string | undefined {
  switch (tool) {
    case "read":
    case "write":
    case "edit":
      return String(args.path ?? "");
    case "grep":
      return args.path ? String(args.path) : (cwd ?? process.cwd());
    case "glob":
      return args.cwd ? String(args.cwd) : (cwd ?? process.cwd());
    case "task":
      return join(cwd ?? process.cwd(), "tasks.md");
    default:
      return undefined;
  }
}

/** Decide whether a tool call is allowed by the agent's policy. Pure; callers decide
 *  what to do with a denial (warn or block). Bash checks are pattern matching, not a sandbox. */
export function checkPolicy(input: PolicyCheckInput): PolicyDecision {
  const { tool, args, policy, cwd } = input;
  const allowedRoots = canonicalRoots(policy.allowedRoots);
  const readOnlyRoots = canonicalRoots(policy.readOnlyRoots);

  if (tool === "bash") {
    const command = String(args.command ?? "");
    for (const pattern of policy.deniedPatterns ?? []) {
      if (matchesPattern(pattern, command)) {
        return { allowed: false, rule: "denied-pattern", reason: `command matches denied pattern ${pattern}`, target: command };
      }
    }
    const dir = canonicalize(cwd ?? process.cwd());
    // A read-only root nested inside an allowed one is the more specific grant and wins: a shell started there could
    // write through it (rfcclub/anima#729 review).
    if (readOnlyRoots.some((r) => isPathInside(r, dir))) {
      return { allowed: false, rule: "read-only-root", reason: `bash in ${dir} is under a read-only root`, target: dir };
    }
    if (!allowedRoots.some((r) => isPathInside(r, dir))) {
      return { allowed: false, rule: "cwd-outside-roots", reason: `cwd ${dir} is outside allowedRoots`, target: dir };
    }
    return { allowed: true };
  }

  const raw = targetPath(tool, args, cwd);
  if (raw === undefined) return { allowed: true };

  const target = canonicalize(raw || (cwd ?? process.cwd()), cwd);
  const inAllowed = allowedRoots.some((r) => isPathInside(r, target));
  const inReadOnly = readOnlyRoots.some((r) => isPathInside(r, target));

  if (WRITE_TOOLS.has(tool) || tool === "task") {
    // Read-only wins over an allowed root that contains it: the nested read-only grant is the more specific one.
    if (inAllowed && !inReadOnly) return { allowed: true };
    if (inReadOnly) {
      return { allowed: false, rule: "read-only-root", reason: `${tool} to ${target} is under a read-only root`, target };
    }
    return { allowed: false, rule: "outside-roots", reason: `${target} is outside allowedRoots`, target };
  }
  if (READ_TOOLS.has(tool)) {
    if (inAllowed || inReadOnly) return { allowed: true };
    return { allowed: false, rule: "outside-roots", reason: `${target} is outside allowedRoots and readOnlyRoots`, target };
  }
  return { allowed: true };
}

const SECRETS_TOOLS = new Set(["read", "write", "edit", "grep", "glob"]);
const RECURSIVE_TOOLS = new Set(["grep", "glob"]);
/** Best-effort: names the secrets dir in a command line. Not a sandbox; trivially bypassed by indirection. */
const SECRETS_IN_COMMAND = /(?:\.anima|ANIMA_HOME\}?)["']?[\\/]+secrets/;

/** Agent tools must never touch the agent GitHub App keys. Unconditional: ignores `policy.enforce`
 *  and works with no policy. Resolved per call from $HOME (os.homedir() ignores runtime HOME changes in Bun) so tests can use a throwaway home. */
export function checkSecretsPath(input: { tool: string; args: Record<string, unknown>; cwd?: string }): PolicyDecision {
  const { tool, args, cwd } = input;
  if (tool === "bash") {
    const command = String(args.command ?? "");
    if (SECRETS_IN_COMMAND.test(command)) {
      return { allowed: false, rule: "secrets-path", reason: "command names the secrets directory", target: command };
    }
    return { allowed: true };
  }
  if (!SECRETS_TOOLS.has(tool)) return { allowed: true };
  const raw = targetPath(tool, args, cwd);
  if (raw === undefined) return { allowed: true };
  const target = canonicalize(raw || (cwd ?? process.cwd()), cwd);
  const home = process.env.HOME || homedir();
  const secrets = canonicalize(join(home, ".anima", "secrets"));
  const inside = isPathInside(secrets, target);
  const ancestor = RECURSIVE_TOOLS.has(tool) && isPathInside(target, secrets);
  if (inside || ancestor) {
    return { allowed: false, rule: "secrets-path", reason: `${tool} reaches the secrets directory`, target };
  }
  // The operator's own credential files (git's plain-text store, gh's login, SSH keys, cloud and provider keys) are
  // refused the same way (#1356): the operating-system sandbox denies them to a shell, and only this check stops a
  // file tool. As for the secrets directory, a search that would walk into one of them is refused too.
  // git's own configuration files are refused too: they can hold a credential helper command or an inline token.
  // They stay off the sandbox's deny-read list, because agent shells no longer read them (GIT_CONFIG_GLOBAL).
  for (const path of [...credentialPaths(home), join(home, ".gitconfig"), join(home, ".config", "git", "config")]) {
    const credential = canonicalize(path);
    if (isPathInside(credential, target) || (RECURSIVE_TOOLS.has(tool) && isPathInside(target, credential))) {
      return { allowed: false, rule: "secrets-path", reason: `${tool} reaches an operator credential file`, target };
    }
  }
  return { allowed: true };
}


interface ScannerSpec {
  /** True when the command walks a tree with these flags (always, for tree walkers). */
  recursive: (flags: string[]) => boolean;
  /** Flags that take the next word as their value. */
  valueFlags: Set<string>;
  /** The first operand is a search pattern, not a path, unless one of these flags supplies the pattern. */
  patternFirst?: Set<string>;
  /** find: leading option letters before the paths, and operands end at the first expression word. */
  findSyntax?: boolean;
  /** With no path operand it reads piped input instead of walking the cwd (rg, ag; recursive grep still walks). */
  readsPipedInput?: boolean;
  /** -e/-f may carry the pattern attached (-efoo), as in grep and rg. */
  attachedPatternFlags?: boolean;
  /** Short flags that take a value, so a cluster such as -rnetoken or -rne ends at them. */
  shortValueLetters?: string;
}

const always = () => true;
const shortFlagHas = (letters: RegExp, longs: string[]) => (flags: string[]) =>
  flags.some((f) => (/^-[A-Za-z0-9]+$/.test(f) && letters.test(f.slice(1))) || longs.includes(f.split("=")[0]!));

const GREP_SPEC: ScannerSpec = {
  recursive: (flags) =>
    shortFlagHas(/[rR]/, ["--recursive", "--dereference-recursive"])(flags) ||
    flags.some((f, k) => f === "--directories=recurse" || ((f === "-d" || f === "--directories") && flags[k + 1] === "recurse") || f === "-drecurse"),
  valueFlags: new Set(["-e", "-f", "-m", "-A", "-B", "-C", "-d", "-D", "--regexp", "--file", "--max-count", "--context", "--after-context", "--before-context", "--include", "--exclude", "--exclude-dir", "--label", "--directories", "--devices"]),
  patternFirst: new Set(["-e", "-f", "--regexp", "--file"]),
  attachedPatternFlags: true,
  shortValueLetters: "efmABCdD",
};
const SCANNERS: Record<string, ScannerSpec> = {
  find: { recursive: always, valueFlags: new Set(), findSyntax: true },
  grep: GREP_SPEC,
  egrep: GREP_SPEC,
  fgrep: GREP_SPEC,
  rg: {
    recursive: always,
    valueFlags: new Set(["-e", "-f", "-g", "-t", "-T", "-m", "-A", "-B", "-C", "-j", "-M", "-E", "-r", "--regexp", "--file", "--glob", "--iglob", "--type", "--type-not", "--max-count", "--max-depth", "--threads", "--max-columns", "--context", "--after-context", "--before-context", "--type-add", "--sort", "--sortr", "--pre", "--encoding", "--engine", "--replace", "--colors"]),
    patternFirst: new Set(["-e", "-f", "--regexp", "--file", "--files", "--type-list"]),
    readsPipedInput: true,
    attachedPatternFlags: true,
    shortValueLetters: "efgtTmABCjMEr",
  },
  ag: {
    recursive: always,
    valueFlags: new Set(["-A", "-B", "-C", "-m", "-G", "-g", "--ignore", "--file-search-regex", "--context", "--max-count"]),
    patternFirst: new Set([]),
    readsPipedInput: true,
  },
  fd: {
    recursive: always,
    valueFlags: new Set(["-e", "-t", "-E", "-d", "-x", "-X", "-j", "-S", "-o", "-c", "--extension", "--type", "--exclude", "--max-depth", "--min-depth", "--exact-depth", "--exec", "--exec-batch", "--threads", "--size", "--changed-within", "--changed-before", "--owner", "--color", "--base-directory", "--search-path"]),
    patternFirst: new Set([]),
  },
  du: { recursive: always, valueFlags: new Set(["-d", "-B", "-t", "-I", "--max-depth", "--exclude"]) },
  tree: { recursive: always, valueFlags: new Set(["-L", "-I", "-P", "-o", "-H", "--filelimit"]) },
  ls: { recursive: shortFlagHas(/R/, ["--recursive"]), valueFlags: new Set(["-w", "-I", "--ignore", "--hide", "--width"]) },
};
/** Shell words that can stand before a command (then cd, do cd, ...). */
const SHELL_KEYWORDS = new Set(["then", "do", "else", "{", "!", "builtin"]);

function homeDir(): string {
  return process.env.HOME || homedir();
}

/** A scan rooted here walks the whole machine or another application's data, which makes macOS
 *  ask the owner for access on behalf of the server. Resolved per call from $HOME like the secrets rule. */
function isBroadScanRoot(path: string): boolean {
  const home = canonicalize(homeDir());
  const target = canonicalize(path);
  if (["/", "/Users", "/Volumes", "/System", "/private", dirname(home), home].includes(target)) return true;
  // launchd job definitions are ordinary configuration that agents read; nothing behind a privacy prompt lives there
  if (isPathInside(join(home, "Library", "LaunchAgents"), target)) return false;
  return isPathInside(join(home, "Library"), target);
}

/** Expand brace alternatives ({a,b}, nested left to right) the way bash does before tilde expansion.
 *  Past the cap it fails closed: "/" is added, so an over-long expansion is refused rather than half checked. */
function expandBraces(word: string, limit = 64): string[] {
  const out: string[] = [];
  const walk = (w: string): boolean => {
    const m = /\{([^{}]*,[^{}]*)\}/.exec(w);
    if (!m) {
      if (out.length >= limit) return false;
      out.push(w);
      return true;
    }
    for (const alt of m[1]!.split(",")) if (!walk(w.slice(0, m.index) + alt + w.slice(m.index + m[0].length))) return false;
    return true;
  };
  if (!walk(word)) out.push("/");
  return out;
}

function unquote(word: string): string {
  return word.replace(/^["']+|["']+$/g, "");
}

/** The directory a path operand walks: ~ and $HOME expanded, trailing glob segments dropped, relative words resolved against cwd. */
function operandDir(word: string, cwd: string, shellHome: string = homeDir()): string {
  // ~, $HOME and ${HOME} with a default or check (${HOME:?}, ${HOME:-/}) all name the home directory
  const w = unquote(word).replace(/^(?:~|\$\{HOME(?:[:%#][^}]*)?\}|\$HOME)(?=\/|$)/, shellHome);
  const parts = w.split("/");
  const glob = parts.findIndex((p) => /[*?[]/.test(p));
  const kept = glob === -1 ? w : parts.slice(0, glob).join("/");
  if (kept === "") return w.startsWith("/") ? "/" : cwd;
  return isAbsolute(kept) ? resolve(kept) : resolve(cwd, kept);
}

/** The path operands of one scanner call, or the cwd when it names none. Undefined when the call is not a recursive scan. */
function scanRoots(name: string, args: string[], cwd: string, stdinFed = false, shellHome: string = homeDir()): string[] | undefined {
  // own keys only: a word such as "constructor" must not reach Object.prototype
  const spec = Object.hasOwn(SCANNERS, name) ? SCANNERS[name] : undefined;
  if (!spec) return undefined;
  const flags: string[] = [];
  const operands: string[] = [];
  // directories given through a flag (fd --base-directory, --search-path), in either form
  const flagPaths: string[] = [];
  let i = 0;
  if (spec.findSyntax) {
    // leading options before the paths: BSD -E -H -L -P -X -d -s -x, GNU -O<level> and -D <debugopts>
    for (;;) {
      const a = args[i];
      if (a === undefined) break;
      if (/^-[EHLPXdsx]+$/.test(a) || /^-O\d*$/.test(a)) { flags.push(args[i++]!); continue; }
      if (a === "-D") { i += 2; continue; }
      break;
    }
    if (args[i] === "--") i++;
    // BSD find -f <path> names a path that may look like an option
    while (args[i] === "-f" && i + 1 < args.length) { operands.push(args[i + 1]!); i += 2; }
    while (i < args.length && !/^[-(!]/.test(args[i]!)) operands.push(args[i++]!);
  } else {
    let endOfFlags = false;
    for (; i < args.length; i++) {
      const word = args[i]!;
      if (!endOfFlags && word === "--") { endOfFlags = true; continue; }
      if (!endOfFlags && word.startsWith("-") && word.length > 1) {
        flags.push(word);
        // a short-flag cluster ends at its first value-taking letter: the rest, or else the next word, is the value
        if (spec.shortValueLetters && /^-[A-Za-z0-9]{2,}$/.test(word)) {
          const letters = word.slice(1);
          const at = [...letters].findIndex((c) => spec.shortValueLetters!.includes(c));
          if (at !== -1) {
            const letter = letters[at]!;
            const attached = letters.slice(at + 1);
            if (letter === "e" || letter === "f") flags.push("-" + letter);
            if (letter === "d" && (attached === "recurse" || (attached === "" && args[i + 1] === "recurse"))) flags.push("-d", "recurse");
            if (attached === "") i++;
            continue;
          }
        }
        const [flagName, inlineValue] = word.split(/=(.*)/s);
        const pathFlag = flagName === "--search-path" || flagName === "--base-directory";
        if (inlineValue !== undefined) { if (pathFlag) flagPaths.push(inlineValue); continue; }
        if (spec.valueFlags.has(word)) {
          const value = args[++i];
          if (value !== undefined && pathFlag) flagPaths.push(value);
          // grep -d recurse walks like -r
          if ((word === "-d" || word === "--directories") && value === "recurse") flags.push("recurse");
        }
        continue;
      }
      operands.push(word);
    }
  }
  if (!spec.recursive(flags)) return undefined;
  // find -maxdepth 0 or 1 lists one directory, like ls
  if (spec.findSyntax) {
    const depth = args.lastIndexOf("-maxdepth"); // find honours the last one
    if (depth !== -1 && Number(args[depth + 1]) <= 1) return undefined;
  }
  // grep and rg also take the pattern attached to -e/-f (-efoo); for fd, -e is an extension filter
  const patternSupplied = spec.patternFirst && flags.some((f) => spec.patternFirst!.has(f.split("=")[0]!) || (spec.attachedPatternFlags === true && /^-[ef].+/.test(f)));
  const paths = [...flagPaths, ...(spec.patternFirst && !patternSupplied ? operands.slice(1) : operands)];
  // rg and ag with no path operand read piped input (xargs supplies paths) instead of walking the cwd
  if (paths.length === 0 && stdinFed && spec.readsPipedInput) return undefined;
  return (paths.length ? paths : ["."]).flatMap((p) => expandBraces(p)).map((p) => operandDir(p, cwd, shellHome));
}

type ShellToken = { kind: "word"; text: string } | { kind: "sep"; text: string };

/** Split a command line into words and separators. Quotes group words and are removed; separators
 *  (newline ; && || | & ( ) $( and backtick) count only outside quotes. Comments, heredoc bodies and
 *  (( )) arithmetic are recognized well enough for agent commands; this is not a shell parser, and an
 *  unrecognized form errs towards scanning (an unterminated heredoc is scanned, not skipped). */
function shellTokens(command: string): ShellToken[] {
  const out: ShellToken[] = [];
  let word = "";
  let inWord = false;
  let quote: string | null = null;
  // the word after an unquoted redirection operator is its target (a file, or a heredoc delimiter), not an argument
  let dropNext = false;
  // $( ) and backticks inside double quotes still run: leave the quote, and resume it when the substitution closes
  let depth = 0;
  const resumeAt: number[] = [];
  let backtickResumes = false;
  // heredoc delimiters waiting for the end of the current line; their bodies are data, not commands
  const heredocs: Array<{ delim: string; stripTabs: boolean }> = [];
  // unquoted (( )) / $(( )) nesting, and whether the current simple command is a let: << there is a shift
  let arith = 0;
  let segmentStart = 0;
  const flush = () => {
    if (inWord) {
      if (dropNext) dropNext = false;
      else out.push({ kind: "word", text: word });
    }
    word = "";
    inWord = false;
  };
  const sep = (text: string) => {
    flush();
    dropNext = false;
    out.push({ kind: "sep", text });
    segmentStart = out.length;
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote === '"' && command.startsWith("$(", i)) {
      quote = null;
      if (command.startsWith("$((", i)) arith++;
      sep("$(");
      depth++;
      resumeAt.push(depth);
      i++;
      continue;
    }
    if (quote === '"' && ch === "`") {
      quote = null;
      sep("`");
      backtickResumes = true;
      continue;
    }
    // a backslash-newline joins two lines (outside single quotes)
    if (ch === "\\" && command[i + 1] === "\n" && quote !== "'") { i++; continue; }
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < command.length) word += command[++i];
      else word += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; inWord = true; continue; }
    if (ch === "\\" && i + 1 < command.length) { word += command[++i]; inWord = true; continue; }
    // (( )) and $(( )) only change how << reads (a shift); their contents are still tokenized, so a $( ) inside runs through the checks
    if (command.startsWith("$((", i) || (command.startsWith("((", i) && !inWord)) arith++;
    else if (arith > 0 && command.startsWith("))", i)) arith--;
    if (ch === "#" && !inWord && (i === 0 || /[\s;&|(]/.test(command[i - 1]!))) {
      // a comment runs to the end of the line
      const end = command.indexOf("\n", i);
      i = (end === -1 ? command.length : end) - 1;
      continue;
    }
    if (ch === "<" || ch === ">") {
      // an unquoted redirection: a leading file-descriptor number belongs to it, then the operator, then its target
      if (/^\d+$/.test(word)) { word = ""; inWord = false; } else flush();
      const heredoc = /^<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([^\s;|&<>()]+))/.exec(command.slice(i));
      // << in a let statement or with a numeric delimiter is a shift ((( )) is read above as arithmetic)
      const letStatement = out[segmentStart]?.kind === "word" && out[segmentStart]!.text === "let";
      if (heredoc && !command.startsWith("<<<", i) && arith === 0 && !letStatement && !/^\d+$/.test(heredoc[4] ?? "")) {
        heredocs.push({ delim: heredoc[2] ?? heredoc[3] ?? heredoc[4]!, stripTabs: heredoc[1] === "-" });
        i += heredoc[0].length - 1;
        continue;
      }
      let j = i;
      while (j + 1 < command.length && "<>".includes(command[j + 1]!)) j++;
      const dup = /^&\d*-?/.exec(command.slice(j + 1))?.[0] ?? "";
      i = j + dup.length;
      // <(...) and >(...) are process substitutions: the parenthesis opens a command, nothing to drop
      if (dup === "" && command[i + 1] !== "(") { dropNext = true; if (command[i + 1] === "-") i++; }
      continue;
    }
    const two = command.slice(i, i + 2);
    if (two === "&&" || two === "||" || two === "$(") {
      sep(two);
      if (two === "$(") depth++;
      i++;
      continue;
    }
    if (ch === "(") { sep(ch); depth++; continue; }
    if (ch === ")") {
      sep(ch);
      if (resumeAt[resumeAt.length - 1] === depth) { resumeAt.pop(); quote = '"'; inWord = true; }
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (ch === "`") {
      sep(ch);
      if (backtickResumes) { backtickResumes = false; quote = '"'; inWord = true; }
      continue;
    }
    if (ch === "\n" && heredocs.length > 0) {
      sep(ch);
      // skip each pending heredoc body up to its delimiter line; a body whose delimiter never comes is scanned as commands
      let pos = i + 1;
      for (const { delim, stripTabs } of heredocs.splice(0)) {
        let p = pos;
        let found = false;
        while (p < command.length) {
          const end = command.indexOf("\n", p);
          const line = command.slice(p, end === -1 ? command.length : end);
          p = end === -1 ? command.length : end + 1;
          if ((stripTabs ? line.replace(/^\t+/, "") : line) === delim) { found = true; break; }
        }
        if (!found) break;
        pos = p;
      }
      i = pos - 1;
      continue;
    }
    if ("\n;|&".includes(ch)) { sep(ch); continue; }
    if (/\s/.test(ch)) { flush(); continue; }
    word += ch;
    inWord = true;
  }
  flush();
  return out;
}

/** Agent tools must not walk the home directory, the filesystem root or ~/Library: those scans reach
 *  other applications' data and make macOS prompt the owner. Unconditional, like the secrets rule.
 *  Scope: it catches accidental broad scans by cooperative agents. It is word matching on the command line
 *  (cd between segments is tracked), not a sandbox: shell indirection is out of scope (bash -c / sh -c / eval
 *  strings, variables other than HOME, aliases and functions; heredoc bodies are skipped as data). The target is the refused
 *  directory, never the command, so a refusal record carries no command text. */
export function checkBroadScan(input: {
  tool: string;
  args: Record<string, unknown>;
  cwd?: string;
  /** The HOME the command runs with, when it is not the owner's (a work session's own home): ~, $HOME and a bare
   *  cd resolve to it. The broad roots stay the owner's home, the filesystem root and Library. */
  shellHome?: string;
}): PolicyDecision {
  const { tool, args } = input;
  const startCwd = input.cwd ?? process.cwd();
  const shellHome = input.shellHome ?? homeDir();
  if (tool === "bash") {
    let cwd = startCwd;
    // A cd inside a subshell or command substitution only moves the cwd until it closes.
    const saved: string[] = [];
    let inBacktick = false;
    let words: string[] = [];
    let piped = false;
    const checkSegment = (): PolicyDecision | undefined => {
      const segment = words;
      words = [];
      let i = 0;
      while (i < segment.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(segment[i]!) || SHELL_KEYWORDS.has(segment[i]!))) i++;
      if (segment[i] === "cd" || segment[i] === "pushd") {
        let k = i + 1;
        while (segment[k] !== undefined && /^-[LPe@]+$|^--$/.test(segment[k]!)) k++;
        const dest = segment[k];
        // bare cd goes home; bare pushd swaps the stack top, and -N/+N pick a stack entry: unknown, so keep the cwd
        if (dest === undefined) { if (segment[i] === "cd") cwd = shellHome; }
        else if (dest !== "-" && !/^[-+]\d+$/.test(dest)) cwd = operandDir(dest, cwd, shellHome);
        return undefined;
      }
      // Any word naming a scanner starts a scan, wherever it sits (after sudo, env -i, xargs -P 4, then, ...).
      // A bare scanner name used as plain text (echo find ~) is refused too; the message says what to do instead.
      for (let j = 0; j < segment.length; j++) {
        const name = segment[j]!.split("/").pop() ?? "";
        const roots = scanRoots(name, segment.slice(j + 1), cwd, piped || segment[j - 1] === "xargs", shellHome);
        const broad = roots?.find((r) => isBroadScanRoot(r));
        if (broad !== undefined) {
          return { allowed: false, rule: "broad-scan", reason: `${name} scans ${broad}, which reaches the home directory, the filesystem root or Library; scan a project directory instead`, target: broad };
        }
      }
      return undefined;
    };
    for (const token of shellTokens(String(args.command ?? ""))) {
      if (token.kind === "word") { words.push(token.text); continue; }
      const refused = checkSegment();
      if (refused) return refused;
      piped = token.text === "|";
      if (token.text === "(" || token.text === "$(") saved.push(cwd);
      else if (token.text === ")") cwd = saved.pop() ?? cwd;
      else if (token.text === "`") {
        if (inBacktick) cwd = saved.pop() ?? cwd;
        else saved.push(cwd);
        inBacktick = !inBacktick;
      }
    }
    return checkSegment() ?? { allowed: true };
  }
  if (!RECURSIVE_TOOLS.has(tool)) return { allowed: true };
  const raw = targetPath(tool, args, startCwd);
  if (raw === undefined) return { allowed: true };
  const expanded = raw.replace(/^~(?=\/|$)/, homeDir());
  let target = canonicalize(expanded || startCwd, startCwd);
  // a glob pattern can climb out of its cwd (../../**/*.plist): its fixed leading directories are where the walk starts
  if (tool === "glob" && typeof args.pattern === "string") target = canonicalize(operandDir(args.pattern, target));
  if (isBroadScanRoot(target)) {
    return { allowed: false, rule: "broad-scan", reason: `${tool} over ${target} scans too broadly; use a project directory`, target };
  }
  return { allowed: true };
}

/** Programs that signal every process whose name or command line matches. */
const KILL_BY_NAME = new Set(["killall", "pkill"]);
/** Programs that turn a process name into PIDs. */
const NAME_LOOKUPS = new Set(["pgrep", "pidof", "ps"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash"]);
/** Shell words that can stand before a command, beyond SHELL_KEYWORDS. */
const CONDITION_KEYWORDS = new Set(["if", "elif", "while", "until"]);
/** Programs that run the command given after their own options, with the short options that take the next word. */
const COMMAND_WRAPPERS: Record<string, string> = {
  sudo: "ughpCDRTU", doas: "uC", env: "uCS", nice: "n", nohup: "", time: "fo", timeout: "sk", command: "", exec: "a",
  xargs: "InPLsEdaRSJ", setsid: "", stdbuf: "ioe", caffeinate: "tw",
};

/** The program a simple command runs, behind assignments, shell keywords and wrappers such as sudo or xargs. */
function commandProgram(words: string[]): { name: string; args: string[]; viaXargs: boolean } | undefined {
  let i = 0;
  let viaXargs = false;
  const isAssignment = (w: string) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(w);
  for (;;) {
    while (i < words.length && (isAssignment(words[i]!) || SHELL_KEYWORDS.has(words[i]!) || CONDITION_KEYWORDS.has(words[i]!))) i++;
    const word = words[i];
    if (word === undefined) return undefined;
    const name = word.split("/").pop() ?? "";
    // own keys only: a word such as "constructor" must not reach Object.prototype
    if (!Object.hasOwn(COMMAND_WRAPPERS, name)) return { name, args: words.slice(i + 1), viaXargs };
    if (name === "xargs") viaXargs = true;
    const valueLetters = COMMAND_WRAPPERS[name]!;
    i++;
    let lookupOnly = false;
    while (i < words.length && words[i]!.startsWith("-")) {
      const flag = words[i++]!;
      if (flag === "--") break;
      // command -v and -V only report how a name resolves; nothing is run
      if (name === "command" && /^-[pVv]+$/.test(flag) && /[vV]/.test(flag)) lookupOnly = true;
      // a short option whose value is the next word (-u someone, -n 1); an attached value (-n1) takes none
      if (/^-[A-Za-z]+$/.test(flag) && valueLetters.includes(flag.at(-1)!)) i++;
    }
    // the words after a lookup are names to report on, not a program to run
    if (lookupOnly) return undefined;
    if (name === "timeout") i++; // the duration
  }
}

/** True when kill is aimed at -1, every process of the user. The first dash word is the signal, not a target. */
function killsEveryProcess(args: string[]): boolean {
  let i = 0;
  if (args[0] === "-s" || args[0] === "-n") i = 2;
  else if (args[0]?.startsWith("-") && args[0] !== "--") i = 1;
  return args.slice(i).includes("-1");
}

/** Agent tools must not stop processes by name: the match covers the whole host, so it reaches the runtime that
 *  hosts the agent and every other worker. Unconditional, like the broad-scan rule. Only the program of each
 *  command counts, so text that mentions these names passes.
 *  Scope: it catches accidents by cooperative agents. It is word matching, not a sandbox: a PID held in a variable
 *  or read in a loop, a shell started on a script or on stdin, and other languages' own kill calls are not followed.
 *  The target is the program name, never the command, so a refusal record carries no command text. */
export function checkKillByName(input: { tool: string; args: Record<string, unknown> }): PolicyDecision {
  if (input.tool !== "bash") return { allowed: true };
  const name = killByNameProgram(String(input.args.command ?? ""));
  if (name === undefined) return { allowed: true };
  return {
    allowed: false,
    rule: "kill-by-name",
    reason: `${name} here can stop processes this session did not start; stop only the PID or process group you started (kill "$!", kill -- -<pgid>)`,
    target: name,
  };
}

/** `bun test` options that take the next word as their value, so that word is not a path. */
const TEST_VALUE_FLAGS = new Set([
  "--timeout", "-t", "--test-name-pattern", "--rerun-each", "--retry", "--bail", "--coverage-reporter", "--coverage-dir",
  "--reporter", "--reporter-outfile", "--preload", "-r", "--max-concurrency", "--seed", "--shard", "--path-ignore-patterns",
]);
const PACKAGE_RUNNERS = new Set(["bun", "npm", "pnpm", "yarn"]);

/** True when the words are a `bun test` or `<runner> run test` call that names no test file, directory or filter. */
function runsFullSuite(name: string, args: string[]): boolean {
  let rest: string[];
  if (name === "bun" && args[0] === "test") rest = args.slice(1);
  else if (PACKAGE_RUNNERS.has(name) && args[0] === "run" && args[1] === "test") rest = args.slice(2);
  else if (name !== "bun" && PACKAGE_RUNNERS.has(name) && args[0] === "test") rest = args.slice(1);
  else return false;
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i]!;
    if (word === "--") continue;
    if (word.startsWith("-")) {
      if (TEST_VALUE_FLAGS.has(word)) i++;
      continue;
    }
    // a bare "." or "./" still selects everything
    if (word !== "." && word !== "./") return false;
  }
  return true;
}

function fullSuiteProgram(command: string): string | undefined {
  let words: string[] = [];
  const segment = (): string | undefined => {
    const seg = words;
    words = [];
    const run = commandProgram(seg);
    if (!run) return undefined;
    if (runsFullSuite(run.name, run.args)) return run.name;
    if (run.name === "eval") return fullSuiteProgram(run.args.join(" "));
    if (SHELLS.has(run.name)) {
      const c = run.args.findIndex((a) => /^-[A-Za-z]*c[A-Za-z]*$/.test(a));
      if (c !== -1) return fullSuiteProgram(run.args[c + 1] ?? "");
    }
    return undefined;
  };
  for (const token of shellTokens(command)) {
    if (token.kind === "word") {
      words.push(token.text);
      continue;
    }
    const found = segment();
    if (found) return found;
  }
  return segment();
}

/** A work session runs targeted tests only: the whole suite loads the agent host, and the host offers a remote
 *  run (the full_suite tool) instead. Like kill-by-name, this guards against mistakes by cooperative agents;
 *  it is word matching, not a sandbox. */
export function checkFullSuite(input: { tool: string; args: Record<string, unknown> }): PolicyDecision {
  if (input.tool !== "bash") return { allowed: true };
  const name = fullSuiteProgram(String(input.args.command ?? ""));
  if (name === undefined) return { allowed: true };
  return {
    allowed: false,
    rule: "full-suite",
    reason: "the full test suite does not run on the agent host; run the test files or directories you changed (bun test <path>), and use the full_suite tool to run the whole suite on the build machine, or rely on CI when it is not configured",
    target: name,
  };
}

function killByNameProgram(command: string): string | undefined {
  interface Frame {
    /** The program of the current simple command; kept across a substitution in its arguments. */
    program: string | undefined;
    /** Words after a closed substitution or subshell belong to the command that contained it. */
    continues: boolean;
    /** A name lookup ran earlier in this pipeline. */
    lookup: boolean;
    /** This frame is a substitution inside the arguments of kill. */
    feedsKill: boolean;
    /** Whether anything appeared inside this frame before its closing delimiter. */
    hasContent: boolean;
    open: string;
  }
  const frame = (open: string, feedsKill: boolean): Frame => ({ program: undefined, continues: false, lookup: false, feedsKill, hasContent: false, open });
  const stack: Frame[] = [frame("", false)];
  let words: string[] = [];

  const checkSegment = (): string | undefined => {
    const segment = words;
    words = [];
    const f = stack[stack.length - 1]!;
    if (segment.length === 0 || f.continues) return undefined;
    let start = 0;
    while (start < segment.length && (SHELL_KEYWORDS.has(segment[start]!) || CONDITION_KEYWORDS.has(segment[start]!))) start++;
    const effective = segment[start] === "function" && segment[start + 2] === "{" ? segment.slice(start + 2) : segment;
    const run = commandProgram(effective);
    f.program = run?.name;
    if (!run) return undefined;
    if (KILL_BY_NAME.has(run.name)) return run.name;
    if (NAME_LOOKUPS.has(run.name)) {
      if (f.feedsKill) return "kill";
      f.lookup = true;
    }
    if (run.name === "kill" && ((run.viaXargs && f.lookup) || killsEveryProcess(run.args))) return "kill";
    if (run.name === "eval") return killByNameProgram(run.args.join(" "));
    if (SHELLS.has(run.name)) {
      const c = run.args.findIndex((a) => /^-[A-Za-z]*c[A-Za-z]*$/.test(a));
      if (c !== -1) return killByNameProgram(run.args[c + 1] ?? "");
    }
    return undefined;
  };
  const close = () => {
    if (stack.length === 1) return;
    const inner = stack.pop()!;
    const outer = stack[stack.length - 1]!;
    // empty () is a function-definition header, not a subshell whose result continues the preceding word
    if (inner.open === "(" && !inner.hasContent) {
      outer.continues = false;
      outer.program = undefined;
      return;
    }
    outer.continues = true;
    if (inner.open === "(" && inner.lookup) outer.lookup = true;
  };

  for (const token of shellTokens(command)) {
    if (token.kind === "word") {
      words.push(token.text);
      stack[stack.length - 1]!.hasContent = true;
      continue;
    }
    const empty = words.length === 0;
    const found = checkSegment();
    if (found) return found;
    const f = stack[stack.length - 1]!;
    if (token.text === "$(" || token.text === "(") {
      f.hasContent = true;
      stack.push(frame(token.text, token.text === "$(" && f.program === "kill"));
    } else if (token.text === ")") close();
    else if (token.text === "`") {
      if (f.open === "`") close();
      else {
        f.hasContent = true;
        stack.push(frame("`", f.program === "kill"));
      }
    } else {
      f.hasContent = true;
      // a line break right after a pipe continues the pipeline
      if (token.text !== "|" && !(token.text === "\n" && empty && !f.continues)) f.lookup = false;
      f.program = undefined;
      f.continues = false;
    }
  }
  return checkSegment();
}
