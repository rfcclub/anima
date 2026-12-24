import { profiles, runtimeEnv } from "../../identity-runtime/src/continuity-profiles.ts";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { openOptionalMesh } from "@anima/identity-runtime/optional-mesh";
import { HttpStaticContinuityClient } from "./anima-continuity-client";
import { startStaticRuntimeHttp } from "./http";
import { StaticRuntime } from "./runtime";

const dbPath = runtimeEnv(profiles.static, "DB") ?? join(homedir(), ".anima", "agents", profiles.static.id, profiles.static.runtimeName + ".db");
mkdirSync(dirname(dbPath), { recursive: true });
const mesh = await openOptionalMesh(runtimeEnv(profiles.static, "MESH_DB"));
const runtime = new StaticRuntime({
  dbPath,
  // Canonical compilation and canonical writes live inside ANIMA
  // (server.ts, /internal/continuity/<tenant>/*); this process is the
  // Incarnation authority only — leases, admission, outbox. Same split as
  // watched runtime, same env var name.
  continuity: new HttpStaticContinuityClient(
    Bun.env.ANIMA_CONTINUITY_URL ?? "http://127.0.0.1:3700",
    fetch,
    // Only needed when the core listener was started with ANIMA_API_TOKEN.
    Bun.env.ANIMA_API_TOKEN,
  ),
  mesh,
  platform: runtimeEnv(profiles.static, "PLATFORM") ?? "macos",
});
const server = startStaticRuntimeHttp(runtime, runtimeEnv(profiles.static, "HOST") ?? "0.0.0.0", Number(runtimeEnv(profiles.static, "PORT") ?? "13542"));
console.log(`${profiles.static.runtimeName} listening on http://${server.hostname}:${server.port}`);
