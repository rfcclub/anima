import { describe, expect, test } from "bun:test";
import { workAuthorIdentity } from "../../src/work/author-identity";

const apps = {
  erza: { appId: 1, slug: "erza-gotako", botId: 338367015 },
  nobot: { appId: 2, slug: "nobot-gotako" },
};

describe("work author identity", () => {
  test("a registered App with a bot id commits as its bot user", () => {
    expect(workAuthorIdentity("erza", apps)).toEqual({ name: "erza-gotako[bot]", email: "338367015+erza-gotako[bot]@users.noreply.github.com" });
  });

  test("unregistered agents use the reserved GitHub noreply domain, not .local", () => {
    for (const agent of ["maria", "2b", "coda", "nobot", "unknown", "A B", "torvalds"]) {
      const email = workAuthorIdentity(agent, apps).email;
      expect(email).toMatch(/@users\.noreply\.github\.com$/);
      expect(email).not.toMatch(/@anima\.local$/);
    }
    expect(workAuthorIdentity("erza", apps).email).toMatch(/^\d+\+[a-z0-9-]+\[bot\]@users\.noreply\.github\.com$/);
  });

  test("an App without a bot id and an unregistered agent get a reserved GitHub noreply address", () => {
    expect(workAuthorIdentity("nobot", apps)).toEqual({ name: "nobot", email: "nobot@users.noreply.github.com" });
    expect(workAuthorIdentity("2B", apps).email).toBe("2b@users.noreply.github.com");
    expect(workAuthorIdentity("weird name!", apps).email).toBe("weird-name@users.noreply.github.com");
    expect(workAuthorIdentity("", apps).email).toBe("agent@users.noreply.github.com");
  });

  test("prototype keys are not agents", () => {
    expect(workAuthorIdentity("constructor", apps).email).toBe("constructor@users.noreply.github.com");
  });

  test("an unsafe slug or a non-positive bot id falls back to the noreply address", () => {
    expect(workAuthorIdentity("x", { x: { appId: 1, slug: "bad slug", botId: 5 } }).email).toBe("x@users.noreply.github.com");
    expect(workAuthorIdentity("x", { x: { appId: 1, slug: "ok", botId: 0 } }).email).toBe("x@users.noreply.github.com");
  });
});
