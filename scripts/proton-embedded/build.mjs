import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultRoot = path.resolve(__dirname, '..', '..');

function stageBridge(root, { mobileLimits = false, mode = 'desktop' } = {}) {
  const bridge = path.join(root, 'submodules/proton-bridge');
  const embedded = path.join(root, 'scripts/proton-embedded');
  if (!fs.existsSync(path.join(bridge, 'go.mod'))) {
    throw new Error('Initialize submodules/proton-bridge before building embedded Proton Bridge.');
  }

  const stage = fs.mkdtempSync(path.join(os.tmpdir(), `suitemail-proton-${mode}-`));
  try {
    fs.cpSync(bridge, stage, {
      recursive: true,
      filter: (source) => path.basename(source) !== '.git',
    });

    // Replace platform keychain helpers with a no-op stub because SuiteMail supplies
    // the 32-byte vault key directly from OS secure storage (safeStorage / Keychain).
    const keychainDir = path.join(stage, 'pkg/keychain');
    for (const name of ['helper_darwin.go', 'helper_linux.go', 'helper_dbus_linux.go', 'helper_windows.go']) {
      const file = path.join(keychainDir, name);
      if (fs.existsSync(file)) fs.rmSync(file);
    }
    fs.copyFileSync(path.join(embedded, 'keychain.go'), path.join(keychainDir, 'helper_embedded.go'));

    // Disable Bridge's own auto-updater check (updates are managed by SuiteMail).
    const bridgeFile = path.join(stage, 'internal/bridge/bridge.go');
    const bridgeSource = fs.readFileSync(bridgeFile, 'utf8').replace(/\r\n/g, '\n');
    const update = 'logPkg.Info("Checking for updates")';
    if (!bridgeSource.includes(update)) {
      throw new Error('Bridge update integration must be refreshed.');
    }
    fs.writeFileSync(
      bridgeFile,
      bridgeSource.replace(update, 'return\n\t\t' + update),
    );

    // Do not silently reset the vault if decryption fails; return ErrDecryptFailed instead.
    const vaultFile = path.join(stage, 'internal/vault/vault.go');
    const vaultSource = fs.readFileSync(vaultFile, 'utf8').replace(/\r\n/g, '\n');
    const reset = 'if corrupt != nil {\n\t\tnewEnc';
    if (!vaultSource.includes(reset)) {
      throw new Error('Bridge vault integration must be refreshed.');
    }
    const end = vaultSource.indexOf('\n\treturn &Vault{', vaultSource.indexOf(reset));
    if (end === -1) {
      throw new Error('Bridge vault reset block must be refreshed.');
    }
    fs.writeFileSync(
      vaultFile,
      vaultSource.slice(0, vaultSource.indexOf(reset)) +
        'if corrupt != nil {\n\t\treturn nil, corrupt, ErrDecryptFailed\n\t}\n' +
        vaultSource.slice(end),
    );

    if (mobileLimits) {
      const limitsFile = path.join(stage, 'internal/services/syncservice/limits.go');
      const limitsSource = fs.readFileSync(limitsFile, 'utf8').replace(/\r\n/g, '\n');
      const desktopDownloads = 'MaxParallelDownloads: 32,';
      if (!limitsSource.includes(desktopDownloads)) {
        throw new Error('Bridge sync limits must be refreshed.');
      }
      fs.writeFileSync(limitsFile, limitsSource.replace(desktopDownloads, 'MaxParallelDownloads: 2,'));
    }

    if (mode === 'ios') {
      // iOS does not have macOS SecTrustSettings or libproc.h; replace macOS-only cert store
      // and go-sysinfo calls with pure-Go no-ops.
      fs.copyFileSync(
        path.join(stage, 'internal/certs/cert_store_linux.go'),
        path.join(stage, 'internal/certs/cert_store_darwin.go'),
      );

      const reporterFile = path.join(stage, 'internal/sentry/reporter.go');
      let reporterSource = fs.readFileSync(reporterFile, 'utf8').replace(/\r\n/g, '\n');
      reporterSource = reporterSource.replace('\t"github.com/elastic/go-sysinfo"\n', '');
      const hostInfoFn = 'func getHostInfo() hostInfoData {\n\tdata := newHostInfoData()';
      const hostInfoEnd = '\n\treturn data\n}';
      const startIdx = reporterSource.indexOf(hostInfoFn);
      const endIdx = reporterSource.indexOf(hostInfoEnd, startIdx);
      if (startIdx === -1 || endIdx === -1) {
        throw new Error('Bridge sentry getHostInfo integration must be refreshed.');
      }
      reporterSource =
        reporterSource.slice(0, startIdx) +
        'func getHostInfo() hostInfoData {\n\treturn newHostInfoData()\n}' +
        reporterSource.slice(endIdx + hostInfoEnd.length);
      fs.writeFileSync(reporterFile, reporterSource);

      const updatesFile = path.join(stage, 'internal/bridge/updates.go');
      let updatesSource = fs.readFileSync(updatesFile, 'utf8').replace(/\r\n/g, '\n');
      updatesSource = updatesSource
        .replace(
          '"github.com/elastic/go-sysinfo"',
          '"github.com/elastic/go-sysinfo/types"',
        )
        .replace(
          'hostInfo, err := sysinfo.Host()',
          'var hostInfo types.Host\n\terr := errors.New("disabled on iOS")',
        );
      fs.writeFileSync(updatesFile, updatesSource);
    }

    const command = path.join(stage, 'cmd/SuiteMail-Embedded');
    fs.mkdirSync(command, { recursive: true });
    for (const name of ['engine.go', 'tls.go', mode === 'ios' ? 'ios_main.go' : 'desktop_main.go']) {
      fs.copyFileSync(path.join(embedded, name), path.join(command, name));
    }

    return stage;
  } catch (err) {
    fs.rmSync(stage, { recursive: true, force: true });
    throw err;
  }
}

export function normalizeGoOS(platform = process.platform) {
  if (platform === 'win32' || platform === 'windows') return 'windows';
  if (platform === 'darwin' || platform === 'mac') return 'darwin';
  if (platform === 'linux') return 'linux';
  throw new Error(`Unsupported desktop OS for Proton Bridge: ${platform}`);
}

export function normalizeGoArch(arch = process.arch) {
  if (arch === 'x64' || arch === 'amd64') return 'amd64';
  if (arch === 'arm64' || arch === 'aarch64') return 'arm64';
  throw new Error(`Unsupported CPU architecture for Proton Bridge: ${arch}`);
}

export function desktopBinaryName(goos = normalizeGoOS()) {
  return goos === 'windows' ? 'suitemail-proton-bridge.exe' : 'suitemail-proton-bridge';
}

export function buildDesktopProtonBridge({
  root = defaultRoot,
  goos = normalizeGoOS(),
  goarch = normalizeGoArch(),
  output,
} = {}) {
  const dest = output || path.join(root, 'build', 'proton-bridge', desktopBinaryName(goos));
  const stage = stageBridge(root, { mobileLimits: false, mode: 'desktop' });
  try {
    const env = {
      ...process.env,
      GOOS: goos,
      GOARCH: goarch,
      CGO_ENABLED: '1',
    };

    if (goos === 'darwin' && process.platform === 'darwin') {
      const sdk = execFileSync('xcrun', ['--sdk', 'macosx', '--show-sdk-path'], { encoding: 'utf8' }).trim();
      const clangArch = goarch === 'arm64' ? 'arm64' : 'x86_64';
      const minVer = '13.0';
      env.SDKROOT = sdk;
      env.CC = `clang -arch ${clangArch} -isysroot ${sdk} -mmacosx-version-min=${minVer}`;
      env.CXX = `clang++ -arch ${clangArch} -isysroot ${sdk} -mmacosx-version-min=${minVer}`;
    }

    const go = process.env.PROTON_BRIDGE_GO || 'go';
    const outFile = path.join(stage, desktopBinaryName(goos));
    const result = spawnSync(
      go,
      [
        'build',
        '-mod=readonly',
        '-buildvcs=false',
        '-trimpath',
        '-ldflags',
        '-s -w -X github.com/ProtonMail/proton-bridge/v3/internal/constants.Version=3.27.2+git',
        '-o',
        outFile,
        './cmd/SuiteMail-Embedded',
      ],
      { cwd: stage, env, stdio: 'inherit' },
    );
    if (result.status !== 0) {
      throw new Error(`Desktop Proton Bridge build failed (${goos}/${goarch}): ${result.error || result.status}`);
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(outFile, dest);
    if (goos !== 'windows') {
      fs.chmodSync(dest, 0o755);
    }
    // Copy GPLv3 license alongside the helper binary. In a macOS bundle, non-code files
    // must not live in Contents/Helpers (codesign rejects them), so use Contents/Resources.
    const helperDir = path.dirname(dest);
    const licenseDir =
      path.basename(helperDir) === 'Helpers' && path.basename(path.dirname(helperDir)) === 'Contents'
        ? path.join(path.dirname(helperDir), 'Resources')
        : helperDir;
    fs.mkdirSync(licenseDir, { recursive: true });
    fs.copyFileSync(
      path.join(root, 'submodules/proton-bridge/LICENSE'),
      path.join(licenseDir, 'proton-bridge-LICENSE.txt'),
    );
    return dest;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

export function buildIosProtonBridge({
  root = defaultRoot,
  deploymentTarget = process.env.IPHONEOS_DEPLOYMENT_TARGET || '26.0',
  output = path.join(root, 'ios/App/Native/ProtonBridgeCore.xcframework'),
} = {}) {
  if (process.platform !== 'darwin') {
    throw new Error('iOS Proton Bridge can only be built on macOS with Xcode.');
  }
  const stage = stageBridge(root, { mobileLimits: true, mode: 'ios' });
  const go = process.env.PROTON_BRIDGE_GO || 'go';
  const headers = path.join(root, 'scripts/proton-embedded/include');
  try {
    const slices = [
      {
        name: 'iphoneos',
        sdk: 'iphoneos',
        minFlag: `-miphoneos-version-min=${deploymentTarget}`,
        lib: path.join(stage, 'libproton_ios_device.a'),
      },
      {
        name: 'iphonesimulator',
        sdk: 'iphonesimulator',
        minFlag: `-mios-simulator-version-min=${deploymentTarget}`,
        lib: path.join(stage, 'libproton_ios_sim.a'),
      },
    ];

    for (const slice of slices) {
      const sdkPath = execFileSync('xcrun', ['--sdk', slice.sdk, '--show-sdk-path'], { encoding: 'utf8' }).trim();
      const clang = execFileSync('xcrun', ['--sdk', slice.sdk, '--find', 'clang'], { encoding: 'utf8' }).trim();
      const env = {
        ...process.env,
        GOOS: 'ios',
        GOARCH: 'arm64',
        CGO_ENABLED: '1',
        SDKROOT: sdkPath,
        CC: `"${clang}" -arch arm64 -isysroot "${sdkPath}" ${slice.minFlag}`,
        CGO_CFLAGS: `-arch arm64 -isysroot "${sdkPath}" ${slice.minFlag}`,
        CGO_LDFLAGS: `-arch arm64 -isysroot "${sdkPath}" ${slice.minFlag}`,
      };
      const result = spawnSync(
        go,
        [
          'build',
          '-mod=readonly',
          '-buildvcs=false',
          '-trimpath',
          '-buildmode=c-archive',
          '-ldflags',
          '-s -w -X github.com/ProtonMail/proton-bridge/v3/internal/constants.Version=3.27.2+git',
          '-o',
          slice.lib,
          './cmd/SuiteMail-Embedded',
        ],
        { cwd: stage, env, stdio: 'inherit' },
      );
      if (result.status !== 0) {
        throw new Error(`iOS Proton Bridge build failed for ${slice.name}: ${result.error || result.status}`);
      }
    }

    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.rmSync(output, { recursive: true, force: true });
    const xc = spawnSync(
      'xcodebuild',
      [
        '-create-xcframework',
        '-library', slices[0].lib, '-headers', headers,
        '-library', slices[1].lib, '-headers', headers,
        '-output', output,
      ],
      { stdio: 'inherit' },
    );
    if (xc.status !== 0) {
      throw new Error(`xcodebuild -create-xcframework failed: ${xc.error || xc.status}`);
    }
    return output;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

// CLI entrypoint
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const getArg = (flag) => {
    const idx = args.indexOf(flag);
    return idx >= 0 ? args[idx + 1] : undefined;
  };
  const target = getArg('--target') || 'desktop';
  if (target === 'desktop') {
    const goos = normalizeGoOS(getArg('--os') || process.platform);
    const goarch = normalizeGoArch(getArg('--arch') || process.arch);
    const output = getArg('--out');
    const built = buildDesktopProtonBridge({ goos, goarch, output });
    console.log(`Built desktop Proton Bridge: ${built}`);
  } else if (target === 'ios') {
    const output = getArg('--out');
    const built = buildIosProtonBridge({ ...(output ? { output } : {}) });
    console.log(`Built iOS Proton Bridge XCFramework: ${built}`);
  } else {
    throw new Error(`Unknown --target "${target}". Expected "desktop" or "ios".`);
  }
}
