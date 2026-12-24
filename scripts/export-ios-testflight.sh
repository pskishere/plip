#!/usr/bin/env bash
# Sign and export the iOS archive for TestFlight.
#
# Two ways to sign are supported, and the first one that works is
# used:
#
#  - The cloud signs it. The App Store Connect key asks Apple's cloud
#    to sign, and the cloud makes the profile it needs. This needs a key
#    that is allowed to make profiles.
#  - A certificate on this machine signs it. The private key of the
#    distribution certificate has to be in the keychain, or in a file
#    that is imported into it.
#
# The signing style "automatic" leaves the choice to Xcode, so the
# export succeeds with whichever of the two is available.
set -euo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
root=$(cd -- "$script_dir/.." && pwd)

archive="$root/src-tauri/gen/apple/build/plip_iOS.xcarchive"
export_dir="$root/src-tauri/gen/apple/build/export"

if [[ ! -d "$archive" ]]; then
  printf '%s\n' "The archive is missing: $archive" >&2
  exit 1
fi

if [[ -z "${APPLE_API_KEY_PATH:-}" ]]; then
  printf '%s\n' 'The App Store Connect key is missing (APPLE_API_KEY_PATH).' >&2
  exit 1
fi

# A certificate that is handed over as a file is put into the keychain
# first, so the export can use it.
if [[ -n "${APPLE_DISTRIBUTION_P12:-}" && -f "${APPLE_DISTRIBUTION_P12}" ]]; then
  password="${APPLE_DISTRIBUTION_P12_PASSWORD:-}"
  security import "${APPLE_DISTRIBUTION_P12}" \
    -k "$HOME/Library/Keychains/login.keychain-db" \
    -P "$password" \
    -T /usr/bin/codesign \
    -T /usr/bin/security \
    >/dev/null
  # The certificate has to be trusted, or the export refuses it.
  security set-key-partition-list \
    -S apple-tool:,apple:,codesign: \
    -s -k "$password" \
    "$HOME/Library/Keychains/login.keychain-db" >/dev/null 2>&1 || true
  security unlock-keychain -p "$password" "$HOME/Library/Keychains/login.keychain-db" || true
  printf '%s\n' 'The distribution certificate is in the keychain.'
fi

mkdir -p -- "$export_dir"
rm -rf -- "${export_dir:?}"/*

# The build number has to be a number, and it has to be the same in
# the archive and in the app inside it. The archive is made with the
# number that was asked for, but the app keeps the version of the
# project when the archive was made, and App Store Connect refuses a
# package whose two halves disagree.
if [[ -n "${PLIP_IOS_BUNDLE_VERSION:-}" ]]; then
  plutil -replace ApplicationProperties.CFBundleVersion \
    -string "$PLIP_IOS_BUNDLE_VERSION" "$archive/Info.plist"
  plutil -replace CFBundleVersion \
    -string "$PLIP_IOS_BUNDLE_VERSION" \
    "$archive/Products/Applications/Plip.app/Info.plist"
fi

# The method "app-store-connect" is the one that produces a package
# TestFlight accepts. The signing style "automatic" lets Xcode choose
# between the cloud and the certificates on this machine.
cat >"$export_dir/ExportOptions.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>method</key>
	<string>app-store-connect</string>
	<key>signingStyle</key>
	<string>automatic</string>
	<key>teamID</key>
	<string>${APPLE_TEAM_ID:-}</string>
	<key>destination</key>
	<string>upload</string>
	<key>uploadSymbols</key>
	<true/>
	<key>manageAppVersionAndBuildNumber</key>
	<false/>
</dict>
</plist>
PLIST

# The destination "upload" makes Xcode hand the package to App Store
# Connect itself, with the key that is named here.
# A build machine has no Xcode account of its own, so the export is
# told about the key when there is one to tell it about. Without it
# xcodebuild looks for an account to sign with and fails with "Failed to
# Use Accounts". The key only helps when it may use the certificates of
# the team, so the choice is left to the caller.
auth_args=()
if [[ "${PLIP_APPLE_USE_AUTH_KEY:-0}" == "1" \
      && -n "${APPLE_API_KEY_PATH:-}" \
      && -n "${APPLE_API_KEY:-}" \
      && -n "${APPLE_API_ISSUER:-}" ]]; then
  auth_args=(
    -authenticationKeyPath "$APPLE_API_KEY_PATH"
    -authenticationKeyID "${APPLE_API_KEY:-}"
    -authenticationKeyIssuerID "${APPLE_API_ISSUER:-}"
  )
fi

# The cloud only signs the package when the key may make certificates
# and profiles. When it may not, the export fails with "Cloud signing
# permission error" and "No profiles for ... were found", and the whole
# run is lost. A machine that has an Xcode account of its own can sign
# without the cloud, so the cloud is only tried first when it is asked
# for, and the local account is the way out otherwise.
if [[ "${PLIP_APPLE_USE_AUTH_KEY:-0}" != "1" ]]; then
  auth_args=()
fi

xcodebuild -exportArchive \
	-archivePath "$archive" \
	-exportOptionsPlist "$export_dir/ExportOptions.plist" \
	-exportPath "$export_dir" \
	-allowProvisioningUpdates \
	${auth_args[@]+"${auth_args[@]}"}
