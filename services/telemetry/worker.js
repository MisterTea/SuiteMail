import { dashboard } from './dashboard.js';

const maxStartupPayloadSize = 256;
const maxCrashPayloadSize = 16384;
const results = new Set(['ready', 'failed']);
const platforms = new Set(['win32', 'darwin', 'linux', 'android', 'ios']);
const crashKinds = new Set([
  'java_uncaught',
  'exit_info',
  'webview_render_gone',
  'js_error',
  'main_uncaught',
  'main_unhandled_rejection',
  'render_process_gone',
  'child_process_gone',
  'ios_exception',
  'ios_metric_crash',
]);
const crashKeys = new Set(['version', 'platform', 'kind', 'osVersion', 'summary', 'stack', 'breadcrumbs']);
const versionPattern = /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[a-z0-9.-]{1,24})?$/i;

async function readJsonBody(body, maxSize) {
  if (!body) return null;
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxSize) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

async function readStartupEvent(body) {
  const event = await readJsonBody(body, maxStartupPayloadSize);
  if (event && typeof event === 'object' && !Array.isArray(event)
    && Object.keys(event).length === 3 && results.has(event.result)
    && platforms.has(event.platform) && typeof event.version === 'string'
    && versionPattern.test(event.version)) return event;
  return null;
}

function optionalBoundedString(value, maxLen) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' || value.length > maxLen) return null;
  return value;
}

async function readCrashEvent(body) {
  const event = await readJsonBody(body, maxCrashPayloadSize);
  if (!event || typeof event !== 'object' || Array.isArray(event)) return null;
  for (const key of Object.keys(event)) {
    if (!crashKeys.has(key)) return null;
  }
  if (typeof event.version !== 'string' || !versionPattern.test(event.version)) return null;
  if (!platforms.has(event.platform)) return null;
  if (!crashKinds.has(event.kind)) return null;
  if (typeof event.summary !== 'string' || event.summary.length === 0 || event.summary.length > 500) return null;

  const osVersion = optionalBoundedString(event.osVersion, 64);
  const stack = optionalBoundedString(event.stack, 8192);
  const breadcrumbs = optionalBoundedString(event.breadcrumbs, 4096);
  if (osVersion === null || stack === null || breadcrumbs === null) return null;

  return {
    version: event.version,
    platform: event.platform,
    kind: event.kind,
    osVersion,
    summary: event.summary,
    stack,
    breadcrumbs,
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/dashboard') return dashboard(request, env, url);
    const isStartup = url.pathname === '/v1/startup';
    const isCrash = url.pathname === '/v1/crash';
    if (!isStartup && !isCrash) return new Response(null, { status: 404 });
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
    if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
      return new Response(null, { status: 415 });
    }
    const maxSize = isCrash ? maxCrashPayloadSize : maxStartupPayloadSize;
    if (Number(request.headers.get('content-length')) > maxSize) return new Response(null, { status: 413 });

    const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
    const { success } = await env.RATE_LIMITER.limit({ key: isCrash ? `crash:${ip}` : ip });
    if (!success) return new Response(null, { status: 429 });

    if (isStartup) {
      const event = await readStartupEvent(request.body);
      if (!event) return new Response(null, { status: 400 });

      await env.DB.prepare(`
        INSERT INTO daily_startups (day, result, version, platform) VALUES (date('now'), ?, ?, ?)
        ON CONFLICT (day, result, version, platform) DO UPDATE SET count = count + 1
      `).bind(event.result, event.version, event.platform).run();
      return new Response(null, { status: 204 });
    }

    const crash = await readCrashEvent(request.body);
    if (!crash) return new Response(null, { status: 400 });

    await env.DB.prepare(`
      INSERT INTO crash_reports (version, platform, kind, os_version, summary, stack, breadcrumbs)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).bind(
      crash.version,
      crash.platform,
      crash.kind,
      crash.osVersion,
      crash.summary,
      crash.stack,
      crash.breadcrumbs,
    ).run();
    return new Response(null, { status: 204 });
  },

  async scheduled(_controller, env) {
    await env.DB.prepare("DELETE FROM daily_startups WHERE day < date('now', '-89 days')").run();
    await env.DB.prepare("DELETE FROM crash_reports WHERE created_at < strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-30 days')").run();
  },
};
