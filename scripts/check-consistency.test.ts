import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// check-consistency.sh validates abel's SCENT residues against MEMORY.md and
// writes the mismatches to a report. These tests run the real script against a
// throwaway agora tree so the detection rules are checked end to end.

const SCRIPT = join(import.meta.dir, "check-consistency.sh");

let root: string;
let blade: string;
let scent: string;
let memory: string;
let report: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "abel-consistency-"));
  blade = join(root, "agora/familia/abel/BLADE");
  scent = join(blade, "SCENT");
  memory = join(root, "agora/familia/abel/MEMORY.md");
  report = join(blade, "consistency-report.md");
  mkdirSync(scent, { recursive: true });
  writeFileSync(memory, "# MEMORY\n\n", "utf-8");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

// True when the filesystem treats the two paths as the same directory, which is
// how a differently cased spelling of SCENT reaches the real residues
// directory. Neither path needs to exist as its own entry: on a case-insensitive
// filesystem the kernel resolves the variant to the existing directory.
function caseInsensitiveFilesystem(a: string, b: string) {
  return Bun.spawnSync(["bash", "-c", `[[ "${a}" -ef "${b}" ]]`]).exitCode === 0;
}

function run(env: Record<string, string> = {}) {
  // "cwd" is a spawn option, not an environment variable: it lets a test run
  // the script from inside the BLADE directory with a relative path.
  const { cwd, ...vars } = env;
  const proc = Bun.spawnSync(["bash", SCRIPT], {
    cwd,
    env: {
      ...process.env,
      BLADE_DIR: blade,
      MEMORY_FILE: memory,
      REPORT_FILE: report,
      ...vars,
    },
  });
  return {
    code: proc.exitCode,
    out: proc.stdout.toString(),
    err: proc.stderr.toString(),
    report: (() => {
      try {
        return readFileSync(report, "utf-8");
      } catch {
        return "";
      }
    })(),
  };
}

describe("check-consistency.sh", () => {
  test("reports a residue whose topic MEMORY.md never recorded", () => {
    writeFileSync(join(scent, "2026-05-01.md"), "# voice: held em stance\n", "utf-8");

    const result = run();

    expect(result.code).toBe(1);
    expect(result.report).toContain("Mismatches: 1");
    expect(result.report).toContain("2026-05-01.md:1");
    expect(result.report).toContain("`voice`");
    expect(result.report).toContain("missing");
    expect(result.report).toContain("held em stance");
  });

  test("flags a residue whose MEMORY.md entry says something else", () => {
    writeFileSync(join(scent, "2026-05-01.md"), "# stance: pushed back on the lease design\n", "utf-8");
    writeFileSync(
      memory,
      "# MEMORY\n\n- stance: folded and stopped disagreeing about scheduling\n",
      "utf-8",
    );

    const result = run();

    expect(result.code).toBe(1);
    expect(result.report).toContain("Mismatches: 1");
    expect(result.report).toContain("diverged");
    expect(result.report).toContain("pushed back on the lease design");
    // The hand-checkable half: the MEMORY.md line the residue drifts from.
    expect(result.report).toContain("folded and stopped disagreeing about scheduling");
    expect(result.report).toContain("MEMORY.md:3");
  });

  test("a matching residue is a clean run with no false positives", () => {
    writeFileSync(
      join(scent, "2026-05-01.md"),
      "# voice: held em stance\n# stance: pushed back on the lease design\n",
      "utf-8",
    );
    writeFileSync(
      memory,
      [
        "# MEMORY",
        "",
        "## Residues",
        "- voice: held em stance through the review",
        "- stance: pushed back on the lease design and kept it",
        "",
      ].join("\n"),
      "utf-8",
    );

    const result = run();

    expect(result.code).toBe(0);
    expect(result.report).toContain("Mismatches: 0");
    expect(result.report).toContain("No mismatches");
  });

  test("an empty SCENT directory is a clean run", () => {
    const result = run();

    expect(result.code).toBe(0);
    expect(result.report).toContain("Mismatches: 0");
  });

  test("never mutates MEMORY.md", () => {
    const original = "# MEMORY\n\n- voice: something else entirely about scheduling\n";
    writeFileSync(join(scent, "2026-05-01.md"), "# voice: held em stance\n", "utf-8");
    writeFileSync(memory, original, "utf-8");

    const result = run();

    expect(result.code).toBe(1);
    expect(readFileSync(memory, "utf-8")).toBe(original);
  });

  test("missing MEMORY.md is an input error, not a false clean run", () => {
    writeFileSync(join(scent, "2026-05-01.md"), "# voice: held em stance\n", "utf-8");
    rmSync(memory);

    const result = run();

    expect(result.code).toBe(2);
    expect(result.err).toContain("MEMORY.md");
    expect(result.report).toBe("");
  });

  test("each mismatch is listed with the details needed to check it by hand", () => {
    writeFileSync(join(scent, "2026-05-01.md"), "# voice: held em stance\n", "utf-8");
    writeFileSync(join(scent, "2026-05-02.md"), "# presence: felt present in review\n", "utf-8");

    const result = run();

    expect(result.code).toBe(1);
    const listed = result.report.split("\n").filter((line) => line.startsWith("- ["));
    expect(listed).toHaveLength(2);
    expect(result.report).toContain("2026-05-02.md:1");
    expect(result.report).toContain("felt present in review");
  });

  test("missing SCENT directory is an input error, not a false clean run", () => {
    rmSync(scent, { recursive: true, force: true });

    const result = run({ SCENT_DIR: join(root, "agora/familia/abel/BLADE/NOPE") });

    expect(result.code).toBe(2);
    expect(result.err).toContain("SCENT");
    expect(result.report).toBe("");
  });

  test("SCENT path that is a file is an input error", () => {
    const notADir = join(blade, "SCENT-is-a-file.md");
    writeFileSync(notADir, "# voice: held em stance\n", "utf-8");

    const result = run({ SCENT_DIR: notADir });

    expect(result.code).toBe(2);
    expect(result.err).toContain("SCENT");
  });

  test("a residue must not pass on a substring of the memory entry", () => {
    writeFileSync(join(scent, "2026-05-01.md"), "# deploy: done\n", "utf-8");
    writeFileSync(memory, "# MEMORY\n\n- deploy: not done\n", "utf-8");

    const result = run();

    expect(result.code).toBe(1);
    expect(result.report).toContain("Mismatches: 1");
    expect(result.report).toContain("diverged");
    expect(result.report).toContain("not done");
  });

  test("a residue matching a later duplicate topic entry is consistent", () => {
    writeFileSync(join(scent, "2026-05-01.md"), "# mood: steady\n", "utf-8");
    writeFileSync(memory, "# MEMORY\n\n- mood: restless\n- mood: steady\n", "utf-8");

    const result = run();

    expect(result.code).toBe(0);
    expect(result.report).toContain("Mismatches: 0");
  });

  test("duplicate topics are still checked when none of them match", () => {
    writeFileSync(join(scent, "2026-05-01.md"), "# mood: steady\n", "utf-8");
    writeFileSync(memory, "# MEMORY\n\n- mood: restless\n- mood: frayed\n", "utf-8");

    const result = run();

    expect(result.code).toBe(1);
    expect(result.report).toContain("diverged");
    expect(result.report).toContain("frayed");
  });

  test("duplicate topic details pair each memory line number with its own text", () => {
    writeFileSync(join(scent, "2026-05-01.md"), "# mood: steady\n", "utf-8");
    writeFileSync(
      memory,
      "# MEMORY\n\n- mood: restless\n- voice: calm\n- other: x\n- mood: frayed\n",
      "utf-8",
    );

    const result = run();

    expect(result.code).toBe(1);
    expect(result.report).toContain("MEMORY.md:3: restless");
    expect(result.report).toContain("MEMORY.md:6: frayed");
  });

  test("refuses a report destination that is the memory input", () => {
    const original = "# MEMORY\n\n- voice: held em stance\n";
    writeFileSync(join(scent, "2026-05-01.md"), "# voice: held em stance\n", "utf-8");
    writeFileSync(memory, original, "utf-8");

    const result = run({ REPORT_FILE: memory });

    expect(result.code).toBe(2);
    expect(result.err).toContain("MEMORY.md");
    expect(readFileSync(memory, "utf-8")).toBe(original);
  });

  test("refuses a report destination symlinked to the memory input", () => {
    const original = "# MEMORY\n\n- voice: held em stance\n";
    writeFileSync(join(scent, "2026-05-01.md"), "# voice: held em stance\n", "utf-8");
    writeFileSync(memory, original, "utf-8");
    const link = join(blade, "sneaky-report.md");
    symlinkSync(memory, link);

    const result = run({ REPORT_FILE: link });

    expect(result.code).toBe(2);
    expect(result.err).toContain("MEMORY.md");
    expect(readFileSync(memory, "utf-8")).toBe(original);
  });

  test("refuses a report destination hard-linked to the memory input", () => {
    const original = "# MEMORY\n\n- voice: held em stance\n";
    writeFileSync(join(scent, "2026-05-01.md"), "# voice: held em stance\n", "utf-8");
    writeFileSync(memory, original, "utf-8");
    const link = join(blade, "hard-report.md");
    linkSync(memory, link);

    const result = run({ REPORT_FILE: link });

    expect(result.code).toBe(2);
    expect(result.err).toContain("MEMORY.md");
    expect(readFileSync(memory, "utf-8")).toBe(original);
    expect(readFileSync(link, "utf-8")).toBe(original);
  });

  test("refuses a report destination hard-linked to a SCENT residue", () => {
    const original = "# voice: held em stance\n";
    const residueFile = join(scent, "2026-05-01.md");
    writeFileSync(residueFile, original, "utf-8");
    writeFileSync(memory, "# MEMORY\n\n- voice: held em stance\n", "utf-8");
    const link = join(blade, "hard-report.md");
    linkSync(residueFile, link);

    const result = run({ REPORT_FILE: link });

    expect(result.code).toBe(2);
    expect(result.err).toContain("SCENT");
    expect(readFileSync(residueFile, "utf-8")).toBe(original);
    expect(readFileSync(link, "utf-8")).toBe(original);
  });

  test("refuses a report destination inside the SCENT directory", () => {
    const original = "# voice: held em stance\n";
    writeFileSync(join(scent, "2026-05-01.md"), original, "utf-8");
    writeFileSync(memory, "# MEMORY\n\n- voice: held em stance\n", "utf-8");

    const result = run({ REPORT_FILE: join(scent, "consistency-report.md") });

    expect(result.code).toBe(2);
    expect(result.err).toContain("SCENT");
    expect(readFileSync(join(scent, "2026-05-01.md"), "utf-8")).toBe(original);
  });

  test("unreadable memory input is an input error and leaves no stale report", () => {
    writeFileSync(join(scent, "2026-05-01.md"), "# voice: held em stance\n", "utf-8");
    writeFileSync(memory, "# MEMORY\n\n- voice: held em stance\n", "utf-8");
    expect(run().code).toBe(0);
    expect(existsSync(report)).toBe(true);

    chmodSync(memory, 0o000);
    try {
      const result = run();

      expect(result.code).toBe(2);
      expect(result.err).toContain("MEMORY.md");
      expect(result.report).toBe("");
    } finally {
      chmodSync(memory, 0o600);
    }
  });

  test("unreadable residue is an input error and leaves no stale clean report", () => {
    const residueFile = join(scent, "2026-05-01.md");
    writeFileSync(residueFile, "# voice: held em stance\n", "utf-8");
    writeFileSync(memory, "# MEMORY\n\n- voice: held em stance\n", "utf-8");
    expect(run().code).toBe(0);
    expect(existsSync(report)).toBe(true);

    chmodSync(residueFile, 0o000);
    try {
      const result = run();

      expect(result.code).toBe(2);
      expect(result.err).toContain("2026-05-01.md");
      expect(result.report).toBe("");
    } finally {
      chmodSync(residueFile, 0o600);
    }
  });

  test("a report path with a .. component behind a missing directory is rejected", () => {
    const original = "# MEMORY\n\n- voice: held em stance\n";
    writeFileSync(join(scent, "2026-05-01.md"), "# voice: held em stance\n", "utf-8");
    writeFileSync(memory, original, "utf-8");
    const abel = join(blade, "..");
    const alias = `${abel}/missing/../MEMORY.md`;

    const result = run({ REPORT_FILE: alias });

    expect(result.code).toBe(2);
    expect(result.err).toContain("..");
    expect(readFileSync(memory, "utf-8")).toBe(original);
    expect(existsSync(join(abel, "missing"))).toBe(false);
  });

  test("a report path with .. that would reach a residue is rejected", () => {
    const original = "# voice: held em stance\n";
    const residueFile = join(scent, "2026-05-01.md");
    writeFileSync(residueFile, original, "utf-8");
    writeFileSync(memory, "# MEMORY\n\n- voice: held em stance\n", "utf-8");
    const alias = `${blade}/ghost/../SCENT/2026-05-01.md`;

    const result = run({ REPORT_FILE: alias });

    expect(result.code).toBe(2);
    expect(result.err).toContain("..");
    expect(readFileSync(residueFile, "utf-8")).toBe(original);
  });

  test("a report directory that cannot be created is an input error", () => {
    writeFileSync(join(scent, "2026-05-01.md"), "# voice: held em stance\n", "utf-8");
    writeFileSync(memory, "# MEMORY\n\n- voice: held em stance\n", "utf-8");
    const blocker = join(blade, "not-a-directory");
    writeFileSync(blocker, "x", "utf-8");

    const result = run({ REPORT_FILE: join(blocker, "sub", "report.md") });

    expect(result.code).toBe(2);
    expect(result.err).toContain("report");
  });

  test("a missing report directory is created", () => {
    writeFileSync(join(scent, "2026-05-01.md"), "# voice: held em stance\n", "utf-8");
    writeFileSync(memory, "# MEMORY\n\n- voice: held em stance\n", "utf-8");
    const nested = join(blade, "reports/2026/05/report.md");

    const result = run({ REPORT_FILE: nested });

    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    expect(readFileSync(nested, "utf-8")).toContain("Mismatches: 0");
  });

  test("a report destination that is an existing directory is an input error", () => {
    writeFileSync(join(scent, "2026-05-01.md"), "# voice: held em stance\n", "utf-8");
    writeFileSync(memory, "# MEMORY\n\n- voice: held em stance\n", "utf-8");
    const destination = join(blade, "reports");
    mkdirSync(destination, { recursive: true });

    const result = run({ REPORT_FILE: destination });

    expect(result.code).toBe(2);
    expect(result.err).toContain("directory");
    // "mv -f" onto a directory moves the file *inside* it and returns 0, so the
    // run would print a report path that holds no report. Nothing may be left
    // behind inside the destination instead.
    expect(readdirSync(destination)).toEqual([]);
  });

  test("a report destination symlinked to a directory is an input error", () => {
    writeFileSync(join(scent, "2026-05-01.md"), "# voice: held em stance\n", "utf-8");
    writeFileSync(memory, "# MEMORY\n\n- voice: held em stance\n", "utf-8");
    const target = join(root, "real-reports");
    mkdirSync(target, { recursive: true });
    const link = join(blade, "link-reports");
    symlinkSync(target, link);

    const result = run({ REPORT_FILE: link });

    expect(result.code).toBe(2);
    expect(result.err).toContain("directory");
    expect(readdirSync(target)).toEqual([]);
  });

  test("a destination that becomes a directory during the write is an input error", () => {
    writeFileSync(join(scent, "2026-05-01.md"), "# voice: held em stance\n", "utf-8");
    writeFileSync(memory, "# MEMORY\n\n- voice: held em stance\n", "utf-8");
    const destination = join(blade, "late-dir");
    // A "mv" shim that turns the destination into a directory right before the
    // rename, which is the race the post-rename check guards against.
    const shims = join(root, "shims");
    mkdirSync(shims, { recursive: true });
    const shim = join(shims, "mv");
    writeFileSync(
      shim,
      '#!/usr/bin/env bash\nif [[ "$1" == "-f" ]]; then mkdir -p "$3"; fi\nexec /bin/mv "$@"\n',
      "utf-8",
    );
    chmodSync(shim, 0o755);

    const result = run({ REPORT_FILE: destination, PATH: `${shims}:${process.env.PATH}` });

    expect(result.code).toBe(2);
    expect(result.err).toContain("became a directory");
    expect(readdirSync(destination)).toEqual([]);
  });

  test("a failing run with a directory destination leaves nothing inside it", () => {
    writeFileSync(join(scent, "2026-05-01.md"), "# voice: held em stance\n", "utf-8");
    writeFileSync(memory, "# MEMORY\n\n- voice: held em stance\n", "utf-8");
    const destination = join(blade, "reports");
    mkdirSync(destination, { recursive: true });

    // die() clears the previous report; clear_report() must not rename the
    // empty temp file into the destination directory either.
    const result = run({ REPORT_FILE: destination, MEMORY_FILE: join(root, "missing.md") });

    expect(result.code).toBe(2);
    expect(readdirSync(destination)).toEqual([]);
  });

  test("a clean run writes a writable report inside a read-only directory", () => {
    writeFileSync(join(scent, "2026-05-01.md"), "# voice: held em stance\n", "utf-8");
    writeFileSync(memory, "# MEMORY\n\n- voice: held em stance\n", "utf-8");
    const dir = join(blade, "readonly");
    mkdirSync(dir, { recursive: true });
    const destination = join(dir, "report.md");
    writeFileSync(destination, "stale\n", "utf-8");

    chmodSync(dir, 0o555);
    try {
      const result = run({ REPORT_FILE: destination });

      // The directory forbids creating an entry, so the temp-and-rename cannot
      // work; the file itself is writable, so truncating in place still does.
      expect(result.code).toBe(0);
      expect(result.err).toBe("");
      expect(readFileSync(destination, "utf-8")).toContain("Mismatches: 0");
    } finally {
      chmodSync(dir, 0o755);
    }
  });

  test("a first run cannot create a report inside a read-only directory", () => {
    writeFileSync(join(scent, "2026-05-01.md"), "# voice: held em stance\n", "utf-8");
    writeFileSync(memory, "# MEMORY\n\n- voice: held em stance\n", "utf-8");
    const dir = join(blade, "readonly");
    mkdirSync(dir, { recursive: true });
    const destination = join(dir, "report.md");

    chmodSync(dir, 0o555);
    try {
      const result = run({ REPORT_FILE: destination });

      // The truncation fallback only helps an existing report: a read-only
      // directory forbids creating the entry, so a first run fails loudly
      // instead of reporting success for a file it never wrote.
      expect(result.code).toBe(2);
      expect(result.err).toContain("cannot write report");
      expect(existsSync(destination)).toBe(false);
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      chmodSync(dir, 0o755);
    }
  });

  test("a failing run clears a writable report inside a read-only directory", () => {
    writeFileSync(join(scent, "2026-05-01.md"), "# voice: held em stance\n", "utf-8");
    writeFileSync(memory, "# MEMORY\n\n- voice: held em stance\n", "utf-8");
    const dir = join(blade, "readonly");
    mkdirSync(dir, { recursive: true });
    const destination = join(dir, "report.md");
    expect(run({ REPORT_FILE: destination }).code).toBe(0);
    expect(readFileSync(destination, "utf-8")).toContain("No mismatches");

    chmodSync(dir, 0o555);
    try {
      const result = run({ REPORT_FILE: destination, MEMORY_FILE: join(root, "missing.md") });

      expect(result.code).toBe(2);
      // The rename needs a writable directory; the truncation fallback does not,
      // so the stale clean verdict must not survive the nonzero exit.
      expect(readFileSync(destination, "utf-8")).toBe("");
    } finally {
      chmodSync(dir, 0o755);
    }
  });

  test("a memory path with a .. component behind a missing directory is rejected before the report truncation", () => {
    const original = "# MEMORY\n\n- voice: held em stance\n";
    writeFileSync(join(scent, "2026-05-01.md"), "# voice: held em stance\n", "utf-8");
    writeFileSync(memory, original, "utf-8");
    const abel = join(blade, "..");
    const alias = `${abel}/ghost/../MEMORY.md`;

    const result = run({ MEMORY_FILE: alias, REPORT_FILE: memory });

    expect(result.code).toBe(2);
    expect(result.err).toContain("..");
    expect(result.err).toContain("MEMORY_FILE");
    expect(readFileSync(memory, "utf-8")).toBe(original);
    expect(existsSync(join(abel, "ghost"))).toBe(false);
  });

  test("a SCENT path with a .. component behind a missing directory is rejected before the report truncation", () => {
    const original = "# voice: held em stance\n";
    const residueFile = join(scent, "2026-05-01.md");
    writeFileSync(residueFile, original, "utf-8");
    writeFileSync(memory, "# MEMORY\n\n- voice: held em stance\n", "utf-8");
    const alias = `${blade}/ghost/../SCENT`;

    const result = run({
      SCENT_DIR: alias,
      REPORT_FILE: join(scent, "consistency-report.md"),
    });

    expect(result.code).toBe(2);
    expect(result.err).toContain("..");
    expect(result.err).toContain("SCENT_DIR");
    expect(readFileSync(residueFile, "utf-8")).toBe(original);
    expect(existsSync(join(scent, "consistency-report.md"))).toBe(false);
    expect(existsSync(join(blade, "ghost"))).toBe(false);
  });

  test("a symlinked memory path whose canonical form carries a .. behind a missing directory is rejected", () => {
    const original = "# MEMORY\n\n- voice: held em stance\n";
    writeFileSync(join(scent, "2026-05-01.md"), "# voice: held em stance\n", "utf-8");
    writeFileSync(memory, original, "utf-8");
    const abel = join(blade, "..");
    const link = join(root, "memlink.md");
    symlinkSync(`${abel}/ghost/../MEMORY.md`, link);

    const result = run({ MEMORY_FILE: link, REPORT_FILE: memory });

    expect(result.code).toBe(2);
    expect(result.err).toContain("..");
    expect(readFileSync(memory, "utf-8")).toBe(original);
  });

  test("a memory path expressed with .. through existing directories is accepted", () => {
    writeFileSync(join(scent, "2026-05-01.md"), "# voice: held em stance\n", "utf-8");
    writeFileSync(memory, "# MEMORY\n\n- voice: held em stance\n", "utf-8");
    const abel = join(blade, "..");

    const result = run({ MEMORY_FILE: `${abel}/MEMORY.md` });

    expect(result.code).toBe(0);
    expect(result.report).toContain("Mismatches: 0");
  });

  test("a relative .. memory path run from the BLADE directory is accepted", () => {
    writeFileSync(join(scent, "2026-05-01.md"), "# voice: held em stance\n", "utf-8");
    writeFileSync(memory, "# MEMORY\n\n- voice: held em stance\n", "utf-8");

    const result = run({ MEMORY_FILE: "../MEMORY.md", cwd: blade });

    expect(result.code).toBe(0);
    expect(result.report).toContain("Mismatches: 0");
  });

  test("a SCENT path expressed with .. through existing directories is accepted", () => {
    writeFileSync(join(scent, "2026-05-01.md"), "# voice: held em stance\n", "utf-8");
    writeFileSync(memory, "# MEMORY\n\n- voice: held em stance\n", "utf-8");

    const result = run({ SCENT_DIR: `../BLADE/SCENT`, cwd: blade });

    expect(result.code).toBe(0);
    expect(result.report).toContain("Mismatches: 0");
  });

  test("a report path with .. that steps out of the residues directory is accepted", () => {
    writeFileSync(join(scent, "2026-05-01.md"), "# voice: held em stance\n", "utf-8");
    writeFileSync(memory, "# MEMORY\n\n- voice: held em stance\n", "utf-8");
    const out = join(blade, "out");

    // The ancestor walk compares inodes; the raw "SCENT/.." names the residues
    // directory even though the file the kernel creates is beside it. Walk the
    // canonical form so a legitimate ".." is not rejected as an alias.
    const result = run({ REPORT_FILE: `${scent}/../out` });

    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    expect(readFileSync(out, "utf-8")).toContain("Mismatches: 0");
  });

  test("a report path with .. behind a differently cased residues directory is accepted", () => {
    writeFileSync(join(scent, "2026-05-01.md"), "# voice: held em stance\n", "utf-8");
    writeFileSync(memory, "# MEMORY\n\n- voice: held em stance\n", "utf-8");
    const out = join(blade, "out");

    const result = run({ REPORT_FILE: `${blade}/sCent/../out` });

    if (caseInsensitiveFilesystem(join(blade, "sCent"), scent)) {
      // The kernel resolves the case variant to the real SCENT directory, so
      // "sCent/.." leaves it again and the report lands beside it.
      expect(result.code).toBe(0);
      expect(result.err).toBe("");
      expect(readFileSync(out, "utf-8")).toContain("Mismatches: 0");
    } else {
      // A genuinely different directory that does not exist: the ".." is left
      // in the canonical form and rejected, as the phantom-shape guard requires.
      expect(result.code).toBe(2);
      expect(result.err).toContain("..");
      expect(existsSync(out)).toBe(false);
    }
  });

  test("a relative .. report path run from inside the residues directory is accepted", () => {
    writeFileSync(join(scent, "2026-05-01.md"), "# voice: held em stance\n", "utf-8");
    writeFileSync(memory, "# MEMORY\n\n- voice: held em stance\n", "utf-8");
    const out = join(blade, "out");

    const result = run({ REPORT_FILE: "../out", cwd: scent });

    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    expect(readFileSync(out, "utf-8")).toContain("Mismatches: 0");
  });

  test("a failed run clears a read-only report left by a previous run", () => {
    writeFileSync(join(scent, "2026-05-01.md"), "# voice: held em stance\n", "utf-8");
    writeFileSync(memory, "# MEMORY\n\n- voice: held em stance\n", "utf-8");
    expect(run().code).toBe(0);
    expect(readFileSync(report, "utf-8")).toContain("No mismatches");

    chmodSync(report, 0o444);
    try {
      const result = run({ MEMORY_FILE: join(root, "missing-MEMORY.md") });

      expect(result.code).toBe(2);
      // A read-only stale report must not survive: a plain ">" would fail and
      // leave the previous run's clean verdict behind a nonzero exit.
      expect(readFileSync(report, "utf-8")).toBe("");
    } finally {
      chmodSync(report, 0o644);
    }
  });

  test("a clean run replaces a read-only report left by a previous run", () => {
    writeFileSync(join(scent, "2026-05-01.md"), "# voice: held em stance\n", "utf-8");
    writeFileSync(memory, "# MEMORY\n\n- voice: held em stance\n", "utf-8");
    writeFileSync(report, "No mismatches: stale body\n", "utf-8");

    chmodSync(report, 0o444);
    try {
      const result = run();

      expect(result.code).toBe(0);
      expect(result.err).toBe("");
      // The report is written to a temporary file and renamed into place, so the
      // read-only mode of the old file cannot turn a clean run into an error.
      expect(readFileSync(report, "utf-8")).toContain("No mismatches: every SCENT residue");
    } finally {
      chmodSync(report, 0o644);
    }
  });

  test("a report destination spelled with a different letter case than SCENT is rejected", () => {
    writeFileSync(join(scent, "2026-05-01.md"), "# voice: held em stance\n", "utf-8");
    writeFileSync(memory, "# MEMORY\n\n- voice: held em stance\n", "utf-8");
    // The string guard is case-sensitive; on a case-insensitive filesystem the
    // kernel treats this directory as the real SCENT directory, so a new report
    // would land among the residues as silent litter: nothing cleans it up. It
    // is not a false mismatch — the residue parser requires a "# topic:" line
    // and a report body has none.
    const variant = join(blade, "scent", "consistency-report.md");

    const result = run({ REPORT_FILE: variant });

    if (caseInsensitiveFilesystem(join(blade, "scent"), scent)) {
      expect(result.code).toBe(2);
      expect(result.err).toContain("SCENT");
      expect(existsSync(join(scent, "consistency-report.md"))).toBe(false);
    } else {
      expect(result.code).toBe(0);
    }
  });

  test("a memory topic may be padded with whitespace before its colon", () => {
    writeFileSync(join(scent, "2026-05-01.md"), "# a: done\n", "utf-8");
    writeFileSync(memory, "# MEMORY\n\n- a : done\n", "utf-8");

    const result = run();

    expect(result.code).toBe(0);
    expect(result.report).toContain("Mismatches: 0");
  });

  test("rejects residue followed by '?' and negation as in issue #891", () => {
    writeFileSync(join(scent, "2026-05-01.md"), "# status: deploy: approved\n", "utf-8");
    writeFileSync(memory, "# MEMORY\n\n- status: deploy: approved? no, rejected\n", "utf-8");

    const result = run();

    expect(result.code).toBe(1);
    expect(result.report).toContain("Mismatches: 1");
    expect(result.report).toContain("diverged");
  });

  test("rejects residue followed immediately by 'not' as in issue #891", () => {
    writeFileSync(join(scent, "2026-05-01.md"), "# deploy: done\n", "utf-8");
    writeFileSync(memory, "# MEMORY\n\n- deploy: done not\n", "utf-8");

    const result = run();

    expect(result.code).toBe(1);
    expect(result.report).toContain("Mismatches: 1");
    expect(result.report).toContain("diverged");
  });

  test("rejects case variants of no, not, and never after a residue", () => {
    for (const word of ["NO", "Not", "NEVER"]) {
      writeFileSync(join(scent, "2026-05-01.md"), "# deploy: done\n", "utf-8");
      writeFileSync(memory, `# MEMORY\n\n- deploy: done ${word}\n`, "utf-8");

      const result = run();

      expect(result.code).toBe(1);
      expect(result.report).toContain("Mismatches: 1");
      expect(result.report).toContain("diverged");
    }
  });

  test("rejects punctuation before a trailing negation word", () => {
    writeFileSync(join(scent, "2026-05-01.md"), "# deploy: done\n", "utf-8");
    writeFileSync(memory, "# MEMORY\n\n- deploy: done, not yet\n", "utf-8");

    const result = run();

    expect(result.code).toBe(1);
    expect(result.report).toContain("Mismatches: 1");
    expect(result.report).toContain("diverged");
  });

  test("rejects '?' immediately after residue or after whitespace", () => {
    for (const entry of ["done? unclear", "done ? later"]) {
      writeFileSync(join(scent, "2026-05-01.md"), "# deploy: done\n", "utf-8");
      writeFileSync(memory, `# MEMORY\n\n- deploy: ${entry}\n`, "utf-8");

      const result = run();

      expect(result.code).toBe(1);
      expect(result.report).toContain("Mismatches: 1");
      expect(result.report).toContain("diverged");
    }
  });

  test("allows non-negating words starting with 'no' or 'not' after residue", () => {
    const cases: Array<[string, string, string]> = [
      ["status", "deploy: approved", "deploy: approved, noted in log"],
      ["voice", "held em stance", "held em stance, notably in reviews"],
    ];
    for (const [topic, residue, entry] of cases) {
      writeFileSync(join(scent, "2026-05-01.md"), `# ${topic}: ${residue}\n`, "utf-8");
      writeFileSync(memory, `# MEMORY\n\n- ${topic}: ${entry}\n`, "utf-8");

      const result = run();

      expect(result.code).toBe(0);
      expect(result.report).toContain("Mismatches: 0");
    }
  });
});
