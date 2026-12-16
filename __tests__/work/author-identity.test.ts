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

  test("an App without a bot id gets a reserved GitHub noreply address", () => {
    expect(workAuthorIdentity("nobot", apps)).toEqual({ name: "nobot", email: "nobot@users.noreply.github.com" });
  });

  test("unregistered agents and invalid apps get a reserved GitHub noreply address", () => {
    for (const agent of ["maria", "2b", "coda", "unknown", "A B"]) {
      expect(workAuthorIdentity(agent, apps).email).toBe(`${agent.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "") || "agent"}@users.noreply.github.com`);
    }
    expect(workAuthorIdentity("x", { x: { appId: 1, slug: "bad slug", botId: 5 } }).email).toBe("x@users.noreply.github.com");
    expect(workAuthorIdentity("x", { x: { appId: 1, slug: "ok", botId: 0 } }).email).toBe("x@users.noreply.github.com");
    expect(workAuthorIdentity("constructor", apps).email).toBe("constructor@users.noreply.github.com");
  });

  test("a registered bot app commits with its bot noreply identity", () => {
    expect(workAuthorIdentity("erza", apps).email).toMatch(/^\d+\+[a-z0-9-]+\[bot\]@users\.noreply\.github\.com$/);
  });
});
