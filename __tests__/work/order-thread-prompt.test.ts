import { describe, expect, test } from "bun:test";
import { formatUnresolvedThreads } from "../../src/work/order-threads";

// A resolve-review order is a working prompt. When it exists because of unresolved review threads (no standing change
// request), the prompt must carry what each thread says and where, or the agent has nothing to act on.

describe("formatUnresolvedThreads", () => {
  test("lists each unresolved thread with its file, line, author and text", () => {
    const text = formatUnresolvedThreads([
      { path: "src/a.ts", line: 12, author: "reviewer-one", body: "This drops the error." },
      { path: "src/b.ts", line: null, author: "reviewer-two", body: "Missing test." },
    ]);
    expect(text).toContain("Unresolved review threads (2)");
    expect(text).toContain("src/a.ts:12");
    expect(text).toContain("reviewer-one");
    expect(text).toContain("This drops the error.");
    expect(text).toContain("src/b.ts");
    expect(text).toContain("Missing test.");
  });

  test("is empty when there are no threads", () => {
    expect(formatUnresolvedThreads([])).toBe("");
  });

  test("caps the number of threads and the length of each body, and says so", () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ path: "f" + i + ".ts", line: i + 1, author: "r", body: "x".repeat(9000) }));
    const text = formatUnresolvedThreads(many);
    expect(text).toContain("Unresolved review threads (40)");
    expect(text).toContain("f24.ts");
    expect(text).not.toContain("f25.ts");
    expect(text).toContain("[thread list truncated: 15 more]");
    expect(text).toContain("[comment truncated]");
    expect(text.length).toBeLessThan(25 * 8100 + 2000);
  });
});
