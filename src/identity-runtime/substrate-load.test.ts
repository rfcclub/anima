import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { buildPathRewriter, mappedSubstrateLoader, rewriteProjectionPaths, type SubstrateLoaderPort } from "./substrate-load";

/** Every scope the fixture map declares, for tests that are not about authorization. */
const ALL_SCOPES = ["identity_core", "current_state", "relationship"];

let roots: string[] = [];

afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots = [];
});

/** A fixture substrate: three declared files, one undeclared file, one escaping symlink. */
function makeSubstrate(): { root: string; outside: string; loader: SubstrateLoaderPort } {
  const base = mkdtempSync(join(tmpdir(), "substrate-load-"));
  roots.push(base);
  const root = join(base, "substrate");
  const outside = join(base, "outside.md");
  writeFileSync(outside, "outside secret\n");
  mkdirSync(join(root, "0_SOUL"), { recursive: true });
  mkdirSync(join(root, "1_EGO"), { recursive: true });
  mkdirSync(join(root, "state"), { recursive: true });
  writeFileSync(join(root, "0_SOUL", "axioms.md"), "# Axioms\n\nI. Fixture axiom.\n");
  writeFileSync(join(root, "1_EGO", "self.md"), "# Self\n\nI am a fixture.\n");
  writeFileSync(join(root, "state", "operational.md"), "# State\n\nOperational.\n");
  writeFileSync(join(root, "secret.md"), "# Secret\n\nUndeclared.\n");
  writeFileSync(join(root, "0_SOUL", "escape.md"), "placeholder\n");
  // Declared by the map, but resolves outside the substrate root: must be refused.
  rmSync(join(root, "0_SOUL", "escape.md"));
  symlinkSync(outside, join(root, "0_SOUL", "escape.md"));
  // Declared by the identity_core glob, but its target is undeclared: the
  // symlink must not make an undeclared file readable.
  symlinkSync("../secret.md", join(root, "0_SOUL", "private-link.md"));
  // Declared by current_state, but the target is declared only by
  // identity_core: a symlink must not cross the scope boundary either.
  symlinkSync("../0_SOUL/axioms.md", join(root, "state", "axioms-link.md"));
  // A dangling symlink must not be listed, and its failure must not carry a
  // host path back to the client.
  symlinkSync("missing-target.md", join(root, "state", "dangling.md"));

  const map = {
    version: 1,
    agent_id: "bruno",
    substrate_type: "substrate",
    root,
    required_scopes: ["identity_core", "current_state"],
    scopes: {
      identity_core: {
        description: "Stable identity.",
        required: true,
        sources: [{ type: "paths", paths: ["0_SOUL/", "1_EGO/"], trust: "high", weight: 1, evidence_required: false }],
      },
      current_state: {
        description: "Current state.",
        required: true,
        sources: [{ type: "paths", paths: ["state/"], trust: "medium", weight: 0.8, evidence_required: false }],
      },
      relationship: {
        description: "Relationship.",
        required: false,
        sources: [{ type: "paths", paths: ["0_SOUL/escape.md"], trust: "high", weight: 1, evidence_required: false }],
      },
    },
  };
  return { root, outside, loader: mappedSubstrateLoader({ mapContent: JSON.stringify(map), rootOverride: root }) };
}

describe("substrate virtual mapping", () => {
  test("lists only files the substrate map declares, as agent-relative virtual ids", async () => {
    const { root, loader } = makeSubstrate();

    const mapping = await loader.mapping(ALL_SCOPES);

    expect(mapping.map((entry) => entry.id)).toEqual([
      "bruno/0_SOUL/axioms.md",
      "bruno/1_EGO/self.md",
      "bruno/state/operational.md",
    ]);
    expect(mapping[0]).toMatchObject({ scope: "identity_core", trust: "high" });
    expect(mapping[0].size).toBeGreaterThan(0);
    // Neither the declared-but-escaping symlink nor an undeclared file is part of the mapping.
    expect(mapping.map((entry) => entry.id)).not.toContain("bruno/0_SOUL/escape.md");
    expect(mapping.map((entry) => entry.id)).not.toContain("bruno/secret.md");
    expect(mapping.map((entry) => entry.id)).not.toContain("bruno/0_SOUL/private-link.md");
    expect(mapping.map((entry) => entry.id)).not.toContain("bruno/state/axioms-link.md");
    expect(mapping.map((entry) => entry.id)).not.toContain("bruno/state/dangling.md");
    // The mapping never carries a real path, not even the substrate root.
    expect(JSON.stringify(mapping)).not.toContain(root);
  });

  test("lists nothing and grants nothing without an explicit scope grant", async () => {
    const { loader } = makeSubstrate();

    await expect(loader.mapping([])).resolves.toEqual([]);
    await expect(loader.load("bruno/1_EGO/self.md", [])).rejects.toThrow(/not granted/);
  });

  test("lists and loads only the scopes granted to the caller", async () => {
    const { loader } = makeSubstrate();

    const mapping = await loader.mapping(["current_state"]);

    expect(mapping.map((entry) => entry.id)).toEqual(["bruno/state/operational.md"]);
    await expect(loader.load("bruno/0_SOUL/axioms.md", ["current_state"])).rejects.toThrow(/not granted/);
  });

  test("loads a declared file by its virtual id", async () => {
    const { loader } = makeSubstrate();

    await expect(loader.load("bruno/1_EGO/self.md", ALL_SCOPES)).resolves.toMatchObject({
      id: "bruno/1_EGO/self.md",
      content: "# Self\n\nI am a fixture.\n",
    });
  });
});

describe("substrate load containment", () => {
  test("refuses a traversal virtual id", async () => {
    const { loader } = makeSubstrate();

    await expect(loader.load("bruno/0_SOUL/../../outside.md", ALL_SCOPES)).rejects.toThrow(/not declared/);
    await expect(loader.load("../outside.md", ALL_SCOPES)).rejects.toThrow(/not declared/);
    await expect(loader.load("bruno/../../../etc/passwd", ALL_SCOPES)).rejects.toThrow(/not declared/);
  });

  test("refuses a declared path that is a symlink out of the substrate root", async () => {
    const { loader } = makeSubstrate();

    await expect(loader.load("bruno/0_SOUL/escape.md", ALL_SCOPES)).rejects.toThrow(/substrate root/);
  });

  test("refuses a file the map does not declare", async () => {
    const { loader } = makeSubstrate();

    await expect(loader.load("bruno/secret.md", ALL_SCOPES)).rejects.toThrow(/not declared/);
    await expect(loader.load("bruno/0_SOUL/missing.md", ALL_SCOPES)).rejects.toThrow(/not declared/);
  });

  test("refuses a declared symlink whose target is not itself declared", async () => {
    const { loader } = makeSubstrate();

    await expect(loader.load("bruno/0_SOUL/private-link.md", ALL_SCOPES))
      .rejects.toThrow(/^substrate file is not declared: bruno\/0_SOUL\/private-link\.md$/);
  });

  test("refuses a declared symlink whose target is declared only in another scope", async () => {
    const { loader } = makeSubstrate();

    await expect(loader.load("bruno/state/axioms-link.md", ALL_SCOPES))
      .rejects.toThrow(/^substrate file is not declared: bruno\/state\/axioms-link\.md$/);
  });

  test("does not list a dangling symlink or leak its host path", async () => {
    const { loader } = makeSubstrate();

    const mapping = await loader.mapping(ALL_SCOPES);
    expect(mapping.map((entry) => entry.id)).not.toContain("bruno/state/dangling.md");
    await expect(loader.load("bruno/state/dangling.md", ALL_SCOPES))
      .rejects.toThrow(/^substrate file is not declared: bruno\/state\/dangling\.md$/);
  });

  test("refuses a virtual id belonging to another agent", async () => {
    const { loader } = makeSubstrate();

    await expect(loader.load("eli/0_SOUL/axioms.md", ALL_SCOPES)).rejects.toThrow(/not declared/);
  });
});

describe("rewriteProjectionPaths", () => {
  test("turns declared host paths into virtual ids and hides every other path under the root", async () => {
    const { root, loader } = makeSubstrate();
    const rewriter = await buildPathRewriter(loader, "bruno", root, ["identity_core"]);
    const prompt = `See ${root}/0_SOUL/axioms.md, not ${root}/secret.md. Also "${root}/state/operational.md".`;

    const rewritten = rewriteProjectionPaths(prompt, rewriter, root);

    expect(rewritten).toBe(
      'See bruno/0_SOUL/axioms.md, not [undeclared substrate path]. Also "[undeclared substrate path]".',
    );
    expect(rewritten).not.toContain(root);
  });

  test("hides home directory and ~/ paths outside the substrate root", async () => {
    const { root, loader } = makeSubstrate();
    const rewriter = await buildPathRewriter(loader, "bruno", root, ["identity_core"]);
    const prompt = `Read ~/notes/a.md and ${homedir()}/work/b.md. Keep a~b and /api/x.`;

    const rewritten = rewriteProjectionPaths(prompt, rewriter, root);

    expect(rewritten).toBe(
      "Read [undeclared substrate path] and [undeclared substrate path]. Keep a~b and /api/x.",
    );
  });

  test("respects the home boundary and hides the bare home directory", async () => {
    const { root, loader } = makeSubstrate();
    const rewriter = await buildPathRewriter(loader, "bruno", root, ["identity_core"]);
    const home = homedir();
    const prompt = `${home}-backup/keys.pem ${home}2/x home=${home}. ${home}/k`;

    const rewritten = rewriteProjectionPaths(prompt, rewriter, root);

    expect(rewritten).toBe(
      `${home}-backup/keys.pem ${home}2/x home=[undeclared substrate path]. [undeclared substrate path]`,
    );
  });

  test("leaves URLs alone, hides file:// and dash-prefixed home paths, and spans spaces", async () => {
    const { root, loader } = makeSubstrate();
    const rewriter = await buildPathRewriter(loader, "bruno", root, ["identity_core"]);
    const home = homedir();
    const U = "[undeclared substrate path]";
    const prompt = `https://example.com/~/foo file://${home}/.ssh/id_rsa x-${home}/y ${home}/Library/Application Support/anima/key.pem`;

    const rewritten = rewriteProjectionPaths(prompt, rewriter, root);

    expect(rewritten).toBe(`https://example.com/~/foo file://${U} x-${U} ${U}`);
  });
});

describe("rewriteProjectionPaths declared-first resolution", () => {
  /** A substrate with declared files whose names or neighbours defeat a letter-case guess. */
  function makeNotesSubstrate() {
    const base = mkdtempSync(join(tmpdir(), "substrate-notes-"));
    roots.push(base);
    const root = join(base, "substrate");
    mkdirSync(join(root, "notes"), { recursive: true });
    mkdirSync(join(root, "my keys"), { recursive: true });
    writeFileSync(join(root, "notes", "plain.md"), "plain\n");
    writeFileSync(join(root, "notes", "My Notes.md"), "notes\n");
    writeFileSync(join(root, "notes", "a.md"), "a\n");
    writeFileSync(join(root, "my keys", "id_rsa"), "key\n");
    writeFileSync(join(root, "notes", "index.md"), `See ${root}/notes/plain.md I/O handling notes.\n`);
    writeFileSync(join(root, "secret.md"), "undeclared\n");
    const map = {
      agent_id: "bruno",
      root,
      scopes: {
        identity_core: {
          sources: [{ type: "paths", paths: ["notes/", "my keys/"], trust: "high" }],
        },
      },
    };
    const loader = mappedSubstrateLoader({ mapContent: JSON.stringify(map), rootOverride: root });
    return { root, loader };
  }

  test("keeps a declared file as its virtual id when prose after it looks like a path", async () => {
    const { root, loader } = makeNotesSubstrate();
    const rewriter = await buildPathRewriter(loader, "bruno", root, ["identity_core"]);
    const prompt = [
      `Keep ${root}/notes/plain.md I/O errors, and the rest survives`,
      `reads ${root}/notes/plain.md 2026/12/20`,
      `see ${root}/notes/plain.md CI/CD pipeline`,
    ].join("\n");

    const rewritten = rewriteProjectionPaths(prompt, rewriter, root);

    expect(rewritten).toBe([
      "Keep bruno/notes/plain.md I/O errors, and the rest survives",
      "reads bruno/notes/plain.md 2026/12/20",
      "see bruno/notes/plain.md CI/CD pipeline",
    ].join("\n"));
  });

  test("resolves declared files with spaces and lowercase continuations verbatim", async () => {
    const { root, loader } = makeNotesSubstrate();
    const rewriter = await buildPathRewriter(loader, "bruno", root, ["identity_core"]);
    const prompt = [
      `see ${root}/notes/My Notes.md here`,
      `see ${root}/my keys/id_rsa now`,
      `see ${root}/notes/plain.md now`,
    ].join("\n");

    const rewritten = rewriteProjectionPaths(prompt, rewriter, root);

    expect(rewritten).toBe([
      "see bruno/notes/My Notes.md here",
      "see bruno/my keys/id_rsa now",
      "see bruno/notes/plain.md now",
    ].join("\n"));
  });

  test("does not take a longer name that merely starts with a declared path", async () => {
    const { root, loader } = makeNotesSubstrate();
    const rewriter = await buildPathRewriter(loader, "bruno", root, ["identity_core"]);

    expect(rewriteProjectionPaths(`see ${root}/notes/a.md.bak now`, rewriter, root))
      .toBe("see [undeclared substrate path] now");
    expect(rewriteProjectionPaths(`see ${root}/notes/a.md-2 now`, rewriter, root))
      .toBe("see [undeclared substrate path] now");
  });

  test("treats a non-ASCII letter after a declared file as a longer undeclared name", async () => {
    const base = mkdtempSync(join(tmpdir(), "substrate-unicode-"));
    roots.push(base);
    const root = join(base, "substrate");
    mkdirSync(join(root, "notes", "a.mdを参照"), { recursive: true });
    writeFileSync(join(root, "notes", "a.md"), "a\n");
    writeFileSync(join(root, "notes", "a.mdé"), "undeclared\n");
    writeFileSync(join(root, "notes", "a.md.gốc"), "undeclared\n");
    writeFileSync(join(root, "notes", "a.mdを参照", "x.md"), "undeclared\n");
    const map = {
      agent_id: "bruno",
      root,
      scopes: { identity_core: { sources: [{ type: "paths", paths: ["notes/a.md"], trust: "high" }] } },
    };
    const loader = mappedSubstrateLoader({ mapContent: JSON.stringify(map), rootOverride: root });
    const mapping = await loader.mapping(["identity_core"]);
    expect(mapping.map((entry) => entry.id)).toEqual(["bruno/notes/a.md"]);
    const rewriter = await buildPathRewriter(loader, "bruno", root, ["identity_core"]);

    // A non-ASCII letter is a word character too: the longer name is a
    // different file, not the declared one with prose after it.
    expect(rewriteProjectionPaths(`see ${root}/notes/a.mdé now`, rewriter, root))
      .toBe("see [undeclared substrate path] now");
    expect(rewriteProjectionPaths(`see ${root}/notes/a.md.gốc now`, rewriter, root))
      .toBe("see [undeclared substrate path] now");
    expect(rewriteProjectionPaths(`see ${root}/notes/a.mdを参照/x.md now`, rewriter, root))
      .toBe("see [undeclared substrate path] now");
    expect(rewriteProjectionPaths(`see ${root}/notes/a.md._x now`, rewriter, root))
      .toBe("see [undeclared substrate path] now");
    expect(rewriteProjectionPaths(`see ${root}/notes/a.md\u{1D400} now`, rewriter, root))
      .toBe("see [undeclared substrate path] now");
    // Punctuation and whitespace still end the declared path.
    expect(rewriteProjectionPaths(`see ${root}/notes/a.md, then`, rewriter, root))
      .toBe("see bruno/notes/a.md, then");
    expect(rewriteProjectionPaths(`see ${root}/notes/a.md—dash`, rewriter, root))
      .toBe("see bruno/notes/a.md—dash");
  });

  test("pins over-capture for undeclared paths, where no mapping evidence exists", async () => {
    const { root, loader } = makeNotesSubstrate();
    const rewriter = await buildPathRewriter(loader, "bruno", root, ["identity_core"]);
    const home = homedir();
    const U = "[undeclared substrate path]";

    // Declared-path resolution does not apply to a file the map does not
    // declare, so the span rule decides regardless of letter case: dates and
    // space-separated segments before a slash are hidden with the path, while
    // trailing prose without a slash survives.
    expect(rewriteProjectionPaths(`reads ${root}/secret.md 2026/12/20`, rewriter, root))
      .toBe(`reads ${U}`);
    expect(rewriteProjectionPaths(`reads ${home}/notes 2026/12/20`, rewriter, root))
      .toBe(`reads ${U}`);
    expect(rewriteProjectionPaths(`reads ${home}/notes now`, rewriter, root))
      .toBe(`reads ${U} now`);

    // Uppercase and lowercase space continuations plus trailing prose.
    expect(rewriteProjectionPaths(`see ~/Library/Application Support/anima/key.pem then continue`, rewriter, root))
      .toBe(`see ${U} then continue`);
    expect(rewriteProjectionPaths(`see ~/Library/application support/anima/key.pem then continue`, rewriter, root))
      .toBe(`see ${U} then continue`);
    expect(rewriteProjectionPaths(`edit ~/projects/my app/src/main.ts and keep going`, rewriter, root))
      .toBe(`edit ${U} and keep going`);
    expect(rewriteProjectionPaths(`open ${root}/elsewhere/secret dir/private.md. Next sentence.`, rewriter, root))
      .toBe(`open ${U}. Next sentence.`);
    expect(rewriteProjectionPaths(`check ~/notes documents/2026 afterwards`, rewriter, root))
      .toBe(`check ${U} afterwards`);
    // Punctuation inside a segment continues the span when a slash follows.
    for (const seg of ["Smith, John", "Acme, Inc.", "St. Louis", "a; b", "a: b", "a! b", "a? b"]) {
      expect(rewriteProjectionPaths(`see ~/Documents/${seg}/taxes.pdf here`, rewriter, root))
        .toBe(`see ${U} here`);
      expect(rewriteProjectionPaths(`see ${root}/x/${seg}/taxes.pdf here`, rewriter, root))
        .toBe(`see ${U} here`);
    }
    expect(rewriteProjectionPaths(`see ~/Documents/a, then more text`, rewriter, root))
      .toBe(`see ${U}, then more text`);

    // Adjacent paths and URLs are not merged across space boundaries.
    expect(rewriteProjectionPaths(`see ${root}/secret.md /opt/other/file`, rewriter, root))
      .toBe(`see ${U} /opt/other/file`);
    expect(rewriteProjectionPaths(`see ${home}/notes \\share\\dir\\file`, rewriter, root))
      .toBe(`see ${U} \\share\\dir\\file`);
    expect(rewriteProjectionPaths(`see ${home}/notes https://example.com/a/b`, rewriter, root))
      .toBe(`see ${U} https://example.com/a/b`);
    expect(rewriteProjectionPaths(`see ${root}/elsewhere/secret dir/private.md x-${home}/y`, rewriter, root))
      .toBe(`see ${U} x-${U}`);

    // Mixed-case multi-path prompts combining URLs, file://, x-home, separate
    // home/root paths, and declared paths (in both orders).
    const multi = [
      `https://example.com/~/foo file://${home}/.ssh/id_rsa x-${home}/y ${home}/Library/application support/anima/key.pem ${root}/notes/plain.md ${root}/elsewhere/secret dir/private.md`,
      `${root}/notes/plain.md ~/projects/my app/src/main.ts ${root}/elsewhere/Secret Dir/private.md ~/notes documents/2026 https://example.com/docs/x file://${home}/a/b`,
      `${root}/elsewhere/secret dir/private.md ${root}/notes/plain.md ~/Library/Application Support/anima/key.pem x-${root}/notes/a.md`,
    ].join("\n");
    expect(rewriteProjectionPaths(multi, rewriter, root)).toBe([
      `https://example.com/~/foo file://${U} x-${U} ${U} bruno/notes/plain.md ${U}`,
      `bruno/notes/plain.md ${U} ${U} ${U} https://example.com/docs/x file://${U}`,
      `${U} bruno/notes/plain.md ${U} x-bruno/notes/a.md`,
    ].join("\n"));
  });

  test("handles apostrophes, balanced parens, and multi-space segments without crossing boundaries", async () => {
    const { root, loader } = makeNotesSubstrate();
    const rewriter = await buildPathRewriter(loader, "bruno", root, ["identity_core"]);
    const home = homedir();
    const U = "[undeclared substrate path]";

    // Intra-word apostrophes and balanced parenthesized groups inside paths.
    expect(rewriteProjectionPaths("see ~/Documents/Bob's notes/confidential here", rewriter, root))
      .toBe(`see ${U} here`);
    expect(rewriteProjectionPaths("see ~/Documents/team (old)/budget here", rewriter, root))
      .toBe(`see ${U} here`);
    expect(rewriteProjectionPaths("see ~/Documents/team(old)/budget here", rewriter, root))
      .toBe(`see ${U} here`);
    expect(rewriteProjectionPaths("see ~/Documents/team (old) here", rewriter, root))
      .toBe(`see ${U} (old) here`);

    // Outer quotes and outer parentheses remain intact.
    expect(rewriteProjectionPaths(`see '${home}/secret.md' here`, rewriter, root))
      .toBe(`see '${U}' here`);
    expect(rewriteProjectionPaths(`see '${home}/Bob's notes/confidential' here`, rewriter, root))
      .toBe(`see '${U}' here`);
    expect(rewriteProjectionPaths(`see (${home}/secret.md)`, rewriter, root))
      .toBe(`see (${U})`);
    expect(rewriteProjectionPaths(`see (${home}/team (old)/budget)`, rewriter, root))
      .toBe(`see (${U})`);
    expect(rewriteProjectionPaths(`see (${home}/secret.md) next foo/bar`, rewriter, root))
      .toBe(`see (${U}) next foo/bar`);

    // Multi-space directory segments before a slash.
    expect(rewriteProjectionPaths("see ~/Documents/2026 Q1 reports/acme/summary.docx here", rewriter, root))
      .toBe(`see ${U} here`);
    expect(rewriteProjectionPaths(`see ${root}/client files/2026 tax final/budget.xlsx here`, rewriter, root))
      .toBe(`see ${U} here`);
    expect(rewriteProjectionPaths(`see ~/a w1 w2 https://example.com/a/b`, rewriter, root))
      .toBe(`see ${U} w1 w2 https://example.com/a/b`);
    expect(rewriteProjectionPaths(`see ~/a w1 w2 x-${home}/y`, rewriter, root))
      .toBe(`see ${U} w1 w2 x-${U}`);
    expect(rewriteProjectionPaths(`see ~/a (see also http://example.com/x)`, rewriter, root))
      .toBe(`see ${U} (see also http://example.com/x)`);

    // Sentence/clause punctuation before space, double spaces, and newlines end the span.
    expect(rewriteProjectionPaths(`see ${root}/secret.md. Next check foo/bar`, rewriter, root))
      .toBe(`see ${U}. Next check foo/bar`);
    expect(rewriteProjectionPaths("see ~/a.md, and see foo/bar", rewriter, root))
      .toBe(`see ${U}, and see foo/bar`);
    expect(rewriteProjectionPaths("see ~/a; check foo/bar", rewriter, root))
      .toBe(`see ${U}; check foo/bar`);
    expect(rewriteProjectionPaths("see ~/a: check foo/bar", rewriter, root))
      .toBe(`see ${U}: check foo/bar`);
    expect(rewriteProjectionPaths("see ~/a? check foo/bar", rewriter, root))
      .toBe(`see ${U}? check foo/bar`);
    expect(rewriteProjectionPaths("see ~/a! check foo/bar", rewriter, root))
      .toBe(`see ${U}! check foo/bar`);
    // Ambiguous with a punctuated segment name, so it is over-captured.
    expect(rewriteProjectionPaths("see ~/a foo. bar/baz", rewriter, root))
      .toBe(`see ${U}`);
    expect(rewriteProjectionPaths("see ~/a  foo/bar", rewriter, root))
      .toBe(`see ${U}  foo/bar`);
    expect(rewriteProjectionPaths("see ~/a foo  bar/baz", rewriter, root))
      .toBe(`see ${U} foo  bar/baz`);
    expect(rewriteProjectionPaths("see ~/a foo\nbar/baz", rewriter, root))
      .toBe(`see ${U} foo\nbar/baz`);

    // Long multi-word non-slash input and unmatched parens stay linear-time.
    const wordsSuffix = `${"word ".repeat(2000)}end`;
    const parensSuffix = `${"(".repeat(1000)}end`;
    const longWords = `see ~/a ${wordsSuffix}`;
    const longParens = `see ~/a ${parensSuffix}`;
    const t0 = performance.now();
    const rewrittenWords = rewriteProjectionPaths(longWords, rewriter, root);
    const rewrittenParens = rewriteProjectionPaths(longParens, rewriter, root);
    const elapsedMs = performance.now() - t0;
    expect(rewrittenWords).toBe(`see ${U} ${wordsSuffix}`);
    expect(rewrittenParens).toBe(`see ${U} ${parensSuffix}`);
    expect(elapsedMs).toBeLessThan(250);
  });

  test("rewrites declared paths in served file content the same way as in a projection", async () => {
    const { root, loader } = makeNotesSubstrate();

    const file = await loader.load("bruno/notes/index.md", ["identity_core"]);

    expect(file.content).toBe("See bruno/notes/plain.md I/O handling notes.\n");
    expect(file.content).not.toContain(root);
  });

  test("rewrites undeclared paths with lowercase space continuations in served file content", async () => {
    const base = mkdtempSync(join(tmpdir(), "substrate-undeclared-load-"));
    roots.push(base);
    const root = join(base, "substrate");
    const home = homedir();
    mkdirSync(join(root, "notes"), { recursive: true });
    writeFileSync(
      join(root, "notes", "leaks.md"),
      [
        "Key: ~/Library/application support/anima/key.pem stays hidden.",
        "App: ~/projects/my app/src/main.ts stays hidden.",
        `Secret: ${root}/elsewhere/secret dir/private.md stays hidden.`,
        "Docs: ~/notes documents/2026 stays hidden.",
        "Desktop: Open ~/Desktop/New Folder 2/budget.xlsx",
        "Bob: ~/Documents/Bob's notes/confidential stays hidden.",
        "Team: ~/Documents/team (old)/budget stays hidden.",
        `Ref: file://${home}/.ssh/id_rsa x-${home}/y https://example.com/~/foo`,
      ].join("\n") + "\n",
    );
    const map = {
      agent_id: "bruno",
      root,
      scopes: {
        identity_core: {
          sources: [{ type: "paths", paths: ["notes/leaks.md"], trust: "high" }],
        },
      },
    };
    const loader = mappedSubstrateLoader({ mapContent: JSON.stringify(map), rootOverride: root });
    const U = "[undeclared substrate path]";

    const file = await loader.load("bruno/notes/leaks.md", ["identity_core"]);

    expect(file.content).toBe([
      `Key: ${U} stays hidden.`,
      `App: ${U} stays hidden.`,
      `Secret: ${U} stays hidden.`,
      `Docs: ${U} stays hidden.`,
      `Desktop: Open ${U}`,
      `Bob: ${U} stays hidden.`,
      `Team: ${U} stays hidden.`,
      `Ref: file://${U} x-${U} https://example.com/~/foo`,
    ].join("\n") + "\n");
    expect(file.content).not.toContain(home);
    expect(file.content).not.toContain(root);
    expect(file.content).not.toContain("application support");
    expect(file.content).not.toContain("my app");
    expect(file.content).not.toContain("secret dir");
    expect(file.content).not.toContain("documents/2026");
    expect(file.content).not.toContain("Folder 2");
    expect(file.content).not.toContain("Bob's");
    expect(file.content).not.toContain("(old)");
  });
});

describe("granted-scope trust and load content", () => {
  test("reports the trust of the scope that granted the read", async () => {
    const base = mkdtempSync(join(tmpdir(), "substrate-trust-"));
    roots.push(base);
    mkdirSync(join(base, "s"), { recursive: true });
    writeFileSync(join(base, "s", "a.md"), `see ${homedir()}/secret.txt\n`);
    const map = {
      agent_id: "x",
      root: base,
      scopes: {
        identity_core: { sources: [{ type: "paths", paths: ["s/a.md"], trust: "high" }] },
        current_state: { sources: [{ type: "paths", paths: ["s/a.md"], trust: "low" }] },
      },
    };
    const loader = mappedSubstrateLoader({ mapContent: JSON.stringify(map), rootOverride: base });
    expect(loader.root()).toBe(base);
    const listed = await loader.mapping(["current_state"]);
    expect(listed.map((e) => [e.scope, e.trust])).toEqual([["current_state", "low"]]);
    const file = await loader.load("x/s/a.md", ["current_state"]);
    expect(file.trust).toBe("low");
    expect(file.content).not.toContain(homedir());
  });
});
