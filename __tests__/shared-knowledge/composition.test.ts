import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSharedKnowledge,
  sharedKnowledgeCatalogForContinuityRecipient,
  sharedKnowledgeReaderForContinuityRecipient,
} from "../../src/shared-knowledge/composition";
import { buildSystemPrompt } from "../../src/agents/prompter";
import type { LoadedAgent } from "../../src/agents/loader";
import type { RoomConfig } from "../../src/config/types";
import { NullMemoryAdapter } from "../../src/memory/null-adapter";
import {
  createDirectRecallPolicy,
  type QueryClassifier,
  type RecallSource,
} from "../../packages/identity-runtime/src/bruno-recall-policy";
import {
  isLoopbackBaseUrl,
  sharedKnowledgeMayReachContinuityRecipient,
  sharedKnowledgeMayReachProvider,
} from "../../src/shared-knowledge/boundary";

let root: string | undefined;

/** The smallest loaded agent the prompter accepts; the prompt is what carries the catalog. */
function promptAgent(): LoadedAgent {
  return {
    name: "bruno",
    label: "Bruno",
    roomDir: "/fixture/bruno",
    config: {
      identity: { name: "bruno", label: "Bruno" },
      provider: { type: "test", model: "test" },
      policy: { allowedRoots: [] },
      session: { defaultMode: "auto", autoModeOptIn: false, compactThreshold: 2_000 },
      boot: { gene: "AGENTS.md", sessionContext: [] },
    } as RoomConfig,
    geneContent: "Keep changes small.",
    soulContent: "## Soul\n\nBruno.",
    sessionContextFiles: [],
    additionalContent: [],
    memoryAdapter: new NullMemoryAdapter(),
  };
}

function sharedTree(): { root: string; index: string } {
  root = mkdtempSync(join(tmpdir(), "shared-knowledge-composition-"));
  mkdirSync(join(root, "notes"), { recursive: true });
  writeFileSync(
    join(root, "notes/decision.md"),
    "---\nauthor: eli\ndate: 2026-02-01\n---\nThe lantern protocol decides tie breaks.\n",
  );
  writeFileSync(join(root, "notes/audit.log"), "lantern protocol audit log");
  return { root, index: join(root, "..", `${root.split("/").pop()}-index.db`) };
}

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

describe("fresh install bootstrap", () => {
  test("the first refresh creates a missing index parent instead of failing", () => {
    const shared = sharedTree();
    // A fresh home: the index parent does not exist yet.
    const index = join(shared.root, "..", `${shared.root.split("/").pop()}-home`, "shared-knowledge", "index.db");
    expect(existsSync(join(index, ".."))).toBe(false);
    const knowledge = createSharedKnowledge({ root: shared.root, index });
    knowledge.refresh();

    expect(existsSync(index)).toBe(true);
    expect(knowledge.reader({ query: "lantern protocol" }).map((passage) => passage.path)).toEqual(["notes/decision.md"]);
    expect(knowledge.catalog({ localOnly: true })).toContain("notes");
    rmSync(join(shared.root, "..", `${shared.root.split("/").pop()}-home`), { recursive: true, force: true });
    rmSync(shared.index, { force: true });
  });
});

describe("the request-time reader is read-only", () => {
  test("a recall question neither writes the index nor walks the shared directory", () => {
    const shared = sharedTree();
    const knowledge = createSharedKnowledge({ root: shared.root, index: shared.index });
    knowledge.refresh();

    const bytes = () => createHash("sha256").update(readFileSync(shared.index)).digest("hex");
    const indexName = shared.index.split("/").pop()!;
    const sidecars = () => readdirSync(join(shared.index, ".."))
      .filter((entry) => entry.startsWith(indexName) && entry !== indexName);
    // The shared directory disappears: only a reader that never traverses it can still answer.
    rmSync(shared.root, { recursive: true, force: true });
    const before = bytes();
    const answered = knowledge.dispatcher({ query: "lantern protocol", kind: "notes", since: "2026-01-01" });

    expect(answered.content).toContain("notes/decision.md");
    expect(answered.content).toContain("2026-02-01");
    expect(answered.content).toContain("eli");
    expect(bytes()).toBe(before);
    expect(sidecars()).toEqual([]);
    rmSync(shared.index, { force: true });
  });

  test("a refresh never creates the index when the shared directory is absent", () => {
    const shared = sharedTree();
    rmSync(shared.root, { recursive: true, force: true });
    createSharedKnowledge({ root: shared.root, index: shared.index }).refresh();
    expect(existsSync(shared.index)).toBe(false);
  });
});

describe("local-only content contract", () => {
  test("a provider that does not declare itself local receives no catalog and no passages", () => {
    const shared = sharedTree();
    const knowledge = createSharedKnowledge({ root: shared.root, index: shared.index });
    knowledge.refresh();
    // The gated catalog and the gated reader are what a remote recipient boundary uses.
    expect(knowledge.catalog(undefined)).toBe("");
    expect(knowledge.catalog({ localOnly: false })).toBe("");
    // A continuity recipient is local only by the owner's explicit say-so; by
    // default it is treated like any other unidentifiable destination.
    expect(sharedKnowledgeReaderForContinuityRecipient({})).toEqual(expect.any(Function));
    expect(sharedKnowledgeReaderForContinuityRecipient({})({ query: "lantern protocol" })).toEqual([]);
    rmSync(shared.index, { force: true });
  });

  test("a local provider receives the catalog", () => {
    const shared = sharedTree();
    const knowledge = createSharedKnowledge({ root: shared.root, index: shared.index });
    knowledge.refresh();
    expect(knowledge.catalog({ localOnly: true })).toContain("## Shared Knowledge");
    expect(knowledge.catalog({ localOnly: true })).toContain("notes");
    rmSync(shared.index, { force: true });
  });

  test("a continuity recipient receives shared knowledge only on an explicit opt-in", () => {
    // A joining runtime is not identifiable as local from the request alone, so
    // the boundary fails closed: an unset setting withholds shared knowledge.
    expect(sharedKnowledgeMayReachContinuityRecipient({})).toBe(false);
    expect(sharedKnowledgeMayReachContinuityRecipient({ ANIMA_SHARED_KNOWLEDGE_SHARE: "0" })).toBe(false);
    // The opt-in is the owner's deliberate decision to let it cross to a joining runtime.
    expect(sharedKnowledgeMayReachContinuityRecipient({ ANIMA_SHARED_KNOWLEDGE_SHARE: "1" })).toBe(true);
    expect(sharedKnowledgeMayReachProvider({ localOnly: true }, {})).toBe(true);
    expect(sharedKnowledgeMayReachProvider(undefined, {})).toBe(false);
    expect(sharedKnowledgeMayReachProvider({ localOnly: false }, {})).toBe(false);
    expect(sharedKnowledgeMayReachProvider({ localOnly: false }, { ANIMA_SHARED_KNOWLEDGE_SHARE: "1" })).toBe(true);
  });

  test("loopback endpoints are local; anything else fails closed", () => {
    expect(isLoopbackBaseUrl("http://127.0.0.1:11434/v1")).toBe(true);
    expect(isLoopbackBaseUrl("http://localhost:1234/v1")).toBe(true);
    expect(isLoopbackBaseUrl("http://[::1]:1234/v1")).toBe(true);
    expect(isLoopbackBaseUrl("https://api.openai.com/v1")).toBe(false);
    expect(isLoopbackBaseUrl(undefined)).toBe(false);
  });

  test("a scheme-less remote-looking endpoint is remote, not local", () => {
    // `new URL()` throws on these; failing open would send passages off-host.
    expect(isLoopbackBaseUrl("api.openai.com/v1")).toBe(false);
    expect(isLoopbackBaseUrl("example.com")).toBe(false);
    expect(isLoopbackBaseUrl("not a url at all")).toBe(false);
    // A positively identified local endpoint without a scheme stays local.
    expect(isLoopbackBaseUrl("127.0.0.1:11434/v1")).toBe(true);
    expect(isLoopbackBaseUrl("localhost:1234/v1")).toBe(true);
    // A UNC share is a remote host, so a scheme-less `\\server\share` stays remote.
    expect(isLoopbackBaseUrl("\\\\server\\share\\model")).toBe(false);
  });

  test("local executables and sockets stay local, including a Windows drive path", () => {
    expect(isLoopbackBaseUrl("/usr/local/bin/llama-server")).toBe(true);
    expect(isLoopbackBaseUrl("./bin/llama")).toBe(true);
    expect(isLoopbackBaseUrl("~/bin/llama")).toBe(true);
    expect(isLoopbackBaseUrl("file:///opt/models/llama")).toBe(true);
    expect(isLoopbackBaseUrl("C:\\models\\llama.exe")).toBe(true);
  });

  test("a provider bound to every interface is not local", () => {
    // `0.0.0.0`/"[::]" mean "all interfaces": network-reachable, so remote.
    expect(isLoopbackBaseUrl("http://0.0.0.0:11434/v1")).toBe(false);
    expect(isLoopbackBaseUrl("http://[::]:11434/v1")).toBe(false);
    expect(isLoopbackBaseUrl("http://127.0.0.5:11434/v1")).toBe(true);
  });

  test("a malformed address is remote, never positively local", () => {
    // Octets above 255 are not an address at all; matching them as `127.x` would
    // mark a destination local and let indexed passages reach it.
    expect(isLoopbackBaseUrl("127.256.0.1")).toBe(false);
    expect(isLoopbackBaseUrl("127.999.999.999:11434")).toBe(false);
    expect(isLoopbackBaseUrl("127.0.0.256")).toBe(false);
    expect(isLoopbackBaseUrl("http://127.256.0.1:11434/v1")).toBe(false);
    // A well-formed loopback address is still local.
    expect(isLoopbackBaseUrl("127.0.0.1")).toBe(true);
    expect(isLoopbackBaseUrl("127.255.255.254:11434")).toBe(true);
  });

  test("a network-path reference names a remote host, never a local path", () => {
    // `//host/share` starts with `/`, but it is a UNC-style network path: the
    // authority names another machine, so it must fail closed like `\\server\share`.
    expect(isLoopbackBaseUrl("//evil.example/v1")).toBe(false);
    expect(isLoopbackBaseUrl("//server/share/model")).toBe(false);
    expect(isLoopbackBaseUrl("////evil.example/v1")).toBe(false);
    // A protocol-relative network path is resolved as a URL and judged by its host.
    expect(isLoopbackBaseUrl("//localhost:11434/v1")).toBe(true);
    expect(isLoopbackBaseUrl("//127.0.0.1:11434/v1")).toBe(true);
  });

  test("a backslash network path is remote, never a local filesystem path", () => {
    // WHATWG resolution for special schemes treats `\` exactly like `/`, so
    // `/\host/x` is a protocol-relative reference to `host`, not a path on this
    // machine. Reading it as local would let the catalog leave the host.
    expect(isLoopbackBaseUrl("/\\evil.example/v1")).toBe(false);
    expect(isLoopbackBaseUrl("\\/evil.example/v1")).toBe(false);
    expect(isLoopbackBaseUrl("\\\\/evil.example/v1")).toBe(false);
    expect(isLoopbackBaseUrl("\\\\evil.example\\v1")).toBe(false);
    expect(isLoopbackBaseUrl("\\evil.example\\v1")).toBe(false);
    // The same forms naming this machine stay local, like their `//` spelling.
    expect(isLoopbackBaseUrl("/\\localhost:1234/v1")).toBe(true);
    expect(isLoopbackBaseUrl("\\\\localhost\\share\\model")).toBe(true);
    // A single leading `/` (no backslash) is still an ordinary local path.
    expect(isLoopbackBaseUrl("/opt/models/llama")).toBe(true);
  });

  test("a tab or line break between separators does not hide the host", () => {
    // WHATWG strips ASCII tab/LF/CR before parsing, so `/\t/host` resolves to
    // `http://host/`: the control character is not a separator gap to step
    // through, it is removed and the authority is judged as-is.
    expect(isLoopbackBaseUrl("/\t/evil.example/v1")).toBe(false);
    expect(isLoopbackBaseUrl("/\n/evil.example/v1")).toBe(false);
    expect(isLoopbackBaseUrl("/\r/evil.example/v1")).toBe(false);
    expect(isLoopbackBaseUrl("/\t\t/evil.example/v1")).toBe(false);
    expect(isLoopbackBaseUrl("/\r\n/evil.example/v1")).toBe(false);
    expect(isLoopbackBaseUrl("/\t\\evil.example/v1")).toBe(false);
    // After cleaning, a loopback authority is still local, like its `//` spelling.
    expect(isLoopbackBaseUrl("/\t/127.0.0.1:11434/v1")).toBe(true);
    expect(isLoopbackBaseUrl("/\tlocalhost:1234/v1")).toBe(true);
    // A plain local path is unaffected by the cleaning.
    expect(isLoopbackBaseUrl("/opt/models/llama")).toBe(true);
  });

  test("no run of separators and control characters hides a remote host", () => {
    // The single reported string was `/` + tab + `/host`; the resolver strips
    // tab/LF/CR and folds `\` into `/`, so any run of those characters between
    // two separators names a host. Prove the class, not the one spelling: every
    // verdict is checked against what the resolver actually produces.
    const separators = ["/", "\\", "\t", "\n", "\r"];
    const base = "http://127.0.0.1:11434/v1";
    const runs: string[] = [""];
    for (const first of separators) {
      for (const second of separators) {
        runs.push(first + second);
        for (const third of separators) runs.push(first + second + third);
      }
    }
    const assertRemoteSeparatorRuns = (resolveHost: (value: string) => string | undefined): number => {
      let exercised = 0;
      for (const run of runs) {
        const value = `${run}evil.example/v1`;
        // Only a verdict that the resolver agrees names another host is a leak.
        const resolvedHost = resolveHost(value);
        if (resolvedHost === "evil.example") {
          exercised += 1;
          expect({ value, local: isLoopbackBaseUrl(value) }).toEqual({ value, local: false });
        }
      }
      expect(exercised).toBeGreaterThanOrEqual(40);
      return exercised;
    };

    // Guard against a silent runtime shift emptying the loop to zero assertions.
    expect(() => assertRemoteSeparatorRuns(() => undefined)).toThrow();
    assertRemoteSeparatorRuns((value) => {
      try { return new URL(value, base).hostname; } catch { return undefined; }
    });
    // The same runs naming this machine are still local.
    for (const run of ["/\t/", "\n/\r", "/\\\t/"]) {
      expect({ run, local: isLoopbackBaseUrl(`${run}127.0.0.1:11434/v1`) }).toEqual({ run, local: true });
    }
  });

  test("a file URL is local only for this machine's own host", () => {
    // `file://host/path` names another machine's share; only an empty or loopback
    // host denotes a path on this machine.
    expect(isLoopbackBaseUrl("file://evil.example/share")).toBe(false);
    expect(isLoopbackBaseUrl("file://localhost/opt/models/llama")).toBe(true);
    expect(isLoopbackBaseUrl("file://127.0.0.1/opt/models/llama")).toBe(true);
    expect(isLoopbackBaseUrl("file:///opt/models/llama")).toBe(true);
  });
});

describe("the prompt boundary of a continuity recipient", () => {
  test("a continuity recipient's prompt carries no catalog unless the owner shares it", () => {
    const shared = sharedTree();
    const knowledge = createSharedKnowledge({ root: shared.root, index: shared.index });
    knowledge.refresh();

    // A joining runtime cannot be proven local from the request alone, so the
    // continuity boundary fails closed: an unset setting withholds both gates.
    expect(sharedKnowledgeCatalogForContinuityRecipient({})).toBe("");
    expect(sharedKnowledgeReaderForContinuityRecipient({})).toEqual(expect.any(Function));
    expect(sharedKnowledgeReaderForContinuityRecipient({})({ query: "lantern protocol" })).toEqual([]);
    const prompt = buildSystemPrompt(promptAgent(), {
      sharedKnowledgeCatalog: sharedKnowledgeCatalogForContinuityRecipient({}),
    });
    expect(prompt.full).not.toContain("Shared Knowledge");
    expect(prompt.full).not.toContain("notes");
    expect(prompt.full).not.toContain("lantern");

    // A prompt whose recipient is positively local (the agent's own provider)
    // still carries the catalog: that is the path a local agent is told through.
    const localPrompt = buildSystemPrompt(promptAgent(), {
      sharedKnowledgeCatalog: knowledge.catalog({ localOnly: true }),
      provider: { localOnly: true },
    });
    expect(localPrompt.full).toContain("Shared Knowledge");
    rmSync(shared.index, { force: true });
  });

  test("the owner's opt-in delivers the real catalog and passages to a continuity recipient", () => {
    const shared = sharedTree();
    createSharedKnowledge({ root: shared.root, index: shared.index }).refresh();
    const prior = Bun.env.ANIMA_KNOWLEDGE_INDEX;
    Bun.env.ANIMA_KNOWLEDGE_INDEX = shared.index;
    try {
      expect(sharedKnowledgeCatalogForContinuityRecipient({ ANIMA_SHARED_KNOWLEDGE_SHARE: "1" })).toContain("notes");
      const passages = sharedKnowledgeReaderForContinuityRecipient({ ANIMA_SHARED_KNOWLEDGE_SHARE: "1" })({ query: "lantern protocol" });
      expect(passages.map((passage) => passage.path)).toEqual(["notes/decision.md"]);
    } finally {
      if (prior === undefined) delete Bun.env.ANIMA_KNOWLEDGE_INDEX;
      else Bun.env.ANIMA_KNOWLEDGE_INDEX = prior;
      rmSync(shared.index, { force: true });
    }
  });
});

class RagOnly implements QueryClassifier {
  async classify(): Promise<RecallSource[]> { return ["rag"]; }
}

describe("the real recall path over the read-only reader", () => {
  test("a recall question through the dispatcher writes nothing and never walks the shared directory", async () => {
    const shared = sharedTree();
    const knowledge = createSharedKnowledge({ root: shared.root, index: shared.index });
    knowledge.refresh();
    const policy = createDirectRecallPolicy({
      classifier: new RagOnly(),
      dispatchers: { rag: knowledge.dispatcher },
    });
    rmSync(shared.root, { recursive: true, force: true });

    const before = createHash("sha256").update(readFileSync(shared.index)).digest("hex");
    const results = await policy.recall("lantern protocol", { kind: "notes", since: "2026-01-01" });
    const after = createHash("sha256").update(readFileSync(shared.index)).digest("hex");

    const rag = results.find((result) => result.source === "rag");
    expect(rag?.content).toContain("notes/decision.md");
    expect(rag?.content).toContain("[notes 2026-02-01 eli]");
    expect(after).toBe(before);
    rmSync(shared.index, { force: true });
  });
});
