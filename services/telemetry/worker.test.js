import assert from 'node:assert/strict';
import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import worker from './worker.js';

if (typeof crypto.subtle.timingSafeEqual !== 'function') {
  crypto.subtle.timingSafeEqual = (a, b) => timingSafeEqual(new Uint8Array(a), new Uint8Array(b));
}

function createDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('./migrations/0001_aggregate.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./migrations/0002_android_platform.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./migrations/0003_crash_reports.sql', import.meta.url), 'utf8'));
  return {
    raw: db,
    prepare(sql) {
      return {
        run: () => ({ meta: { changes: db.prepare(sql).run().changes } }),
        bind: (...parameters) => ({
          first: () => db.prepare(sql).get(...parameters),
          all: () => ({ results: db.prepare(sql).all(...parameters) }),
          run: () => ({ meta: { changes: db.prepare(sql).run(...parameters).changes } }),
        }),
      };
    },
  };
}

function createEnv(db) {
  return {
    DB: db,
    DASHBOARD_PASSWORD: 'test-password',
    RATE_LIMITER: { limit: async () => ({ success: true }) },
  };
}

test('POST /v1/crash stores valid crash reports and rejects invalid payloads', async () => {
  const db = createDb();
  const env = createEnv(db);

  const ok = await worker.fetch(new Request('https://telemetry.example/v1/crash', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      version: '0.1.20',
      platform: 'android',
      kind: 'java_uncaught',
      osVersion: 'Android 15 (API 35)',
      summary: 'java.lang.OutOfMemoryError: Failed to allocate',
      stack: 'java.lang.OutOfMemoryError\n\tat com.suitemail.app.SuiteMailPlugin.invoke(SuiteMailPlugin.java:274)',
      breadcrumbs: '2026-12-02T18:00:00Z filter_agent:start\n2026-12-02T18:00:02Z filter_agent:affected_preview',
    }),
  }), env);
  assert.equal(ok.status, 204);

  const rows = db.raw.prepare('SELECT * FROM crash_reports').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'java_uncaught');
  assert.equal(rows[0].platform, 'android');
  assert.match(rows[0].summary, /OutOfMemoryError/);

  // Desktop (darwin) and iOS crash reports
  for (const sample of [
    { version: '0.1.20', platform: 'darwin', kind: 'render_process_gone', osVersion: 'macOS 15.1 (arm64)', summary: 'reason=oom exitCode=137' },
    { version: '0.1.20', platform: 'ios', kind: 'ios_metric_crash', osVersion: 'iOS 18.2', summary: 'SIGABRT in SuiteMailCore' },
  ]) {
    const res = await worker.fetch(new Request('https://telemetry.example/v1/crash', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(sample),
    }), env);
    assert.equal(res.status, 204);
  }
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM crash_reports').get().n, 3);

  // Rejects unknown keys
  const extraKey = await worker.fetch(new Request('https://telemetry.example/v1/crash', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      version: '0.1.20',
      platform: 'android',
      kind: 'exit_info',
      summary: 'LOW_MEMORY',
      email: 'should-not-be-allowed@example.com',
    }),
  }), env);
  assert.equal(extraKey.status, 400);

  // Rejects invalid kind
  const badKind = await worker.fetch(new Request('https://telemetry.example/v1/crash', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      version: '0.1.20',
      platform: 'android',
      kind: 'unknown_kind',
      summary: 'boom',
    }),
  }), env);
  assert.equal(badKind.status, 400);
});

test('GET /dashboard renders both startup metrics and recent crash reports', async () => {
  const db = createDb();
  const env = createEnv(db);

  await worker.fetch(new Request('https://telemetry.example/v1/startup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: '0.1.20', platform: 'android', result: 'ready' }),
  }), env);

  await worker.fetch(new Request('https://telemetry.example/v1/crash', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      version: '0.1.20',
      platform: 'android',
      kind: 'exit_info',
      osVersion: 'Android 15 (API 35)',
      summary: 'REASON_LOW_MEMORY (pss=412MB, rss=520MB)',
      stack: '<script>alert(1)</script>',
      breadcrumbs: 'filter_agent:validate_matches',
    }),
  }), env);

  const auth = 'Basic ' + Buffer.from('admin:test-password').toString('base64');
  const res = await worker.fetch(new Request('https://telemetry.example/dashboard', {
    headers: { Authorization: auth },
  }), env);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /Recent crash reports/);
  assert.match(html, /REASON_LOW_MEMORY/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
});
