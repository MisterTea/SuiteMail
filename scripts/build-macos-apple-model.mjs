import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Arch } from 'electron-builder';

const run = promisify(execFile);
const source = join(dirname(fileURLToPath(import.meta.url)), '..', 'electron', 'macos', 'AppleModel.swift');

export async function buildMacAppleModel(output) {
  const { stdout: sdk } = await run('xcrun', ['--sdk', 'macosx', '--show-sdk-path']);
  await mkdir(dirname(output), { recursive: true });
  await run('xcrun', ['swiftc', '-sdk', sdk.trim(), '-target', 'arm64-apple-macos26.0', '-parse-as-library', '-O', source, '-o', output]);
}

export default async function packMacAppleModel({ electronPlatformName, arch, appOutDir, packager }) {
  if (electronPlatformName !== 'darwin' || arch !== Arch.arm64) return;
  const output = join(appOutDir, `${packager.appInfo.productFilename}.app`, 'Contents', 'Helpers', 'suitemail-apple-model');
  await buildMacAppleModel(output);
}
