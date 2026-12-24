import { profiles, runtimeEnv } from "../../identity-runtime/src/continuity-profiles.ts";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { openOptionalMesh } from "@anima/identity-runtime/optional-mesh";
import { HttpAnimaContinuityClient } from "./anima-continuity-client";
import { startWatchedRuntimeHttp } from "./http";
import { WatchedRuntime } from "./runtime";

const dbPath = runtimeEnv(profiles.watched, "DB") ?? join(homedir(), ".anima", "agents", profiles.watched.id, profiles.watched.runtimeName + ".db");
mkdirSync(dirname(dbPath), { recursive: true });
const mesh = await openOptionalMesh(runtimeEnv(profiles.watched, "MESH_DB"));
const runtime = new WatchedRuntime({
  dbPath,
  continuity: new HttpAnimaContinuityClient(
    Bun.env.ANIMA_CONTINUITY_URL ?? "http://127.0.0.1:3700",
    fetch,
    // Only needed when the core listener was started with ANIMA_API_TOKEN.
    Bun.env.ANIMA_API_TOKEN,
  ),
  mesh,
  platform: runtimeEnv(profiles.watched, "PLATFORM") ?? "macos",
});
const server = startWatchedRuntimeHttp(runtime, runtimeEnv(profiles.watched, "HOST") ?? "0.0.0.0", Number(runtimeEnv(profiles.watched, "PORT") ?? "13541"));
console.log(`${profiles.watched.runtimeName} listening on http://${server.hostname}:${server.port}`);
