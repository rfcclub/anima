import { expect, test } from "bun:test";
import { RETIRED_MESH_TOOLS, buildToolDefinitions } from "../src/tools/definitions";

test("send_message and read_inbox are retired and build no definitions", () => {
  expect(RETIRED_MESH_TOOLS.has("send_message")).toBe(true);
  expect(RETIRED_MESH_TOOLS.has("read_inbox")).toBe(true);
  expect(buildToolDefinitions(["send_message", "read_inbox"])).toEqual([]);
});
