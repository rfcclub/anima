/** A resolution check does not load or initialize Mesh. */
export function meshAvailable(): boolean {
  try { import.meta.resolve("colony-mesh"); return true; }
  catch { return false; }
}

/** Load an optional Mesh entry only at the point of use. Missing entry is a disabled integration. */
export async function loadMesh<T>(entry: string): Promise<T | undefined> {
  let resolved: string;
  try { resolved = import.meta.resolve(entry); }
  catch { return undefined; }
  return await import(resolved) as T;
}
