import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

test("CORE-DOC: operator docs list the core bind opt-in and its loopback default", () => {
  const rows = read("docs/REFERENCE.md").split("\n").filter(line => line.startsWith("| `ANIMA_"));
  expect(rows.some(row => row.includes("`ANIMA_CORE_HOST`"))).toBe(true);
  expect(rows.some(row => row.includes("`ANIMA_CORE_ALLOWED_ORIGINS`"))).toBe(true);

  const ops = read("docs/SERVER_OPS.md");
  expect(ops).toContain("ANIMA_CORE_HOST");
  expect(ops).toContain("127.0.0.1");
});

test("CORE-DOC-2: the webhook guidance forwards only POST /webhook/telegram through a public proxy", () => {
  const section = read("docs/SERVER_OPS.md").split("### Core HTTP binding and trusted hosts")[1] ?? "";
  expect(section).toContain("Only `POST /webhook/telegram`");
  expect(section).toContain("reject every other method and path");
  expect(section).toContain("not client authentication");
});
