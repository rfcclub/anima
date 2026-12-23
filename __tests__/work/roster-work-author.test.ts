// The default work author is whichever roster entry is marked for it, never a fixed name.
import { expect, test } from "bun:test";
import { workAuthorFrom } from "../../src/work/config";

test("the default author follows the roster's workAuthor field", () => {
  expect(workAuthorFrom([{ name: "one" }, { name: "two", workAuthor: true }])).toBe("two");
});

test("no marked entry means no default author", () => {
  expect(workAuthorFrom([{ name: "one" }])).toBe("");
});
