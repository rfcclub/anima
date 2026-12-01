import { describe, expect, test } from "bun:test";
import { cloneSource } from "../../src/mesh-jobs/start";

describe("cloneSource (#725)", () => {
  test("renders the repository into the configured clone URL", () => {
    expect(cloneSource({ work: { cloneUrl: "https://example.test/{repo}.git" } }, "rfcclub/anima"))
      .toBe("https://example.test/rfcclub/anima.git");
  });

  test("a repository that already ends in .git does not become name.git.git", () => {
    // A review's checkout must be of the repository under review: a URL the server cannot serve silently leaves the
    // reviewer without a checkout, which is the very defect #725 fixes.
    expect(cloneSource({}, "rfcclub/anima.git")).toBe("https://github.com/rfcclub/anima.git");
    expect(cloneSource({}, "rfcclub/anima")).toBe("https://github.com/rfcclub/anima.git");
    expect(cloneSource({ work: { cloneUrl: `git${"@"}github.com:{repo}.git` } }, "rfcclub/anima.git"))
      .toBe(`git${"@"}github.com:rfcclub/anima.git`);
  });
});
