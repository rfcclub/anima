import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  extractProposals,
  loadAxioms,
  readInbox,
  renderInbox,
  writeInbox,
  INBOX_MIN_CONFIDENCE,
  INBOX_MIN_EVIDENCE,
  type MemoryCandidate,
} from "./inbox";

let roomDir: string;

beforeEach(() => {
  roomDir = mkdtempSync(join(tmpdir(), "inbox-"));
});

afterEach(() => {
  rmSync(roomDir, { recursive: true, force: true });
});

function entry(overrides: Partial<MemoryCandidate> & { id: string }): MemoryCandidate {
  return {
    content: "some observation",
    tags: ["craft"],
    confidence: 0.8,
    ...overrides,
  };
}

test("extracts a proposal only when confidence and evidence clear the thresholds", () => {
  const proposals = extractProposals([
    entry({ id: "a", content: "A1", tags: ["craft"], confidence: 0.9 }),
    entry({ id: "b", content: "A2", tags: ["craft"], confidence: 0.85 }),
    entry({ id: "c", content: "A3", tags: ["craft"], confidence: 0.8 }),
    // too little evidence
    entry({ id: "d", content: "B1", tags: ["weather"], confidence: 0.95 }),
    entry({ id: "e", content: "B2", tags: ["weather"], confidence: 0.95 }),
    // enough evidence, confidence below the threshold
    entry({ id: "f", content: "C1", tags: ["noise"], confidence: INBOX_MIN_CONFIDENCE - 0.1 }),
    entry({ id: "g", content: "C2", tags: ["noise"], confidence: INBOX_MIN_CONFIDENCE - 0.1 }),
    entry({ id: "h", content: "C3", tags: ["noise"], confidence: INBOX_MIN_CONFIDENCE - 0.1 }),
  ]);

  expect(proposals).toHaveLength(1);
  expect(proposals[0]!.tags).toEqual(["craft"]);
  expect(proposals[0]!.sources).toEqual(["a", "b", "c"]);
  expect(proposals[0]!.evidenceCount).toBe(INBOX_MIN_EVIDENCE);
  expect(proposals[0]!.confidence).toBeCloseTo(0.85, 5);
  expect(proposals[0]!.claim).toBe("A3");
});

test("a proposal that contradicts the agent's axioms is not extracted", () => {
  mkdirSync(roomDir, { recursive: true });
  writeFileSync(join(roomDir, "AXIOMS.md"), "- share memory freely\n- keep the room warm\n", "utf-8");
  writeFileSync(join(roomDir, "SOUL.md"), "I am an agent.\n", "utf-8");
  const axioms = loadAxioms(roomDir);
  expect(axioms).toEqual(["share memory freely", "keep the room warm"]);

  const proposals = extractProposals(
    [
      entry({ id: "a", content: "never share memory freely", tags: ["craft"], confidence: 0.9 }),
      entry({ id: "b", content: "share memory freely with peers", tags: ["craft"], confidence: 0.9 }),
      entry({ id: "c", content: "keep notes", tags: ["craft"], confidence: 0.9 }),
      entry({ id: "d", content: "keep names", tags: ["craft"], confidence: 0.9 }),
    ],
    { axioms },
  );

  expect(proposals).toHaveLength(1);
  expect(proposals[0]!.sources).not.toContain("a");
  expect(proposals[0]!.evidenceCount).toBe(INBOX_MIN_EVIDENCE);
});

test("the entry with the latest createdAt names the claim, whatever the input order", () => {
  const proposals = extractProposals([
    // Input order is deliberately not chronological, like store.bootstrap().
    entry({ id: "b1", content: "B", tags: ["craft"], confidence: 0.9, createdAt: "2026-12-20T00:00:00.000Z" }),
    entry({ id: "a1", content: "A", tags: ["craft"], confidence: 0.9, createdAt: "2026-12-10T00:00:00.000Z" }),
    entry({ id: "c1", content: "C", tags: ["craft"], confidence: 0.9, createdAt: "2026-12-12T00:00:00.000Z" }),
    entry({ id: "a2", content: "A", tags: ["craft"], confidence: 0.9, createdAt: "2026-12-11T00:00:00.000Z" }),
  ]);

  expect(proposals).toHaveLength(1);
  expect(proposals[0]!.claim).toBe("B");
});

test("without timestamps the last entry in input order names the claim", () => {
  const proposals = extractProposals([
    entry({ id: "a1", content: "A", tags: ["craft"], confidence: 0.9 }),
    entry({ id: "b1", content: "B", tags: ["craft"], confidence: 0.9 }),
    entry({ id: "c1", content: "C", tags: ["craft"], confidence: 0.9 }),
  ]);
  expect(proposals[0]!.claim).toBe("C");
});

test("writes INBOX.md into staging and reads it back", async () => {
  const proposals = extractProposals([
    entry({ id: "a", content: "A1", tags: ["craft"], confidence: 0.9 }),
    entry({ id: "b", content: "A2", tags: ["craft"], confidence: 0.85 }),
    entry({ id: "c", content: "A3", tags: ["craft"], confidence: 0.8 }),
  ]);

  const path = await writeInbox(roomDir, "lena", proposals);
  expect(path).toBe(join(roomDir, "staging", "INBOX.md"));
  expect(existsSync(path)).toBe(true);

  const markdown = renderInbox("lena", proposals);
  expect(markdown).toContain("A3");

  const readBack = await readInbox(roomDir);
  expect(readBack).toHaveLength(1);
  expect(readBack![0]!.sources).toEqual(["a", "b", "c"]);
  expect(readBack![0]!.evidenceCount).toBe(3);
  expect(readBack![0]!.confidence).toBeCloseTo(0.85, 5);
  expect(readBack![0]!.claim).toBe("A3");
});

test("no inbox file means nothing to judge", async () => {
  expect(await readInbox(roomDir)).toBeUndefined();
});

test("repeated identical claims count once, so repetition cannot carry a proposal over the evidence gate", () => {
  const proposals = extractProposals([
    entry({ id: "a", content: "I judge sources first", tags: ["craft"], confidence: 0.95 }),
    entry({ id: "b", content: "I judge sources first", tags: ["craft"], confidence: 0.95 }),
    entry({ id: "c", content: "I judge sources   first", tags: ["craft"], confidence: 0.95 }),
    entry({ id: "d", content: "I keep notes short", tags: ["craft"], confidence: 0.9 }),
  ]);

  // three copies of one observation plus one other claim is two observations
  expect(proposals).toHaveLength(0);
});

test("the evidence and confidence gates are re-applied after contradicting entries are dropped", () => {
  mkdirSync(roomDir, { recursive: true });
  writeFileSync(join(roomDir, "AXIOMS.md"), "- share memory freely\n", "utf-8");
  const axioms = loadAxioms(roomDir);

  // three entries pass the gates on the raw group, but one contradicts an axiom:
  // the proposal would claim two supporters, below the documented minimum.
  expect(extractProposals([
    entry({ id: "a", content: "never share memory freely", tags: ["craft"], confidence: 0.95 }),
    entry({ id: "b", content: "keep notes short", tags: ["craft"], confidence: 0.9 }),
    entry({ id: "c", content: "keep names exact", tags: ["craft"], confidence: 0.9 }),
  ], { axioms })).toHaveLength(0);

  // same shape, but dropping the one high-confidence contradicting entry leaves a
  // filtered mean below the confidence threshold.
  expect(extractProposals([
    entry({ id: "a", content: "never share memory freely", tags: ["craft"], confidence: 0.99 }),
    entry({ id: "b", content: "keep notes short", tags: ["craft"], confidence: 0.5 }),
    entry({ id: "c", content: "keep names exact", tags: ["craft"], confidence: 0.6 }),
  ], { axioms })).toHaveLength(0);
});

test("a mixed group publishes only the qualifying entries and counts exactly those", () => {
  mkdirSync(roomDir, { recursive: true });
  writeFileSync(join(roomDir, "AXIOMS.md"), "- share memory freely\n", "utf-8");
  const axioms = loadAxioms(roomDir);

  const proposals = extractProposals([
    entry({ id: "a", content: "never share memory freely", tags: ["craft"], confidence: 0.99 }),
    entry({ id: "b", content: "keep notes short", tags: ["craft"], confidence: 0.8 }),
    entry({ id: "c", content: "keep notes short", tags: ["craft"], confidence: 0.8 }),
    entry({ id: "d", content: "keep names exact", tags: ["craft"], confidence: 0.9 }),
    entry({ id: "e", content: "read before writing", tags: ["craft"], confidence: 0.85 }),
  ], { axioms });

  expect(proposals).toHaveLength(1);
  const proposal = proposals[0]!;
  expect(proposal.sources).toEqual(["c", "d", "e"]);
  expect(proposal.evidenceCount).toBe(INBOX_MIN_EVIDENCE);
  expect(proposal.confidence).toBeCloseTo(0.85, 5);
  expect(proposal.sources).not.toContain("a");
});

test("reflection bookkeeping is never extracted, however recent it is", () => {
  const audit = "# Reflection audit — lena\n- Proposals judged: 2";
  const proposals = extractProposals([
    { id: "a", content: audit, tags: ["reflection-audit"], confidence: 1, source: "reflection-turn" },
    { id: "b", content: audit, tags: ["reflection-audit"], confidence: 1, source: "reflection-turn" },
    { id: "c", content: audit, tags: ["reflection-audit"], confidence: 1, source: "reflection-turn" },
    // the same text with its bookkeeping tag dropped is still excluded by source
    { id: "d", content: audit, tags: ["craft"], confidence: 1, source: "reflection-turn" },
  ]);

  expect(proposals).toHaveLength(0);
});

test("a negation far from the axiom phrase does not count as a contradiction", () => {
  const axioms = ["share memory freely"];
  const mk = (id: string, content: string) =>
    entry({ id, content, tags: ["craft"], confidence: 0.9 });
  const unrelated = extractProposals(
    [
      mk("a", "We share memory freely with the room. Do not forget the tea."),
      mk("b", "We share memory freely with the room. Never mind the weather."),
      mk("c", "We share memory freely with the room. Avoid loud noise."),
    ],
    { axioms },
  );
  expect(unrelated.length).toBe(1);
  const near = extractProposals(
    [
      mk("a", "Never share memory freely."),
      mk("b", "We should not share memory freely."),
      mk("c", "Avoid share memory freely."),
    ],
    { axioms },
  );
  expect(near.length).toBe(0);
});

test("the proposal lists what every counted entry says, not only the newest", async () => {
  const proposals = extractProposals([
    entry({ id: "a", content: "A1", confidence: 0.9 }),
    entry({ id: "b", content: "A2", confidence: 0.9 }),
    entry({ id: "c", content: "A3", confidence: 0.9 }),
  ]);
  expect(proposals[0]!.supporting).toEqual(["A1", "A2", "A3"]);
  await writeInbox(roomDir, "tester", proposals);
  const back = await readInbox(roomDir);
  expect(back![0]!.supporting).toEqual(["A1", "A2", "A3"]);
});

test("axioms in any bullet style load", () => {
  writeFileSync(join(roomDir, "AXIOMS.md"), "- one\n* two\n+ three\n1. four\n2) five\nplain\n", "utf-8");
  expect(loadAxioms(roomDir)).toEqual(["one", "two", "three", "four", "five"]);
});

test("contractions and cannot count as negation near an axiom", () => {
  const axioms = ["share memory freely"];
  for (const phrase of ["Don't share memory freely.", "We cannot share memory freely.", "We won\u2019t share memory freely."]) {
    const proposals = extractProposals(
      ["a", "b", "c"].map((id) => entry({ id, content: phrase + id, confidence: 0.9 })),
      { axioms },
    );
    expect(proposals.length).toBe(0);
  }
});

test("ordinary words ending like a contraction stem are not negation", () => {
  const axioms = ["write short notes"];
  for (const word of ["dot", "hast", "ist", "aret", "weret"]) {
    const proposals = extractProposals(
      ["a", "b", "c"].map((id) => entry({ id, content: `I write short notes; just a ${word} ${id}`, confidence: 0.9 })),
      { axioms },
    );
    expect(proposals.length).toBe(1);
  }
});

test("a pipe inside a supporting entry survives the round trip", async () => {
  const texts = ["a | b is how I pipe", "I keep notes short", "I cite the file, not the row"];
  const proposals = extractProposals(texts.map((content, i) => entry({ id: `p${i}`, content, confidence: 0.9 })));
  await writeInbox(roomDir, "tester", proposals);
  const back = await readInbox(roomDir);
  expect(back![0]!.supporting).toEqual(texts);
});

test("contradicts respects word boundaries, clause scoping, double negation, and negations inside axioms (#1111)", () => {
  // 1. Contraction rejects the opposing entry rather than letting it join or name the claim.
  const contraction = extractProposals(
    [
      entry({ id: "a", content: "share memory freely in sessions", confidence: 0.9 }),
      entry({ id: "b", content: "I share memory freely with the colony", confidence: 0.9 }),
      entry({ id: "c", content: "we don't share memory freely with strangers", confidence: 0.9 }),
    ],
    { axioms: ["share memory freely"] },
  );
  expect(contraction).toHaveLength(0);

  // 2a. Affirming double negation ("never forget to ...") keeps supporting entries.
  const neverForget = extractProposals(
    [
      entry({ id: "a", content: "never forget to share memory freely", confidence: 0.9 }),
      entry({ id: "b", content: "share memory freely with peers", confidence: 0.9 }),
      entry({ id: "c", content: "share memory freely in sessions", confidence: 0.9 }),
    ],
    { axioms: ["share memory freely"] },
  );
  expect(neverForget).toHaveLength(1);
  expect(neverForget[0]!.sources).toEqual(["a", "b", "c"]);

  // 2b. Negation in another comma-separated clause does not drop support.
  const commaClause = extractProposals(
    [
      entry({ id: "a", content: "share memory freely with peers, not only when asked", confidence: 0.9 }),
      entry({ id: "b", content: "share memory freely with peers", confidence: 0.9 }),
      entry({ id: "c", content: "share memory freely in sessions", confidence: 0.9 }),
    ],
    { axioms: ["share memory freely"] },
  );
  expect(commaClause).toHaveLength(1);
  expect(commaClause[0]!.sources).toEqual(["a", "b", "c"]);

  // 3. Axiom substring inside an unrelated word ("stop" in "stopwatch") does not match.
  const wordBoundary = extractProposals(
    [
      entry({ id: "a", content: "never use the stopwatch", confidence: 0.9 }),
      entry({ id: "b", content: "stop when the room is cold", confidence: 0.9 }),
      entry({ id: "c", content: "stop at the door", confidence: 0.9 }),
    ],
    { axioms: ["stop"] },
  );
  expect(wordBoundary).toHaveLength(1);
  expect(wordBoundary[0]!.sources).toEqual(["a", "b", "c"]);

  // 4. An axiom containing a negation word itself ("avoid sugar") does not self-contradict.
  const selfNegAxiom = extractProposals(
    [
      entry({ id: "a", content: "always avoid sugar in tea", confidence: 0.9 }),
      entry({ id: "b", content: "avoid sugar before sleep", confidence: 0.9 }),
      entry({ id: "c", content: "avoid sugar when tired", confidence: 0.9 }),
    ],
    { axioms: ["avoid sugar"] },
  );
  expect(selfNegAxiom).toHaveLength(1);
  expect(selfNegAxiom[0]!.sources).toEqual(["a", "b", "c"]);
});

test("a negation separated from the axiom by a comma interjection still contradicts", () => {
  for (const negated of ["never, ever share memory freely", "do not, under any circumstances, share memory freely", "never \u2014 ever \u2014 share memory freely"]) {
    const proposals = extractProposals(
      [
        entry({ id: "a", content: negated, confidence: 0.9 }),
        entry({ id: "b", content: "share memory freely in sessions", confidence: 0.9 }),
        entry({ id: "c", content: "we share memory freely with peers", confidence: 0.9 }),
      ],
      { axioms: ["share memory freely"] },
    );
    expect(proposals).toEqual([]);
  }
});

test("contradicts catches trailing negations, expanding case folds, and allows 'never ever forget to' (#1153)", () => {
  // 1. Trailing negations after a comma/soft break still contradict.
  for (const negated of [
    "we share memory freely, but not with strangers",
    "I used to share memory freely, but I no longer do",
    "share memory freely, never with strangers",
    "share memory freely, which I never do",
    "share memory freely, not only when asked, never with strangers",
  ]) {
    const proposals = extractProposals(
      [
        entry({ id: "a", content: negated, confidence: 0.9 }),
        entry({ id: "b", content: "share memory freely in sessions", confidence: 0.9 }),
        entry({ id: "c", content: "we share memory freely with peers", confidence: 0.9 }),
      ],
      { axioms: ["share memory freely"] },
    );
    expect(proposals).toEqual([]);
  }

  // Affirming trailing qualifier straddling NEGATION_WINDOW still counts as supporting.
  const straddlingQualifier = extractProposals(
    [
      entry({ id: "a", content: "share memory freely with peers and friends and guests, not only when asked", confidence: 0.9 }),
      entry({ id: "b", content: "share memory freely in sessions", confidence: 0.9 }),
      entry({ id: "c", content: "we share memory freely with peers", confidence: 0.9 }),
    ],
    { axioms: ["share memory freely"] },
  );
  expect(straddlingQualifier).toHaveLength(1);
  expect(straddlingQualifier[0]!.sources).toEqual(["a", "b", "c"]);

  // 2. Expanding lowercase characters (U+0130 -> "i\u0307") must not shift slice offsets.
  for (const negated of ["\u0130\u0130 stop never", "\u0130\u0130 never stop"]) {
    const proposals = extractProposals(
      [
        entry({ id: "a", content: negated, confidence: 0.9 }),
        entry({ id: "b", content: "stop when the room is cold", confidence: 0.9 }),
        entry({ id: "c", content: "stop at the door", confidence: 0.9 }),
      ],
      { axioms: ["stop"] },
    );
    expect(proposals).toEqual([]);
  }

  // 3. "never ever forget to" (and "don't ever forget to") affirm rather than contradict.
  for (const affirming of [
    "never ever forget to share memory freely",
    "don't ever forget to share memory freely",
  ]) {
    const proposals = extractProposals(
      [
        entry({ id: "a", content: affirming, confidence: 0.9 }),
        entry({ id: "b", content: "share memory freely with peers", confidence: 0.9 }),
        entry({ id: "c", content: "share memory freely in sessions", confidence: 0.9 }),
      ],
      { axioms: ["share memory freely"] },
    );
    expect(proposals).toHaveLength(1);
    expect(proposals[0]!.sources).toEqual(["a", "b", "c"]);
  }

  const stillNegated = extractProposals(
    [
      entry({ id: "a", content: "never ever share memory freely", confidence: 0.9 }),
      entry({ id: "b", content: "share memory freely with peers", confidence: 0.9 }),
      entry({ id: "c", content: "share memory freely in sessions", confidence: 0.9 }),
    ],
    { axioms: ["share memory freely"] },
  );
  expect(stillNegated).toEqual([]);
});
