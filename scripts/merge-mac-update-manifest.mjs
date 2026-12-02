import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Merge the per-architecture latest-mac.yml files electron-builder writes.
 * macOS arm64 and x64 are packaged in separate jobs, so each manifest lists only
 * that architecture. electron-updater requests one latest-mac.yml and picks the
 * zip whose name matches the Mac it is running on.
 */
export function mergeMacUpdateManifests(manifests) {
  if (!Array.isArray(manifests) || manifests.length === 0) {
    throw new Error("No macOS updater manifests to merge");
  }

  const version = manifests[0].version;
  if (typeof version !== "string" || version.length === 0) {
    throw new Error("Updater manifest is missing a version");
  }

  const filesByUrl = new Map();
  for (const manifest of manifests) {
    if (manifest.version !== version) {
      throw new Error(`Updater manifests disagree on version (${version} vs ${manifest.version})`);
    }
    if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
      throw new Error(`Updater manifest for ${version} has no files`);
    }
    for (const file of manifest.files) {
      const normalized = normalizeFile(file);
      const existing = filesByUrl.get(normalized.url);
      if (existing && existing.sha512 !== normalized.sha512) {
        throw new Error(`Updater file ${normalized.url} has two different sha512 checksums`);
      }
      filesByUrl.set(normalized.url, { ...existing, ...normalized });
    }
  }

  const files = [...filesByUrl.values()].sort(compareUpdateFiles);
  const zip = files.find((file) => file.url.endsWith(".zip"));
  if (!zip) {
    throw new Error("macOS updater manifest has no zip. electron-updater installs from the zip");
  }
  if (manifests.length > 1) {
    const arches = new Set(files.filter((file) => file.url.endsWith(".zip")).map(archOf));
    if (!arches.has("arm64") || !arches.has("x64")) {
      throw new Error(`Merged latest-mac.yml must include arm64 and x64 zips (found ${[...arches].join(", ") || "none"})`);
    }
  }

  const releaseDates = manifests.map((manifest) => manifest.releaseDate).filter((date) => typeof date === "string");
  const merged = {
    version,
    files,
    path: zip.url,
    sha512: zip.sha512,
  };
  if (releaseDates.length > 0) merged.releaseDate = releaseDates.sort().at(-1);
  return merged;
}

export function parseUpdateManifest(text) {
  const manifest = { files: [] };
  let current = null;
  for (const line of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const item = line.match(/^ {2}- ([A-Za-z0-9_]+):\s*(.*)$/);
    if (item) {
      current = {};
      manifest.files.push(current);
      current[item[1]] = parseScalar(item[2]);
      continue;
    }
    const nested = line.match(/^ {4}([A-Za-z0-9_]+):\s*(.*)$/);
    if (nested) {
      if (!current) throw new Error(`Updater manifest key is outside a file entry: ${line}`);
      current[nested[1]] = parseScalar(nested[2]);
      continue;
    }
    const top = line.match(/^([A-Za-z0-9_]+):\s*(.*)$/);
    if (!top) throw new Error(`Cannot parse updater manifest line: ${line}`);
    if (top[1] === "files") {
      if (top[2].trim() !== "") throw new Error("Updater manifest files must be a list");
      current = null;
      continue;
    }
    current = null;
    manifest[top[1]] = parseScalar(top[2]);
  }
  return manifest;
}

export function formatUpdateManifest(manifest) {
  const lines = [`version: ${scalar(manifest.version)}`, "files:"];
  for (const file of manifest.files) {
    lines.push(`  - url: ${scalar(file.url)}`);
    lines.push(`    sha512: ${scalar(file.sha512)}`);
    if (file.size != null) lines.push(`    size: ${file.size}`);
    if (file.blockMapSize != null) lines.push(`    blockMapSize: ${file.blockMapSize}`);
  }
  lines.push(`path: ${scalar(manifest.path)}`);
  lines.push(`sha512: ${scalar(manifest.sha512)}`);
  if (manifest.releaseDate) lines.push(`releaseDate: ${scalar(manifest.releaseDate)}`);
  return `${lines.join("\n")}\n`;
}

export function mergeMacUpdateManifestFiles(inputPaths, { assetsDir } = {}) {
  const manifests = inputPaths.map((file) => parseUpdateManifest(fs.readFileSync(file, "utf8")));
  const merged = mergeMacUpdateManifests(manifests);
  if (assetsDir) {
    for (const file of merged.files) {
      if (!fs.existsSync(path.join(assetsDir, file.url))) {
        throw new Error(`latest-mac.yml refers to ${file.url}, which is not in ${assetsDir}`);
      }
    }
  }
  return merged;
}

function normalizeFile(file) {
  if (!file || typeof file.url !== "string" || typeof file.sha512 !== "string" || file.sha512.length === 0) {
    throw new Error("Updater manifest file is missing url or sha512");
  }
  if (file.url.includes("/") || file.url.includes("\\") || file.url.includes("://")) {
    throw new Error(`Updater file url must be a release asset name: ${file.url}`);
  }
  const normalized = { url: file.url, sha512: file.sha512 };
  if (file.size != null) normalized.size = Number(file.size);
  if (file.blockMapSize != null) normalized.blockMapSize = Number(file.blockMapSize);
  return normalized;
}

function archOf(file) {
  if (file.url.includes("arm64")) return "arm64";
  if (file.url.includes("x64") || file.url.includes("x86_64")) return "x64";
  return "other";
}

function compareUpdateFiles(a, b) {
  const kind = (url) => (url.endsWith(".zip") ? 0 : 1);
  // x64 before arm64, matching electron-builder's arch order for the legacy path field.
  const arch = (url) => (url.includes("arm64") ? 2 : url.includes("universal") ? 0 : 1);
  return kind(a.url) - kind(b.url) || arch(a.url) - arch(b.url) || a.url.localeCompare(b.url);
}

function parseScalar(raw) {
  const value = raw.trim();
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replace(/''/g, "'");
  if (value.startsWith('"') && value.endsWith('"')) return JSON.parse(value);
  if (/^-?\d+$/.test(value)) return Number(value);
  return value;
}

function scalar(value) {
  if (typeof value === "number") return String(value);
  const text = String(value);
  if (/^[A-Za-z0-9.+/=_-]+$/.test(text)) return text;
  return `'${text.replace(/'/g, "''")}'`;
}

function main() {
  const args = process.argv.slice(2);
  let out = "";
  let assetsDir = "";
  const inputs = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--out") out = args[++i] ?? "";
    else if (arg === "--assets-dir") assetsDir = args[++i] ?? "";
    else if (arg.startsWith("-")) throw new Error(`Unknown argument ${arg}`);
    else inputs.push(arg);
  }
  if (!out || inputs.length === 0) {
    throw new Error("Usage: merge-mac-update-manifest.mjs --out latest-mac.yml [--assets-dir dir] <manifest> [manifest...]");
  }
  const merged = mergeMacUpdateManifestFiles(inputs, { assetsDir: assetsDir || undefined });
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.writeFileSync(out, formatUpdateManifest(merged));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
