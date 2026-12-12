#!/usr/bin/env bash
# Build the offline voice runtime for the iOS simulator.
#
# The phone's runtime ships in the repository's build folder, but the
# simulator needs its own slice: a build for the phone cannot be linked
# into a simulator binary. Upstream does not publish a simulator build of
# sherpa-onnx, so it is built here from the same sources the phone's
# runtime was built from.
set -euo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
externals="$script_dir/../src-tauri/gen/apple/Externals"
target_dir="$externals/sherpa-ios-simulator"
sherpa_version=v1.13.8
onnxruntime_version=1.28.2
source_sha256=b0374cc56dbc186d442ae73d5de743bb092470b640c4c50ce7b029044c0c4fa8

valid_runtime() {
  [[ -f "$target_dir/libsherpa-onnx-ios.a" ]] &&
    [[ -f "$target_dir/libonnxruntime.a" ]] &&
    [[ -f "$target_dir/.plip-build-key" ]] &&
    [[ $(<"$target_dir/.plip-build-key") == "$sherpa_version $onnxruntime_version" ]]
}

if valid_runtime; then
  exit 0
fi

mkdir -p -- "$externals"
if [[ ${1:-} != --locked ]]; then
  exec /usr/bin/lockf -k -t 1800 "$externals/.plip-ios-sherpa-sim.lock" bash "$script_dir/prepare-ios-zipvoice-simulator.sh" --locked
fi

export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.pyenv/shims"
if ! command -v cmake >/dev/null; then
  printf '%s\n' 'CMake is required to prepare the iOS offline voice runtime.' >&2
  exit 1
fi

work_dir=$(mktemp -d /tmp/plip-ios-sherpa-sim.XXXXXX)
stage_dir=$(mktemp -d "$externals/.plip-ios-sherpa-sim.XXXXXX")
cleanup() {
  rm -rf -- "$work_dir" "$stage_dir"
}
trap cleanup EXIT

# The sherpa sources.
curl --fail --silent --show-error --location --retry 3 --retry-delay 1 --connect-timeout 15 --max-time 300 \
  "https://codeload.github.com/k2-fsa/sherpa-onnx/tar.gz/refs/tags/$sherpa_version" -o "$work_dir/source.tar.gz"
printf '%s  %s\n' "$source_sha256" "$work_dir/source.tar.gz" | shasum -a 256 -c -
mkdir -- "$work_dir/source"
tar -xzf "$work_dir/source.tar.gz" --strip-components=1 -C "$work_dir/source"

# The runtime the sources are built against.
curl --fail --silent --show-error --location --retry 3 --retry-delay 1 --connect-timeout 15 --max-time 600 \
  "https://github.com/csukuangfj/onnxruntime-libs/releases/download/v${onnxruntime_version}/onnxruntime-ios-static-xcframework-${onnxruntime_version}.xcframework.zip" \
  -o "$work_dir/onnxruntime.zip"
unzip -q "$work_dir/onnxruntime.zip" -d "$work_dir"

(
  cd -- "$work_dir/source"
  export SHERPA_ONNXRUNTIME_LIB_DIR="$work_dir/onnxruntime.xcframework/ios-arm64_x86_64-simulator"
  export SHERPA_ONNXRUNTIME_INCLUDE_DIR="$work_dir/onnxruntime.xcframework/ios-arm64_x86_64-simulator/onnxruntime.framework/Headers"
  cmake \
    -DBUILD_PIPER_PHONMIZE_EXE=OFF \
    -DBUILD_PIPER_PHONMIZE_TESTS=OFF \
    -DBUILD_ESPEAK_NG_EXE=OFF \
    -DBUILD_ESPEAK_NG_TESTS=OFF \
    -S . \
    -DCMAKE_TOOLCHAIN_FILE=./toolchains/ios.toolchain.cmake \
    -DPLATFORM=SIMULATORARM64 \
    -DENABLE_BITCODE=0 \
    -DENABLE_ARC=1 \
    -DENABLE_VISIBILITY=0 \
    -DCMAKE_BUILD_TYPE=Release \
    -DBUILD_SHARED_LIBS=OFF \
    -DSHERPA_ONNX_ENABLE_PYTHON=OFF \
    -DSHERPA_ONNX_ENABLE_BINARY=OFF \
    -DSHERPA_ONNX_ENABLE_TESTS=OFF \
    -DSHERPA_ONNX_ENABLE_CHECK=OFF \
    -DSHERPA_ONNX_ENABLE_PORTAUDIO=OFF \
    -DSHERPA_ONNX_ENABLE_JNI=OFF \
    -DSHERPA_ONNX_ENABLE_C_API=ON \
    -DSHERPA_ONNX_ENABLE_WEBSOCKET=OFF \
    -DDEPLOYMENT_TARGET=13.0 \
    -B build/simulator_arm64
  cmake --build build/simulator_arm64 -j "$(sysctl -n hw.ncpu)"
)

# One archive, because the linker will not take a fat archive with the
# same architecture twice.
libtool -static -o "$stage_dir/libsherpa-onnx-ios.a" \
  "$work_dir/source/build/simulator_arm64/lib/libkaldi-native-fbank-core.a" \
  "$work_dir/source/build/simulator_arm64/lib/libkissfft-float.a" \
  "$work_dir/source/build/simulator_arm64/lib/libsherpa-onnx-c-api.a" \
  "$work_dir/source/build/simulator_arm64/lib/libsherpa-onnx-core.a" \
  "$work_dir/source/build/simulator_arm64/lib/libsherpa-onnx-fstfar.a" \
  "$work_dir/source/build/simulator_arm64/lib/libsherpa-onnx-fst.a" \
  "$work_dir/source/build/simulator_arm64/lib/libsherpa-onnx-kaldifst-core.a" \
  "$work_dir/source/build/simulator_arm64/lib/libkaldi-decoder-core.a" \
  "$work_dir/source/build/simulator_arm64/lib/libucd.a" \
  "$work_dir/source/build/simulator_arm64/lib/libpiper_phonemize.a" \
  "$work_dir/source/build/simulator_arm64/lib/libespeak-ng.a" \
  "$work_dir/source/build/simulator_arm64/lib/libssentencepiece_core.a"

cp -- "$work_dir/onnxruntime.xcframework/ios-arm64_x86_64-simulator/onnxruntime.framework/onnxruntime" \
  "$stage_dir/libonnxruntime.a"

# The libraries have to belong to the simulator, or the linker refuses
# them. The runtime holds both simulator architectures, so only the
# arm64 one has to be there.
for library in "$stage_dir/libsherpa-onnx-ios.a" "$stage_dir/libonnxruntime.a"; do
  if ! lipo -info "$library" | grep -q 'arm64'; then
    printf '%s\n' "The built runtime has no arm64 slice: $library" >&2
    exit 1
  fi
done
# The runtime has to be the simulator's, not the phone's: a phone
# object cannot be linked into a simulator binary. The archive holds
# the objects, so one of them shows the platform it was built for.
check_dir=$(mktemp -d /tmp/plip-ios-sherpa-check.XXXXXX)
(
  cd -- "$check_dir"
  ar -x "$stage_dir/libsherpa-onnx-ios.a"
  # One object is enough: they were all built the same way.
  object=$(ls ./*.o | head -1)
  if ! otool -l "$object" | grep -A3 'LC_BUILD_VERSION' | grep -q 'platform 7'; then
    printf '%s\n' 'The built runtime is not a simulator build.' >&2
    exit 1
  fi
)
rm -rf -- "$check_dir"

rm -rf -- "$target_dir"
mv -- "$stage_dir" "$target_dir"
printf '%s %s\n' "$sherpa_version" "$onnxruntime_version" >"$target_dir/.plip-build-key"
printf '%s\n' "The iOS simulator offline voice runtime is ready."
