#!/usr/bin/env bash
# Builds the web team's embeddable TipTap editor (web/editor-embed.html → web/dist-editor/) and copies
# it into the Swift package's resources, where EditorController serves it to the WKWebView.
#
# Run automatically as a pre-action of both schemes (output: $TMPDIR/kittennote-build-editor.log).
# Never fails the build: if pnpm or web/ is missing, or the build breaks, the app falls back to the
# last copied bundle, or to the committed read-only placeholder editor.
#
#   KN_SKIP_EDITOR_BUILD=1   skip the pnpm build (still copies an existing dist-editor)
set -uo pipefail

# Xcode runs scheme actions with a minimal PATH.
export PATH="$HOME/.asdf/shims:/opt/homebrew/bin:/usr/local/bin:$PATH"

here="$(cd "$(dirname "$0")" && pwd)"
apple="$(dirname "$here")"
repo="$(dirname "$apple")"
web="$repo/web"
dist="$web/dist-editor"
dest="$apple/KittenNoteShared/Sources/KittenNoteShared/Resources/editor"

if [[ "${KN_SKIP_EDITOR_BUILD:-}" != "1" && -d "$web" ]]; then
  if command -v pnpm >/dev/null 2>&1; then
    # Rebuild only when the web sources are newer than the last bundle.
    stale=1
    if [[ -d "$dist" ]]; then
      newer="$(find "$web/src" "$web"/editor-embed.html "$web/package.json" -newer "$dist" -print -quit 2>/dev/null)"
      [[ -z "$newer" ]] && stale=0
    fi
    if [[ "$stale" == 1 ]]; then
      echo "Building embedded editor (pnpm --filter kittennote-web build:embed)…"
      if (cd "$repo" && pnpm --filter kittennote-web build:embed); then
        touch "$dist"
      else
        echo "warning: editor build failed — using the previous bundle or the placeholder"
      fi
    else
      echo "Embedded editor is up to date."
    fi
  else
    echo "warning: pnpm not found — not rebuilding the editor"
  fi
fi

if [[ -d "$dist" ]]; then
  mkdir -p "$dest"
  rsync -a --delete --exclude .gitkeep "$dist/" "$dest/"
  echo "Copied $dist → $dest"
else
  echo "warning: no web/dist-editor — the app will use the read-only placeholder editor"
fi
exit 0
