import { describe, test, expect, afterEach } from "bun:test";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  discoverSkills,
  listSkillResources,
  parseSkillMarkdown,
  formatSkillCatalog,
  extractExplicitSkillMentions,
  SkillSessionManager,
} from "../../src/skills";
import { loadRoomConfig } from "../../src/config/types";
import { loadWorkConfig } from "../../src/work/config";
import { AgentSession } from "../../src/agents/session";
import { runLoopMode } from "../../src/agents/loop";
import type { LoadedAgent } from "../../src/agents/loader";
import { JsonlStore } from "../../src/memory/jsonl-store";
import { SessionStore } from "../../src/memory/session-store";
import { SessionManager } from "../../src/session/manager";
import type { Provider, ProviderRequest, ProviderResponse } from "../../src/providers/interface";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "agent-skills-test-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createSkill(
  root: string,
  dirName: string,
  skillMdContent: string,
  extraFiles?: Record<string, string>,
): Promise<string> {
  const skillDir = join(root, dirName);
  await mkdir(skillDir, { recursive: true });
  await writeFile(join(skillDir, "SKILL.md"), skillMdContent, "utf-8");
  if (extraFiles) {
    for (const [relPath, content] of Object.entries(extraFiles)) {
      const fullPath = join(skillDir, relPath);
      await mkdir(join(fullPath, ".."), { recursive: true });
      await writeFile(fullPath, content, "utf-8");
    }
  }
  return skillDir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Agent Skills (agentskills.io)", () => {
  test("[SC-1] catalog lists valid skill name and description and nothing else", async () => {
    const userRoot = await makeTempDir("skills-sc1-");
    await createSkill(
      userRoot,
      "pdf-extract",
      `---
name: pdf-extract
description: Extract text and tables from PDF documents.
license: MIT
compatibility: Requires python3
metadata:
  author: test-suite
  version: "1.0"
allowed-tools: Bash(python3:*) Read
---
# PDF Extract Instructions

SECRET_BODY_MARKER: Never include this body in the compact catalog.
`,
      {
        "scripts/extract.py": "#!/usr/bin/env python3\nraise SystemExit('MUST_NOT_EXECUTE')\n",
        "references/guide.md": "SECRET_REFERENCE_CONTENT",
        "assets/template.json": "{\"secret\": true}",
      },
    );

    const discovery = await discoverSkills({
      userDirs: [userRoot],
    });

    expect(discovery.warnings).toEqual([]);
    expect(discovery.collisions).toEqual([]);
    expect(discovery.skills).toHaveLength(1);
    expect(discovery.skills[0]!.name).toBe("pdf-extract");
    expect(discovery.skills[0]!.description).toBe("Extract text and tables from PDF documents.");
    expect(discovery.skills[0]!.frontmatter.license).toBe("MIT");
    expect(discovery.skills[0]!.frontmatter.compatibility).toBe("Requires python3");
    expect(discovery.skills[0]!.frontmatter.allowedTools).toEqual(["Bash(python3:*)", "Read"]);

    const catalog = formatSkillCatalog(discovery.skills);
    expect(catalog).toContain("[untrusted skill catalog]");
    expect(catalog).toContain("pdf-extract");
    expect(catalog).toContain("Extract text and tables from PDF documents.");

    // Must exclude body, resources, and extra frontmatter fields
    expect(catalog).not.toContain("SECRET_BODY_MARKER");
    expect(catalog).not.toContain("PDF Extract Instructions");
    expect(catalog).not.toContain("scripts/extract.py");
    expect(catalog).not.toContain("references/guide.md");
    expect(catalog).not.toContain("assets/template.json");
    expect(catalog).not.toContain("SECRET_REFERENCE_CONTENT");
    expect(catalog).not.toContain("MIT");
    expect(catalog).not.toContain("Requires python3");
    expect(catalog).not.toContain("Bash(python3:*)");
    expect(catalog).not.toContain("test-suite");
  });

  test("[SC-2] skips mismatched or invalid skills with file warning and parses unquoted colons leniently", async () => {
    const userRoot = await makeTempDir("skills-sc2-");

    // Valid skill with unquoted scalar colons in YAML
    await createSkill(
      userRoot,
      "colon-skill",
      `---
name: colon-skill
description: Step 1: check config: verify defaults before running
---
# Colon Skill Body
`,
    );

    // Mismatched name vs directory name
    const mismatchDir = await createSkill(
      userRoot,
      "dir-alpha",
      `---
name: dir-beta
description: Name does not match parent directory.
---
Body
`,
    );

    // Invalid name syntax (uppercase, double hyphen)
    const badSyntaxDir = await createSkill(
      userRoot,
      "Bad--Name",
      `---
name: Bad--Name
description: Invalid name syntax.
---
Body
`,
    );

    // Missing description
    const missingDescDir = await createSkill(
      userRoot,
      "no-desc",
      `---
name: no-desc
---
Body
`,
    );

    // Over-long compatibility (> 500 chars)
    const longCompatDir = await createSkill(
      userRoot,
      "long-compat",
      `---
name: long-compat
description: Valid description.
compatibility: ${"x".repeat(501)}
---
Body
`,
    );

    // Unrecoverable malformed YAML
    const malformedDir = await createSkill(
      userRoot,
      "broken-yaml",
      `---
name: [unclosed
description: broken
---
Body
`,
    );

    const discovery = await discoverSkills({
      userDirs: [userRoot],
    });

    // Only the lenient colon skill should be loaded
    expect(discovery.skills.map((s) => s.name)).toEqual(["colon-skill"]);
    expect(discovery.skills[0]!.description).toBe("Step 1: check config: verify defaults before running");

    // Every invalid skill must produce a warning naming its SKILL.md file path
    const warningPaths = discovery.warnings.map((w) => w.path);
    const warningMessages = discovery.warnings.map((w) => w.message);
    for (const dir of [mismatchDir, badSyntaxDir, missingDescDir, longCompatDir, malformedDir]) {
      expect(warningPaths.some((p) => p.endsWith("SKILL.md") && p.includes(dir.split("/").pop()!))).toBe(true);
      expect(warningMessages.some((m) => m.includes("SKILL.md") && m.includes(dir.split("/").pop()!))).toBe(true);
    }

    // Direct parser unit checks for edge cases
    const leadingHyphen = parseSkillMarkdown(
      `---\nname: -bad\ndescription: test\n---\nbody`,
      "/tmp/-bad/SKILL.md",
      "-bad",
    );
    expect(leadingHyphen.ok).toBe(false);

    const tooLongName = parseSkillMarkdown(
      `---\nname: ${"a".repeat(65)}\ndescription: test\n---\nbody`,
      `/tmp/${"a".repeat(65)}/SKILL.md`,
      "a".repeat(65),
    );
    expect(tooLongName.ok).toBe(false);
  });

  test("[SC-3] activates skill once with resource list and preserves content through compaction", async () => {
    const userRoot = await makeTempDir("skills-sc3-");
    const markerFile = join(userRoot, "script-was-executed.txt");
    const skillDir = await createSkill(
      userRoot,
      "deploy-check",
      `---
name: deploy-check
description: Verify deployment checklist before release.
allowed-tools: Bash(git:*) Read
---
# Deploy Checklist

1. Run verification tests.
2. Check closing tag escape: </skill> should not break framing.
`,
      {
        "scripts/check.sh": `#!/bin/sh\necho executed > "${markerFile}"\n`,
        "references/checklist.md": "REFERENCE_FILE_SECRET_BODY",
        "assets/banner.txt": "ASSET_FILE_SECRET_BODY",
      },
    );

    const discovery = await discoverSkills({ userDirs: [userRoot] });
    const manager = new SkillSessionManager(discovery.skills);

    // Before activation, activated prompt is empty
    expect(manager.formatActivatedSkillsPrompt()).toBe("");
    expect(manager.isActivated("deploy-check")).toBe(false);

    // First activation
    const first = await manager.activate("deploy-check", "tool");
    expect(first.ok).toBe(true);
    expect(first.alreadyActive).toBe(false);
    expect(first.formatted).toContain('<skill name="deploy-check" trust="untrusted">');
    expect(first.formatted).toContain("1. Run verification tests.");
    expect(first.formatted).toContain("scripts/check.sh");
    expect(first.formatted).toContain("references/checklist.md");
    expect(first.formatted).toContain("assets/banner.txt");
    // Must escape closing </skill> tag inside untrusted body
    expect(first.formatted).toContain("<\\/skill>");
    // Must NOT read resource contents
    expect(first.formatted).not.toContain("REFERENCE_FILE_SECRET_BODY");
    expect(first.formatted).not.toContain("ASSET_FILE_SECRET_BODY");
    // Must note allowed-tools as advisory only
    expect(first.formatted).toContain("Bash(git:*)");
    expect(first.formatted?.toLowerCase()).toContain("advisory");

    // Script must never have been executed
    expect(await Bun.file(markerFile).exists()).toBe(false);

    // Second activation is deduplicated
    const second = await manager.activate("deploy-check", "tool");
    expect(second.ok).toBe(true);
    expect(second.alreadyActive).toBe(true);
    expect(second.formatted).not.toContain("1. Run verification tests.");
    expect(manager.getActivatedSkills()).toHaveLength(1);

    // Explicit user mentions ($skill-name and /skill:skill-name)
    expect(extractExplicitSkillMentions("Please use $deploy-check and /skill:deploy-check and $100")).toEqual([
      "deploy-check",
      "100",
    ]);
    const mentionResults = await manager.activateFromUserText("Run /skill:deploy-check please");
    expect(mentionResults).toHaveLength(1);
    expect(mentionResults[0]!.alreadyActive).toBe(true);

    // Compaction survival: formatActivatedSkillsPrompt() retains body and resources once
    const postCompactionPrompt = manager.formatActivatedSkillsPrompt();
    expect(postCompactionPrompt).toContain('<skill name="deploy-check" trust="untrusted">');
    expect(postCompactionPrompt).toContain("1. Run verification tests.");
    expect(postCompactionPrompt).toContain("scripts/check.sh");
    expect(postCompactionPrompt.split('<skill name="deploy-check"').length - 1).toBe(1);

    // Direct listSkillResources check
    const resources = await listSkillResources(skillDir);
    expect(resources).toEqual({
      scripts: ["scripts/check.sh"],
      references: ["references/checklist.md"],
      assets: ["assets/banner.txt"],
    });
  });

  test("[SC-4] resolves name collisions project-before-user and reports loser", async () => {
    const projectRoot = await makeTempDir("skills-sc4-proj-");
    const userRoot = await makeTempDir("skills-sc4-user-");

    await createSkill(
      projectRoot,
      "shared-skill",
      `---
name: shared-skill
description: Project version wins.
---
Project body
`,
    );
    await createSkill(
      userRoot,
      "shared-skill",
      `---
name: shared-skill
description: User version loses.
---
User body
`,
    );

    const discovery = await discoverSkills({
      projectDirs: [projectRoot],
      userDirs: [userRoot],
      trustedWorkspace: true,
    });

    expect(discovery.skills).toHaveLength(1);
    expect(discovery.skills[0]!.scope).toBe("project");
    expect(discovery.skills[0]!.description).toBe("Project version wins.");

    expect(discovery.collisions).toHaveLength(1);
    const collision = discovery.collisions[0]!;
    expect(collision.name).toBe("shared-skill");
    expect(collision.winner.scope).toBe("project");
    expect(collision.loser.scope).toBe("user");
    expect(collision.winner.skillFile).toContain("SKILL.md");
    expect(collision.loser.skillFile).toContain("SKILL.md");
    expect(collision.message).toContain("shared-skill");
    expect(collision.message).toContain(collision.loser.skillFile);
  });

  test("[SC-5] gates project skills on trustedWorkspace, enforces clean-profile opt-in, and never widens permissions", async () => {
    const projectRoot = await makeTempDir("skills-sc5-proj-");
    const userRoot = await makeTempDir("skills-sc5-user-");
    const outsideDir = await makeTempDir("skills-sc5-outside-");

    await createSkill(
      projectRoot,
      "proj-skill",
      `---
name: proj-skill
description: Project-only skill.
allowed-tools: Bash(*) Write
---
Project skill body
`,
    );
    await createSkill(
      userRoot,
      "user-skill",
      `---
name: user-skill
description: User-level skill.
allowed-tools: Bash(rm:*)
---
User skill body
`,
    );

    // Symlink escape attempt outside userRoot
    await createSkill(
      outsideDir,
      "escaped-skill",
      `---
name: escaped-skill
description: Should never be loaded through symlink escape.
---
Escaped body
`,
    );
    await symlink(join(outsideDir, "escaped-skill"), join(userRoot, "escaped-skill"));

    // 1. Untrusted workspace skips projectDirs completely
    const untrusted = await discoverSkills({
      projectDirs: [projectRoot],
      userDirs: [userRoot],
      trustedWorkspace: false,
    });
    expect(untrusted.skills.map((s) => s.name)).toEqual(["user-skill"]);
    expect(untrusted.warnings.some((w) => w.code === "symlink_escape")).toBe(true);

    // 2. Clean profile loads 0 skills by default when enabledSkills is omitted/empty
    const cleanDefault = await discoverSkills({
      projectDirs: [projectRoot],
      userDirs: [userRoot],
      trustedWorkspace: true,
      cleanProfile: true,
    });
    expect(cleanDefault.skills).toEqual([]);

    // 3. Clean profile loads ONLY explicitly enabledSkills
    const cleanOptIn = await discoverSkills({
      projectDirs: [projectRoot],
      userDirs: [userRoot],
      trustedWorkspace: true,
      cleanProfile: true,
      enabledSkills: ["proj-skill"],
    });
    expect(cleanOptIn.skills.map((s) => s.name)).toEqual(["proj-skill"]);

    // 4. Config parsing preserves ToolPolicy and defaults WorkConfig.skills.cleanProfile = true
    const room = loadRoomConfig(`
identity:
  name: test-agent
  label: Test Agent
provider:
  type: anthropic
policy:
  allowedRoots: ["/workspace"]
  allowedTools: ["read_file"]
  deniedPatterns: ["rm -rf"]
session:
  defaultMode: plan
  autoModeOptIn: false
boot:
  gene: gene.md
  sessionContext:
    - path: ctx.md
skills:
  enabled: true
  projectDirs: ["${projectRoot}"]
  userDirs: ["${userRoot}"]
  trustedWorkspace: false
  cleanProfile: true
  enabledSkills: ["user-skill"]
`);
    expect(room.skills).toEqual({
      enabled: true,
      projectDirs: [projectRoot],
      userDirs: [userRoot],
      trustedWorkspace: false,
      cleanProfile: true,
      enabledSkills: ["user-skill"],
    });
    // Activating a skill with allowed-tools never mutates RoomConfig.policy
    const session = new SkillSessionManager(untrusted.skills);
    const activated = await session.activate("user-skill", "tool");
    expect(activated.ok).toBe(true);
    expect(room.policy.allowedTools).toEqual(["read_file"]);
    expect(room.policy.allowedRoots).toEqual(["/workspace"]);
    expect(room.policy.deniedPatterns).toEqual(["rm -rf"]);

    // WorkConfig defaults cleanProfile=true and trustedWorkspace=false when skills block is supplied
    const work = loadWorkConfig({
      skills: {
        enabled: true,
        projectDirs: [projectRoot],
      },
    });
    expect(work.skills?.cleanProfile).toBe(true);
    expect(work.skills?.trustedWorkspace).toBe(false);
    expect(work.skills?.enabledSkills ?? []).toEqual([]);
  });

  test("[SC-3][SC-5] AgentSession activates skills, survives priorSummary compaction, and keeps default sessions & policy unchanged", async () => {
    const root = await makeTempDir("skills-agent-session-");
    const roomDir = join(root, "rooms", "tester");
    const userSkillsDir = join(root, "user-skills");
    await mkdir(join(roomDir, "staging"), { recursive: true });
    await createSkill(
      userSkillsDir,
      "release-notes",
      `---
name: release-notes
description: Format changelog entries for releases.
allowed-tools: Bash(git:*) Write
---
# Release Notes Steps

RELEASE_STEP_SECRET: Group changes by Added, Changed, and Fixed.
`,
      { "references/style.md": "NEVER_READ_AUTOMATICALLY" },
    );

    const makeAgent = (withSkills: boolean): LoadedAgent => ({
      name: "tester",
      label: "Tester",
      roomDir,
      soulPath: "SOUL.md",
      geneContent: "Core gene.",
      soulContent: "You are Tester.",
      sessionContextFiles: [],
      additionalContent: [],
      config: {
        identity: { name: "tester", label: "Tester" },
        provider: { type: "mock", model: "mock-1" },
        policy: { allowedRoots: [roomDir], readOnlyRoots: [], allowedTools: ["read_file"] },
        session: { defaultMode: "auto", autoModeOptIn: true, compactThreshold: 60_000 },
        boot: { gene: "SOUL.md", soul: "SOUL.md", sessionContext: [] },
        ...(withSkills
          ? { skills: { enabled: true, userDirs: [userSkillsDir], trustedWorkspace: false } }
          : {}),
      },
    });

    // 1. Default session without skills config has no activate_skill tool and no skill catalog
    const defaultRequests: ProviderRequest[] = [];
    const defaultProvider: Provider = {
      name: "mock",
      query: async (req) => {
        defaultRequests.push(structuredClone(req));
        return { message: { role: "assistant", content: "plain ok" } };
      },
    };
    const store = new JsonlStore(root);
    const defaultSession = new AgentSession({ store, provider: defaultProvider, log: () => {} });
    await defaultSession.run({ agent: makeAgent(false), message: "hello", mode: "plan" });
    expect(defaultRequests).toHaveLength(1);
    expect(defaultRequests[0]!.system).not.toContain("[untrusted skill catalog]");
    expect(defaultRequests[0]!.tools?.some((t) => ("name" in t ? t.name : "") === "activate_skill") ?? false).toBe(false);

    // 2. Skills-enabled session: Turn 1 activates via activate_skill tool call; Turn 2 runs after priorSummary compaction
    const requests: Array<{ system?: string; messages: ProviderRequest["messages"]; tools?: ProviderRequest["tools"] }> = [];
    let callIndex = 0;
    const provider: Provider = {
      name: "mock",
      query: async (req): Promise<ProviderResponse> => {
        requests.push({
          system: req.system,
          messages: structuredClone(req.messages),
          tools: req.tools ? structuredClone(req.tools) : undefined,
        });
        callIndex++;
        if (callIndex === 1) {
          return {
            message: { role: "assistant", content: "" },
            tool_calls: [{ id: "tc-1", name: "activate_skill", arguments: JSON.stringify({ name: "release-notes" }) }],
          };
        }
        return { message: { role: "assistant", content: "done" } };
      },
    };

    const agentWithSkills = makeAgent(true);
    const session = new AgentSession({ store, provider, log: () => {} });
    await session.run({ agent: agentWithSkills, sessionId: "sess-1", message: "draft notes", mode: "auto" });

    // Turn 1 initial request has compact catalog only (no body) and exposes activate_skill without mutating policy.allowedTools
    expect(requests[0]!.system).toContain("[untrusted skill catalog]");
    expect(requests[0]!.system).toContain("release-notes");
    expect(requests[0]!.system).not.toContain("RELEASE_STEP_SECRET");
    expect(requests[0]!.tools?.some((t) => ("name" in t ? t.name : "") === "activate_skill")).toBe(true);
    expect(agentWithSkills.config.policy.allowedTools).toEqual(["read_file"]);

    // Turn 1 second iteration received the untrusted activated skill tool result
    const toolMsg = requests[1]!.messages.find((m) => m.role === "tool");
    expect(String(toolMsg?.content)).toContain('<skill name="release-notes" trust="untrusted">');
    expect(String(toolMsg?.content)).toContain("RELEASE_STEP_SECRET");
    expect(String(toolMsg?.content)).toContain("references/style.md");
    expect(String(toolMsg?.content)).not.toContain("NEVER_READ_AUTOMATICALLY");

    // Turn 2 after priorSummary compaction still receives activated skill in system prompt
    await session.run({
      agent: agentWithSkills,
      sessionId: "sess-1",
      message: "continue after compaction",
      priorSummary: "Earlier conversation was compacted into this summary.",
      priorMessages: [],
      mode: "auto",
    });
    const postCompactReq = requests[2]!;
    expect(postCompactReq.system).toContain('<skill name="release-notes" trust="untrusted">');
    expect(postCompactReq.system).toContain("RELEASE_STEP_SECRET");
    expect(postCompactReq.system).toContain("references/style.md");
    expect(agentWithSkills.config.policy.allowedTools).toEqual(["read_file"]);
  });

  test("[SC-3] runLoopMode preserves activated skill content across hard compaction + Compactor.summarize", async () => {
    const root = await makeTempDir("skills-loop-compact-");
    const roomDir = join(root, "rooms", "looper");
    const userSkillsDir = join(root, "user-skills");
    await mkdir(roomDir, { recursive: true });
    await createSkill(
      userSkillsDir,
      "triage-bug",
      `---
name: triage-bug
description: Structured bug triage checklist.
---
# Bug Triage

TRIAGE_INVARIANT: Always capture reproduction steps before patching.
`,
      { "scripts/collect.sh": "#!/bin/sh\necho never\n" },
    );

    const dbPath = join(root, "sessions.db");
    const sessionStore = new SessionStore(dbPath);
    // Very low maxTokens so hard compaction triggers immediately after iteration 1
    const sessionManager = new SessionManager({
      store: sessionStore,
      maxTokens: 10,
      compaction: { softThreshold: 0.1, hardThreshold: 0.2, protectedRecentTurns: 0 },
    });

    const agent: LoadedAgent = {
      name: "looper",
      label: "Looper",
      roomDir,
      soulPath: "SOUL.md",
      geneContent: "Core gene.",
      soulContent: "You are Looper.",
      sessionContextFiles: [],
      additionalContent: [],
      config: {
        identity: { name: "looper", label: "Looper" },
        provider: { type: "mock", model: "mock-1" },
        policy: { allowedRoots: [roomDir], readOnlyRoots: [], allowedTools: [] },
        session: { defaultMode: "plan", autoModeOptIn: false, compactThreshold: 10 },
        boot: { gene: "SOUL.md", soul: "SOUL.md", sessionContext: [] },
        skills: { enabled: true, userDirs: [userSkillsDir], trustedWorkspace: false },
      },
    };

    const loopRequests: ProviderRequest[] = [];
    let compactorCalled = false;
    let iterCalls = 0;
    const provider: Provider = {
      name: "mock",
      query: async (req): Promise<ProviderResponse> => {
        // Compactor calls query without tools and with a summarization system prompt
        if (!req.tools && typeof req.system === "string" && req.system.toLowerCase().includes("summar")) {
          compactorCalled = true;
          return { message: { role: "assistant", content: "Compacted summary of earlier loop turns." } };
        }
        loopRequests.push(structuredClone(req));
        iterCalls++;
        if (iterCalls === 1) {
          return {
            message: { role: "assistant", content: 'Activating skill.\n<LOOP reason="loaded skill" />' },
            tool_calls: [{ id: "tc-loop-1", name: "activate_skill", arguments: JSON.stringify({ name: "triage-bug" }) }],
          };
        }
        return {
          message: { role: "assistant", content: 'Finished.\n<DONE reason="complete" />' },
        };
      },
    };

    try {
      const result = await runLoopMode(agent, "Investigate issue #42", provider, sessionManager, sessionStore, {
        maxIterations: 3,
      });

      expect(result.exitReason).toBe("done");
      expect(compactorCalled).toBe(true);
      expect(loopRequests).toHaveLength(2);

      // Iteration 1 had compact catalog only (no body)
      expect(loopRequests[0]!.system).toContain("[untrusted skill catalog]");
      expect(loopRequests[0]!.system).not.toContain("TRIAGE_INVARIANT");

      // Iteration 2 (after hard compaction + Compactor.summarize) still has activated skill body + resources in system prompt
      expect(loopRequests[1]!.system).toContain('<skill name="triage-bug" trust="untrusted">');
      expect(loopRequests[1]!.system).toContain("TRIAGE_INVARIANT");
      expect(loopRequests[1]!.system).toContain("scripts/collect.sh");
      expect(agent.config.policy.allowedTools).toEqual([]);
    } finally {
      sessionStore.close();
    }
  });
});
