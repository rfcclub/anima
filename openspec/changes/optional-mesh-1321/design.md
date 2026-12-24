# Design

Bun 1.3.14 rejected an unreachable Git URL in dependencies, optionalDependencies and ordinary peerDependencies (exit 1). The same URL as an optional peer (peerDependenciesMeta.optional=true) installed successfully (exit 0). The pinned Bun 1.4.4 accepts optionalDependencies and optional peers (exit 0), but rejects required dependencies and ordinary peers (exit 1). Optional peers work on both versions.

Use an optional peer in both manifests. Keep the private pinned installation explicit in Mesh-enabled CI and operator installation instructions. Keep the public lockfile free from Git resolution. Isolate dynamic package loading at the integration boundary, with ANIMA-owned structural wire types instead of requiring external declaration files. Keep presence off unless configured. Identity runtime must avoid constructing the legacy Mesh bus if the package is absent. Preserve the existing HTTP provider contract for colony-mesh #104.

Add a no-credentials clean CI job that asserts the optional package is absent, typechecks and starts the server in an isolated home. Preserve the Mesh-enabled CI job for regression coverage.

The explicit installer temporarily promotes the optional peer to a required dependency, installs with --no-save and --ignore-scripts, resolves both required package entries, and restores the exact public manifest. A real pinned Git package was installed in fresh fixtures under Bun 1.3.14 and 1.4.4 with unchanged lockfile bytes. Configured identity enrollment without the package logs a diagnostic.
