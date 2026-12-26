# Accepted dependency advisories

## vite 5.4.21 under vitepress (GHSA-v6wh-96g9-6wx3)

- Where: `bun.lock`, entry `vitepress/vite`. It is used only by the docs site package.
- Why it remains: `vitepress@1.6.4` depends on `vite@^5.4.14`. A patched release in the 5.x line is not available to it, and moving to vite 6 or later needs a newer vitepress major.
- Exposure: the docs site is built as static files. Its vite dev server is not run in production and is not shipped in any desktop or Windows package.
- Exit: lift this line when vitepress ships a release that accepts a patched vite, then remove this entry.
