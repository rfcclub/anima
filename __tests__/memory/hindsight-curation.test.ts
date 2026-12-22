import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProposalInbox, proposalContentHash } from "../../src/memory/proposal-inbox";
import {
  curateHindsightPages,
  extractClaimsFromMarkdown,
  fetchCuratedPagesFromHindsight,
  findContradiction,
  runNightlyHindsightCuration,
  type CuratedPage,
} from "../../src/memory/hindsight-curation";

function curation(neurons: string[] = []) {
  const inbox = new ProposalInbox(":memory:", () => 1_000);
  return {
    inbox,
    run: (pages: CuratedPage[]) => curateHindsightPages(pages, {
      agentId: "eli",
      bank: "eli-bank",
      inbox,
      neuronContents: () => neurons,
    }),
  };
}

const page = (overrides: Partial<CuratedPage> = {}): CuratedPage => ({
  id: "page-1",
  title: "Ingestion",
  claims: ["the ingestion path is streaming"],
  ...overrides,
});

describe("hindsight curation", () => {
  test("a curated page becomes at most one proposal per claim", () => {
    const { inbox, run } = curation();
    const report = run([
      page({ claims: ["the ingestion path is streaming", "the ingestion path is streaming"] }),
      page({ id: "page-2", claims: ["  The ingestion path IS streaming "] }),
    ]);

    expect(report).toEqual({ scanned: 3, proposed: 1, duplicates: 2, skipped: 0, conflicts: 0 });
    const [proposal] = inbox.list("eli");
    expect(proposal).toMatchObject({
      claim: "the ingestion path is streaming",
      trust: "untrusted",
      provenance: { kind: "hindsight-curation", source: "eli-bank", pageId: "page-1", evidence: "Ingestion" },
    });
    inbox.close();
  });

  test("a claim already present as a neuron is skipped, not proposed again", () => {
    const { inbox, run } = curation(["The ingestion path is  streaming."]);
    const report = run([page()]);

    expect(report).toMatchObject({ scanned: 1, proposed: 0, skipped: 1 });
    expect(inbox.list("eli")).toEqual([]);
    inbox.close();
  });

  test("a claim that contradicts a neuron is still proposed, flagged for reflection", () => {
    const { inbox, run } = curation(["the ingestion path is not streaming"]);
    const report = run([page()]);

    expect(report).toMatchObject({ proposed: 1, conflicts: 1 });
    expect(inbox.list("eli")[0]!.provenance.conflictsWith).toBe(
      proposalContentHash("the ingestion path is not streaming"),
    );
    inbox.close();
  });

  test("a claim about another subject is not called a contradiction", () => {
    expect(findContradiction("the ingestion path is streaming", [
      "the deploy pipeline is not streaming",
    ])).toBeUndefined();
  });

  test("extractClaimsFromMarkdown and fetchCuratedPagesFromHindsight read curated pages only, never raw memories", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "anima-hs-curate-"));
    try {
      const configPath = join(tempDir, "hs.json");
      writeFileSync(configPath, JSON.stringify({ apiUrl: "http://hs.test:8891", apiToken: "tok" }));
      const seenUrls: string[] = [];
      const fetchFn = (async (url: string) => {
        seenUrls.push(String(url));
        if (String(url).endsWith("/pages/tree")) {
          return new Response(JSON.stringify({
            roots: [{ id: "f-1", name: "Arch", kind: "folder", children: [{ id: "kp-1", name: "Decisions", kind: "page" }] }],
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          id: "kp-1",
          name: "Decisions",
          body: "# Decisions\n\n- The cache invalidates on commit.\n```ts\nconst ignored = true;\n```\n1. Keep remote proposals untrusted.",
        }), { status: 200 });
      }) as unknown as typeof fetch;

      expect(extractClaimsFromMarkdown("# H\n- First\n```\nskip\n```\n2. Second")).toEqual(["First", "Second"]);
      const pages = await fetchCuratedPagesFromHindsight({ bank: "anima-eli", configPath, fetchFn });
      expect(pages).toEqual([{
        id: "kp-1",
        title: "Decisions",
        claims: ["The cache invalidates on commit.", "Keep remote proposals untrusted."],
      }]);
      expect(seenUrls).toEqual([
        "http://hs.test:8891/v1/default/banks/anima-eli/pages/tree",
        "http://hs.test:8891/v1/default/banks/anima-eli/pages/kp-1",
      ]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("runNightlyHindsightCuration curates only each room's own anima-<agent> bank into ProposalInbox", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "anima-hs-nightly-"));
    try {
      const roomsDir = join(tempDir, "rooms");
      mkdirSync(join(roomsDir, "eli"), { recursive: true });
      mkdirSync(join(roomsDir, "rogue"), { recursive: true });
      writeFileSync(join(roomsDir, "eli", "config.yaml"), [
        "identity:",
        "  name: eli",
        "  label: Eli",
        "provider:",
        "  type: claude",
        "policy:",
        "  allowedRoots:",
        "    - /tmp",
        "  enforce: warn",
        "session:",
        "  defaultMode: plan",
        "boot:",
        "  gene: SOUL.md",
        "  sessionContext:",
        "    - path: AGENTS.md",
        "memory:",
        "  backend: entity-store",
        "  hindsightBank: anima-eli",
      ].join("\n"));
      // Project bank or another agent's bank must never be curated.
      writeFileSync(join(roomsDir, "rogue", "config.yaml"), [
        "identity:",
        "  name: rogue",
        "  label: Rogue",
        "provider:",
        "  type: claude",
        "policy:",
        "  allowedRoots:",
        "    - /tmp",
        "  enforce: warn",
        "session:",
        "  defaultMode: plan",
        "boot:",
        "  gene: SOUL.md",
        "  sessionContext:",
        "    - path: AGENTS.md",
        "memory:",
        "  backend: entity-store",
        "  hindsightBank: coding-agent::anima",
      ].join("\n"));

      const dbPaths = new Map<string, string>();
      const summary = await runNightlyHindsightCuration({
        roomsDir,
        resolveMemoryStore: async () => ({
          bootstrap: async () => [
            {
              id: "n-1",
              content: "Always check locks cleanly",
              scope: "fact",
              tags: [],
              confidence: 0.9,
              source: "test",
              createdAt: "2026-12-01T00:00:00Z",
            },
          ],
        }),
        openInbox: (agent) => {
          const p = join(tempDir, `${agent}-inbox.db`);
          dbPaths.set(agent, p);
          return new ProposalInbox(p, () => 2_000);
        },
        fetchPages: async (bank) => {
          expect(bank).toBe("anima-eli");
          return [{
            id: "kp-42",
            title: "Nightly summary",
            claims: ["Always check locks cleanly", "The deploy script requires confirmation"],
          }];
        },
      });

      expect(summary).toEqual({
        agentsProcessed: 1,
        totalProposed: 1,
        totalDuplicates: 0,
        totalSkipped: 1,
        totalConflicts: 0,
      });
      const eliInbox = new ProposalInbox(dbPaths.get("eli")!);
      expect(eliInbox.list("eli")).toMatchObject([
        {
          claim: "The deploy script requires confirmation",
          trust: "untrusted",
          status: "pending",
          provenance: { kind: "hindsight-curation", source: "anima-eli", pageId: "kp-42", evidence: "Nightly summary" },
        },
      ]);
      eliInbox.close();
      expect(dbPaths.has("rogue")).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
