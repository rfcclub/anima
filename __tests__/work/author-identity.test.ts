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

  test("unregistered agents never get <agent>@users.noreply.github.com", () => {
    for (const agent of ["maria", "2b", "coda", "nobot", "unknown", "A B", "torvalds", "", "constructor"]) {
      const id = workAuthorIdentity(agent, apps);
      expect(id.email).toBe("anima-work@anima.invalid");
      expect(id.name).toBe(agent);
    }
  });

  test("an unsafe slug or a non-positive bot id falls back to the reserved address", () => {
    expect(workAuthorIdentity("x", { x: { appId: 1, slug: "bad slug", botId: 5 } }).email).toBe("anima-work@anima.invalid");
    expect(workAuthorIdentity("x", { x: { appId: 1, slug: "ok", botId: 0 } }).email).toBe("anima-work@anima.invalid");
  });
});
