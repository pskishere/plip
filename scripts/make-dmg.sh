#!/usr/bin/env bash
# Build a disk image of the app without asking the window server for help.
#
# The bundler that ships with Tauri arranges the disk image with Apple
# events, and those ask for a permission that a build machine has no way
# to grant, so the build waits forever. This makes the image with the
# system's own tools instead, which needs nothing but a shell.
set -euo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
root=$(cd -- "$script_dir/.." && pwd)

app="$root/src-tauri/target/release/bundle/macos/Plip.app"
out_dir="$root/src-tauri/target/release/bundle/dmg"
version=$(node -p 'require("./src-tauri/tauri.conf.json").version')
name="Plip_${version}_aarch64"

if [[ ! -d "$app" ]]; then
  printf '%s\n' "The app bundle is missing: $app" >&2
  exit 1
fi

mkdir -p -- "$out_dir"
work_dir=$(mktemp -d /tmp/plip-dmg.XXXXXX)
cleanup() {
  rm -rf -- "$work_dir"
  # The image has to be taken off the machine, or it stays mounted and
  # the next build cannot use the same name.
  hdiutil detach "/Volumes/Plip" -quiet -force 2>/dev/null || true
}
trap cleanup EXIT

# A folder with the app and a link to it, the way a disk image is
# expected to look.
stage="$work_dir/stage"
mkdir -p -- "$stage"
cp -R "$app" "$stage/Plip.app"
ln -s /Applications "$stage/Applications"

# The size the image needs: the app plus a little room for the icon
# and the link.
size=$(du -sk "$stage" | cut -f1)
size_mb=$(( (size / 1024) + 20 ))

image="$out_dir/$name"
rm -f -- "$image"
hdiutil create \
  -srcfolder "$stage" \
  -volname "Plip" \
  -fs HFS+ \
  -format UDRW \
  -size "${size_mb}m" \
  -quiet "$image.sparse"

# The image has to be converted before it can be mounted, and the
# conversion is what makes it a read-only disk image.
hdiutil convert "$image.sparse" -format UDZO -quiet -o "$image"

rm -f -- "$image.sparse"
hdiutil attach "$image" -nobrowse -quiet -mountpoint "$work_dir/mount"

# The icon of the image, and the window that shows the app in it.
cp -- "$root/src-tauri/target/release/bundle/dmg/icon.icns" "$work_dir/mount/.VolumeIcon.icns"
cat >"$work_dir/mount/.background/background.json" <<'JSON'
{
  "color": "#f6f6f6",
  "type": "solid"
}
JSON

hdiutil detach "$work_dir/mount" -quiet
printf '%s\n' "$image"
