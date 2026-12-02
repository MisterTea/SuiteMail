import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCrashReporter, sanitizeCrashText } from './crashReporter.js';

test('sanitizeCrashText strips emails, tokens, and secrets', () => {
  const raw = 'Error for alice@example.com Bearer tok_123 "refresh_token":"abc" password=secret';
  const clean = sanitizeCrashText(raw);
  assert.ok(!clean.includes('alice@example.com'));
  assert.ok(!clean.includes('tok_123'));
  assert.ok(!clean.includes('abc'));
  assert.ok(!clean.includes('secret'));
  assert.ok(clean.includes('[EMAIL]'));
  assert.ok(clean.includes('Bearer [REDACTED]'));
});

test('createCrashReporter persists and uploads pending reports only when packaged and opted in', async () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'suitemail-crash-test-'));
  let enabled = false;
  const requests = [];
  const reporter = createCrashReporter({
    userData,
    version: '0.1.20',
    platform: 'darwin',
    osVersion: 'macOS 15.1 (arm64)',
    packaged: true,
    isEnabled: () => enabled,
    fetchImpl: async (url, init) => {
      requests.push({ url, body: JSON.parse(init.body) });
      return new Response(null, { status: 204 });
    },
  });

  reporter.recordBreadcrumb('filter_agent', 'step=1 tool=suggest_filter');
  reporter.saveReport('render_process_gone', 'Renderer gone for user@example.com (reason=oom)', 'at stack');

  // Opted out: should stay queued locally
  assert.equal(await reporter.uploadPending(), 0);
  assert.equal(requests.length, 0);

  // Opted in: should upload and remove pending file
  enabled = true;
  assert.equal(await reporter.uploadPending(), 1);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.platform, 'darwin');
  assert.equal(requests[0].body.kind, 'render_process_gone');
  assert.equal(requests[0].body.summary, 'Renderer gone for [EMAIL] (reason=oom)');
  assert.match(requests[0].body.breadcrumbs, /filter_agent: step=1 tool=suggest_filter/);

  // Pending queue is now empty
  assert.equal(await reporter.uploadPending(), 0);
  fs.rmSync(userData, { recursive: true, force: true });
});
