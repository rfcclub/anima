/** Explicit installation of the optional Git peer in the current installation.
 * Bun add --no-save can skip an existing optional peer. Temporarily promote it
 * to a required dependency, install, verify resolution, and restore the manifest.
 */
import { readFileSync, writeFileSync } from "node:fs";

const manifestPath = "package.json";
const original = readFileSync(manifestPath);
const manifest = JSON.parse(original.toString());
const pin = manifest.peerDependencies?.["colony-mesh"];
if (typeof pin !== "string" || !pin || manifest.peerDependenciesMeta?.["colony-mesh"]?.optional !== true) {
  throw new Error("Missing optional Colony Mesh pin");
}

manifest.dependencies = { ...manifest.dependencies, "colony-mesh": pin };
delete manifest.peerDependencies["colony-mesh"];
delete manifest.peerDependenciesMeta["colony-mesh"];

let exitCode = 1;
try {
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
  const install = Bun.spawnSync([process.execPath, "install", "--no-save", "--ignore-scripts"], {
    stdin: "inherit", stdout: "inherit", stderr: "inherit",
  });
  exitCode = install.exitCode;
  if (exitCode === 0) {
    const check = Bun.spawnSync([process.execPath, "-e", 'import.meta.resolve("colony-mesh"); import.meta.resolve("colony-mesh/a2a/mesh-sidecar-socket")'], {
      stdout: "inherit", stderr: "inherit",
    });
    exitCode = check.exitCode;
  }
} finally {
  writeFileSync(manifestPath, original);
}
if (exitCode !== 0) process.exit(exitCode);
