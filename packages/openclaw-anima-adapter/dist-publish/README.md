# Publishing @anima/openclaw-adapter

This folder is a staging tree, not a build workspace. It holds the two publish
manifests and the copy-only `install.sh`; the JavaScript comes from the adapter
package one level up.

1. Build both packages from the repository root:

   ```sh
   bun run --cwd packages/context-engine build
   bun run --cwd packages/openclaw-anima-adapter build
   ```

2. Copy the built output next to each staging manifest, deleting any previous
   copy first so a re-run never nests a fresh `dist/dist` inside a stale build:

   ```sh
   rm -rf packages/openclaw-anima-adapter/dist-publish/@anima/context-engine/dist
   cp -r packages/context-engine/dist \
     packages/openclaw-anima-adapter/dist-publish/@anima/context-engine/dist
   rm -rf packages/openclaw-anima-adapter/dist-publish/@anima/openclaw-adapter/dist
   cp -r packages/openclaw-anima-adapter/dist \
     packages/openclaw-anima-adapter/dist-publish/@anima/openclaw-adapter/dist
   ```

3. Publish from each staging folder with Bun (`prepack` refuses a folder whose
   `dist/index.js` is missing, so a forgotten copy fails before upload):

   ```sh
   cd packages/openclaw-anima-adapter/dist-publish/@anima/context-engine
   bun publish --access public
   cd ../openclaw-adapter
   bun publish --access public
   ```

Bun is the only package manager of record, so `prepack` here uses `bun -e`
rather than `npm run build`: the staging folder has no `tsconfig.json` and no
source, and the build belongs to the workspace package.

`bun pm pack` in either staging folder is the dry run — it runs the same
`prepack` guard and writes the tarball without contacting a registry
(`bun publish --dry-run` is not a substitute: it still asks for registry
authentication before it exits).

Both staging manifests carry the guard, so a forgotten copy fails there too;
`__tests__/repository-hygiene.test.ts` packs each folder with and without a
`dist/` to keep that honest.

Prerequisites for the release: Bun on the publishing host (`bun --version`
matching `.bun-version`) and npm credentials for the `@anima` scope
(`bunx npm login`, or an `NPM_CONFIG_TOKEN` in the environment).

The adapter's sibling dependency is `file:../context-engine`, so the two
staging folders travel together: `install.sh` copies both, and installing the
two packed tarballs side by side resolves the dependency without a registry,
provided the consumer's `package.json` carries
`overrides: { "@anima/context-engine": "<context-engine tarball path>" }`
(Bun 1.4.4 refuses the dangling `file:` specifier without it) (RH-12 in `__tests__/repository-hygiene.test.ts` packs and installs both to
keep that true).
