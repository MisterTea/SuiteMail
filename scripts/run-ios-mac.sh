#!/usr/bin/env bash
# Build the iOS app and run it on an Apple Silicon Mac as "Designed for iPad"
# (default) or "Designed for iPhone".
# For testing iOS code only; Mac users should use the Electron desktop app.
#
#   npm run run:ios-mac      (or: bash scripts/run-ios-mac.sh [ipad])
#   npm run run:iphone-mac   (or: bash scripts/run-ios-mac.sh iphone)
#
# From Xcode instead: open ios/App/App.xcodeproj, pick the App scheme and the
# "My Mac (Designed for iPad)" destination, and press Run.
#
# Requirements (one time):
#   - Xcode > Settings > Accounts is signed in with an Apple ID. Put its team in the
#     gitignored ios/Signing.local.xcconfig as DEVELOPMENT_TEAM = <TEAMID>.
#   - Xcode has registered this Mac as a device (automatic signing does this).
#   - npm run build:ios has produced the device slice of the Rust core.
#
# Why this is not just `open App.app`:
#   macOS refuses to open a raw iphoneos bundle ("incorrect executable format").
#   It has to sit in the wrapper layout macOS uses for iOS apps:
#     X.app/Wrapper/App.app  +  X.app/WrappedBundle -> Wrapper/App.app
#   The inner app must be a development-signed copy whose provisioning profile
#   includes this Mac.
#
# The App scheme uses com.suitemail.app, which is also the Electron bundle ID.
# Quit the desktop app first so LaunchServices can start the iOS wrapper.
set -euo pipefail
cd "$(dirname "$0")/.."

MODE="${1:-ipad}"
case "$MODE" in
  ipad)
    VARIANT="Designed for iPad"
    WRAPPER_NAME="SuiteMail-iOS.app"
    EXTRA_BUILD_ARGS=()
    ;;
  iphone)
    VARIANT="Designed for iPhone"
    WRAPPER_NAME="SuiteMail-iPhone.app"
    # The App target defaults to TARGETED_DEVICE_FAMILY="1,2" (universal), which
    # macOS runs in iPad mode. Override to iPhone-only (1) so macOS launches it
    # as "Designed for iPhone".
    EXTRA_BUILD_ARGS=(TARGETED_DEVICE_FAMILY=1)
    ;;
  *)
    echo "Usage: $0 [ipad|iphone]" >&2
    exit 2
    ;;
esac

DERIVED="${DERIVED_DATA_PATH:-$PWD/ios/DerivedData}"
DEST="${IOS_MAC_DESTINATION:-platform=macOS,arch=arm64,variant=$VARIANT}"

CORE="ios/App/Native/SuiteMailCore.xcframework/ios-arm64/libsupermail_ios.a"
if [[ ! -f "$CORE" ]]; then
  echo "Missing $CORE. Run 'npm run build:ios' first ($VARIANT uses the device slice)." >&2
  exit 1
fi

npx vite build --mode ios
npx cap copy ios

xcodebuild \
  -project ios/App/App.xcodeproj \
  -scheme App \
  -destination "$DEST" \
  -configuration Debug \
  -derivedDataPath "$DERIVED" \
  -allowProvisioningUpdates \
  ${EXTRA_BUILD_ARGS[@]+"${EXTRA_BUILD_ARGS[@]}"} \
  build || {
    echo "Build or signing failed. Check Xcode > Settings > Accounts is signed in and" >&2
    echo "DEVELOPMENT_TEAM is set in ios/Signing.local.xcconfig." >&2
    exit 1
  }

APP="$DERIVED/Build/Products/Debug-iphoneos/App.app"
[[ -d "$APP" ]] || { echo "Missing $APP after build." >&2; exit 1; }
if ! codesign --verify --deep "$APP" 2>/dev/null || [[ ! -f "$APP/embedded.mobileprovision" ]]; then
  echo "$APP is not development-signed with a provisioning profile; macOS will not run it." >&2
  exit 1
fi

# Stop any previous run, then build a fresh wrapper (macOS blocks edits to a launched one).
pkill -f '/Wrapper/App.app/App' 2>/dev/null || true
sleep 1
WRAP_DIR="$DERIVED/Build/Products/MacWrapper"
rm -rf "$WRAP_DIR" 2>/dev/null || WRAP_DIR="$WRAP_DIR-$(date +%s)"
WRAPPER="$WRAP_DIR/$WRAPPER_NAME"
mkdir -p "$WRAPPER/Wrapper"
ditto "$APP" "$WRAPPER/Wrapper/App.app"   # must be a copy, not a symlink
ln -s Wrapper/App.app "$WRAPPER/WrappedBundle"

open -n "$WRAPPER"
echo "Launched $WRAPPER"
