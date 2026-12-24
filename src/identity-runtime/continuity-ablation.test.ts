import { describe, expect, test } from "bun:test";
import {
  approxTokens,
  armModelKey,
  buildAblationArm,
  checkDelegation,
  distinctness,
  negativeControlName,
  proposeProjection,
  type ProjectionSegment,
} from "./continuity-ablation";

const seg = (id: string, cls: ProjectionSegment["cls"], text = id): ProjectionSegment => ({
  id,
  cls,
  text,
  provenance: `fixture/${id}`,
});
const segments = [
  seg("a", "identity-anchor"),
  seg("m", "memory"),
  seg("r", "transient-role"),
  seg("s", "scaffolding"),
  seg("p", "authority"),
];

describe("buildAblationArm", () => {
  test("full keeps everything and copies the input", () => {
    const out = buildAblationArm(segments, "full");
    expect(out.map((s) => s.id)).toEqual(["a", "m", "r", "s", "p"]);
    expect(out[0]).not.toBe(segments[0]);
  });
  test("no-scaffolding drops only scaffolding", () => {
    expect(buildAblationArm(segments, "no-scaffolding").map((s) => s.id)).toEqual(["a", "m", "r", "p"]);
  });
  test("core-plus-retrieval keeps anchors and authority, with provenance", () => {
    const out = buildAblationArm(segments, "core-plus-retrieval");
    expect(out.map((s) => s.id)).toEqual(["a", "p"]);
    expect(out[0].provenance).toBe("fixture/a");
  });
  test("token estimate shrinks with the arm", () => {
    const big = [seg("a", "identity-anchor", "x".repeat(40)), seg("s", "scaffolding", "y".repeat(40))];
    expect(approxTokens(buildAblationArm(big, "no-scaffolding"))).toBeLessThan(approxTokens(big));
  });
});

describe("negative control and keys", () => {
  test("must be synthetic and not a roster name", () => {
    expect(negativeControlName("synthetic-blank", ["a1"])).toBe("synthetic-blank");
    expect(() => negativeControlName("a1", ["a1"])).toThrow();
    expect(() => negativeControlName("synthetic-x", ["Synthetic-x"])).toThrow();
  });
  test("armModelKey separates model, harness and arm", () => {
    expect(armModelKey("m1", "h1", "full")).toBe("m1|h1|full");
  });
});

describe("distinctness", () => {
  const facts = { a1: ["blue door", "tea"], a2: ["red door", "coffee"] };
  test("own facts raise the score, other agent's facts lower it", () => {
    expect(distinctness("a1", facts, "blue door and tea")).toBe(1);
    expect(distinctness("a1", facts, "blue door and coffee")).toBeCloseTo(0);
    expect(distinctness("a1", facts, "red door and coffee")).toBe(-1);
  });
  test("null without facts", () => {
    expect(distinctness("zz", facts, "anything")).toBeNull();
  });
});

describe("checkDelegation", () => {
  test("ephemeral worker holding a roster lease is refused", () => {
    expect(checkDelegation({ ephemeral: true, leaseAgent: "a1" }, roster).ok).toBe(false);
  });
  const roster = ["a1", "a2"];
  test("ephemeral worker cannot claim a roster agent or private memory", () => {
    expect(checkDelegation({ ephemeral: true, claimedAgent: "a1" }, roster).ok).toBe(false);
    expect(checkDelegation({ ephemeral: true, memoryScope: "agent:a1" }, roster).ok).toBe(false);
    expect(checkDelegation({ ephemeral: true, memoryScope: "task" }, roster).ok).toBe(true);
  });
  test("permanent identity fails closed on missing or mismatched lease", () => {
    expect(checkDelegation({ ephemeral: false, claimedAgent: "a1" }, roster).ok).toBe(false);
    expect(checkDelegation({ ephemeral: false, claimedAgent: "a1", leaseAgent: "a2" }, roster).ok).toBe(false);
    expect(checkDelegation({ ephemeral: false, claimedAgent: "a1", leaseAgent: "a1" }, roster).ok).toBe(true);
    expect(
      checkDelegation({ ephemeral: false, claimedAgent: "a1", leaseAgent: "a1", memoryScope: "agent:a2" }, roster).ok,
    ).toBe(false);
    expect(
      checkDelegation({ ephemeral: false, claimedAgent: "a1", leaseAgent: "a1", memoryScope: "agent:a1" }, roster).ok,
    ).toBe(true);
    expect(checkDelegation({ ephemeral: false, claimedAgent: "zz", leaseAgent: "zz" }, roster).ok).toBe(false);
  });
});

describe("proposeProjection", () => {
  const full = { arm: "full" as const, continuity: 0.9, distinctness: 0.8, authorizationPassed: true, tokens: 1000 };
  const small = { ...full, arm: "core-plus-retrieval" as const, tokens: 400 };
  test("proposes only when equal and cheaper", () => {
    expect(proposeProjection(full, small).propose).toBe(true);
  });
  test("keeps full when authorization, continuity or distinctness fails", () => {
    expect(proposeProjection(full, { ...small, authorizationPassed: false }).propose).toBe(false);
    expect(proposeProjection(full, { ...small, continuity: 0.7 }).propose).toBe(false);
    expect(proposeProjection(full, { ...small, distinctness: 0.5 }).propose).toBe(false);
  });
  test("no saving means no proposal", () => {
    expect(proposeProjection(full, { ...small, tokens: 1000 }).propose).toBe(false);
  });
});
