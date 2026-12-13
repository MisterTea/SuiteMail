import fs from 'node:fs';
import path from 'node:path';
import { Arch } from 'electron-builder';
import packMacAppleModel from './build-macos-apple-model.mjs';
import {
  buildDesktopProtonBridge,
  desktopBinaryName,
  normalizeGoArch,
  normalizeGoOS,
} from './proton-embedded/build.mjs';

function archToGoArch(arch) {
  if (arch === Arch.arm64) return 'arm64';
  if (arch === Arch.x64) return 'amd64';
  return normalizeGoArch();
}

function platformToGoOS(electronPlatformName) {
  if (electronPlatformName === 'darwin') return 'darwin';
  if (electronPlatformName === 'win32') return 'windows';
  if (electronPlatformName === 'linux') return 'linux';
  return normalizeGoOS(electronPlatformName);
}

export default async function afterPack(context) {
  await packMacAppleModel(context);

  const { electronPlatformName, arch, appOutDir, packager } = context;
  const goos = platformToGoOS(electronPlatformName);
  const goarch = archToGoArch(arch);
  const binName = desktopBinaryName(goos);

  const destination =
    electronPlatformName === 'darwin'
      ? path.join(appOutDir, `${packager.appInfo.productFilename}.app`, 'Contents', 'Helpers', binName)
      : path.join(appOutDir, 'resources', 'proton-bridge', binName);

  // If CI or the developer prebuilt the exact target binary in build/proton-bridge/, reuse it
  // when target matches host; otherwise build fresh for the exact target OS/arch.
  const prebuilt = path.join(process.cwd(), 'build', 'proton-bridge', binName);
  const matchesHost = goos === normalizeGoOS() && goarch === normalizeGoArch();
  if (process.env.PROTON_BRIDGE_PREBUILT === '1' && matchesHost && fs.existsSync(prebuilt)) {
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(prebuilt, destination);
    if (goos !== 'windows') fs.chmodSync(destination, 0o755);
    const license = path.join(path.dirname(prebuilt), 'proton-bridge-LICENSE.txt');
    if (fs.existsSync(license)) {
      // codesign rejects non-code files in Contents/Helpers, so keep the license in Resources on macOS.
      const licenseDir =
        electronPlatformName === 'darwin'
          ? path.join(path.dirname(path.dirname(destination)), 'Resources')
          : path.dirname(destination);
      fs.copyFileSync(license, path.join(licenseDir, 'proton-bridge-LICENSE.txt'));
    }
    return;
  }

  buildDesktopProtonBridge({ goos, goarch, output: destination });
}
