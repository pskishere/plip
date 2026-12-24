#!/usr/bin/env bash
set -euo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
externals="$script_dir/../src-tauri/gen/apple/Externals"
framework="$externals/llama.xcframework"
revision=b12894
source_sha256=acad89a984cb029a9c9d5655a74657af3da1bc8ed25fcf1561dd513ddb7af268
build_key="$revision $source_sha256 ios15-arm64-metal-no-blas-v2"
framework_slices=(ios-arm64 ios-arm64-simulator)
framework_files=(Info.plist)
for slice in "${framework_slices[@]}"; do
  framework_files+=("$slice/llama.framework/"{Info.plist,llama,Headers/llama.h,Modules/module.modulemap,LICENSE.txt,THIRD-PARTY-NOTICES.txt})
done

valid_framework() {
  [[ -f "$framework/.plip-build-key" && -f "$framework/.plip-sha256" ]] &&
    [[ $(<"$framework/.plip-build-key") == "$build_key" ]] &&
    (cd -- "$framework" && shasum -a 256 "${framework_files[@]}" 2>/dev/null | cmp -s .plip-sha256 -)
}

if valid_framework; then
  exit 0
fi

mkdir -p -- "$externals"
if [[ ${1:-} != --locked ]]; then
  exec /usr/bin/lockf -k -t 600 "$externals/.plip-local-mt.lock" bash "$script_dir/prepare-ios-local-mt.sh" --locked
fi

export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.pyenv/shims"
if ! command -v cmake >/dev/null; then
  printf '%s\n' 'CMake is required to prepare the iOS Hunyuan translation engine.' >&2
  exit 1
fi

work_dir=$(mktemp -d /tmp/plip-local-mt.XXXXXX)
stage_dir=$(mktemp -d "$externals/.plip-local-mt.XXXXXX")
cleanup() {
  rm -rf -- "$work_dir" "$stage_dir"
}
trap cleanup EXIT

curl --fail --silent --show-error --location --retry 3 --retry-delay 1 --connect-timeout 15 --max-time 180 \
  "https://codeload.github.com/ggml-org/llama.cpp/tar.gz/refs/tags/$revision" -o "$work_dir/source.tar.gz"
printf '%s  %s\n' "$source_sha256" "$work_dir/source.tar.gz" | shasum -a 256 -c -
mkdir -- "$work_dir/source"
tar -xzf "$work_dir/source.tar.gz" --strip-components=1 -C "$work_dir/source"

(
  cd -- "$work_dir/source"
  sed -e 's/^IOS_MIN_OS_VERSION=16\.4$/IOS_MIN_OS_VERSION=15.0/' \
    -e 's/^LLAMA_BUILD_MTMD=ON$/LLAMA_BUILD_MTMD=OFF/' \
    -e '/-DGGML_BLAS_DEFAULT=/a\
    -DGGML_BLAS=OFF
' \
    -e 's/-DCMAKE_OSX_ARCHITECTURES="arm64;x86_64"/-DCMAKE_OSX_ARCHITECTURES="arm64"/' \
    -e 's/archs="arm64 x86_64"/archs="arm64"/g' \
    -e '/libggml-blas\.a/d' -e '/libmtmd\.a/d' \
    build-xcframework.sh > build-plip-xcframework.sh
  env -i "PATH=$PATH" "HOME=$HOME" "TMPDIR=${TMPDIR:-/tmp}" \
    "DEVELOPER_DIR=${DEVELOPER_DIR:-$(xcode-select -p)}" \
    bash build-plip-xcframework.sh ios-sim ios-device
)

staged_framework="$stage_dir/llama.xcframework"
/usr/bin/ditto "$work_dir/source/build-apple/llama.xcframework" "$staged_framework"
(
  cd -- "$work_dir/source"
  for notice in licenses/LICENSE-* vendor/hash/{xxhash/LICENSE,sha256/LICENSE,rotate-bits/LICENSE.md}; do
    printf '\n--- %s ---\n\n' "$notice"
    cat "$notice"
  done
  printf '\n--- %s ---\n\n' vendor/hash/sha1/sha1.c
  sed -n '2,4p' vendor/hash/sha1/sha1.c
) > "$work_dir/THIRD-PARTY-NOTICES.txt"
for slice in "${framework_slices[@]}"; do
  cp "$work_dir/source/LICENSE" "$staged_framework/$slice/llama.framework/LICENSE.txt"
  cp "$work_dir/THIRD-PARTY-NOTICES.txt" "$staged_framework/$slice/llama.framework/"
done
(
  cd -- "$staged_framework"
  shasum -a 256 "${framework_files[@]}" > .plip-sha256
  printf '%s\n' "$build_key" > .plip-build-key
)
if [[ -e "$framework" ]]; then
  mv -- "$framework" "$stage_dir/previous.xcframework"
fi
if ! mv -- "$staged_framework" "$framework"; then
  if [[ -e "$stage_dir/previous.xcframework" ]]; then
    mv -- "$stage_dir/previous.xcframework" "$framework"
  fi
  exit 1
fi
