#!/bin/sh
# Install or refresh the ~/scripts/agent-loader symlink and the per-harness launcher links.
# Idempotent; never overwrites a real file.
set -eu

here=$(CDPATH= cd "$(dirname "$0")" && pwd)
dest_dir=${AGENT_LOADER_INSTALL_DIR:-$HOME/scripts}

mkdir -p "$dest_dir"

# link <target> <dest>: point dest at target, refusing to replace anything that is not a symlink.
# A dangling symlink is refreshed, not refused: a link left over from a moved or deleted checkout
# is exactly what a re-install must repair, and it is still a link we own rather than user data.
link() {
  target=$1
  dest=$2
  mkdir -p "$(dirname "$dest")"
  if [ -e "$dest" ] && [ ! -L "$dest" ]; then
    echo "install-agent-loader: $dest exists and is not a symlink; refusing to overwrite" >&2
    return 1
  fi
  ln -sfn "$target" "$dest"
  echo "  ✓ $dest -> $target"
}

link "$here/agent-loader.sh" "$dest_dir/agent-loader"

# The launchers shipped in this repository are not found under their default launch directory by
# default, so `agent-loader <agent> kiro` fails with "launcher not executable" until they are
# linked. The loader resolves `<launch dir>/<harness>/<launcher>`, so the link must keep that shape.
link "$here/launchers/kiro/kiroia" "$dest_dir/kiro/kiroia"
