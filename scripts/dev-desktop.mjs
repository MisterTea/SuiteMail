import { spawn } from 'node:child_process';
import { release } from 'node:os';
import { resolve } from 'node:path';
import { buildMacAppleModel } from './build-macos-apple-model.mjs';

if (process.platform === 'darwin' && process.arch === 'arm64' && Number.parseInt(release(), 10) >= 25) {
  await buildMacAppleModel(resolve('build/macos/suitemail-apple-model'));
}

const concurrentlyBin = resolve('node_modules/concurrently/dist/bin/index.js');
const child = spawn(
  process.execPath,
  [concurrentlyBin, '-k', 'vite', 'electron .'],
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
