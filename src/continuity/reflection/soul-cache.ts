import { animaPaths } from "../../core/paths";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

interface CacheEntry {
  content: string;
  loadedAt: number;
}

export class SoulCache {
  private cache = new Map<string, CacheEntry>();
  private ttlMs = 5 * 60 * 1000; // 5 minutes

  async get(agentId: string): Promise<string> {
    const cached = this.cache.get(agentId);
    if (cached && Date.now() - cached.loadedAt < this.ttlMs) {
      return cached.content;
    }

    const roomsDir = animaPaths().roomsDir;
    const soulPath = join(roomsDir, agentId, "SOUL.md");
    if (!existsSync(soulPath)) {
      return cached?.content ?? "";
    }

    const content = readFileSync(soulPath, "utf8");
    this.cache.set(agentId, { content, loadedAt: Date.now() });
    return content;
  }
}
