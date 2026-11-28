#!/usr/bin/env node
/**
 * Keep ios/App/CapApp-SPM/Package.swift buildable after `cap sync ios` / `cap update ios`.
 *
 * Capacitor writes `platforms: [.iOS(.v<major>)]`, taking the major from IPHONEOS_DEPLOYMENT_TARGET in the Xcode
 * project (26.0). The generated manifest declares `// swift-tools-version: 5.9`, and PackageDescription 5.9 has no
 * `.v26` ("'v26' is unavailable"), so the Xcode build fails. The string form `.iOS("26.0")` works with every tools
 * version and every Xcode that can target iOS 26, so rewrite to that. The rewrite is idempotent.
 *
 * Runs automatically from the `capacitor:update:after` and `capacitor:sync:after` hooks in package.json, so a bare
 * `npx cap sync ios` is covered too. `--check` only verifies (exit 1 when the manifest still needs the rewrite).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const manifest = resolve(dirname(fileURLToPath(import.meta.url)), "../ios/App/CapApp-SPM/Package.swift");
const check = process.argv.includes("--check");

// `.v26`, or the old minor forms like `.v13_4`.
const generated = /\.iOS\(\.v(\d+)(?:_(\d+))?\)/g;

if (!existsSync(manifest)) {
  if (check) {
    console.error(`fix-ios-spm-platform: ${manifest} not found`);
    process.exit(1);
  }
  process.exit(0);
}

const before = readFileSync(manifest, "utf8");
const after = before.replace(generated, (_match, major, minor) => `.iOS("${major}.${minor ?? "0"}")`);

if (after === before) process.exit(0);
if (check) {
  console.error("fix-ios-spm-platform: Package.swift uses .iOS(.vNN), which Swift tools 5.9 can't build. Run: node scripts/fix-ios-spm-platform.mjs");
  process.exit(1);
}
writeFileSync(manifest, after);
console.log("fix-ios-spm-platform: rewrote platforms to the string form in ios/App/CapApp-SPM/Package.swift");
