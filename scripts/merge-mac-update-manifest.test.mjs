import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createRequire } from "node:module";
import {
  formatUpdateManifest,
  mergeMacUpdateManifestFiles,
  mergeMacUpdateManifests,
  parseUpdateManifest,
} from "./merge-mac-update-manifest.mjs";

const require = createRequire(import.meta.url);
const { serializeToYaml } = require("builder-util");
const { load: loadYaml } = require("js-yaml");
const { MacUpdater } = require("electron-updater/out/MacUpdater.js");
const { findFile, parseUpdateInfo, resolveFiles } = require("electron-updater/out/providers/Provider.js");

const arm64 = {
  version: "0.1.17",
  files: [
    { url: "SuiteMail-0.1.17-mac-arm64.zip", sha512: "armzip+/=", size: 11 },
    { url: "SuiteMail-0.1.17-mac-arm64.dmg", sha512: "armdmg+/=", size: 22 },
  ],
  path: "SuiteMail-0.1.17-mac-arm64.zip",
  sha512: "armzip+/=",
  releaseDate: "2026-11-29T17:05:46.000Z",
};
const x64 = {
  version: "0.1.17",
  files: [
    { url: "SuiteMail-0.1.17-mac-x64.zip", sha512: "x64zip+/=", size: 33 },
    { url: "SuiteMail-0.1.17-mac-x64.dmg", sha512: "x64dmg+/=", size: 44 },
  ],
  path: "SuiteMail-0.1.17-mac-x64.zip",
  sha512: "x64zip+/=",
  releaseDate: "2026-11-29T18:00:00.000Z",
};

test("parses the YAML electron-builder writes for one architecture", () => {
  const parsed = parseUpdateManifest(serializeToYaml(arm64, false, true));
  assert.deepEqual(parsed.files, arm64.files);
  assert.equal(parsed.version, arm64.version);
  assert.equal(parsed.path, arm64.path);
  assert.equal(parsed.sha512, arm64.sha512);
  assert.equal(parsed.releaseDate, arm64.releaseDate);
});

test("merges arm64 and x64 into the latest-mac.yml electron-updater requests", () => {
  const merged = mergeMacUpdateManifests([
    parseUpdateManifest(serializeToYaml(arm64, false, true)),
    parseUpdateManifest(serializeToYaml(x64, false, true)),
  ]);
  assert.equal(merged.version, "0.1.17");
  assert.deepEqual(merged.files.map((file) => file.url), [
    "SuiteMail-0.1.17-mac-x64.zip",
    "SuiteMail-0.1.17-mac-arm64.zip",
    "SuiteMail-0.1.17-mac-x64.dmg",
    "SuiteMail-0.1.17-mac-arm64.dmg",
  ]);
  assert.equal(merged.path, "SuiteMail-0.1.17-mac-x64.zip");
  assert.equal(merged.sha512, "x64zip+/=");
  assert.equal(merged.releaseDate, x64.releaseDate);

  const info = parseUpdateInfo(formatUpdateManifest(merged), "latest-mac.yml", "latest-mac.yml");
  assert.deepEqual(loadYaml(formatUpdateManifest(merged)), info);
  const base = "https://github.com/MisterTea/SuiteMail/releases/download/v0.1.17/";
  const resolved = resolveFiles(info, new URL(base));
  const armFiles = MacUpdater.filterFilesForArch(resolved, true);
  const intelFiles = MacUpdater.filterFilesForArch(resolved, false);
  assert.equal(findFile(armFiles, "zip", ["pkg", "dmg"]).info.url, "SuiteMail-0.1.17-mac-arm64.zip");
  assert.equal(findFile(intelFiles, "zip", ["pkg", "dmg"]).info.url, "SuiteMail-0.1.17-mac-x64.zip");
  assert.equal(armFiles.some((file) => file.info.url.includes("x64")), false);
  assert.equal(intelFiles.some((file) => file.info.url.includes("arm64")), false);
});

test("rejects a merged manifest that does not cover both architectures", () => {
  assert.throws(
    () => mergeMacUpdateManifests([arm64, { ...arm64, releaseDate: x64.releaseDate }]),
    /arm64 and x64/,
  );
});

test("rejects mismatched versions and checksums", () => {
  assert.throws(() => mergeMacUpdateManifests([arm64, { ...x64, version: "0.1.18" }]), /disagree on version/);
  const conflict = {
    ...x64,
    files: [{ ...x64.files[0], sha512: "different" }, x64.files[1]],
  };
  assert.throws(() => mergeMacUpdateManifests([x64, conflict]), /sha512/);
});

test("checks that every named asset exists before the release is published", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "suitemail-mac-yml-"));
  try {
    const armPath = path.join(dir, "latest-mac-arm64.yml");
    const x64Path = path.join(dir, "latest-mac-x64.yml");
    fs.writeFileSync(armPath, serializeToYaml(arm64, false, true));
    fs.writeFileSync(x64Path, serializeToYaml(x64, false, true));
    assert.throws(
      () => mergeMacUpdateManifestFiles([armPath, x64Path], { assetsDir: dir }),
      /SuiteMail-0.1.17-mac-x64.zip/,
    );
    for (const file of [...arm64.files, ...x64.files]) fs.writeFileSync(path.join(dir, file.url), "pkg");
    const merged = mergeMacUpdateManifestFiles([armPath, x64Path], { assetsDir: dir });
    assert.equal(merged.files.length, 4);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
