import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { release } from 'node:os';
import { resolve } from 'node:path';
import { ensureBrandedDevElectronMac } from './brand-electron.mjs';
import { buildMacAppleModel } from './build-macos-apple-model.mjs';
import { buildDesktopProtonBridge, desktopBinaryName } from './proton-embedded/build.mjs';

if (process.platform === 'darwin' && process.arch === 'arm64' && Number.parseInt(release(), 10) >= 25) {
  await buildMacAppleModel(resolve('build/macos/suitemail-apple-model'));
}

const protonBin = resolve('build/proton-bridge', desktopBinaryName());
if (!fs.existsSync(protonBin) && fs.existsSync(resolve('submodules/proton-bridge/go.mod'))) {
  try {
    console.log('Building embedded Proton Mail Bridge helper for desktop dev...');
    buildDesktopProtonBridge({ output: protonBin });
  } catch (err) {
    console.warn('Skipping embedded Proton Mail Bridge build:', err.message);
  }
}

const macDevElectron = ensureBrandedDevElectronMac();
const electronCmd = macDevElectron ? `"${macDevElectron}" .` : 'electron .';

const concurrentlyBin = resolve('node_modules/concurrently/dist/bin/index.js');
const child = spawn(
  process.execPath,
  [concurrentlyBin, '-k', 'vite', electronCmd],
  {
    stdio: 'inherit',
    env: { ...process.env, NODE_ENV: 'development' },
  },
);

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
  } else {
    process.exit(code ?? 0);
  }
});
