import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { warnAboutInheritedToolPolicy } from "../../src/config/policy-default-warning";
import { loadRoomConfig } from "../../src/config/types";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const yamlConfig = (room: string, enforce = "") => `
identity:
  name: ${room}
  label: Test Agent
provider:
  type: openai
policy:
  allowedRoots: [room-data]
${enforce}
session:
  defaultMode: plan
boot:
  gene: gene.md
  sessionContext:
    - path: context.md
`;

async function fixtures(files: Record<string, string | null>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "anima-policy-warning-"));
  roots.push(root);
  for (const [name, content] of Object.entries(files)) {
    const dir = join(root, name);
    await mkdir(dir);
    if (content !== null) await Bun.write(join(dir, "config.yaml"), content);
  }
  return root;
}

test("warns once with every valid room inheriting warn, not explicit modes or non-rooms", async () => {
  const text = yamlConfig("inherits");
  const root = await fixtures({
    "z-inherits": text,
    "a-inherits": text,
    "explicit-warn": yamlConfig("warn", "  enforce: warn"),
    "explicit-block": yamlConfig("block", "  enforce: block"),
    "explicit-off": yamlConfig("off", "  enforce: 'off'"),
    "_shared": text,
    "missing-config": null,
    "bad-config": "invalid: [",
  });
  const warnings: { msg: string; fields: Record<string, unknown> }[] = [];
  await warnAboutInheritedToolPolicy(root, (msg, fields) => warnings.push({ msg, fields }));

  const inherited = warnings.filter(({ fields }) => fields.event === "tool_policy_default_warn");
  expect(inherited).toHaveLength(1);
  expect(inherited[0]!.fields.rooms).toEqual(["a-inherits", "z-inherits"]);
  expect(inherited[0]!.msg).toContain("still run");
  expect(warnings.some(({ fields }) => fields.event === "tool_policy_room_unreadable" && fields.room === "bad-config")).toBeTrue();
  expect(loadRoomConfig(text).policy.enforce).toBe("warn");
});

test("no inherited warning for an explicit mode or a missing rooms directory", async () => {
  const root = await fixtures({ explicit: yamlConfig("explicit", "  enforce: block") });
  const warnings: string[] = [];
  const warn = (msg: string) => warnings.push(msg);
  await warnAboutInheritedToolPolicy(root, warn);
  await warnAboutInheritedToolPolicy(join(root, "not-there"), warn);
  expect(warnings).toEqual([]);
});

test("startServer warns from exactly one startup call site, so a room is named once", async () => {
  const source = await readFile(join(import.meta.dir, "../../src/server.ts"), "utf8");
  expect(source.match(/warnAboutInheritedToolPolicy\(/g) ?? []).toHaveLength(1);
  // One event contract: no second scan may re-report the same condition under its own record.
  expect(source).not.toContain("policy_enforce_default");
});
