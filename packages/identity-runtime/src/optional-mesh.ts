import type { TenantMeshRegistrationPort } from "./tenant-runtime";

interface LegacyMeshBus extends TenantMeshRegistrationPort { close(): void }

/** Resolve only at runtime, so the public install requires no Mesh declarations. */
export async function openOptionalMesh(dbPath?: string): Promise<LegacyMeshBus | undefined> {
  const name = "colony-mesh";
  let entry: string;
  try { entry = import.meta.resolve(name); }
  catch { return undefined; }
  const { MeshBus } = await import(entry) as { MeshBus: new (path?: string) => LegacyMeshBus };
  return new MeshBus(dbPath);
}
