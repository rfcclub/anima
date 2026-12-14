import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { LeaseLostError, MeshJobsClient, MeshJobsHttpError, MeshJobsOfflineError } from "../../src/mesh-jobs/client";

const CAP = "cap-SECRET-abcdef";
const CLAIM = { id: "11111111-1111-4111-8111-111111111111", jobId: "22222222-2222-4222-8222-222222222222", worker: "jade@anima", state: "active", leaseExpiresAt: 1, evidenceRef: null };

// A fake gateway that follows the slice-1 status codes. Each test sets `next` per path.
let server: ReturnType<typeof Bun.serve>;
let seen: Array<{ method: string; path: string; auth: string | null; body: string }>;
let next: Record<string, () => Response>;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const path = new URL(req.url).pathname;
      seen.push({ method: req.method, path, auth: req.headers.get("authorization"), body: await req.text() });
      return next[path]?.() ?? new Response(null, { status: 404 });
    },
  });
});
afterAll(() => server.stop(true));
beforeEach(() => { seen = []; next = {}; });

function client(): MeshJobsClient {
  return new MeshJobsClient(`http://127.0.0.1:${server.port}`, () => CAP);
}

describe("MeshJobsClient", () => {
  test("pending sends the bearer and returns the count", async () => {
    next["/jobs/pending"] = () => Response.json({ count: 2 });
    expect(await client().pending()).toBe(2);
    expect(seen[0]).toMatchObject({ method: "GET", path: "/jobs/pending", auth: `Bearer ${CAP}` });
  });

  test("claim returns the claim on 200 and null on 204", async () => {
    next["/jobs/claim"] = () => Response.json(CLAIM);
    expect(await client().claim()).toEqual(CLAIM as never);
    next["/jobs/claim"] = () => new Response(null, { status: 204 });
    expect(await client().claim()).toBeNull();
    expect(seen.map((r) => r.method)).toEqual(["POST", "POST"]);
  });

  test("getJob reads /jobs/:id", async () => {
    next[`/jobs/${CLAIM.jobId}`] = () => Response.json({ id: CLAIM.jobId, type: "review" });
    expect((await client().getJob(CLAIM.jobId)).type).toBe("review");
  });

  test("heartbeat on 409 throws LeaseLostError", async () => {
    next[`/jobs/claims/${CLAIM.id}/heartbeat`] = () => new Response("lease-lost: claim is lost", { status: 409 });
    await expect(client().heartbeat(CLAIM.id)).rejects.toBeInstanceOf(LeaseLostError);
  });

  test("report posts JSON; on 500 the error has the status and no capability", async () => {
    next[`/jobs/claims/${CLAIM.id}/report`] = () => new Response("internal error", { status: 500 });
    let caught: unknown;
    try { await client().report(CLAIM.id, { outcome: "done", evidenceRef: "https://github.com/x/y/pull/1#pullrequestreview-1" }); }
    catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(MeshJobsHttpError);
    expect((caught as MeshJobsHttpError).status).toBe(500);
    expect(String((caught as Error).message)).not.toContain(CAP);
    expect(JSON.parse(seen[0]!.body)).toEqual({ outcome: "done", evidenceRef: "https://github.com/x/y/pull/1#pullrequestreview-1" });
  });

  // AJ-16/AJ-17: the bearer is the agent's current mesh credential, read on every call.
  test("reads the credential on every call, so a rejoin's new credential is used", async () => {
    let current = "cred-first";
    const rotating = new MeshJobsClient(`http://127.0.0.1:${server.port}`, () => current);
    next["/jobs/pending"] = () => Response.json({ count: 0 });
    await rotating.pending();
    current = "cred-second";
    await rotating.pending();
    expect(seen.map((r) => r.auth)).toEqual(["Bearer cred-first", "Bearer cred-second"]);
  });

  test("while the agent has no credential, a call throws MeshJobsOfflineError and sends nothing", async () => {
    const offline = new MeshJobsClient(`http://127.0.0.1:${server.port}`, () => null);
    await expect(offline.pending()).rejects.toBeInstanceOf(MeshJobsOfflineError);
    expect(seen).toEqual([]);
  });

  test("aborts a stalled gateway request when requestTimeoutMs expires (#793)", async () => {
    const stalledFetch: typeof fetch = ((_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("request aborted")));
      })) as unknown as typeof fetch;
    const bounded = new MeshJobsClient("http://127.0.0.1:1", () => CAP, stalledFetch, 50);
    const t0 = Date.now();
    await expect(bounded.pending()).rejects.toThrow(/timed out|aborted/i);
    expect(Date.now() - t0).toBeLessThan(1_000);
  });

  test("times out when 2xx headers arrive immediately but response body stalls on a real localhost server (#793 P1-a)", async () => {
    let releaseStream: (() => void) | null = null;
    next["/jobs/pending"] = () => new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("{\"count\":"));
          releaseStream = () => { try { controller.close(); } catch { /* ignore */ } };
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
    const bounded = new MeshJobsClient(`http://127.0.0.1:${server.port}`, () => CAP, fetch, 100);
    const t0 = Date.now();
    try {
      await expect(bounded.pending()).rejects.toThrow(/timed out/i);
      expect(Date.now() - t0).toBeLessThan(600);
    } finally {
      releaseStream?.();
    }
    // Control: complete body returns normally.
    next["/jobs/pending"] = () => Response.json({ count: 3 });
    expect(await bounded.pending()).toBe(3);
  });

  test("preserves LeaseLostError when a 409 response body stalls (#793 round 6 P1-1)", async () => {
    let releaseStream: (() => void) | null = null;
    next[`/jobs/claims/${CLAIM.id}/heartbeat`] = () => new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("lease-lost: "));
          releaseStream = () => { try { controller.close(); } catch { /* ignore */ } };
        },
      }),
      { status: 409 },
    );
    const bounded = new MeshJobsClient(`http://127.0.0.1:${server.port}`, () => CAP, fetch, 100);
    const t0 = Date.now();
    try {
      await expect(bounded.heartbeat(CLAIM.id)).rejects.toBeInstanceOf(LeaseLostError);
      expect(Date.now() - t0).toBeLessThan(600);
    } finally {
      releaseStream?.();
    }
  });
});
