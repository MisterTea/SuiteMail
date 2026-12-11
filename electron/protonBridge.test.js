import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createProtonBridge, EMBEDDED_PROTON_HOST, isEmbeddedProtonHost } from './protonBridge.js';

function createFakeProcess(handler) {
  const proc = new EventEmitter();
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.killed = false;
  proc.kill = () => {
    proc.killed = true;
    proc.emit('exit', 0, null);
  };

  let buf = '';
  proc.stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (!line.trim()) continue;
      const req = JSON.parse(line);
      const res = handler(req);
      proc.stdout.write(JSON.stringify({ id: req.id, ...res }) + '\n');
    }
  });
  return proc;
}

test('isEmbeddedProtonHost matches both canonical and legacy Android hosts', () => {
  assert.equal(isEmbeddedProtonHost(EMBEDDED_PROTON_HOST), true);
  assert.equal(isEmbeddedProtonHost('supermail-proton-android'), true);
  assert.equal(isEmbeddedProtonHost('127.0.0.1'), false);
  assert.equal(isEmbeddedProtonHost(null), false);
});

test('createProtonBridge starts helper, wraps vault key with safeStorage, and rewrites IMAP/SMTP config', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suitemail-proton-test-'));
  const fakeExe = path.join(tmpDir, 'suitemail-proton-bridge');
  fs.writeFileSync(fakeExe, '');

  const requests = [];
  const fakeSafeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (str) => Buffer.from(`enc:${str}`, 'utf8'),
    decryptString: (buf) => buf.toString('utf8').replace(/^enc:/, ''),
  };

  const bridge = createProtonBridge({
    executable: fakeExe,
    userDataDir: tmpDir,
    safeStorage: fakeSafeStorage,
    spawn: () => createFakeProcess((req) => {
      requests.push(req);
      if (req.command === 'start') return { value: true };
      if (req.command === 'login') return { value: { email: 'alice@proton.me' } };
      if (req.command === 'connection') {
        return {
          value: {
            password: 'bridge-generated-password',
            imapPort: 41143,
            smtpPort: 41025,
            certificate: 'BASE64CERTDER',
          },
        };
      }
      if (req.command === 'stop') return { value: true };
      return { error: `unexpected ${req.command}` };
    }),
  });

  try {
    assert.equal(bridge.isAvailable(), true);
    const loginRes = await bridge.invoke('login', { email: 'alice@proton.me', password: 'secret' });
    assert.deepEqual(loginRes, { email: 'alice@proton.me' });

    const imapCfg = await bridge.configure({ host: EMBEDDED_PROTON_HOST, username: 'alice@proton.me' }, false);
    assert.equal(imapCfg.host, '127.0.0.1');
    assert.equal(imapCfg.port, 41143);
    assert.equal(imapCfg.security, 'tls');
    assert.equal(imapCfg.password, 'bridge-generated-password');
    assert.equal(imapCfg.accept_invalid_certs, false);
    assert.equal(imapCfg.trusted_certificate_der, 'BASE64CERTDER');

    const smtpCfg = await bridge.configure({ host: EMBEDDED_PROTON_HOST, username: 'alice@proton.me' }, true);
    assert.equal(smtpCfg.port, 41025);

    assert.equal(requests[0].command, 'start');
    assert.equal(Buffer.from(requests[0].key, 'base64').length, 32);

    // Key file should be persisted and safeStorage-wrapped
    const keyFile = path.join(tmpDir, 'proton-bridge', 'vault-key');
    assert.equal(fs.existsSync(keyFile), true);
    assert.equal(fs.readFileSync(keyFile).subarray(0, 4).toString('ascii'), 'SMK1');

    await bridge.stop();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
