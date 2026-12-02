import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CRASH_ENDPOINT = 'https://suitemail-telemetry.jgmath2000.workers.dev/v1/crash';
const MAX_BREADCRUMBS = 40;
const MAX_BREADCRUMB_LEN = 160;
const MAX_PENDING_FILES = 5;
const MAX_JS_ERRORS_PER_SESSION = 5;
const MAX_SUMMARY_LEN = 500;
const MAX_STACK_LEN = 8192;
const MAX_BREADCRUMBS_TEXT_LEN = 4096;

export function sanitizeCrashText(input) {
  if (!input || typeof input !== 'string') return '';
  return input
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/"(password|access_token|refresh_token|client_secret|token|authorization)"\s*:\s*"[^"]*"/gi, '"$1":"[REDACTED]"')
    .replace(/(password|access_token|refresh_token|client_secret|token)=([^&\s]+)/gi, '$1=[REDACTED]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[EMAIL]');
}

function truncate(input, maxLen) {
  if (!input) return '';
  if (input.length <= maxLen) return input;
  return `${input.slice(0, Math.max(0, maxLen - 1))}…`;
}

function defaultOsVersion() {
  const name = process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : 'Linux';
  const rel = typeof process.getSystemVersion === 'function' ? process.getSystemVersion() : os.release();
  return `${name} ${rel} (${process.arch})`;
}

export function createCrashReporter({
  userData,
  version,
  platform,
  osVersion = defaultOsVersion(),
  packaged,
  isEnabled,
  fetchImpl = fetch,
}) {
  const crashDir = path.join(userData, 'crashes');
  const breadcrumbsFile = path.join(crashDir, 'breadcrumbs.txt');
  const lastCrashFile = path.join(crashDir, 'last-crash.txt');
  const breadcrumbs = [];
  let jsErrorCount = 0;
  let installed = false;
  let uploading = false;
  let nextCrashIsDevTest = false;

  function ensureDir() {
    fs.mkdirSync(crashDir, { recursive: true, mode: 0o700 });
  }

  function formatBreadcrumbs() {
    return truncate(breadcrumbs.join('\n'), MAX_BREADCRUMBS_TEXT_LEN);
  }

  function buildPayload(kind, summary, stack = '', crumbs = formatBreadcrumbs()) {
    return {
      version: version || '0.0.0',
      platform,
      kind,
      osVersion: truncate(sanitizeCrashText(osVersion), 64),
      summary: truncate(sanitizeCrashText(summary || 'Unknown crash').replace(/\r/g, ' ').trim(), MAX_SUMMARY_LEN),
      stack: truncate(sanitizeCrashText(stack || ''), MAX_STACK_LEN),
      breadcrumbs: truncate(sanitizeCrashText(crumbs || ''), MAX_BREADCRUMBS_TEXT_LEN),
    };
  }

  function prunePending() {
    try {
      const files = fs.readdirSync(crashDir)
        .filter((name) => name.startsWith('pending-') && name.endsWith('.json'))
        .sort();
      for (const file of files.slice(0, Math.max(0, files.length - MAX_PENDING_FILES))) {
        fs.rmSync(path.join(crashDir, file), { force: true });
      }
    } catch {
      // best effort
    }
  }

  function saveReport(kind, summary, stack = '', { devTest = false } = {}) {
    try {
      ensureDir();
      const payload = buildPayload(kind, summary, stack);
      const json = JSON.stringify(payload);
      const prefix = devTest ? 'pending-dev-' : 'pending-';
      const filename = `${prefix}${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`;
      fs.writeFileSync(path.join(crashDir, filename), json, { mode: 0o600 });

      const readable = [
        `${new Date().toISOString()} [${kind}] ${payload.summary}`,
        payload.stack || null,
        payload.breadcrumbs ? `--- Breadcrumbs ---\n${payload.breadcrumbs}` : null,
      ].filter(Boolean).join('\n');
      fs.writeFileSync(lastCrashFile, readable, { mode: 0o600 });
      prunePending();
      return payload;
    } catch {
      return null;
    }
  }

  async function uploadPending() {
    if (uploading) return 0;
    const allowRegular = Boolean(packaged && isEnabled());
    uploading = true;
    let uploaded = 0;
    try {
      if (!fs.existsSync(crashDir)) return 0;
      const files = fs.readdirSync(crashDir)
        .filter((name) => name.startsWith('pending-') && name.endsWith('.json'))
        .sort();
      for (const file of files) {
        const isDevFile = file.startsWith('pending-dev-');
        if (!isDevFile && (!allowRegular || !isEnabled())) continue;
        const fullPath = path.join(crashDir, file);
        let body = '';
        try {
          body = fs.readFileSync(fullPath, 'utf8');
        } catch {
          continue;
        }
        if (!body) {
          fs.rmSync(fullPath, { force: true });
          continue;
        }
        try {
          const res = await fetchImpl(CRASH_ENDPOINT, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body,
            redirect: 'error',
            signal: AbortSignal.timeout(5000),
          });
          if ((res.status >= 200 && res.status < 300) || res.status === 400 || res.status === 413) {
            fs.rmSync(fullPath, { force: true });
            if (res.status >= 200 && res.status < 300) uploaded += 1;
          } else {
            break;
          }
        } catch {
          break;
        }
      }
    } finally {
      uploading = false;
    }
    return uploaded;
  }

  function recordBreadcrumb(category, detail = '') {
    const cleanCategory = truncate(sanitizeCrashText(String(category || 'event')).replace(/\n/g, ' ').trim(), 48);
    const cleanDetail = detail ? truncate(sanitizeCrashText(String(detail)).replace(/\n/g, ' ').trim(), MAX_BREADCRUMB_LEN) : '';
    const line = `${new Date().toISOString()} ${cleanCategory}${cleanDetail ? `: ${cleanDetail}` : ''}`;
    breadcrumbs.push(line);
    while (breadcrumbs.length > MAX_BREADCRUMBS) breadcrumbs.shift();
    try {
      ensureDir();
      fs.writeFileSync(breadcrumbsFile, formatBreadcrumbs(), { mode: 0o600 });
    } catch {
      // best effort
    }
  }

  function recordJsError(summary, stack = '') {
    if (++jsErrorCount > MAX_JS_ERRORS_PER_SESSION) return;
    saveReport('js_error', summary || 'Uncaught JS error', stack || '');
    void uploadPending();
  }

  function install(electronApp) {
    if (installed) return;
    installed = true;

    try {
      ensureDir();
      fs.writeFileSync(breadcrumbsFile, '', { mode: 0o600 });
    } catch {
      // best effort
    }

    process.on('uncaughtException', (error) => {
      const summary = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      const stack = error instanceof Error ? (error.stack || '') : '';
      const devTest = nextCrashIsDevTest;
      nextCrashIsDevTest = false;
      saveReport('main_uncaught', summary, stack, { devTest });
      if (devTest) {
        process.exit(1);
      }
    });

    process.on('unhandledRejection', (reason) => {
      const summary = reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason);
      const stack = reason instanceof Error ? (reason.stack || '') : '';
      saveReport('main_unhandled_rejection', summary, stack);
      void uploadPending();
    });

    if (electronApp && typeof electronApp.on === 'function') {
      electronApp.on('render-process-gone', (_event, _webContents, details) => {
        if (!details || details.reason === 'clean-exit') return;
        const summary = `Renderer gone (reason=${details.reason}, exitCode=${details.exitCode})`;
        saveReport('render_process_gone', summary, '');
        void uploadPending();
      });

      electronApp.on('child-process-gone', (_event, details) => {
        if (!details || details.reason === 'clean-exit') return;
        const summary = `Child process gone (type=${details.type}, reason=${details.reason}, exitCode=${details.exitCode}${details.serviceName ? `, service=${details.serviceName}` : ''})`;
        saveReport('child_process_gone', summary, '');
        void uploadPending();
      });
    }
  }

  function triggerTestCrash() {
    if (packaged) throw new Error('Developer crash test is disabled in release builds.');
    recordBreadcrumb('developer', 'trigger_test_crash');
    nextCrashIsDevTest = true;
    setTimeout(() => {
      throw new Error('Developer test crash (Desktop)');
    }, 50);
    return true;
  }

  return {
    install,
    recordBreadcrumb,
    recordJsError,
    saveReport,
    triggerTestCrash,
    uploadPending,
  };
}
