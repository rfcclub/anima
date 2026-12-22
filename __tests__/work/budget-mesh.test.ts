import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { parseInboxItem } from "../../src/mesh-a2a/inbox-envelope";
import { createInboxDelivery } from "../../src/mesh-a2a/inbox-delivery";
import { budgetDecisionPolicy, createMeshBudgetDecision } from "../../src/work/budget-mesh";
import { loadWorkConfig } from "../../src/work/config";
import { WorkStore } from "../../src/work/store";

const OWNER = "owner-operator@mesh";
const ORCHESTRATOR = "coordinator-operator@mesh";
const AUTHOR = "author-worker@mesh";
const SERVICE = "mesh-service@local";

function fixture(config: { owner?: string; orchestrator?: string; hosted?: string[] } = {
  owner: OWNER, orchestrator: ORCHESTRATOR,
}) {
  const dir = mkdtempSync(join(tmpdir(), "budget-mesh-"));
  const path = join(dir, "work.db");
  const policy = budgetDecisionPolicy({
    owner: config.owner, orchestrator: config.orchestrator,
    isHosted: (sender) => config.hosted?.includes(sender) ?? false,
    isAuthor: (sender, author) => sender === AUTHOR && author === "author",
  });
  const openStore = () => WorkStore.open(path, { budget: { orchestratorGrantMax: 1 }, budgetDecisionPolicy: policy });
  const store = openStore();
  let issue = 100;
  const request = () => {
    const { work } = store.createWork({
      repo: "example/work", issue: issue++, approvedDigest: "d".repeat(12),
      config: loadWorkConfig({ author: "author" }),
    });
    return store.requestBudget({
      workId: work.workId, agent: work.author, requestedMs: 60_000,
      evidence: { done: null, left: null, head: null },
    });
  };
  const replies: string[] = [];
  const deliver = createInboxDelivery({
    activation: null, retain: () => {},
    runTurn: async () => { throw new Error("budget command reached the model"); },
    conversation: () => ({ answered: async () => false, finish: async (_id, content) => { replies.push(content); return "replied"; } }),
    now: Date.now, log: () => {},
    budgetDecision: createMeshBudgetDecision({
      inbox: "work-loop", isAllowedSender: (sender) => sender === config.owner || sender === config.orchestrator, openStore,
    }),
  });
  const frame = (sender: string, content: string, transport = SERVICE, replyTo?: string) => parseInboxItem({
    conversationId: "synthetic", sender: transport,
    content: transport === SERVICE ? `[mesh from ${sender}]\n${content}` : content,
    ...(replyTo ? { replyTo } : {}),
  });
  return { store, request, deliver, frame, replies, close: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("authenticated Mesh decisions enforce the orchestrator cap, record the owner, and are replay-safe", async () => {
  const h = fixture();
  try {
    const a = h.request(), b = h.request(), c = h.request();
    await h.deliver("work-loop", h.frame(ORCHESTRATOR, `/work-budget grant ${a.requestId}`));
    expect(h.store.getBudgetRequest(a.requestId)).toMatchObject({ status: "granted", grantedBy: ORCHESTRATOR });
    await h.deliver("work-loop", h.frame(ORCHESTRATOR, `/work-budget grant ${b.requestId}`));
    expect(h.replies.at(-1)).toMatch(/only the owner/);
    expect(h.store.getBudgetRequest(b.requestId)?.status).toBe("pending");
    await h.deliver("work-loop", h.frame(OWNER, `/work-budget grant ${b.requestId} 75000`));
    const balance = h.store.agentBudget("author").grantedMs;
    await h.deliver("work-loop", h.frame(OWNER, `/work-budget grant ${b.requestId} 75000`));
    expect(h.store.getBudgetRequest(b.requestId)).toMatchObject({ status: "granted", grantedBy: OWNER });
    expect(h.store.agentBudget("author").grantedMs).toBe(balance);
    await h.deliver("work-loop", h.frame(OWNER, `/work-budget refuse ${c.requestId} not yet`));
    expect(h.store.getBudgetRequest(c.requestId)).toMatchObject({ status: "refused", grantedBy: OWNER });
  } finally { h.close(); }
});

test("decisions reject unverified sender objects, unauthorized identities, reply content, and wrong inboxes", async () => {
  const h = fixture();
  try {
    const r = h.request(), body = `/work-budget grant ${r.requestId}`;
    await h.deliver("work-loop", h.frame(OWNER, body, OWNER));
    expect(h.replies.at(-1)).toMatch(/unauthorized/);
    await h.deliver("work-loop", h.frame(AUTHOR, body));
    expect(h.replies.at(-1)).toMatch(/unauthorized/);
    await h.deliver("other-inbox", h.frame(OWNER, body));
    expect(h.replies.at(-1)).toMatch(/work-loop inbox/);
    expect(() => h.store.decideBudgetFromMesh({ ...h.frame(OWNER, body) })).toThrow(/verified Mesh/);
    expect(() => h.store.decideBudgetFromMesh(h.frame(OWNER, body, SERVICE, "prior"))).toThrow(/verified Mesh/);
    await h.deliver("work-loop", h.frame(OWNER, `${body} --owner`));
    expect(h.replies.at(-1)).toMatch(/invalid command/);
    expect(h.store.getBudgetRequest(r.requestId)?.status).toBe("pending");
  } finally { h.close(); }
});

test("a configured host-side or author identity still cannot decide from its own Mesh enrollment", async () => {
  for (const [config, sender] of [[{ owner: OWNER, hosted: [OWNER] }, OWNER], [{ orchestrator: AUTHOR }, AUTHOR]] as const) {
    const h = fixture({ ...config, hosted: "hosted" in config ? [...config.hosted] : [] });
    try {
      const r = h.request();
      const body = `/work-budget refuse ${r.requestId}`;
      // Exercise store authorization directly, independent of the routing allowlist.
      expect(() => h.store.decideBudgetFromMesh(h.frame(sender, body))).toThrow(/not permitted/);
      expect(h.store.getBudgetRequest(r.requestId)?.status).toBe("pending");
    } finally { h.close(); }
  }
});
