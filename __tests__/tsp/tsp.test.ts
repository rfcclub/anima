import { describe, expect, test } from "bun:test";
import { PROFILE_DIGEST, profileDigest } from "../../src/tsp/profile";
import { buildBlockedWorkPanel, summarizeBlocked } from "../../src/tsp/panel";
import { validatePanel } from "../../src/tsp/validate";
import { acknowledgeRender, authorizeOpenSession, type HostState } from "../../src/tsp/interact";
import { chooseVisible, panelFrame, tspEnabled } from "../../src/tsp/consumer";
import { sseFromGenerator } from "../../src/ui/utils/sse";
import { blockedWorkFixture as fx } from "../../src/tsp/fixtures/blocked-work";

const panel = () => buildBlockedWorkPanel(fx);
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));
const ctx = { currentRevision: 3 };

const host = (over: Partial<HostState> = {}): HostState => ({
  currentSessionId: "sess-1",
  currentRevision: 3,
  grants: new Set(["open_session"]),
  resolveSession: (agent, id) => (agent === "agent-a" && id.startsWith("sess-w") ? `/talk/${id}` : null),
  ...over,
});

describe("profile", () => {
  test("pinned digest matches", () => expect(profileDigest()).toBe(PROFILE_DIGEST));
});

describe("generation", () => {
  test("panel and text come from the same authorized items", () => {
    const p = panel();
    expect(p.fallbackText).toBe(summarizeBlocked(fx));
    expect(p.fallbackText).toContain("Migrate config loader");
    expect(JSON.stringify(p) + p.fallbackText).not.toContain("Secret other-agent");
    expect(validatePanel(p, ctx).ok).toBe(true);
  });

  test("matches reconciled flat form (id -> kind, parent)", () => {
    const flat: Record<string, string> = {};
    const walk = (n: any, parent: string) => {
      flat[n.id] = `${n.kind}<${parent}`;
      for (const c of n.children ?? []) walk(c, n.id);
    };
    walk(panel().root, "");
    expect(flat).toEqual({
      blocked: "card<",
      "blocked.list": "list<blocked",
      "item.0": "row<blocked.list",
      "item.0.text": "text<item.0",
      "item.0.open": "button<item.0",
      "item.1": "row<blocked.list",
      "item.1.text": "text<item.1",
      "item.1.open": "button<item.1",
    });
  });
});

describe("validation", () => {
  const reason = (v: any, c = ctx) => {
    const r = validatePanel(v, c);
    return r.ok ? "ok" : r.reason;
  };
  test("malformed", () => {
    expect(reason(null)).toBe("malformed");
    expect(reason("x")).toBe("malformed");
    const p = clone(panel());
    p.root.children![0].id = "blocked";
    expect(reason(p)).toBe("malformed");
    const q: any = clone(panel());
    q.root.props.title = { x: 1 };
    expect(reason(q)).toBe("malformed");
  });
  test("oversized", () => {
    const p = clone(panel());
    p.root.props.title = "x".repeat(9000);
    expect(reason(p)).toBe("oversized");
    const q = clone(panel());
    q.root.children = Array.from({ length: 70 }, (_, i) => ({ id: `n${i}`, kind: "text", props: { text: "a" } })) as any;
    expect(reason(q)).toBe("oversized");
  });
  test("stale", () => expect(reason(panel(), { currentRevision: 4 })).toBe("stale"));
  test("unsupported", () => {
    const p: any = clone(panel());
    p.profile = "tsp/v2";
    expect(reason(p)).toBe("unsupported");
    const k: any = clone(panel());
    k.root.kind = "script";
    expect(reason(k)).toBe("unsupported");
    const a: any = clone(panel());
    a.root.children[0].children[0].children[1].props.action = "run_code";
    expect(reason(a)).toBe("unsupported");
    const pr: any = clone(panel());
    pr.root.props.onclick = "alert(1)";
    expect(reason(pr)).toBe("unsupported");
  });
});

describe("interaction", () => {
  const open = "item.0.open";
  test("open session resolves through the host", () => {
    expect(authorizeOpenSession(panel(), open, host())).toEqual({ ok: true, navigate: "/talk/sess-w1" });
  });
  test("checks session, revision, grant and target", () => {
    expect(authorizeOpenSession(panel(), open, host({ currentSessionId: "other" }))).toEqual({ ok: false, reason: "session" });
    expect(authorizeOpenSession(panel(), open, host({ currentRevision: 4 }))).toEqual({ ok: false, reason: "revision" });
    expect(authorizeOpenSession(panel(), open, host({ grants: new Set() }))).toEqual({ ok: false, reason: "grant" });
    expect(authorizeOpenSession(panel(), "item.0.text", host())).toEqual({ ok: false, reason: "target" });
    expect(authorizeOpenSession(panel(), open, host({ resolveSession: () => null }))).toEqual({ ok: false, reason: "target" });
  });
  test("render ack grants nothing", () => {
    expect(acknowledgeRender(panel())).toEqual({ acknowledged: true });
    expect(authorizeOpenSession(panel(), open, host({ grants: new Set() })).ok).toBe(false);
  });
});

describe("capable and legacy consumers", () => {
  async function stream(withPanel: boolean) {
    const gen = (async function* () {
      yield { type: "text" as const, content: panel().fallbackText };
    })();
    const res = new Response(sseFromGenerator(gen, undefined, withPanel ? panel() : undefined));
    return res.text();
  }

  test("off by default: no panel frame", async () => {
    delete process.env.ANIMA_TSP_PANELS;
    expect(tspEnabled()).toBe(false);
    expect(await stream(true)).not.toContain("tsp_panel");
  });

  test("on: legacy keeps the text, capable shows the panel once", async () => {
    process.env.ANIMA_TSP_PANELS = "1";
    try {
      const body = await stream(true);
      expect(body).toContain(JSON.stringify(panel().fallbackText));
      expect(body).toContain(panelFrame(panel()));
      // legacy parse: only strings and tool_use/error are acted on; the panel frame is ignored
      const texts: string[] = [];
      let frame: unknown;
      for (const chunk of body.split("\n\n")) {
        if (!chunk.startsWith("data: ") || chunk === "data: [DONE]") continue;
        const parsed = JSON.parse(chunk.slice(6));
        if (typeof parsed === "string") texts.push(parsed);
        else if (parsed?.type === "tsp_panel") frame = parsed.panel;
      }
      const text = texts.join("");
      const legacy = chooseVisible(text, frame, false, 3);
      expect(legacy).toEqual({ mode: "text", text });
      const capable = chooseVisible(text, frame, true, 3);
      expect(capable.mode).toBe("panel");
      // invalid or stale panel: one visible fallback, the text
      expect(chooseVisible(text, frame, true, 9)).toEqual({ mode: "text", text });
      expect(chooseVisible(text, { bad: 1 }, true, 3)).toEqual({ mode: "text", text });
    } finally {
      delete process.env.ANIMA_TSP_PANELS;
    }
  });
});
