import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT_FETCH, EXIT_USAGE, LoaderError, parseSubstrateArgs, substrateIdentity } from "./agent-loader.ts";

let root: string;
let rosterCandidates: string[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "agent-loader-substrate-"));
  const colony = join(root, "colony.json");
  writeFileSync(colony, JSON.stringify({ agents: [{ name: "lena" }] }));
  rosterCandidates = [colony];
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const join200 = { projection: "P", leaseId: "l1", sessionToken: "t1", stateHash: "h1", expiresAt: Date.now() + 600_000 };

function fetcher(load: (body: any) => Response) {
  const calls: string[] = [];
  const fn = async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    calls.push(path);
    if (path === "/identity-runtime/lena/join") return Response.json(join200);
    if (path === "/identity-runtime/substrate-load/lena") return load(JSON.parse(String(init?.body)));
    return Response.json({ error: "not found" }, { status: 404 });
  };
  return { fn, calls };
}

const base = () => ({ agent: "lena", harness: "codex", origin: "http://127.0.0.1:1", home: join(root, "home"), rosterCandidates });

test("lists substrate entries as virtual ids", async () => {
  const entries = [{ id: "lena/notes.md", scope: "s", trust: "t", size: 3 }];
  const f = fetcher((body) => (body.path === undefined ? Response.json(entries) : Response.json({ error: "x" }, { status: 400 })));
  const out = await substrateIdentity({ ...base(), fetcher: f.fn });
  expect(JSON.parse(out)).toEqual(entries);
});

test("fetches one file by virtual id", async () => {
  const f = fetcher((body) => Response.json({ id: body.path, scope: "s", trust: "t", content: "hello" }));
  const out = await substrateIdentity({ ...base(), id: "lena/notes.md", fetcher: f.fn });
  expect(JSON.parse(out).content).toBe("hello");
});

test("a runtime error fails closed with the fetch exit code", async () => {
  const f = fetcher(() => Response.json({ error: "substrate file is not declared: x" }, { status: 404 }));
  try {
    await substrateIdentity({ ...base(), id: "lena/x", fetcher: f.fn });
    throw new Error("expected rejection");
  } catch (error) {
    expect(error).toBeInstanceOf(LoaderError);
    expect((error as LoaderError).code).toBe(EXIT_FETCH);
    expect((error as LoaderError).message).toContain("not declared");
  }
});

test("an unknown agent fails closed with the usage exit code before any request", async () => {
  const f = fetcher(() => Response.json([]));
  try {
    await substrateIdentity({ ...base(), agent: "nobody", fetcher: f.fn });
    throw new Error("expected rejection");
  } catch (error) {
    expect((error as LoaderError).code).toBe(EXIT_USAGE);
    expect(f.calls).toEqual([]);
  }
});

test("parses arguments and rejects missing values", () => {
  expect(parseSubstrateArgs(["substrate", "--agent", "lena", "--harness", "codex"])).toEqual({ agent: "lena", harness: "codex", id: undefined });
  expect(parseSubstrateArgs(["substrate", "--agent", "lena", "--harness", "codex", "--id", "lena/a.md"]).id).toBe("lena/a.md");
  expect(() => parseSubstrateArgs(["substrate", "--agent", "lena"])).toThrow(LoaderError);
  expect(() => parseSubstrateArgs(["substrate", "--agent", "lena", "--harness", "codex", "--id"])).toThrow(LoaderError);
});
