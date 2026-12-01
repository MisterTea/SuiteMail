#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ ! "${IOS_BUILD_NUMBER:-}" =~ ^[1-9][0-9]*$ ]]; then
  echo "Set IOS_BUILD_NUMBER to a positive integer greater than the last uploaded build number." >&2
  exit 1
fi

version="$(node -p 'require("./package.json").version')"
output_root="$PWD/ios/App/output"
mkdir -p "$output_root"
output="$(mktemp -d "$output_root/SuiteMail-$version-$IOS_BUILD_NUMBER.XXXXXX")"
archive="$output/SuiteMail.xcarchive"

npm run build:ios
xcodebuild \
  -project ios/App/App.xcodeproj \
  -scheme App \
  -configuration Release \
  -destination 'generic/platform=iOS' \
  -archivePath "$archive" \
  -allowProvisioningUpdates \
  MARKETING_VERSION="$version" \
  CURRENT_PROJECT_VERSION="$IOS_BUILD_NUMBER" \
  archive

xcodebuild -exportArchive \
  -archivePath "$archive" \
  -exportPath "$output/export" \
  -exportOptionsPlist ios/ExportOptions.plist \
  -allowProvisioningUpdates

ipas=("$output/export/"*.ipa)
if [[ ! -f "${ipas[0]}" ]]; then
  echo "Xcode did not produce an IPA in $output/export." >&2
  exit 1
fi
printf 'Exported %s\n' "${ipas[@]}"
