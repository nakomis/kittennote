#!/usr/bin/env bash
# Generates the AppIcon asset catalogue (iOS + macOS) and the in-app Logo image from the logo.
# Re-run whenever docs/logo.png changes.
#
#   scripts/make-icons.sh [source.png]
#
# Source: the argument, else docs/logo.png, else docs/logo-candidates/candidate-2-curled.png.
#
# The logo is a coral rounded square on a white background (no alpha), so:
# - iOS (which applies its own squircle mask): the logo cropped 24 px in on each side and scaled
#   back to 1024, used full-bleed. iOS's mask cuts deeper than the logo's own white corners, so
#   no white shows; the crop just trims any edge fringe.
# - macOS (which does not mask): the logo cropped 64 px in (losing its white corners entirely), then
#   drawn into Apple's 824 px rounded tile on a transparent 1024 canvas by mac-icon-tile.swift,
#   since sips cannot produce alpha. Everything else is sips.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
apple="$(dirname "$here")"
repo="$(dirname "$apple")"

src="${1:-}"
if [[ -z "$src" ]]; then
  if [[ -f "$repo/docs/logo.png" ]]; then src="$repo/docs/logo.png"
  else src="$repo/docs/logo-candidates/candidate-2-curled.png"; fi
fi
[[ -f "$src" ]] || { echo "No source image: $src" >&2; exit 1; }

assets="$apple/KittenNote/Resources/Assets.xcassets"
icon="$assets/AppIcon.appiconset"
logo="$assets/Logo.imageset"
mkdir -p "$icon" "$logo"
rm -f "$icon"/*.png "$logo"/*.png

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# Normalise to a 1024×1024 PNG first.
sips -s format png -z 1024 1024 "$src" --out "$tmp/src.png" >/dev/null

# iOS: crop 24 px in, back to 1024.
sips -c 976 976 --cropOffset 24 24 "$tmp/src.png" --out "$tmp/ios-crop.png" >/dev/null
sips -z 1024 1024 "$tmp/ios-crop.png" --out "$icon/ios-1024.png" >/dev/null

# macOS: crop 64 px in, then the rounded transparent tile.
sips -c 896 896 --cropOffset 64 64 "$tmp/src.png" --out "$tmp/mac-crop.png" >/dev/null
swift "$here/mac-icon-tile.swift" "$tmp/mac-crop.png" "$tmp/mac-1024.png"
for px in 16 32 64 128 256 512 1024; do
  sips -z "$px" "$px" "$tmp/mac-1024.png" --out "$icon/mac-$px.png" >/dev/null
done

# In-app logo (sign-in screen): the transparent macOS tile reads well on any background.
sips -z 512 512 "$tmp/mac-1024.png" --out "$logo/logo.png" >/dev/null

cat > "$icon/Contents.json" <<'EOF'
{
  "images" : [
    { "filename" : "ios-1024.png", "idiom" : "universal", "platform" : "ios", "size" : "1024x1024" },
    { "filename" : "mac-16.png", "idiom" : "mac", "scale" : "1x", "size" : "16x16" },
    { "filename" : "mac-32.png", "idiom" : "mac", "scale" : "2x", "size" : "16x16" },
    { "filename" : "mac-32.png", "idiom" : "mac", "scale" : "1x", "size" : "32x32" },
    { "filename" : "mac-64.png", "idiom" : "mac", "scale" : "2x", "size" : "32x32" },
    { "filename" : "mac-128.png", "idiom" : "mac", "scale" : "1x", "size" : "128x128" },
    { "filename" : "mac-256.png", "idiom" : "mac", "scale" : "2x", "size" : "128x128" },
    { "filename" : "mac-256.png", "idiom" : "mac", "scale" : "1x", "size" : "256x256" },
    { "filename" : "mac-512.png", "idiom" : "mac", "scale" : "2x", "size" : "256x256" },
    { "filename" : "mac-512.png", "idiom" : "mac", "scale" : "1x", "size" : "512x512" },
    { "filename" : "mac-1024.png", "idiom" : "mac", "scale" : "2x", "size" : "512x512" }
  ],
  "info" : { "author" : "xcode", "version" : 1 }
}
EOF

cat > "$logo/Contents.json" <<'EOF'
{
  "images" : [ { "filename" : "logo.png", "idiom" : "universal" } ],
  "info" : { "author" : "xcode", "version" : 1 }
}
EOF

echo "Icons generated from $src"
