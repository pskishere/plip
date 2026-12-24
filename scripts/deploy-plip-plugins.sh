#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

BASE_URL="${PLIP_PLUGINS_BASE_URL:-https://plip.ycheung.cn/plugins}"
SOURCE_NAME="${PLIP_PLUGINS_NAME:-Plip Plugins}"
OUT_DIR="packages/plugins"

node --import ./scripts/ts-resolve-register.mjs --test \
  "src/plugins/**/source-package/*.test.mjs" \
  "src/core/plugins/pluginRegistry.test.mjs" \
  "scripts/publish-plugins.test.mjs"

node --import ./scripts/ts-resolve-register.mjs scripts/publish-plugins.mjs \
  --base-url "$BASE_URL" \
  --name "$SOURCE_NAME" \
  --out "$OUT_DIR"

remote_stage=$(ssh -o BatchMode=yes tx 'mktemp -d /tmp/plip-plugins-deploy.XXXXXX')
[[ "$remote_stage" =~ ^/tmp/plip-plugins-deploy\.[A-Za-z0-9]+$ ]]
trap 'ssh -o BatchMode=yes tx "sudo -n rm -rf -- $remote_stage" >/dev/null 2>&1 || true' EXIT

COPYFILE_DISABLE=1 tar --no-xattrs -C "$OUT_DIR" -cf - . |
  ssh -o BatchMode=yes tx "tar -xf - -C $remote_stage"

ssh -o BatchMode=yes tx "sudo -n bash -s -- $remote_stage" <<'REMOTE'
set -Eeuo pipefail
stage=$1
target=/var/www/plip-plugins
exec 9>/run/lock/plip-plugins-deploy.lock
flock -n 9

test -s "$stage/registry.json"
test -s "$stage/index.html"
install -d -m 755 "$target"

# Install all .plipx packages first so registry.json never references an unuploaded archive.
shopt -s nullglob
staged_plipx=()
for pkg in "$stage"/*.plipx; do
  name=${pkg##*/}
  staged_plipx+=("$name")
  install -m 644 "$pkg" "$target/.${name}.tmp"
  mv -f "$target/.${name}.tmp" "$target/$name"
done
test "${#staged_plipx[@]}" -gt 0

# Publish index.html and registry.json atomically (no symlinks; nginx uses disable_symlinks on).
install -m 644 "$stage/index.html" "$target/.index.html.tmp"
mv -f "$target/.index.html.tmp" "$target/index.html"
install -m 644 "$stage/registry.json" "$target/.registry.json.tmp"
mv -f "$target/.registry.json.tmp" "$target/registry.json"

# Prune stale .plipx archives that are no longer in this bundle.
for existing in "$target"/*.plipx; do
  name=${existing##*/}
  keep=0
  for current in "${staged_plipx[@]}"; do
    if [[ "$name" == "$current" ]]; then
      keep=1
      break
    fi
  done
  if [[ "$keep" -eq 0 ]]; then
    rm -f -- "$existing"
  fi
done
REMOTE

curl -fsS "${BASE_URL%/}/registry.json" | cmp - "$OUT_DIR/registry.json"
echo "Deployed plugin source to ${BASE_URL%/}/registry.json"
