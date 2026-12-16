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

  test("never builds <agent>@users.noreply.github.com or <agent>@anima.local", () => {
    for (const agent of ["maria", "2b", "coda", "nobot", "unknown", "A B", "torvalds"]) {
      expect(workAuthorIdentity(agent, apps).email).toMatch(/@anima\.invalid$/);
      expect(workAuthorIdentity(agent, apps).email).not.toBe(`${agent.toLowerCase()}@users.noreply.github.com`);
      expect(workAuthorIdentity(agent, apps).email).not.toBe(`${agent.toLowerCase()}@anima.local`);
    }
    expect(workAuthorIdentity("erza", apps).email).toMatch(/^\d+\+[a-z0-9-]+\[bot\]@users\.noreply\.github\.com$/);
  });

  test("an App without a bot id and an unregistered agent get a reserved .invalid address", () => {
    expect(workAuthorIdentity("nobot", apps)).toEqual({ name: "nobot", email: "nobot@anima.invalid" });
    expect(workAuthorIdentity("2B", apps).email).toBe("2b@anima.invalid");
    expect(workAuthorIdentity("weird name!", apps).email).toBe("weird-name@anima.invalid");
    expect(workAuthorIdentity("", apps).email).toBe("agent@anima.invalid");
  });

  test("prototype keys are not agents", () => {
    expect(workAuthorIdentity("constructor", apps).email).toBe("constructor@anima.invalid");
  });

  test("an unsafe slug or a non-positive bot id falls back to .invalid", () => {
    expect(workAuthorIdentity("x", { x: { appId: 1, slug: "bad slug", botId: 5 } }).email).toBe("x@anima.invalid");
    expect(workAuthorIdentity("x", { x: { appId: 1, slug: "ok", botId: 0 } }).email).toBe("x@anima.invalid");
  });
});
