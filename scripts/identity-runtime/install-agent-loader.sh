#!/bin/sh
# Install or refresh the ~/scripts/agent-loader symlink and the in-repo launchers.
# Idempotent; never overwrites a real file.
set -eu

here=$(CDPATH= cd "$(dirname "$0")" && pwd)
target=$here/agent-loader.sh
dest_dir=${AGENT_LOADER_INSTALL_DIR:-$HOME/scripts}
dest=$dest_dir/agent-loader

mkdir -p "$dest_dir"
if [ -e "$dest" ] && [ ! -L "$dest" ]; then
  echo "install-agent-loader: $dest exists and is not a symlink; refusing to overwrite" >&2
  exit 1
fi
ln -sfn "$target" "$dest"
echo "  ✓ $dest -> $target"

# The launchers shipped in this repository, at <dest_dir>/<harness>/<name> where the loader
# looks for them. win32/ is skipped: those launchers only run on Windows.
for dir in "$here"/launchers/*/; do
  [ -d "$dir" ] || continue
  harness=$(basename "$dir")
  [ "$harness" = win32 ] && continue
  mkdir -p "$dest_dir/$harness"
  for file in "$dir"*; do
    [ -f "$file" ] || continue
    name=$(basename "$file")
    link=$dest_dir/$harness/$name
    if [ -e "$link" ] && [ ! -L "$link" ]; then
      echo "install-agent-loader: $link exists and is not a symlink; leaving it" >&2
      continue
    fi
    chmod +x "$file" 2>/dev/null || true
    ln -sfn "$file" "$link"
    echo "  ✓ $link -> $file"
  done
done
