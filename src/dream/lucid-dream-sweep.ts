import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { LucidDream, reflectionConclusion } from "./lucid-dream";
import { extractInboxFromMemory, writeInbox, type InboxProposal } from "./inbox";
import { runReflectionTurn } from "./reflection-turn";
import type { Provider } from "../providers/interface";
import type { AgentMemoryStore } from "../memory/contract";
import { ProposalInbox, defaultProposalInboxDbPath, type Proposal } from "../memory/proposal-inbox";
import { retainConclusion, type RetainConclusionOptions, type RetainConclusionResult } from "../memory/hindsight-retain";

export interface LucidDreamSweepState {
  startedAt: string;
  completedAgents: string[];
  currentAgent: string;
  /** Agents whose reflection failed in this run; the run moves on and they are retried by the next run. */
  failedAgents?: string[];
  /** Consecutive failing runs per agent as of the previous run (carried so the next streak can be computed). */
  previousStreak?: Record<string, number>;
}

/**
 * An unfinished run older than this is dropped instead of resumed. It must be clearly shorter than the sweep
 * schedule period: the next scheduled slot fires about three days after an interrupted run, and that slot must always
 * start fresh and retry every agent, not resume or skip depending on a few minutes of timer jitter. Resuming is only
 * meant for a prompt manual re-run on the same day.
 */
const STALE_RUN_MS = 2 * 24 * 3600 * 1000;
/** Warn when an agent has failed to reflect this many runs in a row. */
const STREAK_WARN_AT = 2;

export interface LucidDreamSweepOptions {
  roomsDir: string;
  resolveProvider: (roomDir: string) => Promise<Provider>;
  /** Optional — when provided, each agent's memory store is distilled into
   *  its staging/INBOX.md and the agent's judged reflection turn runs, storing
   *  only the run's audit note back into memory. Omitting it keeps the sweep
   *  file-only, same as before this was added. */
  resolveMemoryStore?: (roomDir: string) => Promise<AgentMemoryStore | undefined>;
  /** Where reflection turns keep pre-change copies. Defaults to
   *  `<ANIMA_HOME>/reflection-backups`, i.e. outside `roomsDir`, so the sweep
   *  never finds a backup directory among the agent rooms it scans. */
  backupRoot?: string;
  /** Optional — the agent's own Hindsight bank, read per agent. It is only ever the bank the room
   *  consented to outbound retaining to (`memory.hindsightRetain: true` with her exact
   *  `anima-<agent>` bank). Absent or undefined keeps the reflection out of Hindsight: no network
   *  call is made at all, so a recall-only room behaves exactly as before. */
  resolveHindsightBank?: (roomDir: string) => Promise<string | undefined>;
  /** Where the retain sends the conclusion and how it reports it; read per call, never logged. */
  hindsight?: {
    configPath?: string;
    timeoutMs?: number;
    fetchFn?: typeof fetch;
    log?: RetainConclusionOptions["log"];
  };
  /** Overridable for tests. */
  retainConclusionFn?: typeof retainConclusion;
  /** Optional hook to read pending untrusted proposals (remote consolidation & Hindsight curation). */
  openProposalInbox?: (agent: string) => ProposalInbox | undefined;
  prompt: string;
}

function toInboxProposal(proposal: Proposal): InboxProposal {
  return {
    claim: proposal.claim,
    tags: [
      proposal.provenance.kind,
      ...(proposal.provenance.conflictsWith ? ["contradicts-existing-neuron"] : []),
    ],
    sources: [proposal.proposalId],
    ...(proposal.provenance.evidence ? { supporting: [proposal.provenance.evidence] } : {}),
    evidenceCount: 1,
    confidence: proposal.provenance.confidence ?? 0.5,
  };
}

/**
 * Lucid Dream Sweep — scheduled cron that runs LucidDream for every agent,
 * sequentially. Mirrors DeepDream's iteration/crash-recovery pattern
 * (listAgents by config.yaml, `.{name}-state.json` in rooms/staging/,
 * stop-and-resume on per-agent failure) so the two crons behave the same
 * way operationally.
 *
 * This enforces WHEN a reflection happens (discipline: the agent doesn't
 * have to remember to trigger it herself) without deciding WHAT she keeps:
 * the sweep only extracts proposals into staging/INBOX.md, and the agent's
 * own judged turn is what edits her substrate. Without a memory store there
 * is nothing to extract, so the legacy free reflection (LucidDream writing to
 * staging/dreams/) still runs.
 */
export class LucidDreamSweep {
  async run(options: LucidDreamSweepOptions): Promise<void> {
    const { roomsDir, resolveProvider, resolveMemoryStore, backupRoot, prompt } = options;
    try {
      const stagingDir = join(roomsDir, "staging");
      await mkdir(stagingDir, { recursive: true });
      const statePath = join(stagingDir, ".lucid-sweep-state.json");

      const previousStreak = await this.loadStreak(statePath);
      let state = await this.loadState(statePath);
      const agents = await this.listAgents(roomsDir);

      if (!state) {
        state = {
          startedAt: new Date().toISOString(),
          completedAgents: [],
          currentAgent: agents[0] || "",
          failedAgents: [],
          previousStreak,
        };
      }
      state.failedAgents ??= [];

      const completedSet = new Set([...state.completedAgents, ...state.failedAgents]);
      const lucidDream = new LucidDream();

      for (const agent of agents) {
        if (completedSet.has(agent)) continue;
        state.currentAgent = agent;
        await this.checkpoint(statePath, state, agent);

        let reflected = false;
        try {
          const roomDir = join(roomsDir, agent);
          const provider = await resolveProvider(roomDir);
          const memoryStore = await resolveMemoryStore?.(roomDir);
          /** The reflection's own conclusion; "" when it stated none. */
          let conclusion = "";
          // Extraction, then reflection: the memory store is distilled into
          // staging/INBOX.md and only the agent's own judged turn writes its
          // substrate. With nothing to judge the turn is not started at all:
          // the memory store keeps the audit note, never a whole response.
          // Without a store there is nothing to extract, so the legacy free
          // reflection still runs.
          if (memoryStore) {
            const memoryProposals = await extractInboxFromMemory(roomDir, agent, memoryStore);
            const inboxPath = defaultProposalInboxDbPath(agent);
            const proposalInbox = options.openProposalInbox
              ? options.openProposalInbox(agent)
              : existsSync(inboxPath) ? new ProposalInbox(inboxPath) : undefined;
            let pendingProposals: Proposal[] = [];
            try {
              pendingProposals = proposalInbox ? proposalInbox.list(agent, "pending") : [];
              const combinedProposals = [
                ...memoryProposals,
                ...pendingProposals.map(toInboxProposal),
              ];
              if (pendingProposals.length > 0) {
                await writeInbox(roomDir, agent, combinedProposals);
              }
              if (combinedProposals.length > 0) {
                const outcome = await runReflectionTurn({ roomDir, agentName: agent, provider, memoryStore, backupRoot });
                if (outcome.error) throw new Error(outcome.error);
                if (proposalInbox && pendingProposals.length > 0) {
                  // Only what the agent explicitly judged is retired; omitted and deferred rows stay pending.
                  const terminal = new Map<string, "keep" | "revise" | "reject">();
                  for (const [id, disposition] of outcome.dispositions) {
                    if (disposition !== "defer") terminal.set(id, disposition);
                  }
                  proposalInbox.recordDispositions(agent, terminal);
                }
                // The judged turn ends with the same `## Conclusion` the free reflection asks for:
                // that section — never the note as a whole — is what may leave the process.
                conclusion = reflectionConclusion(outcome.note);
              }
            } finally {
              proposalInbox?.close();
            }
            reflected = true;
          } else {
            const result = await lucidDream.run({ roomDir, roomsDir, agentName: agent, userPrompt: prompt, provider });
            conclusion = result.conclusion;
            reflected = true;
          }
          // The agent's conclusion, not the transcript, goes into her own bank. Only a finished
          // reflection that actually stated a conclusion is retained, and a retain failure can
          // never change the reflection outcome (rfcclub/anima#664).
          await this.retainReflection(options, agent, conclusion);
        } catch (err) {
          console.error(
            JSON.stringify({
              level: "error",
              ts: new Date().toISOString(),
              msg: "lucid dream sweep failed for agent",
              agent,
              error: String(err),
            }),
          );
        }
        // One failing agent must not block the rest of the colony (a single provider error used to stall the
        // sweep for weeks): record the outcome and move on; the next weekly run retries failed agents.
        (reflected ? state.completedAgents : state.failedAgents).push(agent);
        // A checkpoint write error is not a reflection outcome: it is reported on its own and never turns a
        // finished reflection into a second (failed) record for the same agent.
        await this.checkpoint(statePath, state, agent);
      }

      // Judge completion against the CURRENT roster: a persisted outcome for an agent that has since been removed must
      // neither block finalization nor appear in the failure summary.
      const outcomes = new Set([...state.completedAgents, ...state.failedAgents]);
      const failedNow = state.failedAgents.filter((a) => agents.includes(a));
      if (agents.length > 0 && agents.every((a) => outcomes.has(a))) {
        const failureStreak: Record<string, number> = {};
        for (const agent of failedNow) {
          failureStreak[agent] = (state.previousStreak?.[agent] ?? 0) + 1;
          if (failureStreak[agent] >= STREAK_WARN_AT) {
            console.error(
              JSON.stringify({
                level: "warn",
                ts: new Date().toISOString(),
                msg: "lucid dream sweep: agent has not reflected for consecutive runs",
                agent,
                runs: failureStreak[agent],
              }),
            );
          }
        }
        await writeFile(
          statePath,
          JSON.stringify(
            { completed: true, completedAt: new Date().toISOString(), failedAgents: failedNow, failureStreak },
            null,
            2,
          ),
          "utf-8",
        );
      }
    } catch (err) {
      console.error(
        JSON.stringify({
          level: "error",
          ts: new Date().toISOString(),
          msg: "lucid dream sweep run failed",
          error: String(err),
        }),
      );
    }
  }

  /**
   * Retain one reflection conclusion to the agent's own Hindsight bank (rfcclub/anima#664).
   *
   * Opt-in per agent: without a configured bank nothing is called, so no network call is made and a
   * room that has not opted in behaves exactly as before. `retainConclusion` never throws and refuses
   * a bank that belongs to another agent or to a repository, so an outage or a misconfigured room
   * cannot fail the sweep and cannot move one agent's learning into someone else's bank.
   *
   * Only the reflection's own conclusion is eligible. A reflection that stated none fails closed
   * here — the raw answer may echo private context, so it is never sent instead.
   */
  private async retainReflection(
    options: LucidDreamSweepOptions,
    agent: string,
    conclusion: string,
  ): Promise<RetainConclusionResult | undefined> {
    let bank: string | undefined;
    try {
      bank = await options.resolveHindsightBank?.(join(options.roomsDir, agent));
    } catch (err) {
      console.error(
        JSON.stringify({
          level: "warn",
          ts: new Date().toISOString(),
          msg: "lucid dream sweep: hindsight bank could not be resolved",
          agent,
          error: String(err),
        }),
      );
      return undefined;
    }
    if (!bank) return undefined;
    // Fail closed on a reflection that stated no conclusion: an empty conclusion is not a
    // conclusion, and the raw answer (which may echo private context) is never a substitute.
    if (conclusion.trim() === "") return undefined;
    return (options.retainConclusionFn ?? retainConclusion)({
      agent,
      bank,
      content: conclusion,
      context: "lucid dream reflection",
      tags: ["lucid-dream"],
      ...options.hindsight,
    });
  }

  /**
   * Persist progress. A write error here is a checkpoint problem, reported on its own: it must never abort the sweep
   * or be mistaken for a reflection outcome (the in-memory state still carries the run to its end).
   */
  private async checkpoint(statePath: string, state: LucidDreamSweepState, agent: string): Promise<void> {
    try {
      await this.saveState(statePath, state);
    } catch (err) {
      console.error(
        JSON.stringify({
          level: "error",
          ts: new Date().toISOString(),
          msg: "lucid dream sweep checkpoint write failed",
          agent,
          error: String(err),
        }),
      );
    }
  }

  /** List agent directories that contain a config.yaml file. */
  private async listAgents(roomsDir: string): Promise<string[]> {
    let entries: string[];
    try {
      entries = await readdir(roomsDir);
    } catch {
      return [];
    }

    const agents: string[] = [];
    for (const name of entries) {
      if (name.startsWith(".") || name.startsWith("_")) continue;
      const configPath = join(roomsDir, name, "config.yaml");
      if (existsSync(configPath)) agents.push(name);
    }
    return agents.sort();
  }

  private async loadState(statePath: string): Promise<LucidDreamSweepState | null> {
    try {
      if (!existsSync(statePath)) return null;
      const parsed = JSON.parse(await readFile(statePath, "utf-8"));
      if (parsed.completed) return null; // previous run completed — start fresh
      if (
        typeof parsed.startedAt !== "string" ||
        !Array.isArray(parsed.completedAgents)
      ) {
        return null;
      }
      // An unparseable or future start time (hand-edited state, clock stepped back) is as unusable as a stale one.
      const startedMs = Date.parse(parsed.startedAt);
      if (!Number.isFinite(startedMs) || startedMs > Date.now() || Date.now() - startedMs > STALE_RUN_MS) return null;
      return parsed as LucidDreamSweepState;
    } catch {
      return null; // corrupt or unreadable — start fresh
    }
  }

  /** Consecutive failing runs per agent recorded by the previous run (empty when unknown or unreadable). */
  private async loadStreak(statePath: string): Promise<Record<string, number>> {
    try {
      if (!existsSync(statePath)) return {};
      const parsed = JSON.parse(await readFile(statePath, "utf-8"));
      const raw = parsed.completed ? parsed.failureStreak : parsed.previousStreak;
      return raw && typeof raw === "object" ? (raw as Record<string, number>) : {};
    } catch {
      return {};
    }
  }

  private async saveState(statePath: string, state: LucidDreamSweepState): Promise<void> {
    await mkdir(dirname(statePath), { recursive: true });
    await writeFile(statePath, JSON.stringify(state, null, 2), "utf-8");
  }
}
