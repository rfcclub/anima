import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../../src/memory/session-store";
import {
  COMPACTING_TURN_BUDGET,
  COMPACT_IDLE_MS,
  decideCompaction,
  keptTailStart,
  startCastleCompaction,
  waitForCastleCompactions,
} from "../../src/session/castle-compaction";
import {
  decideTalkCompaction,
  estimatePreTurnTokens,
  estimateReplyTokens,
  talkCompactThreshold,
  talkCompactionPlan,
} from "../../src/session/talk-compaction";
import type { Provider, ProviderResponse } from "../../src/providers/interface";
import { estimateTokens } from "../../src/utils/tokens";

// the talk path's automatic compaction: T = 50% of min(window, 256,000), the arithmetic rule, and one castle
// compaction per crossing with a bounded prompt.

let dir: string;
let store: SessionStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "talk-compaction-"));
  store = new SessionStore(join(dir, "sessions.db"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** `count` alternating user/assistant turns of `tokensEach` estimated tokens (4 characters per token). */
function append(sessionId: string, count: number, tokensEach = 1000, from = 0): void {
  for (let i = from; i < from + count; i++) {
    const tag = `m${i}:`;
    store.appendTurn(sessionId, i % 2 === 0 ? "user" : "assistant", tag + "x".repeat(4 * tokensEach - tag.length));
  }
}

const turnsOf = (sessionId: string) => store.getTurns(sessionId);

test("T is 50% of min(window, 256,000) and a room's own compactThreshold replaces it", () => {
  expect(talkCompactThreshold({ contextWindow: 1_050_000 })).toBe(128_000);
  expect(talkCompactThreshold({ contextWindow: 256_000 })).toBe(128_000);
  expect(talkCompactThreshold({ contextWindow: 128_000 })).toBe(64_000);
  // No window configured: W is taken as 256,000.
  expect(talkCompactThreshold({})).toBe(128_000);
  // A room may override T, including with the loader's own default value — the caller only passes an override the
  // room actually configured (`session.compactThresholdExplicit`), so 60,000 is honoured like any other number.
  expect(talkCompactThreshold({ contextWindow: 1_050_000, override: 30_000 })).toBe(30_000);
  expect(talkCompactionPlan({ turns: [], incomingMessage: "hi", override: 60_000 }).threshold).toBe(60_000);
  // Without an override the window decides, never the response cap.
  expect(talkCompactionPlan({ turns: [], incomingMessage: "hi", contextWindow: 1_050_000 }).threshold).toBe(128_000);
});

test("the arithmetic rule compacts only when the pre-turn and the predicted post-turn size both exceed T", () => {
  const session = store.createSession("jade", "ui");
  // 14 messages of 1,000 tokens: 14,000 pre-turn. T = 15,000: neither side crosses yet.
  append(session.id, 14);
  const turns = turnsOf(session.id);
  const under = decideTalkCompaction({ turns, incomingMessage: "x".repeat(4 * 500), threshold: 15_000 });
  expect(under.compact).toBe(false);

  // 16 messages of 1,000 tokens: 16,000 pre-turn, plus 500 for the message and the reply estimate of 1,000.
  append(session.id, 2, 1000, 14);
  const crossing = decideTalkCompaction({ turns: turnsOf(session.id), incomingMessage: "x".repeat(4 * 500), threshold: 15_000 });
  expect(crossing.preTurnTokens).toBe(16_000);
  expect(crossing.predictedPostTurnTokens).toBe(17_500);
  expect(crossing.compact).toBe(true);

  // The pre-turn size alone is not enough: a huge reply estimate does not save a turn under T.
  const small = decideTalkCompaction({ turns: turnsOf(session.id).slice(0, 12), incomingMessage: "now", threshold: 15_000 });
  expect(small.compact).toBe(false);
});

test("the rule does not compact when the kept tail is empty, however far over T", () => {
  const session = store.createSession("jade", "ui");
  // 11 messages of 5,000 tokens: 55,000 pre-turn against T = 7,000, so both size terms hold. The kept tail is
  // still empty — `keptTailStart` walks back from `length - 10` to a user message and clamps to the newest one,
  // and turns[1] is an assistant message — so there is nothing to fold and the rule must not fire.
  append(session.id, 11, 5_000);
  const empty = turnsOf(session.id);
  expect(keptTailStart(empty)).toBe(0);
  const held = decideTalkCompaction({ turns: empty, incomingMessage: "now", threshold: 7_000 });
  expect(held.preTurnTokens).toBe(55_000);
  expect(held.predictedPostTurnTokens).toBeGreaterThan(7_000);
  expect(held.compact).toBe(false);

  // The 12th message gives a foldable tail of 2, and the same call now fires.
  append(session.id, 1, 5_000, 11);
  const foldable = turnsOf(session.id);
  expect(keptTailStart(foldable)).toBe(2);
  expect(decideTalkCompaction({ turns: foldable, incomingMessage: "now", threshold: 7_000 }).compact).toBe(true);

  // Even past 12 messages, the guard must key on the kept tail rather than turn count:
  // 1 user turn followed by 13 assistant turns (n = 14) still has keptTailStart === 0.
  const longSession = store.createSession("jade", "ui");
  store.appendTurn(longSession.id, "user", "u:" + "x".repeat(4 * 5_000 - 2));
  for (let i = 1; i <= 13; i++) {
    const tag = `a${i}:`;
    store.appendTurn(longSession.id, "assistant", tag + "x".repeat(4 * 5_000 - tag.length));
  }
  const long = turnsOf(longSession.id);
  expect(long).toHaveLength(14);
  expect(keptTailStart(long)).toBe(0);
  const longHeld = decideTalkCompaction({ turns: long, incomingMessage: "now", threshold: 7_000 });
  expect(longHeld.preTurnTokens).toBe(70_000);
  expect(longHeld.predictedPostTurnTokens).toBeGreaterThan(7_000);
  expect(longHeld.compact).toBe(false);
});

test("the reply estimate averages the newest assistant turns and falls back to a small default", () => {
  expect(estimateReplyTokens([])).toBe(500);
  const session = store.createSession("jade", "ui");
  append(session.id, 4); // two assistant turns of 1,000 tokens
  expect(estimateReplyTokens(turnsOf(session.id))).toBe(1_000);
});

test("a growing talk session compacts once per crossing and every turn's prompt stays within budget", async () => {
  const session = store.createSession("jade", "ui");
  const T = 15_000;
  let summaries = 0;
  const provider: Provider = {
    name: "claude",
    query: async (): Promise<ProviderResponse> => {
      summaries++;
      return { message: { role: "assistant", content: `SUMMARY#${summaries}` } };
    },
  };
  const failures = new Map<string, number>();

  const compactions: number[] = [];
  for (let turn = 1; turn <= 24; turn++) {
    append(session.id, 2, 1000, (turn - 1) * 2);
    const plan = talkCompactionPlan({ turns: turnsOf(session.id), summary: store.getSummary(session.id)?.summary, incomingMessage: "now", override: T });
    expect(plan.threshold).toBe(T);
    const history = startCastleCompaction({
      store, sessionId: session.id, agent: "jade", branching: false, provider, incomingMessage: "now",
      thresholdTokens: plan.threshold, preTurnTokens: plan.preTurnTokens,
      replyEstimateTokens: plan.replyEstimateTokens, priorHistoryBudget: plan.budget,
      failures,
    });
    // The turn always sends a bounded prompt: at most T, less while a compaction runs in the background.
    expect(history.budget).toBeLessThanOrEqual(T);
    if (history.pending) {
      compactions.push(turn);
      expect(history.budget).toBe(Math.min(COMPACTING_TURN_BUDGET, T));
      await waitForCastleCompactions();
    }
  }

  // One compaction per crossing, never a second one while the same turns are unchanged: T is 15,000, each turn
  // adds 2,000 and a compaction keeps the newest 10 messages (10,000 tokens here)
  // and the stored summary plus the reply estimate count toward T, so crossings fall every third turn after the first.
  expect(compactions).toEqual([8, 11, 14, 17, 20, 23]);
  expect(summaries).toBe(compactions.length);
  // After each compaction the stored summary is kept and exactly the folded turns are gone.
  expect(store.getSummary(session.id)?.summary).toBe(`SUMMARY#${compactions.length}`);
  // The 23rd-turn compaction kept m36..m45; turn 24 appended m46 and m47.
  expect(turnsOf(session.id)).toHaveLength(12);
  expect(turnsOf(session.id)[0]!.content.startsWith("m36:")).toBe(true);

  // The next turn starts from the stored summary plus the recent tail and does not compact again.
  const next = talkCompactionPlan({ turns: turnsOf(session.id), summary: store.getSummary(session.id)?.summary, incomingMessage: "now", override: T });
  const after = startCastleCompaction({
    store, sessionId: session.id, agent: "jade", branching: false, provider, incomingMessage: "now",
    thresholdTokens: next.threshold, preTurnTokens: next.preTurnTokens,
    replyEstimateTokens: next.replyEstimateTokens, priorHistoryBudget: next.budget, failures,
  });
  expect(after).toEqual({ summary: `SUMMARY#${compactions.length}`, budget: T });
  expect(summaries).toBe(compactions.length);
});

function compareDecisions(input: {
  turns: ReturnType<typeof turnsOf>;
  summary?: string;
  incomingMessage: string;
  threshold: number;
  systemTokens?: number;
  now: number;
}) {
  const ref = decideTalkCompaction({
    turns: input.turns,
    summary: input.summary,
    incomingMessage: input.incomingMessage,
    threshold: input.threshold,
    systemTokens: input.systemTokens,
  });
  const preTurnTokens = estimatePreTurnTokens({
    turns: input.turns,
    summary: input.summary,
    systemTokens: input.systemTokens,
  });
  const replyEstimateTokens = estimateReplyTokens(input.turns);
  expect(ref.preTurnTokens).toBe(preTurnTokens);
  expect(ref.predictedPostTurnTokens).toBe(
    preTurnTokens + estimateTokens(input.incomingMessage) + replyEstimateTokens,
  );
  const prod = decideCompaction({
    turns: input.turns,
    summary: input.summary,
    incomingMessage: input.incomingMessage,
    now: input.now,
    thresholdTokens: input.threshold,
    preTurnTokens: ref.preTurnTokens,
    replyEstimateTokens,
  });
  return { ref, prod };
}

test("decideTalkCompaction and decideCompaction agree on the size rule across boundaries", () => {
  const session = store.createSession("jade", "ui");
  append(session.id, 20);
  const turns = turnsOf(session.id);
  const freshNow = Date.parse(turns.at(-1)!.ts);
  expect(keptTailStart(turns)).toBe(10);

  // pre < T && predicted < T: neither fires.
  // decideCompaction omits `sizeCrossed` when neither trigger fires, so normalize with Boolean/?? false.
  const bothUnder = compareDecisions({ turns, incomingMessage: "", threshold: 25_000, now: freshNow });
  expect(bothUnder.ref.preTurnTokens).toBe(20_000);
  expect(bothUnder.ref.predictedPostTurnTokens).toBe(21_000);
  expect(bothUnder.ref.compact).toBe(false);
  expect(bothUnder.prod.sizeCrossed).toBeUndefined();
  expect(bothUnder.prod.sizeCrossed ?? false).toBe(false);
  expect(bothUnder.prod.reason).toBeUndefined();

  // pre < T && predicted > T: still false because pre-turn size has not crossed T.
  const onlyPredictedOver = compareDecisions({ turns, incomingMessage: "", threshold: 20_500, now: freshNow });
  expect(onlyPredictedOver.ref.preTurnTokens).toBe(20_000);
  expect(onlyPredictedOver.ref.predictedPostTurnTokens).toBe(21_000);
  expect(onlyPredictedOver.ref.compact).toBe(false);
  expect(onlyPredictedOver.prod.sizeCrossed).toBeUndefined();
  expect(onlyPredictedOver.prod.sizeCrossed ?? false).toBe(false);
  expect(onlyPredictedOver.prod.reason).toBeUndefined();

  // Exact pre === T boundary: strict > means neither side compacts even though predicted > T and tail is foldable.
  const atThreshold = compareDecisions({ turns, incomingMessage: "", threshold: 20_000, now: freshNow });
  expect(atThreshold.ref.preTurnTokens).toBe(20_000);
  expect(atThreshold.ref.predictedPostTurnTokens).toBe(21_000);
  expect(atThreshold.ref.compact).toBe(false);
  expect(atThreshold.prod.sizeCrossed).toBeUndefined();
  expect(atThreshold.prod.sizeCrossed ?? false).toBe(false);
  expect(atThreshold.prod.reason).toBeUndefined();

  // pre > T via threshold just below pre-turn tokens.
  const overByThreshold = compareDecisions({ turns, incomingMessage: "", threshold: 19_999, now: freshNow });
  expect(overByThreshold.ref.preTurnTokens).toBe(20_000);
  expect(overByThreshold.ref.predictedPostTurnTokens).toBe(21_000);
  expect(overByThreshold.ref.compact).toBe(true);
  expect(overByThreshold.prod.sizeCrossed).toBe(true);
  expect(overByThreshold.prod.reason).toBe("size");

  // pre > T via systemTokens pushing pre from T (20,000) to T + 1 (20,001).
  const overBySystem = compareDecisions({
    turns,
    incomingMessage: "",
    threshold: 20_000,
    systemTokens: 1,
    now: freshNow,
  });
  expect(overBySystem.ref.preTurnTokens).toBe(20_001);
  expect(overBySystem.ref.predictedPostTurnTokens).toBe(21_001);
  expect(overBySystem.ref.compact).toBe(true);
  expect(overBySystem.prod.sizeCrossed).toBe(true);
  expect(overBySystem.prod.reason).toBe("size");

  // keptTailStart === 0 far above T: both suppress compaction.
  const emptyTailSession = store.createSession("jade", "ui");
  append(emptyTailSession.id, 11, 5_000);
  const emptyTailTurns = turnsOf(emptyTailSession.id);
  expect(keptTailStart(emptyTailTurns)).toBe(0);
  const emptyTail = compareDecisions({
    turns: emptyTailTurns,
    incomingMessage: "now",
    threshold: 7_000,
    now: Date.parse(emptyTailTurns.at(-1)!.ts),
  });
  expect(emptyTail.ref.preTurnTokens).toBe(55_000);
  expect(emptyTail.ref.predictedPostTurnTokens).toBeGreaterThan(7_000);
  expect(emptyTail.ref.compact).toBe(false);
  expect(emptyTail.prod.sizeCrossed).toBeUndefined();
  expect(emptyTail.prod.sizeCrossed ?? false).toBe(false);
  expect(emptyTail.prod.reason).toBeUndefined();

  // Multi-case sweep on a fresh clock: ref.compact always matches Boolean(prod.sizeCrossed).
  const foldableTailSession = store.createSession("jade", "ui");
  append(foldableTailSession.id, 12, 5_000);
  const foldableTailTurns = turnsOf(foldableTailSession.id);
  const cases = [
    { turns: [], incomingMessage: "", threshold: 100 },
    { turns, incomingMessage: "", threshold: 25_000 },
    { turns, incomingMessage: "x".repeat(4 * 10_000), threshold: 25_000 },
    { turns, incomingMessage: "", threshold: 20_500 },
    { turns, incomingMessage: "", threshold: 20_001 },
    { turns, incomingMessage: "", threshold: 20_000 },
    { turns, incomingMessage: "", threshold: 19_999 },
    { turns, summary: "s".repeat(4), incomingMessage: "", threshold: 20_000 },
    { turns, incomingMessage: "", threshold: 20_000, systemTokens: 1 },
    { turns: emptyTailTurns, incomingMessage: "now", threshold: 7_000 },
    { turns: foldableTailTurns, incomingMessage: "now", threshold: 7_000 },
  ];
  for (const c of cases) {
    const now = c.turns.length > 0 ? Date.parse(c.turns.at(-1)!.ts) : freshNow;
    const { ref, prod } = compareDecisions({ ...c, now });
    expect(Boolean(prod.sizeCrossed)).toBe(ref.compact);
    if (ref.compact) {
      expect(prod.sizeCrossed).toBe(true);
      expect(prod.reason).toBe("size");
    } else {
      expect(prod.sizeCrossed).toBeUndefined();
      expect(prod.reason).toBeUndefined();
    }
  }
});

test("decideCompaction triggers on idle outside decideTalkCompaction while sizeCrossed remains false", () => {
  const session = store.createSession("jade", "ui");
  append(session.id, 20);
  const turns = turnsOf(session.id);
  const now = Date.parse(turns.at(-1)!.ts) + COMPACT_IDLE_MS + 1;
  expect(keptTailStart(turns)).toBe(10);

  const { ref, prod } = compareDecisions({
    turns,
    incomingMessage: "hello",
    threshold: 64_000,
    now,
  });
  expect(ref.preTurnTokens).toBe(20_000);
  expect(ref.compact).toBe(false);
  expect(prod.sizeCrossed).toBe(false);
  expect(prod.reason).toBe("idle");
});
