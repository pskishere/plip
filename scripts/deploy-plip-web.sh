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
  server/dropbox-sign-in.mjs server/model-accounts.mjs server/model-relay.mjs server/edge-tts.mjs server/translation-models.mjs server/news-article-api.mjs server/device-events.mjs server/plip-site-i18n.mjs server/plip-site.css \
  server/zlib-api.mjs server/zlib-sessions.mjs shared/zlib-sites.json |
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
files=(plip-control.mjs plip-releases.mjs plip-claude-linked-billing.mjs plip-web-reader.mjs dropbox-sign-in.mjs model-accounts.mjs model-relay.mjs edge-tts.mjs translation-models.mjs news-article-api.mjs device-events.mjs plip-site-i18n.mjs plip-site.css zlib-api.mjs zlib-sessions.mjs zlib-sites.json)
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
install -m 644 "$stage/shared/zlib-sites.json" "$service/zlib-sites.json"
for name in "${files[@]}"; do
  if [[ "$name" != zlib-sites.json ]]; then install -m 644 "$stage/server/$name" "$service/$name"; fi
done
ln -s "releases/$build" "$reader/.current-$build"
mv -Tf "$reader/.current-$build" "$reader/current"
systemctl restart plip-control
curl -fsS --retry 15 --retry-connrefused --retry-delay 1 http://127.0.0.1:8797/healthz >/dev/null
curl -fsS http://127.0.0.1:8797/ | awk '/href="\/app\/">网页版/{found=1} END{exit !found}'
curl -fsS http://127.0.0.1:8797/app/ | cmp - "$destination/index.html"
trap - ERR

# Keep the active release and the previous release for rollback.
for directory in "$reader"/releases/*; do
  [[ -d "$directory" && ! -L "$directory" ]] || continue
  name=${directory##*/}
  [[ "$name" =~ ^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$ ]] || continue
  [[ "$name" == "$build" || "releases/$name" == "$previous" ]] && continue
  rm -rf -- "$directory"
done
df -h "$reader"
REMOTE

curl -fsS https://plip.ycheung.cn/ | awk '/href="\/app\/">网页版/{found=1} END{exit !found}'
curl -fsS https://plip.ycheung.cn/app/ | cmp - dist/index.html
