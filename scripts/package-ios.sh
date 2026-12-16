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

auth_args=()
if [[ -n "${ASC_KEY_PATH:-}" || -n "${ASC_API_KEY:-}" || -n "${ASC_ISSUER_ID:-}" ]]; then
  : "${ASC_KEY_PATH:?Set ASC_KEY_PATH when using App Store Connect API authentication}"
  : "${ASC_API_KEY:?Set ASC_API_KEY when using App Store Connect API authentication}"
  : "${ASC_ISSUER_ID:?Set ASC_ISSUER_ID when using App Store Connect API authentication}"
  auth_args=(
    -authenticationKeyPath "$ASC_KEY_PATH"
    -authenticationKeyID "$ASC_API_KEY"
    -authenticationKeyIssuerID "$ASC_ISSUER_ID"
  )
fi

archive_settings=(
  MARKETING_VERSION="$version"
  CURRENT_PROJECT_VERSION="$IOS_BUILD_NUMBER"
)
provisioning_args=(-allowProvisioningUpdates)
if [[ -n "${IOS_PROVISIONING_PROFILE_SPECIFIER:-}" ]]; then
  : "${IOS_CODE_SIGN_IDENTITY:?Set IOS_CODE_SIGN_IDENTITY when using a provisioning profile}"
  : "${IOS_EXPORT_OPTIONS_PLIST:?Set IOS_EXPORT_OPTIONS_PLIST with the manual export settings}"
  archive_settings+=(
    SUITEMAIL_RELEASE_SIGNING_STYLE=Manual
    SUITEMAIL_RELEASE_SIGNING_IDENTITY="$IOS_CODE_SIGN_IDENTITY"
    SUITEMAIL_RELEASE_PROFILE="$IOS_PROVISIONING_PROFILE_SPECIFIER"
  )
  provisioning_args=()
fi
if [[ -n "${APPLE_TEAM_ID:-}" ]]; then
  archive_settings+=(DEVELOPMENT_TEAM="$APPLE_TEAM_ID")
fi
if [[ -n "${SUITEMAIL_GOOGLE_IOS_CLIENT_ID:-}" ]]; then
  archive_settings+=(SUITEMAIL_GOOGLE_IOS_CLIENT_ID="$SUITEMAIL_GOOGLE_IOS_CLIENT_ID")
fi
if [[ -n "${SUITEMAIL_GOOGLE_IOS_REDIRECT_SCHEME:-}" ]]; then
  archive_settings+=(SUITEMAIL_GOOGLE_IOS_REDIRECT_SCHEME="$SUITEMAIL_GOOGLE_IOS_REDIRECT_SCHEME")
fi
if [[ -n "${IOS_CODE_SIGN_IDENTITY:-}" && -z "${IOS_PROVISIONING_PROFILE_SPECIFIER:-}" ]]; then
  archive_settings+=(CODE_SIGN_IDENTITY="$IOS_CODE_SIGN_IDENTITY")
fi

xcodebuild \
  -project ios/App/App.xcodeproj \
  -scheme App \
  -configuration Release \
  -destination 'generic/platform=iOS' \
  -archivePath "$archive" \
  ${provisioning_args[@]+"${provisioning_args[@]}"} \
  ${auth_args[@]+"${auth_args[@]}"} \
  "${archive_settings[@]}" \
  archive

xcodebuild -exportArchive \
  -archivePath "$archive" \
  -exportPath "$output/export" \
  -exportOptionsPlist "${IOS_EXPORT_OPTIONS_PLIST:-ios/ExportOptions.plist}" \
  ${provisioning_args[@]+"${provisioning_args[@]}"} \
  ${auth_args[@]+"${auth_args[@]}"}

ipas=("$output/export/"*.ipa)
if [[ ! -f "${ipas[0]}" ]]; then
  echo "Xcode did not produce an IPA in $output/export." >&2
  exit 1
fi
if [[ -n "${IOS_IPA_MANIFEST_PATH:-}" ]]; then
  printf '%s\n' "${ipas[0]}" > "$IOS_IPA_MANIFEST_PATH"
fi
printf 'Exported %s\n' "${ipas[@]}"
