#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
pnpm test
pnpm build

build=$(date -u +%Y%m%dT%H%M%SZ)-$(shasum -a 256 dist/index.html | cut -c 1-8)
remote_stage=$(ssh -o BatchMode=yes tx 'mktemp -d /tmp/plip-web-deploy.XXXXXX')
[[ "$remote_stage" =~ ^/tmp/plip-web-deploy\.[A-Za-z0-9]+$ ]]
trap 'ssh -o BatchMode=yes tx "sudo -n rm -rf -- $remote_stage" >/dev/null 2>&1 || true' EXIT

COPYFILE_DISABLE=1 tar --no-xattrs -cf - dist server/plip-control.mjs server/plip-releases.mjs server/plip-claude-linked-billing.mjs server/plip-web-reader.mjs \
  server/plip-oauth.mjs server/apple-sign-in.mjs server/http-guard.mjs \
  server/model-accounts.mjs server/model-relay.mjs server/edge-tts.mjs server/translation-models.mjs server/model-mirrors.mjs server/webpage-api.mjs server/web-search-api.mjs server/plugin-proxy.mjs server/webdav-proxy.mjs server/device-events.mjs server/plip-site-i18n.mjs server/plip-seo.mjs server/plip-site.css \
  server/plip-library.webp server/plip-library-mobile.webp server/plip-reading.webp server/plip-translation.webp \
  server/plip-notes.webp server/plip-ai.webp server/plip-plugins.webp server/plip-sync.webp \
  server/plip-library-en.webp server/plip-library-mobile-en.webp server/plip-reading-en.webp server/plip-translation-en.webp \
  server/plip-notes-en.webp server/plip-ai-en.webp server/plip-plugins-en.webp server/plip-sync-en.webp |
  ssh -o BatchMode=yes tx "tar -xf - -C $remote_stage"

ssh -o BatchMode=yes tx "sudo -n bash -s -- $remote_stage $build" <<'REMOTE'
set -Eeuo pipefail
stage=$1
build=$2
reader=/var/www/plip-reader
service=/opt/plip-control
destination="$reader/releases/$build"
exec 9>/run/lock/plip-web-deploy.lock
flock -n 9
files=(
  plip-control.mjs plip-releases.mjs plip-claude-linked-billing.mjs plip-web-reader.mjs
  plip-oauth.mjs apple-sign-in.mjs http-guard.mjs
  model-accounts.mjs model-relay.mjs edge-tts.mjs translation-models.mjs model-mirrors.mjs webpage-api.mjs web-search-api.mjs
  plugin-proxy.mjs webdav-proxy.mjs device-events.mjs plip-site-i18n.mjs plip-seo.mjs plip-site.css
  plip-library.webp plip-library-mobile.webp plip-reading.webp plip-translation.webp
  plip-notes.webp plip-ai.webp plip-plugins.webp plip-sync.webp
  plip-library-en.webp plip-library-mobile-en.webp plip-reading-en.webp plip-translation-en.webp
  plip-notes-en.webp plip-ai-en.webp plip-plugins-en.webp plip-sync-en.webp
)
for name in "${files[@]}"; do
  if [[ "$name" == *.mjs ]]; then node --check "$stage/server/$name"; fi
done
test -s "$stage/dist/index.html"
test -s "$stage/dist/sw.js"
install -d -m 755 "$reader/releases"
test ! -e "$destination"
previous=$(readlink "$reader/current" 2>/dev/null || true)
install -d -m 700 "$stage/backup"
for name in "${files[@]}"; do
  if [[ -f "$service/$name" ]]; then cp -p "$service/$name" "$stage/backup/$name"; fi
done

rollback() {
  trap - ERR
  for name in "${files[@]}"; do
    if [[ -f "$stage/backup/$name" ]]; then
      install -m 644 "$stage/backup/$name" "$service/$name"
    else
      rm -f -- "$service/$name"
    fi
  done
  rm -f -- "$reader/.current-$build"
  if [[ -n "$previous" ]]; then
    ln -s "$previous" "$reader/.current-$build"
    mv -Tf "$reader/.current-$build" "$reader/current"
  else
    rm -f -- "$reader/current"
  fi
  systemctl restart plip-control
  rm -rf -- "$destination"
  exit 1
}
trap rollback ERR

mv -- "$stage/dist" "$destination"
chown -R root:root "$destination"
chmod -R u=rwX,go=rX "$destination"
for name in "${files[@]}"; do
  install -m 644 "$stage/server/$name" "$service/$name"
done
ln -s "releases/$build" "$reader/.current-$build"
mv -Tf "$reader/.current-$build" "$reader/current"
systemctl restart plip-control
curl -fsS --retry 15 --retry-connrefused --retry-delay 1 http://127.0.0.1:8797/healthz >/dev/null
curl -fsS http://127.0.0.1:8797/ | awk '/href="\/app\/">网页版/{found=1} END{exit !found}'
curl -fsS http://127.0.0.1:8797/app/ | cmp - "$destination/index.html"
trap - ERR

# Remove obsolete modules left behind by previous deployments.
rm -f -- "$service/zlib-api.mjs" "$service/zlib-sessions.mjs" "$service/zlib-sites.json" "$service/news-article-api.mjs" "$service/google-sign-in.mjs" "$service/dropbox-sign-in.mjs"

# Keep the active release and the previous release (2 total) for instant
# rollback and in-flight hashed asset requests from open tabs.
kept=0
while IFS= read -r name; do
  [[ "$name" =~ ^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$ ]] || continue
  directory="$reader/releases/$name"
  [[ -d "$directory" && ! -L "$directory" ]] || continue
  if [[ "$name" == "$build" || "releases/$name" == "$previous" || $kept -lt 2 ]]; then
    kept=$((kept + 1))
    continue
  fi
  rm -rf -- "$directory"
done < <(ls -1r "$reader/releases")

# Clean up stale Plip temporary staging files/directories in /tmp (>60m old)
# without touching active deploys or systemd PrivateTmp mounts.
find /tmp -mindepth 1 -maxdepth 1 ! -path "$stage" \
  \( -name 'plip-web-deploy.*' -o -name 'plip-plugins-deploy.*' -o -name 'plip-stage*' -o -name 'plip-dl-stage.*' -o -name 'plip-rel*' -o -name 'release-*.json' -o -name 'plip.ycheung.cn*.bak' \) \
  -mmin +60 -exec rm -rf -- {} + 2>/dev/null || true

# Clean up interrupted temporary uploads in Plip web directories (>60m old).
for dir in /var/www/plip-downloads /var/www/plip-plugins; do
  if [[ -d "$dir" ]]; then
    find "$dir" -maxdepth 2 -type f -name '*.tmp' -mmin +60 -delete 2>/dev/null || true
  fi
done

# Prune superseded Plip-* installers (>60m old) in /var/www/plip-downloads
# that are no longer referenced by /var/lib/private/plip-control/release.json.
downloads_dir=/var/www/plip-downloads
release_manifest=/var/lib/private/plip-control/release.json
if [[ -d "$downloads_dir" && -s "$release_manifest" ]]; then
  active_downloads=$(node -e '
    const fs = require("fs");
    const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const names = new Set();
    const visit = (v) => {
      if (typeof v === "string") {
        const m = v.match(/\/downloads\/([^/?#\s]+)$/);
        if (m) {
          try { names.add(decodeURIComponent(m[1])); } catch { names.add(m[1]); }
        }
      } else if (Array.isArray(v)) {
        for (const item of v) visit(item);
      } else if (v && typeof v === "object") {
        for (const val of Object.values(v)) visit(val);
      }
    };
    visit(data);
    for (const name of names) console.log(name);
  ' "$release_manifest" 2>/dev/null || true)
  if [[ -n "$active_downloads" ]]; then
    while IFS= read -r -d '' installer; do
      base=$(basename "$installer")
      if ! grep -Fxq "$base" <<<"$active_downloads"; then
        rm -f -- "$installer"
      fi
    done < <(find "$downloads_dir" -maxdepth 1 -type f -name 'Plip-*' -mmin +60 -print0)
  fi
fi

# Prune superseded .plipx packages (>10m old, well past the 60s cache window)
# that are no longer referenced by /var/www/plip-plugins/registry.json.
plugins_dir=/var/www/plip-plugins
if [[ -d "$plugins_dir" && -s "$plugins_dir/registry.json" ]]; then
  active_plipx=$(grep -oE '[^/"'\'' ]+\.plipx' "$plugins_dir/registry.json" 2>/dev/null | sort -u || true)
  if [[ -n "$active_plipx" ]]; then
    while IFS= read -r -d '' pkg; do
      base=$(basename "$pkg")
      if ! grep -Fxq "$base" <<<"$active_plipx"; then
        rm -f -- "$pkg"
      fi
    done < <(find "$plugins_dir" -maxdepth 1 -type f -name '*.plipx' -mmin +10 -print0)
  fi
fi

# Cap systemd journal size and report disk usage after cleanup.
journalctl --vacuum-size=100M >/dev/null 2>&1 || true
du -sh "$reader" /var/www/plip-downloads /var/www/plip-plugins 2>/dev/null || true
df -h "$reader"
REMOTE

curl -fsS https://plip.ycheung.cn/ | awk '/href="\/app\/">网页版/{found=1} END{exit !found}'
curl -fsS https://plip.ycheung.cn/app/ | cmp - dist/index.html
