import { spawn as defaultSpawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

export const EMBEDDED_PROTON_HOST = 'supermail-proton-bridge';
export const EMBEDDED_PROTON_HOSTS = new Set([
  EMBEDDED_PROTON_HOST,
  'supermail-proton-android',
]);

export function isEmbeddedProtonHost(host) {
  return typeof host === 'string' && EMBEDDED_PROTON_HOSTS.has(host);
}

const MAGIC_SAFE_STORAGE = Buffer.from('SMK1', 'ascii');
const MAGIC_RAW_FALLBACK = Buffer.from('SMR1', 'ascii');

function loadOrCreateVaultKey(bridgeDir, safeStorage) {
  fs.mkdirSync(bridgeDir, { recursive: true, mode: 0o700 });
  const keyFile = path.join(bridgeDir, 'vault-key');

  if (fs.existsSync(keyFile)) {
    const raw = fs.readFileSync(keyFile);
    if (raw.length > 4 && raw.subarray(0, 4).equals(MAGIC_SAFE_STORAGE)) {
      if (!safeStorage || !safeStorage.isEncryptionAvailable()) {
        throw new Error('OS secure storage is unavailable to unlock the Proton Bridge vault key.');
      }
      const b64 = safeStorage.decryptString(raw.subarray(4));
      const key = Buffer.from(b64, 'base64');
      if (key.length !== 32) throw new Error('The Proton Bridge vault key is invalid.');
      return key;
    }
    if (raw.length === 36 && raw.subarray(0, 4).equals(MAGIC_RAW_FALLBACK)) {
      return Buffer.from(raw.subarray(4));
    }
    throw new Error('The Proton Bridge vault key format is unrecognized.');
  }

  const key = randomBytes(32);
  const tmpFile = path.join(bridgeDir, `vault-key.${randomUUID()}.tmp`);
  try {
    let payload;
    if (safeStorage && safeStorage.isEncryptionAvailable()) {
      const encrypted = safeStorage.encryptString(key.toString('base64'));
      payload = Buffer.concat([MAGIC_SAFE_STORAGE, encrypted]);
    } else {
      payload = Buffer.concat([MAGIC_RAW_FALLBACK, key]);
    }
    fs.writeFileSync(tmpFile, payload, { mode: 0o600 });
    fs.renameSync(tmpFile, keyFile);
    return key;
  } catch (err) {
    try { fs.rmSync(tmpFile, { force: true }); } catch { /* ignore */ }
    key.fill(0);
    throw err;
  }
}

export function createProtonBridge({
  executable,
  userDataDir,
  safeStorage,
  spawn = defaultSpawn,
}) {
  let child = null;
  let started = false;
  let startPromise = null;
  const pending = new Map();

  function isAvailable() {
    return Boolean(executable && fs.existsSync(executable));
  }

  function reset(reason) {
    const err = reason instanceof Error ? reason : new Error(String(reason || 'Proton Bridge stopped unexpectedly.'));
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
    child = null;
    started = false;
    startPromise = null;
  }

  function sendRequest(payload, timeoutMs = 90_000) {
    if (!child || !child.stdin || child.killed) {
      return Promise.reject(new Error('Proton Bridge helper process is not running.'));
    }
    const id = randomUUID();
    const line = JSON.stringify({ ...payload, id }) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Proton Bridge request "${payload.command}" timed out.`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(line, 'utf8', (err) => {
        if (err) {
          clearTimeout(timer);
          pending.delete(id);
          reject(err);
        }
      });
    });
  }

  async function ensureStarted() {
    if (!isAvailable()) {
      throw new Error('This build does not include the embedded Proton Mail Bridge.');
    }
    if (started && child && !child.killed) return;
    if (startPromise) return startPromise;

    startPromise = (async () => {
      const bridgeDir = path.join(userDataDir, 'proton-bridge');
      const key = loadOrCreateVaultKey(bridgeDir, safeStorage);
      try {
        const proc = spawn(executable, [], {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
        child = proc;

        const rl = readline.createInterface({ input: proc.stdout });
        rl.on('line', (line) => {
          if (!line.trim()) return;
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            console.warn('[ProtonBridge] Ignored non-JSON stdout line');
            return;
          }
          const entry = msg.id ? pending.get(msg.id) : undefined;
          if (!entry) return;
          pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) entry.reject(new Error(msg.error));
          else entry.resolve(msg.value);
        });

        if (proc.stderr) {
          const errRl = readline.createInterface({ input: proc.stderr });
          errRl.on('line', (line) => {
            if (line.trim()) console.warn('[ProtonBridge]', line);
          });
        }

        proc.on('error', (err) => {
          reset(new Error(`Failed to start Proton Bridge: ${err.message}`));
        });
        proc.on('exit', (code, signal) => {
          reset(new Error(`Proton Bridge exited (${signal ?? code ?? 'unknown'}).`));
        });

        await sendRequest({
          command: 'start',
          directory: bridgeDir,
          key: key.toString('base64'),
        });
        started = true;
      } catch (err) {
        if (child && !child.killed) {
          try { child.kill(); } catch { /* ignore */ }
        }
        reset(err);
        throw err;
      } finally {
        key.fill(0);
      }
    })();

    return startPromise;
  }

  async function invoke(command, args = {}) {
    await ensureStarted();
    return sendRequest({ ...args, command });
  }

  async function configure(config, smtp) {
    await ensureStarted();
    const conn = await sendRequest({
      command: 'connection',
      email: config.username,
    });
    return {
      ...config,
      host: '127.0.0.1',
      port: smtp ? conn.smtpPort : conn.imapPort,
      security: 'tls',
      auth_method: 'password',
      password: conn.password,
      accept_invalid_certs: false,
      trusted_certificate_der: conn.certificate,
    };
  }

  async function stop() {
    if (!child || child.killed) {
      reset('Proton Bridge stopped.');
      return;
    }
    const proc = child;
    try {
      await sendRequest({ command: 'stop' }, 2_000);
    } catch {
      // Best-effort graceful stop; force kill below if still alive.
    }
    try {
      if (!proc.killed) proc.kill();
    } catch { /* ignore */ }
    reset('Proton Bridge stopped.');
  }

  return {
    isAvailable,
    invoke,
    configure,
    stop,
  };
}
