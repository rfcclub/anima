/**
 * rfcclub/anima#103 slice 3: an agent's mesh tools. They reach Mesh only through the agent's own socket,
 * which the ANIMA server serves while the agent holds its mesh ID, so a send always carries that agent's
 * mesh ID as sender. Works the same from the server and from an `anima talk` child process.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadMesh } from "./optional-package";
type Reply = { status: number; body: unknown };
export type SocketClientModule = { sidecarClient(path: string): { list(): Promise<Reply>; send(input: { target: string; content: string; messageId?: string }): Promise<Reply> } };
import { presenceSocketPath } from "./presence-path";

export const MESH_TOOL_NAMES = new Set(["mesh_send", "mesh_agents"]);

/** A mesh ID is `<agent>-<harness>-<id>@<machine>`; a bare name or a role address (`<role>@anima`) is not. */
function isMeshId(target: string): boolean {
  const [local, machine] = target.split("@");
  return Boolean(local && machine && local.includes("-"));
}

function animaHome(): string {
  return process.env.ANIMA_HOME ?? join(process.env.HOME ?? "~", ".anima");
}

const MAX_LINE_CWD = 80;

/** One line per online agent: `id status cwd`. Offline entries and other fields need `all: true`. */
export function shortAgentList(body: unknown): string {
  if (!body || typeof body !== "object") return JSON.stringify(body);
  const lines: string[] = [];
  let offline = 0;
  for (const [id, entry] of Object.entries(body as Record<string, unknown>)) {
    const info = (entry && typeof entry === "object" ? entry : {}) as { status?: unknown; cwd?: unknown };
    const status = String(info.status ?? "unknown");
    if (status !== "online") { offline += 1; continue; }
    const cwd = String(info.cwd ?? "");
    lines.push(`${id} ${status} ${cwd.length > MAX_LINE_CWD ? `...${cwd.slice(-(MAX_LINE_CWD - 3))}` : cwd}`.trimEnd());
  }
  if (offline > 0) lines.push(`(${offline} not online; call mesh_agents with all=true for every entry and field)`);
  return lines.join("\n") || "(no agents online)";
}

export async function runMeshTool(name: string, args: Record<string, unknown>, agentName: string, load = () => loadMesh<SocketClientModule>("colony-mesh/a2a/mesh-sidecar-socket")): Promise<string> {
  const mesh = await load().catch(() => undefined);
  if (!mesh) return "Error: mesh unavailable (optional Mesh integration is not installed)";
  const socket = presenceSocketPath(animaHome(), agentName);
  if (!existsSync(socket)) return "Error: agent has no mesh ID: the ANIMA server is not running";
  const client = mesh.sidecarClient(socket);
  if (name === "mesh_agents") {
    const listed = await client.list();
    if (listed.status !== 200) return `Error: mesh list failed (${listed.status})`;
    return args.all === true ? JSON.stringify(listed.body, null, 2) : shortAgentList(listed.body);
  }
  const target = String(args.to ?? args.to_id ?? "");
  const content = String(args.content ?? args.body ?? "");
  if (!isMeshId(target)) {
    return `Error: "${target}" is not a mesh ID. Send to a mesh ID listed by mesh_agents (agent-harness-id@machine); role addresses such as <role>@anima are retired.`;
  }
  if (!content) return "Error: content is required";
  const sent = await client.send({ target, content });
  return sent.status === 200 ? JSON.stringify(sent.body, null, 2) : `Error: mesh send failed (${sent.status}): ${JSON.stringify(sent.body)}`;
}
