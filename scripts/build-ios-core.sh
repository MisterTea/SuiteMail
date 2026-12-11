#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

# `cap sync` writes .iOS(.v26), unavailable in a Swift 5.9 manifest. The capacitor:sync:after hook already fixes it;
# this keeps the script safe when run on its own after a sync that skipped the hook.
node scripts/fix-ios-spm-platform.mjs

export IPHONEOS_DEPLOYMENT_TARGET=26.0
export RUSTC="$(rustup which rustc)"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$PWD/target}"
mkdir -p "$CARGO_TARGET_DIR" ios/App/Native
CARGO_TARGET_DIR="$(cd "$CARGO_TARGET_DIR" && pwd)"
rustup run stable cargo build --locked --release -p supermail_ios \
  --target aarch64-apple-ios --target aarch64-apple-ios-sim

framework=ios/App/Native/SuiteMailCore.xcframework
rm -rf "$framework"
xcodebuild -create-xcframework \
  -library "$CARGO_TARGET_DIR/aarch64-apple-ios/release/libsupermail_ios.a" -headers crates/supermail-ios/include \
  -library "$CARGO_TARGET_DIR/aarch64-apple-ios-sim/release/libsupermail_ios.a" -headers crates/supermail-ios/include \
  -output "$framework"

node scripts/proton-embedded/build.mjs --target ios
