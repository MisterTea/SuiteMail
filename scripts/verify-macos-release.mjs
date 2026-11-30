import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

export default function verifyMacRelease({ appOutDir, packager }) {
  const app = join(appOutDir, `${packager.appInfo.productFilename}.app`);
  execFileSync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', app], { stdio: 'inherit' });
  // Electron Builder 26 can skip notarization even when mac.notarize is true.
  execFileSync('xcrun', ['stapler', 'validate', app], { stdio: 'inherit' });
}
