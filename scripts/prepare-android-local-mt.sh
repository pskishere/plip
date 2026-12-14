#!/usr/bin/env bash
set -euo pipefail

project_dir="$(cd "$(dirname "$0")/.." && pwd)"
android_main="$project_dir/src-tauri/gen/android/app/src/main"
revision=b12894
source_sha256=acad89a984cb029a9c9d5655a74657af3da1bc8ed25fcf1561dd513ddb7af268
ndk="${ANDROID_NDK_HOME:-${NDK_HOME:-${ANDROID_NDK_LATEST_HOME:-}}}"

if [[ ! -f "$android_main/AndroidManifest.xml" ]]; then
    echo "Initialize the Tauri Android project before building local translation." >&2
    exit 1
fi
if [[ -z "$ndk" || ! -f "$ndk/build/cmake/android.toolchain.cmake" ]]; then
    echo "Set ANDROID_NDK_HOME or NDK_HOME to the Android NDK directory." >&2
    exit 1
fi

readelf=''
strip_bin=''
for candidate in "$ndk"/toolchains/llvm/prebuilt/*/bin/llvm-readelf; do
    if [[ -x "$candidate" ]]; then
        readelf="$candidate"
        candidate_strip="${candidate%llvm-readelf}llvm-strip"
        if [[ -x "$candidate_strip" ]]; then
            strip_bin="$candidate_strip"
        fi
        break
    fi
done
if [[ -z "$readelf" ]]; then
    echo "The Android NDK is missing llvm-readelf." >&2
    exit 1
fi

if [[ "$#" -eq 0 ]]; then
    set -- "${PLIP_ANDROID_OFFLINE_ABI:-arm64-v8a}"
fi
for abi in "$@"; do
    case "$abi" in
        arm64-v8a|x86_64) ;;
        *) echo "Unsupported local translation ABI $abi" >&2; exit 1 ;;
    esac
done

digest_files() {
    python3 - "$@" <<'PY'
import hashlib
import sys

digest = hashlib.sha256()
for filename in sys.argv[1:]:
    with open(filename, 'rb') as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b''):
            digest.update(chunk)
print(digest.hexdigest())
PY
}

verify_library() {
    python3 - "$readelf" "$1" "$2" <<'PY'
import re
import subprocess
import sys

readelf, library, abi = sys.argv[1:]
header = subprocess.check_output([readelf, '-h', library], text=True)
machine = next(line.split(':', 1)[1].strip() for line in header.splitlines() if 'Machine:' in line)
expected = {'arm64-v8a': 'AArch64', 'x86_64': 'Advanced Micro Devices X86-64'}
if machine != expected[abi]:
    sys.exit(f'Unexpected ELF machine for {abi}: {machine}')

headers = subprocess.check_output([readelf, '-Wl', library], text=True)
alignments = [int(line.split()[-1], 16) for line in headers.splitlines() if line.lstrip().startswith('LOAD ')]
if not alignments or min(alignments) < 16384:
    sys.exit(f'{library} requires 16 KB aligned load segments')

dynamic = subprocess.check_output([readelf, '-Wd', library], text=True)
needed = set(re.findall(r'\(NEEDED\).*?\[([^\]]+)\]', dynamic))
unexpected = needed - {'libc.so', 'libdl.so', 'libm.so', 'liblog.so', 'libandroid.so'}
if unexpected:
    sys.exit(f'Unexpected dynamic dependencies for {library}: {", ".join(sorted(unexpected))}')
print(f'{abi}: 16 KB alignment, system dependencies: {", ".join(sorted(needed))}')
PY
}

cache_dir="$project_dir/src-tauri/gen/android/.plip-local-mt"
license_dir="$android_main/assets/plip-local-mt"
build_key="$revision $source_sha256 $(digest_files \
    "$ndk/source.properties" \
    "$project_dir/scripts/prepare-android-local-mt.sh" \
    "$project_dir/src-tauri/android-local-mt/CMakeLists.txt" \
    "$project_dir/src-tauri/android-local-mt/plip_local_mt.cpp")"

missing=()
for abi in "$@"; do
    library="$android_main/jniLibs/$abi/libplip_local_mt.so"
    stamp="$cache_dir/$abi"
    if [[ -z "${PLIP_LLAMA_CPP_SOURCE:-}" && -f "$library" && -f "$stamp" &&
          -f "$license_dir/llama.cpp-LICENSE" && -f "$license_dir/THIRD-PARTY-NOTICES.txt" ]] &&
        [[ "$(cat "$stamp")" == "$build_key $(digest_files "$library")" ]] &&
        verify_library "$library" "$abi"; then
        echo "Reusing the verified $abi local translation library."
    else
        missing+=("$abi")
    fi
done
if [[ "${#missing[@]}" -eq 0 ]]; then
    exit 0
fi

work_dir="$(mktemp -d "${TMPDIR:-/tmp}/plip-android-local-mt.XXXXXX")"
trap 'rm -rf "$work_dir"' EXIT
if [[ -n "${PLIP_LLAMA_CPP_SOURCE:-}" ]]; then
    source_dir="$(cd "$PLIP_LLAMA_CPP_SOURCE" && pwd)"
else
    source_dir="$work_dir/source"
    mkdir -p "$source_dir"
    curl -fL --retry 3 --connect-timeout 15 \
        "https://codeload.github.com/ggml-org/llama.cpp/tar.gz/refs/tags/$revision" \
        -o "$work_dir/source.tar.gz"
    if [[ "$(digest_files "$work_dir/source.tar.gz")" != "$source_sha256" ]]; then
        echo "llama.cpp source SHA-256 mismatch" >&2
        exit 1
    fi
    tar -xzf "$work_dir/source.tar.gz" -C "$source_dir" --strip-components=1
fi

for abi in "${missing[@]}"; do
    build_dir="$work_dir/$abi"
    cmake -S "$project_dir/src-tauri/android-local-mt" -B "$build_dir" \
        -DCMAKE_BUILD_TYPE=Release \
        -DCMAKE_TOOLCHAIN_FILE="$ndk/build/cmake/android.toolchain.cmake" \
        -DANDROID_ABI="$abi" \
        -DANDROID_PLATFORM=24 \
        -DANDROID_STL=c++_static \
        -DANDROID_SUPPORT_FLEXIBLE_PAGE_SIZES=ON \
        -DLLAMA_CPP_SOURCE="$source_dir"
    cmake --build "$build_dir" --target plip_local_mt --parallel "${CMAKE_BUILD_PARALLEL_LEVEL:-4}"
    library="$build_dir/libplip_local_mt.so"
    if [[ -n "$strip_bin" ]]; then
        "$strip_bin" --strip-unneeded "$library"
    fi
    verify_library "$library" "$abi"
    destination="$android_main/jniLibs/$abi"
    mkdir -p "$destination"
    staged_library="$(mktemp "$destination/.plip-local-mt.XXXXXX")"
    cp "$library" "$staged_library"
    chmod 644 "$staged_library"
    mv -f "$staged_library" "$destination/libplip_local_mt.so"
    mkdir -p "$cache_dir"
    if [[ -z "${PLIP_LLAMA_CPP_SOURCE:-}" ]]; then
        printf '%s %s\n' "$build_key" "$(digest_files "$library")" > "$cache_dir/$abi"
    else
        rm -f "$cache_dir/$abi"
    fi
done

mkdir -p "$license_dir"
cp "$source_dir/LICENSE" "$license_dir/llama.cpp-LICENSE"
(
    cd "$source_dir"
    for notice in licenses/LICENSE-* vendor/hash/{xxhash/LICENSE,sha256/LICENSE,rotate-bits/LICENSE.md}; do
        printf '\n--- %s ---\n\n' "$notice"
        cat "$notice"
    done
    printf '\n--- %s ---\n\n' vendor/hash/sha1/sha1.c
    sed -n '2,4p' vendor/hash/sha1/sha1.c
) > "$license_dir/THIRD-PARTY-NOTICES.txt"
