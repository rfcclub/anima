import { realpathSync } from "node:fs";
import { join } from "node:path";

export function presenceRunDir(animaHome: string): string {
  return join(realpathSync(animaHome), "run", "mesh");
}

export function presenceSocketPath(animaHome: string, agent: string): string {
  return join(presenceRunDir(animaHome), `${agent}.sock`);
}
