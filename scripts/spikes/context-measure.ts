/**
 * Throwaway measurement prototype for the context-management spike (rfcclub/anima#766).
 * Synthetic data only. It calls the real size rules and stores; it changes nothing in production code.
 *
 *   bun scripts/spikes/context-measure.ts
 */
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersistentThreadStore } from "../../src/memory/thread-store";
import { BunContextEngineImpl } from "../../src/memory/context-store";
import { assembleTurnMessages } from "../../src/agents/turn-prompt-assembler";
import { decideCompaction, keptTailStart } from "../../src/session/castle-compaction";
import { talkCompactThreshold } from "../../src/session/talk-compaction";
import { estimateTokens } from "../../src/utils/tokens";
import type { TurnRecord } from "../../src/memory/session-store";

const words = (n: number, seed: number): string => {
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push(`w${(seed * 31 + i * 17) % 997}`);
  return out.join(" ");
};
const charsForTokens = (tokens: number, seed: number): string => words(Math.ceil((tokens * 4) / 4.2), seed).slice(0, tokens * 4);

function turn(id: number, role: "user" | "assistant", tokens: number): TurnRecord {
  return { id, sessionId: "s", role, content: charsForTokens(tokens, id), ts: new Date(1_800_000_000_000 + id * 60_000).toISOString() };
}

// ---------------------------------------------------------------------------
// M1. Talk path: prompt size by section over a long session.
// Section sizes are fixed synthetic constants (see the report); history is real code.
// ---------------------------------------------------------------------------
function measureTalk(): void {
  const SYSTEM = 6_000;
  const SKILLS = 1_500;
  const SUBSTRATE = 2_000;
  const MEMORY = 2_048;
  const USER_TOK = 80;
  const REPLY_TOK = 600;
  const SUMMARY_TOK = 4_000;
  const T = talkCompactThreshold({});
  let turns: TurnRecord[] = [];
  let summary: string | undefined;
  let id = 0;
  let compactions = 0;
  console.log(`\n== M1 talk path (T=${T}, system ${SYSTEM}+skills ${SKILLS}+substrate ${SUBSTRATE}+memory ${MEMORY})`);
  console.log("turn | history_sent | summary | fixed | prompt_total | event");
  for (let n = 1; n <= 700; n++) {
    const incoming = charsForTokens(USER_TOK, 7_000 + n);
    const systemTokens = SYSTEM + SKILLS + SUBSTRATE + MEMORY;
    const pre = estimateTokens(summary ?? "") + turns.reduce((s, t) => s + estimateTokens(t.content), 0) + systemTokens;
    const decision = decideCompaction({
      turns, summary, incomingMessage: incoming, now: Date.parse(turns.at(-1)?.ts ?? "2027-01-01") + 1000,
      thresholdTokens: T, replyEstimateTokens: turns.length ? REPLY_TOK : 500, preTurnTokens: pre,
    });
    let event = "";
    if (decision.reason === "size") {
      const cut = keptTailStart(turns);
      turns = turns.slice(cut);
      summary = charsForTokens(SUMMARY_TOK, 90_000 + n);
      compactions++;
      event = `compact(size) -> kept ${turns.length} msgs`;
    }
    const prior = turns.map((t) => ({ role: t.role, content: t.content }));
    const messages = assembleTurnMessages(
      { agent: { name: "a" }, message: incoming, priorMessages: prior, priorSummary: summary, priorHistoryTokenBudget: T } as never,
      () => {},
    );
    const historyTokens = messages.reduce((s, m) => s + estimateTokens(typeof m.content === "string" ? m.content : ""), 0);
    const total = historyTokens + systemTokens;
    turns.push(turn(++id, "user", USER_TOK), turn(++id, "assistant", REPLY_TOK));
    if (n % 50 === 0 || event || n === 1) {
      console.log(`${n} | ${historyTokens} | ${estimateTokens(summary ?? "")} | ${systemTokens} | ${total} | ${event}`);
    }
  }
  console.log(`compactions in 700 turns: ${compactions}`);
}

// ---------------------------------------------------------------------------
// M2. Work loop: input tokens per iteration and the cumulative bill.
// ---------------------------------------------------------------------------
function measureWork(): void {
  const SYSTEM = 9_000;
  const GOAL = 1_500;
  const ASSISTANT = 400;
  const RESULT_CAP_TOK = 8_000 / 4;
  console.log("\n== M2 work loop (fresh session per run; 5 iterations by default, 10 loop default)");
  for (const [label, resultTok] of [["small results (500 tok)", 500], ["capped results (2000 tok)", RESULT_CAP_TOK]] as const) {
    for (const iterations of [5, 10, 30, 60]) {
      let cumulative = 0;
      let cumulativeCleared = 0;
      let last = 0;
      for (let i = 1; i <= iterations; i++) {
        const history = (i - 1) * (ASSISTANT + resultTok);
        last = SYSTEM + GOAL + history;
        cumulative += last;
        // Hypothetical: results older than the newest 3 iterations replaced by a 40-token stub.
        const kept = Math.min(i - 1, 3);
        const old = Math.max(0, i - 1 - kept);
        cumulativeCleared += SYSTEM + GOAL + kept * (ASSISTANT + resultTok) + old * (ASSISTANT + 40);
      }
      const saved = Math.round((1 - cumulativeCleared / cumulative) * 100);
      console.log(`${label} | iterations=${iterations} | last prompt=${last} | cumulative input=${cumulative} | with clearing=${cumulativeCleared} | saved=${saved}%`);
    }
  }
  const maxTokens = 200_000;
  console.log(`work SessionManager soft threshold = ${0.7 * maxTokens} tokens (chars/4); compaction needs ~${Math.ceil((0.7 * maxTokens) / (400 + 2000))} capped iterations`);
}

// ---------------------------------------------------------------------------
// M3. Channel thread store: what survives repeated extractive compaction.
// ---------------------------------------------------------------------------
function measureChannel(): void {
  console.log("\n== M3 channel thread store (cap 50 messages, extractive summary of oldest half)");
  const db = new Database(":memory:");
  const store = new PersistentThreadStore(db);
  const FACT = "Decision: the release train ships on Thursdays and the freeze starts Wednesday noon.";
  store.add("c", "a", "user", `Planning call.\n${FACT}\nPlease keep that in mind.`);
  store.add("c", "a", "assistant", "Noted.");
  store.add("c", "a", "user", "We agreed the audit log retention is 90 days.");
  const checkpoints = [60, 80, 120, 200, 400];
  for (let i = 1; i <= 400; i++) {
    store.add("c", "a", i % 2 ? "user" : "assistant", `Message ${i} about topic ${i % 9}.\nSome detail line ${words(12, i)}.`);
    if (checkpoints.includes(i)) {
      const thread = store.getThread("c", "a");
      const text = thread.map((m) => m.content).join("\n");
      const tokens = thread.reduce((s, m) => s + estimateTokens(m.content), 0);
      console.log(`after ${i} adds: messages=${thread.length}, tokens=${tokens}, fact kept=${text.includes("Thursdays")}, worded-with-agreed kept=${text.includes("90 days")}, summary rows=${thread.filter((m) => m.content.startsWith("[Previous conversation summary]")).length}`);
    }
  }
  db.close();
}

// ---------------------------------------------------------------------------
// M4. DAG context engine: does anything it holds reach a prompt?
// ---------------------------------------------------------------------------
async function measureDag(): Promise<void> {
  console.log("\n== M4 DAG context engine round trip (as session.ts ingests and turn-prompt-assembler assembles)");
  const dir = mkdtempSync(join(tmpdir(), "ctx-spike-"));
  const engine = new BunContextEngineImpl(join(dir, "ctx.db"));
  try {
    await engine.initialize("spike", "anima");
    for (let i = 0; i < 300; i++) {
      await engine.ingest({
        conversationId: "ui:spike:s1",
        message: {
          id: `m${i}`, conversation_id: "ui:spike:s1", seq: i, role: i % 2 ? "assistant" : "user",
          content: charsForTokens(300, i), created_at: new Date().toISOString(), token_count: 300,
        },
      });
    }
    const positional = engine.assemble("ui:spike:s1", "what did we decide?", 200_000);
    console.log(`positional assemble: messages=${positional.messages.length}, estimatedTokens=${positional.estimatedTokens}, systemPromptAddition=${JSON.stringify(positional.systemPromptAddition)}`);
    try {
      const asObject = (engine as unknown as { assemble(o: unknown): { estimatedTokens: number; systemPromptAddition?: string } })
        .assemble({ conversationId: "ui:spike:s1", prompt: "what did we decide?", tokenBudget: 200_000 });
      console.log(`object-form assemble (what production calls): estimatedTokens=${asObject.estimatedTokens}, systemPromptAddition=${JSON.stringify(asObject.systemPromptAddition)}`);
    } catch (error) {
      console.log(`object-form assemble throws: ${String(error).slice(0, 120)}`);
    }
    const rows = engine.getDb().query("SELECT COUNT(*) c FROM messages").get() as { c: number };
    const summaries = engine.getDb().query("SELECT COUNT(*) c FROM summaries").get() as { c: number };
    console.log(`stored messages=${rows.c}, summaries=${summaries.c}`);
  } finally {
    engine.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
}

measureTalk();
measureWork();
measureChannel();
await measureDag();
