#!/usr/bin/env bash
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
abi="${1:-${PLIP_ANDROID_OFFLINE_ABI:-arm64-v8a}}"
case "$abi" in
  arm64-v8a)
    arch=aarch64
    triple=aarch64-linux-android
    sha256=ad7bac42adc6295293fe6d36475936afb227cdc757cf293c02a706f6aca4e0a2
    ;;
  x86_64)
    arch=x86_64
    triple=x86_64-linux-android
    sha256=d2616a94c166a28846af1b53483c759463f43308bd9fd1f5374d3e81f898c384
    ;;
  *)
    echo "Unsupported ZipVoice Android ABI: $abi" >&2
    exit 1
    ;;
esac

ndk="${NDK_HOME:-${ANDROID_NDK_HOME:-${ANDROID_NDK_LATEST_HOME:-}}}"
if [[ ! -d "$ndk/toolchains/llvm/prebuilt" ]]; then
  echo "Set NDK_HOME to the Android NDK used to build Plip." >&2
  exit 1
fi
android_main="$repo/src-tauri/gen/android/app/src/main"
if [[ ! -d "$android_main" ]]; then
  echo "Run tauri android init before preparing the ZipVoice libraries." >&2
  exit 1
fi

version=v1.13.8
readelf="$(find "$ndk/toolchains/llvm/prebuilt" -name llvm-readelf -print -quit)"
toolchain="${readelf%/bin/llvm-readelf}"
strip_bin="$toolchain/bin/llvm-strip"
cxx="$toolchain/sysroot/usr/lib/$triple/libc++_shared.so"
if [[ ! -x "$readelf" || ! -f "$cxx" ]]; then
  echo "The Android NDK is missing llvm-readelf or libc++_shared.so for $abi." >&2
  exit 1
fi

stage="$(mktemp -d "${TMPDIR:-/tmp}/plip-android-zipvoice.XXXXXX")"
trap 'rm -rf -- "$stage"' EXIT
notices="$android_main/assets/plip-zipvoice"
mkdir -p "$notices"

prepare_notice() {
  local name="$1" checksum="$2" url="$3"
  if [[ -f "$notices/$name" ]] &&
    printf '%s  %s\n' "$checksum" "$notices/$name" | shasum -a 256 -c - --status; then
    return
  fi
  curl --fail --location --retry 3 --silent --show-error "$url" --output "$stage/$name"
  printf '%s  %s\n' "$checksum" "$stage/$name" | shasum -a 256 -c -
  mv -f "$stage/$name" "$notices/$name"
}

sherpa_source=https://raw.githubusercontent.com/k2-fsa/sherpa-onnx/11afbd009a7f8c08f4bcf2fc1b265d0df4670fbf
# Both Android libonnxruntime.so builds report v1.28.2 and commit 33ca962.
ort_source=https://raw.githubusercontent.com/csukuangfj/onnxruntime/33ca9628233dc8f002435e868d4c2e9f82766ca1
prepare_notice Sherpa-ONNX-LICENSE.txt cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30 "$sherpa_source/LICENSE"
prepare_notice ONNX-Runtime-LICENSE.txt 2f07c72751aed99790b8a4869cf2311df85a860b22ded05fa22803587a48922c "$ort_source/LICENSE"
prepare_notice ONNX-Runtime-ThirdPartyNotices.txt 0e07b95f3a8d6230037707c5c4a2b554d12c4cb67369669ac255635528ffcee2 "$ort_source/ThirdPartyNotices.txt"
if [[ ! -s "$ndk/NOTICE" ]]; then
  echo "The Android NDK is missing its NOTICE file." >&2
  exit 1
fi
if ! cmp -s "$ndk/NOTICE" "$notices/Android-NDK-NOTICE.txt"; then
  cp "$ndk/NOTICE" "$stage/Android-NDK-NOTICE.txt"
  mv -f "$stage/Android-NDK-NOTICE.txt" "$notices/Android-NDK-NOTICE.txt"
fi

dest="$android_main/jniLibs/$abi"
manifest="$android_main/.plip-zipvoice-$abi.sha256"
if [[ -f "$manifest" && "$(head -n 1 "$manifest")" == "$sha256" ]] &&
  (cd "$dest" && tail -n +2 "$manifest" | shasum -a 256 -c - --status); then
  exit 0
fi

# Sherpa's Android JNI release does not export its native C API. These
# upstream Android C API libraries use only system and bundled dependencies.
package="sherpa-onnx-${version}-android-${arch}-termux-shared"
archive="$stage/$package.tar.bz2"
curl --fail --location --retry 3 --silent --show-error \
  "https://github.com/k2-fsa/sherpa-onnx/releases/download/$version/$package.tar.bz2" \
  --output "$archive"
printf '%s  %s\n' "$sha256" "$archive" | shasum -a 256 -c -

libraries=(libsherpa-onnx-c-api.so libonnxruntime.so libc++_shared.so)
for library in "${libraries[@]:0:2}"; do
  tar -xOf "$archive" "$package/lib/$library" > "$stage/$library"
done
cp "$cxx" "$stage/libc++_shared.so"
if [[ -x "$strip_bin" ]]; then
  "$strip_bin" --strip-unneeded "$stage/libc++_shared.so" "$stage/libsherpa-onnx-c-api.so"
fi

for library in "${libraries[@]}"; do
  headers="$("$readelf" --program-headers --wide "$stage/$library")"
  alignments="$(awk '$1 == "LOAD" {print $NF}' <<< "$headers")"
  if [[ -z "$alignments" ]]; then
    echo "Could not verify ELF alignment for $library." >&2
    exit 1
  fi
  while IFS= read -r alignment; do
    if (( alignment < 16384 )); then
      echo "$library is not compatible with 16 KB Android pages." >&2
      exit 1
    fi
  done <<< "$alignments"
done

"$readelf" --dyn-syms --wide "$stage/libsherpa-onnx-c-api.so" |
  awk '$7 == "UND" && $8 ~ /__ndk1/ {print $8}' | LC_ALL=C sort -u > "$stage/required-cxx"
"$readelf" --dyn-syms --wide "$stage/libc++_shared.so" |
  awk '$7 != "UND" {print $8}' | LC_ALL=C sort -u > "$stage/provided-cxx"
if [[ -n "$(LC_ALL=C comm -23 "$stage/required-cxx" "$stage/provided-cxx")" ]]; then
  echo "The Android NDK's libc++_shared.so lacks symbols required by ZipVoice." >&2
  exit 1
fi

mkdir -p "$dest"
for library in "${libraries[@]}"; do
  cp "$stage/$library" "$dest/$library"
done
{
  printf '%s\n' "$sha256"
  cd "$dest" && shasum -a 256 "${libraries[@]}"
} > "$stage/manifest"
mv "$stage/manifest" "$manifest"
echo "Prepared the ZipVoice $version native libraries for $abi."
