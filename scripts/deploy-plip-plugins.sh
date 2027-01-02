#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

BASE_URL="${PLIP_PLUGINS_BASE_URL:-https://plip.ycheung.cn/plugins}"
SOURCE_NAME="${PLIP_PLUGINS_NAME:-Plip Plugins}"
OUT_DIR="packages/plugins"

if [[ -z "${PLIP_PLUGIN_SIGNING_KEY:-}" && -z "${PLIP_PLUGIN_SIGNING_KEY_FILE:-}" && -f "$HOME/.tauri/plip-plugin-signing.pem" ]]; then
  export PLIP_PLUGIN_SIGNING_KEY_FILE="$HOME/.tauri/plip-plugin-signing.pem"
fi
if [[ -z "${PLIP_PLUGIN_SIGNING_KEY_ID:-}" && -f "$HOME/.tauri/plip-plugin-signing.key-id" ]]; then
  PLIP_PLUGIN_SIGNING_KEY_ID="$(tr -d '\r\n[:space:]' < "$HOME/.tauri/plip-plugin-signing.key-id")"
  export PLIP_PLUGIN_SIGNING_KEY_ID
fi

node scripts/build-feature-plugins.mjs

node --import ./scripts/ts-resolve-register.mjs --test \
  "src/core/plugins/pluginRegistry.test.mjs" \
  "scripts/build-feature-plugins.test.mjs" \
  "scripts/publish-plugins.test.mjs"

node --import ./scripts/ts-resolve-register.mjs scripts/publish-plugins.mjs \
  --base-url "$BASE_URL" \
  --name "$SOURCE_NAME" \
  --out "$OUT_DIR" \
  --sync-external-sources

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
test -s "$stage/docs/index.html"
install -d -m 755 "$target"

# Record .plipx files referenced by the previous registry so superseded archives
# stay valid past the 60s cache window before being pruned.
prev_registry_plipx=""
if [[ -f "$target/registry.json" ]]; then
  prev_registry_plipx=$(grep -oE '[^/"'\'' ]+\.plipx' "$target/registry.json" || true)
fi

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

# Publish index.html, docs/**/index.html, and registry.json atomically (no symlinks; nginx uses disable_symlinks on).
install -m 644 "$stage/index.html" "$target/.index.html.tmp"
mv -f "$target/.index.html.tmp" "$target/index.html"

install -d -m 755 "$target/docs"
while IFS= read -r -d '' doc_file; do
  rel="${doc_file#"$stage"/}"
  dest_dir="$target/$(dirname "$rel")"
  dest_base="$(basename "$rel")"
  install -d -m 755 "$dest_dir"
  install -m 644 "$doc_file" "$dest_dir/.${dest_base}.tmp"
  mv -f "$dest_dir/.${dest_base}.tmp" "$dest_dir/$dest_base"
done < <(find "$stage/docs" -type f -name '*.html' -print0)

install -m 644 "$stage/registry.json" "$target/.registry.json.tmp"
mv -f "$target/.registry.json.tmp" "$target/registry.json"

# Retain previous .plipx archives past the 60s cache window; only prune stale
# archives not in this bundle whose mtime is older than 10 minutes.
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
    if [[ -n "$prev_registry_plipx" ]] && grep -Fxq "$name" <<<"$prev_registry_plipx"; then
      touch "$existing"
    fi
    find "$existing" -maxdepth 0 -type f -mmin +10 -delete
  fi
done

# Clean up stale temporary staging directories/files (>60m old) and report disk usage.
find /tmp -mindepth 1 -maxdepth 1 ! -path "$stage" -name 'plip-plugins-deploy.*' -mmin +60 -exec rm -rf -- {} + 2>/dev/null || true
find "$target" -maxdepth 2 -type f -name '*.tmp' -mmin +60 -delete 2>/dev/null || true
df -h "$target"
REMOTE

curl -fsS -H 'Cache-Control: no-cache' "${BASE_URL%/}/registry.json" | cmp - "$OUT_DIR/registry.json"
curl -fsS -o /dev/null -H 'Cache-Control: no-cache' "${BASE_URL%/}/docs/"
echo "Deployed plugin source and docs to ${BASE_URL%/}/"
