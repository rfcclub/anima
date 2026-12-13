import { expect, test } from "bun:test";
import { ghOrderScannerGitHub } from "../../src/work/gh-adapter";
import { buildPullOrderPrompt, createOrderDoneVerifier } from "../../src/work/order-production";

// `gh pr list` names a GitHub App author `app/<slug>`; the REST API, and so the configured actor, says `<slug>[bot]`.

const HEAD = "a".repeat(40);
const listing = (login: string) => ghOrderScannerGitHub(async (args) => {
  if (args[0] !== "pr" || args[1] !== "list") throw new Error("unexpected gh args: " + args.join(" "));
  return JSON.stringify([{ number: 950, headRefOid: HEAD, headRefName: "europa/674-ord_x", title: "t", body: "Closes #674", author: { login }, isDraft: false, labels: [], closingIssuesReferences: [{ number: 674 }] }]);
});

test("the open pull request list names an app author the way the rest of the API does", async () => {
  const [app] = await listing("app/europa-gotako").listOpenPrs("org/anima");
  expect(app!.authorLogin).toBe("europa-gotako[bot]");
  const [person] = await listing("someone").listOpenPrs("org/anima");
  expect(person!.authorLogin).toBe("someone");
});

test("an implement order whose pull request an app opened is verified done", async () => {
  const gh = listing("app/europa-gotako");
  const verify = createOrderDoneVerifier({
    listOpenPrs: gh.listOpenPrs,
    readPrFeedback: gh.readPrFeedback,
    authorActorByAgent: { europa: "europa-gotako[bot]" },
  });
  const res = await verify({
    order: { kind: "implement", repo: "org/anima", issue: 674, assignee: "europa" } as never,
    workspace: { branch: "europa/674-ord_x" } as never,
    outcome: { status: "done" },
  });
  expect(res).toEqual({ ok: true, prNumber: 950, prHead: HEAD });
});

test("a resolve-review prompt says when the pull request conflicts with its base", () => {
  const order = { orderId: "ord_x", kind: "resolve-review", repo: "org/anima", prNumber: 5, handoffNote: null } as never;
  const workspace = { tree: "/w/tree", branch: "b" } as never;
  const prompt = (conflicting: boolean) => buildPullOrderPrompt(order, { base: "master", conflicting }, workspace);
  expect(prompt(true)).toContain("currently conflicts with master");
  expect(prompt(true)).toContain("git merge origin/master");
  expect(prompt(false)).not.toContain("currently conflicts");
});
