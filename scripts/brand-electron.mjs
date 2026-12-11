import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const defaultRootDir = path.resolve(__dirname, '..');

function getElectronVersion(rootDir) {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(rootDir, 'node_modules', 'electron', 'package.json'), 'utf8'),
    );
    return pkg.version || 'unknown';
  } catch {
    return 'unknown';
  }
}

function getStockMacApp(rootDir) {
  const electronDist = path.join(rootDir, 'node_modules', 'electron', 'dist');
  const stock = path.join(electronDist, 'Electron.app');
  if (fs.existsSync(stock)) return stock;
  // Backward compatibility if an older postinstall already renamed Electron.app in-place.
  const legacy = path.join(electronDist, 'SuiteMail.app');
  if (fs.existsSync(legacy)) return legacy;
  return null;
}

/**
 * Create/update a branded dev copy of Electron.app at build/dev/SuiteMail.app on macOS
 * without mutating node_modules/electron/dist.
 *
 * Keeps CFBundleExecutable and Contents/MacOS/Electron named "Electron" so Electron
 * preserves app.isPackaged === false and process.defaultApp === true in dev mode,
 * while macOS displays "SuiteMail" in the menu bar, Dock, Notifications, and Keychain.
 */
export function ensureBrandedDevElectronMac(rootDir = defaultRootDir) {
  if (process.platform !== 'darwin') return null;

  const sourceApp = getStockMacApp(rootDir);
  if (!sourceApp) return null;

  const devDir = path.join(rootDir, 'build', 'dev');
  const appPath = path.join(devDir, 'SuiteMail.app');
  const execPath = path.join(appPath, 'Contents', 'MacOS', 'Electron');
  const markerPath = path.join(devDir, '.electron-brand-version');
  const expectedMarker = `${getElectronVersion(rootDir)}:v2`;

  let changed = false;

  const needsClone =
    !fs.existsSync(execPath) ||
    !fs.existsSync(markerPath) ||
    fs.readFileSync(markerPath, 'utf8').trim() !== expectedMarker;

  if (needsClone) {
    fs.mkdirSync(devDir, { recursive: true });
    fs.rmSync(appPath, { recursive: true, force: true });
    try {
      // APFS copy-on-write clone (instant, minimal disk usage).
      execFileSync('cp', ['-Rc', sourceApp, appPath], { stdio: 'ignore' });
    } catch {
      execFileSync('cp', ['-R', sourceApp, appPath], { stdio: 'ignore' });
    }
    // If cloning from a legacy in-place branded bundle, restore executable name to Electron.
    const legacyExec = path.join(appPath, 'Contents', 'MacOS', 'SuiteMail');
    if (!fs.existsSync(execPath) && fs.existsSync(legacyExec)) {
      fs.renameSync(legacyExec, execPath);
    }
    changed = true;
  }

  // Update Info.plist display metadata while keeping CFBundleExecutable = Electron
  const plistPath = path.join(appPath, 'Contents', 'Info.plist');
  if (fs.existsSync(plistPath)) {
    let plist = fs.readFileSync(plistPath, 'utf8');
    const originalPlist = plist;

    plist = plist.replace(
      /<key>CFBundleDisplayName<\/key>\s*<string>[^<]*<\/string>/,
      '<key>CFBundleDisplayName</key>\n\t<string>SuiteMail</string>',
    );
    plist = plist.replace(
      /<key>CFBundleName<\/key>\s*<string>[^<]*<\/string>/,
      '<key>CFBundleName</key>\n\t<string>SuiteMail</string>',
    );
    plist = plist.replace(
      /<key>CFBundleIdentifier<\/key>\s*<string>[^<]*<\/string>/,
      '<key>CFBundleIdentifier</key>\n\t<string>com.suitemail.app</string>',
    );
    plist = plist.replace(
      /<key>CFBundleExecutable<\/key>\s*<string>[^<]*<\/string>/,
      '<key>CFBundleExecutable</key>\n\t<string>Electron</string>',
    );

    if (plist !== originalPlist) {
      fs.writeFileSync(plistPath, plist, 'utf8');
      changed = true;
    }
  }

  // Update dock icon in bundle resources
  const icnsSource = path.join(rootDir, 'electron', 'icons', 'icon.icns');
  const icnsDest = path.join(appPath, 'Contents', 'Resources', 'electron.icns');
  if (fs.existsSync(icnsSource)) {
    try {
      const srcBuf = fs.readFileSync(icnsSource);
      const destBuf = fs.existsSync(icnsDest) ? fs.readFileSync(icnsDest) : null;
      if (!destBuf || !srcBuf.equals(destBuf)) {
        fs.writeFileSync(icnsDest, srcBuf);
        changed = true;
      }
    } catch (err) {
      console.warn('[brand-electron] Could not copy icon.icns:', err.message);
    }
  }

  if (changed) {
    try {
      execSync(`codesign --force --deep --sign - "${appPath}"`, { stdio: 'ignore' });
    } catch { /* ignore */ }
    try {
      execFileSync('touch', [appPath], { stdio: 'ignore' });
    } catch { /* ignore */ }
    const lsregister = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
    if (fs.existsSync(lsregister)) {
      try {
        execFileSync(lsregister, ['-f', appPath], { stdio: 'ignore' });
      } catch { /* ignore */ }
    }
    fs.writeFileSync(markerPath, `${expectedMarker}\n`, 'utf8');
    console.log(`[brand-electron] Prepared branded dev app at ${appPath}`);
  }

  return fs.existsSync(execPath) ? execPath : null;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  ensureBrandedDevElectronMac();
}
