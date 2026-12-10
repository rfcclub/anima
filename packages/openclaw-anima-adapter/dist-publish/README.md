# Publishing @anima/openclaw-adapter

This folder is a staging tree, not a build workspace. It holds the two publish
manifests and the copy-only `install.sh`; the JavaScript comes from the adapter
package one level up.

1. Build both packages from the repository root:

   ```sh
   bun run --cwd packages/context-engine build
   bun run --cwd packages/openclaw-anima-adapter build
   ```

2. Copy the built output next to each staging manifest:

   ```sh
   cp -r packages/context-engine/dist \
     packages/openclaw-anima-adapter/dist-publish/@anima/context-engine/dist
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
`prepack` guard and writes the tarball without contacting a registry.
